/**
 * @module harness/fuzz-perf-entry
 *
 * Browser-side Pure-WebGL v7.0 adversarial performance & memory-leak fuzz harness
 * executed inside real Headless Chrome via `scripts/fuzz-perf-browser.ts`.
 */

import { mount as svelteMount, unmount as svelteUnmount } from 'svelte';
import type { ClusterPickerItem } from '../../src/cartography/clusterPickerTypes.ts';
import ClusterPickerPopup from '../../src/components/ClusterPickerPopup.svelte';
import { MapDrawController } from '../../src/edit/mapDrawController.ts';
import {
    flattenRenderableFeatures,
    GeoJsonGpuLayer,
    sanitizeGeoJsonGeometry,
} from '../../src/engine/geojsonGpuLayer.ts';
import { InteractionController } from '../../src/engine/interactionController.ts';
import {
    MapEngine,
    type MapLibreEngineInstanceLike,
} from '../../src/engine/mapEngine.ts';
import {
    type GpuMarkerInput,
    MarkerClusterGpuLayer,
} from '../../src/engine/markerClusterGpuLayer.ts';
import { GeoLatLng } from '../../src/geo/latLng.ts';
import { buildPersistentBasemapBundle } from '../../src/vector/vectorStyleBuilder.ts';
import { WebGLContextPool } from '../../src/vector/webglPool.ts';
import type {
    FuzzSurface1Result,
    FuzzSurface2Result,
    FuzzSurface3Result,
    FuzzSurface4Baseline,
    FuzzSurface4CycleResult,
} from '../fuzz-perf-browser.ts';

interface PerformanceMemory {
    readonly usedJSHeapSize: number;
    readonly totalJSHeapSize: number;
    readonly jsHeapSizeLimit: number;
}

interface PerformanceWithMemory extends Performance {
    readonly memory?: PerformanceMemory;
}

/** Browser global API exposed on `window.__mvWebGlFuzz` for CDP evaluation. */
export interface MvWebGlFuzzApi {
    getEngineErrors(): string[];
    runSurface1(tileBaseUrl: string): Promise<FuzzSurface1Result>;
    runSurface2(tileBaseUrl: string): Promise<FuzzSurface2Result>;
    runSurface3(tileBaseUrl: string): Promise<FuzzSurface3Result>;
    initSurface4Baseline(): FuzzSurface4Baseline;
    runSurface4Cycle(
        cycleIndex: number,
        tileBaseUrl: string,
        baseline: FuzzSurface4Baseline,
    ): Promise<FuzzSurface4CycleResult>;
}

declare global {
    interface Window {
        __mvWebGlFuzz?: MvWebGlFuzzApi;
        __mvFuzzXss?: number;
    }
}

// ── Instrument intervals & document listeners for Surface 4 leak detection ──
type BrowserSetInterval = (
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
) => number;
type BrowserClearInterval = (id?: number) => void;
interface WindowTimerOverrides {
    setInterval: BrowserSetInterval;
    clearInterval: BrowserClearInterval;
}

const activeIntervals = new Set<number>();
const timerWindow = window as unknown as WindowTimerOverrides;
const origSetInterval = timerWindow.setInterval.bind(window);
const origClearInterval = timerWindow.clearInterval.bind(window);
timerWindow.setInterval = (
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
): number => {
    const id = origSetInterval(handler, timeout, ...args);
    activeIntervals.add(id);
    return id;
};
timerWindow.clearInterval = (id?: number): void => {
    if (typeof id === 'number') activeIntervals.delete(id);
    origClearInterval(id);
};

let activeDocListeners = 0;
const origDocAdd: typeof Document.prototype.addEventListener =
    Document.prototype.addEventListener;
const origDocRemove: typeof Document.prototype.removeEventListener =
    Document.prototype.removeEventListener;
const docListenerMap = new WeakMap<
    EventListenerOrEventListenerObject,
    number
>();

function trackedDocAddEventListener(
    this: Document,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    opts?: boolean | AddEventListenerOptions,
): void {
    if (listener === null) return;
    if (
        this === document &&
        (type === 'touchmove' ||
            type === 'keydown' ||
            type === 'mousemove' ||
            type === 'pointermove')
    ) {
        activeDocListeners++;
        docListenerMap.set(listener, (docListenerMap.get(listener) ?? 0) + 1);
    }
    origDocAdd.call(this, type, listener, opts);
}

function trackedDocRemoveEventListener(
    this: Document,
    type: string,
    listener: EventListenerOrEventListenerObject | null,
    opts?: boolean | AddEventListenerOptions,
): void {
    if (listener === null) return;
    if (
        this === document &&
        (type === 'touchmove' ||
            type === 'keydown' ||
            type === 'mousemove' ||
            type === 'pointermove')
    ) {
        const prev = docListenerMap.get(listener) ?? 0;
        if (prev > 0) {
            activeDocListeners--;
            docListenerMap.set(listener, prev - 1);
        }
    }
    origDocRemove.call(this, type, listener, opts);
}

Document.prototype.addEventListener =
    trackedDocAddEventListener as typeof Document.prototype.addEventListener;
Document.prototype.removeEventListener =
    trackedDocRemoveEventListener as typeof Document.prototype.removeEventListener;

const EMBALENHLE: [number, number] = [-26.546, 29.081];
const SYNFUELS: [number, number] = [-26.52, 29.15];
const engineErrors: string[] = [];

function mulberry32(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function nextFrames(count = 2): Promise<void> {
    return new Promise((resolve) => {
        let left = count;
        const tick = () => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
}

function readHeapMB(): number | null {
    const perf = performance as PerformanceWithMemory;
    const mem = perf.memory;
    if (mem && typeof mem.usedJSHeapSize === 'number') {
        return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2));
    }
    return null;
}

function waitStyleLoad(engine: MapEngine, timeoutMs = 8000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw: MapLibreEngineInstanceLike | null = engine.getRawMap();
        if (!raw) {
            resolve(false);
            return;
        }
        if (raw.isStyleLoaded?.()) {
            resolve(true);
            return;
        }
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                raw.off('style.load', onLoad);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onLoad = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('style.load', onLoad);
    });
}

interface WebGlHostBundle {
    host: HTMLDivElement;
    engine: MapEngine;
    pool: WebGLContextPool;
}

function createWebGlHost(hostId: string, tileBaseUrl: string): WebGlHostBundle {
    const existing = document.getElementById(hostId);
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = hostId;
    host.style.cssText =
        'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
    document.body.appendChild(host);

    const pool = new WebGLContextPool({ maxActiveContexts: 6 });
    const basemap = buildPersistentBasemapBundle(
        {
            name: 'Local Blank Tiles',
            urlLight: `${tileBaseUrl}/tile/{z}/{x}/{y}.png`,
            maxZoom: 19,
            currentMode: 'light',
            type: 'raster',
        },
        false,
    );
    const engine = new MapEngine({
        container: host,
        id: hostId,
        center: SYNFUELS,
        zoom: 12,
        initialBasemap: basemap,
        skipAnimations: true,
        pool,
        onError: (err) => engineErrors.push(err?.message || String(err)),
    });
    return { host, engine, pool };
}

window.__mvWebGlFuzz = {
    getEngineErrors(): string[] {
        return [...engineErrors];
    },

    // ── Surface 1: Pathological & Malformed GeoJSON on Pure-WebGL ──
    async runSurface1(tileBaseUrl: string): Promise<FuzzSurface1Result> {
        const { host, engine, pool } = createWebGlHost(
            'mv-fuzz-s1',
            tileBaseUrl,
        );
        let geoJson: GeoJsonGpuLayer | null = null;
        try {
            await waitStyleLoad(engine);
            geoJson = new GeoJsonGpuLayer(engine);

            // 1. Deep GeometryCollection (depth 3,000) must safely truncate/reject without stack overflow
            let deepGeom: GeoJSON.Geometry = {
                type: 'Point',
                coordinates: [29.15, -26.52],
            };
            for (let i = 0; i < 3000; i++) {
                deepGeom = {
                    type: 'GeometryCollection',
                    geometries: [deepGeom],
                };
            }
            const sanitizedDeep = sanitizeGeoJsonGeometry(deepGeom);
            const flattenedDeep = flattenRenderableFeatures(deepGeom);

            // 2. 250k-vertex polygon + degenerate rings + NaN/Infinity + antimeridian flow line
            const ring250k: number[][] = [];
            for (let i = 0; i < 250_000; i++) {
                const a = (i / 250_000) * Math.PI * 2;
                ring250k.push([
                    29.15 + Math.cos(a) * 0.05,
                    -26.52 + Math.sin(a) * 0.05,
                ]);
            }
            ring250k.push([...ring250k[0]]);

            const pathologicalCollection: GeoJSON.FeatureCollection = {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Giant 250k',
                            stroke: '#2563eb',
                            fill: '#3b82f6',
                            'fill-opacity': 0.15,
                        },
                        geometry: { type: 'Polygon', coordinates: [ring250k] },
                    },
                    {
                        type: 'Feature',
                        properties: { name: 'Degenerate empty' },
                        geometry: { type: 'Polygon', coordinates: [[]] },
                    },
                    {
                        type: 'Feature',
                        properties: { name: 'NaN point' },
                        geometry: {
                            type: 'Point',
                            coordinates: [Number.NaN, Number.POSITIVE_INFINITY],
                        },
                    },
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Antimeridian flow',
                            'flow-direction': 'both',
                        },
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [179.8, -26.5],
                                [-179.8, -26.5],
                            ],
                        },
                    },
                ],
            };

            const t0 = performance.now();
            geoJson.syncLayers([
                {
                    layerId: 'fuzz-pathological',
                    filePath: 'Fuzz/pathological.geojson',
                    visible: true,
                    geojson: pathologicalCollection,
                },
            ]);
            await nextFrames(3);
            const mountMs = Number((performance.now() - t0).toFixed(1));

            const canvasContainer = host.querySelector(
                '.maplibregl-canvas-container',
            );
            const mapOverlaySvgPaths = canvasContainer
                ? canvasContainer.querySelectorAll('svg path').length
                : -1;

            return {
                deepGeometryCollectionHandledSafely:
                    sanitizedDeep === null && flattenedDeep.length === 0,
                mountedValidFeatures: geoJson.getFeatureCount(),
                mountMs,
                mapOverlaySvgPaths,
                webglCanvasCount: host.querySelectorAll('canvas').length,
            };
        } finally {
            geoJson?.dispose();
            engine.destroy();
            pool.disposeAll();
            host.remove();
            await nextFrames(1);
        }
    },

    // ── Surface 2: 50 Rapid Camera Jumps + 30 Marker Upsert/Remove Churn Cycles ──
    async runSurface2(tileBaseUrl: string): Promise<FuzzSurface2Result> {
        const { host, engine, pool } = createWebGlHost(
            'mv-fuzz-s2',
            tileBaseUrl,
        );
        let geoJson: GeoJsonGpuLayer | null = null;
        let markers: MarkerClusterGpuLayer | null = null;
        try {
            await waitStyleLoad(engine);
            geoJson = new GeoJsonGpuLayer(engine);
            markers = new MarkerClusterGpuLayer(engine, {
                clusterEnabled: true,
            });

            const initialMarkers: GpuMarkerInput[] = [];
            for (let i = 0; i < 400; i++) {
                initialMarkers.push({
                    id: `m-${i}`,
                    location: new GeoLatLng(
                        -26.6 + (i % 20) * 0.01,
                        29.0 + Math.floor(i / 20) * 0.01,
                    ),
                    title: `Site ${i}`,
                    icon: {
                        shape: 'circle',
                        markerColor: i % 2 === 0 ? 'red' : 'blue',
                        icon: 'camera',
                        prefix: 'lucide',
                    },
                });
            }
            markers.syncMarkers(initialMarkers);
            await nextFrames(2);

            const tStorm0 = performance.now();
            for (let i = 0; i < 50; i++) {
                engine.jumpTo({
                    center: [
                        SYNFUELS[0] + ((i % 7) - 3) * 0.015,
                        SYNFUELS[1] + ((i % 5) - 2) * 0.015,
                    ],
                    zoom: 10 + (i % 9),
                    bearing: (i * 17) % 360,
                    pitch: (i * 9) % 45,
                });
            }
            await nextFrames(2);
            const stormMs = Number((performance.now() - tStorm0).toFixed(1));

            for (let c = 0; c < 30; c++) {
                markers.upsertMarker({
                    id: 'reentry-pin',
                    location: GeoLatLng.from(SYNFUELS),
                    title: `Reentry #${c}`,
                    icon: {
                        shape: 'star',
                        markerColor: 'orange',
                        icon: 'flame',
                        prefix: 'lucide',
                    },
                });
                markers.removeMarker('reentry-pin');
            }
            await nextFrames(1);

            return {
                cameraStorm50Ms: stormMs,
                markerCountAfter30Reentries: markers.getMarkerCount(),
                expectedMarkerCount: initialMarkers.length,
            };
        } finally {
            markers?.dispose();
            geoJson?.dispose();
            engine.destroy();
            pool.disposeAll();
            host.remove();
            await nextFrames(1);
        }
    },

    // ── Surface 3: Svelte 5 ClusterPickerPopup 1 / 7 / 18 / 250-Pin Churn & mXSS Check ──
    async runSurface3(tileBaseUrl: string): Promise<FuzzSurface3Result> {
        const { host, engine, pool } = createWebGlHost(
            'mv-fuzz-s3',
            tileBaseUrl,
        );
        try {
            await waitStyleLoad(engine);
            const atlas = engine.getSpriteAtlas();
            const pngUrl = atlas.renderPinToDataUrl({
                shape: 'circle',
                markerColor: 'red',
                icon: 'camera',
                prefix: 'lucide',
            });

            const makeItems = (
                count: number,
                label: string,
            ): ClusterPickerItem[] =>
                Array.from({ length: count }, (_, i) => ({
                    id: `${label}-${i}`,
                    markerId: `${label}-${i}`,
                    title:
                        `${label} #${i + 1}` +
                        (i % 20 === 0
                            ? ' <img src=x onerror="window.__mvFuzzXss=1"><script>window.__mvFuzzXss=2</script>'
                            : ''),
                    subtitle: `Stacks/${label}-${i}.md`,
                    tags: ['#secunda', `#group-${i % 5}`],
                    color: '#dc2626',
                    iconDataUrl: pngUrl,
                    location: GeoLatLng.from(EMBALENHLE),
                }));

            const stacks: ClusterPickerItem[][] = [
                makeItems(1, 'One'),
                makeItems(7, 'eMbalenhle'),
                makeItems(18, 'Secunda'),
                makeItems(250, 'Synfuels250'),
            ];

            let activeComp: ReturnType<typeof svelteMount> | null = null;
            let activeOverlay: HTMLDivElement | null = null;
            const closePicker = (): void => {
                if (activeComp) {
                    svelteUnmount(activeComp);
                    activeComp = null;
                }
                if (activeOverlay) {
                    activeOverlay.remove();
                    activeOverlay = null;
                }
            };
            let selectedCount = 0;
            const openPicker = (items: ClusterPickerItem[]): void => {
                closePicker();
                activeOverlay = document.createElement('div');
                activeOverlay.className = 'mv-cluster-picker-overlay';
                host.appendChild(activeOverlay);
                activeComp = svelteMount(ClusterPickerPopup, {
                    target: activeOverlay,
                    props: {
                        items,
                        onSelect: () => {
                            selectedCount++;
                            closePicker();
                        },
                        onClose: closePicker,
                    },
                });
            };

            // Warmup JIT
            openPicker(stacks[1]);
            closePicker();

            // Measure 250-pin open
            window.__mvFuzzXss = undefined;
            const t250 = performance.now();
            openPicker(stacks[3]);
            const open250PinMs = Number((performance.now() - t250).toFixed(2));
            const items250Count = host.querySelectorAll(
                '.mv-cluster-picker-item',
            ).length;

            // Filter inside 250-pin picker
            const searchInput = host.querySelector<HTMLInputElement>(
                '.mv-cluster-picker-search',
            );
            let filteredCount = -1;
            if (searchInput) {
                searchInput.value = '#12';
                searchInput.dispatchEvent(
                    new Event('input', { bubbles: true }),
                );
                await nextFrames(1);
                filteredCount = host.querySelectorAll(
                    '.mv-cluster-picker-item',
                ).length;
            }

            // 60 randomized churn steps
            const rng = mulberry32(0x606060);
            let maxConcurrentPickers = 0;
            for (let step = 0; step < 60; step++) {
                const target = stacks[Math.floor(rng() * stacks.length)];
                const r = rng();
                if (r < 0.6) {
                    openPicker(target);
                    const btn = host.querySelector<HTMLButtonElement>(
                        '.mv-cluster-picker-item',
                    );
                    if (btn && rng() < 0.5) btn.click();
                } else {
                    closePicker();
                }
                const liveCount = host.querySelectorAll(
                    '.mv-cluster-picker-overlay',
                ).length;
                if (liveCount > maxConcurrentPickers) {
                    maxConcurrentPickers = liveCount;
                }
            }
            closePicker();
            await nextFrames(1);

            return {
                open250PinMs,
                items250Count,
                filteredCountForHash12: filteredCount,
                maxConcurrentPickers,
                pickersAfterClose: host.querySelectorAll(
                    '.mv-cluster-picker-overlay',
                ).length,
                xssTriggered: Boolean(window.__mvFuzzXss),
                selectedCount,
                pngIconValid:
                    typeof pngUrl === 'string' &&
                    pngUrl.startsWith('data:image/png;base64,'),
            };
        } finally {
            engine.destroy();
            pool.disposeAll();
            host.remove();
            await nextFrames(1);
        }
    },

    // ── Surface 4: 25-Cycle Full Lifecycle Heap & Resource Leak Audit ──
    initSurface4Baseline(): FuzzSurface4Baseline {
        return {
            baselineDomNodes: document.querySelectorAll('*').length,
            baselineIntervals: activeIntervals.size,
            baselineDocListeners: activeDocListeners,
            heapMB: readHeapMB(),
        };
    },

    async runSurface4Cycle(
        cycleIndex: number,
        tileBaseUrl: string,
        baseline: FuzzSurface4Baseline,
    ): Promise<FuzzSurface4CycleResult> {
        const { host, engine, pool } = createWebGlHost(
            'mv-fuzz-s4',
            tileBaseUrl,
        );
        await waitStyleLoad(engine);
        const geoJson = new GeoJsonGpuLayer(engine);
        const markers = new MarkerClusterGpuLayer(engine, {
            clusterEnabled: true,
        });
        const interaction = new InteractionController(engine, {});
        const draw = new MapDrawController(engine, {});

        markers.syncMarkers(
            Array.from({ length: 200 }, (_, i) => ({
                id: `c-${i}`,
                location: new GeoLatLng(
                    -26.55 + (i % 15) * 0.008,
                    29.05 + Math.floor(i / 15) * 0.008,
                ),
                title: `Cycle Pin ${i}`,
                icon: {
                    shape: 'circle',
                    markerColor: 'green',
                    icon: 'camera',
                    prefix: 'lucide',
                },
            })),
        );
        engine.jumpTo({ center: EMBALENHLE, zoom: 17 });
        await nextFrames(1);

        draw.dispose();
        interaction.dispose();
        markers.dispose();
        geoJson.dispose();
        engine.destroy();
        pool.disposeAll();
        host.remove();
        await nextFrames(1);

        return {
            cycle: cycleIndex,
            domNodeDelta:
                document.querySelectorAll('*').length -
                baseline.baselineDomNodes,
            activeIntervalsDelta:
                activeIntervals.size - baseline.baselineIntervals,
            docListenerDelta:
                activeDocListeners - baseline.baselineDocListeners,
            orphanCanvases: document.querySelectorAll('canvas').length,
            orphanPickers: document.querySelectorAll(
                '.mv-cluster-picker-overlay, .mv-cluster-hover-tooltip',
            ).length,
            heapMB: readHeapMB(),
        };
    },
};
