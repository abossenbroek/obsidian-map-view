import * as leaflet from 'leaflet';
import type maplibregl from 'maplibre-gl';
import type { ResourceType } from 'maplibre-gl';
import { App } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

const { noticeSpy } = vi.hoisted(() => ({
    noticeSpy: vi.fn(),
}));
vi.mock('obsidian', async (importOriginal) => {
    const actual = await importOriginal<typeof import('obsidian')>();
    class TrackedNotice extends actual.Notice {
        constructor(message: string, timeout?: number) {
            super(message, timeout);
            noticeSpy(message, timeout);
        }
    }
    return { ...actual, Notice: TrackedNotice };
});

import {
    leafletZoomToMapLibreZoom,
    type MapLibreInstanceLike,
    shouldSuppressDarkModeCssInvert,
    VectorBasemapLayer,
} from '../src/vector/vectorBasemapLayer';
import { WebGLContextPool } from '../src/vector/webglPool';

function makeTestLeafletMap(zoomAnimation: boolean = true) {
    const container = document.createElement('div');
    container.style.width = '800px';
    container.style.height = '600px';
    document.body.appendChild(container);
    const map = leaflet.map(container, {
        center: [-26.516, 29.19],
        zoom: 12,
        zoomControl: false,
        attributionControl: false,
        zoomAnimation,
    });
    return { map, container };
}

function makeMockGlFactory() {
    const idleListeners: (() => void)[] = [];
    const errorListeners: ((ev: { error?: Error }) => void)[] = [];
    const jumpTo = vi.fn();
    const resize = vi.fn();
    const setStyle = vi.fn();
    const remove = vi.fn();
    const mockCanvas = document.createElement('canvas');
    mockCanvas.toDataURL = vi.fn(() => 'data:image/png;base64,MOCK_PNG');

    const mapFactory = vi.fn(
        (_opts: maplibregl.MapOptions): MapLibreInstanceLike => ({
            jumpTo,
            resize,
            setStyle,
            getCanvas: () => mockCanvas,
            remove,
            once(event: string, listener: () => void) {
                if (event === 'idle') {
                    idleListeners.push(listener);
                }
            },
            on(event: string, listener: (ev: { error?: Error }) => void) {
                if (event === 'error') {
                    errorListeners.push(listener);
                }
            },
        }),
    );

    return {
        mapFactory,
        jumpTo,
        resize,
        setStyle,
        remove,
        triggerIdle() {
            const cbs = idleListeners.splice(0);
            for (const cb of cbs) cb();
        },
        triggerError(error: Error) {
            for (const cb of [...errorListeners]) {
                cb({ error });
            }
        },
    };
}

describe('VectorBasemapLayer math & dark-mode invert suppression', () => {
    it('maps Leaflet 256px zoom to MapLibre 512px zoom via max(0, zoom - 1)', () => {
        expect(leafletZoomToMapLibreZoom(15)).toBe(14);
        expect(leafletZoomToMapLibreZoom(10.5)).toBe(9.5);
        expect(leafletZoomToMapLibreZoom(1)).toBe(0);
        expect(leafletZoomToMapLibreZoom(0)).toBe(0);
        expect(leafletZoomToMapLibreZoom(-2)).toBe(0);
        expect(leafletZoomToMapLibreZoom(Number.NaN)).toBe(0);
    });

    it('suppresses legacy .dark-mode CSS invert() for vector, PMTiles, hybrid, dark, and satellite sources', () => {
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'OpenFreeMap Dark',
                type: 'vector-style',
                styleCategory: 'dark',
                urlLight: 'https://tiles.openfreemap.org/styles/dark',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Offline Highveld',
                type: 'pmtiles',
                urlLight: '~/Maps/highveld.pmtiles',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Satellite Hybrid',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight: 'https://example.com/{z}/{y}/{x}',
                hybridLabelStyleUrl:
                    'https://tiles.openfreemap.org/styles/bright',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Esri World Imagery',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'OpenStreetMap',
                type: 'raster',
                styleCategory: 'light',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            }),
        ).toBe(false);
    });
});

describe('VectorBasemapLayer lifecycle, zoom limits, eviction/rehydration & offline hybrid guard', () => {
    it('registers Leaflet maxZoom via _addZoomLimit, adds leaflet-zoom-animated, syncs zoom - 1, and cleans up on onRemove()', () => {
        const { map, container } = makeTestLeafletMap(true);
        const { mapFactory, jumpTo, remove } = makeMockGlFactory();
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const app = new App();

        const layer = new VectorBasemapLayer({
            source: {
                name: 'Offline Test',
                type: 'pmtiles',
                urlLight: 'opfs://test.pmtiles',
                vectorFlavor: 'light',
                offlineOnly: true,
                maxZoom: 16,
            },
            isDark: false,
            app,
            pool,
            maxZoom: 16,
            mapFactory,
        });

        map.addLayer(layer);
        expect(mapFactory).toHaveBeenCalledTimes(1);
        expect(pool.getActiveCount()).toBe(1);
        expect(layer.isWebGLActive()).toBe(true);
        expect(map.getMaxZoom()).toBe(16);

        const basemapEl = container.querySelector(
            '.mv-vector-basemap-container',
        );
        expect(basemapEl).not.toBeNull();
        expect(basemapEl?.classList.contains('leaflet-zoom-animated')).toBe(
            true,
        );

        // Verify MapLibre constructor got maxZoom = 16 - 1 = 15 and strict offline transformRequest
        const passedOpts = mapFactory.mock.calls[0][0];
        expect(passedOpts.maxZoom).toBe(15);
        expect(() =>
            passedOpts.transformRequest?.(
                'https://tiles.openfreemap.org/styles/bright',
                'Style' as ResourceType,
            ),
        ).toThrow(/Offline Guard/i);

        expect(jumpTo).toHaveBeenCalledWith(
            expect.objectContaining({
                zoom: 11,
                bearing: 0,
                pitch: 0,
            }),
        );

        // Pan & zoom Leaflet map and confirm jumpTo receives updated zoom - 1
        jumpTo.mockClear();
        map.setView([-26.55, 29.22], 14, { animate: false });
        expect(jumpTo).toHaveBeenCalledWith(
            expect.objectContaining({
                zoom: 13,
            }),
        );

        // Removing layer frees WebGL context, removes zoom limit, and releases pool slot
        map.removeLayer(layer);
        expect(remove).toHaveBeenCalledTimes(1);
        expect(pool.getActiveCount()).toBe(0);
        expect(layer.isWebGLActive()).toBe(false);
        expect(map.getMaxZoom()).toBe(Infinity);

        map.remove();
        container.remove();
    });

    it('keeps snapshot across eviction, rehydrates on movestart, hides/clears snapshot on idle, and supports setStyleSource/onRemove while evicted', () => {
        const { map, container } = makeTestLeafletMap(false);
        const { mapFactory, remove, triggerIdle } = makeMockGlFactory();
        const pool = new WebGLContextPool({ maxActiveContexts: 1 });
        const app = new App();

        const layer = new VectorBasemapLayer({
            source: {
                name: 'Embed Vector',
                type: 'pmtiles',
                urlLight: 'opfs://embed.pmtiles',
                vectorFlavor: 'light',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            mapFactory,
        });

        map.addLayer(layer);
        triggerIdle();
        expect(layer.isWebGLActive()).toBe(true);

        // Force eviction via pool cap=1
        pool.markOffscreen(layer.getPoolId(), true);
        expect(layer.isWebGLActive()).toBe(false);
        expect(remove).toHaveBeenCalledTimes(1);

        const snapImg = container.querySelector(
            '.mv-vector-basemap-snapshot',
        ) as HTMLImageElement;
        expect(snapImg.classList.contains('mv-hidden')).toBe(false);
        expect(snapImg.getAttribute('src')).toBe(
            'data:image/png;base64,MOCK_PNG',
        );

        // Leaflet movestart rehydrates WebGL; snapshot stays visible until idle fires, then src is cleared
        map.fire('movestart');
        expect(layer.isWebGLActive()).toBe(true);
        expect(snapImg.classList.contains('mv-hidden')).toBe(false);

        triggerIdle();
        expect(snapImg.classList.contains('mv-hidden')).toBe(true);
        expect(snapImg.getAttribute('src')).toBeNull();

        // Evict again, call setStyleSource while evicted -> clears stale snapshot & rehydrates non-embedded layer
        pool.markOffscreen(layer.getPoolId(), true);
        expect(layer.isWebGLActive()).toBe(false);
        layer.setStyleSource(
            {
                name: 'Embed Vector Dark',
                type: 'pmtiles',
                urlLight: 'opfs://embed.pmtiles',
                vectorFlavor: 'dark',
                offlineOnly: true,
            },
            true,
        );
        expect(snapImg.getAttribute('src')).toBeNull();
        expect(layer.isWebGLActive()).toBe(true);

        // Evict once more and confirm onRemove() cleanly tears down an already-evicted layer
        pool.markOffscreen(layer.getPoolId(), true);
        expect(() => map.removeLayer(layer)).not.toThrow();
        expect(pool.getActiveCount()).toBe(0);

        map.remove();
        container.remove();
    });

    it('blocks remote hybridLabelStyleUrl in VectorBasemapLayer when offlineOnly is true', async () => {
        const { map, container } = makeTestLeafletMap(false);
        const { mapFactory } = makeMockGlFactory();
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const app = new App();
        const onStyleError = vi.fn();

        const layer = new VectorBasemapLayer({
            source: {
                name: 'Offline Blocked Hybrid',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                hybridLabelStyleUrl:
                    'https://tiles.openfreemap.org/styles/bright',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            onStyleError,
            mapFactory,
        });

        map.addLayer(layer);
        await new Promise((r) => setTimeout(r, 10));

        expect(onStyleError).toHaveBeenCalledTimes(1);
        expect(onStyleError.mock.calls[0][0].message).toMatch(/Offline Guard/i);

        map.removeLayer(layer);
        map.remove();
        container.remove();
    });

    it('strips pmtiles:// prefix in isOfflineEnforced() for online remote PMTiles with offlineOnly: false', () => {
        const { map, container } = makeTestLeafletMap(false);
        const { mapFactory } = makeMockGlFactory();
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const app = new App();

        const layer = new VectorBasemapLayer({
            source: {
                name: 'Remote PMTiles',
                type: 'pmtiles',
                urlLight:
                    'pmtiles://https://build.protomaps.com/20261205.pmtiles',
                offlineOnly: false,
            },
            isDark: false,
            app,
            pool,
            mapFactory,
        });

        map.addLayer(layer);
        const passedOpts = mapFactory.mock.calls[0][0];
        // offlineOnly: false on remote pmtiles://https://... MUST allow HTTPS requests cleanly
        expect(
            passedOpts.transformRequest?.(
                'https://build.protomaps.com/20261205.pmtiles',
                'Source' as ResourceType,
            ),
        ).toEqual({ url: 'https://build.protomaps.com/20261205.pmtiles' });

        map.removeLayer(layer);
        map.remove();
        container.remove();
    });

    it('frees pool slot on failed mountWebGL(), cools down retries, and rehydrates evicted visible embeds on resize/setStyleSource', () => {
        const { map, container } = makeTestLeafletMap(false);
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        const app = new App();
        const onStyleError = vi.fn();
        const failingFactory = vi.fn(() => {
            throw new Error('WebGL context unavailable');
        });

        const failedLayer = new VectorBasemapLayer({
            source: {
                name: 'Broken GPU Layer',
                type: 'pmtiles',
                urlLight: 'opfs://broken.pmtiles',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            onStyleError,
            mapFactory: failingFactory,
        });

        map.addLayer(failedLayer);
        // Failed mount must NOT remain stuck in WebGLContextPool active slots
        expect(pool.getActiveCount()).toBe(0);
        expect(failedLayer.isWebGLActive()).toBe(false);
        expect(onStyleError).toHaveBeenCalledTimes(1);

        // Immediate pointerdown / movestart during cooldown must NOT spam onStyleError
        map.fire('movestart');
        expect(failingFactory).toHaveBeenCalledTimes(1);
        expect(onStyleError).toHaveBeenCalledTimes(1);
        map.removeLayer(failedLayer);

        // Now verify resize & setStyleSource rehydrate a visible evicted embedded layer
        const { mapFactory } = makeMockGlFactory();
        vi.spyOn(map, 'getSize').mockReturnValue(leaflet.point(400, 300));
        const embedLayer = new VectorBasemapLayer({
            source: {
                name: 'Embedded Vector',
                type: 'pmtiles',
                urlLight: 'opfs://embed.pmtiles',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            isEmbedded: true,
            mapFactory,
        });

        map.addLayer(embedLayer);
        pool.touch(embedLayer.getPoolId());
        expect(embedLayer.isWebGLActive()).toBe(true);

        // Evict off-screen embed (visible: false) -> neither resize nor setStyleSource rehydrates an off-screen embed
        pool.markOffscreen(embedLayer.getPoolId(), true);
        expect(embedLayer.isWebGLActive()).toBe(false);
        expect(pool.isVisible(embedLayer.getPoolId())).toBe(false);
        const touchSpy = vi.spyOn(pool, 'touch');
        map.fire('resize');
        expect(embedLayer.isWebGLActive()).toBe(false);
        embedLayer.setStyleSource(
            {
                name: 'Embedded Vector Dark',
                type: 'pmtiles',
                urlLight: 'opfs://embed.pmtiles',
                vectorFlavor: 'dark',
                offlineOnly: true,
            },
            true,
        );
        expect(touchSpy).not.toHaveBeenCalled();
        expect(embedLayer.isWebGLActive()).toBe(false);
        touchSpy.mockRestore();

        // Re-touch to make visible again, then evict by LRU cap while still visible -> resize & setStyleSource DO rehydrate
        pool.touch(embedLayer.getPoolId());
        expect(embedLayer.isWebGLActive()).toBe(true);
        const capPool = new WebGLContextPool({ maxActiveContexts: 1 });
        const { mapFactory: embedFactory2 } = makeMockGlFactory();
        const visibleEmbed = new VectorBasemapLayer({
            source: {
                name: 'Visible Embed',
                type: 'pmtiles',
                urlLight: 'opfs://vis-embed.pmtiles',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool: capPool,
            isEmbedded: true,
            mapFactory: embedFactory2,
        });
        map.addLayer(visibleEmbed);
        capPool.touch(visibleEmbed.getPoolId());
        expect(visibleEmbed.isWebGLActive()).toBe(true);
        // Evict via another client acquiring the single slot (visibleEmbed stays visible: true!)
        capPool.acquire({
            id: 'other-client',
            getContainerElement: () => null,
            mountWebGL: vi.fn(),
            evictWebGL: () => null,
            isWebGLActive: () => true,
        });
        expect(visibleEmbed.isWebGLActive()).toBe(false);
        expect(capPool.isVisible(visibleEmbed.getPoolId())).toBe(true);
        // Resize rehydrates visible evicted embed
        map.fire('resize');
        expect(visibleEmbed.isWebGLActive()).toBe(true);

        // Evict again via other client and call setStyleSource on visible embed -> rehydrates cleanly
        capPool.touch('other-client');
        expect(visibleEmbed.isWebGLActive()).toBe(false);
        visibleEmbed.setStyleSource(
            {
                name: 'Visible Embed Dark',
                type: 'pmtiles',
                urlLight: 'opfs://vis-embed.pmtiles',
                vectorFlavor: 'dark',
                offlineOnly: true,
            },
            true,
        );
        expect(visibleEmbed.isWebGLActive()).toBe(true);

        // Main view (isEmbedded: false) rehydrates on resize after eviction
        const { mapFactory: mainFactory } = makeMockGlFactory();
        const mainLayer = new VectorBasemapLayer({
            source: {
                name: 'Main View Vector',
                type: 'pmtiles',
                urlLight: 'opfs://main.pmtiles',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            isEmbedded: false,
            mapFactory: mainFactory,
        });
        map.addLayer(mainLayer);
        pool.markOffscreen(mainLayer.getPoolId(), true);
        expect(mainLayer.isWebGLActive()).toBe(false);
        map.fire('resize');
        expect(mainLayer.isWebGLActive()).toBe(true);

        map.removeLayer(mainLayer);
        map.removeLayer(visibleEmbed);
        map.removeLayer(embedLayer);
        map.remove();
        container.remove();
    });

    it('surfaces MapLibre PMTiles error events once per styleGeneration via onStyleError or console.warn/Notice fallback', () => {
        const { map, container } = makeTestLeafletMap(false);
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const app = new App();

        // 1. With onStyleError callback: fires ONCE per styleGeneration
        const { mapFactory: f1, triggerError: triggerError1 } =
            makeMockGlFactory();
        const onStyleError = vi.fn();
        const layerWithCb = new VectorBasemapLayer({
            source: {
                name: 'Offline With Callback',
                type: 'pmtiles',
                urlLight: 'opfs://missing.pmtiles',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            onStyleError,
            mapFactory: f1,
        });
        map.addLayer(layerWithCb);

        triggerError1(new Error('PMTiles archive ENOENT'));
        triggerError1(new Error('PMTiles archive ENOENT (duplicate)'));
        expect(onStyleError).toHaveBeenCalledTimes(1);

        // Switching style bumps styleGeneration -> error can report once for the new style
        layerWithCb.setStyleSource(
            {
                name: 'Offline With Callback v2',
                type: 'pmtiles',
                urlLight: 'opfs://missing2.pmtiles',
                offlineOnly: true,
            },
            false,
        );
        triggerError1(new Error('NotFoundError: OPFS file missing'));
        triggerError1(new Error('NotFoundError: OPFS file missing (dup)'));
        expect(onStyleError).toHaveBeenCalledTimes(2);
        map.removeLayer(layerWithCb);

        // 2. Without onStyleError & ignoreErrors falsy: falls back to console.warn + Notice ONCE per styleGeneration
        const { mapFactory: f2, triggerError: triggerError2 } =
            makeMockGlFactory();
        const warnSpy = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        try {
            noticeSpy.mockClear();
            const layerFallback = new VectorBasemapLayer({
                source: {
                    name: 'Offline Fallback Notice',
                    type: 'pmtiles',
                    urlLight: 'opfs://fallback.pmtiles',
                    offlineOnly: true,
                },
                isDark: false,
                app,
                pool,
                mapFactory: f2,
            });
            map.addLayer(layerFallback);

            triggerError2(new Error('PMTiles header read failed'));
            triggerError2(new Error('PMTiles header read failed again'));
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(warnSpy.mock.calls[0][1]).toMatch(
                /PMTiles header read failed/i,
            );
            expect(noticeSpy).toHaveBeenCalledTimes(1);
            expect(noticeSpy.mock.calls[0][0]).toMatch(
                /Offline Fallback Notice.*PMTiles header read failed/i,
            );
            map.removeLayer(layerFallback);

            // 3. Without onStyleError & ignoreErrors: true: logs console.warn once, NEVER fires Notice
            const { mapFactory: f3, triggerError: triggerError3 } =
                makeMockGlFactory();
            warnSpy.mockClear();
            noticeSpy.mockClear();
            const layerIgnored = new VectorBasemapLayer({
                source: {
                    name: 'Offline Silent Source',
                    type: 'pmtiles',
                    urlLight: 'opfs://silent.pmtiles',
                    offlineOnly: true,
                    ignoreErrors: true,
                },
                isDark: false,
                app,
                pool,
                mapFactory: f3,
            });
            map.addLayer(layerIgnored);

            triggerError3(new Error('PMTiles ENOENT silent'));
            triggerError3(new Error('PMTiles ENOENT silent dup'));
            expect(warnSpy).toHaveBeenCalledTimes(1);
            expect(noticeSpy).not.toHaveBeenCalled();

            map.removeLayer(layerIgnored);
        } finally {
            warnSpy.mockRestore();
            map.remove();
            container.remove();
        }
    });
});
