/**
 * @module engine/interactionController
 *
 * Pure-WebGL GPU hit-testing, cursor choreography, Popper virtual-element
 * anchoring, XSS-safe cluster hover tooltips, and accessible keyboard
 * shortcuts for Map View's MapLibre GL v5 engine.
 *
 * @remarks
 * Key behavioral guarantees:
 * - **Zero Leaflet dependencies**: operates strictly over {@link MapEngine}
 *   (or any structural {@link InteractionMapEngineLike}).
 * - **rAF-Coalesced Top-Down Hit Testing**: coalesces bursty `pointermove` and
 *   `mousemove` events down to at most one `queryRenderedFeatures()` call per
 *   animation frame, filtering to currently mounted layers (`rawMap.getLayer`)
 *   and classifying strictly in top-down priority order:
 *   `edit-handle (vertex > midpoint) > special-pin > cluster > marker > geojson-feature > none`.
 * - **Detachment-Safe Popout-Window Cleanup**: resolves `Document`, `Window`,
 *   `DOMRect`, and `requestAnimationFrame` exclusively via `containerEl.ownerDocument`,
 *   pins the scheduling `Window` in `pendingHoverRafWin` so `cancelAnimationFrame`
 *   targets the exact originating popout realm even if the container has already been
 *   detached, and uses a realm-safe structural `isMouseEventLike` check (numeric
 *   `clientX`/`clientY`) instead of `instanceof MouseEvent` (which returns `false`
 *   for events dispatched inside Obsidian popout windows).
 * - **Instant `mouseleave` / `mouseout` Dismissal**: immediately cancels any pending
 *   hover rAF, increments `hoverRequestSeq` to drop in-flight async cluster previews,
 *   hides the tooltip, resets hover state to `none`, and fires `onHoverChange` /
 *   `onCanvasLeave` with zero legacy polling timers.
 * - **XSS-Safe Tooltips**: renders cluster hover summaries strictly via DOM
 *   nodes and `textContent` (zero `innerHTML`) with regex-validated dot colors.
 */

import type { VirtualElement } from '@popperjs/core';
import type {
    MapGeoJSONFeature,
    PointLike,
    QueryRenderedFeaturesOptions,
} from 'maplibre-gl';
import type {
    CameraAnimationOptions,
    EngineCameraOptions,
    MapEngineEventHandler,
    MapLibreEngineInstanceLike,
} from 'src/engine/mapEngine';
import { GeoLatLng, type GeoPoint2D, type LatLngInput } from 'src/geo/latLng';

/** Default pixel pan distance for arrow-key navigation. */
export const KEYBOARD_PAN_STEP_PX = 80;

/** Accelerated pixel pan distance for `Shift+Arrow` navigation. */
export const KEYBOARD_PAN_SHIFT_STEP_PX = 240;

/** Maximum number of individual pin titles previewed inside the cluster hover pill. */
export const MAX_CLUSTER_TOOLTIP_ITEMS = 3;

/**
 * Layer ID groups partitioned by top-down interaction priority.
 */
export interface HitLayerGroups {
    /** Interactive vertex and midpoint handles during draw/edit mode (highest priority). */
    editHandle: string[];
    /** Special transient pins such as highlights, search results, or live GPS pins. */
    specialPin: string[];
    /** GPU-rendered marker cluster circles and count badges. */
    cluster: string[];
    /** Unclustered individual vault note / file markers. */
    marker: string[];
    /** GeoJSON overlay points, lines, polygons, and camera FOV wedges. */
    geojson: string[];
}

/**
 * Default top-down GPU hit-test layer ID groups for Map View's Pure-WebGL stack.
 */
export const DEFAULT_HIT_LAYER_GROUPS: Readonly<HitLayerGroups> = {
    editHandle: ['mv-edit-vertices', 'mv-edit-midpoints'],
    specialPin: [
        'mv-pindrop-pin',
        'mv-special-pins',
        'mv-gps-dot',
        'mv-highlight-pin',
        'mv-realtime-location',
    ],
    cluster: [
        'mv-markers-clusters',
        'mv-clusters',
        'mv-clusters-circle',
        'mv-clusters-count',
    ],
    marker: [
        'mv-markers-unclustered',
        'mv-markers-labels',
        'mv-markers',
        'mv-markers-icons',
    ],
    geojson: [
        'mv-geo-points-symbols',
        'mv-geo-points-circles',
        'mv-geo-edge-labels',
        'mv-geo-lines-solid',
        'mv-geo-lines-dashed',
        'mv-geo-lines-dotted',
        'mv-geo-lines-dash-dot',
        'mv-geo-lines-long-dash',
        'mv-geo-lines-rail-ticks',
        'mv-geo-fov-outline',
        'mv-geo-fov-fill',
        'mv-geo-polys-outline',
        'mv-geo-polys-outline-dashed',
        'mv-geo-polys-outline-dotted',
        'mv-geo-polys-outline-dash-dot',
        'mv-geo-polys-outline-long-dash',
        'mv-geo-polys-outline-rail-ticks',
        'mv-geo-polys-fill',
        'mv-geojson-points',
        'mv-geojson-lines',
        'mv-geojson-fills',
        'mv-geojson-fov',
    ],
};

/**
 * Strict top-down classified hit-test result emitted by {@link InteractionController}.
 */
export type HitTarget =
    | { kind: 'edit-handle'; handleIndex: number; isMidpoint: boolean }
    | { kind: 'special-pin'; role: string; pinId?: string }
    | {
          kind: 'cluster';
          clusterId: number;
          pointCount: number;
          coord: GeoLatLng;
      }
    | { kind: 'marker'; markerId: string; coord: GeoLatLng }
    | {
          kind: 'geojson-feature';
          featureKey: string;
          layerId: string;
          coord: GeoLatLng;
      }
    | { kind: 'none'; coord: GeoLatLng };

/**
 * Pointer metadata accompanying click, hover, double-click, and contextmenu callbacks.
 */
export interface InteractionEventMeta {
    /** Container-relative CSS pixel coordinate of the pointer. */
    point: GeoPoint2D;
    /** Unprojected WGS84 coordinate at the pointer. */
    coord: GeoLatLng;
    /** Optional originating DOM event (mouse, pointer, or touch). */
    originalEvent?: Event;
}

/**
 * Single pin entry displayed inside the non-blocking cluster hover tooltip.
 */
export interface ClusterHoverPreviewItem {
    /** Human-readable pin title (rendered strictly via `textContent`). */
    title: string;
    /** Optional CSS accent color for the leading status dot (validated before application). */
    color?: string;
}

/**
 * Summary data rendered inside the non-blocking cluster hover pill.
 */
export interface ClusterHoverPreview {
    /** Total number of pins inside the hovered cluster. */
    count: number;
    /** Up to 3 representative pin titles and optional dot colors. */
    items: ClusterHoverPreviewItem[];
}

/**
 * Structural subset of {@link MapEngine} consumed by {@link InteractionController}
 * and {@link createMapVirtualAnchor}.
 */
export interface InteractionMapEngineLike {
    /** Return the DOM container element hosting the WebGL map. */
    getContainerElement(): HTMLElement | null;
    /** Subscribe to a MapLibre map event. */
    on(event: string, fn: MapEngineEventHandler): void;
    /** Unsubscribe from a MapLibre map event. */
    off(event: string, fn: MapEngineEventHandler): void;
    /** Project a geographic coordinate to container CSS pixels. */
    project(latLng: LatLngInput): GeoPoint2D;
    /** Unproject a container CSS pixel coordinate to WGS84. */
    unproject(pt: GeoPoint2D | [number, number]): GeoLatLng;
    /** Query rendered GPU features at a point or bounding box. */
    queryRenderedFeatures(
        pointOrBox?: PointLike | [PointLike, PointLike],
        opts?: QueryRenderedFeaturesOptions,
    ): MapGeoJSONFeature[];
    /** Return the current geographic map center. */
    getCenter(): GeoLatLng;
    /** Return the current canonical 256 px zoom level. */
    getZoom(): number;
    /** Increment canonical zoom level. */
    zoomIn(delta?: number, opts?: CameraAnimationOptions): void;
    /** Decrement canonical zoom level. */
    zoomOut(delta?: number, opts?: CameraAnimationOptions): void;
    /** Smoothly ease camera parameters. */
    easeTo(opts: EngineCameraOptions): void;
    /** Reset camera bearing and pitch to `0`. */
    resetNorthPitch(opts?: CameraAnimationOptions): void;
    /** Return whether interactive map navigation is locked. */
    isLocked(): boolean;
    /** Optional accessor for the underlying live MapLibre GL instance. */
    getRawMap?(): MapLibreEngineInstanceLike | null;
}

/**
 * Configuration options for {@link InteractionController}.
 */
export interface InteractionControllerOptions {
    /** Optional overrides for top-down hit-test layer ID groups. */
    hitLayers?: Partial<HitLayerGroups>;
    /** Invoked whenever the hovered {@link HitTarget} changes. */
    onHoverChange?: (
        next: HitTarget,
        prev: HitTarget,
        meta?: InteractionEventMeta,
    ) => void;
    /** Invoked on map canvas click with the highest-priority {@link HitTarget}. */
    onClick?: (target: HitTarget, meta: InteractionEventMeta) => void;
    /** Invoked on map canvas double-click with the highest-priority {@link HitTarget}. */
    onDoubleClick?: (target: HitTarget, meta: InteractionEventMeta) => void;
    /** Invoked on map canvas right-click / contextmenu with the highest-priority {@link HitTarget}. */
    onContextMenu?: (target: HitTarget, meta: InteractionEventMeta) => void;
    /** Invoked immediately when the pointer leaves the map canvas container, with optional viewport leave coordinates. */
    onCanvasLeave?: (leavePoint?: GeoPoint2D | null) => void;
    /** Invoked when the `/` shortcut requests focusing the search input. */
    onSearchFocus?: () => void;
    /** Invoked when the `l` / `L` shortcut toggles the map legend. */
    onLegendToggle?: () => void;
    /** Invoked when `Escape` dismisses active popups, pickers, tooltips, or draw mode. */
    onDismiss?: () => void;
    /**
     * Optional resolver providing cluster preview items when a cluster is hovered.
     * Supports both synchronous and asynchronous resolution (guards against stale
     * async responses after the pointer moves away).
     */
    resolveClusterPreview?: (
        clusterId: number,
        pointCount: number,
    ) => ClusterHoverPreview | null | Promise<ClusterHoverPreview | null>;
    /** Whether to ensure `tabindex="0"` on the container so keyboard shortcuts work (default `true`). */
    manageTabIndex?: boolean;
    /** Optional custom pan duration in milliseconds for arrow-key navigation (default `140`). */
    keyboardPanDurationMs?: number;
}

interface MapPointerEventLike {
    point?: { x: number; y: number };
    lngLat?: { lng: number; lat: number };
    originalEvent?: Event;
}

const SAFE_CSS_COLOR_RE =
    /^(#[0-9a-fA-F]{3,8}|(rgb|rgba|hsl|hsla)\([0-9.,\s%/+-]+\)|var\(--[a-zA-Z0-9_-]+\)|[a-zA-Z]{3,24})$/;

/**
 * Validate a CSS color string before setting it as a tooltip dot background color.
 * Rejects semicolons, quotes, `url(...)`, or arbitrary declarations.
 * @param color Candidate CSS color value.
 * @returns Trimmed safe CSS color string, or `null` when invalid.
 */
function sanitizeDotColor(color: string | undefined): string | null {
    if (typeof color !== 'string') return null;
    const trimmed = color.trim();
    if (!trimmed || trimmed.length > 64) return null;
    return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : null;
}

/**
 * Construct a `DOMRect` in a popout-window-safe and JSDOM-safe manner.
 * @param doc Owning document of the map container.
 * @param x Horizontal viewport coordinate in CSS pixels.
 * @param y Vertical viewport coordinate in CSS pixels.
 * @param width Rect width in CSS pixels (default `0`).
 * @param height Rect height in CSS pixels (default `0`).
 * @returns `DOMRect`-compatible rectangle object.
 */
function createSafeDomRect(
    doc: Document | null | undefined,
    x: number,
    y: number,
    width: number = 0,
    height: number = 0,
): DOMRect {
    const win = doc?.defaultView;
    const DomRectCtor =
        win?.DOMRect ?? (typeof DOMRect !== 'undefined' ? DOMRect : undefined);
    if (typeof DomRectCtor === 'function') {
        return new DomRectCtor(x, y, width, height);
    }
    return {
        x,
        y,
        width,
        height,
        top: y,
        right: x + width,
        bottom: y + height,
        left: x,
        toJSON() {
            return {
                x,
                y,
                width,
                height,
                top: y,
                right: x + width,
                bottom: y + height,
                left: x,
            };
        },
    };
}

/**
 * Create a popout-safe HTML element in `doc`, preferring Obsidian's `doc.win.createEl`
 * when present and falling back to `doc.createElement`.
 * @param doc Owning `Document`.
 * @param tag HTML tag name.
 * @returns Newly created HTML element.
 */
function createDocElement<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
): HTMLElementTagNameMap[K] {
    const obsidianDoc = doc as Document & {
        win?: { createEl?: (tagName: K) => HTMLElementTagNameMap[K] };
    };
    if (typeof obsidianDoc.win?.createEl === 'function') {
        return obsidianDoc.win.createEl(tag);
    }
    return doc.createElement(tag);
}

/**
 * Check whether an event target or focused element is an editable text input
 * that must not have map keyboard shortcuts intercepted.
 * @param target Event target or active element.
 * @returns `true` if keyboard shortcuts should be ignored for this target.
 */
function isEditableTarget(target: EventTarget | null): boolean {
    if (!target || typeof target !== 'object') return false;
    const el = target as HTMLElement;
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return true;
    }
    if (el.isContentEditable) {
        return true;
    }
    if (
        typeof el.getAttribute === 'function' &&
        (el.getAttribute('contenteditable') === '' ||
            el.getAttribute('contenteditable') === 'true')
    ) {
        return true;
    }
    return false;
}

/**
 * Extract a finite coordinate from a GeoJSON `Point` geometry, falling back to
 * `fallbackCoord` for non-Point geometries or malformed coordinates.
 * @param feature Queried MapLibre GeoJSON feature.
 * @param fallbackCoord Unprojected pointer coordinate fallback.
 * @returns Resolved {@link GeoLatLng}.
 */
function resolveFeatureCoord(
    feature: MapGeoJSONFeature,
    fallbackCoord: GeoLatLng,
): GeoLatLng {
    const geom = feature.geometry;
    if (
        geom &&
        geom.type === 'Point' &&
        Array.isArray(geom.coordinates) &&
        geom.coordinates.length >= 2
    ) {
        const lng = geom.coordinates[0];
        const lat = geom.coordinates[1];
        if (
            typeof lat === 'number' &&
            typeof lng === 'number' &&
            Number.isFinite(lat) &&
            Number.isFinite(lng)
        ) {
            return new GeoLatLng(lat, lng);
        }
    }
    return fallbackCoord.clone();
}

/**
 * Read a numeric value from a candidate property or feature ID.
 * @param raw Candidate property value.
 * @param fallback Default numeric value when unparseable.
 * @returns Finite number.
 */
function readNumber(raw: unknown, fallback: number): number {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return raw;
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = Number(raw);
        if (Number.isFinite(parsed)) {
            return parsed;
        }
    }
    return fallback;
}

/**
 * Read a non-empty string value from a candidate property or feature ID.
 * @param raw Candidate property value.
 * @returns Non-empty string, or `null` when unavailable.
 */
function readString(raw: unknown): string | null {
    if (typeof raw === 'string' && raw.length > 0) {
        return raw;
    }
    if (typeof raw === 'number' && Number.isFinite(raw)) {
        return String(raw);
    }
    return null;
}

/**
 * Compare two {@link HitTarget} values for semantic equality so `onHoverChange`
 * only fires on real target transitions.
 * @param a First hit target.
 * @param b Second hit target.
 * @returns `true` if both targets represent the same interactive entity.
 */
export function areHitTargetsEqual(a: HitTarget, b: HitTarget): boolean {
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
        case 'none':
            return true;
        case 'edit-handle':
            return (
                b.kind === 'edit-handle' &&
                a.handleIndex === b.handleIndex &&
                a.isMidpoint === b.isMidpoint
            );
        case 'special-pin':
            return (
                b.kind === 'special-pin' &&
                a.role === b.role &&
                a.pinId === b.pinId
            );
        case 'cluster':
            return (
                b.kind === 'cluster' &&
                a.clusterId === b.clusterId &&
                a.pointCount === b.pointCount
            );
        case 'marker':
            return b.kind === 'marker' && a.markerId === b.markerId;
        case 'geojson-feature':
            return (
                b.kind === 'geojson-feature' &&
                a.featureKey === b.featureKey &&
                a.layerId === b.layerId
            );
    }
}

/**
 * Classify a raw array of rendered MapLibre features into a single
 * highest-priority {@link HitTarget} following strict top-down precedence:
 * `edit-handle > special-pin > cluster > marker > geojson-feature > none`.
 *
 * @param features Rendered features returned by `queryRenderedFeatures`.
 * @param fallbackCoord Unprojected pointer coordinate used when a hit lacks point geometry or hits nothing.
 * @param groups Layer ID priority groups used to classify features.
 * @returns Highest-priority classified {@link HitTarget}.
 */
export function classifyHitFeatures(
    features: readonly MapGeoJSONFeature[],
    fallbackCoord: GeoLatLng,
    groups: Readonly<HitLayerGroups> = DEFAULT_HIT_LAYER_GROUPS,
): HitTarget {
    if (!features || features.length === 0) {
        return { kind: 'none', coord: fallbackCoord.clone() };
    }

    const editSet = new Set(groups.editHandle);
    const specialSet = new Set(groups.specialPin);
    const clusterSet = new Set(groups.cluster);
    const markerSet = new Set(groups.marker);
    const geojsonSet = new Set(groups.geojson);

    let bestRank = Number.POSITIVE_INFINITY;
    let bestTarget: HitTarget = { kind: 'none', coord: fallbackCoord.clone() };

    for (const feature of features) {
        const layerId = feature.layer?.id ?? '';
        const props = (feature.properties ?? {}) as Record<string, unknown>;

        // Priority 0: Edit handle (vertex beats midpoint when overlapping)
        if (
            editSet.has(layerId) ||
            props.mvEditRole === 'vertex' ||
            props.mvEditRole === 'midpoint' ||
            typeof props.handleIndex === 'number'
        ) {
            const handleIndex = readNumber(
                props.handleIndex ?? props.index ?? feature.id,
                0,
            );
            const isMidpoint = Boolean(
                props.isMidpoint === true ||
                props.mvEditRole === 'midpoint' ||
                layerId.includes('midpoint'),
            );
            if (!isMidpoint) {
                return { kind: 'edit-handle', handleIndex, isMidpoint: false };
            }
            const midpointRank = 0.5;
            if (midpointRank < bestRank) {
                bestRank = midpointRank;
                bestTarget = {
                    kind: 'edit-handle',
                    handleIndex,
                    isMidpoint: true,
                };
            }
            continue;
        }

        // Priority 1: Special transient pin
        if (
            specialSet.has(layerId) ||
            typeof props._mvKind === 'string' ||
            typeof props.specialRole === 'string' ||
            props._mvSpecialPinId !== undefined
        ) {
            const rank = 1;
            if (rank < bestRank) {
                bestRank = rank;
                const role =
                    readString(
                        props._mvKind ??
                            props.specialRole ??
                            props.role ??
                            props.kind,
                    ) ??
                    (layerId || 'special');
                const pinId = readString(props._mvSpecialPinId);
                bestTarget = pinId
                    ? { kind: 'special-pin', role, pinId }
                    : { kind: 'special-pin', role };
            }
            continue;
        }

        // Priority 2: Marker cluster
        if (
            clusterSet.has(layerId) ||
            props.cluster === true ||
            props.cluster_id !== undefined ||
            props.clusterId !== undefined
        ) {
            const rank = 2;
            if (rank < bestRank) {
                bestRank = rank;
                const clusterId = readNumber(
                    props.cluster_id ?? props.clusterId ?? feature.id,
                    0,
                );
                const pointCount = readNumber(
                    props.point_count ?? props.pointCount,
                    0,
                );
                const coord = resolveFeatureCoord(feature, fallbackCoord);
                bestTarget = {
                    kind: 'cluster',
                    clusterId,
                    pointCount,
                    coord,
                };
            }
            continue;
        }

        // Priority 3: Unclustered marker
        if (
            markerSet.has(layerId) ||
            props.markerId !== undefined ||
            props.marker_id !== undefined ||
            props._mvId !== undefined
        ) {
            const rank = 3;
            if (rank < bestRank) {
                bestRank = rank;
                const markerId =
                    readString(
                        props.markerId ??
                            props.marker_id ??
                            props._mvId ??
                            props.id ??
                            feature.id,
                    ) ?? '';
                const coord = resolveFeatureCoord(feature, fallbackCoord);
                bestTarget = {
                    kind: 'marker',
                    markerId,
                    coord,
                };
            }
            continue;
        }

        // Priority 4: GeoJSON overlay feature
        if (
            geojsonSet.has(layerId) ||
            props.featureKey !== undefined ||
            props.feature_key !== undefined ||
            props._mvKey !== undefined ||
            layerId.length > 0
        ) {
            const rank = 4;
            if (rank < bestRank) {
                bestRank = rank;
                const featureKey =
                    readString(
                        props.featureKey ??
                            props.feature_key ??
                            props._mvKey ??
                            props.id ??
                            feature.id,
                    ) ?? '';
                const coord =
                    feature.geometry?.type === 'Point'
                        ? resolveFeatureCoord(feature, fallbackCoord)
                        : fallbackCoord.clone();
                bestTarget = {
                    kind: 'geojson-feature',
                    featureKey,
                    layerId,
                    coord,
                };
            }
        }
    }

    return bestTarget;
}

/**
 * Optional CSS-pixel sprite footprint around a projected coordinate used by
 * {@link createMapVirtualAnchor} so Popper v2 hover/click popups clear the full
 * pin body or center-anchored badge regardless of placement direction.
 */
export interface VirtualAnchorBounds {
    /** CSS pixels extending above the projected anchor coordinate (`>= 0`). */
    topPx?: number;
    /** CSS pixels extending below the projected anchor coordinate (`>= 0`). */
    bottomPx?: number;
    /** CSS horizontal half-width around the projected anchor coordinate (`>= 0`). */
    halfWidthPx?: number;
}

/**
 * Compute sprite-clearance {@link VirtualAnchorBounds} from a point marker's
 * shape, badge presence, size, or GeoJSON geometry type so Popper v2 popups
 * clear `'bottom'`-anchored teardrops (`~46–52 px`) and `'center'`-anchored
 * floating `'emoji'` / geometric markers (`~18–21 px`) without obscuring pins
 * or stealing hover pointer events.
 * @param options Marker shape, badge, size, and geometry metadata.
 * @returns Normalized {@link VirtualAnchorBounds}.
 */
export function resolvePinPopupAnchorBounds(options: {
    shape?: string;
    hasBadges?: boolean;
    sizePx?: number;
    geometryType?: string;
}): VirtualAnchorBounds {
    const geomType = options.geometryType;
    if (
        geomType === 'LineString' ||
        geomType === 'MultiLineString' ||
        geomType === 'Polygon' ||
        geomType === 'MultiPolygon'
    ) {
        return { topPx: 0, bottomPx: 0, halfWidthPx: 0 };
    }
    const shape =
        typeof options.shape === 'string'
            ? options.shape.trim().toLowerCase()
            : '';
    const hasBadges = Boolean(options.hasBadges);
    const sizePx =
        typeof options.sizePx === 'number' && Number.isFinite(options.sizePx)
            ? options.sizePx
            : undefined;

    if (shape === 'emoji') {
        const half = sizePx ? Math.ceil(sizePx / 2) : hasBadges ? 21 : 18;
        return { topPx: half, bottomPx: half, halfWidthPx: half };
    }
    if (shape === 'simple-circle') {
        const half = hasBadges ? 22 : 19;
        return { topPx: half, bottomPx: half, halfWidthPx: half };
    }
    if (shape === 'emoji-pin') {
        const w = sizePx ?? (hasBadges ? 44 : 36);
        const h = sizePx ? Math.round(sizePx * (46 / 36)) : hasBadges ? 52 : 46;
        return { topPx: h, bottomPx: 0, halfWidthPx: Math.ceil(w / 2) };
    }
    if (shape === 'pin') {
        const w = sizePx ?? 24;
        return {
            topPx: Math.round(w * 1.25),
            bottomPx: 0,
            halfWidthPx: Math.ceil(w / 2),
        };
    }
    if (shape === 'dot') {
        const half = Math.max(6, Math.round(sizePx ?? 6));
        return { topPx: half, bottomPx: half, halfWidthPx: half };
    }
    if (sizePx !== undefined) {
        const half = Math.ceil(sizePx / 2);
        return { topPx: half, bottomPx: half, halfWidthPx: half };
    }
    return { topPx: 52, bottomPx: 0, halfWidthPx: 22 };
}

/**
 * Create a Popper v2 `VirtualElement` anchored dynamically to geographic
 * coordinate `coord` on `mapEngine`.
 *
 * Every invocation of `getBoundingClientRect()` re-projects `coord` via
 * `mapEngine.project(coord)` and offsets it by `containerEl.getBoundingClientRect()`
 * so `MarkerPopup`, `ClusterPickerPopup`, and tooltips track smoothly across pan,
 * zoom, resize, and popout windows.
 *
 * @param mapEngine Active {@link MapEngine} (or structural equivalent).
 * @param coord Target geographic coordinate to anchor to.
 * @param bounds Optional CSS-pixel sprite footprint around `coord` for Popper clearance.
 * @returns Popper-compatible `VirtualElement`.
 */
export function createMapVirtualAnchor(
    mapEngine: Pick<
        InteractionMapEngineLike,
        'project' | 'getContainerElement'
    >,
    coord: LatLngInput,
    bounds?: VirtualAnchorBounds,
): VirtualElement {
    const geo = GeoLatLng.from(coord);
    const containerEl = mapEngine.getContainerElement();
    const topPx = Math.max(
        0,
        typeof bounds?.topPx === 'number' && Number.isFinite(bounds.topPx)
            ? bounds.topPx
            : 0,
    );
    const bottomPx = Math.max(
        0,
        typeof bounds?.bottomPx === 'number' && Number.isFinite(bounds.bottomPx)
            ? bounds.bottomPx
            : 0,
    );
    const halfWidthPx = Math.max(
        0,
        typeof bounds?.halfWidthPx === 'number' &&
            Number.isFinite(bounds.halfWidthPx)
            ? bounds.halfWidthPx
            : 0,
    );

    const anchor: VirtualElement = {
        getBoundingClientRect(): DOMRect {
            const container = mapEngine.getContainerElement();
            const doc = container?.ownerDocument;
            const projected = mapEngine.project(geo);
            const containerRect = container?.getBoundingClientRect();
            const originX = containerRect ? containerRect.left : 0;
            const originY = containerRect ? containerRect.top : 0;
            return createSafeDomRect(
                doc,
                originX + projected.x - halfWidthPx,
                originY + projected.y - topPx,
                halfWidthPx * 2,
                topPx + bottomPx,
            );
        },
        ...(containerEl ? { contextElement: containerEl } : {}),
    };

    return anchor;
}

/**
 * Pure-WebGL interaction orchestrator uniting rAF-throttled GPU hit-testing,
 * cursor state management, XSS-safe cluster hover tooltips, and accessible
 * keyboard navigation on top of {@link MapEngine}.
 *
 * @remarks
 * Attaches passive `pointermove`, `mouseleave`, and `keydown` listeners to the
 * map container alongside MapLibre `mousemove`, `click`, `dblclick`, `contextmenu`,
 * `mouseout`, `movestart`, `dragstart`, and `dragend` events. Hover hit-tests are
 * coalesced per animation frame using `pendingHoverRafWin` so teardown cancels on
 * the originating popout `Window` even after DOM detachment. Event coordinate
 * extraction relies on structural `isMouseEventLike` checks rather than
 * `instanceof MouseEvent` so Obsidian popout windows work seamlessly.
 */
export class InteractionController {
    private readonly mapEngine: InteractionMapEngineLike;
    private readonly options: InteractionControllerOptions;
    private readonly containerEl: HTMLElement | null;

    private hitLayerGroups: HitLayerGroups;
    private currentHover: HitTarget;
    private drawMode = false;
    private dragging = false;
    private disposed = false;
    private canvasLeaveDispatched = false;

    private pendingHoverRafId: number | null = null;
    private pendingHoverRafWin: Window | null = null;
    private pendingHoverPoint: GeoPoint2D | null = null;
    private pendingHoverCoord: GeoLatLng | null = null;
    private pendingHoverEvent: Event | undefined = undefined;
    private hoverRequestSeq = 0;

    private tooltipEl: HTMLDivElement | null = null;
    private addedTabIndex = false;

    private readonly handleDomPointerEnter = (): void => {
        if (this.disposed) return;
        this.canvasLeaveDispatched = false;
    };

    private readonly handleDomPointerMove = (ev: MouseEvent): void => {
        if (this.disposed || !this.containerEl) return;
        this.canvasLeaveDispatched = false;
        const point = this.clientEventToContainerPoint(ev);
        this.scheduleHoverHitTest(point, undefined, ev);
    };

    private readonly handleMapMouseMove = (rawEvent: unknown): void => {
        if (this.disposed) return;
        this.canvasLeaveDispatched = false;
        const ev = rawEvent as MapPointerEventLike | undefined;
        if (!ev?.point) return;
        const coord =
            ev.lngLat &&
            Number.isFinite(ev.lngLat.lat) &&
            Number.isFinite(ev.lngLat.lng)
                ? new GeoLatLng(ev.lngLat.lat, ev.lngLat.lng)
                : undefined;
        this.scheduleHoverHitTest(
            { x: ev.point.x, y: ev.point.y },
            coord,
            ev.originalEvent,
        );
    };

    private readonly handleMapClick = (rawEvent: unknown): void => {
        if (this.disposed) return;
        this.hideClusterHoverTooltip();
        const meta = this.extractMapEventMeta(rawEvent);
        const target = this.hitTestAtPoint(meta.point, meta.coord);
        this.options.onClick?.(target, meta);
    };

    private readonly handleMapDoubleClick = (rawEvent: unknown): void => {
        if (this.disposed) return;
        this.hideClusterHoverTooltip();
        const meta = this.extractMapEventMeta(rawEvent);
        const target = this.hitTestAtPoint(meta.point, meta.coord);
        this.options.onDoubleClick?.(target, meta);
    };

    private readonly handleMapContextMenu = (rawEvent: unknown): void => {
        if (this.disposed) return;
        this.hideClusterHoverTooltip();
        const meta = this.extractMapEventMeta(rawEvent);
        const target = this.hitTestAtPoint(meta.point, meta.coord);
        this.options.onContextMenu?.(target, meta);
    };

    private readonly handleCanvasLeave = (rawEvent?: unknown): void => {
        if (this.disposed || this.canvasLeaveDispatched) return;
        this.canvasLeaveDispatched = true;
        this.cancelPendingHoverRaf();
        this.hoverRequestSeq++;
        this.hideClusterHoverTooltip();

        let leavePoint: GeoPoint2D | null = null;
        let originalEvent: Event | undefined = undefined;
        let containerPoint: GeoPoint2D | undefined = undefined;
        let eventCoord: GeoLatLng | undefined = undefined;

        if (this.isMouseEventLike(rawEvent)) {
            originalEvent = rawEvent as unknown as Event;
            if (
                Number.isFinite(rawEvent.clientX) &&
                Number.isFinite(rawEvent.clientY)
            ) {
                leavePoint = { x: rawEvent.clientX, y: rawEvent.clientY };
                containerPoint = this.clientEventToContainerPoint(rawEvent);
            }
        } else if (rawEvent && typeof rawEvent === 'object') {
            const mapEv = rawEvent as MapPointerEventLike;
            originalEvent = mapEv.originalEvent;
            if (
                mapEv.point &&
                Number.isFinite(mapEv.point.x) &&
                Number.isFinite(mapEv.point.y)
            ) {
                containerPoint = { x: mapEv.point.x, y: mapEv.point.y };
            }
            if (
                mapEv.lngLat &&
                Number.isFinite(mapEv.lngLat.lat) &&
                Number.isFinite(mapEv.lngLat.lng)
            ) {
                eventCoord = new GeoLatLng(mapEv.lngLat.lat, mapEv.lngLat.lng);
            }
            if (
                this.isMouseEventLike(originalEvent) &&
                Number.isFinite(originalEvent.clientX) &&
                Number.isFinite(originalEvent.clientY)
            ) {
                leavePoint = {
                    x: originalEvent.clientX,
                    y: originalEvent.clientY,
                };
                if (!containerPoint) {
                    containerPoint =
                        this.clientEventToContainerPoint(originalEvent);
                }
            }
        }

        const prev = this.currentHover;
        const coord =
            eventCoord ??
            (containerPoint
                ? this.mapEngine.unproject(containerPoint)
                : this.mapEngine.getCenter());
        const next: HitTarget = {
            kind: 'none',
            coord,
        };
        this.currentHover = next;
        this.updateCursor(next);

        if (!areHitTargetsEqual(prev, next)) {
            const meta: InteractionEventMeta | undefined =
                containerPoint &&
                Number.isFinite(containerPoint.x) &&
                Number.isFinite(containerPoint.y)
                    ? {
                          point: containerPoint,
                          coord,
                          ...(originalEvent ? { originalEvent } : {}),
                      }
                    : undefined;
            this.options.onHoverChange?.(next, prev, meta);
        }
        this.options.onCanvasLeave?.(leavePoint);
    };

    private readonly handleMapMoveStart = (): void => {
        if (this.disposed) return;
        this.hideClusterHoverTooltip();
    };

    private readonly handleMapDragStart = (): void => {
        if (this.disposed) return;
        this.dragging = true;
        this.hideClusterHoverTooltip();
        this.updateCursor(this.currentHover);
    };

    private readonly handleMapDragEnd = (): void => {
        if (this.disposed) return;
        this.dragging = false;
        this.updateCursor(this.currentHover);
    };

    private readonly handleKeyDown = (ev: KeyboardEvent): void => {
        if (this.disposed || ev.defaultPrevented) return;
        if (ev.ctrlKey || ev.metaKey || ev.altKey) return;

        const ownerDoc = this.getOwnerDocument();
        if (
            isEditableTarget(ev.target) ||
            isEditableTarget(ownerDoc?.activeElement ?? null)
        ) {
            return;
        }

        const key = ev.key;
        const panDuration = this.options.keyboardPanDurationMs ?? 140;

        switch (key) {
            case '+':
            case '=': {
                ev.preventDefault();
                if (!this.mapEngine.isLocked()) {
                    this.mapEngine.zoomIn(1);
                }
                break;
            }
            case '-':
            case '_': {
                ev.preventDefault();
                if (!this.mapEngine.isLocked()) {
                    this.mapEngine.zoomOut(1);
                }
                break;
            }
            case 'ArrowUp':
            case 'ArrowDown':
            case 'ArrowLeft':
            case 'ArrowRight': {
                ev.preventDefault();
                if (this.mapEngine.isLocked()) break;
                const step = ev.shiftKey
                    ? KEYBOARD_PAN_SHIFT_STEP_PX
                    : KEYBOARD_PAN_STEP_PX;
                const dx =
                    key === 'ArrowRight'
                        ? step
                        : key === 'ArrowLeft'
                          ? -step
                          : 0;
                const dy =
                    key === 'ArrowDown' ? step : key === 'ArrowUp' ? -step : 0;
                this.panByPixels(dx, dy, panDuration);
                break;
            }
            case 'n':
            case 'N': {
                ev.preventDefault();
                if (!this.mapEngine.isLocked()) {
                    this.mapEngine.resetNorthPitch();
                }
                break;
            }
            case '/': {
                ev.preventDefault();
                this.options.onSearchFocus?.();
                break;
            }
            case 'l':
            case 'L': {
                ev.preventDefault();
                this.options.onLegendToggle?.();
                break;
            }
            case 'Escape': {
                ev.preventDefault();
                this.hideClusterHoverTooltip();
                this.options.onDismiss?.();
                break;
            }
            default:
                break;
        }
    };

    /**
     * Construct and attach a new {@link InteractionController} to `mapEngine`.
     * @param mapEngine Hosting {@link MapEngine} (or compatible mock).
     * @param options Event callbacks, layer group overrides, and accessibility options.
     */
    constructor(
        mapEngine: InteractionMapEngineLike,
        options: InteractionControllerOptions = {},
    ) {
        this.mapEngine = mapEngine;
        this.options = options;
        this.containerEl = mapEngine.getContainerElement();
        this.hitLayerGroups = {
            editHandle: [
                ...(options.hitLayers?.editHandle ??
                    DEFAULT_HIT_LAYER_GROUPS.editHandle),
            ],
            specialPin: [
                ...(options.hitLayers?.specialPin ??
                    DEFAULT_HIT_LAYER_GROUPS.specialPin),
            ],
            cluster: [
                ...(options.hitLayers?.cluster ??
                    DEFAULT_HIT_LAYER_GROUPS.cluster),
            ],
            marker: [
                ...(options.hitLayers?.marker ??
                    DEFAULT_HIT_LAYER_GROUPS.marker),
            ],
            geojson: [
                ...(options.hitLayers?.geojson ??
                    DEFAULT_HIT_LAYER_GROUPS.geojson),
            ],
        };
        this.currentHover = {
            kind: 'none',
            coord: mapEngine.getCenter(),
        };

        this.attachListeners();
        this.updateCursor(this.currentHover);
    }

    /**
     * Return the flattened, top-down priority-ordered array of layer IDs
     * queried on GPU hit-tests.
     * @returns Priority-ordered layer ID list.
     */
    public getOrderedHitLayers(): string[] {
        return [
            ...this.hitLayerGroups.editHandle,
            ...this.hitLayerGroups.specialPin,
            ...this.hitLayerGroups.cluster,
            ...this.hitLayerGroups.marker,
            ...this.hitLayerGroups.geojson,
        ];
    }

    /**
     * Update one or more hit-test layer ID groups at runtime (for example,
     * after dynamic GeoJSON or marker overlay registration).
     * @param groups Partial layer group overrides.
     */
    public setHitLayerGroups(groups: Partial<HitLayerGroups>): void {
        if (groups.editHandle) {
            this.hitLayerGroups.editHandle = [...groups.editHandle];
        }
        if (groups.specialPin) {
            this.hitLayerGroups.specialPin = [...groups.specialPin];
        }
        if (groups.cluster) {
            this.hitLayerGroups.cluster = [...groups.cluster];
        }
        if (groups.marker) {
            this.hitLayerGroups.marker = [...groups.marker];
        }
        if (groups.geojson) {
            this.hitLayerGroups.geojson = [...groups.geojson];
        }
    }

    /**
     * Toggle crosshair cursor mode while interactive geometry drawing is active.
     * @param active When `true`, displays `'crosshair'` over the map canvas.
     */
    public setDrawMode(active: boolean): void {
        this.drawMode = Boolean(active);
        if (this.drawMode) {
            this.hideClusterHoverTooltip();
        }
        this.updateCursor(this.currentHover);
    }

    /**
     * Return whether draw-mode crosshair cursor feedback is currently active.
     * @returns `true` when in draw mode.
     */
    public isDrawMode(): boolean {
        return this.drawMode;
    }

    /**
     * Return the most recently classified hover {@link HitTarget}.
     * @returns Current hover target.
     */
    public getCurrentHoverTarget(): HitTarget {
        return this.currentHover;
    }

    /**
     * Synchronously run a top-down GPU hit-test at container pixel `point`.
     *
     * @remarks
     * Filters {@link getOrderedHitLayers} to layers currently mounted on the live
     * MapLibre style (`rawMap.getLayer`) so querying before overlays finish mounting
     * never throws, then classifies via {@link classifyHitFeatures} in strict order:
     * `edit-handle (vertex > midpoint) > special-pin > cluster > marker > geojson-feature > none`.
     *
     * @param point Container-relative CSS pixel coordinate `{ x, y }`.
     * @param fallbackCoord Optional precomputed WGS84 coordinate at `point`.
     * @returns Highest-priority {@link HitTarget}.
     */
    public hitTestAtPoint(
        point: GeoPoint2D,
        fallbackCoord?: GeoLatLng,
    ): HitTarget {
        const coord = fallbackCoord
            ? fallbackCoord.clone()
            : this.mapEngine.unproject(point);
        if (this.disposed) {
            return { kind: 'none', coord };
        }

        const queryLayers = this.resolveQueryableLayers();
        if (queryLayers.length === 0) {
            return { kind: 'none', coord };
        }

        const features = this.mapEngine.queryRenderedFeatures(
            [point.x, point.y],
            { layers: queryLayers },
        );
        return classifyHitFeatures(features, coord, this.hitLayerGroups);
    }

    /**
     * Render and display the lightweight, non-blocking cluster hover pill at
     * `coord` using strictly safe DOM APIs and `textContent` (zero `innerHTML`).
     *
     * @param coord Cluster center coordinate used to project tooltip position.
     * @param preview Cluster total count and up to 3 preview pin items.
     */
    public showClusterHoverTooltip(
        coord: LatLngInput,
        preview: ClusterHoverPreview,
    ): void {
        if (this.disposed || !this.containerEl) return;
        if (!Number.isFinite(preview.count) || preview.count <= 0) {
            this.hideClusterHoverTooltip();
            return;
        }

        const doc = this.getOwnerDocument();
        if (!doc) return;

        const tooltip = this.ensureTooltipElement(doc);
        tooltip.replaceChildren();

        const countEl = createDocElement(doc, 'span');
        countEl.classList.add('mv-cluster-tooltip-count');
        countEl.textContent = `${preview.count} ${preview.count === 1 ? 'pin' : 'pins'}`;
        tooltip.appendChild(countEl);

        const visibleItems = preview.items
            .filter(
                (item) =>
                    typeof item.title === 'string' &&
                    item.title.trim().length > 0,
            )
            .slice(0, MAX_CLUSTER_TOOLTIP_ITEMS);

        if (visibleItems.length > 0) {
            const listEl = createDocElement(doc, 'span');
            listEl.classList.add('mv-cluster-tooltip-items');

            for (let i = 0; i < visibleItems.length; i++) {
                const item = visibleItems[i];
                const sep = createDocElement(doc, 'span');
                sep.classList.add('mv-cluster-tooltip-sep');
                sep.textContent = i === 0 ? ' · ' : ', ';
                listEl.appendChild(sep);

                const itemWrap = createDocElement(doc, 'span');
                itemWrap.classList.add('mv-cluster-tooltip-item');

                const safeColor = sanitizeDotColor(item.color);
                if (safeColor) {
                    const dot = createDocElement(doc, 'span');
                    dot.classList.add('mv-cluster-tooltip-dot');
                    dot.setAttribute('aria-hidden', 'true');
                    dot.style.setProperty('background-color', safeColor);
                    itemWrap.appendChild(dot);
                }

                const titleSpan = createDocElement(doc, 'span');
                titleSpan.classList.add('mv-cluster-tooltip-title');
                titleSpan.textContent = item.title;
                itemWrap.appendChild(titleSpan);

                listEl.appendChild(itemWrap);
            }

            const remainder = Math.max(0, preview.count - visibleItems.length);
            if (remainder > 0) {
                const moreSpan = createDocElement(doc, 'span');
                moreSpan.classList.add('mv-cluster-tooltip-more');
                moreSpan.textContent = ` (+${remainder})`;
                listEl.appendChild(moreSpan);
            }

            tooltip.appendChild(listEl);
        }

        const projected = this.mapEngine.project(coord);
        const containerWidth = this.containerEl.clientWidth || 800;
        const clampedLeft = Math.min(
            Math.max(48, projected.x),
            Math.max(48, containerWidth - 48),
        );
        const clampedTop = Math.max(36, projected.y);

        tooltip.style.setProperty('left', `${Math.round(clampedLeft)}px`);
        tooltip.style.setProperty('top', `${Math.round(clampedTop)}px`);
        tooltip.classList.remove('mv-hidden');
    }

    /**
     * Hide the cluster hover tooltip immediately without detaching its DOM node.
     */
    public hideClusterHoverTooltip(): void {
        if (this.tooltipEl) {
            this.tooltipEl.classList.add('mv-hidden');
        }
    }

    /**
     * Return the reusable cluster hover tooltip element if created.
     * @returns Tooltip `HTMLDivElement`, or `null` before first display or after disposal.
     */
    public getClusterTooltipElement(): HTMLDivElement | null {
        return this.tooltipEl;
    }

    /**
     * Permanently detach every DOM listener, MapEngine listener, pending rAF,
     * and tooltip element with zero leaks. Safe to invoke multiple times.
     *
     * @remarks
     * Cancels any queued hover animation frame on the exact `pendingHoverRafWin`
     * `Window` that scheduled it (safe even if `containerEl` was already detached
     * from a closing Obsidian popout window), increments `hoverRequestSeq` to ignore
     * in-flight async cluster previews, clears inline cursor styles, and removes any
     * controller-added `tabindex`.
     */
    public dispose(): void {
        if (this.disposed) return;
        this.disposed = true;

        this.cancelPendingHoverRaf();
        this.hoverRequestSeq++;

        if (this.containerEl) {
            this.containerEl.removeEventListener(
                'pointerenter',
                this.handleDomPointerEnter,
            );
            this.containerEl.removeEventListener(
                'pointermove',
                this.handleDomPointerMove,
            );
            this.containerEl.removeEventListener(
                'mouseleave',
                this.handleCanvasLeave,
            );
            this.containerEl.removeEventListener('keydown', this.handleKeyDown);
            if (this.addedTabIndex) {
                this.containerEl.removeAttribute('tabindex');
                this.addedTabIndex = false;
            }
        }

        this.mapEngine.off('mousemove', this.handleMapMouseMove);
        this.mapEngine.off('click', this.handleMapClick);
        this.mapEngine.off('dblclick', this.handleMapDoubleClick);
        this.mapEngine.off('contextmenu', this.handleMapContextMenu);
        this.mapEngine.off('mouseout', this.handleCanvasLeave);
        this.mapEngine.off('movestart', this.handleMapMoveStart);
        this.mapEngine.off('dragstart', this.handleMapDragStart);
        this.mapEngine.off('dragend', this.handleMapDragEnd);

        const cursorTarget = this.getCursorTargetElement();
        if (cursorTarget) {
            cursorTarget.style.removeProperty('cursor');
        }

        if (this.tooltipEl) {
            this.tooltipEl.remove();
            this.tooltipEl = null;
        }
    }

    // ========================================================================
    // Internal Helpers
    // ========================================================================

    private attachListeners(): void {
        if (this.containerEl) {
            if (
                this.options.manageTabIndex !== false &&
                !this.containerEl.hasAttribute('tabindex')
            ) {
                this.containerEl.setAttribute('tabindex', '0');
                this.addedTabIndex = true;
            }
            this.containerEl.addEventListener(
                'pointerenter',
                this.handleDomPointerEnter,
                { passive: true },
            );
            this.containerEl.addEventListener(
                'pointermove',
                this.handleDomPointerMove,
                { passive: true },
            );
            this.containerEl.addEventListener(
                'mouseleave',
                this.handleCanvasLeave,
            );
            this.containerEl.addEventListener('keydown', this.handleKeyDown);
        }

        this.mapEngine.on('mousemove', this.handleMapMouseMove);
        this.mapEngine.on('click', this.handleMapClick);
        this.mapEngine.on('dblclick', this.handleMapDoubleClick);
        this.mapEngine.on('contextmenu', this.handleMapContextMenu);
        this.mapEngine.on('mouseout', this.handleCanvasLeave);
        this.mapEngine.on('movestart', this.handleMapMoveStart);
        this.mapEngine.on('dragstart', this.handleMapDragStart);
        this.mapEngine.on('dragend', this.handleMapDragEnd);
    }

    private getOwnerDocument(): Document | null {
        if (this.containerEl?.ownerDocument) {
            return this.containerEl.ownerDocument;
        }
        if (typeof activeDocument !== 'undefined') {
            return activeDocument;
        }
        return typeof window !== 'undefined' ? window.document : null;
    }

    private getOwnerWindow(): Window | null {
        return (
            this.containerEl?.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null)
        );
    }

    private getCursorTargetElement(): HTMLElement | null {
        const rawMap = this.mapEngine.getRawMap?.();
        if (rawMap && typeof rawMap.getCanvas === 'function') {
            const canvas = rawMap.getCanvas();
            if (canvas) return canvas;
        }
        return this.containerEl;
    }

    private clientEventToContainerPoint(
        ev: Pick<MouseEvent, 'clientX' | 'clientY'>,
    ): GeoPoint2D {
        if (!this.containerEl) {
            return { x: ev.clientX, y: ev.clientY };
        }
        const rect = this.containerEl.getBoundingClientRect();
        return {
            x: ev.clientX - rect.left,
            y: ev.clientY - rect.top,
        };
    }

    private isMouseEventLike(
        ev: unknown,
    ): ev is Pick<MouseEvent, 'clientX' | 'clientY'> {
        return Boolean(
            ev &&
            typeof ev === 'object' &&
            typeof (ev as MouseEvent).clientX === 'number' &&
            typeof (ev as MouseEvent).clientY === 'number',
        );
    }

    private extractMapEventMeta(rawEvent: unknown): InteractionEventMeta {
        const ev = rawEvent as MapPointerEventLike | undefined;
        const point: GeoPoint2D = ev?.point
            ? { x: ev.point.x, y: ev.point.y }
            : this.isMouseEventLike(ev?.originalEvent)
              ? this.clientEventToContainerPoint(ev.originalEvent)
              : { x: 0, y: 0 };
        const coord =
            ev?.lngLat &&
            Number.isFinite(ev.lngLat.lat) &&
            Number.isFinite(ev.lngLat.lng)
                ? new GeoLatLng(ev.lngLat.lat, ev.lngLat.lng)
                : this.mapEngine.unproject(point);
        return {
            point,
            coord,
            originalEvent: ev?.originalEvent,
        };
    }

    private resolveQueryableLayers(): string[] {
        const ordered = this.getOrderedHitLayers();
        const rawMap = this.mapEngine.getRawMap?.();
        if (rawMap && typeof rawMap.getLayer === 'function') {
            return ordered.filter((id) => Boolean(rawMap.getLayer(id)));
        }
        return ordered;
    }

    private scheduleHoverHitTest(
        point: GeoPoint2D,
        coord?: GeoLatLng,
        originalEvent?: Event,
    ): void {
        this.pendingHoverPoint = point;
        this.pendingHoverCoord = coord ?? null;
        this.pendingHoverEvent = originalEvent;

        if (this.pendingHoverRafId !== null) {
            return;
        }

        const win = this.getOwnerWindow();
        if (win && typeof win.requestAnimationFrame === 'function') {
            this.pendingHoverRafWin = win;
            this.pendingHoverRafId = win.requestAnimationFrame(() => {
                this.pendingHoverRafId = null;
                this.pendingHoverRafWin = null;
                this.flushPendingHoverHitTest();
            });
        } else {
            this.flushPendingHoverHitTest();
        }
    }

    private cancelPendingHoverRaf(): void {
        if (this.pendingHoverRafId !== null) {
            const win = this.pendingHoverRafWin ?? this.getOwnerWindow();
            if (win && typeof win.cancelAnimationFrame === 'function') {
                win.cancelAnimationFrame(this.pendingHoverRafId);
            }
            this.pendingHoverRafId = null;
            this.pendingHoverRafWin = null;
        }
        this.pendingHoverPoint = null;
        this.pendingHoverCoord = null;
        this.pendingHoverEvent = undefined;
    }

    private flushPendingHoverHitTest(): void {
        if (this.disposed || !this.pendingHoverPoint) {
            return;
        }
        const point = this.pendingHoverPoint;
        const coord = this.pendingHoverCoord ?? this.mapEngine.unproject(point);
        const originalEvent = this.pendingHoverEvent;

        this.pendingHoverPoint = null;
        this.pendingHoverCoord = null;
        this.pendingHoverEvent = undefined;

        const next = this.hitTestAtPoint(point, coord);
        const prev = this.currentHover;
        this.currentHover = next;
        this.updateCursor(next);

        if (!areHitTargetsEqual(prev, next)) {
            this.options.onHoverChange?.(next, prev, {
                point,
                coord,
                originalEvent,
            });
            this.syncHoverClusterTooltip(next);
        } else if (next.kind === 'cluster' && this.tooltipEl) {
            // Keep tooltip cleanly anchored if cluster hovered without changing ID
            const projected = this.mapEngine.project(next.coord);
            const containerWidth = this.containerEl?.clientWidth || 800;
            const clampedLeft = Math.min(
                Math.max(48, projected.x),
                Math.max(48, containerWidth - 48),
            );
            const clampedTop = Math.max(36, projected.y);
            this.tooltipEl.style.setProperty(
                'left',
                `${Math.round(clampedLeft)}px`,
            );
            this.tooltipEl.style.setProperty(
                'top',
                `${Math.round(clampedTop)}px`,
            );
        }
    }

    private syncHoverClusterTooltip(target: HitTarget): void {
        if (target.kind !== 'cluster' || this.drawMode) {
            this.hoverRequestSeq++;
            this.hideClusterHoverTooltip();
            return;
        }

        const resolver = this.options.resolveClusterPreview;
        if (!resolver) {
            this.showClusterHoverTooltip(target.coord, {
                count: target.pointCount,
                items: [],
            });
            return;
        }

        const reqId = ++this.hoverRequestSeq;
        const result = resolver(target.clusterId, target.pointCount);
        if (result && typeof (result as Promise<unknown>).then === 'function') {
            void (result as Promise<ClusterHoverPreview | null>).then(
                (resolved) => {
                    if (this.disposed || reqId !== this.hoverRequestSeq) {
                        return;
                    }
                    if (resolved) {
                        this.showClusterHoverTooltip(target.coord, resolved);
                    } else {
                        this.hideClusterHoverTooltip();
                    }
                },
            );
        } else if (result) {
            this.showClusterHoverTooltip(
                target.coord,
                result as ClusterHoverPreview,
            );
        } else {
            this.hideClusterHoverTooltip();
        }
    }

    private ensureTooltipElement(doc: Document): HTMLDivElement {
        if (!this.tooltipEl) {
            const el = createDocElement(doc, 'div');
            el.classList.add('mv-cluster-hover-tooltip', 'mv-hidden');
            el.setAttribute('role', 'tooltip');
            this.containerEl?.appendChild(el);
            this.tooltipEl = el;
        }
        return this.tooltipEl;
    }

    private updateCursor(target: HitTarget): void {
        const cursorEl = this.getCursorTargetElement();
        if (!cursorEl) return;

        let cursor: string;
        if (this.drawMode) {
            cursor = 'crosshair';
        } else if (this.dragging) {
            cursor = 'grabbing';
        } else if (target.kind !== 'none') {
            cursor = 'pointer';
        } else if (this.mapEngine.isLocked()) {
            cursor = 'default';
        } else {
            cursor = 'grab';
        }
        cursorEl.style.setProperty('cursor', cursor);
    }

    private panByPixels(dx: number, dy: number, duration: number): void {
        const center = this.mapEngine.getCenter();
        const projected = this.mapEngine.project(center);
        const nextCenter = this.mapEngine.unproject({
            x: projected.x + dx,
            y: projected.y + dy,
        });
        this.mapEngine.easeTo({
            center: nextCenter,
            duration,
        });
    }
}
