/**
 * @module engine/proceduralHatchLayer
 *
 * Technique #3 — Zero-Aliasing Screen-Space GPU Hatches & Stipples for Pure-WebGL v7.0.
 *
 * Implements MapLibre GL JS v5's {@link CustomLayerInterface} (`type: 'custom'`,
 * `renderingMode: '2d'`) to render hatched and stippled GeoJSON polygons directly
 * on the GPU using GLSL screen-space `fwidth()` / `smoothstep()` anti-aliasing
 * on `gl_FragCoord.xy`.
 *
 * Key invariants:
 * - Zero texture memory: patterns (`diagonal-ne`, `diagonal-nw`, `crosshatch`,
 *   `horizontal`, `vertical`, `dots`, `sparse-dots`) are evaluated analytically
 *   per fragment and stay razor-sharp at every zoom, rotation, pitch, and DPR.
 * - Zero new npm dependencies: includes a self-contained ear-clipping + Eberly
 *   hole-bridging polygon triangulator ({@link triangulatePolygonWithHoles}).
 * - Automatic capability detection ({@link supportsProceduralHatch}): runs on
 *   WebGL2 (GLSL ES 3.00) or WebGL1 with `OES_standard_derivatives` (GLSL ES 1.00),
 *   and degrades cleanly to a safe no-op otherwise so callers can fall back to
 *   `SpriteAtlas` HiDPI `fill-pattern` sprites.
 * - Full deterministic WebGL resource disposal in `onRemove()` (buffers, VAOs,
 *   shaders, program) with safe re-initialization if re-mounted after style swap
 *   or WebGL pool eviction.
 */

import type {
    CustomLayerInterface,
    CustomRenderMethodInput,
    Map as MapLibreMap,
} from 'maplibre-gl';
import { clampNumber } from 'src/cartography/geojsonStyleResolver';
import { clampLat } from 'src/geo/latLng';
import { resolveMarkerColor } from 'src/icons/spriteAtlas';

/** Canonical procedural hatch/stipple pattern names supported by the GPU shader. */
export type ProceduralHatchPattern =
    | 'diagonal-ne'
    | 'diagonal-nw'
    | 'crosshatch'
    | 'horizontal'
    | 'vertical'
    | 'dots'
    | 'sparse-dots';

/** Pattern names including short cartographic aliases accepted by {@link HatchPolygonFeature}. */
export type ProceduralHatchPatternInput =
    | ProceduralHatchPattern
    | 'diagonal'
    | 'diagonal-rev'
    | 'stipple';

/** Polygon feature descriptor rendered by {@link ProceduralHatchLayer}. */
export interface HatchPolygonFeature {
    /** GeoJSON polygon rings in `[lng, lat]` order (`rings[0]` outer, `rings[1..]` holes). */
    rings: readonly (readonly (readonly number[])[])[];
    /** Hatch or stipple pattern style. */
    pattern: ProceduralHatchPatternInput;
    /** CSS color string or ExtraMarkers named color alias. */
    color: string;
    /** Logical pattern spacing in CSS pixels (clamped to `[4, 48]`, default `10`). */
    spacing?: number;
    /** Pattern opacity in `[0, 1]` (default `0.55`). */
    opacity?: number;
    /** Logical stroke width in CSS pixels (default `1.3`). */
    lineWidth?: number;
}

/** Triangulated 2D mesh returned by {@link triangulatePolygonWithHoles}. */
export interface TriangulatedMesh {
    /** Flat interleaved 2D coordinates `[x0, y0, x1, y1, ...]`. */
    vertices: number[];
    /** Triangle vertex index triplets `[i0, i1, i2, ...]`. */
    indices: number[];
}

/** MapLibre custom layer map handle subset needed by {@link ProceduralHatchLayer}. */
interface ProceduralHatchMapLike {
    triggerRepaint?: () => void;
    getPixelRatio?: () => number;
}

const PATTERN_CODE: Readonly<Record<ProceduralHatchPattern, number>> = {
    'diagonal-ne': 0,
    'diagonal-nw': 1,
    crosshatch: 2,
    horizontal: 3,
    vertical: 4,
    dots: 5,
    'sparse-dots': 6,
};

const EPSILON = 1e-12;
const MAX_UINT16_VERTICES = 65_535;

/**
 * Normalize a hatch/stipple pattern input (including short aliases `'diagonal'`,
 * `'diagonal-rev'`, `'stipple'`) into one of the 7 canonical shader patterns.
 *
 * @param raw Candidate pattern name.
 * @returns Canonical {@link ProceduralHatchPattern} (defaults to `'diagonal-ne'`).
 */
export function normalizeProceduralHatchPattern(
    raw: string,
): ProceduralHatchPattern {
    switch (raw.trim().toLowerCase()) {
        case 'diagonal':
        case 'diagonal-ne':
            return 'diagonal-ne';
        case 'diagonal-rev':
        case 'diagonal-nw':
            return 'diagonal-nw';
        case 'crosshatch':
            return 'crosshatch';
        case 'horizontal':
            return 'horizontal';
        case 'vertical':
            return 'vertical';
        case 'dots':
            return 'dots';
        case 'stipple':
        case 'sparse-dots':
            return 'sparse-dots';
        default:
            return 'diagonal-ne';
    }
}

/**
 * Detect whether `gl` is a WebGL2 context (handles both native browser
 * `WebGL2RenderingContext` and lightweight unit-test mock objects).
 *
 * @param gl Candidate WebGL rendering context.
 * @returns `true` if `gl` supports WebGL2 features; `false` otherwise.
 */
function isWebGL2Context(
    gl: WebGLRenderingContext | WebGL2RenderingContext,
): gl is WebGL2RenderingContext {
    if (
        typeof WebGL2RenderingContext !== 'undefined' &&
        gl instanceof WebGL2RenderingContext
    ) {
        return true;
    }
    const candidate = gl as Partial<WebGL2RenderingContext>;
    if (
        typeof candidate.createVertexArray === 'function' &&
        typeof candidate.deleteVertexArray === 'function' &&
        typeof candidate.bindVertexArray === 'function'
    ) {
        return true;
    }
    if (
        typeof gl.getParameter === 'function' &&
        typeof gl.VERSION === 'number'
    ) {
        const version: unknown = gl.getParameter(gl.VERSION);
        if (typeof version === 'string' && /webgl\s*2/i.test(version)) {
            return true;
        }
    }
    return false;
}

/**
 * Check whether the active WebGL context supports screen-space `fwidth()`
 * procedural hatch rendering (either WebGL2 natively, or WebGL1 with the
 * `OES_standard_derivatives` extension).
 *
 * @param gl Active WebGL1/WebGL2 context, or `null`/`undefined`.
 * @returns `true` when procedural GPU hatching is supported; `false` otherwise.
 */
export function supportsProceduralHatch(
    gl: WebGLRenderingContext | WebGL2RenderingContext | null | undefined,
): boolean {
    if (!gl) {
        return false;
    }
    if (isWebGL2Context(gl)) {
        return true;
    }
    if (typeof gl.getExtension === 'function') {
        return Boolean(gl.getExtension('OES_standard_derivatives'));
    }
    return false;
}

/**
 * Project a WGS84 `[lng, lat]` pair into normalized Web Mercator `[0..1]` space
 * matching MapLibre GL's `MercatorCoordinate` world coordinates.
 *
 * @param lng Longitude in degrees.
 * @param lat Latitude in degrees.
 * @returns `[x, y]` in `[0..1]` Web Mercator space.
 */
export function lngLatToMercator01(lng: number, lat: number): [number, number] {
    const x = (lng + 180) / 360;
    const clamped = clampLat(lat);
    const sin = Math.sin((clamped * Math.PI) / 180);
    const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
    return [x, y];
}

/**
 * Parse a CSS color string (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`,
 * `rgb(...)`, `rgba(...)`, or ExtraMarkers color alias) into normalized
 * `[r, g, b, a]` channels in `[0..1]`.
 *
 * @param raw Raw CSS or ExtraMarkers color string.
 * @param opacityMultiplier Opacity multiplier in `[0..1]` applied to alpha.
 * @returns Normalized `[r, g, b, a]` tuple in `[0..1]`.
 */
export function parseCssColorToRgba(
    raw: string,
    opacityMultiplier = 1,
): [number, number, number, number] {
    const opacity = clampNumber(opacityMultiplier, 0, 1, 0.55);
    const resolved = resolveMarkerColor(raw, '#2563eb').trim().toLowerCase();

    const hexMatch =
        /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(resolved);
    if (hexMatch) {
        const hex = hexMatch[1];
        if (hex.length === 3 || hex.length === 4) {
            const r = Number.parseInt(hex[0] + hex[0], 16) / 255;
            const g = Number.parseInt(hex[1] + hex[1], 16) / 255;
            const b = Number.parseInt(hex[2] + hex[2], 16) / 255;
            const a =
                hex.length === 4
                    ? Number.parseInt(hex[3] + hex[3], 16) / 255
                    : 1;
            return [r, g, b, a * opacity];
        }
        const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
        const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
        const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
        const a =
            hex.length === 8 ? Number.parseInt(hex.slice(6, 8), 16) / 255 : 1;
        return [r, g, b, a * opacity];
    }

    const rgbMatch =
        /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(
            resolved,
        );
    if (rgbMatch) {
        const r =
            Math.min(255, Math.max(0, Number.parseFloat(rgbMatch[1]))) / 255;
        const g =
            Math.min(255, Math.max(0, Number.parseFloat(rgbMatch[2]))) / 255;
        const b =
            Math.min(255, Math.max(0, Number.parseFloat(rgbMatch[3]))) / 255;
        let a = 1;
        if (rgbMatch[4] !== undefined) {
            a = rgbMatch[4].endsWith('%')
                ? Number.parseFloat(rgbMatch[4]) / 100
                : Number.parseFloat(rgbMatch[4]);
            a = clampNumber(a, 0, 1, 1);
        }
        return [r, g, b, a * opacity];
    }

    // Safe fallback blue (#2563eb)
    return [37 / 255, 99 / 255, 235 / 255, opacity];
}

// ============================================================================
// Pure Zero-Dependency Ear-Clipping Triangulator with Hole Bridging
// ============================================================================

interface Vec2 {
    x: number;
    y: number;
}

/**
 * Strip duplicate consecutive / closing vertices and validate finiteness.
 *
 * @param ring Raw 2D coordinate ring.
 * @returns Cleaned ring of finite 2D points, or empty array if invalid.
 */
function cleanRing(ring: readonly (readonly number[])[]): Vec2[] {
    const out: Vec2[] = [];
    for (const pt of ring) {
        if (!pt || pt.length < 2) return [];
        const x = pt[0];
        const y = pt[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) return [];
        const prev = out[out.length - 1];
        if (
            prev &&
            Math.abs(prev.x - x) <= EPSILON &&
            Math.abs(prev.y - y) <= EPSILON
        ) {
            continue;
        }
        out.push({ x, y });
    }
    if (out.length >= 2) {
        const first = out[0];
        const last = out[out.length - 1];
        if (
            Math.abs(first.x - last.x) <= EPSILON &&
            Math.abs(first.y - last.y) <= EPSILON
        ) {
            out.pop();
        }
    }
    return out;
}

/**
 * Compute twice the signed area of a closed 2D ring (`> 0` for CCW, `< 0` for CW).
 *
 * @param ring Cleaned 2D vertex ring.
 * @returns Twice the signed area.
 */
function signedArea2(ring: readonly Vec2[]): number {
    let sum = 0;
    const n = ring.length;
    for (let i = 0; i < n; i++) {
        const a = ring[i];
        const b = ring[(i + 1) % n];
        sum += a.x * b.y - b.x * a.y;
    }
    return sum;
}

/**
 * Compute the 2D cross product `(b - a) x (c - a)`.
 *
 * @param a First point.
 * @param b Second point.
 * @param c Third point.
 * @returns Scalar z-component of the cross product.
 */
function cross2(a: Vec2, b: Vec2, c: Vec2): number {
    return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

/**
 * Check whether two 2D points are coincident within `EPSILON`.
 *
 * @param a First point.
 * @param b Second point.
 * @returns `true` if coincident.
 */
function pointsEqual(a: Vec2, b: Vec2): boolean {
    return Math.abs(a.x - b.x) <= EPSILON && Math.abs(a.y - b.y) <= EPSILON;
}

/**
 * Test whether point `p` lies inside or on the boundary of CCW triangle `(a, b, c)`.
 *
 * @param p Query point.
 * @param a Triangle vertex A.
 * @param b Triangle vertex B.
 * @param c Triangle vertex C.
 * @returns `true` when `p` is inside or on `(a, b, c)`.
 */
function pointInTriangle(p: Vec2, a: Vec2, b: Vec2, c: Vec2): boolean {
    const c1 = cross2(a, b, p);
    const c2 = cross2(b, c, p);
    const c3 = cross2(c, a, p);
    return c1 >= -EPSILON && c2 >= -EPSILON && c3 >= -EPSILON;
}

/**
 * Find the bridge vertex index on `outer` visible from a hole's rightmost vertex `m`
 * using David Eberly's horizontal `+x` ray intersection algorithm.
 *
 * @param outer Current outer polygon ring (CCW).
 * @param m Rightmost vertex of the hole being bridged.
 * @returns Index into `outer` for splicing the bridge edge.
 */
function findHoleBridgeIndex(outer: readonly Vec2[], m: Vec2): number {
    const n = outer.length;
    let bestIntersectX = Number.POSITIVE_INFINITY;
    let edgeIdx = -1;

    for (let i = 0; i < n; i++) {
        const a = outer[i];
        const b = outer[(i + 1) % n];
        // Consider edges straddling m.y (horizontal ray +x from m)
        const minY = Math.min(a.y, b.y);
        const maxY = Math.max(a.y, b.y);
        if (m.y < minY - EPSILON || m.y > maxY + EPSILON) {
            continue;
        }
        const dy = b.y - a.y;
        if (Math.abs(dy) <= EPSILON) {
            // Horizontal edge at m.y
            const candidateX = Math.max(a.x, b.x);
            if (candidateX >= m.x - EPSILON) {
                const nearX =
                    Math.min(a.x, b.x) >= m.x - EPSILON
                        ? Math.min(a.x, b.x)
                        : candidateX;
                if (nearX < bestIntersectX) {
                    bestIntersectX = nearX;
                    edgeIdx = i;
                }
            }
            continue;
        }
        const t = (m.y - a.y) / dy;
        if (t < -EPSILON || t > 1 + EPSILON) {
            continue;
        }
        const ix = a.x + t * (b.x - a.x);
        if (ix >= m.x - EPSILON && ix < bestIntersectX) {
            bestIntersectX = ix;
            edgeIdx = i;
        }
    }

    if (edgeIdx < 0) {
        // Fallback: closest outer vertex to m
        let closestIdx = 0;
        let closestDistSq = Number.POSITIVE_INFINITY;
        for (let i = 0; i < n; i++) {
            const dx = outer[i].x - m.x;
            const dy = outer[i].y - m.y;
            const d2 = dx * dx + dy * dy;
            if (d2 < closestDistSq) {
                closestDistSq = d2;
                closestIdx = i;
            }
        }
        return closestIdx;
    }

    const ea = outer[edgeIdx];
    const eb = outer[(edgeIdx + 1) % n];
    const intersectPt: Vec2 = { x: bestIntersectX, y: m.y };

    // Choose candidate bridge vertex P as endpoint of intersected edge with larger x
    let pIdx: number;
    if (Math.abs(ea.x - eb.x) <= EPSILON) {
        const da = (ea.x - m.x) * (ea.x - m.x) + (ea.y - m.y) * (ea.y - m.y);
        const db = (eb.x - m.x) * (eb.x - m.x) + (eb.y - m.y) * (eb.y - m.y);
        pIdx = da <= db ? edgeIdx : (edgeIdx + 1) % n;
    } else {
        pIdx = ea.x > eb.x ? edgeIdx : (edgeIdx + 1) % n;
    }

    const p = outer[pIdx];
    if (pointsEqual(intersectPt, p)) {
        return pIdx;
    }

    // Check reflex vertices inside triangle (m, intersectPt, p)
    const triCCW = cross2(m, intersectPt, p) >= 0;
    const tA = m;
    const tB = triCCW ? intersectPt : p;
    const tC = triCCW ? p : intersectPt;

    let bestIdx = pIdx;
    let bestAngle = Number.POSITIVE_INFINITY;
    let bestDistSq = Number.POSITIVE_INFINITY;

    for (let i = 0; i < n; i++) {
        if (i === pIdx) continue;
        const v = outer[i];
        if (pointsEqual(v, m) || pointsEqual(v, p)) continue;
        const prev = outer[(i - 1 + n) % n];
        const next = outer[(i + 1) % n];
        // Reflex vertex in CCW outer ring has cross(prev, v, next) < 0
        if (cross2(prev, v, next) >= 0) continue;
        if (!pointInTriangle(v, tA, tB, tC)) continue;

        const dx = v.x - m.x;
        const dy = Math.abs(v.y - m.y);
        const angle = Math.atan2(dy, Math.max(dx, EPSILON));
        const distSq = dx * dx + dy * dy;
        if (
            angle < bestAngle - EPSILON ||
            (Math.abs(angle - bestAngle) <= EPSILON && distSq < bestDistSq)
        ) {
            bestAngle = angle;
            bestDistSq = distSq;
            bestIdx = i;
        }
    }

    return bestIdx;
}

/**
 * Triangulate a 2D polygon with optional interior holes into triangle vertex and
 * index arrays using Eberly hole bridging and ear clipping.
 *
 * Safely handles convex polygons, concave polygons, multiple holes, reversed
 * winding orders, closing duplicate points, and degenerate rings (returning an
 * empty mesh instead of throwing or looping).
 *
 * @param rings Array of 2D rings (`rings[0]` outer ring, `rings[1..]` optional hole rings).
 * @returns Flat `{ vertices, indices }` triangle mesh.
 */
export function triangulatePolygonWithHoles(
    rings: readonly (readonly (readonly number[])[])[],
): TriangulatedMesh {
    if (!rings || rings.length === 0) {
        return { vertices: [], indices: [] };
    }

    let outer = cleanRing(rings[0]);
    if (outer.length < 3) {
        return { vertices: [], indices: [] };
    }
    const outerArea = signedArea2(outer);
    if (Math.abs(outerArea) <= 1e-18) {
        return { vertices: [], indices: [] };
    }
    if (outerArea < 0) {
        outer = outer.slice().reverse();
    }

    // Collect valid holes oriented CW (negative signedArea2) and sort by max-x descending
    const holes: { ring: Vec2[]; maxXIdx: number; maxX: number }[] = [];
    for (let r = 1; r < rings.length; r++) {
        let hole = cleanRing(rings[r]);
        if (hole.length < 3) continue;
        const area = signedArea2(hole);
        if (Math.abs(area) <= 1e-18) continue;
        if (area > 0) {
            hole = hole.slice().reverse();
        }
        let maxXIdx = 0;
        let maxX = hole[0].x;
        for (let i = 1; i < hole.length; i++) {
            if (hole[i].x > maxX) {
                maxX = hole[i].x;
                maxXIdx = i;
            }
        }
        holes.push({ ring: hole, maxXIdx, maxX });
    }

    holes.sort((a, b) => b.maxX - a.maxX);

    // Bridge each hole into the outer ring to form a single simple polygon
    for (const hole of holes) {
        const m = hole.ring[hole.maxXIdx];
        const bridgeIdx = findHoleBridgeIndex(outer, m);
        const hLen = hole.ring.length;
        const spliced: Vec2[] = [];
        for (let i = 0; i <= bridgeIdx; i++) {
            spliced.push(outer[i]);
        }
        for (let k = 0; k < hLen; k++) {
            spliced.push(hole.ring[(hole.maxXIdx + k) % hLen]);
        }
        // Return bridge edge back to bridge vertex
        spliced.push(hole.ring[hole.maxXIdx]);
        spliced.push(outer[bridgeIdx]);
        for (let i = bridgeIdx + 1; i < outer.length; i++) {
            spliced.push(outer[i]);
        }
        outer = spliced;
    }

    // Build flat vertex buffer and active polygon index cycle
    const vertices: number[] = [];
    const active: number[] = [];
    for (let i = 0; i < outer.length; i++) {
        vertices.push(outer[i].x, outer[i].y);
        active.push(i);
    }

    const indices: number[] = [];
    const maxIterations = Math.max(active.length * active.length, 64);
    let iterations = 0;

    while (active.length > 3 && iterations < maxIterations) {
        iterations++;
        let earClipped = false;
        const len = active.length;

        // First collapse any adjacent coincident vertices created by bridge clipping
        let collapsed = false;
        for (let i = 0; i < len; i++) {
            const curr = outer[active[i]];
            const next = outer[active[(i + 1) % len]];
            if (pointsEqual(curr, next)) {
                active.splice(i, 1);
                collapsed = true;
                break;
            }
        }
        if (collapsed) {
            continue;
        }

        // Strict ear pass (convex vertex with no other polygon vertex inside triangle)
        for (let i = 0; i < len; i++) {
            const prevIdx = active[(i - 1 + len) % len];
            const currIdx = active[i];
            const nextIdx = active[(i + 1) % len];
            const a = outer[prevIdx];
            const b = outer[currIdx];
            const c = outer[nextIdx];

            if (cross2(a, b, c) <= EPSILON) {
                continue;
            }

            let containsOther = false;
            for (let j = 0; j < len; j++) {
                const testIdx = active[j];
                if (
                    testIdx === prevIdx ||
                    testIdx === currIdx ||
                    testIdx === nextIdx
                ) {
                    continue;
                }
                const p = outer[testIdx];
                if (
                    pointsEqual(p, a) ||
                    pointsEqual(p, b) ||
                    pointsEqual(p, c)
                ) {
                    continue;
                }
                if (pointInTriangle(p, a, b, c)) {
                    containsOther = true;
                    break;
                }
            }

            if (!containsOther) {
                indices.push(prevIdx, currIdx, nextIdx);
                active.splice(i, 1);
                earClipped = true;
                break;
            }
        }

        if (!earClipped) {
            // Relaxed pass: drop collinear/degenerate spike vertices to guarantee termination
            let droppedCollinear = false;
            for (let i = 0; i < len; i++) {
                const prevIdx = active[(i - 1 + len) % len];
                const currIdx = active[i];
                const nextIdx = active[(i + 1) % len];
                const a = outer[prevIdx];
                const b = outer[currIdx];
                const c = outer[nextIdx];
                const area = cross2(a, b, c);
                if (Math.abs(area) <= EPSILON) {
                    active.splice(i, 1);
                    droppedCollinear = true;
                    break;
                }
            }
            if (!droppedCollinear) {
                // Final fallback: clip the sharpest convex vertex so self-touching bridges finish cleanly
                let bestI = -1;
                let bestCross = 0;
                for (let i = 0; i < len; i++) {
                    const a = outer[active[(i - 1 + len) % len]];
                    const b = outer[active[i]];
                    const c = outer[active[(i + 1) % len]];
                    const cr = cross2(a, b, c);
                    if (cr > bestCross) {
                        bestCross = cr;
                        bestI = i;
                    }
                }
                if (bestI >= 0) {
                    const prevIdx = active[(bestI - 1 + len) % len];
                    const currIdx = active[bestI];
                    const nextIdx = active[(bestI + 1) % len];
                    indices.push(prevIdx, currIdx, nextIdx);
                    active.splice(bestI, 1);
                } else {
                    break;
                }
            }
        }
    }

    if (active.length === 3) {
        const a = outer[active[0]];
        const b = outer[active[1]];
        const c = outer[active[2]];
        if (Math.abs(cross2(a, b, c)) > 1e-18) {
            indices.push(active[0], active[1], active[2]);
        }
    }

    if (indices.length === 0) {
        return { vertices: [], indices: [] };
    }
    return { vertices, indices };
}

// ============================================================================
// GLSL Shader Sources (WebGL2 ES 3.00 & WebGL1 ES 1.00 + OES_standard_derivatives)
// ============================================================================

const VERTEX_SHADER_ES300 = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
in vec2 a_pos;
void main() {
    gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_ES300 = `#version 300 es
precision highp float;
uniform vec4 u_color;
uniform float u_spacing;
uniform float u_pixelRatio;
uniform float u_lineWidth;
uniform int u_pattern;
out vec4 fragColor;

float lineCoverage(float coord, float period, float halfStroke, float invDpr) {
    float dist = abs(mod(coord + period * 0.5, period) - period * 0.5);
    float w = max(fwidth(coord), 0.5 * invDpr);
    return 1.0 - smoothstep(halfStroke - w * 0.5, halfStroke + w * 0.5, dist);
}

void main() {
    float invDpr = 1.0 / max(u_pixelRatio, 1.0);
    vec2 p = gl_FragCoord.xy * invDpr;
    float s = max(u_spacing, 4.0);
    float halfStroke = max(0.35, u_lineWidth * 0.5);
    float cov = 0.0;

    if (u_pattern == 0) {
        float period = s * 0.70710678;
        cov = lineCoverage((p.x - p.y) * 0.70710678, period, halfStroke, invDpr);
    } else if (u_pattern == 1) {
        float period = s * 0.70710678;
        cov = lineCoverage((p.x + p.y) * 0.70710678, period, halfStroke, invDpr);
    } else if (u_pattern == 2) {
        float period = s * 0.70710678;
        float c1 = lineCoverage((p.x - p.y) * 0.70710678, period, halfStroke, invDpr);
        float c2 = lineCoverage((p.x + p.y) * 0.70710678, period, halfStroke, invDpr);
        cov = max(c1, c2);
    } else if (u_pattern == 3) {
        cov = lineCoverage(p.y, s, halfStroke, invDpr);
    } else if (u_pattern == 4) {
        cov = lineCoverage(p.x, s, halfStroke, invDpr);
    } else if (u_pattern == 5) {
        vec2 cell = mod(p, s) - vec2(s * 0.5);
        float dist = length(cell);
        float radius = max(1.2, s * 0.16);
        float w = max(max(fwidth(p.x), fwidth(p.y)), 0.5 * invDpr);
        cov = 1.0 - smoothstep(radius - w * 0.5, radius + w * 0.5, dist);
    } else {
        vec2 tile = mod(p, s * 2.0);
        float d1 = length(tile - vec2(s * 0.5, s * 0.5));
        float d2 = length(tile - vec2(s * 1.5, s * 1.5));
        float dist = min(d1, d2);
        float radius = max(1.2, s * 0.15);
        float w = max(max(fwidth(p.x), fwidth(p.y)), 0.5 * invDpr);
        cov = 1.0 - smoothstep(radius - w * 0.5, radius + w * 0.5, dist);
    }

    float alpha = clamp(cov * u_color.a, 0.0, 1.0);
    if (alpha <= 0.001) {
        discard;
    }
    fragColor = vec4(u_color.rgb * alpha, alpha);
}
`;

const VERTEX_SHADER_ES100 = `precision highp float;
uniform mat4 u_matrix;
attribute vec2 a_pos;
void main() {
    gl_Position = u_matrix * vec4(a_pos, 0.0, 1.0);
}
`;

const FRAGMENT_SHADER_ES100 = `#extension GL_OES_standard_derivatives : enable
precision highp float;
uniform vec4 u_color;
uniform float u_spacing;
uniform float u_pixelRatio;
uniform float u_lineWidth;
uniform int u_pattern;

float lineCoverage(float coord, float period, float halfStroke, float invDpr) {
    float dist = abs(mod(coord + period * 0.5, period) - period * 0.5);
    float w = max(fwidth(coord), 0.5 * invDpr);
    return 1.0 - smoothstep(halfStroke - w * 0.5, halfStroke + w * 0.5, dist);
}

void main() {
    float invDpr = 1.0 / max(u_pixelRatio, 1.0);
    vec2 p = gl_FragCoord.xy * invDpr;
    float s = max(u_spacing, 4.0);
    float halfStroke = max(0.35, u_lineWidth * 0.5);
    float cov = 0.0;

    if (u_pattern == 0) {
        float period = s * 0.70710678;
        cov = lineCoverage((p.x - p.y) * 0.70710678, period, halfStroke, invDpr);
    } else if (u_pattern == 1) {
        float period = s * 0.70710678;
        cov = lineCoverage((p.x + p.y) * 0.70710678, period, halfStroke, invDpr);
    } else if (u_pattern == 2) {
        float period = s * 0.70710678;
        float c1 = lineCoverage((p.x - p.y) * 0.70710678, period, halfStroke, invDpr);
        float c2 = lineCoverage((p.x + p.y) * 0.70710678, period, halfStroke, invDpr);
        cov = max(c1, c2);
    } else if (u_pattern == 3) {
        cov = lineCoverage(p.y, s, halfStroke, invDpr);
    } else if (u_pattern == 4) {
        cov = lineCoverage(p.x, s, halfStroke, invDpr);
    } else if (u_pattern == 5) {
        vec2 cell = mod(p, s) - vec2(s * 0.5);
        float dist = length(cell);
        float radius = max(1.2, s * 0.16);
        float w = max(max(fwidth(p.x), fwidth(p.y)), 0.5 * invDpr);
        cov = 1.0 - smoothstep(radius - w * 0.5, radius + w * 0.5, dist);
    } else {
        vec2 tile = mod(p, s * 2.0);
        float d1 = length(tile - vec2(s * 0.5, s * 0.5));
        float d2 = length(tile - vec2(s * 1.5, s * 1.5));
        float dist = min(d1, d2);
        float radius = max(1.2, s * 0.15);
        float w = max(max(fwidth(p.x), fwidth(p.y)), 0.5 * invDpr);
        cov = 1.0 - smoothstep(radius - w * 0.5, radius + w * 0.5, dist);
    }

    float alpha = clamp(cov * u_color.a, 0.0, 1.0);
    if (alpha <= 0.001) {
        discard;
    }
    gl_FragColor = vec4(u_color.rgb * alpha, alpha);
}
`;

interface GpuBatch {
    patternCode: number;
    rgba: [number, number, number, number];
    spacing: number;
    lineWidth: number;
    originX: number;
    originY: number;
    vbo: WebGLBuffer;
    ibo: WebGLBuffer;
    vao: WebGLVertexArrayObject | null;
    indexCount: number;
    indexType: number;
}

interface CpuBatchBuilder {
    patternCode: number;
    rgba: [number, number, number, number];
    spacing: number;
    lineWidth: number;
    vertices: number[];
    indices: number[];
}

interface UniformLocations {
    matrix: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    spacing: WebGLUniformLocation | null;
    pixelRatio: WebGLUniformLocation | null;
    lineWidth: WebGLUniformLocation | null;
    pattern: WebGLUniformLocation | null;
}

/**
 * Extract the 4x4 Web Mercator-to-clip-space projection matrix from MapLibre v5's
 * {@link CustomRenderMethodInput} (or a direct `Float32Array`/`Float64Array`/`number[]`
 * matrix passed in unit tests).
 *
 * @param options Render input provided by MapLibre GL JS v5.
 * @returns Column-major 16-element matrix, or `null` if unavailable.
 */
function extractRenderMatrix(
    options:
        | CustomRenderMethodInput
        | Float32Array
        | Float64Array
        | number[]
        | undefined,
): Float32Array | Float64Array | number[] | null {
    if (!options) return null;
    if (
        Array.isArray(options) ||
        options instanceof Float32Array ||
        options instanceof Float64Array
    ) {
        return options.length >= 16 ? options : null;
    }
    const main = options.defaultProjectionData?.mainMatrix;
    if (main && main.length >= 16) {
        return main as unknown as Float32Array | Float64Array | number[];
    }
    const mvp = options.modelViewProjectionMatrix;
    if (mvp && mvp.length >= 16) {
        return mvp as unknown as Float32Array | Float64Array | number[];
    }
    return null;
}

/** Optional configuration for {@link ProceduralHatchLayer}. */
export interface ProceduralHatchLayerOptions {
    /** Maximum vertices per WebGL1 `UNSIGNED_SHORT` batch (defaults to `65_535`). */
    maxUint16Vertices?: number;
}

/**
 * Custom MapLibre GL v5 WebGL layer rendering mathematically anti-aliased
 * screen-space hatch and stipple fills (`fwidth()` + `smoothstep()`) with
 * zero texture memory.
 */
export class ProceduralHatchLayer implements CustomLayerInterface {
    /** Unique MapLibre layer identifier. */
    public readonly id: string;
    /** MapLibre custom layer discriminator (`'custom'`). */
    public readonly type = 'custom' as const;
    /** 2D translucent rendering mode for flat map overlays. */
    public readonly renderingMode = '2d' as const;

    private readonly maxUint16Vertices: number;
    private map: ProceduralHatchMapLike | null = null;
    private gl: WebGLRenderingContext | WebGL2RenderingContext | null = null;
    private isWebGL2 = false;
    private supportsUint32Indices = false;
    private supported = false;
    private visible = true;

    private program: WebGLProgram | null = null;
    private vertexShader: WebGLShader | null = null;
    private fragmentShader: WebGLShader | null = null;
    private posAttribLoc = -1;
    private uniforms: UniformLocations | null = null;

    private polygons: HatchPolygonFeature[] = [];
    private batches: GpuBatch[] = [];
    private dirty = false;
    private pendingDispose = false;
    private overflowed = false;
    private readonly translatedMatrix = new Float32Array(16);

    /**
     * Construct a new {@link ProceduralHatchLayer}.
     *
     * @param id Unique MapLibre layer ID (defaults to `'mv-procedural-hatch'`).
     * @param options Optional batch capacity configuration.
     */
    constructor(
        id: string = 'mv-procedural-hatch',
        options?: ProceduralHatchLayerOptions,
    ) {
        this.id = id;
        const cap = options?.maxUint16Vertices;
        this.maxUint16Vertices =
            typeof cap === 'number' && Number.isFinite(cap) && cap >= 3
                ? Math.min(MAX_UINT16_VERTICES, Math.floor(cap))
                : MAX_UINT16_VERTICES;
    }

    /**
     * Report whether this layer successfully initialized on a capable GPU context.
     * Callers (`GeoJsonGpuLayer`) can inspect this after `onAdd` to decide whether
     * to fall back to `SpriteAtlas` HiDPI `fill-pattern` sprites.
     *
     * @returns `true` if compiled and active on WebGL2 or WebGL1+derivatives.
     */
    public isSupported(): boolean {
        return this.supported;
    }

    /**
     * Toggle layer visibility without disposing compiled shaders or static VBOs.
     *
     * @param visible Whether hatched polygons should draw during `render()`.
     */
    public setVisible(visible: boolean): void {
        if (this.visible === visible) return;
        this.visible = visible;
        this.map?.triggerRepaint?.();
    }

    /**
     * Return whether the layer is currently visible.
     *
     * @returns `true` when visible; `false` when hidden.
     */
    public isVisible(): boolean {
        return this.visible;
    }

    /**
     * Return the number of polygons currently queued/uploaded for rendering.
     *
     * @returns Stored polygon feature count.
     */
    public getPolygonCount(): number {
        return this.polygons.length;
    }

    /**
     * Return the number of currently uploaded GPU draw batches (useful for diagnostics and tests).
     *
     * @returns Active GPU batch count.
     */
    public getBatchCount(): number {
        return this.batches.length;
    }

    /**
     * Return whether any polygon exceeded the active WebGL index-buffer capacity
     * (e.g. `> 65,535` vertices on WebGL1 without `OES_element_index_uint`) and
     * was skipped to prevent `Uint16` index wrap-around corruption.
     *
     * @returns `true` if one or more polygons were skipped due to index overflow.
     */
    public hasOverflowed(): boolean {
        return this.overflowed;
    }

    /**
     * Replace the set of hatched/stippled polygons rendered by this layer.
     * Marks GPU buffers dirty and schedules a repaint without touching WebGL
     * bindings outside `render()`.
     *
     * @param polygons Array of {@link HatchPolygonFeature} specifications.
     */
    public setPolygons(polygons: readonly HatchPolygonFeature[]): void {
        this.polygons = polygons.slice();
        this.dirty = true;
        this.pendingDispose = false;
        this.map?.triggerRepaint?.();
    }

    /**
     * Clear all polygons and schedule deferred GPU buffer disposal at the start
     * of the next `render()` (or `onRemove()`), avoiding WebGL state mutation
     * outside MapLibre's render pass.
     */
    public clear(): void {
        this.polygons = [];
        this.dirty = false;
        this.pendingDispose = true;
        this.overflowed = false;
        this.map?.triggerRepaint?.();
    }

    /**
     * MapLibre lifecycle hook invoked when the layer is added to the map.
     * Detects WebGL2 / `OES_standard_derivatives`, compiles the procedural
     * hatch shader program, and uploads any polygons set prior to mounting.
     *
     * @param map Hosting MapLibre GL map instance.
     * @param gl Active WebGL1 or WebGL2 rendering context.
     */
    public onAdd(
        map: MapLibreMap,
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        this.map = map;
        this.gl = gl;
        this.supported = supportsProceduralHatch(gl);
        if (!this.supported) {
            return;
        }

        this.isWebGL2 = isWebGL2Context(gl);
        this.supportsUint32Indices =
            this.isWebGL2 ||
            (typeof gl.getExtension === 'function' &&
                Boolean(gl.getExtension('OES_element_index_uint')));

        if (!this.compileProgram(gl)) {
            this.supported = false;
            this.disposeProgram(gl);
            return;
        }

        if (this.polygons.length > 0) {
            this.dirty = true;
            this.pendingDispose = false;
            this.map?.triggerRepaint?.();
        }
    }

    /**
     * MapLibre per-frame draw hook rendering all batched hatched polygons with
     * screen-space `fwidth()` anti-aliasing and Float64 batch-origin precision.
     *
     * @param gl Active WebGL1 or WebGL2 rendering context.
     * @param options MapLibre v5 custom render input containing projection matrices.
     */
    public render(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
        options: CustomRenderMethodInput,
    ): void {
        if (!this.supported || !this.program || !this.uniforms) {
            return;
        }
        if (this.pendingDispose) {
            this.disposeBatches(gl);
            this.pendingDispose = false;
        }
        if (this.dirty) {
            this.rebuildGpuBuffers(gl);
        }
        if (!this.visible || this.batches.length === 0) {
            return;
        }
        const matrix = extractRenderMatrix(options);
        if (!matrix) {
            return;
        }

        gl.useProgram(this.program);
        if (
            typeof gl.disable === 'function' &&
            typeof gl.CULL_FACE === 'number'
        ) {
            gl.disable(gl.CULL_FACE);
        }
        if (typeof gl.enable === 'function' && typeof gl.BLEND === 'number') {
            gl.enable(gl.BLEND);
        }
        if (
            typeof gl.blendFunc === 'function' &&
            typeof gl.ONE === 'number' &&
            typeof gl.ONE_MINUS_SRC_ALPHA === 'number'
        ) {
            gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
        }

        const pixelRatio = Math.max(1, this.map?.getPixelRatio?.() ?? 1);
        gl.uniform1f(this.uniforms.pixelRatio, pixelRatio);

        const gl2 = this.isWebGL2 ? (gl as WebGL2RenderingContext) : null;
        const tm = this.translatedMatrix;

        for (const batch of this.batches) {
            // Pre-translate u_matrix by the batch's Float64 Mercator centroid on the CPU
            // so Float32 vertex deltas render with 64-bit stability even at zoom 22.
            const ox = batch.originX;
            const oy = batch.originY;
            for (let i = 0; i < 12; i++) {
                tm[i] = matrix[i];
            }
            tm[12] = matrix[12] + matrix[0] * ox + matrix[4] * oy;
            tm[13] = matrix[13] + matrix[1] * ox + matrix[5] * oy;
            tm[14] = matrix[14] + matrix[2] * ox + matrix[6] * oy;
            tm[15] = matrix[15] + matrix[3] * ox + matrix[7] * oy;

            gl.uniformMatrix4fv(this.uniforms.matrix, false, tm);
            gl.uniform4f(
                this.uniforms.color,
                batch.rgba[0],
                batch.rgba[1],
                batch.rgba[2],
                batch.rgba[3],
            );
            gl.uniform1f(this.uniforms.spacing, batch.spacing);
            gl.uniform1f(this.uniforms.lineWidth, batch.lineWidth);
            gl.uniform1i(this.uniforms.pattern, batch.patternCode);

            if (gl2 && batch.vao) {
                gl2.bindVertexArray(batch.vao);
                gl.drawElements(
                    gl.TRIANGLES,
                    batch.indexCount,
                    batch.indexType,
                    0,
                );
                gl2.bindVertexArray(null);
            } else {
                gl.bindBuffer(gl.ARRAY_BUFFER, batch.vbo);
                if (this.posAttribLoc >= 0) {
                    gl.enableVertexAttribArray(this.posAttribLoc);
                    gl.vertexAttribPointer(
                        this.posAttribLoc,
                        2,
                        gl.FLOAT,
                        false,
                        0,
                        0,
                    );
                }
                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, batch.ibo);
                gl.drawElements(
                    gl.TRIANGLES,
                    batch.indexCount,
                    batch.indexType,
                    0,
                );
            }
        }
    }

    /**
     * MapLibre lifecycle hook invoked when the layer is removed from the map.
     * Deletes every allocated VBO, IBO, VAO, shader, and program to guarantee
     * zero VRAM leaks across mount/unmount cycles.
     *
     * @param _map Hosting MapLibre GL map instance.
     * @param gl Active WebGL1 or WebGL2 rendering context.
     */
    public onRemove(
        _map: MapLibreMap,
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        const targetGl = gl ?? this.gl;
        if (targetGl) {
            this.disposeBatches(targetGl);
            this.disposeProgram(targetGl);
        }
        this.gl = null;
        this.map = null;
        this.supported = false;
        this.isWebGL2 = false;
        this.supportsUint32Indices = false;
        this.posAttribLoc = -1;
        this.uniforms = null;
        this.pendingDispose = false;
        this.dirty = this.polygons.length > 0;
    }

    private compileProgram(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): boolean {
        const vertSrc = this.isWebGL2
            ? VERTEX_SHADER_ES300
            : VERTEX_SHADER_ES100;
        const fragSrc = this.isWebGL2
            ? FRAGMENT_SHADER_ES300
            : FRAGMENT_SHADER_ES100;

        const vs = this.compileShader(gl, gl.VERTEX_SHADER, vertSrc);
        if (!vs) return false;
        const fs = this.compileShader(gl, gl.FRAGMENT_SHADER, fragSrc);
        if (!fs) {
            gl.deleteShader(vs);
            return false;
        }

        const prog = gl.createProgram();
        if (!prog) {
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            return false;
        }

        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);

        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            gl.deleteProgram(prog);
            gl.deleteShader(vs);
            gl.deleteShader(fs);
            return false;
        }

        this.vertexShader = vs;
        this.fragmentShader = fs;
        this.program = prog;
        this.posAttribLoc = gl.getAttribLocation(prog, 'a_pos');
        this.uniforms = {
            matrix: gl.getUniformLocation(prog, 'u_matrix'),
            color: gl.getUniformLocation(prog, 'u_color'),
            spacing: gl.getUniformLocation(prog, 'u_spacing'),
            pixelRatio: gl.getUniformLocation(prog, 'u_pixelRatio'),
            lineWidth: gl.getUniformLocation(prog, 'u_lineWidth'),
            pattern: gl.getUniformLocation(prog, 'u_pattern'),
        };
        return true;
    }

    private compileShader(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
        type: number,
        source: string,
    ): WebGLShader | null {
        const shader = gl.createShader(type);
        if (!shader) return null;
        gl.shaderSource(shader, source);
        gl.compileShader(shader);
        if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
            gl.deleteShader(shader);
            return null;
        }
        return shader;
    }

    private rebuildGpuBuffers(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        this.disposeBatches(gl);
        this.dirty = false;
        this.pendingDispose = false;
        this.overflowed = false;
        if (this.polygons.length === 0) {
            return;
        }

        const maxVertsPerBatch = this.supportsUint32Indices
            ? Number.MAX_SAFE_INTEGER
            : this.maxUint16Vertices;
        const grouped = new Map<string, CpuBatchBuilder[]>();

        for (const poly of this.polygons) {
            if (!poly.rings || poly.rings.length === 0) continue;
            const mercatorRings: [number, number][][] = [];
            for (const ring of poly.rings) {
                const projected: [number, number][] = [];
                for (const coord of ring) {
                    if (
                        !coord ||
                        coord.length < 2 ||
                        !Number.isFinite(coord[0]) ||
                        !Number.isFinite(coord[1])
                    ) {
                        continue;
                    }
                    projected.push(lngLatToMercator01(coord[0], coord[1]));
                }
                if (projected.length >= 3) {
                    mercatorRings.push(projected);
                }
            }
            if (mercatorRings.length === 0) continue;

            const mesh = triangulatePolygonWithHoles(mercatorRings);
            if (mesh.indices.length === 0) continue;

            const canonicalPattern = normalizeProceduralHatchPattern(
                poly.pattern,
            );
            const patternCode = PATTERN_CODE[canonicalPattern];
            const spacing = Math.round(clampNumber(poly.spacing, 4, 48, 10));
            const opacity = clampNumber(poly.opacity, 0, 1, 0.55);
            const defaultLineWidth = spacing <= 6 ? 1.1 : 1.35;
            const lineWidth = clampNumber(
                poly.lineWidth,
                0.5,
                8,
                defaultLineWidth,
            );
            const rgba = parseCssColorToRgba(poly.color, opacity);
            const key = `${patternCode}|${spacing}|${lineWidth.toFixed(2)}|${rgba[0].toFixed(3)},${rgba[1].toFixed(3)},${rgba[2].toFixed(3)},${rgba[3].toFixed(3)}`;

            let bucketList = grouped.get(key);
            if (!bucketList) {
                bucketList = [];
                grouped.set(key, bucketList);
            }

            const vertCount = mesh.vertices.length / 2;
            if (vertCount > maxVertsPerBatch) {
                this.overflowed = true;
                continue;
            }
            let builder = bucketList[bucketList.length - 1];
            if (
                !builder ||
                builder.vertices.length / 2 + vertCount > maxVertsPerBatch
            ) {
                builder = {
                    patternCode,
                    rgba,
                    spacing,
                    lineWidth,
                    vertices: [],
                    indices: [],
                };
                bucketList.push(builder);
            }

            const baseVertex = builder.vertices.length / 2;
            for (let i = 0; i < mesh.vertices.length; i++) {
                builder.vertices.push(mesh.vertices[i]);
            }
            for (let i = 0; i < mesh.indices.length; i++) {
                builder.indices.push(baseVertex + mesh.indices[i]);
            }
        }

        const gl2 = this.isWebGL2 ? (gl as WebGL2RenderingContext) : null;

        for (const bucketList of grouped.values()) {
            for (const builder of bucketList) {
                if (builder.indices.length === 0) continue;
                const vbo = gl.createBuffer();
                const ibo = gl.createBuffer();
                if (!vbo || !ibo) {
                    if (vbo) gl.deleteBuffer(vbo);
                    if (ibo) gl.deleteBuffer(ibo);
                    continue;
                }

                const batchVertCount = builder.vertices.length / 2;
                let sumX = 0;
                let sumY = 0;
                for (let i = 0; i < builder.vertices.length; i += 2) {
                    sumX += builder.vertices[i];
                    sumY += builder.vertices[i + 1];
                }
                const originX = batchVertCount > 0 ? sumX / batchVertCount : 0;
                const originY = batchVertCount > 0 ? sumY / batchVertCount : 0;
                const relativeVertices = new Float32Array(
                    builder.vertices.length,
                );
                for (let i = 0; i < builder.vertices.length; i += 2) {
                    relativeVertices[i] = builder.vertices[i] - originX;
                    relativeVertices[i + 1] = builder.vertices[i + 1] - originY;
                }

                const useUint32 =
                    this.supportsUint32Indices &&
                    batchVertCount > this.maxUint16Vertices;
                const indexArray = useUint32
                    ? new Uint32Array(builder.indices)
                    : new Uint16Array(builder.indices);
                const indexType = useUint32
                    ? gl.UNSIGNED_INT
                    : gl.UNSIGNED_SHORT;

                let vao: WebGLVertexArrayObject | null = null;
                if (gl2) {
                    vao = gl2.createVertexArray();
                    if (vao) {
                        gl2.bindVertexArray(vao);
                    }
                }

                gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
                gl.bufferData(
                    gl.ARRAY_BUFFER,
                    relativeVertices,
                    gl.STATIC_DRAW,
                );
                if (vao && this.posAttribLoc >= 0) {
                    gl.enableVertexAttribArray(this.posAttribLoc);
                    gl.vertexAttribPointer(
                        this.posAttribLoc,
                        2,
                        gl.FLOAT,
                        false,
                        0,
                        0,
                    );
                }

                gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo);
                gl.bufferData(
                    gl.ELEMENT_ARRAY_BUFFER,
                    indexArray,
                    gl.STATIC_DRAW,
                );

                if (gl2 && vao) {
                    gl2.bindVertexArray(null);
                }

                this.batches.push({
                    patternCode: builder.patternCode,
                    rgba: builder.rgba,
                    spacing: builder.spacing,
                    lineWidth: builder.lineWidth,
                    originX,
                    originY,
                    vbo,
                    ibo,
                    vao,
                    indexCount: indexArray.length,
                    indexType,
                });
            }
        }
    }

    private disposeBatches(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        const gl2 = this.isWebGL2 ? (gl as WebGL2RenderingContext) : null;
        for (const batch of this.batches) {
            if (gl2 && batch.vao) {
                gl2.deleteVertexArray(batch.vao);
            }
            gl.deleteBuffer(batch.vbo);
            gl.deleteBuffer(batch.ibo);
        }
        this.batches = [];
    }

    private disposeProgram(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        if (this.program) {
            gl.deleteProgram(this.program);
            this.program = null;
        }
        if (this.vertexShader) {
            gl.deleteShader(this.vertexShader);
            this.vertexShader = null;
        }
        if (this.fragmentShader) {
            gl.deleteShader(this.fragmentShader);
            this.fragmentShader = null;
        }
    }
}
