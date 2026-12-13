#!/usr/bin/env -S oxnode
/**
 * @module stress-test-browser
 *
 * Real Headless Google Chrome Heavy Map Stress Harness (Secunda Vault Scale — Pure-WebGL v7.0).
 *
 * Runs the real Chrome WebGL2 MapLibre GL v5 engine (`MapEngine`, `GeoJsonGpuLayer`,
 * `ProceduralHatchLayer`, `MarkerClusterGpuLayer`, `SpriteAtlas`, `WebGLContextPool`) via
 * `scripts/bench-webgl-browser.ts` and outputs Secunda-scale stress telemetry covering:
 *  - WebGL2 + GLSL ES 3.00 `fwidth()` procedural hatch compilation & zero map `<svg><path>`
 *  - 6 simultaneous GeoJSON layers (100k+ polygon vertices, all 7 hatches, all 6 dash presets,
 *    128 directional GPU chevron lines, 10 Camera FOV wedges w/ range rings, 30 edge labels,
 *    all 11 geometric point shapes + letter-in-circle markers)
 *  - 5,000 multi-icon markers + 2,000 GPU link edges + 7/18/250-pin stacked cluster picker
 *  - Continuous `z10 -> z19 -> z12` pan/zoom/rotate/tilt frame-time histogram (`p50`/`p95`/`p99`)
 *  - 12-embed `WebGLContextPool` eviction/rehydration & 25-cycle heap leak verification
 *
 * Usage:
 *   oxnode scripts/stress-test-browser.ts
 *   oxnode scripts/stress-test-browser.ts --gpu
 *   oxnode scripts/stress-test-browser.ts --json
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { WebGlBenchResult } from './bench-webgl-browser.ts';
import { runWebGlBenchSuite } from './bench-webgl-browser.ts';

const __filename = fileURLToPath(import.meta.url);
const USE_NATIVE_GPU = process.argv.includes('--gpu');
const JSON_ONLY = process.argv.includes('--json');

async function main(): Promise<WebGlBenchResult> {
    const report = await runWebGlBenchSuite({
        useNativeGpu: USE_NATIVE_GPU,
        jsonOnly: true,
    });

    if (!JSON_ONLY) {
        console.error(
            `[stress-test-browser] Pure-WebGL v7.0 (${report.gpuBackend}): ` +
                `${report.passed ? 'PASSED' : 'FAILED'} ` +
                `(verts=${report.stage2_multilayer_secunda_cartography.totalPolygonVertices}, ` +
                `markers=${report.stage4_multi_icon_clusters_links_and_picker.markerCount}, ` +
                `picker250=${report.stage4_multi_icon_clusters_links_and_picker.open250PinPickerMs}ms, ` +
                `p50=${report.stage5_continuous_camera_frame_histogram.p50Ms}ms, ` +
                `heapDelta=${report.stage7_25cycle_heap_and_resource_leak_audit.heapDeltaPostWarmupMB}MB)`,
        );
    }

    if (!report.passed) {
        process.exitCode = 1;
    }

    return report;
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
    main().catch((err: unknown) => {
        console.error('Pure-WebGL Chrome stress harness failed:', err);
        process.exitCode = 1;
    });
}
