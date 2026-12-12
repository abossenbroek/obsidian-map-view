/**
 * Global Vitest JSDOM setup for Pure-WebGL v7.0 unit and integration tests.
 * Zero legacy Leaflet globals — all geographic math runs on `GeoLatLng` and MapLibre GL JS v5.
 */

if (typeof globalThis.ResizeObserver === 'undefined') {
    class MockResizeObserver {
        observe(): void {}
        unobserve(): void {}
        disconnect(): void {}
    }
    (
        globalThis as unknown as {
            ResizeObserver: typeof MockResizeObserver;
        }
    ).ResizeObserver = MockResizeObserver;
}
