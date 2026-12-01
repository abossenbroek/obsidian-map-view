/**
 * @module geosearch
 * Unified geocoding and place-search layer supporting local URL/coordinate extraction
 * via {@link UrlConvertor}, OpenStreetMap Nominatim (`leaflet-geosearch`), and direct
 * Google Places API (New) REST requests.
 *
 * Security & privacy invariants:
 * - Queries matching URLs, `geo:` URIs, or raw `lat,lng` pairs are handled locally or
 *   short-circuited so they are never leaked to external geocoding providers.
 * - Uses Google Places REST (`POST https://places.googleapis.com/v1/places:searchText`)
 *   rather than `leaflet-geosearch`'s `GoogleProvider` to avoid remote script injection.
 * - Redacts API keys from error logs before printing to the console.
 */
import * as leaflet from 'leaflet';
import * as geosearch from 'leaflet-geosearch';
import { App, Notice, request } from 'obsidian';
import * as consts from 'src/consts';
import { FileMarker } from 'src/fileMarker';
import { type PluginSettings } from 'src/settings';
import { UrlConvertor } from 'src/urlConvertor';
import * as utils from 'src/utils';

interface GooglePlacesApiResponse {
    places?: utils.GooglePlacesApiPlace[];
}

/**
 * Normalized location search result returned by {@link GeoSearcher}, {@link googlePlacesSearch},
 * or vault marker suggestions.
 */
export class GeoSearchResult {
    /** Display label presented in suggestion lists and CLI output. */
    name: string;
    /** Geographic coordinate of the result. */
    location: leaflet.LatLng;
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

function redactApiKey(value: unknown, apiKey?: string): string {
    let text =
        value instanceof Error
            ? value.message
            : typeof value === 'string'
              ? value
              : typeof value === 'number' || typeof value === 'boolean'
                ? String(value)
                : 'Unknown error';
    text = text.replace(/((?:api_?)?key=)[^&\s'"]+/gi, '$1[REDACTED]');
    if (apiKey) {
        text = text.split(apiKey).join('[REDACTED]');
        const encoded = encodeURIComponent(apiKey);
        if (encoded !== apiKey) {
            text = text.split(encoded).join('[REDACTED]');
        }
    }
    return text;
}

/**
 * Coordinates location searches across {@link UrlConvertor} rules and the configured
 * external geocoding provider (`'osm'` Nominatim or `'google'` Places API).
 */
export class GeoSearcher {
    private searchProvider: geosearch.OpenStreetMapProvider | null = null;
    private settings: PluginSettings;
    private urlConvertor: UrlConvertor;

    /**
     * Initializes the searcher with the active provider from plugin settings.
     * When `settings.searchProvider` is `'osm'` and `settings.osmUser` is empty, displays an
     * Obsidian `Notice` and leaves the Nominatim provider uninitialized per Nominatim policy.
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
            this.searchProvider = new geosearch.OpenStreetMapProvider({
                params: {
                    email: settings.osmUser,
                },
            });
        }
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
     * - For `'osm'`, queries Nominatim and truncates results to {@link consts.MAX_EXTERNAL_SEARCH_SUGGESTIONS}.
     *
     * @param query Free-text place query, URL, or coordinate string.
     * @param searchArea Optional map viewport bounds used to bias Google Places results around its center.
     * @returns Promise resolving to an array of {@link GeoSearchResult} matches (empty if none or on error).
     */
    async search(
        query: string,
        searchArea: leaflet.LatLngBounds | null = null,
    ): Promise<GeoSearchResult[]> {
        let results: GeoSearchResult[] = [];
        const trimmedQuery = query.trim();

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
                    location: parsedResult.location,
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

        // Google Places REST API (never use leaflet-geosearch GoogleProvider, which injects remote scripts)
        if (this.settings.searchProvider === 'google') {
            if (!this.settings.geocodingApiKey) {
                return results;
            }
            try {
                const placesResults = await googlePlacesSearch(
                    query,
                    this.settings,
                    searchArea?.getCenter() ?? null,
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
                    redactApiKey(e, this.settings.geocodingApiKey),
                );
            }
        } else if (this.searchProvider) {
            let searchResults = await this.searchProvider.search({
                query: query,
            });
            searchResults = searchResults.slice(
                0,
                consts.MAX_EXTERNAL_SEARCH_SUGGESTIONS,
            );
            results = results.concat(
                searchResults.map((result) => ({
                    name: result.label,
                    location: new leaflet.LatLng(result.y, result.x),
                    resultType: 'searchResult',
                })),
            );
        }

        return results;
    }
}

/**
 * Queries the Google Places API (New) `places:searchText` REST endpoint directly via Obsidian's
 * `request` helper (avoiding remote script injection).
 *
 * Always requests `displayName`, `formattedAddress`, and `location` in `X-Goog-FieldMask`,
 * merged with any comma-separated field names in `settings.googlePlacesDataFields`.
 * When `centerOfSearch` is supplied, applies a 5 km circular `locationBias`.
 * On network or parse failures, logs a redacted error (never exposing `geocodingApiKey`) and returns `[]`.
 *
 * @param query Free-text search query sent as `textQuery`.
 * @param settings Current plugin settings supplying `searchProvider`, `geocodingApiKey`, and `googlePlacesDataFields`.
 * @param centerOfSearch Optional map center used for a 5 km circular location bias, or `null` for unbiased search.
 * @returns Promise resolving to matching {@link GeoSearchResult} entries (empty if Google provider/key is unconfigured or on error).
 */
export async function googlePlacesSearch(
    query: string,
    settings: PluginSettings,
    centerOfSearch: leaflet.LatLng | null,
): Promise<GeoSearchResult[]> {
    if (settings.searchProvider !== 'google' || !settings.geocodingApiKey)
        return [];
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
        const googleContent = await request({
            url: googleUrl,
            method: 'POST',
            body: JSON.stringify(requestBody),
            headers: {
                'Content-Type': 'application/json',
                'X-Goog-Api-Key': googleApiKey,
                'X-Goog-FieldMask': queryFields.join(','),
            },
        });

        const jsonContent = JSON.parse(
            googleContent,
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
                    typeof place.location.longitude === 'number'
                ) {
                    const geolocation = new leaflet.LatLng(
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
        console.error(
            'Map View: Google Places API error:',
            redactApiKey(e, googleApiKey),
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
    const MIN_OSM_DELAY_MS = 1000;
    if (
        settings.searchProvider === 'osm' &&
        settings.searchDelayMs < MIN_OSM_DELAY_MS
    )
        return MIN_OSM_DELAY_MS;
    else return settings.searchDelayMs;
}
