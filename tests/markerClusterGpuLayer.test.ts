import type {
    IControl,
    MapOptions,
    SourceSpecification,
    StyleSpecification,
} from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    MapEngine,
    type MapLibreEngineInstanceLike,
} from '../src/engine/mapEngine';
import {
    buildClusterIconImageExpression,
    buildGeodesicCirclePolygon,
    CLUSTER_SLICE_QUANT_STEPS,
    computeSemanticClusterPalette,
    ELEVATION_SCRUB_PIN_ID,
    evaluateClusterSpriteIdFromProps,
    GPU_LAYER_IDS,
    GPU_SOURCE_IDS,
    type GpuLinkEdgeInput,
    type GpuMarkerInput,
    MarkerClusterGpuLayer,
    OTHER_CLUSTER_BUCKET_INDEX,
    OTHER_CLUSTER_COLOR,
    ROUTING_ORIGIN_PIN_ID,
    SEARCH_RESULT_PIN_ID,
} from '../src/engine/markerClusterGpuLayer';
import { GeoLatLng } from '../src/geo/latLng';
import { SpriteAtlas } from '../src/icons/spriteAtlas';
import { WebGLContextPool } from '../src/vector/webglPool';

interface MockGeoSourceRecord {
    spec: SourceSpecification;
    data: any;
    setData: ReturnType<typeof vi.fn>;
    updateData: ReturnType<typeof vi.fn>;
    getClusterExpansionZoom?: ReturnType<typeof vi.fn>;
    getClusterLeaves?: ReturnType<typeof vi.fn>;
}

interface MockMapHarness {
    instance: MapLibreEngineInstanceLike;
    layerOrder: string[];
    layers: Map<string, any>;
    sources: Map<string, MockGeoSourceRecord>;
    images: Map<string, any>;
    paintProps: Map<string, Map<string, unknown>>;
    layoutProps: Map<string, Map<string, unknown>>;
    featureStates: Map<string, Record<string, unknown>>;
    setFeatureStateCalls: Array<{
        source: string;
        id: string | number;
        state: Record<string, unknown>;
    }>;
    removeFeatureStateCalls: Array<{
        source: string;
        id?: string | number;
        key?: string;
    }>;
    emit(event: string, payload?: unknown): void;
}

function createMock2dCanvasContext(width: number, height: number): any {
    const rgba = new Uint8ClampedArray(width * height * 4);
    for (let i = 3; i < rgba.length; i += 4) {
        rgba[i] = 255;
    }
    return {
        scale: vi.fn(),
        save: vi.fn(),
        restore: vi.fn(),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        quadraticCurveTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        arc: vi.fn(),
        ellipse: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
        fillText: vi.fn(),
        measureText: vi.fn((text: string) => ({ width: text.length * 6.5 })),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => ({
            width: w,
            height: h,
            data: new Uint8ClampedArray(w * h * 4).fill(200),
        })),
        fillStyle: '',
        strokeStyle: '',
        lineWidth: 1,
        lineCap: 'butt',
        lineJoin: 'miter',
        globalAlpha: 1,
        font: '',
        textAlign: 'left',
        textBaseline: 'alphabetic',
    };
}

function installMockCanvasOnDocument(doc: Document): () => void {
    const origCreate = doc.createElement.bind(doc);
    const spy = vi.spyOn(doc, 'createElement').mockImplementation(((
        tagName: string,
        options?: any,
    ) => {
        const el = origCreate(tagName, options);
        if (tagName.toLowerCase() === 'canvas') {
            const canvas = el as HTMLCanvasElement;
            canvas.getContext = vi.fn(() =>
                createMock2dCanvasContext(
                    canvas.width || 64,
                    canvas.height || 64,
                ),
            ) as any;
            canvas.toDataURL = vi.fn(
                () => 'data:image/png;base64,MOCK_PIN_PNG',
            );
        }
        return el;
    }) as any);
    return () => spy.mockRestore();
}

function createMockMapHarness(options: MapOptions): MockMapHarness {
    const layers = new Map<string, any>();
    const layerOrder: string[] = [];
    const sources = new Map<string, MockGeoSourceRecord>();
    const images = new Map<string, any>();
    const paintProps = new Map<string, Map<string, unknown>>();
    const layoutProps = new Map<string, Map<string, unknown>>();
    const featureStates = new Map<string, Record<string, unknown>>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const onceListeners = new Map<string, Set<(ev: unknown) => void>>();
    const controls = new Set<IControl>();

    let center: [number, number] = Array.isArray(options.center)
        ? [options.center[0], options.center[1]]
        : [0, 0];
    let zoom = typeof options.zoom === 'number' ? options.zoom : 1;

    const addSourceRecord = (id: string, spec: SourceSpecification) => {
        const rec: MockGeoSourceRecord = {
            spec,
            data: spec.type === 'geojson' ? spec.data : null,
            setData: vi.fn((next: any) => {
                rec.data = next;
            }),
            updateData: vi.fn(),
        };
        sources.set(id, rec);
    };

    const style = options.style as StyleSpecification | undefined;
    if (style && typeof style === 'object') {
        for (const [id, spec] of Object.entries(style.sources ?? {})) {
            addSourceRecord(id, spec);
        }
        for (const layer of style.layers ?? []) {
            layers.set(layer.id, layer);
            layerOrder.push(layer.id);
        }
    }

    const canvas = document.createElement('canvas');

    const harness: MockMapHarness = {
        instance: null as unknown as MapLibreEngineInstanceLike,
        layerOrder,
        layers,
        sources,
        images,
        paintProps,
        layoutProps,
        featureStates,
        setFeatureStateCalls: [],
        removeFeatureStateCalls: [],
        emit(event: string, payload?: unknown) {
            const set = listeners.get(event);
            if (set) {
                for (const fn of Array.from(set)) {
                    fn(payload);
                }
            }
            const onceSet = onceListeners.get(event);
            if (onceSet) {
                onceListeners.delete(event);
                for (const fn of Array.from(onceSet)) {
                    fn(payload);
                }
            }
        },
    };

    const instance: MapLibreEngineInstanceLike = {
        getCenter: () => ({ lng: center[0], lat: center[1] }),
        getZoom: () => zoom,
        getBounds: () => ({
            getSouth: () => center[1] - 1,
            getWest: () => center[0] - 1,
            getNorth: () => center[1] + 1,
            getEast: () => center[0] + 1,
        }),
        getBearing: () => 0,
        getPitch: () => 0,
        jumpTo: vi.fn((opts: any) => {
            if (opts.center) center = [opts.center[0], opts.center[1]];
            if (typeof opts.zoom === 'number') zoom = opts.zoom;
        }),
        easeTo: vi.fn(),
        flyTo: vi.fn(),
        fitBounds: vi.fn(),
        setStyle: vi.fn(),
        isStyleLoaded: () => true,
        addSource: vi.fn((id: string, spec: SourceSpecification) => {
            addSourceRecord(id, spec);
        }),
        getSource: vi.fn((id: string) => sources.get(id)),
        removeSource: vi.fn((id: string) => {
            sources.delete(id);
        }),
        addLayer: vi.fn((layer: any, beforeId?: string) => {
            layers.set(layer.id, layer);
            const existingIdx = layerOrder.indexOf(layer.id);
            if (existingIdx >= 0) layerOrder.splice(existingIdx, 1);
            if (beforeId) {
                const idx = layerOrder.indexOf(beforeId);
                if (idx >= 0) {
                    layerOrder.splice(idx, 0, layer.id);
                    return;
                }
            }
            layerOrder.push(layer.id);
        }),
        getLayer: vi.fn((id: string) => layers.get(id)),
        removeLayer: vi.fn((id: string) => {
            layers.delete(id);
            const idx = layerOrder.indexOf(id);
            if (idx >= 0) layerOrder.splice(idx, 1);
        }),
        setPaintProperty: vi.fn(
            (layerId: string, name: string, value: unknown) => {
                let map = paintProps.get(layerId);
                if (!map) {
                    map = new Map();
                    paintProps.set(layerId, map);
                }
                map.set(name, value);
            },
        ),
        setLayoutProperty: vi.fn(
            (layerId: string, name: string, value: unknown) => {
                let map = layoutProps.get(layerId);
                if (!map) {
                    map = new Map();
                    layoutProps.set(layerId, map);
                }
                map.set(name, value);
            },
        ),
        setFilter: vi.fn(),
        setFeatureState: vi.fn(
            (
                target: { source: string; id: string | number },
                state: Record<string, unknown>,
            ) => {
                harness.setFeatureStateCalls.push({
                    source: target.source,
                    id: target.id,
                    state: { ...state },
                });
                const key = `${target.source}:${target.id}`;
                featureStates.set(key, {
                    ...(featureStates.get(key) ?? {}),
                    ...state,
                });
            },
        ),
        removeFeatureState: vi.fn(
            (
                target: { source: string; id?: string | number },
                key?: string,
            ) => {
                harness.removeFeatureStateCalls.push({
                    source: target.source,
                    id: target.id,
                    key,
                });
                if (target.id === undefined) {
                    for (const k of Array.from(featureStates.keys())) {
                        if (k.startsWith(`${target.source}:`)) {
                            featureStates.delete(k);
                        }
                    }
                    return;
                }
                const fullKey = `${target.source}:${target.id}`;
                if (!key) {
                    featureStates.delete(fullKey);
                } else {
                    const existing = featureStates.get(fullKey);
                    if (existing) {
                        const next = { ...existing };
                        delete next[key];
                        if (Object.keys(next).length === 0) {
                            featureStates.delete(fullKey);
                        } else {
                            featureStates.set(fullKey, next);
                        }
                    }
                }
            },
        ),
        addControl: vi.fn((c: IControl) => {
            controls.add(c);
        }),
        removeControl: vi.fn((c: IControl) => {
            controls.delete(c);
        }),
        project: vi.fn(() => ({ x: 100, y: 100 })),
        unproject: vi.fn(() => ({ lng: 0, lat: 0 })),
        queryRenderedFeatures: vi.fn(() => []),
        resize: vi.fn(),
        getCanvas: () => canvas,
        remove: vi.fn(),
        hasImage: vi.fn((id: string) => images.has(id)),
        addImage: vi.fn((id: string, img: any, opts?: any) => {
            images.set(id, { img, opts });
        }),
        removeImage: vi.fn((id: string) => {
            images.delete(id);
        }),
        on: vi.fn((type: string, fnOrLayer: any, fn?: any) => {
            const cb = typeof fnOrLayer === 'function' ? fnOrLayer : fn;
            if (!cb) return;
            let set = listeners.get(type);
            if (!set) {
                set = new Set();
                listeners.set(type, set);
            }
            set.add(cb);
        }),
        off: vi.fn((type: string, fnOrLayer: any, fn?: any) => {
            const cb = typeof fnOrLayer === 'function' ? fnOrLayer : fn;
            if (!cb) return;
            listeners.get(type)?.delete(cb);
        }),
        once: vi.fn((type: string, cb: (ev: unknown) => void) => {
            let set = onceListeners.get(type);
            if (!set) {
                set = new Set();
                onceListeners.set(type, set);
            }
            set.add(cb);
        }),
    };

    harness.instance = instance;
    return harness;
}

describe('MarkerClusterGpuLayer (Pure-WebGL v7.0)', () => {
    const cleanups: Array<() => void> = [];

    afterEach(() => {
        while (cleanups.length > 0) {
            cleanups.pop()?.();
        }
    });

    function createFixture(
        layerOptions?: ConstructorParameters<typeof MarkerClusterGpuLayer>[1],
    ) {
        const restoreCanvas = installMockCanvasOnDocument(document);
        cleanups.push(restoreCanvas);

        const container = document.createElement('div');
        document.body.appendChild(container);
        cleanups.push(() => container.remove());

        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const atlas = new SpriteAtlas({ doc: document, pixelRatio: 2 });
        let harness!: MockMapHarness;

        const engine = new MapEngine({
            container,
            pool,
            spriteAtlas: atlas,
            center: [52.3676, 4.9041],
            zoom: 12,
            mapFactory: (opts) => {
                harness = createMockMapHarness(opts);
                return harness.instance;
            },
        });
        cleanups.push(() => engine.destroy());

        const gpuLayer = new MarkerClusterGpuLayer(engine, layerOptions);
        cleanups.push(() => gpuLayer.dispose());

        return { engine, atlas, harness, gpuLayer };
    }

    it('registers all 7 GPU sources and 13 layers in exact bottom-to-top cartographic z-order', () => {
        const { harness } = createFixture();

        for (const sourceId of Object.values(GPU_SOURCE_IDS)) {
            expect(harness.sources.has(sourceId)).toBe(true);
        }

        const expectedOrder = [
            GPU_LAYER_IDS.LINKS,
            GPU_LAYER_IDS.ORDER_ROUTES,
            GPU_LAYER_IDS.CALCULATED_ROUTES,
            GPU_LAYER_IDS.GPS_ACCURACY_FILL,
            GPU_LAYER_IDS.GPS_ACCURACY_OUTLINE,
            GPU_LAYER_IDS.GPS_DOT,
            GPU_LAYER_IDS.MARKERS_UNCLUSTERED,
            GPU_LAYER_IDS.MARKERS_LABELS,
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
            GPU_LAYER_IDS.SPECIAL_PINS,
            GPU_LAYER_IDS.PINDROP_RING_FILL,
            GPU_LAYER_IDS.PINDROP_RING_LINE,
            GPU_LAYER_IDS.PINDROP_PIN,
        ];

        let prevIndex = -1;
        for (const layerId of expectedOrder) {
            const idx = harness.layerOrder.indexOf(layerId);
            expect(idx).toBeGreaterThan(prevIndex);
            prevIndex = idx;
        }

        const markersSourceSpec = harness.sources.get(GPU_SOURCE_IDS.MARKERS)
            ?.spec as any;
        expect(markersSourceSpec.type).toBe('geojson');
        expect(markersSourceSpec.promoteId).toBe('_mvId');
        expect(markersSourceSpec.cluster).toBe(true);
        expect(markersSourceSpec.clusterMaxZoom).toBe(22);
        for (let i = 0; i < 8; i++) {
            expect(markersSourceSpec.clusterProperties[`c${i}`]).toBeDefined();
        }

        const linksSourceSpec = harness.sources.get(GPU_SOURCE_IDS.LINKS)
            ?.spec as any;
        expect(linksSourceSpec.promoteId).toBe('_mvEdgeId');
    });

    it('renders all 5 pin shapes, 10+ colors, Lucide & fa-* icons, emojis, and 1–4 corner badges via SpriteAtlas', () => {
        const { engine, harness, gpuLayer } = createFixture();

        const shapes = [
            'circle',
            'square',
            'star',
            'penta',
            'simple-circle',
        ] as const;
        const colors = [
            'red',
            'orange',
            'yellow',
            'blue',
            'cyan',
            'purple',
            'violet',
            'pink',
            'green',
            'black',
            '#14b8a6',
            'rgb(99, 102, 241)',
        ];
        const icons: Array<{ icon: string; prefix?: string }> = [
            { icon: 'lucide:compass' },
            { icon: 'fa-coffee', prefix: 'fas' },
            { icon: 'fa-bicycle', prefix: 'fas' },
            { icon: '🏔️' },
            { icon: 'AB' },
            { icon: 'lucide:camera' },
            { icon: 'fa-utensils', prefix: 'fas' },
            { icon: '🌲' },
            { icon: 'fa-star', prefix: 'far' },
            { icon: 'lucide:tent' },
            { icon: '📍' },
            { icon: '7' },
        ];

        const markers: GpuMarkerInput[] = colors.map((color, idx) => {
            const badgeCount = idx % 5; // 0, 1, 2, 3, 4 corner badges
            const badges = Array.from({ length: badgeCount }, (_, bIdx) => ({
                badge: bIdx === 0 ? '★' : String(bIdx + 1),
                backColor: bIdx % 2 === 0 ? '#dc2626' : '#0f172a',
                textColor: '#ffffff',
                border: '1px solid #ffffff',
            }));
            return {
                id: `m-${idx}`,
                location: new GeoLatLng(52.3 + idx * 0.01, 4.9 + idx * 0.01),
                title: `Pin ${idx}`,
                subtitle: `Folder/${idx}`,
                tags: [`#tag${idx}`],
                opacity: idx === 0 ? 0.8 : 1,
                icon: {
                    shape: shapes[idx % shapes.length],
                    markerColor: color,
                    iconColor: '#ffffff',
                    icon: icons[idx].icon,
                    prefix: icons[idx].prefix,
                    badges,
                },
            };
        });

        gpuLayer.syncMarkers(markers);
        expect(gpuLayer.getMarkerCount()).toBe(12);

        const fc = engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.MARKERS);
        expect(fc?.features).toHaveLength(12);

        const uniqueSpriteIds = new Set<string>();
        for (let idx = 0; idx < 12; idx++) {
            const feature = fc!.features[idx];
            const props = feature.properties!;
            expect(props._mvId).toBe(`m-${idx}`);
            expect(props._mvSpriteId).toMatch(/^mv-pin:[0-9a-f]{8}$/);
            uniqueSpriteIds.add(props._mvSpriteId);

            // Verify anchor: 'center' for simple-circle, 'bottom' for teardrop/pointed shapes
            const expectedAnchor =
                shapes[idx % shapes.length] === 'simple-circle'
                    ? 'center'
                    : 'bottom';
            expect(props._mvAnchor).toBe(expectedAnchor);

            // Trigger lazy styleimagemissing upload onto MapLibre
            harness.emit('styleimagemissing', { id: props._mvSpriteId });
            expect(harness.images.has(props._mvSpriteId)).toBe(true);
            const uploaded = harness.images.get(props._mvSpriteId);
            expect(uploaded.img.width).toBeGreaterThan(0);
            expect(uploaded.img.height).toBeGreaterThan(0);
            expect(uploaded.opts.pixelRatio).toBe(2);
            expect(uploaded.opts.sdf).toBe(false);
        }

        // All 12 distinct icon specs synthesized distinct sprite IDs
        expect(uniqueSpriteIds.size).toBe(12);
        expect(gpuLayer.getMarkerById('m-5')?.title).toBe('Pin 5');
    });

    it('quantizes top-7 semantic cluster colors (c0..c7) and synthesizes light/dark donut rings via styleimagemissing', () => {
        const { engine, harness, gpuLayer } = createFixture({
            darkMode: false,
        });

        // 9 distinct colors: top 7 occupy c0..c6, remaining 2 overflow to c7 (#64748b)
        const colorSpecs: Array<[string, number]> = [
            ['#ef4444', 10], // c0
            ['#3b82f6', 8], // c1
            ['#10b981', 6], // c2
            ['#f59e0b', 5], // c3
            ['#8b5cf6', 4], // c4
            ['#ec4899', 3], // c5
            ['#06b6d4', 2], // c6
            ['#84cc16', 1], // c7 overflow
            ['#a855f7', 1], // c7 overflow
        ];

        const markers: GpuMarkerInput[] = [];
        let seq = 0;
        for (const [color, count] of colorSpecs) {
            for (let i = 0; i < count; i++) {
                markers.push({
                    id: `c-pin-${seq++}`,
                    location: [52.36 + seq * 0.0002, 4.9 + seq * 0.0002],
                    title: `Cluster Pin ${seq}`,
                    icon: { shape: 'circle', markerColor: color },
                });
            }
        }

        gpuLayer.syncMarkers(markers);

        const palette = gpuLayer.getClusterPalette();
        expect(palette).toHaveLength(7);
        expect(palette[0]).toBe('#ef4444');
        expect(palette[6]).toBe('#06b6d4');

        // Verify overflow markers got _mvColorBucket === 7
        const fc = engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.MARKERS)!;
        const overflowFeatures = fc.features.filter(
            (f) => f.properties?._mvColorBucket === OTHER_CLUSTER_BUCKET_INDEX,
        );
        expect(overflowFeatures).toHaveLength(2);

        // Evaluate light-mode cluster sprite ID and synthesize via styleimagemissing
        const gen = gpuLayer.getPaletteGeneration();
        const lightClusterId = evaluateClusterSpriteIdFromProps(
            {
                point_count: 40,
                c0: 10,
                c1: 8,
                c2: 6,
                c7: 2,
            },
            palette,
            gen,
            false,
        );
        expect(lightClusterId).toContain(`mv-cluster:g${gen}-l:40:`);
        expect(lightClusterId).toContain(encodeURIComponent('#ef4444'));
        expect(lightClusterId).toContain(
            encodeURIComponent(OTHER_CLUSTER_COLOR),
        );
        expect(lightClusterId.endsWith(':40')).toBe(true);

        harness.emit('styleimagemissing', { id: lightClusterId });
        expect(harness.images.has(lightClusterId)).toBe(true);
        const lightImg = harness.images.get(lightClusterId).img;
        expect(lightImg.width).toBe(40 * 2); // 40px @ 2x pixelRatio
        expect(lightImg.height).toBe(40 * 2);

        // Toggle dark mode -> cluster layer icon-image switches to `-d` suffix AND prunes stale `-l` GPU cluster sprites
        gpuLayer.setDarkMode(true);
        expect(gpuLayer.isDarkMode()).toBe(true);
        expect(harness.images.has(lightClusterId)).toBe(false);
        const updatedExpr = harness.layoutProps
            .get(GPU_LAYER_IDS.MARKERS_CLUSTERS)
            ?.get('icon-image') as unknown[];
        expect(updatedExpr[0]).toBe('concat');
        expect(updatedExpr[1]).toBe(`mv-cluster:g${gen}-d:`);

        const darkClusterId = evaluateClusterSpriteIdFromProps(
            { point_count: 150, c0: 100, c1: 50 },
            palette,
            gen,
            true,
        );
        expect(darkClusterId).toContain(`mv-cluster:g${gen}-d:44:`);
        harness.emit('styleimagemissing', { id: darkClusterId });
        expect(harness.images.has(darkClusterId)).toBe(true);
        expect(harness.images.get(darkClusterId).img.width).toBe(44 * 2);

        // Disabling clustering prunes all remaining mv-cluster:* sprites from GPU memory
        gpuLayer.setClusteringEnabled(false);
        expect(harness.images.has(darkClusterId)).toBe(false);
        gpuLayer.setClusteringEnabled(true);

        // Verify quantization: 100/50 and 101/49 produce identical quantized bucket weights
        const qA = evaluateClusterSpriteIdFromProps(
            { point_count: 150, c0: 100, c1: 50 },
            palette,
            gen,
            true,
        );
        const qB = evaluateClusterSpriteIdFromProps(
            { point_count: 150, c0: 101, c1: 49 },
            palette,
            gen,
            true,
        );
        expect(qA).toBe(qB);
        expect(CLUSTER_SLICE_QUANT_STEPS).toBe(20);

        // Pure helper sanity checks
        expect(computeSemanticClusterPalette(['#aaa', '#bbb', '#aaa'])).toEqual(
            ['#aaa', '#bbb'],
        );
        const emptyExpr = buildClusterIconImageExpression(
            [],
            0,
            false,
        ) as unknown[];
        expect(emptyExpr[0]).toBe('concat');
    });

    it('uses Technique #4 incremental updateGeoJsonData for upsertMarker/removeMarker when palette is unchanged and falls back only on palette change', () => {
        const { engine, harness, gpuLayer } = createFixture();

        gpuLayer.syncMarkers([
            {
                id: 'a',
                location: [52.37, 4.89],
                title: 'Alpha',
                icon: { shape: 'circle', markerColor: '#ef4444' },
            },
            {
                id: 'b',
                location: [52.38, 4.9],
                title: 'Beta',
                icon: { shape: 'circle', markerColor: '#ef4444' },
            },
            {
                id: 'c',
                location: [52.39, 4.91],
                title: 'Gamma',
                icon: { shape: 'square', markerColor: '#3b82f6' },
            },
        ]);

        const markerSrc = harness.sources.get(GPU_SOURCE_IDS.MARKERS)!;
        markerSrc.setData.mockClear();
        markerSrc.updateData.mockClear();
        const genBefore = gpuLayer.getPaletteGeneration();

        // 1. Add marker with existing palette color -> incremental updateData({ add })
        gpuLayer.upsertMarker({
            id: 'd',
            location: [52.4, 4.92],
            title: 'Delta',
            icon: { shape: 'star', markerColor: '#3b82f6' },
        });
        expect(markerSrc.updateData).toHaveBeenCalledTimes(1);
        expect(markerSrc.setData).not.toHaveBeenCalled();
        expect(markerSrc.updateData.mock.calls[0][0].add).toHaveLength(1);
        expect(markerSrc.updateData.mock.calls[0][0].add[0].id).toBe('d');
        expect(gpuLayer.getPaletteGeneration()).toBe(genBefore);

        // 2. Update existing marker coordinates & title (same color) -> incremental updateData({ update })
        gpuLayer.upsertMarker({
            id: 'a',
            location: [52.375, 4.895],
            title: 'Alpha Moved',
            icon: { shape: 'circle', markerColor: '#ef4444' },
        });
        expect(markerSrc.updateData).toHaveBeenCalledTimes(2);
        expect(markerSrc.setData).not.toHaveBeenCalled();
        expect(markerSrc.updateData.mock.calls[1][0].update).toHaveLength(1);
        expect(markerSrc.updateData.mock.calls[1][0].update[0].id).toBe('a');
        expect(
            markerSrc.updateData.mock.calls[1][0].update[0].newGeometry
                .coordinates,
        ).toEqual([4.895, 52.375]);

        // 3. Remove marker without changing palette -> incremental updateData({ remove })
        const removed = gpuLayer.removeMarker('b');
        expect(removed).toBe(true);
        expect(gpuLayer.removeMarker('non-existent')).toBe(false);
        expect(markerSrc.updateData).toHaveBeenCalledTimes(3);
        expect(markerSrc.setData).not.toHaveBeenCalled();
        expect(markerSrc.updateData.mock.calls[2][0]).toEqual({
            remove: ['b'],
        });
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.MARKERS)?.features,
        ).toHaveLength(3);

        // 4. Upsert marker with a brand-new 3rd color (palette has < 7 colors) -> full rebuild
        gpuLayer.upsertMarker({
            id: 'e',
            location: [52.41, 4.93],
            title: 'Epsilon',
            icon: { shape: 'penta', markerColor: '#10b981' },
        });
        expect(markerSrc.setData).toHaveBeenCalledTimes(1);
        expect(gpuLayer.getPaletteGeneration()).toBe(genBefore + 1);
        expect(gpuLayer.getClusterPalette()).toContain('#10b981');
    });

    it('inspectCluster distinguishes spread clusters (zoom) vs. co-located/maxZoom stacks (picker with iconDataUrl) and supports getClusterHoverPreview', async () => {
        const { harness, gpuLayer } = createFixture();

        gpuLayer.syncMarkers([
            {
                id: 'p1',
                location: [52.3676, 4.9041],
                title: 'Amsterdam Central',
                subtitle: 'Netherlands/Stations',
                tags: ['#rail', '#transit'],
                icon: {
                    shape: 'circle',
                    markerColor: '#ef4444',
                    icon: 'lucide:train',
                },
            },
            {
                id: 'p2',
                location: [52.367601, 4.904101],
                title: 'Canal Coffee',
                subtitle: 'Netherlands/Cafes',
                tags: ['#coffee'],
                icon: {
                    shape: 'square',
                    markerColor: '#3b82f6',
                    icon: 'fa-coffee',
                    prefix: 'fas',
                },
            },
            {
                id: 'p3',
                location: [52.52, 13.405],
                title: 'Berlin Hbf',
                subtitle: 'Germany/Stations',
                icon: {
                    shape: 'star',
                    markerColor: '#10b981',
                    icon: 'lucide:star',
                },
            },
            {
                id: 'p4',
                location: [48.8566, 2.3522],
                title: 'Paris Gare du Nord',
                icon: {
                    shape: 'circle',
                    markerColor: '#f59e0b',
                },
            },
        ]);

        const markerSrc = harness.sources.get(GPU_SOURCE_IDS.MARKERS)!;

        // Case A: Promise-based MapLibre v5 mock — spatially spread cluster -> kind: 'zoom'
        markerSrc.getClusterExpansionZoom = vi.fn(async () => 11); // GL zoom 11 -> canonical 12
        markerSrc.getClusterLeaves = vi.fn(async () => [
            {
                type: 'Feature',
                id: 'p1',
                geometry: { type: 'Point', coordinates: [4.9041, 52.3676] },
                properties: { _mvId: 'p1' },
            },
            {
                type: 'Feature',
                id: 'p3',
                geometry: { type: 'Point', coordinates: [13.405, 52.52] },
                properties: { _mvId: 'p3' },
            },
            {
                type: 'Feature',
                id: 'p4',
                geometry: { type: 'Point', coordinates: [2.3522, 48.8566] },
                properties: { _mvId: 'p4' },
            },
        ]);

        const zoomRes = await gpuLayer.inspectCluster(42, [51.5, 6.0], 6, 22);
        expect(zoomRes.kind).toBe('zoom');
        if (zoomRes.kind === 'zoom') {
            expect(zoomRes.targetCanonicalZoom).toBe(12);
            expect(zoomRes.leafCount).toBe(3);
            expect(zoomRes.previewTitles).toEqual([
                'Amsterdam Central',
                'Berlin Hbf',
                'Paris Gare du Nord',
            ]);
        }

        // Hover preview returns up to 3 titles + sanitized colors
        const preview = await gpuLayer.getClusterHoverPreview(42, 12);
        expect(preview).toEqual({
            count: 12,
            titles: ['Amsterdam Central', 'Berlin Hbf', 'Paris Gare du Nord'],
            colors: ['#ef4444', '#10b981', '#f59e0b'],
        });

        // Case B: Co-located stacked pins (< 1e-5 deg spread) -> kind: 'picker' with PNG iconDataUrl
        markerSrc.getClusterExpansionZoom = vi.fn(async () => 18);
        markerSrc.getClusterLeaves = vi.fn(async () => [
            {
                type: 'Feature',
                id: 'p1',
                geometry: { type: 'Point', coordinates: [4.9041, 52.3676] },
                properties: { _mvId: 'p1' },
            },
            {
                type: 'Feature',
                id: 'p2',
                geometry: { type: 'Point', coordinates: [4.904101, 52.367601] },
                properties: { _mvId: 'p2' },
            },
        ]);

        const stackedRes = await gpuLayer.inspectCluster(
            99,
            [52.3676, 4.9041],
            10,
            22,
        );
        expect(stackedRes.kind).toBe('picker');
        if (stackedRes.kind === 'picker') {
            expect(stackedRes.items).toHaveLength(2);
            expect(stackedRes.items[0].id).toBe('p1');
            expect(stackedRes.items[0].title).toBe('Amsterdam Central');
            expect(stackedRes.items[0].subtitle).toBe('Netherlands/Stations');
            expect(stackedRes.items[0].tags).toEqual(['#rail', '#transit']);
            expect(stackedRes.items[0].color).toBe('#ef4444');
            expect(stackedRes.items[0].iconDataUrl).toBe(
                'data:image/png;base64,MOCK_PIN_PNG',
            );
            expect(stackedRes.items[1].id).toBe('p2');
            expect(stackedRes.items[1].iconDataUrl).toBe(
                'data:image/png;base64,MOCK_PIN_PNG',
            );
        }

        // Case C: Callback-based mock where expansionZoom > maxGlZoom -> kind: 'picker'
        markerSrc.getClusterExpansionZoom = vi.fn(
            (_id: number, cb: (err: unknown, zoom?: number) => void) => {
                cb(null, 23); // > canonicalZoomToMapLibre(22) === 21
            },
        );
        markerSrc.getClusterLeaves = vi.fn(
            (
                _id: number,
                _limit: number,
                _offset: number,
                cb: (err: unknown, features?: GeoJSON.Feature[]) => void,
            ) => {
                cb(null, [
                    {
                        type: 'Feature',
                        id: 'p1',
                        geometry: {
                            type: 'Point',
                            coordinates: [4.9041, 52.3676],
                        },
                        properties: { _mvId: 'p1' },
                    },
                    {
                        type: 'Feature',
                        id: 'p3',
                        geometry: {
                            type: 'Point',
                            coordinates: [13.405, 52.52],
                        },
                        properties: { _mvId: 'p3' },
                    },
                ]);
            },
        );

        const maxZoomOverflowRes = await gpuLayer.inspectCluster(
            105,
            [52.4, 8.0],
            14,
            22,
        );
        expect(maxZoomOverflowRes.kind).toBe('picker');

        // Case D: Current zoom already at maxCanonicalZoom -> kind: 'picker'
        markerSrc.getClusterExpansionZoom = vi.fn(async () => 18);
        const atMaxRes = await gpuLayer.inspectCluster(
            106,
            [52.4, 8.0],
            22,
            22,
        );
        expect(atMaxRes.kind).toBe('picker');
    });

    it('performs O(deg(v)) feature-state hover dimming on mv-links and mv-markers-unclustered with exact reset', () => {
        const { harness, gpuLayer } = createFixture();

        gpuLayer.syncMarkers([
            {
                id: 'A',
                location: [52.0, 4.0],
                title: 'A',
                icon: { markerColor: '#ef4444' },
            },
            {
                id: 'B',
                location: [52.1, 4.1],
                title: 'B',
                icon: { markerColor: '#ef4444' },
            },
            {
                id: 'C',
                location: [52.2, 4.2],
                title: 'C',
                icon: { markerColor: '#ef4444' },
            },
            {
                id: 'D',
                location: [52.3, 4.3],
                title: 'D',
                icon: { markerColor: '#3b82f6' },
            },
            {
                id: 'E',
                location: [52.4, 4.4],
                title: 'E',
                icon: { markerColor: '#3b82f6' },
            },
            {
                id: 'ISOLATED',
                location: [52.5, 4.5],
                title: 'Isolated',
                icon: { markerColor: '#10b981' },
            },
        ]);

        const edges: GpuLinkEdgeInput[] = [
            {
                id: 'e-AB',
                fromId: 'A',
                toId: 'B',
                from: [52.0, 4.0],
                to: [52.1, 4.1],
                color: '#ef4444',
                width: 2.5,
            },
            {
                id: 'e-AC',
                fromId: 'A',
                toId: 'C',
                from: [52.0, 4.0],
                to: [52.2, 4.2],
                color: '#ef4444',
                width: 2.5,
            },
            {
                id: 'e-DE',
                fromId: 'D',
                toId: 'E',
                from: [52.3, 4.3],
                to: [52.4, 4.4],
                color: '#3b82f6',
                width: 2,
            },
        ];
        gpuLayer.setLinks(edges);

        harness.setFeatureStateCalls.length = 0;
        harness.removeFeatureStateCalls.length = 0;

        // Hover A (deg = 2 -> touches ONLY markers A, B, C and edges e-AB, e-AC)
        gpuLayer.setHoveredMarker('A');
        expect(gpuLayer.getHoveredMarkerId()).toBe('A');
        expect(gpuLayer.isLinkDimActive()).toBe(true);

        const focusedMarkerCalls = harness.setFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.MARKERS)
            .map((c) => c.id)
            .sort();
        const focusedEdgeCalls = harness.setFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.LINKS)
            .map((c) => c.id)
            .sort();
        expect(focusedMarkerCalls).toEqual(['A', 'B', 'C']);
        expect(focusedEdgeCalls).toEqual(['e-AB', 'e-AC']);

        // Verify dimmed paint expressions: 0.95 focused vs 0.12 dimmed on mv-links
        const linkOpacityExpr = harness.paintProps
            .get(GPU_LAYER_IDS.LINKS)
            ?.get('line-opacity');
        expect(linkOpacityExpr).toEqual([
            'case',
            ['boolean', ['feature-state', 'focus'], false],
            0.95,
            0.12,
        ]);

        // Move hover to D -> resets ONLY A, B, C, e-AB, e-AC, then focuses D, E, e-DE
        harness.setFeatureStateCalls.length = 0;
        harness.removeFeatureStateCalls.length = 0;
        gpuLayer.setHoveredMarker('D');

        const removedMarkers = harness.removeFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.MARKERS)
            .map((c) => c.id)
            .sort();
        const removedEdges = harness.removeFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.LINKS)
            .map((c) => c.id)
            .sort();
        expect(removedMarkers).toEqual(['A', 'B', 'C']);
        expect(removedEdges).toEqual(['e-AB', 'e-AC']);

        const nextMarkers = harness.setFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.MARKERS)
            .map((c) => c.id)
            .sort();
        const nextEdges = harness.setFeatureStateCalls
            .filter((c) => c.source === GPU_SOURCE_IDS.LINKS)
            .map((c) => c.id)
            .sort();
        expect(nextMarkers).toEqual(['D', 'E']);
        expect(nextEdges).toEqual(['e-DE']);

        // Hover isolated marker -> clears D/E/e-DE focus and disables link dimming
        gpuLayer.setHoveredMarker('ISOLATED');
        expect(gpuLayer.isLinkDimActive()).toBe(false);
        expect(harness.featureStates.size).toBe(0);

        // Re-focus A then clear with null -> exact reset
        gpuLayer.setHoveredMarker('A');
        expect(gpuLayer.isLinkDimActive()).toBe(true);
        gpuLayer.setHoveredMarker(null);
        expect(gpuLayer.getHoveredMarkerId()).toBeNull();
        expect(gpuLayer.isLinkDimActive()).toBe(false);
        expect(harness.featureStates.size).toBe(0);
    });

    it('renders pure-WGS84 geodesic GPS ring, routes, elevation scrub dot, PinDrop overlay, runtime toggles, and disposes with zero leaks', () => {
        const { engine, harness, gpuLayer } = createFixture({
            markerLabels: 'off',
        });

        // 1. Pure WGS84 geodesic ring accuracy check (Amsterdam, 250 m radius)
        const center = new GeoLatLng(52.3676, 4.9041);
        const poly = buildGeodesicCirclePolygon(center, 250, 48);
        expect(poly.type).toBe('Polygon');
        expect(poly.coordinates[0]).toHaveLength(49); // 48 vertices + closing vertex
        expect(poly.coordinates[0][0]).toEqual(poly.coordinates[0][48]);
        for (const [lng, lat] of poly.coordinates[0]) {
            const dist = center.distanceTo({ lat, lng });
            expect(Math.abs(dist - 250)).toBeLessThan(1.0);
        }

        // 2. Live GPS state + clear
        gpuLayer.setGpsState({
            location: center,
            accuracyMeters: 120,
            headingDegrees: 90,
            color: '#0ea5e9',
        });
        const gpsFc = engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.GPS)!;
        expect(gpsFc.features).toHaveLength(2);
        expect(gpsFc.features[0].geometry.type).toBe('Polygon');
        expect(gpsFc.features[0].properties?._mvGpsPart).toBe('accuracy');
        expect(gpsFc.features[1].geometry.type).toBe('Point');
        expect(gpsFc.features[1].properties?._mvGpsPart).toBe('dot');

        gpuLayer.setGpsState(null);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.GPS)?.features,
        ).toHaveLength(0);

        // 3. Document-order & calculated routes
        gpuLayer.setOrderRoutes([
            {
                id: 'order-1',
                coordinates: [
                    [52.36, 4.89],
                    [52.37, 4.9],
                    [52.38, 4.91],
                ],
                color: '#f97316',
            },
        ]);
        gpuLayer.setCalculatedRoutes([
            {
                id: 'gh-route-1',
                coordinates: [
                    [52.36, 4.89],
                    [52.375, 4.905],
                ],
                color: '#2563eb',
                width: 5,
            },
        ]);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.ORDER_ROUTES)?.features,
        ).toHaveLength(1);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.CALCULATED_ROUTES)
                ?.features,
        ).toHaveLength(1);

        // 4. Special pins: search, routing origin, and live ElevationProfile scrub dot
        gpuLayer.setSearchPin([52.37, 4.9], 'Dam Square');
        gpuLayer.setRoutingOriginPin([52.36, 4.88], 'Start');
        gpuLayer.setElevationScrubCoord([52.365, 4.895]);

        const specialFc = engine.getTrackedGeoJsonData(
            GPU_SOURCE_IDS.SPECIAL_PINS,
        )!;
        expect(specialFc.features).toHaveLength(3);
        const scrubFeature = specialFc.features.find(
            (f) => f.id === ELEVATION_SCRUB_PIN_ID,
        );
        expect(scrubFeature?.properties?._mvAnchor).toBe('center');
        expect(scrubFeature?.properties?._mvSpriteId).toMatch(
            /^mv-shape:circle:/,
        );
        expect(
            specialFc.features.some((f) => f.id === SEARCH_RESULT_PIN_ID),
        ).toBe(true);
        expect(
            specialFc.features.some((f) => f.id === ROUTING_ORIGIN_PIN_ID),
        ).toBe(true);

        // Clearing elevation scrub dot preserves search & routing-origin pins
        gpuLayer.setElevationScrubCoord(null);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.SPECIAL_PINS)?.features,
        ).toHaveLength(2);

        // 5. PinDrop overlay (ring + pin) and clear
        gpuLayer.setPinDropState({
            location: [52.37, 4.91],
            accuracyMeters: 50,
            color: '#ef4444',
            label: 'New pin',
        });
        const pinDropFc = engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.PINDROP)!;
        expect(pinDropFc.features).toHaveLength(2);
        expect(pinDropFc.features[0].properties?._mvPinDropPart).toBe('ring');
        expect(pinDropFc.features[1].properties?._mvPinDropPart).toBe('pin');

        gpuLayer.setPinDropState(null);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.PINDROP)?.features,
        ).toHaveLength(0);

        // 6. Marker labels mode transitions ('off' -> 'right' -> 'left' -> 'off')
        gpuLayer.syncMarkers([
            {
                id: 'lbl-1',
                location: [52.37, 4.9],
                title: 'Rijksmuseum',
                icon: { shape: 'circle', markerColor: '#2563eb' },
            },
        ]);
        expect(
            engine.getTrackedGeoJsonData(GPU_SOURCE_IDS.MARKERS)?.features[0]
                .properties?._mvLabelSpriteId,
        ).toBeUndefined();

        gpuLayer.setMarkerLabelsMode('right');
        expect(gpuLayer.getMarkerLabelsMode()).toBe('right');
        expect(
            harness.layoutProps
                .get(GPU_LAYER_IDS.MARKERS_LABELS)
                ?.get('icon-anchor'),
        ).toBe('left');
        const rightLabelId = engine.getTrackedGeoJsonData(
            GPU_SOURCE_IDS.MARKERS,
        )?.features[0].properties?._mvLabelSpriteId as string;
        expect(rightLabelId).toMatch(/^mv-label:light:[0-9a-f]{8}$/);
        harness.emit('styleimagemissing', { id: rightLabelId });
        expect(harness.images.has(rightLabelId)).toBe(true);

        // Switching 'right' -> 'left' updates anchor/offset without rebuilding GeoJSON
        const markerSrc = harness.sources.get(GPU_SOURCE_IDS.MARKERS)!;
        markerSrc.setData.mockClear();
        gpuLayer.setMarkerLabelsMode('left');
        expect(markerSrc.setData).not.toHaveBeenCalled();
        expect(
            harness.layoutProps
                .get(GPU_LAYER_IDS.MARKERS_LABELS)
                ?.get('icon-anchor'),
        ).toBe('right');

        // 7. setClusteringEnabled recreates mv-markers beneath mv-special-pins
        gpuLayer.setClusteringEnabled(false);
        expect(gpuLayer.isClusteringEnabled()).toBe(false);
        const unclusteredSpec = harness.sources.get(GPU_SOURCE_IDS.MARKERS)
            ?.spec as any;
        expect(unclusteredSpec?.cluster).toBe(false);
        expect(
            harness.layerOrder.indexOf(GPU_LAYER_IDS.MARKERS_CLUSTERS),
        ).toBeLessThan(harness.layerOrder.indexOf(GPU_LAYER_IDS.SPECIAL_PINS));
        expect(gpuLayer.getHitTestLayerIds()).not.toContain(
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
        );

        gpuLayer.setClusteringEnabled(true, 64);
        expect(gpuLayer.isClusteringEnabled()).toBe(true);
        expect(gpuLayer.getClusterRadius()).toBe(64);
        expect(gpuLayer.getHitTestLayerIds()).toContain(
            GPU_LAYER_IDS.MARKERS_CLUSTERS,
        );

        // 8. Zero-leak dispose()
        gpuLayer.dispose();
        for (const layerId of Object.values(GPU_LAYER_IDS)) {
            expect(harness.layers.has(layerId)).toBe(false);
        }
        for (const sourceId of Object.values(GPU_SOURCE_IDS)) {
            expect(harness.sources.has(sourceId)).toBe(false);
        }
        expect(gpuLayer.getMarkerCount()).toBe(0);

        // Safe no-ops after dispose
        expect(() => gpuLayer.setGpsState({ location: center })).not.toThrow();
        expect(() => gpuLayer.setHoveredMarker('lbl-1')).not.toThrow();
        expect(() => gpuLayer.dispose()).not.toThrow();
    });
});
