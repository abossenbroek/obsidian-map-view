import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import {
    type AccuracyQuality,
    classifyAccuracy,
    cleanupRealTimeLocation,
    computeZoomTouchPrecisionMeters,
    formatAccuracyMeters,
    getAccuracyVisualStyle,
    getLastRealTimeLocation,
    type RealTimeLocation,
    startLocationAcquisition,
} from 'src/realTimeLocation';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

function makeGeoPosition(
    lat: number,
    lng: number,
    accuracy: number,
    overrides: {
        timestamp?: number;
        speed?: number | null;
        altitude?: number | null;
        altitudeAccuracy?: number | null;
        heading?: number | null;
    } = {},
): GeolocationPosition {
    return {
        coords: {
            latitude: lat,
            longitude: lng,
            accuracy,
            altitude: overrides.altitude ?? null,
            altitudeAccuracy: overrides.altitudeAccuracy ?? null,
            heading: overrides.heading ?? null,
            speed: overrides.speed ?? null,
            toJSON() {
                return this;
            },
        },
        timestamp: overrides.timestamp ?? Date.now(),
        toJSON() {
            return this;
        },
    };
}

describe('iOS high-accuracy geolocation acquisition', () => {
    let watchSuccess: PositionCallback | null = null;
    let watchError: PositionErrorCallback | null = null;
    let watchPositionMock: ReturnType<typeof vi.fn>;
    let clearWatchMock: ReturnType<typeof vi.fn>;
    let settings: PluginSettings;
    let app: App;

    beforeEach(() => {
        vi.useFakeTimers();
        cleanupRealTimeLocation();
        watchSuccess = null;
        watchError = null;
        watchPositionMock = vi.fn(
            (success: PositionCallback, error?: PositionErrorCallback) => {
                watchSuccess = success;
                watchError = error ?? null;
                return 42;
            },
        );
        clearWatchMock = vi.fn();
        Object.defineProperty(globalThis.navigator, 'geolocation', {
            configurable: true,
            value: {
                watchPosition: watchPositionMock,
                clearWatch: clearWatchMock,
                getCurrentPosition: vi.fn(),
            },
        });
        settings = {
            ...structuredClone(DEFAULT_SETTINGS),
            supportRealTimeGeolocation: true,
        };
        app = new App();
    });

    afterEach(() => {
        cleanupRealTimeLocation();
        vi.useRealTimers();
    });

    it('classifies and formats accuracy tiers including iOS approximate location', () => {
        expect(classifyAccuracy(6)).toBe('high');
        expect(classifyAccuracy(15)).toBe('high');
        expect(classifyAccuracy(40)).toBe('medium');
        expect(classifyAccuracy(250)).toBe('low');
        expect(classifyAccuracy(3200)).toBe('approximate');
        expect(classifyAccuracy(Number.NaN)).toBe('low');

        expect(formatAccuracyMeters(5.6)).toBe('±6 m');
        expect(formatAccuracyMeters(3200)).toBe('±3.2 km');
        expect(getAccuracyVisualStyle(8).color).toBe('#16a34a');
        expect(getAccuracyVisualStyle(3200).dashArray).toBe('6 6');
    });

    it('converges from coarse iOS cold-start fix to sharp GNSS fix and auto-locks', async () => {
        const progress: Array<{
            acc: number;
            q: AccuracyQuality;
            ref: boolean;
        }> = [];
        const handle = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 12,
            maxWaitMs: 7000,
            onProgress: (loc, q, ref) => {
                progress.push({ acc: loc.accuracy, q, ref });
            },
        });

        expect(watchPositionMock).toHaveBeenCalledWith(
            expect.any(Function),
            expect.any(Function),
            expect.objectContaining({
                enableHighAccuracy: true,
                maximumAge: 0,
            }),
        );

        // Coarse cell/Wi-Fi first fix (±140m) -> emits refining progress, does not lock
        watchSuccess?.(makeGeoPosition(-26.512, 29.187, 140));
        expect(progress).toHaveLength(1);
        expect(progress[0]).toEqual({ acc: 140, q: 'low', ref: true });
        expect(clearWatchMock).not.toHaveBeenCalled();

        // Intermediate fix (±28m) -> still refining
        vi.advanceTimersByTime(1200);
        watchSuccess?.(makeGeoPosition(-26.5123, 29.1875, 28));
        expect(progress).toHaveLength(2);
        expect(progress[1]).toEqual({ acc: 28, q: 'medium', ref: true });

        // Sharp GNSS fix (±7m <= 12m) -> locks immediately and clears watch
        vi.advanceTimersByTime(1000);
        watchSuccess?.(
            makeGeoPosition(-26.51234, 29.18765, 7, {
                altitude: 1642,
                altitudeAccuracy: 5,
            }),
        );

        const result = await handle.promise;
        expect(result).not.toBeNull();
        expect(result?.accuracy).toBe(7);
        expect(result?.altitude).toBe(1642);
        expect(clearWatchMock).toHaveBeenCalledWith(42);
        expect(progress[progress.length - 1]).toEqual({
            acc: 7,
            q: 'high',
            ref: false,
        });
    });

    it('rejects stale CoreLocation cache ticks until a fresh fix arrives', async () => {
        const handle = startLocationAcquisition(app, settings, {
            maxFixAgeMs: 5000,
            targetAccuracyMeters: 12,
        });

        // Stale cached fix from 20 seconds ago (even though accuracy looks good)
        watchSuccess?.(
            makeGeoPosition(-26.5, 29.1, 6, {
                timestamp: Date.now() - 20_000,
            }),
        );
        expect(clearWatchMock).not.toHaveBeenCalled();

        // Fresh fix arrives 500ms later
        vi.advanceTimersByTime(500);
        watchSuccess?.(
            makeGeoPosition(-26.515, 29.19, 9, {
                timestamp: Date.now(),
            }),
        );

        const result = await handle.promise;
        expect(result?.center.lat).toBeCloseTo(-26.515, 5);
        expect(result?.accuracy).toBe(9);
    });

    it('locks immediately when driving (speed >= 3 m/s) so the pin does not drift down the road', async () => {
        const handle = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 10,
            drivingSpeedThresholdMs: 3,
        });

        // Moving at 25 m/s (~90 km/h) with 22m accuracy -> locks immediately instead of waiting 7s
        watchSuccess?.(
            makeGeoPosition(-26.52, 29.19, 22, {
                speed: 25,
            }),
        );

        const result = await handle.promise;
        expect(result?.accuracy).toBe(22);
        expect(clearWatchMock).toHaveBeenCalledWith(42);
    });

    it('supports manual lockNow() while refining and returns best fix seen so far', async () => {
        const handle = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 10,
            maxWaitMs: 7000,
        });

        watchSuccess?.(makeGeoPosition(-26.51, 29.18, 45));
        const locked: RealTimeLocation | null = handle.lockNow();
        expect(locked?.accuracy).toBe(45);
        expect(clearWatchMock).toHaveBeenCalledWith(42);
        await expect(handle.promise).resolves.toEqual(locked);
    });

    it('reuses a fresh warm cache immediately without starting a new watch', async () => {
        // Seed warm cache via a first high-accuracy acquisition
        const first = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 12,
        });
        watchSuccess?.(makeGeoPosition(-26.51, 29.18, 8));
        await first.promise;

        watchPositionMock.mockClear();
        vi.advanceTimersByTime(1000);

        const second = startLocationAcquisition(app, settings, {
            warmCacheMaxAgeMs: 3000,
            targetAccuracyMeters: 12,
        });
        const cached = await second.promise;
        expect(watchPositionMock).not.toHaveBeenCalled();
        expect(cached?.accuracy).toBe(8);
    });

    it('falls back to best fix on timeout or error if a partial fix was received', async () => {
        const handle = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 10,
            maxWaitMs: 3000,
        });

        watchSuccess?.(makeGeoPosition(-26.51, 29.18, 35));
        watchError?.({
            code: 2,
            message: 'Position unavailable',
            PERMISSION_DENIED: 1,
            POSITION_UNAVAILABLE: 2,
            TIMEOUT: 3,
        });

        const result = await handle.promise;
        expect(result?.accuracy).toBe(35);
    });

    it('computes zoom-dependent thumb precision radius in meters', () => {
        const center = new leaflet.LatLng(-26.5123, 29.1876);
        const makeMockMap = (zoom: number) =>
            ({
                getZoom: () => zoom,
                latLngToContainerPoint: () => {
                    throw new Error('no DOM container in unit test');
                },
            }) as unknown as leaflet.Map;

        const rZoom12 = computeZoomTouchPrecisionMeters(
            makeMockMap(12),
            center,
            18,
        );
        const rZoom18 = computeZoomTouchPrecisionMeters(
            makeMockMap(18),
            center,
            18,
        );
        expect(rZoom12).toBeGreaterThan(rZoom18 * 20);
        expect(rZoom18).toBeGreaterThanOrEqual(5);
        expect(rZoom18).toBeLessThanOrEqual(20);
    });

    it('does not pollute global lastLocation with stale ticks or emit onProgress on worse accuracy ticks', async () => {
        const progress: number[] = [];
        const handle = startLocationAcquisition(app, settings, {
            maxFixAgeMs: 5000,
            targetAccuracyMeters: 10,
            onProgress: (loc) => {
                progress.push(loc.accuracy);
            },
        });

        // Stale tick must NOT update global lastLocation
        watchSuccess?.(
            makeGeoPosition(-26.5, 29.1, 8, {
                timestamp: Date.now() - 20_000,
            }),
        );
        expect(getLastRealTimeLocation()).toBeNull();
        expect(progress).toEqual([]);

        // Fresh 30m tick -> emits progress & updates global lastLocation
        watchSuccess?.(makeGeoPosition(-26.51, 29.18, 30));
        expect(getLastRealTimeLocation()?.accuracy).toBe(30);
        expect(progress).toEqual([30]);

        // Immediate worse tick (90m) -> must NOT emit redundant onProgress
        vi.advanceTimersByTime(300);
        watchSuccess?.(makeGeoPosition(-26.5105, 29.1805, 90));
        expect(progress).toEqual([30]);

        handle.lockNow();
        await handle.promise;
    });

    it('tolerates minor forward clock skew on warm cache reuse and expires old lastLocation', async () => {
        const first = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 12,
        });
        // CoreLocation timestamp 500ms ahead of Date.now()
        watchSuccess?.(
            makeGeoPosition(-26.51, 29.18, 7, {
                timestamp: Date.now() + 500,
            }),
        );
        await first.promise;

        watchPositionMock.mockClear();
        const second = startLocationAcquisition(app, settings, {
            warmCacheMaxAgeMs: 3000,
            targetAccuracyMeters: 12,
        });
        await expect(second.promise).resolves.toMatchObject({ accuracy: 7 });
        expect(watchPositionMock).not.toHaveBeenCalled();

        // Advance beyond REAL_TIME_LOCATION_STALE_MS (60s) -> getLastRealTimeLocation expires it
        vi.advanceTimersByTime(65_000);
        expect(getLastRealTimeLocation()).toBeNull();
    });

    it('ignores invalid CoreLocation readings (accuracy < 0 or NaN), enforces warmCacheMaxAgeMs: 0, and cleans up synchronous watchPosition', async () => {
        // Seed warm cache with forward clock skew
        const seed = startLocationAcquisition(app, settings, {
            targetAccuracyMeters: 12,
        });
        watchSuccess?.(
            makeGeoPosition(-26.51, 29.18, 6, {
                timestamp: Date.now() + 500,
            }),
        );
        await seed.promise;

        // warmCacheMaxAgeMs: 0 MUST bypass cache even with forward clock skew
        watchPositionMock.mockClear();
        clearWatchMock.mockClear();
        const retry = startLocationAcquisition(app, settings, {
            warmCacheMaxAgeMs: 0,
            targetAccuracyMeters: 12,
            maxWaitMs: 3000,
        });
        expect(watchPositionMock).toHaveBeenCalledTimes(1);

        // Invalid iOS reading (horizontalAccuracy = -1) must be discarded, NOT auto-locked!
        watchSuccess?.(makeGeoPosition(-26.9, 29.9, -1));
        expect(clearWatchMock).not.toHaveBeenCalledWith(42);

        // Extremely old stale reading (> 60s) must NOT be kept as fallback
        watchSuccess?.(
            makeGeoPosition(-26.8, 29.8, 15, {
                timestamp: Date.now() - 120_000,
            }),
        );
        vi.advanceTimersByTime(3100);
        await expect(retry.promise).resolves.toBeNull();

        // Synchronous watchPosition settlement must still clear the returned watchId
        clearWatchMock.mockClear();
        watchPositionMock.mockImplementationOnce(
            (success: PositionCallback) => {
                success(makeGeoPosition(-26.52, 29.19, 5));
                return 99;
            },
        );
        const syncHandle = startLocationAcquisition(app, settings, {
            warmCacheMaxAgeMs: 0,
            targetAccuracyMeters: 12,
        });
        await expect(syncHandle.promise).resolves.toMatchObject({
            accuracy: 5,
        });
        expect(clearWatchMock).toHaveBeenCalledWith(99);
    });
});
