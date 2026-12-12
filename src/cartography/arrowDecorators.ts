/**
 * @module arrowDecorators
 *
 * Directional flow arrowheads (`forward`, `backward`, `both`) and arc/cardinal edge labels
 * (`edge-label`) for Leaflet polylines and polygon rings.
 *
 * Provides:
 * - An $O(V + K)$ two-pointer placement calculator with Cohen-Sutherland / Liang-Barsky
 *   viewport clipping and a hard chevron budget (`MAX_VIEWPORT_CHEVRONS = 400`).
 * - {@link CanvasFlowArrowLayer} and {@link FlowArrowManager}: a single shared Retina `<canvas>`
 *   overlay mounted in `mv-lines` with one rAF-coalesced map listener that draws all viewport
 *   flow chevrons directly via Canvas2D with zero DOM marker allocations.
 * - Backward-compatible {@link createFlowArrowDecorator} hardened with viewport culling and caps.
 */

import * as leaflet from 'leaflet';
import {
    CARTOGRAPHY_PANES,
    clampNumber,
    type EdgeLabelPosition,
    escapeSvgText,
    type ResolvedFlowConfig,
} from 'src/cartography/geojsonStyleResolver';
import { sanitizeCssColor } from 'src/markerIcons';

/** Hard upper bound on flow chevrons placed or drawn per viewport/polyline. */
export const MAX_VIEWPORT_CHEVRONS = 400;

/** Minimal viewport pad so the 400-chevron budget is spent on actually visible canvas pixels. */
const DEFAULT_VIEWPORT_PAD = 0.05;

/**
 * Axis-aligned 2D clipping rectangle in projected pixel coordinates.
 */
export interface ViewportRect {
    /** Minimum X coordinate (inclusive). */
    minX: number;
    /** Minimum Y coordinate (inclusive). */
    minY: number;
    /** Maximum X coordinate (inclusive). */
    maxX: number;
    /** Maximum Y coordinate (inclusive). */
    maxY: number;
}

/**
 * Optional culling and budget controls for {@link computePolylineArrowPlacements}.
 */
export interface PolylineArrowPlacementOptions {
    /** Optional 2D pixel viewport rectangle; segments outside this rect are clipped before placement. */
    viewportRect?: ViewportRect;
    /** Maximum number of chevrons to emit (default {@link MAX_VIEWPORT_CHEVRONS}, i.e. `400`). */
    maxChevrons?: number;
}

/**
 * Computed screen/geographic placement for a single directional arrowhead chevron.
 */
export interface ArrowPlacement {
    /** Geographic anchor coordinate along the polyline. */
    latlng: leaflet.LatLng;
    /** Screen-space rotation angle in degrees clockwise from +X (east). */
    angleDeg: number;
}

/**
 * Pure 2D screen-space placement for Canvas2D flow chevron rendering (zero `LatLng` allocations).
 */
export interface ScreenArrowPlacement {
    /** Screen/canvas X coordinate in logical CSS pixels. */
    x: number;
    /** Screen/canvas Y coordinate in logical CSS pixels. */
    y: number;
    /** Screen-space rotation angle in degrees clockwise from +X (east). */
    angleDeg: number;
}

interface ClippedGeoSegment {
    aLat: number;
    aLng: number;
    bLat: number;
    bLng: number;
    len: number;
    angleDeg: number;
}

interface ClippedScreenSegment {
    ax: number;
    ay: number;
    bx: number;
    by: number;
    len: number;
    angleDeg: number;
}

interface GeoBBox {
    minLat: number;
    maxLat: number;
    minLng: number;
    maxLng: number;
}

interface RegisteredFlowEntry {
    id: string;
    lines: leaflet.LatLng[][];
    lineBounds: GeoBBox[];
    config: ResolvedFlowConfig;
}

const OUT_LEFT = 1;
const OUT_RIGHT = 2;
const OUT_TOP = 4;
const OUT_BOTTOM = 8;

/**
 * Compute Cohen-Sutherland region outcode for point `(x, y)` against `rect`.
 * @param x Point X coordinate.
 * @param y Point Y coordinate.
 * @param rect Clipping rectangle.
 * @returns 4-bit outcode bitmask (`0` means inside `rect`).
 */
function computeOutcode(x: number, y: number, rect: ViewportRect): number {
    let code = 0;
    if (x < rect.minX) code |= OUT_LEFT;
    else if (x > rect.maxX) code |= OUT_RIGHT;
    if (y < rect.minY) code |= OUT_TOP;
    else if (y > rect.maxY) code |= OUT_BOTTOM;
    return code;
}

/**
 * Clip segment `(x0, y0) -> (x1, y1)` against `rect` using Cohen-Sutherland fast reject/accept
 * followed by Liang-Barsky parametric clipping.
 * @param x0 Segment start X.
 * @param y0 Segment start Y.
 * @param x1 Segment end X.
 * @param y1 Segment end Y.
 * @param rect Target 2D clipping rectangle.
 * @returns Parametric `[t0, t1]` sub-interval within `[0, 1]`, or `null` if completely outside.
 */
function clipSegmentToRect(
    x0: number,
    y0: number,
    x1: number,
    y1: number,
    rect: ViewportRect,
): [number, number] | null {
    const c0 = computeOutcode(x0, y0, rect);
    const c1 = computeOutcode(x1, y1, rect);
    if ((c0 & c1) !== 0) return null;
    if ((c0 | c1) === 0) return [0, 1];

    const dx = x1 - x0;
    const dy = y1 - y0;
    let t0 = 0;
    let t1 = 1;

    // Liang-Barsky half-plane checks: left, right, top, bottom
    const checks: ReadonlyArray<[number, number]> = [
        [-dx, x0 - rect.minX],
        [dx, rect.maxX - x0],
        [-dy, y0 - rect.minY],
        [dy, rect.maxY - y0],
    ];

    for (let k = 0; k < 4; k++) {
        const [p, q] = checks[k];
        if (p === 0) {
            if (q < 0) return null;
        } else {
            const r = q / p;
            if (p < 0) {
                if (r > t1) return null;
                if (r > t0) t0 = r;
            } else {
                if (r < t0) return null;
                if (r < t1) t1 = r;
            }
        }
    }

    if (t1 <= t0) return null;
    return [t0, t1];
}

/**
 * Compute monotonically increasing sample distances along a polyline of length `totalLen`,
 * dynamically widening spacing when needed so emitted chevrons never exceed `maxChevrons`.
 * @param totalLen Total projected pixel length of active/clipped segments.
 * @param direction Flow direction (`'forward'`, `'backward'`, or `'both'`).
 * @param spacingPx Requested spacing in pixels.
 * @param maxChevrons Hard cap on emitted chevrons.
 * @returns Strictly increasing sample distances in pixels.
 */
function buildSampleDistances(
    totalLen: number,
    direction: ResolvedFlowConfig['direction'],
    spacingPx: number,
    maxChevrons: number,
): number[] {
    if (totalLen < 18 || maxChevrons <= 0) return [];

    const spacing = clampNumber(spacingPx, 24, 300, 80);
    const maxSamples =
        direction === 'both'
            ? Math.max(1, Math.floor(maxChevrons / 2))
            : maxChevrons;

    const sampleDistances: number[] = [];
    if (totalLen < spacing * 1.2) {
        sampleDistances.push(totalLen / 2);
        return sampleDistances;
    }

    const estimatedCount =
        Math.floor((totalLen - spacing * 0.75) / spacing) + 1;
    const effectiveSpacing =
        estimatedCount > maxSamples
            ? Math.max(spacing, totalLen / maxSamples)
            : spacing;

    for (
        let d = effectiveSpacing * 0.5;
        d < totalLen - effectiveSpacing * 0.25 &&
        sampleDistances.length < maxSamples;
        d += effectiveSpacing
    ) {
        sampleDistances.push(d);
    }

    if (sampleDistances.length === 0) {
        sampleDistances.push(totalLen / 2);
    }
    return sampleDistances;
}

/**
 * Pure $O(V + K)$ geometric placement calculator for directional arrowheads along a sequence of
 * projected 2D pixel points paired 1:1 with their geographic coordinates.
 *
 * When `options.viewportRect` is supplied, segments are clipped via Cohen-Sutherland / Liang-Barsky
 * before accumulating distance so offscreen portions never consume chevron budget. Even when
 * `viewportRect` is omitted, total placements are capped at `options.maxChevrons` (default `400`)
 * by dynamically widening effective spacing.
 * @param latlngs Geographic polyline vertices.
 * @param projectedPoints Matching 2D screen/layer points (`projectedPoints.length === latlngs.length`).
 * @param config Resolved flow direction and spacing settings.
 * @param options Optional viewport clipping rectangle and chevron cap.
 * @returns Array of {@link ArrowPlacement} descriptors (length `<= maxChevrons`).
 */
export function computePolylineArrowPlacements(
    latlngs: leaflet.LatLng[],
    projectedPoints: Array<{ x: number; y: number }>,
    config: Pick<ResolvedFlowConfig, 'direction' | 'spacingPx'>,
    options: PolylineArrowPlacementOptions = {},
): ArrowPlacement[] {
    if (latlngs.length < 2 || projectedPoints.length !== latlngs.length) {
        return [];
    }

    const rawCap = options.maxChevrons ?? MAX_VIEWPORT_CHEVRONS;
    const maxChevrons = Math.max(
        0,
        Math.floor(Number.isFinite(rawCap) ? rawCap : MAX_VIEWPORT_CHEVRONS),
    );
    if (maxChevrons === 0) return [];

    const viewportRect = options.viewportRect;
    const segments: ClippedGeoSegment[] = [];
    let totalLen = 0;

    for (let i = 0; i < projectedPoints.length - 1; i++) {
        const p0 = projectedPoints[i];
        const p1 = projectedPoints[i + 1];
        const ll0 = latlngs[i];
        const ll1 = latlngs[i + 1];
        if (
            !p0 ||
            !p1 ||
            !ll0 ||
            !ll1 ||
            !Number.isFinite(p0.x) ||
            !Number.isFinite(p0.y) ||
            !Number.isFinite(p1.x) ||
            !Number.isFinite(p1.y) ||
            !Number.isFinite(ll0.lat) ||
            !Number.isFinite(ll0.lng) ||
            !Number.isFinite(ll1.lat) ||
            !Number.isFinite(ll1.lng)
        ) {
            continue;
        }
        let t0 = 0;
        let t1 = 1;
        if (viewportRect) {
            const clipped = clipSegmentToRect(
                p0.x,
                p0.y,
                p1.x,
                p1.y,
                viewportRect,
            );
            if (!clipped) continue;
            [t0, t1] = clipped;
        }
        const dxFull = p1.x - p0.x;
        const dyFull = p1.y - p0.y;
        const dx = dxFull * (t1 - t0);
        const dy = dyFull * (t1 - t0);
        const len = Math.hypot(dx, dy);
        if (!Number.isFinite(len) || len <= 0) continue;

        const dLat = ll1.lat - ll0.lat;
        const dLng = ll1.lng - ll0.lng;
        const aLat = ll0.lat + dLat * t0;
        const aLng = ll0.lng + dLng * t0;
        const bLat = ll0.lat + dLat * t1;
        const bLng = ll0.lng + dLng * t1;
        if (
            !Number.isFinite(aLat) ||
            !Number.isFinite(aLng) ||
            !Number.isFinite(bLat) ||
            !Number.isFinite(bLng)
        ) {
            continue;
        }
        segments.push({
            aLat,
            aLng,
            bLat,
            bLng,
            len,
            angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
        });
        totalLen += len;
    }

    if (!Number.isFinite(totalLen) || totalLen < 18 || segments.length === 0) {
        return [];
    }

    const sampleDistances = buildSampleDistances(
        totalLen,
        config.direction,
        config.spacingPx,
        maxChevrons,
    );
    if (sampleDistances.length === 0) return [];

    // Single-pass O(V + K) two-pointer walk across segments
    let segIdx = 0;
    let acc = 0;
    const sampleMonotonic = (distPx: number): ArrowPlacement | null => {
        while (
            segIdx < segments.length - 1 &&
            acc + segments[segIdx].len < distPx
        ) {
            acc += segments[segIdx].len;
            segIdx++;
        }
        const seg = segments[segIdx];
        if (!seg || seg.len <= 0) return null;
        const t = Math.min(1, Math.max(0, (distPx - acc) / seg.len));
        return {
            latlng: leaflet.latLng(
                seg.aLat + (seg.bLat - seg.aLat) * t,
                seg.aLng + (seg.bLng - seg.aLng) * t,
            ),
            angleDeg: seg.angleDeg,
        };
    };

    const placements: ArrowPlacement[] = [];
    for (let k = 0; k < sampleDistances.length; k++) {
        const d = sampleDistances[k];
        if (config.direction === 'forward') {
            const base = sampleMonotonic(d);
            if (base && placements.length < maxChevrons) {
                placements.push(base);
            }
        } else if (config.direction === 'backward') {
            const base = sampleMonotonic(d);
            if (base && placements.length < maxChevrons) {
                placements.push({
                    latlng: base.latlng,
                    angleDeg: (base.angleDeg + 180) % 360,
                });
            }
        } else {
            // 'both': sample bwd (d - 7) before fwd (d + 7) so distance stays strictly monotonic
            const bwd = sampleMonotonic(Math.max(2, d - 7));
            const fwd = sampleMonotonic(Math.min(totalLen - 2, d + 7));
            if (fwd && placements.length < maxChevrons) {
                placements.push(fwd);
            }
            if (bwd && placements.length < maxChevrons) {
                placements.push({
                    latlng: bwd.latlng,
                    angleDeg: (bwd.angleDeg + 180) % 360,
                });
            }
        }
    }

    return placements;
}

/**
 * Pure $O(V + K)$ screen-space chevron placement calculator for direct Canvas2D rendering
 * (avoids allocating `leaflet.LatLng` objects per chevron).
 * @param projectedPoints Projected 2D polyline vertices in canvas pixel coordinates.
 * @param config Resolved flow direction and spacing settings.
 * @param options Optional viewport clipping rectangle and chevron cap.
 * @returns Array of {@link ScreenArrowPlacement} points.
 */
export function computeScreenArrowPlacements(
    projectedPoints: Array<{ x: number; y: number }>,
    config: Pick<ResolvedFlowConfig, 'direction' | 'spacingPx'>,
    options: PolylineArrowPlacementOptions = {},
): ScreenArrowPlacement[] {
    if (projectedPoints.length < 2) return [];

    const rawCap = options.maxChevrons ?? MAX_VIEWPORT_CHEVRONS;
    const maxChevrons = Math.max(
        0,
        Math.floor(Number.isFinite(rawCap) ? rawCap : MAX_VIEWPORT_CHEVRONS),
    );
    if (maxChevrons === 0) return [];

    const viewportRect = options.viewportRect;
    const segments: ClippedScreenSegment[] = [];
    let totalLen = 0;

    for (let i = 0; i < projectedPoints.length - 1; i++) {
        const p0 = projectedPoints[i];
        const p1 = projectedPoints[i + 1];
        if (
            !p0 ||
            !p1 ||
            !Number.isFinite(p0.x) ||
            !Number.isFinite(p0.y) ||
            !Number.isFinite(p1.x) ||
            !Number.isFinite(p1.y)
        ) {
            continue;
        }
        let t0 = 0;
        let t1 = 1;
        if (viewportRect) {
            const clipped = clipSegmentToRect(
                p0.x,
                p0.y,
                p1.x,
                p1.y,
                viewportRect,
            );
            if (!clipped) continue;
            [t0, t1] = clipped;
        }
        const dxFull = p1.x - p0.x;
        const dyFull = p1.y - p0.y;
        const ax = p0.x + dxFull * t0;
        const ay = p0.y + dyFull * t0;
        const bx = p0.x + dxFull * t1;
        const by = p0.y + dyFull * t1;
        const dx = bx - ax;
        const dy = by - ay;
        const len = Math.hypot(dx, dy);
        if (!Number.isFinite(len) || len <= 0) continue;

        segments.push({
            ax,
            ay,
            bx,
            by,
            len,
            angleDeg: (Math.atan2(dy, dx) * 180) / Math.PI,
        });
        totalLen += len;
    }

    if (!Number.isFinite(totalLen) || totalLen < 18 || segments.length === 0) {
        return [];
    }

    const sampleDistances = buildSampleDistances(
        totalLen,
        config.direction,
        config.spacingPx,
        maxChevrons,
    );
    if (sampleDistances.length === 0) return [];

    let segIdx = 0;
    let acc = 0;
    const sampleMonotonic = (distPx: number): ScreenArrowPlacement | null => {
        while (
            segIdx < segments.length - 1 &&
            acc + segments[segIdx].len < distPx
        ) {
            acc += segments[segIdx].len;
            segIdx++;
        }
        const seg = segments[segIdx];
        if (!seg || seg.len <= 0) return null;
        const t = Math.min(1, Math.max(0, (distPx - acc) / seg.len));
        return {
            x: seg.ax + (seg.bx - seg.ax) * t,
            y: seg.ay + (seg.by - seg.ay) * t,
            angleDeg: seg.angleDeg,
        };
    };

    const placements: ScreenArrowPlacement[] = [];
    for (let k = 0; k < sampleDistances.length; k++) {
        const d = sampleDistances[k];
        if (config.direction === 'forward') {
            const base = sampleMonotonic(d);
            if (base && placements.length < maxChevrons) {
                placements.push(base);
            }
        } else if (config.direction === 'backward') {
            const base = sampleMonotonic(d);
            if (base && placements.length < maxChevrons) {
                placements.push({
                    x: base.x,
                    y: base.y,
                    angleDeg: (base.angleDeg + 180) % 360,
                });
            }
        } else {
            const bwd = sampleMonotonic(Math.max(2, d - 7));
            const fwd = sampleMonotonic(Math.min(totalLen - 2, d + 7));
            if (fwd && placements.length < maxChevrons) {
                placements.push(fwd);
            }
            if (bwd && placements.length < maxChevrons) {
                placements.push({
                    x: bwd.x,
                    y: bwd.y,
                    angleDeg: (bwd.angleDeg + 180) % 360,
                });
            }
        }
    }

    return placements;
}

/**
 * Compute a lightweight geographic bounding box for a polyline vertex array.
 * @param line Polyline geographic vertices.
 * @returns Axis-aligned geographic bounding box.
 */
function computeLineGeoBBox(line: leaflet.LatLng[]): GeoBBox {
    let minLat = Infinity;
    let maxLat = -Infinity;
    let minLng = Infinity;
    let maxLng = -Infinity;
    for (let i = 0; i < line.length; i++) {
        const pt = line[i];
        if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) {
            continue;
        }
        if (pt.lat < minLat) minLat = pt.lat;
        if (pt.lat > maxLat) maxLat = pt.lat;
        if (pt.lng < minLng) minLng = pt.lng;
        if (pt.lng > maxLng) maxLng = pt.lng;
    }
    return { minLat, maxLat, minLng, maxLng };
}

/**
 * Test whether two geographic bounding boxes intersect.
 * @param box Line or segment geographic bounding box.
 * @param south Viewport southern latitude bound.
 * @param north Viewport northern latitude bound.
 * @param west Viewport western longitude bound.
 * @param east Viewport eastern longitude bound.
 * @returns `true` if the boxes overlap.
 */
function geoBoxIntersectsBounds(
    box: GeoBBox,
    south: number,
    north: number,
    west: number,
    east: number,
): boolean {
    if (box.maxLat < south || box.minLat > north) return false;
    if (west <= east && (box.maxLng < west || box.minLng > east)) return false;
    return true;
}

/** Options accepted by {@link CanvasFlowArrowLayer} and {@link FlowArrowManager}. */
export interface CanvasFlowArrowLayerOptions extends leaflet.LayerOptions {
    /** Hard cap on total chevrons drawn across the entire viewport per frame (default `400`). */
    maxChevrons?: number;
    /** Fractional padding applied to `map.getBounds().pad(...)` for smooth panning (default `0.05`). */
    viewportPad?: number;
}

/**
 * Shared Retina `<canvas>` Leaflet overlay layer mounted in `mv-flow-arrows` (`pointer-events: none`,
 * z-index `440`, above the cartography canvas) that renders directional flow chevrons for all
 * registered polylines using ONE rAF-coalesced map listener (`move moveend zoomend resize viewreset`)
 * and zero DOM marker elements.
 */
export class CanvasFlowArrowLayer extends leaflet.Layer {
    private entries = new Map<string, RegisteredFlowEntry>();
    private activeMap: leaflet.Map | null = null;
    private canvas: HTMLCanvasElement | null = null;
    private ctx: CanvasRenderingContext2D | null = null;
    private rafId: number | null = null;
    private rafUsesTimeout = false;
    private rafWindow: Window | null = null;
    private maxChevrons: number;
    private viewportPad: number;
    private drawnCount = 0;
    private lastCssW = 0;
    private lastCssH = 0;
    private readonly boundScheduleRedraw: () => void;
    private readonly boundHandleZoomStart: () => void;

    /**
     * Create a shared Canvas2D flow-arrow overlay layer.
     * @param options Optional pane, maxChevrons cap, and viewport padding overrides.
     */
    constructor(options: CanvasFlowArrowLayerOptions = {}) {
        super(options);
        leaflet.Util.setOptions(this, {
            pane: CARTOGRAPHY_PANES.FLOW_ARROWS,
            ...options,
        });
        this.maxChevrons = Math.max(
            0,
            Math.floor(
                clampNumber(
                    options.maxChevrons,
                    0,
                    MAX_VIEWPORT_CHEVRONS,
                    MAX_VIEWPORT_CHEVRONS,
                ),
            ),
        );
        this.viewportPad = clampNumber(
            options.viewportPad,
            0,
            1,
            DEFAULT_VIEWPORT_PAD,
        );
        this.boundScheduleRedraw = () => {
            this.scheduleRedraw();
        };
        this.boundHandleZoomStart = () => {
            this.clearCanvasImmediately();
        };
    }

    /**
     * Register (or replace) a flow-decorated polyline feature by ID and schedule a coalesced redraw.
     * @param id Unique registration key (e.g. GeoJSON layer/feature ID).
     * @param lines One or more geographic polyline vertex arrays.
     * @param config Resolved flow arrowhead style and spacing configuration.
     */
    public register(
        id: string,
        lines: leaflet.LatLng[][],
        config: ResolvedFlowConfig,
    ): void {
        const validLines = lines.filter((line) => line.length >= 2);
        if (validLines.length === 0) {
            this.unregister(id);
            return;
        }
        const lineBounds = validLines.map((line) => computeLineGeoBBox(line));
        this.entries.set(id, {
            id,
            lines: validLines,
            lineBounds,
            config,
        });
        this.scheduleRedraw();
    }

    /**
     * Unregister a previously registered polyline flow entry by ID.
     * @param id Registration key passed to {@link register}.
     * @returns `true` if an entry was removed, `false` otherwise.
     */
    public unregister(id: string): boolean {
        const removed = this.entries.delete(id);
        if (removed) {
            this.scheduleRedraw();
        }
        return removed;
    }

    /**
     * Remove all registered flow polylines and schedule a canvas clear.
     */
    public clear(): void {
        if (this.entries.size === 0 && this.drawnCount === 0) return;
        this.entries.clear();
        this.scheduleRedraw();
    }

    /**
     * Number of currently registered flow polyline entries.
     * @returns Registered entry count.
     */
    public get size(): number {
        return this.entries.size;
    }

    /**
     * Number of chevrons drawn during the most recent redraw pass.
     * @returns Last drawn chevron count (`<= maxChevrons`).
     */
    public get lastDrawnCount(): number {
        return this.drawnCount;
    }

    /**
     * Underlying `<canvas>` DOM element when attached to a map, or `null` when detached.
     * @returns Active overlay `<canvas>` element or `null`.
     */
    public getCanvasElement(): HTMLCanvasElement | null {
        return this.canvas;
    }

    /**
     * Mount the shared Retina `<canvas>` into the target pane and attach ONE rAF-coalesced
     * map listener for `moveend zoomend resize viewreset`.
     * @param map Active Leaflet map instance.
     * @returns `this` for Leaflet method chaining.
     */
    public onAdd(map: leaflet.Map): this {
        if (this.activeMap) {
            this.onRemove(this.activeMap);
        }
        this.activeMap = map;

        const targetPane = this.options.pane ?? CARTOGRAPHY_PANES.FLOW_ARROWS;
        const pane =
            (typeof map.getPane === 'function'
                ? (map.getPane(targetPane) ??
                  map.getPane(CARTOGRAPHY_PANES.FLOW_ARROWS) ??
                  map.getPane(CARTOGRAPHY_PANES.LINES) ??
                  map.getPane('overlayPane'))
                : undefined) ??
            (typeof map.getContainer === 'function'
                ? map.getContainer()
                : undefined);

        const doc =
            pane?.ownerDocument ??
            (typeof activeDocument !== 'undefined'
                ? activeDocument
                : typeof window !== 'undefined'
                  ? window.document
                  : null);
        if (doc && pane) {
            const canvas = doc.createElement('canvas');
            // `leaflet-image-layer` provides built-in `position: absolute; pointer-events: none`
            // from Leaflet's stylesheet without inline static style assignment.
            canvas.classList.add(
                'leaflet-layer',
                'leaflet-image-layer',
                'leaflet-zoom-hide',
                'mv-flow-arrow-canvas',
            );
            pane.appendChild(canvas);
            this.canvas = canvas;
            this.lastCssW = 0;
            this.lastCssH = 0;
            try {
                this.ctx = canvas.getContext('2d');
            } catch {
                this.ctx = null;
            }
        }

        map.on(
            'move moveend zoomend resize viewreset',
            this.boundScheduleRedraw,
        );
        map.on('zoomstart', this.boundHandleZoomStart);
        this.scheduleRedraw();
        return this;
    }

    /**
     * Cancel pending animation frames, detach the map listener, and remove the `<canvas>` node.
     * @param map Active Leaflet map instance.
     * @returns `this` for Leaflet method chaining.
     */
    public onRemove(map: leaflet.Map): this {
        this.cancelPendingRedraw();
        if (typeof map.off === 'function') {
            map.off(
                'move moveend zoomend resize viewreset',
                this.boundScheduleRedraw,
            );
            map.off('zoomstart', this.boundHandleZoomStart);
        }
        if (this.canvas && this.canvas.parentNode) {
            this.canvas.parentNode.removeChild(this.canvas);
        }
        this.canvas = null;
        this.ctx = null;
        this.activeMap = null;
        this.drawnCount = 0;
        this.lastCssW = 0;
        this.lastCssH = 0;
        return this;
    }

    /**
     * Clear all registrations and detach the layer cleanly from its map if attached.
     */
    public destroy(): void {
        this.entries.clear();
        this.cancelPendingRedraw();
        if (this.activeMap) {
            if (
                typeof this.activeMap.hasLayer === 'function' &&
                this.activeMap.hasLayer(this) &&
                typeof this.activeMap.removeLayer === 'function'
            ) {
                this.activeMap.removeLayer(this);
            } else {
                this.onRemove(this.activeMap);
            }
        }
    }

    /**
     * Schedule a single `requestAnimationFrame`-coalesced canvas redraw using the canvas's
     * owning `Window` for Obsidian popout-window multi-DPI compatibility.
     */
    public scheduleRedraw(): void {
        if (!this.activeMap || !this.canvas) return;
        if (this.rafId !== null) return;

        const win =
            this.canvas.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null);
        if (!win) return;

        this.rafWindow = win;
        if (typeof win.requestAnimationFrame === 'function') {
            this.rafUsesTimeout = false;
            this.rafId = win.requestAnimationFrame(() => {
                this.rafId = null;
                this.rafWindow = null;
                this.redrawNow();
            });
        } else {
            this.rafUsesTimeout = true;
            this.rafId = win.setTimeout(() => {
                this.rafId = null;
                this.rafWindow = null;
                this.redrawNow();
            }, 0);
        }
    }

    /**
     * Immediately clear the canvas buffer on `zoomstart` so stale chevrons from the
     * previous zoom level never flash for a frame on `zoomend` before the rAF redraw completes.
     */
    private clearCanvasImmediately(): void {
        this.cancelPendingRedraw();
        this.drawnCount = 0;
        if (!this.ctx || !this.canvas) return;
        if (typeof this.ctx.setTransform === 'function') {
            this.ctx.setTransform(1, 0, 0, 1, 0, 0);
        }
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }

    /**
     * Immediately clear and redraw all viewport-visible flow chevrons onto the shared Retina canvas.
     */
    public redrawNow(): void {
        const map = this.activeMap;
        const canvas = this.canvas;
        if (!map || !canvas) return;
        if ((map as { _loaded?: boolean })._loaded === false) {
            this.drawnCount = 0;
            return;
        }

        const size =
            typeof map.getSize === 'function' ? map.getSize() : undefined;
        if (!size || size.x <= 0 || size.y <= 0) {
            this.drawnCount = 0;
            return;
        }

        if (typeof map.containerPointToLayerPoint === 'function') {
            const topLeft = map.containerPointToLayerPoint(leaflet.point(0, 0));
            leaflet.DomUtil.setPosition(canvas, topLeft);
        }

        const win =
            canvas.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null);
        const rawDpr =
            win &&
            typeof win.devicePixelRatio === 'number' &&
            Number.isFinite(win.devicePixelRatio)
                ? win.devicePixelRatio
                : 1;
        const dpr = Math.min(4, Math.max(1, rawDpr));

        const backingW = Math.max(1, Math.round(size.x * dpr));
        const backingH = Math.max(1, Math.round(size.y * dpr));
        if (canvas.width !== backingW || canvas.height !== backingH) {
            canvas.width = backingW;
            canvas.height = backingH;
        }
        if (this.lastCssW !== size.x || this.lastCssH !== size.y) {
            canvas.style.setProperty('width', `${size.x}px`);
            canvas.style.setProperty('height', `${size.y}px`);
            this.lastCssW = size.x;
            this.lastCssH = size.y;
        }

        const ctx = this.ctx;
        if (!ctx) {
            this.drawnCount = 0;
            return;
        }

        if (typeof ctx.setTransform === 'function') {
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
        }
        ctx.clearRect(0, 0, size.x, size.y);

        if (this.entries.size === 0 || this.maxChevrons === 0) {
            this.drawnCount = 0;
            return;
        }

        const rawBounds =
            typeof map.getBounds === 'function' ? map.getBounds() : null;
        const paddedBounds =
            rawBounds && typeof rawBounds.pad === 'function'
                ? rawBounds.pad(this.viewportPad)
                : rawBounds;

        const hasGeoBounds = Boolean(
            paddedBounds &&
            typeof paddedBounds.getSouth === 'function' &&
            typeof paddedBounds.getNorth === 'function' &&
            typeof paddedBounds.getWest === 'function' &&
            typeof paddedBounds.getEast === 'function',
        );
        const south = hasGeoBounds ? paddedBounds.getSouth() : -90;
        const north = hasGeoBounds ? paddedBounds.getNorth() : 90;
        const west = hasGeoBounds ? paddedBounds.getWest() : -180;
        const east = hasGeoBounds ? paddedBounds.getEast() : 180;

        const padX = size.x * this.viewportPad;
        const padY = size.y * this.viewportPad;
        const viewportRect: ViewportRect = {
            minX: -padX,
            minY: -padY,
            maxX: size.x + padX,
            maxY: size.y + padY,
        };

        // First collect entries/lines whose geographic bounding box overlaps the padded viewport
        const candidateLines: Array<{
            line: leaflet.LatLng[];
            config: ResolvedFlowConfig;
        }> = [];
        for (const entry of this.entries.values()) {
            for (let i = 0; i < entry.lines.length; i++) {
                if (
                    hasGeoBounds &&
                    !geoBoxIntersectsBounds(
                        entry.lineBounds[i],
                        south,
                        north,
                        west,
                        east,
                    )
                ) {
                    continue;
                }
                candidateLines.push({
                    line: entry.lines[i],
                    config: entry.config,
                });
            }
        }

        if (candidateLines.length === 0) {
            this.drawnCount = 0;
            return;
        }

        const projectFn =
            typeof map.latLngToContainerPoint === 'function'
                ? (ll: leaflet.LatLng) => map.latLngToContainerPoint(ll)
                : (ll: leaflet.LatLng) => map.latLngToLayerPoint(ll);

        let totalDrawn = 0;
        const totalCandidates = candidateLines.length;

        for (let idx = 0; idx < totalCandidates; idx++) {
            const remainingBudget = this.maxChevrons - totalDrawn;
            if (remainingBudget <= 0) break;

            const remainingLines = totalCandidates - idx;
            const fairLineCap = Math.min(
                remainingBudget,
                Math.max(2, Math.ceil(remainingBudget / remainingLines)),
            );

            const { line, config } = candidateLines[idx];

            // Extract contiguous runs of segments overlapping padded geographic bounds
            // so offscreen vertices are never projected via latLngToContainerPoint
            const runs: Array<Array<{ x: number; y: number }>> = [];
            let currentRun: Array<{ x: number; y: number }> = [];
            let lastPushedIdx = -1;

            for (let i = 0; i < line.length - 1; i++) {
                const a = line[i];
                const b = line[i + 1];
                if (
                    !a ||
                    !b ||
                    !Number.isFinite(a.lat) ||
                    !Number.isFinite(a.lng) ||
                    !Number.isFinite(b.lat) ||
                    !Number.isFinite(b.lng)
                ) {
                    if (currentRun.length >= 2) runs.push(currentRun);
                    currentRun = [];
                    lastPushedIdx = -1;
                    continue;
                }
                if (hasGeoBounds) {
                    const segMinLat = a.lat < b.lat ? a.lat : b.lat;
                    const segMaxLat = a.lat > b.lat ? a.lat : b.lat;
                    if (segMaxLat < south || segMinLat > north) {
                        if (currentRun.length >= 2) runs.push(currentRun);
                        currentRun = [];
                        lastPushedIdx = -1;
                        continue;
                    }
                    if (west <= east) {
                        const segMinLng = a.lng < b.lng ? a.lng : b.lng;
                        const segMaxLng = a.lng > b.lng ? a.lng : b.lng;
                        if (segMaxLng < west || segMinLng > east) {
                            if (currentRun.length >= 2) runs.push(currentRun);
                            currentRun = [];
                            lastPushedIdx = -1;
                            continue;
                        }
                    }
                }
                if (lastPushedIdx !== i) {
                    if (currentRun.length >= 2) runs.push(currentRun);
                    const pa = projectFn(a);
                    const pb = projectFn(b);
                    currentRun = [
                        { x: pa.x, y: pa.y },
                        { x: pb.x, y: pb.y },
                    ];
                } else {
                    const pb = projectFn(b);
                    currentRun.push({ x: pb.x, y: pb.y });
                }
                lastPushedIdx = i + 1;
            }
            if (currentRun.length >= 2) {
                runs.push(currentRun);
            }

            if (runs.length === 0) continue;

            const safeColor = sanitizeCssColor(config.color) || '#2563eb';
            const safeOpacity = clampNumber(config.opacity, 0, 1, 0.9);
            const chevronSize = Math.round(
                clampNumber(config.sizePx, 4, 20, 8),
            );
            const armX = chevronSize * 0.65;
            const armY = chevronSize * 0.55;

            ctx.strokeStyle = safeColor;
            ctx.globalAlpha = safeOpacity;
            ctx.lineWidth = 2;
            ctx.lineCap = 'round';
            ctx.lineJoin = 'round';

            let lineDrawn = 0;
            for (let r = 0; r < runs.length; r++) {
                const runBudget = Math.min(
                    fairLineCap - lineDrawn,
                    this.maxChevrons - totalDrawn,
                );
                if (runBudget <= 0) break;

                const placements = computeScreenArrowPlacements(
                    runs[r],
                    config,
                    {
                        viewportRect,
                        maxChevrons: runBudget,
                    },
                );

                for (let p = 0; p < placements.length; p++) {
                    const item = placements[p];
                    ctx.save();
                    ctx.translate(item.x, item.y);
                    ctx.rotate((item.angleDeg * Math.PI) / 180);
                    ctx.beginPath();
                    ctx.moveTo(-armX, -armY);
                    ctx.lineTo(armX, 0);
                    ctx.lineTo(-armX, armY);
                    ctx.stroke();
                    ctx.restore();
                    lineDrawn++;
                    totalDrawn++;
                }
            }
        }

        this.drawnCount = totalDrawn;
    }

    /**
     * Cancel any pending rAF/timeout redraw handle cleanly on its owning `Window`.
     */
    private cancelPendingRedraw(): void {
        if (this.rafId === null) return;
        const win =
            this.rafWindow ??
            this.canvas?.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null);
        if (
            win &&
            !this.rafUsesTimeout &&
            typeof win.cancelAnimationFrame === 'function'
        ) {
            win.cancelAnimationFrame(this.rafId);
        } else if (win) {
            win.clearTimeout(this.rafId);
        }
        this.rafId = null;
        this.rafWindow = null;
    }
}

/**
 * High-level lifecycle manager owning a single shared {@link CanvasFlowArrowLayer} per map.
 * Replaces per-polyline `zoomend` listeners and DOM marker groups with one shared Canvas overlay.
 */
export class FlowArrowManager {
    /** Underlying shared {@link CanvasFlowArrowLayer} attached to the map. */
    public readonly layer: CanvasFlowArrowLayer;
    private readonly map: leaflet.Map;
    private attached = false;

    /**
     * Create a {@link FlowArrowManager} bound to a Leaflet map.
     * @param map Active Leaflet map instance.
     * @param options Optional canvas flow-arrow layer configuration.
     */
    constructor(map: leaflet.Map, options: CanvasFlowArrowLayerOptions = {}) {
        this.map = map;
        this.layer = new CanvasFlowArrowLayer(options);
    }

    /**
     * Attach the shared {@link CanvasFlowArrowLayer} to the map if not already mounted.
     */
    public attach(): void {
        if (this.attached) return;
        this.attached = true;
        if (typeof this.map.addLayer === 'function') {
            this.map.addLayer(this.layer);
        } else {
            this.layer.onAdd(this.map);
        }
    }

    /**
     * Register a flow-decorated polyline feature, lazily mounting the shared canvas if needed.
     * @param id Unique registration key.
     * @param lines Geographic polyline coordinate arrays.
     * @param config Resolved flow arrowhead style and spacing.
     */
    public register(
        id: string,
        lines: leaflet.LatLng[][],
        config: ResolvedFlowConfig,
    ): void {
        if (!this.attached) {
            this.attach();
        }
        this.layer.register(id, lines, config);
    }

    /**
     * Remove a previously registered flow feature by ID.
     * @param id Registration key passed to {@link register}.
     * @returns `true` if removed.
     */
    public unregister(id: string): boolean {
        return this.layer.unregister(id);
    }

    /**
     * Remove all registered flow polylines from the shared canvas overlay.
     */
    public clear(): void {
        this.layer.clear();
    }

    /**
     * Force an immediate redraw of all visible flow chevrons.
     */
    public redraw(): void {
        this.layer.redrawNow();
    }

    /**
     * Number of currently registered flow polyline entries.
     * @returns Registered entry count.
     */
    public get size(): number {
        return this.layer.size;
    }

    /**
     * Detach the shared canvas overlay from the map and clear all entries and listeners.
     */
    public destroy(): void {
        this.layer.destroy();
        this.attached = false;
    }
}

/**
 * Build an XSS-safe inline SVG chevron rotated by `angleDeg` degrees clockwise from +X.
 * @param angleDeg Rotation angle in degrees.
 * @param color Sanitized stroke color.
 * @param opacity Stroke opacity in `[0, 1]`.
 * @param sizePx Chevron half-size in pixels.
 * @returns Inline `<svg>` markup string.
 */
export function buildChevronSvg(
    angleDeg: number,
    color: string,
    opacity: number,
    sizePx: number,
): string {
    const safeColor = sanitizeCssColor(color) || '#2563eb';
    const safeOpacity = clampNumber(opacity, 0, 1, 0.9).toFixed(2);
    const size = Math.round(clampNumber(sizePx, 4, 20, 8));
    const box = size * 2 + 4;
    const half = box / 2;
    const rot = Number.isFinite(angleDeg) ? angleDeg.toFixed(1) : '0';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}" viewBox="${-half} ${-half} ${box} ${box}" aria-hidden="true"><g transform="rotate(${rot})"><path d="M${-size * 0.65},${-size * 0.55} L${size * 0.65},0 L${-size * 0.65},${size * 0.55}" fill="none" stroke="${safeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${safeOpacity}"/></g></svg>`;
}

/**
 * Handle returned by {@link createFlowArrowDecorator} allowing zoom-aware refresh and clean disposal.
 */
export interface FlowArrowDecoratorHandle {
    /** Leaflet `LayerGroup` holding the chevron markers. */
    layerGroup: leaflet.LayerGroup;
    /** Recompute chevron positions for the map's current zoom level. */
    refresh: () => void;
    /** Remove all markers and detach the map `zoomend` listener. */
    destroy: () => void;
}

/**
 * Resolve a padded viewport clipping rectangle in `latLngToLayerPoint` space for a Leaflet map.
 * @param map Active Leaflet map (or minimal test double).
 * @returns Viewport clipping rectangle, or `undefined` if map dimensions are unavailable.
 */
function resolveLayerViewportRect(map: leaflet.Map): ViewportRect | undefined {
    if (typeof map.getSize !== 'function') return undefined;
    const size = map.getSize();
    if (!size || size.x <= 0 || size.y <= 0) return undefined;

    const padX = size.x * DEFAULT_VIEWPORT_PAD;
    const padY = size.y * DEFAULT_VIEWPORT_PAD;

    if (typeof map.containerPointToLayerPoint === 'function') {
        const tl = map.containerPointToLayerPoint(leaflet.point(0, 0));
        const br = map.containerPointToLayerPoint(size);
        return {
            minX: Math.min(tl.x, br.x) - padX,
            minY: Math.min(tl.y, br.y) - padY,
            maxX: Math.max(tl.x, br.x) + padX,
            maxY: Math.max(tl.y, br.y) + padY,
        };
    }

    return {
        minX: -padX,
        minY: -padY,
        maxX: size.x + padX,
        maxY: size.y + padY,
    };
}

/**
 * Attach zoom-responsive pure-SVG directional flow arrowheads to one or more polyline coordinate arrays.
 *
 * Hardened with viewport clipping and a strict {@link MAX_VIEWPORT_CHEVRONS} (`400`) marker cap so
 * deep-zoom inspection of regional lines cannot trigger DOM marker explosion. Prefer
 * {@link FlowArrowManager} / {@link CanvasFlowArrowLayer} for multi-polyline maps.
 * @param map Active Leaflet map instance used for screen projection and `zoomend` updates.
 * @param lines Array of geographic polyline coordinate sequences.
 * @param config Resolved flow arrowhead style and spacing.
 * @returns {@link FlowArrowDecoratorHandle} with `layerGroup`, `refresh()`, and `destroy()`.
 */
export function createFlowArrowDecorator(
    map: leaflet.Map,
    lines: leaflet.LatLng[][],
    config: ResolvedFlowConfig,
): FlowArrowDecoratorHandle {
    const layerGroup = leaflet.layerGroup();

    const refresh = () => {
        layerGroup.clearLayers();
        const box = Math.round(clampNumber(config.sizePx, 4, 20, 8)) * 2 + 4;
        const viewportRect = resolveLayerViewportRect(map);
        let remainingBudget = MAX_VIEWPORT_CHEVRONS;

        for (const line of lines) {
            if (line.length < 2 || remainingBudget <= 0) continue;
            const projected = line.map((ll) => map.latLngToLayerPoint(ll));
            const placements = computePolylineArrowPlacements(
                line,
                projected,
                config,
                {
                    viewportRect,
                    maxChevrons: remainingBudget,
                },
            );
            for (const p of placements) {
                if (remainingBudget <= 0) break;
                const svg = buildChevronSvg(
                    p.angleDeg,
                    config.color,
                    config.opacity,
                    config.sizePx,
                );
                const icon = leaflet.divIcon({
                    html: svg,
                    className: 'mv-flow-arrow-icon',
                    iconSize: [box, box],
                    iconAnchor: [box / 2, box / 2],
                });
                const marker = leaflet.marker(p.latlng, {
                    icon,
                    interactive: false,
                    pane: CARTOGRAPHY_PANES.LINES,
                });
                (
                    marker.options as leaflet.MarkerOptions & {
                        pmIgnore?: boolean;
                    }
                ).pmIgnore = true;
                layerGroup.addLayer(marker);
                remainingBudget--;
            }
        }
    };

    const onZoomEnd = () => {
        refresh();
    };
    map.on('zoomend', onZoomEnd);
    refresh();

    return {
        layerGroup,
        refresh,
        destroy: () => {
            map.off('zoomend', onZoomEnd);
            layerGroup.clearLayers();
        },
    };
}

const CARDINAL_VECTORS: Record<
    Exclude<EdgeLabelPosition, 'auto' | 'center'>,
    [number, number]
> = {
    N: [1, 0],
    NE: [Math.SQRT1_2, Math.SQRT1_2],
    E: [0, 1],
    SE: [-Math.SQRT1_2, Math.SQRT1_2],
    S: [-1, 0],
    SW: [-Math.SQRT1_2, -Math.SQRT1_2],
    W: [0, -1],
    NW: [Math.SQRT1_2, -Math.SQRT1_2],
};

/**
 * Pick the geographic anchor point along a polyline or closed polygon ring for an `edge-label`.
 *
 * - `'center'` or `'auto'` on open lines selects the midpoint vertex along cumulative coordinate length.
 * - Cardinal directions (`'N'`, `'NE'`, `'E'`, `'SE'`, `'S'`, `'SW'`, `'W'`, `'NW'`) or `'auto'` on closed
 *   rings pick the vertex furthest in that compass direction relative to the ring centroid (defaulting
 *   closed-ring `'auto'` to `'NE'` so concentric rings align neatly along a diagonal reading rail).
 * @param coords Geographic vertices of the line or ring.
 * @param position Desired cardinal or automatic placement.
 * @returns Anchor `leaflet.LatLng`, or `null` if `coords` is empty.
 */
export function selectEdgeLabelAnchor(
    coords: leaflet.LatLng[],
    position: EdgeLabelPosition = 'auto',
): leaflet.LatLng | null {
    if (!coords || coords.length === 0) return null;
    const finiteCoords = coords.filter(
        (c) => c && Number.isFinite(c.lat) && Number.isFinite(c.lng),
    );
    if (finiteCoords.length === 0) return null;
    if (finiteCoords.length === 1) return finiteCoords[0];

    const first = finiteCoords[0];
    const last = finiteCoords[finiteCoords.length - 1];
    const isClosedRing =
        finiteCoords.length >= 4 &&
        Math.abs(first.lat - last.lat) < 1e-4 &&
        Math.abs(first.lng - last.lng) < 1e-4;

    const effectivePos: EdgeLabelPosition =
        position === 'auto' ? (isClosedRing ? 'NE' : 'center') : position;

    if (effectivePos === 'center') {
        const segs: number[] = [];
        let total = 0;
        for (let i = 0; i < finiteCoords.length - 1; i++) {
            const d = Math.hypot(
                finiteCoords[i + 1].lat - finiteCoords[i].lat,
                finiteCoords[i + 1].lng - finiteCoords[i].lng,
            );
            segs.push(d);
            total += d;
        }
        if (total === 0) {
            return finiteCoords[Math.floor(finiteCoords.length / 2)];
        }
        const half = total / 2;
        let acc = 0;
        for (let i = 0; i < segs.length; i++) {
            if (acc + segs[i] >= half && segs[i] > 0) {
                const t = (half - acc) / segs[i];
                return leaflet.latLng(
                    finiteCoords[i].lat +
                        (finiteCoords[i + 1].lat - finiteCoords[i].lat) * t,
                    finiteCoords[i].lng +
                        (finiteCoords[i + 1].lng - finiteCoords[i].lng) * t,
                );
            }
            acc += segs[i];
        }
        return finiteCoords[Math.floor(finiteCoords.length / 2)];
    }

    // Cardinal direction selection relative to centroid
    let sumLat = 0;
    let sumLng = 0;
    for (const c of finiteCoords) {
        sumLat += c.lat;
        sumLng += c.lng;
    }
    const cLat = sumLat / finiteCoords.length;
    const cLng = sumLng / finiteCoords.length;
    const [dLatWeight, dLngWeight] = CARDINAL_VECTORS[effectivePos];

    let best = finiteCoords[0];
    let bestScore = -Infinity;
    for (const c of finiteCoords) {
        const score = (c.lat - cLat) * dLatWeight + (c.lng - cLng) * dLngWeight;
        if (score > bestScore) {
            bestScore = score;
            best = c;
        }
    }
    return best;
}

/**
 * Create a non-interactive Leaflet pill label marker positioned along a polyline or ring arc.
 * @param coords Geographic vertices of the feature.
 * @param label Human-readable edge label text (escaped before HTML insertion).
 * @param position Cardinal/auto placement along the geometry.
 * @param color Sanitized accent/border color.
 * @returns Non-interactive `leaflet.Marker`, or `null` if `coords` or `label` is empty.
 */
export function createEdgeLabelMarker(
    coords: leaflet.LatLng[],
    label: string,
    position: EdgeLabelPosition,
    color: string,
): leaflet.Marker | null {
    const trimmed = label.trim();
    if (!trimmed) return null;
    const anchor = selectEdgeLabelAnchor(coords, position);
    if (!anchor) return null;

    const safeColor = sanitizeCssColor(color) || '#2563eb';
    const safeText = escapeSvgText(trimmed);
    const html = `<span class="mv-edge-label-pill" style="border-color:${safeColor};color:${safeColor}">${safeText}</span>`;
    const icon = leaflet.divIcon({
        html,
        className: 'mv-edge-label-icon',
        iconSize: undefined,
    });
    const marker = leaflet.marker(anchor, {
        icon,
        interactive: false,
        pane: CARTOGRAPHY_PANES.LINES,
    });
    (
        marker.options as leaflet.MarkerOptions & { pmIgnore?: boolean }
    ).pmIgnore = true;
    return marker;
}
