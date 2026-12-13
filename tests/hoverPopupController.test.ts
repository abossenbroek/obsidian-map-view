import type { CorridorPoint, CorridorRect } from 'src/engine/hoverCorridor';
import {
    AREA_OPEN_INTENT_MS,
    AREA_STEAL_DWELL_MS,
    AREA_SWITCH_DWELL_MS,
    CORRIDOR_STALL_TIMEOUT_MS,
    HOVER_POPUP_CLOSE_DELAY_MS,
    HoverPopupController,
    type HoverPopupHost,
    type HoverPopupOpenOptions,
    type HoverPopupPriority,
    POINT_IN_CORRIDOR_SWITCH_MS,
} from 'src/engine/hoverPopupController';
import type {
    HitTarget,
    InteractionEventMeta,
} from 'src/engine/interactionController';
import { GeoLatLng, geoLatLng } from 'src/geo/latLng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

interface MockPopupHarness {
    controller: HoverPopupController;
    host: HoverPopupHost;
    state: {
        visible: boolean;
        pinned: boolean;
        activeKey: string | null;
        activePriority: HoverPopupPriority | null;
        popupRect: CorridorRect;
        hoverAllowed: boolean;
        openCalls: Array<{
            key: string;
            priority: HoverPopupPriority;
            coord: GeoLatLng;
        }>;
        closeCalls: Array<{ hardClose: boolean }>;
    };
}

function createHarness(
    popupRect: CorridorRect = {
        left: 260,
        top: 180,
        right: 540,
        bottom: 340,
    },
): MockPopupHarness {
    const state: MockPopupHarness['state'] = {
        visible: false,
        pinned: false,
        activeKey: null,
        activePriority: null,
        popupRect,
        hoverAllowed: true,
        openCalls: [],
        closeCalls: [],
    };

    const controllerRef: { current: HoverPopupController | null } = {
        current: null,
    };

    const host: HoverPopupHost = {
        isPopupVisible: () => state.visible,
        getPopupRect: () => (state.visible ? state.popupRect : null),
        isHoverAllowed: () => state.hoverAllowed,
        isAutoCloseEnabled: () => true,
        now: () => Date.now(),
        scheduleTimer: (cb, delayMs) => {
            const id = setTimeout(cb, delayMs);
            return { cancel: () => clearTimeout(id) };
        },
        describeTarget: (target) => {
            if (target.kind === 'marker') {
                return {
                    key: `marker:${target.markerId}`,
                    priority: 'point',
                    coord: target.coord,
                };
            }
            if (target.kind === 'geojson-feature') {
                const isPoint = target.layerId === 'mv-geo-points-symbols';
                return {
                    key: `geojson:${target.featureKey}`,
                    priority: isPoint ? 'point' : 'area',
                    coord: target.coord,
                };
            }
            return null;
        },
        resolveViewportPoint: (_coord, meta) => {
            const orig = meta?.originalEvent as
                | { clientX?: number; clientY?: number }
                | undefined;
            if (
                orig &&
                typeof orig.clientX === 'number' &&
                typeof orig.clientY === 'number'
            ) {
                return { x: orig.clientX, y: orig.clientY };
            }
            return meta?.point ? { x: meta.point.x, y: meta.point.y } : null;
        },
        openHoverTarget: (
            _target: HitTarget,
            coord: GeoLatLng,
            _meta: InteractionEventMeta | undefined,
            opts: HoverPopupOpenOptions,
        ) => {
            if (state.visible) {
                state.visible = false;
                state.pinned = false;
                state.activeKey = null;
                state.activePriority = null;
                controllerRef.current?.notifyPopupClosed(true);
            }
            state.visible = true;
            state.pinned = false;
            state.activeKey = opts.targetKey;
            state.activePriority = opts.priority;
            state.openCalls.push({
                key: opts.targetKey,
                priority: opts.priority,
                coord,
            });
            controllerRef.current?.notifyPopupOpened({
                pinned: false,
                priority: opts.priority,
                targetKey: opts.targetKey,
                anchorPoint: opts.anchorPoint,
                popupRect: state.popupRect,
            });
        },
        closePopup: (hardClose: boolean) => {
            state.visible = false;
            state.pinned = false;
            state.activeKey = null;
            state.activePriority = null;
            state.closeCalls.push({ hardClose });
            controllerRef.current?.notifyPopupClosed(hardClose);
        },
        onPinnedChange: (pinned: boolean) => {
            state.pinned = pinned;
        },
    };

    const controller = new HoverPopupController(host);
    controllerRef.current = controller;
    return { controller, host, state };
}

function makeMeta(x: number, y: number): InteractionEventMeta {
    return {
        point: { x, y },
        coord: geoLatLng(-26.52, 29.15),
        originalEvent: { clientX: x, clientY: y } as MouseEvent,
    };
}

const PIN_A: HitTarget = {
    kind: 'marker',
    markerId: 'pin-a',
    coord: geoLatLng(-26.52, 29.15),
};
const PIN_B: HitTarget = {
    kind: 'marker',
    markerId: 'pin-b',
    coord: geoLatLng(-26.521, 29.152),
};
const POLY_P: HitTarget = {
    kind: 'geojson-feature',
    featureKey: 'poly-p',
    layerId: 'mv-geo-polys-fill',
    coord: geoLatLng(-26.52, 29.15),
};
const POLY_Q: HitTarget = {
    kind: 'geojson-feature',
    featureKey: 'poly-q',
    layerId: 'mv-geo-polys-fill',
    coord: geoLatLng(-26.522, 29.155),
};
const NONE_TARGET: HitTarget = {
    kind: 'none',
    coord: geoLatLng(-26.55, 29.15),
};

describe('HoverPopupController (unified choreography state machine)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-13T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('exports the canonical timing constants', () => {
        expect(HOVER_POPUP_CLOSE_DELAY_MS).toBe(380);
        expect(AREA_OPEN_INTENT_MS).toBe(110);
        expect(AREA_STEAL_DWELL_MS).toBe(280);
        expect(AREA_SWITCH_DWELL_MS).toBe(200);
        expect(POINT_IN_CORRIDOR_SWITCH_MS).toBe(150);
        expect(CORRIDOR_STALL_TIMEOUT_MS).toBe(1200);
    });

    it('P0-1: unconditionally resets isPointerOverPopup on close and reconciles stale state on hover/pointermove', () => {
        const { controller, host, state } = createHarness();

        // Hover Pin A -> enter card -> click Close (×) without browser mouseleave
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 360));
        expect(state.visible).toBe(true);
        controller.handlePopupMouseEnter();
        expect(controller.isPointerOverPopup()).toBe(true);

        host.closePopup(true);
        expect(state.visible).toBe(false);
        expect(controller.isPointerOverPopup()).toBe(false);

        // Immediately hovering Pin A again opens cleanly without getting deadlocked
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 360));
        expect(state.visible).toBe(true);
        expect(state.openCalls).toHaveLength(2);

        // Defense-in-depth: pointermove > 4 px outside popupRect reconciles stale pointerOverPopup
        controller.handlePopupMouseEnter();
        expect(controller.isPointerOverPopup()).toBe(true);
        // Right edge is 540 -> 543 is within 4 px tolerance
        controller.handlePointerMove({ x: 543, y: 260 });
        expect(controller.isPointerOverPopup()).toBe(true);
        // 546 is > 4 px outside -> reconciles false and schedules 380 ms close
        controller.handlePointerMove({ x: 546, y: 260 });
        expect(controller.isPointerOverPopup()).toBe(false);
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 10);
        expect(state.visible).toBe(false);
    });

    it('P0-2: keeps corridor armed with zero stall while resting on pin for 2000 ms, then locks traverse cleanly', () => {
        const { controller, state } = createHarness();

        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(state.visible).toBe(true);
        expect(controller.isCorridorActive()).toBe(true);
        expect(controller.isCorridorArmed()).toBe(true);
        expect(controller.hasPendingTimers()).toBe(false);

        // Rest motionless on pin for 2000 ms (> 1200 ms stall timeout) + small micro-wiggle
        vi.advanceTimersByTime(1500);
        controller.handlePointerMove({ x: 403, y: 378 });
        vi.advanceTimersByTime(500);
        expect(state.visible).toBe(true);
        expect(controller.isCorridorArmed()).toBe(true);
        expect(controller.hasPendingTimers()).toBe(false);

        // Leave pin into lava-floor polygon inside corridor -> begins traversal and stays locked
        controller.handleHoverChange(POLY_P, PIN_A, makeMeta(420, 355));
        expect(controller.isCorridorArmed()).toBe(false);
        expect(controller.isCorridorActive()).toBe(true);
        vi.advanceTimersByTime(500);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');

        // Enter popup card -> cancels stall timer cleanly
        controller.handlePopupMouseEnter();
        vi.advanceTimersByTime(2000);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');
    });

    it('P0-2b: does not drag corridor anchor on a single-frame fast flick away from pin before rAF hover update', () => {
        const { controller, state } = createHarness();

        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(controller.isCorridorArmed()).toBe(true);

        // Sudden 180 px downward flick away from popup while lastHoverKey is still PIN_A:
        // does NOT drag anchor and awaits authoritative rAF hover-change
        controller.handlePointerMove({ x: 400, y: 560 });
        expect(controller.isCorridorArmed()).toBe(true);

        // Next rAF delivers NONE_TARGET -> evaluates against original (400, 380) anchor, unlocks, and closes in 380 ms
        controller.handleHoverChange(NONE_TARGET, PIN_A, makeMeta(400, 560));
        expect(controller.isCorridorActive()).toBe(false);
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 10);
        expect(state.visible).toBe(false);
    });

    it('P1-1: fast 40 px movement inside an active polygon away from card keeps popup open without false close', () => {
        const { controller, state } = createHarness();

        // Dwell on Polygon P at (400, 380) so polygon popup opens with armed corridor
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(400, 380));
        vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 10);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(controller.isCorridorArmed()).toBe(true);

        // Fast 40 px downward step INSIDE Polygon P with NO hover-change
        controller.handlePointerMove({ x: 400, y: 420 });
        vi.advanceTimersByTime(1000);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(controller.isCorridorActive()).toBe(true);
    });

    it('P1-A: multi-step ~41 px gliding inside a large polygon refreshes the corridor anchor and recovers after a single large jump', () => {
        // 1. Ordinary ~41 px steps from (400, 380) to (600, 400) inside POLY_P, then exit toward card
        const { controller, state } = createHarness();

        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(400, 380));
        vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 10);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(controller.isCorridorArmed()).toBe(true);

        const glideSteps: readonly CorridorPoint[] = [
            { x: 441, y: 384 },
            { x: 482, y: 388 },
            { x: 523, y: 392 },
            { x: 564, y: 396 },
            { x: 600, y: 400 },
        ];
        for (const pt of glideSteps) {
            controller.handlePointerMove(pt);
        }
        expect(controller.isCorridorArmed()).toBe(true);

        // Exit POLY_P heading toward popup card {260..540, 180..340}:
        // (590, 388) is ~70 px from card (> 40 + 28 retreat ceiling from original anchor (400, 380))
        // and strictly outside the old (400, 380) hull, so this ONLY stays locked if the anchor followed to (600, 400).
        controller.handleHoverChange(NONE_TARGET, POLY_P, makeMeta(590, 388));
        expect(controller.isCorridorActive()).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(controller.isCorridorActive()).toBe(true);

        // Continue along the refreshed corridor (> 18 px from (600, 400), strictly inside hull)
        controller.handlePointerMove({ x: 568, y: 368 });
        expect(controller.isCorridorActive()).toBe(true);
        expect(state.visible).toBe(true);

        // 2. Single 90 px jump (> 64 px cap) inside POLY_P followed by ordinary steps still catches up via lastActiveTargetSample
        const recovery = createHarness();
        recovery.controller.handleHoverChange(
            POLY_P,
            NONE_TARGET,
            makeMeta(400, 380),
        );
        vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 10);
        expect(recovery.state.visible).toBe(true);

        // One fast 90 px jump inside POLY_P skips refresh on that frame, then ordinary moves catch up
        recovery.controller.handlePointerMove({ x: 490, y: 388 });
        recovery.controller.handlePointerMove({ x: 525, y: 392 });
        recovery.controller.handlePointerMove({ x: 565, y: 396 });
        recovery.controller.handlePointerMove({ x: 600, y: 400 });
        recovery.controller.handleHoverChange(
            NONE_TARGET,
            POLY_P,
            makeMeta(588, 386),
        );
        expect(recovery.controller.isCorridorActive()).toBe(true);
        vi.advanceTimersByTime(1000);
        expect(recovery.state.visible).toBe(true);
        expect(recovery.state.activeKey).toBe('geojson:poly-p');
        expect(recovery.controller.isCorridorActive()).toBe(true);
    });

    it('P1-1: preserves pending areaHoverIntentTimer across soft grace close when still hovering target area', () => {
        const { controller, state } = createHarness();

        // Hover Pin A -> move off to empty space (starts 380 ms close timer)
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        controller.handleHoverChange(NONE_TARGET, PIN_A, makeMeta(400, 520));
        expect(state.visible).toBe(true);

        // After 250 ms of the 380 ms close grace (130 ms left), pointer enters Polygon P
        // -> schedules AREA_STEAL_DWELL_MS (280 ms) intent while keeping existing 130 ms close timer
        vi.advanceTimersByTime(250);
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(400, 520));

        // 140 ms later (t=390 ms): soft grace close fires for Pin A, MUST NOT cancel Polygon P intent!
        vi.advanceTimersByTime(140);
        expect(state.visible).toBe(false);
        expect(state.closeCalls[0]?.hardClose).toBe(false);

        // 150 ms later (total 290 ms on Polygon P >= 280 ms): Polygon P opens!
        vi.advanceTimersByTime(150);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(state.activePriority).toBe('area');
    });

    it('P1-3: keeps both area and point corridors traverse-immune across pins and switches after 150 ms dwell', () => {
        const { controller, state } = createHarness();

        // 1. Open area popup (Polygon P) after 110 ms dwell
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(400, 380));
        vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 5);
        expect(state.visible).toBe(true);
        expect(state.activePriority).toBe('area');

        // Fast traverse from Polygon P across Pin A inside Polygon P's corridor (< 150 ms) stays locked
        controller.handleHoverChange(PIN_A, POLY_P, makeMeta(410, 355));
        vi.advanceTimersByTime(80);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(state.activePriority).toBe('area');

        // Intentionally dwelling on Pin A for 150 ms switches cleanly to Pin A
        vi.advanceTimersByTime(POINT_IN_CORRIDOR_SWITCH_MS - 70);
        expect(state.activeKey).toBe('marker:pin-a');
        expect(state.activePriority).toBe('point');

        // 2. Pin A is open; fast traverse across adjacent Pin B inside Pin A's corridor (< 150 ms)
        controller.handleHoverChange(PIN_B, PIN_A, makeMeta(430, 350));
        vi.advanceTimersByTime(80);
        expect(state.activeKey).toBe('marker:pin-a'); // Still immune during traverse!

        // Leaving Pin B onto polygon inside corridor cancels Pin B switch intent
        controller.handleHoverChange(POLY_P, PIN_B, makeMeta(440, 345));
        vi.advanceTimersByTime(120);
        expect(state.activeKey).toBe('marker:pin-a');

        // 3. Intentionally stopping on Pin B inside Pin A's corridor switches at 150 ms (not 1200 ms)
        controller.handleHoverChange(PIN_B, POLY_P, makeMeta(430, 350));
        vi.advanceTimersByTime(POINT_IN_CORRIDOR_SWITCH_MS - 10);
        expect(state.activeKey).toBe('marker:pin-a');
        vi.advanceTimersByTime(15);
        expect(state.activeKey).toBe('marker:pin-b');
        expect(state.activePriority).toBe('point');
    });

    it('P1-2 (Contract c): leave-card grace wobble onto neighboring pin or polygon does not replace card before re-entry', () => {
        const { controller, state } = createHarness();

        // 1. Hover Pin A -> enter card -> wobble off card onto PIN_B for 100 ms -> re-enter card
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(state.activeKey).toBe('marker:pin-a');
        controller.handlePopupMouseEnter();

        controller.handlePopupMouseLeave();
        controller.handleHoverChange(PIN_B, NONE_TARGET, makeMeta(544, 260));
        vi.advanceTimersByTime(100);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');

        // Re-entering card rescues Pin A and cancels both point-switch and close timers
        controller.handlePopupMouseEnter();
        vi.advanceTimersByTime(500);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');

        // 2. Wobble off card onto Polygon P for 330 ms (> AREA_STEAL_DWELL_MS=280 ms, < 380 ms leave grace)
        // -> ONLY holds Pin A because remainingLeaveGraceMs extends the polygon dwell to 380 ms
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(544, 260));
        vi.advanceTimersByTime(330);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');

        controller.handlePopupMouseEnter();
        vi.advanceTimersByTime(500);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-a');

        // 3. Intentionally staying on PIN_B for >= 150 ms switches cleanly to PIN_B
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(PIN_B, NONE_TARGET, makeMeta(544, 260));
        vi.advanceTimersByTime(POINT_IN_CORRIDOR_SWITCH_MS + 10);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('marker:pin-b');

        // 4. Open popup belongs to a polygon (POLY_P, AREA_SWITCH_DWELL_MS=200 ms):
        // leave card -> wobble onto POLY_Q for 300 ms (> 200 ms, < 380 ms) -> re-enter card rescues POLY_P
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(120, 500));
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 20);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        expect(state.activePriority).toBe('area');

        controller.handlePopupMouseEnter();
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(POLY_Q, POLY_P, makeMeta(544, 260));
        vi.advanceTimersByTime(300);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');

        controller.handlePopupMouseEnter();
        vi.advanceTimersByTime(500);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');

        // 5. Staying on POLY_Q past the 380 ms leave grace opens POLY_Q cleanly
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(POLY_Q, POLY_P, makeMeta(544, 260));
        vi.advanceTimersByTime(330);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');
        vi.advanceTimersByTime(60);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-q');
        expect(state.activePriority).toBe('area');
    });

    it('onCameraMoveStart closes unpinned hover popups and clears timers while preserving pinned and card-hovered popups', () => {
        const { controller, state } = createHarness();

        // 1. Unpinned hover popup with pointer outside card -> closes immediately on movestart
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(state.visible).toBe(true);
        controller.onCameraMoveStart();
        expect(state.visible).toBe(false);
        expect(controller.hasPendingTimers()).toBe(false);
        expect(controller.isCorridorActive()).toBe(false);

        // 2. Pinned popup -> stays open across movestart
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        controller.setPinned(true);
        controller.onCameraMoveStart();
        expect(state.visible).toBe(true);
        expect(controller.isPinned()).toBe(true);

        // 3. Unpinned popup while pointer is on card -> stays open across movestart
        controller.handlePopupMouseEnter();
        controller.setPinned(false);
        controller.onCameraMoveStart();
        expect(state.visible).toBe(true);
    });

    it('P2-1 & P2-2: suppresses cluster tooltips when active and cleans corridor on out-of-corridor canvas leave', () => {
        const { controller, state } = createHarness();

        expect(controller.shouldSuppressClusterTooltip()).toBe(false);

        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(controller.shouldSuppressClusterTooltip()).toBe(true);

        // Canvas leave with leavePoint INSIDE corridor (heading into popup card) preserves corridor
        controller.handleCanvasLeave({ x: 400, y: 345 } as CorridorPoint);
        expect(controller.isCorridorActive()).toBe(true);
        expect(controller.shouldSuppressClusterTooltip()).toBe(true);

        // Canvas leave with leavePoint OUTSIDE corridor resets corridor immediately before 380 ms grace
        controller.handleCanvasLeave({ x: 10, y: 780 } as CorridorPoint);
        expect(controller.isCorridorActive()).toBe(false);
        expect(controller.shouldSuppressClusterTooltip()).toBe(false);
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 10);
        expect(state.visible).toBe(false);
    });

    it('P2-5: preserves point priority while pinned so unpinning retains AREA_STEAL_DWELL_MS (280 ms)', () => {
        const { controller, state } = createHarness();

        // Simulate click-opening a pinned point popup
        state.visible = true;
        state.pinned = true;
        state.activeKey = 'marker:pin-a';
        state.activePriority = 'point';
        controller.notifyPopupOpened({
            pinned: true,
            priority: 'point',
            targetKey: 'marker:pin-a',
            anchorPoint: null,
            popupRect: state.popupRect,
        });
        expect(controller.getActivePriority()).toBe('point');

        // Unpin while pointer is outside card (no leave-card grace active), then hover Polygon P
        controller.setPinned(false);
        expect(controller.getActivePriority()).toBe('point');
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(120, 500));

        // At 210 ms (> AREA_SWITCH_DWELL_MS=200, < AREA_STEAL_DWELL_MS=280): Polygon P must NOT steal yet!
        vi.advanceTimersByTime(AREA_SWITCH_DWELL_MS + 10);
        expect(state.activeKey).toBe('marker:pin-a');

        // At 290 ms (>= AREA_STEAL_DWELL_MS=280): Polygon P opens!
        vi.advanceTimersByTime(80);
        expect(state.activeKey).toBe('geojson:poly-p');
    });

    it('Round-2 P1a: single-frame fast flick off an area popup does NOT drag the corridor anchor outside the polygon', () => {
        const { controller, state } = createHarness();

        // Dwell on Polygon P at (400, 380) so polygon popup opens with armed corridor
        controller.handleHoverChange(POLY_P, NONE_TARGET, makeMeta(400, 380));
        vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 10);
        expect(state.visible).toBe(true);
        expect(state.activeKey).toBe('geojson:poly-p');

        // Smooth small glide inside Polygon P refreshes anchor cleanly
        controller.handlePointerMove({ x: 408, y: 384 });
        expect(controller.isCorridorActive()).toBe(true);

        // Single-frame fast flick 180 px downward BEFORE rAF hover update fires:
        // does NOT drag anchor to (408, 564) and awaits authoritative rAF hover-change
        controller.handlePointerMove({ x: 408, y: 564 });
        expect(controller.isCorridorArmed()).toBe(true);

        // Next rAF delivers NONE_TARGET -> evaluates against (408, 384), unlocks immediately, and closes in 380 ms
        controller.handleHoverChange(NONE_TARGET, POLY_P, makeMeta(408, 564));
        expect(controller.isCorridorActive()).toBe(false);
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 20);
        expect(state.visible).toBe(false);
    });

    it('Round-2 P1b: unpinned click-opened point popup initializes originAnchor on re-hover so fast flick cannot drag corridor', () => {
        const { controller, state } = createHarness();

        // Click-opened pinned point popup (anchorPoint: null)
        state.visible = true;
        state.pinned = true;
        state.activeKey = 'marker:pin-a';
        state.activePriority = 'point';
        controller.notifyPopupOpened({
            pinned: true,
            priority: 'point',
            targetKey: 'marker:pin-a',
            anchorPoint: null,
            popupRect: state.popupRect,
        });

        // Unpin on card, leave card, and re-hover Pin A within 380 ms
        controller.handlePopupMouseEnter();
        controller.setPinned(false);
        controller.handlePopupMouseLeave();
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(controller.isCorridorActive()).toBe(true);

        // Single-frame fast flick 160 px away from Pin A before rAF updates lastHoverKey:
        // does NOT drag anchor to (400, 540)
        controller.handlePointerMove({ x: 400, y: 540 });
        expect(controller.isCorridorArmed()).toBe(true);

        // Next rAF delivers NONE_TARGET -> unlocks immediately and closes in 380 ms
        controller.handleHoverChange(NONE_TARGET, PIN_A, makeMeta(400, 540));
        expect(controller.isCorridorActive()).toBe(false);
        vi.advanceTimersByTime(HOVER_POPUP_CLOSE_DELAY_MS + 20);
        expect(state.visible).toBe(false);
    });

    it('Round-3 P2: clears stale originAnchor on pin + camera move so re-hovering at new viewport coords stays armed', () => {
        const { controller, state } = createHarness();

        // Hover-open Pin A at old viewport coords (400, 380)
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(400, 380));
        expect(state.visible).toBe(true);

        // Pin card, pan map so Pin A now lives at (620, 420), then unpin & leave card
        controller.handlePopupMouseEnter();
        controller.setPinned(true);
        controller.onCameraMoveStart();
        state.popupRect = { left: 500, top: 260, right: 740, bottom: 390 };
        controller.setPinned(false);
        controller.handlePopupMouseLeave();

        // Re-hover Pin A at its new viewport coordinates (620, 420)
        controller.handleHoverChange(PIN_A, NONE_TARGET, makeMeta(620, 420));
        expect(controller.isCorridorActive()).toBe(true);

        // Small 4 px wiggle on Pin A at new coords must keep corridor armed (not stalled/unlocked)
        controller.handlePointerMove({ x: 624, y: 420 });
        vi.advanceTimersByTime(CORRIDOR_STALL_TIMEOUT_MS + 300);
        expect(state.visible).toBe(true);
        expect(controller.isCorridorActive()).toBe(true);
    });
});
