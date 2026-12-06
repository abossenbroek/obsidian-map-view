/**
 * @module basesMapView
 * Obsidian Bases view integration (`BasesView` type `'map-view-plugin'`).
 * Connects Bases query results and `.base` view options to `MapContainer` while
 * enforcing security invariants against unsolicited GPS tracking on load.
 */

import * as leaflet from 'leaflet';
import { type BasesAllOptions, BasesView, QueryController } from 'obsidian';
import MapViewPlugin from 'src/main';

import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { type MapState, mergeStates } from 'src/mapState';
import { type PluginSettings } from 'src/settings';

/**
 * Custom Obsidian `BasesView` that plots files returned by a Bases query on an
 * interactive `MapContainer`.
 *
 * Persists user-driven pan/zoom changes back into the Bases view config and
 * intentionally omits/overrides `followMyLocation` when reading `.base` config
 * so shared or synced `.base` files cannot auto-enable live GPS tracking.
 */
export class BasesMapView extends BasesView {
    /** Registered Bases view type identifier. */
    type = 'map-view-plugin';

    /** Underlying map container rendering the filtered Bases entries. */
    public mapContainer: MapContainer;
    // private resizeObserver: ResizeObserver;
    private settings: PluginSettings;
    private parentEl: HTMLElement;

    /**
     * Constructs a `BasesMapView` and its backing `MapContainer`.
     *
     * @param controller Obsidian Bases `QueryController` supplying query results and config.
     * @param parentEl Host DOM element provided by Bases.
     * @param settings Global Map View plugin settings.
     * @param plugin Owning `MapViewPlugin` instance.
     */
    constructor(
        controller: QueryController,
        parentEl: HTMLElement,
        settings: PluginSettings,
        plugin: MapViewPlugin,
    ) {
        super(controller);
        this.settings = settings;
        this.parentEl = parentEl;

        const viewSettings: ViewSettings = {
            showMinimizeButton: true,
            showZoomButtons: true,
            showMapControls: true,
            showFilters: false,
            showView: false,
            showLinks: false,
            viewTabType: 'regular',
            showEmbeddedControls: false,
            showPresets: false,
            showEdit: true,
            showSearch: true,
            showRouting: true,
            showRealTimeButton: true,
            showLockButton: false,
            showOpenButton: false,
            autoZoom: true,
            emptyFitRevertsToDefault: true,
        };

        this.mapContainer = new MapContainer(
            parentEl,
            settings,
            viewSettings,
            plugin,
            plugin.app,
        );
    }

    /**
     * Opens the `MapContainer`, applies embedded height when rendered inside a
     * note embed, and registers a callback to persist user pan/zoom changes back
     * into `this.config`.
     */
    onload(): void {
        void this.mapContainer.onOpen();
        this.setHeight(this.mapContainer.state.embeddedHeight);
        this.mapContainer.onStateChangedByUserCallback = (
            newState: MapState,
        ) => {
            this.config.set(
                'mapCenter',
                `${newState.mapCenter.lat},${newState.mapCenter.lng}`,
            );
            this.config.set('mapZoom', newState.mapZoom);
        };
    }

    /**
     * Tears down the underlying `MapContainer` when the Bases view is unloaded.
     */
    onunload() {
        this.mapContainer?.onClose();
    }

    /**
     * Applies an explicit pixel height to the map container when this Bases view
     * is embedded inside a Markdown note (`isEmbedded()` is `true`).
     *
     * @param height Desired height in pixels; ignored when non-positive or unchanged.
     */
    setHeight(height: number) {
        if (this.isEmbedded()) {
            const currentHeight = parseInt(
                this.mapContainer.display.viewDiv.style.height,
            );
            if (
                height &&
                height > 0 &&
                (!currentHeight || currentHeight !== height)
            ) {
                this.mapContainer.display.viewDiv.style.height = `${height}px`;
            }
        }
    }

    /**
     * Walks up the DOM ancestor chain to detect whether this Bases view is
     * embedded inside a note (`.bases-embed` or `.block-language-base`) rather
     * than rendered as a full workspace leaf.
     *
     * @returns `true` if hosted inside an embedded Bases block; `false` otherwise.
     */
    isEmbedded(): boolean {
        let element = this.parentEl;
        while (element) {
            if (
                element.hasClass('bases-embed') ||
                element.hasClass('block-language-base')
            ) {
                return true;
            }
            element = element.parentElement;
        }
        return false;
    }

    /**
     * Invalidates Leaflet's cached size on container resize and re-runs
     * `autoFitMapToMarkers` when `autoFit` is active.
     */
    onResize(): void {
        if (
            this.mapContainer?.display?.mapDiv &&
            this.mapContainer.display.map
        ) {
            this.mapContainer.display.map.invalidateSize();
            const mapSize = this.mapContainer.display.map.getSize();
            if (mapSize.x > 0 && mapSize.y > 0) {
                // On a size invalidation, if the state requires us to auto-fit, we must run it again
                if (this.mapContainer.getState().autoFit)
                    void this.mapContainer.autoFitMapToMarkers();
            }
        }
    }

    /**
     * Obsidian Bases lifecycle hook invoked whenever the query result set or
     * `.base` view options change. Re-parses config, injects `this.data` into
     * `MapContainer.basesQueryResult`, and forces a map refresh.
     */
    public onDataUpdated(): void {
        const [partialState, partialViewSettings] =
            this.viewConfigToMapStructures();
        const fullState = mergeStates(this.settings.defaultState, partialState);
        this.mapContainer.basesQueryResult = this.data;
        void this.mapContainer.highLevelSetViewStateAsync(fullState, true);
        this.mapContainer.display.controls.setViewSettings(partialViewSettings);
        this.setHeight(fullState.embeddedHeight);
    }

    /**
     * Applies a partial `MapState` update to the underlying `MapContainer`.
     *
     * @param state Partial map state overrides.
     * @returns Promise resolving to the updated `MapState`, or `null`/`undefined` if no update occurred.
     */
    async setState(state: Partial<MapState>): Promise<MapState> {
        return this.mapContainer.highLevelSetViewState(state);
    }

    /**
     * Reads and type-coerces declared Bases view options from `this.config` into
     * a `[Partial<MapState>, Partial<ViewSettings>]` tuple.
     *
     * Security invariant: unconditionally sets `mapState.followMyLocation = false`
     * so shared/synced `.base` files cannot auto-enable live GPS tracking and
     * leak user coordinates via tile requests.
     *
     * @returns Tuple of `[mapState, viewSettings]` extracted from the current Bases config.
     */
    private viewConfigToMapStructures(): [
        Partial<MapState>,
        Partial<ViewSettings>,
    ] {
        const rawConfig: Record<string, unknown> = {};
        const mapState: Partial<MapState> = {};
        const viewSettings: Partial<ViewSettings> = {};
        const viewOptions = BasesMapView.getViewOptions(this.settings);

        // Helper function to process view options and extract keys
        const processViewOptions = (options: BasesAllOptions[]) => {
            for (const option of options) {
                if (option.type === 'group') {
                    // Recursively process group items
                    processViewOptions(option.items);
                } else {
                    const value = this.config.get(option.key);
                    if (value !== undefined) rawConfig[option.key] = value;
                }
            }
        };

        processViewOptions(viewOptions);

        // Extract and coerce known fields safely
        if (typeof rawConfig.query === 'string') {
            mapState.query = rawConfig.query;
        }
        if (typeof rawConfig.chosenMapSource === 'number') {
            mapState.chosenMapSource = rawConfig.chosenMapSource;
        } else if (
            typeof rawConfig.chosenMapSource === 'string' &&
            rawConfig.chosenMapSource.length > 0
        ) {
            mapState.chosenMapSource = parseInt(rawConfig.chosenMapSource, 10);
        }
        if (typeof rawConfig.embeddedHeight === 'number') {
            mapState.embeddedHeight = rawConfig.embeddedHeight;
        }
        // Security: never enable real-time GPS tracking (`followMyLocation`) from
        // `.base` file config. Opening a shared or synced `.base` file with
        // `followMyLocation: true` could silently pan the map to the user's live
        // coordinates and trigger tile requests revealing their location to the
        // configured tile provider. Always force it to `false` on load so tracking
        // requires an explicit click on the map's locate button (matching
        // `stateFromParsedUrl` and `obsidian://mapview?mvaction=track`).
        mapState.followMyLocation = false;
        if (
            rawConfig.markerLabels === 'off' ||
            rawConfig.markerLabels === 'left' ||
            rawConfig.markerLabels === 'right'
        ) {
            mapState.markerLabels = rawConfig.markerLabels;
        }
        if (typeof rawConfig.showLinks === 'boolean') {
            mapState.showLinks = rawConfig.showLinks;
        }
        if (typeof rawConfig.linkColor === 'string') {
            mapState.linkColor = rawConfig.linkColor;
        }
        if (typeof rawConfig.mapZoom === 'number') {
            mapState.mapZoom = rawConfig.mapZoom;
        }
        if (
            typeof rawConfig.mapCenter === 'string' &&
            rawConfig.mapCenter.length > 0
        ) {
            const mapCenter = rawConfig.mapCenter
                .split(',')
                .map((part) => parseFloat(part.trim()));
            if (
                mapCenter.length === 2 &&
                !Number.isNaN(mapCenter[0]) &&
                !Number.isNaN(mapCenter[1])
            ) {
                mapState.mapCenter = new leaflet.LatLng(
                    mapCenter[0],
                    mapCenter[1],
                );
            }
        }
        if (typeof rawConfig.showEdit === 'boolean') {
            // This belongs to the view settings, not the state
            viewSettings.showEdit = rawConfig.showEdit;
        }

        return [mapState, viewSettings];
    }

    /**
     * Builds the Obsidian Bases view configuration schema (filters, tile source,
     * height, labels, links, center, and zoom). Intentionally excludes
     * `followMyLocation` as a security safeguard.
     *
     * @param settings Plugin settings providing default values and configured tile sources.
     * @returns Array of Obsidian Bases option descriptors.
     */
    static getViewOptions(settings: PluginSettings): BasesAllOptions[] {
        const mapCenter = settings.defaultState.mapCenter;
        return [
            {
                displayName: 'Additional Filters',
                key: 'query',
                type: 'text',
                default: '',
                placeholder: 'Map View query',
            },
            {
                displayName: 'View',
                type: 'group',
                items: [
                    {
                        displayName: 'Map Source',
                        key: 'chosenMapSource',
                        type: 'dropdown',
                        options: Object.fromEntries(
                            settings.mapSources.map((tileSource, index) => [
                                index.toString(),
                                tileSource.name,
                            ]),
                        ),
                        default:
                            settings.defaultState.chosenMapSource.toString(),
                    },
                    {
                        displayName: 'Embedded Height',
                        key: 'embeddedHeight',
                        type: 'slider',
                        min: 50,
                        max: 800,
                        step: 25,
                        default: settings.defaultState.embeddedHeight,
                    },
                    // Intentionally omit `followMyLocation` from `.base` view options so
                    // shared/synced `.base` files cannot auto-enable live GPS tracking on load.
                    {
                        displayName: 'Labels',
                        key: 'markerLabels',
                        type: 'dropdown',
                        options: {
                            off: 'No labels',
                            left: 'Left labels',
                            right: 'Right labels',
                        },
                        default: settings.defaultState.markerLabels,
                    },
                    // {
                    // 	displayName: 'Show Edit Controls',
                    // 	key: 'showEdit',
                    // 	type: 'toggle',
                    // 	default: true
                    // }
                ],
            },
            {
                displayName: 'Links',
                type: 'group',
                items: [
                    {
                        displayName: 'Links',
                        key: 'showLinks',
                        type: 'toggle',
                        default: settings.defaultState.showLinks,
                    },
                    {
                        displayName: 'Link Color',
                        key: 'linkColor',
                        type: 'text',
                        default: settings.defaultState.linkColor,
                    },
                ],
            },
            {
                displayName: 'Positioning',
                type: 'group',
                items: [
                    {
                        displayName: 'Map Center',
                        key: 'mapCenter',
                        type: 'text',
                        default: `${mapCenter.lat},${mapCenter.lng}`,
                    },
                    {
                        displayName: 'Map Zoom',
                        key: 'mapZoom',
                        type: 'slider',
                        min: 1,
                        max: 18,
                        step: 1,
                        default: settings.defaultState.mapZoom,
                    },
                ],
            },
        ];
    }

    // onResize() {
    //     if (this.mapContainer.display.mapDiv) {
    //         this.mapContainer.display.map.invalidateSize();
    //         const mapSize = this.mapContainer.display.map.getSize();
    //         if (mapSize.x > 0 && mapSize.y > 0) {
    //             // On a size invalidation, if the state requires us to auto-fit, we must run it again
    //             if (this.mapContainer.getState().autoFit)
    //                 this.mapContainer.autoFitMapToMarkers();
    //         }
    //     }
    // }
}
