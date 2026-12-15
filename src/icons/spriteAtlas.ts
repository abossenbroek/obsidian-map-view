/**
 * @module spriteAtlas
 *
 * Deterministic, bounded-LRU (`MAX_SPRITES = 512`), HiDPI (`pixelRatio = 2`),
 * 100% offline-safe and WKWebView-safe GPU Sprite & SDF Atlas Engine for Pure-WebGL v7.0.
 *
 * Synthesizes MapLibre GL `addImage`-compatible RGBA pixel buffers (`Uint8ClampedArray`)
 * and optional PNG data URLs for Svelte UI previews without async `Image.onload`,
 * `data:image/svg+xml`, or remote MapLibre glyph servers:
 * 1. Exact Euclidean SDF pin silhouettes & directional flow chevron (`sdf: true`).
 * 2. Composite marker pins (`circle`, `square`, `star`, `penta`, `simple-circle`, `emoji-pin`,
 *    `emoji`) with Lucide vector glyphs (via {@link drawSvgElementToCanvas2d}) or emoji/text
 *    + up to 4 corner badges.
 * 3. GeoJSON geometric point shapes (`circle`, `square`, `diamond`, `triangle`, `star`,
 *    `cross`, `hexagon`, `pin`, `dot`, `ring`, `crosshair`, `emoji-pin`, `emoji`) +
 *    letter/emoji-in-shape markers.
 * 4. Seamless integer-tile HiDPI hatch & stipple `fill-pattern` sprites (all 7 patterns).
 * 5. Semantic proportional donut cluster rings with offline Canvas2D count numerals.
 * 6. Offline-safe rounded label pills for marker labels and polyline/ring edge callouts.
 */

import { clampNumber } from 'src/cartography/geojsonStyleResolver';
import type { ClusterColorSlice } from 'src/cartography/semanticClusters';
import {
    countGraphemes,
    normalizeEmojiGlyph,
    segmentGraphemes,
} from 'src/icons/emojiPins';
import {
    lookupObsidianLucideIcon,
    type LucideIconLookup,
    resolveIconGlyph,
} from 'src/icons/faToLucide';
import { drawSvgElementToCanvas2d } from 'src/icons/svgToCanvas2d';
import { sanitizeCssColor } from 'src/markerIcons';
import type { IconBadgeOptions } from 'src/settings';

/** Default bounded LRU capacity for cached GPU sprites. */
export const MAX_SPRITES = 512;

/** Hard cap on concurrent dynamic `mv-cluster:*` sprites retained in CPU/GPU memory. */
export const MAX_CLUSTER_SPRITES = 256;

/** Default HiDPI pixel density multiplier for crisp Retina sprite rasterization. */
export const DEFAULT_PIXEL_RATIO = 2;

/**
 * Explicit cross-platform native color-emoji font stack used for GPU Canvas2D rasterization
 * across macOS/iOS (Apple Color Emoji), Windows (Segoe UI Emoji), and Linux/Android (Noto Color Emoji).
 */
export const EMOJI_FONT_STACK =
    '"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", -apple-system, BlinkMacSystemFont, sans-serif';

/**
 * Maximum duration in milliseconds that `frameProtectedIds` remain shielded when a
 * mounted map never reaches `'idle'` (e.g. continuous `setPaintProperty` animations
 * such as animated flow arrows), guaranteeing bounded GPU sprite memory.
 */
export const FRAME_PROTECTION_MAX_MS = 1000;

/** Canonical IDs for pre-baked GPU-tintable SDF pin silhouettes and line-flow chevron. */
export const SDF_SPRITE_IDS = {
    PIN_CIRCLE: 'mv-sdf-pin-circle',
    PIN_SQUARE: 'mv-sdf-pin-square',
    PIN_STAR: 'mv-sdf-pin-star',
    PIN_PENTA: 'mv-sdf-pin-penta',
    PIN_DOT: 'mv-sdf-pin-dot',
    CHEVRON: 'mv-sdf-chevron',
} as const;

/** Union of all built-in SDF sprite identifiers. */
export type SdfSpriteId = (typeof SDF_SPRITE_IDS)[keyof typeof SDF_SPRITE_IDS];

/** ExtraMarkers named color aliases mapped to concrete Canvas2D-valid hex colors. */
export const EXTRA_MARKER_COLOR_PALETTE: Readonly<Record<string, string>> = {
    red: '#d63e2a',
    'orange-dark': '#d63e2a',
    orange: '#f69730',
    yellow: '#f5b730',
    'blue-dark': '#0067a3',
    blue: '#38aadd',
    cyan: '#29b6d8',
    purple: '#d252b9',
    violet: '#8e44ad',
    pink: '#e95793',
    'green-dark': '#728224',
    green: '#72b026',
    'green-light': '#a3d977',
    black: '#2c3e50',
    white: '#f8fafc',
};

/** Supported composite pin silhouette shapes (including Google-Maps-style emoji pins). */
export type PinShape =
    | 'circle'
    | 'square'
    | 'star'
    | 'penta'
    | 'simple-circle'
    | 'emoji-pin'
    | 'emoji';

/** Supported GeoJSON geometric point marker shapes (including Google-Maps-style emoji shapes). */
export type GeoJsonShapeKind =
    | 'circle'
    | 'square'
    | 'diamond'
    | 'triangle'
    | 'star'
    | 'cross'
    | 'hexagon'
    | 'pin'
    | 'dot'
    | 'ring'
    | 'crosshair'
    | 'emoji-pin'
    | 'emoji';

/** Supported hatch/stipple pattern names (accepting both `geojsonStyleResolver` names and short aliases). */
export type HatchPatternKind =
    | 'diagonal'
    | 'diagonal-rev'
    | 'diagonal-ne'
    | 'diagonal-nw'
    | 'crosshatch'
    | 'horizontal'
    | 'vertical'
    | 'dots'
    | 'stipple'
    | 'sparse-dots';

/** Canonical internal hatch pattern keys used for deterministic deduplication. */
type CanonicalHatchPattern =
    | 'diagonal-ne'
    | 'diagonal-nw'
    | 'crosshatch'
    | 'horizontal'
    | 'vertical'
    | 'dots'
    | 'sparse-dots';

/** Theme preference for offline label pills and semantic cluster center badges. */
export type SpriteTheme = 'light' | 'dark' | 'auto';

/** Specification for a composite marker pin sprite. */
export interface PinSpriteSpec {
    /** Pin silhouette shape (`'circle'`, `'square'`, `'star'`, `'penta'`, `'simple-circle'`, `'emoji-pin'`, or `'emoji'`). */
    shape?: string;
    /** Pin fill color (ExtraMarkers named color or any CSS color accepted by `sanitizeCssColor`). */
    markerColor?: string;
    /** Inner glyph color (default `'#ffffff'`). */
    iconColor?: string;
    /** Icon identifier (`fa-*`, Lucide slug, `lucide:*`, emoji, or 1–3 char text). */
    icon?: string;
    /** Optional icon prefix (`'fas'`, `'far'`, `'fab'`, `'lucide'`). */
    prefix?: string;
    /** Optional legacy ExtraMarkers numeric label when `icon` is omitted. */
    number?: string;
    /** Up to 4 corner badge decorations (`TL`, `TR`, `BL`, `BR`, wrapping modulo 4). */
    badges?: IconBadgeOptions[];
}

/** Specification for a GeoJSON geometric point shape sprite. */
export interface GeoJsonShapeSpec {
    /** Geometric point shape name. */
    shape: GeoJsonShapeKind;
    /** Primary fill color (or stroke color for `'ring'`/`'crosshair'`). */
    fill: string;
    /** Outline stroke color (default `'#ffffff'`). */
    stroke?: string;
    /** Logical square dimension in CSS pixels (clamped to `[8, 64]`, default `24`). */
    size?: number;
    /** Optional centered letter, number, emoji, or icon symbol rendered inside the shape. */
    symbol?: string;
}

/** Specification for a repeating HiDPI polygon `fill-pattern` sprite. */
export interface HatchPatternSpec {
    /** Hatch or stipple pattern style. */
    pattern: HatchPatternKind;
    /** Pattern stroke/dot color. */
    color: string;
    /** Logical tile spacing in CSS pixels (clamped to `[4, 32]`, default `10`). */
    spacing?: number;
    /** Pattern opacity in `[0, 1]` (default `0.55`). */
    opacity?: number;
}

/** Options controlling semantic donut cluster ring rendering. */
export interface ClusterSpriteOptions {
    /** Palette generation tag (changes cache keys when theme/palette shifts, default `'g0'`). */
    paletteGen?: string | number;
    /** Explicit logical square dimension in CSS pixels (clamped to `[32, 64]`). */
    sizePx?: number;
    /** Center badge theme (`'light'`, `'dark'`, or `'auto'`). */
    theme?: SpriteTheme;
}

/** Specification for an offline-safe rounded label pill sprite. */
export interface LabelPillSpec {
    /** Plain text label content. */
    text: string;
    /** Color theme (`'light'`, `'dark'`, or `'auto'`). */
    theme?: SpriteTheme;
    /** Optional accent border/dot color (for `edge-label` callouts). */
    accentColor?: string;
    /** Maximum logical pill width in CSS pixels before ellipsis truncation (default `180`). */
    maxWidthPx?: number;
    /** Logical font size in CSS pixels (default `11`). */
    fontSizePx?: number;
}

/**
 * MapLibre GL `addImage`-compatible RGBA bitmap payload produced by {@link SpriteAtlas}.
 */
export interface SpriteImageData {
    /** Backing pixel width (`logicalWidth * pixelRatio`). */
    width: number;
    /** Backing pixel height (`logicalHeight * pixelRatio`). */
    height: number;
    /** Flat RGBA byte array (`width * height * 4`). */
    data: Uint8ClampedArray;
    /** Pixel density ratio passed to MapLibre `map.addImage(..., { pixelRatio, sdf })`. */
    pixelRatio: number;
    /** When `true`, encodes a signed-distance field tintable via GPU `icon-color`. */
    sdf?: boolean;
}

/**
 * Minimal structural interface matching MapLibre GL's `Map` image-registration API
 * so {@link SpriteAtlas} remains decoupled and directly testable.
 */
export interface SpriteMapLike {
    /** Check whether an image with `id` is already registered on the map style. */
    hasImage(id: string): boolean;
    /** Register an RGBA bitmap image on the map style. */
    addImage(
        id: string,
        image: { width: number; height: number; data: Uint8ClampedArray },
        options?: { pixelRatio?: number; sdf?: boolean },
    ): void;
    /** Optional image removal hook on the map style. */
    removeImage?(id: string): void;
    /** Optional MapLibre event subscription hook for `styleimagemissing`. */
    on?(type: string, listener: (event: unknown) => void): unknown;
    /** Optional MapLibre event unsubscription hook for `styleimagemissing` and `idle`. */
    off?(type: string, listener: (event: unknown) => void): unknown;
    /** Optional one-shot MapLibre event subscription hook used to release frame burst protection on `idle`. */
    once?(type: string, listener: (event: unknown) => void): unknown;
}

/** Configuration options for {@link SpriteAtlas}. */
export interface SpriteAtlasOptions {
    /** Maximum cached sprites retained in the LRU map before eviction (default `512`). */
    maxSprites?: number;
    /** Maximum concurrent dynamic `mv-cluster:*` sprites retained before LRU eviction (default `256`). */
    maxClusterSprites?: number;
    /** Rasterization pixel density multiplier (default `2`). */
    pixelRatio?: number;
    /** Optional owning `Document` used to create offscreen `<canvas>` elements (popout-window safe). */
    doc?: Document;
    /** Optional Lucide SVG element lookup (defaults to Obsidian's `getIcon`). */
    iconResolver?: LucideIconLookup;
}

/** Result tuple returned by sprite builder helpers containing deterministic ID and image data. */
export interface SynthesizedSprite {
    /** Deterministic sprite ID safe for MapLibre `icon-image` / `fill-pattern`. */
    id: string;
    /** Rasterized RGBA bitmap payload. */
    image: SpriteImageData;
}

interface CacheEntry {
    image: SpriteImageData;
    dataUrl: string | null;
}

const DEFAULT_PIN_COLOR = '#2563eb';
const DEFAULT_EMOJI_PIN_COLOR = '#d63e2a';
const DEFAULT_GLYPH_COLOR = '#ffffff';
const SDF_CUTOFF = 0.75;
const SDF_RADIUS_LOGICAL = 6;
const INF = 1e20;

const VALID_PIN_SHAPES = new Set<PinShape>([
    'circle',
    'square',
    'star',
    'penta',
    'simple-circle',
    'emoji-pin',
    'emoji',
]);

const VALID_GEOJSON_SHAPES = new Set<GeoJsonShapeKind>([
    'circle',
    'square',
    'diamond',
    'triangle',
    'star',
    'cross',
    'hexagon',
    'pin',
    'dot',
    'ring',
    'crosshair',
    'emoji-pin',
    'emoji',
]);

const SDF_ID_SET = new Set<string>(Object.values(SDF_SPRITE_IDS));

/**
 * Deterministic 32-bit FNV-1a hash formatted as 8 lowercase hex characters.
 * @param input Canonical serialization string.
 * @returns 8-character lowercase hex digest.
 */
function fnv1aHex(input: string): string {
    let hash = 0x811c9dc5;
    for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
    }
    return (hash >>> 0).toString(16).padStart(8, '0');
}

/**
 * Resolve a user-supplied marker or badge color into a sanitized Canvas2D-compatible
 * CSS color string, expanding ExtraMarkers named color aliases (`orange-dark`, `blue-dark`, etc.).
 * @param raw Candidate CSS or ExtraMarkers color name.
 * @param fallback Guaranteed-safe fallback color (default `'#2563eb'`).
 * @returns Validated CSS color string.
 */
export function resolveMarkerColor(
    raw: string | undefined,
    fallback = DEFAULT_PIN_COLOR,
): string {
    const safe = sanitizeCssColor(raw);
    if (!safe) return fallback;
    const lower = safe.toLowerCase();
    if (lower in EXTRA_MARKER_COLOR_PALETTE) {
        return EXTRA_MARKER_COLOR_PALETTE[lower];
    }
    return safe;
}

/**
 * Normalize a hatch/stipple pattern name (accepting both `geojsonStyleResolver` names
 * and short aliases like `'diagonal'`, `'diagonal-rev'`, `'stipple'`) into its canonical form.
 * @param raw Candidate pattern string.
 * @returns Canonical pattern key, or `null` if unsupported.
 */
function normalizeHatchPattern(raw: string): CanonicalHatchPattern | null {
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
            return null;
    }
}

/**
 * Normalize a pin shape name into one of the 7 supported {@link PinShape} values.
 * @param raw Raw shape string.
 * @returns Normalized {@link PinShape} (defaults to `'circle'`).
 */
function normalizePinShape(raw?: string): PinShape {
    if (typeof raw !== 'string') return 'circle';
    const lower = raw.trim().toLowerCase() as PinShape;
    return VALID_PIN_SHAPES.has(lower) ? lower : 'circle';
}

/**
 * Resolve the effective outer/accent color for a {@link PinSpriteSpec} respecting shape semantics:
 * `'emoji'` leaves omitted `markerColor` as `''` (no accent ring), `'emoji-pin'` defaults to
 * Google-Maps warm teardrop red `'#d63e2a'`, and classic shapes default to `'#2563eb'`.
 * @param spec Pin specification.
 * @param shape Normalized pin shape.
 * @returns Resolved CSS color string (or `''` for ringless floating `'emoji'`).
 */
function resolvePinSpecColor(spec: PinSpriteSpec, shape: PinShape): string {
    if (shape === 'emoji') {
        return spec.markerColor ? resolveMarkerColor(spec.markerColor, '') : '';
    }
    if (shape === 'emoji-pin') {
        return resolveMarkerColor(spec.markerColor, DEFAULT_EMOJI_PIN_COLOR);
    }
    return resolveMarkerColor(spec.markerColor, DEFAULT_PIN_COLOR);
}

/**
 * Normalize a raw GeoJSON point shape string to a supported {@link GeoJsonShapeKind}.
 * @param raw Candidate GeoJSON shape name.
 * @returns Normalized {@link GeoJsonShapeKind} (defaults to `'circle'`).
 */
function normalizeGeoJsonShapeKind(raw?: string): GeoJsonShapeKind {
    if (typeof raw !== 'string') return 'circle';
    const lower = raw.trim().toLowerCase() as GeoJsonShapeKind;
    return VALID_GEOJSON_SHAPES.has(lower) ? lower : 'circle';
}

/**
 * Resolve the shared default logical size in CSS pixels for a GeoJSON point shape
 * so `buildShapeSpriteId`, `parseShapeSpriteId`, and `rasterizeGeoJsonShape` never drift.
 * @param shape Normalized GeoJSON shape kind.
 * @returns Default logical width/height (`36` for `'emoji-pin'` / `'emoji'`, `24` otherwise).
 */
function resolveDefaultGeoJsonShapeSize(shape: GeoJsonShapeKind): number {
    return shape === 'emoji-pin' || shape === 'emoji' ? 36 : 24;
}

/**
 * Resolve the shared default fill CSS color for a GeoJSON point shape.
 * @param shape Normalized GeoJSON shape kind.
 * @returns Default fill color (`'#d63e2a'` for `'emoji-pin'`, `'transparent'` for `'emoji'`, `'#2563eb'` otherwise).
 */
function resolveDefaultGeoJsonShapeFill(shape: GeoJsonShapeKind): string {
    if (shape === 'emoji-pin') return DEFAULT_EMOJI_PIN_COLOR;
    if (shape === 'emoji') return 'transparent';
    return DEFAULT_PIN_COLOR;
}

/**
 * Measure `emoji` in `ctx` at `baseFontPx` and scale the font down smoothly when the
 * rendered width exceeds `maxWidthPx` (e.g. Windows text fallback `"ZA"` or multi-glyph
 * sequences on platforms lacking ZWJ ligatures).
 * @param ctx Active Canvas2D rendering context.
 * @param emoji Normalized emoji glyph string.
 * @param baseFontPx Target baseline font size in logical pixels.
 * @param maxWidthPx Maximum allowed rendered glyph width inside its well or halo.
 * @param minFontPx Minimum permissible scaled font size in logical pixels.
 * @returns Clamped font size in logical pixels that fits within `maxWidthPx`.
 */
function fitEmojiFontSize(
    ctx: CanvasRenderingContext2D,
    emoji: string,
    baseFontPx: number,
    maxWidthPx: number,
    minFontPx = 7,
): number {
    ctx.font = `${baseFontPx}px ${EMOJI_FONT_STACK}`;
    if (typeof ctx.measureText !== 'function') {
        return baseFontPx;
    }
    const measured = ctx.measureText(emoji)?.width ?? 0;
    if (!Number.isFinite(measured) || measured <= maxWidthPx || measured <= 0) {
        return baseFontPx;
    }
    const scaled = Math.floor(((baseFontPx * maxWidthPx) / measured) * 10) / 10;
    return Math.max(minFontPx, Math.min(baseFontPx, scaled));
}

/**
 * Determine whether a hex color is perceptually very light (for choosing dark vs. white pin borders).
 * @param cssColor Sanitized CSS color string.
 * @returns `true` if the color is very bright (`#f8fafc`, `'white'`, light yellows, etc.).
 */
function isVeryLightColor(cssColor: string): boolean {
    const lower = cssColor.trim().toLowerCase();
    if (lower === 'white' || lower === '#fff' || lower === '#ffffff') {
        return true;
    }
    const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(lower);
    if (!hexMatch) return false;
    let hex = hexMatch[1];
    if (hex.length === 3) {
        hex = `${hex[0]}${hex[0]}${hex[1]}${hex[1]}${hex[2]}${hex[2]}`;
    }
    const r = Number.parseInt(hex.slice(0, 2), 16) / 255;
    const g = Number.parseInt(hex.slice(2, 4), 16) / 255;
    const b = Number.parseInt(hex.slice(4, 6), 16) / 255;
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    return luminance > 0.82;
}

/**
 * Extract a sanitized border color from a CSS border shorthand (e.g. `'1px solid #000'`).
 * @param border Raw CSS border declaration from `IconBadgeOptions.border`.
 * @returns Safe CSS color string if found, or `''`.
 */
function extractBorderColor(border?: string): string {
    if (typeof border !== 'string' || !border.trim()) return '';
    const tokens = border.trim().split(/\s+/);
    for (let i = tokens.length - 1; i >= 0; i--) {
        const token = tokens[i];
        if (
            token === 'solid' ||
            token === 'dashed' ||
            token === 'dotted' ||
            token === 'double' ||
            token === 'none' ||
            /^\d+(?:\.\d+)?(?:px|em|rem)?$/i.test(token)
        ) {
            continue;
        }
        const safe = sanitizeCssColor(token);
        if (safe) return resolveMarkerColor(safe, safe);
    }
    return '';
}

/**
 * Resolve the active `Document` for offscreen canvas creation and theme inspection
 * with full Obsidian popout-window (`activeDocument`) compatibility.
 * @param doc Optional explicitly provided `Document`.
 * @returns Owning `Document`, or `undefined` outside a DOM environment.
 */
function resolveActiveDocument(doc?: Document): Document | undefined {
    if (doc) return doc;
    if (typeof activeDocument !== 'undefined') return activeDocument;
    if (typeof window !== 'undefined' && window.document) {
        return window.document;
    }
    return undefined;
}

/**
 * Resolve `'auto'` theme against Obsidian's `activeDocument.body.classList.contains('theme-dark')`.
 * @param theme Requested theme preference.
 * @param doc Optional owning `Document`.
 * @returns Concrete `'light'` or `'dark'` theme.
 */
function resolveTheme(
    theme: SpriteTheme | undefined,
    doc?: Document,
): 'light' | 'dark' {
    if (theme === 'light' || theme === 'dark') return theme;
    const targetDoc = resolveActiveDocument(doc);
    if (targetDoc?.body?.classList?.contains('theme-dark')) {
        return 'dark';
    }
    return 'light';
}

/**
 * Felzenszwalb & Huttenlocher 1D squared Euclidean distance transform in $O(N)$ time.
 * @param grid Input 1D squared-distance values.
 * @param offset Start offset inside `grid`.
 * @param stride Index stride between adjacent samples.
 * @param length Number of samples along this 1D slice.
 * @param f Scratch buffer of length `>= length`.
 * @param v Scratch parabola vertex indices buffer of length `>= length`.
 * @param z Scratch parabola intersection bounds buffer of length `>= length + 1`.
 */
function edt1d(
    grid: Float64Array,
    offset: number,
    stride: number,
    length: number,
    f: Float64Array,
    v: Int32Array,
    z: Float64Array,
): void {
    for (let i = 0; i < length; i++) {
        f[i] = grid[offset + i * stride];
    }
    v[0] = 0;
    z[0] = -INF;
    z[1] = INF;
    let k = 0;
    for (let q = 1; q < length; q++) {
        let s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        while (s <= z[k]) {
            k--;
            s = (f[q] + q * q - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
        }
        k++;
        v[k] = q;
        z[k] = s;
        z[k + 1] = INF;
    }
    k = 0;
    for (let q = 0; q < length; q++) {
        while (z[k + 1] < q) {
            k++;
        }
        const dx = q - v[k];
        grid[offset + q * stride] = dx * dx + f[v[k]];
    }
}

/**
 * Run a 2D separable Euclidean distance transform in place on `grid` (`width × height`).
 * @param grid Squared-distance field modified in place.
 * @param width Image width in pixels.
 * @param height Image height in pixels.
 * @param f Scratch buffer of length `max(width, height)`.
 * @param v Scratch buffer of length `max(width, height)`.
 * @param z Scratch buffer of length `max(width, height) + 1`.
 */
function edt2d(
    grid: Float64Array,
    width: number,
    height: number,
    f: Float64Array,
    v: Int32Array,
    z: Float64Array,
): void {
    for (let x = 0; x < width; x++) {
        edt1d(grid, x, width, height, f, v, z);
    }
    for (let y = 0; y < height; y++) {
        edt1d(grid, y * width, 1, width, f, v, z);
    }
}

/**
 * Convert a rasterized RGBA silhouette buffer into an exact Euclidean Signed Distance Field
 * RGBA buffer compatible with MapLibre GL `{ sdf: true }` (alpha channel encodes SDF with
 * `cutoff = 0.75`).
 * @param rgba Source RGBA buffer (`width * height * 4`).
 * @param width Backing pixel width.
 * @param height Backing pixel height.
 * @param radiusPx SDF falloff radius in backing pixels.
 * @returns Newly allocated RGBA buffer with white RGB and SDF-encoded alpha channel.
 */
function convertAlphaMaskToSdfRgba(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    radiusPx: number,
): Uint8ClampedArray {
    const size = width * height;
    const out = new Uint8ClampedArray(size * 4);
    if (size === 0 || radiusPx <= 0) return out;

    const gridOuter = new Float64Array(size);
    const gridInner = new Float64Array(size);
    let anyInside = false;
    let anyOutside = false;

    for (let i = 0; i < size; i++) {
        const a = rgba[i * 4 + 3] / 255;
        if (a >= 1) {
            gridOuter[i] = 0;
            gridInner[i] = INF;
            anyInside = true;
        } else if (a <= 0) {
            gridOuter[i] = INF;
            gridInner[i] = 0;
            anyOutside = true;
        } else {
            const d = 0.5 - a;
            gridOuter[i] = d > 0 ? d * d : 0;
            gridInner[i] = d < 0 ? d * d : 0;
            anyInside = true;
            anyOutside = true;
        }
    }

    if (!anyInside) {
        return out;
    }
    if (!anyOutside) {
        for (let i = 0; i < size; i++) {
            out[i * 4] = 255;
            out[i * 4 + 1] = 255;
            out[i * 4 + 2] = 255;
            out[i * 4 + 3] = 255;
        }
        return out;
    }

    const maxDim = Math.max(width, height);
    const f = new Float64Array(maxDim);
    const v = new Int32Array(maxDim);
    const z = new Float64Array(maxDim + 1);

    edt2d(gridOuter, width, height, f, v, z);
    edt2d(gridInner, width, height, f, v, z);

    for (let i = 0; i < size; i++) {
        const dist = Math.sqrt(gridOuter[i]) - Math.sqrt(gridInner[i]);
        const normalized = SDF_CUTOFF - dist / radiusPx;
        const byteVal = Math.max(
            0,
            Math.min(255, Math.round(normalized * 255)),
        );
        out[i * 4] = 255;
        out[i * 4 + 1] = 255;
        out[i * 4 + 2] = 255;
        out[i * 4 + 3] = byteVal;
    }
    return out;
}

/**
 * Trace a regular N-pointed star polygon centered at `(cx, cy)` onto `ctx`.
 * @param ctx Active Canvas2D context.
 * @param cx Center X coordinate.
 * @param cy Center Y coordinate.
 * @param outerR Outer vertex radius.
 * @param innerR Inner vertex radius.
 * @param points Number of outer tips (default `5`).
 */
function traceStarPath(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    outerR: number,
    innerR: number,
    points = 5,
): void {
    const step = Math.PI / points;
    ctx.beginPath();
    for (let i = 0; i < points * 2; i++) {
        const r = i % 2 === 0 ? outerR : innerR;
        const angle = i * step - Math.PI / 2;
        const px = cx + Math.cos(angle) * r;
        const py = cy + Math.sin(angle) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
    }
    ctx.closePath();
}

/**
 * Trace a regular polygon of `sides` vertices centered at `(cx, cy)` onto `ctx`.
 * @param ctx Active Canvas2D context.
 * @param cx Center X coordinate.
 * @param cy Center Y coordinate.
 * @param radius Circumradius.
 * @param sides Number of polygon sides.
 * @param rotationRad Starting angle offset in radians.
 */
function traceRegularPolygonPath(
    ctx: CanvasRenderingContext2D,
    cx: number,
    cy: number,
    radius: number,
    sides: number,
    rotationRad = -Math.PI / 2,
): void {
    ctx.beginPath();
    for (let i = 0; i < sides; i++) {
        const angle = rotationRad + (i * Math.PI * 2) / sides;
        const px = cx + Math.cos(angle) * radius;
        const py = cy + Math.sin(angle) * radius;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
    }
    ctx.closePath();
}

/**
 * Trace a rounded rectangle path onto `ctx`.
 * @param ctx Active Canvas2D context.
 * @param x Left coordinate.
 * @param y Top coordinate.
 * @param w Width.
 * @param h Height.
 * @param radius Corner radius.
 */
function traceRoundedRectPath(
    ctx: CanvasRenderingContext2D,
    x: number,
    y: number,
    w: number,
    h: number,
    radius: number,
): void {
    const r = Math.max(0, Math.min(radius, w / 2, h / 2));
    ctx.beginPath();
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
 * Trace one of the 5 marker pin silhouettes inside a `(cx, headCy, tipY)` coordinate frame.
 * @param ctx Active Canvas2D context.
 * @param shape Pin silhouette variant.
 * @param cx Horizontal center.
 * @param headCy Vertical center of the pin head.
 * @param headR Nominal radius of the pin head.
 * @param tipY Bottom anchor Y coordinate for teardrop/pointed pins.
 */
function tracePinSilhouettePath(
    ctx: CanvasRenderingContext2D,
    shape: PinShape,
    cx: number,
    headCy: number,
    headR: number,
    tipY: number,
): void {
    switch (shape) {
        case 'simple-circle': {
            ctx.beginPath();
            ctx.arc(cx, headCy, headR, 0, Math.PI * 2);
            ctx.closePath();
            break;
        }
        case 'square': {
            const halfW = headR * 0.96;
            const top = headCy - halfW;
            const bottom = headCy + halfW * 0.85;
            const r = 4.5;
            const neckW = 5.5;
            ctx.beginPath();
            ctx.moveTo(cx - halfW + r, top);
            ctx.lineTo(cx + halfW - r, top);
            ctx.quadraticCurveTo(cx + halfW, top, cx + halfW, top + r);
            ctx.lineTo(cx + halfW, bottom - r);
            ctx.quadraticCurveTo(cx + halfW, bottom, cx + halfW - r, bottom);
            ctx.lineTo(cx + neckW, bottom);
            ctx.lineTo(cx, tipY);
            ctx.lineTo(cx - neckW, bottom);
            ctx.lineTo(cx - halfW + r, bottom);
            ctx.quadraticCurveTo(cx - halfW, bottom, cx - halfW, bottom - r);
            ctx.lineTo(cx - halfW, top + r);
            ctx.quadraticCurveTo(cx - halfW, top, cx - halfW + r, top);
            ctx.closePath();
            break;
        }
        case 'star': {
            // Draw cohesive star head with integrated downward pointer tip
            const outerR = headR * 1.08;
            const innerR = headR * 0.54;
            const step = Math.PI / 5;
            ctx.beginPath();
            for (let i = 0; i < 10; i++) {
                const r = i % 2 === 0 ? outerR : innerR;
                const angle = i * step - Math.PI / 2;
                const px = cx + Math.cos(angle) * r;
                const py = headCy + Math.sin(angle) * r;
                if (i === 0) {
                    ctx.moveTo(px, py);
                } else if (i === 5) {
                    // Extend bottom inner cleft cleanly down to the pin tip
                    ctx.lineTo(cx, tipY);
                } else {
                    ctx.lineTo(px, py);
                }
            }
            ctx.closePath();
            break;
        }
        case 'penta': {
            const topY = headCy - headR;
            const shoulderY = headCy - headR * 0.22;
            const lowerY = headCy + headR * 0.62;
            ctx.beginPath();
            ctx.moveTo(cx, topY);
            ctx.lineTo(cx + headR * 1.02, shoulderY);
            ctx.lineTo(cx + headR * 0.68, lowerY);
            ctx.lineTo(cx, tipY);
            ctx.lineTo(cx - headR * 0.68, lowerY);
            ctx.lineTo(cx - headR * 1.02, shoulderY);
            ctx.closePath();
            break;
        }
        case 'circle':
        default: {
            // Classic smooth cartographic teardrop pin
            const startAngle = Math.PI * 0.22;
            const endAngle = Math.PI * 0.78;
            ctx.beginPath();
            ctx.arc(
                cx,
                headCy,
                headR,
                endAngle,
                startAngle + Math.PI * 2,
                false,
            );
            ctx.bezierCurveTo(
                cx + headR * 0.65,
                headCy + headR * 1.12,
                cx + headR * 0.14,
                tipY - 4,
                cx,
                tipY,
            );
            ctx.bezierCurveTo(
                cx - headR * 0.14,
                tipY - 4,
                cx - headR * 0.65,
                headCy + headR * 1.12,
                cx + Math.cos(endAngle) * headR,
                headCy + Math.sin(endAngle) * headR,
            );
            ctx.closePath();
            break;
        }
    }
}

/**
 * Draw a minimal vector fallback glyph when Obsidian's `getIcon()` is unavailable
 * (e.g. headless JSDOM tests or unmapped custom icon names).
 * @param ctx Active Canvas2D context.
 * @param lucideName Canonical Lucide icon slug.
 * @param cx Center X coordinate.
 * @param cy Center Y coordinate.
 * @param size Target glyph square size in logical pixels.
 * @param color Glyph stroke/fill color.
 */
function drawFallbackVectorGlyph(
    ctx: CanvasRenderingContext2D,
    lucideName: string,
    cx: number,
    cy: number,
    size: number,
    color: string,
): void {
    const r = size * 0.36;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = Math.max(1.4, size * 0.12);
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    switch (lucideName) {
        case 'circle':
        case 'circle-dot':
            ctx.beginPath();
            ctx.arc(cx, cy, r * 0.72, 0, Math.PI * 2);
            ctx.fill();
            break;
        case 'star':
            traceStarPath(ctx, cx, cy, r * 1.05, r * 0.48, 5);
            ctx.fill();
            break;
        case 'search':
            ctx.beginPath();
            ctx.arc(cx - r * 0.18, cy - r * 0.18, r * 0.62, 0, Math.PI * 2);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(cx + r * 0.25, cy + r * 0.25);
            ctx.lineTo(cx + r * 0.85, cy + r * 0.85);
            ctx.stroke();
            break;
        case 'flag':
            ctx.beginPath();
            ctx.moveTo(cx - r * 0.55, cy + r * 0.85);
            ctx.lineTo(cx - r * 0.55, cy - r * 0.85);
            ctx.lineTo(cx + r * 0.72, cy - r * 0.42);
            ctx.lineTo(cx - r * 0.55, cy + r * 0.05);
            ctx.stroke();
            break;
        case 'move':
            ctx.beginPath();
            ctx.moveTo(cx - r, cy);
            ctx.lineTo(cx + r, cy);
            ctx.moveTo(cx, cy - r);
            ctx.lineTo(cx, cy + r);
            ctx.stroke();
            break;
        case 'plus':
            ctx.beginPath();
            ctx.moveTo(cx - r * 0.75, cy);
            ctx.lineTo(cx + r * 0.75, cy);
            ctx.moveTo(cx, cy - r * 0.75);
            ctx.lineTo(cx, cy + r * 0.75);
            ctx.stroke();
            break;
        case 'minus':
            ctx.beginPath();
            ctx.moveTo(cx - r * 0.75, cy);
            ctx.lineTo(cx + r * 0.75, cy);
            ctx.stroke();
            break;
        case 'x':
            ctx.beginPath();
            ctx.moveTo(cx - r * 0.68, cy - r * 0.68);
            ctx.lineTo(cx + r * 0.68, cy + r * 0.68);
            ctx.moveTo(cx + r * 0.68, cy - r * 0.68);
            ctx.lineTo(cx - r * 0.68, cy + r * 0.68);
            ctx.stroke();
            break;
        case 'check':
            ctx.beginPath();
            ctx.moveTo(cx - r * 0.75, cy);
            ctx.lineTo(cx - r * 0.15, cy + r * 0.6);
            ctx.lineTo(cx + r * 0.8, cy - r * 0.55);
            ctx.stroke();
            break;
        default:
            ctx.beginPath();
            ctx.arc(cx, cy, r * 0.6, 0, Math.PI * 2);
            ctx.fill();
            break;
    }
    ctx.restore();
}

/**
 * Compute a deterministic `mv-pin:<hash>` sprite ID for a composite marker pin specification.
 * @param spec Marker pin styling and optional corner badges.
 * @returns Deterministic MapLibre sprite identifier.
 */
export function buildPinSpriteId(spec: PinSpriteSpec): string {
    const shape = normalizePinShape(spec.shape);
    const markerColor = resolvePinSpecColor(spec, shape);
    const iconColor = resolveMarkerColor(spec.iconColor, DEFAULT_GLYPH_COLOR);
    const glyphRaw = (spec.icon || '').trim() || (spec.number || '').trim();
    const prefix = (spec.prefix ?? '').trim().toLowerCase();
    const badges = (spec.badges ?? [])
        .filter((b) => Boolean(b && b.badge && b.badge.trim()))
        .map((b) => ({
            badge: b.badge?.trim() ?? '',
            backColor: resolveMarkerColor(b.backColor, '#dc2626'),
            textColor: resolveMarkerColor(b.textColor, '#ffffff'),
            border: (b.border ?? '').trim(),
        }));
    const canonical = JSON.stringify([
        shape,
        markerColor,
        iconColor,
        prefix,
        glyphRaw,
        badges,
    ]);
    return `mv-pin:${fnv1aHex(canonical)}`;
}

/**
 * Compute a deterministic `mv-shape:<shape>:<fill>:<stroke>:<size>[:<symbol>]` sprite ID
 * for a GeoJSON geometric point marker.
 * @param spec Geometric point shape specification.
 * @returns Deterministic MapLibre sprite identifier parseable by `handleStyleImageMissing`.
 */
export function buildShapeSpriteId(spec: GeoJsonShapeSpec): string {
    const shape = normalizeGeoJsonShapeKind(spec.shape);
    const defaultFill = resolveDefaultGeoJsonShapeFill(shape);
    const resolvedFill = resolveMarkerColor(spec.fill, defaultFill);
    const fill =
        shape === 'emoji-pin' && resolvedFill === 'transparent'
            ? DEFAULT_EMOJI_PIN_COLOR
            : resolvedFill;
    const stroke = resolveMarkerColor(spec.stroke, '#ffffff');
    const defaultSize = resolveDefaultGeoJsonShapeSize(shape);
    const size = Math.round(clampNumber(spec.size, 8, 64, defaultSize));
    const symbol = (spec.symbol ?? '').trim();
    const base = `mv-shape:${shape}:${encodeURIComponent(fill)}:${encodeURIComponent(stroke)}:${size}`;
    return symbol ? `${base}:${encodeURIComponent(symbol)}` : base;
}

/**
 * Compute a deterministic `mv-pat:<pattern>:<color>:<spacing>:<opacityPct>` sprite ID
 * for a repeating polygon hatch/stipple pattern.
 * @param spec Hatch or stipple pattern specification.
 * @returns Deterministic MapLibre sprite identifier parseable by `handleStyleImageMissing`.
 */
export function buildPatternSpriteId(spec: HatchPatternSpec): string {
    const pattern = normalizeHatchPattern(spec.pattern) ?? 'diagonal-ne';
    const color = resolveMarkerColor(spec.color, DEFAULT_PIN_COLOR);
    const spacing = Math.round(clampNumber(spec.spacing, 4, 32, 10));
    const opacityPct = Math.round(clampNumber(spec.opacity, 0, 1, 0.55) * 100);
    return `mv-pat:${pattern}:${encodeURIComponent(color)}:${spacing}:${opacityPct}`;
}

/**
 * Compute a deterministic `mv-cluster:<paletteGen>:<size>:<slices>:<count>` sprite ID
 * for a proportional semantic donut cluster ring.
 * @param slices Aggregated color slices for the donut ring.
 * @param totalCount Total child marker count shown inside the center badge.
 * @param options Optional palette generation, explicit size, and theme.
 * @returns Deterministic MapLibre sprite identifier parseable by `handleStyleImageMissing`.
 */
export function buildClusterSpriteId(
    slices: ClusterColorSlice[],
    totalCount: number,
    options: ClusterSpriteOptions = {},
): string {
    const count = Math.max(0, Math.trunc(totalCount));
    const computedSize =
        options.sizePx ?? (count >= 100 ? 44 : count >= 10 ? 40 : 36);
    const size = Math.round(clampNumber(computedSize, 32, 64, 38));
    const themeTag =
        options.theme === 'dark' ? 'd' : options.theme === 'light' ? 'l' : 'a';
    const rawGen = String(options.paletteGen ?? 'g0').replace(
        /[^a-zA-Z0-9_-]/g,
        '',
    );
    const gen = `${rawGen || 'g0'}-${themeTag}`;

    const effectiveSlices =
        slices.length > 0
            ? slices
            : [{ color: DEFAULT_PIN_COLOR, count: Math.max(1, count) }];
    const encodedSlices = effectiveSlices
        .map((s) => {
            const c = resolveMarkerColor(s.color, DEFAULT_PIN_COLOR);
            const n = Math.max(1, Math.trunc(s.count));
            return `${encodeURIComponent(c)}~${n}`;
        })
        .join(',');

    return `mv-cluster:${gen}:${size}:${encodedSlices}:${count}`;
}

/**
 * Compute a deterministic `mv-label:<theme>:<hash>` sprite ID for an offline label pill.
 * @param spec Label text and visual options.
 * @param doc Optional owning `Document` used when `spec.theme` is `'auto'`.
 * @returns Deterministic MapLibre sprite identifier.
 */
export function buildLabelSpriteId(
    spec: LabelPillSpec,
    doc?: Document,
): string {
    const theme = resolveTheme(spec.theme, doc);
    const text = (spec.text ?? '').trim();
    const accent = spec.accentColor
        ? resolveMarkerColor(spec.accentColor, '')
        : '';
    const maxW = Math.round(clampNumber(spec.maxWidthPx, 48, 360, 180));
    const fontSize = Math.round(clampNumber(spec.fontSizePx, 8, 24, 11));
    const hash = fnv1aHex(JSON.stringify([text, accent, maxW, fontSize]));
    return `mv-label:${theme}:${hash}`;
}

/**
 * Bounded-LRU, HiDPI GPU Sprite & SDF Atlas Factory for MapLibre GL.
 *
 * Manages synchronous Canvas2D rasterization of SDF pin silhouettes, composite pins
 * with Lucide glyphs & corner badges, GeoJSON point shapes, 7 repeating hatch/stipple
 * fill patterns, semantic donut cluster rings, and offline-safe label pills.
 *
 * ### Re-Entrancy & Anti-Livelock Invariant
 * MapLibre GL's `ImageManager._getImagesForIds()` emits `styleimagemissing` synchronously
 * for every missing sprite in the active viewport. Calling `map.removeImage()` synchronously
 * inside {@link handleStyleImageMissing} when a viewport renders more unique sprites than the
 * residency cap (`MAX_CLUSTER_SPRITES = 256`, `MAX_SPRITES = 512`) triggers an infinite
 * `styleimagemissing -> addImage -> removeImage -> styleimagemissing` livelock.
 *
 * To preserve bounded GPU residency with zero livelock:
 * 1. Every sprite requested or touched during {@link handleStyleImageMissing} is protected in
 *    `frameProtectedIds` until whichever fires FIRST: the mounted map(s) reaching `'idle'`
 *    (`map.once('idle', ...)`) OR a bounded popout-safe fallback timer
 *    ({@link FRAME_PROTECTION_MAX_MS} = 1000 ms, or `0 ms` when `map.once` is unavailable).
 *    The 1 s ceiling guarantees bounded GPU memory even during continuous
 *    `setPaintProperty` animations (such as animated flow arrows) that prevent MapLibre
 *    from ever firing `'idle'`.
 * 2. LRU and cluster-cap evictions never call `map.removeImage()` synchronously; they enqueue
 *    unprotected victims into `pendingGpuEvictions` and drain them asynchronously via
 *    {@link flushGpuEvictions} after MapLibre finishes its `_getImagesForIds()` pass.
 * 3. If a queued victim is re-requested or pinned before flush, it is rescued from
 *    `pendingGpuEvictions` without touching GPU residency.
 * 4. If every currently resident cluster sprite belongs to the active viewport burst, eviction
 *    waits gracefully until `'idle'` or the 1 s ceiling releases `frameProtectedIds` and a
 *    subsequent pan/zoom introduces new cluster IDs.
 */
export class SpriteAtlas {
    private readonly maxSprites: number;
    private readonly maxClusterSprites: number;
    private readonly pixelRatio: number;
    private readonly doc: Document | undefined;
    private readonly iconResolver: LucideIconLookup;
    private readonly cache = new Map<string, CacheEntry>();
    private readonly pinSpecs = new Map<string, PinSpriteSpec>();
    private readonly labelSpecs = new Map<string, LabelPillSpec>();
    private readonly mountedMaps = new Set<SpriteMapLike>();
    private readonly activeSpritesByOwner = new Map<string, Set<string>>();
    private readonly activeSpriteRefCounts = new Map<string, number>();
    private readonly liveClusterIds = new Set<string>();
    private readonly liveGpuSpriteIds = new Set<string>();
    private readonly frameProtectedIds = new Set<string>();
    private readonly pendingGpuEvictions = new Set<string>();
    private readonly pendingIdleListeners = new Map<
        SpriteMapLike,
        () => void
    >();
    private readonly attachedListeners = new Map<
        SpriteMapLike,
        (event: unknown) => void
    >();
    private styleImageMissingDepth = 0;
    private gpuEvictionFlushTimer: number | null = null;
    private gpuEvictionFlushTimerWin: Window | null = null;
    private frameReleaseTimer: number | null = null;
    private frameReleaseTimerWin: Window | null = null;

    /**
     * Create a new {@link SpriteAtlas} instance.
     * @param options Optional LRU capacity, pixel ratio, owning document, and Lucide resolver.
     */
    constructor(options: SpriteAtlasOptions = {}) {
        this.maxSprites = Math.max(
            8,
            Math.trunc(options.maxSprites ?? MAX_SPRITES),
        );
        this.maxClusterSprites = Math.min(
            this.maxSprites,
            Math.max(
                1,
                Math.trunc(options.maxClusterSprites ?? MAX_CLUSTER_SPRITES),
            ),
        );
        this.pixelRatio = Math.min(
            4,
            Math.max(
                1,
                Math.round(
                    clampNumber(options.pixelRatio, 1, 4, DEFAULT_PIXEL_RATIO),
                ),
            ),
        );
        this.doc = options.doc;
        this.iconResolver = options.iconResolver ?? lookupObsidianLucideIcon;
    }

    /**
     * Number of sprites currently stored in the bounded LRU cache.
     * @returns Cached sprite count (`<= maxSprites`).
     */
    public get size(): number {
        return this.cache.size;
    }

    /**
     * Configured maximum sprite capacity before LRU eviction.
     * @returns Maximum LRU cache size.
     */
    public get capacity(): number {
        return this.maxSprites;
    }

    /**
     * Check whether a sprite ID is currently resident in the LRU cache.
     * @param id Sprite identifier.
     * @returns `true` if cached; `false` otherwise.
     */
    public has(id: string): boolean {
        return this.cache.has(id);
    }

    /**
     * Retrieve a cached sprite image and refresh its LRU recency.
     * @param id Sprite identifier.
     * @returns Cached {@link SpriteImageData}, or `undefined` on cache miss.
     */
    public get(id: string): SpriteImageData | undefined {
        const entry = this.cache.get(id);
        if (!entry) return undefined;
        // Refresh insertion order for O(1) LRU tracking
        this.cache.delete(id);
        this.cache.set(id, entry);
        return entry.image;
    }

    /**
     * Return a PNG `data:image/png;base64,...` URL for a cached sprite ID
     * (used by Svelte UI previews such as `ClusterPickerPopup` and `DisplayRuleLine`).
     * @param id Sprite identifier.
     * @returns Data URL string, or `null` if the sprite is not cached or Canvas export is unavailable.
     */
    public toDataUrl(id: string): string | null {
        const entry = this.cache.get(id);
        if (!entry) return null;
        this.cache.delete(id);
        this.cache.set(id, entry);
        return entry.dataUrl;
    }

    /**
     * Render a composite marker pin directly into a PNG data URL for Svelte UI previews,
     * caching the underlying sprite in the LRU atlas.
     * @param spec Pin specification (shape, colors, glyph, badges).
     * @returns PNG data URL string, or `null` when canvas encoding is unavailable.
     */
    public renderPinToDataUrl(spec: PinSpriteSpec): string | null {
        const { id } = this.getOrCreatePinSprite(spec);
        return this.toDataUrl(id);
    }

    /**
     * Attach this atlas to a MapLibre map: pre-registers all 6 base SDF sprites and
     * installs a `styleimagemissing` listener for lazy on-demand sprite synthesis.
     * Tracks the mounted map so LRU and cluster eviction removes stale textures
     * from MapLibre's GPU `ImageManager` via `map.removeImage()`.
     * @param map Active MapLibre map instance.
     */
    public attachToMap(map: SpriteMapLike): void {
        this.detachFromMap(map);
        this.mountedMaps.add(map);
        this.registerBaseSdfSprites(map);
        if (typeof map.on === 'function') {
            const listener = (event: unknown) => {
                if (
                    event &&
                    typeof event === 'object' &&
                    'id' in event &&
                    typeof (event as { id?: unknown }).id === 'string'
                ) {
                    this.handleStyleImageMissing(
                        map,
                        (event as { id: string }).id,
                    );
                }
            };
            this.attachedListeners.set(map, listener);
            map.on('styleimagemissing', listener);
        }
    }

    /**
     * Detach a previously installed `styleimagemissing` listener (and any pending
     * `'idle'` frame-protection listener) and stop tracking GPU residency for `map`.
     * @param map MapLibre map instance to detach.
     */
    public detachFromMap(map: SpriteMapLike): void {
        const listener = this.attachedListeners.get(map);
        if (listener) {
            if (typeof map.off === 'function') {
                map.off('styleimagemissing', listener);
            }
            this.attachedListeners.delete(map);
        }
        const idleListener = this.pendingIdleListeners.get(map);
        if (idleListener) {
            if (typeof map.off === 'function') {
                map.off('idle', idleListener);
            }
            this.pendingIdleListeners.delete(map);
        }
        this.mountedMaps.delete(map);
    }

    /**
     * Pin the currently active static sprite IDs owned by `ownerKey` (e.g. active
     * marker pins, GeoJSON point shapes, or label pills) using reference counting
     * so transient dynamic sprites (`mv-cluster:*`) evict before active layer sprites.
     *
     * @param ownerKey Unique owner namespace identifier.
     * @param ids Iterable of sprite IDs currently referenced by `ownerKey`.
     */
    public setActiveSprites(ownerKey: string, ids: Iterable<string>): void {
        const prev = this.activeSpritesByOwner.get(ownerKey);
        const next = new Set<string>();
        for (const id of ids) {
            if (typeof id === 'string' && id.length > 0) {
                next.add(id);
            }
        }

        if (prev) {
            for (const oldId of prev) {
                if (!next.has(oldId)) {
                    const count =
                        (this.activeSpriteRefCounts.get(oldId) ?? 1) - 1;
                    if (count <= 0) {
                        this.activeSpriteRefCounts.delete(oldId);
                    } else {
                        this.activeSpriteRefCounts.set(oldId, count);
                    }
                }
            }
        }

        for (const newId of next) {
            this.pendingGpuEvictions.delete(newId);
            if (!prev || !prev.has(newId)) {
                this.activeSpriteRefCounts.set(
                    newId,
                    (this.activeSpriteRefCounts.get(newId) ?? 0) + 1,
                );
            }
        }

        if (next.size > 0) {
            this.activeSpritesByOwner.set(ownerKey, next);
        } else {
            this.activeSpritesByOwner.delete(ownerKey);
        }
    }

    /**
     * Release all sprite pins previously registered for `ownerKey`.
     *
     * @param ownerKey Unique owner namespace identifier.
     */
    public clearActiveSprites(ownerKey: string): void {
        this.setActiveSprites(ownerKey, []);
    }

    /**
     * Immediately prune obsolete `mv-cluster:*` sprites (any cluster sprite that
     * does not start with `activePrefix`, or ALL cluster sprites when `activePrefix`
     * is omitted) from BOTH the CPU LRU cache and every attached map's GPU
     * `ImageManager` via `map.removeImage()`.
     *
     * Immediate synchronous GPU removal is strictly safe here because callers invoke
     * `pruneStaleClusterSprites(activePrefix)` only after advancing the cluster layer's
     * palette/theme generation expression, so obsolete prior-generation prefixes can
     * never be re-requested by MapLibre's `_getImagesForIds()` pass.
     *
     * @param activePrefix Optional active generation/theme prefix (e.g. `'mv-cluster:g2-d:'`).
     * @returns Number of stale cluster sprites removed.
     */
    public pruneStaleClusterSprites(activePrefix?: string): number {
        const candidates = new Set<string>(this.liveClusterIds);
        for (const key of this.cache.keys()) {
            if (key.startsWith('mv-cluster:')) {
                candidates.add(key);
            }
        }
        for (const key of this.pendingGpuEvictions) {
            if (key.startsWith('mv-cluster:')) {
                candidates.add(key);
            }
        }
        let removed = 0;
        for (const id of candidates) {
            if (activePrefix && id.startsWith(activePrefix)) {
                continue;
            }
            const existedInCache = this.cache.delete(id);
            const existedInLive = this.liveClusterIds.delete(id);
            this.liveGpuSpriteIds.delete(id);
            this.frameProtectedIds.delete(id);
            this.pendingGpuEvictions.delete(id);
            this.removeImageFromMountedMaps(id);
            if (existedInCache || existedInLive) {
                removed++;
            }
        }
        return removed;
    }

    /**
     * Drain all deferred GPU image evictions queued by bounded-LRU or cluster-cap
     * pressure and end the current frame-burst protection window.
     *
     * This method enforces the anti-livelock boundary:
     * - If invoked re-entrantly while inside {@link handleStyleImageMissing}, it
     *   returns `0` immediately without calling `map.removeImage()`.
     * - Any sprite ID that was pinned via {@link setActiveSprites}, protected in
     *   the current frame burst, or re-inserted into the CPU LRU cache is skipped.
     * - After removing eligible stale sprites from every mounted map's GPU
     *   `ImageManager`, `frameProtectedIds` is cleared so prior-viewport sprites
     *   become eligible for eviction on subsequent zoom/pan frames.
     *
     * @returns Number of stale GPU sprites removed from mounted maps.
     */
    public flushGpuEvictions(): number {
        if (this.styleImageMissingDepth > 0) {
            return 0;
        }
        this.cancelScheduledFlushes();
        const removed = this.flushPendingGpuEvictionsOnly();
        this.frameProtectedIds.clear();
        return removed;
    }

    /**
     * Pre-register all 6 GPU-tintable SDF base sprites (`mv-sdf-pin-circle`,
     * `mv-sdf-pin-square`, `mv-sdf-pin-star`, `mv-sdf-pin-penta`, `mv-sdf-pin-dot`,
     * `mv-sdf-chevron`) onto `map`.
     * @param map Active MapLibre map instance.
     */
    public registerBaseSdfSprites(map: SpriteMapLike): void {
        const ids: SdfSpriteId[] = [
            SDF_SPRITE_IDS.PIN_CIRCLE,
            SDF_SPRITE_IDS.PIN_SQUARE,
            SDF_SPRITE_IDS.PIN_STAR,
            SDF_SPRITE_IDS.PIN_PENTA,
            SDF_SPRITE_IDS.PIN_DOT,
            SDF_SPRITE_IDS.CHEVRON,
        ];
        for (const id of ids) {
            const image = this.getOrCreateSdfSprite(id);
            this.addImageToMap(map, id, image);
        }
    }

    /**
     * Lazily synthesize and register a missing MapLibre image on demand in response
     * to MapLibre's `styleimagemissing` event.
     *
     * Supports all Map View sprite namespaces:
     * - `mv-sdf-*` (SDF pin silhouettes & flow chevron)
     * - `mv-pin:<hash>` (previously registered composite pin specs)
     * - `mv-shape:<shape>:<fill>:<stroke>:<size>[:<symbol>]`
     * - `mv-pat:<pattern>:<color>:<spacing>:<opacity>`
     * - `mv-cluster:<paletteGen>:<size>:<slices>:<count>`
     * - `mv-label:<theme>:<hashOrEncodedText>`
     *
     * **Re-entrancy invariant**: Never calls `map.removeImage()` synchronously. Every
     * requested or already-present sprite is recorded in `frameProtectedIds` (and rescued
     * from `pendingGpuEvictions`) until the viewport settles on `'idle'` (or the next
     * macrotask when `map.once` is unavailable), preventing MapLibre `_getImagesForIds()`
     * eviction livelocks when a single frame displays more than `MAX_CLUSTER_SPRITES`
     * simultaneous clusters.
     *
     * @param map Active MapLibre map instance.
     * @param id Missing image identifier reported by MapLibre.
     * @returns `true` if the sprite was already present or synthesized and added; `false` if unrelated/unknown.
     */
    public handleStyleImageMissing(map: SpriteMapLike, id: string): boolean {
        if (typeof id !== 'string' || !id) return false;
        if (map.hasImage(id)) {
            this.protectForCurrentFrame(map, id);
            return true;
        }

        this.styleImageMissingDepth++;
        try {
            // 1. Fast path: already in atlas LRU cache
            const cached = this.get(id);
            if (cached) {
                this.protectForCurrentFrame(map, id);
                this.addImageToMap(map, id, cached);
                return true;
            }

            if (!id.startsWith('mv-')) {
                return false;
            }

            // 2. SDF base silhouettes & chevron
            if (SDF_ID_SET.has(id)) {
                this.protectForCurrentFrame(map, id);
                const img = this.getOrCreateSdfSprite(id as SdfSpriteId);
                this.addImageToMap(map, id, img);
                return true;
            }

            // 3. Re-synthesize evicted composite marker pin from spec registry
            if (id.startsWith('mv-pin:')) {
                const spec = this.pinSpecs.get(id);
                if (!spec) return false;
                this.protectForCurrentFrame(map, id);
                const { image } = this.getOrCreatePinSprite(spec);
                this.addImageToMap(map, id, image);
                return true;
            }

            // 4. Parse & synthesize GeoJSON geometric shape
            if (id.startsWith('mv-shape:')) {
                const parsed = this.parseShapeSpriteId(id);
                if (!parsed) return false;
                this.protectForCurrentFrame(map, id);
                const image = this.rasterizeGeoJsonShape(parsed);
                this.put(id, image, null);
                this.addImageToMap(map, id, image);
                return true;
            }

            // 5. Parse & synthesize repeating hatch/stipple fill-pattern
            if (id.startsWith('mv-pat:')) {
                const parsed = this.parsePatternSpriteId(id);
                if (!parsed) return false;
                this.protectForCurrentFrame(map, id);
                const image = this.rasterizeHatchPattern(parsed);
                this.put(id, image, null);
                this.addImageToMap(map, id, image);
                return true;
            }

            // 6. Parse & synthesize semantic donut cluster ring
            if (id.startsWith('mv-cluster:')) {
                const parsed = this.parseClusterSpriteId(id);
                if (!parsed) return false;
                this.protectForCurrentFrame(map, id);
                const image = this.rasterizeClusterRing(
                    parsed.slices,
                    parsed.count,
                    parsed.sizePx,
                    parsed.theme,
                );
                this.put(id, image, null);
                this.addImageToMap(map, id, image);
                return true;
            }

            // 7. Re-synthesize evicted or inline offline label pill
            if (id.startsWith('mv-label:')) {
                const stored = this.labelSpecs.get(id);
                if (stored) {
                    this.protectForCurrentFrame(map, id);
                    const { image } = this.getOrCreateLabelSprite(stored);
                    this.addImageToMap(map, id, image);
                    return true;
                }
                const parsed = this.parseInlineLabelSpriteId(id);
                if (!parsed) return false;
                this.protectForCurrentFrame(map, id);
                const image = this.rasterizeLabelPill(parsed);
                this.put(id, image, null);
                this.addImageToMap(map, id, image);
                return true;
            }

            return false;
        } finally {
            this.styleImageMissingDepth--;
        }
    }

    /**
     * Get or synthesize one of the 6 GPU-tintable SDF sprites (`sdf: true`).
     * @param id One of {@link SDF_SPRITE_IDS}.
     * @returns Cached or freshly computed SDF {@link SpriteImageData}.
     */
    public getOrCreateSdfSprite(id: SdfSpriteId): SpriteImageData {
        const cached = this.get(id);
        if (cached) return cached;

        const { image, dataUrl } = this.rasterizeSdfSprite(id);
        this.put(id, image, dataUrl);
        return image;
    }

    /**
     * Get or synthesize a composite marker pin sprite (with drop shadow, border,
     * Lucide/emoji/text center glyph, and up to 4 corner badges).
     * @param spec Pin visual specification.
     * @returns Deterministic sprite ID and RGBA {@link SpriteImageData}.
     */
    public getOrCreatePinSprite(spec: PinSpriteSpec): SynthesizedSprite {
        const id = buildPinSpriteId(spec);
        this.rememberPinSpec(id, spec);
        const cached = this.get(id);
        if (cached) {
            return { id, image: cached };
        }
        const { image, dataUrl } = this.rasterizePinSprite(spec);
        this.put(id, image, dataUrl);
        return { id, image };
    }

    /**
     * Get or synthesize a GeoJSON geometric point shape sprite
     * (`circle`, `square`, `diamond`, `triangle`, `star`, `cross`, `hexagon`,
     * `pin`, `dot`, `ring`, `crosshair`, `emoji-pin`, `emoji`) with optional centered glyph/symbol.
     * @param spec Geometric point shape specification.
     * @returns Deterministic sprite ID and RGBA {@link SpriteImageData}.
     */
    public getOrCreateShapeSprite(spec: GeoJsonShapeSpec): SynthesizedSprite {
        const id = buildShapeSpriteId(spec);
        const cached = this.get(id);
        if (cached) {
            return { id, image: cached };
        }
        const image = this.rasterizeGeoJsonShape(spec);
        this.put(id, image, null);
        return { id, image };
    }

    /**
     * Get or synthesize a seamless integer-tile HiDPI hatch or stipple
     * `fill-pattern` sprite for MapLibre polygons.
     * @param spec Hatch/stipple pattern specification.
     * @returns Deterministic sprite ID and RGBA {@link SpriteImageData}.
     */
    public getOrCreatePatternSprite(spec: HatchPatternSpec): SynthesizedSprite {
        const id = buildPatternSpriteId(spec);
        const cached = this.get(id);
        if (cached) {
            return { id, image: cached };
        }
        const image = this.rasterizeHatchPattern(spec);
        this.put(id, image, null);
        return { id, image };
    }

    /**
     * Get or synthesize a proportional semantic donut cluster ring sprite
     * with an Obsidian-aware center badge and offline Canvas2D count numeral.
     * @param slices Aggregated color slices for the cluster ring.
     * @param totalCount Total child marker count rendered at center.
     * @param options Optional palette generation, size, and theme.
     * @returns Deterministic sprite ID and RGBA {@link SpriteImageData}.
     */
    public getOrCreateClusterSprite(
        slices: ClusterColorSlice[],
        totalCount: number,
        options: ClusterSpriteOptions = {},
    ): SynthesizedSprite {
        const id = buildClusterSpriteId(slices, totalCount, options);
        const cached = this.get(id);
        if (cached) {
            return { id, image: cached };
        }
        const count = Math.max(0, Math.trunc(totalCount));
        const computedSize =
            options.sizePx ?? (count >= 100 ? 44 : count >= 10 ? 40 : 36);
        const size = Math.round(clampNumber(computedSize, 32, 64, 38));
        const theme = resolveTheme(options.theme, this.doc);
        const image = this.rasterizeClusterRing(slices, count, size, theme);
        this.put(id, image, null);
        return { id, image };
    }

    /**
     * Get or synthesize an offline-safe rounded label pill sprite for `markerLabels`
     * or polyline/ring `edge-label` callouts (requires zero MapLibre glyph servers).
     * @param spec Label text and theme/accent options.
     * @returns Deterministic sprite ID and RGBA {@link SpriteImageData}.
     */
    public getOrCreateLabelSprite(spec: LabelPillSpec): SynthesizedSprite {
        const id = buildLabelSpriteId(spec, this.doc);
        this.rememberLabelSpec(id, spec);
        const cached = this.get(id);
        if (cached) {
            return { id, image: cached };
        }
        const image = this.rasterizeLabelPill(spec);
        this.put(id, image, null);
        return { id, image };
    }

    /**
     * Clear all cached sprites, pending GPU evictions, frame protection state, and
     * stored spec registries, and detach any attached map listeners.
     */
    public clear(): void {
        this.cancelScheduledFlushes();
        const mapsToDetach = new Set<SpriteMapLike>([
            ...this.mountedMaps,
            ...this.attachedListeners.keys(),
            ...this.pendingIdleListeners.keys(),
        ]);
        for (const map of mapsToDetach) {
            this.detachFromMap(map);
        }
        this.mountedMaps.clear();
        this.cache.clear();
        this.pinSpecs.clear();
        this.labelSpecs.clear();
        this.activeSpritesByOwner.clear();
        this.activeSpriteRefCounts.clear();
        this.liveClusterIds.clear();
        this.liveGpuSpriteIds.clear();
        this.frameProtectedIds.clear();
        this.pendingGpuEvictions.clear();
    }

    /**
     * Protect a sprite ID for the duration of the current viewport frame burst,
     * rescuing it from any pending deferred GPU eviction and scheduling frame
     * protection release on the map's next `'idle'` event (or macrotask fallback).
     *
     * @param map Active MapLibre map instance requesting the sprite.
     * @param id Sprite identifier touched during `styleimagemissing`.
     */
    private protectForCurrentFrame(map: SpriteMapLike, id: string): void {
        this.frameProtectedIds.add(id);
        this.pendingGpuEvictions.delete(id);
        if (!SDF_ID_SET.has(id)) {
            this.liveGpuSpriteIds.delete(id);
            this.liveGpuSpriteIds.add(id);
        }
        if (id.startsWith('mv-cluster:')) {
            this.liveClusterIds.delete(id);
            this.liveClusterIds.add(id);
        }
        this.scheduleFrameProtectionRelease(map);
    }

    /**
     * Schedule release of `frameProtectedIds` by arming BOTH:
     * 1. A one-shot `'idle'` listener (`map.once('idle', ...)`) on every mounted map
     *    (including `map`) that implements `once()`, AND
     * 2. A bounded popout-safe fallback timer ({@link FRAME_PROTECTION_MAX_MS} = 1000 ms
     *    when `once()` is available, or `0 ms` when `once()` is absent).
     *
     * Whichever fires FIRST releases `frameProtectedIds`, drains `pendingGpuEvictions`,
     * and cancels the other cleanly via {@link cancelFrameReleaseHooks}. The 1 s ceiling
     * guarantees bounded GPU sprite memory even during continuous `setPaintProperty`
     * animations (such as animated flow arrows) that prevent MapLibre from ever reaching
     * `'idle'`.
     *
     * @param map Active MapLibre map instance.
     */
    private scheduleFrameProtectionRelease(map: SpriteMapLike): void {
        let hasIdleHook = false;
        const targetMaps = new Set<SpriteMapLike>(this.mountedMaps);
        targetMaps.add(map);

        for (const targetMap of targetMaps) {
            if (typeof targetMap.once !== 'function') {
                continue;
            }
            hasIdleHook = true;
            if (this.pendingIdleListeners.has(targetMap)) {
                continue;
            }
            const onIdle = () => {
                this.pendingIdleListeners.delete(targetMap);
                if (this.pendingIdleListeners.size === 0) {
                    this.releaseFrameProtection();
                }
            };
            this.pendingIdleListeners.set(targetMap, onIdle);
            targetMap.once('idle', onIdle);
        }

        if (this.frameReleaseTimer !== null) {
            return;
        }
        const win = this.doc?.defaultView ?? window;
        this.frameReleaseTimerWin = win;
        this.frameReleaseTimer = win.setTimeout(
            () => {
                this.frameReleaseTimer = null;
                this.frameReleaseTimerWin = null;
                this.releaseFrameProtection();
            },
            hasIdleHook ? FRAME_PROTECTION_MAX_MS : 0,
        );
    }

    /**
     * Release the active frame-burst protection window: detach pending `'idle'`
     * hooks and fallback timers, drain eligible `pendingGpuEvictions`, and clear
     * `frameProtectedIds`.
     */
    private releaseFrameProtection(): void {
        this.cancelFrameReleaseHooks();
        this.flushPendingGpuEvictionsOnly();
        this.frameProtectedIds.clear();
    }

    /**
     * Cancel the frame-release fallback timer and detach all pending `'idle'`
     * listeners without disturbing `gpuEvictionFlushTimer`.
     */
    private cancelFrameReleaseHooks(): void {
        if (this.frameReleaseTimer !== null) {
            (this.frameReleaseTimerWin ?? window).clearTimeout(
                this.frameReleaseTimer,
            );
            this.frameReleaseTimer = null;
            this.frameReleaseTimerWin = null;
        }
        for (const [map, idleListener] of Array.from(
            this.pendingIdleListeners.entries(),
        )) {
            if (typeof map.off === 'function') {
                map.off('idle', idleListener);
            }
            this.pendingIdleListeners.delete(map);
        }
    }

    /**
     * Queue an evicted sprite ID for asynchronous GPU removal (`map.removeImage`)
     * after MapLibre's synchronous `_getImagesForIds()` pass completes.
     *
     * Never queues sprites that are currently pinned or protected by the active
     * frame burst.
     *
     * @param id Evicted sprite identifier.
     */
    private queueGpuEviction(id: string): void {
        if (this.isPinned(id) || this.frameProtectedIds.has(id)) {
            return;
        }
        this.liveGpuSpriteIds.delete(id);
        this.liveClusterIds.delete(id);
        if (this.mountedMaps.size === 0) {
            return;
        }
        this.pendingGpuEvictions.add(id);
        this.scheduleGpuEvictionFlush();
    }

    /**
     * Schedule a single asynchronous macrotask flush for `pendingGpuEvictions`.
     */
    private scheduleGpuEvictionFlush(): void {
        if (this.gpuEvictionFlushTimer !== null) {
            return;
        }
        const win = this.doc?.defaultView ?? window;
        this.gpuEvictionFlushTimerWin = win;
        this.gpuEvictionFlushTimer = win.setTimeout(() => {
            this.gpuEvictionFlushTimer = null;
            this.gpuEvictionFlushTimerWin = null;
            this.flushPendingGpuEvictionsOnly();
        }, 0);
    }

    /**
     * Drain `pendingGpuEvictions` without clearing `frameProtectedIds`, skipping
     * any sprite that is pinned, frame-protected, or resident in the CPU cache.
     *
     * @returns Number of stale GPU sprites removed from mounted maps.
     */
    private flushPendingGpuEvictionsOnly(): number {
        if (
            this.styleImageMissingDepth > 0 ||
            this.pendingGpuEvictions.size === 0
        ) {
            return 0;
        }
        let removed = 0;
        for (const id of Array.from(this.pendingGpuEvictions)) {
            this.pendingGpuEvictions.delete(id);
            if (
                this.isPinned(id) ||
                this.frameProtectedIds.has(id) ||
                this.cache.has(id)
            ) {
                continue;
            }
            this.removeImageFromMountedMaps(id);
            removed++;
        }
        return removed;
    }

    /**
     * Cancel any scheduled flush/release timers and detach pending `'idle'` hooks.
     */
    private cancelScheduledFlushes(): void {
        if (this.gpuEvictionFlushTimer !== null) {
            (this.gpuEvictionFlushTimerWin ?? window).clearTimeout(
                this.gpuEvictionFlushTimer,
            );
            this.gpuEvictionFlushTimer = null;
            this.gpuEvictionFlushTimerWin = null;
        }
        this.cancelFrameReleaseHooks();
    }

    /**
     * Check whether a sprite ID is currently pinned (built-in SDF sprite or
     * actively referenced by a mounted overlay owner).
     *
     * @param id Sprite identifier.
     * @returns `true` if pinned; `false` otherwise.
     */
    private isPinned(id: string): boolean {
        return (
            SDF_ID_SET.has(id) || (this.activeSpriteRefCounts.get(id) ?? 0) > 0
        );
    }

    /**
     * Remove an evicted sprite from every mounted MapLibre map's GPU `ImageManager`.
     *
     * @param id Evicted sprite identifier.
     */
    private removeImageFromMountedMaps(id: string): void {
        for (const map of this.mountedMaps) {
            if (typeof map.removeImage !== 'function') continue;
            try {
                if (map.hasImage(id)) {
                    map.removeImage(id);
                }
            } catch {
                // Ignore errors from torn-down or context-lost MapLibre instances.
            }
        }
    }

    /**
     * Enforce the hard ceiling (`maxClusterSprites`, default `256`) on concurrent
     * dynamic `mv-cluster:*` sprites by queuing unpinned, non-frame-protected victims
     * into `pendingGpuEvictions` for asynchronous removal.
     *
     * If all resident cluster sprites are protected by the active frame burst
     * (`frameProtectedIds`), eviction waits gracefully until the next zoom/pan
     * after `'idle'` clears `frameProtectedIds`, preventing synchronous
     * `styleimagemissing` livelocks.
     */
    private enforceClusterSpriteCap(): void {
        if (this.liveClusterIds.size <= this.maxClusterSprites) {
            return;
        }
        // Queue oldest unpinned, non-frame-protected cluster sprites in cache LRU order first
        for (const key of Array.from(this.cache.keys())) {
            if (this.liveClusterIds.size <= this.maxClusterSprites) break;
            if (
                !key.startsWith('mv-cluster:') ||
                this.isPinned(key) ||
                this.frameProtectedIds.has(key)
            ) {
                continue;
            }
            this.cache.delete(key);
            this.queueGpuEviction(key);
        }
        // Fallback: queue any tracked GPU cluster IDs outside cache order
        for (const key of Array.from(this.liveClusterIds)) {
            if (this.liveClusterIds.size <= this.maxClusterSprites) break;
            if (this.isPinned(key) || this.frameProtectedIds.has(key)) continue;
            this.cache.delete(key);
            this.queueGpuEviction(key);
        }
    }

    /**
     * Reclaim any prior-frame GPU sprites that overflowed the CPU LRU cache during
     * an extreme single-frame burst once `frameProtectedIds` has been released.
     */
    private pruneOverflowGpuSprites(): void {
        const nonSdfBudget = Math.max(0, this.maxSprites - SDF_ID_SET.size);
        if (this.liveGpuSpriteIds.size <= nonSdfBudget) {
            return;
        }
        for (const candidate of Array.from(this.liveGpuSpriteIds)) {
            if (this.liveGpuSpriteIds.size <= nonSdfBudget) break;
            if (
                this.cache.has(candidate) ||
                this.isPinned(candidate) ||
                this.frameProtectedIds.has(candidate)
            ) {
                continue;
            }
            this.queueGpuEviction(candidate);
        }
    }

    /**
     * Insert a sprite into the bounded CPU LRU cache (`<= maxSprites`), queuing
     * the oldest unpinned, non-frame-protected victim for asynchronous GPU removal
     * (`pendingGpuEvictions` -> {@link flushGpuEvictions}) whenever capacity is reached.
     *
     * Never invokes `map.removeImage()` synchronously, ensuring MapLibre's
     * `_getImagesForIds()` pass cannot re-enter `styleimagemissing` for an active
     * viewport sprite. When every cached entry is pinned or frame-protected during
     * an extreme burst, CPU cache capacity is still bounded while GPU eviction is
     * deferred until the burst settles.
     *
     * @param id Sprite identifier.
     * @param image Rasterized RGBA bitmap payload.
     * @param dataUrl Optional PNG data URL for UI previews.
     */
    private put(
        id: string,
        image: SpriteImageData,
        dataUrl: string | null,
    ): void {
        this.pendingGpuEvictions.delete(id);
        if (this.cache.has(id)) {
            this.cache.delete(id);
        } else {
            while (this.cache.size >= this.maxSprites) {
                let victimKey: string | undefined;
                let evictFromGpu = true;
                for (const candidate of this.cache.keys()) {
                    if (
                        !this.isPinned(candidate) &&
                        !this.frameProtectedIds.has(candidate)
                    ) {
                        victimKey = candidate;
                        break;
                    }
                }
                // Extreme burst fallback: prefer unpinned frame-protected entries over pinned static sprites
                if (victimKey === undefined) {
                    evictFromGpu = false;
                    for (const candidate of this.cache.keys()) {
                        if (!this.isPinned(candidate)) {
                            victimKey = candidate;
                            break;
                        }
                    }
                }
                if (victimKey === undefined) {
                    evictFromGpu = false;
                    for (const candidate of this.cache.keys()) {
                        if (!SDF_ID_SET.has(candidate)) {
                            victimKey = candidate;
                            break;
                        }
                    }
                }
                if (victimKey === undefined) {
                    evictFromGpu = false;
                    for (const candidate of this.cache.keys()) {
                        victimKey = candidate;
                        break;
                    }
                }
                if (victimKey === undefined) break;
                this.cache.delete(victimKey);
                if (evictFromGpu) {
                    this.queueGpuEviction(victimKey);
                }
            }
        }
        this.cache.set(id, { image, dataUrl });
        this.pruneOverflowGpuSprites();
        if (id.startsWith('mv-cluster:')) {
            this.liveClusterIds.delete(id);
            this.liveClusterIds.add(id);
            this.enforceClusterSpriteCap();
        }
    }

    /**
     * Record a pin spec in a bounded lookup table so evicted `mv-pin:<hash>` IDs
     * can still be lazily re-synthesized during `styleimagemissing`.
     * @param id Deterministic pin sprite ID.
     * @param spec Pin specification.
     */
    private rememberPinSpec(id: string, spec: PinSpriteSpec): void {
        const limit = this.maxSprites * 4;
        if (this.pinSpecs.has(id)) {
            this.pinSpecs.delete(id);
        } else if (this.pinSpecs.size >= limit) {
            for (const oldest of this.pinSpecs.keys()) {
                this.pinSpecs.delete(oldest);
                break;
            }
        }
        this.pinSpecs.set(id, spec);
    }

    /**
     * Record a label spec in a bounded lookup table so evicted `mv-label:<theme>:<hash>` IDs
     * can still be lazily re-synthesized during `styleimagemissing`.
     * @param id Deterministic label sprite ID.
     * @param spec Label pill specification.
     */
    private rememberLabelSpec(id: string, spec: LabelPillSpec): void {
        const limit = this.maxSprites * 4;
        if (this.labelSpecs.has(id)) {
            this.labelSpecs.delete(id);
        } else if (this.labelSpecs.size >= limit) {
            for (const oldest of this.labelSpecs.keys()) {
                this.labelSpecs.delete(oldest);
                break;
            }
        }
        this.labelSpecs.set(id, spec);
    }

    /**
     * Upload a {@link SpriteImageData} to `map` if not already registered, and
     * record non-SDF GPU residency for deferred cap enforcement.
     * @param map Active MapLibre map instance.
     * @param id Sprite identifier.
     * @param image Sprite bitmap payload.
     */
    private addImageToMap(
        map: SpriteMapLike,
        id: string,
        image: SpriteImageData,
    ): void {
        this.pendingGpuEvictions.delete(id);
        if (!map.hasImage(id)) {
            map.addImage(
                id,
                { width: image.width, height: image.height, data: image.data },
                { pixelRatio: image.pixelRatio, sdf: Boolean(image.sdf) },
            );
        }
        if (!SDF_ID_SET.has(id)) {
            this.liveGpuSpriteIds.delete(id);
            this.liveGpuSpriteIds.add(id);
        }
        if (id.startsWith('mv-cluster:')) {
            this.liveClusterIds.delete(id);
            this.liveClusterIds.add(id);
            this.enforceClusterSpriteCap();
        }
    }

    /**
     * Create an offscreen HiDPI `<canvas>` and 2D context scaled by `this.pixelRatio`.
     * Gracefully handles headless/JSDOM environments where `getContext('2d')` is unavailable.
     * @param logicalWidth Logical CSS pixel width.
     * @param logicalHeight Logical CSS pixel height.
     * @returns Backing dimensions, canvas element (if created), and scaled 2D context (or `null`).
     */
    private createCanvas(
        logicalWidth: number,
        logicalHeight: number,
    ): {
        canvas: HTMLCanvasElement | null;
        ctx: CanvasRenderingContext2D | null;
        width: number;
        height: number;
    } {
        const width = Math.max(1, Math.round(logicalWidth * this.pixelRatio));
        const height = Math.max(1, Math.round(logicalHeight * this.pixelRatio));
        const targetDoc = resolveActiveDocument(this.doc);
        if (!targetDoc) {
            return { canvas: null, ctx: null, width, height };
        }
        const obsidianDoc = targetDoc as Document & {
            win?: { createEl?: (tag: 'canvas') => HTMLCanvasElement };
        };
        const canvas =
            typeof obsidianDoc.win?.createEl === 'function'
                ? obsidianDoc.win.createEl('canvas')
                : obsidianDoc.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        let ctx: CanvasRenderingContext2D | null;
        try {
            ctx = canvas.getContext('2d', { willReadFrequently: true });
        } catch {
            ctx = null;
        }
        if (ctx && this.pixelRatio !== 1 && typeof ctx.scale === 'function') {
            ctx.scale(this.pixelRatio, this.pixelRatio);
        }
        return { canvas, ctx, width, height };
    }

    /**
     * Extract RGBA byte array from a Canvas2D context, falling back to a validly sized
     * zeroed buffer when `getImageData` is unavailable in minimal test mocks.
     * @param ctx Active Canvas2D context (or `null`).
     * @param width Backing pixel width.
     * @param height Backing pixel height.
     * @returns Flat `Uint8ClampedArray` of length `width * height * 4`.
     */
    private extractRgba(
        ctx: CanvasRenderingContext2D | null,
        width: number,
        height: number,
    ): Uint8ClampedArray {
        const expectedLen = width * height * 4;
        if (ctx && typeof ctx.getImageData === 'function') {
            try {
                const imgData = ctx.getImageData(0, 0, width, height);
                if (
                    imgData &&
                    imgData.data instanceof Uint8ClampedArray &&
                    imgData.data.length === expectedLen
                ) {
                    return imgData.data;
                }
            } catch {
                // Fall back to zeroed RGBA buffer below
            }
        }
        return new Uint8ClampedArray(expectedLen);
    }

    /**
     * Safely export an offscreen `<canvas>` to a PNG data URL when supported.
     * @param canvas Offscreen canvas element (or `null`).
     * @returns PNG data URL string, or `null` if unsupported.
     */
    private exportDataUrl(canvas: HTMLCanvasElement | null): string | null {
        if (!canvas || typeof canvas.toDataURL !== 'function') return null;
        try {
            const url = canvas.toDataURL('image/png');
            return typeof url === 'string' && url.startsWith('data:image/')
                ? url
                : null;
        } catch {
            return null;
        }
    }

    /**
     * Rasterize one of the 6 GPU-tintable SDF silhouettes (`sdf: true`).
     * @param id SDF sprite identifier.
     * @returns SDF {@link SpriteImageData} and optional preview data URL.
     */
    private rasterizeSdfSprite(id: SdfSpriteId): {
        image: SpriteImageData;
        dataUrl: string | null;
    } {
        const pad = SDF_RADIUS_LOGICAL;
        let logicalW = 36 + pad * 2;
        let logicalH = 44 + pad * 2;
        if (id === SDF_SPRITE_IDS.PIN_DOT || id === SDF_SPRITE_IDS.CHEVRON) {
            logicalW = 24 + pad * 2;
            logicalH = 24 + pad * 2;
        }

        const { canvas, ctx, width, height } = this.createCanvas(
            logicalW,
            logicalH,
        );
        if (ctx) {
            ctx.fillStyle = '#ffffff';
            ctx.strokeStyle = '#ffffff';
            const cx = logicalW / 2;
            if (id === SDF_SPRITE_IDS.CHEVRON) {
                // Crisp right-pointing chevron (`>`) aligned along MapLibre's line tangent
                const cy = logicalH / 2;
                ctx.lineWidth = 3.2;
                ctx.lineCap = 'round';
                ctx.lineJoin = 'round';
                ctx.beginPath();
                ctx.moveTo(cx - 4.5, cy - 6.5);
                ctx.lineTo(cx + 4.5, cy);
                ctx.lineTo(cx - 4.5, cy + 6.5);
                ctx.stroke();
            } else if (id === SDF_SPRITE_IDS.PIN_DOT) {
                const cy = logicalH / 2;
                ctx.beginPath();
                ctx.arc(cx, cy, 9, 0, Math.PI * 2);
                ctx.fill();
            } else {
                const shapeMap: Record<string, PinShape> = {
                    [SDF_SPRITE_IDS.PIN_CIRCLE]: 'circle',
                    [SDF_SPRITE_IDS.PIN_SQUARE]: 'square',
                    [SDF_SPRITE_IDS.PIN_STAR]: 'star',
                    [SDF_SPRITE_IDS.PIN_PENTA]: 'penta',
                };
                const pinShape = shapeMap[id] ?? 'circle';
                tracePinSilhouettePath(
                    ctx,
                    pinShape,
                    cx,
                    pad + 15,
                    14,
                    pad + 42,
                );
                ctx.fill();
            }
        }

        const rawRgba = this.extractRgba(ctx, width, height);
        const sdfRgba = convertAlphaMaskToSdfRgba(
            rawRgba,
            width,
            height,
            SDF_RADIUS_LOGICAL * this.pixelRatio,
        );

        return {
            image: {
                width,
                height,
                data: sdfRgba,
                pixelRatio: this.pixelRatio,
                sdf: true,
            },
            dataUrl: ctx ? this.exportDataUrl(canvas) : null,
        };
    }

    /**
     * Rasterize a composite marker pin sprite with drop shadow, contrasting border,
     * centered Lucide/text/emoji glyph, and up to 4 corner badges.
     * @param spec Pin specification.
     * @returns Composite RGBA {@link SpriteImageData} and PNG preview data URL.
     */
    private rasterizePinSprite(spec: PinSpriteSpec): {
        image: SpriteImageData;
        dataUrl: string | null;
    } {
        const shape = normalizePinShape(spec.shape);
        const markerColor = resolvePinSpecColor(spec, shape);
        const explicitIconColor = resolveMarkerColor(spec.iconColor, '');
        const iconColor =
            explicitIconColor ||
            (shape === 'emoji-pin' || shape === 'emoji'
                ? '#1e293b'
                : isVeryLightColor(markerColor)
                  ? '#1e293b'
                  : DEFAULT_GLYPH_COLOR);
        const activeBadges = (spec.badges ?? []).filter((b) =>
            Boolean(b && b.badge && b.badge.trim()),
        );
        const hasBadges = activeBadges.length > 0;
        const glyphRaw = (spec.icon || '').trim() || (spec.number || '').trim();
        const glyph = resolveIconGlyph(
            glyphRaw,
            spec.prefix,
            this.iconResolver,
        );

        let logicalW = 44;
        let logicalH = 52;
        if (shape === 'simple-circle') {
            logicalW = 38;
            logicalH = 38;
        } else if (shape === 'emoji-pin') {
            logicalW = hasBadges ? 44 : 36;
            logicalH = hasBadges ? 52 : 46;
        } else if (shape === 'emoji') {
            logicalW = hasBadges ? 42 : 36;
            logicalH = hasBadges ? 42 : 36;
        }

        const { canvas, ctx, width, height } = this.createCanvas(
            logicalW,
            logicalH,
        );
        const isSimpleCircle = shape === 'simple-circle';
        const cx = logicalW / 2;
        const headCy =
            shape === 'emoji'
                ? logicalH / 2
                : shape === 'emoji-pin'
                  ? hasBadges
                      ? 19
                      : 16.5
                  : isSimpleCircle
                    ? logicalH / 2
                    : 19;
        const headR =
            shape === 'emoji'
                ? hasBadges
                    ? 14.5
                    : 15
                : shape === 'emoji-pin'
                  ? hasBadges
                      ? 14.5
                      : 15
                  : isSimpleCircle
                    ? 14
                    : 14.5;
        const tipY = shape === 'emoji-pin' && !hasBadges ? 42.5 : logicalH - 4;

        if (ctx) {
            if (shape === 'emoji') {
                // Google-Maps-style floating emoji badge with soft shadow + crisp white halo + optional accent ring
                ctx.save();
                ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
                ctx.beginPath();
                ctx.arc(cx, headCy + 1.2, headR, 0, Math.PI * 2);
                ctx.fill();

                ctx.beginPath();
                ctx.arc(cx, headCy, headR, 0, Math.PI * 2);
                ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
                ctx.fill();

                if (markerColor && markerColor !== 'transparent') {
                    ctx.lineWidth = 1.9;
                    ctx.strokeStyle = isVeryLightColor(markerColor)
                        ? '#334155'
                        : markerColor;
                } else {
                    ctx.lineWidth = 1;
                    ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
                }
                ctx.stroke();
                ctx.restore();

                const floatingGlyphColor =
                    explicitIconColor && !isVeryLightColor(explicitIconColor)
                        ? explicitIconColor
                        : '#1e293b';

                if (glyph.kind === 'emoji') {
                    const gCount = countGraphemes(glyph.emoji);
                    const baseFontSize = gCount >= 2 ? 16 : 22;
                    const fontSize = fitEmojiFontSize(
                        ctx,
                        glyph.emoji,
                        baseFontSize,
                        headR * 1.7,
                        8,
                    );
                    ctx.save();
                    ctx.fillStyle = floatingGlyphColor;
                    ctx.font = `${fontSize}px ${EMOJI_FONT_STACK}`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.emoji, cx, headCy + 0.8);
                    ctx.restore();
                } else if (glyph.kind === 'lucide') {
                    const svgEl = this.iconResolver(glyph.name);
                    const glyphSize = 16;
                    const drew = svgEl
                        ? drawSvgElementToCanvas2d(
                              ctx,
                              svgEl,
                              cx - glyphSize / 2,
                              headCy - glyphSize / 2,
                              glyphSize,
                              glyphSize,
                              floatingGlyphColor,
                              floatingGlyphColor,
                              1.15,
                          )
                        : false;
                    if (!drew) {
                        drawFallbackVectorGlyph(
                            ctx,
                            glyph.name,
                            cx,
                            headCy,
                            glyphSize,
                            floatingGlyphColor,
                        );
                    }
                } else if (glyph.kind === 'text') {
                    const gCount = countGraphemes(glyph.text);
                    const fontSize =
                        gCount >= 3 ? 10 : gCount === 2 ? 12.5 : 15;
                    ctx.save();
                    ctx.fillStyle = floatingGlyphColor;
                    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.text, cx, headCy + 0.5);
                    ctx.restore();
                }
            } else if (shape === 'emoji-pin') {
                // Google Maps Saved-List teardrop with crisp outer border + bright #ffffff inner well
                const borderColor = isVeryLightColor(markerColor)
                    ? '#334155'
                    : '#ffffff';

                ctx.save();
                ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
                ctx.beginPath();
                if (typeof ctx.ellipse === 'function') {
                    ctx.ellipse(cx, tipY + 0.5, 7.2, 2.5, 0, 0, Math.PI * 2);
                } else {
                    ctx.arc(cx, tipY, 4, 0, Math.PI * 2);
                }
                ctx.fill();
                ctx.restore();

                ctx.save();
                tracePinSilhouettePath(ctx, 'circle', cx, headCy, headR, tipY);
                ctx.fillStyle = markerColor;
                ctx.fill();
                ctx.lineWidth = 1.6;
                ctx.strokeStyle = borderColor;
                ctx.lineJoin = 'round';
                ctx.stroke();

                // Bright white inner circular disc well so full-color emojis pop cleanly
                const wellR = 12.5;
                ctx.beginPath();
                ctx.arc(cx, headCy, wellR, 0, Math.PI * 2);
                ctx.fillStyle = '#ffffff';
                ctx.fill();
                ctx.lineWidth = 0.75;
                ctx.strokeStyle = isVeryLightColor(markerColor)
                    ? 'rgba(15, 23, 42, 0.18)'
                    : 'rgba(15, 23, 42, 0.08)';
                ctx.stroke();
                ctx.restore();

                const wellGlyphColor =
                    explicitIconColor && !isVeryLightColor(explicitIconColor)
                        ? explicitIconColor
                        : '#1e293b';

                if (glyph.kind === 'emoji') {
                    const gCount = countGraphemes(glyph.emoji);
                    const baseFontSize = gCount >= 2 ? 14 : 18;
                    const fontSize = fitEmojiFontSize(
                        ctx,
                        glyph.emoji,
                        baseFontSize,
                        wellR * 1.8,
                        7.5,
                    );
                    ctx.save();
                    ctx.fillStyle = wellGlyphColor;
                    ctx.font = `${fontSize}px ${EMOJI_FONT_STACK}`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.emoji, cx, headCy + 0.8);
                    ctx.restore();
                } else if (glyph.kind === 'lucide') {
                    const svgEl = this.iconResolver(glyph.name);
                    const glyphSize = 15;
                    const drew = svgEl
                        ? drawSvgElementToCanvas2d(
                              ctx,
                              svgEl,
                              cx - glyphSize / 2,
                              headCy - glyphSize / 2,
                              glyphSize,
                              glyphSize,
                              wellGlyphColor,
                              wellGlyphColor,
                              1.15,
                          )
                        : false;
                    if (!drew) {
                        drawFallbackVectorGlyph(
                            ctx,
                            glyph.name,
                            cx,
                            headCy,
                            glyphSize,
                            wellGlyphColor,
                        );
                    }
                } else if (glyph.kind === 'text') {
                    const gCount = countGraphemes(glyph.text);
                    const fontSize =
                        gCount >= 3 ? 9.5 : gCount === 2 ? 11.5 : 13.5;
                    ctx.save();
                    ctx.fillStyle = wellGlyphColor;
                    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.text, cx, headCy + 0.5);
                    ctx.restore();
                } else {
                    ctx.save();
                    ctx.beginPath();
                    ctx.arc(cx, headCy, 4.5, 0, Math.PI * 2);
                    ctx.fillStyle = isVeryLightColor(markerColor)
                        ? '#334155'
                        : markerColor;
                    ctx.fill();
                    ctx.restore();
                }
            } else {
                const borderColor = isVeryLightColor(markerColor)
                    ? '#334155'
                    : '#ffffff';

                // 1. Subtle ground/drop shadow
                ctx.save();
                ctx.fillStyle = 'rgba(15, 23, 42, 0.28)';
                ctx.beginPath();
                if (typeof ctx.ellipse === 'function') {
                    ctx.ellipse(
                        cx,
                        isSimpleCircle ? headCy + headR - 1 : tipY + 0.5,
                        isSimpleCircle ? headR * 0.72 : 7.5,
                        isSimpleCircle ? 3.2 : 2.6,
                        0,
                        0,
                        Math.PI * 2,
                    );
                } else {
                    ctx.arc(
                        cx,
                        isSimpleCircle ? headCy + headR - 1 : tipY,
                        4,
                        0,
                        Math.PI * 2,
                    );
                }
                ctx.fill();
                ctx.restore();

                // 2. Pin silhouette fill + crisp contrasting border
                ctx.save();
                tracePinSilhouettePath(ctx, shape, cx, headCy, headR, tipY);
                ctx.fillStyle = markerColor;
                ctx.fill();
                ctx.lineWidth = 1.8;
                ctx.strokeStyle = borderColor;
                ctx.lineJoin = 'round';
                ctx.stroke();
                ctx.restore();

                // 3. Centered glyph (Lucide SVG via svgToCanvas2d, fallback vector, emoji, or text)
                const glyphSize = isSimpleCircle ? 15 : 15.5;
                const glyphCenterY = shape === 'penta' ? headCy + 0.5 : headCy;

                if (glyph.kind === 'lucide') {
                    const svgEl = this.iconResolver(glyph.name);
                    const drew = svgEl
                        ? drawSvgElementToCanvas2d(
                              ctx,
                              svgEl,
                              cx - glyphSize / 2,
                              glyphCenterY - glyphSize / 2,
                              glyphSize,
                              glyphSize,
                              iconColor,
                              iconColor,
                              1.15,
                          )
                        : false;
                    if (!drew) {
                        drawFallbackVectorGlyph(
                            ctx,
                            glyph.name,
                            cx,
                            glyphCenterY,
                            glyphSize,
                            iconColor,
                        );
                    }
                } else if (glyph.kind === 'emoji') {
                    ctx.save();
                    const gCount = countGraphemes(glyph.emoji);
                    const baseFontSize = gCount >= 2 ? 11 : 14.5;
                    const fontSize = fitEmojiFontSize(
                        ctx,
                        glyph.emoji,
                        baseFontSize,
                        headR * 1.32,
                        7,
                    );
                    ctx.fillStyle = iconColor;
                    ctx.font = `${fontSize}px ${EMOJI_FONT_STACK}`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.emoji, cx, glyphCenterY + 0.6);
                    ctx.restore();
                } else if (glyph.kind === 'text') {
                    ctx.save();
                    ctx.fillStyle = iconColor;
                    const charLen = countGraphemes(glyph.text);
                    const fontSize =
                        charLen >= 3 ? 9.5 : charLen === 2 ? 11.5 : 13.5;
                    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.text, cx, glyphCenterY + 0.5);
                    ctx.restore();
                }
            }

            // 4. Up to 4 corner badges (TL, TR, BL, BR — matching markerIcons.ts modulo-4 order)
            if (hasBadges) {
                const cornerOffsets: readonly [number, number][] = [
                    [cx - headR + 1, headCy - headR + 1], // TL
                    [cx + headR - 1, headCy - headR + 1], // TR
                    [cx - headR + 1, headCy + headR - 1], // BL
                    [cx + headR - 1, headCy + headR - 1], // BR
                ];
                // Cycle modulo 4 so > 4 badges overwrite earlier slots matching Leaflet behavior
                const slotted = new Map<number, IconBadgeOptions>();
                for (let i = 0; i < activeBadges.length; i++) {
                    slotted.set(i % 4, activeBadges[i]);
                }
                for (const [slot, badge] of slotted.entries()) {
                    const [bx, by] = cornerOffsets[slot];
                    this.drawCornerBadge(ctx, badge, bx, by);
                }
            }
        }

        const data = this.extractRgba(ctx, width, height);
        return {
            image: {
                width,
                height,
                data,
                pixelRatio: this.pixelRatio,
                sdf: false,
            },
            dataUrl: ctx ? this.exportDataUrl(canvas) : null,
        };
    }

    /**
     * Draw a single circular corner badge (background, border, and Lucide icon or text).
     * @param ctx Active Canvas2D context.
     * @param badge Badge options from display rules.
     * @param bx Badge center X in logical pixels.
     * @param by Badge center Y in logical pixels.
     */
    private drawCornerBadge(
        ctx: CanvasRenderingContext2D,
        badge: IconBadgeOptions,
        bx: number,
        by: number,
    ): void {
        const badgeText = badge.badge?.trim() ?? '';
        if (!badgeText) return;
        const backColor = resolveMarkerColor(badge.backColor, '#dc2626');
        const textColor = resolveMarkerColor(badge.textColor, '#ffffff');
        const borderColor = extractBorderColor(badge.border) || '#ffffff';
        const r = 7;

        ctx.save();
        ctx.beginPath();
        ctx.arc(bx, by, r, 0, Math.PI * 2);
        ctx.fillStyle = backColor;
        ctx.fill();
        ctx.lineWidth = 1.4;
        ctx.strokeStyle = borderColor;
        ctx.stroke();

        const isExplicitIcon =
            badgeText.toLowerCase().startsWith('fa-') ||
            badgeText.toLowerCase().startsWith('lucide:');
        const badgeEmoji = isExplicitIcon
            ? undefined
            : normalizeEmojiGlyph(badgeText);
        const glyph = isExplicitIcon
            ? resolveIconGlyph(badgeText, undefined, this.iconResolver)
            : badgeEmoji
              ? ({ kind: 'emoji', emoji: badgeEmoji } as const)
              : {
                    kind: 'text' as const,
                    text: segmentGraphemes(badgeText).slice(0, 2).join(''),
                };

        if (glyph.kind === 'lucide') {
            const svgEl = this.iconResolver(glyph.name);
            const iconSize = 8.5;
            const drew = svgEl
                ? drawSvgElementToCanvas2d(
                      ctx,
                      svgEl,
                      bx - iconSize / 2,
                      by - iconSize / 2,
                      iconSize,
                      iconSize,
                      textColor,
                      textColor,
                      1.1,
                  )
                : false;
            if (!drew) {
                drawFallbackVectorGlyph(
                    ctx,
                    glyph.name,
                    bx,
                    by,
                    iconSize,
                    textColor,
                );
            }
        } else if (glyph.kind === 'emoji') {
            ctx.fillStyle = textColor;
            const gCount = countGraphemes(glyph.emoji);
            const baseFontSize = gCount >= 2 ? 7 : 8.5;
            const fontSize = fitEmojiFontSize(
                ctx,
                glyph.emoji,
                baseFontSize,
                r * 1.65,
                6,
            );
            ctx.font = `${fontSize}px ${EMOJI_FONT_STACK}`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(glyph.emoji, bx, by + 0.4);
        } else if (glyph.kind === 'text') {
            ctx.fillStyle = textColor;
            const chars = countGraphemes(glyph.text);
            const fontSize = chars >= 2 ? 7.5 : 8.5;
            ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(glyph.text, bx, by + 0.4);
        }
        ctx.restore();
    }

    /**
     * Rasterize a GeoJSON point geometric shape sprite (with optional centered symbol/letter).
     * @param spec Geometric point shape specification.
     * @returns Rasterized RGBA {@link SpriteImageData}.
     */
    private rasterizeGeoJsonShape(spec: GeoJsonShapeSpec): SpriteImageData {
        const shape = normalizeGeoJsonShapeKind(spec.shape);
        const defaultFill = resolveDefaultGeoJsonShapeFill(shape);
        const resolvedFill = resolveMarkerColor(spec.fill, defaultFill);
        const fill =
            shape === 'emoji-pin' && resolvedFill === 'transparent'
                ? DEFAULT_EMOJI_PIN_COLOR
                : resolvedFill;
        const stroke = resolveMarkerColor(spec.stroke, '#ffffff');
        const defaultSize = resolveDefaultGeoJsonShapeSize(shape);
        const size = Math.round(clampNumber(spec.size, 8, 64, defaultSize));
        const logicalW = size;
        const logicalH =
            shape === 'emoji-pin'
                ? Math.round(size * (46 / 36))
                : shape === 'pin'
                  ? Math.round(size * 1.25)
                  : size;
        const { ctx, width, height } = this.createCanvas(logicalW, logicalH);

        if (ctx) {
            const cx = logicalW / 2;
            const cy =
                shape === 'emoji-pin'
                    ? logicalW * 0.458
                    : shape === 'pin'
                      ? logicalW * 0.44
                      : logicalH / 2;
            const r = size * 0.38;
            const strokeW = Math.max(1.2, size * 0.08);

            ctx.save();
            ctx.fillStyle = fill;
            ctx.strokeStyle = stroke;
            ctx.lineWidth = strokeW;
            ctx.lineJoin = 'round';
            ctx.lineCap = 'round';

            switch (shape) {
                case 'circle':
                    ctx.beginPath();
                    ctx.arc(cx, cy, r, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'dot':
                    ctx.beginPath();
                    ctx.arc(cx, cy, r * 0.72, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'square':
                    traceRoundedRectPath(
                        ctx,
                        cx - r,
                        cy - r,
                        r * 2,
                        r * 2,
                        Math.max(2, size * 0.1),
                    );
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'diamond':
                    traceRegularPolygonPath(
                        ctx,
                        cx,
                        cy,
                        r * 1.12,
                        4,
                        -Math.PI / 2,
                    );
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'triangle':
                    traceRegularPolygonPath(
                        ctx,
                        cx,
                        cy + r * 0.14,
                        r * 1.08,
                        3,
                        -Math.PI / 2,
                    );
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'star':
                    traceStarPath(ctx, cx, cy, r * 1.12, r * 0.5, 5);
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'hexagon':
                    traceRegularPolygonPath(
                        ctx,
                        cx,
                        cy,
                        r * 1.06,
                        6,
                        -Math.PI / 2,
                    );
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'cross': {
                    const arm = r * 0.36;
                    const len = r * 1.02;
                    ctx.beginPath();
                    ctx.moveTo(cx - arm, cy - len);
                    ctx.lineTo(cx + arm, cy - len);
                    ctx.lineTo(cx + arm, cy - arm);
                    ctx.lineTo(cx + len, cy - arm);
                    ctx.lineTo(cx + len, cy + arm);
                    ctx.lineTo(cx + arm, cy + arm);
                    ctx.lineTo(cx + arm, cy + len);
                    ctx.lineTo(cx - arm, cy + len);
                    ctx.lineTo(cx - arm, cy + arm);
                    ctx.lineTo(cx - len, cy + arm);
                    ctx.lineTo(cx - len, cy - arm);
                    ctx.lineTo(cx - arm, cy - arm);
                    ctx.closePath();
                    ctx.fill();
                    ctx.stroke();
                    break;
                }
                case 'pin':
                    tracePinSilhouettePath(
                        ctx,
                        'circle',
                        cx,
                        cy,
                        r * 0.96,
                        logicalH - 2,
                    );
                    ctx.fill();
                    ctx.stroke();
                    break;
                case 'emoji-pin': {
                    const bodyFill =
                        fill === 'transparent' ? DEFAULT_EMOJI_PIN_COLOR : fill;
                    const pinR = size * 0.415;
                    const tipY = logicalH - Math.max(2.5, size * 0.08);
                    ctx.fillStyle = 'rgba(15, 23, 42, 0.26)';
                    ctx.beginPath();
                    ctx.arc(cx, tipY, Math.max(2, size * 0.09), 0, Math.PI * 2);
                    ctx.fill();

                    tracePinSilhouettePath(ctx, 'circle', cx, cy, pinR, tipY);
                    ctx.fillStyle = bodyFill;
                    ctx.fill();
                    ctx.lineWidth = Math.max(1.2, size * 0.045);
                    ctx.strokeStyle = isVeryLightColor(bodyFill)
                        ? '#334155'
                        : stroke;
                    ctx.stroke();

                    ctx.beginPath();
                    ctx.arc(cx, cy, pinR * 0.83, 0, Math.PI * 2);
                    ctx.fillStyle = '#ffffff';
                    ctx.fill();
                    ctx.lineWidth = 0.75;
                    ctx.strokeStyle = 'rgba(15, 23, 42, 0.1)';
                    ctx.stroke();
                    break;
                }
                case 'emoji': {
                    const haloR = size * 0.416;
                    ctx.fillStyle = 'rgba(15, 23, 42, 0.22)';
                    ctx.beginPath();
                    ctx.arc(cx, cy + 1, haloR, 0, Math.PI * 2);
                    ctx.fill();

                    ctx.beginPath();
                    ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
                    ctx.fillStyle = 'rgba(255, 255, 255, 0.92)';
                    ctx.fill();

                    if (fill && fill !== 'transparent') {
                        ctx.lineWidth = Math.max(1.5, size * 0.055);
                        ctx.strokeStyle = isVeryLightColor(fill)
                            ? '#334155'
                            : fill;
                    } else {
                        ctx.lineWidth = 1;
                        ctx.strokeStyle = 'rgba(15, 23, 42, 0.16)';
                    }
                    ctx.stroke();
                    break;
                }
                case 'ring':
                    ctx.beginPath();
                    ctx.arc(cx, cy, r * 0.9, 0, Math.PI * 2);
                    ctx.strokeStyle = fill;
                    ctx.lineWidth = Math.max(2.2, size * 0.14);
                    ctx.stroke();
                    break;
                case 'crosshair':
                    ctx.strokeStyle = fill;
                    ctx.lineWidth = Math.max(1.5, size * 0.085);
                    ctx.beginPath();
                    ctx.arc(cx, cy, r * 0.78, 0, Math.PI * 2);
                    ctx.stroke();
                    ctx.beginPath();
                    ctx.moveTo(cx, cy - r * 1.15);
                    ctx.lineTo(cx, cy - r * 0.45);
                    ctx.moveTo(cx, cy + r * 0.45);
                    ctx.lineTo(cx, cy + r * 1.15);
                    ctx.moveTo(cx - r * 1.15, cy);
                    ctx.lineTo(cx - r * 0.45, cy);
                    ctx.moveTo(cx + r * 0.45, cy);
                    ctx.lineTo(cx + r * 1.15, cy);
                    ctx.stroke();
                    ctx.beginPath();
                    ctx.arc(cx, cy, Math.max(1.4, size * 0.08), 0, Math.PI * 2);
                    ctx.fillStyle = fill;
                    ctx.fill();
                    break;
            }

            // Optional centered letter / short text / emoji / Lucide glyph inside shape
            const rawSym = (spec.symbol ?? '').trim();
            if (rawSym && shape !== 'crosshair' && shape !== 'dot') {
                const glyphColor =
                    shape === 'emoji-pin' || shape === 'emoji'
                        ? '#1e293b'
                        : shape === 'ring'
                          ? fill
                          : isVeryLightColor(fill)
                            ? '#1e293b'
                            : stroke;
                const glyph = resolveIconGlyph(
                    rawSym,
                    undefined,
                    this.iconResolver,
                );
                if (glyph.kind === 'lucide') {
                    const iconSize = size * 0.46;
                    const svgEl = this.iconResolver(glyph.name);
                    const drew = svgEl
                        ? drawSvgElementToCanvas2d(
                              ctx,
                              svgEl,
                              cx - iconSize / 2,
                              cy - iconSize / 2,
                              iconSize,
                              iconSize,
                              glyphColor,
                              glyphColor,
                              1.1,
                          )
                        : false;
                    if (!drew) {
                        drawFallbackVectorGlyph(
                            ctx,
                            glyph.name,
                            cx,
                            cy,
                            iconSize,
                            glyphColor,
                        );
                    }
                } else if (glyph.kind === 'emoji') {
                    const gCount = countGraphemes(glyph.emoji);
                    const scale =
                        shape === 'emoji'
                            ? gCount >= 2
                                ? 0.44
                                : 0.61
                            : shape === 'emoji-pin'
                              ? gCount >= 2
                                  ? 0.39
                                  : 0.5
                              : gCount >= 2
                                ? 0.34
                                : 0.46;
                    const baseFontSize = Math.max(8, size * scale);
                    const maxEmojiW =
                        shape === 'emoji'
                            ? size * 0.72
                            : shape === 'emoji-pin'
                              ? size * 0.62
                              : size * 0.56;
                    const fontSize = fitEmojiFontSize(
                        ctx,
                        glyph.emoji,
                        baseFontSize,
                        maxEmojiW,
                        7,
                    );
                    ctx.fillStyle = glyphColor;
                    ctx.font = `${fontSize}px ${EMOJI_FONT_STACK}`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(glyph.emoji, cx, cy + 0.7);
                } else if (glyph.kind === 'text') {
                    const label = segmentGraphemes(glyph.text)
                        .slice(0, 2)
                        .join('');
                    const labelLen = countGraphemes(label);
                    const fontSize = Math.max(
                        7,
                        size * (labelLen >= 2 ? 0.34 : 0.42),
                    );
                    ctx.fillStyle = glyphColor;
                    ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(label, cx, cy + 0.5);
                }
            }
            ctx.restore();
        }

        return {
            width,
            height,
            data: this.extractRgba(ctx, width, height),
            pixelRatio: this.pixelRatio,
            sdf: false,
        };
    }

    /**
     * Rasterize a seamless integer-tile HiDPI hatch or stipple pattern for MapLibre `fill-pattern`.
     * Matches exact visual geometry of `src/cartography/canvasRenderer.ts` (`buildCanvasPatternTile`).
     * @param spec Hatch/stipple pattern specification.
     * @returns Seamless repeating RGBA {@link SpriteImageData}.
     */
    private rasterizeHatchPattern(spec: HatchPatternSpec): SpriteImageData {
        const pattern = normalizeHatchPattern(spec.pattern) ?? 'diagonal-ne';
        const color = resolveMarkerColor(spec.color, DEFAULT_PIN_COLOR);
        const spacing = Math.round(clampNumber(spec.spacing, 4, 32, 10));
        const opacity = clampNumber(spec.opacity, 0, 1, 0.55);
        const half = spacing / 2;
        const strokeWidth = spacing <= 6 ? 1.1 : 1.4;
        const tileLogical = pattern === 'sparse-dots' ? spacing * 2 : spacing;

        const { ctx, width, height } = this.createCanvas(
            tileLogical,
            tileLogical,
        );
        if (ctx) {
            ctx.save();
            ctx.globalAlpha = opacity;
            ctx.strokeStyle = color;
            ctx.fillStyle = color;
            ctx.lineWidth = strokeWidth;
            ctx.lineCap = 'square';

            switch (pattern) {
                case 'diagonal-ne':
                    ctx.beginPath();
                    ctx.moveTo(-2, spacing + 2);
                    ctx.lineTo(spacing + 2, -2);
                    ctx.moveTo(-half, half);
                    ctx.lineTo(half, -half);
                    ctx.moveTo(half, spacing + half);
                    ctx.lineTo(spacing + half, half);
                    ctx.stroke();
                    break;
                case 'diagonal-nw':
                    ctx.beginPath();
                    ctx.moveTo(-2, -2);
                    ctx.lineTo(spacing + 2, spacing + 2);
                    ctx.moveTo(-half, half);
                    ctx.lineTo(half, spacing + half);
                    ctx.moveTo(half, -half);
                    ctx.lineTo(spacing + half, half);
                    ctx.stroke();
                    break;
                case 'crosshatch':
                    ctx.beginPath();
                    ctx.moveTo(-2, spacing + 2);
                    ctx.lineTo(spacing + 2, -2);
                    ctx.moveTo(-2, -2);
                    ctx.lineTo(spacing + 2, spacing + 2);
                    ctx.stroke();
                    break;
                case 'horizontal':
                    ctx.beginPath();
                    ctx.moveTo(0, half);
                    ctx.lineTo(spacing, half);
                    ctx.stroke();
                    break;
                case 'vertical':
                    ctx.beginPath();
                    ctx.moveTo(half, 0);
                    ctx.lineTo(half, spacing);
                    ctx.stroke();
                    break;
                case 'dots':
                    ctx.beginPath();
                    ctx.arc(
                        half,
                        half,
                        Math.max(1.2, spacing * 0.16),
                        0,
                        Math.PI * 2,
                    );
                    ctx.fill();
                    break;
                case 'sparse-dots': {
                    const r = Math.max(1.2, spacing * 0.15);
                    ctx.beginPath();
                    ctx.arc(half, half, r, 0, Math.PI * 2);
                    ctx.fill();
                    ctx.beginPath();
                    ctx.arc(spacing + half, spacing + half, r, 0, Math.PI * 2);
                    ctx.fill();
                    break;
                }
            }
            ctx.restore();
        }

        return {
            width,
            height,
            data: this.extractRgba(ctx, width, height),
            pixelRatio: this.pixelRatio,
            sdf: false,
        };
    }

    /**
     * Rasterize a proportional semantic donut cluster ring with an Obsidian-aware center
     * badge and crisp Canvas2D count numeral (100% offline-safe).
     * @param slices Aggregated color slices.
     * @param count Total child marker count.
     * @param size Logical square dimension in CSS pixels.
     * @param theme Resolved `'light'` or `'dark'` center badge theme.
     * @returns Rasterized RGBA {@link SpriteImageData}.
     */
    private rasterizeClusterRing(
        slices: ClusterColorSlice[],
        count: number,
        size: number,
        theme: 'light' | 'dark',
    ): SpriteImageData {
        const { ctx, width, height } = this.createCanvas(size, size);
        if (ctx) {
            const center = size / 2;
            const strokeWidth = 5;
            const radius = center - strokeWidth / 2 - 1;
            const innerRadius = Math.max(6, radius - strokeWidth / 2 - 0.5);
            const fontSize = count >= 1000 ? 10 : count >= 100 ? 11 : 12;

            const bgOuter =
                theme === 'dark'
                    ? 'rgba(30, 41, 59, 0.92)'
                    : 'rgba(255, 255, 255, 0.92)';
            const bgInner =
                theme === 'dark'
                    ? 'rgba(15, 23, 42, 0.96)'
                    : 'rgba(255, 255, 255, 0.96)';
            const textColor = theme === 'dark' ? '#f8fafc' : '#1e293b';

            // Outer translucent backing halo
            ctx.save();
            ctx.beginPath();
            ctx.arc(center, center, center - 0.5, 0, Math.PI * 2);
            ctx.fillStyle = bgOuter;
            ctx.fill();

            // Multi-slice (or single-color) proportional ring starting at 12 o'clock (-PI/2)
            const effectiveSlices =
                slices.length > 0
                    ? slices
                    : [{ color: DEFAULT_PIN_COLOR, count: Math.max(1, count) }];
            const sliceSum =
                effectiveSlices.reduce(
                    (acc, s) => acc + Math.max(0, s.count),
                    0,
                ) || 1;

            ctx.lineWidth = strokeWidth;
            ctx.lineCap = 'butt';
            if (effectiveSlices.length === 1) {
                ctx.beginPath();
                ctx.arc(center, center, radius, 0, Math.PI * 2);
                ctx.strokeStyle = resolveMarkerColor(
                    effectiveSlices[0].color,
                    DEFAULT_PIN_COLOR,
                );
                ctx.stroke();
            } else {
                let startAngle = -Math.PI / 2;
                for (const slice of effectiveSlices) {
                    const fraction = Math.max(0, slice.count) / sliceSum;
                    if (fraction <= 0) continue;
                    const endAngle = startAngle + fraction * Math.PI * 2;
                    ctx.beginPath();
                    ctx.arc(center, center, radius, startAngle, endAngle);
                    ctx.strokeStyle = resolveMarkerColor(
                        slice.color,
                        DEFAULT_PIN_COLOR,
                    );
                    ctx.stroke();
                    startAngle = endAngle;
                }
            }

            // Inner high-contrast badge disc
            ctx.beginPath();
            ctx.arc(center, center, innerRadius, 0, Math.PI * 2);
            ctx.fillStyle = bgInner;
            ctx.fill();

            // Crisp offline Canvas2D count numeral
            ctx.fillStyle = textColor;
            ctx.font = `700 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(String(count), center, center + 0.5);
            ctx.restore();
        }

        return {
            width,
            height,
            data: this.extractRgba(ctx, width, height),
            pixelRatio: this.pixelRatio,
            sdf: false,
        };
    }

    /**
     * Rasterize an offline-safe rounded label pill sprite via Canvas2D (`markerLabels` & `edge-label`).
     * @param spec Label text and theme/accent styling.
     * @returns Rasterized RGBA {@link SpriteImageData}.
     */
    private rasterizeLabelPill(spec: LabelPillSpec): SpriteImageData {
        const theme = resolveTheme(spec.theme, this.doc);
        const rawText = (spec.text ?? '').trim() || ' ';
        const maxW = Math.round(clampNumber(spec.maxWidthPx, 48, 360, 180));
        const fontSize = Math.round(clampNumber(spec.fontSizePx, 8, 24, 11));
        const accent = spec.accentColor
            ? resolveMarkerColor(spec.accentColor, '')
            : '';

        const padX = 7;
        const padY = 3.5;
        const margin = 2;
        const font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;

        // Measure text on a scratch canvas when available, falling back to character-width estimate
        let measuredText = rawText;
        let textWidth = Math.max(fontSize, rawText.length * fontSize * 0.58);
        const probe = this.createCanvas(4, 4);
        if (probe.ctx && typeof probe.ctx.measureText === 'function') {
            probe.ctx.font = font;
            const maxTextW = Math.max(24, maxW - (padX + margin) * 2);
            const rawMetrics = probe.ctx.measureText(rawText);
            if (
                rawMetrics &&
                Number.isFinite(rawMetrics.width) &&
                rawMetrics.width > 0
            ) {
                textWidth = rawMetrics.width;
                if (textWidth > maxTextW) {
                    const chars = Array.from(rawText);
                    let lo = 1;
                    let hi = chars.length;
                    while (lo < hi) {
                        const mid = Math.ceil((lo + hi) / 2);
                        const candidate = `${chars.slice(0, mid).join('')}…`;
                        const w = probe.ctx.measureText(candidate).width;
                        if (w <= maxTextW) lo = mid;
                        else hi = mid - 1;
                    }
                    measuredText = `${chars.slice(0, lo).join('')}…`;
                    textWidth = probe.ctx.measureText(measuredText).width;
                }
            }
        } else {
            const maxChars = Math.max(
                4,
                Math.floor((maxW - padX * 2) / (fontSize * 0.6)),
            );
            const chars = Array.from(rawText);
            if (chars.length > maxChars) {
                measuredText = `${chars.slice(0, maxChars - 1).join('')}…`;
            }
            textWidth = Math.min(
                maxW - (padX + margin) * 2,
                Math.max(fontSize, measuredText.length * fontSize * 0.58),
            );
        }

        const pillW = Math.min(maxW, Math.ceil(textWidth + padX * 2));
        const pillH = Math.ceil(fontSize + padY * 2);
        const logicalW = pillW + margin * 2;
        const logicalH = pillH + margin * 2;

        const { ctx, width, height } = this.createCanvas(logicalW, logicalH);
        if (ctx) {
            const bgColor =
                theme === 'dark'
                    ? 'rgba(15, 23, 42, 0.92)'
                    : 'rgba(255, 255, 255, 0.94)';
            const borderColor =
                accent ||
                (theme === 'dark'
                    ? 'rgba(148, 163, 184, 0.55)'
                    : 'rgba(100, 116, 139, 0.45)');
            const textColor = theme === 'dark' ? '#f8fafc' : '#0f172a';
            const radius = pillH / 2;

            ctx.save();
            // Subtle shadow
            traceRoundedRectPath(ctx, margin, margin + 1, pillW, pillH, radius);
            ctx.fillStyle = 'rgba(15, 23, 42, 0.18)';
            ctx.fill();

            // Pill body + border
            traceRoundedRectPath(ctx, margin, margin, pillW, pillH, radius);
            ctx.fillStyle = bgColor;
            ctx.fill();
            ctx.lineWidth = accent ? 1.5 : 1;
            ctx.strokeStyle = borderColor;
            ctx.stroke();

            // Crisp label text
            ctx.fillStyle = textColor;
            ctx.font = font;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(measuredText, logicalW / 2, logicalH / 2 + 0.4);
            ctx.restore();
        }

        return {
            width,
            height,
            data: this.extractRgba(ctx, width, height),
            pixelRatio: this.pixelRatio,
            sdf: false,
        };
    }

    /**
     * Parse a deterministic `mv-shape:<shape>:<fill>:<stroke>:<size>[:<symbol>]` ID.
     * @param id Sprite ID string.
     * @returns Parsed {@link GeoJsonShapeSpec}, or `null` if malformed.
     */
    private parseShapeSpriteId(id: string): GeoJsonShapeSpec | null {
        const parts = id.split(':');
        if (parts.length < 5 || parts[0] !== 'mv-shape') return null;
        const rawShape = parts[1].trim().toLowerCase() as GeoJsonShapeKind;
        if (!VALID_GEOJSON_SHAPES.has(rawShape)) return null;
        const shape = rawShape;
        const fill = safeDecodeUri(parts[2]);
        const stroke = safeDecodeUri(parts[3]);
        const size = Number.parseFloat(parts[4]);
        const defaultSize = resolveDefaultGeoJsonShapeSize(shape);
        const symbol =
            parts.length >= 6
                ? safeDecodeUri(parts.slice(5).join(':'))
                : undefined;
        return {
            shape,
            fill,
            stroke,
            size: Number.isFinite(size) ? size : defaultSize,
            ...(symbol ? { symbol } : {}),
        };
    }

    /**
     * Parse a deterministic `mv-pat:<pattern>:<color>:<spacing>:<opacity>` ID.
     * Accepts opacity either as a percentage (`55` -> `0.55`) or a decimal (`0.55`).
     * @param id Sprite ID string.
     * @returns Parsed {@link HatchPatternSpec}, or `null` if malformed.
     */
    private parsePatternSpriteId(id: string): HatchPatternSpec | null {
        const parts = id.split(':');
        if (parts.length < 5 || parts[0] !== 'mv-pat') return null;
        const pattern = normalizeHatchPattern(parts[1]);
        if (!pattern) return null;
        const color = safeDecodeUri(parts[2]);
        const spacing = Number.parseFloat(parts[3]);
        const rawOpacity = Number.parseFloat(parts[4]);
        let opacity = 0.55;
        if (Number.isFinite(rawOpacity)) {
            opacity = rawOpacity > 1 ? rawOpacity / 100 : rawOpacity;
        }
        return {
            pattern,
            color,
            spacing: Number.isFinite(spacing) ? spacing : 10,
            opacity: clampNumber(opacity, 0, 1, 0.55),
        };
    }

    /**
     * Parse a deterministic `mv-cluster:<paletteGen>:<size>:<slices>:<count>` ID.
     * @param id Sprite ID string.
     * @returns Parsed cluster rendering parameters, or `null` if malformed.
     */
    private parseClusterSpriteId(id: string): {
        slices: ClusterColorSlice[];
        count: number;
        sizePx: number;
        theme: 'light' | 'dark';
    } | null {
        const parts = id.split(':');
        if (parts.length < 5 || parts[0] !== 'mv-cluster') return null;
        const gen = parts[1];
        const theme: 'light' | 'dark' = gen.endsWith('-d')
            ? 'dark'
            : gen.endsWith('-l')
              ? 'light'
              : resolveTheme('auto', this.doc);
        const sizePx = Math.round(clampNumber(parts[2], 32, 64, 38));
        const count = Math.max(0, Math.trunc(Number.parseFloat(parts[4]) || 0));
        const slicesRaw = parts[3];
        const slices: ClusterColorSlice[] = [];
        if (slicesRaw) {
            for (const segment of slicesRaw.split(',')) {
                const sepIdx = segment.lastIndexOf('~');
                if (sepIdx <= 0) continue;
                const color = safeDecodeUri(segment.slice(0, sepIdx));
                const sliceCount = Math.max(
                    1,
                    Math.trunc(
                        Number.parseFloat(segment.slice(sepIdx + 1)) || 1,
                    ),
                );
                slices.push({ color, count: sliceCount });
            }
        }
        return { slices, count, sizePx, theme };
    }

    /**
     * Parse an inline `mv-label:<theme>:<encodedText>` ID when not found in `labelSpecs`.
     * @param id Sprite ID string.
     * @returns Parsed {@link LabelPillSpec}, or `null` if malformed.
     */
    private parseInlineLabelSpriteId(id: string): LabelPillSpec | null {
        const parts = id.split(':');
        if (parts.length < 3 || parts[0] !== 'mv-label') return null;
        const rawTheme = parts[1].toLowerCase();
        const theme: SpriteTheme =
            rawTheme === 'dark' || rawTheme === 'light' ? rawTheme : 'auto';
        const text = safeDecodeUri(parts.slice(2).join(':')).trim();
        if (!text) return null;
        return { text, theme };
    }
}

/**
 * Decode a URI component without throwing on malformed percent sequences.
 * @param value Raw URI-encoded segment.
 * @returns Decoded string, or original `value` on failure.
 */
function safeDecodeUri(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}
