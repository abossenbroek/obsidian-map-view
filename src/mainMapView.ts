/**
 * @module mainMapView
 * Primary full-featured Obsidian `ItemView` (`'map'`) for browsing, filtering,
 * searching, routing, and editing vault geolocations.
 */

import { WorkspaceLeaf } from 'obsidian';
import { BaseMapView } from 'src/baseMapView';
import MapViewPlugin from 'src/main';
import { type ViewSettings } from 'src/mapContainer';
import { type PluginSettings } from 'src/settings';

/**
 * Full-leaf interactive Map View exposing all workspace map controls (filters,
 * presets, links, editing, search, routing, real-time GPS, and pin-drop controls).
 *
 * Lock and embedded-open controls are disabled because main map leaves are always
 * interactive full views.
 */
export class MainMapView extends BaseMapView {
    /**
     * Creates a `MainMapView` configured with full desktop/mobile map controls.
     *
     * @param leaf Workspace leaf hosting the view.
     * @param settings Global plugin settings.
     * @param plugin Owning `MapViewPlugin` instance.
     */
    constructor(
        leaf: WorkspaceLeaf,
        settings: PluginSettings,
        plugin: MapViewPlugin,
    ) {
        const viewSettings: ViewSettings = {
            showMinimizeButton: true,
            showZoomButtons: true,
            showMapControls: true,
            showFilters: true,
            showView: true,
            viewTabType: 'regular',
            showLinks: true,
            showEmbeddedControls: false,
            showPresets: true,
            showEdit: true,
            showSearch: true,
            showRouting: true,
            showRealTimeButton: true,
            showPinDropControls: true,
            showLockButton: false,
            showOpenButton: false,
        };

        super(leaf, settings, viewSettings, plugin);
    }

    /**
     * Returns the Obsidian registered view type identifier (`'map'`).
     *
     * @returns View type identifier `'map'`.
     */
    getViewType() {
        return 'map';
    }

    /**
     * Returns the human-readable tab/pane title for this view.
     *
     * @returns Display title `'Interactive Map View'`.
     */
    getDisplayText() {
        return 'Interactive Map View';
    }
}
