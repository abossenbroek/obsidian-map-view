/**
 * @module layerSummary
 *
 * Pure data structures and aggregation helpers that turn loaded `GeoJsonLayer` instances
 * into Layer Manager file/sub-group trees and deduplicated Cartographic Legend entries.
 */

import type { Feature, GeoJSON, Geometry } from 'geojson';
import {
    type FlowDirection,
    humanizeGroupLabel,
    type MarkerShapeType,
    type ResolvedFeatureStyle,
    type ResolvedPatternConfig,
    resolveFeatureStyle,
} from 'src/cartography/geojsonStyleResolver';
import type { GeoJsonLayer } from 'src/geojsonLayer';
import { isEmojiGlyph } from 'src/icons/emojiPins';

/**
 * Iteratively count coordinate vertices inside a single GeoJSON `Geometry` object
 * (including arbitrarily deep `GeometryCollection` trees) without risking call-stack overflow.
 * @param geometry GeoJSON geometry to traverse.
 * @returns Total vertex count.
 */
export function countGeometryVertices(
    geometry: Geometry | null | undefined,
): number {
    if (!geometry || typeof geometry !== 'object') return 0;
    let total = 0;
    const stack: Geometry[] = [geometry];
    const visited = new Set<object>();

    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || visited.has(current)) {
            continue;
        }
        visited.add(current);

        switch (current.type) {
            case 'Point':
                if (
                    Array.isArray(current.coordinates) &&
                    current.coordinates.length >= 2
                ) {
                    total += 1;
                }
                break;
            case 'MultiPoint':
            case 'LineString':
                if (Array.isArray(current.coordinates)) {
                    total += current.coordinates.length;
                }
                break;
            case 'MultiLineString':
            case 'Polygon':
                if (Array.isArray(current.coordinates)) {
                    for (const part of current.coordinates) {
                        if (Array.isArray(part)) total += part.length;
                    }
                }
                break;
            case 'MultiPolygon':
                if (Array.isArray(current.coordinates)) {
                    for (const poly of current.coordinates) {
                        if (!Array.isArray(poly)) continue;
                        for (const ring of poly) {
                            if (Array.isArray(ring)) total += ring.length;
                        }
                    }
                }
                break;
            case 'GeometryCollection':
                if (Array.isArray(current.geometries)) {
                    for (let i = current.geometries.length - 1; i >= 0; i--) {
                        const child = current.geometries[i];
                        if (child && typeof child === 'object') {
                            stack.push(child);
                        }
                    }
                }
                break;
            default:
                break;
        }
    }
    return total;
}

/**
 * Count the total number of coordinate vertices across any GeoJSON `FeatureCollection`,
 * `Feature`, or bare `Geometry` object.
 * @param geojson Source GeoJSON object.
 * @returns Total vertex count (`0` for null/empty/malformed inputs).
 */
export function countGeoJsonVertices(
    geojson: GeoJSON | null | undefined,
): number {
    if (!geojson || typeof geojson !== 'object') return 0;
    if (geojson.type === 'FeatureCollection') {
        if (!Array.isArray(geojson.features)) return 0;
        let total = 0;
        for (const feature of geojson.features) {
            if (feature && feature.geometry) {
                total += countGeometryVertices(feature.geometry);
            }
        }
        return total;
    }
    if (geojson.type === 'Feature') {
        return countGeometryVertices(geojson.geometry);
    }
    return countGeometryVertices(geojson);
}

const layerVertexCountCache = new WeakMap<
    GeoJsonLayer,
    { geojson: unknown; vertexCount: number }
>();

/**
 * Retrieve (and cache per `GeoJsonLayer` + `geojson` object reference) the total vertex count
 * of `layer` using the shared iterative {@link countGeoJsonVertices} walker.
 * @param layer Source `GeoJsonLayer`.
 * @returns Cached or freshly computed total vertex count.
 */
function getCachedLayerVertexCount(layer: GeoJsonLayer): number {
    const cached = layerVertexCountCache.get(layer);
    if (cached && cached.geojson === layer.geojson) {
        return cached.vertexCount;
    }
    const vertexCount = countGeoJsonVertices(layer.geojson);
    layerVertexCountCache.set(layer, {
        geojson: layer.geojson,
        vertexCount,
    });
    return vertexCount;
}

/** Vertex count threshold above which a GeoJSON layer shows a heavy-layer warning badge in Layer Manager. */
export const HEAVY_LAYER_VERTEX_THRESHOLD = 10_000;

/** Summary of a single semantic sub-group inside a GeoJSON file. */
export interface LayerSubGroupSummary {
    /** Raw sub-group identifier (`layer-group` / `corridor_class` / `scenario_id` / `role`). */
    groupKey: string;
    /** Composite visibility key stored in `MapState.hiddenLayers` (`<filePath>::<groupKey>`). */
    visibilityKey: string;
    /** Human-readable sub-group display label. */
    label: string;
    /** Representative swatch CSS color. */
    color: string;
    /** Number of GeoJSON features belonging to this sub-group. */
    featureCount: number;
}

/** Summary of a loaded GeoJSON/GPX/KML layer for the Layer Manager UI. */
export interface LayerFileSummary {
    /** Layer ID (`GeoJsonLayer.id`). */
    layerId: string;
    /** Vault file path used as the primary visibility/opacity key. */
    filePath: string;
    /** Human-readable display name (filename without `.geojson` extension). */
    displayName: string;
    /** Total feature count in this file. */
    featureCount: number;
    /** Total coordinate vertex count across all geometries in this file. */
    vertexCount: number;
    /** Count of `Point`/`MultiPoint` features in this file. */
    pointCount: number;
    /** Representative accent color for the file row. */
    accentColor: string;
    /** Distinct sub-groups discovered inside this file. */
    subGroups: LayerSubGroupSummary[];
}

/** Deduplicated Cartographic Legend entry rendered as a live SVG swatch. */
export interface LegendEntry {
    /** Stable deduplication key. */
    key: string;
    /** Human-readable legend label. */
    label: string;
    /** Secondary source file badge when multiple files are visible. */
    sourceName: string;
    /** Visual geometry class for choosing swatch layout. */
    kind: 'line' | 'polygon' | 'point';
    /** Resolved stroke color. */
    strokeColor: string;
    /** Resolved stroke width in px. */
    strokeWidth: number;
    /** Resolved SVG dasharray string (`''` for solid). */
    dashArray: string;
    /** Resolved polygon fill color. */
    fillColor: string;
    /** Resolved polygon fill opacity `[0, 1]`. */
    fillOpacity: number;
    /** Optional SVG hatch/stipple pattern config for polygons. */
    pattern: ResolvedPatternConfig | null;
    /** Flow arrowhead direction (`'none'` when absent). */
    flowDirection: FlowDirection;
    /** Point marker shape (`'pin'`, `'dot'`, `'diamond'`, `'emoji-pin'`, `'emoji'`, etc.). */
    markerShape: MarkerShapeType;
    /** Point marker color. */
    markerColor: string;
    /** Optional centered symbol or emoji glyph rendered inside point swatches. */
    markerSymbol?: string;
    /** Whether a color property was explicitly set on represented point features. */
    hasExplicitMarkerColor?: boolean;
    /** Number of visible features collapsed into this legend row. */
    count: number;
}

/**
 * Format a vertex count into a compact warning-pill label (e.g. `100k verts`, `12.5k verts`, `1.2M verts`).
 *
 * @param count Total coordinate vertex count.
 * @returns Compact human-readable vertex summary string.
 */
export function formatVertexCount(count: number): string {
    if (!Number.isFinite(count) || count <= 0) return '0 verts';
    if (count >= 999_500) {
        const millions = count / 1_000_000;
        return `${millions >= 10 ? Math.round(millions) : Number(millions.toFixed(1))}M verts`;
    }
    if (count >= 999.5) {
        const thousands = count / 1_000;
        return `${thousands >= 10 ? Math.round(thousands) : Number(thousands.toFixed(1))}k verts`;
    }
    return `${Math.round(count)} verts`;
}

/**
 * Extract all `Feature<Geometry>` objects from a `GeoJsonLayer`'s parsed GeoJSON payload.
 * @param layer Source `GeoJsonLayer`.
 * @returns Flat array of GeoJSON features.
 */
export function extractLayerFeatures(layer: GeoJsonLayer): Feature<Geometry>[] {
    const gj = layer?.geojson;
    if (!gj) return [];
    if (gj.type === 'FeatureCollection' && Array.isArray(gj.features)) {
        return gj.features.filter((f): f is Feature<Geometry> => Boolean(f));
    }
    if (gj.type === 'Feature') {
        return [gj];
    }
    return [
        {
            type: 'Feature',
            geometry: gj as Geometry,
            properties: {},
        },
    ];
}

/**
 * Determine whether a specific feature inside a `GeoJsonLayer` is currently hidden
 * according to `hiddenLayers` and `hideGeoJsonPoints`.
 * @param filePath Containing vault file path.
 * @param groupKey Feature sub-group key (`ResolvedFeatureStyle.layerGroup`).
 * @param geomType GeoJSON geometry type string.
 * @param hiddenSet Set of hidden file paths and `path::groupKey` keys.
 * @param hideGeoJsonPoints Global point suppression toggle.
 * @returns `true` if the feature should be hidden; otherwise `false`.
 */
export function isFeatureHiddenByState(
    filePath: string,
    groupKey: string,
    geomType: string | undefined,
    hiddenSet: Set<string>,
    hideGeoJsonPoints: boolean,
): boolean {
    if (hiddenSet.has(filePath)) return true;
    if (hiddenSet.has(`${filePath}::${groupKey}`)) return true;
    if (
        hideGeoJsonPoints &&
        (geomType === 'Point' || geomType === 'MultiPoint')
    ) {
        return true;
    }
    return false;
}

/**
 * Build structured Layer Manager file/sub-group summaries from all loaded `GeoJsonLayer` instances.
 * @param geoJsonLayers Active `GeoJsonLayer` instances currently loaded in the map container.
 * @returns Sorted array of {@link LayerFileSummary} entries.
 */
export function buildLayerFileSummaries(
    geoJsonLayers: GeoJsonLayer[],
): LayerFileSummary[] {
    const summaries: LayerFileSummary[] = [];
    for (const layer of geoJsonLayers) {
        const features = extractLayerFeatures(layer);
        const filePath = layer.file?.path ?? layer.id;
        const baseName = layer.file?.basename ?? layer.file?.name ?? layer.id;
        const groupMap = new Map<string, LayerSubGroupSummary>();
        let pointCount = 0;
        const vertexCount = getCachedLayerVertexCount(layer);
        let firstColor = '#2563eb';

        for (let i = 0; i < features.length; i++) {
            const feature = features[i];
            const style = resolveFeatureStyle(feature, {
                fallbackPathOptions: layer.pathOptions,
            });
            const geomType = feature.geometry?.type;
            const isPoint = geomType === 'Point' || geomType === 'MultiPoint';
            if (isPoint) pointCount++;

            const color = isPoint ? style.markerColor : style.strokeColor;
            if (i === 0) firstColor = color;

            const existing = groupMap.get(style.layerGroup);
            if (existing) {
                existing.featureCount++;
            } else {
                groupMap.set(style.layerGroup, {
                    groupKey: style.layerGroup,
                    visibilityKey: `${filePath}::${style.layerGroup}`,
                    label: humanizeGroupLabel(style.layerGroup),
                    color,
                    featureCount: 1,
                });
            }
        }

        const subGroups = [...groupMap.values()].sort((a, b) =>
            a.label.localeCompare(b.label),
        );

        summaries.push({
            layerId: layer.id,
            filePath,
            displayName: baseName,
            featureCount: features.length,
            vertexCount,
            pointCount,
            accentColor: firstColor,
            subGroups,
        });
    }
    return summaries.sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/**
 * Build deduplicated Cartographic Legend entries for all currently visible GeoJSON features.
 * @param geoJsonLayers Active `GeoJsonLayer` instances on the map.
 * @param hiddenLayers List of hidden file paths and `path::groupKey` keys.
 * @param hideGeoJsonPoints Whether GeoJSON points are globally suppressed.
 * @returns Deduplicated array of {@link LegendEntry} items.
 */
export function buildCartographicLegendEntries(
    geoJsonLayers: GeoJsonLayer[],
    hiddenLayers: string[] = [],
    hideGeoJsonPoints = false,
): LegendEntry[] {
    const hiddenSet = new Set(hiddenLayers);
    const entries = new Map<string, LegendEntry>();

    for (const layer of geoJsonLayers) {
        const filePath = layer.file?.path ?? layer.id;
        const sourceName = layer.file?.basename ?? layer.file?.name ?? layer.id;
        if (hiddenSet.has(filePath)) continue;

        const features = extractLayerFeatures(layer);
        for (const feature of features) {
            const geomType = feature.geometry?.type;
            if (!geomType) continue;
            const style: ResolvedFeatureStyle = resolveFeatureStyle(feature, {
                fallbackPathOptions: layer.pathOptions,
            });
            if (
                isFeatureHiddenByState(
                    filePath,
                    style.layerGroup,
                    geomType,
                    hiddenSet,
                    hideGeoJsonPoints,
                )
            ) {
                continue;
            }
            if (
                (geomType === 'Point' || geomType === 'MultiPoint') &&
                style.markerShape === 'none'
            ) {
                continue;
            }

            const kind: LegendEntry['kind'] =
                geomType === 'Polygon' || geomType === 'MultiPolygon'
                    ? 'polygon'
                    : geomType === 'Point' || geomType === 'MultiPoint'
                      ? 'point'
                      : 'line';

            const label =
                style.legendLabel && style.legendLabel !== 'Default'
                    ? style.legendLabel
                    : sourceName;
            const patternKey = style.pattern
                ? `${style.pattern.pattern}:${style.pattern.color}`
                : 'none';
            const flowDir: FlowDirection = style.flow
                ? style.flow.direction
                : 'none';
            const dedupKey = [
                kind,
                label.toLowerCase(),
                kind === 'point' ? style.markerColor : style.strokeColor,
                kind === 'polygon' ? style.fillColor : '',
                style.dashArray,
                patternKey,
                flowDir,
                kind === 'point' ? style.markerShape : '',
                kind === 'point' &&
                style.markerSymbol &&
                isEmojiGlyph(style.markerSymbol)
                    ? style.markerSymbol
                    : '',
                kind === 'point'
                    ? String(Boolean(style.hasExplicitMarkerColor))
                    : '',
            ].join('|');

            const existing = entries.get(dedupKey);
            if (existing) {
                existing.count++;
            } else {
                entries.set(dedupKey, {
                    key: dedupKey,
                    label,
                    sourceName,
                    kind,
                    strokeColor: style.strokeColor,
                    strokeWidth: style.pathOptions.weight ?? 2,
                    dashArray: style.dashArray,
                    fillColor: style.fillColor,
                    fillOpacity: style.pathOptions.fillOpacity ?? 0.14,
                    pattern: style.pattern,
                    flowDirection: flowDir,
                    markerShape: style.markerShape,
                    markerColor: style.markerColor,
                    ...(style.markerSymbol
                        ? { markerSymbol: style.markerSymbol }
                        : {}),
                    ...(style.hasExplicitMarkerColor
                        ? { hasExplicitMarkerColor: true }
                        : {}),
                    count: 1,
                });
            }
        }
    }

    return [...entries.values()];
}
