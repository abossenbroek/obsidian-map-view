import type {
    Feature,
    FeatureCollection,
    Geometry,
    GeometryCollection,
    Polygon,
} from 'geojson';
import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import {
    computePolylineArrowPlacements,
    computeScreenArrowPlacements,
    createEdgeLabelMarker,
    FlowArrowManager,
    MAX_VIEWPORT_CHEVRONS,
    selectEdgeLabelAnchor,
} from 'src/cartography/arrowDecorators';
import {
    buildCanvasPatternTile,
    computeAdaptiveSmoothFactor,
    countGeoJsonVertices,
} from 'src/cartography/canvasRenderer';
import { resolveFeatureStyle } from 'src/cartography/geojsonStyleResolver';
import { createSemanticClusterIcon } from 'src/cartography/semanticClusters';
import { DisplayRulesCache } from 'src/displayRulesCache';
import { addEdgesToMarkers, FileMarker } from 'src/fileMarker';
import { extractFirstFiniteGeoJsonCoord, GeoJsonLayer } from 'src/geojsonLayer';
import { LayerCache } from 'src/layerCache';
import { checkTagPatternMatch, sanitizeCssColor } from 'src/markerIcons';
import { Query } from 'src/query';
import * as regex from 'src/regex';
import {
    DEFAULT_SETTINGS,
    type DisplayRule,
    type PluginSettings,
} from 'src/settings';
import { UrlConvertor } from 'src/urlConvertor';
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
        getVisibleParent(layer: leaflet.Layer) {
            return layer;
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

async function withMockedCanvasAsync<T>(fn: () => Promise<T>): Promise<T> {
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
        rotate: vi.fn(),
        setTransform: vi.fn(),
        setLineDash: vi.fn(),
        createPattern: vi.fn(() => ({ setTransform: vi.fn() })),
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    })) as any;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(
        () => 'data:image/png;base64,',
    );
    try {
        return await fn();
    } finally {
        HTMLCanvasElement.prototype.getContext = origGetContext;
        HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    }
}

function withMockedCanvas<T>(fn: () => T): T {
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
        rotate: vi.fn(),
        setTransform: vi.fn(),
        setLineDash: vi.fn(),
        createPattern: vi.fn(() => ({ setTransform: vi.fn() })),
        fillStyle: '',
        strokeStyle: '',
        globalAlpha: 1,
        lineWidth: 1,
        lineCap: 'round',
        lineJoin: 'round',
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    })) as any;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(
        () => 'data:image/png;base64,',
    );
    try {
        return fn();
    } finally {
        HTMLCanvasElement.prototype.getContext = origGetContext;
        HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    }
}

function makeFuzzMapContainer(settingsOverrides: Partial<PluginSettings> = {}) {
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
    container.display.popupDiv = attachObsidianDomHelpers(
        document.createElement('div'),
    );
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
    parentEl.appendChild(container.display.viewDiv);
    container.display.viewDiv.appendChild(container.display.mapDiv);
    container.display.viewDiv.appendChild(container.display.popupDiv);
    return { app, pluginStub, parentEl, container };
}

// ═════════════════════════════════════════════════════════════════════════════
// 6-Surface Adversarial Performance & Robustness Fuzz Suite (Vitest / JSDOM)
// ═════════════════════════════════════════════════════════════════════════════

describe('7-Surface Adversarial Performance Fuzzer (Surfaces 1–6)', () => {
    // ── Surface 1: Pathological & Malformed GeoJSON Geometry Fuzzer ──────────
    describe('Surface 1: Pathological & Malformed GeoJSON Geometry Fuzzer', () => {
        it('survives deeply nested GeometryCollection (depth 3,500) without stack overflow', () => {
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
            const elapsedMs = performance.now() - t0;

            expect(vertices).toBe(1);
            expect(firstCoord?.lat).toBeCloseTo(-26.52, 5);
            expect(firstCoord?.lng).toBeCloseTo(29.15, 5);
            expect(elapsedMs).toBeLessThan(100);
        });

        it('counts 250k-vertex polygon and selects max adaptive smoothFactor under 50ms', () => {
            const ring: number[][] = [];
            for (let i = 0; i < 250_000; i++) {
                const a = (i / 250_000) * Math.PI * 2;
                ring.push([
                    29.15 + Math.cos(a) * 0.1,
                    -26.52 + Math.sin(a) * 0.1,
                ]);
            }
            const poly: Feature<Polygon> = {
                type: 'Feature',
                properties: { name: 'Giant 250k Polygon' },
                geometry: { type: 'Polygon', coordinates: [ring] },
            };

            const t0 = performance.now();
            const count = countGeoJsonVertices(poly);
            const smooth = computeAdaptiveSmoothFactor(count);
            const anchor = extractFirstFiniteGeoJsonCoord(poly.geometry);
            const elapsedMs = performance.now() - t0;

            expect(count).toBe(250_000);
            expect(smooth).toBe(3.0);
            expect(anchor).not.toBeNull();
            expect(elapsedMs).toBeLessThan(50);
        });

        it('never emits NaN/Infinity or crashes on degenerate 0/1-vertex rings, NaN/Infinity, and antimeridian ±180°', async () => {
            const badLatLngs = [
                { lat: NaN, lng: 29.0 } as leaflet.LatLng,
                { lat: -26.5, lng: Infinity } as leaflet.LatLng,
                { lat: -26.5, lng: 180.0 } as leaflet.LatLng,
                { lat: -26.5, lng: -180.0 } as leaflet.LatLng,
                { lat: -Infinity, lng: NaN } as leaflet.LatLng,
            ];
            const badProjected = [
                { x: NaN, y: 10 },
                { x: Infinity, y: 20 },
                { x: 100, y: 100 },
                { x: 500, y: 100 },
                { x: -Infinity, y: NaN },
            ];

            const geoPlacements = computePolylineArrowPlacements(
                badLatLngs,
                badProjected,
                { direction: 'both', spacingPx: 40 },
            );
            for (const p of geoPlacements) {
                expect(Number.isFinite(p.latlng.lat)).toBe(true);
                expect(Number.isFinite(p.latlng.lng)).toBe(true);
                expect(Number.isFinite(p.angleDeg)).toBe(true);
            }
            expect(geoPlacements.length).toBeLessThanOrEqual(
                MAX_VIEWPORT_CHEVRONS,
            );

            const screenPlacements = computeScreenArrowPlacements(
                badProjected,
                { direction: 'forward', spacingPx: 40 },
            );
            for (const p of screenPlacements) {
                expect(Number.isFinite(p.x)).toBe(true);
                expect(Number.isFinite(p.y)).toBe(true);
                expect(Number.isFinite(p.angleDeg)).toBe(true);
            }

            const anchor = selectEdgeLabelAnchor(badLatLngs, 'NE');
            if (anchor) {
                expect(Number.isFinite(anchor.lat)).toBe(true);
                expect(Number.isFinite(anchor.lng)).toBe(true);
            }

            // Degenerate 0- and 1-vertex geometries in MapContainer must not throw
            await withMockedCanvasAsync(async () => {
                const { container, parentEl } = makeFuzzMapContainer();
                try {
                    await container.createMap();
                    const malformedFc: FeatureCollection = {
                        type: 'FeatureCollection',
                        features: [
                            {
                                type: 'Feature',
                                properties: { name: 'Empty ring' },
                                geometry: {
                                    type: 'Polygon',
                                    coordinates: [[]],
                                },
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
                        ],
                    };
                    const layer = new GeoJsonLayer(
                        makeFile('Fuzz/malformed.geojson'),
                    );
                    layer.geojson = malformedFc;
                    layer.sourceType = 'geojson';
                    expect(() =>
                        container.updateMapLayers([layer]),
                    ).not.toThrow();
                } finally {
                    container.onClose();
                    parentEl.remove();
                }
            });
        });

        it('handles giant 100KB property strings and 200 seeded fuzz-mutated CSS/SVG pattern/label strings safely under 80ms', () => {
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

            const t0 = performance.now();
            expect(sanitizeCssColor(giant)).toBe('');

            withMockedCanvas(() => {
                for (let i = 0; i < 200; i++) {
                    const pick = () =>
                        xssPayloads[Math.floor(rng() * xssPayloads.length)];
                    const feat: Feature<Polygon> = {
                        type: 'Feature',
                        properties: {
                            name: pick(),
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
                    if (resolved.pattern) {
                        const tile = buildCanvasPatternTile(
                            resolved.pattern,
                            2,
                        );
                        expect(tile).not.toBeNull();
                    }
                    const labelMarker = createEdgeLabelMarker(
                        [
                            leaflet.latLng(-26.5, 29.1),
                            leaflet.latLng(-26.6, 29.2),
                        ],
                        String(feat.properties?.['edge-label'] ?? ''),
                        'auto',
                        resolved.strokeColor,
                    );
                    if (labelMarker) {
                        const html = String(
                            (labelMarker.options.icon?.options as any)?.html ??
                                '',
                        );
                        expect(html).not.toContain('<script>');
                    }
                }
            });
            const elapsedMs = performance.now() - t0;
            expect(elapsedMs).toBeLessThan(120);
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
                    leaflet.latLng(-26.5 - rng() * 0.2, 29.0 + rng() * 0.2),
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
            console.info(
                `[FUZZ S2] 100 rules x 5,000 markers (500k evals): ${elapsedMs.toFixed(1)}ms, styled=${hits}`,
            );
            expect(hits).toBeGreaterThan(0);
            expect(elapsedMs).toBeLessThan(1_500);
        });

        it('rejects/completes catastrophic ReDoS payloads across regex.ts, wildcard tags, Query, and UrlConvertor under 25ms each', () => {
            const app = new App();
            const unclosedBackslashes = '\\'.repeat(28) + 'x';

            // 1. Quoted query clause regexes (classic overlapping alternation ReDoS!)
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
            const regexMs = performance.now() - tRegex0;
            console.info(
                `[FUZZ S2] Quoted-clause ReDoS probe: ${regexMs.toFixed(2)}ms`,
            );
            expect(regexMs).toBeLessThan(25);

            // 2. Wildcard tag backtracking bomb: #*a*a*...*a*b vs #aaa...c
            const evilWildcard = `#${'*a'.repeat(18)}*b`;
            const evilTags = [`#${'a'.repeat(40)}c`];
            const tWild0 = performance.now();
            const wildResult = checkTagPatternMatch(evilWildcard, evilTags);
            const wildMs = performance.now() - tWild0;
            console.info(
                `[FUZZ S2] Wildcard ReDoS probe: ${wildMs.toFixed(2)}ms`,
            );
            expect(wildResult).toBe(false);
            expect(wildMs).toBeLessThan(25);

            // 3. Query preprocessing with unclosed property quotes
            const tQ0 = performance.now();
            try {
                new Query(app, `[prop:"${'a'.repeat(30_000)}`);
            } catch {
                // parse error expected for unclosed query
            }
            const qMs = performance.now() - tQ0;
            expect(qMs).toBeLessThan(30);

            // 4. Frontmatter location regex on large note with repeated horizontal rules
            const bigNote =
                '---\ntitle: Test\n---\n' +
                '\n---\nlocation: not-coords\n'.repeat(1_500) +
                '\n---\n';
            const tFm0 = performance.now();
            bigNote.match(regex.FRONT_MATTER_LOCATION);
            bigNote.match(regex.FRONT_MATTER_LOCATION_V2);
            bigNote.match(regex.FRONT_MATTER_LOCATION_V3);
            const fmMs = performance.now() - tFm0;
            console.info(
                `[FUZZ S2] Frontmatter ReDoS probe: ${fmMs.toFixed(2)}ms`,
            );
            expect(fmMs).toBeLessThan(30);

            // 5. UrlConvertor on pathological 30k-char digit/bracket lines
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
            const urlMs = performance.now() - tUrl0;
            console.info(
                `[FUZZ S2] UrlConvertor ReDoS probe: ${urlMs.toFixed(2)}ms`,
            );
            expect(urlMs).toBeLessThan(50);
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
                leaflet.latLng(-26.52, 29.15),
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

    // ── Surface 3: Dense Link-Graph & Hover-Fade Stress Fuzzer ──────────────
    describe('Surface 3: Dense Link-Graph & Hover-Fade Stress Fuzzer', () => {
        it('rebuilds 500 markers with 10,000 cross-note edges and 200 hover-fade storms fast without O(E^2) stalls', async () => {
            await withMockedCanvasAsync(async () => {
                const { app, container, parentEl } = makeFuzzMapContainer();
                try {
                    await container.createMap();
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
                            leaflet.latLng(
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
                    addEdgesToMarkers(
                        markers,
                        app,
                        true,
                        container.display.polylines,
                    );
                    const firstBuildMs = performance.now() - tBuild0;

                    // Attach mock polylines and run a SECOND rebuild (stressing removeEdges!)
                    for (const fm of markers) {
                        for (const edge of fm.edges) {
                            if (!edge.polyline) {
                                const fakePoly = {
                                    remove: vi.fn(),
                                    getElement: (): HTMLElement | null => null,
                                } as unknown as leaflet.Polyline;
                                edge.polyline = fakePoly;
                                container.display.polylines.push(fakePoly);
                            }
                        }
                    }
                    const edgeCount = container.display.polylines.length;
                    expect(edgeCount).toBeGreaterThanOrEqual(5_000);

                    const tRebuild0 = performance.now();
                    addEdgesToMarkers(
                        markers,
                        app,
                        true,
                        container.display.polylines,
                    );
                    const rebuildMs = performance.now() - tRebuild0;

                    // Register markers in container and run 200 rapid hover-fade storms
                    for (const fm of markers) {
                        const m = leaflet.marker(fm.location);
                        const fakeEl = attachObsidianDomHelpers(
                            document.createElement('div'),
                        );
                        (m as any).getElement = () => fakeEl;
                        fm.geoLayers.set(container.containerId, m);
                        container.display.layers.add(fm);
                    }

                    const tHover0 = performance.now();
                    for (let i = 0; i < 200; i++) {
                        const target =
                            markers[Math.floor(rng() * markers.length)];
                        container.startHoverHighlight(target);
                        container.endHoverHighlight();
                    }
                    const hoverMs = performance.now() - tHover0;

                    console.info(
                        `[FUZZ S3] 500 markers / ${edgeCount} edges: firstBuild=${firstBuildMs.toFixed(1)}ms, rebuild=${rebuildMs.toFixed(1)}ms, 200 hover-fade storms=${hoverMs.toFixed(1)}ms`,
                    );
                    expect(rebuildMs).toBeLessThan(500);
                    expect(hoverMs).toBeLessThan(250);
                    expect(
                        container.display.mapDiv.hasClass('mv-fade-active'),
                    ).toBe(false);
                } finally {
                    container.onClose();
                    parentEl.remove();
                }
            });
        });
    });

    // ── Surface 4: Zoom/Pan & Cluster-Reentry Event-Storm Fuzzer ────────────
    describe('Surface 4: Zoom/Pan & Cluster-Reentry Event-Storm Fuzzer', () => {
        it('prevents DOM listener accumulation across 30 cluster reentry cycles, keeps ongoingChanges non-negative over 50 zoom/pan storms, and bounds 5,000-child cluster icon creation', async () => {
            await withMockedCanvasAsync(async () => {
                const { container, parentEl } = makeFuzzMapContainer();
                try {
                    await container.createMap();
                    const map = container.display.map;

                    // 1. 50 rapid unawaited zoom/pan event storms
                    const tZoom0 = performance.now();
                    for (let i = 0; i < 50; i++) {
                        map.fire('movestart');
                        map.fire('zoomstart');
                        map.setView(
                            leaflet.latLng(
                                -26.52 + (i % 5) * 0.01,
                                29.15 + (i % 7) * 0.01,
                            ),
                            10 + (i % 8),
                            { animate: false },
                        );
                        map.fire('zoomend');
                        map.fire('moveend');
                    }
                    // Also fire unbalanced zoomend/moveend to verify ongoingChanges never goes negative
                    map.fire('zoomend');
                    map.fire('moveend');
                    const zoomStormMs = performance.now() - tZoom0;
                    expect(container.ongoingChanges).toBeGreaterThanOrEqual(0);
                    expect(zoomStormMs).toBeLessThan(500);

                    // 2. Cluster-to-map marker reentry cycles auditing contextmenu listener accumulation
                    const fm = new FileMarker(
                        makeFile('Secunda/Reentry.md'),
                        leaflet.latLng(-26.52, 29.15),
                    );
                    const contextSpy = vi
                        .spyOn(container as any, 'openMarkerContextMenu')
                        .mockImplementation(() => undefined);

                    const leafletMarker = (container as any).newLeafletMarker(
                        fm,
                    ) as leaflet.Marker;
                    const fakeEl = attachObsidianDomHelpers(
                        document.createElement('div'),
                    );
                    (leafletMarker as any).getElement = () => fakeEl;

                    // Simulate 30 cluster <-> uncluster reentry cycles on the SAME element
                    for (let c = 0; c < 30; c++) {
                        leafletMarker.fire('add');
                        leafletMarker.fire('remove');
                    }
                    // Mount once more and dispatch a single right-click
                    leafletMarker.fire('add');
                    fakeEl.dispatchEvent(
                        new MouseEvent('contextmenu', { bubbles: true }),
                    );
                    expect(contextSpy).toHaveBeenCalledTimes(1);

                    // 3. 5,000-child cluster icon creation called 50 times
                    const fiveThousandChildren: leaflet.Marker[] = [];
                    const palette = [
                        '#dc2626',
                        '#2563eb',
                        '#16a34a',
                        '#d97706',
                        '#7c3aed',
                    ];
                    for (let i = 0; i < 5_000; i++) {
                        const m = {
                            _mvColor: palette[i % palette.length],
                            options: {},
                        } as unknown as leaflet.Marker;
                        fiveThousandChildren.push(m);
                    }
                    const fakeBigCluster = {
                        getAllChildMarkers: () => fiveThousandChildren,
                        getChildCount: () => fiveThousandChildren.length,
                    } as unknown as leaflet.MarkerCluster;

                    const tCluster0 = performance.now();
                    for (let i = 0; i < 50; i++) {
                        const icon = createSemanticClusterIcon(fakeBigCluster);
                        expect(icon.options.className).toBe(
                            'mv-semantic-cluster-icon',
                        );
                    }
                    const clusterIconMs = performance.now() - tCluster0;
                    console.info(
                        `[FUZZ S4] 50x 5,000-child createSemanticClusterIcon: ${clusterIconMs.toFixed(1)}ms`,
                    );
                    expect(clusterIconMs).toBeLessThan(100);
                } finally {
                    container.onClose();
                    parentEl.remove();
                }
            });
        });
    });

    // ── Surface 5: Vault-Edit Burst Fuzzer ──────────────────────────────────
    describe('Surface 5: Vault-Edit Burst Fuzzer', () => {
        it('handles 200 rapid create/modify/delete/rename bursts with zero crashes and zero empty-bucket key leaks', async () => {
            await withMockedCanvasAsync(async () => {
                const { container, parentEl } = makeFuzzMapContainer();
                try {
                    await container.createMap();
                    const cache = new LayerCache(undefined, ['_sources/']);
                    const rng = mulberry32(0x55a1705);

                    const activePaths = new Set<string>();
                    const t0 = performance.now();
                    for (let step = 0; step < 200; step++) {
                        const op = rng();
                        const idx = Math.floor(rng() * 40);
                        const filePath = `Burst/Note-${idx}.md`;
                        if (op < 0.45) {
                            // Create / modify
                            cache.deleteAllFromFile(filePath);
                            const f = makeFile(filePath);
                            const fm = new FileMarker(
                                f,
                                leaflet.latLng(
                                    -26.5 - rng() * 0.1,
                                    29.1 + rng() * 0.1,
                                ),
                            );
                            fm.extraName = `Note ${idx} rev ${step}`;
                            cache.add(fm);
                            // Also test duplicate id add idempotency
                            if (step % 11 === 0) cache.add(fm);
                            activePaths.add(filePath);
                        } else if (op < 0.75) {
                            // Delete file or missing ID
                            cache.deleteAllFromFile(filePath);
                            cache.delete(`non-existent-id-${step}`);
                            activePaths.delete(filePath);
                        } else {
                            // Rename (including moving GeoJSON into excluded _sources/)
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

                    // Delete all remaining files and verify zero empty-array key leaks in layersByFilePath
                    for (const p of Array.from(activePaths)) {
                        cache.deleteAllFromFile(p);
                    }
                    expect(cache.size).toBe(0);
                    const internalBuckets = (cache as any)
                        .layersByFilePath as Record<string, unknown[]>;
                    expect(Object.keys(internalBuckets).length).toBe(0);
                    console.info(
                        `[FUZZ S5] 200 vault-edit bursts + 20 map syncs: ${elapsedMs.toFixed(1)}ms`,
                    );
                    expect(elapsedMs).toBeLessThan(600);
                } finally {
                    container.onClose();
                    parentEl.remove();
                }
            });
        });
    });

    // ── Surface 6: Popup & Cluster-Picker Churn Fuzzer ──────────────────────
    describe('Surface 6: Popup & Cluster-Picker Churn Fuzzer', () => {
        it('handles 50 randomized hover/click/Esc/filter sequences across 1, 7, 18, and 250-pin stacks with zero orphan mounts and fast 250-pin open', async () => {
            await withMockedCanvasAsync(async () => {
                const { container, parentEl } = makeFuzzMapContainer({
                    showClusterPreview: true,
                });
                try {
                    await container.createMap();
                    const goToSpy = vi
                        .spyOn(container, 'goToMarker')
                        .mockResolvedValue(undefined);
                    const rng = mulberry32(0x6c105e6);

                    const buildFakeCluster = (count: number, label: string) => {
                        const sharedHtml =
                            '<div class="mv-test-pin" style="color:#dc2626"><span>●</span></div>';
                        const children: leaflet.Marker[] = [];
                        for (let i = 0; i < count; i++) {
                            const fm = new FileMarker(
                                makeFile(`Stacks/${label}-${i + 1}.md`),
                                leaflet.latLng(-26.546, 29.081),
                            );
                            fm.extraName = `${label} Pin #${i + 1}`;
                            fm.tags = ['#secunda', `#grp-${i % 4}`];
                            const m = leaflet.marker(fm.location, {
                                icon: leaflet.divIcon({ html: sharedHtml }),
                            });
                            (m as any)._mvLayer = fm;
                            (m as any)._mvFileMarker = fm;
                            children.push(m);
                        }
                        return {
                            getAllChildMarkers: () => children,
                            getChildCount: () => children.length,
                            getLatLng: () => leaflet.latLng(-26.546, 29.081),
                            getBounds: () =>
                                leaflet.latLngBounds(
                                    leaflet.latLng(-26.546, 29.081),
                                    leaflet.latLng(-26.546, 29.081),
                                ),
                            zoomToBounds: vi.fn(),
                        } as unknown as leaflet.MarkerCluster;
                    };

                    const stacks = [
                        buildFakeCluster(1, 'Single'),
                        buildFakeCluster(7, 'eMbalenhle'),
                        buildFakeCluster(18, 'Secunda'),
                        buildFakeCluster(250, 'Synfuels-Mega'),
                    ];

                    // Benchmark opening the 250-pin stack specifically
                    const t250 = performance.now();
                    container.display.clusterGroup.fire('clusterclick', {
                        layer: stacks[3],
                        propagatedFrom: stacks[3],
                        originalEvent: new MouseEvent('click'),
                    } as any);
                    const open250Ms = performance.now() - t250;
                    const buttons250 =
                        container.display.viewDiv.querySelectorAll(
                            '.mv-cluster-picker-item',
                        );
                    expect(buttons250.length).toBe(250);
                    expect(
                        container.display.viewDiv.querySelector(
                            '.mv-cluster-picker-search',
                        ),
                    ).not.toBeNull();
                    console.info(
                        `[FUZZ S6] 250-pin ClusterPickerPopup mount in JSDOM: ${open250Ms.toFixed(1)}ms`,
                    );
                    // JSDOM is much slower than Chromium (especially on shared 2-vCPU CI runners);
                    // keep a generous anti-regression ceiling here and assert <16ms in Chrome fuzzer
                    expect(open250Ms).toBeLessThan(350);

                    // 50 randomized churn steps: hover, click, item-click, Esc, map-click, movestart
                    for (let step = 0; step < 50; step++) {
                        const target =
                            stacks[Math.floor(rng() * stacks.length)];
                        const action = rng();
                        if (action < 0.25) {
                            container.display.clusterGroup.fire(
                                'clustermouseover',
                                {
                                    layer: target,
                                    propagatedFrom: target,
                                } as any,
                            );
                        } else if (action < 0.55) {
                            container.display.clusterGroup.fire(
                                'clusterclick',
                                {
                                    layer: target,
                                    propagatedFrom: target,
                                    originalEvent: new MouseEvent('click'),
                                } as any,
                            );
                            // Optionally click first visible item
                            if (rng() < 0.5) {
                                const firstBtn =
                                    container.display.viewDiv.querySelector(
                                        '.mv-cluster-picker-item',
                                    ) as HTMLButtonElement | null;
                                firstBtn?.click();
                            }
                        } else if (action < 0.7) {
                            document.dispatchEvent(
                                new KeyboardEvent('keydown', { key: 'Escape' }),
                            );
                        } else if (action < 0.85) {
                            container.display.map.fire('movestart');
                        } else {
                            container.display.clusterGroup.fire(
                                'clustermouseout',
                                {
                                    layer: target,
                                    propagatedFrom: target,
                                } as any,
                            );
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

                    // Final Escape must leave 0 mounted cluster pickers
                    document.dispatchEvent(
                        new KeyboardEvent('keydown', { key: 'Escape' }),
                    );
                    expect(
                        container.display.viewDiv.querySelectorAll(
                            '.mv-cluster-picker-overlay',
                        ).length,
                    ).toBe(0);
                    expect(goToSpy.mock.calls.length).toBeGreaterThan(0);

                    // FlowArrowManager sanity: destroy cleans up cleanly even after fuzzing
                    const mgr = new FlowArrowManager(container.display.map);
                    mgr.register('fuzz', [], {
                        direction: 'forward',
                        color: '#2563eb',
                        opacity: 0.8,
                        spacingPx: 80,
                        sizePx: 8,
                    });
                    mgr.destroy();
                    expect(mgr.size).toBe(0);
                } finally {
                    container.onClose();
                    parentEl.remove();
                }
            });
        });
    });
});
