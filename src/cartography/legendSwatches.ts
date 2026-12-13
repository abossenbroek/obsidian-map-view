/**
 * @module legendSwatches
 *
 * Pure, Leaflet-free SVG `<pattern>` swatch markup builders for the Cartographic Legend.
 * Produces deterministic, XSS-safe hatch and stipple `<pattern>` definitions with strict
 * allowlist color sanitization and zero DOM or Leaflet runtime dependencies.
 */

/** Supported SVG hatch and stipple fill pattern identifiers for polygon swatches. */
export type LegendPatternType =
    | 'diagonal-ne'
    | 'diagonal-nw'
    | 'crosshatch'
    | 'horizontal'
    | 'vertical'
    | 'dots'
    | 'sparse-dots';

/** Resolved hatch/stipple pattern configuration rendered inside a legend swatch `<defs>`. */
export interface LegendPatternConfig {
    /** Pattern style key. */
    pattern: LegendPatternType;
    /** CSS color string used for pattern strokes or dots. */
    color: string;
    /** Pattern opacity in `[0, 1]`. */
    opacity: number;
    /** Pattern cell spacing in pixels in `[4, 32]`. */
    spacing: number;
}

const DEFAULT_SWATCH_COLOR = '#2563eb';

const SAFE_CSS_COLOR_RE =
    /^(?:#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})|[a-zA-Z]{1,30}(?:-[a-zA-Z]{1,15})?|rgba?\(\s*\d{1,3}(?:\s*,\s*\d{1,3}){2}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

const DANGEROUS_COLOR_RE =
    /url\s*\(|expression\s*\(|@import|javascript:|\\|["'<>;{}]/i;

/**
 * Clamp a numeric input into `[min, max]`, falling back to `fallback` when non-finite.
 * @param value Raw numeric value.
 * @param min Inclusive lower bound.
 * @param max Inclusive upper bound.
 * @param fallback Value returned when `value` is not a finite number.
 * @returns Clamped finite number.
 */
function clampFinite(
    value: unknown,
    min: number,
    max: number,
    fallback: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.min(max, Math.max(min, value));
}

/**
 * Validate a CSS color string against a strict allowlist regex so untrusted feature
 * properties can never inject SVG attributes, CSS expressions, or markup.
 * @param raw Candidate CSS color string.
 * @param fallback Safe color returned when `raw` fails allowlist validation.
 * @returns Sanitized CSS color string.
 */
export function sanitizeLegendColor(
    raw: unknown,
    fallback = DEFAULT_SWATCH_COLOR,
): string {
    if (typeof raw !== 'string') return fallback;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 64) return fallback;
    if (DANGEROUS_COLOR_RE.test(trimmed)) return fallback;
    return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : fallback;
}

/**
 * Compute a deterministic, XML/CSS-safe `<pattern>` element ID for a legend swatch.
 * @param config Resolved hatch/stipple pattern parameters.
 * @param scopePrefix Per-legend namespace prefix preventing DOM ID collisions across open maps.
 * @returns Sanitized DOM ID string safe for `id="..."` and `url(#...)`.
 */
export function buildLegendPatternId(
    config: LegendPatternConfig,
    scopePrefix = 'mvleg',
): string {
    const safePrefix = scopePrefix.replace(/[^a-zA-Z0-9_-]/g, '') || 'mvleg';
    const safePattern =
        String(config.pattern).replace(/[^a-zA-Z0-9_-]/g, '') || 'diagonal-ne';
    const safeColor = sanitizeLegendColor(config.color).replace(
        /[^a-zA-Z0-9]/g,
        '',
    );
    const spacing = Math.round(clampFinite(config.spacing, 4, 32, 10));
    const opacityPct = Math.round(
        clampFinite(config.opacity, 0, 1, 0.55) * 100,
    );
    return `${safePrefix}-pat-${safePattern}-${safeColor}-${spacing}-${opacityPct}`;
}

/**
 * Generate self-contained, Leaflet-free `<pattern>` SVG inner markup for a
 * Cartographic Legend polygon swatch.
 * @param config Resolved hatch/stipple pattern configuration.
 * @param patternId Deterministic pattern DOM ID returned by {@link buildLegendPatternId}.
 * @returns Sanitized `<pattern ...>...</pattern>` SVG markup string.
 */
export function buildLegendPatternSvgMarkup(
    config: LegendPatternConfig,
    patternId: string,
): string {
    const safeId = patternId.replace(/[^a-zA-Z0-9_-]/g, '') || 'mvleg-pat';
    const color = sanitizeLegendColor(config.color);
    const spacing = Math.round(clampFinite(config.spacing, 4, 32, 10));
    const opacity = clampFinite(config.opacity, 0, 1, 0.55).toFixed(2);
    const half = spacing / 2;
    const strokeWidth = spacing <= 6 ? 1.1 : 1.4;

    let body = '';
    switch (config.pattern) {
        case 'diagonal-ne':
            body = `<path d="M-2,${spacing + 2} L${spacing + 2},-2 M-${half},${half} L${half},-${half} M${half},${spacing + half} L${spacing + half},${half}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'diagonal-nw':
            body = `<path d="M-2,-2 L${spacing + 2},${spacing + 2} M-${half},${half} L${half},${spacing + half} M${half},-${half} L${spacing + half},${half}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'crosshatch':
            body = `<path d="M-2,${spacing + 2} L${spacing + 2},-2 M-2,-2 L${spacing + 2},${spacing + 2}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'horizontal':
            body = `<line x1="0" y1="${half}" x2="${spacing}" y2="${half}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'vertical':
            body = `<line x1="${half}" y1="0" x2="${half}" y2="${spacing}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'dots':
            body = `<circle cx="${half}" cy="${half}" r="${Math.max(1.2, spacing * 0.16).toFixed(2)}" fill="${color}" fill-opacity="${opacity}"/>`;
            break;
        case 'sparse-dots': {
            const tile = spacing * 2;
            const r = Math.max(1.2, spacing * 0.15).toFixed(2);
            return `<pattern id="${safeId}" width="${tile}" height="${tile}" patternUnits="userSpaceOnUse"><circle cx="${half}" cy="${half}" r="${r}" fill="${color}" fill-opacity="${opacity}"/><circle cx="${spacing + half}" cy="${spacing + half}" r="${r}" fill="${color}" fill-opacity="${opacity}"/></pattern>`;
        }
    }

    return `<pattern id="${safeId}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse">${body}</pattern>`;
}
