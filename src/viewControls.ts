/**
 * @module viewControls
 *
 * Map View UI control panel host and MapLibre GL `IControl` toolbar controls.
 * Mounts the Svelte `ViewControlsPanel` and defines Obsidian-native MapLibre
 * controls built on {@link MvSvelteHostControl} and {@link isolateMapEvents}
 * for marker search, real-time GPS centering, map locking, edit mode,
 * KML/GPX/GeoJSON import, routing, GPS/thumb pin dropping, and the floating
 * cartographic legend.
 */
import type {
    ControlPosition,
    IControl,
    Map as MapLibreMap,
} from 'maplibre-gl';
import { App, Menu, MenuItem, Notice, setIcon, TFile } from 'obsidian';
import type { CameraFormat } from 'src/cartography/fovGeometry';
import type {
    FillPatternType,
    MarkerShapeType,
    StrokeDashPreset,
} from 'src/cartography/geojsonStyleResolver';
import type { LegendEntry } from 'src/cartography/layerSummary';
import {
    isolateMapEvents,
    MvSvelteHostControl,
} from 'src/engine/mapHudControls';
import { FileMarker } from 'src/fileMarker';
import type { GeoLatLngBounds } from 'src/geo/latLng';
import { convertToGeoJson, createGeoJsonInFile } from 'src/geojsonLayer';
import { LayerCache } from 'src/layerCache';
import { LocationSearchDialog, SuggestInfo } from 'src/locationSearchDialog';
import MapViewPlugin from 'src/main';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import type { IconOptions } from 'src/markerIcons';
import { getMarkerFromUser } from 'src/markerSelectDialog';
import * as menus from 'src/menus';
import { type PluginSettings } from 'src/settings';
import { SvelteModal } from 'src/svelte';
import { mount, unmount } from 'svelte';
import CartographicLegend from './components/CartographicLegend.svelte';
import ImportDialog from './components/ImportDialog.svelte';
import ViewControlsPanel from './components/ViewControlsPanel.svelte';

/**
 * Corner positioning and optional styling options for Map View HUD controls.
 */
export interface MapHudControlOptions {
    /** MapLibre control corner (defaults to `'top-right'` unless noted). */
    position?: ControlPosition;
    /** Optional extra space-separated CSS class names added to the control container. */
    className?: string;
    /** Optional accessible landmark label for the control wrapper. */
    ariaLabel?: string;
}

/**
 * Shared mutable target state for Edit Mode, specifying which note or `.geojson` file,
 * optional heading, tags, cartographic drawing styles, and camera FOV draw settings
 * apply to newly created markers or vector annotations.
 */
export type EditModeTools = {
    /** Destination Markdown note or standalone `.geojson` file for newly drawn features, or `null` if unselected. */
    noteToEdit: TFile;
    /** Optional heading inside `noteToEdit` under which new items are inserted, or `null` for the end of the note. */
    noteHeading: string | null;
    /** Inline tags automatically appended to newly inserted markers or paths. */
    tags: string[];
    /** Active stroke/fill hex color applied to newly drawn GeoJSON features. */
    strokeColor: string;
    /** Active stroke dash preset applied to newly drawn lines/polygons. */
    strokeDash: StrokeDashPreset;
    /** Active SVG hatch/stipple pattern applied to newly drawn polygons. */
    fillPattern: FillPatternType;
    /** Active geometric marker shape applied to newly drawn GeoJSON points. */
    markerShape: MarkerShapeType;
    /** When `true`, two map clicks place a geodesic Camera FOV Wedge instead of standard vector drawing. */
    fovDrawMode: boolean;
    /** Camera format used by FOV wedge drawing mode. */
    fovCameraFormat: CameraFormat;
    /** Lens focal length in millimeters used by FOV wedge drawing mode. */
    fovFocalLengthMm: number;
    /** Optional callback invoked by `MapContainer` to keep Svelte UI synced when FOV draw completes or cancels. */
    onFovDrawModeChange?: (active: boolean) => void;
};

type ViewControlsPanelInstance = {
    updateControlsToState: () => void;
    openEditSection: (file?: TFile) => void;
    refreshLayerSummaries?: () => void;
};

type CartographicLegendInstance = {
    updateEntries: (entries: LegendEntry[]) => void;
};

/**
 * Creates an HTML element in `doc`, preferring Obsidian's popout-safe
 * `doc.win.createEl()` helper when available and falling back to standard DOM
 * `doc.createElement()` in headless/test environments.
 *
 * @param doc Owning `Document` of the map container.
 * @param tag HTML tag name to create.
 * @returns Newly created HTML element owned by `doc`.
 */
function createDocElement<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
): HTMLElementTagNameMap[K] {
    const obsidianDoc = doc as Document & {
        win?: { createEl?: (tagName: K) => HTMLElementTagNameMap[K] };
    };
    if (typeof obsidianDoc.win?.createEl === 'function') {
        return obsidianDoc.win.createEl(tag);
    }
    return doc.createElement(tag);
}

/**
 * Popout-safe helper to create an accessible MapLibre HUD toolbar button
 * with standard `.mv-hud-btn` and `.mv-icon-button` classes.
 *
 * @param container Owning control container element.
 * @param title Button tooltip and `aria-label`.
 * @param iconName Optional Lucide icon identifier rendered via Obsidian `setIcon`.
 * @param extraClasses Optional additional CSS classes.
 * @returns Newly created and appended `HTMLButtonElement`.
 */
function createToolbarButton(
    container: HTMLElement,
    title: string,
    iconName?: string,
    extraClasses?: string[],
): HTMLButtonElement {
    const doc = container.ownerDocument;
    const btn = createDocElement(doc, 'button');
    btn.type = 'button';
    btn.classList.add('mv-hud-btn', 'mv-icon-button');
    if (extraClasses) {
        for (const cls of extraClasses) {
            if (cls) btn.classList.add(cls);
        }
    }
    btn.title = title;
    btn.setAttribute('aria-label', title);
    if (iconName) {
        applyToolbarIcon(btn, iconName);
    }
    container.appendChild(btn);
    return btn;
}

/**
 * Renders a Lucide icon into `target` using Obsidian's `setIcon` in a popout-
 * and JSDOM-safe manner.
 *
 * @param target Element receiving the icon SVG.
 * @param iconName Lucide icon identifier.
 */
function applyToolbarIcon(target: HTMLElement, iconName: string): void {
    target.replaceChildren();
    target.dataset.mvIcon = iconName;
    if (typeof setIcon === 'function') {
        setIcon(target, iconName);
    }
}

/**
 * Extracts `IconOptions` from a `FileMarker` regardless of whether `marker.icon`
 * is a structured options object or wraps `.options`.
 *
 * @param marker File marker whose icon metadata should be read.
 * @returns Resolved `IconOptions`, or `undefined` if unset.
 */
function resolveMarkerIconOptions(marker: FileMarker): IconOptions | undefined {
    const rawIcon = marker.icon as
        | { options?: IconOptions }
        | IconOptions
        | undefined;
    if (!rawIcon) return undefined;
    if ('options' in rawIcon && rawIcon.options) {
        return rawIcon.options;
    }
    return rawIcon as IconOptions;
}

/**
 * Shared MapLibre `IControl` base class delegating container creation,
 * pointer/wheel isolation, popout-window safety, and teardown to
 * {@link MvSvelteHostControl}.
 */
abstract class BaseHudControl implements IControl {
    protected readonly controlOptions: MapHudControlOptions;
    protected map: MapLibreMap | null = null;
    private hostControl: MvSvelteHostControl | null = null;

    /**
     * Initializes shared control options.
     *
     * @param options Control positioning and CSS class options.
     */
    constructor(options: MapHudControlOptions = {}) {
        this.controlOptions = options;
    }

    /**
     * Returns the default MapLibre control corner for this control.
     *
     * @returns Configured corner position or `'top-right'`.
     */
    public getDefaultPosition(): ControlPosition {
        return this.controlOptions.position ?? 'top-right';
    }

    /**
     * Mounts the control into `map` via {@link MvSvelteHostControl}, automatically
     * attaching {@link isolateMapEvents} on the container.
     *
     * @param map Owning MapLibre map instance.
     * @returns Control container element.
     */
    public onAdd(map: MapLibreMap): HTMLElement {
        this.map = map;
        const extraClasses = [
            this.getContainerClassName(),
            this.controlOptions.className ?? '',
        ]
            .filter(Boolean)
            .join(' ');
        this.hostControl = new MvSvelteHostControl({
            defaultPosition: this.getDefaultPosition(),
            className: extraClasses,
            ariaLabel: this.controlOptions.ariaLabel,
            isolateEvents: true,
            mount: (container, activeMap) =>
                this.mountContent(container, activeMap),
            onUnmount: () => this.onControlUnmount(),
        });
        return this.hostControl.onAdd(map);
    }

    /**
     * Detaches event listeners, runs subclass cleanup, and removes the DOM node.
     *
     * @param map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    public onRemove(map?: MapLibreMap): void {
        this.hostControl?.onRemove(map ?? this.map ?? undefined);
        this.hostControl = null;
        this.map = null;
    }

    /**
     * Convenience method to remove this control from its owning MapLibre map
     * (or run cleanup directly when already detached).
     */
    public remove(): void {
        if (this.map && typeof this.map.removeControl === 'function') {
            try {
                this.map.removeControl(this);
                return;
            } catch {
                // Fall through to direct cleanup if already removed from map.
            }
        }
        this.onRemove();
    }

    /**
     * Returns the subclass container CSS class string (defaults to `'mv-hud-group'`).
     *
     * @returns Space-separated CSS classes applied to the host container.
     */
    protected getContainerClassName(): string {
        return 'mv-hud-group';
    }

    /**
     * Hook invoked when `onRemove` unmounts the control so subclasses can clear DOM references.
     */
    protected onControlUnmount(): void {
        // Optional subclass hook.
    }

    /**
     * Populates `container` with control buttons or Svelte components.
     *
     * @param container Isolated control container created by {@link MvSvelteHostControl}.
     * @param map Owning MapLibre map instance.
     * @returns Optional teardown function invoked during `onRemove`.
     */
    protected abstract mountContent(
        container: HTMLElement,
        map: MapLibreMap,
    ): (() => void) | void;
}

/**
 * Lifecycle wrapper around the Svelte `ViewControlsPanel` component rendered
 * inside a `MapContainer`. Holds shared `editModeTools` state and bridges
 * imperative calls from TypeScript code into the Svelte component.
 *
 * Supports both direct mounting into a host container (`createControls()`) and
 * mounting as a MapLibre `IControl` via `mapEngine.addControl(controls, pos)`.
 */
export class ViewControls implements IControl {
    private parentElement: HTMLElement | null;
    private settings: PluginSettings;
    private viewSettings: ViewSettings;
    private app: App;
    private view: MapContainer;
    private plugin: MapViewPlugin;

    private controlPanel: ViewControlsPanelInstance | null = null;
    private cleanupIsolation: (() => void) | null = null;
    private hostControl: MvSvelteHostControl | null = null;
    private map: MapLibreMap | null = null;

    /** Active Edit Mode target note, heading, tags, and cartographic drawing studio options. */
    public editModeTools: EditModeTools = {
        noteToEdit: null,
        noteHeading: null,
        tags: [],
        strokeColor: '#d9480f',
        strokeDash: 'solid',
        fillPattern: 'none',
        markerShape: 'pin',
        fovDrawMode: false,
        fovCameraFormat: '4x5',
        fovFocalLengthMm: 150,
    };

    /**
     * Creates a controls host bound to `parentElement` (optional when mounted
     * via `mapEngine.addControl`) and `view`.
     *
     * @param parentElement Container element into which `ViewControlsPanel` will be mounted, or `null` when mounted as an `IControl`.
     * @param settings Plugin settings passed to the Svelte controls panel.
     * @param viewSettings Per-view UI visibility flags (e.g. embedded vs. full map view).
     * @param app Obsidian application instance.
     * @param view Owning `MapContainer` controlled by this panel.
     * @param plugin Active Map View plugin instance.
     */
    constructor(
        parentElement: HTMLElement | null,
        settings: PluginSettings,
        viewSettings: ViewSettings,
        app: App,
        view: MapContainer,
        plugin: MapViewPlugin,
    ) {
        this.parentElement = parentElement;
        this.settings = settings;
        this.viewSettings = viewSettings;
        this.app = app;
        this.view = view;
        this.plugin = plugin;
    }

    /**
     * Returns the default MapLibre control corner (`'top-left'`).
     *
     * @returns `'top-left'`.
     */
    public getDefaultPosition(): ControlPosition {
        return 'top-left';
    }

    /**
     * Mounts `ViewControlsPanel` as a MapLibre `IControl` hosted inside
     * {@link MvSvelteHostControl} with full pointer/wheel event isolation.
     *
     * @param map Owning MapLibre map instance.
     * @returns Control container element.
     */
    public onAdd(map: MapLibreMap): HTMLElement {
        this.map = map;
        this.hostControl = new MvSvelteHostControl({
            defaultPosition: 'top-left',
            className: 'mv-view-controls-host',
            ariaLabel: 'Map view controls',
            isolateEvents: true,
            mount: (container) => {
                this.mountPanelInto(container, false);
                return () => this.unmountPanel();
            },
        });
        return this.hostControl.onAdd(map);
    }

    /**
     * Unmounts the `IControl`-hosted `ViewControlsPanel` cleanly.
     *
     * @param map Optional MapLibre map instance passed by `map.removeControl()`.
     */
    public onRemove(map?: MapLibreMap): void {
        this.hostControl?.onRemove(map ?? this.map ?? undefined);
        this.hostControl = null;
        this.map = null;
    }

    /**
     * Unmounts any existing `ViewControlsPanel` instance and mounts a fresh one.
     */
    public reload(): void {
        this.unmountPanel();
        const hostContainer = this.hostControl?.getContainer();
        if (hostContainer) {
            this.mountPanelInto(hostContainer, false);
        } else {
            this.createControls();
        }
    }

    /**
     * Mounts the Svelte `ViewControlsPanel` into `parentElement` and attaches
     * {@link isolateMapEvents} on the rendered control bar element.
     */
    public createControls(): void {
        if (!this.parentElement) return;
        this.unmountPanel();
        this.mountPanelInto(this.parentElement, true);
    }

    /**
     * Cleanly unmounts the Svelte panel and detaches any event isolation listeners.
     */
    public destroy(): void {
        if (this.hostControl) {
            if (this.map && typeof this.map.removeControl === 'function') {
                try {
                    this.map.removeControl(this);
                    return;
                } catch {
                    // Fall through to direct teardown.
                }
            }
            this.onRemove();
            return;
        }
        this.unmountPanel();
    }

    /**
     * Shallow-merges updated `ViewSettings` fields into `this.viewSettings`.
     *
     * @param newSettings Partial view settings overrides to apply.
     */
    public setViewSettings(newSettings: Partial<ViewSettings>): void {
        Object.assign(this.viewSettings, newSettings);
    }

    /**
     * Synchronizes the mounted Svelte control panel with the latest `MapContainer` state.
     */
    public updateControlsToState(): void {
        if (this.controlPanel) this.controlPanel.updateControlsToState();
    }

    /**
     * Expands the Edit Mode section in the control panel and optionally
     * pre-selects `file` as the target note.
     *
     * @param file Optional note to set as the active Edit Mode destination.
     */
    public openEditSection(file?: TFile): void {
        if (this.controlPanel) this.controlPanel.openEditSection(file);
    }

    /**
     * Refreshes the Layer Manager file/sub-group summary tree in the control panel.
     */
    public refreshLayerSummaries(): void {
        this.controlPanel?.refreshLayerSummaries?.();
    }

    private mountPanelInto(target: HTMLElement, isolatePanelEl: boolean): void {
        this.controlPanel = mount(ViewControlsPanel, {
            target,
            props: {
                app: this.app,
                plugin: this.plugin,
                settings: this.settings,
                view: this.view,
                viewSettings: this.viewSettings,
                editModeTools: this.editModeTools,
            },
        }) as ViewControlsPanelInstance;
        if (isolatePanelEl) {
            const panelEl = target.querySelector<HTMLElement>(
                '.map-view-graph-controls',
            );
            if (panelEl) {
                this.cleanupIsolation = isolateMapEvents(panelEl);
            }
        }
    }

    private unmountPanel(): void {
        this.cleanupIsolation?.();
        this.cleanupIsolation = null;
        if (this.controlPanel) {
            void unmount(this.controlPanel);
            this.controlPanel = null;
        }
    }
}

/**
 * MapLibre toolbar control providing a place/marker search trigger and a button
 * to clear the temporary search-result marker from the map.
 */
export class SearchControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active Map View plugin instance. */
    public plugin: MapViewPlugin;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** Search trigger button rendered inside the control group. */
    public searchButton: HTMLButtonElement | null = null;
    /** Clear-search-result button (hidden until a search marker is placed). */
    public clearButton: HTMLButtonElement | null = null;

    /**
     * Creates a search toolbar control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings forwarded to `LocationSearchDialog`.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.plugin = plugin;
        this.settings = settings;
    }

    protected override mountContent(container: HTMLElement): void {
        this.searchButton = createToolbarButton(container, 'Search', 'search');
        this.searchButton.addEventListener('click', () => {
            this.openSearch(this.view.getMarkers());
        });

        this.clearButton = createToolbarButton(
            container,
            'Clear search result',
            'trash',
            ['mv-hidden'],
        );
        this.clearButton.addEventListener('click', () => {
            this.view.removeSearchResultMarker();
            this.clearButton?.classList.add('mv-hidden');
        });
    }

    protected override onControlUnmount(): void {
        this.searchButton = null;
        this.clearButton = null;
    }

    /**
     * Opens a `LocationSearchDialog` pre-populated with existing `FileMarker`
     * layers sorted closest-first to the current map center, biased to the
     * visible map bounds, and supporting Shift+Enter to navigate without
     * changing zoom/pan.
     *
     * @param existingLayers Layer cache supplying existing map markers to include alongside remote geocoding results.
     */
    public openSearch(existingLayers: LayerCache): void {
        const markerSearchResults: SuggestInfo[] = [];
        for (const marker of existingLayers.layers) {
            if (marker instanceof FileMarker) {
                markerSearchResults.push({
                    name: marker.extraName
                        ? `${marker.extraName} (${marker.file.basename})`
                        : marker.file.basename,
                    location: marker.location,
                    resultType: 'existingMarker',
                    existingMarker: marker,
                    icon: resolveMarkerIconOptions(marker),
                });
            }
        }
        const center = this.view.state.mapCenter;
        const markersByDistanceToCenter = center
            ? markerSearchResults.sort(
                  (item1: SuggestInfo, item2: SuggestInfo) =>
                      item1.location.distanceTo(center) -
                      item2.location.distanceTo(center),
              )
            : markerSearchResults;

        const searchDialog = new LocationSearchDialog(
            this.app,
            this.plugin,
            this.settings,
            'custom',
            'Find in map',
            null,
            null,
            markersByDistanceToCenter,
            true,
            [{ command: 'shift+enter', purpose: 'go without zoom & pan' }],
        );
        searchDialog.customOnSelect = (
            selection: SuggestInfo,
            evt: MouseEvent | KeyboardEvent,
        ) => {
            this.view.removeSearchResultMarker();
            const keepZoom = evt.shiftKey;
            if (selection?.resultType == 'existingMarker') {
                this.view.goToSearchResult(
                    selection.location,
                    selection.existingMarker,
                    keepZoom,
                );
            } else if (selection?.location) {
                this.view.addSearchResultMarker(selection, keepZoom);
                this.clearButton?.classList.remove('mv-hidden');
            }
        };
        const viewportHost = this.view as MapContainer & {
            engine?: { getBounds?: () => GeoLatLngBounds };
        };
        const rawBounds =
            viewportHost.engine?.getBounds?.() ??
            this.view.display?.map?.getBounds?.() ??
            null;
        searchDialog.searchArea = rawBounds;
        searchDialog.open();
    }
}

/**
 * MapLibre toolbar control that centers the map on the user's real-time GPS
 * position and toggles its icon/tooltip to reflect location availability.
 */
export class RealTimeControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** Locate trigger button rendered inside the control group. */
    public locateButton: HTMLButtonElement | null = null;
    private available = false;

    /**
     * Creates a real-time geolocation centering control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    protected override mountContent(container: HTMLElement): void {
        this.locateButton = createToolbarButton(
            container,
            'Location unavailable',
            'locate-off',
            ['mv-location-button'],
        );
        this.locateButton.addEventListener('click', () => {
            this.view.goToRealTimeLocation();
        });
        if (this.available) {
            this.enable();
        } else {
            this.disable();
        }
    }

    protected override onControlUnmount(): void {
        this.locateButton = null;
    }

    /**
     * Switches the button icon and tooltip to indicate an active GPS fix.
     */
    public enable(): void {
        this.available = true;
        if (!this.locateButton) return;
        applyToolbarIcon(this.locateButton, 'locate');
        this.locateButton.title = 'Go to current location';
        this.locateButton.setAttribute('aria-label', 'Go to current location');
    }

    /**
     * Switches the button icon and tooltip to indicate that GPS location is unavailable.
     */
    public disable(): void {
        this.available = false;
        if (!this.locateButton) return;
        applyToolbarIcon(this.locateButton, 'locate-off');
        this.locateButton.title = 'Location unavailable';
        this.locateButton.setAttribute('aria-label', 'Location unavailable');
    }
}

/** Alias for {@link RealTimeControl} for Pure-WebGL MapContainer wiring. */
export const RealTimeLocationControl = RealTimeControl;

/**
 * MapLibre toolbar control that toggles map pan/zoom locking (`view.setLock`).
 */
export class LockControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** Lock toggle button rendered inside the control group. */
    public lockButton: HTMLButtonElement | null = null;
    /** Whether map interaction is currently locked. */
    public locked: boolean = false;

    /**
     * Creates a map lock toggle control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    protected override mountContent(container: HTMLElement): void {
        this.lockButton = createToolbarButton(container, 'Lock map', 'lock');
        this.lockButton.addEventListener('click', () => {
            this.locked = !this.locked;
            this.updateIcon();
            this.view.setLock(this.locked);
        });
        this.updateIcon();
    }

    protected override onControlUnmount(): void {
        this.lockButton = null;
    }

    /**
     * Synchronizes internal lock state and button styling from the map state.
     *
     * @param locked Whether the map is currently locked.
     */
    public updateFromState(locked: boolean): void {
        this.locked = locked;
        this.updateIcon();
    }

    /**
     * Toggles the `'on'` and `'is-active'` CSS classes on `lockButton` to reflect `this.locked`.
     */
    public updateIcon(): void {
        if (!this.lockButton) return;
        this.lockButton.classList.toggle('on', this.locked);
        this.lockButton.classList.toggle('is-active', this.locked);
        this.lockButton.setAttribute(
            'aria-pressed',
            this.locked ? 'true' : 'false',
        );
    }
}

/**
 * MapLibre toolbar control that toggles Edit Mode on the map and expands the
 * control panel's Edit section when activated.
 */
export class EditControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** Edit Mode toggle button rendered inside the control group. */
    public editButton: HTMLButtonElement | null = null;
    private active = false;

    /**
     * Creates an Edit Mode toggle control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    protected override mountContent(container: HTMLElement): void {
        this.editButton = createToolbarButton(container, 'Edit mode', 'pencil');
        this.editButton.addEventListener('click', () => {
            const newEditMode = !this.view.state.editMode;
            this.view.highLevelSetViewState({ editMode: newEditMode });
            if (newEditMode) {
                this.view.display.controls?.openEditSection();
            }
        });
        this.updateIcon(this.active);
    }

    protected override onControlUnmount(): void {
        this.editButton = null;
    }

    /**
     * Synchronizes button styling from the map's current `editMode` flag.
     *
     * @param editMode Whether Edit Mode is currently active.
     */
    public updateFromState(editMode: boolean): void {
        this.updateIcon(editMode);
    }

    /**
     * Toggles the `'on'` and `'is-active'` CSS classes on `editButton` according to `editMode`.
     *
     * @param editMode Whether Edit Mode is currently active.
     */
    public updateIcon(editMode: boolean): void {
        this.active = editMode;
        if (!this.editButton) return;
        this.editButton.classList.toggle('on', editMode);
        this.editButton.classList.toggle('is-active', editMode);
        this.editButton.setAttribute(
            'aria-pressed',
            editMode ? 'true' : 'false',
        );
    }
}

/** Alias for {@link EditControl} for Pure-WebGL MapContainer wiring. */
export const EditModeControl = EditControl;

/**
 * MapLibre toolbar control shown during Edit Mode that opens a menu to import
 * geolocations from KML or import GPX/KML/GeoJSON paths either inline into the
 * active Edit Mode note or as a vault attachment.
 */
export class AddFileControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active Map View plugin instance. */
    public plugin: MapViewPlugin;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** File-import trigger button rendered inside the control group. */
    public addFileButton: HTMLButtonElement | null = null;

    /**
     * Creates an Edit Mode file-import toolbar control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.plugin = plugin;
        this.settings = settings;
    }

    /**
     * Checks that an Edit Mode target note is currently selected, displaying a
     * `Notice` if none is chosen.
     *
     * @returns `true` if `editModeTools.noteToEdit` is set; `false` otherwise.
     */
    public verifyNoteSelected(): boolean {
        if (!this.view.display.controls?.editModeTools.noteToEdit) {
            new Notice('You must first select a note.');
            return false;
        }
        return true;
    }

    protected override mountContent(container: HTMLElement): void {
        this.addFileButton = createToolbarButton(
            container,
            'Add from file...',
            'file-plus',
        );
        this.addFileButton.addEventListener('click', (ev: MouseEvent) => {
            const menu = new Menu();
            menu.addItem((item: MenuItem) => {
                item.setTitle('Import geolocations from KML...');
                item.onClick(() => {
                    if (!this.verifyNoteSelected()) return;
                    const file =
                        this.view.display.controls.editModeTools.noteToEdit;
                    const heading =
                        this.view.display.controls.editModeTools.noteHeading;
                    const dialog = new SvelteModal(
                        ImportDialog,
                        this.app,
                        this.plugin,
                        this.settings,
                        {
                            editor: null,
                            file,
                            heading,
                            doAfterImport: () => {
                                new Notice(
                                    `Locations were imported into ${file.name}.`,
                                );
                            },
                        },
                    );
                    dialog.open();
                });
            });
            menu.addItem((item: MenuItem) => {
                item.setTitle(
                    'Import a path and add to edit mode note (as inline)...',
                );
                item.onClick(async () => {
                    const result = await pickLocalGeoFile(container);
                    if (result) {
                        const [fileName, fileContent] = result;
                        if (fileName && fileContent) {
                            const extension = fileName
                                .split('.')
                                .pop()
                                .toLowerCase();
                            try {
                                const geojson = convertToGeoJson(
                                    fileContent,
                                    extension,
                                );
                                if (geojson) {
                                    const file =
                                        this.view.display.controls.editModeTools
                                            .noteToEdit;
                                    const heading =
                                        this.view.display.controls.editModeTools
                                            .noteHeading;
                                    const tags =
                                        this.view.display.controls.editModeTools
                                            .tags;
                                    await createGeoJsonInFile(
                                        geojson,
                                        file,
                                        heading,
                                        tags,
                                        this.app,
                                        this.settings,
                                    );
                                    new Notice(
                                        'The path was saved as an inline GeoJSON in the selected edit mode file.',
                                    );
                                } else {
                                    new Notice('Error converting file');
                                }
                            } catch (e) {
                                console.error('Error converting file:', e);
                                new Notice('Error converting file');
                            }
                        }
                    }
                });
            });
            menu.addItem((item: MenuItem) => {
                item.setTitle('Import a path as vault attachment...');
                item.onClick(async () => {
                    const result = await pickLocalGeoFile(container);
                    if (result) {
                        const [fileName, fileContent] = result;
                        if (fileName && fileContent) {
                            const saveInPath =
                                await this.app.fileManager.getAvailablePathForAttachment(
                                    fileName,
                                );
                            await this.app.vault.create(
                                saveInPath,
                                fileContent,
                            );
                            new Notice(
                                'The chosen file was added as a vault attachment.',
                            );
                        }
                    }
                });
            });
            menu.showAtMouseEvent(ev);
        });
    }

    protected override onControlUnmount(): void {
        this.addFileButton = null;
    }
}

/**
 * Prompts the user for a `.gpx`, `.kml`, or `.geojson` file using a temporary
 * hidden `<input type="file">` owned by `container.ownerDocument`.
 *
 * @param container Control element whose `ownerDocument` hosts the file input.
 * @returns Promise resolving to `[fileName, content]` or `null` if cancelled.
 */
function pickLocalGeoFile(
    container: HTMLElement,
): Promise<[string, string] | null> {
    return new Promise((resolve) => {
        const doc = container.ownerDocument;
        const fileInput = createDocElement(doc, 'input');
        fileInput.type = 'file';
        fileInput.classList.add('mv-hidden');
        fileInput.accept = '.gpx,.kml,.geojson';
        container.appendChild(fileInput);

        const cleanup = () => {
            fileInput.remove();
        };

        fileInput.addEventListener('change', (event) => {
            const target = event.target as HTMLInputElement;
            if (target.files && target.files.length > 0) {
                const inputFile = target.files[0];
                void inputFile
                    .text()
                    .then((content) => {
                        cleanup();
                        resolve([inputFile.name, content]);
                    })
                    .catch(() => {
                        cleanup();
                        resolve(null);
                    });
            } else {
                cleanup();
                resolve(null);
            }
        });

        fileInput.addEventListener('cancel', () => {
            cleanup();
            resolve(null);
        });

        fileInput.click();
    });
}

/**
 * MapLibre toolbar control for selecting a routing source marker, picking a
 * routing destination marker, and clearing active routing overlays.
 */
export class RoutingControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Obsidian application instance. */
    public app: App;
    /** Active Map View plugin instance. */
    public plugin: MapViewPlugin;
    /** Active plugin settings. */
    public settings: PluginSettings;
    /** Routing source trigger button. */
    public sourceButton: HTMLButtonElement | null = null;
    /** Clear-routing trigger button. */
    public clearButton: HTMLButtonElement | null = null;
    /** Routing destination trigger button. */
    public destinationButton: HTMLButtonElement | null = null;

    /**
     * Creates a routing toolbar control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings supplying external routing and GraphHopper profiles.
     */
    constructor(
        options: MapHudControlOptions,
        view: MapContainer,
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.plugin = plugin;
        this.settings = settings;
    }

    protected override mountContent(container: HTMLElement): void {
        this.sourceButton = createToolbarButton(
            container,
            'Select a routing source',
            'flag',
        );
        this.sourceButton.addEventListener('click', () => {
            void (async () => {
                const result = await getMarkerFromUser(
                    this.view.getState().mapCenter,
                    'Select a marker for routing',
                    this.app,
                    this.plugin,
                    this.settings,
                    [
                        {
                            command: 'shift+enter',
                            purpose: 'use without zoom & pan',
                        },
                    ],
                );
                if (result) {
                    const [marker, ev] = result;
                    if (marker && marker instanceof FileMarker) {
                        this.view.setRoutingSource(
                            marker.location,
                            marker.name,
                        );
                        if (!ev.shiftKey) {
                            const keepZoom = ev.shiftKey;
                            this.view.goToSearchResult(
                                marker.location,
                                this.view.display.routingSource,
                                keepZoom,
                            );
                        }
                    }
                }
            })();
        });

        this.destinationButton = createToolbarButton(
            container,
            'Select a routing destination',
            'milestone',
        );
        this.destinationButton.addEventListener('click', (ev: MouseEvent) => {
            void (async () => {
                if (
                    !this.view.display.routingSource &&
                    !this.view.lastRealTimeLocation
                ) {
                    new Notice('You must select a routing source first.');
                    return;
                }
                const result = await getMarkerFromUser(
                    this.view.getState().mapCenter,
                    'Select a marker for routing',
                    this.app,
                    this.plugin,
                    this.settings,
                );
                if (result) {
                    const [marker, _] = result;
                    if (marker && marker instanceof FileMarker) {
                        const menu = new Menu();
                        menus.populateRouteToPoint(
                            this.view,
                            marker.location,
                            menu,
                            this.settings,
                        );
                        menu.showAtMouseEvent(ev);
                    }
                }
            })();
        });

        this.clearButton = createToolbarButton(
            container,
            'Clear all routing',
            'trash',
        );
        this.clearButton.addEventListener('click', () => {
            this.view.clearAllRouting(true);
        });

        this.updateControlsToState();
    }

    protected override onControlUnmount(): void {
        this.sourceButton = null;
        this.destinationButton = null;
        this.clearButton = null;
    }

    /**
     * Shows or hides the destination and clear buttons based on whether
     * `view.display.routingSource` is currently set.
     */
    public updateControlsToState(): void {
        const hasSource = Boolean(this.view.display?.routingSource);
        this.destinationButton?.classList.toggle('mv-hidden', !hasSource);
        this.clearButton?.classList.toggle('mv-hidden', !hasSource);
    }
}

/**
 * MapLibre toolbar control for dropping a quick pin at the device's current GPS
 * coordinates directly into the active note.
 */
export class GpsPinDropControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** GPS pin-drop button rendered inside the control group. */
    public button: HTMLButtonElement | null = null;
    private busy = false;

    /**
     * Creates a GPS pin-drop control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer` that handles `dropPinAtGps()`.
     */
    constructor(options: MapHudControlOptions, view: MapContainer) {
        super(options);
        this.view = view;
    }

    protected override mountContent(container: HTMLElement): void {
        this.button = createToolbarButton(
            container,
            'Drop GPS pin into note',
            'locate-fixed',
        );
        this.button.addEventListener('click', (ev: MouseEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
            void this.view.dropPinAtGps();
        });
        this.setBusy(this.busy);
    }

    protected override onControlUnmount(): void {
        this.button = null;
    }

    /**
     * Toggles the `'mv-busy'` visual state while a GPS fix is being acquired.
     *
     * @param busy `true` to show the busy indicator; `false` to clear it.
     */
    public setBusy(busy: boolean): void {
        this.busy = busy;
        if (!this.button) return;
        this.button.classList.toggle('mv-busy', busy);
    }
}

/**
 * MapLibre toolbar control for toggling the pan-and-aim crosshair pin-drop mode
 * on the map.
 */
export class ThumbPinDropControl extends BaseHudControl {
    /** Owning map container. */
    public view: MapContainer;
    /** Crosshair pin-drop toggle button rendered inside the control group. */
    public button: HTMLButtonElement | null = null;
    private active = false;

    /**
     * Creates a crosshair (thumb) pin-drop toggle control.
     *
     * @param options Control positioning and configuration options.
     * @param view Owning `MapContainer` that handles `toggleCrosshairPinDrop()`.
     */
    constructor(options: MapHudControlOptions, view: MapContainer) {
        super(options);
        this.view = view;
    }

    protected override mountContent(container: HTMLElement): void {
        this.button = createToolbarButton(
            container,
            'Drop pin on map (pan & aim)',
            'map-pin-plus',
        );
        this.button.addEventListener('click', (ev: MouseEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.view.toggleCrosshairPinDrop();
        });
        this.updateIcon(this.active);
    }

    protected override onControlUnmount(): void {
        this.button = null;
    }

    /**
     * Toggles the `'on'` and `'is-active'` CSS classes on `button` to reflect
     * whether crosshair pin-drop mode is active.
     *
     * @param active `true` when crosshair pin-drop mode is active; `false` otherwise.
     */
    public updateIcon(active: boolean): void {
        this.active = active;
        if (!this.button) return;
        this.button.classList.toggle('on', active);
        this.button.classList.toggle('is-active', active);
        this.button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
}

/**
 * Floating collapsible MapLibre `IControl` mounting {@link CartographicLegend}
 * in the bottom-left corner of the map via {@link MvSvelteHostControl} to
 * summarize active styled vector layers.
 */
export class LegendControl extends BaseHudControl {
    private entries: LegendEntry[];
    private onClose?: () => void;
    private component: CartographicLegendInstance | null = null;

    /**
     * Create a new cartographic legend control.
     *
     * @param options Control positioning options (defaults to `'bottom-left'`).
     * @param initialEntries Initial deduplicated legend entries.
     * @param onClose Optional callback invoked when the user clicks the legend close button.
     */
    constructor(
        options: MapHudControlOptions,
        initialEntries: LegendEntry[],
        onClose?: () => void,
    ) {
        super({
            position: 'bottom-left',
            ariaLabel: 'Cartographic legend',
            ...options,
        });
        this.entries = initialEntries;
        this.onClose = onClose;
    }

    protected override getContainerClassName(): string {
        return 'mv-legend-control-host';
    }

    protected override mountContent(container: HTMLElement): () => void {
        this.component = mount(CartographicLegend, {
            target: container,
            props: {
                initialEntries: this.entries,
                onClose: this.onClose,
            },
        }) as CartographicLegendInstance;
        return () => {
            if (this.component) {
                void unmount(this.component);
                this.component = null;
            }
        };
    }

    /**
     * Push updated deduplicated legend entries into the mounted Svelte component.
     *
     * @param nextEntries Updated array of visible legend rows.
     */
    public updateEntries(nextEntries: LegendEntry[]): void {
        this.entries = nextEntries;
        this.component?.updateEntries(nextEntries);
    }
}

/** Alias for {@link LegendControl} for Pure-WebGL MapContainer wiring. */
export const CartographicLegendControl = LegendControl;
