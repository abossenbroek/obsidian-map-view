import {
    buildSafeCorridorHull,
    computeConvexHull,
    CORRIDOR_STALL_TIMEOUT_MS,
    type CorridorPoint,
    type CorridorRect,
    DEFAULT_ANCHOR_RADIUS_PX,
    DEFAULT_CORRIDOR_BUFFER_PX,
    DEFAULT_RETREAT_TOLERANCE_PX,
    distanceSquaredToRect,
    expandCorridorRect,
    isPointInConvexPolygon,
    isPointInRect,
    isPointInSafeCorridor,
    normalizeCorridorRect,
    SafeCorridorTracker,
} from 'src/engine/hoverCorridor';
import { describe, expect, it } from 'vitest';

describe('hoverCorridor (pure safe-corridor geometry & SafeCorridorTracker)', () => {
    it('exposes the expected default ergonomic thresholds', () => {
        expect(DEFAULT_CORRIDOR_BUFFER_PX).toBe(16);
        expect(DEFAULT_ANCHOR_RADIUS_PX).toBe(18);
        expect(DEFAULT_RETREAT_TOLERANCE_PX).toBe(28);
        expect(CORRIDOR_STALL_TIMEOUT_MS).toBe(1200);
    });

    it('normalizes inverted rects and computes exact squared distances', () => {
        const inverted: CorridorRect = {
            left: 300,
            top: 250,
            right: 100,
            bottom: 150,
        };
        const norm = normalizeCorridorRect(inverted);
        expect(norm).toEqual({ left: 100, top: 150, right: 300, bottom: 250 });

        expect(distanceSquaredToRect({ x: 200, y: 200 }, norm)).toBe(0);
        expect(distanceSquaredToRect({ x: 100, y: 150 }, norm)).toBe(0);
        expect(distanceSquaredToRect({ x: 97, y: 146 }, norm)).toBe(25); // 3^2 + 4^2
        expect(distanceSquaredToRect({ x: 310, y: 200 }, norm)).toBe(100);
        expect(distanceSquaredToRect({ x: Number.NaN, y: 200 }, norm)).toBe(
            Number.POSITIVE_INFINITY,
        );
    });

    it('computes 2D convex hulls cleanly including collinear and duplicate points', () => {
        expect(computeConvexHull([])).toEqual([]);
        expect(computeConvexHull([{ x: 10, y: 20 }])).toEqual([
            { x: 10, y: 20 },
        ]);
        // Duplicate points collapse to a single vertex
        expect(
            computeConvexHull([
                { x: 5, y: 5 },
                { x: 5, y: 5 },
            ]),
        ).toEqual([{ x: 5, y: 5 }]);

        // Collinear points collapse to segment endpoints
        const collinear = computeConvexHull([
            { x: 0, y: 0 },
            { x: 5, y: 5 },
            { x: 10, y: 10 },
            { x: 2, y: 2 },
        ]);
        expect(collinear).toEqual([
            { x: 0, y: 0 },
            { x: 10, y: 10 },
        ]);
        expect(isPointInConvexPolygon({ x: 5, y: 5 }, collinear)).toBe(true);
        expect(isPointInConvexPolygon({ x: 5, y: 6 }, collinear)).toBe(false);

        // 5-point pentagon corridor (anchor below padded popup)
        const hull = buildSafeCorridorHull(
            { x: 200, y: 300 },
            { left: 100, top: 100, right: 300, bottom: 200 },
            16,
        );
        expect(hull.length).toBe(5);
    });

    it('protects diagonal traverse across all 4 Popper placements (top, bottom, left, right)', () => {
        // 1. Placement: top (popup above pin; user moves diagonally toward top-right Copy/Pin buttons)
        const topAnchor: CorridorPoint = { x: 400, y: 360 };
        const topPopup: CorridorRect = {
            left: 260,
            top: 180,
            right: 540,
            bottom: 354,
        };
        const diagonalToTopRight: CorridorPoint[] = [
            { x: 400, y: 360 },
            { x: 430, y: 350 },
            { x: 470, y: 335 },
            { x: 510, y: 300 },
            { x: 530, y: 210 },
        ];
        for (const pt of diagonalToTopRight) {
            expect(isPointInSafeCorridor(pt, topAnchor, topPopup)).toBe(true);
        }
        // Moving opposite direction (downward, well below anchor + buffer) is outside
        expect(
            isPointInSafeCorridor({ x: 400, y: 400 }, topAnchor, topPopup),
        ).toBe(false);

        // 2. Placement: bottom (popup below pin, 60 px gap to test true triangle corridor)
        const bottomAnchor: CorridorPoint = { x: 400, y: 200 };
        const bottomPopup: CorridorRect = {
            left: 260,
            top: 260,
            right: 540,
            bottom: 420,
        };
        expect(
            isPointInSafeCorridor(
                { x: 445, y: 230 },
                bottomAnchor,
                bottomPopup,
            ),
        ).toBe(true);
        // Way outside to the right of the anchor-to-top-right-corner edge
        expect(
            isPointInSafeCorridor(
                { x: 540, y: 205 },
                bottomAnchor,
                bottomPopup,
            ),
        ).toBe(false);
        // Moving upward (opposite of bottom popup) is outside
        expect(
            isPointInSafeCorridor(
                { x: 400, y: 170 },
                bottomAnchor,
                bottomPopup,
            ),
        ).toBe(false);

        // 3. Placement: right (popup to the right of pin)
        const rightAnchor: CorridorPoint = { x: 200, y: 300 };
        const rightPopup: CorridorRect = {
            left: 260,
            top: 200,
            right: 500,
            bottom: 400,
        };
        expect(
            isPointInSafeCorridor({ x: 230, y: 265 }, rightAnchor, rightPopup),
        ).toBe(true);
        expect(
            isPointInSafeCorridor({ x: 230, y: 340 }, rightAnchor, rightPopup),
        ).toBe(true);
        expect(
            isPointInSafeCorridor({ x: 170, y: 300 }, rightAnchor, rightPopup),
        ).toBe(false);

        // 4. Placement: left (popup to the left of pin)
        const leftAnchor: CorridorPoint = { x: 600, y: 300 };
        const leftPopup: CorridorRect = {
            left: 300,
            top: 200,
            right: 540,
            bottom: 400,
        };
        expect(
            isPointInSafeCorridor({ x: 570, y: 260 }, leftAnchor, leftPopup),
        ).toBe(true);
        expect(
            isPointInSafeCorridor({ x: 570, y: 345 }, leftAnchor, leftPopup),
        ).toBe(true);
        expect(
            isPointInSafeCorridor({ x: 630, y: 300 }, leftAnchor, leftPopup),
        ).toBe(false);
    });

    it('honors exact boundary pixels for padded popup rect and anchor slop radius', () => {
        const anchor: CorridorPoint = { x: 500, y: 500 };
        const popup: CorridorRect = {
            left: 400,
            top: 200,
            right: 600,
            bottom: 350,
        };

        // Exact boundary of 18 px anchor circle
        expect(isPointInSafeCorridor({ x: 500, y: 518 }, anchor, popup)).toBe(
            true,
        );
        expect(isPointInSafeCorridor({ x: 518, y: 500 }, anchor, popup)).toBe(
            true,
        );
        // 1 px beyond anchor circle away from popup
        expect(isPointInSafeCorridor({ x: 500, y: 519 }, anchor, popup)).toBe(
            false,
        );
        expect(isPointInSafeCorridor({ x: 519, y: 500 }, anchor, popup)).toBe(
            false,
        );

        // Exact boundary of 16 px padded popup rect
        const padded = expandCorridorRect(popup, 16);
        expect(isPointInRect({ x: padded.right, y: padded.top }, padded)).toBe(
            true,
        );
        expect(isPointInSafeCorridor({ x: 616, y: 184 }, anchor, popup)).toBe(
            true,
        );
        // 1 px outside padded popup top-right corner
        expect(isPointInSafeCorridor({ x: 617, y: 184 }, anchor, popup)).toBe(
            false,
        );
        expect(isPointInSafeCorridor({ x: 616, y: 183 }, anchor, popup)).toBe(
            false,
        );
    });

    it('handles degenerate, overlapping, zero-area, and non-finite inputs safely', () => {
        // Anchor directly inside the popup rect
        const popup: CorridorRect = {
            left: 100,
            top: 100,
            right: 300,
            bottom: 220,
        };
        expect(
            isPointInSafeCorridor(
                { x: 150, y: 150 },
                { x: 160, y: 160 },
                popup,
            ),
        ).toBe(true);
        expect(
            isPointInSafeCorridor(
                { x: 400, y: 400 },
                { x: 160, y: 160 },
                popup,
            ),
        ).toBe(false);

        // Zero-area point rect (before layout or collapsed)
        const zeroRect: CorridorRect = {
            left: 200,
            top: 200,
            right: 200,
            bottom: 200,
        };
        expect(
            isPointInSafeCorridor(
                { x: 205, y: 205 },
                { x: 200, y: 240 },
                zeroRect,
            ),
        ).toBe(true);

        // Non-finite coordinates return false cleanly
        expect(
            isPointInSafeCorridor(
                { x: Number.NaN, y: 100 },
                { x: 200, y: 200 },
                popup,
            ),
        ).toBe(false);
        expect(
            isPointInSafeCorridor(
                { x: 200, y: 200 },
                { x: Number.POSITIVE_INFINITY, y: 200 },
                popup,
            ),
        ).toBe(false);
    });

    it('SafeCorridorTracker unlocks on directional retreat beyond retreatTolerancePx', () => {
        const tracker = new SafeCorridorTracker({
            bufferPx: 16,
            anchorRadiusPx: 18,
            retreatTolerancePx: 28,
            stallTimeoutMs: 1200,
        });

        // Long 120 px vertical corridor from anchor (400, 420) up to popup bottom (y = 300)
        const anchor: CorridorPoint = { x: 400, y: 420 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };
        tracker.start(anchor, popup, 1000);
        expect(tracker.isActive()).toBe(true);
        expect(tracker.getAnchor()).toEqual(anchor);

        // Approach halfway toward popup (y = 350 -> dist = 50 px, progresses from 120 -> 50)
        const step1 = tracker.evaluate({ x: 410, y: 350 }, popup, 1100);
        expect(step1.locked).toBe(true);
        expect(step1.reason).toBe('inside-corridor');
        expect(step1.progressed).toBe(true);
        expect(step1.distanceToPopupPx).toBeCloseTo(50, 5);

        // Slight wobble backward by 15 px (dist = 65 <= 50 + 28) stays locked
        const step2 = tracker.evaluate({ x: 408, y: 365 }, popup, 1150);
        expect(step2.locked).toBe(true);
        expect(step2.progressed).toBe(false);

        // Retreat 35 px backward to y = 385 (dist = 85 > 50 + 28 = 78, and 35 px from anchor > 18)
        // Even though (405, 385) is STILL inside the geometric convex hull, retreat guard unlocks!
        expect(isPointInSafeCorridor({ x: 405, y: 385 }, anchor, popup)).toBe(
            true,
        );
        const step3 = tracker.evaluate({ x: 405, y: 385 }, popup, 1200);
        expect(step3.locked).toBe(false);
        expect(step3.reason).toBe('retreated');
    });

    it('SafeCorridorTracker enforces stall timeout ceiling and refreshes on progress', () => {
        const tracker = new SafeCorridorTracker({ stallTimeoutMs: 1200 });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };

        tracker.start(anchor, popup, 5000);

        // Move closer at t=5800 -> refreshes progress timestamp to 5800
        const moveCloser = tracker.evaluate({ x: 420, y: 350 }, popup, 5800);
        expect(moveCloser.locked).toBe(true);
        expect(moveCloser.progressed).toBe(true);

        // Park motionless at same point until t=6900 (1100 ms elapsed <= 1200 ms) -> still locked
        const stillWithinCeiling = tracker.evaluate(
            { x: 420, y: 350 },
            popup,
            6900,
        );
        expect(stillWithinCeiling.locked).toBe(true);
        expect(stillWithinCeiling.progressed).toBe(false);

        // At t=7001 (1201 ms elapsed > 1200 ms) -> stalls and unlocks
        const stalled = tracker.evaluate({ x: 420, y: 350 }, popup, 7001);
        expect(stalled.locked).toBe(false);
        expect(stalled.reason).toBe('stalled');

        // Entering the unpadded popup itself always locks and resets distance to 0
        const inside = tracker.evaluate({ x: 450, y: 220 }, popup, 7050);
        expect(inside.locked).toBe(true);
        expect(inside.reason).toBe('inside-popup');
        expect(inside.distanceToPopupPx).toBe(0);

        tracker.reset();
        expect(tracker.isActive()).toBe(false);
        expect(tracker.evaluate({ x: 450, y: 220 }, popup, 7100).reason).toBe(
            'inactive',
        );
    });

    it('P0-2: supports armed vs. traversing corridor lifecycle without false stall while resting on anchor', () => {
        const tracker = new SafeCorridorTracker({ stallTimeoutMs: 1200 });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };

        // Start in armed mode (pointer still resting on pin)
        tracker.start(anchor, popup, 1000, true);
        expect(tracker.isActive()).toBe(true);
        expect(tracker.isArmed()).toBe(true);
        expect(tracker.isTraversing()).toBe(false);

        // Even after 2000 ms (> 1200 ms stallTimeoutMs), armed mode never triggers stall timeout
        const stillArmed = tracker.evaluate({ x: 402, y: 398 }, popup, 3000);
        expect(stillArmed.locked).toBe(true);
        expect(stillArmed.reason).toBe('inside-anchor');

        // Refreshing anchor updates exit coordinates and stays armed
        tracker.refreshAnchor({ x: 406, y: 394 }, popup, 3500);
        expect(tracker.isArmed()).toBe(true);
        expect(tracker.getAnchor()).toEqual({ x: 406, y: 394 });

        // Leaving target transitions armed -> traversing with fresh clock at t=4000
        tracker.beginTraversal(4000);
        expect(tracker.isArmed()).toBe(false);
        expect(tracker.isTraversing()).toBe(true);

        // Inside corridor at t=4500 (500 ms after departure) stays locked
        const traversing = tracker.evaluate({ x: 415, y: 350 }, popup, 4500);
        expect(traversing.locked).toBe(true);
        expect(traversing.reason).toBe('inside-corridor');

        // Motionless mid-corridor until t=5701 (1201 ms after last progress) stalls cleanly
        const stalled = tracker.evaluate({ x: 415, y: 350 }, popup, 5701);
        expect(stalled.locked).toBe(false);
        expect(stalled.reason).toBe('stalled');
    });

    it('P2-5: distinguishes inside-popup vs inside-popup-buffer and guards non-finite hull vertices', () => {
        const tracker = new SafeCorridorTracker({ bufferPx: 16 });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };
        tracker.start(anchor, popup, 1000);

        // 8 px outside bottom edge of popup -> inside 16 px buffer, NOT inside unpadded popup
        const inBuffer = tracker.evaluate({ x: 400, y: 308 }, popup, 1100);
        expect(inBuffer.locked).toBe(true);
        expect(inBuffer.reason).toBe('inside-popup-buffer');
        expect(inBuffer.distanceToPopupPx).toBeCloseTo(8, 5);

        // Inside unpadded popup -> inside-popup with distance 0
        const inPopup = tracker.evaluate({ x: 400, y: 220 }, popup, 1200);
        expect(inPopup.locked).toBe(true);
        expect(inPopup.reason).toBe('inside-popup');
        expect(inPopup.distanceToPopupPx).toBe(0);

        // Non-finite vertices in hull are rejected safely
        expect(
            isPointInConvexPolygon({ x: 10, y: 10 }, [
                { x: 0, y: 0 },
                { x: Number.NaN, y: 0 },
                { x: 20, y: 20 },
            ]),
        ).toBe(false);
        expect(
            isPointInConvexPolygon({ x: 10, y: 10 }, [
                { x: Number.POSITIVE_INFINITY, y: 10 },
            ]),
        ).toBe(false);
    });

    it('re-baselines closest approach when Popper flips popupRect by more than bufferPx', () => {
        const tracker = new SafeCorridorTracker({
            bufferPx: 16,
            anchorRadiusPx: 18,
            retreatTolerancePx: 28,
            stallTimeoutMs: 1200,
        });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const topPopup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };
        tracker.start(anchor, topPopup, 1000);

        // Approach close to top popup (dist = 20 px)
        const approach = tracker.evaluate({ x: 400, y: 320 }, topPopup, 1100);
        expect(approach.locked).toBe(true);
        expect(approach.distanceToPopupPx).toBeCloseTo(20, 5);

        // Async note preview loads and Popper flips card below anchor (center shifts > 16 px)
        const flippedPopup: CorridorRect = {
            left: 260,
            top: 410,
            right: 540,
            bottom: 570,
        };
        // Pointer is now 85 px from flippedPopup; without baseline reset this would exceed 20 + 28 and falsely retreat
        const afterFlip = tracker.evaluate(
            { x: 400, y: 325 },
            flippedPopup,
            1200,
        );
        expect(afterFlip.reason).not.toBe('retreated');
        expect(afterFlip.distanceToPopupPx).toBeCloseTo(85, 5);

        // Moving inside the new corridor toward flippedPopup stays locked without false retreat
        const towardFlipped = tracker.evaluate(
            { x: 400, y: 405 },
            flippedPopup,
            1250,
        );
        expect(towardFlipped.locked).toBe(true);
        expect(towardFlipped.reason).toBe('inside-popup-buffer');
    });

    it('never stalls out while resting inside the 1..bufferPx padded popup rect', () => {
        const tracker = new SafeCorridorTracker({
            bufferPx: 16,
            stallTimeoutMs: 1200,
        });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };
        tracker.start(anchor, popup, 1000);

        // Move to 8 px outside bottom edge of popup (inside 16 px padded rect)
        const enterBuffer = tracker.evaluate({ x: 400, y: 308 }, popup, 1100);
        expect(enterBuffer.locked).toBe(true);
        expect(enterBuffer.reason).toBe('inside-popup-buffer');

        // Rest motionless 8 px outside card edge for 2000 ms (> 1200 ms stallTimeoutMs)
        const restingInBuffer = tracker.evaluate(
            { x: 400, y: 308 },
            popup,
            3100,
        );
        expect(restingInBuffer.locked).toBe(true);
        expect(restingInBuffer.reason).toBe('inside-popup-buffer');
    });

    it('ignores sub-pixel 0.2 px high-DPI jitter so it does not reset the stall timer', () => {
        const tracker = new SafeCorridorTracker({
            bufferPx: 16,
            stallTimeoutMs: 1200,
        });
        const anchor: CorridorPoint = { x: 400, y: 400 };
        const popup: CorridorRect = {
            left: 260,
            top: 140,
            right: 540,
            bottom: 300,
        };
        tracker.start(anchor, popup, 1000);

        // Real progress to dist = 50 px at t=1100
        const step = tracker.evaluate({ x: 400, y: 350 }, popup, 1100);
        expect(step.locked).toBe(true);
        expect(step.progressed).toBe(true);

        // Repeated ±0.2 px high-DPI jitter at t=1600 and t=2100 must NOT count as progress
        const jitter1 = tracker.evaluate({ x: 400, y: 349.8 }, popup, 1600);
        expect(jitter1.locked).toBe(true);
        expect(jitter1.progressed).toBe(false);

        const jitter2 = tracker.evaluate({ x: 400, y: 350.0 }, popup, 2100);
        expect(jitter2.locked).toBe(true);
        expect(jitter2.progressed).toBe(false);

        // At t=2301 (1201 ms after last real progress at t=1100), stalls cleanly!
        const stalled = tracker.evaluate({ x: 400, y: 349.8 }, popup, 2301);
        expect(stalled.locked).toBe(false);
        expect(stalled.reason).toBe('stalled');
    });
});
