/**
 * @module miniMapView
 * Compact sidebar `ItemView` (`'minimap'`) that continuously tracks the active
 * note and auto-zooms to its markers. Currently kept dormant (unregistered in
 * `MapViewPlugin.onload`).
 */

import { TFile, type ViewStateResult, WorkspaceLeaf } from 'obsidian';
import { BaseMapView } from 'src/baseMapView';
import MapViewPlugin from 'src/main';
import { type ViewSettings } from 'src/mapContainer';
import { type MapState } from 'src/mapState';
import { type PluginSettings } from 'src/settings';

/**
 * Compact map view tailored for a side pane.
 *
 * Enforces `followActiveNote = true` on open and on every `setState`, hides the
 * map canvas when no file is active, and enables `autoZoom` with fallback to
 * `defaultState` when the active note contains no markers.
 */
export class MiniMapView extends BaseMapView {
    /**
     * Creates a `MiniMapView` with compact controls and active-note auto-zoom.
     *
     * @param leaf Workspace leaf hosting the mini map.
     * @param settings Global plugin settings.
     * @param plugin Owning `MapViewPlugin` instance.
     */
    constructor(
        leaf: WorkspaceLeaf,
        settings: PluginSettings,
        plugin: MapViewPlugin,
    ) {
        const viewSettings: ViewSettings = {
            showMinimizeButton: false,
            showZoomButtons: true,
            showMapControls: true,
            showFilters: false,
            showView: true,
            viewTabType: 'mini',
            showLinks: false,
            showEmbeddedControls: false,
            showPresets: false,
            showEdit: false,
            showSearch: true,
            showRouting: false,
            showRealTimeButton: true,
            showPinDropControls: true,
            showLockButton: false,
            showOpenButton: true,
            autoZoom: true,
            emptyFitRevertsToDefault: true,
        };
        super(leaf, settings, viewSettings, plugin);
    }

    /**
     * Opens the view and forces `followActiveNote` to remain enabled.
     *
     * @returns Promise resolving after `BaseMapView.onOpen` completes.
     */
    async onOpen() {
        await super.onOpen();
        this.mapContainer.state.followActiveNote = true;
    }

    /**
     * Restores view state while enforcing the `followActiveNote = true` invariant.
     *
     * @param state Incoming map state (mutated to set `followActiveNote = true`).
     * @param result Obsidian view state result object for history tracking.
     * @returns Promise resolving once the state has been applied.
     */
    async setState(state: MapState, result: ViewStateResult) {
        state.followActiveNote = true;
        await super.setState(state, result);
    }

    /**
     * Returns the Obsidian registered view type identifier (`'minimap'`).
     *
     * @returns View type identifier `'minimap'`.
     */
    getViewType() {
        return 'minimap';
    }

    /**
     * Returns the human-readable tab/pane title for this view.
     *
     * @returns Display title `'Mini Map View'`.
     */
    getDisplayText() {
        return 'Mini Map View';
    }

    /**
     * Returns the Lucide icon name used in the sidebar tab header.
     *
     * @returns Icon identifier `'map-pin'`.
     */
    getIcon() {
        return 'map-pin';
    }

    /**
     * Updates the mini map for the newly focused note when the pane is visible,
     * hiding the map canvas when no file is open.
     *
     * @param file Newly opened or active file, or nullish when no note is open.
     * @returns Promise resolving once the view update finishes.
     */
    async onFileOpen(file: TFile) {
        if (!this.contentEl.isShown) return;
        await super.onFileOpen(file);
        this.mapContainer.display.mapDiv?.setCssProps({
            visibility: file ? 'visible' : 'hidden',
        });
    }
}
