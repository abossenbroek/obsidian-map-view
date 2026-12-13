import {
    type CorridorEvaluationReason,
    type CorridorPoint,
    type CorridorRect,
    DEFAULT_CORRIDOR_BUFFER_PX,
    expandCorridorRect,
    isPointInRect,
    normalizeCorridorRect,
    SafeCorridorTracker,
} from 'src/engine/hoverCorridor';
import {
    AREA_OPEN_INTENT_MS,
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

const FUZZ_SEED = 0x5eed_c0de;
const SUITE2_SEED = (FUZZ_SEED ^ 0x1337_beef) >>> 0;
const SUITE3_SEED = (FUZZ_SEED ^ 0x9e37_79b9) >>> 0;

const VALID_REASONS = new Set<CorridorEvaluationReason>([
    'inactive',
    'invalid-geometry',
    'stalled',
    'inside-popup',
    'inside-popup-buffer',
    'inside-anchor',
    'inside-corridor',
    'retreated',
    'outside-corridor',
]);

function createMulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function randRange(rng: () => number, min: number, max: number): number {
    return min + rng() * (max - min);
}

function randInt(rng: () => number, min: number, max: number): number {
    return Math.floor(randRange(rng, min, max + 1));
}

function isFiniteRect(rect: CorridorRect): boolean {
    return (
        Number.isFinite(rect.left) &&
        Number.isFinite(rect.top) &&
        Number.isFinite(rect.right) &&
        Number.isFinite(rect.bottom)
    );
}

function makeAdversarialRect(rng: () => number, mode: number): CorridorRect {
    switch (mode) {
        case 0: {
            // Normal popup rect
            const left = randRange(rng, 50, 800);
            const top = randRange(rng, 50, 500);
            return {
                left,
                top,
                right: left + randRange(rng, 80, 360),
                bottom: top + randRange(rng, 60, 260),
            };
        }
        case 1: {
            // Inverted rect (left > right, top > bottom)
            const a = randRange(rng, 100, 700);
            const b = randRange(rng, 100, 700);
            return {
                left: Math.max(a, b),
                top: Math.max(a, b),
                right: Math.min(a, b),
                bottom: Math.min(a, b),
            };
        }
        case 2: {
            // Zero-area collapsed rect
            const x = randRange(rng, -500, 1500);
            const y = randRange(rng, -500, 1500);
            return { left: x, top: y, right: x, bottom: y };
        }
        case 3: {
            // Huge coordinates ±1e6
            const cx = randRange(rng, -1e6, 1e6);
            const cy = randRange(rng, -1e6, 1e6);
            return {
                left: cx - 200,
                top: cy - 150,
                right: cx + 200,
                bottom: cy + 150,
            };
        }
        default: {
            // Non-finite adversarial inputs (NaN / Infinity)
            const bad = rng() < 0.5 ? Number.NaN : Number.POSITIVE_INFINITY;
            return { left: bad, top: 100, right: 300, bottom: 200 };
        }
    }
}

interface FuzzHarnessState {
    visible: boolean;
    pinned: boolean;
    activeKey: string | null;
    activePriority: HoverPopupPriority | null;
    popupRect: CorridorRect;
    hoverAllowed: boolean;
    strayTimerCallsAfterDispose: number;
    disposed: boolean;
    leaveGraceUntilMs: number;
}

function createFuzzControllerHarness(
    initialRect: CorridorRect = {
        left: 260,
        top: 180,
        right: 540,
        bottom: 340,
    },
): {
    controller: HoverPopupController;
    state: FuzzHarnessState;
} {
    const state: FuzzHarnessState = {
        visible: false,
        pinned: false,
        activeKey: null,
        activePriority: null,
        popupRect: initialRect,
        hoverAllowed: true,
        strayTimerCallsAfterDispose: 0,
        disposed: false,
        leaveGraceUntilMs: 0,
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
            const id = setTimeout(() => {
                if (state.disposed) {
                    state.strayTimerCallsAfterDispose++;
                }
                cb();
            }, delayMs);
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
                return {
                    key: `geojson:${target.featureKey}`,
                    priority: 'area',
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
        unprojectPointer: (pointer) =>
            geoLatLng(-26.52 + pointer.y * 1e-5, 29.15 + pointer.x * 1e-5),
        openHoverTarget: (
            _target: HitTarget,
            _coord: GeoLatLng,
            _meta: InteractionEventMeta | undefined,
            opts: HoverPopupOpenOptions,
        ) => {
            if (state.visible) {
                state.visible = false;
                state.pinned = false;
                state.activeKey = null;
                state.activePriority = null;
                state.leaveGraceUntilMs = 0;
                controllerRef.current?.notifyPopupClosed(true);
            }
            state.visible = true;
            state.pinned = false;
            state.activeKey = opts.targetKey;
            state.activePriority = opts.priority;
            state.leaveGraceUntilMs = 0;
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
            state.leaveGraceUntilMs = 0;
            controllerRef.current?.notifyPopupClosed(hardClose);
        },
        onPinnedChange: (pinned: boolean) => {
            state.pinned = pinned;
            if (pinned) {
                state.leaveGraceUntilMs = 0;
            }
        },
    };

    const controller = new HoverPopupController(host);
    controllerRef.current = controller;
    return { controller, state };
}

function makeMeta(x: number, y: number): InteractionEventMeta {
    return {
        point: { x, y },
        coord: geoLatLng(-26.52, 29.15),
        originalEvent: { clientX: x, clientY: y } as MouseEvent,
    };
}

function targetKeyFor(target: HitTarget): string | null {
    if (target.kind === 'marker') return `marker:${target.markerId}`;
    if (target.kind === 'geojson-feature')
        return `geojson:${target.featureKey}`;
    return null;
}

const TARGETS: readonly HitTarget[] = [
    { kind: 'marker', markerId: 'pin-a', coord: geoLatLng(-26.52, 29.15) },
    { kind: 'marker', markerId: 'pin-b', coord: geoLatLng(-26.521, 29.153) },
    {
        kind: 'geojson-feature',
        featureKey: 'poly-p',
        layerId: 'mv-geo-polys-fill',
        coord: geoLatLng(-26.522, 29.148),
    },
    {
        kind: 'geojson-feature',
        featureKey: 'poly-q',
        layerId: 'mv-geo-polys-fill',
        coord: geoLatLng(-26.518, 29.156),
    },
    { kind: 'none', coord: geoLatLng(-26.55, 29.15) },
];

describe('Deterministic Seeded Adversarial Fuzzer (SafeCorridorTracker & HoverPopupController)', () => {
    beforeEach(() => {
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-12-13T12:00:00Z'));
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('Fuzz Suite 1: SafeCorridorTracker geometry, Popper-flip, & boundary invariants across 500 seeded trials', () => {
        const rng = createMulberry32(FUZZ_SEED);

        for (let trial = 0; trial < 500; trial++) {
            const bufferPx = randRange(rng, 4, 24);
            const anchorRadiusPx = randRange(rng, 6, 26);
            const retreatTolerancePx = randRange(rng, 10, 40);
            const stallTimeoutMs = randRange(rng, 400, 2000);
            const tracker = new SafeCorridorTracker({
                bufferPx,
                anchorRadiusPx,
                retreatTolerancePx,
                stallTimeoutMs,
            });

            let rect = makeAdversarialRect(rng, trial % 5);
            const finiteInitialRect = isFiniteRect(rect);
            const norm = finiteInitialRect
                ? normalizeCorridorRect(rect)
                : { left: 200, top: 200, right: 400, bottom: 320 };

            const anchor: CorridorPoint =
                trial % 17 === 0
                    ? { x: Number.NaN, y: 300 }
                    : {
                          x: (norm.left + norm.right) * 0.5,
                          y: norm.bottom + randRange(rng, 10, 120),
                      };

            let nowMs = 10_000;
            tracker.start(anchor, rect, nowMs, trial % 2 === 0);
            if (trial % 2 === 0) {
                tracker.beginTraversal(nowMs + 20, null, rect);
            }

            let prevTrackedRect: CorridorRect | null = finiteInitialRect
                ? normalizeCorridorRect(rect)
                : null;
            let curPt: CorridorPoint = { x: anchor.x, y: anchor.y };
            const rectCenterX = (norm.left + norm.right) * 0.5;
            const rectCenterY = (norm.top + norm.bottom) * 0.5;

            for (let step = 0; step < 12; step++) {
                const action = randInt(rng, 0, 5);
                const ctx = `[seed=0x${FUZZ_SEED.toString(16)}, trial=${trial}, step=${step}, action=${action}]`;
                nowMs += randInt(rng, 10, 400);

                if (action === 0) {
                    // Diagonal step toward popup center
                    curPt = {
                        x: curPt.x + (rectCenterX - curPt.x) * 0.35,
                        y: curPt.y + (rectCenterY - curPt.y) * 0.35,
                    };
                } else if (action === 1) {
                    // High-DPI micro-jitter (±0.2 px)
                    curPt = {
                        x: curPt.x + randRange(rng, -0.2, 0.2),
                        y: curPt.y + randRange(rng, -0.2, 0.2),
                    };
                } else if (action === 2) {
                    // Popper flip: shift popup center by strictly > bufferPx
                    const base = prevTrackedRect ?? norm;
                    const shiftY =
                        (rng() < 0.5 ? 1 : -1) *
                        (bufferPx + randRange(rng, 40, 220));
                    rect = {
                        left: base.left,
                        top: base.top + shiftY,
                        right: base.right,
                        bottom: base.bottom + shiftY,
                    };
                } else if (action === 3) {
                    // Deliberate retreat / jump away
                    curPt = {
                        x: curPt.x + randRange(rng, -250, 250),
                        y: curPt.y + randRange(rng, 40, 250),
                    };
                } else if (action === 4) {
                    // Point directly inside padded popup buffer after stall ceiling
                    nowMs += stallTimeoutMs + 500;
                    if (isFiniteRect(rect)) {
                        const currNorm = normalizeCorridorRect(rect);
                        const padded = expandCorridorRect(currNorm, bufferPx);
                        curPt = {
                            x: (padded.left + padded.right) * 0.5,
                            y: currNorm.bottom + bufferPx * 0.5,
                        };
                    }
                } else {
                    // Adversarial non-finite point
                    curPt = {
                        x: rng() < 0.5 ? Number.NaN : Number.NEGATIVE_INFINITY,
                        y: 100,
                    };
                }

                const currRectFinite = isFiniteRect(rect);
                const currPtFinite =
                    Number.isFinite(curPt.x) && Number.isFinite(curPt.y);
                const nextNormRect = currRectFinite
                    ? normalizeCorridorRect(rect)
                    : null;

                let shiftedBeyondBuffer = false;
                if (prevTrackedRect && nextNormRect) {
                    const prevCx =
                        (prevTrackedRect.left + prevTrackedRect.right) * 0.5;
                    const prevCy =
                        (prevTrackedRect.top + prevTrackedRect.bottom) * 0.5;
                    const nextCx =
                        (nextNormRect.left + nextNormRect.right) * 0.5;
                    const nextCy =
                        (nextNormRect.top + nextNormRect.bottom) * 0.5;
                    shiftedBeyondBuffer =
                        Math.hypot(nextCx - prevCx, nextCy - prevCy) >
                        bufferPx + 1e-6;
                }

                const res = tracker.evaluate(curPt, rect, nowMs);
                expect(VALID_REASONS.has(res.reason), ctx).toBe(true);
                if (res.locked) {
                    expect(Number.isFinite(res.distanceToPopupPx), ctx).toBe(
                        true,
                    );
                    expect(res.distanceToPopupPx, ctx).toBeGreaterThanOrEqual(
                        0,
                    );
                }

                // Invariant A: moving/flipping the popup by > bufferPx MUST NEVER count as a retreat
                if (
                    tracker.isActive() &&
                    currPtFinite &&
                    currRectFinite &&
                    shiftedBeyondBuffer
                ) {
                    expect(res.reason, `${ctx} popper-flip retreat`).not.toBe(
                        'retreated',
                    );
                }

                // Invariant B: any finite point inside the padded popup rect on an active tracker MUST NEVER stall
                if (
                    tracker.isActive() &&
                    currRectFinite &&
                    currPtFinite &&
                    isPointInRect(curPt, expandCorridorRect(rect, bufferPx))
                ) {
                    expect(res.locked, `${ctx} padded-buffer lock`).toBe(true);
                    expect(
                        res.reason,
                        `${ctx} padded-buffer never stalls`,
                    ).not.toBe('stalled');
                }

                if (tracker.isActive() && currPtFinite && nextNormRect) {
                    prevTrackedRect = nextNormRect;
                }
            }

            tracker.reset();
            const resetCtx = `[seed=0x${FUZZ_SEED.toString(16)}, trial=${trial}, reset]`;
            expect(tracker.isActive(), resetCtx).toBe(false);
            expect(tracker.isArmed(), resetCtx).toBe(false);
            expect(tracker.isTraversing(), resetCtx).toBe(false);
            expect(tracker.getAnchor(), resetCtx).toBeNull();
        }
    });

    it('Fuzz Suite 2: HoverPopupController state-machine, Popper-flip, pinned, & neighbor-pin invariants across 300 sequences × 30 events (9,000 steps)', () => {
        const rng = createMulberry32(SUITE2_SEED);

        for (let seq = 0; seq < 300; seq++) {
            const { controller, state } = createFuzzControllerHarness();
            let prevTarget: HitTarget = TARGETS[4];
            let pointer: CorridorPoint = { x: 400, y: 380 };

            for (let step = 0; step < 30; step++) {
                const op = randInt(rng, 0, 11);
                const ctx = `[seed=0x${SUITE2_SEED.toString(16)}, seq=${seq}, step=${step}, op=${op}]`;

                switch (op) {
                    case 0:
                    case 1: {
                        // Hover transition onto random target (pin A/B, poly P/Q, none)
                        const next =
                            TARGETS[randInt(rng, 0, TARGETS.length - 1)];
                        const nextKey = targetKeyFor(next);
                        const wasVisible = state.visible;
                        const wasPinned = state.pinned;
                        const wasOverPopup = controller.isPointerOverPopup();
                        const wasCorridorActive = controller.isCorridorActive();
                        const prevKey = state.activeKey;
                        const wasInLeaveGrace =
                            wasVisible &&
                            !wasPinned &&
                            !wasOverPopup &&
                            Date.now() < state.leaveGraceUntilMs;

                        pointer = {
                            x: randRange(rng, 220, 580),
                            y: randRange(rng, 160, 480),
                        };
                        const insidePaddedPopup = isPointInRect(
                            pointer,
                            expandCorridorRect(
                                state.popupRect,
                                DEFAULT_CORRIDOR_BUFFER_PX,
                            ),
                        );
                        controller.handleHoverChange(
                            next,
                            prevTarget,
                            makeMeta(pointer.x, pointer.y),
                        );
                        if (nextKey !== null && nextKey === prevKey) {
                            state.leaveGraceUntilMs = 0;
                        }

                        // Invariant: neighboring pin hovered during leave-card grace (< 380 ms)
                        // OR inside the active corridor's padded popup buffer MUST NOT synchronously steal the card
                        if (
                            wasVisible &&
                            !wasPinned &&
                            !wasOverPopup &&
                            next.kind === 'marker' &&
                            nextKey !== prevKey
                        ) {
                            if (wasInLeaveGrace) {
                                expect(
                                    state.activeKey,
                                    `${ctx} neighbor pin stole during leave-grace`,
                                ).toBe(prevKey);
                            } else if (wasCorridorActive && insidePaddedPopup) {
                                expect(
                                    state.activeKey,
                                    `${ctx} neighbor pin stole inside locked corridor buffer`,
                                ).toBe(prevKey);
                            }
                        }

                        prevTarget = next;
                        break;
                    }
                    case 2: {
                        // Small glide pointer move
                        pointer = {
                            x: pointer.x + randRange(rng, -12, 12),
                            y: pointer.y + randRange(rng, -12, 12),
                        };
                        controller.handlePointerMove(pointer);
                        break;
                    }
                    case 3: {
                        // Fast 150 px flick
                        pointer = {
                            x: pointer.x + (rng() < 0.5 ? -150 : 150),
                            y: pointer.y + (rng() < 0.5 ? -150 : 150),
                        };
                        controller.handlePointerMove(pointer);
                        break;
                    }
                    case 4: {
                        // Move directly into popup card center + mouseenter
                        pointer = {
                            x:
                                (state.popupRect.left + state.popupRect.right) *
                                0.5,
                            y:
                                (state.popupRect.top + state.popupRect.bottom) *
                                0.5,
                        };
                        controller.handlePointerMove(pointer);
                        controller.handlePopupMouseEnter();
                        if (state.visible) {
                            state.leaveGraceUntilMs = 0;
                        }
                        break;
                    }
                    case 5: {
                        // Leave popup card (wobble or full exit)
                        const shouldStartGrace = state.visible && !state.pinned;
                        controller.handlePopupMouseLeave();
                        state.leaveGraceUntilMs = shouldStartGrace
                            ? Date.now() + HOVER_POPUP_CLOSE_DELAY_MS
                            : 0;
                        break;
                    }
                    case 6: {
                        // Toggle pinned state
                        const nextPinned = rng() < 0.5;
                        controller.setPinned(nextPinned);
                        if (nextPinned) {
                            state.leaveGraceUntilMs = 0;
                        }
                        break;
                    }
                    case 7: {
                        // Camera movestart
                        controller.onCameraMoveStart();
                        state.leaveGraceUntilMs = 0;
                        break;
                    }
                    case 8: {
                        // Canvas leave with finite point or null
                        const leavePt =
                            rng() < 0.7
                                ? {
                                      x: randRange(rng, 0, 900),
                                      y: randRange(rng, 0, 700),
                                  }
                                : null;
                        controller.handleCanvasLeave(leavePt);
                        break;
                    }
                    case 9: {
                        // Host-initiated close (hard or soft)
                        if (state.visible) {
                            const hard = rng() < 0.5;
                            state.visible = false;
                            state.pinned = false;
                            state.activeKey = null;
                            state.activePriority = null;
                            state.leaveGraceUntilMs = 0;
                            controller.notifyPopupClosed(hard);
                        }
                        break;
                    }
                    case 10: {
                        // Async Popper flip / resize (shifts popupRect center by > bufferPx)
                        const dx =
                            (rng() < 0.5 ? -1 : 1) * randRange(rng, 40, 140);
                        const dy =
                            (rng() < 0.5 ? -1 : 1) * randRange(rng, 40, 180);
                        state.popupRect = {
                            left: state.popupRect.left + dx,
                            top: state.popupRect.top + dy,
                            right: state.popupRect.right + dx,
                            bottom: state.popupRect.bottom + dy,
                        };
                        controller.handlePointerMove(pointer);
                        break;
                    }
                    default: {
                        // Advance virtual clock randomly (5..1500 ms) without artificial 5000 ms mid-loop warps
                        vi.advanceTimersByTime(randInt(rng, 5, 1500));
                        break;
                    }
                }

                // Invariant 1: When popup is not visible, pointerOverPopup and corridor MUST be inactive
                if (!state.visible) {
                    expect(
                        controller.isPointerOverPopup(),
                        `${ctx} hidden pointerOverPopup`,
                    ).toBe(false);
                    expect(
                        controller.isCorridorActive(),
                        `${ctx} hidden corridor`,
                    ).toBe(false);
                }

                // Invariant 2: Pinned popup immunity — never has pending close/stall/switch timers or active corridor
                if (state.visible && state.pinned) {
                    expect(
                        controller.hasPendingTimers(),
                        `${ctx} pinned popup has pending timer`,
                    ).toBe(false);
                    expect(
                        controller.isCorridorActive(),
                        `${ctx} pinned popup has active corridor`,
                    ).toBe(false);
                }

                // Invariant 3: On-card immunity — while pointer is over visible card, no timer or corridor ticks
                if (state.visible && controller.isPointerOverPopup()) {
                    expect(
                        controller.hasPendingTimers(),
                        `${ctx} on-card popup has pending timer`,
                    ).toBe(false);
                    expect(
                        controller.isCorridorActive(),
                        `${ctx} on-card popup has active corridor`,
                    ).toBe(false);
                }
            }

            // Dedicated post-sequence immunity check (cleanly separated from in-loop timing)
            const postCtx = `[seed=0x${SUITE2_SEED.toString(16)}, seq=${seq}, post-sequence]`;
            if (
                state.visible &&
                (state.pinned || controller.isPointerOverPopup())
            ) {
                const keyBefore = state.activeKey;
                const wasPinned = state.pinned;
                const wasOver = controller.isPointerOverPopup();
                vi.advanceTimersByTime(5000);
                expect(state.visible, `${postCtx} survived 5000 ms`).toBe(true);
                expect(state.activeKey, `${postCtx} preserved key`).toBe(
                    keyBefore,
                );
                expect(state.pinned, `${postCtx} preserved pinned`).toBe(
                    wasPinned,
                );
                expect(
                    controller.isPointerOverPopup(),
                    `${postCtx} preserved pointerOverPopup`,
                ).toBe(wasOver);
            }

            // Teardown invariants
            state.disposed = true;
            controller.dispose();
            expect(controller.hasPendingTimers(), `${postCtx} timers`).toBe(
                false,
            );
            expect(controller.isCorridorActive(), `${postCtx} corridor`).toBe(
                false,
            );
            expect(
                controller.isPointerOverPopup(),
                `${postCtx} pointerOver`,
            ).toBe(false);
            vi.advanceTimersByTime(10_000);
            expect(
                state.strayTimerCallsAfterDispose,
                `${postCtx} stray timers`,
            ).toBe(0);
        }
    });

    it('Fuzz Suite 3: Seeded multi-step polygon gliding, Popper-flip traversal, & 150 ms neighbor-pin immunity across 200 trials', () => {
        const rng = createMulberry32(SUITE3_SEED);
        const polyP = TARGETS[2];
        const pinB = TARGETS[1];
        const noneTarget = TARGETS[4];

        for (let trial = 0; trial < 200; trial++) {
            const ctx = `[seed=0x${SUITE3_SEED.toString(16)}, trial=${trial}]`;
            const left = randRange(rng, 220, 420);
            const top = randRange(rng, 160, 260);
            const width = randRange(rng, 220, 320);
            const height = randRange(rng, 120, 180);
            const popupRect: CorridorRect = {
                left,
                top,
                right: left + width,
                bottom: top + height,
            };

            const { controller, state } =
                createFuzzControllerHarness(popupRect);

            // Start inside POLY_P below the popup card
            let cur: CorridorPoint = {
                x: (popupRect.left + popupRect.right) * 0.5,
                y: popupRect.bottom + randRange(rng, 45, 70),
            };
            controller.handleHoverChange(
                polyP,
                noneTarget,
                makeMeta(cur.x, cur.y),
            );
            vi.advanceTimersByTime(AREA_OPEN_INTENT_MS + 10);
            expect(state.visible, `${ctx} poly opened`).toBe(true);
            expect(state.activeKey, `${ctx} poly key`).toBe('geojson:poly-p');

            // Multi-step ordinary glide (30–55 px/step) horizontally/diagonally away from opening point
            const dirX = trial % 2 === 0 ? 1 : -1;
            const glideSteps = randInt(rng, 4, 7);
            for (let g = 0; g < glideSteps; g++) {
                const stepLen = randRange(rng, 30, 55);
                cur = {
                    x: cur.x + dirX * stepLen,
                    y: cur.y + randRange(rng, 0, 8),
                };
                controller.handlePointerMove(cur);
            }

            // On every 3rd trial, inject a single >64 px jump inside POLY_P followed by a recovery glide
            if (trial % 3 === 0) {
                cur = { x: cur.x + dirX * randRange(rng, 85, 115), y: cur.y };
                controller.handlePointerMove(cur);
                cur = { x: cur.x + dirX * randRange(rng, 20, 45), y: cur.y };
                controller.handlePointerMove(cur);
            }

            // Exit POLY_P heading directly toward popup card center (24 px along vector from refreshed anchor)
            const targetX =
                (state.popupRect.left + state.popupRect.right) * 0.5;
            const targetY =
                (state.popupRect.top + state.popupRect.bottom) * 0.5;
            const vx = targetX - cur.x;
            const vy = targetY - cur.y;
            const vLen = Math.hypot(vx, vy);
            const stepFrac = Math.min(0.45, 24 / Math.max(1, vLen));
            const exitPt: CorridorPoint = {
                x: cur.x + vx * stepFrac,
                y: cur.y + vy * stepFrac,
            };

            controller.handleHoverChange(
                noneTarget,
                polyP,
                makeMeta(exitPt.x, exitPt.y),
            );
            expect(
                controller.isCorridorActive(),
                `${ctx} corridor stays locked after multi-step glide`,
            ).toBe(true);

            vi.advanceTimersByTime(900);
            expect(state.visible, `${ctx} still visible at 900 ms`).toBe(true);
            expect(state.activeKey, `${ctx} still poly-p at 900 ms`).toBe(
                'geojson:poly-p',
            );

            if (trial % 2 === 0) {
                // Simulate async note-preview expansion shifting popup center upward by > bufferPx
                const growPx = randRange(rng, 44, 90);
                state.popupRect = {
                    left: state.popupRect.left,
                    top: state.popupRect.top - growPx,
                    right: state.popupRect.right,
                    bottom: state.popupRect.bottom,
                };
                const nextPt: CorridorPoint = {
                    x: exitPt.x + (targetX - exitPt.x) * 0.25,
                    y: exitPt.y + (targetY - exitPt.y) * 0.25,
                };
                controller.handlePointerMove(nextPt);
                expect(
                    controller.isCorridorActive(),
                    `${ctx} corridor survived async Popper expansion`,
                ).toBe(true);
                expect(state.visible, `${ctx} visible after Popper flip`).toBe(
                    true,
                );
            } else {
                // Neighboring pin inside locked corridor stays immune for < 150 ms, then switches cleanly
                const pinPt: CorridorPoint = {
                    x: exitPt.x + (targetX - exitPt.x) * 0.25,
                    y: exitPt.y + (targetY - exitPt.y) * 0.25,
                };
                controller.handleHoverChange(
                    pinB,
                    noneTarget,
                    makeMeta(pinPt.x, pinPt.y),
                );
                vi.advanceTimersByTime(POINT_IN_CORRIDOR_SWITCH_MS - 50);
                expect(
                    state.activeKey,
                    `${ctx} neighbor pin immune at 100 ms`,
                ).toBe('geojson:poly-p');

                vi.advanceTimersByTime(60);
                expect(
                    state.activeKey,
                    `${ctx} neighbor pin switches after 150 ms`,
                ).toBe('marker:pin-b');
            }

            controller.dispose();
        }
    });
});
