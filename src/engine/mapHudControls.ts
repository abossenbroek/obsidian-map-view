/**
 * @module engine/mapHudControls
 *
 * Obsidian-native, zero-Leaflet MapLibre GL `IControl` HUD suite for Pure-WebGL v7.0.
 *
 * @remarks
 * Provides popout-window-safe, desktop- and mobile-ready HUD controls styled with
 * `.mv-hud-group` / `.mv-hud-btn` classes and Obsidian CSS variables:
 * - **Popout-Window `ownerDocument` Safety**: every control resolves its `Document`
 *   exclusively via `map.getContainer()?.ownerDocument`, allocates elements via
 *   `doc.win.createEl` (falling back to `doc.createElement`), and attaches document
 *   fullscreen/dismiss listeners to that owning document so popout windows never
 *   leak listeners or mis-target the main Electron window.
 * - {@link MvZoomCompassControl}: zoom in/out, live rotating compass/north+pitch reset,
 *   and 2D/3D tilt toggle respecting `prefers-reduced-motion: reduce` (switching
 *   camera transitions to instant `jumpTo` / `duration: 0`).
 * - {@link MvFullscreenControl}: pure standard Fullscreen API with `webkit*` prefix
 *   fallback (`webkitFullscreenEnabled`, `webkitRequestFullscreen`, `webkitExitFullscreen`,
 *   `webkitfullscreenchange`) and automatic hidden degradation on unsupported hosts
 *   (e.g. iOS Safari / WKWebView).
 * - {@link MvBasemapQuickSwitcherControl}: glassmorphic pill + popover for 1-click
 *   basemap switching and live Hybrid overlay opacity, using a capture-phase `Escape`
 *   listener (`{ capture: true }`) to close only the popover without triggering
 *   underlying map or Obsidian modal `Escape` handlers.
 * - {@link MvLocateControl}: live GPS locate/follow button with `idle` / `locating` / `following` / `error` states.
 * - {@link MvSvelteHostControl}: generic `IControl` adapter for mounting Svelte/Obsidian panels with pointer/wheel event isolation.
 * - {@link MvScaleBarControl}: dynamic metric/imperial geodesic scale bar using
 *   live `map.unproject` + Haversine ground-resolution sampling and 1-2-5 rounding
 *   ({@link computeScaleBarSpec} and {@link computeScaleBarWidth}).
 */
import type {
    ControlPosition,
    IControl,
    Map as MapLibreMap,
} from 'maplibre-gl';
import { Platform, setIcon } from 'obsidian';
import type { MapStyleCategory, TileSource } from 'src/settings';
import type { BasemapTileSource } from 'src/vector/vectorStyleBuilder';

const SVG_NS = 'http://www.w3.org/2000/svg';
const EARTH_EQUATORIAL_CIRCUMFERENCE_M = 40_075_016.68557849;
const EARTH_MEAN_RADIUS_M = 6_371_008.8;
const DEG_TO_RAD = Math.PI / 180;
const METERS_PER_FOOT = 0.3048;
const METERS_PER_MILE = 1609.344;
const FEET_PER_MILE = 5280;
const BEARING_PITCH_EPSILON = 0.05;
const PITCH_ACTIVE_THRESHOLD_DEG = 0.5;
const DEFAULT_TILT_PITCH_DEG = 45;
const DEFAULT_ANIMATION_DURATION_MS = 260;

/**
 * High-level basemap classification used for quick-switcher icons and badges.
 */
export type BasemapKind =
    | 'hybrid'
    | 'pmtiles'
    | 'vector'
    | 'satellite'
    | 'raster';

/**
 * Classified metadata derived from a {@link TileSource} without importing runtime Leaflet helpers.
 */
export interface ClassifiedBasemap {
    /** High-level rendering/product kind (`'hybrid'`, `'pmtiles'`, `'vector'`, `'satellite'`, or `'raster'`). */
    kind: BasemapKind;
    /** Cartographic style category (`'light'`, `'dark'`, `'topo'`, `'height'`, or `'satellite'`). */
    category: MapStyleCategory;
    /** `true` when the source combines a raster base with a transparent vector label overlay. */
    isHybrid: boolean;
    /** Compact human-readable badge label displayed in the basemap popover. */
    badge: string;
    /** Lucide icon identifier suitable for this basemap kind/category. */
    icon: string;
}

/**
 * Measurement unit system used by {@link MvScaleBarControl} and {@link computeScaleBarSpec}.
 */
export type ScaleBarUnit = 'metric' | 'imperial';

/**
 * Computed scale bar dimensions and formatted label for a given ground resolution.
 */
export interface ScaleBarSpec {
    /** Rounded cartographic distance value in `unitSuffix` units (1-2-5 progression). */
    distance: number;
    /** Display unit suffix (`'m'`, `'km'`, `'ft'`, or `'mi'`). */
    unitSuffix: 'm' | 'km' | 'ft' | 'mi';
    /** Formatted label text (e.g. `'50 m'`, `'200 m'`, `'1 km'`, `'500 ft'`, `'2 mi'`). */
    label: string;
    /** Exact ground distance represented by the rendered scale bar in meters. */
    distanceMeters: number;
    /** Rendered bar width in CSS pixels (clamped to `[0, maxWidthPx]`). */
    widthPx: number;
}

/**
 * Visual and tracking state for {@link MvLocateControl}.
 */
export type LocateControlState = 'idle' | 'locating' | 'following' | 'error';

/**
 * Configuration options for {@link MvZoomCompassControl}.
 */
export interface MvZoomCompassOptions {
    /** Whether to render zoom in (`+`) and zoom out (`−`) buttons (default `true`). */
    showZoom?: boolean;
    /** Whether to render the live rotating compass / north-and-pitch reset button (default `true`). */
    showCompass?: boolean;
    /** Whether to render the 2D/3D pitch toggle button (default `true`). */
    showPitchToggle?: boolean;
    /** Target pitch in degrees when toggling into 3D mode (default `45`, clamped to `[5, 85]`). */
    tiltPitchDeg?: number;
    /** When `true`, skips smooth camera easing animations and jumps immediately (default `false`). */
    skipAnimations?: boolean;
    /** Duration in milliseconds for animated zoom/reset/tilt transitions (default `260`). */
    animationDurationMs?: number;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
    /** Optional observer called after Zoom In is triggered. */
    onZoomIn?: () => void;
    /** Optional observer called after Zoom Out is triggered. */
    onZoomOut?: () => void;
    /** Optional observer called after North/Pitch reset is triggered. */
    onResetNorthPitch?: () => void;
    /** Optional observer called with the target pitch after 2D/3D tilt toggle is triggered. */
    onPitchToggle?: (nextPitchDeg: number) => void;
}

/**
 * Configuration options for {@link MvFullscreenControl}.
 */
export interface MvFullscreenOptions {
    /** Element to expand to fullscreen; defaults to `map.getContainer()`. */
    targetElement?: HTMLElement;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
    /** Optional callback invoked whenever fullscreen state transitions. */
    onFullscreenChange?: (isFullscreen: boolean) => void;
}

/**
 * Configuration options for {@link MvBasemapQuickSwitcherControl}.
 */
export interface MvBasemapQuickSwitcherOptions {
    /** Ordered list of configured basemap sources (index matches `MapState.chosenMapSource`). */
    sources: TileSource[];
    /** Currently active source index (default `0`). */
    activeIndex?: number;
    /** Initial Hybrid vector-label overlay opacity in `[0, 1]` (default `1`). */
    hybridOverlayOpacity?: number;
    /** Callback invoked when the user clicks a basemap source entry. */
    onSelectSource: (index: number, source: TileSource) => void;
    /** Callback invoked on live changes to the Hybrid overlay opacity slider (`[0, 1]`). */
    onHybridOpacityChange?: (opacity: number) => void;
    /** When `true`, closes the popover immediately after selecting a non-hybrid source (default `false`). */
    closeOnSelect?: boolean;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
}

/**
 * Configuration options for {@link MvLocateControl}.
 */
export interface MvLocateOptions {
    /** Initial geolocation tracking state (default `'idle'`). */
    initialState?: LocateControlState;
    /** Callback invoked when the user activates the locate button. */
    onLocateClick?: (currentState: LocateControlState) => void;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
}

/**
 * Configuration options for {@link MvSvelteHostControl}.
 */
export interface MvSvelteHostOptions {
    /**
     * Mount callback receiving the host container element and owning MapLibre map.
     * May return a teardown callback invoked during `onRemove()`.
     */
    mount: (container: HTMLElement, map: MapLibreMap) => (() => void) | void;
    /** Optional additional cleanup callback invoked during `onRemove()`. */
    onUnmount?: () => void;
    /** Optional extra space-separated CSS classes added to the host wrapper element. */
    className?: string;
    /** Default MapLibre control corner position (default `'top-left'`). */
    defaultPosition?: ControlPosition;
    /** Optional accessible landmark label; sets `role="region"` and `aria-label`. */
    ariaLabel?: string;
    /** When `true` (default), stops pointer, mouse, touch, wheel, and double-click propagation to the map canvas. */
    isolateEvents?: boolean;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
}

/**
 * Configuration options for {@link MvScaleBarControl}.
 */
export interface MvScaleBarOptions {
    /** Maximum rendered bar width in CSS pixels (default `100`). */
    maxWidthPx?: number;
    /** Distance unit system (`'metric'` or `'imperial'`, default `'metric'`). */
    unit?: ScaleBarUnit;
    /** When `true` (default), clicking the scale pill toggles between metric and imperial units. */
    clickableToggleUnit?: boolean;
    /** Optional callback invoked when the unit changes. */
    onUnitChange?: (unit: ScaleBarUnit) => void;
}

type WebkitDocument = Document & {
    webkitFullscreenEnabled?: boolean;
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => Promise<void> | void;
};

type WebkitElement = HTMLElement & {
    webkitRequestFullscreen?: () => Promise<void> | void;
};

/**
 * Safely resolve the owning `Document` for a MapLibre map instance so controls
 * work cleanly inside Obsidian popout windows as well as the main window.
 * @param map Owning MapLibre map instance.
 * @returns The map container's `ownerDocument` (falling back to global `document`).
 */
function getOwnerDocument(map: MapLibreMap): Document {
    const ownerDoc = map.getContainer()?.ownerDocument;
    if (ownerDoc) return ownerDoc;
    if (typeof activeDocument !== 'undefined') return activeDocument;
    return window.document;
}

/**
 * Create a typed HTML element in `doc`, preferring Obsidian's popout-safe
 * `doc.win.createEl()` helper when available and falling back to standard DOM
 * `doc.createElement()` in headless/test environments.
 * @param doc Owning `Document` of the map container.
 * @param tag HTML tag name.
 * @returns Newly created HTML element owned by `doc`.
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
 * Check whether the owning window requests reduced motion.
 * @param doc Owning `Document` of the map container.
 * @returns `true` if `(prefers-reduced-motion: reduce)` matches.
 */
function prefersReducedMotion(doc: Document): boolean {
    const win = doc.defaultView;
    if (!win || typeof win.matchMedia !== 'function') {
        return false;
    }
    try {
        return win.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
        return false;
    }
}

/**
 * Resolve mobile touch-target mode from an explicit override or Obsidian's `Platform.isMobile`.
 * @param override Optional explicit boolean override.
 * @returns `true` when mobile touch sizing (`is-mobile`) should be applied.
 */
function resolveIsMobile(override?: boolean): boolean {
    if (typeof override === 'boolean') {
        return override;
    }
    return Boolean(Platform?.isMobile);
}

/**
 * Render a Lucide icon into `target` using Obsidian's `setIcon` helper in a
 * popout-safe, standard-DOM manner (clearing prior children via `replaceChildren`).
 * @param target Element receiving the Lucide SVG icon.
 * @param iconName Lucide icon identifier (e.g. `'plus'`, `'minus'`, `'maximize-2'`).
 */
function applyLucideIcon(target: HTMLElement, iconName: string): void {
    target.replaceChildren();
    target.dataset.mvIcon = iconName;
    if (typeof setIcon === 'function') {
        setIcon(target, iconName);
    }
}

/**
 * Clamp a numeric value into `[min, max]`.
 * @param value Input number.
 * @param min Inclusive lower bound.
 * @param max Inclusive upper bound.
 * @returns Clamped value.
 */
function clamp(value: number, min: number, max: number): number {
    if (!Number.isFinite(value)) return min;
    return Math.min(max, Math.max(min, value));
}

/**
 * Normalize a bearing angle in degrees to the canonical `(-180, 180]` range,
 * avoiding `-0`.
 * @param bearing Raw bearing angle in degrees.
 * @returns Normalized bearing angle in `(-180, 180]`.
 */
function normalizeBearing(bearing: number): number {
    if (!Number.isFinite(bearing)) return 0;
    let wrapped = ((((bearing + 180) % 360) + 360) % 360) - 180;
    if (wrapped === -180) wrapped = 180;
    if (Math.abs(wrapped) < 1e-9) return 0;
    return wrapped;
}

/**
 * Isolate pointer, mouse, touch, wheel, double-click, and contextmenu events on
 * `element` so interacting with or scrolling a HUD overlay never pans, zooms,
 * or rotates the underlying MapLibre WebGL canvas.
 * @param element HUD container or Svelte host element.
 * @returns Cleanup function removing every attached listener.
 */
export function isolateMapEvents(element: HTMLElement): () => void {
    const stopPropagation = (ev: Event): void => {
        ev.stopPropagation();
    };

    const passiveEvents: readonly string[] = ['wheel', 'touchstart'];
    const activeEvents: readonly string[] = [
        'pointerdown',
        'mousedown',
        'dblclick',
        'contextmenu',
    ];

    for (const evt of passiveEvents) {
        element.addEventListener(evt, stopPropagation, { passive: true });
    }
    for (const evt of activeEvents) {
        element.addEventListener(evt, stopPropagation);
    }

    return () => {
        for (const evt of passiveEvents) {
            element.removeEventListener(evt, stopPropagation);
        }
        for (const evt of activeEvents) {
            element.removeEventListener(evt, stopPropagation);
        }
    };
}

/**
 * Classify a {@link TileSource} into its high-level basemap kind, style category,
 * hybrid status, compact badge text, and Lucide icon name.
 * @param source Configured basemap source entry.
 * @returns Structured classification metadata for HUD display.
 */
export function classifyBasemapSource(
    source: TileSource | BasemapTileSource,
): ClassifiedBasemap {
    const rawType = source.type as string | undefined;
    const isHybrid =
        rawType === 'hybrid' || Boolean(source.hybridLabelStyleUrl?.trim());
    const sourceType =
        rawType === 'vector-style' ||
        rawType === 'pmtiles' ||
        rawType === 'raster'
            ? rawType
            : 'raster';

    let category: MapStyleCategory;
    if (source.styleCategory) {
        category = source.styleCategory;
    } else {
        const haystack =
            `${source.name ?? ''} ${source.urlLight ?? ''}`.toLowerCase();
        if (
            haystack.includes('satellite') ||
            haystack.includes('world_imagery') ||
            haystack.includes('imagery') ||
            haystack.includes('aerial')
        ) {
            category = 'satellite';
        } else if (
            haystack.includes('shaded_relief') ||
            haystack.includes('hillshade') ||
            haystack.includes('elevation') ||
            haystack.includes('height') ||
            haystack.includes('terrain')
        ) {
            category = 'height';
        } else if (
            haystack.includes('topo') ||
            haystack.includes('liberty') ||
            haystack.includes('contour')
        ) {
            category = 'topo';
        } else if (
            source.vectorFlavor === 'dark' ||
            source.vectorFlavor === 'black' ||
            haystack.includes('dark') ||
            haystack.includes('eclipse') ||
            haystack.includes('night')
        ) {
            category = 'dark';
        } else {
            category = 'light';
        }
    }

    let kind: BasemapKind;
    let badge: string;
    let icon: string;

    if (isHybrid) {
        kind = 'hybrid';
        badge = 'Hybrid';
        icon = 'layers';
    } else if (sourceType === 'pmtiles') {
        kind = 'pmtiles';
        badge = 'PMTiles';
        icon = 'hard-drive';
    } else if (sourceType === 'vector-style') {
        kind = 'vector';
        badge = 'Vector';
        icon = 'map';
    } else if (category === 'satellite') {
        kind = 'satellite';
        badge = 'Satellite';
        icon = 'globe';
    } else {
        kind = 'raster';
        badge = 'Raster';
        icon =
            category === 'topo' || category === 'height'
                ? 'mountain'
                : 'grid-2x2';
    }

    return { kind, category, isHybrid, badge, icon };
}

/**
 * Round a positive upper-bound value down to the largest crisp 1-2-5 cartographic
 * step (`..., 0.5, 1, 2, 5, 10, 20, 50, 100, 200, 500, ...`) not exceeding `maxValue`.
 * @param maxValue Positive maximum distance in display units.
 * @returns Largest 1-2-5 value `<= maxValue`.
 */
function roundNice125(maxValue: number): number {
    const exponent = Math.floor(Math.log10(maxValue));
    const pow10 = Math.pow(10, exponent);
    const normalized = maxValue / pow10;
    let step: number;
    if (normalized + 1e-12 >= 5) {
        step = 5;
    } else if (normalized + 1e-12 >= 2) {
        step = 2;
    } else {
        step = 1;
    }
    return step * pow10;
}

/**
 * Format a rounded scale-bar numeric distance cleanly without floating-point artifacts.
 * @param value Positive numeric distance.
 * @returns Human-readable formatted number string.
 */
function formatScaleNumber(value: number): string {
    const clean = Number(value.toPrecision(12));
    return String(clean);
}

/**
 * Compute a crisp 1-2-5 cartographic scale bar specification (distance, unit suffix,
 * formatted label, ground meters, and rendered CSS pixel width) from ground resolution.
 *
 * @remarks
 * Computes the maximum representable ground span `metersPerPixel * maxWidthPx`,
 * converts to `'m'`/`'km'` (crossing at `1000 m`) or `'ft'`/`'mi'` (crossing at
 * `5280 ft`), and rounds down to the largest `1`, `2`, or `5 × 10^n` step via
 * `roundNice125` (with a `1e-12` boundary epsilon to avoid floating-point drop-downs
 * on exact powers). Returns a zeroed spec if `metersPerPixel` or `maxWidthPx` is
 * non-positive or non-finite.
 *
 * @param metersPerPixel Ground meters represented by one CSS pixel at the viewport center.
 * @param maxWidthPx Maximum allowed bar width in CSS pixels (default `100`).
 * @param unit Measurement unit system (`'metric'` or `'imperial'`, default `'metric'`).
 * @returns Structured {@link ScaleBarSpec} guaranteed to satisfy `widthPx <= maxWidthPx`.
 */
export function computeScaleBarSpec(
    metersPerPixel: number,
    maxWidthPx: number = 100,
    unit: ScaleBarUnit = 'metric',
): ScaleBarSpec {
    if (
        !Number.isFinite(metersPerPixel) ||
        metersPerPixel <= 0 ||
        !Number.isFinite(maxWidthPx) ||
        maxWidthPx <= 0
    ) {
        return {
            distance: 0,
            unitSuffix: unit === 'imperial' ? 'ft' : 'm',
            label: '',
            distanceMeters: 0,
            widthPx: 0,
        };
    }

    const maxMeters = metersPerPixel * maxWidthPx;

    let distance: number;
    let unitSuffix: 'm' | 'km' | 'ft' | 'mi';
    let distanceMeters: number;

    if (unit === 'imperial') {
        const maxFeet = maxMeters / METERS_PER_FOOT;
        if (maxFeet >= FEET_PER_MILE) {
            const roundedMiles = roundNice125(maxMeters / METERS_PER_MILE);
            distance = Number(roundedMiles.toPrecision(12));
            unitSuffix = 'mi';
            distanceMeters = roundedMiles * METERS_PER_MILE;
        } else {
            const roundedFeet = roundNice125(maxFeet);
            distance = Number(roundedFeet.toPrecision(12));
            unitSuffix = 'ft';
            distanceMeters = roundedFeet * METERS_PER_FOOT;
        }
    } else {
        const roundedMeters = roundNice125(maxMeters);
        distanceMeters = roundedMeters;
        if (roundedMeters >= 1000) {
            distance = Number((roundedMeters / 1000).toPrecision(12));
            unitSuffix = 'km';
        } else {
            distance = Number(roundedMeters.toPrecision(12));
            unitSuffix = 'm';
        }
    }

    const rawPx = distanceMeters / metersPerPixel;
    const widthPx = Math.max(1, Math.min(maxWidthPx, Math.round(rawPx)));
    const label = `${formatScaleNumber(distance)} ${unitSuffix}`;

    return {
        distance,
        unitSuffix,
        label,
        distanceMeters,
        widthPx,
    };
}

/**
 * Compute the rendered pixel width of a crisp 1-2-5 cartographic scale bar.
 * Convenience wrapper over {@link computeScaleBarSpec}.
 * @param metersPerPixel Ground meters represented by one CSS pixel at the viewport center.
 * @param maxWidthPx Maximum allowed bar width in CSS pixels (default `100`).
 * @param unit Measurement unit system (`'metric'` or `'imperial'`, default `'metric'`).
 * @returns Rendered bar width in CSS pixels (`0` when inputs are invalid).
 */
export function computeScaleBarWidth(
    metersPerPixel: number,
    maxWidthPx: number = 100,
    unit: ScaleBarUnit = 'metric',
): number {
    return computeScaleBarSpec(metersPerPixel, maxWidthPx, unit).widthPx;
}

/**
 * Great-circle Haversine distance in meters between two WGS84 points.
 * @param lng1 First longitude in degrees.
 * @param lat1 First latitude in degrees.
 * @param lng2 Second longitude in degrees.
 * @param lat2 Second latitude in degrees.
 * @returns Geodesic surface distance in meters.
 */
function haversineMeters(
    lng1: number,
    lat1: number,
    lng2: number,
    lat2: number,
): number {
    const phi1 = lat1 * DEG_TO_RAD;
    const phi2 = lat2 * DEG_TO_RAD;
    const dPhi = (lat2 - lat1) * DEG_TO_RAD;
    const dLambda = (lng2 - lng1) * DEG_TO_RAD;
    const sinHalfLat = Math.sin(dPhi / 2);
    const sinHalfLng = Math.sin(dLambda / 2);
    const a =
        sinHalfLat * sinHalfLat +
        Math.cos(phi1) * Math.cos(phi2) * sinHalfLng * sinHalfLng;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    return EARTH_MEAN_RADIUS_M * c;
}

/**
 * Estimate ground resolution (`metersPerPixel`) at the center of a MapLibre map,
 * preferring live `map.unproject` sampling across the viewport center and falling
 * back to the Web Mercator 512px-tile zoom/latitude formula when headless.
 * @param map Active MapLibre map instance.
 * @param sampleWidthPx Horizontal CSS pixel span used for `unproject` sampling.
 * @returns Positive meters-per-pixel value, or `0` if unavailable.
 */
function computeMapMetersPerPixel(
    map: MapLibreMap,
    sampleWidthPx: number,
): number {
    const container = map.getContainer?.();
    const width = container?.clientWidth ?? 0;
    const height = container?.clientHeight ?? 0;
    if (width > 0 && height > 0 && typeof map.unproject === 'function') {
        const span = Math.min(Math.max(sampleWidthPx, 20), width);
        const y = height / 2;
        const left = map.unproject([width / 2 - span / 2, y]);
        const right = map.unproject([width / 2 + span / 2, y]);
        if (
            left &&
            right &&
            Number.isFinite(left.lng) &&
            Number.isFinite(left.lat) &&
            Number.isFinite(right.lng) &&
            Number.isFinite(right.lat)
        ) {
            const distM = haversineMeters(
                left.lng,
                left.lat,
                right.lng,
                right.lat,
            );
            if (distM > 0) {
                return distM / span;
            }
        }
    }

    const zoom = map.getZoom?.();
    const center = map.getCenter?.();
    if (
        typeof zoom === 'number' &&
        Number.isFinite(zoom) &&
        center &&
        Number.isFinite(center.lat)
    ) {
        const cosLat = Math.max(0.01, Math.cos(center.lat * DEG_TO_RAD));
        return (
            (EARTH_EQUATORIAL_CIRCUMFERENCE_M * cosLat) /
            (512 * Math.pow(2, zoom))
        );
    }

    return 0;
}

/**
 * Create a minimal, high-contrast dual-triangle SVG compass needle suitable for
 * live rotation via CSS `transform: rotate(-bearing deg)`.
 * @param doc Owning `Document` (popout-window safe).
 * @returns SVG element with north (`.mv-hud-compass-north`), south, and pivot paths.
 */
function createCompassNeedleSvg(doc: Document): SVGSVGElement {
    const svg = doc.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', '18');
    svg.setAttribute('height', '18');
    svg.setAttribute('aria-hidden', 'true');
    svg.classList.add('mv-hud-compass-svg');

    const north = doc.createElementNS(SVG_NS, 'polygon');
    north.setAttribute('points', '12,3 15.5,12 12,10.5 8.5,12');
    north.classList.add('mv-hud-compass-north');
    svg.appendChild(north);

    const south = doc.createElementNS(SVG_NS, 'polygon');
    south.setAttribute('points', '12,21 8.5,12 12,13.5 15.5,12');
    south.classList.add('mv-hud-compass-south');
    svg.appendChild(south);

    const pivot = doc.createElementNS(SVG_NS, 'circle');
    pivot.setAttribute('cx', '12');
    pivot.setAttribute('cy', '12');
    pivot.setAttribute('r', '1.4');
    pivot.classList.add('mv-hud-compass-pivot');
    svg.appendChild(pivot);

    return svg;
}

/**
 * Create a standard accessible HUD button styled with `.mv-hud-btn` and optional
 * `.is-mobile` touch-target class.
 * @param doc Owning `Document` (popout-window safe).
 * @param options Button classes, accessibility labels, and mobile flag.
 * @returns Configured `HTMLButtonElement`.
 */
function createHudButton(
    doc: Document,
    options: {
        extraClasses?: string[];
        ariaLabel: string;
        title: string;
        isMobile: boolean;
    },
): HTMLButtonElement {
    const btn = createDocElement(doc, 'button');
    btn.type = 'button';
    btn.classList.add('mv-hud-btn');
    if (options.isMobile) {
        btn.classList.add('is-mobile');
    }
    if (options.extraClasses) {
        for (const cls of options.extraClasses) {
            if (cls) btn.classList.add(cls);
        }
    }
    btn.setAttribute('aria-label', options.ariaLabel);
    btn.title = options.title;
    return btn;
}

/**
 * Obsidian-native MapLibre `IControl` combining Zoom In (`+`), Zoom Out (`−`),
 * a live-rotating Compass / North & Pitch Reset button, and an optional 2D/3D
 * tilt toggle button.
 *
 * @remarks
 * Evaluates `(prefers-reduced-motion: reduce)` against the owning popout/main
 * window (`doc.defaultView.matchMedia`) on every camera action alongside
 * `options.skipAnimations`. When reduced motion is active, zoom calls pass
 * `duration: 0` and north-reset / 2D-3D tilt transitions route through `map.jumpTo()`
 * instead of `map.easeTo()`. Also disables Zoom In/Out buttons automatically when
 * the map reaches `maxZoom`/`minZoom`.
 */
export class MvZoomCompassControl implements IControl {
    private readonly options: MvZoomCompassOptions;
    private map: MapLibreMap | null = null;
    private doc: Document | null = null;
    private container: HTMLDivElement | null = null;
    private zoomInBtn: HTMLButtonElement | null = null;
    private zoomOutBtn: HTMLButtonElement | null = null;
    private compassBtn: HTMLButtonElement | null = null;
    private compassNeedle: HTMLSpanElement | null = null;
    private pitchBtn: HTMLButtonElement | null = null;
    private cleanupIsolation: (() => void) | null = null;

    private readonly handleCameraChange = (): void => {
        this.syncOrientationUi();
    };

    private readonly handleZoomChange = (): void => {
        this.syncZoomBoundsUi();
    };

    /**
     * Creates a Zoom, Compass, and 2D/3D Tilt HUD control.
     * @param options Optional feature toggles, tilt pitch angle, animation flags, and observers.
     */
    constructor(options: MvZoomCompassOptions = {}) {
        this.options = options;
    }

    /**
     * Returns the default corner placement for this control (`'bottom-right'`).
     * @returns `'bottom-right'`.
     */
    getDefaultPosition(): ControlPosition {
        return 'bottom-right';
    }

    /**
     * Mounts the control into `map`, wiring zoom, compass rotation, pitch reset,
     * and 2D/3D tilt listeners.
     * @param map MapLibre map instance receiving this control.
     * @returns Control container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        this.map = map;
        const doc = getOwnerDocument(map);
        this.doc = doc;
        const isMobile = resolveIsMobile(this.options.isMobile);

        const container = createDocElement(doc, 'div');
        container.classList.add(
            'maplibregl-ctrl',
            'mv-hud-group',
            'mv-hud-zoom-compass',
        );
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        container.setAttribute('role', 'group');
        container.setAttribute('aria-label', 'Map navigation controls');

        this.container = container;
        this.cleanupIsolation = isolateMapEvents(container);

        const showZoom = this.options.showZoom !== false;
        const showCompass = this.options.showCompass !== false;
        const showPitchToggle = this.options.showPitchToggle !== false;

        if (showZoom) {
            const zoomInBtn = createHudButton(doc, {
                extraClasses: ['mv-hud-zoom-in'],
                ariaLabel: 'Zoom in',
                title: 'Zoom in',
                isMobile,
            });
            applyLucideIcon(zoomInBtn, 'plus');
            zoomInBtn.addEventListener('click', () => {
                if (!this.map) return;
                const duration = this.getAnimationDuration();
                this.map.zoomIn({ duration });
                this.options.onZoomIn?.();
            });
            container.appendChild(zoomInBtn);
            this.zoomInBtn = zoomInBtn;

            const zoomOutBtn = createHudButton(doc, {
                extraClasses: ['mv-hud-zoom-out'],
                ariaLabel: 'Zoom out',
                title: 'Zoom out',
                isMobile,
            });
            applyLucideIcon(zoomOutBtn, 'minus');
            zoomOutBtn.addEventListener('click', () => {
                if (!this.map) return;
                const duration = this.getAnimationDuration();
                this.map.zoomOut({ duration });
                this.options.onZoomOut?.();
            });
            container.appendChild(zoomOutBtn);
            this.zoomOutBtn = zoomOutBtn;
        }

        if (showCompass) {
            const compassBtn = createHudButton(doc, {
                extraClasses: ['mv-hud-compass'],
                ariaLabel: 'Reset bearing to north and pitch to flat',
                title: 'Reset bearing to north',
                isMobile,
            });
            compassBtn.dataset.rotated = 'false';

            const needle = createDocElement(doc, 'span');
            needle.classList.add('mv-hud-compass-needle');
            needle.appendChild(createCompassNeedleSvg(doc));
            compassBtn.appendChild(needle);

            compassBtn.addEventListener('click', () => {
                this.resetNorthAndPitch();
            });

            container.appendChild(compassBtn);
            this.compassBtn = compassBtn;
            this.compassNeedle = needle;
        }

        if (showPitchToggle) {
            const pitchBtn = createHudButton(doc, {
                extraClasses: ['mv-hud-pitch-toggle'],
                ariaLabel: 'Toggle 3D tilt',
                title: 'Switch to 3D tilt',
                isMobile,
            });
            pitchBtn.textContent = '2D';
            pitchBtn.dataset.mode = '2d';
            pitchBtn.setAttribute('aria-pressed', 'false');
            pitchBtn.addEventListener('click', () => {
                this.togglePitch();
            });
            container.appendChild(pitchBtn);
            this.pitchBtn = pitchBtn;
        }

        map.on('rotate', this.handleCameraChange);
        map.on('pitch', this.handleCameraChange);
        if (showZoom) {
            map.on('zoom', this.handleZoomChange);
        }

        this.syncOrientationUi();
        this.syncZoomBoundsUi();

        return container;
    }

    /**
     * Detaches all MapLibre and DOM listeners and removes the control element.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        if (this.map) {
            this.map.off('rotate', this.handleCameraChange);
            this.map.off('pitch', this.handleCameraChange);
            this.map.off('zoom', this.handleZoomChange);
        }
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
        this.zoomInBtn = null;
        this.zoomOutBtn = null;
        this.compassBtn = null;
        this.compassNeedle = null;
        this.pitchBtn = null;
        this.map = null;
        this.doc = null;
    }

    private getAnimationDuration(): number {
        if (this.options.skipAnimations) return 0;
        if (this.doc && prefersReducedMotion(this.doc)) return 0;
        const duration =
            this.options.animationDurationMs ?? DEFAULT_ANIMATION_DURATION_MS;
        return Math.max(0, duration);
    }

    private resetNorthAndPitch(): void {
        if (!this.map) return;
        const duration = this.getAnimationDuration();
        if (duration === 0 && typeof this.map.jumpTo === 'function') {
            this.map.jumpTo({ bearing: 0, pitch: 0 });
        } else if (typeof this.map.easeTo === 'function') {
            this.map.easeTo({ bearing: 0, pitch: 0, duration });
        } else if (typeof this.map.resetNorthPitch === 'function') {
            this.map.resetNorthPitch({ duration });
        } else if (typeof this.map.jumpTo === 'function') {
            this.map.jumpTo({ bearing: 0, pitch: 0 });
        }
        this.options.onResetNorthPitch?.();
    }

    private togglePitch(): void {
        if (!this.map) return;
        const currentPitch = this.map.getPitch?.() ?? 0;
        const targetTilt = clamp(
            this.options.tiltPitchDeg ?? DEFAULT_TILT_PITCH_DEG,
            5,
            85,
        );
        const nextPitch =
            currentPitch > PITCH_ACTIVE_THRESHOLD_DEG ? 0 : targetTilt;
        const duration = this.getAnimationDuration();

        if (duration === 0 && typeof this.map.jumpTo === 'function') {
            this.map.jumpTo({ pitch: nextPitch });
        } else if (typeof this.map.easeTo === 'function') {
            this.map.easeTo({ pitch: nextPitch, duration });
        } else if (typeof this.map.jumpTo === 'function') {
            this.map.jumpTo({ pitch: nextPitch });
        }
        this.options.onPitchToggle?.(nextPitch);
    }

    private syncOrientationUi(): void {
        if (!this.map) return;
        const bearing = normalizeBearing(this.map.getBearing?.() ?? 0);
        const pitch = this.map.getPitch?.() ?? 0;
        const isRotated =
            Math.abs(bearing) > BEARING_PITCH_EPSILON ||
            Math.abs(pitch) > BEARING_PITCH_EPSILON;

        if (this.compassBtn && this.compassNeedle) {
            const rotationDeg = Math.abs(bearing) < 1e-9 ? 0 : -bearing;
            this.compassBtn.dataset.rotated = isRotated ? 'true' : 'false';
            this.compassBtn.classList.toggle('is-active', isRotated);
            this.compassNeedle.style.setProperty(
                'transform',
                `rotate(${rotationDeg}deg)`,
            );
            this.compassBtn.title = isRotated
                ? `Reset bearing to north (${Math.round(bearing)}° bearing, ${Math.round(pitch)}° tilt)`
                : 'Reset bearing to north';
        }

        if (this.pitchBtn) {
            const is3d = pitch > PITCH_ACTIVE_THRESHOLD_DEG;
            this.pitchBtn.textContent = is3d ? '3D' : '2D';
            this.pitchBtn.dataset.mode = is3d ? '3d' : '2d';
            this.pitchBtn.setAttribute('aria-pressed', is3d ? 'true' : 'false');
            this.pitchBtn.classList.toggle('is-active', is3d);
            this.pitchBtn.title = is3d
                ? 'Switch to 2D top-down view'
                : 'Switch to 3D tilt';
        }
    }

    private syncZoomBoundsUi(): void {
        if (!this.map) return;
        const zoom = this.map.getZoom?.();
        if (typeof zoom !== 'number' || !Number.isFinite(zoom)) return;

        const maxZoom = this.map.getMaxZoom?.();
        const minZoom = this.map.getMinZoom?.();

        if (
            this.zoomInBtn &&
            typeof maxZoom === 'number' &&
            Number.isFinite(maxZoom)
        ) {
            const atMax = zoom >= maxZoom - 1e-6;
            this.zoomInBtn.disabled = atMax;
            this.zoomInBtn.setAttribute(
                'aria-disabled',
                atMax ? 'true' : 'false',
            );
        }
        if (
            this.zoomOutBtn &&
            typeof minZoom === 'number' &&
            Number.isFinite(minZoom)
        ) {
            const atMin = zoom <= minZoom + 1e-6;
            this.zoomOutBtn.disabled = atMin;
            this.zoomOutBtn.setAttribute(
                'aria-disabled',
                atMin ? 'true' : 'false',
            );
        }
    }
}

/**
 * Pure standard Fullscreen API MapLibre `IControl` with `webkit*` fallback and
 * zero `leaflet-fullscreen` dependency. Automatically hides when the host
 * browser disables Fullscreen (e.g. iOS Safari / WKWebView).
 *
 * @remarks
 * Checks both standard (`doc.fullscreenEnabled`, `requestFullscreen`, `exitFullscreen`,
 * `fullscreenElement`) and WebKit-prefixed (`webkitFullscreenEnabled`,
 * `webkitRequestFullscreen`, `webkitExitFullscreen`, `webkitFullscreenElement`)
 * properties on the map container's owning `Document`. When unsupported (such as
 * iOS WKWebView), marks `dataset.supported = 'false'`, hides the control with
 * `.mv-hidden` + `aria-hidden="true"`, and skips attaching fullscreen listeners.
 * When supported, listens to both `fullscreenchange` and `webkitfullscreenchange`
 * and swallows rejected fullscreen promises in sandboxed hosts.
 */
export class MvFullscreenControl implements IControl {
    private readonly options: MvFullscreenOptions;
    private doc: Document | null = null;
    private targetEl: HTMLElement | null = null;
    private container: HTMLDivElement | null = null;
    private button: HTMLButtonElement | null = null;
    private isFullscreenActive = false;
    private supported = false;
    private cleanupIsolation: (() => void) | null = null;

    private readonly handleFullscreenChange = (): void => {
        this.syncFullscreenState(true);
    };

    /**
     * Creates a Fullscreen toggle HUD control.
     * @param options Optional fullscreen target element, mobile override, and state callback.
     */
    constructor(options: MvFullscreenOptions = {}) {
        this.options = options;
    }

    /**
     * Returns the default corner placement for this control (`'top-right'`).
     * @returns `'top-right'`.
     */
    getDefaultPosition(): ControlPosition {
        return 'top-right';
    }

    /**
     * Reports whether the current document and target element support Fullscreen.
     * @returns `true` if Fullscreen can be entered; `false` otherwise.
     */
    isSupported(): boolean {
        return this.supported;
    }

    /**
     * Reports whether the controlled map element is currently fullscreen.
     * @returns `true` when fullscreen is active for this control's target.
     */
    isFullscreen(): boolean {
        return this.isFullscreenActive;
    }

    /**
     * Mounts the Fullscreen button into `map`, auto-hiding gracefully if the
     * browser does not support Fullscreen.
     * @param map MapLibre map instance receiving this control.
     * @returns Control container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        const doc = getOwnerDocument(map);
        this.doc = doc;
        const target = this.options.targetElement ?? map.getContainer();
        this.targetEl = target;

        const isMobile = resolveIsMobile(this.options.isMobile);
        const container = createDocElement(doc, 'div');
        container.classList.add(
            'maplibregl-ctrl',
            'mv-hud-group',
            'mv-hud-fullscreen',
        );
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        this.container = container;

        this.supported = this.detectFullscreenSupport(doc, target);
        container.dataset.supported = this.supported ? 'true' : 'false';

        if (!this.supported) {
            container.classList.add('mv-hidden');
            container.setAttribute('aria-hidden', 'true');
            return container;
        }

        this.cleanupIsolation = isolateMapEvents(container);

        const btn = createHudButton(doc, {
            extraClasses: ['mv-hud-fullscreen-btn'],
            ariaLabel: 'Enter fullscreen',
            title: 'Enter fullscreen',
            isMobile,
        });
        btn.addEventListener('click', () => {
            this.toggleFullscreen();
        });
        container.appendChild(btn);
        this.button = btn;

        doc.addEventListener('fullscreenchange', this.handleFullscreenChange);
        doc.addEventListener(
            'webkitfullscreenchange',
            this.handleFullscreenChange,
        );

        this.syncFullscreenState(false);

        return container;
    }

    /**
     * Detaches fullscreen event listeners and removes the control element.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        if (this.doc) {
            this.doc.removeEventListener(
                'fullscreenchange',
                this.handleFullscreenChange,
            );
            this.doc.removeEventListener(
                'webkitfullscreenchange',
                this.handleFullscreenChange,
            );
        }
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
        this.button = null;
        this.targetEl = null;
        this.doc = null;
        this.isFullscreenActive = false;
    }

    private detectFullscreenSupport(
        doc: Document,
        target: HTMLElement | null,
    ): boolean {
        if (!target) return false;
        const wkDoc = doc as WebkitDocument;
        const wkTarget = target as WebkitElement;
        const enabled = Boolean(
            doc.fullscreenEnabled || wkDoc.webkitFullscreenEnabled,
        );
        const canRequest =
            typeof target.requestFullscreen === 'function' ||
            typeof wkTarget.webkitRequestFullscreen === 'function';
        return enabled && canRequest;
    }

    private getActiveFullscreenElement(doc: Document): Element | null {
        const wkDoc = doc as WebkitDocument;
        return doc.fullscreenElement ?? wkDoc.webkitFullscreenElement ?? null;
    }

    private toggleFullscreen(): void {
        if (!this.doc || !this.targetEl || !this.supported) return;
        const wkDoc = this.doc as WebkitDocument;
        const wkTarget = this.targetEl as WebkitElement;

        try {
            if (this.getActiveFullscreenElement(this.doc) !== null) {
                if (typeof this.doc.exitFullscreen === 'function') {
                    void Promise.resolve(this.doc.exitFullscreen()).catch(
                        (): void => undefined,
                    );
                } else if (typeof wkDoc.webkitExitFullscreen === 'function') {
                    void Promise.resolve(wkDoc.webkitExitFullscreen()).catch(
                        (): void => undefined,
                    );
                }
            } else if (typeof this.targetEl.requestFullscreen === 'function') {
                void Promise.resolve(this.targetEl.requestFullscreen()).catch(
                    (): void => undefined,
                );
            } else if (typeof wkTarget.webkitRequestFullscreen === 'function') {
                void Promise.resolve(wkTarget.webkitRequestFullscreen()).catch(
                    (): void => undefined,
                );
            }
        } catch {
            // Ignore synchronous fullscreen rejection in sandboxed environments
        }
    }

    private syncFullscreenState(notify: boolean): void {
        if (!this.doc || !this.targetEl || !this.button) return;
        const activeEl = this.getActiveFullscreenElement(this.doc);
        const active =
            activeEl !== null &&
            (activeEl === this.targetEl ||
                activeEl.contains(this.targetEl) ||
                this.targetEl.contains(activeEl));

        const changed = active !== this.isFullscreenActive;
        this.isFullscreenActive = active;

        applyLucideIcon(this.button, active ? 'minimize-2' : 'maximize-2');
        const label = active ? 'Exit fullscreen' : 'Enter fullscreen';
        this.button.setAttribute('aria-label', label);
        this.button.title = label;
        this.button.setAttribute('aria-pressed', active ? 'true' : 'false');
        this.button.dataset.fullscreen = active ? 'true' : 'false';
        this.button.classList.toggle('is-active', active);

        if (notify && changed) {
            this.options.onFullscreenChange?.(active);
        }
    }
}

/**
 * Glassmorphic HUD pill and collapsible popover MapLibre `IControl` for 1-click
 * live switching across all configured basemap sources (Satellite, Raster,
 * Offline PMTiles, Remote Vector, and Hybrid Satellite+Vector) plus a live
 * Hybrid overlay opacity slider when a Hybrid basemap is active.
 *
 * @remarks
 * When expanded via {@link open}, attaches a **capture-phase** `keydown` listener
 * (`{ capture: true }`) on the owning `Document` so pressing `Escape` calls
 * `preventDefault()` + `stopPropagation()`, closes only the basemap popover, and
 * returns keyboard focus to the trigger pill—preventing `InteractionController` or
 * Obsidian modals/draw mode from dismissing on the same keypress. Outside clicks
 * (`pointerdown`/`mousedown`) also close the popover, and all document listeners
 * detach immediately on {@link close} and {@link onRemove}.
 */
export class MvBasemapQuickSwitcherControl implements IControl {
    private readonly options: MvBasemapQuickSwitcherOptions;
    private sources: TileSource[];
    private activeIndex: number;
    private hybridOpacity: number;
    private popoverOpen = false;

    private doc: Document | null = null;
    private container: HTMLDivElement | null = null;
    private triggerBtn: HTMLButtonElement | null = null;
    private triggerLabelEl: HTMLSpanElement | null = null;
    private popoverEl: HTMLDivElement | null = null;
    private listEl: HTMLDivElement | null = null;
    private hybridSectionEl: HTMLDivElement | null = null;
    private hybridSliderEl: HTMLInputElement | null = null;
    private hybridValueEl: HTMLSpanElement | null = null;
    private cleanupIsolation: (() => void) | null = null;
    private docListenersAttached = false;

    private readonly handleDocumentKeyDown = (ev: KeyboardEvent): void => {
        if (ev.key === 'Escape' && this.popoverOpen) {
            ev.preventDefault();
            ev.stopPropagation();
            this.close();
            this.triggerBtn?.focus();
        }
    };

    private readonly handleDocumentPointerDown = (ev: Event): void => {
        if (!this.popoverOpen || !this.container) return;
        const target = ev.target as Node | null;
        if (target && !this.container.contains(target)) {
            this.close();
        }
    };

    /**
     * Creates a Basemap Quick-Switcher HUD control.
     * @param options Configured basemap sources, active index, hybrid opacity, and selection callbacks.
     */
    constructor(options: MvBasemapQuickSwitcherOptions) {
        this.options = options;
        this.sources = [...(options.sources ?? [])];
        this.activeIndex = this.clampSourceIndex(options.activeIndex ?? 0);
        this.hybridOpacity = clamp(options.hybridOverlayOpacity ?? 1, 0, 1);
    }

    /**
     * Returns the default corner placement for this control (`'bottom-left'`).
     * @returns `'bottom-left'`.
     */
    getDefaultPosition(): ControlPosition {
        return 'bottom-left';
    }

    /**
     * Reports whether the basemap picker popover is currently expanded.
     * @returns `true` if open; `false` when collapsed.
     */
    isOpen(): boolean {
        return this.popoverOpen;
    }

    /**
     * Opens the basemap picker popover and registers capture-phase `Escape` and
     * outside-click dismissal listeners on the map's owning `Document`.
     *
     * @remarks
     * Capture-phase `Escape` interception ensures closing the popover never bubbles
     * into `InteractionController` or Obsidian's workspace escape handlers.
     */
    open(): void {
        if (this.popoverOpen || !this.popoverEl || !this.triggerBtn) return;
        this.popoverOpen = true;
        this.popoverEl.classList.remove('mv-hidden');
        this.popoverEl.hidden = false;
        this.triggerBtn.setAttribute('aria-expanded', 'true');
        this.triggerBtn.classList.add('is-active');
        this.attachDocumentDismissListeners();
    }

    /**
     * Closes the basemap picker popover and detaches document-level dismiss listeners.
     */
    close(): void {
        if (!this.popoverOpen) return;
        this.popoverOpen = false;
        if (this.popoverEl) {
            this.popoverEl.classList.add('mv-hidden');
            this.popoverEl.hidden = true;
        }
        if (this.triggerBtn) {
            this.triggerBtn.setAttribute('aria-expanded', 'false');
            this.triggerBtn.classList.remove('is-active');
        }
        this.detachDocumentDismissListeners();
    }

    /**
     * Toggles the basemap picker popover open or closed.
     */
    toggle(): void {
        if (this.popoverOpen) {
            this.close();
        } else {
            this.open();
        }
    }

    /**
     * Replaces the list of available basemap sources and re-renders the popover list.
     * @param sources Updated basemap source definitions.
     * @param activeIndex Optional new active source index.
     */
    setSources(sources: TileSource[], activeIndex?: number): void {
        this.sources = [...sources];
        this.activeIndex = this.clampSourceIndex(
            activeIndex ?? this.activeIndex,
        );
        this.renderSourceList();
        this.syncTriggerAndHybridUi();
    }

    /**
     * Updates the highlighted active basemap index without re-firing `onSelectSource`.
     * @param index Active source index in `sources`.
     */
    setActiveIndex(index: number): void {
        this.activeIndex = this.clampSourceIndex(index);
        this.syncActiveItemsUi();
        this.syncTriggerAndHybridUi();
    }

    /**
     * Updates the Hybrid overlay opacity slider value without re-firing `onHybridOpacityChange`.
     * @param opacity Overlay opacity clamped to `[0, 1]`.
     */
    setHybridOpacity(opacity: number): void {
        this.hybridOpacity = clamp(opacity, 0, 1);
        this.syncHybridSliderUi();
    }

    /**
     * Mounts the basemap switcher pill and collapsible popover into `map`.
     * @param map MapLibre map instance receiving this control.
     * @returns Control container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        const doc = getOwnerDocument(map);
        this.doc = doc;
        const isMobile = resolveIsMobile(this.options.isMobile);

        const container = createDocElement(doc, 'div');
        container.classList.add('maplibregl-ctrl', 'mv-hud-basemap-switcher');
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        this.container = container;
        this.cleanupIsolation = isolateMapEvents(container);

        // Trigger pill button
        const triggerBtn = createDocElement(doc, 'button');
        triggerBtn.type = 'button';
        triggerBtn.classList.add(
            'mv-hud-btn',
            'mv-hud-pill',
            'mv-hud-basemap-trigger',
        );
        if (isMobile) {
            triggerBtn.classList.add('is-mobile');
        }
        triggerBtn.setAttribute('aria-haspopup', 'dialog');
        triggerBtn.setAttribute('aria-expanded', 'false');
        triggerBtn.setAttribute('aria-label', 'Switch basemap');
        triggerBtn.title = 'Switch basemap';

        const leadingIcon = createDocElement(doc, 'span');
        leadingIcon.classList.add('mv-hud-basemap-trigger-icon');
        leadingIcon.setAttribute('aria-hidden', 'true');
        applyLucideIcon(leadingIcon, 'layers');
        triggerBtn.appendChild(leadingIcon);

        const labelSpan = createDocElement(doc, 'span');
        labelSpan.classList.add('mv-hud-basemap-current-name');
        triggerBtn.appendChild(labelSpan);

        const chevronSpan = createDocElement(doc, 'span');
        chevronSpan.classList.add('mv-hud-basemap-chevron');
        chevronSpan.setAttribute('aria-hidden', 'true');
        applyLucideIcon(chevronSpan, 'chevron-down');
        triggerBtn.appendChild(chevronSpan);

        triggerBtn.addEventListener('click', () => {
            this.toggle();
        });

        container.appendChild(triggerBtn);
        this.triggerBtn = triggerBtn;
        this.triggerLabelEl = labelSpan;

        // Popover container
        const popover = createDocElement(doc, 'div');
        popover.classList.add(
            'mv-hud-popover',
            'mv-hud-basemap-popover',
            'mv-hidden',
        );
        popover.hidden = true;
        popover.setAttribute('role', 'dialog');
        popover.setAttribute('aria-label', 'Basemap switcher');

        const listEl = createDocElement(doc, 'div');
        listEl.classList.add('mv-hud-basemap-list');
        listEl.setAttribute('role', 'radiogroup');
        listEl.setAttribute('aria-label', 'Basemap sources');
        popover.appendChild(listEl);

        // Hybrid overlay opacity slider section
        const hybridSection = createDocElement(doc, 'div');
        hybridSection.classList.add('mv-hud-hybrid-opacity', 'mv-hidden');
        hybridSection.hidden = true;

        const hybridHeader = createDocElement(doc, 'div');
        hybridHeader.classList.add('mv-hud-hybrid-opacity-header');

        const hybridLabel = createDocElement(doc, 'label');
        hybridLabel.classList.add('mv-hud-hybrid-opacity-label');
        hybridLabel.textContent = 'Overlay opacity';

        const hybridValue = createDocElement(doc, 'span');
        hybridValue.classList.add('mv-hud-hybrid-opacity-value');
        hybridHeader.appendChild(hybridLabel);
        hybridHeader.appendChild(hybridValue);
        hybridSection.appendChild(hybridHeader);

        const slider = createDocElement(doc, 'input');
        slider.type = 'range';
        slider.classList.add('mv-hud-hybrid-opacity-slider');
        slider.min = '0';
        slider.max = '1';
        slider.step = '0.05';
        slider.setAttribute('aria-label', 'Hybrid overlay opacity');
        slider.addEventListener('input', () => {
            const parsed = Number(slider.value);
            if (!Number.isFinite(parsed)) return;
            this.hybridOpacity = clamp(parsed, 0, 1);
            this.syncHybridSliderUi();
            this.options.onHybridOpacityChange?.(this.hybridOpacity);
        });
        hybridSection.appendChild(slider);

        popover.appendChild(hybridSection);
        container.appendChild(popover);

        this.popoverEl = popover;
        this.listEl = listEl;
        this.hybridSectionEl = hybridSection;
        this.hybridSliderEl = slider;
        this.hybridValueEl = hybridValue;

        this.renderSourceList();
        this.syncTriggerAndHybridUi();

        return container;
    }

    /**
     * Closes the popover, removes document-level and isolation listeners, and removes the DOM node.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        this.close();
        this.detachDocumentDismissListeners();
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
        this.triggerBtn = null;
        this.triggerLabelEl = null;
        this.popoverEl = null;
        this.listEl = null;
        this.hybridSectionEl = null;
        this.hybridSliderEl = null;
        this.hybridValueEl = null;
        this.doc = null;
    }

    private clampSourceIndex(index: number): number {
        if (this.sources.length === 0) return 0;
        if (!Number.isInteger(index) || index < 0) return 0;
        return Math.min(index, this.sources.length - 1);
    }

    private attachDocumentDismissListeners(): void {
        if (!this.doc || this.docListenersAttached) return;
        this.doc.addEventListener('keydown', this.handleDocumentKeyDown, {
            capture: true,
        });
        this.doc.addEventListener(
            'pointerdown',
            this.handleDocumentPointerDown,
        );
        this.doc.addEventListener('mousedown', this.handleDocumentPointerDown);
        this.docListenersAttached = true;
    }

    private detachDocumentDismissListeners(): void {
        if (!this.doc || !this.docListenersAttached) return;
        this.doc.removeEventListener('keydown', this.handleDocumentKeyDown, {
            capture: true,
        });
        this.doc.removeEventListener(
            'pointerdown',
            this.handleDocumentPointerDown,
        );
        this.doc.removeEventListener(
            'mousedown',
            this.handleDocumentPointerDown,
        );
        this.docListenersAttached = false;
    }

    private renderSourceList(): void {
        if (!this.doc || !this.listEl) return;
        const doc = this.doc;
        const isMobile = resolveIsMobile(this.options.isMobile);
        this.listEl.replaceChildren();

        for (let i = 0; i < this.sources.length; i++) {
            const source = this.sources[i];
            const info = classifyBasemapSource(source);
            const isActive = i === this.activeIndex;

            const itemBtn = createDocElement(doc, 'button');
            itemBtn.type = 'button';
            itemBtn.classList.add('mv-hud-basemap-item');
            if (isMobile) {
                itemBtn.classList.add('is-mobile');
            }
            if (isActive) {
                itemBtn.classList.add('is-active');
            }
            itemBtn.setAttribute('role', 'radio');
            itemBtn.setAttribute('aria-checked', isActive ? 'true' : 'false');
            itemBtn.dataset.sourceIndex = String(i);
            itemBtn.dataset.basemapKind = info.kind;
            itemBtn.dataset.styleCategory = info.category;

            const iconSpan = createDocElement(doc, 'span');
            iconSpan.classList.add('mv-hud-basemap-item-icon');
            iconSpan.setAttribute('aria-hidden', 'true');
            applyLucideIcon(iconSpan, info.icon);
            itemBtn.appendChild(iconSpan);

            const nameSpan = createDocElement(doc, 'span');
            nameSpan.classList.add('mv-hud-basemap-item-name');
            nameSpan.textContent = source.name;
            itemBtn.appendChild(nameSpan);

            const badgeSpan = createDocElement(doc, 'span');
            badgeSpan.classList.add(
                'mv-hud-basemap-item-badge',
                `mv-kind-${info.kind}`,
            );
            badgeSpan.textContent = info.badge;
            itemBtn.appendChild(badgeSpan);

            itemBtn.addEventListener('click', () => {
                this.activeIndex = i;
                this.syncActiveItemsUi();
                this.syncTriggerAndHybridUi();
                this.options.onSelectSource(i, source);
                if (this.options.closeOnSelect && !info.isHybrid) {
                    this.close();
                }
            });

            this.listEl.appendChild(itemBtn);
        }
    }

    private syncActiveItemsUi(): void {
        if (!this.listEl) return;
        const buttons = Array.from(
            this.listEl.querySelectorAll<HTMLButtonElement>(
                '.mv-hud-basemap-item',
            ),
        );
        for (const btn of buttons) {
            const idx = Number(btn.dataset.sourceIndex);
            const isActive = idx === this.activeIndex;
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-checked', isActive ? 'true' : 'false');
        }
    }

    private syncTriggerAndHybridUi(): void {
        const activeSource = this.sources[this.activeIndex];
        if (this.triggerLabelEl) {
            this.triggerLabelEl.textContent = activeSource?.name ?? 'Basemap';
        }
        const isHybrid = activeSource
            ? classifyBasemapSource(activeSource).isHybrid
            : false;

        if (this.hybridSectionEl) {
            this.hybridSectionEl.classList.toggle('mv-hidden', !isHybrid);
            this.hybridSectionEl.hidden = !isHybrid;
        }
        this.syncHybridSliderUi();
    }

    private syncHybridSliderUi(): void {
        if (this.hybridSliderEl) {
            this.hybridSliderEl.value = String(this.hybridOpacity);
        }
        if (this.hybridValueEl) {
            this.hybridValueEl.textContent = `${Math.round(this.hybridOpacity * 100)}%`;
        }
    }
}

/**
 * Obsidian-native MapLibre `IControl` for real-time GPS centering and follow
 * tracking with explicit `idle`, `locating`, `following`, and `error` states.
 */
export class MvLocateControl implements IControl {
    private readonly options: MvLocateOptions;
    private state: LocateControlState;
    private customMessage: string | null = null;
    private container: HTMLDivElement | null = null;
    private button: HTMLButtonElement | null = null;
    private cleanupIsolation: (() => void) | null = null;

    /**
     * Creates a GPS locate/follow HUD control.
     * @param options Optional initial tracking state, click handler, and mobile override.
     */
    constructor(options: MvLocateOptions = {}) {
        this.options = options;
        this.state = options.initialState ?? 'idle';
    }

    /**
     * Returns the default corner placement for this control (`'bottom-right'`).
     * @returns `'bottom-right'`.
     */
    getDefaultPosition(): ControlPosition {
        return 'bottom-right';
    }

    /**
     * Returns the current tracking state of the control.
     * @returns Current {@link LocateControlState}.
     */
    getState(): LocateControlState {
        return this.state;
    }

    /**
     * Transitions the locate control to a new state and refreshes its icon,
     * ARIA attributes, CSS classes, and tooltip.
     * @param state Next tracking state (`'idle'`, `'locating'`, `'following'`, or `'error'`).
     * @param message Optional custom tooltip/status message overriding the default for `state`.
     */
    setState(state: LocateControlState, message?: string): void {
        this.state = state;
        this.customMessage = message ?? null;
        this.syncStateUi();
    }

    /**
     * Mounts the locate button into `map`.
     * @param map MapLibre map instance receiving this control.
     * @returns Control container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        const doc = getOwnerDocument(map);
        const isMobile = resolveIsMobile(this.options.isMobile);

        const container = createDocElement(doc, 'div');
        container.classList.add(
            'maplibregl-ctrl',
            'mv-hud-group',
            'mv-hud-locate',
        );
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        this.container = container;
        this.cleanupIsolation = isolateMapEvents(container);

        const btn = createHudButton(doc, {
            extraClasses: ['mv-hud-locate-btn'],
            ariaLabel: 'Go to current location',
            title: 'Go to current location',
            isMobile,
        });
        btn.addEventListener('click', () => {
            this.options.onLocateClick?.(this.state);
        });
        container.appendChild(btn);
        this.button = btn;

        this.syncStateUi();

        return container;
    }

    /**
     * Detaches listeners and removes the locate control element.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
        this.button = null;
    }

    private syncStateUi(): void {
        if (!this.button) return;

        let iconName: string;
        let defaultLabel: string;
        let pressed: boolean;

        switch (this.state) {
            case 'locating':
                iconName = 'locate-fixed';
                defaultLabel = 'Locating current position';
                pressed = true;
                break;
            case 'following':
                iconName = 'locate-fixed';
                defaultLabel = 'Following current location';
                pressed = true;
                break;
            case 'error':
                iconName = 'locate-off';
                defaultLabel = 'Location unavailable';
                pressed = false;
                break;
            case 'idle':
            default:
                iconName = 'locate';
                defaultLabel = 'Go to current location';
                pressed = false;
                break;
        }

        const label = this.customMessage ?? defaultLabel;
        applyLucideIcon(this.button, iconName);
        this.button.dataset.state = this.state;
        this.button.setAttribute('aria-label', label);
        this.button.title = label;
        this.button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        this.button.classList.toggle('mv-busy', this.state === 'locating');
        this.button.classList.toggle('is-active', this.state === 'following');
        this.button.classList.toggle('is-error', this.state === 'error');
    }
}

/**
 * Generic MapLibre `IControl` adapter that hosts any Obsidian or Svelte panel
 * (`ViewControlsPanel`, `CartographicLegend`, `LayerManager`, `PinDropSheet`
 * trigger, search bar, or custom toolbar) inside a MapLibre control corner with
 * pointer/wheel event isolation and clean `onRemove()` teardown.
 */
export class MvSvelteHostControl implements IControl {
    private readonly options: MvSvelteHostOptions;
    private container: HTMLDivElement | null = null;
    private mountTeardown: (() => void) | null = null;
    private cleanupIsolation: (() => void) | null = null;
    private mounted = false;

    /**
     * Creates a Svelte/Obsidian panel host control.
     * @param options Mount callback, optional teardown callback, positioning, and event isolation settings.
     */
    constructor(options: MvSvelteHostOptions) {
        this.options = options;
    }

    /**
     * Returns the configured default MapLibre control corner (default `'top-left'`).
     * @returns Corner {@link ControlPosition}.
     */
    getDefaultPosition(): ControlPosition {
        return this.options.defaultPosition ?? 'top-left';
    }

    /**
     * Returns the active host wrapper element, or `null` when not mounted.
     * @returns Host `HTMLDivElement` or `null`.
     */
    getContainer(): HTMLElement | null {
        return this.container;
    }

    /**
     * Creates the host container in the map's `ownerDocument`, attaches pointer/wheel
     * isolation, and invokes the `mount` callback.
     * @param map MapLibre map instance receiving this control.
     * @returns Host container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        const doc = getOwnerDocument(map);
        const isMobile = resolveIsMobile(this.options.isMobile);

        const container = createDocElement(doc, 'div');
        container.classList.add('maplibregl-ctrl', 'mv-hud-svelte-host');
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        if (this.options.className) {
            for (const cls of this.options.className
                .split(/\s+/)
                .filter(Boolean)) {
                container.classList.add(cls);
            }
        }
        if (this.options.ariaLabel) {
            container.setAttribute('role', 'region');
            container.setAttribute('aria-label', this.options.ariaLabel);
        }

        if (this.options.isolateEvents !== false) {
            this.cleanupIsolation = isolateMapEvents(container);
        }

        this.container = container;
        this.mounted = true;

        const teardown = this.options.mount(container, map);
        this.mountTeardown = typeof teardown === 'function' ? teardown : null;

        return container;
    }

    /**
     * Runs the mount teardown and `onUnmount` callbacks once, detaches event
     * isolation listeners, and removes the host element from the DOM.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        if (this.mounted) {
            this.mounted = false;
            const teardown = this.mountTeardown;
            this.mountTeardown = null;
            teardown?.();
            this.options.onUnmount?.();
        }
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
    }
}

/**
 * Obsidian-themed dynamic metric/imperial scale bar MapLibre `IControl`.
 * Updates automatically on `'zoom'`, `'move'`, and `'resize'` events and uses
 * custom `.mv-hud-scale-*` classes to avoid MapLibre default CSS clashes.
 *
 * @remarks
 * Estimates live center-of-viewport ground resolution by unprojecting two points
 * horizontally across the container midpoint and computing their Haversine
 * great-circle distance (falling back to the 512 px Web Mercator zoom/latitude
 * formula in headless tests), then applies 1-2-5 cartographic rounding via
 * {@link computeScaleBarSpec}. Clicking or pressing `Enter`/`Space` on the pill
 * toggles between `'metric'` and `'imperial'` when `clickableToggleUnit !== false`.
 */
export class MvScaleBarControl implements IControl {
    private readonly options: MvScaleBarOptions;
    private readonly maxWidthPx: number;
    private unit: ScaleBarUnit;
    private map: MapLibreMap | null = null;
    private container: HTMLDivElement | null = null;
    private labelEl: HTMLSpanElement | null = null;
    private barEl: HTMLDivElement | null = null;
    private currentSpec: ScaleBarSpec | null = null;
    private cleanupIsolation: (() => void) | null = null;

    private readonly handleMapChange = (): void => {
        this.update();
    };

    /**
     * Creates a dynamic metric/imperial scale bar control.
     * @param options Optional maximum bar width, initial unit system, and toggle settings.
     */
    constructor(options: MvScaleBarOptions = {}) {
        this.options = options;
        this.maxWidthPx =
            typeof options.maxWidthPx === 'number' &&
            Number.isFinite(options.maxWidthPx) &&
            options.maxWidthPx > 0
                ? options.maxWidthPx
                : 100;
        this.unit = options.unit ?? 'metric';
    }

    /**
     * Returns the default corner placement for this control (`'bottom-left'`).
     * @returns `'bottom-left'`.
     */
    getDefaultPosition(): ControlPosition {
        return 'bottom-left';
    }

    /**
     * Returns the currently active unit system (`'metric'` or `'imperial'`).
     * @returns Current {@link ScaleBarUnit}.
     */
    getUnit(): ScaleBarUnit {
        return this.unit;
    }

    /**
     * Switches the scale bar unit system and immediately recalculates the bar.
     * @param unit Target unit system (`'metric'` or `'imperial'`).
     */
    setUnit(unit: ScaleBarUnit): void {
        if (this.unit === unit) return;
        this.unit = unit;
        this.update();
        this.options.onUnitChange?.(unit);
    }

    /**
     * Returns the most recently computed {@link ScaleBarSpec}, or `null` if unmounted.
     * @returns Last computed {@link ScaleBarSpec} or `null`.
     */
    getCurrentSpec(): ScaleBarSpec | null {
        return this.currentSpec;
    }

    /**
     * Mounts the scale bar pill into `map` and subscribes to `'zoom'`, `'move'`,
     * and `'resize'` events.
     * @param map MapLibre map instance receiving this control.
     * @returns Control container element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        this.map = map;
        const doc = getOwnerDocument(map);

        const container = createDocElement(doc, 'div');
        container.classList.add('maplibregl-ctrl', 'mv-hud-scale-bar');
        container.setAttribute('role', 'status');
        container.setAttribute('aria-live', 'off');

        const pill = createDocElement(doc, 'div');
        pill.classList.add('mv-hud-scale-pill');

        const labelEl = createDocElement(doc, 'span');
        labelEl.classList.add('mv-hud-scale-label');
        pill.appendChild(labelEl);

        const barEl = createDocElement(doc, 'div');
        barEl.classList.add('mv-hud-scale-line');
        pill.appendChild(barEl);

        if (this.options.clickableToggleUnit !== false) {
            pill.classList.add('is-clickable');
            pill.setAttribute('role', 'button');
            pill.setAttribute('tabindex', '0');
            pill.title = 'Click to switch between metric and imperial units';
            pill.setAttribute('aria-label', 'Toggle scale bar units');

            const toggleUnit = (): void => {
                this.setUnit(this.unit === 'metric' ? 'imperial' : 'metric');
            };
            pill.addEventListener('click', toggleUnit);
            pill.addEventListener('keydown', (ev: KeyboardEvent) => {
                if (ev.key === 'Enter' || ev.key === ' ') {
                    ev.preventDefault();
                    toggleUnit();
                }
            });
            this.cleanupIsolation = isolateMapEvents(container);
        }

        container.appendChild(pill);
        this.container = container;
        this.labelEl = labelEl;
        this.barEl = barEl;

        map.on('zoom', this.handleMapChange);
        map.on('move', this.handleMapChange);
        map.on('resize', this.handleMapChange);

        this.update();

        return container;
    }

    /**
     * Recomputes the scale bar from the current map viewport and updates the DOM.
     */
    update(): void {
        if (!this.map || !this.container || !this.labelEl || !this.barEl) {
            return;
        }
        const mpp = computeMapMetersPerPixel(this.map, this.maxWidthPx);
        const spec = computeScaleBarSpec(mpp, this.maxWidthPx, this.unit);
        this.currentSpec = spec;

        if (spec.widthPx <= 0 || !spec.label) {
            this.container.classList.add('mv-hidden');
            return;
        }

        this.container.classList.remove('mv-hidden');
        this.container.dataset.unit = this.unit;
        this.labelEl.textContent = spec.label;
        this.barEl.style.setProperty('width', `${spec.widthPx}px`);
    }

    /**
     * Detaches map and DOM listeners and removes the scale bar element.
     * @param _map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    onRemove(_map?: MapLibreMap): void {
        if (this.map) {
            this.map.off('zoom', this.handleMapChange);
            this.map.off('move', this.handleMapChange);
            this.map.off('resize', this.handleMapChange);
        }
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        this.container?.remove();
        this.container = null;
        this.labelEl = null;
        this.barEl = null;
        this.map = null;
        this.currentSpec = null;
    }
}
