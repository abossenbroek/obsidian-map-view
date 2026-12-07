/**
 * @module vectorBasemapLayer
 *
 * Custom Leaflet `L.Layer` subclass mounting a synchronized MapLibre GL JS v5
 * WebGL canvas inside Leaflet's `tilePane` (`pointer-events: none`) so all
 * existing Leaflet overlays, clusters, GeoJSON cartography, Geoman tools,
 * popups, and pin-drop controls stay 100% intact on top of crisp FOSS vector
 * tiles and 100% offline `.pmtiles` archives.
 *
 * Coordinates WebGL context budgets via {@link WebGLContextPool}, registers
 * Leaflet zoom limits (`_addZoomLimit` / `_removeZoomLimit`), aligns zoom
 * animations (`leaflet-zoom-animated` + `transform-origin: 0 0`), supports
 * instant light/dark style switching without rebuilding Leaflet, and enforces
 * {@link createOfflineTransformRequest} whenever offline mode is active.
 */

import * as leaflet from 'leaflet';
import maplibregl, { type StyleSpecification } from 'maplibre-gl';
import { type App, Notice } from 'obsidian';
import { logDebug, logError, logWarn } from 'src/debugLog';
import {
    getMapSourceType,
    inferStyleCategory,
    isVectorTileSource,
    type TileSource,
} from 'src/settings';
import {
    ensureVectorProtocolsRegistered,
    evictPMTilesArchiveCache,
    extractPMTilesArchiveKeyFromUrl,
    registerLocalGlyphRootTemplate,
    registerPMTilesArchive,
} from 'src/vector/pmtilesSource';
import {
    buildHybridRasterVectorStyle,
    buildProtomapsOfflineStyle,
    createOfflineTransformRequest,
    loadRemoteVectorStyle,
    resolveTileSourceAttribution,
} from 'src/vector/vectorStyleBuilder';
import {
    getSharedWebGLContextPool,
    type WebGLContextPool,
    type WebGLPoolClient,
} from 'src/vector/webglPool';

/**
 * Minimal empty MapLibre v8 style passed on initial synchronous construction
 * while remote or Protomaps styles resolve asynchronously.
 */
const EMPTY_INITIAL_STYLE: StyleSpecification = {
    version: 8,
    sources: {},
    layers: [],
};

/**
 * Minimal subset of `maplibregl.Map` interacted with by {@link VectorBasemapLayer}
 * (enables lightweight mock injection in unit tests without requiring a live GPU).
 */
export interface MapLibreInstanceLike {
    jumpTo(options: {
        center: [number, number];
        zoom: number;
        bearing?: number;
        pitch?: number;
    }): void;
    resize(): void;
    setStyle(style: StyleSpecification | string): void;
    getCanvas(): HTMLCanvasElement;
    remove(): void;
    once?(event: string, listener: () => void): unknown;
    on?(event: string, listener: (ev: { error?: Error }) => void): unknown;
}

/**
 * Factory signature constructing a MapLibre GL map instance (overridable in tests).
 */
export type MapLibreFactory = (
    options: maplibregl.MapOptions,
) => MapLibreInstanceLike;

/**
 * Configuration options for {@link VectorBasemapLayer}.
 */
export interface VectorBasemapLayerOptions extends leaflet.LayerOptions {
    /** Active tile source descriptor (`vector-style`, `pmtiles`, or hybrid raster + vector labels). */
    source: TileSource;
    /** Whether dark mode is currently active for the map container. */
    isDark: boolean;
    /** Obsidian `App` instance used for vault/local PMTiles resolution. */
    app: App;
    /** Optional explicit WebGL context pool (defaults to {@link getSharedWebGLContextPool}). */
    pool?: WebGLContextPool;
    /** When `true`, enables `IntersectionObserver` lazy WebGL mounting for embedded maps. */
    isEmbedded?: boolean;
    /** Optional explicit attribution string overriding automatic resolution. */
    attribution?: string;
    /** Optional minimum Leaflet zoom level registered with Leaflet's zoom limits. */
    minZoom?: number;
    /** Optional maximum Leaflet zoom level registered with Leaflet's zoom limits. */
    maxZoom?: number;
    /** Optional callback invoked if remote style loading or PMTiles opening fails. */
    onStyleError?: (error: Error) => void;
    /** Optional MapLibre constructor override for unit testing. */
    mapFactory?: MapLibreFactory;
}

interface LeafletMapWithZoomLimits extends leaflet.Map {
    _addZoomLimit?: (layer: leaflet.Layer) => void;
    _removeZoomLimit?: (layer: leaflet.Layer) => void;
    _latLngToNewLayerPoint?: (
        latlng: leaflet.LatLng,
        zoom: number,
        center: leaflet.LatLng,
    ) => leaflet.Point;
}

/**
 * Converts a Leaflet zoom level (256x256 px tile grid) to the equivalent
 * MapLibre GL JS zoom level (512x512 px tile grid): `glZoom = max(0, leafletZoom - 1)`.
 *
 * @param leafletZoom Current Leaflet map zoom level.
 * @returns Equivalent MapLibre GL JS zoom level clamped at `>= 0`.
 */
export function leafletZoomToMapLibreZoom(leafletZoom: number): number {
    if (!Number.isFinite(leafletZoom)) {
        return 0;
    }
    return Math.max(0, leafletZoom - 1);
}

/**
 * Determines whether the legacy `.dark-mode` CSS `invert()` filter MUST be
 * suppressed for `source`.
 *
 * Always returns `true` for vector-style, PMTiles, hybrid-label, dark-category,
 * and satellite sources so native WebGL dark styles and aerial imagery are never
 * color-inverted.
 *
 * @param source Active {@link TileSource} configuration, or `null`/`undefined`.
 * @returns `true` if CSS dark-mode inversion should be suppressed; `false` otherwise.
 */
export function shouldSuppressDarkModeCssInvert(
    source?: TileSource | null,
): boolean {
    if (!source) return false;
    if (isVectorTileSource(source)) return true;
    const category = inferStyleCategory(source);
    return category === 'dark' || category === 'satellite';
}

let nextVectorLayerSeq = 1;

/**
 * Leaflet `L.Layer` rendering a synchronized MapLibre GL JS v5 vector or hybrid
 * basemap inside Leaflet's `tilePane`.
 */
export class VectorBasemapLayer extends leaflet.Layer {
    private readonly layerOptions: VectorBasemapLayerOptions;
    private readonly pool: WebGLContextPool;
    private readonly poolId: string;
    private readonly mapFactory: MapLibreFactory;
    private currentSource: TileSource;
    private currentIsDark: boolean;
    private leafletMap: leaflet.Map | null = null;
    private containerEl: HTMLDivElement | null = null;
    private glHostEl: HTMLDivElement | null = null;
    private snapshotImgEl: HTMLImageElement | null = null;
    private glMap: MapLibreInstanceLike | null = null;
    private styleGeneration = 0;
    private lastReportedErrorGen = -1;
    private lastWidth = 0;
    private lastHeight = 0;
    private animatingZoom = false;
    private lastMountFailureAt = 0;
    private rehydrateListener: (() => void) | null = null;

    private static readonly MOUNT_RETRY_COOLDOWN_MS = 2_000;

    /**
     * Creates a new `VectorBasemapLayer`.
     *
     * @param options Layer configuration including `source`, `isDark`, `app`, and optional pool/factory overrides.
     */
    constructor(options: VectorBasemapLayerOptions) {
        const attribution =
            options.attribution ?? resolveTileSourceAttribution(options.source);
        const minZoom = options.minZoom ?? 0;
        const maxZoom = options.maxZoom ?? options.source.maxZoom ?? 19;
        super({
            ...options,
            attribution,
        });
        const optsWithZoom = this.options as leaflet.LayerOptions & {
            minZoom?: number;
            maxZoom?: number;
        };
        optsWithZoom.minZoom = minZoom;
        optsWithZoom.maxZoom = maxZoom;

        this.layerOptions = options;
        this.currentSource = options.source;
        this.currentIsDark = options.isDark;
        this.pool = options.pool ?? getSharedWebGLContextPool();
        this.poolId = `mv-vector-layer-${nextVectorLayerSeq++}`;
        this.mapFactory =
            options.mapFactory ??
            ((mapOpts: maplibregl.MapOptions) => new maplibregl.Map(mapOpts));
    }

    /**
     * Returns the HTML attribution string displayed by Leaflet's attribution control.
     *
     * @returns Attribution HTML string.
     */
    getAttribution(): string {
        const effectiveUrl =
            this.currentIsDark && this.currentSource.urlDark
                ? this.currentSource.urlDark
                : this.currentSource.urlLight;
        return (
            this.layerOptions.attribution ??
            resolveTileSourceAttribution(this.currentSource, effectiveUrl)
        );
    }

    /**
     * Returns `true` when the underlying MapLibre GL WebGL instance is currently mounted.
     *
     * @returns `true` if WebGL is active; `false` if evicted or unmounted.
     */
    isWebGLActive(): boolean {
        return this.glMap !== null;
    }

    /**
     * Returns the unique pool identifier assigned to this layer instance.
     *
     * @returns Pool client ID string.
     */
    getPoolId(): string {
        return this.poolId;
    }

    /**
     * Registers this layer's `minZoom` and `maxZoom` bounds with Leaflet before
     * `onAdd()` executes, matching `L.GridLayer.beforeAdd()`.
     *
     * @param map Hosting Leaflet `Map` instance.
     * @returns This layer instance for Leaflet chaining.
     */
    beforeAdd(map: leaflet.Map): this {
        (map as LeafletMapWithZoomLimits)._addZoomLimit?.(this);
        return this;
    }

    /**
     * Mounts the basemap container inside Leaflet's `tilePane`, binds Leaflet
     * pan/zoom/resize synchronization events, and registers with {@link WebGLContextPool}.
     *
     * @param map Hosting Leaflet `Map` instance.
     * @returns This layer instance for Leaflet chaining.
     */
    onAdd(map: leaflet.Map): this {
        this.leafletMap = map;
        ensureVectorProtocolsRegistered();

        const tilePane = map.getPanes().tilePane;
        const containerClass = map.options.zoomAnimation
            ? 'mv-vector-basemap-container leaflet-zoom-animated'
            : 'mv-vector-basemap-container';
        const container = leaflet.DomUtil.create(
            'div',
            containerClass,
            tilePane,
        );

        const snapshotImg = leaflet.DomUtil.create(
            'img',
            'mv-vector-basemap-snapshot mv-hidden',
            container,
        );
        snapshotImg.alt = '';
        snapshotImg.draggable = false;

        this.containerEl = container;
        this.snapshotImgEl = snapshotImg;

        this.updateContainerSizeAndOrigin();

        map.on('movestart', this.handleInteractionStart);
        map.on('zoomstart', this.handleInteractionStart);
        map.on('move', this.handleSyncEvent);
        map.on('zoom', this.handleSyncEvent);
        map.on('zoomend', this.handleZoomEnd);
        map.on('viewreset', this.handleZoomEnd);
        map.on('resize', this.handleResize);
        map.on('zoomanim', this.handleZoomAnim);

        this.rehydrateListener = () => {
            this.tryRehydrateIfAllowed();
        };
        const mapContainerEl = map.getContainer();
        mapContainerEl.addEventListener('pointerdown', this.rehydrateListener, {
            passive: true,
        });
        mapContainerEl.addEventListener('wheel', this.rehydrateListener, {
            passive: true,
        });
        mapContainerEl.addEventListener('touchstart', this.rehydrateListener, {
            passive: true,
        });

        const poolClient = this.createPoolClient();
        if (this.layerOptions.isEmbedded) {
            this.pool.registerAndObserve(poolClient);
        } else {
            this.pool.acquire(poolClient);
        }

        return this;
    }

    /**
     * Tears down Leaflet listeners and zoom limits, releases the WebGL context
     * from {@link WebGLContextPool}, removes the MapLibre instance, and detaches
     * DOM elements (clearing any snapshot data URL to free memory).
     *
     * @param map Hosting Leaflet `Map` instance.
     * @returns This layer instance for Leaflet chaining.
     */
    onRemove(map: leaflet.Map): this {
        this.styleGeneration++;
        (map as LeafletMapWithZoomLimits)._removeZoomLimit?.(this);
        map.off('movestart', this.handleInteractionStart);
        map.off('zoomstart', this.handleInteractionStart);
        map.off('move', this.handleSyncEvent);
        map.off('zoom', this.handleSyncEvent);
        map.off('zoomend', this.handleZoomEnd);
        map.off('viewreset', this.handleZoomEnd);
        map.off('resize', this.handleResize);
        map.off('zoomanim', this.handleZoomAnim);

        if (this.rehydrateListener) {
            const mapContainerEl = map.getContainer();
            mapContainerEl.removeEventListener(
                'pointerdown',
                this.rehydrateListener,
            );
            mapContainerEl.removeEventListener('wheel', this.rehydrateListener);
            mapContainerEl.removeEventListener(
                'touchstart',
                this.rehydrateListener,
            );
            this.rehydrateListener = null;
        }

        this.pool.release(this.poolId);
        this.destroyMapLibreInstance();
        this.hideAndClearSnapshot();

        if (this.containerEl?.parentNode) {
            this.containerEl.parentNode.removeChild(this.containerEl);
        }
        this.containerEl = null;
        this.snapshotImgEl = null;
        this.leafletMap = null;
        return this;
    }

    /**
     * Swaps the active vector or hybrid basemap style (for example on Obsidian
     * `css-change` dark-mode toggles) without destroying or rebuilding Leaflet.
     *
     * Cancels in-flight style loads via `styleGeneration`, clears any stale
     * evicted snapshot, and re-hydrates when appropriate.
     *
     * @param source Updated {@link TileSource} configuration.
     * @param isDark Updated dark-mode state.
     */
    setStyleSource(source: TileSource, isDark: boolean): void {
        const prevOffline = this.isOfflineEnforced(this.currentSource);
        const nextOffline = this.isOfflineEnforced(source);
        this.currentSource = source;
        this.currentIsDark = isDark;
        this.lastMountFailureAt = 0;
        this.styleGeneration++;
        this.hideAndClearSnapshot();

        if (!this.leafletMap) {
            return;
        }
        if (this.glMap && prevOffline !== nextOffline) {
            // Recreate MapLibre instance when offline firewall mode changes.
            this.destroyMapLibreInstance();
            this.mountWebGL();
            return;
        }
        if (this.glMap) {
            void this.applyResolvedStyle(this.glMap);
        } else if (
            !this.layerOptions.isEmbedded ||
            (this.pool.isVisible(this.poolId) && this.isContainerVisiblySized())
        ) {
            this.pool.touch(this.poolId);
        }
    }

    /**
     * Synchronizes MapLibre GL's camera (`center` and `zoom - 1`) and container
     * position to match Leaflet's current viewport.
     */
    syncPosition(): void {
        if (!this.leafletMap || !this.containerEl) {
            return;
        }
        this.updateContainerSizeAndOrigin();
        if (!this.glMap) {
            // Never allow Leaflet markers to drift over a stale evicted snapshot
            this.hideAndClearSnapshot();
            return;
        }
        const center = this.leafletMap.getCenter();
        const glZoom = leafletZoomToMapLibreZoom(this.leafletMap.getZoom());
        this.glMap.jumpTo({
            center: [center.lng, center.lat],
            zoom: glZoom,
            bearing: 0,
            pitch: 0,
        });
    }

    private createPoolClient(): WebGLPoolClient {
        return {
            id: this.poolId,
            isEmbedded: Boolean(this.layerOptions.isEmbedded),
            getContainerElement: () => this.leafletMap?.getContainer() ?? null,
            mountWebGL: () => this.mountWebGL(),
            evictWebGL: (captureSnapshot = true) =>
                this.evictWebGL(captureSnapshot),
            isWebGLActive: () => this.isWebGLActive(),
        };
    }

    private isOfflineEnforced(source: TileSource): boolean {
        if (getMapSourceType(source) === 'pmtiles') {
            const raw = (source.urlLight ?? '')
                .trim()
                .replace(/^pmtiles:\/\//i, '');
            const isRemoteHttp = /^(?:https?:)?\/\//i.test(raw);
            // Local PMTiles (desktop paths, opfs://, vault paths) ALWAYS enforce offline firewall.
            return isRemoteHttp ? source.offlineOnly !== false : true;
        }
        return Boolean(source.offlineOnly);
    }

    private isContainerVisiblySized(): boolean {
        if (!this.leafletMap) return false;
        const mapEl = this.leafletMap.getContainer();
        if (mapEl.ownerDocument?.hidden || mapEl.style?.display === 'none') {
            return false;
        }
        const size = this.leafletMap.getSize();
        return size.x > 0 && size.y > 0;
    }

    private tryRehydrateIfAllowed(): void {
        if (!this.leafletMap || this.glMap) {
            return;
        }
        if (
            this.lastMountFailureAt > 0 &&
            Date.now() - this.lastMountFailureAt <
                VectorBasemapLayer.MOUNT_RETRY_COOLDOWN_MS
        ) {
            return;
        }
        this.pool.touch(this.poolId);
    }

    private hideAndClearSnapshot(): void {
        if (!this.snapshotImgEl) return;
        this.snapshotImgEl.classList.add('mv-hidden');
        this.snapshotImgEl.removeAttribute('src');
    }

    private mountWebGL(): void {
        if (!this.leafletMap || !this.containerEl || this.glMap) {
            return;
        }
        this.updateContainerSizeAndOrigin();

        const glDiv = leaflet.DomUtil.create(
            'div',
            'mv-vector-basemap-gl',
            this.containerEl,
        );
        this.glHostEl = glDiv;

        const center = this.leafletMap.getCenter();
        const glZoom = leafletZoomToMapLibreZoom(this.leafletMap.getZoom());
        const offlineOnly = this.isOfflineEnforced(this.currentSource);
        const maxLeafletZoom =
            this.layerOptions.maxZoom ?? this.currentSource.maxZoom ?? 19;

        try {
            const instance = this.mapFactory({
                container: glDiv,
                style: EMPTY_INITIAL_STYLE,
                center: [center.lng, center.lat],
                zoom: glZoom,
                minZoom: 0,
                maxZoom: leafletZoomToMapLibreZoom(maxLeafletZoom),
                interactive: false,
                dragRotate: false,
                pitchWithRotate: false,
                touchPitch: false,
                attributionControl: false,
                fadeDuration: 0,
                canvasContextAttributes: {
                    preserveDrawingBuffer: true,
                },
                transformRequest: createOfflineTransformRequest(offlineOnly),
            });
            this.glMap = instance;
            if (typeof instance.once === 'function') {
                // Keep snapshot visible during rehydration until the first painted idle frame
                instance.once('idle', () => {
                    if (this.glMap === instance) {
                        this.hideAndClearSnapshot();
                    }
                });
            } else {
                this.hideAndClearSnapshot();
            }
            if (typeof instance.on === 'function') {
                instance.on('error', (ev) => {
                    if (
                        this.glMap !== instance ||
                        !ev?.error ||
                        this.lastReportedErrorGen === this.styleGeneration
                    ) {
                        return;
                    }
                    const msg = ev.error.message ?? '';
                    if (
                        /Offline Guard|PMTiles|ENOENT|NotFoundError/i.test(msg)
                    ) {
                        this.lastReportedErrorGen = this.styleGeneration;
                        const source = this.currentSource;
                        if (this.layerOptions.onStyleError) {
                            logDebug(
                                'vector:basemap',
                                `Vector basemap "${source.name}" source error forwarded to onStyleError`,
                                msg,
                            );
                            this.layerOptions.onStyleError(ev.error);
                        } else {
                            logWarn(
                                'vector:basemap',
                                `Vector basemap "${source.name}" encountered a source error`,
                                msg,
                            );
                            if (!source.ignoreErrors) {
                                new Notice(
                                    `Map View: could not load vector basemap "${source.name}" (${msg}).`,
                                    5000,
                                );
                            }
                        }
                    }
                });
            }
            this.syncPosition();
            void this.applyResolvedStyle(instance);
        } catch (err) {
            this.lastMountFailureAt = Date.now();
            this.destroyMapLibreInstance();
            this.hideAndClearSnapshot();
            const error = err instanceof Error ? err : new Error(String(err));
            logError(
                'vector:basemap',
                'Failed to initialize MapLibre GL vector basemap',
                error,
            );
            this.layerOptions.onStyleError?.(error);
        }
    }

    private evictWebGL(captureSnapshot: boolean = true): string | null {
        if (!this.glMap) {
            return null;
        }
        let snapshotUrl: string | null = null;
        if (captureSnapshot) {
            try {
                const canvas = this.glMap.getCanvas();
                if (canvas && typeof canvas.toDataURL === 'function') {
                    const raw = canvas.toDataURL('image/png');
                    if (raw && raw.startsWith('data:image/')) {
                        snapshotUrl = raw;
                    }
                }
            } catch {
                snapshotUrl = null;
            }
        }

        this.styleGeneration++;
        this.destroyMapLibreInstance();

        if (snapshotUrl && this.snapshotImgEl) {
            this.snapshotImgEl.src = snapshotUrl;
            this.snapshotImgEl.classList.remove('mv-hidden');
        } else {
            this.hideAndClearSnapshot();
        }
        return snapshotUrl;
    }

    private destroyMapLibreInstance(): void {
        if (this.glMap) {
            try {
                this.glMap.remove();
            } catch {
                // Ignore WebGL context-loss errors during teardown.
            }
            this.glMap = null;
        }
        if (this.glHostEl?.parentNode) {
            this.glHostEl.parentNode.removeChild(this.glHostEl);
        }
        this.glHostEl = null;
    }

    private async applyResolvedStyle(
        targetGlMap: MapLibreInstanceLike,
    ): Promise<void> {
        const gen = ++this.styleGeneration;
        const source = this.currentSource;
        const isDark = this.currentIsDark;
        const sourceType = getMapSourceType(source);
        const offlineEnforced = this.isOfflineEnforced(source);

        let registeredPmtilesUrl: string | null = null;
        try {
            let style: StyleSpecification;
            if (sourceType === 'pmtiles') {
                const glyphsTemplate = registerLocalGlyphRootTemplate(
                    source.localGlyphsPath ?? '',
                    this.layerOptions.app,
                );
                const pmtilesUrl = registerPMTilesArchive(
                    source.urlLight,
                    this.layerOptions.app,
                    offlineEnforced,
                );
                registeredPmtilesUrl = pmtilesUrl;
                style = buildProtomapsOfflineStyle({
                    pmtilesUrl,
                    flavor: source.vectorFlavor,
                    isDark,
                    lang: source.labelLang,
                    glyphsProtocolTemplate: glyphsTemplate,
                    attribution: resolveTileSourceAttribution(source),
                });
            } else if (sourceType === 'vector-style') {
                const effectiveUrl =
                    isDark && source.urlDark?.trim()
                        ? source.urlDark.trim()
                        : source.urlLight.trim();
                if (offlineEnforced) {
                    throw new Error(
                        `[Map View Offline Guard] Remote vector style "${effectiveUrl}" blocked in offline-only mode.`,
                    );
                }
                style = await loadRemoteVectorStyle(effectiveUrl);
            } else {
                // Hybrid raster imagery + transparent FOSS vector label overlay
                const effectiveRaster =
                    isDark && source.urlDark?.trim()
                        ? source.urlDark.trim()
                        : source.urlLight.trim();
                if (offlineEnforced) {
                    throw new Error(
                        `[Map View Offline Guard] Remote hybrid basemap "${source.name}" blocked in offline-only mode.`,
                    );
                }
                style = await buildHybridRasterVectorStyle({
                    rasterTileUrl: effectiveRaster,
                    maxZoom: source.maxZoom,
                    attribution: resolveTileSourceAttribution(
                        source,
                        effectiveRaster,
                    ),
                    hybridLabelStyleUrl: source.hybridLabelStyleUrl,
                });
            }

            if (gen !== this.styleGeneration || this.glMap !== targetGlMap) {
                return;
            }
            targetGlMap.setStyle(style);
            this.syncPosition();
        } catch (err) {
            if (registeredPmtilesUrl) {
                void evictPMTilesArchiveCache(
                    extractPMTilesArchiveKeyFromUrl(registeredPmtilesUrl),
                );
            }
            if (gen !== this.styleGeneration) {
                return;
            }
            const error = err instanceof Error ? err : new Error(String(err));
            logWarn(
                'vector:basemap',
                `Vector basemap "${source.name}" failed to load`,
                error.message,
            );
            if (this.layerOptions.onStyleError) {
                this.layerOptions.onStyleError(error);
            } else if (!source.ignoreErrors) {
                new Notice(
                    `Map View: could not load vector basemap "${source.name}" (${error.message}).`,
                    5000,
                );
            }
        }
    }

    private updateContainerSizeAndOrigin(): void {
        if (!this.leafletMap || !this.containerEl) {
            return;
        }
        const size = this.leafletMap.getSize();
        const origin = this.leafletMap.containerPointToLayerPoint([0, 0]);
        if (!this.animatingZoom) {
            leaflet.DomUtil.setPosition(this.containerEl, origin);
        }
        if (size.x !== this.lastWidth || size.y !== this.lastHeight) {
            this.lastWidth = size.x;
            this.lastHeight = size.y;
            this.containerEl.style.width = `${size.x}px`;
            this.containerEl.style.height = `${size.y}px`;
            this.glMap?.resize();
        }
    }

    private readonly handleInteractionStart = (): void => {
        this.tryRehydrateIfAllowed();
    };

    private readonly handleSyncEvent = (): void => {
        if (this.animatingZoom) {
            return;
        }
        this.syncPosition();
    };

    private readonly handleZoomEnd = (): void => {
        this.animatingZoom = false;
        if (this.containerEl) {
            this.containerEl.style.transform = '';
        }
        this.syncPosition();
    };

    private readonly handleResize = (): void => {
        if (
            !this.glMap &&
            this.isContainerVisiblySized() &&
            (!this.layerOptions.isEmbedded || this.pool.isVisible(this.poolId))
        ) {
            this.tryRehydrateIfAllowed();
            return;
        }
        this.syncPosition();
    };

    private readonly handleZoomAnim = (ev: leaflet.ZoomAnimEvent): void => {
        if (!this.leafletMap || !this.containerEl) {
            return;
        }
        this.animatingZoom = true;
        const scale = this.leafletMap.getZoomScale(ev.zoom);
        const mapWithInternal = this.leafletMap as LeafletMapWithZoomLimits;
        if (typeof mapWithInternal._latLngToNewLayerPoint === 'function') {
            const topLeft = this.leafletMap.containerPointToLatLng([0, 0]);
            const offset = mapWithInternal._latLngToNewLayerPoint(
                topLeft,
                ev.zoom,
                ev.center,
            );
            leaflet.DomUtil.setTransform(this.containerEl, offset, scale);
        }
    };
}
