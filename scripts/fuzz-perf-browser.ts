#!/usr/bin/env -S oxnode
/**
 * @module fuzz-perf-browser
 *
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

    const entryPath = path.resolve(
        REPO_ROOT,
        'scripts/harness/fuzz-perf-entry.ts',
    );
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const virtualPlugin: ViteVirtualPlugin = {
        name: 'mv-webgl-fuzz-virtual',
        enforce: 'pre',
        resolveId(id: string): string | null {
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
                entry: entryPath,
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
