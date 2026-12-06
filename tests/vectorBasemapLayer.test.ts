import * as leaflet from 'leaflet';
import type maplibregl from 'maplibre-gl';
import type { ResourceType } from 'maplibre-gl';
import { App, TFile, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

const {
    noticeSpy,
    hasTileMock,
    saveDownloadedTileMock,
    registerToLocationUpdatesMock,
} = vi.hoisted(() => ({
    noticeSpy: vi.fn(),
    hasTileMock: vi.fn<() => Promise<boolean>>(async () => false),
    saveDownloadedTileMock: vi.fn(),
    registerToLocationUpdatesMock: vi.fn(),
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
vi.mock('leaflet.offline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet.offline')>();
    return {
        ...actual,
        hasTile: () => hasTileMock(),
        tileLayerOffline: () => ({
            createTile: () => document.createElement('img'),
            getTileSize: () => ({ x: 256, y: 256 }),
            _getStorageKey: () => 'tile-key',
            remove: vi.fn(),
        }),
    };
});

vi.mock('leaflet.markercluster', () => ({}));
vi.mock('leaflet-fullscreen', () => ({}));
vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: saveDownloadedTileMock,
}));
vi.mock('src/components/MarkerPopup.svelte', () => ({ default: {} }));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/settingsReactive.svelte', () => ({
    makeSettingsReactive: (s: unknown) => s,
}));
vi.mock('src/main', () => ({ default: class {} }));
vi.mock('src/viewControls', () => ({ ViewControls: class {} }));
vi.mock('src/pinDropController', () => ({ PinDropController: class {} }));
vi.mock('src/cartography/legendControl', () => ({ LegendControl: class {} }));
vi.mock('src/realTimeLocation', () => ({
    getAccuracyVisualStyle: vi.fn(),
    isSame: vi.fn(() => false),
    registerToLocationUpdates: registerToLocationUpdatesMock,
    unregisterLocationUpdates: vi.fn(),
}));

import { BaseMapView } from '../src/baseMapView';
import { EmbeddedMap } from '../src/embeddedMap';
import { MapContainer } from '../src/mapContainer';
import { DEFAULT_SETTINGS } from '../src/settings';
import * as utils from '../src/utils';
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

    it('guards MapContainer.refreshMap() after onClose() so closed containers never re-mount WebGL', async () => {
        const app = new App();
        (app.workspace as any).on = vi.fn(() => ({}));
        (app.workspace as any).offref = vi.fn();

        const pluginStub = {
            registerMapContainer: vi.fn(),
        } as any;

        const parentEl = document.createElement('div');
        Object.defineProperty(parentEl, 'doc', { value: document });
        const container = new MapContainer(
            parentEl,
            structuredClone(DEFAULT_SETTINGS),
            {
                showMinimizeButton: false,
                showZoomButtons: false,
                showMapControls: false,
                showFilters: false,
                showView: false,
                showLinks: false,
                viewTabType: 'regular',
                showEmbeddedControls: false,
                showPresets: false,
                showEdit: false,
                showSearch: false,
                showRouting: false,
                showRealTimeButton: false,
                showPinDropControls: false,
                showLockButton: false,
                showOpenButton: false,
                autoZoom: false,
                emptyFitRevertsToDefault: false,
            },
            pluginStub,
            app,
        );

        const tileRemove = vi.fn();
        const mapOff = vi.fn();
        const mapRemove = vi.fn();
        (container as unknown as { _isOpen: boolean })._isOpen = true;
        container.display.tileLayer = { remove: tileRemove } as any;
        container.display.map = { off: mapOff, remove: mapRemove } as any;

        container.onClose();
        expect(container.isOpen).toBe(false);
        expect(tileRemove).toHaveBeenCalledTimes(1);
        expect(mapOff).toHaveBeenCalledTimes(1);
        expect(mapRemove).toHaveBeenCalledTimes(1);
        expect(container.display.tileLayer).toBeNull();
        expect(container.display.map).toBeNull();

        // refreshMap() on a closed container MUST early-return without re-creating Leaflet
        const createMapSpy = vi.spyOn(container, 'createMap');
        await container.refreshMap();
        expect(createMapSpy).not.toHaveBeenCalled();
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

    it('guards MapContainer.internalSetViewState(), applyLock(), addZoomButtons(), and updateTileLayerByState() when onClose() fires mid-flight', async () => {
        const app = new App();
        (app.workspace as any).on = vi.fn(() => ({}));
        (app.workspace as any).offref = vi.fn();

        const pluginStub = {
            registerMapContainer: vi.fn(),
        } as any;

        const attachObsidianDomHelpers = <T extends HTMLElement>(el: T): T => {
            const anyEl = el as any;
            anyEl.doc = document;
            anyEl.addClass = (cls: string) => {
                el.classList.add(cls);
                return el;
            };
            anyEl.addClasses = (clss: string[]) => {
                el.classList.add(...clss);
                return el;
            };
            anyEl.removeClass = (cls: string) => {
                el.classList.remove(cls);
                return el;
            };
            anyEl.createDiv = (opts?: string | { cls?: string }) => {
                const div = attachObsidianDomHelpers(
                    document.createElement('div'),
                );
                if (typeof opts === 'string' && opts) div.classList.add(opts);
                else if (opts && typeof opts === 'object' && opts.cls)
                    div.classList.add(opts.cls);
                el.appendChild(div);
                return div;
            };
            anyEl.createEl = (tag: string) => {
                const child = attachObsidianDomHelpers(
                    document.createElement(tag),
                );
                el.appendChild(child);
                return child;
            };
            return el;
        };

        const makeContainer = () => {
            const parentEl = attachObsidianDomHelpers(
                document.createElement('div'),
            );
            const container = new MapContainer(
                parentEl,
                structuredClone(DEFAULT_SETTINGS),
                {
                    showMinimizeButton: false,
                    showZoomButtons: true,
                    showMapControls: true,
                    showFilters: false,
                    showView: false,
                    showLinks: false,
                    viewTabType: 'mini',
                    showEmbeddedControls: false,
                    showPresets: false,
                    showEdit: true,
                    showSearch: false,
                    showRouting: false,
                    showRealTimeButton: false,
                    showPinDropControls: false,
                    showLockButton: true,
                    showOpenButton: false,
                    autoZoom: false,
                    emptyFitRevertsToDefault: false,
                },
                pluginStub,
                app,
            );
            const pmAddControls = vi.fn();
            const pmRemoveControls = vi.fn();
            const draggingDisable = vi.fn();
            const updateControlsToState = vi.fn();
            const lockUpdateFromState = vi.fn();
            const editUpdateFromState = vi.fn();

            (container as unknown as { _isOpen: boolean })._isOpen = true;
            container.state = structuredClone(container.defaultState);
            container.display.tileLayer = { remove: vi.fn() } as any;
            container.display.map = {
                off: vi.fn(),
                remove: vi.fn(),
                addLayer: vi.fn(),
                addControl: vi.fn(),
                pm: {
                    addControls: pmAddControls,
                    removeControls: pmRemoveControls,
                },
                dragging: { disable: draggingDisable, enable: vi.fn() },
                touchZoom: { disable: vi.fn(), enable: vi.fn() },
                doubleClickZoom: { disable: vi.fn(), enable: vi.fn() },
                scrollWheelZoom: { disable: vi.fn(), enable: vi.fn() },
                boxZoom: { disable: vi.fn(), enable: vi.fn() },
                keyboard: { disable: vi.fn(), enable: vi.fn() },
            } as any;
            container.display.controls = {
                updateControlsToState,
                reload: vi.fn(),
            } as any;
            container.display.lockControl = {
                updateFromState: lockUpdateFromState,
            } as any;
            container.display.editControl = {
                updateFromState: editUpdateFromState,
            } as any;

            return {
                container,
                pmAddControls,
                pmRemoveControls,
                draggingDisable,
                updateControlsToState,
                lockUpdateFromState,
                editUpdateFromState,
            };
        };

        // 1. onClose() fires while updateMarkersToState() is in flight
        const c1 = makeContainer();
        let resolveMarkers!: () => void;
        vi.spyOn(c1.container, 'updateMarkersToState').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveMarkers = resolve;
                }),
        );
        const autoFitSpy1 = vi
            .spyOn(c1.container, 'autoFitMapToMarkers')
            .mockResolvedValue(undefined);

        const inFlight1 = c1.container.internalSetViewState({
            ...c1.container.defaultState,
            lock: true,
            autoFit: true,
            editMode: true,
        });
        c1.container.onClose();
        resolveMarkers();
        await expect(inFlight1).resolves.toBeUndefined();
        expect(autoFitSpy1).not.toHaveBeenCalled();
        expect(c1.draggingDisable).not.toHaveBeenCalled();
        expect(c1.pmAddControls).not.toHaveBeenCalled();
        expect(c1.pmRemoveControls).not.toHaveBeenCalled();
        expect(c1.updateControlsToState).not.toHaveBeenCalled();
        expect(c1.lockUpdateFromState).not.toHaveBeenCalled();
        expect(c1.editUpdateFromState).not.toHaveBeenCalled();

        // 2. onClose() fires while autoFitMapToMarkers() is in flight
        const c2 = makeContainer();
        vi.spyOn(c2.container, 'updateMarkersToState').mockResolvedValue(
            undefined,
        );
        let resolveAutoFit!: () => void;
        const autoFitSpy2 = vi
            .spyOn(c2.container, 'autoFitMapToMarkers')
            .mockImplementation(
                () =>
                    new Promise<void>((resolve) => {
                        resolveAutoFit = resolve;
                    }),
            );

        const inFlight2 = c2.container.internalSetViewState({
            ...c2.container.defaultState,
            lock: true,
            autoFit: true,
            editMode: true,
        });
        await Promise.resolve();
        c2.container.onClose();
        resolveAutoFit();
        await expect(inFlight2).resolves.toBeUndefined();
        expect(autoFitSpy2).toHaveBeenCalledTimes(1);
        expect(c2.draggingDisable).not.toHaveBeenCalled();
        expect(c2.pmAddControls).not.toHaveBeenCalled();
        expect(c2.updateControlsToState).not.toHaveBeenCalled();
        expect(c2.lockUpdateFromState).not.toHaveBeenCalled();
        expect(c2.editUpdateFromState).not.toHaveBeenCalled();

        // 3. Post-onClose() direct calls never throw and preserve null post-conditions
        expect(() => c1.container.applyLock()).not.toThrow();
        expect(() => c1.container.addZoomButtons()).not.toThrow();
        expect(() =>
            c1.container.updateTileLayerByState(c1.container.defaultState),
        ).not.toThrow();
        await expect(
            c1.container.internalSetViewState(c1.container.defaultState),
        ).resolves.toBeUndefined();
        expect(c1.container.display.tileLayer).toBeNull();
        expect(c1.container.display.zoomControls).toBeNull();
        expect(c1.container.display.addFileControl).toBeNull();

        // 4. clearAllRouting(true) and removeSearchResultMarker() still clear stale refs post-onClose()
        c1.container.display.routingSource = { removeFrom: vi.fn() } as any;
        c1.container.display.calculatedRoutes = [{} as any];
        c1.container.display.searchResult = { removeFrom: vi.fn() } as any;
        expect(() => c1.container.clearAllRouting(true)).not.toThrow();
        expect(() => c1.container.removeSearchResultMarker()).not.toThrow();
        expect(c1.container.display.routingSource).toBeNull();
        expect(c1.container.display.calculatedRoutes).toEqual([]);
        expect(c1.container.display.searchResult).toBeNull();

        // 5. refreshMap() resets stale zoomControls/addFileControl and aborts cleanly if onClose() runs mid-flight
        const c3 = makeContainer();
        c3.container.display.zoomControls = {} as any;
        c3.container.display.addFileControl = {} as any;
        let resolveCreateMap!: () => void;
        vi.spyOn(c3.container, 'createMap').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveCreateMap = resolve;
                }),
        );
        const refreshMarkersSpy = vi
            .spyOn(c3.container, 'updateMarkersToState')
            .mockResolvedValue(undefined);
        const inFlightRefresh = c3.container.refreshMap();
        expect(c3.container.display.zoomControls).toBeNull();
        expect(c3.container.display.addFileControl).toBeNull();
        c3.container.onClose();
        resolveCreateMap();
        await expect(inFlightRefresh).resolves.toBeUndefined();
        expect(refreshMarkersSpy).not.toHaveBeenCalled();
        expect(c3.updateControlsToState).not.toHaveBeenCalled();

        // 5b. refreshMap() aborts cleanly if onClose() fires mid-updateMarkersToState() after createMap() succeeds
        const c3b = makeContainer();
        vi.spyOn(c3b.container, 'createMap').mockImplementation(async () => {
            c3b.container.display.map = {
                off: vi.fn(),
                remove: vi.fn(),
            } as any;
        });
        let resolveRefreshMarkers!: () => void;
        vi.spyOn(c3b.container, 'updateMarkersToState').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveRefreshMarkers = resolve;
                }),
        );
        const inFlightRefresh2 = c3b.container.refreshMap();
        await Promise.resolve();
        c3b.container.onClose();
        resolveRefreshMarkers();
        await expect(inFlightRefresh2).resolves.toBeUndefined();
        expect(c3b.updateControlsToState).not.toHaveBeenCalled();

        // 6. onOpen() aborts cleanly without registering GPS listeners if onClose() fires during createMap()
        const c4 = makeContainer();
        (c4.container as unknown as { _isOpen: boolean })._isOpen = false;
        c4.container.settings.supportRealTimeGeolocation = true;
        c4.container.viewSettings.showMapControls = false;
        registerToLocationUpdatesMock.mockClear();
        let resolveOpenCreateMap!: () => void;
        vi.spyOn(c4.container, 'createMap').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveOpenCreateMap = resolve;
                }),
        );
        const inFlightOpen = c4.container.onOpen();
        c4.container.onClose();
        resolveOpenCreateMap();
        await expect(inFlightOpen).resolves.toBeUndefined();
        expect(registerToLocationUpdatesMock).not.toHaveBeenCalled();
        expect(c4.container.display.popupDiv).toBeUndefined();

        // 7. createTileLayer() async hasTile().then() ignores late completion after onClose(), after layer swap, and swallows rejections
        const c5 = makeContainer();
        c5.container.settings.cacheAllTiles = true;
        saveDownloadedTileMock.mockClear();
        let resolveHasTile!: (val: boolean) => void;
        hasTileMock.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveHasTile = resolve;
                }),
        );
        const tileLayer = c5.container.createTileLayer(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            {},
        );
        c5.container.display.tileLayer = tileLayer;
        const tileEl = tileLayer.createTile(
            { x: 1, y: 2, z: 3 } as leaflet.Coords,
            vi.fn(),
        );
        expect(tileEl).toBeTruthy();
        c5.container.onClose();
        resolveHasTile(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(saveDownloadedTileMock).not.toHaveBeenCalled();
        expect(tileEl.classList.contains('mv-online')).toBe(false);
        expect(tileEl.classList.contains('mv-offline')).toBe(false);

        // 7b. createTileLayer() ignores late completion after tileLayer is swapped while map stays open, and swallows IDB rejections
        const c5b = makeContainer();
        c5b.container.settings.cacheAllTiles = true;
        let resolveSwappedHasTile!: (val: boolean) => void;
        hasTileMock.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveSwappedHasTile = resolve;
                }),
        );
        const oldTileLayer = c5b.container.createTileLayer(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            {},
        );
        c5b.container.display.tileLayer = oldTileLayer;
        const swappedTileEl = oldTileLayer.createTile(
            { x: 2, y: 3, z: 4 } as leaflet.Coords,
            vi.fn(),
        );
        c5b.container.display.tileLayer = { remove: vi.fn() } as any;
        resolveSwappedHasTile(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(saveDownloadedTileMock).not.toHaveBeenCalled();
        expect(swappedTileEl.classList.contains('mv-online')).toBe(false);

        hasTileMock.mockRejectedValueOnce(new Error('IDB transaction aborted'));
        const rejectingTileLayer = c5b.container.createTileLayer(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            {},
        );
        c5b.container.display.tileLayer = rejectingTileLayer;
        rejectingTileLayer.createTile(
            { x: 3, y: 4, z: 5 } as leaflet.Coords,
            vi.fn(),
        );
        await new Promise((r) => setTimeout(r, 0));

        // 8. EmbeddedMap.open() refuses to open or leak ResizeObserver if close() or external mapContainer.onClose() fires before/during open()
        const roObserve = vi.fn();
        const roDisconnect = vi.fn();
        const resizeObserverCtor = vi.fn(function (this: any) {
            this.observe = roObserve;
            this.disconnect = roDisconnect;
        });
        vi.stubGlobal('ResizeObserver', resizeObserverCtor);
        try {
            const makeEmbed = () => {
                const el = document.createElement('div');
                Object.defineProperty(el, 'doc', { value: document });
                const embedPlugin = {
                    app,
                    registerMapContainer: vi.fn(),
                } as any;
                return {
                    el,
                    embed: new EmbeddedMap(
                        el,
                        null,
                        app,
                        structuredClone(DEFAULT_SETTINGS),
                        embedPlugin,
                    ),
                };
            };

            // 8a. close() called BEFORE open() -> never calls onOpen() or constructs ResizeObserver
            const { embed: embedBefore } = makeEmbed();
            const onOpenSpyBefore = vi
                .spyOn(embedBefore.mapContainer, 'onOpen')
                .mockResolvedValue(undefined);
            embedBefore.close();
            await embedBefore.open(
                structuredClone(embedBefore.mapContainer.defaultState),
            );
            expect(onOpenSpyBefore).not.toHaveBeenCalled();
            expect(resizeObserverCtor).not.toHaveBeenCalled();

            // 8b. close() called MID-FLIGHT during mapContainer.onOpen() -> never leaks ResizeObserver
            const { embed: embedDuringOpen } = makeEmbed();
            let resolveEmbedOnOpen!: () => void;
            vi.spyOn(embedDuringOpen.mapContainer, 'onOpen').mockImplementation(
                () =>
                    new Promise<void>((resolve) => {
                        resolveEmbedOnOpen = resolve;
                    }),
            );
            const openPromise = embedDuringOpen.open(
                structuredClone(embedDuringOpen.mapContainer.defaultState),
            );
            embedDuringOpen.close();
            resolveEmbedOnOpen();
            await openPromise;
            expect(resizeObserverCtor).not.toHaveBeenCalled();
            expect(roObserve).not.toHaveBeenCalled();

            // 8c. close() called MID-FLIGHT during highLevelSetViewStateAsync() -> disconnects ResizeObserver and never applies late height/onResize
            const { el: el8c, embed: embedDuringSetState } = makeEmbed();
            vi.spyOn(
                embedDuringSetState.mapContainer,
                'onOpen',
            ).mockImplementation(async () => {
                (
                    embedDuringSetState.mapContainer as unknown as {
                        _isOpen: boolean;
                    }
                )._isOpen = true;
                embedDuringSetState.mapContainer.display.mapDiv =
                    document.createElement('div');
                embedDuringSetState.mapContainer.display.map = {
                    off: vi.fn(),
                    remove: vi.fn(),
                } as any;
            });
            let resolveSetState!: () => void;
            vi.spyOn(
                embedDuringSetState.mapContainer,
                'highLevelSetViewStateAsync',
            ).mockImplementation(
                () =>
                    new Promise<any>((resolve) => {
                        resolveSetState = () => resolve(null);
                    }),
            );
            const onResizeSpy = vi.spyOn(embedDuringSetState, 'onResize');
            const openPromise2 = embedDuringSetState.open({
                ...structuredClone(
                    embedDuringSetState.mapContainer.defaultState,
                ),
                embeddedHeight: 420,
            });
            await Promise.resolve();
            embedDuringSetState.close();
            resolveSetState();
            await openPromise2;
            expect(roDisconnect).toHaveBeenCalledTimes(1);
            expect(onResizeSpy).not.toHaveBeenCalled();
            expect(el8c.style.height).toBe('');

            // 8d. External mapContainer.onClose() (e.g. plugin.onunload()) mid-highLevelSetViewStateAsync() STILL disconnects ResizeObserver without leaking
            roDisconnect.mockClear();
            const { el: el8d, embed: embedExternalClose } = makeEmbed();
            vi.spyOn(
                embedExternalClose.mapContainer,
                'onOpen',
            ).mockImplementation(async () => {
                (
                    embedExternalClose.mapContainer as unknown as {
                        _isOpen: boolean;
                    }
                )._isOpen = true;
                embedExternalClose.mapContainer.display.mapDiv =
                    document.createElement('div');
                embedExternalClose.mapContainer.display.map = {
                    off: vi.fn(),
                    remove: vi.fn(),
                } as any;
            });
            let resolveExternalSetState!: () => void;
            vi.spyOn(
                embedExternalClose.mapContainer,
                'highLevelSetViewStateAsync',
            ).mockImplementation(
                () =>
                    new Promise<any>((resolve) => {
                        resolveExternalSetState = () => resolve(null);
                    }),
            );
            const onResizeSpy2 = vi.spyOn(embedExternalClose, 'onResize');
            const openPromise3 = embedExternalClose.open({
                ...structuredClone(
                    embedExternalClose.mapContainer.defaultState,
                ),
                embeddedHeight: 360,
            });
            await Promise.resolve();
            embedExternalClose.mapContainer.onClose();
            resolveExternalSetState();
            await openPromise3;
            expect(roDisconnect).toHaveBeenCalledTimes(1);
            expect(onResizeSpy2).not.toHaveBeenCalled();
            expect(el8d.style.height).toBe('');
        } finally {
            vi.unstubAllGlobals();
        }

        // 9. checkStaleMarkerPopup() aborts cleanly when onClose() fires mid-getMousePosition()
        const c6 = makeContainer();
        c6.container.display.mapDiv = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        const popupDiv = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        (popupDiv as any).hasClass = (cls: string) =>
            popupDiv.classList.contains(cls);
        popupDiv.classList.add('visible');
        c6.container.display.popupDiv = popupDiv;
        c6.container.display.popupElement = leaflet.marker([-26.5, 29.2]);
        const closePopupSpy = vi.spyOn(
            c6.container as unknown as {
                closeMarkerPopup: (immediately: boolean) => void;
            },
            'closeMarkerPopup',
        );
        let resolveMouse!: (pos: { x: number; y: number }) => void;
        const mouseSpy = vi.spyOn(utils, 'getMousePosition').mockImplementation(
            () =>
                new Promise<{ x: number; y: number }>((resolve) => {
                    resolveMouse = resolve;
                }),
        );
        try {
            const staleCheck = (
                c6.container as unknown as {
                    checkStaleMarkerPopup: () => Promise<void>;
                }
            ).checkStaleMarkerPopup();
            c6.container.onClose();
            closePopupSpy.mockClear();
            resolveMouse({ x: 9999, y: 9999 });
            await expect(staleCheck).resolves.toBeUndefined();
            expect(closePopupSpy).not.toHaveBeenCalled();
        } finally {
            mouseSpy.mockRestore();
        }

        // 10. BaseMapView.shouldSaveToHistory() & onFileOpen() guard against unopened/closed/null-map states
        const leaf = new WorkspaceLeaf();
        const baseApp = new App();
        (baseApp.workspace as any).on = vi.fn(() => ({}));
        (baseApp.workspace as any).offref = vi.fn();
        (leaf as any).app = baseApp;
        class TestBaseMapView extends BaseMapView {
            getViewType() {
                return 'test-map-view';
            }
            getDisplayText() {
                return 'Test Map View';
            }
        }
        const baseView = new TestBaseMapView(
            leaf,
            structuredClone(DEFAULT_SETTINGS),
            {
                showMinimizeButton: false,
                showZoomButtons: false,
                showMapControls: false,
                showFilters: false,
                showView: false,
                showLinks: false,
                viewTabType: 'regular',
                showEmbeddedControls: false,
                showPresets: false,
                showEdit: false,
                showSearch: false,
                showRouting: false,
                showRealTimeButton: false,
                showPinDropControls: false,
                showLockButton: false,
                showOpenButton: false,
                autoZoom: false,
                emptyFitRevertsToDefault: false,
            },
            { app: baseApp, registerMapContainer: vi.fn() } as any,
        );
        baseView.app = baseApp;
        const setViewSpy = vi.spyOn(
            baseView.mapContainer,
            'internalSetViewState',
        );
        const mockFile = new TFile();
        mockFile.path = 'notes/test.md';
        // Before onOpen(): state is undefined, isOpen is false -> onFileOpen() must not throw
        await expect(baseView.onFileOpen(mockFile)).resolves.toBeUndefined();
        expect(setViewSpy).not.toHaveBeenCalled();
        // shouldSaveToHistory() with display.map === null and lastSavedState.mapCenter set -> must not throw
        (baseView as unknown as { lastSavedState: unknown }).lastSavedState =
            structuredClone(baseView.mapContainer.defaultState);
        baseView.mapContainer.display.map = null;
        expect(() =>
            baseView.shouldSaveToHistory(
                structuredClone(baseView.mapContainer.defaultState),
            ),
        ).not.toThrow();
    });
});
