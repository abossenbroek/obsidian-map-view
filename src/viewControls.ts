/**
 * @module viewControls
 *
 * Map View UI control panel host and Leaflet map toolbar controls.
 * Mounts the Svelte `ViewControlsPanel` and defines custom `leaflet.Control`
 * buttons for marker search, real-time GPS centering, map locking, edit mode,
 * KML/GPX/GeoJSON import, routing, and GPS/thumb pin dropping.
 */
import * as leaflet from 'leaflet';
import { App, getIcon, Menu, MenuItem, Notice, TFile } from 'obsidian';
import type { CameraFormat } from 'src/cartography/fovGeometry';
import type {
    FillPatternType,
    MarkerShapeType,
    StrokeDashPreset,
} from 'src/cartography/geojsonStyleResolver';
import type { LegendEntry } from 'src/cartography/layerSummary';
import { FileMarker } from 'src/fileMarker';
import { convertToGeoJson, createGeoJsonInFile } from 'src/geojsonLayer';
import { LayerCache } from 'src/layerCache';
import { LocationSearchDialog, SuggestInfo } from 'src/locationSearchDialog';
import MapViewPlugin from 'src/main';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { getMarkerFromUser } from 'src/markerSelectDialog';
import * as menus from 'src/menus';
import { type PluginSettings } from 'src/settings';
import { SvelteModal } from 'src/svelte';
import { mount, unmount } from 'svelte';
import CartographicLegend from './components/CartographicLegend.svelte';
import ImportDialog from './components/ImportDialog.svelte';
import ViewControlsPanel from './components/ViewControlsPanel.svelte';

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
    /** When `true`, two map clicks place a geodesic Camera FOV Wedge instead of standard Geoman draw. */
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

/**
 * Lifecycle wrapper around the Svelte `ViewControlsPanel` component rendered
 * inside a `MapContainer`. Holds shared `editModeTools` state and bridges
 * imperative calls from Leaflet/TypeScript code into the Svelte component.
 */
export class ViewControls {
    private parentElement: HTMLElement;
    private settings: PluginSettings;
    private viewSettings: ViewSettings;
    private app: App;
    private view: MapContainer;
    private plugin: MapViewPlugin;

    private controlPanel: ViewControlsPanelInstance | null = null;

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
     * Creates a controls host bound to `parentElement` and `view`.
     * Call `createControls()` to mount the Svelte panel.
     *
     * @param parentElement Container element into which `ViewControlsPanel` will be mounted.
     * @param settings Plugin settings passed to the Svelte controls panel.
     * @param viewSettings Per-view UI visibility flags (e.g. embedded vs. full map view).
     * @param app Obsidian application instance.
     * @param view Owning `MapContainer` controlled by this panel.
     * @param plugin Active Map View plugin instance.
     */
    constructor(
        parentElement: HTMLElement,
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
     * Unmounts any existing `ViewControlsPanel` instance and mounts a fresh one.
     */
    public reload() {
        if (this.controlPanel) {
            void unmount(this.controlPanel);
        }
        this.createControls();
    }

    /**
     * Mounts the Svelte `ViewControlsPanel` into `parentElement`.
     */
    createControls() {
        this.controlPanel = mount(ViewControlsPanel, {
            target: this.parentElement,
            props: {
                app: this.app,
                plugin: this.plugin,
                settings: this.settings,
                view: this.view,
                viewSettings: this.viewSettings,
                editModeTools: this.editModeTools,
            },
        }) as ViewControlsPanelInstance;
    }

    /**
     * Shallow-merges updated `ViewSettings` fields into `this.viewSettings`.
     *
     * @param newSettings Partial view settings overrides to apply.
     */
    setViewSettings(newSettings: Partial<ViewSettings>) {
        Object.assign(this.viewSettings, newSettings);
    }

    /**
     * Synchronizes the mounted Svelte control panel with the latest `MapContainer` state.
     */
    public updateControlsToState() {
        if (this.controlPanel) this.controlPanel.updateControlsToState();
    }

    /**
     * Expands the Edit Mode section in the control panel and optionally
     * pre-selects `file` as the target note.
     *
     * @param file Optional note to set as the active Edit Mode destination.
     */
    public openEditSection(file?: TFile) {
        if (this.controlPanel) this.controlPanel.openEditSection(file);
    }

    /**
     * Refreshes the Layer Manager file/sub-group summary tree in the control panel.
     */
    public refreshLayerSummaries() {
        this.controlPanel?.refreshLayerSummaries?.();
    }
}

/**
 * Leaflet toolbar control providing a place/marker search trigger and a button
 * to clear the temporary search-result marker from the map.
 */
export class SearchControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    plugin: MapViewPlugin;
    settings: PluginSettings;
    searchButton: HTMLAnchorElement;
    clearButton: HTMLAnchorElement;

    /**
     * Creates a search toolbar control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings forwarded to `LocationSearchDialog`.
     */
    constructor(
        options: leaflet.ControlOptions,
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
     * Builds the Leaflet control bar containing the Search and Clear buttons.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );

        this.searchButton = div.createEl('a', 'mv-icon-button');
        this.searchButton.title = 'Search';
        this.searchButton.appendChild(getIcon('search'));
        this.searchButton.addEventListener('click', (_ev: MouseEvent) => {
            this.openSearch(this.view.getMarkers());
        });
        this.clearButton = div.createEl('a', 'mv-icon-button');
        this.clearButton.title = 'Clear search result';
        this.clearButton.appendChild(getIcon('trash'));
        this.clearButton.addClass('mv-hidden');
        this.clearButton.addEventListener('click', (_ev: MouseEvent) => {
            this.view.removeSearchResultMarker();
            this.clearButton.addClass('mv-hidden');
        });

        return div;
    }

    /**
     * Opens a `LocationSearchDialog` pre-populated with existing `FileMarker`
     * layers sorted closest-first to the current map center, biased to the
     * visible map bounds, and supporting Shift+Enter to navigate without
     * changing zoom/pan.
     *
     * @param existingLayers Layer cache supplying existing map markers to include alongside remote geocoding results.
     */
    openSearch(existingLayers: LayerCache) {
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
                    icon: marker.icon.options,
                });
            }
        }
        const markersByDistanceToCenter = markerSearchResults.sort(
            (item1: SuggestInfo, item2: SuggestInfo) => {
                const center = this.view.state.mapCenter;
                const d1 = item1.location.distanceTo(center);
                const d2 = item2.location.distanceTo(center);
                if (d1 < d2) return -1;
                else return 1;
            },
        );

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
                this.clearButton.removeClass('mv-hidden');
            }
        };
        searchDialog.searchArea = this.view.display.map.getBounds();
        searchDialog.open();
    }
}

/**
 * Leaflet toolbar control that centers the map on the user's real-time GPS
 * position and toggles its icon/tooltip to reflect location availability.
 */
export class RealTimeControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    settings: PluginSettings;
    locateButton: HTMLAnchorElement;

    /**
     * Creates a real-time geolocation centering control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: leaflet.ControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    /**
     * Builds the locate button (initially in the disabled/unavailable state).
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        this.locateButton = div.createEl('a', 'mv-icon-button');
        this.locateButton.addClass('mv-location-button');
        this.locateButton.addEventListener('click', (_ev: MouseEvent) => {
            this.view.goToRealTimeLocation();
        });
        this.disable();

        return div;
    }

    /**
     * Switches the button icon and tooltip to indicate an active GPS fix.
     */
    enable() {
        this.locateButton.empty();
        this.locateButton.appendChild(getIcon('locate'));
        this.locateButton.title = 'Go to current location';
    }

    /**
     * Switches the button icon and tooltip to indicate that GPS location is unavailable.
     */
    disable() {
        this.locateButton.empty();
        this.locateButton.appendChild(getIcon('locate-off'));
        this.locateButton.title = 'Location unavailable';
    }
}

/**
 * Leaflet toolbar control that toggles map pan/zoom locking (`view.setLock`).
 */
export class LockControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    settings: PluginSettings;
    lockButton: HTMLAnchorElement;
    locked: boolean = false;

    /**
     * Creates a map lock toggle control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: leaflet.ControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    /**
     * Builds the lock toggle button and wires click events to `view.setLock`.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        this.lockButton = div.createEl('a', 'mv-icon-button');
        const icon = getIcon('lock');
        this.lockButton.appendChild(icon);
        this.lockButton.addEventListener('click', (_ev: MouseEvent) => {
            this.locked = !this.locked;
            this.updateIcon();
            this.view.setLock(this.locked);
        });

        return div;
    }

    /**
     * Synchronizes internal lock state and button styling from the map state.
     *
     * @param locked Whether the map is currently locked.
     */
    updateFromState(locked: boolean) {
        this.locked = locked;
        this.updateIcon();
    }

    /**
     * Toggles the `'on'` CSS class on `lockButton` to reflect `this.locked`.
     */
    updateIcon() {
        if (this.locked) this.lockButton.addClass('on');
        else this.lockButton.removeClass('on');
    }
}

/**
 * Leaflet toolbar control that toggles Edit Mode on the map and expands the
 * control panel's Edit section when activated.
 */
export class EditControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    settings: PluginSettings;
    editButton: HTMLAnchorElement;

    /**
     * Creates an Edit Mode toggle control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: leaflet.ControlOptions,
        view: MapContainer,
        app: App,
        settings: PluginSettings,
    ) {
        super(options);
        this.view = view;
        this.app = app;
        this.settings = settings;
    }

    /**
     * Builds the Edit Mode button that toggles `view.state.editMode` and opens
     * the Edit controls section when entering Edit Mode.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        this.editButton = div.createEl('a', 'mv-icon-button');
        this.editButton.title = 'Edit Mode';
        const icon = getIcon('pencil');
        this.editButton.appendChild(icon);
        this.editButton.addEventListener('click', (_ev: MouseEvent) => {
            const newEditMode = !this.view.state.editMode;
            this.view.highLevelSetViewState({ editMode: newEditMode });
            if (newEditMode) {
                // Open the 'edit' view pane
                this.view.display.controls.openEditSection();
            }
        });

        return div;
    }

    /**
     * Synchronizes button styling from the map's current `editMode` flag.
     *
     * @param editMode Whether Edit Mode is currently active.
     */
    updateFromState(editMode: boolean) {
        this.updateIcon(editMode);
    }

    /**
     * Toggles the `'on'` CSS class on `editButton` according to `editMode`.
     *
     * @param editMode Whether Edit Mode is currently active.
     */
    updateIcon(editMode: boolean) {
        if (editMode) this.editButton.addClass('on');
        else this.editButton.removeClass('on');
    }
}

/**
 * Leaflet toolbar control shown during Edit Mode that opens a menu to import
 * geolocations from KML or import GPX/KML/GeoJSON paths either inline into the
 * active Edit Mode note or as a vault attachment.
 */
export class AddFileControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    plugin: MapViewPlugin;
    settings: PluginSettings;
    addFileButton: HTMLAnchorElement;

    /**
     * Creates an Edit Mode file-import toolbar control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings.
     */
    constructor(
        options: leaflet.ControlOptions,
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
    verifyNoteSelected() {
        if (!this.view.display.controls.editModeTools.noteToEdit) {
            new Notice('You must first select a note.');
            return false;
        }
        return true;
    }

    /**
     * Builds the import button and attaches the popup menu for KML marker
     * import, inline GeoJSON path import, and vault attachment import.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        this.addFileButton = div.createEl('a', 'mv-icon-button');
        this.addFileButton.title = 'Add from file...';
        const icon = getIcon('file-plus');
        this.addFileButton.appendChild(icon);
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
                    'Import a path and add to Edit Mode note (as inline)...',
                );
                item.onClick(async () => {
                    const result = await getFileFromUser();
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
                                        'The path was saved as an inline GeoJSON in the selected Edit Mode file.',
                                    );
                                } else new Notice('Error converting file');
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
                    const result = await getFileFromUser();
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

        async function getFileFromUser(): Promise<[string, string] | null> {
            return new Promise((resolve) => {
                const fileInput = div.createEl('input');
                fileInput.type = 'file';
                fileInput.addClass('mv-hidden');
                fileInput.accept = '.gpx,.kml,.geojson';

                fileInput.addEventListener('change', (event) => {
                    const target = event.target as HTMLInputElement;
                    if (target.files && target.files.length > 0) {
                        const inputFile = target.files[0];
                        void inputFile
                            .text()
                            .then((content) => {
                                resolve([inputFile.name, content]);
                            })
                            .catch(() => {
                                resolve(null);
                            });
                    } else {
                        resolve(null);
                    }
                });

                // Handle cancel case
                fileInput.addEventListener('cancel', () => {
                    resolve(null);
                });

                fileInput.click();
            });
        }

        return div;
    }
}

/**
 * Leaflet toolbar control for selecting a routing source marker, picking a
 * routing destination marker, and clearing active routing overlays.
 */
export class RoutingControl extends leaflet.Control {
    view: MapContainer;
    app: App;
    plugin: MapViewPlugin;
    settings: PluginSettings;
    sourceButton: HTMLAnchorElement;
    clearButton: HTMLAnchorElement;
    destinationButton: HTMLAnchorElement;

    /**
     * Creates a routing toolbar control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer`.
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings supplying external routing and GraphHopper profiles.
     */
    constructor(
        options: leaflet.ControlOptions,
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
     * Builds the routing source, destination, and clear buttons.
     * Selecting a source marker pans/zooms to it unless Shift+Enter is used;
     * destination and clear buttons remain hidden until a routing source is set.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );

        this.sourceButton = div.createEl('a', 'mv-icon-button');
        this.sourceButton.title = 'Select a routing source';
        this.sourceButton.appendChild(getIcon('flag'));
        this.sourceButton.addEventListener('click', (_ev: MouseEvent) => {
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

        this.destinationButton = div.createEl('a', 'mv-icon-button');
        this.destinationButton.title = 'Select a routing destination';
        this.destinationButton.appendChild(getIcon('milestone'));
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

        this.clearButton = div.createEl('a', 'mv-icon-button');
        this.clearButton.title = 'Clear all routing';
        this.clearButton.appendChild(getIcon('trash'));
        this.clearButton.addEventListener('click', (_ev: MouseEvent) => {
            this.view.clearAllRouting(true);
        });

        this.updateControlsToState();

        return div;
    }

    /**
     * Shows or hides the destination and clear buttons based on whether
     * `view.display.routingSource` is currently set.
     */
    public updateControlsToState() {
        if (!this.view.display.routingSource) {
            this.destinationButton.addClass('mv-hidden');
            this.clearButton.addClass('mv-hidden');
        } else {
            this.destinationButton.removeClass('mv-hidden');
            this.clearButton.removeClass('mv-hidden');
        }
    }
}

/**
 * Leaflet toolbar control for dropping a quick pin at the device's current GPS
 * coordinates directly into the active note.
 */
export class GpsPinDropControl extends leaflet.Control {
    view: MapContainer;
    button: HTMLAnchorElement;

    /**
     * Creates a GPS pin-drop control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer` that handles `dropPinAtGps()`.
     */
    constructor(options: leaflet.ControlOptions, view: MapContainer) {
        super(options);
        this.view = view;
    }

    /**
     * Builds the GPS pin-drop button. Calls `leaflet.DomEvent.disableClickPropagation`
     * on the control container and stops event propagation on click so tapping
     * the button never leaks through to Leaflet map click or drag handlers.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        leaflet.DomEvent.disableClickPropagation(div);
        this.button = div.createEl('a', 'mv-icon-button');
        this.button.title = 'Drop GPS pin into note';
        const icon = getIcon('locate-fixed');
        if (icon) this.button.appendChild(icon);
        this.button.addEventListener('click', (ev: MouseEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
            void this.view.dropPinAtGps();
        });
        return div;
    }

    /**
     * Toggles the `'mv-busy'` visual state while a GPS fix is being acquired.
     *
     * @param busy `true` to show the busy indicator; `false` to clear it.
     */
    setBusy(busy: boolean) {
        if (!this.button) return;
        if (busy) this.button.addClass('mv-busy');
        else this.button.removeClass('mv-busy');
    }
}

/**
 * Leaflet toolbar control for toggling the pan-and-aim crosshair pin-drop mode
 * on the map.
 */
export class ThumbPinDropControl extends leaflet.Control {
    view: MapContainer;
    button: HTMLAnchorElement;

    /**
     * Creates a crosshair (thumb) pin-drop toggle control.
     *
     * @param options Leaflet control positioning and configuration options.
     * @param view Owning `MapContainer` that handles `toggleCrosshairPinDrop()`.
     */
    constructor(options: leaflet.ControlOptions, view: MapContainer) {
        super(options);
        this.view = view;
    }

    /**
     * Builds the crosshair pin-drop toggle button. Calls
     * `leaflet.DomEvent.disableClickPropagation` on the control container and
     * prevents/stops click events so toggling the mode does not trigger map
     * clicks underneath the button.
     *
     * @param _map Leaflet map instance to which this control is being added (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map) {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-bar leaflet-control',
        );
        leaflet.DomEvent.disableClickPropagation(div);
        this.button = div.createEl('a', 'mv-icon-button');
        this.button.title = 'Drop pin on map (pan & aim)';
        const icon = getIcon('map-pin-plus');
        if (icon) this.button.appendChild(icon);
        this.button.addEventListener('click', (ev: MouseEvent) => {
            ev.preventDefault();
            ev.stopPropagation();
            this.view.toggleCrosshairPinDrop();
        });
        return div;
    }

    /**
     * Toggles the `'on'` CSS class on `button` to reflect whether crosshair
     * pin-drop mode is active.
     *
     * @param active `true` when crosshair pin-drop mode is active; `false` otherwise.
     */
    updateIcon(active: boolean) {
        if (!this.button) return;
        if (active) this.button.addClass('on');
        else this.button.removeClass('on');
    }
}

type CartographicLegendInstance = {
    updateEntries: (entries: LegendEntry[]) => void;
};

/**
 * Floating collapsible Leaflet control mounting {@link CartographicLegend} in the
 * bottom-left corner of the map to summarize active styled vector layers.
 */
export class LegendControl extends leaflet.Control {
    private entries: LegendEntry[];
    private onClose?: () => void;
    private component: CartographicLegendInstance | null = null;
    private hostDiv: HTMLDivElement | null = null;

    /**
     * Create a new cartographic legend control.
     * @param options Leaflet control positioning options (defaults to `bottomleft`).
     * @param initialEntries Initial deduplicated legend entries.
     * @param onClose Optional callback invoked when the user clicks the legend close button.
     */
    constructor(
        options: leaflet.ControlOptions,
        initialEntries: LegendEntry[],
        onClose?: () => void,
    ) {
        super(options);
        this.entries = initialEntries;
        this.onClose = onClose;
    }

    /**
     * Mount the Svelte `CartographicLegend` component into a Leaflet control container.
     * @param _map Leaflet map instance (unused).
     * @returns Control container element mounted by Leaflet.
     */
    onAdd(_map: leaflet.Map): HTMLElement {
        const div = leaflet.DomUtil.create(
            'div',
            'leaflet-control mv-legend-control-host',
        );
        leaflet.DomEvent.disableClickPropagation(div);
        leaflet.DomEvent.disableScrollPropagation(div);
        this.hostDiv = div;
        this.component = mount(CartographicLegend, {
            target: div,
            props: {
                initialEntries: this.entries,
                onClose: this.onClose,
            },
        }) as CartographicLegendInstance;
        return div;
    }

    /**
     * Unmount the Svelte `CartographicLegend` component cleanly when removed from the map.
     * @param _map Leaflet map instance (unused).
     */
    onRemove(_map: leaflet.Map) {
        if (this.component) {
            void unmount(this.component);
            this.component = null;
        }
        this.hostDiv = null;
    }

    /**
     * Push updated deduplicated legend entries into the mounted Svelte component.
     * @param nextEntries Updated array of visible legend rows.
     */
    public updateEntries(nextEntries: LegendEntry[]) {
        this.entries = nextEntries;
        this.component?.updateEntries(nextEntries);
    }
}
