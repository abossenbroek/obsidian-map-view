/**
 * @module engine/proceduralHatchLayer
 *
 * Technique #3 — Zero-Aliasing Screen-Space GPU Hatches & Stipples for Pure-WebGL v7.0.
 *
 * Implements MapLibre GL JS v5's {@link CustomLayerInterface} (`type: 'custom'`,
 * `renderingMode: '2d'`) to render hatched and stippled GeoJSON polygons directly
 * on the GPU using GLSL screen-space `fwidth()` / `smoothstep()` anti-aliasing
 * anchored to terrain coordinates via `u_patternAnchor`.
 *
 * @remarks
 * Key behavioral invariants:
 * - **Zero texture memory & continuous `fwidth()` anti-aliasing**: all 7 patterns
 *   (`diagonal-ne`, `diagonal-nw`, `crosshatch`, `horizontal`, `vertical`, `dots`,
 *   `sparse-dots`) are evaluated analytically per fragment via `fwidth()` + `smoothstep()`,
 *   staying razor-sharp across arbitrary zoom, rotation, pitch, and DPR without mipmap blur.
 * - **Shared frame-level terrain-locked phase anchoring (`u_patternAnchor`)**: once per
 *   frame per `wrapPx = spacing * 2 * pixelRatio` (the LCM of single-period hatches and
 *   the `2x`-period `sparse-dots` checkerboard), the viewport center is snapped in Float64
 *   to the world-aligned grid of spacing `gridL = wrapPx / (512 * 2^zoom * pixelRatio)`
 *   and projected to viewport pixel space modulo `wrapPx`. Every batch and world copy
 *   sharing that `wrapPx` receives the exact same `u_patternAnchor`, eliminating phase
 *   seams across adjacent `2^-10` spatial cells, solo batches, `Uint16` splits, and
 *   world copies while keeping screen-space patterns locked to terrain during panning.
 * - **Scale-invariant `[0, 1]` normalization + eager `earcut` triangulation**: `setPolygons()`
 *   unwraps antimeridian crossings and normalizes every polygon's outer+hole rings into a
 *   per-polygon `[0, 1]` bounding frame before invoking `earcut`. Raw Web Mercator `[0, 1]`
 *   deltas for sub-40 m parcels or building footprints are `~1e-7..1e-6`, where unnormalized
 *   triangulation loses precision or drops ears. All CPU meshing runs eagerly in `setPolygons()`
 *   and NEVER inside `render()`, keeping pan/zoom frames allocation- and triangulation-free.
 * - **Spatial-cell (`2^-10` ≈ 39.1 km) Float64 origin pre-translation**: WebGL `Float32`
 *   attributes have only ~24 bits of mantissa (~2.4 m quantization globally), so batches are
 *   partitioned into `2^-10` Mercator cells (with dedicated solo batches for spans `> 2^-10`)
 *   and translated relative to a Float64 `(originX, originY)` on CPU while column 3 of
 *   `u_matrix` is shifted in Float64 per frame. Cell-batched polygons (`<= 2^-10` span)
 *   achieve sub-millimeter precision at z22, while very large solo polygons spanning
 *   `> 2^-10` have Float32 precision bounded by their own half-span (roughly `~1 m` for
 *   continental extents).
 * - **Antimeridian unwrapping & world-copy loop**: rings unwrap consecutive longitudes so
 *   `|deltaLng| <= 180°` and `render()` draws every integer world-copy offset `k` in `[-4, 4]`
 *   intersecting the visible Mercator X span (plus `±1` wrapped copies for dateline-crossing
 *   batches even when `renderWorldCopies` is disabled).
 * - **WebGL1 isolation, `Uint16` overflow guard, & context-loss recovery**: runs on WebGL2
 *   (GLSL ES 3.00) or WebGL1 + `OES_standard_derivatives` (GLSL ES 1.00), unbinds MapLibre's
 *   WebGL1 `OES_vertex_array_object` VAO and disables `a_pos` after draws, skips solo polygons
 *   exceeding `maxUint16Vertices` (`65,535`) on WebGL1 without `OES_element_index_uint` (setting
 *   `hasOverflowed()`), and nulls dead handles in {@link ProceduralHatchLayer.handleContextLost}
 *   without calling `gl.delete*` on the lost context.
 */

import earcut from 'earcut';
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
    getRenderWorldCopies?: () => boolean;
    getBounds?: () => {
        getWest(): number;
        getEast(): number;
    };
    getCanvas?: () => { width: number; height: number };
    getZoom?: () => number;
    getCenter?: () => { lng: number; lat: number };
    getBearing?: () => number;
    getPitch?: () => number;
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

const MAX_UINT16_VERTICES = 65_535;
/** Spatial cell grid resolution (`2^10 = 1024`, cell width `2^-10` ≈ 39.1 km at equator). */
const SPATIAL_CELL_SCALE = 1024;
/** Maximum polygon bbox span allowed inside a shared spatial cell (`2^-10`). */
const SPATIAL_CELL_WIDTH = 1 / SPATIAL_CELL_SCALE;
/** Relative tolerance inside normalized `[0, 1]` polygon space for deduplication and degeneracy checks. */
const NORMALIZED_EPSILON = 1e-12;
/** Maximum absolute world copy shift rendered per frame to guard extreme/invalid bounds. */
const MAX_WORLD_COPY_OFFSET = 4;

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
 * Unwrapped longitudes outside `[-180, 180]` continue linearly outside `[0, 1]`.
 *
 * @param lng Longitude in degrees (may be unwrapped past `±180°`).
 * @param lat Latitude in degrees.
 * @returns `[x, y]` in Web Mercator space.
 */
export function lngLatToMercator01(lng: number, lat: number): [number, number] {
    const x = (lng + 180) / 360;
    const clamped = clampLat(lat);
    const sin = Math.sin((clamped * Math.PI) / 180);
    const y = 0.5 - (0.25 * Math.log((1 + sin) / (1 - sin))) / Math.PI;
    return [x, y];
}

/**
 * Unwrap GeoJSON `[lng, lat]` polygon rings across the `±180°` antimeridian
 * and project them into continuous Web Mercator `[0..1]` space.
 *
 * @remarks
 * Consecutive vertices are shifted by multiples of `360°` so `|lng - prevLng| <= 180°`;
 * hole rings unwrap relative to the outer ring's first vertex so holes remain co-located
 * with their parent shell in unwrapped space (`x < 0` or `x > 1`) instead of spanning
 * across the entire globe as degenerate slivers. Non-finite coordinates are skipped, and
 * rings with `< 3` surviving vertices are dropped (returning `[]` if the outer ring fails).
 *
 * @param rings GeoJSON polygon rings (`rings[0]` outer, `rings[1..]` holes).
 * @returns Projected Mercator-01 rings with continuous unwrapped X coordinates.
 */
export function projectRingsToUnwrappedMercator01(
    rings: readonly (readonly (readonly number[])[])[],
): [number, number][][] {
    if (!rings || rings.length === 0) {
        return [];
    }

    const projectedRings: [number, number][][] = [];
    let outerStartLng: number | null = null;

    for (let r = 0; r < rings.length; r++) {
        const ring = rings[r];
        if (!ring || ring.length < 3) {
            if (r === 0) return [];
            continue;
        }
        const projected: [number, number][] = [];
        let prevLng: number | null = r === 0 ? null : outerStartLng;

        for (let i = 0; i < ring.length; i++) {
            const coord = ring[i];
            if (
                !coord ||
                coord.length < 2 ||
                !Number.isFinite(coord[0]) ||
                !Number.isFinite(coord[1])
            ) {
                continue;
            }
            let lng = coord[0];
            const lat = coord[1];
            if (prevLng !== null) {
                while (lng - prevLng > 180) lng -= 360;
                while (lng - prevLng < -180) lng += 360;
            }
            if (r === 0 && outerStartLng === null) {
                outerStartLng = lng;
            }
            prevLng = lng;
            projected.push(lngLatToMercator01(lng, lat));
        }

        if (projected.length >= 3) {
            projectedRings.push(projected);
        } else if (r === 0) {
            return [];
        }
    }

    return projectedRings;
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
// Scale-Invariant Earcut Triangulator with Per-Polygon [0, 1] Normalization
// ============================================================================

/**
 * Validate a raw coordinate ring for finiteness and accumulate its axis-aligned
 * bounding box without allocating intermediate point objects.
 *
 * @param ring Raw 2D coordinate ring.
 * @param bbox Mutable bounding box updated in place on success.
 * @returns `true` if `ring` has `>= 3` finite 2D coordinates; `false` otherwise.
 */
function validateRingAndExpandBbox(
    ring: readonly (readonly number[])[],
    bbox: { minX: number; maxX: number; minY: number; maxY: number },
): boolean {
    if (!ring || ring.length < 3) {
        return false;
    }
    let minX = bbox.minX;
    let maxX = bbox.maxX;
    let minY = bbox.minY;
    let maxY = bbox.maxY;
    for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        if (!pt || pt.length < 2) return false;
        const x = pt[0];
        const y = pt[1];
        if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
    }
    bbox.minX = minX;
    bbox.maxX = maxX;
    bbox.minY = minY;
    bbox.maxY = maxY;
    return true;
}

/**
 * Append a deduplicated, normalized ring directly onto flat `vertices` and
 * `flatNorm` buffers, rolling back cleanly if the ring has `< 3` distinct
 * vertices or negligible normalized signed area (collinear/degenerate).
 *
 * @param ring Raw 2D coordinate ring (already validated finite).
 * @param minX Polygon bounding-box minimum X.
 * @param minY Polygon bounding-box minimum Y.
 * @param invSpan Reciprocal of the polygon bounding-box span (`1 / span`).
 * @param tol Scale-relative deduplication tolerance.
 * @param vertices Destination flat interleaved original vertices.
 * @param flatNorm Destination flat interleaved `[0, 1]` normalized vertices.
 * @returns Number of vertices appended (`0` if degenerate and rolled back).
 */
function appendNormalizedRing(
    ring: readonly (readonly number[])[],
    minX: number,
    minY: number,
    invSpan: number,
    tol: number,
    vertices: number[],
    flatNorm: number[],
): number {
    const startLen = vertices.length;
    let prevX = Number.NaN;
    let prevY = Number.NaN;
    let count = 0;

    for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        const x = pt[0];
        const y = pt[1];
        if (
            count > 0 &&
            Math.abs(x - prevX) <= tol &&
            Math.abs(y - prevY) <= tol
        ) {
            continue;
        }
        vertices.push(x, y);
        flatNorm.push((x - minX) * invSpan, (y - minY) * invSpan);
        prevX = x;
        prevY = y;
        count++;
    }

    if (
        count >= 2 &&
        Math.abs(vertices[startLen] - prevX) <= tol &&
        Math.abs(vertices[startLen + 1] - prevY) <= tol
    ) {
        vertices.length -= 2;
        flatNorm.length -= 2;
        count--;
    }

    if (count < 3) {
        vertices.length = startLen;
        flatNorm.length = startLen;
        return 0;
    }

    // Check twice the signed area in normalized [0, 1] space
    let area2 = 0;
    const endLen = startLen + count * 2;
    let ax = flatNorm[endLen - 2];
    let ay = flatNorm[endLen - 1];
    for (let i = startLen; i < endLen; i += 2) {
        const bx = flatNorm[i];
        const by = flatNorm[i + 1];
        area2 += ax * by - bx * ay;
        ax = bx;
        ay = by;
    }
    if (Math.abs(area2) <= NORMALIZED_EPSILON) {
        vertices.length = startLen;
        flatNorm.length = startLen;
        return 0;
    }

    return count;
}

/**
 * Triangulate a 2D polygon with optional interior holes into triangle vertex and
 * index arrays using `earcut` over a per-polygon `[0, 1]` normalized bounding frame.
 *
 * @remarks
 * Raw Web Mercator `[0, 1]` coordinate spans for sub-40 m parcels, buildings, or
 * survey footprints are `~1e-7..1e-6`, where running `earcut` directly suffers from
 * z-order bit quantization and collinearity precision loss. Normalizing the outer ring
 * and all valid holes into `[0, 1]` by `1 / max(dx, dy)` before earcut—while preserving
 * the original unnormalized `vertices` array—guarantees scale-invariant triangulation
 * down to sub-meter footprints. Consecutive duplicates within `span * 1e-12`, explicit
 * closing vertices, and collinear/zero-area rings are stripped cleanly; malformed or
 * non-finite inputs safely yield an empty mesh without throwing.
 *
 * @param rings Array of 2D rings (`rings[0]` outer ring, `rings[1..]` optional hole rings).
 * @returns Flat `{ vertices, indices }` triangle mesh in the original input coordinate space.
 */
export function triangulatePolygonWithHoles(
    rings: readonly (readonly (readonly number[])[])[],
): TriangulatedMesh {
    if (!rings || rings.length === 0) {
        return { vertices: [], indices: [] };
    }

    const bbox = {
        minX: Number.POSITIVE_INFINITY,
        maxX: Number.NEGATIVE_INFINITY,
        minY: Number.POSITIVE_INFINITY,
        maxY: Number.NEGATIVE_INFINITY,
    };
    if (!validateRingAndExpandBbox(rings[0], bbox)) {
        return { vertices: [], indices: [] };
    }

    const validHoleRings: (readonly (readonly number[])[])[] = [];
    for (let r = 1; r < rings.length; r++) {
        if (validateRingAndExpandBbox(rings[r], bbox)) {
            validHoleRings.push(rings[r]);
        }
    }

    const span = Math.max(bbox.maxX - bbox.minX, bbox.maxY - bbox.minY);
    if (!Number.isFinite(span) || span <= 0) {
        return { vertices: [], indices: [] };
    }

    const invSpan = 1 / span;
    const tol = span * NORMALIZED_EPSILON;
    const vertices: number[] = [];
    const flatNorm: number[] = [];
    const holeIndices: number[] = [];

    const outerCount = appendNormalizedRing(
        rings[0],
        bbox.minX,
        bbox.minY,
        invSpan,
        tol,
        vertices,
        flatNorm,
    );
    if (outerCount < 3) {
        return { vertices: [], indices: [] };
    }

    for (let r = 0; r < validHoleRings.length; r++) {
        const holeStartVertex = vertices.length / 2;
        const holeCount = appendNormalizedRing(
            validHoleRings[r],
            bbox.minX,
            bbox.minY,
            invSpan,
            tol,
            vertices,
            flatNorm,
        );
        if (holeCount >= 3) {
            holeIndices.push(holeStartVertex);
        }
    }

    const indices = earcut(
        flatNorm,
        holeIndices.length > 0 ? holeIndices : undefined,
        2,
    );
    if (indices.length === 0) {
        return { vertices: [], indices: [] };
    }
    return { vertices, indices };
}

/**
 * Project GeoJSON `[lng, lat]` polygon rings (with antimeridian unwrapping) into
 * Web Mercator `[0..1]` space and triangulate them via {@link triangulatePolygonWithHoles}.
 *
 * @param rings GeoJSON polygon rings (`rings[0]` outer, `rings[1..]` holes).
 * @returns Flat `{ vertices, indices }` triangle mesh in unwrapped Mercator-01 coordinates.
 */
export function triangulateLngLatPolygonWithHoles(
    rings: readonly (readonly (readonly number[])[])[],
): TriangulatedMesh {
    const mercatorRings = projectRingsToUnwrappedMercator01(rings);
    if (mercatorRings.length === 0) {
        return { vertices: [], indices: [] };
    }
    return triangulatePolygonWithHoles(mercatorRings);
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
uniform vec2 u_patternAnchor;
out vec4 fragColor;

float lineCoverage(float coord, float period, float halfStroke, float invDpr) {
    float dist = abs(mod(coord + period * 0.5, period) - period * 0.5);
    float w = max(fwidth(coord), 0.5 * invDpr);
    return 1.0 - smoothstep(halfStroke - w * 0.5, halfStroke + w * 0.5, dist);
}

void main() {
    float invDpr = 1.0 / max(u_pixelRatio, 1.0);
    vec2 p = (gl_FragCoord.xy - u_patternAnchor) * invDpr;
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
uniform vec2 u_patternAnchor;

float lineCoverage(float coord, float period, float halfStroke, float invDpr) {
    float dist = abs(mod(coord + period * 0.5, period) - period * 0.5);
    float w = max(fwidth(coord), 0.5 * invDpr);
    return 1.0 - smoothstep(halfStroke - w * 0.5, halfStroke + w * 0.5, dist);
}

void main() {
    float invDpr = 1.0 / max(u_pixelRatio, 1.0);
    vec2 p = (gl_FragCoord.xy - u_patternAnchor) * invDpr;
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

interface CpuBatchBuilder {
    patternCode: number;
    rgba: [number, number, number, number];
    spacing: number;
    lineWidth: number;
    vertices: number[];
    indices: number[];
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
}

interface CpuPreparedBatch {
    patternCode: number;
    rgba: [number, number, number, number];
    spacing: number;
    lineWidth: number;
    originX: number;
    originY: number;
    minX: number;
    maxX: number;
    relativeVertices: Float32Array;
    indices: number[];
    vertexCount: number;
}

interface GpuBatch {
    patternCode: number;
    rgba: [number, number, number, number];
    spacing: number;
    lineWidth: number;
    originX: number;
    originY: number;
    minX: number;
    maxX: number;
    vbo: WebGLBuffer;
    ibo: WebGLBuffer;
    vao: WebGLVertexArrayObject | null;
    indexCount: number;
    indexType: number;
}

interface UniformLocations {
    matrix: WebGLUniformLocation | null;
    color: WebGLUniformLocation | null;
    spacing: WebGLUniformLocation | null;
    pixelRatio: WebGLUniformLocation | null;
    lineWidth: WebGLUniformLocation | null;
    pattern: WebGLUniformLocation | null;
    patternAnchor: WebGLUniformLocation | null;
}

/**
 * Extract the 4x4 Web Mercator-to-clip-space projection matrix from MapLibre v5's
 * {@link CustomRenderMethodInput} (or a direct `ArrayLike<number>` matrix passed
 * in unit tests).
 *
 * @param options Render input provided by MapLibre GL JS v5.
 * @returns Column-major 16-element matrix, or `null` if unavailable.
 */
function extractRenderMatrix(
    options: CustomRenderMethodInput | ArrayLike<number> | undefined,
): ArrayLike<number> | null {
    if (!options) return null;
    if ('length' in options && typeof options.length === 'number') {
        return options.length >= 16 ? options : null;
    }
    const renderInput = options as CustomRenderMethodInput;
    const main = renderInput.defaultProjectionData?.mainMatrix;
    if (main && main.length >= 16) {
        return main;
    }
    const mvp = renderInput.modelViewProjectionMatrix;
    if (mvp && mvp.length >= 16) {
        return mvp;
    }
    return null;
}

/**
 * Mutable per-layer sticky Mercator reference point used by
 * {@link computeFramePatternAnchor} when the map is rotated (`bearing !== 0`) or
 * tilted (`pitch !== 0`). Keeping a single Earth-fixed point across consecutive
 * pan frames prevents periodic phase jumps when grid-snapping cannot align with
 * both screen axes simultaneously.
 */
export interface StickyPatternAnchorState {
    /** Whether `refX`/`refY` currently hold an active Earth-fixed reference point. */
    active: boolean;
    /** Sticky Mercator-01 X coordinate. */
    refX: number;
    /** Sticky Mercator-01 Y coordinate. */
    refY: number;
    /** Last observed scale factor (`512 * 2^glZoom * dpr` or matrix-derived). */
    scalePx: number;
    /** Last observed camera bearing in radians (derived from `matrix` / `getBearing`). */
    bearingRad: number;
    /** Last observed camera pitch in degrees (`0` when unavailable). */
    pitchDeg: number;
    /** Last observed matrix perspective signature (`hypot(m[3], m[7])`). */
    perspectiveNorm: number;
}

/**
 * Create a fresh, inactive {@link StickyPatternAnchorState} container that can be
 * mutated in place across frames without per-frame allocations.
 *
 * @returns Initialized inactive {@link StickyPatternAnchorState}.
 */
export function createStickyPatternAnchorState(): StickyPatternAnchorState {
    return {
        active: false,
        refX: 0.5,
        refY: 0.5,
        scalePx: 0,
        bearingRad: 0,
        pitchDeg: 0,
        perspectiveNorm: 0,
    };
}

/**
 * Compute a shared frame-level `u_patternAnchor` (in physical viewport pixels modulo
 * `wrapPx`) so every batch and world copy with the same `wrapPx` aligns seamlessly
 * without phase seams across spatial cells, solo batches, `Uint16` batch splits, or
 * repeated worlds — and never jumps while panning at any bearing or pitch.
 *
 * @remarks
 * - **Axis-aligned camera (`bearing === 0` and `pitch === 0`):** Snaps the viewport
 *   center `(cx, cy)` in Float64 to the world-aligned grid of spacing
 *   `gridL = wrapPx / scalePx` (`scalePx = 512 * 2^glZoom * dpr`). Because one grid
 *   step shifts screen coordinates by an exact integer multiple of `wrapPx` on both
 *   axes, the anchor tracks terrain smoothly across arbitrary pan distances with zero
 *   phase jump.
 * - **Rotated or tilted camera (`bearing !== 0` or `pitch !== 0`):** Axis-aligned
 *   Mercator grid steps move screen space by `wrapPx * (cos θ, sin θ)`, which would
 *   jump every `gridL` if snapped per frame. Instead, `stickyState` holds one
 *   Earth-fixed Mercator reference point `(refX, refY)` across consecutive pan frames
 *   until zoom, bearing, or pitch changes, `clipW <= 1e-4`, or the projected point
 *   drifts more than `64 * max(vpWidth, vpHeight)` pixels from viewport center. Every
 *   batch and world copy projects that same Earth-fixed reference point in Float64, so
 *   panning moves the anchor by the exact screen displacement of the map content with
 *   zero jumps and zero inter-batch seams.
 *
 * @param matrix Column-major 4x4 Web Mercator `[0..1]` to clip-space projection matrix.
 * @param glZoom Active MapLibre GL zoom level (or `null`/`undefined` to derive scale from `matrix`).
 * @param centerLng Active map center longitude in degrees (or `null`/`undefined` to default to `x = 0.5`).
 * @param centerLat Active map center latitude in degrees (or `null`/`undefined` to default to `y = 0.5`).
 * @param vpWidth Physical viewport width in pixels.
 * @param vpHeight Physical viewport height in pixels.
 * @param wrapPx Pattern wrap period in physical pixels (`spacing * 2 * dpr`).
 * @param dpr Effective device pixel ratio.
 * @param stickyState Optional mutable per-layer {@link StickyPatternAnchorState} reused across frames for jump-free rotated/tilted panning.
 * @param bearingDeg Optional map bearing in degrees (if omitted, rotation is detected directly from `matrix`).
 * @param pitchDeg Optional map pitch in degrees (if omitted, tilt is detected directly from `matrix`).
 * @returns `[anchorX, anchorY]` in `[0, wrapPx)` physical viewport pixels.
 */
export function computeFramePatternAnchor(
    matrix: ArrayLike<number>,
    glZoom: number | null | undefined,
    centerLng: number | null | undefined,
    centerLat: number | null | undefined,
    vpWidth: number,
    vpHeight: number,
    wrapPx: number,
    dpr: number,
    stickyState?: StickyPatternAnchorState | null,
    bearingDeg?: number | null,
    pitchDeg?: number | null,
): [number, number] {
    if (
        !Number.isFinite(vpWidth) ||
        vpWidth <= 0 ||
        !Number.isFinite(vpHeight) ||
        vpHeight <= 0 ||
        !Number.isFinite(wrapPx) ||
        wrapPx <= 0
    ) {
        return [0, 0];
    }

    let cx = 0.5;
    let cy = 0.5;
    if (
        typeof centerLng === 'number' &&
        Number.isFinite(centerLng) &&
        typeof centerLat === 'number' &&
        Number.isFinite(centerLat)
    ) {
        const projectedCenter = lngLatToMercator01(centerLng, centerLat);
        cx = projectedCenter[0];
        cy = projectedCenter[1];
    }

    const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
    const matrixScaleX = Math.hypot(matrix[0], matrix[1]) * vpWidth * 0.5;
    const scalePx =
        typeof glZoom === 'number' && Number.isFinite(glZoom)
            ? 512 * Math.pow(2, glZoom) * safeDpr
            : matrixScaleX;

    const matrixBearingRad = Math.atan2(matrix[1], matrix[0]);
    const matrixPerspectiveNorm = Math.hypot(matrix[3], matrix[7]);
    const effectiveBearingDeg =
        typeof bearingDeg === 'number' && Number.isFinite(bearingDeg)
            ? bearingDeg
            : (matrixBearingRad * 180) / Math.PI;
    const effectivePitchDeg =
        typeof pitchDeg === 'number' && Number.isFinite(pitchDeg)
            ? pitchDeg
            : 0;

    // An axis-aligned, untilted camera has ~0 bearing, ~0 pitch, ~0 off-diagonal
    // XY shear/rotation, ~0 perspective W coupling, and matching X/Y pixel scales.
    const matrixScaleY = Math.hypot(matrix[4], matrix[5]) * vpHeight * 0.5;
    const scaleAnisotropy =
        matrixScaleX > 1e-6 && matrixScaleY > 1e-6
            ? Math.abs(matrixScaleX - matrixScaleY) /
              Math.max(matrixScaleX, matrixScaleY)
            : 0;
    const isAxisAligned =
        Math.abs(effectiveBearingDeg) < 1e-4 &&
        Math.abs(effectivePitchDeg) < 1e-4 &&
        Math.abs(matrix[1]) <= 1e-7 * Math.max(1, Math.abs(matrix[0])) &&
        Math.abs(matrix[4]) <= 1e-7 * Math.max(1, Math.abs(matrix[5])) &&
        matrixPerspectiveNorm <= 1e-7 &&
        scaleAnisotropy < 1e-4;

    let refX = cx;
    let refY = cy;

    if (isAxisAligned) {
        if (stickyState) {
            stickyState.active = false;
        }
        if (Number.isFinite(scalePx) && scalePx > 0) {
            const gridL = wrapPx / scalePx;
            if (Number.isFinite(gridL) && gridL > 0) {
                refX = Math.floor(cx / gridL) * gridL;
                refY = Math.floor(cy / gridL) * gridL;
            }
        }
    } else if (stickyState) {
        const maxPanPx = Math.max(vpWidth, vpHeight) * 64;
        const cameraUnchanged =
            stickyState.active &&
            Math.abs(stickyState.scalePx - scalePx) <=
                1e-5 * Math.max(1, scalePx) &&
            Math.abs(stickyState.bearingRad - matrixBearingRad) < 1e-5 &&
            Math.abs(stickyState.pitchDeg - effectivePitchDeg) < 1e-4 &&
            Math.abs(stickyState.perspectiveNorm - matrixPerspectiveNorm) <
                1e-6;

        let reuseSticky = false;
        if (cameraUnchanged) {
            const sClipX =
                matrix[12] +
                matrix[0] * stickyState.refX +
                matrix[4] * stickyState.refY;
            const sClipY =
                matrix[13] +
                matrix[1] * stickyState.refX +
                matrix[5] * stickyState.refY;
            const sClipW =
                matrix[15] +
                matrix[3] * stickyState.refX +
                matrix[7] * stickyState.refY;
            if (Number.isFinite(sClipW) && sClipW > 1e-4) {
                const sRawX = ((sClipX / sClipW) * 0.5 + 0.5) * vpWidth;
                const sRawY = ((sClipY / sClipW) * 0.5 + 0.5) * vpHeight;
                if (
                    Number.isFinite(sRawX) &&
                    Number.isFinite(sRawY) &&
                    Math.hypot(sRawX - vpWidth * 0.5, sRawY - vpHeight * 0.5) <=
                        maxPanPx
                ) {
                    refX = stickyState.refX;
                    refY = stickyState.refY;
                    reuseSticky = true;
                }
            }
        }

        if (!reuseSticky) {
            stickyState.active = true;
            stickyState.refX = cx;
            stickyState.refY = cy;
            stickyState.scalePx = scalePx;
            stickyState.bearingRad = matrixBearingRad;
            stickyState.pitchDeg = effectivePitchDeg;
            stickyState.perspectiveNorm = matrixPerspectiveNorm;
            refX = cx;
            refY = cy;
        }
    }

    const clipX = matrix[12] + matrix[0] * refX + matrix[4] * refY;
    const clipY = matrix[13] + matrix[1] * refX + matrix[5] * refY;
    const clipW = matrix[15] + matrix[3] * refX + matrix[7] * refY;
    if (!Number.isFinite(clipW) || Math.abs(clipW) <= 1e-6) {
        return [0, 0];
    }

    const ndcX = clipX / clipW;
    const ndcY = clipY / clipW;
    const rawX = (ndcX * 0.5 + 0.5) * vpWidth;
    const rawY = (ndcY * 0.5 + 0.5) * vpHeight;
    if (!Number.isFinite(rawX) || !Number.isFinite(rawY)) {
        return [0, 0];
    }

    const anchorX = ((rawX % wrapPx) + wrapPx) % wrapPx;
    const anchorY = ((rawY % wrapPx) + wrapPx) % wrapPx;
    return [anchorX, anchorY];
}

/** Optional configuration for {@link ProceduralHatchLayer}. */
export interface ProceduralHatchLayerOptions {
    /** Maximum vertices per WebGL1 `UNSIGNED_SHORT` batch (defaults to `65_535`). */
    maxUint16Vertices?: number;
}

/**
 * Custom MapLibre GL v5 WebGL layer rendering mathematically anti-aliased
 * screen-space hatch and stipple fills (`fwidth()` + `smoothstep()`) anchored
 * to terrain coordinates with zero texture memory.
 *
 * @remarks
 * CPU triangulation and spatial-cell Float64 origin pre-translation run strictly
 * inside {@link setPolygons}, while {@link render} only performs dirty VBO/IBO/VAO
 * uploads (never triangulation), Float64 matrix column translation, world-copy
 * iteration, and `gl.drawElements` calls. On unsupported contexts (WebGL1 without
 * `OES_standard_derivatives`) or after shader link failure, {@link isSupported}
 * returns `false` so {@link GeoJsonGpuLayer} can fall back cleanly to `fill-pattern`.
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
    private vaoExt: OES_vertex_array_object | null = null;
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
    private cpuBatches: CpuPreparedBatch[] = [];
    private batches: GpuBatch[] = [];
    private gpuDirty = false;
    private pendingDispose = false;
    private overflowed = false;
    private readonly translatedMatrix = new Float32Array(16);
    private readonly scratchWorldOffsets: number[] = [];
    private readonly frameAnchorXByWrapPx = new Map<number, number>();
    private readonly frameAnchorYByWrapPx = new Map<number, number>();
    private readonly stickyAnchorState: StickyPatternAnchorState =
        createStickyPatternAnchorState();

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
     *
     * @remarks
     * Runs all antimeridian unwrapping, per-polygon `[0, 1]` bbox normalization,
     * `earcut` triangulation, spatial-cell (`2^-10` ≈ 39.1 km) grouping, and Float64
     * origin pre-translation eagerly here on CPU—NEVER inside {@link render}—so
     * interactive pan/zoom frames incur zero triangulation overhead. Marks `gpuDirty`
     * and calls `map.triggerRepaint()` without touching WebGL bindings outside
     * MapLibre's render pass.
     *
     * @param polygons Array of {@link HatchPolygonFeature} specifications.
     */
    public setPolygons(polygons: readonly HatchPolygonFeature[]): void {
        this.polygons = polygons.slice();
        this.cpuBatches = this.buildCpuBatches(this.polygons);
        this.gpuDirty = true;
        this.pendingDispose = false;
        this.overflowed = false;
        this.map?.triggerRepaint?.();
    }

    /**
     * Clear all polygons and schedule deferred GPU buffer disposal at the start
     * of the next `render()` (or `onRemove()`), avoiding WebGL state mutation
     * outside MapLibre's render pass.
     */
    public clear(): void {
        this.polygons = [];
        this.cpuBatches = [];
        this.gpuDirty = false;
        this.pendingDispose = true;
        this.overflowed = false;
        this.stickyAnchorState.active = false;
        this.map?.triggerRepaint?.();
    }

    /**
     * Reset all WebGL handles after a browser `webglcontextlost` event WITHOUT
     * calling `gl.delete*` on the dead context.
     *
     * @remarks
     * Calling `gl.deleteBuffer`/`gl.deleteProgram` on a lost context produces spurious
     * driver warnings and invalid-operation errors. Nulling all GPU handles while
     * preserving `cpuBatches` and flagging `gpuDirty = this.cpuBatches.length > 0`
     * allows the subsequent {@link onAdd} after `webglcontextrestored` to recompile
     * shaders and re-upload all polygons without re-triangulating.
     */
    public handleContextLost(): void {
        this.gl = null;
        this.vaoExt = null;
        this.program = null;
        this.vertexShader = null;
        this.fragmentShader = null;
        this.uniforms = null;
        this.posAttribLoc = -1;
        this.batches = [];
        this.supported = false;
        this.isWebGL2 = false;
        this.supportsUint32Indices = false;
        this.pendingDispose = false;
        this.gpuDirty = this.cpuBatches.length > 0;
        this.stickyAnchorState.active = false;
    }

    /**
     * Alias for {@link handleContextLost} invoked by {@link MapEngine} on
     * `webglcontextlost`.
     */
    public contextLost(): void {
        this.handleContextLost();
    }

    /**
     * MapLibre lifecycle hook invoked when the layer is added to the map.
     * Detects WebGL2 / `OES_standard_derivatives` / `OES_vertex_array_object`,
     * compiles the procedural hatch shader program, and marks cached CPU batches
     * ready for GPU upload on the next `render()`.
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
        this.vaoExt =
            !this.isWebGL2 && typeof gl.getExtension === 'function'
                ? gl.getExtension('OES_vertex_array_object')
                : null;
        this.supportsUint32Indices =
            this.isWebGL2 ||
            (typeof gl.getExtension === 'function' &&
                Boolean(gl.getExtension('OES_element_index_uint')));

        if (!this.compileProgram(gl)) {
            this.supported = false;
            this.disposeProgram(gl);
            return;
        }

        if (this.cpuBatches.length > 0) {
            this.gpuDirty = true;
            this.pendingDispose = false;
            this.map?.triggerRepaint?.();
        }
    }

    /**
     * MapLibre per-frame draw hook rendering all spatially-batched hatched polygons
     * with terrain-locked screen-space `fwidth()` anti-aliasing, Float64 batch-origin
     * precision, and multi-world copy support.
     *
     * @remarks
     * Per-frame behavior and WebGL state isolation:
     * 1. Flushes any deferred {@link clear} disposal or dirty CPU->GPU buffer upload
     *    (performing zero triangulation).
     * 2. Configures premultiplied-alpha blending (`ONE`, `ONE_MINUS_SRC_ALPHA`) and
     *    disables face culling so CW/CCW rings render identically.
     * 3. Computes ONE shared world-grid-snapped `u_patternAnchor` per frame per
     *    `wrapPx = spacing * 2 * pixelRatio` (via {@link computeFramePatternAnchor})
     *    so touching polygons across `2^-10` spatial cells, solo batches, `Uint16`
     *    splits, and world copies align with zero phase seam. For each batch, reuses
     *    a pre-allocated scratch array for visible integer world-copy offsets `k` in
     *    `[-4, 4]` (including `±1` wrapped copies for dateline-crossing batches even
     *    when world copies are disabled) and shifts `u_matrix` column 3 in Float64
     *    by `(originX + k, originY)`.
     * 4. On WebGL2, binds and unbinds each batch's dedicated VAO (or explicitly calls
     *    `bindVertexArray(null)` if `createVertexArray()` returned `null`); on WebGL1,
     *    explicitly calls `vaoExt?.bindVertexArrayOES(null)` before binding buffers
     *    and calls `gl.disableVertexAttribArray(posAttribLoc)` afterward so MapLibre's
     *    own VAO/attribute state is never polluted.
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
        if (this.gpuDirty) {
            this.uploadGpuBuffers(gl);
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

        const [vpWidth, vpHeight] = this.resolveViewportSize(gl);
        const visibleSpan = this.resolveVisibleMercatorXSpan();
        const gl2 = this.isWebGL2 ? (gl as WebGL2RenderingContext) : null;
        const tm = this.translatedMatrix;
        const glZoom = this.map?.getZoom?.();
        const center = this.map?.getCenter?.();
        const centerLng = center?.lng;
        const centerLat = center?.lat;
        const bearingDeg = this.map?.getBearing?.();
        const pitchDeg = this.map?.getPitch?.();
        this.frameAnchorXByWrapPx.clear();
        this.frameAnchorYByWrapPx.clear();

        for (const batch of this.batches) {
            const worldOffsets = this.computeBatchWorldOffsets(
                batch,
                visibleSpan,
            );
            if (worldOffsets.length === 0) {
                continue;
            }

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

            const wrapPx = batch.spacing * 2 * pixelRatio;
            if (
                this.uniforms.patternAnchor &&
                typeof gl.uniform2f === 'function'
            ) {
                let anchorX = this.frameAnchorXByWrapPx.get(wrapPx);
                let anchorY = this.frameAnchorYByWrapPx.get(wrapPx);
                if (anchorX === undefined || anchorY === undefined) {
                    const anchor = computeFramePatternAnchor(
                        matrix,
                        glZoom,
                        centerLng,
                        centerLat,
                        vpWidth,
                        vpHeight,
                        wrapPx,
                        pixelRatio,
                        this.stickyAnchorState,
                        bearingDeg,
                        pitchDeg,
                    );
                    anchorX = anchor[0];
                    anchorY = anchor[1];
                    this.frameAnchorXByWrapPx.set(wrapPx, anchorX);
                    this.frameAnchorYByWrapPx.set(wrapPx, anchorY);
                }
                gl.uniform2f(this.uniforms.patternAnchor, anchorX, anchorY);
            }

            if (gl2 && batch.vao) {
                gl2.bindVertexArray(batch.vao);
                for (let w = 0; w < worldOffsets.length; w++) {
                    this.bindBatchTransform(
                        gl,
                        matrix,
                        tm,
                        batch.originX + worldOffsets[w],
                        batch.originY,
                    );
                    gl.drawElements(
                        gl.TRIANGLES,
                        batch.indexCount,
                        batch.indexType,
                        0,
                    );
                }
                gl2.bindVertexArray(null);
            } else {
                // Unbind any active MapLibre VAO before mutating global buffer/attrib bindings
                if (gl2) {
                    gl2.bindVertexArray(null);
                } else {
                    this.vaoExt?.bindVertexArrayOES(null);
                }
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
                for (let w = 0; w < worldOffsets.length; w++) {
                    this.bindBatchTransform(
                        gl,
                        matrix,
                        tm,
                        batch.originX + worldOffsets[w],
                        batch.originY,
                    );
                    gl.drawElements(
                        gl.TRIANGLES,
                        batch.indexCount,
                        batch.indexType,
                        0,
                    );
                }
                if (
                    this.posAttribLoc >= 0 &&
                    typeof gl.disableVertexAttribArray === 'function'
                ) {
                    gl.disableVertexAttribArray(this.posAttribLoc);
                }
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
        this.vaoExt = null;
        this.map = null;
        this.supported = false;
        this.isWebGL2 = false;
        this.supportsUint32Indices = false;
        this.posAttribLoc = -1;
        this.uniforms = null;
        this.pendingDispose = false;
        this.gpuDirty = this.cpuBatches.length > 0;
        this.stickyAnchorState.active = false;
    }

    private resolveViewportSize(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): [number, number] {
        const bufW = gl.drawingBufferWidth;
        const bufH = gl.drawingBufferHeight;
        if (
            typeof bufW === 'number' &&
            Number.isFinite(bufW) &&
            bufW > 0 &&
            typeof bufH === 'number' &&
            Number.isFinite(bufH) &&
            bufH > 0
        ) {
            return [bufW, bufH];
        }
        const canvas = this.map?.getCanvas?.();
        if (
            canvas &&
            Number.isFinite(canvas.width) &&
            canvas.width > 0 &&
            Number.isFinite(canvas.height) &&
            canvas.height > 0
        ) {
            return [canvas.width, canvas.height];
        }
        return [0, 0];
    }

    private resolveVisibleMercatorXSpan(): {
        worldCopiesEnabled: boolean;
        westX: number;
        eastX: number;
        hasBounds: boolean;
    } | null {
        const hasRenderWorldCopies =
            typeof this.map?.getRenderWorldCopies === 'function';
        const hasGetBounds = typeof this.map?.getBounds === 'function';
        if (!hasRenderWorldCopies && !hasGetBounds) {
            return null;
        }
        const worldCopiesEnabled = hasRenderWorldCopies
            ? Boolean(this.map?.getRenderWorldCopies?.())
            : true;
        if (!hasGetBounds) {
            return {
                worldCopiesEnabled,
                westX: 0,
                eastX: 1,
                hasBounds: false,
            };
        }
        const bounds = this.map?.getBounds?.();
        if (!bounds) {
            return {
                worldCopiesEnabled,
                westX: 0,
                eastX: 1,
                hasBounds: false,
            };
        }
        const west = bounds.getWest();
        let east = bounds.getEast();
        if (!Number.isFinite(west) || !Number.isFinite(east)) {
            return {
                worldCopiesEnabled,
                westX: 0,
                eastX: 1,
                hasBounds: false,
            };
        }
        if (east < west) {
            east += 360;
        }
        return {
            worldCopiesEnabled,
            westX: (west + 180) / 360,
            eastX: (east + 180) / 360,
            hasBounds: true,
        };
    }

    private computeBatchWorldOffsets(
        batch: GpuBatch,
        visibleSpan: {
            worldCopiesEnabled: boolean;
            westX: number;
            eastX: number;
            hasBounds: boolean;
        } | null,
    ): readonly number[] {
        const offsets = this.scratchWorldOffsets;
        offsets.length = 0;
        if (!visibleSpan) {
            offsets.push(0);
            return offsets;
        }
        if (!visibleSpan.worldCopiesEnabled) {
            // Even without repeated worlds, include wrapped copy if polygon crosses ±180°
            if (batch.maxX > 1) offsets.push(-1);
            offsets.push(0);
            if (batch.minX < 0) offsets.push(1);
            return offsets;
        }
        if (!visibleSpan.hasBounds) {
            offsets.push(-1, 0, 1);
            return offsets;
        }
        const minK = Math.max(
            -MAX_WORLD_COPY_OFFSET,
            Math.ceil(visibleSpan.westX - batch.maxX),
        );
        const maxK = Math.min(
            MAX_WORLD_COPY_OFFSET,
            Math.floor(visibleSpan.eastX - batch.minX),
        );
        for (let k = minK; k <= maxK; k++) {
            offsets.push(k);
        }
        return offsets;
    }

    private bindBatchTransform(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
        matrix: ArrayLike<number>,
        tm: Float32Array,
        ox: number,
        oy: number,
    ): void {
        if (!this.uniforms) return;
        for (let i = 0; i < 12; i++) {
            tm[i] = matrix[i];
        }
        tm[12] = matrix[12] + matrix[0] * ox + matrix[4] * oy;
        tm[13] = matrix[13] + matrix[1] * ox + matrix[5] * oy;
        tm[14] = matrix[14] + matrix[2] * ox + matrix[6] * oy;
        tm[15] = matrix[15] + matrix[3] * ox + matrix[7] * oy;

        gl.uniformMatrix4fv(this.uniforms.matrix, false, tm);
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
            patternAnchor: gl.getUniformLocation(prog, 'u_patternAnchor'),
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

    /**
     * Triangulate all polygons and group them into spatially localized CPU
     * batches keyed by `(style, spatialCell)` so Float32 vertex deltas never
     * exceed `2^-10` (≈ 39.1 km at the equator) for cell-batched polygons.
     *
     * @remarks
     * Runs eagerly inside {@link setPolygons} (never in `render()`). Polygons whose
     * bounding-box span exceeds `2^-10` or whose vertex count exceeds `maxUint16Vertices`
     * are isolated into dedicated solo batches so a single huge polygon never inflates
     * another cell's Float32 origin offset or overflows a shared `Uint16` index buffer.
     * Each finalized batch pre-translates vertices by subtracting its Float64 midpoint
     * `(originX, originY)` before narrowing to `Float32Array`.
     *
     * @param polygons Active polygon feature descriptors.
     * @returns Ready-to-upload CPU batches with Float32 relative vertices and Float64 origins.
     */
    private buildCpuBatches(
        polygons: readonly HatchPolygonFeature[],
    ): CpuPreparedBatch[] {
        if (polygons.length === 0) {
            return [];
        }

        const grouped = new Map<string, CpuBatchBuilder[]>();
        let soloSeq = 0;

        for (const poly of polygons) {
            if (!poly.rings || poly.rings.length === 0) continue;
            const mesh = triangulateLngLatPolygonWithHoles(poly.rings);
            if (mesh.indices.length === 0) continue;

            const vertCount = mesh.vertices.length / 2;
            let polyMinX = Number.POSITIVE_INFINITY;
            let polyMaxX = Number.NEGATIVE_INFINITY;
            let polyMinY = Number.POSITIVE_INFINITY;
            let polyMaxY = Number.NEGATIVE_INFINITY;
            for (let i = 0; i < mesh.vertices.length; i += 2) {
                const vx = mesh.vertices[i];
                const vy = mesh.vertices[i + 1];
                if (vx < polyMinX) polyMinX = vx;
                if (vx > polyMaxX) polyMaxX = vx;
                if (vy < polyMinY) polyMinY = vy;
                if (vy > polyMaxY) polyMaxY = vy;
            }
            const polySpan = Math.max(polyMaxX - polyMinX, polyMaxY - polyMinY);
            const centroidX = (polyMinX + polyMaxX) * 0.5;
            const centroidY = (polyMinY + polyMaxY) * 0.5;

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
            const styleKey = `${patternCode}|${spacing}|${lineWidth.toFixed(2)}|${rgba[0].toFixed(3)},${rgba[1].toFixed(3)},${rgba[2].toFixed(3)},${rgba[3].toFixed(3)}`;

            // Spatial-cell key (2^-10 ≈ 39 km cells); large or >maxUint16 polygons get dedicated batches
            const isSolo =
                polySpan > SPATIAL_CELL_WIDTH ||
                vertCount > this.maxUint16Vertices;
            const spatialKey = isSolo
                ? `solo:${soloSeq++}`
                : `${Math.floor(centroidX * SPATIAL_CELL_SCALE)},${Math.floor(centroidY * SPATIAL_CELL_SCALE)}`;
            const key = `${styleKey}|${spatialKey}`;

            let bucketList = grouped.get(key);
            if (!bucketList) {
                bucketList = [];
                grouped.set(key, bucketList);
            }

            let builder = bucketList[bucketList.length - 1];
            if (
                !builder ||
                isSolo ||
                builder.vertices.length / 2 + vertCount > this.maxUint16Vertices
            ) {
                builder = {
                    patternCode,
                    rgba,
                    spacing,
                    lineWidth,
                    vertices: [],
                    indices: [],
                    minX: polyMinX,
                    maxX: polyMaxX,
                    minY: polyMinY,
                    maxY: polyMaxY,
                };
                bucketList.push(builder);
            } else {
                if (polyMinX < builder.minX) builder.minX = polyMinX;
                if (polyMaxX > builder.maxX) builder.maxX = polyMaxX;
                if (polyMinY < builder.minY) builder.minY = polyMinY;
                if (polyMaxY > builder.maxY) builder.maxY = polyMaxY;
            }

            const baseVertex = builder.vertices.length / 2;
            for (let i = 0; i < mesh.vertices.length; i++) {
                builder.vertices.push(mesh.vertices[i]);
            }
            for (let i = 0; i < mesh.indices.length; i++) {
                builder.indices.push(baseVertex + mesh.indices[i]);
            }
        }

        const prepared: CpuPreparedBatch[] = [];
        for (const bucketList of grouped.values()) {
            for (const builder of bucketList) {
                if (builder.indices.length === 0) continue;
                const originX = (builder.minX + builder.maxX) * 0.5;
                const originY = (builder.minY + builder.maxY) * 0.5;
                const relativeVertices = new Float32Array(
                    builder.vertices.length,
                );
                for (let i = 0; i < builder.vertices.length; i += 2) {
                    relativeVertices[i] = builder.vertices[i] - originX;
                    relativeVertices[i + 1] = builder.vertices[i + 1] - originY;
                }
                prepared.push({
                    patternCode: builder.patternCode,
                    rgba: builder.rgba,
                    spacing: builder.spacing,
                    lineWidth: builder.lineWidth,
                    originX,
                    originY,
                    minX: builder.minX,
                    maxX: builder.maxX,
                    relativeVertices,
                    indices: builder.indices,
                    vertexCount: builder.vertices.length / 2,
                });
            }
        }

        return prepared;
    }

    /**
     * Upload pre-built CPU batches to WebGL VBOs/IBOs/VAOs at the start of `render()`.
     *
     * @remarks
     * Performs ZERO polygon triangulation. Guards against `Uint16` index wrap-around
     * corruption on WebGL1 contexts lacking `OES_element_index_uint` by skipping any
     * batch with `vertexCount > maxUint16Vertices` and setting `overflowed = true`.
     * On WebGL1, explicitly unbinds MapLibre's active `OES_vertex_array_object` VAO
     * (`bindVertexArrayOES(null)`) before uploading buffers.
     *
     * @param gl Active WebGL rendering context.
     */
    private uploadGpuBuffers(
        gl: WebGLRenderingContext | WebGL2RenderingContext,
    ): void {
        this.disposeBatches(gl);
        this.gpuDirty = false;
        this.pendingDispose = false;
        this.overflowed = false;
        if (this.cpuBatches.length === 0) {
            return;
        }

        const gl2 = this.isWebGL2 ? (gl as WebGL2RenderingContext) : null;

        for (const cpu of this.cpuBatches) {
            if (cpu.indices.length === 0) continue;
            if (
                cpu.vertexCount > this.maxUint16Vertices &&
                !this.supportsUint32Indices
            ) {
                this.overflowed = true;
                continue;
            }

            const vbo = gl.createBuffer();
            const ibo = gl.createBuffer();
            if (!vbo || !ibo) {
                if (vbo) gl.deleteBuffer(vbo);
                if (ibo) gl.deleteBuffer(ibo);
                continue;
            }

            const useUint32 =
                this.supportsUint32Indices &&
                cpu.vertexCount > this.maxUint16Vertices;
            const indexArray = useUint32
                ? new Uint32Array(cpu.indices)
                : new Uint16Array(cpu.indices);
            const indexType = useUint32 ? gl.UNSIGNED_INT : gl.UNSIGNED_SHORT;

            let vao: WebGLVertexArrayObject | null = null;
            if (gl2) {
                vao = gl2.createVertexArray();
                if (vao) {
                    gl2.bindVertexArray(vao);
                } else {
                    // Prevent polluting MapLibre's active WebGL2 VAO when VAO creation returns null
                    gl2.bindVertexArray(null);
                }
            } else {
                // Prevent polluting MapLibre's active WebGL1 VAO during buffer uploads
                this.vaoExt?.bindVertexArrayOES(null);
            }

            gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
            gl.bufferData(
                gl.ARRAY_BUFFER,
                cpu.relativeVertices,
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
            gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexArray, gl.STATIC_DRAW);

            if (gl2 && vao) {
                gl2.bindVertexArray(null);
            }

            this.batches.push({
                patternCode: cpu.patternCode,
                rgba: cpu.rgba,
                spacing: cpu.spacing,
                lineWidth: cpu.lineWidth,
                originX: cpu.originX,
                originY: cpu.originY,
                minX: cpu.minX,
                maxX: cpu.maxX,
                vbo,
                ibo,
                vao,
                indexCount: indexArray.length,
                indexType,
            });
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
