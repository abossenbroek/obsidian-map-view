/**
 * @module engine/hoverPopupController
 *
 * Unified desktop hover-popup choreography state machine shared by
 * {@link MapContainer} and the real-Chrome WebGL2 simulation harness.
 *
 * @remarks
 * Coordinates five interlocking hover ergonomics invariants with zero DOM or
 * MapLibre coupling (delegated through {@link HoverPopupHost}):
 * 1. **Armed vs. Traversing Safe Corridor**: while the pointer remains on the
 *    popup's own anchor target, the corridor stays *armed* (stall timer paused
 *    and exit anchor refreshed). The instant the pointer leaves the anchor
 *    target, traversal begins and the `1200 ms` {@link CORRIDOR_STALL_TIMEOUT_MS}
 *    safety ceiling starts.
 * 2. **Unconditional Pointer-Over Reconciliation**: closing a popup always
 *    resets `pointerOverPopup = false` (even when dismissed via the `×` button
 *    where browsers suppress `mouseleave` on hidden elements), backed by
 *    visibility and bounding-box reconciliation in `handleHoverChange` and
 *    `handlePointerMove`.
 * 3. **Uniform Safe-Corridor & Leave-Grace Protection**: hovering any other
 *    point inside a locked safe corridor (whether the active popup is `point`
 *    or `area`) stays immune to fast diagonal traverses while switching cleanly
 *    after {@link POINT_IN_CORRIDOR_SWITCH_MS} (`150 ms`) if the pointer stops
 *    intentionally on that pin. Likewise, during the `380 ms` leave-card grace
 *    window after `mouseleave`, small wobbles onto a neighboring pin wait
 *    `150 ms` and wobbles onto an area wait at least the remaining grace time
 *    so re-entering the card rescues the original popup.
 * 4. **Soft-Close Area Intent Preservation**: when the `380 ms` grace close
 *    timer expires, a pending polygon/line dwell intent targeting the currently
 *    hovered area is preserved instead of canceled so the dwell completes.
 * 5. **Camera & Canvas-Leave Hygiene**: `movestart`/`zoomstart` immediately
 *    cancels stale timers and dismisses unpinned hover popups (preserving
 *    pinned or pointer-held cards); leaving the canvas resets the corridor
 *    unless the exit coordinate is actively traversing into the popup card.
 */

import {
    CORRIDOR_STALL_TIMEOUT_MS,
    type CorridorPoint,
    type CorridorRect,
    expandCorridorRect,
    isPointInRect,
    type SafeCorridorOptions,
    SafeCorridorTracker,
} from 'src/engine/hoverCorridor';
import type {
    HitTarget,
    InteractionEventMeta,
} from 'src/engine/interactionController';
import { GeoLatLng, geoLatLng } from 'src/geo/latLng';

export { CORRIDOR_STALL_TIMEOUT_MS };

/** Grace period in milliseconds before dismissing an unpinned hover popup on leave. */
export const HOVER_POPUP_CLOSE_DELAY_MS = 380;

/** Dwell threshold in milliseconds before opening a polygon/line popup from empty space. */
export const AREA_OPEN_INTENT_MS = 110;

/** Dwell threshold in milliseconds before a polygon/line may replace an active point popup. */
export const AREA_STEAL_DWELL_MS = 280;

/** Dwell threshold in milliseconds before switching between two polygon/line popups. */
export const AREA_SWITCH_DWELL_MS = 200;

/** Dwell threshold in milliseconds before an adjacent point inside a point corridor steals focus. */
export const POINT_IN_CORRIDOR_SWITCH_MS = 150;

const STALE_OVER_POPUP_TOLERANCE_PX = 4;
const POINT_ANCHOR_REFRESH_RADIUS_PX = 24;
// Caps single-frame jump inside an active area target: accommodates ordinary
// 60 Hz mouse gliding (~40–60 px/frame) across large polygons while rejecting
// single-frame fast exit flicks (~150+ px) before the next rAF hit-test runs.
const AREA_ANCHOR_REFRESH_STEP_PX = 64;

/** Interaction priority tier for hover popups (`point` pins take precedence over `area` polygons/lines). */
export type HoverPopupPriority = 'point' | 'area';

/** Cancellable timer handle returned by {@link HoverPopupHost.scheduleTimer}. */
export interface HoverPopupTimerHandle {
    /** Cancel the pending timer callback on its originating window realm. */
    cancel(): void;
}

/** Normalized target metadata produced by {@link HoverPopupHost.describeTarget}. */
export interface HoverPopupTargetInfo {
    /** Stable identity key for target equality (e.g. `marker:<id>`, `geojson:<key>`). */
    readonly key: string;
    /** Priority tier controlling dwell delays and corridor preemption. */
    readonly priority: HoverPopupPriority;
    /** Geographic anchor coordinate for positioning the popup. */
    readonly coord: GeoLatLng;
}

/** Context passed to {@link HoverPopupHost.openHoverTarget} when opening a hover popup. */
export interface HoverPopupOpenOptions {
    /** Viewport CSS anchor point used to arm the safe corridor. */
    readonly anchorPoint: CorridorPoint | null;
    /** Priority tier of the newly opened popup. */
    readonly priority: HoverPopupPriority;
    /** Stable identity key of the newly opened target. */
    readonly targetKey: string;
}

/** Notification payload passed to {@link HoverPopupController.notifyPopupOpened}. */
export interface HoverPopupOpenedEvent {
    /** Whether the newly opened popup is pinned. */
    readonly pinned: boolean;
    /** Priority tier of the opened popup (preserved even when `pinned === true`). */
    readonly priority: HoverPopupPriority | null;
    /** Stable identity key of the opened target, or `null` when untargeted. */
    readonly targetKey: string | null;
    /** Optional viewport CSS anchor point for arming the safe corridor when unpinned. */
    readonly anchorPoint?: CorridorPoint | null;
    /** Optional initial popup viewport bounding rectangle. */
    readonly popupRect?: CorridorRect | null;
}

/** Host adapter decoupling {@link HoverPopupController} from DOM, Popper, and Obsidian internals. */
export interface HoverPopupHost {
    /** Return `true` when the popup container is currently visible. */
    isPopupVisible(): boolean;
    /** Return the popup's current viewport bounding rectangle, or `null` when hidden/unlaid-out. */
    getPopupRect(): CorridorRect | null;
    /** Return `true` when desktop hover popups are currently permitted to open. */
    isHoverAllowed(): boolean;
    /** Return `true` when unpinned popups should auto-close on leave/unpin (defaults to `true`). */
    isAutoCloseEnabled?(): boolean;
    /** Return the current timestamp in milliseconds (typically `Date.now()`). */
    now(): number;
    /** Schedule a timer on the host's owning window realm and return a cancellable handle. */
    scheduleTimer(callback: () => void, delayMs: number): HoverPopupTimerHandle;
    /** Classify a hit-test target into a hoverable descriptor, or `null` for non-popup targets. */
    describeTarget(target: HitTarget): HoverPopupTargetInfo | null;
    /** Resolve viewport CSS coordinates from event metadata or map projection. */
    resolveViewportPoint(
        coord: GeoLatLng,
        meta?: InteractionEventMeta,
    ): CorridorPoint | null;
    /** Optional inverse projection updating a pending area-dwell coordinate as the pointer glides. */
    unprojectPointer?(pointer: CorridorPoint): GeoLatLng | null;
    /** Mount and display a hover popup for `target` (should subsequently call `notifyPopupOpened`). */
    openHoverTarget(
        target: HitTarget,
        coord: GeoLatLng,
        meta: InteractionEventMeta | undefined,
        opts: HoverPopupOpenOptions,
    ): void;
    /** Dismiss the active popup (`hardClose === true` unmounts; `false` is soft grace dismissal). */
    closePopup(hardClose: boolean): void;
    /** Optional callback notified whenever {@link HoverPopupController.setPinned} updates pinned state. */
    onPinnedChange?(pinned: boolean): void;
}

/** Optional configuration overrides for {@link HoverPopupController}. */
export interface HoverPopupControllerOptions {
    /** Optional geometric/temporal overrides forwarded to {@link SafeCorridorTracker}. */
    readonly corridorOptions?: SafeCorridorOptions;
}

function isFiniteCorridorPoint(
    point: CorridorPoint | null | undefined,
): point is CorridorPoint {
    return Boolean(
        point && Number.isFinite(point.x) && Number.isFinite(point.y),
    );
}

/**
 * Stateful hover-popup choreography controller managing safe-corridor arming,
 * lava-floor immunity, priority-aware switching, dwell intents, on-card
 * immunity, leave-card grace, and camera/canvas cleanup.
 */
export class HoverPopupController {
    private readonly host: HoverPopupHost;
    private readonly corridorTracker: SafeCorridorTracker;

    private pinned = false;
    private pointerOverPopup = false;
    private leaveGraceExpiresAtMs: number | null = null;
    private activePriority: HoverPopupPriority | null = null;
    private activeTargetKey: string | null = null;
    private originAnchor: CorridorPoint | null = null;
    private lastActiveTargetSample: CorridorPoint | null = null;

    private lastHoverTarget: HitTarget = {
        kind: 'none',
        coord: geoLatLng(0, 0),
    };
    private lastHoverMeta: InteractionEventMeta | undefined = undefined;
    private lastHoverKey: string | null = null;

    private hoverCloseTimer: HoverPopupTimerHandle | null = null;
    private corridorStallTimer: HoverPopupTimerHandle | null = null;

    private areaHoverIntentTimer: HoverPopupTimerHandle | null = null;
    private pendingAreaIntentKey: string | null = null;
    private pendingAreaIntentTarget: HitTarget | null = null;
    private pendingAreaIntentCoord: GeoLatLng | null = null;
    private pendingAreaIntentAnchor: CorridorPoint | null = null;

    private pointSwitchTimer: HoverPopupTimerHandle | null = null;
    private pendingPointSwitchKey: string | null = null;
    private pendingPointSwitchTarget: HitTarget | null = null;
    private pendingPointSwitchInfo: HoverPopupTargetInfo | null = null;
    private pendingPointSwitchMeta: InteractionEventMeta | undefined =
        undefined;
    private pendingPointSwitchAnchor: CorridorPoint | null = null;

    /**
     * Create a new {@link HoverPopupController} bound to `host`.
     *
     * @param host Host adapter bridging DOM visibility, timers, projection, and popup mounting.
     * @param options Optional safe-corridor threshold overrides.
     */
    constructor(
        host: HoverPopupHost,
        options: HoverPopupControllerOptions = {},
    ) {
        this.host = host;
        this.corridorTracker = new SafeCorridorTracker(options.corridorOptions);
    }

    /**
     * Return whether the active popup is currently pinned.
     *
     * @returns `true` when pinned.
     */
    public isPinned(): boolean {
        return this.pinned;
    }

    /**
     * Return whether the pointer is currently tracked as resting inside the popup card.
     *
     * @returns `true` while pointer is over the visible popup card.
     */
    public isPointerOverPopup(): boolean {
        return this.pointerOverPopup;
    }

    /**
     * Return whether safe-corridor tracking is currently active (armed or traversing).
     *
     * @returns `true` when corridor tracking is active.
     */
    public isCorridorActive(): boolean {
        return this.corridorTracker.isActive();
    }

    /**
     * Return whether safe-corridor tracking is currently armed on the anchor target.
     *
     * @returns `true` when active and awaiting target departure.
     */
    public isCorridorArmed(): boolean {
        return this.corridorTracker.isArmed();
    }

    /**
     * Return the priority tier of the currently active popup, or `null` when closed.
     *
     * @returns Active {@link HoverPopupPriority} or `null`.
     */
    public getActivePriority(): HoverPopupPriority | null {
        return this.activePriority;
    }

    /**
     * Return the target identity key of the currently active popup, or `null` when closed/untargeted.
     *
     * @returns Active target key or `null`.
     */
    public getActiveTargetKey(): string | null {
        return this.activeTargetKey;
    }

    /**
     * Return whether any hover, corridor-stall, area-dwell, or point-switch timer is currently scheduled.
     *
     * @returns `true` if at least one timer is pending.
     */
    public hasPendingTimers(): boolean {
        return (
            this.hoverCloseTimer !== null ||
            this.corridorStallTimer !== null ||
            this.areaHoverIntentTimer !== null ||
            this.pointSwitchTimer !== null
        );
    }

    /**
     * Return whether competing cluster hover tooltips should be suppressed while
     * a popup is visible and pinned, hovered over, or actively protected by a corridor.
     *
     * @returns `true` when cluster hover tooltips should be suppressed.
     */
    public shouldSuppressClusterTooltip(): boolean {
        return (
            this.host.isPopupVisible() &&
            (this.pinned ||
                this.pointerOverPopup ||
                this.corridorTracker.isActive())
        );
    }

    /**
     * Record that the host mounted and displayed a popup.
     *
     * @param event Opened popup state including pinned flag, priority, target key, and optional anchor/rect.
     */
    public notifyPopupOpened(event: HoverPopupOpenedEvent): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();
        this.corridorTracker.reset();

        this.pinned = event.pinned;
        this.pointerOverPopup = false;
        this.leaveGraceExpiresAtMs = null;
        // Preserve activePriority even when pinned so unpinning retains point-vs-area dwell semantics
        this.activePriority = event.priority;
        this.activeTargetKey = event.targetKey;
        this.originAnchor = isFiniteCorridorPoint(event.anchorPoint)
            ? { x: event.anchorPoint.x, y: event.anchorPoint.y }
            : null;
        this.lastActiveTargetSample = isFiniteCorridorPoint(event.anchorPoint)
            ? { x: event.anchorPoint.x, y: event.anchorPoint.y }
            : null;

        if (!event.pinned && isFiniteCorridorPoint(event.anchorPoint)) {
            const rect = event.popupRect ?? this.host.getPopupRect();
            const shouldArm =
                event.targetKey === null ||
                this.lastHoverKey === event.targetKey;
            this.corridorTracker.start(
                event.anchorPoint,
                rect,
                this.host.now(),
                shouldArm,
            );
            if (!shouldArm) {
                this.scheduleCorridorStallFallback();
            }
        }
    }

    /**
     * Record that the host hid or unmounted the popup.
     *
     * @param hardClose When `true`, cancels all timers including any pending area dwell intent.
     *                  When `false` (soft grace dismissal), preserves an active area dwell intent
     *                  for the currently hovered area so the user's dwell completes.
     */
    public notifyPopupClosed(hardClose: boolean): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearPointSwitchTimer();
        if (
            hardClose ||
            this.pendingAreaIntentKey === null ||
            this.pendingAreaIntentKey !== this.lastHoverKey
        ) {
            this.clearAreaHoverIntentTimer();
        }
        this.corridorTracker.reset();
        // Unconditionally clear pointerOverPopup because hiding a popup suppresses browser mouseleave
        this.pointerOverPopup = false;
        this.leaveGraceExpiresAtMs = null;
        this.pinned = false;
        this.activePriority = null;
        this.activeTargetKey = null;
        this.originAnchor = null;
        this.lastActiveTargetSample = null;
    }

    /**
     * Toggle or explicitly set the pinned state of the active popup.
     *
     * @param nextPinned Target pinned state (`true` pins and cancels timers; `false` schedules leave grace when pointer is outside card).
     */
    public setPinned(nextPinned: boolean): void {
        this.pinned = nextPinned;
        this.host.onPinnedChange?.(nextPinned);
        if (nextPinned) {
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.clearPointSwitchTimer();
            this.corridorTracker.reset();
            this.leaveGraceExpiresAtMs = null;
            this.originAnchor = null;
            this.lastActiveTargetSample = null;
        } else if (
            !this.pointerOverPopup &&
            this.host.isPopupVisible() &&
            this.isAutoCloseEnabled()
        ) {
            this.scheduleHoverPopupClose(false);
        }
    }

    /**
     * Handle `mouseenter` on the popup card container, granting on-card immunity.
     */
    public handlePopupMouseEnter(): void {
        if (!this.host.isPopupVisible()) {
            this.pointerOverPopup = false;
            return;
        }
        this.pointerOverPopup = true;
        this.leaveGraceExpiresAtMs = null;
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();
        this.corridorTracker.reset();
        this.lastActiveTargetSample = null;
    }

    /**
     * Handle `mouseleave` from the popup card container, starting the leave-card grace window.
     */
    public handlePopupMouseLeave(): void {
        this.pointerOverPopup = false;
        this.corridorTracker.reset();
        this.lastActiveTargetSample = null;
        this.clearCorridorStallTimer();
        if (
            !this.pinned &&
            this.host.isPopupVisible() &&
            this.isAutoCloseEnabled()
        ) {
            this.leaveGraceExpiresAtMs =
                this.host.now() + HOVER_POPUP_CLOSE_DELAY_MS;
            this.scheduleHoverPopupClose(true);
        } else {
            this.leaveGraceExpiresAtMs = null;
        }
    }

    /**
     * Process a hover target transition emitted by {@link InteractionController}.
     *
     * @param next Newly hit map target.
     * @param _prev Previously hit map target.
     * @param meta Optional pointer metadata for viewport anchor resolution.
     */
    public handleHoverChange(
        next: HitTarget,
        _prev: HitTarget,
        meta?: InteractionEventMeta,
    ): void {
        this.lastHoverTarget = next;
        this.lastHoverMeta = meta;

        const nextInfo = this.host.describeTarget(next);
        this.lastHoverKey = nextInfo?.key ?? null;

        const popupVisible = this.host.isPopupVisible();
        if (!popupVisible) {
            this.pointerOverPopup = false;
            this.leaveGraceExpiresAtMs = null;
        }

        // On-card immunity and pinned immunity only apply while the popup is actually visible
        if (popupVisible && (this.pinned || this.pointerOverPopup)) {
            return;
        }

        if (!this.host.isHoverAllowed()) {
            this.clearAreaHoverIntentTimer();
            this.clearPointSwitchTimer();
            if (popupVisible && this.isAutoCloseEnabled()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        const pointer = meta
            ? this.host.resolveViewportPoint(meta.coord, meta)
            : null;

        // Staying on or re-entering the active popup's own target keeps the corridor armed without stall timeout
        if (
            popupVisible &&
            nextInfo !== null &&
            nextInfo.key === this.activeTargetKey
        ) {
            this.leaveGraceExpiresAtMs = null;
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.clearPointSwitchTimer();
            if (isFiniteCorridorPoint(pointer)) {
                if (!this.originAnchor) {
                    this.originAnchor = { x: pointer.x, y: pointer.y };
                }
                this.lastActiveTargetSample = { x: pointer.x, y: pointer.y };
                this.corridorTracker.refreshAnchor(
                    pointer,
                    this.host.getPopupRect(),
                    this.host.now(),
                );
            }
            return;
        }

        // Leaving a previously hovered adjacent pin cancels its pending point-switch dwell
        if (
            this.pendingPointSwitchKey !== null &&
            this.pendingPointSwitchKey !== (nextInfo?.key ?? null)
        ) {
            this.clearPointSwitchTimer();
        }

        // Leaving the active target transitions an armed corridor into active traversal
        this.lastActiveTargetSample = null;
        if (
            popupVisible &&
            this.corridorTracker.isActive() &&
            this.corridorTracker.isArmed()
        ) {
            this.corridorTracker.beginTraversal(
                this.host.now(),
                null,
                this.host.getPopupRect(),
            );
        }

        // Safe-Corridor evaluation while traversing from anchor to popup card
        const corridorEval = this.evaluateActiveCorridor(pointer);
        if (corridorEval?.locked) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            if (corridorEval.progressed || this.corridorStallTimer === null) {
                this.scheduleCorridorStallFallback();
            }
            // Any point target inside a locked corridor (point or area): stay traverse-immune, switch after 150 ms dwell
            if (
                nextInfo?.priority === 'point' &&
                nextInfo.key !== this.activeTargetKey
            ) {
                this.schedulePointInCorridorSwitch(
                    next,
                    nextInfo,
                    meta,
                    pointer,
                );
            }
            return;
        }
        if (corridorEval && !corridorEval.locked) {
            this.corridorTracker.reset();
            this.clearCorridorStallTimer();
            this.clearPointSwitchTimer();
        }

        const remainingLeaveGraceMs =
            this.leaveGraceExpiresAtMs !== null
                ? Math.max(0, this.leaveGraceExpiresAtMs - this.host.now())
                : 0;
        if (remainingLeaveGraceMs === 0) {
            this.leaveGraceExpiresAtMs = null;
        }

        // Contract (c) leave-card grace wobble immunity: brief slip off card onto a
        // neighboring pin or polygon must not instantly replace the card before re-entry.
        if (
            popupVisible &&
            remainingLeaveGraceMs > 0 &&
            nextInfo !== null &&
            nextInfo.key !== this.activeTargetKey
        ) {
            if (nextInfo.priority === 'point') {
                this.clearAreaHoverIntentTimer();
                this.schedulePointInCorridorSwitch(
                    next,
                    nextInfo,
                    meta,
                    pointer,
                );
                return;
            }
            this.clearPointSwitchTimer();
            const delayMs = Math.max(
                this.resolveAreaIntentDelayMs(),
                remainingLeaveGraceMs,
            );
            this.scheduleAreaHoverIntent(next, nextInfo, pointer, delayMs);
            if (this.isAutoCloseEnabled()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        if (nextInfo?.priority === 'point') {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.clearCorridorStallTimer();
            this.clearPointSwitchTimer();
            this.openTargetNow(next, nextInfo, meta, pointer);
            return;
        }

        if (nextInfo?.priority === 'area') {
            this.clearPointSwitchTimer();
            const delayMs = this.resolveAreaIntentDelayMs();
            this.scheduleAreaHoverIntent(next, nextInfo, pointer, delayMs);
            if (popupVisible && this.isAutoCloseEnabled()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();
        if (popupVisible && this.isAutoCloseEnabled()) {
            this.scheduleHoverPopupClose(false);
        }
    }

    /**
     * Process viewport-space pointer motion across the map view container.
     *
     * @param pointer Current viewport CSS pixel coordinates.
     */
    public handlePointerMove(pointer: CorridorPoint): void {
        if (!isFiniteCorridorPoint(pointer)) return;

        // Defense-in-depth reconciliation against stale pointerOverPopup flags
        const popupVisible = this.host.isPopupVisible();
        if (!popupVisible) {
            this.pointerOverPopup = false;
            this.leaveGraceExpiresAtMs = null;
        } else if (this.pointerOverPopup) {
            const rect = this.host.getPopupRect();
            if (
                !rect ||
                !isPointInRect(
                    pointer,
                    expandCorridorRect(rect, STALE_OVER_POPUP_TOLERANCE_PX),
                )
            ) {
                this.pointerOverPopup = false;
                if (!this.pinned && this.isAutoCloseEnabled()) {
                    this.scheduleHoverPopupClose(false);
                }
            }
        }

        // Track pointer glide while dwelling inside a pending polygon/line intent
        if (
            this.pendingAreaIntentKey !== null &&
            this.lastHoverKey === this.pendingAreaIntentKey
        ) {
            this.pendingAreaIntentAnchor = pointer;
            const unprojected = this.host.unprojectPointer?.(pointer) ?? null;
            if (unprojected) {
                this.pendingAreaIntentCoord = unprojected;
            }
        }

        if (
            this.pinned ||
            this.pointerOverPopup ||
            !popupVisible ||
            !this.corridorTracker.isActive()
        ) {
            return;
        }

        // While pointer remains on the popup's own anchor target, trust rAF hit-testing
        // as the authority on target departure: refresh anchor inside the local neighborhood
        // and simply return on fast moves without dragging the anchor or starting traversal.
        if (
            this.activeTargetKey !== null &&
            this.lastHoverKey === this.activeTargetKey
        ) {
            const withinNeighborhood =
                this.isWithinAnchorRefreshNeighborhood(pointer);
            this.lastActiveTargetSample = { x: pointer.x, y: pointer.y };
            if (withinNeighborhood) {
                this.corridorTracker.refreshAnchor(
                    pointer,
                    this.host.getPopupRect(),
                    this.host.now(),
                );
                this.clearCorridorStallTimer();
            }
            return;
        }

        if (this.corridorTracker.isArmed()) {
            this.corridorTracker.beginTraversal(
                this.host.now(),
                null,
                this.host.getPopupRect(),
            );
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
        this.clearPointSwitchTimer();
        this.reconcileHoverAfterCorridorUnlock(pointer);
    }

    /**
     * Handle the pointer leaving the map canvas container.
     *
     * @param leavePoint Optional viewport CSS coordinates where the pointer exited the canvas.
     *                   When outside the active corridor (or unknown), resets the corridor and
     *                   stall timer immediately before scheduling the `380 ms` grace close.
     */
    public handleCanvasLeave(leavePoint?: CorridorPoint | null): void {
        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();

        const popupVisible = this.host.isPopupVisible();
        if (!popupVisible) {
            this.pointerOverPopup = false;
            this.corridorTracker.reset();
            this.clearCorridorStallTimer();
            return;
        }

        if (this.pinned || this.pointerOverPopup) {
            return;
        }

        if (this.corridorTracker.isActive()) {
            if (isFiniteCorridorPoint(leavePoint)) {
                if (this.corridorTracker.isArmed()) {
                    this.corridorTracker.beginTraversal(
                        this.host.now(),
                        null,
                        this.host.getPopupRect(),
                    );
                }
                const evalRes = this.evaluateActiveCorridor(leavePoint);
                if (!evalRes?.locked) {
                    this.corridorTracker.reset();
                    this.clearCorridorStallTimer();
                } else if (
                    evalRes.progressed ||
                    this.corridorStallTimer === null
                ) {
                    this.scheduleCorridorStallFallback();
                }
            } else {
                this.corridorTracker.reset();
                this.clearCorridorStallTimer();
            }
        }

        if (this.isAutoCloseEnabled()) {
            this.scheduleHoverPopupClose(false);
        }
    }

    /**
     * Handle map camera `movestart` or `zoomstart` events by clearing stale hover
     * timers/corridors and immediately closing unpinned popups unless the pointer
     * is resting on the card.
     */
    public onCameraMoveStart(): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();
        this.corridorTracker.reset();
        this.leaveGraceExpiresAtMs = null;
        this.originAnchor = null;
        this.lastActiveTargetSample = null;

        if (
            !this.pinned &&
            !this.pointerOverPopup &&
            this.host.isPopupVisible()
        ) {
            this.host.closePopup(true);
        }
    }

    /**
     * Schedule the `380 ms` soft grace dismissal timer for an unpinned hover popup.
     *
     * @param forceReset When `true` (default), resets any existing close timer; when `false`, preserves an already-running timer.
     */
    public scheduleHoverPopupClose(forceReset = true): void {
        if (!forceReset && this.hoverCloseTimer !== null) {
            return;
        }
        this.clearHoverCloseTimer();
        this.hoverCloseTimer = this.host.scheduleTimer(() => {
            this.hoverCloseTimer = null;
            if (
                !this.pinned &&
                !this.pointerOverPopup &&
                this.host.isPopupVisible()
            ) {
                this.host.closePopup(false);
            }
        }, HOVER_POPUP_CLOSE_DELAY_MS);
    }

    /**
     * Cancel every pending timer and reset active corridor state without invoking host close hooks.
     */
    public clearAllTimers(): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.clearPointSwitchTimer();
        this.corridorTracker.reset();
        this.lastActiveTargetSample = null;
    }

    /**
     * Dispose all timers and clear internal controller state during view teardown.
     */
    public dispose(): void {
        this.clearAllTimers();
        this.pointerOverPopup = false;
        this.leaveGraceExpiresAtMs = null;
        this.pinned = false;
        this.activePriority = null;
        this.activeTargetKey = null;
        this.originAnchor = null;
        this.lastActiveTargetSample = null;
        this.lastHoverKey = null;
        this.lastHoverMeta = undefined;
        this.lastHoverTarget = { kind: 'none', coord: geoLatLng(0, 0) };
    }

    private isAutoCloseEnabled(): boolean {
        return this.host.isAutoCloseEnabled
            ? this.host.isAutoCloseEnabled()
            : true;
    }

    private isWithinAnchorRefreshNeighborhood(pointer: CorridorPoint): boolean {
        if (this.activePriority === 'point') {
            const ref = this.originAnchor ?? this.corridorTracker.getAnchor();
            if (!ref) return true;
            const dx = pointer.x - ref.x;
            const dy = pointer.y - ref.y;
            return (
                dx * dx + dy * dy <=
                POINT_ANCHOR_REFRESH_RADIUS_PX * POINT_ANCHOR_REFRESH_RADIUS_PX
            );
        }
        // For area popups, compare each pointer move against the previous pointer
        // sample on the active target so ordinary gliding across a large polygon
        // refreshes the exit anchor while a single-frame fast flick skips refresh
        // and lets the next rAF hit-test evaluate from the pre-flick anchor.
        const ref =
            this.lastActiveTargetSample ??
            this.corridorTracker.getAnchor() ??
            this.originAnchor;
        if (!ref) return true;
        const dx = pointer.x - ref.x;
        const dy = pointer.y - ref.y;
        return (
            dx * dx + dy * dy <=
            AREA_ANCHOR_REFRESH_STEP_PX * AREA_ANCHOR_REFRESH_STEP_PX
        );
    }

    private clearHoverCloseTimer(): void {
        if (this.hoverCloseTimer !== null) {
            this.hoverCloseTimer.cancel();
            this.hoverCloseTimer = null;
        }
    }

    private clearCorridorStallTimer(): void {
        if (this.corridorStallTimer !== null) {
            this.corridorStallTimer.cancel();
            this.corridorStallTimer = null;
        }
    }

    private clearAreaHoverIntentTimer(): void {
        if (this.areaHoverIntentTimer !== null) {
            this.areaHoverIntentTimer.cancel();
            this.areaHoverIntentTimer = null;
        }
        this.pendingAreaIntentKey = null;
        this.pendingAreaIntentTarget = null;
        this.pendingAreaIntentCoord = null;
        this.pendingAreaIntentAnchor = null;
    }

    private clearPointSwitchTimer(): void {
        if (this.pointSwitchTimer !== null) {
            this.pointSwitchTimer.cancel();
            this.pointSwitchTimer = null;
        }
        this.pendingPointSwitchKey = null;
        this.pendingPointSwitchTarget = null;
        this.pendingPointSwitchInfo = null;
        this.pendingPointSwitchMeta = undefined;
        this.pendingPointSwitchAnchor = null;
    }

    private scheduleCorridorStallFallback(): void {
        this.clearCorridorStallTimer();
        this.corridorStallTimer = this.host.scheduleTimer(() => {
            this.corridorStallTimer = null;
            this.corridorTracker.reset();
            this.clearPointSwitchTimer();
            if (
                !this.host.isPopupVisible() ||
                this.pinned ||
                this.pointerOverPopup
            ) {
                return;
            }
            this.reconcileHoverAfterCorridorUnlock();
        }, this.corridorTracker.getStallTimeoutMs());
    }

    private resolveAreaIntentDelayMs(): number {
        if (!this.host.isPopupVisible()) {
            return AREA_OPEN_INTENT_MS;
        }
        return this.activePriority === 'point'
            ? AREA_STEAL_DWELL_MS
            : AREA_SWITCH_DWELL_MS;
    }

    private evaluateActiveCorridor(
        pointer: CorridorPoint | null,
    ): { locked: boolean; progressed: boolean } | null {
        if (
            !this.host.isPopupVisible() ||
            this.pinned ||
            this.pointerOverPopup ||
            !this.corridorTracker.isActive() ||
            !isFiniteCorridorPoint(pointer)
        ) {
            return null;
        }
        const rect = this.host.getPopupRect();
        if (!rect) {
            return null;
        }
        const evaluation = this.corridorTracker.evaluate(
            pointer,
            rect,
            this.host.now(),
        );
        return {
            locked: evaluation.locked,
            progressed: evaluation.progressed,
        };
    }

    private openTargetNow(
        target: HitTarget,
        info: HoverPopupTargetInfo,
        meta: InteractionEventMeta | undefined,
        pointerOverride?: CorridorPoint | null,
    ): void {
        const anchorPoint =
            pointerOverride ?? this.host.resolveViewportPoint(info.coord, meta);
        this.host.openHoverTarget(target, info.coord, meta, {
            anchorPoint,
            priority: info.priority,
            targetKey: info.key,
        });
    }

    private scheduleAreaHoverIntent(
        target: HitTarget,
        info: HoverPopupTargetInfo,
        anchorPoint: CorridorPoint | null,
        delayMs: number,
    ): void {
        if (
            this.pendingAreaIntentKey === info.key &&
            this.areaHoverIntentTimer !== null
        ) {
            this.pendingAreaIntentTarget = target;
            this.pendingAreaIntentCoord = info.coord.clone();
            if (isFiniteCorridorPoint(anchorPoint)) {
                this.pendingAreaIntentAnchor = anchorPoint;
            }
            return;
        }

        this.clearAreaHoverIntentTimer();
        this.pendingAreaIntentKey = info.key;
        this.pendingAreaIntentTarget = target;
        this.pendingAreaIntentCoord = info.coord.clone();
        this.pendingAreaIntentAnchor = isFiniteCorridorPoint(anchorPoint)
            ? anchorPoint
            : null;

        this.areaHoverIntentTimer = this.host.scheduleTimer(() => {
            const settledTarget = this.pendingAreaIntentTarget ?? target;
            const settledCoord = this.pendingAreaIntentCoord ?? info.coord;
            const settledAnchor =
                this.pendingAreaIntentAnchor ??
                (isFiniteCorridorPoint(anchorPoint) ? anchorPoint : null);

            this.areaHoverIntentTimer = null;
            this.pendingAreaIntentKey = null;
            this.pendingAreaIntentTarget = null;
            this.pendingAreaIntentCoord = null;
            this.pendingAreaIntentAnchor = null;

            if (!this.host.isHoverAllowed()) return;
            if (
                this.host.isPopupVisible() &&
                (this.pinned || this.pointerOverPopup)
            ) {
                return;
            }
            if (this.lastHoverKey !== info.key) {
                return;
            }
            this.host.openHoverTarget(
                settledTarget,
                settledCoord,
                this.lastHoverMeta,
                {
                    anchorPoint: settledAnchor,
                    priority: 'area',
                    targetKey: info.key,
                },
            );
        }, delayMs);
    }

    private schedulePointInCorridorSwitch(
        target: HitTarget,
        info: HoverPopupTargetInfo,
        meta: InteractionEventMeta | undefined,
        anchorPoint: CorridorPoint | null,
    ): void {
        if (
            this.pendingPointSwitchKey === info.key &&
            this.pointSwitchTimer !== null
        ) {
            this.pendingPointSwitchTarget = target;
            this.pendingPointSwitchInfo = info;
            this.pendingPointSwitchMeta = meta;
            if (isFiniteCorridorPoint(anchorPoint)) {
                this.pendingPointSwitchAnchor = anchorPoint;
            }
            return;
        }

        this.clearPointSwitchTimer();
        this.pendingPointSwitchKey = info.key;
        this.pendingPointSwitchTarget = target;
        this.pendingPointSwitchInfo = info;
        this.pendingPointSwitchMeta = meta;
        this.pendingPointSwitchAnchor = isFiniteCorridorPoint(anchorPoint)
            ? anchorPoint
            : null;

        this.pointSwitchTimer = this.host.scheduleTimer(() => {
            const settledTarget = this.pendingPointSwitchTarget ?? target;
            const settledInfo = this.pendingPointSwitchInfo ?? info;
            const settledMeta = this.pendingPointSwitchMeta ?? meta;
            const settledAnchor =
                this.pendingPointSwitchAnchor ??
                (isFiniteCorridorPoint(anchorPoint) ? anchorPoint : null);

            this.pointSwitchTimer = null;
            this.pendingPointSwitchKey = null;
            this.pendingPointSwitchTarget = null;
            this.pendingPointSwitchInfo = null;
            this.pendingPointSwitchMeta = undefined;
            this.pendingPointSwitchAnchor = null;

            if (!this.host.isHoverAllowed()) return;
            if (
                this.host.isPopupVisible() &&
                (this.pinned || this.pointerOverPopup)
            ) {
                return;
            }
            if (this.lastHoverKey !== settledInfo.key) {
                return;
            }
            this.corridorTracker.reset();
            this.clearCorridorStallTimer();
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.openTargetNow(
                settledTarget,
                settledInfo,
                settledMeta,
                settledAnchor,
            );
        }, POINT_IN_CORRIDOR_SWITCH_MS);
    }

    private reconcileHoverAfterCorridorUnlock(
        pointer?: CorridorPoint | null,
    ): void {
        const currentTarget = this.lastHoverTarget;
        const currentInfo = this.host.describeTarget(currentTarget);
        if (currentInfo !== null && currentInfo.key === this.activeTargetKey) {
            if (this.host.isPopupVisible() && !this.pinned) {
                const anchor = isFiniteCorridorPoint(pointer)
                    ? pointer
                    : this.host.resolveViewportPoint(
                          currentInfo.coord,
                          this.lastHoverMeta,
                      );
                if (isFiniteCorridorPoint(anchor)) {
                    this.lastActiveTargetSample = {
                        x: anchor.x,
                        y: anchor.y,
                    };
                    this.corridorTracker.refreshAnchor(
                        anchor,
                        this.host.getPopupRect(),
                        this.host.now(),
                    );
                }
            }
            this.clearCorridorStallTimer();
            return;
        }
        if (currentInfo?.priority === 'point' && this.host.isHoverAllowed()) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.clearPointSwitchTimer();
            this.openTargetNow(
                currentTarget,
                currentInfo,
                this.lastHoverMeta,
                pointer,
            );
            return;
        }
        if (currentInfo?.priority === 'area' && this.host.isHoverAllowed()) {
            const delayMs = this.resolveAreaIntentDelayMs();
            const anchor =
                pointer ??
                this.host.resolveViewportPoint(
                    currentInfo.coord,
                    this.lastHoverMeta,
                );
            this.scheduleAreaHoverIntent(
                currentTarget,
                currentInfo,
                anchor,
                delayMs,
            );
            if (this.host.isPopupVisible() && this.isAutoCloseEnabled()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }
        if (this.host.isPopupVisible() && this.isAutoCloseEnabled()) {
            this.scheduleHoverPopupClose(false);
        }
    }
}
