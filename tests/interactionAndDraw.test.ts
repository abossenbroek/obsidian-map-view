/**
 * @vitest-environment jsdom
 */
import type { Feature, LineString, Polygon } from 'geojson';
import type {
    ControlPosition,
    IControl,
    LayerSpecification,
    Map as MapLibreMap,
    MapGeoJSONFeature,
    PointLike,
    QueryRenderedFeaturesOptions,
    SourceSpecification,
} from 'maplibre-gl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    buildGeodesicCirclePolygon,
    buildGeodesicFovWedgePolygon,
    DEFAULT_CIRCLE_VERTICES,
    type DrawMapEngineLike,
    EDIT_MIDPOINTS_LAYER_ID,
    EDIT_MIDPOINTS_SOURCE_ID,
    EDIT_PREVIEW_FILL_LAYER_ID,
    EDIT_PREVIEW_LINE_LAYER_ID,
    EDIT_PREVIEW_POINT_LAYER_ID,
    EDIT_PREVIEW_SOURCE_ID,
    EDIT_VERTICES_LAYER_ID,
    EDIT_VERTICES_SOURCE_ID,
    geodesicBearingAndDistance,
    MapDrawController,
    MvEditDrawToolbar,
} from '../src/edit/mapDrawController';
import {
    classifyHitFeatures,
    createMapVirtualAnchor,
    InteractionController,
    type InteractionMapEngineLike,
    KEYBOARD_PAN_SHIFT_STEP_PX,
    KEYBOARD_PAN_STEP_PX,
} from '../src/engine/interactionController';
import type {
    CameraAnimationOptions,
    EngineCameraOptions,
    MapEngineEventHandler,
    MapLibreEngineInstanceLike,
} from '../src/engine/mapEngine';
import {
    GeoLatLng,
    type GeoPoint2D,
    type LatLngInput,
} from '../src/geo/latLng';

// ============================================================================
// Deterministic Mock MapEngine Harness
// ============================================================================

interface MockEngineHarness {
    engine: InteractionMapEngineLike & DrawMapEngineLike;
    containerEl: HTMLDivElement;
    canvasEl: HTMLCanvasElement;
    listeners: Map<string, Set<MapEngineEventHandler>>;
    sources: Map<string, SourceSpecification>;
    geoData: Map<string, GeoJSON.GeoJSON>;
    layers: Map<string, LayerSpecification>;
    controls: Map<IControl, ControlPosition | undefined>;
    dragPan: {
        enabled: boolean;
        enable: ReturnType<typeof vi.fn>;
        disable: ReturnType<typeof vi.fn>;
    };
    queryRenderedFeatures: ReturnType<typeof vi.fn>;
    zoomIn: ReturnType<typeof vi.fn>;
    zoomOut: ReturnType<typeof vi.fn>;
    easeTo: ReturnType<typeof vi.fn>;
    resetNorthPitch: ReturnType<typeof vi.fn>;
    emitMapEvent: (event: string, payload?: unknown) => void;
    setLocked: (locked: boolean) => void;
    setCenter: (center: GeoLatLng) => void;
    setContainerRect: (rect: Partial<DOMRect>) => void;
    setQueryResult: (features: MapGeoJSONFeature[]) => void;
}

/**
 * Simple linear projection around `(lat = 0, lng = 0)` at `100 px / deg` so
 * `project` and `unproject` are exact inverses in unit tests.
 */
function createMockEngine(): MockEngineHarness {
    const containerEl = document.createElement('div');
    Object.defineProperty(containerEl, 'clientWidth', {
        configurable: true,
        value: 800,
    });
    Object.defineProperty(containerEl, 'clientHeight', {
        configurable: true,
        value: 600,
    });
    let containerRect: DOMRect = {
        x: 50,
        y: 40,
        left: 50,
        top: 40,
        right: 850,
        bottom: 640,
        width: 800,
        height: 600,
        toJSON() {
            return {};
        },
    };
    containerEl.getBoundingClientRect = () => containerRect;

    const canvasEl = document.createElement('canvas');
    containerEl.appendChild(canvasEl);
    document.body.appendChild(containerEl);

    const listeners = new Map<string, Set<MapEngineEventHandler>>();
    const sources = new Map<string, SourceSpecification>();
    const geoData = new Map<string, GeoJSON.GeoJSON>();
    const layers = new Map<string, LayerSpecification>();
    const controls = new Map<IControl, ControlPosition | undefined>();

    let locked = false;
    let center = new GeoLatLng(52.0, 4.0);
    let currentQueryResult: MapGeoJSONFeature[] = [];

    const dragPan = {
        enabled: true,
        enable: vi.fn(() => {
            dragPan.enabled = true;
        }),
        disable: vi.fn(() => {
            dragPan.enabled = false;
        }),
    };

    const project = (latLng: LatLngInput): GeoPoint2D => {
        const g = GeoLatLng.from(latLng);
        return {
            x: 400 + (g.lng - center.lng) * 100,
            y: 300 - (g.lat - center.lat) * 100,
        };
    };

    const unproject = (pt: GeoPoint2D | [number, number]): GeoLatLng => {
        const x = Array.isArray(pt) ? pt[0] : pt.x;
        const y = Array.isArray(pt) ? pt[1] : pt.y;
        return new GeoLatLng(
            center.lat - (y - 300) / 100,
            center.lng + (x - 400) / 100,
        );
    };

    const rawMap = {
        getCanvas: () => canvasEl,
        getContainer: () => containerEl,
        getLayer: (id: string) =>
            layers.get(id) ??
            // Treat default test hit-layer IDs as present unless explicitly absent
            (id.startsWith('mv-') && !id.startsWith('mv-edit-')
                ? { id }
                : undefined),
        dragPan,
    } as unknown as MapLibreEngineInstanceLike;

    const queryRenderedFeatures = vi.fn(
        (
            _pointOrBox?: PointLike | [PointLike, PointLike],
            _opts?: QueryRenderedFeaturesOptions,
        ): MapGeoJSONFeature[] => currentQueryResult,
    );
    const zoomIn = vi.fn(
        (_delta?: number, _opts?: CameraAnimationOptions) => {},
    );
    const zoomOut = vi.fn(
        (_delta?: number, _opts?: CameraAnimationOptions) => {},
    );
    const easeTo = vi.fn((opts: EngineCameraOptions) => {
        if (opts.center) {
            center = GeoLatLng.from(opts.center);
        }
    });
    const resetNorthPitch = vi.fn((_opts?: CameraAnimationOptions) => {});

    const engine: InteractionMapEngineLike & DrawMapEngineLike = {
        getContainerElement: () => containerEl,
        on(event: string, fn: MapEngineEventHandler) {
            let set = listeners.get(event);
            if (!set) {
                set = new Set();
                listeners.set(event, set);
            }
            set.add(fn);
        },
        off(event: string, fn: MapEngineEventHandler) {
            listeners.get(event)?.delete(fn);
        },
        project,
        unproject,
        queryRenderedFeatures,
        getCenter: () => center.clone(),
        getZoom: () => 12,
        zoomIn,
        zoomOut,
        easeTo,
        resetNorthPitch,
        isLocked: () => locked,
        setOverlaySource(id: string, spec: SourceSpecification) {
            sources.set(id, spec);
            if (spec.type === 'geojson' && typeof spec.data !== 'string') {
                geoData.set(id, spec.data);
            }
        },
        removeOverlaySource(id: string) {
            sources.delete(id);
            geoData.delete(id);
        },
        setGeoJsonData(id: string, data: GeoJSON.GeoJSON) {
            geoData.set(id, data);
        },
        addOverlayLayer(spec: LayerSpecification) {
            layers.set(spec.id, spec);
        },
        removeOverlayLayer(id: string) {
            layers.delete(id);
        },
        addControl(ctrl: IControl, pos?: ControlPosition) {
            controls.set(ctrl, pos);
            const el = ctrl.onAdd(rawMap as unknown as MapLibreMap);
            containerEl.appendChild(el);
        },
        removeControl(ctrl: IControl) {
            if (controls.delete(ctrl)) {
                ctrl.onRemove(rawMap as unknown as MapLibreMap);
            }
        },
        getRawMap: () => rawMap,
    };

    return {
        engine,
        containerEl,
        canvasEl,
        listeners,
        sources,
        geoData,
        layers,
        controls,
        dragPan,
        queryRenderedFeatures,
        zoomIn,
        zoomOut,
        easeTo,
        resetNorthPitch,
        emitMapEvent(event: string, payload?: unknown) {
            const set = listeners.get(event);
            if (!set) return;
            for (const fn of Array.from(set)) {
                fn(payload);
            }
        },
        setLocked(next: boolean) {
            locked = next;
        },
        setCenter(next: GeoLatLng) {
            center = next.clone();
        },
        setContainerRect(rect: Partial<DOMRect>) {
            containerRect = { ...containerRect, ...rect };
        },
        setQueryResult(features: MapGeoJSONFeature[]) {
            currentQueryResult = features;
        },
    };
}

function makeMockFeature(
    layerId: string,
    properties: Record<string, unknown>,
    coords?: [number, number],
    id?: string | number,
): MapGeoJSONFeature {
    return {
        type: 'Feature',
        id,
        layer: { id: layerId } as MapGeoJSONFeature['layer'],
        properties,
        geometry: coords
            ? { type: 'Point', coordinates: coords }
            : {
                  type: 'LineString',
                  coordinates: [
                      [4, 52],
                      [4.1, 52.1],
                  ],
              },
    } as unknown as MapGeoJSONFeature;
}

// ============================================================================
// Suite 1: InteractionController
// ============================================================================

describe('InteractionController', () => {
    let harness: MockEngineHarness;
    let rafQueue: Map<number, FrameRequestCallback>;
    let nextRafId: number;
    let cancelRafSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        harness = createMockEngine();
        rafQueue = new Map();
        nextRafId = 1;

        vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
            const id = nextRafId++;
            rafQueue.set(id, cb);
            return id;
        });
        cancelRafSpy = vi
            .spyOn(window, 'cancelAnimationFrame')
            .mockImplementation((id: number) => {
                rafQueue.delete(id);
            });
    });

    afterEach(() => {
        vi.restoreAllMocks();
        harness.containerEl.remove();
    });

    const flushRaf = () => {
        const entries = Array.from(rafQueue.entries());
        rafQueue.clear();
        for (const [, cb] of entries) {
            cb(performance.now());
        }
    };

    it('coalesces 50 rapid pointermove events into a single queryRenderedFeatures call per animation frame', () => {
        const onHoverChange = vi.fn();
        const ctrl = new InteractionController(harness.engine, {
            onHoverChange,
        });

        harness.setQueryResult([
            makeMockFeature('mv-markers', { markerId: 'note-42' }, [4.2, 52.2]),
        ]);

        for (let i = 0; i < 50; i++) {
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointermove', {
                    clientX: 50 + 100 + i,
                    clientY: 40 + 200 + i,
                }),
            );
        }

        // Before rAF fires, zero GPU hit-tests executed
        expect(harness.queryRenderedFeatures).not.toHaveBeenCalled();

        flushRaf();

        // Exactly ONE GPU hit-test executed using the final coalesced pointer position
        expect(harness.queryRenderedFeatures).toHaveBeenCalledTimes(1);
        expect(harness.queryRenderedFeatures.mock.calls[0][0]).toEqual([
            149, 249,
        ]);
        expect(onHoverChange).toHaveBeenCalledTimes(1);
        expect(onHoverChange.mock.calls[0][0]).toMatchObject({
            kind: 'marker',
            markerId: 'note-42',
        });

        ctrl.dispose();
    });

    it('resolves strict top-down priority: edit-handle > special-pin > cluster > marker > geojson-feature', () => {
        const fallback = new GeoLatLng(52, 4);

        // Return features intentionally in reverse (bottom-up) order
        const geoFeat = makeMockFeature(
            'mv-geojson-lines',
            { featureKey: 'route-1' },
            undefined,
            'route-1',
        );
        const markerFeat = makeMockFeature(
            'mv-markers',
            { markerId: 'pin-9' },
            [4.01, 52.01],
        );
        const clusterFeat = makeMockFeature(
            'mv-clusters',
            { cluster: true, cluster_id: 77, point_count: 14 },
            [4.02, 52.02],
        );
        const specialFeat = makeMockFeature(
            'mv-highlight-pin',
            { specialRole: 'highlight' },
            [4.03, 52.03],
        );
        const editFeat = makeMockFeature(
            'mv-edit-vertices',
            { handleIndex: 3, isMidpoint: false, mvEditRole: 'vertex' },
            [4.04, 52.04],
        );

        // cluster beats marker & geojson
        const hit1 = classifyHitFeatures(
            [geoFeat, markerFeat, clusterFeat],
            fallback,
        );
        expect(hit1).toMatchObject({
            kind: 'cluster',
            clusterId: 77,
            pointCount: 14,
        });

        // marker beats geojson
        const hit2 = classifyHitFeatures([geoFeat, markerFeat], fallback);
        expect(hit2).toMatchObject({ kind: 'marker', markerId: 'pin-9' });

        // special-pin beats cluster, marker, geojson
        const hit3 = classifyHitFeatures(
            [geoFeat, markerFeat, clusterFeat, specialFeat],
            fallback,
        );
        expect(hit3).toEqual({ kind: 'special-pin', role: 'highlight' });

        // edit-handle beats everything
        const hit4 = classifyHitFeatures(
            [geoFeat, markerFeat, clusterFeat, specialFeat, editFeat],
            fallback,
        );
        expect(hit4).toEqual({
            kind: 'edit-handle',
            handleIndex: 3,
            isMidpoint: false,
        });

        // empty features -> none
        expect(classifyHitFeatures([], fallback)).toMatchObject({
            kind: 'none',
        });

        // P1-4: mv-special-pins (_mvKind + _mvSpecialPinId) and _mvId/_mvKey fallbacks when feature.id is absent
        const mvSpecialFeat = makeMockFeature(
            'mv-special-pins',
            { _mvKind: 'search-result', _mvSpecialPinId: 'sr-1' },
            [4.05, 52.05],
        );
        expect(classifyHitFeatures([mvSpecialFeat], fallback)).toEqual({
            kind: 'special-pin',
            role: 'search-result',
            pinId: 'sr-1',
        });

        const mvMarkerFeat = makeMockFeature(
            'mv-markers-unclustered',
            { _mvId: 'vault/note.md#1' },
            [4.06, 52.06],
        );
        expect(classifyHitFeatures([mvMarkerFeat], fallback)).toMatchObject({
            kind: 'marker',
            markerId: 'vault/note.md#1',
        });

        const mvGeoFeat = makeMockFeature('mv-geo-polys-fill', {
            _mvKey: 'layer-1::2::0',
        });
        expect(classifyHitFeatures([mvGeoFeat], fallback)).toMatchObject({
            kind: 'geojson-feature',
            featureKey: 'layer-1::2::0',
            layerId: 'mv-geo-polys-fill',
        });
    });

    it('updates cursor feedback for pointer, grab, grabbing, crosshair, and locked modes', () => {
        const ctrl = new InteractionController(harness.engine);
        expect(harness.canvasEl.style.cursor).toBe('grab');

        // Hover marker -> pointer
        harness.setQueryResult([
            makeMockFeature('mv-markers', { markerId: 'm1' }, [4, 52]),
        ]);
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointermove', { clientX: 450, clientY: 340 }),
        );
        flushRaf();
        expect(harness.canvasEl.style.cursor).toBe('pointer');

        // Dragging -> grabbing
        harness.emitMapEvent('dragstart');
        expect(harness.canvasEl.style.cursor).toBe('grabbing');
        harness.emitMapEvent('dragend');
        expect(harness.canvasEl.style.cursor).toBe('pointer');

        // Draw mode -> crosshair
        ctrl.setDrawMode(true);
        expect(harness.canvasEl.style.cursor).toBe('crosshair');
        ctrl.setDrawMode(false);
        expect(harness.canvasEl.style.cursor).toBe('pointer');

        // Leave canvas -> grab
        harness.containerEl.dispatchEvent(new MouseEvent('mouseleave'));
        expect(harness.canvasEl.style.cursor).toBe('grab');

        ctrl.dispose();
    });

    it('createMapVirtualAnchor dynamically projects coordinates relative to container bounding rect', () => {
        const coord = new GeoLatLng(52.5, 4.5);
        const anchor = createMapVirtualAnchor(harness.engine, coord);

        // project((52.5, 4.5)) around center (52, 4) -> x = 450, y = 250
        // containerRect left = 50, top = 40 -> viewport (500, 290)
        const rect1 = anchor.getBoundingClientRect();
        expect(rect1.left).toBe(500);
        expect(rect1.top).toBe(290);
        expect(rect1.width).toBe(0);
        expect(rect1.height).toBe(0);

        // Pan the map and move the container -> fresh DOMRect tracks smoothly
        harness.setCenter(new GeoLatLng(52.5, 4.5));
        harness.setContainerRect({ left: 120, top: 80 });
        const rect2 = anchor.getBoundingClientRect();
        expect(rect2.left).toBe(520);
        expect(rect2.top).toBe(380);
    });

    it('renders XSS-proof textContent-only cluster hover tooltip with up to 3 titles + sanitized color dots and auto-hides', () => {
        const ctrl = new InteractionController(harness.engine);

        ctrl.showClusterHoverTooltip(new GeoLatLng(52.0, 4.0), {
            count: 5,
            items: [
                {
                    title: '<img src=x onerror="window.__xss=1">Alpha',
                    color: '#ff5500',
                },
                {
                    title: '<script>alert(1)</script>Beta',
                    color: 'red; background:url(javascript:alert(1))',
                },
                { title: 'Gamma', color: 'rgb(10, 20, 30)' },
                { title: 'Delta (should be truncated)', color: '#00ff00' },
            ],
        });

        const tooltip = ctrl.getClusterTooltipElement();
        expect(tooltip).not.toBeNull();
        expect(tooltip?.classList.contains('mv-hidden')).toBe(false);
        expect(tooltip?.getAttribute('role')).toBe('tooltip');

        // Zero injected HTML elements (no <img> or <script>)
        expect(tooltip?.querySelector('img')).toBeNull();
        expect(tooltip?.querySelector('script')).toBeNull();

        // Only 3 items rendered + (+2) remainder
        const titles = Array.from(
            tooltip?.querySelectorAll('.mv-cluster-tooltip-title') ?? [],
        ).map((el) => el.textContent);
        expect(titles).toEqual([
            '<img src=x onerror="window.__xss=1">Alpha',
            '<script>alert(1)</script>Beta',
            'Gamma',
        ]);
        expect(
            tooltip?.querySelector('.mv-cluster-tooltip-count')?.textContent,
        ).toBe('5 pins');
        expect(
            tooltip?.querySelector('.mv-cluster-tooltip-more')?.textContent,
        ).toBe(' (+2)');

        // Malicious color on item 2 was rejected; valid colors on 1 & 3 applied
        const dots = tooltip?.querySelectorAll('.mv-cluster-tooltip-dot');
        expect(dots?.length).toBe(2);

        // Auto-hides on movestart
        harness.emitMapEvent('movestart');
        expect(tooltip?.classList.contains('mv-hidden')).toBe(true);

        // Show again and verify click auto-hides
        ctrl.showClusterHoverTooltip(new GeoLatLng(52, 4), {
            count: 2,
            items: [{ title: 'A' }],
        });
        expect(tooltip?.classList.contains('mv-hidden')).toBe(false);
        harness.emitMapEvent('click', {
            point: { x: 100, y: 100 },
            lngLat: { lng: 4, lat: 52 },
        });
        expect(tooltip?.classList.contains('mv-hidden')).toBe(true);

        // Show again and verify mouseleave auto-hides immediately
        ctrl.showClusterHoverTooltip(new GeoLatLng(52, 4), {
            count: 2,
            items: [{ title: 'A' }],
        });
        harness.containerEl.dispatchEvent(new MouseEvent('mouseleave'));
        expect(tooltip?.classList.contains('mv-hidden')).toBe(true);

        ctrl.dispose();
    });

    it('handles all accessible keyboard shortcuts and ignores keystrokes inside inputs/textareas/contentEditable', () => {
        const onSearchFocus = vi.fn();
        const onLegendToggle = vi.fn();
        const onDismiss = vi.fn();

        const ctrl = new InteractionController(harness.engine, {
            onSearchFocus,
            onLegendToggle,
            onDismiss,
        });

        const dispatchKey = (
            target: EventTarget,
            key: string,
            init: KeyboardEventInit = {},
        ) => {
            const ev = new KeyboardEvent('keydown', {
                key,
                bubbles: true,
                cancelable: true,
                ...init,
            });
            target.dispatchEvent(ev);
            return ev;
        };

        // + and = -> zoomIn
        dispatchKey(harness.containerEl, '+');
        dispatchKey(harness.containerEl, '=');
        expect(harness.zoomIn).toHaveBeenCalledTimes(2);

        // - and _ -> zoomOut
        dispatchKey(harness.containerEl, '-');
        dispatchKey(harness.containerEl, '_');
        expect(harness.zoomOut).toHaveBeenCalledTimes(2);

        // ArrowRight -> pan 80 px east (+0.8 deg lng at 100 px/deg)
        harness.setCenter(new GeoLatLng(52, 4));
        dispatchKey(harness.containerEl, 'ArrowRight');
        expect(harness.easeTo).toHaveBeenCalledTimes(1);
        const eastCenter = harness.easeTo.mock.calls[0][0].center as GeoLatLng;
        expect(eastCenter.lng).toBeCloseTo(4 + KEYBOARD_PAN_STEP_PX / 100, 6);
        expect(eastCenter.lat).toBeCloseTo(52, 6);

        // Shift+ArrowUp -> pan 240 px north (+2.4 deg lat at 100 px/deg)
        harness.setCenter(new GeoLatLng(52, 4));
        dispatchKey(harness.containerEl, 'ArrowUp', { shiftKey: true });
        const northCenter = harness.easeTo.mock.calls[1][0].center as GeoLatLng;
        expect(northCenter.lat).toBeCloseTo(
            52 + KEYBOARD_PAN_SHIFT_STEP_PX / 100,
            6,
        );
        expect(northCenter.lng).toBeCloseTo(4, 6);

        // n / N -> resetNorthPitch
        dispatchKey(harness.containerEl, 'n');
        dispatchKey(harness.containerEl, 'N');
        expect(harness.resetNorthPitch).toHaveBeenCalledTimes(2);

        // / -> search focus
        dispatchKey(harness.containerEl, '/');
        expect(onSearchFocus).toHaveBeenCalledTimes(1);

        // l / L -> legend toggle
        dispatchKey(harness.containerEl, 'l');
        dispatchKey(harness.containerEl, 'L');
        expect(onLegendToggle).toHaveBeenCalledTimes(2);

        // Escape -> dismiss & hide tooltip
        ctrl.showClusterHoverTooltip(new GeoLatLng(52, 4), {
            count: 3,
            items: [{ title: 'X' }],
        });
        dispatchKey(harness.containerEl, 'Escape');
        expect(onDismiss).toHaveBeenCalledTimes(1);
        expect(
            ctrl.getClusterTooltipElement()?.classList.contains('mv-hidden'),
        ).toBe(true);

        // Keystrokes inside <input>, <textarea>, and contentEditable MUST be ignored
        const input = document.createElement('input');
        const textarea = document.createElement('textarea');
        const editableDiv = document.createElement('div');
        editableDiv.setAttribute('contenteditable', 'true');
        harness.containerEl.append(input, textarea, editableDiv);

        dispatchKey(input, '+');
        dispatchKey(input, '/');
        dispatchKey(textarea, 'l');
        dispatchKey(editableDiv, 'n');
        dispatchKey(harness.containerEl, 'l', { ctrlKey: true });

        expect(harness.zoomIn).toHaveBeenCalledTimes(2);
        expect(onSearchFocus).toHaveBeenCalledTimes(1);
        expect(onLegendToggle).toHaveBeenCalledTimes(2);
        expect(harness.resetNorthPitch).toHaveBeenCalledTimes(2);

        ctrl.dispose();
    });

    it('cancels pending rAF, detaches all listeners, and removes tooltip DOM on dispose()', () => {
        const onClick = vi.fn();
        const onHoverChange = vi.fn();
        const onCanvasLeave = vi.fn();
        const ctrl = new InteractionController(harness.engine, {
            onClick,
            onHoverChange,
            onCanvasLeave,
        });

        // Queue a pending rAF hover hit-test and create tooltip
        ctrl.showClusterHoverTooltip(new GeoLatLng(52, 4), {
            count: 2,
            items: [{ title: 'Alpha' }],
        });
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointermove', { clientX: 120, clientY: 120 }),
        );
        expect(rafQueue.size).toBe(1);

        ctrl.dispose();

        // Pending rAF cancelled, tooltip removed, all MapEngine listeners detached
        expect(cancelRafSpy).toHaveBeenCalledTimes(1);
        expect(ctrl.getClusterTooltipElement()).toBeNull();
        expect(
            harness.containerEl.querySelector('.mv-cluster-hover-tooltip'),
        ).toBeNull();
        for (const set of harness.listeners.values()) {
            expect(set.size).toBe(0);
        }

        // Post-dispose events fire zero callbacks
        harness.emitMapEvent('click', {
            point: { x: 100, y: 100 },
            lngLat: { lng: 4, lat: 52 },
        });
        harness.containerEl.dispatchEvent(new MouseEvent('mouseleave'));
        harness.containerEl.dispatchEvent(
            new KeyboardEvent('keydown', { key: '+', bubbles: true }),
        );
        expect(onClick).not.toHaveBeenCalled();
        expect(onCanvasLeave).not.toHaveBeenCalled();
        expect(harness.zoomIn).not.toHaveBeenCalled();

        // Idempotent second dispose
        expect(() => ctrl.dispose()).not.toThrow();
    });

    it('deduplicates DOM mouseleave + MapEngine mouseout and forwards leave InteractionEventMeta onHoverChange', () => {
        const onHoverChange = vi.fn();
        const onCanvasLeave = vi.fn();
        const ctrl = new InteractionController(harness.engine, {
            onHoverChange,
            onCanvasLeave,
        });

        // Hover over a marker first
        harness.setQueryResult([
            {
                layer: { id: 'mv-markers-unclustered' },
                geometry: { type: 'Point', coordinates: [4.2, 52.2] },
                properties: { markerId: 'marker-1' },
            } as unknown as MapGeoJSONFeature,
        ]);
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointermove', { clientX: 250, clientY: 200 }),
        );
        flushRaf();
        expect(onHoverChange).toHaveBeenCalledTimes(1);
        onHoverChange.mockClear();

        // Both DOM mouseleave and MapLibre mouseout fire for the same exit
        const leaveEv = new MouseEvent('mouseleave', {
            clientX: 300,
            clientY: 160,
        });
        harness.containerEl.dispatchEvent(leaveEv);
        harness.emitMapEvent('mouseout', { originalEvent: leaveEv });

        // Deduplicated: each callback fires exactly once, and onHoverChange receives full leave meta
        expect(onCanvasLeave).toHaveBeenCalledTimes(1);
        expect(onCanvasLeave).toHaveBeenCalledWith({ x: 300, y: 160 });
        expect(onHoverChange).toHaveBeenCalledTimes(1);
        const [nextTarget, prevTarget, leaveMeta] = onHoverChange.mock.calls[0];
        expect(nextTarget.kind).toBe('none');
        expect(prevTarget.kind).toBe('marker');
        expect(leaveMeta).toBeDefined();
        expect(leaveMeta.originalEvent).toBe(leaveEv);
        expect(leaveMeta.point).toEqual({ x: 250, y: 120 }); // 300-50, 160-40

        // Re-entering canvas via pointerenter resets deduplication for the next exit
        harness.containerEl.dispatchEvent(new MouseEvent('pointerenter'));
        harness.containerEl.dispatchEvent(
            new MouseEvent('mouseleave', { clientX: 310, clientY: 170 }),
        );
        expect(onCanvasLeave).toHaveBeenCalledTimes(2);

        // Synthetic leave without pointer coordinates must NOT invent {x:0,y:0} or map-center meta
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointermove', { clientX: 250, clientY: 200 }),
        );
        flushRaf();
        onHoverChange.mockClear();
        onCanvasLeave.mockClear();

        harness.emitMapEvent('mouseout', {
            originalEvent: new Event('mouseout'),
        });
        expect(onCanvasLeave).toHaveBeenCalledTimes(1);
        expect(onCanvasLeave).toHaveBeenCalledWith(null);
        expect(onHoverChange).toHaveBeenCalledTimes(1);
        const [synthNext, synthPrev, synthMeta] = onHoverChange.mock.calls[0];
        expect(synthNext.kind).toBe('none');
        expect(synthPrev.kind).toBe('marker');
        expect(synthMeta).toBeUndefined();

        ctrl.dispose();
    });
});

// ============================================================================
// Suite 2: MapDrawController & MvEditDrawToolbar
// ============================================================================

describe('MapDrawController & MvEditDrawToolbar', () => {
    let harness: MockEngineHarness;

    beforeEach(() => {
        harness = createMockEngine();
    });

    afterEach(() => {
        vi.restoreAllMocks();
        harness.containerEl.remove();
    });

    const clickAtCoord = (lat: number, lng: number) => {
        const pt = harness.engine.project(new GeoLatLng(lat, lng));
        harness.emitMapEvent('click', {
            point: pt,
            lngLat: { lng, lat },
        });
    };

    it('draws a Point on single click and returns cleanly to idle', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });

        draw.startDraw('point');
        expect(draw.getMode()).toBe('point');

        clickAtCoord(52.37, 4.89);

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('point');
        expect(feature.geometry).toEqual({
            type: 'Point',
            coordinates: [4.89, 52.37],
        });
        expect(draw.getMode()).toBe('idle');

        draw.dispose();
    });

    it('draws a LineString with Backspace undo and Enter commit', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });

        draw.startDraw('line');
        clickAtCoord(52.0, 4.0);
        clickAtCoord(52.2, 4.2);
        clickAtCoord(52.9, 4.9); // mistake vertex

        // Undo last vertex with Backspace
        harness.containerEl.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Backspace',
                bubbles: true,
                cancelable: true,
            }),
        );

        clickAtCoord(52.4, 4.4);

        // Commit with Enter
        harness.containerEl.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Enter',
                bubbles: true,
                cancelable: true,
            }),
        );

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('line');
        expect(feature.geometry.type).toBe('LineString');
        expect((feature.geometry as LineString).coordinates).toEqual([
            [4, 52],
            [4.2, 52.2],
            [4.4, 52.4],
        ]);
        expect(draw.getMode()).toBe('idle');

        draw.dispose();
    });

    it('draws a Polygon and closes the ring when clicking near the first vertex or pressing Enter', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });

        draw.startDraw('polygon');
        clickAtCoord(52.0, 4.0);
        clickAtCoord(52.0, 4.5);
        clickAtCoord(52.5, 4.5);
        // Click within snapClosePx of first vertex to close ring
        clickAtCoord(52.001, 4.001);

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('polygon');
        const ring = (feature.geometry as Polygon).coordinates[0];
        expect(ring.length).toBe(4);
        expect(ring[0]).toEqual(ring[ring.length - 1]);
        expect(draw.getMode()).toBe('idle');

        draw.dispose();
    });

    it('draws a 2-corner Rectangle as a closed 5-coordinate Polygon', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });

        draw.startDraw('rectangle');
        clickAtCoord(52.0, 4.0);
        clickAtCoord(52.5, 4.8);

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('rectangle');
        const ring = (feature.geometry as Polygon).coordinates[0];
        expect(ring).toEqual([
            [4, 52],
            [4.8, 52],
            [4.8, 52.5],
            [4, 52.5],
            [4, 52],
        ]);

        draw.dispose();
    });

    it('draws a 64-vertex WGS84 geodesic Circle polygon with accurate radius', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });

        draw.startDraw('circle');
        const center = new GeoLatLng(52.0, 4.0);
        const rim = new GeoLatLng(52.1, 4.0);
        clickAtCoord(center.lat, center.lng);
        clickAtCoord(rim.lat, rim.lng);

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('circle');
        const ring = (feature.geometry as Polygon).coordinates[0];
        // 64 distinct vertices + closing vertex = 65 coordinates
        expect(ring.length).toBe(DEFAULT_CIRCLE_VERTICES + 1);
        expect(ring[0]).toEqual(ring[ring.length - 1]);

        const expectedKm = geodesicBearingAndDistance(center, rim).distanceKm;
        expect(feature.properties?.radius_km).toBeCloseTo(expectedKm, 2);

        // Verify geodesic equidistance on cardinal samples
        for (const idx of [0, 16, 32, 48]) {
            const [lng, lat] = ring[idx];
            const d = geodesicBearingAndDistance(
                center,
                new GeoLatLng(lat, lng),
            ).distanceKm;
            expect(d).toBeCloseTo(expectedKm, 1);
        }

        // Also test direct pure helper
        const direct = buildGeodesicCirclePolygon(center, 5);
        expect(direct.geometry.coordinates[0].length).toBe(65);

        draw.dispose();
    });

    it('draws a 2-click Camera FOV wedge polygon computing exact bearing & range', () => {
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, {
            onCreate,
            fovOptions: {
                cameraFormat: '4x5',
                focalLengthMm: 300,
                color: '#d97706',
            },
        });

        draw.startDraw('fov');
        const origin = new GeoLatLng(-26.5, 29.1);
        const target = new GeoLatLng(-26.5, 29.2); // Due East (~90 deg)
        clickAtCoord(origin.lat, origin.lng);
        clickAtCoord(target.lat, target.lng);

        expect(onCreate).toHaveBeenCalledTimes(1);
        const [feature, shape] = onCreate.mock.calls[0];
        expect(shape).toBe('fov');
        expect(feature.geometry.type).toBe('Polygon');
        const ring = (feature.geometry as Polygon).coordinates[0];
        expect(ring[0]).toEqual(ring[ring.length - 1]);

        expect(feature.properties?.['annotation-type']).toBe('fov-wedge');
        expect(feature.properties?.fov_bearing_deg).toBeCloseTo(90, 0);
        expect(feature.properties?.camera_format).toBe('4x5');
        expect(feature.properties?.focal_length_mm).toBe(300);
        const expectedDistKm = geodesicBearingAndDistance(
            origin,
            target,
        ).distanceKm;
        expect(feature.properties?.fov_range_km).toBeCloseTo(expectedDistKm, 1);

        // Verify direct helper matches
        const direct = buildGeodesicFovWedgePolygon(origin, target, {
            cameraFormat: '6x7',
            focalLengthMm: 150,
        });
        expect(direct.properties?.camera_format).toBe('6x7');

        draw.dispose();
    });

    it('supports vertex dragging (disabling & restoring dragPan), midpoint insertion, and vertex deletion with min-vertex guard', () => {
        const onEdit = vi.fn();
        const onChange = vi.fn();
        const onCommit = vi.fn();
        const draw = new MapDrawController(harness.engine, { onEdit });

        const square: Feature<Polygon> = {
            type: 'Feature',
            id: 'poly-1',
            geometry: {
                type: 'Polygon',
                coordinates: [
                    [
                        [4.0, 52.0],
                        [4.4, 52.0],
                        [4.4, 52.4],
                        [4.0, 52.4],
                        [4.0, 52.0],
                    ],
                ],
            },
            properties: { name: 'Survey Block' },
        };

        draw.startEditingFeature(square, { onChange, onCommit });
        expect(draw.getMode()).toBe('edit');
        expect(harness.layers.has(EDIT_VERTICES_LAYER_ID)).toBe(true);
        expect(harness.layers.has(EDIT_MIDPOINTS_LAYER_ID)).toBe(true);

        // 1. Vertex drag: pointerdown on vertex 1 -> disables dragPan -> pointermove -> pointerup restores dragPan & commits
        harness.setQueryResult([
            makeMockFeature(
                EDIT_VERTICES_LAYER_ID,
                { handleIndex: 1, isMidpoint: false, mvEditRole: 'vertex' },
                [4.4, 52.0],
            ),
        ]);
        const v1Px = harness.engine.project(new GeoLatLng(52.0, 4.4));
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 50 + v1Px.x,
                clientY: 40 + v1Px.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.disable).toHaveBeenCalledTimes(1);
        expect(harness.dragPan.enabled).toBe(false);

        const draggedPx = harness.engine.project(new GeoLatLng(52.1, 4.6));
        window.dispatchEvent(
            new MouseEvent('pointermove', {
                clientX: 50 + draggedPx.x,
                clientY: 40 + draggedPx.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(onChange).toHaveBeenCalled();

        window.dispatchEvent(
            new MouseEvent('pointerup', {
                button: 0,
                clientX: 50 + draggedPx.x,
                clientY: 40 + draggedPx.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enable).toHaveBeenCalledTimes(1);
        expect(harness.dragPan.enabled).toBe(true);
        expect(onCommit).toHaveBeenCalledTimes(1);
        const afterDrag = onCommit.mock.calls[0][0] as Feature<Polygon>;
        expect(afterDrag.geometry.coordinates[0][1]).toEqual([4.6, 52.1]);

        // 2. Midpoint insertion: click midpoint 0 -> inserts new vertex between v0 and v1 (4 -> 5 vertices)
        harness.setQueryResult([
            makeMockFeature(
                EDIT_MIDPOINTS_LAYER_ID,
                {
                    handleIndex: 0,
                    insertAfterIndex: 0,
                    isMidpoint: true,
                    mvEditRole: 'midpoint',
                },
                [4.3, 52.05],
            ),
        ]);
        const midPx = harness.engine.project(new GeoLatLng(52.05, 4.3));
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 50 + midPx.x,
                clientY: 40 + midPx.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        window.dispatchEvent(
            new MouseEvent('pointerup', {
                button: 0,
                clientX: 50 + midPx.x,
                clientY: 40 + midPx.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enabled).toBe(true);
        const afterInsert = draw.getCurrentEditedFeature() as Feature<Polygon>;
        // 5 unique vertices + 1 closing vertex = 6 coordinates
        expect(afterInsert.geometry.coordinates[0].length).toBe(6);

        // 3. Vertex deletion with Alt+Click and min-vertex guard (Polygon minimum = 3)
        const deleteVertex0ViaAltClick = () => {
            harness.setQueryResult([
                makeMockFeature(
                    EDIT_VERTICES_LAYER_ID,
                    {
                        handleIndex: 0,
                        isMidpoint: false,
                        mvEditRole: 'vertex',
                    },
                    [4.0, 52.0],
                ),
            ]);
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointerdown', {
                    button: 0,
                    altKey: true,
                    clientX: 450,
                    clientY: 340,
                    bubbles: true,
                    cancelable: true,
                }),
            );
        };

        deleteVertex0ViaAltClick(); // 5 -> 4
        expect(
            (draw.getCurrentEditedFeature() as Feature<Polygon>).geometry
                .coordinates[0].length,
        ).toBe(5);

        deleteVertex0ViaAltClick(); // 4 -> 3
        expect(
            (draw.getCurrentEditedFeature() as Feature<Polygon>).geometry
                .coordinates[0].length,
        ).toBe(4);

        // Attempting to delete below 3 vertices MUST be rejected!
        const commitCountBefore = onCommit.mock.calls.length;
        deleteVertex0ViaAltClick();
        expect(
            (draw.getCurrentEditedFeature() as Feature<Polygon>).geometry
                .coordinates[0].length,
        ).toBe(4);
        expect(onCommit.mock.calls.length).toBe(commitCountBefore);

        // Also verify LineString min-vertex guard (= 2) via right-click contextmenu
        const line: Feature<LineString> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [4.0, 52.0],
                    [4.2, 52.2],
                    [4.4, 52.4],
                ],
            },
            properties: {},
        };
        draw.startEditingFeature(line);
        harness.setQueryResult([
            makeMockFeature(
                EDIT_VERTICES_LAYER_ID,
                { handleIndex: 1, isMidpoint: false, mvEditRole: 'vertex' },
                [4.2, 52.2],
            ),
        ]);
        harness.emitMapEvent('contextmenu', {
            point: { x: 420, y: 280 },
            lngLat: { lng: 4.2, lat: 52.2 },
            preventDefault: vi.fn(),
        });
        expect(
            (draw.getCurrentEditedFeature() as Feature<LineString>).geometry
                .coordinates.length,
        ).toBe(2);

        // Second right-click refuses to drop below 2 vertices
        harness.emitMapEvent('contextmenu', {
            point: { x: 420, y: 280 },
            lngLat: { lng: 4.2, lat: 52.2 },
            preventDefault: vi.fn(),
        });
        expect(
            (draw.getCurrentEditedFeature() as Feature<LineString>).geometry
                .coordinates.length,
        ).toBe(2);

        draw.dispose();
    });

    it('supports Marker Drag mode and Escape cancel cleanly restoring dragPan', () => {
        const onDrop = vi.fn();
        const onCancel = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCancel });

        draw.startDraggingMarker(
            'file-marker-7',
            new GeoLatLng(52.0, 4.0),
            onDrop,
        );
        expect(draw.getMode()).toBe('drag-marker');

        // Drag handle
        harness.setQueryResult([
            makeMockFeature(
                EDIT_VERTICES_LAYER_ID,
                { handleIndex: 0, isMidpoint: false, mvEditRole: 'vertex' },
                [4.0, 52.0],
            ),
        ]);
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 450,
                clientY: 340,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enabled).toBe(false);

        const dropPx = harness.engine.project(new GeoLatLng(52.3, 4.3));
        window.dispatchEvent(
            new MouseEvent('pointerup', {
                button: 0,
                clientX: 50 + dropPx.x,
                clientY: 40 + dropPx.y,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enabled).toBe(true);
        expect(draw.getMode()).toBe('idle');
        expect(onDrop).toHaveBeenCalledTimes(1);
        expect(onDrop.mock.calls[0][0].lat).toBeCloseTo(52.3, 4);
        expect(onDrop.mock.calls[0][0].lng).toBeCloseTo(4.3, 4);
        expect(onDrop.mock.calls[0][1]).toBe('file-marker-7');

        // Start a drag and hit Escape mid-drag -> restores dragPan & cancels
        draw.startDraggingMarker(
            'file-marker-8',
            new GeoLatLng(52.0, 4.0),
            onDrop,
        );
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 450,
                clientY: 340,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enabled).toBe(false);

        harness.containerEl.dispatchEvent(
            new KeyboardEvent('keydown', {
                key: 'Escape',
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(harness.dragPan.enabled).toBe(true);
        expect(draw.getMode()).toBe('idle');
        expect(onCancel).toHaveBeenCalledWith('drag-marker');
        expect(onDrop).toHaveBeenCalledTimes(1);

        draw.dispose();
    });

    it('mounts and toggles MvEditDrawToolbar via MapEngine.addControl and disposes cleanly with zero leaks', () => {
        const onModeChange = vi.fn();
        const draw = new MapDrawController(harness.engine, { onModeChange });

        draw.setToolbarVisible(true);
        expect(draw.isToolbarVisible()).toBe(true);
        const toolbar = draw.getToolbar();
        expect(toolbar).toBeInstanceOf(MvEditDrawToolbar);

        const root = toolbar?.getElement();
        expect(root).not.toBeNull();
        expect(root?.getAttribute('role')).toBe('toolbar');

        // Verify all expected Lucide buttons exist
        const toolIds = Array.from(
            root?.querySelectorAll('button[data-mv-draw-tool]') ?? [],
        ).map((b) => (b as HTMLButtonElement).dataset.mvDrawTool);
        expect(toolIds).toEqual([
            'point',
            'line',
            'polygon',
            'rectangle',
            'circle',
            'fov',
            'edit',
            'confirm',
            'cancel',
        ]);

        // Click 'polygon' button -> enters polygon mode and highlights active button
        const polyBtn = root?.querySelector(
            'button[data-mv-draw-tool="polygon"]',
        ) as HTMLButtonElement;
        polyBtn.click();
        expect(draw.getMode()).toBe('polygon');
        expect(polyBtn.classList.contains('is-active')).toBe(true);
        expect(polyBtn.getAttribute('aria-pressed')).toBe('true');

        // Click 'cancel' button -> returns to idle
        const cancelBtn = root?.querySelector(
            'button[data-mv-draw-tool="cancel"]',
        ) as HTMLButtonElement;
        cancelBtn.click();
        expect(draw.getMode()).toBe('idle');
        expect(polyBtn.classList.contains('is-active')).toBe(false);

        // Dispose removes every GPU edit layer & source, unmounts toolbar, and detaches all listeners
        draw.dispose();
        expect(draw.isToolbarVisible()).toBe(false);
        expect(harness.controls.size).toBe(0);
        expect(harness.layers.has(EDIT_PREVIEW_FILL_LAYER_ID)).toBe(false);
        expect(harness.layers.has(EDIT_PREVIEW_LINE_LAYER_ID)).toBe(false);
        expect(harness.layers.has(EDIT_PREVIEW_POINT_LAYER_ID)).toBe(false);
        expect(harness.layers.has(EDIT_VERTICES_LAYER_ID)).toBe(false);
        expect(harness.layers.has(EDIT_MIDPOINTS_LAYER_ID)).toBe(false);
        expect(harness.sources.has(EDIT_PREVIEW_SOURCE_ID)).toBe(false);
        expect(harness.sources.has(EDIT_VERTICES_SOURCE_ID)).toBe(false);
        expect(harness.sources.has(EDIT_MIDPOINTS_SOURCE_ID)).toBe(false);
        for (const set of harness.listeners.values()) {
            expect(set.size).toBe(0);
        }

        // Idempotent second dispose
        expect(() => draw.dispose()).not.toThrow();
    });

    it('fixes all P1-2 & P2-7 draw/edit bugs: single right-click delete, no duplicate pointermove, pointercancel/blur abort, locked-map preservation, stale suppressNextClick reset, and circle dragPan suspend/restore', () => {
        vi.useFakeTimers();
        try {
            const onCreate = vi.fn();
            const onEdit = vi.fn();
            const onChange = vi.fn();
            const draw = new MapDrawController(harness.engine, {
                onCreate,
                onEdit,
            });

            // 1. Single right-click vertex deletion (DOM contextmenu + MapEngine contextmenu must delete ONLY 1 vertex)
            const pentagon: Feature<Polygon> = {
                type: 'Feature',
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        [
                            [4.0, 52.0],
                            [4.4, 52.0],
                            [4.6, 52.2],
                            [4.4, 52.4],
                            [4.0, 52.4],
                            [4.0, 52.0],
                        ],
                    ],
                },
                properties: {},
            };
            draw.startEditingFeature(pentagon, { onChange });
            harness.setQueryResult([
                makeMockFeature(
                    EDIT_VERTICES_LAYER_ID,
                    { handleIndex: 2, isMidpoint: false, mvEditRole: 'vertex' },
                    [4.6, 52.2],
                ),
            ]);

            // Fire BOTH DOM contextmenu on containerEl AND MapEngine contextmenu (as MapLibre does)
            harness.containerEl.dispatchEvent(
                new MouseEvent('contextmenu', {
                    clientX: 510,
                    clientY: 320,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            harness.emitMapEvent('contextmenu', {
                point: { x: 460, y: 280 },
                lngLat: { lng: 4.6, lat: 52.2 },
                preventDefault: vi.fn(),
            });
            // 5 unique vertices -> 4 unique vertices (5 closed coords), NOT 3!
            expect(
                (draw.getCurrentEditedFeature() as Feature<Polygon>).geometry
                    .coordinates[0].length,
            ).toBe(5);

            // 2. Zero duplicate pointermove processing during drag inside containerEl + pointercancel/blur recovery
            harness.setQueryResult([
                makeMockFeature(
                    EDIT_VERTICES_LAYER_ID,
                    { handleIndex: 1, isMidpoint: false, mvEditRole: 'vertex' },
                    [4.4, 52.0],
                ),
            ]);
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointerdown', {
                    button: 0,
                    clientX: 490,
                    clientY: 340,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(harness.dragPan.enabled).toBe(false);

            // Bubbling pointermove starting on containerEl should invoke onChange ONCE (not twice!)
            onChange.mockClear();
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointermove', {
                    clientX: 500,
                    clientY: 330,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(onChange).toHaveBeenCalledTimes(1);

            // iOS pointercancel aborts drag cleanly and restores dragPan
            window.dispatchEvent(new Event('pointercancel'));
            expect(harness.dragPan.enabled).toBe(true);

            // Window blur also aborts an active drag and restores dragPan
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointerdown', {
                    button: 0,
                    clientX: 490,
                    clientY: 340,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(harness.dragPan.enabled).toBe(false);
            window.dispatchEvent(new Event('blur'));
            expect(harness.dragPan.enabled).toBe(true);

            // 3. Respect locked map: dragPan must NEVER be enabled/disabled when map is locked
            harness.setLocked(true);
            harness.dragPan.enabled = false;
            harness.dragPan.disable.mockClear();
            harness.dragPan.enable.mockClear();
            harness.containerEl.dispatchEvent(
                new MouseEvent('pointerdown', {
                    button: 0,
                    clientX: 490,
                    clientY: 340,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            window.dispatchEvent(
                new MouseEvent('pointerup', {
                    button: 0,
                    clientX: 500,
                    clientY: 330,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(harness.dragPan.disable).not.toHaveBeenCalled();
            expect(harness.dragPan.enable).not.toHaveBeenCalled();
            expect(harness.dragPan.enabled).toBe(false);

            // Unlock and restore dragPan for subsequent checks
            harness.setLocked(false);
            harness.dragPan.enabled = true;

            // 4. Stale suppressNextClick cleared after 80ms (and on next pointerdown) so next draw click is never swallowed
            draw.startDraw('point');
            vi.advanceTimersByTime(100);
            clickAtCoord(52.1, 4.1);
            expect(onCreate).toHaveBeenCalledTimes(1);

            // 5. P2-7: Circle draw drag suspends dragPan on pointerdown and restores on pointerup / pointercancel
            draw.startDraw('circle');
            clickAtCoord(52.0, 4.0); // place center
            const centerPx = harness.engine.project(new GeoLatLng(52.0, 4.0));
            harness.dragPan.disable.mockClear();
            harness.dragPan.enable.mockClear();

            harness.containerEl.dispatchEvent(
                new MouseEvent('pointerdown', {
                    button: 0,
                    clientX: 50 + centerPx.x,
                    clientY: 40 + centerPx.y,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(harness.dragPan.disable).toHaveBeenCalledTimes(1);
            expect(harness.dragPan.enabled).toBe(false);

            window.dispatchEvent(
                new MouseEvent('pointerup', {
                    button: 0,
                    clientX: 50 + centerPx.x + 60,
                    clientY: 40 + centerPx.y,
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(harness.dragPan.enable).toHaveBeenCalledTimes(1);
            expect(harness.dragPan.enabled).toBe(true);
            expect(onCreate).toHaveBeenCalledTimes(2);
            expect(onCreate.mock.calls[1][1]).toBe('circle');

            draw.dispose();
        } finally {
            vi.useRealTimers();
        }
    });

    it('handles foreign-realm MouseEvent objects without ev.point and cleans up popout drag listeners/timers after detachment', () => {
        const onClick = vi.fn();
        const ctrl = new InteractionController(harness.engine, { onClick });

        // Foreign-realm MouseEvent-like object (prototype !== window.MouseEvent.prototype)
        const foreignMouseEvent = Object.assign(Object.create(null), {
            clientX: 250,
            clientY: 190,
            button: 0,
            ctrlKey: false,
            metaKey: false,
        });
        expect(foreignMouseEvent instanceof MouseEvent).toBe(false);

        // Container rect is { left: 50, top: 40 } -> expected container point is (200, 150)
        harness.emitMapEvent('click', { originalEvent: foreignMouseEvent });
        expect(onClick).toHaveBeenCalledTimes(1);
        expect(onClick.mock.calls[0][1].point).toEqual({ x: 200, y: 150 });
        ctrl.dispose();

        // MapDrawController: foreign-realm event without ev.point computes exact container point & coord
        const onCreate = vi.fn();
        const draw = new MapDrawController(harness.engine, { onCreate });
        draw.startDraw('point');
        harness.emitMapEvent('click', { originalEvent: foreignMouseEvent });
        expect(onCreate).toHaveBeenCalledTimes(1);
        const expectedCoord = harness.engine.unproject({ x: 200, y: 150 });
        const createdPt = onCreate.mock.calls[0][0] as Feature<GeoJSON.Point>;
        expect(createdPt.geometry.coordinates[0]).toBeCloseTo(
            expectedCoord.lng,
            5,
        );
        expect(createdPt.geometry.coordinates[1]).toBeCloseTo(
            expectedCoord.lat,
            5,
        );
        draw.dispose();

        // Popout dragWindow & suppressClickTimerWin cleanup even after container detaches mid-drag
        const popoutDoc = document.implementation.createHTMLDocument('popout');
        const popoutListeners = new Map<string, Set<EventListener>>();
        const popoutClearTimeout = vi.fn();
        let nextTimerId = 41;
        const popoutWin = {
            addEventListener: vi.fn((type: string, fn: EventListener) => {
                let set = popoutListeners.get(type);
                if (!set) {
                    set = new Set();
                    popoutListeners.set(type, set);
                }
                set.add(fn);
            }),
            removeEventListener: vi.fn((type: string, fn: EventListener) => {
                popoutListeners.get(type)?.delete(fn);
            }),
            setTimeout: vi.fn(() => nextTimerId++),
            clearTimeout: popoutClearTimeout,
        } as unknown as Window;
        Object.defineProperty(popoutDoc, 'defaultView', {
            configurable: true,
            value: popoutWin,
        });
        Object.defineProperty(harness.containerEl, 'ownerDocument', {
            configurable: true,
            value: popoutDoc,
        });

        const popoutDraw = new MapDrawController(harness.engine);
        popoutDraw.startDraggingMarker(
            'popout-marker-1',
            new GeoLatLng(52.0, 4.0),
            vi.fn(),
        );
        harness.setQueryResult([
            makeMockFeature(
                EDIT_VERTICES_LAYER_ID,
                { handleIndex: 0, isMidpoint: false, mvEditRole: 'vertex' },
                [4.0, 52.0],
            ),
        ]);
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 450,
                clientY: 340,
                bubbles: true,
                cancelable: true,
            }),
        );
        expect(popoutListeners.get('pointermove')?.size).toBe(1);
        expect(popoutListeners.get('pointerup')?.size).toBe(1);

        // Detach container back to main document mid-drag BEFORE completing/disposing
        Object.defineProperty(harness.containerEl, 'ownerDocument', {
            configurable: true,
            value: document,
        });
        popoutDraw.dispose();
        expect(popoutListeners.get('pointermove')?.size).toBe(0);
        expect(popoutListeners.get('pointerup')?.size).toBe(0);
        expect(popoutListeners.get('pointercancel')?.size).toBe(0);
        expect(popoutListeners.get('blur')?.size).toBe(0);

        // Also verify suppressClickTimerWin cancels on originating popoutWin after detach
        Object.defineProperty(harness.containerEl, 'ownerDocument', {
            configurable: true,
            value: popoutDoc,
        });
        const popoutDraw2 = new MapDrawController(harness.engine);
        popoutDraw2.startEditingFeature({
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [4.0, 52.0],
                    [4.2, 52.2],
                ],
            },
            properties: {},
        });
        harness.setQueryResult([
            makeMockFeature(
                EDIT_VERTICES_LAYER_ID,
                { handleIndex: 0, isMidpoint: false, mvEditRole: 'vertex' },
                [4.0, 52.0],
            ),
        ]);
        harness.containerEl.dispatchEvent(
            new MouseEvent('pointerdown', {
                button: 0,
                clientX: 450,
                clientY: 340,
                bubbles: true,
                cancelable: true,
            }),
        );
        // Trigger pointerup via captured listener on popoutWin to arm suppressClickTimer
        const pointerUpFn = Array.from(
            popoutListeners.get('pointerup') ?? [],
        )[0];
        expect(pointerUpFn).toBeDefined();
        pointerUpFn(
            new MouseEvent('pointerup', {
                button: 0,
                clientX: 460,
                clientY: 350,
            }),
        );
        // Detach back to main document and dispose -> must clearTimeout on popoutWin
        Object.defineProperty(harness.containerEl, 'ownerDocument', {
            configurable: true,
            value: document,
        });
        popoutDraw2.dispose();
        expect(popoutClearTimeout).toHaveBeenCalledWith(41);
    });
});
