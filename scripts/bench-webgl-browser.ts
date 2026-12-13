#!/usr/bin/env -S oxnode
/**
 * Real Headless Google Chrome WebGL2 Benchmark & Adversarial Fuzz Suite (Pure-WebGL v7.0).
 *
 * Launches real Headless Chrome with WebGL2 (ANGLE SwiftShader by default, or native macOS
 * Metal GPU via `--gpu`) via CDP over Node 24's built-in WebSocket, serving our real `src/`
 * TypeScript modules via Vite + local 256×256 PNG satellite/OSM raster tile & local vector
 * style endpoints (zero external network traffic), and runs all 7 verification stages:
 *
 *  - Stage 1: Real WebGL2 Boot & Zero Map SVG Paths (`WebGL2RenderingContext`, GLSL ES 3.00
 *    `ProceduralHatchLayer`, 0 map-overlay `<svg><path>` inside `.maplibregl-canvas-container`).
 *  - Stage 2: Multi-Layer Heavy Cartography Stress (Secunda Scale — 6 GeoJSON layers,
 *    100,000+ polygon vertices, all 7 WebGL2 `fwidth()` hatch patterns, all 6 dash presets,
 *    128 directional GPU chevron lines, 10 Camera FOV wedges w/ range rings, 30 offline
 *    edge-label pills, all 11 point shapes + letter-in-circle markers, 20 visibility/z-order fuzz steps).
 *  - Stage 3: Live Satellite / OSM `mv-offline://` / Local Vector / Hybrid / Dark-Mode
 *    Basemap Switching Fuzzer (30 randomized rapid switches + hybrid opacity scrub `0.2 -> 0.9`
 *    while 6 GeoJSON layers + 2,500 markers + links remain mounted; asserts 0 dropped overlays,
 *    0 dropped sprites, 0 `setStyle()` wipes on persistent swaps, 0 WebGL/console errors).
 *  - Stage 4: Multi-Icon, 0–4 Corner Badges, Semantic Donut Clusters, Stacked Pins &
 *    `O(deg(v))` Link-Edge Fuzz (5,000 markers across all 5 pin shapes, 16 colors, Lucide +
 *    `fa-*` + emojis + numbers, 0–4 corner badges, 2,000 GPU link edges, 7/18/250-pin stacks,
 *    bounded LRU `<= 512`, live `upsertMarker`/`removeMarker`, `< 5 ms` `setHoveredMarker`,
 *    `< 25 ms` 250-pin Svelte `ClusterPickerPopup` open with PNG `iconDataUrl` & 0 mXSS).
 *  - Stage 5: Continuous Pan / Zoom (`z10 -> z19 -> z12`) / Rotate (`0° -> 180° -> 0°`) /
 *    3D-Tilt (`0° -> 45° -> 0°`) Frame-Time Histogram (`p50`/`p95`/`p99`).
 *  - Stage 6: 12-Embed `WebGLContextPool` Eviction & Rehydration Test (Desktop cap 6 +
 *    Mobile cap 4, PNG snapshot verification, re-activation camera/overlay restoration &
 *    snapshot dismissal on `idle`).
 *  - Stage 7: 25-Cycle Mount/Unmount Heap & Resource Leak Audit (CDP `HeapProfiler.collectGarbage`,
 *    post-warmup heap delta `< 10 MB`, 0 orphan canvases/listeners/tooltips/WebGL contexts).
 *
 * Usage:
 *   oxnode scripts/bench-webgl-browser.ts
 *   oxnode scripts/bench-webgl-browser.ts --gpu
 *   oxnode scripts/bench-webgl-browser.ts --json
 */

import type { ChildProcess } from 'node:child_process';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import type { Server } from 'node:http';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { compile as svelteCompile } from 'svelte/compiler';

// ---------------------------------------------------------------------------
// Exported Protocol & Telemetry Types
// ---------------------------------------------------------------------------

export interface ViteAssetInfo {
    name?: string;
    names?: string[];
    originalFileNames?: string[];
}

export interface ViteTransformResult {
    code: string;
    map?: unknown;
}

export interface ViteVirtualPlugin {
    name: string;
    enforce?: 'pre' | 'post';
    resolveId?: (id: string) => string | null | undefined;
    transform?: (
        code: string,
        id: string,
    ) => ViteTransformResult | null | undefined;
    load?: (id: string) => string | null | undefined;
}

export interface ViteInlineConfig {
    root?: string;
    logLevel?: 'info' | 'warn' | 'error' | 'silent';
    plugins?: ViteVirtualPlugin[];
    resolve?: {
        conditions?: string[];
        alias?: Array<{ find: string | RegExp; replacement: string }>;
    };
    build?: {
        outDir?: string;
        emptyOutDir?: boolean;
        minify?: boolean | 'terser' | 'esbuild';
        cssCodeSplit?: boolean;
        lib?: {
            entry: string;
            name?: string;
            formats?: Array<'es' | 'cjs' | 'umd' | 'iife'>;
            fileName?: (format: string, entryName: string) => string;
        };
        rollupOptions?: {
            output?: {
                assetFileNames?: (assetInfo: ViteAssetInfo) => string;
            };
        };
    };
}

interface ViteModule {
    build: (inlineConfig: ViteInlineConfig) => Promise<unknown>;
}

/**
 * Loads Vite's programmatic `build` API via Node ESM resolution.
 *
 * Uses a runtime module specifier so TypeScript with `moduleResolution: "node"`
 * does not fail on Vite 8's `exports`-only type declarations.
 *
 * @returns Vite's programmatic `build` function.
 */
export async function loadViteBuild(): Promise<ViteModule['build']> {
    const viteSpecifier = 'vite';
    const mod = (await import(viteSpecifier)) as ViteModule;
    return mod.build;
}

export interface LaunchedChrome {
    proc: ChildProcess;
    port: number;
    browserWsUrl: string;
}

export interface ChromeTarget {
    id: string;
    type: string;
    title: string;
    url: string;
    webSocketDebuggerUrl?: string;
}

export interface CdpError {
    code: number;
    message: string;
    data?: string;
}

export interface CdpResponse<TResult = Record<string, unknown>> {
    id: number;
    result?: TResult;
    error?: CdpError;
}

export interface CdpEvent<TParams = Record<string, unknown>> {
    method: string;
    params?: TParams;
}

export type CdpMessage =
    | CdpResponse<Record<string, unknown>>
    | CdpEvent<Record<string, unknown>>;

export interface CdpRemoteObject {
    type: string;
    subtype?: string;
    value?: unknown;
    description?: string;
}

export interface CdpExceptionDetails {
    text: string;
    exception?: CdpRemoteObject;
}

export interface CdpEvaluateResult {
    result?: CdpRemoteObject;
    exceptionDetails?: CdpExceptionDetails;
}

export interface CdpConsoleApiCalledParams {
    type?: string;
    args?: CdpRemoteObject[];
}

export interface CdpExceptionThrownParams {
    exceptionDetails?: CdpExceptionDetails;
}

export interface CdpLogEntryAddedParams {
    entry?: {
        source: string;
        level: string;
        text: string;
    };
}

export type CdpEventHandler = (params: Record<string, unknown>) => void;

export interface WebGlBenchOptions {
    useNativeGpu?: boolean;
    jsonOnly?: boolean;
}

export interface Stage1Result {
    bootMs: number;
    isWebGL2: boolean;
    glVersion: string | null;
    glRenderer: string | null;
    glErrorCode: number;
    supportsProceduralHatchHelper: boolean;
    proceduralHatchSupported: boolean;
    proceduralHatchActive: boolean;
    proceduralHatchBatchCount: number;
    mapOverlaySvgPaths: number;
    hudControlsMounted: number;
    canvasExists: boolean;
}

export interface Stage2Result {
    layerCount: number;
    totalPolygonVertices: number;
    hatchedPatternCount: number;
    dashPresetCount: number;
    directionalFlowLines: number;
    cameraFovWedges: number;
    edgeLabelPills: number;
    pointShapesCount: number;
    letterInCircleCount: number;
    mountMs: number;
    fuzz20Ms: number;
    initialFeatureCount: number;
    restoredFeatureCount: number;
    featureCountExactMatch: boolean;
    sampleRecordPresent: boolean;
    lookupIntegrityFailures: number;
    hatchPolygonCount: number;
    hatchBatchCount: number;
    glErrorCode: number;
}

export interface Stage3Result {
    totalSwitches: number;
    persistentSwitches: number;
    fullStyleRoundTrips: number;
    persistentSwapSetStyleCalls: number;
    fullStyleSetStyleCalls: number;
    hybridOpacityChecksPassed: number;
    droppedSources: number;
    droppedLayers: number;
    droppedSprites: number;
    hasOverlayAnchor: boolean;
    totalSwitchMs: number;
    glErrorCode: number;
}

export interface Stage4Result {
    markerCount: number;
    linkCount: number;
    sync5000Ms: number;
    atlasSizeAfter5000: number;
    atlasCapacity: number;
    lruBounded: boolean;
    incrementalUpsertOk: boolean;
    hoverDimMedianMs: number;
    hoverDimMaxMs: number;
    cluster250Count: number;
    donutClusterSpritePresent: boolean;
    inspectKind: string;
    pickerItemsCount: number;
    pngIconDataUrlsValid: number;
    open250PinPickerMs: number;
    renderedPickerDomItems: number;
    xssTriggered: boolean;
    injectedDangerEls: number;
}

export interface Stage5Result {
    samples: number;
    p50Ms: number;
    p95Ms: number;
    p99Ms: number;
    maxMs: number;
    meanMs: number;
}

export interface PoolCapScenarioResult {
    maxContexts: number;
    totalEmbeds: number;
    peakActivePoolCount: number;
    peakLiveCanvasCount: number;
    evictedCount: number;
    validPngSnapshots: number;
    rehydratedActive: boolean;
    cameraRestored: boolean;
    overlayRestored: boolean;
    snapshotClearedOnIdle: boolean;
}

export interface Stage6Result {
    desktop: PoolCapScenarioResult;
    mobile: PoolCapScenarioResult;
}

export interface Stage7Baseline {
    baselineDomNodes: number;
    baselineIntervals: number;
    baselineDocListeners: number;
    baselineCanvases: number;
    heapMB: number | null;
}

export interface Stage7CycleResult {
    cycle: number;
    domNodeDelta: number;
    activeIntervalsDelta: number;
    docListenerDelta: number;
    orphanCanvases: number;
    orphanTooltips: number;
    activePoolContexts: number;
    heapMB: number | null;
}

export interface Stage7Result {
    cycles: number;
    baseline: Stage7Baseline;
    warmupCycle3HeapAfterGcMB: number | null;
    finalCycle25HeapAfterGcMB: number | null;
    heapDeltaPostWarmupMB: number | null;
    finalCycleState: Stage7CycleResult | null;
}

export interface RuntimeErrorsSummary {
    engineErrors: string[];
    webglContextLostCount: number;
}

export interface WebGlBenchErrors extends RuntimeErrorsSummary {
    consoleErrors: string[];
    uncaughtExceptions: string[];
    browserLogErrors: string[];
}

export interface WebGlBenchResult {
    timestamp: string;
    gpuBackend: 'angle-metal' | 'angle-swiftshader-webgl';
    passed: boolean;
    failures: string[];
    errors: WebGlBenchErrors;
    stage1_webgl2_boot_and_zero_svg: Stage1Result;
    stage2_multilayer_secunda_cartography: Stage2Result;
    stage3_basemap_switching_fuzzer: Stage3Result;
    stage4_multi_icon_clusters_links_and_picker: Stage4Result;
    stage5_continuous_camera_frame_histogram: Stage5Result;
    stage6_12embed_webgl_pool_eviction: Stage6Result;
    stage7_25cycle_heap_and_resource_leak_audit: Stage7Result;
}

interface PendingCdpRequest {
    resolve: (result: Record<string, unknown>) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
}

interface BundlePaths {
    jsPath: string;
    cssPath: string;
}

interface LocalServerHandle {
    server: Server;
    baseUrl: string;
}

type TileKind = 'satellite' | 'osm';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const CHROME_CANDIDATES: string[] = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter((candidate): candidate is string => Boolean(candidate));

const USE_NATIVE_GPU = process.argv.includes('--gpu');
const JSON_ONLY = process.argv.includes('--json');

// ---------------------------------------------------------------------------
// Zero-dependency 256x256 valid PNG generator (for authentic GPU tile textures)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
    const tbl = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) {
            c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        tbl[n] = c >>> 0;
    }
    return tbl;
})();

function crc32(buf: Buffer): number {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) {
        c = CRC32_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    }
    return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcInput = Buffer.concat([typeBuf, data]);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(crcInput), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateTilePng256(kind: TileKind): Buffer {
    const w = 256;
    const h = 256;
    const stride = w * 4 + 1;
    const raw = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
        const rowOff = y * stride;
        raw[rowOff] = 0; // filter None
        for (let x = 0; x < w; x++) {
            const p = rowOff + 1 + x * 4;
            const grid = x % 64 === 0 || y % 64 === 0;
            if (kind === 'satellite') {
                // Realistic earthy Highveld aerial RGB pattern
                const wave = Math.sin(x * 0.05) * 14 + Math.cos(y * 0.06) * 12;
                raw[p] = Math.max(
                    20,
                    Math.min(220, Math.round(74 + wave + (grid ? 12 : 0))),
                );
                raw[p + 1] = Math.max(
                    20,
                    Math.min(
                        220,
                        Math.round(92 + wave * 0.8 + (grid ? 10 : 0)),
                    ),
                );
                raw[p + 2] = Math.max(
                    20,
                    Math.min(220, Math.round(64 + wave * 0.5)),
                );
                raw[p + 3] = 255;
            } else {
                // Crisp OSM-like light cartographic tile with subtle road grid
                raw[p] = grid ? 210 : 242;
                raw[p + 1] = grid ? 216 : 239;
                raw[p + 2] = grid ? 224 : 233;
                raw[p + 3] = 255;
            }
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8; // bit depth
    ihdr[9] = 6; // RGBA
    ihdr[10] = 0;
    ihdr[11] = 0;
    ihdr[12] = 0;
    const idat = zlib.deflateSync(raw, { level: 1 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const SATELLITE_TILE_PNG = generateTilePng256('satellite');
const OSM_TILE_PNG = generateTilePng256('osm');

function buildLocalVectorStyleJson(): Record<string, unknown> {
    return {
        version: 8,
        name: 'Local Mock Vector Style (Offline)',
        sources: {
            'local-vec-roads': {
                type: 'geojson',
                data: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: { roadClass: 'highway' },
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [28.95, -26.52],
                                    [29.15, -26.52],
                                    [29.35, -26.5],
                                ],
                            },
                        },
                        {
                            type: 'Feature',
                            properties: { roadClass: 'arterial' },
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [29.08, -26.65],
                                    [29.15, -26.52],
                                    [29.22, -26.4],
                                ],
                            },
                        },
                    ],
                },
            },
            'local-vec-water': {
                type: 'geojson',
                data: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: { kind: 'dam' },
                            geometry: {
                                type: 'Polygon',
                                coordinates: [
                                    [
                                        [29.11, -26.56],
                                        [29.14, -26.56],
                                        [29.14, -26.54],
                                        [29.11, -26.54],
                                        [29.11, -26.56],
                                    ],
                                ],
                            },
                        },
                    ],
                },
            },
        },
        layers: [
            {
                id: 'local-bg',
                type: 'background',
                paint: { 'background-color': '#eceae4' },
            },
            {
                id: 'local-water-fill',
                type: 'fill',
                source: 'local-vec-water',
                paint: { 'fill-color': '#9ec5fe', 'fill-opacity': 0.7 },
            },
            {
                id: 'local-roads-line',
                type: 'line',
                source: 'local-vec-roads',
                paint: { 'line-color': '#f59e0b', 'line-width': 2.5 },
            },
        ],
    };
}

/**
 * Locates a local Chrome or Chromium executable for headless WebGL testing.
 *
 * @returns Absolute path to the Chrome or Chromium binary.
 */
export function findChromeBinary(): string {
    for (const candidate of CHROME_CANDIDATES) {
        if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error(
        `Could not locate Chrome/Chromium binary. Checked: ${CHROME_CANDIDATES.join(', ')}`,
    );
}

// ---------------------------------------------------------------------------
// Vite Bundle Builder for Pure-WebGL v7.0 Harness
// ---------------------------------------------------------------------------

async function buildWebGlBenchBundle(): Promise<BundlePaths> {
    const outDir = '/tmp/mv-webgl-bench-bundle';
    fs.mkdirSync(outDir, { recursive: true });

    const virtualEntryId = path.join(REPO_ROOT, '__mv_webgl_bench_entry.ts');
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const entrySource = `
import 'maplibre-gl/dist/maplibre-gl.css';
import { mount as svelteMount, unmount as svelteUnmount } from 'svelte';
import ClusterPickerPopup from '${path.join(REPO_ROOT, 'src/components/ClusterPickerPopup.svelte')}';
import {
    MapEngine,
    OVERLAY_ANCHOR_LAYER_ID,
    type BasemapLayerBundle,
} from '${path.join(REPO_ROOT, 'src/engine/mapEngine.ts')}';
import {
    GeoJsonGpuLayer,
    GEOJSON_GPU_SOURCE_IDS,
    GEOJSON_GPU_LAYER_IDS,
    type GeoJsonGpuInput,
} from '${path.join(REPO_ROOT, 'src/engine/geojsonGpuLayer.ts')}';
import {
    MarkerClusterGpuLayer,
    GPU_SOURCE_IDS,
    GPU_LAYER_IDS,
    type GpuMarkerInput,
    type GpuLinkEdgeInput,
} from '${path.join(REPO_ROOT, 'src/engine/markerClusterGpuLayer.ts')}';
import {
    ProceduralHatchLayer,
    supportsProceduralHatch,
} from '${path.join(REPO_ROOT, 'src/engine/proceduralHatchLayer.ts')}';
import { InteractionController } from '${path.join(REPO_ROOT, 'src/engine/interactionController.ts')}';
import { MapDrawController } from '${path.join(REPO_ROOT, 'src/edit/mapDrawController.ts')}';
import {
    MvZoomCompassControl,
    MvFullscreenControl,
    MvScaleBarControl,
    MvLocateControl,
} from '${path.join(REPO_ROOT, 'src/engine/mapHudControls.ts')}';
import {
    SpriteAtlas,
    SDF_SPRITE_IDS,
    MAX_SPRITES,
    EXTRA_MARKER_COLOR_PALETTE,
    type PinShape,
    type GeoJsonShapeKind,
} from '${path.join(REPO_ROOT, 'src/icons/spriteAtlas.ts')}';
import {
    buildPersistentBasemapBundle,
    type BasemapTileSource,
} from '${path.join(REPO_ROOT, 'src/vector/vectorStyleBuilder.ts')}';
import { WebGLContextPool } from '${path.join(REPO_ROOT, 'src/vector/webglPool.ts')}';
import {
    acquireOfflineProtocol,
    releaseOfflineProtocol,
    registerOfflineTileSource,
    unregisterOfflineTileSource,
} from '${path.join(REPO_ROOT, 'src/offline/offlineProtocol.ts')}';
import { GeoLatLng } from '${path.join(REPO_ROOT, 'src/geo/latLng.ts')}';

// ── Instrument timers, document listeners, and runtime errors for leak & error audits ──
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
    if (this === document && (type === 'keydown' || type === 'mousemove' || type === 'pointermove' || type === 'touchmove') && listener) {
        activeDocListeners++;
        docListenerMap.set(listener, (docListenerMap.get(listener) ?? 0) + 1);
    }
    return origDocAdd.call(this, type, listener, opts);
};
Document.prototype.removeEventListener = function(this: Document, type: string, listener: any, opts?: any) {
    if (this === document && (type === 'keydown' || type === 'mousemove' || type === 'pointermove' || type === 'touchmove') && listener) {
        const prev = docListenerMap.get(listener) ?? 0;
        if (prev > 0) {
            activeDocListeners--;
            docListenerMap.set(listener, prev - 1);
        }
    }
    return origDocRemove.call(this, type, listener, opts);
};

const engineErrors: string[] = [];
let webglContextLostCount = 0;

function recordEngineError(stage: string, err: Error) {
    engineErrors.push('[' + stage + '] ' + (err?.message || String(err)));
}

// ── Coordinates & Deterministic PRNG ──
const SYNFUELS: [number, number] = [-26.52, 29.15];
const EMBALENHLE: [number, number] = [-26.546, 29.081];
const SECUNDA: [number, number] = [-26.505, 29.185];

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

function waitForMapEvent(engine: MapEngine, eventName: string, timeoutMs = 8000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap() as any;
        if (!raw) {
            resolve(false);
            return;
        }
        if (eventName === 'style.load' && typeof raw.isStyleLoaded === 'function' && raw.isStyleLoaded()) {
            resolve(true);
            return;
        }
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { raw.off(eventName, onEv); } catch { /* ignore */ }
            resolve(ok);
        };
        const onEv = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on(eventName, onEv);
    });
}

function waitForIdle(engine: MapEngine, timeoutMs = 6000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap() as any;
        if (!raw) {
            resolve(false);
            return;
        }
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try { raw.off('idle', onIdle); } catch { /* ignore */ }
            resolve(ok);
        };
        const onIdle = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('idle', onIdle);
        if (typeof raw.triggerRepaint === 'function') raw.triggerRepaint();
    });
}

function createHostEl(id: string, width = 1280, height = 800, left = 0, top = 0): HTMLDivElement {
    const prev = document.getElementById(id);
    if (prev) prev.remove();
    const el = document.createElement('div');
    el.id = id;
    el.style.cssText =
        'position:fixed;left:' + left + 'px;top:' + top + 'px;width:' + width + 'px;height:' + height + 'px;overflow:hidden;';
    document.body.appendChild(el);
    return el;
}

function getGlContextFromEngine(engine: MapEngine): WebGL2RenderingContext | WebGLRenderingContext | null {
    const raw = engine.getRawMap() as any;
    if (!raw) return null;
    if (raw.painter?.context?.gl) return raw.painter.context.gl;
    const canvas = typeof raw.getCanvas === 'function' ? raw.getCanvas() : null;
    if (!canvas) return null;
    return (canvas.getContext('webgl2') || canvas.getContext('webgl')) as any;
}

// ---------------------------------------------------------------------------
// Dataset Generators (Secunda Scale)
// ---------------------------------------------------------------------------

function buildSixHeavyGeoJsonLayers(): {
    layers: GeoJsonGpuInput[];
    stats: {
        layerCount: number;
        totalPolygonVertices: number;
        hatchedPatternCount: number;
        dashPresetCount: number;
        directionalFlowLines: number;
        cameraFovWedges: number;
        edgeLabelPills: number;
        pointShapesCount: number;
        letterInCircleCount: number;
    };
} {
    // Layer 1: 350 MultiPolygons (~100,800 polygon vertices)
    const parcelFeatures: any[] = [];
    let totalPolygonVertices = 0;
    for (let i = 0; i < 350; i++) {
        const row = Math.floor(i / 20);
        const col = i % 20;
        const baseLat = -26.64 + row * 0.015;
        const baseLng = 29.01 + col * 0.015;
        const polys: number[][][][] = [];
        for (let p = 0; p < 2; p++) {
            const cLat = baseLat + p * 0.0045;
            const cLng = baseLng + p * 0.0045;
            const ring: number[][] = [];
            for (let v = 0; v < 143; v++) {
                const a = (v / 143) * Math.PI * 2;
                const r = 0.0022 + 0.0004 * Math.sin(a * 5 + i);
                ring.push([
                    Number((cLng + Math.cos(a) * r).toFixed(6)),
                    Number((cLat + Math.sin(a) * r).toFixed(6)),
                ]);
            }
            ring.push([...ring[0]]);
            totalPolygonVertices += ring.length;
            polys.push([ring]);
        }
        parcelFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Secunda Parcel ' + (i + 1),
                'layer-group': 'cadastre',
                stroke: '#475569',
                'stroke-width': 1,
                fill: '#94a3b8',
                'fill-opacity': 0.18,
            },
            geometry: { type: 'MultiPolygon', coordinates: polys },
        });
    }

    // Layer 2: All 7 WebGL2 fwidth() procedural hatch patterns (2 polygons each = 14 polygons)
    const all7Patterns = [
        'diagonal-ne',
        'diagonal-nw',
        'crosshatch',
        'horizontal',
        'vertical',
        'dots',
        'sparse-dots',
    ];
    const hatchColors = ['#dc2626', '#d97706', '#2563eb', '#16a34a', '#7c3aed', '#0891b2', '#be185d'];
    const hatchFeatures: any[] = [];
    for (let i = 0; i < 14; i++) {
        const pat = all7Patterns[i % all7Patterns.length];
        const col = hatchColors[i % hatchColors.length];
        const cLat = -26.57 + Math.floor(i / 7) * 0.06;
        const cLng = 29.04 + (i % 7) * 0.036;
        const ring: number[][] = [];
        for (let v = 0; v < 24; v++) {
            const a = (v / 24) * Math.PI * 2;
            ring.push([
                Number((cLng + Math.cos(a) * 0.014).toFixed(6)),
                Number((cLat + Math.sin(a) * 0.012).toFixed(6)),
            ]);
        }
        ring.push([...ring[0]]);
        totalPolygonVertices += ring.length;
        hatchFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Plume Hatch ' + pat + ' #' + (i + 1),
                'layer-group': 'plumes',
                stroke: col,
                'stroke-width': 1.6,
                fill: col,
                'fill-opacity': 0.08,
                'fill-pattern': pat,
                'fill-pattern-color': col,
                'fill-pattern-opacity': 0.65,
                'fill-pattern-spacing': 9 + (i % 4),
            },
            geometry: { type: 'Polygon', coordinates: [ring] },
        });
    }

    // Layer 3: All 6 line dash presets (solid, dashed, dotted, dash-dot, long-dash, rail-ticks)
    const dashSpecs: Array<{ name: string; strokeStyle: string }> = [
        { name: 'solid', strokeStyle: 'solid' },
        { name: 'dashed', strokeStyle: 'dashed' },
        { name: 'dotted', strokeStyle: 'dotted' },
        { name: 'dash-dot', strokeStyle: 'dash-dot' },
        { name: 'long-dash', strokeStyle: 'long-dash' },
        { name: 'rail-ticks', strokeStyle: 'rail-ticks' },
    ];
    const dashFeatures: any[] = [];
    for (let i = 0; i < 18; i++) {
        const spec = dashSpecs[i % dashSpecs.length];
        const y = -26.62 + i * 0.011;
        dashFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Corridor ' + spec.name + ' #' + (i + 1),
                'layer-group': 'corridors',
                stroke: hatchColors[i % hatchColors.length],
                'stroke-width': 2.2,
                'stroke-style': spec.strokeStyle,
            },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.02, Number(y.toFixed(6))],
                    [29.15, Number((y + 0.004).toFixed(6))],
                    [29.28, Number(y.toFixed(6))],
                ],
            },
        });
    }

    // Layer 4: 128 directional lines with GPU symbol-placement: "line" flow chevrons
    const flowFeatures: any[] = [];
    const flowDirs = ['forward', 'backward', 'both'];
    const latRad = (SECUNDA[0] * Math.PI) / 180;
    const degPerKmLat = 1 / 111.32;
    const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
    for (let i = 0; i < 128; i++) {
        const angle = (i / 128) * Math.PI * 2;
        const lenKm = 12 + (i % 4) * 10;
        const coords: number[][] = [];
        for (let s = 0; s <= 20; s++) {
            const d = (s / 20) * lenKm;
            const wobble = Math.sin(s * 0.5 + i) * 0.35;
            coords.push([
                Number((SYNFUELS[1] + (Math.cos(angle) * d - Math.sin(angle) * wobble) * degPerKmLng).toFixed(6)),
                Number((SYNFUELS[0] + (Math.sin(angle) * d + Math.cos(angle) * wobble) * degPerKmLat).toFixed(6)),
            ]);
        }
        flowFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Flow Pipeline #' + (i + 1),
                'layer-group': 'pipelines',
                stroke: i % 2 === 0 ? '#2563eb' : '#dc2626',
                'stroke-width': 2,
                'flow-direction': flowDirs[i % flowDirs.length],
                'arrow-spacing-px': 80,
                'arrow-size': 8,
            },
            geometry: { type: 'LineString', coordinates: coords },
        });
    }

    // Layer 5: 10 Camera FOV wedges with range rings
    const fovFeatures: any[] = [];
    const formats = ['4x5', '6x7', 'iq3-100', '35mm'];
    const lenses = [90, 150, 210, 50];
    for (let i = 0; i < 10; i++) {
        const bearing = (i * 36) % 360;
        const lat = -26.56 + (i % 5) * 0.022;
        const lng = 29.06 + Math.floor(i / 5) * 0.14;
        fovFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Camera Station #' + (i + 1),
                'layer-group': 'camera_fov',
                fov_bearing_deg: bearing,
                camera_format: formats[i % formats.length],
                focal_length_mm: lenses[i % lenses.length],
                fov_range_km: 6 + (i % 3) * 3,
                'range-radii-km': [2, 4, 6],
                'fov-color': '#d97706',
                'marker-shape': 'crosshair',
                'marker-color': '#d97706',
            },
            geometry: { type: 'Point', coordinates: [Number(lng.toFixed(6)), Number(lat.toFixed(6))] },
        });
    }

    // Layer 6: 30 offline edge-label pills + all 11 GeoJSON point shapes + letter-in-circle markers
    const labelAndPointFeatures: any[] = [];
    const cardinals = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    for (let i = 0; i < 30; i++) {
        const lat = -26.61 + Math.floor(i / 6) * 0.032;
        const lng = 29.03 + (i % 6) * 0.04;
        labelAndPointFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Labeled Ring #' + (i + 1),
                'layer-group': 'labels',
                stroke: hatchColors[i % hatchColors.length],
                'stroke-width': 1.5,
                'edge-label': 'Zone-' + (i + 1) + ' (' + ((i + 1) * 2) + 'km)',
                'edge-label-position': cardinals[i % cardinals.length],
            },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [Number(lng.toFixed(6)), Number(lat.toFixed(6))],
                    [Number((lng + 0.018).toFixed(6)), Number((lat + 0.006).toFixed(6))],
                ],
            },
        });
    }

    const all11Shapes: GeoJsonShapeKind[] = [
        'circle',
        'square',
        'diamond',
        'triangle',
        'star',
        'cross',
        'hexagon',
        'pin',
        'dot',
        'ring',
        'crosshair',
    ];
    for (let i = 0; i < all11Shapes.length; i++) {
        const shape = all11Shapes[i];
        labelAndPointFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Point Shape ' + shape,
                'layer-group': 'geo-points',
                'marker-shape': shape,
                'marker-color': hatchColors[i % hatchColors.length],
                'marker-size': 'medium',
            },
            geometry: {
                type: 'Point',
                coordinates: [
                    Number((29.04 + i * 0.022).toFixed(6)),
                    Number((-26.475).toFixed(6)),
                ],
            },
        });
    }

    // Letter-in-circle markers ('A'..'F')
    const letters = ['A', 'B', 'C', 'D', 'E', 'F'];
    for (let i = 0; i < letters.length; i++) {
        labelAndPointFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Station ' + letters[i],
                'layer-group': 'geo-points',
                'marker-shape': 'circle',
                'marker-symbol': letters[i],
                'marker-color': '#1d4ed8',
                'marker-size': 'large',
            },
            geometry: {
                type: 'Point',
                coordinates: [
                    Number((29.06 + i * 0.028).toFixed(6)),
                    Number((-26.462).toFixed(6)),
                ],
            },
        });
    }

    const layers: GeoJsonGpuInput[] = [
        {
            layerId: 'secunda-cadastre',
            filePath: 'Secunda/cadastre_350.geojson',
            visible: true,
            zOrder: 1,
            geojson: { type: 'FeatureCollection', features: parcelFeatures },
        },
        {
            layerId: 'secunda-hatches',
            filePath: 'Secunda/plumes_7patterns.geojson',
            visible: true,
            zOrder: 2,
            geojson: { type: 'FeatureCollection', features: hatchFeatures },
        },
        {
            layerId: 'secunda-dashes',
            filePath: 'Secunda/corridors_6dashes.geojson',
            visible: true,
            zOrder: 3,
            geojson: { type: 'FeatureCollection', features: dashFeatures },
        },
        {
            layerId: 'secunda-flows',
            filePath: 'Secunda/flows_128.geojson',
            visible: true,
            zOrder: 4,
            geojson: { type: 'FeatureCollection', features: flowFeatures },
        },
        {
            layerId: 'secunda-fov',
            filePath: 'Secunda/camera_fov_10.geojson',
            visible: true,
            zOrder: 5,
            geojson: { type: 'FeatureCollection', features: fovFeatures },
        },
        {
            layerId: 'secunda-labels-points',
            filePath: 'Secunda/edge_labels_and_points.geojson',
            visible: true,
            zOrder: 6,
            geojson: { type: 'FeatureCollection', features: labelAndPointFeatures },
        },
    ];

    return {
        layers,
        stats: {
            layerCount: layers.length,
            totalPolygonVertices,
            hatchedPatternCount: all7Patterns.length,
            dashPresetCount: dashSpecs.length,
            directionalFlowLines: flowFeatures.length,
            cameraFovWedges: fovFeatures.length,
            edgeLabelPills: 30,
            pointShapesCount: all11Shapes.length,
            letterInCircleCount: letters.length,
        },
    };
}

function buildMultiIconMarkersAndLinks(totalMarkers: number, totalLinks: number): {
    markers: GpuMarkerInput[];
    links: GpuLinkEdgeInput[];
    hubMarkerId: string;
    stack250Coord: [number, number];
} {
    const shapes: PinShape[] = ['circle', 'square', 'star', 'penta', 'simple-circle'];
    const colors: string[] = [
        ...Object.keys(EXTRA_MARKER_COLOR_PALETTE), // 15 named colors
        '#0f766e', // 16th custom hex color
    ];
    const iconSpecs: Array<{ icon?: string; prefix?: string; number?: string }> = [
        { icon: 'camera', prefix: 'lucide' },
        { icon: 'flame', prefix: 'lucide' },
        { icon: 'factory', prefix: 'lucide' },
        { icon: 'fa-camera', prefix: 'fas' },
        { icon: 'fa-flask', prefix: 'fas' },
        { icon: 'fa-mountain', prefix: 'fas' },
        { icon: '🛰️' },
        { icon: '⚠️' },
        { number: '7' },
        { number: '42' },
    ];
    const badgePool = [
        { badge: '!', textColor: '#fff', backColor: '#dc2626' },
        { badge: '★', textColor: '#111', backColor: '#facc15' },
        { badge: 'A', textColor: '#fff', backColor: '#2563eb' },
        { badge: '4', textColor: '#fff', backColor: '#16a34a' },
    ];

    const markers: GpuMarkerInput[] = [];
    let seq = 0;

    // Co-located stacks: 7 at eMbalenhle, 18 at Secunda, 250 at Synfuels Gate (including mXSS payloads!)
    const addStack = (prefix: string, coord: [number, number], count: number, color: string, injectXss = false) => {
        for (let i = 0; i < count; i++) {
            const id = prefix + '-' + (i + 1);
            const iconPick = iconSpecs[i % iconSpecs.length];
            const badgeCount = i % 5; // 0..4 corner badges
            const xssSuffix =
                injectXss && i % 25 === 0
                    ? ' <img src=x onerror="window.__mvXssTriggered=1"><script>window.__mvXssTriggered=2</script>'
                    : '';
            markers.push({
                id,
                location: GeoLatLng.from(coord),
                title: prefix + ' Pin #' + (i + 1) + xssSuffix,
                subtitle: 'Secunda/Field/' + id + '.md' + xssSuffix,
                tags: ['#secunda', '#stack-' + prefix.toLowerCase(), i % 2 === 0 ? '#plume' : '#field'],
                icon: {
                    shape: shapes[i % shapes.length],
                    markerColor: color,
                    iconColor: '#ffffff',
                    ...iconPick,
                    badges: badgeCount > 0 ? badgePool.slice(0, badgeCount) : undefined,
                },
            });
            seq++;
        }
    };

    addStack('eMbalenhle', EMBALENHLE, 7, 'red', false);
    addStack('SecundaTown', SECUNDA, 18, 'blue', false);
    addStack('Synfuels250', SYNFUELS, 250, 'orange', true);

    const rng = mulberry32(0x5ec0da);
    const remaining = Math.max(0, totalMarkers - markers.length);
    for (let i = 0; i < remaining; i++) {
        const lat = -26.68 + rng() * 0.32;
        const lng = 28.96 + rng() * 0.38;
        const shape = shapes[i % shapes.length];
        const color = colors[i % colors.length];
        const iconPick = iconSpecs[i % iconSpecs.length];
        const badgeCount = i % 5; // 0, 1, 2, 3, or 4 badges
        markers.push({
            id: 'site-' + (i + 1),
            location: new GeoLatLng(lat, lng),
            title: 'Highveld Site #' + (i + 1),
            subtitle: 'Notes/Site-' + (i + 1) + '.md',
            tags: ['#highveld', '#zone-' + (i % 8)],
            icon: {
                shape,
                markerColor: color,
                iconColor: color === 'white' ? '#1e293b' : '#ffffff',
                ...iconPick,
                badges: badgeCount > 0 ? badgePool.slice(0, badgeCount) : undefined,
            },
        });
        seq++;
    }

    // 2,000 GPU link edges including a hub node of degree 40 for O(deg(v)) hover test
    const links: GpuLinkEdgeInput[] = [];
    const hubIndex = 275; // first scattered marker
    const hubMarker = markers[Math.min(hubIndex, markers.length - 1)];
    for (let e = 0; e < totalLinks && markers.length > 2; e++) {
        const from = e < 40 ? hubMarker : markers[Math.floor(rng() * markers.length)];
        let to = markers[Math.floor(rng() * markers.length)];
        if (to.id === from.id) to = markers[(e + 1) % markers.length];
        links.push({
            id: 'link-' + e,
            fromMarkerId: from.id,
            toMarkerId: to.id,
            from: from.location,
            to: to.location,
            color: e % 3 === 0 ? '#dc2626' : '#3b82f6',
            weight: 1.5,
            opacity: 0.65,
        });
    }

    return {
        markers,
        links,
        hubMarkerId: hubMarker.id,
        stack250Coord: SYNFUELS,
    };
}

function buildHybridOverlayStyle(): any {
    return {
        version: 8,
        sources: {
            'hybrid-roads': {
                type: 'geojson',
                data: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: { name: 'R546' },
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [28.98, -26.58],
                                    [29.15, -26.52],
                                    [29.32, -26.46],
                                ],
                            },
                        },
                        {
                            type: 'Feature',
                            properties: { name: 'N17' },
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [28.98, -26.48],
                                    [29.18, -26.50],
                                    [29.34, -26.54],
                                ],
                            },
                        },
                    ],
                },
            },
        },
        layers: [
            {
                id: 'roads-major',
                type: 'line',
                source: 'hybrid-roads',
                paint: {
                    'line-color': '#fbbf24',
                    'line-width': 2.5,
                    'line-opacity': 0.9,
                },
            },
        ],
    };
}

function makeBasemapBundles(baseUrl: string, offlineSourceKey: string) {
    const satSource: BasemapTileSource = {
        name: 'Local Satellite Imagery',
        urlLight: baseUrl + '/tile/satellite/{z}/{x}/{y}.png',
        maxZoom: 19,
        currentMode: 'light',
        type: 'satellite',
    };
    const osmOfflineSource: BasemapTileSource = {
        name: 'Local OSM Cached',
        urlLight: baseUrl + '/tile/osm/{z}/{x}/{y}.png',
        maxZoom: 19,
        currentMode: 'light',
        type: 'raster',
    };
    const hybridSource: BasemapTileSource = {
        name: 'Local Hybrid Satellite + Vector',
        urlLight: baseUrl + '/tile/satellite/{z}/{x}/{y}.png',
        maxZoom: 19,
        currentMode: 'light',
        type: 'hybrid',
        hybridOverlayOpacity: 0.85,
    };
    const vectorStyleSource: BasemapTileSource = {
        name: 'Local Vector Style JSON',
        urlLight: baseUrl + '/style/local-vector.json',
        maxZoom: 19,
        currentMode: 'light',
        type: 'vector-style',
    };

    const hybridOverlayStyle = buildHybridOverlayStyle();

    return {
        satelliteLight: buildPersistentBasemapBundle(satSource, false),
        satelliteDark: buildPersistentBasemapBundle(satSource, true),
        osmOfflineLight: buildPersistentBasemapBundle(osmOfflineSource, false, {
            useOfflineProtocol: true,
            offlineSourceKey,
        }),
        osmOfflineDark: buildPersistentBasemapBundle(osmOfflineSource, true, {
            useOfflineProtocol: true,
            offlineSourceKey,
        }),
        hybridLight: buildPersistentBasemapBundle(hybridSource, false, {
            hybridOverlayStyle,
            hybridOverlayOpacity: 0.85,
        }),
        hybridDark: buildPersistentBasemapBundle(hybridSource, true, {
            hybridOverlayStyle,
            hybridOverlayOpacity: 0.85,
        }),
        vectorFullStyle: buildPersistentBasemapBundle(vectorStyleSource, false),
    };
}

// ---------------------------------------------------------------------------
// Shared Live Engine State across Stages 1..5
// ---------------------------------------------------------------------------

interface LiveHarness {
    host: HTMLDivElement;
    engine: MapEngine;
    geoJson: GeoJsonGpuLayer;
    markers: MarkerClusterGpuLayer;
    interaction: InteractionController;
    draw: MapDrawController;
    pool: WebGLContextPool;
    offlineSourceKey: string;
    sixLayers: ReturnType<typeof buildSixHeavyGeoJsonLayers>;
    onContextLost?: () => void;
    canvasEl?: HTMLCanvasElement | null;
}

let live: LiveHarness | null = null;

function disposeLiveHarness() {
    if (!live) return;
    if (live.canvasEl && live.onContextLost) {
        live.canvasEl.removeEventListener('webglcontextlost', live.onContextLost);
    }
    try { live.draw.dispose(); } catch { /* ignore */ }
    try { live.interaction.dispose(); } catch { /* ignore */ }
    try { live.markers.dispose(); } catch { /* ignore */ }
    try { live.geoJson.dispose(); } catch { /* ignore */ }
    try { live.engine.destroy(); } catch { /* ignore */ }
    try { live.pool.disposeAll(); } catch { /* ignore */ }
    try { unregisterOfflineTileSource(live.offlineSourceKey); } catch { /* ignore */ }
    try { releaseOfflineProtocol(); } catch { /* ignore */ }
    live.host.remove();
    live = null;
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
    return Number(sorted[idx].toFixed(2));
}

// ---------------------------------------------------------------------------
// Exported Browser Test Runner (window.__mvWebGlBench)
// ---------------------------------------------------------------------------

(window as any).__mvWebGlBench = {
    getErrors() {
        return {
            engineErrors: [...engineErrors],
            webglContextLostCount,
        };
    },

    // ── STAGE 1: Real WebGL2 Boot & Zero Map SVG Paths ──
    async runStage1(baseUrl: string) {
        disposeLiveHarness();
        const host = createHostEl('mv-bench-main', 1280, 800);
        acquireOfflineProtocol();
        const { sourceKey: offlineSourceKey } = registerOfflineTileSource({
            urlTemplate: baseUrl + '/tile/osm/{z}/{x}/{y}.png',
            maxZoom: 19,
        });
        const bundles = makeBasemapBundles(baseUrl, offlineSourceKey);
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });

        const t0 = performance.now();
        const engine = new MapEngine({
            container: host,
            id: 'bench-main-engine',
            center: SYNFUELS,
            zoom: 12,
            initialBasemap: bundles.satelliteLight,
            skipAnimations: true,
            pool,
            onError: (err) => recordEngineError('Stage1', err),
        });

        const canvas = engine.getRawMap()?.getCanvas() ?? null;
        const onContextLost = () => {
            webglContextLostCount++;
        };
        if (canvas) {
            canvas.addEventListener('webglcontextlost', onContextLost);
        }

        await waitForMapEvent(engine, 'style.load', 8000);

        const geoJson = new GeoJsonGpuLayer(engine);
        const markers = new MarkerClusterGpuLayer(engine, {
            clusterEnabled: true,
            clusterRadius: 55,
            maxPickerLeaves: 300,
        });
        const interaction = new InteractionController(engine, {
            resolveClusterPreview: async (clusterId, pointCount) => {
                const prev = await markers.getClusterHoverPreview(clusterId, pointCount);
                return {
                    count: prev.count,
                    items: prev.titles.map((t, i) => ({ title: t, color: prev.colors[i] })),
                };
            },
        });
        const draw = new MapDrawController(engine, {});
        engine.addControl(new MvZoomCompassControl({ skipAnimations: true }), 'top-right');
        engine.addControl(new MvFullscreenControl(), 'top-right');
        engine.addControl(new MvLocateControl(), 'top-right');
        engine.addControl(new MvScaleBarControl(), 'bottom-left');

        // Mount one initial hatched polygon so ProceduralHatchLayer compiles its GLSL ES 3.00 shader
        geoJson.syncLayers([
            {
                layerId: 'boot-hatch-probe',
                filePath: 'Boot/probe.geojson',
                visible: true,
                zOrder: 1,
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: {
                                name: 'Shader Probe',
                                'fill-pattern': 'diagonal-ne',
                                'fill-pattern-color': '#dc2626',
                                'fill-pattern-spacing': 10,
                            },
                            geometry: {
                                type: 'Polygon',
                                coordinates: [
                                    [
                                        [29.13, -26.54],
                                        [29.17, -26.54],
                                        [29.17, -26.50],
                                        [29.13, -26.50],
                                        [29.13, -26.54],
                                    ],
                                ],
                            },
                        },
                    ],
                },
            },
        ]);

        await waitForIdle(engine, 6000);
        await nextFrames(3);
        const bootMs = Number((performance.now() - t0).toFixed(1));

        const gl = getGlContextFromEngine(engine);
        const isWebGL2 =
            typeof WebGL2RenderingContext !== 'undefined' &&
            gl instanceof WebGL2RenderingContext;
        const glVersion = gl ? String(gl.getParameter(gl.VERSION)) : null;
        const glRenderer = gl ? String(gl.getParameter(gl.RENDERER)) : null;
        const glErrorCode = gl ? gl.getError() : -1;
        const hatchLayer = geoJson.getProceduralHatchLayer();
        const proceduralHatchSupported = hatchLayer.isSupported();
        const proceduralHatchActive = geoJson.isProceduralHatchActive();
        const proceduralHatchBatchCount = hatchLayer.getBatchCount();
        const canvasContainer = host.querySelector('.maplibregl-canvas-container');
        const mapOverlaySvgPaths = canvasContainer
            ? canvasContainer.querySelectorAll('svg path').length
            : -1;
        const hudControlsMounted = host.querySelectorAll('.maplibregl-ctrl').length;

        live = {
            host,
            engine,
            geoJson,
            markers,
            interaction,
            draw,
            pool,
            offlineSourceKey,
            sixLayers: buildSixHeavyGeoJsonLayers(),
            onContextLost,
            canvasEl: canvas,
        };

        return {
            bootMs,
            isWebGL2,
            glVersion,
            glRenderer,
            glErrorCode,
            supportsProceduralHatchHelper: supportsProceduralHatch(gl),
            proceduralHatchSupported,
            proceduralHatchActive,
            proceduralHatchBatchCount,
            mapOverlaySvgPaths,
            hudControlsMounted,
            canvasExists: Boolean(canvas),
        };
    },

    // ── STAGE 2: Multi-Layer Heavy Cartography Stress (Secunda Scale) ──
    async runStage2() {
        if (!live) throw new Error('Stage 1 must run before Stage 2');
        const { engine, geoJson, sixLayers } = live;

        const tMount = performance.now();
        geoJson.syncLayers(sixLayers.layers);
        await waitForIdle(engine, 8000);
        await nextFrames(3);
        const mountMs = Number((performance.now() - tMount).toFixed(1));

        const initialFeatureCount = geoJson.getFeatureCount();
        const hatchPolygonCount = geoJson.getProceduralHatchLayer().getPolygonCount();
        const hatchBatchCount = geoJson.getProceduralHatchLayer().getBatchCount();

        // Check a few known keys in O(1) featureLookup
        const sampleKey = 'secunda-cadastre::0::0';
        const sampleRecordPresent = Boolean(geoJson.getFeatureByKey(sampleKey));

        // Fuzz 20 rapid layer visibility toggles + z-order reorderings
        const rng = mulberry32(0x222222);
        const layerIds = sixLayers.layers.map((l) => l.layerId);
        const visState = new Map<string, boolean>(layerIds.map((id) => [id, true]));
        let lookupIntegrityFailures = 0;

        const tFuzz = performance.now();
        for (let step = 0; step < 20; step++) {
            const targetId = layerIds[Math.floor(rng() * layerIds.length)];
            const nextVis = !visState.get(targetId);
            visState.set(targetId, nextVis);
            geoJson.setLayerVisibility(targetId, nextVis);

            // Shuffle z-order every step
            const shuffled = [...layerIds];
            for (let j = shuffled.length - 1; j > 0; j--) {
                const k = Math.floor(rng() * (j + 1));
                const tmp = shuffled[j];
                shuffled[j] = shuffled[k];
                shuffled[k] = tmp;
            }
            geoJson.setLayerOrder(shuffled);

            // Verify featureLookup reflects hidden/visible state immediately
            const probeKey = targetId + '::0::0';
            const found = Boolean(geoJson.getFeatureByKey(probeKey));
            if (found !== nextVis) {
                lookupIntegrityFailures++;
            }

            if (step % 4 === 3) {
                await nextFrames(1);
            }
        }

        // Restore all 6 layers visible in original order
        for (const id of layerIds) {
            geoJson.setLayerVisibility(id, true);
        }
        geoJson.setLayerOrder(layerIds);
        await waitForIdle(engine, 6000);
        await nextFrames(2);
        const fuzz20Ms = Number((performance.now() - tFuzz).toFixed(1));

        const restoredFeatureCount = geoJson.getFeatureCount();
        const gl = getGlContextFromEngine(engine);
        const glErrorCode = gl ? gl.getError() : -1;

        return {
            ...sixLayers.stats,
            mountMs,
            fuzz20Ms,
            initialFeatureCount,
            restoredFeatureCount,
            featureCountExactMatch: initialFeatureCount === restoredFeatureCount && initialFeatureCount > 500,
            sampleRecordPresent,
            lookupIntegrityFailures,
            hatchPolygonCount,
            hatchBatchCount,
            glErrorCode,
        };
    },

    // ── STAGE 3: Live Satellite / OSM Offline / Vector / Hybrid / Dark-Mode Basemap Fuzz ──
    async runStage3(baseUrl: string) {
        if (!live) throw new Error('Stage 1 & 2 must run before Stage 3');
        const { engine, markers, offlineSourceKey } = live;

        // Mount 2,500 markers + 500 link edges alongside the 6 GeoJSON layers
        const dataset2500 = buildMultiIconMarkersAndLinks(2500, 500);
        markers.syncMarkers(dataset2500.markers);
        markers.setLinks(dataset2500.links);
        await waitForIdle(engine, 6000);

        const bundles = makeBasemapBundles(baseUrl, offlineSourceKey);
        const raw = engine.getRawMap() as any;

        // Spy on glMap.setStyle to prove 0 setStyle() wipes on persistent swaps!
        let persistentSwapSetStyleCalls = 0;
        let fullStyleSetStyleCalls = 0;
        let currentSwitchMode: 'persistent-swap' | 'full-style' = 'persistent-swap';
        const origSetStyle = raw.setStyle.bind(raw);
        raw.setStyle = (...args: any[]) => {
            if (currentSwitchMode === 'persistent-swap') {
                persistentSwapSetStyleCalls++;
            } else {
                fullStyleSetStyleCalls++;
            }
            return origSetStyle(...args);
        };

        const requiredOverlaySources = [
            ...Object.values(GEOJSON_GPU_SOURCE_IDS),
            GPU_SOURCE_IDS.MARKERS,
            GPU_SOURCE_IDS.LINKS,
        ];
        const requiredOverlayLayers = [
            GEOJSON_GPU_LAYER_IDS.POLYS_FILL,
            GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH,
            GEOJSON_GPU_LAYER_IDS.LINES_SOLID,
            GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
            GEOJSON_GPU_LAYER_IDS.FOV_FILL,
            GEOJSON_GPU_LAYER_IDS.EDGE_LABELS,
            GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS,
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
            GPU_LAYER_IDS.MARKERS_UNCLUSTERED,
            GPU_LAYER_IDS.LINKS,
        ];
        const requiredSprites = [
            SDF_SPRITE_IDS.PIN_CIRCLE,
            SDF_SPRITE_IDS.CHEVRON,
        ];

        const persistentChoices: Array<{ name: string; bundle: BasemapLayerBundle; dark: boolean }> = [
            { name: 'satellite-light', bundle: bundles.satelliteLight, dark: false },
            { name: 'satellite-dark', bundle: bundles.satelliteDark, dark: true },
            { name: 'osm-offline-light', bundle: bundles.osmOfflineLight, dark: false },
            { name: 'osm-offline-dark', bundle: bundles.osmOfflineDark, dark: true },
            { name: 'hybrid-light', bundle: bundles.hybridLight, dark: false },
            { name: 'hybrid-dark', bundle: bundles.hybridDark, dark: true },
        ];

        let droppedSources = 0;
        let droppedLayers = 0;
        let droppedSprites = 0;
        let hybridOpacityChecksPassed = 0;
        const rng = mulberry32(0x333333);

        const verifyOverlaysAndSprites = () => {
            for (const srcId of requiredOverlaySources) {
                if (!raw.getSource(srcId)) droppedSources++;
            }
            for (const layerId of requiredOverlayLayers) {
                if (!raw.getLayer(layerId)) droppedLayers++;
            }
            for (const spriteId of requiredSprites) {
                if (!raw.hasImage(spriteId)) droppedSprites++;
            }
        };

        const t0 = performance.now();

        // Phase A: 24 rapid persistent swaps (Satellite <-> OSM Offline <-> Hybrid <-> Dark/Light)
        // MUST trigger ZERO setStyle() calls!
        for (let i = 0; i < 24; i++) {
            const pick = persistentChoices[Math.floor(rng() * persistentChoices.length)];
            currentSwitchMode = 'persistent-swap';
            engine.setBasemap(pick.bundle);
            markers.setDarkMode(pick.dark);

            if (pick.name.startsWith('hybrid')) {
                // Scrub hybrid overlay opacity 0.2 -> 0.9 live
                for (const op of [0.2, 0.55, 0.9]) {
                    engine.setHybridOverlayOpacity(op);
                }
                const hybridLayerId = 'mv-base-hybrid-roads-major';
                if (raw.getLayer(hybridLayerId)) {
                    const actual = raw.getPaintProperty(hybridLayerId, 'line-opacity');
                    if (typeof actual === 'number' && Math.abs(actual - 0.9) < 0.05) {
                        hybridOpacityChecksPassed++;
                    }
                }
            }
            verifyOverlaysAndSprites();
            if (i % 6 === 5) await nextFrames(1);
        }

        // Phase B: 6 full-style vector <-> persistent-root round trips (total 30 switches)
        for (let i = 0; i < 6; i++) {
            const toVector = i % 2 === 0;
            currentSwitchMode = 'full-style';
            engine.setBasemap(toVector ? bundles.vectorFullStyle : bundles.satelliteLight);
            await waitForMapEvent(engine, 'style.load', 6000);
            await nextFrames(2);
            verifyOverlaysAndSprites();
        }

        // Restore raw.setStyle & settle on Hybrid Light
        currentSwitchMode = 'persistent-swap';
        engine.setBasemap(bundles.hybridLight);
        engine.setHybridOverlayOpacity(0.85);
        await waitForIdle(engine, 6000);
        raw.setStyle = origSetStyle;

        const totalSwitchMs = Number((performance.now() - t0).toFixed(1));
        const gl = getGlContextFromEngine(engine);

        return {
            totalSwitches: 30,
            persistentSwitches: 24,
            fullStyleRoundTrips: 6,
            persistentSwapSetStyleCalls,
            fullStyleSetStyleCalls,
            hybridOpacityChecksPassed,
            droppedSources,
            droppedLayers,
            droppedSprites,
            hasOverlayAnchor: Boolean(raw.getLayer(OVERLAY_ANCHOR_LAYER_ID)),
            totalSwitchMs,
            glErrorCode: gl ? gl.getError() : -1,
        };
    },

    // ── STAGE 4: 5,000 Markers, 0–4 Badges, Donut Clusters, Stacked 250-Pin Picker & O(deg(v)) Hover ──
    async runStage4() {
        if (!live) throw new Error('Stages 1-3 must run before Stage 4');
        const { host, engine, markers } = live;

        const dataset5000 = buildMultiIconMarkersAndLinks(5000, 2000);
        const tSync = performance.now();
        markers.syncMarkers(dataset5000.markers);
        markers.setLinks(dataset5000.links);
        await waitForIdle(engine, 8000);
        await nextFrames(3);
        const sync5000Ms = Number((performance.now() - tSync).toFixed(1));

        const atlas = engine.getSpriteAtlas();
        const atlasSizeAfter5000 = atlas.size;
        const atlasCapacity = atlas.capacity;

        // Live incremental upsertMarker (add + update) & removeMarker via Technique #4 updateData()
        const countBeforeUpsert = markers.getMarkerCount();
        markers.upsertMarker({
            id: 'live-upsert-probe',
            location: GeoLatLng.from(SYNFUELS),
            title: 'Live Upsert Probe',
            icon: { shape: 'star', markerColor: 'purple', icon: 'flame', prefix: 'lucide' },
        });
        const countAfterAdd = markers.getMarkerCount();
        markers.upsertMarker({
            id: 'live-upsert-probe',
            location: new GeoLatLng(SYNFUELS[0] + 0.002, SYNFUELS[1] + 0.002),
            title: 'Live Upsert Probe Updated',
            icon: { shape: 'penta', markerColor: 'cyan', icon: 'camera', prefix: 'lucide' },
        });
        const countAfterUpdate = markers.getMarkerCount();
        const removedOk = markers.removeMarker('live-upsert-probe');
        const countAfterRemove = markers.getMarkerCount();

        // Measure O(deg(v)) setHoveredMarker dimming & restore latency on degree-40 hub node
        // Warmup once
        markers.setHoveredMarker(dataset5000.hubMarkerId);
        markers.setHoveredMarker(null);

        const hoverTimes: number[] = [];
        for (let i = 0; i < 10; i++) {
            const tH0 = performance.now();
            markers.setHoveredMarker(dataset5000.hubMarkerId);
            const tH1 = performance.now();
            markers.setHoveredMarker(null);
            const tH2 = performance.now();
            hoverTimes.push(tH1 - tH0, tH2 - tH1);
        }
        hoverTimes.sort((a, b) => a - b);
        const hoverDimMaxMs = Number(hoverTimes[hoverTimes.length - 1].toFixed(3));
        const hoverDimMedianMs = percentile(hoverTimes, 50);

        // Zoom cleanly onto the 250-pin co-located Synfuels stack so Supercluster exposes its cluster feature
        engine.jumpTo({ center: dataset5000.stack250Coord, zoom: 18 });
        await waitForIdle(engine, 6000);
        await nextFrames(3);

        const raw = engine.getRawMap() as any;
        const stackPt = engine.project(dataset5000.stack250Coord);
        const clusterFeatures = engine.queryRenderedFeatures(
            [
                [stackPt.x - 24, stackPt.y - 24],
                [stackPt.x + 24, stackPt.y + 24],
            ],
            { layers: [GPU_LAYER_IDS.MARKERS_CLUSTERS] },
        );

        let cluster250Id: number | null = null;
        let cluster250Count = 0;
        for (const f of clusterFeatures) {
            const props = (f.properties ?? {}) as Record<string, unknown>;
            const pc = Number(props.point_count ?? 0);
            const cid = Number(props.cluster_id ?? -1);
            if (cid >= 0 && pc > cluster250Count) {
                cluster250Count = pc;
                cluster250Id = cid;
            }
        }

        // Check semantic donut cluster sprite was synthesized in Chrome Canvas2D (mv-cluster:...)
        let donutClusterSpritePresent = false;
        if (clusterFeatures.length > 0) {
            const atlasKeys = (raw.listImages?.() ?? []) as string[];
            donutClusterSpritePresent = atlasKeys.some((k) => k.startsWith('mv-cluster:'));
        }

        // Inspect the 250-pin stack and mount real Svelte 5 ClusterPickerPopup!
        let inspectKind = 'missing';
        let pickerItemsCount = 0;
        let pngIconDataUrlsValid = 0;
        let open250PinPickerMs = -1;
        let renderedPickerDomItems = 0;
        let xssTriggered = false;
        let injectedDangerEls = 0;

        if (cluster250Id !== null) {
            const inspected = await markers.inspectCluster(
                cluster250Id,
                dataset5000.stack250Coord,
                engine.getZoom(),
                19,
            );
            inspectKind = inspected.kind;
            if (inspected.kind === 'picker') {
                pickerItemsCount = inspected.items.length;
                for (const it of inspected.items) {
                    if (
                        typeof it.iconDataUrl === 'string' &&
                        it.iconDataUrl.startsWith('data:image/png;base64,')
                    ) {
                        pngIconDataUrlsValid++;
                    }
                }

                // Warmup JIT mount/unmount once with 5 items
                const warmHost = document.createElement('div');
                host.appendChild(warmHost);
                const warmComp = svelteMount(ClusterPickerPopup, {
                    target: warmHost,
                    props: {
                        items: inspected.items.slice(0, 5),
                        onSelect: () => {},
                        onClose: () => {},
                    },
                });
                svelteUnmount(warmComp);
                warmHost.remove();

                // Measure real Svelte 5 mount of the full 250-pin picker
                (window as any).__mvXssTriggered = undefined;
                const pickerHost = document.createElement('div');
                pickerHost.className = 'mv-cluster-picker-overlay';
                host.appendChild(pickerHost);

                const tPicker0 = performance.now();
                const comp = svelteMount(ClusterPickerPopup, {
                    target: pickerHost,
                    props: {
                        items: inspected.items,
                        onSelect: () => {},
                        onClose: () => {},
                    },
                });
                open250PinPickerMs = Number((performance.now() - tPicker0).toFixed(2));
                renderedPickerDomItems = pickerHost.querySelectorAll('.mv-cluster-picker-item').length;
                injectedDangerEls = pickerHost.querySelectorAll('script, img[onerror]').length;
                xssTriggered = Boolean((window as any).__mvXssTriggered);

                svelteUnmount(comp);
                pickerHost.remove();
            }
        }

        // Return camera to regional view for Stage 5
        engine.jumpTo({ center: SYNFUELS, zoom: 12 });
        await nextFrames(2);

        return {
            markerCount: markers.getMarkerCount(),
            linkCount: dataset5000.links.length,
            sync5000Ms,
            atlasSizeAfter5000,
            atlasCapacity,
            lruBounded: atlasSizeAfter5000 <= MAX_SPRITES && atlasCapacity === MAX_SPRITES,
            incrementalUpsertOk:
                countAfterAdd === countBeforeUpsert + 1 &&
                countAfterUpdate === countBeforeUpsert + 1 &&
                removedOk &&
                countAfterRemove === countBeforeUpsert,
            hoverDimMedianMs,
            hoverDimMaxMs,
            cluster250Count,
            donutClusterSpritePresent,
            inspectKind,
            pickerItemsCount,
            pngIconDataUrlsValid,
            open250PinPickerMs,
            renderedPickerDomItems,
            xssTriggered,
            injectedDangerEls,
        };
    },

    // ── STAGE 5: Continuous Pan / Zoom / Rotate / 3D-Tilt Frame-Time Histogram ──
    async runStage5() {
        if (!live) throw new Error('Stages 1-4 must run before Stage 5');
        const { engine } = live;

        // Build a 90-frame trajectory: z10 -> z19 -> z12 + pan + bearing 0->180->0 + pitch 0->45->0
        const TOTAL_STEPS = 90;
        const frameDeltas: number[] = [];

        // Settle start pose
        engine.jumpTo({ center: SYNFUELS, zoom: 10, bearing: 0, pitch: 0 });
        await nextFrames(3);

        await new Promise<void>((resolve) => {
            let step = 0;
            let lastTime = performance.now();
            const tick = (now: number) => {
                if (step > 0) {
                    frameDeltas.push(now - lastTime);
                }
                lastTime = now;

                if (step >= TOTAL_STEPS) {
                    resolve();
                    return;
                }

                const t = step / (TOTAL_STEPS - 1);
                // Zoom curve: 10 -> 19 (first half) -> 12 (second half)
                const zoom = t <= 0.5 ? 10 + (t / 0.5) * 9 : 19 - ((t - 0.5) / 0.5) * 7;
                // Bearing curve: 0 -> 180 -> 0
                const bearing = t <= 0.5 ? (t / 0.5) * 180 : 180 - ((t - 0.5) / 0.5) * 180;
                // Pitch curve: 0 -> 45 -> 0
                const pitch = t <= 0.5 ? (t / 0.5) * 45 : 45 - ((t - 0.5) / 0.5) * 45;
                // Pan spiral around Synfuels
                const lat = SYNFUELS[0] + Math.sin(t * Math.PI * 2) * 0.03;
                const lng = SYNFUELS[1] + Math.cos(t * Math.PI * 2) * 0.03;

                engine.jumpTo({ center: [lat, lng], zoom, bearing, pitch });
                step++;
                requestAnimationFrame(tick);
            };
            requestAnimationFrame(tick);
        });

        // Reset camera cleanly
        engine.jumpTo({ center: SYNFUELS, zoom: 12, bearing: 0, pitch: 0 });
        await nextFrames(2);

        const sorted = [...frameDeltas].sort((a, b) => a - b);
        const meanMs = Number(
            (frameDeltas.reduce((acc, v) => acc + v, 0) / Math.max(1, frameDeltas.length)).toFixed(2),
        );

        // Dispose main live harness before Stage 6 (12-embed pool) so contexts start clean at 0
        disposeLiveHarness();
        await nextFrames(2);

        return {
            samples: frameDeltas.length,
            p50Ms: percentile(sorted, 50),
            p95Ms: percentile(sorted, 95),
            p99Ms: percentile(sorted, 99),
            maxMs: percentile(sorted, 100),
            meanMs,
        };
    },

    // ── STAGE 6: 12-Embed WebGLContextPool Eviction & Rehydration Test (Desktop 6 + Mobile 4) ──
    async runStage6(baseUrl: string) {
        const satSource: BasemapTileSource = {
            name: 'Pool Sat',
            urlLight: baseUrl + '/tile/satellite/{z}/{x}/{y}.png',
            maxZoom: 19,
            currentMode: 'light',
            type: 'satellite',
        };
        const satBundle = buildPersistentBasemapBundle(satSource, false);

        const runPoolCapScenario = async (label: string, maxContexts: number) => {
            const pool = new WebGLContextPool({ maxActiveContexts: maxContexts });
            const wrapper = document.createElement('div');
            wrapper.id = 'mv-pool-test-' + label;
            wrapper.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:auto;';
            document.body.appendChild(wrapper);

            const engines: MapEngine[] = [];
            const geoLayers: GeoJsonGpuLayer[] = [];
            let peakActivePoolCount = 0;
            let peakLiveCanvasCount = 0;

            try {
                for (let i = 0; i < 12; i++) {
                    const card = document.createElement('div');
                    card.style.cssText = 'width:300px;height:200px;position:relative;display:inline-block;';
                    wrapper.appendChild(card);

                    const center: [number, number] = [SYNFUELS[0] + i * 0.005, SYNFUELS[1] + i * 0.005];
                    const zoom = 11 + (i % 4);
                    const bearing = (i * 15) % 90;
                    const pitch = (i % 3) * 10;

                    const eng = new MapEngine({
                        container: card,
                        id: label + '-embed-' + i,
                        center,
                        zoom,
                        bearing,
                        pitch,
                        initialBasemap: satBundle,
                        isEmbedded: true,
                        skipAnimations: true,
                        pool,
                        onError: (err) => recordEngineError('Stage6-' + label, err),
                    });

                    // Mount GeoJSON overlay on each embed
                    const gj = new GeoJsonGpuLayer(eng);
                    gj.syncLayers([
                        {
                            layerId: 'embed-poly-' + i,
                            filePath: 'Embed/p-' + i + '.geojson',
                            visible: true,
                            geojson: {
                                type: 'FeatureCollection',
                                features: [
                                    {
                                        type: 'Feature',
                                        properties: { name: 'Embed Poly ' + i, fill: '#dc2626', 'fill-opacity': 0.3 },
                                        geometry: {
                                            type: 'Polygon',
                                            coordinates: [
                                                [
                                                    [center[1] - 0.01, center[0] - 0.01],
                                                    [center[1] + 0.01, center[0] - 0.01],
                                                    [center[1] + 0.01, center[0] + 0.01],
                                                    [center[1] - 0.01, center[0] + 0.01],
                                                    [center[1] - 0.01, center[0] - 0.01],
                                                ],
                                            ],
                                        },
                                    },
                                ],
                            },
                        },
                    ]);

                    engines.push(eng);
                    geoLayers.push(gj);

                    // Explicitly acquire this embed (simulating scrolling into view / touching)
                    pool.acquire(eng);
                    await nextFrames(2);

                    const activeNow = pool.getActiveCount();
                    const canvasesNow = wrapper.querySelectorAll('canvas').length;
                    if (activeNow > peakActivePoolCount) peakActivePoolCount = activeNow;
                    if (canvasesNow > peakLiveCanvasCount) peakLiveCanvasCount = canvasesNow;
                }

                // Count evicted embeds and verify valid PNG snapshots on evicted ones
                const evictedEngines = engines.filter((e) => !e.isWebGLActive());
                let validPngSnapshots = 0;
                for (const ev of evictedEngines) {
                    const container = ev.getContainerElement();
                    const img = container?.querySelector('img.mv-map-engine-snapshot') as HTMLImageElement | null;
                    if (
                        img &&
                        !img.classList.contains('mv-hidden') &&
                        typeof img.src === 'string' &&
                        img.src.startsWith('data:image/png;base64,') &&
                        img.src.length > 200
                    ) {
                        validPngSnapshots++;
                    }
                }

                // Re-activate the first evicted embed (embed #0) and verify camera + overlays + snapshot cleared on idle!
                const firstEvicted = engines[0];
                const expectedCenter = firstEvicted.getCenter();
                const expectedZoom = firstEvicted.getZoom();
                const expectedBearing = firstEvicted.getBearing();
                const expectedPitch = firstEvicted.getPitch();

                pool.acquire(firstEvicted);
                await waitForMapEvent(firstEvicted, 'style.load', 6000);
                await waitForIdle(firstEvicted, 6000);
                await nextFrames(2);

                const activeAfterRehydrate = pool.getActiveCount();
                if (activeAfterRehydrate > peakActivePoolCount) peakActivePoolCount = activeAfterRehydrate;

                const restoredCenter = firstEvicted.getCenter();
                const restoredZoom = firstEvicted.getZoom();
                const restoredBearing = firstEvicted.getBearing();
                const restoredPitch = firstEvicted.getPitch();
                const cameraRestored =
                    Math.abs(restoredCenter.lat - expectedCenter.lat) < 1e-4 &&
                    Math.abs(restoredCenter.lng - expectedCenter.lng) < 1e-4 &&
                    Math.abs(restoredZoom - expectedZoom) < 0.05 &&
                    Math.abs(restoredBearing - expectedBearing) < 0.5 &&
                    Math.abs(restoredPitch - expectedPitch) < 0.5;

                const rawFirst = firstEvicted.getRawMap() as any;
                const overlayRestored = Boolean(
                    rawFirst?.getSource(GEOJSON_GPU_SOURCE_IDS.POLYS) &&
                        rawFirst?.getLayer(GEOJSON_GPU_LAYER_IDS.POLYS_FILL),
                );
                const snapImg = firstEvicted
                    .getContainerElement()
                    ?.querySelector('img.mv-map-engine-snapshot') as HTMLImageElement | null;
                const snapshotClearedOnIdle = Boolean(
                    snapImg &&
                        snapImg.classList.contains('mv-hidden') &&
                        !snapImg.getAttribute('src'),
                );

                return {
                    maxContexts,
                    totalEmbeds: engines.length,
                    peakActivePoolCount,
                    peakLiveCanvasCount,
                    evictedCount: evictedEngines.length,
                    validPngSnapshots,
                    rehydratedActive: firstEvicted.isWebGLActive(),
                    cameraRestored,
                    overlayRestored,
                    snapshotClearedOnIdle,
                };
            } finally {
                for (const gj of geoLayers) {
                    try { gj.dispose(); } catch { /* ignore */ }
                }
                for (const eng of engines) {
                    try { eng.destroy(); } catch { /* ignore */ }
                }
                pool.disposeAll();
                wrapper.remove();
                await nextFrames(2);
            }
        };

        const desktop = await runPoolCapScenario('desktop', 6);
        const mobile = await runPoolCapScenario('mobile', 4);
        return { desktop, mobile };
    },

    // ── STAGE 7: 25-Cycle Mount/Unmount Heap & Resource Leak Audit ──
    initStage7Baseline() {
        return {
            baselineDomNodes: document.querySelectorAll('*').length,
            baselineIntervals: activeIntervals.size,
            baselineDocListeners: activeDocListeners,
            baselineCanvases: document.querySelectorAll('canvas').length,
            heapMB: readHeapMB(),
        };
    },

    async runStage7Cycle(cycleIndex: number, baseUrl: string, baseline: {
        baselineDomNodes: number;
        baselineIntervals: number;
        baselineDocListeners: number;
    }) {
        const host = createHostEl('mv-leak-cycle', 1024, 640);
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });
        const satBundle = buildPersistentBasemapBundle(
            {
                name: 'Leak Sat',
                urlLight: baseUrl + '/tile/satellite/{z}/{x}/{y}.png',
                maxZoom: 19,
                currentMode: 'light',
                type: 'satellite',
            },
            false,
        );

        const engine = new MapEngine({
            container: host,
            id: 'leak-cycle-' + cycleIndex,
            center: SYNFUELS,
            zoom: 12,
            initialBasemap: satBundle,
            skipAnimations: true,
            pool,
            onError: (err) => recordEngineError('Stage7-c' + cycleIndex, err),
        });
        await waitForMapEvent(engine, 'style.load', 6000);

        const geoJson = new GeoJsonGpuLayer(engine);
        const markers = new MarkerClusterGpuLayer(engine, { clusterEnabled: true });
        const interaction = new InteractionController(engine, {});
        const draw = new MapDrawController(engine, {});

        geoJson.syncLayers([
            {
                layerId: 'cycle-hatch',
                filePath: 'Cycle/hatch.geojson',
                visible: true,
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: {
                                name: 'Cycle Plume',
                                'fill-pattern': 'crosshatch',
                                'fill-pattern-color': '#dc2626',
                                'fill-pattern-spacing': 10,
                            },
                            geometry: {
                                type: 'Polygon',
                                coordinates: [
                                    [
                                        [29.12, -26.55],
                                        [29.18, -26.55],
                                        [29.18, -26.49],
                                        [29.12, -26.49],
                                        [29.12, -26.55],
                                    ],
                                ],
                            },
                        },
                    ],
                },
            },
        ]);

        const mini = buildMultiIconMarkersAndLinks(320, 80);
        markers.syncMarkers(mini.markers);
        markers.setLinks(mini.links);
        markers.setHoveredMarker(mini.hubMarkerId);
        await nextFrames(1);

        // Zoom + clear hover + show/hide tooltip
        engine.jumpTo({ center: EMBALENHLE, zoom: 16 });
        interaction.showClusterHoverTooltip(EMBALENHLE, { count: 7, items: [{ title: 'A', color: '#dc2626' }] });
        await nextFrames(1);

        // Full teardown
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
            orphanTooltips: document.querySelectorAll('.mv-cluster-hover-tooltip, .mv-cluster-picker-overlay').length,
            activePoolContexts: pool.getActiveCount(),
            heapMB: readHeapMB(),
        };
    },
};
`;

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-webgl-bench-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
            if (id === virtualEntryId) return virtualEntryId;
            if (id === 'obsidian') return '\0obsidian-bench-stub';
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
            if (id === '\0obsidian-bench-stub') {
                return `
                    export * from ${JSON.stringify(obsidianMockPath)};
                    const SVG_NS = 'http://www.w3.org/2000/svg';
                    function makeMockLucideSvg(name) {
                        const svg = document.createElementNS(SVG_NS, 'svg');
                        svg.setAttribute('viewBox', '0 0 24 24');
                        svg.setAttribute('width', '24');
                        svg.setAttribute('height', '24');
                        svg.setAttribute('fill', 'none');
                        svg.setAttribute('stroke', 'currentColor');
                        svg.setAttribute('stroke-width', '2');
                        svg.setAttribute('data-icon', String(name || 'circle'));
                        const circle = document.createElementNS(SVG_NS, 'circle');
                        circle.setAttribute('cx', '12');
                        circle.setAttribute('cy', '12');
                        circle.setAttribute('r', '7');
                        svg.appendChild(circle);
                        const path = document.createElementNS(SVG_NS, 'path');
                        path.setAttribute('d', 'M12 8v8M8 12h8');
                        svg.appendChild(path);
                        return svg;
                    }
                    export function getIcon(name) {
                        if (!name || typeof document === 'undefined') return null;
                        return makeMockLucideSvg(name);
                    }
                    export function setIcon(el, name) {
                        if (!el || typeof document === 'undefined') return;
                        el.replaceChildren(makeMockLucideSvg(name));
                    }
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
                name: 'MvWebGlBenchBundle',
                formats: ['iife'],
                fileName: () => 'mv-webgl-bench-bundle.js',
            },
            rollupOptions: {
                output: {
                    assetFileNames: (assetInfo: ViteAssetInfo) => {
                        const firstName =
                            assetInfo.names?.[0] ??
                            assetInfo.originalFileNames?.[0] ??
                            assetInfo.name;
                        return firstName?.endsWith('.css')
                            ? 'mv-webgl-bench-bundle.css'
                            : '[name][extname]';
                    },
                },
            },
        },
    });

    return {
        jsPath: path.join(outDir, 'mv-webgl-bench-bundle.js'),
        cssPath: path.join(outDir, 'mv-webgl-bench-bundle.css'),
    };
}

// ---------------------------------------------------------------------------
// Local Offline HTTP Server (Bundle + 256x256 PNG Tiles + Local Vector Style)
// ---------------------------------------------------------------------------

function startLocalServer(
    jsPath: string,
    cssPath: string,
): Promise<LocalServerHandle> {
    const jsBytes = fs.readFileSync(jsPath);
    const cssBytes = fs.existsSync(cssPath)
        ? fs.readFileSync(cssPath)
        : Buffer.alloc(0);
    const vectorStyleBytes = Buffer.from(
        JSON.stringify(buildLocalVectorStyleJson()),
        'utf8',
    );

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Map View Pure-WebGL v7.0 Chrome Benchmark &amp; Fuzzer</title>
<link rel="stylesheet" href="/mv-webgl-bench-bundle.css" />
<style>
html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #1e293b; }
.mv-map-engine-gl { position: absolute; inset: 0; width: 100%; height: 100%; }
.mv-map-engine-snapshot { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; pointer-events: none; }
.mv-hidden { display: none !important; }
</style>
</head>
<body>
<script>
(function() {
    var proto = Element.prototype;
    if (!proto.addClass) proto.addClass = function(c) { this.classList.add.apply(this.classList, String(c).split(/\\s+/).filter(Boolean)); return this; };
    if (!proto.addClasses) proto.addClasses = function(arr) { if (Array.isArray(arr)) this.classList.add.apply(this.classList, arr); return this; };
    if (!proto.removeClass) proto.removeClass = function(c) { this.classList.remove.apply(this.classList, String(c).split(/\\s+/).filter(Boolean)); return this; };
    if (!proto.removeClasses) proto.removeClasses = function(arr) { if (Array.isArray(arr)) this.classList.remove.apply(this.classList, arr); return this; };
    if (!proto.toggleClass) proto.toggleClass = function(c, f) { this.classList.toggle(c, f); return this; };
    if (!proto.hasClass) proto.hasClass = function(c) { return this.classList.contains(c); };
    if (!proto.empty) proto.empty = function() { this.replaceChildren(); };
    if (!proto.setText) proto.setText = function(t) { this.textContent = t; return this; };
    if (!proto.createEl) proto.createEl = function(tag, opts) {
        var el = document.createElement(tag);
        if (typeof opts === 'string' && opts) el.addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) el.addClass(opts.cls);
            if (opts.text !== undefined) el.textContent = opts.text;
            if (opts.attr) { for (var k in opts.attr) el.setAttribute(k, opts.attr[k]); }
        }
        this.appendChild(el);
        return el;
    };
    if (!proto.createDiv) proto.createDiv = function(opts) { return this.createEl('div', opts); };
    if (!proto.createSpan) proto.createSpan = function(opts) { return this.createEl('span', opts); };
    if (!('doc' in proto)) Object.defineProperty(proto, 'doc', { get: function() { return this.ownerDocument || document; } });
})();
</script>
<script src="/mv-webgl-bench-bundle.js"></script>
</body>
</html>`;

    return new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
            const url = req.url || '/';
            const cors = { 'Access-Control-Allow-Origin': '*' };
            if (url === '/' || url.startsWith('/index.html')) {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'text/html; charset=utf-8',
                });
                res.end(html);
            } else if (url === '/mv-webgl-bench-bundle.js') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-webgl-bench-bundle.css') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'text/css; charset=utf-8',
                });
                res.end(cssBytes);
            } else if (url.startsWith('/tile/satellite/')) {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'image/png',
                    'Cache-Control': 'public, max-age=3600',
                });
                res.end(SATELLITE_TILE_PNG);
            } else if (url.startsWith('/tile/osm/')) {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'image/png',
                    'Cache-Control': 'public, max-age=3600',
                });
                res.end(OSM_TILE_PNG);
            } else if (url === '/style/local-vector.json') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'application/json; charset=utf-8',
                });
                res.end(vectorStyleBytes);
            } else if (url === '/favicon.ico') {
                res.writeHead(204, cors);
                res.end();
            } else {
                res.writeHead(404, cors);
                res.end('Not Found');
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            if (!addr || typeof addr === 'string') {
                reject(
                    new Error(
                        'Failed to bind local benchmark HTTP server to a TCP port',
                    ),
                );
                return;
            }
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

// ---------------------------------------------------------------------------
// Headless Chrome Launcher (Real WebGL2: SwiftShader default or Metal --gpu)
// ---------------------------------------------------------------------------

/**
 * Launches Headless Chrome configured for WebGL2 over CDP.
 *
 * @param chromePath - Absolute path to the Chrome or Chromium binary.
 * @param userDataDir - Isolated temporary profile directory path.
 * @param useNativeGpu - When true, uses native Metal ANGLE backend instead of SwiftShader.
 * @returns Launched process handle, DevTools port, and browser WebSocket URL.
 */
export function launchHeadlessChromeWebGL(
    chromePath: string,
    userDataDir: string,
    useNativeGpu: boolean = USE_NATIVE_GPU,
): Promise<LaunchedChrome> {
    return new Promise((resolve, reject) => {
        const glFlags = useNativeGpu
            ? [
                  '--use-gl=angle',
                  '--use-angle=metal',
                  '--enable-webgl',
                  '--ignore-gpu-blocklist',
              ]
            : [
                  '--use-gl=angle',
                  '--use-angle=swiftshader-webgl',
                  '--enable-webgl',
                  '--enable-unsafe-swiftshader',
                  '--ignore-gpu-blocklist',
              ];

        const args = [
            '--headless=new',
            '--remote-debugging-port=0',
            `--user-data-dir=${userDataDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            ...glFlags,
            '--disable-extensions',
            '--disable-background-networking',
            '--window-size=1280,800',
            '--enable-precise-memory-info',
            'about:blank',
        ];
        const proc = spawn(chromePath, args, {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stderrBuf = '';
        const timer = setTimeout(() => {
            proc.kill('SIGKILL');
            reject(
                new Error(
                    `Timed out waiting for Chrome DevTools URL. stderr:\n${stderrBuf}`,
                ),
            );
        }, 20_000);

        proc.stderr.on('data', (chunk: Buffer) => {
            stderrBuf += chunk.toString('utf8');
            const match = stderrBuf.match(
                /DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/,
            );
            if (match) {
                clearTimeout(timer);
                resolve({
                    proc,
                    port: Number(match[2]),
                    browserWsUrl: match[1],
                });
            }
        });
        proc.on('error', (err) => {
            clearTimeout(timer);
            reject(err);
        });
        proc.on('exit', (code) => {
            if (!stderrBuf.includes('DevTools listening on')) {
                clearTimeout(timer);
                reject(
                    new Error(
                        `Chrome exited early (${code}). stderr:\n${stderrBuf}`,
                    ),
                );
            }
        });
    });
}

// ---------------------------------------------------------------------------
// Minimal Node 24 Built-in WebSocket CDP Client with Event Subscriptions
// ---------------------------------------------------------------------------

export class CdpClient {
    private readonly wsUrl: string;
    private ws: WebSocket | null = null;
    private nextId = 1;
    private readonly pending = new Map<number, PendingCdpRequest>();
    private readonly eventHandlers = new Map<string, CdpEventHandler[]>();

    constructor(wsUrl: string) {
        this.wsUrl = wsUrl;
    }

    on(method: string, handler: CdpEventHandler): void {
        const existing = this.eventHandlers.get(method);
        if (existing) {
            existing.push(handler);
        } else {
            this.eventHandlers.set(method, [handler]);
        }
    }

    connect(): Promise<void> {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            ws.addEventListener('open', () => resolve());
            ws.addEventListener('error', () =>
                reject(new Error(`CDP WebSocket error for ${this.wsUrl}`)),
            );
            ws.addEventListener('message', (ev) => {
                const msg = JSON.parse(String(ev.data)) as CdpMessage;
                if ('id' in msg && typeof msg.id === 'number') {
                    const slot = this.pending.get(msg.id);
                    if (slot) {
                        this.pending.delete(msg.id);
                        clearTimeout(slot.timer);
                        if (msg.error) {
                            slot.reject(
                                new Error(
                                    `CDP error ${msg.error.code}: ${msg.error.message}`,
                                ),
                            );
                        } else {
                            slot.resolve(msg.result ?? {});
                        }
                    }
                } else if ('method' in msg && msg.method) {
                    const handlers = this.eventHandlers.get(msg.method);
                    if (handlers) {
                        const eventParams = msg.params ?? {};
                        for (const fn of handlers) fn(eventParams);
                    }
                }
            });
            ws.addEventListener('close', () => {
                for (const [, slot] of this.pending) {
                    clearTimeout(slot.timer);
                    slot.reject(new Error('CDP WebSocket closed'));
                }
                this.pending.clear();
            });
        });
    }

    send<TResult = Record<string, unknown>>(
        method: string,
        params: Record<string, unknown> = {},
        timeoutMs = 30_000,
    ): Promise<TResult> {
        return new Promise((resolve, reject) => {
            if (!this.ws) {
                reject(new Error('CDP WebSocket is not connected'));
                return;
            }
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(
                    new Error(
                        `CDP command "${method}" timed out after ${timeoutMs}ms`,
                    ),
                );
            }, timeoutMs);
            this.pending.set(id, {
                resolve: (result) => resolve(result as TResult),
                reject,
                timer,
            });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate<T = unknown>(
        expression: string,
        timeoutMs = 45_000,
    ): Promise<T> {
        const res = await this.send<CdpEvaluateResult>(
            'Runtime.evaluate',
            { expression, awaitPromise: true, returnByValue: true },
            timeoutMs,
        );
        if (res.exceptionDetails) {
            const detail =
                res.exceptionDetails.exception?.description ||
                res.exceptionDetails.text ||
                'Runtime evaluation exception';
            throw new Error(`Browser exception: ${detail}`);
        }
        return res.result?.value as T;
    }

    close(): void {
        try {
            this.ws?.close();
        } catch {
            // ignore
        }
    }
}

/**
 * Fetches the DevTools WebSocket URL for the first available Chrome page target.
 *
 * @param port - Local DevTools debugging port.
 * @returns WebSocket debugger URL for the active page target.
 */
export async function getPageWsUrl(port: number): Promise<string> {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = (await res.json()) as ChromeTarget[];
    const page = targets.find(
        (t) => t.type === 'page' && typeof t.webSocketDebuggerUrl === 'string',
    );
    if (!page || !page.webSocketDebuggerUrl) {
        throw new Error(`No page target found: ${JSON.stringify(targets)}`);
    }
    return page.webSocketDebuggerUrl;
}

// ---------------------------------------------------------------------------
// Main Benchmark & Fuzzer Orchestrator
// ---------------------------------------------------------------------------

/**
 * Executes all 7 Pure-WebGL v7.0 verification stages inside Headless Chrome.
 *
 * @param options - Benchmark execution flags for GPU backend and output format.
 * @returns Full structured telemetry report across all 7 verification stages.
 */
export async function runWebGlBenchSuite({
    useNativeGpu = USE_NATIVE_GPU,
    jsonOnly = JSON_ONLY,
}: WebGlBenchOptions = {}): Promise<WebGlBenchResult> {
    const chromePath = findChromeBinary();
    const { jsPath, cssPath } = await buildWebGlBenchBundle();
    const { server, baseUrl } = await startLocalServer(jsPath, cssPath);
    const userDataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-chrome-webgl-bench-'),
    );

    let chromeProc: ChildProcess | null = null;
    let cdp: CdpClient | null = null;

    const consoleErrors: string[] = [];
    const uncaughtExceptions: string[] = [];
    const browserLogErrors: string[] = [];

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

        cdp.on('Runtime.consoleAPICalled', (rawParams) => {
            const params = rawParams as CdpConsoleApiCalledParams;
            if (params.type === 'error') {
                const text = (params.args ?? [])
                    .map((a) => String(a.value ?? a.description ?? ''))
                    .join(' ');
                consoleErrors.push(text);
            }
        });
        cdp.on('Runtime.exceptionThrown', (rawParams) => {
            const params = rawParams as CdpExceptionThrownParams;
            const desc =
                params.exceptionDetails?.exception?.description ||
                params.exceptionDetails?.text ||
                'Uncaught page exception';
            uncaughtExceptions.push(desc);
        });
        cdp.on('Log.entryAdded', (rawParams) => {
            const params = rawParams as CdpLogEntryAddedParams;
            const entry = params.entry;
            if (entry && entry.level === 'error') {
                browserLogErrors.push(`${entry.source}: ${entry.text}`);
            }
        });

        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Log.enable');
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
                    if (window.__mvWebGlBench) resolve(true);
                    else if (Date.now() - start > 15000) reject(new Error('__mvWebGlBench not loaded'));
                    else setTimeout(check, 25);
                };
                check();
            })`,
            20_000,
        );

        // Stage 1 — Real WebGL2 Boot & Zero Map SVG Paths
        const stage1 = await cdp.evaluate<Stage1Result>(
            `window.__mvWebGlBench.runStage1(${JSON.stringify(baseUrl)})`,
            30_000,
        );

        // Stage 2 — Multi-Layer Heavy Cartography Stress (Secunda Scale)
        const stage2 = await cdp.evaluate<Stage2Result>(
            `window.__mvWebGlBench.runStage2()`,
            45_000,
        );

        // Stage 3 — Live Satellite / OSM Offline / Vector / Hybrid / Dark-Mode Basemap Fuzz
        const stage3 = await cdp.evaluate<Stage3Result>(
            `window.__mvWebGlBench.runStage3(${JSON.stringify(baseUrl)})`,
            60_000,
        );

        // Stage 4 — 5,000 Markers, 0–4 Badges, Semantic Donut Clusters, Stacked 250-Pin Picker & O(deg(v)) Hover
        const stage4 = await cdp.evaluate<Stage4Result>(
            `window.__mvWebGlBench.runStage4()`,
            60_000,
        );

        // Stage 5 — Continuous Pan / Zoom / Rotate / 3D-Tilt Frame-Time Histogram
        const stage5 = await cdp.evaluate<Stage5Result>(
            `window.__mvWebGlBench.runStage5()`,
            60_000,
        );

        // Stage 6 — 12-Embed WebGLContextPool Eviction & Rehydration (Desktop 6 + Mobile 4)
        const stage6 = await cdp.evaluate<Stage6Result>(
            `window.__mvWebGlBench.runStage6(${JSON.stringify(baseUrl)})`,
            60_000,
        );

        // Stage 7 — 25-Cycle Mount/Unmount Heap & Resource Leak Audit
        await cdp.send('HeapProfiler.collectGarbage');
        const s7Baseline = await cdp.evaluate<Stage7Baseline>(
            `window.__mvWebGlBench.initStage7Baseline()`,
            10_000,
        );
        let warmupHeapMB: number | null = null;
        let finalCycle: Stage7CycleResult | null = null;
        const TOTAL_CYCLES = 25;

        for (let c = 1; c <= TOTAL_CYCLES; c++) {
            finalCycle = await cdp.evaluate<Stage7CycleResult>(
                `window.__mvWebGlBench.runStage7Cycle(${c}, ${JSON.stringify(baseUrl)}, ${JSON.stringify(s7Baseline)})`,
                30_000,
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

        const stage7: Stage7Result = {
            cycles: TOTAL_CYCLES,
            baseline: s7Baseline,
            warmupCycle3HeapAfterGcMB: warmupHeapMB,
            finalCycle25HeapAfterGcMB: finalHeapAfterGcMB,
            heapDeltaPostWarmupMB,
            finalCycleState: finalCycle,
        };

        const runtimeErrors = await cdp.evaluate<RuntimeErrorsSummary>(
            `window.__mvWebGlBench.getErrors()`,
            5_000,
        );

        // -------------------------------------------------------------------
        // Strict Assertions Across All 7 Stages
        // -------------------------------------------------------------------
        const failures: string[] = [];

        // Global WebGL / Console / Uncaught Error Checks
        if (consoleErrors.length > 0) {
            failures.push(
                `Console errors (${consoleErrors.length}): ${consoleErrors.slice(0, 5).join(' | ')}`,
            );
        }
        if (uncaughtExceptions.length > 0) {
            failures.push(
                `Uncaught page exceptions (${uncaughtExceptions.length}): ${uncaughtExceptions.slice(0, 5).join(' | ')}`,
            );
        }
        if (browserLogErrors.length > 0) {
            failures.push(
                `Browser/WebGL log errors (${browserLogErrors.length}): ${browserLogErrors.slice(0, 5).join(' | ')}`,
            );
        }
        if (runtimeErrors.engineErrors.length > 0) {
            failures.push(
                `MapEngine errors (${runtimeErrors.engineErrors.length}): ${runtimeErrors.engineErrors.slice(0, 5).join(' | ')}`,
            );
        }
        if (runtimeErrors.webglContextLostCount > 0) {
            failures.push(
                `Unexpected webglcontextlost events: ${runtimeErrors.webglContextLostCount}`,
            );
        }

        // Stage 1
        if (!stage1.isWebGL2) {
            failures.push(
                `Stage 1: Expected WebGL2RenderingContext active, got ${stage1.glVersion}`,
            );
        }
        if (!stage1.proceduralHatchSupported || !stage1.proceduralHatchActive) {
            failures.push(
                `Stage 1: ProceduralHatchLayer not supported/active (${JSON.stringify(stage1)})`,
            );
        }
        if (stage1.glErrorCode !== 0) {
            failures.push(
                `Stage 1: Non-zero WebGL error code ${stage1.glErrorCode}`,
            );
        }
        if (stage1.mapOverlaySvgPaths !== 0) {
            failures.push(
                `Stage 1: Expected 0 map-overlay <svg><path> inside .maplibregl-canvas-container, got ${stage1.mapOverlaySvgPaths}`,
            );
        }

        // Stage 2
        if (stage2.totalPolygonVertices < 100_000) {
            failures.push(
                `Stage 2: Expected >= 100,000 polygon vertices, got ${stage2.totalPolygonVertices}`,
            );
        }
        if (stage2.hatchedPatternCount !== 7 || stage2.hatchPolygonCount < 14) {
            failures.push(
                `Stage 2: Expected all 7 hatch patterns across 14 polygons, got patterns=${stage2.hatchedPatternCount}, polys=${stage2.hatchPolygonCount}`,
            );
        }
        if (
            stage2.dashPresetCount !== 6 ||
            stage2.directionalFlowLines < 120 ||
            stage2.cameraFovWedges < 10 ||
            stage2.edgeLabelPills < 30 ||
            stage2.pointShapesCount !== 11
        ) {
            failures.push(
                `Stage 2: Cartography dataset counts below target (${JSON.stringify(stage2)})`,
            );
        }
        if (
            !stage2.featureCountExactMatch ||
            !stage2.sampleRecordPresent ||
            stage2.lookupIntegrityFailures > 0
        ) {
            failures.push(
                `Stage 2: featureLookup integrity failure (${JSON.stringify(stage2)})`,
            );
        }
        if (stage2.glErrorCode !== 0) {
            failures.push(
                `Stage 2: Non-zero WebGL error code ${stage2.glErrorCode}`,
            );
        }

        // Stage 3
        if (stage3.droppedSources !== 0 || stage3.droppedLayers !== 0) {
            failures.push(
                `Stage 3: Dropped overlay sources (${stage3.droppedSources}) or layers (${stage3.droppedLayers}) during basemap fuzz`,
            );
        }
        if (stage3.droppedSprites !== 0) {
            failures.push(
                `Stage 3: Dropped sprites (${stage3.droppedSprites}) during basemap fuzz`,
            );
        }
        if (stage3.persistentSwapSetStyleCalls !== 0) {
            failures.push(
                `Stage 3: Expected 0 setStyle() wipes on persistent swaps, got ${stage3.persistentSwapSetStyleCalls}`,
            );
        }
        if (stage3.hybridOpacityChecksPassed < 1) {
            failures.push(
                `Stage 3: Hybrid overlay opacity scrubbing did not update mv-base-hybrid-* paint property`,
            );
        }
        if (stage3.glErrorCode !== 0) {
            failures.push(
                `Stage 3: Non-zero WebGL error code ${stage3.glErrorCode}`,
            );
        }

        // Stage 4
        if (stage4.markerCount !== 5000 || stage4.linkCount !== 2000) {
            failures.push(
                `Stage 4: Expected 5,000 markers & 2,000 links, got markers=${stage4.markerCount}, links=${stage4.linkCount}`,
            );
        }
        if (!stage4.lruBounded) {
            failures.push(
                `Stage 4: SpriteAtlas LRU exceeded cap 512 (size=${stage4.atlasSizeAfter5000}, cap=${stage4.atlasCapacity})`,
            );
        }
        if (!stage4.donutClusterSpritePresent) {
            failures.push(
                `Stage 4: Semantic donut cluster sprite (mv-cluster:*) was not synthesized on live map`,
            );
        }
        if (!stage4.incrementalUpsertOk) {
            failures.push(
                `Stage 4: Incremental upsertMarker/removeMarker failed`,
            );
        }
        if (stage4.hoverDimMaxMs >= 5) {
            failures.push(
                `Stage 4: setHoveredMarker took ${stage4.hoverDimMaxMs}ms (budget < 5ms)`,
            );
        }
        if (
            stage4.inspectKind !== 'picker' ||
            stage4.pickerItemsCount < 250 ||
            stage4.pngIconDataUrlsValid < 250
        ) {
            failures.push(
                `Stage 4: 250-pin stack picker failed (kind=${stage4.inspectKind}, items=${stage4.pickerItemsCount}, validPngs=${stage4.pngIconDataUrlsValid})`,
            );
        }
        if (stage4.open250PinPickerMs < 0 || stage4.open250PinPickerMs >= 25) {
            failures.push(
                `Stage 4: 250-pin ClusterPickerPopup open took ${stage4.open250PinPickerMs}ms (budget < 25ms)`,
            );
        }
        if (stage4.xssTriggered || stage4.injectedDangerEls > 0) {
            failures.push(
                `Stage 4: mXSS detected! xssTriggered=${stage4.xssTriggered}, dangerEls=${stage4.injectedDangerEls}`,
            );
        }

        // Stage 5
        // SwiftShader is a pure-CPU software WebGL rasterizer (~10-20x slower than GPU);
        // native Metal (--gpu) runs at 60 FPS (< 25ms p50).
        const p50BudgetMs = useNativeGpu ? 25 : 100;
        if (stage5.samples < 60) {
            failures.push(`Stage 5: Too few rAF samples (${stage5.samples})`);
        }
        if (stage5.p50Ms >= p50BudgetMs) {
            failures.push(
                `Stage 5: Frame time p50=${stage5.p50Ms}ms exceeded budget < ${p50BudgetMs}ms`,
            );
        }

        // Stage 6
        const poolScenarios: ReadonlyArray<[string, PoolCapScenarioResult]> = [
            ['desktop', stage6.desktop],
            ['mobile', stage6.mobile],
        ];
        for (const [modeName, res] of poolScenarios) {
            if (
                res.peakActivePoolCount > res.maxContexts ||
                res.peakLiveCanvasCount > res.maxContexts
            ) {
                failures.push(
                    `Stage 6 (${modeName}): WebGL contexts exceeded cap ${res.maxContexts} (pool=${res.peakActivePoolCount}, canvases=${res.peakLiveCanvasCount})`,
                );
            }
            if (
                res.evictedCount < 12 - res.maxContexts ||
                res.validPngSnapshots < res.evictedCount
            ) {
                failures.push(
                    `Stage 6 (${modeName}): Missing PNG snapshots on evicted embeds (evicted=${res.evictedCount}, validPngs=${res.validPngSnapshots})`,
                );
            }
            if (
                !res.rehydratedActive ||
                !res.cameraRestored ||
                !res.overlayRestored ||
                !res.snapshotClearedOnIdle
            ) {
                failures.push(
                    `Stage 6 (${modeName}): Evicted embed rehydration failed (${JSON.stringify(res)})`,
                );
            }
        }

        // Stage 7
        if (!finalCycle) {
            failures.push('Stage 7: No lifecycle cycles completed');
        } else {
            if (finalCycle.domNodeDelta !== 0) {
                failures.push(
                    `Stage 7: Leaked DOM nodes after 25 cycles (delta=${finalCycle.domNodeDelta})`,
                );
            }
            if (finalCycle.activeIntervalsDelta !== 0) {
                failures.push(
                    `Stage 7: Leaked setInterval timers after 25 cycles (delta=${finalCycle.activeIntervalsDelta})`,
                );
            }
            if (finalCycle.docListenerDelta !== 0) {
                failures.push(
                    `Stage 7: Leaked document listeners after 25 cycles (delta=${finalCycle.docListenerDelta})`,
                );
            }
            if (
                finalCycle.orphanCanvases !== 0 ||
                finalCycle.orphanTooltips !== 0 ||
                finalCycle.activePoolContexts !== 0
            ) {
                failures.push(
                    `Stage 7: Orphan resources remaining (${JSON.stringify(finalCycle)})`,
                );
            }
        }
        if (heapDeltaPostWarmupMB !== null && heapDeltaPostWarmupMB >= 10) {
            failures.push(
                `Stage 7: Post-warmup JS heap grew by ${heapDeltaPostWarmupMB}MB (budget < 10MB)`,
            );
        }

        const report: WebGlBenchResult = {
            timestamp: new Date().toISOString(),
            gpuBackend: useNativeGpu
                ? 'angle-metal'
                : 'angle-swiftshader-webgl',
            passed: failures.length === 0,
            failures,
            errors: {
                consoleErrors,
                uncaughtExceptions,
                browserLogErrors,
                engineErrors: runtimeErrors.engineErrors,
                webglContextLostCount: runtimeErrors.webglContextLostCount,
            },
            stage1_webgl2_boot_and_zero_svg: stage1,
            stage2_multilayer_secunda_cartography: stage2,
            stage3_basemap_switching_fuzzer: stage3,
            stage4_multi_icon_clusters_links_and_picker: stage4,
            stage5_continuous_camera_frame_histogram: stage5,
            stage6_12embed_webgl_pool_eviction: stage6,
            stage7_25cycle_heap_and_resource_leak_audit: stage7,
        };

        const serialized = JSON.stringify(report, null, 2);
        if (jsonOnly) {
            process.stdout.write(`${serialized}\n`);
        } else {
            process.stdout.write(
                `\n=== Real Headless Chrome Pure-WebGL v7.0 Benchmark & Fuzz Telemetry ===\n${serialized}\n`,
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

// Run when executed directly as CLI script
if (isExecutedDirectly(__filename)) {
    runWebGlBenchSuite().catch((err: unknown) => {
        console.error('Pure-WebGL Chrome benchmark failed:', err);
        process.exitCode = 1;
    });
}
