#!/usr/bin/env node
/**
 * Real Headless Google Chrome Heavy Map Stress Harness (Secunda Vault Scale).
 *
 * Bundles real `leaflet`, `leaflet.markercluster`, `src/mapContainer.ts`, and the plugin's
 * cartography modules via Vite into `/tmp/mv-stress-bundle/`, serves a local 1280x800 page
 * with local 1x1 transparent tiles (zero external network calls), launches headless Chrome
 * via CDP over Node 24's built-in WebSocket, and captures exact Chromium telemetry for
 * RC-1 (flow arrows), RC-2 (350 MultiPolygons / ~100k vertices SVG vs Canvas), and
 * RC-3/RC-4 (7-pin / 18-pin / 50-pin co-located stacked clusters).
 *
 * Usage:
 *   node scripts/stress-test-browser.mjs
 *   node scripts/stress-test-browser.mjs --json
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

const ZOOM_Z18_TIMEOUT_MS = 15_000;
const JSON_ONLY = process.argv.includes('--json');

// 1x1 transparent PNG for deterministic offline local tile serving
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

/**
 * Build the real-browser harness bundle into `/tmp/mv-stress-bundle/` using Vite.
 */
async function buildStressBundle() {
    const outDir = '/tmp/mv-stress-bundle';
    fs.mkdirSync(outDir, { recursive: true });

    const virtualEntryId = path.join(REPO_ROOT, '__mv_stress_entry.ts');
    const entrySource = `
import * as leaflet from 'leaflet';
import 'leaflet/dist/leaflet.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import '${path.join(REPO_ROOT, 'styles.css')}';

const globalL = (window as any).L;
if (globalL && !globalL.ExtraMarkers) {
    globalL.ExtraMarkers = {
        icon(opts: Record<string, unknown>) {
            return leaflet.divIcon({
                html: '<div class="mv-extra-marker"></div>',
                className: 'mv-extra-marker-icon',
                iconSize: [24, 24],
                ...opts,
            });
        },
    };
}
if (!(leaflet.Map.prototype as any).pm) {
    (leaflet.Map.prototype as any).pm = {
        setGlobalOptions() {},
        addControls() {},
        removeControls() {},
        disableDraw() {},
    };
}

import { App, TFile } from 'obsidian';
import { MapContainer } from '${path.join(REPO_ROOT, 'src/mapContainer.ts')}';
import { addEdgesToMarkers, FileMarker } from '${path.join(REPO_ROOT, 'src/fileMarker.ts')}';
import { GeoJsonLayer } from '${path.join(REPO_ROOT, 'src/geojsonLayer.ts')}';
import { DEFAULT_SETTINGS } from '${path.join(REPO_ROOT, 'src/settings.ts')}';
import { computePolylineArrowPlacements } from '${path.join(REPO_ROOT, 'src/cartography/arrowDecorators.ts')}';

const EMBALENHLE: [number, number] = [-26.546, 29.081];
const SECUNDA: [number, number] = [-26.505, 29.185];
const SYNFUELS: [number, number] = [-26.52, 29.15];

function makeFile(filePath: string): TFile {
    const f = new (TFile as any)(filePath);
    const dot = filePath.lastIndexOf('.');
    if (dot !== -1) f.extension = filePath.slice(dot + 1);
    return f;
}

function attachObsidianDomHelpers<T extends HTMLElement>(el: T): T {
    const anyEl = el as any;
    anyEl.doc = document;
    anyEl.empty = () => { el.replaceChildren(); };
    anyEl.setText = (text: string) => { el.textContent = text; return el; };
    anyEl.addClass = (cls: string) => {
        for (const p of cls.split(/\\s+/).filter(Boolean)) el.classList.add(p);
        return el;
    };
    anyEl.addClasses = (clss: string[]) => { el.classList.add(...clss); return el; };
    anyEl.removeClass = (cls: string) => { el.classList.remove(cls); return el; };
    anyEl.hasClass = (cls: string) => el.classList.contains(cls);
    anyEl.createDiv = (opts?: string | { cls?: string; text?: string }) => {
        const div = attachObsidianDomHelpers(document.createElement('div'));
        if (typeof opts === 'string' && opts) (div as any).addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) (div as any).addClass(opts.cls);
            if (opts.text) div.textContent = opts.text;
        }
        el.appendChild(div);
        return div;
    };
    anyEl.createEl = (tag: string, opts?: string | { cls?: string; text?: string }) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        if (typeof opts === 'string' && opts) (child as any).addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) (child as any).addClass(opts.cls);
            if (opts.text) child.textContent = opts.text;
        }
        el.appendChild(child);
        return child;
    };
    anyEl.createSpan = (opts?: string | { cls?: string; text?: string }) => anyEl.createEl('span', opts);
    return el;
}

// Patch Document/Window createSpan used by MapContainer
(window as any).createSpan = (opts?: { text?: string; cls?: string }) => {
    const s = attachObsidianDomHelpers(document.createElement('span'));
    if (opts?.text) s.textContent = opts.text;
    if (opts?.cls) (s as any).addClass(opts.cls);
    return s;
};
(document as any).win = window;

function buildRegionalRingLatLngs(centerLat: number, centerLng: number, radiusKm: number, segments = 360) {
    const latRad = (centerLat * Math.PI) / 180;
    const degPerKmLat = 1 / 111.32;
    const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
    const pts: leaflet.LatLng[] = [];
    for (let i = 0; i <= segments; i++) {
        const theta = (i / segments) * 2 * Math.PI;
        pts.push(
            leaflet.latLng(
                centerLat + Math.sin(theta) * radiusKm * degPerKmLat,
                centerLng + Math.cos(theta) * radiusKm * degPerKmLng,
            ),
        );
    }
    return pts;
}

function buildComplexMultiPolygons(count = 350, ringsPerMulti = 2, vertsPerRing = 142) {
    const features: any[] = [];
    let totalVertices = 0;
    for (let i = 0; i < count; i++) {
        const row = Math.floor(i / 20);
        const col = i % 20;
        const baseLat = -26.65 + row * 0.018;
        const baseLng = 29.0 + col * 0.018;
        const polys: number[][][][] = [];
        for (let p = 0; p < ringsPerMulti; p++) {
            const cLat = baseLat + p * 0.006;
            const cLng = baseLng + p * 0.006;
            const ring: number[][] = [];
            for (let v = 0; v < vertsPerRing; v++) {
                const a = (v / vertsPerRing) * Math.PI * 2;
                const r = 0.0025 + 0.0005 * Math.sin(a * 5 + i);
                ring.push([
                    Number((cLng + Math.cos(a) * r).toFixed(6)),
                    Number((cLat + Math.sin(a) * r).toFixed(6)),
                ]);
            }
            ring.push([...ring[0]]);
            totalVertices += ring.length;
            polys.push([ring]);
        }
        features.push({
            type: 'Feature',
            properties: {
                name: 'Secunda Parcel ' + (i + 1),
                'layer-group': 'cadastre',
                stroke: '#475569',
                'stroke-width': 1,
                fill: '#94a3b8',
                'fill-opacity': 0.2,
            },
            geometry: { type: 'MultiPolygon', coordinates: polys },
        });
    }
    return { collection: { type: 'FeatureCollection', features }, totalVertices };
}

function buildHatchedPolygons(count = 20) {
    const patterns = ['diagonal-ne', 'crosshatch', 'dots'];
    const colors = ['#dc2626', '#d97706', '#2563eb'];
    const features: any[] = [];
    for (let i = 0; i < count; i++) {
        const cLat = -26.58 + (i % 5) * 0.03;
        const cLng = 29.06 + Math.floor(i / 5) * 0.05;
        const ring: number[][] = [];
        for (let v = 0; v < 24; v++) {
            const a = (v / 24) * Math.PI * 2;
            ring.push([
                Number((cLng + Math.cos(a) * 0.015).toFixed(6)),
                Number((cLat + Math.sin(a) * 0.012).toFixed(6)),
            ]);
        }
        ring.push([...ring[0]]);
        features.push({
            type: 'Feature',
            properties: {
                name: 'Plume Envelope ' + (i + 1),
                'layer-group': 'plumes',
                stroke: colors[i % colors.length],
                'stroke-width': 1.5,
                'fill-pattern': patterns[i % patterns.length],
                'fill-pattern-color': colors[i % colors.length],
                'fill-pattern-opacity': 0.55,
                'fill-pattern-spacing': 10,
            },
            geometry: { type: 'Polygon', coordinates: [ring] },
        });
    }
    return { type: 'FeatureCollection', features };
}

function buildFlowPolylines(count = 128) {
    const features: any[] = [];
    for (const r of [50, 100, 200]) {
        const ringPts = buildRegionalRingLatLngs(SECUNDA[0], SECUNDA[1], r, 360);
        features.push({
            type: 'Feature',
            properties: {
                name: 'Secunda ' + r + ' km Dispersion Ring',
                'layer-group': 'dispersion-rings',
                stroke: '#dc2626',
                'stroke-width': 2,
                'flow-direction': 'forward',
                'arrow-spacing-px': 80,
                'arrow-size': 8,
            },
            geometry: {
                type: 'LineString',
                coordinates: ringPts.map((ll) => [ll.lng, ll.lat]),
            },
        });
    }
    const dirs = ['forward', 'backward', 'both'];
    const latRad = (SECUNDA[0] * Math.PI) / 180;
    const degPerKmLat = 1 / 111.32;
    const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
    for (let i = 3; i < count; i++) {
        const angle = ((i - 3) / (count - 3)) * Math.PI * 2;
        const lengthKm = 50 + (i % 4) * 50;
        const steps = 40;
        const coords: number[][] = [];
        for (let s = 0; s <= steps; s++) {
            const d = (s / steps) * lengthKm;
            const wobble = Math.sin(s * 0.4 + i) * 1.5;
            coords.push([
                Number((SECUNDA[1] + (Math.cos(angle) * d - Math.sin(angle) * wobble) * degPerKmLng).toFixed(6)),
                Number((SECUNDA[0] + (Math.sin(angle) * d + Math.cos(angle) * wobble) * degPerKmLat).toFixed(6)),
            ]);
        }
        features.push({
            type: 'Feature',
            properties: {
                name: 'Regional Pipeline ' + (i + 1) + ' (' + lengthKm + ' km)',
                'layer-group': 'pipelines',
                stroke: '#2563eb',
                'stroke-width': 2,
                'flow-direction': dirs[i % dirs.length],
                'arrow-spacing-px': 80,
                'arrow-size': 8,
            },
            geometry: { type: 'LineString', coordinates: coords },
        });
    }
    return { type: 'FeatureCollection', features };
}

function buildStackedMarkers(total = 500) {
    const markers: FileMarker[] = [];
    const makeStack = (prefix: string, lat: number, lng: number, count: number, color: string) => {
        for (let i = 0; i < count; i++) {
            const fm = new FileMarker(makeFile('1. Projects/Secunda/Field Logs/' + prefix + '-' + (i + 1) + '.md'), leaflet.latLng(lat, lng));
            fm.extraName = prefix + ' Note #' + (i + 1);
            fm.icon = leaflet.divIcon({
                html: '<div class="mv-test-pin" data-stack="' + prefix + '" style="width:20px;height:20px;border-radius:50%;background:' + color + ';border:2px solid #fff;"></div>',
                className: 'mv-test-pin-icon mv-stack-' + prefix.toLowerCase(),
                iconSize: [20, 20],
                iconAnchor: [10, 10],
            }) as any;
            (fm.icon.options as any).markerColor = color;
            markers.push(fm);
        }
    };
    makeStack('eMbalenhle', EMBALENHLE[0], EMBALENHLE[1], 7, '#dc2626');
    makeStack('Secunda', SECUNDA[0], SECUNDA[1], 18, '#2563eb');
    makeStack('Synfuels-Gate', SYNFUELS[0], SYNFUELS[1], 50, '#d97706');
    const rem = Math.max(0, total - markers.length);
    for (let i = 0; i < rem; i++) {
        const lat = -26.7 + ((i * 37) % 1000) * 0.00035;
        const lng = 28.95 + ((i * 73) % 1000) * 0.0004;
        const fm = new FileMarker(makeFile('1. Projects/Secunda/Notes/Site-' + (i + 1) + '.md'), leaflet.latLng(lat, lng));
        fm.extraName = 'Highveld Site #' + (i + 1);
        fm.icon = leaflet.divIcon({
            html: '<div class="mv-test-pin" style="width:16px;height:16px;border-radius:50%;background:#16a34a;border:2px solid #fff;"></div>',
            className: 'mv-test-pin-icon',
            iconSize: [16, 16],
            iconAnchor: [8, 8],
        }) as any;
        (fm.icon.options as any).markerColor = '#16a34a';
        markers.push(fm);
    }
    return markers;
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

function createMapHost(hostId: string, tileBaseUrl: string) {
    const existing = document.getElementById(hostId);
    if (existing) existing.remove();
    const host = attachObsidianDomHelpers(document.createElement('div'));
    host.id = hostId;
    host.style.cssText = 'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
    document.body.appendChild(host);

    const app = new App();
    (app.workspace as any).on = () => ({});
    (app.workspace as any).offref = () => {};
    (app.workspace as any).getLeaf = () => ({ openFile: async () => undefined });
    (app.vault as any).getFiles = () => [];
    (app.metadataCache as any).getFileCache = () => null;
    (app.metadataCache as any).resolvedLinks = {};
    const pluginStub = {
        registerMapContainer: () => {},
        waitForInitialization: async () => undefined,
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
    (container as any)._isOpen = true;
    container.state = structuredClone(container.defaultState);
    container.display.viewDiv = host.createDiv('mv-view-div');
    container.display.viewDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
    container.display.mapDiv = container.display.viewDiv.createDiv('mv-map-div');
    container.display.mapDiv.style.cssText = 'width:1280px;height:800px;position:relative;';
    container.display.popupDiv = container.display.viewDiv.createDiv('mv-popup-div');
    return { host, container };
}

function readHeapMB(): number | null {
    const mem = (performance as any).memory;
    if (mem && typeof mem.usedJSHeapSize === 'number') {
        return Number((mem.usedJSHeapSize / (1024 * 1024)).toFixed(2));
    }
    return null;
}

function collectDomMetrics(container: MapContainer) {
    const mapDiv = container.display.mapDiv;
    const allDomNodes = document.querySelectorAll('*').length;
    const totalSvgPaths = Array.from(mapDiv.querySelectorAll('.leaflet-pane svg path')).filter(
        (el) => !el.closest('svg.mv-svg-pattern-host'),
    ).length;
    const vectorLayerSvgPaths = Array.from(
        mapDiv.querySelectorAll('.leaflet-pane > svg path, .leaflet-overlay-pane > svg path'),
    ).filter((el) => !el.closest('svg.mv-svg-pattern-host')).length;
    const polygonSvgPaths = mapDiv.querySelectorAll('.leaflet-mv-polygons-pane > svg path').length;
    const canvasCount = mapDiv.querySelectorAll('.leaflet-pane canvas').length;
    const arrowMarkers = mapDiv.querySelectorAll('.mv-flow-arrow-icon').length;
    const flowCanvasDrawnCount =
        container.display.flowArrowManager?.layer?.lastDrawnCount ?? 0;
    const svgPatterns = mapDiv.querySelectorAll('svg.mv-svg-pattern-host pattern').length;
    const clusterIcons = mapDiv.querySelectorAll('.mv-semantic-cluster-icon').length;
    const leafletMarkers = mapDiv.querySelectorAll('.leaflet-marker-pane .leaflet-marker-icon').length;
    return {
        domNodes: allDomNodes,
        totalSvgPathCount: totalSvgPaths,
        vectorLayerSvgPathCount: vectorLayerSvgPaths,
        polygonSvgPathCount: polygonSvgPaths,
        canvasCount,
        arrowMarkerCount: arrowMarkers,
        flowCanvasDrawnCount,
        svgPatternCount: svgPatterns,
        clusterIconCount: clusterIcons,
        leafletMarkerCount: leafletMarkers,
        preferCanvas: Boolean(container.display.map?.options?.preferCanvas),
        zoom: container.display.map?.getZoom() ?? null,
        heapMB: readHeapMB(),
    };
}

let activeFullContainer: MapContainer | null = null;
let activeFullHost: HTMLElement | null = null;
let cachedFlowFc: any = null;

(window as any).__mvStress = {
    async runStage1MountZ12(tileBaseUrl: string) {
        const { host, container } = createMapHost('mv-full-host', tileBaseUrl);
        activeFullContainer = container;
        activeFullHost = host;

        const { collection: multiPolys, totalVertices } = buildComplexMultiPolygons(350);
        const hatchedPolys = buildHatchedPolygons(20);
        cachedFlowFc = buildFlowPolylines(128);
        const markers = buildStackedMarkers(500);

        const polyLayer = new GeoJsonLayer(makeFile('1. Projects/Secunda/cadastre_350.geojson'));
        polyLayer.geojson = multiPolys as any;
        polyLayer.sourceType = 'geojson';

        const hatchedLayer = new GeoJsonLayer(makeFile('1. Projects/Secunda/plumes_hatched_20.geojson'));
        hatchedLayer.geojson = hatchedPolys as any;
        hatchedLayer.sourceType = 'geojson';

        const flowLayer = new GeoJsonLayer(makeFile('1. Projects/Secunda/flow_polylines_128.geojson'));
        flowLayer.geojson = cachedFlowFc;
        flowLayer.sourceType = 'geojson';

        const t0 = performance.now();
        await container.createMap();
        container.display.map.setView(leaflet.latLng(SYNFUELS[0], SYNFUELS[1]), 12, { animate: false });
        container.updateMapLayers([polyLayer, hatchedLayer, flowLayer, ...markers]);
        await nextFrames(3);
        const mountMs = Number((performance.now() - t0).toFixed(1));

        return {
            dataset: {
                multiPolygons: 350,
                totalPolygonVertices: totalVertices,
                hatchedPolygons: 20,
                flowPolylines: 128,
                totalMarkers: markers.length,
                coLocatedStacks: { embalenhle: 7, secunda: 18, synfuels: 50 },
            },
            mountMs,
            ...collectDomMetrics(container),
        };
    },

    runStage2ArrowProjectionMath() {
        const ring200 = buildRegionalRingLatLngs(SECUNDA[0], SECUNDA[1], 200, 360);
        const origin = ring200[0];
        const project = (pts: leaflet.LatLng[], zoom: number) => {
            const scale = 256 * Math.pow(2, zoom);
            const raw = (ll: leaflet.LatLng) => {
                const x = ((ll.lng + 180) / 360) * scale;
                const s = Math.sin((ll.lat * Math.PI) / 180);
                const y = (0.5 - Math.log((1 + s) / (1 - s)) / (4 * Math.PI)) * scale;
                return { x, y };
            };
            const o = raw(origin);
            return pts.map((ll) => {
                const p = raw(ll);
                return { x: p.x - o.x + 640, y: p.y - o.y + 400 };
            });
        };

        const proj18 = project(ring200, 18);
        const t18 = performance.now();
        const arrows18 = computePolylineArrowPlacements(ring200, proj18, { direction: 'forward', spacingPx: 80 });
        const ms18 = Number((performance.now() - t18).toFixed(2));

        const proj19 = project(ring200, 19);
        const t19 = performance.now();
        const arrows19 = computePolylineArrowPlacements(ring200, proj19, { direction: 'forward', spacingPx: 80 });
        const ms19 = Number((performance.now() - t19).toFixed(2));

        // Total placements across all 128 flow polylines at z18 (pure geometry math, no DOM nodes)
        let total128AtZ18 = 0;
        const tAll = performance.now();
        for (const feat of cachedFlowFc.features) {
            const lls = feat.geometry.coordinates.map((c: number[]) => leaflet.latLng(c[1], c[0]));
            const proj = project(lls, 18);
            const dir = feat.properties['flow-direction'] || 'forward';
            const res = computePolylineArrowPlacements(lls, proj, { direction: dir, spacingPx: 80 });
            total128AtZ18 += res.length;
        }
        const total128ComputeMsZ18 = Number((performance.now() - tAll).toFixed(2));

        return {
            ring200kmArrows_z18: arrows18.length,
            ring200kmComputeMs_z18: ms18,
            ring200kmArrows_z19: arrows19.length,
            ring200kmComputeMs_z19: ms19,
            all128PolylinesArrows_z18: total128AtZ18,
            all128PolylinesComputeMs_z18: total128ComputeMsZ18,
        };
    },

    async runStage3StackedClusterClick(tileBaseUrl: string) {
        // Run on a dedicated 500-marker container so RC-1's 128-polyline zoom bomb doesn't obscure RC-3/RC-4
        const { host, container } = createMapHost('mv-cluster-host', tileBaseUrl);
        try {
            const markers = buildStackedMarkers(500);
            const openedMarkers: string[] = [];
            (container as any).goToMarker = async (m: FileMarker) => {
                openedMarkers.push(m.extraName || m.file.name);
            };

            await container.createMap();
            container.display.map.setView(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]), 12, { animate: false });
            container.updateMapLayers(markers);
            await nextFrames(3);

            // Locate the 7-pin eMbalenhle cluster at (-26.546, 29.081)
            const map = container.display.map;
            const targetPt = map.latLngToContainerPoint(leaflet.latLng(EMBALENHLE[0], EMBALENHLE[1]));
            const clusterEls = Array.from(
                container.display.mapDiv.querySelectorAll('.mv-semantic-cluster-icon'),
            ) as HTMLElement[];

            let targetClusterEl: HTMLElement | null = null;
            let bestDist = Infinity;
            for (const el of clusterEls) {
                const rect = el.getBoundingClientRect();
                const cx = rect.left + rect.width / 2;
                const cy = rect.top + rect.height / 2;
                const dist = Math.hypot(cx - targetPt.x, cy - targetPt.y);
                if (dist < bestDist) {
                    bestDist = dist;
                    targetClusterEl = el;
                }
            }

            if (!targetClusterEl) {
                return { error: 'Could not locate 7-pin eMbalenhle cluster element on screen' };
            }

            const clusterText = (targetClusterEl.textContent || '').trim();
            const zoomBeforeClick = map.getZoom();

            // 1. Trigger hover (mouseover) on the 7-pin cluster
            const rectBefore = targetClusterEl.getBoundingClientRect();
            targetClusterEl.dispatchEvent(
                new MouseEvent('mouseover', {
                    bubbles: true,
                    cancelable: true,
                    clientX: rectBefore.left + rectBefore.width / 2,
                    clientY: rectBefore.top + rectBefore.height / 2,
                }),
            );
            await nextFrames(2);

            const hoverPreviewIcons = host.querySelectorAll('.clusterPreviewIcon').length;
            const hoverBoundLeafletPopup = host.querySelectorAll('.leaflet-popup-pane .leaflet-popup').length;

            // 2. Now click the 7-pin cluster (while hovered, replicating real desktop mouse click!)
            const tClick = performance.now();
            targetClusterEl.dispatchEvent(
                new MouseEvent('click', {
                    bubbles: true,
                    cancelable: true,
                    clientX: rectBefore.left + rectBefore.width / 2,
                    clientY: rectBefore.top + rectBefore.height / 2,
                }),
            );
            await nextFrames(4);
            const clickMs = Number((performance.now() - tClick).toFixed(2));
            const zoomAfterClick = map.getZoom();

            const viewDivOrphans = container.display.viewDiv.querySelectorAll('.clusterPreviewContainer').length;
            const openPopupsAfterClick = host.querySelectorAll('.leaflet-popup-pane .leaflet-popup').length;

            // Check if a stacked picker / list opened with clickable items
            const pickerItems = Array.from(
                document.body.querySelectorAll(
                    '.mv-stacked-cluster-picker button, .mv-stacked-cluster-picker a, .mv-cluster-picker button, .mv-cluster-picker a, .mv-cluster-item, .leaflet-popup-content button, .leaflet-popup-content a',
                ),
            ) as HTMLElement[];

            const embalenhlePins = Array.from(
                container.display.mapDiv.querySelectorAll('.mv-stack-embalenhle'),
            ) as HTMLElement[];

            let clickableOpened = 0;
            let blockedByPopupCount = 0;
            if (pickerItems.length > 0) {
                for (const item of pickerItems) {
                    const before = openedMarkers.length;
                    item.click();
                    if (openedMarkers.length > before) clickableOpened++;
                }
            } else {
                // Hit-test specifically the 7 eMbalenhle stacked markers via elementFromPoint
                for (const pin of embalenhlePins) {
                    const r = pin.getBoundingClientRect();
                    if (r.width === 0 || r.height === 0) continue;
                    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
                    if (hit && (hit === pin || pin.contains(hit))) {
                        const before = openedMarkers.length;
                        pin.click();
                        if (openedMarkers.length > before) clickableOpened++;
                    } else if (hit && hit.closest('.leaflet-popup')) {
                        blockedByPopupCount++;
                    }
                }
            }

            return {
                clusterBadgeCount: clusterText,
                zoomBeforeClick,
                zoomAfterClick,
                clickMs,
                hoverPreviewIcons,
                hoverBoundLeafletPopup,
                openPopupsAfterClick,
                viewDivOrphans,
                pickerItemCount: pickerItems.length,
                embalenhleStackedPinsInDom: embalenhlePins.length,
                embalenhlePinsBlockedByPopup: blockedByPopupCount,
                embalenhlePinsClickableOpened: clickableOpened,
                embalenhleTotalExpected: 7,
                openedMarkersSample: openedMarkers.slice(0, 10),
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    async runStage4FullLoadZoomZ18() {
        if (!activeFullContainer || !activeFullContainer.display.map) {
            return { error: 'Stage 1 full container not active' };
        }
        const map = activeFullContainer.display.map;
        const t0 = performance.now();
        let syncZoomEndMs = 0;
        map.once('zoomend', () => {
            syncZoomEndMs = Number((performance.now() - t0).toFixed(1));
        });
        map.setView(leaflet.latLng(SYNFUELS[0], SYNFUELS[1]), 18, { animate: false });
        await nextFrames(2);
        const totalFrameMs = Number((performance.now() - t0).toFixed(1));
        const metrics = collectDomMetrics(activeFullContainer);

        activeFullContainer.onClose();
        activeFullHost?.remove();
        activeFullContainer = null;
        activeFullHost = null;

        return {
            timedOut: false,
            syncZoomEndMs,
            zoomendTotalFrameMs: totalFrameMs,
            ...metrics,
        };
    },

    async runStage5SingleCanvasHitTesting(tileBaseUrl: string) {
        const { host, container } = createMapHost('mv-hit-test-host', tileBaseUrl);
        try {
            await container.createMap();
            const map = container.display.map;
            map.setView(leaflet.latLng(-26.52, 29.15), 14, { animate: false });

            const overlapLayer = new GeoJsonLayer(makeFile('1. Projects/Secunda/hit_test_overlap.geojson'));
            overlapLayer.sourceType = 'geojson';
            overlapLayer.geojson = {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Smoke Polygon',
                            stroke: '#334155',
                            'stroke-width': 2,
                            fill: '#94a3b8',
                            'fill-opacity': 0.35,
                        },
                        geometry: {
                            type: 'Polygon',
                            coordinates: [[
                                [29.135, -26.535],
                                [29.165, -26.535],
                                [29.165, -26.505],
                                [29.135, -26.505],
                                [29.135, -26.535],
                            ]],
                        },
                    },
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Smoke Pipeline',
                            stroke: '#2563eb',
                            'stroke-width': 6,
                        },
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.138, -26.52],
                                [29.162, -26.52],
                            ],
                        },
                    },
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Smoke Point',
                            'marker-shape': 'dot',
                            'marker-size': 'large',
                            'marker-color': '#dc2626',
                        },
                        geometry: {
                            type: 'Point',
                            coordinates: [29.15, -26.52],
                        },
                    },
                ],
            } as any;

            container.updateMapLayers([overlapLayer]);
            await nextFrames(4);

            const counts: Record<string, { click: number; mouseover: number; contextmenu: number }> = {
                'Smoke Point': { click: 0, mouseover: 0, contextmenu: 0 },
                'Smoke Pipeline': { click: 0, mouseover: 0, contextmenu: 0 },
                'Smoke Polygon': { click: 0, mouseover: 0, contextmenu: 0 },
            };

            const attachRecursive = (group: any) => {
                if (!group || typeof group.eachLayer !== 'function') return;
                group.eachLayer((child: any) => {
                    const name = child.feature?.properties?.name;
                    if (name && counts[name]) {
                        child.on('click', () => { counts[name].click++; });
                        child.on('mouseover', () => { counts[name].mouseover++; });
                        child.on('contextmenu', () => { counts[name].contextmenu++; });
                    }
                    if (typeof child.eachLayer === 'function') {
                        attachRecursive(child);
                    }
                });
            };
            attachRecursive(container.display.geojsonOverlayGroup);

            const mapRect = container.display.mapDiv.getBoundingClientRect();
            const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
            const dispatchAt = async (lat: number, lng: number) => {
                const pt = map.latLngToContainerPoint(leaflet.latLng(lat, lng));
                const clientX = mapRect.left + pt.x;
                const clientY = mapRect.top + pt.y;
                const target = document.elementFromPoint(clientX, clientY);
                if (!target) return { tagName: null };
                target.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, cancelable: true, clientX, clientY }));
                await sleep(50);
                target.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, clientX, clientY }));
                target.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX, clientY, button: 2 }));
                await nextFrames(2);
                return { tagName: target.tagName.toLowerCase() };
            };

            const pointTarget = await dispatchAt(-26.52, 29.15);
            const lineTarget = await dispatchAt(-26.52, 29.142);
            const polyTarget = await dispatchAt(-26.51, 29.142);

            const metrics = collectDomMetrics(container);
            const passed =
                metrics.canvasCount >= 1 &&
                metrics.canvasCount <= 2 &&
                metrics.vectorLayerSvgPathCount === 0 &&
                pointTarget.tagName === 'canvas' &&
                lineTarget.tagName === 'canvas' &&
                polyTarget.tagName === 'canvas' &&
                counts['Smoke Point'].click >= 1 &&
                counts['Smoke Point'].mouseover >= 1 &&
                counts['Smoke Point'].contextmenu >= 1 &&
                counts['Smoke Pipeline'].click >= 1 &&
                counts['Smoke Pipeline'].mouseover >= 1 &&
                counts['Smoke Pipeline'].contextmenu >= 1 &&
                counts['Smoke Polygon'].click >= 1 &&
                counts['Smoke Polygon'].mouseover >= 1 &&
                counts['Smoke Polygon'].contextmenu >= 1;

            return {
                passed,
                canvasCount: metrics.canvasCount,
                vectorLayerSvgPathCount: metrics.vectorLayerSvgPathCount,
                hitTargets: { point: pointTarget.tagName, line: lineTarget.tagName, polygon: polyTarget.tagName },
                events: counts,
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    async runStage6LinkEdgeHoverHighlight(tileBaseUrl: string) {
        const { host, container } = createMapHost('mv-link-hover-host', tileBaseUrl);
        try {
            const fileA = makeFile('1. Projects/Secunda/NoteA.md');
            const fileB = makeFile('1. Projects/Secunda/NoteB.md');
            const fileC = makeFile('1. Projects/Secunda/NoteC.md');
            (container as any).app.metadataCache.getFileCache = (f: TFile) =>
                f.path === fileA.path
                    ? {
                          links: [
                              {
                                  link: fileB.basename,
                                  displayText: fileB.basename,
                                  original: '[[' + fileB.basename + ']]',
                              },
                          ],
                      }
                    : { links: [] };
            (container as any).app.metadataCache.getFirstLinkpathDest = (
                linkpath: string,
            ) => (linkpath === fileB.basename ? fileB : null);
            container.state.showLinks = true;
            await container.createMap();
            container.display.map.setView(leaflet.latLng(-26.52, 29.15), 14, { animate: false });

            const makePin = (file: TFile, lat: number, lng: number) => {
                const fm = new FileMarker(file, leaflet.latLng(lat, lng));
                fm.icon = leaflet.divIcon({
                    html: '<div class="mv-test-pin"></div>',
                    className: 'mv-test-pin-icon',
                    iconSize: [16, 16],
                }) as any;
                return fm;
            };
            const mA = makePin(fileA, -26.52, 29.14);
            const mB = makePin(fileB, -26.52, 29.16);
            const mC = makePin(fileC, -26.51, 29.15);

            addEdgesToMarkers(
                [mA, mB, mC],
                (container as any).app,
                container.state.showLinks,
                container.display.polylines,
            );
            container.updateMapLayers([mA, mB, mC]);
            await nextFrames(3);

            const polylines = container.display.polylines;
            const firstEdgeEl = polylines[0]?.getElement?.() ?? null;
            const isSvgPath =
                Boolean(firstEdgeEl) &&
                firstEdgeEl!.tagName.toLowerCase() === 'path' &&
                firstEdgeEl instanceof SVGElement;

            (container as any).startHoverHighlight(mA);
            const fadeActiveOnHover = container.display.mapDiv.classList.contains('mv-fade-active');
            const edgeShownOnHover = Boolean(firstEdgeEl?.classList.contains('mv-fade-edge-shown'));

            (container as any).endHoverHighlight();
            const fadeActiveAfterClear = container.display.mapDiv.classList.contains('mv-fade-active');
            const edgeShownAfterClear = Boolean(firstEdgeEl?.classList.contains('mv-fade-edge-shown'));

            const passed =
                polylines.length >= 1 &&
                isSvgPath &&
                fadeActiveOnHover &&
                edgeShownOnHover &&
                !fadeActiveAfterClear &&
                !edgeShownAfterClear;

            return {
                passed,
                polylineCount: polylines.length,
                isSvgPath,
                fadeActiveOnHover,
                edgeShownOnHover,
                fadeActiveAfterClear,
                edgeShownAfterClear,
            };
        } finally {
            container.onClose();
            host.remove();
        }
    },

    async runStage7ClusterClickNoStallOrZoomOut(tileBaseUrl: string) {
        const { host, container } = createMapHost('mv-cluster-zoom-host', tileBaseUrl);
        try {
            await container.createMap();
            const map = container.display.map;

            // Create a tight spread cluster (~18m apart: clusters at z17 & z18 under 80px radius,
            // yet > 1e-5 deg so not identical-coord)
            const makePin = (name: string, lat: number, lng: number) => {
                const fm = new FileMarker(makeFile('1. Projects/Secunda/Spread/' + name + '.md'), leaflet.latLng(lat, lng));
                fm.extraName = name;
                fm.icon = leaflet.divIcon({
                    html: '<div class="mv-test-pin"></div>',
                    className: 'mv-test-pin-icon',
                    iconSize: [18, 18],
                }) as any;
                return fm;
            };
            const markersZ17 = [
                makePin('Spread17-1', -26.5200, 29.1500),
                makePin('Spread17-2', -26.5200, 29.15016),
                makePin('Spread17-3', -26.52012, 29.15008),
            ];
            // 8m pair (~0.00008 deg): still clustered at z18 (~15px), > 8px from center at z19 -> MUST zoom 18 -> 19!
            const markersZ18 = [
                makePin('Spread18-1', -26.5220, 29.1520),
                makePin('Spread18-2', -26.5220, 29.15208),
            ];
            // 2m pair: tight enough to stay clustered (< 8px at z19) -> opens ClusterPickerPopup at z18/z19
            const tightMarkers = [
                makePin('Tight-1', -26.5250, 29.1550),
                makePin('Tight-2', -26.5250, 29.15502),
            ];
            container.updateMapLayers([...markersZ17, ...markersZ18, ...tightMarkers]);

            const waitForZoomSettle = (timeoutMs = 450) =>
                new Promise<void>((resolve) => {
                    let done = false;
                    const finish = () => {
                        if (done) return;
                        done = true;
                        map.off('zoomend', onEnd);
                        clearTimeout(timer);
                        setTimeout(resolve, 40);
                    };
                    const onEnd = () => finish();
                    map.once('zoomend', onEnd);
                    const timer = setTimeout(finish, timeoutMs);
                });

            const testClusterAt = async (centerLat: number, centerLng: number, startZoom: number) => {
                (container as any).closeClusterPicker?.();
                map.setView(leaflet.latLng(centerLat, centerLng), startZoom, { animate: false });
                await nextFrames(4);

                const targetPt = map.latLngToContainerPoint(leaflet.latLng(centerLat, centerLng));
                const allClusters = Array.from(
                    container.display.mapDiv.querySelectorAll('.mv-semantic-cluster-icon'),
                ) as HTMLElement[];
                let clusterEl: HTMLElement | null = null;
                let bestDist = Infinity;
                for (const el of allClusters) {
                    const r = el.getBoundingClientRect();
                    const d = Math.hypot(r.left + r.width / 2 - targetPt.x, r.top + r.height / 2 - targetPt.y);
                    if (d < bestDist) {
                        bestDist = d;
                        clusterEl = el;
                    }
                }
                if (!clusterEl || bestDist > 60) {
                    return { startZoom, mapMaxZoom: map.getMaxZoom(), clusterFound: false, zoomBefore: map.getZoom(), zoomAfter: map.getZoom(), pickerOpened: false, passed: false };
                }
                const rect = clusterEl.getBoundingClientRect();
                const zoomBefore = map.getZoom();
                const mapMaxZoom = map.getMaxZoom();
                const settlePromise = waitForZoomSettle();
                clusterEl.dispatchEvent(
                    new MouseEvent('click', {
                        bubbles: true,
                        cancelable: true,
                        clientX: rect.left + rect.width / 2,
                        clientY: rect.top + rect.height / 2,
                    }),
                );
                await settlePromise;
                const zoomAfter = map.getZoom();
                const pickerOpened = Boolean(host.querySelector('.mv-cluster-picker'));
                const neverZoomedOut = zoomAfter >= zoomBefore;
                const progressed = zoomAfter > zoomBefore || pickerOpened;
                return {
                    startZoom,
                    mapMaxZoom,
                    clusterFound: true,
                    zoomBefore,
                    zoomAfter,
                    pickerOpened,
                    neverZoomedOut,
                    progressed,
                    passed: neverZoomedOut && progressed,
                };
            };

            const z17 = await testClusterAt(-26.52004, 29.15008, 17);
            const z18 = await testClusterAt(-26.5220, 29.15204, 18);
            const tightZ18 = await testClusterAt(-26.5250, 29.15501, 18);
            const tightZ19 = await testClusterAt(-26.5250, 29.15501, 19);

            // Strictly assert z17 zooms deeper (17 -> >17) AND spread z18 zooms strictly 18 -> 19!
            const z17ZoomedStrictly = z17.passed && z17.zoomAfter > 17;
            const z18ZoomedStrictlyTo19 =
                z18.passed && z18.zoomBefore === 18 && z18.zoomAfter === 19;
            const passed =
                z17ZoomedStrictly &&
                z18ZoomedStrictlyTo19 &&
                tightZ18.passed &&
                tightZ18.pickerOpened &&
                tightZ19.passed &&
                tightZ19.pickerOpened;
            return {
                passed,
                z17ZoomedStrictly,
                z18ZoomedStrictlyTo19,
                z17,
                z18,
                tightZ18,
                tightZ19,
            };
        } finally {
            container.onClose();
            host.remove();
        }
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
        name: 'mv-stress-browser-stubs',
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
                    if (typeof window !== 'undefined' && window.L) {
                        window.L.ExtraMarkers = stub;
                    }
                    if (leafletDefault && typeof leafletDefault === 'object') {
                        leafletDefault.ExtraMarkers = stub;
                    }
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
                if (id.includes('settingsReactive')) {
                    return 'export function makeSettingsReactive(s) { return s; } export default {};';
                }
                if (id.includes('offlineTiles')) {
                    return 'export function openManagerDialog() {} export async function saveDownloadedTile() {} export async function purgeTilesBySettings() {} export default {};';
                }
                return 'export default function StubSvelteComponent() { return {}; }';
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
            if (id === '\0pindrop-stub') {
                return 'export class PinDropController { attachToMap() {} destroy() {} shouldSuppressContextMenu() { return false; } }';
            }
            if (id === '\0realtime-stub') {
                return 'export function getAccuracyVisualStyle() { return {}; } export function isSame() { return false; } export function registerToLocationUpdates() {} export function unregisterLocationUpdates() {}';
            }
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
                name: 'MvStressBundle',
                formats: ['iife'],
                fileName: () => 'mv-stress-bundle.js',
            },
            rollupOptions: {
                external: ['leaflet'],
                output: {
                    globals: {
                        leaflet: 'L',
                    },
                    assetFileNames: (assetInfo) =>
                        assetInfo.name?.endsWith('.css')
                            ? 'mv-stress-bundle.css'
                            : '[name][extname]',
                },
            },
        },
    });

    return {
        jsPath: path.join(outDir, 'mv-stress-bundle.js'),
        cssPath: path.join(outDir, 'mv-stress-bundle.css'),
    };
}

/**
 * Start local HTTP server for HTML harness, JS/CSS bundle, and 1x1 blank map tiles.
 */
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
<title>Map View Heavy Stress Harness</title>
<link rel="stylesheet" href="/mv-stress-bundle.css" />
<style>
html, body { margin: 0; padding: 0; width: 1280px; height: 800px; overflow: hidden; background: #fff; }
.clusterPreviewContainer { display: flex; gap: 4px; }
</style>
</head>
<body>
<script src="/vendor/leaflet-src.js"></script>
<script src="/vendor/leaflet.markercluster-src.js"></script>
<script>
// Obsidian Element.prototype DOM helpers for real browser execution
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
        return window.L.divIcon(Object.assign({
            html: '<div class="mv-extra-marker"></div>',
            className: 'mv-extra-marker-icon',
            iconSize: [24, 24]
        }, opts));
    }
};
window.L.Map.prototype.pm = {
    setGlobalOptions: function() {},
    addControls: function() {},
    removeControls: function() {},
    disableDraw: function() {}
};
</script>
<script src="/mv-stress-bundle.js"></script>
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
            } else if (url === '/mv-stress-bundle.js') {
                res.writeHead(200, {
                    'Content-Type': 'application/javascript; charset=utf-8',
                });
                res.end(jsBytes);
            } else if (url === '/mv-stress-bundle.css') {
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

/**
 * Launch real headless Chrome with remote debugging enabled and wait for its DevTools port.
 */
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

/**
 * Minimal CDP client over Node 24's built-in WebSocket with per-command timeouts.
 */
class CdpClient {
    constructor(wsUrl) {
        this.wsUrl = wsUrl;
        this.ws = null;
        this.nextId = 1;
        this.pending = new Map();
        this.events = [];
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
                } else if (msg.method) {
                    this.events.push(msg);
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

    send(method, params = {}, timeoutMs = 15_000) {
        return new Promise((resolve, reject) => {
            const id = this.nextId++;
            const timer = setTimeout(() => {
                this.pending.delete(id);
                const err = new Error(
                    `CDP command "${method}" timed out after ${timeoutMs}ms`,
                );
                err.code = 'CDP_TIMEOUT';
                reject(err);
            }, timeoutMs);
            this.pending.set(id, { resolve, reject, timer });
            this.ws.send(JSON.stringify({ id, method, params }));
        });
    }

    async evaluate(expression, timeoutMs = 15_000) {
        const res = await this.send(
            'Runtime.evaluate',
            {
                expression,
                awaitPromise: true,
                returnByValue: true,
            },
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
            // ignore close error
        }
    }
}

async function getPageWsUrl(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    const targets = await res.json();
    const page = targets.find(
        (t) => t.type === 'page' && t.webSocketDebuggerUrl,
    );
    if (!page) {
        throw new Error(
            `No page target found in /json/list: ${JSON.stringify(targets)}`,
        );
    }
    return page.webSocketDebuggerUrl;
}

async function main() {
    const chromePath = findChromeBinary();
    const tBuild0 = performance.now();
    const { jsPath, cssPath } = await buildStressBundle();
    const bundleMs = Number((performance.now() - tBuild0).toFixed(0));

    const { server, baseUrl } = await startLocalServer(jsPath, cssPath);
    const userDataDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'mv-chrome-stress-'),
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
        await cdp.send('Emulation.setDeviceMetricsOverride', {
            width: 1280,
            height: 800,
            deviceScaleFactor: 1,
            mobile: false,
        });

        await cdp.send('Page.navigate', { url: baseUrl });
        // Wait for bundle global to initialize
        await cdp.evaluate(
            `new Promise((resolve, reject) => {
                const start = Date.now();
                const check = () => {
                    if (window.__mvStress) resolve(true);
                    else if (Date.now() - start > 10000) reject(new Error('__mvStress not loaded'));
                    else setTimeout(check, 25);
                };
                check();
            })`,
            12_000,
        );

        const stage1 = await cdp.evaluate(
            `window.__mvStress.runStage1MountZ12(${JSON.stringify(baseUrl)})`,
            20_000,
        );
        const stage2 = await cdp.evaluate(
            `window.__mvStress.runStage2ArrowProjectionMath()`,
            15_000,
        );
        const stage3 = await cdp.evaluate(
            `window.__mvStress.runStage3StackedClusterClick(${JSON.stringify(baseUrl)})`,
            15_000,
        );

        let stage4;
        const z18Start = performance.now();
        try {
            stage4 = await cdp.evaluate(
                `window.__mvStress.runStage4FullLoadZoomZ18()`,
                ZOOM_Z18_TIMEOUT_MS,
            );
        } catch (err) {
            if (err && err.code === 'CDP_TIMEOUT') {
                stage4 = {
                    timedOut: true,
                    timeoutMs: ZOOM_Z18_TIMEOUT_MS,
                    elapsedBeforeAbortMs: Number(
                        (performance.now() - z18Start).toFixed(0),
                    ),
                    note: `Chromium renderer froze for > ${ZOOM_Z18_TIMEOUT_MS}ms during zoomend (z12 -> z18) under 128 flow polylines + 350 SVG MultiPolygons`,
                };
            } else {
                throw err;
            }
        }

        const stage5 = await cdp.evaluate(
            `window.__mvStress.runStage5SingleCanvasHitTesting(${JSON.stringify(baseUrl)})`,
            15_000,
        );
        const stage6 = await cdp.evaluate(
            `window.__mvStress.runStage6LinkEdgeHoverHighlight(${JSON.stringify(baseUrl)})`,
            15_000,
        );
        const stage7 = await cdp.evaluate(
            `window.__mvStress.runStage7ClusterClickNoStallOrZoomOut(${JSON.stringify(baseUrl)})`,
            15_000,
        );

        const assertions = {
            stage1_zeroVectorSvgPaths: stage1.vectorLayerSvgPathCount === 0,
            stage1_singleCartographyCanvas:
                stage1.canvasCount >= 1 && stage1.canvasCount <= 2,
            stage1_arrowsBounded:
                stage1.arrowMarkerCount === 0 &&
                stage1.flowCanvasDrawnCount <= 400,
            stage3_all7StackedPinsClickable:
                stage3.embalenhlePinsClickableOpened === 7 &&
                stage3.viewDivOrphans === 0 &&
                stage3.hoverBoundLeafletPopup === 0,
            stage4_z18NoTimeoutAndBoundedArrows:
                stage4.timedOut === false &&
                stage4.vectorLayerSvgPathCount === 0 &&
                stage4.canvasCount >= 1 &&
                stage4.canvasCount <= 2 &&
                stage4.flowCanvasDrawnCount <= 400,
            stage5_singleCanvasTopDownHitTest: Boolean(stage5.passed),
            stage6_linkEdgeSvgHoverHighlight: Boolean(stage6.passed),
            stage7_clusterClickNeverStallsOrZoomsOut: Boolean(stage7.passed),
        };
        const allPassed = Object.values(assertions).every(Boolean);

        const report = {
            timestamp: new Date().toISOString(),
            chromePath,
            bundleMs,
            stage1_mount_z12: stage1,
            stage2_arrow_math_z18_z19: stage2,
            stage3_stacked_7pin_cluster_click: stage3,
            stage4_full_load_zoom_z18: stage4,
            stage5_single_canvas_hit_testing: stage5,
            stage6_link_edge_hover_highlight: stage6,
            stage7_cluster_click_no_stall_or_zoomout: stage7,
            assertions,
            allPassed,
        };

        if (JSON_ONLY) {
            console.log(JSON.stringify(report, null, 2));
        } else {
            console.log(
                '\n=== Real Headless Google Chrome Heavy Map Stress Telemetry ===',
            );
            console.log(JSON.stringify(report, null, 2));
        }
        if (!allPassed) {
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
            // ignore temp profile cleanup race on macOS
        }
    }
}

main().catch((err) => {
    console.error('Stress harness failed:', err);
    process.exitCode = 1;
});
