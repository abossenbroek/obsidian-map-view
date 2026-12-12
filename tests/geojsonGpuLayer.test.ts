import type {
    Feature,
    FeatureCollection,
    Geometry,
    GeometryCollection,
    Polygon,
} from 'geojson';
import type {
    CustomLayerInterface,
    LayerSpecification,
    SourceSpecification,
} from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FillPatternType } from '../src/cartography/geojsonStyleResolver';
import {
    classifyDashPreset,
    flattenRenderableFeatures,
    GEOJSON_GPU_LAYER_IDS,
    GEOJSON_GPU_MAXZOOM,
    GEOJSON_GPU_SOURCE_IDS,
    GEOJSON_GPU_TOLERANCE,
    type GeoJsonGpuEngineLike,
    type GeoJsonGpuInput,
    GeoJsonGpuLayer,
    MAX_GEOMETRY_DEPTH,
    sanitizeGeoJsonGeometry,
    selectEdgeLabelAnchorLngLat,
} from '../src/engine/geojsonGpuLayer';
import type { MapLibreEngineInstanceLike } from '../src/engine/mapEngine';
import { ProceduralHatchLayer } from '../src/engine/proceduralHatchLayer';
import { SDF_SPRITE_IDS, SpriteAtlas } from '../src/icons/spriteAtlas';

interface MockGeoJsonEngine {
    engine: GeoJsonGpuEngineLike;
    sources: Map<string, SourceSpecification>;
    sourceData: Map<string, FeatureCollection>;
    layers: Map<string, LayerSpecification | CustomLayerInterface>;
    layerOrder: string[];
    removedLayers: string[];
    removedSources: string[];
    paintProps: Map<string, Map<string, unknown>>;
    featureStates: Map<string, Record<string, unknown>>;
    images: Map<string, { width: number; height: number; sdf?: boolean }>;
    spriteAtlas: SpriteAtlas;
    listeners: Map<string, Set<(ev: unknown) => void>>;
    emit(event: string, payload?: unknown): void;
    getSourceFeatures(sourceId: string): Feature[];
}

function createMockEngine(): MockGeoJsonEngine {
    const sources = new Map<string, SourceSpecification>();
    const sourceData = new Map<string, FeatureCollection>();
    const layers = new Map<string, LayerSpecification | CustomLayerInterface>();
    const layerOrder: string[] = [];
    const removedLayers: string[] = [];
    const removedSources: string[] = [];
    const paintProps = new Map<string, Map<string, unknown>>();
    const featureStates = new Map<string, Record<string, unknown>>();
    const images = new Map<
        string,
        { width: number; height: number; sdf?: boolean }
    >();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const spriteAtlas = new SpriteAtlas({ pixelRatio: 2 });

    const rawMap = {
        hasImage: vi.fn((id: string) => images.has(id)),
        addImage: vi.fn(
            (
                id: string,
                img: { width: number; height: number; data: Uint8ClampedArray },
                opts?: { pixelRatio?: number; sdf?: boolean },
            ) => {
                images.set(id, {
                    width: img.width,
                    height: img.height,
                    sdf: opts?.sdf,
                });
            },
        ),
        removeImage: vi.fn((id: string) => {
            images.delete(id);
        }),
    } as unknown as MapLibreEngineInstanceLike;

    const fsKey = (sourceId: string, featureId: string | number) =>
        `${sourceId}::${String(featureId)}`;

    const engine: GeoJsonGpuEngineLike = {
        setOverlaySource: vi.fn((id: string, spec: SourceSpecification) => {
            sources.set(id, spec);
            if (
                spec.type === 'geojson' &&
                spec.data &&
                typeof spec.data === 'object' &&
                spec.data.type === 'FeatureCollection'
            ) {
                sourceData.set(id, spec.data);
            }
        }),
        setGeoJsonData: vi.fn((id: string, data: GeoJSON.GeoJSON) => {
            if (data.type === 'FeatureCollection') {
                sourceData.set(id, data);
            }
        }),
        removeOverlaySource: vi.fn((id: string) => {
            sources.delete(id);
            sourceData.delete(id);
            removedSources.push(id);
        }),
        addOverlayLayer: vi.fn(
            (
                layerSpec: LayerSpecification | CustomLayerInterface,
                beforeId?: string,
            ) => {
                layers.set(layerSpec.id, layerSpec);
                const existingIdx = layerOrder.indexOf(layerSpec.id);
                if (existingIdx >= 0) {
                    layerOrder.splice(existingIdx, 1);
                }
                if (beforeId) {
                    const bIdx = layerOrder.indexOf(beforeId);
                    if (bIdx >= 0) {
                        layerOrder.splice(bIdx, 0, layerSpec.id);
                        return;
                    }
                }
                layerOrder.push(layerSpec.id);
            },
        ),
        removeOverlayLayer: vi.fn((id: string) => {
            layers.delete(id);
            const idx = layerOrder.indexOf(id);
            if (idx >= 0) layerOrder.splice(idx, 1);
            removedLayers.push(id);
        }),
        setPaintProperty: vi.fn(
            (layerId: string, prop: string, value: unknown) => {
                let map = paintProps.get(layerId);
                if (!map) {
                    map = new Map();
                    paintProps.set(layerId, map);
                }
                map.set(prop, value);
            },
        ),
        setFeatureState: vi.fn(
            (
                sourceId: string,
                featureId: string | number,
                state: Record<string, unknown>,
            ) => {
                const k = fsKey(sourceId, featureId);
                const prev = featureStates.get(k) ?? {};
                featureStates.set(k, { ...prev, ...state });
            },
        ),
        removeFeatureState: vi.fn(
            (sourceId: string, featureId?: string | number, key?: string) => {
                if (featureId === undefined) return;
                const k = fsKey(sourceId, featureId);
                if (!key) {
                    featureStates.delete(k);
                    return;
                }
                const curr = featureStates.get(k);
                if (curr) {
                    const next = { ...curr };
                    delete next[key];
                    if (Object.keys(next).length === 0) {
                        featureStates.delete(k);
                    } else {
                        featureStates.set(k, next);
                    }
                }
            },
        ),
        getSpriteAtlas: () => spriteAtlas,
        getRawMap: () => rawMap,
        on: vi.fn(
            (
                event: string,
                fnOrLayerId: string | ((ev: unknown) => void),
                fn?: (ev: unknown) => void,
            ) => {
                const handler =
                    typeof fnOrLayerId === 'function' ? fnOrLayerId : fn;
                if (!handler) return;
                let set = listeners.get(event);
                if (!set) {
                    set = new Set();
                    listeners.set(event, set);
                }
                set.add(handler);
            },
        ),
        off: vi.fn(
            (
                event: string,
                fnOrLayerId: string | ((ev: unknown) => void),
                fn?: (ev: unknown) => void,
            ) => {
                const handler =
                    typeof fnOrLayerId === 'function' ? fnOrLayerId : fn;
                if (!handler) return;
                listeners.get(event)?.delete(handler);
            },
        ),
    };

    return {
        engine,
        sources,
        sourceData,
        layers,
        layerOrder,
        removedLayers,
        removedSources,
        paintProps,
        featureStates,
        images,
        spriteAtlas,
        listeners,
        emit(event: string, payload?: unknown) {
            const set = listeners.get(event);
            if (!set) return;
            for (const fn of Array.from(set)) {
                fn(payload);
            }
        },
        getSourceFeatures(sourceId: string): Feature[] {
            return sourceData.get(sourceId)?.features ?? [];
        },
    };
}

function makeSquarePolygon(lng0: number, lat0: number, size = 0.05): Polygon {
    return {
        type: 'Polygon',
        coordinates: [
            [
                [lng0, lat0],
                [lng0 + size, lat0],
                [lng0 + size, lat0 + size],
                [lng0, lat0 + size],
                [lng0, lat0],
            ],
        ],
    };
}

afterEach(() => {
    vi.restoreAllMocks();
});

describe('GeoJsonGpuLayer — Declarative GPU Sources & Layer Stack', () => {
    it('registers all 5 batched GeoJSON sources with promoteId and Technique #6 overzoom freeze', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        for (const sourceId of Object.values(GEOJSON_GPU_SOURCE_IDS)) {
            const spec = mock.sources.get(sourceId);
            expect(spec).toBeDefined();
            expect(spec?.type).toBe('geojson');
            if (spec?.type === 'geojson') {
                expect(spec.promoteId).toBe('_mvKey');
                expect(spec.maxzoom).toBe(GEOJSON_GPU_MAXZOOM);
                expect(spec.tolerance).toBe(GEOJSON_GPU_TOLERANCE);
            }
        }

        // Verify key layers exist in proper bottom-to-top stacking order
        const order = mock.layerOrder;
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_FILL)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH),
        );
        expect(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH),
        ).toBeLessThan(order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_PATTERN));
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_PATTERN)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE),
        );
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.FOV_FILL),
        );
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.FOV_RINGS)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_SOLID),
        );
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_SOLID)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_ARROWS),
        );
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_ARROWS)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.EDGE_LABELS),
        );
        expect(order.indexOf(GEOJSON_GPU_LAYER_IDS.EDGE_LABELS)).toBeLessThan(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES),
        );
        expect(
            order.indexOf(GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES),
        ).toBeLessThan(order.indexOf(GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS));

        // Verify Technique #7 GPU flow chevron spec
        const arrowsLayer = mock.layers.get(
            GEOJSON_GPU_LAYER_IDS.LINES_ARROWS,
        ) as LayerSpecification & {
            layout?: Record<string, unknown>;
            paint?: Record<string, unknown>;
            filter?: unknown;
        };
        expect(arrowsLayer.type).toBe('symbol');
        expect(arrowsLayer.filter).toEqual([
            '==',
            ['get', '_mvHasArrows'],
            true,
        ]);
        expect(arrowsLayer.layout?.['symbol-placement']).toBe('line');
        expect(arrowsLayer.layout?.['symbol-spacing']).toBe(85);
        expect(arrowsLayer.layout?.['icon-image']).toBe(SDF_SPRITE_IDS.CHEVRON);
        expect(arrowsLayer.layout?.['icon-rotation-alignment']).toBe('map');
        expect(arrowsLayer.layout?.['icon-allow-overlap']).toBe(true);
        expect(arrowsLayer.paint?.['icon-color']).toEqual([
            'get',
            '_mvArrowColor',
        ]);

        // Verify all 6 line dash-preset filters follow exact MapLibre spec
        const expectedLinePresets: Array<[string, string]> = [
            [GEOJSON_GPU_LAYER_IDS.LINES_SOLID, 'solid'],
            [GEOJSON_GPU_LAYER_IDS.LINES_DASHED, 'dashed'],
            [GEOJSON_GPU_LAYER_IDS.LINES_DOTTED, 'dotted'],
            [GEOJSON_GPU_LAYER_IDS.LINES_DASH_DOT, 'dash-dot'],
            [GEOJSON_GPU_LAYER_IDS.LINES_LONG_DASH, 'long-dash'],
            [GEOJSON_GPU_LAYER_IDS.LINES_RAIL_TICKS, 'rail-ticks'],
        ];
        for (const [layerId, preset] of expectedLinePresets) {
            const lyr = mock.layers.get(layerId) as LayerSpecification & {
                filter?: unknown;
                paint?: Record<string, unknown>;
            };
            expect(lyr.type).toBe('line');
            expect(lyr.filter).toEqual([
                '==',
                ['get', '_mvDashPreset'],
                preset,
            ]);
            if (preset !== 'solid') {
                expect(Array.isArray(lyr.paint?.['line-dasharray'])).toBe(true);
            }
        }

        // Verify pattern fallback layer spec
        const patternLayer = mock.layers.get(
            GEOJSON_GPU_LAYER_IDS.POLYS_PATTERN,
        ) as LayerSpecification & {
            filter?: unknown;
            paint?: Record<string, unknown>;
        };
        expect(patternLayer.type).toBe('fill');
        expect(patternLayer.paint?.['fill-pattern']).toEqual([
            'get',
            '_mvPatternId',
        ]);
        expect(patternLayer.filter).toEqual([
            'all',
            ['has', '_mvPatternId'],
            ['==', ['get', '_mvUsePatternFallback'], true],
        ]);

        // Verify top-down hit-test order (points -> edge-labels -> lines -> fov -> polygons)
        const hitOrder = gpu.getHitTestLayerIds();
        expect(hitOrder[0]).toBe(GEOJSON_GPU_LAYER_IDS.POINTS_SYMBOLS);
        expect(hitOrder[1]).toBe(GEOJSON_GPU_LAYER_IDS.POINTS_CIRCLES);
        expect(
            hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.EDGE_LABELS),
        ).toBeLessThan(hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_SOLID));
        expect(
            hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.LINES_SOLID),
        ).toBeLessThan(hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.FOV_FILL));
        expect(hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.FOV_FILL)).toBeLessThan(
            hitOrder.indexOf(GEOJSON_GPU_LAYER_IDS.POLYS_FILL),
        );

        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — Simultaneous Multi-Layer Sync', () => {
    const ALL_SEVEN_PATTERNS: Exclude<FillPatternType, 'none'>[] = [
        'diagonal-ne',
        'diagonal-nw',
        'crosshatch',
        'horizontal',
        'vertical',
        'dots',
        'sparse-dots',
    ];

    it('partitions polygons (solid + all 7 hatches), dashed/solid lines with flow chevrons, FOV wedges/rings, edge labels, and all point shapes', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        const polyLayer: GeoJsonGpuInput = {
            layerId: 'layer-polys',
            filePath: 'maps/zones.geojson',
            zOrder: 1,
            geojson: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        geometry: makeSquarePolygon(29.1, -26.5),
                        properties: {
                            name: 'Solid Buffer Zone',
                            stroke: '#1d4ed8',
                            fill: '#3b82f6',
                            'fill-opacity': 0.25,
                            'stroke-dasharray': 'dashed',
                            'edge-label': 'Buffer North',
                            'edge-label-position': 'N',
                        },
                    },
                    ...ALL_SEVEN_PATTERNS.map(
                        (pattern, i): Feature<Polygon> => ({
                            type: 'Feature',
                            geometry: makeSquarePolygon(29.2 + i * 0.08, -26.5),
                            properties: {
                                name: `Hatch ${pattern}`,
                                fill: '#dc2626',
                                'fill-pattern': pattern,
                                'fill-pattern-color': '#991b1b',
                                'fill-pattern-spacing': 12,
                                'fill-pattern-opacity': 0.6,
                            },
                        }),
                    ),
                ],
            },
        };

        const linesLayer: GeoJsonGpuInput = {
            layerId: 'layer-lines',
            filePath: 'maps/corridors.geojson',
            zOrder: 2,
            geojson: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.5],
                                [29.2, -26.5],
                            ],
                        },
                        properties: {
                            name: 'Solid Pipeline Forward',
                            stroke: '#0ea5e9',
                            'flow-direction': 'forward',
                            'edge-label': 'Main Trunk',
                            'edge-label-position': 'center',
                        },
                    },
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.55],
                                [29.2, -26.55],
                            ],
                        },
                        properties: {
                            name: 'Dashed Reverse',
                            stroke: '#f59e0b',
                            'stroke-dasharray': 'dashed',
                            'flow-direction': 'backward',
                        },
                    },
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.6],
                                [29.2, -26.6],
                            ],
                        },
                        properties: {
                            name: 'Dotted Bidirectional',
                            stroke: '#10b981',
                            'stroke-dasharray': 'dotted',
                            'flow-direction': 'both',
                        },
                    },
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.65],
                                [29.2, -26.65],
                            ],
                        },
                        properties: {
                            name: 'Rail Corridor',
                            stroke: '#475569',
                            'stroke-dasharray': 'rail-ticks',
                        },
                    },
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.7],
                                [29.2, -26.7],
                            ],
                        },
                        properties: {
                            name: 'Dash-Dot Seam',
                            'stroke-dasharray': 'dash-dot',
                        },
                    },
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'LineString',
                            coordinates: [
                                [29.1, -26.75],
                                [29.2, -26.75],
                            ],
                        },
                        properties: {
                            name: 'Long-Dash Boundary',
                            'stroke-dasharray': 'long-dash',
                        },
                    },
                ],
            },
        };

        const fovAndPointsLayer: GeoJsonGpuInput = {
            layerId: 'layer-points-fov',
            filePath: 'maps/tripods.geojson',
            zOrder: 3,
            geojson: {
                type: 'FeatureCollection',
                features: [
                    // Tripod point generating FOV wedge + sightline + 2 range rings + midpoint pill
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.15, -26.52],
                        },
                        properties: {
                            name: 'Tripod Alpha',
                            'marker-shape': 'pin',
                            'marker-color': '#d97706',
                            fov_bearing_deg: 45,
                            fov_range_km: 12,
                            camera_format: '4x5',
                            focal_length_mm: 150,
                            range_radii_km: [5, 10],
                        },
                    },
                    // Simple dot -> circle layer
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.16, -26.53],
                        },
                        properties: {
                            name: 'Trajectory Dot',
                            'marker-shape': 'dot',
                            'marker-color': '#ef4444',
                            'marker-size': 6,
                        },
                    },
                    // Plain circle without symbol -> circle layer
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.17, -26.53],
                        },
                        properties: {
                            name: 'Plain Circle',
                            'marker-shape': 'circle',
                            'marker-color': '#2563eb',
                        },
                    },
                    // Letter-in-circle -> symbol layer via SpriteAtlas
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.18, -26.53],
                        },
                        properties: {
                            name: 'Station A',
                            'marker-shape': 'circle',
                            'marker-color': '#16a34a',
                            'marker-symbol': 'A',
                        },
                    },
                    // Geometric shapes -> symbol layer via SpriteAtlas
                    ...[
                        'square',
                        'diamond',
                        'triangle',
                        'star',
                        'cross',
                        'hexagon',
                        'ring',
                        'crosshair',
                    ].map((shape, i): Feature => ({
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.2 + i * 0.01, -26.54],
                        },
                        properties: {
                            name: `Shape ${shape}`,
                            'marker-shape': shape,
                            'marker-color': '#7c3aed',
                        },
                    })),
                    // Hidden point ('none') should not emit a point marker
                    {
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: [29.3, -26.55],
                        },
                        properties: {
                            name: 'Invisible Anchor',
                            'marker-shape': 'none',
                        },
                    },
                ],
            },
        };

        gpu.syncLayers([polyLayer, linesLayer, fovAndPointsLayer]);

        // 1. Polygons: 1 solid + 7 hatched = 8 features
        const polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys).toHaveLength(8);
        expect(polys[0].properties?._mvDashPreset).toBe('dashed');
        // Primary procedural hatch path active: all 7 hatched polygons fed to ProceduralHatchLayer
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(7);
        expect(gpu.getProceduralHatchLayer().isVisible()).toBe(true);
        for (let i = 1; i < 8; i++) {
            expect(polys[i].properties?._mvPatternId).toMatch(/^mv-pat:/);
            expect(polys[i].properties?._mvUsePatternFallback).toBe(false);
        }

        // 2. Lines: 6 logical lines + 1 reverse companion for 'both' = 7 line entries
        const lines = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.LINES);
        expect(lines).toHaveLength(7);
        const presetsSeen = new Set(
            lines.map((f) => f.properties?._mvDashPreset),
        );
        expect(presetsSeen.has('solid')).toBe(true);
        expect(presetsSeen.has('dashed')).toBe(true);
        expect(presetsSeen.has('dotted')).toBe(true);
        expect(presetsSeen.has('dash-dot')).toBe(true);
        expect(presetsSeen.has('long-dash')).toBe(true);
        expect(presetsSeen.has('rail-ticks')).toBe(true);
        // Check flow arrows: forward (0°), backward (180°), both (0° + companion 180°)
        const arrowLines = lines.filter(
            (f) => f.properties?._mvHasArrows === true,
        );
        expect(arrowLines).toHaveLength(4);
        expect(
            arrowLines.filter((f) => f.properties?._mvArrowRotate === 0),
        ).toHaveLength(2);
        expect(
            arrowLines.filter((f) => f.properties?._mvArrowRotate === 180),
        ).toHaveLength(2);

        // 3. FOV: 1 wedge + 1 sightline + 2 range rings = 4 features in pure [lng, lat]
        const fov = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.FOV);
        expect(fov).toHaveLength(4);
        const wedge = fov.find((f) => f.properties?._mvFovPart === 'wedge');
        const sightline = fov.find(
            (f) => f.properties?._mvFovPart === 'sightline',
        );
        const rings = fov.filter((f) => f.properties?._mvFovPart === 'ring');
        expect(wedge?.geometry.type).toBe('Polygon');
        expect(sightline?.geometry.type).toBe('LineString');
        expect(rings).toHaveLength(2);
        // Verify pure [lng, lat] ordering (longitude ~29, latitude ~-26)
        if (sightline?.geometry.type === 'LineString') {
            expect(sightline.geometry.coordinates[0][0]).toBeCloseTo(29.15, 4);
            expect(sightline.geometry.coordinates[0][1]).toBeCloseTo(-26.52, 4);
        }

        // 4. Edge-label pills: 1 polygon edge label + 1 line edge label + 1 FOV midpoint badge = 3
        const labels = mock.getSourceFeatures(
            GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
        );
        expect(labels).toHaveLength(3);
        for (const lbl of labels) {
            const spriteId = String(lbl.properties?._mvLabelSpriteId ?? '');
            expect(spriteId).toMatch(/^mv-label:/);
            expect(mock.spriteAtlas.has(spriteId)).toBe(true);
            expect(mock.images.has(spriteId)).toBe(true);
        }

        // 5. Points: 2 circles (dot + plain circle) + 10 symbols (pin + letter-in-circle + 8 geometric shapes) = 12
        const points = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POINTS);
        expect(points).toHaveLength(12);
        const circles = points.filter(
            (p) => p.properties?._mvPointKind === 'circle',
        );
        const symbols = points.filter(
            (p) => p.properties?._mvPointKind === 'symbol',
        );
        expect(circles).toHaveLength(2);
        expect(symbols).toHaveLength(10);
        for (const sym of symbols) {
            const sid = String(sym.properties?._mvShapeSpriteId ?? '');
            expect(sid).toMatch(/^mv-shape:/);
            expect(mock.spriteAtlas.has(sid)).toBe(true);
            expect(mock.images.has(sid)).toBe(true);
        }
        // Verify star, cross, hexagon, and letter-in-circle sprites were generated
        const shapeSpriteIds = symbols.map((s) =>
            String(s.properties?._mvShapeSpriteId),
        );
        expect(
            shapeSpriteIds.some((id) => id.startsWith('mv-shape:star:')),
        ).toBe(true);
        expect(
            shapeSpriteIds.some((id) => id.startsWith('mv-shape:cross:')),
        ).toBe(true);
        expect(
            shapeSpriteIds.some((id) => id.startsWith('mv-shape:hexagon:')),
        ).toBe(true);
        expect(
            shapeSpriteIds.some(
                (id) => id.startsWith('mv-shape:circle:') && id.endsWith(':A'),
            ),
        ).toBe(true);

        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — ProceduralHatchLayer vs. fill-pattern Fallback', () => {
    it('automatically activates SpriteAtlas fill-pattern fallback when supportsProceduralHatch is false', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: false,
        });

        expect(gpu.isProceduralHatchActive()).toBe(false);

        gpu.syncLayers([
            {
                layerId: 'hatched-layer',
                filePath: 'maps/hatches.geojson',
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(10, 50),
                            properties: {
                                name: 'Crosshatch Zone',
                                fill: '#059669',
                                'fill-pattern': 'crosshatch',
                                'fill-pattern-color': '#065f46',
                                'fill-pattern-spacing': 10,
                                'fill-pattern-opacity': 0.55,
                            },
                        },
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(10.2, 50),
                            properties: {
                                name: 'Sparse Dots Zone',
                                fill: '#7c3aed',
                                'fill-pattern': 'sparse-dots',
                                'fill-pattern-color': '#5b21b6',
                            },
                        },
                    ],
                },
            },
        ]);

        // Procedural hatch layer cleared & hidden; pattern fallback enabled
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(0);
        expect(gpu.getProceduralHatchLayer().isVisible()).toBe(false);

        const polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys).toHaveLength(2);
        for (const poly of polys) {
            expect(poly.properties?._mvUsePatternFallback).toBe(true);
            const patId = String(poly.properties?._mvPatternId ?? '');
            expect(patId).toMatch(/^mv-pat:/);
            expect(mock.spriteAtlas.has(patId)).toBe(true);
            expect(mock.images.has(patId)).toBe(true);
        }

        gpu.dispose();
    });

    it('re-evaluates hatch mode cleanly on style.load when WebGL2 procedural capability becomes available', () => {
        const mock = createMockEngine();
        let supported = false;
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: () => supported,
        });

        gpu.syncLayers([
            {
                layerId: 'dynamic-hatch',
                filePath: 'maps/dynamic.geojson',
                geojson: {
                    type: 'Feature',
                    geometry: makeSquarePolygon(28, -26),
                    properties: {
                        'fill-pattern': 'diagonal-ne',
                        fill: '#e11d48',
                    },
                },
            },
        ]);

        expect(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS)[0].properties
                ?._mvUsePatternFallback,
        ).toBe(true);
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(0);

        // Simulate WebGL2 context mount completing on style.load
        supported = true;
        mock.emit('style.load');

        expect(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS)[0].properties
                ?._mvUsePatternFallback,
        ).toBe(false);
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(1);
        expect(gpu.getProceduralHatchLayer().isVisible()).toBe(true);

        gpu.dispose();
    });

    it('delegates directly to ProceduralHatchLayer.isSupported() when no override is supplied', () => {
        const mock = createMockEngine();
        const hatchLayer = new ProceduralHatchLayer(
            GEOJSON_GPU_LAYER_IDS.POLYS_PROCEDURAL_HATCH,
        );
        const isSupportedSpy = vi.spyOn(hatchLayer, 'isSupported');
        isSupportedSpy.mockReturnValue(false);

        const gpu = new GeoJsonGpuLayer(mock.engine, {
            proceduralHatchLayer: hatchLayer,
        });
        expect(gpu.isProceduralHatchActive()).toBe(false);

        isSupportedSpy.mockReturnValue(true);
        expect(gpu.isProceduralHatchActive()).toBe(true);

        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — Visibility Toggling & Z-Order Reordering', () => {
    it('toggles individual layer visibility and reorders layers cleanly across GPU sources', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        const layerA: GeoJsonGpuInput = {
            layerId: 'layer-a',
            filePath: 'maps/a.geojson',
            zOrder: 0,
            geojson: {
                type: 'Feature',
                geometry: makeSquarePolygon(1, 1),
                properties: {
                    name: 'Zone A',
                    'fill-pattern': 'horizontal',
                },
            },
        };
        const layerB: GeoJsonGpuInput = {
            layerId: 'layer-b',
            filePath: 'maps/b.geojson',
            zOrder: 1,
            geojson: {
                type: 'Feature',
                geometry: makeSquarePolygon(2, 2),
                properties: {
                    name: 'Zone B',
                    'fill-pattern': 'vertical',
                },
            },
        };

        gpu.syncLayers([layerA, layerB]);
        expect(gpu.getLayerOrder()).toEqual(['layer-a', 'layer-b']);
        let polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys).toHaveLength(2);
        expect(polys[0].properties?._mvLayerId).toBe('layer-a');
        expect(polys[1].properties?._mvLayerId).toBe('layer-b');
        expect(Number(polys[1].properties?._mvSortKey)).toBeGreaterThan(
            Number(polys[0].properties?._mvSortKey),
        );
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(2);

        // Hide layer-a -> only layer-b remains
        gpu.setLayerVisibility('layer-a', false);
        polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys).toHaveLength(1);
        expect(polys[0].properties?._mvLayerId).toBe('layer-b');
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(1);

        // Restore layer-a and reverse order so layer-a renders on top of layer-b
        gpu.setLayerVisibility('layer-a', true);
        gpu.setLayerOrder(['layer-b', 'layer-a']);
        expect(gpu.getLayerOrder()).toEqual(['layer-b', 'layer-a']);
        polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys).toHaveLength(2);
        expect(polys[0].properties?._mvLayerId).toBe('layer-b');
        expect(polys[1].properties?._mvLayerId).toBe('layer-a');
        expect(Number(polys[1].properties?._mvSortKey)).toBeGreaterThan(
            Number(polys[0].properties?._mvSortKey),
        );

        gpu.dispose();
    });

    it('respects styleOverride hiddenSubGroups, hidePoints, and hideFov', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        gpu.syncLayers([
            {
                layerId: 'filtered',
                filePath: 'maps/site.geojson',
                styleOverride: {
                    hiddenSubGroups: ['maps/site.geojson::hidden_group'],
                    hidePoints: true,
                    hideFov: true,
                },
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(1, 1),
                            properties: { 'layer-group': 'hidden_group' },
                        },
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(2, 2),
                            properties: { 'layer-group': 'visible_group' },
                        },
                        {
                            type: 'Feature',
                            geometry: { type: 'Point', coordinates: [2, 2] },
                            properties: {
                                'layer-group': 'visible_group',
                                fov_bearing_deg: 90,
                            },
                        },
                    ],
                },
            },
        ]);

        expect(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS),
        ).toHaveLength(1);
        expect(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POINTS),
        ).toHaveLength(0);
        expect(mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.FOV)).toHaveLength(
            0,
        );

        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — Adversarial Geometry Sanitization', () => {
    it('safely rejects cyclic GeometryCollections, depth 100 nesting, unknown types, NaN/Infinity coords, and degenerate rings without throwing', () => {
        // 1. Cyclic GeometryCollection (self-referencing)
        const cyclic: GeometryCollection = {
            type: 'GeometryCollection',
            geometries: [],
        };
        cyclic.geometries.push(cyclic);
        expect(() => sanitizeGeoJsonGeometry(cyclic)).not.toThrow();
        expect(sanitizeGeoJsonGeometry(cyclic)).toBeNull();

        // Cyclic GeometryCollection mixed with a valid sibling keeps the valid sibling
        const cyclicWithValid: GeometryCollection = {
            type: 'GeometryCollection',
            geometries: [{ type: 'Point', coordinates: [12.5, 48.1] }],
        };
        cyclicWithValid.geometries.push(cyclicWithValid);
        const cleanedCyclic = sanitizeGeoJsonGeometry(cyclicWithValid);
        expect(cleanedCyclic?.type).toBe('GeometryCollection');
        if (cleanedCyclic?.type === 'GeometryCollection') {
            expect(cleanedCyclic.geometries).toHaveLength(1);
            expect(cleanedCyclic.geometries[0].type).toBe('Point');
        }

        // 2. Depth 100 nested GeometryCollection (exceeds MAX_GEOMETRY_DEPTH = 64)
        let deep: Geometry = { type: 'Point', coordinates: [4.9, 52.37] };
        for (let i = 0; i < 100; i++) {
            deep = { type: 'GeometryCollection', geometries: [deep] };
        }
        expect(MAX_GEOMETRY_DEPTH).toBe(64);
        expect(() => sanitizeGeoJsonGeometry(deep)).not.toThrow();
        expect(sanitizeGeoJsonGeometry(deep)).toBeNull();

        // 3. Unknown geometry type: 'Bogus'
        const bogus = {
            type: 'Bogus',
            coordinates: [10, 20],
        };
        expect(sanitizeGeoJsonGeometry(bogus)).toBeNull();

        // 4. NaN / Infinity / out-of-range coordinates
        expect(
            sanitizeGeoJsonGeometry({
                type: 'Point',
                coordinates: [Number.NaN, 10],
            }),
        ).toBeNull();
        expect(
            sanitizeGeoJsonGeometry({
                type: 'Point',
                coordinates: [10, Number.POSITIVE_INFINITY],
            }),
        ).toBeNull();
        expect(
            sanitizeGeoJsonGeometry({
                type: 'Point',
                coordinates: [10, 95],
            }),
        ).toBeNull();
        expect(
            sanitizeGeoJsonGeometry({
                type: 'LineString',
                coordinates: [
                    [0, 0],
                    [Number.NEGATIVE_INFINITY, 1],
                ],
            }),
        ).toBeNull();

        // 5. Degenerate polygon rings (< 3 distinct vertices)
        expect(
            sanitizeGeoJsonGeometry({
                type: 'Polygon',
                coordinates: [
                    [
                        [0, 0],
                        [1, 1],
                    ],
                ],
            }),
        ).toBeNull();
        expect(
            sanitizeGeoJsonGeometry({
                type: 'Polygon',
                coordinates: [
                    [
                        [0, 0],
                        [1, 1],
                        [1, 1],
                        [0, 0],
                    ],
                ],
            }),
        ).toBeNull();

        // Valid unclosed 3-vertex polygon ring is auto-closed to 4 points
        const validOpenTri = sanitizeGeoJsonGeometry({
            type: 'Polygon',
            coordinates: [
                [
                    [0, 0],
                    [1, 0],
                    [0, 1],
                ],
            ],
        });
        expect(validOpenTri?.type).toBe('Polygon');
        if (validOpenTri?.type === 'Polygon') {
            expect(validOpenTri.coordinates[0]).toHaveLength(4);
            expect(validOpenTri.coordinates[0][3]).toEqual([0, 0]);
        }

        // 6. Full adversarial FeatureCollection through flattenRenderableFeatures & syncLayers
        const adversarialCollection: FeatureCollection = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: null as unknown as Geometry,
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: bogus as unknown as Geometry,
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: cyclic,
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: deep,
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: {
                        type: 'Polygon',
                        coordinates: [
                            [
                                [0, 0],
                                [1, 0],
                            ],
                        ],
                    },
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: {
                        type: 'Point',
                        coordinates: [Number.NaN, 12],
                    },
                    properties: {},
                },
                {
                    type: 'Feature',
                    geometry: {
                        type: 'Point',
                        coordinates: [28.04, -26.2],
                    },
                    properties: { name: 'Sole Survivor' },
                },
            ],
        };

        const flattened = flattenRenderableFeatures(adversarialCollection);
        expect(flattened).toHaveLength(1);
        expect(flattened[0].featureIndex).toBe(6);
        expect(flattened[0].geometry).toEqual({
            type: 'Point',
            coordinates: [28.04, -26.2],
        });

        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });
        expect(() =>
            gpu.syncLayers([
                {
                    layerId: 'adversarial',
                    filePath: 'maps/bad.geojson',
                    geojson: adversarialCollection,
                },
            ]),
        ).not.toThrow();
        expect(gpu.getFeatureCount()).toBe(1);
        expect(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POINTS),
        ).toHaveLength(1);
        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — O(1) Lookup, GPU feature-state Hover, Animated Flow & Zero-Leak Dispose', () => {
    it('supports O(1) getFeatureByKey lookup and GPU feature-state hover transitions', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        gpu.syncLayers([
            {
                layerId: 'site-layer',
                filePath: 'maps/secunda.geojson',
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(29.1, -26.5),
                            properties: {
                                name: 'Tank Farm',
                                'edge-label': 'East Fence',
                            },
                        },
                        {
                            type: 'Feature',
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [29.1, -26.5],
                                    [29.2, -26.5],
                                ],
                            },
                            properties: { name: 'Feed Line' },
                        },
                    ],
                },
            },
        ]);

        const polyFeat = mock.getSourceFeatures(
            GEOJSON_GPU_SOURCE_IDS.POLYS,
        )[0];
        const lineFeat = mock.getSourceFeatures(
            GEOJSON_GPU_SOURCE_IDS.LINES,
        )[0];
        const polyKey = String(polyFeat.properties?._mvKey);
        const lineKey = String(lineFeat.properties?._mvKey);

        // O(1) lookup returns full metadata & resolved style
        const polyRec = gpu.getFeatureByKey(polyKey);
        expect(polyRec).toBeDefined();
        expect(polyRec?.layerId).toBe('site-layer');
        expect(polyRec?.filePath).toBe('maps/secunda.geojson');
        expect(polyRec?.featureIndex).toBe(0);
        expect(polyRec?.feature.properties?.name).toBe('Tank Farm');
        expect(polyRec?.sourceIds).toContain(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polyRec?.sourceIds).toContain(
            GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
        );

        // Hover polygon -> sets GPU feature-state { hover: true } on its sources
        gpu.setHoveredFeature(polyKey);
        expect(gpu.getHoveredFeatureKey()).toBe(polyKey);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${polyKey}`,
            ),
        ).toEqual({ hover: true });

        // Switch hover to line -> clears previous polygon hover and sets line hover
        gpu.setHoveredFeature(lineKey);
        expect(gpu.getHoveredFeatureKey()).toBe(lineKey);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${polyKey}`,
            ),
        ).toBeUndefined();
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.LINES}::${lineKey}`,
            ),
        ).toEqual({ hover: true });

        // Clear hover
        gpu.setHoveredFeature(null);
        expect(gpu.getHoveredFeatureKey()).toBeNull();
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.LINES}::${lineKey}`,
            ),
        ).toBeUndefined();

        gpu.dispose();
    });

    it('respects prefers-reduced-motion in setAnimatedFlowEnabled and cleans up rAF on disable/dispose', () => {
        const mock = createMockEngine();
        let rafSeq = 1;
        const rafCallbacks = new Map<number, FrameRequestCallback>();
        let reducedMotion = false;

        const mockWindow = {
            matchMedia: vi.fn(() => ({ matches: reducedMotion })),
            requestAnimationFrame: vi.fn((cb: FrameRequestCallback) => {
                const id = rafSeq++;
                rafCallbacks.set(id, cb);
                return id;
            }),
            cancelAnimationFrame: vi.fn((id: number) => {
                rafCallbacks.delete(id);
            }),
        } as unknown as Window;

        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
            ownerWindow: mockWindow,
        });

        // Start animation when reduced motion is off
        gpu.setAnimatedFlowEnabled(true);
        expect(gpu.isAnimatedFlowEnabled()).toBe(true);
        expect(rafCallbacks.size).toBe(1);

        // Step one frame past throttle threshold (110ms)
        const firstEntry = Array.from(rafCallbacks.entries())[0];
        rafCallbacks.delete(firstEntry[0]);
        firstEntry[1](200);
        expect(
            mock.paintProps
                .get(GEOJSON_GPU_LAYER_IDS.LINES_DASHED)
                ?.get('line-dasharray'),
        ).toEqual([0, 1, 3, 2]);
        expect(rafCallbacks.size).toBe(1);

        // Disable restores static paint & cancels pending rAF
        gpu.setAnimatedFlowEnabled(false);
        expect(gpu.isAnimatedFlowEnabled()).toBe(false);
        expect(rafCallbacks.size).toBe(0);
        expect(
            mock.paintProps
                .get(GEOJSON_GPU_LAYER_IDS.LINES_DASHED)
                ?.get('line-dasharray'),
        ).toEqual([4, 2]);
        expect(
            mock.paintProps
                .get(GEOJSON_GPU_LAYER_IDS.LINES_ARROWS)
                ?.get('icon-opacity'),
        ).toEqual(['get', '_mvArrowOpacity']);

        // When prefers-reduced-motion: reduce is active, animation stays disabled
        reducedMotion = true;
        gpu.setAnimatedFlowEnabled(true);
        expect(gpu.isAnimatedFlowEnabled()).toBe(false);
        expect(rafCallbacks.size).toBe(0);

        // Re-enable without reduced motion, then verify dispose() cancels rAF with zero leaks
        reducedMotion = false;
        gpu.setAnimatedFlowEnabled(true);
        expect(rafCallbacks.size).toBe(1);

        gpu.dispose();
        expect(gpu.isAnimatedFlowEnabled()).toBe(false);
        expect(rafCallbacks.size).toBe(0);
    });

    it('removes all registered layers before removing sources and clears all listeners on dispose()', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: true,
        });

        gpu.syncLayers([
            {
                layerId: 'cleanup-layer',
                filePath: 'maps/cleanup.geojson',
                geojson: {
                    type: 'Feature',
                    geometry: makeSquarePolygon(5, 5),
                    properties: { 'fill-pattern': 'dots' },
                },
            },
        ]);

        const polyKey = String(
            mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS)[0].properties
                ?._mvKey,
        );
        gpu.setHoveredFeature(polyKey);

        const totalRegisteredLayers = mock.layerOrder.length;
        expect(totalRegisteredLayers).toBeGreaterThan(10);
        expect(mock.listeners.get('style.load')?.size).toBe(1);

        gpu.dispose();

        // Every layer and source removed cleanly
        expect(mock.layerOrder).toHaveLength(0);
        expect(mock.sources.size).toBe(0);
        expect(mock.removedLayers).toHaveLength(totalRegisteredLayers);
        expect(mock.removedSources).toHaveLength(
            Object.values(GEOJSON_GPU_SOURCE_IDS).length,
        );
        expect(mock.listeners.get('style.load')?.size).toBe(0);
        expect(gpu.getFeatureCount()).toBe(0);
        expect(gpu.getHoveredFeatureKey()).toBeNull();
        expect(gpu.getProceduralHatchLayer().getPolygonCount()).toBe(0);

        // Second dispose() is an idempotent safe no-op
        expect(() => gpu.dispose()).not.toThrow();
    });

    it('uses activeFeatureExpr on all dashed polygon/line sub-layers and indexes compacted features by _mvOrigFeatureIndex', () => {
        const mock = createMockEngine();
        const gpu = new GeoJsonGpuLayer(mock.engine);

        const expectedActiveExpr = [
            'any',
            ['boolean', ['feature-state', 'hover'], false],
            ['boolean', ['feature-state', 'highlight'], false],
        ];
        const dashedLayerIds = [
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASHED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DOTTED,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.POLYS_OUTLINE_RAIL_TICKS,
            GEOJSON_GPU_LAYER_IDS.LINES_DASHED,
            GEOJSON_GPU_LAYER_IDS.LINES_DOTTED,
            GEOJSON_GPU_LAYER_IDS.LINES_DASH_DOT,
            GEOJSON_GPU_LAYER_IDS.LINES_LONG_DASH,
            GEOJSON_GPU_LAYER_IDS.LINES_RAIL_TICKS,
        ];
        for (const layerId of dashedLayerIds) {
            const spec = mock.layers.get(layerId) as LayerSpecification & {
                paint?: Record<string, unknown>;
            };
            expect(spec).toBeDefined();
            const lineWidth = spec.paint?.['line-width'] as unknown[];
            expect(Array.isArray(lineWidth)).toBe(true);
            expect(lineWidth[0]).toBe('case');
            expect(lineWidth[1]).toEqual(expectedActiveExpr);
        }

        // Filtered/compacted features carrying _mvOrigFeatureIndex must highlight by original index
        gpu.syncLayers([
            {
                layerId: 'filtered-routes',
                filePath: 'maps/routes.geojson',
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: {
                                type: 'LineString',
                                coordinates: [
                                    [29.1, -26.5],
                                    [29.2, -26.5],
                                ],
                            },
                            properties: {
                                name: 'Surviving Route #5',
                                dashArray: '6, 6',
                                _mvOrigFeatureIndex: 5,
                            },
                        },
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(29.3, -26.5),
                            properties: {
                                name: 'Surviving Zone #9',
                                dashArray: '2, 4',
                                _mvOrigFeatureIndex: 9,
                            },
                        },
                    ],
                },
            },
        ]);

        // Highlighting compacted index 0 must NOT match when _mvOrigFeatureIndex is 5
        gpu.setHighlightByFeature('filtered-routes', 0);
        expect(gpu.getHighlightedFeatureKeys()).toHaveLength(0);

        // Highlighting original index 5 highlights the dashed line and stores featureIndex = 5
        gpu.setHighlightByFeature('filtered-routes', 5);
        const highlighted5 = gpu.getHighlightedFeatureKeys();
        expect(highlighted5).toHaveLength(1);
        expect(highlighted5[0].startsWith('filtered-routes::5::')).toBe(true);
        expect(gpu.getFeatureByKey(highlighted5[0])?.featureIndex).toBe(5);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.LINES}::${highlighted5[0]}`,
            ),
        ).toEqual({ highlight: true, hover: true });

        // Highlighting original index 9 highlights the dashed polygon and stores featureIndex = 9
        gpu.setHighlightByFeature('filtered-routes', 9);
        const highlighted9 = gpu.getHighlightedFeatureKeys();
        expect(highlighted9).toHaveLength(1);
        expect(highlighted9[0].startsWith('filtered-routes::9::')).toBe(true);
        expect(gpu.getFeatureByKey(highlighted9[0])?.featureIndex).toBe(9);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${highlighted9[0]}`,
            ),
        ).toEqual({ highlight: true, hover: true });

        gpu.dispose();
    });

    it('highlights features by (layerId, featureIndex) via GPU feature-state, clears cleanly, avoids quadratic pattern dimming, refreshes labelTheme, and guards pre-style-load sprite uploads', () => {
        let styleLoaded = true;
        const mock = createMockEngine();
        const rawMap = mock.engine.getRawMap()!;
        rawMap.isStyleLoaded = () => styleLoaded;

        const gpu = new GeoJsonGpuLayer(mock.engine, {
            supportsProceduralHatch: false,
            labelTheme: 'light',
        });

        gpu.syncLayers([
            {
                layerId: 'survey-layer',
                filePath: 'maps/survey.geojson',
                styleOverride: { opacityMultiplier: 0.5 },
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: {
                                type: 'GeometryCollection',
                                geometries: [
                                    makeSquarePolygon(29.1, -26.5),
                                    {
                                        type: 'LineString',
                                        coordinates: [
                                            [29.1, -26.5],
                                            [29.2, -26.5],
                                        ],
                                    },
                                ],
                            },
                            properties: {
                                name: 'Compound Site',
                                'fill-pattern': 'diagonal-ne',
                                'fill-pattern-opacity': 0.6,
                                'edge-label': 'Boundary Alpha',
                            },
                        },
                        {
                            type: 'Feature',
                            geometry: makeSquarePolygon(29.3, -26.5),
                            properties: { name: 'Neighbor Block' },
                        },
                    ],
                },
            },
        ]);

        // P2-1: _mvPatternOpacity must stay 1 (NOT opacityMultiplier=0.5) to prevent quadratic dimming
        const polys = mock.getSourceFeatures(GEOJSON_GPU_SOURCE_IDS.POLYS);
        expect(polys[0].properties?._mvUsePatternFallback).toBe(true);
        expect(polys[0].properties?._mvPatternOpacity).toBe(1);

        // P1-3: setHighlightByFeature highlights every leaf emitted for featureIndex 0
        gpu.setHighlightByFeature('survey-layer', 0);
        const highlighted = gpu.getHighlightedFeatureKeys();
        expect(highlighted).toHaveLength(2);
        expect(
            highlighted.every((k) => k.startsWith('survey-layer::0::')),
        ).toBe(true);
        const polyKey = highlighted.find((k) =>
            gpu
                .getFeatureByKey(k)
                ?.sourceIds.includes(GEOJSON_GPU_SOURCE_IDS.POLYS),
        )!;
        const lineKey = highlighted.find((k) =>
            gpu
                .getFeatureByKey(k)
                ?.sourceIds.includes(GEOJSON_GPU_SOURCE_IDS.LINES),
        )!;
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${polyKey}`,
            ),
        ).toEqual({ highlight: true, hover: true });
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.LINES}::${lineKey}`,
            ),
        ).toEqual({ highlight: true, hover: true });

        // Switch highlight to featureIndex 1 -> clears prior feature 0 keys
        gpu.setHighlightByFeature('survey-layer', 1);
        expect(gpu.getHighlightedFeatureKeys()).toHaveLength(1);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${polyKey}`,
            ),
        ).toBeUndefined();
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.LINES}::${lineKey}`,
            ),
        ).toBeUndefined();

        // Clearing highlight with null clears all highlights while preserving active hover
        const feat1Key = gpu.getHighlightedFeatureKeys()[0];
        gpu.setHoveredFeature(feat1Key);
        gpu.setHighlightByFeature(null);
        expect(gpu.getHighlightedFeatureKeys()).toHaveLength(0);
        expect(
            mock.featureStates.get(
                `${GEOJSON_GPU_SOURCE_IDS.POLYS}::${feat1Key}`,
            ),
        ).toEqual({ hover: true });

        // P2-2: setLabelTheme re-renders active edge-label pills in the new theme
        const lightLabels = mock.getSourceFeatures(
            GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
        );
        expect(lightLabels.length).toBeGreaterThan(0);
        const lightSpriteId = String(
            lightLabels[0].properties?._mvLabelSpriteId,
        );
        expect(lightSpriteId).toContain(':light:');

        gpu.setLabelTheme('dark');
        expect(gpu.getLabelTheme()).toBe('dark');
        const darkLabels = mock.getSourceFeatures(
            GEOJSON_GPU_SOURCE_IDS.EDGE_LABELS,
        );
        const darkSpriteId = String(darkLabels[0].properties?._mvLabelSpriteId);
        expect(darkSpriteId).toContain(':dark:');
        expect(darkSpriteId).not.toBe(lightSpriteId);
        expect(mock.images.has(darkSpriteId)).toBe(true);

        // P2-9b: When style is not yet loaded, uploadSpriteIfLive defers cleanly without throwing or adding
        styleLoaded = false;
        const addImageSpy = rawMap.addImage as ReturnType<typeof vi.fn>;
        const addCallsBefore = addImageSpy.mock.calls.length;
        expect(() => gpu.setLabelTheme('auto')).not.toThrow();
        expect(addImageSpy.mock.calls.length).toBe(addCallsBefore);

        gpu.dispose();
    });
});

describe('GeoJsonGpuLayer — Pure Cartographic Helper Exports', () => {
    it('classifies dash presets and selects cardinal/midpoint edge-label anchors accurately', () => {
        expect(classifyDashPreset('', false)).toBe('solid');
        expect(classifyDashPreset('8 4', false)).toBe('dashed');
        expect(classifyDashPreset('6 4', false)).toBe('dashed');
        expect(classifyDashPreset('2 5', false)).toBe('dotted');
        expect(classifyDashPreset('10 4 2 4', false)).toBe('dash-dot');
        expect(classifyDashPreset('14 6', false)).toBe('long-dash');
        expect(classifyDashPreset('2 8', true)).toBe('rail-ticks');
        expect(classifyDashPreset('1 3', false)).toBe('dotted');
        expect(classifyDashPreset('16 4', false)).toBe('long-dash');

        // Open line 'auto' selects exact midpoint
        const mid = selectEdgeLabelAnchorLngLat(
            [
                [0, 0],
                [10, 0],
            ],
            'auto',
        );
        expect(mid).toEqual([5, 0]);

        // Closed ring 'auto' defaults to NE corner
        const ring = makeSquarePolygon(10, 20, 2).coordinates[0];
        expect(selectEdgeLabelAnchorLngLat(ring, 'auto')).toEqual([12, 22]);
        expect(selectEdgeLabelAnchorLngLat(ring, 'SW')).toEqual([10, 20]);
        expect(selectEdgeLabelAnchorLngLat(ring, 'SE')).toEqual([12, 20]);
        expect(selectEdgeLabelAnchorLngLat(ring, 'NW')).toEqual([10, 22]);
    });
});
