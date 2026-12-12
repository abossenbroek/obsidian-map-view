/**
 * Shared test helpers used across multiple test suites.
 * Import these rather than re-defining them locally.
 */

import type {
    IControl,
    MapOptions,
    SourceSpecification,
    StyleSpecification,
} from 'maplibre-gl';
import { App, TFile } from 'obsidian';
import type {
    MapEngineFactory,
    MapLibreEngineInstanceLike,
} from 'src/engine/mapEngine';
import { vi } from 'vitest';

/**
 * Build a mock App whose metadataCache and vault behave predictably.
 *
 * Default frontmatter is `{ locations: true }` so that `hasFrontMatterLocations`
 * returns true for .md files without any extra configuration — the simplest way
 * to activate inline GeoJSON / inline marker scanning in tests.  This key
 * (`locations`) is distinct from the location-value key (`location`) checked by
 * `getFrontMatterLocation`, so the default does not interfere with fileMarker tests.
 *
 * `vault.modify` is always stubbed so that tests for write paths (e.g. editGeoJson)
 * can assert on it without additional setup.
 */
export function makeApp(
    options: {
        frontmatter?: Record<string, any> | null;
        fileContent?: string;
        headings?: any[];
        blocks?: Record<string, any>;
    } = {},
) {
    const metadata = {
        frontmatter: options.frontmatter ?? { locations: true },
        tags: [] as any[],
        headings: options.headings,
        blocks: options.blocks,
    };
    const app = new App();
    app.metadataCache = {
        getFileCache: vi.fn().mockReturnValue(metadata),
    } as any;
    app.vault = {
        read: vi.fn().mockResolvedValue(options.fileContent ?? ''),
        modify: vi.fn().mockResolvedValue(undefined),
    } as any;
    return { app, metadata };
}

/**
 * Create a TFile-like object for the given path.
 * The obsidian mock hardcodes `extension` to `'md'`; this helper derives the
 * correct extension from the path so that tests with `.geojson`, `.gpx`, etc.
 * work properly with `buildGeoJsonLayers`.
 */
export function makeFile(path = 'test.md') {
    const file = new (TFile as any)(path);
    const dotIdx = path.lastIndexOf('.');
    if (dotIdx !== -1) file.extension = path.slice(dotIdx + 1);
    return file;
}

/** Mocked MapLibre GeoJSON / raster / vector source entry tracked by {@link MockMapLibreHarness}. */
export interface MockMapLibreSourceRecord {
    spec: SourceSpecification;
    data: any;
    setData: ReturnType<typeof vi.fn>;
    updateData: ReturnType<typeof vi.fn>;
    getClusterLeaves: ReturnType<typeof vi.fn>;
    getClusterExpansionZoom: ReturnType<typeof vi.fn>;
}

/** Inspectable MapLibre GL mock harness compatible with `MapEngine` and `MapContainer`. */
export interface MockMapLibreHarness {
    instance: MapLibreEngineInstanceLike;
    options: MapOptions;
    layerOrder: string[];
    layers: Map<string, any>;
    sources: Map<string, MockMapLibreSourceRecord>;
    images: Map<string, any>;
    paintProps: Map<string, Map<string, unknown>>;
    layoutProps: Map<string, Map<string, unknown>>;
    filters: Map<string, unknown>;
    featureStates: Map<string, Record<string, unknown>>;
    controls: Set<IControl>;
    setStyleCalls: Array<StyleSpecification | string>;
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

/** Options controlling mock MapLibre map behavior in JSDOM tests. */
export interface MockMapLibreFactoryOptions {
    /** Automatically mark style loaded and emit `style.load` on `setStyle` (default `true`). */
    autoFireStyleLoad?: boolean;
    /** Optional custom `queryRenderedFeatures` responder. */
    queryRenderedFeatures?: (
        geometry?: unknown,
        options?: { layers?: string[] },
    ) => unknown[];
}

/**
 * Create a single mock MapLibre GL JS v5 harness suitable for `MapEngine` and `MapContainer`
 * JSDOM unit, lifecycle, stress, and adversarial fuzz tests.
 */
export function createMockMapLibreHarness(
    options: MapOptions,
    factoryOpts: MockMapLibreFactoryOptions = {},
): MockMapLibreHarness {
    const autoFireStyleLoad = factoryOpts.autoFireStyleLoad ?? true;
    const layers = new Map<string, any>();
    const layerOrder: string[] = [];
    const sources = new Map<string, MockMapLibreSourceRecord>();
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
        const rec: MockMapLibreSourceRecord = {
            spec,
            data: spec.type === 'geojson' ? spec.data : null,
            setData: vi.fn((next: any) => {
                rec.data = next;
            }),
            updateData: vi.fn((diff: any) => {
                if (
                    diff &&
                    rec.data &&
                    rec.data.type === 'FeatureCollection' &&
                    Array.isArray(rec.data.features)
                ) {
                    const removeSet = new Set(diff.remove ?? []);
                    const updateMap = new Map<string | number, any>();
                    for (const f of diff.update ?? []) {
                        if (f?.id !== undefined) updateMap.set(f.id, f);
                    }
                    const nextFeatures = rec.data.features
                        .filter((f: any) => !removeSet.has(f?.id))
                        .map((f: any) =>
                            f?.id !== undefined && updateMap.has(f.id)
                                ? updateMap.get(f.id)
                                : f,
                        );
                    if (Array.isArray(diff.add) && diff.add.length > 0) {
                        nextFeatures.push(...diff.add);
                    }
                    rec.data = {
                        ...rec.data,
                        features: nextFeatures,
                    };
                }
            }),
            getClusterLeaves: vi.fn(
                async (_clusterId: number, limit = 100, offset = 0) => {
                    const features = Array.isArray(rec.data?.features)
                        ? rec.data.features
                        : [];
                    return features.slice(offset, offset + limit);
                },
            ),
            getClusterExpansionZoom: vi.fn(async () => Math.min(20, zoom + 2)),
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

    const containerEl =
        typeof options.container === 'string'
            ? (document.getElementById(options.container) ??
              document.createElement('div'))
            : (options.container ?? document.createElement('div'));
    const canvas = document.createElement('canvas');
    canvas.toDataURL = vi.fn(() => 'data:image/png;base64,MOCK_SNAPSHOT');

    const harness: MockMapLibreHarness = {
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
            if (typeof ctrl.onAdd === 'function') {
                const el = ctrl.onAdd(instance as any);
                if (el && containerEl) {
                    containerEl.appendChild(el);
                }
            }
        }),
        removeControl: vi.fn((ctrl: IControl) => {
            controls.delete(ctrl);
            if (typeof ctrl.onRemove === 'function') {
                ctrl.onRemove(instance as any);
            }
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
        queryRenderedFeatures: vi.fn((geometry?: unknown, opts?: any) => {
            if (factoryOpts.queryRenderedFeatures) {
                return factoryOpts.queryRenderedFeatures(geometry, opts) as any;
            }
            return [];
        }),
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
        _render: vi.fn(() => {
            harness.renderCalls++;
        }),
        ...handlers,
    };

    (instance as any).getContainer = () => containerEl;
    harness.instance = instance;
    return harness;
}

/**
 * Create a reusable Pure-WebGL MapLibre mock factory that tracks every instantiated
 * {@link MockMapLibreHarness}. Works both as a `MapEngine` `mapFactory` callback and as
 * a drop-in constructor mock for `maplibregl.Map` in `MapContainer` lifecycle/stress/fuzz tests.
 */
export function createMockMapLibreFactory(
    factoryOpts: MockMapLibreFactoryOptions = {},
): {
    harnesses: MockMapLibreHarness[];
    mapFactory: MapEngineFactory;
    MockMapConstructor: new (options: MapOptions) => MapLibreEngineInstanceLike;
    getLatestHarness: () => MockMapLibreHarness | undefined;
    reset: () => void;
} {
    const harnesses: MockMapLibreHarness[] = [];
    const mapFactory: MapEngineFactory = (options: MapOptions) => {
        const harness = createMockMapLibreHarness(options, factoryOpts);
        harnesses.push(harness);
        return harness.instance;
    };

    const MockMapConstructor = function MockMapLibreMap(
        this: unknown,
        options: MapOptions,
    ) {
        return mapFactory(options);
    } as unknown as new (options: MapOptions) => MapLibreEngineInstanceLike;

    return {
        harnesses,
        mapFactory,
        MockMapConstructor,
        getLatestHarness: () => harnesses[harnesses.length - 1],
        reset: () => {
            harnesses.length = 0;
        },
    };
}
