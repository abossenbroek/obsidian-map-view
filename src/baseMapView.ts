/**
 * @module baseMapView
 * Abstract Obsidian `ItemView` base class for workspace-leaf Map View instances
 * (`MainMapView`, `MiniMapView`). Bridges Obsidian leaf history, pane menus,
 * active-note tracking, and theme resolution onto `MapContainer`.
 */

import {
    ItemView,
    MarkdownView,
    Menu,
    MenuItem,
    TFile,
    Vault,
    type ViewStateResult,
    WorkspaceLeaf,
} from 'obsidian';
// Ugly hack for obsidian-leaflet compatability, see https://github.com/esm7/obsidian-map-view/issues/6
import 'leaflet-fullscreen';
import 'leaflet/dist/leaflet.css';
import 'leaflet-geosearch/dist/geosearch.css';
import 'leaflet.markercluster/dist/MarkerCluster.css';
import 'leaflet.markercluster/dist/MarkerCluster.Default.css';
import 'leaflet.markercluster';

import * as consts from 'src/consts';
import MapViewPlugin from 'src/main';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { copyState, type MapState, mergeStates } from 'src/mapState';
import { openManagerDialog } from 'src/offlineTiles.svelte';
import { type PluginSettings } from 'src/settings';
import * as utils from 'src/utils';

/**
 * Abstract base `ItemView` shared by full-leaf Map View subclasses.
 *
 * Distinct from `BasesMapView` (which extends Obsidian's `BasesView` for
 * Obsidian Bases integration). Owns a `MapContainer`, hooks
 * `highLevelSetViewState` into `WorkspaceLeaf.setViewState` for Obsidian
 * navigation history, and listens for active-file switches.
 */
export abstract class BaseMapView extends ItemView {
    /** Underlying map controller managing Leaflet, markers, and controls. */
    public mapContainer: MapContainer;
    /** The state that was last saved to Obsidian's history stack. */
    private lastSavedState: MapState;
    private plugin: MapViewPlugin;
    private settings: PluginSettings;

    /**
     * Constructs a new workspace-leaf map view and wires `MapContainer` state
     * updates through `this.leaf.setViewState`.
     *
     * @param leaf Workspace leaf hosting this view.
     * @param settings Global Map View plugin settings.
     * @param viewSettings Feature/control visibility flags for this specific view type.
     * @param plugin Owning `MapViewPlugin` instance.
     */
    constructor(
        leaf: WorkspaceLeaf,
        settings: PluginSettings,
        viewSettings: ViewSettings,
        plugin: MapViewPlugin,
    ) {
        super(leaf);
        this.settings = settings;
        this.plugin = plugin;
        this.navigation = true;
        this.icon = 'map-pin';
        this.mapContainer = new MapContainer(
            this.contentEl,
            settings,
            viewSettings,
            plugin,
            plugin.app,
        );

        this.mapContainer.highLevelSetViewState = (
            partialState: Partial<MapState>,
        ): MapState => {
            if (!this.leaf || this.leaf.view == null) return;
            const viewState = this.leaf?.getViewState();
            if (viewState?.state) {
                const newState = mergeStates(
                    viewState.state as MapState,
                    partialState,
                );
                void this.leaf.setViewState({ ...viewState, state: newState });
                return newState;
            }
            return null;
        };

        this.registerEvent(
            this.app.workspace.on('file-open', (file: TFile) => {
                void this.onFileOpen(file);
            }),
        );
        this.registerEvent(
            this.app.workspace.on(
                'active-leaf-change',
                (leaf: WorkspaceLeaf) => {
                    if (leaf?.view instanceof MarkdownView) {
                        const file = leaf.view.file;
                        void this.onFileOpen(file);
                    }
                },
            ),
        );
    }

    /**
     * Populates the Obsidian pane header menu with Map View actions (copy URL,
     * copy embed code block, offline tile manager, and offline tile highlight toggle).
     *
     * Uses `this.containerEl.doc.body` rather than global `document.body` so
     * popout windows toggle styling in their own document.
     *
     * @param menu Obsidian menu instance to populate.
     * @param source Invocation source string provided by Obsidian.
     */
    onPaneMenu(menu: Menu, source: string) {
        menu.addItem((item: MenuItem) => {
            item.setTitle('Copy Map View URL').onClick(() => {
                this.mapContainer.copyStateUrl();
            });
            item.setIcon('curly-braces');
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle('Copy Map View code block').onClick(() => {
                this.mapContainer.copyCodeBlock();
            });
            item.setIcon('curly-braces');
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle('Offline maps...').onClick(() => {
                openManagerDialog(
                    this.plugin,
                    this.settings,
                    this.mapContainer,
                );
            });
            item.setIcon('download');
        });
        menu.addItem((item: MenuItem) => {
            item.setTitle('Highlight offline tiles').onClick(() => {
                this.containerEl.doc.body.classList.toggle(
                    'mv-highlight-offline',
                );
            });
            item.setIcon('scan');
            item.setChecked(
                this.containerEl.doc.body.classList.contains(
                    'mv-highlight-offline',
                ),
            );
        });
        super.onPaneMenu(menu, source);
    }

    /**
     * Native Obsidian `ItemView.setState` hook.
     *
     * Callers should not invoke this directly; use `this.leaf.setViewState(...)`
     * (or `mapContainer.highLevelSetViewState`) so Obsidian can record history
     * entries when `result.history` is flagged. Passes `this.mapContainer.freezeMap`
     * through so user-initiated pans/zooms are not echoed back to Leaflet.
     *
     * @param state Target `MapState` supplied by Obsidian.
     * @param result Mutable result object whose `history` flag controls navigation history recording.
     * @returns Promise that resolves once `MapContainer` finishes applying the state.
     */
    async setState(state: MapState, result: ViewStateResult) {
        if (this.shouldSaveToHistory(state)) {
            result.history = true;
            this.lastSavedState = copyState(state);
        }
        await this.mapContainer.internalSetViewState(
            state,
            true,
            false,
            this.mapContainer.freezeMap,
        );
    }

    /**
     * Native Obsidian `ItemView.getState` hook returning the current logical `MapState`.
     *
     * @returns Current `MapState` managed by `mapContainer`.
     */
    getState() {
        return this.mapContainer.state;
    }

    /**
     * Determines whether transitioning to `newState` is substantial enough, relative
     * to `lastSavedState`, to warrant a new entry in Obsidian's navigation history.
     *
     * Consumes and clears `newState.forceHistorySave` if set.
     *
     * @param newState Candidate incoming `MapState`.
     * @returns `true` if the transition should be saved to Obsidian history; `false` otherwise.
     */
    shouldSaveToHistory(newState: MapState) {
        if (!this.mapContainer.settings.saveHistory) return false;
        if (!this.lastSavedState) return true;
        if (newState.forceHistorySave) {
            newState.forceHistorySave = false;
            return true;
        }
        // If the zoom changed by HISTORY_SAVE_ZOOM_DIFF -- save the history
        if (
            Math.abs(newState.mapZoom - this.lastSavedState.mapZoom) >=
            consts.HISTORY_SAVE_ZOOM_DIFF
        )
            return true;
        // If the previous center is no longer visible -- save the history
        // (this is partially cheating because we use the actual map and not the state object)
        if (
            this.lastSavedState.mapCenter &&
            this.mapContainer.display.map &&
            !this.mapContainer.display.map
                .getBounds()
                .contains(this.lastSavedState.mapCenter)
        )
            return true;
        if (
            newState.query != this.lastSavedState.query ||
            newState.chosenMapSource != this.lastSavedState.chosenMapSource
        )
            return true;
        return false;
    }

    /**
     * Resolves whether this view should render in dark mode based on plugin
     * settings and, in `'auto'` mode, the Obsidian vault theme and owning document
     * body class (safe across popout windows).
     *
     * @param settings Plugin settings providing `chosenMapMode`.
     * @returns `true` when dark tiles/styling should be used; `false` for light mode.
     */
    isDarkMode(settings: PluginSettings): boolean {
        if (settings.chosenMapMode === 'dark') return true;
        if (settings.chosenMapMode === 'light') return false;

        // Auto mode - check if the theme is dark
        const theme = (
            this.app.vault as Vault & { getConfig?: (key: string) => unknown }
        ).getConfig?.('theme');
        if (theme === 'obsidian') return true;
        else if (theme === 'moonstone') return false;
        else if (theme === 'system')
            return !this.containerEl.doc.body.classList.contains('theme-light');

        return false;
    }

    /**
     * Opens the underlying `MapContainer` and completes `ItemView` initialization.
     *
     * @returns Promise resolving when both the container and base view have opened.
     */
    async onOpen() {
        await this.mapContainer.onOpen();
        return super.onOpen();
    }

    /**
     * Tears down the underlying `MapContainer` (listeners, timers, popups, GPS
     * subscriptions) before closing the `ItemView`.
     *
     * @returns Promise returned by `ItemView.onClose`.
     */
    onClose() {
        this.mapContainer.onClose();
        return super.onClose();
    }

    /**
     * Notifies Leaflet to recalculate container dimensions when the Obsidian leaf resizes.
     */
    onResize() {
        this.mapContainer?.display?.map?.invalidateSize();
    }

    /**
     * Responds to active Markdown note changes when `followActiveNote` is enabled.
     *
     * Updates the query only when the resolved query string actually changes (preserving
     * manual pan/zoom on repeated clicks of the same note), unless `viewSettings.autoZoom`
     * explicitly forces re-zooming on every switch.
     *
     * @param file Newly opened or focused vault file.
     * @returns Promise resolving once any resulting state update finishes.
     */
    async onFileOpen(file: TFile) {
        if (
            !this.mapContainer.isOpen ||
            !this.mapContainer.display.map ||
            !this.getState()?.followActiveNote
        ) {
            return;
        }
        if (file) {
            if (!this.leaf || this.leaf.view == null) return;
            const viewState = this.leaf?.getViewState();
            if (viewState?.state) {
                const mapState = viewState.state as MapState;
                const newQuery = utils.replaceFollowActiveNoteQuery(
                    file,
                    this.mapContainer.settings,
                );
                // Change the map state only if the file has actually changed. If the user just went back
                // and forth and the map is still focused on the same file, don't ruin the user's possible
                // zoom and pan.
                // However, if the view is an auto-zoom view (unlike an auto-zoom global setting), we re-zoom
                // on every switch
                if (
                    mapState.query != newQuery ||
                    this.mapContainer.viewSettings.autoZoom
                ) {
                    mapState.query = newQuery;
                    await this.mapContainer.internalSetViewState(
                        mapState,
                        true,
                        true,
                    );
                }
            }
        }
    }
}
