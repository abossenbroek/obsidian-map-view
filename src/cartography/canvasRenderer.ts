/**
 * @module canvasRenderer
 *
 * Retina-aware Leaflet `Canvas` renderer supporting offscreen `<canvas>` `CanvasPattern`
 * fills for all 7 cartographic hatch/stipple patterns (`diagonal-ne`, `diagonal-nw`,
 * `crosshatch`, `horizontal`, `vertical`, `dots`, `sparse-dots`), plus per-pane canvas
 * renderer provisioning, GeoJSON vertex counting, and adaptive Douglas-Peucker smoothing.
 */

import type { GeoJSON, Geometry } from 'geojson';
import * as leaflet from 'leaflet';
import {
    CARTOGRAPHY_PANE_ZINDEX,
    CARTOGRAPHY_PANES,
    clampNumber,
    type ResolvedPatternConfig,
} from 'src/cartography/geojsonStyleResolver';
import { buildPatternId } from 'src/cartography/svgPatterns';
import { sanitizeCssColor } from 'src/markerIcons';

/** Explicit 4-tier draw-order tiers painted bottom-to-top and hit-tested top-to-bottom on ONE shared Canvas. */
export const CARTOGRAPHY_DRAW_ORDER = {
    POLYGONS: 0,
    FOV: 1,
    LINES: 2,
    GEOJSON_POINTS: 3,
} as const;

/**
 * Resolve the canonical draw-order tier (`0`..`3`) for a named cartography pane.
 * @param pane Optional Leaflet pane name.
 * @returns Draw-order tier (`0` = polygons, `1` = fov, `2` = lines, `3` = geojson-points).
 */
export function resolveDrawOrderForPane(pane?: string): number {
    switch (pane) {
        case CARTOGRAPHY_PANES.POLYGONS:
            return CARTOGRAPHY_DRAW_ORDER.POLYGONS;
        case CARTOGRAPHY_PANES.FOV:
            return CARTOGRAPHY_DRAW_ORDER.FOV;
        case CARTOGRAPHY_PANES.LINES:
            return CARTOGRAPHY_DRAW_ORDER.LINES;
        case CARTOGRAPHY_PANES.GEOJSON_POINTS:
            return CARTOGRAPHY_DRAW_ORDER.GEOJSON_POINTS;
        default:
            return CARTOGRAPHY_DRAW_ORDER.LINES;
    }
}

/** Extended Leaflet `PathOptions` / `PolylineOptions` supporting native Canvas hatch/stipple pattern fills and z-order tiers. */
export interface CartographicPathOptions extends leaflet.PolylineOptions {
    /** Optional resolved hatch/stipple pattern rendered natively on Canvas2D. */
    _mvPattern?: ResolvedPatternConfig | null;
    /** Explicit single-canvas draw-order tier (`0` = polygons, `1` = fov, `2` = lines, `3` = points). */
    _mvDrawOrder?: number;
    /** Internal parsed numeric dash array populated by Leaflet's `Canvas._updateDashArray`. */
    _dashArray?: number[];
}

/** Configuration options accepted by {@link CartographicCanvasRenderer}. */
export interface CartographicCanvasRendererOptions
    extends leaflet.RendererOptions {
    /** Optional deterministic prefix for pattern cache keys (default `'mv'`). */
    scopePrefix?: string;
    /** Optional shared lookup mapping `url(#id)` / pattern IDs to {@link ResolvedPatternConfig}. */
    sharedPatterns?: Map<string, ResolvedPatternConfig>;
}

/** Per-pane {@link CartographicCanvasRenderer} mapping for the four cartography tiers (all backed by one shared z-ordered Canvas). */
export interface PaneCanvasRenderers {
    /** Shared z-ordered Canvas renderer used for polygons (`_mvDrawOrder: 0`). */
    [CARTOGRAPHY_PANES.POLYGONS]: CartographicCanvasRenderer;
    /** Shared z-ordered Canvas renderer used for FOV wedges/rings (`_mvDrawOrder: 1`). */
    [CARTOGRAPHY_PANES.FOV]: CartographicCanvasRenderer;
    /** Shared z-ordered Canvas renderer used for polylines (`_mvDrawOrder: 2`). */
    [CARTOGRAPHY_PANES.LINES]: CartographicCanvasRenderer;
    /** Shared z-ordered Canvas renderer used for GeoJSON point circle markers (`_mvDrawOrder: 3`). */
    [CARTOGRAPHY_PANES.GEOJSON_POINTS]: CartographicCanvasRenderer;
}

/** Doubly-linked list node stored on `layer._order` by Leaflet `L.Canvas`. */
interface DrawOrderNode {
    layer: CanvasPathLayerLike;
    prev: DrawOrderNode | null;
    next: DrawOrderNode | null;
}

/** Minimal Leaflet path layer shape consumed by `_initPath`, `_fillStroke`, and reverse hit-testing. */
interface CanvasPathLayerLike extends leaflet.Layer {
    options: CartographicPathOptions;
    _order?: DrawOrderNode;
    _containsPoint?: (point: leaflet.Point) => boolean;
}

/** Internal Leaflet `Canvas` surface not exposed in `@types/leaflet`. */
interface LeafletCanvasInternals {
    _destroyContainer?: () => void;
    _updateDashArray?: (layer: CanvasPathLayerLike) => void;
    _requestRedraw?: (layer: CanvasPathLayerLike) => void;
    _handleMouseOut?: (e: MouseEvent) => void;
    _fireEvent?: (
        layers: CanvasPathLayerLike[] | false,
        e: MouseEvent,
        type?: string,
    ) => void;
    _container?: HTMLCanvasElement;
    _ctx?: CanvasRenderingContext2D;
    _map?: leaflet.Map & {
        _draggableMoved?: (layer: leaflet.Layer) => boolean;
    };
    _layers?: Record<number, CanvasPathLayerLike>;
    _drawFirst?: DrawOrderNode | null;
    _drawLast?: DrawOrderNode | null;
    _hoveredLayer?: CanvasPathLayerLike | null;
    _mouseHoverThrottled?: boolean;
}

/** Internal Leaflet `Map` surface holding per-pane renderer overrides. */
interface LeafletMapWithPaneRenderers {
    _paneRenderers?: Record<string, leaflet.Renderer>;
}

const DEFAULT_FALLBACK_COLOR = '#2563eb';
/** Leaflet default padding (0.1) keeps iPad Pro 2x canvas backing well under iOS Safari's 16.7 MP limit. */
const CANVAS_RENDERER_PADDING = 0.1;

/**
 * Resolve a safe positive device pixel ratio for offscreen pattern tile rendering
 * using the owning window (popout-window multi-DPI safe).
 * @param win Optional owning `Window` (`canvas.ownerDocument.defaultView`).
 * @returns Clamped scale factor in `[1, 4]`.
 */
function resolveDevicePixelRatio(win?: Window | null): number {
    const targetWin = win ?? (typeof window !== 'undefined' ? window : null);
    if (
        !targetWin ||
        typeof targetWin.devicePixelRatio !== 'number' ||
        !Number.isFinite(targetWin.devicePixelRatio)
    ) {
        return 1;
    }
    return Math.min(
        4,
        Math.max(1, Math.round(targetWin.devicePixelRatio * 2) / 2),
    );
}

/**
 * Resolve a path layer's numeric draw-order tier (`0`..`3`).
 * @param layer Leaflet vector layer managed by {@link CartographicCanvasRenderer}.
 * @returns Numeric draw-order tier (`0` = polygons, `1` = fov, `2` = lines, `3` = points).
 */
function getLayerDrawOrder(layer: CanvasPathLayerLike): number {
    const explicit = layer.options?._mvDrawOrder;
    if (typeof explicit === 'number' && Number.isFinite(explicit)) {
        return explicit;
    }
    return resolveDrawOrderForPane(layer.options?.pane);
}

/**
 * Render a repeating offscreen `<canvas>` tile for one of the 7 cartographic hatch/stipple
 * pattern styles, scaled by `scale` for crisp Retina rendering.
 * @param config Resolved hatch/stipple pattern specification.
 * @param scale Pixel density multiplier (e.g. `window.devicePixelRatio`, clamped to `[1, 4]`).
 * @param doc Optional owning `Document` used to create the offscreen `<canvas>` element.
 * @returns Drawn offscreen `HTMLCanvasElement`, or `null` if Canvas2D is unavailable (e.g. JSDOM).
 */
export function buildCanvasPatternTile(
    config: ResolvedPatternConfig,
    scale = 1,
    doc?: Document,
): HTMLCanvasElement | null {
    const targetDoc =
        doc ??
        (typeof activeDocument !== 'undefined'
            ? activeDocument
            : typeof window !== 'undefined'
              ? window.document
              : null);
    if (!targetDoc) {
        return null;
    }

    const effectiveScale = clampNumber(scale, 1, 4, 1);
    const color = sanitizeCssColor(config.color) || DEFAULT_FALLBACK_COLOR;
    const spacing = Math.round(clampNumber(config.spacing, 4, 32, 10));
    const opacity = clampNumber(config.opacity, 0, 1, 0.55);
    const half = spacing / 2;
    const strokeWidth = spacing <= 6 ? 1.1 : 1.4;
    const isSparse = config.pattern === 'sparse-dots';
    const tileSize = isSparse ? spacing * 2 : spacing;

    const tile = targetDoc.createElement('canvas');
    tile.width = Math.max(1, Math.round(tileSize * effectiveScale));
    tile.height = Math.max(1, Math.round(tileSize * effectiveScale));

    let tileCtx: CanvasRenderingContext2D | null;
    try {
        tileCtx = tile.getContext('2d');
    } catch {
        return null;
    }
    if (!tileCtx) return null;

    if (effectiveScale !== 1 && typeof tileCtx.scale === 'function') {
        tileCtx.scale(effectiveScale, effectiveScale);
    }

    tileCtx.globalAlpha = opacity;
    tileCtx.strokeStyle = color;
    tileCtx.fillStyle = color;
    tileCtx.lineWidth = strokeWidth;
    tileCtx.lineCap = 'square';

    switch (config.pattern) {
        case 'diagonal-ne':
            tileCtx.beginPath();
            tileCtx.moveTo(-2, spacing + 2);
            tileCtx.lineTo(spacing + 2, -2);
            tileCtx.moveTo(-half, half);
            tileCtx.lineTo(half, -half);
            tileCtx.moveTo(half, spacing + half);
            tileCtx.lineTo(spacing + half, half);
            tileCtx.stroke();
            break;
        case 'diagonal-nw':
            tileCtx.beginPath();
            tileCtx.moveTo(-2, -2);
            tileCtx.lineTo(spacing + 2, spacing + 2);
            tileCtx.moveTo(-half, half);
            tileCtx.lineTo(half, spacing + half);
            tileCtx.moveTo(half, -half);
            tileCtx.lineTo(spacing + half, half);
            tileCtx.stroke();
            break;
        case 'crosshatch':
            tileCtx.beginPath();
            tileCtx.moveTo(-2, spacing + 2);
            tileCtx.lineTo(spacing + 2, -2);
            tileCtx.moveTo(-2, -2);
            tileCtx.lineTo(spacing + 2, spacing + 2);
            tileCtx.stroke();
            break;
        case 'horizontal':
            tileCtx.beginPath();
            tileCtx.moveTo(0, half);
            tileCtx.lineTo(spacing, half);
            tileCtx.stroke();
            break;
        case 'vertical':
            tileCtx.beginPath();
            tileCtx.moveTo(half, 0);
            tileCtx.lineTo(half, spacing);
            tileCtx.stroke();
            break;
        case 'dots':
            tileCtx.beginPath();
            tileCtx.arc(
                half,
                half,
                Math.max(1.2, spacing * 0.16),
                0,
                Math.PI * 2,
            );
            tileCtx.fill();
            break;
        case 'sparse-dots': {
            const r = Math.max(1.2, spacing * 0.15);
            tileCtx.beginPath();
            tileCtx.arc(half, half, r, 0, Math.PI * 2);
            tileCtx.fill();
            tileCtx.beginPath();
            tileCtx.arc(spacing + half, spacing + half, r, 0, Math.PI * 2);
            tileCtx.fill();
            break;
        }
    }

    return tile;
}

/**
 * Apply an inverse Retina scale transform to a `CanvasPattern` so a `dpr`-scaled offscreen
 * tile repeats at exact logical CSS pixel spacing.
 * @param pattern Canvas pattern created via `ctx.createPattern`.
 * @param dpr Device pixel ratio used when rasterizing the offscreen tile.
 * @returns `true` if `setTransform` succeeded, or `false` if unsupported/failed.
 */
function applyPatternRetinaTransform(
    pattern: CanvasPattern,
    dpr: number,
): boolean {
    if (dpr <= 1) return true;
    if (typeof pattern.setTransform !== 'function') return false;
    const inv = 1 / dpr;
    try {
        if (typeof DOMMatrix === 'function') {
            const matrix = new DOMMatrix();
            matrix.a = inv;
            matrix.d = inv;
            pattern.setTransform(matrix);
        } else {
            pattern.setTransform({ a: inv, b: 0, c: 0, d: inv, e: 0, f: 0 });
        }
        return true;
    } catch {
        return false;
    }
}

/**
 * Leaflet `Canvas` renderer subclass that natively renders all 7 cartographic hatch and stipple
 * fill patterns via cached Retina-scaled offscreen `<canvas>` `CanvasPattern` tiles.
 *
 * Polygons attach patterns either via `options._mvPattern` or by referencing a `fillColor`
 * registered through {@link registerPattern} (or `options.sharedPatterns`). When running in
 * headless/JSDOM environments where `createPattern` is unavailable, fills gracefully degrade
 * to flat sanitized CSS color fills.
 */
export class CartographicCanvasRenderer extends leaflet.Canvas {
    private scopePrefix: string;
    private patternConfigs = new Map<string, ResolvedPatternConfig>();
    private sharedPatterns: Map<string, ResolvedPatternConfig> | null;
    private patternCache = new Map<string, CanvasPattern | null>();
    private cachedCtx: CanvasRenderingContext2D | null = null;

    /**
     * Create a new {@link CartographicCanvasRenderer}.
     * @param options Standard Leaflet renderer options plus optional pattern scope/cache map.
     */
    constructor(options: CartographicCanvasRendererOptions = {}) {
        super(options);
        this.scopePrefix = options.scopePrefix ?? 'mv';
        this.sharedPatterns = options.sharedPatterns ?? null;
    }

    /**
     * Register a hatch/stipple pattern configuration so layers referencing its returned
     * `url(#...)` string in `options.fillColor` render with a cached `CanvasPattern`.
     * @param config Resolved hatch/stipple pattern configuration.
     * @returns Deterministic `url(#<patternId>)` identifier string.
     */
    public registerPattern(config: ResolvedPatternConfig): string {
        const id = buildPatternId(config, this.scopePrefix);
        const url = `url(#${id})`;
        this.patternConfigs.set(id, config);
        this.patternConfigs.set(url, config);
        if (this.sharedPatterns) {
            this.sharedPatterns.set(id, config);
            this.sharedPatterns.set(url, config);
        }
        return url;
    }

    /**
     * Look up a registered pattern configuration by deterministic ID or `url(#...)` string.
     * @param key Pattern ID or `url(#...)` fill color reference.
     * @returns Matching {@link ResolvedPatternConfig}, or `undefined` if not registered.
     */
    public getPatternConfig(key: string): ResolvedPatternConfig | undefined {
        return this.patternConfigs.get(key) ?? this.sharedPatterns?.get(key);
    }

    /**
     * Clear cached `CanvasPattern` instances (for example after context teardown or DPR change)
     * while preserving registered pattern configurations.
     */
    public clearPatternCache(): void {
        this.patternCache.clear();
        this.cachedCtx = null;
    }

    /**
     * Clear registered pattern configurations, cached `CanvasPattern` instances, and any
     * shared pattern lookup map owned by this renderer.
     */
    public clearPatterns(): void {
        this.patternConfigs.clear();
        this.patternCache.clear();
        this.sharedPatterns?.clear();
        this.cachedCtx = null;
    }

    /**
     * Tear down all pattern registrations, cached `CanvasPattern` tiles, and remove the
     * renderer from its Leaflet map if still attached.
     */
    public destroy(): void {
        this.clearPatterns();
        this.remove();
    }

    /**
     * Override of Leaflet's `Canvas._initPath` that inserts layers into the `_drawFirst.._drawLast`
     * doubly-linked list sorted by ascending `_mvDrawOrder` (`0` = polygons -> `1` = fov ->
     * `2` = lines -> `3` = geojson-points) so ONE single `<canvas>` preserves strict z-ordering.
     * @param layer Leaflet path layer being registered on this canvas.
     */
    public _initPath(layer: CanvasPathLayerLike): void {
        const self = this as unknown as LeafletCanvasInternals;
        self._updateDashArray?.(layer);
        if (!self._layers) {
            self._layers = {};
        }
        self._layers[leaflet.Util.stamp(layer)] = layer;

        const tier = getLayerDrawOrder(layer);
        let cursor = self._drawLast ?? null;
        while (cursor && getLayerDrawOrder(cursor.layer) > tier) {
            cursor = cursor.prev;
        }

        const order: DrawOrderNode = {
            layer,
            prev: null,
            next: null,
        };
        layer._order = order;

        if (!cursor) {
            order.next = self._drawFirst ?? null;
            if (self._drawFirst) {
                self._drawFirst.prev = order;
            } else {
                self._drawLast = order;
            }
            self._drawFirst = order;
        } else {
            order.prev = cursor;
            order.next = cursor.next;
            if (cursor.next) {
                cursor.next.prev = order;
            } else {
                self._drawLast = order;
            }
            cursor.next = order;
        }
    }

    /**
     * Override of Leaflet's `Canvas._bringToFront` keeping the layer at the top of its
     * own `_mvDrawOrder` tier so lower tiers (e.g. polygons) never paint above lines or points.
     * @param layer Leaflet path layer to raise within its tier.
     */
    public _bringToFront(layer: CanvasPathLayerLike): void {
        const self = this as unknown as LeafletCanvasInternals;
        const order = layer._order;
        if (!order) return;

        const tier = getLayerDrawOrder(layer);
        let target = order;
        while (target.next && getLayerDrawOrder(target.next.layer) <= tier) {
            target = target.next;
        }
        if (target === order) return;

        // Unlink `order`
        if (order.prev) order.prev.next = order.next;
        else self._drawFirst = order.next;
        if (order.next) order.next.prev = order.prev;
        else self._drawLast = order.prev;

        // Insert right after `target`
        order.prev = target;
        order.next = target.next;
        if (target.next) target.next.prev = order;
        else self._drawLast = order;
        target.next = order;

        self._requestRedraw?.(layer);
    }

    /**
     * Override of Leaflet's `Canvas._bringToBack` keeping the layer at the bottom of its
     * own `_mvDrawOrder` tier.
     * @param layer Leaflet path layer to lower within its tier.
     */
    public _bringToBack(layer: CanvasPathLayerLike): void {
        const self = this as unknown as LeafletCanvasInternals;
        const order = layer._order;
        if (!order) return;

        const tier = getLayerDrawOrder(layer);
        let target = order;
        while (target.prev && getLayerDrawOrder(target.prev.layer) >= tier) {
            target = target.prev;
        }
        if (target === order) return;

        // Unlink `order`
        if (order.prev) order.prev.next = order.next;
        else self._drawFirst = order.next;
        if (order.next) order.next.prev = order.prev;
        else self._drawLast = order.prev;

        // Insert right before `target`
        order.next = target;
        order.prev = target.prev;
        if (target.prev) target.prev.next = order;
        else self._drawFirst = order;
        target.prev = order;

        self._requestRedraw?.(layer);
    }

    /**
     * Override of Leaflet's `Canvas._onClick` that hit-tests layers top-down in descending
     * `_mvDrawOrder` (`points -> lines -> fov -> polygons`) and short-circuits on the first hit,
     * ensuring polygons underneath lines/points remain clickable wherever unobstructed.
     * @param e Native browser pointer/contextmenu event on the canvas element.
     */
    public _onClick(e: MouseEvent): void {
        const self = this as unknown as LeafletCanvasInternals;
        if (!self._map) return;
        const point = self._map.mouseEventToLayerPoint(e);
        let clickedLayer: CanvasPathLayerLike | undefined;

        for (let order = self._drawLast; order; order = order.prev) {
            const layer = order.layer;
            if (
                layer.options.interactive &&
                typeof layer._containsPoint === 'function' &&
                layer._containsPoint(point)
            ) {
                if (
                    !(e.type === 'click' || e.type === 'preclick') ||
                    !self._map._draggableMoved?.(layer)
                ) {
                    clickedLayer = layer;
                    break;
                }
            }
        }
        self._fireEvent?.(clickedLayer ? [clickedLayer] : false, e);
    }

    /**
     * Override of Leaflet's `Canvas._handleMouseHover` that hit-tests layers top-down in
     * descending `_mvDrawOrder` (`points -> lines -> fov -> polygons`) with popout-window-safe
     * hover throttle scheduling.
     * @param e Native browser mousemove event.
     * @param point Projected Leaflet layer point under the cursor.
     */
    public _handleMouseHover(e: MouseEvent, point: leaflet.Point): void {
        const self = this as unknown as LeafletCanvasInternals;
        if (self._mouseHoverThrottled || !self._map) return;

        let candidateHoveredLayer: CanvasPathLayerLike | undefined;
        for (let order = self._drawLast; order; order = order.prev) {
            const layer = order.layer;
            if (
                layer.options.interactive &&
                typeof layer._containsPoint === 'function' &&
                layer._containsPoint(point)
            ) {
                candidateHoveredLayer = layer;
                break;
            }
        }

        if (candidateHoveredLayer !== self._hoveredLayer) {
            self._handleMouseOut?.(e);
            if (candidateHoveredLayer) {
                if (self._container) {
                    leaflet.DomUtil.addClass(
                        self._container,
                        'leaflet-interactive',
                    );
                }
                self._fireEvent?.([candidateHoveredLayer], e, 'mouseover');
                self._hoveredLayer = candidateHoveredLayer;
            }
        }

        self._fireEvent?.(self._hoveredLayer ? [self._hoveredLayer] : false, e);

        self._mouseHoverThrottled = true;
        const win =
            self._container?.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null);
        if (win) {
            win.setTimeout(() => {
                self._mouseHoverThrottled = false;
            }, 32);
        } else {
            self._mouseHoverThrottled = false;
        }
    }

    /**
     * Number of `CanvasPattern` entries currently cached for the active 2D context.
     * @returns Cached pattern count.
     */
    public get patternCacheSize(): number {
        return this.patternCache.size;
    }

    /**
     * Override of Leaflet's `Canvas._fillStroke` that resolves hatch/stipple `CanvasPattern` fills
     * before falling back to standard solid fill and stroke rendering.
     * @param ctx Active Leaflet Canvas2D rendering context.
     * @param layer Leaflet vector path layer currently being painted.
     */
    public _fillStroke(
        ctx: CanvasRenderingContext2D,
        layer: { options: CartographicPathOptions },
    ): void {
        const options = layer.options;

        if (options.fill) {
            const fillRule: CanvasFillRule =
                options.fillRule === 'nonzero' ? 'nonzero' : 'evenodd';
            const patternConfig = this.resolveLayerPattern(options);
            const canvasPattern = patternConfig
                ? this.getOrCreateCanvasPattern(ctx, patternConfig)
                : null;

            if (canvasPattern) {
                // Tile strokes/dots already encode patternConfig.opacity (which includes layer opacityMultiplier)
                ctx.globalAlpha = 1;
                ctx.fillStyle = canvasPattern;
                ctx.fill(fillRule);
            } else if (patternConfig) {
                // Graceful flat-color fallback when createPattern is unavailable (e.g. JSDOM)
                const fallbackColor =
                    sanitizeCssColor(patternConfig.color) ||
                    sanitizeCssColor(options.fillColor ?? '') ||
                    sanitizeCssColor(options.color ?? '') ||
                    DEFAULT_FALLBACK_COLOR;
                ctx.globalAlpha = clampNumber(
                    patternConfig.opacity * 0.5,
                    0,
                    1,
                    0.25,
                );
                ctx.fillStyle = fallbackColor;
                ctx.fill(fillRule);
            } else {
                const rawFill = options.fillColor || options.color;
                const fillStyle =
                    typeof rawFill === 'string' && rawFill.startsWith('url(#')
                        ? sanitizeCssColor(options.color ?? '') ||
                          DEFAULT_FALLBACK_COLOR
                        : rawFill || DEFAULT_FALLBACK_COLOR;
                ctx.globalAlpha = options.fillOpacity ?? 0.2;
                ctx.fillStyle = fillStyle;
                ctx.fill(fillRule);
            }
        }

        if (options.stroke && options.weight !== 0) {
            if (typeof ctx.setLineDash === 'function') {
                ctx.setLineDash(options._dashArray || []);
            }
            ctx.globalAlpha = options.opacity ?? 1;
            ctx.lineWidth = options.weight ?? 3;
            ctx.strokeStyle = options.color || DEFAULT_FALLBACK_COLOR;
            ctx.lineCap =
                options.lineCap === 'butt' || options.lineCap === 'square'
                    ? options.lineCap
                    : 'round';
            ctx.lineJoin =
                options.lineJoin === 'bevel' || options.lineJoin === 'miter'
                    ? options.lineJoin
                    : 'round';
            ctx.stroke();
        }
    }

    /**
     * Override of Leaflet's `Canvas._destroyContainer` to drop context-bound `CanvasPattern`
     * references and shared pattern maps before tearing down the canvas element.
     */
    protected _destroyContainer(): void {
        this.clearPatterns();
        const proto = leaflet.Canvas
            .prototype as unknown as LeafletCanvasInternals;
        proto._destroyContainer?.call(this);
    }

    /**
     * Resolve any {@link ResolvedPatternConfig} attached directly on `options._mvPattern`
     * or registered under `options.fillColor`.
     * @param options Path options of the layer being painted.
     * @returns Resolved pattern config, or `null` for flat-colored paths.
     */
    private resolveLayerPattern(
        options: CartographicPathOptions,
    ): ResolvedPatternConfig | null {
        if (options._mvPattern) {
            return options._mvPattern;
        }
        if (typeof options.fillColor === 'string' && options.fillColor) {
            return this.getPatternConfig(options.fillColor) ?? null;
        }
        return null;
    }

    /**
     * Fetch or construct a Retina-scaled `CanvasPattern` for `config` bound to `ctx`.
     * @param ctx Active Canvas2D context.
     * @param config Resolved pattern parameters.
     * @returns Cached `CanvasPattern`, or `null` if unavailable.
     */
    private getOrCreateCanvasPattern(
        ctx: CanvasRenderingContext2D,
        config: ResolvedPatternConfig,
    ): CanvasPattern | null {
        if (this.cachedCtx !== ctx) {
            this.patternCache.clear();
            this.cachedCtx = ctx;
        }

        const containerEl = (this as unknown as LeafletCanvasInternals)
            ._container;
        const doc =
            containerEl?.ownerDocument ??
            (typeof activeDocument !== 'undefined'
                ? activeDocument
                : typeof window !== 'undefined'
                  ? window.document
                  : undefined);
        const dpr = resolveDevicePixelRatio(doc?.defaultView);
        const patternId = buildPatternId(config, this.scopePrefix);
        const cacheKey = `${patternId}@${dpr}`;
        if (this.patternCache.has(cacheKey)) {
            return this.patternCache.get(cacheKey) ?? null;
        }

        if (typeof ctx.createPattern !== 'function') {
            this.patternCache.set(cacheKey, null);
            return null;
        }

        const tile = buildCanvasPatternTile(config, dpr, doc);
        if (!tile) {
            this.patternCache.set(cacheKey, null);
            return null;
        }

        let pattern: CanvasPattern | null;
        try {
            pattern = ctx.createPattern(tile, 'repeat');
        } catch {
            pattern = null;
        }

        if (!pattern) {
            this.patternCache.set(cacheKey, null);
            return null;
        }

        if (dpr > 1 && !applyPatternRetinaTransform(pattern, dpr)) {
            // Environment lacks CanvasPattern.setTransform; rebuild tile at 1x so spacing stays accurate
            const tile1x = buildCanvasPatternTile(config, 1, doc);
            if (tile1x) {
                try {
                    pattern = ctx.createPattern(tile1x, 'repeat') ?? pattern;
                } catch {
                    // Keep original pattern if 1x recreation fails
                }
            }
        }

        this.patternCache.set(cacheKey, pattern);
        return pattern;
    }
}

/**
 * Provision ONE shared z-ordered {@link CartographicCanvasRenderer} (with `padding: 0.1`,
 * safe under iOS Safari's 16.7 MP canvas budget even on 13" iPad Pro) mounted in `mv-polygons`.
 *
 * Drawing is strictly ordered across all four cartography tiers (`polygons -> fov -> lines ->
 * geojson-points`) while pointer hit-testing runs top-down (`points -> lines -> fov -> polygons`)
 * on the same canvas so lower geometries remain clickable wherever unobstructed.
 * @param map Active Leaflet map instance.
 * @param options Optional shared pattern scope/registry configuration.
 * @returns Configured shared {@link CartographicCanvasRenderer}.
 */
export function createCartographicCanvasRenderer(
    map: leaflet.Map,
    options: {
        scopePrefix?: string;
        sharedPatterns?: Map<string, ResolvedPatternConfig>;
    } = {},
): CartographicCanvasRenderer {
    const sharedPatterns =
        options.sharedPatterns ?? new Map<string, ResolvedPatternConfig>();
    const paneName = CARTOGRAPHY_PANES.POLYGONS;
    if (
        typeof map.getPane === 'function' &&
        !map.getPane(paneName) &&
        typeof map.createPane === 'function'
    ) {
        const paneEl = map.createPane(paneName);
        const zIndex = CARTOGRAPHY_PANE_ZINDEX[paneName];
        if (paneEl && typeof zIndex === 'number') {
            paneEl.style.setProperty('z-index', String(zIndex));
        }
    }
    const renderer = new CartographicCanvasRenderer({
        pane: paneName,
        padding: CANVAS_RENDERER_PADDING,
        tolerance: 4,
        scopePrefix: options.scopePrefix,
        sharedPatterns,
    });
    const mapWithPaneRenderers = map as unknown as LeafletMapWithPaneRenderers;
    if (!mapWithPaneRenderers._paneRenderers) {
        mapWithPaneRenderers._paneRenderers = {};
    }
    mapWithPaneRenderers._paneRenderers[CARTOGRAPHY_PANES.POLYGONS] = renderer;
    mapWithPaneRenderers._paneRenderers[CARTOGRAPHY_PANES.FOV] = renderer;
    mapWithPaneRenderers._paneRenderers[CARTOGRAPHY_PANES.LINES] = renderer;
    mapWithPaneRenderers._paneRenderers[CARTOGRAPHY_PANES.GEOJSON_POINTS] =
        renderer;
    return renderer;
}

/**
 * Provision the cartography pane renderer map backed by ONE shared z-ordered
 * {@link CartographicCanvasRenderer} (`padding: 0.1`) so stacked panes never swallow lower
 * canvas mouse events and mobile canvas memory stays within iOS Safari's 16.7 MP budget.
 * @param map Active Leaflet map instance.
 * @param options Optional shared pattern scope/registry configuration.
 * @returns Map of the four cartography pane keys pointing to the shared {@link CartographicCanvasRenderer}.
 */
export function createPaneCanvasRenderers(
    map: leaflet.Map,
    options: {
        scopePrefix?: string;
        sharedPatterns?: Map<string, ResolvedPatternConfig>;
    } = {},
): PaneCanvasRenderers {
    const shared = createCartographicCanvasRenderer(map, options);
    return {
        [CARTOGRAPHY_PANES.POLYGONS]: shared,
        [CARTOGRAPHY_PANES.FOV]: shared,
        [CARTOGRAPHY_PANES.LINES]: shared,
        [CARTOGRAPHY_PANES.GEOJSON_POINTS]: shared,
    };
}

/**
 * Compute an adaptive Leaflet `smoothFactor` (Douglas-Peucker simplification tolerance in px)
 * based on total GeoJSON vertex count so dense cadastral/contour datasets pan smoothly without
 * visible distortion on sparse features.
 * @param vertexCount Total number of coordinate vertices in the GeoJSON layer.
 * @returns Recommended `smoothFactor` (`1.0`, `1.5`, `2.2`, or `3.0`).
 */
export function computeAdaptiveSmoothFactor(vertexCount: number): number {
    if (!Number.isFinite(vertexCount) || vertexCount <= 5_000) {
        return 1.0;
    }
    if (vertexCount <= 25_000) {
        return 1.5;
    }
    if (vertexCount <= 75_000) {
        return 2.2;
    }
    return 3.0;
}

/**
 * Iteratively count coordinate vertices inside a single GeoJSON `Geometry` object
 * (including arbitrarily deep `GeometryCollection` trees) without risking call-stack overflow.
 * @param geometry GeoJSON geometry to traverse.
 * @returns Total vertex count.
 */
export function countGeometryVertices(
    geometry: Geometry | null | undefined,
): number {
    if (!geometry || typeof geometry !== 'object') return 0;
    let total = 0;
    const stack: Geometry[] = [geometry];
    const visited = new Set<object>();

    while (stack.length > 0) {
        const current = stack.pop();
        if (!current || typeof current !== 'object' || visited.has(current)) {
            continue;
        }
        visited.add(current);

        switch (current.type) {
            case 'Point':
                if (
                    Array.isArray(current.coordinates) &&
                    current.coordinates.length >= 2
                ) {
                    total += 1;
                }
                break;
            case 'MultiPoint':
            case 'LineString':
                if (Array.isArray(current.coordinates)) {
                    total += current.coordinates.length;
                }
                break;
            case 'MultiLineString':
            case 'Polygon':
                if (Array.isArray(current.coordinates)) {
                    for (const part of current.coordinates) {
                        if (Array.isArray(part)) total += part.length;
                    }
                }
                break;
            case 'MultiPolygon':
                if (Array.isArray(current.coordinates)) {
                    for (const poly of current.coordinates) {
                        if (!Array.isArray(poly)) continue;
                        for (const ring of poly) {
                            if (Array.isArray(ring)) total += ring.length;
                        }
                    }
                }
                break;
            case 'GeometryCollection':
                if (Array.isArray(current.geometries)) {
                    for (let i = current.geometries.length - 1; i >= 0; i--) {
                        const child = current.geometries[i];
                        if (child && typeof child === 'object') {
                            stack.push(child);
                        }
                    }
                }
                break;
            default:
                break;
        }
    }
    return total;
}

/**
 * Count the total number of coordinate vertices across any GeoJSON `FeatureCollection`,
 * `Feature`, or bare `Geometry` object.
 * @param geojson Source GeoJSON object.
 * @returns Total vertex count (`0` for null/empty/malformed inputs).
 */
export function countGeoJsonVertices(
    geojson: GeoJSON | null | undefined,
): number {
    if (!geojson || typeof geojson !== 'object') return 0;
    if (geojson.type === 'FeatureCollection') {
        if (!Array.isArray(geojson.features)) return 0;
        let total = 0;
        for (const feature of geojson.features) {
            if (feature && feature.geometry) {
                total += countGeometryVertices(feature.geometry);
            }
        }
        return total;
    }
    if (geojson.type === 'Feature') {
        return countGeometryVertices(geojson.geometry);
    }
    return countGeometryVertices(geojson);
}
