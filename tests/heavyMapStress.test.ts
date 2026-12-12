import type {
    Feature,
    FeatureCollection,
    LineString,
    MultiPolygon,
    Polygon,
} from 'geojson';
import { App } from 'obsidian';
import type { ClusterPickerItem } from 'src/cartography/clusterPickerTypes';
import { type FillPatternType } from 'src/cartography/geojsonStyleResolver';
import {
    GEOJSON_GPU_LAYER_IDS,
    GEOJSON_GPU_SOURCE_IDS,
} from 'src/engine/geojsonGpuLayer';
import { OVERLAY_ANCHOR_LAYER_ID } from 'src/engine/mapEngine';
import { GPU_SOURCE_IDS } from 'src/engine/markerClusterGpuLayer';
import {
    ProceduralHatchLayer,
    triangulatePolygonWithHoles,
} from 'src/engine/proceduralHatchLayer';
import { FileMarker } from 'src/fileMarker';
import { GeoLatLng } from 'src/geo/latLng';
import { buildGeoJsonLayers, GeoJsonLayer } from 'src/geojsonLayer';
import { LayerCache } from 'src/layerCache';
import type MapViewPlugin from 'src/main';
import {
    DEFAULT_SETTINGS,
    type PluginSettings,
    type TileSource,
} from 'src/settings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockMapLibreFactory, makeApp, makeFile } from './testHelpers';

const { registerToLocationUpdatesMock, mapLibreFactory } = vi.hoisted(() => ({
    registerToLocationUpdatesMock: vi.fn(),
    mapLibreFactory: {
        current: null as ReturnType<typeof createMockMapLibreFactory> | null,
    },
}));

vi.mock('maplibre-gl', () => ({
    default: {
        Map: function MockMap(options: any) {
            if (!mapLibreFactory.current) {
                mapLibreFactory.current = createMockMapLibreFactory();
            }
            return mapLibreFactory.current.mapFactory(options);
        },
        addProtocol: vi.fn(),
        removeProtocol: vi.fn(),
    },
    addProtocol: vi.fn(),
    removeProtocol: vi.fn(),
}));
vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: vi.fn(),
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
        updateEntries() {}
        setVisible() {}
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
        destroy() {}
    },
}));
vi.mock('src/pinDropController', () => ({
    PinDropController: class {
        attachToMap() {}
        destroy() {}
        hasActiveSession() {
            return false;
        }
        shouldSuppressContextMenu() {
            return false;
        }
    },
}));
vi.mock('src/realTimeLocation', () => ({
    getAccuracyVisualStyle: vi.fn(() => ({
        color: '#2563eb',
        label: 'High',
        fillOpacity: 0.14,
    })),
    isSame: vi.fn(() => false),
    registerToLocationUpdates: registerToLocationUpdatesMock,
    unregisterLocationUpdates: vi.fn(),
}));

import { MapContainer } from 'src/mapContainer';

// ─── Secunda Production-Scale Synthetic Dataset Generators ────────────────────

const EMBALENHLE_COORDS: [number, number] = [-26.546, 29.081];
const SECUNDA_COORDS: [number, number] = [-26.505, 29.185];
const SYNFUELS_COORDS: [number, number] = [-26.52, 29.15];

function buildRegionalRingLatLngs(
    centerLat: number,
    centerLng: number,
    radiusKm: number,
    segments = 360,
): GeoLatLng[] {
    const latRad = (centerLat * Math.PI) / 180;
    const degPerKmLat = 1 / 111.32;
    const degPerKmLng = 1 / (111.32 * Math.cos(latRad));
    const pts: GeoLatLng[] = [];
    for (let i = 0; i <= segments; i++) {
        const theta = (i / segments) * 2 * Math.PI;
        const lat = centerLat + Math.sin(theta) * radiusKm * degPerKmLat;
        const lng = centerLng + Math.cos(theta) * radiusKm * degPerKmLng;
        pts.push(new GeoLatLng(lat, lng));
    }
    return pts;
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
        const lengthKm = 50 + (i % 4) * 50;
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
 * stacks of 7 (eMbalenhle), 18 (Secunda), and 250 (Synfuels Mega-Stack) with multi-icon/badge styles.
 */
function buildStackedVaultMarkers(total = 500): {
    allMarkers: FileMarker[];
    embalenhleStack: FileMarker[];
    secundaStack: FileMarker[];
    synfuelsStack: FileMarker[];
} {
    const shapes = ['circle', 'square', 'star', 'penta'] as const;
    const colors = ['#dc2626', '#2563eb', '#16a34a', '#d97706', '#7c3aed'];
    const icons = [
        'lucide:camera',
        'lucide:flame',
        'lucide:wind',
        'fa-industry',
        'fa-map-pin',
    ];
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
            const fm = new FileMarker(file, new GeoLatLng(lat, lng));
            fm.extraName = `${prefix} Note #${i + 1}`;
            fm.tags = ['#secunda', `#${prefix.toLowerCase()}`];
            fm.icon = {
                shape: shapes[i % shapes.length],
                markerColor: colors[i % colors.length],
                iconColor: '#ffffff',
                icon: icons[i % icons.length],
            };
            fm.badgeOptions = [
                {
                    badge: String((i % 9) + 1),
                    textColor: '#ffffff',
                    backColor: colors[(i + 1) % colors.length],
                },
            ];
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
        250,
    );

    const remaining = Math.max(0, total - allMarkers.length);
    for (let i = 0; i < remaining; i++) {
        const lat = -26.7 + ((i * 37) % 1000) * 0.00035;
        const lng = 28.95 + ((i * 73) % 1000) * 0.0004;
        const file = makeFile(`1. Projects/Secunda/Notes/Site-${i + 1}.md`);
        const fm = new FileMarker(file, new GeoLatLng(lat, lng));
        fm.extraName = `Highveld Site #${i + 1}`;
        fm.icon = {
            shape: shapes[i % shapes.length],
            markerColor: colors[i % colors.length],
            iconColor: '#ffffff',
            icon: icons[i % icons.length],
        };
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
        for (const part of cls.split(/\s+/).filter(Boolean)) {
            el.classList.remove(part);
        }
        return el;
    };
    anyEl.hasClass = (cls: string) => el.classList.contains(cls);
    anyEl.setCssProps = (props: Record<string, string>) => {
        for (const [k, v] of Object.entries(props)) {
            el.style.setProperty(k, v);
        }
        return el;
    };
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
    anyEl.createEl = (
        tag: string,
        opts?: string | { cls?: string; text?: string },
    ) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        if (typeof opts === 'string' && opts) (child as any).addClass(opts);
        else if (opts && typeof opts === 'object') {
            if (opts.cls) (child as any).addClass(opts.cls);
            if (opts.text) child.textContent = opts.text;
        }
        el.appendChild(child);
        return child;
    };
    anyEl.createSpan = (opts?: string | { cls?: string; text?: string }) =>
        anyEl.createEl('span', opts);
    return el;
}

function makeMockCanvas2dContext() {
    return {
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
        quadraticCurveTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        rect: vi.fn(),
        clip: vi.fn(),
        scale: vi.fn(),
        translate: vi.fn(),
        rotate: vi.fn(),
        setTransform: vi.fn(),
        setLineDash: vi.fn(),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(Math.max(4, w * h * 4)),
        })),
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    };
}

async function openStressMapContainer(
    settingsOverrides: Partial<PluginSettings> = {},
) {
    const app = new App();
    (app.workspace as any).on = vi.fn(() => ({}));
    (app.workspace as any).offref = vi.fn();
    (app.workspace as any).getLeaf = vi.fn(() => ({
        openFile: vi.fn(async () => undefined),
    }));
    const layerCache = new LayerCache();
    const pluginStub = {
        app,
        registerMapContainer: vi.fn(),
        layerCache,
        waitForInitialization: vi.fn(async () => undefined),
        displayRulesCache: {
            runOn: vi.fn().mockReturnValue([undefined, {}, []]),
            getDefaults: vi
                .fn()
                .mockReturnValue([
                    { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
                    {},
                ]),
        },
    } as any;

    const parentEl = attachObsidianDomHelpers(document.createElement('div'));
    document.body.appendChild(parentEl);
    const settings: PluginSettings = {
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

    await container.onOpen();
    Object.defineProperty(container.display.mapDiv, 'clientWidth', {
        value: 1280,
        configurable: true,
    });
    Object.defineProperty(container.display.mapDiv, 'clientHeight', {
        value: 800,
        configurable: true,
    });
    const harness = mapLibreFactory.current!.getLatestHarness()!;
    return { app, pluginStub, parentEl, container, harness };
}

function toPickerItems(markers: FileMarker[]): ClusterPickerItem[] {
    return markers.map((fm) => ({
        id: fm.id,
        markerId: fm.id,
        title: fm.extraName || fm.file.basename,
        subtitle: fm.file.path,
        tags: fm.tags ?? [],
        color: fm.icon?.markerColor ?? '#2563eb',
        location: fm.location,
        fileMarker: fm,
        geoLayer: fm,
    }));
}

// ─── Heavy Stress Benchmark Suite (Pure-WebGL Secunda Vault Scale) ────────────

describe('Heavy Map Stress Harness (Pure-WebGL Secunda Vault Scale)', () => {
    let origGetContext: typeof HTMLCanvasElement.prototype.getContext;
    let origToDataURL: typeof HTMLCanvasElement.prototype.toDataURL;

    beforeEach(() => {
        mapLibreFactory.current = createMockMapLibreFactory();
        origGetContext = HTMLCanvasElement.prototype.getContext;
        origToDataURL = HTMLCanvasElement.prototype.toDataURL;
        HTMLCanvasElement.prototype.getContext = vi.fn(() =>
            makeMockCanvas2dContext(),
        ) as any;
        HTMLCanvasElement.prototype.toDataURL = vi.fn(
            () => 'data:image/png;base64,MOCK_SPRITE',
        );
    });

    afterEach(() => {
        HTMLCanvasElement.prototype.getContext = origGetContext;
        HTMLCanvasElement.prototype.toDataURL = origToDataURL;
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('sanity-checks synthetic Secunda production dataset dimensions (350 MultiPolygons / ~100k vertices, 20 hatched, 128 flow polylines, 500 markers)', () => {
        const { collection: polys, totalVertices } =
            buildComplexMultiPolygons();
        const hatched = buildHatchedPolygons();
        const flows = buildFlowPolylines();
        const { allMarkers, embalenhleStack, secundaStack, synfuelsStack } =
            buildStackedVaultMarkers(500);

        expect(polys.features).toHaveLength(350);
        expect(totalVertices).toBeGreaterThanOrEqual(100_000);
        expect(hatched.features).toHaveLength(20);
        expect(flows.features).toHaveLength(128);
        expect(allMarkers).toHaveLength(500);
        expect(embalenhleStack).toHaveLength(7);
        expect(secundaStack).toHaveLength(18);
        expect(synfuelsStack).toHaveLength(250);
    });

    it('RC-1: GeoJsonGpuLayer partitions 128 flow-decorated regional polylines (50/100/200 km rings + 125 pipelines) cleanly into GPU line + flow sources with zero SVG DOM nodes', async () => {
        const { container, parentEl, harness } = await openStressMapContainer();
        try {
            const flows = buildFlowPolylines(128);
            const flowLayer = new GeoJsonLayer(
                makeFile('1. Projects/Secunda/flow_corridors_128.geojson'),
            );
            flowLayer.geojson = flows;
            flowLayer.sourceType = 'geojson';

            const t0 = performance.now();
            container.updateMapLayers([flowLayer]);
            const elapsedMs = performance.now() - t0;

            const lineSrc = harness.sources.get(GEOJSON_GPU_SOURCE_IDS.LINES);
            // 128 polylines: 41 with flow-direction='both' emit a companion 180° arrow-only feature -> 169 total
            expect(lineSrc?.data?.features?.length).toBe(169);
            const flowFeatures = (lineSrc?.data?.features ?? []).filter(
                (f: any) => f?.properties?._mvHasArrows === true,
            );
            expect(flowFeatures.length).toBe(169);
            expect(
                container.display.mapDiv.querySelectorAll('svg path').length,
            ).toBe(0);
            expect(elapsedMs).toBeLessThan(250);
        } finally {
            container.onClose();
            parentEl.remove();
        }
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

        const settingsWithExclude: PluginSettings = {
            ...structuredClone(DEFAULT_SETTINGS),
            excludedGeoJsonPaths: ['_sources/'],
        };

        const layers = await buildGeoJsonLayers(
            [rawCadastre, rawArchive, curatedOverlay],
            settingsWithExclude,
            app,
            plugin,
        );

        expect(Array.isArray(DEFAULT_SETTINGS.excludedGeoJsonPaths)).toBe(true);
        expect(DEFAULT_SETTINGS.excludedGeoJsonPaths).toEqual([]);
        expect(layers).toHaveLength(1);
        expect(layers[0].file.path).toBe(curatedOverlay.path);
    });

    it('RC-2b: partitions 350 complex MultiPolygons (~100k vertices) + 20 hatched polygons on GPU with ProceduralHatchLayer triangulation and zero SVG vector paths', async () => {
        const { container, parentEl, harness } = await openStressMapContainer();
        try {
            const { collection: multiPolys, totalVertices } =
                buildComplexMultiPolygons(350);
            const hatchedPolys = buildHatchedPolygons(20);
            expect(totalVertices).toBeGreaterThanOrEqual(100_000);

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

            const polySrc = harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POLYS);
            expect(polySrc?.data?.features?.length).toBe(370);
            expect(
                container.display.mapDiv.querySelectorAll('svg path').length,
            ).toBe(0);

            // Independently verify ProceduralHatchLayer earcut triangulation across all 20 hatched polygons
            const hatchLayer = new ProceduralHatchLayer();
            let totalTriangles = 0;
            for (const feat of hatchedPolys.features) {
                const tri = triangulatePolygonWithHoles(
                    feat.geometry.coordinates,
                );
                expect(tri.vertices.length).toBeGreaterThan(0);
                expect(tri.indices.length).toBeGreaterThan(0);
                expect(tri.indices.length % 3).toBe(0);
                totalTriangles += tri.indices.length / 3;
            }
            expect(totalTriangles).toBeGreaterThanOrEqual(20 * 20);
            expect(hatchLayer.id).toBeTruthy();
            expect(renderMs).toBeLessThan(800);
        } finally {
            container.onClose();
            parentEl.remove();
        }
    });

    it('RC-3 & RC-4: identical-coordinate stacks (7 eMbalenhle, 18 Secunda, 250 Synfuels) expose every pin interactively in ClusterPickerPopup with zero orphan overlays', async () => {
        const { container, parentEl } = await openStressMapContainer({
            showClusterPreview: true,
        });
        try {
            const { allMarkers, embalenhleStack, secundaStack, synfuelsStack } =
                buildStackedVaultMarkers(500);
            container.updateMapLayers(allMarkers);

            const goToMarkerSpy = vi
                .spyOn(container, 'goToMarker')
                .mockResolvedValue(undefined);

            // 1. 7-pin eMbalenhle stack: all 7/7 exposed and clickable
            container.openClusterPicker(
                toPickerItems(embalenhleStack),
                new GeoLatLng(EMBALENHLE_COORDS[0], EMBALENHLE_COORDS[1]),
            );
            const items7 = Array.from(
                container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-item',
                ),
            );
            expect(items7).toHaveLength(7);

            // Re-open between clicks because selecting an item closes the picker
            let clickedCount = 0;
            for (let idx = 0; idx < embalenhleStack.length; idx++) {
                container.openClusterPicker(
                    toPickerItems(embalenhleStack),
                    new GeoLatLng(EMBALENHLE_COORDS[0], EMBALENHLE_COORDS[1]),
                );
                const btns = container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-item',
                );
                const before = goToMarkerSpy.mock.calls.length;
                (btns[idx] as HTMLButtonElement).click();
                if (goToMarkerSpy.mock.calls.length > before) {
                    clickedCount++;
                }
            }
            expect(clickedCount).toBe(7);

            // 2. 18-pin Secunda stack: exposes all 18 + search input
            container.openClusterPicker(
                toPickerItems(secundaStack),
                new GeoLatLng(SECUNDA_COORDS[0], SECUNDA_COORDS[1]),
            );
            expect(
                container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-item',
                ),
            ).toHaveLength(18);
            expect(
                container.display.viewDiv.querySelector(
                    '.mv-cluster-picker-search',
                ),
            ).not.toBeNull();

            // 3. 250-pin Synfuels mega-stack: mounts all 250 cleanly, still <= 1 overlay
            container.openClusterPicker(
                toPickerItems(synfuelsStack),
                new GeoLatLng(SYNFUELS_COORDS[0], SYNFUELS_COORDS[1]),
            );
            expect(
                container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-item',
                ),
            ).toHaveLength(250);
            expect(
                container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-overlay',
                ),
            ).toHaveLength(1);
            expect(
                container.display.viewDiv.querySelectorAll(
                    '.clusterPreviewContainer',
                ),
            ).toHaveLength(0);

            container.closeClusterPicker();
            expect(
                container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-overlay',
                ),
            ).toHaveLength(0);
        } finally {
            container.onClose();
            parentEl.remove();
        }
    });

    it('preserves all GPU overlays, multi-icon sprites, and single WebGL context across rapid Satellite / OSM / PMTiles Vector / Hybrid / Dark-Mode live basemap switches', async () => {
        const multiBasemaps: TileSource[] = [
            {
                name: 'OSM Standard',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                currentMode: 'auto',
                type: 'raster',
                styleCategory: 'light',
            },
            {
                name: 'Esri Satellite',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                currentMode: 'auto',
                type: 'raster',
                styleCategory: 'satellite',
            },
            {
                name: 'Protomaps Vector',
                urlLight: 'opfs://secunda.pmtiles',
                currentMode: 'auto',
                type: 'pmtiles',
                vectorFlavor: 'light',
            },
            {
                name: 'Hybrid Satellite + Vector',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                hybridLabelStyleUrl:
                    'https://tiles.openfreemap.org/styles/bright',
                currentMode: 'auto',
                type: 'raster',
                styleCategory: 'satellite',
            },
        ];

        const { container, pluginStub, parentEl, harness } =
            await openStressMapContainer({
                mapSources: multiBasemaps,
            });
        try {
            const { collection: multiPolys } = buildComplexMultiPolygons(50);
            const hatchedPolys = buildHatchedPolygons(10);
            const flows = buildFlowPolylines(20);
            const { allMarkers } = buildStackedVaultMarkers(300);

            const polyLayer = new GeoJsonLayer(
                makeFile('Secunda/cadastre.geojson'),
            );
            polyLayer.geojson = multiPolys;
            polyLayer.sourceType = 'geojson';

            const hatchLayer = new GeoJsonLayer(
                makeFile('Secunda/plumes.geojson'),
            );
            hatchLayer.geojson = hatchedPolys;
            hatchLayer.sourceType = 'geojson';

            const flowLayer = new GeoJsonLayer(
                makeFile('Secunda/flows.geojson'),
            );
            flowLayer.geojson = flows;
            flowLayer.sourceType = 'geojson';

            const allLoaded = [polyLayer, hatchLayer, flowLayer, ...allMarkers];
            for (const l of allLoaded) {
                pluginStub.layerCache.add(l);
            }
            container.updateMapLayers(allLoaded);

            const initialHarnessCount =
                mapLibreFactory.current!.harnesses.length;
            expect(
                harness.sources.get(GPU_SOURCE_IDS.MARKERS)?.data?.features
                    ?.length,
            ).toBe(300);
            expect(
                harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POLYS)?.data
                    ?.features?.length,
            ).toBe(60);

            // Rapidly cycle OSM -> Satellite -> PMTiles Vector -> Hybrid -> Dark Mode -> OSM
            const sequence = [1, 2, 3, 0, 3, 1, 2, 0];
            for (let i = 0; i < sequence.length; i++) {
                const sourceIdx = sequence[i];
                await container.internalSetViewState({
                    ...container.state,
                    chosenMapSource: sourceIdx,
                });
                if (sourceIdx === 3) {
                    container.setHybridOverlayOpacity(0.5 + (i % 4) * 0.1);
                }
                if (i % 2 === 1) {
                    container.settings.chosenMapMode =
                        container.settings.chosenMapMode === 'dark'
                            ? 'light'
                            : 'dark';
                    container.onMapModeChange();
                }
                await Promise.resolve();
            }

            // ZERO leaked WebGL contexts (all live switches stayed on the single persistent MapEngine)
            expect(mapLibreFactory.current!.harnesses.length).toBe(
                initialHarnessCount,
            );
            expect(harness.removed).toBe(false);

            // Overlay anchor + GeoJSON + Marker sources survive every single basemap swap intact
            expect(harness.layers.has(OVERLAY_ANCHOR_LAYER_ID)).toBe(true);
            expect(harness.layers.has(GEOJSON_GPU_LAYER_IDS.POLYS_FILL)).toBe(
                true,
            );
            expect(
                harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POLYS)?.data
                    ?.features?.length,
            ).toBe(60);
            expect(
                harness.sources.get(GEOJSON_GPU_SOURCE_IDS.LINES)?.data
                    ?.features?.length,
            ).toBeGreaterThanOrEqual(20);
            expect(
                harness.sources.get(GPU_SOURCE_IDS.MARKERS)?.data?.features
                    ?.length,
            ).toBe(300);
        } finally {
            container.onClose();
            parentEl.remove();
        }
    });
});
