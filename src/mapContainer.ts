/**
 * @module mapContainer
 * Core Leaflet map controller (`MapContainer`) shared across all Map View
 * surfaces (`MainMapView`, `MiniMapView`, `BasesMapView`, `EmbeddedMap`, and
 * `MapPreviewPopup`). Manages Leaflet initialization, tile sources and offline
 * tile caching, marker clustering, query/Bases filtering, link and ordered-route
 * polylines, marker popups, Leaflet-Geoman editing, routing, real-time GPS
 * overlays, pin-drop delegation, and lock state.
 */

import * as leaflet from 'leaflet';
import {
    App,
    BasesQueryResult,
    Editor,
    type EventRef,
    Menu,
    MenuItem,
    Notice,
    TAbstractFile,
    TFile,
    Vault,
    WorkspaceLeaf,
} from 'obsidian';
// Ugly hack for obsidian-leaflet compatability, see https://github.com/esm7/obsidian-map-view/issues/6
import 'leaflet-fullscreen';
import '@geoman-io/leaflet-geoman-free';
import '@geoman-io/leaflet-geoman-free/dist/leaflet-geoman.css';
import type { Feature, Geometry, Point, Polygon } from 'geojson';

import 'leaflet/dist/leaflet.css';
import 'leaflet-geosearch/dist/geosearch.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import 'leaflet.markercluster';
import {
    createPopper,
    type Instance as PopperInstance,
    type VirtualElement,
} from '@popperjs/core';
import {
    hasTile,
    type TileLayerOffline,
    tileLayerOffline,
} from 'leaflet.offline';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import { logDebug } from 'src/debugLog';
import {
    createEdgeLabelMarker,
    createFlowArrowDecorator,
    type FlowArrowDecoratorHandle,
} from 'src/cartography/arrowDecorators';
import {
    buildFovWedgeGeoJsonFeature,
    buildRangeRingPoints,
    computeHorizontalFovDeg,
    createFovOverlayGroup,
    extractFovSpecFromProperties,
    geodesicDistanceAndBearing,
} from 'src/cartography/fovGeometry';
import {
    CARTOGRAPHY_PANE_ZINDEX,
    CARTOGRAPHY_PANES,
    clampNumber,
    createGeoJsonPointLayer,
    extractFeatureGroup,
    type ResolvedFeatureStyle,
    resolveFeatureStyle,
} from 'src/cartography/geojsonStyleResolver';
import {
    buildCartographicLegendEntries,
    buildLayerFileSummaries,
    extractLayerFeatures,
    isFeatureHiddenByState,
    type LayerFileSummary,
} from 'src/cartography/layerSummary';
import { createSemanticClusterIcon } from 'src/cartography/semanticClusters';
import { SvgPatternRegistry } from 'src/cartography/svgPatterns';
import * as consts from 'src/consts';
import { addEdgesToMarkers, FileMarker, moveFileMarker } from 'src/fileMarker';
import { FloatingPath } from 'src/floatingPath';
import {
    appendFeatureToGeoJsonFile,
    createGeoJsonInFile,
    editGeoJson,
    GeoJsonFeatureHandle,
    GeoJsonLayer,
    reconstructEditedFeature,
} from 'src/geojsonLayer';
import { GeoSearchResult } from 'src/geosearch';
import { LayerCache } from 'src/layerCache';
import MapViewPlugin from 'src/main';
import {
    areStatesEqual,
    cloneMapState,
    getCodeBlock,
    type MapState,
    mergeStates,
    stateToUrl,
} from 'src/mapState';
import { createMarkerInFile } from 'src/markerActions';
import { getIconFromOptions, type IconOptions } from 'src/markerIcons';
import { getMarkerFromUser } from 'src/markerSelectDialog';
import * as menus from 'src/menus';
import * as offlineTiles from 'src/offlineTiles.svelte';
import { PinDropController } from 'src/pinDropController';
import { Query } from 'src/query';
import {
    getAccuracyVisualStyle,
    isSame,
    type RealTimeLocation,
    registerToLocationUpdates,
    unregisterLocationUpdates,
} from 'src/realTimeLocation';
import { type RoutingResult } from 'src/routing';
import {
    DEFAULT_SETTINGS,
    getTileSubdomains,
    isVectorTileSource,
    type OpenBehavior,
    type PluginSettings,
    type TileSource,
} from 'src/settings';
import {
    shouldSuppressDarkModeCssInvert,
    VectorBasemapLayer,
} from 'src/vector/vectorBasemapLayer';
import { resolveTileSourceAttribution } from 'src/vector/vectorStyleBuilder';
import * as utils from 'src/utils';
import {
    AddFileControl,
    EditControl,
    GpsPinDropControl,
    LegendControl,
    LockControl,
    RealTimeControl,
    RoutingControl,
    SearchControl,
    ThumbPinDropControl,
    ViewControls,
} from 'src/viewControls';
import { mount, unmount } from 'svelte';
import MarkerPopup from './components/MarkerPopup.svelte';

interface MarkerClusterEvent extends leaflet.LeafletEvent {
    propagatedFrom: leaflet.MarkerCluster & { activePopup?: HTMLDivElement };
}

type VaultWithConfig = Vault & { getConfig?: (key: string) => unknown };
type WorkspaceLeafWithParent = WorkspaceLeaf & { parent?: unknown };

/**
 * Per-view UI and behavior configuration supplied when instantiating a `MapContainer`.
 * Controls which map controls are mounted and how auto-zoom/animations behave.
 */
export type ViewSettings = {
    /** Show the collapse/minimize button on the top control bar. */
    showMinimizeButton: boolean;
    /** Show Leaflet `+`/`-` zoom controls when the map is unlocked. */
    showZoomButtons: boolean;
    /** Mount the top `ViewControls` toolbar panel. */
    showMapControls: boolean;
    /** Show the query/filter section inside `ViewControls`. */
    showFilters: boolean;
    /** Show the view options (map source, links, labels) section inside `ViewControls`. */
    showView: boolean;
    /** Show the link-edges toggle inside `ViewControls`. */
    showLinks: boolean;
    /** Layout variant for the view tab (`'regular'` for full views, `'mini'` for compact/embedded views). */
    viewTabType: 'regular' | 'mini';
    /** Show embedded-map persistence controls (Save to code block / Copy from Map View). */
    showEmbeddedControls: boolean;
    /** Show saved-presets selector inside `ViewControls`. */
    showPresets: boolean;
    /** Show edit-mode toggle and Leaflet-Geoman drawing tools. */
    showEdit: boolean;
    /** Show the map search control. */
    showSearch: boolean;
    /** Show the routing control. */
    showRouting: boolean;
    /** Show a button to open this map's state in a full `MainMapView`. */
    showOpenButton: boolean;
    /** Show the real-time GPS focus/follow control (when enabled in global settings). */
    showRealTimeButton: boolean;
    /** Show one-tap GPS and thumb/crosshair pin-drop controls. */
    showPinDropControls?: boolean;
    /** Show the lock/unlock button; views without this flag refuse to enter locked state. */
    showLockButton: boolean;

    /**
     * Override the global `autoZoom` setting for this view.
     * Unlike the global option, view-level `autoZoom` also re-fits on `setState`
     * transitions such as opening a new view or switching notes.
     */
    autoZoom?: boolean;
    /** When `true`, `autoFitMapToMarkers` resets to `defaultState` if zero markers match. */
    emptyFitRevertsToDefault?: boolean;
    /** Disable Leaflet pan/zoom animations (used by hover previews). */
    skipAnimations?: boolean;
};

/**
 * Self-contained Leaflet map controller mounted inside an arbitrary `HTMLElement`.
 *
 * Separates logical `state` (`MapState`) from live Leaflet/DOM objects (`display`),
 * coordinates concurrency guards (`freezeMap`, `ongoingChanges`) during user
 * interactions, and registers itself with `MapViewPlugin` for incremental file updates.
 */
export class MapContainer {
    private app: App;
    /** Global Map View plugin settings. */
    public settings: PluginSettings;
    /** Feature visibility and behavior settings for this container instance. */
    public viewSettings: ViewSettings;
    private parentEl: HTMLElement;
    /** If this container is backed by an Obsidian Bases query, the active query result. */
    public basesQueryResult: BasesQueryResult | null = null;
    /**
     * Current logical state of the map, kept separate from live Leaflet display
     * objects. Should only be replaced inside `updateMarkersToState` or
     * `updateStateAfterMapChange`.
     */
    public state: MapState;
    /** Live DOM elements, Leaflet instances, controls, and active overlays for this map. */
    public display = new (class {
        /** The main HTML element holding the entire view (map and controls) */
        viewDiv: HTMLDivElement;
        /** The HTML element holding the map */
        mapDiv: HTMLDivElement;
        /** The load animation div */
        loadAnimationDiv: HTMLDivElement;
        /** The element holding map marker popups */
        popupDiv: HTMLDivElement;
        popperInstance: PopperInstance;
        popupElement: leaflet.Layer;
        popupElementUnmount: () => void;
        popupClickEventListener: (ev: MouseEvent) => void;
        /** The leaflet map instance */
        map: leaflet.Map;
        tileLayer: TileLayerOffline | VectorBasemapLayer;
        /** The cluster management class */
        clusterGroup: leaflet.MarkerClusterGroup;
        /** Dedicated non-clustered overlay group for GeoJSON polygons, lines, and trajectory points */
        geojsonOverlayGroup: leaflet.LayerGroup = null;
        /** Dedicated overlay group for camera sightlines and FOV wedges */
        fovOverlayGroup: leaflet.LayerGroup = null;
        /** Shared per-container SVG `<defs><pattern>` hatch/stipple registry */
        patternRegistry: SvgPatternRegistry = null;
        /** Active zoom-aware flow arrow decorator handles keyed by `GeoJsonLayer.id` */
        flowDecorators: Map<string, FlowArrowDecoratorHandle[]> = new Map();
        /** GeoJSON point markers explicitly opted into `marker-cluster: 'always'`, keyed by `GeoJsonLayer.id` */
        clusteredGeoJsonMarkers: Map<string, leaflet.Layer[]> = new Map();
        /** Floating collapsible cartographic legend control */
        legendControl: LegendControl = null;
        /** First-click tripod coordinate when drawing a 2-click Camera FOV Wedge in Edit Mode */
        fovDrawOrigin: leaflet.LatLng = null;
        /** Temporary origin preview marker while drawing a 2-click Camera FOV Wedge */
        fovDrawPreview: leaflet.Layer = null;
        /** The layers currently on the map */
        layers: LayerCache = new LayerCache();
        /** The polylines currently on the map */
        polylines: leaflet.Polyline[] = [];
        /** Ordered list route polylines (when state.connectOrder is enabled) */
        orderPolylines: leaflet.Polyline[] = [];
        /** The view controls */
        controls: ViewControls;
        /** The zoom controls */
        zoomControls: leaflet.Control.Zoom;
        /** The search controls (search & clear buttons) */
        searchControls: SearchControl = null;
        /** The routing controls */
        routingControls: RoutingControl = null;
        /** The real-time geolocation controls */
        realTimeControls: RealTimeControl = null;
        /** One-tap GPS pin-drop control */
        gpsPinControl: GpsPinDropControl = null;
        /** Thumb / crosshair pan-and-drop pin control */
        thumbPinControl: ThumbPinDropControl = null;
        /** The pencil button for showing edit controls */
        editControl: EditControl = null;
        /** The "add file" button that appears in Edit Mode below the edit tools */
        addFileControl: AddFileControl = null;
        /** The lock control */
        lockControl: LockControl = null;
        /** A marker of the last search result */
        searchResult: leaflet.Marker = null;
        /** The currently highlighted marker (if any) */
        highlight: leaflet.Layer = null;
        /** The actual entity that is highlighted, which is either equal to the above, or the cluster group that it belongs to */
        actualHighlight: leaflet.Marker = null;
        /** The marker used to denote a routing source if any */
        routingSource: leaflet.Marker = null;
        /** The routes added to the map */
        calculatedRoutes: leaflet.GeoJSON[] = [];
        realTimeLocationMarker: leaflet.Layer = null;
        realTimeLocationRadius: leaflet.Circle = null;
        /** Part of an ugly mechanism that's required to cache loaded tiles */
        offlineHelperCanvas: HTMLCanvasElement = null;
    })();
    /**
     * Queue of one-shot callbacks executed once the map has finished updating and
     * reports a non-zero pixel size. Drained and cleared by `doPostUpdateActions`.
     */
    public postUpdateActions: (() => void)[] = [];
    /** Reference count of in-flight Leaflet pan/zoom interactions used to suppress competing state writes. */
    public ongoingChanges = 0;
    /** When `true`, suppresses programmatic `setView` / marker updates while syncing user-driven map movement. */
    public freezeMap: boolean = false;
    private plugin: MapViewPlugin;
    /** Baseline fallback state initialized from plugin settings or overridden by an embedded view. */
    public defaultState: MapState;
    /** Most recent real-time GPS reading rendered on this map, or `null` if unavailable. */
    public lastRealTimeLocation: RealTimeLocation = null;
    /**
     * The Workspace Leaf that a note was last opened in when a new pane was created.
     * This is saved so the same leaf can be reused when opening subsequent notes, making the flow consistent & predictable for the user.
     */
    private lastPaneLeaf: WorkspaceLeaf;
    /**
     * Same as above, but saved separately for when a new tab was created.
     */
    private lastTabLeaf: WorkspaceLeaf;
    /** Is the view currently open */
    private _isOpen: boolean = false;

    /**
     * Returns whether this `MapContainer` is currently open and mounted.
     *
     * @returns `true` while open; `false` before `onOpen()` or after `onClose()`.
     */
    public get isOpen(): boolean {
        return this._isOpen;
    }
    // MapContainer objects have an increasing ID for the purpose of being able to identify themselves in the BaseGeoLayer.geoLayers
    // maps
    private mapContainerId: number;
    private static staticMaxMapContainerId: number = 0;
    /** On an embedded map view, the note file containing this embed (used by listMode pin-drop). */
    public sourceFile: TFile | null = null;
    /** Optional heading scoping an embedded listMode map. */
    public sourceHeading: string | null = null;
    /** Controller for Google-Maps-style GPS & thumb pin dropping with zoom-scale accuracy rings */
    public pinDropController: PinDropController | null = null;
    /** On an embedded map view, this is set by the parent view object so the relevant button can call it. */
    public updateCodeBlockCallback: () => Promise<void>;
    /** On an embedded map view, this is set by the parent view object so the relevant button can call it. */
    public updateCodeBlockFromMapViewCallback: () => Promise<void>;
    /** On a Bases map view, this is set by the parent view object so it can update view properties according to user-led state changs. */
    public onStateChangedByUserCallback: (newState: MapState) => void;
    private inDragMode = false;
    private touchMoveListener: ((ev: TouchEvent) => void) | null = null;
    private popupCheckInterval: number | null = null;
    private cssChangeEventRef: EventRef | null = null;

    /**
     * Constructs a new `MapContainer`, assigns a unique monotonically increasing
     * `containerId`, registers with `MapViewPlugin`, and subscribes to Obsidian
     * `css-change` events so theme switches refresh tiles automatically.
     *
     * @param parentEl Host DOM element into which the map and controls will be mounted on `onOpen`.
     * @param settings Global plugin settings.
     * @param viewSettings Feature/control visibility configuration for this view.
     * @param plugin Owning `MapViewPlugin` instance.
     * @param app Obsidian `App` instance.
     */
    constructor(
        parentEl: HTMLElement,
        settings: PluginSettings,
        viewSettings: ViewSettings,
        plugin: MapViewPlugin,
        app: App,
    ) {
        this.settings = settings;
        this.viewSettings = viewSettings;
        this.plugin = plugin;
        this.app = app;
        this.plugin.registerMapContainer(this);
        this.mapContainerId = MapContainer.staticMaxMapContainerId;
        MapContainer.staticMaxMapContainerId++;
        // Create the default state by the configuration. Since state fields can be added on new plugin versions,
        // we start by applying the state from DEFAULT_SETTINGS, so new fields can get default vaules
        this.defaultState = mergeStates(
            DEFAULT_SETTINGS.defaultState,
            this.settings.defaultState,
        );
        this.parentEl = parentEl;

        this.cssChangeEventRef = this.app.workspace.on('css-change', () => {
            this.onMapModeChange();
        });
    }

    /**
     * Returns the current logical `MapState` for this container.
     *
     * @returns Current `MapState` instance.
     */
    getState(): MapState {
        return this.state;
    }

    /**
     * Copies an `obsidian://mapview?do=open&...` deep link representing the
     * current map state to the system clipboard and displays a confirmation notice.
     */
    copyStateUrl() {
        const params = stateToUrl(this.state);
        const url = `obsidian://mapview?do=open&${params}`;
        void navigator.clipboard.writeText(url);
        new Notice('Copied state URL to clipboard');
    }

    /**
     * Copies a fenced ```` ```mapview ```` code block representing the current
     * map state to the system clipboard and displays a confirmation notice.
     */
    copyCodeBlock() {
        const block = getCodeBlock(this.state);
        void navigator.clipboard.writeText(block);
        new Notice(
            'Copied state as code block which you can embed in any note',
        );
    }

    /**
     * Returns the `LayerCache` of layers currently rendered on this map container.
     *
     * @returns Active `LayerCache` stored in `this.display.layers`.
     */
    getMarkers() {
        return this.display.layers;
    }

    /**
     * Determines whether tiles and UI should use dark mode based on explicit
     * settings or Obsidian's vault theme (checking `this.parentEl.doc.body` for
     * popout-window safety when `theme === 'system'`).
     *
     * @param settings Plugin settings providing `chosenMapMode`.
     * @returns `true` if dark mode is active; `false` otherwise.
     */
    isDarkMode(settings: PluginSettings): boolean {
        if (settings.chosenMapMode === 'dark') return true;
        if (settings.chosenMapMode === 'light') return false;

        // Auto mode - check if the theme is dark
        const theme = (this.app.vault as VaultWithConfig).getConfig?.('theme');
        if (theme === 'obsidian') return true;
        else if (theme === 'moonstone') return false;
        else if (theme === 'system')
            return !this.parentEl.doc.body.classList.contains('theme-light');

        return false;
    }

    /**
     * Mounts the map DOM tree (`viewDiv`, `controls`, `mapDiv`, hidden offline
     * helper canvas, popup container), registers the popout-safe `touchmove`
     * propagation guard, creates the Leaflet map, subscribes to real-time GPS
     * updates if enabled, and initializes Popper.js on desktop.
     *
     * @returns Promise resolving once Leaflet and controls have been initialized.
     */
    async onOpen() {
        const startTime = this.settings.debug ? performance.now() : 0;
        this._isOpen = true;
        this.state = cloneMapState(this.defaultState);
        logDebug('map:open', 'MapContainer.onOpen started', {
            containerId: this.mapContainerId,
            showMapControls: this.viewSettings.showMapControls,
            viewTabType: this.viewSettings.viewTabType,
            chosenMapSource: this.state.chosenMapSource,
        });
        this.display.viewDiv = this.parentEl.createDiv('map-view-main');
        if (this.viewSettings.showMapControls) {
            this.display.controls = new ViewControls(
                this.display.viewDiv,
                this.settings,
                this.viewSettings,
                this.app,
                this,
                this.plugin,
            );
            this.display.controls.createControls();
        }
        this.parentEl.addClass('mv-map-parent');
        this.display.mapDiv = this.display.viewDiv.createDiv({ cls: 'map' });
        // Make touch move nicer on mobile.
        // See here a discussion of why this was done the way it was:
        // https://github.com/Leaflet/Leaflet/discussions/8972
        this.touchMoveListener = (ev: TouchEvent) => {
            const mapDiv = this.display.mapDiv;
            const targetNode = ev.target as Node;
            const isEventOnMap =
                ev.target === mapDiv || mapDiv.contains(targetNode);
            if (isEventOnMap) ev.stopPropagation();
        };
        this.parentEl.doc.addEventListener('touchmove', this.touchMoveListener);

        this.display.offlineHelperCanvas =
            this.display.mapDiv.createEl('canvas');
        this.display.offlineHelperCanvas.addClass('mv-hidden');

        await this.createMap();
        if (!this._isOpen || !this.display.map) return;

        if (this.settings.supportRealTimeGeolocation)
            registerToLocationUpdates(this.app, this.settings, this);

        // Prepare marker popups
        this.display.popupDiv = this.display.viewDiv.createDiv();
        this.display.popupDiv.addClasses([
            'mv-marker-popup-container',
            'popover',
            'hover-popup',
        ]);
        this.createErrorTile();
        const dummyPopperElement = this.display.viewDiv.createDiv();
        // Popper doesn't work well under mobile
        if (!utils.isMobile(this.app)) {
            this.display.popperInstance = createPopper(
                dummyPopperElement,
                this.display.popupDiv,
                {
                    placement: 'top', // Initial preferred placement
                    modifiers: [
                        {
                            name: 'flip',
                            options: {
                                fallbackPlacements: ['bottom', 'right', 'left'], // Other placements to consider if 'top' is not suitable
                            },
                        },
                        {
                            name: 'offset',
                            options: {
                                offset: [0, 8],
                            },
                        },
                    ],
                },
            );
        }
        logDebug('map:open', 'MapContainer.onOpen complete', {
            containerId: this.mapContainerId,
            elapsedMs: this.settings.debug
                ? Number((performance.now() - startTime).toFixed(1))
                : undefined,
        });
    }

    private lastCartographyOverlayKey: string = '';

    /**
     * Responds to Obsidian theme (`css-change`) or Map View light/dark mode
     * toggles. Swaps styles in-place on an active {@link VectorBasemapLayer}
     * without destroying Leaflet, or falls back to {@link refreshMap} for raster
     * tile layers.
     */
    public onMapModeChange() {
        if (!this.isOpen) return;
        if (this.display?.tileLayer instanceof VectorBasemapLayer) {
            this.display.tileLayer.setStyleSource(
                this.getMapSource(),
                this.isDarkMode(this.settings),
            );
            return;
        }
        void this.refreshMap();
    }

    /**
     * Tears down all container-owned resources: `css-change` workspace listener,
     * `parentEl.doc` touchmove listener, stale-popup polling interval, active
     * Svelte marker popup, ordered polylines, flow decorators, SVG pattern registry,
     * cartographic legend control, `PinDropController`, active basemap tile/WebGL
     * layer, Leaflet map instance, and real-time GPS update registration.
     */
    onClose() {
        this._isOpen = false;
        if (this.cssChangeEventRef) {
            this.app.workspace.offref(this.cssChangeEventRef);
            this.cssChangeEventRef = null;
        }
        if (this.touchMoveListener) {
            this.parentEl.doc.removeEventListener(
                'touchmove',
                this.touchMoveListener,
            );
            this.touchMoveListener = null;
        }
        if (this.popupCheckInterval !== null) {
            window.clearInterval(this.popupCheckInterval);
            this.popupCheckInterval = null;
        }
        if (this.display.popupDiv) {
            this.closeMarkerPopup(true);
        }
        this.clearAllCartographyResources();
        this.clearOrderPolylines();
        this.pinDropController?.destroy();
        this.pinDropController = null;
        if (this.display.tileLayer) {
            this.display.tileLayer.remove();
            this.display.tileLayer = null;
        }
        if (this.display.map) {
            this.display.map.off();
            this.display.map.remove();
            this.display.map = null;
        }
        this.display.zoomControls = null;
        this.display.addFileControl = null;
        unregisterLocationUpdates(this);
    }

    /**
     * Tears down cartographic overlay groups, flow arrow zoom listeners, SVG pattern
     * definitions, temporary FOV draw previews, and the legend control.
     */
    private clearAllCartographyResources() {
        for (const handles of this.display.flowDecorators.values()) {
            for (const handle of handles) {
                handle.destroy();
            }
        }
        this.display.flowDecorators.clear();
        this.display.clusteredGeoJsonMarkers.clear();
        this.display.patternRegistry?.destroy();
        this.display.patternRegistry = null;
        if (this.display.legendControl) {
            this.display.legendControl.remove();
            this.display.legendControl = null;
        }
        if (this.display.fovDrawPreview) {
            this.display.fovDrawPreview.remove();
            this.display.fovDrawPreview = null;
        }
        this.display.fovDrawOrigin = null;
        this.display.fovOverlayGroup?.clearLayers();
        this.display.geojsonOverlayGroup?.clearLayers();
    }

    /**
     * Applies `state` directly to tiles, markers, lock state, Geoman edit tools,
     * and UI controls WITHOUT pushing an entry onto Obsidian's navigation history.
     *
     * Respects `freezeMap`, `this.freezeMap`, and `this.ongoingChanges > 0`
     * concurrency guards so programmatic updates do not fight active user pan/zoom
     * gestures. For history-tracked updates on full views, use `highLevelSetViewState`.
     *
     * @param state Target `MapState` merged onto `this.state`.
     * @param _updateControls Reserved flag (controls are always synced when present).
     * @param considerAutoFit When `true`, also honors global/view `autoZoom` in addition to `state.autoFit`.
     * @param freezeMap When `true`, skips marker/viewport updates (used while echoing user gestures).
     * @returns Promise resolving once markers, optional auto-fit, and controls have synced.
     */
    public async internalSetViewState(
        state: MapState,
        _updateControls: boolean = false,
        considerAutoFit: boolean = false,
        freezeMap: boolean = false,
    ) {
        if (!this._isOpen || !this.display.map) return;
        if (state) {
            const newState = mergeStates(this.state, state);
            this.updateTileLayerByState(newState);
            // This is delicate stuff and I've been working tediously to get to the best version of it.
            // We are doing our best to prevent updating the map while it is being interacted with, but
            // we cannot prevent this completely because there are async scenarios that can still unfreeze
            // the map during ongoing changes (especially in fast zooms and pans).
            // There are therefore multiple layers of safeguards here, i.e. both the freezeMap boolean,
            // the ongoingChanges counter, and inside updateMarkersToState there are additional safeguards
            if (!freezeMap && !this.freezeMap && this.ongoingChanges <= 0) {
                const willAutoFit =
                    state.autoFit || // State auto-fit
                    (considerAutoFit && // Global auto-fit
                        (this.settings.autoZoom || this.viewSettings.autoZoom));
                await this.updateMarkersToState(newState, false, willAutoFit);
                if (!this._isOpen || !this.display.map) return;
                if (willAutoFit) {
                    await this.autoFitMapToMarkers();
                    if (!this._isOpen || !this.display.map) return;
                }
                this.applyLock();
            }
            if (!this._isOpen || !this.display.map) return;
            if (this.display.controls) {
                this.display.controls.updateControlsToState();
                if (newState.editMode) {
                    this.display.map.pm.addControls({
                        position: 'topright',
                        drawCircleMarker: true,
                        drawCircle: true,
                        drawText: false,
                        removalMode: false,
                    });
                    if (!this.display.addFileControl) {
                        this.display.addFileControl = new AddFileControl(
                            { position: 'topright' },
                            this,
                            this.app,
                            this.plugin,
                            this.settings,
                        );
                        this.display.map.addControl(
                            this.display.addFileControl,
                        );
                    }
                } else {
                    this.display.map.pm.removeControls();
                    this.cancelFovDraw();
                    if (this.display.controls?.editModeTools) {
                        this.display.controls.editModeTools.fovDrawMode = false;
                        this.display.controls.editModeTools.onFovDrawModeChange?.(
                            false,
                        );
                    }
                    if (this.display.addFileControl) {
                        this.display.addFileControl.remove();
                        this.display.addFileControl = null;
                    }
                }
            }
            if (this.display.lockControl)
                this.display.lockControl.updateFromState(state.lock);
            if (this.display.editControl)
                this.display.editControl.updateFromState(newState.editMode);
        }
    }

    /**
     * Merges `partialState` into the current state and triggers an update.
     *
     * Overridden by `BaseMapView` to route through `WorkspaceLeaf.setViewState`
     * so Obsidian tracks navigation history. Intentionally synchronous so callers
     * like `updateStateAfterMapChange` can bracket it with `this.freezeMap = true`.
     *
     * @param partialState Partial state fields to apply.
     * @param forceUpdate When `true`, runs an update even if `partialState` has no keys.
     * @returns Merged `MapState`, `undefined` when skipped as empty, or `null` if no current state exists.
     */
    public highLevelSetViewState(
        partialState: Partial<MapState>,
        forceUpdate: boolean = false,
    ): MapState {
        if (Object.keys(partialState).length === 0 && !forceUpdate) return;
        const state = this.getState();
        if (state) {
            const newState = mergeStates(state, partialState);
            void this.internalSetViewState(newState);
            return newState;
        }
        return null;
    }

    /**
     * Awaitable counterpart to `highLevelSetViewState` that awaits
     * `internalSetViewState` completion before resolving.
     *
     * @param partialState Partial state fields to merge.
     * @param forceUpdate When `true`, runs an update even if `partialState` is empty.
     * @returns Promise resolving to the merged `MapState`, `undefined` when skipped, or `null` if no state exists.
     */
    public async highLevelSetViewStateAsync(
        partialState: Partial<MapState>,
        forceUpdate: boolean = false,
    ): Promise<MapState> {
        if (Object.keys(partialState).length === 0 && !forceUpdate) return;
        const state = this.getState();
        if (state) {
            const newState = mergeStates(state, partialState);
            await this.internalSetViewState(newState, false);
            return newState;
        }
        return null;
    }

    /**
     * Records a viewport change that already occurred in Leaflet (e.g. user pan
     * or zoom) into `this.state` and Obsidian history without causing Leaflet to
     * re-apply the viewport.
     *
     * Brackets `highLevelSetViewState` with `this.freezeMap = true` synchronously
     * and notifies `onStateChangedByUserCallback` (used by `BasesMapView`).
     *
     * @param partialState Updated viewport fields (typically `mapZoom` and `mapCenter`).
     */
    public updateStateAfterMapChange(partialState: Partial<MapState>) {
        const mergedState = mergeStates(this.state, partialState);
        if (!areStatesEqual(this.state, mergedState, this.display?.map)) {
            this.state = mergedState;
            this.freezeMap = true;
            this.highLevelSetViewState(partialState);
            if (this.onStateChangedByUserCallback)
                this.onStateChangedByUserCallback(this.state);
        }
        if (this.ongoingChanges <= 0) {
            this.freezeMap = false;
            this.ongoingChanges = 0;
        }
    }

    /**
     * Resolves the active `TileSource` for `this.state.chosenMapSource`, falling
     * back to the first configured source or `DEFAULT_SETTINGS.mapSources[0]`.
     *
     * @returns Resolved `TileSource` descriptor.
     */
    public getMapSource(): TileSource {
        return (
            this.settings.mapSources[this.state.chosenMapSource] ??
            this.settings.mapSources[0] ??
            DEFAULT_SETTINGS.mapSources[0]
        );
    }

    /**
     * Computes tile server subdomains for the given URL template.
     *
     * @param mapSourceUrl Tile URL template.
     * @returns Array of subdomain identifiers for Leaflet.
     */
    private getTileSubdomains(mapSourceUrl: string): string[] {
        return getTileSubdomains(mapSourceUrl);
    }

    /**
     * Returns required HTML attribution markup for known FOSS vector, offline
     * Protomaps, and raster tile hosts, or an empty string otherwise.
     *
     * @param source Active {@link TileSource} descriptor.
     * @param mapSourceUrl Effective tile or style URL currently active.
     * @returns Attribution HTML string, or `''` for unknown/unparseable URLs.
     */
    private getTileAttribution(
        source: TileSource,
        mapSourceUrl: string,
    ): string {
        return resolveTileSourceAttribution(source, mapSourceUrl);
    }

    /**
     * Ensures the active basemap layer (either a raster `TileLayerOffline` or a
     * WebGL {@link VectorBasemapLayer}) matches `newState.chosenMapSource` and
     * the current light/dark mode, recreating the layer if the source changed or
     * none is mounted yet.
     *
     * Vector, PMTiles, hybrid-label, dark-category, and satellite sources never
     * receive the legacy `.dark-mode` CSS `invert()` filter.
     *
     * @param newState Target state providing `chosenMapSource`.
     */
    updateTileLayerByState(newState: MapState) {
        if (!this._isOpen || !this.display.map) return;
        if (
            this.display.tileLayer &&
            this.state.chosenMapSource != newState.chosenMapSource
        ) {
            this.display.tileLayer.remove();
            this.display.tileLayer = null;
        }
        this.state.chosenMapSource = newState.chosenMapSource;
        if (!this.display.tileLayer) {
            const isDark = this.isDarkMode(this.settings);
            const chosenMapSource = this.getMapSource();
            const maxNativeZoom =
                chosenMapSource.maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM;
            const effectiveMaxZoom = this.settings.letZoomBeyondMax
                ? consts.MAX_ZOOM
                : maxNativeZoom;

            if (isVectorTileSource(chosenMapSource)) {
                logDebug('map:tileLayer', 'Mounting VectorBasemapLayer', {
                    containerId: this.mapContainerId,
                    sourceName: chosenMapSource.name,
                    sourceType: chosenMapSource.type ?? 'vector',
                    isDark,
                    effectiveMaxZoom,
                });
                this.display.tileLayer = new VectorBasemapLayer({
                    source: chosenMapSource,
                    isDark,
                    app: this.app,
                    isEmbedded: this.viewSettings.viewTabType === 'mini',
                    maxZoom: effectiveMaxZoom,
                });
                this.display.map.addLayer(this.display.tileLayer);
                return;
            }

            let revertMap = false;
            let mapSourceUrl = chosenMapSource.urlLight;
            if (isDark) {
                if (chosenMapSource.urlDark)
                    mapSourceUrl = chosenMapSource.urlDark;
                else if (!shouldSuppressDarkModeCssInvert(chosenMapSource))
                    revertMap = true;
            }
            const attribution = this.getTileAttribution(
                chosenMapSource,
                mapSourceUrl,
            );
            const subdomains = this.getTileSubdomains(mapSourceUrl);
            const neededClassName = revertMap ? 'dark-mode' : '';
            logDebug('map:tileLayer', 'Mounting raster tile layer', {
                containerId: this.mapContainerId,
                sourceName: chosenMapSource.name,
                url: mapSourceUrl,
                isDark,
                revertMap,
                maxNativeZoom,
                effectiveMaxZoom,
            });
            this.display.tileLayer = this.createTileLayer(mapSourceUrl, {
                maxZoom: effectiveMaxZoom,
                maxNativeZoom: maxNativeZoom,
                subdomains: subdomains,
                attribution: attribution,
                className: neededClassName,
                errorTileUrl: this.createErrorTile(),
            });
            this.display.map.addLayer(this.display.tileLayer);
        }
    }

    /**
     * Generates a retina-scaled fallback PNG data URL rendered by Leaflet when a
     * map tile fails to load.
     *
     * @returns Data URL (`image/png`) displaying a "Tile unavailable" placeholder tile.
     */
    createErrorTile() {
        const dpr = window.devicePixelRatio || 1;
        const tileSize = 256;
        const canvas = this.display.viewDiv.createEl('canvas');
        canvas.addClass('mv-hidden');

        // Set actual size in memory (scaled for retina)
        canvas.width = tileSize * dpr;
        canvas.height = tileSize * dpr;

        // Set display size
        canvas.style.width = tileSize + 'px';
        canvas.style.height = tileSize + 'px';

        const ctx = canvas.getContext('2d');

        // Scale all drawing operations by dpr
        ctx.scale(dpr, dpr);

        // Fill with light gray background
        ctx.fillStyle = '#f0f0f0';
        ctx.fillRect(0, 0, tileSize, tileSize);

        // Add error text
        ctx.fillStyle = '#666666';
        ctx.font = `${Math.round(14 * (dpr / 2))}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
        ctx.textAlign = 'center';
        ctx.fillText('Tile unavailable', tileSize / 2, tileSize / 2);

        return canvas.toDataURL();
    }

    /**
     * Destroys and recreates the Leaflet map, tile layer, controls, and rendered
     * layers while preserving `this.state` (called on theme/CSS or settings changes).
     *
     * @returns Promise resolving after the recreated map finishes rendering markers.
     */
    async refreshMap() {
        if (!this._isOpen) return;
        this.clearAllCartographyResources();
        this.clearOrderPolylines();
        this.display?.tileLayer?.remove();
        this.display.tileLayer = null;
        this.display?.map?.off();
        this.display?.map?.remove();
        this.display.map = null;
        this.display.zoomControls = null;
        this.display.addFileControl = null;
        this.display?.layers?.clear();
        this.display?.controls?.reload();
        await this.createMap();
        if (!this._isOpen || !this.display.map) return;
        await this.updateMarkersToState(this.state, true);
        if (!this._isOpen || !this.display.map) return;
        this.display?.controls?.updateControlsToState();
    }

    /**
     * Instantiates the Leaflet map, tile layer, marker cluster group, map controls
     * (lock, zoom, search, routing, real-time GPS, pin-drop, edit), `PinDropController`,
     * Leaflet-Geoman event hooks, cluster preview popups, right-click context menu,
     * and the stale-popup safety interval.
     *
     * @returns Promise resolving once the map and controls are attached.
     */
    async createMap() {
        if (!this._isOpen) return;
        logDebug('map:open', 'Creating Leaflet map instance', {
            containerId: this.mapContainerId,
            zoom: this.defaultState.mapZoom,
            hasCenter: Boolean(this.defaultState.mapCenter),
            chosenMapSource: this.state.chosenMapSource,
        });
        // Obsidian Leaflet compatability: disable tree-shaking for the full-screen module
        this.display.map = new leaflet.Map(this.display.mapDiv, {
            center: this.defaultState.mapCenter,
            zoom: this.defaultState.mapZoom,
            zoomControl: false,
            worldCopyJump: true,
            maxBoundsViscosity: 1.0,
        });
        this.createLoadAnimationDiv();

        if (this.viewSettings.showLockButton) {
            this.display.lockControl = new LockControl(
                { position: 'topright' },
                this,
                this.app,
                this.settings,
            );
            this.display.map.addControl(this.display.lockControl);
        }

        this.addZoomButtons();
        this.updateTileLayerByState(this.state);

        // Create z-ordered cartography panes so polygons never cover lines or points
        for (const [paneName, zIndex] of Object.entries(
            CARTOGRAPHY_PANE_ZINDEX,
        )) {
            const pane = this.display.map.createPane(paneName);
            pane.style.setProperty('z-index', String(zIndex));
        }

        this.display.patternRegistry = new SvgPatternRegistry(
            this.mapContainerId,
        );
        this.display.patternRegistry.attachToMap(this.display.map);
        this.display.geojsonOverlayGroup = leaflet
            .layerGroup()
            .addTo(this.display.map);
        this.display.fovOverlayGroup = leaflet
            .layerGroup()
            .addTo(this.display.map);

        this.display.clusterGroup = new leaflet.MarkerClusterGroup({
            maxClusterRadius:
                this.settings.maxClusterRadiusPixels ??
                DEFAULT_SETTINGS.maxClusterRadiusPixels,
            animate: false,
            chunkedLoading: true,
            pmIgnore: true,
            iconCreateFunction: createSemanticClusterIcon,
            polygonOptions: {
                pmIgnore: true,
            },
        });
        this.display.map.addLayer(this.display.clusterGroup);

        this.display.map.on('zoomend', (_event: leaflet.LeafletEvent) => {
            this.ongoingChanges -= 1;
            this.updateStateAfterMapChange({
                mapZoom: this.display.map.getZoom(),
                mapCenter: this.display.map.getCenter(),
            });
            this.setHighlight(this.display.highlight);
            this.updateRealTimeLocationMarkers();
            this.doPostUpdateActions();
        });
        this.display.map.on('moveend', (_event: leaflet.LeafletEvent) => {
            this.ongoingChanges -= 1;
            this.updateStateAfterMapChange({
                mapZoom: this.display.map.getZoom(),
                mapCenter: this.display.map.getCenter(),
            });
            this.setHighlight(this.display.highlight);
            this.updateRealTimeLocationMarkers();
            this.doPostUpdateActions();
        });
        this.display.map.on('movestart', (_event: leaflet.LeafletEvent) => {
            this.ongoingChanges += 1;
        });
        this.display.map.on('zoomstart', (_event: leaflet.LeafletEvent) => {
            this.ongoingChanges += 1;
        });
        this.display.map.on(
            'doubleClickZoom',
            (_event: leaflet.LeafletEvent) => {
                this.ongoingChanges += 1;
            },
        );

        const [defaultIcon, defaultPathOptions] =
            this.plugin.displayRulesCache.getDefaults();
        this.display.map.pm.setGlobalOptions({
            snapDistance: 10,
            markerStyle: {
                icon: getIconFromOptions(
                    defaultIcon,
                    [],
                    this.plugin.iconFactory,
                ),
            },
            pathOptions: defaultPathOptions,
            limitMarkersToCount: 20,
            continueDrawing: false,
        });
        this.display.map.on('pm:drawstart', () => {
            if (!this.display.controls.editModeTools.noteToEdit) {
                new Notice('You must first select a note.');
                this.display.map.pm.disableDraw();
                this.display.controls.openEditSection();
            }
        });
        this.display.map.on('pm:dragenable', () => {
            this.inDragMode = true;
        });
        this.display.map.on('pm:dragdisable', () => {
            this.inDragMode = false;
        });
        this.display.map.on(
            'pm:create',
            (e: {
                shape: leaflet.PM.SUPPORTED_SHAPES;
                layer: leaflet.Layer;
            }) => {
                const tools = this.display.controls.editModeTools;
                const file = tools.noteToEdit;
                const heading = tools.noteHeading;
                const tags = tools.tags;
                const isStandaloneGeoJson = file?.extension === 'geojson';

                const applyDrawnStyleProps = (
                    feature: {
                        type: 'Feature';
                        geometry: Geometry;
                        properties?: unknown;
                    },
                    isPolygon: boolean,
                    isPoint: boolean,
                ): Feature<Geometry> => {
                    const existingProps =
                        feature.properties &&
                        typeof feature.properties === 'object'
                            ? (feature.properties as Record<string, unknown>)
                            : {};
                    const props: Record<string, unknown> = {
                        ...existingProps,
                    };
                    if (isPoint) {
                        props['marker-color'] = tools.strokeColor;
                        props['marker-shape'] = tools.markerShape;
                    } else {
                        props.stroke = tools.strokeColor;
                        if (tools.strokeDash && tools.strokeDash !== 'solid') {
                            props['stroke-dasharray'] = tools.strokeDash;
                        }
                        if (isPolygon) {
                            props.fill = tools.strokeColor;
                            props['fill-opacity'] = 0.14;
                            if (
                                tools.fillPattern &&
                                tools.fillPattern !== 'none'
                            ) {
                                props['fill-pattern'] = tools.fillPattern;
                            }
                        }
                    }
                    return {
                        type: 'Feature',
                        geometry: feature.geometry,
                        properties: props,
                    };
                };

                const persistFeature = (feature: Feature<Geometry>) => {
                    const savePromise = isStandaloneGeoJson
                        ? appendFeatureToGeoJsonFile(feature, file, this.app)
                        : createGeoJsonInFile(
                              feature,
                              file,
                              heading,
                              tags,
                              this.app,
                              this.settings,
                          );
                    void savePromise.catch((err: unknown) => {
                        const msg =
                            err instanceof Error
                                ? err.message
                                : typeof err === 'string'
                                  ? err
                                  : 'Unknown error';
                        console.error('Failed to save drawn annotation:', err);
                        new Notice(`Could not save annotation: ${msg}`);
                    });
                };

                if (
                    e.shape === 'Line' ||
                    e.shape === 'Rectangle' ||
                    e.shape === 'Polygon'
                ) {
                    const isPoly =
                        e.shape === 'Rectangle' || e.shape === 'Polygon';
                    const feature = applyDrawnStyleProps(
                        (e.layer as leaflet.Polyline).toGeoJSON(),
                        isPoly,
                        false,
                    );
                    persistFeature(feature);
                } else if (
                    e.shape === 'Circle' &&
                    e.layer instanceof leaflet.Circle
                ) {
                    const center = e.layer.getLatLng();
                    const radiusKm = e.layer.getRadius() / 1000;
                    const ring = buildRangeRingPoints(
                        center.lat,
                        center.lng,
                        radiusKm,
                        72,
                    );
                    const polygonFeature: Feature<Polygon> = {
                        type: 'Feature',
                        geometry: {
                            type: 'Polygon',
                            coordinates: [
                                ring.map((pt) => [
                                    Number(pt.lng.toFixed(6)),
                                    Number(pt.lat.toFixed(6)),
                                ]),
                            ],
                        },
                        properties: {
                            radius_km: Number(radiusKm.toFixed(3)),
                        },
                    };
                    persistFeature(
                        applyDrawnStyleProps(polygonFeature, true, false),
                    );
                } else if (
                    e.shape === 'CircleMarker' &&
                    e.layer instanceof leaflet.CircleMarker
                ) {
                    const ptFeature = applyDrawnStyleProps(
                        e.layer.toGeoJSON(),
                        false,
                        true,
                    );
                    persistFeature(ptFeature);
                } else if (
                    e.shape === 'Marker' &&
                    e.layer instanceof leaflet.Marker
                ) {
                    if (isStandaloneGeoJson) {
                        const ptFeature = applyDrawnStyleProps(
                            e.layer.toGeoJSON(),
                            false,
                            true,
                        );
                        persistFeature(ptFeature);
                    } else {
                        void createMarkerInFile(
                            e.layer.getLatLng(),
                            file,
                            heading,
                            tags,
                            this.app,
                            this.settings,
                            this.plugin,
                        );
                    }
                } else {
                    console.warn('Unsupported shape:', e);
                }
                // This temporary layer doesn't truly represent a Map View marker -- remove it as it will soon be replaced by the
                // newly-picked-up geolocation
                e.layer.remove();
            },
        );

        this.display.map.on('viewreset', () => {
            this.setHighlight(this.display.highlight);
            this.updateRealTimeLocationMarkers();
            this.doPostUpdateActions();
        });

        if (this.viewSettings.showSearch) {
            this.display.searchControls = new SearchControl(
                { position: 'topright' },
                this,
                this.app,
                this.plugin,
                this.settings,
            );
            this.display.map.addControl(this.display.searchControls);
        }

        if (this.viewSettings.showRouting) {
            this.display.routingControls = new RoutingControl(
                { position: 'topright' },
                this,
                this.app,
                this.plugin,
                this.settings,
            );
            this.display.map.addControl(this.display.routingControls);
        }

        if (
            this.viewSettings.showRealTimeButton &&
            this.settings.supportRealTimeGeolocation
        ) {
            this.display.realTimeControls = new RealTimeControl(
                { position: 'topright' },
                this,
                this.app,
                this.settings,
            );
            this.display.map.addControl(this.display.realTimeControls);
        }

        if (this.viewSettings.showPinDropControls) {
            if (this.settings.supportRealTimeGeolocation) {
                this.display.gpsPinControl = new GpsPinDropControl(
                    { position: 'topright' },
                    this,
                );
                this.display.map.addControl(this.display.gpsPinControl);
            }
            this.display.thumbPinControl = new ThumbPinDropControl(
                { position: 'topright' },
                this,
            );
            this.display.map.addControl(this.display.thumbPinControl);
        }

        if (this.pinDropController) {
            this.pinDropController.destroy();
        }
        this.pinDropController = new PinDropController(
            this.app,
            this.plugin,
            this.settings,
            this,
        );
        this.pinDropController.attachToMap();

        if (this.viewSettings.showEdit && !this.state.editMode) {
            this.display.editControl = new EditControl(
                { position: 'topright' },
                this,
                this.app,
                this.settings,
            );
            this.display.map.addControl(this.display.editControl);
        }

        if (this.settings.showClusterPreview) {
            this.display.clusterGroup.on(
                'clustermouseover',
                (event: MarkerClusterEvent) => {
                    if (!utils.isMobile(this.app))
                        this.openClusterPreviewPopup(event);
                },
            );
            this.display.clusterGroup.on(
                'clustercontextmenu',
                (event: MarkerClusterEvent) => {
                    if (utils.isMobile(this.app))
                        this.openClusterPreviewPopup(event);
                },
            );
            this.display.clusterGroup.on(
                'clustermouseout',
                (event: MarkerClusterEvent) => {
                    event.propagatedFrom.closePopup();
                },
            );
            this.display.clusterGroup.on('clusterclick', () => {
                this.setHighlight(this.display.highlight);
                this.updateRealTimeLocationMarkers();
            });
        }

        this.display.map.on('click', (event: leaflet.LeafletMouseEvent) => {
            const tools = this.display.controls?.editModeTools;
            if (this.state.editMode && tools?.fovDrawMode) {
                this.handleFovDrawClick(event.latlng);
                return;
            }
            this.setHighlight(null);
            this.closeMarkerPopup(false);
        });

        // Build the map right-click context menu
        this.display.map.on(
            'contextmenu',
            (event: leaflet.LeafletMouseEvent) => {
                if (this.pinDropController?.shouldSuppressContextMenu()) {
                    return;
                }
                const mapPopup = new Menu();
                menus.addMapContextMenuItems(
                    mapPopup,
                    event.latlng,
                    this,
                    this.settings,
                    this.app,
                    this.plugin,
                    event.originalEvent,
                );
                mapPopup.showAtPosition(event.originalEvent);
            },
        );

        // This is an ugly work-around for an issue of marker popups sometimes not closing when they should,
        // seemingly due to a race condition of closing and opening the popup from multiple layers upon
        // rapid mouse movements.
        // I couldn't find a better solution to this edge case rather than check once in a while if a popup
        // happens to be open when it shouldn't.
        if (this.popupCheckInterval !== null) {
            window.clearInterval(this.popupCheckInterval);
        }
        this.popupCheckInterval = window.setInterval(() => {
            void this.checkStaleMarkerPopup();
        }, 500);
    }

    /**
     * Periodically verifies on desktop that an open hover popup still has the
     * cursor over its owning marker, closing stale popups left behind by rapid
     * mouseover/mouseout races.
     *
     * @returns Promise resolving after the check completes.
     */
    private async checkStaleMarkerPopup() {
        if (!this._isOpen || !this.display.map) return;
        if (this.display.popupDiv?.hasClass('visible')) {
            if (utils.isMobile(this.app)) return;
            // If the popup is displayed, we're not on mobile (so it should be only displayed on hover) but
            // there's no popup element, close the popup
            if (!this.display.popupElement) this.closeMarkerPopup(false);
            if (this.display.popupElement instanceof leaflet.Marker) {
                // This is doable only for markers and not paths
                const mousePosition = await utils.getMousePosition();
                if (!this._isOpen || !this.display.map) return;
                const element = this.display.popupElement?.getElement();
                const rect = element?.getBoundingClientRect();
                if (
                    rect &&
                    !(
                        mousePosition.x >= rect.left &&
                        mousePosition.x <= rect.right &&
                        mousePosition.y >= rect.top &&
                        mousePosition.y <= rect.bottom
                    )
                ) {
                    // The mouse position is not inside the marker the popup belongs to, seems like we missed
                    // an event to close the popup
                    this.closeMarkerPopup(false);
                }
            }
        }
    }

    /**
     * Waits for global `layerCache` initialization, filters layers for `state`,
     * diffs them onto the Leaflet cluster group, and pans/zooms the viewport
     * unless suppressed by `freezeMap`, `this.freezeMap`, or `ongoingChanges > 0`.
     *
     * Forces full layer recreation when `markerLabels` placement changes.
     *
     * @param state Target `MapState` to render.
     * @param _force Reserved flag from earlier versions (currently unused).
     * @param freezeMap When `true`, skips calling `leaflet.Map.setView` (e.g. when `autoFitMapToMarkers` will immediately follow).
     * @returns Promise resolving once markers and viewport have been synchronized.
     */
    async updateMarkersToState(
        state: MapState,
        _force: boolean = false,
        freezeMap: boolean = false,
    ) {
        const startTime = this.settings.debug ? performance.now() : 0;
        if (!this._isOpen || !this.display?.map) {
            logDebug('map:markers', 'Skipping closed map container', {
                containerId: this.mapContainerId,
            });
            return;
        }
        await this.plugin.waitForInitialization();
        if (!this._isOpen || !this.display?.map) return;
        if (this.display.loadAnimationDiv)
            this.display.loadAnimationDiv.addClass('mv-hidden');
        const allLayers = this.filterAndPrepareMarkers(
            this.plugin.layerCache.layers,
            state,
        );
        const forceRecreate = state.markerLabels != this.state.markerLabels;
        this.state = cloneMapState(state);

        // forceRecreate means we want to reset the layers before calling the real updateMapLayers
        if (forceRecreate) this.updateMapLayers([]);
        this.updateMapLayers(allLayers);
        // There are multiple layers of safeguards here, in an attempt to minimize the cases where a series
        // of interactions and async updates compete over the map.
        // See the comment in internalSetViewState to get more context
        if (
            !freezeMap &&
            !this.freezeMap &&
            this.ongoingChanges <= 0 &&
            (this.display.map.getCenter().distanceTo(this.state.mapCenter) >
                1 ||
                this.display.map.getZoom() != this.state.mapZoom)
        ) {
            // We want to call setView only if there was an actual change, because even the tiniest (epsilon) change can
            // cause Leaflet to think it's worth triggering map center change callbacks.
            // Also, in the case that we know the view is about to be changed immediately (e.g. due to a fitBounds call
            // that would follow this method), we want to skip the change too
            this.display.map.setView(this.state.mapCenter, this.state.mapZoom, {
                animate: !this.viewSettings.skipAnimations,
                duration: 0.1,
            });
        }
        if (this.settings.debug) {
            logDebug('map:markers', 'updateMarkersToState complete', {
                containerId: this.mapContainerId,
                elapsedMs: Number((performance.now() - startTime).toFixed(1)),
                matchedLayers: allLayers.length,
            });
        }
    }

    /**
     * Filters `layers` against `state.query` and `this.basesQueryResult`, updates
     * `state.queryError` on parse failure, and computes note-link edges between
     * surviving markers when `state.showLinks` is enabled.
     *
     * @param layers Candidate layers to evaluate.
     * @param state Map state whose `query`, `queryError`, and `showLinks` control filtering and edge creation.
     * @returns Array of matching `BaseGeoLayer` objects ready for `updateMapLayers`.
     */
    filterAndPrepareMarkers(
        layers: Iterable<BaseGeoLayer>,
        state: MapState,
    ): BaseGeoLayer[] {
        let filteredLayers: BaseGeoLayer[];
        try {
            filteredLayers = this.filterMarkers(
                layers,
                state.query,
                this.basesQueryResult,
            );
            state.queryError = false;
        } catch {
            filteredLayers = [];
            state.queryError = true;
        }
        addEdgesToMarkers(
            filteredLayers,
            this.app,
            state.showLinks,
            this.display.polylines,
        );
        return filteredLayers;
    }

    /**
     * Filters `allMarkers` by both the optional Obsidian Bases result file set
     * and the compiled `Query` expression.
     *
     * @param allMarkers Iterable of candidate layers.
     * @param queryString Map View query string compiled via `new Query(...)`.
     * @param basesQueryResult Optional Bases query result restricting matching layers by file path.
     * @returns Array of layers passing both Bases and query filters.
     * @throws If `queryString` fails to parse in `Query`.
     */
    filterMarkers(
        allMarkers: Iterable<BaseGeoLayer>,
        queryString: string,
        basesQueryResult: BasesQueryResult | undefined,
    ) {
        const results: BaseGeoLayer[] = [];
        const filesSet = basesQueryResult
            ? new Set(basesQueryResult.data.map((item) => item.file.path))
            : null;
        const query = new Query(this.app, queryString);
        for (const marker of allMarkers)
            if (
                (!filesSet || filesSet.has(marker.file.path)) &&
                query.testLayer(marker)
            )
                results.push(marker);
        return results;
    }

    /**
     * Incrementally reconciles the Leaflet `clusterGroup`, `geojsonOverlayGroup`,
     * and `this.display.layers` against `newLayers`: keeps unchanged layers in place,
     * instantiates Leaflet markers/GeoJSON for new layers, removes disappeared layers
     * and their link edges/decorators, rebuilds link and ordered-route polylines,
     * and refreshes FOV overlays, Cartographic Legend, and Layer Manager summaries.
     *
     * @param newLayers Complete iterable of logical layers that should be displayed.
     */
    updateMapLayers(newLayers: Iterable<BaseGeoLayer>) {
        if (!this.isOpen || !this.display?.map) return;
        const cartoKey = JSON.stringify({
            hidden: this.state?.hiddenLayers ?? [],
            opacities: this.state?.layerOpacities ?? {},
            hidePts: Boolean(this.state?.hideGeoJsonPoints),
            query: this.state?.query ?? '',
        });
        const cartoStyleChanged = cartoKey !== this.lastCartographyOverlayKey;
        this.lastCartographyOverlayKey = cartoKey;

        if (cartoStyleChanged) {
            this.display.patternRegistry?.clear();
        }

        for (const layer of this.display.layers.layers) layer.touched = false;
        const layersToAdd: BaseGeoLayer[] = [];
        let totalLayers = 0;
        for (const layer of newLayers) {
            const existingLayer = this.display.layers.get(layer.id);
            const reuseExisting =
                existingLayer?.isSame(layer) &&
                !(cartoStyleChanged && layer instanceof GeoJsonLayer);
            if (reuseExisting) {
                // This layer exists and its cartographic visibility/opacity is unchanged
                existingLayer.touched = true;
            } else {
                // If recreating an existing GeoJsonLayer due to opacity/visibility change,
                // dispose its old overlay instance first
                if (existingLayer && existingLayer instanceof GeoJsonLayer) {
                    this.removeGeoJsonFromMap(existingLayer);
                    this.display.layers.delete(existingLayer.id);
                }
                // New layer - create it
                if (layer instanceof FileMarker)
                    layer.geoLayers.set(
                        this.mapContainerId,
                        this.newLeafletMarker(layer),
                    );
                else if (layer instanceof GeoJsonLayer)
                    layer.geoLayers.set(
                        this.mapContainerId,
                        this.newLeafletGeoJson(layer),
                    );
                layersToAdd.push(layer);
            }
            totalLayers++;
        }
        const markersToRemove: leaflet.Layer[] = [];
        for (const layer of this.display.layers.layers) {
            if (!layer.touched) {
                this.display.layers.delete(layer.id);
                if (layer instanceof FileMarker) {
                    layer.removeEdges(this.display.polylines);
                    const geo = this.getGeoLayer(layer);
                    if (geo) markersToRemove.push(geo);
                } else if (layer instanceof GeoJsonLayer) {
                    this.removeGeoJsonFromMap(layer);
                } else {
                    const geo = this.getGeoLayer(layer);
                    if (geo) markersToRemove.push(geo);
                }
            }
        }
        if (markersToRemove.length > 0) {
            this.display.clusterGroup.removeLayers(markersToRemove);
        }
        const markersToAdd: leaflet.Layer[] = [];
        for (const layer of layersToAdd) {
            this.display.layers.add(layer);
            if (layer instanceof GeoJsonLayer) {
                const geo = this.getGeoLayer(layer);
                if (geo && this.display.geojsonOverlayGroup) {
                    this.display.geojsonOverlayGroup.addLayer(geo);
                }
                const clusteredPts = this.display.clusteredGeoJsonMarkers.get(
                    layer.id,
                );
                if (clusteredPts && clusteredPts.length > 0) {
                    markersToAdd.push(...clusteredPts);
                }
            } else {
                const geo = this.getGeoLayer(layer);
                if (geo) markersToAdd.push(geo);
            }
        }
        if (markersToAdd.length > 0) {
            this.display.clusterGroup.addLayers(markersToAdd);
        }
        this.buildPolylines();
        this.syncFovOverlays();
        this.syncLegendControl();
        this.display.controls?.refreshLayerSummaries();
        // Just a cheap sanity check
        if (totalLayers != this.display.layers.size)
            console.error(
                'Something went wrong building the map, it has',
                this.display.layers.size,
                'items instead of',
                totalLayers,
            );
    }

    /**
     * Removes a rendered `GeoJsonLayer` from `geojsonOverlayGroup`, removes any
     * `marker-cluster: 'always'` points it contributed to `clusterGroup`, and
     * destroys any zoom-attached flow arrow decorators.
     *
     * @param layer Logical `GeoJsonLayer` being removed or refreshed.
     */
    private removeGeoJsonFromMap(layer: GeoJsonLayer) {
        const geo = this.getGeoLayer(layer);
        if (geo && this.display.geojsonOverlayGroup) {
            this.display.geojsonOverlayGroup.removeLayer(geo);
        }
        const clusteredPts = this.display.clusteredGeoJsonMarkers.get(layer.id);
        if (clusteredPts && clusteredPts.length > 0) {
            this.display.clusterGroup?.removeLayers(clusteredPts);
        }
        this.display.clusteredGeoJsonMarkers.delete(layer.id);
        const decorators = this.display.flowDecorators.get(layer.id);
        if (decorators) {
            for (const handle of decorators) {
                handle.destroy();
            }
            this.display.flowDecorators.delete(layer.id);
        }
    }

    /**
     * Collect all currently loaded `GeoJsonLayer` instances in this container.
     *
     * @returns Array of active `GeoJsonLayer` objects.
     */
    private getActiveGeoJsonLayers(): GeoJsonLayer[] {
        const list: GeoJsonLayer[] = [];
        for (const layer of this.display.layers.layers) {
            if (layer instanceof GeoJsonLayer) list.push(layer);
        }
        return list;
    }

    /**
     * Returns structured Layer Manager summaries for all GeoJSON layers currently loaded in this view.
     *
     * @returns Sorted array of {@link LayerFileSummary} descriptors.
     */
    public getLayerFileSummaries(): LayerFileSummary[] {
        return buildLayerFileSummaries(this.getActiveGeoJsonLayers());
    }

    /**
     * Zooms and pans the map to fit the geographic bounds of the specified loaded `GeoJsonLayer`.
     *
     * @param layerId Deterministic `GeoJsonLayer.id` to fit.
     */
    public fitToGeoJsonLayer(layerId: string) {
        if (!this._isOpen || !this.display.map) return;
        const target = this.display.layers.get(layerId);
        if (!target || !(target instanceof GeoJsonLayer)) return;
        const pts = target.getBounds(this.mapContainerId);
        if (pts.length >= 2) {
            const bounds = leaflet.latLngBounds(pts[0], pts[1]);
            if (bounds.isValid()) {
                this.display.map.fitBounds(bounds, {
                    padding: [24, 24],
                });
            }
        }
    }

    /**
     * Cancels any in-progress two-click Camera FOV Wedge placement and removes its temporary origin marker.
     */
    public cancelFovDraw() {
        this.display.fovDrawOrigin = null;
        if (this.display.fovDrawPreview) {
            this.display.fovDrawPreview.remove();
            this.display.fovDrawPreview = null;
        }
    }

    /**
     * Rebuilds camera sightline / FOV wedge overlays inside `fovOverlayGroup` when
     * `state.showCameraFovs` is enabled, automatically reading optical properties from
     * visible GeoJSON point features and Markdown note frontmatter (deduplicated per note).
     */
    public syncFovOverlays() {
        if (!this.display.fovOverlayGroup) return;
        this.display.fovOverlayGroup.clearLayers();
        if (!this.state?.showCameraFovs) return;

        const hiddenSet = new Set(this.state.hiddenLayers ?? []);
        const hideGeoJsonPoints = Boolean(this.state.hideGeoJsonPoints);
        const seenNoteFovs = new Set<string>();

        for (const layer of this.display.layers.layers) {
            if (
                layer instanceof FileMarker &&
                layer.location &&
                layer.fileLocation === undefined
            ) {
                const noteKey = layer.file?.path;
                if (!noteKey || seenNoteFovs.has(noteKey)) continue;
                const fm = this.app.metadataCache.getFileCache(layer.file)
                    ?.frontmatter as Record<string, unknown> | undefined;
                const spec = extractFovSpecFromProperties(fm);
                if (spec) {
                    seenNoteFovs.add(noteKey);
                    this.display.fovOverlayGroup.addLayer(
                        createFovOverlayGroup(layer.location, spec),
                    );
                }
            } else if (layer instanceof GeoJsonLayer) {
                const filePath = layer.file?.path ?? layer.id;
                if (hiddenSet.has(filePath)) continue;
                for (const feature of extractLayerFeatures(layer)) {
                    if (feature.geometry?.type !== 'Point') continue;
                    const groupKey = extractFeatureGroup(feature);
                    if (
                        isFeatureHiddenByState(
                            filePath,
                            groupKey,
                            feature.geometry.type,
                            hiddenSet,
                            hideGeoJsonPoints,
                        )
                    ) {
                        continue;
                    }
                    const coords = feature.geometry.coordinates;
                    if (!Array.isArray(coords) || coords.length < 2) continue;
                    const props = (feature.properties ?? {}) as Record<
                        string,
                        unknown
                    >;
                    const spec = extractFovSpecFromProperties(props);
                    if (spec) {
                        const origin = leaflet.latLng(coords[1], coords[0]);
                        this.display.fovOverlayGroup.addLayer(
                            createFovOverlayGroup(origin, spec),
                        );
                    }
                }
            }
        }
    }

    /**
     * Mounts, updates, or removes the floating bottom-left Cartographic Legend control
     * based on `state.showLegend` and currently visible styled GeoJSON features.
     */
    public syncLegendControl() {
        if (!this.display.map) return;
        const shouldShow = Boolean(this.state?.showLegend);
        if (!shouldShow) {
            if (this.display.legendControl) {
                this.display.legendControl.remove();
                this.display.legendControl = null;
            }
            return;
        }
        const entries = buildCartographicLegendEntries(
            this.getActiveGeoJsonLayers(),
            this.state.hiddenLayers ?? [],
            Boolean(this.state.hideGeoJsonPoints),
        );
        if (!this.display.legendControl) {
            this.display.legendControl = new LegendControl(
                { position: 'bottomleft' },
                entries,
                () => {
                    this.highLevelSetViewState({ showLegend: false });
                },
            );
            this.display.map.addControl(this.display.legendControl);
        } else {
            this.display.legendControl.updateEntries(entries);
        }
    }

    /**
     * Handles the two-click interactive Camera FOV Wedge drawing flow in Edit Mode:
     * first click records the tripod origin; second click computes bearing & range,
     * builds an RFC 7946 FOV wedge feature, and persists it into the selected note or `.geojson` file.
     *
     * @param latlng Clicked map coordinate.
     */
    private handleFovDrawClick(latlng: leaflet.LatLng) {
        const tools = this.display.controls?.editModeTools;
        if (!tools?.noteToEdit) {
            new Notice('You must first select a note or GeoJSON file.');
            this.display.controls?.openEditSection();
            return;
        }
        if (!this.display.fovDrawOrigin) {
            this.display.fovDrawOrigin = latlng;
            if (this.display.fovDrawPreview) {
                this.display.fovDrawPreview.remove();
            }
            this.display.fovDrawPreview = leaflet
                .circleMarker(latlng, {
                    radius: 6,
                    color: tools.strokeColor,
                    fillColor: tools.strokeColor,
                    fillOpacity: 0.7,
                    pane: CARTOGRAPHY_PANES.FOV,
                })
                .addTo(this.display.map);
            new Notice(
                'FOV tripod origin set. Click target point to place camera sightline wedge.',
            );
            return;
        }

        const origin = this.display.fovDrawOrigin;
        this.cancelFovDraw();

        const { distanceKm, bearingDeg } = geodesicDistanceAndBearing(
            origin.lat,
            origin.lng,
            latlng.lat,
            latlng.lng,
        );
        const safeFocalMm = clampNumber(tools.fovFocalLengthMm, 10, 2000, 150);
        const fovAngleDeg = computeHorizontalFovDeg(
            tools.fovCameraFormat,
            safeFocalMm,
        );
        const feature = buildFovWedgeGeoJsonFeature(
            origin.lat,
            origin.lng,
            {
                bearingDeg,
                fovAngleDeg,
                rangeKm: Math.max(0.2, distanceKm),
                cameraFormat: tools.fovCameraFormat,
                focalLengthMm: safeFocalMm,
                color: tools.strokeColor,
            },
            {
                name: `FOV ${tools.fovCameraFormat} ${safeFocalMm}mm (${Math.round(bearingDeg)}° · ${distanceKm.toFixed(1)} km)`,
                ...(tools.fillPattern && tools.fillPattern !== 'none'
                    ? { 'fill-pattern': tools.fillPattern }
                    : {}),
            },
        );
        tools.fovDrawMode = false;
        tools.onFovDrawModeChange?.(false);

        const savePromise =
            tools.noteToEdit.extension === 'geojson'
                ? appendFeatureToGeoJsonFile(
                      feature,
                      tools.noteToEdit,
                      this.app,
                  )
                : createGeoJsonInFile(
                      feature,
                      tools.noteToEdit,
                      tools.noteHeading,
                      tools.tags,
                      this.app,
                      this.settings,
                  );
        void savePromise
            .then(() => {
                new Notice(
                    `Saved ${tools.fovCameraFormat} ${safeFocalMm}mm FOV wedge (${Math.round(bearingDeg)}°, ${distanceKm.toFixed(1)} km).`,
                );
            })
            .catch((err: unknown) => {
                const msg =
                    err instanceof Error
                        ? err.message
                        : typeof err === 'string'
                          ? err
                          : 'Unknown error';
                console.error('Failed to save FOV wedge:', err);
                new Notice(`Could not save FOV wedge: ${msg}`);
            });
    }

    /**
     * Removes all ordered-list route polylines (`connectOrder`) from the Leaflet map.
     */
    private clearOrderPolylines() {
        for (const poly of this.display.orderPolylines) {
            poly.remove();
        }
        this.display.orderPolylines.length = 0;
    }

    /**
     * Builds missing note-link edge polylines (when `state.showLinks` is enabled)
     * and redraws dashed document-order polylines per file (when `state.connectOrder`
     * is enabled).
     */
    private buildPolylines() {
        if (this.state.showLinks) {
            for (const layer of this.display.layers.layers) {
                if (layer instanceof FileMarker) {
                    // Draw edges between layers
                    for (const edge of layer.edges) {
                        // Since an edge is linked from both of its sides, we want to make sure we create
                        // the polyline just once
                        if (edge.polyline) {
                            continue;
                        }
                        const polyline = leaflet.polyline(
                            [edge.marker1.location, edge.marker2.location],
                            {
                                color: this.state.linkColor,
                                weight: 1,
                            },
                        );
                        edge.polyline = polyline;
                        polyline.addTo(this.display.map);
                        this.display.polylines.push(polyline);
                    }
                }
            }
        }
        this.clearOrderPolylines();
        if (this.state.connectOrder) {
            const byFile = new Map<string, FileMarker[]>();
            for (const layer of this.display.layers.layers) {
                if (
                    layer instanceof FileMarker &&
                    layer.file &&
                    layer.fileLine !== undefined
                ) {
                    const list = byFile.get(layer.file.path) ?? [];
                    list.push(layer);
                    byFile.set(layer.file.path, list);
                }
            }
            for (const markers of byFile.values()) {
                if (markers.length < 2) continue;
                markers.sort(
                    (a, b) =>
                        (a.fileLine ?? 0) - (b.fileLine ?? 0) ||
                        (a.fileLocation ?? 0) - (b.fileLocation ?? 0),
                );
                const points = markers.map((m) => m.location);
                const poly = leaflet
                    .polyline(points, {
                        color: this.state.linkColor || '#2563eb',
                        weight: 3,
                        opacity: 0.72,
                        dashArray: '6 6',
                        interactive: false,
                    })
                    .addTo(this.display.map);
                this.display.orderPolylines.push(poly);
            }
        }
    }

    /**
     * Attaches hover (desktop) and tap (mobile) popup event listeners to a
     * Leaflet marker or path layer. On mobile in unlocked `listMode`, defers
     * inline `FileMarker` taps to `PinDropController.openExistingMarker`.
     *
     * @param leafletLayer Live Leaflet layer receiving DOM events.
     * @param layer Backing logical `BaseGeoLayer`.
     * @param popupPlacement Anchor strategy (`'element'` for markers, `'mouse'` for paths).
     */
    private addPopupHandlingEvents(
        leafletLayer: leaflet.Layer,
        layer: BaseGeoLayer,
        popupPlacement: 'element' | 'mouse',
    ) {
        leafletLayer.on('mouseover', (event: leaflet.LeafletMouseEvent) => {
            if (!utils.isMobile(this.app))
                this.showMarkerPopups(
                    layer,
                    leafletLayer,
                    event,
                    popupPlacement,
                );
        });
        leafletLayer.on('mouseout', (_event: leaflet.LeafletMouseEvent) => {
            if (!utils.isMobile(this.app)) {
                this.closeMarkerPopup(false);
            }
        });
        if (utils.isMobile(this.app)) {
            leafletLayer.on('click', (event: leaflet.LeafletMouseEvent) => {
                if (
                    this.state.listMode &&
                    !this.state.lock &&
                    layer instanceof FileMarker &&
                    layer.fileLine !== undefined
                ) {
                    return;
                }
                if (
                    layer.layerType === 'fileMarker' ||
                    layer.layerType === 'floatingMarker'
                )
                    this.setHighlight(layer);
                // We need to stop the click event here so the popup won't accidentally get clicked
                event.originalEvent.stopPropagation();
                event.originalEvent.preventDefault();
                this.showMarkerPopups(
                    layer,
                    leafletLayer,
                    event,
                    popupPlacement,
                );
            });
        }
    }

    /**
     * Creates a configured `leaflet.Marker` for a `FileMarker`, binding permanent
     * label tooltips (popout-safe via `this.parentEl.doc.win`), click/middle-click
     * navigation (or `PinDropController.openExistingMarker` in unlocked `listMode`),
     * context menus, popup events, and Leaflet-Geoman `pm:edit` drag persistence.
     *
     * @param marker Logical `FileMarker` to instantiate.
     * @returns Configured `leaflet.Marker` ready to add to `clusterGroup`.
     */
    private newLeafletMarker(marker: FileMarker): leaflet.Marker {
        let icon: leaflet.Icon<IconOptions> | leaflet.DivIcon;
        if (marker.icon) {
            icon = marker.icon;
        } else {
            icon = new leaflet.Icon.Default();
        }

        const newMarker = leaflet.marker(marker.location, {
            icon: icon,
            autoPan: true,
            opacity: marker.opacity,
        });
        const iconColor = (icon.options as IconOptions)?.markerColor;
        if (typeof iconColor === 'string' && iconColor.length > 0) {
            (newMarker as leaflet.Marker & { _mvColor?: string })._mvColor =
                iconColor;
        }

        if (this.state.markerLabels && this.state.markerLabels != 'off') {
            const labelEl = this.parentEl.doc.win.createSpan({
                text: marker.name,
            });
            newMarker.bindTooltip(labelEl, {
                permanent: true,
                direction: this.state.markerLabels,
                className: 'mv-marker-label',
            });
        }

        newMarker.on('click', (event: leaflet.LeafletMouseEvent) => {
            if (
                this.state.listMode &&
                !this.state.lock &&
                marker.fileLine !== undefined &&
                this.pinDropController
            ) {
                event.originalEvent.stopPropagation();
                this.closeMarkerPopup(true);
                this.pinDropController.openExistingMarker(marker);
                return;
            }
            if (!utils.isMobile(this.app)) {
                void this.goToMarker(
                    marker,
                    utils.mouseEventToOpenMode(
                        this.settings,
                        event.originalEvent,
                        'openNote',
                    ),
                    true,
                );
            }
            // The other case, of a click while in mobile, is handled in addPopupHandlingEvents
        });
        newMarker.on('mousedown', (event: leaflet.LeafletMouseEvent) => {
            // Middle click is supported only on mousedown and not on click, so we're checking for it here
            if (event.originalEvent.button === 1)
                void this.goToMarker(
                    marker,
                    utils.mouseEventToOpenMode(
                        this.settings,
                        event.originalEvent,
                        'openNote',
                    ),
                    true,
                );
        });

        this.addPopupHandlingEvents(newMarker, marker, 'element');
        newMarker.on('remove', (_event: leaflet.LeafletMouseEvent) => {
            this.closeMarkerPopup(true);
        });
        newMarker.on('add', (_event: leaflet.LeafletEvent) => {
            newMarker
                .getElement()
                .addEventListener('contextmenu', (ev: MouseEvent) => {
                    this.openMarkerContextMenu(marker, newMarker, ev);
                    ev.stopPropagation();
                });
            newMarker
                .getElement()
                .addEventListener('touchstart', (ev: MouseEvent) => {
                    // For non-mobile devices, don't let the touch events trigger a 'click' event.
                    // This way a popup is displayed as part of a "mouse hover", but stays on.
                    if (!utils.isMobile(this.app)) {
                        ev.stopPropagation();
                        ev.preventDefault();
                    }
                });
            newMarker
                .getElement()
                .addEventListener('touchend', (ev: MouseEvent) => {
                    // For non-mobile devices, don't let the touch events trigger a 'click' event.
                    // This way a popup is displayed as part of a "mouse hover", but stays on.
                    if (!utils.isMobile(this.app)) {
                        ev.stopPropagation();
                        ev.preventDefault();
                    }
                });
        });
        newMarker.on(
            'pm:edit',
            (e: {
                shape: leaflet.PM.SUPPORTED_SHAPES;
                layer: leaflet.Layer;
            }) => {
                if (e.layer instanceof leaflet.Marker) {
                    void moveFileMarker(
                        marker,
                        e.layer.getLatLng(),
                        this.settings,
                        this.app,
                    );
                } else {
                    new Notice('Cannot edit this path.');
                    console.error('Cannot edit unknown object:', e);
                }
            },
        );
        return newMarker;
    }

    /**
     * Highlights `mapMarker` and opens a context menu with open-note, rename /
     * edit-mode, routing, and external "Open in..." actions.
     *
     * @param marker Logical layer represented by the marker.
     * @param mapMarker Live Leaflet marker instance.
     * @param ev Originating right-click mouse event.
     */
    private openMarkerContextMenu(
        marker: BaseGeoLayer,
        mapMarker: leaflet.Marker,
        ev: MouseEvent,
    ) {
        this.setHighlight(mapMarker);
        const mapPopup = new Menu();
        if (marker instanceof FileMarker) {
            menus.populateOpenNote(this, marker, mapPopup, this.settings);
            if (this.state.editMode) {
                menus.populateRename(
                    this,
                    marker,
                    mapPopup,
                    this.settings,
                    this.app,
                    this.plugin,
                );
            } else {
                menus.addStartEditMode(
                    this,
                    marker,
                    mapPopup,
                    this.settings,
                    this.app,
                    this.plugin,
                );
            }
            menus.populateRouting(
                this,
                marker.location,
                mapPopup,
                this.settings,
                this.app,
                this.plugin,
                ev,
                marker,
            );
            const name = marker.name;
            menus.populateOpenInItems(
                mapPopup,
                marker.location,
                name,
                this.settings,
            );
        }
        if (ev) mapPopup.showAtPosition(ev);
    }

    /**
     * Mounts the Svelte `MarkerPopup` component (positioned via Popper.js on
     * desktop or simple CSS placement on mobile), optionally triggers Obsidian's
     * native `link-hover` page preview, and activates link-fade hover highlighting.
     *
     * Suppressed while Leaflet-Geoman drag mode (`inDragMode`) is active.
     *
     * @param layer Logical layer being hovered or tapped.
     * @param leafletLayer Live Leaflet layer owning the event.
     * @param event Leaflet mouse event providing target element and pointer coordinates.
     * @param placement Anchor mode (`'element'` attaches to marker DOM; `'mouse'` creates a Popper virtual element at cursor).
     */
    private showMarkerPopups(
        layer: BaseGeoLayer,
        leafletLayer: leaflet.Layer,
        event: leaflet.LeafletMouseEvent,
        placement: 'element' | 'mouse' = 'element',
    ) {
        // Not showing popups in drag mode so they won't interfere
        if (this.inDragMode) return;
        // Popups based on the layers below the cursor shouldn't be opened while animations
        // are occuring
        if (this.settings.showNoteNamePopup || this.settings.showNotePreview) {
            this.closeMarkerPopup(true);
            const component = mount(MarkerPopup, {
                target: this.display.popupDiv,
                props: {
                    plugin: this.plugin,
                    app: this.app,
                    settings: this.settings,
                    view: this,
                    layer: layer,
                    leafletLayer: leafletLayer,
                    doClose: () => {
                        this.closeMarkerPopup(false);
                    },
                },
            });
            this.display.popupElementUnmount = () => {
                void unmount(component);
            };

            let refElement: Element | VirtualElement | null = null;
            if (placement === 'mouse') {
                // If we wish Popper to open where the mouse is, it requires a "virtual element", as explained in the Popper
                // documentation here: https://popper.js.org/docs/v2/virtual-elements/
                const generateGetBoundingClientRect = (): (() => DOMRect) => {
                    return () =>
                        new DOMRect(
                            event.originalEvent.x,
                            event.originalEvent.y,
                            0,
                            0,
                        );
                };
                refElement = {
                    getBoundingClientRect: generateGetBoundingClientRect(),
                };
            } else if (placement === 'element') {
                const target = event.target as leaflet.Layer & {
                    getElement?: () => HTMLElement | undefined;
                };
                refElement = target.getElement?.() ?? null;
            }
            // Make the popup visible
            this.display.popupDiv.addClass('visible');
            // If we're using Popper (non-mobile), update the Popper instance about which marker it should follow.
            // Otherwise, use a more naive placement
            if (this.display.popperInstance && refElement) {
                this.display.popperInstance.state.elements.reference =
                    refElement;
                void this.display.popperInstance.update();
            } else {
                this.display.popupDiv.addClass('simple-placement');
            }
        }
        if (
            this.settings.showNativeObsidianHoverPopup &&
            layer.layerType === 'fileMarker'
        ) {
            const previewDetails = {
                scroll: layer.fileLine,
                line: layer.fileLine,
                startLoc: {
                    line: layer.fileLine,
                    col: 0,
                    offset: layer.fileLocation,
                },
                endLoc: {
                    line: layer.fileLine,
                    col: 0,
                    offset: layer.fileLocation,
                },
            };
            const fileMarker = layer as FileMarker;
            this.app.workspace.trigger(
                'link-hover',
                this.getGeoLayer(fileMarker).getElement(),
                this.getGeoLayer(fileMarker).getElement(),
                layer.file.path,
                '',
                previewDetails,
            );
        }
        this.startHoverHighlight(layer);
        this.display.popupElement = leafletLayer;
    }

    /**
     * Dismisses the marker popup and clears hover link-fade highlighting.
     *
     * Supports a soft close (`hardClose = false`, allowing CSS fade-out) and a
     * hard close (`hardClose = true`, immediately unmounting the Svelte component
     * before mounting a replacement or tearing down the container).
     *
     * @param hardClose When `true`, immediately unmounts the Svelte popup component and clears `popupElement`.
     */
    private closeMarkerPopup(hardClose: boolean) {
        this.endHoverHighlight();
        this.display.popupDiv.removeClass('visible');
        if (hardClose) {
            this.display.popupElement = null;
            if (this.display.popupElementUnmount)
                this.display.popupElementUnmount();
            this.display.popupElementUnmount = null;
        }
    }

    /**
     * Opens a Leaflet popup over a marker cluster displaying up to
     * `MAX_CLUSTER_PREVIEW_ICONS` icons of its child markers.
     *
     * @param event MarkerCluster mouseover (desktop) or contextmenu (mobile) event.
     */
    private openClusterPreviewPopup(event: MarkerClusterEvent) {
        const content = this.display.viewDiv.createDiv();
        content.classList.add('clusterPreviewContainer');
        for (const marker of event.propagatedFrom.getAllChildMarkers()) {
            const iconElement = marker.options.icon.createIcon();
            iconElement.classList.add('clusterPreviewIcon');
            content.appendChild(iconElement);
            if (content.children.length >= consts.MAX_CLUSTER_PREVIEW_ICONS)
                break;
        }
        event.propagatedFrom
            .bindPopup(content, {
                closeButton: true,
                autoPan: false,
                className: 'marker-popup',
            })
            .openPopup();
        event.propagatedFrom.activePopup = content;
    }

    /**
     * Fits the Leaflet viewport to the combined bounds of all currently displayed
     * layers, capped at `min(zoomOnGoFromNote, tileSource.maxZoom)`.
     *
     * If the map does not yet have a non-zero pixel size, queues a deferred retry
     * in `postUpdateActions`. If zero layers are displayed and
     * `viewSettings.emptyFitRevertsToDefault` is true, resets to `defaultState`.
     *
     * @returns Promise resolving after `fitBounds` or `setView` has been invoked.
     */
    public async autoFitMapToMarkers() {
        if (!this.isOpen || !this.display?.map) return;
        const mapSize = this.display?.map?.getSize();
        if (!(mapSize && mapSize.x > 0 && mapSize.y > 0)) {
            // The map is not ready for an auto-fit.
            // Add a call to this method for when the map finished updating.
            this.postUpdateActions.push(() => {
                void this.autoFitMapToMarkers();
            });
        }
        if (this.display.layers.size > 0) {
            const locations: leaflet.LatLng[] = [];
            for (const marker of this.display.layers.layers) {
                if (marker instanceof GeoJsonLayer) {
                    locations.push(...marker.getBounds(this.mapContainerId));
                } else {
                    locations.push(...marker.getBounds());
                }
            }
            const bounds = leaflet.latLngBounds(locations);
            if (bounds.isValid()) {
                this.display.map.fitBounds(bounds, {
                    maxZoom: Math.min(
                        this.settings.zoomOnGoFromNote,
                        this.getMapSource().maxZoom ??
                            consts.DEFAULT_MAX_TILE_ZOOM,
                    ),
                });
            }
        } else if (this.viewSettings.emptyFitRevertsToDefault) {
            this.display.map.setView(
                this.defaultState.mapCenter,
                this.defaultState.mapZoom,
            );
        }
    }

    /**
     * Opens a vault file in a workspace leaf chosen according to `openBehavior`
     * (reusing `lastPaneLeaf` / `lastTabLeaf` for dedicated modes) and optionally
     * runs an asynchronous action on the resulting `Editor`.
     *
     * @param file Vault file to open.
     * @param openBehavior Leaf-selection strategy (`replaceCurrent`, `dedicatedPane`, `dedicatedTab`, `alwaysNewPane`, `alwaysNewTab`, `lastUsed`).
     * @param editorAction Optional callback invoked with the file's `Editor` once opened.
     * @returns Promise resolving after the file is opened and `editorAction` (if any) finishes.
     */
    async goToFile(
        file: TFile,
        openBehavior: OpenBehavior,
        editorAction?: (editor: Editor) => Promise<void>,
    ) {
        // Find the best candidate for a leaf to open the note according to the required behavior.
        // This is similar to MainViewPlugin.openMap and should be in sync with that code.
        let chosenLeaf: WorkspaceLeaf = null;
        const paneToReuse: WorkspaceLeaf =
            this.lastPaneLeaf &&
            (this.lastPaneLeaf as WorkspaceLeafWithParent).parent
                ? this.lastPaneLeaf
                : null;
        const tabToReuse: WorkspaceLeaf =
            this.lastTabLeaf &&
            (this.lastTabLeaf as WorkspaceLeafWithParent).parent
                ? this.lastTabLeaf
                : null;
        const otherExistingLeaf = this.app.workspace.getLeaf(false);
        const emptyLeaf = this.app.workspace.getLeavesOfType('empty');
        let createPane = false;
        let createTab = false;
        switch (openBehavior) {
            case 'replaceCurrent':
                chosenLeaf = otherExistingLeaf;
                if (!chosenLeaf && emptyLeaf) chosenLeaf = emptyLeaf[0];
                break;
            case 'dedicatedPane':
                chosenLeaf = paneToReuse;
                if (!chosenLeaf) createPane = true;
                break;
            case 'dedicatedTab':
                chosenLeaf = tabToReuse;
                if (!chosenLeaf) createTab = true;
                break;
            case 'alwaysNewPane':
                createPane = true;
                break;
            case 'alwaysNewTab':
                createTab = true;
                break;
            case 'lastUsed':
                chosenLeaf = utils.getLastUsedValidMarkdownLeaf();
                if (!chosenLeaf) createPane = true;
        }
        if (createTab) {
            chosenLeaf = this.app.workspace.getLeaf('tab');
            this.lastTabLeaf = chosenLeaf;
        }
        if (createPane) {
            chosenLeaf = this.app.workspace.getLeaf(
                'split',
                this.settings.newPaneSplitDirection,
            );
            this.lastPaneLeaf = chosenLeaf;
        }
        if (!chosenLeaf) {
            chosenLeaf = this.app.workspace.getLeaf(true);
        }
        // Open the file and switch to it -- unless we created a new tab for it, on which case we should respect the user's
        // "always focus new tabs" Obsidian setting
        const active = createTab ? undefined : true; // Respect user's "always focus new tabs" settings
        await chosenLeaf.openFile(file, { active });
        const editor = utils.getEditor(this.app, chosenLeaf);
        if (editor && editorAction) await editorAction(editor);
    }

    /**
     * Opens the note owning `marker` and scrolls/positions the editor at
     * `marker.fileLocation + fileLocationOffset`.
     *
     * @param marker Logical marker or path layer whose source note should be opened.
     * @param openBehavior Leaf-selection strategy for opening the note.
     * @param highlight When `true`, briefly highlights the target line in the editor.
     * @param fileLocationOffset Character offset added to `marker.fileLocation` (defaults to `0`).
     * @returns Promise resolving after the note is opened and scrolled to the marker.
     */
    async goToMarker(
        marker: BaseGeoLayer,
        openBehavior: OpenBehavior,
        highlight: boolean,
        fileLocationOffset: number = 0,
    ) {
        return this.goToFile(marker.file, openBehavior, async (editor) => {
            await utils.goToEditorLocation(
                editor,
                marker.fileLocation + fileLocationOffset,
                highlight,
            );
        });
    }

    /**
     * Places a temporary search-result marker on the map with a hover label and
     * map-location context menu, then navigates the viewport to it.
     *
     * @param details Geocoded search result containing `location` and display `name`.
     * @param keepZoom When `true`, avoids changing the current zoom level.
     */
    addSearchResultMarker(details: GeoSearchResult, keepZoom: boolean) {
        if (!this._isOpen || !this.display.map) return;
        this.display.searchResult = leaflet.marker(details.location, {
            icon: getIconFromOptions(
                consts.SEARCH_RESULT_MARKER,
                [],
                this.plugin.iconFactory,
            ),
        });
        const marker = this.display.searchResult;
        marker.on('mouseover', (_event: leaflet.LeafletMouseEvent) => {
            const popupEl = this.parentEl.doc.win.createSpan({
                text: details.name,
            });
            marker
                .bindPopup(popupEl, {
                    closeButton: true,
                    className: 'marker-popup',
                })
                .openPopup();
        });
        marker.on('mouseout', (_event: leaflet.LeafletMouseEvent) => {
            marker.closePopup();
        });
        marker.on('contextmenu', (event: leaflet.LeafletMouseEvent) => {
            const mapPopup = new Menu();
            // This is the same context menu when right-clicking a blank area of the map, but in contrast to a blank
            // area, in a search result marker we use the location of the marker and not the mouse pointer
            menus.addMapContextMenuItems(
                mapPopup,
                details.location,
                this,
                this.settings,
                this.app,
                this.plugin,
                event.originalEvent,
            );
            mapPopup.showAtPosition(event.originalEvent);
        });
        marker.addTo(this.display.map);
        this.goToSearchResult(details.location, marker, keepZoom);
    }

    /**
     * Renders a calculated `RoutingResult` GeoJSON path as a temporary floating
     * layer with popup/context-menu actions (save to note, remove route, clear all)
     * and displays a summary distance/duration notice.
     *
     * @param route Routing result returned by the routing provider.
     */
    addFloatingRoute(route: RoutingResult) {
        if (!this._isOpen || !this.display.map) return;
        const distanceKmStr = (route.distanceMeters / 1000).toFixed(1);
        const floatingPath = new FloatingPath(null, route.path);
        floatingPath.routingResult = route;
        const geoJsonLayer = leaflet.geoJSON(route.path, {
            style: {
                ...consts.ROUTING_PATH_OPTIONS,
                bubblingMouseEvents: false, // This lets stuff like the 'contextmenu' event work
            },
            onEachFeature: (
                feature: Feature<Geometry>,
                layer: leaflet.Layer,
            ) => {
                if (feature?.geometry?.type !== 'Point') {
                    this.addPopupHandlingEvents(layer, floatingPath, 'mouse');
                    layer.on('click', (event: leaflet.LeafletMouseEvent) => {
                        if (utils.isMobile(this.app)) {
                            // We need to stop the click event here so the popup won't accidentally get clicked
                            event.originalEvent.stopPropagation();
                            event.originalEvent.preventDefault();
                            this.showMarkerPopups(floatingPath, layer, event);
                        }
                    });
                }
            },
        });
        floatingPath.geoLayer = geoJsonLayer;

        geoJsonLayer.on('contextmenu', (event: leaflet.LeafletMouseEvent) => {
            const menu = new Menu();
            menus.addPathAddToNote(
                menu,
                route.path,
                this,
                this.settings,
                this.app,
                this.plugin,
                () => {
                    this.display.map?.removeLayer(geoJsonLayer);
                    this.display.calculatedRoutes.remove(geoJsonLayer);
                },
            );
            menu.addItem((item: MenuItem) => {
                item.setTitle('Remove calculated route');
                item.setIcon('trash');
                item.onClick(() => {
                    this.display.map?.removeLayer(geoJsonLayer);
                    this.display.calculatedRoutes.remove(geoJsonLayer);
                });
            });
            menu.addItem((item: MenuItem) => {
                item.setTitle('Remove all calculated routes');
                item.setIcon('trash');
                item.onClick(() => {
                    this.clearAllRouting(false);
                });
            });
            menu.showAtPosition(event.originalEvent);
        });
        geoJsonLayer.addTo(this.display.map);
        this.display.calculatedRoutes.push(geoJsonLayer);
        new Notice(
            `Routing with '${route.profileUsed}': ${distanceKmStr}km, ${utils.formatTime(route.timeMinutes)}`,
        );
    }

    /**
     * Highlights `marker` and pans/zooms the map to `location`. When `keepZoom`
     * is `true`, only pans if `location` lies outside the current viewport bounds.
     *
     * @param location Geographic coordinates of the search result.
     * @param marker Associated `FileMarker` or temporary `leaflet.Marker` to highlight.
     * @param keepZoom When `true`, preserves zoom and skips panning if already in view.
     */
    goToSearchResult(
        location: leaflet.LatLng,
        marker: FileMarker | leaflet.Marker,
        keepZoom: boolean = false,
    ) {
        if (!this._isOpen || !this.display.map) return;
        this.setHighlight(marker);
        let newState: Partial<MapState> = {};
        if (!keepZoom) {
            newState = {
                mapCenter: location,
                mapZoom: this.settings.zoomOnGoFromNote,
            };
        } else {
            // If the user asked to go to the search result while keeping the current zoom, we indeed
            // don't the zoom.
            // We try to also not touch the pan, and pan to it only if the wanted location is outside the
            // displayed map area.
            if (!this.display.map.getBounds().contains(location))
                newState.mapCenter = location;
        }
        this.highLevelSetViewState(newState);
    }

    /**
     * Removes the temporary search-result marker from the map, if present.
     */
    removeSearchResultMarker() {
        if (this.display.searchResult) {
            if (this.display.map)
                this.display.searchResult.removeFrom(this.display.map);
            this.display.searchResult = null;
        }
    }

    /**
     * Opens the in-map search UI over the currently rendered `display.layers`
     * when `searchControls` are enabled for this view.
     */
    openSearch() {
        if (this.display.searchControls)
            this.display.searchControls.openSearch(this.display.layers);
    }

    /**
     * Highlights a marker (or clears the highlight when `null`), automatically
     * promoting the visual highlight to the enclosing visible cluster icon when
     * the target marker is currently collapsed inside a `MarkerClusterGroup`.
     *
     * @param mapOrFileMarker Leaflet layer or `BaseGeoLayer` to highlight, or `null` to clear.
     */
    setHighlight(mapOrFileMarker: leaflet.Layer | BaseGeoLayer) {
        // The Marker object that should be highlighted
        const highlight: leaflet.Layer = mapOrFileMarker
            ? mapOrFileMarker instanceof leaflet.Layer
                ? mapOrFileMarker
                : this.getGeoLayer(mapOrFileMarker)
            : null;
        // In case the marker is hidden in a cluster group, we actually want the cluster group
        // to be the highlighted item
        let actualHighlight: leaflet.Marker = null;
        if (highlight) {
            if (highlight instanceof leaflet.Marker) {
                const parent =
                    this.display.clusterGroup?.getVisibleParent(highlight) ??
                    null;
                actualHighlight = parent || highlight;
            }
        }
        if (
            this.display.actualHighlight &&
            this.display.actualHighlight != actualHighlight
        ) {
            const existingElement = this.display.actualHighlight.getElement();
            if (existingElement)
                existingElement.removeClass(consts.HIGHLIGHT_CLASS_NAME);
        }
        if (actualHighlight) {
            // If the marker is currently part of a cluster, make the cluster the actual highlight.
            // The parent can be either the marker itself or its cluster
            const newElement = actualHighlight.getElement();
            if (newElement) {
                newElement.addClass(consts.HIGHLIGHT_CLASS_NAME);
            }
            // Update even if there is no HTML element yet
        }
        this.display.highlight = highlight;
        this.display.actualHighlight = actualHighlight;
    }

    /**
     * Searches currently rendered layers for one matching `file` (and optionally
     * `fileLine` for inline geolocations).
     *
     * @param file Target vault file.
     * @param fileLine Optional zero-based line number; when `null`, returns the first marker for `file`.
     * @returns Matching `BaseGeoLayer`, or `null` if none is currently displayed.
     */
    findMarkerByFileLine(
        file: TAbstractFile,
        fileLine: number | null = null,
    ): BaseGeoLayer | null {
        for (const [_, fileMarker] of this.display.layers.map) {
            if (fileMarker.file == file) {
                if (!fileLine) return fileMarker;
                if (fileLine == fileMarker.fileLine) return fileMarker;
            }
        }
        return null;
    }

    /**
     * Looks up a currently rendered layer by its unique `markerId`.
     *
     * @param markerId Layer identifier to look up in `this.display.layers`.
     * @returns Matching `BaseGeoLayer`, or `undefined` if not currently rendered.
     */
    findMarkerById(markerId: string): BaseGeoLayer | undefined {
        return this.display.layers.get(markerId);
    }

    /**
     * Redraws the real-time GPS blue dot (`realTimeLocationMarker`) and accuracy
     * halo (`realTimeLocationRadius`) from `this.lastRealTimeLocation`, enabling
     * or disabling `realTimeControls` accordingly.
     */
    updateRealTimeLocationMarkers() {
        if (!this._isOpen || !this.display.map) return;
        if (this.display.realTimeLocationMarker)
            this.display.realTimeLocationMarker.removeFrom(this.display.map);
        if (this.display.realTimeLocationRadius)
            this.display.realTimeLocationRadius.removeFrom(this.display.map);
        if (this.lastRealTimeLocation === null) {
            if (this.display.realTimeControls)
                this.display.realTimeControls.disable();
            return;
        }
        if (this.display.realTimeControls)
            this.display.realTimeControls.enable();
        const center = this.lastRealTimeLocation.center;
        const accuracy = this.lastRealTimeLocation.accuracy;
        this.display.realTimeLocationMarker = leaflet
            .circleMarker(center, {
                radius: 8, // radius in pixels
                color: '#4285F4',
                fillColor: '#4285F4',
                fillOpacity: 0.7,
                weight: 2,
            })
            .addTo(this.display.map);
        this.display.realTimeLocationMarker.on(
            'contextmenu',
            (event: leaflet.LeafletMouseEvent) => {
                const mapPopup = new Menu();
                // This is the same context menu when right-clicking a blank area of the map, but in contrast to a blank
                // area, we use the location of the marker and not the mouse pointer
                menus.addMapContextMenuItems(
                    mapPopup,
                    this.lastRealTimeLocation.center,
                    this,
                    this.settings,
                    this.app,
                    this.plugin,
                    event.originalEvent,
                );
                mapPopup.showAtPosition(event.originalEvent);
            },
        );
        if (
            this.settings.showGpsAccuracyCircle !== false &&
            Number.isFinite(accuracy) &&
            accuracy > 0
        ) {
            const accStyle = getAccuracyVisualStyle(accuracy);
            this.display.realTimeLocationRadius = leaflet
                .circle(center, {
                    radius: accuracy,
                    color: accStyle.color,
                    fillColor: accStyle.fillColor,
                    fillOpacity: accStyle.fillOpacity,
                    dashArray: accStyle.dashArray ?? undefined,
                    weight: 1.5,
                    interactive: false,
                })
                .addTo(this.display.map);
        }
    }

    /**
     * Delegates a one-tap GPS pin drop to `pinDropController`.
     *
     * @returns Promise resolving once the pin-drop flow starts or completes.
     */
    public async dropPinAtGps() {
        await this.pinDropController?.dropPinAtGps();
    }

    /**
     * Toggles the pan-and-drop crosshair pin placement overlay on `pinDropController`.
     */
    public toggleCrosshairPinDrop() {
        this.pinDropController?.toggleCrosshairMode();
    }

    /**
     * Initiates interactive pin placement at `latlng` via `pinDropController`.
     *
     * @param latlng Target map coordinates for the new pin.
     * @param source Interaction origin (`'thumb'` long-press or `'crosshair'` confirmation).
     * @returns Promise resolving once the pin-drop flow finishes.
     */
    public async dropPinAtLatLng(
        latlng: leaflet.LatLng,
        source: 'thumb' | 'crosshair' = 'thumb',
    ) {
        await this.pinDropController?.dropPinAtLatLng(latlng, source);
    }

    /**
     * Receives a real-time GPS update, redraws the location dot/accuracy circle
     * when the reading changed (or `forceRefresh` is true), and flies or pans
     * the viewport if `state.followMyLocation` is active.
     *
     * @param location Latest `RealTimeLocation` fix, or `null` when unavailable.
     * @param forceRefresh When `true`, forces marker redraw even if the reading matches `lastRealTimeLocation`.
     */
    setRealTimeLocation(
        location: RealTimeLocation | null,
        forceRefresh: boolean = false,
    ) {
        if (!this.isOpen || !this.display?.map) return;
        if (!isSame(location, this.lastRealTimeLocation) || forceRefresh) {
            this.lastRealTimeLocation = location;
            this.updateRealTimeLocationMarkers();
            if (this.state.followMyLocation) {
                // If the zoom makes no sense, "fly" to the current location. Otherwise, all we care about is to pan occasionally.
                if (this.state.mapZoom < this.settings.zoomOnGoFromNote - 2) {
                    this.display.map.flyTo(
                        location.center,
                        this.settings.zoomOnGoFromNote,
                        { duration: 0.5 },
                    );
                }
                const mapSize = this.display.map.getSize();
                const PADDING_RATIO = 0.25;
                const paddingX = mapSize.x * PADDING_RATIO;
                const paddingY = mapSize.y * PADDING_RATIO;
                this.display.map.panInside(location.center, {
                    padding: leaflet.point(paddingX, paddingY),
                });
            }
        }
    }

    /**
     * Pans and/or zooms the map to `lastRealTimeLocation` if available, avoiding
     * unnecessary recentering when the point is already visible and zoom would
     * not increase. Displays a notice if no GPS reading is available.
     */
    goToRealTimeLocation() {
        if (!this._isOpen || !this.display.map) return;
        const location = this.lastRealTimeLocation;
        if (location) {
            const newState: Partial<MapState> = {};
            if (this.state.mapZoom < this.settings.zoomOnGoFromNote)
                newState.mapZoom = this.settings.zoomOnGoFromNote;
            // If the new zoom is higher than the current zoom, OR the new center isn't already visible, change
            // the map center.
            // Or maybe easier to understand it this way: if the new center is already visible in the viewport, AND
            // the new zoom is lower (meaning it will remain visible), we don't need to bother the user with a center change
            if (
                newState.mapZoom != this.state.mapZoom ||
                !this.display.map.getBounds().contains(location.center)
            )
                newState.mapCenter = location.center;
            this.highLevelSetViewState(newState);
        } else {
            new Notice('No real-time location is available.');
        }
    }

    /**
     * Sets or clears the map's routing origin marker (rendered above other
     * markers with `zIndexOffset: 1000`) and updates `routingControls`.
     *
     * @param location Origin coordinates for routing, or `null` to remove the routing source.
     * @param name Optional label displayed in the routing-source hover popup.
     */
    setRoutingSource(location: leaflet.LatLng, name?: string) {
        if (this.display.routingSource) {
            if (this.display.map)
                this.display.routingSource.removeFrom(this.display.map);
            this.display.routingSource = null;
        }
        if (!location) {
            this.display.routingControls?.updateControlsToState();
            return;
        }
        if (!this._isOpen || !this.display.map) return;
        this.display.routingSource = leaflet
            .marker(location, {
                icon: getIconFromOptions(
                    consts.ROUTING_SOURCE_MARKER,
                    [],
                    this.plugin.iconFactory,
                ),
                zIndexOffset: 1000, // Ensure this marker appears on top of others
            })
            .addTo(this.display.map);

        const marker = this.display.routingSource;
        marker.on('mouseover', (_event: leaflet.LeafletMouseEvent) => {
            const popupEl = this.parentEl.doc.win.createSpan({
                text: name ? `Routing source: ${name}` : 'Routing source',
            });
            this.display.routingSource
                .bindPopup(popupEl, { autoClose: true })
                .openPopup();
        });
        marker.on('mouseout', (_event: leaflet.LeafletMouseEvent) => {
            marker.closePopup();
        });
        marker.on('contextmenu', (ev: leaflet.LeafletMouseEvent) => {
            const routingSourcePopup = new Menu();
            routingSourcePopup.addItem((item: MenuItem) => {
                item.setTitle('Remove routing source');
                item.setIcon('trash');
                item.onClick(() => {
                    this.setRoutingSource(null);
                });
            });
            routingSourcePopup.addItem((item: MenuItem) => {
                item.setTitle('Route to...');
                item.setIcon('milestone');
                item.onClick(async () => {
                    const result = await getMarkerFromUser(
                        this.getState().mapCenter,
                        'Select a marker for routing',
                        this.app,
                        this.plugin,
                        this.settings,
                    );
                    if (!this._isOpen || !this.display.map) return;
                    if (result) {
                        const [marker, _] = result;
                        if (marker && marker instanceof FileMarker) {
                            const menu = new Menu();
                            menus.populateRouteToPoint(
                                this,
                                marker.location,
                                menu,
                                this.settings,
                            );
                            menu.showAtMouseEvent(ev.originalEvent);
                        }
                    }
                });
            });
            routingSourcePopup.showAtPosition(ev.originalEvent);
        });
        this.display.routingControls?.updateControlsToState();
    }

    /**
     * Removes all calculated floating route layers from the map and optionally
     * clears the routing source marker as well.
     *
     * @param alsoSource When `true`, also removes the routing source marker.
     */
    clearAllRouting(alsoSource: boolean) {
        if (this.display.map) {
            for (const route of this.display.calculatedRoutes)
                this.display.map.removeLayer(route);
        }
        this.display.calculatedRoutes = [];
        if (alsoSource) this.setRoutingSource(null);
    }

    /**
     * Updates `this.state.lock` and immediately applies the corresponding
     * Leaflet interaction and control state via `applyLock()`.
     *
     * @param lock Desired lock state (`true` to disable pan/zoom, `false` to enable).
     */
    setLock(lock: boolean) {
        this.state.lock = lock;
        this.applyLock();
    }

    /**
     * Adds Leaflet `+`/`-` zoom controls in the top-right corner when enabled
     * by `viewSettings.showZoomButtons` and the map is not locked.
     */
    addZoomButtons() {
        if (!this._isOpen || !this.display.map) return;
        if (this.viewSettings.showZoomButtons && !this.state.lock) {
            this.display.zoomControls = leaflet.control
                .zoom({
                    position: 'topright',
                })
                .addTo(this.display.map);
        }
    }

    /**
     * Synchronizes Leaflet pan/zoom interaction handlers, zoom buttons, and
     * active pin-drop sessions with `this.state.lock`.
     *
     * Invariant: views with `viewSettings.showLockButton === false` (e.g. full
     * `MainMapView`) refuse to stay locked and automatically reset `lock` to
     * `false`, preventing locked embedded states from locking a full view.
     */
    applyLock() {
        if (!this._isOpen || !this.display.map) return;
        // If the view does not support locking, refuse to lock.
        // This is important if the MapState is taken from another view, e.g. Open is clicked in a locked embedded map
        // to open it in a full Map View, which cannot be locked.
        if (this.state.lock && !this.viewSettings.showLockButton) {
            this.setLock(false);
            return;
        }
        if (this.state.lock) {
            this.pinDropController?.closeAll();
            this.display.map.dragging.disable();
            this.display.map.touchZoom.disable();
            this.display.map.doubleClickZoom.disable();
            this.display.map.scrollWheelZoom.disable();
            this.display.map.boxZoom.disable();
            this.display.map.keyboard.disable();
            if (this.display.zoomControls) {
                this.display.zoomControls.remove();
                this.display.zoomControls = null;
            }
        } else {
            this.display.map.dragging.enable();
            this.display.map.touchZoom.enable();
            this.display.map.doubleClickZoom.enable();
            this.display.map.scrollWheelZoom.enable();
            this.display.map.boxZoom.enable();
            this.display.map.keyboard.enable();
            if (!this.display.zoomControls) this.addZoomButtons();
        }
    }

    /**
     * When `state.showLinks` is enabled, dims unrelated markers/edges and
     * accentuates `markerToFocus`, its linked neighbor markers (or their visible
     * cluster parents), and its connected edge polylines.
     *
     * @param markerToFocus Hovered or focused `BaseGeoLayer`.
     */
    startHoverHighlight(markerToFocus: BaseGeoLayer) {
        if (!this.state.showLinks) return;
        this.display.mapDiv.addClass('mv-fade-active');
        for (const marker of this.display.layers.layers) {
            if (
                markerToFocus &&
                marker instanceof FileMarker &&
                this.getGeoLayer(marker)
            ) {
                const geoLayer = this.getGeoLayer(marker);
                const parent =
                    this.display.clusterGroup.getVisibleParent(geoLayer);
                const visibleLeafletMarker = parent || geoLayer;
                const element = visibleLeafletMarker.getElement();
                const shouldBeVisible =
                    marker === markerToFocus ||
                    (markerToFocus.layerType === 'fileMarker' &&
                        marker.isLinkedTo(markerToFocus as FileMarker));
                if (element) {
                    // We add two classes, one denoting that generally a fade is active and another to denote
                    // that a specific marker should be shown. It is done this way because of cluster groups.
                    // We want a cluster group to be shown if *at least one* of its layers should be shown
                    if (shouldBeVisible)
                        element.addClass('mv-fade-marker-shown');
                }
                if (marker === markerToFocus) {
                    for (const edge of marker.edges) {
                        if (edge.polyline) {
                            edge.polyline
                                .getElement()
                                ?.addClass('mv-fade-edge-shown');
                        }
                    }
                }
            }
        }
    }

    /**
     * Removes link-fade CSS classes (`mv-fade-active`, `mv-fade-marker-shown`,
     * `mv-fade-edge-shown`) from the map, markers/clusters, and edge polylines.
     */
    endHoverHighlight() {
        this.display.mapDiv?.removeClass('mv-fade-active');
        for (const marker of this.display.layers.layers) {
            const geoLayer = this.getGeoLayer(marker);
            if (geoLayer && geoLayer instanceof leaflet.Marker) {
                const parent =
                    this.display.clusterGroup.getVisibleParent(geoLayer);
                const visibleLeafletMarker = parent || geoLayer;
                const element = visibleLeafletMarker.getElement();
                if (element) element.removeClasses(['mv-fade-marker-shown']);
                if (marker instanceof FileMarker) {
                    for (const edge of marker.edges) {
                        if (edge.polyline) {
                            edge.polyline
                                .getElement()
                                ?.removeClass('mv-fade-edge-shown');
                        }
                    }
                }
            }
        }
    }

    /**
     * Creates an offline-capable `TileLayerOffline` whose `createTile` hook
     * adds 1px seam overlap, tags tiles with `mv-offline` or `mv-online` CSS
     * classes, and persists newly downloaded tiles when `settings.cacheAllTiles`
     * is enabled.
     *
     * @param url Tile server URL template.
     * @param options Leaflet `TileLayerOptions` (zoom limits, subdomains, attribution, error tile).
     * @returns Configured `TileLayerOffline` instance.
     */
    createTileLayer(
        url: string,
        options: leaflet.TileLayerOptions,
    ): TileLayerOffline {
        const tileLayer = tileLayerOffline(url, options);
        const originalCreateFunction = tileLayer.createTile.bind(tileLayer) as (
            coords: leaflet.Coords,
            done: leaflet.DoneCallback,
        ) => HTMLElement;
        // Override the tile creation function and add a class to denote for each
        // tile if it is available offline or not
        tileLayer.createTile = (
            coords: leaflet.Coords,
            done: leaflet.DoneCallback,
        ): HTMLElement => {
            const element = originalCreateFunction(coords, done);
            const tileSize = tileLayer.getTileSize();
            element.style.width = tileSize.x + 1 + 'px';
            element.style.height = tileSize.y + 1 + 'px';
            const key = tileLayer._getStorageKey(coords);
            void hasTile(key)
                .then((availableOffline) => {
                    if (
                        !this._isOpen ||
                        !this.display.map ||
                        this.display.tileLayer !== tileLayer
                    )
                        return;
                    if (availableOffline) element.classList.add('mv-offline');
                    else {
                        element.classList.add('mv-online');
                        if (this.settings.cacheAllTiles)
                            void offlineTiles.saveDownloadedTile(
                                element as HTMLImageElement,
                                tileLayer,
                                coords,
                                this.display.map.getZoom(),
                                this.display.offlineHelperCanvas,
                            );
                    }
                })
                .catch((err: unknown): void => {
                    console.debug('Offline tile cache check failed:', err);
                });
            return element;
        };
        return tileLayer;
    }

    /**
     * Instantiates a styled `leaflet.LayerGroup` wrapping a `leaflet.GeoJSON` layer
     * plus optional SVG flow arrowheads and arc edge labels for `marker`.
     *
     * Features receive per-feature Simplestyle v1.1.0 + Extended Cartographic styling,
     * z-ordered pane placement (`mv-polygons`, `mv-lines`, `mv-geojson-points`),
     * per-feature `GeoJsonFeatureHandle` popups, and index-preserving `pm:edit` write-back.
     *
     * @param marker Logical `GeoJsonLayer` to convert.
     * @returns Configured `leaflet.LayerGroup` ready for `geojsonOverlayGroup`.
     */
    private newLeafletGeoJson(marker: GeoJsonLayer): leaflet.LayerGroup {
        const filePath = marker.file?.path ?? marker.id;
        const hiddenSet = new Set(this.state?.hiddenLayers ?? []);
        const hideGeoJsonPoints = Boolean(this.state?.hideGeoJsonPoints);
        const opacityMultiplier = this.state?.layerOpacities?.[filePath] ?? 1;

        let activeQuery: Query | null = null;
        if (this.state?.query && this.state.query.trim().length > 0) {
            try {
                activeQuery = new Query(this.app, this.state.query);
            } catch {
                activeQuery = null;
            }
        }

        // Map feature object references back to their exact index in marker.geojson.features
        // so filtering hidden features never shifts pm:edit splice indices!
        const featureIndexMap = new Map<Feature<Geometry>, number>();
        if (
            marker.geojson?.type === 'FeatureCollection' &&
            Array.isArray(marker.geojson.features)
        ) {
            marker.geojson.features.forEach((feat, idx) => {
                if (feat) featureIndexMap.set(feat, idx);
            });
        } else if (marker.geojson?.type === 'Feature') {
            featureIndexMap.set(marker.geojson, 0);
        }

        const registerPatternUrl = (
            cfg: Parameters<SvgPatternRegistry['registerPattern']>[0],
        ) => this.display.patternRegistry?.registerPattern(cfg) ?? null;

        // Memoize resolved feature styles per Feature so we resolve once per visible feature
        const resolvedStyleCache = new Map<
            Feature<Geometry>,
            ResolvedFeatureStyle
        >();
        const resolveStyle = (feature: Feature<Geometry> | undefined) => {
            if (feature) {
                const cached = resolvedStyleCache.get(feature);
                if (cached) return cached;
            }
            const resolved = resolveFeatureStyle(feature, {
                fallbackPathOptions: marker.pathOptions,
                opacityMultiplier,
                registerPatternUrl,
            });
            if (feature) resolvedStyleCache.set(feature, resolved);
            return resolved;
        };

        const wrapperGroup = leaflet.layerGroup();
        const decoratorHandles: FlowArrowDecoratorHandle[] = [];
        const clusteredPoints: leaflet.Layer[] = [];

        const flattenLatLngLines = (
            raw: leaflet.LatLng[] | leaflet.LatLng[][] | leaflet.LatLng[][][],
        ): leaflet.LatLng[][] => {
            if (!Array.isArray(raw) || raw.length === 0) return [];
            const first = raw[0];
            if (first instanceof leaflet.LatLng) {
                return [raw as leaflet.LatLng[]];
            }
            const out: leaflet.LatLng[][] = [];
            for (const item of raw as Array<
                leaflet.LatLng[] | leaflet.LatLng[][]
            >) {
                out.push(...flattenLatLngLines(item));
            }
            return out;
        };

        const bindEditHandler = (
            targetLayer: leaflet.Layer,
            feature: Feature<Geometry>,
            featureIndex: number,
            parentFeatureGroup?: leaflet.LayerGroup,
        ) => {
            const tagged = targetLayer as leaflet.Layer & {
                _mvFeatureIndex?: number;
                _mvParentFeatureGroup?: leaflet.LayerGroup;
                _mvEditBound?: boolean;
            };
            tagged._mvFeatureIndex = featureIndex;
            if (parentFeatureGroup) {
                tagged._mvParentFeatureGroup = parentFeatureGroup;
            }
            if (tagged._mvEditBound) return;
            tagged._mvEditBound = true;

            targetLayer.on(
                'pm:edit',
                (e: {
                    shape?: leaflet.PM.SUPPORTED_SHAPES;
                    layer: leaflet.Layer;
                }) => {
                    const editedLayer = e.layer as leaflet.Layer & {
                        _mvFeatureIndex?: number;
                        _mvParentFeatureGroup?: leaflet.LayerGroup;
                    };
                    const idx = editedLayer._mvFeatureIndex;
                    if (typeof idx !== 'number') {
                        new Notice(
                            'Cannot safely determine feature index for edit; changes were not saved.',
                        );
                        return;
                    }
                    const reconstructed = reconstructEditedFeature(
                        editedLayer,
                        feature,
                        editedLayer._mvParentFeatureGroup,
                    );
                    if (!reconstructed) {
                        new Notice(
                            'Edit discarded: cannot safely save changes to this complex GeoJSON geometry.',
                        );
                        return;
                    }
                    void editGeoJson(
                        marker,
                        reconstructed,
                        this.settings,
                        this.app,
                        idx,
                    );
                },
            );
        };

        const geoJsonLayer = leaflet.geoJSON(marker.geojson, {
            filter: (feature: Feature<Geometry>) => {
                // Use lightweight extractFeatureGroup() here so hidden features never register SVG patterns
                const groupKey = extractFeatureGroup(feature);
                if (
                    isFeatureHiddenByState(
                        filePath,
                        groupKey,
                        feature?.geometry?.type,
                        hiddenSet,
                        hideGeoJsonPoints,
                    )
                ) {
                    return false;
                }
                if (activeQuery && !activeQuery.testLayer(marker, feature)) {
                    return false;
                }
                return true;
            },
            style: (feature: Feature<Geometry>) => {
                // Never return path styles for Point/MultiPoint: Leaflet's L.GeoJSON calls
                // setStyle() on pointToLayer CircleMarkers, which would otherwise clobber
                // `dot` fillOpacity and make `none` markers visible/interactive!
                const gType = feature?.geometry?.type;
                if (gType === 'Point' || gType === 'MultiPoint') {
                    return {};
                }
                return resolveStyle(feature).pathOptions;
            },
            onEachFeature: (
                feature: Feature<Geometry>,
                layer: leaflet.Layer,
            ) => {
                const featureIndex = featureIndexMap.get(feature);
                if (featureIndex === undefined) return;
                const resolved = resolveStyle(feature);
                const gType = feature?.geometry?.type;

                // Propagate _mvFeatureIndex & edit handler to MultiPoint / GeometryCollection children
                if (
                    (gType === 'MultiPoint' ||
                        gType === 'GeometryCollection') &&
                    layer instanceof leaflet.LayerGroup
                ) {
                    const bindChildren = (group: leaflet.LayerGroup) => {
                        group.eachLayer((child) => {
                            if (child instanceof leaflet.LayerGroup) {
                                bindChildren(child);
                            } else {
                                bindEditHandler(
                                    child,
                                    feature,
                                    featureIndex,
                                    layer,
                                );
                            }
                        });
                    };
                    bindChildren(layer);
                }

                // Point and MultiPoint features bind popups inside pointToLayer below
                if (gType !== 'Point' && gType !== 'MultiPoint') {
                    let anchor: leaflet.LatLng | null = null;
                    if (
                        'getBounds' in layer &&
                        typeof (layer as leaflet.Polygon).getBounds ===
                            'function'
                    ) {
                        const b = (layer as leaflet.Polygon).getBounds();
                        if (b?.isValid()) anchor = b.getCenter();
                    }
                    const handle = new GeoJsonFeatureHandle(
                        marker,
                        feature,
                        featureIndex,
                        anchor,
                        resolved,
                    );
                    if (resolved.interactive) {
                        this.addPopupHandlingEvents(layer, handle, 'mouse');
                        layer.on(
                            'contextmenu',
                            (event: leaflet.LeafletMouseEvent) => {
                                const menu = new Menu();
                                menus.addPathContextMenuItems(
                                    menu,
                                    marker,
                                    layer,
                                    event.originalEvent,
                                    this,
                                    this.settings,
                                    this.app,
                                    this.plugin,
                                );
                                menu.showAtPosition(event.originalEvent);
                            },
                        );
                    }
                    if (gType !== 'GeometryCollection') {
                        bindEditHandler(layer, feature, featureIndex);
                    }

                    if (layer instanceof leaflet.Polyline) {
                        const lines = flattenLatLngLines(layer.getLatLngs());
                        if (resolved.flow && lines.length > 0) {
                            const dec = createFlowArrowDecorator(
                                this.display.map,
                                lines,
                                resolved.flow,
                            );
                            decoratorHandles.push(dec);
                            wrapperGroup.addLayer(dec.layerGroup);
                        }
                        if (resolved.edgeLabel && lines.length > 0) {
                            const labelMarker = createEdgeLabelMarker(
                                lines[0],
                                resolved.edgeLabel,
                                resolved.edgeLabelPosition,
                                resolved.strokeColor,
                            );
                            if (labelMarker) {
                                wrapperGroup.addLayer(labelMarker);
                            }
                        }
                    }
                }
            },
            pointToLayer: (
                feature: Feature<Point, Record<string, unknown>>,
                latlng: leaflet.LatLng,
            ) => {
                const featureIndex = featureIndexMap.get(feature);
                const resolved = resolveStyle(feature);
                const pointLayer = createGeoJsonPointLayer(
                    latlng,
                    resolved,
                    this.plugin.iconFactory,
                );
                if (featureIndex !== undefined) {
                    (
                        pointLayer as leaflet.Layer & {
                            _mvFeatureIndex?: number;
                        }
                    )._mvFeatureIndex = featureIndex;
                }

                const handle = new GeoJsonFeatureHandle(
                    marker,
                    feature,
                    featureIndex ?? 0,
                    latlng,
                    resolved,
                );

                if (resolved.markerShape !== 'none' && resolved.interactive) {
                    this.addPopupHandlingEvents(
                        pointLayer,
                        handle,
                        pointLayer instanceof leaflet.Marker
                            ? 'element'
                            : 'mouse',
                    );
                    pointLayer.on(
                        'contextmenu',
                        (event: leaflet.LeafletMouseEvent) => {
                            const menu = new Menu();
                            menus.addPathContextMenuItems(
                                menu,
                                marker,
                                pointLayer,
                                event.originalEvent,
                                this,
                                this.settings,
                                this.app,
                                this.plugin,
                            );
                            menu.showAtPosition(event.originalEvent);
                        },
                    );
                }

                if (
                    resolved.markerLabel &&
                    (resolved.labelAlways ||
                        (this.state.markerLabels &&
                            this.state.markerLabels !== 'off'))
                ) {
                    const labelEl = this.parentEl.doc.win.createSpan({
                        text: resolved.markerLabel,
                    });
                    pointLayer.bindTooltip(labelEl, {
                        permanent: true,
                        direction:
                            this.state.markerLabels &&
                            this.state.markerLabels !== 'off'
                                ? this.state.markerLabels
                                : 'right',
                        className: 'mv-marker-label',
                    });
                }

                // Bind direct point edit only for standalone Point (MultiPoint binds in onEachFeature with parent group)
                if (
                    featureIndex !== undefined &&
                    feature?.geometry?.type === 'Point'
                ) {
                    bindEditHandler(pointLayer, feature, featureIndex);
                }

                if (
                    resolved.markerCluster === 'always' &&
                    resolved.markerShape !== 'none'
                ) {
                    clusteredPoints.push(pointLayer);
                    // Return an empty non-rendering placeholder to geoJsonLayer so
                    // this point only renders inside clusterGroup.
                    return leaflet.layerGroup();
                }
                return pointLayer;
            },
        });

        wrapperGroup.addLayer(geoJsonLayer);
        // Preserve getBounds() compatibility on the returned wrapper (including clusteredPoints!)
        (
            wrapperGroup as leaflet.LayerGroup & {
                getBounds?: () => leaflet.LatLngBounds;
            }
        ).getBounds = () => {
            const bounds = geoJsonLayer.getBounds();
            for (const pt of clusteredPoints) {
                if (
                    'getLatLng' in pt &&
                    typeof (pt as leaflet.Marker).getLatLng === 'function'
                ) {
                    bounds.extend((pt as leaflet.Marker).getLatLng());
                }
            }
            return bounds;
        };

        if (decoratorHandles.length > 0) {
            this.display.flowDecorators.set(marker.id, decoratorHandles);
        } else {
            this.display.flowDecorators.delete(marker.id);
        }
        if (clusteredPoints.length > 0) {
            this.display.clusteredGeoJsonMarkers.set(
                marker.id,
                clusteredPoints,
            );
        } else {
            this.display.clusteredGeoJsonMarkers.delete(marker.id);
        }

        return wrapperGroup;
    }

    /**
     * Retrieves the Leaflet layer instance owned by this container from `layer.geoLayers`.
     *
     * @param layer Logical `BaseGeoLayer`.
     * @returns Associated `leaflet.Marker` (for `FileMarker`) or `leaflet.Layer`, or `undefined` if not yet created for this container.
     */
    private getGeoLayer<T extends BaseGeoLayer>(
        layer: T,
    ): T extends FileMarker ? leaflet.Marker : leaflet.Layer {
        return layer.geoLayers.get(this.mapContainerId) as T extends FileMarker
            ? leaflet.Marker
            : leaflet.Layer;
    }

    /**
     * Drains and executes queued `postUpdateActions` once the Leaflet map
     * reports positive pixel dimensions, clearing the queue beforehand to guard
     * against recursive triggers (e.g. `autoFitMapToMarkers` firing `moveend`).
     */
    private doPostUpdateActions() {
        const mapSize = this.display?.map?.getSize();
        if (
            mapSize &&
            mapSize.x > 0 &&
            mapSize.y > 0 &&
            this.postUpdateActions.length > 0
        ) {
            // We clear the list of actions before running them because the action themselves may recursively trigger this method
            // (e.g. an auto-fit causes zoom and pan events).
            const actions = this.postUpdateActions;
            this.postUpdateActions = [];
            for (const action of actions) {
                action();
            }
        }
    }

    /**
     * Unique numeric identifier assigned to this `MapContainer`, used as the key
     * in `BaseGeoLayer.geoLayers`.
     *
     * @returns Monotonically assigned container ID.
     */
    get containerId() {
        return this.mapContainerId;
    }

    /**
     * Appends an Obsidian-styled indeterminate progress bar overlay to `mapDiv`
     * while the global `layerCache` is still initializing.
     */
    private createLoadAnimationDiv() {
        if (this.display.loadAnimationDiv) return;
        if (this.plugin.layerCache) return;

        // Imitating the Obsidian load indicator
        this.display.loadAnimationDiv =
            this.display.mapDiv.createDiv('mv-load-bar');
        const bar = this.display.loadAnimationDiv.createDiv(
            'progress-bar-indicator',
        );
        bar.createDiv('progress-bar-line');
        bar.createDiv('progress-bar-subline').addClass('mv-hidden');
        bar.createDiv('progress-bar-subline').addClass('mod-increase');
        bar.createDiv('progress-bar-subline').addClass('mod-decrease');
    }
}
