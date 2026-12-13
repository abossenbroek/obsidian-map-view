#!/usr/bin/env -S oxnode
/**
 * @module bench-webgl-browser
 *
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

export interface Stage2SmallPolygonCheck {
    sideLengthMeters: number;
    triangulatedTriangleCount: number;
    hatchPolygonCount: number;
    hatchBatchCount: number;
    glErrorCode: number;
}

export interface Stage2ContextLossCheck {
    method: 'WEBGL_lose_context' | 'synthetic-event';
    lostEventObserved: boolean;
    restoredEventObserved: boolean;
    engineActiveAfterRestore: boolean;
    hatchSupportedAfterRestore: boolean;
    hatchBatchCountAfterRestore: number;
    contextLostAfterRestore: boolean;
    glErrorCodeAfterRestore: number;
    errors: string[];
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
    small25mHatchCheck: Stage2SmallPolygonCheck;
    contextLossRecoveryCheck: Stage2ContextLossCheck;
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

    const entryPath = path.resolve(
        REPO_ROOT,
        'scripts/harness/bench-webgl-entry.ts',
    );
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-webgl-bench-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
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
                entry: entryPath,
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
    const maplibreCssPath = path.join(
        REPO_ROOT,
        'node_modules/maplibre-gl/dist/maplibre-gl.css',
    );
    const maplibreCssBytes = fs.existsSync(maplibreCssPath)
        ? fs.readFileSync(maplibreCssPath)
        : Buffer.alloc(0);
    const emittedCssBytes = fs.existsSync(cssPath)
        ? fs.readFileSync(cssPath)
        : Buffer.alloc(0);
    const cssBytes = Buffer.concat([
        maplibreCssBytes,
        Buffer.from('\n', 'utf8'),
        emittedCssBytes,
    ]);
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

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isCdpError(value: unknown): value is CdpError {
    return (
        isRecord(value) &&
        typeof value.code === 'number' &&
        typeof value.message === 'string' &&
        (value.data === undefined || typeof value.data === 'string')
    );
}

function isCdpMessage(value: unknown): value is CdpMessage {
    if (!isRecord(value)) return false;
    if (typeof value.id === 'number') {
        if (value.result !== undefined && !isRecord(value.result)) {
            return false;
        }
        if (value.error !== undefined && !isCdpError(value.error)) {
            return false;
        }
        return true;
    }
    if (typeof value.method === 'string' && value.method.length > 0) {
        if (value.params !== undefined && !isRecord(value.params)) {
            return false;
        }
        return true;
    }
    return false;
}

function isChromeTarget(value: unknown): value is ChromeTarget {
    return (
        isRecord(value) &&
        typeof value.id === 'string' &&
        typeof value.type === 'string' &&
        typeof value.title === 'string' &&
        typeof value.url === 'string' &&
        (value.webSocketDebuggerUrl === undefined ||
            typeof value.webSocketDebuggerUrl === 'string')
    );
}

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
                let parsed: unknown;
                try {
                    parsed = JSON.parse(String(ev.data)) as unknown;
                } catch {
                    return;
                }
                if (!isCdpMessage(parsed)) {
                    return;
                }
                if ('id' in parsed && typeof parsed.id === 'number') {
                    const slot = this.pending.get(parsed.id);
                    if (slot) {
                        this.pending.delete(parsed.id);
                        clearTimeout(slot.timer);
                        if (parsed.error) {
                            slot.reject(
                                new Error(
                                    `CDP error ${parsed.error.code}: ${parsed.error.message}`,
                                ),
                            );
                        } else {
                            slot.resolve(parsed.result ?? {});
                        }
                    }
                } else if ('method' in parsed && parsed.method) {
                    const handlers = this.eventHandlers.get(parsed.method);
                    if (handlers) {
                        const eventParams = parsed.params ?? {};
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
    const rawTargets: unknown = await res.json();
    if (!Array.isArray(rawTargets)) {
        throw new Error(
            `Invalid Chrome /json/list response: ${JSON.stringify(rawTargets)}`,
        );
    }
    const targets = rawTargets.filter(isChromeTarget);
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
            `window.__mvWebGlBench.runStage2(${JSON.stringify(baseUrl)})`,
            60_000,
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
        const small25m = stage2.small25mHatchCheck;
        if (
            small25m.triangulatedTriangleCount < 2 ||
            small25m.hatchPolygonCount < 1 ||
            small25m.hatchBatchCount < 1 ||
            small25m.glErrorCode !== 0
        ) {
            failures.push(
                `Stage 2: 25m hatched polygon regression check failed (${JSON.stringify(small25m)})`,
            );
        }
        const ctxLoss = stage2.contextLossRecoveryCheck;
        if (
            !ctxLoss.lostEventObserved ||
            !ctxLoss.restoredEventObserved ||
            !ctxLoss.engineActiveAfterRestore ||
            !ctxLoss.hatchSupportedAfterRestore ||
            ctxLoss.hatchBatchCountAfterRestore < 1 ||
            ctxLoss.contextLostAfterRestore ||
            ctxLoss.glErrorCodeAfterRestore !== 0 ||
            ctxLoss.errors.length > 0
        ) {
            failures.push(
                `Stage 2: WebGL context loss/restoration recovery check failed (${JSON.stringify(ctxLoss)})`,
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
