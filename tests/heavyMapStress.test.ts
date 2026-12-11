import type {
    Feature,
    FeatureCollection,
    LineString,
    MultiPolygon,
    Polygon,
} from 'geojson';
import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import {
    computePolylineArrowPlacements,
    createFlowArrowDecorator,
} from 'src/cartography/arrowDecorators';
import { type FillPatternType } from 'src/cartography/geojsonStyleResolver';
import { FileMarker } from 'src/fileMarker';
import { buildGeoJsonLayers, GeoJsonLayer } from 'src/geojsonLayer';
import type MapViewPlugin from 'src/main';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';
import { describe, expect, it, vi } from 'vitest';
import { makeApp, makeFile } from './testHelpers';

const { hasTileMock, saveDownloadedTileMock, registerToLocationUpdatesMock } =
    vi.hoisted(() => ({
        hasTileMock: vi.fn<() => Promise<boolean>>(async () => false),
        saveDownloadedTileMock: vi.fn(),
        registerToLocationUpdatesMock: vi.fn(),
    }));

vi.mock('leaflet.offline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet.offline')>();
    return {
        ...actual,
        hasTile: () => hasTileMock(),
        tileLayerOffline: () => {
            const layer = leaflet.gridLayer();
            (layer as any)._getStorageKey = () => 'tile-key';
            return layer;
        },
    };
});
vi.mock('leaflet', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet')>();
    class MockMarkerClusterGroup extends actual.LayerGroup {
        clusterOptions: Record<string, unknown>;
        constructor(opts: Record<string, unknown> = {}) {
            super();
            this.clusterOptions = opts;
        }
        addLayers(layers: leaflet.Layer[]) {
            for (const l of layers) this.addLayer(l);
            return this;
        }
        removeLayers(layers: leaflet.Layer[]) {
            for (const l of layers) this.removeLayer(l);
            return this;
        }
    }
    if (!(actual.Map.prototype as any).pm) {
        (actual.Map.prototype as any).pm = {
            setGlobalOptions: vi.fn(),
            addControls: vi.fn(),
            removeControls: vi.fn(),
            disableDraw: vi.fn(),
        };
    }
    return {
        ...actual,
        MarkerClusterGroup: MockMarkerClusterGroup,
    };
});
vi.mock('leaflet.markercluster', () => ({}));
vi.mock('leaflet-fullscreen', () => ({}));
vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: saveDownloadedTileMock,
}));
vi.mock('src/components/MarkerPopup.svelte', () => ({ default: {} }));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/settingsReactive.svelte', () => ({
    makeSettingsReactive: (s: unknown) => s,
}));
vi.mock('src/main', () => ({ default: class {} }));
vi.mock('src/viewControls', () => ({
    AddFileControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    EditControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
        updateFromState() {}
    },
    GpsPinDropControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    LegendControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
        update() {}
    },
    LockControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
        updateFromState() {}
    },
    RealTimeControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    RoutingControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    SearchControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    ThumbPinDropControl: class {
        onAdd() {
            return document.createElement('div');
        }
        onRemove() {}
    },
    ViewControls: class {
        createControls() {}
        updateControlsToState() {}
        reload() {}
        refreshLayerSummaries() {}
    },
}));
vi.mock('src/pinDropController', () => ({
    PinDropController: class {
        attachToMap() {}
        destroy() {}
        shouldSuppressContextMenu() {
            return false;
        }
    },
}));
vi.mock('src/realTimeLocation', () => ({
    getAccuracyVisualStyle: vi.fn(),
    isSame: vi.fn(() => false),
    registerToLocationUpdates: registerToLocationUpdatesMock,
    unregisterLocationUpdates: vi.fn(),
}));

import { MapContainer } from 'src/mapContainer';

// ─── Secunda Production-Scale Synthetic Dataset Generators ────────────────────

const EMBALENHLE_COORDS: [number, number] = [-26.546, 29.081];
const SECUNDA_COORDS: [number, number] = [-26.505, 29.185];
const SYNFUELS_COORDS: [number, number] = [-26.52, 29.15];

/**
 * Compute geodesic ring vertices around a Highveld anchor coordinate.
 */
function buildRegionalRingLatLngs(
    centerLat: number,
    centerLng: number,
    radiusKm: number,
    segments = 360,
): leaflet.LatLng[] {
    const latRad = (centerLat * Math.PI) / 180;
    const degPerKmLat = 1 / 111.32;
    const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
    const pts: leaflet.LatLng[] = [];
    for (let i = 0; i <= segments; i++) {
        const theta = (i / segments) * 2 * Math.PI;
        const lat = centerLat + Math.sin(theta) * radiusKm * degPerKmLat;
        const lng = centerLng + Math.cos(theta) * radiusKm * degPerKmLng;
        pts.push(leaflet.latLng(lat, lng));
    }
    return pts;
}

/**
 * Project WGS84 coordinates into Web Mercator pixel space at zoom `z`, shifted so
 * `origin` sits at screen center `(640, 400)` of a 1280×800 viewport.
 */
function projectToViewportPixels(
    latlngs: leaflet.LatLng[],
    zoom: number,
    viewportOrigin: leaflet.LatLng,
    viewportWidth = 1280,
    viewportHeight = 800,
): Array<{ x: number; y: number }> {
    const scale = 256 * Math.pow(2, zoom);
    const projectRaw = (ll: leaflet.LatLng) => {
        const x = ((ll.lng + 180) / 360) * scale;
        const sinLat = Math.sin((ll.lat * Math.PI) / 180);
        const y =
            (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) *
            scale;
        return { x, y };
    };
    const originPx = projectRaw(viewportOrigin);
    const halfW = viewportWidth / 2;
    const halfH = viewportHeight / 2;
    return latlngs.map((ll) => {
        const p = projectRaw(ll);
        return {
            x: p.x - originPx.x + halfW,
            y: p.y - originPx.y + halfH,
        };
    });
}

/**
 * Build 350 complex MultiPolygons totaling ~100,100 vertices (2 sub-polygons × 143 vertices each).
 */
function buildComplexMultiPolygons(
    count = 350,
    ringsPerMulti = 2,
    vertsPerRing = 142,
): { collection: FeatureCollection<MultiPolygon>; totalVertices: number } {
    const features: Feature<MultiPolygon>[] = [];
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
                name: `Secunda Parcel ${i + 1}`,
                'layer-group': 'cadastre',
                stroke: '#475569',
                'stroke-width': 1,
                fill: '#94a3b8',
                'fill-opacity': 0.2,
            },
            geometry: {
                type: 'MultiPolygon',
                coordinates: polys,
            },
        });
    }
    return {
        collection: { type: 'FeatureCollection', features },
        totalVertices,
    };
}

/**
 * Build 20 hatched polygons cycling diagonal-ne, crosshatch, and dots.
 */
function buildHatchedPolygons(count = 20): FeatureCollection<Polygon> {
    const patterns: Exclude<FillPatternType, 'none'>[] = [
        'diagonal-ne',
        'crosshatch',
        'dots',
    ];
    const colors = ['#dc2626', '#d97706', '#2563eb'];
    const features: Feature<Polygon>[] = [];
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
                name: `Plume Envelope ${i + 1}`,
                'layer-group': 'plumes',
                stroke: colors[i % colors.length],
                'stroke-width': 1.5,
                'fill-pattern': patterns[i % patterns.length],
                'fill-pattern-color': colors[i % colors.length],
                'fill-pattern-opacity': 0.55,
                'fill-pattern-spacing': 10,
            },
            geometry: {
                type: 'Polygon',
                coordinates: [ring],
            },
        });
    }
    return { type: 'FeatureCollection', features };
}

/**
 * Build 128 flow-decorated regional polylines: 50 km, 100 km, and 200 km rings plus 125 pipelines.
 */
function buildFlowPolylines(count = 128): FeatureCollection<LineString> {
    const features: Feature<LineString>[] = [];
    const ringRadii = [50, 100, 200];
    for (const r of ringRadii) {
        const ringPts = buildRegionalRingLatLngs(
            SECUNDA_COORDS[0],
            SECUNDA_COORDS[1],
            r,
            360,
        );
        features.push({
            type: 'Feature',
            properties: {
                name: `Secunda ${r} km Dispersion Ring`,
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
    const directions = ['forward', 'backward', 'both'] as const;
    for (let i = ringRadii.length; i < count; i++) {
        const angle =
            ((i - ringRadii.length) / (count - ringRadii.length)) * Math.PI * 2;
        const lengthKm = 50 + (i % 4) * 50; // 50, 100, 150, 200 km
        const steps = 40;
        const latRad = (SECUNDA_COORDS[0] * Math.PI) / 180;
        const degPerKmLat = 1 / 111.32;
        const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
        const coords: number[][] = [];
        for (let s = 0; s <= steps; s++) {
            const d = (s / steps) * lengthKm;
            const wobble = Math.sin(s * 0.4 + i) * 1.5;
            const lat =
                SECUNDA_COORDS[0] +
                (Math.sin(angle) * d + Math.cos(angle) * wobble) * degPerKmLat;
            const lng =
                SECUNDA_COORDS[1] +
                (Math.cos(angle) * d - Math.sin(angle) * wobble) * degPerKmLng;
            coords.push([Number(lng.toFixed(6)), Number(lat.toFixed(6))]);
        }
        features.push({
            type: 'Feature',
            properties: {
                name: `Regional Pipeline ${i + 1} (${lengthKm} km)`,
                'layer-group': 'pipelines',
                stroke: '#2563eb',
                'stroke-width': 2,
                'flow-direction': directions[i % directions.length],
                'arrow-spacing-px': 80,
                'arrow-size': 8,
            },
            geometry: {
                type: 'LineString',
                coordinates: coords,
            },
        });
    }
    return { type: 'FeatureCollection', features };
}

/**
 * Build 500 FileMarkers matching Anton's Secunda vault including co-located identical-coordinate
 * stacks of 7 (eMbalenhle), 18 (Secunda), and 50 (Synfuels Complex).
 */
function buildStackedVaultMarkers(total = 500): {
    allMarkers: FileMarker[];
    embalenhleStack: FileMarker[];
    secundaStack: FileMarker[];
    synfuelsStack: FileMarker[];
} {
    const allMarkers: FileMarker[] = [];
    const makeStack = (
        prefix: string,
        lat: number,
        lng: number,
        count: number,
    ): FileMarker[] => {
        const stack: FileMarker[] = [];
        for (let i = 0; i < count; i++) {
            const file = makeFile(
                `1. Projects/Secunda/Field Logs/${prefix}-${i + 1}.md`,
            );
            const fm = new FileMarker(file, leaflet.latLng(lat, lng));
            fm.extraName = `${prefix} Note #${i + 1}`;
            stack.push(fm);
            allMarkers.push(fm);
        }
        return stack;
    };

    const embalenhleStack = makeStack(
        'eMbalenhle',
        EMBALENHLE_COORDS[0],
        EMBALENHLE_COORDS[1],
        7,
    );
    const secundaStack = makeStack(
        'Secunda',
        SECUNDA_COORDS[0],
        SECUNDA_COORDS[1],
        18,
    );
    const synfuelsStack = makeStack(
        'Synfuels-Gate',
        SYNFUELS_COORDS[0],
        SYNFUELS_COORDS[1],
        50,
    );

    const remaining = Math.max(0, total - allMarkers.length);
    for (let i = 0; i < remaining; i++) {
        const lat = -26.7 + ((i * 37) % 1000) * 0.00035;
        const lng = 28.95 + ((i * 73) % 1000) * 0.0004;
        const file = makeFile(`1. Projects/Secunda/Notes/Site-${i + 1}.md`);
        const fm = new FileMarker(file, leaflet.latLng(lat, lng));
        fm.extraName = `Highveld Site #${i + 1}`;
        allMarkers.push(fm);
    }

    return { allMarkers, embalenhleStack, secundaStack, synfuelsStack };
}

function attachObsidianDomHelpers<T extends HTMLElement>(el: T): T {
    const anyEl = el as any;
    anyEl.doc = document;
    anyEl.empty = () => {
        el.replaceChildren();
    };
    anyEl.setText = (text: string) => {
        el.textContent = text;
        return el;
    };
    anyEl.addClass = (cls: string) => {
        for (const part of cls.split(/\s+/).filter(Boolean)) {
            el.classList.add(part);
        }
        return el;
    };
    anyEl.addClasses = (clss: string[]) => {
        el.classList.add(...clss);
        return el;
    };
    anyEl.removeClass = (cls: string) => {
        el.classList.remove(cls);
        return el;
    };
    anyEl.hasClass = (cls: string) => el.classList.contains(cls);
    anyEl.createDiv = (opts?: string | { cls?: string; text?: string }) => {
        const div = attachObsidianDomHelpers(document.createElement('div'));
        if (typeof opts === 'string' && opts) anyEl_addClass(div, opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) anyEl_addClass(div, opts.cls);
            if (opts.text) div.textContent = opts.text;
        }
        el.appendChild(div);
        return div;
    };
    anyEl.createEl = (
        tag: string,
        opts?: string | { cls?: string; text?: string },
    ) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        if (typeof opts === 'string' && opts) anyEl_addClass(child, opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) anyEl_addClass(child, opts.cls);
            if (opts.text) child.textContent = opts.text;
        }
        el.appendChild(child);
        return child;
    };
    anyEl.createSpan = (opts?: string | { cls?: string; text?: string }) =>
        anyEl.createEl('span', opts);
    return el;
}

function anyEl_addClass(el: HTMLElement, cls: string) {
    for (const part of cls.split(/\s+/).filter(Boolean)) {
        el.classList.add(part);
    }
}

function makeTestMapContainer(settingsOverrides: Partial<PluginSettings> = {}) {
    const app = new App();
    (app.workspace as any).on = vi.fn(() => ({}));
    (app.workspace as any).offref = vi.fn();
    (app.workspace as any).getLeaf = vi.fn(() => ({
        openFile: vi.fn(async () => undefined),
    }));
    const pluginStub = {
        registerMapContainer: vi.fn(),
        layerCache: null,
        displayRulesCache: {
            runOn: vi.fn().mockReturnValue([undefined, {}]),
            getDefaults: vi
                .fn()
                .mockReturnValue([
                    { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
                    {},
                ]),
        },
        iconFactory: {
            getIcon: vi.fn(() => null),
            getIconFromOptions: vi.fn(() =>
                leaflet.divIcon({ html: '<i></i>' }),
            ),
            getIconFromOptionsWithCache: vi.fn(() =>
                leaflet.divIcon({ html: '<i></i>' }),
            ),
        },
    } as any;
    const parentEl = attachObsidianDomHelpers(document.createElement('div'));
    document.body.appendChild(parentEl);
    const settings = {
        ...structuredClone(DEFAULT_SETTINGS),
        ...settingsOverrides,
    };
    const container = new MapContainer(
        parentEl,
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
    container.display.viewDiv = attachObsidianDomHelpers(
        document.createElement('div'),
    );
    container.display.mapDiv = attachObsidianDomHelpers(
        document.createElement('div'),
    );
    parentEl.appendChild(container.display.viewDiv);
    container.display.viewDiv.appendChild(container.display.mapDiv);
    return { app, pluginStub, parentEl, container };
}

// ─── Heavy Stress Benchmark Suite (RC-1 through RC-4) ─────────────────────────

describe('Heavy Map Stress Harness (Secunda Vault Scale: RC-1..RC-4)', () => {
    it('sanity-checks synthetic Secunda production dataset dimensions (350 MultiPolygons / ~100k vertices, 20 hatched, 128 flow polylines, 500 markers)', () => {
        const { collection: polys, totalVertices } =
            buildComplexMultiPolygons();
        const hatched = buildHatchedPolygons();
        const flows = buildFlowPolylines();
        const { allMarkers, embalenhleStack, secundaStack, synfuelsStack } =
            buildStackedVaultMarkers();

        expect(polys.features).toHaveLength(350);
        expect(totalVertices).toBeGreaterThanOrEqual(100_000);
        expect(hatched.features).toHaveLength(20);
        expect(flows.features).toHaveLength(128);
        expect(allMarkers).toHaveLength(500);
        expect(embalenhleStack).toHaveLength(7);
        expect(secundaStack).toHaveLength(18);
        expect(synfuelsStack).toHaveLength(50);
    });

    it('RC-1: bounds flow arrow placements (<= 400) and stays under 10ms for a 200 km ring projected at z19 (~0.27 m/px)', () => {
        const ring200km = buildRegionalRingLatLngs(
            SECUNDA_COORDS[0],
            SECUNDA_COORDS[1],
            200,
            360,
        );
        // Place viewport right on the eastern arc of the 200 km ring at z19 (~0.267 m/px)
        const viewportCenter = ring200km[0];
        const projectedZ19 = projectToViewportPixels(
            ring200km,
            19,
            viewportCenter,
            1280,
            800,
        );

        const t0 = performance.now();
        const placements = computePolylineArrowPlacements(
            ring200km,
            projectedZ19,
            {
                direction: 'forward',
                spacingPx: 80,
            },
        );
        const elapsedMs = performance.now() - t0;

        console.info(
            `[RC-1 BASELINE] 200 km ring @ z19: placements=${placements.length}, computeMs=${elapsedMs.toFixed(2)}`,
        );

        // Also test createFlowArrowDecorator with a viewport-bounded map at z17 (safe from Node OOM)
        const projectedZ17 = projectToViewportPixels(
            ring200km,
            17,
            viewportCenter,
            1280,
            800,
        );
        const pointByKey = new Map<string, leaflet.Point>();
        for (let i = 0; i < ring200km.length; i++) {
            pointByKey.set(
                `${ring200km[i].lat.toFixed(6)},${ring200km[i].lng.toFixed(6)}`,
                leaflet.point(projectedZ17[i].x, projectedZ17[i].y),
            );
        }
        const zoomHandlers: Array<() => void> = [];
        const fakeMap = {
            getSize: () => leaflet.point(1280, 800),
            getZoom: () => 17,
            getPixelBounds: () =>
                leaflet.bounds(leaflet.point(0, 0), leaflet.point(1280, 800)),
            getBounds: () =>
                leaflet.latLngBounds(
                    leaflet.latLng(
                        viewportCenter.lat - 0.01,
                        viewportCenter.lng - 0.01,
                    ),
                    leaflet.latLng(
                        viewportCenter.lat + 0.01,
                        viewportCenter.lng + 0.01,
                    ),
                ),
            latLngToLayerPoint: (ll: leaflet.LatLng) =>
                pointByKey.get(`${ll.lat.toFixed(6)},${ll.lng.toFixed(6)}`) ??
                leaflet.point(0, 0),
            latLngToContainerPoint: (ll: leaflet.LatLng) =>
                pointByKey.get(`${ll.lat.toFixed(6)},${ll.lng.toFixed(6)}`) ??
                leaflet.point(0, 0),
            on: (evt: string, fn: () => void) => {
                if (evt === 'zoomend') zoomHandlers.push(fn);
            },
            off: vi.fn(),
        } as unknown as leaflet.Map;

        const d0 = performance.now();
        const decorator = createFlowArrowDecorator(fakeMap, [ring200km], {
            direction: 'forward',
            color: '#dc2626',
            opacity: 0.9,
            spacingPx: 80,
            sizePx: 8,
        });
        const decoratorMs = performance.now() - d0;
        const decoratorMarkers = decorator.layerGroup.getLayers().length;
        decorator.destroy();

        console.info(
            `[RC-1 BASELINE] createFlowArrowDecorator 200 km ring @ z17: markers=${decoratorMarkers}, ms=${decoratorMs.toFixed(2)}`,
        );

        expect(placements.length).toBeLessThanOrEqual(400);
        expect(elapsedMs).toBeLessThan(10);
        expect(decoratorMarkers).toBeLessThanOrEqual(400);
    });

    it('RC-2a: excludedGeoJsonPaths skips raw _sources/ archival GeoJSON dumps while keeping curated overlays', async () => {
        const rawCadastre = makeFile(
            '1. Projects/Secunda/Research/_sources/raw_cadastre_dump.geojson',
        );
        const rawArchive = makeFile(
            '3. Resources/Studio Research/secunda/_sources/archive_polygons.geojson',
        );
        const curatedOverlay = makeFile(
            '1. Projects/Secunda/Research/secunda_plumes.geojson',
        );
        const simpleFc = JSON.stringify({
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.185, -26.505] },
                    properties: { name: 'Secunda Anchor' },
                },
            ],
        });
        const { app } = makeApp({ fileContent: simpleFc });
        const plugin = {
            displayRulesCache: {
                runOn: vi.fn().mockReturnValue([undefined, {}]),
            },
        } as unknown as MapViewPlugin;

        const settingsWithExclude = {
            ...structuredClone(DEFAULT_SETTINGS),
            excludedGeoJsonPaths: ['_sources/'],
        } as unknown as PluginSettings;

        const layers = await buildGeoJsonLayers(
            [rawCadastre, rawArchive, curatedOverlay],
            settingsWithExclude,
            app,
            plugin,
        );

        const defaultExcluded = (DEFAULT_SETTINGS as Record<string, unknown>)
            .excludedGeoJsonPaths;
        console.info(
            `[RC-2a BASELINE] DEFAULT_SETTINGS.excludedGeoJsonPaths=${JSON.stringify(defaultExcluded)}, loadedLayers=${layers.length}/3 (${layers.map((l) => l.file.path).join(', ')})`,
        );

        expect(Array.isArray(defaultExcluded)).toBe(true);
        expect(defaultExcluded).toEqual([]);
        expect(layers).toHaveLength(1);
        expect(layers[0].file.path).toBe(curatedOverlay.path);
    });

    it('RC-2b: renders 350 complex MultiPolygons (~100k vertices) via Canvas without creating 350 SVG <path> DOM nodes while preserving 20 hatched SVG polygons', async () => {
        const { container, parentEl } = makeTestMapContainer();
        try {
            // Mock Canvas 2D context in jsdom so leaflet.Canvas & createErrorTile initialize cleanly
            const origGetContext = HTMLCanvasElement.prototype.getContext;
            const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
            HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
                clearRect: vi.fn(),
                fillRect: vi.fn(),
                strokeRect: vi.fn(),
                fillText: vi.fn(),
                measureText: vi.fn(() => ({ width: 10 })),
                save: vi.fn(),
                restore: vi.fn(),
                beginPath: vi.fn(),
                moveTo: vi.fn(),
                lineTo: vi.fn(),
                closePath: vi.fn(),
                stroke: vi.fn(),
                fill: vi.fn(),
                arc: vi.fn(),
                rect: vi.fn(),
                clip: vi.fn(),
                scale: vi.fn(),
                translate: vi.fn(),
                setLineDash: vi.fn(),
                fillStyle: '',
                strokeStyle: '',
                font: '',
                textAlign: 'left',
                textBaseline: 'alphabetic',
            })) as any;
            HTMLCanvasElement.prototype.toDataURL = vi.fn(
                () => 'data:image/png;base64,',
            );

            try {
                // Attach a real Leaflet map onto mapDiv (with synthetic viewport dimensions)
                Object.defineProperty(container.display.mapDiv, 'clientWidth', {
                    value: 1280,
                    configurable: true,
                });
                Object.defineProperty(
                    container.display.mapDiv,
                    'clientHeight',
                    {
                        value: 800,
                        configurable: true,
                    },
                );

                await container.createMap();
                const map = container.display.map;
                expect(map).toBeTruthy();

                const { collection: multiPolys, totalVertices } =
                    buildComplexMultiPolygons(350);
                const hatchedPolys = buildHatchedPolygons(20);

                const heavyLayer = new GeoJsonLayer(
                    makeFile('1. Projects/Secunda/cadastre_350.geojson'),
                );
                heavyLayer.geojson = multiPolys;
                heavyLayer.sourceType = 'geojson';

                const hatchedLayer = new GeoJsonLayer(
                    makeFile('1. Projects/Secunda/plumes_hatched_20.geojson'),
                );
                hatchedLayer.geojson = hatchedPolys;
                hatchedLayer.sourceType = 'geojson';

                const t0 = performance.now();
                container.updateMapLayers([heavyLayer, hatchedLayer]);
                const renderMs = performance.now() - t0;

                const svgPaths = container.display.mapDiv.querySelectorAll(
                    '.leaflet-pane svg path',
                );
                const renderedVectorSvgPaths = Array.from(svgPaths).filter(
                    (el) => !el.closest('svg.mv-svg-pattern-host'),
                );
                const canvasEls =
                    container.display.mapDiv.querySelectorAll('canvas');
                const patternCount =
                    container.display.patternRegistry?.size ?? 0;

                console.info(
                    `[RC-2b BASELINE] 350 MultiPolygons (${totalVertices} verts) + 20 hatched: preferCanvas=${Boolean(map.options.preferCanvas)}, vectorSvgPaths=${renderedVectorSvgPaths.length}, canvasEls=${canvasEls.length}, svgPatterns=${patternCount}, renderMs=${renderMs.toFixed(1)}`,
                );

                // Hatched polygons keep pattern registrations intact for legend swatches
                expect(patternCount).toBeGreaterThanOrEqual(3);
                // 350 MultiPolygons + 20 hatched polygons render on ONE shared Canvas (0 vector SVG paths)
                expect(renderedVectorSvgPaths.length).toBe(0);
                // 1 cartography Canvas + 1 flow-arrow Canvas (iOS 16.7 MP safe; preferCanvas stays false for SVG link edges)
                expect(canvasEls.length).toBeGreaterThanOrEqual(1);
                expect(canvasEls.length).toBeLessThanOrEqual(2);
                expect(Boolean(map.options.preferCanvas)).toBe(false);
            } finally {
                HTMLCanvasElement.prototype.getContext = origGetContext;
                HTMLCanvasElement.prototype.toDataURL = origToDataURL;
            }
        } finally {
            container.onClose();
            parentEl.remove();
        }
    });

    it('RC-3 & RC-4: 7-pin identical-coordinate eMbalenhle cluster exposes all 7/7 clickable markers with zero bindPopup collision and zero orphan viewDiv nodes', async () => {
        const { container, parentEl } = makeTestMapContainer({
            showClusterPreview: true,
        });
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
            clearRect: vi.fn(),
            fillRect: vi.fn(),
            strokeRect: vi.fn(),
            fillText: vi.fn(),
            measureText: vi.fn(() => ({ width: 10 })),
            save: vi.fn(),
            restore: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            closePath: vi.fn(),
            stroke: vi.fn(),
            fill: vi.fn(),
            arc: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            scale: vi.fn(),
            translate: vi.fn(),
            setLineDash: vi.fn(),
            fillStyle: '',
            strokeStyle: '',
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
        })) as any;
        HTMLCanvasElement.prototype.toDataURL = vi.fn(
            () => 'data:image/png;base64,',
        );
        try {
            Object.defineProperty(container.display.mapDiv, 'clientWidth', {
                value: 1280,
                configurable: true,
            });
            Object.defineProperty(container.display.mapDiv, 'clientHeight', {
                value: 800,
                configurable: true,
            });
            await container.createMap();

            const { embalenhleStack } = buildStackedVaultMarkers();
            expect(embalenhleStack).toHaveLength(7);

            const goToMarkerSpy = vi
                .spyOn(container, 'goToMarker')
                .mockResolvedValue(undefined);

            // Build 7 real Leaflet markers at identical coordinates (-26.546, 29.081)
            const childLeafletMarkers = embalenhleStack.map((fm) => {
                const m = leaflet.marker(fm.location, {
                    icon: leaflet.divIcon({
                        html: `<span class="test-pin">${fm.extraName}</span>`,
                        className: 'test-pin-icon',
                    }),
                });
                (m as any)._mvFileMarker = fm;
                (m as any)._mvLayer = fm;
                fm.geoLayers.set(container.containerId, m);
                container.display.layers.add(fm);
                return m;
            });

            const bindPopupSpy = vi.fn().mockReturnThis();
            const openPopupSpy = vi.fn().mockReturnThis();
            const closePopupSpy = vi.fn().mockReturnThis();
            const fakeCluster = {
                getAllChildMarkers: () => childLeafletMarkers,
                getChildCount: () => childLeafletMarkers.length,
                getLatLng: () =>
                    leaflet.latLng(EMBALENHLE_COORDS[0], EMBALENHLE_COORDS[1]),
                getBounds: () =>
                    leaflet.latLngBounds(
                        leaflet.latLng(
                            EMBALENHLE_COORDS[0],
                            EMBALENHLE_COORDS[1],
                        ),
                        leaflet.latLng(
                            EMBALENHLE_COORDS[0],
                            EMBALENHLE_COORDS[1],
                        ),
                    ),
                bindPopup: bindPopupSpy,
                openPopup: openPopupSpy,
                closePopup: closePopupSpy,
            };

            const viewDivChildrenBefore =
                container.display.viewDiv.children.length;

            // Exercise hover tooltip (clustermouseover) then click (clusterclick)
            container.display.clusterGroup.fire('clustermouseover', {
                layer: fakeCluster,
                propagatedFrom: fakeCluster,
            } as any);
            container.display.clusterGroup.fire('clusterclick', {
                layer: fakeCluster,
                propagatedFrom: fakeCluster,
                originalEvent: new MouseEvent('click'),
            } as any);

            const orphanContainersInViewDiv =
                container.display.viewDiv.querySelectorAll(
                    '.clusterPreviewContainer',
                ).length;
            const viewDivChildrenDelta =
                container.display.viewDiv.children.length -
                viewDivChildrenBefore;

            // Inspect whatever preview / stacked picker DOM was rendered
            const renderedPopupContent: HTMLElement | null =
                bindPopupSpy.mock.calls[0]?.[0] ??
                container.display.viewDiv.querySelector(
                    '.mv-stacked-cluster-picker, .mv-cluster-picker, .clusterPreviewContainer',
                ) ??
                document.body.querySelector(
                    '.mv-stacked-cluster-picker, .mv-cluster-picker',
                );

            const renderedItems = renderedPopupContent
                ? Array.from(
                      renderedPopupContent.querySelectorAll(
                          '.mv-cluster-picker-item, .clusterPreviewIcon',
                      ),
                  )
                : [];

            // Attempt clicking every rendered item to see how many open a marker/note
            let clickableOpenedCount = 0;
            for (const item of renderedItems) {
                const before = goToMarkerSpy.mock.calls.length;
                (item as HTMLElement).click();
                if (goToMarkerSpy.mock.calls.length > before) {
                    clickableOpenedCount++;
                }
            }

            console.info(
                `[RC-3/RC-4 BASELINE] 7-pin eMbalenhle stack: bindPopupCalls=${bindPopupSpy.mock.calls.length}, orphanViewDivContainers=${orphanContainersInViewDiv} (delta=${viewDivChildrenDelta}), renderedItems=${renderedItems.length}/7, clickableOpened=${clickableOpenedCount}/7`,
            );

            // RC-3 assertions:
            // 1. Zero bindPopup collision directly on the cluster marker
            expect(bindPopupSpy).not.toHaveBeenCalled();
            // 2. Zero orphan .clusterPreviewContainer nodes leaked into viewDiv
            expect(orphanContainersInViewDiv).toBe(0);
            // 3. Every single stacked marker (7/7) exposed & clickable (RC-3 + RC-4)
            expect(renderedItems.length).toBe(7);
            expect(clickableOpenedCount).toBe(7);
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
            HTMLCanvasElement.prototype.toDataURL = origToDataURL;
            container.onClose();
            parentEl.remove();
        }
    });

    it('RC-4: clicking an identical-coordinate stacked cluster (7 / 18 / 50 pins) does not blindly force max-zoom spiderfy and exposes all stacked pins interactively', async () => {
        const { container, parentEl } = makeTestMapContainer({
            showClusterPreview: true,
        });
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.getContext = vi.fn(() => ({
            clearRect: vi.fn(),
            fillRect: vi.fn(),
            strokeRect: vi.fn(),
            fillText: vi.fn(),
            measureText: vi.fn(() => ({ width: 10 })),
            save: vi.fn(),
            restore: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            closePath: vi.fn(),
            stroke: vi.fn(),
            fill: vi.fn(),
            arc: vi.fn(),
            rect: vi.fn(),
            clip: vi.fn(),
            scale: vi.fn(),
            translate: vi.fn(),
            setLineDash: vi.fn(),
            fillStyle: '',
            strokeStyle: '',
            font: '',
            textAlign: 'left',
            textBaseline: 'alphabetic',
        })) as any;
        HTMLCanvasElement.prototype.toDataURL = vi.fn(
            () => 'data:image/png;base64,',
        );
        try {
            Object.defineProperty(container.display.mapDiv, 'clientWidth', {
                value: 1280,
                configurable: true,
            });
            Object.defineProperty(container.display.mapDiv, 'clientHeight', {
                value: 800,
                configurable: true,
            });
            await container.createMap();

            const { allMarkers, embalenhleStack } =
                buildStackedVaultMarkers(500);
            expect(allMarkers).toHaveLength(500);

            const clusterGroupOpts =
                (container.display.clusterGroup as any)?.clusterOptions ??
                (container.display.clusterGroup as any)?.options ??
                {};

            // Build the 7-pin identical-coordinate cluster event and fire clusterclick
            const childLeafletMarkers = embalenhleStack.map((fm) => {
                const m = leaflet.marker(fm.location, {
                    icon: leaflet.divIcon({
                        html: `<span>${fm.extraName}</span>`,
                    }),
                });
                (m as any)._mvFileMarker = fm;
                (m as any)._mvLayer = fm;
                fm.geoLayers.set(container.containerId, m);
                container.display.layers.add(fm);
                return m;
            });

            const zoomToBoundsSpy = vi.fn();
            const spiderfySpy = vi.fn();
            const fakeCluster = {
                getAllChildMarkers: () => childLeafletMarkers,
                getChildCount: () => childLeafletMarkers.length,
                getLatLng: () =>
                    leaflet.latLng(EMBALENHLE_COORDS[0], EMBALENHLE_COORDS[1]),
                getBounds: () =>
                    leaflet.latLngBounds(
                        leaflet.latLng(
                            EMBALENHLE_COORDS[0],
                            EMBALENHLE_COORDS[1],
                        ),
                        leaflet.latLng(
                            EMBALENHLE_COORDS[0],
                            EMBALENHLE_COORDS[1],
                        ),
                    ),
                zoomToBounds: zoomToBoundsSpy,
                spiderfy: spiderfySpy,
                bindPopup: vi.fn().mockReturnThis(),
                openPopup: vi.fn().mockReturnThis(),
                closePopup: vi.fn().mockReturnThis(),
            };

            container.display.clusterGroup.fire('clusterclick', {
                layer: fakeCluster,
                propagatedFrom: fakeCluster,
                originalEvent: new MouseEvent('click'),
            } as any);

            const pickerNodes = document.body.querySelectorAll(
                '.mv-stacked-cluster-picker button, .mv-cluster-picker button, .mv-cluster-picker-item, .mv-cluster-list li, .leaflet-popup-content button, .leaflet-popup-content a, .leaflet-popup-content li',
            );

            console.info(
                `[RC-4 BASELINE] 500-marker clusterGroup options: zoomToBoundsOnClick=${String(clusterGroupOpts.zoomToBoundsOnClick ?? 'default(true)')}, spiderfyOnMaxZoom=${String(clusterGroupOpts.spiderfyOnMaxZoom ?? 'default(true)')}; clusterclick on 7-pin identical stack opened pickerNodes=${pickerNodes.length}`,
            );

            // On a fixed implementation, clicking an identical-coordinate stack must surface
            // an interactive picker/list for all 7 co-located markers (without blind max-zoom explosion)
            expect(zoomToBoundsSpy).not.toHaveBeenCalled();
            expect(spiderfySpy).not.toHaveBeenCalled();
            expect(pickerNodes.length).toBeGreaterThanOrEqual(7);
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
            HTMLCanvasElement.prototype.toDataURL = origToDataURL;
            container.onClose();
            parentEl.remove();
        }
    });
});
