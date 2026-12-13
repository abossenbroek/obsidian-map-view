/**
 * @module mapContainer
 *
 * Pure-WebGL v7.0 map controller (`MapContainer`) shared across all Map View
 * surfaces (`MainMapView`, `MiniMapView`, `BasesMapView`, `EmbeddedMap`, and
 * `MapPreviewPopup`).
 *
 * Composes {@link MapEngine} (MapLibre GL JS v5 + {@link WebGLContextPool}),
 * {@link GeoJsonGpuLayer}, {@link MarkerClusterGpuLayer},
 * {@link InteractionController}, {@link MapDrawController}, and Obsidian-native
 * HUD controls with zero legacy DOM tile-renderer dependencies.
 *
 * @remarks
 * Critical behavioral invariants:
 * - **Lazy-Iterator Materialization in `updateMapLayers()`**: incoming `Iterable<BaseGeoLayer>`
 *   arguments are materialized via `Array.from(newLayers)` BEFORE `this.display.layers.clear()`,
 *   because callers such as `MapViewPlugin.updateMarkersWithRelationToFile` pass lazy
 *   `combineIterables()` iterators backed directly by `this.display.layers.layers` (clearing
 *   first would truncate the iterator and wipe existing markers).
 * - **Dynamic `resolveSourceOfflineOnly()`**: PMTiles basemaps default to `offlineOnly: true`
 *   (`source.offlineOnly ?? true`) unless explicitly disabled, while raster and remote
 *   `vector-style` sources default to `false`; the active flag is tracked dynamically in
 *   `activeOfflineOnly`, read by `MapEngine`'s `transformRequest` closure, and synced via
 *   `engine.setOfflineOnly()` on every basemap switch.
 * - **CORS-Free Initial `vector-style` Hydration**: `createMap()` skips synchronous
 *   `initialBasemap` construction for online `vector-style` sources so MapLibre never issues
 *   a browser CORS `fetch()` against the raw style URL; instead `applyBasemapForState()`
 *   hydrates the style asynchronously via `resolvePersistentBasemapBundle` (`Obsidian.requestUrl`),
 *   guarded by monotonic `basemapRequestSeq` against out-of-order responses.
 * - **Async-Race & Popout-Document Safe `onClose()`**: invalidates all in-flight async basemap
 *   and cluster-click continuations (`basemapRequestSeq++`, `clusterClickSeq++`), resolves any
 *   pending `mapReadyPromise`, clears `hoverCloseTimer` on its originating `hoverCloseTimerWin`,
 *   detaches `touchmove` from the exact `touchMoveDoc` popout document, tears down popups,
 *   pickers, controllers, and the WebGL stack in dependency order, and releases the ref-counted
 *   `mv-offline://` protocol lease.
 */

import {
    createPopper,
    type Instance as PopperInstance,
    type VirtualElement,
} from '@popperjs/core';
import type { Feature, GeoJSON, Geometry, Point, Position } from 'geojson';
import type { IControl } from 'maplibre-gl';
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
import { BaseGeoLayer } from 'src/baseGeoLayer';
import type { ClusterPickerItem } from 'src/cartography/clusterPickerTypes';
import { extractFovSpecFromProperties } from 'src/cartography/fovGeometry';
import {
    clampNumber,
    extractLinePositions,
} from 'src/cartography/geojsonStyleResolver';
import {
    buildCartographicLegendEntries,
    buildLayerFileSummaries,
    type LayerFileSummary,
} from 'src/cartography/layerSummary';
import * as consts from 'src/consts';
import { logDebug, logError, logWarn } from 'src/debugLog';
import {
    type DrawShapeMode,
    type EditableGeometry,
    MapDrawController,
} from 'src/edit/mapDrawController';
import {
    GeoJsonGpuLayer,
    type GeoJsonGpuInput,
    type GeoJsonGpuStyleOverride,
} from 'src/engine/geojsonGpuLayer';
import {
    CORRIDOR_STALL_TIMEOUT_MS,
    type CorridorPoint,
    SafeCorridorTracker,
} from 'src/engine/hoverCorridor';
import {
    type ClusterHoverPreview,
    createMapVirtualAnchor,
    type HitTarget,
    InteractionController,
    type InteractionEventMeta,
} from 'src/engine/interactionController';
import {
    type BasemapLayerBundle,
    type CameraAnimationOptions,
    type EngineFitBoundsOptions,
    MapEngine,
} from 'src/engine/mapEngine';
import {
    MvBasemapQuickSwitcherControl,
    MvFullscreenControl,
    MvScaleBarControl,
    MvZoomCompassControl,
} from 'src/engine/mapHudControls';
import {
    type GpuClusterPickerItem,
    type GpuLinkEdgeInput,
    type GpuMarkerInput,
    type GpuPinDropState,
    type GpuRouteInput,
    MarkerClusterGpuLayer,
    ROUTING_ORIGIN_PIN_ID,
    SEARCH_RESULT_PIN_ID,
} from 'src/engine/markerClusterGpuLayer';
import { addEdgesToMarkers, FileMarker, moveFileMarker } from 'src/fileMarker';
import { FloatingMarker } from 'src/floatingMarker';
import { FloatingPath } from 'src/floatingPath';
import {
    geoLatLng,
    GeoLatLng,
    GeoLatLngBounds,
    type LatLngBoundsInput,
    type LatLngInput,
    type LatLngLike,
} from 'src/geo/latLng';
import type { VectorPathStyle } from 'src/geo/pathStyle';
import {
    appendFeatureToGeoJsonFile,
    computeGeoJsonBounds,
    createGeoJsonInFile,
    editGeoJson,
    extractFirstFiniteGeoJsonCoord,
    GeoJsonFeatureHandle,
    GeoJsonLayer,
    hasRenderableFiniteGeometry,
    normalizeToFeatureCollection,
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
import { toPinSpriteSpec } from 'src/markerIcons';
import { getMarkerFromUser } from 'src/markerSelectDialog';
import * as menus from 'src/menus';
import {
    acquireOfflineProtocol,
    registerOfflineTileSource,
    releaseOfflineProtocol,
} from 'src/offline/offlineProtocol';
import { PinDropController } from 'src/pinDropController';
import { Query } from 'src/query';
import {
    getAccuracyVisualStyle,
    isSame,
    type RealTimeLocation,
    registerToLocationUpdates,
    unregisterLocationUpdates,
} from 'src/realTimeLocation';
import type { RoutingResult } from 'src/routing';
import {
    DEFAULT_SETTINGS,
    getMapSourceType,
    getTileSubdomains,
    type OpenBehavior,
    type PluginSettings,
    type TileSource,
} from 'src/settings';
import * as utils from 'src/utils';
import {
    registerLocalGlyphRootTemplate,
    registerPMTilesArchive,
} from 'src/vector/pmtilesSource';
import {
    buildPersistentBasemapBundle,
    createOfflineTransformRequest,
    resolvePersistentBasemapBundle,
} from 'src/vector/vectorStyleBuilder';
import { getSharedWebGLContextPool } from 'src/vector/webglPool';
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
import ClusterPickerPopup from './components/ClusterPickerPopup.svelte';
import MarkerPopup from './components/MarkerPopup.svelte';

type VaultWithConfig = Vault & { getConfig?: (key: string) => unknown };
type WorkspaceLeafWithParent = WorkspaceLeaf & { parent?: unknown };

const NOTE_FOV_VIRTUAL_LAYER_ID = '__mv-note-fovs__';
const HOVER_POPUP_CLOSE_DELAY_MS = 380;
const AREA_STEAL_DWELL_MS = 280;
const AREA_SWITCH_DWELL_MS = 200;
const AREA_OPEN_INTENT_MS = 110;

type HoverPriority = 'point' | 'area';

interface MarkerPopupComponentApi {
    setPinned?: (pinned: boolean) => void;
}

interface HoverPopupOptions {
    anchorPoint?: CorridorPoint | null;
    priority?: HoverPriority | null;
    targetKey?: string | null;
}

/**
 * Per-view UI and behavior configuration supplied when instantiating a {@link MapContainer}.
 * Controls which HUD controls are mounted and how auto-zoom, animations, and pooling behave.
 */
export type ViewSettings = {
    /** Show the collapse/minimize button on the top control bar. */
    showMinimizeButton: boolean;
    /** Show Zoom / Compass / 2D-3D tilt controls when the map is unlocked. */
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
    /** Show edit-mode toggle and GPU draw/edit tools. */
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
    /** Explicit flag indicating an embedded map surface eligible for WebGL pool lazy mounting. */
    embedded?: boolean;
    /**
     * Override the global `autoZoom` setting for this view.
     * Unlike the global option, view-level `autoZoom` also re-fits on `setState`
     * transitions such as opening a new view or switching notes.
     */
    autoZoom?: boolean;
    /** When `true`, `autoFitMapToMarkers` resets to `defaultState` if zero markers match. */
    emptyFitRevertsToDefault?: boolean;
    /** Disable smooth pan/zoom animations (used by hover previews). */
    skipAnimations?: boolean;
};

/**
 * Live DOM elements, Pure-WebGL engine handles, HUD controls, and active overlays
 * owned by a {@link MapContainer} instance.
 */
export class MapContainerDisplay {
    /** Main HTML container element holding the entire view (map and controls). */
    public viewDiv: HTMLDivElement | null = null;
    /** HTML element hosting the MapLibre GL WebGL canvas. */
    public mapDiv: HTMLDivElement | null = null;
    /** Indeterminate loading progress bar overlay shown during initial vault indexing. */
    public loadAnimationDiv: HTMLDivElement | null = null;
    /** Managed popover element hosting `MarkerPopup.svelte`. */
    public popupDiv: HTMLDivElement | null = null;
    /** Active Popper.js v2 instance anchoring `popupDiv` to a virtual map coordinate. */
    public popperInstance: PopperInstance | null = null;
    /** Currently active logical layer shown in `MarkerPopup.svelte`. */
    public popupLayer: BaseGeoLayer | null = null;
    /** Unmount callback for the active `MarkerPopup.svelte` component. */
    public popupElementUnmount: (() => void) | null = null;
    /** Sole Pure-WebGL MapLibre GL v5 engine host. */
    public engine: MapEngine | null = null;
    /** Alias to {@link engine} for `ViewControlsPanel` and viewport-source callers. */
    public map: MapEngine | null = null;
    /** Batched GPU GeoJSON/GPX/KML/FOV overlay controller. */
    public geojsonGpu: GeoJsonGpuLayer | null = null;
    /** Batched GPU marker, Supercluster donut, link, route, GPS, and PinDrop layer. */
    public markersGpu: MarkerClusterGpuLayer | null = null;
    /** Pure-WebGL rAF-coalesced hit-testing, hover tooltip, and keyboard controller. */
    public interaction: InteractionController | null = null;
    /** Pure-WebGL interactive shape drawing, vertex editing, and marker dragging controller. */
    public drawController: MapDrawController | null = null;
    /** Managed overlay host element for the interactive stacked-cluster picker. */
    public clusterPickerEl: HTMLDivElement | null = null;
    /** Active Popper.js v2 instance anchoring `clusterPickerEl`. */
    public clusterPickerPopper: PopperInstance | null = null;
    /** Unmount callback for the active `ClusterPickerPopup.svelte` component. */
    public clusterPickerUnmount: (() => void) | null = null;
    /** Document `Escape` keydown listener teardown callback for the active cluster picker. */
    public clusterPickerKeydownCleanup: (() => void) | null = null;
    /** Highlighted layer active before opening the cluster picker (restored on dismiss). */
    public clusterPickerPriorHighlight: BaseGeoLayer | null = null;
    /** Floating collapsible cartographic legend control. */
    public legendControl: LegendControl | null = null;
    /** Filtered layers currently active on this map container. */
    public layers: LayerCache = new LayerCache();
    /** Top `ViewControls` toolbar panel host. */
    public controls: ViewControls | null = null;
    /** Alias to {@link controls} for callers referencing `display.viewControls`. */
    public viewControls: ViewControls | null = null;
    /** Zoom, live rotating compass, and 2D/3D tilt HUD control. */
    public zoomCompassControl: MvZoomCompassControl | null = null;
    /** Native Fullscreen API HUD control. */
    public fullscreenControl: MvFullscreenControl | null = null;
    /** Dynamic metric/imperial scale bar HUD control. */
    public scaleBarControl: MvScaleBarControl | null = null;
    /** Glassmorphic 1-click Basemap Quick-Switcher + Hybrid opacity HUD control. */
    public basemapSwitcherControl: MvBasemapQuickSwitcherControl | null = null;
    /** Map search toolbar control. */
    public searchControls: SearchControl | null = null;
    /** Routing toolbar control. */
    public routingControls: RoutingControl | null = null;
    /** Real-time geolocation centering toolbar control. */
    public realTimeControls: RealTimeControl | null = null;
    /** One-tap GPS pin-drop toolbar control. */
    public gpsPinControl: GpsPinDropControl | null = null;
    /** Thumb / crosshair pan-and-drop pin toolbar control. */
    public thumbPinControl: ThumbPinDropControl | null = null;
    /** Edit Mode toggle toolbar control. */
    public editControl: EditControl | null = null;
    /** "Add from file..." toolbar control mounted while Edit Mode is active. */
    public addFileControl: AddFileControl | null = null;
    /** Map lock toggle toolbar control. */
    public lockControl: LockControl | null = null;
    /** Active temporary search-result floating marker descriptor, if any. */
    public searchResult: FloatingMarker | null = null;
    /** Currently highlighted logical layer, if any. */
    public highlight: BaseGeoLayer | null = null;
    /** Active routing origin floating marker descriptor, if any. */
    public routingSource: FloatingMarker | null = null;
    /** Currently displayed calculated route `FloatingPath` overlays. */
    public calculatedRoutes: FloatingPath[] = [];
}

/**
 * Coerce any `GeoLatLng` or `LatLngLike` coordinate into a fresh {@link GeoLatLng}.
 *
 * @param input Coordinate instance or `{ lat, lng, alt? }` object.
 * @returns Validated {@link GeoLatLng} copy.
 */
function toGeoLatLng(input: LatLngInput): GeoLatLng {
    return input instanceof GeoLatLng ? input.clone() : GeoLatLng.from(input);
}

/**
 * Realm-safe guard for `MouseEvent`-like objects (including events originating
 * from Obsidian popout windows where `ev instanceof window.MouseEvent` is `false`).
 *
 * @param ev Candidate DOM or synthetic event object.
 * @returns `true` if `ev` exposes numeric `clientX` and `clientY` coordinates.
 */
function isMouseEventLike(ev: unknown): ev is MouseEvent {
    return Boolean(
        ev &&
        typeof ev === 'object' &&
        typeof (ev as MouseEvent).clientX === 'number' &&
        typeof (ev as MouseEvent).clientY === 'number',
    );
}

type GeoJsonGpuLayerCompat = GeoJsonGpuLayer & {
    setHighlightByFeature?: (
        layerId: string | null,
        featureIndex?: number,
    ) => void;
    setLabelTheme?: (theme: 'light' | 'dark') => void;
};

/**
 * Extract the parent folder path of a vault file for subtitle display.
 *
 * @param filePath Vault-relative file path.
 * @returns Parent folder substring, or `undefined` for vault-root files.
 */
function extractParentFolder(filePath: string | undefined): string | undefined {
    if (!filePath) return undefined;
    const lastSlash = filePath.lastIndexOf('/');
    return lastSlash > 0 ? filePath.slice(0, lastSlash) : undefined;
}

/**
 * Check whether a GeoJSON geometry type is directly editable by {@link MapDrawController}.
 *
 * @param geom Candidate GeoJSON geometry.
 * @returns `true` if `geom` is a `Point`, `LineString`, or `Polygon`.
 */
function isEditableGeometry(
    geom: Geometry | null | undefined,
): geom is EditableGeometry {
    return (
        geom?.type === 'Point' ||
        geom?.type === 'LineString' ||
        geom?.type === 'Polygon'
    );
}

/**
 * Extract one or more {@link GpuRouteInput} polylines from a {@link FloatingPath}.
 *
 * @param floatingPath Calculated route descriptor carrying a normalized `FeatureCollection`.
 * @param routeIdPrefix Unique ID prefix assigned to this route.
 * @returns Array of renderable GPU route polylines.
 */
function buildGpuRoutesFromFloatingPath(
    floatingPath: FloatingPath,
    routeIdPrefix: string,
): GpuRouteInput[] {
    const routes: GpuRouteInput[] = [];
    const style = floatingPath.pathOptions ?? consts.ROUTING_PATH_OPTIONS;
    const color = style.color || consts.ROUTING_PATH_OPTIONS.color || '#2563eb';
    const width =
        typeof style.weight === 'number' && Number.isFinite(style.weight)
            ? style.weight
            : (consts.ROUTING_PATH_OPTIONS.weight ?? 5);
    const opacity =
        typeof style.opacity === 'number' && Number.isFinite(style.opacity)
            ? style.opacity
            : 0.85;
    const label = floatingPath.routingResult
        ? `Route (${floatingPath.routingResult.profileUsed})`
        : floatingPath.header || 'Route';

    const pushLine = (positions: Position[], idx: number) => {
        const coords: GeoLatLng[] = [];
        for (const pos of positions) {
            if (
                Array.isArray(pos) &&
                pos.length >= 2 &&
                Number.isFinite(pos[0]) &&
                Number.isFinite(pos[1])
            ) {
                coords.push(new GeoLatLng(pos[1], pos[0]));
            }
        }
        if (coords.length >= 2) {
            routes.push({
                id: `${routeIdPrefix}-${idx}`,
                coordinates: coords,
                color,
                width,
                opacity,
                label,
            });
        }
    };

    const fc = normalizeToFeatureCollection(floatingPath.geojson);
    let lineIdx = 0;
    for (const feature of fc.features) {
        const geom = feature?.geometry;
        if (!geom) continue;
        if (geom.type === 'LineString') {
            pushLine(geom.coordinates, lineIdx++);
        } else if (geom.type === 'MultiLineString') {
            for (const part of geom.coordinates) {
                pushLine(part, lineIdx++);
            }
        }
    }
    if (routes.length === 0) {
        const fallbackPositions = extractLinePositions(floatingPath.geojson);
        if (fallbackPositions.length >= 2) {
            pushLine(fallbackPositions, 0);
        }
    }
    return routes;
}

/**
 * Self-contained Pure-WebGL map controller mounted inside an arbitrary `HTMLElement`.
 *
 * Separates logical `state` ({@link MapState}) from live WebGL/DOM objects ({@link display}),
 * coordinates concurrency guards (`freezeMap`, `ongoingChanges`) during user
 * interactions, and registers itself with {@link MapViewPlugin} for incremental vault updates.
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
     * Current logical state of the map, kept separate from live WebGL display
     * objects. Should only be replaced inside `updateMarkersToState` or
     * `updateStateAfterMapChange`.
     */
    public state: MapState;
    /** Sole Pure-WebGL MapLibre GL v5 engine host owned by this container. */
    public engine: MapEngine | null = null;
    /** Batched GPU GeoJSON/GPX/KML/FOV overlay controller owned by this container. */
    public geojsonGpu: GeoJsonGpuLayer | null = null;
    /** Batched GPU marker, Supercluster, link, route, GPS, and PinDrop layer. */
    public markersGpu: MarkerClusterGpuLayer | null = null;
    /** Pure-WebGL hit-testing, cursor, hover tooltip, and keyboard shortcut controller. */
    public interaction: InteractionController | null = null;
    /** Pure-WebGL interactive draw, vertex-editing, and marker-dragging controller. */
    public drawController: MapDrawController | null = null;
    /** Live DOM elements, WebGL engine instances, HUD controls, and active overlays. */
    public display: MapContainerDisplay = new MapContainerDisplay();
    /**
     * Queue of one-shot callbacks executed once the map has finished updating and
     * reports a non-zero pixel size. Drained and cleared by `doPostUpdateActions`.
     */
    public postUpdateActions: (() => void)[] = [];
    /** Reference count of in-flight pan/zoom interactions suppressing competing state writes. */
    public ongoingChanges = 0;
    /** When `true`, suppresses programmatic `setView` / marker updates while syncing user-driven map movement. */
    public freezeMap: boolean = false;
    private plugin: MapViewPlugin;
    /** Baseline fallback state initialized from plugin settings or overridden by an embedded view. */
    public defaultState: MapState;
    /** Most recent real-time GPS reading rendered on this map, or `null` if unavailable. */
    public lastRealTimeLocation: RealTimeLocation | null = null;
    private lastPaneLeaf: WorkspaceLeaf | null = null;
    private lastTabLeaf: WorkspaceLeaf | null = null;
    private _isOpen: boolean = false;
    private mapContainerId: number;
    private static staticMaxMapContainerId: number = 0;
    /** On an embedded map view, the note file containing this embed (used by listMode pin-drop). */
    public sourceFile: TFile | null = null;
    /** Optional heading scoping an embedded listMode map. */
    public sourceHeading: string | null = null;
    /** Controller for GPS & thumb pin dropping with zoom-scale accuracy rings. */
    public pinDropController: PinDropController | null = null;
    /** On an embedded map view, set by the parent view so the Save button can persist changes. */
    public updateCodeBlockCallback?: () => Promise<void>;
    /** On an embedded map view, set by the parent view to sync from Map View. */
    public updateCodeBlockFromMapViewCallback?: () => Promise<void>;
    /** On a Bases map view, invoked to persist user-led camera changes into `.base` config. */
    public onStateChangedByUserCallback?: (newState: MapState) => void;

    private inDragMode = false;
    private awaitingFeaturePickForEdit = false;
    private touchMoveListener: ((ev: TouchEvent) => void) | null = null;
    private touchMoveDoc: Document | null = null;
    private cssChangeEventRef: EventRef | null = null;
    private offlineProtocolAcquired = false;
    private activeOfflineOnly = false;
    private hybridOverlayOpacity = 0.9;
    private animatedFlowEnabled = false;
    private activeBasemapKey = '';
    private basemapRequestSeq = 0;
    private clusterClickSeq = 0;
    private routeSeq = 0;
    private popupPinned = false;
    private popupComponent: MarkerPopupComponentApi | null = null;
    private isPointerOverPopup = false;
    private hoverCloseTimer: number | null = null;
    private hoverCloseTimerWin: Window | null = null;
    private corridorStallTimer: number | null = null;
    private corridorStallTimerWin: Window | null = null;
    private areaHoverIntentTimer: number | null = null;
    private areaHoverIntentTimerWin: Window | null = null;
    private pendingAreaIntentKey: string | null = null;
    private pendingAreaIntentCoord: GeoLatLng | null = null;
    private pendingAreaIntentAnchor: CorridorPoint | null = null;
    private readonly corridorTracker = new SafeCorridorTracker();
    private popupHoverPriority: HoverPriority | null = null;
    private popupHoverTargetKey: string | null = null;
    private lastHoverTarget: HitTarget = {
        kind: 'none',
        coord: geoLatLng(0, 0),
    };
    private lastHoverMeta: InteractionEventMeta | undefined = undefined;
    private popupMouseEnterListener: (() => void) | null = null;
    private popupMouseLeaveListener: (() => void) | null = null;
    private popupPointerMoveListener: ((ev: PointerEvent) => void) | null =
        null;
    private popupPointerMoveEl: HTMLElement | null = null;
    private mapReadyPromise: Promise<void> | null = null;
    private resolveMapReady: (() => void) | null = null;
    private readonly layerVisibilityOverrides = new Map<string, boolean>();
    private readonly layerStyleOverrides = new Map<
        string,
        GeoJsonGpuStyleOverride
    >();
    private layerOrderOverride: string[] = [];
    private editDrawAccentColor: string = '#d9480f';
    private editSnapDistancePx: number = 12;

    /**
     * Constructs a new `MapContainer`, assigns a unique monotonically increasing
     * `containerId`, registers with `MapViewPlugin`, and subscribes to Obsidian
     * `css-change` events so theme switches update the WebGL basemap and sprites automatically.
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
        this.mapContainerId = MapContainer.staticMaxMapContainerId++;
        this.defaultState = mergeStates(
            DEFAULT_SETTINGS.defaultState,
            this.settings.defaultState,
        );
        this.state = cloneMapState(this.defaultState);
        this.parentEl = parentEl;
        this.display.layers = new LayerCache(
            undefined,
            this.settings.excludedGeoJsonPaths,
        );

        this.cssChangeEventRef = this.app.workspace.on('css-change', () => {
            this.onMapModeChange();
        });
    }

    /**
     * Returns whether this `MapContainer` is currently open and mounted.
     *
     * @returns `true` while open; `false` before `onOpen()` or after `onClose()`.
     */
    public get isOpen(): boolean {
        return this._isOpen;
    }

    /**
     * Unique numeric identifier assigned to this `MapContainer`.
     *
     * @returns Monotonically assigned container ID.
     */
    public get containerId(): number {
        return this.mapContainerId;
    }

    /**
     * Returns the current logical `MapState` for this container.
     *
     * @returns Current `MapState` instance.
     */
    public getState(): MapState {
        return this.state;
    }

    /**
     * Applies a partial `MapState` update asynchronously and resolves with the merged state.
     *
     * @param state Partial state fields to merge onto `this.state`.
     * @param forceUpdate When `true`, forces an update even when `state` is empty.
     * @returns Promise resolving to the updated `MapState`, or `null` when skipped or unavailable.
     */
    public async setState(
        state: Partial<MapState>,
        forceUpdate: boolean = false,
    ): Promise<MapState | null> {
        return this.highLevelSetViewStateAsync(state, forceUpdate);
    }

    /**
     * Resolves once the underlying {@link MapEngine} has initialized its initial style
     * (or immediately when already ready or closed).
     *
     * @returns Promise resolving when the WebGL map is ready.
     */
    public waitForMapReady(): Promise<void> {
        return this.mapReadyPromise ?? Promise.resolve();
    }

    /**
     * Copies an `obsidian://mapview?do=open&...` deep link representing the
     * current map state to the system clipboard and displays a confirmation notice.
     */
    public copyStateUrl(): void {
        const params = stateToUrl(this.state);
        const url = `obsidian://mapview?do=open&${params}`;
        void navigator.clipboard.writeText(url);
        new Notice('Copied state URL to clipboard');
    }

    /**
     * Copies a fenced ```` ```mapview ```` code block representing the current
     * map state to the system clipboard and displays a confirmation notice.
     */
    public copyCodeBlock(): void {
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
    public getMarkers(): LayerCache {
        return this.display.layers;
    }

    /**
     * Determines whether basemaps and GPU UI sprites should use dark mode based on
     * explicit settings or Obsidian's vault theme (popout-window safe).
     *
     * @param settings Plugin settings providing `chosenMapMode` (defaults to `this.settings`).
     * @returns `true` if dark mode is active; `false` otherwise.
     */
    public isDarkMode(settings: PluginSettings = this.settings): boolean {
        if (settings.chosenMapMode === 'dark') return true;
        if (settings.chosenMapMode === 'light') return false;

        const theme = (this.app.vault as VaultWithConfig).getConfig?.('theme');
        if (theme === 'obsidian') return true;
        if (theme === 'moonstone') return false;
        if (theme === 'system') {
            const body = this.getOwnerDocument()?.body;
            return body ? !body.classList.contains('theme-light') : false;
        }
        return false;
    }

    /**
     * Returns the current geographic center of the viewport.
     *
     * @returns Current {@link GeoLatLng} center (falls back to `state.mapCenter` or `defaultState.mapCenter`).
     */
    public getMapCenter(): GeoLatLng {
        if (this.engine) {
            return this.engine.getCenter();
        }
        return (
            this.state?.mapCenter?.clone() ??
            this.defaultState?.mapCenter?.clone() ??
            new GeoLatLng(0, 0)
        );
    }

    /**
     * Returns the current canonical 256 px zoom level.
     *
     * @returns Canonical 256 px zoom level.
     */
    public getMapZoom(): number {
        if (this.engine) {
            return this.engine.getZoom();
        }
        return this.state?.mapZoom ?? this.defaultState?.mapZoom ?? 2;
    }

    /**
     * Returns the current geographic viewport bounds, or `null` when unavailable.
     *
     * @returns Valid {@link GeoLatLngBounds}, or `null` when the engine is closed or uninitialized.
     */
    public getBounds(): GeoLatLngBounds | null {
        if (!this.engine) return null;
        const bounds = this.engine.getBounds();
        return bounds.isValid() ? bounds : null;
    }

    /**
     * Moves the camera to `center` and optional canonical 256 px `zoom`.
     *
     * @param center Target WGS84 coordinate.
     * @param zoom Optional canonical 256 px zoom level (preserves current zoom when omitted).
     * @param opts Optional camera animation settings.
     */
    public setView(
        center: LatLngLike,
        zoom?: number,
        opts?: CameraAnimationOptions,
    ): void {
        if (!this.engine) return;
        const targetZoom =
            typeof zoom === 'number' && Number.isFinite(zoom)
                ? zoom
                : this.engine.getZoom();
        this.engine.setView(center, targetZoom, opts);
    }

    /**
     * Fits the camera viewport to enclose `bounds`.
     *
     * @param bounds Geographic bounding box to frame.
     * @param opts Optional padding, max canonical zoom, and animation controls.
     */
    public fitBounds(
        bounds: GeoLatLngBounds | LatLngBoundsInput,
        opts?: EngineFitBoundsOptions,
    ): void {
        if (!this.engine) return;
        this.engine.fitBounds(bounds, opts);
    }

    /**
     * Notifies the WebGL engine to recalculate viewport dimensions after layout changes.
     */
    public resize(): void {
        if (!this._isOpen || !this.engine) return;
        this.engine.resize();
        this.doPostUpdateActions();
    }

    /**
     * Mounts the DOM shell, acquires the `mv-offline://` protocol lease, instantiates
     * the Pure-WebGL `MapEngine` stack and HUD controls, subscribes to real-time GPS
     * updates when enabled, and prepares the Popper v2 popup host.
     *
     * @returns Promise resolving once the WebGL engine and controls have initialized.
     */
    public async onOpen(): Promise<void> {
        const startTime = this.settings.debug ? performance.now() : 0;
        this._isOpen = true;
        this.state = cloneMapState(this.defaultState);
        this.display.layers.setExcludedGeoJsonPaths(
            this.settings.excludedGeoJsonPaths,
        );

        if (!this.offlineProtocolAcquired) {
            acquireOfflineProtocol();
            this.offlineProtocolAcquired = true;
        }

        logDebug('map:open', 'MapContainer.onOpen started (Pure-WebGL v7.0)', {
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
            this.display.viewControls = this.display.controls;
            this.display.controls.createControls();
        }
        this.parentEl.addClass('mv-map-parent');
        this.display.mapDiv = this.display.viewDiv.createDiv({ cls: 'map' });

        // Keep mobile touch panning inside the map container without triggering Obsidian swipe-back
        const ownerDoc = this.getOwnerDocument();
        this.touchMoveDoc = ownerDoc;
        this.touchMoveListener = (ev: TouchEvent) => {
            const mapDiv = this.display.mapDiv;
            if (!mapDiv) return;
            const targetNode = ev.target as Node;
            const isEventOnMap =
                ev.target === mapDiv || mapDiv.contains(targetNode);
            if (isEventOnMap) ev.stopPropagation();
        };
        ownerDoc.addEventListener('touchmove', this.touchMoveListener);

        await this.createMap();
        if (!this._isOpen || !this.engine) return;

        if (this.settings.supportRealTimeGeolocation) {
            registerToLocationUpdates(this.app, this.settings, this);
        }

        this.initPopupHost();

        logDebug('map:open', 'MapContainer.onOpen complete', {
            containerId: this.mapContainerId,
            elapsedMs: this.settings.debug
                ? Number((performance.now() - startTime).toFixed(1))
                : undefined,
        });
    }

    /**
     * Responds to Obsidian theme (`css-change`) or Map View light/dark mode toggles.
     * Updates GPU cluster/label dark styling and swaps the basemap in place below
     * `mv-overlay-anchor` with zero flicker and zero context destruction.
     */
    public onMapModeChange(): void {
        if (!this._isOpen || !this.engine) return;
        const isDark = this.isDarkMode(this.settings);
        this.markersGpu?.setDarkMode(isDark);
        (
            this.display.geojsonGpu as GeoJsonGpuLayerCompat | null
        )?.setLabelTheme?.(isDark ? 'dark' : 'light');
        this.activeBasemapKey = '';
        void this.applyBasemapForState(this.state, true);
    }

    /**
     * Tears down all container-owned resources with zero leaks and full async-race
     * and popout-window safety.
     *
     * @remarks
     * Teardown ordering and race invariants:
     * 1. Marks `_isOpen = false` and increments `basemapRequestSeq` and `clusterClickSeq`
     *    so any in-flight async basemap fetch (`applyBasemapForState`) or cluster inspection
     *    (`handleClusterClick`) discards its result upon resumption.
     * 2. Clears any pending hover-popup close timer on the exact `hoverCloseTimerWin`
     *    window realm that scheduled it, and resolves any pending `mapReadyPromise` so
     *    callers awaiting {@link waitForMapReady} never hang indefinitely.
     * 3. Detaches the workspace `css-change` ref and removes the `touchmove` listener
     *    from `touchMoveDoc` (the exact popout/main `Document` where it was attached on
     *    {@link onOpen}, even if `parentEl` has already moved or detached).
     * 4. Closes `ClusterPickerPopup` and `MarkerPopup`, destroys `PinDropController`,
     *    disposes HUD controls, `MapDrawController`, `InteractionController`,
     *    `MarkerClusterGpuLayer`, `GeoJsonGpuLayer`, and `MapEngine`, removes `viewDiv`,
     *    unregisters live GPS updates, and releases the `mv-offline://` protocol lease.
     */
    public onClose(): void {
        this._isOpen = false;
        this.basemapRequestSeq++;
        this.clusterClickSeq++;
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();
        this.resolvePendingMapReady();

        if (this.cssChangeEventRef) {
            this.app.workspace.offref(this.cssChangeEventRef);
            this.cssChangeEventRef = null;
        }
        if (this.touchMoveListener) {
            const doc = this.touchMoveDoc ?? this.getOwnerDocument();
            doc.removeEventListener('touchmove', this.touchMoveListener);
            this.touchMoveListener = null;
            this.touchMoveDoc = null;
        }

        this.closeClusterPicker();
        this.closeMarkerPopup(true);
        this.destroyPopupHost();

        this.pinDropController?.destroy();
        this.pinDropController = null;

        this.teardownEngineStack();

        this.display.controls?.destroy();
        this.display.controls = null;
        this.display.viewControls = null;

        this.display.layers.clear();
        this.display.calculatedRoutes = [];
        this.display.searchResult = null;
        this.display.routingSource = null;
        this.display.highlight = null;

        if (this.display.viewDiv) {
            this.display.viewDiv.remove();
            this.display.viewDiv = null;
        }
        this.display.mapDiv = null;
        this.display.popupDiv = null;
        this.display.loadAnimationDiv = null;

        unregisterLocationUpdates(this);

        if (this.offlineProtocolAcquired) {
            releaseOfflineProtocol();
            this.offlineProtocolAcquired = false;
        }
    }

    /**
     * Applies `state` directly to the basemap, GPU layers, camera, lock state,
     * GPU draw toolbar, and UI controls without pushing onto Obsidian's navigation history.
     *
     * @param state Target `MapState` merged onto `this.state`.
     * @param _updateControls Reserved flag (controls are always synced when present).
     * @param considerAutoFit When `true`, honors global/view `autoZoom` in addition to `state.autoFit`.
     * @param freezeMap When `true`, skips marker/camera updates while echoing user gestures.
     * @returns Promise resolving once layers, optional auto-fit, and controls have synced.
     */
    public async internalSetViewState(
        state: MapState,
        _updateControls: boolean = false,
        considerAutoFit: boolean = false,
        freezeMap: boolean = false,
    ): Promise<void> {
        if (!this._isOpen || !this.engine || !state) return;
        const newState = mergeStates(this.state, state);
        void this.applyBasemapForState(newState, false);

        if (!freezeMap && !this.freezeMap && this.ongoingChanges <= 0) {
            const willAutoFit =
                Boolean(state.autoFit) ||
                (considerAutoFit &&
                    Boolean(
                        this.settings.autoZoom || this.viewSettings.autoZoom,
                    ));
            await this.updateMarkersToState(newState, false, willAutoFit);
            if (!this._isOpen || !this.engine) return;
            if (willAutoFit) {
                await this.autoFitMapToMarkers();
                if (!this._isOpen || !this.engine) return;
            }
            this.applyLock();
        } else {
            this.state = cloneMapState(newState);
        }

        if (!this._isOpen || !this.engine) return;
        this.syncEditModeUi(Boolean(newState.editMode));
        this.display.controls?.updateControlsToState();
        this.display.lockControl?.updateFromState(Boolean(newState.lock));
        this.display.editControl?.updateFromState(Boolean(newState.editMode));
        this.display.basemapSwitcherControl?.setActiveIndex(
            newState.chosenMapSource ?? 0,
        );
    }

    /**
     * Merges `partialState` into the current state and triggers an update.
     * Overridden by `BaseMapView` to route through `WorkspaceLeaf.setViewState`.
     *
     * @param partialState Partial state fields to apply.
     * @param forceUpdate When `true`, runs an update even if `partialState` has no keys.
     * @returns Merged `MapState`, or `null` when skipped as empty or if no state exists.
     */
    public highLevelSetViewState(
        partialState: Partial<MapState>,
        forceUpdate: boolean = false,
    ): MapState | null {
        if (Object.keys(partialState).length === 0 && !forceUpdate) return null;
        const state = this.getState();
        if (state) {
            const newState = mergeStates(state, partialState);
            void this.internalSetViewState(newState);
            return newState;
        }
        return null;
    }

    /**
     * Awaitable counterpart to {@link highLevelSetViewState}.
     *
     * @param partialState Partial state fields to merge.
     * @param forceUpdate When `true`, runs an update even if `partialState` is empty.
     * @returns Promise resolving to the merged `MapState`, or `null` when skipped as empty or if no state exists.
     */
    public async highLevelSetViewStateAsync(
        partialState: Partial<MapState>,
        forceUpdate: boolean = false,
    ): Promise<MapState | null> {
        if (Object.keys(partialState).length === 0 && !forceUpdate) return null;
        const state = this.getState();
        if (state) {
            const newState = mergeStates(state, partialState);
            await this.internalSetViewState(newState, false);
            return newState;
        }
        return null;
    }

    /**
     * Records a user-initiated viewport change into `this.state` and Obsidian history
     * without echoing a programmatic camera update back to MapLibre.
     *
     * @param partialState Updated viewport fields (typically `mapZoom` and `mapCenter`).
     */
    public updateStateAfterMapChange(partialState: Partial<MapState>): void {
        if (!this.state) return;
        const mergedState = mergeStates(this.state, partialState);
        if (
            !areStatesEqual(this.state, mergedState, this.engine ?? undefined)
        ) {
            this.state = mergedState;
            this.freezeMap = true;
            this.highLevelSetViewState(partialState);
            if (this.onStateChangedByUserCallback) {
                this.onStateChangedByUserCallback(this.state);
            }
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
     * @param stateOverride Optional state providing `chosenMapSource`.
     * @returns Resolved `TileSource` descriptor.
     */
    public getMapSource(stateOverride?: MapState): TileSource {
        const idx =
            stateOverride?.chosenMapSource ?? this.state?.chosenMapSource ?? 0;
        return (
            this.settings.mapSources[idx] ??
            this.settings.mapSources[0] ??
            DEFAULT_SETTINGS.mapSources[0]
        );
    }

    /**
     * Adjusts the Hybrid basemap vector overlay opacity in place with zero flicker.
     *
     * @param opacity Target overlay opacity clamped to `[0, 1]`.
     */
    public setHybridOverlayOpacity(opacity: number): void {
        const clamped = clampNumber(opacity, 0, 1, 0.9);
        this.hybridOverlayOpacity = clamped;
        this.engine?.setHybridOverlayOpacity(clamped);
        this.display.basemapSwitcherControl?.setHybridOpacity(clamped);
    }

    /**
     * Rebuilds the Pure-WebGL map stack and controls while preserving `this.state`
     * (called after global plugin settings updates).
     *
     * @returns Promise resolving once the refreshed map finishes syncing layers.
     */
    public async refreshMap(): Promise<void> {
        if (!this._isOpen) return;
        this.display.layers.setExcludedGeoJsonPaths(
            this.settings.excludedGeoJsonPaths,
        );
        this.closeClusterPicker();
        this.closeMarkerPopup(true);
        this.pinDropController?.destroy();
        this.pinDropController = null;
        this.teardownEngineStack();
        this.display.controls?.reload();
        await this.createMap();
        if (!this._isOpen || !this.engine) return;
        await this.updateMarkersToState(this.state, true);
        if (!this._isOpen || !this.engine) return;
        this.display.controls?.updateControlsToState();
        this.updateRealTimeLocationMarkers();
        this.syncCalculatedRoutesToGpu();
        this.syncSpecialPinsToGpu();
    }

    /**
     * Re-filters and re-renders all layers from `this.plugin.layerCache` against the
     * current `this.state` without rebuilding the WebGL context.
     *
     * @returns Promise resolving after all GPU layers have been synchronized.
     */
    public async refreshAllLayers(): Promise<void> {
        if (!this._isOpen || !this.engine || !this.state) return;
        this.display.layers.setExcludedGeoJsonPaths(
            this.settings.excludedGeoJsonPaths,
        );
        await this.updateMarkersToState(this.state, true, true);
    }

    /**
     * Waits for global `layerCache` initialization, filters layers for `state`,
     * syncs all GPU overlays, and moves the camera unless suppressed by concurrency guards.
     *
     * @param state Target `MapState` to render.
     * @param _force Reserved flag preserved for caller parity.
     * @param freezeMap When `true`, skips programmatic camera movement (e.g. before `autoFitMapToMarkers`).
     * @returns Promise resolving once GPU layers and viewport have synchronized.
     */
    public async updateMarkersToState(
        state: MapState,
        _force: boolean = false,
        freezeMap: boolean = false,
    ): Promise<void> {
        const startTime = this.settings.debug ? performance.now() : 0;
        if (!this._isOpen || !this.engine) {
            logDebug('map:markers', 'Skipping closed map container', {
                containerId: this.mapContainerId,
            });
            return;
        }
        await this.plugin.waitForInitialization();
        if (!this._isOpen || !this.engine) return;

        if (this.display.loadAnimationDiv) {
            this.display.loadAnimationDiv.addClass('mv-hidden');
        }

        const allLayers = this.filterAndPrepareMarkers(
            this.plugin.layerCache?.layers ?? [],
            state,
        );
        this.state = cloneMapState(state);
        this.updateMapLayers(allLayers);

        if (
            !freezeMap &&
            !this.freezeMap &&
            this.ongoingChanges <= 0 &&
            this.state.mapCenter &&
            GeoLatLng.isFinite(this.state.mapCenter)
        ) {
            const currentCenter = this.engine.getCenter();
            const currentZoom = this.engine.getZoom();
            const distMeters = currentCenter.distanceTo(this.state.mapCenter);
            const zoomDiff = Math.abs(currentZoom - this.state.mapZoom);
            if (distMeters > 1 || zoomDiff > 1e-4) {
                this.engine.setView(this.state.mapCenter, this.state.mapZoom, {
                    animate: !this.viewSettings.skipAnimations,
                    duration: 120,
                });
            }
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
     * `state.queryError` on parse failure, and computes logical note-link edges when
     * `state.showLinks` is enabled.
     *
     * @param layers Candidate layers to evaluate.
     * @param state Map state controlling `query`, `queryError`, and `showLinks`.
     * @returns Array of matching `BaseGeoLayer` objects ready for `updateMapLayers`.
     */
    public filterAndPrepareMarkers(
        layers: Iterable<BaseGeoLayer>,
        state: MapState,
    ): BaseGeoLayer[] {
        let filteredLayers: BaseGeoLayer[];
        try {
            filteredLayers = this.filterMarkers(
                layers,
                state.query,
                this.basesQueryResult ?? undefined,
            );
            state.queryError = false;
        } catch {
            filteredLayers = [];
            state.queryError = true;
        }
        addEdgesToMarkers(filteredLayers, this.app, Boolean(state.showLinks));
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
    public filterMarkers(
        allMarkers: Iterable<BaseGeoLayer>,
        queryString: string,
        basesQueryResult: BasesQueryResult | undefined,
    ): BaseGeoLayer[] {
        const results: BaseGeoLayer[] = [];
        const filesSet = basesQueryResult
            ? new Set(basesQueryResult.data.map((item) => item.file.path))
            : null;
        const query = new Query(this.app, queryString);
        for (const marker of allMarkers) {
            if (
                (!filesSet || filesSet.has(marker.file.path)) &&
                query.testLayer(marker)
            ) {
                results.push(marker);
            }
        }
        return results;
    }

    /**
     * Alias for {@link updateMapLayers} used by Wave D2b callers.
     *
     * @param layers Complete iterable of logical layers to display.
     */
    public updateMapToLayers(layers: Iterable<BaseGeoLayer>): void {
        this.updateMapLayers(layers);
    }

    /**
     * Synchronizes `this.display.layers` and all GPU layers (`GeoJsonGpuLayer` and
     * `MarkerClusterGpuLayer`) with `newLayers`: markers, semantic clusters, link edges,
     * document-order routes, GeoJSON tracks/polygons/FOVs/hatches/arrows, legend, and
     * Layer Manager summaries.
     *
     * @remarks
     * **Lazy-iterator materialization invariant**: closes stale cluster overlays and
     * materializes `Array.from(newLayers)` BEFORE calling `this.display.layers.clear()`.
     * Callers such as `MapViewPlugin.updateMarkersWithRelationToFile` pass lazy
     * `combineIterables()` iterators backed directly by `this.display.layers.layers`;
     * clearing the cache before materializing would empty the iterator in place and drop
     * all surviving layers. Under active Map View queries, filtered GeoJSON features are
     * stamped with `_mvOrigFeatureIndex` so edits and highlights still target the original
     * on-disk feature index.
     *
     * @param newLayers Complete iterable of logical layers that should be displayed.
     */
    public updateMapLayers(newLayers: Iterable<BaseGeoLayer>): void {
        if (!this._isOpen || !this.engine) return;

        // Always close stale cluster overlays before mutating rendered layers
        this.display.clusterPickerPriorHighlight = null;
        this.closeClusterPicker();
        this.interaction?.hideClusterHoverTooltip();

        // Materialize incoming iterable BEFORE clearing this.display.layers because callers
        // (e.g. MapViewPlugin.updateMarkersWithRelationToFile) pass lazy combineIterables()
        // iterators backed by this.display.layers.layers.
        const incomingLayers = Array.from(newLayers);

        this.display.layers.setExcludedGeoJsonPaths(
            this.settings.excludedGeoJsonPaths,
        );
        this.display.layers.clear();

        const fileMarkers: FileMarker[] = [];
        const floatingMarkers: FloatingMarker[] = [];
        const geoJsonLayers: GeoJsonLayer[] = [];

        for (const layer of incomingLayers) {
            if (!layer) continue;
            this.display.layers.add(layer);
            // Only render layers that survived LayerCache exclusion filters
            if (!this.display.layers.get(layer.id)) continue;
            if (layer instanceof FileMarker) {
                fileMarkers.push(layer);
            } else if (layer instanceof GeoJsonLayer) {
                geoJsonLayers.push(layer);
            } else if (layer instanceof FloatingMarker) {
                floatingMarkers.push(layer);
            }
        }

        // 1. Sync GeoJSON, GPX, KML, TCX, and Note-Frontmatter FOV wedges onto GeoJsonGpuLayer
        this.syncGeoJsonLayersToGpu(geoJsonLayers, fileMarkers);

        // 2. Sync FileMarkers + FloatingMarkers, clustering settings, and label modes onto MarkerClusterGpuLayer
        if (this.markersGpu) {
            const radius =
                this.settings.maxClusterRadiusPixels ??
                DEFAULT_SETTINGS.maxClusterRadiusPixels;
            this.markersGpu.setClusteringEnabled(
                radius > 0,
                radius > 0 ? radius : undefined,
            );
            this.markersGpu.setMarkerLabelsMode(
                this.state?.markerLabels || 'off',
            );
            this.markersGpu.setDarkMode(this.isDarkMode(this.settings));

            const gpuMarkers: GpuMarkerInput[] = [];
            for (const fm of fileMarkers) {
                gpuMarkers.push(this.fileMarkerToGpuInput(fm));
            }
            for (const flm of floatingMarkers) {
                const input = this.floatingMarkerToGpuInput(flm);
                if (input) gpuMarkers.push(input);
            }
            this.markersGpu.syncMarkers(gpuMarkers);

            // 3. Sync inter-note link edges (deduplicated undirected edges)
            const gpuLinks = this.buildGpuLinksFromMarkers(fileMarkers);
            this.markersGpu.setLinks(gpuLinks);

            // 4. Sync document-order routes (`connectOrder`)
            const orderRoutes = this.buildOrderRoutesFromMarkers(fileMarkers);
            this.markersGpu.setOrderRoutes(orderRoutes);
        }

        // 5. Refresh Cartographic Legend and Layer Manager summaries
        this.syncLegendControl();
        this.display.controls?.refreshLayerSummaries();
    }

    /**
     * Technique #4 incremental single-marker upsert directly into `MarkerClusterGpuLayer`
     * without rebuilding the entire layer set.
     *
     * @param marker Newly created or modified `FileMarker` or `FloatingMarker`.
     */
    public upsertSingleMarker(marker: FileMarker | FloatingMarker): void {
        if (!this._isOpen || !this.markersGpu || !marker) return;
        if (marker instanceof FileMarker) {
            this.display.layers.delete(marker.id);
            this.display.layers.add(marker);
            this.markersGpu.upsertMarker(this.fileMarkerToGpuInput(marker));
            return;
        }
        const input = this.floatingMarkerToGpuInput(marker);
        if (input) {
            if (marker.id) {
                this.display.layers.delete(marker.id);
                this.display.layers.add(marker);
            }
            this.markersGpu.upsertMarker(input);
        }
    }

    /**
     * Technique #4 incremental single-marker removal directly from `MarkerClusterGpuLayer`
     * and `this.display.layers`.
     *
     * @param markerId Identifier of the marker to remove.
     * @returns `true` if a marker with `markerId` was removed; `false` otherwise.
     */
    public removeSingleMarker(markerId: string): boolean {
        if (!this._isOpen || !markerId) return false;
        this.display.layers.delete(markerId);
        if (this.display.highlight?.id === markerId) {
            this.setHighlight(null);
        }
        if (this.display.popupLayer?.id === markerId) {
            this.closePopup();
        }
        return this.markersGpu?.removeMarker(markerId) ?? false;
    }

    /**
     * Toggles visibility of a single logical GeoJSON layer on the GPU without
     * disturbing basemaps or marker clusters.
     *
     * @param layerId Target `GeoJsonLayer.id`.
     * @param visible Whether the layer should be rendered.
     */
    public setLayerVisibility(layerId: string, visible: boolean): void {
        this.layerVisibilityOverrides.set(layerId, Boolean(visible));
        this.geojsonGpu?.setLayerVisibility(layerId, Boolean(visible));
        this.syncLegendControl();
    }

    /**
     * Updates the bottom-to-top stacking order of managed GeoJSON layers.
     *
     * @param ids Layer IDs ordered bottom-to-top.
     */
    public setLayerOrder(ids: readonly string[]): void {
        this.layerOrderOverride = [...ids];
        this.geojsonGpu?.setLayerOrder(ids);
    }

    /**
     * Applies or clears (`null`) a runtime style override for a specific GeoJSON layer
     * and re-syncs GeoJSON GPU overlays immediately.
     *
     * @param layerId Target `GeoJsonLayer.id`.
     * @param override Partial style/opacity/visibility override, or `null` to clear.
     */
    public setLayerStyleOverride(
        layerId: string,
        override: GeoJsonGpuStyleOverride | null,
    ): void {
        if (override === null) {
            this.layerStyleOverrides.delete(layerId);
        } else {
            this.layerStyleOverrides.set(layerId, { ...override });
        }
        if (this._isOpen && this.geojsonGpu) {
            this.syncGeoJsonLayersToGpu(
                this.getActiveGeoJsonLayers(),
                this.getActiveFileMarkers(),
            );
        }
    }

    /**
     * Enables or disables reduced-motion-aware animated flow pulses on flow-decorated
     * GeoJSON polylines.
     *
     * @param enabled `true` to animate flow lines; `false` for static chevrons.
     */
    public setAnimatedFlowEnabled(enabled: boolean): void {
        this.animatedFlowEnabled = Boolean(enabled);
        this.geojsonGpu?.setAnimatedFlowEnabled(this.animatedFlowEnabled);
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
     * Zooms and pans the viewport to fit the geographic bounds of a loaded `GeoJsonLayer`.
     *
     * @param layerId Deterministic `GeoJsonLayer.id` to fit.
     */
    public fitToGeoJsonLayer(layerId: string): void {
        if (!this._isOpen || !this.engine) return;
        const target = this.display.layers.get(layerId);
        if (!target || !(target instanceof GeoJsonLayer)) return;
        const bounds = target.getBounds();
        if (bounds && bounds.isValid()) {
            this.engine.fitBounds(bounds, {
                padding: 24,
            });
        }
    }

    /**
     * Mounts, updates, or removes the floating bottom-left Cartographic Legend control
     * based on `state.showLegend` and currently visible styled GeoJSON features.
     */
    public syncLegendControl(): void {
        if (!this.engine) return;
        const shouldShow = Boolean(this.state?.showLegend);
        if (!shouldShow) {
            if (this.display.legendControl) {
                this.engine.removeControl(this.display.legendControl);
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
                { position: 'bottom-left' },
                entries,
                () => {
                    this.highLevelSetViewState({ showLegend: false });
                },
            );
            this.engine.addControl(this.display.legendControl, 'bottom-left');
        } else {
            this.display.legendControl.updateEntries(entries);
        }
    }

    /**
     * Fits the viewport to the combined bounds of all currently displayed layers,
     * capped at `min(zoomOnGoFromNote, tileSource.maxZoom)`.
     *
     * Queues a deferred retry in `postUpdateActions` if the container currently has
     * zero pixel dimensions.
     *
     * @returns Promise resolving after `fitBounds` or `setView` has been invoked.
     */
    public async autoFitMapToMarkers(): Promise<void> {
        if (!this._isOpen || !this.engine) return;
        const mapSize = this.getMapContainerPixelSize();
        if (mapSize.x <= 0 || mapSize.y <= 0) {
            this.postUpdateActions.push(() => {
                void this.autoFitMapToMarkers();
            });
            return;
        }
        if (this.display.layers.size > 0) {
            const combined = new GeoLatLngBounds();
            for (const layer of this.display.layers.layers) {
                const layerBounds = layer.getBounds();
                if (layerBounds && layerBounds.isValid()) {
                    combined.extend(layerBounds);
                }
            }
            if (combined.isValid()) {
                const maxZoom = Math.min(
                    this.settings.zoomOnGoFromNote,
                    this.getMapSource().maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM,
                );
                this.engine.fitBounds(combined, {
                    padding: 36,
                    maxZoom,
                    animate: !this.viewSettings.skipAnimations,
                });
            }
        } else if (
            this.viewSettings.emptyFitRevertsToDefault &&
            this.defaultState.mapCenter
        ) {
            this.engine.setView(
                this.defaultState.mapCenter,
                this.defaultState.mapZoom,
                { animate: !this.viewSettings.skipAnimations },
            );
        }
    }

    /**
     * Highlights a logical geographic layer (or clears the highlight when `null`)
     * via zero-CPU GPU `feature-state`.
     *
     * @param layer Logical layer to highlight, or `null` to clear.
     */
    public setHighlight(layer: BaseGeoLayer | null): void {
        this.display.highlight = layer ?? null;
        const geojsonGpu = this.display
            .geojsonGpu as GeoJsonGpuLayerCompat | null;
        if (!layer) {
            this.markersGpu?.setHoveredMarker(null);
            geojsonGpu?.setHighlightByFeature?.(null);
            return;
        }
        if (layer instanceof FileMarker || layer instanceof FloatingMarker) {
            geojsonGpu?.setHighlightByFeature?.(null);
            if (layer.id) {
                this.markersGpu?.setHoveredMarker(layer.id);
            }
        } else if (layer instanceof GeoJsonFeatureHandle) {
            this.markersGpu?.setHoveredMarker(null);
            geojsonGpu?.setHighlightByFeature?.(
                layer.parentLayer.id,
                layer.featureIndex,
            );
        }
    }

    /**
     * Alias for {@link setHighlight} highlighting a logical `BaseGeoLayer` on the GPU.
     *
     * @param layer Logical layer to highlight, or `null` to clear.
     */
    public highLightGeoLayer(layer: BaseGeoLayer | null): void {
        this.setHighlight(layer);
    }

    /**
     * Opens `MarkerPopup.svelte` anchored to `layer`'s geographic coordinate using
     * {@link createMapVirtualAnchor} and wires live `ElevationProfile` scrub highlighting.
     *
     * @param layer Logical layer (`FileMarker`, `GeoJsonFeatureHandle`, `GeoJsonLayer`, `FloatingMarker`, or `FloatingPath`).
     * @param coordOverride Optional explicit geographic coordinate anchor.
     * @param pinned When `true`, keeps the popup open until explicitly dismissed.
     */
    public openPopupForLayer(
        layer: BaseGeoLayer,
        coordOverride?: LatLngInput,
        pinned: boolean = true,
    ): void {
        if (!this._isOpen || !this.engine || !this.display.popupDiv) return;
        const coord = this.resolveCoordForLayer(layer, coordOverride);
        if (!coord) return;
        this.showMarkerPopup(layer, coord, pinned);
    }

    /**
     * Closes any open `MarkerPopup.svelte` and clears any active elevation scrub dot.
     */
    public closePopup(): void {
        this.closeMarkerPopup(true);
    }

    /**
     * Opens the interactive `ClusterPickerPopup.svelte` anchored dynamically to `coord`
     * via Popper v2 {@link createMapVirtualAnchor}.
     *
     * @param items Ordered selectable marker entries (accepts both `ClusterPickerItem[]` and `GpuClusterPickerItem[]`).
     * @param coord Geographic coordinate of the clicked cluster.
     */
    public openClusterPicker(
        items: readonly (ClusterPickerItem | GpuClusterPickerItem)[],
        coord: LatLngInput,
    ): void {
        if (!this._isOpen || !this.display.viewDiv || !this.engine) return;
        if (!items || items.length === 0) return;

        this.interaction?.hideClusterHoverTooltip();
        this.closeClusterPicker();

        const pickerItems: ClusterPickerItem[] = items.map((entry) =>
            this.normalizeClusterPickerItem(entry),
        );
        const geoCoord = toGeoLatLng(coord);
        this.display.clusterPickerPriorHighlight = this.display.highlight;

        const overlay = this.display.viewDiv.createDiv(
            'mv-cluster-picker-overlay',
        );
        this.display.clusterPickerEl = overlay;

        if (!utils.isMobile(this.app)) {
            const virtualAnchor = createMapVirtualAnchor(this.engine, geoCoord);
            this.display.clusterPickerPopper = createPopper(
                virtualAnchor,
                overlay,
                {
                    placement: 'right-start',
                    modifiers: [
                        {
                            name: 'flip',
                            options: {
                                fallbackPlacements: [
                                    'left-start',
                                    'bottom',
                                    'top',
                                ],
                            },
                        },
                        {
                            name: 'preventOverflow',
                            options: {
                                boundary: this.display.viewDiv,
                                padding: 12,
                            },
                        },
                        {
                            name: 'offset',
                            options: { offset: [0, 12] },
                        },
                    ],
                },
            );
        } else {
            const pt = this.engine.project(geoCoord);
            const viewW = this.display.viewDiv.clientWidth || 800;
            const viewH = this.display.viewDiv.clientHeight || 600;
            const pickerMaxW = Math.min(340, Math.max(0, viewW - 24));
            const left = clampNumber(
                pt.x + 16,
                12,
                Math.max(12, viewW - pickerMaxW - 12),
                12,
            );
            const top = clampNumber(
                pt.y - 24,
                12,
                Math.max(12, viewH - 360),
                12,
            );
            overlay.style.setProperty('left', `${Math.round(left)}px`);
            overlay.style.setProperty('top', `${Math.round(top)}px`);
        }

        const handleSelect = (
            item: ClusterPickerItem,
            ev: MouseEvent | KeyboardEvent,
        ) => {
            if (!this._isOpen || !this.engine) return;
            this.display.clusterPickerPriorHighlight = null;
            const geoLayer =
                item.geoLayer ??
                item.fileMarker ??
                this.display.layers.get(item.markerId);
            this.closeClusterPicker();
            if (!geoLayer) return;

            if (geoLayer instanceof FileMarker) {
                if (
                    this.state.listMode &&
                    !this.state.lock &&
                    geoLayer.fileLine !== undefined &&
                    this.pinDropController
                ) {
                    this.closeMarkerPopup(true);
                    this.pinDropController.openExistingMarker(geoLayer);
                    return;
                }
                const openBehavior: OpenBehavior = isMouseEventLike(ev)
                    ? utils.mouseEventToOpenMode(this.settings, ev, 'openNote')
                    : this.settings.markerClickBehavior || 'dedicatedPane';
                void this.goToMarker(geoLayer, openBehavior, true);
            } else if (geoLayer instanceof GeoJsonFeatureHandle) {
                const isModified =
                    isMouseEventLike(ev) &&
                    (ev.ctrlKey || ev.metaKey || ev.button === 1);
                if (isModified && geoLayer.file) {
                    const openBehavior = utils.mouseEventToOpenMode(
                        this.settings,
                        ev,
                        'openNote',
                    );
                    void this.goToFile(geoLayer.file, openBehavior);
                } else {
                    this.openPopupForLayer(
                        geoLayer,
                        item.location ?? geoCoord,
                        true,
                    );
                }
            } else if (geoLayer.file) {
                const openBehavior: OpenBehavior = isMouseEventLike(ev)
                    ? utils.mouseEventToOpenMode(this.settings, ev, 'openNote')
                    : this.settings.markerClickBehavior || 'dedicatedPane';
                void this.goToMarker(geoLayer, openBehavior, true);
            }
        };

        const handleHover = (item: ClusterPickerItem | null) => {
            if (!this._isOpen || !this.engine) return;
            if (!item) {
                this.setHighlight(this.display.clusterPickerPriorHighlight);
                return;
            }
            const target =
                item.geoLayer ??
                item.fileMarker ??
                this.display.layers.get(item.markerId) ??
                null;
            this.setHighlight(target);
        };

        const handleContextMenu = (item: ClusterPickerItem, ev: MouseEvent) => {
            if (!this._isOpen || !this.engine) return;
            const target =
                item.fileMarker ??
                (item.geoLayer instanceof FileMarker
                    ? item.geoLayer
                    : this.display.layers.get(item.markerId));
            if (target instanceof FileMarker) {
                this.openMarkerContextMenu(target, ev);
            }
        };

        const component = mount(ClusterPickerPopup, {
            target: overlay,
            props: {
                items: pickerItems,
                onSelect: handleSelect,
                onHover: handleHover,
                onContextMenu: handleContextMenu,
                onClose: () => {
                    this.closeClusterPicker();
                },
            },
        });
        this.display.clusterPickerUnmount = () => {
            void unmount(component);
        };

        const doc = this.getOwnerDocument();
        const onDocKeydown = (ev: KeyboardEvent) => {
            if (ev.key === 'Escape') {
                this.closeClusterPicker();
            }
        };
        doc.addEventListener('keydown', onDocKeydown);
        this.display.clusterPickerKeydownCleanup = () => {
            doc.removeEventListener('keydown', onDocKeydown);
        };
    }

    /**
     * Cleanly unmounts any active `ClusterPickerPopup`, destroys its Popper instance,
     * detaches its `Escape` keydown listener, restores any prior highlight when dismissed
     * without selection, and removes its overlay DOM node.
     */
    public closeClusterPicker(): void {
        const wasOpen = Boolean(this.display.clusterPickerEl);
        const priorHighlight = this.display.clusterPickerPriorHighlight;
        this.display.clusterPickerPriorHighlight = null;

        if (this.display.clusterPickerKeydownCleanup) {
            this.display.clusterPickerKeydownCleanup();
            this.display.clusterPickerKeydownCleanup = null;
        }
        if (this.display.clusterPickerUnmount) {
            this.display.clusterPickerUnmount();
            this.display.clusterPickerUnmount = null;
        }
        if (this.display.clusterPickerPopper) {
            this.display.clusterPickerPopper.destroy();
            this.display.clusterPickerPopper = null;
        }
        if (this.display.clusterPickerEl) {
            this.display.clusterPickerEl.remove();
            this.display.clusterPickerEl = null;
        }
        if (wasOpen && priorHighlight && this._isOpen && this.engine) {
            this.setHighlight(priorHighlight);
        }
    }

    /**
     * Opens a vault file in a workspace leaf chosen according to `openBehavior`
     * and optionally runs an asynchronous action on the resulting `Editor`.
     *
     * @param file Vault file to open.
     * @param openBehavior Leaf-selection strategy.
     * @param editorAction Optional callback invoked with the file's `Editor` once opened.
     * @returns Promise resolving after the file is opened and `editorAction` finishes.
     */
    public async goToFile(
        file: TFile,
        openBehavior: OpenBehavior,
        editorAction?: (editor: Editor) => Promise<void>,
    ): Promise<void> {
        let chosenLeaf: WorkspaceLeaf | null = null;
        const paneToReuse: WorkspaceLeaf | null =
            this.lastPaneLeaf &&
            (this.lastPaneLeaf as WorkspaceLeafWithParent).parent
                ? this.lastPaneLeaf
                : null;
        const tabToReuse: WorkspaceLeaf | null =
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
                break;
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
        const active = createTab ? undefined : true;
        await chosenLeaf.openFile(file, { active });
        const editor = utils.getEditor(this.app, chosenLeaf);
        if (editor && editorAction) {
            await editorAction(editor);
        }
    }

    /**
     * Opens the note owning `marker` and scrolls/positions the editor at
     * `marker.fileLocation + fileLocationOffset`.
     *
     * @param marker Logical marker or path layer whose source note should be opened.
     * @param openBehavior Leaf-selection strategy for opening the note.
     * @param highlight When `true`, briefly highlights the target line in the editor.
     * @param fileLocationOffset Character offset added to `marker.fileLocation` (defaults to `0`).
     * @returns Promise resolving after the note is opened and scrolled.
     */
    public async goToMarker(
        marker: BaseGeoLayer,
        openBehavior: OpenBehavior,
        highlight: boolean,
        fileLocationOffset: number = 0,
    ): Promise<void> {
        return this.goToFile(marker.file, openBehavior, async (editor) => {
            await utils.goToEditorLocation(
                editor,
                (marker.fileLocation ?? 0) + fileLocationOffset,
                highlight,
            );
        });
    }

    /**
     * Places a search-result pin at `location` with title `name` and pans/zooms to it.
     *
     * @param location Target search coordinate.
     * @param name Display label for the search result.
     * @param keepZoom When `true`, preserves current zoom level.
     */
    public goToSearch(
        location: LatLngLike,
        name: string,
        keepZoom: boolean = false,
    ): void {
        const result = new GeoSearchResult();
        result.location = toGeoLatLng(location);
        result.name = name;
        result.resultType = 'searchResult';
        this.addSearchResultMarker(result, keepZoom);
    }

    /**
     * Places a temporary GPU search-result pin on `mv-special-pins` and navigates
     * the viewport to it.
     *
     * @param details Geocoded search result containing `location` and display `name`.
     * @param keepZoom When `true`, avoids changing the current zoom level.
     */
    public addSearchResultMarker(
        details: GeoSearchResult,
        keepZoom: boolean = false,
    ): void {
        if (!this._isOpen || !this.engine) return;
        const coord = toGeoLatLng(details.location);
        const searchMarker = new FloatingMarker(
            null,
            coord,
            consts.SEARCH_RESULT_MARKER,
        );
        searchMarker.id = SEARCH_RESULT_PIN_ID;
        searchMarker.header = details.name;
        this.display.searchResult = searchMarker;
        this.markersGpu?.setSearchPin(coord, details.name);
        this.goToSearchResult(coord, searchMarker, keepZoom);
    }

    /**
     * Highlights `marker` (if supplied) and pans/zooms the map to `location`.
     * When `keepZoom` is `true`, only pans if `location` lies outside the current viewport bounds.
     *
     * @param location Geographic coordinates of the search result.
     * @param marker Optional associated `BaseGeoLayer` to highlight.
     * @param keepZoom When `true`, preserves zoom and skips panning if already visible.
     */
    public goToSearchResult(
        location: LatLngInput,
        marker?: BaseGeoLayer | null,
        keepZoom: boolean = false,
    ): void {
        if (!this._isOpen || !this.engine) return;
        const coord = toGeoLatLng(location);
        if (marker !== undefined) {
            this.setHighlight(marker);
        }
        const newState: Partial<MapState> = {};
        if (!keepZoom) {
            newState.mapCenter = coord;
            newState.mapZoom = this.settings.zoomOnGoFromNote;
        } else {
            const bounds = this.getBounds();
            if (!bounds || !bounds.contains(coord)) {
                newState.mapCenter = coord;
            }
        }
        this.highLevelSetViewState(newState);
    }

    /**
     * Removes the temporary search-result pin from `mv-special-pins`, if present.
     */
    public removeSearchResultMarker(): void {
        this.display.searchResult = null;
        this.markersGpu?.setSearchPin(null);
    }

    /**
     * Opens the in-map search UI over the currently rendered `display.layers`
     * when `searchControls` are enabled for this view.
     */
    public openSearch(): void {
        if (this.display.searchControls) {
            this.display.searchControls.openSearch(this.display.layers);
        }
    }

    /**
     * Renders a calculated `RoutingResult` GeoJSON path on the GPU route layer
     * and displays a summary distance/duration notice.
     *
     * @param route Routing result returned by the routing provider.
     */
    public addFloatingRoute(route: RoutingResult): void {
        if (!this._isOpen || !this.engine) return;
        const distanceKmStr = (route.distanceMeters / 1000).toFixed(1);
        const floatingPath = new FloatingPath(
            null,
            route.path,
            consts.ROUTING_PATH_OPTIONS,
        );
        floatingPath.id = `mv-calc-route-${++this.routeSeq}`;
        floatingPath.routingResult = route;
        floatingPath.header = `Routing with ${route.profileUsed}`;
        this.display.calculatedRoutes.push(floatingPath);
        this.syncCalculatedRoutesToGpu();
        new Notice(
            `Routing with '${route.profileUsed}': ${distanceKmStr}km, ${utils.formatTime(route.timeMinutes)}`,
        );
    }

    /**
     * Replaces the active calculated route on the GPU with `geojson` and optional styling.
     *
     * @param geojson GeoJSON payload describing the calculated route.
     * @param pathStyle Optional stroke styling override.
     * @param routingResult Optional routing engine metadata for popup/elevation inspection.
     */
    public setCalculatedRoute(
        geojson: GeoJSON,
        pathStyle?: VectorPathStyle,
        routingResult?: RoutingResult,
    ): void {
        if (!this._isOpen || !this.engine) return;
        const floatingPath = new FloatingPath(
            null,
            geojson,
            pathStyle ?? consts.ROUTING_PATH_OPTIONS,
        );
        floatingPath.id = `mv-calc-route-${++this.routeSeq}`;
        if (routingResult) {
            floatingPath.routingResult = routingResult;
            floatingPath.header = `Routing with ${routingResult.profileUsed}`;
        }
        this.display.calculatedRoutes = [floatingPath];
        this.syncCalculatedRoutesToGpu();
    }

    /**
     * Clears all calculated routes from the GPU route layer.
     */
    public clearCalculatedRoute(): void {
        this.display.calculatedRoutes = [];
        this.markersGpu?.setCalculatedRoutes([]);
    }

    /**
     * Sets or clears (`null`) the map's routing origin pin on `mv-special-pins`
     * and updates `routingControls`.
     *
     * @param location Origin coordinates for routing, or `null` to clear.
     * @param name Optional display name for the routing source.
     */
    public setRoutingSource(location: LatLngLike | null, name?: string): void {
        if (!location) {
            this.display.routingSource = null;
            this.markersGpu?.setRoutingOriginPin(null);
            this.display.routingControls?.updateControlsToState();
            return;
        }
        if (!this._isOpen || !this.engine) return;
        const coord = toGeoLatLng(location);
        const sourceMarker = new FloatingMarker(
            null,
            coord,
            consts.ROUTING_SOURCE_MARKER,
        );
        sourceMarker.id = ROUTING_ORIGIN_PIN_ID;
        sourceMarker.header = name
            ? `Routing source: ${name}`
            : 'Routing source';
        this.display.routingSource = sourceMarker;
        this.markersGpu?.setRoutingOriginPin(coord, sourceMarker.header);
        this.display.routingControls?.updateControlsToState();
    }

    /**
     * Removes all calculated route layers from the GPU and optionally clears the
     * routing origin pin as well.
     *
     * @param alsoSource When `true`, also removes the routing source pin.
     */
    public clearAllRouting(alsoSource: boolean): void {
        this.clearCalculatedRoute();
        if (alsoSource) {
            this.setRoutingSource(null);
        }
    }

    /**
     * Searches currently rendered layers for one matching `file` (and optionally
     * `fileLine` for inline geolocations).
     *
     * @param file Target vault file.
     * @param fileLine Optional zero-based line number; when `null`, returns the first marker for `file`.
     * @returns Matching `BaseGeoLayer`, or `null` if none is currently displayed.
     */
    public findMarkerByFileLine(
        file: TAbstractFile,
        fileLine: number | null = null,
    ): BaseGeoLayer | null {
        for (const [_, layer] of this.display.layers.map) {
            if (layer.file === file) {
                if (fileLine === null || fileLine === undefined) return layer;
                if (fileLine === layer.fileLine) return layer;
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
    public findMarkerById(markerId: string): BaseGeoLayer | undefined {
        return this.display.layers.get(markerId);
    }

    /**
     * Synchronizes the GPU live GPS dot and geodesic accuracy ring from
     * `this.lastRealTimeLocation` and updates `realTimeControls` state.
     */
    public updateRealTimeLocationMarkers(): void {
        if (!this._isOpen || !this.engine) return;
        const loc = this.lastRealTimeLocation;
        if (!loc) {
            this.display.realTimeControls?.disable();
            this.markersGpu?.setGpsState(null);
            return;
        }
        this.display.realTimeControls?.enable();
        const center = toGeoLatLng(loc.center);
        const showRing =
            this.settings.showGpsAccuracyCircle !== false &&
            Number.isFinite(loc.accuracy) &&
            loc.accuracy > 0;
        const accStyle = showRing ? getAccuracyVisualStyle(loc.accuracy) : null;
        this.markersGpu?.setGpsState({
            location: center,
            accuracyMeters: showRing ? loc.accuracy : undefined,
            headingDegrees:
                typeof loc.direction === 'number' &&
                Number.isFinite(loc.direction)
                    ? loc.direction
                    : undefined,
            color: accStyle?.color ?? '#2563eb',
        });
    }

    /**
     * Receives a live GPS update (either a full {@link RealTimeLocation} record or a
     * direct {@link GeoLatLng} coordinate with optional accuracy and heading), updates
     * the GPU GPS overlay, and smoothly tracks the viewport if `state.followMyLocation` is enabled.
     *
     * @param location Latest GPS fix (`RealTimeLocation` or `GeoLatLng`), or `null` to clear.
     * @param accuracyMetersOrForceRefresh Accuracy in meters (when passing `GeoLatLng`) or `forceRefresh` boolean (when passing `RealTimeLocation`).
     * @param heading Optional compass heading in degrees clockwise from north.
     */
    public setRealTimeLocation(
        location: RealTimeLocation | GeoLatLng | null,
        accuracyMetersOrForceRefresh?: number | boolean,
        heading?: number,
    ): void {
        if (!this._isOpen || !this.engine) return;

        let normalized: RealTimeLocation | null;
        let forceRefresh: boolean;

        if (location === null) {
            normalized = null;
            forceRefresh = accuracyMetersOrForceRefresh === true;
        } else if (location instanceof GeoLatLng) {
            normalized = {
                center: location,
                accuracy:
                    typeof accuracyMetersOrForceRefresh === 'number' &&
                    Number.isFinite(accuracyMetersOrForceRefresh)
                        ? accuracyMetersOrForceRefresh
                        : 0,
                direction:
                    typeof heading === 'number' && Number.isFinite(heading)
                        ? heading
                        : null,
                timestamp: Date.now(),
            };
            forceRefresh = true;
        } else {
            normalized = location;
            forceRefresh = accuracyMetersOrForceRefresh === true;
        }

        if (!isSame(normalized, this.lastRealTimeLocation) || forceRefresh) {
            this.lastRealTimeLocation = normalized;
            this.updateRealTimeLocationMarkers();

            if (normalized && this.state?.followMyLocation) {
                const center = toGeoLatLng(normalized.center);
                if (this.state.mapZoom < this.settings.zoomOnGoFromNote - 2) {
                    this.engine.flyTo(center, this.settings.zoomOnGoFromNote, {
                        duration: 500,
                    });
                } else {
                    const bounds = this.getBounds();
                    if (!bounds || !bounds.pad(-0.25).contains(center)) {
                        this.engine.easeTo({ center, duration: 350 });
                    }
                }
            }
        }
    }

    /**
     * Pans and/or zooms the map to `lastRealTimeLocation` if available.
     */
    public goToRealTimeLocation(): void {
        if (!this._isOpen || !this.engine) return;
        const location = this.lastRealTimeLocation;
        if (location) {
            const center = toGeoLatLng(location.center);
            const newState: Partial<MapState> = {};
            if (this.state.mapZoom < this.settings.zoomOnGoFromNote) {
                newState.mapZoom = this.settings.zoomOnGoFromNote;
            }
            const bounds = this.getBounds();
            if (
                newState.mapZoom !== undefined ||
                !bounds ||
                !bounds.contains(center)
            ) {
                newState.mapCenter = center;
            }
            this.highLevelSetViewState(newState);
        } else {
            new Notice('No real-time location is available.');
        }
    }

    /**
     * Updates or clears (`null`) the live PinDrop geodesic accuracy ring and draggable
     * pin rendered on `mv-pindrop`.
     *
     * @param state Active {@link GpuPinDropState}, or `null` to hide.
     */
    public setPinDropState(state: GpuPinDropState | null): void {
        this.markersGpu?.setPinDropState(state);
    }

    /**
     * Delegates a one-tap GPS pin drop to `pinDropController`.
     *
     * @returns Promise resolving once the pin-drop flow starts or completes.
     */
    public async dropPinAtGps(): Promise<void> {
        await this.pinDropController?.dropPinAtGps();
    }

    /**
     * Toggles the pan-and-drop crosshair pin placement overlay on `pinDropController`.
     */
    public toggleCrosshairPinDrop(): void {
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
        latlng: LatLngLike,
        source: 'thumb' | 'crosshair' = 'thumb',
    ): Promise<void> {
        const coord = toGeoLatLng(latlng);
        await this.pinDropController?.dropPinAtLatLng(coord, source);
    }

    /**
     * Enables or disables interactive Edit Mode, toggling the GPU draw toolbar and
     * "Add from file" control cleanly via {@link MapDrawController}.
     *
     * @param enabled Desired Edit Mode state.
     */
    public setEditMode(enabled: boolean): void {
        if (!this._isOpen) return;
        const next = Boolean(enabled);
        if (this.state) {
            this.state.editMode = next;
        }
        this.syncEditModeUi(next);
        this.display.editControl?.updateFromState(next);
        this.display.controls?.updateControlsToState();
    }

    /**
     * Configures the vertex/close snap distance in CSS pixels for GPU drawing.
     *
     * @param px Snap distance in CSS pixels.
     */
    public setEditSnapDistance(px: number): void {
        this.editSnapDistancePx = clampNumber(px, 2, 64, 12);
    }

    /**
     * Updates the preview draw stroke/fill accent style and syncs FOV draw options
     * from `editModeTools`.
     *
     * @param style Preview color and stroke styling passed by `ViewControlsPanel`.
     */
    public setEditDrawStyle(style: {
        color?: string;
        fillColor?: string;
        fillOpacity?: number;
        weight?: number;
    }): void {
        const color = style.color ?? style.fillColor;
        if (color) {
            this.editDrawAccentColor = color;
        }
        const tools = this.display.controls?.editModeTools;
        if (tools && this.drawController) {
            this.drawController.setFovOptions({
                cameraFormat: tools.fovCameraFormat,
                focalLengthMm: tools.fovFocalLengthMm,
                color: this.editDrawAccentColor,
            });
            if (
                this.state?.editMode &&
                tools.fovDrawMode &&
                this.drawController.getMode() !== 'fov'
            ) {
                this.drawController.startDraw('fov');
            }
        }
    }

    /**
     * Cancels any active GPU shape draw, vertex edit, or marker drag session.
     */
    public disableActiveDraw(): void {
        this.awaitingFeaturePickForEdit = false;
        this.drawController?.cancel();
    }

    /**
     * Cancels an active two-click Camera FOV Wedge draw session if currently running.
     */
    public cancelFovDraw(): void {
        if (this.drawController?.getMode() === 'fov') {
            this.drawController.cancel();
        }
    }

    /**
     * Loads a specific feature from `layer` into GPU vertex-editing mode and persists
     * committed changes back to disk via {@link editGeoJson}.
     *
     * @param layer Backing `GeoJsonLayer` (`sourceType` must be `'geojson'`).
     * @param featureIndex Zero-based index of the feature inside `layer.geojson`.
     * @returns `true` if interactive vertex editing started; `false` otherwise.
     */
    public startEditingGeoJsonFeature(
        layer: GeoJsonLayer,
        featureIndex: number,
    ): boolean {
        if (!this._isOpen || !this.drawController) return false;
        if (layer.sourceType !== 'geojson') {
            new Notice('The edit tool currently supports only GeoJSON paths.');
            return false;
        }
        const fc = normalizeToFeatureCollection(layer.geojson);
        const feature = fc.features[featureIndex];
        if (!feature || !isEditableGeometry(feature.geometry)) {
            new Notice('Cannot edit this GeoJSON geometry type interactively.');
            return false;
        }

        this.awaitingFeaturePickForEdit = false;
        this.closePopup();
        this.closeClusterPicker();
        this.drawController.startEditingFeature(
            feature as Feature<EditableGeometry>,
            {
                featureId: featureIndex,
                onCommit: (updatedFeature) => {
                    void editGeoJson(
                        layer,
                        updatedFeature,
                        this.settings,
                        this.app,
                        featureIndex,
                    );
                },
            },
        );
        return true;
    }

    /**
     * Enters GPU marker-drag mode to reposition `marker` on the WebGL canvas,
     * persisting the new WGS84 coordinates back to its note via {@link moveFileMarker}.
     *
     * @param marker Target `FileMarker` to reposition.
     */
    public startDraggingMarker(marker: FileMarker): void {
        if (!this._isOpen || !this.drawController || !marker?.location) return;
        this.closePopup();
        this.closeClusterPicker();
        this.drawController.startDraggingMarker(
            marker.id,
            marker.location,
            (coord) => {
                void moveFileMarker(marker, coord, this.settings, this.app);
            },
        );
    }

    /**
     * Updates `this.state.lock` and immediately applies the corresponding
     * `MapEngine` interaction lock and zoom-control visibility.
     *
     * @param locked Desired lock state (`true` to disable pan/zoom, `false` to enable).
     */
    public setLock(locked: boolean): void {
        if (this.state) {
            this.state.lock = locked;
        }
        this.applyLock();
    }

    /**
     * Synchronizes `MapEngine.setLocked`, zoom/compass controls, and active pin-drop
     * sessions with `this.state.lock`.
     *
     * Views with `viewSettings.showLockButton === false` refuse to stay locked.
     */
    public applyLock(): void {
        if (!this._isOpen || !this.engine || !this.state) return;
        if (this.state.lock && !this.viewSettings.showLockButton) {
            this.setLock(false);
            return;
        }
        this.engine.setLocked(Boolean(this.state.lock));
        if (this.state.lock) {
            this.pinDropController?.closeAll();
            if (this.display.zoomCompassControl) {
                this.engine.removeControl(this.display.zoomCompassControl);
                this.display.zoomCompassControl = null;
            }
        } else if (!this.display.zoomCompassControl) {
            this.mountZoomCompassControl();
        }
    }

    // ========================================================================
    // Internal Pure-WebGL Initialization & Basemap Management
    // ========================================================================

    private getOwnerDocument(): Document {
        const host = this.parentEl as HTMLElement & { doc?: Document };
        if (host?.ownerDocument) return host.ownerDocument;
        if (host?.doc) return host.doc;
        if (typeof activeDocument !== 'undefined') return activeDocument;
        return window.document;
    }

    private getOwnerWindow(): Window {
        return this.getOwnerDocument().defaultView ?? window;
    }

    private getMapContainerPixelSize(): { x: number; y: number } {
        const el = this.display.mapDiv;
        if (!el) return { x: 0, y: 0 };
        return { x: el.clientWidth, y: el.clientHeight };
    }

    private resolvePendingMapReady(): void {
        if (this.resolveMapReady) {
            const resolve = this.resolveMapReady;
            this.resolveMapReady = null;
            resolve();
        }
    }

    /**
     * Instantiates the Pure-WebGL {@link MapEngine}, GPU overlay stack, draw/interaction
     * controllers, HUD controls, and `PinDropController`.
     *
     * @remarks
     * Computes `activeOfflineOnly` dynamically via {@link resolveSourceOfflineOnly} and
     * wires `MapEngine`'s `transformRequest` closure to read `this.activeOfflineOnly` live
     * on every request. For online remote `vector-style` sources (`type === 'vector-style'`
     * and `!activeOfflineOnly`), intentionally omits synchronous `initialBasemap` so
     * MapLibre never issues a browser CORS `fetch()` on the raw style URL; instead, kicks
     * off asynchronous CORS-free hydration via {@link applyBasemapForState} (which fetches
     * via `Obsidian.requestUrl` and guards stale responses with `basemapRequestSeq`).
     */
    private async createMap(): Promise<void> {
        if (!this._isOpen || !this.display.mapDiv) return;

        const isDark = this.isDarkMode(this.settings);
        const initialSource = this.getMapSource(this.state);
        const isEmbedded = Boolean(
            this.viewSettings.embedded ??
            this.viewSettings.viewTabType === 'mini',
        );
        this.activeOfflineOnly = this.resolveSourceOfflineOnly(initialSource);
        const isRemoteVectorStyle =
            getMapSourceType(initialSource) === 'vector-style' &&
            !this.activeOfflineOnly;
        const initialBundle = isRemoteVectorStyle
            ? null
            : this.buildInitialBasemapBundleSync(initialSource, isDark);
        const maxNativeZoom =
            initialSource.maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM;
        const effectiveMaxZoom = this.settings.letZoomBeyondMax
            ? consts.MAX_ZOOM
            : maxNativeZoom;

        this.mapReadyPromise = new Promise<void>((resolve) => {
            this.resolveMapReady = resolve;
        });

        logDebug('map:open', 'Creating Pure-WebGL MapEngine instance', {
            containerId: this.mapContainerId,
            zoom: this.defaultState.mapZoom,
            hasCenter: Boolean(this.defaultState.mapCenter),
            chosenMapSource: this.state.chosenMapSource,
            isEmbedded,
        });

        const engine = new MapEngine({
            container: this.display.mapDiv,
            id: `mv-map-${this.mapContainerId}`,
            center: this.defaultState.mapCenter ?? new GeoLatLng(0, 0),
            zoom: this.defaultState.mapZoom ?? 2,
            minZoom: 1,
            maxZoom: effectiveMaxZoom,
            initialBasemap: initialBundle ?? undefined,
            isEmbedded,
            skipAnimations: Boolean(this.viewSettings.skipAnimations),
            locked: Boolean(this.state.lock),
            offlineOnly: this.activeOfflineOnly,
            pool: getSharedWebGLContextPool(),
            transformRequest: (url, resourceType) =>
                createOfflineTransformRequest(this.activeOfflineOnly)(
                    url,
                    resourceType,
                ),
            onError: (error: Error) => {
                logError('map:webgl', 'MapEngine style/render error', {
                    error: error.message,
                    containerId: this.mapContainerId,
                    sourceName: this.getMapSource().name,
                });
            },
        });

        this.engine = engine;
        engine.setOfflineOnly(this.activeOfflineOnly);
        this.display.engine = engine;
        this.display.map = engine;

        this.createLoadAnimationDiv();

        // Mark map ready once initial load/style.load settles (or immediately if loaded)
        const markReady = () => {
            this.resolvePendingMapReady();
        };
        engine.on('load', markReady);
        engine.on('style.load', markReady);
        if (engine.getRawMap()?.isStyleLoaded?.()) {
            markReady();
        }

        // Compose GPU overlay layers above mv-overlay-anchor
        this.geojsonGpu = new GeoJsonGpuLayer(engine, {
            labelTheme: isDark ? 'dark' : 'light',
            ownerWindow: this.getOwnerWindow(),
        });
        this.display.geojsonGpu = this.geojsonGpu;
        if (this.animatedFlowEnabled) {
            this.geojsonGpu.setAnimatedFlowEnabled(true);
        }

        const clusterRadius =
            this.settings.maxClusterRadiusPixels ??
            DEFAULT_SETTINGS.maxClusterRadiusPixels;
        this.markersGpu = new MarkerClusterGpuLayer(engine, {
            clusterEnabled: clusterRadius > 0,
            clusterRadius: clusterRadius > 0 ? clusterRadius : 40,
            markerLabels: this.state.markerLabels || 'off',
            darkMode: isDark,
        });
        this.display.markersGpu = this.markersGpu;

        // Wire Pure-WebGL GPU Draw/Edit controller
        this.drawController = new MapDrawController(engine, {
            accentColor: this.editDrawAccentColor,
            snapClosePx: this.editSnapDistancePx,
            onCreate: (feature, shape) => {
                this.handleDrawnFeatureCreated(feature, shape);
            },
            onModeChange: (mode, prevMode) => {
                this.interaction?.setDrawMode(mode !== 'idle');
                this.inDragMode = mode === 'drag-marker';
                if (prevMode === 'fov' && mode === 'idle') {
                    const tools = this.display.controls?.editModeTools;
                    if (tools) {
                        tools.fovDrawMode = false;
                        tools.onFovDrawModeChange?.(false);
                    }
                }
            },
            onRequestEditMode: () => {
                this.awaitingFeaturePickForEdit = true;
                new Notice(
                    'Click any GeoJSON feature to edit its vertices, or press Escape to cancel.',
                );
            },
        });
        this.display.drawController = this.drawController;

        // Wire Pure-WebGL InteractionController (replaces DOM hover/click listeners + 500ms timer)
        this.interaction = new InteractionController(engine, {
            resolveClusterPreview: (clusterId, pointCount) =>
                this.resolveClusterHoverPreview(clusterId, pointCount),
            onHoverChange: (next, prev, meta) => {
                this.handleHoverChange(next, prev, meta);
            },
            onClick: (target, meta) => {
                this.handleMapClick(target, meta);
            },
            onContextMenu: (target, meta) => {
                this.handleMapContextMenu(target, meta);
            },
            onCanvasLeave: () => {
                this.handleCanvasLeave();
            },
            onSearchFocus: () => {
                this.openSearch();
            },
            onLegendToggle: () => {
                if (this.state) {
                    this.highLevelSetViewState({
                        showLegend: !this.state.showLegend,
                    });
                }
            },
            onDismiss: () => {
                this.awaitingFeaturePickForEdit = false;
                this.closeClusterPicker();
                this.closePopup();
                this.drawController?.cancel();
            },
        });
        this.display.interaction = this.interaction;

        // Wire MapEngine camera lifecycle events
        engine.on('movestart', () => {
            this.ongoingChanges += 1;
            this.interaction?.hideClusterHoverTooltip();
            this.closeClusterPicker();
        });
        engine.on('zoomstart', () => {
            this.ongoingChanges += 1;
            this.interaction?.hideClusterHoverTooltip();
            this.closeClusterPicker();
        });
        engine.on('move', () => {
            void this.display.popperInstance?.update();
            void this.display.clusterPickerPopper?.update();
        });
        engine.on('moveend', () => {
            this.ongoingChanges = Math.max(0, this.ongoingChanges - 1);
            this.updateStateAfterMapChange({
                mapZoom: engine.getZoom(),
                mapCenter: engine.getCenter(),
            });
            this.doPostUpdateActions();
        });
        engine.on('zoomend', () => {
            this.ongoingChanges = Math.max(0, this.ongoingChanges - 1);
            this.updateStateAfterMapChange({
                mapZoom: engine.getZoom(),
                mapCenter: engine.getCenter(),
            });
            this.doPostUpdateActions();
        });

        // Mount Obsidian-native HUD controls
        this.mountHudControls(engine);

        // Attach PinDropController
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

        // Hydrate remote vector styles and hybrid vector label overlays asynchronously via CORS-free requestUrl
        this.activeBasemapKey = this.computeBasemapCacheKey(
            initialSource,
            isDark,
        );
        if (
            isRemoteVectorStyle ||
            (initialSource.hybridLabelStyleUrl?.trim() &&
                !this.activeOfflineOnly)
        ) {
            void this.applyBasemapForState(this.state, true);
        }
    }

    private mountHudControls(engine: MapEngine): void {
        if (this.viewSettings.showLockButton) {
            this.display.lockControl = new LockControl(
                { position: 'top-right' },
                this,
                this.app,
                this.settings,
            );
            engine.addControl(this.display.lockControl, 'top-right');
        }

        if (this.viewSettings.showSearch) {
            this.display.searchControls = new SearchControl(
                { position: 'top-right' },
                this,
                this.app,
                this.plugin,
                this.settings,
            );
            engine.addControl(this.display.searchControls, 'top-right');
        }

        if (this.viewSettings.showRouting) {
            this.display.routingControls = new RoutingControl(
                { position: 'top-right' },
                this,
                this.app,
                this.plugin,
                this.settings,
            );
            engine.addControl(this.display.routingControls, 'top-right');
        }

        if (
            this.viewSettings.showRealTimeButton &&
            this.settings.supportRealTimeGeolocation
        ) {
            this.display.realTimeControls = new RealTimeControl(
                { position: 'top-right' },
                this,
                this.app,
                this.settings,
            );
            engine.addControl(this.display.realTimeControls, 'top-right');
        }

        if (this.viewSettings.showPinDropControls) {
            if (this.settings.supportRealTimeGeolocation) {
                this.display.gpsPinControl = new GpsPinDropControl(
                    { position: 'top-right' },
                    this,
                );
                engine.addControl(this.display.gpsPinControl, 'top-right');
            }
            this.display.thumbPinControl = new ThumbPinDropControl(
                { position: 'top-right' },
                this,
            );
            engine.addControl(this.display.thumbPinControl, 'top-right');
        }

        if (this.viewSettings.showEdit) {
            this.display.editControl = new EditControl(
                { position: 'top-right' },
                this,
                this.app,
                this.settings,
            );
            engine.addControl(this.display.editControl, 'top-right');
        }

        this.display.fullscreenControl = new MvFullscreenControl({
            targetElement: this.display.viewDiv ?? undefined,
        });
        engine.addControl(this.display.fullscreenControl, 'top-right');

        this.mountZoomCompassControl();

        this.display.scaleBarControl = new MvScaleBarControl({
            unit: 'metric',
            clickableToggleUnit: true,
        });
        engine.addControl(this.display.scaleBarControl, 'bottom-left');

        if (
            this.viewSettings.showView ||
            this.viewSettings.viewTabType === 'regular'
        ) {
            this.display.basemapSwitcherControl =
                new MvBasemapQuickSwitcherControl({
                    sources: this.settings.mapSources,
                    activeIndex: this.state?.chosenMapSource ?? 0,
                    hybridOverlayOpacity: this.hybridOverlayOpacity,
                    onSelectSource: (index) => {
                        this.highLevelSetViewState({ chosenMapSource: index });
                    },
                    onHybridOpacityChange: (opacity) => {
                        this.setHybridOverlayOpacity(opacity);
                    },
                });
            engine.addControl(
                this.display.basemapSwitcherControl,
                'bottom-left',
            );
        }
    }

    private mountZoomCompassControl(): void {
        if (!this._isOpen || !this.engine) return;
        if (this.viewSettings.showZoomButtons && !this.state?.lock) {
            this.display.zoomCompassControl = new MvZoomCompassControl({
                showZoom: true,
                showCompass: true,
                showPitchToggle: true,
                skipAnimations: Boolean(this.viewSettings.skipAnimations),
            });
            this.engine.addControl(
                this.display.zoomCompassControl,
                'bottom-right',
            );
        }
    }

    private teardownEngineStack(): void {
        const engine = this.engine;
        const removeCtrl = (ctrl: IControl | null) => {
            if (ctrl && engine) {
                try {
                    engine.removeControl(ctrl);
                } catch {
                    // Ignore already-detached controls during teardown.
                }
            }
        };

        removeCtrl(this.display.legendControl);
        this.display.legendControl = null;
        removeCtrl(this.display.addFileControl);
        this.display.addFileControl = null;
        removeCtrl(this.display.editControl);
        this.display.editControl = null;
        removeCtrl(this.display.lockControl);
        this.display.lockControl = null;
        removeCtrl(this.display.searchControls);
        this.display.searchControls = null;
        removeCtrl(this.display.routingControls);
        this.display.routingControls = null;
        removeCtrl(this.display.realTimeControls);
        this.display.realTimeControls = null;
        removeCtrl(this.display.gpsPinControl);
        this.display.gpsPinControl = null;
        removeCtrl(this.display.thumbPinControl);
        this.display.thumbPinControl = null;
        removeCtrl(this.display.zoomCompassControl);
        this.display.zoomCompassControl = null;
        removeCtrl(this.display.fullscreenControl);
        this.display.fullscreenControl = null;
        removeCtrl(this.display.scaleBarControl);
        this.display.scaleBarControl = null;
        removeCtrl(this.display.basemapSwitcherControl);
        this.display.basemapSwitcherControl = null;

        this.drawController?.dispose();
        this.drawController = null;
        this.display.drawController = null;

        this.interaction?.dispose();
        this.interaction = null;
        this.display.interaction = null;

        this.markersGpu?.dispose();
        this.markersGpu = null;
        this.display.markersGpu = null;

        this.geojsonGpu?.dispose();
        this.geojsonGpu = null;
        this.display.geojsonGpu = null;

        if (this.engine) {
            this.engine.destroy();
            this.engine = null;
        }
        this.display.engine = null;
        this.display.map = null;
        this.activeBasemapKey = '';
    }

    /**
     * Resolves the effective zero-leak `offlineOnly` firewall state for a basemap source.
     *
     * @remarks
     * Local `.pmtiles` archives default to `true` (`source.offlineOnly ?? true`) so
     * offline vector maps never leak outbound requests unless the user explicitly opts out;
     * raster and remote `vector-style` sources default to `false` (`Boolean(source.offlineOnly)`).
     *
     * @param source Candidate basemap {@link TileSource}, or `undefined`.
     * @returns Effective `offlineOnly` boolean.
     */
    private resolveSourceOfflineOnly(source: TileSource | undefined): boolean {
        if (!source) return false;
        return getMapSourceType(source) === 'pmtiles'
            ? (source.offlineOnly ?? true)
            : Boolean(source.offlineOnly);
    }

    private computeBasemapCacheKey(
        source: TileSource,
        isDark: boolean,
    ): string {
        return [
            source.name,
            source.type ?? 'raster',
            source.urlLight ?? '',
            source.urlDark ?? '',
            source.hybridLabelStyleUrl ?? '',
            source.vectorFlavor ?? '',
            source.localGlyphsPath ?? '',
            String(this.resolveSourceOfflineOnly(source)),
            String(Boolean(this.settings.cacheAllTiles)),
            String(isDark),
        ].join('|');
    }

    private prepareBasemapBundleOptions(source: TileSource, isDark: boolean) {
        const sourceType = getMapSourceType(source);
        const offlineOnly = this.resolveSourceOfflineOnly(source);
        const effectiveUrl =
            isDark && source.urlDark?.trim()
                ? source.urlDark.trim()
                : (source.urlLight ?? '').trim();

        let pmtilesUrl: string | undefined;
        let glyphsProtocolTemplate: string | undefined;
        let useOfflineProtocol = false;
        let offlineSourceKey: string | undefined;
        let subdomains: string[] | undefined;

        if (sourceType === 'pmtiles' && effectiveUrl) {
            pmtilesUrl = registerPMTilesArchive(
                effectiveUrl,
                this.app,
                offlineOnly,
            );
            if (source.localGlyphsPath?.trim()) {
                glyphsProtocolTemplate = registerLocalGlyphRootTemplate(
                    source.localGlyphsPath.trim(),
                    this.app,
                );
            }
        } else if (sourceType === 'raster' && effectiveUrl) {
            subdomains = getTileSubdomains(effectiveUrl);
            const registered = registerOfflineTileSource({
                urlTemplate: effectiveUrl,
                subdomains,
                offlineOnly,
                cacheAllTiles: Boolean(this.settings.cacheAllTiles),
            });
            useOfflineProtocol = true;
            offlineSourceKey = registered.sourceKey;
        }

        return {
            pmtilesUrl,
            glyphsProtocolTemplate,
            useOfflineProtocol,
            offlineSourceKey,
            offlineOnly,
            hybridOverlayOpacity: this.hybridOverlayOpacity,
            subdomains,
        };
    }

    private buildInitialBasemapBundleSync(
        source: TileSource,
        isDark: boolean,
    ): BasemapLayerBundle | null {
        try {
            const opts = this.prepareBasemapBundleOptions(source, isDark);
            const bundle = buildPersistentBasemapBundle(source, isDark, opts);
            const maxNative = source.maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM;
            bundle.maxZoom = this.settings.letZoomBeyondMax
                ? consts.MAX_ZOOM
                : maxNative;
            return bundle;
        } catch (err) {
            logWarn(
                'map:basemap',
                'Failed to build initial basemap bundle synchronously',
                { sourceName: source.name, error: String(err) },
            );
            return null;
        }
    }

    private async applyBasemapForState(
        state: MapState,
        force: boolean,
    ): Promise<void> {
        if (!this._isOpen || !this.engine) return;
        const source = this.getMapSource(state);
        this.activeOfflineOnly = this.resolveSourceOfflineOnly(source);
        this.engine.setOfflineOnly(this.activeOfflineOnly);
        const isDark = this.isDarkMode(this.settings);
        const key = this.computeBasemapCacheKey(source, isDark);
        if (!force && key === this.activeBasemapKey) return;

        const seq = ++this.basemapRequestSeq;
        this.activeBasemapKey = key;

        try {
            const opts = this.prepareBasemapBundleOptions(source, isDark);
            const bundle = await resolvePersistentBasemapBundle(
                source,
                isDark,
                opts,
            );
            if (
                !this._isOpen ||
                !this.engine ||
                seq !== this.basemapRequestSeq
            ) {
                return;
            }
            const maxNative = source.maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM;
            bundle.maxZoom = this.settings.letZoomBeyondMax
                ? consts.MAX_ZOOM
                : maxNative;
            this.engine.setBasemap(bundle);
            this.display.basemapSwitcherControl?.setSources(
                this.settings.mapSources,
                state.chosenMapSource ?? 0,
            );
        } catch (err) {
            logError('map:basemap', 'Failed to switch basemap bundle', {
                error: err instanceof Error ? err.message : String(err),
                containerId: this.mapContainerId,
                sourceName: source.name,
            });
        }
    }

    // ========================================================================
    // Internal GPU Data Assembly (GeoJSON, Markers, Links, Routes)
    // ========================================================================

    private getActiveGeoJsonLayers(): GeoJsonLayer[] {
        const list: GeoJsonLayer[] = [];
        for (const layer of this.display.layers.layers) {
            if (layer instanceof GeoJsonLayer) list.push(layer);
        }
        return list;
    }

    private getActiveFileMarkers(): FileMarker[] {
        const list: FileMarker[] = [];
        for (const layer of this.display.layers.layers) {
            if (layer instanceof FileMarker) list.push(layer);
        }
        return list;
    }

    private syncGeoJsonLayersToGpu(
        geoJsonLayers: readonly GeoJsonLayer[],
        fileMarkers: readonly FileMarker[],
    ): void {
        if (!this.geojsonGpu) return;

        const hiddenSet = new Set(this.state?.hiddenLayers ?? []);
        const hidePoints = Boolean(this.state?.hideGeoJsonPoints);
        const showCameraFovs = Boolean(this.state?.showCameraFovs);

        let activeQuery: Query | null = null;
        if (this.state?.query && this.state.query.trim().length > 0) {
            try {
                activeQuery = new Query(this.app, this.state.query);
            } catch {
                activeQuery = null;
            }
        }

        const orderIndexMap = new Map<string, number>();
        for (let i = 0; i < this.layerOrderOverride.length; i++) {
            orderIndexMap.set(this.layerOrderOverride[i], i);
        }

        const inputs: GeoJsonGpuInput[] = [];
        for (let i = 0; i < geoJsonLayers.length; i++) {
            const layer = geoJsonLayers[i];
            const filePath = layer.file?.path ?? layer.id;
            const visible = this.layerVisibilityOverrides.has(layer.id)
                ? Boolean(this.layerVisibilityOverrides.get(layer.id))
                : !hiddenSet.has(filePath);
            const opacityMultiplier =
                this.state?.layerOpacities?.[filePath] ?? 1;
            const explicitOverride = this.layerStyleOverrides.get(layer.id);

            const styleOverride: GeoJsonGpuStyleOverride = {
                strokeColor: layer.pathOptions?.color,
                fillColor: layer.pathOptions?.fillColor,
                strokeOpacity: layer.pathOptions?.opacity,
                opacityMultiplier,
                hiddenSubGroups: hiddenSet,
                hidePoints,
                hideFov: !showCameraFovs,
                showFovMidpointBadges: showCameraFovs,
                ...explicitOverride,
            };

            let payload: GeoJSON | null | undefined = layer.geojson;
            if (activeQuery && payload) {
                const fc = normalizeToFeatureCollection(payload);
                const kept: Feature<Geometry>[] = [];
                for (let fIdx = 0; fIdx < fc.features.length; fIdx++) {
                    const feat = fc.features[fIdx];
                    if (
                        feat &&
                        hasRenderableFiniteGeometry(feat.geometry) &&
                        activeQuery.testLayer(layer, feat)
                    ) {
                        kept.push({
                            ...feat,
                            properties: {
                                ...(feat.properties ?? {}),
                                _mvOrigFeatureIndex: fIdx,
                            },
                        });
                    }
                }
                payload = {
                    type: 'FeatureCollection',
                    features: kept,
                };
            }

            inputs.push({
                layerId: layer.id,
                filePath,
                geojson: payload,
                visible,
                zOrder: orderIndexMap.get(layer.id) ?? i,
                styleOverride,
            });
        }

        // Synthesize virtual FOV features for frontmatter-annotated Markdown notes
        if (showCameraFovs) {
            const noteFovFeatures: Feature<Point>[] = [];
            const seenNotePaths = new Set<string>();
            for (const marker of fileMarkers) {
                if (!marker.location || marker.fileLocation !== undefined) {
                    continue;
                }
                const notePath = marker.file?.path;
                if (!notePath || seenNotePaths.has(notePath)) continue;
                const fm = this.app.metadataCache.getFileCache(marker.file)
                    ?.frontmatter as Record<string, unknown> | undefined;
                const spec = extractFovSpecFromProperties(fm);
                if (spec) {
                    seenNotePaths.add(notePath);
                    noteFovFeatures.push({
                        type: 'Feature',
                        geometry: {
                            type: 'Point',
                            coordinates: marker.location.toLngLat(),
                        },
                        properties: {
                            ...(fm ?? {}),
                            name: marker.name,
                            'marker-shape': 'none',
                        },
                    });
                }
            }
            if (noteFovFeatures.length > 0) {
                inputs.push({
                    layerId: NOTE_FOV_VIRTUAL_LAYER_ID,
                    filePath: NOTE_FOV_VIRTUAL_LAYER_ID,
                    geojson: {
                        type: 'FeatureCollection',
                        features: noteFovFeatures,
                    },
                    visible: true,
                    zOrder: inputs.length + 1000,
                    styleOverride: {
                        hidePoints: true,
                        hideFov: false,
                        showFovMidpointBadges: true,
                    },
                });
            }
        }

        this.geojsonGpu.syncLayers(inputs);
    }

    private fileMarkerToGpuInput(marker: FileMarker): GpuMarkerInput {
        const title =
            marker.extraName ||
            marker.file?.basename ||
            marker.file?.name ||
            'Marker';
        const subtitle =
            marker.inlineNote || extractParentFolder(marker.file?.path);
        return {
            id: marker.id,
            location: marker.location,
            title,
            subtitle,
            tags: marker.tags.length > 0 ? marker.tags : undefined,
            icon: marker.toPinSpriteSpec(),
            opacity: marker.opacity,
            label: marker.name,
            draggable: Boolean(this.state?.editMode),
            data: marker,
        };
    }

    private floatingMarkerToGpuInput(
        marker: FloatingMarker,
    ): GpuMarkerInput | null {
        if (!marker.location || !GeoLatLng.isFinite(marker.location)) {
            return null;
        }
        return {
            id:
                marker.id ||
                `floating:${marker.location.lat},${marker.location.lng}`,
            location: marker.location,
            title: marker.header || marker.name || 'Pin',
            subtitle: marker.description || undefined,
            icon: toPinSpriteSpec(marker.iconOptions, marker.badgeOptions),
            opacity: 1,
            data: marker,
        };
    }

    private buildGpuLinksFromMarkers(
        fileMarkers: readonly FileMarker[],
    ): GpuLinkEdgeInput[] {
        if (!this.state?.showLinks) return [];
        const links: GpuLinkEdgeInput[] = [];
        const seen = new Set<string>();
        const color = this.state.linkColor || '#64748b';

        for (const marker of fileMarkers) {
            for (const edge of marker.edges) {
                if (seen.has(edge.id)) continue;
                seen.add(edge.id);
                links.push({
                    id: edge.id,
                    fromId: edge.fromId,
                    toId: edge.toId,
                    from: edge.marker1.location,
                    to: edge.marker2.location,
                    color,
                    width: 1.6,
                    opacity: 0.78,
                });
            }
        }
        return links;
    }

    private buildOrderRoutesFromMarkers(
        fileMarkers: readonly FileMarker[],
    ): GpuRouteInput[] {
        if (!this.state?.connectOrder) return [];
        const byFile = new Map<string, FileMarker[]>();
        for (const marker of fileMarkers) {
            if (marker.file && marker.fileLine !== undefined) {
                const bucket = byFile.get(marker.file.path) ?? [];
                bucket.push(marker);
                byFile.set(marker.file.path, bucket);
            }
        }
        const routes: GpuRouteInput[] = [];
        const color = this.state.linkColor || '#2563eb';
        for (const [filePath, list] of byFile.entries()) {
            if (list.length < 2) continue;
            list.sort(
                (a, b) =>
                    (a.fileLine ?? 0) - (b.fileLine ?? 0) ||
                    (a.fileLocation ?? 0) - (b.fileLocation ?? 0),
            );
            routes.push({
                id: `order:${filePath}`,
                coordinates: list.map((m) => m.location),
                color,
                width: 3,
                opacity: 0.72,
            });
        }
        return routes;
    }

    private syncCalculatedRoutesToGpu(): void {
        if (!this.markersGpu) return;
        const allRoutes: GpuRouteInput[] = [];
        for (let i = 0; i < this.display.calculatedRoutes.length; i++) {
            const fp = this.display.calculatedRoutes[i];
            const prefix = fp.id || `mv-calc-route-${i}`;
            allRoutes.push(...buildGpuRoutesFromFloatingPath(fp, prefix));
        }
        this.markersGpu.setCalculatedRoutes(allRoutes);
    }

    private syncSpecialPinsToGpu(): void {
        if (!this.markersGpu) return;
        if (this.display.searchResult?.location) {
            this.markersGpu.setSearchPin(
                this.display.searchResult.location,
                this.display.searchResult.header,
            );
        }
        if (this.display.routingSource?.location) {
            this.markersGpu.setRoutingOriginPin(
                this.display.routingSource.location,
                this.display.routingSource.header,
            );
        }
    }

    // ========================================================================
    // Interactive Hit-Testing, Popups, Elevation Scrubbing & Cluster Picker
    // ========================================================================

    private initPopupHost(): void {
        if (!this.display.viewDiv) return;
        const popupDiv = this.display.viewDiv.createDiv();
        popupDiv.addClasses([
            'mv-marker-popup-container',
            'popover',
            'hover-popup',
        ]);
        this.display.popupDiv = popupDiv;

        this.popupMouseEnterListener = () => {
            this.isPointerOverPopup = true;
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.corridorTracker.reset();
        };
        this.popupMouseLeaveListener = () => {
            this.isPointerOverPopup = false;
            this.corridorTracker.reset();
            if (!this.popupPinned && !utils.isMobile(this.app)) {
                this.scheduleHoverPopupClose();
            }
        };
        popupDiv.addEventListener('mouseenter', this.popupMouseEnterListener);
        popupDiv.addEventListener('mouseleave', this.popupMouseLeaveListener);

        this.popupPointerMoveListener = (ev: PointerEvent) => {
            this.handlePopupPointerMove(ev);
        };
        this.popupPointerMoveEl = this.display.viewDiv;
        this.display.viewDiv.addEventListener(
            'pointermove',
            this.popupPointerMoveListener,
            { passive: true },
        );

        if (!utils.isMobile(this.app)) {
            const dummyAnchor = this.display.viewDiv.createDiv('mv-hidden');
            this.display.popperInstance = createPopper(dummyAnchor, popupDiv, {
                placement: 'top',
                modifiers: [
                    {
                        name: 'flip',
                        options: {
                            fallbackPlacements: ['bottom', 'right', 'left'],
                        },
                    },
                    {
                        name: 'preventOverflow',
                        options: {
                            boundary: this.display.viewDiv,
                            padding: 8,
                        },
                    },
                    {
                        name: 'offset',
                        options: { offset: [0, 6] },
                    },
                ],
            });
        }
    }

    private destroyPopupHost(): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();

        if (this.popupPointerMoveEl && this.popupPointerMoveListener) {
            this.popupPointerMoveEl.removeEventListener(
                'pointermove',
                this.popupPointerMoveListener,
            );
        }
        this.popupPointerMoveEl = null;
        this.popupPointerMoveListener = null;

        if (this.display.popupDiv) {
            if (this.popupMouseEnterListener) {
                this.display.popupDiv.removeEventListener(
                    'mouseenter',
                    this.popupMouseEnterListener,
                );
            }
            if (this.popupMouseLeaveListener) {
                this.display.popupDiv.removeEventListener(
                    'mouseleave',
                    this.popupMouseLeaveListener,
                );
            }
        }
        this.popupMouseEnterListener = null;
        this.popupMouseLeaveListener = null;
        this.isPointerOverPopup = false;

        if (this.display.popperInstance) {
            this.display.popperInstance.destroy();
            this.display.popperInstance = null;
        }
    }

    private clearHoverCloseTimer(): void {
        if (this.hoverCloseTimer !== null) {
            const ownerWin = this.hoverCloseTimerWin ?? this.getOwnerWindow();
            ownerWin.clearTimeout(this.hoverCloseTimer);
            this.hoverCloseTimer = null;
            this.hoverCloseTimerWin = null;
        }
    }

    private clearCorridorStallTimer(): void {
        if (this.corridorStallTimer !== null) {
            const ownerWin =
                this.corridorStallTimerWin ?? this.getOwnerWindow();
            ownerWin.clearTimeout(this.corridorStallTimer);
            this.corridorStallTimer = null;
            this.corridorStallTimerWin = null;
        }
    }

    private clearAreaHoverIntentTimer(): void {
        if (this.areaHoverIntentTimer !== null) {
            const ownerWin =
                this.areaHoverIntentTimerWin ?? this.getOwnerWindow();
            ownerWin.clearTimeout(this.areaHoverIntentTimer);
            this.areaHoverIntentTimer = null;
            this.areaHoverIntentTimerWin = null;
        }
        this.pendingAreaIntentKey = null;
        this.pendingAreaIntentCoord = null;
        this.pendingAreaIntentAnchor = null;
    }

    private scheduleHoverPopupClose(forceReset = true): void {
        if (!forceReset && this.hoverCloseTimer !== null) {
            return;
        }
        this.clearHoverCloseTimer();
        const ownerWin = this.getOwnerWindow();
        this.hoverCloseTimerWin = ownerWin;
        this.hoverCloseTimer = ownerWin.setTimeout(() => {
            this.hoverCloseTimer = null;
            this.hoverCloseTimerWin = null;
            if (!this.popupPinned && !this.isPointerOverPopup) {
                this.closeMarkerPopup(false);
            }
        }, HOVER_POPUP_CLOSE_DELAY_MS);
    }

    private scheduleCorridorStallFallback(): void {
        this.clearCorridorStallTimer();
        const ownerWin = this.getOwnerWindow();
        this.corridorStallTimerWin = ownerWin;
        this.corridorStallTimer = ownerWin.setTimeout(() => {
            this.corridorStallTimer = null;
            this.corridorStallTimerWin = null;
            this.corridorTracker.reset();
            if (!this._isOpen || this.popupPinned || this.isPointerOverPopup) {
                return;
            }
            this.reconcileHoverAfterCorridorUnlock();
        }, CORRIDOR_STALL_TIMEOUT_MS);
    }

    private allowDesktopHoverPopup(): boolean {
        return (
            !utils.isMobile(this.app) &&
            Boolean(
                this.settings.showNoteNamePopup ||
                this.settings.showNotePreview,
            )
        );
    }

    private isHoverPopupVisible(): boolean {
        return Boolean(this.display.popupDiv?.hasClass('visible'));
    }

    private setPopupPinned(pinned: boolean): void {
        this.popupPinned = pinned;
        this.popupComponent?.setPinned?.(pinned);
        this.display.popupDiv?.classList.toggle('mv-popup-pinned', pinned);
        if (pinned) {
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            this.corridorTracker.reset();
        } else if (
            !this.isPointerOverPopup &&
            this.isHoverPopupVisible() &&
            !utils.isMobile(this.app)
        ) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private resolveAreaIntentDelayMs(): number {
        if (!this.isHoverPopupVisible()) {
            return AREA_OPEN_INTENT_MS;
        }
        return this.popupHoverPriority === 'point'
            ? AREA_STEAL_DWELL_MS
            : AREA_SWITCH_DWELL_MS;
    }

    private getHoverTargetKey(target: HitTarget): string | null {
        if (target.kind === 'marker') return `marker:${target.markerId}`;
        if (target.kind === 'geojson-feature') {
            return `geojson:${target.featureKey}`;
        }
        if (target.kind === 'special-pin') {
            return `special:${target.role}:${target.pinId ?? ''}`;
        }
        return null;
    }

    private classifyHoverPriority(target: HitTarget): HoverPriority | null {
        if (target.kind === 'marker' || target.kind === 'special-pin') {
            return 'point';
        }
        if (target.kind === 'geojson-feature') {
            const record = this.geojsonGpu?.getFeatureByKey(target.featureKey);
            const geomType = record?.feature?.geometry?.type;
            if (geomType === 'Point' || geomType === 'MultiPoint') {
                return 'point';
            }
            if (
                geomType === undefined &&
                (target.layerId === 'mv-geo-points-symbols' ||
                    target.layerId === 'mv-geo-points-circles' ||
                    target.layerId === 'mv-geojson-points')
            ) {
                return 'point';
            }
            return 'area';
        }
        return null;
    }

    private resolveViewportPoint(
        coord: GeoLatLng,
        meta?: InteractionEventMeta,
    ): CorridorPoint | null {
        if (isMouseEventLike(meta?.originalEvent)) {
            const { clientX, clientY } = meta.originalEvent;
            if (Number.isFinite(clientX) && Number.isFinite(clientY)) {
                return { x: clientX, y: clientY };
            }
        }
        if (this.engine && this.display.mapDiv) {
            const projected = this.engine.project(coord);
            const mapRect = this.display.mapDiv.getBoundingClientRect();
            const x = mapRect.left + projected.x;
            const y = mapRect.top + projected.y;
            if (Number.isFinite(x) && Number.isFinite(y)) {
                return { x, y };
            }
        }
        return null;
    }

    private evaluateActiveCorridor(
        pointer: CorridorPoint | null,
    ): { locked: boolean; progressed: boolean } | null {
        if (
            !this.isHoverPopupVisible() ||
            this.popupPinned ||
            this.isPointerOverPopup ||
            !this.corridorTracker.isActive() ||
            !this.display.popupDiv ||
            !pointer
        ) {
            return null;
        }
        const rect = this.display.popupDiv.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) {
            return null;
        }
        const evaluation = this.corridorTracker.evaluate(
            pointer,
            rect,
            Date.now(),
        );
        return {
            locked: evaluation.locked,
            progressed: evaluation.progressed,
        };
    }

    private scheduleAreaHoverIntent(
        featureKey: string,
        coord: GeoLatLng,
        anchorPoint: CorridorPoint | null,
        delayMs: number,
    ): void {
        if (
            this.pendingAreaIntentKey === featureKey &&
            this.areaHoverIntentTimer !== null
        ) {
            this.pendingAreaIntentCoord = coord.clone();
            if (anchorPoint) {
                this.pendingAreaIntentAnchor = anchorPoint;
            }
            return;
        }
        this.clearAreaHoverIntentTimer();
        this.pendingAreaIntentKey = featureKey;
        this.pendingAreaIntentCoord = coord.clone();
        this.pendingAreaIntentAnchor = anchorPoint;

        const ownerWin = this.getOwnerWindow();
        this.areaHoverIntentTimerWin = ownerWin;
        this.areaHoverIntentTimer = ownerWin.setTimeout(() => {
            const settledCoord = this.pendingAreaIntentCoord ?? coord;
            const settledAnchor = this.pendingAreaIntentAnchor ?? anchorPoint;
            this.areaHoverIntentTimer = null;
            this.areaHoverIntentTimerWin = null;
            this.pendingAreaIntentKey = null;
            this.pendingAreaIntentCoord = null;
            this.pendingAreaIntentAnchor = null;

            if (
                !this._isOpen ||
                this.popupPinned ||
                this.isPointerOverPopup ||
                !this.allowDesktopHoverPopup()
            ) {
                return;
            }
            if (
                this.lastHoverTarget.kind !== 'geojson-feature' ||
                this.lastHoverTarget.featureKey !== featureKey
            ) {
                return;
            }
            const handle = this.resolveGeoJsonFeatureHandle(
                featureKey,
                settledCoord,
            );
            if (handle) {
                this.showMarkerPopup(handle, settledCoord, false, {
                    anchorPoint: settledAnchor,
                    priority: 'area',
                    targetKey: `geojson:${featureKey}`,
                });
            }
        }, delayMs);
    }

    private openHoverTargetImmediately(
        target: HitTarget,
        meta?: InteractionEventMeta,
        pointerOverride?: CorridorPoint | null,
    ): void {
        if (target.kind === 'marker') {
            const layer = this.display.layers.get(target.markerId);
            if (layer) {
                const anchor =
                    pointerOverride ??
                    this.resolveViewportPoint(target.coord, meta);
                this.showMarkerPopup(layer, target.coord, false, {
                    anchorPoint: anchor,
                    priority: 'point',
                    targetKey: `marker:${target.markerId}`,
                });
            }
            return;
        }
        if (target.kind === 'geojson-feature') {
            const handle = this.resolveGeoJsonFeatureHandle(
                target.featureKey,
                target.coord,
            );
            if (handle) {
                const anchor =
                    pointerOverride ??
                    this.resolveViewportPoint(target.coord, meta);
                this.showMarkerPopup(handle, target.coord, false, {
                    anchorPoint: anchor,
                    priority: this.classifyHoverPriority(target) ?? 'point',
                    targetKey: `geojson:${target.featureKey}`,
                });
            }
            return;
        }
        if (target.kind === 'special-pin') {
            const specialLayer = this.resolveSpecialPinLayer(target.role);
            if (specialLayer) {
                const anchor =
                    pointerOverride ??
                    this.resolveViewportPoint(specialLayer.location, meta);
                this.showMarkerPopup(
                    specialLayer,
                    specialLayer.location,
                    false,
                    {
                        anchorPoint: anchor,
                        priority: 'point',
                        targetKey: `special:${target.role}:${target.pinId ?? ''}`,
                    },
                );
            }
        }
    }

    private reconcileHoverAfterCorridorUnlock(
        pointer?: CorridorPoint | null,
    ): void {
        const currentTarget = this.lastHoverTarget;
        const currentKey = this.getHoverTargetKey(currentTarget);
        if (currentKey !== null && currentKey === this.popupHoverTargetKey) {
            return;
        }
        const priority = this.classifyHoverPriority(currentTarget);
        if (priority === 'point' && this.allowDesktopHoverPopup()) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.openHoverTargetImmediately(
                currentTarget,
                this.lastHoverMeta,
                pointer,
            );
            return;
        }
        if (
            priority === 'area' &&
            currentTarget.kind === 'geojson-feature' &&
            this.allowDesktopHoverPopup()
        ) {
            const delayMs = this.resolveAreaIntentDelayMs();
            const anchor =
                pointer ??
                this.resolveViewportPoint(
                    currentTarget.coord,
                    this.lastHoverMeta,
                );
            this.scheduleAreaHoverIntent(
                currentTarget.featureKey,
                currentTarget.coord,
                anchor,
                delayMs,
            );
            if (this.isHoverPopupVisible()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }
        if (this.isHoverPopupVisible() && !utils.isMobile(this.app)) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private handlePopupPointerMove(ev: PointerEvent): void {
        if (!this._isOpen || utils.isMobile(this.app)) return;
        const pointer: CorridorPoint = { x: ev.clientX, y: ev.clientY };

        if (
            this.pendingAreaIntentKey !== null &&
            this.lastHoverTarget.kind === 'geojson-feature' &&
            this.lastHoverTarget.featureKey === this.pendingAreaIntentKey
        ) {
            this.pendingAreaIntentAnchor = pointer;
            if (this.engine && this.display.mapDiv) {
                const mapRect = this.display.mapDiv.getBoundingClientRect();
                this.pendingAreaIntentCoord = this.engine.unproject({
                    x: ev.clientX - mapRect.left,
                    y: ev.clientY - mapRect.top,
                });
            }
        }

        if (
            this.popupPinned ||
            this.isPointerOverPopup ||
            !this.isHoverPopupVisible() ||
            !this.corridorTracker.isActive()
        ) {
            return;
        }

        const evalRes = this.evaluateActiveCorridor(pointer);
        if (!evalRes) return;
        if (evalRes.locked) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            if (evalRes.progressed || this.corridorStallTimer === null) {
                this.scheduleCorridorStallFallback();
            }
            return;
        }

        this.corridorTracker.reset();
        this.clearCorridorStallTimer();
        this.reconcileHoverAfterCorridorUnlock(pointer);
    }

    private resolveCoordForLayer(
        layer: BaseGeoLayer,
        override?: LatLngInput,
    ): GeoLatLng | null {
        if (override && GeoLatLng.isFinite(override)) {
            return toGeoLatLng(override);
        }
        if (layer instanceof FileMarker || layer instanceof FloatingMarker) {
            return layer.location ? layer.location.clone() : null;
        }
        if (layer instanceof GeoJsonFeatureHandle) {
            if (layer.location) return layer.location.clone();
            const first = extractFirstFiniteGeoJsonCoord(
                layer.feature?.geometry,
            );
            if (first) return first;
        }
        const bounds = layer.getBounds();
        if (bounds && bounds.isValid()) {
            return bounds.getCenter();
        }
        return this.getMapCenter();
    }

    private resolveGeoJsonFeatureHandle(
        featureKey: string,
        fallbackCoord?: GeoLatLng,
    ): GeoJsonFeatureHandle | null {
        const record = this.geojsonGpu?.getFeatureByKey(featureKey);
        if (!record) return null;
        const parent = this.display.layers.get(record.layerId);
        if (!parent || !(parent instanceof GeoJsonLayer)) return null;

        const props = (record.feature?.properties ?? {}) as Record<
            string,
            unknown
        >;
        const origIdx =
            typeof props._mvOrigFeatureIndex === 'number' &&
            Number.isInteger(props._mvOrigFeatureIndex)
                ? props._mvOrigFeatureIndex
                : record.featureIndex;

        const lazyAnchor = (): GeoLatLng | null => {
            if (fallbackCoord && GeoLatLng.isFinite(fallbackCoord)) {
                return fallbackCoord.clone();
            }
            const b = computeGeoJsonBounds(record.feature);
            if (b && b.isValid()) return b.getCenter();
            return extractFirstFiniteGeoJsonCoord(record.feature?.geometry);
        };

        return new GeoJsonFeatureHandle(
            parent,
            record.feature,
            origIdx,
            lazyAnchor,
            record.resolvedStyle,
        );
    }

    private showMarkerPopup(
        layer: BaseGeoLayer,
        coord: GeoLatLng,
        pinned: boolean,
        hoverOpts?: HoverPopupOptions,
    ): void {
        if (
            this.inDragMode ||
            !this._isOpen ||
            !this.engine ||
            !this.display.popupDiv
        ) {
            return;
        }
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.closeMarkerPopup(true);
        this.popupPinned = pinned;
        this.popupHoverPriority = pinned ? null : (hoverOpts?.priority ?? null);
        this.popupHoverTargetKey = pinned
            ? null
            : (hoverOpts?.targetKey ?? null);
        this.display.popupLayer = layer;

        const component = mount(MarkerPopup, {
            target: this.display.popupDiv,
            props: {
                plugin: this.plugin,
                app: this.app,
                settings: this.settings,
                view: this,
                layer,
                isPinned: pinned,
                onTogglePin: () => {
                    this.setPopupPinned(!this.popupPinned);
                },
                onOpenMenu: (ev: MouseEvent) => {
                    this.setPopupPinned(true);
                    this.openLayerContextMenu(layer, coord, ev);
                },
                doClose: () => {
                    this.closeMarkerPopup(true);
                },
                onScrubCoord: (
                    scrubCoord: { lat: number; lng: number } | null,
                ) => {
                    this.markersGpu?.setElevationScrubCoord(
                        scrubCoord
                            ? geoLatLng(scrubCoord.lat, scrubCoord.lng)
                            : null,
                    );
                },
            },
        }) as MarkerPopupComponentApi;
        this.popupComponent = component;
        this.display.popupElementUnmount = () => {
            void unmount(component);
        };

        this.display.popupDiv.addClass('visible');
        this.display.popupDiv.classList.toggle('mv-popup-pinned', pinned);
        if (this.display.popperInstance && !utils.isMobile(this.app)) {
            const virtualAnchor: VirtualElement = createMapVirtualAnchor(
                this.engine,
                coord,
            );
            this.display.popperInstance.state.elements.reference =
                virtualAnchor;
            this.display.popperInstance.forceUpdate();
        } else {
            this.display.popupDiv.addClass('simple-placement');
        }

        if (!pinned && !utils.isMobile(this.app)) {
            const anchorPoint =
                hoverOpts?.anchorPoint ?? this.resolveViewportPoint(coord);
            if (anchorPoint) {
                const rect = this.display.popupDiv.getBoundingClientRect();
                const validRect =
                    rect.width > 0 || rect.height > 0 ? rect : null;
                this.corridorTracker.start(anchorPoint, validRect, Date.now());
            }
        }

        if (
            this.settings.showNativeObsidianHoverPopup &&
            layer instanceof FileMarker &&
            this.display.mapDiv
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
            this.app.workspace.trigger(
                'link-hover',
                this.display.mapDiv,
                this.display.mapDiv,
                layer.file.path,
                '',
                previewDetails,
            );
        }
    }

    private closeMarkerPopup(hardClose: boolean): void {
        this.clearHoverCloseTimer();
        this.clearCorridorStallTimer();
        this.clearAreaHoverIntentTimer();
        this.corridorTracker.reset();
        this.popupHoverPriority = null;
        this.popupHoverTargetKey = null;
        this.popupPinned = false;
        this.markersGpu?.setElevationScrubCoord(null);
        this.display.popupDiv?.removeClass('visible');
        this.display.popupDiv?.removeClass('mv-popup-pinned');
        if (hardClose) {
            this.display.popupLayer = null;
            this.popupComponent = null;
            if (this.display.popupElementUnmount) {
                this.display.popupElementUnmount();
                this.display.popupElementUnmount = null;
            }
        }
    }

    private async resolveClusterHoverPreview(
        clusterId: number,
        pointCount: number,
    ): Promise<ClusterHoverPreview | null> {
        if (
            !this._isOpen ||
            !this.markersGpu ||
            !this.settings.showClusterPreview ||
            utils.isMobile(this.app) ||
            this.display.clusterPickerEl
        ) {
            return null;
        }
        const preview = await this.markersGpu.getClusterHoverPreview(
            clusterId,
            pointCount,
        );
        if (!preview || preview.count <= 0) return null;
        return {
            count: preview.count,
            items: preview.titles.map((title, idx) => ({
                title,
                color: preview.colors[idx],
            })),
        };
    }

    private handleHoverChange(
        next: HitTarget,
        prev: HitTarget,
        meta?: InteractionEventMeta,
    ): void {
        if (!this._isOpen || !this.engine) return;
        if (this.drawController?.isActive()) return;

        this.lastHoverTarget = next;
        this.lastHoverMeta = meta;

        if (
            prev.kind === 'marker' &&
            (next.kind !== 'marker' || next.markerId !== prev.markerId)
        ) {
            if (next.kind !== 'marker') {
                this.markersGpu?.setHoveredMarker(null);
            }
        }
        if (
            prev.kind === 'geojson-feature' &&
            (next.kind !== 'geojson-feature' ||
                next.featureKey !== prev.featureKey)
        ) {
            if (next.kind !== 'geojson-feature') {
                this.geojsonGpu?.setHoveredFeature(null);
            }
        }

        if (next.kind === 'marker') {
            this.markersGpu?.setHoveredMarker(next.markerId);
        } else if (next.kind === 'geojson-feature') {
            this.geojsonGpu?.setHoveredFeature(next.featureKey);
        }

        // On-card immunity and pinned immunity: never close or hijack while over card or pinned
        if (this.popupPinned || this.isPointerOverPopup) {
            return;
        }

        const allowDesktopHoverPopup = this.allowDesktopHoverPopup();
        if (!allowDesktopHoverPopup) {
            this.clearAreaHoverIntentTimer();
            if (this.isHoverPopupVisible() && !utils.isMobile(this.app)) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        const nextKey = this.getHoverTargetKey(next);
        const pointer = meta
            ? this.resolveViewportPoint(meta.coord, meta)
            : null;

        // Re-entering or staying on the same target keeps the current popup mounted without flicker
        if (
            this.isHoverPopupVisible() &&
            nextKey !== null &&
            nextKey === this.popupHoverTargetKey
        ) {
            this.clearHoverCloseTimer();
            this.clearCorridorStallTimer();
            this.clearAreaHoverIntentTimer();
            if (pointer && this.display.popupDiv) {
                const rect = this.display.popupDiv.getBoundingClientRect();
                const validRect =
                    rect.width > 0 || rect.height > 0 ? rect : null;
                this.corridorTracker.start(pointer, validRect, Date.now());
            }
            return;
        }

        // Safe-Corridor lock + lava-floor immunity while traversing from pin to popup card
        const corridorEval = this.evaluateActiveCorridor(pointer);
        if (corridorEval?.locked) {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            if (corridorEval.progressed || this.corridorStallTimer === null) {
                this.scheduleCorridorStallFallback();
            }
            return;
        }
        if (corridorEval && !corridorEval.locked) {
            this.corridorTracker.reset();
            this.clearCorridorStallTimer();
        }

        const nextPriority = this.classifyHoverPriority(next);
        if (nextPriority === 'point') {
            this.clearHoverCloseTimer();
            this.clearAreaHoverIntentTimer();
            this.clearCorridorStallTimer();
            this.openHoverTargetImmediately(next, meta, pointer);
            return;
        }

        if (nextPriority === 'area' && next.kind === 'geojson-feature') {
            const delayMs = this.resolveAreaIntentDelayMs();
            this.scheduleAreaHoverIntent(
                next.featureKey,
                next.coord,
                pointer,
                delayMs,
            );
            if (this.isHoverPopupVisible()) {
                this.scheduleHoverPopupClose(false);
            }
            return;
        }

        this.clearAreaHoverIntentTimer();
        if (this.isHoverPopupVisible() && !utils.isMobile(this.app)) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private handleCanvasLeave(): void {
        if (!this._isOpen) return;
        this.markersGpu?.setHoveredMarker(null);
        this.geojsonGpu?.setHoveredFeature(null);
        this.interaction?.hideClusterHoverTooltip();
        this.clearAreaHoverIntentTimer();
        if (
            !this.popupPinned &&
            !this.isPointerOverPopup &&
            this.isHoverPopupVisible()
        ) {
            this.scheduleHoverPopupClose(false);
        }
    }

    private handleMapClick(
        target: HitTarget,
        meta: InteractionEventMeta,
    ): void {
        if (!this._isOpen || !this.engine) return;
        if (this.drawController?.isActive()) return;

        if (target.kind === 'cluster') {
            this.closeMarkerPopup(true);
            void this.handleClusterClick(target.clusterId, target.coord);
            return;
        }

        if (target.kind === 'marker') {
            this.closeClusterPicker();
            const layer = this.display.layers.get(target.markerId);
            if (!layer) return;

            if (
                this.state.listMode &&
                !this.state.lock &&
                layer instanceof FileMarker &&
                layer.fileLine !== undefined &&
                this.pinDropController
            ) {
                this.closeMarkerPopup(true);
                this.pinDropController.openExistingMarker(layer);
                return;
            }

            if (utils.isMobile(this.app)) {
                this.setHighlight(layer);
                this.showMarkerPopup(layer, target.coord, true);
                return;
            }

            if (layer instanceof FileMarker) {
                const mouseEv = isMouseEventLike(meta.originalEvent)
                    ? meta.originalEvent
                    : undefined;
                const openMode = mouseEv
                    ? utils.mouseEventToOpenMode(
                          this.settings,
                          mouseEv,
                          'openNote',
                      )
                    : this.settings.markerClickBehavior || 'dedicatedPane';
                void this.goToMarker(layer, openMode, true);
            } else {
                this.setHighlight(layer);
                this.showMarkerPopup(layer, target.coord, true);
            }
            return;
        }

        if (target.kind === 'geojson-feature') {
            this.closeClusterPicker();
            const handle = this.resolveGeoJsonFeatureHandle(
                target.featureKey,
                target.coord,
            );
            if (!handle) return;

            if (this.awaitingFeaturePickForEdit && this.state?.editMode) {
                this.startEditingGeoJsonFeature(
                    handle.parentLayer,
                    handle.featureIndex,
                );
                return;
            }

            this.setHighlight(handle);
            this.showMarkerPopup(handle, target.coord, true);
            return;
        }

        if (target.kind === 'special-pin') {
            this.closeClusterPicker();
            const specialLayer = this.resolveSpecialPinLayer(target.role);
            if (specialLayer) {
                this.showMarkerPopup(specialLayer, specialLayer.location, true);
            }
            return;
        }

        // Empty map click dismisses active pickers, popups, and highlights
        this.awaitingFeaturePickForEdit = false;
        this.closeClusterPicker();
        this.interaction?.hideClusterHoverTooltip();
        this.setHighlight(null);
        this.closeMarkerPopup(true);
    }

    private handleMapContextMenu(
        target: HitTarget,
        meta: InteractionEventMeta,
    ): void {
        if (!this._isOpen || !this.engine) return;
        if (this.pinDropController?.shouldSuppressContextMenu()) return;

        const mouseEv = isMouseEventLike(meta.originalEvent)
            ? meta.originalEvent
            : undefined;

        if (target.kind === 'cluster') {
            void this.handleClusterClick(target.clusterId, target.coord, true);
            return;
        }

        if (target.kind === 'marker') {
            const layer = this.display.layers.get(target.markerId);
            if (layer instanceof FileMarker) {
                this.openMarkerContextMenu(layer, mouseEv);
                return;
            }
        }

        if (target.kind === 'geojson-feature') {
            const handle = this.resolveGeoJsonFeatureHandle(
                target.featureKey,
                target.coord,
            );
            if (handle) {
                this.openGeoJsonContextMenu(handle, mouseEv);
                return;
            }
        }

        if (target.kind === 'special-pin') {
            const special = this.resolveSpecialPinLayer(target.role);
            if (special && special === this.display.routingSource) {
                this.openRoutingSourceContextMenu(mouseEv);
                return;
            }
            if (special) {
                this.openBlankMapContextMenu(special.location, mouseEv);
                return;
            }
            if (this.lastRealTimeLocation) {
                this.openBlankMapContextMenu(
                    toGeoLatLng(this.lastRealTimeLocation.center),
                    mouseEv,
                );
                return;
            }
        }

        this.openBlankMapContextMenu(meta.coord, mouseEv);
    }

    private resolveSpecialPinLayer(role: string): FloatingMarker | null {
        const lower = role.toLowerCase();
        if (
            (lower.includes('routing') || lower === ROUTING_ORIGIN_PIN_ID) &&
            this.display.routingSource
        ) {
            return this.display.routingSource;
        }
        if (
            (lower.includes('search') || lower === SEARCH_RESULT_PIN_ID) &&
            this.display.searchResult
        ) {
            return this.display.searchResult;
        }
        return this.display.routingSource ?? this.display.searchResult ?? null;
    }

    private async handleClusterClick(
        clusterId: number,
        coord: GeoLatLng,
        forcePicker: boolean = false,
    ): Promise<void> {
        if (!this._isOpen || !this.engine || !this.markersGpu) return;
        const seq = ++this.clusterClickSeq;

        const sourceMax =
            this.getMapSource().maxZoom ?? consts.DEFAULT_MAX_TILE_ZOOM;
        const effectiveMaxZoom = this.settings.letZoomBeyondMax
            ? consts.MAX_ZOOM
            : sourceMax;

        const result = await this.markersGpu.inspectCluster(
            clusterId,
            coord,
            this.getMapZoom(),
            effectiveMaxZoom,
        );
        if (!this._isOpen || !this.engine || seq !== this.clusterClickSeq) {
            return;
        }

        if (result.kind === 'picker') {
            this.openClusterPicker(result.items, result.coord);
            return;
        }

        if (forcePicker) {
            const forced = await this.markersGpu.inspectCluster(
                clusterId,
                coord,
                effectiveMaxZoom,
                effectiveMaxZoom,
            );
            if (
                this._isOpen &&
                seq === this.clusterClickSeq &&
                forced.kind === 'picker'
            ) {
                this.openClusterPicker(forced.items, forced.coord);
            }
            return;
        }

        this.closeClusterPicker();
        this.engine.easeTo({
            center: result.targetCoord,
            zoom: result.targetCanonicalZoom,
        });
    }

    private normalizeClusterPickerItem(
        entry: ClusterPickerItem | GpuClusterPickerItem,
    ): ClusterPickerItem {
        if ('markerId' in entry) {
            return entry;
        }
        const backingLayer =
            (entry.marker?.data instanceof BaseGeoLayer
                ? entry.marker.data
                : this.display.layers.get(entry.id)) ?? undefined;
        return {
            id: entry.id,
            markerId: entry.id,
            title: entry.title,
            subtitle: entry.subtitle,
            tags: entry.tags,
            color: entry.color,
            iconDataUrl: entry.iconDataUrl,
            location: entry.location,
            fileMarker:
                backingLayer instanceof FileMarker ? backingLayer : undefined,
            geoLayer: backingLayer,
        };
    }

    private openLayerContextMenu(
        layer: BaseGeoLayer,
        coord: GeoLatLng,
        ev: MouseEvent,
    ): void {
        if (layer instanceof FileMarker) {
            this.openMarkerContextMenu(layer, ev);
        } else if (layer instanceof GeoJsonFeatureHandle) {
            this.openGeoJsonContextMenu(layer, ev);
        } else if (layer instanceof FloatingPath) {
            this.openCalculatedRouteContextMenu(layer, ev);
        } else {
            this.openBlankMapContextMenu(coord, ev);
        }
    }

    private openMarkerContextMenu(marker: FileMarker, ev?: MouseEvent): void {
        this.setHighlight(marker);
        if (!ev) return;
        const mapPopup = new Menu();
        menus.populateOpenNote(this, marker, mapPopup, this.settings);
        if (this.state?.editMode) {
            menus.populateRename(
                this,
                marker,
                mapPopup,
                this.settings,
                this.app,
                this.plugin,
            );
            mapPopup.addItem((item: MenuItem) => {
                item.setTitle('Move marker');
                item.setIcon('move');
                item.setSection('open-note');
                item.onClick(() => {
                    this.startDraggingMarker(marker);
                });
            });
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
        menus.populateOpenInItems(
            mapPopup,
            marker.location,
            marker.name,
            this.settings,
        );
        mapPopup.showAtPosition(ev);
    }

    private openGeoJsonContextMenu(
        handle: GeoJsonFeatureHandle,
        ev?: MouseEvent,
    ): void {
        if (!ev) return;
        const menu = new Menu();
        if (
            handle.parentLayer.sourceType === 'geojson' &&
            isEditableGeometry(handle.feature?.geometry)
        ) {
            menu.addItem((item: MenuItem) => {
                item.setTitle('Edit vertices');
                item.setIcon('pencil');
                item.onClick(() => {
                    this.startEditingGeoJsonFeature(
                        handle.parentLayer,
                        handle.featureIndex,
                    );
                });
            });
        }
        menus.addPathContextMenuItems(
            menu,
            handle.parentLayer,
            null,
            ev,
            this,
            this.settings,
            this.app,
            this.plugin,
        );
        menu.showAtPosition(ev);
    }

    private openCalculatedRouteContextMenu(
        routePath: FloatingPath,
        ev?: MouseEvent,
    ): void {
        if (!ev) return;
        const menu = new Menu();
        menus.addPathAddToNote(
            menu,
            routePath.geojson,
            this,
            this.settings,
            this.app,
            this.plugin,
            () => {
                this.display.calculatedRoutes =
                    this.display.calculatedRoutes.filter(
                        (r) => r !== routePath,
                    );
                this.syncCalculatedRoutesToGpu();
            },
        );
        menu.addItem((item: MenuItem) => {
            item.setTitle('Remove calculated route');
            item.setIcon('trash');
            item.onClick(() => {
                this.display.calculatedRoutes =
                    this.display.calculatedRoutes.filter(
                        (r) => r !== routePath,
                    );
                this.syncCalculatedRoutesToGpu();
            });
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle('Remove all calculated routes');
            item.setIcon('trash');
            item.onClick(() => {
                this.clearAllRouting(false);
            });
        });
        menu.showAtPosition(ev);
    }

    private openRoutingSourceContextMenu(ev?: MouseEvent): void {
        if (!ev) return;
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
            item.onClick(() => {
                void (async () => {
                    const result = await getMarkerFromUser(
                        this.getState().mapCenter,
                        'Select a marker for routing',
                        this.app,
                        this.plugin,
                        this.settings,
                    );
                    if (!this._isOpen || !this.engine || !result) return;
                    const [marker] = result;
                    if (marker && marker instanceof FileMarker) {
                        const menu = new Menu();
                        menus.populateRouteToPoint(
                            this,
                            marker.location,
                            menu,
                            this.settings,
                        );
                        menu.showAtMouseEvent(ev);
                    }
                })();
            });
        });
        routingSourcePopup.showAtPosition(ev);
    }

    private openBlankMapContextMenu(coord: GeoLatLng, ev?: MouseEvent): void {
        if (!ev) return;
        const mapPopup = new Menu();
        menus.addMapContextMenuItems(
            mapPopup,
            coord,
            this,
            this.settings,
            this.app,
            this.plugin,
            ev,
        );
        mapPopup.showAtPosition(ev);
    }

    // ========================================================================
    // GPU Draw / Edit Persistence Helpers
    // ========================================================================

    private syncEditModeUi(editMode: boolean): void {
        if (!this.engine) return;
        this.drawController?.setToolbarVisible(editMode, 'top-right');
        if (editMode) {
            if (!this.display.addFileControl && this.display.controls) {
                this.display.addFileControl = new AddFileControl(
                    { position: 'top-right' },
                    this,
                    this.app,
                    this.plugin,
                    this.settings,
                );
                this.engine.addControl(
                    this.display.addFileControl,
                    'top-right',
                );
            }
        } else {
            this.awaitingFeaturePickForEdit = false;
            this.drawController?.cancel();
            if (this.display.controls?.editModeTools) {
                this.display.controls.editModeTools.fovDrawMode = false;
                this.display.controls.editModeTools.onFovDrawModeChange?.(
                    false,
                );
            }
            if (this.display.addFileControl) {
                this.engine.removeControl(this.display.addFileControl);
                this.display.addFileControl = null;
            }
        }
    }

    private handleDrawnFeatureCreated(
        rawFeature: Feature<Geometry>,
        shape: DrawShapeMode,
    ): void {
        const tools = this.display.controls?.editModeTools;
        const file = tools?.noteToEdit;
        if (!file) {
            new Notice('You must first select a note.');
            this.display.controls?.openEditSection();
            return;
        }
        const heading = tools.noteHeading;
        const tags = tools.tags;
        const isStandaloneGeoJson = file.extension === 'geojson';

        if (
            shape === 'point' &&
            !isStandaloneGeoJson &&
            rawFeature.geometry?.type === 'Point'
        ) {
            const [lng, lat] = rawFeature.geometry.coordinates;
            void createMarkerInFile(
                new GeoLatLng(lat, lng),
                file,
                heading,
                tags,
                this.app,
                this.settings,
                this.plugin,
            );
            return;
        }

        const existingProps =
            rawFeature.properties && typeof rawFeature.properties === 'object'
                ? (rawFeature.properties as Record<string, unknown>)
                : {};
        const props: Record<string, unknown> = { ...existingProps };
        const isPoint = shape === 'point';
        const isPolygon =
            shape === 'polygon' ||
            shape === 'rectangle' ||
            shape === 'circle' ||
            shape === 'fov';

        if (isPoint) {
            props['marker-color'] = tools.strokeColor;
            props['marker-shape'] = tools.markerShape;
        } else if (shape !== 'fov') {
            props.stroke = tools.strokeColor;
            if (tools.strokeDash && tools.strokeDash !== 'solid') {
                props['stroke-dasharray'] = tools.strokeDash;
            }
            if (isPolygon) {
                props.fill = tools.strokeColor;
                props['fill-opacity'] = 0.14;
                if (tools.fillPattern && tools.fillPattern !== 'none') {
                    props['fill-pattern'] = tools.fillPattern;
                }
            }
        } else if (tools.fillPattern && tools.fillPattern !== 'none') {
            props['fill-pattern'] = tools.fillPattern;
        }

        const styledFeature: Feature<Geometry> = {
            type: 'Feature',
            geometry: rawFeature.geometry,
            properties: props,
        };

        const savePromise = isStandaloneGeoJson
            ? appendFeatureToGeoJsonFile(styledFeature, file, this.app)
            : createGeoJsonInFile(
                  styledFeature,
                  file,
                  heading,
                  tags,
                  this.app,
                  this.settings,
              );

        void savePromise
            .then(() => {
                if (shape === 'fov') {
                    new Notice('Saved camera FOV wedge.');
                }
            })
            .catch((err: unknown) => {
                const msg =
                    err instanceof Error
                        ? err.message
                        : typeof err === 'string'
                          ? err
                          : 'Unknown error';
                logError('map:draw', 'Failed to save drawn annotation', err);
                new Notice(`Could not save annotation: ${msg}`);
            });
    }

    // ========================================================================
    // Post-Update Queue & Load Indicator
    // ========================================================================

    private doPostUpdateActions(): void {
        const mapSize = this.getMapContainerPixelSize();
        if (
            mapSize.x > 0 &&
            mapSize.y > 0 &&
            this.postUpdateActions.length > 0
        ) {
            const actions = this.postUpdateActions;
            this.postUpdateActions = [];
            for (const action of actions) {
                action();
            }
        }
    }

    private createLoadAnimationDiv(): void {
        if (
            this.display.loadAnimationDiv ||
            this.plugin.layerCache ||
            !this.display.mapDiv
        ) {
            return;
        }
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

export { hasRenderableFiniteGeometry };
