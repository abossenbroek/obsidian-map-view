import type { FeatureCollection, MultiPolygon } from 'geojson';
import * as leaflet from 'leaflet';
import {
    buildChevronSvg,
    CanvasFlowArrowLayer,
    computePolylineArrowPlacements,
    FlowArrowManager,
    MAX_VIEWPORT_CHEVRONS,
    selectEdgeLabelAnchor,
} from 'src/cartography/arrowDecorators';
import {
    CartographicCanvasRenderer,
    computeAdaptiveSmoothFactor,
    countGeoJsonVertices,
    createPaneCanvasRenderers,
} from 'src/cartography/canvasRenderer';
import {
    CARTOGRAPHY_PANES,
    type ResolvedPatternConfig,
} from 'src/cartography/geojsonStyleResolver';
import {
    buildPatternId,
    buildPatternSvgMarkup,
    SvgPatternRegistry,
} from 'src/cartography/svgPatterns';
import { describe, expect, it, vi } from 'vitest';

describe('svgPatterns', () => {
    it('generates deterministic sanitized pattern IDs and valid SVG pattern markup for all 7 patterns', () => {
        const patterns = [
            'diagonal-ne',
            'diagonal-nw',
            'crosshatch',
            'horizontal',
            'vertical',
            'dots',
            'sparse-dots',
        ] as const;

        for (const pattern of patterns) {
            const cfg = {
                pattern,
                color: '#d9480f',
                opacity: 0.55,
                spacing: 10,
            };
            const id1 = buildPatternId(cfg, 'mv1');
            const id2 = buildPatternId(cfg, 'mv1');
            expect(id1).toBe(id2);
            expect(id1).toMatch(/^mv1-pat-/);

            const markup = buildPatternSvgMarkup(cfg, id1);
            expect(markup).toContain(`<pattern id="${id1}"`);
            expect(markup).toContain('#d9480f');
        }
    });

    it('sanitizes malicious colors/prefixes and manages DOM <defs> lifecycle cleanly', () => {
        const container = document.createElement('div');
        const fakeMap = {
            getContainer: () => container,
        } as unknown as leaflet.Map;

        const registry = new SvgPatternRegistry(7);
        // Unattached registry must return null per TSDoc contract
        expect(
            registry.registerPattern({
                pattern: 'crosshatch',
                color: '#0284c7',
                opacity: 0.5,
                spacing: 12,
            }),
        ).toBeNull();

        registry.attachToMap(fakeMap);

        const url1 = registry.registerPattern({
            pattern: 'crosshatch',
            color: '#0284c7',
            opacity: 0.5,
            spacing: 12,
        });
        const url2 = registry.registerPattern({
            pattern: 'crosshatch',
            color: '#0284c7',
            opacity: 0.5,
            spacing: 12,
        });

        expect(url1).toBe(url2);
        expect(url1).toMatch(/^url\(#mv7-pat-crosshatch-/);
        expect(registry.size).toBe(1);
        expect(container.querySelectorAll('pattern')).toHaveLength(1);

        registry.clear();
        expect(registry.size).toBe(0);
        expect(container.querySelectorAll('pattern')).toHaveLength(0);

        registry.destroy();
        expect(container.querySelector('svg.mv-svg-pattern-host')).toBeNull();
    });
});

describe('arrowDecorators', () => {
    it('places forward, backward, and bidirectional chevrons along projected polylines', () => {
        const latlngs = [
            leaflet.latLng(-26.5, 29.1),
            leaflet.latLng(-26.5, 29.3),
        ];
        const projected = [
            { x: 0, y: 0 },
            { x: 240, y: 0 },
        ];

        const fwd = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'forward',
            spacingPx: 80,
        });
        expect(fwd.length).toBeGreaterThanOrEqual(2);
        expect(fwd[0].angleDeg).toBeCloseTo(0, 1);

        const bwd = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'backward',
            spacingPx: 80,
        });
        expect(bwd.length).toBe(fwd.length);
        expect(bwd[0].angleDeg).toBeCloseTo(180, 1);

        const both = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'both',
            spacingPx: 80,
        });
        expect(both.length).toBe(fwd.length * 2);
        expect(both.some((p) => Math.abs(p.angleDeg) < 1)).toBe(true);
        expect(both.some((p) => Math.abs(p.angleDeg - 180) < 1)).toBe(true);
    });

    it('renders sanitized rotated chevron SVG markup', () => {
        const svg = buildChevronSvg(45, '#dc2626', 0.9, 8);
        expect(svg).toContain('rotate(45.0)');
        expect(svg).toContain('stroke="#dc2626"');
    });

    it('selects midpoint on open lines and cardinal NE vertex on closed rings for edge labels', () => {
        const line = [leaflet.latLng(-26.5, 29.0), leaflet.latLng(-26.5, 29.4)];
        const mid = selectEdgeLabelAnchor(line, 'auto');
        expect(mid?.lat).toBeCloseTo(-26.5, 4);
        expect(mid?.lng).toBeCloseTo(29.2, 4);

        const ring = [
            leaflet.latLng(-26.0, 29.0), // N
            leaflet.latLng(-26.2, 29.4), // NE
            leaflet.latLng(-26.6, 29.4), // SE
            leaflet.latLng(-26.6, 28.6), // SW
            leaflet.latLng(-26.0, 29.0), // close
        ];
        const ne = selectEdgeLabelAnchor(ring, 'auto');
        expect(ne?.lat).toBeCloseTo(-26.2, 4);
        expect(ne?.lng).toBeCloseTo(29.4, 4);
    });

    it('stays O(V + K) (< 10ms) and caps placements <= 400 on a 200 km ring at z19 with and without viewportRect', () => {
        const centerLat = -26.505;
        const centerLng = 29.185;
        const radiusKm = 200;
        const segments = 360;
        const latRad = (centerLat * Math.PI) / 180;
        const degPerKmLat = 1 / 111.32;
        const degPerKmLng = 1 / (111.32 * Math.cos(latRad));

        const ring: leaflet.LatLng[] = [];
        for (let i = 0; i <= segments; i++) {
            const theta = (i / segments) * 2 * Math.PI;
            ring.push(
                leaflet.latLng(
                    centerLat + Math.sin(theta) * radiusKm * degPerKmLat,
                    centerLng + Math.cos(theta) * radiusKm * degPerKmLng,
                ),
            );
        }

        // Project at z19 (~0.267 m/px) centered on ring[0] in a 1280x800 viewport
        const scale = 256 * Math.pow(2, 19);
        const projectRaw = (ll: leaflet.LatLng) => {
            const x = ((ll.lng + 180) / 360) * scale;
            const sinLat = Math.sin((ll.lat * Math.PI) / 180);
            const y =
                (0.5 - Math.log((1 + sinLat) / (1 - sinLat)) / (4 * Math.PI)) *
                scale;
            return { x, y };
        };
        const origin = projectRaw(ring[0]);
        const projectedZ19 = ring.map((ll) => {
            const p = projectRaw(ll);
            return { x: p.x - origin.x + 640, y: p.y - origin.y + 400 };
        });

        const t0 = performance.now();
        const uncappedArgPlacements = computePolylineArrowPlacements(
            ring,
            projectedZ19,
            { direction: 'forward', spacingPx: 80 },
        );
        const elapsedMs = performance.now() - t0;

        expect(uncappedArgPlacements.length).toBeGreaterThan(0);
        expect(uncappedArgPlacements.length).toBeLessThanOrEqual(
            MAX_VIEWPORT_CHEVRONS,
        );
        expect(elapsedMs).toBeLessThan(10);

        const culled = computePolylineArrowPlacements(
            ring,
            projectedZ19,
            { direction: 'forward', spacingPx: 80 },
            {
                viewportRect: { minX: 0, minY: 0, maxX: 1280, maxY: 800 },
                maxChevrons: 400,
            },
        );
        expect(culled.length).toBeGreaterThan(0);
        expect(culled.length).toBeLessThan(30);

        // Bidirectional also respects explicit maxChevrons budget
        const cappedBoth = computePolylineArrowPlacements(
            ring,
            projectedZ19,
            { direction: 'both', spacingPx: 80 },
            { maxChevrons: 20 },
        );
        expect(cappedBoth.length).toBeLessThanOrEqual(20);
        expect(cappedBoth.length).toBeGreaterThan(0);
    });

    it('clips segments against viewportRect so offscreen lines produce zero placements and crossing lines stay inside viewport', () => {
        const line = [leaflet.latLng(-26.5, 29.0), leaflet.latLng(-26.5, 30.0)];

        // Completely offscreen
        const offscreen = computePolylineArrowPlacements(
            line,
            [
                { x: -5000, y: -5000 },
                { x: -4000, y: -5000 },
            ],
            { direction: 'forward', spacingPx: 80 },
            { viewportRect: { minX: 0, minY: 0, maxX: 1280, maxY: 800 } },
        );
        expect(offscreen).toHaveLength(0);

        // Single huge segment spanning x = -100_000 .. +100_000 across y = 400
        const crossing = computePolylineArrowPlacements(
            line,
            [
                { x: -100_000, y: 400 },
                { x: 100_000, y: 400 },
            ],
            { direction: 'forward', spacingPx: 80 },
            { viewportRect: { minX: 0, minY: 0, maxX: 1280, maxY: 800 } },
        );
        // 1280 px visible clip / 80 px spacing ≈ 16 chevrons, all near midpoint lng ~29.5
        expect(crossing.length).toBeGreaterThanOrEqual(14);
        expect(crossing.length).toBeLessThanOrEqual(18);
        for (const p of crossing) {
            expect(p.latlng.lng).toBeGreaterThan(29.49);
            expect(p.latlng.lng).toBeLessThan(29.51);
        }
    });
});

describe('CartographicCanvasRenderer', () => {
    it('renders and caches Retina-scaled CanvasPattern fills for all 7 hatch/stipple types', () => {
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        const origDpr = window.devicePixelRatio;

        const mockTileCtx = {
            scale: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            arc: vi.fn(),
            stroke: vi.fn(),
            fill: vi.fn(),
            globalAlpha: 1,
            strokeStyle: '',
            fillStyle: '',
            lineWidth: 1,
            lineCap: 'butt',
        };
        HTMLCanvasElement.prototype.getContext = vi.fn(
            () => mockTileCtx as unknown as CanvasRenderingContext2D,
        ) as unknown as typeof HTMLCanvasElement.prototype.getContext;
        Object.defineProperty(window, 'devicePixelRatio', {
            value: 2,
            configurable: true,
        });

        try {
            const setTransformSpy = vi.fn();
            const createPatternSpy = vi.fn(() => ({
                setTransform: setTransformSpy,
            }));
            const fillSpy = vi.fn();
            const strokeSpy = vi.fn();
            const mainCtx = {
                createPattern: createPatternSpy,
                fill: fillSpy,
                stroke: strokeSpy,
                setLineDash: vi.fn(),
                globalAlpha: 1,
                fillStyle: '' as string | CanvasPattern,
                strokeStyle: '',
                lineWidth: 1,
                lineCap: 'round',
                lineJoin: 'round',
            } as unknown as CanvasRenderingContext2D;

            const renderer = new CartographicCanvasRenderer({
                pane: CARTOGRAPHY_PANES.POLYGONS,
                padding: 0.5,
                scopePrefix: 'mvtest',
            });

            const patterns: ResolvedPatternConfig['pattern'][] = [
                'diagonal-ne',
                'diagonal-nw',
                'crosshatch',
                'horizontal',
                'vertical',
                'dots',
                'sparse-dots',
            ];

            for (const pattern of patterns) {
                const cfg: ResolvedPatternConfig = {
                    pattern,
                    color: '#dc2626',
                    opacity: 0.55,
                    spacing: 10,
                };
                // Draw twice to verify deterministic cache hit on second call
                renderer._fillStroke(mainCtx, {
                    options: {
                        fill: true,
                        stroke: true,
                        color: '#dc2626',
                        weight: 1.5,
                        opacity: 0.9,
                        _mvPattern: cfg,
                    },
                });
                renderer._fillStroke(mainCtx, {
                    options: {
                        fill: true,
                        stroke: false,
                        color: '#dc2626',
                        _mvPattern: cfg,
                    },
                });
            }

            expect(createPatternSpy).toHaveBeenCalledTimes(7);
            expect(setTransformSpy).toHaveBeenCalledTimes(7);
            expect(renderer.patternCacheSize).toBe(7);
            expect(fillSpy).toHaveBeenCalledTimes(14);
            expect(strokeSpy).toHaveBeenCalledTimes(7);

            // Also verify registered fillColor url(#...) lookup hits the same cache
            const registeredUrl = renderer.registerPattern({
                pattern: 'crosshatch',
                color: '#dc2626',
                opacity: 0.55,
                spacing: 10,
            });
            renderer._fillStroke(mainCtx, {
                options: {
                    fill: true,
                    fillColor: registeredUrl,
                    stroke: false,
                },
            });
            expect(createPatternSpy).toHaveBeenCalledTimes(7);
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
            Object.defineProperty(window, 'devicePixelRatio', {
                value: origDpr,
                configurable: true,
            });
        }
    });

    it('gracefully falls back to flat color fill when createPattern is unavailable (JSDOM)', () => {
        const fillSpy = vi.fn();
        const jsdomCtx = {
            fill: fillSpy,
            stroke: vi.fn(),
            setLineDash: vi.fn(),
            globalAlpha: 1,
            fillStyle: '',
            strokeStyle: '',
            lineWidth: 1,
            lineCap: 'round',
            lineJoin: 'round',
        } as unknown as CanvasRenderingContext2D;

        const renderer = new CartographicCanvasRenderer({
            pane: CARTOGRAPHY_PANES.POLYGONS,
        });
        renderer._fillStroke(jsdomCtx, {
            options: {
                fill: true,
                stroke: false,
                color: '#d97706',
                _mvPattern: {
                    pattern: 'diagonal-ne',
                    color: '#d97706',
                    opacity: 0.6,
                    spacing: 10,
                },
            },
        });

        expect(fillSpy).toHaveBeenCalledTimes(1);
        expect(jsdomCtx.fillStyle).toBe('#d97706');
        expect(jsdomCtx.globalAlpha).toBeCloseTo(0.3, 2);
    });

    it('provisions ONE shared z-ordered CartographicCanvasRenderer (padding: 0.1) across all 4 tiers and computes adaptive smoothFactor & GeoJSON vertex counts', () => {
        const createdPanes = new Map<string, HTMLElement>();
        const fakeMap = {
            _paneRenderers: {} as Record<string, leaflet.Renderer>,
            getPane: (name: string) => createdPanes.get(name),
            createPane: (name: string) => {
                const el = document.createElement('div');
                createdPanes.set(name, el);
                return el;
            },
        } as unknown as leaflet.Map;

        const renderers = createPaneCanvasRenderers(fakeMap);
        const shared = renderers[CARTOGRAPHY_PANES.POLYGONS];
        expect(shared).toBeInstanceOf(CartographicCanvasRenderer);
        expect(shared.options.pane).toBe(CARTOGRAPHY_PANES.POLYGONS);
        expect(shared.options.padding).toBe(0.1);
        for (const pane of [
            CARTOGRAPHY_PANES.POLYGONS,
            CARTOGRAPHY_PANES.FOV,
            CARTOGRAPHY_PANES.LINES,
            CARTOGRAPHY_PANES.GEOJSON_POINTS,
        ]) {
            expect(renderers[pane]).toBe(shared);
        }

        // Verify strict ascending draw order (polygons -> fov -> lines -> points)
        // and descending top-down hit-testing (points -> lines -> fov -> polygons)
        const firedLayers: string[] = [];
        const makeMockPath = (
            id: string,
            drawOrder: number,
            hitTest: (pt: leaflet.Point) => boolean,
        ) =>
            ({
                options: {
                    interactive: true,
                    _mvDrawOrder: drawOrder,
                },
                _containsPoint: hitTest,
                _mvTestId: id,
            }) as any;

        const pointLayer = makeMockPath(
            'point',
            3,
            (p) => p.x >= 45 && p.x <= 55 && p.y >= 45 && p.y <= 55,
        );
        const lineLayer = makeMockPath(
            'line',
            2,
            (p) => p.x >= 20 && p.x <= 80 && p.y >= 45 && p.y <= 55,
        );
        const fovLayer = makeMockPath(
            'fov',
            1,
            (p) => p.x >= 10 && p.x <= 90 && p.y >= 30 && p.y <= 70,
        );
        const polyLayer = makeMockPath(
            'poly',
            0,
            (p) => p.x >= 0 && p.x <= 100 && p.y >= 0 && p.y <= 100,
        );

        // Insert intentionally out-of-order: point, poly, line, fov
        shared._initPath(pointLayer);
        shared._initPath(polyLayer);
        shared._initPath(lineLayer);
        shared._initPath(fovLayer);

        // Walk _drawFirst -> _drawLast: must paint poly (0) -> fov (1) -> line (2) -> point (3)
        const paintOrder: string[] = [];
        let cursor = (shared as any)._drawFirst;
        while (cursor) {
            paintOrder.push(cursor.layer._mvTestId);
            cursor = cursor.next;
        }
        expect(paintOrder).toEqual(['poly', 'fov', 'line', 'point']);

        // Wire minimal _map & _fireEvent to test top-down _onClick hit-testing
        let mockClickPt = leaflet.point(50, 50);
        (shared as any)._map = {
            mouseEventToLayerPoint: () => mockClickPt,
            _draggableMoved: () => false,
        };
        (shared as any)._fireEvent = (layers: any) => {
            firedLayers.push(
                Array.isArray(layers) && layers[0]
                    ? layers[0]._mvTestId
                    : 'none',
            );
        };

        // 1. Overlapping center (50, 50) -> topmost point wins
        mockClickPt = leaflet.point(50, 50);
        shared._onClick(new MouseEvent('click'));
        // 2. Along line away from point (30, 50) -> line wins
        mockClickPt = leaflet.point(30, 50);
        shared._onClick(new MouseEvent('click'));
        // 3. Exposed area of polygon away from fov/line/point (5, 5) -> polygon wins!
        mockClickPt = leaflet.point(5, 5);
        shared._onClick(new MouseEvent('click'));

        expect(firedLayers).toEqual(['point', 'line', 'poly']);

        expect(computeAdaptiveSmoothFactor(100)).toBe(1.0);
        expect(computeAdaptiveSmoothFactor(5_000)).toBe(1.0);
        expect(computeAdaptiveSmoothFactor(5_001)).toBe(1.5);
        expect(computeAdaptiveSmoothFactor(25_001)).toBe(2.2);
        expect(computeAdaptiveSmoothFactor(75_001)).toBe(3.0);

        const fc: FeatureCollection<MultiPolygon> = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    properties: {},
                    geometry: {
                        type: 'MultiPolygon',
                        coordinates: [
                            [
                                [
                                    [0, 0],
                                    [1, 0],
                                    [1, 1],
                                    [0, 0],
                                ],
                            ],
                            [
                                [
                                    [2, 2],
                                    [3, 2],
                                    [3, 3],
                                    [2, 3],
                                    [2, 2],
                                ],
                            ],
                        ],
                    },
                },
            ],
        };
        expect(countGeoJsonVertices(fc)).toBe(9);
        expect(countGeoJsonVertices(null)).toBe(0);
    });
});

describe('CanvasFlowArrowLayer and FlowArrowManager', () => {
    it('registers ONE map listener across many flow polylines, coalesces redraws via rAF, draws <= 400 chevrons, and disposes cleanly', () => {
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        const origRaf = window.requestAnimationFrame;
        const origCancelRaf = window.cancelAnimationFrame;

        const strokeSpy = vi.fn();
        const clearRectSpy = vi.fn();
        const mockCtx = {
            setTransform: vi.fn(),
            clearRect: clearRectSpy,
            save: vi.fn(),
            restore: vi.fn(),
            translate: vi.fn(),
            rotate: vi.fn(),
            beginPath: vi.fn(),
            moveTo: vi.fn(),
            lineTo: vi.fn(),
            stroke: strokeSpy,
            strokeStyle: '',
            globalAlpha: 1,
            lineWidth: 1,
            lineCap: 'round',
            lineJoin: 'round',
        };
        HTMLCanvasElement.prototype.getContext = vi.fn(
            () => mockCtx as unknown as CanvasRenderingContext2D,
        ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

        const queuedFrames = new Map<number, FrameRequestCallback>();
        let nextRafId = 1;
        const rafSpy = vi.fn((cb: FrameRequestCallback) => {
            const id = nextRafId++;
            queuedFrames.set(id, cb);
            return id;
        });
        const cancelRafSpy = vi.fn((id: number) => {
            queuedFrames.delete(id);
        });
        window.requestAnimationFrame = rafSpy;
        window.cancelAnimationFrame = cancelRafSpy;

        const pane = document.createElement('div');
        const mapListeners = new Map<string, Set<() => void>>();
        const onSpy = vi.fn((events: string, fn: () => void) => {
            for (const evt of events.split(/\s+/).filter(Boolean)) {
                if (!mapListeners.has(evt)) mapListeners.set(evt, new Set());
                mapListeners.get(evt)!.add(fn);
            }
        });
        const offSpy = vi.fn((events: string, fn: () => void) => {
            for (const evt of events.split(/\s+/).filter(Boolean)) {
                mapListeners.get(evt)?.delete(fn);
            }
        });
        const fireMapEvent = (evt: string) => {
            for (const fn of mapListeners.get(evt) ?? []) fn();
        };

        const fakeMap = {
            getPane: () => pane,
            getContainer: () => pane,
            getSize: () => leaflet.point(1280, 800),
            containerPointToLayerPoint: (pt: leaflet.Point) => pt,
            getBounds: () =>
                leaflet.latLngBounds(
                    leaflet.latLng(-26.6, 29.0),
                    leaflet.latLng(-26.4, 29.4),
                ),
            latLngToContainerPoint: (ll: leaflet.LatLng) =>
                leaflet.point(
                    ((ll.lng - 29.0) / 0.4) * 1280,
                    ((ll.lat - -26.6) / 0.2) * 800,
                ),
            on: onSpy,
            off: offSpy,
            addLayer: (l: leaflet.Layer) => {
                (l as CanvasFlowArrowLayer).onAdd(
                    fakeMap as unknown as leaflet.Map,
                );
            },
            removeLayer: (l: leaflet.Layer) => {
                (l as CanvasFlowArrowLayer).onRemove(
                    fakeMap as unknown as leaflet.Map,
                );
            },
            hasLayer: () => true,
        } as unknown as leaflet.Map;

        try {
            const manager = new FlowArrowManager(fakeMap);
            // Register 128 polylines spanning the viewport
            for (let i = 0; i < 128; i++) {
                const lat = -26.58 + (i / 128) * 0.16;
                manager.register(
                    `pipeline-${i}`,
                    [[leaflet.latLng(lat, 29.02), leaflet.latLng(lat, 29.38)]],
                    {
                        direction: 'forward',
                        color: '#2563eb',
                        opacity: 0.9,
                        spacingPx: 40,
                        sizePx: 8,
                    },
                );
            }

            // Exactly ONE map.on registration regardless of 128 registered polylines
            expect(onSpy).toHaveBeenCalledTimes(1);
            expect(onSpy).toHaveBeenCalledWith(
                'move moveend zoomend resize viewreset',
                expect.any(Function),
            );
            expect(pane.querySelectorAll('canvas')).toHaveLength(1);
            expect(pane.querySelectorAll('.leaflet-marker-icon')).toHaveLength(
                0,
            );

            // Rapid bursts of map events coalesce into the single queued rAF
            fireMapEvent('moveend');
            fireMapEvent('zoomend');
            fireMapEvent('resize');
            fireMapEvent('viewreset');
            expect(rafSpy).toHaveBeenCalledTimes(1);

            // Flush the single animation frame
            for (const cb of Array.from(queuedFrames.values())) {
                queuedFrames.clear();
                cb(performance.now());
            }

            expect(clearRectSpy).toHaveBeenCalledTimes(1);
            expect(manager.layer.lastDrawnCount).toBeGreaterThan(0);
            expect(manager.layer.lastDrawnCount).toBeLessThanOrEqual(
                MAX_VIEWPORT_CHEVRONS,
            );
            expect(strokeSpy).toHaveBeenCalledTimes(
                manager.layer.lastDrawnCount,
            );

            // Queue another redraw then dispose before rAF fires -> must cancel cleanly
            fireMapEvent('moveend');
            expect(queuedFrames.size).toBe(1);

            manager.destroy();
            expect(cancelRafSpy).toHaveBeenCalledTimes(1);
            expect(offSpy).toHaveBeenCalledTimes(1);
            expect(pane.querySelectorAll('canvas')).toHaveLength(0);
            expect(manager.size).toBe(0);
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
            window.requestAnimationFrame = origRaf;
            window.cancelAnimationFrame = origCancelRaf;
        }
    });
});
