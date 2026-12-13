/**
 * @module engine/mapEngine
 *
 * Sole MapLibre GL JS v5 WebGL host for Map View's Pure-WebGL v7.0 architecture.
 *
 * Implements Techniques #1, #2, #4, #5, #6, and #8 of the GPU painting pipeline:
 * - **Technique #1 (Persistent Root Style & `mv-overlay-anchor`)**: Swaps raster,
 *   PMTiles, and hybrid basemaps in place below `mv-overlay-anchor` with zero
 *   `setStyle()` calls, zero flicker, zero overlay re-tiling, and zero sprite wipes.
 *   Full remote styles (`mode: 'full-style'`) cleanly rehydrate all overlays,
 *   custom layers, feature states, and base SDF sprites on `style.load`.
 * - **Technique #2 (Canonical 256 px <-> 512 px Zoom Bridge)**: Exposes `GeoLatLng`,
 *   `GeoLatLngBounds`, and canonical 256 px zoom across all public camera methods,
 *   converting at the MapLibre GL boundary and respecting `skipAnimations` plus
 *   `prefers-reduced-motion: reduce`.
 * - **Technique #4 (Incremental GeoJSON Diffs)**: Routes `updateGeoJsonData(id, diff)`
 *   directly to MapLibre v5 `GeoJSONSource.updateData(diff)` while mirroring the
 *   diff into the logical `OverlayRegistry` so eviction rehydration stays exact.
 * - **Technique #5 (Zero-CPU `feature-state`)**: Tracks active `setFeatureState` /
 *   `removeFeatureState` mutations in `OverlayRegistry` and replays them after
 *   style swaps or WebGL context rehydration.
 * - **Technique #8 (VRAM & Mobile Fill-Rate Discipline + `WebGLContextPool`)**:
 *   Directly implements {@link WebGLPoolClient}, caps `pixelRatio` at `<= 2`,
 *   uses `preserveDrawingBuffer: false` with synchronous on-demand snapshot
 *   readback on eviction, and never throws on any public API while evicted.
 */

import maplibregl, {
    type ControlPosition,
    type CustomLayerInterface,
    type FilterSpecification,
    type GeoJSONFeatureDiff,
    type GeoJSONSourceDiff,
    type IControl,
    type LayerSpecification,
    type MapGeoJSONFeature,
    type MapLayerEventType,
    type MapOptions,
    type PaddingOptions,
    type PointLike,
    type QueryRenderedFeaturesOptions,
    type RequestParameters,
    type RequestTransformFunction,
    type ResourceType,
    type SourceSpecification,
    type StyleSpecification,
} from 'maplibre-gl';
import { logError, logWarn } from 'src/debugLog';
import {
    canonicalZoomToMapLibre,
    GeoLatLng,
    GeoLatLngBounds,
    type GeoPoint2D,
    type LatLngBoundsInput,
    type LatLngInput,
    mapLibreZoomToCanonical,
} from 'src/geo/latLng';
import {
    SpriteAtlas,
    type SpriteAtlasOptions,
    type SpriteMapLike,
} from 'src/icons/spriteAtlas';
import { ensureVectorProtocolsRegistered } from 'src/vector/pmtilesSource';
import { createOfflineTransformRequest } from 'src/vector/vectorStyleBuilder';
import {
    getSharedWebGLContextPool,
    type WebGLContextPool,
    type WebGLPoolClient,
} from 'src/vector/webglPool';

export type { GeoJSONFeatureDiff, GeoJSONSourceDiff };

/** Layer ID for the persistent root background fill layer. */
export const BASE_BG_LAYER_ID = 'mv-base-bg';

/** Layer ID for the invisible divider separating basemap layers (below) from overlays (above). */
export const OVERLAY_ANCHOR_LAYER_ID = 'mv-overlay-anchor';

/**
 * Sprite sheet ID managed for persistent-swap string basemap sprites.
 * MapLibre GL v5 registers `'default'` sprites unprefixed (so highway shields
 * and POI icons resolve normally), while `removeSprite('default')` strictly
 * deletes only `_spritesImagesIds['default']` without touching runtime
 * `SpriteAtlas` `addImage()` sprites.
 */
export const BASEMAP_SPRITE_ID = 'default';

/** Maximum device pixel ratio allocated for the WebGL drawing buffer (caps 3x mobile screens to 2x). */
export const MAX_ENGINE_PIXEL_RATIO = 2;

/** Default canonical 256 px minimum zoom level. */
const DEFAULT_MIN_CANONICAL_ZOOM = 1;

/** Default canonical 256 px maximum zoom level. */
const DEFAULT_MAX_CANONICAL_ZOOM = 22;

/** Default initial background color for the persistent root style. */
const DEFAULT_BACKGROUND_COLOR = '#e2e8f0';

/** Cooldown (ms) before retrying WebGL mount after an initialization failure. */
const MOUNT_RETRY_COOLDOWN_MS = 2_000;

/**
 * Basemap layer bundle consumed by {@link MapEngine.setBasemap}.
 * Structurally matches `vectorStyleBuilder`'s basemap bundle output so Wave B1
 * and Wave B2 connect seamlessly without circular dependencies.
 */
export interface BasemapLayerBundle {
    /**
     * `'persistent-swap'` swaps basemap layers below `mv-overlay-anchor` in place
     * without calling `setStyle()`; `'full-style'` invokes `setStyle()` and
     * rehydrates all overlays on `style.load`.
     */
    mode: 'persistent-swap' | 'full-style';
    /** MapLibre sources owned by this basemap. */
    sources: Record<string, SourceSpecification>;
    /** Ordered MapLibre layer specifications owned by this basemap. */
    layers: LayerSpecification[];
    /** Optional remote style JSON URL when `mode === 'full-style'`. */
    remoteStyleUrl?: string;
    /** Optional pre-fetched, validated MapLibre v8 `StyleSpecification` for `'full-style'` swaps (avoids browser CORS `fetch()`). */
    resolvedStyle?: StyleSpecification;
    /** Background color applied to `mv-base-bg`. */
    backgroundColor: string;
    /** Optional glyphs PBF URL template. */
    glyphs?: string;
    /** Optional MapLibre sprite sheet URL or sprite list. */
    sprite?: StyleSpecification['sprite'];
    /** Optional flag indicating a hybrid raster + vector overlay basemap. */
    isHybrid?: boolean;
    /** Optional HTML attribution string for the active basemap. */
    attribution?: string;
    /** Optional maximum canonical 256 px zoom level supported by this basemap. */
    maxZoom?: number;
}

/** Optional camera animation settings for {@link MapEngine.setView} and {@link MapEngine.flyTo}. */
export interface CameraAnimationOptions {
    /** Explicitly enable (`true`) or disable (`false`) animation. */
    animate?: boolean;
    /** Animation duration in milliseconds. */
    duration?: number;
    /** Optional target bearing in degrees. */
    bearing?: number;
    /** Optional target pitch in degrees. */
    pitch?: number;
    /** Optional viewport padding. */
    padding?: number | PaddingOptions;
    /** Optional custom easing curve. */
    easing?: (t: number) => number;
}

/** Camera options accepted by {@link MapEngine.easeTo} and {@link MapEngine.jumpTo}. */
export interface EngineCameraOptions extends CameraAnimationOptions {
    /** Optional target center coordinate. */
    center?: LatLngInput;
    /** Optional target canonical 256 px zoom level. */
    zoom?: number;
}

/** Options accepted by {@link MapEngine.fitBounds}. */
export interface EngineFitBoundsOptions {
    /** Padding around fitted bounds in CSS pixels or edge insets. */
    padding?: number | PaddingOptions;
    /** Maximum canonical 256 px zoom level allowed during fit. */
    maxZoom?: number;
    /** Explicitly enable (`true`) or disable (`false`) animation. */
    animate?: boolean;
    /** Animation duration in milliseconds. */
    duration?: number;
    /** Use linear easing instead of fly curve. */
    linear?: boolean;
    /** Optional target bearing in degrees. */
    bearing?: number;
    /** Optional target pitch in degrees. */
    pitch?: number;
}

/** Generic event handler accepted by {@link MapEngine.on} and {@link MapEngine.off}. */
export type MapEngineEventHandler = (event: unknown) => void;

/** Toggleable MapLibre interaction handler subset (`dragPan`, `scrollZoom`, etc.). */
export interface MapInteractionHandlerLike {
    enable(): void;
    disable(): void;
    isEnabled?(): boolean;
}

/** Minimal GeoJSON source subset supporting both `setData` and MapLibre v5 `updateData`. */
export interface GeoJSONSourceLike {
    setData?(data: GeoJSON.GeoJSON | string): unknown;
    updateData?(diff: GeoJSONSourceDiff): unknown;
}

/**
 * Structural subset of `maplibregl.Map` interacted with by {@link MapEngine}.
 * Satisfied directly by `new maplibregl.Map(...)` and cleanly mockable in unit tests.
 */
export interface MapLibreEngineInstanceLike extends SpriteMapLike {
    getCenter(): { lng: number; lat: number };
    getZoom(): number;
    getBounds(): {
        getSouth(): number;
        getWest(): number;
        getNorth(): number;
        getEast(): number;
    };
    getBearing(): number;
    getPitch(): number;
    getMinZoom?(): number;
    getMaxZoom?(): number;
    setMinZoom?(zoom?: number | null): unknown;
    setMaxZoom?(zoom?: number | null): unknown;
    setView?: never;
    jumpTo(options: {
        center?: [number, number];
        zoom?: number;
        bearing?: number;
        pitch?: number;
        padding?: number | PaddingOptions;
    }): unknown;
    easeTo(options: {
        center?: [number, number];
        zoom?: number;
        bearing?: number;
        pitch?: number;
        duration?: number;
        animate?: boolean;
        padding?: number | PaddingOptions;
        easing?: (t: number) => number;
    }): unknown;
    flyTo(options: {
        center?: [number, number];
        zoom?: number;
        bearing?: number;
        pitch?: number;
        duration?: number;
        animate?: boolean;
        padding?: number | PaddingOptions;
        easing?: (t: number) => number;
    }): unknown;
    fitBounds(
        bounds: [[number, number], [number, number]],
        options?: {
            padding?: number | PaddingOptions;
            maxZoom?: number;
            animate?: boolean;
            duration?: number;
            linear?: boolean;
            bearing?: number;
            pitch?: number;
        },
    ): unknown;
    setStyle(style: StyleSpecification | string): unknown;
    setGlyphs?(glyphsUrl: string | null | undefined): unknown;
    addSprite?(id: string, url: string): unknown;
    removeSprite?(id: string): unknown;
    getSprite?(): Array<{ id: string; url: string }>;
    isStyleLoaded?(): boolean;
    getStyle?(): StyleSpecification | undefined;
    addSource(id: string, source: SourceSpecification): unknown;
    getSource(id: string): unknown;
    removeSource(id: string): unknown;
    addLayer(
        layer: LayerSpecification | CustomLayerInterface,
        beforeId?: string,
    ): unknown;
    getLayer(id: string): unknown;
    removeLayer(id: string): unknown;
    setPaintProperty(layerId: string, name: string, value: unknown): unknown;
    setLayoutProperty(layerId: string, name: string, value: unknown): unknown;
    setFilter(layerId: string, filter?: FilterSpecification | null): unknown;
    setFeatureState(
        feature: {
            source: string;
            sourceLayer?: string;
            id: string | number;
        },
        state: Record<string, unknown>,
    ): unknown;
    removeFeatureState(
        target: {
            source: string;
            sourceLayer?: string;
            id?: string | number;
        },
        key?: string,
    ): unknown;
    addControl(control: IControl, position?: ControlPosition): unknown;
    removeControl(control: IControl): unknown;
    project(lnglat: [number, number]): { x: number; y: number };
    unproject(point: PointLike): { lng: number; lat: number };
    queryRenderedFeatures(
        geometry?: PointLike | [PointLike, PointLike],
        options?: QueryRenderedFeaturesOptions,
    ): MapGeoJSONFeature[];
    resize(): unknown;
    getCanvas(): HTMLCanvasElement;
    triggerRepaint?(): void;
    remove(): void;
    on(
        type: string,
        listenerOrLayer: string | ((event: unknown) => void),
        listener?: (event: unknown) => void,
    ): unknown;
    off(
        type: string,
        listenerOrLayer: string | ((event: unknown) => void),
        listener?: (event: unknown) => void,
    ): unknown;
    once(type: string, listener: (event: unknown) => void): unknown;
    dragPan?: MapInteractionHandlerLike;
    scrollZoom?: MapInteractionHandlerLike;
    boxZoom?: MapInteractionHandlerLike;
    doubleClickZoom?: MapInteractionHandlerLike;
    touchZoomRotate?: MapInteractionHandlerLike;
    keyboard?: MapInteractionHandlerLike;
    dragRotate?: MapInteractionHandlerLike;
    touchPitch?: MapInteractionHandlerLike;
    redraw?: () => unknown;
}

/** Custom WebGL layer interface supporting dead-context recovery hooks. */
interface ContextLossAwareCustomLayer extends CustomLayerInterface {
    handleContextLost?: () => void;
    contextLost?: () => void;
}

const MAP_LAYER_EVENT_TYPES = new Set<string>([
    'mousedown',
    'mouseup',
    'click',
    'dblclick',
    'mousemove',
    'mouseenter',
    'mouseleave',
    'mouseover',
    'mouseout',
    'contextmenu',
    'touchstart',
    'touchend',
    'touchcancel',
]);

function isMapLayerEventType(type: string): type is keyof MapLayerEventType {
    return MAP_LAYER_EVENT_TYPES.has(type);
}

/**
 * Wrap a live `maplibregl.Map` instance into {@link MapLibreEngineInstanceLike}
 * with full `strictFunctionTypes` compliance and zero unsafe type assertions.
 *
 * @param map Native MapLibre GL JS v5 map instance.
 * @returns Strictly typed {@link MapLibreEngineInstanceLike} adapter.
 */
function adaptMapLibreMap(map: maplibregl.Map): MapLibreEngineInstanceLike {
    return {
        getCenter: () => map.getCenter(),
        getZoom: () => map.getZoom(),
        getBounds: () => map.getBounds(),
        getBearing: () => map.getBearing(),
        getPitch: () => map.getPitch(),
        getMinZoom: () => map.getMinZoom(),
        getMaxZoom: () => map.getMaxZoom(),
        setMinZoom: (zoom) => map.setMinZoom(zoom),
        setMaxZoom: (zoom) => map.setMaxZoom(zoom),
        jumpTo: (options) => {
            const { padding, ...rest } = options;
            const normalizedPadding: PaddingOptions | undefined =
                typeof padding === 'number'
                    ? {
                          top: padding,
                          bottom: padding,
                          left: padding,
                          right: padding,
                      }
                    : padding;
            return map.jumpTo(
                normalizedPadding !== undefined
                    ? { ...rest, padding: normalizedPadding }
                    : rest,
            );
        },
        easeTo: (options) => map.easeTo(options),
        flyTo: (options) => map.flyTo(options),
        fitBounds: (bounds, options) => map.fitBounds(bounds, options),
        setStyle: (style) => map.setStyle(style),
        setGlyphs: (glyphsUrl) => map.setGlyphs(glyphsUrl),
        addSprite: (id, url) => map.addSprite(id, url),
        removeSprite: (id) => map.removeSprite(id),
        getSprite: () => map.getSprite(),
        isStyleLoaded: () => Boolean(map.isStyleLoaded()),
        getStyle: () => map.getStyle(),
        addSource: (id, source) => map.addSource(id, source),
        getSource: (id) => map.getSource(id),
        removeSource: (id) => map.removeSource(id),
        addLayer: (layer, beforeId) => map.addLayer(layer, beforeId),
        getLayer: (id) => map.getLayer(id),
        removeLayer: (id) => map.removeLayer(id),
        setPaintProperty: (layerId, name, value) =>
            map.setPaintProperty(layerId, name, value),
        setLayoutProperty: (layerId, name, value) =>
            map.setLayoutProperty(layerId, name, value),
        setFilter: (layerId, filter) => map.setFilter(layerId, filter),
        setFeatureState: (feature, state) =>
            map.setFeatureState(feature, state),
        removeFeatureState: (target, key) =>
            map.removeFeatureState(target, key),
        hasImage: (id) => map.hasImage(id),
        addImage: (id, image, options) => map.addImage(id, image, options),
        removeImage: (id) => map.removeImage(id),
        addControl: (control, position) => map.addControl(control, position),
        removeControl: (control) => map.removeControl(control),
        project: (lnglat) => map.project(lnglat),
        unproject: (point) => map.unproject(point),
        queryRenderedFeatures: (geometry, options) =>
            map.queryRenderedFeatures(geometry, options),
        resize: () => map.resize(),
        getCanvas: () => map.getCanvas(),
        triggerRepaint: () => map.triggerRepaint(),
        redraw: () => map.redraw(),
        remove: () => map.remove(),
        on: (type, listenerOrLayer, listener) => {
            if (typeof listenerOrLayer === 'string') {
                if (listener && isMapLayerEventType(type)) {
                    return map.on(type, listenerOrLayer, listener);
                }
                return map;
            }
            return map.on(type, listenerOrLayer);
        },
        off: (type, listenerOrLayer, listener) => {
            if (typeof listenerOrLayer === 'string') {
                if (listener && isMapLayerEventType(type)) {
                    return map.off(type, listenerOrLayer, listener);
                }
                return map;
            }
            return map.off(type, listenerOrLayer);
        },
        once: (type, listener) => map.once(type, listener),
        dragPan: map.dragPan,
        scrollZoom: map.scrollZoom,
        boxZoom: map.boxZoom,
        doubleClickZoom: map.doubleClickZoom,
        touchZoomRotate: map.touchZoomRotate,
        keyboard: map.keyboard,
        dragRotate: map.dragRotate,
        touchPitch: map.touchPitch,
    };
}

/** Factory signature creating a MapLibre GL map instance (overridable for deterministic unit tests). */
export type MapEngineFactory = (
    options: MapOptions,
) => MapLibreEngineInstanceLike;

/** Configuration options for constructing a {@link MapEngine}. */
export interface MapEngineOptions {
    /** Container element hosting the WebGL canvas and eviction snapshot image. */
    container: HTMLElement;
    /** Optional unique pool client ID (auto-generated when omitted). */
    id?: string;
    /** Initial map center (defaults to `[0, 0]`). */
    center?: LatLngInput;
    /** Initial canonical 256 px zoom level (defaults to `2`). */
    zoom?: number;
    /** Initial bearing in degrees (defaults to `0`). */
    bearing?: number;
    /** Initial pitch in degrees (defaults to `0`). */
    pitch?: number;
    /** Minimum canonical 256 px zoom level (defaults to `1`). */
    minZoom?: number;
    /** Maximum canonical 256 px zoom level (defaults to `22`). */
    maxZoom?: number;
    /** Initial basemap bundle (defaults to an empty persistent root canvas). */
    initialBasemap?: BasemapLayerBundle;
    /** When `true`, marks this engine as an embedded map eligible for `IntersectionObserver` lazy mounting. */
    isEmbedded?: boolean;
    /** When `true`, skips smooth camera transitions (always uses `jumpTo` / `animate: false`). */
    skipAnimations?: boolean;
    /** When `true`, initializes the map with interaction handlers locked. */
    locked?: boolean;
    /** Optional `WebGLContextPool` override (defaults to {@link getSharedWebGLContextPool}). */
    pool?: WebGLContextPool;
    /** Optional externally managed {@link SpriteAtlas} (if omitted, `MapEngine` creates and owns one). */
    spriteAtlas?: SpriteAtlas;
    /** Optional options forwarded when `MapEngine` constructs its own {@link SpriteAtlas}. */
    spriteAtlasOptions?: SpriteAtlasOptions;
    /** Optional MapLibre `transformRequest` (e.g. offline firewall from `vectorStyleBuilder`). */
    transformRequest?: RequestTransformFunction;
    /** When `true`, blocks all outbound non-local network requests dynamically via the offline firewall. */
    offlineOnly?: boolean;
    /** Optional callback invoked on MapLibre initialization or runtime errors. */
    onError?: (error: Error) => void;
    /** Optional MapLibre constructor override for headless/JSDOM unit testing. */
    mapFactory?: MapEngineFactory;
}

interface RegisteredOverlayLayer {
    spec: LayerSpecification | CustomLayerInterface;
    beforeId?: string;
    paintOverrides: Map<string, unknown>;
    layoutOverrides: Map<string, unknown>;
    filter?: FilterSpecification | null;
    hasExplicitFilter: boolean;
}

interface TrackedEventRegistration {
    event: string;
    layerId?: string;
    handler: MapEngineEventHandler;
}

interface FeatureStateBucket {
    sourceId: string;
    sourceLayer?: string;
    states: Map<string, Record<string, unknown>>;
}

let nextMapEngineSeq = 1;

/**
 * Normalize a MapLibre `StyleSpecification['sprite']` declaration into a
 * deterministic `Map<spriteId, spriteUrl>` using {@link BASEMAP_SPRITE_ID} for
 * single string URLs so basemap sprite sync never touches `SpriteAtlas` images.
 *
 * @param sprite Optional basemap sprite string or sprite array.
 * @returns Normalized map of sprite ID to URL.
 */
function normalizeBasemapSprites(
    sprite: StyleSpecification['sprite'] | undefined,
): Map<string, string> {
    const out = new Map<string, string>();
    if (!sprite) {
        return out;
    }
    if (typeof sprite === 'string') {
        const trimmed = sprite.trim();
        if (trimmed) {
            out.set(BASEMAP_SPRITE_ID, trimmed);
        }
        return out;
    }
    if (Array.isArray(sprite)) {
        for (const entry of sprite) {
            if (
                entry &&
                typeof entry.id === 'string' &&
                entry.id.trim() &&
                typeof entry.url === 'string' &&
                entry.url.trim()
            ) {
                out.set(entry.id.trim(), entry.url.trim());
            }
        }
    }
    return out;
}

/**
 * Compare two normalized basemap sprite maps for exact key/value equality.
 *
 * @param a First sprite map.
 * @param b Second sprite map.
 * @returns `true` if both maps contain identical `(id, url)` entries.
 */
function areBasemapSpriteMapsEqual(
    a: Map<string, string>,
    b: Map<string, string>,
): boolean {
    if (a.size !== b.size) return false;
    for (const [id, url] of a.entries()) {
        if (b.get(id) !== url) return false;
    }
    return true;
}

/**
 * Create a minimal persistent root MapLibre v8 `StyleSpecification` with
 * `mv-base-bg` and the invisible `mv-overlay-anchor` divider.
 *
 * @param backgroundColor Background color for `mv-base-bg`.
 * @param basemap Optional `persistent-swap` basemap bundle baked directly beneath `mv-overlay-anchor`.
 * @returns MapLibre v8 `StyleSpecification`.
 */
function buildPersistentRootStyle(
    backgroundColor: string,
    basemap?: BasemapLayerBundle | null,
): StyleSpecification {
    const sources: Record<string, SourceSpecification> = {};
    const layers: LayerSpecification[] = [
        {
            id: BASE_BG_LAYER_ID,
            type: 'background',
            paint: { 'background-color': backgroundColor },
        },
    ];

    if (basemap && basemap.mode === 'persistent-swap') {
        for (const [srcId, srcSpec] of Object.entries(basemap.sources)) {
            sources[srcId] = srcSpec;
        }
        for (const layer of basemap.layers) {
            layers.push(layer);
        }
    }

    layers.push({
        id: OVERLAY_ANCHOR_LAYER_ID,
        type: 'background',
        layout: { visibility: 'none' },
        paint: { 'background-opacity': 0 },
    });

    const style: StyleSpecification = {
        version: 8,
        sources,
        layers,
    };
    if (basemap?.glyphs?.trim()) {
        style.glyphs = basemap.glyphs.trim();
    }
    const normalizedSprites = normalizeBasemapSprites(basemap?.sprite);
    if (normalizedSprites.size > 0) {
        style.sprite = Array.from(normalizedSprites.entries()).map(
            ([id, url]) => ({ id, url }),
        );
    }
    return style;
}

/**
 * Resolve a `full-style` {@link BasemapLayerBundle} into the style argument
 * accepted by `glMap.setStyle(...)`.
 *
 * @param bundle Full-style basemap bundle.
 * @returns Style URL string or complete `StyleSpecification`.
 */
function buildFullStyleArgument(
    bundle: BasemapLayerBundle,
): StyleSpecification | string {
    if (bundle.resolvedStyle) {
        return bundle.resolvedStyle;
    }
    if (
        bundle.remoteStyleUrl &&
        bundle.layers.length === 0 &&
        Object.keys(bundle.sources).length === 0
    ) {
        return bundle.remoteStyleUrl;
    }
    const style: StyleSpecification = {
        version: 8,
        sources: { ...bundle.sources },
        layers: bundle.layers.slice(),
    };
    if (bundle.glyphs) {
        style.glyphs = bundle.glyphs;
    }
    if (bundle.sprite) {
        style.sprite = bundle.sprite;
    }
    return style;
}

/**
 * Normalize any GeoJSON payload (`FeatureCollection`, `Feature`, or `Geometry`)
 * into a mutable `GeoJSON.FeatureCollection` for logical state mirroring.
 *
 * @param data GeoJSON object (or URL string).
 * @returns Normalized `GeoJSON.FeatureCollection`.
 */
function normalizeGeoJsonToCollection(
    data: GeoJSON.GeoJSON | string | undefined,
): GeoJSON.FeatureCollection {
    if (!data || typeof data === 'string') {
        return { type: 'FeatureCollection', features: [] };
    }
    if (data.type === 'FeatureCollection') {
        return {
            type: 'FeatureCollection',
            features: data.features.map((f) => ({
                ...f,
                properties: f.properties ? { ...f.properties } : {},
            })),
        };
    }
    if (data.type === 'Feature') {
        return {
            type: 'FeatureCollection',
            features: [
                {
                    ...data,
                    properties: data.properties ? { ...data.properties } : {},
                },
            ],
        };
    }
    return {
        type: 'FeatureCollection',
        features: [{ type: 'Feature', geometry: data, properties: {} }],
    };
}

/**
 * Apply a MapLibre v5 {@link GeoJSONSourceDiff} in place to an in-memory
 * `GeoJSON.FeatureCollection` so `OverlayRegistry` stays 100% consistent with
 * MapLibre's worker state across eviction and style rehydration.
 *
 * @param collection Mutable logical `FeatureCollection` to update.
 * @param diff Incremental MapLibre v5 diff payload.
 */
export function applyGeoJsonDiffToCollection(
    collection: GeoJSON.FeatureCollection,
    diff: GeoJSONSourceDiff,
): void {
    if (diff.removeAll) {
        collection.features = [];
    }

    if (diff.remove && diff.remove.length > 0) {
        const removeSet = new Set<string | number>(diff.remove);
        collection.features = collection.features.filter((feature) => {
            const fid = feature.id;
            if (fid !== undefined && removeSet.has(fid)) {
                return false;
            }
            const propId = feature.properties?.id as
                | string
                | number
                | undefined;
            if (
                fid === undefined &&
                propId !== undefined &&
                removeSet.has(propId)
            ) {
                return false;
            }
            return true;
        });
    }

    if (diff.add && diff.add.length > 0) {
        const existingIndexById = new Map<string | number, number>();
        for (let i = 0; i < collection.features.length; i++) {
            const fid = collection.features[i].id;
            if (fid !== undefined) {
                existingIndexById.set(fid, i);
            }
        }
        for (const rawFeature of diff.add) {
            const cloned: GeoJSON.Feature = {
                ...rawFeature,
                properties: rawFeature.properties
                    ? { ...rawFeature.properties }
                    : {},
            };
            if (cloned.id !== undefined && existingIndexById.has(cloned.id)) {
                const idx = existingIndexById.get(cloned.id);
                if (idx !== undefined) {
                    collection.features[idx] = cloned;
                }
            } else {
                if (cloned.id !== undefined) {
                    existingIndexById.set(
                        cloned.id,
                        collection.features.length,
                    );
                }
                collection.features.push(cloned);
            }
        }
    }

    if (diff.update && diff.update.length > 0) {
        const featureById = new Map<string | number, GeoJSON.Feature>();
        for (const f of collection.features) {
            if (f.id !== undefined) {
                featureById.set(f.id, f);
            } else if (f.properties?.id !== undefined) {
                featureById.set(f.properties.id as string | number, f);
            }
        }

        for (const patch of diff.update) {
            const target = featureById.get(patch.id);
            if (!target) continue;
            if (patch.newGeometry) {
                target.geometry = patch.newGeometry;
            }
            if (patch.removeAllProperties) {
                target.properties = {};
            }
            if (patch.removeProperties && target.properties) {
                for (const key of patch.removeProperties) {
                    delete target.properties[key];
                }
            }
            if (patch.addOrUpdateProperties) {
                if (!target.properties) {
                    target.properties = {};
                }
                for (const entry of patch.addOrUpdateProperties) {
                    const nextVal: unknown = entry.value;
                    target.properties[entry.key] = nextVal;
                }
            }
        }
    }
}

/**
 * Compute a composite key for tracking `feature-state` entries by `(sourceId, sourceLayer)`.
 *
 * @param sourceId MapLibre source ID.
 * @param sourceLayer Optional vector tile source-layer name.
 * @returns Deterministic composite map key.
 */
function featureStateBucketKey(sourceId: string, sourceLayer?: string): string {
    return sourceLayer ? `${sourceId}\0${sourceLayer}` : sourceId;
}

/**
 * Coerce a {@link GeoLatLngBounds} or {@link LatLngBoundsInput} into a {@link GeoLatLngBounds}.
 *
 * @param input Bounds instance, bounds-like object, or array of points.
 * @returns Validated {@link GeoLatLngBounds}.
 */
function toGeoBounds(
    input: GeoLatLngBounds | LatLngBoundsInput,
): GeoLatLngBounds {
    if (input instanceof GeoLatLngBounds) {
        return input;
    }
    const b = new GeoLatLngBounds();
    b.extend(input);
    return b;
}

/**
 * Sole MapLibre GL JS v5 host orchestrating camera transforms, persistent
 * basemap swaps, eviction-safe declarative overlays, `SpriteAtlas` integration,
 * `ResizeObserver` layout sync, and `WebGLContextPool` lifecycle.
 */
export class MapEngine implements WebGLPoolClient {
    /** Unique pool client identifier for this map engine instance. */
    public readonly id: string;
    /** Whether this engine belongs to an embedded map eligible for lazy mounting. */
    public readonly isEmbedded: boolean;

    private readonly containerEl: HTMLElement;
    private readonly pool: WebGLContextPool;
    private readonly mapFactory: MapEngineFactory;
    private readonly spriteAtlas: SpriteAtlas;
    private readonly ownsSpriteAtlas: boolean;
    private readonly customTransformRequest?: RequestTransformFunction;
    private readonly onError?: (error: Error) => void;
    private offlineOnly: boolean;
    private offlineGuardTransformRequest: RequestTransformFunction | null =
        null;

    private glHostEl: HTMLDivElement | null = null;
    private snapshotImgEl: HTMLImageElement | null = null;
    private glMap: MapLibreEngineInstanceLike | null = null;

    private cachedCenter: GeoLatLng;
    private cachedZoom: number;
    private cachedBearing: number;
    private cachedPitch: number;
    private cachedBounds: GeoLatLngBounds = new GeoLatLngBounds();
    private minZoom: number;
    private maxZoom: number;
    private skipAnimations: boolean;
    private locked: boolean;

    private currentBasemap: BasemapLayerBundle | null = null;
    private activeBasemapSourceIds: string[] = [];
    private activeBasemapLayerIds: string[] = [];
    private activeBasemapLayerTypes = new Map<string, string>();
    private activeBasemapGlyphs: string | null = null;
    private activeBasemapSprites = new Map<string, string>();
    private isPersistentRootActive = false;
    private styleReady = false;
    private hybridOverlayOpacity = 1;

    private readonly overlaySources = new Map<string, SourceSpecification>();
    private readonly geoJsonDataStore = new Map<
        string,
        GeoJSON.FeatureCollection
    >();
    private readonly overlayLayers = new Map<string, RegisteredOverlayLayer>();
    private readonly featureStates = new Map<string, FeatureStateBucket>();
    private readonly controls = new Map<
        IControl,
        ControlPosition | undefined
    >();
    private readonly eventListeners: TrackedEventRegistration[] = [];

    private resizeObserver: ResizeObserver | null = null;
    private pendingResizeRafId: number | null = null;
    private rehydrateListener: (() => void) | null = null;
    private instanceStyleLoadHandler: (() => void) | null = null;
    private instanceErrorHandler: ((ev: unknown) => void) | null = null;
    private instanceContextLostHandler: ((ev: unknown) => void) | null = null;
    private instanceContextRestoredHandler: ((ev: unknown) => void) | null =
        null;
    private pendingContextRestoreStyleLoadHandler: (() => void) | null = null;
    private contextLost = false;
    private lastMountFailureAt = 0;
    private destroyed = false;

    /**
     * Construct and register a new {@link MapEngine} inside `options.container`.
     *
     * @param options Engine configuration, initial camera, basemap, and pool settings.
     */
    constructor(options: MapEngineOptions) {
        this.containerEl = options.container;
        this.id = options.id ?? `mv-map-engine-${nextMapEngineSeq++}`;
        this.isEmbedded = Boolean(options.isEmbedded);
        this.pool = options.pool ?? getSharedWebGLContextPool();
        this.customTransformRequest = options.transformRequest;
        this.offlineOnly = Boolean(options.offlineOnly);
        if (this.offlineOnly) {
            this.offlineGuardTransformRequest =
                createOfflineTransformRequest(true);
        }
        this.onError = options.onError;
        this.mapFactory =
            options.mapFactory ??
            ((mapOpts: MapOptions) =>
                adaptMapLibreMap(new maplibregl.Map(mapOpts)));

        this.cachedCenter = options.center
            ? GeoLatLng.from(options.center)
            : new GeoLatLng(0, 0);
        this.cachedZoom =
            typeof options.zoom === 'number' && Number.isFinite(options.zoom)
                ? options.zoom
                : 2;
        this.cachedBearing =
            typeof options.bearing === 'number' &&
            Number.isFinite(options.bearing)
                ? options.bearing
                : 0;
        this.cachedPitch =
            typeof options.pitch === 'number' && Number.isFinite(options.pitch)
                ? options.pitch
                : 0;
        this.minZoom = options.minZoom ?? DEFAULT_MIN_CANONICAL_ZOOM;
        this.maxZoom =
            options.maxZoom ??
            options.initialBasemap?.maxZoom ??
            DEFAULT_MAX_CANONICAL_ZOOM;
        this.skipAnimations = Boolean(options.skipAnimations);
        this.locked = Boolean(options.locked);
        this.currentBasemap = options.initialBasemap ?? null;

        const ownerDoc = this.getOwnerDocument();
        if (options.spriteAtlas) {
            this.spriteAtlas = options.spriteAtlas;
            this.ownsSpriteAtlas = false;
        } else {
            this.spriteAtlas = new SpriteAtlas({
                doc: ownerDoc,
                pixelRatio: this.resolvePixelRatio(),
                ...options.spriteAtlasOptions,
            });
            this.ownsSpriteAtlas = true;
        }

        ensureVectorProtocolsRegistered();
        this.initDomShell();
        this.setupResizeObserver();
        this.setupRehydrateListeners();

        if (this.isEmbedded) {
            this.pool.registerAndObserve(this);
        } else {
            this.pool.acquire(this);
        }
    }

    // ========================================================================
    // WebGLPoolClient Implementation (Technique #8)
    // ========================================================================

    /**
     * Return the DOM container element observed by {@link WebGLContextPool}.
     *
     * @returns Container element, or `null` once destroyed.
     */
    public getContainerElement(): HTMLElement | null {
        return this.destroyed ? null : this.containerEl;
    }

    /**
     * Return `true` when this engine currently owns a mounted MapLibre GL WebGL context.
     *
     * @returns `true` if live WebGL is active; `false` when evicted or destroyed.
     */
    public isWebGLActive(): boolean {
        return !this.destroyed && this.glMap !== null && !this.contextLost;
    }

    /**
     * Mount (or transparently rehydrate) the MapLibre GL v5 WebGL instance,
     * restoring cached camera coordinates, basemap, overlays, custom layers,
     * feature states, controls, and event listeners.
     */
    public mountWebGL(): void {
        if (this.destroyed || this.glMap !== null) {
            return;
        }

        const host = this.createOwnedElement('div');
        host.className = 'mv-map-engine-gl';
        this.containerEl.appendChild(host);
        this.glHostEl = host;

        const basemap = this.currentBasemap;
        const isFullStyle = basemap?.mode === 'full-style';
        const initialStyle = isFullStyle
            ? buildFullStyleArgument(basemap)
            : buildPersistentRootStyle(
                  basemap?.backgroundColor ?? DEFAULT_BACKGROUND_COLOR,
                  basemap,
              );

        this.isPersistentRootActive = !isFullStyle;
        this.styleReady = false;
        if (basemap && !isFullStyle) {
            this.recordBasemapTracking(basemap);
        } else if (basemap && isFullStyle) {
            this.recordBasemapTracking(basemap);
        } else {
            this.clearBasemapTracking();
        }

        try {
            const mapOpts: MapOptions = {
                container: host,
                style: initialStyle,
                center: this.cachedCenter.toLngLat(),
                zoom: canonicalZoomToMapLibre(this.cachedZoom),
                bearing: this.cachedBearing,
                pitch: this.cachedPitch,
                minZoom: canonicalZoomToMapLibre(this.minZoom),
                maxZoom: canonicalZoomToMapLibre(this.maxZoom),
                pixelRatio: this.resolvePixelRatio(),
                interactive: !this.locked,
                attributionControl: false,
                canvasContextAttributes: {
                    preserveDrawingBuffer: false,
                    antialias: true,
                },
                transformRequest: this.handleTransformRequest,
            };

            const instance = this.mapFactory(mapOpts);
            this.glMap = instance;
            this.contextLost = false;

            // Attach SpriteAtlas for SDF pins and lazy `styleimagemissing` synthesis
            this.spriteAtlas.attachToMap(instance);

            // Sync camera cache on user/programmatic movement
            instance.on('move', this.handleCameraSync);
            instance.on('moveend', this.handleCameraSync);
            instance.on('zoomend', this.handleCameraSync);

            // Rehydrate overlays deterministically on every `style.load`
            this.instanceStyleLoadHandler = () => {
                if (this.glMap === instance && !this.destroyed) {
                    this.handleStyleLoad(instance);
                }
            };
            instance.on('style.load', this.instanceStyleLoadHandler);

            // Recover custom WebGL layers, SpriteAtlas SDF sprites, and pool slots on WebGL context loss/restore
            this.instanceContextLostHandler = () => {
                if (this.glMap !== instance || this.destroyed) return;
                this.handleWebGLContextLost();
            };
            this.instanceContextRestoredHandler = () => {
                if (this.glMap !== instance || this.destroyed) return;
                this.handleWebGLContextRestored(instance);
            };
            instance.on('webglcontextlost', this.instanceContextLostHandler);
            instance.on(
                'webglcontextrestored',
                this.instanceContextRestoredHandler,
            );

            // Forward runtime map errors cleanly
            this.instanceErrorHandler = (ev: unknown) => {
                if (this.glMap !== instance || this.destroyed) return;
                const maybeErr = (ev as { error?: unknown } | undefined)?.error;
                if (maybeErr) {
                    const error =
                        maybeErr instanceof Error
                            ? maybeErr
                            : new Error(
                                  typeof maybeErr === 'string'
                                      ? maybeErr
                                      : 'MapLibre runtime error',
                              );
                    logWarn(
                        'engine:map',
                        `MapEngine "${this.id}" runtime error`,
                        error.message,
                    );
                    this.onError?.(error);
                }
            };
            instance.on('error', this.instanceErrorHandler);

            // Hide eviction snapshot once the first real WebGL frame settles
            if (typeof instance.once === 'function') {
                instance.once('idle', () => {
                    if (this.glMap === instance && !this.destroyed) {
                        this.hideAndClearSnapshot();
                    }
                });
            } else {
                this.hideAndClearSnapshot();
            }

            // Re-attach registered controls and user event listeners
            for (const [ctrl, pos] of this.controls.entries()) {
                instance.addControl(ctrl, pos);
            }
            for (const reg of this.eventListeners) {
                if (reg.layerId) {
                    instance.on(reg.event, reg.layerId, reg.handler);
                } else {
                    instance.on(reg.event, reg.handler);
                }
            }

            this.applyLockedState(instance);

            // If the MapLibre instance reports the initial style is already loaded synchronously
            // (e.g., synchronous mock in tests), rehydrate overlays immediately.
            if (instance.isStyleLoaded?.() && !this.styleReady) {
                this.handleStyleLoad(instance);
            }
        } catch (err) {
            this.lastMountFailureAt = Date.now();
            this.teardownMapLibreInstance();
            this.hideAndClearSnapshot();
            const error = err instanceof Error ? err : new Error(String(err));
            logError(
                'engine:map',
                `Failed to mount MapLibre GL MapEngine "${this.id}"`,
                error,
            );
            this.onError?.(error);
        }
    }

    /**
     * Evict the live WebGL context to conserve GPU memory, optionally capturing
     * a synchronous PNG snapshot into the placeholder `<img>` before removing
     * the MapLibre instance.
     *
     * While evicted, all public camera and overlay methods continue operating
     * safely against logical state without throwing.
     *
     * @param captureSnapshot Whether to capture a PNG canvas snapshot before teardown (default `true`).
     * @returns Captured PNG data URL, or `null` when skipped or unavailable.
     */
    public evictWebGL(captureSnapshot: boolean = true): string | null {
        if (!this.glMap) {
            return null;
        }

        // Persist latest camera state before releasing WebGL
        this.snapshotCameraState(this.glMap);

        let snapshotUrl: string | null = null;
        if (captureSnapshot) {
            snapshotUrl = this.captureCanvasSnapshot(this.glMap);
        }

        this.teardownMapLibreInstance();

        if (snapshotUrl && this.snapshotImgEl) {
            this.snapshotImgEl.src = snapshotUrl;
            this.snapshotImgEl.classList.remove('mv-hidden');
        } else {
            this.hideAndClearSnapshot();
        }

        return snapshotUrl;
    }

    // ========================================================================
    // Technique #1 — Persistent Root Style Basemap Switching & Hybrid Opacity
    // ========================================================================

    /**
     * Switch the active basemap bundle using either Technique #1 in-place swapping
     * or full-style replacement with deterministic overlay rehydration.
     *
     * ### Persistent-Swap vs. Full-Style Contract
     * - **`mode: 'persistent-swap'`** (raster, PMTiles, hybrid, offline styles):
     *   When the persistent root style is active (`mv-overlay-anchor` exists) and
     *   any changed style-level `glyphs` or `sprite` sheets can be synchronized in
     *   place (`setGlyphs`, `addSprite`, `removeSprite`), removes ONLY the previously
     *   tracked basemap layers and sources, updates `mv-base-bg`, and inserts the new
     *   basemap layers beneath `mv-overlay-anchor` with **zero `setStyle()` calls**,
     *   zero canvas flicker, zero overlay re-tiling, and zero `SpriteAtlas` image
     *   invalidation. String basemap sprites are isolated under {@link BASEMAP_SPRITE_ID}
     *   (`'default'`) so `removeSprite('default')` never deletes runtime `addImage()` sprites.
     * - **`mode: 'full-style'`** (remote MapLibre style JSON, or transitioning back
     *   from a full style to the persistent root, or when in-place glyph/sprite sync
     *   APIs are unavailable): marks `styleReady = false`, invokes `glMap.setStyle(...)`,
     *   and deterministically rehydrates `mv-overlay-anchor`, built-in SDF sprites,
     *   every `OverlayRegistry` source/layer/custom-layer, paint/layout/filter overrides,
     *   and GPU `feature-state` entries on `'style.load'`.
     * - **While evicted (`glMap === null`)**: stores `bundle` and updates `maxZoom`
     *   against logical state without throwing; the next {@link mountWebGL} mounts
     *   directly with `bundle`.
     *
     * @param bundle Target basemap layer bundle.
     */
    public setBasemap(bundle: BasemapLayerBundle): void {
        if (this.destroyed) return;
        this.currentBasemap = bundle;
        if (
            typeof bundle.maxZoom === 'number' &&
            Number.isFinite(bundle.maxZoom)
        ) {
            this.maxZoom = bundle.maxZoom;
            if (this.glMap && typeof this.glMap.setMaxZoom === 'function') {
                this.glMap.setMaxZoom(canonicalZoomToMapLibre(this.maxZoom));
            }
        }

        const glMap = this.glMap;
        if (!glMap) {
            return;
        }

        if (
            bundle.mode === 'persistent-swap' &&
            this.isPersistentRootActive &&
            this.hasOverlayAnchor(glMap)
        ) {
            const nextGlyphs = bundle.glyphs?.trim() || null;
            const glyphsChanged = nextGlyphs !== this.activeBasemapGlyphs;
            const canSyncGlyphsInPlace =
                !glyphsChanged || typeof glMap.setGlyphs === 'function';
            const nextSprites = normalizeBasemapSprites(bundle.sprite);
            const spritesChanged = !areBasemapSpriteMapsEqual(
                this.activeBasemapSprites,
                nextSprites,
            );
            const canSyncSpritesInPlace =
                !spritesChanged ||
                (typeof glMap.addSprite === 'function' &&
                    typeof glMap.removeSprite === 'function');

            if (canSyncGlyphsInPlace && canSyncSpritesInPlace) {
                // Technique #1: Zero-flicker in-place swap below mv-overlay-anchor
                for (
                    let i = this.activeBasemapLayerIds.length - 1;
                    i >= 0;
                    i--
                ) {
                    const layerId = this.activeBasemapLayerIds[i];
                    if (glMap.getLayer(layerId)) {
                        glMap.removeLayer(layerId);
                    }
                }
                for (const srcId of this.activeBasemapSourceIds) {
                    if (glMap.getSource(srcId)) {
                        glMap.removeSource(srcId);
                    }
                }

                // Sync style-level glyphs before mounting new symbol layers
                if (glyphsChanged) {
                    glMap.setGlyphs?.(nextGlyphs);
                }

                // Sync style-level basemap sprite sheets without touching SpriteAtlas addImage() sprites
                if (spritesChanged) {
                    if (typeof glMap.removeSprite === 'function') {
                        for (const [
                            spriteId,
                            oldUrl,
                        ] of this.activeBasemapSprites.entries()) {
                            if (
                                !nextSprites.has(spriteId) ||
                                nextSprites.get(spriteId) !== oldUrl
                            ) {
                                glMap.removeSprite(spriteId);
                            }
                        }
                    }
                    if (typeof glMap.addSprite === 'function') {
                        for (const [
                            spriteId,
                            nextUrl,
                        ] of nextSprites.entries()) {
                            if (
                                this.activeBasemapSprites.get(spriteId) !==
                                nextUrl
                            ) {
                                glMap.addSprite(spriteId, nextUrl);
                            }
                        }
                    }
                }

                if (glMap.getLayer(BASE_BG_LAYER_ID)) {
                    glMap.setPaintProperty(
                        BASE_BG_LAYER_ID,
                        'background-color',
                        bundle.backgroundColor,
                    );
                }

                for (const [srcId, srcSpec] of Object.entries(bundle.sources)) {
                    if (!glMap.getSource(srcId)) {
                        glMap.addSource(srcId, srcSpec);
                    }
                }
                for (const layerSpec of bundle.layers) {
                    if (!glMap.getLayer(layerSpec.id)) {
                        glMap.addLayer(layerSpec, OVERLAY_ANCHOR_LAYER_ID);
                    }
                }

                this.recordBasemapTracking(bundle);
                if (this.hybridOverlayOpacity < 1) {
                    this.applyHybridOverlayOpacity(
                        glMap,
                        this.hybridOverlayOpacity,
                    );
                }
                return;
            }
        }

        // Full-style swap or returning from a full style to a persistent root
        this.styleReady = false;
        if (bundle.mode === 'persistent-swap') {
            this.isPersistentRootActive = true;
            this.recordBasemapTracking(bundle);
            const rootStyle = buildPersistentRootStyle(
                bundle.backgroundColor,
                bundle,
            );
            glMap.setStyle(rootStyle);
        } else {
            this.isPersistentRootActive = false;
            this.recordBasemapTracking(bundle);
            glMap.setStyle(buildFullStyleArgument(bundle));
        }

        if (glMap.isStyleLoaded?.() && !this.styleReady) {
            this.handleStyleLoad(glMap);
        }
    }

    /**
     * Smoothly adjust hybrid raster/vector overlay opacity in place without
     * triggering any style reload.
     *
     * @param opacity Opacity value clamped to `[0, 1]`.
     */
    public setHybridOverlayOpacity(opacity: number): void {
        const clamped = Number.isFinite(opacity)
            ? Math.min(1, Math.max(0, opacity))
            : 1;
        this.hybridOverlayOpacity = clamped;
        if (this.glMap && this.styleReady) {
            this.applyHybridOverlayOpacity(this.glMap, clamped);
        }
    }

    /**
     * Return the active basemap bundle currently configured on this engine.
     *
     * @returns Current {@link BasemapLayerBundle}, or `null` if none has been set.
     */
    public getCurrentBasemap(): BasemapLayerBundle | null {
        return this.currentBasemap;
    }

    // ========================================================================
    // Technique #2 — Canonical 256 px Camera API
    // ========================================================================

    /**
     * Return the current map center as a {@link GeoLatLng}.
     * Safe to call while WebGL is evicted (returns cached logical center).
     *
     * @returns Current geographic center.
     */
    public getCenter(): GeoLatLng {
        if (this.glMap) {
            const c = this.glMap.getCenter();
            this.cachedCenter = new GeoLatLng(c.lat, c.lng);
        }
        return this.cachedCenter.clone();
    }

    /**
     * Return the current zoom level in canonical 256 px tile coordinates.
     * Safe to call while WebGL is evicted (returns cached logical zoom).
     *
     * @returns Canonical 256 px zoom level.
     */
    public getZoom(): number {
        if (this.glMap) {
            this.cachedZoom = mapLibreZoomToCanonical(this.glMap.getZoom());
        }
        return this.cachedZoom;
    }

    /**
     * Return the current geographic viewport bounds as a {@link GeoLatLngBounds}.
     * Safe to call while WebGL is evicted (returns last cached bounds).
     *
     * @returns Current geographic bounds.
     */
    public getBounds(): GeoLatLngBounds {
        if (this.glMap) {
            const b = this.glMap.getBounds();
            this.cachedBounds = new GeoLatLngBounds(
                new GeoLatLng(b.getSouth(), b.getWest()),
                new GeoLatLng(b.getNorth(), b.getEast()),
            );
        }
        return this.cachedBounds.isValid()
            ? new GeoLatLngBounds(
                  this.cachedBounds.getSouthWest(),
                  this.cachedBounds.getNorthEast(),
              )
            : new GeoLatLngBounds(this.cachedCenter, this.cachedCenter);
    }

    /**
     * Return the current camera bearing in degrees clockwise from north.
     *
     * @returns Camera bearing in degrees.
     */
    public getBearing(): number {
        if (this.glMap) {
            this.cachedBearing = this.glMap.getBearing();
        }
        return this.cachedBearing;
    }

    /**
     * Return the current camera pitch (tilt) in degrees (`0` = straight down).
     *
     * @returns Camera pitch in degrees.
     */
    public getPitch(): number {
        if (this.glMap) {
            this.cachedPitch = this.glMap.getPitch();
        }
        return this.cachedPitch;
    }

    /**
     * Move the camera to `center` and canonical 256 px `zoom`.
     * Uses `jumpTo` by default (or whenever reduced motion / `skipAnimations` is active),
     * and `easeTo` when `opts.animate === true` and animations are allowed.
     *
     * @param center Target map center.
     * @param zoom Target canonical 256 px zoom level.
     * @param opts Optional animation, bearing, pitch, and padding overrides.
     */
    public setView(
        center: LatLngInput,
        zoom: number,
        opts?: CameraAnimationOptions,
    ): void {
        const targetCenter = GeoLatLng.from(center);
        const targetZoom = this.clampCanonicalZoom(zoom);
        this.cachedCenter = targetCenter.clone();
        this.cachedZoom = targetZoom;
        if (opts?.bearing !== undefined) this.cachedBearing = opts.bearing;
        if (opts?.pitch !== undefined) this.cachedPitch = opts.pitch;

        if (!this.glMap) return;

        const payload = {
            center: targetCenter.toLngLat(),
            zoom: canonicalZoomToMapLibre(targetZoom),
            ...(opts?.bearing !== undefined ? { bearing: opts.bearing } : {}),
            ...(opts?.pitch !== undefined ? { pitch: opts.pitch } : {}),
            ...(opts?.padding !== undefined ? { padding: opts.padding } : {}),
        };

        if (
            opts?.animate === true &&
            !this.shouldSkipAnimations(opts.animate)
        ) {
            this.glMap.easeTo({
                ...payload,
                ...(opts.duration !== undefined
                    ? { duration: opts.duration }
                    : {}),
                ...(opts.easing ? { easing: opts.easing } : {}),
            });
        } else {
            this.glMap.jumpTo(payload);
        }
    }

    /**
     * Smoothly fly the camera to `center` and canonical 256 px `zoom`,
     * automatically falling back to `jumpTo` when `skipAnimations`, `opts.animate === false`,
     * or `prefers-reduced-motion: reduce` is active.
     *
     * @param center Target map center.
     * @param zoom Target canonical 256 px zoom level.
     * @param opts Optional animation, bearing, pitch, and padding overrides.
     */
    public flyTo(
        center: LatLngInput,
        zoom: number,
        opts?: CameraAnimationOptions,
    ): void {
        const targetCenter = GeoLatLng.from(center);
        const targetZoom = this.clampCanonicalZoom(zoom);
        this.cachedCenter = targetCenter.clone();
        this.cachedZoom = targetZoom;
        if (opts?.bearing !== undefined) this.cachedBearing = opts.bearing;
        if (opts?.pitch !== undefined) this.cachedPitch = opts.pitch;

        if (!this.glMap) return;

        const payload = {
            center: targetCenter.toLngLat(),
            zoom: canonicalZoomToMapLibre(targetZoom),
            ...(opts?.bearing !== undefined ? { bearing: opts.bearing } : {}),
            ...(opts?.pitch !== undefined ? { pitch: opts.pitch } : {}),
            ...(opts?.padding !== undefined ? { padding: opts.padding } : {}),
        };

        if (this.shouldSkipAnimations(opts?.animate)) {
            this.glMap.jumpTo(payload);
        } else {
            this.glMap.flyTo({
                ...payload,
                ...(opts?.duration !== undefined
                    ? { duration: opts.duration }
                    : {}),
                ...(opts?.easing ? { easing: opts.easing } : {}),
            });
        }
    }

    /**
     * Smoothly ease camera parameters (converting canonical 256 px `zoom` to
     * MapLibre 512 px zoom), falling back to `jumpTo` under reduced motion or `skipAnimations`.
     *
     * @param opts Target camera parameters and optional animation timing.
     */
    public easeTo(opts: EngineCameraOptions): void {
        const nextCenter = opts.center
            ? GeoLatLng.from(opts.center)
            : undefined;
        const nextZoom =
            opts.zoom !== undefined
                ? this.clampCanonicalZoom(opts.zoom)
                : undefined;

        if (nextCenter) this.cachedCenter = nextCenter.clone();
        if (nextZoom !== undefined) this.cachedZoom = nextZoom;
        if (opts.bearing !== undefined) this.cachedBearing = opts.bearing;
        if (opts.pitch !== undefined) this.cachedPitch = opts.pitch;

        if (!this.glMap) return;

        const payload = {
            ...(nextCenter ? { center: nextCenter.toLngLat() } : {}),
            ...(nextZoom !== undefined
                ? { zoom: canonicalZoomToMapLibre(nextZoom) }
                : {}),
            ...(opts.bearing !== undefined ? { bearing: opts.bearing } : {}),
            ...(opts.pitch !== undefined ? { pitch: opts.pitch } : {}),
            ...(opts.padding !== undefined ? { padding: opts.padding } : {}),
        };

        if (this.shouldSkipAnimations(opts.animate)) {
            this.glMap.jumpTo(payload);
        } else {
            this.glMap.easeTo({
                ...payload,
                ...(opts.duration !== undefined
                    ? { duration: opts.duration }
                    : {}),
                ...(opts.easing ? { easing: opts.easing } : {}),
            });
        }
    }

    /**
     * Immediately jump camera parameters without animation.
     *
     * @param opts Target camera parameters (canonical 256 px `zoom`).
     */
    public jumpTo(opts: EngineCameraOptions): void {
        const nextCenter = opts.center
            ? GeoLatLng.from(opts.center)
            : undefined;
        const nextZoom =
            opts.zoom !== undefined
                ? this.clampCanonicalZoom(opts.zoom)
                : undefined;

        if (nextCenter) this.cachedCenter = nextCenter.clone();
        if (nextZoom !== undefined) this.cachedZoom = nextZoom;
        if (opts.bearing !== undefined) this.cachedBearing = opts.bearing;
        if (opts.pitch !== undefined) this.cachedPitch = opts.pitch;

        if (!this.glMap) return;

        this.glMap.jumpTo({
            ...(nextCenter ? { center: nextCenter.toLngLat() } : {}),
            ...(nextZoom !== undefined
                ? { zoom: canonicalZoomToMapLibre(nextZoom) }
                : {}),
            ...(opts.bearing !== undefined ? { bearing: opts.bearing } : {}),
            ...(opts.pitch !== undefined ? { pitch: opts.pitch } : {}),
            ...(opts.padding !== undefined ? { padding: opts.padding } : {}),
        });
    }

    /**
     * Fit the camera to enclose `bounds`, converting `opts.maxZoom` from
     * canonical 256 px zoom to MapLibre 512 px zoom and honoring reduced motion.
     *
     * @param bounds Geographic bounding box to frame.
     * @param opts Optional padding, max canonical zoom, and animation controls.
     */
    public fitBounds(
        bounds: GeoLatLngBounds | LatLngBoundsInput,
        opts?: EngineFitBoundsOptions,
    ): void {
        const resolved = toGeoBounds(bounds);
        if (!resolved.isValid()) {
            return;
        }
        this.cachedBounds = resolved;
        this.cachedCenter = resolved.getCenter();
        if (opts?.bearing !== undefined) this.cachedBearing = opts.bearing;
        if (opts?.pitch !== undefined) this.cachedPitch = opts.pitch;

        if (!this.glMap) return;

        const skipAnim = this.shouldSkipAnimations(opts?.animate);
        const effectiveDuration = skipAnim ? 0 : opts?.duration;
        this.glMap.fitBounds(resolved.toMapLibreBounds(), {
            ...(opts?.padding !== undefined ? { padding: opts.padding } : {}),
            ...(opts?.maxZoom !== undefined
                ? { maxZoom: canonicalZoomToMapLibre(opts.maxZoom) }
                : {}),
            ...(opts?.linear !== undefined ? { linear: opts.linear } : {}),
            ...(opts?.bearing !== undefined ? { bearing: opts.bearing } : {}),
            ...(opts?.pitch !== undefined ? { pitch: opts.pitch } : {}),
            animate: !skipAnim,
            ...(skipAnim
                ? { duration: 0 }
                : opts?.duration !== undefined
                  ? { duration: opts.duration }
                  : {}),
        });
        if (skipAnim || effectiveDuration === 0) {
            this.snapshotCameraState(this.glMap);
        }
    }

    /**
     * Increment canonical zoom by `delta` (default `1`).
     *
     * @param delta Zoom step delta (default `1`).
     * @param opts Optional animation overrides.
     */
    public zoomIn(delta: number = 1, opts?: CameraAnimationOptions): void {
        const step = Number.isFinite(delta) ? delta : 1;
        this.easeTo({
            zoom: this.clampCanonicalZoom(this.getZoom() + step),
            ...opts,
        });
    }

    /**
     * Decrement canonical zoom by `delta` (default `1`).
     *
     * @param delta Zoom step delta (default `1`).
     * @param opts Optional animation overrides.
     */
    public zoomOut(delta: number = 1, opts?: CameraAnimationOptions): void {
        const step = Number.isFinite(delta) ? delta : 1;
        this.easeTo({
            zoom: this.clampCanonicalZoom(this.getZoom() - step),
            ...opts,
        });
    }

    /**
     * Reset map orientation to north-up (`bearing: 0`) and flat top-down (`pitch: 0`).
     *
     * @param opts Optional animation overrides.
     */
    public resetNorthPitch(opts?: CameraAnimationOptions): void {
        this.easeTo({ bearing: 0, pitch: 0, ...opts });
    }

    /**
     * Update whether smooth animations should be skipped at runtime.
     *
     * @param skip When `true`, forces immediate `jumpTo` transitions.
     */
    public setSkipAnimations(skip: boolean): void {
        this.skipAnimations = Boolean(skip);
    }

    // ========================================================================
    // Declarative OverlayRegistry (Eviction-Safe + Style-Swap-Safe)
    // ========================================================================

    /**
     * Register or update a declarative overlay source in `OverlayRegistry`.
     * Automatically applied to the live map when mounted and rehydrated after
     * full-style swaps or WebGL context eviction.
     *
     * @param id Unique source identifier.
     * @param spec MapLibre source specification.
     */
    public setOverlaySource(id: string, spec: SourceSpecification): void {
        if (this.destroyed) return;

        if (spec.type === 'geojson') {
            const fc = normalizeGeoJsonToCollection(spec.data);
            this.geoJsonDataStore.set(id, fc);
            this.overlaySources.set(id, {
                ...spec,
                data: typeof spec.data === 'string' ? spec.data : fc,
            });
        } else {
            this.geoJsonDataStore.delete(id);
            this.overlaySources.set(id, spec);
        }

        const glMap = this.glMap;
        if (!glMap || !this.styleReady) return;

        const existing = glMap.getSource(id) as GeoJSONSourceLike | undefined;
        if (existing) {
            if (
                spec.type === 'geojson' &&
                typeof existing.setData === 'function'
            ) {
                const stored = this.overlaySources.get(id) as
                    | { data: GeoJSON.GeoJSON | string }
                    | undefined;
                if (stored) {
                    existing.setData(stored.data);
                }
            }
            return;
        }
        glMap.addSource(id, this.overlaySources.get(id) ?? spec);
    }

    /**
     * Remove an overlay source from `OverlayRegistry` and the active MapLibre style.
     *
     * @param id Source identifier to remove.
     */
    public removeOverlaySource(id: string): void {
        this.overlaySources.delete(id);
        this.geoJsonDataStore.delete(id);
        for (const [key, bucket] of this.featureStates.entries()) {
            if (bucket.sourceId === id) {
                this.featureStates.delete(key);
            }
        }
        if (this.glMap && this.styleReady && this.glMap.getSource(id)) {
            this.glMap.removeSource(id);
        }
    }

    /**
     * Replace the GeoJSON payload of overlay source `id` (creating a default
     * GeoJSON source entry if `id` was not previously registered).
     *
     * @param id Target GeoJSON source identifier.
     * @param data Replacement GeoJSON `FeatureCollection`, `Feature`, or `Geometry`.
     */
    public setGeoJsonData(id: string, data: GeoJSON.GeoJSON): void {
        if (this.destroyed) return;
        const fc = normalizeGeoJsonToCollection(data);
        this.geoJsonDataStore.set(id, fc);

        const existingSpec = this.overlaySources.get(id);
        if (existingSpec && existingSpec.type === 'geojson') {
            this.overlaySources.set(id, { ...existingSpec, data: fc });
        } else {
            this.overlaySources.set(id, { type: 'geojson', data: fc });
        }

        const glMap = this.glMap;
        if (!glMap || !this.styleReady) return;

        const liveSource = glMap.getSource(id) as GeoJSONSourceLike | undefined;
        if (liveSource && typeof liveSource.setData === 'function') {
            liveSource.setData(fc);
        } else if (!liveSource) {
            const spec = this.overlaySources.get(id);
            if (spec) {
                glMap.addSource(id, spec);
            }
        }
    }

    /**
     * Technique #4 — Apply an incremental MapLibre v5 {@link GeoJSONSourceDiff}
     * (`add`, `update`, `remove`, `removeAll`) to overlay source `id` without
     * re-serializing the full collection. Mirrors the diff into `OverlayRegistry`
     * so eviction or style-swap rehydration reproduces the exact post-diff state.
     *
     * @param id Target GeoJSON source identifier.
     * @param diff Incremental feature diff payload.
     */
    public updateGeoJsonData(id: string, diff: GeoJSONSourceDiff): void {
        if (this.destroyed) return;

        let fc = this.geoJsonDataStore.get(id);
        if (!fc) {
            fc = { type: 'FeatureCollection', features: [] };
            this.geoJsonDataStore.set(id, fc);
        }
        applyGeoJsonDiffToCollection(fc, diff);

        const existingSpec = this.overlaySources.get(id);
        if (existingSpec && existingSpec.type === 'geojson') {
            this.overlaySources.set(id, { ...existingSpec, data: fc });
        } else {
            this.overlaySources.set(id, { type: 'geojson', data: fc });
        }

        const glMap = this.glMap;
        if (!glMap || !this.styleReady) return;

        const liveSource = glMap.getSource(id) as GeoJSONSourceLike | undefined;
        if (liveSource && typeof liveSource.updateData === 'function') {
            liveSource.updateData(diff);
        } else if (liveSource && typeof liveSource.setData === 'function') {
            liveSource.setData(fc);
        } else if (!liveSource) {
            const spec = this.overlaySources.get(id);
            if (spec) {
                glMap.addSource(id, spec);
            }
        }
    }

    /**
     * Return a shallow copy of the logical GeoJSON `FeatureCollection` tracked
     * for overlay source `id` (useful for diagnostics and tests).
     *
     * @param id GeoJSON source identifier.
     * @returns Stored `FeatureCollection`, or `undefined` if not tracked.
     */
    public getTrackedGeoJsonData(
        id: string,
    ): GeoJSON.FeatureCollection | undefined {
        const fc = this.geoJsonDataStore.get(id);
        return fc
            ? { type: 'FeatureCollection', features: fc.features.slice() }
            : undefined;
    }

    /**
     * Register (or replace) a declarative overlay layer (standard MapLibre layer
     * or `CustomLayerInterface` such as {@link ProceduralHatchLayer}) in `OverlayRegistry`.
     *
     * @param layerSpec MapLibre layer specification or custom WebGL layer.
     * @param beforeId Optional layer ID to insert this overlay beneath.
     */
    public addOverlayLayer(
        layerSpec: LayerSpecification | CustomLayerInterface,
        beforeId?: string,
    ): void {
        if (this.destroyed) return;

        const record: RegisteredOverlayLayer = {
            spec: layerSpec,
            beforeId,
            paintOverrides: new Map(),
            layoutOverrides: new Map(),
            hasExplicitFilter: false,
        };
        this.overlayLayers.set(layerSpec.id, record);

        const glMap = this.glMap;
        if (!glMap || !this.styleReady) return;

        if (glMap.getLayer(layerSpec.id)) {
            glMap.removeLayer(layerSpec.id);
        }
        const resolvedBefore =
            beforeId && glMap.getLayer(beforeId) ? beforeId : undefined;
        glMap.addLayer(layerSpec, resolvedBefore);
    }

    /**
     * Remove an overlay layer from `OverlayRegistry` and the live MapLibre style.
     *
     * @param id Layer identifier to remove.
     */
    public removeOverlayLayer(id: string): void {
        this.overlayLayers.delete(id);
        if (this.glMap && this.styleReady && this.glMap.getLayer(id)) {
            this.glMap.removeLayer(id);
        }
    }

    /**
     * Toggle visibility (`'visible'` vs. `'none'`) for layer `id`.
     *
     * @param id Layer identifier.
     * @param visible Whether the layer should be rendered.
     */
    public setLayerVisibility(id: string, visible: boolean): void {
        this.setLayoutProperty(id, 'visibility', visible ? 'visible' : 'none');
    }

    /**
     * Update a paint property on `layerId` and record the override in `OverlayRegistry`
     * so it survives eviction and style swaps.
     *
     * @param layerId Target layer ID.
     * @param prop MapLibre paint property name.
     * @param value Paint property value or expression.
     */
    public setPaintProperty(
        layerId: string,
        prop: string,
        value: unknown,
    ): void {
        const record = this.overlayLayers.get(layerId);
        if (record) {
            record.paintOverrides.set(prop, value);
        }
        if (this.glMap && this.styleReady && this.glMap.getLayer(layerId)) {
            this.glMap.setPaintProperty(layerId, prop, value);
        }
    }

    /**
     * Update a layout property on `layerId` and record the override in `OverlayRegistry`
     * so it survives eviction and style swaps.
     *
     * @param layerId Target layer ID.
     * @param prop MapLibre layout property name.
     * @param value Layout property value or expression.
     */
    public setLayoutProperty(
        layerId: string,
        prop: string,
        value: unknown,
    ): void {
        const record = this.overlayLayers.get(layerId);
        if (record) {
            record.layoutOverrides.set(prop, value);
        }
        if (this.glMap && this.styleReady && this.glMap.getLayer(layerId)) {
            this.glMap.setLayoutProperty(layerId, prop, value);
        }
    }

    /**
     * Update the filter expression on `layerId` and record it in `OverlayRegistry`.
     *
     * @param layerId Target layer ID.
     * @param filter MapLibre filter expression, or `null` to clear.
     */
    public setFilter(
        layerId: string,
        filter: FilterSpecification | null,
    ): void {
        const record = this.overlayLayers.get(layerId);
        if (record) {
            record.filter = filter;
            record.hasExplicitFilter = true;
        }
        if (this.glMap && this.styleReady && this.glMap.getLayer(layerId)) {
            this.glMap.setFilter(layerId, filter);
        }
    }

    /**
     * Technique #5 — Set GPU `feature-state` for `(sourceId, featureId)` with
     * zero GeoJSON rebuilds, tracking active states in `OverlayRegistry` for
     * seamless style-swap and eviction rehydration.
     *
     * @param sourceId Target source identifier.
     * @param featureId Numeric or string feature ID.
     * @param state Key/value state properties to merge.
     * @param sourceLayer Optional vector tile source-layer name.
     */
    public setFeatureState(
        sourceId: string,
        featureId: string | number,
        state: Record<string, unknown>,
        sourceLayer?: string,
    ): void {
        if (this.destroyed) return;
        const normalizedId = String(featureId);
        const key = featureStateBucketKey(sourceId, sourceLayer);
        let bucket = this.featureStates.get(key);
        if (!bucket) {
            bucket = { sourceId, sourceLayer, states: new Map() };
            this.featureStates.set(key, bucket);
        }
        const prev = bucket.states.get(normalizedId) ?? {};
        bucket.states.set(normalizedId, { ...prev, ...state });

        if (this.glMap && this.styleReady && this.glMap.getSource(sourceId)) {
            this.glMap.setFeatureState(
                {
                    source: sourceId,
                    ...(sourceLayer ? { sourceLayer } : {}),
                    id: normalizedId,
                },
                state,
            );
        }
    }

    /**
     * Clear GPU `feature-state` for a whole source, a single feature, or one key,
     * keeping `OverlayRegistry` synchronized.
     *
     * @param sourceId Target source identifier.
     * @param featureId Optional feature ID (omit to clear all features in `sourceId`).
     * @param key Optional single state property key to remove.
     * @param sourceLayer Optional vector tile source-layer name.
     */
    public removeFeatureState(
        sourceId: string,
        featureId?: string | number,
        key?: string,
        sourceLayer?: string,
    ): void {
        const normalizedId =
            featureId !== undefined ? String(featureId) : undefined;
        const bucketKey = featureStateBucketKey(sourceId, sourceLayer);
        const bucket = this.featureStates.get(bucketKey);
        if (bucket) {
            if (normalizedId === undefined) {
                this.featureStates.delete(bucketKey);
            } else if (key === undefined) {
                bucket.states.delete(normalizedId);
                if (bucket.states.size === 0) {
                    this.featureStates.delete(bucketKey);
                }
            } else {
                const current = bucket.states.get(normalizedId);
                if (current) {
                    const next = { ...current };
                    delete next[key];
                    if (Object.keys(next).length === 0) {
                        bucket.states.delete(normalizedId);
                    } else {
                        bucket.states.set(normalizedId, next);
                    }
                    if (bucket.states.size === 0) {
                        this.featureStates.delete(bucketKey);
                    }
                }
            }
        }

        if (this.glMap && this.styleReady && this.glMap.getSource(sourceId)) {
            this.glMap.removeFeatureState(
                {
                    source: sourceId,
                    ...(sourceLayer ? { sourceLayer } : {}),
                    ...(normalizedId !== undefined ? { id: normalizedId } : {}),
                },
                key,
            );
        }
    }

    // ========================================================================
    // Controls, Events, Queries, Projection, Lock & Teardown
    // ========================================================================

    /**
     * Add a MapLibre `IControl` to the map (persisted across WebGL eviction/rehydration).
     *
     * @param ctrl MapLibre control instance.
     * @param pos Optional corner position.
     */
    public addControl(ctrl: IControl, pos?: ControlPosition): void {
        if (this.destroyed) return;
        this.controls.set(ctrl, pos);
        if (this.glMap) {
            this.glMap.addControl(ctrl, pos);
        }
    }

    /**
     * Remove a previously added MapLibre `IControl`.
     *
     * @param ctrl MapLibre control instance to remove.
     */
    public removeControl(ctrl: IControl): void {
        const existed = this.controls.delete(ctrl);
        if (this.glMap && existed) {
            try {
                this.glMap.removeControl(ctrl);
            } catch {
                // Ignore control teardown errors if already detached.
            }
        }
    }

    /**
     * Subscribe to a MapLibre map event or layer-scoped event (survives WebGL rehydration).
     *
     * @param event MapLibre event name (e.g. `'click'`, `'moveend'`, `'mousemove'`).
     * @param fnOrLayerId Listener callback, or layer ID when subscribing to a layer-scoped event.
     * @param fn Listener callback when `fnOrLayerId` is a layer ID.
     */
    public on(
        event: string,
        fnOrLayerId: string | MapEngineEventHandler,
        fn?: MapEngineEventHandler,
    ): void {
        if (this.destroyed) return;
        const layerId =
            typeof fnOrLayerId === 'string' ? fnOrLayerId : undefined;
        const handler = typeof fnOrLayerId === 'function' ? fnOrLayerId : fn;
        if (!handler) return;

        const alreadyExists = this.eventListeners.some(
            (r) =>
                r.event === event &&
                r.layerId === layerId &&
                r.handler === handler,
        );
        if (alreadyExists) return;

        this.eventListeners.push({ event, layerId, handler });
        if (this.glMap) {
            if (layerId) {
                this.glMap.on(event, layerId, handler);
            } else {
                this.glMap.on(event, handler);
            }
        }
    }

    /**
     * Unsubscribe a previously registered MapLibre map or layer-scoped event listener.
     *
     * @param event MapLibre event name.
     * @param fnOrLayerId Listener callback, or layer ID when unsubscribing a layer-scoped event.
     * @param fn Listener callback when `fnOrLayerId` is a layer ID.
     */
    public off(
        event: string,
        fnOrLayerId: string | MapEngineEventHandler,
        fn?: MapEngineEventHandler,
    ): void {
        const layerId =
            typeof fnOrLayerId === 'string' ? fnOrLayerId : undefined;
        const handler = typeof fnOrLayerId === 'function' ? fnOrLayerId : fn;
        if (!handler) return;

        for (let i = this.eventListeners.length - 1; i >= 0; i--) {
            const reg = this.eventListeners[i];
            if (
                reg.event === event &&
                reg.layerId === layerId &&
                reg.handler === handler
            ) {
                this.eventListeners.splice(i, 1);
            }
        }

        if (this.glMap) {
            if (layerId) {
                this.glMap.off(event, layerId, handler);
            } else {
                this.glMap.off(event, handler);
            }
        }
    }

    /**
     * Project a geographic coordinate to screen pixel coordinates relative to the container.
     * Returns `{ x: 0, y: 0 }` safely when WebGL is evicted.
     *
     * @param latLng Geographic coordinate to project.
     * @returns Screen pixel `{ x, y }`.
     */
    public project(latLng: LatLngInput): GeoPoint2D {
        if (!this.glMap) {
            return { x: 0, y: 0 };
        }
        const pt = this.glMap.project(GeoLatLng.from(latLng).toLngLat());
        return { x: pt.x, y: pt.y };
    }

    /**
     * Unproject a container pixel coordinate to a geographic {@link GeoLatLng}.
     * Returns the cached center safely when WebGL is evicted.
     *
     * @param pt Screen pixel coordinate (`{ x, y }` or `[x, y]`).
     * @returns Geographic {@link GeoLatLng}.
     */
    public unproject(pt: GeoPoint2D | [number, number]): GeoLatLng {
        if (!this.glMap) {
            return this.cachedCenter.clone();
        }
        const pointLike: [number, number] = Array.isArray(pt)
            ? [pt[0], pt[1]]
            : [pt.x, pt.y];
        const ll = this.glMap.unproject(pointLike);
        return new GeoLatLng(ll.lat, ll.lng);
    }

    /**
     * Query rendered vector/GeoJSON features at a screen point or bounding box.
     * Returns `[]` safely when WebGL is evicted.
     *
     * @param pointOrBox Optional screen point or `[minPoint, maxPoint]` query box.
     * @param opts Optional MapLibre query filter (`layers`, `filter`).
     * @returns Array of rendered `MapGeoJSONFeature` hits.
     */
    public queryRenderedFeatures(
        pointOrBox?: PointLike | [PointLike, PointLike],
        opts?: QueryRenderedFeaturesOptions,
    ): MapGeoJSONFeature[] {
        if (!this.glMap || !this.styleReady) {
            return [];
        }
        return this.glMap.queryRenderedFeatures(pointOrBox, opts);
    }

    /**
     * Enable or disable user pan/zoom/rotate/keyboard map interactions cleanly.
     *
     * @param locked When `true`, disables all interactive navigation handlers.
     */
    public setLocked(locked: boolean): void {
        this.locked = Boolean(locked);
        if (this.glMap) {
            this.applyLockedState(this.glMap);
        }
    }

    /**
     * Return whether interactive map navigation is currently locked.
     *
     * @returns `true` if locked; `false` otherwise.
     */
    public isLocked(): boolean {
        return this.locked;
    }

    /**
     * Dynamically toggle the strict zero-leak offline request firewall on this
     * engine without recreating the active WebGL context.
     *
     * @param offlineOnly When `true`, blocks all outbound non-local network requests.
     */
    public setOfflineOnly(offlineOnly: boolean): void {
        this.offlineOnly = Boolean(offlineOnly);
        if (this.offlineOnly && !this.offlineGuardTransformRequest) {
            this.offlineGuardTransformRequest =
                createOfflineTransformRequest(true);
        }
    }

    /**
     * Return whether the strict zero-leak offline request firewall is active.
     *
     * @returns `true` if offline-only mode is enabled; `false` otherwise.
     */
    public isOfflineOnly(): boolean {
        return this.offlineOnly;
    }

    /**
     * Trigger a MapLibre canvas resize when mounted (safe no-op while evicted).
     */
    public resize(): void {
        if (this.glMap && !this.destroyed) {
            this.glMap.resize();
        }
    }

    /**
     * Return the {@link SpriteAtlas} managed by (or injected into) this engine.
     *
     * @returns Active {@link SpriteAtlas} instance.
     */
    public getSpriteAtlas(): SpriteAtlas {
        return this.spriteAtlas;
    }

    /**
     * Return the underlying live MapLibre GL instance, or `null` while evicted/destroyed.
     *
     * @returns Underlying MapLibre instance or `null`.
     */
    public getRawMap(): MapLibreEngineInstanceLike | null {
        return this.glMap;
    }

    /**
     * Permanently destroy this {@link MapEngine}, releasing its pool slot,
     * disconnecting `ResizeObserver`, canceling pending animation frames,
     * removing all DOM listeners, disposing its `SpriteAtlas` (if owned),
     * and tearing down the MapLibre WebGL context with zero dangling leaks.
     */
    public destroy(): void {
        if (this.destroyed) return;
        this.destroyed = true;

        this.cancelPendingResizeRaf();
        if (this.resizeObserver) {
            this.resizeObserver.disconnect();
            this.resizeObserver = null;
        }

        if (this.rehydrateListener) {
            this.containerEl.removeEventListener(
                'pointerdown',
                this.rehydrateListener,
            );
            this.containerEl.removeEventListener(
                'wheel',
                this.rehydrateListener,
            );
            this.containerEl.removeEventListener(
                'touchstart',
                this.rehydrateListener,
            );
            this.rehydrateListener = null;
        }

        this.pool.unregister(this.id);
        this.teardownMapLibreInstance();

        if (this.ownsSpriteAtlas) {
            this.spriteAtlas.clear();
        }

        this.hideAndClearSnapshot();
        if (this.snapshotImgEl?.parentNode) {
            this.snapshotImgEl.parentNode.removeChild(this.snapshotImgEl);
        }
        this.snapshotImgEl = null;

        this.overlaySources.clear();
        this.geoJsonDataStore.clear();
        this.overlayLayers.clear();
        this.featureStates.clear();
        this.controls.clear();
        this.eventListeners.length = 0;
        this.clearBasemapTracking();
    }

    // ========================================================================
    // Internal Lifecycle & Rehydration Helpers
    // ========================================================================

    private getOwnerDocument(): Document {
        if (this.containerEl.ownerDocument) {
            return this.containerEl.ownerDocument;
        }
        if (typeof activeDocument !== 'undefined') {
            return activeDocument;
        }
        return window.document;
    }

    private createOwnedElement<K extends 'div' | 'img'>(
        tag: K,
    ): HTMLElementTagNameMap[K] {
        const doc = this.getOwnerDocument() as Document & {
            win?: {
                createEl?: <T extends 'div' | 'img'>(
                    t: T,
                ) => HTMLElementTagNameMap[T];
            };
            createElement: <T extends 'div' | 'img'>(
                t: T,
            ) => HTMLElementTagNameMap[T];
        };
        if (typeof doc.win?.createEl === 'function') {
            return doc.win.createEl(tag);
        }
        return doc.createElement(tag);
    }

    private getOwnerWindow(): Window | null {
        return this.containerEl.ownerDocument?.defaultView ?? null;
    }

    private resolvePixelRatio(): number {
        const win = this.getOwnerWindow();
        const raw =
            win &&
            Number.isFinite(win.devicePixelRatio) &&
            win.devicePixelRatio > 0
                ? win.devicePixelRatio
                : 1;
        return Math.min(raw, MAX_ENGINE_PIXEL_RATIO);
    }

    private clampCanonicalZoom(zoom: number): number {
        if (!Number.isFinite(zoom)) {
            return this.cachedZoom;
        }
        return Math.min(this.maxZoom, Math.max(this.minZoom, zoom));
    }

    private shouldSkipAnimations(explicitAnimate?: boolean): boolean {
        if (explicitAnimate === false) {
            return true;
        }
        if (this.skipAnimations) {
            return true;
        }
        const win = this.getOwnerWindow();
        try {
            if (
                win &&
                typeof win.matchMedia === 'function' &&
                win.matchMedia('(prefers-reduced-motion: reduce)').matches
            ) {
                return true;
            }
        } catch {
            // Ignore matchMedia errors in headless/restricted environments.
        }
        return false;
    }

    private initDomShell(): void {
        this.containerEl.classList.add('mv-map-engine-container');

        const snapshotImg = this.createOwnedElement('img');
        snapshotImg.className = 'mv-map-engine-snapshot mv-hidden';
        snapshotImg.alt = '';
        snapshotImg.draggable = false;
        this.containerEl.appendChild(snapshotImg);
        this.snapshotImgEl = snapshotImg;
    }

    private setupResizeObserver(): void {
        const win = this.getOwnerWindow() as
            | (Window & { ResizeObserver?: typeof ResizeObserver })
            | null;
        const ResizeObsCtor: typeof ResizeObserver | null =
            win?.ResizeObserver ??
            (typeof ResizeObserver !== 'undefined' ? ResizeObserver : null);
        if (!ResizeObsCtor) {
            return;
        }
        this.resizeObserver = new ResizeObsCtor(() => {
            this.scheduleCoalescedResize();
        });
        this.resizeObserver.observe(this.containerEl);
    }

    private scheduleCoalescedResize(): void {
        if (this.destroyed || !this.glMap) {
            return;
        }
        if (this.pendingResizeRafId !== null) {
            return;
        }
        const win = this.getOwnerWindow();
        if (win && typeof win.requestAnimationFrame === 'function') {
            this.pendingResizeRafId = win.requestAnimationFrame(() => {
                this.pendingResizeRafId = null;
                this.resize();
            });
        } else {
            this.resize();
        }
    }

    private cancelPendingResizeRaf(): void {
        if (this.pendingResizeRafId === null) {
            return;
        }
        const win = this.getOwnerWindow();
        if (win && typeof win.cancelAnimationFrame === 'function') {
            win.cancelAnimationFrame(this.pendingResizeRafId);
        }
        this.pendingResizeRafId = null;
    }

    private setupRehydrateListeners(): void {
        this.rehydrateListener = () => {
            if (this.destroyed || this.glMap !== null) {
                return;
            }
            if (
                this.lastMountFailureAt > 0 &&
                Date.now() - this.lastMountFailureAt < MOUNT_RETRY_COOLDOWN_MS
            ) {
                return;
            }
            this.pool.touch(this.id);
        };
        this.containerEl.addEventListener(
            'pointerdown',
            this.rehydrateListener,
            { passive: true },
        );
        this.containerEl.addEventListener('wheel', this.rehydrateListener, {
            passive: true,
        });
        this.containerEl.addEventListener(
            'touchstart',
            this.rehydrateListener,
            { passive: true },
        );
    }

    private hasOverlayAnchor(glMap: MapLibreEngineInstanceLike): boolean {
        return Boolean(glMap.getLayer(OVERLAY_ANCHOR_LAYER_ID));
    }

    private recordBasemapTracking(bundle: BasemapLayerBundle): void {
        this.activeBasemapSourceIds = Object.keys(bundle.sources);
        this.activeBasemapLayerIds = bundle.layers.map((l) => l.id);
        this.activeBasemapLayerTypes.clear();
        for (const layer of bundle.layers) {
            this.activeBasemapLayerTypes.set(layer.id, layer.type);
        }
        this.activeBasemapGlyphs = bundle.glyphs?.trim() || null;
        this.activeBasemapSprites = normalizeBasemapSprites(bundle.sprite);
    }

    private clearBasemapTracking(): void {
        this.activeBasemapSourceIds = [];
        this.activeBasemapLayerIds = [];
        this.activeBasemapLayerTypes.clear();
        this.activeBasemapGlyphs = null;
        this.activeBasemapSprites.clear();
    }

    private handleStyleLoad(glMap: MapLibreEngineInstanceLike): void {
        this.styleReady = true;

        // Re-register built-in SDF sprites (wiped on `setStyle()`)
        this.spriteAtlas.registerBaseSdfSprites(glMap);

        // Ensure `mv-overlay-anchor` sits at the top of the basemap layer stack
        if (!glMap.getLayer(OVERLAY_ANCHOR_LAYER_ID)) {
            glMap.addLayer({
                id: OVERLAY_ANCHOR_LAYER_ID,
                type: 'background',
                layout: { visibility: 'none' },
                paint: { 'background-opacity': 0 },
            });
        }

        // Rehydrate all registered overlay sources
        for (const [srcId, srcSpec] of this.overlaySources.entries()) {
            if (!glMap.getSource(srcId)) {
                glMap.addSource(srcId, srcSpec);
            }
        }

        // Rehydrate all registered overlay layers (including CustomLayerInterface)
        for (const [layerId, record] of this.overlayLayers.entries()) {
            if (!glMap.getLayer(layerId)) {
                const beforeId =
                    record.beforeId && glMap.getLayer(record.beforeId)
                        ? record.beforeId
                        : undefined;
                glMap.addLayer(record.spec, beforeId);
            }
            for (const [prop, val] of record.paintOverrides.entries()) {
                glMap.setPaintProperty(layerId, prop, val);
            }
            for (const [prop, val] of record.layoutOverrides.entries()) {
                glMap.setLayoutProperty(layerId, prop, val);
            }
            if (record.hasExplicitFilter) {
                glMap.setFilter(layerId, record.filter ?? null);
            }
        }

        // Rehydrate all tracked GPU feature-states
        for (const bucket of this.featureStates.values()) {
            if (!glMap.getSource(bucket.sourceId)) continue;
            for (const [featureId, state] of bucket.states.entries()) {
                glMap.setFeatureState(
                    {
                        source: bucket.sourceId,
                        ...(bucket.sourceLayer
                            ? { sourceLayer: bucket.sourceLayer }
                            : {}),
                        id: featureId,
                    },
                    state,
                );
            }
        }

        if (this.hybridOverlayOpacity < 1) {
            this.applyHybridOverlayOpacity(glMap, this.hybridOverlayOpacity);
        }
    }

    private applyHybridOverlayOpacity(
        glMap: MapLibreEngineInstanceLike,
        opacity: number,
    ): void {
        if (this.currentBasemap?.isHybrid !== true) {
            return;
        }
        const explicitHybridIds = this.activeBasemapLayerIds.filter((id) =>
            /hybrid|overlay/i.test(id),
        );
        if (explicitHybridIds.length === 0) {
            return;
        }

        for (const id of explicitHybridIds) {
            if (!glMap.getLayer(id)) continue;
            const layerType = this.activeBasemapLayerTypes.get(id) ?? 'raster';
            switch (layerType) {
                case 'raster':
                    glMap.setPaintProperty(id, 'raster-opacity', opacity);
                    break;
                case 'hillshade':
                    glMap.setPaintProperty(
                        id,
                        'hillshade-exaggeration',
                        opacity,
                    );
                    break;
                case 'line':
                    glMap.setPaintProperty(id, 'line-opacity', opacity);
                    break;
                case 'fill':
                    glMap.setPaintProperty(id, 'fill-opacity', opacity);
                    break;
                case 'symbol':
                    glMap.setPaintProperty(id, 'text-opacity', opacity);
                    glMap.setPaintProperty(id, 'icon-opacity', opacity);
                    break;
                default:
                    break;
            }
        }
    }

    private applyLockedState(glMap: MapLibreEngineInstanceLike): void {
        const handlers: (MapInteractionHandlerLike | undefined)[] = [
            glMap.dragPan,
            glMap.scrollZoom,
            glMap.boxZoom,
            glMap.doubleClickZoom,
            glMap.touchZoomRotate,
            glMap.keyboard,
            glMap.dragRotate,
            glMap.touchPitch,
        ];
        for (const handler of handlers) {
            if (!handler) continue;
            if (this.locked) {
                handler.disable();
            } else {
                handler.enable();
            }
        }
    }

    /**
     * Handle browser `webglcontextlost` events on the active MapLibre canvas.
     *
     * Marks this engine inactive (`contextLost = true`), notifies every registered
     * custom WebGL layer (`handleContextLost()` / `contextLost()`) so it drops stale
     * WebGL handles in JS without invoking `gl.delete*()` on a dead context, and
     * releases this engine's active slot in {@link WebGLContextPool}.
     */
    private handleWebGLContextLost(): void {
        this.contextLost = true;
        for (const record of this.overlayLayers.values()) {
            if (record.spec.type === 'custom') {
                const custom = record.spec as ContextLossAwareCustomLayer;
                if (typeof custom.handleContextLost === 'function') {
                    custom.handleContextLost();
                } else if (typeof custom.contextLost === 'function') {
                    custom.contextLost();
                }
            }
        }
        this.pool.notifyContextLost(this.id);
    }

    /**
     * Handle browser `webglcontextrestored` events on the active MapLibre canvas.
     *
     * Restores pool accounting (`pool.notifyContextRestored(id)`), re-registers
     * built-in SDF sprites, and reattaches all registered `CustomLayerInterface`
     * overlays so their shaders and GPU buffers recompile against the fresh context.
     *
     * **Style-load deferral invariant**: During `WEBGL_lose_context` restoration,
     * MapLibre GL v5 internally invokes `setStyle(lostStyle, { diff: false })`
     * asynchronously before firing `webglcontextrestored`, leaving
     * `glMap.isStyleLoaded() === false` at callback time. When `isStyleLoaded()`
     * returns `false`, custom-layer reattachment is deferred to
     * `glMap.once('style.load', ...)` (guarded against teardown/replacement) so
     * recovery never throws `Error: Style is not done loading.`.
     *
     * @param glMap Active MapLibre instance whose WebGL context was restored.
     */
    private handleWebGLContextRestored(
        glMap: MapLibreEngineInstanceLike,
    ): void {
        this.contextLost = false;
        this.pool.notifyContextRestored(this.id);

        if (glMap.isStyleLoaded?.() === false) {
            if (this.pendingContextRestoreStyleLoadHandler) {
                glMap.off(
                    'style.load',
                    this.pendingContextRestoreStyleLoadHandler,
                );
                this.pendingContextRestoreStyleLoadHandler = null;
            }
            const onStyleLoadAfterRestore = () => {
                this.pendingContextRestoreStyleLoadHandler = null;
                if (this.glMap !== glMap || this.destroyed) return;
                this.spriteAtlas.registerBaseSdfSprites(glMap);
                this.reattachCustomLayersAfterContextRestore(glMap);
            };
            this.pendingContextRestoreStyleLoadHandler =
                onStyleLoadAfterRestore;
            glMap.once('style.load', onStyleLoadAfterRestore);
            return;
        }

        this.spriteAtlas.registerBaseSdfSprites(glMap);
        this.reattachCustomLayersAfterContextRestore(glMap);
    }

    /**
     * Remove and re-add every registered `CustomLayerInterface` overlay so MapLibre
     * invokes `onAdd(map, gl)` on the newly restored WebGL context, preserving
     * `beforeId` z-order and scheduling an immediate repaint.
     *
     * @param glMap Active MapLibre instance with a loaded style and live WebGL context.
     */
    private reattachCustomLayersAfterContextRestore(
        glMap: MapLibreEngineInstanceLike,
    ): void {
        for (const [layerId, record] of this.overlayLayers.entries()) {
            if (record.spec.type !== 'custom') continue;
            try {
                if (glMap.getLayer(layerId)) {
                    glMap.removeLayer(layerId);
                }
                const beforeId =
                    record.beforeId && glMap.getLayer(record.beforeId)
                        ? record.beforeId
                        : undefined;
                glMap.addLayer(record.spec, beforeId);
            } catch (err) {
                logWarn(
                    'engine:map',
                    `MapEngine "${this.id}" failed to restore custom layer "${layerId}"`,
                    err,
                );
            }
        }
        glMap.triggerRepaint?.();
    }

    /**
     * Synchronously capture a PNG data-URL snapshot of the live WebGL canvas prior
     * to {@link WebGLContextPool} eviction.
     *
     * **Synchronous `redraw()` contract**: Because `MapEngine` mounts WebGL with
     * `preserveDrawingBuffer: false` (Technique #8 VRAM discipline), the browser
     * may clear the WebGL backbuffer immediately after compositing. Invoking
     * MapLibre's public `glMap.redraw()` synchronously right before
     * `canvas.toDataURL('image/png')` in the same JS turn guarantees fresh pixels
     * without retaining a double-buffered drawing buffer across idle frames.
     *
     * @param glMap Live MapLibre instance being evicted.
     * @returns `data:image/png;...` URL, or `null` if readback is unavailable or fails.
     */
    private captureCanvasSnapshot(
        glMap: MapLibreEngineInstanceLike,
    ): string | null {
        try {
            // With `preserveDrawingBuffer: false`, trigger a synchronous frame draw
            // right before readback so the WebGL backbuffer holds fresh pixels.
            if (typeof glMap.redraw === 'function') {
                glMap.redraw();
            }
            const canvas = glMap.getCanvas();
            if (canvas && typeof canvas.toDataURL === 'function') {
                const raw = canvas.toDataURL('image/png');
                if (raw && raw.startsWith('data:image/')) {
                    return raw;
                }
            }
        } catch {
            return null;
        }
        return null;
    }

    private hideAndClearSnapshot(): void {
        if (!this.snapshotImgEl) return;
        this.snapshotImgEl.classList.add('mv-hidden');
        this.snapshotImgEl.removeAttribute('src');
    }

    private snapshotCameraState(glMap: MapLibreEngineInstanceLike): void {
        try {
            const c = glMap.getCenter();
            if (c && Number.isFinite(c.lat) && Number.isFinite(c.lng)) {
                this.cachedCenter = new GeoLatLng(c.lat, c.lng);
            }
            const z = glMap.getZoom();
            if (Number.isFinite(z)) {
                this.cachedZoom = mapLibreZoomToCanonical(z);
            }
            const bearing = glMap.getBearing();
            if (Number.isFinite(bearing)) {
                this.cachedBearing = bearing;
            }
            const pitch = glMap.getPitch();
            if (Number.isFinite(pitch)) {
                this.cachedPitch = pitch;
            }
            const b = glMap.getBounds();
            if (b) {
                const sw = new GeoLatLng(b.getSouth(), b.getWest());
                const ne = new GeoLatLng(b.getNorth(), b.getEast());
                if (GeoLatLng.isFinite(sw) && GeoLatLng.isFinite(ne)) {
                    this.cachedBounds = new GeoLatLngBounds(sw, ne);
                }
            }
        } catch {
            // Guard against partially torn-down MapLibre instances.
        }
    }

    private teardownMapLibreInstance(): void {
        this.cancelPendingResizeRaf();
        const instance = this.glMap;
        this.glMap = null;
        this.styleReady = false;
        this.contextLost = false;

        const styleLoadHandler = this.instanceStyleLoadHandler;
        const errorHandler = this.instanceErrorHandler;
        const contextLostHandler = this.instanceContextLostHandler;
        const contextRestoredHandler = this.instanceContextRestoredHandler;
        const pendingRestoreStyleHandler =
            this.pendingContextRestoreStyleLoadHandler;
        this.instanceStyleLoadHandler = null;
        this.instanceErrorHandler = null;
        this.instanceContextLostHandler = null;
        this.instanceContextRestoredHandler = null;
        this.pendingContextRestoreStyleLoadHandler = null;

        if (instance) {
            this.spriteAtlas.detachFromMap(instance);
            try {
                instance.off('move', this.handleCameraSync);
                instance.off('moveend', this.handleCameraSync);
                instance.off('zoomend', this.handleCameraSync);
                if (styleLoadHandler) {
                    instance.off('style.load', styleLoadHandler);
                }
                if (pendingRestoreStyleHandler) {
                    instance.off('style.load', pendingRestoreStyleHandler);
                }
                if (errorHandler) {
                    instance.off('error', errorHandler);
                }
                if (contextLostHandler) {
                    instance.off('webglcontextlost', contextLostHandler);
                }
                if (contextRestoredHandler) {
                    instance.off(
                        'webglcontextrestored',
                        contextRestoredHandler,
                    );
                }
                for (const reg of this.eventListeners) {
                    if (reg.layerId) {
                        instance.off(reg.event, reg.layerId, reg.handler);
                    } else {
                        instance.off(reg.event, reg.handler);
                    }
                }
                for (const ctrl of this.controls.keys()) {
                    try {
                        instance.removeControl(ctrl);
                    } catch {
                        // Ignore control detach errors during teardown.
                    }
                }
                instance.remove();
            } catch {
                // Ignore WebGL context-loss errors during teardown.
            }
        }

        if (this.glHostEl?.parentNode) {
            this.glHostEl.parentNode.removeChild(this.glHostEl);
        }
        this.glHostEl = null;
    }

    private assertOfflineAllowed(
        url: string,
        resourceType?: ResourceType,
    ): void {
        if (!this.offlineOnly) return;
        const guard =
            this.offlineGuardTransformRequest ??
            createOfflineTransformRequest(true);
        this.offlineGuardTransformRequest = guard;
        void guard(url, resourceType);
    }

    private readonly handleTransformRequest: RequestTransformFunction = (
        url,
        resourceType,
    ) => {
        if (this.customTransformRequest) {
            const transformed = this.customTransformRequest(url, resourceType);
            if (transformed instanceof Promise) {
                return transformed.then((resolved: RequestParameters) => {
                    this.assertOfflineAllowed(resolved.url, resourceType);
                    return resolved;
                });
            }
            if (transformed) {
                this.assertOfflineAllowed(transformed.url, resourceType);
                return transformed;
            }
        }
        this.assertOfflineAllowed(url, resourceType);
        return { url };
    };

    private readonly handleCameraSync = (): void => {
        if (this.glMap && !this.destroyed) {
            this.snapshotCameraState(this.glMap);
        }
    };
}
