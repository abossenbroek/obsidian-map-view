/**
 * @module routing
 * Turn-by-turn and trail routing integration backed by the GraphHopper Routing API
 * (`POST https://graphhopper.com/api/1/route`).
 *
 * Security invariants:
 * - Strips prototype-pollution keys (`__proto__`, `constructor`, `prototype`) from user-supplied
 *   `routingGraphHopperExtra` request parameters before merging into the POST body.
 * - Redacts the GraphHopper API key (raw, URL-encoded, and `key=`/`api_key=` query parameters)
 *   from thrown `Error` messages, stack traces, and console logs before surfacing any failure.
 */
import { type GeoJSON } from 'geojson';
import * as leaflet from 'leaflet';
import { Notice, request } from 'obsidian';
import { MapContainer } from 'src/mapContainer';
import { type PluginSettings } from 'src/settings';
import { scrubApiKeys } from 'src/utils';

type RoutingProvider = 'graphhopper';

interface GraphHopperPath {
    distance: number;
    time: number;
    ascend: number;
    descend: number;
    points: GeoJSON;
}

interface GraphHopperResponse {
    paths?: GraphHopperPath[];
    message?: unknown;
}

/**
 * Provider-agnostic parameters controlling a routing request.
 */
export type RoutingParams = {
    /** Routing mode/profile identifier (e.g. `'foot'`, `'bike'`, `'car'`, `'hike'`, `'mtb'`). */
    profile: string;
};

/**
 * Normalized route summary and geometry returned by {@link calcRoute}.
 */
export type RoutingResult = {
    /** Routing profile that produced this route. */
    profileUsed: string;
    /** Total routed path distance in meters. */
    distanceMeters: number;
    /** Estimated travel duration in minutes. */
    timeMinutes: number;
    /** Cumulative elevation gain along the route in meters. */
    totalAscentMeters: number;
    /** Cumulative elevation loss along the route in meters. */
    totalDescentMeters: number;
    /** Decoded GeoJSON geometry of the routed path (`points_encoded: false`). */
    path: GeoJSON;
};

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeExtraParams(
    extra: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
    const clean: Record<string, unknown> = {};
    if (!extra || typeof extra !== 'object') return clean;
    for (const [key, value] of Object.entries(extra)) {
        if (!FORBIDDEN_KEYS.has(key)) {
            clean[key] = value;
        }
    }
    return clean;
}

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
 * Calculates a routed path between two coordinates using the GraphHopper Routing API.
 *
 * Merges sanitized `settings.routingGraphHopperExtra` fields beneath core routing fields
 * (`profile`, `points` in `[lng, lat]` GeoJSON order, `instructions: false`,
 * `points_encoded: false`, `elevation: true`) so user extras cannot override required fields
 * or pollute prototypes. Any error raised by the HTTP layer has `routingGraphHopperApiKey`
 * redacted from both `message` and `stack` before rethrowing.
 *
 * @param from Starting geographic coordinate.
 * @param to Destination geographic coordinate.
 * @param _provider Routing provider identifier (currently always `'graphhopper'`).
 * @param params Routing options specifying the travel `profile`.
 * @param settings Current plugin settings providing `routingGraphHopperApiKey` and optional `routingGraphHopperExtra`.
 * @returns Promise resolving to the normalized {@link RoutingResult} with distance, time in minutes, elevation gain/loss, and GeoJSON path.
 * @throws When no GraphHopper API key is configured, when the HTTP request fails (with API key redacted), when JSON parsing fails, or when the provider returns an empty/invalid `paths` array.
 */
export async function calcRoute(
    from: leaflet.LatLng,
    to: leaflet.LatLng,
    _provider: RoutingProvider,
    params: RoutingParams,
    settings: PluginSettings,
): Promise<RoutingResult> {
    if (!settings.routingGraphHopperApiKey) {
        throw new Error(
            'No GraphHopper API key configured in Map View settings.',
        );
    }
    const requestBody = {
        ...sanitizeExtraParams(settings.routingGraphHopperExtra),
        profile: params.profile,
        points: [
            [from.lng, from.lat],
            [to.lng, to.lat],
        ],
        instructions: false,
        points_encoded: false,
        elevation: true,
    };
    let resultContent: string;
    try {
        resultContent = await request({
            url: `https://graphhopper.com/api/1/route?key=${encodeURIComponent(settings.routingGraphHopperApiKey)}`,
            method: 'POST',
            body: JSON.stringify(requestBody),
            headers: {
                'Content-Type': 'application/json',
            },
        });
    } catch (e) {
        const redactedMessage = redactApiKey(
            e,
            settings.routingGraphHopperApiKey,
        );
        if (e instanceof Error) {
            e.message = redactedMessage;
            if (e.stack) {
                e.stack = redactApiKey(
                    e.stack,
                    settings.routingGraphHopperApiKey,
                );
            }
            throw e;
        }
        const error = new Error(redactedMessage);
        throw error;
    }
    const result = JSON.parse(resultContent) as GraphHopperResponse;
    if (
        !result?.paths ||
        result.paths.length === 0 ||
        !result.paths[0]?.points
    ) {
        console.error(
            'Routing error:',
            scrubApiKeys(
                typeof result?.message === 'string'
                    ? result.message
                    : 'Unknown routing provider error',
                [settings.routingGraphHopperApiKey],
            ),
        );
        throw new Error('Empty or invalid routing result from provider.');
    }
    const path = result.paths[0];
    return {
        profileUsed: params.profile,
        distanceMeters: path.distance,
        timeMinutes: path.time / 1000 / 60,
        totalAscentMeters: path.ascend,
        totalDescentMeters: path.descend,
        path: path.points,
    };
}

/**
 * Computes a route via {@link calcRoute} and renders it as a floating route overlay on `map`.
 * Surfaces missing API keys or routing failures via Obsidian `Notice` popups and logs only
 * API-key-redacted error details to the console.
 *
 * @param from Starting geographic coordinate.
 * @param to Destination geographic coordinate.
 * @param provider Routing provider identifier passed through to {@link calcRoute}.
 * @param params Routing options specifying the travel `profile`.
 * @param map Target {@link MapContainer} where the resulting floating route will be displayed.
 * @param settings Current plugin settings providing the GraphHopper API key and extra options.
 * @returns Promise resolving once the route is added to the map or the error has been reported.
 */
export async function doRouting(
    from: leaflet.LatLng,
    to: leaflet.LatLng,
    provider: RoutingProvider,
    params: RoutingParams,
    map: MapContainer,
    settings: PluginSettings,
) {
    if (!settings.routingGraphHopperApiKey) {
        new Notice(
            'You must first provide a GraphHopper API key in the settings.',
        );
        return;
    }
    try {
        const routingResult = await calcRoute(
            from,
            to,
            provider,
            params,
            settings,
        );
        map.addFloatingRoute(routingResult);
    } catch (e) {
        new Notice('Routing error, see log for more details.');
        console.error(
            'Routing error:',
            redactApiKey(e, settings.routingGraphHopperApiKey),
        );
    }
}
