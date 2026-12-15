/**
 * @module harness/simulate-emoji-pins-entry
 *
 * Browser-side Pure-WebGL2 Google-Maps Emoji Pins (`v7.1.0`) simulation harness
 * executed inside real Headless Chrome via `scripts/simulate-emoji-pins-browser.ts`.
 *
 * @remarks
 * Mounts the real {@link MapEngine}, {@link SpriteAtlas}, {@link MarkerClusterGpuLayer},
 * {@link GeoJsonGpuLayer}, and {@link InteractionController} over an offline OSM
 * raster basemap, rasterizes Google-Maps-style `'emoji-pin'` and floating `'emoji'`
 * sprites in Chrome's real HiDPI Canvas2D engine, verifies non-empty color RGBA pixel
 * output and distinctness, drives Supercluster merge/split across zoom transitions,
 * validates `'bottom'` vs `'center'` hit-testing anchors under real CDP pointer events,
 * and confirms live `WEBGL_lose_context` recovery with zero DOM marker elements.
 */

import { createPopper, type Instance as PopperInstance } from '@popperjs/core';
import {
    GeoJsonGpuLayer,
    GEOJSON_GPU_LAYER_IDS,
    type GeoJsonGpuInput,
} from '../../src/engine/geojsonGpuLayer.ts';
import {
    createMapVirtualAnchor,
    type HitTarget,
    InteractionController,
    resolvePinPopupAnchorBounds,
} from '../../src/engine/interactionController.ts';
import { MapEngine } from '../../src/engine/mapEngine.ts';
import {
    evaluateClusterSpriteIdFromProps,
    GPU_LAYER_IDS,
    type GpuMarkerInput,
    MarkerClusterGpuLayer,
} from '../../src/engine/markerClusterGpuLayer.ts';
import { geoLatLng } from '../../src/geo/latLng.ts';
import {
    normalizeEmojiGlyph,
    segmentGraphemes,
} from '../../src/icons/emojiPins.ts';
import type { SpriteImageData } from '../../src/icons/spriteAtlas.ts';
import { buildPersistentBasemapBundle } from '../../src/vector/vectorStyleBuilder.ts';

/** Viewport coordinate pair in CSS pixels. */
export interface EmojiSimViewportPoint {
    x: number;
    y: number;
}

/** RGBA pixel metrics proving Chrome Canvas2D rendered non-empty colored emoji glyphs. */
export interface EmojiSpritePixelReport {
    label: string;
    spriteId: string;
    width: number;
    height: number;
    pixelRatio: number;
    opaquePixels: number;
    centerNonWhitePixels: number;
    chromaticPixels: number;
    centerChromaticPixels: number;
    distinctCenterRatio: number;
}

/** Initial setup telemetry and pixel checks returned by `window.__mvEmojiSim.setup`. */
export interface EmojiSimSetupReport {
    isWebGL2: boolean;
    glVersion: string | null;
    glRenderer: string | null;
    glErrorCode: number;
    domMarkerCount: number;
    mapOverlaySvgPaths: number;
    spriteChecks: EmojiSpritePixelReport[];
    pinVsFloatingDiffPixels: number;
    bareVsAccentedDiffPixels: number;
    anchorChecks: {
        markerHotelAnchor: string | null;
        markerWaterAnchor: string | null;
        geojsonCemeteryAnchor: string | null;
        geojsonFlareAnchor: string | null;
        cemeteryFeatureKey: string | null;
        flareFeatureKey: string | null;
        unclusteredLayerCount: number;
        geojsonSymbolLayerCount: number;
    };
    targets: {
        hotelPinHit: EmojiSimViewportPoint;
        hotelTopBodyHit: EmojiSimViewportPoint;
        hotelBelowTipMiss: EmojiSimViewportPoint;
        waterFloatingHit: EmojiSimViewportPoint;
        waterLowerHaloHit: EmojiSimViewportPoint;
        waterAboveMiss: EmojiSimViewportPoint;
        geojsonCemeteryHit: EmojiSimViewportPoint;
        geojsonFlareHit: EmojiSimViewportPoint;
        clusterCenter: EmojiSimViewportPoint;
        emptySpace: EmojiSimViewportPoint;
        dragStart: EmojiSimViewportPoint;
        dragEnd: EmojiSimViewportPoint;
    };
}

/** Popper v2 clearance verification report proving hover popups never cover emoji pins. */
export interface EmojiPopupClearanceReport {
    hotelPopupBottom: number;
    hotelSpriteTop: number;
    hotelClearancePx: number;
    hotelOverlapsPin: boolean;
    hotelWellElementTag: string | null;
    waterPopupBottom: number;
    waterSpriteTop: number;
    waterClearancePx: number;
    waterOverlapsPin: boolean;
}

/** Supercluster zoom-out merge & zoom-in split telemetry report. */
export interface ClusterZoomStateReport {
    zoomOutLevel: number;
    zoomOutClusterCount: number;
    zoomOutClusterSpriteRegistered: boolean;
    zoomInLevel: number;
    zoomInUnclusteredCount: number;
    zoomInClusterEmojiSpritesPresent: boolean;
    restoredTargets: EmojiSimSetupReport['targets'];
    domMarkerCount: number;
    glErrorCode: number;
}

/** Accumulated hit-test hover/click interaction state queried after CDP pointer choreography. */
export interface EmojiInteractionReport {
    lastHoverTarget: string;
    hoverHistory: string[];
    clickHistory: string[];
    domMarkerCount: number;
    mapOverlaySvgPaths: number;
    glErrorCode: number;
    centerAfterPan: [number, number];
    zoomAfterWheel: number;
}

/** Live `WEBGL_lose_context` recovery check report. */
export interface EmojiContextRecoveryReport {
    method: 'WEBGL_lose_context' | 'synthetic-event';
    lostEventObserved: boolean;
    restoredEventObserved: boolean;
    engineActiveAfterRestore: boolean;
    contextLostAfterRestore: boolean;
    styleImageMissingEvictedCount: number;
    styleImageMissingAutoRecovered: boolean;
    spritesIntactAfterRestore: boolean;
    renderedMarkersAfterRestore: number;
    renderedGeoSymbolsAfterRestore: number;
    domMarkerCount: number;
    glErrorCodeAfterRestore: number;
}

/** Label placement verification report proving `'emoji-pin'` labels align with the well without clipping corner badges. */
export interface EmojiLabelPlacementReport {
    hotelLabelHitAtWellCenter: boolean;
    hotelLabelMissAtTipBase: boolean;
    hotelLabelCenterOffsetY: number | null;
    badgedLabelHitAtClearedOffset: boolean;
    badgedLabelCenterOffsetY: number | null;
    badgedLabelLeftOffsetX: number | null;
    badgedTopBadgeFreeOfLabel: boolean;
    badgedBottomBadgeFreeOfLabel: boolean;
    glErrorCode: number;
}

/** Browser global API exposed on `window.__mvEmojiSim` for CDP evaluation. */
export interface MvEmojiSimApi {
    setup(baseUrl: string): Promise<EmojiSimSetupReport>;
    inspectClusterZoomStates(): Promise<ClusterZoomStateReport>;
    verifyPopupClearance(): Promise<EmojiPopupClearanceReport>;
    verifyLabelWellPlacement(): Promise<EmojiLabelPlacementReport>;
    getInteractionState(): EmojiInteractionReport;
    resetInteractionState(): EmojiInteractionReport;
    runContextLossRecovery(): Promise<EmojiContextRecoveryReport>;
    getErrors(): string[];
    teardown(): void;
}

declare global {
    interface Window {
        __mvEmojiSim?: MvEmojiSimApi;
    }
}

const SECUNDA_CENTER: [number, number] = [-26.515, 29.155];
const STANDALONE_HOTEL_COORD: [number, number] = [-26.526, 29.132];
const STANDALONE_WATER_COORD: [number, number] = [-26.526, 29.178];
const GEOJSON_CEMETERY_COORD: [number, number] = [-26.504, 29.132];
const GEOJSON_FLARE_COORD: [number, number] = [-26.504, 29.178];
const CLUSTER_HUB_COORD: [number, number] = [-26.508, 29.155];
const EMPTY_CORNER_COORD: [number, number] = [-26.535, 29.115];

const runtimeErrors: string[] = [];

function getGlContextFromEngine(
    engine: MapEngine | null,
): WebGLRenderingContext | WebGL2RenderingContext | null {
    const raw = engine?.getRawMap() as
        | {
              painter?: { context?: { gl?: unknown } };
              getCanvas?: () => HTMLCanvasElement;
          }
        | null
        | undefined;
    if (!raw) return null;
    const painterGl = raw.painter?.context?.gl;
    if (
        painterGl &&
        typeof (painterGl as WebGLRenderingContext).getParameter === 'function'
    ) {
        return painterGl as WebGLRenderingContext | WebGL2RenderingContext;
    }
    const canvas = typeof raw.getCanvas === 'function' ? raw.getCanvas() : null;
    if (!canvas) return null;
    return canvas.getContext('webgl2') ?? canvas.getContext('webgl');
}

function isWebGL2Context(
    gl: WebGLRenderingContext | WebGL2RenderingContext | null,
): boolean {
    if (!gl) return false;
    const ver = String(gl.getParameter(gl.VERSION) ?? '');
    return (
        ver.includes('WebGL 2.0') ||
        typeof (gl as Partial<WebGL2RenderingContext>).createVertexArray ===
            'function'
    );
}

function getOwnerWindow(el: HTMLElement | null): Window {
    return el?.ownerDocument?.defaultView ?? window;
}

function nextFrames(win: Window, count = 2): Promise<void> {
    return new Promise((resolve) => {
        let remaining = Math.max(1, count);
        const step = (): void => {
            remaining--;
            if (remaining <= 0) {
                resolve();
            } else {
                win.requestAnimationFrame(step);
            }
        };
        win.requestAnimationFrame(step);
    });
}

function waitForIdle(engine: MapEngine, timeoutMs = 6000): Promise<boolean> {
    const raw = engine.getRawMap();
    if (!raw) return Promise.resolve(false);
    const win = getOwnerWindow(engine.getContainerElement());
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            win.clearTimeout(timer);
            try {
                raw.off('idle', onIdle);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onIdle = (): void => finish(true);
        const rawLoadCheck = raw as unknown as { loaded?: () => boolean };
        const timer = win.setTimeout(() => {
            finish(
                typeof rawLoadCheck.loaded === 'function'
                    ? rawLoadCheck.loaded()
                    : false,
            );
        }, timeoutMs);
        raw.on('idle', onIdle);
    });
}

function waitForStyleLoad(
    engine: MapEngine,
    timeoutMs = 8000,
): Promise<boolean> {
    const raw = engine.getRawMap();
    if (!raw) return Promise.resolve(false);
    if (typeof raw.isStyleLoaded === 'function' && raw.isStyleLoaded()) {
        return Promise.resolve(true);
    }
    const win = getOwnerWindow(engine.getContainerElement());
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            win.clearTimeout(timer);
            try {
                raw.off('style.load', onLoad);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onLoad = (): void => finish(true);
        const timer = win.setTimeout(() => finish(false), timeoutMs);
        raw.on('style.load', onLoad);
    });
}

function waitForCanvasEvent(
    canvas: HTMLCanvasElement,
    eventName: string,
    timeoutMs: number,
): Promise<boolean> {
    const win = getOwnerWindow(canvas);
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok: boolean): void => {
            if (settled) return;
            settled = true;
            win.clearTimeout(timer);
            canvas.removeEventListener(eventName, onEv);
            resolve(ok);
        };
        const onEv = (): void => finish(true);
        const timer = win.setTimeout(() => finish(false), timeoutMs);
        canvas.addEventListener(eventName, onEv);
    });
}

function analyzeSpritePixels(
    label: string,
    spriteId: string,
    img: SpriteImageData,
    wellCenterRatioY = 0.5,
): EmojiSpritePixelReport {
    const { width, height, data, pixelRatio } = img;
    let opaquePixels = 0;
    let centerNonWhitePixels = 0;
    let chromaticPixels = 0;
    let centerChromaticPixels = 0;
    const cx = Math.round(width * 0.5);
    const cy = Math.round(height * wellCenterRatioY);
    const halfBox = Math.max(6, Math.round(9 * pixelRatio));

    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            const idx = (y * width + x) * 4;
            const r = data[idx];
            const g = data[idx + 1];
            const b = data[idx + 2];
            const a = data[idx + 3];
            if (a > 20) {
                opaquePixels++;
                const maxCh = Math.max(r, g, b);
                const minCh = Math.min(r, g, b);
                const isChromatic = maxCh - minCh >= 15;
                if (isChromatic) {
                    chromaticPixels++;
                }
                if (
                    Math.abs(x - cx) <= halfBox &&
                    Math.abs(y - cy) <= halfBox
                ) {
                    if (isChromatic) {
                        centerChromaticPixels++;
                    }
                    if (r < 244 || g < 244 || b < 244) {
                        centerNonWhitePixels++;
                    }
                }
            }
        }
    }

    const centerBoxArea = (halfBox * 2 + 1) * (halfBox * 2 + 1);
    return {
        label,
        spriteId,
        width,
        height,
        pixelRatio,
        opaquePixels,
        centerNonWhitePixels,
        chromaticPixels,
        centerChromaticPixels,
        distinctCenterRatio: Number(
            (centerNonWhitePixels / Math.max(1, centerBoxArea)).toFixed(3),
        ),
    };
}

function diffSpritePixels(a: SpriteImageData, b: SpriteImageData): number {
    const w = Math.min(a.width, b.width);
    const h = Math.min(a.height, b.height);
    let diff = Math.abs(a.width - b.width) + Math.abs(a.height - b.height);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const ia = (y * a.width + x) * 4;
            const ib = (y * b.width + x) * 4;
            const delta =
                Math.abs(a.data[ia] - b.data[ib]) +
                Math.abs(a.data[ia + 1] - b.data[ib + 1]) +
                Math.abs(a.data[ia + 2] - b.data[ib + 2]) +
                Math.abs(a.data[ia + 3] - b.data[ib + 3]);
            if (delta > 32) {
                diff++;
            }
        }
    }
    return diff;
}

function describeHitTarget(target: HitTarget): string {
    switch (target.kind) {
        case 'marker':
            return `marker:${target.markerId}`;
        case 'cluster':
            return `cluster:${target.clusterId}(${target.pointCount})`;
        case 'geojson-feature':
            return `geojson:${target.featureKey}`;
        case 'special-pin':
            return `special:${target.pinId ?? target.role}`;
        case 'edit-handle':
            return `handle:${target.handleIndex}`;
        case 'none':
            return 'none';
    }
}

class EmojiPinsSimHarness {
    private viewDiv: HTMLDivElement | null = null;
    private mapDiv: HTMLDivElement | null = null;
    private engine: MapEngine | null = null;
    private clusterGpu: MarkerClusterGpuLayer | null = null;
    private geojsonGpu: GeoJsonGpuLayer | null = null;
    private interaction: InteractionController | null = null;

    private lastHoverTarget = 'none';
    private hoverHistory: string[] = [];
    private clickHistory: string[] = [];
    private trackedSpriteIds: string[] = [];

    public async setup(baseUrl: string): Promise<EmojiSimSetupReport> {
        this.teardown();

        const viewDiv = document.createElement('div');
        viewDiv.id = 'mv-emoji-sim-view';
        viewDiv.style.cssText =
            'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
        document.body.appendChild(viewDiv);
        this.viewDiv = viewDiv;

        const mapDiv = document.createElement('div');
        mapDiv.id = 'mv-emoji-sim-map';
        mapDiv.style.cssText =
            'position:absolute;inset:0;width:1280px;height:800px;';
        viewDiv.appendChild(mapDiv);
        this.mapDiv = mapDiv;

        const osmBundle = buildPersistentBasemapBundle(
            {
                name: 'Secunda Offline OSM',
                urlLight: `${baseUrl}/tile/osm/{z}/{x}/{y}.png`,
                maxZoom: 19,
                currentMode: 'light',
                type: 'raster',
            },
            false,
        );

        const engine = new MapEngine({
            container: mapDiv,
            id: 'mv-emoji-sim-engine',
            center: SECUNDA_CENTER,
            zoom: 13,
            initialBasemap: osmBundle,
            skipAnimations: true,
            onError: (err) => {
                runtimeErrors.push(`MapEngine error: ${err.message}`);
            },
        });
        this.engine = engine;
        await waitForStyleLoad(engine, 8000);

        // Sanity-check emoji normalization in browser realm before rasterizing
        const normalizedFlag = normalizeEmojiGlyph('🇿🇦');
        const graphemes = segmentGraphemes('👨‍👩‍👧‍👦');
        if (normalizedFlag !== '🇿🇦' || graphemes.length !== 1) {
            runtimeErrors.push(
                `Unexpected browser emoji segmentation: flag=${normalizedFlag}, fam=${graphemes.length}`,
            );
        }

        const atlas = engine.getSpriteAtlas();
        const factoryPin = atlas.getOrCreatePinSprite({
            shape: 'emoji-pin',
            icon: '🏭',
            markerColor: '#d63e2a',
        });
        const hotelPin = atlas.getOrCreatePinSprite({
            shape: 'emoji-pin',
            icon: '🏨',
            markerColor: '#2563eb',
        });
        const flagPin = atlas.getOrCreatePinSprite({
            shape: 'emoji-pin',
            icon: '🇿🇦',
            markerColor: '#16a34a',
        });
        const pickPin = atlas.getOrCreatePinSprite({
            shape: 'emoji-pin',
            icon: '⛏️',
            markerColor: '#7c3aed',
        });
        const badgedFactoryPin = atlas.getOrCreatePinSprite({
            shape: 'emoji-pin',
            icon: '🏭',
            markerColor: '#d63e2a',
            badges: [
                {
                    badge: '!',
                    backColor: '#facc15',
                    textColor: '#111827',
                },
            ],
        });
        const waterFloat = atlas.getOrCreatePinSprite({
            shape: 'emoji',
            icon: '💧',
        });
        const waterAccentedFloat = atlas.getOrCreatePinSprite({
            shape: 'emoji',
            icon: '💧',
            markerColor: '#0284c7',
        });
        const factoryFloat = atlas.getOrCreatePinSprite({
            shape: 'emoji',
            icon: '🏭',
        });
        const familyFloat = atlas.getOrCreatePinSprite({
            shape: 'emoji',
            icon: '👨‍👩‍👧‍👦',
        });
        const cemeteryGeoPin = atlas.getOrCreateShapeSprite({
            shape: 'emoji-pin',
            fill: '#7c3aed',
            stroke: '#ffffff',
            size: 34,
            symbol: '🪦',
        });
        const flareGeoFloat = atlas.getOrCreateShapeSprite({
            shape: 'emoji',
            fill: 'transparent',
            stroke: '#ffffff',
            size: 34,
            symbol: '🔥',
        });

        const spriteChecks: EmojiSpritePixelReport[] = [
            analyzeSpritePixels(
                'emoji-pin-factory',
                factoryPin.id,
                factoryPin.image,
                0.38,
            ),
            analyzeSpritePixels(
                'emoji-pin-hotel',
                hotelPin.id,
                hotelPin.image,
                0.38,
            ),
            analyzeSpritePixels(
                'emoji-pin-flag',
                flagPin.id,
                flagPin.image,
                0.38,
            ),
            analyzeSpritePixels(
                'emoji-pin-pickaxe',
                pickPin.id,
                pickPin.image,
                0.38,
            ),
            analyzeSpritePixels(
                'emoji-pin-badged',
                badgedFactoryPin.id,
                badgedFactoryPin.image,
                0.42,
            ),
            analyzeSpritePixels(
                'emoji-float-water',
                waterFloat.id,
                waterFloat.image,
                0.5,
            ),
            analyzeSpritePixels(
                'emoji-float-water-accent',
                waterAccentedFloat.id,
                waterAccentedFloat.image,
                0.5,
            ),
            analyzeSpritePixels(
                'emoji-float-family',
                familyFloat.id,
                familyFloat.image,
                0.5,
            ),
            analyzeSpritePixels(
                'geojson-emoji-pin-cemetery',
                cemeteryGeoPin.id,
                cemeteryGeoPin.image,
                0.38,
            ),
            analyzeSpritePixels(
                'geojson-emoji-float-flare',
                flareGeoFloat.id,
                flareGeoFloat.image,
                0.5,
            ),
        ];

        const pinVsFloatingDiffPixels = diffSpritePixels(
            factoryPin.image,
            factoryFloat.image,
        );
        const bareVsAccentedDiffPixels = diffSpritePixels(
            waterFloat.image,
            waterAccentedFloat.image,
        );

        const clusterGpu = new MarkerClusterGpuLayer(engine, {
            clusterEnabled: true,
            clusterRadius: 42,
            darkMode: false,
        });
        this.clusterGpu = clusterGpu;

        const clusterHubEmojis = [
            '🏭',
            '🏨',
            '🪦',
            '🇿🇦',
            '⛏️',
            '📸',
            '🔥',
            '🌳',
        ];
        const clusterHubColors = [
            '#d63e2a',
            '#2563eb',
            '#7c3aed',
            '#16a34a',
            '#ea580c',
            '#0891b2',
            '#dc2626',
            '#15803d',
        ];

        const markers: GpuMarkerInput[] = [
            {
                id: 'standalone-hotel',
                location: geoLatLng(
                    STANDALONE_HOTEL_COORD[0],
                    STANDALONE_HOTEL_COORD[1],
                ),
                title: 'Old Holiday Inn',
                icon: {
                    shape: 'emoji-pin',
                    icon: '🏨',
                    markerColor: '#2563eb',
                },
            },
            {
                id: 'standalone-water',
                location: geoLatLng(
                    STANDALONE_WATER_COORD[0],
                    STANDALONE_WATER_COORD[1],
                ),
                title: 'Water Sampling Well',
                icon: {
                    shape: 'emoji',
                    icon: '💧',
                },
            },
        ];

        for (let i = 0; i < clusterHubEmojis.length; i++) {
            const angle = (i / clusterHubEmojis.length) * Math.PI * 2;
            const lat = CLUSTER_HUB_COORD[0] + Math.sin(angle) * 0.0012;
            const lng = CLUSTER_HUB_COORD[1] + Math.cos(angle) * 0.0014;
            markers.push({
                id: `cluster-item-${i}`,
                location: geoLatLng(lat, lng),
                title: `Cluster Site ${i + 1}`,
                icon: {
                    shape: i % 3 === 0 ? 'emoji' : 'emoji-pin',
                    icon: clusterHubEmojis[i],
                    markerColor: clusterHubColors[i],
                },
            });
        }

        clusterGpu.syncMarkers(markers);

        const geojsonLayers: GeoJsonGpuInput[] = [
            {
                layerId: 'emoji-hazards',
                filePath: 'Secunda/EmojiHazards.geojson',
                visible: true,
                zOrder: 10,
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: {
                                name: 'Chris Hani Cemetery Ext 19',
                                'legend-label': 'Cemetery',
                                'marker-emoji': '🪦',
                                'marker-color': '#7c3aed',
                            },
                            geometry: {
                                type: 'Point',
                                coordinates: [
                                    GEOJSON_CEMETERY_COORD[1],
                                    GEOJSON_CEMETERY_COORD[0],
                                ],
                            },
                        },
                        {
                            type: 'Feature',
                            properties: {
                                name: 'East Flare Monitoring Point',
                                'legend-label': 'Flare',
                                'marker-symbol': '🔥',
                                'marker-shape': 'emoji',
                            },
                            geometry: {
                                type: 'Point',
                                coordinates: [
                                    GEOJSON_FLARE_COORD[1],
                                    GEOJSON_FLARE_COORD[0],
                                ],
                            },
                        },
                    ],
                },
            },
        ];

        const geojsonGpu = new GeoJsonGpuLayer(engine);
        this.geojsonGpu = geojsonGpu;
        geojsonGpu.syncLayers(geojsonLayers);

        const rawMap = engine.getRawMap();
        this.trackedSpriteIds = [
            factoryPin.id,
            hotelPin.id,
            waterFloat.id,
            cemeteryGeoPin.id,
            flareGeoFloat.id,
        ];

        this.interaction = new InteractionController(engine, {
            onHoverChange: (next) => {
                const desc = describeHitTarget(next);
                this.lastHoverTarget = desc;
                this.hoverHistory.push(desc);
                if (next.kind === 'marker') {
                    this.clusterGpu?.setHoveredMarker(next.markerId);
                } else {
                    this.clusterGpu?.setHoveredMarker(null);
                }
            },
            onClick: (target) => {
                this.clickHistory.push(describeHitTarget(target));
            },
        });

        await nextFrames(getOwnerWindow(viewDiv), 3);
        await waitForIdle(engine, 6000);
        await nextFrames(getOwnerWindow(viewDiv), 2);

        const readSourceFeatures = (
            sourceId: string,
        ): Array<{ properties?: Record<string, unknown> }> => {
            const src = rawMap?.getSource(sourceId) as
                | {
                      serialize?: () => {
                          data?: {
                              features?: Array<{
                                  properties?: Record<string, unknown>;
                              }>;
                          };
                      };
                  }
                | undefined;
            return src?.serialize?.()?.data?.features ?? [];
        };

        const markerFeatures = readSourceFeatures('mv-markers');
        const hotelFeature = markerFeatures.find(
            (f) => f.properties?._mvId === 'standalone-hotel',
        );
        const waterFeature = markerFeatures.find(
            (f) => f.properties?._mvId === 'standalone-water',
        );

        const geoPointFeatures = readSourceFeatures('mv-geo-points');
        const cemeteryGeoFeature = geoPointFeatures.find(
            (f) => f.properties?._mvIconAnchor === 'bottom',
        );
        const flareGeoFeature = geoPointFeatures.find(
            (f) => f.properties?._mvIconAnchor === 'center',
        );

        const activeMapSprites = [
            hotelFeature?.properties?._mvSpriteId,
            waterFeature?.properties?._mvSpriteId,
            cemeteryGeoFeature?.properties?._mvShapeSpriteId,
            flareGeoFeature?.properties?._mvShapeSpriteId,
        ].filter((id): id is string => typeof id === 'string' && id.length > 0);
        if (activeMapSprites.length > 0) {
            this.trackedSpriteIds = activeMapSprites;
        }

        const viewportBox: [[number, number], [number, number]] = [
            [0, 0],
            [1280, 800],
        ];
        const renderedMarkers = rawMap
            ? rawMap.queryRenderedFeatures(viewportBox, {
                  layers: [GPU_LAYER_IDS.MARKERS_UNCLUSTERED],
              })
            : [];
        const renderedGeoSymbols = rawMap
            ? rawMap.queryRenderedFeatures(viewportBox, {
                  layers: [GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS],
              })
            : [];

        const gl = getGlContextFromEngine(engine);
        const domMarkerCount =
            document.querySelectorAll('.maplibregl-marker').length;
        const canvasContainer = mapDiv.querySelector(
            '.maplibregl-canvas-container',
        );
        const mapOverlaySvgPaths = canvasContainer
            ? canvasContainer.querySelectorAll('svg path').length
            : 0;

        return {
            isWebGL2: isWebGL2Context(gl),
            glVersion: gl ? String(gl.getParameter(gl.VERSION)) : null,
            glRenderer: gl ? String(gl.getParameter(gl.RENDERER)) : null,
            glErrorCode: gl ? gl.getError() : -1,
            domMarkerCount,
            mapOverlaySvgPaths,
            spriteChecks,
            pinVsFloatingDiffPixels,
            bareVsAccentedDiffPixels,
            anchorChecks: {
                markerHotelAnchor:
                    typeof hotelFeature?.properties?._mvAnchor === 'string'
                        ? hotelFeature.properties._mvAnchor
                        : null,
                markerWaterAnchor:
                    typeof waterFeature?.properties?._mvAnchor === 'string'
                        ? waterFeature.properties._mvAnchor
                        : null,
                geojsonCemeteryAnchor:
                    typeof cemeteryGeoFeature?.properties?._mvIconAnchor ===
                    'string'
                        ? cemeteryGeoFeature.properties._mvIconAnchor
                        : null,
                geojsonFlareAnchor:
                    typeof flareGeoFeature?.properties?._mvIconAnchor ===
                    'string'
                        ? flareGeoFeature.properties._mvIconAnchor
                        : null,
                cemeteryFeatureKey:
                    typeof cemeteryGeoFeature?.properties?._mvKey === 'string'
                        ? cemeteryGeoFeature.properties._mvKey
                        : null,
                flareFeatureKey:
                    typeof flareGeoFeature?.properties?._mvKey === 'string'
                        ? flareGeoFeature.properties._mvKey
                        : null,
                unclusteredLayerCount: renderedMarkers.length,
                geojsonSymbolLayerCount: renderedGeoSymbols.length,
            },
            targets: this.computeTargets(engine),
        };
    }

    private computeTargets(engine: MapEngine): EmojiSimSetupReport['targets'] {
        const hotelTip = engine.project(STANDALONE_HOTEL_COORD);
        const waterCenter = engine.project(STANDALONE_WATER_COORD);
        const cemeteryTip = engine.project(GEOJSON_CEMETERY_COORD);
        const flareCenter = engine.project(GEOJSON_FLARE_COORD);
        const clusterPt = engine.project(CLUSTER_HUB_COORD);
        const emptyPt = engine.project(EMPTY_CORNER_COORD);

        return {
            // 18 px above bottom coordinate tip hits the bottom-anchored teardrop well directly
            hotelPinHit: {
                x: Math.round(hotelTip.x),
                y: Math.round(hotelTip.y - 18),
            },
            // Near top of 46 px bottom-anchored pin body (outside center-anchored ±18 px halo)
            hotelTopBodyHit: {
                x: Math.round(hotelTip.x),
                y: Math.round(hotelTip.y - 38),
            },
            // 8 px below bottom tip (inside ±18 px if wrongly center-anchored, outside bottom-anchored)
            hotelBelowTipMiss: {
                x: Math.round(hotelTip.x),
                y: Math.round(hotelTip.y + 8),
            },
            waterFloatingHit: {
                x: Math.round(waterCenter.x),
                y: Math.round(waterCenter.y),
            },
            // 10 px below center (inside ±18 px center-anchored halo, outside bottom-anchored)
            waterLowerHaloHit: {
                x: Math.round(waterCenter.x),
                y: Math.round(waterCenter.y + 10),
            },
            // 26 px above center (outside ±18 px center-anchored halo, inside 46 px if wrongly bottom-anchored)
            waterAboveMiss: {
                x: Math.round(waterCenter.x),
                y: Math.round(waterCenter.y - 26),
            },
            geojsonCemeteryHit: {
                x: Math.round(cemeteryTip.x),
                y: Math.round(cemeteryTip.y - 15),
            },
            geojsonFlareHit: {
                x: Math.round(flareCenter.x),
                y: Math.round(flareCenter.y),
            },
            clusterCenter: {
                x: Math.round(clusterPt.x),
                y: Math.round(clusterPt.y),
            },
            emptySpace: {
                x: Math.round(emptyPt.x),
                y: Math.round(emptyPt.y),
            },
            dragStart: { x: 240, y: 620 },
            dragEnd: { x: 360, y: 560 },
        };
    }

    public async verifyPopupClearance(): Promise<EmojiPopupClearanceReport> {
        const engine = this.engine;
        const viewDiv = this.viewDiv;
        if (!engine || !viewDiv) {
            throw new Error('EmojiPinsSimHarness not initialized');
        }
        const popupEl = document.createElement('div');
        popupEl.className =
            'mv-marker-popup-container popover hover-popup visible';
        popupEl.style.cssText =
            'position:fixed;width:220px;height:92px;pointer-events:auto;background:#fff;border:1px solid #cbd5e1;border-radius:8px;z-index:20;';
        popupEl.textContent = 'Test Popup';
        viewDiv.appendChild(popupEl);

        let popper: PopperInstance | null = null;
        try {
            const hotelAnchor = createMapVirtualAnchor(
                engine,
                STANDALONE_HOTEL_COORD,
                resolvePinPopupAnchorBounds({ shape: 'emoji-pin' }),
            );
            popper = createPopper(hotelAnchor, popupEl, {
                placement: 'top',
                modifiers: [
                    {
                        name: 'flip',
                        options: {
                            fallbackPlacements: ['bottom', 'right', 'left'],
                        },
                    },
                    {
                        name: 'preventOverflow',
                        options: { boundary: viewDiv, padding: 8 },
                    },
                    { name: 'offset', options: { offset: [0, 6] } },
                ],
            });
            await popper.update();
            const hotelTip = engine.project(STANDALONE_HOTEL_COORD);
            const hotelRect = popupEl.getBoundingClientRect();
            const hotelSpriteTop = hotelTip.y - 46;
            const hotelClearancePx = Math.round(
                hotelSpriteTop - hotelRect.bottom,
            );
            const hotelOverlapsPin =
                hotelRect.bottom > hotelSpriteTop + 1 &&
                hotelRect.top < hotelTip.y &&
                hotelRect.right > hotelTip.x - 18 &&
                hotelRect.left < hotelTip.x + 18;
            const hitEl = document.elementFromPoint(
                Math.round(hotelTip.x),
                Math.round(hotelTip.y - 18),
            );
            const hotelWellElementTag = hitEl ? hitEl.tagName : null;

            const waterAnchor = createMapVirtualAnchor(
                engine,
                STANDALONE_WATER_COORD,
                resolvePinPopupAnchorBounds({ shape: 'emoji' }),
            );
            popper.state.elements.reference = waterAnchor;
            await popper.update();
            const waterCenter = engine.project(STANDALONE_WATER_COORD);
            const waterRect = popupEl.getBoundingClientRect();
            const waterSpriteTop = waterCenter.y - 18;
            const waterClearancePx = Math.round(
                waterSpriteTop - waterRect.bottom,
            );
            const waterOverlapsPin =
                waterRect.bottom > waterSpriteTop + 1 &&
                waterRect.top < waterCenter.y + 18 &&
                waterRect.right > waterCenter.x - 18 &&
                waterRect.left < waterCenter.x + 18;

            return {
                hotelPopupBottom: Math.round(hotelRect.bottom),
                hotelSpriteTop: Math.round(hotelSpriteTop),
                hotelClearancePx,
                hotelOverlapsPin,
                hotelWellElementTag,
                waterPopupBottom: Math.round(waterRect.bottom),
                waterSpriteTop: Math.round(waterSpriteTop),
                waterClearancePx,
                waterOverlapsPin,
            };
        } finally {
            popper?.destroy();
            popupEl.remove();
        }
    }

    public async verifyLabelWellPlacement(): Promise<EmojiLabelPlacementReport> {
        const engine = this.engine;
        const clusterGpu = this.clusterGpu;
        const rawMap = engine?.getRawMap();
        if (!engine || !clusterGpu || !rawMap) {
            throw new Error('EmojiPinsSimHarness not initialized');
        }
        const win = getOwnerWindow(this.viewDiv);
        const badgedCoord: [number, number] = [-26.515, 29.132];
        const badgedId = 'label-check-badged';

        try {
            clusterGpu.upsertMarker({
                id: badgedId,
                location: geoLatLng(badgedCoord[0], badgedCoord[1]),
                title: 'Badged Pin',
                icon: {
                    shape: 'emoji-pin',
                    icon: '⛏️',
                    markerColor: '#d63e2a',
                    badges: [{ badge: '!', backColor: '#000000' }],
                },
            });
            clusterGpu.setMarkerLabelsMode('right');
            await nextFrames(win, 3);
            await waitForIdle(engine, 5000);
            await nextFrames(win, 2);

            const hotelTip = engine.project(STANDALONE_HOTEL_COORD);
            const badgedTip = engine.project(badgedCoord);
            const hasLabelAt = (
                x: number,
                y: number,
                expectedId: string,
            ): boolean => {
                const hits = rawMap.queryRenderedFeatures([x, y], {
                    layers: [GPU_LAYER_IDS.MARKERS_LABELS],
                });
                return hits.some((f) => f.properties?._mvId === expectedId);
            };

            const hotelLabelHitAtWellCenter = hasLabelAt(
                hotelTip.x + 28,
                hotelTip.y - 27,
                'standalone-hotel',
            );
            const hotelLabelMissAtTipBase = !hasLabelAt(
                hotelTip.x + 28,
                hotelTip.y - 4,
                'standalone-hotel',
            );
            const measureLabelVerticalCenterOffset = (
                probeX: number,
                tipY: number,
                expectedId: string,
            ): number | null => {
                let minOffset: number | null = null;
                let maxOffset: number | null = null;
                for (let dy = -56; dy <= -4; dy++) {
                    if (hasLabelAt(probeX, tipY + dy, expectedId)) {
                        if (minOffset === null) minOffset = dy;
                        maxOffset = dy;
                    }
                }
                if (minOffset === null || maxOffset === null) return null;
                return (minOffset + maxOffset) / 2;
            };
            const measureLabelLeftEdgeOffset = (
                tipX: number,
                probeY: number,
                expectedId: string,
            ): number | null => {
                for (let dx = 10; dx <= 40; dx++) {
                    if (hasLabelAt(tipX + dx, probeY, expectedId)) {
                        return dx;
                    }
                }
                return null;
            };

            const hotelLabelCenterOffsetY = measureLabelVerticalCenterOffset(
                hotelTip.x + 28,
                hotelTip.y,
                'standalone-hotel',
            );
            const badgedLabelHitAtClearedOffset = hasLabelAt(
                badgedTip.x + 32,
                badgedTip.y - 31,
                badgedId,
            );
            const badgedLabelCenterOffsetY = measureLabelVerticalCenterOffset(
                badgedTip.x + 32,
                badgedTip.y,
                badgedId,
            );
            const badgedLabelLeftOffsetX = measureLabelLeftEdgeOffset(
                badgedTip.x,
                badgedTip.y - 31,
                badgedId,
            );
            const badgedTopBadgeFreeOfLabel = !hasLabelAt(
                badgedTip.x + 21,
                badgedTip.y - 46,
                badgedId,
            );
            const badgedBottomBadgeFreeOfLabel = !hasLabelAt(
                badgedTip.x + 21,
                badgedTip.y - 20,
                badgedId,
            );

            const gl = getGlContextFromEngine(engine);
            return {
                hotelLabelHitAtWellCenter,
                hotelLabelMissAtTipBase,
                hotelLabelCenterOffsetY,
                badgedLabelHitAtClearedOffset,
                badgedLabelCenterOffsetY,
                badgedLabelLeftOffsetX,
                badgedTopBadgeFreeOfLabel,
                badgedBottomBadgeFreeOfLabel,
                glErrorCode: gl ? gl.getError() : -1,
            };
        } finally {
            clusterGpu.removeMarker(badgedId);
            clusterGpu.setMarkerLabelsMode('off');
            await nextFrames(win, 2);
            await waitForIdle(engine, 5000);
        }
    }

    public async inspectClusterZoomStates(): Promise<ClusterZoomStateReport> {
        const engine = this.engine;
        const rawMap = engine?.getRawMap();
        if (!engine || !rawMap) {
            throw new Error('EmojiPinsSimHarness not initialized');
        }
        const win = getOwnerWindow(this.viewDiv);

        // 1. Zoom out to trigger Supercluster merge into donut cluster(s)
        engine.setView(CLUSTER_HUB_COORD, 9.5, { animate: false });
        await nextFrames(win, 3);
        await waitForIdle(engine, 5000);
        await nextFrames(win, 2);

        const viewportBox: [[number, number], [number, number]] = [
            [0, 0],
            [1280, 800],
        ];
        const zoomOutLevel = engine.getZoom();
        const clusterGpu = this.clusterGpu;
        if (!clusterGpu) {
            throw new Error('MarkerClusterGpuLayer not initialized');
        }
        const zoomOutClusters = rawMap.queryRenderedFeatures(viewportBox, {
            layers: [GPU_LAYER_IDS.MARKERS_CLUSTERS],
        });
        const firstClusterProps =
            (zoomOutClusters[0]?.properties as Record<string, unknown>) ?? null;
        const expectedClusterSpriteId = firstClusterProps
            ? evaluateClusterSpriteIdFromProps(
                  firstClusterProps,
                  clusterGpu.getClusterPalette(),
                  clusterGpu.getPaletteGeneration(),
                  false,
              )
            : '';
        const atlasHasClusterSprite = Boolean(
            expectedClusterSpriteId &&
            rawMap.hasImage(expectedClusterSpriteId) &&
            engine.getSpriteAtlas().has(expectedClusterSpriteId),
        );

        // 2. Zoom in cleanly past clusterRadius spacing to trigger split into individual emoji-pin + emoji sprites
        engine.setView(CLUSTER_HUB_COORD, 17.5, { animate: false });
        await nextFrames(win, 3);
        await waitForIdle(engine, 5000);
        await nextFrames(win, 2);

        const zoomInLevel = engine.getZoom();
        const zoomInUnclustered = rawMap.queryRenderedFeatures(viewportBox, {
            layers: [GPU_LAYER_IDS.MARKERS_UNCLUSTERED],
        });
        const zoomInClusterEmojiSpritesPresent =
            zoomInUnclustered.length >= 6 &&
            zoomInUnclustered.every((f) => {
                const sid = f.properties?._mvSpriteId;
                return typeof sid === 'string' && rawMap.hasImage(sid);
            });

        // 3. Restore Secunda scene view for CDP mouse hit-testing
        engine.setView(SECUNDA_CENTER, 13, { animate: false });
        await nextFrames(win, 3);
        await waitForIdle(engine, 5000);
        await nextFrames(win, 2);

        const gl = getGlContextFromEngine(engine);
        return {
            zoomOutLevel,
            zoomOutClusterCount: zoomOutClusters.length,
            zoomOutClusterSpriteRegistered:
                zoomOutClusters.length > 0 && atlasHasClusterSprite,
            zoomInLevel,
            zoomInUnclusteredCount: zoomInUnclustered.length,
            zoomInClusterEmojiSpritesPresent,
            restoredTargets: this.computeTargets(engine),
            domMarkerCount:
                document.querySelectorAll('.maplibregl-marker').length,
            glErrorCode: gl ? gl.getError() : -1,
        };
    }

    public resetInteractionState(): EmojiInteractionReport {
        this.lastHoverTarget = 'none';
        this.hoverHistory = [];
        this.clickHistory = [];
        return this.getInteractionState();
    }

    public getInteractionState(): EmojiInteractionReport {
        const engine = this.engine;
        const gl = getGlContextFromEngine(engine);
        const center = engine ? engine.getCenter() : geoLatLng(0, 0);
        const canvasContainer = this.mapDiv?.querySelector(
            '.maplibregl-canvas-container',
        );
        return {
            lastHoverTarget: this.lastHoverTarget,
            hoverHistory: [...this.hoverHistory],
            clickHistory: [...this.clickHistory],
            domMarkerCount:
                document.querySelectorAll('.maplibregl-marker').length,
            mapOverlaySvgPaths: canvasContainer
                ? canvasContainer.querySelectorAll('svg path').length
                : 0,
            glErrorCode: gl ? gl.getError() : -1,
            centerAfterPan: [center.lat, center.lng],
            zoomAfterWheel: engine ? engine.getZoom() : 0,
        };
    }

    public async runContextLossRecovery(): Promise<EmojiContextRecoveryReport> {
        const engine = this.engine;
        const rawMap = engine?.getRawMap();
        const canvas = rawMap?.getCanvas() ?? null;
        const glBefore = getGlContextFromEngine(engine);
        const win = getOwnerWindow(this.viewDiv);

        if (!engine || !rawMap || !canvas || !glBefore) {
            return {
                method: 'synthetic-event',
                lostEventObserved: false,
                restoredEventObserved: false,
                engineActiveAfterRestore: false,
                contextLostAfterRestore: true,
                styleImageMissingEvictedCount: 0,
                styleImageMissingAutoRecovered: false,
                spritesIntactAfterRestore: false,
                renderedMarkersAfterRestore: 0,
                renderedGeoSymbolsAfterRestore: 0,
                domMarkerCount:
                    document.querySelectorAll('.maplibregl-marker').length,
                glErrorCodeAfterRestore: -1,
            };
        }

        // First exercise genuine MapLibre `styleimagemissing` synthesis by removing live sprites
        // from rawMap AND triggering a repaint without calling atlas.handleStyleImageMissing manually!
        let styleImageMissingEvictedCount = 0;
        for (const id of this.trackedSpriteIds) {
            if (rawMap.hasImage(id)) {
                rawMap.removeImage?.(id);
                styleImageMissingEvictedCount++;
            }
        }
        rawMap.triggerRepaint?.();
        await nextFrames(win, 4);
        await waitForIdle(engine, 5000);
        await nextFrames(win, 2);
        const styleImageMissingAutoRecovered =
            styleImageMissingEvictedCount > 0 &&
            this.trackedSpriteIds.every((id) => rawMap.hasImage(id));

        const loseExt = glBefore.getExtension('WEBGL_lose_context');
        let method: 'WEBGL_lose_context' | 'synthetic-event' =
            'synthetic-event';
        let lostEventObserved = false;
        let restoredEventObserved = false;

        const preventDefaultOnLoss = (ev: Event): void => {
            ev.preventDefault();
        };
        canvas.addEventListener('webglcontextlost', preventDefaultOnLoss);

        try {
            const lostPromise = waitForCanvasEvent(
                canvas,
                'webglcontextlost',
                3000,
            );
            if (loseExt) {
                method = 'WEBGL_lose_context';
                loseExt.loseContext();
            } else {
                canvas.dispatchEvent(
                    new Event('webglcontextlost', { cancelable: true }),
                );
            }
            lostEventObserved = await lostPromise;
            await nextFrames(win, 2);

            const restoredPromise = waitForCanvasEvent(
                canvas,
                'webglcontextrestored',
                4000,
            );
            if (loseExt) {
                loseExt.restoreContext();
            } else {
                canvas.dispatchEvent(new Event('webglcontextrestored'));
            }
            restoredEventObserved = await restoredPromise;
            rawMap.triggerRepaint?.();
            await nextFrames(win, 4);
            await waitForIdle(engine, 5000);
            await nextFrames(win, 2);
        } finally {
            canvas.removeEventListener(
                'webglcontextlost',
                preventDefaultOnLoss,
            );
        }

        const spritesIntactAfterRestore = this.trackedSpriteIds.every((id) =>
            rawMap.hasImage(id),
        );
        const viewportBox: [[number, number], [number, number]] = [
            [0, 0],
            [1280, 800],
        ];
        const renderedMarkersAfterRestore = rawMap.queryRenderedFeatures(
            viewportBox,
            { layers: [GPU_LAYER_IDS.MARKERS_UNCLUSTERED] },
        ).length;
        const renderedGeoSymbolsAfterRestore = rawMap.queryRenderedFeatures(
            viewportBox,
            { layers: [GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS] },
        ).length;
        const glAfter = getGlContextFromEngine(engine);

        return {
            method,
            lostEventObserved,
            restoredEventObserved,
            engineActiveAfterRestore: engine.isWebGLActive(),
            contextLostAfterRestore: glAfter ? glAfter.isContextLost() : true,
            styleImageMissingEvictedCount,
            styleImageMissingAutoRecovered,
            spritesIntactAfterRestore,
            renderedMarkersAfterRestore,
            renderedGeoSymbolsAfterRestore,
            domMarkerCount:
                document.querySelectorAll('.maplibregl-marker').length,
            glErrorCodeAfterRestore: glAfter ? glAfter.getError() : -1,
        };
    }

    public getErrors(): string[] {
        return [...runtimeErrors];
    }

    public teardown(): void {
        try {
            this.interaction?.dispose();
        } catch {
            // ignore
        }
        this.interaction = null;

        try {
            this.geojsonGpu?.dispose();
        } catch {
            // ignore
        }
        this.geojsonGpu = null;

        try {
            this.clusterGpu?.dispose();
        } catch {
            // ignore
        }
        this.clusterGpu = null;

        try {
            this.engine?.destroy();
        } catch {
            // ignore
        }
        this.engine = null;

        try {
            this.viewDiv?.remove();
        } catch {
            // ignore
        }
        this.viewDiv = null;
        this.mapDiv = null;
    }
}

const harness = new EmojiPinsSimHarness();
window.addEventListener('error', (ev) => {
    runtimeErrors.push(`window.error: ${ev.message}`);
});
window.addEventListener('unhandledrejection', (ev) => {
    runtimeErrors.push(`unhandledrejection: ${String(ev.reason)}`);
});
window.__mvEmojiSim = harness;
