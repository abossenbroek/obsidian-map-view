#!/usr/bin/env -S oxnode
/**
 * @module simulate-hover-flow-browser
 *
 * Real Headless Google Chrome WebGL2 Hover-to-Button User-Flow Simulation.
 *
 * Launches real Headless Chrome over CDP, renders a dense Secunda multi-layer
 * MapLibre GL v5 WebGL2 scene (overlapping procedural-hatch polygons, red
 * pipeline beneath the traverse corridor, `"Chris Hani Cemetery Ext 19"`
 * GeoJSON Point pin, nearby pin, and open empty map space) with real Popper.js
 * v2 popups and the shared {@link HoverPopupController}, and drives real CDP
 * mouse events through all 12 end-to-end user flows:
 *
 * 1. Normal diagonal traverse across lava-floor polygons + pipeline (320 ms, 18 steps) -> click `Copy` (`copyClicks === 1`).
 * 2. Slow trackpad traverse across lava-floor polygons + pipeline (580 ms, 30 steps) -> click `Copy` (`copyClicks === 2`).
 * 3. Pin toggle flow: hover -> click `Pin` -> move away across empty map & polygons for 600 ms -> stays pinned -> click `Close` (`×`).
 * 4. Move away opposite direction (120 px away from popup into empty map) -> dismisses within 700 ms.
 * 5. Fast sweep over 3 overlapping hatched polygons (< 80 ms) -> 0 polygon popups flashed.
 * 6. Intentional polygon dwell (220 ms) -> traverse into polygon popup -> click `Copy` button.
 * 7. On-card immunity & leave-card grace: dwell 1400 ms on card (> 1200 ms stall ceiling) -> click `Copy` -> wobble 8 px outside card for 120 ms & re-enter (rescued!) -> navigate fully out -> stays visible during grace (~150 ms) -> disappears cleanly after grace (~500 ms).
 * 8. Close-button then immediate re-hover (without `resetCounters()`): hover pin -> enter card -> click `Close (×)` -> immediately move back to pin -> popup re-opens cleanly (`isPointerOverPopup === false`).
 * 9. Dwell 1500 ms motionless on pin (> 1200 ms stall timeout) -> diagonal traverse across lava floor -> click `Copy` (`copyClicks === 1`, `hijackCount === 0`).
 * 10. Unpin while on card -> dwell 600 ms on card (stays open) -> leave card -> stays visible at 150 ms grace -> cleanly closes after 450 ms.
 * 11. Contract (c) leave-card wobble onto neighboring pin (~85 ms < 150 ms dwell) -> re-enter card -> preserves original pin popup (`pointOpenCount === 1`).
 * 12. Contract (c) leave-card wobble onto adjacent hatched polygon (~320 ms > 280 ms steal dwell, < 380 ms leave grace) -> re-enter card preserves original pin popup -> staying past 380 ms switches cleanly to polygon popup.
 *
 * Usage:
 *   npx oxnode scripts/simulate-hover-flow-browser.ts
 *   npx oxnode scripts/simulate-hover-flow-browser.ts --gpu
 *   npx oxnode scripts/simulate-hover-flow-browser.ts --json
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
    HoverSimSceneCoords,
    HoverSimState,
    ViewportPoint,
} from './harness/simulate-hover-flow-entry.ts';

/** Per-flow structured pass/fail report with measured timings. */
export interface HoverFlowReport {
    id: string;
    name: string;
    passed: boolean;
    durationMs: number;
    details: Record<string, unknown>;
    error?: string;
}

/** Complete JSON report produced by {@link runHoverFlowSimulation}. */
export interface HoverSimReport {
    timestamp: string;
    gpuBackend: 'angle-metal' | 'angle-swiftshader-webgl';
    isWebGL2: boolean;
    hatchBatchCount: number;
    passed: boolean;
    passedCount: number;
    totalCount: number;
    flows: HoverFlowReport[];
    errors: {
        runtimeErrors: string[];
        consoleErrors: string[];
        uncaughtExceptions: string[];
    };
}

/** Options controlling GPU backend and console output formatting. */
export interface HoverSimOptions {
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
// Bundle Builder & Local Offline Server
// ---------------------------------------------------------------------------

async function buildHoverSimBundle(): Promise<BundlePaths> {
    const viteBuild = await loadViteBuild();
    const outDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-hover-sim-bundle-'),
    );

    const entryPath = path.resolve(
        REPO_ROOT,
        'scripts/harness/simulate-hover-flow-entry.ts',
    );
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-hover-sim-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
            if (id === 'obsidian') return '\0obsidian-hover-sim-stub';
            return null;
        },
        load(id: string): string | null {
            if (id === '\0obsidian-hover-sim-stub') {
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
                    name: 'MvHoverSimBundle',
                    formats: ['iife'],
                    fileName: () => 'mv-hover-sim-bundle.js',
                },
                rollupOptions: {
                    output: {
                        assetFileNames: (assetInfo: ViteAssetInfo) => {
                            const firstName =
                                assetInfo.names?.[0] ??
                                assetInfo.originalFileNames?.[0] ??
                                assetInfo.name;
                            return firstName?.endsWith('.css')
                                ? 'mv-hover-sim-bundle.css'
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
            // Preserve original build error if cleanup fails
        }
        throw err;
    }

    return {
        outDir,
        jsPath: path.join(outDir, 'mv-hover-sim-bundle.js'),
        cssPath: path.join(outDir, 'mv-hover-sim-bundle.css'),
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
<title>Map View Pure-WebGL2 Hover-to-Button Simulation</title>
<link rel="stylesheet" href="/mv-hover-sim-bundle.css" />
<style>
html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #eceae4; font-family: -apple-system, BlinkMacSystemFont, sans-serif; }
.mv-map-engine-gl { position: absolute; inset: 0; width: 100%; height: 100%; }
.mv-hidden { display: none !important; }
.mv-marker-popup-container {
    opacity: 0;
    visibility: hidden;
    pointer-events: none;
    transition: opacity 80ms ease-out, visibility 0s 80ms;
}
.mv-marker-popup-container.visible {
    opacity: 1;
    visibility: visible;
    pointer-events: auto;
    transition: opacity 80ms ease-in;
}
.mv-marker-popup-container.mv-popup-pinned {
    border-color: #7c3aed !important;
}
</style>
</head>
<body>
<script src="/mv-hover-sim-bundle.js"></script>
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
            } else if (url === '/mv-hover-sim-bundle.js') {
                res.writeHead(200, {
                    ...cors,
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-hover-sim-bundle.css') {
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
                reject(new Error('Failed to bind local hover-sim HTTP server'));
                return;
            }
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

// ---------------------------------------------------------------------------
// Real CDP Mouse Choreography Helpers
// ---------------------------------------------------------------------------

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function dispatchMouseMove(
    cdp: CdpClient,
    pt: ViewportPoint,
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

async function moveMouseSmooth(
    cdp: CdpClient,
    from: ViewportPoint,
    to: ViewportPoint,
    durationMs: number,
    steps: number,
): Promise<void> {
    const clampedSteps = Math.max(1, steps);
    const startMs = performance.now();
    for (let i = 1; i <= clampedSteps; i++) {
        const t = i / clampedSteps;
        const x = from.x + (to.x - from.x) * t;
        const y = from.y + (to.y - from.y) * t;
        await dispatchMouseMove(cdp, { x, y });
        const targetElapsed = t * durationMs;
        const remaining = targetElapsed - (performance.now() - startMs);
        if (remaining > 1) {
            await sleep(Math.round(remaining));
        }
    }
}

async function clickAt(cdp: CdpClient, pt: ViewportPoint): Promise<void> {
    const x = Math.round(pt.x);
    const y = Math.round(pt.y);
    await dispatchMouseMove(cdp, { x, y });
    await sleep(15);
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x,
        y,
        button: 'left',
        buttons: 1,
        clickCount: 1,
        pointerType: 'mouse',
    });
    await sleep(15);
    await cdp.send('Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x,
        y,
        button: 'left',
        buttons: 0,
        clickCount: 1,
        pointerType: 'mouse',
    });
    await sleep(25);
}

async function getSimState(cdp: CdpClient): Promise<HoverSimState> {
    return cdp.evaluate<HoverSimState>('window.__mvHoverSim.getState()');
}

async function resetSimCounters(cdp: CdpClient): Promise<HoverSimState> {
    return cdp.evaluate<HoverSimState>('window.__mvHoverSim.resetCounters()');
}

async function waitForCondition<T>(
    fn: () => Promise<T>,
    predicate: (val: T) => boolean,
    timeoutMs: number,
    pollMs = 20,
): Promise<{ matched: boolean; value: T; elapsedMs: number }> {
    const start = performance.now();
    let latest = await fn();
    if (predicate(latest)) {
        return { matched: true, value: latest, elapsedMs: 0 };
    }
    while (performance.now() - start < timeoutMs) {
        await sleep(pollMs);
        latest = await fn();
        if (predicate(latest)) {
            return {
                matched: true,
                value: latest,
                elapsedMs: Math.round(performance.now() - start),
            };
        }
    }
    return {
        matched: false,
        value: latest,
        elapsedMs: Math.round(performance.now() - start),
    };
}

function assertCondition(condition: boolean, message: string): void {
    if (!condition) {
        throw new Error(message);
    }
}

// ---------------------------------------------------------------------------
// Main 11-Flow Simulation Orchestrator
// ---------------------------------------------------------------------------

/**
 * Execute all 11 real-Chrome WebGL2 hover-to-button user-flow simulations.
 *
 * @param options Execution options for GPU backend and JSON-only output mode.
 * @returns Full structured telemetry report covering all 11 user flows.
 */
export async function runHoverFlowSimulation({
    useNativeGpu = USE_NATIVE_GPU,
    jsonOnly = JSON_ONLY,
}: HoverSimOptions = {}): Promise<HoverSimReport> {
    const chromePath = findChromeBinary();

    let bundle: BundlePaths | null = null;
    let userDataDir: string | null = null;
    let server: Server | null = null;
    let chromeProc: ChildProcess | null = null;
    let cdp: CdpClient | null = null;

    const consoleErrors: string[] = [];
    const uncaughtExceptions: string[] = [];
    const flows: HoverFlowReport[] = [];

    try {
        bundle = await buildHoverSimBundle();
        userDataDir = fs.mkdtempSync(
            path.join(os.tmpdir(), 'mv-chrome-hover-sim-'),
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
            deviceScaleFactor: 1,
            mobile: false,
        });

        const loadDone = new Promise<void>((resolve) => {
            cdp?.on('Page.loadEventFired', () => resolve());
        });
        await cdp.send('Page.navigate', { url: `${baseUrl}/` });
        await loadDone;
        await sleep(150);

        const scene = await cdp.evaluate<HoverSimSceneCoords>(
            `window.__mvHoverSim.setup(${JSON.stringify(baseUrl)})`,
            30_000,
        );

        const runFlow = async (
            id: string,
            name: string,
            body: () => Promise<Record<string, unknown>>,
        ): Promise<void> => {
            const t0 = performance.now();
            try {
                const details = await body();
                flows.push({
                    id,
                    name,
                    passed: true,
                    durationMs: Math.round(performance.now() - t0),
                    details,
                });
            } catch (err) {
                flows.push({
                    id,
                    name,
                    passed: false,
                    durationMs: Math.round(performance.now() - t0),
                    details: {},
                    error: err instanceof Error ? err.message : String(err),
                });
            }
        };

        // Helper: cleanly park cursor in empty space and reset telemetry before a flow
        const parkAndReset = async (resetClicks: boolean): Promise<void> => {
            if (!cdp) return;
            await dispatchMouseMove(cdp, scene.emptyFarWest);
            await sleep(80);
            if (resetClicks) {
                await resetSimCounters(cdp);
            } else {
                // Keep cumulative copyClicks across Flow 1 -> Flow 2; just close popup cleanly
                await cdp.evaluate('window.__mvHoverSim.getState()');
            }
        };

        // ── Flow 1: Normal diagonal traverse (320 ms, 18 steps) -> click Copy ──
        await runFlow(
            'flow-1-normal-diagonal-traverse',
            'Normal diagonal traverse across lava-floor polygons (320 ms, 18 steps) -> click Copy',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                // Hover primary pin ("Chris Hani Cemetery Ext 19")
                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    `Pin popup did not open (state=${JSON.stringify(opened.value)})`,
                );

                const copyBtn = opened.value.buttons.copy!;
                const tStart = performance.now();
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    320,
                    18,
                );
                const traverseMs = Math.round(performance.now() - tStart);

                const beforeClick = await getSimState(cdp);
                assertCondition(
                    beforeClick.visible,
                    'Popup closed prematurely during normal diagonal traverse',
                );
                assertCondition(
                    beforeClick.currentTitle === 'Chris Hani Cemetery Ext 19',
                    `Popup hijacked by "${beforeClick.currentTitle}" during traverse`,
                );
                assertCondition(
                    beforeClick.hijackCount === 0,
                    `Expected 0 hijacks, got ${beforeClick.hijackCount}`,
                );

                await clickAt(cdp, copyBtn);
                const afterClick = await getSimState(cdp);
                assertCondition(
                    afterClick.copyClicks === 1,
                    `Expected copyClicks === 1, got ${afterClick.copyClicks}`,
                );

                return {
                    traverseMs,
                    copyClicks: afterClick.copyClicks,
                    hijackCount: afterClick.hijackCount,
                    title: afterClick.currentTitle,
                };
            },
        );

        // ── Flow 2: Slow trackpad traverse (580 ms, 30 steps) -> click Copy (cumulative === 2) ──
        await runFlow(
            'flow-2-slow-trackpad-traverse',
            'Slow trackpad traverse across lava-floor polygons (580 ms, 30 steps) -> click Copy',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                // Move away into empty space and wait for Flow 1 popup to close cleanly (preserving copyClicks === 1)
                await dispatchMouseMove(cdp, scene.emptyFarWest);
                const dismissed = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => !s.visible,
                    900,
                );
                assertCondition(
                    dismissed.matched,
                    'Flow 1 popup did not dismiss before Flow 2',
                );

                // Hover primary pin again
                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not reopen for Flow 2',
                );

                const copyBtn = opened.value.buttons.copy!;
                const tStart = performance.now();
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    580,
                    30,
                );
                const traverseMs = Math.round(performance.now() - tStart);

                const beforeClick = await getSimState(cdp);
                assertCondition(
                    beforeClick.visible &&
                        beforeClick.currentTitle ===
                            'Chris Hani Cemetery Ext 19',
                    `Popup lost or hijacked during 580 ms slow traverse (visible=${beforeClick.visible}, title=${beforeClick.currentTitle})`,
                );
                assertCondition(
                    beforeClick.hijackCount === 0,
                    `Expected 0 hijacks during slow traverse, got ${beforeClick.hijackCount}`,
                );

                await clickAt(cdp, copyBtn);
                const afterClick = await getSimState(cdp);
                assertCondition(
                    afterClick.copyClicks === 2,
                    `Expected cumulative copyClicks === 2, got ${afterClick.copyClicks}`,
                );

                return {
                    traverseMs,
                    copyClicks: afterClick.copyClicks,
                    hijackCount: afterClick.hijackCount,
                };
            },
        );

        // ── Flow 3: Pin toggle flow -> move away 600 ms -> stays pinned -> Close (×) ──
        await runFlow(
            'flow-3-pin-toggle-and-close',
            'Pin toggle flow: hover -> click Pin -> roam empty map & polygons 600 ms -> click Close',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => s.visible && s.buttons.pin !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not open for Flow 3',
                );

                const pinBtn = opened.value.buttons.pin!;
                await moveMouseSmooth(cdp, scene.chrisHaniPin, pinBtn, 260, 14);
                await clickAt(cdp, pinBtn);

                const afterPin = await getSimState(cdp);
                assertCondition(
                    afterPin.pinned && afterPin.visible,
                    `Expected popup pinned & visible after clicking Pin (state=${JSON.stringify(afterPin)})`,
                );

                // Move mouse completely away across empty space and hatched polygons for 600 ms
                await moveMouseSmooth(cdp, pinBtn, scene.emptySouth, 150, 8);
                await moveMouseSmooth(
                    cdp,
                    scene.emptySouth,
                    scene.polyWest,
                    150,
                    8,
                );
                await moveMouseSmooth(
                    cdp,
                    scene.polyWest,
                    scene.emptyFarEast,
                    150,
                    8,
                );
                await sleep(220);

                const afterRoam = await getSimState(cdp);
                assertCondition(
                    afterRoam.visible &&
                        afterRoam.pinned &&
                        afterRoam.currentTitle === 'Chris Hani Cemetery Ext 19',
                    `Pinned popup disappeared or changed while roaming (state=${JSON.stringify(afterRoam)})`,
                );

                const closeBtn = afterRoam.buttons.close!;
                await moveMouseSmooth(
                    cdp,
                    scene.emptyFarEast,
                    closeBtn,
                    120,
                    6,
                );
                await clickAt(cdp, closeBtn);

                const afterClose = await getSimState(cdp);
                assertCondition(
                    !afterClose.visible && !afterClose.pinned,
                    'Pinned popup did not close cleanly when Close (×) was clicked',
                );

                return {
                    stayedPinnedAfterRoam: true,
                    pinToggles: afterClose.pinToggles,
                    closeClicks: afterClose.closeClicks,
                };
            },
        );

        // ── Flow 4: Move away opposite direction (120 px away) -> dismisses within 700 ms ──
        await runFlow(
            'flow-4-retreat-opposite-direction',
            'Move away opposite direction (120 px away from popup) -> dismisses within 700 ms',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => s.visible && s.popupRect !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not open for Flow 4',
                );

                // Move 120 px downward (opposite of top-placed popup) into empty south space
                const awayTarget: ViewportPoint = {
                    x: scene.chrisHaniPin.x,
                    y: Math.max(scene.chrisHaniPin.y + 120, scene.emptySouth.y),
                };
                const moveStart = performance.now();
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    awayTarget,
                    100,
                    8,
                );

                const dismissed = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => !s.visible,
                    700,
                    15,
                );
                const dismissFromMoveStartMs = Math.round(
                    performance.now() - moveStart,
                );
                assertCondition(
                    dismissed.matched,
                    `Popup stayed stuck after moving 120 px away (elapsed=${dismissFromMoveStartMs} ms)`,
                );
                assertCondition(
                    dismissed.elapsedMs <= 700,
                    `Popup dismiss took ${dismissed.elapsedMs} ms after move (> 700 ms budget)`,
                );

                return {
                    dismissAfterMoveMs: dismissed.elapsedMs,
                    totalElapsedMs: dismissFromMoveStartMs,
                };
            },
        );

        // ── Flow 5: Fast sweep over 3 overlapping hatched polygons (< 80 ms) -> 0 popups ──
        await runFlow(
            'flow-5-fast-polygon-sweep-no-spam',
            'Fast sweep over 3 overlapping hatched polygons (< 80 ms) -> 0 polygon popups flashed',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                const sweepStart = performance.now();
                // Rapidly sweep across West -> Center -> East hatched polygons -> empty east in < 80 ms
                const t0 = performance.now();
                await dispatchMouseMove(cdp, scene.polyWest);
                const t1 = performance.now();
                await dispatchMouseMove(cdp, scene.polyCenter);
                const t2 = performance.now();
                await dispatchMouseMove(cdp, scene.polyEast);
                const t3 = performance.now();
                await dispatchMouseMove(cdp, scene.emptyFarEast);
                const sweepMs = Math.round(performance.now() - sweepStart);
                const maxPerPolygonMs = Math.round(
                    Math.max(t1 - t0, t2 - t1, t3 - t2),
                );

                // Wait past AREA_OPEN_INTENT_MS to confirm no delayed popup fires
                await sleep(220);
                const state = await getSimState(cdp);
                assertCondition(
                    sweepMs < 80 || maxPerPolygonMs < 80,
                    `Fast polygon sweep too slow (total=${sweepMs} ms, maxPerPolygon=${maxPerPolygonMs} ms)`,
                );
                assertCondition(
                    state.polygonHoverHits >= 1,
                    `Expected real GPU polygon hover hits during sweep, got ${state.polygonHoverHits}`,
                );
                assertCondition(
                    state.polygonOpenCount === 0 && !state.visible,
                    `Fast polygon sweep falsely opened ${state.polygonOpenCount} polygon popup(s)`,
                );

                return {
                    sweepMs,
                    maxPerPolygonMs,
                    polygonHoverHits: state.polygonHoverHits,
                    polygonOpenCount: state.polygonOpenCount,
                    visible: state.visible,
                };
            },
        );

        // ── Flow 6: Intentional polygon dwell (220 ms) -> move into popup -> click Copy ──
        await runFlow(
            'flow-6-intentional-polygon-dwell',
            'Intentional polygon dwell (220 ms) -> traverse into polygon popup -> click Copy',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.polyCenter);
                await sleep(220);

                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentPriority === 'area' &&
                        s.buttons.copy !== null,
                    400,
                );
                assertCondition(
                    opened.matched,
                    `Polygon popup did not open after 220 ms dwell (state=${JSON.stringify(opened.value)})`,
                );

                const copyBtn = opened.value.buttons.copy!;
                await moveMouseSmooth(cdp, scene.polyCenter, copyBtn, 260, 14);
                await clickAt(cdp, copyBtn);

                const afterClick = await getSimState(cdp);
                assertCondition(
                    afterClick.copyClicks === 1,
                    `Expected polygon popup copyClicks === 1, got ${afterClick.copyClicks}`,
                );

                return {
                    polygonTitle: afterClick.currentTitle,
                    copyClicks: afterClick.copyClicks,
                };
            },
        );

        // ── Flow 7: On-card immunity (1400 ms dwell) + 8 px edge-wobble rescue + leave-card grace ──
        await runFlow(
            'flow-7-on-card-immunity-and-leave-grace',
            'On-card immunity (1400 ms dwell > 1200 ms stall) + 8 px wobble rescue + leave-card grace',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                // 1. Hover pin and enter the popup card
                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.popupRect !== null &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not open for Flow 7',
                );

                const copyBtn = opened.value.buttons.copy!;
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    240,
                    12,
                );

                const entered = await getSimState(cdp);
                assertCondition(
                    entered.visible && entered.isPointerOverPopup,
                    `Pointer failed to enter popup card (state=${JSON.stringify(entered)})`,
                );

                // 2. Dwell on card for 1400 ms (strictly > CORRIDOR_STALL_TIMEOUT_MS = 1200 ms)
                await sleep(1400);
                const afterDwell = await getSimState(cdp);
                assertCondition(
                    afterDwell.visible &&
                        afterDwell.isPointerOverPopup &&
                        afterDwell.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        afterDwell.hijackCount === 0,
                    `Card disappeared or was hijacked during 1400 ms on-card dwell (state=${JSON.stringify(afterDwell)})`,
                );

                // Click button on card after long dwell
                await clickAt(cdp, copyBtn);
                const afterCardClick = await getSimState(cdp);
                assertCondition(
                    afterCardClick.copyClicks === 1,
                    `Card button click failed after 1400 ms dwell (copyClicks=${afterCardClick.copyClicks})`,
                );

                // 3. Wobble 8 px outside the right edge of the card for 120 ms, then re-enter card
                const rect = afterCardClick.popupRect!;
                const wobbleOutPt: ViewportPoint = {
                    x: Math.round(rect.right + 8),
                    y: Math.round(rect.top + rect.height / 2),
                };
                const reenterPt: ViewportPoint = {
                    x: Math.round(rect.right - 24),
                    y: Math.round(rect.top + rect.height / 2),
                };
                await dispatchMouseMove(cdp, wobbleOutPt);
                await sleep(120);

                const duringWobble = await getSimState(cdp);
                assertCondition(
                    duringWobble.visible,
                    'Card disappeared too early during 120 ms 8 px edge wobble',
                );

                await dispatchMouseMove(cdp, reenterPt);
                await sleep(360); // Wait past the original 380 ms leave timer to prove re-entry canceled it!

                const afterRescue = await getSimState(cdp);
                assertCondition(
                    afterRescue.visible &&
                        afterRescue.isPointerOverPopup &&
                        afterRescue.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        afterRescue.hijackCount === 0,
                    `Re-entering card within leave grace did not rescue popup (state=${JSON.stringify(afterRescue)})`,
                );

                // 4. Navigate fully out of card into empty space: stays visible at ~150 ms, gone by ~500 ms
                const leaveStart = performance.now();
                await moveMouseSmooth(
                    cdp,
                    reenterPt,
                    scene.emptyFarEast,
                    40,
                    4,
                );

                await sleep(150);
                const midGrace = await getSimState(cdp);
                assertCondition(
                    midGrace.visible,
                    'Popup vanished before 380 ms leave-card grace window (~150 ms check)',
                );

                const dismissed = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => !s.visible,
                    450,
                    20,
                );
                const totalLeaveDismissMs = Math.round(
                    performance.now() - leaveStart,
                );
                assertCondition(
                    dismissed.matched,
                    `Popup did not dismiss after leave-card grace expired (elapsed=${totalLeaveDismissMs} ms)`,
                );

                return {
                    dwell1400MsSurvived: true,
                    copyClicksAfterDwell: afterCardClick.copyClicks,
                    wobble120MsRescued: true,
                    visibleDuringGraceAt150Ms: midGrace.visible,
                    dismissedAfterLeaveMs: totalLeaveDismissMs,
                    hijackCount: afterRescue.hijackCount,
                };
            },
        );

        // ── Flow 8: Close-button click then immediate re-hover (without resetCounters) ──
        await runFlow(
            'flow-8-close-button-then-immediate-rehover',
            'Close (×) click while pointer is on card -> immediate re-hover pin without resetCounters() re-opens cleanly',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                // Hover pin -> traverse onto card -> click Close (×)
                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened1 = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.close !== null,
                    800,
                );
                assertCondition(
                    opened1.matched,
                    'Pin popup did not open initially for Flow 8',
                );

                const closeBtn = opened1.value.buttons.close!;
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    closeBtn,
                    240,
                    12,
                );
                const onCard = await getSimState(cdp);
                assertCondition(
                    onCard.visible && onCard.isPointerOverPopup,
                    `Pointer did not register over card before clicking Close (state=${JSON.stringify(onCard)})`,
                );

                await clickAt(cdp, closeBtn);
                const afterClose = await getSimState(cdp);
                assertCondition(
                    !afterClose.visible &&
                        !afterClose.isPointerOverPopup &&
                        afterClose.closeClicks === 1,
                    `Popup did not clear visibility & isPointerOverPopup after Close click (state=${JSON.stringify(afterClose)})`,
                );

                // Immediately move back onto the pin WITHOUT calling resetCounters()
                await moveMouseSmooth(
                    cdp,
                    closeBtn,
                    scene.chrisHaniPin,
                    120,
                    6,
                );
                const reopened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19',
                    800,
                );
                assertCondition(
                    reopened.matched,
                    `Popup failed to reopen on immediate re-hover after Close click (state=${JSON.stringify(reopened.value)})`,
                );

                return {
                    closeClicks: reopened.value.closeClicks,
                    reopenedTitle: reopened.value.currentTitle,
                    reopenedVisible: reopened.value.visible,
                    isPointerOverPopupAfterClose: afterClose.isPointerOverPopup,
                    reopenElapsedMs: reopened.elapsedMs,
                };
            },
        );

        // ── Flow 9: Dwell 1500 ms motionless on pin (> 1200 ms stall) -> diagonal traverse -> click Copy ──
        await runFlow(
            'flow-9-dwell-1500ms-on-pin-then-traverse',
            'Dwell 1500 ms motionless on pin (> 1200 ms stall timeout) -> diagonal traverse across lava floor -> click Copy',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not open for Flow 9',
                );
                assertCondition(
                    opened.value.corridorArmed,
                    `Expected corridor to start armed while on pin (state=${JSON.stringify(opened.value)})`,
                );

                // Rest motionless on pin for 1500 ms (> CORRIDOR_STALL_TIMEOUT_MS = 1200 ms)
                await sleep(1500);
                const afterDwell = await getSimState(cdp);
                assertCondition(
                    afterDwell.visible &&
                        afterDwell.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        afterDwell.corridorArmed &&
                        afterDwell.hijackCount === 0,
                    `Corridor stalled or popup closed while resting 1500 ms on pin (state=${JSON.stringify(afterDwell)})`,
                );

                // Diagonal traverse across hatched lava-floor polygons + red pipeline to Copy
                const copyBtn = afterDwell.buttons.copy!;
                const tStart = performance.now();
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    320,
                    18,
                );
                const traverseMs = Math.round(performance.now() - tStart);

                const beforeClick = await getSimState(cdp);
                assertCondition(
                    beforeClick.visible &&
                        beforeClick.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        beforeClick.hijackCount === 0,
                    `Popup hijacked or closed during post-dwell traverse (state=${JSON.stringify(beforeClick)})`,
                );

                await clickAt(cdp, copyBtn);
                const afterClick = await getSimState(cdp);
                assertCondition(
                    afterClick.copyClicks === 1 && afterClick.hijackCount === 0,
                    `Expected copyClicks === 1 & hijackCount === 0, got copyClicks=${afterClick.copyClicks}, hijackCount=${afterClick.hijackCount}`,
                );

                return {
                    pinDwellMs: 1500,
                    traverseMs,
                    copyClicks: afterClick.copyClicks,
                    hijackCount: afterClick.hijackCount,
                };
            },
        );

        // ── Flow 10: Unpin while on card -> dwell 600 ms -> leave card -> grace & close ──
        await runFlow(
            'flow-10-unpin-on-card-then-leave-grace',
            'Pin -> Unpin while still on card -> dwell 600 ms (stays open) -> leave card -> grace at 150 ms -> closes by 450 ms',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.pin !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Pin popup did not open for Flow 10',
                );

                const pinBtn = opened.value.buttons.pin!;
                await moveMouseSmooth(cdp, scene.chrisHaniPin, pinBtn, 240, 12);

                // Click Pin, then click Unpin while cursor remains on the card
                await clickAt(cdp, pinBtn);
                const afterPin = await getSimState(cdp);
                assertCondition(
                    afterPin.visible &&
                        afterPin.pinned &&
                        afterPin.isPointerOverPopup,
                    `Expected pinned card with pointer on card (state=${JSON.stringify(afterPin)})`,
                );

                await clickAt(cdp, pinBtn);
                const afterUnpin = await getSimState(cdp);
                assertCondition(
                    afterUnpin.visible &&
                        !afterUnpin.pinned &&
                        afterUnpin.isPointerOverPopup,
                    `Expected unpinned card still open with pointer on card (state=${JSON.stringify(afterUnpin)})`,
                );

                // Dwell 600 ms on card after unpinning: must remain open!
                await sleep(600);
                const afterOnCardDwell = await getSimState(cdp);
                assertCondition(
                    afterOnCardDwell.visible &&
                        !afterOnCardDwell.pinned &&
                        afterOnCardDwell.isPointerOverPopup,
                    `Unpinned card closed while cursor dwelled 600 ms on card (state=${JSON.stringify(afterOnCardDwell)})`,
                );

                // Navigate fully out of card into empty east space
                const leaveStart = performance.now();
                await moveMouseSmooth(cdp, pinBtn, scene.emptyFarEast, 40, 4);

                await sleep(150);
                const midGrace = await getSimState(cdp);
                assertCondition(
                    midGrace.visible,
                    'Unpinned card closed prematurely during 150 ms leave grace',
                );

                const dismissed = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) => !s.visible,
                    450,
                    20,
                );
                const totalLeaveDismissMs = Math.round(
                    performance.now() - leaveStart,
                );
                assertCondition(
                    dismissed.matched,
                    `Unpinned card failed to close after leave grace expired (elapsed=${totalLeaveDismissMs} ms)`,
                );

                return {
                    pinToggles: afterOnCardDwell.pinToggles,
                    stayedOpenDuring600MsDwell: afterOnCardDwell.visible,
                    visibleAt150MsGrace: midGrace.visible,
                    dismissedAfterLeaveMs: totalLeaveDismissMs,
                };
            },
        );

        // ── Flow 11: Contract (c) leave-card wobble onto neighboring pin for ~90 ms -> re-enter card rescues original pin ──
        await runFlow(
            'flow-11-leave-card-wobble-onto-neighbor-pin',
            'Contract (c): leave card onto neighboring pin for ~90 ms (< 150 ms dwell) -> re-enter card keeps original pin open',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Primary pin popup did not open for Flow 11',
                );

                const copyBtn = opened.value.buttons.copy!;
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    220,
                    12,
                );
                const onCard = await getSimState(cdp);
                assertCondition(
                    onCard.visible && onCard.isPointerOverPopup,
                    `Pointer did not enter card in Flow 11 (state=${JSON.stringify(onCard)})`,
                );

                // Brief wobble off card directly onto neighboring Synfuels pin (~85 ms < 150 ms), then back to card
                await dispatchMouseMove(cdp, scene.synfuelsPin);
                await sleep(85);
                const midWobble = await getSimState(cdp);
                assertCondition(
                    midWobble.visible &&
                        midWobble.currentTitle === 'Chris Hani Cemetery Ext 19',
                    `Neighboring pin immediately replaced card during leave-grace wobble (state=${JSON.stringify(midWobble)})`,
                );

                await dispatchMouseMove(cdp, copyBtn);
                await sleep(250);
                const afterRescue = await getSimState(cdp);
                assertCondition(
                    afterRescue.visible &&
                        afterRescue.isPointerOverPopup &&
                        afterRescue.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        afterRescue.pointOpenCount === 1,
                    `Re-entering card after brief pin wobble failed to preserve original popup (state=${JSON.stringify(afterRescue)})`,
                );

                return {
                    wobbleDurationMs: 85,
                    preservedTitle: afterRescue.currentTitle,
                    pointOpenCount: afterRescue.pointOpenCount,
                };
            },
        );

        // ── Flow 12: Contract (c) leave-card wobble onto hatched polygon (~320 ms > 280 ms steal dwell, < 380 ms leave grace) ──
        await runFlow(
            'flow-12-leave-card-wobble-onto-polygon',
            'Contract (c): leave card onto hatched polygon for ~320 ms (> 280 ms steal dwell, < 380 ms grace) -> re-enter rescues pin -> staying past grace switches to polygon',
            async () => {
                if (!cdp) throw new Error('CDP disconnected');
                await parkAndReset(true);

                await dispatchMouseMove(cdp, scene.chrisHaniPin);
                const opened = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentTitle === 'Chris Hani Cemetery Ext 19' &&
                        s.buttons.copy !== null,
                    800,
                );
                assertCondition(
                    opened.matched,
                    'Primary pin popup did not open for Flow 12',
                );

                const copyBtn = opened.value.buttons.copy!;
                await moveMouseSmooth(
                    cdp,
                    scene.chrisHaniPin,
                    copyBtn,
                    220,
                    12,
                );
                const onCard = await getSimState(cdp);
                assertCondition(
                    onCard.visible && onCard.isPointerOverPopup,
                    `Pointer did not enter card in Flow 12 (state=${JSON.stringify(onCard)})`,
                );

                // Wobble off card onto adjacent hatched polygon (polyWest) for 320 ms:
                // strictly > AREA_STEAL_DWELL_MS (280 ms) and < HOVER_POPUP_CLOSE_DELAY_MS (380 ms)
                await dispatchMouseMove(cdp, scene.polyWest);
                await sleep(320);
                const midWobble = await getSimState(cdp);
                assertCondition(
                    midWobble.visible &&
                        midWobble.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        midWobble.polygonHoverHits >= 1 &&
                        midWobble.polygonOpenCount === 0,
                    `Hatched polygon stole card before 380 ms leave grace elapsed (state=${JSON.stringify(midWobble)})`,
                );

                // Re-enter card to rescue the original pin popup and cancel the pending polygon dwell
                await dispatchMouseMove(cdp, copyBtn);
                await sleep(250);
                const afterRescue = await getSimState(cdp);
                assertCondition(
                    afterRescue.visible &&
                        afterRescue.isPointerOverPopup &&
                        afterRescue.currentTitle ===
                            'Chris Hani Cemetery Ext 19' &&
                        afterRescue.polygonOpenCount === 0,
                    `Re-entering card after 320 ms polygon wobble failed to preserve pin popup (state=${JSON.stringify(afterRescue)})`,
                );

                // Now leave card onto polyWest and stay past the 380 ms leave grace -> polygon opens cleanly
                await dispatchMouseMove(cdp, scene.polyWest);
                const switched = await waitForCondition(
                    () => getSimState(cdp!),
                    (s) =>
                        s.visible &&
                        s.currentPriority === 'area' &&
                        s.polygonOpenCount >= 1,
                    750,
                    20,
                );
                assertCondition(
                    switched.matched,
                    `Staying on hatched polygon past 380 ms leave grace did not open polygon popup (state=${JSON.stringify(switched.value)})`,
                );

                return {
                    wobbleDurationMs: 320,
                    rescuedPinTitle: afterRescue.currentTitle,
                    polygonHoverHitsDuringWobble: midWobble.polygonHoverHits,
                    switchedToPolygonTitle: switched.value.currentTitle,
                    switchedElapsedMs: switched.elapsedMs,
                };
            },
        );

        const runtimeErrors = await cdp.evaluate<string[]>(
            'window.__mvHoverSim.getErrors()',
        );
        await cdp.evaluate('window.__mvHoverSim.teardown()');

        const passedCount = flows.filter((f) => f.passed).length;
        const allFlowsPassed =
            passedCount === flows.length &&
            runtimeErrors.length === 0 &&
            consoleErrors.length === 0 &&
            uncaughtExceptions.length === 0;

        const report: HoverSimReport = {
            timestamp: new Date().toISOString(),
            gpuBackend: useNativeGpu
                ? 'angle-metal'
                : 'angle-swiftshader-webgl',
            isWebGL2: scene.isWebGL2,
            hatchBatchCount: scene.hatchBatchCount,
            passed: allFlowsPassed,
            passedCount,
            totalCount: flows.length,
            flows,
            errors: {
                runtimeErrors,
                consoleErrors,
                uncaughtExceptions,
            },
        };

        if (jsonOnly) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log(
                `\n=== Pure-WebGL2 Hover-to-Button Chrome Simulation (${report.gpuBackend}, WebGL2=${report.isWebGL2}, hatchBatches=${report.hatchBatchCount}) ===`,
            );
            for (const f of flows) {
                const status = f.passed ? 'PASS' : 'FAIL';
                const extra = f.passed
                    ? JSON.stringify(f.details)
                    : (f.error ?? 'Unknown failure');
                console.log(
                    `[${status}] ${f.id} (${f.durationMs} ms): ${f.name}\n       ${extra}`,
                );
            }
            console.log(
                `\nSummary: ${passedCount}/${flows.length} flows PASSED | runtimeErrors=${runtimeErrors.length} consoleErrors=${consoleErrors.length} uncaught=${uncaughtExceptions.length}`,
            );
        }

        if (!allFlowsPassed) {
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
        for (const tempDir of [userDataDir, bundle?.outDir]) {
            if (!tempDir) continue;
            try {
                fs.rmSync(tempDir, {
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
    runHoverFlowSimulation().catch((err: unknown) => {
        console.error('Hover-flow Chrome simulation failed:', err);
        process.exitCode = 1;
    });
}
