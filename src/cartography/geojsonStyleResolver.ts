/**
 * @module geojsonStyleResolver
 *
 * Simplestyle v1.1.0 + Extended Cartographic property resolver for GeoJSON features.
 * Converts untrusted `Feature.properties` into strictly sanitized `VectorPathStyle` objects,
 * custom SVG point icons, hatch pattern configurations, flow-arrow parameters, layer-group
 * assignments, and elevation profiles (converting GeoJSON `[lng, lat, z]` into `[lat, lng]`).
 */

import type { Feature, GeoJSON, Geometry, Position } from 'geojson';
import * as consts from 'src/consts';
import type { MarkerIconOptions } from 'src/consts';
import { GeoLatLng, geoLatLng, type LatLngLike } from 'src/geo/latLng';
import type { VectorPathStyle } from 'src/geo/pathStyle';
import { normalizeEmojiGlyph, segmentGraphemes } from 'src/icons/emojiPins';
import { sanitizeCssColor } from 'src/markerIcons';

/** Named cartographic overlay layer buckets for z-ordered vector rendering. */
export const CARTOGRAPHY_PANES = {
    POLYGONS: 'mv-polygons',
    FOV: 'mv-fov',
    LINES: 'mv-lines',
    FLOW_ARROWS: 'mv-flow-arrows',
    GEOJSON_POINTS: 'mv-geojson-points',
} as const;

/** Z-index configuration for each custom cartography overlay bucket. */
export const CARTOGRAPHY_PANE_ZINDEX: Record<string, number> = {
    [CARTOGRAPHY_PANES.POLYGONS]: 410,
    [CARTOGRAPHY_PANES.FOV]: 420,
    [CARTOGRAPHY_PANES.LINES]: 430,
    [CARTOGRAPHY_PANES.FLOW_ARROWS]: 440,
    [CARTOGRAPHY_PANES.GEOJSON_POINTS]: 550,
};

/** Supported SVG fill pattern types for polygon hatching and stippling. */
export type FillPatternType =
    | 'none'
    | 'diagonal-ne'
    | 'diagonal-nw'
    | 'crosshatch'
    | 'horizontal'
    | 'vertical'
    | 'dots'
    | 'sparse-dots';

/** Supported GeoJSON point marker shapes. */
export type MarkerShapeType =
    | 'pin'
    | 'circle'
    | 'dot'
    | 'diamond'
    | 'triangle'
    | 'square'
    | 'ring'
    | 'crosshair'
    | 'emoji-pin'
    | 'emoji'
    | 'none';

/** Supported point clustering policies for GeoJSON point features. */
export type MarkerClusterPolicy = 'auto' | 'always' | 'never';

/** Supported directional flow-arrow orientations along polylines. */
export type FlowDirection = 'none' | 'forward' | 'backward' | 'both';

/** Supported cardinal/auto placements for polyline or ring edge labels. */
export type EdgeLabelPosition =
    | 'auto'
    | 'center'
    | 'N'
    | 'NE'
    | 'E'
    | 'SE'
    | 'S'
    | 'SW'
    | 'W'
    | 'NW';

/** Named stroke dash presets accepted in `stroke-dasharray`. */
export type StrokeDashPreset =
    | 'solid'
    | 'dashed'
    | 'dotted'
    | 'dash-dot'
    | 'long-dash'
    | 'rail-ticks';

/**
 * Sanitized Simplestyle v1.1.0 + Extended Cartographic property bag read from `Feature.properties`.
 */
export interface CartographicFeatureStyle {
    /** Display title (`name` / `title` / `feature_id`). */
    title?: string;
    /** Description text (`desc` / `description`). */
    description?: string;
    /** Stroke color (also accepts `display_color` or `color`). */
    stroke?: string;
    /** Stroke width in pixels clamped to `[0.5, 20]`. */
    'stroke-width'?: number;
    /** Stroke opacity clamped to `[0, 1]`. */
    'stroke-opacity'?: number;
    /** Stroke dasharray preset or validated numeric dash sequence. */
    'stroke-dasharray'?: string;
    /** Stroke linecap (`butt`, `round`, or `square`). */
    'stroke-linecap'?: 'butt' | 'round' | 'square';
    /** Polygon fill color. */
    fill?: string;
    /** Polygon fill opacity clamped to `[0, 1]`. */
    'fill-opacity'?: number;
    /** Optional SVG hatch or stipple pattern for polygons. */
    'fill-pattern'?: FillPatternType;
    /** Optional override color for SVG hatch/stipple pattern strokes/dots. */
    'fill-pattern-color'?: string;
    /** Pattern opacity clamped to `[0, 1]`. */
    'fill-pattern-opacity'?: number;
    /** Pattern tile spacing in pixels clamped to `[4, 32]`. */
    'fill-pattern-spacing'?: number;
    /** Point marker fill/accent color. */
    'marker-color'?: string;
    /** Explicit Google-Maps-style emoji glyph overriding `marker-symbol` and defaulting `marker-shape` to `'emoji-pin'`. */
    'marker-emoji'?: string;
    /** Point marker symbol (Font Awesome name, short text, or emoji). */
    'marker-symbol'?: string;
    /** Point marker size (`'small'`, `'medium'`, `'large'`, or numeric pixels). */
    'marker-size'?: 'small' | 'medium' | 'large' | number;
    /** Point marker geometric shape (`pin`, `circle`, `dot`, `diamond`, `emoji-pin`, `emoji`, etc.). */
    'marker-shape'?: MarkerShapeType;
    /** Inner glyph/stroke color for point icons. */
    'marker-icon-color'?: string;
    /** Whether point features may join the global marker cluster group. */
    'marker-cluster'?: MarkerClusterPolicy;
    /** Optional micro-label displayed alongside a point feature. */
    'marker-label'?: string;
    /** Whether to display `marker-label` even when global marker labels are off. */
    'label-always'?: boolean;
    /** Sub-layer group identifier surfaced in the Layer Manager. */
    'layer-group'?: string;
    /** Custom label override for the auto-generated Cartographic Legend. */
    'legend-label'?: string;
    /** Relative z-order hint within the assigned pane. */
    'z-index'?: number;
    /** Flow arrowhead direction along polylines. */
    'flow-direction'?: FlowDirection;
    /** Pixel spacing between flow arrowheads along projected polylines. */
    'arrow-spacing-px'?: number;
    /** Chevron size in pixels for flow arrowheads. */
    'arrow-size'?: number;
    /** Text label placed along a polyline or ring arc. */
    'edge-label'?: string;
    /** Placement position for `edge-label`. */
    'edge-label-position'?: EdgeLabelPosition;
    /** Whether pointer events hit this feature (`false` lets clicks pass through background halos). */
    interactive?: boolean;
}

/**
 * Resolved hatch/stipple pattern specification produced by {@link resolveFeatureStyle}.
 */
export interface ResolvedPatternConfig {
    /** Pattern style key. */
    pattern: Exclude<FillPatternType, 'none'>;
    /** Sanitized CSS color used for pattern strokes or dots. */
    color: string;
    /** Pattern opacity in `[0, 1]`. */
    opacity: number;
    /** Pattern cell spacing in pixels in `[4, 32]`. */
    spacing: number;
}

/**
 * Resolved directional flow arrowhead specification for a polyline feature.
 */
export interface ResolvedFlowConfig {
    /** Flow direction (`'forward'`, `'backward'`, or `'both'`). */
    direction: Exclude<FlowDirection, 'none'>;
    /** Sanitized chevron color. */
    color: string;
    /** Chevron opacity in `[0, 1]`. */
    opacity: number;
    /** Pixel spacing between consecutive chevrons along projected geometry. */
    spacingPx: number;
    /** Chevron arm length in pixels. */
    sizePx: number;
}

/**
 * Complete resolved cartographic styling output for a single GeoJSON feature.
 */
export interface ResolvedFeatureStyle {
    /** Sanitized vector stroke/fill style suitable for GPU or SVG rendering. */
    pathOptions: VectorPathStyle;
    /** Resolved stroke color hex/CSS value. */
    strokeColor: string;
    /** Resolved fill color hex/CSS value. */
    fillColor: string;
    /** Resolved stroke dasharray string (empty string means solid). */
    dashArray: string;
    /** True when `stroke-dasharray: 'rail-ticks'` was requested. */
    isRailTicks: boolean;
    /** Optional SVG hatch/stipple pattern configuration for polygons. */
    pattern: ResolvedPatternConfig | null;
    /** Optional directional flow arrowhead configuration for lines. */
    flow: ResolvedFlowConfig | null;
    /** Optional edge label text along lines or polygon rings. */
    edgeLabel: string;
    /** Cardinal/auto placement for `edgeLabel`. */
    edgeLabelPosition: EdgeLabelPosition;
    /** Point marker shape. */
    markerShape: MarkerShapeType;
    /** Point marker primary color. */
    markerColor: string;
    /** Whether a color property was explicitly supplied on this feature (used for `'emoji'` accent rings). */
    hasExplicitMarkerColor?: boolean;
    /** Point marker inner glyph color. */
    markerIconColor: string;
    /** Point marker symbol string (FA icon name, single char, or emoji). */
    markerSymbol: string;
    /** Numeric pixel diameter/radius scale for custom markers (`dot` uses this as radius in px). */
    markerSizePx: number;
    /** Point clustering policy. */
    markerCluster: MarkerClusterPolicy;
    /** Optional permanent/hover label for points. */
    markerLabel: string;
    /** Whether `markerLabel` is pinned regardless of global `markerLabels` state. */
    labelAlways: boolean;
    /** Layer-group key for Layer Manager toggling. */
    layerGroup: string;
    /** Legend display label for Cartographic Legend. */
    legendLabel: string;
    /** Target cartographic overlay pane/bucket name. */
    pane: string;
    /** Optional z-index offset hint. */
    zIndex: number;
    /** Whether this feature accepts pointer interactions. */
    interactive: boolean;
}

/** Optional resolution context for overriding base colors, opacity multiplier, or pattern URL resolution. */
export interface FeatureStyleResolveContext {
    /** Layer-level fallback `VectorPathStyle` (e.g. from Display Rules). */
    fallbackPathOptions?: VectorPathStyle;
    /** Opacity multiplier `[0, 1]` applied from Layer Manager sliders. */
    opacityMultiplier?: number;
    /** Optional callback that registers an SVG pattern and returns `'url(#id)'`. */
    registerPatternUrl?: (config: ResolvedPatternConfig) => string | null;
}

const DASH_PRESETS: Record<StrokeDashPreset, string> = {
    solid: '',
    dashed: '8 4',
    dotted: '2 5',
    'dash-dot': '10 4 2 4',
    'long-dash': '14 6',
    'rail-ticks': '2 8',
};

const SAFE_DASHARRAY_RE = /^\d+(?:\.\d+)?(?:[\s,]+\d+(?:\.\d+)?)*$/;

const VALID_FILL_PATTERNS = new Set<FillPatternType>([
    'none',
    'diagonal-ne',
    'diagonal-nw',
    'crosshatch',
    'horizontal',
    'vertical',
    'dots',
    'sparse-dots',
]);

const VALID_MARKER_SHAPES = new Set<MarkerShapeType>([
    'pin',
    'circle',
    'dot',
    'diamond',
    'triangle',
    'square',
    'ring',
    'crosshair',
    'emoji-pin',
    'emoji',
    'none',
]);

const VALID_CLUSTER_POLICIES = new Set<MarkerClusterPolicy>([
    'auto',
    'always',
    'never',
]);

const VALID_FLOW_DIRECTIONS = new Set<FlowDirection>([
    'none',
    'forward',
    'backward',
    'both',
]);

const VALID_EDGE_POSITIONS = new Set<EdgeLabelPosition>([
    'auto',
    'center',
    'N',
    'NE',
    'E',
    'SE',
    'S',
    'SW',
    'W',
    'NW',
]);

const VALID_LINECAPS = new Set<'butt' | 'round' | 'square'>([
    'butt',
    'round',
    'square',
]);

const DEFAULT_STROKE_COLOR = '#2563eb';
const DEFAULT_POLYGON_STROKE_WEIGHT = 1.8;
const DEFAULT_POLYGON_FILL_OPACITY = 0.14;
const DEFAULT_LINE_STROKE_WEIGHT = 2.5;
const DEFAULT_STROKE_OPACITY = 0.85;
const DEFAULT_TRAJECTORY_DOT_RADIUS = 4.5;

/**
 * Clamp a numeric candidate (or numeric string) into `[min, max]`, returning `fallback`
 * when the input is missing, non-finite, or unparseable.
 * @param value Candidate number or numeric string.
 * @param min Inclusive lower bound.
 * @param max Inclusive upper bound.
 * @param fallback Value returned when `value` is invalid.
 * @returns Clamped finite number.
 */
export function clampNumber(
    value: unknown,
    min: number,
    max: number,
    fallback: number,
): number {
    let parsed: number;
    if (typeof value === 'number') {
        parsed = value;
    } else if (typeof value === 'string' && value.trim().length > 0) {
        parsed = Number(value.trim());
    } else {
        return fallback;
    }
    if (!Number.isFinite(parsed)) return fallback;
    return Math.min(max, Math.max(min, parsed));
}

/**
 * Sanitize and resolve a `stroke-dasharray` value, accepting named presets
 * (`solid`, `dashed`, `dotted`, `dash-dot`, `long-dash`, `rail-ticks`) or a validated
 * numeric dash sequence (e.g. `'6 4'`, `'10,4,2,4'`).
 * @param value Raw `stroke-dasharray` property value.
 * @returns Normalized SVG `dashArray` string (empty string for solid or invalid input).
 */
export function sanitizeDashArray(value: unknown): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim().toLowerCase();
    if (!trimmed) return '';
    if (trimmed in DASH_PRESETS) {
        return DASH_PRESETS[trimmed as StrokeDashPreset];
    }
    if (trimmed.length <= 48 && SAFE_DASHARRAY_RE.test(trimmed)) {
        return trimmed.replace(/,/g, ' ').replace(/\s+/g, ' ');
    }
    return '';
}

/**
 * Escape text safely for SVG/HTML text nodes without permitting markup injection.
 * @param text Raw string to escape.
 * @returns XML/HTML entity-escaped string.
 */
export function escapeSvgText(text: string): string {
    return text
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Validate a candidate Google Maps URL from untrusted GeoJSON `properties.google_maps_url`.
 * Strictly requires `https:` and an allowlisted Google Maps host/path (`maps.google.com`,
 * `www.google.com/maps...`, `maps.app.goo.gl`, or `goo.gl/maps...`).
 * @param raw Candidate URL property value.
 * @returns Sanitized HTTPS Google Maps URL string, or `''` if rejected.
 */
export function sanitizeGoogleMapsUrl(raw: unknown): string {
    if (typeof raw !== 'string') return '';
    const trimmed = raw.trim();
    if (!trimmed) return '';
    try {
        const parsed = new URL(trimmed);
        if (parsed.protocol !== 'https:') return '';
        const host = parsed.hostname.toLowerCase();
        const pathname = parsed.pathname.toLowerCase();
        if (host === 'maps.google.com' || host === 'maps.app.goo.gl') {
            return parsed.href;
        }
        if (
            (host === 'www.google.com' ||
                host === 'google.com' ||
                host === 'goo.gl') &&
            (pathname === '/maps' || pathname.startsWith('/maps/'))
        ) {
            return parsed.href;
        }
        return '';
    } catch {
        return '';
    }
}

/**
 * Extract the best human-readable title for a GeoJSON feature (`name` → `title` → `feature_id` → `fallback`).
 * @param feature GeoJSON feature to inspect.
 * @param fallback Fallback label (typically the containing file's basename).
 * @returns Non-empty display title.
 */
export function extractFeatureTitle(
    feature: Feature<Geometry> | null | undefined,
    fallback: string,
): string {
    const props = (feature?.properties ?? {}) as Record<string, unknown>;
    for (const key of ['name', 'title', 'feature_id', 'id', 'site_name']) {
        const val = props[key];
        if (typeof val === 'string' && val.trim().length > 0) {
            return val.trim();
        }
    }
    return fallback;
}

/**
 * Extract the description text for a GeoJSON feature (`desc` → `description`).
 * @param feature GeoJSON feature to inspect.
 * @returns Description string, or `''` if absent.
 */
export function extractFeatureDescription(
    feature: Feature<Geometry> | null | undefined,
): string {
    const props = (feature?.properties ?? {}) as Record<string, unknown>;
    for (const key of ['desc', 'description', 'notes', 'summary']) {
        const val = props[key];
        if (typeof val === 'string' && val.trim().length > 0) {
            return val.trim();
        }
    }
    return '';
}

/**
 * Resolve the Layer Manager sub-group key for a GeoJSON feature using the fallback chain
 * `layer-group` → `corridor_class` → `scenario_id` → `role` → `'Default'`.
 * @param feature GeoJSON feature to inspect.
 * @returns Sub-group label string.
 */
export function extractFeatureGroup(
    feature: Feature<Geometry> | null | undefined,
): string {
    const props = (feature?.properties ?? {}) as Record<string, unknown>;
    for (const key of [
        'layer-group',
        'layer_group',
        'corridor_class',
        'corridor_system',
        'scenario_id',
        'role',
        'shell',
        'tier_label',
    ]) {
        const val = props[key];
        if (typeof val === 'string' && val.trim().length > 0) {
            return val.trim();
        }
    }
    return 'Default';
}

/**
 * Format a machine snake_case/kebab-case identifier into a clean human-readable label for legends and panels.
 * @param raw Raw identifier string (e.g. `'water_slurry'`, `'trajectory_node'`).
 * @returns Title-spaced display label.
 */
export function humanizeGroupLabel(raw: string): string {
    const cleaned = raw.trim();
    if (!cleaned) return 'Default';
    if (cleaned.includes(' ') && !cleaned.includes('_')) return cleaned;
    return cleaned
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

/**
 * Resolve a safe color string from a prioritized candidate list using {@link sanitizeCssColor}.
 * @param candidates Ordered candidate color values.
 * @param fallback Guaranteed-safe fallback CSS color.
 * @returns First valid sanitized CSS color, or `fallback`.
 */
function pickSafeColor(candidates: unknown[], fallback: string): string {
    for (const candidate of candidates) {
        if (typeof candidate === 'string') {
            const safe = sanitizeCssColor(candidate);
            if (safe) return safe;
        }
    }
    return fallback;
}

/**
 * Resolve complete Simplestyle v1.1.0 + Extended Cartographic styling for a single GeoJSON feature.
 *
 * Applies geometry-aware defaults so overlapping polygons default to translucent (`fillOpacity: 0.14`,
 * `weight: 1.8`) instead of opaque thick strokes, and `role === 'trajectory_node'` points automatically
 * render as lightweight non-clustered `dot` markers (`4.5 px`, `marker-cluster: 'never'`).
 * @param feature GeoJSON feature to style.
 * @param context Optional fallback path options, opacity multiplier, and SVG pattern URL registrar.
 * @returns Complete {@link ResolvedFeatureStyle} object.
 */
export function resolveFeatureStyle(
    feature: Feature<Geometry> | null | undefined,
    context: FeatureStyleResolveContext = {},
): ResolvedFeatureStyle {
    const props = (feature?.properties ?? {}) as Record<string, unknown>;
    const geomType = feature?.geometry?.type ?? 'GeometryCollection';
    const isPolygon = geomType === 'Polygon' || geomType === 'MultiPolygon';
    const isLine = geomType === 'LineString' || geomType === 'MultiLineString';
    const isPoint = geomType === 'Point' || geomType === 'MultiPoint';
    const role = typeof props.role === 'string' ? props.role.trim() : '';
    const isTrajectoryNode = role === 'trajectory_node';

    const opacityMultiplier = clampNumber(context.opacityMultiplier, 0, 1, 1);
    const fb = context.fallbackPathOptions ?? {};
    const fallbackStroke = pickSafeColor([fb.color], DEFAULT_STROKE_COLOR);

    const strokeColor = pickSafeColor(
        [props.stroke, props.display_color, props.color],
        fallbackStroke,
    );

    const fillColor = pickSafeColor(
        [
            props.fill,
            props.display_color,
            props.stroke,
            props.color,
            fb.fillColor,
        ],
        strokeColor,
    );

    const defaultWeight = isPolygon
        ? DEFAULT_POLYGON_STROKE_WEIGHT
        : isLine
          ? DEFAULT_LINE_STROKE_WEIGHT
          : 2;
    const strokeWeight = clampNumber(
        props['stroke-width'] ?? props.stroke_width ?? props.weight,
        0.5,
        20,
        defaultWeight,
    );

    const baseStrokeOpacity = clampNumber(
        props['stroke-opacity'] ?? props.stroke_opacity ?? props.opacity,
        0,
        1,
        typeof fb.opacity === 'number'
            ? clampNumber(fb.opacity, 0, 1, DEFAULT_STROKE_OPACITY)
            : DEFAULT_STROKE_OPACITY,
    );
    const strokeOpacity = clampNumber(
        baseStrokeOpacity * opacityMultiplier,
        0,
        1,
        baseStrokeOpacity,
    );

    const rawFillOpacity =
        props['fill-opacity'] ?? props.fill_opacity ?? props.fillOpacity;
    const baseFillOpacity = isPolygon
        ? clampNumber(rawFillOpacity, 0, 1, DEFAULT_POLYGON_FILL_OPACITY)
        : 0;
    const fillOpacity = clampNumber(
        baseFillOpacity * opacityMultiplier,
        0,
        1,
        baseFillOpacity,
    );

    // Resolve stroke dasharray with semantic defaults for underground pipes & evidence tiers
    const rawDash =
        props['stroke-dasharray'] ?? props.stroke_dasharray ?? props.dashArray;
    const isRailTicks =
        typeof rawDash === 'string' &&
        rawDash.trim().toLowerCase() === 'rail-ticks';
    let dashArray = sanitizeDashArray(rawDash);
    if (!dashArray && rawDash === undefined) {
        const loc =
            typeof props.location === 'string'
                ? props.location.trim().toLowerCase()
                : '';
        const tier =
            typeof props.evidence_tier === 'string'
                ? props.evidence_tier.trim().toUpperCase()
                : '';
        if (loc === 'underground') {
            dashArray = '6 4';
        } else if (tier.includes('GAP')) {
            dashArray = '2 5';
        } else if (tier.includes('INFERENCE')) {
            dashArray = '8 4';
        }
    }

    const rawLineCap =
        typeof props['stroke-linecap'] === 'string'
            ? props['stroke-linecap'].trim().toLowerCase()
            : '';
    const lineCap = VALID_LINECAPS.has(
        rawLineCap as 'butt' | 'round' | 'square',
    )
        ? (rawLineCap as 'butt' | 'round' | 'square')
        : 'round';

    // Resolve SVG hatch/stipple pattern for polygons
    const rawPattern =
        typeof props['fill-pattern'] === 'string'
            ? props['fill-pattern'].trim().toLowerCase()
            : 'none';
    const patternType: FillPatternType = VALID_FILL_PATTERNS.has(
        rawPattern as FillPatternType,
    )
        ? (rawPattern as FillPatternType)
        : 'none';
    let pattern: ResolvedPatternConfig | null = null;
    if (isPolygon && patternType !== 'none') {
        const patternColor = pickSafeColor(
            [props['fill-pattern-color'], props.fill, props.stroke],
            fillColor,
        );
        const patternOpacity = clampNumber(
            props['fill-pattern-opacity'],
            0,
            1,
            0.55,
        );
        const patternSpacing = clampNumber(
            props['fill-pattern-spacing'],
            4,
            32,
            10,
        );
        pattern = {
            pattern: patternType,
            color: patternColor,
            opacity: clampNumber(
                patternOpacity * opacityMultiplier,
                0,
                1,
                patternOpacity,
            ),
            spacing: patternSpacing,
        };
    }

    // Resolve flow direction arrows for lines
    const rawFlow =
        typeof props['flow-direction'] === 'string'
            ? props['flow-direction'].trim().toLowerCase()
            : typeof props.flow_direction === 'string'
              ? props.flow_direction.trim().toLowerCase()
              : 'none';
    const flowDir: FlowDirection = VALID_FLOW_DIRECTIONS.has(
        rawFlow as FlowDirection,
    )
        ? (rawFlow as FlowDirection)
        : 'none';
    const flow: ResolvedFlowConfig | null =
        isLine && flowDir !== 'none'
            ? {
                  direction: flowDir,
                  color: strokeColor,
                  opacity: strokeOpacity,
                  spacingPx: clampNumber(
                      props['arrow-spacing-px'],
                      24,
                      300,
                      80,
                  ),
                  sizePx: clampNumber(props['arrow-size'], 4, 20, 8),
              }
            : null;

    // Resolve edge label
    const edgeLabel =
        typeof props['edge-label'] === 'string'
            ? props['edge-label'].trim()
            : typeof props.edge_label === 'string'
              ? props.edge_label.trim()
              : '';
    const rawEdgePos =
        typeof props['edge-label-position'] === 'string'
            ? props['edge-label-position'].trim()
            : 'auto';
    const edgeLabelPosition: EdgeLabelPosition = VALID_EDGE_POSITIONS.has(
        rawEdgePos as EdgeLabelPosition,
    )
        ? (rawEdgePos as EdgeLabelPosition)
        : 'auto';

    // Resolve point marker emoji, shape & clustering
    const normalizedMarkerEmoji = normalizeEmojiGlyph(
        props['marker-emoji'] ?? props.marker_emoji,
    );
    const rawSymbol =
        typeof props['marker-symbol'] === 'string'
            ? props['marker-symbol'].trim()
            : typeof props.marker_symbol === 'string'
              ? props.marker_symbol.trim()
              : '';
    const normalizedSymbolEmoji = rawSymbol
        ? normalizeEmojiGlyph(rawSymbol)
        : undefined;
    const hasEmojiSymbol = Boolean(
        normalizedMarkerEmoji || normalizedSymbolEmoji,
    );
    const markerSymbol =
        normalizedMarkerEmoji ??
        normalizedSymbolEmoji ??
        rawSymbol.slice(0, 32);

    const rawShape =
        typeof props['marker-shape'] === 'string'
            ? props['marker-shape'].trim().toLowerCase()
            : typeof props.marker_shape === 'string'
              ? props.marker_shape.trim().toLowerCase()
              : '';
    let markerShape: MarkerShapeType;
    if (VALID_MARKER_SHAPES.has(rawShape as MarkerShapeType)) {
        markerShape = rawShape as MarkerShapeType;
        if (markerShape === 'pin' && hasEmojiSymbol) {
            markerShape = 'emoji-pin';
        }
    } else if (hasEmojiSymbol) {
        markerShape = 'emoji-pin';
    } else if (isTrajectoryNode) {
        markerShape = 'dot';
    } else {
        markerShape = 'pin';
    }

    const explicitColorCandidates = [
        props['marker-color'],
        props.marker_color,
        props.display_color,
        props.stroke,
        props.fill,
        props.color,
    ];
    const hasExplicitMarkerColor =
        pickSafeColor(explicitColorCandidates, '') !== '';
    const markerColor = pickSafeColor(explicitColorCandidates, fallbackStroke);
    const markerIconColor = pickSafeColor(
        [props['marker-icon-color'], props.marker_icon_color],
        '#ffffff',
    );

    const isEmojiShape = markerShape === 'emoji-pin' || markerShape === 'emoji';
    const rawSize = props['marker-size'] ?? props.marker_size;
    let markerSizePx: number;
    if (typeof rawSize === 'number' && Number.isFinite(rawSize)) {
        markerSizePx = clampNumber(
            rawSize,
            3,
            48,
            markerShape === 'dot' ? 5 : isEmojiShape ? 34 : 22,
        );
    } else if (rawSize === 'small') {
        markerSizePx = markerShape === 'dot' ? 4 : isEmojiShape ? 26 : 18;
    } else if (rawSize === 'large') {
        markerSizePx = markerShape === 'dot' ? 7 : isEmojiShape ? 44 : 28;
    } else if (isTrajectoryNode && markerShape === 'dot') {
        markerSizePx = DEFAULT_TRAJECTORY_DOT_RADIUS;
    } else {
        markerSizePx = markerShape === 'dot' ? 5.5 : isEmojiShape ? 34 : 22;
    }

    const rawCluster =
        typeof props['marker-cluster'] === 'string'
            ? props['marker-cluster'].trim().toLowerCase()
            : typeof props.marker_cluster === 'string'
              ? props.marker_cluster.trim().toLowerCase()
              : '';
    let markerCluster: MarkerClusterPolicy;
    if (VALID_CLUSTER_POLICIES.has(rawCluster as MarkerClusterPolicy)) {
        markerCluster = rawCluster as MarkerClusterPolicy;
    } else if (
        isTrajectoryNode ||
        markerShape === 'dot' ||
        markerShape === 'none'
    ) {
        markerCluster = 'never';
    } else {
        markerCluster = 'auto';
    }

    const markerLabel =
        typeof props['marker-label'] === 'string'
            ? props['marker-label'].trim()
            : '';
    const labelAlways = props['label-always'] === true;

    const layerGroup = extractFeatureGroup(feature);
    const legendLabel =
        typeof props['legend-label'] === 'string' &&
        props['legend-label'].trim().length > 0
            ? props['legend-label'].trim()
            : humanizeGroupLabel(layerGroup);

    const zIndex = clampNumber(
        props['z-index'] ?? props.z_index,
        -1000,
        1000,
        0,
    );
    const interactive = props.interactive !== false;

    const pane = isPolygon
        ? CARTOGRAPHY_PANES.POLYGONS
        : isLine
          ? CARTOGRAPHY_PANES.LINES
          : isPoint
            ? CARTOGRAPHY_PANES.GEOJSON_POINTS
            : CARTOGRAPHY_PANES.LINES;

    let effectiveFillColor = fillColor;
    let effectiveFillOpacity = fillOpacity;
    if (pattern && context.registerPatternUrl) {
        const patternUrl = context.registerPatternUrl(pattern);
        if (patternUrl) {
            effectiveFillColor = patternUrl;
            // When fillColor is an SVG url(#pattern), pattern elements carry their own opacity;
            // keep fillOpacity near 1 (scaled by layer opacity) so pattern strokes remain crisp.
            effectiveFillOpacity = clampNumber(opacityMultiplier, 0, 1, 1);
        }
    }

    const pathOptions: VectorPathStyle = {
        color: strokeColor,
        weight: strokeWeight,
        opacity: strokeOpacity,
        lineCap,
        fill: isPolygon && (effectiveFillOpacity > 0 || pattern !== null),
        fillColor: effectiveFillColor,
        fillOpacity: isPolygon ? effectiveFillOpacity : 0,
        dashArray: dashArray || undefined,
        interactive,
        pane,
    };

    return {
        pathOptions,
        strokeColor,
        fillColor,
        dashArray,
        isRailTicks,
        pattern,
        flow,
        edgeLabel,
        edgeLabelPosition,
        markerShape,
        markerColor,
        hasExplicitMarkerColor,
        markerIconColor,
        markerSymbol,
        markerSizePx,
        markerCluster,
        markerLabel,
        labelAlways,
        layerGroup,
        legendLabel,
        pane,
        zIndex,
        interactive,
    };
}

/**
 * Convenience wrapper returning solely `VectorPathStyle` for a GeoJSON feature.
 * @param feature GeoJSON feature to style.
 * @param context Optional fallback path options, opacity multiplier, and pattern registrar.
 * @returns Sanitized {@link VectorPathStyle}.
 */
export function resolveFeaturePathOptions(
    feature: Feature<Geometry> | null | undefined,
    context: FeatureStyleResolveContext = {},
): VectorPathStyle {
    return resolveFeatureStyle(feature, context).pathOptions;
}

/**
 * Build an XSS-safe inline SVG markup string for a geometric GeoJSON point shape
 * (`circle`, `diamond`, `triangle`, `square`, `ring`, `crosshair`, `dot`, `emoji-pin`, or `emoji`).
 * @param shape Geometric marker shape.
 * @param color Sanitized primary fill/stroke CSS color.
 * @param iconColor Sanitized inner glyph CSS color.
 * @param sizePx Icon square dimension in pixels.
 * @param symbol Optional short glyph/text rendered inside the shape (escaped).
 * @returns Self-contained `<svg>` markup string.
 */
export function buildGeometricShapeSvg(
    shape: Exclude<MarkerShapeType, 'pin' | 'none'>,
    color: string,
    iconColor: string,
    sizePx: number,
    symbol = '',
): string {
    const safeColor = sanitizeCssColor(color) || DEFAULT_STROKE_COLOR;
    const safeIconColor = sanitizeCssColor(iconColor) || '#ffffff';
    const size = Math.round(clampNumber(sizePx, 8, 48, 22));
    const safeSymbolRaw =
        symbol && !symbol.startsWith('fa-') && !symbol.startsWith('lucide:')
            ? (normalizeEmojiGlyph(symbol) ??
              segmentGraphemes(symbol).slice(0, 2).join(''))
            : '';
    const safeSymbol = safeSymbolRaw ? escapeSvgText(safeSymbolRaw) : '';
    const isEmojiText = Boolean(
        safeSymbolRaw && normalizeEmojiGlyph(safeSymbolRaw),
    );

    let shapeBody = '';
    switch (shape) {
        case 'dot':
            shapeBody = `<circle cx="12" cy="12" r="7" fill="${safeColor}" stroke="#ffffff" stroke-width="2"/>`;
            break;
        case 'circle':
            shapeBody = `<circle cx="12" cy="12" r="9.5" fill="${safeColor}" stroke="#ffffff" stroke-width="2"/>`;
            break;
        case 'diamond':
            shapeBody = `<polygon points="12,1.5 22.5,12 12,22.5 1.5,12" fill="${safeColor}" stroke="#ffffff" stroke-width="1.8"/>`;
            break;
        case 'triangle':
            shapeBody = `<polygon points="12,2 22,20.5 2,20.5" fill="${safeColor}" stroke="#ffffff" stroke-width="1.8" stroke-linejoin="round"/>`;
            break;
        case 'square':
            shapeBody = `<rect x="3" y="3" width="18" height="18" rx="2.5" fill="${safeColor}" stroke="#ffffff" stroke-width="1.8"/>`;
            break;
        case 'emoji-pin':
            shapeBody = `<path d="M12 1.5C7.3 1.5 3.5 5.3 3.5 10c0 5.9 8.5 12.5 8.5 12.5S20.5 15.9 20.5 10c0-4.7-3.8-8.5-8.5-8.5z" fill="${safeColor}" stroke="#ffffff" stroke-width="1.4"/><circle cx="12" cy="9.8" r="6" fill="#ffffff"/>`;
            break;
        case 'emoji':
            shapeBody = `<circle cx="12" cy="12" r="10" fill="rgba(255,255,255,0.94)" stroke="${safeColor}" stroke-width="1.8"/>`;
            break;
        case 'ring':
            shapeBody = `<circle cx="12" cy="12" r="8.5" fill="none" stroke="${safeColor}" stroke-width="3.2"/>`;
            break;
        case 'crosshair':
            shapeBody = `<circle cx="12" cy="12" r="7.5" fill="none" stroke="${safeColor}" stroke-width="2"/><line x1="12" y1="1.5" x2="12" y2="7" stroke="${safeColor}" stroke-width="2"/><line x1="12" y1="17" x2="12" y2="22.5" stroke="${safeColor}" stroke-width="2"/><line x1="1.5" y1="12" x2="7" y2="12" stroke="${safeColor}" stroke-width="2"/><line x1="17" y1="12" x2="22.5" y2="12" stroke="${safeColor}" stroke-width="2"/><circle cx="12" cy="12" r="1.8" fill="${safeColor}"/>`;
            break;
    }

    const textY =
        shape === 'emoji-pin' ? '10.6' : isEmojiText ? '12.8' : '15.5';
    const textBaselineAttr =
        isEmojiText || shape === 'emoji-pin' || shape === 'emoji'
            ? ' dominant-baseline="central"'
            : '';
    const textFontSize =
        shape === 'emoji' ? '13' : shape === 'emoji-pin' ? '10' : '9.5';
    const textFontFamily = isEmojiText
        ? '&quot;Apple Color Emoji&quot;, &quot;Segoe UI Emoji&quot;, &quot;Noto Color Emoji&quot;, sans-serif'
        : 'sans-serif';
    const labelEl =
        safeSymbol && shape !== 'crosshair' && shape !== 'dot'
            ? `<text x="12" y="${textY}" text-anchor="middle"${textBaselineAttr} font-size="${textFontSize}" font-weight="700" font-family="${textFontFamily}" fill="${shape === 'ring' ? safeColor : safeIconColor}">${safeSymbol}</text>`
            : '';

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 24 24" aria-hidden="true">${shapeBody}${labelEl}</svg>`;
}

/**
 * Engine-agnostic render specification for a GeoJSON `Point` feature produced by
 * {@link resolveGeoJsonPointRenderSpec}.
 */
export interface GeoJsonPointRenderSpec {
    /** Visual point mode (`'none'`, `'dot'`, `'pin'`, or geometric SVG `'shape'`). */
    kind: 'none' | 'dot' | 'pin' | 'shape';
    /** Normalized WGS84 coordinate of the point. */
    location: GeoLatLng;
    /** Circle radius (`'dot'`) or icon pixel size (`'shape'`). */
    sizePx: number;
    /** Resolved primary fill/accent CSS color. */
    color: string;
    /** Resolved inner glyph CSS color. */
    iconColor: string;
    /** Stroke/marker opacity in `[0, 1]`. */
    opacity: number;
    /** Interior fill opacity in `[0, 1]` (`0` when `kind === 'none'`). */
    fillOpacity: number;
    /** Whether pointer events should hit-test this point. */
    interactive: boolean;
    /** Target cartographic overlay pane/bucket name. */
    pane: string;
    /** Relative z-order hint. */
    zIndex: number;
    /** Resolved {@link MarkerIconOptions} when `kind === 'pin'`. */
    pinSpec?: MarkerIconOptions;
    /** Self-contained inline SVG markup when `kind === 'shape'`. */
    svg?: string;
    /** CSS class hint when `kind === 'shape'`. */
    className?: string;
}

/**
 * Resolve an engine-agnostic {@link GeoJsonPointRenderSpec} for a GeoJSON `Point` feature
 * from its {@link ResolvedFeatureStyle}.
 *
 * - `'dot'` produces a lightweight circle spec (`radius = markerSizePx`, `fillOpacity > 0`).
 * - `'none'` produces an invisible non-interactive spec (`sizePx: 0`, `opacity: 0`, `fillOpacity: 0`).
 * - `'pin'`, `'emoji-pin'`, and `'emoji'` build a {@link MarkerIconOptions} spec preserving FA icons and UTF-16-safe short text/emoji glyphs.
 * - `'circle' | 'diamond' | 'triangle' | 'square' | 'ring' | 'crosshair'` build crisp inline SVG shape markup.
 * @param latlng Point coordinate.
 * @param resolved Resolved feature style.
 * @returns Pure {@link GeoJsonPointRenderSpec} ready for GPU or DOM rendering.
 */
export function resolveGeoJsonPointRenderSpec(
    latlng: LatLngLike,
    resolved: ResolvedFeatureStyle,
): GeoJsonPointRenderSpec {
    const location = geoLatLng(latlng.lat, latlng.lng);

    if (resolved.markerShape === 'none') {
        return {
            kind: 'none',
            location,
            sizePx: 0,
            color: resolved.markerColor,
            iconColor: resolved.markerIconColor,
            opacity: 0,
            fillOpacity: 0,
            interactive: false,
            pane: resolved.pane,
            zIndex: resolved.zIndex,
        };
    }

    if (resolved.markerShape === 'dot') {
        const op = resolved.pathOptions.opacity ?? 0.9;
        return {
            kind: 'dot',
            location,
            sizePx: resolved.markerSizePx,
            color: resolved.markerColor,
            iconColor: resolved.markerIconColor,
            opacity: op,
            fillOpacity: op,
            interactive: resolved.interactive,
            pane: resolved.pane,
            zIndex: resolved.zIndex,
        };
    }

    if (
        resolved.markerShape === 'pin' ||
        resolved.markerShape === 'emoji-pin' ||
        resolved.markerShape === 'emoji'
    ) {
        const emojiShape: 'emoji-pin' | 'emoji' =
            resolved.markerShape === 'emoji' ? 'emoji' : 'emoji-pin';
        const isEmojiPin =
            resolved.markerShape === 'emoji-pin' ||
            resolved.markerShape === 'emoji';
        const pinSpec: MarkerIconOptions = isEmojiPin
            ? {
                  shape: emojiShape,
                  ...(resolved.markerShape !== 'emoji' ||
                  resolved.hasExplicitMarkerColor
                      ? { markerColor: resolved.markerColor }
                      : {}),
                  iconColor: resolved.markerIconColor,
              }
            : {
                  ...consts.GEOJSON_MARKER,
                  markerColor: resolved.markerColor,
                  iconColor: resolved.markerIconColor,
              };
        if (resolved.markerSymbol.startsWith('fa-')) {
            pinSpec.icon = resolved.markerSymbol;
        } else if (
            resolved.markerSymbol.length > 0 &&
            !resolved.markerSymbol.startsWith('lucide:')
        ) {
            // Preserve multi-codepoint emoji clusters (ZWJ, RI flags, VS16) and grapheme-safe short labels
            pinSpec.icon =
                normalizeEmojiGlyph(resolved.markerSymbol) ??
                segmentGraphemes(resolved.markerSymbol).slice(0, 2).join('');
        }
        return {
            kind: 'pin',
            location,
            sizePx: Math.round(resolved.markerSizePx),
            color: resolved.markerColor,
            iconColor: resolved.markerIconColor,
            opacity: resolved.pathOptions.opacity ?? 1,
            fillOpacity: resolved.pathOptions.opacity ?? 1,
            interactive: resolved.interactive,
            pane:
                resolved.markerCluster === 'always'
                    ? 'markerPane'
                    : resolved.pane,
            zIndex: resolved.zIndex,
            pinSpec,
        };
    }

    const size = Math.round(resolved.markerSizePx);
    const svg = buildGeometricShapeSvg(
        resolved.markerShape,
        resolved.markerColor,
        resolved.markerIconColor,
        size,
        resolved.markerSymbol,
    );
    return {
        kind: 'shape',
        location,
        sizePx: size,
        color: resolved.markerColor,
        iconColor: resolved.markerIconColor,
        opacity: resolved.pathOptions.opacity ?? 1,
        fillOpacity: resolved.pathOptions.opacity ?? 1,
        interactive: resolved.interactive,
        pane:
            resolved.markerCluster === 'always' ? 'markerPane' : resolved.pane,
        zIndex: resolved.zIndex,
        svg,
        className: `mv-geojson-shape-icon mv-shape-${resolved.markerShape}`,
    };
}

/**
 * Single `(distanceKm, elevationMeters)` point in a computed elevation profile.
 */
export interface ElevationProfilePoint {
    /** Cumulative geodesic distance from start of line in kilometers. */
    x: number;
    /** Elevation in meters above datum (GeoJSON 3rd coordinate `z`). */
    y: number;
}

/**
 * Extract a 3D line coordinate sequence from a GeoJSON `Feature`, `Geometry`, or `FeatureCollection`.
 * @param geojson Source GeoJSON feature, geometry, or collection.
 * @returns Array of GeoJSON `[lng, lat, z]` positions, or empty array when not a line geometry.
 */
export function extractLinePositions(
    geojson: GeoJSON | Feature<Geometry> | Geometry | null | undefined,
): Position[] {
    if (!geojson) return [];
    let geom: Geometry | null | undefined;
    if (geojson.type === 'Feature') {
        geom = geojson.geometry;
    } else if (geojson.type === 'FeatureCollection') {
        const firstLine = geojson.features.find(
            (f) =>
                f?.geometry?.type === 'LineString' ||
                f?.geometry?.type === 'MultiLineString',
        );
        geom = firstLine?.geometry ?? geojson.features[0]?.geometry;
    } else {
        geom = geojson;
    }
    if (!geom) return [];
    if (geom.type === 'LineString') {
        return geom.coordinates ?? [];
    }
    if (geom.type === 'MultiLineString') {
        const lines = geom.coordinates ?? [];
        return lines.length > 0 ? lines[0] : [];
    }
    return [];
}

/**
 * Compute cumulative distance (km) vs. elevation (m) chart points from GeoJSON line coordinates.
 *
 * Crucially converts RFC 7946 GeoJSON `[lng, lat, z]` coordinate tuples into WGS84
 * `geoLatLng(lat, lng)` instances before invoking `distanceMetersFn`, preventing the
 * classic axis-inversion distance distortion bug.
 * @param geojson Hovered GeoJSON `Feature`, `Geometry`, or fallback `FeatureCollection`.
 * @param distanceMetersFn Distance function in meters between two `GeoLatLng` points.
 * @returns Ordered `(distanceKm, elevationM)` profile points, or `[]` if fewer than 2 valid 3D points exist.
 */
export function extractElevationProfile(
    geojson: GeoJSON | Feature<Geometry> | Geometry | null | undefined,
    distanceMetersFn: (a: GeoLatLng, b: GeoLatLng) => number = (a, b) =>
        a.distanceTo(b),
): ElevationProfilePoint[] {
    const positions = extractLinePositions(geojson);
    if (positions.length < 2) return [];
    if (
        !positions.every(
            (coord) =>
                Array.isArray(coord) &&
                coord.length > 2 &&
                typeof coord[0] === 'number' &&
                typeof coord[1] === 'number' &&
                typeof coord[2] === 'number' &&
                Number.isFinite(coord[0]) &&
                Number.isFinite(coord[1]) &&
                Number.isFinite(coord[2]),
        )
    ) {
        return [];
    }

    let totalDistanceKm = 0;
    const points: ElevationProfilePoint[] = [];
    let prevLatLng: GeoLatLng | null = null;
    for (const coord of positions) {
        // RFC 7946 GeoJSON order is [longitude, latitude, elevation]
        const currentLatLng = geoLatLng(coord[1], coord[0]);
        if (prevLatLng !== null) {
            totalDistanceKm +=
                distanceMetersFn(prevLatLng, currentLatLng) / 1000;
        }
        points.push({ x: totalDistanceKm, y: coord[2] });
        prevLatLng = currentLatLng;
    }
    return points;
}
