#!/usr/bin/env -S oxnode
/**
 * @module simulate-emoji-pins-browser
 *
 * Real Headless Google Chrome WebGL2 User-Flow Simulation for
 * Google-Maps-Style Pure-WebGL Emoji Pins (`v7.1.0`).
 *
 * Launches real Headless Chrome over CDP, compiles the real TypeScript sources
 * (`MapEngine`, `SpriteAtlas`, `MarkerClusterGpuLayer`, `GeoJsonGpuLayer`,
 * `InteractionController`), and verifies:
 * 1. WebGL2 context active with `0` `.maplibregl-marker` DOM elements and `0` map SVG paths.
 * 2. Real Chrome Canvas2D RGBA emoji rasterization (`'emoji-pin'` 36×46 teardrop well
 *    vs floating `'emoji'` 36×36 halo, chromatic color pixels, multi-codepoint ZWJ/flag/VS16
 *    emojis, badged pin, GeoJSON emoji points, and pixel differentiation).
 * 3. Bottom vs center GPU anchor alignment and Supercluster zoom-out merge / zoom-in split.
 * 4. Real CDP mouse hover, click hit-testing, pan drag, and wheel zoom across all emoji shapes.
 * 5. Real `WEBGL_lose_context` loss and restoration recovery with `0` runtime/console/GL errors.
 *
 * Usage:
 *   oxnode scripts/simulate-emoji-pins-browser.ts
 *   oxnode scripts/simulate-emoji-pins-browser.ts --gpu
 *   oxnode scripts/simulate-emoji-pins-browser.ts --json
 */

import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import type { Server } from 'node:http';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import {
    type CdpConsoleApiCalledParams,
    CdpClient,
    type CdpExceptionThrownParams,
    findChromeBinary,
    getPageWsUrl,
    launchHeadlessChromeWebGL,
    loadViteBuild,
    type ViteAssetInfo,
    type ViteVirtualPlugin,
} from './bench-webgl-browser.ts';
import type {
    ClusterZoomStateReport,
    EmojiContextRecoveryReport,
    EmojiInteractionReport,
    EmojiLabelPlacementReport,
    EmojiPopupClearanceReport,
    EmojiSimSetupReport,
    EmojiSimViewportPoint,
} from './harness/simulate-emoji-pins-entry.ts';

/** Per-stage structured pass/fail result for the Emoji Pins Chrome simulation. */
export interface EmojiStageReport {
    id: string;
    name: string;
    passed: boolean;
    durationMs: number;
    details: Record<string, unknown>;
    error?: string;
}

/** Complete JSON report produced by {@link runEmojiPinsSimulation}. */
export interface EmojiSimReport {
    timestamp: string;
    gpuBackend: 'angle-metal' | 'angle-swiftshader-webgl';
    isWebGL2: boolean;
    passed: boolean;
    passedCount: number;
    totalCount: number;
    stages: EmojiStageReport[];
    errors: {
        runtimeErrors: string[];
        consoleErrors: string[];
        uncaughtExceptions: string[];
    };
}

/** Options controlling GPU backend and console output formatting. */
export interface EmojiSimOptions {
    useNativeGpu?: boolean;
    jsonOnly?: boolean;
}

interface BundlePaths {
    outDir: string;
    jsPath: string;
    cssPath: string;
}

interface LocalServerHandle {
    server: Server;
    baseUrl: string;
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const USE_NATIVE_GPU = process.argv.includes('--gpu');
const JSON_ONLY = process.argv.includes('--json');

// ---------------------------------------------------------------------------
// Minimal valid 256x256 OSM PNG tile generator (zero external network traffic)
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
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function generateOsmTilePng256(): Buffer {
    const w = 256;
    const h = 256;
    const stride = w * 4 + 1;
    const raw = Buffer.alloc(stride * h);
    for (let y = 0; y < h; y++) {
        const rowOff = y * stride;
        raw[rowOff] = 0;
        for (let x = 0; x < w; x++) {
            const p = rowOff + 1 + x * 4;
            const grid = x % 64 === 0 || y % 64 === 0;
            raw[p] = grid ? 210 : 242;
            raw[p + 1] = grid ? 216 : 239;
            raw[p + 2] = grid ? 224 : 233;
            raw[p + 3] = 255;
        }
    }
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 6;
    const idat = zlib.deflateSync(raw, { level: 1 });
    return Buffer.concat([
        Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
        pngChunk('IHDR', ihdr),
        pngChunk('IDAT', idat),
        pngChunk('IEND', Buffer.alloc(0)),
    ]);
}

const OSM_TILE_PNG = generateOsmTilePng256();

// ---------------------------------------------------------------------------
// Bundle Builder & Local Offline HTTP Server
// ---------------------------------------------------------------------------

async function buildEmojiSimBundle(): Promise<BundlePaths> {
    const viteBuild = await loadViteBuild();
    const outDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-emoji-sim-bundle-'),
    );

    const entryPath = path.resolve(
        REPO_ROOT,
        'scripts/harness/simulate-emoji-pins-entry.ts',
    );
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-emoji-sim-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
            if (id === 'obsidian') return '\0obsidian-emoji-sim-stub';
            return null;
        },
        load(id: string): string | null {
            if (id === '\0obsidian-emoji-sim-stub') {
                return `
                    export * from ${JSON.stringify(obsidianMockPath)};
                    export function getIcon() { return null; }
                    export function setIcon() {}
                    export async function request() { return ''; }
                    export async function requestUrl() { return { status: 200, text: '', json: {} }; }
                `;
            }
            return null;
        },
    };

    try {
        await viteBuild({
            root: REPO_ROOT,
            logLevel: 'silent',
            plugins: [virtualPlugin],
            resolve: {
                conditions: ['browser'],
                alias: [
                    { find: 'src', replacement: path.join(REPO_ROOT, 'src') },
                ],
            },
            build: {
                outDir,
                emptyOutDir: false,
                minify: false,
                cssCodeSplit: false,
                lib: {
                    entry: entryPath,
                    name: 'MvEmojiSimBundle',
                    formats: ['iife'],
                    fileName: () => 'mv-emoji-sim-bundle.js',
                },
                rollupOptions: {
                    output: {
                        assetFileNames: (assetInfo: ViteAssetInfo) => {
                            const firstName =
                                assetInfo.names?.[0] ??
                                assetInfo.originalFileNames?.[0] ??
                                assetInfo.name;
                            return firstName?.endsWith('.css')
                                ? 'mv-emoji-sim-bundle.css'
                                : '[name][extname]';
                        },
                    },
                },
            },
        });
    } catch (err) {
        try {
            fs.rmSync(outDir, { recursive: true, force: true });
        } catch {
            // Preserve original build error
        }
        throw err;
    }

    return {
        outDir,
        jsPath: path.join(outDir, 'mv-emoji-sim-bundle.js'),
        cssPath: path.join(outDir, 'mv-emoji-sim-bundle.css'),
    };
}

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

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Map View Pure-WebGL2 Google-Maps Emoji Pins Simulation</title>
<link rel="stylesheet" href="/mv-emoji-sim-bundle.css" />
<style>
html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #eceae4; }
.mv-map-engine-gl { position: absolute; inset: 0; width: 100%; height: 100%; }
.mv-hidden { display: none !important; }
</style>
</head>
<body>
<script src="/mv-emoji-sim-bundle.js"></script>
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
            } else if (url === '/mv-emoji-sim-bundle.js') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-emoji-sim-bundle.css') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'text/css; charset=utf-8',
                });
                res.end(cssBytes);
            } else if (url.startsWith('/tile/osm/')) {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'image/png',
                    'Cache-Control': 'public, max-age=3600',
                });
                res.end(OSM_TILE_PNG);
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
                reject(new Error('Failed to bind local emoji-sim HTTP server'));
                return;
            }
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

// ---------------------------------------------------------------------------
// CDP Mouse & Wheel Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function dispatchMouseMove(
    cdp: CdpClient,
    pt: EmojiSimViewportPoint,
): Promise<void> {
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: Math.round(pt.x),
        y: Math.round(pt.y),
        button: 'none',
        buttons: 0,
        pointerType: 'mouse',
    });
}

async function clickAt(
    cdp: CdpClient,
    pt: EmojiSimViewportPoint,
): Promise<void> {
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    await dispatchMouseMove(cdp, { x, y });
    await sleep(30);
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
    });
    await sleep(20);
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
    });
    await sleep(40);
}

async function dragPan(
    cdp: CdpClient,
    from: EmojiSimViewportPoint,
    to: EmojiSimViewportPoint,
): Promise<void> {
    const steps = 8;
    await dispatchMouseMove(cdp, from);
    await sleep(20);
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: Math.round(from.x),
        y: Math.round(from.y),
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
    });
    for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        await cdp.send('Input.dispatchMouseEvent', {
            type: 'mouseMoved',
            x: Math.round(from.x + (to.x - from.x) * t),
            y: Math.round(from.y + (to.y - from.y) * t),
            button: 'left',
            buttons: 1,
            pointerType: 'mouse',
        });
        await sleep(16);
    }
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: Math.round(to.x),
        y: Math.round(to.y),
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
    });
    await sleep(120);
}

async function wheelZoom(
    cdp: CdpClient,
    pt: EmojiSimViewportPoint,
    deltaY: number,
): Promise<void> {
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseWheel',
        x: Math.round(pt.x),
        y: Math.round(pt.y),
        deltaX: 0,
        deltaY,
        pointerType: 'mouse',
    });
    await sleep(140);
}

async function waitForCondition<T>(
    fn: () => Promise<T>,
    predicate: (val: T) => boolean,
    timeoutMs: number,
    pollMs = 25,
): Promise<{ matched: boolean; value: T }> {
    const start = performance.now();
    let latest = await fn();
    if (predicate(latest)) {
        return { matched: true, value: latest };
    }
    while (performance.now() - start < timeoutMs) {
        await sleep(pollMs);
        latest = await fn();
        if (predicate(latest)) {
            return { matched: true, value: latest };
        }
    }
    return { matched: false, value: latest };
}

function assertCondition(condition: boolean, message: string): void {
    if (!condition) {
        throw new Error(message);
    }
}

// ---------------------------------------------------------------------------
// Main Real-Chrome WebGL2 Emoji Pin Simulation Orchestrator
// ---------------------------------------------------------------------------

/**
 * Execute all Pure-WebGL2 Google-Maps Emoji Pin simulation stages in real Headless Chrome.
 *
 * @param options Execution options selecting GPU backend and output format.
 * @returns Structured JSON simulation report covering pixel rendering, anchors, clusters, interaction, and context recovery.
 */
export async function runEmojiPinsSimulation({
    useNativeGpu = USE_NATIVE_GPU,
    jsonOnly = JSON_ONLY,
}: EmojiSimOptions = {}): Promise<EmojiSimReport> {
    const chromePath = findChromeBinary();

    let bundle: BundlePaths | null = null;
    let userDataDir: string | null = null;
    let server: Server | null = null;
    let chromeProc: ChildProcess | null = null;
    let cdp: CdpClient | null = null;

    const consoleErrors: string[] = [];
    const uncaughtExceptions: string[] = [];
    const stages: EmojiStageReport[] = [];

    try {
        bundle = await buildEmojiSimBundle();
        userDataDir = fs.mkdtempSync(
            path.join(os.tmpdir(), 'mv-chrome-emoji-sim-'),
        );
        const started = await startLocalServer(bundle.jsPath, bundle.cssPath);
        server = started.server;
        const { baseUrl } = started;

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

        await cdp.send('Page.enable');
        await cdp.send('Runtime.enable');
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 800,
            deviceScaleFactor: 2,
            mobile: false,
        });

        const loadDone = new Promise<void>((resolve) => {
            cdp?.on('Page.loadEventFired', () => resolve());
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/` });
        await loadDone;
        await sleep(150);

        const simState: {
            setup: EmojiSimSetupReport | null;
            targets: EmojiSimSetupReport['targets'] | null;
        } = { setup: null, targets: null };

        const runStage = async (
            id: string,
            name: string,
            body: () => Promise<Record<string, unknown>>,
        ): Promise<void> => {
            const t0 = performance.now();
            try {
                const details = await body();
                stages.push({
                    id,
                    name,
                    passed: true,
                    durationMs: Math.round(performance.now() - t0),
                    details,
                });
            } catch (err) {
                stages.push({
                    id,
                    name,
                    passed: false,
                    durationMs: Math.round(performance.now() - t0),
                    details: {},
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        };

        // ── Stage 1: WebGL2 Mount & Zero DOM Markers ──
        await runStage(
            'stage-1-webgl2-boot-zero-dom',
            'WebGL2 mount with 0 .maplibregl-marker DOM elements and 0 overlay SVG paths',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                const report = await cdp.evaluate<EmojiSimSetupReport>(
                    `window.__mvEmojiSim.setup(${JSON.stringify(baseUrl)})`,
                    30_000,
                );
                simState.setup = report;
                simState.targets = report.targets;
                assertCondition(
                    report.isWebGL2,
                    `Expected WebGL2RenderingContext active, got ${report.glVersion}`,
                );
                assertCondition(
                    report.glErrorCode === 0,
                    `Expected glErrorCode === 0, got ${report.glErrorCode}`,
                );
                assertCondition(
                    report.domMarkerCount === 0,
                    `Expected 0 DOM .maplibregl-marker elements, got ${report.domMarkerCount}`,
                );
                assertCondition(
                    report.mapOverlaySvgPaths === 0,
                    `Expected 0 map overlay SVG paths, got ${report.mapOverlaySvgPaths}`,
                );
                assertCondition(
                    report.anchorChecks.unclusteredLayerCount >= 2 &&
                        report.anchorChecks.geojsonSymbolLayerCount >= 2,
                    `Expected rendered emoji markers & geojson points, got ${JSON.stringify(report.anchorChecks)}`,
                );
                return {
                    glVersion: report.glVersion,
                    glRenderer: report.glRenderer,
                    domMarkerCount: report.domMarkerCount,
                    mapOverlaySvgPaths: report.mapOverlaySvgPaths,
                };
            },
        );

        // ── Stage 2: Chrome Canvas2D RGBA Emoji Rasterization & Visual Diff ──
        await runStage(
            'stage-2-canvas2d-rgba-emoji-pixels',
            'Real Chrome HiDPI Canvas2D RGBA pixel rendering across emoji-pin, floating emoji & multi-codepoint glyphs',
            async () => {
                const setupReport = simState.setup;
                if (!setupReport) throw new Error('Setup did not complete');
                for (const check of setupReport.spriteChecks) {
                    assertCondition(
                        check.opaquePixels > 200 &&
                            check.centerNonWhitePixels > 25 &&
                            check.centerChromaticPixels > 15,
                        `Sprite ${check.label} (${check.spriteId}) failed color/density check: ${JSON.stringify(check)}`,
                    );
                }
                const pinCheck = setupReport.spriteChecks.find(
                    (s) => s.label === 'emoji-pin-factory',
                );
                const floatCheck = setupReport.spriteChecks.find(
                    (s) => s.label === 'emoji-float-water',
                );
                assertCondition(
                    pinCheck?.width === 72 && pinCheck?.height === 92,
                    `Expected emoji-pin 72x92 @2x dimensions, got ${JSON.stringify(pinCheck)}`,
                );
                assertCondition(
                    floatCheck?.width === 72 && floatCheck?.height === 72,
                    `Expected floating emoji 72x72 @2x dimensions, got ${JSON.stringify(floatCheck)}`,
                );
                assertCondition(
                    setupReport.pinVsFloatingDiffPixels > 250,
                    `Expected emoji-pin vs floating emoji pixel diff > 250, got ${setupReport.pinVsFloatingDiffPixels}`,
                );
                assertCondition(
                    setupReport.bareVsAccentedDiffPixels > 80,
                    `Expected bare vs accented floating emoji pixel diff > 80, got ${setupReport.bareVsAccentedDiffPixels}`,
                );
                return {
                    spriteCount: setupReport.spriteChecks.length,
                    pinVsFloatingDiffPixels:
                        setupReport.pinVsFloatingDiffPixels,
                    bareVsAccentedDiffPixels:
                        setupReport.bareVsAccentedDiffPixels,
                    centerPixelRatios: setupReport.spriteChecks.map((s) => ({
                        label: s.label,
                        size: `${s.width}x${s.height}`,
                        centerNonWhitePixels: s.centerNonWhitePixels,
                        centerChromaticPixels: s.centerChromaticPixels,
                        chromaticPixels: s.chromaticPixels,
                    })),
                };
            },
        );

        // ── Stage 3: Bottom vs Center Anchors & Cluster Merge/Split ──
        await runStage(
            'stage-3-anchors-and-cluster-split-merge',
            'Bottom vs center GPU icon-anchor properties and Supercluster merge (z9.5) / split (z17.5)',
            async () => {
                const setupReport = simState.setup;
                if (!cdp || !setupReport) {
                    throw new Error('Simulation not initialized');
                }
                assertCondition(
                    setupReport.anchorChecks.markerHotelAnchor === 'bottom',
                    `Expected standalone-hotel anchor 'bottom', got ${setupReport.anchorChecks.markerHotelAnchor}`,
                );
                assertCondition(
                    setupReport.anchorChecks.markerWaterAnchor === 'center',
                    `Expected standalone-water anchor 'center', got ${setupReport.anchorChecks.markerWaterAnchor}`,
                );
                assertCondition(
                    setupReport.anchorChecks.geojsonCemeteryAnchor === 'bottom',
                    `Expected GeoJSON emoji-pin anchor 'bottom', got ${setupReport.anchorChecks.geojsonCemeteryAnchor}`,
                );
                assertCondition(
                    setupReport.anchorChecks.geojsonFlareAnchor === 'center',
                    `Expected GeoJSON floating emoji anchor 'center', got ${setupReport.anchorChecks.geojsonFlareAnchor}`,
                );

                const zoomReport = await cdp.evaluate<ClusterZoomStateReport>(
                    'window.__mvEmojiSim.inspectClusterZoomStates()',
                    20_000,
                );
                simState.targets = zoomReport.restoredTargets;
                assertCondition(
                    zoomReport.zoomOutClusterCount >= 1 &&
                        zoomReport.zoomOutClusterSpriteRegistered,
                    `Expected merged donut cluster sprite at z9.5, got ${JSON.stringify(zoomReport)}`,
                );
                assertCondition(
                    zoomReport.zoomInUnclusteredCount >= 6 &&
                        zoomReport.zoomInClusterEmojiSpritesPresent,
                    `Expected split individual emoji sprites at z17.5, got ${JSON.stringify(zoomReport)}`,
                );
                assertCondition(
                    zoomReport.domMarkerCount === 0 &&
                        zoomReport.glErrorCode === 0,
                    `Expected 0 DOM markers and glError 0 after zoom transitions`,
                );
                return {
                    anchorChecks: setupReport.anchorChecks,
                    zoomOutClusterCount: zoomReport.zoomOutClusterCount,
                    zoomInUnclusteredCount: zoomReport.zoomInUnclusteredCount,
                };
            },
        );

        // ── Stage 4: Real CDP Hover, Click Hit-Testing, Pan & Wheel Zoom ──
        await runStage(
            'stage-4-cdp-hover-click-pan-zoom',
            'CDP hover & click hit-testing across bottom emoji-pin, center emoji, GeoJSON emoji points, pan & wheel zoom',
            async () => {
                const liveTargets = simState.targets;
                if (!cdp || !liveTargets) {
                    throw new Error('Live targets unavailable');
                }
                await cdp.evaluate(
                    'window.__mvEmojiSim.resetInteractionState()',
                );
                const getState = (): Promise<EmojiInteractionReport> =>
                    cdp!.evaluate<EmojiInteractionReport>(
                        'window.__mvEmojiSim.getInteractionState()',
                    );

                // Hover + click bottom-anchored emoji-pin well (18px above tip) and top body (38px above tip)
                await clickAt(cdp, liveTargets.hotelPinHit);
                const hitHotel = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.includes('marker:standalone-hotel'),
                    2000,
                );
                assertCondition(
                    hitHotel.matched &&
                        hitHotel.value.hoverHistory.includes(
                            'marker:standalone-hotel',
                        ),
                    `Expected hover + click on marker:standalone-hotel, got ${JSON.stringify(hitHotel.value)}`,
                );
                const beforeTopBodyCount = hitHotel.value.clickHistory.length;
                await clickAt(cdp, liveTargets.hotelTopBodyHit);
                const hitHotelTop = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.length > beforeTopBodyCount,
                    2000,
                );
                assertCondition(
                    hitHotelTop.matched &&
                        hitHotelTop.value.clickHistory.at(-1) ===
                            'marker:standalone-hotel',
                    `Expected top body of bottom-anchored emoji-pin to hit marker:standalone-hotel, got ${JSON.stringify(hitHotelTop.value)}`,
                );
                // 8px below bottom tip MUST miss (proves bottom anchor rather than center anchor)
                const beforeBelowMissCount =
                    hitHotelTop.value.clickHistory.length;
                await clickAt(cdp, liveTargets.hotelBelowTipMiss);
                const missBelowTip = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.length > beforeBelowMissCount,
                    1500,
                );
                assertCondition(
                    missBelowTip.matched &&
                        missBelowTip.value.clickHistory.at(-1) === 'none',
                    `Expected 8px below bottom tip to miss marker:standalone-hotel, got ${JSON.stringify(missBelowTip.value)}`,
                );

                // Hover + click center-anchored floating emoji & lower halo; verify 26px above center misses
                await clickAt(cdp, liveTargets.waterFloatingHit);
                const hitWater = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.includes('marker:standalone-water'),
                    2000,
                );
                assertCondition(
                    hitWater.matched &&
                        hitWater.value.hoverHistory.includes(
                            'marker:standalone-water',
                        ),
                    `Expected hover + click on marker:standalone-water, got ${JSON.stringify(hitWater.value)}`,
                );
                const beforeLowerHaloCount = hitWater.value.clickHistory.length;
                await clickAt(cdp, liveTargets.waterLowerHaloHit);
                const hitWaterLower = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.length > beforeLowerHaloCount,
                    2000,
                );
                assertCondition(
                    hitWaterLower.matched &&
                        hitWaterLower.value.clickHistory.at(-1) ===
                            'marker:standalone-water',
                    `Expected +10px below center to hit center-anchored marker:standalone-water, got ${JSON.stringify(hitWaterLower.value)}`,
                );
                const beforeAboveMissCount =
                    hitWaterLower.value.clickHistory.length;
                await clickAt(cdp, liveTargets.waterAboveMiss);
                const missWaterAbove = await waitForCondition(
                    getState,
                    (s) => s.clickHistory.length > beforeAboveMissCount,
                    1500,
                );
                assertCondition(
                    missWaterAbove.matched &&
                        missWaterAbove.value.clickHistory.at(-1) === 'none',
                    `Expected 26px above center to miss center-anchored marker:standalone-water, got ${JSON.stringify(missWaterAbove.value)}`,
                );

                // Hover + click GeoJSON emoji-pin & floating emoji with EXACT feature IDs
                const expectedCemeteryTarget = `geojson:${simState.setup?.anchorChecks.cemeteryFeatureKey}`;
                const expectedFlareTarget = `geojson:${simState.setup?.anchorChecks.flareFeatureKey}`;
                assertCondition(
                    Boolean(simState.setup?.anchorChecks.cemeteryFeatureKey) &&
                        Boolean(simState.setup?.anchorChecks.flareFeatureKey),
                    `Expected non-null GeoJSON feature keys in anchorChecks, got ${JSON.stringify(simState.setup?.anchorChecks)}`,
                );
                await clickAt(cdp, liveTargets.geojsonCemeteryHit);
                const hitGeoCemetery = await waitForCondition(
                    getState,
                    (s) =>
                        s.clickHistory.includes(expectedCemeteryTarget) &&
                        s.hoverHistory.includes(expectedCemeteryTarget),
                    2000,
                );
                assertCondition(
                    hitGeoCemetery.matched,
                    `Expected exact GeoJSON emoji-pin hit (${expectedCemeteryTarget}), got ${JSON.stringify(hitGeoCemetery.value)}`,
                );

                await clickAt(cdp, liveTargets.geojsonFlareHit);
                const hitGeoFlare = await waitForCondition(
                    getState,
                    (s) =>
                        s.clickHistory.includes(expectedFlareTarget) &&
                        s.hoverHistory.includes(expectedFlareTarget),
                    2000,
                );
                assertCondition(
                    hitGeoFlare.matched,
                    `Expected exact GeoJSON floating emoji hit (${expectedFlareTarget}), got ${JSON.stringify(hitGeoFlare.value)}`,
                );

                // Verify Popper v2 clearance bounds never overlap emoji pins or steal canvas clicks
                const popupClearance =
                    await cdp.evaluate<EmojiPopupClearanceReport>(
                        'window.__mvEmojiSim.verifyPopupClearance()',
                    );
                assertCondition(
                    !popupClearance.hotelOverlapsPin &&
                        popupClearance.hotelClearancePx >= 4 &&
                        popupClearance.hotelWellElementTag === 'CANVAS' &&
                        !popupClearance.waterOverlapsPin &&
                        popupClearance.waterClearancePx >= 4,
                    `Popup clearance check failed: ${JSON.stringify(popupClearance)}`,
                );

                // Verify emoji-pin label vertical centering with the emoji well and zero badge clipping
                const labelPlacement =
                    await cdp.evaluate<EmojiLabelPlacementReport>(
                        'window.__mvEmojiSim.verifyLabelWellPlacement()',
                    );
                assertCondition(
                    labelPlacement.hotelLabelHitAtWellCenter &&
                        labelPlacement.hotelLabelMissAtTipBase &&
                        labelPlacement.hotelLabelCenterOffsetY !== null &&
                        Math.abs(labelPlacement.hotelLabelCenterOffsetY + 27) <=
                            2 &&
                        labelPlacement.badgedLabelHitAtClearedOffset &&
                        labelPlacement.badgedLabelCenterOffsetY !== null &&
                        Math.abs(
                            labelPlacement.badgedLabelCenterOffsetY + 31,
                        ) <= 2 &&
                        labelPlacement.badgedLabelCenterOffsetY <=
                            labelPlacement.hotelLabelCenterOffsetY - 2 &&
                        labelPlacement.badgedLabelLeftOffsetX !== null &&
                        labelPlacement.badgedLabelLeftOffsetX >= 22 &&
                        labelPlacement.badgedTopBadgeFreeOfLabel &&
                        labelPlacement.badgedBottomBadgeFreeOfLabel &&
                        labelPlacement.glErrorCode === 0,
                    `Label placement check failed: ${JSON.stringify(labelPlacement)}`,
                );

                // Clear onto empty space
                await dispatchMouseMove(cdp, liveTargets.emptySpace);
                const cleared = await waitForCondition(
                    getState,
                    (s) => s.lastHoverTarget === 'none',
                    2000,
                );
                assertCondition(
                    cleared.matched,
                    `Expected hover cleared to none on empty space, got ${cleared.value.lastHoverTarget}`,
                );

                // Real CDP pan drag & wheel zoom
                const beforeNav = await getState();
                await dragPan(cdp, liveTargets.dragStart, liveTargets.dragEnd);
                const afterPan = await getState();
                const movedLat = Math.abs(
                    afterPan.centerAfterPan[0] - beforeNav.centerAfterPan[0],
                );
                const movedLng = Math.abs(
                    afterPan.centerAfterPan[1] - beforeNav.centerAfterPan[1],
                );
                assertCondition(
                    movedLat > 1e-4 || movedLng > 1e-4,
                    `Expected CDP dragPan to move map center, got delta (${movedLat}, ${movedLng})`,
                );

                await wheelZoom(cdp, liveTargets.clusterCenter, -240);
                const afterWheel = await getState();
                assertCondition(
                    afterWheel.zoomAfterWheel > afterPan.zoomAfterWheel,
                    `Expected CDP mouseWheel zoom-in (${afterPan.zoomAfterWheel} -> ${afterWheel.zoomAfterWheel})`,
                );
                assertCondition(
                    afterWheel.domMarkerCount === 0 &&
                        afterWheel.glErrorCode === 0,
                    `Expected 0 DOM markers and glError 0 after interactions`,
                );

                return {
                    hoverTargets: afterWheel.hoverHistory,
                    clickTargets: afterWheel.clickHistory,
                    popupClearance,
                    labelPlacement,
                    panDeltaLatLng: [movedLat, movedLng],
                    zoomBeforeWheel: afterPan.zoomAfterWheel,
                    zoomAfterWheel: afterWheel.zoomAfterWheel,
                };
            },
        );

        // ── Stage 5: Real WebGL2 Context Loss & Restoration Recovery ──
        await runStage(
            'stage-5-webgl-context-recovery',
            'WEBGL_lose_context loss & restoration preserves WebGL2 emoji sprites cleanly',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                const rec = await cdp.evaluate<EmojiContextRecoveryReport>(
                    'window.__mvEmojiSim.runContextLossRecovery()',
                    20_000,
                );
                assertCondition(
                    rec.lostEventObserved &&
                        rec.restoredEventObserved &&
                        rec.engineActiveAfterRestore &&
                        !rec.contextLostAfterRestore &&
                        rec.styleImageMissingEvictedCount >= 4 &&
                        rec.styleImageMissingAutoRecovered &&
                        rec.spritesIntactAfterRestore &&
                        rec.renderedMarkersAfterRestore >= 2 &&
                        rec.renderedGeoSymbolsAfterRestore >= 2 &&
                        rec.domMarkerCount === 0 &&
                        rec.glErrorCodeAfterRestore === 0,
                    `Context & styleimagemissing recovery failed: ${JSON.stringify(rec)}`,
                );
                return {
                    method: rec.method,
                    lostEventObserved: rec.lostEventObserved,
                    restoredEventObserved: rec.restoredEventObserved,
                    styleImageMissingEvictedCount:
                        rec.styleImageMissingEvictedCount,
                    styleImageMissingAutoRecovered:
                        rec.styleImageMissingAutoRecovered,
                    spritesIntactAfterRestore: rec.spritesIntactAfterRestore,
                    renderedMarkersAfterRestore:
                        rec.renderedMarkersAfterRestore,
                    renderedGeoSymbolsAfterRestore:
                        rec.renderedGeoSymbolsAfterRestore,
                    glErrorCodeAfterRestore: rec.glErrorCodeAfterRestore,
                };
            },
        );

        const runtimeErrors = await cdp.evaluate<string[]>(
            'window.__mvEmojiSim.getErrors()',
        );
        await cdp.evaluate('window.__mvEmojiSim.teardown()');

        const passedCount = stages.filter((s) => s.passed).length;
        const noErrors =
            runtimeErrors.length === 0 &&
            consoleErrors.length === 0 &&
            uncaughtExceptions.length === 0;
        const passed = passedCount === stages.length && noErrors;

        const report: EmojiSimReport = {
            timestamp: new Date().toISOString(),
            gpuBackend: useNativeGpu
                ? 'angle-metal'
                : 'angle-swiftshader-webgl',
            isWebGL2: Boolean(simState.setup?.isWebGL2),
            passed,
            passedCount,
            totalCount: stages.length,
            stages,
            errors: {
                runtimeErrors,
                consoleErrors,
                uncaughtExceptions,
            },
        };

        const serialized = JSON.stringify(report, null, 2);
        if (jsonOnly) {
            process.stdout.write(`${serialized}\n`);
        } else {
            process.stdout.write(
                `\n=== Real Headless Chrome Pure-WebGL2 Emoji Pins v7.1.0 Simulation (${passedCount}/${stages.length} passed) ===\n${serialized}\n`,
            );
        }

        if (!passed) {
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
        server?.close();
        if (userDataDir) {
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
        if (bundle?.outDir) {
            try {
                fs.rmSync(bundle.outDir, {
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
    runEmojiPinsSimulation().catch((err: unknown) => {
        console.error('Emoji pins browser simulation failed:', err);
        process.exitCode = 1;
    });
}
