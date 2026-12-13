/**
 * @module realTimeLocation
 * Manages live device geolocation tracking, progressive high-accuracy GPS acquisition,
 * horizontal accuracy classification/styling, and shared broadcasting to registered
 * {@link MapContainer} instances.
 *
 * Key invariants:
 * - Uses progressive `watchPosition(enableHighAccuracy: true, maximumAge: 0)` instead of
 *   one-shot `getCurrentPosition` so iOS WKWebView / CoreLocation GNSS fixes can converge
 *   past initial coarse cell/Wi-Fi readings.
 * - Rejects readings with `accuracy < 0` or non-finite coordinates/accuracy (iOS CoreLocation
 *   uses negative `horizontalAccuracy` to denote invalid readings).
 * - Automatically expires cached fixes after {@link REAL_TIME_LOCATION_STALE_MS} and routes
 *   timers through `activeWindow` when available for Obsidian pop-out window safety.
 */
import { App, Notice } from 'obsidian';
import { REAL_TIME_LOCATION_STALE_MS } from 'src/consts';
import {
    GeoLatLng,
    type GeoPoint2D,
    type LatLngInput,
    type LatLngLike,
} from 'src/geo/latLng';
import type { MapContainer } from 'src/mapContainer';
import { type PluginSettings } from 'src/settings';

/**
 * Snapshot of a device geolocation fix normalized for WebGL GPU rendering and telemetry.
 */
export type RealTimeLocation = {
    /** Geographic coordinate (with optional altitude stored on {@link GeoLatLng.alt}). */
    center: GeoLatLng;
    /** Horizontal accuracy radius in meters (68% confidence interval per W3C Geolocation). */
    accuracy: number;
    /** Compass heading in degrees clockwise from true north, or `null` when unavailable. */
    direction: number | null;
    /** Epoch timestamp in milliseconds when the fix was recorded. */
    timestamp: number;
    /** Altitude in meters above the WGS84 ellipsoid, or `null` when unavailable. */
    altitude?: number | null;
    /** Vertical accuracy radius in meters, or `null` when unavailable. */
    altitudeAccuracy?: number | null;
    /** Ground speed in meters per second, or `null` when unavailable. */
    speed?: number | null;
};

/**
 * Discrete horizontal accuracy tier derived from GPS accuracy radius in meters:
 * - `'high'`: `<= 15 m`
 * - `'medium'`: `<= 60 m`
 * - `'low'`: `< 1000 m`, or non-finite / negative readings
 * - `'approximate'`: `>= 1000 m` (e.g. iOS Precise Location disabled)
 */
export type AccuracyQuality = 'high' | 'medium' | 'low' | 'approximate';

/**
 * Accuracy ring styling and human-readable label corresponding to an {@link AccuracyQuality} tier.
 */
export type AccuracyVisualStyle = {
    /** Classified accuracy tier. */
    quality: AccuracyQuality;
    /** Stroke color for the accuracy ring. */
    color: string;
    /** Fill color for the accuracy ring. */
    fillColor: string;
    /** Fill opacity in `[0, 1]`. */
    fillOpacity: number;
    /** SVG stroke dash pattern, or `null` for a solid ring. */
    dashArray: string | null;
    /** Short UI badge label describing fix quality. */
    label: string;
};

/**
 * Configuration options controlling {@link startLocationAcquisition} and {@link askForLocation}.
 */
export type AcquireLocationOptions = {
    /** Stop refining early once horizontal accuracy reaches this threshold (meters). Default: 12 */
    targetAccuracyMeters?: number;
    /** Max time to keep watching for a sharper stationary fix (ms). Default: 7000 */
    maxWaitMs?: number;
    /** Reject cached OS fixes older than this (ms) while waiting for a fresh fix. Default: 5000 */
    maxFixAgeMs?: number;
    /** Reuse warm lastLocation immediately if younger than this (ms) and accurate enough. Default: 3000 */
    warmCacheMaxAgeMs?: number;
    /** Speed threshold (m/s) above which the user is driving and we lock on the first fresh fix. Default: 3 */
    drivingSpeedThresholdMs?: number;
    /** Show Obsidian Notices during acquisition. Default: false */
    showNotices?: boolean;
    /** Called whenever a newer/better fix arrives while refining or on final lock. */
    onProgress?: (
        location: RealTimeLocation,
        quality: AccuracyQuality,
        isRefining: boolean,
    ) => void;
    /** Optional callback invoked when geolocation reports an error with no usable fix. */
    onError?: (error: GeolocationPositionError) => void;
};

/**
 * Control handle returned by {@link startLocationAcquisition} allowing callers to await,
 * lock early, or cancel an in-flight GPS refinement session.
 */
export type AcquireLocationHandle = {
    /** Resolves with the locked fix, or `null` on timeout, error, unsupported device, or cancellation. */
    promise: Promise<RealTimeLocation | null>;
    /** Lock in the best fix received so far and stop watching immediately. */
    lockNow: () => RealTimeLocation | null;
    /** Cancel acquisition and resolve to null. */
    cancel: () => void;
};

type TimerHost = {
    setTimeout: (handler: () => void, timeout: number) => number;
    clearTimeout: (id: number) => void;
};

const DEFAULT_TARGET_ACCURACY_M = 12;
const DEFAULT_MAX_WAIT_MS = 7000;
const DEFAULT_MAX_FIX_AGE_MS = 5000;
const DEFAULT_WARM_CACHE_MAX_AGE_MS = 3000;
const DEFAULT_DRIVING_SPEED_MS = 3;
const DEFAULT_DRIVING_ACCEPTABLE_ACCURACY_M = 50;
const CLOCK_SKEW_TOLERANCE_MS = 2000;
const MAX_STALE_FALLBACK_AGE_MS = 60000;

let initialized = false;
let stopTrying = false;
let containers: MapContainer[] = [];
let watchId: number | null = null;
let lastLocation: RealTimeLocation | null = null;
let stalenessTimeout: number | null = null;
let everReceivedLocation = false;

/**
 * Classifies a horizontal GPS accuracy radius into a qualitative tier.
 * Non-finite or negative values (such as iOS CoreLocation invalid readings) are
 * downgraded to `'low'`.
 *
 * @param accuracyMeters Horizontal accuracy radius in meters.
 * @returns The {@link AccuracyQuality} tier for the given radius.
 */
export function classifyAccuracy(accuracyMeters: number): AccuracyQuality {
    if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
        return 'low';
    }
    if (accuracyMeters <= 15) return 'high';
    if (accuracyMeters <= 60) return 'medium';
    if (accuracyMeters < 1000) return 'low';
    return 'approximate';
}

/**
 * Maps a horizontal accuracy radius in meters to accuracy ring styling and a UI label.
 *
 * @param accuracyMeters Horizontal accuracy radius in meters.
 * @returns Visual style descriptor matching the classified {@link AccuracyQuality} tier.
 */
export function getAccuracyVisualStyle(
    accuracyMeters: number,
): AccuracyVisualStyle {
    const quality = classifyAccuracy(accuracyMeters);
    switch (quality) {
        case 'high':
            return {
                quality,
                color: '#16a34a',
                fillColor: '#22c55e',
                fillOpacity: 0.16,
                dashArray: null,
                label: 'High',
            };
        case 'medium':
            return {
                quality,
                color: '#ca8a04',
                fillColor: '#eab308',
                fillOpacity: 0.16,
                dashArray: null,
                label: 'Fair',
            };
        case 'low':
            return {
                quality,
                color: '#dc2626',
                fillColor: '#ef4444',
                fillOpacity: 0.14,
                dashArray: '4 4',
                label: 'Weak GPS',
            };
        case 'approximate':
            return {
                quality,
                color: '#9333ea',
                fillColor: '#a855f7',
                fillOpacity: 0.1,
                dashArray: '6 6',
                label: 'Approximate',
            };
    }
}

/**
 * Formats a horizontal accuracy radius for compact UI display (e.g. `±8 m`, `±1.4 km`, or `±?`).
 *
 * @param accuracyMeters Horizontal accuracy radius in meters.
 * @returns Formatted accuracy string with `±` prefix, or `'±?'` for invalid/negative values.
 */
export function formatAccuracyMeters(accuracyMeters: number): string {
    if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) return '±?';
    if (accuracyMeters >= 1000) {
        return `±${(accuracyMeters / 1000).toFixed(1)} km`;
    }
    return `±${Math.max(1, Math.round(accuracyMeters))} m`;
}

/**
 * Minimal map projection surface accepted by {@link computeZoomTouchPrecisionMeters}
 * (satisfied directly by `MapEngine` or lightweight test doubles exposing `getZoom`).
 */
export interface ZoomPrecisionMapLike {
    /** Project a WGS84 coordinate to container CSS pixels. */
    project?: (latLng: LatLngInput) => GeoPoint2D;
    /** Unproject container CSS pixels to a WGS84 coordinate. */
    unproject?: (pt: GeoPoint2D | [number, number]) => LatLngLike;
    /** Return the current canonical 256 px zoom level. */
    getZoom?: () => number;
}

/**
 * Computes the ground radius (in meters) of a thumb/pointer press at the map's
 * current zoom level so thumb-dropped pins show an honest zoom-scale precision ring.
 * Falls back to Web Mercator ground resolution if the map projection is not yet initialized.
 *
 * @param map Active map engine (or projection-compatible object) used for projection and zoom.
 * @param center Geographic coordinate where the touch/press occurred.
 * @param touchRadiusPx Screen-space touch radius in CSS pixels. Defaults to `18`.
 * @returns Estimated ground precision radius in meters (at least `1`).
 */
export function computeZoomTouchPrecisionMeters(
    map: ZoomPrecisionMapLike,
    center: GeoLatLng | LatLngLike,
    touchRadiusPx = 18,
): number {
    const origin =
        center instanceof GeoLatLng ? center : GeoLatLng.from(center);
    if (
        typeof map.project === 'function' &&
        typeof map.unproject === 'function'
    ) {
        try {
            const pt = map.project(origin);
            const offsetLatLng = map.unproject({
                x: pt.x + touchRadiusPx,
                y: pt.y,
            });
            const meters = origin.distanceTo(offsetLatLng);
            if (Number.isFinite(meters) && meters > 0) {
                return Math.max(1, Math.round(meters));
            }
        } catch {
            // Fallback below if map projection is not ready
        }
    }
    const zoom = typeof map.getZoom === 'function' ? map.getZoom() : 15;
    const metersPerPixel =
        (156543.03392 * Math.cos((origin.lat * Math.PI) / 180)) / 2 ** zoom;
    return Math.max(1, Math.round(metersPerPixel * touchRadiusPx));
}

/**
 * Returns the most recently cached real-time location if it is still within
 * {@link REAL_TIME_LOCATION_STALE_MS}; otherwise clears the cache and returns `null`.
 *
 * @returns The latest non-stale {@link RealTimeLocation}, or `null` if unavailable or expired.
 */
export function getLastRealTimeLocation(): RealTimeLocation | null {
    if (
        lastLocation &&
        Date.now() - lastLocation.timestamp > REAL_TIME_LOCATION_STALE_MS
    ) {
        lastLocation = null;
    }
    return lastLocation;
}

/**
 * Compares two real-time location snapshots for visual equivalence.
 * Two non-null fixes are considered the same when their centers are less than 1 meter
 * apart and both their accuracy and compass direction match.
 *
 * @param loc1 First location snapshot, or `null`.
 * @param loc2 Second location snapshot, or `null`.
 * @returns `true` if both snapshots represent the same rendered position/state; otherwise `false`.
 */
export function isSame(
    loc1: RealTimeLocation | null,
    loc2: RealTimeLocation | null,
) {
    if (loc1 === null && loc2 === null) return true;
    if (loc1 === null || loc2 === null) return false;
    return (
        loc1.center.distanceTo(loc2.center) < 1 &&
        loc1.accuracy == loc2.accuracy &&
        loc1.direction == loc2.direction
    );
}

function makeRealTimeLocation(position: GeolocationPosition): RealTimeLocation {
    const altitude = position.coords.altitude;
    const center = new GeoLatLng(
        position.coords.latitude,
        position.coords.longitude,
        altitude != null ? altitude : undefined,
    );
    const fixTimestamp =
        typeof position.timestamp === 'number' && position.timestamp > 0
            ? position.timestamp
            : Date.now();
    return {
        center,
        accuracy: position.coords.accuracy,
        direction: position.coords.heading ?? null,
        timestamp: fixTimestamp,
        altitude: altitude ?? null,
        altitudeAccuracy: position.coords.altitudeAccuracy ?? null,
        speed: position.coords.speed ?? null,
    };
}

/**
 * Returns whether attempting geolocation is worthwhile in the current session.
 * Used to avoid spamming geolocation calls on devices that previously failed before
 * ever producing a fix or when real-time geolocation is disabled in settings.
 *
 * @param settings Current plugin settings.
 * @returns `true` if geolocation is enabled and has not been disabled for this session.
 */
export function isLocationPossiblyAvailable(settings: PluginSettings) {
    return settings.supportRealTimeGeolocation && !stopTrying;
}

function getTimerHost(): TimerHost {
    const host =
        typeof activeWindow !== 'undefined' && activeWindow
            ? activeWindow
            : window;
    return {
        setTimeout: (fn: () => void, ms: number) => host.setTimeout(fn, ms),
        clearTimeout: (id: number) => {
            host.clearTimeout(id);
        },
    };
}

/**
 * Progressive high-accuracy location acquisition optimized for iOS WKWebView / CoreLocation.
 * Uses `watchPosition({ enableHighAccuracy: true, maximumAge: 0 })` instead of one-shot
 * `getCurrentPosition` so iOS GNSS satellites can converge past initial coarse cell/Wi-Fi fixes,
 * while locking immediately if the user is driving or already has a warm high-accuracy fix.
 *
 * Invariants:
 * - Rejects invalid CoreLocation fixes (`accuracy < 0` or non-finite coordinates/accuracy).
 * - Filters cached OS fixes older than `maxFixAgeMs` from polluting global state, keeping
 *   the sharpest fix within 60 seconds only as a timeout/error fallback.
 * - Guards against synchronous `watchPosition` callbacks settling before `localWatchId` is assigned.
 *
 * @param _app Obsidian App instance (reserved for signature parity with callers).
 * @param settings Current plugin settings; acquisition short-circuits to `null` if disabled.
 * @param options Optional accuracy targets, timeouts, cache thresholds, and lifecycle callbacks.
 * @returns An {@link AcquireLocationHandle} exposing the result promise, early `lockNow()`, and `cancel()`.
 */
export function startLocationAcquisition(
    _app: App,
    settings: PluginSettings,
    options: AcquireLocationOptions = {},
): AcquireLocationHandle {
    const targetAccuracyMeters =
        options.targetAccuracyMeters ?? DEFAULT_TARGET_ACCURACY_M;
    const maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    const maxFixAgeMs = options.maxFixAgeMs ?? DEFAULT_MAX_FIX_AGE_MS;
    const warmCacheMaxAgeMs =
        options.warmCacheMaxAgeMs ?? DEFAULT_WARM_CACHE_MAX_AGE_MS;
    const drivingSpeedThresholdMs =
        options.drivingSpeedThresholdMs ?? DEFAULT_DRIVING_SPEED_MS;
    const showNotices = options.showNotices ?? false;

    if (!settings.supportRealTimeGeolocation) {
        if (showNotices) {
            new Notice(
                'Enable "Support real-time geolocation" in Map View settings to use GPS.',
            );
        }
        return {
            promise: Promise.resolve<RealTimeLocation | null>(null),
            lockNow: () => null,
            cancel: () => {},
        };
    }

    if (
        typeof navigator === 'undefined' ||
        !navigator.geolocation ||
        typeof navigator.geolocation.watchPosition !== 'function'
    ) {
        if (showNotices) {
            new Notice('Map View: this device does not support geolocation.');
        }
        return {
            promise: Promise.resolve<RealTimeLocation | null>(null),
            lockNow: () => null,
            cancel: () => {},
        };
    }

    // Fast path: reuse an already-warm fresh high-accuracy fix (e.g. while driving with map open)
    if (warmCacheMaxAgeMs > 0 && lastLocation) {
        const cacheAge = Date.now() - lastLocation.timestamp;
        const warmAccuracyLimit = Math.max(targetAccuracyMeters * 2, 25);
        if (
            cacheAge >= -CLOCK_SKEW_TOLERANCE_MS &&
            cacheAge <= warmCacheMaxAgeMs &&
            Number.isFinite(lastLocation.accuracy) &&
            lastLocation.accuracy >= 0 &&
            lastLocation.accuracy <= warmAccuracyLimit
        ) {
            const cached = lastLocation;
            options.onProgress?.(
                cached,
                classifyAccuracy(cached.accuracy),
                false,
            );
            return {
                promise: Promise.resolve(cached),
                lockNow: () => cached,
                cancel: () => {},
            };
        }
    }

    let settled = false;
    let localWatchId: number | null = null;
    let timeoutId: number | null = null;
    let bestLocation: RealTimeLocation | null = null;
    let fallbackStale: RealTimeLocation | null = null;
    let resolvePromise: (value: RealTimeLocation | null) => void = () => {};

    const timerHost = getTimerHost();

    const cleanup = () => {
        if (localWatchId !== null) {
            navigator.geolocation?.clearWatch(localWatchId);
            localWatchId = null;
        }
        if (timeoutId !== null) {
            timerHost.clearTimeout(timeoutId);
            timeoutId = null;
        }
    };

    const finish = (loc: RealTimeLocation | null, isCancel = false) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (loc && !isCancel) {
            const quality = classifyAccuracy(loc.accuracy);
            options.onProgress?.(loc, quality, false);
            if (showNotices && quality === 'approximate') {
                new Notice(
                    `Approximate location (${formatAccuracyMeters(loc.accuracy)}). Enable Precise Location for Obsidian in iOS Settings.`,
                    6000,
                );
            }
        }
        resolvePromise(loc);
    };

    const promise = new Promise<RealTimeLocation | null>((resolve) => {
        resolvePromise = resolve;
        if (showNotices) {
            new Notice('Acquiring GPS location...');
        }

        timeoutId = timerHost.setTimeout(() => {
            const finalLoc = bestLocation ?? fallbackStale;
            if (!finalLoc && showNotices) {
                new Notice('Map View timed out waiting for GPS location.');
            }
            finish(finalLoc);
        }, maxWaitMs);

        localWatchId = navigator.geolocation.watchPosition(
            (position) => {
                if (settled) return;
                // On iOS CoreLocation, horizontalAccuracy < 0 or non-finite coords indicate an invalid reading
                if (
                    !Number.isFinite(position.coords.latitude) ||
                    !Number.isFinite(position.coords.longitude) ||
                    !Number.isFinite(position.coords.accuracy) ||
                    position.coords.accuracy < 0
                ) {
                    return;
                }
                const loc = makeRealTimeLocation(position);
                const fixAgeMs = Date.now() - loc.timestamp;

                // Reject stale cached OS fixes before polluting global lastLocation or emitting progress
                if (fixAgeMs > maxFixAgeMs) {
                    if (
                        fixAgeMs <= MAX_STALE_FALLBACK_AGE_MS &&
                        (!fallbackStale ||
                            loc.accuracy < fallbackStale.accuracy)
                    ) {
                        fallbackStale = loc;
                    }
                    return;
                }

                // Fresh valid fix: update shared real-time state and re-enable location attempts
                stopTrying = false;
                onUpdate(position);

                const isMovingFast =
                    loc.speed != null &&
                    Number.isFinite(loc.speed) &&
                    loc.speed >= drivingSpeedThresholdMs;

                const isDrivingLock =
                    isMovingFast &&
                    loc.accuracy >= 0 &&
                    loc.accuracy <= DEFAULT_DRIVING_ACCEPTABLE_ACCURACY_M;

                // When moving fast, prefer the newest fresh reading; when stationary, keep sharpest accuracy
                const shouldReplaceBest =
                    !bestLocation ||
                    isMovingFast ||
                    loc.accuracy <= bestLocation.accuracy ||
                    (loc.timestamp - bestLocation.timestamp >= 1500 &&
                        loc.accuracy <= bestLocation.accuracy * 1.15);

                if (shouldReplaceBest) {
                    bestLocation = loc;
                }

                if (
                    (loc.accuracy >= 0 &&
                        loc.accuracy <= targetAccuracyMeters) ||
                    isDrivingLock
                ) {
                    finish(bestLocation);
                    return;
                }

                if (shouldReplaceBest && bestLocation) {
                    options.onProgress?.(
                        bestLocation,
                        classifyAccuracy(bestLocation.accuracy),
                        true,
                    );
                }
            },
            (error) => {
                if (settled) return;
                // If we already received a usable fix before a transient error, keep it.
                const candidate = bestLocation ?? fallbackStale;
                if (candidate) {
                    finish(candidate);
                    return;
                }
                options.onError?.(error);
                if (showNotices) {
                    new Notice(
                        'Map View failed to get location: ' + error.message,
                    );
                }
                finish(null);
            },
            {
                enableHighAccuracy: true,
                maximumAge: 0,
                timeout: maxWaitMs + 5000,
            },
        );
        // Guard against synchronous watchPosition callbacks that already settled before watchId was assigned
        if (settled && localWatchId !== null) {
            navigator.geolocation?.clearWatch(localWatchId);
            localWatchId = null;
        }
    });

    return {
        promise,
        lockNow: () => {
            const finalLoc = bestLocation ?? fallbackStale;
            finish(finalLoc);
            return finalLoc;
        },
        cancel: () => {
            finish(null, true);
        },
    };
}

/**
 * Performs a single-shot progressive high-accuracy location query with Obsidian notices
 * enabled by default. Thin backward-compatible wrapper around {@link startLocationAcquisition}.
 *
 * @param app Obsidian App instance.
 * @param settings Current plugin settings.
 * @param options Optional acquisition overrides (merged over `{ showNotices: true }`).
 * @returns Promise resolving to the acquired {@link RealTimeLocation}, or `null` if unavailable, timed out, or failed.
 */
export async function askForLocation(
    app: App,
    settings: PluginSettings,
    options: AcquireLocationOptions = {},
): Promise<RealTimeLocation | null> {
    const handle = startLocationAcquisition(app, settings, {
        showNotices: true,
        ...options,
    });
    return handle.promise;
}

/**
 * Starts the shared background `navigator.geolocation.watchPosition` subscription if not
 * already active and not permanently halted for the current session.
 *
 * @param _app Obsidian App instance (reserved for signature parity).
 * @param _settings Current plugin settings (reserved for signature parity).
 * @param _mapContainer Map container triggering initialization (reserved for signature parity).
 */
export function initRealTimeLocation(
    _app: App,
    _settings: PluginSettings,
    _mapContainer: MapContainer,
) {
    if (initialized || stopTrying) return;
    if (!navigator.geolocation) {
        console.debug(
            'Map View: this device does not support live geolocation.',
        );
        return;
    }
    watchId = navigator.geolocation.watchPosition(onUpdate, onError, {
        enableHighAccuracy: true,
        maximumAge: 3000,
        timeout: 20000,
    });

    initialized = true;
}

function onUpdate(position: GeolocationPosition) {
    const location = makeRealTimeLocation(position);
    lastLocation = location;
    everReceivedLocation = true;
    stopTrying = false;
    for (const container of containers) {
        container.setRealTimeLocation(location);
    }
    if (containers.length > 0) {
        scheduleStalenessTimeout();
    }
}

function onError(error: GeolocationPositionError) {
    console.warn('Map View real-time location error:', error.message);
    for (const container of containers) {
        container.setRealTimeLocation(null);
    }
    // If there's an error without we ever received a location, the platform is probably unable to provide the location
    // and we should not flood it with requests.
    // If it's a sporadic failure after a location existed previously, keep trying.
    if (!everReceivedLocation) {
        console.warn(
            'Map View will stop querying the real-time location for this session.',
        );
        if (watchId !== null) {
            navigator.geolocation?.clearWatch(watchId);
            watchId = null;
        }
        initialized = false;
        stopTrying = true;
        stopStalenessWatcher();
    }
}

function scheduleStalenessTimeout() {
    stopStalenessWatcher();
    const timerHost = getTimerHost();
    stalenessTimeout = timerHost.setTimeout(() => {
        stalenessTimeout = null;
        if (lastLocation !== null) {
            console.debug(
                'Map View: Real-time location is stale, removing from all maps',
            );
            lastLocation = null;
            for (const container of containers) {
                container.setRealTimeLocation(null);
            }
        }
    }, REAL_TIME_LOCATION_STALE_MS);
}

function stopStalenessWatcher() {
    if (stalenessTimeout !== null) {
        const timerHost = getTimerHost();
        timerHost.clearTimeout(stalenessTimeout);
        stalenessTimeout = null;
    }
}

/**
 * Subscribes a {@link MapContainer} to live geolocation updates, starts the shared
 * geolocation watcher if needed, and immediately pushes any fresh cached fix to the container.
 *
 * @param app Obsidian App instance.
 * @param settings Current plugin settings.
 * @param mapContainer Map container that will receive `setRealTimeLocation` updates.
 */
export function registerToLocationUpdates(
    app: App,
    settings: PluginSettings,
    mapContainer: MapContainer,
) {
    if (!containers.includes(mapContainer)) {
        containers.push(mapContainer);
    }
    initRealTimeLocation(app, settings, mapContainer);
    const fresh = getLastRealTimeLocation();
    if (fresh) mapContainer.setRealTimeLocation(fresh);
}

/**
 * Unsubscribes a {@link MapContainer} from live geolocation updates.
 * When the last container unregisters, clears the underlying `watchPosition` handle and
 * cancels the staleness timer to conserve battery.
 *
 * @param mapContainer Map container to remove from the broadcast list.
 */
export function unregisterLocationUpdates(mapContainer: MapContainer) {
    containers.remove(mapContainer);
    if (containers.length === 0) {
        if (watchId !== null) {
            navigator.geolocation?.clearWatch(watchId);
            watchId = null;
        }
        initialized = false;
        stopStalenessWatcher();
    }
}

/**
 * Tears down all real-time geolocation watchers, timers, container subscriptions,
 * and module-level session flags. Called on plugin unload.
 */
export function cleanupRealTimeLocation(): void {
    if (watchId !== null) {
        navigator.geolocation?.clearWatch(watchId);
        watchId = null;
    }
    stopStalenessWatcher();
    containers = [];
    initialized = false;
    stopTrying = false;
    everReceivedLocation = false;
    lastLocation = null;
}
