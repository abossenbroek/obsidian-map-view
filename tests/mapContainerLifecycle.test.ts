import * as obsidian from 'obsidian';
import { App, Menu, TFile, WorkspaceLeaf } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockMapLibreFactory, makeFile } from './testHelpers';

const { registerToLocationUpdatesMock, mapLibreFactory, markerPopupMountSpy } =
    vi.hoisted(() => ({
        registerToLocationUpdatesMock: vi.fn(),
        mapLibreFactory: {
            current: null as ReturnType<
                typeof createMockMapLibreFactory
            > | null,
        },
        markerPopupMountSpy: {
            lastProps: null as Record<string, unknown> | null,
            setPinned: vi.fn(),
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
vi.mock('src/components/MarkerPopup.svelte', () => ({
    default: (_anchor: unknown, props: Record<string, unknown>) => {
        markerPopupMountSpy.lastProps = props;
        return { setPinned: markerPopupMountSpy.setPinned };
    },
}));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ClusterPickerPopup.svelte', () => ({
    default: () => ({}),
}));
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

import type { BaseGeoLayer } from '../src/baseGeoLayer';
import { BaseMapView } from '../src/baseMapView';
import { EmbeddedMap } from '../src/embeddedMap';
import type { HoverPopupController } from '../src/engine/hoverPopupController';
import type {
    HitTarget,
    InteractionEventMeta,
} from '../src/engine/interactionController';
import { FileMarker } from '../src/fileMarker';
import { GeoLatLng } from '../src/geo/latLng';
import { GeoJsonFeatureHandle, GeoJsonLayer } from '../src/geojsonLayer';
import { LayerCache } from '../src/layerCache';
import { MapContainer } from '../src/mapContainer';
import { DEFAULT_SETTINGS, type PluginSettings } from '../src/settings';
import { combineIterables } from '../src/utils';

interface TestMapContainerAccess {
    geojsonGpu: {
        getFeatureByKey(key: string):
            | {
                  key: string;
                  layerId: string;
                  featureIndex: number;
                  feature: GeoJSON.Feature;
              }
            | undefined;
    };
    markersGpu: {
        getClusterHoverPreview(
            clusterId: number,
            pointCount: number,
        ): Promise<unknown>;
    };
    drawController: {
        startDraw(mode: string): void;
        cancel(): void;
    };
    hoverController: HoverPopupController;
    handleHoverChange(
        next: HitTarget,
        prev: HitTarget,
        meta?: InteractionEventMeta,
    ): void;
    showMarkerPopup(
        layer: BaseGeoLayer,
        coord: GeoLatLng,
        pinned: boolean,
    ): void;
    closeMarkerPopup(hardClose: boolean): void;
    setPopupPinned(pinned: boolean): void;
    openLayerContextMenu(
        layer: BaseGeoLayer,
        coord: GeoLatLng,
        ev: MouseEvent,
        onMenuHide?: () => void,
    ): void;
    scheduleHoverPopupClose(forceReset?: boolean): void;
    resolveClusterHoverPreview(
        clusterId: number,
        pointCount: number,
    ): Promise<unknown>;
}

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

async function makeOpenMapContainer(
    app: App = makeTestApp(),
    settingsOverride?: Partial<PluginSettings>,
) {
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
        {
            ...structuredClone(DEFAULT_SETTINGS),
            ...(settingsOverride ?? {}),
        },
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
        expect(container.display.popupDiv).toBeNull();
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
                    new Promise<null>((resolve) => {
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
                    new Promise<null>((resolve) => {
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

    it('P0-1: preserves existing layers when updateMapLayers receives a lazy combineIterables backed by display.layers.layers', async () => {
        const { container } = await makeOpenMapContainer();
        const file1 = makeFile('notes/existing-a.md');
        const file2 = makeFile('notes/existing-b.md');
        const file3 = makeFile('notes/new-c.md');

        const existingA = new FileMarker(file1, new GeoLatLng(52.37, 4.89));
        const existingB = new FileMarker(file2, new GeoLatLng(51.92, 4.48));
        const newMarker = new FileMarker(file3, new GeoLatLng(52.09, 5.12));

        container.updateMapLayers([existingA, existingB]);
        expect(container.display.layers.size).toBe(2);

        // Pass lazy iterator backed directly by container.display.layers.layers
        const lazyCombined = combineIterables(container.display.layers.layers, [
            newMarker,
        ]);
        container.updateMapLayers(lazyCombined);

        expect(container.display.layers.size).toBe(3);
        expect(container.display.layers.get(existingA.id)).toBe(existingA);
        expect(container.display.layers.get(existingB.id)).toBe(existingB);
        expect(container.display.layers.get(newMarker.id)).toBe(newMarker);

        container.onClose();
    });

    it('P0-2: dynamically enforces offlineOnly transformRequest firewall when switching basemaps online <-> offline', async () => {
        const mapSources = [
            {
                name: 'Online OSM',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                maxZoom: 19,
                offlineOnly: false,
            },
            {
                name: 'Offline Vault Tiles',
                urlLight: 'https://offline.example.org/{z}/{x}/{y}.png',
                maxZoom: 18,
                offlineOnly: true,
            },
        ];
        const { container, harness } = await makeOpenMapContainer(
            makeTestApp(),
            { mapSources },
        );
        const transformRequest = harness.options.transformRequest;
        expect(typeof transformRequest).toBe('function');

        // Starts online: outbound https:// requests are permitted
        expect(transformRequest!('https://tile.example.com/1/2/3.png')).toEqual(
            { url: 'https://tile.example.com/1/2/3.png' },
        );

        // Switch online -> offlineOnly: true immediately blocks outbound https:// requests
        await (
            container as unknown as {
                applyBasemapForState: (
                    state: typeof container.state,
                    force: boolean,
                ) => Promise<void>;
            }
        ).applyBasemapForState(
            { ...container.state, chosenMapSource: 1 },
            true,
        );
        expect(() =>
            transformRequest!('https://tile.example.com/1/2/3.png'),
        ).toThrow(/Offline Guard/i);

        // Switch offlineOnly: true -> online immediately permits outbound https:// requests again
        await (
            container as unknown as {
                applyBasemapForState: (
                    state: typeof container.state,
                    force: boolean,
                ) => Promise<void>;
            }
        ).applyBasemapForState(
            { ...container.state, chosenMapSource: 0 },
            true,
        );
        expect(transformRequest!('https://tile.example.com/1/2/3.png')).toEqual(
            { url: 'https://tile.example.com/1/2/3.png' },
        );

        container.onClose();
    });

    it('P0-4: handles foreign-realm popout MouseEvent objects for right-click context menus and Ctrl-click modifiers', async () => {
        const { container } = await makeOpenMapContainer(makeTestApp(), {
            markerClickBehavior: 'dedicatedPane',
            markerCtrlClickBehavior: 'alwaysNewTab',
        });
        const marker = new FileMarker(
            makeFile('notes/popout-pin.md'),
            new GeoLatLng(-26.51, 29.18),
        );
        container.updateMapLayers([marker]);

        // Foreign-realm MouseEvent-like objects whose prototype is NOT window.MouseEvent.prototype
        const foreignRightClick = Object.assign(Object.create(null), {
            clientX: 120,
            clientY: 240,
            button: 2,
            ctrlKey: false,
            metaKey: false,
        });
        expect(foreignRightClick instanceof MouseEvent).toBe(false);

        const showAtPosSpy = vi.spyOn(Menu.prototype, 'showAtPosition');
        (
            container as unknown as {
                handleMapContextMenu: (target: unknown, meta: unknown) => void;
            }
        ).handleMapContextMenu(
            { kind: 'marker', markerId: marker.id, coord: marker.location },
            { coord: marker.location, originalEvent: foreignRightClick },
        );
        expect(showAtPosSpy).toHaveBeenCalledTimes(1);
        expect(showAtPosSpy).toHaveBeenCalledWith(foreignRightClick);

        // Foreign-realm Ctrl-click triggers markerCtrlClickBehavior ('newTab')
        const foreignCtrlClick = Object.assign(Object.create(null), {
            clientX: 120,
            clientY: 240,
            button: 0,
            ctrlKey: true,
            metaKey: false,
        });
        expect(foreignCtrlClick instanceof MouseEvent).toBe(false);

        const goToMarkerSpy = vi
            .spyOn(container, 'goToMarker')
            .mockResolvedValue(undefined);
        (
            container as unknown as {
                handleMapClick: (target: unknown, meta: unknown) => void;
            }
        ).handleMapClick(
            { kind: 'marker', markerId: marker.id, coord: marker.location },
            { coord: marker.location, originalEvent: foreignCtrlClick },
        );
        expect(goToMarkerSpy).toHaveBeenCalledWith(
            marker,
            'alwaysNewTab',
            true,
        );

        container.onClose();
    });

    it('P1-3 & P2-2: calls geojsonGpu.setHighlightByFeature on setHighlight and setLabelTheme on onMapModeChange', async () => {
        const { container } = await makeOpenMapContainer();
        const setHighlightByFeatureSpy = vi.fn();
        const setLabelThemeSpy = vi.fn();
        (container.display.geojsonGpu as any).setHighlightByFeature =
            setHighlightByFeatureSpy;
        (container.display.geojsonGpu as any).setLabelTheme = setLabelThemeSpy;

        const geoFile = makeFile('routes/track.geojson');
        const geoLayer = new GeoJsonLayer(geoFile);
        const featureHandle = new GeoJsonFeatureHandle(
            geoLayer,
            {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [29.18, -26.51] },
                properties: { name: 'Checkpoint' },
            },
            3,
        );

        container.setHighlight(featureHandle);
        expect(setHighlightByFeatureSpy).toHaveBeenCalledWith(geoLayer.id, 3);

        container.setHighlight(null);
        expect(setHighlightByFeatureSpy).toHaveBeenLastCalledWith(null);

        container.settings.chosenMapMode = 'dark';
        container.onMapModeChange();
        expect(setLabelThemeSpy).toHaveBeenCalledWith('dark');

        container.settings.chosenMapMode = 'light';
        container.onMapModeChange();
        expect(setLabelThemeSpy).toHaveBeenCalledWith('light');

        container.onClose();
    });

    it('P2-5b: removes touchMoveListener from original popout ownerDocument even if parentEl was detached before onClose()', async () => {
        const app = makeTestApp();
        const popoutDoc = document.implementation.createHTMLDocument('popout');
        const addSpy = vi.spyOn(popoutDoc, 'addEventListener');
        const removeSpy = vi.spyOn(popoutDoc, 'removeEventListener');

        const parentEl = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        Object.defineProperty(parentEl, 'ownerDocument', {
            value: popoutDoc,
            configurable: true,
        });
        (parentEl as any).doc = popoutDoc;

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
                displayRulesCache: { runOn: vi.fn(() => [{}, {}, []]) },
            } as any,
            app,
        );

        await container.onOpen();
        const touchAddCall = addSpy.mock.calls.find(
            (call) => call[0] === 'touchmove',
        );
        expect(touchAddCall).toBeDefined();

        // Simulate popout detachment: parentEl now resolves back to main window document
        Object.defineProperty(parentEl, 'ownerDocument', {
            value: document,
            configurable: true,
        });
        (parentEl as any).doc = document;

        container.onClose();
        expect(removeSpy).toHaveBeenCalledWith('touchmove', touchAddCall![1]);
    });

    it('defaults local PMTiles source with offlineOnly: undefined to activeOfflineOnly = true and blocks outbound https:// requests', async () => {
        const mapSources = [
            {
                name: 'Vault PMTiles',
                type: 'pmtiles' as const,
                urlLight: 'maps/region.pmtiles',
                maxZoom: 16,
            },
        ];
        const { container, harness } = await makeOpenMapContainer(
            makeTestApp(),
            { mapSources },
        );
        const transformRequest = harness.options.transformRequest;
        expect(typeof transformRequest).toBe('function');
        expect(container.display.engine?.isOfflineOnly()).toBe(true);
        expect(() =>
            transformRequest!('https://tile.example.com/1/2/3.png'),
        ).toThrow(/Offline Guard/i);

        container.onClose();
    });

    it('mounts persistent root style without raw remoteStyleUrl fetch for initial type: vector-style preset and hydrates via applyBasemapForState', async () => {
        const remoteStyleUrl = 'https://tiles.openfreemap.org/styles/bright';
        const resolvedStyle = {
            version: 8 as const,
            name: 'Bright Test',
            sources: {
                openmaptiles: {
                    type: 'vector' as const,
                    url: 'https://tiles.openfreemap.org/planet',
                },
            },
            layers: [
                {
                    id: 'background',
                    type: 'background' as const,
                    paint: { 'background-color': '#f8fafc' },
                },
            ],
        };
        const reqSpy = vi.spyOn(obsidian, 'requestUrl').mockResolvedValue({
            status: 200,
            headers: {},
            text: JSON.stringify(resolvedStyle),
            json: resolvedStyle,
            arrayBuffer: new ArrayBuffer(0),
        } as any);

        try {
            const mapSources = [
                {
                    name: 'OpenFreeMap Bright',
                    type: 'vector-style' as const,
                    urlLight: remoteStyleUrl,
                    maxZoom: 20,
                    offlineOnly: false,
                },
            ];
            const { container, harness } = await makeOpenMapContainer(
                makeTestApp(),
                { mapSources },
            );

            // Initial MapLibre mount MUST receive the persistent root style object — NEVER raw remoteStyleUrl
            expect(typeof harness.options.style).toBe('object');
            expect(harness.options.style).not.toBe(remoteStyleUrl);

            // Flush async applyBasemapForState hydration via requestUrl
            await vi.waitFor(() => {
                expect(reqSpy).toHaveBeenCalledWith(
                    expect.objectContaining({ url: remoteStyleUrl }),
                );
                expect(harness.setStyleCalls.length).toBeGreaterThanOrEqual(1);
            });
            expect(harness.setStyleCalls[0]).toEqual(resolvedStyle);

            container.onClose();
        } finally {
            reqSpy.mockRestore();
        }
    });

    it('enforces Safe-Corridor lava-floor immunity, on-card immunity, leave-card grace, and Pin/Menu auto-pin in MapContainer', async () => {
        vi.useFakeTimers();
        try {
            const { container } = await makeOpenMapContainer(makeTestApp(), {
                showNoteNamePopup: true,
                showNotePreview: false,
            });
            const testC = container as unknown as TestMapContainerAccess;
            const popupDiv = container.display.popupDiv!;
            expect(popupDiv).toBeTruthy();

            // Mock a positioned popup card directly above the pin at (400, 360)
            vi.spyOn(popupDiv, 'getBoundingClientRect').mockReturnValue({
                left: 260,
                top: 210,
                right: 540,
                bottom: 354,
                width: 280,
                height: 144,
                x: 260,
                y: 210,
                toJSON: () => ({}),
            } as DOMRect);

            const file = makeFile('Vantages/ChrisHani.md');
            const marker = new FileMarker(file, new GeoLatLng(-26.522, 29.15));
            marker.id = 'marker-chris-hani';
            container.display.layers.add(marker);

            const gjFile = makeFile('Secunda/plumes.geojson');
            const polyFeature: GeoJSON.Feature<GeoJSON.Polygon> = {
                type: 'Feature',
                properties: { name: 'Plume Hatch A' },
                geometry: {
                    type: 'Polygon',
                    coordinates: [
                        [
                            [29.12, -26.54],
                            [29.17, -26.54],
                            [29.17, -26.5],
                            [29.12, -26.5],
                            [29.12, -26.54],
                        ],
                    ],
                },
            };
            const gjLayer = new GeoJsonLayer(gjFile);
            gjLayer.geojson = {
                type: 'FeatureCollection',
                features: [polyFeature],
            };
            gjLayer.id = 'gj-plumes';
            container.display.layers.add(gjLayer);

            vi.spyOn(testC.geojsonGpu, 'getFeatureByKey').mockImplementation(
                (key: string) =>
                    key === 'poly-1'
                        ? {
                              key: 'poly-1',
                              layerId: 'gj-plumes',
                              featureIndex: 0,
                              feature: polyFeature,
                          }
                        : undefined,
            );

            const showSpy = vi.spyOn(testC, 'showMarkerPopup');
            const pinCoord = new GeoLatLng(-26.522, 29.15);

            // 1. Hover point marker -> instant open
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(container.display.popupLayer).toBe(marker);
            expect(showSpy).toHaveBeenCalledTimes(1);

            // 2. Move into Safe Corridor over underlying polygon -> lava-floor immunity locks point popup
            testC.handleHoverChange(
                {
                    kind: 'geojson-feature',
                    featureKey: 'poly-1',
                    layerId: 'mv-geo-polys-fill',
                    coord: pinCoord,
                },
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                {
                    point: { x: 460, y: 356 },
                    coord: pinCoord,
                    originalEvent: { clientX: 460, clientY: 356 } as MouseEvent,
                },
            );
            vi.advanceTimersByTime(350);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(container.display.popupLayer).toBe(marker);
            expect(showSpy).toHaveBeenCalledTimes(1);

            // 3. Enter popup card -> on-card immunity cancels all timers and survives 2000 ms + stray canvas hover
            popupDiv.dispatchEvent(new Event('mouseenter'));
            testC.handleHoverChange(
                {
                    kind: 'geojson-feature',
                    featureKey: 'poly-1',
                    layerId: 'mv-geo-polys-fill',
                    coord: pinCoord,
                },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 460, y: 260 },
                    coord: pinCoord,
                    originalEvent: { clientX: 460, clientY: 260 } as MouseEvent,
                },
            );
            vi.advanceTimersByTime(2000);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(container.display.popupLayer).toBe(marker);

            // 4. Leave-card grace: wobble out for 150 ms -> still visible -> re-enter rescues -> wait 500 ms -> still visible
            popupDiv.dispatchEvent(new Event('mouseleave'));
            vi.advanceTimersByTime(150);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            popupDiv.dispatchEvent(new Event('mouseenter'));
            vi.advanceTimersByTime(500);
            expect(popupDiv.classList.contains('visible')).toBe(true);

            // 5. Pin toggle and onOpenMenu temporary auto-pin (restored on menu hide)
            markerPopupMountSpy.setPinned.mockClear();
            const onTogglePin = markerPopupMountSpy.lastProps?.onTogglePin as
                | (() => void)
                | undefined;
            const onOpenMenu = markerPopupMountSpy.lastProps?.onOpenMenu as
                | ((ev: MouseEvent) => void)
                | undefined;
            expect(typeof onTogglePin).toBe('function');
            expect(typeof onOpenMenu).toBe('function');
            onTogglePin!();
            expect(popupDiv.classList.contains('mv-popup-pinned')).toBe(true);
            expect(markerPopupMountSpy.setPinned).toHaveBeenLastCalledWith(
                true,
            );
            popupDiv.dispatchEvent(new Event('mouseleave'));
            vi.advanceTimersByTime(1000);
            expect(popupDiv.classList.contains('visible')).toBe(true);

            // Unpin via toggle while outside card schedules 380 ms close grace;
            // onOpenMenu temporarily pins until menu hides, then restores unpinned state
            onTogglePin!();
            expect(popupDiv.classList.contains('mv-popup-pinned')).toBe(false);
            let capturedHideCb: (() => void) | undefined;
            const openMenuSpy = vi
                .spyOn(testC, 'openLayerContextMenu')
                .mockImplementation((_l, _c, _e, onMenuHide) => {
                    capturedHideCb = onMenuHide;
                });
            onOpenMenu!({ clientX: 400, clientY: 250 } as MouseEvent);
            expect(popupDiv.classList.contains('mv-popup-pinned')).toBe(true);
            vi.advanceTimersByTime(600);
            expect(popupDiv.classList.contains('visible')).toBe(true);

            // Menu closes -> restores unpinned state and schedules 380 ms close grace
            expect(typeof capturedHideCb).toBe('function');
            capturedHideCb!();
            openMenuSpy.mockRestore();
            expect(popupDiv.classList.contains('mv-popup-pinned')).toBe(false);
            vi.advanceTimersByTime(200);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            vi.advanceTimersByTime(200);
            expect(popupDiv.classList.contains('visible')).toBe(false);

            // 6. Fast polygon sweep (< 110 ms) does NOT open polygon popup; 120 ms dwell DOES
            testC.handleHoverChange(
                {
                    kind: 'geojson-feature',
                    featureKey: 'poly-1',
                    layerId: 'mv-geo-polys-fill',
                    coord: pinCoord,
                },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 300, y: 300 },
                    coord: pinCoord,
                    originalEvent: { clientX: 300, clientY: 300 } as MouseEvent,
                },
            );
            vi.advanceTimersByTime(70);
            testC.handleHoverChange(
                { kind: 'none', coord: pinCoord },
                {
                    kind: 'geojson-feature',
                    featureKey: 'poly-1',
                    layerId: 'mv-geo-polys-fill',
                    coord: pinCoord,
                },
            );
            vi.advanceTimersByTime(200);
            expect(popupDiv.classList.contains('visible')).toBe(false);

            // Intentional dwell >= 110 ms opens polygon popup
            testC.handleHoverChange(
                {
                    kind: 'geojson-feature',
                    featureKey: 'poly-1',
                    layerId: 'mv-geo-polys-fill',
                    coord: pinCoord,
                },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 300, y: 300 },
                    coord: pinCoord,
                    originalEvent: { clientX: 300, clientY: 300 } as MouseEvent,
                },
            );
            vi.advanceTimersByTime(120);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(container.display.popupLayer).toBeInstanceOf(
                GeoJsonFeatureHandle,
            );

            // 7. onClose cleans up all pending timers cleanly without throwing
            testC.scheduleHoverPopupClose();
            container.onClose();
            vi.advanceTimersByTime(2000);
            expect(testC.hoverController.hasPendingTimers()).toBe(false);
            expect(testC.hoverController.isCorridorActive()).toBe(false);
        } finally {
            vi.useRealTimers();
        }
    });

    it('enforces P0-1 close-rehover, P1-3 movestart/zoomstart cleanup, P1-4 Escape focus restore, P2-1 cluster suppression & P2-3 mobile pin omission in MapContainer', async () => {
        vi.useFakeTimers();
        try {
            const { container, harness } = await makeOpenMapContainer(
                makeTestApp(),
                {
                    showNoteNamePopup: true,
                    showNotePreview: false,
                    showClusterPreview: true,
                },
            );
            const testC = container as unknown as TestMapContainerAccess;
            const popupDiv = container.display.popupDiv!;
            const mapDiv = container.display.mapDiv!;
            vi.spyOn(popupDiv, 'getBoundingClientRect').mockReturnValue({
                left: 260,
                top: 210,
                right: 540,
                bottom: 354,
                width: 280,
                height: 144,
                x: 260,
                y: 210,
                toJSON: () => ({}),
            } as DOMRect);

            const file = makeFile('Vantages/SecundaPin.md');
            const marker = new FileMarker(file, new GeoLatLng(-26.522, 29.15));
            marker.id = 'marker-secunda-1';
            container.display.layers.add(marker);
            const pinCoord = new GeoLatLng(-26.522, 29.15);

            // Desktop: onTogglePin IS passed to MarkerPopup
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(typeof markerPopupMountSpy.lastProps?.onTogglePin).toBe(
                'function',
            );

            // P2-1: Cluster hover preview is suppressed while popup has active corridor
            const clusterPreviewSpy = vi.spyOn(
                testC.markersGpu,
                'getClusterHoverPreview',
            );
            await expect(
                testC.resolveClusterHoverPreview(42, 5),
            ).resolves.toBeNull();
            expect(clusterPreviewSpy).not.toHaveBeenCalled();

            // P0-1: Clicking Close (doClose) while pointer is over popup resets isPointerOverPopup so re-hover works immediately
            popupDiv.dispatchEvent(new Event('mouseenter'));
            expect(testC.hoverController.isPointerOverPopup()).toBe(true);
            const doClose = markerPopupMountSpy.lastProps
                ?.doClose as () => void;
            doClose();
            expect(popupDiv.classList.contains('visible')).toBe(false);
            expect(testC.hoverController.isPointerOverPopup()).toBe(false);

            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);

            // P2-10: Pressing Escape inside an editable input/contenteditable child does NOT swallow Escape or close popup
            const embeddedInput = document.createElement('input');
            popupDiv.appendChild(embeddedInput);
            const parentKeySpy = vi.fn();
            container.display.viewDiv.addEventListener('keydown', parentKeySpy);
            embeddedInput.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            expect(parentKeySpy).toHaveBeenCalledTimes(1);
            container.display.viewDiv.removeEventListener(
                'keydown',
                parentKeySpy,
            );
            embeddedInput.remove();

            // P1-4: Pressing Escape directly inside popupDiv closes popup and restores focus to mapDiv
            const focusSpy = vi.spyOn(mapDiv, 'focus');
            popupDiv.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
            expect(popupDiv.classList.contains('visible')).toBe(false);
            expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });

            // P1-3: movestart & zoomstart close unpinned hover popups immediately, but preserve pinned popups
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            harness.emit('movestart');
            expect(popupDiv.classList.contains('visible')).toBe(false);

            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            harness.emit('zoomstart');
            expect(popupDiv.classList.contains('visible')).toBe(false);

            // P2-8: webglcontextlost closes unpinned hover popups and clears pending timers
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            harness.emit('webglcontextlost');
            expect(popupDiv.classList.contains('visible')).toBe(false);
            expect(testC.hoverController.hasPendingTimers()).toBe(false);

            // P2-7: openClusterPicker closes unpinned hover popups and suppresses hover while open
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            container.openClusterPicker(
                [
                    {
                        id: marker.id,
                        markerId: marker.id,
                        title: 'SecundaPin',
                        location: pinCoord,
                        fileMarker: marker,
                    },
                ],
                pinCoord,
            );
            expect(popupDiv.classList.contains('visible')).toBe(false);
            // Attempting to hover another pin while cluster picker is open must be suppressed
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(false);
            container.closeClusterPicker();

            // Pinned popup survives movestart
            testC.showMarkerPopup(marker, pinCoord, true);
            expect(popupDiv.classList.contains('visible')).toBe(true);
            harness.emit('movestart');
            expect(popupDiv.classList.contains('visible')).toBe(true);

            // Round-3 P1: Entering draw mode closes an unpinned hover popup (with pending close timer) instead of stranding it
            testC.closeMarkerPopup(true);
            testC.handleHoverChange(
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                { kind: 'none', coord: pinCoord },
                {
                    point: { x: 400, y: 360 },
                    coord: pinCoord,
                    originalEvent: { clientX: 400, clientY: 360 } as MouseEvent,
                },
            );
            expect(popupDiv.classList.contains('visible')).toBe(true);
            // Move off pin toward draw toolbar so 380 ms close timer is ticking
            testC.handleHoverChange(
                { kind: 'none', coord: new GeoLatLng(-26.5, 29.1) },
                { kind: 'marker', markerId: marker.id, coord: pinCoord },
                {
                    point: { x: 750, y: 40 },
                    coord: new GeoLatLng(-26.5, 29.1),
                    originalEvent: { clientX: 750, clientY: 40 } as MouseEvent,
                },
            );
            testC.drawController.startDraw('polygon');
            expect(popupDiv.classList.contains('visible')).toBe(false);
            expect(testC.hoverController.hasPendingTimers()).toBe(false);
            testC.drawController.cancel();

            // P2-3: Mobile omits onTogglePin so MarkerPopup hides the Pin button
            const prevIsMobile = obsidian.Platform.isMobile;
            obsidian.Platform.isMobile = true;
            try {
                markerPopupMountSpy.lastProps = null;
                testC.showMarkerPopup(marker, pinCoord, true);
                expect(
                    markerPopupMountSpy.lastProps?.onTogglePin,
                ).toBeUndefined();
            } finally {
                obsidian.Platform.isMobile = prevIsMobile;
            }

            container.onClose();
        } finally {
            vi.useRealTimers();
        }
    });
});
