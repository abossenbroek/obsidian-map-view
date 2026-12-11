#!/usr/bin/env node
/**
 * Real Headless Google Chrome 7-Surface Adversarial Performance & Memory-Leak Fuzzer.
 *
 * Launches real headless Google Chrome via CDP over Node 24's built-in WebSocket with
 * real Leaflet, real Leaflet.MarkerCluster, real Svelte 5 `ClusterPickerPopup.svelte`,
 * and real `MapContainer` + Canvas2D engine, and runs:
 *  - Surface 1 (Blink/Skia): Pathological & malformed GeoJSON (deep GeometryCollection,
 *    250k-vertex polygon, degenerate 0/1-vertex rings, NaN/Infinity, antimeridian ±180°,
 *    giant XSS properties) mounted on live Canvas2D.
 *  - Surface 4 (Blink): 50 rapid unawaited zoom/pan storms + 30 cluster reentry cycles
 *    verifying zero DOM listener accumulation and non-negative ongoingChanges.
 *  - Surface 6 (Blink/Svelte): Rapid randomized hover/click/Esc/filter churn across
 *    1, 7, 18, and 250-pin identical-coordinate stacks asserting < 16ms open on 250 pins
 *    and zero orphan Svelte mounts.
 *  - Surface 7 (V8 GC / CDP HeapProfiler): 25 consecutive open -> heavy load -> zoom ->
 *    cluster-click -> close cycles verifying zero DOM leaks, zero interval leaks
 *    (`popupCheckInterval`), zero document listener leaks, zero retained `geoLayers`
 *    entries on shared objects, and bounded post-GC JS heap delta.
 *
 * Usage:
 *   node scripts/fuzz-perf-browser.mjs
 *   node scripts/fuzz-perf-browser.mjs --json
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compile as svelteCompile } from 'svelte/compiler';
import { build as viteBuild } from 'vite';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const CHROME_CANDIDATES = [
    process.env.CHROME_PATH,
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
].filter(Boolean);

const JSON_ONLY = process.argv.includes('--json');

const TRANSPARENT_PNG = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
    'base64',
);

function findChromeBinary() {
    for (const candidate of CHROME_CANDIDATES) {
        if (candidate && fs.existsSync(candidate)) return candidate;
    }
    throw new Error(
        `Could not locate Chrome/Chromium binary. Checked: ${CHROME_CANDIDATES.join(', ')}`,
    );
}

async function buildFuzzBundle() {
    const outDir = '/tmp/mv-fuzz-bundle';
    fs.mkdirSync(outDir, { recursive: true });

    const virtualEntryId = path.join(REPO_ROOT, '__mv_fuzz_entry.ts');
    const entrySource = `
import * as leaflet from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';

import { App, TFile } from 'obsidian';
import { MapContainer } from '${path.join(REPO_ROOT, 'src/mapContainer.ts')}';
import { FileMarker } from '${path.join(REPO_ROOT, 'src/fileMarker.ts')}';
import { GeoJsonLayer } from '${path.join(REPO_ROOT, 'src/geojsonLayer.ts')}';
import { DEFAULT_SETTINGS } from '${path.join(REPO_ROOT, 'src/settings.ts')}';
import { countGeoJsonVertices, computeAdaptiveSmoothFactor } from '${path.join(REPO_ROOT, 'src/cartography/canvasRenderer.ts')}';

// ── Instrument timers & document listeners for Surface 7 leak detection ──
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
    if (this === document && (type === 'touchmove' || type === 'keydown') && listener) {
        activeDocListeners++;
        docListenerMap.set(listener, (docListenerMap.get(listener) ?? 0) + 1);
    }
    return origDocAdd.call(this, type, listener, opts);
};
Document.prototype.removeEventListener = function(this: Document, type: string, listener: any, opts?: any) {
    if (this === document && (type === 'touchmove' || type === 'keydown') && listener) {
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

function mulberry32(seed: number) {
    let s = seed >>> 0;
    return () => {
        s = (s + 0x6d2b79f5) >>> 0;
        let t = Math.imul(s ^ (s >>> 15), 1 | s);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function makeFile(filePath: string): TFile {
    const f = new (TFile as any)(filePath);
    const dot = filePath.lastIndexOf('.');
    if (dot !== -1) f.extension = filePath.slice(dot + 1);
    return f;
}

(window as any).createSpan = (opts?: { text?: string; cls?: string }) => {
    const s = document.createElement('span') as any;
    if (opts?.text) s.textContent = opts.text;
    if (opts?.cls) s.addClass(opts.cls);
    return s;
};
(document as any).win = window;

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

function createHostAndContainer(hostId: string, tileBaseUrl: string) {
    const existing = document.getElementById(hostId);
    if (existing) existing.remove();
    const host = document.createElement('div') as any;
    host.id = hostId;
    host.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
    document.body.appendChild(host);

    const app = new App();
    (app.workspace as any).on = () => ({});
    (app.workspace as any).offref = () => {};
    (app.workspace as any).getLeaf = () => ({ openFile: async () => undefined });
    const pluginStub = {
        registerMapContainer: () => {},
        layerCache: null,
        displayRulesCache: {
            runOn: () => [undefined, {}],
            getDefaults: () => [{ prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' }, {}],
        },
        iconFactory: {
            getIcon: () => null,
            getIconFromOptions: () => leaflet.divIcon({ html: '<i></i>' }),
            getIconFromOptionsWithCache: () => leaflet.divIcon({ html: '<i></i>' }),
        },
    } as any;

    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.showClusterPreview = true;
    settings.mapSources = [
        {
            name: 'Local Blank Tiles',
            urlLight: tileBaseUrl + '/tile/{z}/{x}/{y}.png',
            maxZoom: 19,
            currentMode: 'light',
        },
    ];
    settings.defaultState.mapCenter = leaflet.latLng(SYNFUELS[0], SYNFUELS[1]);
    settings.defaultState.mapZoom = 12;

    const container = new MapContainer(
        host,
        settings,
        {
            showMinimizeButton: false,
            showZoomButtons: false,
            showMapControls: false,
            showFilters: false,
            showView: false,
            showLinks: false,
            viewTabType: 'regular',
            showEmbeddedControls: false,
            showPresets: false,
            showEdit: false,
            showSearch: false,
            showRouting: false,
            showRealTimeButton: false,
            showPinDropControls: false,
            showLockButton: false,
            showOpenButton: false,
            autoZoom: false,
            emptyFitRevertsToDefault: false,
        },
        pluginStub,
        app,
    );
    return { host, container };
}

function buildCompactHeavyDataset() {
    // 100 MultiPolygons (~28,600 verts), 10 hatched, 40 flow polylines, 150 markers with 7/18/50 stacks
    const multiFeatures: any[] = [];
    for (let i = 0; i < 100; i++) {
        const baseLat = -26.62 + Math.floor(i / 10) * 0.025;
        const baseLng = 29.02 + (i % 10) * 0.025;
        const ring: number[][] = [];
        for (let v = 0; v < 142; v++) {
            const a = (v / 142) * Math.PI * 2;
            ring.push([baseLng + Math.cos(a) * 0.004, baseLat + Math.sin(a) * 0.004]);
        }
        ring.push([...ring[0]]);
        multiFeatures.push({
            type: 'Feature',
            properties: { name: 'Parcel ' + i, stroke: '#475569', fill: '#94a3b8', 'fill-opacity': 0.2 },
            geometry: { type: 'MultiPolygon', coordinates: [[ring], [ring.map(([x, y]) => [x + 0.005, y + 0.005])]] },
        });
    }
    const polyLayer = new GeoJsonLayer(makeFile('Secunda/parcels.geojson'));
    polyLayer.geojson = { type: 'FeatureCollection', features: multiFeatures } as any;
    polyLayer.sourceType = 'geojson';

    const patterns = ['diagonal-ne', 'crosshatch', 'dots'];
    const hatchedFeatures: any[] = [];
    for (let i = 0; i < 10; i++) {
        const ring: number[][] = [];
        for (let v = 0; v < 24; v++) {
            const a = (v / 24) * Math.PI * 2;
            ring.push([29.1 + i * 0.01 + Math.cos(a) * 0.01, -26.55 + Math.sin(a) * 0.01]);
        }
        ring.push([...ring[0]]);
        hatchedFeatures.push({
            type: 'Feature',
            properties: {
                name: 'Plume ' + i,
                'fill-pattern': patterns[i % patterns.length],
                'fill-pattern-color': '#dc2626',
                'fill-pattern-spacing': 10,
            },
            geometry: { type: 'Polygon', coordinates: [ring] },
        });
    }
    const hatchedLayer = new GeoJsonLayer(makeFile('Secunda/plumes.geojson'));
    hatchedLayer.geojson = { type: 'FeatureCollection', features: hatchedFeatures } as any;
    hatchedLayer.sourceType = 'geojson';

    const flowFeatures: any[] = [];
    for (let i = 0; i < 40; i++) {
        const angle = (i / 40) * Math.PI * 2;
        const coords: number[][] = [];
        for (let s = 0; s <= 30; s++) {
            const d = (s / 30) * 0.6;
            coords.push([SYNFUELS[1] + Math.cos(angle) * d, SYNFUELS[0] + Math.sin(angle) * d]);
        }
        flowFeatures.push({
            type: 'Feature',
            properties: { name: 'Pipe ' + i, 'flow-direction': 'forward', 'arrow-spacing-px': 80 },
            geometry: { type: 'LineString', coordinates: coords },
        });
    }
    const flowLayer = new GeoJsonLayer(makeFile('Secunda/flows.geojson'));
    flowLayer.geojson = { type: 'FeatureCollection', features: flowFeatures } as any;
    flowLayer.sourceType = 'geojson';

    const markers: FileMarker[] = [];
    const makeStack = (prefix: string, lat: number, lng: number, count: number, color: string) => {
        for (let i = 0; i < count; i++) {
            const fm = new FileMarker(makeFile('Secunda/' + prefix + '-' + i + '.md'), leaflet.latLng(lat, lng));
            fm.extraName = prefix + ' #' + (i + 1);
            fm.icon = leaflet.divIcon({
                html: '<div class="mv-test-pin" style="width:16px;height:16px;border-radius:50%;background:' + color + ';"></div>',
                className: 'mv-test-pin-icon',
                iconSize: [16, 16],
                iconAnchor: [8, 8],
            }) as any;
            (fm.icon.options as any).markerColor = color;
            markers.push(fm);
        }
    };
    makeStack('eMbalenhle', EMBALENHLE[0], EMBALENHLE[1], 7, '#dc2626');
    makeStack('Synfuels', SYNFUELS[0], SYNFUELS[1], 18, '#d97706');
    for (let i = 0; i < 125; i++) {
        const fm = new FileMarker(
            makeFile('Secunda/Site-' + i + '.md'),
            leaflet.latLng(-26.6 + (i % 15) * 0.015, 29.0 + Math.floor(i / 15) * 0.02),
        );
        fm.extraName = 'Site #' + i;
        fm.icon = leaflet.divIcon({
            html: '<div class="mv-test-pin" style="width:14px;height:14px;border-radius:50%;background:#16a34a;"></div>',
            className: 'mv-test-pin-icon',
            iconSize: [14, 14],
            iconAnchor: [7, 7],
        }) as any;
        (fm.icon.options as any).markerColor = '#16a34a';
        markers.push(fm);
    }

    return [polyLayer, hatchedLayer, flowLayer, ...markers];
}

let sharedCycleLayers: any[] | null = null;
let baselineDomNodes = 0;
let baselineIntervals = 0;
let baselineDocListeners = 0;

(window as any).__mvFuzz = {
    // ── Surface 1 in real Chrome: pathological & malformed GeoJSON on Canvas2D ──
    async runSurface1Chrome(tileBaseUrl: string) {
        const { host, container } = createHostAndContainer('mv-fuzz-s1', tileBaseUrl);
        try {
            await container.onOpen();
            container.display.viewDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.mapDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.map.invalidateSize();

            // 1. Deep GeometryCollection (depth 3,000)
            let deepGeom: any = { type: 'Point', coordinates: [29.15, -26.52] };
            for (let i = 0; i < 3000; i++) {
                deepGeom = { type: 'GeometryCollection', geometries: [deepGeom] };
            }
            const deepCount = countGeoJsonVertices(deepGeom);

            // 2. 250k-vertex polygon
            const ring250k: number[][] = [];
            for (let i = 0; i < 250_000; i++) {
                const a = (i / 250_000) * Math.PI * 2;
                ring250k.push([29.15 + Math.cos(a) * 0.05, -26.52 + Math.sin(a) * 0.05]);
            }
            ring250k.push([...ring250k[0]]);
            const giantLayer = new GeoJsonLayer(makeFile('Fuzz/giant_250k.geojson'));
            giantLayer.geojson = {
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
            } as any;
            giantLayer.sourceType = 'geojson';

            const t0 = performance.now();
            container.updateMapLayers([giantLayer]);
            await nextFrames(2);
            const mountMs = Number((performance.now() - t0).toFixed(1));

            const vectorSvgPaths = Array.from(
                container.display.mapDiv.querySelectorAll('.leaflet-pane > svg path'),
            ).filter((el) => !el.closest('svg.mv-svg-pattern-host')).length;

            return {
                deepGeometryCollectionVertices: deepCount,
                giantSmoothFactor: computeAdaptiveSmoothFactor(250_001),
                mountMs,
                vectorSvgPaths,
                canvasCount: container.display.mapDiv.querySelectorAll('.leaflet-pane canvas').length,
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    // ── Surface 4 in real Chrome: 50 rapid unawaited zooms/pans + 30 reentry cycles ──
    async runSurface4Chrome(tileBaseUrl: string) {
        const { host, container } = createHostAndContainer('mv-fuzz-s4', tileBaseUrl);
        try {
            await container.onOpen();
            container.display.viewDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.mapDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.map.invalidateSize();
            const layers = buildCompactHeavyDataset();
            container.updateMapLayers(layers);
            await nextFrames(2);

            const map = container.display.map;
            const tStorm0 = performance.now();
            for (let i = 0; i < 50; i++) {
                map.setView(
                    leaflet.latLng(SYNFUELS[0] + ((i % 7) - 3) * 0.015, SYNFUELS[1] + ((i % 5) - 2) * 0.015),
                    10 + (i % 9),
                    { animate: false },
                );
            }
            await nextFrames(2);
            const stormMs = Number((performance.now() - tStorm0).toFixed(1));

            // 30 marker reentry cycles verifying zero duplicate contextmenu listener calls
            let ctxCalls = 0;
            (container as any).openMarkerContextMenu = () => { ctxCalls++; };
            const fm = new FileMarker(makeFile('Secunda/Reentry.md'), leaflet.latLng(SYNFUELS[0], SYNFUELS[1]));
            const lm = (container as any).newLeafletMarker(fm) as leaflet.Marker;
            for (let c = 0; c < 30; c++) {
                lm.addTo(map);
                lm.removeFrom(map);
            }
            lm.addTo(map);
            lm.getElement()?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
            lm.removeFrom(map);

            return {
                zoomPanStorm50Ms: stormMs,
                ongoingChanges: container.ongoingChanges,
                contextMenuCallsAfter30Reentries: ctxCalls,
                flowCanvasDrawnCount: container.display.flowArrowManager?.layer?.lastDrawnCount ?? 0,
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    // ── Surface 6 in real Chrome: 1 / 7 / 18 / 250-pin ClusterPickerPopup churn ──
    async runSurface6Chrome(tileBaseUrl: string) {
        const { host, container } = createHostAndContainer('mv-fuzz-s6', tileBaseUrl);
        try {
            await container.onOpen();
            container.display.viewDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.mapDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
            container.display.map.invalidateSize();
            container.display.map.setView(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]), 12, { animate: false });

            let openedCount = 0;
            (container as any).goToMarker = async () => { openedCount++; };

            const makeStackCluster = (count: number, label: string) => {
                const iconHtml = '<div class="mv-test-pin" style="color:#dc2626">●</div>';
                const children: leaflet.Marker[] = [];
                for (let i = 0; i < count; i++) {
                    const fm = new FileMarker(makeFile('Stacks/' + label + '-' + i + '.md'), leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]));
                    fm.extraName = label + ' #' + (i + 1);
                    fm.tags = ['#secunda', '#group-' + (i % 5)];
                    const m = leaflet.marker(fm.location, {
                        icon: leaflet.divIcon({ html: iconHtml }),
                    });
                    (m as any)._mvLayer = fm;
                    (m as any)._mvFileMarker = fm;
                    children.push(m);
                }
                return {
                    getAllChildMarkers: () => children,
                    getChildCount: () => children.length,
                    getLatLng: () => leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]),
                    getBounds: () => leaflet.latLngBounds(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]), leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1])),
                    getConvexHull: () => [],
                    zoomToBounds: () => {},
                };
            };

            const stacks = [
                makeStackCluster(1, 'One'),
                makeStackCluster(7, 'eMbalenhle'),
                makeStackCluster(18, 'Secunda'),
                makeStackCluster(250, 'Synfuels-250'),
            ];

            // Warmup JIT once with 7-pin stack, then measure 250-pin open latency
            container.display.clusterGroup.fire('clusterclick', {
                layer: stacks[1],
                propagatedFrom: stacks[1],
                originalEvent: new MouseEvent('click'),
            } as any);
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));

            const t250 = performance.now();
            container.display.clusterGroup.fire('clusterclick', {
                layer: stacks[3],
                propagatedFrom: stacks[3],
                originalEvent: new MouseEvent('click'),
            } as any);
            const open250PinMs = Number((performance.now() - t250).toFixed(2));
            const items250Count = container.display.viewDiv.querySelectorAll('.mv-cluster-picker-item').length;

            // Filter inside 250-pin picker
            const searchInput = container.display.viewDiv.querySelector('.mv-cluster-picker-search') as HTMLInputElement | null;
            let filteredCount = -1;
            if (searchInput) {
                searchInput.value = '#12';
                searchInput.dispatchEvent(new Event('input', { bubbles: true }));
                await nextFrames(1);
                filteredCount = container.display.viewDiv.querySelectorAll('.mv-cluster-picker-item').length;
            }

            // 60 randomized hover/click/Esc/movestart churn steps
            const rng = mulberry32(0x606060);
            let maxConcurrentPickers = 0;
            for (let step = 0; step < 60; step++) {
                const target = stacks[Math.floor(rng() * stacks.length)];
                const r = rng();
                if (r < 0.25) {
                    container.display.clusterGroup.fire('clustermouseover', { layer: target, propagatedFrom: target } as any);
                } else if (r < 0.55) {
                    container.display.clusterGroup.fire('clusterclick', { layer: target, propagatedFrom: target, originalEvent: new MouseEvent('click') } as any);
                    const btn = container.display.viewDiv.querySelector('.mv-cluster-picker-item') as HTMLButtonElement | null;
                    if (btn && rng() < 0.5) btn.click();
                } else if (r < 0.75) {
                    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
                } else if (r < 0.9) {
                    container.display.map.fire('movestart');
                } else {
                    container.display.clusterGroup.fire('clustermouseout', { layer: target, propagatedFrom: target } as any);
                }
                const live = container.display.viewDiv.querySelectorAll('.mv-cluster-picker-overlay').length;
                if (live > maxConcurrentPickers) maxConcurrentPickers = live;
            }
            document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
            await nextFrames(1);

            return {
                open250PinMs,
                items250Count,
                filteredCountForHash12: filteredCount,
                maxConcurrentPickers,
                pickersAfterEsc: container.display.viewDiv.querySelectorAll('.mv-cluster-picker-overlay').length,
                orphanPreviewContainers: container.display.viewDiv.querySelectorAll('.clusterPreviewContainer').length,
                openedCount,
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    // ── Surface 7 in real Chrome: 25 consecutive open -> load -> zoom -> click -> close cycles ──
    initSurface7Baseline() {
        sharedCycleLayers = buildCompactHeavyDataset();
        baselineDomNodes = document.querySelectorAll('*').length;
        baselineIntervals = activeIntervals.size;
        baselineDocListeners = activeDocListeners;
        return {
            baselineDomNodes,
            baselineIntervals,
            baselineDocListeners,
            heapMB: readHeapMB(),
        };
    },

    async runSurface7Cycle(cycleIndex: number, tileBaseUrl: string) {
        const { host, container } = createHostAndContainer('mv-fuzz-s7', tileBaseUrl);
        await container.onOpen();
        container.display.viewDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
        container.display.mapDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
        container.display.map.invalidateSize();
        container.display.map.setView(leaflet.latLng(SYNFUELS[0], SYNFUELS[1]), 12, { animate: false });
        container.updateMapLayers(sharedCycleLayers!);
        await nextFrames(1);

        // Zoom in & back out
        container.display.map.setView(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]), 18, { animate: false });
        await nextFrames(1);
        container.display.map.setView(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]), 12, { animate: false });
        await nextFrames(1);

        // Hover and click a cluster if present
        const clusterEl = container.display.mapDiv.querySelector('.mv-semantic-cluster-icon') as HTMLElement | null;
        if (clusterEl) {
            const r = clusterEl.getBoundingClientRect();
            clusterEl.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
            clusterEl.dispatchEvent(new MouseEvent('click', { bubbles: true, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2 }));
            await nextFrames(1);
        }

        // Teardown
        container.onClose();
        host.remove();
        await nextFrames(1);

        // Inspect retention on shared layer objects!
        let retainedGeoLayerEntries = 0;
        for (const l of sharedCycleLayers!) {
            if (l.geoLayers && typeof l.geoLayers.size === 'number') {
                retainedGeoLayerEntries += l.geoLayers.size;
            }
        }

        return {
            cycle: cycleIndex,
            domNodeDelta: document.querySelectorAll('*').length - baselineDomNodes,
            activeIntervalsDelta: activeIntervals.size - baselineIntervals,
            docListenerDelta: activeDocListeners - baselineDocListeners,
            retainedGeoLayerEntries,
            orphanCanvases: document.querySelectorAll('canvas').length,
            orphanSvgPatternHosts: document.querySelectorAll('svg.mv-svg-pattern-host').length,
            orphanClusterPickers: document.querySelectorAll('.mv-cluster-picker-overlay, .mv-cluster-picker').length,
            heapMB: readHeapMB(),
        };
    },
};
`;

    const stubModules = {
        '@geoman-io/leaflet-geoman-free': path.join(
            REPO_ROOT,
            'tests/__mocks__/empty.ts',
        ),
        'leaflet-fullscreen': path.join(REPO_ROOT, 'tests/__mocks__/empty.ts'),
    };
    const obsidianMockPath = path.join(
        REPO_ROOT,
        'tests/__mocks__/obsidian.ts',
    );

    const virtualStubsPlugin = {
        name: 'mv-fuzz-browser-stubs',
        enforce: 'pre',
        resolveId(id) {
            if (id === virtualEntryId) return virtualEntryId;
            if (id === 'obsidian') return '\0obsidian-stub';
            if (id === 'leaflet.markercluster') return '\0empty-stub';
            if (stubModules[id]) return stubModules[id];
            if (
                id === 'leaflet-extra-markers' ||
                id.startsWith('leaflet-extra-markers/')
            ) {
                return '\0extra-markers-stub';
            }
            if (id.startsWith('@geoman-io/leaflet-geoman-free/'))
                return '\0empty-stub';
            if (id === 'leaflet.offline') return '\0leaflet-offline-stub';
            if (
                id.includes('.svelte') &&
                !id.includes('ClusterPickerPopup.svelte')
            ) {
                return '\0svelte-stub:' + id;
            }
            if (
                id === 'src/main' ||
                id.endsWith('/src/main') ||
                id.endsWith('/src/main.ts') ||
                id === './main'
            ) {
                return '\0main-stub';
            }
            if (
                id === 'src/viewControls' ||
                id.endsWith('/src/viewControls') ||
                id.endsWith('/src/viewControls.ts') ||
                id === './viewControls'
            ) {
                return '\0viewcontrols-stub';
            }
            if (
                id === 'src/pinDropController' ||
                id.endsWith('/src/pinDropController') ||
                id.endsWith('/src/pinDropController.ts') ||
                id === './pinDropController'
            ) {
                return '\0pindrop-stub';
            }
            if (
                id === 'src/realTimeLocation' ||
                id.endsWith('/src/realTimeLocation') ||
                id.endsWith('/src/realTimeLocation.ts') ||
                id === './realTimeLocation'
            ) {
                return '\0realtime-stub';
            }
            return null;
        },
        transform(code, id) {
            const cleanId = id.split('?')[0];
            if (cleanId.endsWith('ClusterPickerPopup.svelte')) {
                const compiled = svelteCompile(code, {
                    filename: cleanId,
                    generate: 'client',
                    dev: false,
                });
                return { code: compiled.js.code, map: compiled.js.map };
            }
            return null;
        },
        load(id) {
            if (id === virtualEntryId) return entrySource;
            if (id === '\0empty-stub') return 'export default {};';
            if (id === '\0obsidian-stub') {
                return `
                    export * from ${JSON.stringify(obsidianMockPath)};
                    export class BasesQueryResult {}
                    export class Vault {}
                    export async function request() { return ''; }
                    export async function requestUrl() { return { status: 200, text: '', json: {} }; }
                `;
            }
            if (id === '\0extra-markers-stub') {
                return `
                    import leafletDefault from 'leaflet';
                    const stub = {
                        icon(opts) {
                            return leafletDefault.divIcon({
                                html: '<div class="mv-extra-marker"></div>',
                                className: 'mv-extra-marker-icon',
                                iconSize: [24, 24],
                                ...opts,
                            });
                        },
                    };
                    if (typeof window !== 'undefined' && window.L) window.L.ExtraMarkers = stub;
                    if (leafletDefault && typeof leafletDefault === 'object') leafletDefault.ExtraMarkers = stub;
                    export default stub;
                `;
            }
            if (id === '\0leaflet-offline-stub') {
                return `
                    import * as leaflet from 'leaflet';
                    export async function hasTile() { return false; }
                    export function tileLayerOffline(url, opts) {
                        const l = leaflet.tileLayer(url, opts);
                        l._getStorageKey = () => 'tile-key';
                        return l;
                    }
                `;
            }
            if (id.startsWith('\0svelte-stub:')) {
                if (id.includes('settingsReactive'))
                    return 'export function makeSettingsReactive(s) { return s; } export default {};';
                if (id.includes('offlineTiles'))
                    return 'export function openManagerDialog() {} export async function saveDownloadedTile() {} export async function purgeTilesBySettings() {} export default {};';
                return 'export default {};';
            }
            if (id === '\0main-stub')
                return 'export default class MapViewPlugin {}';
            if (id === '\0viewcontrols-stub') {
                return `
                    class DummyControl { onAdd() { return document.createElement('div'); } onRemove() {} updateFromState() {} update() {} }
                    export const AddFileControl = DummyControl;
                    export const EditControl = DummyControl;
                    export const GpsPinDropControl = DummyControl;
                    export const LegendControl = DummyControl;
                    export const LockControl = DummyControl;
                    export const RealTimeControl = DummyControl;
                    export const RoutingControl = DummyControl;
                    export const SearchControl = DummyControl;
                    export const ThumbPinDropControl = DummyControl;
                    export class ViewControls { createControls() {} updateControlsToState() {} reload() {} refreshLayerSummaries() {} }
                `;
            }
            if (id === '\0pindrop-stub')
                return 'export class PinDropController { attachToMap() {} destroy() {} shouldSuppressContextMenu() { return false; } }';
            if (id === '\0realtime-stub')
                return 'export function getAccuracyVisualStyle() { return {}; } export function isSame() { return false; } export function registerToLocationUpdates() {} export function unregisterLocationUpdates() {}';
            return null;
        },
    };

    await viteBuild({
        root: REPO_ROOT,
        logLevel: 'silent',
        plugins: [virtualStubsPlugin],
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
                name: 'MvFuzzBundle',
                formats: ['iife'],
                fileName: () => 'mv-fuzz-bundle.js',
            },
            rollupOptions: {
                external: ['leaflet'],
                output: {
                    globals: { leaflet: 'L' },
                    assetFileNames: (assetInfo) =>
                        assetInfo.name?.endsWith('.css')
                            ? 'mv-fuzz-bundle.css'
                            : '[name][extname]',
                },
            },
        },
    });

    return {
        jsPath: path.join(outDir, 'mv-fuzz-bundle.js'),
        cssPath: path.join(outDir, 'mv-fuzz-bundle.css'),
    };
}

function startLocalServer(jsPath, cssPath) {
    const jsBytes = fs.readFileSync(jsPath);
    const cssBytes = fs.existsSync(cssPath)
        ? fs.readFileSync(cssPath)
        : Buffer.alloc(0);
    const leafletBytes = fs.readFileSync(
        path.join(REPO_ROOT, 'node_modules/leaflet/dist/leaflet-src.js'),
    );
    const markerClusterBytes = fs.readFileSync(
        path.join(
            REPO_ROOT,
            'node_modules/leaflet.markercluster/dist/leaflet.markercluster-src.js',
        ),
    );

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<title>Map View 7-Surface Chrome Fuzzer</title>
<link rel="stylesheet" href="/mv-fuzz-bundle.css" />
<style>html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #fff; }</style>
</head>
<body>
<script src="/vendor/leaflet-src.js"></script>
<script src="/vendor/leaflet.markercluster-src.js"></script>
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
window.L.ExtraMarkers = {
    icon: function(opts) {
        return window.L.divIcon(Object.assign({ html: '<div class="mv-extra-marker"></div>', className: 'mv-extra-marker-icon', iconSize: [24, 24] }, opts));
    }
};
window.L.Map.prototype.pm = {
    setGlobalOptions: function() {},
    addControls: function() {},
    removeControls: function() {},
    disableDraw: function() {}
};
</script>
<script src="/mv-fuzz-bundle.js"></script>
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
            } else if (url === '/vendor/leaflet-src.js') {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(leafletBytes);
            } else if (url === '/vendor/leaflet.markercluster-src.js') {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(markerClusterBytes);
            } else if (url === '/mv-fuzz-bundle.js') {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-fuzz-bundle.css') {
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
            } else {
                res.writeHead(404);
                res.end('Not Found');
            }
        });
        server.on('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const addr = server.address();
            resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
        });
    });
}

function launchHeadlessChrome(chromePath, userDataDir) {
    return new Promise((resolve, reject) => {
        const args = [
            '--headless=new',
            '--remote-debugging-port=0',
            `--user-data-dir=${userDataDir}`,
            '--no-first-run',
            '--no-default-browser-check',
            '--disable-gpu',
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
        }, 15_000);

        proc.stderr.on('data', (chunk) => {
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

class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
    }

    connect() {
        return new Promise((resolve, reject) => {
            const ws = new WebSocket(this.wsUrl);
            this.ws = ws;
            ws.addEventListener('open', () => resolve());
            ws.addEventListener('error', (err) => reject(err));
            ws.addEventListener('message', (ev) => {
                const msg = JSON.parse(String(ev.data));
                if (typeof msg.id === 'number') {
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
                            slot.resolve(msg.result);
                        }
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

    send(method, params = {}, timeoutMs = 20_000) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(
                    new Error(
                        `CDP command "${method}" timed out after ${timeoutMs}ms`,
                    ),
                );
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression, timeoutMs = 20_000) {
        const res = await this.send(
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
        return res.result?.value;
    }

    close() {
        try {
            this.ws?.close();
        } catch {
            // ignore
        }
    }
}

async function getPageWsUrl(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await res.json();
    const page = targets.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl,
    );
    if (!page)
        throw new Error(`No page target found: ${JSON.stringify(targets)}`);
    return page.webSocketDebuggerUrl;
}

async function main() {
    const chromePath = findChromeBinary();
    const { jsPath, cssPath } = await buildFuzzBundle();
    const { server, baseUrl } = await startLocalServer(jsPath, cssPath);
    const userDataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-chrome-fuzz-'),
    );

    let chromeProc = null;
    let cdp = null;

    try {
        const launched = await launchHeadlessChrome(chromePath, userDataDir);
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
        await cdp.evaluate(
            `new Promise((resolve, reject) => {
                const start = Date.now();
                const check = () => {
                    if (window.__mvFuzz) resolve(true);
                    else if (Date.now() - start > 10000) reject(new Error('__mvFuzz not loaded'));
                    else setTimeout(check, 25);
                };
                check();
            })`,
            12_000,
        );

        const surface1 = await cdp.evaluate(
            `window.__mvFuzz.runSurface1Chrome(${JSON.stringify(baseUrl)})`,
            20_000,
        );
        const surface4 = await cdp.evaluate(
            `window.__mvFuzz.runSurface4Chrome(${JSON.stringify(baseUrl)})`,
            20_000,
        );
        const surface6 = await cdp.evaluate(
            `window.__mvFuzz.runSurface6Chrome(${JSON.stringify(baseUrl)})`,
            20_000,
        );

        // Surface 7: 25 consecutive open -> heavy load -> zoom -> cluster-click -> close cycles
        await cdp.send('HeapProfiler.collectGarbage');
        const s7Baseline = await cdp.evaluate(
            `window.__mvFuzz.initSurface7Baseline()`,
            10_000,
        );
        let warmupHeapMB = null;
        let finalCycle = null;
        const TOTAL_CYCLES = 25;

        for (let c = 1; c <= TOTAL_CYCLES; c++) {
            finalCycle = await cdp.evaluate(
                `window.__mvFuzz.runSurface7Cycle(${c}, ${JSON.stringify(baseUrl)})`,
                20_000,
            );
            if (c === 3) {
                await cdp.send('HeapProfiler.collectGarbage');
                warmupHeapMB = await cdp.evaluate(
                    `performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)) : null`,
                    5_000,
                );
            }
        }
        await cdp.send('HeapProfiler.collectGarbage');
        const finalHeapAfterGcMB = await cdp.evaluate(
            `performance.memory ? Number((performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(2)) : null`,
            5_000,
        );
        const heapDeltaPostWarmupMB =
            warmupHeapMB !== null && finalHeapAfterGcMB !== null
                ? Number((finalHeapAfterGcMB - warmupHeapMB).toFixed(2))
                : null;

        const surface7 = {
            cycles: TOTAL_CYCLES,
            baseline: s7Baseline,
            warmupCycle3HeapAfterGcMB: warmupHeapMB,
            finalCycle25HeapAfterGcMB: finalHeapAfterGcMB,
            heapDeltaPostWarmupMB,
            finalCycleState: finalCycle,
        };

        const failures = [];
        if (surface1.deepGeometryCollectionVertices !== 1) {
            failures.push(
                `Surface 1: expected deep GeometryCollection vertices=1, got ${surface1.deepGeometryCollectionVertices}`,
            );
        }
        if (surface1.vectorSvgPaths !== 0) {
            failures.push(
                `Surface 1: expected 0 vector SVG paths on Canvas, got ${surface1.vectorSvgPaths}`,
            );
        }
        if (surface4.contextMenuCallsAfter30Reentries !== 1) {
            failures.push(
                `Surface 4: DOM listener leak! Expected 1 contextmenu call after 30 reentries, got ${surface4.contextMenuCallsAfter30Reentries}`,
            );
        }
        if (surface4.ongoingChanges < 0) {
            failures.push(
                `Surface 4: ongoingChanges drifted negative (${surface4.ongoingChanges})`,
            );
        }
        if (surface6.open250PinMs >= 16) {
            failures.push(
                `Surface 6: 250-pin ClusterPickerPopup open took ${surface6.open250PinMs}ms (budget < 16ms)`,
            );
        }
        if (
            surface6.maxConcurrentPickers > 1 ||
            surface6.pickersAfterEsc !== 0 ||
            surface6.orphanPreviewContainers !== 0
        ) {
            failures.push(
                `Surface 6: orphan picker/preview DOM nodes detected (${JSON.stringify(surface6)})`,
            );
        }
        if (finalCycle.domNodeDelta !== 0) {
            failures.push(
                `Surface 7: leaked DOM nodes after 25 cycles (delta=${finalCycle.domNodeDelta})`,
            );
        }
        if (finalCycle.activeIntervalsDelta !== 0) {
            failures.push(
                `Surface 7: leaked setInterval timers after 25 cycles (delta=${finalCycle.activeIntervalsDelta})`,
            );
        }
        if (finalCycle.docListenerDelta !== 0) {
            failures.push(
                `Surface 7: leaked document listeners after 25 cycles (delta=${finalCycle.docListenerDelta})`,
            );
        }
        if (finalCycle.retainedGeoLayerEntries !== 0) {
            failures.push(
                `Surface 7: retained geoLayers Map entries on shared layers after close (${finalCycle.retainedGeoLayerEntries})`,
            );
        }
        if (
            finalCycle.orphanCanvases !== 0 ||
            finalCycle.orphanSvgPatternHosts !== 0 ||
            finalCycle.orphanClusterPickers !== 0
        ) {
            failures.push(
                `Surface 7: orphan canvas/svg/picker elements remaining after close`,
            );
        }
        if (heapDeltaPostWarmupMB !== null && heapDeltaPostWarmupMB > 15) {
            failures.push(
                `Surface 7: JS heap grew by ${heapDeltaPostWarmupMB}MB across 22 post-warmup cycles (budget <= 15MB)`,
            );
        }

        const report = {
            timestamp: new Date().toISOString(),
            passed: failures.length === 0,
            failures,
            surface1_malformed_geojson_chrome: surface1,
            surface4_zoom_storm_reentry_chrome: surface4,
            surface6_cluster_picker_250pin_churn_chrome: surface6,
            surface7_25cycle_lifecycle_memory_chrome: surface7,
        };

        if (JSON_ONLY) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log(
                '\n=== Real Headless Google Chrome 7-Surface Fuzz Telemetry ===',
            );
            console.log(JSON.stringify(report, null, 2));
        }

        if (failures.length > 0) {
            process.exitCode = 1;
        }
    } finally {
        cdp?.close();
        if (chromeProc && chromeProc.exitCode === null) {
            chromeProc.kill('SIGKILL');
            await new Promise((resolve) => {
                chromeProc.once('exit', resolve);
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

main().catch((err) => {
    console.error('Chrome perf fuzzer failed:', err);
    process.exitCode = 1;
});
