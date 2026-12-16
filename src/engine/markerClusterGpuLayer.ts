/**
 * @module engine/markerClusterGpuLayer
 *
 * 100% WebGL GPU engine for Markers, Web Worker Supercluster, Semantic Donut Cluster Rings,
 * Stacked-Cluster Detection, GPU Link Edges with `O(deg(v))` `feature-state` Hover Dimming,
 * Document-Order Routes, Calculated Routes, Live GPS Geodesic Ring, Special Pins
 * (search, routing origin, live `ElevationProfile` scrub dot), and `PinDropController` overlay.
 *
 * @remarks
 * Implements Techniques #4 and #5 of Map View's Pure-WebGL v7.0 architecture with zero
 * `leaflet` runtime or type dependencies:
 * - **Web Worker Supercluster 8-Bucket (`c0..c7`) Semantic Donut Clustering**: `mv-markers`
 *   assigns each marker `_mvColorBucket` (`0..6` for the frequency-sorted top-7 marker colors,
 *   `7` for overflow `"other"` colored `#64748b`) and sums `c0..c7` inside MapLibre's Supercluster
 *   Web Worker via `clusterProperties`. `mv-markers-clusters` evaluates a deterministic `concat`
 *   `icon-image` expression (`mv-cluster:g<gen>-<l|d>:<size>:<quantizedSlices>:<count>`) quantized
 *   into 20 steps (5% granularity) to bound sprite cardinality inside `SpriteAtlas`'s 512-entry LRU.
 * - **Active Sprite Pinning & Stale Cluster Pruning**: every marker, label pill, special pin,
 *   and PinDrop sprite currently on screen is pinned via `SpriteAtlas.setActiveSprites(ownerKey, ids)`
 *   so LRU eviction cannot evict live icons, while `SpriteAtlas.pruneStaleClusterSprites(prefix)`
 *   reclaims obsolete generation/theme cluster donuts on palette changes, theme toggles,
 *   clustering toggles, and `dispose()`.
 * - **Technique #4 (Incremental `updateData()` Single-Marker Diffs)**: `upsertMarker()` and
 *   `removeMarker()` dispatch minimal {@link GeoJSONSourceDiff} updates through
 *   {@link MapEngine.updateGeoJsonData} whenever the top-7 semantic palette stays stable,
 *   falling back to a full rebuild ONLY when an upsert introduces/promotes a new top-7 color
 *   or a removal vacates a top-7 slot while overflow colors exist.
 * - **Technique #5 (`O(deg(v))` GPU `feature-state` Link-Edge Hover Dimming)**: `setHoveredMarker()`
 *   sets `{ focus: true }` strictly on the hovered marker, its direct graph neighbors, and
 *   incident link edges using `markerToEdges`/`markerToNeighbors` adjacency sets, switching
 *   GPU paint expressions (`0.95` vs `0.12` on links; `100%` vs `25%` on unclustered markers)
 *   with zero GeoJSON rebuilds.
 * - **Promise/Callback `inspectCluster()` & Co-Location Threshold**: supports both MapLibre v5
 *   Promise-returning `GeoJSONSource` cluster queries and callback-based mocks, opening the
 *   stacked-marker picker when leaves fall within `coLocationEpsDeg` (`< 1e-5` deg ≈ 1.1 m)
 *   or cannot expand below `maxCanonicalZoom`.
 * - **Live `ElevationProfile` Scrub Dot Lifecycle**: `setElevationScrubCoord()` manages the
 *   reserved `'elevation-scrub'` center-anchored dot on `mv-special-pins`, pinning its sprite
 *   while active and removing it cleanly when scrubbed off or when the popup closes.
 */

import type {
    ExpressionSpecification,
    GeoJSONSourceSpecification,
    LayerSpecification,
    SymbolLayerSpecification,
} from 'maplibre-gl';
import { type GeoJSONSourceDiff, type MapEngine } from 'src/engine/mapEngine';
import {
    canonicalZoomToMapLibre,
    clampLat,
    EARTH_MEAN_RADIUS_METERS,
    GeoLatLng,
    type LatLngInput,
    mapLibreZoomToCanonical,
    normalizeLng,
} from 'src/geo/latLng';
import {
    buildPinSpriteId,
    type PinSpriteSpec,
    resolveMarkerColor,
    type SpriteAtlas,
} from 'src/icons/spriteAtlas';

/** Maximum number of distinct marker color buckets tracked explicitly before overflowing to bucket `7`. */
export const MAX_CLUSTER_PALETTE_SLOTS = 7;

/** Overflow bucket index (`c7`) for markers whose color falls outside the top 7 palette colors. */
export const OTHER_CLUSTER_BUCKET_INDEX = 7;

/** Fallback color used for bucket `7` ("other") in semantic donut cluster rings. */
export const OTHER_CLUSTER_COLOR = '#64748b';

/** Default marker color fallback when a marker's icon spec omits or supplies an invalid color. */
const DEFAULT_MARKER_COLOR = '#2563eb';

/** Default color for Google-Maps-style `'emoji-pin'` teardrops in semantic cluster donuts. */
const DEFAULT_EMOJI_PIN_COLOR = '#d63e2a';

/**
 * Resolve the effective semantic cluster color for a marker pin spec,
 * defaulting `'emoji-pin'` to warm Google-Maps red (`#d63e2a`) and other pins to `#2563eb`.
 * @param icon Optional pin sprite specification.
 * @returns Sanitized CSS color string.
 */
function resolveDefaultPinClusterColor(icon?: PinSpriteSpec): string {
    const shape =
        typeof icon?.shape === 'string' ? icon.shape.trim().toLowerCase() : '';
    return resolveMarkerColor(
        icon?.markerColor,
        shape === 'emoji-pin' ? DEFAULT_EMOJI_PIN_COLOR : DEFAULT_MARKER_COLOR,
    );
}

/** Default color for inter-note link edges when unspecified. */
const DEFAULT_LINK_COLOR = '#64748b';

/** Default color for document-order route connectors. */
const DEFAULT_ORDER_ROUTE_COLOR = '#f97316';

/** Default color for calculated GraphHopper/routing polylines. */
const DEFAULT_CALCULATED_ROUTE_COLOR = '#2563eb';

/** Default color for live GPS dot and accuracy ring. */
const DEFAULT_GPS_COLOR = '#2563eb';

/** Default color for PinDrop accuracy ring and draggable pin. */
const DEFAULT_PINDROP_COLOR = '#ef4444';

/** Default color for the live `ElevationProfile` scrub dot. */
const DEFAULT_ELEVATION_SCRUB_COLOR = '#f97316';

/** Default Supercluster radius in CSS pixels. */
const DEFAULT_CLUSTER_RADIUS_PX = 40;

/** Default Supercluster maximum zoom (MapLibre GL zoom level). */
const DEFAULT_CLUSTER_MAX_GL_ZOOM = 22;

/** Default canonical maximum zoom level used during cluster inspection. */
const DEFAULT_MAX_CANONICAL_ZOOM = 22;

/** Default co-location threshold in degrees (~1.1 m at the equator). */
const DEFAULT_CO_LOCATION_EPS_DEG = 1e-5;

/** Default upper bound on cluster leaves fetched for stacked-cluster picker popups. */
const DEFAULT_MAX_PICKER_LEAVES = 200;

/** Quantization bins (5% granularity) bounding semantic cluster sprite cardinality inside the 512-entry LRU. */
export const CLUSTER_SLICE_QUANT_STEPS = 20;

/** Default vertex count for geodesic circle polygons (GPS & PinDrop accuracy rings). */
const DEFAULT_GEODESIC_RING_STEPS = 64;

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/** Reserved special-pin identifier for the active search result pin. */
export const SEARCH_RESULT_PIN_ID = 'search-result';

/** Reserved special-pin identifier for the active routing origin pin. */
export const ROUTING_ORIGIN_PIN_ID = 'routing-origin';

/** Reserved special-pin identifier for the live `ElevationProfile` scrub highlight dot. */
export const ELEVATION_SCRUB_PIN_ID = 'elevation-scrub';

/** Canonical MapLibre source identifiers managed by {@link MarkerClusterGpuLayer}. */
export const GPU_SOURCE_IDS = {
    LINKS: 'mv-links',
    ORDER_ROUTES: 'mv-order-routes',
    CALCULATED_ROUTES: 'mv-calculated-routes',
    GPS: 'mv-gps',
    MARKERS: 'mv-markers',
    SPECIAL_PINS: 'mv-special-pins',
    PINDROP: 'mv-pindrop',
} as const;

/** Canonical MapLibre layer identifiers managed by {@link MarkerClusterGpuLayer} (bottom-to-top z-order). */
export const GPU_LAYER_IDS = {
    LINKS: 'mv-links',
    ORDER_ROUTES: 'mv-order-routes',
    CALCULATED_ROUTES: 'mv-calculated-routes',
    GPS_ACCURACY_FILL: 'mv-gps-accuracy-fill',
    GPS_ACCURACY_OUTLINE: 'mv-gps-accuracy-outline',
    GPS_DOT: 'mv-gps-dot',
    MARKERS_UNCLUSTERED: 'mv-markers-unclustered',
    MARKERS_LABELS: 'mv-markers-labels',
    MARKERS_CLUSTERS: 'mv-markers-clusters',
    SPECIAL_PINS: 'mv-special-pins',
    PINDROP_RING_FILL: 'mv-pindrop-ring-fill',
    PINDROP_RING_LINE: 'mv-pindrop-ring-line',
    PINDROP_PIN: 'mv-pindrop-pin',
} as const;

/** Placement mode for permanent offline Canvas2D marker label pills. */
export type MarkerLabelMode = 'off' | 'left' | 'right';

/** Category of a transient special pin rendered on `mv-special-pins`. */
export type GpuSpecialPinKind =
    | 'search'
    | 'routing-origin'
    | 'elevation-scrub'
    | 'custom';

/** Leaflet-free point marker descriptor ingested by {@link MarkerClusterGpuLayer}. */
export interface GpuMarkerInput {
    /** Stable unique marker identifier (e.g. `FileMarker.id` or `FloatingMarker.id`). */
    id: string;
    /** WGS84 coordinate of the marker. */
    location: LatLngInput;
    /** Primary marker title shown in hover previews, labels, and stacked-cluster pickers. */
    title: string;
    /** Optional secondary subtitle (e.g. vault folder path or inline snippet). */
    subtitle?: string;
    /** Optional marker tags displayed as compact pills in stacked-cluster pickers. */
    tags?: string[];
    /** Visual pin specification (shape, colors, Lucide/`fa-*`/emoji glyph, and up to 4 corner badges). */
    icon: PinSpriteSpec;
    /** Marker opacity clamped to `[0, 1]` (default `1`). */
    opacity?: number;
    /** Optional explicit permanent label text (falls back to `title` when `markerLabels !== 'off'`). */
    label?: string;
    /** Optional flag indicating whether this marker supports drag-to-move interaction. */
    draggable?: boolean;
    /** Optional opaque caller payload (e.g. owning `FileMarker` or `BaseGeoLayer`). */
    data?: unknown;
}

/** Leaflet-free inter-note link edge rendered on `mv-links`. */
export interface GpuLinkEdgeInput {
    /** Stable unique edge identifier (promoted via `_mvEdgeId` for `feature-state`). */
    id: string;
    /** Identifier of the first endpoint marker. */
    fromId: string;
    /** Identifier of the second endpoint marker. */
    toId: string;
    /** Coordinate of the first endpoint. */
    from: LatLngInput;
    /** Coordinate of the second endpoint. */
    to: LatLngInput;
    /** Optional sanitized CSS line color (default `'#64748b'`). */
    color?: string;
    /** Optional line stroke width in CSS pixels (default `2`). */
    width?: number;
    /** Optional baseline line opacity in `[0, 1]` when hover dimming is inactive (default `0.75`). */
    opacity?: number;
    /** Optional dashed indicator metadata. */
    dashed?: boolean;
    /** Optional edge label metadata. */
    label?: string;
}

/** Leaflet-free polyline route rendered on `mv-order-routes` or `mv-calculated-routes`. */
export interface GpuRouteInput {
    /** Stable unique route identifier. */
    id: string;
    /** Ordered WGS84 vertices forming the polyline (`>= 2` valid vertices required). */
    coordinates: LatLngInput[];
    /** Optional sanitized CSS line color. */
    color?: string;
    /** Optional line stroke width in CSS pixels. */
    width?: number;
    /** Optional line opacity in `[0, 1]`. */
    opacity?: number;
    /** Optional route label or profile metadata. */
    label?: string;
}

/** Live geolocation dot and geodesic accuracy ring state rendered on `mv-gps`. */
export interface GpuGpsState {
    /** Current WGS84 user location. */
    location: LatLngInput;
    /** Optional horizontal accuracy radius in meters (`> 0` renders geodesic polygon ring). */
    accuracyMeters?: number;
    /** Optional compass heading in degrees clockwise from north. */
    headingDegrees?: number;
    /** Optional accent color (default `'#2563eb'`). */
    color?: string;
}

/** Transient special pin rendered on `mv-special-pins` (search, routing origin, elevation scrub dot). */
export interface GpuSpecialPinInput {
    /** Stable special pin identifier. */
    id: string;
    /** Semantic kind determining default styling and anchor geometry. */
    kind: GpuSpecialPinKind;
    /** WGS84 coordinate of the special pin. */
    location: LatLngInput;
    /** Optional display title or tooltip text. */
    title?: string;
    /** Optional custom composite pin specification overriding kind defaults. */
    icon?: PinSpriteSpec;
    /** Optional CSS color override. */
    color?: string;
    /** Optional logical size in CSS pixels for dot-style special pins (e.g. `'elevation-scrub'`). */
    radiusPx?: number;
}

/** Live PinDropController accuracy ring and draggable pin state rendered on `mv-pindrop`. */
export interface GpuPinDropState {
    /** Current dropped pin WGS84 coordinate. */
    location: LatLngInput;
    /** Optional GPS accuracy ring radius in meters (`> 0` renders geodesic accuracy polygon). */
    accuracyMeters?: number;
    /** Optional CSS accent color (default `'#ef4444'`). */
    color?: string;
    /** Optional human-readable label. */
    label?: string;
    /** Optional custom pin sprite specification. */
    icon?: PinSpriteSpec;
}

/** Selectable marker entry returned for co-located or max-zoom stacked clusters. */
export interface GpuClusterPickerItem {
    /** Stable unique marker identifier. */
    id: string;
    /** Primary marker title. */
    title: string;
    /** Optional secondary subtitle. */
    subtitle?: string;
    /** Optional marker tags. */
    tags?: string[];
    /** Resolved sanitized CSS color for swatch indicators. */
    color: string;
    /** PNG data URL rendered synchronously via {@link SpriteAtlas.renderPinToDataUrl}, or `null` if unavailable. */
    iconDataUrl: string | null;
    /** WGS84 coordinate of the marker. */
    location: GeoLatLng;
    /** Original {@link GpuMarkerInput} record backing this picker item. */
    marker: GpuMarkerInput;
}

/** Result of inspecting a clicked Supercluster node via {@link MarkerClusterGpuLayer.inspectCluster}. */
export type GpuClusterInspectResult =
    | {
          /** Cluster is co-located or cannot expand further: open the stacked-marker picker UI. */
          kind: 'picker';
          /** Ordered selectable leaf marker items with PNG icon previews. */
          items: GpuClusterPickerItem[];
          /** Center coordinate of the cluster. */
          coord: GeoLatLng;
          /** Total leaf count inspected. */
          leafCount: number;
          /** Supercluster cluster ID. */
          clusterId: number;
      }
    | {
          /** Cluster contains spatially separated markers: smoothly zoom to expand it. */
          kind: 'zoom';
          /** Target canonical 256 px zoom level that splits the cluster. */
          targetCanonicalZoom: number;
          /** Target coordinate to center on during expansion. */
          targetCoord: GeoLatLng;
          /** Number of leaves sampled/present. */
          leafCount: number;
          /** Up to 3 preview titles of constituent markers. */
          previewTitles: string[];
          /** Supercluster cluster ID. */
          clusterId: number;
      };

/** Lightweight cluster hover summary for non-blocking hover preview pills. */
export interface GpuClusterHoverPreview {
    /** Total number of markers in the cluster. */
    count: number;
    /** Up to 3 constituent marker titles. */
    titles: string[];
    /** Matching sanitized CSS colors for the preview color dots. */
    colors: string[];
}

/** Construction options for {@link MarkerClusterGpuLayer}. */
export interface MarkerClusterGpuLayerOptions {
    /** Enable Web Worker Supercluster grouping (default `true`). */
    clusterEnabled?: boolean;
    /** Supercluster grouping radius in CSS pixels (default `40`). */
    clusterRadius?: number;
    /** Permanent marker label placement mode (default `'off'`). */
    markerLabels?: MarkerLabelMode;
    /** Active UI color theme (`true` = dark, `false` = light; default `false`). */
    darkMode?: boolean;
    /** Degree spread below which cluster leaves are treated as co-located/stacked (default `1e-5`). */
    coLocationEpsDeg?: number;
    /** Maximum number of leaves queried from Supercluster for picker popups (default `200`). */
    maxPickerLeaves?: number;
}

interface StoredMarkerRecord {
    input: GpuMarkerInput;
    location: GeoLatLng;
    resolvedColor: string;
    opacity: number;
    spriteId: string;
    labelSpriteId: string | null;
    anchor: 'bottom' | 'center';
    shape: string;
    hasBadges: boolean;
}

interface StoredLinkEdge {
    id: string;
    fromId: string;
    toId: string;
    from: GeoLatLng;
    to: GeoLatLng;
    color: string;
    width: number;
    opacity: number;
    dashed: boolean;
    label: string;
}

interface ClusterGeoJsonSourceLike {
    getClusterExpansionZoom?: (
        clusterId: number,
        callback?: (err: unknown, zoom?: number) => void,
    ) => unknown;
    getClusterLeaves?: (
        clusterId: number,
        limit: number,
        offset: number,
        callback?: (err: unknown, features?: GeoJSON.Feature[]) => void,
    ) => unknown;
}

const EMPTY_FEATURE_COLLECTION: GeoJSON.FeatureCollection = {
    type: 'FeatureCollection',
    features: [],
};

/**
 * Supercluster `clusterProperties` reducers summing marker counts per color bucket `c0..c7`
 * directly inside MapLibre's Web Worker.
 */
const CLUSTER_BUCKET_PROPERTIES: Record<string, [unknown, unknown]> = {
    c0: ['+', ['case', ['==', ['get', '_mvColorBucket'], 0], 1, 0]],
    c1: ['+', ['case', ['==', ['get', '_mvColorBucket'], 1], 1, 0]],
    c2: ['+', ['case', ['==', ['get', '_mvColorBucket'], 2], 1, 0]],
    c3: ['+', ['case', ['==', ['get', '_mvColorBucket'], 3], 1, 0]],
    c4: ['+', ['case', ['==', ['get', '_mvColorBucket'], 4], 1, 0]],
    c5: ['+', ['case', ['==', ['get', '_mvColorBucket'], 5], 1, 0]],
    c6: ['+', ['case', ['==', ['get', '_mvColorBucket'], 6], 1, 0]],
    c7: ['+', ['case', ['==', ['get', '_mvColorBucket'], 7], 1, 0]],
};

/**
 * Clamp a numeric value to `[min, max]`, falling back to `fallback` when non-finite.
 *
 * @param value Candidate number.
 * @param min Lower inclusive bound.
 * @param max Upper inclusive bound.
 * @param fallback Safe default when `value` is not finite.
 * @returns Clamped finite number.
 */
function clampFinite(
    value: number | undefined,
    min: number,
    max: number,
    fallback: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, value));
}

/**
 * Resolve the MapLibre `icon-anchor` for a composite marker pin shape.
 * Center-anchored badges (`'simple-circle'`, `'emoji'`) anchor at `'center'`;
 * all teardrop/pointed silhouettes (including `'emoji-pin'`) anchor at `'bottom'`.
 *
 * @param shape Raw shape name from {@link PinSpriteSpec.shape}.
 * @returns `'center'` for `'simple-circle'` or `'emoji'`, otherwise `'bottom'`.
 */
function resolvePinAnchor(shape?: string): 'bottom' | 'center' {
    const normalized =
        typeof shape === 'string' ? shape.trim().toLowerCase() : '';
    return normalized === 'simple-circle' || normalized === 'emoji'
        ? 'center'
        : 'bottom';
}

/**
 * Generate a closed WGS84 spherical geodesic circle `GeoJSON.Polygon` centered on
 * `center` with great-circle radius `radiusMeters` (zero Leaflet dependency).
 *
 * @param center Center geographic coordinate.
 * @param radiusMeters Circle radius in meters (must be `> 0`).
 * @param steps Number of perimeter vertices before closing the ring (clamped to `[8, 256]`, default `64`).
 * @returns Closed GeoJSON `Polygon` geometry in `[lng, lat]` coordinate order.
 */
export function buildGeodesicCirclePolygon(
    center: LatLngInput,
    radiusMeters: number,
    steps: number = DEFAULT_GEODESIC_RING_STEPS,
): GeoJSON.Polygon {
    const origin = GeoLatLng.from(center);
    const safeSteps = Math.round(
        clampFinite(steps, 8, 256, DEFAULT_GEODESIC_RING_STEPS),
    );
    const safeRadius =
        Number.isFinite(radiusMeters) && radiusMeters > 0 ? radiusMeters : 0;
    const lat1 = clampLat(origin.lat) * DEG_TO_RAD;
    const lng1 = normalizeLng(origin.lng) * DEG_TO_RAD;
    const angularDist = safeRadius / EARTH_MEAN_RADIUS_METERS;
    const sinLat1 = Math.sin(lat1);
    const cosLat1 = Math.cos(lat1);
    const sinDist = Math.sin(angularDist);
    const cosDist = Math.cos(angularDist);

    const ring: [number, number][] = [];
    for (let i = 0; i < safeSteps; i++) {
        const bearing = (i * 2 * Math.PI) / safeSteps;
        const sinLat2 = clampFinite(
            sinLat1 * cosDist + cosLat1 * sinDist * Math.cos(bearing),
            -1,
            1,
            sinLat1,
        );
        const lat2 = Math.asin(sinLat2);
        const lng2 =
            lng1 +
            Math.atan2(
                Math.sin(bearing) * sinDist * cosLat1,
                cosDist - sinLat1 * sinLat2,
            );
        const degLat = clampLat(lat2 * RAD_TO_DEG);
        const degLng = normalizeLng(lng2 * RAD_TO_DEG);
        ring.push([degLng, degLat]);
    }
    if (ring.length > 0) {
        ring.push([ring[0][0], ring[0][1]]);
    }
    return {
        type: 'Polygon',
        coordinates: [ring],
    };
}

/**
 * Compute the deterministic top-7 semantic cluster color palette ordered by
 * descending marker frequency (breaking ties lexicographically).
 *
 * @param colors Iterable of resolved CSS color strings across active markers.
 * @returns Up to 7 distinct sanitized color strings for buckets `c0..c6`.
 */
export function computeSemanticClusterPalette(
    colors: Iterable<string>,
): string[] {
    const counts = new Map<string, number>();
    for (const raw of colors) {
        const color = resolveMarkerColor(raw, DEFAULT_MARKER_COLOR);
        counts.set(color, (counts.get(color) ?? 0) + 1);
    }
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, MAX_CLUSTER_PALETTE_SLOTS)
        .map(([color]) => color);
}

/**
 * Build the MapLibre `concat` expression for `mv-markers-clusters` `icon-image`
 * encoding `'mv-cluster:g<gen>-<l|d>:<size>:<quantizedSlices>:<point_count>'`
 * directly consumable by {@link SpriteAtlas.handleStyleImageMissing}.
 *
 * @param palette Active top-7 sanitized cluster colors for buckets `c0..c6`.
 * @param paletteGeneration Monotonic palette generation integer.
 * @param darkMode Whether dark center-badge styling should be encoded (`-d` vs `-l`).
 * @returns MapLibre GL `ExpressionSpecification` for symbol `icon-image`.
 */
export function buildClusterIconImageExpression(
    palette: readonly string[],
    paletteGeneration: number,
    darkMode: boolean,
): ExpressionSpecification {
    const genToken = `g${Math.max(0, Math.trunc(paletteGeneration))}-${darkMode ? 'd' : 'l'}`;
    const sizeStepExpr: ExpressionSpecification = [
        'step',
        ['get', 'point_count'],
        '36',
        10,
        '40',
        100,
        '44',
        1000,
        '48',
    ];

    const sliceExprs: Array<string | ExpressionSpecification> = [];
    const activeSlots = Math.min(palette.length, MAX_CLUSTER_PALETTE_SLOTS);
    for (let i = 0; i < activeSlots; i++) {
        sliceExprs.push(buildQuantizedBucketExpr(`c${i}`, palette[i]));
    }
    // Always include overflow bucket c7 ("other")
    sliceExprs.push(buildQuantizedBucketExpr('c7', OTHER_CLUSTER_COLOR));

    // When palette is completely empty, guarantee at least one fallback color token if c7 === 0
    if (activeSlots === 0) {
        sliceExprs.push(`${encodeURIComponent(DEFAULT_MARKER_COLOR)}~1`);
    }

    return [
        'concat',
        `mv-cluster:${genToken}:`,
        sizeStepExpr,
        ':',
        ...sliceExprs,
        ':',
        ['to-string', ['coalesce', ['get', 'point_count'], 0]],
    ];
}

/**
 * Build a single MapLibre `case` sub-expression encoding `<encodedColor>~<quantizedWeight>,`
 * for cluster property `bucketProp` (`c0..c7`), emitting `''` when the bucket count is `0`.
 *
 * @param bucketProp Cluster aggregate property name (`c0`..`c7`).
 * @param color Sanitized CSS color string assigned to this bucket.
 * @returns MapLibre sub-expression emitting a quantized slice token or empty string.
 */
function buildQuantizedBucketExpr(
    bucketProp: string,
    color: string,
): ExpressionSpecification {
    const encodedColor = encodeURIComponent(color);
    return [
        'case',
        ['>', ['coalesce', ['get', bucketProp], 0], 0],
        [
            'concat',
            `${encodedColor}~`,
            [
                'to-string',
                [
                    'max',
                    1,
                    [
                        'round',
                        [
                            '*',
                            [
                                '/',
                                ['coalesce', ['get', bucketProp], 0],
                                [
                                    'max',
                                    1,
                                    ['coalesce', ['get', 'point_count'], 1],
                                ],
                            ],
                            CLUSTER_SLICE_QUANT_STEPS,
                        ],
                    ],
                ],
            ],
            ',',
        ],
        '',
    ];
}

/**
 * Deterministically evaluate the exact `mv-cluster:...` sprite ID that MapLibre's
 * {@link buildClusterIconImageExpression} produces for a given cluster's `c0..c7`
 * properties and `point_count`.
 *
 * @param props Cluster feature properties (`point_count` and optional `c0..c7` counts).
 * @param palette Active top-7 cluster palette colors.
 * @param paletteGeneration Monotonic palette generation integer.
 * @param darkMode Whether dark mode (`-d`) is active.
 * @returns Deterministic `mv-cluster:...` sprite ID compatible with {@link SpriteAtlas}.
 */
export function evaluateClusterSpriteIdFromProps(
    props: Record<string, unknown>,
    palette: readonly string[],
    paletteGeneration: number,
    darkMode: boolean,
): string {
    const rawCount = Number(props.point_count ?? 0);
    const pointCount = Number.isFinite(rawCount)
        ? Math.max(0, Math.trunc(rawCount))
        : 0;
    const denom = Math.max(1, pointCount);
    const sizeTier =
        pointCount >= 1000
            ? '48'
            : pointCount >= 100
              ? '44'
              : pointCount >= 10
                ? '40'
                : '36';
    const genToken = `g${Math.max(0, Math.trunc(paletteGeneration))}-${darkMode ? 'd' : 'l'}`;

    const parts: string[] = [];
    const activeSlots = Math.min(palette.length, MAX_CLUSTER_PALETTE_SLOTS);
    for (let i = 0; i < activeSlots; i++) {
        const val = Number(props[`c${i}`] ?? 0);
        if (Number.isFinite(val) && val > 0) {
            const q = Math.max(
                1,
                Math.round((val / denom) * CLUSTER_SLICE_QUANT_STEPS),
            );
            parts.push(`${encodeURIComponent(palette[i])}~${q},`);
        }
    }
    const c7 = Number(props.c7 ?? 0);
    if (Number.isFinite(c7) && c7 > 0) {
        const q = Math.max(
            1,
            Math.round((c7 / denom) * CLUSTER_SLICE_QUANT_STEPS),
        );
        parts.push(`${encodeURIComponent(OTHER_CLUSTER_COLOR)}~${q},`);
    }
    if (activeSlots === 0) {
        parts.push(`${encodeURIComponent(DEFAULT_MARKER_COLOR)}~1`);
    }
    return `mv-cluster:${genToken}:${sizeTier}:${parts.join('')}:${pointCount}`;
}

/**
 * Query a MapLibre `GeoJSONSource`'s cluster expansion zoom, supporting both
 * MapLibre GL v5 Promise-returning sources and callback-based mocks.
 *
 * @param source Live GeoJSON source instance.
 * @param clusterId Supercluster node identifier.
 * @returns Expansion zoom in MapLibre GL 512 px coordinates, or `null` if unavailable.
 */
async function resolveClusterExpansionZoom(
    source: ClusterGeoJsonSourceLike | null | undefined,
    clusterId: number,
): Promise<number | null> {
    if (!source || typeof source.getClusterExpansionZoom !== 'function') {
        return null;
    }
    return new Promise<number | null>((resolve) => {
        let settled = false;
        const done = (val: number | null) => {
            if (settled) return;
            settled = true;
            resolve(val);
        };
        try {
            const maybePromise = source.getClusterExpansionZoom?.(
                clusterId,
                (err: unknown, zoom?: number) => {
                    if (
                        err ||
                        typeof zoom !== 'number' ||
                        !Number.isFinite(zoom)
                    ) {
                        done(null);
                    } else {
                        done(zoom);
                    }
                },
            );
            if (
                maybePromise &&
                typeof (maybePromise as PromiseLike<unknown>).then ===
                    'function'
            ) {
                (maybePromise as PromiseLike<unknown>).then(
                    (z) =>
                        done(
                            typeof z === 'number' && Number.isFinite(z)
                                ? z
                                : null,
                        ),
                    () => done(null),
                );
            } else if (
                typeof maybePromise === 'number' &&
                Number.isFinite(maybePromise)
            ) {
                done(maybePromise);
            }
        } catch {
            done(null);
        }
    });
}

/**
 * Query a MapLibre `GeoJSONSource`'s cluster leaf features, supporting both
 * MapLibre GL v5 Promise-returning sources and callback-based mocks.
 *
 * @param source Live GeoJSON source instance.
 * @param clusterId Supercluster node identifier.
 * @param limit Maximum number of leaf features to return.
 * @param offset Starting leaf offset (usually `0`).
 * @returns Array of GeoJSON leaf features (empty on failure).
 */
async function resolveClusterLeaves(
    source: ClusterGeoJsonSourceLike | null | undefined,
    clusterId: number,
    limit: number,
    offset: number,
): Promise<GeoJSON.Feature[]> {
    if (!source || typeof source.getClusterLeaves !== 'function') {
        return [];
    }
    return new Promise<GeoJSON.Feature[]>((resolve) => {
        let settled = false;
        const done = (features: GeoJSON.Feature[]) => {
            if (settled) return;
            settled = true;
            resolve(features);
        };
        try {
            const maybePromise = source.getClusterLeaves?.(
                clusterId,
                limit,
                offset,
                (err: unknown, features?: GeoJSON.Feature[]) => {
                    if (err || !Array.isArray(features)) {
                        done([]);
                    } else {
                        done(features);
                    }
                },
            );
            if (
                maybePromise &&
                typeof (maybePromise as PromiseLike<unknown>).then ===
                    'function'
            ) {
                (maybePromise as PromiseLike<unknown>).then(
                    (res) =>
                        done(
                            Array.isArray(res)
                                ? (res as GeoJSON.Feature[])
                                : [],
                        ),
                    () => done([]),
                );
            } else if (Array.isArray(maybePromise)) {
                done(maybePromise as GeoJSON.Feature[]);
            }
        } catch {
            done([]);
        }
    });
}

/**
 * Build the baseline (non-dimmed) `line-opacity` paint expression for `mv-links`.
 *
 * @returns MapLibre expression reading `_mvOpacity` with `0.75` fallback.
 */
function buildLinksNormalOpacityExpr(): ExpressionSpecification {
    return ['coalesce', ['get', '_mvOpacity'], 0.75];
}

/**
 * Build the Technique #5 hover-dimmed `line-opacity` paint expression for `mv-links`.
 * Focused incident edges render at `0.95`; all non-incident edges dim to `0.12`.
 *
 * @returns MapLibre expression branching on `['feature-state', 'focus']`.
 */
function buildLinksDimmedOpacityExpr(): ExpressionSpecification {
    return ['case', ['boolean', ['feature-state', 'focus'], false], 0.95, 0.12];
}

/**
 * Build the baseline (non-dimmed) `icon-opacity` paint expression for `mv-markers-unclustered`.
 *
 * @returns MapLibre expression reading `_mvOpacity` with `1` fallback.
 */
function buildMarkersNormalOpacityExpr(): ExpressionSpecification {
    return ['coalesce', ['get', '_mvOpacity'], 1];
}

/**
 * Build the Technique #5 hover-dimmed `icon-opacity` paint expression for `mv-markers-unclustered`.
 * Focused markers (hovered marker + adjacent neighbors) retain full opacity while unrelated
 * markers dim smoothly to `25%` of their baseline opacity.
 *
 * @returns MapLibre expression branching on `['feature-state', 'focus']`.
 */
function buildMarkersDimmedOpacityExpr(): ExpressionSpecification {
    return [
        'case',
        ['boolean', ['feature-state', 'focus'], false],
        ['coalesce', ['get', '_mvOpacity'], 1],
        ['*', ['coalesce', ['get', '_mvOpacity'], 1], 0.25],
    ];
}

/**
 * Compute MapLibre `icon-anchor` and `icon-offset` for permanent marker label pills,
 * centering floating `'emoji'` / `'simple-circle'` labels at `y = 0`, centering
 * `'emoji-pin'` labels alongside the emoji well (`y = -27` unbadged, `y = -31` badged)
 * without clipping corner badges, and preserving classic teardrop placement (`y = -18`).
 *
 * @param mode Active {@link MarkerLabelMode}.
 * @returns Layout anchor and offset tuple.
 */
function getLabelPlacementLayout(mode: MarkerLabelMode): {
    anchor: 'left' | 'right';
    offset: ExpressionSpecification;
} {
    const sign = mode === 'left' ? -1 : 1;
    const anchor: 'left' | 'right' = mode === 'left' ? 'right' : 'left';
    return {
        anchor,
        offset: [
            'case',
            ['==', ['get', '_mvAnchor'], 'center'],
            [
                'case',
                ['boolean', ['get', '_mvHasBadges'], false],
                ['literal', [sign * 23, 0]],
                ['literal', [sign * 20, 0]],
            ],
            ['==', ['get', '_mvShape'], 'emoji-pin'],
            [
                'case',
                ['boolean', ['get', '_mvHasBadges'], false],
                ['literal', [sign * 24, -31]],
                ['literal', [sign * 20, -27]],
            ],
            [
                'case',
                ['boolean', ['get', '_mvHasBadges'], false],
                ['literal', [sign * 24, -18]],
                ['literal', [sign * 22, -18]],
            ],
        ],
    };
}

/**
 * Build the default visual {@link PinSpriteSpec} for a special pin kind when the
 * caller does not provide an explicit `pin.icon`.
 *
 * @param pin Special pin input.
 * @param atlas Active {@link SpriteAtlas} used to synthesize the pin or dot sprite.
 * @returns Pin specification or shape metadata for rasterization via {@link SpriteAtlas}.
 */
function resolveSpecialPinVisual(
    pin: GpuSpecialPinInput,
    atlas: SpriteAtlas,
): { spriteId: string; anchor: 'bottom' | 'center' } {
    if (pin.icon) {
        const { id } = atlas.getOrCreatePinSprite(pin.icon);
        return { spriteId: id, anchor: resolvePinAnchor(pin.icon.shape) };
    }
    switch (pin.kind) {
        case 'elevation-scrub': {
            const fill = resolveMarkerColor(
                pin.color,
                DEFAULT_ELEVATION_SCRUB_COLOR,
            );
            const size = Math.round(clampFinite(pin.radiusPx, 10, 48, 18));
            const { id } = atlas.getOrCreateShapeSprite({
                shape: 'circle',
                fill,
                stroke: '#ffffff',
                size,
            });
            return { spriteId: id, anchor: 'center' };
        }
        case 'routing-origin': {
            const markerColor = resolveMarkerColor(pin.color, '#16a34a');
            const { id } = atlas.getOrCreatePinSprite({
                shape: 'circle',
                markerColor,
                iconColor: '#ffffff',
                icon: 'lucide:flag',
            });
            return { spriteId: id, anchor: 'bottom' };
        }
        case 'search': {
            const markerColor = resolveMarkerColor(pin.color, '#f59e0b');
            const { id } = atlas.getOrCreatePinSprite({
                shape: 'circle',
                markerColor,
                iconColor: '#ffffff',
                icon: 'lucide:search',
            });
            return { spriteId: id, anchor: 'bottom' };
        }
        case 'custom':
        default: {
            const markerColor = resolveMarkerColor(
                pin.color,
                DEFAULT_MARKER_COLOR,
            );
            const { id } = atlas.getOrCreatePinSprite({
                shape: 'circle',
                markerColor,
                iconColor: '#ffffff',
                icon: 'lucide:map-pin',
            });
            return { spriteId: id, anchor: 'bottom' };
        }
    }
}

/**
 * Pure-WebGL GPU overlay manager orchestrating Map View's markers, Web Worker Supercluster,
 * semantic donut cluster rings, inter-note link edges with `O(deg(v))` hover dimming,
 * document-order and calculated routes, live GPS ring, special pins, and PinDrop overlay.
 *
 * @remarks
 * Owns 7 MapLibre GeoJSON sources (`mv-links`, `mv-order-routes`, `mv-calculated-routes`,
 * `mv-gps`, `mv-markers`, `mv-special-pins`, `mv-pindrop`) and 13 layers mounted in strict
 * bottom-to-top cartographic z-order. Coordinates sprite pinning (`setActiveSprites`) and
 * stale cluster donut pruning (`pruneStaleClusterSprites`) with the hosting {@link SpriteAtlas}
 * so the 512-entry LRU stays bounded across long sessions and theme/palette transitions.
 */
export class MarkerClusterGpuLayer {
    private readonly engine: MapEngine;
    private readonly spriteAtlas: SpriteAtlas;
    private readonly spriteOwnerKey: string;
    private readonly coLocationEpsDeg: number;
    private readonly maxPickerLeaves: number;

    private clusterEnabled: boolean;
    private clusterRadius: number;
    private markerLabelsMode: MarkerLabelMode;
    private darkMode: boolean;

    private clusterPalette: string[] = [];
    private paletteGeneration = 0;

    private readonly markersById = new Map<string, StoredMarkerRecord>();
    private readonly edgesById = new Map<string, StoredLinkEdge>();
    private readonly markerToEdges = new Map<string, Set<string>>();
    private readonly markerToNeighbors = new Map<string, Set<string>>();
    private readonly specialPinsById = new Map<string, GpuSpecialPinInput>();
    private readonly activeSpecialPinSpriteIds = new Set<string>();
    private activePinDropSpriteId: string | null = null;

    private hoveredMarkerId: string | null = null;
    private linkDimActive = false;
    private readonly focusedMarkerIds = new Set<string>();
    private readonly focusedEdgeIds = new Set<string>();

    private disposed = false;

    /**
     * Construct and register all GPU sources and layers onto `engine`.
     *
     * @param engine Active {@link MapEngine} host.
     * @param options Optional clustering, label, theme, and co-location settings.
     */
    constructor(engine: MapEngine, options: MarkerClusterGpuLayerOptions = {}) {
        this.engine = engine;
        this.spriteAtlas = engine.getSpriteAtlas();
        this.spriteOwnerKey = `mv-marker-cluster:${engine.id}`;
        this.clusterEnabled = options.clusterEnabled ?? true;
        this.clusterRadius = Math.round(
            clampFinite(
                options.clusterRadius,
                1,
                256,
                DEFAULT_CLUSTER_RADIUS_PX,
            ),
        );
        this.markerLabelsMode = options.markerLabels ?? 'off';
        this.darkMode = Boolean(options.darkMode);
        this.coLocationEpsDeg = clampFinite(
            options.coLocationEpsDeg,
            1e-9,
            1e-2,
            DEFAULT_CO_LOCATION_EPS_DEG,
        );
        this.maxPickerLeaves = Math.round(
            clampFinite(
                options.maxPickerLeaves,
                1,
                5000,
                DEFAULT_MAX_PICKER_LEAVES,
            ),
        );

        this.registerSourcesAndLayers();
    }

    // ========================================================================
    // Markers & Incremental Diffs (Technique #4)
    // ========================================================================

    /**
     * Replace the entire marker set, recomputing the top-7 semantic cluster color palette,
     * pre-synthesizing unique pin and label sprites via {@link SpriteAtlas}, and syncing
     * `mv-markers` in a single batch.
     *
     * @param markers Complete array of markers to display.
     */
    public syncMarkers(markers: GpuMarkerInput[]): void {
        if (this.disposed) return;

        const prevHovered = this.hoveredMarkerId;
        if (prevHovered !== null) {
            this.clearHoverFocusState();
        }

        this.markersById.clear();
        const validInputs: {
            input: GpuMarkerInput;
            location: GeoLatLng;
            resolvedColor: string;
        }[] = [];

        for (const marker of markers) {
            if (!marker || !marker.id || !GeoLatLng.isFinite(marker.location)) {
                continue;
            }
            const location = GeoLatLng.from(marker.location);
            const resolvedColor = resolveDefaultPinClusterColor(marker.icon);
            validInputs.push({ input: marker, location, resolvedColor });
        }

        const nextPalette = computeSemanticClusterPalette(
            validInputs.map((item) => item.resolvedColor),
        );
        const paletteChanged = !this.palettesEqual(
            this.clusterPalette,
            nextPalette,
        );
        if (paletteChanged) {
            this.clusterPalette = nextPalette;
            this.paletteGeneration += 1;
            this.updateClusterLayerExpression();
        }

        const seenPinIds = new Set<string>();
        const seenLabelTexts = new Map<string, string>();
        const features: GeoJSON.Feature[] = [];

        for (const item of validInputs) {
            const record = this.prepareMarkerRecord(
                item.input,
                item.location,
                item.resolvedColor,
                seenPinIds,
                seenLabelTexts,
            );
            this.markersById.set(record.input.id, record);
            features.push(this.buildMarkerFeature(record));
        }

        this.engine.setGeoJsonData(GPU_SOURCE_IDS.MARKERS, {
            type: 'FeatureCollection',
            features,
        });
        this.syncPinnedSprites();

        if (prevHovered !== null && this.markersById.has(prevHovered)) {
            this.setHoveredMarker(prevHovered);
        } else if (this.linkDimActive) {
            this.setLinkDimActive(false);
        }
    }

    /**
     * Technique #4 — Insert or update a single marker via `MapEngine.updateGeoJsonData`
     * without re-serializing the full marker collection whenever the semantic cluster
     * color palette remains unchanged.
     *
     * @remarks
     * When clustering is enabled, checks whether `resolvedColor` requires a palette
     * rebuild (either the top-7 palette has `< 7` slots and doesn't yet include the color,
     * or the color is an overflow color whose marker count now strictly exceeds the
     * weakest slot in the top-7 palette). If so, increments `paletteGeneration`, prunes
     * stale cluster sprites, updates the `mv-markers-clusters` `icon-image` expression,
     * and pushes a full `FeatureCollection`. Otherwise, dispatches a minimal
     * `GeoJSONSourceDiff` (`add` for new IDs; `update` with `newGeometry`,
     * `addOrUpdateProperties`, and `removeProperties: ['_mvLabelSpriteId']` when a
     * label disappears) and refreshes pinned sprites in {@link SpriteAtlas}.
     *
     * @param marker Marker to insert or update.
     */
    public upsertMarker(marker: GpuMarkerInput): void {
        if (this.disposed || !marker || !marker.id) return;
        if (!GeoLatLng.isFinite(marker.location)) return;

        const prevRecord = this.markersById.get(marker.id);
        const location = GeoLatLng.from(marker.location);
        const resolvedColor = resolveDefaultPinClusterColor(marker.icon);
        const record = this.prepareMarkerRecord(
            marker,
            location,
            resolvedColor,
        );
        this.markersById.set(marker.id, record);

        if (
            this.clusterEnabled &&
            this.shouldRebuildPaletteOnUpsert(resolvedColor)
        ) {
            this.rebuildMarkersWithNewPalette();
            return;
        }

        const feature = this.buildMarkerFeature(record);
        if (!prevRecord) {
            this.engine.updateGeoJsonData(GPU_SOURCE_IDS.MARKERS, {
                add: [feature],
            });
            this.syncPinnedSprites();
            return;
        }

        const props = (feature.properties ?? {}) as Record<string, unknown>;
        const addOrUpdateProperties: Array<{ key: string; value: unknown }> =
            Object.entries(props).map(([key, value]) => ({ key, value }));
        const removeProperties: string[] = [];
        if (prevRecord.labelSpriteId && !record.labelSpriteId) {
            removeProperties.push('_mvLabelSpriteId');
        }

        const diff: GeoJSONSourceDiff = {
            update: [
                {
                    id: marker.id,
                    newGeometry: feature.geometry,
                    addOrUpdateProperties,
                    ...(removeProperties.length > 0
                        ? { removeProperties }
                        : {}),
                },
            ],
        };
        this.engine.updateGeoJsonData(GPU_SOURCE_IDS.MARKERS, diff);
        this.syncPinnedSprites();
    }

    /**
     * Technique #4 — Remove a single marker via `MapEngine.updateGeoJsonData({ remove: [id] })`
     * without re-serializing the remaining markers unless removing it vacates a top-7 palette
     * color while at least one overflow (`c7`) color is present to promote.
     *
     * @remarks
     * Cleans up active hover or neighbor `focus` `feature-state` for `id` before
     * deleting it from `markersById`, then updates `SpriteAtlas` active-sprite pinning
     * so orphaned pin/label sprites become eligible for LRU eviction.
     *
     * @param id Unique marker identifier to remove.
     * @returns `true` if the marker existed and was removed; `false` otherwise.
     */
    public removeMarker(id: string): boolean {
        if (this.disposed) return false;
        const existing = this.markersById.get(id);
        if (!existing) return false;

        if (this.hoveredMarkerId === id) {
            this.setHoveredMarker(null);
        } else if (this.focusedMarkerIds.has(id)) {
            this.engine.removeFeatureState(GPU_SOURCE_IDS.MARKERS, id, 'focus');
            this.focusedMarkerIds.delete(id);
        }

        this.markersById.delete(id);

        if (
            this.clusterEnabled &&
            this.shouldRebuildPaletteOnRemove(existing.resolvedColor)
        ) {
            this.rebuildMarkersWithNewPalette();
            return true;
        }

        this.engine.updateGeoJsonData(GPU_SOURCE_IDS.MARKERS, {
            remove: [id],
        });
        this.syncPinnedSprites();
        return true;
    }

    /**
     * Look up a currently tracked {@link GpuMarkerInput} by its unique identifier.
     *
     * @param id Marker identifier.
     * @returns Matching {@link GpuMarkerInput}, or `undefined` if not present.
     */
    public getMarkerById(id: string): GpuMarkerInput | undefined {
        return this.markersById.get(id)?.input;
    }

    /**
     * Return the number of markers currently tracked on `mv-markers`.
     *
     * @returns Active marker count.
     */
    public getMarkerCount(): number {
        return this.markersById.size;
    }

    /**
     * Return the active top-7 semantic cluster color palette (`c0..c6`).
     *
     * @returns Read-only snapshot of active palette color strings.
     */
    public getClusterPalette(): readonly string[] {
        return this.clusterPalette.slice();
    }

    /**
     * Return the monotonic semantic cluster palette generation counter.
     *
     * @returns Current palette generation integer.
     */
    public getPaletteGeneration(): number {
        return this.paletteGeneration;
    }

    // ========================================================================
    // Links & Technique #5 O(deg(v)) Hover Dimming
    // ========================================================================

    /**
     * Replace all inter-note link edges on `mv-links` and rebuild the $O(\deg(v))$
     * adjacency index (`markerToEdges` & `markerToNeighbors`).
     *
     * @param edges Array of inter-note link edges.
     */
    public setLinks(edges: GpuLinkEdgeInput[]): void {
        if (this.disposed) return;

        const prevHovered = this.hoveredMarkerId;
        if (prevHovered !== null || this.linkDimActive) {
            this.clearHoverFocusState();
            this.setLinkDimActive(false);
        }

        this.edgesById.clear();
        this.markerToEdges.clear();
        this.markerToNeighbors.clear();

        const features: GeoJSON.Feature[] = [];
        for (const edge of edges) {
            if (
                !edge ||
                !edge.id ||
                !GeoLatLng.isFinite(edge.from) ||
                !GeoLatLng.isFinite(edge.to)
            ) {
                continue;
            }
            const from = GeoLatLng.from(edge.from);
            const to = GeoLatLng.from(edge.to);
            const stored: StoredLinkEdge = {
                id: edge.id,
                fromId: edge.fromId,
                toId: edge.toId,
                from,
                to,
                color: resolveMarkerColor(edge.color, DEFAULT_LINK_COLOR),
                width: clampFinite(edge.width, 0.5, 24, 2),
                opacity: clampFinite(edge.opacity, 0, 1, 0.75),
                dashed: Boolean(edge.dashed),
                label: edge.label ?? '',
            };
            this.edgesById.set(stored.id, stored);
            this.indexEdgeAdjacency(stored);

            features.push({
                type: 'Feature',
                id: stored.id,
                geometry: {
                    type: 'LineString',
                    coordinates: [from.toLngLat(), to.toLngLat()],
                },
                properties: {
                    _mvEdgeId: stored.id,
                    _mvFromId: stored.fromId,
                    _mvToId: stored.toId,
                    _mvColor: stored.color,
                    _mvWidth: stored.width,
                    _mvOpacity: stored.opacity,
                    _mvDashed: stored.dashed,
                    _mvLabel: stored.label,
                },
            });
        }

        this.engine.setGeoJsonData(GPU_SOURCE_IDS.LINKS, {
            type: 'FeatureCollection',
            features,
        });

        if (prevHovered !== null && this.markersById.has(prevHovered)) {
            this.setHoveredMarker(prevHovered);
        }
    }

    /**
     * Technique #5 — Apply or clear `O(deg(v))` GPU `feature-state` link-hover dimming.
     *
     * @remarks
     * Uses the precomputed `markerToEdges` and `markerToNeighbors` adjacency indexes:
     * - First clears `{ focus }` strictly from previously tracked `focusedMarkerIds`
     *   and `focusedEdgeIds` in `O(deg(v_prev))` time.
     * - If `markerId` is `null`, unknown, or has no incident link edges, disables
     *   dimming paint expressions immediately so unrelated maps incur zero dimming.
     * - Otherwise sets `{ focus: true }` strictly on `markerId`, its direct neighbors,
     *   and its incident edges, switching `mv-links` `line-opacity` to `0.95` (focused)
     *   vs. `0.12` (dimmed) and `mv-markers-unclustered` `icon-opacity` to `100%`
     *   (focused) vs. `25%` of baseline (dimmed) with zero GeoJSON rebuilds.
     *
     * @param markerId Hovered marker ID, or `null` to clear hover dimming.
     */
    public setHoveredMarker(markerId: string | null): void {
        if (this.disposed) return;
        const normalized = markerId && markerId.length > 0 ? markerId : null;
        if (normalized === this.hoveredMarkerId) {
            return;
        }

        this.clearHoverFocusState();

        if (normalized === null || !this.markersById.has(normalized)) {
            this.hoveredMarkerId = null;
            this.setLinkDimActive(false);
            return;
        }

        this.hoveredMarkerId = normalized;
        const incidentEdges = this.markerToEdges.get(normalized);
        if (!incidentEdges || incidentEdges.size === 0) {
            this.setLinkDimActive(false);
            return;
        }

        // Focus strictly the hovered marker, its neighbors, and incident edges — O(deg(v))
        this.focusedMarkerIds.add(normalized);
        this.engine.setFeatureState(GPU_SOURCE_IDS.MARKERS, normalized, {
            focus: true,
        });

        const neighbors = this.markerToNeighbors.get(normalized);
        if (neighbors) {
            for (const neighborId of neighbors) {
                this.focusedMarkerIds.add(neighborId);
                this.engine.setFeatureState(
                    GPU_SOURCE_IDS.MARKERS,
                    neighborId,
                    {
                        focus: true,
                    },
                );
            }
        }

        for (const edgeId of incidentEdges) {
            this.focusedEdgeIds.add(edgeId);
            this.engine.setFeatureState(GPU_SOURCE_IDS.LINKS, edgeId, {
                focus: true,
            });
        }

        this.setLinkDimActive(true);
    }

    /**
     * Return the currently hovered marker ID, or `null` if none is hovered.
     *
     * @returns Hovered marker ID or `null`.
     */
    public getHoveredMarkerId(): string | null {
        return this.hoveredMarkerId;
    }

    /**
     * Return whether GPU link-hover dimming is currently active.
     *
     * @returns `true` while link-hover dimming paint expressions are active.
     */
    public isLinkDimActive(): boolean {
        return this.linkDimActive;
    }

    // ========================================================================
    // Document-Order Routes & Calculated Routes
    // ========================================================================

    /**
     * Update the dashed document-order connector routes on `mv-order-routes`.
     *
     * @param routes Ordered connector polylines linking pins in document sequence.
     */
    public setOrderRoutes(routes: GpuRouteInput[]): void {
        if (this.disposed) return;
        this.engine.setGeoJsonData(
            GPU_SOURCE_IDS.ORDER_ROUTES,
            this.buildRoutesFeatureCollection(
                routes,
                DEFAULT_ORDER_ROUTE_COLOR,
                2.5,
                0.85,
            ),
        );
    }

    /**
     * Update calculated GraphHopper / routing polylines on `mv-calculated-routes`.
     *
     * @param routes Calculated routing polylines.
     */
    public setCalculatedRoutes(routes: GpuRouteInput[]): void {
        if (this.disposed) return;
        this.engine.setGeoJsonData(
            GPU_SOURCE_IDS.CALCULATED_ROUTES,
            this.buildRoutesFeatureCollection(
                routes,
                DEFAULT_CALCULATED_ROUTE_COLOR,
                4,
                0.9,
            ),
        );
    }

    // ========================================================================
    // Live GPS Geodesic Ring & Dot
    // ========================================================================

    /**
     * Update (or clear with `null`) the live GPS dot and pure-WGS84 geodesic accuracy ring
     * rendered on `mv-gps`.
     *
     * @param state Active GPS state, or `null` to hide the GPS overlay.
     */
    public setGpsState(state: GpuGpsState | null): void {
        if (this.disposed) return;
        if (!state || !GeoLatLng.isFinite(state.location)) {
            this.engine.setGeoJsonData(
                GPU_SOURCE_IDS.GPS,
                EMPTY_FEATURE_COLLECTION,
            );
            return;
        }

        const coord = GeoLatLng.from(state.location);
        const color = resolveMarkerColor(state.color, DEFAULT_GPS_COLOR);
        const features: GeoJSON.Feature[] = [];

        if (
            typeof state.accuracyMeters === 'number' &&
            Number.isFinite(state.accuracyMeters) &&
            state.accuracyMeters > 0
        ) {
            features.push({
                type: 'Feature',
                id: 'mv-gps-accuracy',
                geometry: buildGeodesicCirclePolygon(
                    coord,
                    state.accuracyMeters,
                ),
                properties: {
                    _mvGpsPart: 'accuracy',
                    _mvColor: color,
                    _mvAccuracyMeters: state.accuracyMeters,
                },
            });
        }

        features.push({
            type: 'Feature',
            id: 'mv-gps-dot',
            geometry: {
                type: 'Point',
                coordinates: coord.toLngLat(),
            },
            properties: {
                _mvGpsPart: 'dot',
                _mvColor: color,
                ...(typeof state.headingDegrees === 'number' &&
                Number.isFinite(state.headingDegrees)
                    ? { _mvHeading: state.headingDegrees }
                    : {}),
            },
        });

        this.engine.setGeoJsonData(GPU_SOURCE_IDS.GPS, {
            type: 'FeatureCollection',
            features,
        });
    }

    // ========================================================================
    // Special Pins (Search, Routing Origin, Elevation Scrub Dot) & PinDrop
    // ========================================================================

    /**
     * Replace all transient special pins on `mv-special-pins`.
     *
     * @param pins Array of special pins to render.
     */
    public setSpecialPins(pins: GpuSpecialPinInput[]): void {
        if (this.disposed) return;
        this.specialPinsById.clear();
        for (const pin of pins) {
            if (!pin || !pin.id || !GeoLatLng.isFinite(pin.location)) continue;
            this.specialPinsById.set(pin.id, pin);
        }
        this.syncSpecialPinsSource();
    }

    /**
     * Insert or update a single special pin on `mv-special-pins`.
     *
     * @param pin Special pin specification.
     */
    public setSpecialPin(pin: GpuSpecialPinInput): void {
        if (this.disposed || !pin || !pin.id) return;
        if (!GeoLatLng.isFinite(pin.location)) return;
        this.specialPinsById.set(pin.id, pin);
        this.syncSpecialPinsSource();
    }

    /**
     * Remove a special pin by ID from `mv-special-pins`.
     *
     * @param id Special pin identifier.
     * @returns `true` if a pin with `id` was removed; `false` otherwise.
     */
    public removeSpecialPin(id: string): boolean {
        if (this.disposed) return false;
        const removed = this.specialPinsById.delete(id);
        if (removed) {
            this.syncSpecialPinsSource();
        }
        return removed;
    }

    /**
     * Clear all transient special pins from `mv-special-pins`.
     */
    public clearSpecialPins(): void {
        if (this.disposed) return;
        if (this.specialPinsById.size === 0) return;
        this.specialPinsById.clear();
        this.syncSpecialPinsSource();
    }

    /**
     * Place or clear (`null`) the search-result pin on `mv-special-pins`.
     *
     * @param location Target search coordinate, or `null` to clear.
     * @param title Optional display title for the search pin.
     */
    public setSearchPin(location: LatLngInput | null, title?: string): void {
        if (this.disposed) return;
        if (!location || !GeoLatLng.isFinite(location)) {
            this.removeSpecialPin(SEARCH_RESULT_PIN_ID);
            return;
        }
        this.setSpecialPin({
            id: SEARCH_RESULT_PIN_ID,
            kind: 'search',
            location,
            title,
        });
    }

    /**
     * Place or clear (`null`) the routing-origin pin on `mv-special-pins`.
     *
     * @param location Routing origin coordinate, or `null` to clear.
     * @param title Optional display title for the routing origin pin.
     */
    public setRoutingOriginPin(
        location: LatLngInput | null,
        title?: string,
    ): void {
        if (this.disposed) return;
        if (!location || !GeoLatLng.isFinite(location)) {
            this.removeSpecialPin(ROUTING_ORIGIN_PIN_ID);
            return;
        }
        this.setSpecialPin({
            id: ROUTING_ORIGIN_PIN_ID,
            kind: 'routing-origin',
            location,
            title,
        });
    }

    /**
     * Place, move, or clear (`null`) the live `ElevationProfile` scrub highlight dot
     * on `mv-special-pins`.
     *
     * @remarks
     * Upserts the reserved {@link ELEVATION_SCRUB_PIN_ID} (`'elevation-scrub'`) special
     * pin, which {@link resolveSpecialPinVisual} rasterizes as a center-anchored circular
     * dot sprite (`#f97316` fill with white halo) and pins in `SpriteAtlas` via
     * `syncPinnedSprites()`. Passing `null` or a non-finite coordinate immediately removes
     * the feature from `mv-special-pins` and unpins its sprite (called on chart pointer
     * leave and when `MarkerPopup` closes).
     *
     * @param coord Active scrubbed track coordinate, or `null` to hide the dot.
     */
    public setElevationScrubCoord(coord: LatLngInput | null): void {
        if (this.disposed) return;
        if (!coord || !GeoLatLng.isFinite(coord)) {
            this.removeSpecialPin(ELEVATION_SCRUB_PIN_ID);
            return;
        }
        this.setSpecialPin({
            id: ELEVATION_SCRUB_PIN_ID,
            kind: 'elevation-scrub',
            location: coord,
            title: 'Elevation point',
        });
    }

    /**
     * Update or clear (`null`) the `PinDropController` geodesic accuracy ring and
     * draggable pin on `mv-pindrop`.
     *
     * @param state Active PinDrop state, or `null` to hide the overlay.
     */
    public setPinDropState(state: GpuPinDropState | null): void {
        if (this.disposed) return;
        if (!state || !GeoLatLng.isFinite(state.location)) {
            this.activePinDropSpriteId = null;
            this.syncPinnedSprites();
            this.engine.setGeoJsonData(
                GPU_SOURCE_IDS.PINDROP,
                EMPTY_FEATURE_COLLECTION,
            );
            return;
        }

        const coord = GeoLatLng.from(state.location);
        const color = resolveMarkerColor(state.color, DEFAULT_PINDROP_COLOR);
        const pinSpec: PinSpriteSpec = state.icon ?? {
            shape: 'circle',
            markerColor: color,
            iconColor: '#ffffff',
            icon: 'lucide:map-pin',
        };
        const { id: spriteId } = this.spriteAtlas.getOrCreatePinSprite(pinSpec);
        this.activePinDropSpriteId = spriteId;
        this.syncPinnedSprites();
        const anchor = resolvePinAnchor(pinSpec.shape);

        const features: GeoJSON.Feature[] = [];
        if (
            typeof state.accuracyMeters === 'number' &&
            Number.isFinite(state.accuracyMeters) &&
            state.accuracyMeters > 0
        ) {
            features.push({
                type: 'Feature',
                id: 'mv-pindrop-ring',
                geometry: buildGeodesicCirclePolygon(
                    coord,
                    state.accuracyMeters,
                ),
                properties: {
                    _mvPinDropPart: 'ring',
                    _mvColor: color,
                    _mvAccuracyMeters: state.accuracyMeters,
                },
            });
        }

        features.push({
            type: 'Feature',
            id: 'mv-pindrop-pin',
            geometry: {
                type: 'Point',
                coordinates: coord.toLngLat(),
            },
            properties: {
                _mvPinDropPart: 'pin',
                _mvSpriteId: spriteId,
                _mvAnchor: anchor,
                _mvColor: color,
                _mvLabel: state.label ?? '',
            },
        });

        this.engine.setGeoJsonData(GPU_SOURCE_IDS.PINDROP, {
            type: 'FeatureCollection',
            features,
        });
    }

    // ========================================================================
    // Stacked / Co-Located Cluster Detection & Hover Preview
    // ========================================================================

    /**
     * Inspect a clicked Web Worker Supercluster node to decide whether to zoom in
     * (`kind: 'zoom'`) or open the stacked-marker picker (`kind: 'picker'`).
     *
     * @remarks
     * Queries `getClusterExpansionZoom` and `getClusterLeaves` in parallel via
     * dual-mode adapters that handle both MapLibre GL v5 Promise-returning sources
     * and legacy callback-based (or synchronous) test mocks without double-settling.
     *
     * Returns `kind: 'picker'` (with synchronous PNG `iconDataUrl`s from
     * {@link SpriteAtlas.renderPinToDataUrl}) whenever any of the following holds:
     * - All resolved leaves have `maxLat - minLat < coLocationEpsDeg` AND
     *   `maxLng - minLng < coLocationEpsDeg` (default `1e-5` deg ≈ 1.1 m at equator), OR
     * - MapLibre's `getClusterExpansionZoom(clusterId)` exceeds
     *   `canonicalZoomToMapLibre(maxCanonicalZoom)`, OR
     * - `currentCanonicalZoom >= maxCanonicalZoom`.
     *
     * Otherwise returns `kind: 'zoom'` advancing at least `+1` canonical zoom level
     * (`+2` fallback if expansion zoom is unavailable), clamped to `maxCanonicalZoom`.
     *
     * @param clusterId Supercluster cluster ID from the clicked feature.
     * @param clusterCoord Geographic coordinate of the clicked cluster.
     * @param currentCanonicalZoom Current map canonical 256 px zoom level.
     * @param maxCanonicalZoom Maximum supported canonical 256 px zoom level (default `22`).
     * @returns Discriminated {@link GpuClusterInspectResult}.
     */
    public async inspectCluster(
        clusterId: number,
        clusterCoord: LatLngInput,
        currentCanonicalZoom: number,
        maxCanonicalZoom: number = DEFAULT_MAX_CANONICAL_ZOOM,
    ): Promise<GpuClusterInspectResult> {
        const coord = GeoLatLng.from(clusterCoord);
        const source = this.getLiveMarkerSource();

        const [expansionGlZoom, leaves] = await Promise.all([
            resolveClusterExpansionZoom(source, clusterId),
            resolveClusterLeaves(source, clusterId, this.maxPickerLeaves, 0),
        ]);

        const resolvedLeaves = leaves.map((leaf) =>
            this.resolveLeafRecord(leaf),
        );
        const allLeavesWithinCoLocationEps =
            this.areLeavesCoLocated(resolvedLeaves);
        const maxGlZoom = canonicalZoomToMapLibre(maxCanonicalZoom);

        const shouldOpenPicker =
            allLeavesWithinCoLocationEps ||
            (expansionGlZoom !== null && expansionGlZoom > maxGlZoom) ||
            currentCanonicalZoom >= maxCanonicalZoom;

        if (shouldOpenPicker) {
            const items: GpuClusterPickerItem[] = resolvedLeaves.map((leaf) => {
                const iconDataUrl = this.spriteAtlas.renderPinToDataUrl(
                    leaf.marker.icon,
                );
                return {
                    id: leaf.marker.id,
                    title: leaf.marker.title,
                    ...(leaf.marker.subtitle !== undefined
                        ? { subtitle: leaf.marker.subtitle }
                        : {}),
                    ...(leaf.marker.tags !== undefined
                        ? { tags: leaf.marker.tags }
                        : {}),
                    color: leaf.color,
                    iconDataUrl,
                    location: leaf.location.clone(),
                    marker: leaf.marker,
                };
            });
            return {
                kind: 'picker',
                items,
                coord,
                leafCount: leaves.length,
                clusterId,
            };
        }

        const targetCanonicalZoom =
            expansionGlZoom !== null
                ? Math.min(
                      maxCanonicalZoom,
                      Math.max(
                          currentCanonicalZoom + 1,
                          mapLibreZoomToCanonical(expansionGlZoom),
                      ),
                  )
                : Math.min(maxCanonicalZoom, currentCanonicalZoom + 2);

        const previewTitles = resolvedLeaves
            .slice(0, 3)
            .map((leaf) => leaf.marker.title)
            .filter((t) => t.length > 0);

        return {
            kind: 'zoom',
            targetCanonicalZoom,
            targetCoord: coord,
            leafCount: leaves.length,
            previewTitles,
            clusterId,
        };
    }

    /**
     * Fetch a fast non-blocking hover preview for a cluster node (first 3 pin titles
     * and corresponding sanitized color swatches).
     *
     * @param clusterId Supercluster cluster ID from the hovered feature.
     * @param pointCount Optional known total `point_count` from the hovered cluster feature
     *                   (allows fetching only 3 leaves instead of scanning up to `maxPickerLeaves`).
     * @returns Cluster count, up to 3 titles, and matching CSS colors.
     */
    public async getClusterHoverPreview(
        clusterId: number,
        pointCount?: number,
    ): Promise<GpuClusterHoverPreview> {
        const source = this.getLiveMarkerSource();
        const hasKnownCount =
            typeof pointCount === 'number' &&
            Number.isFinite(pointCount) &&
            pointCount >= 0;
        const limit = hasKnownCount ? 3 : this.maxPickerLeaves;
        const leaves = await resolveClusterLeaves(source, clusterId, limit, 0);
        const topLeaves = leaves
            .slice(0, 3)
            .map((leaf) => this.resolveLeafRecord(leaf));

        return {
            count: hasKnownCount ? Math.trunc(pointCount) : leaves.length,
            titles: topLeaves.map((l) => l.marker.title),
            colors: topLeaves.map((l) => l.color),
        };
    }

    // ========================================================================
    // Runtime Configuration Toggles & Hit Testing
    // ========================================================================

    /**
     * Enable or disable Web Worker Supercluster grouping (and optionally update cluster radius).
     * Recreates the `mv-markers` source with updated Supercluster options while preserving
     * exact layer z-order beneath `mv-special-pins` and active `feature-state` focus.
     *
     * @param enabled Whether marker clustering is active.
     * @param radiusPx Optional updated Supercluster radius in CSS pixels.
     */
    public setClusteringEnabled(enabled: boolean, radiusPx?: number): void {
        if (this.disposed) return;
        const nextEnabled = Boolean(enabled);
        const nextRadius =
            radiusPx !== undefined
                ? Math.round(clampFinite(radiusPx, 1, 256, this.clusterRadius))
                : this.clusterRadius;

        if (
            nextEnabled === this.clusterEnabled &&
            nextRadius === this.clusterRadius
        ) {
            return;
        }

        const prevHovered = this.hoveredMarkerId;
        if (prevHovered !== null) {
            this.clearHoverFocusState();
        }

        this.clusterEnabled = nextEnabled;
        this.clusterRadius = nextRadius;
        if (nextEnabled) {
            this.paletteGeneration += 1;
        }
        this.pruneStaleClusterSprites();

        // Recreate mv-markers source & its 3 layers in exact z-order so MapLibre rebuilds Supercluster
        this.engine.removeOverlayLayer(GPU_LAYER_IDS.MARKERS_CLUSTERS);
        this.engine.removeOverlayLayer(GPU_LAYER_IDS.MARKERS_LABELS);
        this.engine.removeOverlayLayer(GPU_LAYER_IDS.MARKERS_UNCLUSTERED);
        this.engine.removeOverlaySource(GPU_SOURCE_IDS.MARKERS);

        const fc = this.buildAllMarkerFeatureCollection();
        this.engine.setOverlaySource(
            GPU_SOURCE_IDS.MARKERS,
            this.buildMarkersSourceSpec(fc),
        );
        this.registerMarkerLayers(GPU_LAYER_IDS.SPECIAL_PINS);

        if (prevHovered !== null && this.markersById.has(prevHovered)) {
            this.setHoveredMarker(prevHovered);
        }
    }

    /**
     * Return whether Web Worker Supercluster grouping is currently enabled.
     *
     * @returns `true` if clustering is enabled.
     */
    public isClusteringEnabled(): boolean {
        return this.clusterEnabled;
    }

    /**
     * Return the active Supercluster radius in CSS pixels.
     *
     * @returns Cluster radius in pixels.
     */
    public getClusterRadius(): number {
        return this.clusterRadius;
    }

    /**
     * Switch permanent marker label pills between `'off'`, `'left'`, and `'right'`.
     * Switching between `'left'` and `'right'` updates layout properties in place with
     * zero GeoJSON rebuild; transitioning to/from `'off'` updates `_mvLabelSpriteId`.
     *
     * @param mode Target label placement mode.
     */
    public setMarkerLabelsMode(mode: MarkerLabelMode): void {
        if (this.disposed) return;
        if (mode === this.markerLabelsMode) return;

        const wasOff = this.markerLabelsMode === 'off';
        const willBeOff = mode === 'off';
        this.markerLabelsMode = mode;

        if (willBeOff) {
            this.engine.setLayerVisibility(GPU_LAYER_IDS.MARKERS_LABELS, false);
        } else {
            const { anchor, offset } = getLabelPlacementLayout(mode);
            this.engine.setLayoutProperty(
                GPU_LAYER_IDS.MARKERS_LABELS,
                'icon-anchor',
                anchor,
            );
            this.engine.setLayoutProperty(
                GPU_LAYER_IDS.MARKERS_LABELS,
                'icon-offset',
                offset,
            );
            this.engine.setLayerVisibility(GPU_LAYER_IDS.MARKERS_LABELS, true);
        }

        if (wasOff !== willBeOff && this.markersById.size > 0) {
            this.refreshMarkerLabelSprites();
        }
    }

    /**
     * Return the active permanent marker label mode.
     *
     * @returns Current {@link MarkerLabelMode}.
     */
    public getMarkerLabelsMode(): MarkerLabelMode {
        return this.markerLabelsMode;
    }

    /**
     * Toggle light vs. dark theme for semantic donut cluster center badges and
     * offline Canvas2D marker label pills.
     *
     * @remarks
     * Updates the `mv-markers-clusters` `icon-image` expression (`-d` vs `-l` token),
     * calls `SpriteAtlas.pruneStaleClusterSprites()` to evict the opposite theme's
     * cluster donuts immediately, and re-rasterizes + re-pins active marker label
     * pills when `markerLabelsMode !== 'off'`.
     *
     * @param isDark `true` for dark theme, `false` for light theme.
     */
    public setDarkMode(isDark: boolean): void {
        if (this.disposed) return;
        const nextDark = Boolean(isDark);
        if (nextDark === this.darkMode) return;

        this.darkMode = nextDark;
        this.updateClusterLayerExpression();

        if (this.markerLabelsMode !== 'off' && this.markersById.size > 0) {
            this.refreshMarkerLabelSprites();
        }
    }

    /**
     * Return whether dark theme styling is currently active.
     *
     * @returns `true` if dark mode is active.
     */
    public isDarkMode(): boolean {
        return this.darkMode;
    }

    /**
     * Return interactive hit-testable MapLibre layer IDs in top-to-bottom priority order
     * for pointer click, hover, and context-menu queries (`engine.queryRenderedFeatures`).
     *
     * @returns Ordered array of interactive layer IDs.
     */
    public getHitTestLayerIds(): string[] {
        const ids: string[] = [
            GPU_LAYER_IDS.PINDROP_PIN,
            GPU_LAYER_IDS.SPECIAL_PINS,
        ];
        if (this.clusterEnabled) {
            ids.push(GPU_LAYER_IDS.MARKERS_CLUSTERS);
        }
        ids.push(GPU_LAYER_IDS.MARKERS_UNCLUSTERED);
        if (this.markerLabelsMode !== 'off') {
            ids.push(GPU_LAYER_IDS.MARKERS_LABELS);
        }
        ids.push(
            GPU_LAYER_IDS.LINKS,
            GPU_LAYER_IDS.CALCULATED_ROUTES,
            GPU_LAYER_IDS.ORDER_ROUTES,
        );
        return ids;
    }

    /**
     * Remove all GPU layers, sources, and active `feature-state` entries from {@link MapEngine},
     * prune cluster donuts and unpin owned sprites in {@link SpriteAtlas}, and release all
     * internal indexes with zero dangling leaks. Idempotent.
     */
    public dispose(): void {
        if (this.disposed) return;

        this.clearHoverFocusState();
        this.disposed = true;

        // Remove overlay layers top-to-bottom before removing their sources
        const layersToRemove: string[] = [
            GPU_LAYER_IDS.PINDROP_PIN,
            GPU_LAYER_IDS.PINDROP_RING_LINE,
            GPU_LAYER_IDS.PINDROP_RING_FILL,
            GPU_LAYER_IDS.SPECIAL_PINS,
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
            GPU_LAYER_IDS.MARKERS_LABELS,
            GPU_LAYER_IDS.MARKERS_UNCLUSTERED,
            GPU_LAYER_IDS.GPS_DOT,
            GPU_LAYER_IDS.GPS_ACCURACY_OUTLINE,
            GPU_LAYER_IDS.GPS_ACCURACY_FILL,
            GPU_LAYER_IDS.CALCULATED_ROUTES,
            GPU_LAYER_IDS.ORDER_ROUTES,
            GPU_LAYER_IDS.LINKS,
        ];
        for (const layerId of layersToRemove) {
            this.engine.removeOverlayLayer(layerId);
        }

        const sourcesToRemove: string[] = [
            GPU_SOURCE_IDS.PINDROP,
            GPU_SOURCE_IDS.SPECIAL_PINS,
            GPU_SOURCE_IDS.MARKERS,
            GPU_SOURCE_IDS.GPS,
            GPU_SOURCE_IDS.CALCULATED_ROUTES,
            GPU_SOURCE_IDS.ORDER_ROUTES,
            GPU_SOURCE_IDS.LINKS,
        ];
        for (const srcId of sourcesToRemove) {
            this.engine.removeOverlaySource(srcId);
        }

        this.spriteAtlas.pruneStaleClusterSprites();
        this.spriteAtlas.clearActiveSprites(this.spriteOwnerKey);

        this.markersById.clear();
        this.edgesById.clear();
        this.markerToEdges.clear();
        this.markerToNeighbors.clear();
        this.specialPinsById.clear();
        this.activeSpecialPinSpriteIds.clear();
        this.activePinDropSpriteId = null;
        this.focusedMarkerIds.clear();
        this.focusedEdgeIds.clear();
        this.clusterPalette = [];
        this.hoveredMarkerId = null;
        this.linkDimActive = false;
    }

    // ========================================================================
    // Internal Source & Layer Registration
    // ========================================================================

    private registerSourcesAndLayers(): void {
        // 1. Links & Routes sources
        this.engine.setOverlaySource(GPU_SOURCE_IDS.LINKS, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
            promoteId: '_mvEdgeId',
        });
        this.engine.setOverlaySource(GPU_SOURCE_IDS.ORDER_ROUTES, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
        });
        this.engine.setOverlaySource(GPU_SOURCE_IDS.CALCULATED_ROUTES, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
        });

        // 2. Live GPS source
        this.engine.setOverlaySource(GPU_SOURCE_IDS.GPS, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
        });

        // 3. Markers + Web Worker Supercluster source
        this.engine.setOverlaySource(
            GPU_SOURCE_IDS.MARKERS,
            this.buildMarkersSourceSpec(EMPTY_FEATURE_COLLECTION),
        );

        // 4. Special Pins & PinDrop sources
        this.engine.setOverlaySource(GPU_SOURCE_IDS.SPECIAL_PINS, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
        });
        this.engine.setOverlaySource(GPU_SOURCE_IDS.PINDROP, {
            type: 'geojson',
            data: EMPTY_FEATURE_COLLECTION,
        });

        // Register layers in bottom-to-top cartographic z-order
        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.LINKS,
            type: 'line',
            source: GPU_SOURCE_IDS.LINKS,
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
            },
            paint: {
                'line-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_LINK_COLOR,
                ],
                'line-width': ['coalesce', ['get', '_mvWidth'], 2],
                'line-opacity': buildLinksNormalOpacityExpr(),
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.ORDER_ROUTES,
            type: 'line',
            source: GPU_SOURCE_IDS.ORDER_ROUTES,
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
            },
            paint: {
                'line-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_ORDER_ROUTE_COLOR,
                ],
                'line-width': ['coalesce', ['get', '_mvWidth'], 2.5],
                'line-opacity': ['coalesce', ['get', '_mvOpacity'], 0.85],
                'line-dasharray': [6, 5],
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.CALCULATED_ROUTES,
            type: 'line',
            source: GPU_SOURCE_IDS.CALCULATED_ROUTES,
            layout: {
                'line-cap': 'round',
                'line-join': 'round',
            },
            paint: {
                'line-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_CALCULATED_ROUTE_COLOR,
                ],
                'line-width': ['coalesce', ['get', '_mvWidth'], 4],
                'line-opacity': ['coalesce', ['get', '_mvOpacity'], 0.9],
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.GPS_ACCURACY_FILL,
            type: 'fill',
            source: GPU_SOURCE_IDS.GPS,
            filter: ['==', ['get', '_mvGpsPart'], 'accuracy'],
            paint: {
                'fill-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_GPS_COLOR,
                ],
                'fill-opacity': 0.14,
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.GPS_ACCURACY_OUTLINE,
            type: 'line',
            source: GPU_SOURCE_IDS.GPS,
            filter: ['==', ['get', '_mvGpsPart'], 'accuracy'],
            paint: {
                'line-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_GPS_COLOR,
                ],
                'line-width': 1.5,
                'line-opacity': 0.55,
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.GPS_DOT,
            type: 'circle',
            source: GPU_SOURCE_IDS.GPS,
            filter: ['==', ['get', '_mvGpsPart'], 'dot'],
            paint: {
                'circle-radius': 7,
                'circle-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_GPS_COLOR,
                ],
                'circle-stroke-width': 2.5,
                'circle-stroke-color': '#ffffff',
                'circle-pitch-alignment': 'map',
            },
        });

        this.registerMarkerLayers();

        const specialPinsSpec: SymbolLayerSpecification = {
            id: GPU_LAYER_IDS.SPECIAL_PINS,
            type: 'symbol',
            source: GPU_SOURCE_IDS.SPECIAL_PINS,
            layout: {
                'icon-image': ['get', '_mvSpriteId'],
                'icon-anchor': ['coalesce', ['get', '_mvAnchor'], 'bottom'],
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
            },
        };
        this.engine.addOverlayLayer(specialPinsSpec);

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.PINDROP_RING_FILL,
            type: 'fill',
            source: GPU_SOURCE_IDS.PINDROP,
            filter: ['==', ['get', '_mvPinDropPart'], 'ring'],
            paint: {
                'fill-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_PINDROP_COLOR,
                ],
                'fill-opacity': 0.16,
            },
        });

        this.engine.addOverlayLayer({
            id: GPU_LAYER_IDS.PINDROP_RING_LINE,
            type: 'line',
            source: GPU_SOURCE_IDS.PINDROP,
            filter: ['==', ['get', '_mvPinDropPart'], 'ring'],
            paint: {
                'line-color': [
                    'coalesce',
                    ['get', '_mvColor'],
                    DEFAULT_PINDROP_COLOR,
                ],
                'line-width': 1.8,
                'line-opacity': 0.8,
                'line-dasharray': [4, 3],
            },
        });

        const pinDropPinSpec: SymbolLayerSpecification = {
            id: GPU_LAYER_IDS.PINDROP_PIN,
            type: 'symbol',
            source: GPU_SOURCE_IDS.PINDROP,
            filter: ['==', ['get', '_mvPinDropPart'], 'pin'],
            layout: {
                'icon-image': ['get', '_mvSpriteId'],
                'icon-anchor': ['coalesce', ['get', '_mvAnchor'], 'bottom'],
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
            },
        };
        this.engine.addOverlayLayer(pinDropPinSpec);
    }

    private registerMarkerLayers(beforeId?: string): void {
        const labelLayout = getLabelPlacementLayout(this.markerLabelsMode);

        const unclusteredSpec: SymbolLayerSpecification = {
            id: GPU_LAYER_IDS.MARKERS_UNCLUSTERED,
            type: 'symbol',
            source: GPU_SOURCE_IDS.MARKERS,
            filter: ['!', ['has', 'point_count']],
            layout: {
                'icon-image': ['get', '_mvSpriteId'],
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-anchor': ['get', '_mvAnchor'],
            },
            paint: {
                'icon-opacity': this.linkDimActive
                    ? buildMarkersDimmedOpacityExpr()
                    : buildMarkersNormalOpacityExpr(),
            },
        };

        const labelsSpec: LayerSpecification = {
            id: GPU_LAYER_IDS.MARKERS_LABELS,
            type: 'symbol',
            source: GPU_SOURCE_IDS.MARKERS,
            filter: [
                'all',
                ['!', ['has', 'point_count']],
                ['has', '_mvLabelSpriteId'],
            ],
            layout: {
                visibility:
                    this.markerLabelsMode === 'off' ? 'none' : 'visible',
                'icon-image': ['get', '_mvLabelSpriteId'],
                'icon-anchor': labelLayout.anchor,
                'icon-offset': labelLayout.offset,
                'icon-allow-overlap': false,
                'icon-optional': true,
            },
        };

        const clustersSpec: LayerSpecification = {
            id: GPU_LAYER_IDS.MARKERS_CLUSTERS,
            type: 'symbol',
            source: GPU_SOURCE_IDS.MARKERS,
            filter: ['has', 'point_count'],
            layout: {
                visibility: this.clusterEnabled ? 'visible' : 'none',
                'icon-image': buildClusterIconImageExpression(
                    this.clusterPalette,
                    this.paletteGeneration,
                    this.darkMode,
                ),
                'icon-allow-overlap': true,
                'icon-ignore-placement': true,
                'icon-anchor': 'center',
            },
        };

        this.engine.addOverlayLayer(unclusteredSpec, beforeId);
        this.engine.addOverlayLayer(labelsSpec, beforeId);
        this.engine.addOverlayLayer(clustersSpec, beforeId);
    }

    private buildMarkersSourceSpec(
        data: GeoJSON.FeatureCollection,
    ): GeoJSONSourceSpecification {
        return {
            type: 'geojson',
            data,
            promoteId: '_mvId',
            cluster: this.clusterEnabled,
            clusterRadius: this.clusterRadius,
            clusterMaxZoom: DEFAULT_CLUSTER_MAX_GL_ZOOM,
            clusterProperties: CLUSTER_BUCKET_PROPERTIES,
        };
    }

    // ========================================================================
    // Internal Marker / Palette / Route / Hover Helpers
    // ========================================================================

    private prepareMarkerRecord(
        input: GpuMarkerInput,
        location: GeoLatLng,
        resolvedColor: string,
        seenPinIds?: Set<string>,
        seenLabelTexts?: Map<string, string>,
    ): StoredMarkerRecord {
        const iconSpec: PinSpriteSpec = input.icon ?? {};
        const pinId = buildPinSpriteId(iconSpec);
        if (!seenPinIds || !seenPinIds.has(pinId)) {
            this.spriteAtlas.getOrCreatePinSprite(iconSpec);
            seenPinIds?.add(pinId);
        }

        let labelSpriteId: string | null = null;
        if (this.markerLabelsMode !== 'off') {
            const labelText = (input.label ?? input.title ?? '').trim();
            if (labelText.length > 0) {
                const cachedLabelId = seenLabelTexts?.get(labelText);
                if (cachedLabelId) {
                    labelSpriteId = cachedLabelId;
                } else {
                    const synthesized = this.spriteAtlas.getOrCreateLabelSprite(
                        {
                            text: labelText,
                            theme: this.darkMode ? 'dark' : 'light',
                        },
                    );
                    labelSpriteId = synthesized.id;
                    seenLabelTexts?.set(labelText, labelSpriteId);
                }
            }
        }

        const hasBadges = Boolean(
            iconSpec.badges?.some((b) =>
                Boolean(b && b.badge && b.badge.trim()),
            ),
        );
        const shape =
            typeof iconSpec.shape === 'string' && iconSpec.shape.trim()
                ? iconSpec.shape.trim().toLowerCase()
                : 'circle';
        return {
            input,
            location,
            resolvedColor,
            opacity: clampFinite(input.opacity, 0, 1, 1),
            spriteId: pinId,
            labelSpriteId,
            anchor: resolvePinAnchor(iconSpec.shape),
            shape,
            hasBadges,
        };
    }

    private buildMarkerFeature(record: StoredMarkerRecord): GeoJSON.Feature {
        const bucket = this.resolveColorBucket(record.resolvedColor);
        const properties: Record<string, unknown> = {
            _mvId: record.input.id,
            _mvTitle: record.input.title,
            _mvColor: record.resolvedColor,
            _mvColorBucket: bucket,
            _mvSpriteId: record.spriteId,
            _mvAnchor: record.anchor,
            _mvShape: record.shape,
            _mvHasBadges: record.hasBadges,
            _mvOpacity: record.opacity,
        };
        if (record.labelSpriteId) {
            properties._mvLabelSpriteId = record.labelSpriteId;
        }
        return {
            type: 'Feature',
            id: record.input.id,
            geometry: {
                type: 'Point',
                coordinates: record.location.toLngLat(),
            },
            properties,
        };
    }

    private buildAllMarkerFeatureCollection(): GeoJSON.FeatureCollection {
        const features: GeoJSON.Feature[] = [];
        for (const record of this.markersById.values()) {
            features.push(this.buildMarkerFeature(record));
        }
        return {
            type: 'FeatureCollection',
            features,
        };
    }

    private resolveColorBucket(resolvedColor: string): number {
        const idx = this.clusterPalette.indexOf(resolvedColor);
        return idx >= 0 && idx < MAX_CLUSTER_PALETTE_SLOTS
            ? idx
            : OTHER_CLUSTER_BUCKET_INDEX;
    }

    private palettesEqual(a: readonly string[], b: readonly string[]): boolean {
        if (a.length !== b.length) return false;
        for (let i = 0; i < a.length; i++) {
            if (a[i] !== b[i]) return false;
        }
        return true;
    }

    private shouldRebuildPaletteOnUpsert(resolvedColor: string): boolean {
        if (this.clusterPalette.includes(resolvedColor)) {
            return false;
        }
        if (this.clusterPalette.length < MAX_CLUSTER_PALETTE_SLOTS) {
            return true;
        }
        // Palette is full (7 colors): check whether the new overflow color now outranks the weakest slot
        const counts = new Map<string, number>();
        for (const rec of this.markersById.values()) {
            counts.set(
                rec.resolvedColor,
                (counts.get(rec.resolvedColor) ?? 0) + 1,
            );
        }
        const candidateCount = counts.get(resolvedColor) ?? 0;
        let minPaletteCount = Number.POSITIVE_INFINITY;
        for (const slotColor of this.clusterPalette) {
            const c = counts.get(slotColor) ?? 0;
            if (c < minPaletteCount) {
                minPaletteCount = c;
            }
        }
        return candidateCount > minPaletteCount;
    }

    private shouldRebuildPaletteOnRemove(removedColor: string): boolean {
        if (!this.clusterPalette.includes(removedColor)) {
            return false;
        }
        let remainingOfRemovedColor = 0;
        let hasOverflowColor = false;
        const paletteSet = new Set(this.clusterPalette);
        for (const rec of this.markersById.values()) {
            if (rec.resolvedColor === removedColor) {
                remainingOfRemovedColor += 1;
            } else if (!paletteSet.has(rec.resolvedColor)) {
                hasOverflowColor = true;
            }
        }
        return remainingOfRemovedColor === 0 && hasOverflowColor;
    }

    private rebuildMarkersWithNewPalette(): void {
        const colors: string[] = [];
        for (const rec of this.markersById.values()) {
            colors.push(rec.resolvedColor);
        }
        this.clusterPalette = computeSemanticClusterPalette(colors);
        this.paletteGeneration += 1;
        this.updateClusterLayerExpression();
        this.engine.setGeoJsonData(
            GPU_SOURCE_IDS.MARKERS,
            this.buildAllMarkerFeatureCollection(),
        );
        this.syncPinnedSprites();
    }

    private getCurrentClusterPrefix(): string {
        return `mv-cluster:g${Math.max(0, Math.trunc(this.paletteGeneration))}-${this.darkMode ? 'd' : 'l'}:`;
    }

    private pruneStaleClusterSprites(): void {
        if (this.clusterEnabled) {
            this.spriteAtlas.pruneStaleClusterSprites(
                this.getCurrentClusterPrefix(),
            );
        } else {
            this.spriteAtlas.pruneStaleClusterSprites();
        }
    }

    private syncPinnedSprites(): void {
        const activeIds = new Set<string>();
        for (const rec of this.markersById.values()) {
            activeIds.add(rec.spriteId);
            if (rec.labelSpriteId) {
                activeIds.add(rec.labelSpriteId);
            }
        }
        for (const id of this.activeSpecialPinSpriteIds) {
            activeIds.add(id);
        }
        if (this.activePinDropSpriteId) {
            activeIds.add(this.activePinDropSpriteId);
        }
        this.spriteAtlas.setActiveSprites(this.spriteOwnerKey, activeIds);
    }

    private updateClusterLayerExpression(): void {
        this.pruneStaleClusterSprites();
        this.engine.setLayoutProperty(
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
            'icon-image',
            buildClusterIconImageExpression(
                this.clusterPalette,
                this.paletteGeneration,
                this.darkMode,
            ),
        );
    }

    private refreshMarkerLabelSprites(): void {
        const seenLabelTexts = new Map<string, string>();
        for (const record of this.markersById.values()) {
            if (this.markerLabelsMode === 'off') {
                record.labelSpriteId = null;
            } else {
                const labelText = (
                    record.input.label ??
                    record.input.title ??
                    ''
                ).trim();
                if (labelText.length === 0) {
                    record.labelSpriteId = null;
                } else {
                    const cached = seenLabelTexts.get(labelText);
                    if (cached) {
                        record.labelSpriteId = cached;
                    } else {
                        const synthesized =
                            this.spriteAtlas.getOrCreateLabelSprite({
                                text: labelText,
                                theme: this.darkMode ? 'dark' : 'light',
                            });
                        record.labelSpriteId = synthesized.id;
                        seenLabelTexts.set(labelText, synthesized.id);
                    }
                }
            }
        }
        this.engine.setGeoJsonData(
            GPU_SOURCE_IDS.MARKERS,
            this.buildAllMarkerFeatureCollection(),
        );
        this.syncPinnedSprites();
    }

    private indexEdgeAdjacency(edge: StoredLinkEdge): void {
        this.addSetEntry(this.markerToEdges, edge.fromId, edge.id);
        this.addSetEntry(this.markerToEdges, edge.toId, edge.id);
        if (edge.fromId !== edge.toId) {
            this.addSetEntry(this.markerToNeighbors, edge.fromId, edge.toId);
            this.addSetEntry(this.markerToNeighbors, edge.toId, edge.fromId);
        }
    }

    private addSetEntry(
        map: Map<string, Set<string>>,
        key: string,
        val: string,
    ): void {
        let set = map.get(key);
        if (!set) {
            set = new Set<string>();
            map.set(key, set);
        }
        set.add(val);
    }

    private clearHoverFocusState(): void {
        for (const markerId of this.focusedMarkerIds) {
            this.engine.removeFeatureState(
                GPU_SOURCE_IDS.MARKERS,
                markerId,
                'focus',
            );
        }
        for (const edgeId of this.focusedEdgeIds) {
            this.engine.removeFeatureState(
                GPU_SOURCE_IDS.LINKS,
                edgeId,
                'focus',
            );
        }
        this.focusedMarkerIds.clear();
        this.focusedEdgeIds.clear();
    }

    private setLinkDimActive(active: boolean): void {
        if (this.linkDimActive === active) return;
        this.linkDimActive = active;
        this.engine.setPaintProperty(
            GPU_LAYER_IDS.LINKS,
            'line-opacity',
            active
                ? buildLinksDimmedOpacityExpr()
                : buildLinksNormalOpacityExpr(),
        );
        this.engine.setPaintProperty(
            GPU_LAYER_IDS.MARKERS_UNCLUSTERED,
            'icon-opacity',
            active
                ? buildMarkersDimmedOpacityExpr()
                : buildMarkersNormalOpacityExpr(),
        );
    }

    private buildRoutesFeatureCollection(
        routes: GpuRouteInput[],
        defaultColor: string,
        defaultWidth: number,
        defaultOpacity: number,
    ): GeoJSON.FeatureCollection {
        const features: GeoJSON.Feature[] = [];
        for (const route of routes) {
            if (!route || !route.id || !Array.isArray(route.coordinates)) {
                continue;
            }
            const coords: [number, number][] = [];
            for (const pt of route.coordinates) {
                if (GeoLatLng.isFinite(pt)) {
                    coords.push(GeoLatLng.from(pt).toLngLat());
                }
            }
            if (coords.length < 2) continue;
            features.push({
                type: 'Feature',
                id: route.id,
                geometry: {
                    type: 'LineString',
                    coordinates: coords,
                },
                properties: {
                    _mvRouteId: route.id,
                    _mvColor: resolveMarkerColor(route.color, defaultColor),
                    _mvWidth: clampFinite(route.width, 0.5, 24, defaultWidth),
                    _mvOpacity: clampFinite(
                        route.opacity,
                        0,
                        1,
                        defaultOpacity,
                    ),
                    _mvLabel: route.label ?? '',
                },
            });
        }
        return {
            type: 'FeatureCollection',
            features,
        };
    }

    private syncSpecialPinsSource(): void {
        const features: GeoJSON.Feature[] = [];
        this.activeSpecialPinSpriteIds.clear();
        for (const pin of this.specialPinsById.values()) {
            const coord = GeoLatLng.from(pin.location);
            const { spriteId, anchor } = resolveSpecialPinVisual(
                pin,
                this.spriteAtlas,
            );
            this.activeSpecialPinSpriteIds.add(spriteId);
            features.push({
                type: 'Feature',
                id: pin.id,
                geometry: {
                    type: 'Point',
                    coordinates: coord.toLngLat(),
                },
                properties: {
                    _mvSpecialPinId: pin.id,
                    _mvKind: pin.kind,
                    _mvTitle: pin.title ?? '',
                    _mvSpriteId: spriteId,
                    _mvAnchor: anchor,
                },
            });
        }
        this.syncPinnedSprites();
        this.engine.setGeoJsonData(GPU_SOURCE_IDS.SPECIAL_PINS, {
            type: 'FeatureCollection',
            features,
        });
    }

    private getLiveMarkerSource(): ClusterGeoJsonSourceLike | null {
        const rawMap = this.engine.getRawMap();
        if (!rawMap) return null;
        const src = rawMap.getSource(GPU_SOURCE_IDS.MARKERS);
        if (!src || typeof src !== 'object') return null;
        return src;
    }

    private resolveLeafRecord(leaf: GeoJSON.Feature): {
        marker: GpuMarkerInput;
        location: GeoLatLng;
        color: string;
    } {
        const props = (leaf.properties ?? {}) as Record<string, unknown>;
        const rawId =
            typeof props._mvId === 'string'
                ? props._mvId
                : leaf.id !== undefined
                  ? String(leaf.id)
                  : '';
        const stored = rawId ? this.markersById.get(rawId) : undefined;
        if (stored) {
            return {
                marker: stored.input,
                location: stored.location,
                color: stored.resolvedColor,
            };
        }

        const coords =
            leaf.geometry?.type === 'Point'
                ? leaf.geometry.coordinates
                : [0, 0];
        const location = new GeoLatLng(
            typeof coords[1] === 'number' ? coords[1] : 0,
            typeof coords[0] === 'number' ? coords[0] : 0,
        );
        const color = resolveMarkerColor(
            typeof props._mvColor === 'string' ? props._mvColor : undefined,
            DEFAULT_MARKER_COLOR,
        );
        const title =
            typeof props._mvTitle === 'string' ? props._mvTitle : rawId;
        const fallbackMarker: GpuMarkerInput = {
            id: rawId || `leaf-${location.lat},${location.lng}`,
            location,
            title,
            icon: { markerColor: color },
        };
        return { marker: fallbackMarker, location, color };
    }

    private areLeavesCoLocated(
        leaves: Array<{ location: GeoLatLng }>,
    ): boolean {
        if (leaves.length === 0) return false;
        let minLat = Number.POSITIVE_INFINITY;
        let maxLat = Number.NEGATIVE_INFINITY;
        let minLng = Number.POSITIVE_INFINITY;
        let maxLng = Number.NEGATIVE_INFINITY;
        for (const leaf of leaves) {
            const { lat, lng } = leaf.location;
            if (!Number.isFinite(lat) || !Number.isFinite(lng)) continue;
            if (lat < minLat) minLat = lat;
            if (lat > maxLat) maxLat = lat;
            if (lng < minLng) minLng = lng;
            if (lng > maxLng) maxLng = lng;
        }
        if (!Number.isFinite(minLat) || !Number.isFinite(maxLat)) {
            return false;
        }
        return (
            maxLat - minLat < this.coLocationEpsDeg &&
            maxLng - minLng < this.coLocationEpsDeg
        );
    }
}
