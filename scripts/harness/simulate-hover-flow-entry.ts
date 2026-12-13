/**
 * @module harness/simulate-hover-flow-entry
 *
 * Browser-side Pure-WebGL2 Secunda dense-layer hover-popup simulation harness
 * executed inside real Headless Chrome via `scripts/simulate-hover-flow-browser.ts`.
 *
 * @remarks
 * Mounts the real {@link MapEngine}, {@link GeoJsonGpuLayer},
 * {@link InteractionController}, {@link HoverPopupController}, and Popper.js v2
 * (`offset: [0, 6]`) over a dense reproduction of Anton's Secunda multi-layer
 * map (overlapping WebGL2 hatched polygons, a red pipeline directly beneath the
 * traverse corridor, a primary GeoJSON Point pin `"Chris Hani Cemetery Ext 19"`,
 * a nearby second pin, and open empty map space), exercising the exact same
 * hover-popup state machine used in `src/mapContainer.ts` with zero duplicated
 * choreography logic.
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
import type {
    CorridorPoint,
    CorridorRect,
} from '../../src/engine/hoverCorridor.ts';
import {
    HoverPopupController,
    type HoverPopupPriority,
    type HoverPopupTargetInfo,
} from '../../src/engine/hoverPopupController.ts';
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
    corridorActive: boolean;
    corridorArmed: boolean;
    currentTitle: string;
    currentTargetKey: string | null;
    currentPriority: HoverPopupPriority | null;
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
    const ownerWin =
        engine.getContainerElement()?.ownerDocument?.defaultView ?? window;
    return new Promise((resolve) => {
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            ownerWin.clearTimeout(timer);
            try {
                raw.off('style.load', onLoad);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onLoad = (): void => finish(true);
        const timer = ownerWin.setTimeout(() => finish(false), timeoutMs);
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
        const ownerWin =
            engine.getContainerElement()?.ownerDocument?.defaultView ?? window;
        let done = false;
        const finish = (ok: boolean): void => {
            if (done) return;
            done = true;
            ownerWin.clearTimeout(timer);
            try {
                raw.off('idle', onIdle);
            } catch {
                // ignore
            }
            resolve(ok);
        };
        const onIdle = (): void => finish(true);
        const timer = ownerWin.setTimeout(() => finish(false), timeoutMs);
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
    private hoverController: HoverPopupController | null = null;

    private currentTitle = '';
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

        this.hoverController = new HoverPopupController({
            isPopupVisible: () => this.isPopupVisible(),
            getPopupRect: () => this.getVisiblePopupRect(),
            isHoverAllowed: () => true,
            isAutoCloseEnabled: () => true,
            now: () => Date.now(),
            scheduleTimer: (callback, delayMs) => {
                const ownerWin = viewDiv.ownerDocument?.defaultView ?? window;
                const id = ownerWin.setTimeout(callback, delayMs);
                return {
                    cancel: () => ownerWin.clearTimeout(id),
                };
            },
            describeTarget: (target) => this.describeTarget(target),
            resolveViewportPoint: (coord, meta) =>
                this.resolveViewportPoint(coord, meta),
            unprojectPointer: (pointer) => {
                if (!this.engine || !this.mapDiv) return null;
                const mapRect = this.mapDiv.getBoundingClientRect();
                return this.engine.unproject({
                    x: pointer.x - mapRect.left,
                    y: pointer.y - mapRect.top,
                });
            },
            openHoverTarget: (target, coord, _meta, opts) => {
                if (target.kind === 'geojson-feature') {
                    this.openFeaturePopup(
                        target.featureKey,
                        coord,
                        false,
                        opts.priority,
                        opts.anchorPoint,
                    );
                }
            },
            closePopup: (hardClose) => {
                this.closePopup(hardClose);
            },
            onPinnedChange: (pinned) => {
                this.syncPinnedUi(pinned);
            },
        });

        this.initPopupHost(viewDiv);

        engine.on('movestart', () => {
            this.hoverController?.onCameraMoveStart();
        });
        engine.on('zoomstart', () => {
            this.hoverController?.onCameraMoveStart();
        });

        this.interaction = new InteractionController(engine, {
            onHoverChange: (next, prev, meta) => {
                if (next.kind === 'geojson-feature') {
                    this.geojsonGpu?.setHoveredFeature(next.featureKey);
                    const info = this.describeTarget(next);
                    if (info?.priority === 'area') {
                        this.polygonHoverHits++;
                    }
                } else {
                    this.geojsonGpu?.setHoveredFeature(null);
                }
                this.hoverController?.handleHoverChange(next, prev, meta);
            },
            onClick: (target) => {
                if (target.kind === 'geojson-feature') {
                    const info = this.describeTarget(target);
                    this.openFeaturePopup(
                        target.featureKey,
                        target.coord,
                        true,
                        info?.priority ?? 'point',
                        null,
                    );
                } else if (target.kind === 'none') {
                    this.closePopup(true);
                }
            },
            onCanvasLeave: (leavePoint) => {
                this.geojsonGpu?.setHoveredFeature(null);
                this.hoverController?.handleCanvasLeave(leavePoint);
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
            pinned: this.hoverController?.isPinned() ?? false,
            isPointerOverPopup:
                this.hoverController?.isPointerOverPopup() ?? false,
            corridorActive: this.hoverController?.isCorridorActive() ?? false,
            corridorArmed: this.hoverController?.isCorridorArmed() ?? false,
            currentTitle: this.currentTitle,
            currentTargetKey:
                this.hoverController?.getActiveTargetKey() ?? null,
            currentPriority: this.hoverController?.getActivePriority() ?? null,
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
        this.hoverController?.dispose();
        this.hoverController = null;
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

    private syncPinnedUi(pinned: boolean): void {
        this.popupDiv?.classList.toggle('mv-popup-pinned', pinned);
        if (this.pinBtn) {
            this.pinBtn.setAttribute('aria-pressed', String(pinned));
            this.pinBtn.textContent = pinned ? 'U' : 'P';
        }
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
            this.hoverController?.setPinned(
                !(this.hoverController?.isPinned() ?? false),
            );
        });
        this.menuBtn = makeBtn('menu', '⋮', () => {
            this.menuClicks++;
            this.hoverController?.setPinned(true);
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
            'Secunda multi-layer hover card — shared HoverPopupController simulation.';
        bodyEl.style.cssText =
            'margin-top:8px;font-size:12px;color:#475569;line-height:1.4;';

        popupDiv.appendChild(topRow);
        popupDiv.appendChild(bodyEl);
        viewDiv.appendChild(popupDiv);
        this.popupDiv = popupDiv;

        popupDiv.addEventListener('mouseenter', () => {
            this.hoverController?.handlePopupMouseEnter();
        });
        popupDiv.addEventListener('mouseleave', () => {
            this.hoverController?.handlePopupMouseLeave();
        });
        popupDiv.addEventListener('keydown', (ev: KeyboardEvent) => {
            if (ev.key !== 'Escape' || !this.isPopupVisible()) return;
            ev.preventDefault();
            ev.stopPropagation();
            this.closePopup(true);
            this.mapDiv?.focus({ preventScroll: true });
        });

        this.pointerMoveHandler = (ev: PointerEvent): void => {
            this.hoverController?.handlePointerMove({
                x: ev.clientX,
                y: ev.clientY,
            });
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

    private getVisiblePopupRect(): CorridorRect | null {
        if (!this.isPopupVisible() || !this.popupDiv) return null;
        const rect = this.popupDiv.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) return null;
        return rect;
    }

    private describeTarget(target: HitTarget): HoverPopupTargetInfo | null {
        if (target.kind === 'marker') {
            return {
                key: `marker:${target.markerId}`,
                priority: 'point',
                coord: target.coord,
            };
        }
        if (target.kind === 'geojson-feature') {
            const record = this.geojsonGpu?.getFeatureByKey(target.featureKey);
            const geomType = record?.feature?.geometry?.type;
            const priority: HoverPopupPriority =
                geomType === 'Point' || geomType === 'MultiPoint'
                    ? 'point'
                    : 'area';
            return {
                key: `geojson:${target.featureKey}`,
                priority,
                coord: target.coord,
            };
        }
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

    private openFeaturePopup(
        featureKey: string,
        coord: GeoLatLng,
        pinned: boolean,
        priority: HoverPopupPriority,
        anchorPoint: CorridorPoint | null,
    ): void {
        if (!this.engine || !this.popupDiv || !this.titleEl) return;
        const record = this.geojsonGpu?.getFeatureByKey(featureKey);
        if (!record) return;

        const wasPointPopupVisible =
            this.isPopupVisible() &&
            !(this.hoverController?.isPinned() ?? false) &&
            this.hoverController?.getActivePriority() === 'point';
        if (wasPointPopupVisible && priority === 'area') {
            this.hijackCount++;
        }

        const props = (record.feature.properties ?? {}) as Record<
            string,
            unknown
        >;
        const title = typeof props.name === 'string' ? props.name : featureKey;
        this.currentTitle = title;
        this.titleEl.textContent = title;
        this.popupDiv.classList.add('visible');
        this.syncPinnedUi(pinned);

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

        const resolvedAnchor = !pinned
            ? (anchorPoint ?? this.resolveViewportPoint(coord))
            : null;
        this.hoverController?.notifyPopupOpened({
            pinned,
            priority,
            targetKey: `geojson:${featureKey}`,
            anchorPoint: resolvedAnchor,
            popupRect: this.getVisiblePopupRect(),
        });
    }

    private closePopup(hardClose: boolean): void {
        const wasVisible = this.isPopupVisible();
        this.popupDiv?.classList.remove('visible');
        this.syncPinnedUi(false);
        if (hardClose) {
            this.currentTitle = '';
        }
        if (wasVisible) {
            this.lastClosedAtMs = performance.now();
        }
        this.hoverController?.notifyPopupClosed(hardClose);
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
