import * as leaflet from 'leaflet';
import { App, TFile, WorkspaceLeaf } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';

const { hasTileMock, saveDownloadedTileMock, registerToLocationUpdatesMock } =
    vi.hoisted(() => ({
        hasTileMock: vi.fn<() => Promise<boolean>>(async () => false),
        saveDownloadedTileMock: vi.fn(),
        registerToLocationUpdatesMock: vi.fn(),
    }));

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

function attachObsidianDomHelpers<T extends HTMLElement>(el: T): T {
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
    anyEl.hasClass = (cls: string) => el.classList.contains(cls);
    anyEl.createDiv = (opts?: string | { cls?: string }) => {
        const div = attachObsidianDomHelpers(document.createElement('div'));
        if (typeof opts === 'string' && opts) div.classList.add(opts);
        else if (opts && typeof opts === 'object' && opts.cls)
            div.classList.add(opts.cls);
        el.appendChild(div);
        return div;
    };
    anyEl.createEl = (tag: string) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        el.appendChild(child);
        return child;
    };
    return el;
}

function makeTestApp() {
    const app = new App();
    (app.workspace as any).on = vi.fn(() => ({}));
    (app.workspace as any).offref = vi.fn();
    return app;
}

function makeOpenMapContainer(app: App = makeTestApp()) {
    const pluginStub = {
        registerMapContainer: vi.fn(),
    } as any;
    const parentEl = attachObsidianDomHelpers(document.createElement('div'));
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
    const tileRemove = vi.fn();
    const mapOff = vi.fn();
    const mapRemove = vi.fn();

    (container as unknown as { _isOpen: boolean })._isOpen = true;
    container.state = structuredClone(container.defaultState);
    container.display.mapDiv = attachObsidianDomHelpers(
        document.createElement('div'),
    );
    container.display.tileLayer = { remove: tileRemove } as any;
    container.display.map = {
        off: mapOff,
        remove: mapRemove,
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
        app,
        container,
        pmAddControls,
        pmRemoveControls,
        draggingDisable,
        updateControlsToState,
        lockUpdateFromState,
        editUpdateFromState,
        tileRemove,
        mapOff,
        mapRemove,
    };
}

describe('MapContainer, EmbeddedMap & BaseMapView async close lifecycle guards', () => {
    it('guards MapContainer.refreshMap() after onClose() so closed containers never re-mount Leaflet/WebGL', async () => {
        const { container, tileRemove, mapOff, mapRemove } =
            makeOpenMapContainer();

        container.onClose();
        expect(container.isOpen).toBe(false);
        expect(tileRemove).toHaveBeenCalledTimes(1);
        expect(mapOff).toHaveBeenCalledTimes(1);
        expect(mapRemove).toHaveBeenCalledTimes(1);
        expect(container.display.tileLayer).toBeNull();
        expect(container.display.map).toBeNull();

        const createMapSpy = vi.spyOn(container, 'createMap');
        await container.refreshMap();
        expect(createMapSpy).not.toHaveBeenCalled();
    });

    it('guards internalSetViewState() when onClose() fires mid-updateMarkersToState() or mid-autoFitMapToMarkers()', async () => {
        // 1. onClose() fires while updateMarkersToState() is in flight
        const c1 = makeOpenMapContainer();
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
        const c2 = makeOpenMapContainer();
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
    });

    it('guards post-onClose() calls to applyLock(), addZoomButtons(), updateTileLayerByState(), internalSetViewState(), clearAllRouting(), and removeSearchResultMarker()', async () => {
        const { container } = makeOpenMapContainer();
        container.onClose();

        expect(() => container.applyLock()).not.toThrow();
        expect(() => container.addZoomButtons()).not.toThrow();
        expect(() =>
            container.updateTileLayerByState(container.defaultState),
        ).not.toThrow();
        await expect(
            container.internalSetViewState(container.defaultState),
        ).resolves.toBeUndefined();
        expect(container.display.tileLayer).toBeNull();
        expect(container.display.zoomControls).toBeNull();
        expect(container.display.addFileControl).toBeNull();

        container.display.routingSource = { removeFrom: vi.fn() } as any;
        container.display.calculatedRoutes = [{} as any];
        container.display.searchResult = { removeFrom: vi.fn() } as any;
        expect(() => container.clearAllRouting(true)).not.toThrow();
        expect(() => container.removeSearchResultMarker()).not.toThrow();
        expect(container.display.routingSource).toBeNull();
        expect(container.display.calculatedRoutes).toEqual([]);
        expect(container.display.searchResult).toBeNull();
    });

    it('resets stale zoomControls/addFileControl in refreshMap() and aborts cleanly if onClose() fires mid-createMap() or mid-updateMarkersToState()', async () => {
        const c1 = makeOpenMapContainer();
        c1.container.display.zoomControls = {} as any;
        c1.container.display.addFileControl = {} as any;
        let resolveCreateMap!: () => void;
        vi.spyOn(c1.container, 'createMap').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveCreateMap = resolve;
                }),
        );
        const refreshMarkersSpy = vi
            .spyOn(c1.container, 'updateMarkersToState')
            .mockResolvedValue(undefined);
        const inFlightRefresh1 = c1.container.refreshMap();
        expect(c1.container.display.zoomControls).toBeNull();
        expect(c1.container.display.addFileControl).toBeNull();
        c1.container.onClose();
        resolveCreateMap();
        await expect(inFlightRefresh1).resolves.toBeUndefined();
        expect(refreshMarkersSpy).not.toHaveBeenCalled();
        expect(c1.updateControlsToState).not.toHaveBeenCalled();

        const c2 = makeOpenMapContainer();
        vi.spyOn(c2.container, 'createMap').mockImplementation(async () => {
            c2.container.display.map = {
                off: vi.fn(),
                remove: vi.fn(),
            } as any;
        });
        let resolveRefreshMarkers!: () => void;
        vi.spyOn(c2.container, 'updateMarkersToState').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveRefreshMarkers = resolve;
                }),
        );
        const inFlightRefresh2 = c2.container.refreshMap();
        await Promise.resolve();
        c2.container.onClose();
        resolveRefreshMarkers();
        await expect(inFlightRefresh2).resolves.toBeUndefined();
        expect(c2.updateControlsToState).not.toHaveBeenCalled();
    });

    it('aborts onOpen() without registering GPS listeners if onClose() fires during createMap()', async () => {
        const { container } = makeOpenMapContainer();
        (container as unknown as { _isOpen: boolean })._isOpen = false;
        container.settings.supportRealTimeGeolocation = true;
        container.viewSettings.showMapControls = false;
        registerToLocationUpdatesMock.mockClear();

        let resolveOpenCreateMap!: () => void;
        vi.spyOn(container, 'createMap').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveOpenCreateMap = resolve;
                }),
        );
        const inFlightOpen = container.onOpen();
        container.onClose();
        resolveOpenCreateMap();
        await expect(inFlightOpen).resolves.toBeUndefined();
        expect(registerToLocationUpdatesMock).not.toHaveBeenCalled();
        expect(container.display.popupDiv).toBeUndefined();
    });

    it('guards createTileLayer() async hasTile() after onClose(), after tileLayer swap, and debug-logs IDB rejections', async () => {
        const c1 = makeOpenMapContainer();
        c1.container.settings.cacheAllTiles = true;
        saveDownloadedTileMock.mockClear();
        let resolveHasTile!: (val: boolean) => void;
        hasTileMock.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveHasTile = resolve;
                }),
        );
        const tileLayer = c1.container.createTileLayer(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            {},
        );
        c1.container.display.tileLayer = tileLayer;
        const tileEl = tileLayer.createTile(
            { x: 1, y: 2, z: 3 } as leaflet.Coords,
            vi.fn(),
        );
        c1.container.onClose();
        resolveHasTile(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(saveDownloadedTileMock).not.toHaveBeenCalled();
        expect(tileEl.classList.contains('mv-online')).toBe(false);
        expect(tileEl.classList.contains('mv-offline')).toBe(false);

        const c2 = makeOpenMapContainer();
        c2.container.settings.cacheAllTiles = true;
        let resolveSwappedHasTile!: (val: boolean) => void;
        hasTileMock.mockImplementationOnce(
            () =>
                new Promise<boolean>((resolve) => {
                    resolveSwappedHasTile = resolve;
                }),
        );
        const oldTileLayer = c2.container.createTileLayer(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            {},
        );
        c2.container.display.tileLayer = oldTileLayer;
        const swappedTileEl = oldTileLayer.createTile(
            { x: 2, y: 3, z: 4 } as leaflet.Coords,
            vi.fn(),
        );
        c2.container.display.tileLayer = { remove: vi.fn() } as any;
        resolveSwappedHasTile(false);
        await new Promise((r) => setTimeout(r, 0));
        expect(saveDownloadedTileMock).not.toHaveBeenCalled();
        expect(swappedTileEl.classList.contains('mv-online')).toBe(false);

        const debugSpy = vi
            .spyOn(console, 'debug')
            .mockImplementation(() => undefined);
        try {
            hasTileMock.mockRejectedValueOnce(
                new Error('IDB transaction aborted'),
            );
            const rejectingTileLayer = c2.container.createTileLayer(
                'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                {},
            );
            c2.container.display.tileLayer = rejectingTileLayer;
            rejectingTileLayer.createTile(
                { x: 3, y: 4, z: 5 } as leaflet.Coords,
                vi.fn(),
            );
            await new Promise((r) => setTimeout(r, 0));
            expect(debugSpy).toHaveBeenCalledWith(
                'Offline tile cache check failed:',
                expect.any(Error),
            );
        } finally {
            debugSpy.mockRestore();
        }
    });

    it('prevents EmbeddedMap.open() from opening or leaking ResizeObserver on pre-open close(), mid-open close(), or external mapContainer.onClose()', async () => {
        const app = makeTestApp();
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

            // 1. close() called BEFORE open()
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

            // 2. close() called MID-FLIGHT during mapContainer.onOpen()
            const { embed: embedDuringOpen } = makeEmbed();
            let resolveEmbedOnOpen!: () => void;
            vi.spyOn(embedDuringOpen.mapContainer, 'onOpen').mockImplementation(
                () =>
                    new Promise<void>((resolve) => {
                        resolveEmbedOnOpen = resolve;
                    }),
            );
            const openPromise1 = embedDuringOpen.open(
                structuredClone(embedDuringOpen.mapContainer.defaultState),
            );
            embedDuringOpen.close();
            resolveEmbedOnOpen();
            await openPromise1;
            expect(resizeObserverCtor).not.toHaveBeenCalled();
            expect(roObserve).not.toHaveBeenCalled();

            // 3. close() called MID-FLIGHT during highLevelSetViewStateAsync()
            const { el: el3, embed: embedDuringSetState } = makeEmbed();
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
            const onResizeSpy1 = vi.spyOn(embedDuringSetState, 'onResize');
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
            expect(onResizeSpy1).not.toHaveBeenCalled();
            expect(el3.style.height).toBe('');

            // 4. External mapContainer.onClose() (e.g. plugin.onunload()) mid-highLevelSetViewStateAsync()
            roDisconnect.mockClear();
            const { el: el4, embed: embedExternalClose } = makeEmbed();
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
            expect(el4.style.height).toBe('');
        } finally {
            vi.unstubAllGlobals();
        }
    });

    it('guards checkStaleMarkerPopup() when onClose() fires mid-getMousePosition()', async () => {
        const { container } = makeOpenMapContainer();
        const popupDiv = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        popupDiv.classList.add('visible');
        container.display.popupDiv = popupDiv;
        container.display.popupElement = leaflet.marker([-26.5, 29.2]);
        const closePopupSpy = vi.spyOn(
            container as unknown as {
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
                container as unknown as {
                    checkStaleMarkerPopup: () => Promise<void>;
                }
            ).checkStaleMarkerPopup();
            container.onClose();
            closePopupSpy.mockClear();
            resolveMouse({ x: 9999, y: 9999 });
            await expect(staleCheck).resolves.toBeUndefined();
            expect(closePopupSpy).not.toHaveBeenCalled();
        } finally {
            mouseSpy.mockRestore();
        }
    });

    it('guards BaseMapView.onFileOpen() and shouldSaveToHistory() before open and with null display.map', async () => {
        const baseApp = makeTestApp();
        const leaf = new WorkspaceLeaf();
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

        await expect(baseView.onFileOpen(mockFile)).resolves.toBeUndefined();
        expect(setViewSpy).not.toHaveBeenCalled();

        (baseView as unknown as { lastSavedState: unknown }).lastSavedState =
            structuredClone(baseView.mapContainer.defaultState);
        baseView.mapContainer.display.map = null;
        expect(() =>
            baseView.shouldSaveToHistory(
                structuredClone(baseView.mapContainer.defaultState),
            ),
        ).not.toThrow();
    });

    it('closes open ClusterPickerPopup and hover tooltip when updateMapLayers rebuilds layers', () => {
        const { container } = makeOpenMapContainer();
        const viewDiv = attachObsidianDomHelpers(document.createElement('div'));
        document.body.appendChild(viewDiv);

        const unmountSpy = vi.fn();
        const keydownCleanupSpy = vi.fn();
        const pickerOverlay = viewDiv.createDiv('mv-cluster-picker-overlay');
        const hoverTooltip = viewDiv.createDiv('mv-cluster-hover-tooltip');

        (container as unknown as { _isOpen: boolean })._isOpen = true;
        container.display.viewDiv = viewDiv;
        container.display.map = {
            hasLayer: vi.fn(() => true),
            removeLayer: vi.fn(),
        } as unknown as leaflet.Map;
        container.display.clusterGroup = {
            addLayers: vi.fn(),
            removeLayers: vi.fn(),
            clearLayers: vi.fn(),
        } as unknown as leaflet.MarkerClusterGroup;
        container.display.polylines = [];
        container.display.controls = {
            refreshLayerSummaries: vi.fn(),
        } as unknown as typeof container.display.controls;
        container.display.clusterPickerEl = pickerOverlay;
        container.display.clusterPickerUnmount = unmountSpy;
        container.display.clusterPickerKeydownCleanup = keydownCleanupSpy;
        container.display.clusterHoverTooltip = hoverTooltip;

        // Trigger a cartography/layer rebuild via updateMapLayers
        container.state = structuredClone(container.defaultState);
        container.updateMapLayers([]);

        expect(unmountSpy).toHaveBeenCalledTimes(1);
        expect(keydownCleanupSpy).toHaveBeenCalledTimes(1);
        expect(container.display.clusterPickerEl).toBeNull();
        expect(viewDiv.querySelector('.mv-cluster-picker-overlay')).toBeNull();
        expect(hoverTooltip.classList.contains('mv-hidden')).toBe(true);

        viewDiv.remove();
    });
});
