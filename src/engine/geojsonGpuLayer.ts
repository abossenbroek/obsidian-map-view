/**
 * @module engine/geojsonGpuLayer
 *
 * Pure-WebGL v7.0 GPU rendering stack for all GeoJSON, GPX, KML, and TCX vector
 * overlays on {@link MapEngine}.
 *
 * Replaces legacy Leaflet vector renderers, SVG `<pattern>` defs, and JS per-frame
 * arrow decorators (`arrowDecorators.ts`) with a unified 5-source, 22-layer MapLibre
 * GL JS v5 declarative overlay pipeline + custom WebGL2 `fwidth()` hatch shader.
 *
 * @remarks
 * Bottom-to-top 5-source batched GPU stack z-order (within each source, features sort
 * stably by `_mvSortKey = layerRank * 10_000 + round(style.zIndex)`):
 * 1. **`mv-geo-polys`** (`promoteId: '_mvKey'`, `maxzoom: 16`, `tolerance: 0.5`):
 *    - `mv-geo-polys-fill`: data-driven `fill-color` & `fill-opacity` with `activeFeatureExpr` (`hover || highlight`).
 *    - `mv-geo-polys-procedural-hatch`: Technique #3 zero-aliasing screen-space `fwidth()` hatch shader
 *      ({@link ProceduralHatchLayer}) — primary hatch path on WebGL2 or WebGL1 + `OES_standard_derivatives`.
 *    - `mv-geo-polys-pattern`: automatic {@link SpriteAtlas} HiDPI `fill-pattern` fallback when
 *      procedural hatching is unsupported; keeps `_mvPatternOpacity = 1` because `SpriteAtlas`
 *      bakes `style.pattern.opacity * opacityMultiplier` into the sprite pixels (preventing quadratic dimming).
 *    - `mv-geo-polys-outline` + 5 dash-preset sub-layers (`dashed`, `dotted`, `dash-dot`, `long-dash`,
 *      `rail-ticks`), all wired with `activeFeatureExpr` stroke-width boosts.
 * 2. **`mv-geo-fov`** (`promoteId: '_mvKey'`, `maxzoom: 16`, `tolerance: 0.5`):
 *    - `mv-geo-fov-fill`, `mv-geo-fov-outline`, `mv-geo-fov-rings`: geodesic camera FOV wedges,
 *      dashed centerline sightlines, and concentric range rings (capped at 8) in pure `[lng, lat]` GeoJSON.
 * 3. **`mv-geo-lines`** (`promoteId: '_mvKey'`, `maxzoom: 16`, `tolerance: 0.5`):
 *    - `mv-geo-lines-solid` + 5 dash-preset sub-layers (`dashed`, `dotted`, `dash-dot`, `long-dash`,
 *      `rail-ticks`), all wired with `activeFeatureExpr` (`hover || highlight`) width boosts.
 *    - `mv-geo-lines-arrows`: Technique #7 GPU `symbol-placement: 'line'` flow chevrons (`0 ms` JS/frame)
 *      with optional reduced-motion-aware animated flow pulse.
 * 4. **`mv-geo-edge-labels`** (`promoteId: '_mvKey'`, `maxzoom: 16`, `tolerance: 0.5`):
 *    - `mv-geo-edge-labels`: offline-safe Canvas2D label pill sprites ({@link SpriteAtlas}) positioned
 *      at cardinal/midpoint anchors along boundary lines, polygon rings, and FOV sightlines.
 * 5. **`mv-geo-points`** (`promoteId: '_mvKey'`, `maxzoom: 16`, `tolerance: 0.5`):
 *    - `mv-geo-points-circles`: GPU `circle` layer for lightweight `dot` and plain `circle` points.
 *    - `mv-geo-points-symbols`: GPU `symbol` layer for geometric shapes (`square`, `diamond`, `triangle`,
 *      `star`, `cross`, `hexagon`, `pin`, `ring`, `crosshair`) and letter-in-shape markers via {@link SpriteAtlas}.
 *
 * Key invariants:
 * - **Technique #6 Overzoom Freeze (`maxzoom: 16`, `tolerance: 0.5`)**: stops MapLibre's geojson-vt
 *   worker from exponentially re-tiling GeoJSON overlays at z17–z22 while keeping crisp GPU overzooming.
 * - **Adversarial Finite-Geometry Sanitizer**: strips unknown geometry types, cyclic `GeometryCollection`
 *   references (`WeakSet`), nesting depth `> 64`, DAG node explosions (`> 100,000`), and non-finite coords.
 * - **`_mvOrigFeatureIndex` Preservation**: query-filtered GeoJSON slices stamped with `_mvOrigFeatureIndex`
 *   preserve their original on-disk feature index in `_mvKey` and {@link GeoJsonFeatureRecord.featureIndex}.
 */

import type {
    Feature,
    FeatureCollection,
    GeoJSON,
    Geometry,
    GeometryCollection,
    LineString,
    MultiLineString,
    MultiPoint,
    MultiPolygon,
    Point,
    Polygon,
    Position,
} from 'geojson';
import type {
    CustomLayerInterface,
    ExpressionSpecification,
    FilterSpecification,
    LayerSpecification,
    SourceSpecification,
} from 'maplibre-gl';
import {
    buildFovWedgePoints,
    buildRangeRingPoints,
    type CameraFovSpec,
    computeFrameWidthKm,
    destinationPoint,
    extractFovSpecFromProperties,
    normalizeBearingDeg,
} from 'src/cartography/fovGeometry';
import {
    clampNumber,
    type EdgeLabelPosition,
    type ResolvedFeatureStyle,
    resolveFeatureStyle,
    type StrokeDashPreset,
} from 'src/cartography/geojsonStyleResolver';
import type {
    MapEngine,
    MapLibreEngineInstanceLike,
} from 'src/engine/mapEngine';
import {
    type HatchPolygonFeature,
    ProceduralHatchLayer,
} from 'src/engine/proceduralHatchLayer';
import {
    buildPatternSpriteId,
    type GeoJsonShapeKind,
    resolveMarkerColor,
    SDF_SPRITE_IDS,
    type SpriteAtlas,
    type SpriteImageData,
    type SpriteTheme,
} from 'src/icons/spriteAtlas';

/** Canonical MapLibre GeoJSON source IDs owned by {@link GeoJsonGpuLayer}. */
export const GEOJSON_GPU_SOURCE_IDS = {
    POLYS: 'mv-geo-polys',
    FOV: 'mv-geo-fov',
    LINES: 'mv-geo-lines',
    EDGE_LABELS: 'mv-geo-edge-labels',
    POINTS: 'mv-geo-points',
} as const;

/** Union of all GPU GeoJSON source IDs owned by {@link GeoJsonGpuLayer}. */
export type GeoJsonGpuSourceId =
    (typeof GEOJSON_GPU_SOURCE_IDS)[keyof typeof GEOJSON_GPU_SOURCE_IDS];

/** Canonical MapLibre layer IDs registered by {@link GeoJsonGpuLayer}. */
export const GEOJSON_GPU_LAYER_IDS = {
    POLYS_FILL: 'mv-geo-polys-fill',
    POLYS_PROCEDURAL_HATCH: 'mv-geo-polys-procedural-hatch',
    POLYS_PATTERN: 'mv-geo-polys-pattern',
    POLYS_OUTLINE: 'mv-geo-polys-outline',
    POLYS_OUTLINE_DASHED: 'mv-geo-polys-outline-dashed',
    POLYS_OUTLINE_DOTTED: 'mv-geo-polys-outline-dotted',
    POLYS_OUTLINE_DASH_DOT: 'mv-geo-polys-outline-dash-dot',
    POLYS_OUTLINE_LONG_DASH: 'mv-geo-polys-outline-long-dash',
    POLYS_OUTLINE_RAIL_TICKS: 'mv-geo-polys-outline-rail-ticks',
    FOV_FILL: 'mv-geo-fov-fill',
    FOV_OUTLINE: 'mv-geo-fov-outline',
    FOV_RINGS: 'mv-geo-fov-rings',
    LINES_SOLID: 'mv-geo-lines-solid',
    LINES_DASHED: 'mv-geo-lines-dashed',
    LINES_DOTTED: 'mv-geo-lines-dotted',
    LINES_DASH_DOT: 'mv-geo-lines-dash-dot',
    LINES_LONG_DASH: 'mv-geo-lines-long-dash',
    LINES_RAIL_TICKS: 'mv-geo-lines-rail-ticks',
    LINES_ARROWS: 'mv-geo-lines-arrows',
    EDGE_LABELS: 'mv-geo-edge-labels',
    POINTS_CIRCLES: 'mv-geo-points-circles',
    POINTS_SYMBOLS: 'mv-geo-points-symbols',
} as const;

/** Union of all GPU layer IDs registered by {@link GeoJsonGpuLayer}. */
export type GeoJsonGpuLayerId =
    (typeof GEOJSON_GPU_LAYER_IDS)[keyof typeof GEOJSON_GPU_LAYER_IDS];

/** Maximum recursion nesting depth permitted when sanitizing `GeometryCollection` trees. */
export const MAX_GEOMETRY_DEPTH = 64;

/** Technique #6 overzoom-freeze maximum tile zoom for GeoJSON overlay sources. */
export const GEOJSON_GPU_MAXZOOM = 16;

/** Technique #6 Douglas-Peucker simplification tolerance for GeoJSON overlay sources. */
export const GEOJSON_GPU_TOLERANCE = 0.5;

/** Non-solid stroke dash presets mapped to MapLibre `line-dasharray` paint arrays. */
type NonSolidDashPreset = Exclude<StrokeDashPreset, 'solid'>;

const DASH_PRESET_ARRAYS: Readonly<Record<NonSolidDashPreset, number[]>> = {
    dashed: [4, 2],
    dotted: [1, 2.2],
    'dash-dot': [5, 2, 1, 2],
    'long-dash': [8, 3],
    'rail-ticks': [1, 4],
};

const DASH_PRESET_LINE_LAYERS: ReadonlyArray<{
    preset: NonSolidDashPreset;
    lineLayerId: GeoJsonGpuLayerId;
    polyOutlineLayerId: GeoJsonGpuLayerId;
}> = [
    {
        preset: 'dashed',
        lineLayerId: GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
        polyOutlineLayerId: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASHED,
    },
    {
        preset: 'dotted',
        lineLayerId: GEOJSON_GPU_LAYER_IDS.LINES_DOTTED,
        polyOutlineLayerId: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DOTTED,
    },
    {
        preset: 'dash-dot',
        lineLayerId: GEOJSON_GPU_LAYER_IDS.LINES_DASH_DOT,
        polyOutlineLayerId: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASH_DOT,
    },
    {
        preset: 'long-dash',
        lineLayerId: GEOJSON_GPU_LAYER_IDS.LINES_LONG_DASH,
        polyOutlineLayerId: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_LONG_DASH,
    },
    {
        preset: 'rail-ticks',
        lineLayerId: GEOJSON_GPU_LAYER_IDS.LINES_RAIL_TICKS,
        polyOutlineLayerId: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_RAIL_TICKS,
    },
];

const ANIMATED_DASH_FRAMES: ReadonlyArray<number[]> = [
    [0, 1, 3, 2],
    [0, 2, 2, 2],
    [1, 2, 3, 0],
    [4, 2],
];

const EXTRA_SHAPE_KINDS = new Set<GeoJsonShapeKind>([
    'star',
    'cross',
    'hexagon',
    'emoji-pin',
    'emoji',
]);

const CARDINAL_VECTORS: Readonly<
    Record<Exclude<EdgeLabelPosition, 'auto' | 'center'>, [number, number]>
> = {
    N: [1, 0],
    NE: [Math.SQRT1_2, Math.SQRT1_2],
    E: [0, 1],
    SE: [-Math.SQRT1_2, Math.SQRT1_2],
    S: [-1, 0],
    SW: [-Math.SQRT1_2, -Math.SQRT1_2],
    W: [0, -1],
    NW: [Math.SQRT1_2, -Math.SQRT1_2],
};

/** Hard node safety cap against exponential DAG amplification during geometry sanitization. */
const MAX_SANITIZE_NODES = 100_000;

/** Leaf GeoJSON geometry union (excludes nested `GeometryCollection`). */
export type RenderableLeafGeometry = Exclude<Geometry, GeometryCollection>;

/** Flattened, finite-validated feature entry emitted by {@link flattenRenderableFeatures}. */
export interface FlattenedRenderableFeature {
    /** Zero-based index of the source feature inside its parent `FeatureCollection` (or `0`). */
    featureIndex: number;
    /** Original parent GeoJSON feature (preserving full `properties` and metadata). */
    feature: Feature<Geometry>;
    /** Sanitized concrete leaf geometry guaranteed to contain only finite coordinates. */
    geometry: RenderableLeafGeometry;
}

/** Optional layer-level styling, opacity, and sub-group filter overrides for {@link GeoJsonGpuInput}. */
export interface GeoJsonGpuStyleOverride {
    /** Fallback stroke CSS color (e.g. from Display Rules). */
    strokeColor?: string;
    /** Fallback fill CSS color. */
    fillColor?: string;
    /** Fallback stroke opacity in `[0, 1]`. */
    strokeOpacity?: number;
    /** Layer-level opacity multiplier in `[0, 1]` (e.g. from Layer Manager sliders). */
    opacityMultiplier?: number;
    /** Hidden sub-group keys (`groupKey` or `<filePath>::<groupKey>`). */
    hiddenSubGroups?: ReadonlySet<string> | readonly string[];
    /** When `true`, suppresses `Point`/`MultiPoint` features in this layer. */
    hidePoints?: boolean;
    /** When `true`, suppresses Camera FOV wedges, sightlines, and range rings in this layer. */
    hideFov?: boolean;
    /** When `false`, suppresses offline FOV midpoint distance/azimuth pill badges (default `true`). */
    showFovMidpointBadges?: boolean;
}

/** Single logical GeoJSON/GPX/KML layer managed by {@link GeoJsonGpuLayer}. */
export interface GeoJsonGpuInput {
    /** Stable unique layer identifier (typically `GeoJsonLayer.id`). */
    layerId: string;
    /** Vault file path or logical source path for attribution and sub-group keys. */
    filePath: string;
    /** Parsed GeoJSON payload (`FeatureCollection`, `Feature`, or bare `Geometry`). */
    geojson: GeoJSON | null | undefined;
    /** Whether this layer is currently visible (default `true`). */
    visible?: boolean;
    /** Relative stacking order (higher values draw above lower values). */
    zOrder?: number;
    /** Optional layer-level style override and visibility sub-filters. */
    styleOverride?: GeoJsonGpuStyleOverride;
}

/** `O(1)` lookup record keyed by promoted GPU feature key (`_mvKey`). */
export interface GeoJsonFeatureRecord {
    /** Promoted GPU feature ID (`_mvKey`). */
    key: string;
    /** Owning logical layer ID (`GeoJsonGpuInput.layerId`). */
    layerId: string;
    /** Owning vault file path (`GeoJsonGpuInput.filePath`). */
    filePath: string;
    /** Zero-based index of the feature in the source GeoJSON document. */
    featureIndex: number;
    /** Original GeoJSON feature. */
    feature: Feature<Geometry>;
    /** Resolved Simplestyle + Extended Cartographic styling. */
    resolvedStyle: ResolvedFeatureStyle;
    /** GPU source IDs containing geometry emitted for this feature (used by `setHoveredFeature`). */
    sourceIds: GeoJsonGpuSourceId[];
}

/**
 * Minimal structural subset of {@link MapEngine} consumed by {@link GeoJsonGpuLayer}.
 * Satisfied directly by {@link MapEngine} and cleanly mockable in headless unit tests.
 */
export interface GeoJsonGpuEngineLike {
    setOverlaySource(id: string, spec: SourceSpecification): void;
    setGeoJsonData(id: string, data: GeoJSON): void;
    removeOverlaySource(id: string): void;
    addOverlayLayer(
        layerSpec: LayerSpecification | CustomLayerInterface,
        beforeId?: string,
    ): void;
    removeOverlayLayer(id: string): void;
    setPaintProperty(layerId: string, prop: string, value: unknown): void;
    setFeatureState(
        sourceId: string,
        featureId: string | number,
        state: Record<string, unknown>,
        sourceLayer?: string,
    ): void;
    removeFeatureState(
        sourceId: string,
        featureId?: string | number,
        key?: string,
        sourceLayer?: string,
    ): void;
    getSpriteAtlas(): SpriteAtlas;
    getRawMap(): MapLibreEngineInstanceLike | null;
    on(
        event: string,
        fnOrLayerId: string | ((event: unknown) => void),
        fn?: (event: unknown) => void,
    ): void;
    off(
        event: string,
        fnOrLayerId: string | ((event: unknown) => void),
        fn?: (event: unknown) => void,
    ): void;
}

/** Configuration options for constructing {@link GeoJsonGpuLayer}. */
export interface GeoJsonGpuLayerOptions {
    /** Optional externally constructed {@link ProceduralHatchLayer} instance. */
    proceduralHatchLayer?: ProceduralHatchLayer;
    /**
     * Optional override controlling whether procedural WebGL2 `fwidth()` hatching is active.
     * When omitted, delegates dynamically to `proceduralHatchLayer.isSupported()`.
     */
    supportsProceduralHatch?: boolean | (() => boolean);
    /** Theme used when rasterizing offline Canvas2D edge-label & FOV pill sprites (default `'auto'`). */
    labelTheme?: SpriteTheme;
    /** Optional owning `Window` for reduced-motion detection and flow animation timers. */
    ownerWindow?: Window | null;
}

// ============================================================================
// Pure Finite-Geometry Sanitization & Cartographic Geometry Helpers
// ============================================================================

/**
 * Validate and normalize a single GeoJSON coordinate position `[lng, lat(, z)]`.
 * Rejects non-arrays, non-finite numbers (`NaN`/`Infinity`), and out-of-range coordinates.
 *
 * @param pos Candidate coordinate tuple.
 * @returns Clean finite `Position` tuple, or `null` if invalid.
 */
function sanitizePosition(pos: unknown): Position | null {
    if (!Array.isArray(pos) || pos.length < 2) {
        return null;
    }
    const lng: unknown = pos[0];
    const lat: unknown = pos[1];
    if (
        typeof lng !== 'number' ||
        typeof lat !== 'number' ||
        !Number.isFinite(lng) ||
        !Number.isFinite(lat)
    ) {
        return null;
    }
    if (lat < -90 || lat > 90 || lng < -360 || lng > 360) {
        return null;
    }
    if (pos.length >= 3) {
        const z: unknown = pos[2];
        if (typeof z === 'number' && Number.isFinite(z)) {
            return [lng, lat, z];
        }
    }
    return [lng, lat];
}

/**
 * Sanitize a linear coordinate sequence (`LineString` or `Polygon` ring).
 * Rejects the entire sequence if any coordinate is non-finite or malformed.
 *
 * @param raw Candidate array of coordinate tuples.
 * @returns Sanitized `Position[]`, or `null` if any entry is invalid.
 */
function sanitizePositionList(raw: unknown): Position[] | null {
    if (!Array.isArray(raw) || raw.length === 0) {
        return null;
    }
    const out: Position[] = [];
    for (let i = 0; i < raw.length; i++) {
        const pt = sanitizePosition(raw[i]);
        if (!pt) return null;
        out.push(pt);
    }
    return out;
}

/**
 * Sanitize and validate a closed RFC 7946 linear ring (`>= 3` distinct vertices,
 * all finite, automatically closed if the closing vertex was omitted).
 *
 * @param raw Candidate polygon ring array.
 * @returns Closed finite `Position[]` with at least 4 entries (`>= 3` unique vertices), or `null` if degenerate/invalid.
 */
function sanitizePolygonRing(raw: unknown): Position[] | null {
    const pts = sanitizePositionList(raw);
    if (!pts || pts.length < 3) {
        return null;
    }
    // Count consecutive-deduplicated distinct vertices (excluding closing vertex matching first)
    const distinct: Position[] = [];
    for (let i = 0; i < pts.length; i++) {
        const curr = pts[i];
        const prev = distinct[distinct.length - 1];
        if (prev && prev[0] === curr[0] && prev[1] === curr[1]) {
            continue;
        }
        distinct.push(curr);
    }
    if (distinct.length >= 2) {
        const first = distinct[0];
        const last = distinct[distinct.length - 1];
        if (first[0] === last[0] && first[1] === last[1]) {
            distinct.pop();
        }
    }
    if (distinct.length < 3) {
        return null;
    }
    // Close ring per RFC 7946 §3.1.6
    distinct.push([...distinct[0]]);
    return distinct;
}

/**
 * Sanitize polygon rings (`rings[0]` outer ring, `rings[1..]` optional hole rings).
 * Rejects the polygon if the outer ring is invalid/degenerate; silently drops invalid holes.
 *
 * @param raw Candidate array of polygon rings.
 * @returns Validated `Position[][]` rings, or `null` if the outer ring is invalid.
 */
function sanitizePolygonRings(raw: unknown): Position[][] | null {
    if (!Array.isArray(raw) || raw.length === 0) {
        return null;
    }
    const outer = sanitizePolygonRing(raw[0]);
    if (!outer) {
        return null;
    }
    const rings: Position[][] = [outer];
    for (let r = 1; r < raw.length; r++) {
        const hole = sanitizePolygonRing(raw[r]);
        if (hole) {
            rings.push(hole);
        }
    }
    return rings;
}

/**
 * Internal recursive sanitizer with cycle detection (`ancestors`), depth ceiling
 * (`MAX_GEOMETRY_DEPTH = 64`), and total-node cap (`MAX_SANITIZE_NODES`).
 *
 * @param geometry Candidate GeoJSON geometry object.
 * @param depth Current recursion nesting depth.
 * @param ancestors Active ancestor `WeakSet` preventing cycles in `GeometryCollection`.
 * @param budget Shared mutable remaining node counter.
 * @returns Sanitized GeoJSON `Geometry`, or `null` if invalid/unsafe.
 */
function sanitizeGeometryInternal(
    geometry: unknown,
    depth: number,
    ancestors: WeakSet<object>,
    budget: { remaining: number },
): Geometry | null {
    if (
        !geometry ||
        typeof geometry !== 'object' ||
        Array.isArray(geometry) ||
        depth > MAX_GEOMETRY_DEPTH ||
        budget.remaining <= 0
    ) {
        return null;
    }
    if (ancestors.has(geometry)) {
        return null;
    }
    budget.remaining--;

    const candidate = geometry as {
        type?: unknown;
        coordinates?: unknown;
        geometries?: unknown;
    };

    switch (candidate.type) {
        case 'Point': {
            const pt = sanitizePosition(candidate.coordinates);
            return pt ? { type: 'Point', coordinates: pt } : null;
        }
        case 'MultiPoint': {
            const pts = sanitizePositionList(candidate.coordinates);
            return pts ? { type: 'MultiPoint', coordinates: pts } : null;
        }
        case 'LineString': {
            const line = sanitizePositionList(candidate.coordinates);
            return line && line.length >= 2
                ? { type: 'LineString', coordinates: line }
                : null;
        }
        case 'MultiLineString': {
            if (!Array.isArray(candidate.coordinates)) return null;
            const lines: Position[][] = [];
            for (let i = 0; i < candidate.coordinates.length; i++) {
                const line = sanitizePositionList(candidate.coordinates[i]);
                if (line && line.length >= 2) {
                    lines.push(line);
                }
            }
            return lines.length > 0
                ? { type: 'MultiLineString', coordinates: lines }
                : null;
        }
        case 'Polygon': {
            const rings = sanitizePolygonRings(candidate.coordinates);
            return rings ? { type: 'Polygon', coordinates: rings } : null;
        }
        case 'MultiPolygon': {
            if (!Array.isArray(candidate.coordinates)) return null;
            const polys: Position[][][] = [];
            for (let i = 0; i < candidate.coordinates.length; i++) {
                const rings = sanitizePolygonRings(candidate.coordinates[i]);
                if (rings) {
                    polys.push(rings);
                }
            }
            return polys.length > 0
                ? { type: 'MultiPolygon', coordinates: polys }
                : null;
        }
        case 'GeometryCollection': {
            if (!Array.isArray(candidate.geometries)) {
                return null;
            }
            ancestors.add(geometry);
            const children: Geometry[] = [];
            for (let i = 0; i < candidate.geometries.length; i++) {
                if (budget.remaining <= 0) break;
                const cleanChild = sanitizeGeometryInternal(
                    candidate.geometries[i],
                    depth + 1,
                    ancestors,
                    budget,
                );
                if (cleanChild) {
                    children.push(cleanChild);
                }
            }
            ancestors.delete(geometry);
            return children.length > 0
                ? { type: 'GeometryCollection', geometries: children }
                : null;
        }
        default:
            return null;
    }
}

/**
 * Strictly sanitize an untrusted GeoJSON geometry value without ever throwing.
 *
 * @remarks
 * Defends MapLibre's geojson-vt worker and {@link ProceduralHatchLayer} against
 * malformed or adversarial vault files by:
 * - Rejecting `null`, arrays, primitives, and unknown GeoJSON `type` discriminants.
 * - Tracking active `GeometryCollection` ancestors in a `WeakSet` to break object cycles.
 * - Enforcing a recursion depth ceiling (`MAX_GEOMETRY_DEPTH = 64`) and a shared
 *   total-node traversal budget (`MAX_SANITIZE_NODES = 100_000`) against DAG bombs.
 * - Rejecting `NaN`/`Infinity` coordinates and out-of-range positions (`lat` outside
 *   `[-90, 90]`, `lng` outside `[-360, 360]`), `< 2`-vertex lines, and `< 3`-distinct-vertex
 *   polygon rings (auto-closing valid rings per RFC 7946 §3.1.6 and silently dropping
 *   invalid interior holes while preserving a valid outer ring).
 *
 * @param geometry Candidate GeoJSON geometry (may be malformed or adversarial).
 * @returns Sanitized finite `Geometry`, or `null` when unrenderable.
 */
export function sanitizeGeoJsonGeometry(geometry: unknown): Geometry | null {
    return sanitizeGeometryInternal(geometry, 0, new WeakSet<object>(), {
        remaining: MAX_SANITIZE_NODES,
    });
}

/**
 * Recursively collect leaf geometries from an already-sanitized `Geometry`.
 *
 * @param geometry Sanitized GeoJSON geometry.
 * @param out Mutable destination array for leaf geometries.
 * @param depth Current recursion depth guard.
 */
function collectLeafGeometries(
    geometry: Geometry,
    out: RenderableLeafGeometry[],
    depth = 0,
): void {
    if (depth > MAX_GEOMETRY_DEPTH) return;
    if (geometry.type === 'GeometryCollection') {
        for (const child of geometry.geometries) {
            collectLeafGeometries(child, out, depth + 1);
        }
        return;
    }
    out.push(geometry);
}

/**
 * Safely extract, sanitize, and flatten all renderable leaf features from any
 * GeoJSON payload (`FeatureCollection`, `Feature`, or bare `Geometry`) without throwing.
 *
 * Expands `GeometryCollection` trees into concrete leaf geometries (`Point`, `MultiPoint`,
 * `LineString`, `MultiLineString`, `Polygon`, `MultiPolygon`) while preserving each
 * parent feature's `featureIndex` and `properties`.
 *
 * @param geojson Untrusted GeoJSON payload.
 * @returns Array of sanitized {@link FlattenedRenderableFeature} items.
 */
export function flattenRenderableFeatures(
    geojson: GeoJSON | null | undefined,
): FlattenedRenderableFeature[] {
    if (!geojson || typeof geojson !== 'object' || Array.isArray(geojson)) {
        return [];
    }

    const rawFeatures: Array<{
        featureIndex: number;
        feature: Feature<Geometry>;
    }> = [];

    if (geojson.type === 'FeatureCollection') {
        if (Array.isArray(geojson.features)) {
            for (let i = 0; i < geojson.features.length; i++) {
                const candidate = geojson.features[i];
                if (
                    candidate &&
                    typeof candidate === 'object' &&
                    candidate.type === 'Feature'
                ) {
                    rawFeatures.push({ featureIndex: i, feature: candidate });
                }
            }
        }
    } else if (geojson.type === 'Feature') {
        rawFeatures.push({ featureIndex: 0, feature: geojson });
    } else {
        rawFeatures.push({
            featureIndex: 0,
            feature: {
                type: 'Feature',
                geometry: geojson,
                properties: {},
            },
        });
    }

    const results: FlattenedRenderableFeature[] = [];
    for (const item of rawFeatures) {
        const sanitized = sanitizeGeoJsonGeometry(item.feature.geometry);
        if (!sanitized) continue;
        const leaves: RenderableLeafGeometry[] = [];
        collectLeafGeometries(sanitized, leaves, 0);
        for (const leaf of leaves) {
            results.push({
                featureIndex: item.featureIndex,
                feature: item.feature,
                geometry: leaf,
            });
        }
    }
    return results;
}

/**
 * Classify a sanitized `dashArray` string + `isRailTicks` flag into one of the
 * 6 MapLibre-compliant {@link StrokeDashPreset} layer buckets.
 *
 * @param dashArray Sanitized numeric dasharray string (`''` for solid).
 * @param isRailTicks Whether `stroke-dasharray: 'rail-ticks'` was requested.
 * @returns Canonical {@link StrokeDashPreset}.
 */
export function classifyDashPreset(
    dashArray: string,
    isRailTicks: boolean,
): StrokeDashPreset {
    if (isRailTicks) return 'rail-ticks';
    const trimmed = dashArray.trim();
    if (!trimmed) return 'solid';
    if (trimmed === '8 4' || trimmed === '6 4') return 'dashed';
    if (trimmed === '2 5') return 'dotted';
    if (trimmed === '10 4 2 4') return 'dash-dot';
    if (trimmed === '14 6') return 'long-dash';
    if (trimmed === '2 8') return 'rail-ticks';

    const nums = trimmed
        .split(/\s+/)
        .map((n) => Number.parseFloat(n))
        .filter((n) => Number.isFinite(n) && n >= 0);
    if (nums.length >= 4) return 'dash-dot';
    if (nums.length >= 1 && nums[0] <= 2.5) return 'dotted';
    if (nums.length >= 1 && nums[0] >= 12) return 'long-dash';
    return 'dashed';
}

/**
 * Pick an anchor `[lng, lat]` coordinate along a GeoJSON polyline or closed polygon
 * ring for placing an offline-safe `edge-label` pill sprite.
 *
 * - `'center'` or `'auto'` on open lines chooses the cumulative-length midpoint.
 * - Cardinal directions (`'N'`, `'NE'`, `'E'`, `'SE'`, `'S'`, `'SW'`, `'W'`, `'NW'`) or
 *   `'auto'` on closed rings choose the vertex furthest in that compass direction
 *   relative to the ring centroid (defaulting closed rings to `'NE'`).
 *
 * @param coords GeoJSON `[lng, lat]` coordinate sequence.
 * @param position Desired cardinal or automatic placement.
 * @returns Anchor `[lng, lat]` tuple, or `null` if `coords` has no valid coordinates.
 */
export function selectEdgeLabelAnchorLngLat(
    coords: readonly Position[],
    position: EdgeLabelPosition = 'auto',
): [number, number] | null {
    if (!coords || coords.length === 0) return null;
    const finite: Array<[number, number]> = [];
    for (const c of coords) {
        if (
            Array.isArray(c) &&
            c.length >= 2 &&
            Number.isFinite(c[0]) &&
            Number.isFinite(c[1])
        ) {
            finite.push([c[0], c[1]]);
        }
    }
    if (finite.length === 0) return null;
    if (finite.length === 1) return finite[0];

    const first = finite[0];
    const last = finite[finite.length - 1];
    const isClosedRing =
        finite.length >= 4 &&
        Math.abs(first[1] - last[1]) < 1e-4 &&
        Math.abs(first[0] - last[0]) < 1e-4;

    const effectivePos: EdgeLabelPosition =
        position === 'auto' ? (isClosedRing ? 'NE' : 'center') : position;

    if (effectivePos === 'center') {
        const segs: number[] = [];
        let total = 0;
        for (let i = 0; i < finite.length - 1; i++) {
            const d = Math.hypot(
                finite[i + 1][1] - finite[i][1],
                finite[i + 1][0] - finite[i][0],
            );
            segs.push(d);
            total += d;
        }
        if (total === 0) {
            return finite[Math.floor(finite.length / 2)];
        }
        const half = total / 2;
        let acc = 0;
        for (let i = 0; i < segs.length; i++) {
            if (acc + segs[i] >= half && segs[i] > 0) {
                const t = (half - acc) / segs[i];
                return [
                    finite[i][0] + (finite[i + 1][0] - finite[i][0]) * t,
                    finite[i][1] + (finite[i + 1][1] - finite[i][1]) * t,
                ];
            }
            acc += segs[i];
        }
        return finite[Math.floor(finite.length / 2)];
    }

    let sumLat = 0;
    let sumLng = 0;
    for (const [lng, lat] of finite) {
        sumLng += lng;
        sumLat += lat;
    }
    const cLat = sumLat / finite.length;
    const cLng = sumLng / finite.length;
    const [dLatWeight, dLngWeight] = CARDINAL_VECTORS[effectivePos];

    let best = finite[0];
    let bestScore = Number.NEGATIVE_INFINITY;
    for (const pt of finite) {
        const score = (pt[1] - cLat) * dLatWeight + (pt[0] - cLng) * dLngWeight;
        if (score > bestScore) {
            bestScore = score;
            best = pt;
        }
    }
    return best;
}

/**
 * Format a compact camera FOV midpoint badge label matching `fovGeometry.ts`
 * (e.g. `'12.0 km · 045° · 4x5 150mm (9.6 km)'`).
 *
 * @param spec Resolved camera FOV specification.
 * @returns Formatted badge text string.
 */
function formatFovMidpointBadgeText(spec: CameraFovSpec): string {
    const bearingText = `${Math.round(normalizeBearingDeg(spec.bearingDeg))
        .toString()
        .padStart(3, '0')}°`;
    const showFocal =
        Boolean(spec.focalLengthMm) && spec.showFocalLengthOnBadge !== false;
    const lensPart = showFocal
        ? ` · ${spec.cameraFormat} ${Math.round(spec.focalLengthMm ?? 0)}mm`
        : ` · ${spec.fovAngleDeg.toFixed(1)}°`;
    const frameWidth = computeFrameWidthKm(spec.rangeKm, spec.fovAngleDeg);
    const widthPart = frameWidth >= 0.1 ? ` (${frameWidth.toFixed(1)} km)` : '';
    const suffix = spec.label ? ` · ${spec.label}` : '';
    return `${spec.rangeKm.toFixed(1)} km · ${bearingText}${lensPart}${widthPart}${suffix}`;
}

/**
 * Resolve the effective geometric point marker shape, recognizing `SpriteAtlas`'s
 * extended shapes (`'star'`, `'cross'`, `'hexagon'`) in addition to
 * `geojsonStyleResolver`'s built-in shapes.
 *
 * @param props Raw GeoJSON feature properties.
 * @param resolved Resolved feature style.
 * @returns Effective shape kind, or `'none'` when hidden.
 */
function resolveEffectivePointShape(
    props: Record<string, unknown>,
    resolved: ResolvedFeatureStyle,
): GeoJsonShapeKind | 'none' {
    const rawShape =
        typeof props['marker-shape'] === 'string'
            ? props['marker-shape'].trim().toLowerCase()
            : typeof props.marker_shape === 'string'
              ? props.marker_shape.trim().toLowerCase()
              : '';
    if (EXTRA_SHAPE_KINDS.has(rawShape as GeoJsonShapeKind)) {
        return rawShape as GeoJsonShapeKind;
    }
    return resolved.markerShape;
}

/**
 * Build an empty GeoJSON `FeatureCollection`.
 *
 * @returns Empty `FeatureCollection`.
 */
function emptyFeatureCollection(): FeatureCollection {
    return { type: 'FeatureCollection', features: [] };
}

/**
 * Build a MapLibre GeoJSON `SourceSpecification` configured with `promoteId: '_mvKey'`
 * and Technique #6 overzoom freeze (`maxzoom: 16`, `tolerance: 0.5`).
 *
 * @param data Initial `FeatureCollection`.
 * @returns MapLibre `SourceSpecification`.
 */
function buildGeoJsonSourceSpec(data: FeatureCollection): SourceSpecification {
    return {
        type: 'geojson',
        data,
        promoteId: '_mvKey',
        maxzoom: GEOJSON_GPU_MAXZOOM,
        tolerance: GEOJSON_GPU_TOLERANCE,
    };
}

/**
 * Determine whether a hidden-subgroups filter suppresses a feature's `layerGroup`.
 *
 * @param filePath Layer file path.
 * @param groupKey Feature `layerGroup`.
 * @param hiddenSubGroups Optional set or array of hidden subgroup keys.
 * @returns `true` if hidden.
 */
function isSubGroupHidden(
    filePath: string,
    groupKey: string,
    hiddenSubGroups?: ReadonlySet<string> | readonly string[],
): boolean {
    if (!hiddenSubGroups) return false;
    const composite = `${filePath}::${groupKey}`;
    if (Array.isArray(hiddenSubGroups)) {
        return (
            hiddenSubGroups.includes(groupKey) ||
            hiddenSubGroups.includes(composite)
        );
    }
    return (
        (hiddenSubGroups as ReadonlySet<string>).has(groupKey) ||
        (hiddenSubGroups as ReadonlySet<string>).has(composite)
    );
}

/**
 * Check whether an already-materialized polygon feature represents a Camera FOV wedge.
 *
 * @param props Raw GeoJSON feature properties.
 * @returns `true` if the polygon is tagged as an FOV wedge.
 */
function isFovPolygonFeature(props: Record<string, unknown>): boolean {
    return (
        props['annotation-type'] === 'fov-wedge' ||
        props['layer-group'] === 'camera_fov'
    );
}

// ============================================================================
// GeoJsonGpuLayer
// ============================================================================

let nextGeoJsonGpuOwnerSeq = 0;

/**
 * Unified 100% WebGL GPU rendering manager for all GeoJSON/GPX/KML vector layers,
 * procedural `fwidth()` hatches (+ `SpriteAtlas` `fill-pattern` fallback),
 * dashed/solid lines with GPU flow chevrons, Camera FOV wedges & range rings,
 * offline-safe cardinal edge-label pills, and geometric GeoJSON point markers.
 *
 * @remarks
 * Registers all 5 `maxzoom: 16` GeoJSON sources and 22 layers on construction and
 * subscribes to `engine.on('style.load')` so if WebGL hatch support flips after a
 * style reload or context restore, the layer automatically rebuilds between
 * {@link ProceduralHatchLayer} and `mv-geo-polys-pattern`. Every solid and dashed
 * stroke sub-layer (all 10 dashed sub-layers across polygon outlines and lines)
 * evaluates a shared `activeFeatureExpr` (`hover || highlight`) over GPU
 * `feature-state` for zero-rebuild interactive feedback.
 */
export class GeoJsonGpuLayer {
    private readonly engine: GeoJsonGpuEngineLike;
    private readonly spriteAtlas: SpriteAtlas;
    private readonly spriteOwnerKey: string;
    private readonly proceduralHatchLayer: ProceduralHatchLayer;
    private readonly supportsHatchOverride?: boolean | (() => boolean);
    private labelTheme: SpriteTheme;
    private readonly ownerWindow: Window | null;

    private readonly layerInputs = new Map<string, GeoJsonGpuInput>();
    private layerOrder: string[] = [];
    private readonly featureLookup = new Map<string, GeoJsonFeatureRecord>();

    private hoveredKey: string | null = null;
    private readonly highlightedKeys = new Set<string>();
    private lastUsedProceduralHatch: boolean | null = null;
    private animatedFlowEnabled = false;
    private flowRafId: number | null = null;
    private flowFrameIndex = 0;
    private lastFlowStepTime = 0;
    private disposed = false;

    private readonly onStyleLoadBound: () => void;

    /**
     * Construct and register the complete GeoJSON GPU source and layer stack on `engine`.
     *
     * @param engine Hosting {@link MapEngine} (or compatible structural mock).
     * @param options Optional procedural hatch override, label theme, and window handle.
     */
    constructor(
        engine: GeoJsonGpuEngineLike | MapEngine,
        options: GeoJsonGpuLayerOptions = {},
    ) {
        this.engine = engine;
        this.spriteAtlas = engine.getSpriteAtlas();
        this.spriteOwnerKey = `mv-geojson-gpu:${++nextGeoJsonGpuOwnerSeq}`;
        this.proceduralHatchLayer =
            options.proceduralHatchLayer ??
            new ProceduralHatchLayer(
                GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH,
            );
        this.supportsHatchOverride = options.supportsProceduralHatch;
        this.labelTheme = options.labelTheme ?? 'auto';
        this.ownerWindow =
            options.ownerWindow !== undefined
                ? options.ownerWindow
                : typeof window !== 'undefined'
                  ? window
                  : null;

        this.registerSourcesAndLayers();

        this.onStyleLoadBound = () => {
            if (this.disposed) return;
            const currentSupport = this.isProceduralHatchActive();
            if (
                this.lastUsedProceduralHatch !== null &&
                currentSupport !== this.lastUsedProceduralHatch
            ) {
                this.rebuildGpuState();
            }
        };
        this.engine.on('style.load', this.onStyleLoadBound);
    }

    /**
     * Return the underlying {@link ProceduralHatchLayer} custom WebGL layer instance.
     *
     * @returns Managed {@link ProceduralHatchLayer}.
     */
    public getProceduralHatchLayer(): ProceduralHatchLayer {
        return this.proceduralHatchLayer;
    }

    /**
     * Report whether procedural WebGL2 `fwidth()` polygon hatching is currently active
     * (as opposed to the `SpriteAtlas` HiDPI `fill-pattern` fallback).
     *
     * @returns `true` when procedural GPU hatching is active; `false` when using `fill-pattern` fallback.
     */
    public isProceduralHatchActive(): boolean {
        if (typeof this.supportsHatchOverride === 'function') {
            return Boolean(this.supportsHatchOverride());
        }
        if (typeof this.supportsHatchOverride === 'boolean') {
            return this.supportsHatchOverride;
        }
        return this.proceduralHatchLayer.isSupported();
    }

    /**
     * Synchronize the full set of simultaneous GeoJSON/GPX/KML layers onto the 5 batched
     * GPU sources and {@link ProceduralHatchLayer}, updating the `O(1)` feature lookup map.
     *
     * @remarks
     * Respects each layer's `visible`, `zOrder`, `styleOverride`, `filePath`, and `layerId`.
     * When features carry an integer `_mvOrigFeatureIndex` property (stamped by
     * `MapContainer` when filtering a layer under an active query), that original index
     * is preserved in both `_mvKey` (`${layerId}::${origIdx}::${subIdx}`) and
     * {@link GeoJsonFeatureRecord.featureIndex} so popups, highlights, and vertex edits
     * always address the true feature in the backing GeoJSON file. Active fallback pattern,
     * label pill, and shape sprites are pinned in {@link SpriteAtlas.setActiveSprites} to
     * prevent LRU eviction while visible; stale hover/highlight `feature-state` entries
     * whose keys vanished are cleaned up automatically.
     *
     * @param layers Array of logical GeoJSON layer inputs to render.
     */
    public syncLayers(layers: readonly GeoJsonGpuInput[]): void {
        if (this.disposed) return;

        this.layerInputs.clear();
        const ordered: Array<{ input: GeoJsonGpuInput; index: number }> = [];
        for (let i = 0; i < layers.length; i++) {
            const raw = layers[i];
            if (!raw || !raw.layerId) continue;
            const normalized: GeoJsonGpuInput = {
                ...raw,
                visible: raw.visible !== false,
            };
            this.layerInputs.set(raw.layerId, normalized);
            ordered.push({ input: normalized, index: i });
        }

        ordered.sort((a, b) => {
            const za =
                typeof a.input.zOrder === 'number' &&
                Number.isFinite(a.input.zOrder)
                    ? a.input.zOrder
                    : a.index;
            const zb =
                typeof b.input.zOrder === 'number' &&
                Number.isFinite(b.input.zOrder)
                    ? b.input.zOrder
                    : b.index;
            return za !== zb ? za - zb : a.index - b.index;
        });

        this.layerOrder = ordered.map((entry) => entry.input.layerId);
        this.rebuildGpuState();
    }

    /**
     * Toggle visibility of a single logical GeoJSON layer and immediately re-sync GPU sources
     * without touching basemaps or marker clusters.
     *
     * @param layerId Target logical layer ID.
     * @param visible Whether the layer should be rendered.
     */
    public setLayerVisibility(layerId: string, visible: boolean): void {
        if (this.disposed) return;
        const entry = this.layerInputs.get(layerId);
        if (!entry) return;
        const nextVisible = Boolean(visible);
        if (entry.visible === nextVisible) return;
        entry.visible = nextVisible;
        this.rebuildGpuState();
    }

    /**
     * Update the bottom-to-top stacking order of managed GeoJSON layers (`orderedLayerIds[0]`
     * renders lowest; `orderedLayerIds[last]` renders highest) and immediately re-sync.
     *
     * @param orderedLayerIds Layer IDs in desired bottom-to-top rendering order.
     */
    public setLayerOrder(orderedLayerIds: readonly string[]): void {
        if (this.disposed) return;
        const seen = new Set<string>();
        const nextOrder: string[] = [];

        for (const id of orderedLayerIds) {
            if (this.layerInputs.has(id) && !seen.has(id)) {
                seen.add(id);
                nextOrder.push(id);
            }
        }
        // Keep any remaining known layers in their previous relative order
        for (const id of this.layerOrder) {
            if (this.layerInputs.has(id) && !seen.has(id)) {
                seen.add(id);
                nextOrder.push(id);
            }
        }

        for (let i = 0; i < nextOrder.length; i++) {
            const entry = this.layerInputs.get(nextOrder[i]);
            if (entry) {
                entry.zOrder = i;
            }
        }
        this.layerOrder = nextOrder;
        this.rebuildGpuState();
    }

    /**
     * Return the current bottom-to-top logical layer stacking order.
     *
     * @returns Copy of ordered layer IDs.
     */
    public getLayerOrder(): string[] {
        return this.layerOrder.slice();
    }

    /**
     * `O(1)` lookup of the full source feature record from a MapLibre rendered feature's
     * promoted `_mvKey` identifier.
     *
     * @param key Promoted GPU feature key (`_mvKey`).
     * @returns Matching {@link GeoJsonFeatureRecord}, or `undefined` if not present.
     */
    public getFeatureByKey(key: string): GeoJsonFeatureRecord | undefined {
        return this.featureLookup.get(key);
    }

    /**
     * Return the total count of currently active renderable features indexed in the lookup table.
     *
     * @returns Indexed feature count.
     */
    public getFeatureCount(): number {
        return this.featureLookup.size;
    }

    /**
     * Return interactive GPU layer IDs ordered top-down for `queryRenderedFeatures` hit-testing:
     * Points → Edge-labels → Lines → FOV → Polygons.
     *
     * @returns Top-down ordered array of MapLibre layer IDs.
     */
    public getHitTestLayerIds(): string[] {
        return [
            GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS,
            GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES,
            GEOJSON_GPU_LAYER_IDS.EDGE_LABELS,
            GEOJSON_GPU_LAYER_IDS.LINES_SOLID,
            GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
            GEOJSON_GPU_LAYER_IDS.LINES_DOTTED,
            GEOJSON_GPU_LAYER_IDS.LINES_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.LINES_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.LINES_RAIL_TICKS,
            GEOJSON_GPU_LAYER_IDS.FOV_OUTLINE,
            GEOJSON_GPU_LAYER_IDS.FOV_FILL,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASHED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DOTTED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_RAIL_TICKS,
            GEOJSON_GPU_LAYER_IDS.POLYS_FILL,
        ];
    }

    /**
     * Technique #5 — Highlight or clear the hovered GeoJSON feature using GPU `feature-state`
     * (`{ hover: true }`) with zero GeoJSON rebuilds.
     *
     * @remarks
     * Mutates `feature-state` only on the specific GPU sources recorded in
     * `featureLookup.get(key).sourceIds`, driving the shared `activeFeatureExpr`
     * (`['any', ['feature-state', 'hover'], ['feature-state', 'highlight']]`) across
     * fills, FOV wedges, points, solid lines/outlines, and all 10 dashed sub-layers.
     *
     * @param key Promoted `_mvKey` of the hovered feature, or `null` to clear hover.
     */
    public setHoveredFeature(key: string | null): void {
        if (this.disposed && key !== null) return;
        if (this.hoveredKey === key) return;

        if (this.hoveredKey !== null) {
            const prevKey = this.hoveredKey;
            const prevRecord = this.featureLookup.get(prevKey);
            const targetSources: readonly GeoJsonGpuSourceId[] = prevRecord
                ? prevRecord.sourceIds
                : Object.values(GEOJSON_GPU_SOURCE_IDS);
            for (const srcId of targetSources) {
                this.engine.setFeatureState(srcId, prevKey, { hover: false });
                this.engine.removeFeatureState(srcId, prevKey, 'hover');
            }
        }

        this.hoveredKey = key;

        if (key !== null) {
            const nextRecord = this.featureLookup.get(key);
            if (!nextRecord) {
                return;
            }
            for (const srcId of nextRecord.sourceIds) {
                this.engine.setFeatureState(srcId, key, { hover: true });
            }
        }
    }

    /**
     * Return the currently hovered feature key, or `null` if none is hovered.
     *
     * @returns Hovered `_mvKey`, or `null`.
     */
    public getHoveredFeatureKey(): string | null {
        return this.hoveredKey;
    }

    /**
     * Highlight every GPU geometry emitted for `(layerId, featureIndex)` via
     * MapLibre GPU `feature-state` (`{ highlight: true, hover: true }`),
     * clearing any previously highlighted features first.
     *
     * @remarks
     * Matches `_mvKey` prefixes using the preserved original feature index
     * (`${layerId}::${featureIndex}::`), so highlighting works accurately even when
     * an active Map View query has filtered out earlier features in the same file.
     * Drives `activeFeatureExpr` across solid and all 10 dashed sub-layers (5 polygon
     * outline presets + 5 line presets) as well as fills, FOV wedges, and points.
     * Pass `layerId = null` to clear all active highlights; omit `featureIndex` to
     * highlight every feature in `layerId`.
     *
     * @param layerId Target logical GeoJSON layer ID, or `null` to clear highlights.
     * @param featureIndex Optional zero-based source feature index within `layerId`.
     */
    public setHighlightByFeature(
        layerId: string | null,
        featureIndex?: number,
    ): void {
        if (this.disposed && layerId !== null) return;
        this.clearHighlight();
        if (!layerId) return;

        const prefix =
            typeof featureIndex === 'number' && Number.isFinite(featureIndex)
                ? `${layerId}::${featureIndex}::`
                : `${layerId}::`;

        for (const [key, record] of this.featureLookup.entries()) {
            if (!key.startsWith(prefix)) continue;
            this.highlightedKeys.add(key);
            for (const srcId of record.sourceIds) {
                this.engine.setFeatureState(srcId, key, {
                    highlight: true,
                    hover: true,
                });
            }
        }
    }

    /**
     * Clear GPU `feature-state` highlights previously applied by
     * {@link setHighlightByFeature}, preserving active pointer hover state on
     * any concurrently hovered feature.
     */
    public clearHighlight(): void {
        if (this.highlightedKeys.size === 0) return;
        for (const key of this.highlightedKeys) {
            const record = this.featureLookup.get(key);
            const targetSources: readonly GeoJsonGpuSourceId[] = record
                ? record.sourceIds
                : Object.values(GEOJSON_GPU_SOURCE_IDS);
            for (const srcId of targetSources) {
                this.engine.setFeatureState(srcId, key, { highlight: false });
                this.engine.removeFeatureState(srcId, key, 'highlight');
                if (this.hoveredKey !== key) {
                    this.engine.setFeatureState(srcId, key, { hover: false });
                    this.engine.removeFeatureState(srcId, key, 'hover');
                }
            }
        }
        this.highlightedKeys.clear();
    }

    /**
     * Return all promoted `_mvKey` feature IDs currently highlighted via
     * {@link setHighlightByFeature}.
     *
     * @returns Array of highlighted `_mvKey` strings.
     */
    public getHighlightedFeatureKeys(): string[] {
        return Array.from(this.highlightedKeys);
    }

    /**
     * Update the theme used to rasterize offline Canvas2D edge-label and FOV
     * midpoint pill sprites, immediately re-rendering active pills and
     * refreshing `mv-geo-edge-labels`.
     *
     * @remarks
     * No-ops if disposed or if `theme` matches the active theme. When layers are
     * mounted (`layerInputs.size > 0`), triggers `rebuildGpuState()` so all label
     * pill sprites are regenerated under the new dark/light palette, uploaded to
     * the live MapLibre style, and re-pinned via `SpriteAtlas.setActiveSprites`.
     *
     * @param theme Target label pill theme (`'light'`, `'dark'`, or `'auto'`).
     */
    public setLabelTheme(theme: SpriteTheme): void {
        if (this.disposed) return;
        if (this.labelTheme === theme) return;
        this.labelTheme = theme;
        if (this.layerInputs.size > 0) {
            this.rebuildGpuState();
        }
    }

    /**
     * Return the active theme used for Canvas2D edge-label and FOV pill sprites.
     *
     * @returns Current {@link SpriteTheme}.
     */
    public getLabelTheme(): SpriteTheme {
        return this.labelTheme;
    }

    /**
     * Enable or disable lightweight rAF-driven animated dash phase & subtle chevron pulse
     * along flow lines. Automatically stays disabled when `prefers-reduced-motion: reduce`
     * is active and restores static paint properties when turned off.
     *
     * @param enabled Whether animated line flow should run.
     */
    public setAnimatedFlowEnabled(enabled: boolean): void {
        if (this.disposed) return;
        const shouldRun = Boolean(enabled) && !this.prefersReducedMotion();
        if (!shouldRun) {
            this.stopFlowAnimation(true);
            return;
        }
        if (this.animatedFlowEnabled) return;
        this.animatedFlowEnabled = true;
        this.flowFrameIndex = 0;
        this.lastFlowStepTime = 0;
        this.scheduleFlowTick();
    }

    /**
     * Return whether animated line flow is currently running.
     *
     * @returns `true` if animated flow loop is active; `false` otherwise.
     */
    public isAnimatedFlowEnabled(): boolean {
        return this.animatedFlowEnabled;
    }

    /**
     * Cleanly dispose all registered GPU layers, sources, custom hatch layer state,
     * hover feature states, event listeners, and flow animation timers with zero leaks.
     */
    public dispose(): void {
        if (this.disposed) return;

        this.stopFlowAnimation(false);
        this.setHoveredFeature(null);
        this.clearHighlight();
        this.disposed = true;

        this.engine.off('style.load', this.onStyleLoadBound);
        this.proceduralHatchLayer.clear();
        this.spriteAtlas.clearActiveSprites(this.spriteOwnerKey);

        // Remove all layers BEFORE removing sources (MapLibre GL requirement)
        for (const layerId of this.getAllRegisteredLayerIds()) {
            this.engine.removeOverlayLayer(layerId);
        }
        for (const sourceId of Object.values(GEOJSON_GPU_SOURCE_IDS)) {
            this.engine.removeOverlaySource(sourceId);
        }

        this.featureLookup.clear();
        this.layerInputs.clear();
        this.layerOrder = [];
        this.lastUsedProceduralHatch = null;
    }

    // ========================================================================
    // Internal Source & Layer Stack Registration
    // ========================================================================

    private getAllRegisteredLayerIds(): GeoJsonGpuLayerId[] {
        return [
            GEOJSON_GPU_LAYER_IDS.POLYS_FILL,
            GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH,
            GEOJSON_GPU_LAYER_IDS.POLYS_PATTERN,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASHED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DOTTED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_RAIL_TICKS,
            GEOJSON_GPU_LAYER_IDS.FOV_FILL,
            GEOJSON_GPU_LAYER_IDS.FOV_OUTLINE,
            GEOJSON_GPU_LAYER_IDS.FOV_RINGS,
            GEOJSON_GPU_LAYER_IDS.LINES_SOLID,
            GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
            GEOJSON_GPU_LAYER_IDS.LINES_DOTTED,
            GEOJSON_GPU_LAYER_IDS.LINES_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.LINES_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.LINES_RAIL_TICKS,
            GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
            GEOJSON_GPU_LAYER_IDS.EDGE_LABELS,
            GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES,
            GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS,
        ];
    }

    private registerSourcesAndLayers(): void {
        // 1. Register all 5 batched GeoJSON sources with promoteId + Technique #6 overzoom freeze
        for (const sourceId of Object.values(GEOJSON_GPU_SOURCE_IDS)) {
            this.engine.setOverlaySource(
                sourceId,
                buildGeoJsonSourceSpec(emptyFeatureCollection()),
            );
        }

        const activeFeatureExpr: ExpressionSpecification = [
            'any',
            ['boolean', ['feature-state', 'hover'], false],
            ['boolean', ['feature-state', 'highlight'], false],
        ];

        // 2. Polygons stack (fill -> procedural fwidth hatch -> pattern fallback -> outlines)
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.POLYS_FILL,
            type: 'fill',
            source: GEOJSON_GPU_SOURCE_IDS.POLYS,
            layout: {
                'fill-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'fill-color': ['get', '_mvFillColor'],
                'fill-opacity': [
                    'case',
                    activeFeatureExpr,
                    ['min', 1, ['+', ['get', '_mvFillOpacity'], 0.16]],
                    ['get', '_mvFillOpacity'],
                ],
            },
        });

        // Technique #3 — Procedural WebGL2 fwidth() Hatch CustomLayer
        this.engine.addOverlayLayer(this.proceduralHatchLayer);

        // Automatic SpriteAtlas HiDPI fill-pattern fallback when procedural hatching is unsupported
        const patternFallbackFilter: FilterSpecification = [
            'all',
            ['has', '_mvPatternId'],
            ['==', ['get', '_mvUsePatternFallback'], true],
        ];
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.POLYS_PATTERN,
            type: 'fill',
            source: GEOJSON_GPU_SOURCE_IDS.POLYS,
            filter: patternFallbackFilter,
            layout: {
                'fill-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'fill-pattern': ['get', '_mvPatternId'],
                'fill-opacity': ['get', '_mvPatternOpacity'],
            },
        });

        // Solid polygon outlines
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE,
            type: 'line',
            source: GEOJSON_GPU_SOURCE_IDS.POLYS,
            filter: ['==', ['get', '_mvDashPreset'], 'solid'],
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
                'line-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'line-color': ['get', '_mvStrokeColor'],
                'line-width': [
                    'case',
                    activeFeatureExpr,
                    ['+', ['get', '_mvStrokeWidth'], 1.2],
                    ['get', '_mvStrokeWidth'],
                ],
                'line-opacity': ['get', '_mvStrokeOpacity'],
            },
        });

        // Dashed polygon outline preset sub-layers
        for (const item of DASH_PRESET_LINE_LAYERS) {
            this.engine.addOverlayLayer({
                id: item.polyOutlineLayerId,
                type: 'line',
                source: GEOJSON_GPU_SOURCE_IDS.POLYS,
                filter: ['==', ['get', '_mvDashPreset'], item.preset],
                layout: {
                    'line-cap': item.preset === 'dotted' ? 'round' : 'butt',
                    'line-join': 'round',
                    'line-sort-key': ['get', '_mvSortKey'],
                },
                paint: {
                    'line-color': ['get', '_mvStrokeColor'],
                    'line-width': [
                        'case',
                        activeFeatureExpr,
                        ['+', ['get', '_mvStrokeWidth'], 1.2],
                        ['get', '_mvStrokeWidth'],
                    ],
                    'line-opacity': ['get', '_mvStrokeOpacity'],
                    'line-dasharray': DASH_PRESET_ARRAYS[item.preset].slice(),
                },
            });
        }

        // 3. Camera FOV stack (wedge fill -> wedge outline -> dashed sightline & range rings)
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.FOV_FILL,
            type: 'fill',
            source: GEOJSON_GPU_SOURCE_IDS.FOV,
            filter: ['==', ['get', '_mvFovPart'], 'wedge'],
            layout: {
                'fill-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'fill-color': ['get', '_mvFillColor'],
                'fill-opacity': [
                    'case',
                    activeFeatureExpr,
                    ['min', 1, ['+', ['get', '_mvFillOpacity'], 0.12]],
                    ['get', '_mvFillOpacity'],
                ],
            },
        });

        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.FOV_OUTLINE,
            type: 'line',
            source: GEOJSON_GPU_SOURCE_IDS.FOV,
            filter: ['==', ['get', '_mvFovPart'], 'wedge'],
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
                'line-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'line-color': ['get', '_mvStrokeColor'],
                'line-width': [
                    'case',
                    activeFeatureExpr,
                    ['+', ['get', '_mvStrokeWidth'], 0.8],
                    ['get', '_mvStrokeWidth'],
                ],
                'line-opacity': ['get', '_mvStrokeOpacity'],
            },
        });

        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.FOV_RINGS,
            type: 'line',
            source: GEOJSON_GPU_SOURCE_IDS.FOV,
            filter: [
                'any',
                ['==', ['get', '_mvFovPart'], 'ring'],
                ['==', ['get', '_mvFovPart'], 'sightline'],
            ],
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
                'line-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'line-color': ['get', '_mvStrokeColor'],
                'line-width': ['get', '_mvStrokeWidth'],
                'line-opacity': ['get', '_mvStrokeOpacity'],
                'line-dasharray': [3, 4],
            },
        });

        // 4. Lines stack (solid + 5 dash presets + Technique #7 GPU line flow chevrons)
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.LINES_SOLID,
            type: 'line',
            source: GEOJSON_GPU_SOURCE_IDS.LINES,
            filter: ['==', ['get', '_mvDashPreset'], 'solid'],
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
                'line-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'line-color': ['get', '_mvStrokeColor'],
                'line-width': [
                    'case',
                    activeFeatureExpr,
                    ['+', ['get', '_mvStrokeWidth'], 1.5],
                    ['get', '_mvStrokeWidth'],
                ],
                'line-opacity': ['get', '_mvStrokeOpacity'],
            },
        });

        for (const item of DASH_PRESET_LINE_LAYERS) {
            this.engine.addOverlayLayer({
                id: item.lineLayerId,
                type: 'line',
                source: GEOJSON_GPU_SOURCE_IDS.LINES,
                filter: ['==', ['get', '_mvDashPreset'], item.preset],
                layout: {
                    'line-cap': item.preset === 'dotted' ? 'round' : 'butt',
                    'line-join': 'round',
                    'line-sort-key': ['get', '_mvSortKey'],
                },
                paint: {
                    'line-color': ['get', '_mvStrokeColor'],
                    'line-width': [
                        'case',
                        activeFeatureExpr,
                        ['+', ['get', '_mvStrokeWidth'], 1.5],
                        ['get', '_mvStrokeWidth'],
                    ],
                    'line-opacity': ['get', '_mvStrokeOpacity'],
                    'line-dasharray': DASH_PRESET_ARRAYS[item.preset].slice(),
                },
            });
        }

        // Technique #7 — GPU Flow Chevrons (0 ms JS per frame)
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
            type: 'symbol',
            source: GEOJSON_GPU_SOURCE_IDS.LINES,
            filter: ['==', ['get', '_mvHasArrows'], true],
            layout: {
                'symbol-placement': 'line',
                'symbol-spacing': 85,
                'icon-image': SDF_SPRITE_IDS.CHEVRON,
                'icon-rotation-alignment': 'map',
                'icon-keep-upright': false,
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-rotate': ['get', '_mvArrowRotate'],
                'icon-size': ['get', '_mvArrowScale'],
                'symbol-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'icon-color': ['get', '_mvArrowColor'],
                'icon-opacity': ['get', '_mvArrowOpacity'],
            },
        });

        // 5. Offline-safe Cardinal Edge-Label & FOV Midpoint Pills
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.EDGE_LABELS,
            type: 'symbol',
            source: GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
            layout: {
                'icon-image': ['get', '_mvLabelSpriteId'],
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-anchor': 'center',
                'symbol-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'icon-opacity': ['get', '_mvOpacity'],
            },
        });

        // 6. GeoJSON Point Markers (circles for simple dot/circle, symbols for geometric shapes + letters)
        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES,
            type: 'circle',
            source: GEOJSON_GPU_SOURCE_IDS.POINTS,
            filter: ['==', ['get', '_mvPointKind'], 'circle'],
            layout: {
                'circle-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'circle-radius': [
                    'case',
                    activeFeatureExpr,
                    ['+', ['get', '_mvCircleRadius'], 2],
                    ['get', '_mvCircleRadius'],
                ],
                'circle-color': ['get', '_mvCircleColor'],
                'circle-opacity': ['get', '_mvCircleOpacity'],
                'circle-stroke-color': ['get', '_mvCircleStrokeColor'],
                'circle-stroke-width': ['case', activeFeatureExpr, 2.4, 1.4],
                'circle-stroke-opacity': ['get', '_mvCircleOpacity'],
            },
        });

        this.engine.addOverlayLayer({
            id: GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS,
            type: 'symbol',
            source: GEOJSON_GPU_SOURCE_IDS.POINTS,
            filter: ['==', ['get', '_mvPointKind'], 'symbol'],
            layout: {
                'icon-image': ['get', '_mvShapeSpriteId'],
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-anchor': ['get', '_mvIconAnchor'],
                'icon-size': 1,
                'symbol-sort-key': ['get', '_mvSortKey'],
            },
            paint: {
                'icon-opacity': [
                    'case',
                    activeFeatureExpr,
                    1,
                    ['get', '_mvOpacity'],
                ],
            },
        });
    }

    // ========================================================================
    // Multi-Layer Partitioning & GPU Source Sync
    // ========================================================================

    private rebuildGpuState(): void {
        const useProceduralHatch = this.isProceduralHatchActive();
        this.lastUsedProceduralHatch = useProceduralHatch;

        const polyFeatures: Feature<Polygon | MultiPolygon>[] = [];
        const hatchInputs: HatchPolygonFeature[] = [];
        const fovFeatures: Feature<Polygon | LineString>[] = [];
        const lineFeatures: Feature<LineString | MultiLineString>[] = [];
        const edgeLabelFeatures: Feature<Point>[] = [];
        const pointFeatures: Feature<Point | MultiPoint>[] = [];

        const prevHoveredKey = this.hoveredKey;
        this.featureLookup.clear();

        let layerRank = 0;
        for (const layerId of this.layerOrder) {
            const input = this.layerInputs.get(layerId);
            if (!input || input.visible === false || !input.geojson) {
                continue;
            }
            const currentLayerRank = layerRank++;
            const override = input.styleOverride;
            const opacityMultiplier = clampNumber(
                override?.opacityMultiplier,
                0,
                1,
                1,
            );
            const fallbackPathOptions = {
                ...(override?.strokeColor
                    ? { color: override.strokeColor }
                    : {}),
                ...(override?.fillColor
                    ? { fillColor: override.fillColor }
                    : {}),
                ...(typeof override?.strokeOpacity === 'number'
                    ? { opacity: override.strokeOpacity }
                    : {}),
            };

            const flattened = flattenRenderableFeatures(input.geojson);
            // Prepare resolved entries and sort stably by zIndex within this layer
            const resolvedEntries: Array<{
                flat: FlattenedRenderableFeature;
                subIdx: number;
                style: ResolvedFeatureStyle;
            }> = [];

            for (let idx = 0; idx < flattened.length; idx++) {
                const flat = flattened[idx];
                const leafFeature: Feature<Geometry> = {
                    type: 'Feature',
                    geometry: flat.geometry,
                    properties: flat.feature.properties ?? {},
                };
                const style = resolveFeatureStyle(leafFeature, {
                    fallbackPathOptions,
                    opacityMultiplier,
                });
                if (
                    isSubGroupHidden(
                        input.filePath,
                        style.layerGroup,
                        override?.hiddenSubGroups,
                    )
                ) {
                    continue;
                }
                resolvedEntries.push({ flat, subIdx: idx, style });
            }

            resolvedEntries.sort((a, b) =>
                a.style.zIndex !== b.style.zIndex
                    ? a.style.zIndex - b.style.zIndex
                    : a.subIdx - b.subIdx,
            );

            for (const entry of resolvedEntries) {
                const { flat, subIdx, style } = entry;
                const geom = flat.geometry;
                const props = (flat.feature.properties ?? {}) as Record<
                    string,
                    unknown
                >;
                const effectiveFeatureIndex =
                    typeof props._mvOrigFeatureIndex === 'number' &&
                    Number.isInteger(props._mvOrigFeatureIndex)
                        ? props._mvOrigFeatureIndex
                        : flat.featureIndex;
                const key = `${input.layerId}::${effectiveFeatureIndex}::${subIdx}`;
                const sortKey =
                    currentLayerRank * 10_000 + Math.round(style.zIndex);
                const touchedSources = new Set<GeoJsonGpuSourceId>();

                if (geom.type === 'Polygon' || geom.type === 'MultiPolygon') {
                    const isFovPoly = isFovPolygonFeature(props);
                    if (isFovPoly && !override?.hideFov) {
                        const polygons =
                            geom.type === 'Polygon'
                                ? [geom.coordinates]
                                : geom.coordinates;
                        for (const rings of polygons) {
                            fovFeatures.push({
                                type: 'Feature',
                                id: key,
                                geometry: {
                                    type: 'Polygon',
                                    coordinates: rings,
                                },
                                properties: {
                                    _mvKey: key,
                                    _mvLayerId: input.layerId,
                                    _mvFovPart: 'wedge',
                                    _mvFillColor: resolveMarkerColor(
                                        style.fillColor,
                                        '#d97706',
                                    ),
                                    _mvFillOpacity:
                                        style.pathOptions.fillOpacity ?? 0.14,
                                    _mvStrokeColor: resolveMarkerColor(
                                        style.strokeColor,
                                        '#d97706',
                                    ),
                                    _mvStrokeWidth:
                                        style.pathOptions.weight ?? 1.6,
                                    _mvStrokeOpacity:
                                        style.pathOptions.opacity ?? 0.85,
                                    _mvSortKey: sortKey,
                                },
                            });
                            touchedSources.add(GEOJSON_GPU_SOURCE_IDS.FOV);
                        }
                    } else if (!isFovPoly) {
                        const dashPreset = classifyDashPreset(
                            style.dashArray,
                            style.isRailTicks,
                        );
                        const fillColor = resolveMarkerColor(
                            style.fillColor,
                            '#2563eb',
                        );
                        const strokeColor = resolveMarkerColor(
                            style.strokeColor,
                            '#2563eb',
                        );
                        const fillOpacity =
                            style.pathOptions.fillOpacity ?? 0.14;
                        const strokeOpacity = style.pathOptions.opacity ?? 0.85;
                        const strokeWidth = style.pathOptions.weight ?? 1.8;

                        let patternId: string | undefined;
                        let patternOpacity = 0;

                        if (style.pattern) {
                            const patternSpec = {
                                pattern: style.pattern.pattern,
                                color: style.pattern.color,
                                spacing: style.pattern.spacing,
                                opacity: style.pattern.opacity,
                            };
                            patternId = buildPatternSpriteId(patternSpec);
                            // `style.pattern.opacity` already incorporates `opacityMultiplier`;
                            // keep `_mvPatternOpacity = 1` to avoid quadratic opacity dimming.
                            patternOpacity = 1;

                            if (useProceduralHatch) {
                                const polyRingSets =
                                    geom.type === 'Polygon'
                                        ? [geom.coordinates]
                                        : geom.coordinates;
                                for (const rings of polyRingSets) {
                                    hatchInputs.push({
                                        rings,
                                        pattern: style.pattern.pattern,
                                        color: style.pattern.color,
                                        spacing: style.pattern.spacing,
                                        opacity: style.pattern.opacity,
                                    });
                                }
                            } else {
                                const synth =
                                    this.spriteAtlas.getOrCreatePatternSprite(
                                        patternSpec,
                                    );
                                patternId = synth.id;
                                this.uploadSpriteIfLive(synth.id, synth.image);
                            }
                        }

                        const polyProps: Record<string, unknown> = {
                            _mvKey: key,
                            _mvLayerId: input.layerId,
                            _mvFillColor: fillColor,
                            _mvFillOpacity: fillOpacity,
                            _mvStrokeColor: strokeColor,
                            _mvStrokeWidth: strokeWidth,
                            _mvStrokeOpacity: strokeOpacity,
                            _mvDashPreset: dashPreset,
                            _mvUsePatternFallback: Boolean(
                                patternId && !useProceduralHatch,
                            ),
                            _mvPatternOpacity: patternOpacity,
                            _mvSortKey: sortKey,
                        };
                        if (patternId) {
                            polyProps._mvPatternId = patternId;
                        }

                        polyFeatures.push({
                            type: 'Feature',
                            id: key,
                            geometry: geom,
                            properties: polyProps,
                        });
                        touchedSources.add(GEOJSON_GPU_SOURCE_IDS.POLYS);

                        if (style.edgeLabel) {
                            const outerRing =
                                geom.type === 'Polygon'
                                    ? geom.coordinates[0]
                                    : geom.coordinates[0]?.[0];
                            const anchor = outerRing
                                ? selectEdgeLabelAnchorLngLat(
                                      outerRing,
                                      style.edgeLabelPosition,
                                  )
                                : null;
                            if (anchor) {
                                const pill = this.registerLabelPillSprite(
                                    style.edgeLabel,
                                    strokeColor,
                                );
                                edgeLabelFeatures.push({
                                    type: 'Feature',
                                    id: key,
                                    geometry: {
                                        type: 'Point',
                                        coordinates: anchor,
                                    },
                                    properties: {
                                        _mvKey: key,
                                        _mvLayerId: input.layerId,
                                        _mvLabelSpriteId: pill.id,
                                        _mvLabelText: style.edgeLabel,
                                        _mvOpacity: opacityMultiplier,
                                        _mvSortKey: sortKey,
                                    },
                                });
                                touchedSources.add(
                                    GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
                                );
                            }
                        }
                    }
                } else if (
                    geom.type === 'LineString' ||
                    geom.type === 'MultiLineString'
                ) {
                    const dashPreset = classifyDashPreset(
                        style.dashArray,
                        style.isRailTicks,
                    );
                    const strokeColor = resolveMarkerColor(
                        style.strokeColor,
                        '#2563eb',
                    );
                    const strokeOpacity = style.pathOptions.opacity ?? 0.85;
                    const strokeWidth = style.pathOptions.weight ?? 2.5;
                    const flow = style.flow;
                    const hasArrows = flow !== null;
                    const arrowScale = flow
                        ? clampNumber(flow.sizePx / 8, 0.5, 2.2, 1)
                        : 1;
                    const arrowColor = flow
                        ? resolveMarkerColor(flow.color, strokeColor)
                        : strokeColor;
                    const arrowOpacity = flow ? flow.opacity : strokeOpacity;
                    const primaryRotate =
                        flow?.direction === 'backward' ? 180 : 0;

                    lineFeatures.push({
                        type: 'Feature',
                        id: key,
                        geometry: geom,
                        properties: {
                            _mvKey: key,
                            _mvLayerId: input.layerId,
                            _mvStrokeColor: strokeColor,
                            _mvStrokeWidth: strokeWidth,
                            _mvStrokeOpacity: strokeOpacity,
                            _mvDashPreset: dashPreset,
                            _mvHasArrows: hasArrows,
                            _mvArrowColor: arrowColor,
                            _mvArrowOpacity: arrowOpacity,
                            _mvArrowScale: arrowScale,
                            _mvArrowRotate: primaryRotate,
                            _mvSortKey: sortKey,
                        },
                    });

                    // For bidirectional flow ('both'), emit a companion arrow-only feature rotated 180°
                    if (flow && flow.direction === 'both') {
                        lineFeatures.push({
                            type: 'Feature',
                            id: `${key}::rev`,
                            geometry: geom,
                            properties: {
                                _mvKey: key,
                                _mvLayerId: input.layerId,
                                _mvDashPreset: 'none',
                                _mvHasArrows: true,
                                _mvArrowColor: arrowColor,
                                _mvArrowOpacity: arrowOpacity,
                                _mvArrowScale: arrowScale,
                                _mvArrowRotate: 180,
                                _mvSortKey: sortKey,
                            },
                        });
                    }
                    touchedSources.add(GEOJSON_GPU_SOURCE_IDS.LINES);

                    if (style.edgeLabel) {
                        const firstLine =
                            geom.type === 'LineString'
                                ? geom.coordinates
                                : geom.coordinates[0];
                        const anchor = firstLine
                            ? selectEdgeLabelAnchorLngLat(
                                  firstLine,
                                  style.edgeLabelPosition,
                              )
                            : null;
                        if (anchor) {
                            const pill = this.registerLabelPillSprite(
                                style.edgeLabel,
                                strokeColor,
                            );
                            edgeLabelFeatures.push({
                                type: 'Feature',
                                id: key,
                                geometry: {
                                    type: 'Point',
                                    coordinates: anchor,
                                },
                                properties: {
                                    _mvKey: key,
                                    _mvLayerId: input.layerId,
                                    _mvLabelSpriteId: pill.id,
                                    _mvLabelText: style.edgeLabel,
                                    _mvOpacity: opacityMultiplier,
                                    _mvSortKey: sortKey,
                                },
                            });
                            touchedSources.add(
                                GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
                            );
                        }
                    }
                } else if (
                    geom.type === 'Point' ||
                    geom.type === 'MultiPoint'
                ) {
                    // 1. Optional Camera FOV wedge, sightline, range rings, and midpoint badge
                    if (!override?.hideFov) {
                        const fovSpec = extractFovSpecFromProperties(props);
                        if (fovSpec) {
                            const origins =
                                geom.type === 'Point'
                                    ? [geom.coordinates]
                                    : geom.coordinates;
                            const showBadges =
                                override?.showFovMidpointBadges !== false;
                            for (const origin of origins) {
                                this.appendFovForOrigin(
                                    origin[1],
                                    origin[0],
                                    fovSpec,
                                    key,
                                    input.layerId,
                                    sortKey,
                                    opacityMultiplier,
                                    showBadges,
                                    fovFeatures,
                                    edgeLabelFeatures,
                                    touchedSources,
                                );
                            }
                        }
                    }

                    // 2. Point marker rendering (circles vs SpriteAtlas geometric shapes)
                    const effectiveShape = resolveEffectivePointShape(
                        props,
                        style,
                    );
                    if (!override?.hidePoints && effectiveShape !== 'none') {
                        const fillColor = resolveMarkerColor(
                            style.markerColor,
                            '#2563eb',
                        );
                        const strokeColor = resolveMarkerColor(
                            style.markerIconColor,
                            '#ffffff',
                        );
                        const pointOpacity =
                            style.pathOptions.opacity ?? opacityMultiplier;

                        const useSimpleCircle =
                            effectiveShape === 'dot' ||
                            (effectiveShape === 'circle' &&
                                !style.markerSymbol);

                        if (useSimpleCircle) {
                            const radius =
                                effectiveShape === 'dot'
                                    ? clampNumber(
                                          style.markerSizePx,
                                          2.5,
                                          24,
                                          5,
                                      )
                                    : clampNumber(
                                          style.markerSizePx * 0.45,
                                          4,
                                          24,
                                          9,
                                      );
                            pointFeatures.push({
                                type: 'Feature',
                                id: key,
                                geometry: geom,
                                properties: {
                                    _mvKey: key,
                                    _mvLayerId: input.layerId,
                                    _mvPointKind: 'circle',
                                    _mvCircleRadius: radius,
                                    _mvCircleColor: fillColor,
                                    _mvCircleStrokeColor: strokeColor,
                                    _mvCircleOpacity: pointOpacity,
                                    _mvSortKey: sortKey,
                                },
                            });
                        } else {
                            const effectiveFill =
                                effectiveShape === 'emoji' &&
                                !style.hasExplicitMarkerColor
                                    ? 'transparent'
                                    : fillColor;
                            const synth =
                                this.spriteAtlas.getOrCreateShapeSprite({
                                    shape: effectiveShape,
                                    fill: effectiveFill,
                                    stroke: strokeColor,
                                    size: style.markerSizePx,
                                    ...(style.markerSymbol
                                        ? { symbol: style.markerSymbol }
                                        : {}),
                                });
                            this.uploadSpriteIfLive(synth.id, synth.image);

                            pointFeatures.push({
                                type: 'Feature',
                                id: key,
                                geometry: geom,
                                properties: {
                                    _mvKey: key,
                                    _mvLayerId: input.layerId,
                                    _mvPointKind: 'symbol',
                                    _mvShapeSpriteId: synth.id,
                                    _mvIconAnchor:
                                        effectiveShape === 'pin' ||
                                        effectiveShape === 'emoji-pin'
                                            ? 'bottom'
                                            : 'center',
                                    _mvOpacity: pointOpacity,
                                    _mvSortKey: sortKey,
                                },
                            });
                        }
                        touchedSources.add(GEOJSON_GPU_SOURCE_IDS.POINTS);

                        if (style.markerLabel && style.labelAlways) {
                            const labelCoord =
                                geom.type === 'Point'
                                    ? geom.coordinates
                                    : geom.coordinates[0];
                            if (labelCoord) {
                                const pill = this.registerLabelPillSprite(
                                    style.markerLabel,
                                    fillColor,
                                );
                                edgeLabelFeatures.push({
                                    type: 'Feature',
                                    id: `${key}::mlabel`,
                                    geometry: {
                                        type: 'Point',
                                        coordinates: labelCoord,
                                    },
                                    properties: {
                                        _mvKey: key,
                                        _mvLayerId: input.layerId,
                                        _mvLabelSpriteId: pill.id,
                                        _mvLabelText: style.markerLabel,
                                        _mvOpacity: pointOpacity,
                                        _mvSortKey: sortKey,
                                    },
                                });
                                touchedSources.add(
                                    GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
                                );
                            }
                        }
                    }
                }

                if (touchedSources.size > 0) {
                    this.featureLookup.set(key, {
                        key,
                        layerId: input.layerId,
                        filePath: input.filePath,
                        featureIndex: effectiveFeatureIndex,
                        feature: flat.feature,
                        resolvedStyle: style,
                        sourceIds: Array.from(touchedSources),
                    });
                }
            }
        }

        // Push batched FeatureCollections to all 5 GPU sources
        const activeSpriteIds = new Set<string>();
        for (const f of polyFeatures) {
            const patId: unknown = f.properties?._mvPatternId;
            if (
                f.properties?._mvUsePatternFallback === true &&
                typeof patId === 'string' &&
                patId.length > 0
            ) {
                activeSpriteIds.add(patId);
            }
        }
        for (const f of edgeLabelFeatures) {
            const lblId: unknown = f.properties?._mvLabelSpriteId;
            if (typeof lblId === 'string' && lblId.length > 0) {
                activeSpriteIds.add(lblId);
            }
        }
        for (const f of pointFeatures) {
            const shpId: unknown = f.properties?._mvShapeSpriteId;
            if (typeof shpId === 'string' && shpId.length > 0) {
                activeSpriteIds.add(shpId);
            }
        }
        this.spriteAtlas.setActiveSprites(this.spriteOwnerKey, activeSpriteIds);

        this.engine.setGeoJsonData(GEOJSON_GPU_SOURCE_IDS.POLYS, {
            type: 'FeatureCollection',
            features: polyFeatures,
        });
        this.engine.setGeoJsonData(GEOJSON_GPU_SOURCE_IDS.FOV, {
            type: 'FeatureCollection',
            features: fovFeatures,
        });
        this.engine.setGeoJsonData(GEOJSON_GPU_SOURCE_IDS.LINES, {
            type: 'FeatureCollection',
            features: lineFeatures,
        });
        this.engine.setGeoJsonData(GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS, {
            type: 'FeatureCollection',
            features: edgeLabelFeatures,
        });
        this.engine.setGeoJsonData(GEOJSON_GPU_SOURCE_IDS.POINTS, {
            type: 'FeatureCollection',
            features: pointFeatures,
        });

        // Push hatched polygons to ProceduralHatchLayer (or clear/hide when fallback is active)
        if (useProceduralHatch) {
            this.proceduralHatchLayer.setPolygons(hatchInputs);
            this.proceduralHatchLayer.setVisible(hatchInputs.length > 0);
        } else {
            this.proceduralHatchLayer.clear();
            this.proceduralHatchLayer.setVisible(false);
        }

        // Preserve active hover & highlight states if features still exist; clear stale ones
        if (prevHoveredKey !== null) {
            const existing = this.featureLookup.get(prevHoveredKey);
            if (!existing) {
                for (const srcId of Object.values(GEOJSON_GPU_SOURCE_IDS)) {
                    this.engine.removeFeatureState(
                        srcId,
                        prevHoveredKey,
                        'hover',
                    );
                }
                this.hoveredKey = null;
            }
        }
        if (this.highlightedKeys.size > 0) {
            for (const key of Array.from(this.highlightedKeys)) {
                if (!this.featureLookup.has(key)) {
                    for (const srcId of Object.values(GEOJSON_GPU_SOURCE_IDS)) {
                        this.engine.removeFeatureState(srcId, key, 'highlight');
                        if (this.hoveredKey !== key) {
                            this.engine.removeFeatureState(srcId, key, 'hover');
                        }
                    }
                    this.highlightedKeys.delete(key);
                }
            }
        }
    }

    private appendFovForOrigin(
        originLat: number,
        originLng: number,
        spec: CameraFovSpec,
        key: string,
        layerId: string,
        sortKey: number,
        opacityMultiplier: number,
        showMidpointBadge: boolean,
        fovFeatures: Feature<Polygon | LineString>[],
        edgeLabelFeatures: Feature<Point>[],
        touchedSources: Set<GeoJsonGpuSourceId>,
    ): void {
        const color = resolveMarkerColor(spec.color, '#d97706');

        // 1. Geodesic FOV wedge sector polygon (CCW RFC 7946 winding in [lng, lat])
        const cwWedge = buildFovWedgePoints(
            originLat,
            originLng,
            spec.bearingDeg,
            spec.fovAngleDeg,
            spec.rangeKm,
            24,
        );
        const ccwCoords: Position[] = [...cwWedge]
            .reverse()
            .map((pt) => [pt.lng, pt.lat]);

        fovFeatures.push({
            type: 'Feature',
            id: key,
            geometry: {
                type: 'Polygon',
                coordinates: [ccwCoords],
            },
            properties: {
                _mvKey: key,
                _mvLayerId: layerId,
                _mvFovPart: 'wedge',
                _mvFillColor: color,
                _mvFillOpacity: 0.14 * opacityMultiplier,
                _mvStrokeColor: color,
                _mvStrokeWidth: 1.4,
                _mvStrokeOpacity: 0.7 * opacityMultiplier,
                _mvSortKey: sortKey,
            },
        });

        // 2. Centerline sightline ray
        const tip = destinationPoint(
            originLat,
            originLng,
            spec.bearingDeg,
            spec.rangeKm,
        );
        fovFeatures.push({
            type: 'Feature',
            id: `${key}::sightline`,
            geometry: {
                type: 'LineString',
                coordinates: [
                    [originLng, originLat],
                    [tip.lng, tip.lat],
                ],
            },
            properties: {
                _mvKey: key,
                _mvLayerId: layerId,
                _mvFovPart: 'sightline',
                _mvStrokeColor: color,
                _mvStrokeWidth: 1.4,
                _mvStrokeOpacity: 0.85 * opacityMultiplier,
                _mvSortKey: sortKey,
            },
        });

        // 3. Optional concentric geodesic range rings (capped at 8)
        if (spec.rangeRadiiKm && spec.rangeRadiiKm.length > 0) {
            const radii = spec.rangeRadiiKm.slice(0, 8);
            for (let i = 0; i < radii.length; i++) {
                const ringPts = buildRangeRingPoints(
                    originLat,
                    originLng,
                    radii[i],
                    64,
                );
                fovFeatures.push({
                    type: 'Feature',
                    id: `${key}::ring${i}`,
                    geometry: {
                        type: 'LineString',
                        coordinates: ringPts.map((pt) => [pt.lng, pt.lat]),
                    },
                    properties: {
                        _mvKey: key,
                        _mvLayerId: layerId,
                        _mvFovPart: 'ring',
                        _mvStrokeColor: color,
                        _mvStrokeWidth: 1,
                        _mvStrokeOpacity: 0.45 * opacityMultiplier,
                        _mvSortKey: sortKey,
                    },
                });
            }
        }
        touchedSources.add(GEOJSON_GPU_SOURCE_IDS.FOV);

        // 4. Offline-safe midpoint distance / azimuth / optical frame-width badge pill
        if (showMidpointBadge) {
            const mid = destinationPoint(
                originLat,
                originLng,
                spec.bearingDeg,
                spec.rangeKm * 0.55,
            );
            const badgeText = formatFovMidpointBadgeText(spec);
            const pill = this.registerLabelPillSprite(badgeText, color, 240);
            edgeLabelFeatures.push({
                type: 'Feature',
                id: `${key}::fovbadge`,
                geometry: {
                    type: 'Point',
                    coordinates: [mid.lng, mid.lat],
                },
                properties: {
                    _mvKey: key,
                    _mvLayerId: layerId,
                    _mvLabelSpriteId: pill.id,
                    _mvLabelText: badgeText,
                    _mvOpacity: opacityMultiplier,
                    _mvSortKey: sortKey,
                },
            });
            touchedSources.add(GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS);
        }
    }

    private registerLabelPillSprite(
        text: string,
        accentColor: string,
        maxWidthPx = 180,
    ): { id: string; image: SpriteImageData } {
        const synth = this.spriteAtlas.getOrCreateLabelSprite({
            text,
            theme: this.labelTheme,
            accentColor,
            maxWidthPx,
        });
        this.uploadSpriteIfLive(synth.id, synth.image);
        return synth;
    }

    private uploadSpriteIfLive(id: string, image: SpriteImageData): void {
        const rawMap = this.engine.getRawMap();
        if (!rawMap) return;
        if (rawMap.isStyleLoaded?.() === false) return;
        try {
            if (!rawMap.hasImage(id)) {
                rawMap.addImage(
                    id,
                    {
                        width: image.width,
                        height: image.height,
                        data: image.data,
                    },
                    { pixelRatio: image.pixelRatio, sdf: Boolean(image.sdf) },
                );
            }
        } catch {
            // Defer cleanly to SpriteAtlas `styleimagemissing` when the style is mid-load.
        }
    }

    // ========================================================================
    // Reduced-Motion-Aware Animated Flow Loop
    // ========================================================================

    private prefersReducedMotion(): boolean {
        const win = this.ownerWindow;
        try {
            if (
                win &&
                typeof win.matchMedia === 'function' &&
                win.matchMedia('(prefers-reduced-motion: reduce)').matches
            ) {
                return true;
            }
        } catch {
            // Ignore matchMedia errors in headless or restricted runtimes.
        }
        return false;
    }

    private scheduleFlowTick(): void {
        if (!this.animatedFlowEnabled || this.disposed) return;
        const win = this.ownerWindow;
        if (!win || typeof win.requestAnimationFrame !== 'function') {
            return;
        }
        this.flowRafId = win.requestAnimationFrame((timestamp: number) => {
            this.flowRafId = null;
            if (!this.animatedFlowEnabled || this.disposed) return;
            if (this.prefersReducedMotion()) {
                this.stopFlowAnimation(true);
                return;
            }
            if (timestamp - this.lastFlowStepTime >= 110) {
                this.lastFlowStepTime = timestamp;
                const frame =
                    ANIMATED_DASH_FRAMES[
                        this.flowFrameIndex % ANIMATED_DASH_FRAMES.length
                    ];
                this.flowFrameIndex++;
                this.engine.setPaintProperty(
                    GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
                    'line-dasharray',
                    frame.slice(),
                );
                const pulse = 0.82 + 0.18 * Math.sin(timestamp * 0.004);
                this.engine.setPaintProperty(
                    GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
                    'icon-opacity',
                    ['*', ['get', '_mvArrowOpacity'], pulse],
                );
            }
            this.scheduleFlowTick();
        });
    }

    private stopFlowAnimation(restoreStaticPaint: boolean): void {
        this.animatedFlowEnabled = false;
        if (this.flowRafId !== null) {
            const win = this.ownerWindow;
            if (win && typeof win.cancelAnimationFrame === 'function') {
                win.cancelAnimationFrame(this.flowRafId);
            }
            this.flowRafId = null;
        }
        if (restoreStaticPaint && !this.disposed) {
            this.engine.setPaintProperty(
                GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
                'line-dasharray',
                DASH_PRESET_ARRAYS.dashed.slice(),
            );
            this.engine.setPaintProperty(
                GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
                'icon-opacity',
                ['get', '_mvArrowOpacity'],
            );
        }
    }
}
