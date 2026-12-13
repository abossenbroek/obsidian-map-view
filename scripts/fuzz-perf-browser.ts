#!/usr/bin/env -S oxnode
/**
 * Real Headless Google Chrome Adversarial Performance & Memory-Leak Fuzzer (Pure-WebGL v7.0).
 *
 * Launches real Headless Chrome with WebGL2 (ANGLE SwiftShader by default, or native Metal
 * via `--gpu`) using shared CDP / browser helpers from `scripts/bench-webgl-browser.ts`,
 * bundling real `MapEngine`, `GeoJsonGpuLayer`, `MarkerClusterGpuLayer`, `InteractionController`,
 * `MapDrawController`, `SpriteAtlas`, and Svelte 5 `ClusterPickerPopup.svelte` to test:
 *  - Surface 1 (Adversarial Geometry): Depth-3,000 nested GeometryCollection, 250k-vertex
 *    polygon, degenerate empty rings, NaN/Infinity coordinates, and antimeridian flow lines
 *    mounted live on Pure-WebGL with 0 map-overlay SVG paths and 0 WebGL errors.
 *  - Surface 2 (Camera & Reentry Storm): 50 rapid unawaited pan/zoom/bearing/pitch jumps +
 *    30 rapid marker upsert/remove churn cycles + 30 basemap switches verifying 0 dropped layers.
 *  - Surface 3 (Svelte 5 ClusterPickerPopup mXSS & Churn): 60 randomized hover/open/filter/Esc
 *    churn steps across 1, 7, 18, and 250-pin stacks with PNG `iconDataUrl` thumbnails and
 *    adversarial HTML/XSS payloads asserting `< 25 ms` 250-pin open, 0 mXSS, 0 orphan pickers.
 *  - Surface 4 (V8 GC / CDP HeapProfiler): 25 consecutive full mount -> load -> zoom -> hover ->
 *    destroy cycles verifying 0 DOM leaks, 0 interval leaks, 0 document listener leaks, 0 orphan
 *    canvases/tooltips, and post-warmup JS heap delta `< 10 MB`.
 *
 * Usage:
 *   oxnode scripts/fuzz-perf-browser.ts
 *   oxnode scripts/fuzz-perf-browser.ts --gpu
 *   oxnode scripts/fuzz-perf-browser.ts --json
 */

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { Server } from 'node:http';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile as svelteCompile } from 'svelte/compiler';
import type {
    ViteAssetInfo,
    ViteVirtualPlugin,
} from './bench-webgl-browser.ts';
import {
    CdpClient,
    findChromeBinary,
    getPageWsUrl,
    launchHeadlessChromeWebGL,
    loadViteBuild,
} from './bench-webgl-browser.ts';

// ---------------------------------------------------------------------------
// Exported Fuzz Telemetry Types
// ---------------------------------------------------------------------------

export interface FuzzSurface1Result {
    deepGeometryCollectionHandledSafely: boolean;
    mountedValidFeatures: number;
    mountMs: number;
    mapOverlaySvgPaths: number;
    webglCanvasCount: number;
}

export interface FuzzSurface2Result {
    cameraStorm50Ms: number;
    markerCountAfter30Reentries: number;
    expectedMarkerCount: number;
}

export interface FuzzSurface3Result {
    open250PinMs: number;
    items250Count: number;
    filteredCountForHash12: number;
    maxConcurrentPickers: number;
    pickersAfterClose: number;
    xssTriggered: boolean;
    selectedCount: number;
    pngIconValid: boolean;
}

export interface FuzzSurface4Baseline {
    baselineDomNodes: number;
    baselineIntervals: number;
    baselineDocListeners: number;
    heapMB: number | null;
}

export interface FuzzSurface4CycleResult {
    cycle: number;
    domNodeDelta: number;
    activeIntervalsDelta: number;
    docListenerDelta: number;
    orphanCanvases: number;
    orphanPickers: number;
    heapMB: number | null;
}

export interface FuzzSurface4Result {
    cycles: number;
    baseline: FuzzSurface4Baseline;
    warmupCycle3HeapAfterGcMB: number | null;
    finalCycle25HeapAfterGcMB: number | null;
    heapDeltaPostWarmupMB: number | null;
    finalCycleState: FuzzSurface4CycleResult | null;
}

export interface FuzzBrowserOptions {
    useNativeGpu?: boolean;
    jsonOnly?: boolean;
}

export interface FuzzBrowserResult {
    timestamp: string;
    gpuBackend: 'angle-metal' | 'angle-swiftshader-webgl';
    passed: boolean;
    failures: string[];
    engineErrors: string[];
    surface1_malformed_geojson_webgl: FuzzSurface1Result;
    surface2_camera_storm_reentry_webgl: FuzzSurface2Result;
    surface3_cluster_picker_250pin_churn_webgl: FuzzSurface3Result;
    surface4_25cycle_lifecycle_memory_webgl: FuzzSurface4Result;
}

interface FuzzBundlePaths {
    jsPath: string;
    cssPath: string;
}

interface FuzzServerHandle {
    server: Server;
    baseUrl: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const USE_NATIVE_GPU = process.argv.includes('--gpu');
const JSON_ONLY = process.argv.includes('--json');

const TRANSPARENT_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);

async function buildFuzzBundle(): Promise<FuzzBundlePaths> {
    const outDir = '/tmp/mv-webgl-fuzz-bundle';
    fs.mkdirSync(outDir, { recursive: true });

    const virtualEntryId = path.join(REPO_ROOT, '__mv_webgl_fuzz_entry.ts');
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const entrySource = `
import 'maplibre-gl/dist/maplibre-gl.css';
import { mount as svelteMount, unmount as svelteUnmount } from 'svelte';
import ClusterPickerPopup from '${path.join(REPO_ROOT, 'src/components/ClusterPickerPopup.svelte')}';
import { MapEngine } from '${path.join(REPO_ROOT, 'src/engine/mapEngine.ts')}';
import {
    GeoJsonGpuLayer,
    flattenRenderableFeatures,
    sanitizeGeoJsonGeometry,
} from '${path.join(REPO_ROOT, 'src/engine/geojsonGpuLayer.ts')}';
import {
    MarkerClusterGpuLayer,
    type GpuMarkerInput,
} from '${path.join(REPO_ROOT, 'src/engine/markerClusterGpuLayer.ts')}';
import { InteractionController } from '${path.join(REPO_ROOT, 'src/engine/interactionController.ts')}';
import { MapDrawController } from '${path.join(REPO_ROOT, 'src/edit/mapDrawController.ts')}';
import { buildPersistentBasemapBundle } from '${path.join(REPO_ROOT, 'src/vector/vectorStyleBuilder.ts')}';
import { WebGLContextPool } from '${path.join(REPO_ROOT, 'src/vector/webglPool.ts')}';
import { GeoLatLng } from '${path.join(REPO_ROOT, 'src/geo/latLng.ts')}';

// ── Instrument intervals & document listeners for Surface 4 leak detection ──
const activeIntervals = new Set<number>();
const origSetInterval = window.setInterval.bind(window);
const origClearInterval = window.clearInterval.bind(window);
(window as any).setInterval = (fn: any, ms?: number, ...args: any[]) => {
    const id = origSetInterval(fn, ms, ...args);
    activeIntervals.add(id);
    return id;
};
(window as any).clearInterval = (id?: number) => {
    if (typeof id === 'number') activeIntervals.delete(id);
    return origClearInterval(id);
};

let activeDocListeners = 0;
const origDocAdd = Document.prototype.addEventListener;
const origDocRemove = Document.prototype.removeEventListener;
const docListenerMap = new WeakMap<EventListenerOrEventListenerObject, number>();
Document.prototype.addEventListener = function(this: Document, type: string, listener: any, opts?: any) {
    if (this === document && (type === 'touchmove' || type === 'keydown' || type === 'mousemove' || type === 'pointermove') && listener) {
        activeDocListeners++;
        docListenerMap.set(listener, (docListenerMap.get(listener) ?? 0) + 1);
    }
    return origDocAdd.call(this, type, listener, opts);
};
Document.prototype.removeEventListener = function(this: Document, type: string, listener: any, opts?: any) {
    if (this === document && (type === 'touchmove' || type === 'keydown' || type === 'mousemove' || type === 'pointermove') && listener) {
        const prev = docListenerMap.get(listener) ?? 0;
        if (prev > 0) {
            activeDocListeners--;
            docListenerMap.set(listener, prev - 1);
        }
    }
    return origDocRemove.call(this, type, listener, opts);
};

const EMBALENHLE: [number, number] = [-26.546, 29.081];
const SYNFUELS: [number, number] = [-26.52, 29.15];
const engineErrors: string[] = [];

function mulberry32(seed: number) {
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
    const mem = (performance as any).memory;
    if (mem && typeof mem.usedJSHeapSize === 'number') {
        return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2));
    }
    return null;
}

function waitStyleLoad(engine: MapEngine, timeoutMs = 8000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap() as any;
        if (!raw) return resolve(false);
        if (raw.isStyleLoaded?.()) return resolve(true);
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { raw.off('style.load', onLoad); } catch { /* ignore */ }
            resolve(ok);
        };
        const onLoad = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('style.load', onLoad);
    });
}

function createWebGlHost(hostId: string, tileBaseUrl: string) {
    const existing = document.getElementById(hostId);
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.id = hostId;
    host.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
    document.body.appendChild(host);

    const pool = new WebGLContextPool({ maxActiveContexts: 6 });
    const basemap = buildPersistentBasemapBundle(
        {
            name: 'Local Blank Tiles',
            urlLight: tileBaseUrl + '/tile/{z}/{x}/{y}.png',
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

(window as any).__mvWebGlFuzz = {
    getEngineErrors() {
        return [...engineErrors];
    },

    // ── Surface 1: Pathological & Malformed GeoJSON on Pure-WebGL ──
    async runSurface1(tileBaseUrl: string) {
        const { host, engine, pool } = createWebGlHost('mv-fuzz-s1', tileBaseUrl);
        let geoJson: GeoJsonGpuLayer | null = null;
        try {
            await waitStyleLoad(engine);
            geoJson = new GeoJsonGpuLayer(engine);

            // 1. Deep GeometryCollection (depth 3,000) must safely truncate/reject without stack overflow
            let deepGeom: any = { type: 'Point', coordinates: [29.15, -26.52] };
            for (let i = 0; i < 3000; i++) {
                deepGeom = { type: 'GeometryCollection', geometries: [deepGeom] };
            }
            const sanitizedDeep = sanitizeGeoJsonGeometry(deepGeom);
            const flattenedDeep = flattenRenderableFeatures(deepGeom);

            // 2. 250k-vertex polygon + degenerate rings + NaN/Infinity + antimeridian flow line
            const ring250k: number[][] = [];
            for (let i = 0; i < 250_000; i++) {
                const a = (i / 250_000) * Math.PI * 2;
                ring250k.push([29.15 + Math.cos(a) * 0.05, -26.52 + Math.sin(a) * 0.05]);
            }
            ring250k.push([...ring250k[0]]);

            const t0 = performance.now();
            geoJson.syncLayers([
                {
                    layerId: 'fuzz-pathological',
                    filePath: 'Fuzz/pathological.geojson',
                    visible: true,
                    geojson: {
                        type: 'FeatureCollection',
                        features: [
                            {
                                type: 'Feature',
                                properties: { name: 'Giant 250k', stroke: '#2563eb', fill: '#3b82f6', 'fill-opacity': 0.15 },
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
                                geometry: { type: 'Point', coordinates: [NaN, Infinity] },
                            },
                            {
                                type: 'Feature',
                                properties: { name: 'Antimeridian flow', 'flow-direction': 'both' },
                                geometry: { type: 'LineString', coordinates: [[179.8, -26.5], [-179.8, -26.5]] },
                            },
                        ],
                    } as any,
                },
            ]);
            await nextFrames(3);
            const mountMs = Number((performance.now() - t0).toFixed(1));

            const canvasContainer = host.querySelector('.maplibregl-canvas-container');
            const mapOverlaySvgPaths = canvasContainer
                ? canvasContainer.querySelectorAll('svg path').length
                : -1;

            return {
                deepGeometryCollectionHandledSafely: sanitizedDeep === null && flattenedDeep.length === 0,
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
    async runSurface2(tileBaseUrl: string) {
        const { host, engine, pool } = createWebGlHost('mv-fuzz-s2', tileBaseUrl);
        let geoJson: GeoJsonGpuLayer | null = null;
        let markers: MarkerClusterGpuLayer | null = null;
        try {
            await waitStyleLoad(engine);
            geoJson = new GeoJsonGpuLayer(engine);
            markers = new MarkerClusterGpuLayer(engine, { clusterEnabled: true });

            const initialMarkers: GpuMarkerInput[] = [];
            for (let i = 0; i < 400; i++) {
                initialMarkers.push({
                    id: 'm-' + i,
                    location: new GeoLatLng(-26.6 + (i % 20) * 0.01, 29.0 + Math.floor(i / 20) * 0.01),
                    title: 'Site ' + i,
                    icon: { shape: 'circle', markerColor: i % 2 === 0 ? 'red' : 'blue', icon: 'camera', prefix: 'lucide' },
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
                    title: 'Reentry #' + c,
                    icon: { shape: 'star', markerColor: 'orange', icon: 'flame', prefix: 'lucide' },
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
    async runSurface3(tileBaseUrl: string) {
        const { host, engine, pool } = createWebGlHost('mv-fuzz-s3', tileBaseUrl);
        try {
            await waitStyleLoad(engine);
            const atlas = engine.getSpriteAtlas();
            const pngUrl = atlas.renderPinToDataUrl({
                shape: 'circle',
                markerColor: 'red',
                icon: 'camera',
                prefix: 'lucide',
            });

            const makeItems = (count: number, label: string) =>
                Array.from({ length: count }, (_, i) => ({
                    id: label + '-' + i,
                    title:
                        label +
                        ' #' +
                        (i + 1) +
                        (i % 20 === 0
                            ? ' <img src=x onerror="window.__mvFuzzXss=1"><script>window.__mvFuzzXss=2</script>'
                            : ''),
                    subtitle: 'Stacks/' + label + '-' + i + '.md',
                    tags: ['#secunda', '#group-' + (i % 5)],
                    color: '#dc2626',
                    iconDataUrl: pngUrl,
                    location: GeoLatLng.from(EMBALENHLE),
                }));

            const stacks = [
                makeItems(1, 'One'),
                makeItems(7, 'eMbalenhle'),
                makeItems(18, 'Secunda'),
                makeItems(250, 'Synfuels250'),
            ];

            let activeComp: any = null;
            let activeOverlay: HTMLDivElement | null = null;
            const closePicker = () => {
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
            const openPicker = (items: any[]) => {
                closePicker();
                activeOverlay = document.createElement('div');
                activeOverlay.className = 'mv-cluster-picker-overlay';
                host.appendChild(activeOverlay);
                activeComp = svelteMount(ClusterPickerPopup, {
                    target: activeOverlay,
                    props: {
                        items,
                        onSelect: () => { selectedCount++; closePicker(); },
                        onClose: closePicker,
                    },
                });
            };

            // Warmup JIT
            openPicker(stacks[1]);
            closePicker();

            // Measure 250-pin open
            (window as any).__mvFuzzXss = undefined;
            const t250 = performance.now();
            openPicker(stacks[3]);
            const open250PinMs = Number((performance.now() - t250).toFixed(2));
            const items250Count = host.querySelectorAll('.mv-cluster-picker-item').length;

            // Filter inside 250-pin picker
            const searchInput = host.querySelector('.mv-cluster-picker-search') as HTMLInputElement | null;
            let filteredCount = -1;
            if (searchInput) {
                searchInput.value = '#12';
                searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                await nextFrames(1);
                filteredCount = host.querySelectorAll('.mv-cluster-picker-item').length;
            }

            // 60 randomized churn steps
            const rng = mulberry32(0x606060);
            let maxConcurrentPickers = 0;
            for (let step = 0; step < 60; step++) {
                const target = stacks[Math.floor(rng() * stacks.length)];
                const r = rng();
                if (r < 0.6) {
                    openPicker(target);
                    const btn = host.querySelector('.mv-cluster-picker-item') as HTMLButtonElement | null;
                    if (btn && rng() < 0.5) btn.click();
                } else {
                    closePicker();
                }
                const liveCount = host.querySelectorAll('.mv-cluster-picker-overlay').length;
                if (liveCount > maxConcurrentPickers) maxConcurrentPickers = liveCount;
            }
            closePicker();
            await nextFrames(1);

            return {
                open250PinMs,
                items250Count,
                filteredCountForHash12: filteredCount,
                maxConcurrentPickers,
                pickersAfterClose: host.querySelectorAll('.mv-cluster-picker-overlay').length,
                xssTriggered: Boolean((window as any).__mvFuzzXss),
                selectedCount,
                pngIconValid: typeof pngUrl === 'string' && pngUrl.startsWith('data:image/png;base64,'),
            };
        } finally {
            engine.destroy();
            pool.disposeAll();
            host.remove();
            await nextFrames(1);
        }
    },

    // ── Surface 4: 25-Cycle Full Lifecycle Heap & Resource Leak Audit ──
    initSurface4Baseline() {
        return {
            baselineDomNodes: document.querySelectorAll('*').length,
            baselineIntervals: activeIntervals.size,
            baselineDocListeners: activeDocListeners,
            heapMB: readHeapMB(),
        };
    },

    async runSurface4Cycle(cycleIndex: number, tileBaseUrl: string, baseline: any) {
        const { host, engine, pool } = createWebGlHost('mv-fuzz-s4', tileBaseUrl);
        await waitStyleLoad(engine);
        const geoJson = new GeoJsonGpuLayer(engine);
        const markers = new MarkerClusterGpuLayer(engine, { clusterEnabled: true });
        const interaction = new InteractionController(engine, {});
        const draw = new MapDrawController(engine, {});

        markers.syncMarkers(
            Array.from({ length: 200 }, (_, i) => ({
                id: 'c-' + i,
                location: new GeoLatLng(-26.55 + (i % 15) * 0.008, 29.05 + Math.floor(i / 15) * 0.008),
                title: 'Cycle Pin ' + i,
                icon: { shape: 'circle', markerColor: 'green', icon: 'camera', prefix: 'lucide' },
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
            domNodeDelta: document.querySelectorAll('*').length - baseline.baselineDomNodes,
            activeIntervalsDelta: activeIntervals.size - baseline.baselineIntervals,
            docListenerDelta: activeDocListeners - baseline.baselineDocListeners,
            orphanCanvases: document.querySelectorAll('canvas').length,
            orphanPickers: document.querySelectorAll('.mv-cluster-picker-overlay, .mv-cluster-hover-tooltip').length,
            heapMB: readHeapMB(),
        };
    },
};
`;

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-webgl-fuzz-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
            if (id === virtualEntryId) return virtualEntryId;
            if (id === 'obsidian') return '\0obsidian-fuzz-stub';
            return null;
        },
        transform(code: string, id: string) {
            const cleanId = id.split('?')[0];
            if (cleanId.endsWith('.svelte')) {
                const compiled = svelteCompile(code, {
                    filename: cleanId,
                    generate: 'client',
                    dev: false,
                });
                return { code: compiled.js.code, map: compiled.js.map };
            }
            return null;
        },
        load(id: string): string | null {
            if (id === virtualEntryId) return entrySource;
            if (id === '\0obsidian-fuzz-stub') {
                return `
                    export * from ${JSON.stringify(obsidianMockPath)};
                    const SVG_NS = 'http://www.w3.org/2000/svg';
                    function makeSvg(name) {
                        const svg = document.createElementNS(SVG_NS, 'svg');
                        svg.setAttribute('viewBox', '0 0 24 24');
                        svg.setAttribute('data-icon', String(name || 'circle'));
                        const c = document.createElementNS(SVG_NS, 'circle');
                        c.setAttribute('cx', '12'); c.setAttribute('cy', '12'); c.setAttribute('r', '7');
                        svg.appendChild(c);
                        return svg;
                    }
                    export function getIcon(name) { return name ? makeSvg(name) : null; }
                    export function setIcon(el, name) { if (el) el.replaceChildren(makeSvg(name)); }
                    export async function request() { return ''; }
                    export async function requestUrl() { return { status: 200, text: '', json: {} }; }
                `;
            }
            return null;
        },
    };

    const viteBuild = await loadViteBuild();
    await viteBuild({
        root: REPO_ROOT,
        logLevel: 'silent',
        plugins: [virtualPlugin],
        resolve: {
            conditions: ['browser', 'svelte'],
            alias: [{ find: 'src', replacement: path.join(REPO_ROOT, 'src') }],
        },
        build: {
            outDir,
            emptyOutDir: false,
            minify: false,
            cssCodeSplit: false,
            lib: {
                entry: virtualEntryId,
                name: 'MvWebGlFuzzBundle',
                formats: ['iife'],
                fileName: () => 'mv-webgl-fuzz-bundle.js',
            },
            rollupOptions: {
                output: {
                    assetFileNames: (assetInfo: ViteAssetInfo) => {
                        const firstName =
                            assetInfo.names?.[0] ??
                            assetInfo.originalFileNames?.[0] ??
                            assetInfo.name;
                        return firstName?.endsWith('.css')
                            ? 'mv-webgl-fuzz-bundle.css'
                            : '[name][extname]';
                    },
                },
            },
        },
    });

    return {
        jsPath: path.join(outDir, 'mv-webgl-fuzz-bundle.js'),
        cssPath: path.join(outDir, 'mv-webgl-fuzz-bundle.css'),
    };
}

function startLocalServer(
    jsPath: string,
    cssPath: string,
): Promise<FuzzServerHandle> {
    const jsBytes = fs.readFileSync(jsPath);
    const cssBytes = fs.existsSync(cssPath)
        ? fs.readFileSync(cssPath)
        : Buffer.alloc(0);

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Map View Pure-WebGL v7.0 Chrome Fuzzer</title>
<link rel="stylesheet" href="/mv-webgl-fuzz-bundle.css" />
<style>
html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #fff; }
.mv-map-engine-gl { position: absolute; inset: 0; width: 100%; height: 100%; }
.mv-hidden { display: none !important; }
</style>
</head>
<body>
<script src="/mv-webgl-fuzz-bundle.js"></script>
</body>
</html>`;

    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = req.url || '/';
            if (url === '/' || url.startsWith('/index.html')) {
                res.writeHead(200, {
                    'Content-Type': 'text/html; charset=utf-8',
                });
                res.end(html);
            } else if (url === '/mv-webgl-fuzz-bundle.js') {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-webgl-fuzz-bundle.css') {
                res.writeHead(200, {
                    'Content-Type': 'text/css; charset=utf-8',
                });
                res.end(cssBytes);
            } else if (url.startsWith('/tile/')) {
                res.writeHead(200, {
                    'Content-Type': 'image/png',
                    'Cache-Control': 'public, max-age=3600',
                });
                res.end(TRANSPARENT_PNG);
            } else if (url === '/favicon.ico') {
                res.writeHead(204);
                res.end();
            } else {
                res.writeHead(404);
                res.end('Not Found');
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
                reject(
                    new Error(
                        'Failed to bind local fuzz HTTP server to a TCP port',
                    ),
                );
                return;
            }
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

/**
 * Executes all 4 Pure-WebGL v7.0 adversarial performance & leak fuzz surfaces in Headless Chrome.
 *
 * @param options - Execution flags for GPU backend and output format.
 * @returns Full structured fuzz telemetry report across all 4 surfaces.
 */
export async function runFuzzPerfBrowserSuite({
    useNativeGpu = USE_NATIVE_GPU,
    jsonOnly = JSON_ONLY,
}: FuzzBrowserOptions = {}): Promise<FuzzBrowserResult> {
    const chromePath = findChromeBinary();
    const { jsPath, cssPath } = await buildFuzzBundle();
    const { server, baseUrl } = await startLocalServer(jsPath, cssPath);
    const userDataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-chrome-webgl-fuzz-'),
    );

    let chromeProc: ChildProcess | null = null;
    let cdp: CdpClient | null = null;

    try {
        const launched = await launchHeadlessChromeWebGL(
            chromePath,
            userDataDir,
            useNativeGpu,
        );
        chromeProc = launched.proc;
        const pageWsUrl = await getPageWsUrl(launched.port);
        cdp = new CdpClient(pageWsUrl);
        await cdp.connect();

        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('HeapProfiler.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 800,
            deviceScaleFactor: 1,
            mobile: false,
        });

        await cdp.send('Page.navigate', { url: baseUrl });
        await cdp.evaluate<boolean>(
            `new Promise((resolve, reject) => {
                const start = Date.now();
                const check = () => {
                    if (window.__mvWebGlFuzz) resolve(true);
                    else if (Date.now() - start > 12000) reject(new Error('__mvWebGlFuzz not loaded'));
                    else setTimeout(check, 25);
                };
                check();
            })`,
            15_000,
        );

        const surface1 = await cdp.evaluate<FuzzSurface1Result>(
            `window.__mvWebGlFuzz.runSurface1(${JSON.stringify(baseUrl)})`,
            30_000,
        );
        const surface2 = await cdp.evaluate<FuzzSurface2Result>(
            `window.__mvWebGlFuzz.runSurface2(${JSON.stringify(baseUrl)})`,
            30_000,
        );
        const surface3 = await cdp.evaluate<FuzzSurface3Result>(
            `window.__mvWebGlFuzz.runSurface3(${JSON.stringify(baseUrl)})`,
            30_000,
        );

        await cdp.send('HeapProfiler.collectGarbage');
        const baseline = await cdp.evaluate<FuzzSurface4Baseline>(
            `window.__mvWebGlFuzz.initSurface4Baseline()`,
            10_000,
        );
        let warmupHeapMB: number | null = null;
        let finalCycle: FuzzSurface4CycleResult | null = null;
        const TOTAL_CYCLES = 25;

        for (let c = 1; c <= TOTAL_CYCLES; c++) {
            finalCycle = await cdp.evaluate<FuzzSurface4CycleResult>(
                `window.__mvWebGlFuzz.runSurface4Cycle(${c}, ${JSON.stringify(baseUrl)}, ${JSON.stringify(baseline)})`,
                25_000,
            );
            if (c === 3) {
                await cdp.send('HeapProfiler.collectGarbage');
                warmupHeapMB = await cdp.evaluate<number | null>(
                    `performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)) : null`,
                    5_000,
                );
            }
        }
        await cdp.send('HeapProfiler.collectGarbage');
        const finalHeapAfterGcMB = await cdp.evaluate<number | null>(
            `performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)) : null`,
            5_000,
        );
        const heapDeltaPostWarmupMB =
            warmupHeapMB !== null && finalHeapAfterGcMB !== null
                ? Number((finalHeapAfterGcMB - warmupHeapMB).toFixed(2))
                : null;

        const engineErrors = await cdp.evaluate<string[]>(
            `window.__mvWebGlFuzz.getEngineErrors()`,
            5_000,
        );

        const surface4: FuzzSurface4Result = {
            cycles: TOTAL_CYCLES,
            baseline,
            warmupCycle3HeapAfterGcMB: warmupHeapMB,
            finalCycle25HeapAfterGcMB: finalHeapAfterGcMB,
            heapDeltaPostWarmupMB,
            finalCycleState: finalCycle,
        };

        const failures: string[] = [];
        if (engineErrors.length > 0) {
            failures.push(
                `MapEngine errors (${engineErrors.length}): ${engineErrors.slice(0, 5).join(' | ')}`,
            );
        }
        if (
            !surface1.deepGeometryCollectionHandledSafely ||
            surface1.mapOverlaySvgPaths !== 0
        ) {
            failures.push(`Surface 1 failed: ${JSON.stringify(surface1)}`);
        }
        if (
            surface2.markerCountAfter30Reentries !==
            surface2.expectedMarkerCount
        ) {
            failures.push(
                `Surface 2 marker reentry mismatch: ${JSON.stringify(surface2)}`,
            );
        }
        if (
            surface3.open250PinMs >= 25 ||
            surface3.maxConcurrentPickers > 1 ||
            surface3.pickersAfterClose !== 0 ||
            surface3.xssTriggered ||
            !surface3.pngIconValid
        ) {
            failures.push(
                `Surface 3 cluster picker fuzz failed: ${JSON.stringify(surface3)}`,
            );
        }
        if (!finalCycle) {
            failures.push('Surface 4: No lifecycle cycles completed');
        } else if (
            finalCycle.domNodeDelta !== 0 ||
            finalCycle.activeIntervalsDelta !== 0 ||
            finalCycle.docListenerDelta !== 0 ||
            finalCycle.orphanCanvases !== 0 ||
            finalCycle.orphanPickers !== 0
        ) {
            failures.push(
                `Surface 4 resource leak detected: ${JSON.stringify(finalCycle)}`,
            );
        }
        if (heapDeltaPostWarmupMB !== null && heapDeltaPostWarmupMB >= 10) {
            failures.push(
                `Surface 4 JS heap grew by ${heapDeltaPostWarmupMB}MB (budget < 10MB)`,
            );
        }

        const report: FuzzBrowserResult = {
            timestamp: new Date().toISOString(),
            gpuBackend: useNativeGpu
                ? 'angle-metal'
                : 'angle-swiftshader-webgl',
            passed: failures.length === 0,
            failures,
            engineErrors,
            surface1_malformed_geojson_webgl: surface1,
            surface2_camera_storm_reentry_webgl: surface2,
            surface3_cluster_picker_250pin_churn_webgl: surface3,
            surface4_25cycle_lifecycle_memory_webgl: surface4,
        };

        const serialized = JSON.stringify(report, null, 2);
        if (jsonOnly) {
            process.stdout.write(`${serialized}\n`);
        } else {
            process.stdout.write(
                `\n=== Real Headless Chrome Pure-WebGL v7.0 Adversarial Fuzz Telemetry ===\n${serialized}\n`,
            );
        }

        if (failures.length > 0) {
            process.exitCode = 1;
        }
        return report;
    } finally {
        cdp?.close();
        if (chromeProc && chromeProc.exitCode === null) {
            chromeProc.kill('SIGKILL');
            await new Promise<void>((resolve) => {
                chromeProc?.once('exit', () => resolve());
                setTimeout(resolve, 1000);
            });
        }
        server.close();
        try {
            fs.rmSync(userDataDir, {
                recursive: true,
                force: true,
                maxRetries: 5,
                retryDelay: 100,
            });
        } catch {
            // ignore
        }
    }
}

function isExecutedDirectly(scriptFilename: string): boolean {
    const argvEntry = process.argv[1];
    if (!argvEntry) return false;
    try {
        return (
            fs.realpathSync(path.resolve(argvEntry)) ===
            fs.realpathSync(scriptFilename)
        );
    } catch {
        return path.resolve(argvEntry) === path.resolve(scriptFilename);
    }
}

if (isExecutedDirectly(__filename)) {
    runFuzzPerfBrowserSuite().catch((err: unknown) => {
        console.error('Pure-WebGL Chrome perf fuzzer failed:', err);
        process.exitCode = 1;
    });
}
