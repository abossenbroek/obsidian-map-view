/**
 * @module geosearch
 * Unified geocoding and place-search layer supporting local URL/coordinate extraction
 * via {@link UrlConvertor}, direct OpenStreetMap Nominatim REST requests via Obsidian's
 * `requestUrl`, and direct Google Places API (New) REST requests.
 *
 * Security & privacy invariants:
 * - Queries matching URLs, `geo:` URIs, or raw `lat,lng` pairs are handled locally or
 *   short-circuited so they are never leaked to external geocoding providers.
 * - Uses direct REST calls via Obsidian's `requestUrl` (no remote script injection and
 *   no browser CORS issues on Desktop or iOS/Android WKWebView).
 * - Enforces Nominatim's 1 req/s rate limit, request timeout, and `AbortSignal` support.
 * - Redacts API keys and user email addresses from error logs before printing to console.
 */
/// <reference types="google.maps" />
import type * as leaflet from 'leaflet';
import { App, Notice, requestUrl } from 'obsidian';
import * as consts from 'src/consts';
import { FileMarker } from 'src/fileMarker';
import {
    GeoLatLng,
    type GeoLatLngBounds,
    type LatLngLike,
} from 'src/geo/latLng';
import { type PluginSettings } from 'src/settings';
import { UrlConvertor } from 'src/urlConvertor';
import * as utils from 'src/utils';

/** Default OpenStreetMap Nominatim search endpoint. */
export const DEFAULT_NOMINATIM_SEARCH_URL =
    'https://nominatim.openstreetmap.org/search';

/** Minimum interval in milliseconds between OpenStreetMap Nominatim requests (usage policy). */
const MIN_OSM_REQUEST_INTERVAL_MS = 1000;

/** Default network timeout in milliseconds for external geocoding requests. */
const DEFAULT_GEOCODE_TIMEOUT_MS = 10_000;

interface GooglePlacesApiResponse {
    places?: utils.GooglePlacesApiPlace[];
}

interface NominatimPlaceRecord {
    lat?: string | number;
    lon?: string | number;
    display_name?: string;
}

type SettingsWithOptionalOsmUrl = PluginSettings & {
    osmSearchUrl?: string;
};

/**
 * Minimal viewport bounds contract accepted by {@link GeoSearcher.search} to
 * bias geocoding results around the current map center.
 */
export interface SearchAreaLike {
    /** Return the geographic center of the search area. */
    getCenter(): LatLngLike;
}

/**
 * Normalized location search result returned by {@link GeoSearcher}, {@link nominatimSearch},
 * {@link googlePlacesSearch}, or vault marker suggestions.
 */
export class GeoSearchResult {
    /** Display label presented in suggestion lists and CLI output. */
    name: string;
    /** Geographic coordinate of the result (runtime {@link GeoLatLng}; accepts legacy `leaflet.LatLng` during staged transition). */
    location: GeoLatLng | leaflet.LatLng;
    /** Origin category distinguishing external geocoder hits, parsed URLs, and existing vault markers. */
    resultType: 'searchResult' | 'url' | 'existingMarker';
    /** Reference to the matched vault marker when `resultType` is `'existingMarker'`. */
    existingMarker?: FileMarker;
    /** Optional provider-specific metadata (e.g. Google Places fields) for template expansion. */
    extraLocationData?: utils.ExtraLocationData;
}

const URL_OR_GEO_PREFIX_PATTERN = /^(?:https?:\/\/|geo:)/i;
const RAW_COORDINATES_PATTERN =
    /^[+-]?(?:\d+\.?\d*|\.\d+)\s*,\s*[+-]?(?:\d+\.?\d*|\.\d+)$/;

function redactSensitiveText(value: unknown, secrets: string[] = []): string {
    let text =
        value instanceof Error
            ? value.message
            : typeof value === 'string'
              ? value
              : typeof value === 'number' || typeof value === 'boolean'
                ? String(value)
                : 'Unknown error';
    text = text.replace(/((?:api_?)?key=)[^&\s'"]+/gi, '$1[REDACTED]');
    text = text.replace(/(email=)[^&\s'"]+/gi, '$1[REDACTED]');
    for (const secret of secrets) {
        if (!secret) continue;
        text = text.split(secret).join('[REDACTED]');
        const encoded = encodeURIComponent(secret);
        if (encoded !== secret) {
            text = text.split(encoded).join('[REDACTED]');
        }
    }
    return text;
}

function createAbortError(message: string): Error {
    const err = new Error(message);
    err.name = 'AbortError';
    return err;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted) {
        return Promise.resolve(false);
    }
    if (ms <= 0) {
        return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
        const onAbort = () => {
            window.clearTimeout(timer);
            resolve(false);
        };
        const timer = window.setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve(true);
        }, ms);
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}

async function withTimeoutAndAbort<T>(
    operation: () => Promise<T>,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<T> {
    if (signal?.aborted) {
        throw createAbortError('Geocoding request aborted');
    }
    const opPromise = operation();
    let timer: number | null = null;
    let onAbort: (() => void) | null = null;

    const racePromise = new Promise<never>((_resolve, reject) => {
        if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
            timer = window.setTimeout(() => {
                reject(
                    new Error(
                        `Geocoding request timed out after ${timeoutMs}ms`,
                    ),
                );
            }, timeoutMs);
        }
        if (signal) {
            onAbort = () => {
                reject(createAbortError('Geocoding request aborted'));
            };
            signal.addEventListener('abort', onAbort, { once: true });
        }
    });

    try {
        return await Promise.race([opPromise, racePromise]);
    } finally {
        if (timer !== null) {
            window.clearTimeout(timer);
        }
        if (signal && onAbort) {
            signal.removeEventListener('abort', onAbort);
        }
        // Prevent unhandled rejection if the underlying request settles after abort/timeout
        void opPromise.catch(() => {
            /* intentionally ignored after abort/timeout */
        });
    }
}

function resolveNominatimEndpoint(settings: PluginSettings): URL {
    const raw = (settings as SettingsWithOptionalOsmUrl).osmSearchUrl?.trim();
    if (raw) {
        try {
            const parsed = new URL(raw);
            if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
                return parsed;
            }
        } catch {
            // Fall through to default Nominatim endpoint
        }
    }
    return new URL(DEFAULT_NOMINATIM_SEARCH_URL);
}

/**
 * Queries OpenStreetMap Nominatim (or a configured custom `osmSearchUrl` endpoint)
 * directly via Obsidian's `requestUrl`, enforcing timeouts, optional `AbortSignal`
 * cancellation, coordinate finiteness validation, and result count caps.
 *
 * @param query Free-text place query.
 * @param settings Plugin settings providing `osmUser` and optional custom `osmSearchUrl`.
 * @param signal Optional `AbortSignal` to cancel the request.
 * @param timeoutMs Maximum duration in milliseconds to wait before aborting (defaults to `10000`).
 * @returns Promise resolving to matching {@link GeoSearchResult} entries (empty on abort, error, or invalid response).
 */
export async function nominatimSearch(
    query: string,
    settings: PluginSettings,
    signal?: AbortSignal,
    timeoutMs: number = DEFAULT_GEOCODE_TIMEOUT_MS,
): Promise<GeoSearchResult[]> {
    const trimmed = query.trim();
    if (!trimmed || !settings.osmUser || signal?.aborted) {
        return [];
    }

    const endpoint = resolveNominatimEndpoint(settings);
    endpoint.searchParams.set('q', trimmed);
    endpoint.searchParams.set('format', 'json');
    endpoint.searchParams.set(
        'limit',
        String(consts.MAX_EXTERNAL_SEARCH_SUGGESTIONS),
    );
    endpoint.searchParams.set('email', settings.osmUser);

    try {
        const response = await withTimeoutAndAbort(
            () =>
                requestUrl({
                    url: endpoint.toString(),
                    method: 'GET',
                    headers: {
                        Accept: 'application/json',
                    },
                    throw: false,
                }),
            timeoutMs,
            signal,
        );

        if (signal?.aborted) {
            return [];
        }
        if (response.status < 200 || response.status >= 300) {
            console.error(
                'Map View: OpenStreetMap Nominatim search failed with status:',
                response.status,
            );
            return [];
        }

        const payload: unknown =
            response.text && response.text.trim().length > 0
                ? JSON.parse(response.text)
                : response.json;

        const records: unknown[] = Array.isArray(payload)
            ? payload
            : payload && typeof payload === 'object'
              ? [payload]
              : [];

        const results: GeoSearchResult[] = [];
        for (const rawRecord of records) {
            if (results.length >= consts.MAX_EXTERNAL_SEARCH_SUGGESTIONS) {
                break;
            }
            if (!rawRecord || typeof rawRecord !== 'object') {
                continue;
            }
            const record = rawRecord as NominatimPlaceRecord;
            const lat = Number(record.lat);
            const lng = Number(record.lon);
            const label =
                typeof record.display_name === 'string'
                    ? record.display_name.trim()
                    : '';
            if (
                !Number.isFinite(lat) ||
                !Number.isFinite(lng) ||
                label.length === 0
            ) {
                continue;
            }
            results.push({
                name: label,
                location: new GeoLatLng(lat, lng),
                resultType: 'searchResult',
            });
        }
        return results;
    } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') {
            return [];
        }
        console.error(
            'Map View: OpenStreetMap Nominatim search failed:',
            redactSensitiveText(e, [settings.osmUser]),
        );
        return [];
    }
}

/**
 * Coordinates location searches across {@link UrlConvertor} rules and the configured
 * external geocoding provider (`'osm'` Nominatim or `'google'` Places API).
 */
export class GeoSearcher {
    private osmEnabled = false;
    private nextOsmAllowedAt = 0;
    private settings: PluginSettings;
    private urlConvertor: UrlConvertor;

    /**
     * Initializes the searcher with the active provider from plugin settings.
     * When `settings.searchProvider` is `'osm'` and `settings.osmUser` is empty, displays an
     * Obsidian `Notice` and leaves the Nominatim provider disabled per Nominatim policy.
     *
     * @param app Obsidian App instance forwarded to {@link UrlConvertor}.
     * @param settings Current plugin settings controlling provider selection and credentials.
     */
    constructor(app: App, settings: PluginSettings) {
        this.settings = settings;
        this.urlConvertor = new UrlConvertor(app, settings);
        if (settings.searchProvider == 'osm') {
            if (!settings.osmUser) {
                new Notice(
                    'Map View: the OpenStreetMap geosearch requires a user email address. Set one in the settings to be able to use this feature.',
                    5000,
                );
                return;
            }
            this.osmEnabled = true;
        }
    }

    /**
     * Reserve the next rate-limited request slot for Nominatim so rapid calls
     * on the same {@link GeoSearcher} instance never exceed 1 request/second.
     * @param signal Optional `AbortSignal` to abort while waiting for the slot.
     * @returns `true` when the slot was acquired, or `false` if aborted.
     */
    private async waitForOsmRateLimitSlot(
        signal?: AbortSignal,
    ): Promise<boolean> {
        if (signal?.aborted) {
            return false;
        }
        const now = Date.now();
        const scheduledAt = Math.max(now, this.nextOsmAllowedAt);
        const waitMs = scheduledAt - now;
        this.nextOsmAllowedAt = scheduledAt + MIN_OSM_REQUEST_INTERVAL_MS;
        if (waitMs > 0) {
            const completed = await sleepAbortable(waitMs, signal);
            if (!completed) {
                return false;
            }
        }
        return !signal?.aborted;
    }

    /**
     * Searches for locations matching `query`.
     *
     * Behavior & invariants:
     * - First evaluates configured URL parsing rules via {@link UrlConvertor.parseLocationFromUrl};
     *   if matched, returns immediately without contacting external geocoders.
     * - Short-circuits queries starting with `http://`, `https://`, `geo:`, or raw `lat,lng`
     *   coordinate pairs so unmatched URLs/coordinates are never sent to third-party APIs.
     * - For `'google'`, calls {@link googlePlacesSearch} biased around `searchArea`'s center
     *   and logs only API-key-redacted errors on failure.
     * - For `'osm'`, queries Nominatim via {@link nominatimSearch} with rate-limit spacing
     *   and truncates results to {@link consts.MAX_EXTERNAL_SEARCH_SUGGESTIONS}.
     *
     * @param query Free-text place query, URL, or coordinate string.
     * @param searchArea Optional map viewport bounds used to bias Google Places results around its center.
     * @param signal Optional `AbortSignal` to cancel an in-flight geocoding request.
     * @returns Promise resolving to an array of {@link GeoSearchResult} matches (empty if none, aborted, or on error).
     */
    async search(
        query: string,
        searchArea: GeoLatLngBounds | SearchAreaLike | null = null,
        signal?: AbortSignal,
    ): Promise<GeoSearchResult[]> {
        let results: GeoSearchResult[] = [];
        const trimmedQuery = query.trim();

        if (!trimmedQuery || signal?.aborted) {
            return results;
        }

        // Parsed URL result — short-circuit so URLs/coordinates are never sent to external geocoders
        const parsedResultOrPromise =
            this.urlConvertor.parseLocationFromUrl(query);
        if (parsedResultOrPromise) {
            const parsedResult =
                parsedResultOrPromise instanceof Promise
                    ? await parsedResultOrPromise
                    : parsedResultOrPromise;
            if (parsedResult) {
                results.push({
                    name: `Parsed from ${parsedResult.ruleName}: ${parsedResult.location.lat}, ${parsedResult.location.lng}`,
                    location: GeoLatLng.from(parsedResult.location),
                    resultType: 'url',
                });
            }
            return results;
        }

        if (
            URL_OR_GEO_PREFIX_PATTERN.test(trimmedQuery) ||
            RAW_COORDINATES_PATTERN.test(trimmedQuery)
        ) {
            return results;
        }

        // Google Places REST API (direct REST, zero remote script injection)
        if (this.settings.searchProvider === 'google') {
            if (!this.settings.geocodingApiKey) {
                return results;
            }
            try {
                const placesResults = await googlePlacesSearch(
                    query,
                    this.settings,
                    searchArea?.getCenter() ?? null,
                    signal,
                );
                for (const result of placesResults) {
                    results.push({
                        name: result.name,
                        location: result.location,
                        resultType: 'searchResult',
                        extraLocationData: result.extraLocationData,
                    });
                }
            } catch (e) {
                console.error(
                    'Map View: Google Places search failed:',
                    redactSensitiveText(e, [this.settings.geocodingApiKey]),
                );
            }
        } else if (this.osmEnabled) {
            const acquired = await this.waitForOsmRateLimitSlot(signal);
            if (!acquired) {
                return results;
            }
            results = await nominatimSearch(query, this.settings, signal);
        }

        return results;
    }
}

/**
 * Queries the Google Places API (New) `places:searchText` REST endpoint directly via Obsidian's
 * `requestUrl` helper (avoiding remote script injection).
 *
 * Always requests `displayName`, `formattedAddress`, and `location` in `X-Goog-FieldMask`,
 * merged with any comma-separated field names in `settings.googlePlacesDataFields`.
 * When `centerOfSearch` is supplied, applies a 5 km circular `locationBias`.
 * On network or parse failures, logs a redacted error (never exposing `geocodingApiKey`) and returns `[]`.
 *
 * @param query Free-text search query sent as `textQuery`.
 * @param settings Current plugin settings supplying `searchProvider`, `geocodingApiKey`, and `googlePlacesDataFields`.
 * @param centerOfSearch Optional map center used for a 5 km circular location bias, or `null` for unbiased search.
 * @param signal Optional `AbortSignal` to cancel the request.
 * @returns Promise resolving to matching {@link GeoSearchResult} entries (empty if Google provider/key is unconfigured, aborted, or on error).
 */
export async function googlePlacesSearch(
    query: string,
    settings: PluginSettings,
    centerOfSearch: LatLngLike | null,
    signal?: AbortSignal,
): Promise<GeoSearchResult[]> {
    if (
        settings.searchProvider !== 'google' ||
        !settings.geocodingApiKey ||
        signal?.aborted
    ) {
        return [];
    }
    const googleApiKey = settings.geocodingApiKey;

    // Request body for the new Places API
    const requestBody = {
        textQuery: query,
        // Include locationBias if we have a center of search
        ...(centerOfSearch && {
            locationBias: {
                circle: {
                    center: {
                        latitude: centerOfSearch.lat,
                        longitude: centerOfSearch.lng,
                    },
                    radius: 5000.0, // 5km radius
                },
            },
        }),
    };

    // Places API ("New" - 2025)
    const googleUrl = 'https://places.googleapis.com/v1/places:searchText';

    try {
        const ALWAYS_FIELDS = ['displayName', 'formattedAddress', 'location'];
        // For the query, prepare the fields in the format of places.displayName, places.formattedAddress etc.
        // Add the user fields to the ones we always need.
        const userFields = settings.googlePlacesDataFields
            .split(',')
            .map((field) => field.trim())
            .filter((field) => field !== '');
        const queryFields = ALWAYS_FIELDS.concat(userFields).map(
            (fieldName) => `places.${fieldName}`,
        );
        const response = await withTimeoutAndAbort(
            () =>
                requestUrl({
                    url: googleUrl,
                    method: 'POST',
                    body: JSON.stringify(requestBody),
                    headers: {
                        'Content-Type': 'application/json',
                        'X-Goog-Api-Key': googleApiKey,
                        'X-Goog-FieldMask': queryFields.join(','),
                    },
                    throw: false,
                }),
            DEFAULT_GEOCODE_TIMEOUT_MS,
            signal,
        );

        if (signal?.aborted) {
            return [];
        }
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`HTTP ${response.status}`);
        }

        const jsonContent = (
            response.text && response.text.trim().length > 0
                ? JSON.parse(response.text)
                : response.json
        ) as GooglePlacesApiResponse;

        const results: GeoSearchResult[] = [];
        if (
            jsonContent &&
            'places' in jsonContent &&
            jsonContent.places &&
            jsonContent.places.length > 0
        ) {
            for (const place of jsonContent.places) {
                if (
                    place.location &&
                    typeof place.location.latitude === 'number' &&
                    typeof place.location.longitude === 'number' &&
                    Number.isFinite(place.location.latitude) &&
                    Number.isFinite(place.location.longitude)
                ) {
                    const geolocation = new GeoLatLng(
                        place.location.latitude,
                        place.location.longitude,
                    );

                    const displayName =
                        place.displayName?.text || 'Unknown Place';
                    const address = place.formattedAddress || '';

                    results.push({
                        name: `${displayName} (${address})`,
                        location: geolocation,
                        resultType: 'searchResult',
                        extraLocationData: { googleMapsPlaceData: place },
                    });
                }
            }
        }
        return results;
    } catch (e) {
        if (e instanceof Error && e.name === 'AbortError') {
            return [];
        }
        console.error(
            'Map View: Google Places API error:',
            redactSensitiveText(e, [googleApiKey]),
        );
        return [];
    }
}

/**
 * Returns the effective autocomplete debounce delay in milliseconds for the active search provider.
 * Enforces a minimum 1000 ms floor when using OpenStreetMap Nominatim to comply with its
 * public rate-limiting policy.
 *
 * @param settings Current plugin settings containing `searchProvider` and `searchDelayMs`.
 * @returns Debounce delay in milliseconds.
 */
export function searchDelayMs(settings: PluginSettings) {
    if (
        settings.searchProvider === 'osm' &&
        settings.searchDelayMs < MIN_OSM_REQUEST_INTERVAL_MS
    )
        return MIN_OSM_REQUEST_INTERVAL_MS;
    else return settings.searchDelayMs;
}
