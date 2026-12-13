/**
 * @module harness/bench-webgl-entry
 *
 * Browser-side Pure-WebGL v7.0 7-stage benchmark & adversarial fuzz harness
 * executed inside real Headless Chrome via `scripts/bench-webgl-browser.ts`.
 */

import type { StyleSpecification } from 'maplibre-gl';
import { mount as svelteMount, unmount as svelteUnmount } from 'svelte';
import ClusterPickerPopup from '../../src/components/ClusterPickerPopup.svelte';
import { MapDrawController } from '../../src/edit/mapDrawController.ts';
import {
    GEOJSON_GPU_LAYER_IDS,
    GEOJSON_GPU_SOURCE_IDS,
    type GeoJsonGpuInput,
    GeoJsonGpuLayer,
} from '../../src/engine/geojsonGpuLayer.ts';
import { InteractionController } from '../../src/engine/interactionController.ts';
import {
    type BasemapLayerBundle,
    MapEngine,
    type MapLibreEngineInstanceLike,
    OVERLAY_ANCHOR_LAYER_ID,
} from '../../src/engine/mapEngine.ts';
import {
    MvFullscreenControl,
    MvLocateControl,
    MvScaleBarControl,
    MvZoomCompassControl,
} from '../../src/engine/mapHudControls.ts';
import {
    GPU_LAYER_IDS,
    GPU_SOURCE_IDS,
    type GpuLinkEdgeInput,
    type GpuMarkerInput,
    MarkerClusterGpuLayer,
} from '../../src/engine/markerClusterGpuLayer.ts';
import {
    lngLatToMercator01,
    supportsProceduralHatch,
    triangulatePolygonWithHoles,
} from '../../src/engine/proceduralHatchLayer.ts';
import { GeoLatLng } from '../../src/geo/latLng.ts';
import {
    EXTRA_MARKER_COLOR_PALETTE,
    type GeoJsonShapeKind,
    MAX_SPRITES,
    type PinShape,
    SDF_SPRITE_IDS,
} from '../../src/icons/spriteAtlas.ts';
import {
    acquireOfflineProtocol,
    registerOfflineTileSource,
    releaseOfflineProtocol,
    unregisterOfflineTileSource,
} from '../../src/offline/offlineProtocol.ts';
import {
    type BasemapTileSource,
    buildPersistentBasemapBundle,
} from '../../src/vector/vectorStyleBuilder.ts';
import { WebGLContextPool } from '../../src/vector/webglPool.ts';
import type {
    PoolCapScenarioResult,
    RuntimeErrorsSummary,
    Stage1Result,
    Stage2ContextLossCheck,
    Stage2Result,
    Stage2SmallPolygonCheck,
    Stage3Result,
    Stage4Result,
    Stage5Result,
    Stage6Result,
    Stage7Baseline,
    Stage7CycleResult,
} from '../bench-webgl-browser.ts';

interface PerformanceMemory {
    readonly usedJSHeapSize: number;
    readonly totalJSHeapSize: number;
    readonly jsHeapSizeLimit: number;
}

interface PerformanceWithMemory extends Performance {
    readonly memory?: PerformanceMemory;
}

interface RawMapWithInternals extends MapLibreEngineInstanceLike {
    painter?: {
        context?: {
            gl?: WebGL2RenderingContext | WebGLRenderingContext;
        };
    };
    getPaintProperty?(layerId: string, name: string): unknown;
    listImages?(): string[];
}

/** Browser global API exposed on `window.__mvWebGlBench` for CDP evaluation. */
export interface MvWebGlBenchApi {
    getErrors(): RuntimeErrorsSummary;
    runStage1(baseUrl: string): Promise<Stage1Result>;
    runStage2(baseUrl: string): Promise<Stage2Result>;
    runStage3(baseUrl: string): Promise<Stage3Result>;
    runStage4(): Promise<Stage4Result>;
    runStage5(): Promise<Stage5Result>;
    runStage6(baseUrl: string): Promise<Stage6Result>;
    initStage7Baseline(): Stage7Baseline;
    runStage7Cycle(
        cycleIndex: number,
        baseUrl: string,
        baseline: Pick<
            Stage7Baseline,
            'baselineDomNodes' | 'baselineIntervals' | 'baselineDocListeners'
        >,
    ): Promise<Stage7CycleResult>;
}

declare global {
    interface Window {
        __mvWebGlBench?: MvWebGlBenchApi;
        __mvXssTriggered?: number;
    }
}

// ── Instrument timers, document listeners, and runtime errors for leak & error audits ──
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
        (type === 'keydown' ||
            type === 'mousemove' ||
            type === 'pointermove' ||
            type === 'touchmove')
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
    opts?: boolean | EventListenerOptions,
): void {
    if (listener === null) return;
    if (
        this === document &&
        (type === 'keydown' ||
            type === 'mousemove' ||
            type === 'pointermove' ||
            type === 'touchmove')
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

const engineErrors: string[] = [];
let webglContextLostCount = 0;

function recordEngineError(stage: string, err: Error): void {
    engineErrors.push(`[${stage}] ${err?.message || String(err)}`);
}

// ── Coordinates & Deterministic PRNG ──
const SYNFUELS: [number, number] = [-26.52, 29.15];
const EMBALENHLE: [number, number] = [-26.546, 29.081];
const SECUNDA: [number, number] = [-26.505, 29.185];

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

function waitForNextMapEvent(
    engine: MapEngine,
    eventName: string,
    timeoutMs = 8000,
): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap();
        if (!raw) {
            resolve(false);
            return;
        }
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                raw.off(eventName, onEv);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onEv = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on(eventName, onEv);
    });
}

function waitForMapEvent(
    engine: MapEngine,
    eventName: string,
    timeoutMs = 8000,
): Promise<boolean> {
    const raw = engine.getRawMap();
    if (!raw) return Promise.resolve(false);
    if (
        eventName === 'style.load' &&
        typeof raw.isStyleLoaded === 'function' &&
        raw.isStyleLoaded()
    ) {
        return Promise.resolve(true);
    }
    return waitForNextMapEvent(engine, eventName, timeoutMs);
}

function waitForIdle(engine: MapEngine, timeoutMs = 6000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap();
        if (!raw) {
            resolve(false);
            return;
        }
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                raw.off('idle', onIdle);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onIdle = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('idle', onIdle);
        if (typeof raw.triggerRepaint === 'function') raw.triggerRepaint();
    });
}

function waitForCanvasEvent(
    canvas: HTMLCanvasElement,
    eventName: string,
    timeoutMs = 3000,
): Promise<boolean> {
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            canvas.removeEventListener(eventName, onEvent);
            resolve(ok);
        };
        const onEvent = () => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        canvas.addEventListener(eventName, onEvent);
    });
}

function createHostEl(
    id: string,
    width = 1280,
    height = 800,
    left = 0,
    top = 0,
): HTMLDivElement {
    const prev = document.getElementById(id);
    if (prev) prev.remove();
    const el = document.createElement('div');
    el.id = id;
    el.style.cssText = `position:fixed;left:${left}px;top:${top}px;width:${width}px;height:${height}px;overflow:hidden;`;
    document.body.appendChild(el);
    return el;
}

function getGlContextFromEngine(
    engine: MapEngine,
): WebGL2RenderingContext | WebGLRenderingContext | null {
    const raw = engine.getRawMap() as RawMapWithInternals | null;
    if (!raw) return null;
    if (raw.painter?.context?.gl) return raw.painter.context.gl;
    const canvas = typeof raw.getCanvas === 'function' ? raw.getCanvas() : null;
    if (!canvas) return null;
    return canvas.getContext('webgl2') ?? canvas.getContext('webgl');
}

// ---------------------------------------------------------------------------
// Dataset Generators (Secunda Scale)
// ---------------------------------------------------------------------------

interface HeavyGeoJsonStats {
    layerCount: number;
    totalPolygonVertices: number;
    hatchedPatternCount: number;
    dashPresetCount: number;
    directionalFlowLines: number;
    cameraFovWedges: number;
    edgeLabelPills: number;
    pointShapesCount: number;
    letterInCircleCount: number;
}

function buildSixHeavyGeoJsonLayers(): {
    layers: GeoJsonGpuInput[];
    stats: HeavyGeoJsonStats;
} {
    // Layer 1: 350 MultiPolygons (~100,800 polygon vertices)
    const parcelFeatures: GeoJSON.Feature<GeoJSON.MultiPolygon>[] = [];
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
                name: `Secunda Parcel ${i + 1}`,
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
    ] as const;
    const hatchColors = [
        '#dc2626',
        '#d97706',
        '#2563eb',
        '#16a34a',
        '#7c3aed',
        '#0891b2',
        '#be185d',
    ];
    const hatchFeatures: GeoJSON.Feature<GeoJSON.Polygon>[] = [];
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
                name: `Plume Hatch ${pat} #${i + 1}`,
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
    const dashSpecs: ReadonlyArray<{ name: string; strokeStyle: string }> = [
        { name: 'solid', strokeStyle: 'solid' },
        { name: 'dashed', strokeStyle: 'dashed' },
        { name: 'dotted', strokeStyle: 'dotted' },
        { name: 'dash-dot', strokeStyle: 'dash-dot' },
        { name: 'long-dash', strokeStyle: 'long-dash' },
        { name: 'rail-ticks', strokeStyle: 'rail-ticks' },
    ];
    const dashFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
    for (let i = 0; i < 18; i++) {
        const spec = dashSpecs[i % dashSpecs.length];
        const y = -26.62 + i * 0.011;
        dashFeatures.push({
            type: 'Feature',
            properties: {
                name: `Corridor ${spec.name} #${i + 1}`,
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
    const flowFeatures: GeoJSON.Feature<GeoJSON.LineString>[] = [];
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
                Number(
                    (
                        SYNFUELS[1] +
                        (Math.cos(angle) * d - Math.sin(angle) * wobble) *
                            degPerKmLng
                    ).toFixed(6),
                ),
                Number(
                    (
                        SYNFUELS[0] +
                        (Math.sin(angle) * d + Math.cos(angle) * wobble) *
                            degPerKmLat
                    ).toFixed(6),
                ),
            ]);
        }
        flowFeatures.push({
            type: 'Feature',
            properties: {
                name: `Flow Pipeline #${i + 1}`,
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
    const fovFeatures: GeoJSON.Feature<GeoJSON.Point>[] = [];
    const formats = ['4x5', '6x7', 'iq3-100', '35mm'];
    const lenses = [90, 150, 210, 50];
    for (let i = 0; i < 10; i++) {
        const bearing = (i * 36) % 360;
        const lat = -26.56 + (i % 5) * 0.022;
        const lng = 29.06 + Math.floor(i / 5) * 0.14;
        fovFeatures.push({
            type: 'Feature',
            properties: {
                name: `Camera Station #${i + 1}`,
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
            geometry: {
                type: 'Point',
                coordinates: [Number(lng.toFixed(6)), Number(lat.toFixed(6))],
            },
        });
    }

    // Layer 6: 30 offline edge-label pills + all 11 GeoJSON point shapes + letter-in-circle markers
    const labelAndPointFeatures: GeoJSON.Feature[] = [];
    const cardinals = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
    for (let i = 0; i < 30; i++) {
        const lat = -26.61 + Math.floor(i / 6) * 0.032;
        const lng = 29.03 + (i % 6) * 0.04;
        labelAndPointFeatures.push({
            type: 'Feature',
            properties: {
                name: `Labeled Ring #${i + 1}`,
                'layer-group': 'labels',
                stroke: hatchColors[i % hatchColors.length],
                'stroke-width': 1.5,
                'edge-label': `Zone-${i + 1} (${(i + 1) * 2}km)`,
                'edge-label-position': cardinals[i % cardinals.length],
            },
            geometry: {
                type: 'LineString',
                coordinates: [
                    [Number(lng.toFixed(6)), Number(lat.toFixed(6))],
                    [
                        Number((lng + 0.018).toFixed(6)),
                        Number((lat + 0.006).toFixed(6)),
                    ],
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
                name: `Point Shape ${shape}`,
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
                name: `Station ${letters[i]}`,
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
            geojson: {
                type: 'FeatureCollection',
                features: labelAndPointFeatures,
            },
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

function buildMultiIconMarkersAndLinks(
    totalMarkers: number,
    totalLinks: number,
): {
    markers: GpuMarkerInput[];
    links: GpuLinkEdgeInput[];
    hubMarkerId: string;
    stack250Coord: [number, number];
} {
    const shapes: PinShape[] = [
        'circle',
        'square',
        'star',
        'penta',
        'simple-circle',
    ];
    const colors: string[] = [
        ...Object.keys(EXTRA_MARKER_COLOR_PALETTE), // 15 named colors
        '#0f766e', // 16th custom hex color
    ];
    const iconSpecs: Array<{
        icon?: string;
        prefix?: string;
        number?: string;
    }> = [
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

    // Co-located stacks: 7 at eMbalenhle, 18 at Secunda, 250 at Synfuels Gate (including mXSS payloads!)
    const addStack = (
        prefix: string,
        coord: [number, number],
        count: number,
        color: string,
        injectXss = false,
    ): void => {
        for (let i = 0; i < count; i++) {
            const id = `${prefix}-${i + 1}`;
            const iconPick = iconSpecs[i % iconSpecs.length];
            const badgeCount = i % 5; // 0..4 corner badges
            const xssSuffix =
                injectXss && i % 25 === 0
                    ? ' <img src=x onerror="window.__mvXssTriggered=1"><script>window.__mvXssTriggered=2</script>'
                    : '';
            markers.push({
                id,
                location: GeoLatLng.from(coord),
                title: `${prefix} Pin #${i + 1}${xssSuffix}`,
                subtitle: `Secunda/Field/${id}.md${xssSuffix}`,
                tags: [
                    '#secunda',
                    `#stack-${prefix.toLowerCase()}`,
                    i % 2 === 0 ? '#plume' : '#field',
                ],
                icon: {
                    shape: shapes[i % shapes.length],
                    markerColor: color,
                    iconColor: '#ffffff',
                    ...iconPick,
                    badges:
                        badgeCount > 0
                            ? badgePool.slice(0, badgeCount)
                            : undefined,
                },
            });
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
            id: `site-${i + 1}`,
            location: new GeoLatLng(lat, lng),
            title: `Highveld Site #${i + 1}`,
            subtitle: `Notes/Site-${i + 1}.md`,
            tags: ['#highveld', `#zone-${i % 8}`],
            icon: {
                shape,
                markerColor: color,
                iconColor: color === 'white' ? '#1e293b' : '#ffffff',
                ...iconPick,
                badges:
                    badgeCount > 0 ? badgePool.slice(0, badgeCount) : undefined,
            },
        });
    }

    // 2,000 GPU link edges including a hub node of degree 40 for O(deg(v)) hover test
    const links: GpuLinkEdgeInput[] = [];
    const hubIndex = 275; // first scattered marker
    const hubMarker = markers[Math.min(hubIndex, markers.length - 1)];
    for (let e = 0; e < totalLinks && markers.length > 2; e++) {
        const from =
            e < 40 ? hubMarker : markers[Math.floor(rng() * markers.length)];
        let to = markers[Math.floor(rng() * markers.length)];
        if (to.id === from.id) to = markers[(e + 1) % markers.length];
        links.push({
            id: `link-${e}`,
            fromId: from.id,
            toId: to.id,
            from: from.location,
            to: to.location,
            color: e % 3 === 0 ? '#dc2626' : '#3b82f6',
            width: 1.5,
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

function buildHybridOverlayStyle(): StyleSpecification {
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
                                    [29.18, -26.5],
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

interface BasemapBundleSet {
    satelliteLight: BasemapLayerBundle;
    satelliteDark: BasemapLayerBundle;
    osmOfflineLight: BasemapLayerBundle;
    osmOfflineDark: BasemapLayerBundle;
    hybridLight: BasemapLayerBundle;
    hybridDark: BasemapLayerBundle;
    vectorFullStyle: BasemapLayerBundle;
}

function makeBasemapBundles(
    baseUrl: string,
    offlineSourceKey: string,
): BasemapBundleSet {
    const satSource: BasemapTileSource = {
        name: 'Local Satellite Imagery',
        urlLight: `${baseUrl}/tile/satellite/{z}/{x}/{y}.png`,
        maxZoom: 19,
        currentMode: 'light',
        type: 'raster',
        styleCategory: 'satellite',
    };
    const osmOfflineSource: BasemapTileSource = {
        name: 'Local OSM Cached',
        urlLight: `${baseUrl}/tile/osm/{z}/{x}/{y}.png`,
        maxZoom: 19,
        currentMode: 'light',
        type: 'raster',
    };
    const hybridSource: BasemapTileSource = {
        name: 'Local Hybrid Satellite + Vector',
        urlLight: `${baseUrl}/tile/satellite/{z}/{x}/{y}.png`,
        maxZoom: 19,
        currentMode: 'light',
        type: 'hybrid',
        hybridOverlayOpacity: 0.85,
    };
    const vectorStyleSource: BasemapTileSource = {
        name: 'Local Vector Style JSON',
        urlLight: `${baseUrl}/style/local-vector.json`,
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
// Stage 2 Regression Sub-Checks (25 m Hatched Polygon & WebGL Context Recovery)
// ---------------------------------------------------------------------------

async function runSmall25mHatchSubCheck(
    engine: MapEngine,
    geoJson: GeoJsonGpuLayer,
): Promise<Stage2SmallPolygonCheck> {
    const sideLengthMeters = 25;
    const latRad = (SYNFUELS[0] * Math.PI) / 180;
    const halfDegLat = sideLengthMeters / 2 / 111_320;
    const halfDegLng = sideLengthMeters / 2 / (111_320 * Math.cos(latRad));

    const ringLngLat: [number, number][] = [
        [SYNFUELS[1] - halfDegLng, SYNFUELS[0] - halfDegLat],
        [SYNFUELS[1] + halfDegLng, SYNFUELS[0] - halfDegLat],
        [SYNFUELS[1] + halfDegLng, SYNFUELS[0] + halfDegLat],
        [SYNFUELS[1] - halfDegLng, SYNFUELS[0] + halfDegLat],
        [SYNFUELS[1] - halfDegLng, SYNFUELS[0] - halfDegLat],
    ];

    const mercatorRing = ringLngLat.map(([lng, lat]) =>
        lngLatToMercator01(lng, lat),
    );
    const mesh = triangulatePolygonWithHoles([mercatorRing]);
    const triangulatedTriangleCount = Math.floor(mesh.indices.length / 3);

    geoJson.syncLayers([
        {
            layerId: 'small-25m-hatch-regression',
            filePath: 'Secunda/small_25m_hatch.geojson',
            visible: true,
            zOrder: 1,
            geojson: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        properties: {
                            name: '25m Pad Hatch Regression Probe',
                            stroke: '#dc2626',
                            'stroke-width': 1.5,
                            fill: '#dc2626',
                            'fill-opacity': 0.1,
                            'fill-pattern': 'diagonal-ne',
                            'fill-pattern-color': '#dc2626',
                            'fill-pattern-opacity': 0.7,
                            'fill-pattern-spacing': 8,
                        },
                        geometry: {
                            type: 'Polygon',
                            coordinates: [ringLngLat],
                        },
                    },
                ],
            },
        },
    ]);

    await waitForIdle(engine, 6000);
    await nextFrames(2);

    const hatchLayer = geoJson.getProceduralHatchLayer();
    const gl = getGlContextFromEngine(engine);

    return {
        sideLengthMeters,
        triangulatedTriangleCount,
        hatchPolygonCount: hatchLayer.getPolygonCount(),
        hatchBatchCount: hatchLayer.getBatchCount(),
        glErrorCode: gl ? gl.getError() : -1,
    };
}

async function runContextLossRecoverySubCheck(
    baseUrl: string,
): Promise<Stage2ContextLossCheck> {
    const host = createHostEl('mv-bench-ctx-loss', 640, 480, 0, 0);
    const pool = new WebGLContextPool({ maxActiveContexts: 2 });
    const satBundle = buildPersistentBasemapBundle(
        {
            name: 'Context Loss Sat',
            urlLight: `${baseUrl}/tile/satellite/{z}/{x}/{y}.png`,
            maxZoom: 19,
            currentMode: 'light',
            type: 'raster',
            styleCategory: 'satellite',
        },
        false,
    );
    const errors: string[] = [];
    const tempEngine = new MapEngine({
        container: host,
        id: 'bench-ctx-loss-engine',
        center: SYNFUELS,
        zoom: 13,
        initialBasemap: satBundle,
        skipAnimations: true,
        pool,
        onError: (err) => errors.push(err?.message || String(err)),
    });
    let tempGeoJson: GeoJsonGpuLayer | null = null;

    try {
        await waitForMapEvent(tempEngine, 'style.load', 6000);
        tempGeoJson = new GeoJsonGpuLayer(tempEngine);
        tempGeoJson.syncLayers([
            {
                layerId: 'ctx-loss-hatch-probe',
                filePath: 'Probe/ctx_loss_hatch.geojson',
                visible: true,
                zOrder: 1,
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: {
                                name: 'Context Loss Hatch',
                                'fill-pattern': 'crosshatch',
                                'fill-pattern-color': '#2563eb',
                                'fill-pattern-opacity': 0.7,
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
        await waitForIdle(tempEngine, 6000);
        await nextFrames(2);

        const canvas = tempEngine.getRawMap()?.getCanvas() ?? null;
        const glBefore = getGlContextFromEngine(tempEngine);
        if (!canvas || !glBefore) {
            return {
                method: 'synthetic-event',
                lostEventObserved: false,
                restoredEventObserved: false,
                engineActiveAfterRestore: tempEngine.isWebGLActive(),
                hatchSupportedAfterRestore: false,
                hatchBatchCountAfterRestore: 0,
                contextLostAfterRestore: true,
                glErrorCodeAfterRestore: -1,
                errors: [...errors, 'Missing canvas or WebGL context'],
            };
        }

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
            await nextFrames(2);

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
            await nextFrames(3);
            await waitForIdle(tempEngine, 5000);
            await nextFrames(2);
        } finally {
            canvas.removeEventListener(
                'webglcontextlost',
                preventDefaultOnLoss,
            );
        }

        const hatchLayer = tempGeoJson.getProceduralHatchLayer();
        const glAfter = getGlContextFromEngine(tempEngine);

        return {
            method,
            lostEventObserved,
            restoredEventObserved,
            engineActiveAfterRestore: tempEngine.isWebGLActive(),
            hatchSupportedAfterRestore: hatchLayer.isSupported(),
            hatchBatchCountAfterRestore: hatchLayer.getBatchCount(),
            contextLostAfterRestore: glAfter ? glAfter.isContextLost() : true,
            glErrorCodeAfterRestore: glAfter ? glAfter.getError() : -1,
            errors,
        };
    } finally {
        try {
            tempGeoJson?.dispose();
        } catch {
            // ignore
        }
        try {
            tempEngine.destroy();
        } catch {
            // ignore
        }
        try {
            pool.disposeAll();
        } catch {
            // ignore
        }
        host.remove();
        await nextFrames(2);
    }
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
    synthesizedClusterSpriteIds: Set<string>;
    onContextLost?: () => void;
    canvasEl?: HTMLCanvasElement | null;
}

let live: LiveHarness | null = null;

function disposeLiveHarness(): void {
    if (!live) return;
    if (live.canvasEl && live.onContextLost) {
        live.canvasEl.removeEventListener(
            'webglcontextlost',
            live.onContextLost,
        );
    }
    try {
        live.draw.dispose();
    } catch {
        // ignore
    }
    try {
        live.interaction.dispose();
    } catch {
        // ignore
    }
    try {
        live.markers.dispose();
    } catch {
        // ignore
    }
    try {
        live.geoJson.dispose();
    } catch {
        // ignore
    }
    try {
        live.engine.destroy();
    } catch {
        // ignore
    }
    try {
        live.pool.disposeAll();
    } catch {
        // ignore
    }
    try {
        unregisterOfflineTileSource(live.offlineSourceKey);
    } catch {
        // ignore
    }
    try {
        releaseOfflineProtocol();
    } catch {
        // ignore
    }
    live.host.remove();
    live = null;
}

function percentile(sorted: number[], p: number): number {
    if (sorted.length === 0) return 0;
    const idx = Math.min(
        sorted.length - 1,
        Math.max(0, Math.ceil((p / 100) * sorted.length) - 1),
    );
    return Number(sorted[idx].toFixed(2));
}

// ---------------------------------------------------------------------------
// Exported Browser Test Runner (window.__mvWebGlBench)
// ---------------------------------------------------------------------------

window.__mvWebGlBench = {
    getErrors(): RuntimeErrorsSummary {
        return {
            engineErrors: [...engineErrors],
            webglContextLostCount,
        };
    },

    // ── STAGE 1: Real WebGL2 Boot & Zero Map SVG Paths ──
    async runStage1(baseUrl: string): Promise<Stage1Result> {
        disposeLiveHarness();
        const host = createHostEl('mv-bench-main', 1280, 800);
        acquireOfflineProtocol();
        const { sourceKey: offlineSourceKey } = registerOfflineTileSource({
            urlTemplate: `${baseUrl}/tile/osm/{z}/{x}/{y}.png`,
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

        const synthesizedClusterSpriteIds = new Set<string>();
        const rawBoot = engine.getRawMap();
        if (rawBoot && typeof rawBoot.addImage === 'function') {
            const origAddImage = rawBoot.addImage.bind(rawBoot);
            rawBoot.addImage = (id, image, options) => {
                if (id.startsWith('mv-cluster:')) {
                    synthesizedClusterSpriteIds.add(id);
                }
                return origAddImage(id, image, options);
            };
        }

        const canvas = engine.getRawMap()?.getCanvas() ?? null;
        const onContextLost = (): void => {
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
                const prev = await markers.getClusterHoverPreview(
                    clusterId,
                    pointCount,
                );
                return {
                    count: prev.count,
                    items: prev.titles.map((t, i) => ({
                        title: t,
                        color: prev.colors[i],
                    })),
                };
            },
        });
        const draw = new MapDrawController(engine, {});
        engine.addControl(
            new MvZoomCompassControl({ skipAnimations: true }),
            'top-right',
        );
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
                                        [29.17, -26.5],
                                        [29.13, -26.5],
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
        const canvasContainer = host.querySelector(
            '.maplibregl-canvas-container',
        );
        const mapOverlaySvgPaths = canvasContainer
            ? canvasContainer.querySelectorAll('svg path').length
            : -1;
        const hudControlsMounted =
            host.querySelectorAll('.maplibregl-ctrl').length;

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
            synthesizedClusterSpriteIds,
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
    async runStage2(baseUrl: string): Promise<Stage2Result> {
        if (!live) throw new Error('Stage 1 must run before Stage 2');
        const { engine, geoJson, sixLayers } = live;

        // Regression sub-check 1: small 25 m hatched polygon renders non-zero triangles in WebGL2
        const small25mHatchCheck = await runSmall25mHatchSubCheck(
            engine,
            geoJson,
        );

        const tMount = performance.now();
        geoJson.syncLayers(sixLayers.layers);
        await waitForIdle(engine, 8000);
        await nextFrames(3);
        const mountMs = Number((performance.now() - tMount).toFixed(1));

        const initialFeatureCount = geoJson.getFeatureCount();
        const hatchPolygonCount = geoJson
            .getProceduralHatchLayer()
            .getPolygonCount();
        const hatchBatchCount = geoJson
            .getProceduralHatchLayer()
            .getBatchCount();

        // Check a few known keys in O(1) featureLookup
        const sampleKey = 'secunda-cadastre::0::0';
        const sampleRecordPresent = Boolean(geoJson.getFeatureByKey(sampleKey));

        // Fuzz 20 rapid layer visibility toggles + z-order reorderings
        const rng = mulberry32(0x222222);
        const layerIds = sixLayers.layers.map((l) => l.layerId);
        const visState = new Map<string, boolean>(
            layerIds.map((id) => [id, true]),
        );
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
            const probeKey = `${targetId}::0::0`;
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

        // Regression sub-check 2: ProceduralHatchLayer & MapEngine survive simulated webglcontextlost/restored
        const contextLossRecoveryCheck =
            await runContextLossRecoverySubCheck(baseUrl);

        return {
            ...sixLayers.stats,
            mountMs,
            fuzz20Ms,
            initialFeatureCount,
            restoredFeatureCount,
            featureCountExactMatch:
                initialFeatureCount === restoredFeatureCount &&
                initialFeatureCount > 500,
            sampleRecordPresent,
            lookupIntegrityFailures,
            hatchPolygonCount,
            hatchBatchCount,
            glErrorCode,
            small25mHatchCheck,
            contextLossRecoveryCheck,
        };
    },

    // ── STAGE 3: Live Satellite / OSM Offline / Vector / Hybrid / Dark-Mode Basemap Fuzz ──
    async runStage3(baseUrl: string): Promise<Stage3Result> {
        if (!live) throw new Error('Stage 1 & 2 must run before Stage 3');
        const { engine, markers, offlineSourceKey } = live;

        // Mount 2,500 markers + 500 link edges alongside the 6 GeoJSON layers
        const dataset2500 = buildMultiIconMarkersAndLinks(2500, 500);
        markers.syncMarkers(dataset2500.markers);
        markers.setLinks(dataset2500.links);
        await waitForIdle(engine, 6000);

        const bundles = makeBasemapBundles(baseUrl, offlineSourceKey);
        const raw = engine.getRawMap() as RawMapWithInternals | null;
        if (!raw) throw new Error('Stage 3: MapEngine raw map unavailable');

        // Spy on glMap.setStyle to prove 0 setStyle() wipes on persistent swaps!
        let persistentSwapSetStyleCalls = 0;
        let fullStyleSetStyleCalls = 0;
        let currentSwitchMode: 'persistent-swap' | 'full-style' =
            'persistent-swap';
        const origSetStyle = raw.setStyle.bind(raw);
        raw.setStyle = (style: StyleSpecification | string): unknown => {
            if (currentSwitchMode === 'persistent-swap') {
                persistentSwapSetStyleCalls++;
            } else {
                fullStyleSetStyleCalls++;
            }
            return origSetStyle(style);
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

        const persistentChoices: ReadonlyArray<{
            name: string;
            bundle: BasemapLayerBundle;
            dark: boolean;
        }> = [
            {
                name: 'satellite-light',
                bundle: bundles.satelliteLight,
                dark: false,
            },
            {
                name: 'satellite-dark',
                bundle: bundles.satelliteDark,
                dark: true,
            },
            {
                name: 'osm-offline-light',
                bundle: bundles.osmOfflineLight,
                dark: false,
            },
            {
                name: 'osm-offline-dark',
                bundle: bundles.osmOfflineDark,
                dark: true,
            },
            { name: 'hybrid-light', bundle: bundles.hybridLight, dark: false },
            { name: 'hybrid-dark', bundle: bundles.hybridDark, dark: true },
        ];

        let droppedSources = 0;
        let droppedLayers = 0;
        let droppedSprites = 0;
        let hybridOpacityChecksPassed = 0;
        const rng = mulberry32(0x333333);

        const verifyOverlaysAndSprites = (): void => {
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
            const pick =
                persistentChoices[Math.floor(rng() * persistentChoices.length)];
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
                    let actual: unknown = raw.getPaintProperty?.(
                        hybridLayerId,
                        'line-opacity',
                    );
                    if (actual === undefined) {
                        const styleLayer = raw
                            .getStyle?.()
                            ?.layers?.find((l) => l.id === hybridLayerId);
                        if (
                            styleLayer &&
                            'paint' in styleLayer &&
                            styleLayer.paint
                        ) {
                            actual = (
                                styleLayer.paint as Record<string, unknown>
                            )['line-opacity'];
                        }
                    }
                    if (
                        typeof actual === 'number' &&
                        Math.abs(actual - 0.9) < 0.05
                    ) {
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
            const styleLoadPromise = waitForNextMapEvent(
                engine,
                'style.load',
                6000,
            );
            engine.setBasemap(
                toVector ? bundles.vectorFullStyle : bundles.satelliteLight,
            );
            await styleLoadPromise;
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
    async runStage4(): Promise<Stage4Result> {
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
            icon: {
                shape: 'star',
                markerColor: 'purple',
                icon: 'flame',
                prefix: 'lucide',
            },
        });
        const countAfterAdd = markers.getMarkerCount();
        markers.upsertMarker({
            id: 'live-upsert-probe',
            location: new GeoLatLng(SYNFUELS[0] + 0.002, SYNFUELS[1] + 0.002),
            title: 'Live Upsert Probe Updated',
            icon: {
                shape: 'penta',
                markerColor: 'cyan',
                icon: 'camera',
                prefix: 'lucide',
            },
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
        const hoverDimMaxMs = Number(
            hoverTimes[hoverTimes.length - 1].toFixed(3),
        );
        const hoverDimMedianMs = percentile(hoverTimes, 50);

        // Zoom cleanly onto the 250-pin co-located Synfuels stack so Supercluster exposes its cluster feature
        engine.jumpTo({ center: dataset5000.stack250Coord, zoom: 18 });
        await waitForIdle(engine, 6000);
        await nextFrames(3);

        const raw = engine.getRawMap() as RawMapWithInternals | null;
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
        if (clusterFeatures.length > 0 && raw) {
            if (typeof raw.listImages === 'function') {
                donutClusterSpritePresent = raw
                    .listImages()
                    .some((k) => k.startsWith('mv-cluster:'));
            }
            if (!donutClusterSpritePresent) {
                for (const id of live.synthesizedClusterSpriteIds) {
                    if (raw.hasImage(id)) {
                        donutClusterSpritePresent = true;
                        break;
                    }
                }
            }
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
                window.__mvXssTriggered = undefined;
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
                open250PinPickerMs = Number(
                    (performance.now() - tPicker0).toFixed(2),
                );
                renderedPickerDomItems = pickerHost.querySelectorAll(
                    '.mv-cluster-picker-item',
                ).length;
                injectedDangerEls = pickerHost.querySelectorAll(
                    'script, img[onerror]',
                ).length;
                xssTriggered = Boolean(window.__mvXssTriggered);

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
            lruBounded:
                atlasSizeAfter5000 <= MAX_SPRITES &&
                atlasCapacity === MAX_SPRITES,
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
    async runStage5(): Promise<Stage5Result> {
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
                const zoom =
                    t <= 0.5 ? 10 + (t / 0.5) * 9 : 19 - ((t - 0.5) / 0.5) * 7;
                // Bearing curve: 0 -> 180 -> 0
                const bearing =
                    t <= 0.5 ? (t / 0.5) * 180 : 180 - ((t - 0.5) / 0.5) * 180;
                // Pitch curve: 0 -> 45 -> 0
                const pitch =
                    t <= 0.5 ? (t / 0.5) * 45 : 45 - ((t - 0.5) / 0.5) * 45;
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
            (
                frameDeltas.reduce((acc, v) => acc + v, 0) /
                Math.max(1, frameDeltas.length)
            ).toFixed(2),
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
    async runStage6(baseUrl: string): Promise<Stage6Result> {
        const satSource: BasemapTileSource = {
            name: 'Pool Sat',
            urlLight: `${baseUrl}/tile/satellite/{z}/{x}/{y}.png`,
            maxZoom: 19,
            currentMode: 'light',
            type: 'raster',
            styleCategory: 'satellite',
        };
        const satBundle = buildPersistentBasemapBundle(satSource, false);

        const runPoolCapScenario = async (
            label: string,
            maxContexts: number,
        ): Promise<PoolCapScenarioResult> => {
            const pool = new WebGLContextPool({
                maxActiveContexts: maxContexts,
            });
            const wrapper = document.createElement('div');
            wrapper.id = `mv-pool-test-${label}`;
            wrapper.style.cssText =
                'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:auto;';
            document.body.appendChild(wrapper);

            const engines: MapEngine[] = [];
            const geoLayers: GeoJsonGpuLayer[] = [];
            let peakActivePoolCount = 0;
            let peakLiveCanvasCount = 0;

            try {
                for (let i = 0; i < 12; i++) {
                    const card = document.createElement('div');
                    card.style.cssText =
                        'width:300px;height:200px;position:relative;display:inline-block;';
                    wrapper.appendChild(card);

                    const center: [number, number] = [
                        SYNFUELS[0] + i * 0.005,
                        SYNFUELS[1] + i * 0.005,
                    ];
                    const zoom = 11 + (i % 4);
                    const bearing = (i * 15) % 90;
                    const pitch = (i % 3) * 10;

                    const eng = new MapEngine({
                        container: card,
                        id: `${label}-embed-${i}`,
                        center,
                        zoom,
                        bearing,
                        pitch,
                        initialBasemap: satBundle,
                        isEmbedded: true,
                        skipAnimations: true,
                        pool,
                        onError: (err) =>
                            recordEngineError(`Stage6-${label}`, err),
                    });

                    // Mount GeoJSON overlay on each embed
                    const gj = new GeoJsonGpuLayer(eng);
                    gj.syncLayers([
                        {
                            layerId: `embed-poly-${i}`,
                            filePath: `Embed/p-${i}.geojson`,
                            visible: true,
                            geojson: {
                                type: 'FeatureCollection',
                                features: [
                                    {
                                        type: 'Feature',
                                        properties: {
                                            name: `Embed Poly ${i}`,
                                            fill: '#dc2626',
                                            'fill-opacity': 0.3,
                                        },
                                        geometry: {
                                            type: 'Polygon',
                                            coordinates: [
                                                [
                                                    [
                                                        center[1] - 0.01,
                                                        center[0] - 0.01,
                                                    ],
                                                    [
                                                        center[1] + 0.01,
                                                        center[0] - 0.01,
                                                    ],
                                                    [
                                                        center[1] + 0.01,
                                                        center[0] + 0.01,
                                                    ],
                                                    [
                                                        center[1] - 0.01,
                                                        center[0] + 0.01,
                                                    ],
                                                    [
                                                        center[1] - 0.01,
                                                        center[0] - 0.01,
                                                    ],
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
                    const canvasesNow =
                        wrapper.querySelectorAll('canvas').length;
                    if (activeNow > peakActivePoolCount) {
                        peakActivePoolCount = activeNow;
                    }
                    if (canvasesNow > peakLiveCanvasCount) {
                        peakLiveCanvasCount = canvasesNow;
                    }
                }

                // Count evicted embeds and verify valid PNG snapshots on evicted ones
                const evictedEngines = engines.filter(
                    (e) => !e.isWebGLActive(),
                );
                let validPngSnapshots = 0;
                for (const ev of evictedEngines) {
                    const container = ev.getContainerElement();
                    const img = container?.querySelector<HTMLImageElement>(
                        'img.mv-map-engine-snapshot',
                    );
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
                if (activeAfterRehydrate > peakActivePoolCount) {
                    peakActivePoolCount = activeAfterRehydrate;
                }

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

                const rawFirst = firstEvicted.getRawMap();
                const overlayRestored = Boolean(
                    rawFirst?.getSource(GEOJSON_GPU_SOURCE_IDS.POLYS) &&
                    rawFirst?.getLayer(GEOJSON_GPU_LAYER_IDS.POLYS_FILL),
                );
                const snapImg = firstEvicted
                    .getContainerElement()
                    ?.querySelector<HTMLImageElement>(
                        'img.mv-map-engine-snapshot',
                    );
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
                    try {
                        gj.dispose();
                    } catch {
                        // ignore
                    }
                }
                for (const eng of engines) {
                    try {
                        eng.destroy();
                    } catch {
                        // ignore
                    }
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
    initStage7Baseline(): Stage7Baseline {
        return {
            baselineDomNodes: document.querySelectorAll('*').length,
            baselineIntervals: activeIntervals.size,
            baselineDocListeners: activeDocListeners,
            baselineCanvases: document.querySelectorAll('canvas').length,
            heapMB: readHeapMB(),
        };
    },

    async runStage7Cycle(
        cycleIndex: number,
        baseUrl: string,
        baseline: Pick<
            Stage7Baseline,
            'baselineDomNodes' | 'baselineIntervals' | 'baselineDocListeners'
        >,
    ): Promise<Stage7CycleResult> {
        const host = createHostEl('mv-leak-cycle', 1024, 640);
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });
        const satBundle = buildPersistentBasemapBundle(
            {
                name: 'Leak Sat',
                urlLight: `${baseUrl}/tile/satellite/{z}/{x}/{y}.png`,
                maxZoom: 19,
                currentMode: 'light',
                type: 'raster',
                styleCategory: 'satellite',
            },
            false,
        );

        const engine = new MapEngine({
            container: host,
            id: `leak-cycle-${cycleIndex}`,
            center: SYNFUELS,
            zoom: 12,
            initialBasemap: satBundle,
            skipAnimations: true,
            pool,
            onError: (err) => recordEngineError(`Stage7-c${cycleIndex}`, err),
        });
        await waitForMapEvent(engine, 'style.load', 6000);

        const geoJson = new GeoJsonGpuLayer(engine);
        const markers = new MarkerClusterGpuLayer(engine, {
            clusterEnabled: true,
        });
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
        interaction.showClusterHoverTooltip(EMBALENHLE, {
            count: 7,
            items: [{ title: 'A', color: '#dc2626' }],
        });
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
            domNodeDelta:
                document.querySelectorAll('*').length -
                baseline.baselineDomNodes,
            activeIntervalsDelta:
                activeIntervals.size - baseline.baselineIntervals,
            docListenerDelta:
                activeDocListeners - baseline.baselineDocListeners,
            orphanCanvases: document.querySelectorAll('canvas').length,
            orphanTooltips: document.querySelectorAll(
                '.mv-cluster-hover-tooltip, .mv-cluster-picker-overlay',
            ).length,
            activePoolContexts: pool.getActiveCount(),
            heapMB: readHeapMB(),
        };
    },
};
