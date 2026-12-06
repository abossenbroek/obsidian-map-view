/**
 * @module vectorBasemapLayer
 *
 * Custom Leaflet `L.Layer` subclass mounting a synchronized MapLibre GL JS v5
 * WebGL canvas inside Leaflet's `tilePane` (`pointer-events: none`) so all
 * existing Leaflet overlays, clusters, GeoJSON cartography, Geoman tools,
 * popups, and pin-drop controls stay 100% intact on top of crisp FOSS vector
 * tiles and 100% offline `.pmtiles` archives.
 *
 * Coordinates WebGL context budgets via {@link WebGLContextPool}, supports
 * instant light/dark style switching without rebuilding Leaflet, and enforces
 * {@link createOfflineTransformRequest} whenever offline mode is active.
 */

import * as leaflet from 'leaflet';
import maplibregl, { type StyleSpecification } from 'maplibre-gl';
import { type App, Notice } from 'obsidian';
import {
    getMapSourceType,
    inferStyleCategory,
    isVectorTileSource,
    type TileSource,
} from 'src/settings';
import {
    ensureVectorProtocolsRegistered,
    registerPMTilesArchive,
    setLocalGlyphsBasePath,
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
    /** Optional maximum zoom level cap. */
    maxZoom?: number;
    /** Optional callback invoked if remote style loading or PMTiles opening fails. */
    onStyleError?: (error: Error) => void;
    /** Optional MapLibre constructor override for unit testing. */
    mapFactory?: MapLibreFactory;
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
    private lastWidth = 0;
    private lastHeight = 0;
    private animatingZoom = false;
    private rehydrateListener: (() => void) | null = null;

    /**
     * Creates a new `VectorBasemapLayer`.
     *
     * @param options Layer configuration including `source`, `isDark`, `app`, and optional pool/factory overrides.
     */
    constructor(options: VectorBasemapLayerOptions) {
        const attribution =
            options.attribution ?? resolveTileSourceAttribution(options.source);
        super({ ...options, attribution });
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
        const container = leaflet.DomUtil.create(
            'div',
            'mv-vector-basemap-container',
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

        map.on('move', this.handleSyncEvent);
        map.on('zoom', this.handleSyncEvent);
        map.on('zoomend', this.handleZoomEnd);
        map.on('viewreset', this.handleZoomEnd);
        map.on('resize', this.handleResize);
        map.on('zoomanim', this.handleZoomAnim);

        this.rehydrateListener = () => {
            if (this.leafletMap && !this.glMap) {
                this.pool.touch(this.poolId);
            }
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
     * Tears down Leaflet listeners, releases the WebGL context from
     * {@link WebGLContextPool}, removes the MapLibre instance, and detaches DOM elements.
     *
     * @param map Hosting Leaflet `Map` instance.
     * @returns This layer instance for Leaflet chaining.
     */
    onRemove(map: leaflet.Map): this {
        this.styleGeneration++;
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
     * @param source Updated {@link TileSource} configuration.
     * @param isDark Updated dark-mode state.
     */
    setStyleSource(source: TileSource, isDark: boolean): void {
        const prevOffline = this.isOfflineEnforced(this.currentSource);
        const nextOffline = this.isOfflineEnforced(source);
        this.currentSource = source;
        this.currentIsDark = isDark;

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
            evictWebGL: () => this.evictWebGL(),
            isWebGLActive: () => this.isWebGLActive(),
        };
    }

    private isOfflineEnforced(source: TileSource): boolean {
        return getMapSourceType(source) === 'pmtiles'
            ? true
            : Boolean(source.offlineOnly);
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

        try {
            const instance = this.mapFactory({
                container: glDiv,
                style: EMPTY_INITIAL_STYLE,
                center: [center.lng, center.lat],
                zoom: glZoom,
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
            if (this.snapshotImgEl) {
                this.snapshotImgEl.classList.add('mv-hidden');
            }
            this.syncPosition();
            void this.applyResolvedStyle(instance);
        } catch (err) {
            this.destroyMapLibreInstance();
            const error = err instanceof Error ? err : new Error(String(err));
            console.error(
                'Map View: failed to initialize MapLibre GL vector basemap:',
                error,
            );
            this.layerOptions.onStyleError?.(error);
        }
    }

    private evictWebGL(): string | null {
        if (!this.glMap) {
            return null;
        }
        let snapshotUrl: string | null = null;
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

        this.styleGeneration++;
        this.destroyMapLibreInstance();

        if (snapshotUrl && this.snapshotImgEl) {
            this.snapshotImgEl.src = snapshotUrl;
            this.snapshotImgEl.classList.remove('mv-hidden');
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

        try {
            let style: StyleSpecification;
            if (sourceType === 'pmtiles') {
                setLocalGlyphsBasePath(
                    source.localGlyphsPath ?? '',
                    this.layerOptions.app,
                );
                const pmtilesUrl = registerPMTilesArchive(
                    source.urlLight,
                    this.layerOptions.app,
                    true,
                );
                style = buildProtomapsOfflineStyle({
                    pmtilesUrl,
                    flavor: source.vectorFlavor,
                    isDark,
                    lang: source.labelLang,
                    localGlyphsPath: source.localGlyphsPath,
                    attribution: resolveTileSourceAttribution(source),
                });
            } else if (sourceType === 'vector-style') {
                const effectiveUrl =
                    isDark && source.urlDark?.trim()
                        ? source.urlDark.trim()
                        : source.urlLight.trim();
                if (this.isOfflineEnforced(source)) {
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
            if (gen !== this.styleGeneration) {
                return;
            }
            const error = err instanceof Error ? err : new Error(String(err));
            console.warn(
                `Map View: vector basemap "${source.name}" failed to load:`,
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
        this.syncPosition();
    };

    private readonly handleZoomAnim = (ev: leaflet.ZoomAnimEvent): void => {
        if (!this.leafletMap || !this.containerEl) {
            return;
        }
        this.animatingZoom = true;
        const scale = this.leafletMap.getZoomScale(ev.zoom);
        const mapWithInternal = this.leafletMap as leaflet.Map & {
            _latLngToNewLayerPoint?: (
                latlng: leaflet.LatLng,
                zoom: number,
                center: leaflet.LatLng,
            ) => leaflet.Point;
        };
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
