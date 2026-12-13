/**
 * @module engine/hoverCorridor
 *
 * Pure geometric safe-corridor and directional retreat guard for Map View's
 * desktop hover popups.
 *
 * @remarks
 * Prevents hover popups from prematurely dismissing or getting hijacked by
 * underlying GeoJSON polygons and lines ("lava floor" effect) as a user moves
 * the pointer diagonally from a hovered pin across the Popper offset gap
 * toward action buttons on the popup card.
 *
 * Key behavioral guarantees:
 * - **Zero DOM or MapLibre dependencies**: operates purely on viewport CSS
 *   pixel points (`CorridorPoint`) and rectangles (`CorridorRect`).
 * - **5-Point Convex Hull Corridor**: computes Andrew's 2D Monotone Chain
 *   convex hull over the exit/anchor point plus the four corners of the
 *   padded popup bounding box, giving natural diagonal protection across all
 *   four Popper placements (`top`, `bottom`, `left`, `right`).
 * - **Directional Retreat Guard**: tracks the pointer's closest Euclidean
 *   approach to the popup rectangle since corridor lock started and unlocks
 *   immediately if the cursor retreats away from the card by more than
 *   `retreatTolerancePx` beyond that closest approach (outside `anchorRadiusPx`).
 * - **Stall Safety Ceiling**: bounds lock duration via `CORRIDOR_STALL_TIMEOUT_MS`
 *   so a cursor parked motionless mid-corridor never leaves a popup stuck.
 */

/** Viewport-space CSS pixel point. */
export interface CorridorPoint {
    /** Horizontal viewport coordinate in CSS pixels. */
    readonly x: number;
    /** Vertical viewport coordinate in CSS pixels. */
    readonly y: number;
}

/** Viewport-space axis-aligned bounding rectangle in CSS pixels. */
export interface CorridorRect {
    /** Left edge coordinate in CSS pixels. */
    readonly left: number;
    /** Top edge coordinate in CSS pixels. */
    readonly top: number;
    /** Right edge coordinate in CSS pixels. */
    readonly right: number;
    /** Bottom edge coordinate in CSS pixels. */
    readonly bottom: number;
}

/** Configuration options for {@link SafeCorridorTracker}. */
export interface SafeCorridorOptions {
    /** Padding applied around the popup rectangle in CSS pixels (default `16`). */
    readonly bufferPx?: number;
    /** Slop radius around the initial hover anchor point in CSS pixels (default `18`). */
    readonly anchorRadiusPx?: number;
    /** Maximum distance in CSS pixels the pointer may retreat away from its closest approach before unlocking (default `28`). */
    readonly retreatTolerancePx?: number;
    /** Safety timeout in milliseconds after which a motionless pointer mid-corridor unlocks (default `1200`). */
    readonly stallTimeoutMs?: number;
}

/** Diagnostic reason explaining why {@link SafeCorridorTracker.evaluate} locked or unlocked. */
export type CorridorEvaluationReason =
    | 'inactive'
    | 'invalid-geometry'
    | 'stalled'
    | 'inside-popup'
    | 'inside-popup-buffer'
    | 'inside-anchor'
    | 'inside-corridor'
    | 'retreated'
    | 'outside-corridor';

/** Result returned by {@link SafeCorridorTracker.evaluate}. */
export interface CorridorEvaluation {
    /** `true` when the active hover popup should remain locked against close and hijacking. */
    readonly locked: boolean;
    /** Categorized geometric or temporal reason for the decision. */
    readonly reason: CorridorEvaluationReason;
    /** `true` when the pointer moved closer to (or entered) the popup, warranting a stall-timer refresh. */
    readonly progressed: boolean;
    /** Euclidean distance in CSS pixels from the pointer to the unpadded popup rectangle. */
    readonly distanceToPopupPx: number;
}

/** Default outward padding in CSS pixels around the popup card. */
export const DEFAULT_CORRIDOR_BUFFER_PX = 16;

/** Default slop radius in CSS pixels around the pin hover anchor. */
export const DEFAULT_ANCHOR_RADIUS_PX = 18;

/** Default maximum outward retreat distance in CSS pixels before unlocking. */
export const DEFAULT_RETREAT_TOLERANCE_PX = 28;

/** Default safety timeout in milliseconds for a pointer parked mid-corridor. */
export const CORRIDOR_STALL_TIMEOUT_MS = 1200;

const GEOMETRY_EPSILON = 1e-9;
const MIN_PROGRESS_GAIN_PX = 0.75;

function isFinitePoint(point: CorridorPoint | null | undefined): boolean {
    return Boolean(
        point && Number.isFinite(point.x) && Number.isFinite(point.y),
    );
}

function isFiniteRect(rect: CorridorRect | null | undefined): boolean {
    return Boolean(
        rect &&
        Number.isFinite(rect.left) &&
        Number.isFinite(rect.top) &&
        Number.isFinite(rect.right) &&
        Number.isFinite(rect.bottom),
    );
}

/**
 * Normalize a rectangle so `left <= right` and `top <= bottom`.
 *
 * @param rect Candidate rectangle (may have inverted edges).
 * @returns Normalized {@link CorridorRect}.
 */
export function normalizeCorridorRect(rect: CorridorRect): CorridorRect {
    return {
        left: Math.min(rect.left, rect.right),
        top: Math.min(rect.top, rect.bottom),
        right: Math.max(rect.left, rect.right),
        bottom: Math.max(rect.top, rect.bottom),
    };
}

/**
 * Expand a normalized rectangle outward by `bufferPx` on all four sides.
 *
 * @param rect Base rectangle in CSS pixels.
 * @param bufferPx Non-negative outward padding in CSS pixels.
 * @returns Expanded {@link CorridorRect}.
 */
export function expandCorridorRect(
    rect: CorridorRect,
    bufferPx: number,
): CorridorRect {
    const norm = normalizeCorridorRect(rect);
    const pad = Number.isFinite(bufferPx) && bufferPx > 0 ? bufferPx : 0;
    return {
        left: norm.left - pad,
        top: norm.top - pad,
        right: norm.right + pad,
        bottom: norm.bottom + pad,
    };
}

/**
 * Test whether `point` lies inside or on the boundary of `rect`.
 *
 * @param point Viewport CSS pixel point.
 * @param rect Axis-aligned bounding rectangle.
 * @returns `true` if `point` is inside or on the boundary of `rect`.
 */
export function isPointInRect(
    point: CorridorPoint,
    rect: CorridorRect,
): boolean {
    if (!isFinitePoint(point) || !isFiniteRect(rect)) return false;
    const norm = normalizeCorridorRect(rect);
    return (
        point.x >= norm.left - GEOMETRY_EPSILON &&
        point.x <= norm.right + GEOMETRY_EPSILON &&
        point.y >= norm.top - GEOMETRY_EPSILON &&
        point.y <= norm.bottom + GEOMETRY_EPSILON
    );
}

/**
 * Compute the squared Euclidean distance from `point` to the nearest edge or
 * interior point of `rect` (`0` when `point` is inside or on `rect`).
 *
 * @param point Viewport CSS pixel point.
 * @param rect Axis-aligned bounding rectangle.
 * @returns Squared distance in CSS pixels squared (`Infinity` for non-finite inputs).
 */
export function distanceSquaredToRect(
    point: CorridorPoint,
    rect: CorridorRect,
): number {
    if (!isFinitePoint(point) || !isFiniteRect(rect)) {
        return Number.POSITIVE_INFINITY;
    }
    const norm = normalizeCorridorRect(rect);
    const dx =
        point.x < norm.left
            ? norm.left - point.x
            : point.x > norm.right
              ? point.x - norm.right
              : 0;
    const dy =
        point.y < norm.top
            ? norm.top - point.y
            : point.y > norm.bottom
              ? point.y - norm.bottom
              : 0;
    return dx * dx + dy * dy;
}

function cross2d(
    origin: CorridorPoint,
    a: CorridorPoint,
    b: CorridorPoint,
): number {
    return (
        (a.x - origin.x) * (b.y - origin.y) -
        (a.y - origin.y) * (b.x - origin.x)
    );
}

/**
 * Compute the 2D convex hull of `points` using Andrew's Monotone Chain algorithm.
 * Vertices are returned in counter-clockwise algebraic `(x, y)` order with
 * collinear interior points eliminated.
 *
 * @param points Input 2D points.
 * @returns Ordered convex hull vertices (`0`, `1`, `2`, or `>= 3` vertices).
 */
export function computeConvexHull(
    points: readonly CorridorPoint[],
): CorridorPoint[] {
    const valid = points.filter((p) => isFinitePoint(p));
    if (valid.length <= 1) {
        return valid.map((p) => ({ x: p.x, y: p.y }));
    }

    const sorted = valid
        .map((p) => ({ x: p.x, y: p.y }))
        .sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));

    // Deduplicate identical points
    const unique: CorridorPoint[] = [sorted[0]];
    for (let i = 1; i < sorted.length; i++) {
        const prev = unique[unique.length - 1];
        const curr = sorted[i];
        if (
            Math.abs(curr.x - prev.x) > GEOMETRY_EPSILON ||
            Math.abs(curr.y - prev.y) > GEOMETRY_EPSILON
        ) {
            unique.push(curr);
        }
    }

    if (unique.length <= 2) {
        return unique;
    }

    const lower: CorridorPoint[] = [];
    for (const p of unique) {
        while (
            lower.length >= 2 &&
            cross2d(lower[lower.length - 2], lower[lower.length - 1], p) <=
                GEOMETRY_EPSILON
        ) {
            lower.pop();
        }
        lower.push(p);
    }

    const upper: CorridorPoint[] = [];
    for (let i = unique.length - 1; i >= 0; i--) {
        const p = unique[i];
        while (
            upper.length >= 2 &&
            cross2d(upper[upper.length - 2], upper[upper.length - 1], p) <=
                GEOMETRY_EPSILON
        ) {
            upper.pop();
        }
        upper.push(p);
    }

    lower.pop();
    upper.pop();
    const hull = lower.concat(upper);
    // All points collinear collapses lower+upper to 2 endpoints
    if (hull.length < 2) {
        return [unique[0], unique[unique.length - 1]];
    }
    return hull;
}

/**
 * Test whether `point` lies inside or on the boundary of a counter-clockwise
 * convex polygon `hull` produced by {@link computeConvexHull}.
 *
 * @param point Candidate point to test.
 * @param hull Ordered convex hull vertices (`0`, `1`, `2`, or `>= 3` vertices).
 * @returns `true` if `point` is inside or on the boundary of `hull`.
 */
export function isPointInConvexPolygon(
    point: CorridorPoint,
    hull: readonly CorridorPoint[],
): boolean {
    if (!isFinitePoint(point) || hull.length === 0) return false;
    for (let i = 0; i < hull.length; i++) {
        if (!isFinitePoint(hull[i])) return false;
    }
    if (hull.length === 1) {
        const dx = point.x - hull[0].x;
        const dy = point.y - hull[0].y;
        return dx * dx + dy * dy <= GEOMETRY_EPSILON;
    }
    if (hull.length === 2) {
        const [a, b] = hull;
        const cross = Math.abs(cross2d(a, b, point));
        if (cross > 1e-6) return false;
        const minX = Math.min(a.x, b.x) - GEOMETRY_EPSILON;
        const maxX = Math.max(a.x, b.x) + GEOMETRY_EPSILON;
        const minY = Math.min(a.y, b.y) - GEOMETRY_EPSILON;
        const maxY = Math.max(a.y, b.y) + GEOMETRY_EPSILON;
        return (
            point.x >= minX &&
            point.x <= maxX &&
            point.y >= minY &&
            point.y <= maxY
        );
    }

    for (let i = 0; i < hull.length; i++) {
        const a = hull[i];
        const b = hull[(i + 1) % hull.length];
        if (cross2d(a, b, point) < -1e-6) {
            return false;
        }
    }
    return true;
}

/**
 * Compute the 5-point safe-corridor convex hull spanning `anchor` and the four
 * corners of `popupRect` padded outward by `bufferPx`.
 *
 * @param anchor Pointer exit or pin anchor point in CSS pixels.
 * @param popupRect Unpadded popup bounding rectangle in CSS pixels.
 * @param bufferPx Outward padding around `popupRect` in CSS pixels (default `16`).
 * @returns Ordered convex hull vertices of the safe corridor.
 */
export function buildSafeCorridorHull(
    anchor: CorridorPoint,
    popupRect: CorridorRect,
    bufferPx: number = DEFAULT_CORRIDOR_BUFFER_PX,
): CorridorPoint[] {
    if (!isFinitePoint(anchor) || !isFiniteRect(popupRect)) {
        return [];
    }
    const padded = expandCorridorRect(popupRect, bufferPx);
    return computeConvexHull([
        anchor,
        { x: padded.left, y: padded.top },
        { x: padded.right, y: padded.top },
        { x: padded.right, y: padded.bottom },
        { x: padded.left, y: padded.bottom },
    ]);
}

/**
 * Pure geometric predicate testing whether `point` lies inside the hover-popup
 * safe corridor defined by:
 * 1. The popup rectangle padded outward by `bufferPx` (`16 px` default), OR
 * 2. A circular slop disk of radius `anchorRadiusPx` (`18 px` default) around `anchor`, OR
 * 3. The 2D convex hull connecting `anchor` to the padded popup rectangle.
 *
 * @param point Current pointer viewport coordinates.
 * @param anchor Anchor viewport coordinates where the hover popup opened.
 * @param popupRect Current unpadded bounding rectangle of the popup element.
 * @param bufferPx Outward padding around `popupRect` in CSS pixels (default `16`).
 * @param anchorRadiusPx Slop radius around `anchor` in CSS pixels (default `18`).
 * @returns `true` if `point` is protected by the safe corridor geometry.
 */
export function isPointInSafeCorridor(
    point: CorridorPoint,
    anchor: CorridorPoint,
    popupRect: CorridorRect,
    bufferPx: number = DEFAULT_CORRIDOR_BUFFER_PX,
    anchorRadiusPx: number = DEFAULT_ANCHOR_RADIUS_PX,
): boolean {
    if (
        !isFinitePoint(point) ||
        !isFinitePoint(anchor) ||
        !isFiniteRect(popupRect)
    ) {
        return false;
    }

    const padded = expandCorridorRect(popupRect, bufferPx);
    if (isPointInRect(point, padded)) {
        return true;
    }

    const safeRadius =
        Number.isFinite(anchorRadiusPx) && anchorRadiusPx > 0
            ? anchorRadiusPx
            : 0;
    const dx = point.x - anchor.x;
    const dy = point.y - anchor.y;
    if (dx * dx + dy * dy <= safeRadius * safeRadius + GEOMETRY_EPSILON) {
        return true;
    }

    const hull = buildSafeCorridorHull(anchor, popupRect, bufferPx);
    return isPointInConvexPolygon(point, hull);
}

/**
 * Stateful safe-corridor tracker combining the 5-point convex hull corridor
 * with a directional retreat guard and stall timeout ceiling.
 *
 * @remarks
 * Call {@link start} when an unpinned hover popup opens, {@link evaluate} on
 * pointer motion while the popup is open and the pointer is outside the card,
 * and {@link reset} when the popup closes, becomes pinned, or the pointer
 * enters the popup card itself.
 */
export class SafeCorridorTracker {
    private readonly bufferPx: number;
    private readonly anchorRadiusPx: number;
    private readonly retreatTolerancePx: number;
    private readonly stallTimeoutMs: number;

    private active = false;
    private armed = false;
    private anchor: CorridorPoint | null = null;
    private lastPopupRect: CorridorRect | null = null;
    private minDistSqToPopup = Number.POSITIVE_INFINITY;
    private lastProgressAtMs = 0;

    /**
     * Create a new {@link SafeCorridorTracker} with optional threshold overrides.
     *
     * @param options Optional padding, anchor slop, retreat tolerance, and stall ceiling overrides.
     */
    constructor(options: SafeCorridorOptions = {}) {
        this.bufferPx =
            options.bufferPx !== undefined &&
            Number.isFinite(options.bufferPx) &&
            options.bufferPx >= 0
                ? options.bufferPx
                : DEFAULT_CORRIDOR_BUFFER_PX;
        this.anchorRadiusPx =
            options.anchorRadiusPx !== undefined &&
            Number.isFinite(options.anchorRadiusPx) &&
            options.anchorRadiusPx >= 0
                ? options.anchorRadiusPx
                : DEFAULT_ANCHOR_RADIUS_PX;
        this.retreatTolerancePx =
            options.retreatTolerancePx !== undefined &&
            Number.isFinite(options.retreatTolerancePx) &&
            options.retreatTolerancePx >= 0
                ? options.retreatTolerancePx
                : DEFAULT_RETREAT_TOLERANCE_PX;
        this.stallTimeoutMs =
            options.stallTimeoutMs !== undefined &&
            Number.isFinite(options.stallTimeoutMs) &&
            options.stallTimeoutMs > 0
                ? options.stallTimeoutMs
                : CORRIDOR_STALL_TIMEOUT_MS;
    }

    /**
     * Activate corridor tracking for a newly opened hover popup anchored at `anchor`.
     *
     * @param anchor Pointer or projected pin coordinates in viewport CSS pixels.
     * @param popupRect Optional initial popup bounding rectangle to seed closest-approach distance.
     * @param nowMs Current monotonic or epoch timestamp in milliseconds (default `Date.now()`).
     * @param armed When `true`, starts in armed mode (pointer still on the anchor target; stall ceiling paused until {@link beginTraversal}).
     */
    public start(
        anchor: CorridorPoint,
        popupRect?: CorridorRect | null,
        nowMs: number = Date.now(),
        armed = false,
    ): void {
        if (!isFinitePoint(anchor)) {
            this.reset();
            return;
        }
        this.active = true;
        this.armed = armed;
        this.anchor = { x: anchor.x, y: anchor.y };
        this.lastProgressAtMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        this.lastPopupRect =
            popupRect && isFiniteRect(popupRect)
                ? normalizeCorridorRect(popupRect)
                : null;
        this.minDistSqToPopup = this.lastPopupRect
            ? distanceSquaredToRect(this.anchor, this.lastPopupRect)
            : Number.POSITIVE_INFINITY;
    }

    /**
     * Refresh the corridor exit anchor and baseline distance while the pointer
     * remains on the popup's own anchor target (armed mode), without starting
     * the stall ceiling countdown.
     *
     * @param anchor Updated pointer coordinates on the anchor target in viewport CSS pixels.
     * @param popupRect Optional current popup bounding rectangle.
     * @param nowMs Current timestamp in milliseconds (default `Date.now()`).
     */
    public refreshAnchor(
        anchor: CorridorPoint,
        popupRect?: CorridorRect | null,
        nowMs: number = Date.now(),
    ): void {
        if (!isFinitePoint(anchor)) return;
        this.active = true;
        this.armed = true;
        this.anchor = { x: anchor.x, y: anchor.y };
        this.lastProgressAtMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        this.lastPopupRect =
            popupRect && isFiniteRect(popupRect)
                ? normalizeCorridorRect(popupRect)
                : null;
        this.minDistSqToPopup = this.lastPopupRect
            ? distanceSquaredToRect(this.anchor, this.lastPopupRect)
            : Number.POSITIVE_INFINITY;
    }

    /**
     * Transition an armed corridor into active traversal once the pointer leaves
     * the popup's own anchor target, starting the stall timeout clock from `nowMs`.
     *
     * @param nowMs Current timestamp in milliseconds (default `Date.now()`).
     * @param anchorOverride Optional exit anchor coordinates recorded as the pointer leaves the target.
     * @param popupRect Optional current popup bounding rectangle used to seed baseline distance.
     */
    public beginTraversal(
        nowMs: number = Date.now(),
        anchorOverride?: CorridorPoint | null,
        popupRect?: CorridorRect | null,
    ): void {
        if (!this.active || !this.anchor) return;
        this.armed = false;
        this.lastProgressAtMs = Number.isFinite(nowMs) ? nowMs : Date.now();
        const normRect =
            popupRect && isFiniteRect(popupRect)
                ? normalizeCorridorRect(popupRect)
                : null;
        if (anchorOverride && isFinitePoint(anchorOverride)) {
            this.anchor = { x: anchorOverride.x, y: anchorOverride.y };
            if (normRect) {
                this.lastPopupRect = normRect;
                this.minDistSqToPopup = distanceSquaredToRect(
                    this.anchor,
                    normRect,
                );
            }
        } else if (normRect && !Number.isFinite(this.minDistSqToPopup)) {
            this.lastPopupRect = normRect;
            this.minDistSqToPopup = distanceSquaredToRect(
                this.anchor,
                normRect,
            );
        }
    }

    /**
     * Clear all active corridor tracking state.
     */
    public reset(): void {
        this.active = false;
        this.armed = false;
        this.anchor = null;
        this.lastPopupRect = null;
        this.minDistSqToPopup = Number.POSITIVE_INFINITY;
        this.lastProgressAtMs = 0;
    }

    /**
     * Return whether corridor tracking is currently active (either armed or traversing).
     *
     * @returns `true` if {@link start} has been called and not subsequently {@link reset}.
     */
    public isActive(): boolean {
        return this.active && this.anchor !== null;
    }

    /**
     * Return whether corridor tracking is currently armed on the anchor target (stall ceiling paused).
     *
     * @returns `true` when active and awaiting target departure via {@link beginTraversal}.
     */
    public isArmed(): boolean {
        return this.active && this.anchor !== null && this.armed;
    }

    /**
     * Return whether corridor tracking is actively traversing across the gap toward the popup.
     *
     * @returns `true` when active and in traversing mode.
     */
    public isTraversing(): boolean {
        return this.active && this.anchor !== null && !this.armed;
    }

    /**
     * Return the active anchor point, or `null` when inactive.
     *
     * @returns Copy of the active {@link CorridorPoint} anchor, or `null`.
     */
    public getAnchor(): CorridorPoint | null {
        return this.anchor ? { x: this.anchor.x, y: this.anchor.y } : null;
    }

    /**
     * Return the configured stall safety timeout in milliseconds.
     *
     * @returns Stall ceiling duration in milliseconds.
     */
    public getStallTimeoutMs(): number {
        return this.stallTimeoutMs;
    }

    /**
     * Evaluate whether `point` remains inside the safe corridor toward `popupRect`
     * without having retreated away from the popup or stalled past the timeout ceiling.
     *
     * @param point Current pointer viewport coordinates.
     * @param popupRect Current unpadded bounding rectangle of the popup element.
     * @param nowMs Current timestamp in milliseconds (default `Date.now()`).
     * @returns Detailed {@link CorridorEvaluation} indicating lock state, reason, progress, and distance.
     */
    public evaluate(
        point: CorridorPoint,
        popupRect: CorridorRect,
        nowMs: number = Date.now(),
    ): CorridorEvaluation {
        if (!this.active || !this.anchor) {
            return {
                locked: false,
                reason: 'inactive',
                progressed: false,
                distanceToPopupPx: Number.POSITIVE_INFINITY,
            };
        }

        if (!isFinitePoint(point) || !isFiniteRect(popupRect)) {
            return {
                locked: false,
                reason: 'invalid-geometry',
                progressed: false,
                distanceToPopupPx: Number.POSITIVE_INFINITY,
            };
        }

        const safeNow = Number.isFinite(nowMs) ? nowMs : Date.now();
        const normRect = normalizeCorridorRect(popupRect);
        const distSq = distanceSquaredToRect(point, normRect);
        const distPx = Math.sqrt(distSq);

        // Detect async Popper flip/reposition (e.g. after note preview loads) and
        // re-baseline closest approach against the new rectangle so the flip never
        // falsely triggers the directional retreat guard.
        let rectShifted = false;
        if (this.lastPopupRect) {
            const prevCx =
                (this.lastPopupRect.left + this.lastPopupRect.right) * 0.5;
            const prevCy =
                (this.lastPopupRect.top + this.lastPopupRect.bottom) * 0.5;
            const nextCx = (normRect.left + normRect.right) * 0.5;
            const nextCy = (normRect.top + normRect.bottom) * 0.5;
            if (
                Math.hypot(nextCx - prevCx, nextCy - prevCy) >
                this.bufferPx + GEOMETRY_EPSILON
            ) {
                this.minDistSqToPopup = distSq;
                this.lastProgressAtMs = safeNow;
                rectShifted = true;
            }
        }
        this.lastPopupRect = normRect;

        // Unpadded popup hit always locks and refreshes progress
        if (distSq <= GEOMETRY_EPSILON) {
            this.minDistSqToPopup = 0;
            this.lastProgressAtMs = safeNow;
            return {
                locked: true,
                reason: 'inside-popup',
                progressed: true,
                distanceToPopupPx: 0,
            };
        }

        const hasPriorApproach = Number.isFinite(this.minDistSqToPopup);
        const minDistPx = hasPriorApproach
            ? Math.sqrt(this.minDistSqToPopup)
            : distPx;
        const progressed =
            rectShifted ||
            !hasPriorApproach ||
            minDistPx - distPx >= MIN_PROGRESS_GAIN_PX;

        const recordProgress = (): void => {
            if (progressed) {
                this.minDistSqToPopup = distSq;
                this.lastProgressAtMs = safeNow;
            }
        };

        // Padded popup buffer is checked BEFORE stall timeout so resting 1..bufferPx
        // from the card edge never stalls out and unlocks underneath the cursor.
        const padded = expandCorridorRect(normRect, this.bufferPx);
        if (isPointInRect(point, padded)) {
            recordProgress();
            return {
                locked: true,
                reason: 'inside-popup-buffer',
                progressed,
                distanceToPopupPx: distPx,
            };
        }

        if (
            !this.armed &&
            safeNow - this.lastProgressAtMs > this.stallTimeoutMs
        ) {
            return {
                locked: false,
                reason: 'stalled',
                progressed: false,
                distanceToPopupPx: distPx,
            };
        }

        const dxAnchor = point.x - this.anchor.x;
        const dyAnchor = point.y - this.anchor.y;
        const insideAnchor =
            dxAnchor * dxAnchor + dyAnchor * dyAnchor <=
            this.anchorRadiusPx * this.anchorRadiusPx + GEOMETRY_EPSILON;

        // Directional retreat guard (applies once outside anchor slop radius)
        if (
            !insideAnchor &&
            hasPriorApproach &&
            distPx > minDistPx + this.retreatTolerancePx + GEOMETRY_EPSILON
        ) {
            return {
                locked: false,
                reason: 'retreated',
                progressed: false,
                distanceToPopupPx: distPx,
            };
        }

        if (insideAnchor) {
            if (this.armed) {
                this.lastProgressAtMs = safeNow;
            }
            recordProgress();
            return {
                locked: true,
                reason: 'inside-anchor',
                progressed,
                distanceToPopupPx: distPx,
            };
        }

        const hull = buildSafeCorridorHull(
            this.anchor,
            normRect,
            this.bufferPx,
        );
        if (isPointInConvexPolygon(point, hull)) {
            recordProgress();
            return {
                locked: true,
                reason: 'inside-corridor',
                progressed,
                distanceToPopupPx: distPx,
            };
        }

        return {
            locked: false,
            reason: 'outside-corridor',
            progressed: false,
            distanceToPopupPx: distPx,
        };
    }
}
