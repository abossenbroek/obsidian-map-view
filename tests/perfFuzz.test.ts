import type {
    Feature,
    FeatureCollection,
    Geometry,
    GeometryCollection,
    LineString,
    Polygon,
} from 'geojson';
import { App } from 'obsidian';
import type { ClusterPickerItem } from 'src/cartography/clusterPickerTypes';
import { resolveFeatureStyle } from 'src/cartography/geojsonStyleResolver';
import { countGeoJsonVertices } from 'src/cartography/layerSummary';
import {
    buildSemanticClusterSpec,
    buildSemanticClusterSvg,
} from 'src/cartography/semanticClusters';
import { DisplayRulesCache } from 'src/displayRulesCache';
import {
    flattenRenderableFeatures,
    GEOJSON_GPU_LAYER_IDS,
    GEOJSON_GPU_SOURCE_IDS,
    sanitizeGeoJsonGeometry,
    selectEdgeLabelAnchorLngLat,
} from 'src/engine/geojsonGpuLayer';
import {
    applyGeoJsonDiffToCollection,
    OVERLAY_ANCHOR_LAYER_ID,
} from 'src/engine/mapEngine';
import { GPU_SOURCE_IDS } from 'src/engine/markerClusterGpuLayer';
import {
    ProceduralHatchLayer,
    triangulatePolygonWithHoles,
} from 'src/engine/proceduralHatchLayer';
import { addEdgesToMarkers, FileMarker } from 'src/fileMarker';
import { GeoLatLng } from 'src/geo/latLng';
import { extractFirstFiniteGeoJsonCoord, GeoJsonLayer } from 'src/geojsonLayer';
import { SpriteAtlas } from 'src/icons/spriteAtlas';
import { LayerCache } from 'src/layerCache';
import {
    checkTagPatternMatch,
    type PinSpriteSpec,
    sanitizeCssColor,
} from 'src/markerIcons';
import { Query } from 'src/query';
import * as regex from 'src/regex';
import {
    DEFAULT_SETTINGS,
    type DisplayRule,
    type PluginSettings,
    type TileSource,
} from 'src/settings';
import { UrlConvertor } from 'src/urlConvertor';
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

// ─── Deterministic Seeded PRNG (mulberry32) ──────────────────────────────────

function mulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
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
        for (const p of cls.split(/\s+/).filter(Boolean)) el.classList.add(p);
        return el;
    };
    anyEl.addClasses = (clss: string[]) => {
        el.classList.add(...clss);
        return el;
    };
    anyEl.removeClass = (cls: string) => {
        for (const p of cls.split(/\s+/).filter(Boolean))
            el.classList.remove(p);
        return el;
    };
    anyEl.removeClasses = (clss: string[]) => {
        el.classList.remove(...clss);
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

async function openFuzzMapContainer(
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
    Object.defineProperty(container.display.viewDiv, 'clientWidth', {
        value: 1280,
        configurable: true,
    });
    Object.defineProperty(container.display.viewDiv, 'clientHeight', {
        value: 800,
        configurable: true,
    });
    const harness = mapLibreFactory.current!.getLatestHarness()!;
    return { app, pluginStub, parentEl, container, harness };
}

// ═════════════════════════════════════════════════════════════════════════════
// 7-Surface Adversarial Performance & Robustness Fuzz Suite (Pure-WebGL v7.0)
// ═════════════════════════════════════════════════════════════════════════════

describe('7-Surface Adversarial Performance Fuzzer (Pure-WebGL Surfaces 1–7)', () => {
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

    // ── Surface 1: Pathological & Malformed GeoJSON, ProceduralHatchLayer & GeoJsonGpuLayer Fuzzer ──
    describe('Surface 1: Pathological & Malformed GeoJSON, ProceduralHatchLayer & GeoJsonGpuLayer Fuzzer', () => {
        it('survives deeply nested (depth 3,500) and cyclic GeometryCollections without stack overflow', () => {
            let geom: Geometry = {
                type: 'Point',
                coordinates: [29.15, -26.52],
            };
            for (let i = 0; i < 3_500; i++) {
                geom = {
                    type: 'GeometryCollection',
                    geometries: [geom],
                } as GeometryCollection;
            }
            const t0 = performance.now();
            const vertices = countGeoJsonVertices(geom);
            const firstCoord = extractFirstFiniteGeoJsonCoord(geom);
            const sanitizedDeep = sanitizeGeoJsonGeometry(geom);
            const elapsedMs = performance.now() - t0;

            expect(vertices).toBe(1);
            expect(firstCoord?.lat).toBeCloseTo(-26.52, 5);
            expect(firstCoord?.lng).toBeCloseTo(29.15, 5);
            // Deeply nested beyond MAX_GEOMETRY_DEPTH is truncated safely without throwing
            expect(
                sanitizedDeep === null || typeof sanitizedDeep === 'object',
            ).toBe(true);
            expect(elapsedMs).toBeLessThan(150);

            // Cyclic GeometryCollection must terminate immediately via visited set
            const cyclic: GeometryCollection = {
                type: 'GeometryCollection',
                geometries: [{ type: 'Point', coordinates: [29.15, -26.52] }],
            };
            cyclic.geometries.push(cyclic);
            expect(countGeoJsonVertices(cyclic)).toBe(1);
            expect(extractFirstFiniteGeoJsonCoord(cyclic)?.lat).toBeCloseTo(
                -26.52,
                5,
            );
            expect(() => sanitizeGeoJsonGeometry(cyclic)).not.toThrow();
        });

        it('counts 100k-vertex polygon, triangulates holes, and partitions through GeoJsonGpuLayer within budget', () => {
            const ring: number[][] = [];
            for (let i = 0; i < 100_000; i++) {
                const a = (i / 100_000) * Math.PI * 2;
                ring.push([
                    29.15 + Math.cos(a) * 0.1,
                    -26.52 + Math.sin(a) * 0.1,
                ]);
            }
            ring.push([...ring[0]]);
            const poly: Feature<Polygon> = {
                type: 'Feature',
                properties: {
                    name: 'Giant 100k Polygon',
                    'fill-pattern': 'diagonal-ne',
                    'fill-pattern-color': '#dc2626',
                },
                geometry: { type: 'Polygon', coordinates: [ring] },
            };

            const t0 = performance.now();
            const count = countGeoJsonVertices(poly);
            const anchor = extractFirstFiniteGeoJsonCoord(poly.geometry);
            const flat = flattenRenderableFeatures(poly);
            const elapsedMs = performance.now() - t0;

            expect(count).toBe(100_001);
            expect(anchor).not.toBeNull();
            expect(flat).toHaveLength(1);
            expect(elapsedMs).toBeLessThan(200);

            // ProceduralHatchLayer triangulation on polygon with hole + degenerate inputs
            const outer = [
                [29.1, -26.5],
                [29.2, -26.5],
                [29.2, -26.6],
                [29.1, -26.6],
                [29.1, -26.5],
            ];
            const hole = [
                [29.13, -26.53],
                [29.17, -26.53],
                [29.17, -26.57],
                [29.13, -26.57],
                [29.13, -26.53],
            ];
            const tri = triangulatePolygonWithHoles([outer, hole]);
            expect(tri.vertices.length).toBeGreaterThan(0);
            expect(tri.indices.length % 3).toBe(0);
            expect(tri.indices.length).toBeGreaterThan(0);

            // Degenerate / empty / NaN rings must never throw or emit NaN vertices
            for (const badCoords of [
                [],
                [[]],
                [[[29.1, -26.5]]],
                [
                    [
                        [NaN, Infinity],
                        [29.1, -26.5],
                        [29.2, -26.6],
                    ],
                ],
            ]) {
                const res = triangulatePolygonWithHoles(badCoords as any);
                for (let i = 0; i < res.vertices.length; i++) {
                    expect(Number.isFinite(res.vertices[i])).toBe(true);
                }
            }
            const hatchLayer = new ProceduralHatchLayer();
            expect(hatchLayer.type).toBe('custom');
        });

        it('never emits NaN/Infinity or crashes on degenerate rings, NaN/Infinity coords, antimeridian ±180°, and giant XSS properties in GeoJsonGpuLayer', async () => {
            const { container, parentEl, harness } =
                await openFuzzMapContainer();
            try {
                const rng = mulberry32(0x5ec0da1);
                const giant = 'A'.repeat(100_000);
                const xssPayloads = [
                    'red; background:url(javascript:alert(1))',
                    'expression(alert(1))',
                    '<script>alert(1)</script>',
                    '" onmouseover="alert(1)',
                    '#ff0000\x00;evil',
                    'rgb(999, 999, 999)',
                    'diagonal-ne',
                    'crosshatch',
                    'not-a-pattern',
                    giant,
                    '1 '.repeat(50_000),
                ];

                expect(sanitizeCssColor(giant)).toBe('');

                const badAnchor = selectEdgeLabelAnchorLngLat(
                    [
                        [NaN, -26.5],
                        [Infinity, -26.5],
                        [180, -26.5],
                        [-180, -26.5],
                    ],
                    'NE',
                );
                if (badAnchor) {
                    expect(Number.isFinite(badAnchor[0])).toBe(true);
                    expect(Number.isFinite(badAnchor[1])).toBe(true);
                }

                const features: Feature[] = [
                    {
                        type: 'Feature',
                        properties: { name: 'Empty ring' },
                        geometry: { type: 'Polygon', coordinates: [[]] },
                    },
                    {
                        type: 'Feature',
                        properties: { name: '1-vert ring' },
                        geometry: {
                            type: 'Polygon',
                            coordinates: [[[29.1, -26.5]]],
                        },
                    },
                    {
                        type: 'Feature',
                        properties: { name: 'NaN point' },
                        geometry: {
                            type: 'Point',
                            coordinates: [NaN, Infinity],
                        },
                    },
                    {
                        type: 'Feature',
                        properties: {
                            name: 'Antimeridian line',
                            'flow-direction': 'forward',
                        },
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [179.9, -26.5],
                                [-179.9, -26.5],
                            ],
                        },
                    },
                ];

                const t0 = performance.now();
                for (let i = 0; i < 150; i++) {
                    const pick = () =>
                        xssPayloads[Math.floor(rng() * xssPayloads.length)];
                    const feat: Feature<Polygon> = {
                        type: 'Feature',
                        properties: {
                            name: pick().slice(0, 64),
                            stroke: pick(),
                            fill: pick(),
                            'stroke-dasharray': pick(),
                            'fill-pattern': pick(),
                            'fill-pattern-color': pick(),
                            'fill-pattern-spacing':
                                rng() < 0.2 ? NaN : (rng() - 0.5) * 1000,
                            'fill-pattern-opacity':
                                rng() < 0.2 ? Infinity : rng() * 3 - 1,
                            'edge-label': pick().slice(0, 64),
                        },
                        geometry: {
                            type: 'Polygon',
                            coordinates: [
                                [
                                    [29.1, -26.5],
                                    [29.2, -26.5],
                                    [29.2, -26.6],
                                    [29.1, -26.5],
                                ],
                            ],
                        },
                    };
                    const resolved = resolveFeatureStyle(feat);
                    expect(resolved.strokeColor).not.toMatch(
                        /<script|javascript:|expression\(/i,
                    );
                    features.push(feat);
                }

                const layer = new GeoJsonLayer(
                    makeFile('Fuzz/malformed_and_xss.geojson'),
                );
                layer.geojson = { type: 'FeatureCollection', features };
                layer.sourceType = 'geojson';

                expect(() => container.updateMapLayers([layer])).not.toThrow();
                const elapsedMs = performance.now() - t0;

                // Valid polygons + antimeridian line survived into GPU sources; NaN point dropped cleanly
                expect(
                    harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POLYS)?.data
                        ?.features?.length,
                ).toBe(150);
                expect(
                    harness.sources.get(GEOJSON_GPU_SOURCE_IDS.LINES)?.data
                        ?.features?.length,
                ).toBe(1);
                expect(
                    harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POINTS)?.data
                        ?.features?.length ?? 0,
                ).toBe(0);
                expect(elapsedMs).toBeLessThan(350);
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });

    // ── Surface 2: Query, Display-Rule & Regex ReDoS Fuzzer ─────────────────
    describe('Surface 2: Query, Display-Rule & Regex ReDoS Fuzzer', () => {
        it('evaluates 100 overlapping display rules x 5,000 markers (500k evals) within budget', () => {
            const app = new App();
            const rng = mulberry32(0x20260002);
            const rules: DisplayRule[] = [
                {
                    query: '',
                    iconDetails: {
                        prefix: 'fas',
                        icon: 'fa-circle',
                        markerColor: 'blue',
                    },
                    pathOptions: { color: '#2563eb' },
                    preset: true,
                },
            ];
            for (let r = 0; r < 99; r++) {
                const mod = r % 3;
                const q =
                    mod === 0
                        ? `tag:#zone-${r % 20}*`
                        : mod === 1
                          ? `path:"Secunda/Sector-${r % 15}"`
                          : `tag:#zone-${r % 10} AND NOT tag:#archived`;
                rules.push({
                    query: q,
                    iconDetails: { markerColor: r % 2 === 0 ? 'red' : 'green' },
                    pathOptions: { color: '#dc2626' },
                    preset: false,
                });
            }

            const cache = new DisplayRulesCache(app);
            cache.build(rules);

            const markers: FileMarker[] = [];
            for (let i = 0; i < 5_000; i++) {
                const sector = Math.floor(rng() * 20);
                const file = makeFile(
                    `1. Projects/Secunda/Sector-${sector}/Note-${i}.md`,
                );
                const fm = new FileMarker(
                    file,
                    new GeoLatLng(-26.5 - rng() * 0.2, 29.0 + rng() * 0.2),
                );
                fm.tags = [
                    `#zone-${i % 25}`,
                    i % 7 === 0 ? '#archived' : '#active',
                ];
                markers.push(fm);
            }

            const t0 = performance.now();
            let hits = 0;
            for (const fm of markers) {
                const [icon] = cache.runOn(fm);
                if (icon.markerColor === 'red' || icon.markerColor === 'green')
                    hits++;
            }
            const elapsedMs = performance.now() - t0;
            expect(hits).toBeGreaterThan(0);
            expect(elapsedMs).toBeLessThan(1_500);
        });

        it('rejects/completes catastrophic ReDoS payloads across regex.ts, wildcard tags, Query, and UrlConvertor under 25ms each', () => {
            const app = new App();
            const unclosedBackslashes = '\\'.repeat(28) + 'x';

            const tRegex0 = performance.now();
            for (const clause of [
                `path:"${unclosedBackslashes}`,
                `linkedto:"${unclosedBackslashes}`,
                `linkedfrom:"${unclosedBackslashes}`,
                `name:"${unclosedBackslashes}`,
                `heading:"${unclosedBackslashes}`,
            ]) {
                clause.match(regex.PATH_QUERY_WITH_HEADER);
                clause.match(regex.LINKEDTO_QUERY_WITH_HEADER);
                clause.match(regex.LINKEDFROM_QUERY_WITH_HEADER);
                clause.match(regex.NAME_QUERY_WITH_HEADER);
                clause.match(regex.HEADING_QUERY_WITH_HEADER);
                clause.match(regex.QUOTED_OR_NOT_QUOTED_PATH);
                clause.match(regex.QUOTED_OR_NOT_QUOTED_LINKEDTO);
                clause.match(regex.QUOTED_OR_NOT_QUOTED_LINKEDFROM);
            }
            expect(performance.now() - tRegex0).toBeLessThan(25);

            const evilWildcard = `#${'*a'.repeat(18)}*b`;
            const evilTags = [`#${'a'.repeat(40)}c`];
            const tWild0 = performance.now();
            const wildResult = checkTagPatternMatch(evilWildcard, evilTags);
            expect(wildResult).toBe(false);
            expect(performance.now() - tWild0).toBeLessThan(25);

            const tQ0 = performance.now();
            try {
                new Query(app, `[prop:"${'a'.repeat(30_000)}`);
            } catch {
                // expected parse error
            }
            expect(performance.now() - tQ0).toBeLessThan(30);

            const bigNote =
                '---\ntitle: Test\n---\n' +
                '\n---\nlocation: not-coords\n'.repeat(1_500) +
                '\n---\n';
            const tFm0 = performance.now();
            bigNote.match(regex.FRONT_MATTER_LOCATION);
            bigNote.match(regex.FRONT_MATTER_LOCATION_V2);
            bigNote.match(regex.FRONT_MATTER_LOCATION_V3);
            expect(performance.now() - tFm0).toBeLessThan(30);

            const convertor = new UrlConvertor(
                app,
                structuredClone(DEFAULT_SETTINGS),
            );
            const tUrl0 = performance.now();
            convertor.parseLocationFromUrl('1'.repeat(30_000));
            convertor.parseLocationFromUrl('['.repeat(30_000));
            convertor.parseLocationFromUrl(
                'https://www.openstreetmap.org/' + 'a'.repeat(30_000),
            );
            expect(performance.now() - tUrl0).toBeLessThan(50);
        });

        it('handles 100 seeded nested boolean RPN queries without uncaught runtime failures', () => {
            const { app } = makeApp({ frontmatter: { status: 'active' } });
            const rng = mulberry32(0xbeef22);
            const clauses = [
                'tag:#secunda',
                'tag:#plume*',
                'path:"Secunda"',
                'name:"Gate"',
                'geom:polygon',
                '[status:active]',
            ];
            const sampleFm = new FileMarker(
                makeFile('Secunda/Gate-1.md'),
                new GeoLatLng(-26.52, 29.15),
            );
            sampleFm.tags = ['#secunda', '#plume/so2'];

            const t0 = performance.now();
            for (let i = 0; i < 100; i++) {
                let expr = clauses[Math.floor(rng() * clauses.length)];
                const depth = 1 + Math.floor(rng() * 5);
                for (let d = 0; d < depth; d++) {
                    const op = rng() < 0.5 ? 'AND' : 'OR';
                    const rhs = clauses[Math.floor(rng() * clauses.length)];
                    const neg = rng() < 0.25 ? 'NOT ' : '';
                    expr = `(${expr} ${op} ${neg}${rhs})`;
                }
                const q = new Query(app, expr);
                expect(typeof q.testLayer(sampleFm)).toBe('boolean');
            }
            expect(performance.now() - t0).toBeLessThan(150);
        });
    });

    // ── Surface 3: GPU Link-Edge & Hover feature-state Churn (O(deg(v))) ────
    describe('Surface 3: GPU Link-Edge & Hover feature-state Churn (O(deg(v)))', () => {
        it('rebuilds 500 markers with 10,000 cross-note edges on GPU and executes 200 hover feature-state storms in O(deg(v))', async () => {
            const { app, container, parentEl, harness } =
                await openFuzzMapContainer();
            try {
                container.state.showLinks = true;
                const rng = mulberry32(0x11c40003);

                const markerCount = 500;
                const markers: FileMarker[] = [];
                const fileByPath = new Map<
                    string,
                    ReturnType<typeof makeFile>
                >();
                for (let i = 0; i < markerCount; i++) {
                    const f = makeFile(`Graph/Node-${i}.md`);
                    fileByPath.set(f.path, f);
                    const fm = new FileMarker(
                        f,
                        new GeoLatLng(
                            -26.5 + (i % 25) * 0.01,
                            29.0 + Math.floor(i / 25) * 0.01,
                        ),
                    );
                    markers.push(fm);
                }

                // 500 nodes x 20 outgoing links each = 10,000 cross-note links
                const linksByPath = new Map<
                    string,
                    Array<{ link: string; displayText: string }>
                >();
                for (let i = 0; i < markerCount; i++) {
                    const links: Array<{
                        link: string;
                        displayText: string;
                    }> = [];
                    for (let e = 0; e < 20; e++) {
                        const targetIdx = (i + 1 + e * 7) % markerCount;
                        links.push({
                            link: `Node-${targetIdx}`,
                            displayText: `Node-${targetIdx}`,
                        });
                    }
                    linksByPath.set(markers[i].file.path, links);
                }
                (app.metadataCache as any).getFileCache = (f: {
                    path: string;
                }) => ({
                    links: linksByPath.get(f.path) ?? [],
                    frontmatterLinks: [] as Array<{
                        link: string;
                        displayText: string;
                    }>,
                });
                (app.metadataCache as any).getFirstLinkpathDest = (
                    link: string,
                ) => fileByPath.get(`Graph/${link}.md`) ?? null;

                const tBuild0 = performance.now();
                addEdgesToMarkers(markers, app, true);
                const firstBuildMs = performance.now() - tBuild0;

                // Second rebuild exercises edge-clearing path cleanly
                const tRebuild0 = performance.now();
                addEdgesToMarkers(markers, app, true);
                const rebuildMs = performance.now() - tRebuild0;

                container.updateMapLayers(markers);
                const linkSrc = harness.sources.get(GPU_SOURCE_IDS.LINKS);
                expect(linkSrc?.data?.features?.length).toBeGreaterThanOrEqual(
                    5_000,
                );

                // 200 rapid GPU hover feature-state churn cycles (O(deg(v)) per toggle)
                const markersGpu = container.display.markersGpu!;
                const tHover0 = performance.now();
                for (let i = 0; i < 200; i++) {
                    const target = markers[Math.floor(rng() * markers.length)];
                    markersGpu.setHoveredMarker(target.id);
                    markersGpu.setHoveredMarker(null);
                }
                const hoverMs = performance.now() - tHover0;

                expect(firstBuildMs).toBeLessThan(500);
                expect(rebuildMs).toBeLessThan(500);
                expect(hoverMs).toBeLessThan(350);
                // Zero lingering hovered feature states after clear
                for (const st of harness.featureStates.values()) {
                    expect(Boolean(st.hover)).toBe(false);
                }
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });

    // ── Surface 4: Semantic Donut Cluster & Multi-Icon/Badge SpriteAtlas Fuzzer ──
    describe('Surface 4: Semantic Donut Cluster & Multi-Icon/Badge SpriteAtlas Fuzzer', () => {
        it('fuzzes Semantic Donut clusters (50x 5,000-child), SpriteAtlas across all shapes/colors/1-4 badges/Lucide+fa icons, and 50 zoom/pan storms', async () => {
            // 1. 50x 5,000-child semantic donut cluster spec + SVG generation
            const palette = [
                '#dc2626',
                '#2563eb',
                '#16a34a',
                '#d97706',
                '#7c3aed',
            ];
            const fiveThousandMarkers = Array.from(
                { length: 5_000 },
                (_, i) => ({ color: palette[i % palette.length] }),
            );

            const tCluster0 = performance.now();
            for (let i = 0; i < 50; i++) {
                const spec = buildSemanticClusterSpec(fiveThousandMarkers);
                expect(spec.totalCount).toBe(5_000);
                expect(spec.slices.length).toBeGreaterThanOrEqual(1);
                expect(spec.slices.length).toBeLessThanOrEqual(5);
                const svg = buildSemanticClusterSvg(
                    spec.slices,
                    spec.totalCount,
                    spec.sizePx,
                );
                expect(svg).toContain('<svg');
                expect(svg).not.toContain('<script');
            }
            expect(performance.now() - tCluster0).toBeLessThan(200);

            // 2. Multi-Icon & Multi-Badge SpriteAtlas fuzz (all shapes, colors, 1–4 badges, Lucide + fa-*)
            const atlas = new SpriteAtlas({ maxSprites: 64, pixelRatio: 2 });
            const shapes: Array<NonNullable<PinSpriteSpec['shape']>> = [
                'circle',
                'square',
                'star',
                'penta',
                'simple-circle',
            ];
            const colors = [
                'red',
                'blue',
                'green-dark',
                'orange',
                'purple',
                '#0ea5e9',
                '#f43f5e',
                'javascript:alert(1)',
            ];
            const icons = [
                'lucide:camera',
                'lucide:flame',
                'lucide:wind',
                'lucide:map-pin',
                'fa-industry',
                'fa-binoculars',
                'fa-circle',
                '',
            ];
            const rng = mulberry32(0x4a71a504);

            const tAtlas0 = performance.now();
            for (let i = 0; i < 160; i++) {
                const badgeCount = i % 5; // 0..4 badges
                const badges: NonNullable<PinSpriteSpec['badges']> = [];
                for (let b = 0; b < badgeCount; b++) {
                    badges.push({
                        badge: b === 0 ? '★' : String(b + 1),
                        textColor: '#ffffff',
                        backColor: colors[(i + b) % colors.length],
                    });
                }
                const spec: PinSpriteSpec = {
                    shape: shapes[Math.floor(rng() * shapes.length)],
                    markerColor: colors[Math.floor(rng() * colors.length)],
                    iconColor: i % 3 === 0 ? '#111827' : '#ffffff',
                    icon: icons[Math.floor(rng() * icons.length)],
                    badges,
                };
                const entry = atlas.getOrCreatePinSprite(spec);
                expect(entry.id).toBeTruthy();
                expect(entry.image.width).toBeGreaterThan(0);
                expect(entry.image.height).toBeGreaterThan(0);
                // LRU cache capacity invariant strictly upheld
                expect(atlas.size).toBeLessThanOrEqual(atlas.capacity);
            }
            expect(performance.now() - tAtlas0).toBeLessThan(300);

            // 3. 50 rapid zoom/pan camera storms on MapContainer keeping ongoingChanges >= 0
            const { container, parentEl, harness } =
                await openFuzzMapContainer();
            try {
                const tZoom0 = performance.now();
                for (let i = 0; i < 50; i++) {
                    harness.emit('movestart');
                    harness.emit('zoomstart');
                    container.display.engine!.setView(
                        new GeoLatLng(
                            -26.52 + (i % 5) * 0.01,
                            29.15 + (i % 7) * 0.01,
                        ),
                        10 + (i % 8),
                        { animate: false },
                    );
                    harness.emit('zoomend');
                    harness.emit('moveend');
                }
                // Unbalanced end events must never drive ongoingChanges negative
                harness.emit('zoomend');
                harness.emit('moveend');
                expect(container.ongoingChanges).toBeGreaterThanOrEqual(0);
                expect(performance.now() - tZoom0).toBeLessThan(400);
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });

    // ── Surface 5: Vault-Edit Burst + Incremental updateData() + LayerCache Churn ──
    describe('Surface 5: Vault-Edit Burst + Incremental updateData() + LayerCache Churn', () => {
        it('handles 200 rapid create/modify/delete/rename bursts, incremental GeoJSON diffs, and zero empty-bucket leaks', async () => {
            const { container, parentEl } = await openFuzzMapContainer();
            try {
                const cache = new LayerCache(undefined, ['_sources/']);
                const rng = mulberry32(0x55a1705);

                const activePaths = new Set<string>();
                const t0 = performance.now();
                for (let step = 0; step < 200; step++) {
                    const op = rng();
                    const idx = Math.floor(rng() * 40);
                    const filePath = `Burst/Note-${idx}.md`;
                    if (op < 0.45) {
                        cache.deleteAllFromFile(filePath);
                        const f = makeFile(filePath);
                        const fm = new FileMarker(
                            f,
                            new GeoLatLng(
                                -26.5 - rng() * 0.1,
                                29.1 + rng() * 0.1,
                            ),
                        );
                        fm.extraName = `Note ${idx} rev ${step}`;
                        cache.add(fm);
                        if (step % 11 === 0) cache.add(fm);
                        activePaths.add(filePath);
                    } else if (op < 0.75) {
                        cache.deleteAllFromFile(filePath);
                        cache.delete(`non-existent-id-${step}`);
                        activePaths.delete(filePath);
                    } else {
                        const geoPath = `Burst/Overlay-${idx}.geojson`;
                        const gf = makeFile(geoPath);
                        const gl = new GeoJsonLayer(gf);
                        gl.geojson = {
                            type: 'FeatureCollection',
                            features: [
                                {
                                    type: 'Feature',
                                    properties: { name: `O-${idx}` },
                                    geometry: {
                                        type: 'Point',
                                        coordinates: [29.15, -26.52],
                                    },
                                },
                            ],
                        };
                        gl.sourceType = 'geojson';
                        cache.add(gl);
                        cache.renameFile(
                            geoPath,
                            `Burst/_sources/Overlay-${idx}.geojson`,
                        );
                    }

                    if (step % 10 === 0) {
                        container.updateMapLayers(cache.layers);
                    }
                }
                const elapsedMs = performance.now() - t0;

                // Incremental updateData diff parity check over 100 steps
                const collection: FeatureCollection = {
                    type: 'FeatureCollection',
                    features: [],
                };
                for (let s = 0; s < 100; s++) {
                    const id = `feat-${s % 25}`;
                    if (s % 4 === 0) {
                        applyGeoJsonDiffToCollection(collection, {
                            remove: [id],
                        });
                    } else {
                        const geometry = {
                            type: 'Point' as const,
                            coordinates: [29.1 + s * 0.001, -26.5],
                        };
                        const exists = collection.features.some(
                            (f) => f.id === id,
                        );
                        if (exists) {
                            applyGeoJsonDiffToCollection(collection, {
                                update: [
                                    {
                                        id,
                                        newGeometry: geometry,
                                        addOrUpdateProperties: [
                                            { key: 'rev', value: s },
                                        ],
                                    },
                                ],
                            });
                        } else {
                            applyGeoJsonDiffToCollection(collection, {
                                add: [
                                    {
                                        type: 'Feature',
                                        id,
                                        geometry,
                                        properties: { rev: s },
                                    },
                                ],
                            });
                        }
                    }
                }
                const uniqueIds = new Set(
                    collection.features.map((f) => String(f.id)),
                );
                expect(uniqueIds.size).toBe(collection.features.length);

                // Delete all remaining files and verify zero empty-array key leaks in layersByFilePath
                for (const p of Array.from(activePaths)) {
                    cache.deleteAllFromFile(p);
                }
                expect(cache.size).toBe(0);
                const internalBuckets = (cache as any)
                    .layersByFilePath as Record<string, unknown[]>;
                expect(Object.keys(internalBuckets).length).toBe(0);
                expect(elapsedMs).toBeLessThan(800);
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });

    // ── Surface 6: ClusterPickerPopup 1/7/18/250-Pin Stack Churn + mXSS Safety ──
    describe('Surface 6: ClusterPickerPopup 1/7/18/250-Pin Stack Churn + mXSS Safety', () => {
        it('handles 50 randomized open/click/Esc/move sequences across 1, 7, 18, and 250-pin stacks with zero orphan mounts and strict mXSS safety', async () => {
            const { container, parentEl, harness } = await openFuzzMapContainer(
                { showClusterPreview: true },
            );
            try {
                const goToSpy = vi
                    .spyOn(container, 'goToMarker')
                    .mockResolvedValue(undefined);
                const rng = mulberry32(0x6c105e6);

                const buildStackItems = (
                    count: number,
                    label: string,
                    injectXss = false,
                ): ClusterPickerItem[] => {
                    const items: ClusterPickerItem[] = [];
                    for (let i = 0; i < count; i++) {
                        const fm = new FileMarker(
                            makeFile(`Stacks/${label}-${i + 1}.md`),
                            new GeoLatLng(-26.546, 29.081),
                        );
                        fm.extraName =
                            injectXss && i === 0
                                ? `<img src=x onerror=alert(1)><script>window.__xss=1</script>${label}`
                                : `${label} Pin #${i + 1}`;
                        fm.tags = [
                            '#secunda',
                            injectXss && i === 0
                                ? '#<svg/onload=alert(1)>'
                                : `#grp-${i % 4}`,
                        ];
                        container.display.layers.add(fm);
                        items.push({
                            id: fm.id,
                            markerId: fm.id,
                            title: fm.extraName,
                            subtitle: fm.file.path,
                            tags: fm.tags,
                            color: '#dc2626',
                            location: fm.location,
                            fileMarker: fm,
                            geoLayer: fm,
                        });
                    }
                    return items;
                };

                const stacks = [
                    buildStackItems(1, 'Single', true),
                    buildStackItems(7, 'eMbalenhle', true),
                    buildStackItems(18, 'Secunda'),
                    buildStackItems(250, 'Synfuels-Mega'),
                ];
                const stackCoord = new GeoLatLng(-26.546, 29.081);

                // Benchmark opening the 250-pin stack specifically
                const t250 = performance.now();
                container.openClusterPicker(stacks[3], stackCoord);
                const open250Ms = performance.now() - t250;
                const buttons250 = container.display.viewDiv.querySelectorAll(
                    '.mv-cluster-picker-item',
                );
                expect(buttons250.length).toBe(250);
                expect(
                    container.display.viewDiv.querySelector(
                        '.mv-cluster-picker-search',
                    ),
                ).not.toBeNull();
                expect(open250Ms).toBeLessThan(350);

                // mXSS safety on hostile stack payloads: zero injected <script>, <img>, or onerror attrs
                container.openClusterPicker(stacks[1], stackCoord);
                expect(
                    container.display.viewDiv.querySelectorAll(
                        '.mv-cluster-picker-overlay script, .mv-cluster-picker-overlay img[onerror]',
                    ).length,
                ).toBe(0);
                expect((window as any).__xss).toBeUndefined();

                // 50 randomized churn steps: open, click item, Esc, map movestart, close
                for (let step = 0; step < 50; step++) {
                    const target = stacks[Math.floor(rng() * stacks.length)];
                    const action = rng();
                    if (action < 0.5) {
                        container.openClusterPicker(target, stackCoord);
                        if (rng() < 0.5) {
                            const firstBtn =
                                container.display.viewDiv.querySelector(
                                    '.mv-cluster-picker-item',
                                ) as HTMLButtonElement | null;
                            firstBtn?.click();
                        }
                    } else if (action < 0.72) {
                        document.dispatchEvent(
                            new KeyboardEvent('keydown', { key: 'Escape' }),
                        );
                    } else if (action < 0.88) {
                        harness.emit('movestart');
                    } else {
                        container.closeClusterPicker();
                    }

                    // Invariant: NEVER more than 1 mounted cluster picker overlay at any instant
                    expect(
                        container.display.viewDiv.querySelectorAll(
                            '.mv-cluster-picker-overlay',
                        ).length,
                    ).toBeLessThanOrEqual(1);
                    expect(
                        container.display.viewDiv.querySelectorAll(
                            '.clusterPreviewContainer',
                        ).length,
                    ).toBe(0);
                }

                // Final Escape leaves 0 mounted cluster pickers
                document.dispatchEvent(
                    new KeyboardEvent('keydown', { key: 'Escape' }),
                );
                expect(
                    container.display.viewDiv.querySelectorAll(
                        '.mv-cluster-picker-overlay',
                    ).length,
                ).toBe(0);
                expect(goToSpy.mock.calls.length).toBeGreaterThan(0);
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });

    // ── Surface 7: Multi-Layer + Rapid Live Basemap Switching Fuzzer ─────────
    describe('Surface 7: Multi-Layer + Rapid Satellite / OSM / PMTiles / Hybrid / Dark-Mode Live Basemap Switching Fuzzer', () => {
        it('survives 40 seeded live basemap, hybrid-opacity, dark-mode, and layer-visibility switches with 0 dropped overlays, 0 dropped sprites, and 0 leaked contexts', async () => {
            const basemaps: TileSource[] = [
                {
                    name: 'OSM Raster',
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
                    name: 'PMTiles Vector',
                    urlLight: 'opfs://highveld.pmtiles',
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
                await openFuzzMapContainer({ mapSources: basemaps });
            try {
                // Mount multi-layer cartography: hatched polygons + flow lines + 40 multi-icon markers
                const polyLayer = new GeoJsonLayer(
                    makeFile('Secunda/zones.geojson'),
                );
                polyLayer.geojson = {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            properties: {
                                name: 'SO2 Plume',
                                'fill-pattern': 'crosshatch',
                                'fill-pattern-color': '#dc2626',
                            },
                            geometry: {
                                type: 'Polygon',
                                coordinates: [
                                    [
                                        [29.1, -26.5],
                                        [29.2, -26.5],
                                        [29.2, -26.6],
                                        [29.1, -26.6],
                                        [29.1, -26.5],
                                    ],
                                ],
                            },
                        },
                    ],
                };
                polyLayer.sourceType = 'geojson';

                const flowLayer = new GeoJsonLayer(
                    makeFile('Secunda/pipelines.geojson'),
                );
                const flowLine: Feature<LineString> = {
                    type: 'Feature',
                    properties: {
                        name: 'Coal Conveyor',
                        'flow-direction': 'forward',
                        stroke: '#2563eb',
                    },
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [29.12, -26.52],
                            [29.18, -26.54],
                        ],
                    },
                };
                flowLayer.geojson = {
                    type: 'FeatureCollection',
                    features: [flowLine],
                };
                flowLayer.sourceType = 'geojson';

                const markers: FileMarker[] = [];
                const shapes: Array<'circle' | 'square' | 'star' | 'penta'> = [
                    'circle',
                    'square',
                    'star',
                    'penta',
                ];
                for (let i = 0; i < 40; i++) {
                    const fm = new FileMarker(
                        makeFile(`Secunda/Pin-${i}.md`),
                        new GeoLatLng(-26.5 - i * 0.002, 29.1 + i * 0.002),
                    );
                    fm.icon = {
                        shape: shapes[i % shapes.length],
                        markerColor: i % 2 === 0 ? '#dc2626' : '#2563eb',
                        iconColor: '#ffffff',
                        icon: i % 2 === 0 ? 'lucide:camera' : 'fa-industry',
                    };
                    markers.push(fm);
                }

                const allLoaded = [polyLayer, flowLayer, ...markers];
                for (const l of allLoaded) {
                    pluginStub.layerCache.add(l);
                }
                container.updateMapLayers(allLoaded);
                const initialHarnessCount =
                    mapLibreFactory.current!.harnesses.length;
                const initialSpriteIds = Array.from(harness.images.keys());
                expect(initialSpriteIds.length).toBeGreaterThan(0);

                const rng = mulberry32(0x7ba5e007);
                const t0 = performance.now();
                for (let step = 0; step < 40; step++) {
                    const nextBasemapIdx = Math.floor(rng() * basemaps.length);
                    await container.internalSetViewState({
                        ...container.state,
                        chosenMapSource: nextBasemapIdx,
                    });
                    if (nextBasemapIdx === 3) {
                        container.setHybridOverlayOpacity(
                            Number((0.2 + rng() * 0.8).toFixed(2)),
                        );
                    }
                    if (rng() < 0.4) {
                        container.settings.chosenMapMode =
                            container.settings.chosenMapMode === 'dark'
                                ? 'light'
                                : 'dark';
                        container.onMapModeChange();
                    }
                    // Every step keeps the single WebGL context & overlay anchor alive
                    expect(mapLibreFactory.current!.harnesses.length).toBe(
                        initialHarnessCount,
                    );
                    expect(harness.layers.has(OVERLAY_ANCHOR_LAYER_ID)).toBe(
                        true,
                    );
                    expect(
                        harness.layers.has(GEOJSON_GPU_LAYER_IDS.POLYS_FILL),
                    ).toBe(true);
                }
                const elapsedMs = performance.now() - t0;

                // Zero dropped overlays, zero dropped sprites, zero leaked contexts
                expect(harness.removed).toBe(false);
                expect(mapLibreFactory.current!.harnesses.length).toBe(
                    initialHarnessCount,
                );
                expect(
                    harness.sources.get(GEOJSON_GPU_SOURCE_IDS.POLYS)?.data
                        ?.features?.length,
                ).toBe(1);
                expect(
                    harness.sources.get(GEOJSON_GPU_SOURCE_IDS.LINES)?.data
                        ?.features?.length,
                ).toBe(1);
                expect(
                    harness.sources.get(GPU_SOURCE_IDS.MARKERS)?.data?.features
                        ?.length,
                ).toBe(40);
                for (const spriteId of initialSpriteIds) {
                    expect(harness.images.has(spriteId)).toBe(true);
                }
                expect(elapsedMs).toBeLessThan(1_000);
            } finally {
                container.onClose();
                parentEl.remove();
            }
        });
    });
});
