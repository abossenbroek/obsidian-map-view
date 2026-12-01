import * as leaflet from 'leaflet';
import { App, Notice } from 'obsidian';
import { REAL_TIME_LOCATION_STALE_MS } from 'src/consts';
import type { MapContainer } from 'src/mapContainer';
import { type PluginSettings } from 'src/settings';

export type RealTimeLocation = {
    center: leaflet.LatLng;
    accuracy: number;
    direction: number | null;
    timestamp: number;
    altitude?: number | null;
    altitudeAccuracy?: number | null;
    speed?: number | null;
};

export type AccuracyQuality = 'high' | 'medium' | 'low' | 'approximate';

export type AccuracyVisualStyle = {
    quality: AccuracyQuality;
    color: string;
    fillColor: string;
    fillOpacity: number;
    dashArray: string | null;
    label: string;
};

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

export type AcquireLocationHandle = {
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

export function classifyAccuracy(accuracyMeters: number): AccuracyQuality {
    if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) {
        return 'low';
    }
    if (accuracyMeters <= 15) return 'high';
    if (accuracyMeters <= 60) return 'medium';
    if (accuracyMeters < 1000) return 'low';
    return 'approximate';
}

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

export function formatAccuracyMeters(accuracyMeters: number): string {
    if (!Number.isFinite(accuracyMeters) || accuracyMeters < 0) return '±?';
    if (accuracyMeters >= 1000) {
        return `±${(accuracyMeters / 1000).toFixed(1)} km`;
    }
    return `±${Math.max(1, Math.round(accuracyMeters))} m`;
}

/**
 * Computes the ground radius (in meters) of a thumb/pointer press at the map's
 * current zoom level so thumb-dropped pins show an honest zoom-scale precision ring.
 */
export function computeZoomTouchPrecisionMeters(
    map: leaflet.Map,
    center: leaflet.LatLng,
    touchRadiusPx = 18,
): number {
    try {
        const pt = map.latLngToContainerPoint(center);
        const offsetLatLng = map.containerPointToLatLng(
            leaflet.point(pt.x + touchRadiusPx, pt.y),
        );
        const meters = map.distance(center, offsetLatLng);
        if (Number.isFinite(meters) && meters > 0) {
            return Math.max(1, Math.round(meters));
        }
    } catch {
        // Fallback below if map projection is not ready
    }
    const zoom = typeof map.getZoom === 'function' ? map.getZoom() : 15;
    const metersPerPixel =
        (156543.03392 * Math.cos((center.lat * Math.PI) / 180)) / 2 ** zoom;
    return Math.max(1, Math.round(metersPerPixel * touchRadiusPx));
}

export function getLastRealTimeLocation(): RealTimeLocation | null {
    if (
        lastLocation &&
        Date.now() - lastLocation.timestamp > REAL_TIME_LOCATION_STALE_MS
    ) {
        lastLocation = null;
    }
    return lastLocation;
}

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
    const center = new leaflet.LatLng(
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

/* Returns whether it's worth trying to get a location. This is used to avoid spamming non-supporting devices. */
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
 * Uses watchPosition(enableHighAccuracy: true, maximumAge: 0) instead of one-shot
 * getCurrentPosition so iOS GNSS satellites can converge past the initial coarse cell/Wi-Fi fix,
 * while locking immediately if the user is driving or already has a warm high-accuracy fix.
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

/* A single-time query for a high-accuracy location (backward-compatible helper) */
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
