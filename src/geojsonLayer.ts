/**
 * @module geojsonLayer
 * Pure-WebGL vector track and shape layer model (`GeoJsonLayer`) supporting standalone
 * `.geojson`, `.gpx`, `.kml`, and `.tcx` vault files as well as inline fenced ```` ```geojson ````
 * blocks inside Markdown notes, plus XML-to-GeoJSON conversion, bounds calculation, and
 * serialized persistence helpers.
 */

import * as toGeoJson from '@tmcw/togeojson';
import type {
    Feature,
    FeatureCollection,
    GeoJSON,
    Geometry,
    Position,
} from 'geojson';
import { App, Notice, TFile } from 'obsidian';

import { addTagsToLayer, BaseGeoLayer } from 'src/baseGeoLayer';
import {
    extractFeatureDescription,
    extractFeatureTitle,
    type ResolvedFeatureStyle,
    sanitizeGoogleMapsUrl,
} from 'src/cartography/geojsonStyleResolver';
import { GeoLatLng, GeoLatLngBounds } from 'src/geo/latLng';
import { type VectorPathStyle } from 'src/geo/pathStyle';
import type MapViewPlugin from 'src/main';
import * as regex from 'src/regex';
import { isPathExcludedByPatterns, type PluginSettings } from 'src/settings';
export { isPathExcludedByPatterns };
import {
    appendToNoteAtHeadingOrEnd,
    djb2Hash,
    getHeadingAndBlockForFilePosition,
    hasFrontMatterLocations,
    makeInlineTagsList,
    verifyOrAddFrontMatterForInline,
} from 'src/utils';

/** Standalone vault file extensions parsed as geographic vector/track files. */
export const GEOJSON_FILE_FILTER = ['gpx', 'geojson', 'kml', 'tcx'];
/** All vault file extensions capable of containing GeoJSON layers (standalone formats plus Markdown notes with inline blocks). */
export const GEOJSON_EVERYTHING = GEOJSON_FILE_FILTER.concat(['md']);

/**
 * Structural interface for a single editable vector layer convertible to GeoJSON.
 */
export interface GeoJsonConvertibleLayer {
    /** Serialize this editable layer to a GeoJSON payload. */
    toGeoJSON?: () => GeoJSON;
}

/**
 * Structural interface for a composite group of editable child layers convertible to GeoJSON.
 */
export interface GeoJsonConvertibleGroup {
    /** Iterate over child editable layers belonging to this group. */
    eachLayer: (
        fn: (child: GeoJsonConvertibleLayer | GeoJsonConvertibleGroup) => void,
    ) => void;
    /** Optional direct GeoJSON serializer on the group itself. */
    toGeoJSON?: () => GeoJSON;
}

/**
 * Normalize an arbitrary GeoJSON payload (`FeatureCollection`, `Feature`, bare `Geometry`,
 * or `null`/`undefined`) into a valid RFC 7946 `FeatureCollection`.
 * @param geojson Source GeoJSON document or geometry.
 * @returns Equivalent `FeatureCollection` (empty collection when `geojson` is absent).
 */
export function normalizeToFeatureCollection(
    geojson: GeoJSON | null | undefined,
): FeatureCollection {
    if (!geojson || typeof geojson !== 'object') {
        return { type: 'FeatureCollection', features: [] };
    }
    if (geojson.type === 'FeatureCollection') {
        return {
            ...geojson,
            type: 'FeatureCollection',
            features: Array.isArray(geojson.features) ? geojson.features : [],
        };
    }
    if (geojson.type === 'Feature') {
        return {
            type: 'FeatureCollection',
            features: [geojson],
        };
    }
    return {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                geometry: geojson,
                properties: {},
            },
        ],
    };
}

/**
 * Iteratively compute the WGS84 {@link GeoLatLngBounds} enclosing all finite coordinates
 * inside a GeoJSON `FeatureCollection`, `Feature`, or `Geometry` (including arbitrarily
 * deep `GeometryCollection` trees) without risking call-stack overflow.
 * @param geojson Source GeoJSON payload.
 * @returns Valid {@link GeoLatLngBounds}, or `null` when no finite coordinates exist.
 */
export function computeGeoJsonBounds(
    geojson: GeoJSON | null | undefined,
): GeoLatLngBounds | null {
    if (!geojson || typeof geojson !== 'object') return null;

    const bounds = new GeoLatLngBounds();
    const geomStack: Geometry[] = [];
    const visited = new Set<object>();

    if (geojson.type === 'FeatureCollection') {
        if (Array.isArray(geojson.features)) {
            for (let i = geojson.features.length - 1; i >= 0; i--) {
                const feat = geojson.features[i];
                if (feat?.geometry && typeof feat.geometry === 'object') {
                    geomStack.push(feat.geometry);
                }
            }
        }
    } else if (geojson.type === 'Feature') {
        if (geojson.geometry && typeof geojson.geometry === 'object') {
            geomStack.push(geojson.geometry);
        }
    } else {
        geomStack.push(geojson);
    }

    while (geomStack.length > 0) {
        const g = geomStack.pop();
        if (!g || typeof g !== 'object' || visited.has(g)) continue;
        visited.add(g);

        if (g.type === 'GeometryCollection') {
            if (Array.isArray(g.geometries)) {
                for (let i = g.geometries.length - 1; i >= 0; i--) {
                    const child = g.geometries[i];
                    if (child && typeof child === 'object') {
                        geomStack.push(child);
                    }
                }
            }
            continue;
        }
        if (!('coordinates' in g)) continue;

        const coordStack: unknown[] = [g.coordinates];
        while (coordStack.length > 0) {
            const curr = coordStack.pop();
            if (!Array.isArray(curr) || curr.length === 0) continue;
            if (
                typeof curr[0] === 'number' &&
                typeof curr[1] === 'number' &&
                Number.isFinite(curr[0]) &&
                Number.isFinite(curr[1]) &&
                curr[1] >= -90 &&
                curr[1] <= 90 &&
                curr[0] >= -360 &&
                curr[0] <= 360
            ) {
                bounds.extend(new GeoLatLng(curr[1], curr[0]));
                continue;
            }
            for (let i = curr.length - 1; i >= 0; i--) {
                if (Array.isArray(curr[i])) {
                    coordStack.push(curr[i]);
                }
            }
        }
    }

    return bounds.isValid() ? bounds : null;
}

/**
 * Geographic vector layer representing a GeoJSON path, polygon, or feature collection.
 * Pure data model rendered by `GeoJsonGpuLayer`; individual features are surfaced at
 * interaction time via {@link GeoJsonFeatureHandle} instances.
 */
export class GeoJsonLayer extends BaseGeoLayer {
    /** Optional representative coordinate for the layer. */
    public location: GeoLatLng | null = null;
    /** Parsed GeoJSON payload (`FeatureCollection`, `Feature`, or `Geometry`). */
    public geojson: GeoJSON;
    /** Engine-agnostic vector styling options produced by {@link runDisplayRules}. */
    public pathOptions: VectorPathStyle = {};
    /** Optional feature description extracted from GeoJSON `properties.desc`. */
    public text: string = '';
    /** Underlying source format class (`'geojson'` for editable JSON/inline blocks, `'gpx'` for XML track formats). */
    public sourceType: 'geojson' | 'gpx';

    private _boundsSourceRef: GeoJSON | undefined = undefined;

    /**
     * Construct a new `GeoJsonLayer` backed by a vault file and compute its initial ID.
     * @param file The vault file containing this GeoJSON/track layer.
     */
    constructor(file: TFile) {
        super(file);
        this.layerType = 'geojson';
        this.generateId();
    }

    /**
     * Normalized `FeatureCollection` view of {@link geojson} for GPU overlay ingestion.
     * @returns RFC 7946 `FeatureCollection` containing all features in this layer.
     */
    get geojsonData(): FeatureCollection {
        return normalizeToFeatureCollection(this.geojson);
    }

    /**
     * Assign a `FeatureCollection` payload directly onto {@link geojson} and refresh cached bounds.
     * @param value Updated `FeatureCollection` payload.
     */
    set geojsonData(value: FeatureCollection) {
        this.geojson = value;
        this._boundsSourceRef = value;
        this.bounds = computeGeoJsonBounds(value) ?? undefined;
    }

    /**
     * Recompute and assign this layer's deterministic {@link id} from its file name and inline offset/line.
     */
    generateId() {
        this.id = generateLayerId(
            this.file.name,
            this.fileLocation,
            this.fileLine,
        );
    }

    /**
     * Compute (and cache per {@link geojson} reference) the WGS84 {@link GeoLatLngBounds}
     * enclosing all finite coordinates in this layer.
     * @returns Valid {@link GeoLatLngBounds}, or `null` when the layer contains no finite coordinates.
     */
    getBounds(): GeoLatLngBounds | null {
        if (this.geojson !== this._boundsSourceRef) {
            this._boundsSourceRef = this.geojson;
            this.bounds = computeGeoJsonBounds(this.geojson) ?? undefined;
        }
        return this.bounds && this.bounds.isValid() ? this.bounds : null;
    }

    /**
     * Compare this layer to another layer by type, source file name, inline position, and tag array identity.
     * @param other Candidate geographic layer to compare against.
     * @returns `true` if `other` is a `GeoJsonLayer` matching file name, offset, line, and `tags` reference; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof GeoJsonLayer &&
            this.file.name === other.file.name &&
            this.fileLocation === other.fileLocation &&
            this.fileLine === other.fileLine &&
            this.tags === other.tags
        );
    }

    /**
     * Evaluate plugin display rules against this layer and store the resolved {@link pathOptions}.
     * @param plugin Active `MapViewPlugin` providing `displayRulesCache`.
     */
    runDisplayRules(plugin: MapViewPlugin) {
        const [_, pathOptions] = plugin.displayRulesCache.runOn(this);
        this.pathOptions = pathOptions ?? {};
    }

    /**
     * Extract human-readable `extraName` (`properties.name`) and `text` (`properties.desc`)
     * from a top-level GeoJSON `Feature` or the first feature of a `FeatureCollection`.
     */
    populateMetadata() {
        if (!this.geojson) return;
        let properties: Record<string, unknown> | null | undefined;
        if (this.geojson.type === 'Feature') {
            properties = this.geojson.properties;
        } else if (
            this.geojson.type === 'FeatureCollection' &&
            this.geojson.features.length > 0
        ) {
            properties = this.geojson.features[0]?.properties;
        }
        if (properties) {
            this.extraName =
                typeof properties.name === 'string' ? properties.name : '';
            this.text =
                typeof properties.desc === 'string' ? properties.desc : '';
        }
    }
}

/** Grouping of a vault file with the `GeoJsonLayer` instances extracted from it. */
export type FileWithGeoJsons = {
    /** Source vault file. */
    file: TFile;
    /** Parsed GeoJSON layers belonging to `file`. */
    layers: GeoJsonLayer[];
};

/**
 * Per-feature wrapper extending {@link BaseGeoLayer} that binds a single hovered or clicked
 * GeoJSON `Feature` (and its index inside a `FeatureCollection`) to its parent {@link GeoJsonLayer}.
 *
 * Passing a `GeoJsonFeatureHandle` to `MarkerPopup.svelte` prevents multi-feature `.geojson`
 * files from displaying feature `#0`'s metadata or elevation profile when inspecting sibling features.
 */
export class GeoJsonFeatureHandle extends BaseGeoLayer {
    /** Parent `GeoJsonLayer` owning the containing file and full GeoJSON document. */
    public parentLayer: GeoJsonLayer;
    /** The specific GeoJSON `Feature` represented by this handle. */
    public feature: Feature<Geometry>;
    /** Zero-based index of {@link feature} inside `parentLayer.geojson.features` (or `0` for standalone `Feature`). */
    public featureIndex: number;
    /** Resolved display title for this feature (`name` -> `title` -> `feature_id` -> filename). */
    public header: string;
    /** Resolved description text for this feature (`desc` -> `description`). */
    public description: string;
    /** Representative WGS84 coordinate for copy-coords and Google Maps actions (lazily resolved when deferred). */
    private _location: GeoLatLng | null = null;
    private _locationResolved = false;
    private _locationResolver: (() => GeoLatLng | null) | null = null;
    /** Optional epistemic/evidence tier badge (e.g. `'[EVIDENCE]'`, `'[INFERENCE]'`, `'[GAP]'`). */
    public evidenceTier: string;
    /** Optional unmodeled metrology/fieldwork residue note (`properties.unmodeled_residue`). */
    public unmodeledResidue: string;
    /** Optional explicit external Google Maps URL (`properties.google_maps_url`). */
    public googleMapsUrl: string;
    /** Resolved cartographic style for swatch rendering and accent coloring. */
    public resolvedStyle: ResolvedFeatureStyle | null;

    /**
     * Construct a per-feature popup/inspection handle for a GeoJSON feature.
     * @param parentLayer Owning `GeoJsonLayer`.
     * @param feature Specific GeoJSON `Feature` bound to the handle.
     * @param featureIndex Zero-based index of `feature` within the parent collection.
     * @param location Representative geographic anchor coordinate, a lazy resolver callback, or `null` if unavailable.
     * @param resolvedStyle Optional resolved cartographic style for the feature.
     */
    constructor(
        parentLayer: GeoJsonLayer,
        feature: Feature<Geometry>,
        featureIndex: number,
        location: GeoLatLng | (() => GeoLatLng | null) | null = null,
        resolvedStyle: ResolvedFeatureStyle | null = null,
    ) {
        super(parentLayer.file);
        this.layerType = 'geojson';
        this.parentLayer = parentLayer;
        this.feature = feature;
        this.featureIndex = featureIndex;
        this.fileLocation = parentLayer.fileLocation;
        this.fileLine = parentLayer.fileLine;
        this.fileHeading = parentLayer.fileHeading;
        this.fileBlock = parentLayer.fileBlock;
        this.tags = parentLayer.tags;
        if (typeof location === 'function') {
            this._location = null;
            this._locationResolved = false;
            this._locationResolver = location;
        } else {
            this._location = location;
            this._locationResolved = true;
            this._locationResolver = null;
        }
        this.resolvedStyle = resolvedStyle;

        const fallbackTitle =
            parentLayer.file.basename || parentLayer.file.name;
        this.header = extractFeatureTitle(feature, fallbackTitle);
        this.description = extractFeatureDescription(feature);
        this.extraName = `Stored in '${parentLayer.file.name}'`;

        const props = (feature?.properties ?? {}) as Record<string, unknown>;
        this.evidenceTier =
            typeof props.evidence_tier === 'string'
                ? props.evidence_tier.trim()
                : '';
        this.unmodeledResidue =
            typeof props.unmodeled_residue === 'string'
                ? props.unmodeled_residue.trim()
                : '';
        this.googleMapsUrl = sanitizeGoogleMapsUrl(props.google_maps_url);
        this.generateId();
    }

    /**
     * Representative WGS84 coordinate for copy-coords and Google Maps actions.
     * Evaluates a deferred resolver at most once on first read so dense MultiPolygons
     * do not pay eager bounds-traversal costs at layer mount time.
     * @returns Representative {@link GeoLatLng}, or `null` if unavailable.
     */
    get location(): GeoLatLng | null {
        if (!this._locationResolved && this._locationResolver) {
            this._locationResolved = true;
            try {
                this._location = this._locationResolver();
            } catch {
                this._location = null;
            }
            this._locationResolver = null;
        }
        return this._location;
    }

    /**
     * Override this feature's representative coordinate directly, clearing any pending lazy resolver.
     * @param value Explicit representative coordinate, or `null` to clear.
     */
    set location(value: GeoLatLng | null) {
        this._location = value;
        this._locationResolved = true;
        this._locationResolver = null;
    }

    /**
     * Assign a deterministic ID combining the parent layer ID and {@link featureIndex}.
     */
    generateId() {
        this.id = `${this.parentLayer?.id ?? 'geojson'}#f${this.featureIndex ?? 0}`;
    }

    /**
     * Compute the WGS84 {@link GeoLatLngBounds} for this feature (falling back to {@link location}).
     * @returns Valid {@link GeoLatLngBounds}, or `null` when no coordinate exists.
     */
    getBounds(): GeoLatLngBounds | null {
        const featureBounds = computeGeoJsonBounds(this.feature);
        if (featureBounds) {
            return featureBounds;
        }
        return this.location && GeoLatLng.isFinite(this.location)
            ? new GeoLatLngBounds(this.location, this.location)
            : null;
    }

    /**
     * Compare two layers by `GeoJsonFeatureHandle` identity (parent layer ID and feature index).
     * @param other Candidate layer to compare against.
     * @returns `true` if `other` refers to the same parent layer and feature index.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof GeoJsonFeatureHandle &&
            other.parentLayer.id === this.parentLayer.id &&
            other.featureIndex === this.featureIndex
        );
    }
}

/**
 * Iteratively extract the first valid finite `[lng, lat]` coordinate from an arbitrary GeoJSON
 * `Geometry` (including deeply nested `GeometryCollection`s) without risking call-stack overflow
 * or scanning thousands of vertices.
 * @param geometry Source GeoJSON geometry to inspect.
 * @returns First finite {@link GeoLatLng} coordinate, or `null` if none exists.
 */
export function extractFirstFiniteGeoJsonCoord(
    geometry: Geometry | null | undefined,
): GeoLatLng | null {
    if (!geometry || typeof geometry !== 'object') return null;
    const geomStack: Geometry[] = [geometry];
    const visited = new Set<object>();
    while (geomStack.length > 0) {
        const g = geomStack.pop();
        if (!g || typeof g !== 'object' || visited.has(g)) continue;
        visited.add(g);
        if (g.type === 'GeometryCollection') {
            if (Array.isArray(g.geometries)) {
                for (let i = g.geometries.length - 1; i >= 0; i--) {
                    const child = g.geometries[i];
                    if (child && typeof child === 'object') {
                        geomStack.push(child);
                    }
                }
            }
            continue;
        }
        if (!('coordinates' in g)) continue;
        const coordStack: unknown[] = [g.coordinates];
        while (coordStack.length > 0) {
            const curr = coordStack.pop();
            if (!Array.isArray(curr) || curr.length === 0) continue;
            if (
                typeof curr[0] === 'number' &&
                typeof curr[1] === 'number' &&
                Number.isFinite(curr[0]) &&
                Number.isFinite(curr[1]) &&
                curr[1] >= -90 &&
                curr[1] <= 90 &&
                curr[0] >= -360 &&
                curr[0] <= 360
            ) {
                return new GeoLatLng(curr[1], curr[0]);
            }
            for (let i = curr.length - 1; i >= 0; i--) {
                if (Array.isArray(curr[i])) {
                    coordStack.push(curr[i]);
                }
            }
        }
    }
    return null;
}

/**
 * Iteratively verify that a GeoJSON `Geometry` (including arbitrarily deep `GeometryCollection`
 * trees) contains only recognized RFC 7946 geometry types with non-empty, finite `[lng, lat]`
 * coordinate tuples so passing the parent feature to MapLibre GL or vector serializers can never
 * throw or produce `NaN` projections.
 *
 * @param geometry Candidate GeoJSON geometry object (or `null`/`undefined`).
 * @returns `true` if every leaf geometry is a recognized type with finite coordinates and at least one coordinate exists; otherwise `false`.
 */
export function hasRenderableFiniteGeometry(
    geometry: Geometry | null | undefined,
): boolean {
    if (!geometry || typeof geometry !== 'object') return false;
    const stack: unknown[] = [geometry];
    const visited = new Set<object>();
    let sawAnyValidCoord = false;
    const checkPos = (pos: unknown): boolean =>
        Array.isArray(pos) &&
        pos.length >= 2 &&
        typeof pos[0] === 'number' &&
        typeof pos[1] === 'number' &&
        Number.isFinite(pos[0]) &&
        Number.isFinite(pos[1]);

    while (stack.length > 0) {
        const g = stack.pop();
        if (!g || typeof g !== 'object') return false;
        if (visited.has(g)) continue;
        visited.add(g);

        const geom = g as {
            type?: unknown;
            geometries?: unknown;
            coordinates?: unknown;
        };
        if (geom.type === 'GeometryCollection') {
            if (!Array.isArray(geom.geometries)) return false;
            const geoms: unknown[] = geom.geometries;
            for (let i = geoms.length - 1; i >= 0; i--) {
                const child: unknown = geoms[i];
                if (!child || typeof child !== 'object') {
                    return false;
                }
                stack.push(child);
            }
            continue;
        }
        if (!Array.isArray(geom.coordinates)) {
            return false;
        }
        const coords: unknown[] = geom.coordinates;

        if (geom.type === 'Point') {
            if (!checkPos(coords)) return false;
            sawAnyValidCoord = true;
        } else if (geom.type === 'MultiPoint' || geom.type === 'LineString') {
            if (coords.length === 0) return false;
            for (let i = 0; i < coords.length; i++) {
                if (!checkPos(coords[i])) return false;
            }
            sawAnyValidCoord = true;
        } else if (geom.type === 'MultiLineString' || geom.type === 'Polygon') {
            if (coords.length === 0) return false;
            for (let r = 0; r < coords.length; r++) {
                const ring: unknown = coords[r];
                if (!Array.isArray(ring) || ring.length === 0) {
                    return false;
                }
                for (let i = 0; i < ring.length; i++) {
                    if (!checkPos(ring[i])) return false;
                }
            }
            sawAnyValidCoord = true;
        } else if (geom.type === 'MultiPolygon') {
            if (coords.length === 0) return false;
            for (let p = 0; p < coords.length; p++) {
                const poly: unknown = coords[p];
                if (!Array.isArray(poly) || poly.length === 0) {
                    return false;
                }
                for (let r = 0; r < poly.length; r++) {
                    const ring: unknown = poly[r];
                    if (!Array.isArray(ring) || ring.length === 0) {
                        return false;
                    }
                    for (let i = 0; i < ring.length; i++) {
                        if (!checkPos(ring[i])) return false;
                    }
                }
            }
            sawAnyValidCoord = true;
        } else {
            return false;
        }
    }
    return sawAnyValidCoord;
}

const fileWriteQueues = new Map<string, Promise<unknown>>();

/**
 * Serialize asynchronous vault writes targeting the same file path so overlapping
 * edit or `appendFeatureToGeoJsonFile` operations execute strictly in order.
 * @param filePath Vault file path used as the serialization lock key.
 * @param task Async read-modify-write callback.
 * @returns Promise resolving to the callback's return value.
 */
function withFileWriteLock<T>(
    filePath: string,
    task: () => Promise<T>,
): Promise<T> {
    const prev = fileWriteQueues.get(filePath) ?? Promise.resolve();
    const next = prev.catch((): void => undefined).then(task);
    const cleanup = next
        .catch((): void => undefined)
        .finally(() => {
            if (fileWriteQueues.get(filePath) === cleanup) {
                fileWriteQueues.delete(filePath);
            }
        });
    fileWriteQueues.set(filePath, cleanup);
    return next;
}

/**
 * Pure helper that splices an edited GeoJSON `Feature` back into its original `GeoJSON`
 * document at `featureIndex` without overwriting sibling features, top-level metadata, or
 * existing feature `properties`.
 *
 * Refuses out-of-range indices (throwing an error rather than silently appending a duplicate
 * or overwriting index 0) and removes stale `bbox` properties whose coordinates are invalidated
 * by the edit.
 * @param originalGeoJson Existing parsed GeoJSON document (`FeatureCollection` or `Feature`).
 * @param featureIndex Zero-based index of the edited feature inside `FeatureCollection.features`.
 * @param updatedFeature Edited GeoJSON `Feature`.
 * @returns New GeoJSON object with only the targeted feature's geometry/properties updated.
 * @throws When `originalGeoJson` is missing/unsupported or `featureIndex` is out of range.
 */
export function spliceEditedFeature(
    originalGeoJson: GeoJSON | null | undefined,
    featureIndex: number,
    updatedFeature: Feature<Geometry>,
): GeoJSON {
    if (!originalGeoJson) {
        throw new Error('Cannot splice edit into empty GeoJSON document.');
    }
    if (!Number.isInteger(featureIndex) || featureIndex < 0) {
        throw new Error(`Invalid GeoJSON feature index: ${featureIndex}`);
    }
    if (originalGeoJson.type === 'FeatureCollection') {
        const features = Array.isArray(originalGeoJson.features)
            ? [...originalGeoJson.features]
            : [];
        if (featureIndex >= features.length) {
            throw new Error(
                `GeoJSON feature index ${featureIndex} is out of bounds (collection has ${features.length} feature(s)).`,
            );
        }
        const existing = features[featureIndex];
        const mergedProps = {
            ...(existing?.properties ?? {}),
            ...(updatedFeature.properties ?? {}),
        };
        const nextFeature: Feature<Geometry> = {
            ...existing,
            ...updatedFeature,
            type: 'Feature',
            geometry: updatedFeature.geometry,
            properties: mergedProps,
        };
        delete nextFeature.bbox;
        features[featureIndex] = nextFeature;

        const nextCollection: FeatureCollection = {
            ...originalGeoJson,
            type: 'FeatureCollection',
            features,
        };
        delete nextCollection.bbox;
        return nextCollection;
    }
    if (originalGeoJson.type === 'Feature') {
        if (featureIndex !== 0) {
            throw new Error(
                `GeoJSON feature index ${featureIndex} is invalid for a standalone Feature.`,
            );
        }
        const mergedProps = {
            ...(originalGeoJson.properties ?? {}),
            ...(updatedFeature.properties ?? {}),
        };
        const nextFeature: Feature<Geometry> = {
            ...originalGeoJson,
            ...updatedFeature,
            type: 'Feature',
            geometry: updatedFeature.geometry,
            properties: mergedProps,
        };
        delete nextFeature.bbox;
        return nextFeature;
    }
    throw new Error(
        `Cannot safely splice edited feature into GeoJSON type "${originalGeoJson.type}".`,
    );
}

/**
 * Type guard checking whether an object exposes an `eachLayer` group iterator.
 * @param value Candidate layer or group.
 * @returns `true` if `value` implements {@link GeoJsonConvertibleGroup}.
 */
function isConvertibleGroup(value: unknown): value is GeoJsonConvertibleGroup {
    return (
        Boolean(value) &&
        typeof value === 'object' &&
        'eachLayer' in (value as Record<string, unknown>) &&
        typeof (value as GeoJsonConvertibleGroup).eachLayer === 'function'
    );
}

/**
 * Reconstruct a complete GeoJSON `Feature` from an edited vector child layer or GeoJSON feature,
 * properly preserving parent `MultiPoint` and `GeometryCollection` geometries when a user drags
 * or edits one child sub-geometry.
 *
 * Returns `null` if the edited layer cannot safely reconstruct the original geometry type
 * (preventing silent replacement of a `MultiPoint` or `GeometryCollection` by a single child).
 * @param editedLayer Edited layer exposing `toGeoJSON()` or a direct GeoJSON `Feature`.
 * @param originalFeature Original GeoJSON `Feature` at `featureIndex` before editing.
 * @param parentFeatureGroup Parent group owning all child layers of `originalFeature` (required for `MultiPoint` / `GeometryCollection`).
 * @returns Reconstructed `Feature<Geometry>`, or `null` if unsafe to serialize.
 */
export function reconstructEditedFeature(
    editedLayer: GeoJsonConvertibleLayer | Feature<Geometry>,
    originalFeature: Feature<Geometry> | undefined,
    parentFeatureGroup?: GeoJsonConvertibleGroup,
): Feature<Geometry> | null {
    const origType = originalFeature?.geometry?.type;

    if (origType === 'MultiPoint') {
        if (!parentFeatureGroup) return null;
        const coordinates: Position[] = [];
        parentFeatureGroup.eachLayer((child) => {
            if (typeof child.toGeoJSON === 'function') {
                const feat = child.toGeoJSON();
                if (
                    feat?.type === 'Feature' &&
                    feat.geometry?.type === 'Point'
                ) {
                    coordinates.push(feat.geometry.coordinates);
                }
            }
        });
        if (coordinates.length === 0) return null;
        return {
            type: 'Feature',
            geometry: {
                type: 'MultiPoint',
                coordinates,
            },
            properties: { ...(originalFeature?.properties ?? {}) },
        };
    }

    if (origType === 'GeometryCollection') {
        if (!parentFeatureGroup) return null;
        const geometries: Geometry[] = [];
        const collectGeoms = (group: GeoJsonConvertibleGroup) => {
            group.eachLayer((child) => {
                if (isConvertibleGroup(child)) {
                    if (typeof child.toGeoJSON === 'function') {
                        const gj = child.toGeoJSON();
                        if (gj?.type === 'Feature' && gj.geometry) {
                            geometries.push(gj.geometry);
                            return;
                        }
                    }
                    collectGeoms(child);
                } else if (typeof child.toGeoJSON === 'function') {
                    const feat = child.toGeoJSON();
                    if (feat?.type === 'Feature' && feat.geometry) {
                        geometries.push(feat.geometry);
                    }
                }
            });
        };
        collectGeoms(parentFeatureGroup);
        const expectedCount =
            originalFeature?.geometry?.type === 'GeometryCollection'
                ? originalFeature.geometry.geometries.length
                : 0;
        if (
            geometries.length === 0 ||
            (expectedCount > 0 && geometries.length !== expectedCount)
        ) {
            return null;
        }
        return {
            type: 'Feature',
            geometry: {
                type: 'GeometryCollection',
                geometries,
            },
            properties: { ...(originalFeature?.properties ?? {}) },
        };
    }

    if (
        'type' in editedLayer &&
        editedLayer.type === 'Feature' &&
        'geometry' in editedLayer &&
        editedLayer.geometry
    ) {
        return editedLayer;
    }

    if (
        !('toGeoJSON' in editedLayer) ||
        typeof editedLayer.toGeoJSON !== 'function'
    ) {
        return null;
    }
    const serialized = editedLayer.toGeoJSON();
    if (!serialized || serialized.type !== 'Feature' || !serialized.geometry) {
        return null;
    }
    return serialized;
}

/**
 * Pure helper that appends a newly drawn GeoJSON `Feature` onto an existing GeoJSON document,
 * upgrading a standalone `Feature` or empty payload into a `FeatureCollection` while preserving
 * all existing features and top-level metadata.
 * @param originalGeoJson Existing parsed GeoJSON document, or `null` if starting fresh.
 * @param newFeature Newly created GeoJSON `Feature` to append.
 * @returns RFC 7946 `FeatureCollection` containing all prior features plus `newFeature`.
 */
export function appendFeatureToGeoJson(
    originalGeoJson: GeoJSON | null | undefined,
    newFeature: Feature<Geometry>,
): FeatureCollection {
    if (!originalGeoJson) {
        return {
            type: 'FeatureCollection',
            features: [newFeature],
        };
    }
    if (originalGeoJson.type === 'FeatureCollection') {
        const existing = Array.isArray(originalGeoJson.features)
            ? originalGeoJson.features
            : [];
        return {
            ...originalGeoJson,
            type: 'FeatureCollection',
            features: [...existing, newFeature],
        };
    }
    if (originalGeoJson.type === 'Feature') {
        return {
            type: 'FeatureCollection',
            features: [originalGeoJson, newFeature],
        };
    }
    return {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                geometry: originalGeoJson,
                properties: {},
            },
            newFeature,
        ],
    };
}

/**
 * Append a newly drawn GeoJSON `Feature` cleanly to an existing standalone `.geojson` vault file
 * without clobbering sibling features or metadata. Operations targeting the same file path are
 * serialized via an internal write queue, and malformed non-empty files abort with an error
 * instead of silently overwriting disk contents.
 * @param newFeature Styled RFC 7946 `Feature` to append.
 * @param file Target `.geojson` vault file.
 * @param app Obsidian `App` instance used to read and modify the file.
 * @returns Promise resolving to the updated `FeatureCollection`.
 * @throws When the existing non-empty `.geojson` file cannot be parsed as valid JSON.
 */
export async function appendFeatureToGeoJsonFile(
    newFeature: Feature<Geometry>,
    file: TFile,
    app: App,
): Promise<FeatureCollection> {
    return withFileWriteLock(file.path, async () => {
        const raw = await app.vault.read(file);
        const trimmed = raw.trim();
        let parsed: GeoJSON | null = null;
        if (trimmed.length > 0) {
            parsed = convertToGeoJson(trimmed, 'geojson');
            if (!parsed) {
                throw new Error(
                    `Refusing to append to "${file.name}": existing file is not valid GeoJSON.`,
                );
            }
        }
        const updated = appendFeatureToGeoJson(parsed, newFeature);
        delete updated.bbox;
        await app.vault.modify(file, JSON.stringify(updated, null, 2) + '\n');
        return updated;
    });
}

/**
 * Compute a deterministic identifier for a `GeoJsonLayer` from its filename and optional inline location.
 * @param fileName File name (`TFile.name`) hashed via `djb2Hash`.
 * @param fileLocation Optional 0-based character offset of an inline GeoJSON block.
 * @param fileLine Optional 0-based line index fallback when `fileLocation` is absent.
 * @returns Deterministic layer ID string.
 */
function generateLayerId(
    fileName: string,
    fileLocation?: number,
    fileLine?: number,
): string {
    return (
        djb2Hash(fileName) +
        'loc-' +
        (fileLocation
            ? fileLocation
            : fileLine
              ? 'nofileloc' + fileLine
              : 'nofileline')
    );
}

/**
 * Convert raw text content of a supported track/vector format (`geojson`, `gpx`, `kml`, `tcx`)
 * into a GeoJSON object.
 *
 * XML formats are parsed via `DOMParser` and converted using `@tmcw/togeojson`; malformed XML
 * (`<parsererror>`) or JSON parse exceptions return `null` instead of throwing.
 * @param content Raw UTF-8 text of the track or GeoJSON file.
 * @param extension Lowercase file extension (`'geojson'`, `'gpx'`, `'kml'`, or `'tcx'`).
 * @returns Parsed `GeoJSON` object, or `null` if the extension is unsupported or parsing fails.
 */
export function convertToGeoJson(content: string, extension: string): GeoJSON {
    let geojson: GeoJSON = null;
    try {
        if (extension === 'geojson') {
            geojson = JSON.parse(content) as GeoJSON;
        } else if (
            extension === 'gpx' ||
            extension === 'kml' ||
            extension === 'tcx'
        ) {
            const DomParserCtor =
                typeof window !== 'undefined' ? window.DOMParser : DOMParser;
            const domParser = new DomParserCtor();
            const doc = domParser.parseFromString(content, 'application/xml');
            if (doc.getElementsByTagName('parsererror').length > 0) {
                return null;
            }
            geojson =
                extension === 'gpx'
                    ? toGeoJson.gpx(doc)
                    : extension === 'kml'
                      ? toGeoJson.kml(doc)
                      : toGeoJson.tcx(doc);
        }
    } catch (e) {
        console.error(`Error parsing path of type ${extension}:`, e);
    }
    return geojson;
}

/**
 * Parse standalone GeoJSON/GPX/KML/TCX files and inline ```` ```geojson ```` blocks inside
 * opted-in Markdown notes into styled `GeoJsonLayer` instances.
 * @param files Vault files to inspect (unsupported extensions are skipped).
 * @param settings Plugin settings controlling inline-location opt-in and debug timing logs.
 * @param app Obsidian `App` instance used for metadata lookups and vault reads.
 * @param plugin Active `MapViewPlugin` used to run display rules on all constructed layers.
 * @returns Promise resolving to all parsed and styled `GeoJsonLayer` instances.
 */
export async function buildGeoJsonLayers(
    files: TFile[],
    settings: PluginSettings,
    app: App,
    plugin: MapViewPlugin,
): Promise<BaseGeoLayer[]> {
    const layers: BaseGeoLayer[] = [];
    const startTime = settings.debug ? performance.now() : 0;
    const excludedPaths = settings?.excludedGeoJsonPaths;
    for (const file of files) {
        if (isPathExcludedByPatterns(file.path, excludedPaths)) {
            continue;
        }
        if (file.extension === 'md') {
            const metadata = app.metadataCache.getFileCache(file);
            const frontMatter = metadata?.frontmatter;
            if (hasFrontMatterLocations(frontMatter, metadata, settings)) {
                // Search for an inline GeoJSON
                const content = await app.vault.read(file);
                const matches = content.matchAll(regex.INLINE_GEOJSON);
                for (const match of matches) {
                    try {
                        const geoJsonString = match.groups?.content;
                        if (geoJsonString) {
                            const geoJson = JSON.parse(
                                geoJsonString,
                            ) as GeoJSON;
                            if (
                                geoJson &&
                                typeof geoJson === 'object' &&
                                Object.keys(geoJson).length > 0
                            ) {
                                const layer = new GeoJsonLayer(file);
                                layer.geojson = geoJson;
                                layer.fileLocation = match.index;
                                layer.fileLine =
                                    content
                                        .substring(0, layer.fileLocation)
                                        .split('\n').length - 1;
                                const [heading, block] =
                                    getHeadingAndBlockForFilePosition(
                                        metadata,
                                        layer.fileLocation,
                                    );
                                layer.fileHeading = heading;
                                layer.fileBlock = block;
                                layer.populateMetadata();
                                layer.generateId();
                                if (match.groups.tags)
                                    addTagsToLayer(layer, match.groups.tags);
                                layer.sourceType = 'geojson';
                                layers.push(layer);
                            }
                        }
                    } catch (e) {
                        console.error(
                            `Error converting inline GeoJSON in file ${file.name}:`,
                            e,
                        );
                    }
                }
            }
        } else if (file.extension === 'geojson') {
            try {
                const content = await app.vault.read(file);
                const layer = new GeoJsonLayer(file);
                layer.geojson = convertToGeoJson(content, 'geojson');
                layer.sourceType = 'geojson';
                layer.populateMetadata();
                layers.push(layer);
            } catch (e) {
                console.error(`Error parsing geojson in ${file.name}`, e);
            }
        } else if (
            file.extension === 'gpx' ||
            file.extension === 'kml' ||
            file.extension === 'tcx'
        ) {
            const content = await app.vault.read(file);
            try {
                const geojson = convertToGeoJson(content, file.extension);
                const layer = new GeoJsonLayer(file);
                layer.geojson = geojson;
                layer.populateMetadata();
                layer.generateId();
                layer.sourceType = 'gpx';
                layers.push(layer);
            } catch (e) {
                console.error(`Error reading path from ${file.name}:`, e);
            }
        }
    }
    // Calculate display rules
    for (const layer of layers) {
        layer.runDisplayRules(plugin);
    }
    if (settings.debug) {
        console.debug(
            `buildGeoJsonLayers: ${(performance.now() - startTime).toFixed(1)}ms`,
        );
    }
    return layers;
}

/**
 * Serialize a GeoJSON payload into a Markdown fenced ```` ```geojson ```` code block
 * followed optionally by a line of inline `tag:` tokens.
 * @param geojson GeoJSON payload to stringify.
 * @param tags Inline tags to format beneath the fenced block when non-empty.
 * @returns Formatted Markdown snippet ending with a trailing newline.
 */
function geoJsonString(geojson: GeoJSON, tags: string[]) {
    let geoJsonString = `\`\`\`geojson
${JSON.stringify(geojson)}
\`\`\`\n`;
    if (tags.length > 0) {
        geoJsonString += makeInlineTagsList(tags) + '\n';
    }
    return geoJsonString;
}

/**
 * Append a new inline ```` ```geojson ```` fenced block to a Markdown note (under an optional
 * heading) and ensure the note has inline-location frontmatter enabled.
 * @param geojson GeoJSON object to persist.
 * @param file Target Markdown note.
 * @param heading Optional heading under which to insert the block, or `null` to append at EOF.
 * @param tags Inline tags to attach below the fenced GeoJSON block.
 * @param app Obsidian `App` instance for vault modifications.
 * @param settings Plugin settings used by `verifyOrAddFrontMatterForInline`.
 * @returns Promise resolving once the block and frontmatter have been written.
 */
export async function createGeoJsonInFile(
    geojson: GeoJSON,
    file: TFile,
    heading: string | null,
    tags: string[],
    app: App,
    settings: PluginSettings,
) {
    await appendToNoteAtHeadingOrEnd(
        file,
        heading,
        '\n' + geoJsonString(geojson, tags),
        app,
    );
    await verifyOrAddFrontMatterForInline(app, null, file, settings);
}

/**
 * Persist edits to an existing `GeoJsonLayer` back to its backing vault file.
 *
 * Only layers with `sourceType === 'geojson'` are editable; attempting to edit a GPX/KML/TCX
 * layer displays a user `Notice` and exits without modifying disk. When `featureIndex` is supplied,
 * {@link spliceEditedFeature} replaces only that index (reading the latest on-disk GeoJSON first
 * for standalone files) and aborts with a `Notice` if the index is invalid or out of bounds.
 * Writes targeting the same file path are serialized and `layer.geojson` is updated only after
 * the vault write succeeds.
 * @param layer The existing `GeoJsonLayer` whose backing file should be updated.
 * @param geojson Updated GeoJSON payload (either full document or single edited `Feature` when `featureIndex` is passed).
 * @param _settings Plugin settings (reserved parameter, unused).
 * @param app Obsidian `App` instance used to read and modify the vault file.
 * @param featureIndex Optional 0-based index of the edited feature inside a `FeatureCollection`.
 * @returns Promise resolving to `true` if changes were persisted, or `false` if aborted or failed.
 */
export async function editGeoJson(
    layer: GeoJsonLayer,
    geojson: GeoJSON,
    _settings: PluginSettings,
    app: App,
    featureIndex?: number,
): Promise<boolean> {
    if (layer.sourceType !== 'geojson') {
        new Notice(
            'The edit tool currently supports only GeoJSON paths. Your changes will not be saved.',
        );
        return false;
    }

    return withFileWriteLock(layer.file.path, async () => {
        const computePayload = (baseGeoJson: GeoJSON | undefined): GeoJSON => {
            if (typeof featureIndex !== 'number') {
                return geojson;
            }
            if (geojson?.type !== 'Feature') {
                throw new Error(
                    'Feature-level edit requires a GeoJSON Feature payload.',
                );
            }
            return spliceEditedFeature(baseGeoJson, featureIndex, geojson);
        };

        try {
            if (layer.fileLocation) {
                const fileContent = await app.vault.read(layer.file);
                const contentBeforeGeoJson = fileContent.substring(
                    0,
                    layer.fileLocation,
                );
                const contentAfterGeoJson = fileContent.substring(
                    layer.fileLocation,
                );
                const match = contentAfterGeoJson.match(regex.INLINE_GEOJSON);
                if (!match) {
                    console.warn(
                        `No GeoJSON block found at the specified location in ${layer.file.name}`,
                    );
                    return false;
                }
                const diskBlock = match.groups?.content
                    ? convertToGeoJson(match.groups.content, 'geojson')
                    : null;
                const payloadToWrite = computePayload(
                    diskBlock ?? layer.geojson,
                );
                const matchEnd = match[0].length;
                const newContent =
                    contentBeforeGeoJson +
                    geoJsonString(payloadToWrite, layer.tags) +
                    contentAfterGeoJson.substring(matchEnd);
                await app.vault.modify(layer.file, newContent);
                layer.geojson = payloadToWrite;
                return true;
            }

            let baseGeoJson: GeoJSON | undefined = layer.geojson;
            if (typeof featureIndex === 'number') {
                const diskRaw = await app.vault.read(layer.file);
                if (typeof diskRaw === 'string' && diskRaw.trim().length > 0) {
                    const parsedDisk = convertToGeoJson(diskRaw, 'geojson');
                    if (parsedDisk) {
                        baseGeoJson = parsedDisk;
                    }
                }
            }
            const payloadToWrite = computePayload(baseGeoJson);
            const serialized =
                typeof featureIndex === 'number'
                    ? JSON.stringify(payloadToWrite, null, 2) + '\n'
                    : JSON.stringify(payloadToWrite);
            await app.vault.modify(layer.file, serialized);
            layer.geojson = payloadToWrite;
            return true;
        } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            console.error(
                `Failed to save GeoJSON edit to ${layer.file.name}:`,
                err,
            );
            new Notice(`Could not save GeoJSON edit: ${msg}`);
            return false;
        }
    });
}

/** Alias for {@link editGeoJson} persisting GeoJSON feature/document edits to disk. */
export const saveGeoJsonEdit = editGeoJson;
