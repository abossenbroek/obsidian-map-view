/**
 * @module consts
 * Shared plugin-wide constants for Obsidian view identifiers, default tile URLs,
 * marker icon and vector path visual presets, coordinate bounds, UI caps, zoom thresholds,
 * and real-time geolocation staleness timing.
 */
import type { VectorPathStyle } from 'src/geo/pathStyle';

/**
 * Engine-agnostic marker icon specification used for Map View pins, search
 * results, routing endpoints, and display rules.
 */
export interface MarkerIconOptions {
    /** Font Awesome / icon-pack prefix (e.g. `'fas'`, `'far'`, `'fab'`). */
    prefix?: string;
    /** Icon identifier (e.g. `'fa-circle'`, `'fa-search'`), short text, or emoji glyph. */
    icon?: string;
    /** Pin background color (named preset or any sanitized CSS color string). */
    markerColor?: string;
    /** Inner icon/glyph CSS color string. */
    iconColor?: string;
    /** Marker silhouette shape (`'circle'`, `'square'`, `'star'`, `'penta'`, `'simple-circle'`, `'emoji-pin'`, or `'emoji'`). */
    shape?:
        | 'circle'
        | 'square'
        | 'star'
        | 'penta'
        | 'simple-circle'
        | 'emoji-pin'
        | 'emoji';
    /** Additional CSS classes appended to the icon element. */
    extraClasses?: string;
    /** Optional short text/number rendered inside the pin instead of an icon. */
    number?: string;
    /** Rotates the icon in degrees. */
    iconRotate?: number;
    /** Whether to prefer SVG rendering for the pin body. */
    svg?: boolean;
    /** Marker opacity (`0`–`1`). */
    opacity?: number;
    /** Optional CSS class name for custom marker wrappers. */
    className?: string;
    /** Optional icon pixel dimensions `[width, height]`. */
    iconSize?: [number, number];
    /** Optional icon anchor pixel coordinates `[x, y]`. */
    iconAnchor?: [number, number];
    /** Optional popup anchor offset `[x, y]`. */
    popupAnchor?: [number, number];
    /** Optional shadow anchor pixel coordinates `[x, y]`. */
    shadowAnchor?: [number, number];
    /** Optional shadow pixel dimensions `[width, height]`. */
    shadowSize?: [number, number];
}

/** Obsidian workspace view-type identifier for the primary full Map View pane. */
export const MAP_VIEW_NAME = 'map';
/** Obsidian workspace view-type identifier for the sidebar Mini Map View pane. */
export const MINI_MAP_VIEW_NAME = 'minimap';

/** Default OpenStreetMap raster tile URL template. */
export const TILES_URL_OPENSTREETMAP =
    'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
/** Marker icon options used for temporary search-result pins. */
export const SEARCH_RESULT_MARKER: MarkerIconOptions = {
    prefix: 'fas',
    icon: 'fa-search',
    markerColor: 'blue',
};
/** Vector polyline style applied to rendered GraphHopper routing paths. */
export const ROUTING_PATH_OPTIONS: VectorPathStyle = {
    color: 'red',
    weight: 6,
};
/** Marker icon options marking the origin point of an active routing query. */
export const ROUTING_SOURCE_MARKER: MarkerIconOptions = {
    prefix: 'fas',
    icon: 'fa-flag',
    markerColor: 'red',
};
/** Marker icon options shown when a marker is temporarily unlocked for drag-repositioning. */
export const UNLOCKED_MARKER: MarkerIconOptions = {
    prefix: 'fas',
    icon: 'fa-up-down-left-right',
    markerColor: SEARCH_RESULT_MARKER.markerColor,
};
/** Default marker icon options for GeoJSON point features. */
export const GEOJSON_MARKER: MarkerIconOptions = {
    prefix: 'fas',
    icon: 'fa-circle',
    markerColor: 'blue',
};

/** Minimum zoom-level delta required before pushing a new entry onto the map view history stack. */
export const HISTORY_SAVE_ZOOM_DIFF = 2;

/** Valid WGS84 latitude range `[min, max]` in degrees. */
export const LAT_LIMITS = [-90, 90];
/** Valid WGS84 longitude range `[min, max]` in degrees. */
export const LNG_LIMITS = [-180, 180];

/** Maximum autocomplete suggestions displayed for Map View query syntax. */
export const MAX_QUERY_SUGGESTIONS = 20;
/** Maximum external geocoder suggestions displayed in the search dropdown. */
export const MAX_EXTERNAL_SEARCH_SUGGESTIONS = 5;
/** Maximum existing vault-marker suggestions displayed in the search dropdown. */
export const MAX_MARKER_SUGGESTIONS = 5;
/** Maximum canonical map zoom level supported across map views (over-zooming beyond native tiles). */
export const MAX_ZOOM = 25;
/** Default native maximum zoom level assumed for raster tile servers when unspecified. */
export const DEFAULT_MAX_TILE_ZOOM = 19;
/** Minimum zoom level applied when centering the map on the user's real-time GPS location. */
export const MIN_REAL_TIME_LOCATION_ZOOM = 13;

/** CSS class name applied to highlight an actively focused marker or layer. */
export const HIGHLIGHT_CLASS_NAME = 'map-view-highlight';

/** Default pixel height for embedded `mapview` code blocks when no height is specified. */
export const DEFAULT_EMBEDDED_HEIGHT = 300;
/** Minimum zoom level used when generating quick-embed map snippets. */
export const MIN_QUICK_EMBED_ZOOM = 8;

/** Minimum map container height (in pixels) required before showing rich marker popups. */
export const MIN_HEIGHT_TO_SHOW_MARKER_POPUP = 400;

/** Duration in milliseconds (60 seconds) after which a real-time GPS fix is treated as stale and cleared. */
export const REAL_TIME_LOCATION_STALE_MS = 60000; // 60 seconds
