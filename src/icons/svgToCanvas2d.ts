/**
 * @module svgToCanvas2d
 *
 * Synchronous, zero-async-`Image`, WKWebView-safe SVG-to-Canvas2D vector painter.
 * Renders clean Lucide and geometric `<svg>` element trees directly onto a
 * `CanvasRenderingContext2D` via `Path2D` (with a full Canvas2D path-command
 * fallback when `Path2D` is unavailable, e.g. in JSDOM), avoiding `data:image/svg+xml`
 * URLs, async `Image.onload` flicker, and tainted-canvas restrictions.
 */

import { sanitizeCssColor } from 'src/markerIcons';

interface InheritedSvgStyle {
    stroke: string;
    fill: string;
    strokeWidth: number;
    lineCap: CanvasLineCap;
    lineJoin: CanvasLineJoin;
    opacity: number;
}

const DEFAULT_VIEWBOX: readonly [number, number, number, number] = [
    0, 0, 24, 24,
];

/**
 * Parse a finite floating-point attribute value from an SVG element.
 * @param el SVG element to read.
 * @param name Attribute name.
 * @param fallback Default value when missing or non-finite.
 * @returns Finite numeric value.
 */
function readNumberAttr(el: Element, name: string, fallback: number): number {
    const raw = el.getAttribute(name);
    if (raw === null) return fallback;
    const trimmed = raw.trim();
    if (!trimmed) return fallback;
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : fallback;
}

/**
 * Parse an SVG `viewBox="minX minY width height"` string into a 4-tuple.
 * Falls back to `[0, 0, 24, 24]` when missing or malformed.
 * @param svgEl Root `<svg>` element.
 * @returns Tuple `[minX, minY, width, height]` with strictly positive `width` and `height`.
 */
function parseViewBox(
    svgEl: Element,
): readonly [number, number, number, number] {
    const raw = svgEl.getAttribute('viewBox') ?? svgEl.getAttribute('viewbox');
    if (!raw) {
        const w = readNumberAttr(svgEl, 'width', 24);
        const h = readNumberAttr(svgEl, 'height', 24);
        if (w > 0 && h > 0) return [0, 0, w, h];
        return DEFAULT_VIEWBOX;
    }
    const parts = raw
        .trim()
        .split(/[\s,]+/)
        .map((token) => Number(token));
    if (
        parts.length === 4 &&
        parts.every((n) => Number.isFinite(n)) &&
        parts[2] > 0 &&
        parts[3] > 0
    ) {
        return [parts[0], parts[1], parts[2], parts[3]];
    }
    return DEFAULT_VIEWBOX;
}

/**
 * Resolve an SVG `stroke` or `fill` paint value against caller-supplied colors.
 * @param raw Raw attribute value (`'none'`, `'currentColor'`, CSS color, or empty).
 * @param currentColorReplacement Replacement color for `'currentColor'`.
 * @param inherited Inherited parent paint value.
 * @returns Concrete paint CSS color string, or `'none'` if disabled.
 */
function resolvePaint(
    raw: string | null,
    currentColorReplacement: string,
    inherited: string,
): string {
    if (raw === null) return inherited;
    const trimmed = raw.trim();
    if (!trimmed) return inherited;
    const lower = trimmed.toLowerCase();
    if (lower === 'none' || lower === 'transparent') {
        return 'none';
    }
    if (lower === 'currentcolor') {
        return currentColorReplacement;
    }
    const safe = sanitizeCssColor(trimmed);
    return safe || inherited;
}

/**
 * Parse an SVG `stroke-linecap` attribute into a valid `CanvasLineCap`.
 * @param raw Raw attribute string or `null`.
 * @param fallback Inherited linecap.
 * @returns Normalized `CanvasLineCap`.
 */
function resolveLineCap(
    raw: string | null,
    fallback: CanvasLineCap,
): CanvasLineCap {
    if (!raw) return fallback;
    const lower = raw.trim().toLowerCase();
    if (lower === 'butt' || lower === 'round' || lower === 'square') {
        return lower;
    }
    return fallback;
}

/**
 * Parse an SVG `stroke-linejoin` attribute into a valid `CanvasLineJoin`.
 * @param raw Raw attribute string or `null`.
 * @param fallback Inherited linejoin.
 * @returns Normalized `CanvasLineJoin`.
 */
function resolveLineJoin(
    raw: string | null,
    fallback: CanvasLineJoin,
): CanvasLineJoin {
    if (!raw) return fallback;
    const lower = raw.trim().toLowerCase();
    if (lower === 'miter' || lower === 'round' || lower === 'bevel') {
        return lower;
    }
    return fallback;
}

/**
 * Compute inherited SVG presentation state for a child element.
 * @param el Element to inspect.
 * @param parent Parent presentation state.
 * @param strokeColor Caller stroke replacement for `currentColor`.
 * @param fillColor Caller fill replacement for `currentColor`.
 * @returns Merged {@link InheritedSvgStyle}.
 */
function computeChildStyle(
    el: Element,
    parent: InheritedSvgStyle,
    strokeColor: string,
    fillColor: string,
): InheritedSvgStyle {
    const strokeWidthAttr = readNumberAttr(
        el,
        'stroke-width',
        parent.strokeWidth,
    );
    const opacityAttr = readNumberAttr(el, 'opacity', 1);
    const clampedOpacity = Math.min(1, Math.max(0, opacityAttr));
    return {
        stroke: resolvePaint(
            el.getAttribute('stroke'),
            strokeColor,
            parent.stroke,
        ),
        fill: resolvePaint(el.getAttribute('fill'), fillColor, parent.fill),
        strokeWidth: strokeWidthAttr > 0 ? strokeWidthAttr : parent.strokeWidth,
        lineCap: resolveLineCap(
            el.getAttribute('stroke-linecap'),
            parent.lineCap,
        ),
        lineJoin: resolveLineJoin(
            el.getAttribute('stroke-linejoin'),
            parent.lineJoin,
        ),
        opacity: parent.opacity * clampedOpacity,
    };
}

/**
 * Apply simple SVG `transform` functions (`translate`, `scale`, `rotate`) onto `ctx`.
 * @param ctx Active Canvas2D context.
 * @param transformAttr Raw SVG `transform` attribute string.
 */
function applySvgTransform(
    ctx: CanvasRenderingContext2D,
    transformAttr: string | null,
): void {
    if (!transformAttr) return;
    const re = /([a-zA-Z]+)\s*\(([^)]*)\)/g;
    let match = re.exec(transformAttr);
    while (match !== null) {
        const fn = match[1].toLowerCase();
        const nums = match[2]
            .trim()
            .split(/[\s,]+/)
            .filter(Boolean)
            .map((n) => Number.parseFloat(n));
        if (!nums.some((n) => !Number.isFinite(n))) {
            if (fn === 'translate' && nums.length >= 1) {
                ctx.translate?.(nums[0], nums[1] ?? 0);
            } else if (fn === 'scale' && nums.length >= 1) {
                ctx.scale?.(nums[0], nums[1] ?? nums[0]);
            } else if (fn === 'rotate' && nums.length >= 1) {
                const rad = (nums[0] * Math.PI) / 180;
                if (nums.length >= 3) {
                    ctx.translate?.(nums[1], nums[2]);
                    ctx.rotate?.(rad);
                    ctx.translate?.(-nums[1], -nums[2]);
                } else {
                    ctx.rotate?.(rad);
                }
            }
        }
        match = re.exec(transformAttr);
    }
}

/**
 * Parse an SVG `points` attribute into flat `[x0, y0, x1, y1, ...]` coordinate numbers.
 * @param pointsAttr Raw `points` string.
 * @returns Array of finite coordinates (even length).
 */
function parsePoints(pointsAttr: string | null): number[] {
    if (!pointsAttr) return [];
    const tokens = pointsAttr.match(
        /[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g,
    );
    if (!tokens || tokens.length < 4) return [];
    const coords: number[] = [];
    for (const token of tokens) {
        const val = Number.parseFloat(token);
        if (!Number.isFinite(val)) return [];
        coords.push(val);
    }
    if (coords.length % 2 !== 0) {
        coords.pop();
    }
    return coords;
}

/**
 * Approximate an SVG elliptical arc command (`A`/`a`) onto `ctx` using endpoint-to-center
 * parameterization when `Path2D` is unavailable.
 * @param ctx Active Canvas2D context.
 * @param x1 Starting X coordinate.
 * @param y1 Starting Y coordinate.
 * @param rx X radius.
 * @param ry Y radius.
 * @param xAxisRotationDeg X-axis rotation in degrees.
 * @param largeArcFlag Large-arc flag (`0` or `1`).
 * @param sweepFlag Sweep-direction flag (`0` or `1`).
 * @param x2 Target X coordinate.
 * @param y2 Target Y coordinate.
 */
function drawSvgArcFallback(
    ctx: CanvasRenderingContext2D,
    x1: number,
    y1: number,
    rx: number,
    ry: number,
    xAxisRotationDeg: number,
    largeArcFlag: number,
    sweepFlag: number,
    x2: number,
    y2: number,
): void {
    if (x1 === x2 && y1 === y2) return;
    let absRx = Math.abs(rx);
    let absRy = Math.abs(ry);
    if (absRx < 1e-6 || absRy < 1e-6) {
        ctx.lineTo(x2, y2);
        return;
    }
    const phi = (xAxisRotationDeg * Math.PI) / 180;
    const cosPhi = Math.cos(phi);
    const sinPhi = Math.sin(phi);
    const dx2 = (x1 - x2) / 2;
    const dy2 = (y1 - y2) / 2;
    const x1p = cosPhi * dx2 + sinPhi * dy2;
    const y1p = -sinPhi * dx2 + cosPhi * dy2;

    const lambda =
        (x1p * x1p) / (absRx * absRx) + (y1p * y1p) / (absRy * absRy);
    if (lambda > 1) {
        const scale = Math.sqrt(lambda);
        absRx *= scale;
        absRy *= scale;
    }

    const rx2 = absRx * absRx;
    const ry2 = absRy * absRy;
    const x1p2 = x1p * x1p;
    const y1p2 = y1p * y1p;
    const num = Math.max(0, rx2 * ry2 - rx2 * y1p2 - ry2 * x1p2);
    const den = rx2 * y1p2 + ry2 * x1p2;
    const coef =
        (largeArcFlag === sweepFlag ? -1 : 1) *
        (den > 1e-12 ? Math.sqrt(num / den) : 0);
    const cxp = (coef * absRx * y1p) / absRy;
    const cyp = (-coef * absRy * x1p) / absRx;

    const cx = cosPhi * cxp - sinPhi * cyp + (x1 + x2) / 2;
    const cy = sinPhi * cxp + cosPhi * cyp + (y1 + y2) / 2;

    const angle = (ux: number, uy: number, vx: number, vy: number): number => {
        const dot = ux * vx + uy * vy;
        const len = Math.hypot(ux, uy) * Math.hypot(vx, vy);
        const ratio = len > 1e-12 ? Math.min(1, Math.max(-1, dot / len)) : 1;
        const sign = ux * vy - uy * vx < 0 ? -1 : 1;
        return sign * Math.acos(ratio);
    };

    const ux = (x1p - cxp) / absRx;
    const uy = (y1p - cyp) / absRy;
    const vx = (-x1p - cxp) / absRx;
    const vy = (-y1p - cyp) / absRy;
    const startAngle = angle(1, 0, ux, uy);
    let deltaAngle = angle(ux, uy, vx, vy);
    if (!sweepFlag && deltaAngle > 0) {
        deltaAngle -= Math.PI * 2;
    } else if (sweepFlag && deltaAngle < 0) {
        deltaAngle += Math.PI * 2;
    }

    if (typeof ctx.ellipse === 'function') {
        ctx.ellipse(
            cx,
            cy,
            absRx,
            absRy,
            phi,
            startAngle,
            startAngle + deltaAngle,
            !sweepFlag,
        );
    } else {
        const steps = Math.max(
            4,
            Math.ceil((Math.abs(deltaAngle) * 16) / Math.PI),
        );
        for (let i = 1; i <= steps; i++) {
            const theta = startAngle + (deltaAngle * i) / steps;
            const px =
                cx +
                cosPhi * absRx * Math.cos(theta) -
                sinPhi * absRy * Math.sin(theta);
            const py =
                cy +
                sinPhi * absRx * Math.cos(theta) +
                cosPhi * absRy * Math.sin(theta);
            ctx.lineTo(px, py);
        }
    }
}

/**
 * Execute an SVG `d` path string directly against `CanvasRenderingContext2D` path
 * primitives when `Path2D` is unavailable (e.g. JSDOM).
 * @param ctx Active Canvas2D context.
 * @param d Raw SVG `d` attribute string.
 * @returns `true` if at least one drawing command was parsed; `false` otherwise.
 */
function traceSvgPathFallback(
    ctx: CanvasRenderingContext2D,
    d: string,
): boolean {
    const tokens = d.match(
        /[a-zA-Z]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g,
    );
    if (!tokens || tokens.length === 0) return false;

    ctx.beginPath();
    let idx = 0;
    let cmd = '';
    let cx = 0;
    let cy = 0;
    let startX = 0;
    let startY = 0;
    let lastCpX = 0;
    let lastCpY = 0;
    let prevCmd = '';
    let drew = false;

    const hasNum = (): boolean =>
        idx < tokens.length && !/^[a-zA-Z]$/.test(tokens[idx]);
    const nextNum = (): number => {
        if (!hasNum()) return Number.NaN;
        const val = Number.parseFloat(tokens[idx++]);
        return val;
    };

    while (idx < tokens.length) {
        if (/^[a-zA-Z]$/.test(tokens[idx])) {
            cmd = tokens[idx++];
        } else if (!cmd) {
            break;
        }

        const isRel = cmd === cmd.toLowerCase();
        const upper = cmd.toUpperCase();

        if (upper === 'Z') {
            ctx.closePath();
            cx = startX;
            cy = startY;
            prevCmd = upper;
            drew = true;
            cmd = '';
            continue;
        }

        if (upper === 'M') {
            const x = nextNum();
            const y = nextNum();
            if (!Number.isFinite(x) || !Number.isFinite(y)) break;
            cx = isRel ? cx + x : x;
            cy = isRel ? cy + y : y;
            startX = cx;
            startY = cy;
            ctx.moveTo(cx, cy);
            prevCmd = 'M';
            drew = true;
            // Subsequent coordinate pairs after M/m are implicit L/l commands
            cmd = isRel ? 'l' : 'L';
        } else if (upper === 'L') {
            const x = nextNum();
            const y = nextNum();
            if (!Number.isFinite(x) || !Number.isFinite(y)) break;
            cx = isRel ? cx + x : x;
            cy = isRel ? cy + y : y;
            ctx.lineTo(cx, cy);
            prevCmd = 'L';
            drew = true;
        } else if (upper === 'H') {
            const x = nextNum();
            if (!Number.isFinite(x)) break;
            cx = isRel ? cx + x : x;
            ctx.lineTo(cx, cy);
            prevCmd = 'H';
            drew = true;
        } else if (upper === 'V') {
            const y = nextNum();
            if (!Number.isFinite(y)) break;
            cy = isRel ? cy + y : y;
            ctx.lineTo(cx, cy);
            prevCmd = 'V';
            drew = true;
        } else if (upper === 'C') {
            const x1 = nextNum();
            const y1 = nextNum();
            const x2 = nextNum();
            const y2 = nextNum();
            const x = nextNum();
            const y = nextNum();
            if (
                !Number.isFinite(x1) ||
                !Number.isFinite(y1) ||
                !Number.isFinite(x2) ||
                !Number.isFinite(y2) ||
                !Number.isFinite(x) ||
                !Number.isFinite(y)
            ) {
                break;
            }
            const ax1 = isRel ? cx + x1 : x1;
            const ay1 = isRel ? cy + y1 : y1;
            const ax2 = isRel ? cx + x2 : x2;
            const ay2 = isRel ? cy + y2 : y2;
            const ax = isRel ? cx + x : x;
            const ay = isRel ? cy + y : y;
            ctx.bezierCurveTo(ax1, ay1, ax2, ay2, ax, ay);
            lastCpX = ax2;
            lastCpY = ay2;
            cx = ax;
            cy = ay;
            prevCmd = 'C';
            drew = true;
        } else if (upper === 'S') {
            const x2 = nextNum();
            const y2 = nextNum();
            const x = nextNum();
            const y = nextNum();
            if (
                !Number.isFinite(x2) ||
                !Number.isFinite(y2) ||
                !Number.isFinite(x) ||
                !Number.isFinite(y)
            ) {
                break;
            }
            const ax1 =
                prevCmd === 'C' || prevCmd === 'S' ? 2 * cx - lastCpX : cx;
            const ay1 =
                prevCmd === 'C' || prevCmd === 'S' ? 2 * cy - lastCpY : cy;
            const ax2 = isRel ? cx + x2 : x2;
            const ay2 = isRel ? cy + y2 : y2;
            const ax = isRel ? cx + x : x;
            const ay = isRel ? cy + y : y;
            ctx.bezierCurveTo(ax1, ay1, ax2, ay2, ax, ay);
            lastCpX = ax2;
            lastCpY = ay2;
            cx = ax;
            cy = ay;
            prevCmd = 'S';
            drew = true;
        } else if (upper === 'Q') {
            const x1 = nextNum();
            const y1 = nextNum();
            const x = nextNum();
            const y = nextNum();
            if (
                !Number.isFinite(x1) ||
                !Number.isFinite(y1) ||
                !Number.isFinite(x) ||
                !Number.isFinite(y)
            ) {
                break;
            }
            const ax1 = isRel ? cx + x1 : x1;
            const ay1 = isRel ? cy + y1 : y1;
            const ax = isRel ? cx + x : x;
            const ay = isRel ? cy + y : y;
            ctx.quadraticCurveTo(ax1, ay1, ax, ay);
            lastCpX = ax1;
            lastCpY = ay1;
            cx = ax;
            cy = ay;
            prevCmd = 'Q';
            drew = true;
        } else if (upper === 'T') {
            const x = nextNum();
            const y = nextNum();
            if (!Number.isFinite(x) || !Number.isFinite(y)) break;
            const ax1 =
                prevCmd === 'Q' || prevCmd === 'T' ? 2 * cx - lastCpX : cx;
            const ay1 =
                prevCmd === 'Q' || prevCmd === 'T' ? 2 * cy - lastCpY : cy;
            const ax = isRel ? cx + x : x;
            const ay = isRel ? cy + y : y;
            ctx.quadraticCurveTo(ax1, ay1, ax, ay);
            lastCpX = ax1;
            lastCpY = ay1;
            cx = ax;
            cy = ay;
            prevCmd = 'T';
            drew = true;
        } else if (upper === 'A') {
            const rx = nextNum();
            const ry = nextNum();
            const rot = nextNum();
            const largeArc = nextNum();
            const sweep = nextNum();
            const x = nextNum();
            const y = nextNum();
            if (
                !Number.isFinite(rx) ||
                !Number.isFinite(ry) ||
                !Number.isFinite(rot) ||
                !Number.isFinite(largeArc) ||
                !Number.isFinite(sweep) ||
                !Number.isFinite(x) ||
                !Number.isFinite(y)
            ) {
                break;
            }
            const ax = isRel ? cx + x : x;
            const ay = isRel ? cy + y : y;
            drawSvgArcFallback(
                ctx,
                cx,
                cy,
                rx,
                ry,
                rot,
                largeArc ? 1 : 0,
                sweep ? 1 : 0,
                ax,
                ay,
            );
            cx = ax;
            cy = ay;
            prevCmd = 'A';
            drew = true;
        } else {
            break;
        }
    }

    return drew;
}

/**
 * Paint the current Canvas2D path (or optional `Path2D`) using `style`.
 * @param ctx Active Canvas2D context.
 * @param style Resolved presentation style for this primitive.
 * @param strokeWidthScale Multiplier applied to `style.strokeWidth`.
 * @param path2d Optional `Path2D` instance for `<path>` elements.
 */
function paintCurrentPath(
    ctx: CanvasRenderingContext2D,
    style: InheritedSvgStyle,
    strokeWidthScale: number,
    path2d?: Path2D,
): void {
    const prevAlpha = ctx.globalAlpha;
    if (style.opacity < 1) {
        ctx.globalAlpha = prevAlpha * style.opacity;
    }

    if (style.fill !== 'none') {
        ctx.fillStyle = style.fill;
        if (path2d) {
            ctx.fill(path2d);
        } else {
            ctx.fill();
        }
    }

    if (style.stroke !== 'none') {
        ctx.strokeStyle = style.stroke;
        ctx.lineWidth = Math.max(0.1, style.strokeWidth * strokeWidthScale);
        ctx.lineCap = style.lineCap;
        ctx.lineJoin = style.lineJoin;
        if (path2d) {
            ctx.stroke(path2d);
        } else {
            ctx.stroke();
        }
    }

    ctx.globalAlpha = prevAlpha;
}

/**
 * Trace a rectangle (with optional rounded corners `rx`, `ry`) onto `ctx`.
 * @param ctx Active Canvas2D context.
 * @param x Left X coordinate.
 * @param y Top Y coordinate.
 * @param w Rectangle width.
 * @param h Rectangle height.
 * @param rx Horizontal corner radius.
 * @param ry Vertical corner radius.
 */
function traceRoundedRect(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    rx: number,
    ry: number,
): void {
    const r = Math.min(Math.max(0, rx), Math.max(0, ry), w / 2, h / 2);
    ctx.beginPath();
    if (r <= 0) {
        ctx.rect(x, y, w, h);
        return;
    }
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
}

/**
 * Recursively render an SVG child element (or group) onto `ctx`.
 * @param ctx Active Canvas2D context in viewBox coordinate space.
 * @param el SVG element to draw.
 * @param parentStyle Inherited presentation attributes.
 * @param strokeColor Caller stroke replacement for `currentColor`.
 * @param fillColor Caller fill replacement for `currentColor`.
 * @param strokeWidthScale Stroke width scale factor.
 * @returns `true` if at least one primitive was drawn; `false` otherwise.
 */
function drawSvgNode(
    ctx: CanvasRenderingContext2D,
    el: Element,
    parentStyle: InheritedSvgStyle,
    strokeColor: string,
    fillColor: string,
    strokeWidthScale: number,
): boolean {
    const tag = el.tagName.toLowerCase();
    const style = computeChildStyle(el, parentStyle, strokeColor, fillColor);
    const transform = el.getAttribute('transform');

    if (tag === 'g' || tag === 'svg') {
        let drewAny = false;
        ctx.save();
        if (transform) applySvgTransform(ctx, transform);
        for (const child of Array.from(el.children)) {
            if (
                drawSvgNode(
                    ctx,
                    child,
                    style,
                    strokeColor,
                    fillColor,
                    strokeWidthScale,
                )
            ) {
                drewAny = true;
            }
        }
        ctx.restore();
        return drewAny;
    }

    if (transform) {
        ctx.save();
        applySvgTransform(ctx, transform);
    }

    let drew = false;
    try {
        switch (tag) {
            case 'path': {
                const d = el.getAttribute('d')?.trim();
                if (!d) break;
                if (typeof Path2D === 'function') {
                    try {
                        const p2d = new Path2D(d);
                        paintCurrentPath(ctx, style, strokeWidthScale, p2d);
                        drew = true;
                        break;
                    } catch {
                        // Fall through to manual command tracing on malformed or unsupported Path2D
                    }
                }
                if (traceSvgPathFallback(ctx, d)) {
                    paintCurrentPath(ctx, style, strokeWidthScale);
                    drew = true;
                }
                break;
            }
            case 'circle': {
                const cx = readNumberAttr(el, 'cx', 0);
                const cy = readNumberAttr(el, 'cy', 0);
                const r = readNumberAttr(el, 'r', 0);
                if (r <= 0) break;
                ctx.beginPath();
                ctx.arc(cx, cy, r, 0, Math.PI * 2);
                paintCurrentPath(ctx, style, strokeWidthScale);
                drew = true;
                break;
            }
            case 'ellipse': {
                const cx = readNumberAttr(el, 'cx', 0);
                const cy = readNumberAttr(el, 'cy', 0);
                const rx = readNumberAttr(el, 'rx', 0);
                const ry = readNumberAttr(el, 'ry', 0);
                if (rx <= 0 || ry <= 0) break;
                ctx.beginPath();
                if (typeof ctx.ellipse === 'function') {
                    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
                    paintCurrentPath(ctx, style, strokeWidthScale);
                } else {
                    ctx.save();
                    ctx.translate(cx, cy);
                    ctx.scale(rx, ry);
                    ctx.arc(0, 0, 1, 0, Math.PI * 2);
                    ctx.restore();
                    paintCurrentPath(ctx, style, strokeWidthScale);
                }
                drew = true;
                break;
            }
            case 'rect': {
                const rxAttr = el.getAttribute('rx');
                const ryAttr = el.getAttribute('ry');
                const x = readNumberAttr(el, 'x', 0);
                const y = readNumberAttr(el, 'y', 0);
                const w = readNumberAttr(el, 'width', 0);
                const h = readNumberAttr(el, 'height', 0);
                if (w <= 0 || h <= 0) break;
                const rx =
                    rxAttr !== null
                        ? readNumberAttr(el, 'rx', 0)
                        : ryAttr !== null
                          ? readNumberAttr(el, 'ry', 0)
                          : 0;
                const ry =
                    ryAttr !== null
                        ? readNumberAttr(el, 'ry', 0)
                        : rxAttr !== null
                          ? rx
                          : 0;
                traceRoundedRect(ctx, x, y, w, h, rx, ry);
                paintCurrentPath(ctx, style, strokeWidthScale);
                drew = true;
                break;
            }
            case 'line': {
                const x1 = readNumberAttr(el, 'x1', Number.NaN);
                const y1 = readNumberAttr(el, 'y1', Number.NaN);
                const x2 = readNumberAttr(el, 'x2', Number.NaN);
                const y2 = readNumberAttr(el, 'y2', Number.NaN);
                if (
                    !Number.isFinite(x1) ||
                    !Number.isFinite(y1) ||
                    !Number.isFinite(x2) ||
                    !Number.isFinite(y2)
                ) {
                    break;
                }
                ctx.beginPath();
                ctx.moveTo(x1, y1);
                ctx.lineTo(x2, y2);
                paintCurrentPath(ctx, style, strokeWidthScale);
                drew = true;
                break;
            }
            case 'polyline':
            case 'polygon': {
                const coords = parsePoints(el.getAttribute('points'));
                if (coords.length < 4) break;
                ctx.beginPath();
                ctx.moveTo(coords[0], coords[1]);
                for (let i = 2; i < coords.length; i += 2) {
                    ctx.lineTo(coords[i], coords[i + 1]);
                }
                if (tag === 'polygon') {
                    ctx.closePath();
                }
                paintCurrentPath(ctx, style, strokeWidthScale);
                drew = true;
                break;
            }
            default:
                // Silently ignore non-geometric metadata nodes (<title>, <desc>, <defs>, etc.)
                break;
        }
    } finally {
        if (transform) {
            ctx.restore();
        }
    }

    return drew;
}

/**
 * Synchronously paint a Lucide or geometric `<svg>` DOM element onto a
 * `CanvasRenderingContext2D` within the target bounding box `(x, y, width, height)`.
 *
 * Uses `Path2D` with a deterministic Canvas2D fallback when `Path2D` is absent,
 * avoiding `data:image/svg+xml` URLs, async `Image` decoding, and WKWebView canvas tainting.
 *
 * @param ctx Target `CanvasRenderingContext2D`.
 * @param svgEl Root `<svg>` element (or `null`/`undefined`).
 * @param x Destination left coordinate in canvas units.
 * @param y Destination top coordinate in canvas units.
 * @param width Destination bounding-box width in canvas units.
 * @param height Destination bounding-box height in canvas units.
 * @param strokeColor CSS color substituting `stroke="currentColor"`.
 * @param fillColor Optional CSS color substituting `fill="currentColor"` (defaults to `strokeColor`).
 * @param strokeWidthScale Optional multiplier applied to SVG `stroke-width` (default `1`).
 * @returns `true` if at least one SVG primitive was drawn; `false` otherwise.
 */
export function drawSvgElementToCanvas2d(
    ctx: CanvasRenderingContext2D,
    svgEl: Element | null | undefined,
    x: number,
    y: number,
    width: number,
    height: number,
    strokeColor: string,
    fillColor?: string,
    strokeWidthScale = 1,
): boolean {
    if (
        !ctx ||
        !svgEl ||
        !Number.isFinite(x) ||
        !Number.isFinite(y) ||
        !Number.isFinite(width) ||
        !Number.isFinite(height) ||
        width <= 0 ||
        height <= 0
    ) {
        return false;
    }

    const safeStroke = sanitizeCssColor(strokeColor) || '#ffffff';
    const safeFill = sanitizeCssColor(fillColor) || safeStroke;
    const safeScale =
        Number.isFinite(strokeWidthScale) && strokeWidthScale > 0
            ? strokeWidthScale
            : 1;

    const [vbX, vbY, vbW, vbH] = parseViewBox(svgEl);
    const fitScale = Math.min(width / vbW, height / vbH);
    const offsetX = x + (width - vbW * fitScale) / 2 - vbX * fitScale;
    const offsetY = y + (height - vbH * fitScale) / 2 - vbY * fitScale;

    const baseStyle: InheritedSvgStyle = {
        stroke: resolvePaint(
            svgEl.getAttribute('stroke'),
            safeStroke,
            safeStroke,
        ),
        fill: resolvePaint(svgEl.getAttribute('fill'), safeFill, 'none'),
        strokeWidth: readNumberAttr(svgEl, 'stroke-width', 2),
        lineCap: resolveLineCap(svgEl.getAttribute('stroke-linecap'), 'round'),
        lineJoin: resolveLineJoin(
            svgEl.getAttribute('stroke-linejoin'),
            'round',
        ),
        opacity: Math.min(1, Math.max(0, readNumberAttr(svgEl, 'opacity', 1))),
    };

    ctx.save();
    try {
        ctx.translate(offsetX, offsetY);
        ctx.scale(fitScale, fitScale);

        const tag = svgEl.tagName?.toLowerCase();
        if (tag && tag !== 'svg' && tag !== 'g') {
            return drawSvgNode(
                ctx,
                svgEl,
                baseStyle,
                safeStroke,
                safeFill,
                safeScale,
            );
        }

        let drewAny = false;
        for (const child of Array.from(svgEl.children)) {
            if (
                drawSvgNode(
                    ctx,
                    child,
                    baseStyle,
                    safeStroke,
                    safeFill,
                    safeScale,
                )
            ) {
                drewAny = true;
            }
        }
        return drewAny;
    } finally {
        ctx.restore();
    }
}
