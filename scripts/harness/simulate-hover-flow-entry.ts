/**
 * @module harness/simulate-hover-flow-entry
 *
 * Browser-side Pure-WebGL2 Secunda dense-layer hover-popup simulation harness
 * executed inside real Headless Chrome via `scripts/simulate-hover-flow-browser.ts`.
 *
 * @remarks
 * Mounts the real {@link MapEngine}, {@link GeoJsonGpuLayer}, {@link InteractionController},
 * {@link SafeCorridorTracker}, and Popper.js v2 (`offset: [0, 6]`) over a dense
 * reproduction of Anton's Secunda multi-layer map (overlapping WebGL2 hatched
 * polygons, a red pipeline directly beneath the traverse corridor, a primary
 * GeoJSON Point pin `"Chris Hani Cemetery Ext 19"`, a nearby second pin, and
 * open empty map space), enforcing the exact hover-popup choreography used in
 * `src/mapContainer.ts`.
 */

import {
    createPopper,
    type Instance as PopperInstance,
    type VirtualElement,
} from '@popperjs/core';
import {
    type GeoJsonGpuInput,
    GeoJsonGpuLayer,
} from '../../src/engine/geojsonGpuLayer.ts';
import {
    CORRIDOR_STALL_TIMEOUT_MS,
    type CorridorPoint,
    SafeCorridorTracker,
} from '../../src/engine/hoverCorridor.ts';
import {
    createMapVirtualAnchor,
    type HitTarget,
    InteractionController,
    type InteractionEventMeta,
} from '../../src/engine/interactionController.ts';
import { MapEngine } from '../../src/engine/mapEngine.ts';
import { GeoLatLng, geoLatLng } from '../../src/geo/latLng.ts';
import { buildPersistentBasemapBundle } from '../../src/vector/vectorStyleBuilder.ts';

/** Viewport coordinate pair in CSS pixels. */
export interface ViewportPoint {
    x: number;
    y: number;
}

/** Viewport rectangle geometry in CSS pixels. */
export interface ViewportRect {
    left: number;
    top: number;
    right: number;
    bottom: number;
    width: number;
    height: number;
}

/** Exact viewport coordinates of Secunda scene landmarks for CDP mouse choreography. */
export interface HoverSimSceneCoords {
    chrisHaniPin: ViewportPoint;
    synfuelsPin: ViewportPoint;
    polyWest: ViewportPoint;
    polyCenter: ViewportPoint;
    polyEast: ViewportPoint;
    pipelineMid: ViewportPoint;
    emptySouth: ViewportPoint;
    emptyFarEast: ViewportPoint;
    emptyFarWest: ViewportPoint;
    isWebGL2: boolean;
    hatchBatchCount: number;
}

/** Live popup telemetry snapshot returned by `window.__mvHoverSim.getState()`. */
export interface HoverSimState {
    visible: boolean;
    pinned: boolean;
    isPointerOverPopup: boolean;
    currentTitle: string;
    currentTargetKey: string | null;
    currentPriority: 'point' | 'area' | null;
    copyClicks: number;
    pinToggles: number;
    menuClicks: number;
    closeClicks: number;
    popupOpenCount: number;
    pointOpenCount: number;
    polygonOpenCount: number;
    polygonHoverHits: number;
    hijackCount: number;
    lastOpenedAtMs: number;
    lastClosedAtMs: number;
    popupRect: ViewportRect | null;
    buttons: {
        copy: ViewportPoint | null;
        pin: ViewportPoint | null;
        menu: ViewportPoint | null;
        close: ViewportPoint | null;
    };
}

/** Browser global API exposed on `window.__mvHoverSim` for CDP evaluation. */
export interface MvHoverSimApi {
    setup(baseUrl: string): Promise<HoverSimSceneCoords>;
    getState(): HoverSimState;
    resetCounters(): HoverSimState;
    getErrors(): string[];
    teardown(): void;
}

declare global {
    interface Window {
        __mvHoverSim?: MvHoverSimApi;
    }
}

const HOVER_POPUP_CLOSE_DELAY_MS = 380;
const AREA_STEAL_DWELL_MS = 280;
const AREA_SWITCH_DWELL_MS = 200;
const AREA_OPEN_INTENT_MS = 110;

const CHRIS_HANI_COORD: [number, number] = [-26.522, 29.15];
const SYNFUELS_PIN_COORD: [number, number] = [-26.526, 29.172];
const POLY_WEST_COORD: [number, number] = [-26.52, 29.108];
const POLY_CENTER_COORD: [number, number] = [-26.524, 29.138];
const POLY_EAST_COORD: [number, number] = [-26.516, 29.176];
const PIPELINE_MID_COORD: [number, number] = [-26.517, 29.152];
const EMPTY_SOUTH_COORD: [number, number] = [-26.556, 29.15];
const EMPTY_FAR_EAST_COORD: [number, number] = [-26.52, 29.218];
const EMPTY_FAR_WEST_COORD: [number, number] = [-26.52, 29.075];

const runtimeErrors: string[] = [];

function isMouseEventLike(ev: unknown): ev is MouseEvent {
    return Boolean(
        ev &&
        typeof ev === 'object' &&
        typeof (ev as MouseEvent).clientX === 'number' &&
        typeof (ev as MouseEvent).clientY === 'number',
    );
}

function waitForStyleLoad(
    engine: MapEngine,
    timeoutMs = 8000,
): Promise<boolean> {
    const raw = engine.getRawMap();
    if (!raw) return Promise.resolve(false);
    if (typeof raw.isStyleLoaded === 'function' && raw.isStyleLoaded()) {
        return Promise.resolve(true);
    }
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                raw.off('style.load', onLoad);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onLoad = (): void => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('style.load', onLoad);
    });
}

function makeRectRing(
    minLng: number,
    minLat: number,
    maxLng: number,
    maxLat: number,
): number[][] {
    return [
        [minLng, minLat],
        [maxLng, minLat],
        [maxLng, maxLat],
        [minLng, maxLat],
        [minLng, minLat],
    ];
}

function buildDenseSecundaLayers(): GeoJsonGpuInput[] {
    const polygonsFeatureCollection: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                properties: {
                    name: 'eMbalenhle Ash Corridor C (Diagonal-NW)',
                    'layer-group': 'plumes',
                    stroke: '#2563eb',
                    'stroke-width': 1.8,
                    fill: '#2563eb',
                    'fill-opacity': 0.14,
                    'fill-pattern': 'diagonal-nw',
                    'fill-pattern-color': '#2563eb',
                    'fill-pattern-opacity': 0.65,
                    'fill-pattern-spacing': 10,
                },
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        makeRectRing(29.092, -26.538, 29.132, -26.502),
                    ],
                },
            },
            {
                type: 'Feature',
                properties: {
                    name: 'Secunda Plume Zone A (Crosshatch)',
                    'layer-group': 'plumes',
                    stroke: '#dc2626',
                    'stroke-width': 1.8,
                    fill: '#dc2626',
                    'fill-opacity': 0.14,
                    'fill-pattern': 'crosshatch',
                    'fill-pattern-color': '#dc2626',
                    'fill-pattern-opacity': 0.65,
                    'fill-pattern-spacing': 9,
                },
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        makeRectRing(29.118, -26.539, 29.168, -26.501),
                    ],
                },
            },
            {
                type: 'Feature',
                properties: {
                    name: 'Secunda Buffer Zone B (Diagonal-NE)',
                    'layer-group': 'plumes',
                    stroke: '#d97706',
                    'stroke-width': 1.8,
                    fill: '#d97706',
                    'fill-opacity': 0.14,
                    'fill-pattern': 'diagonal-ne',
                    'fill-pattern-color': '#d97706',
                    'fill-pattern-opacity': 0.65,
                    'fill-pattern-spacing': 10,
                },
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        makeRectRing(29.142, -26.535, 29.194, -26.498),
                    ],
                },
            },
        ],
    };

    const pipelineFeatureCollection: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                properties: {
                    name: 'Secunda Oxygen Pipeline (Red)',
                    'layer-group': 'pipelines',
                    stroke: '#dc2626',
                    'stroke-width': 5,
                    'stroke-style': 'solid',
                },
                geometry: {
                    type: 'LineString',
                    coordinates: [
                        [29.105, -26.517],
                        [29.152, -26.517],
                        [29.192, -26.516],
                    ],
                },
            },
        ],
    };

    const pointsFeatureCollection: GeoJSON.FeatureCollection = {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                properties: {
                    name: 'Chris Hani Cemetery Ext 19',
                    'layer-group': 'vantages',
                    'marker-shape': 'circle',
                    'marker-color': '#2563eb',
                    'marker-size': 'large',
                },
                geometry: {
                    type: 'Point',
                    coordinates: [CHRIS_HANI_COORD[1], CHRIS_HANI_COORD[0]],
                },
            },
            {
                type: 'Feature',
                properties: {
                    name: 'Synfuels Gate North',
                    'layer-group': 'vantages',
                    'marker-shape': 'diamond',
                    'marker-color': '#16a34a',
                    'marker-size': 'large',
                },
                geometry: {
                    type: 'Point',
                    coordinates: [SYNFUELS_PIN_COORD[1], SYNFUELS_PIN_COORD[0]],
                },
            },
        ],
    };

    return [
        {
            layerId: 'secunda-hatched-zones',
            filePath: 'Secunda/plumes_hatched.geojson',
            visible: true,
            zOrder: 1,
            geojson: polygonsFeatureCollection,
        },
        {
            layerId: 'secunda-pipelines',
            filePath: 'Secunda/oxygen_pipeline.geojson',
            visible: true,
            zOrder: 2,
            geojson: pipelineFeatureCollection,
        },
        {
            layerId: 'secunda-points',
            filePath: 'Secunda/vantages_points.geojson',
            visible: true,
            zOrder: 3,
            geojson: pointsFeatureCollection,
        },
    ];
}

function waitForIdle(engine: MapEngine, timeoutMs = 8000): Promise<boolean> {
    return new Promise((resolve) => {
        const raw = engine.getRawMap();
        if (!raw) {
            resolve(false);
            return;
        }
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            try {
                raw.off('idle', onIdle);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onIdle = (): void => finish(true);
        const timer = setTimeout(() => finish(false), timeoutMs);
        raw.on('idle', onIdle);
        if (typeof raw.triggerRepaint === 'function') {
            raw.triggerRepaint();
        }
    });
}

function waitForFrames(count = 2): Promise<void> {
    return new Promise((resolve) => {
        let left = count;
        const tick = (): void => {
            if (--left <= 0) resolve();
            else requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
    });
}

function rectToCenter(el: HTMLElement | null): ViewportPoint | null {
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
    };
}

class HoverSimHarness {
    private viewDiv: HTMLDivElement | null = null;
    private mapDiv: HTMLDivElement | null = null;
    private popupDiv: HTMLDivElement | null = null;
    private titleEl: HTMLDivElement | null = null;
    private copyBtn: HTMLButtonElement | null = null;
    private pinBtn: HTMLButtonElement | null = null;
    private menuBtn: HTMLButtonElement | null = null;
    private closeBtn: HTMLButtonElement | null = null;

    private engine: MapEngine | null = null;
    private geojsonGpu: GeoJsonGpuLayer | null = null;
    private interaction: InteractionController | null = null;
    private popper: PopperInstance | null = null;

    private readonly corridorTracker = new SafeCorridorTracker();
    private popupPinned = false;
    private isPointerOverPopup = false;
    private currentTitle = '';
    private popupHoverPriority: 'point' | 'area' | null = null;
    private popupHoverTargetKey: string | null = null;
    private lastHoverTarget: HitTarget = {
        kind: 'none',
        coord: geoLatLng(0, 0),
    };
    private lastHoverMeta: InteractionEventMeta | undefined = undefined;

    private hoverCloseTimer: number | null = null;
    private corridorStallTimer: number | null = null;
    private areaHoverIntentTimer: number | null = null;
    private pendingAreaIntentKey: string | null = null;
    private pendingAreaIntentCoord: GeoLatLng | null = null;
    private pendingAreaIntentAnchor: CorridorPoint | null = null;

    private copyClicks = 0;
    private pinToggles = 0;
    private menuClicks = 0;
    private closeClicks = 0;
    private popupOpenCount = 0;
    private pointOpenCount = 0;
    private polygonOpenCount = 0;
    private polygonHoverHits = 0;
    private hijackCount = 0;
    private lastOpenedAtMs = 0;
    private lastClosedAtMs = 0;

    private pointerMoveHandler: ((ev: PointerEvent) => void) | null = null;

    public async setup(baseUrl: string): Promise<HoverSimSceneCoords> {
        this.teardown();

        const viewDiv = document.createElement('div');
        viewDiv.id = 'mv-hover-sim-view';
        viewDiv.style.cssText =
            'position:fixed;left:0;top:0;width:1280px;height:800px;overflow:hidden;';
        document.body.appendChild(viewDiv);
        this.viewDiv = viewDiv;

        const mapDiv = document.createElement('div');
        mapDiv.id = 'mv-hover-sim-map';
        mapDiv.style.cssText =
            'position:absolute;inset:0;width:1280px;height:800px;';
        viewDiv.appendChild(mapDiv);
        this.mapDiv = mapDiv;

        const osmBundle = buildPersistentBasemapBundle(
            {
                name: 'Secunda Offline OSM',
                urlLight: `${baseUrl}/tile/osm/{z}/{x}/{y}.png`,
                maxZoom: 19,
                currentMode: 'light',
                type: 'raster',
            },
            false,
        );

        const engine = new MapEngine({
            container: mapDiv,
            id: 'mv-hover-sim-engine',
            center: [-26.52, 29.15],
            zoom: 13,
            initialBasemap: osmBundle,
            skipAnimations: true,
            onError: (err) => {
                runtimeErrors.push(`MapEngine error: ${err.message}`);
            },
        });
        this.engine = engine;
        await waitForStyleLoad(engine, 8000);

        const geojsonGpu = new GeoJsonGpuLayer(engine);
        this.geojsonGpu = geojsonGpu;
        geojsonGpu.syncLayers(buildDenseSecundaLayers());

        this.initPopupHost(viewDiv);

        this.interaction = new InteractionController(engine, {
            onHoverChange: (next, prev, meta) => {
                this.handleHoverChange(next, prev, meta);
            },
            onClick: (target) => {
                if (target.kind === 'geojson-feature') {
                    const priority = this.classifyHoverPriority(target);
                    this.openFeaturePopup(
                        target.featureKey,
                        target.coord,
                        true,
                        priority ?? 'point',
                        null,
                    );
                } else if (target.kind === 'none') {
                    this.closePopup(true);
                }
            },
            onCanvasLeave: () => {
                this.handleCanvasLeave();
            },
        });

        await waitForIdle(engine);
        await waitForFrames(3);

        const rawMap = engine.getRawMap();
        const canvas = rawMap?.getCanvas();
        const gl = canvas?.getContext('webgl2') ?? null;
        const isWebGL2 =
            typeof WebGL2RenderingContext !== 'undefined' &&
            gl instanceof WebGL2RenderingContext;

        return {
            chrisHaniPin: this.projectToViewport(CHRIS_HANI_COORD),
            synfuelsPin: this.projectToViewport(SYNFUELS_PIN_COORD),
            polyWest: this.projectToViewport(POLY_WEST_COORD),
            polyCenter: this.projectToViewport(POLY_CENTER_COORD),
            polyEast: this.projectToViewport(POLY_EAST_COORD),
            pipelineMid: this.projectToViewport(PIPELINE_MID_COORD),
            emptySouth: this.projectToViewport(EMPTY_SOUTH_COORD),
            emptyFarEast: this.projectToViewport(EMPTY_FAR_EAST_COORD),
            emptyFarWest: this.projectToViewport(EMPTY_FAR_WEST_COORD),
            isWebGL2,
            hatchBatchCount: geojsonGpu
                .getProceduralHatchLayer()
                .getBatchCount(),
        };
    }

    public resetCounters(): HoverSimState {
        this.closePopup(true);
        this.isPointerOverPopup = false;
        this.copyClicks = 0;
        this.pinToggles = 0;
        this.menuClicks = 0;
        this.closeClicks = 0;
        this.popupOpenCount = 0;
        this.pointOpenCount = 0;
        this.polygonOpenCount = 0;
        this.polygonHoverHits = 0;
        this.hijackCount = 0;
        this.lastOpenedAtMs = 0;
        this.lastClosedAtMs = 0;
        return this.getState();
    }

    public getState(): HoverSimState {
        const visible = this.isPopupVisible();
        const rawRect =
            visible && this.popupDiv
                ? this.popupDiv.getBoundingClientRect()
                : null;
        const popupRect: ViewportRect | null =
            rawRect && (rawRect.width > 0 || rawRect.height > 0)
                ? {
                      left: rawRect.left,
                      top: rawRect.top,
                      right: rawRect.right,
                      bottom: rawRect.bottom,
                      width: rawRect.width,
                      height: rawRect.height,
                  }
                : null;

        return {
            visible,
            pinned: this.popupPinned,
            isPointerOverPopup: this.isPointerOverPopup,
            currentTitle: this.currentTitle,
            currentTargetKey: this.popupHoverTargetKey,
            currentPriority: this.popupHoverPriority,
            copyClicks: this.copyClicks,
            pinToggles: this.pinToggles,
            menuClicks: this.menuClicks,
            closeClicks: this.closeClicks,
            popupOpenCount: this.popupOpenCount,
            pointOpenCount: this.pointOpenCount,
            polygonOpenCount: this.polygonOpenCount,
            polygonHoverHits: this.polygonHoverHits,
            hijackCount: this.hijackCount,
            lastOpenedAtMs: this.lastOpenedAtMs,
            lastClosedAtMs: this.lastClosedAtMs,
            popupRect,
            buttons: {
                copy: visible ? rectToCenter(this.copyBtn) : null,
                pin: visible ? rectToCenter(this.pinBtn) : null,
                menu: visible ? rectToCenter(this.menuBtn) : null,
                close: visible ? rectToCenter(this.closeBtn) : null,
            },
        };
    }

    public teardown(): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();
        if (this.viewDiv && this.pointerMoveHandler) {
            this.viewDiv.removeEventListener(
                'pointermove',
                this.pointerMoveHandler,
            );
        }
        this.pointerMoveHandler = null;
        this.popper?.destroy();
        this.popper = null;
        this.interaction?.dispose();
        this.interaction = null;
        this.geojsonGpu?.dispose();
        this.geojsonGpu = null;
        this.engine?.destroy();
        this.engine = null;
        this.viewDiv?.remove();
        this.viewDiv = null;
        this.mapDiv = null;
        this.popupDiv = null;
    }

    private projectToViewport(latLng: [number, number]): ViewportPoint {
        if (!this.engine || !this.mapDiv) {
            return { x: 0, y: 0 };
        }
        const projected = this.engine.project(geoLatLng(latLng[0], latLng[1]));
        const mapRect = this.mapDiv.getBoundingClientRect();
        return {
            x: Math.round(mapRect.left + projected.x),
            y: Math.round(mapRect.top + projected.y),
        };
    }

    private initPopupHost(viewDiv: HTMLDivElement): void {
        const popupDiv = document.createElement('div');
        popupDiv.className = 'mv-marker-popup-container popover hover-popup';
        popupDiv.style.cssText =
            'position:absolute;width:320px;min-height:92px;background:#ffffff;color:#111827;' +
            'border:1px solid #cbd5e1;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,0.2);' +
            'padding:10px 12px;box-sizing:border-box;z-index:1000;';

        const topRow = document.createElement('div');
        topRow.style.cssText =
            'display:flex;align-items:flex-start;justify-content:space-between;gap:8px;';

        const titleEl = document.createElement('div');
        titleEl.style.cssText =
            'font-weight:600;font-size:14px;line-height:1.3;flex:1;';
        topRow.appendChild(titleEl);
        this.titleEl = titleEl;

        const controls = document.createElement('div');
        controls.style.cssText = 'display:flex;align-items:center;gap:4px;';

        const makeBtn = (
            action: string,
            label: string,
            onClick: () => void,
        ): HTMLButtonElement => {
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.dataset.action = action;
            btn.textContent = label;
            btn.style.cssText =
                'width:28px;height:28px;border:1px solid #cbd5e1;border-radius:4px;' +
                'background:#f8fafc;color:#111827;cursor:pointer;font-size:12px;padding:0;';
            btn.addEventListener('click', (ev) => {
                ev.stopPropagation();
                onClick();
            });
            return btn;
        };

        this.copyBtn = makeBtn('copy', 'C', () => {
            this.copyClicks++;
        });
        this.pinBtn = makeBtn('pin', 'P', () => {
            this.pinToggles++;
            this.setPopupPinned(!this.popupPinned);
        });
        this.menuBtn = makeBtn('menu', '⋮', () => {
            this.menuClicks++;
            this.setPopupPinned(true);
        });
        this.closeBtn = makeBtn('close', '×', () => {
            this.closeClicks++;
            this.closePopup(true);
        });

        controls.appendChild(this.copyBtn);
        controls.appendChild(this.pinBtn);
        controls.appendChild(this.menuBtn);
        controls.appendChild(this.closeBtn);
        topRow.appendChild(controls);

        const bodyEl = document.createElement('div');
        bodyEl.textContent =
            'Secunda multi-layer hover card — safe corridor + on-card immunity test.';
        bodyEl.style.cssText =
            'margin-top:8px;font-size:12px;color:#475569;line-height:1.4;';

        popupDiv.appendChild(topRow);
        popupDiv.appendChild(bodyEl);
        viewDiv.appendChild(popupDiv);
        this.popupDiv = popupDiv;

        popupDiv.addEventListener('mouseenter', () => {
            this.isPointerOverPopup = true;
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.corridorTracker.reset();
        });
        popupDiv.addEventListener('mouseleave', () => {
            this.isPointerOverPopup = false;
            this.corridorTracker.reset();
            if (!this.popupPinned) {
                this.scheduleHoverPopupClose();
            }
        });

        this.pointerMoveHandler = (ev: PointerEvent): void => {
            this.handlePointerMove(ev);
        };
        viewDiv.addEventListener('pointermove', this.pointerMoveHandler, {
            passive: true,
        });

        const dummyAnchor = document.createElement('div');
        dummyAnchor.className = 'mv-hidden';
        viewDiv.appendChild(dummyAnchor);

        this.popper = createPopper(dummyAnchor, popupDiv, {
            placement: 'top',
            modifiers: [
                {
                    name: 'flip',
                    options: {
                        fallbackPlacements: ['bottom', 'right', 'left'],
                    },
                },
                {
                    name: 'preventOverflow',
                    options: { boundary: viewDiv, padding: 8 },
                },
                {
                    name: 'offset',
                    options: { offset: [0, 6] },
                },
            ],
        });
    }

    private isPopupVisible(): boolean {
        return Boolean(this.popupDiv?.classList.contains('visible'));
    }

    private setPopupPinned(pinned: boolean): void {
        this.popupPinned = pinned;
        this.popupDiv?.classList.toggle('mv-popup-pinned', pinned);
        if (this.pinBtn) {
            this.pinBtn.setAttribute('aria-pressed', String(pinned));
            this.pinBtn.textContent = pinned ? 'U' : 'P';
        }
        if (pinned) {
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.corridorTracker.reset();
        } else if (!this.isPointerOverPopup && this.isPopupVisible()) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private clearHoverCloseTimer(): void {
        if (this.hoverCloseTimer !== null) {
            window.clearTimeout(this.hoverCloseTimer);
            this.hoverCloseTimer = null;
        }
    }

    private clearCorridorStallTimer(): void {
        if (this.corridorStallTimer !== null) {
            window.clearTimeout(this.corridorStallTimer);
            this.corridorStallTimer = null;
        }
    }

    private clearAreaHoverIntentTimer(): void {
        if (this.areaHoverIntentTimer !== null) {
            window.clearTimeout(this.areaHoverIntentTimer);
            this.areaHoverIntentTimer = null;
        }
        this.pendingAreaIntentKey = null;
        this.pendingAreaIntentCoord = null;
        this.pendingAreaIntentAnchor = null;
    }

    private scheduleHoverPopupClose(forceReset = true): void {
        if (!forceReset && this.hoverCloseTimer !== null) return;
        this.clearHoverCloseTimer();
        this.hoverCloseTimer = window.setTimeout(() => {
            this.hoverCloseTimer = null;
            if (!this.popupPinned && !this.isPointerOverPopup) {
                this.closePopup(false);
            }
        }, HOVER_POPUP_CLOSE_DELAY_MS);
    }

    private scheduleCorridorStallFallback(): void {
        this.clearCorridorStallTimer();
        this.corridorStallTimer = window.setTimeout(() => {
            this.corridorStallTimer = null;
            this.corridorTracker.reset();
            if (this.popupPinned || this.isPointerOverPopup) return;
            this.reconcileHoverAfterCorridorUnlock();
        }, CORRIDOR_STALL_TIMEOUT_MS);
    }

    private resolveAreaIntentDelayMs(): number {
        if (!this.isPopupVisible()) return AREA_OPEN_INTENT_MS;
        return this.popupHoverPriority === 'point'
            ? AREA_STEAL_DWELL_MS
            : AREA_SWITCH_DWELL_MS;
    }

    private classifyHoverPriority(target: HitTarget): 'point' | 'area' | null {
        if (target.kind === 'marker' || target.kind === 'special-pin') {
            return 'point';
        }
        if (target.kind === 'geojson-feature') {
            const record = this.geojsonGpu?.getFeatureByKey(target.featureKey);
            const geomType = record?.feature?.geometry?.type;
            if (geomType === 'Point' || geomType === 'MultiPoint') {
                return 'point';
            }
            return 'area';
        }
        return null;
    }

    private getHoverTargetKey(target: HitTarget): string | null {
        if (target.kind === 'geojson-feature') {
            return `geojson:${target.featureKey}`;
        }
        if (target.kind === 'marker') return `marker:${target.markerId}`;
        return null;
    }

    private resolveViewportPoint(
        coord: GeoLatLng,
        meta?: InteractionEventMeta,
    ): CorridorPoint | null {
        if (isMouseEventLike(meta?.originalEvent)) {
            const { clientX, clientY } = meta.originalEvent;
            if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
                return { x: clientX, y: clientY };
            }
        }
        if (this.engine && this.mapDiv) {
            const projected = this.engine.project(coord);
            const mapRect = this.mapDiv.getBoundingClientRect();
            return {
                x: mapRect.left + projected.x,
                y: mapRect.top + projected.y,
            };
        }
        return null;
    }

    private evaluateActiveCorridor(
        pointer: CorridorPoint | null,
    ): { locked: boolean; progressed: boolean } | null {
        if (
            !this.isPopupVisible() ||
            this.popupPinned ||
            this.isPointerOverPopup ||
            !this.corridorTracker.isActive() ||
            !this.popupDiv ||
            !pointer
        ) {
            return null;
        }
        const rect = this.popupDiv.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return null;
        const evalRes = this.corridorTracker.evaluate(
            pointer,
            rect,
            Date.now(),
        );
        return { locked: evalRes.locked, progressed: evalRes.progressed };
    }

    private openFeaturePopup(
        featureKey: string,
        coord: GeoLatLng,
        pinned: boolean,
        priority: 'point' | 'area',
        anchorPoint: CorridorPoint | null,
    ): void {
        if (!this.engine || !this.popupDiv || !this.titleEl) return;
        const record = this.geojsonGpu?.getFeatureByKey(featureKey);
        if (!record) return;

        const wasPointPopupVisible =
            this.isPopupVisible() &&
            !this.popupPinned &&
            this.popupHoverPriority === 'point';
        if (wasPointPopupVisible && priority === 'area') {
            this.hijackCount++;
        }

        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();

        const props = (record.feature.properties ?? {}) as Record<
            string,
            unknown
        >;
        const title = typeof props.name === 'string' ? props.name : featureKey;
        this.currentTitle = title;
        this.titleEl.textContent = title;
        this.popupPinned = pinned;
        this.popupHoverPriority = pinned ? null : priority;
        this.popupHoverTargetKey = pinned ? null : `geojson:${featureKey}`;
        this.popupDiv.classList.add('visible');
        this.popupDiv.classList.toggle('mv-popup-pinned', pinned);
        if (this.pinBtn) {
            this.pinBtn.setAttribute('aria-pressed', String(pinned));
            this.pinBtn.textContent = pinned ? 'U' : 'P';
        }

        this.popupOpenCount++;
        if (priority === 'point') this.pointOpenCount++;
        else this.polygonOpenCount++;
        this.lastOpenedAtMs = performance.now();

        if (this.popper) {
            const virtualAnchor: VirtualElement = createMapVirtualAnchor(
                this.engine,
                coord,
            );
            this.popper.state.elements.reference = virtualAnchor;
            this.popper.forceUpdate();
        }

        if (!pinned) {
            const anchor = anchorPoint ?? this.resolveViewportPoint(coord);
            if (anchor) {
                const rect = this.popupDiv.getBoundingClientRect();
                const validRect =
                    rect.width > 0 || rect.height > 0 ? rect : null;
                this.corridorTracker.start(anchor, validRect, Date.now());
            }
        }
    }

    private closePopup(hardClose: boolean): void {
        const wasVisible = this.isPopupVisible();
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();
        this.popupHoverPriority = null;
        this.popupHoverTargetKey = null;
        this.popupPinned = false;
        this.popupDiv?.classList.remove('visible');
        this.popupDiv?.classList.remove('mv-popup-pinned');
        if (this.pinBtn) {
            this.pinBtn.setAttribute('aria-pressed', 'false');
            this.pinBtn.textContent = 'P';
        }
        if (hardClose) {
            this.currentTitle = '';
        }
        if (wasVisible) {
            this.lastClosedAtMs = performance.now();
        }
    }

    private scheduleAreaHoverIntent(
        featureKey: string,
        coord: GeoLatLng,
        anchorPoint: CorridorPoint | null,
        delayMs: number,
    ): void {
        if (
            this.pendingAreaIntentKey === featureKey &&
            this.areaHoverIntentTimer !== null
        ) {
            this.pendingAreaIntentCoord = coord.clone();
            if (anchorPoint) this.pendingAreaIntentAnchor = anchorPoint;
            return;
        }
        this.clearAreaHoverIntentTimer();
        this.pendingAreaIntentKey = featureKey;
        this.pendingAreaIntentCoord = coord.clone();
        this.pendingAreaIntentAnchor = anchorPoint;

        this.areaHoverIntentTimer = window.setTimeout(() => {
            const settledCoord = this.pendingAreaIntentCoord ?? coord;
            const settledAnchor = this.pendingAreaIntentAnchor ?? anchorPoint;
            this.areaHoverIntentTimer = null;
            this.pendingAreaIntentKey = null;
            this.pendingAreaIntentCoord = null;
            this.pendingAreaIntentAnchor = null;

            if (this.popupPinned || this.isPointerOverPopup) return;
            if (
                this.lastHoverTarget.kind !== 'geojson-feature' ||
                this.lastHoverTarget.featureKey !== featureKey
            ) {
                return;
            }
            this.openFeaturePopup(
                featureKey,
                settledCoord,
                false,
                'area',
                settledAnchor,
            );
        }, delayMs);
    }

    private reconcileHoverAfterCorridorUnlock(
        pointer?: CorridorPoint | null,
    ): void {
        const currentTarget = this.lastHoverTarget;
        const currentKey = this.getHoverTargetKey(currentTarget);
        if (currentKey !== null && currentKey === this.popupHoverTargetKey) {
            return;
        }
        const priority = this.classifyHoverPriority(currentTarget);
        if (priority === 'point' && currentTarget.kind === 'geojson-feature') {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            const anchor =
                pointer ??
                this.resolveViewportPoint(
                    currentTarget.coord,
                    this.lastHoverMeta,
                );
            this.openFeaturePopup(
                currentTarget.featureKey,
                currentTarget.coord,
                false,
                'point',
                anchor,
            );
            return;
        }
        if (priority === 'area' && currentTarget.kind === 'geojson-feature') {
            const delayMs = this.resolveAreaIntentDelayMs();
            const anchor =
                pointer ??
                this.resolveViewportPoint(
                    currentTarget.coord,
                    this.lastHoverMeta,
                );
            this.scheduleAreaHoverIntent(
                currentTarget.featureKey,
                currentTarget.coord,
                anchor,
                delayMs,
            );
            if (this.isPopupVisible()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }
        if (this.isPopupVisible()) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private handlePointerMove(ev: PointerEvent): void {
        const pointer: CorridorPoint = { x: ev.clientX, y: ev.clientY };

        if (
            this.pendingAreaIntentKey !== null &&
            this.lastHoverTarget.kind === 'geojson-feature' &&
            this.lastHoverTarget.featureKey === this.pendingAreaIntentKey
        ) {
            this.pendingAreaIntentAnchor = pointer;
            if (this.engine && this.mapDiv) {
                const mapRect = this.mapDiv.getBoundingClientRect();
                this.pendingAreaIntentCoord = this.engine.unproject({
                    x: ev.clientX - mapRect.left,
                    y: ev.clientY - mapRect.top,
                });
            }
        }

        if (
            this.popupPinned ||
            this.isPointerOverPopup ||
            !this.isPopupVisible() ||
            !this.corridorTracker.isActive()
        ) {
            return;
        }

        const evalRes = this.evaluateActiveCorridor(pointer);
        if (!evalRes) return;
        if (evalRes.locked) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            if (evalRes.progressed || this.corridorStallTimer === null) {
                this.scheduleCorridorStallFallback();
            }
            return;
        }

        this.corridorTracker.reset();
        this.clearCorridorStallTimer();
        this.reconcileHoverAfterCorridorUnlock(pointer);
    }

    private handleHoverChange(
        next: HitTarget,
        _prev: HitTarget,
        meta?: InteractionEventMeta,
    ): void {
        this.lastHoverTarget = next;
        this.lastHoverMeta = meta;

        if (next.kind === 'geojson-feature') {
            this.geojsonGpu?.setHoveredFeature(next.featureKey);
        } else {
            this.geojsonGpu?.setHoveredFeature(null);
        }

        if (this.popupPinned || this.isPointerOverPopup) {
            return;
        }

        const nextKey = this.getHoverTargetKey(next);
        const pointer = meta
            ? this.resolveViewportPoint(meta.coord, meta)
            : null;

        if (
            this.isPopupVisible() &&
            nextKey !== null &&
            nextKey === this.popupHoverTargetKey
        ) {
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            if (pointer && this.popupDiv) {
                const rect = this.popupDiv.getBoundingClientRect();
                const validRect =
                    rect.width > 0 || rect.height > 0 ? rect : null;
                this.corridorTracker.start(pointer, validRect, Date.now());
            }
            return;
        }

        const corridorEval = this.evaluateActiveCorridor(pointer);
        if (corridorEval?.locked) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            if (corridorEval.progressed || this.corridorStallTimer === null) {
                this.scheduleCorridorStallFallback();
            }
            return;
        }
        if (corridorEval && !corridorEval.locked) {
            this.corridorTracker.reset();
            this.clearCorridorStallTimer();
        }

        const priority = this.classifyHoverPriority(next);
        if (priority === 'point' && next.kind === 'geojson-feature') {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.clearCorridorStallTimer();
            this.openFeaturePopup(
                next.featureKey,
                next.coord,
                false,
                'point',
                pointer,
            );
            return;
        }

        if (priority === 'area' && next.kind === 'geojson-feature') {
            this.polygonHoverHits++;
            const delayMs = this.resolveAreaIntentDelayMs();
            this.scheduleAreaHoverIntent(
                next.featureKey,
                next.coord,
                pointer,
                delayMs,
            );
            if (this.isPopupVisible()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        this.clearAreaHoverIntentTimer();
        if (this.isPopupVisible()) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private handleCanvasLeave(): void {
        this.geojsonGpu?.setHoveredFeature(null);
        this.clearAreaHoverIntentTimer();
        if (
            !this.popupPinned &&
            !this.isPointerOverPopup &&
            this.isPopupVisible()
        ) {
            this.scheduleHoverPopupClose(false);
        }
    }
}

const harness = new HoverSimHarness();

window.__mvHoverSim = {
    setup: (baseUrl: string) => harness.setup(baseUrl),
    getState: () => harness.getState(),
    resetCounters: () => harness.resetCounters(),
    getErrors: () => [...runtimeErrors],
    teardown: () => harness.teardown(),
};
