/**
 * @module mapState
 * Defines the serializable logical state of a Map View (`MapState`) along with
 * utilities for cloning, merging, pixel-aware equality checking, URL/code-block
 * serialization, and parsing.
 */

import * as leaflet from 'leaflet';
import type { ViewSettings } from './mapContainer';

/**
 * Serializable logical state of a map view, decoupled from the live Leaflet
 * display objects in `MapContainer.display`.
 */
export type MapState = {
    /** Optional human-readable preset name. */
    name: string;
    /** Active Leaflet zoom level. */
    mapZoom: number;
    /** Geographic center of the viewport. */
    mapCenter: leaflet.LatLng;
    /** Filter query string entered by the user or generated from a template. */
    query: string;
    /** True when the last evaluation of `query` threw a parse/runtime error. */
    queryError: boolean;
    /** Zero-based index into `PluginSettings.mapSources`. */
    chosenMapSource: number;
    /**
     * One-shot flag requesting that the next `BaseMapView.setState` call push an
     * entry to Obsidian's navigation history regardless of movement thresholds.
     */
    forceHistorySave: boolean;
    /** When true, updates `query` automatically as the active Markdown note changes. */
    followActiveNote: boolean;
    /**
     * When true, pans/flies the viewport to track real-time GPS updates.
     * Deliberately excluded from URL/code-block/Bases deserialization for privacy.
     */
    followMyLocation: boolean;
    /** Fixed pixel height for embedded maps when `> 0`; `0` uses CSS default sizing. */
    embeddedHeight: number;
    /** Ignore `mapZoom`/`mapCenter` on load and resize, fitting all visible markers instead. */
    autoFit: boolean;
    /** Disable user panning, zooming, and interactive pin-drop on views that support locking. */
    lock: boolean;
    /** Whether to render Obsidian note links between markers as map polylines. */
    showLinks: boolean;
    /** CSS color string applied to link edges and ordered route polylines. */
    linkColor: string;
    /** Permanent marker tooltip placement, or `'off'` to hide labels. */
    markerLabels: 'off' | 'left' | 'right';
    /** Whether Leaflet-Geoman drawing/editing controls are currently enabled. */
    editMode: boolean;
    /** Interactive Google-Maps-style list mode bound to the containing note. */
    listMode?: boolean;
    /** Draw an ordered dashed polyline connecting inline pins in document order. */
    connectOrder?: boolean;
};

/**
 * Legacy `MapState` shape from earlier plugin versions that stored a separate
 * `tags` array prior to the unified `query` syntax.
 */
export type LegacyMapState = MapState & { tags: string[] };

/**
 * Creates a shallow copy of a `MapState` object.
 *
 * @param state Source map state to copy.
 * @returns Shallow clone of `state`.
 */
export function copyState(state: MapState): MapState {
    return Object.assign({}, state);
}

/**
 * Merges a partial state update onto a base `MapState`, ignoring any `null` or
 * `undefined` properties in `state2`, and returns a deep clone via `structuredClone`.
 *
 * @param state1 Base state providing fallback values.
 * @param state2 Partial overrides whose non-nullish properties replace those in `state1`.
 * @returns Deep-cloned `MapState` combining `state1` and defined fields of `state2`.
 */
export function mergeStates(
    state1: MapState,
    state2: Partial<MapState>,
): MapState {
    // Overwrite an existing state with a new one, that may have null or partial values which need to be ignored
    // and taken from the existing state
    const clearedState = Object.fromEntries(
        Object.entries(state2).filter(([_, value]) => value != null),
    );
    return structuredClone({ ...state1, ...clearedState });
}

const xor = (a: unknown, b: unknown): boolean => Boolean(a) !== Boolean(b);

/**
 * Determines whether two `MapState` objects represent visually and logically
 * equivalent map states.
 *
 * When `map` is provided, `mapCenter` coordinates are projected to Leaflet layer
 * pixels at the current zoom and considered equal when within 5 pixels, avoiding
 * spurious state updates from floating-point or sub-pixel drift.
 *
 * @param state1 First map state to compare.
 * @param state2 Second map state to compare.
 * @param map Optional Leaflet map used to project `mapCenter` to pixel coordinates.
 * @returns `true` if both states are equivalent; `false` if either is falsy or any tracked field differs.
 */
export function areStatesEqual(
    state1: MapState,
    state2: MapState,
    map?: leaflet.Map,
) {
    if (!state1 || !state2) return false;
    if (xor(state1.mapCenter, state2.mapCenter)) return false;
    if (state1.mapCenter && map) {
        // To compare locations we need to construct an actual LatLng object because state1 may just
        // be a simple dict and not an actual LatLng.
        // Then, we want to compare their distance in *layer points* and not in meters, because what
        // we care about is how different the two centers look like at the current zoom level.
        const mapCenter1 = new leaflet.LatLng(
            state1.mapCenter.lat,
            state1.mapCenter.lng,
        );
        const mapCenter2 = new leaflet.LatLng(
            state2.mapCenter.lat,
            state2.mapCenter.lng,
        );
        const p1 = map.latLngToLayerPoint(mapCenter1);
        const p2 = map.latLngToLayerPoint(mapCenter2);
        if (p1.distanceTo(p2) > 5) return false;
    }
    return (
        state1.query === state2.query &&
        state1.mapZoom === state2.mapZoom &&
        state1.chosenMapSource === state2.chosenMapSource &&
        state1.embeddedHeight === state2.embeddedHeight &&
        state1.autoFit === state2.autoFit &&
        state1.lock === state2.lock &&
        state1.linkColor == state2.linkColor &&
        state1.showLinks == state2.showLinks &&
        state1.followActiveNote == state2.followActiveNote &&
        state1.followMyLocation == state2.followMyLocation &&
        (state1.markerLabels || 'off') == (state2.markerLabels || 'off') &&
        state1.editMode == state2.editMode &&
        Boolean(state1.listMode) === Boolean(state2.listMode) &&
        Boolean(state1.connectOrder) === Boolean(state2.connectOrder)
    );
}

/**
 * Converts a `MapState` into a flat, JSON- and URL-serializable plain object.
 *
 * Splits `mapCenter` into `centerLat`/`centerLng`, omits transient/privacy-sensitive
 * fields (`followMyLocation`, `followActiveNote`, `editMode`, `forceHistorySave`,
 * `queryError`), and includes optional flags (`embeddedHeight`, `listMode`,
 * `connectOrder`) only when truthy.
 *
 * @param state Map state to serialize.
 * @returns Plain object representation suitable for `JSON.stringify` or query encoding.
 */
export function stateToRawObject(state: MapState) {
    return {
        name: state.name,
        mapZoom: state.mapZoom,
        centerLat: state.mapCenter.lat,
        centerLng: state.mapCenter.lng,
        query: state.query,
        chosenMapSource: state.chosenMapSource,
        autoFit: state.autoFit,
        lock: state.lock,
        showLinks: state.showLinks,
        linkColor: state.linkColor,
        markerLabels: state.markerLabels,
        ...(state.embeddedHeight && { embeddedHeight: state.embeddedHeight }),
        ...(state.listMode ? { listMode: true } : {}),
        ...(state.connectOrder ? { connectOrder: true } : {}),
    };
}

/**
 * Encodes a `MapState` into a deterministically key-sorted URL query string
 * (without a leading `?`) for `obsidian://mapview` protocol links.
 *
 * @param state Map state to encode.
 * @returns URL-encoded query parameter string.
 */
export function stateToUrl(state: MapState) {
    const params = new URLSearchParams();
    const raw = stateToRawObject(state);
    for (const key of Object.keys(raw).sort()) {
        const value = raw[key as keyof typeof raw];
        if (value !== undefined && value !== null) {
            params.set(key, String(value));
        }
    }
    return params.toString();
}

/**
 * Parses an unknown URL/JSON value into a truncated integer, returning `null` if invalid or empty.
 *
 * @param value Raw candidate value.
 * @returns Parsed integer or `null`.
 */
function parseOptionalInt(value: unknown): number | null {
    if (typeof value === 'number')
        return Number.isNaN(value) ? null : Math.trunc(value);
    if (typeof value === 'string' && value.length > 0) {
        const parsed = parseInt(value, 10);
        return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
}

/**
 * Parses an unknown URL/JSON value into a floating-point number, returning `null` if invalid or empty.
 *
 * @param value Raw candidate value.
 * @returns Parsed finite/float number or `null`.
 */
function parseOptionalFloat(value: unknown): number | null {
    if (typeof value === 'number') return Number.isNaN(value) ? null : value;
    if (typeof value === 'string' && value.length > 0) {
        const parsed = parseFloat(value);
        return Number.isNaN(parsed) ? null : parsed;
    }
    return null;
}

/**
 * Parses a boolean or literal `'true'`/`'false'` string, returning `undefined` for other values.
 *
 * @param value Raw candidate value.
 * @returns Parsed boolean, or `undefined` when absent or unrecognized.
 */
function parseOptionalBoolean(value: unknown): boolean | undefined {
    if (typeof value === 'boolean') return value;
    if (value === 'true') return true;
    if (value === 'false') return false;
    return undefined;
}

/**
 * Deserializes a `MapState` from a parsed `obsidian://mapview` parameter object
 * or a parsed `mapview` code-block JSON object.
 *
 * Missing or malformed numeric/coordinate fields become `null`/`undefined` so
 * callers can safely merge the result over `settings.defaultState` via `mergeStates`.
 * `followMyLocation` is intentionally omitted so external links or embedded blocks
 * cannot silently activate live GPS tracking.
 *
 * @param obj Key-value dictionary parsed from URL parameters or JSON.
 * @returns Normalized `MapState` (potentially containing `null`/`undefined` fields intended for `mergeStates`).
 */
export function stateFromParsedUrl(obj: Record<string, unknown>): MapState {
    const lat = parseOptionalFloat(obj?.centerLat);
    const lng = parseOptionalFloat(obj?.centerLng);
    const embeddedHeight = parseOptionalInt(obj?.embeddedHeight);
    const listMode = parseOptionalBoolean(obj?.listMode);
    const connectOrder = parseOptionalBoolean(obj?.connectOrder);
    const markerLabels =
        obj?.markerLabels === 'off' ||
        obj?.markerLabels === 'left' ||
        obj?.markerLabels === 'right'
            ? obj.markerLabels
            : undefined;
    return {
        name: typeof obj?.name === 'string' ? obj.name : undefined,
        mapZoom: obj?.mapZoom ? parseOptionalInt(obj.mapZoom) : null,
        mapCenter:
            lat !== null &&
            lng !== null &&
            !Number.isNaN(lat) &&
            !Number.isNaN(lng)
                ? new leaflet.LatLng(lat, lng)
                : null,
        query: typeof obj?.query === 'string' ? obj.query : undefined,
        chosenMapSource:
            obj?.chosenMapSource != null
                ? parseOptionalInt(obj.chosenMapSource)
                : null,
        autoFit: parseOptionalBoolean(obj?.autoFit),
        lock: parseOptionalBoolean(obj?.lock),
        showLinks:
            obj?.showLinks != null
                ? obj.showLinks === 'true' || obj.showLinks === true
                : false,
        linkColor:
            typeof obj?.linkColor === 'string' ? obj.linkColor : undefined,
        markerLabels,
        ...(embeddedHeight ? { embeddedHeight } : {}),
        ...(listMode !== undefined ? { listMode } : {}),
        ...(connectOrder !== undefined ? { connectOrder } : {}),
    } as MapState;
}

/**
 * Serializes a `MapState` and optional `ViewSettings` overrides into a fenced
 * ```` ```mapview ```` Markdown code block ready to embed in a note.
 *
 * @param state Map state to embed.
 * @param customViewSettings Optional view-control overrides included under `customViewSettings`.
 * @returns Fenced Markdown `mapview` code block string.
 */
export function getCodeBlock(
    state: MapState,
    customViewSettings?: Partial<ViewSettings>,
) {
    const params = JSON.stringify({
        ...stateToRawObject(state),
        ...(customViewSettings ? { customViewSettings } : {}),
    });
    const block = `\`\`\`mapview
${params}
\`\`\``;
    return block;
}
