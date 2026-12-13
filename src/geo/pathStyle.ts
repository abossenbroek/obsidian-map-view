/**
 * @module geo/pathStyle
 *
 * Leaflet-free vector stroke and fill styling primitives for routes, GeoJSON
 * overlays, and MapLibre GL line/fill layers.
 *
 * @remarks
 * Provides {@link VectorPathStyle} (a drop-in structural replacement for legacy
 * `leaflet.PathOptions`) and {@link normalizeDashArray}, which sanitizes CSS/SVG
 * dash strings (`'6, 4'`, `'8px 4px'`) or numeric arrays into valid non-negative
 * finite dash-length arrays suitable for MapLibre `line-dasharray` and Canvas2D,
 * returning `undefined` (solid stroke) for `'none'`, empty, or all-zero inputs.
 */

/** SVG/Canvas line-cap rendering style for stroked vector paths. */
export type VectorLineCap = 'butt' | 'round' | 'square' | 'inherit';

/** SVG/Canvas line-join rendering style for stroked vector paths. */
export type VectorLineJoin = 'miter' | 'round' | 'bevel' | 'inherit';

/** SVG/Canvas polygon interior fill rule. */
export type VectorFillRule = 'nonzero' | 'evenodd' | 'inherit';

/**
 * Engine-agnostic stroke and fill style descriptor replacing `leaflet.PathOptions`.
 */
export interface VectorPathStyle {
    /** Whether to draw a stroke along the geometry outline. */
    stroke?: boolean;
    /** CSS color string applied to the stroke. */
    color?: string;
    /** Stroke width in pixels. */
    weight?: number;
    /** Stroke opacity in `[0, 1]`. */
    opacity?: number;
    /** Cap shape applied at the open ends of stroked lines. */
    lineCap?: VectorLineCap;
    /** Join shape applied at corners between line segments. */
    lineJoin?: VectorLineJoin;
    /** Dash-pattern specification as an SVG/CSS string (e.g. `'6, 4'`) or numeric array. */
    dashArray?: string | number[];
    /** Dash-pattern phase offset (e.g. `'4'`). */
    dashOffset?: string;
    /** Whether to fill closed polygon interiors. */
    fill?: boolean;
    /** CSS color string applied to the interior fill (falls back to `color`). */
    fillColor?: string;
    /** Interior fill opacity in `[0, 1]`. */
    fillOpacity?: number;
    /** Winding rule used to determine polygon interiors. */
    fillRule?: VectorFillRule;
    /** Whether pointer events should hit-test this geometry. */
    interactive?: boolean;
    /** Optional CSS class identifier carried for legacy/DOM metadata. */
    className?: string;
    /** Optional logical rendering layer/pane name for z-ordering. */
    pane?: string;
}

const NUMERIC_DASH_TOKEN_PATTERN = /^(?:\d+\.?\d*|\.\d+)(?:px)?$/i;

/**
 * Normalize a CSS/SVG `dashArray` string (e.g. `'6, 4'`, `'8px 4px'`) or numeric
 * array into a clean array of non-negative finite dash lengths suitable for
 * MapLibre GL `line-dasharray` and canvas rendering.
 *
 * @remarks
 * String tokens are split on whitespace/commas and validated against a strict
 * unsigned-number pattern (with optional `px` suffix); non-numeric, negative, or
 * non-finite values are silently dropped. Returns `undefined` (representing a solid
 * stroke) whenever `dash` is `undefined`, empty, `'none'` (case-insensitive), or
 * contains no strictly positive (`> 0`) dash segment—preventing invalid all-zero
 * `line-dasharray` arrays from breaking MapLibre or Canvas2D rendering.
 *
 * @param dash Raw dash-array string or numeric array, or `undefined`.
 * @returns Normalized non-empty array of dash lengths, or `undefined` for a solid line.
 */
export function normalizeDashArray(
    dash?: string | number[],
): number[] | undefined {
    if (dash === undefined || dash === null) {
        return undefined;
    }

    let values: number[];
    if (Array.isArray(dash)) {
        values = dash.filter(
            (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0,
        );
    } else if (typeof dash === 'string') {
        const trimmed = dash.trim();
        if (!trimmed || trimmed.toLowerCase() === 'none') {
            return undefined;
        }
        const tokens = trimmed.split(/[\s,]+/);
        values = [];
        for (const token of tokens) {
            if (!token || !NUMERIC_DASH_TOKEN_PATTERN.test(token)) {
                continue;
            }
            const parsed = Number.parseFloat(token);
            if (Number.isFinite(parsed) && parsed >= 0) {
                values.push(parsed);
            }
        }
    } else {
        return undefined;
    }

    if (values.length === 0 || !values.some((n) => n > 0)) {
        return undefined;
    }

    return values;
}
