import {
    type CorridorEvaluationReason,
    type CorridorPoint,
    type CorridorRect,
    expandCorridorRect,
    isPointInRect,
    normalizeCorridorRect,
    SafeCorridorTracker,
} from 'src/engine/hoverCorridor';
import {
    HoverPopupController,
    type HoverPopupHost,
    type HoverPopupOpenOptions,
    type HoverPopupPriority,
} from 'src/engine/hoverPopupController';
import type {
    HitTarget,
    InteractionEventMeta,
} from 'src/engine/interactionController';
import { GeoLatLng, geoLatLng } from 'src/geo/latLng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const FUZZ_SEED = 0x5eed_c0de;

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
}

function createFuzzControllerHarness(): {
    controller: HoverPopupController;
    state: FuzzHarnessState;
} {
    const state: FuzzHarnessState = {
        visible: false,
        pinned: false,
        activeKey: null,
        activePriority: null,
        popupRect: { left: 260, top: 180, right: 540, bottom: 340 },
        hoverAllowed: true,
        strayTimerCallsAfterDispose: 0,
        disposed: false,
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
                controllerRef.current?.notifyPopupClosed(true);
            }
            state.visible = true;
            state.pinned = false;
            state.activeKey = opts.targetKey;
            state.activePriority = opts.priority;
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
            controllerRef.current?.notifyPopupClosed(hardClose);
        },
        onPinnedChange: (pinned: boolean) => {
            state.pinned = pinned;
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

    it('Fuzz Suite 1: SafeCorridorTracker geometry & boundary invariants across 500 seeded trials', () => {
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
            const finiteRect =
                Number.isFinite(rect.left) &&
                Number.isFinite(rect.top) &&
                Number.isFinite(rect.right) &&
                Number.isFinite(rect.bottom);
            const norm = finiteRect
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

            let curPt: CorridorPoint = { x: anchor.x, y: anchor.y };
            const rectCenterX = (norm.left + norm.right) * 0.5;
            const rectCenterY = (norm.top + norm.bottom) * 0.5;

            for (let step = 0; step < 12; step++) {
                const action = randInt(rng, 0, 5);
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
                    // Popper flip: shift popup center by > bufferPx
                    const shiftY =
                        (rng() < 0.5 ? 1 : -1) *
                        (bufferPx + randRange(rng, 40, 220));
                    rect = {
                        left: norm.left,
                        top: norm.top + shiftY,
                        right: norm.right,
                        bottom: norm.bottom + shiftY,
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
                    const currentFinite =
                        Number.isFinite(rect.left) &&
                        Number.isFinite(rect.top) &&
                        Number.isFinite(rect.right) &&
                        Number.isFinite(rect.bottom);
                    if (currentFinite) {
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

                const res = tracker.evaluate(curPt, rect, nowMs);
                expect(typeof res.locked).toBe('boolean');
                expect(typeof res.progressed).toBe('boolean');
                expect(VALID_REASONS.has(res.reason)).toBe(true);
                if (res.locked) {
                    expect(Number.isFinite(res.distanceToPopupPx)).toBe(true);
                    expect(res.distanceToPopupPx).toBeGreaterThanOrEqual(0);
                }

                // Invariant: any finite point inside the padded popup rect on an active tracker MUST NEVER stall
                const currRectFinite =
                    Number.isFinite(rect.left) &&
                    Number.isFinite(rect.top) &&
                    Number.isFinite(rect.right) &&
                    Number.isFinite(rect.bottom);
                if (
                    tracker.isActive() &&
                    currRectFinite &&
                    Number.isFinite(curPt.x) &&
                    Number.isFinite(curPt.y) &&
                    isPointInRect(curPt, expandCorridorRect(rect, bufferPx))
                ) {
                    expect(res.locked).toBe(true);
                    expect(res.reason).not.toBe('stalled');
                }
            }

            tracker.reset();
            expect(tracker.isActive()).toBe(false);
            expect(tracker.isArmed()).toBe(false);
            expect(tracker.isTraversing()).toBe(false);
            expect(tracker.getAnchor()).toBeNull();
        }
    });

    it('Fuzz Suite 2: HoverPopupController state-machine invariants across 300 seeded sequences × 25 events (7,500 steps)', () => {
        const rng = createMulberry32(FUZZ_SEED ^ 0x1337_beef);

        for (let seq = 0; seq < 300; seq++) {
            const { controller, state } = createFuzzControllerHarness();
            let prevTarget: HitTarget = TARGETS[4];
            let pointer: CorridorPoint = { x: 400, y: 380 };

            for (let step = 0; step < 25; step++) {
                const op = randInt(rng, 0, 10);

                switch (op) {
                    case 0:
                    case 1: {
                        // Hover transition onto random target (pin A/B, poly P/Q, none)
                        const next =
                            TARGETS[randInt(rng, 0, TARGETS.length - 1)];
                        pointer = {
                            x: randRange(rng, 220, 580),
                            y: randRange(rng, 160, 480),
                        };
                        controller.handleHoverChange(
                            next,
                            prevTarget,
                            makeMeta(pointer.x, pointer.y),
                        );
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
                        break;
                    }
                    case 5: {
                        // Leave popup card (wobble or full exit)
                        controller.handlePopupMouseLeave();
                        break;
                    }
                    case 6: {
                        // Toggle pinned state
                        controller.setPinned(rng() < 0.5);
                        break;
                    }
                    case 7: {
                        // Camera movestart
                        controller.onCameraMoveStart();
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
                            controller.notifyPopupClosed(hard);
                        }
                        break;
                    }
                    default: {
                        // Advance virtual clock randomly (5..1500 ms)
                        vi.advanceTimersByTime(randInt(rng, 5, 1500));
                        break;
                    }
                }

                // Invariant 1: When popup is not visible, pointerOverPopup and corridor MUST be inactive
                if (!state.visible) {
                    expect(controller.isPointerOverPopup()).toBe(false);
                    expect(controller.isCorridorActive()).toBe(false);
                }

                // Invariant 2: While pointerOverPopup && visible, advancing 5000 ms MUST NEVER close the popup
                if (state.visible && controller.isPointerOverPopup()) {
                    const keyBefore = state.activeKey;
                    vi.advanceTimersByTime(5000);
                    expect(state.visible).toBe(true);
                    expect(state.activeKey).toBe(keyBefore);
                    expect(controller.isPointerOverPopup()).toBe(true);
                }
            }

            // Teardown invariants
            state.disposed = true;
            controller.dispose();
            expect(controller.hasPendingTimers()).toBe(false);
            expect(controller.isCorridorActive()).toBe(false);
            expect(controller.isPointerOverPopup()).toBe(false);
            vi.advanceTimersByTime(10_000);
            expect(state.strayTimerCallsAfterDispose).toBe(0);
        }
    });
});
