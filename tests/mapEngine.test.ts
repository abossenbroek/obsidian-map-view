import type {
    CustomRenderMethodInput,
    IControl,
    LayerSpecification,
    Map as MapLibreMap,
    MapOptions,
    ResourceType,
    SourceSpecification,
    StyleSpecification,
} from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    applyGeoJsonDiffToCollection,
    BASE_BG_LAYER_ID,
    BASEMAP_SPRITE_ID,
    type BasemapLayerBundle,
    MapEngine,
    type MapLibreEngineInstanceLike,
    MAX_ENGINE_PIXEL_RATIO,
    OVERLAY_ANCHOR_LAYER_ID,
} from '../src/engine/mapEngine';
import {
    computeFramePatternAnchor,
    createStickyPatternAnchorState,
    ProceduralHatchLayer,
    projectRingsToUnwrappedMercator01,
    supportsProceduralHatch,
    triangulateLngLatPolygonWithHoles,
    triangulatePolygonWithHoles,
} from '../src/engine/proceduralHatchLayer';
import { GeoLatLng, GeoLatLngBounds } from '../src/geo/latLng';
import { SDF_SPRITE_IDS } from '../src/icons/spriteAtlas';
import { WebGLContextPool } from '../src/vector/webglPool';

interface MockGeoSourceRecord {
    spec: SourceSpecification;
    data: any;
    setData: ReturnType<typeof vi.fn>;
    updateData: ReturnType<typeof vi.fn>;
}

interface MockMapHarness {
    instance: MapLibreEngineInstanceLike;
    options: MapOptions;
    layerOrder: string[];
    layers: Map<string, any>;
    sources: Map<string, MockGeoSourceRecord>;
    images: Map<string, any>;
    paintProps: Map<string, Map<string, unknown>>;
    layoutProps: Map<string, Map<string, unknown>>;
    filters: Map<string, unknown>;
    featureStates: Map<string, Record<string, unknown>>;
    controls: Set<IControl>;
    setStyleCalls: Array<StyleSpecification | string>;
    setGlyphsCalls: Array<string | null | undefined>;
    addSpriteCalls: Array<{ id: string; url: string }>;
    removeSpriteCalls: string[];
    jumpToCalls: any[];
    easeToCalls: any[];
    flyToCalls: any[];
    fitBoundsCalls: any[];
    renderCalls: number;
    resizeCalls: number;
    removed: boolean;
    handlers: Record<
        string,
        {
            enabled: boolean;
            enable: ReturnType<typeof vi.fn>;
            disable: ReturnType<typeof vi.fn>;
        }
    >;
    emit(event: string, payload?: unknown): void;
    completeStyleLoad(): void;
}

function createMockMapHarness(
    options: MapOptions,
    autoFireStyleLoad = true,
): MockMapHarness {
    const layers = new Map<string, any>();
    const layerOrder: string[] = [];
    const sources = new Map<string, MockGeoSourceRecord>();
    const images = new Map<string, any>();
    const paintProps = new Map<string, Map<string, unknown>>();
    const layoutProps = new Map<string, Map<string, unknown>>();
    const filters = new Map<string, unknown>();
    const featureStates = new Map<string, Record<string, unknown>>();
    const controls = new Set<IControl>();
    const listeners = new Map<string, Set<(ev: unknown) => void>>();
    const onceListeners = new Map<string, Set<(ev: unknown) => void>>();

    let center: [number, number] = Array.isArray(options.center)
        ? [options.center[0], options.center[1]]
        : [0, 0];
    let zoom = typeof options.zoom === 'number' ? options.zoom : 1;
    let bearing = typeof options.bearing === 'number' ? options.bearing : 0;
    let pitch = typeof options.pitch === 'number' ? options.pitch : 0;
    let styleLoaded = false;

    const makeHandler = () => {
        const h = {
            enabled: options.interactive !== false,
            enable: vi.fn(() => {
                h.enabled = true;
            }),
            disable: vi.fn(() => {
                h.enabled = false;
            }),
        };
        return h;
    };

    const handlers = {
        dragPan: makeHandler(),
        scrollZoom: makeHandler(),
        boxZoom: makeHandler(),
        doubleClickZoom: makeHandler(),
        touchZoomRotate: makeHandler(),
        keyboard: makeHandler(),
        dragRotate: makeHandler(),
        touchPitch: makeHandler(),
    };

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

    const applyInitialStyleSpec = (
        style: StyleSpecification | string | undefined,
    ) => {
        layers.clear();
        layerOrder.length = 0;
        sources.clear();
        paintProps.clear();
        layoutProps.clear();
        filters.clear();
        featureStates.clear();
        images.clear();

        if (style && typeof style === 'object') {
            for (const [id, spec] of Object.entries(style.sources ?? {})) {
                addSourceRecord(id, spec);
            }
            for (const layer of style.layers ?? []) {
                layers.set(layer.id, layer);
                layerOrder.push(layer.id);
            }
        }
    };

    applyInitialStyleSpec(options.style as StyleSpecification | string);
    if (autoFireStyleLoad) {
        styleLoaded = true;
    }

    const canvas = document.createElement('canvas');
    canvas.toDataURL = vi.fn(() => 'data:image/png;base64,MOCK_SNAPSHOT');

    const harness: MockMapHarness = {
        instance: null as unknown as MapLibreEngineInstanceLike,
        options,
        layerOrder,
        layers,
        sources,
        images,
        paintProps,
        layoutProps,
        filters,
        featureStates,
        controls,
        setStyleCalls: [],
        setGlyphsCalls: [],
        addSpriteCalls: [],
        removeSpriteCalls: [],
        jumpToCalls: [],
        easeToCalls: [],
        flyToCalls: [],
        fitBoundsCalls: [],
        renderCalls: 0,
        resizeCalls: 0,
        removed: false,
        handlers,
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
        completeStyleLoad() {
            styleLoaded = true;
            harness.emit('style.load');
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
        getBearing: () => bearing,
        getPitch: () => pitch,
        setMaxZoom: vi.fn(),
        jumpTo: vi.fn((opts: any) => {
            harness.jumpToCalls.push(opts);
            if (opts.center) center = [opts.center[0], opts.center[1]];
            if (typeof opts.zoom === 'number') zoom = opts.zoom;
            if (typeof opts.bearing === 'number') bearing = opts.bearing;
            if (typeof opts.pitch === 'number') pitch = opts.pitch;
            harness.emit('moveend');
        }),
        easeTo: vi.fn((opts: any) => {
            harness.easeToCalls.push(opts);
            if (opts.center) center = [opts.center[0], opts.center[1]];
            if (typeof opts.zoom === 'number') zoom = opts.zoom;
            if (typeof opts.bearing === 'number') bearing = opts.bearing;
            if (typeof opts.pitch === 'number') pitch = opts.pitch;
            harness.emit('moveend');
        }),
        flyTo: vi.fn((opts: any) => {
            harness.flyToCalls.push(opts);
            if (opts.center) center = [opts.center[0], opts.center[1]];
            if (typeof opts.zoom === 'number') zoom = opts.zoom;
            if (typeof opts.bearing === 'number') bearing = opts.bearing;
            if (typeof opts.pitch === 'number') pitch = opts.pitch;
            harness.emit('moveend');
        }),
        fitBounds: vi.fn(
            (bounds: [[number, number], [number, number]], opts?: any) => {
                harness.fitBoundsCalls.push({ bounds, opts });
                center = [
                    (bounds[0][0] + bounds[1][0]) / 2,
                    (bounds[0][1] + bounds[1][1]) / 2,
                ];
                if (typeof opts?.maxZoom === 'number') {
                    zoom = opts.maxZoom;
                }
            },
        ),
        setStyle: vi.fn((style: StyleSpecification | string) => {
            harness.setStyleCalls.push(style);
            styleLoaded = false;
            applyInitialStyleSpec(style);
            if (autoFireStyleLoad) {
                harness.completeStyleLoad();
            }
        }),
        setGlyphs: vi.fn((glyphsUrl: string | null | undefined) => {
            harness.setGlyphsCalls.push(glyphsUrl);
        }),
        addSprite: vi.fn((id: string, url: string) => {
            harness.addSpriteCalls.push({ id, url });
        }),
        removeSprite: vi.fn((id: string) => {
            harness.removeSpriteCalls.push(id);
        }),
        isStyleLoaded: () => styleLoaded,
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
        setFilter: vi.fn((layerId: string, filter: unknown) => {
            filters.set(layerId, filter);
        }),
        setFeatureState: vi.fn(
            (target: any, state: Record<string, unknown>) => {
                const k = `${target.source}:${target.sourceLayer ?? ''}:${target.id}`;
                featureStates.set(k, {
                    ...(featureStates.get(k) ?? {}),
                    ...state,
                });
            },
        ),
        removeFeatureState: vi.fn((target: any, key?: string) => {
            if (target.id === undefined) {
                const prefix = `${target.source}:${target.sourceLayer ?? ''}:`;
                for (const k of Array.from(featureStates.keys())) {
                    if (k.startsWith(prefix)) featureStates.delete(k);
                }
                return;
            }
            const k = `${target.source}:${target.sourceLayer ?? ''}:${target.id}`;
            if (key === undefined) {
                featureStates.delete(k);
            } else {
                const curr = featureStates.get(k);
                if (curr) {
                    delete curr[key];
                }
            }
        }),
        hasImage: vi.fn((id: string) => images.has(id)),
        addImage: vi.fn((id: string, img: any, opts?: any) => {
            images.set(id, { img, opts });
        }),
        removeImage: vi.fn((id: string) => {
            images.delete(id);
        }),
        addControl: vi.fn((ctrl: IControl) => {
            controls.add(ctrl);
        }),
        removeControl: vi.fn((ctrl: IControl) => {
            controls.delete(ctrl);
        }),
        project: vi.fn((lnglat: [number, number]) => ({
            x: lnglat[0] * 10,
            y: lnglat[1] * 10,
        })),
        unproject: vi.fn((pt: any) => {
            const x = Array.isArray(pt) ? pt[0] : pt.x;
            const y = Array.isArray(pt) ? pt[1] : pt.y;
            return { lng: x / 10, lat: y / 10 };
        }),
        queryRenderedFeatures: vi.fn(
            () => [{ id: 42, properties: { name: 'Pin' } }] as any,
        ),
        resize: vi.fn(() => {
            harness.resizeCalls++;
        }),
        getCanvas: () => canvas,
        triggerRepaint: vi.fn(),
        remove: vi.fn(() => {
            harness.removed = true;
        }),
        on: vi.fn((type: string, listenerOrLayer: any, listener?: any) => {
            const key =
                typeof listenerOrLayer === 'string'
                    ? `${type}:${listenerOrLayer}`
                    : type;
            const fn =
                typeof listenerOrLayer === 'function'
                    ? listenerOrLayer
                    : listener;
            if (!fn) return;
            let set = listeners.get(key);
            if (!set) {
                set = new Set();
                listeners.set(key, set);
            }
            set.add(fn);
        }),
        off: vi.fn((type: string, listenerOrLayer: any, listener?: any) => {
            const key =
                typeof listenerOrLayer === 'string'
                    ? `${type}:${listenerOrLayer}`
                    : type;
            const fn =
                typeof listenerOrLayer === 'function'
                    ? listenerOrLayer
                    : listener;
            if (!fn) return;
            listeners.get(key)?.delete(fn);
        }),
        once: vi.fn((type: string, listener: (ev: unknown) => void) => {
            let set = onceListeners.get(type);
            if (!set) {
                set = new Set();
                onceListeners.set(type, set);
            }
            set.add(listener);
        }),
        redraw: vi.fn(() => {
            harness.renderCalls++;
        }),
        ...handlers,
    };

    harness.instance = instance;
    return harness;
}

function makeRasterBasemap(
    id: string,
    bg: string,
    extraLayers: LayerSpecification[] = [],
): BasemapLayerBundle {
    return {
        mode: 'persistent-swap',
        backgroundColor: bg,
        sources: {
            [`src-${id}`]: {
                type: 'raster',
                tiles: [`https://tiles.example.test/${id}/{z}/{x}/{y}.png`],
                tileSize: 256,
            },
        },
        layers: [
            {
                id: `layer-${id}`,
                type: 'raster',
                source: `src-${id}`,
            },
            ...extraLayers,
        ],
    };
}

function computeTriangulatedArea(
    vertices: number[],
    indices: number[],
): number {
    let area = 0;
    for (let i = 0; i < indices.length; i += 3) {
        const i0 = indices[i] * 2;
        const i1 = indices[i + 1] * 2;
        const i2 = indices[i + 2] * 2;
        const ax = vertices[i0];
        const ay = vertices[i0 + 1];
        const bx = vertices[i1];
        const by = vertices[i1 + 1];
        const cx = vertices[i2];
        const cy = vertices[i2 + 1];
        area += Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax)) * 0.5;
    }
    return area;
}

function createMockWebGLContext(
    mode: 'webgl2' | 'webgl1-deriv' | 'webgl1-plain',
    options?: {
        withVaoExt?: boolean;
        viewportWidth?: number;
        viewportHeight?: number;
    },
) {
    const liveBuffers = new Set<object>();
    const liveVaos = new Set<object>();
    const liveShaders = new Set<object>();
    const livePrograms = new Set<object>();
    const callOrder: string[] = [];
    let drawCalls = 0;

    const vaoExt =
        mode !== 'webgl2' && options?.withVaoExt
            ? {
                  bindVertexArrayOES: vi.fn((vao: unknown) => {
                      callOrder.push(
                          vao === null ? 'bindVaoOES(null)' : 'bindVaoOES(obj)',
                      );
                  }),
                  createVertexArrayOES: vi.fn(() => ({ kind: 'vao-oes' })),
                  deleteVertexArrayOES: vi.fn(),
              }
            : null;

    const base: Record<string, any> = {
        drawingBufferWidth: options?.viewportWidth ?? 800,
        drawingBufferHeight: options?.viewportHeight ?? 600,
        VERTEX_SHADER: 0x8b31,
        FRAGMENT_SHADER: 0x8b30,
        COMPILE_STATUS: 0x8b81,
        LINK_STATUS: 0x8b82,
        ARRAY_BUFFER: 0x8892,
        ELEMENT_ARRAY_BUFFER: 0x8893,
        STATIC_DRAW: 0x88e4,
        FLOAT: 0x1406,
        TRIANGLES: 0x0004,
        UNSIGNED_SHORT: 0x1403,
        UNSIGNED_INT: 0x1405,
        CULL_FACE: 0x0b44,
        BLEND: 0x0be2,
        ONE: 1,
        ONE_MINUS_SRC_ALPHA: 0x0303,
        VERSION: 0x1f02,
        getParameter: vi.fn((p: number) =>
            p === 0x1f02
                ? mode === 'webgl2'
                    ? 'WebGL 2.0 (OpenGL ES 3.0)'
                    : 'WebGL 1.0'
                : null,
        ),
        getExtension: vi.fn((name: string) => {
            if (
                mode === 'webgl1-deriv' &&
                name === 'OES_standard_derivatives'
            ) {
                return {};
            }
            if (mode === 'webgl1-deriv' && name === 'OES_element_index_uint') {
                return {};
            }
            if (name === 'OES_vertex_array_object') {
                return vaoExt;
            }
            return null;
        }),
        createShader: vi.fn(() => {
            const s = { kind: 'shader' };
            liveShaders.add(s);
            return s;
        }),
        shaderSource: vi.fn(),
        compileShader: vi.fn(),
        getShaderParameter: vi.fn(() => true),
        deleteShader: vi.fn((s: object) => {
            liveShaders.delete(s);
        }),
        createProgram: vi.fn(() => {
            const p = { kind: 'program' };
            livePrograms.add(p);
            return p;
        }),
        attachShader: vi.fn(),
        linkProgram: vi.fn(),
        getProgramParameter: vi.fn(() => true),
        deleteProgram: vi.fn((p: object) => {
            livePrograms.delete(p);
        }),
        useProgram: vi.fn(),
        getAttribLocation: vi.fn(() => 0),
        getUniformLocation: vi.fn((_p: unknown, name: string) => ({ name })),
        createBuffer: vi.fn(() => {
            const b = { kind: 'buffer' };
            liveBuffers.add(b);
            return b;
        }),
        deleteBuffer: vi.fn((b: object) => {
            liveBuffers.delete(b);
        }),
        bindBuffer: vi.fn((target: number) => {
            callOrder.push(
                target === 0x8892 ? 'bindBuffer(ARRAY)' : 'bindBuffer(ELEMENT)',
            );
        }),
        bufferData: vi.fn(),
        enableVertexAttribArray: vi.fn(() => {
            callOrder.push('enableVertexAttribArray');
        }),
        disableVertexAttribArray: vi.fn(() => {
            callOrder.push('disableVertexAttribArray');
        }),
        vertexAttribPointer: vi.fn(),
        uniformMatrix4fv: vi.fn(),
        uniform4f: vi.fn(),
        uniform2f: vi.fn(),
        uniform1f: vi.fn(),
        uniform1i: vi.fn(),
        disable: vi.fn(),
        enable: vi.fn(),
        blendFunc: vi.fn(),
        drawElements: vi.fn(() => {
            callOrder.push('drawElements');
            drawCalls++;
        }),
    };

    if (mode === 'webgl2') {
        base.createVertexArray = vi.fn(() => {
            const vao = { kind: 'vao' };
            liveVaos.add(vao);
            return vao;
        });
        base.deleteVertexArray = vi.fn((vao: object) => {
            liveVaos.delete(vao);
        });
        base.bindVertexArray = vi.fn();
    }

    return {
        gl: base as unknown as WebGL2RenderingContext,
        vaoExt,
        callOrder,
        getStats: () => ({
            liveBuffers: liveBuffers.size,
            liveVaos: liveVaos.size,
            liveShaders: liveShaders.size,
            livePrograms: livePrograms.size,
            drawCalls,
        }),
    };
}

describe('MapEngine (Pure-WebGL v7.0)', () => {
    const containers: HTMLElement[] = [];

    const makeContainer = (): HTMLElement => {
        const el = document.createElement('div');
        document.body.appendChild(el);
        containers.push(el);
        return el;
    };

    afterEach(() => {
        for (const el of containers.splice(0)) {
            el.remove();
        }
        vi.restoreAllMocks();
    });

    it('converts canonical 256 px <-> 512 px zoom cleanly across setView, getZoom, flyTo, easeTo, and fitBounds', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });
        let harness!: MockMapHarness;
        const engine = new MapEngine({
            container: makeContainer(),
            center: [52.37, 4.89],
            zoom: 12,
            pool,
            mapFactory: (opts) => {
                harness = createMockMapHarness(opts);
                return harness.instance;
            },
        });

        // Initial zoom 12 canonical -> 11 MapLibre
        expect(harness.options.zoom).toBe(11);
        expect(engine.getZoom()).toBe(12);
        expect(engine.getCenter().lat).toBeCloseTo(52.37, 5);
        expect(engine.getCenter().lng).toBeCloseTo(4.89, 5);

        // setView (canonical 15 -> MapLibre 14)
        engine.setView(new GeoLatLng(-26.5, 29.2), 15);
        expect(harness.jumpToCalls.at(-1)?.zoom).toBe(14);
        expect(harness.jumpToCalls.at(-1)?.center).toEqual([29.2, -26.5]);
        expect(engine.getZoom()).toBe(15);

        // flyTo (canonical 8 -> MapLibre 7)
        engine.flyTo([48.85, 2.35], 8, { bearing: 35, pitch: 45 });
        expect(harness.flyToCalls.at(-1)?.zoom).toBe(7);
        expect(engine.getZoom()).toBe(8);
        expect(engine.getBearing()).toBe(35);
        expect(engine.getPitch()).toBe(45);

        // resetNorthPitch
        engine.resetNorthPitch();
        expect(engine.getBearing()).toBe(0);
        expect(engine.getPitch()).toBe(0);

        // zoomIn / zoomOut
        engine.zoomIn(2);
        expect(engine.getZoom()).toBe(10);
        engine.zoomOut(1);
        expect(engine.getZoom()).toBe(9);

        // fitBounds converts maxZoom 16 canonical -> 15 MapLibre
        const bounds = new GeoLatLngBounds(
            new GeoLatLng(-27.0, 28.5),
            new GeoLatLng(-26.0, 29.5),
        );
        engine.fitBounds(bounds, { maxZoom: 16, padding: 32 });
        expect(harness.fitBoundsCalls).toHaveLength(1);
        expect(harness.fitBoundsCalls[0].bounds).toEqual([
            [28.5, -27.0],
            [29.5, -26.0],
        ]);
        expect(harness.fitBoundsCalls[0].opts.maxZoom).toBe(15);
        expect(engine.getZoom()).toBe(16);

        engine.destroy();
    });

    it('swaps persistent basemaps (Satellite -> OSM -> PMTiles -> Hybrid -> Dark) with ZERO setStyle() calls while keeping overlays above mv-overlay-anchor', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });
        let harness!: MockMapHarness;
        const engine = new MapEngine({
            container: makeContainer(),
            initialBasemap: makeRasterBasemap('satellite', '#0b1120'),
            pool,
            mapFactory: (opts) => {
                harness = createMockMapHarness(opts);
                return harness.instance;
            },
        });

        // Register overlay source + layer + custom hatch layer above anchor
        engine.setOverlaySource('mv-markers', {
            type: 'geojson',
            data: { type: 'FeatureCollection', features: [] },
        });
        engine.addOverlayLayer({
            id: 'mv-markers-layer',
            type: 'circle',
            source: 'mv-markers',
            paint: { 'circle-radius': 6 },
        });
        const hatchLayer = new ProceduralHatchLayer('mv-hatch');
        engine.addOverlayLayer(hatchLayer);

        // Pre-verify SDF sprites were registered
        expect(harness.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        // Swap Satellite -> OSM -> PMTiles -> Hybrid -> Dark
        const osm = makeRasterBasemap('osm', '#f8fafc');
        const pmtiles: BasemapLayerBundle = {
            mode: 'persistent-swap',
            backgroundColor: '#f1f5f9',
            sources: {
                protomaps: {
                    type: 'vector',
                    url: 'pmtiles://desktop-fs:///maps/highveld.pmtiles',
                },
            },
            layers: [
                {
                    id: 'pm-water',
                    type: 'fill',
                    source: 'protomaps',
                    'source-layer': 'water',
                    paint: { 'fill-color': '#93c5fd' },
                },
                {
                    id: 'pm-roads',
                    type: 'line',
                    source: 'protomaps',
                    'source-layer': 'roads',
                    paint: { 'line-color': '#cbd5e1' },
                },
            ],
        };
        const hybrid: BasemapLayerBundle = {
            ...makeRasterBasemap('hybrid-overlay', '#0f172a', [
                {
                    id: 'hybrid-labels-overlay',
                    type: 'raster',
                    source: 'src-hybrid-overlay',
                },
            ]),
            isHybrid: true,
        };
        const dark = makeRasterBasemap('dark-matter', '#090d16');

        engine.setBasemap(osm);
        engine.setBasemap(pmtiles);
        engine.setBasemap(hybrid);
        engine.setHybridOverlayOpacity(0.45);
        expect(
            harness.paintProps
                .get('hybrid-labels-overlay')
                ?.get('raster-opacity'),
        ).toBe(0.45);
        engine.setBasemap(dark);
        // P1-5: swapping to non-hybrid raster MUST NOT dim plain base raster layer
        expect(
            harness.paintProps.get('layer-dark-matter')?.get('raster-opacity'),
        ).toBeUndefined();

        // Technique #1 invariant: ZERO setStyle() calls across all 4 swaps!
        expect(harness.setStyleCalls).toHaveLength(0);

        // Old basemap layers/sources cleaned up, new dark basemap inserted below mv-overlay-anchor
        expect(harness.layers.has('layer-satellite')).toBe(false);
        expect(harness.layers.has('pm-water')).toBe(false);
        expect(harness.sources.has('protomaps')).toBe(false);
        expect(harness.layers.has('layer-dark-matter')).toBe(true);
        expect(
            harness.paintProps.get(BASE_BG_LAYER_ID)?.get('background-color'),
        ).toBe('#090d16');

        // Overlays remain strictly above mv-overlay-anchor and untouched
        const anchorIdx = harness.layerOrder.indexOf(OVERLAY_ANCHOR_LAYER_ID);
        const basemapIdx = harness.layerOrder.indexOf('layer-dark-matter');
        const markersIdx = harness.layerOrder.indexOf('mv-markers-layer');
        const hatchIdx = harness.layerOrder.indexOf('mv-hatch');
        expect(basemapIdx).toBeGreaterThan(-1);
        expect(anchorIdx).toBeGreaterThan(basemapIdx);
        expect(markersIdx).toBeGreaterThan(anchorIdx);
        expect(hatchIdx).toBeGreaterThan(anchorIdx);

        // Base SDF sprites were never wiped
        expect(harness.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        engine.destroy();
    });

    it('syncs glyphs and sprites on persistent swaps without wiping SpriteAtlas images, preserves them across eviction, and passes resolvedStyle on full-style', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        const harnesses: MockMapHarness[] = [];
        const engine = new MapEngine({
            container: makeContainer(),
            initialBasemap: {
                ...makeRasterBasemap('plain', '#ffffff'),
            },
            pool,
            mapFactory: (opts) => {
                const h = createMockMapHarness(opts);
                harnesses.push(h);
                return h.instance;
            },
        });

        const h0 = harnesses[0];
        expect(BASEMAP_SPRITE_ID).toBe('default');
        expect(h0.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        // Swap to persistent bundle with glyphs + string sprite
        const hybridWithAssets: BasemapLayerBundle = {
            ...makeRasterBasemap('sat-hybrid', '#0b1120', [
                {
                    id: 'mv-base-hybrid-places',
                    type: 'symbol',
                    source: 'src-sat-hybrid',
                },
            ]),
            isHybrid: true,
            glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
            sprite: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
        };
        engine.setBasemap(hybridWithAssets);

        expect(h0.setStyleCalls).toHaveLength(0);
        expect(h0.setGlyphsCalls).toEqual([
            'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        ]);
        expect(h0.addSpriteCalls).toEqual([
            {
                id: BASEMAP_SPRITE_ID,
                url: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
            },
        ]);
        // Runtime SpriteAtlas SDF images remain intact
        expect(h0.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        // Swap to another persistent bundle with array sprite + local glyphs
        const multiSpriteBundle: BasemapLayerBundle = {
            ...makeRasterBasemap('custom-hybrid', '#0f172a'),
            glyphs: 'mv-asset://fonts/r1/{fontstack}/{range}.pbf',
            sprite: [
                { id: 'shields', url: 'https://example.test/shields' },
                { id: 'poi', url: 'https://example.test/poi' },
            ],
        };
        engine.setBasemap(multiSpriteBundle);
        expect(h0.setStyleCalls).toHaveLength(0);
        expect(h0.setGlyphsCalls).toEqual([
            'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
            'mv-asset://fonts/r1/{fontstack}/{range}.pbf',
        ]);
        expect(h0.removeSpriteCalls).toEqual([BASEMAP_SPRITE_ID]);
        expect(h0.addSpriteCalls.slice(1)).toEqual([
            { id: 'shields', url: 'https://example.test/shields' },
            { id: 'poi', url: 'https://example.test/poi' },
        ]);

        // Evict & rehydrate -> initial style preserves currentBasemap glyphs and sprite array
        engine.evictWebGL(false);
        engine.mountWebGL();
        const rehydratedStyle = harnesses[1].options
            .style as StyleSpecification;
        expect(rehydratedStyle.glyphs).toBe(
            'mv-asset://fonts/r1/{fontstack}/{range}.pbf',
        );
        expect(rehydratedStyle.sprite).toEqual([
            { id: 'shields', url: 'https://example.test/shields' },
            { id: 'poi', url: 'https://example.test/poi' },
        ]);

        // Swap back to plain raster without glyphs/sprites -> clears glyphs to null & removes basemap sprites
        engine.setBasemap(makeRasterBasemap('plain-2', '#e2e8f0'));
        expect(harnesses[1].setStyleCalls).toHaveLength(0);
        expect(harnesses[1].setGlyphsCalls).toEqual([null]);
        expect(harnesses[1].removeSpriteCalls).toEqual(['shields', 'poi']);
        expect(harnesses[1].images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        // Full-style bundle with pre-fetched resolvedStyle passes object (not URL string) to setStyle
        const preFetchedStyle: StyleSpecification = {
            version: 8,
            glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
            sprite: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
            sources: {},
            layers: [{ id: 'bg', type: 'background' }],
        };
        engine.setBasemap({
            mode: 'full-style',
            remoteStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
            resolvedStyle: preFetchedStyle,
            sources: {},
            layers: [],
            backgroundColor: '#ffffff',
        });
        expect(harnesses[1].setStyleCalls).toEqual([preFetchedStyle]);

        engine.destroy();
    });

    it('falls back to setStyle when persistent string/array sprites or glyphs cannot be synced in place', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        let spriteHarness!: MockMapHarness;
        const spriteEngine = new MapEngine({
            container: makeContainer(),
            initialBasemap: makeRasterBasemap('plain', '#ffffff'),
            pool,
            mapFactory: (opts) => {
                spriteHarness = createMockMapHarness(opts);
                // Simulate runtime lacking addSprite/removeSprite
                delete spriteHarness.instance.addSprite;
                delete spriteHarness.instance.removeSprite;
                return spriteHarness.instance;
            },
        });

        // String sprite MUST fall back to setStyle() (not silently drop the sprite)
        spriteEngine.setBasemap({
            ...makeRasterBasemap('str-sprite', '#0f172a'),
            sprite: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
        });
        expect(spriteHarness.setStyleCalls).toHaveLength(1);
        const appliedString = spriteHarness
            .setStyleCalls[0] as StyleSpecification;
        expect(appliedString.sprite).toEqual([
            {
                id: 'default',
                url: 'https://tiles.openfreemap.org/sprites/ofm_f384/ofm',
            },
        ]);

        // Array sprite also falls back to setStyle()
        spriteEngine.setBasemap({
            ...makeRasterBasemap('arr-sprite', '#111827'),
            sprite: [{ id: 'custom', url: 'https://example.test/custom' }],
        });
        expect(spriteHarness.setStyleCalls).toHaveLength(2);
        const appliedArray = spriteHarness
            .setStyleCalls[1] as StyleSpecification;
        expect(appliedArray.sprite).toEqual([
            { id: 'custom', url: 'https://example.test/custom' },
        ]);

        spriteEngine.destroy();

        // Missing setGlyphs when glyphs change MUST fall back to setStyle()
        let glyphHarness!: MockMapHarness;
        const glyphEngine = new MapEngine({
            container: makeContainer(),
            initialBasemap: makeRasterBasemap('plain-glyph', '#ffffff'),
            pool,
            mapFactory: (opts) => {
                glyphHarness = createMockMapHarness(opts);
                delete glyphHarness.instance.setGlyphs;
                return glyphHarness.instance;
            },
        });

        glyphEngine.setBasemap({
            ...makeRasterBasemap('with-glyphs', '#0b1120'),
            glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        });
        expect(glyphHarness.setStyleCalls).toHaveLength(1);
        const appliedGlyphs = glyphHarness
            .setStyleCalls[0] as StyleSpecification;
        expect(appliedGlyphs.glyphs).toBe(
            'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        );

        glyphEngine.destroy();
    });

    it('does not dim non-hybrid raster basemaps via setHybridOverlayOpacity and preserves animated fitBounds target until moveend', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        let harness!: MockMapHarness;
        const engine = new MapEngine({
            container: makeContainer(),
            center: [0, 0],
            zoom: 5,
            initialBasemap: makeRasterBasemap('plain-osm', '#ffffff'),
            pool,
            mapFactory: (opts) => {
                harness = createMockMapHarness(opts);
                // Override fitBounds to simulate real MapLibre animated behavior where
                // getCenter()/getZoom() remain at pre-animation camera until moveend fires
                harness.instance.fitBounds = vi.fn(
                    (
                        bounds: [[number, number], [number, number]],
                        fitOpts?: any,
                    ) => {
                        harness.fitBoundsCalls.push({ bounds, opts: fitOpts });
                    },
                );
                return harness.instance;
            },
        });

        // P1-5: non-hybrid raster basemap must ignore setHybridOverlayOpacity
        engine.setHybridOverlayOpacity(0.25);
        expect(
            harness.paintProps.get('layer-plain-osm')?.get('raster-opacity'),
        ).toBeUndefined();

        // P2-9a: animated fitBounds must NOT synchronously snapshot pre-animation camera
        const getCenterSpy = vi.spyOn(harness.instance, 'getCenter');
        const targetBounds = new GeoLatLngBounds(
            new GeoLatLng(-27.0, 28.5),
            new GeoLatLng(-26.0, 29.5),
        );
        engine.fitBounds(targetBounds, { animate: true, duration: 600 });
        expect(harness.fitBoundsCalls).toHaveLength(1);
        expect(harness.fitBoundsCalls[0].opts.animate).toBe(true);
        expect(getCenterSpy).not.toHaveBeenCalled();

        // Zero-duration fitBounds DOES snapshot immediately
        engine.fitBounds(targetBounds, { animate: false, duration: 0 });
        expect(getCenterSpy).toHaveBeenCalledTimes(1);

        // Dynamic setOfflineOnly toggles live transformRequest without remounting WebGL
        const tr = harness.options.transformRequest!;
        const tileResource = 'Tile' as ResourceType;
        expect(tr('https://example.test/tile.png', tileResource)).toEqual({
            url: 'https://example.test/tile.png',
        });
        engine.setOfflineOnly(true);
        expect(engine.isOfflineOnly()).toBe(true);
        expect(() => tr('https://example.test/tile.png', tileResource)).toThrow(
            /Offline Guard/i,
        );
        expect(tr('pmtiles://opfs://site.pmtiles', tileResource)).toEqual({
            url: 'pmtiles://opfs://site.pmtiles',
        });
        engine.setOfflineOnly(false);
        expect(engine.isOfflineOnly()).toBe(false);
        expect(tr('https://example.test/tile.png', tileResource)).toEqual({
            url: 'https://example.test/tile.png',
        });

        engine.destroy();
    });

    it('rehydrates overlay sources, layers, paint/layout/filter overrides, custom layers, SDF sprites, and feature-state on full-style swap', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 6 });
        let harness!: MockMapHarness;
        const engine = new MapEngine({
            container: makeContainer(),
            initialBasemap: makeRasterBasemap('osm', '#ffffff'),
            pool,
            mapFactory: (opts) => {
                harness = createMockMapHarness(opts, false);
                return harness.instance;
            },
        });
        harness.completeStyleLoad();

        engine.setOverlaySource('mv-geojson', {
            type: 'geojson',
            data: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        id: 7,
                        geometry: { type: 'Point', coordinates: [29.2, -26.5] },
                        properties: { label: 'Secunda' },
                    },
                ],
            },
        });
        engine.addOverlayLayer({
            id: 'mv-geojson-fill',
            type: 'circle',
            source: 'mv-geojson',
            paint: { 'circle-color': '#ef4444' },
        });
        engine.setPaintProperty('mv-geojson-fill', 'circle-radius', 10);
        engine.setLayerVisibility('mv-geojson-fill', false);
        engine.setFilter('mv-geojson-fill', [
            '==',
            ['get', 'label'],
            'Secunda',
        ]);
        engine.setFeatureState('mv-geojson', 7, {
            hover: true,
            selected: true,
        });

        // Switch to full remote vector style
        engine.setBasemap({
            mode: 'full-style',
            remoteStyleUrl: 'https://tiles.openfreemap.org/styles/liberty',
            sources: {},
            layers: [],
            backgroundColor: '#f8fafc',
        });

        expect(harness.setStyleCalls).toEqual([
            'https://tiles.openfreemap.org/styles/liberty',
        ]);
        // Before style.load finishes, overlays are cleared by MapLibre setStyle
        expect(harness.layers.has('mv-geojson-fill')).toBe(false);

        // Fire style.load -> deterministic full rehydration
        harness.completeStyleLoad();

        expect(harness.layers.has(OVERLAY_ANCHOR_LAYER_ID)).toBe(true);
        expect(harness.sources.has('mv-geojson')).toBe(true);
        expect(harness.layers.has('mv-geojson-fill')).toBe(true);
        expect(
            harness.paintProps.get('mv-geojson-fill')?.get('circle-radius'),
        ).toBe(10);
        expect(
            harness.layoutProps.get('mv-geojson-fill')?.get('visibility'),
        ).toBe('none');
        expect(harness.filters.get('mv-geojson-fill')).toEqual([
            '==',
            ['get', 'label'],
            'Secunda',
        ]);
        expect(harness.featureStates.get('mv-geojson::7')).toEqual({
            hover: true,
            selected: true,
        });
        expect(harness.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);

        // Switching back from full-style to persistent-swap rebuilds persistent root cleanly
        engine.setBasemap(makeRasterBasemap('osm', '#ffffff'));
        expect(harness.setStyleCalls).toHaveLength(2);
        harness.completeStyleLoad();
        expect(harness.layers.has(OVERLAY_ANCHOR_LAYER_ID)).toBe(true);
        expect(harness.layers.has('mv-geojson-fill')).toBe(true);

        // Subsequent persistent swap uses zero-setStyle path again
        engine.setBasemap(makeRasterBasemap('topo', '#e2e8f0'));
        expect(harness.setStyleCalls).toHaveLength(2);

        engine.destroy();
    });

    it('handles WebGLContextPool eviction & rehydration without throwing, caps pixelRatio <= 2, and clears snapshot on idle', () => {
        // Simulate 3x mobile Retina DPR
        const origDpr = Object.getOwnPropertyDescriptor(
            window,
            'devicePixelRatio',
        );
        Object.defineProperty(window, 'devicePixelRatio', {
            configurable: true,
            value: 3,
        });

        try {
            const pool = new WebGLContextPool({ maxActiveContexts: 1 });
            const harnesses: MockMapHarness[] = [];
            const container1 = makeContainer();

            const engine1 = new MapEngine({
                container: container1,
                id: 'engine-1',
                center: [52.37, 4.89],
                zoom: 10,
                pool,
                mapFactory: (opts) => {
                    const h = createMockMapHarness(opts);
                    harnesses.push(h);
                    return h.instance;
                },
            });

            // Technique #8: pixelRatio capped at 2 and preserveDrawingBuffer: false
            expect(harnesses[0].options.pixelRatio).toBe(
                MAX_ENGINE_PIXEL_RATIO,
            );
            expect(harnesses[0].options.canvasContextAttributes).toEqual({
                preserveDrawingBuffer: false,
                antialias: true,
            });

            const ctrl: IControl = {
                onAdd: () => document.createElement('div'),
                onRemove: vi.fn(),
            };
            const clickHandler = vi.fn();
            engine1.addControl(ctrl, 'top-right');
            engine1.on('click', clickHandler);
            engine1.setOverlaySource('pins', {
                type: 'geojson',
                data: { type: 'FeatureCollection', features: [] },
            });
            engine1.addOverlayLayer({
                id: 'pins-layer',
                type: 'circle',
                source: 'pins',
            });

            // Acquiring engine2 evicts engine1 with snapshot capture
            const engine2 = new MapEngine({
                container: makeContainer(),
                id: 'engine-2',
                pool,
                mapFactory: (opts) => {
                    const h = createMockMapHarness(opts);
                    harnesses.push(h);
                    return h.instance;
                },
            });

            expect(engine1.isWebGLActive()).toBe(false);
            expect(harnesses[0].renderCalls).toBe(1);
            expect(harnesses[0].removed).toBe(true);

            const snapImg = container1.querySelector(
                'img.mv-map-engine-snapshot',
            ) as HTMLImageElement;
            expect(snapImg).not.toBeNull();
            expect(snapImg.classList.contains('mv-hidden')).toBe(false);
            expect(snapImg.src).toContain(
                'data:image/png;base64,MOCK_SNAPSHOT',
            );

            // Mutations & queries while evicted MUST NEVER throw!
            expect(() => {
                engine1.setView([51.5, -0.12], 13);
                engine1.setGeoJsonData('pins', {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            id: 'p1',
                            geometry: {
                                type: 'Point',
                                coordinates: [-0.12, 51.5],
                            },
                            properties: { title: 'London' },
                        },
                    ],
                });
                engine1.setFeatureState('pins', 'p1', { active: true });
                engine1.setPaintProperty('pins-layer', 'circle-radius', 9);
                engine1.resize();
            }).not.toThrow();

            expect(engine1.getCenter().lat).toBeCloseTo(51.5, 5);
            expect(engine1.getZoom()).toBe(13);
            expect(engine1.project([51.5, -0.12])).toEqual({ x: 0, y: 0 });
            expect(engine1.unproject([10, 20]).lat).toBeCloseTo(51.5, 5);
            expect(engine1.queryRenderedFeatures()).toEqual([]);

            // User pointerdown triggers transparent rehydration via WebGLContextPool
            container1.dispatchEvent(new Event('pointerdown'));

            expect(engine1.isWebGLActive()).toBe(true);
            expect(engine2.isWebGLActive()).toBe(false);
            const rehydrated = harnesses[2];
            expect(rehydrated.options.center).toEqual([-0.12, 51.5]);
            expect(rehydrated.options.zoom).toBe(12); // canonical 13 -> MapLibre 12
            expect(rehydrated.sources.get('pins')?.data.features).toHaveLength(
                1,
            );
            expect(rehydrated.layers.has('pins-layer')).toBe(true);
            expect(
                rehydrated.paintProps.get('pins-layer')?.get('circle-radius'),
            ).toBe(9);
            expect(rehydrated.featureStates.get('pins::p1')).toEqual({
                active: true,
            });
            expect(rehydrated.controls.has(ctrl)).toBe(true);

            // Re-attached click listener works after rehydration
            rehydrated.emit('click', { point: { x: 1, y: 2 } });
            expect(clickHandler).toHaveBeenCalledTimes(1);

            // Snapshot remains visible until 'idle', then hides and clears src
            expect(snapImg.classList.contains('mv-hidden')).toBe(false);
            rehydrated.emit('idle');
            expect(snapImg.classList.contains('mv-hidden')).toBe(true);
            expect(snapImg.getAttribute('src')).toBeNull();

            engine1.destroy();
            engine2.destroy();
        } finally {
            if (origDpr) {
                Object.defineProperty(window, 'devicePixelRatio', origDpr);
            }
        }
    });

    it('routes incremental updateGeoJsonData diffs to GeoJSONSource.updateData and preserves diff state across eviction', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        const harnesses: MockMapHarness[] = [];
        const engine = new MapEngine({
            container: makeContainer(),
            pool,
            mapFactory: (opts) => {
                const h = createMockMapHarness(opts);
                harnesses.push(h);
                return h.instance;
            },
        });

        engine.setOverlaySource('tracks', {
            type: 'geojson',
            data: {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        id: 1,
                        geometry: { type: 'Point', coordinates: [10, 20] },
                        properties: { status: 'old', temp: 1 },
                    },
                    {
                        type: 'Feature',
                        id: 2,
                        geometry: { type: 'Point', coordinates: [11, 21] },
                        properties: { status: 'drop' },
                    },
                ],
            },
        });

        const liveSource = harnesses[0].sources.get('tracks')!;
        expect(liveSource.updateData).not.toHaveBeenCalled();

        engine.updateGeoJsonData('tracks', {
            remove: [2],
            add: [
                {
                    type: 'Feature',
                    id: 3,
                    geometry: { type: 'Point', coordinates: [12, 22] },
                    properties: { status: 'new' },
                },
            ],
            update: [
                {
                    id: 1,
                    newGeometry: { type: 'Point', coordinates: [10.5, 20.5] },
                    removeProperties: ['temp'],
                    addOrUpdateProperties: [
                        { key: 'status', value: 'updated' },
                    ],
                },
            ],
        });

        // Incremental updateData called (NOT full setData)
        expect(liveSource.updateData).toHaveBeenCalledTimes(1);
        expect(liveSource.setData).not.toHaveBeenCalled();

        // Logical store mirrors diff accurately
        const tracked = engine.getTrackedGeoJsonData('tracks')!;
        expect(tracked.features).toHaveLength(2);
        const f1 = tracked.features.find((f) => f.id === 1)!;
        expect(f1.geometry).toEqual({
            type: 'Point',
            coordinates: [10.5, 20.5],
        });
        expect(f1.properties).toEqual({ status: 'updated' });
        expect(tracked.features.some((f) => f.id === 3)).toBe(true);

        // Evict & rehydrate -> rehydrated source receives exact post-diff features
        engine.evictWebGL(false);
        engine.mountWebGL();
        const rehydratedData = harnesses[1].sources.get('tracks')!.data;
        expect(rehydratedData.features).toHaveLength(2);
        expect(
            rehydratedData.features.find((f: any) => f.id === 1).properties,
        ).toEqual({
            status: 'updated',
        });

        // Feature state removal (single key -> whole feature -> whole source)
        engine.setFeatureState('tracks', 1, { hover: true, focus: true });
        engine.removeFeatureState('tracks', 1, 'hover');
        expect(harnesses[1].featureStates.get('tracks::1')).toEqual({
            focus: true,
        });
        engine.removeFeatureState('tracks', 1);
        expect(harnesses[1].featureStates.has('tracks::1')).toBe(false);

        // Helper removeAll test
        applyGeoJsonDiffToCollection(tracked, { removeAll: true });
        expect(tracked.features).toHaveLength(0);

        engine.destroy();
    });

    it('falls back to jumpTo when skipAnimations or prefers-reduced-motion: reduce is active', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        let h1!: MockMapHarness;
        const engineSkip = new MapEngine({
            container: makeContainer(),
            skipAnimations: true,
            pool,
            mapFactory: (opts) => {
                h1 = createMockMapHarness(opts);
                return h1.instance;
            },
        });

        engineSkip.flyTo([40.7, -74.0], 11);
        engineSkip.easeTo({ center: [41.0, -73.0], zoom: 12 });
        engineSkip.fitBounds(new GeoLatLngBounds([40, -75], [41, -73]), {
            duration: 800,
        });

        expect(h1.flyToCalls).toHaveLength(0);
        expect(h1.easeToCalls).toHaveLength(0);
        expect(h1.jumpToCalls).toHaveLength(2);
        expect(h1.fitBoundsCalls[0].opts.animate).toBe(false);
        expect(h1.fitBoundsCalls[0].opts.duration).toBe(0);
        engineSkip.destroy();

        // Now test prefers-reduced-motion: reduce with skipAnimations: false
        const origMatchMedia = window.matchMedia;
        window.matchMedia = vi.fn((query: string) => ({
            matches: query.includes('prefers-reduced-motion'),
            media: query,
            onchange: null,
            addListener: vi.fn(),
            removeListener: vi.fn(),
            addEventListener: vi.fn(),
            removeEventListener: vi.fn(),
            dispatchEvent: vi.fn(),
        })) as unknown as typeof window.matchMedia;

        try {
            let h2!: MockMapHarness;
            const engineReduced = new MapEngine({
                container: makeContainer(),
                skipAnimations: false,
                pool,
                mapFactory: (opts) => {
                    h2 = createMockMapHarness(opts);
                    return h2.instance;
                },
            });

            engineReduced.flyTo([35.68, 139.76], 10);
            engineReduced.easeTo({ zoom: 14 });
            expect(h2.flyToCalls).toHaveLength(0);
            expect(h2.easeToCalls).toHaveLength(0);
            expect(h2.jumpToCalls).toHaveLength(2);
            engineReduced.destroy();
        } finally {
            window.matchMedia = origMatchMedia;
        }
    });

    it('toggles all interaction handlers via setLocked() and cleans up everything on destroy()', () => {
        let resizeCallback: (() => void) | null = null;
        const disconnectSpy = vi.fn();
        const origResizeObserver = globalThis.ResizeObserver;
        globalThis.ResizeObserver = class MockResizeObserver {
            constructor(cb: () => void) {
                resizeCallback = cb;
            }
            observe = vi.fn();
            unobserve = vi.fn();
            disconnect = disconnectSpy;
        } as unknown as typeof ResizeObserver;

        const origRaf = window.requestAnimationFrame;
        const origCancelRaf = window.cancelAnimationFrame;
        let scheduledRaf: FrameRequestCallback | null = null;
        window.requestAnimationFrame = vi.fn((cb: FrameRequestCallback) => {
            scheduledRaf = cb;
            return 99;
        });
        window.cancelAnimationFrame = vi.fn();

        try {
            const pool = new WebGLContextPool({ maxActiveContexts: 4 });
            let harness!: MockMapHarness;
            const container = makeContainer();
            const engine = new MapEngine({
                container,
                id: 'lock-test',
                pool,
                mapFactory: (opts) => {
                    harness = createMockMapHarness(opts);
                    return harness.instance;
                },
            });

            engine.setLocked(true);
            expect(engine.isLocked()).toBe(true);
            for (const h of Object.values(harness.handlers)) {
                expect(h.enabled).toBe(false);
            }

            engine.setLocked(false);
            expect(engine.isLocked()).toBe(false);
            for (const h of Object.values(harness.handlers)) {
                expect(h.enabled).toBe(true);
            }

            // Multiple ResizeObserver notifications coalesce to a single rAF resize
            const fireResize = () => {
                (resizeCallback as (() => void) | null)?.();
            };
            fireResize();
            fireResize();
            fireResize();
            expect(window.requestAnimationFrame).toHaveBeenCalledTimes(1);
            expect(harness.resizeCalls).toBe(0);
            (scheduledRaf as FrameRequestCallback | null)?.(16);
            expect(harness.resizeCalls).toBe(1);

            // Trigger one more pending resize, then destroy -> cancels rAF & disconnects observer
            fireResize();
            const atlas = engine.getSpriteAtlas();
            expect(atlas.size).toBeGreaterThan(0);

            engine.destroy();

            expect(window.cancelAnimationFrame).toHaveBeenCalledWith(99);
            expect(disconnectSpy).toHaveBeenCalledTimes(1);
            expect(pool.has('lock-test')).toBe(false);
            expect(pool.getActiveCount()).toBe(0);
            expect(harness.removed).toBe(true);
            expect(engine.getRawMap()).toBeNull();
            expect(atlas.size).toBe(0);
            expect(
                container.querySelector('.mv-map-engine-snapshot'),
            ).toBeNull();
            expect(container.querySelector('.mv-map-engine-gl')).toBeNull();
        } finally {
            globalThis.ResizeObserver = origResizeObserver;
            window.requestAnimationFrame = origRaf;
            window.cancelAnimationFrame = origCancelRaf;
        }
    });
});

describe('ProceduralHatchLayer & triangulatePolygonWithHoles (Technique #3)', () => {
    it('triangulates convex squares, concave L-shapes, polygons with holes, and skips degenerate rings safely', () => {
        // 1. Convex 10x10 square (area = 100)
        const square = triangulatePolygonWithHoles([
            [
                [0, 0],
                [10, 0],
                [10, 10],
                [0, 10],
                [0, 0],
            ],
        ]);
        expect(square.indices.length).toBe(6); // 2 triangles
        expect(
            computeTriangulatedArea(square.vertices, square.indices),
        ).toBeCloseTo(100, 6);

        // 2. Concave L-shape: 10x10 minus 6x6 top-right corner = area 64
        const lShape = triangulatePolygonWithHoles([
            [
                [0, 0],
                [10, 0],
                [10, 4],
                [4, 4],
                [4, 10],
                [0, 10],
            ],
        ]);
        expect(lShape.indices.length).toBe(12); // 4 triangles
        expect(
            computeTriangulatedArea(lShape.vertices, lShape.indices),
        ).toBeCloseTo(64, 6);

        // 3. 10x10 square with 4x4 interior hole -> area 100 - 16 = 84
        const withHole = triangulatePolygonWithHoles([
            [
                [0, 0],
                [10, 0],
                [10, 10],
                [0, 10],
                [0, 0],
            ],
            [
                [3, 3],
                [7, 3],
                [7, 7],
                [3, 7],
                [3, 3],
            ],
        ]);
        expect(withHole.indices.length).toBeGreaterThanOrEqual(24); // 8 triangles
        expect(
            computeTriangulatedArea(withHole.vertices, withHole.indices),
        ).toBeCloseTo(84, 5);

        // 4. Degenerate rings: empty, < 3 pts, collinear, NaN
        expect(triangulatePolygonWithHoles([]).indices).toHaveLength(0);
        expect(
            triangulatePolygonWithHoles([
                [
                    [0, 0],
                    [1, 1],
                ],
            ]).indices,
        ).toHaveLength(0);
        expect(
            triangulatePolygonWithHoles([
                [
                    [0, 0],
                    [5, 0],
                    [10, 0],
                ],
            ]).indices,
        ).toHaveLength(0);
        expect(
            triangulatePolygonWithHoles([
                [
                    [0, 0],
                    [Number.NaN, 0],
                    [10, 10],
                ],
            ]).indices,
        ).toHaveLength(0);
    });

    it('detects WebGL2 vs WebGL1+OES_standard_derivatives vs unsupported WebGL1 cleanly', () => {
        expect(supportsProceduralHatch(null)).toBe(false);
        expect(supportsProceduralHatch(undefined)).toBe(false);
        expect(
            supportsProceduralHatch(createMockWebGLContext('webgl2').gl),
        ).toBe(true);
        expect(
            supportsProceduralHatch(createMockWebGLContext('webgl1-deriv').gl),
        ).toBe(true);
        expect(
            supportsProceduralHatch(createMockWebGLContext('webgl1-plain').gl),
        ).toBe(false);
    });

    it('runs full WebGL2 lifecycle with zero leaked VBO/IBO/VAO/shader/program resources across 25 mount/unmount cycles', () => {
        const ctx = createMockWebGLContext('webgl2');
        const mockMap = {
            triggerRepaint: vi.fn(),
            getPixelRatio: () => 2,
        } as unknown as MapLibreMap;

        const layer = new ProceduralHatchLayer('test-hatch');
        layer.setPolygons([
            {
                rings: [
                    [
                        [29.1, -26.6],
                        [29.3, -26.6],
                        [29.3, -26.4],
                        [29.1, -26.4],
                        [29.1, -26.6],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#ef4444',
                spacing: 12,
                opacity: 0.6,
            },
            {
                rings: [
                    [
                        [4.8, 52.3],
                        [5.0, 52.3],
                        [5.0, 52.45],
                        [4.8, 52.45],
                        [4.8, 52.3],
                    ],
                ],
                pattern: 'sparse-dots',
                color: 'blue',
                spacing: 10,
                opacity: 0.5,
            },
        ]);

        const identityMat = new Float32Array([
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
        ]);
        const renderInput = {
            defaultProjectionData: { mainMatrix: identityMat },
            modelViewProjectionMatrix: identityMat,
        } as unknown as CustomRenderMethodInput;

        for (let cycle = 0; cycle < 25; cycle++) {
            layer.onAdd(mockMap, ctx.gl);
            expect(layer.isSupported()).toBe(true);
            // P1-1: onAdd() must NOT mutate VBO/IBO/VAO bindings before render()
            expect(layer.getBatchCount()).toBe(0);

            layer.render(ctx.gl, renderInput);
            expect(layer.getBatchCount()).toBe(2);

            layer.onRemove(mockMap, ctx.gl);
            const stats = ctx.getStats();
            expect(stats.liveBuffers).toBe(0);
            expect(stats.liveVaos).toBe(0);
            expect(stats.liveShaders).toBe(0);
            expect(stats.livePrograms).toBe(0);
        }

        expect(ctx.getStats().drawCalls).toBe(50); // 2 batches * 25 cycles

        // Unsupported WebGL1 degrades safely to a no-op
        const plainCtx = createMockWebGLContext('webgl1-plain');
        const fallbackLayer = new ProceduralHatchLayer('fallback-hatch');
        fallbackLayer.onAdd(mockMap, plainCtx.gl);
        expect(fallbackLayer.isSupported()).toBe(false);
        expect(() =>
            fallbackLayer.render(plainCtx.gl, renderInput),
        ).not.toThrow();
        expect(plainCtx.getStats().drawCalls).toBe(0);
        fallbackLayer.onRemove(mockMap, plainCtx.gl);
    });

    it('never mutates WebGL buffer/VAO bindings outside render() or onRemove(), uses Float64 batch-origin translation, and guards WebGL1 Uint16 overflow', () => {
        const ctx = createMockWebGLContext('webgl2');
        const mockMap = {
            triggerRepaint: vi.fn(),
            getPixelRatio: () => 2,
        } as unknown as MapLibreMap;

        const layer = new ProceduralHatchLayer('precision-hatch');
        layer.onAdd(mockMap, ctx.gl);

        // Zero VBO/VAO mutations during onAdd, setPolygons, or clear
        expect(ctx.gl.createBuffer).not.toHaveBeenCalled();
        expect(ctx.gl.bindBuffer).not.toHaveBeenCalled();
        expect(ctx.gl.bufferData).not.toHaveBeenCalled();
        expect(ctx.gl.createVertexArray).not.toHaveBeenCalled();
        expect(ctx.gl.bindVertexArray).not.toHaveBeenCalled();

        // Small zoom-22 polygon near Secunda (~10 meters across)
        layer.setPolygons([
            {
                rings: [
                    [
                        [29.205, -26.516],
                        [29.2051, -26.516],
                        [29.2051, -26.5161],
                        [29.205, -26.5161],
                        [29.205, -26.516],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#ef4444',
                spacing: 10,
                opacity: 0.6,
            },
        ]);
        expect(ctx.gl.createBuffer).not.toHaveBeenCalled();
        expect(ctx.gl.bindBuffer).not.toHaveBeenCalled();
        expect(ctx.gl.bindVertexArray).not.toHaveBeenCalled();
        expect(mockMap.triggerRepaint).toHaveBeenCalled();

        // Render with a zoom-22 scale matrix in Float64
        const scale = 2 ** 22 * 512;
        const projMatrix = new Float64Array([
            scale,
            0,
            0,
            0,
            0,
            scale,
            0,
            0,
            0,
            0,
            1,
            0,
            -scale * 0.581125,
            -scale * 0.576444,
            0,
            1,
        ]);
        const renderInput = {
            defaultProjectionData: { mainMatrix: projMatrix },
        } as unknown as CustomRenderMethodInput;

        layer.render(ctx.gl, renderInput);
        expect(layer.getBatchCount()).toBe(1);

        // Uploaded VBO vertices must be small relative deltas centered near (0, 0)
        const vboUploadCall = (
            ctx.gl.bufferData as ReturnType<typeof vi.fn>
        ).mock.calls.find((call) => call[0] === ctx.gl.ARRAY_BUFFER);
        expect(vboUploadCall).toBeDefined();
        const uploadedVerts = vboUploadCall![1] as Float32Array;
        expect(uploadedVerts).toBeInstanceOf(Float32Array);
        for (let i = 0; i < uploadedVerts.length; i++) {
            expect(Math.abs(uploadedVerts[i])).toBeLessThan(1e-5);
        }

        // Uploaded u_matrix column 3 must reflect Float64 pre-translation by batch centroid
        const matCall = (
            ctx.gl.uniformMatrix4fv as ReturnType<typeof vi.fn>
        ).mock.calls.at(-1);
        expect(matCall).toBeDefined();
        const uploadedMat = matCall![2] as Float32Array;
        // Translation cancels large world offset in Float64 so |tx|, |ty| are bounded (not ~1e9!)
        expect(Math.abs(uploadedMat[12])).toBeLessThan(1e6);
        expect(Math.abs(uploadedMat[13])).toBeLessThan(1e6);

        // clear() must defer buffer disposal until next render()
        const deleteBufBeforeClear = (
            ctx.gl.deleteBuffer as ReturnType<typeof vi.fn>
        ).mock.calls.length;
        layer.clear();
        expect(
            (ctx.gl.deleteBuffer as ReturnType<typeof vi.fn>).mock.calls.length,
        ).toBe(deleteBufBeforeClear);

        layer.render(ctx.gl, renderInput);
        expect(layer.getBatchCount()).toBe(0);
        expect(ctx.getStats().liveBuffers).toBe(0);
        expect(ctx.getStats().liveVaos).toBe(0);

        layer.onRemove(mockMap, ctx.gl);

        // WebGL1 Uint16 overflow guard (without OES_element_index_uint)
        const webgl1NoUint = createMockWebGLContext('webgl1-deriv');
        (
            webgl1NoUint.gl.getExtension as ReturnType<typeof vi.fn>
        ).mockImplementation((name: string) =>
            name === 'OES_standard_derivatives' ? {} : null,
        );
        const overflowLayer = new ProceduralHatchLayer('uint16-guard', {
            maxUint16Vertices: 6,
        });
        overflowLayer.onAdd(mockMap, webgl1NoUint.gl);
        expect(overflowLayer.isSupported()).toBe(true);

        // 8-vertex octagon exceeds maxUint16Vertices (6) -> skipped cleanly, overflowed = true
        const octagon: [number, number][] = [];
        for (let i = 0; i < 8; i++) {
            const a = (i * Math.PI * 2) / 8;
            octagon.push([
                29.2 + Math.cos(a) * 0.01,
                -26.5 + Math.sin(a) * 0.01,
            ]);
        }
        octagon.push(octagon[0]);
        overflowLayer.setPolygons([
            {
                rings: [octagon],
                pattern: 'crosshatch',
                color: '#dc2626',
            },
        ]);
        overflowLayer.render(webgl1NoUint.gl, renderInput);
        expect(overflowLayer.hasOverflowed()).toBe(true);
        expect(overflowLayer.getBatchCount()).toBe(0);
        expect(webgl1NoUint.getStats().drawCalls).toBe(0);

        // Two 4-vertex squares fit individually (4 <= 6) and split into 2 batches without overflow
        overflowLayer.setPolygons([
            {
                rings: [
                    [
                        [29.1, -26.5],
                        [29.11, -26.5],
                        [29.11, -26.49],
                        [29.1, -26.49],
                        [29.1, -26.5],
                    ],
                ],
                pattern: 'crosshatch',
                color: '#dc2626',
            },
            {
                rings: [
                    [
                        [29.2, -26.5],
                        [29.21, -26.5],
                        [29.21, -26.49],
                        [29.2, -26.49],
                        [29.2, -26.5],
                    ],
                ],
                pattern: 'crosshatch',
                color: '#dc2626',
            },
        ]);
        overflowLayer.render(webgl1NoUint.gl, renderInput);
        expect(overflowLayer.hasOverflowed()).toBe(false);
        expect(overflowLayer.getBatchCount()).toBe(2);
        expect(webgl1NoUint.getStats().drawCalls).toBe(2);

        overflowLayer.onRemove(mockMap, webgl1NoUint.gl);
    });

    it('triangulates 30 m 32-vertex squares (30 tris), 50 m L-shapes (4 tris), and 8,000-vertex rings (< 25 ms) via scale-invariant earcut', () => {
        // 30 m x 30 m 32-vertex square at lat 52° (8 vertices per side)
        const lat0 = 52.0;
        const lng0 = 4.9;
        const dLat30m = 30 / 111_320;
        const dLng30m = 30 / (111_320 * Math.cos((lat0 * Math.PI) / 180));
        const square32: [number, number][] = [];
        for (let i = 0; i < 8; i++) {
            square32.push([lng0 + (dLng30m * i) / 8, lat0]);
        }
        for (let i = 0; i < 8; i++) {
            square32.push([lng0 + dLng30m, lat0 + (dLat30m * i) / 8]);
        }
        for (let i = 0; i < 8; i++) {
            square32.push([lng0 + dLng30m * (1 - i / 8), lat0 + dLat30m]);
        }
        for (let i = 0; i < 8; i++) {
            square32.push([lng0, lat0 + dLat30m * (1 - i / 8)]);
        }
        square32.push(square32[0]);

        const tri30m = triangulateLngLatPolygonWithHoles([square32]);
        expect(tri30m.indices.length / 3).toBe(30);

        // 50 m L-shaped polygon at lat 52° -> must produce 4 triangles (not 2!)
        const dLat50m = 50 / 111_320;
        const dLng50m = 50 / (111_320 * Math.cos((lat0 * Math.PI) / 180));
        const lShape50m: [number, number][] = [
            [lng0, lat0],
            [lng0 + dLng50m, lat0],
            [lng0 + dLng50m, lat0 + dLat50m * 0.4],
            [lng0 + dLng50m * 0.4, lat0 + dLat50m * 0.4],
            [lng0 + dLng50m * 0.4, lat0 + dLat50m],
            [lng0, lat0 + dLat50m],
            [lng0, lat0],
        ];
        const tri50mL = triangulateLngLatPolygonWithHoles([lShape50m]);
        expect(tri50mL.indices.length / 3).toBe(4);

        // 8,000-vertex concave star-ring triangulates in < 25 ms (steady-state ~6-8 ms vs old 427 ms O(n^3))
        const ring8k: [number, number][] = [];
        for (let i = 0; i < 8_000; i++) {
            const a = (i * Math.PI * 2) / 8_000;
            const r = 0.01 + 0.002 * Math.sin(a * 19);
            ring8k.push([lng0 + Math.cos(a) * r, lat0 + Math.sin(a) * r]);
        }
        ring8k.push(ring8k[0]);
        const mercator8k = projectRingsToUnwrappedMercator01([ring8k]);
        // Warm up earcut's Z-order hashing branch (> 80 vertices), then take best of 3 to avoid parallel-worker preemption jitter
        triangulatePolygonWithHoles(mercator8k);
        let bestElapsedMs = Number.POSITIVE_INFINITY;
        let tri8k = triangulatePolygonWithHoles(mercator8k);
        for (let run = 0; run < 3; run++) {
            const t0 = performance.now();
            tri8k = triangulatePolygonWithHoles(mercator8k);
            const dt = performance.now() - t0;
            if (dt < bestElapsedMs) bestElapsedMs = dt;
        }
        expect(tri8k.indices.length / 3).toBe(7_998);
        expect(bestElapsedMs).toBeLessThan(25);
    });

    it('partitions cross-continent polygons into spatial-cell batches (|delta| < 2^-10), unwraps antimeridian rings, renders world copies, isolates WebGL1 VAO, and updates terrain-locked u_patternAnchor', () => {
        const ctx = createMockWebGLContext('webgl2', {
            viewportWidth: 800,
            viewportHeight: 600,
        });
        let mockBounds = { west: -180, east: 180 };
        const mockMap = {
            triggerRepaint: vi.fn(),
            getPixelRatio: () => 2,
            getRenderWorldCopies: () => true,
            getBounds: () => ({
                getWest: () => mockBounds.west,
                getEast: () => mockBounds.east,
            }),
        } as unknown as MapLibreMap;

        const layer = new ProceduralHatchLayer('spatial-batch-test');
        layer.onAdd(mockMap, ctx.gl);

        // Two identical-style polygons on opposite continents (Amsterdam & Secunda)
        layer.setPolygons([
            {
                rings: [
                    [
                        [4.88, 52.36],
                        [4.9, 52.36],
                        [4.9, 52.38],
                        [4.88, 52.38],
                        [4.88, 52.36],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#ef4444',
                spacing: 10,
                opacity: 0.6,
            },
            {
                rings: [
                    [
                        [29.19, -26.52],
                        [29.21, -26.52],
                        [29.21, -26.5],
                        [29.19, -26.5],
                        [29.19, -26.52],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#ef4444',
                spacing: 10,
                opacity: 0.6,
            },
        ]);

        const identityMat = new Float64Array([
            1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
        ]);
        const renderInput = {
            defaultProjectionData: { mainMatrix: identityMat },
        } as unknown as CustomRenderMethodInput;

        layer.render(ctx.gl, renderInput);
        // Must split into 2 spatial-cell batches even though styles are identical!
        expect(layer.getBatchCount()).toBe(2);

        const vboCalls = (
            ctx.gl.bufferData as ReturnType<typeof vi.fn>
        ).mock.calls.filter((call) => call[0] === ctx.gl.ARRAY_BUFFER);
        expect(vboCalls).toHaveLength(2);
        const maxCellDelta = 2 ** -10;
        for (const call of vboCalls) {
            const verts = call[1] as Float32Array;
            for (let i = 0; i < verts.length; i++) {
                expect(Math.abs(verts[i])).toBeLessThan(maxCellDelta);
            }
        }

        // Antimeridian unwrap: [179.5 -> -179.5] spans 1° (~0.00278 Mercator), NOT 359°!
        const antimeridianRings = projectRingsToUnwrappedMercator01([
            [
                [179.5, -18.0],
                [-179.5, -18.0],
                [-179.5, -17.0],
                [179.5, -17.0],
                [179.5, -18.0],
            ],
        ]);
        const xs = antimeridianRings[0].map((p) => p[0]);
        const spanX = Math.max(...xs) - Math.min(...xs);
        expect(spanX).toBeCloseTo(1 / 360, 5);
        const antiMesh = triangulatePolygonWithHoles(antimeridianRings);
        expect(antiMesh.indices.length / 3).toBe(2);

        // Multi-world copies: when viewport spans [-360, 360], batches draw at multiple world offsets
        const drawsBeforeWide = ctx.getStats().drawCalls;
        mockBounds = { west: -360, east: 360 };
        layer.render(ctx.gl, renderInput);
        expect(ctx.getStats().drawCalls - drawsBeforeWide).toBeGreaterThan(2);

        // Terrain-locked u_patternAnchor shifts smoothly when map pans
        mockBounds = { west: -180, east: 180 };
        const panMatA = new Float64Array([
            2, 0, 0, 0, 0, 2, 0, 0, 0, 0, 1, 0, -1.0, -1.0, 0, 1,
        ]);
        const panMatB = new Float64Array([
            2,
            0,
            0,
            0,
            0,
            2,
            0,
            0,
            0,
            0,
            1,
            0,
            -1.0 + 0.02,
            -1.0 - 0.01,
            0,
            1,
        ]);
        (ctx.gl.uniform2f as ReturnType<typeof vi.fn>).mockClear();
        layer.render(ctx.gl, {
            defaultProjectionData: { mainMatrix: panMatA },
        } as unknown as CustomRenderMethodInput);
        const anchorA = (
            ctx.gl.uniform2f as ReturnType<typeof vi.fn>
        ).mock.calls[0].slice(1) as [number, number];

        (ctx.gl.uniform2f as ReturnType<typeof vi.fn>).mockClear();
        layer.render(ctx.gl, {
            defaultProjectionData: { mainMatrix: panMatB },
        } as unknown as CustomRenderMethodInput);
        const anchorB = (
            ctx.gl.uniform2f as ReturnType<typeof vi.fn>
        ).mock.calls[0].slice(1) as [number, number];

        expect(anchorA[0]).not.toBeCloseTo(anchorB[0], 3);
        expect(anchorA[1]).not.toBeCloseTo(anchorB[1], 3);

        layer.onRemove(mockMap, ctx.gl);

        // WebGL1 VAO isolation + disableVertexAttribArray after draw
        const gl1 = createMockWebGLContext('webgl1-deriv', {
            withVaoExt: true,
        });
        const gl1Layer = new ProceduralHatchLayer('gl1-vao-isolation');
        gl1Layer.onAdd(mockMap, gl1.gl);
        gl1Layer.setPolygons([
            {
                rings: [
                    [
                        [4.88, 52.36],
                        [4.9, 52.36],
                        [4.9, 52.38],
                        [4.88, 52.38],
                        [4.88, 52.36],
                    ],
                ],
                pattern: 'horizontal',
                color: '#2563eb',
            },
        ]);
        gl1.callOrder.length = 0;
        gl1Layer.render(gl1.gl, renderInput);

        expect(gl1.vaoExt?.bindVertexArrayOES).toHaveBeenCalledWith(null);
        expect(gl1.gl.disableVertexAttribArray).toHaveBeenCalledWith(0);
        // Verify VAO unbind precedes bindBuffer(ARRAY) and disableVertexAttribArray follows drawElements
        const firstUnbind = gl1.callOrder.indexOf('bindVaoOES(null)');
        const firstBindBuf = gl1.callOrder.indexOf('bindBuffer(ARRAY)');
        const lastDraw = gl1.callOrder.lastIndexOf('drawElements');
        const lastDisable = gl1.callOrder.lastIndexOf(
            'disableVertexAttribArray',
        );
        expect(firstUnbind).toBeGreaterThanOrEqual(0);
        expect(firstUnbind).toBeLessThan(firstBindBuf);
        expect(lastDisable).toBeGreaterThan(lastDraw);

        gl1Layer.onRemove(mockMap, gl1.gl);
    });

    it('recovers cleanly across webglcontextlost and webglcontextrestored without calling gl.delete* on dead contexts, and normalizes feature-state IDs', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        let harness!: MockMapHarness;
        const container = document.createElement('div');
        document.body.appendChild(container);

        try {
            const engine = new MapEngine({
                container,
                id: 'ctx-loss-engine',
                pool,
                mapFactory: (opts) => {
                    harness = createMockMapHarness(opts);
                    return harness.instance;
                },
            });

            // 1. String(featureId) normalization: numeric 1 and string '1' share one state entry with zero ghost replay
            engine.setOverlaySource('norm-src', {
                type: 'geojson',
                data: { type: 'FeatureCollection', features: [] },
            });
            engine.setFeatureState('norm-src', 1, { hover: true });
            engine.setFeatureState('norm-src', '1', { selected: true });
            expect(harness.featureStates.get('norm-src::1')).toEqual({
                hover: true,
                selected: true,
            });
            engine.removeFeatureState('norm-src', '1');
            expect(harness.featureStates.has('norm-src::1')).toBe(false);

            // Re-hydrate after eviction -> deleted numeric-1 state must NOT reappear as a ghost
            engine.evictWebGL(false);
            engine.mountWebGL();
            expect(harness.featureStates.has('norm-src::1')).toBe(false);

            // 2. Register ProceduralHatchLayer custom layer and mount it on a mock WebGL2 context
            const hatch = new ProceduralHatchLayer('ctx-hatch');
            hatch.setPolygons([
                {
                    rings: [
                        [
                            [29.1, -26.6],
                            [29.2, -26.6],
                            [29.2, -26.5],
                            [29.1, -26.5],
                            [29.1, -26.6],
                        ],
                    ],
                    pattern: 'crosshatch',
                    color: '#dc2626',
                },
            ]);
            engine.addOverlayLayer(hatch);

            const ctx1 = createMockWebGLContext('webgl2');
            const mockGlMap = {
                triggerRepaint: vi.fn(),
                getPixelRatio: () => 2,
            } as unknown as MapLibreMap;
            const identityMat = new Float64Array([
                1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1,
            ]);
            const renderInput = {
                defaultProjectionData: { mainMatrix: identityMat },
            } as unknown as CustomRenderMethodInput;

            hatch.onAdd(mockGlMap, ctx1.gl);
            hatch.render(ctx1.gl, renderInput);
            expect(hatch.getBatchCount()).toBe(1);
            expect(pool.isActive('ctx-loss-engine')).toBe(true);

            // Simulate browser webglcontextlost
            (ctx1.gl.deleteBuffer as ReturnType<typeof vi.fn>).mockClear();
            (ctx1.gl.deleteProgram as ReturnType<typeof vi.fn>).mockClear();
            (ctx1.gl.deleteVertexArray as ReturnType<typeof vi.fn>).mockClear();
            harness.images.clear(); // Context loss wipes GPU textures

            harness.emit('webglcontextlost');

            // Must NOT call gl.delete* on dead context; pool slot freed; layer marks GPU handles cleared
            expect(ctx1.gl.deleteBuffer).not.toHaveBeenCalled();
            expect(ctx1.gl.deleteProgram).not.toHaveBeenCalled();
            expect(ctx1.gl.deleteVertexArray).not.toHaveBeenCalled();
            expect(hatch.getBatchCount()).toBe(0);
            expect(pool.isActive('ctx-loss-engine')).toBe(false);
            expect(engine.isWebGLActive()).toBe(false);

            // Simulate browser webglcontextrestored
            const removeLayerSpy = harness.instance.removeLayer as ReturnType<
                typeof vi.fn
            >;
            const addLayerSpy = harness.instance.addLayer as ReturnType<
                typeof vi.fn
            >;
            removeLayerSpy.mockClear();
            addLayerSpy.mockClear();

            harness.emit('webglcontextrestored');

            // Pool slot restored, SDF sprites re-registered, custom layer removed & re-added
            expect(pool.isActive('ctx-loss-engine')).toBe(true);
            expect(engine.isWebGLActive()).toBe(true);
            expect(harness.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);
            expect(removeLayerSpy).toHaveBeenCalledWith('ctx-hatch');
            expect(addLayerSpy).toHaveBeenCalledWith(hatch, undefined);

            // Fresh WebGL context onAdd + render seamlessly re-uploads cached CPU meshes
            const ctx2 = createMockWebGLContext('webgl2');
            hatch.onAdd(mockGlMap, ctx2.gl);
            hatch.render(ctx2.gl, renderInput);
            expect(hatch.getBatchCount()).toBe(1);
            expect(ctx2.getStats().drawCalls).toBe(1);

            hatch.onRemove(mockGlMap, ctx2.gl);
            engine.destroy();
        } finally {
            container.remove();
        }
    });

    it('defers custom-layer reattachment to style.load when isStyleLoaded() is false during webglcontextrestored', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        let harness!: MockMapHarness;
        let simulatedStyleLoaded = true;
        const container = document.createElement('div');
        document.body.appendChild(container);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

        try {
            const engine = new MapEngine({
                container,
                id: 'ctx-deferred-restore-engine',
                pool,
                mapFactory: (opts) => {
                    harness = createMockMapHarness(opts);
                    harness.instance.isStyleLoaded = () => simulatedStyleLoaded;
                    const origAddLayer = harness.instance.addLayer;
                    harness.instance.addLayer = vi.fn(
                        (layer: any, beforeId?: string) => {
                            if (!simulatedStyleLoaded) {
                                throw new Error('Style is not done loading.');
                            }
                            return origAddLayer(layer, beforeId);
                        },
                    );
                    return harness.instance;
                },
            });

            const hatch = new ProceduralHatchLayer('ctx-deferred-hatch');
            engine.addOverlayLayer(hatch);

            const addLayerSpy = harness.instance.addLayer as ReturnType<
                typeof vi.fn
            >;
            const removeLayerSpy = harness.instance.removeLayer as ReturnType<
                typeof vi.fn
            >;
            addLayerSpy.mockClear();
            removeLayerSpy.mockClear();

            // Simulate real MapLibre v5 WEBGL_lose_context -> restore: setStyle(..., { diff: false })
            // clears runtime overlay layers and reloads the style asynchronously before firing style.load
            harness.images.clear();
            harness.layers.clear();
            harness.layerOrder.length = 0;
            simulatedStyleLoaded = false;
            harness.emit('webglcontextlost');
            harness.emit('webglcontextrestored');

            // Must NOT throw or warn 'Style is not done loading.' and must defer addLayer until style.load
            expect(engine.isWebGLActive()).toBe(true);
            expect(pool.isActive('ctx-deferred-restore-engine')).toBe(true);
            expect(addLayerSpy).not.toHaveBeenCalled();
            expect(warnSpy).not.toHaveBeenCalled();

            // Once MapLibre finishes reloading the style, custom layer is added EXACTLY ONCE (no duplicate compile)
            simulatedStyleLoaded = true;
            harness.completeStyleLoad();
            expect(harness.images.has(SDF_SPRITE_IDS.PIN_CIRCLE)).toBe(true);
            const hatchAddCalls = addLayerSpy.mock.calls.filter(
                (call) => call[0]?.id === 'ctx-deferred-hatch',
            );
            expect(hatchAddCalls).toHaveLength(1);
            expect(hatchAddCalls[0]).toEqual([hatch, undefined]);
            expect(removeLayerSpy).not.toHaveBeenCalled();
            expect(warnSpy).not.toHaveBeenCalled();

            engine.destroy();
        } finally {
            warnSpy.mockRestore();
            container.remove();
        }
    });

    it('shares an identical world-grid-snapped u_patternAnchor across touching spatial-cell batches and world copies (k = -1, 0, +1), and unbinds WebGL2 VAO when createVertexArray() returns null', () => {
        const ctx = createMockWebGLContext('webgl2', {
            viewportWidth: 800,
            viewportHeight: 600,
        });
        const observedAnchorsAtDraw: Array<[number, number]> = [];
        let activeAnchor: [number, number] = [Number.NaN, Number.NaN];
        (ctx.gl.uniform2f as ReturnType<typeof vi.fn>).mockImplementation(
            (_loc: unknown, x: number, y: number) => {
                activeAnchor = [x, y];
            },
        );
        const origDraw = ctx.gl.drawElements as ReturnType<typeof vi.fn>;
        origDraw.mockImplementation(() => {
            observedAnchorsAtDraw.push([activeAnchor[0], activeAnchor[1]]);
        });

        const mockMap = {
            triggerRepaint: vi.fn(),
            getPixelRatio: () => 2,
            getZoom: () => 10,
            getCenter: () => ({ lng: 0.01, lat: 0.02 }),
            getRenderWorldCopies: () => true,
            getBounds: () => ({
                getWest: () => -360,
                getEast: () => 360,
            }),
        } as unknown as MapLibreMap;

        const layer = new ProceduralHatchLayer('seamless-anchor-test');
        layer.onAdd(mockMap, ctx.gl);

        // Two touching same-style polygons straddling the 2^-10 cell boundary at lng = 0 (Mercator x = 0.5)
        layer.setPolygons([
            {
                rings: [
                    [
                        [-0.1, 0.0],
                        [0.0, 0.0],
                        [0.0, 0.1],
                        [-0.1, 0.1],
                        [-0.1, 0.0],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#2563eb',
                spacing: 10,
                opacity: 0.6,
            },
            {
                rings: [
                    [
                        [0.0, 0.0],
                        [0.1, 0.0],
                        [0.1, 0.1],
                        [0.0, 0.1],
                        [0.0, 0.0],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#2563eb',
                spacing: 10,
                opacity: 0.6,
            },
        ]);

        const zoom = 10;
        const dpr = 2;
        const scalePx = 512 * 2 ** zoom * dpr;
        const vpW = 800;
        const vpH = 600;
        const [cx, cy] = [
            (0.01 + 180) / 360,
            0.5 -
                (0.25 *
                    Math.log(
                        (1 + Math.sin((0.02 * Math.PI) / 180)) /
                            (1 - Math.sin((0.02 * Math.PI) / 180)),
                    )) /
                    Math.PI,
        ];
        const mx = (2 * scalePx) / vpW;
        const my = (-2 * scalePx) / vpH;
        const orthoMat = new Float64Array([
            mx,
            0,
            0,
            0,
            0,
            my,
            0,
            0,
            0,
            0,
            1,
            0,
            -cx * mx,
            -cy * my,
            0,
            1,
        ]);

        layer.render(ctx.gl, {
            defaultProjectionData: { mainMatrix: orthoMat },
        } as unknown as CustomRenderMethodInput);

        // Two distinct spatial-cell batches drawn across world copies k = -1, 0, +1 (6 draw calls)
        expect(layer.getBatchCount()).toBe(2);
        expect(observedAnchorsAtDraw.length).toBeGreaterThanOrEqual(6);

        // Every batch AND every world copy (k = -1, 0, +1) must receive the EXACT same u_patternAnchor
        const expectedAnchor = computeFramePatternAnchor(
            orthoMat,
            zoom,
            0.01,
            0.02,
            vpW,
            vpH,
            10 * 2 * dpr,
            dpr,
        );
        const uniform2fCalls = (ctx.gl.uniform2f as ReturnType<typeof vi.fn>)
            .mock.calls;
        expect(uniform2fCalls).toHaveLength(2);
        expect(uniform2fCalls[0][1]).toBe(expectedAnchor[0]);
        expect(uniform2fCalls[0][2]).toBe(expectedAnchor[1]);
        expect(uniform2fCalls[1][1]).toBe(expectedAnchor[0]);
        expect(uniform2fCalls[1][2]).toBe(expectedAnchor[1]);
        for (const [ax, ay] of observedAnchorsAtDraw) {
            expect(ax).toBe(expectedAnchor[0]);
            expect(ay).toBe(expectedAnchor[1]);
        }

        // Continuity check across a gridL snap boundary: zero phase jump when Math.floor(cx / gridL) increments
        const wrapPx = 40;
        const gridL = wrapPx / scalePx;
        const makeOrthoForCenter = (centerX: number, centerY: number) =>
            new Float64Array([
                mx,
                0,
                0,
                0,
                0,
                my,
                0,
                0,
                0,
                0,
                1,
                0,
                -centerX * mx,
                -centerY * my,
                0,
                1,
            ]);
        const kStep = Math.floor(0.5 / gridL);
        const cxBefore = (kStep - 0.001) * gridL;
        const cxAfter = (kStep + 0.001) * gridL;
        const lngBefore = cxBefore * 360 - 180;
        const lngAfter = cxAfter * 360 - 180;
        const anchorBefore = computeFramePatternAnchor(
            makeOrthoForCenter(cxBefore, 0.5),
            zoom,
            lngBefore,
            0,
            vpW,
            vpH,
            wrapPx,
            dpr,
        );
        const anchorAfter = computeFramePatternAnchor(
            makeOrthoForCenter(cxAfter, 0.5),
            zoom,
            lngAfter,
            0,
            vpW,
            vpH,
            wrapPx,
            dpr,
        );
        // Circular delta modulo wrapPx equals -0.002 * wrapPx = -0.08 px (no wrap jump!)
        const rawDelta = anchorAfter[0] - anchorBefore[0];
        const wrappedDelta =
            ((((rawDelta + wrapPx / 2) % wrapPx) + wrapPx) % wrapPx) -
            wrapPx / 2;
        expect(wrappedDelta).toBeCloseTo(-0.002 * wrapPx, 5);

        layer.onRemove(mockMap, ctx.gl);

        // N3: WebGL2 createVertexArray() === null must call bindVertexArray(null) BEFORE bindBuffer
        const nullVaoCtx = createMockWebGLContext('webgl2');
        (
            nullVaoCtx.gl.createVertexArray as ReturnType<typeof vi.fn>
        ).mockReturnValue(null);
        (
            nullVaoCtx.gl.bindVertexArray as ReturnType<typeof vi.fn>
        ).mockImplementation((vao: unknown) => {
            nullVaoCtx.callOrder.push(
                vao === null ? 'bindVao2(null)' : 'bindVao2(obj)',
            );
        });
        const nullVaoLayer = new ProceduralHatchLayer('null-vao-webgl2');
        nullVaoLayer.onAdd(mockMap, nullVaoCtx.gl);
        nullVaoLayer.setPolygons([
            {
                rings: [
                    [
                        [4.88, 52.36],
                        [4.9, 52.36],
                        [4.9, 52.38],
                        [4.88, 52.38],
                        [4.88, 52.36],
                    ],
                ],
                pattern: 'horizontal',
                color: '#16a34a',
            },
        ]);
        nullVaoCtx.callOrder.length = 0;
        nullVaoLayer.render(nullVaoCtx.gl, {
            defaultProjectionData: { mainMatrix: orthoMat },
        } as unknown as CustomRenderMethodInput);

        const firstNullUnbind = nullVaoCtx.callOrder.indexOf('bindVao2(null)');
        const firstArrayBind =
            nullVaoCtx.callOrder.indexOf('bindBuffer(ARRAY)');
        expect(firstNullUnbind).toBeGreaterThanOrEqual(0);
        expect(firstNullUnbind).toBeLessThan(firstArrayBind);
        // Both upload and render paths unbind VAO before binding buffers
        expect(
            nullVaoCtx.callOrder.filter((op) => op === 'bindVao2(null)').length,
        ).toBeGreaterThanOrEqual(2);

        nullVaoLayer.onRemove(mockMap, nullVaoCtx.gl);
    });

    it('keeps u_patternAnchor smooth without jumps while panning at 30° bearing and 45° pitch across gridL boundaries', () => {
        // Replicates the exact zoom=10, dpr=2, wrapPx=32, bearing=30° scenario
        // across a gridL snap boundary where axis-aligned snapping used to jump
        // by (-4.34, +15.97) px for a 0.064 px pan.
        const zoom = 10;
        const dpr = 2;
        const wrapPx = 32;
        const vpW = 1200;
        const vpH = 800;
        const scalePx = 512 * Math.pow(2, zoom) * dpr;
        const gridL = wrapPx / scalePx;

        // Build a 2D rotated column-major clip matrix for bearing theta (radians)
        // mapping Mercator (x, y) around (centerX, centerY) into NDC:
        //   screenDx = scalePx * ((x - cx)*cosT + (y - cy)*sinT)
        //   screenDy = scalePx * ((x - cx)*sinT - (y - cy)*cosT)
        const makeRotatedMatrix = (
            centerX: number,
            centerY: number,
            bearingDeg: number,
            pitchDeg = 0,
        ): Float64Array => {
            const theta = (bearingDeg * Math.PI) / 180;
            const cosT = Math.cos(theta);
            const sinT = Math.sin(theta);
            const cosP = Math.cos((pitchDeg * Math.PI) / 180);
            const sx = (2 * scalePx) / vpW;
            const sy = (2 * scalePx * cosP) / vpH;
            const m0 = sx * cosT;
            const m1 = sy * sinT;
            const m4 = sx * sinT;
            const m5 = -sy * cosT;
            const m12 = -(m0 * centerX + m4 * centerY);
            const m13 = -(m1 * centerX + m5 * centerY);
            return new Float64Array([
                m0,
                m1,
                0,
                0,
                m4,
                m5,
                0,
                0,
                0,
                0,
                1,
                0,
                m12,
                m13,
                0,
                1,
            ]);
        };

        const wrappedDiff = (a: number, b: number, period: number): number =>
            ((((a - b + period / 2) % period) + period) % period) - period / 2;

        // 1. Direct computeFramePatternAnchor continuity test with stickyState across gridL at 30° bearing
        const sticky = createStickyPatternAnchorState();
        const kStep = Math.floor(0.5 / gridL);
        const cx0 = (kStep - 0.001) * gridL;
        const cx1 = (kStep + 0.001) * gridL;
        const cy0 = 0.5;
        const lng0 = cx0 * 360 - 180;
        const lng1 = cx1 * 360 - 180;
        const mat0 = makeRotatedMatrix(cx0, cy0, 30, 0);
        const mat1 = makeRotatedMatrix(cx1, cy0, 30, 0);

        const a0 = computeFramePatternAnchor(
            mat0,
            zoom,
            lng0,
            0,
            vpW,
            vpH,
            wrapPx,
            dpr,
            sticky,
            30,
            0,
        );
        const a1 = computeFramePatternAnchor(
            mat1,
            zoom,
            lng1,
            0,
            vpW,
            vpH,
            wrapPx,
            dpr,
            sticky,
            30,
            0,
        );

        // Exact map-content displacement in physical viewport pixels for pan (cx0 -> cx1) at bearing 30°
        const dMercX = cx1 - cx0;
        const theta30 = (30 * Math.PI) / 180;
        const expectedDx = -scalePx * dMercX * Math.cos(theta30);
        const expectedDy = -scalePx * dMercX * Math.sin(theta30);
        expect(wrappedDiff(a1[0], a0[0], wrapPx)).toBeCloseTo(expectedDx, 5);
        expect(wrappedDiff(a1[1], a0[1], wrapPx)).toBeCloseTo(expectedDy, 5);

        // 2. End-to-end ProceduralHatchLayer.render() across 2 touching spatial-cell batches
        //    panning 20 steps across multiple gridL boundaries at 30° bearing & 45° pitch
        const ctx = createMockWebGLContext('webgl2');
        const testVpW = ctx.gl.drawingBufferWidth;
        const testVpH = ctx.gl.drawingBufferHeight;
        const makeRenderMatrix = (
            centerX: number,
            centerY: number,
            bearingDeg: number,
            pitchDeg = 0,
        ): Float64Array => {
            const theta = (bearingDeg * Math.PI) / 180;
            const cosT = Math.cos(theta);
            const sinT = Math.sin(theta);
            const cosP = Math.cos((pitchDeg * Math.PI) / 180);
            const sx = (2 * scalePx) / testVpW;
            const sy = (2 * scalePx * cosP) / testVpH;
            const m0 = sx * cosT;
            const m1 = sy * sinT;
            const m4 = sx * sinT;
            const m5 = -sy * cosT;
            const m12 = -(m0 * centerX + m4 * centerY);
            const m13 = -(m1 * centerX + m5 * centerY);
            return new Float64Array([
                m0,
                m1,
                0,
                0,
                m4,
                m5,
                0,
                0,
                0,
                0,
                1,
                0,
                m12,
                m13,
                0,
                1,
            ]);
        };
        let activeCenterLng = lng0;
        let activeCenterLat = 0;
        let activeBearing = 30;
        let activePitch = 0;
        const mockMap = {
            triggerRepaint: vi.fn(),
            getPixelRatio: () => dpr,
            getRenderWorldCopies: () => false,
            getCanvas: () => ({ width: testVpW, height: testVpH }),
            getZoom: () => zoom,
            getCenter: () => ({ lng: activeCenterLng, lat: activeCenterLat }),
            getBearing: () => activeBearing,
            getPitch: () => activePitch,
        } as unknown as MapLibreMap;

        const layer = new ProceduralHatchLayer('rotated-pan-continuity');
        layer.onAdd(mockMap, ctx.gl);
        // Two touching same-style polygons straddling a 2^-10 cell boundary near lng=0
        layer.setPolygons([
            {
                rings: [
                    [
                        [-0.02, -0.01],
                        [0.0, -0.01],
                        [0.0, 0.01],
                        [-0.02, 0.01],
                        [-0.02, -0.01],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#dc2626',
                spacing: 8, // wrapPx = 8 * 2 * 2 = 32
            },
            {
                rings: [
                    [
                        [0.0, -0.01],
                        [0.02, -0.01],
                        [0.02, 0.01],
                        [0.0, 0.01],
                        [0.0, -0.01],
                    ],
                ],
                pattern: 'diagonal-ne',
                color: '#dc2626',
                spacing: 8,
            },
        ]);

        const uniform2fMock = ctx.gl.uniform2f as ReturnType<typeof vi.fn>;
        let prevAnchor: [number, number] | null = null;
        let prevCx = cx0;
        const stepMerc = gridL * 0.37; // crosses gridL boundaries repeatedly
        for (let step = 0; step < 20; step++) {
            const curCx = cx0 + step * stepMerc;
            activeCenterLng = curCx * 360 - 180;
            uniform2fMock.mockClear();
            layer.render(ctx.gl, {
                defaultProjectionData: {
                    mainMatrix: makeRenderMatrix(curCx, cy0, 30, 0),
                },
            } as unknown as CustomRenderMethodInput);

            // Both touching batches share the exact same anchor
            expect(uniform2fMock.mock.calls).toHaveLength(2);
            const curAnchor: [number, number] = [
                uniform2fMock.mock.calls[0][1] as number,
                uniform2fMock.mock.calls[0][2] as number,
            ];
            expect(uniform2fMock.mock.calls[1][1]).toBe(curAnchor[0]);
            expect(uniform2fMock.mock.calls[1][2]).toBe(curAnchor[1]);

            if (prevAnchor) {
                const dx = curCx - prevCx;
                const expDx = -scalePx * dx * Math.cos(theta30);
                const expDy = -scalePx * dx * Math.sin(theta30);
                expect(
                    wrappedDiff(curAnchor[0], prevAnchor[0], wrapPx),
                ).toBeCloseTo(expDx, 5);
                expect(
                    wrappedDiff(curAnchor[1], prevAnchor[1], wrapPx),
                ).toBeCloseTo(expDy, 5);
            }
            prevAnchor = curAnchor;
            prevCx = curCx;
        }

        // 3. Tilted (pitch = 45°, bearing = 0°) panning along Y: zero pitch jump!
        activeBearing = 0;
        activePitch = 45;
        const cos45 = Math.cos((45 * Math.PI) / 180);
        const cyStart = 0.5;
        const stepMercY = gridL * 0.41;
        prevAnchor = null;
        let prevCy = cyStart;
        for (let step = 0; step < 10; step++) {
            const curCy = cyStart + step * stepMercY;
            activeCenterLng = 0;
            activeCenterLat =
                (2 * Math.atan(Math.exp((0.5 - curCy) * 2 * Math.PI)) -
                    Math.PI / 2) *
                (180 / Math.PI);
            uniform2fMock.mockClear();
            layer.render(ctx.gl, {
                defaultProjectionData: {
                    mainMatrix: makeRenderMatrix(0.5, curCy, 0, 45),
                },
            } as unknown as CustomRenderMethodInput);
            const curAnchor: [number, number] = [
                uniform2fMock.mock.calls[0][1] as number,
                uniform2fMock.mock.calls[0][2] as number,
            ];
            expect(uniform2fMock.mock.calls[1][1]).toBe(curAnchor[0]);
            expect(uniform2fMock.mock.calls[1][2]).toBe(curAnchor[1]);
            if (prevAnchor) {
                const dy = curCy - prevCy;
                // Screen Y moves by +scalePx * cos(45°) * dy (Mercator Y points south, screen Y points north)
                const expDy = scalePx * cos45 * dy;
                expect(
                    wrappedDiff(curAnchor[1], prevAnchor[1], wrapPx),
                ).toBeCloseTo(expDy, 5);
                expect(
                    wrappedDiff(curAnchor[0], prevAnchor[0], wrapPx),
                ).toBeCloseTo(0, 5);
            }
            prevAnchor = curAnchor;
            prevCy = curCy;
        }

        layer.onRemove(mockMap, ctx.gl);
    });
});
