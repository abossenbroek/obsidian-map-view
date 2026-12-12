import { App, TFile, WorkspaceLeaf } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockMapLibreFactory } from './testHelpers';

const { registerToLocationUpdatesMock, mapLibreFactory } = vi.hoisted(() => ({
    registerToLocationUpdatesMock: vi.fn(),
    mapLibreFactory: {
        current: null as ReturnType<typeof createMockMapLibreFactory> | null,
    },
}));

vi.mock('maplibre-gl', () => ({
    default: {
        Map: function MockMap(options: any) {
            if (!mapLibreFactory.current) {
                mapLibreFactory.current = createMockMapLibreFactory();
            }
            return mapLibreFactory.current.mapFactory(options);
        },
        addProtocol: vi.fn(),
        removeProtocol: vi.fn(),
    },
    addProtocol: vi.fn(),
    removeProtocol: vi.fn(),
}));
vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: vi.fn(),
}));
vi.mock('src/components/MarkerPopup.svelte', () => ({ default: {} }));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ClusterPickerPopup.svelte', () => ({ default: {} }));
vi.mock('src/settingsReactive.svelte', () => ({
    makeSettingsReactive: (s: unknown) => s,
}));
vi.mock('src/main', () => ({ default: class {} }));
vi.mock('src/viewControls', () => ({
    ViewControls: class {
        createControls = vi.fn();
        updateControlsToState = vi.fn();
        refreshLayerSummaries = vi.fn();
        reload = vi.fn();
        destroy = vi.fn();
    },
    AddFileControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
    },
    EditControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
        updateFromState = vi.fn();
    },
    GpsPinDropControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
        setBusy = vi.fn();
    },
    LegendControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
        updateEntries = vi.fn();
        setVisible = vi.fn();
    },
    LockControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
        updateFromState = vi.fn();
    },
    RealTimeControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
    },
    RoutingControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
    },
    SearchControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
    },
    ThumbPinDropControl: class {
        onAdd = vi.fn(() => document.createElement('div'));
        onRemove = vi.fn();
        updateIcon = vi.fn();
    },
}));
vi.mock('src/pinDropController', () => ({
    PinDropController: class {
        attachToMap = vi.fn();
        destroy = vi.fn();
        hasActiveSession = vi.fn(() => false);
        shouldSuppressContextMenu = vi.fn(() => false);
    },
}));
vi.mock('src/realTimeLocation', () => ({
    getAccuracyVisualStyle: vi.fn(() => ({
        color: '#2563eb',
        label: 'High',
        fillOpacity: 0.14,
    })),
    isSame: vi.fn(() => false),
    registerToLocationUpdates: registerToLocationUpdatesMock,
    unregisterLocationUpdates: vi.fn(),
}));

import { BaseMapView } from '../src/baseMapView';
import { EmbeddedMap } from '../src/embeddedMap';
import { LayerCache } from '../src/layerCache';
import { MapContainer } from '../src/mapContainer';
import { DEFAULT_SETTINGS } from '../src/settings';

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
    anyEl.setCssProps = (props: Record<string, string>) => {
        for (const [k, v] of Object.entries(props)) {
            el.style.setProperty(k, v);
        }
        return el;
    };
    anyEl.createDiv = (opts?: string | { cls?: string }) => {
        const div = attachObsidianDomHelpers(document.createElement('div'));
        if (typeof opts === 'string' && opts) div.classList.add(opts);
        else if (opts && typeof opts === 'object' && opts.cls)
            div.classList.add(opts.cls);
        el.appendChild(div);
        return div;
    };
    anyEl.createEl = (tag: string, opts?: { cls?: string; text?: string }) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        if (opts?.cls)
            child.classList.add(...opts.cls.split(/\s+/).filter(Boolean));
        if (opts?.text) child.textContent = opts.text;
        el.appendChild(child);
        return child;
    };
    anyEl.empty = () => {
        el.textContent = '';
    };
    return el;
}

function makeTestApp() {
    const app = new App();
    (app.workspace as any).on = vi.fn(() => ({}));
    (app.workspace as any).offref = vi.fn();
    return app;
}

async function makeOpenMapContainer(app: App = makeTestApp()) {
    const pluginStub = {
        app,
        layerCache: new LayerCache(),
        registerMapContainer: vi.fn(),
        waitForInitialization: vi.fn(async () => undefined),
        displayRulesCache: {
            runOn: vi.fn(() => [{}, {}, []]),
        },
    } as any;
    const parentEl = attachObsidianDomHelpers(document.createElement('div'));
    document.body.appendChild(parentEl);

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

    await container.onOpen();
    const harness = mapLibreFactory.current!.getLatestHarness()!;

    return {
        app,
        parentEl,
        container,
        harness,
    };
}

describe('MapContainer, EmbeddedMap & BaseMapView Pure-WebGL lifecycle guards', () => {
    beforeEach(() => {
        mapLibreFactory.current = createMockMapLibreFactory();
        registerToLocationUpdatesMock.mockClear();
    });

    afterEach(() => {
        document.body.innerHTML = '';
        vi.restoreAllMocks();
    });

    it('guards MapContainer.refreshMap() after onClose() so closed containers never re-mount WebGL', async () => {
        const { container, harness } = await makeOpenMapContainer();
        expect(container.isOpen).toBe(true);
        expect(container.display.engine).not.toBeNull();
        expect(container.display.geojsonGpu).not.toBeNull();
        expect(container.display.markersGpu).not.toBeNull();

        const countBeforeClose = mapLibreFactory.current!.harnesses.length;
        container.onClose();

        expect(container.isOpen).toBe(false);
        expect(harness.removed).toBe(true);
        expect(container.display.engine).toBeNull();
        expect(container.display.map).toBeNull();
        expect(container.display.geojsonGpu).toBeNull();
        expect(container.display.markersGpu).toBeNull();

        await container.refreshMap();
        expect(mapLibreFactory.current!.harnesses.length).toBe(
            countBeforeClose,
        );
    });

    it('guards internalSetViewState() when onClose() fires mid-updateMarkersToState() or mid-autoFitMapToMarkers()', async () => {
        // 1. onClose() fires while updateMarkersToState() is in flight
        const c1 = await makeOpenMapContainer();
        const updateControlsSpy1 = vi.spyOn(
            c1.container.display.controls!,
            'updateControlsToState',
        );
        const lockUpdateSpy1 = vi.spyOn(
            c1.container.display.lockControl!,
            'updateFromState',
        );
        const editUpdateSpy1 = vi.spyOn(
            c1.container.display.editControl!,
            'updateFromState',
        );
        const applyLockSpy1 = vi.spyOn(c1.container, 'applyLock');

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
        expect(applyLockSpy1).not.toHaveBeenCalled();
        expect(updateControlsSpy1).not.toHaveBeenCalled();
        expect(lockUpdateSpy1).not.toHaveBeenCalled();
        expect(editUpdateSpy1).not.toHaveBeenCalled();

        // 2. onClose() fires while autoFitMapToMarkers() is in flight
        const c2 = await makeOpenMapContainer();
        const updateControlsSpy2 = vi.spyOn(
            c2.container.display.controls!,
            'updateControlsToState',
        );
        const lockUpdateSpy2 = vi.spyOn(
            c2.container.display.lockControl!,
            'updateFromState',
        );
        const editUpdateSpy2 = vi.spyOn(
            c2.container.display.editControl!,
            'updateFromState',
        );
        const applyLockSpy2 = vi.spyOn(c2.container, 'applyLock');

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
        expect(applyLockSpy2).not.toHaveBeenCalled();
        expect(updateControlsSpy2).not.toHaveBeenCalled();
        expect(lockUpdateSpy2).not.toHaveBeenCalled();
        expect(editUpdateSpy2).not.toHaveBeenCalled();
    });

    it('guards post-onClose() calls to applyLock(), onMapModeChange(), internalSetViewState(), setHybridOverlayOpacity(), clearAllRouting(), and removeSearchResultMarker()', async () => {
        const { container } = await makeOpenMapContainer();
        container.onClose();

        expect(() => container.applyLock()).not.toThrow();
        expect(() => container.onMapModeChange()).not.toThrow();
        expect(() => container.setHybridOverlayOpacity(0.65)).not.toThrow();
        await expect(
            container.internalSetViewState(container.defaultState),
        ).resolves.toBeUndefined();
        expect(container.display.engine).toBeNull();
        expect(container.display.zoomCompassControl ?? null).toBeNull();
        expect(container.display.addFileControl ?? null).toBeNull();

        container.display.routingSource = {} as any;
        container.display.calculatedRoutes = [{} as any];
        container.display.searchResult = {} as any;
        expect(() => container.clearAllRouting(true)).not.toThrow();
        expect(() => container.removeSearchResultMarker()).not.toThrow();
        expect(container.display.routingSource).toBeNull();
        expect(container.display.calculatedRoutes).toEqual([]);
        expect(container.display.searchResult).toBeNull();
    });

    it('rebuilds engine cleanly in refreshMap() and aborts if onClose() fires mid-updateMarkersToState()', async () => {
        const { container, harness: firstHarness } =
            await makeOpenMapContainer();
        const updateControlsSpy = vi.spyOn(
            container.display.controls!,
            'updateControlsToState',
        );

        let resolveRefreshMarkers!: () => void;
        vi.spyOn(container, 'updateMarkersToState').mockImplementation(
            () =>
                new Promise<void>((resolve) => {
                    resolveRefreshMarkers = resolve;
                }),
        );

        const inFlightRefresh = container.refreshMap();
        await Promise.resolve();
        await Promise.resolve();
        // Old WebGL instance was torn down and replaced during refreshMap()
        expect(firstHarness.removed).toBe(true);
        const secondHarness = mapLibreFactory.current!.getLatestHarness()!;
        expect(secondHarness).not.toBe(firstHarness);

        container.onClose();
        expect(secondHarness.removed).toBe(true);
        resolveRefreshMarkers();
        await expect(inFlightRefresh).resolves.toBeUndefined();
        expect(updateControlsSpy).not.toHaveBeenCalled();
    });

    it('aborts onOpen() without registering GPS listeners if onClose() fires mid-open', async () => {
        const app = makeTestApp();
        const parentEl = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        const container = new MapContainer(
            parentEl,
            {
                ...structuredClone(DEFAULT_SETTINGS),
                supportRealTimeGeolocation: true,
            },
            {
                showMinimizeButton: false,
                showZoomButtons: false,
                showMapControls: false,
                showFilters: false,
                showView: false,
                showLinks: false,
                viewTabType: 'mini',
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
            {
                app,
                layerCache: new LayerCache(),
                registerMapContainer: vi.fn(),
                waitForInitialization: vi.fn(async () => undefined),
            } as any,
            app,
        );

        let resolveOpenCreateMap!: () => void;
        vi.spyOn(
            container as unknown as { createMap: () => Promise<void> },
            'createMap',
        ).mockImplementation(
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

    it('handles WebGL context eviction & restore safely before onClose()', async () => {
        const { container, harness } = await makeOpenMapContainer();
        const engine = container.display.engine!;

        // Simulate pool eviction of an embedded/background context -> removes WebGL instance without crashing container
        engine.evictWebGL(false);
        expect(harness.removed).toBe(true);
        expect(engine.isWebGLActive()).toBe(false);

        // Restoring allocates a fresh MapLibre instance
        const countBeforeRestore = mapLibreFactory.current!.harnesses.length;
        engine.mountWebGL();
        expect(engine.isWebGLActive()).toBe(true);
        expect(mapLibreFactory.current!.harnesses.length).toBe(
            countBeforeRestore + 1,
        );

        const restoredHarness = mapLibreFactory.current!.getLatestHarness()!;
        container.onClose();
        expect(restoredHarness.removed).toBe(true);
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
                const el = attachObsidianDomHelpers(
                    document.createElement('div'),
                );
                const embedPlugin = {
                    app,
                    layerCache: new LayerCache(),
                    registerMapContainer: vi.fn(),
                    waitForInitialization: vi.fn(async () => undefined),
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
            resizeObserverCtor.mockClear();
            roDisconnect.mockClear();
            const { el: el3, embed: embedDuringSetState } = makeEmbed();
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
            await Promise.resolve();
            embedDuringSetState.close();
            resolveSetState();
            await openPromise2;
            expect(roDisconnect).toHaveBeenCalledTimes(
                resizeObserverCtor.mock.calls.length,
            );
            expect(onResizeSpy1).not.toHaveBeenCalled();
            expect(el3.style.height).toBe('');

            // 4. External mapContainer.onClose() (e.g. plugin.onunload()) mid-highLevelSetViewStateAsync()
            resizeObserverCtor.mockClear();
            roDisconnect.mockClear();
            const { el: el4, embed: embedExternalClose } = makeEmbed();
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
            await Promise.resolve();
            embedExternalClose.mapContainer.onClose();
            resolveExternalSetState();
            await openPromise3;
            expect(roDisconnect).toHaveBeenCalledTimes(
                resizeObserverCtor.mock.calls.length,
            );
            expect(onResizeSpy2).not.toHaveBeenCalled();
            expect(el4.style.height).toBe('');
        } finally {
            vi.unstubAllGlobals();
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
            {
                app: baseApp,
                layerCache: new LayerCache(),
                registerMapContainer: vi.fn(),
            } as any,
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

    it('closes open ClusterPickerPopup and clears hover state when updateMapLayers rebuilds layers', async () => {
        const { container } = await makeOpenMapContainer();
        const viewDiv = container.display.viewDiv;

        const unmountSpy = vi.fn();
        const keydownCleanupSpy = vi.fn();
        const pickerOverlay = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        pickerOverlay.classList.add('mv-cluster-picker-overlay');
        viewDiv.appendChild(pickerOverlay);

        const hideTooltipSpy = vi.spyOn(
            container.display.interaction!,
            'hideClusterHoverTooltip',
        );

        container.display.clusterPickerEl = pickerOverlay;
        container.display.clusterPickerUnmount = unmountSpy;
        container.display.clusterPickerKeydownCleanup = keydownCleanupSpy;

        container.updateMapLayers([]);

        expect(unmountSpy).toHaveBeenCalledTimes(1);
        expect(keydownCleanupSpy).toHaveBeenCalledTimes(1);
        expect(container.display.clusterPickerEl).toBeNull();
        expect(viewDiv.querySelector('.mv-cluster-picker-overlay')).toBeNull();
        expect(hideTooltipSpy).toHaveBeenCalled();

        container.onClose();
    });
});
