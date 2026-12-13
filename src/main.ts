/**
 * @module main
 * Obsidian plugin entry point (`MapViewPlugin`). Registers all Map View views,
 * Obsidian Bases view, Markdown code-block processors, spatial file embeds,
 * `obsidian://mapview` protocol handlers, CLI handlers, editor extensions,
 * commands, context menus, and vault/metadata listeners that maintain the
 * global `LayerCache` across all active `MapContainer` instances.
 */

import { ViewPlugin } from '@codemirror/view';
import {
    Editor,
    FileView,
    type MarkdownFileInfo,
    type MarkdownPostProcessorContext,
    MarkdownView,
    Menu,
    Notice,
    type ObsidianProtocolData,
    Platform,
    Plugin,
    TAbstractFile,
    TFile,
    WorkspaceLeaf,
} from 'obsidian';
import type { EmbedContext, EmbedRegistry } from 'obsidian-typings';
import {
    BaseGeoLayer,
    cacheTagsFromLayers,
    verifyLocation,
} from 'src/baseGeoLayer';
import { BasesMapView } from 'src/basesMapView';
import { registerCliHandlers } from 'src/cli';
import * as consts from 'src/consts';
import {
    disposeDebugLogs,
    logDebug,
    logError,
    logInfo,
    logWarn,
    setDebugEnabled,
} from 'src/debugLog';
import { DebugLogModal, renderEmbeddedMapErrorBox } from 'src/debugLogModal';
import { DisplayRulesCache } from 'src/displayRulesCache';
import { EmbeddedComponent } from 'src/embeddedComponent';
// import { MiniMapView } from 'src/miniMapView';
import { EmbeddedMap } from 'src/embeddedMap';
import {
    buildAndAppendFileMarkers,
    FileMarker,
    getFrontMatterLocation,
    matchInlineLocation,
} from 'src/fileMarker';
import { GeoLatLng, type LatLngLike } from 'src/geo/latLng';
import {
    buildGeoJsonLayers,
    GEOJSON_EVERYTHING,
    GEOJSON_FILE_FILTER,
} from 'src/geojsonLayer';
import {
    type GeoLinkReplacePlugin,
    getLinkReplaceDomEventHandlers,
    getLinkReplaceEditorPlugin,
    replaceLinksPostProcessor,
} from 'src/geoLinkReplacers';
import { LayerCache } from 'src/layerCache';
import { LocationSearchDialog } from 'src/locationSearchDialog';
import { LocationSuggest } from 'src/locationSuggest';
import { MainMapView } from 'src/mainMapView';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { MapPreviewPopup } from 'src/mapPreviewPopup';
import {
    getCodeBlock,
    type MapState,
    mergeStates,
    stateFromParsedUrl,
} from 'src/mapState';
import { IconFactory } from 'src/markerIcons';
import * as menus from 'src/menus';
import {
    acquireOfflineProtocol,
    releaseOfflineProtocol,
} from 'src/offline/offlineProtocol';
import { purgeTilesBySettings } from 'src/offlineTiles.svelte';
import {
    appendPinToNote,
    buildEmbeddedListMapCodeBlock,
    computeQuickDropInsertion,
    detectGeoListRange,
    findYamlFrontmatterEndLine,
    formatCoordinatePair,
    formatDefaultPinLabel,
} from 'src/pinListUtils';
import { findOpenMapView } from 'src/pluginHelpers';
import {
    askForLocation,
    classifyAccuracy,
    cleanupRealTimeLocation,
    formatAccuracyMeters,
    isLocationPossiblyAvailable,
    startLocationAcquisition,
} from 'src/realTimeLocation';
import {
    convertLegacySettings,
    DEFAULT_SETTINGS,
    isPathExcludedByPatterns,
    type OpenBehavior,
    type PluginSettings,
} from 'src/settings';
import { makeSettingsReactive } from 'src/settingsReactive.svelte';
import { SettingsTab } from 'src/settingsTab';
import { SvelteModal } from 'src/svelte';
import { TagSuggest } from 'src/tagSuggest';
import { UrlConvertor } from 'src/urlConvertor';
import * as utils from 'src/utils';
import { disposeVectorProtocols } from 'src/vector/pmtilesSource';
import { clearRemoteStyleCache } from 'src/vector/vectorStyleBuilder';
import { disposeSharedWebGLContextPool } from 'src/vector/webglPool';
import TextBoxDialog from './components/TextBoxDialog.svelte';

/**
 * Main Obsidian `Plugin` class for Map View.
 *
 * Owns the global `LayerCache` of vault geolocations and GeoJSON/GPX/KML paths,
 * tracks live `MapContainer` instances for incremental updates and cleanup, and
 * integrates Map View into Obsidian's workspace, editor, protocol, and Bases APIs.
 */
export default class MapViewPlugin extends Plugin {
    /** Reactive global plugin settings persisted via Obsidian's plugin data store. */
    settings: PluginSettings;
    /**
     * Global repository of all geographic layers (markers and paths) known to Map View.
     * Layers are indexed by deterministic ID and originating vault file path.
     * Remains `null` until `buildInitialLayersCache` finishes.
     */
    public layerCache: LayerCache | null = null;
    private layerCacheInitStarted: boolean = false;
    /** Shared factory generating cached GPU pin sprites and UI icon previews. */
    public iconFactory: IconFactory;
    /** Compiled cache of user-configured marker/path display rules. */
    public displayRulesCache: DisplayRulesCache;
    private suggestor: LocationSuggest;
    private tagSuggestor: TagSuggest;
    private urlConvertor: UrlConvertor;
    private mapPreviewPopup: MapPreviewPopup;
    /** CodeMirror 6 `ViewPlugin` decorating inline `geo:` links in Live Preview. */
    public editorLinkReplacePlugin: ViewPlugin<GeoLinkReplacePlugin>;
    /**
     * Union of all known tags present across indexed layers, covering both
     * Obsidian vault tags and inline geolocation tags.
     */
    public allTags: Set<string>;
    private allMapContainers: MapContainer[] = [];
    private noteHeaderPinButtons = new Map<MarkdownView, HTMLElement>();
    private offlineProtocolAcquired = false;

    /**
     * Obsidian plugin initialization hook.
     *
     * Loads and migrates settings, registers views (`MainMapView`, `BasesMapView`),
     * code-block processors (`mapview`, optional `geojson`), spatial file embeds,
     * `obsidian://mapview` protocol handlers (blocking silent GPS tracking from
     * external URIs), CodeMirror extensions, commands, CLI handlers, context menus,
     * and vault/metadata listeners for incremental layer synchronization.
     *
     * @returns Promise resolving after settings load and registrations complete.
     */
    async onload() {
        await this.loadSettings();
        setDebugEnabled(Boolean(this.settings.debug));
        logInfo('plugin:onload', 'Plugin onload started', {
            version: this.manifest?.version ?? 'unknown',
            mapSources: this.settings.mapSources?.length ?? 0,
        });
        await convertLegacySettings(this.settings, this);
        acquireOfflineProtocol();
        this.offlineProtocolAcquired = true;
        logDebug('plugin:onload', 'Settings loaded and migrated', {
            mapSources: this.settings.mapSources?.length ?? 0,
            loadLayersAhead: this.settings.loadLayersAhead,
        });

        // Add a new ribbon entry to the left bar
        this.addRibbonIcon('map-pin', 'Open map view', (ev: MouseEvent) => {
            void this.openMap(
                utils.mouseEventToOpenMode(this.settings, ev, 'openMap'),
            );
        });

        this.registerView(consts.MAP_VIEW_NAME, (leaf: WorkspaceLeaf) => {
            return new MainMapView(leaf, this.settings, this);
        });

        if (typeof this.registerBasesView === 'function') {
            try {
                this.registerBasesView('map-view-plugin', {
                    name: 'Map View',
                    icon: 'map-pin',
                    factory: (controller, containerEl) =>
                        new BasesMapView(
                            controller,
                            containerEl,
                            this.settings,
                            this,
                        ),
                    options: () => BasesMapView.getViewOptions(this.settings),
                });
            } catch (err) {
                console.warn(
                    'Map View: failed to register Bases view (unsupported Obsidian version)',
                    err,
                );
            }
        }

        this.editorLinkReplacePlugin = getLinkReplaceEditorPlugin(this);
        this.registerEditorExtension([
            this.editorLinkReplacePlugin,
            getLinkReplaceDomEventHandlers(this),
        ]);

        this.displayRulesCache = new DisplayRulesCache(this.app);
        this.displayRulesCache.build(this.settings.displayRules);

        // Currently not in use; the feature is frozen until I have the time to work on its various quirks
        // this.registerView(consts.MINI_MAP_VIEW_NAME, (leaf: WorkspaceLeaf) => {
        // 	return new MiniMapView(leaf, this.settings, this);
        // });

        this.registerObsidianProtocolHandler(
            'mapview',
            async (params: ObsidianProtocolData) => {
                if (params.action === 'mapview') {
                    if (params.mvaction === 'showonmap') {
                        const location =
                            params.centerLat && params.centerLng
                                ? new GeoLatLng(
                                      parseFloat(params.centerLat),
                                      parseFloat(params.centerLng),
                                  )
                                : null;
                        const newState = {
                            mapCenter: location,
                            mapZoom: this.settings.zoomOnGoFromNote,
                        } as MapState;
                        await this.openMapWithState(
                            newState,
                            'replaceCurrent',
                            false,
                        );
                    } else if (params.mvaction === 'track') {
                        // Never silently start real-time GPS tracking from an external URI,
                        // as map tile fetches at the tracked coordinates could disclose user location.
                        await this.openMap('replaceCurrent');
                        new Notice(
                            'External link requested real-time location tracking. Click the locate button on the map to start tracking manually.',
                        );
                    } else {
                        const state = stateFromParsedUrl(params);
                        // If a saved URL is opened in another device on which there aren't the same sources, use
                        // the default source instead
                        if (
                            state.chosenMapSource >=
                            this.settings.mapSources.length
                        )
                            state.chosenMapSource =
                                DEFAULT_SETTINGS.defaultState.chosenMapSource;
                        await this.openMapWithState(
                            state,
                            'replaceCurrent',
                            false,
                        );
                    }
                }
            },
        );

        this.registerMarkdownCodeBlockProcessor(
            'mapview',
            async (
                source: string,
                el: HTMLElement,
                ctx: MarkdownPostProcessorContext,
            ) => {
                let state: MapState | null = null;
                let customViewSettings: Partial<ViewSettings> | null = null;
                try {
                    const parsed = JSON.parse(source) as {
                        customViewSettings?: Partial<ViewSettings>;
                        [key: string]: unknown;
                    };
                    const {
                        customViewSettings: parsedViewSettings,
                        ...rawStateObj
                    } = parsed;
                    customViewSettings = parsedViewSettings ?? null;
                    state = stateFromParsedUrl(rawStateObj);
                } catch (e: unknown) {
                    const message =
                        e instanceof Error
                            ? e.message
                            : typeof e === 'string'
                              ? e
                              : JSON.stringify(e);
                    logWarn(
                        'embed:mapview',
                        'Unable to parse mapview saved state',
                        e,
                    );
                    el.setText(
                        'Map View is unable to parse this saved state: ' +
                            message,
                    );
                }
                if (state) {
                    let map: EmbeddedMap | null = null;
                    try {
                        // Allow templates in the embedded query, e.g. to automatically insert the file name
                        if (typeof state.query === 'string') {
                            state.query = utils.formatEmbeddedWithTemplates(
                                state.query,
                                utils.escapeDoubleQuotes(ctx.sourcePath),
                            );
                        }
                        map = new EmbeddedMap(
                            el,
                            ctx,
                            this.app,
                            this.settings,
                            this,
                            customViewSettings,
                        );
                        const fullState = mergeStates(
                            this.settings.defaultState,
                            state,
                        );
                        await map.open(fullState);
                    } catch (err: unknown) {
                        const closedBeforeError = map?.isClosed ?? false;
                        try {
                            map?.close();
                        } catch {
                            // Ignore secondary teardown failures when rendering error fallback.
                        }
                        if (closedBeforeError) {
                            logDebug(
                                'embed:mapview',
                                'Ignored embed open error after unmount',
                                err,
                            );
                            return;
                        }
                        logError(
                            'embed:mapview',
                            'Failed to render embedded map',
                            err,
                        );
                        renderEmbeddedMapErrorBox(el, err, () => {
                            new DebugLogModal(this.app, this).open();
                        });
                    }
                }
            },
        );

        if (this.settings.handleGeoJsonCodeBlocks) {
            this.registerMarkdownCodeBlockProcessor(
                'geojson',
                async (
                    _source: string,
                    el: HTMLElement,
                    ctx: MarkdownPostProcessorContext,
                ) => {
                    let map: EmbeddedMap | null = null;
                    try {
                        const sectionInfo = ctx.getSectionInfo(el);
                        if (sectionInfo) {
                            const lineStart = sectionInfo.lineStart;
                            const query = `path:"${ctx.sourcePath}" AND lines:${lineStart}-${lineStart}`;
                            map = new EmbeddedMap(
                                el,
                                ctx,
                                this.app,
                                this.settings,
                                this,
                                // The 'Save' button is extremely unwelcome in a geojson
                                { showEmbeddedControls: false },
                            );
                            const fullState = mergeStates(
                                this.settings.defaultState,
                                { query, lock: true, autoFit: true },
                            );
                            await map.open(fullState);
                        }
                    } catch (err: unknown) {
                        const closedBeforeError = map?.isClosed ?? false;
                        try {
                            map?.close();
                        } catch {
                            // Ignore secondary teardown failures when rendering error fallback.
                        }
                        if (closedBeforeError) {
                            logDebug(
                                'embed:geojson',
                                'Ignored GeoJSON embed open error after unmount',
                                err,
                            );
                            return;
                        }
                        logError(
                            'embed:geojson',
                            'Failed to render embedded GeoJSON map',
                            err,
                        );
                        renderEmbeddedMapErrorBox(el, err, () => {
                            new DebugLogModal(this.app, this).open();
                        });
                    }
                },
            );
        }

        if (this.settings.handlePathEmbeds) {
            const embedRegistry: EmbedRegistry = this.app.embedRegistry;
            if (embedRegistry) {
                const unregistered = GEOJSON_FILE_FILTER.filter(
                    (ext) => !embedRegistry.isExtensionRegistered(ext),
                );
                if (unregistered.length > 0) {
                    embedRegistry.registerExtensions(
                        unregistered,
                        (context: EmbedContext, file: TFile, _) => {
                            const component = new EmbeddedComponent(
                                context.containerEl,
                                this,
                                this.app,
                                this.settings,
                                file,
                                '',
                            );
                            return component;
                        },
                    );
                }
            } else
                console.error(
                    'Cannot register Map View embeds: embed registry not found.',
                );
        }

        this.registerMarkdownPostProcessor(replaceLinksPostProcessor(this));

        this.suggestor = new LocationSuggest(this.app, this.settings);
        this.tagSuggestor = new TagSuggest(this.app, this);
        this.urlConvertor = new UrlConvertor(this.app, this.settings);

        this.registerEditorSuggest(this.suggestor);
        this.registerEditorSuggest(this.tagSuggestor);

        this.iconFactory = new IconFactory(activeDocument.body);

        this.mapPreviewPopup = null;

        this.allTags = new Set();

        // Register commands to the command palette
        // Command that opens the map view (same as clicking the map icon)
        this.addCommand({
            id: 'open-map-view',
            name: 'Open map',
            icon: 'map-pin',
            callback: () => {
                void this.app.workspace
                    .getLeaf()
                    .setViewState({ type: consts.MAP_VIEW_NAME });
            },
        });

        // Command that looks up the selected text to find the location
        this.addCommand({
            id: 'convert-selection-to-location',
            name: 'Convert Selection to Geolocation',
            icon: 'scan',
            editorCheckCallback: (
                checking,
                editor,
                view: MarkdownView | MarkdownFileInfo,
            ) => {
                if (checking) return editor.getSelection().length > 0;
                const file = view.file;
                if (file) void this.suggestor.selectionToLink(editor, file);
            },
        });

        // Command that adds a blank inline location at the cursor location
        this.addCommand({
            id: 'insert-geolink',
            name: 'Add inline geolocation link',
            icon: 'link-2',
            editorCallback: (editor, _view) => {
                const positionBeforeInsert = editor.getCursor();
                editor.replaceSelection('[](geo:)');
                editor.setCursor({
                    line: positionBeforeInsert.line,
                    ch: positionBeforeInsert.ch + 1,
                });
            },
        });

        // Command that opens the location search dialog and creates a new note from this location
        this.addCommand({
            id: 'new-geolocation-note',
            icon: 'edit',
            name: 'New geolocation note',
            callback: () => {
                const dialog = new LocationSearchDialog(
                    this.app,
                    this,
                    this.settings,
                    'newNote',
                    'New geolocation note',
                );
                dialog.open();
            },
        });

        // Command that opens the location search dialog and adds the location to the current note
        this.addCommand({
            id: 'add-frontmatter-geolocation',
            name: 'Add geolocation (front matter) to current note',
            icon: 'binoculars',
            editorCallback: (editor, view) => {
                const dialog = new LocationSearchDialog(
                    this.app,
                    this,
                    this.settings,
                    'addToNote',
                    'Add geolocation to note',
                    editor,
                    view.file,
                );
                dialog.open();
            },
        });

        this.addCommand({
            id: 'open-map-search',
            name: 'Search active map or open a new one',
            icon: 'map-pin',
            callback: async () => {
                let view = findOpenMapView(this.app);
                if (!view)
                    view = await this.openMap(this.settings.openMapBehavior);
                if (view) {
                    this.app.workspace.setActiveLeaf(view.leaf, {
                        focus: true,
                    });
                    view.mapContainer.openSearch();
                }
            },
        });

        this.addCommand({
            id: 'quick-map-embed',
            name: 'Add an embedded map',
            icon: 'log-in',
            editorCallback: (editor: Editor, _ctx) => {
                this.openQuickEmbed(editor);
            },
        });

        this.addCommand({
            id: 'insert-note-list-map',
            name: 'Insert interactive list map for this note',
            icon: 'map',
            editorCallback: (editor: Editor, ctx) => {
                this.insertInteractiveListMap(editor, ctx.file);
            },
        });

        this.addCommand({
            id: 'gps-quick-drop-inline',
            name: 'Drop GPS pin at cursor',
            icon: 'map-pin-plus',
            editorCallback: (editor: Editor, ctx) => {
                if (ctx.file) {
                    void this.quickDropGpsPinInEditor(editor, ctx.file);
                }
            },
        });

        this.addCommand({
            id: 'focus-note-in-map-view',
            name: 'Focus current note in map',
            icon: 'map-pinned',
            editorCallback: (
                _editor: Editor,
                ctx: MarkdownView | MarkdownFileInfo,
            ) => {
                this.focusNoteInMap(ctx.file);
            },
        });

        this.addCommand({
            id: 'gps-focus-in-map-view',
            name: 'GPS: find location and focus',
            icon: 'locate',
            callback: async () => {
                const location = await askForLocation(this.app, this.settings);
                if (location) {
                    const newState = {
                        mapCenter: location.center,
                        mapZoom: this.settings.zoomOnGoFromNote,
                    } as MapState;
                    await this.openMapWithState(newState, 'replaceCurrent');
                }
            },
        });

        this.addCommand({
            id: 'gps-follow-me-with-map-view',
            name: 'GPS: focus and follow me',
            icon: 'locate',
            callback: async () => {
                const location = await askForLocation(this.app, this.settings);
                if (location) {
                    const newState = {
                        mapCenter: location.center,
                        mapZoom: this.settings.zoomOnGoFromNote,
                        followMyLocation: true,
                    } as MapState;

                    await this.openMapWithState(newState, 'replaceCurrent');
                }
            },
        });

        this.addCommand({
            id: 'gps-copy-inline-location',
            name: 'GPS: copy inline location',
            icon: 'map-pin-check',
            callback: async () => {
                const location = await askForLocation(this.app, this.settings);
                if (location) {
                    const dialog = new SvelteModal(
                        TextBoxDialog,
                        this.app,
                        this,
                        this.settings,
                        {
                            label: 'Select a name for the new marker:',
                            existingText: '',
                            onOk: (text: string) => {
                                void navigator.clipboard.writeText(
                                    `[${text}](geo:${location.center.lat},${location.center.lng})`,
                                );
                            },
                        },
                    );
                    dialog.open();
                }
            },
        });

        this.addCommand({
            id: 'gps-new-note-here',
            name: 'GPS: new geolocation note',
            icon: 'map-pin-plus-inside',
            callback: async () => {
                const location = await askForLocation(this.app, this.settings);
                if (location) {
                    await this.newFrontMatterNote(
                        location.center,
                        null,
                        '',
                        {},
                    );
                }
            },
        });

        this.addCommand({
            id: 'gps-add-to-current-note-front-matter',
            name: 'GPS: add geolocation (front matter) to current note',
            icon: 'map-pin-plus',
            editorCallback: async (_editor: Editor, ctx) => {
                const location = await askForLocation(this.app, this.settings);

                if (location) {
                    const locationString = `"${location.center.lat},${location.center.lng}"`;
                    await utils.verifyOrAddFrontMatter(
                        this.app,
                        ctx.file,
                        this.settings.frontMatterKey,
                        locationString,
                        false,
                    );
                }
            },
        });

        this.addCommand({
            id: 'gps-add-to-current-note-inline',
            name: 'GPS: add geolocation (inline) at current position',
            icon: 'map-pin-pen',
            editorCallback: async (editor: Editor, ctx) => {
                const location = await askForLocation(this.app, this.settings);
                if (location) {
                    const dialog = new SvelteModal(
                        TextBoxDialog,
                        this.app,
                        this,
                        this.settings,
                        {
                            label: 'Select a name for the new marker:',
                            existingText: '',
                            onOk: (text: string) => {
                                void utils.insertLocationToEditor(
                                    this.app,
                                    location.center,
                                    editor,
                                    ctx.file,
                                    this.settings,
                                    null,
                                    null,
                                    text,
                                );
                            },
                        },
                    );
                    dialog.open();
                }
            },
        });

        this.addCommand({
            id: 'show-debug-logs',
            name: 'Show debug logs',
            icon: 'bug',
            callback: () => {
                new DebugLogModal(this.app, this).open();
            },
        });

        if (typeof this.registerCliHandler === 'function') {
            try {
                registerCliHandlers(this, this.app, this.settings);
            } catch (err) {
                console.warn(
                    'Map View: failed to register CLI handlers (unsupported platform)',
                    err,
                );
            }
        }

        this.addSettingTab(new SettingsTab(this.app, this));

        // Add items to the file context menu (run when the context menu is built)
        // This is the context menu in the File Explorer and clicking "More options" (three dots) from within a file.
        this.registerEvent(
            this.app.workspace.on('file-menu', (menu, file, source, leaf) =>
                this.onFileMenu(menu, file, source, leaf),
            ),
        );

        this.registerEvent(
            this.app.workspace.on('file-open', (file: TFile) => {
                if (this.settings.autoAddLocationIfEmptyProperty)
                    void this.addFrontMatterLocationIfEmpty(file);
            }),
        );

        this.registerEvent(
            this.app.workspace.on('active-leaf-change', (leaf) => {
                if (utils.lastUsedLeaves.contains(leaf)) {
                    utils.lastUsedLeaves.remove(leaf);
                }
                utils.lastUsedLeaves.unshift(leaf);
                this.syncNoteHeaderPinButtons();
            }),
        );

        this.registerEvent(
            this.app.workspace.on('layout-change', () => {
                this.syncNoteHeaderPinButtons();
            }),
        );

        this.app.workspace.onLayoutReady(() => {
            this.syncNoteHeaderPinButtons();
        });

        // Currently frozen until I have time to work on this feature's quirks
        // if (this.app.workspace.layoutReady) this.initMiniMap()
        // else this.app.workspace.onLayoutReady(() => this.initMiniMap());

        // Add items to the editor context menu (run when the context menu is built)
        // This is the context menu when right clicking within an editor view.
        this.registerEvent(
            this.app.workspace.on('editor-menu', (menu, editor, view) => {
                const file = view.file;
                if (file) this.onEditorMenu(menu, editor, view as MarkdownView);
            }),
        );

        // Watch for pasted text and add a 'locations:' front matter where applicable if the user pastes
        // an inline geolocation
        this.registerEvent(
            this.app.workspace.on(
                'editor-paste',
                (evt: ClipboardEvent, editor: Editor) => {
                    if (evt.defaultPrevented) return;
                    if (this.settings.fixFrontMatterOnPaste) {
                        const text = evt.clipboardData?.getData('text');
                        if (text) {
                            const inlineMatch = matchInlineLocation(text);
                            if (inlineMatch && inlineMatch.length > 0) {
                                const file = utils.getFile(this.app);
                                if (file) {
                                    editor.replaceSelection(text);
                                    evt.preventDefault();
                                    // The pasted text contains an inline location, so try to help the user by verifying
                                    // a frontmatter exists
                                    void utils
                                        .verifyOrAddFrontMatterForInline(
                                            this.app,
                                            editor,
                                            file,
                                            this.settings,
                                        )
                                        .then((updated) => {
                                            if (updated) {
                                                new Notice(
                                                    "The note's front matter was updated to denote locations are present",
                                                );
                                            }
                                        });
                                }
                            }
                        }
                    }
                },
            ),
        );

        if (this.settings.loadLayersAhead)
            this.app.workspace.onLayoutReady(() => {
                void this.buildInitialLayersCache();
                // Register the 'create' event only on layout ready, since we don't want it fired on the initial vault scan
                this.registerEvent(
                    this.app.vault.on('create', (file) => {
                        void this.updateMarkersWithRelationToFile(
                            null,
                            file,
                            false,
                        );
                    }),
                );
            });
        this.registerEvent(
            this.app.vault.on('delete', (file) => {
                void this.updateMarkersWithRelationToFile(
                    file.path,
                    null,
                    true,
                );
            }),
        );
        this.registerEvent(
            this.app.metadataCache.on('changed', (file) => {
                void this.updateMarkersWithRelationToFile(
                    file.path,
                    file,
                    false,
                );
                if (this.settings.autoAddLocationIfEmptyProperty) {
                    // Monitor changes to the active file from the metadata perspective. If a location property was added to it,
                    // we may want to add a geolocation there
                    const activeView =
                        this.app.workspace.getActiveViewOfType(MarkdownView);
                    if (activeView && activeView.file === file) {
                        void this.addFrontMatterLocationIfEmpty(file);
                    }
                }
            }),
        );
        this.registerEvent(
            this.app.vault.on('rename', (file, oldPath) => {
                void this.renameFile(oldPath, file);
            }),
        );
        this.registerEvent(
            // This event handler is meant only for files that are not notes, but we still care about their 'modify' events.
            // For notes we use the metadataCache.on('changed') above.
            // However the above does not work on stand-alone files that Map View reads, e.g. geojson, gpx etc.
            this.app.vault.on('modify', (file: TAbstractFile) => {
                if (file instanceof TFile) {
                    if (file.extension === 'md') return;
                    if (GEOJSON_FILE_FILTER.includes(file.extension))
                        void this.updateMarkersWithRelationToFile(
                            file.path,
                            file,
                            false,
                        );
                }
            }),
        );

        void purgeTilesBySettings(this.settings);
        logInfo('plugin:onload', 'Plugin onload complete', {
            mapSources: this.settings.mapSources?.length ?? 0,
        });
    }

    /**
     * Finds the first currently open `MainMapView` workspace leaf, if any.
     *
     * @returns The first matching `WorkspaceLeaf`, or `null` if no main Map View is open.
     */
    public findOpenMainView(): WorkspaceLeaf {
        const maps = this.app.workspace.getLeavesOfType(consts.MAP_VIEW_NAME);
        if (maps && maps.length > 0) return maps[0];
        else return null;
    }

    /**
     * Registers a `MapContainer` so vault/metadata changes can incrementally
     * synchronize its layers and `onunload` can cleanly tear it down.
     *
     * @param mapContainer Newly constructed `MapContainer` instance to track.
     */
    public registerMapContainer(mapContainer: MapContainer) {
        this.allMapContainers.push(mapContainer);
    }

    /**
     * Returns the count of currently tracked `MapContainer` instances for diagnostics.
     *
     * @returns Number of tracked `MapContainer` instances.
     */
    public getActiveMapContainerCount(): number {
        return this.allMapContainers.length;
    }

    /**
     * Opens or focuses a `MainMapView` according to `openBehavior`, optionally
     * applying a specific `MapState`.
     *
     * When reusing an existing Map View leaf and `state` is omitted, preserves
     * the user's current map viewport rather than resetting to `defaultState`.
     *
     * @param openBehavior Leaf-selection strategy (`replaceCurrent`, `dedicatedPane`, `dedicatedTab`, `alwaysNewPane`, `alwaysNewTab`).
     * @param state Optional target `MapState` to apply once the leaf is active.
     * @returns Promise resolving to the opened `MainMapView`, or `null` if the leaf view is not a `MainMapView`.
     * @throws When `openBehavior` is `'lastUsed'` (unsupported for opening a map leaf).
     */
    public async openMap(
        openBehavior: OpenBehavior,
        state?: MapState,
    ): Promise<MainMapView> {
        // Find the best candidate for a leaf to open the map view on according to the required
        // behavior.
        let chosenLeaf: WorkspaceLeaf = null;
        // Prepare a few options for a candidate leaf
        const openMapView = this.findOpenMainView();
        const existingLeafToReplace = this.app.workspace.getLeaf(false);
        const emptyLeaf = this.app.workspace.getLeavesOfType('empty');
        let createPane = false;
        let createTab = false;
        switch (openBehavior) {
            case 'replaceCurrent':
                chosenLeaf = existingLeafToReplace;
                if (!chosenLeaf && emptyLeaf) chosenLeaf = emptyLeaf[0];
                break;
            case 'dedicatedPane':
                chosenLeaf = openMapView;
                if (!chosenLeaf) createPane = true;
                break;
            case 'dedicatedTab':
                chosenLeaf = openMapView;
                if (!chosenLeaf) createTab = true;
                break;
            case 'alwaysNewPane':
                createPane = true;
                break;
            case 'alwaysNewTab':
                createTab = true;
                break;
            case 'lastUsed':
                throw Error('This option is not supported here');
        }
        if (createTab) chosenLeaf = this.app.workspace.getLeaf('tab');
        if (createPane)
            chosenLeaf = this.app.workspace.getLeaf(
                'split',
                this.settings.newPaneSplitDirection,
            );
        if (!chosenLeaf) {
            chosenLeaf = this.app.workspace.getLeaf(true);
        }
        this.app.workspace.setActiveLeaf(chosenLeaf);
        // The chosen leaf may or may not already be a Map View leaf.
        // If it's a Map View leaf, and we were not asked to set a specific state, we don't change anything,
        // because the user won't appreciate the state reset.
        // If it's not a Map View leaf, or if we were asked to use a specific state, we set it.
        if (state || chosenLeaf.getViewState()?.type !== consts.MAP_VIEW_NAME)
            await chosenLeaf.setViewState({
                type: consts.MAP_VIEW_NAME,
                state: state ?? this.settings.defaultState,
            });
        if (chosenLeaf.view instanceof MainMapView) return chosenLeaf.view;
        return null;
    }

    /**
     * Opens a Map View filtered to all markers belonging to `file` and auto-fits
     * the viewport to those markers.
     *
     * @param file Vault note to focus on the map.
     */
    public focusNoteInMap(file: TFile) {
        void this.openMapWithState(
            {
                query: utils.replaceFollowActiveNoteQuery(file, this.settings),
            } as MapState,
            this.settings.openMapBehavior,
            true,
        );
    }

    /**
     * Opens a `MainMapView` with `state`, optionally auto-fitting all matched
     * markers and highlighting a specific marker by file/line or marker ID.
     *
     * @param state Target `MapState` to apply to the opened view.
     * @param openBehavior Leaf-selection strategy for opening the map.
     * @param forceAutoFit When `true`, forces `autoFitMapToMarkers()` even if `state.autoFit` is falsy.
     * @param highlightFile Optional file whose marker (at `highlightFileLine`) should be highlighted.
     * @param highlightFileLine Optional zero-based line number within `highlightFile` for inline markers.
     * @param highlightMarkerId Optional marker ID to highlight when `highlightFile` is not supplied.
     * @returns Promise resolving once the view is opened, fitted, and highlighted.
     */
    public async openMapWithState(
        state: MapState,
        openBehavior: OpenBehavior,
        forceAutoFit?: boolean,
        highlightFile: TAbstractFile = null,
        highlightFileLine: number = null,
        highlightMarkerId: string = null,
    ) {
        const mapView = await this.openMap(openBehavior, state);
        if (mapView?.mapContainer) {
            const map = mapView.mapContainer;
            if (forceAutoFit || state.autoFit) await map.autoFitMapToMarkers();
            if (highlightFile) {
                const markerToHighlight = map.findMarkerByFileLine(
                    highlightFile,
                    highlightFileLine,
                );
                map.setHighlight(markerToHighlight);
            } else if (highlightMarkerId) {
                const markerToHighlight = map.findMarkerById(highlightMarkerId);
                map.setHighlight(markerToHighlight);
            }
        }
    }

    /**
     * Opens a Map View centered on `location` with an empty query so the target
     * location is guaranteed not to be filtered out.
     *
     * @param location Target geographic coordinates to center on.
     * @param openBehavior Leaf-selection strategy for opening the map.
     * @param file Optional file owning the marker to highlight.
     * @param fileLine Optional zero-based line number of an inline marker within `file`.
     * @param keepZoom When `true`, preserves the existing map zoom instead of applying `zoomOnGoFromNote`.
     * @param markerIdToHighlight Optional marker ID to highlight when `file` is omitted.
     * @returns Promise resolving once the map has opened and highlighted the target.
     */
    async openMapWithLocation(
        location: GeoLatLng | LatLngLike,
        openBehavior: OpenBehavior,
        file: TAbstractFile | null = null,
        fileLine: number = null,
        keepZoom: boolean = false,
        markerIdToHighlight: string = null,
    ) {
        const targetLocation =
            location instanceof GeoLatLng ? location : GeoLatLng.from(location);
        let newState = {
            mapCenter: targetLocation,
            query: '',
        } as MapState;
        if (!keepZoom)
            newState = mergeStates(newState, {
                mapZoom: this.settings.zoomOnGoFromNote,
            });
        await this.openMapWithState(
            newState,
            openBehavior,
            false,
            file,
            fileLine,
            markerIdToHighlight,
        );
    }

    /**
     * Extracts and validates the geolocation (and display name) found on a given
     * editor line, optionally falling back to the note's frontmatter location
     * when the line contains `'location'`.
     *
     * @param editor Active Obsidian `Editor` instance.
     * @param lineNumber Zero-based line number to inspect.
     * @param view Owning Obsidian `FileView` providing `view.file`.
     * @param alsoFrontMatter When `true`, falls back to frontmatter coordinates on a `location` line.
     * @returns Tuple `[GeoLatLng, name]` if a valid location is found, or `null` otherwise.
     * @throws If `verifyLocation` rejects out-of-range coordinates.
     */
    private getLocationOnEditorLine(
        editor: Editor,
        lineNumber: number,
        view: FileView,
        alsoFrontMatter: boolean,
    ): [GeoLatLng, string] {
        const line = editor.getLine(lineNumber);
        const match = matchInlineLocation(line)[0];
        let selectedLocation: GeoLatLng | null = null;
        let name: string | null = null;
        if (match) {
            selectedLocation = new GeoLatLng(
                parseFloat(match.groups.lat),
                parseFloat(match.groups.lng),
            );
            name = match.groups.name;
        } else if (alsoFrontMatter) {
            const fmLocation = getFrontMatterLocation(
                view.file,
                this.app,
                this.settings,
            );
            if (line.indexOf('location') > -1 && fmLocation) {
                selectedLocation = fmLocation;
                name = view.file.name;
            }
        }
        if (selectedLocation) {
            verifyLocation(selectedLocation);
            return [selectedLocation, name];
        }
        return null;
    }

    /**
     * Handles clicks/taps on decorated inline `geo:` links by opening Map View
     * at `(lat, lng)`, highlighting `markerId`, and dismissing any active preview.
     *
     * Skips `stopImmediatePropagation()` on iOS to work around touch-handling quirks.
     *
     * @param event Triggering mouse or touch event.
     * @param _documentLocation Character offset in the document (unused).
     * @param markerId Optional marker ID to highlight once opened.
     * @param lat Latitude string parsed via `parseFloat`.
     * @param lng Longitude string parsed via `parseFloat`.
     */
    public openGeoLink(
        event: MouseEvent | TouchEvent,
        _documentLocation: number | null,
        markerId: string | null,
        lat: string,
        lng: string,
    ) {
        const parsedLat = parseFloat(lat);
        const parsedLng = parseFloat(lng);
        if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return;
        event.preventDefault();
        // Special iOS behavior (https://github.com/esm7/obsidian-map-view/issues/301)
        if (!Platform.isIosApp) event.stopImmediatePropagation();
        const location = new GeoLatLng(parsedLat, parsedLng);
        const openMode =
            'button' in event
                ? utils.mouseEventToOpenMode(this.settings, event, 'openMap')
                : this.settings.openMapBehavior;
        void this.openMapWithLocation(
            location,
            openMode,
            null,
            null,
            false,
            markerId,
        );
        this.closeGeoLinkPreview();
    }

    /**
     * Displays a Map View context menu ("Show on map", "Open with...") when
     * right-clicking a decorated `geo:` link on non-iOS platforms.
     *
     * @param event Triggering contextmenu mouse event.
     * @param _documentLocation Character offset in the document (unused).
     * @param markerId Optional marker ID to highlight if "Show on map" is chosen.
     * @param lat Latitude string parsed via `parseFloat`.
     * @param lng Longitude string parsed via `parseFloat`.
     * @param name Display label passed to external "Open with" URL templates.
     * @returns `true` if the custom menu was opened and the event consumed; `false` otherwise.
     */
    public openGeoLinkContextMenu(
        event: MouseEvent,
        _documentLocation: number | null,
        markerId: string | null,
        lat: string,
        lng: string,
        name: string,
    ): boolean {
        // Special iOS behavior (https://github.com/esm7/obsidian-map-view/issues/301)
        if (!this.settings.handleGeolinkContextMenu || Platform.isIosApp)
            return false;
        const parsedLat = parseFloat(lat);
        const parsedLng = parseFloat(lng);
        if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng))
            return false;
        event.preventDefault();
        event.stopImmediatePropagation();
        const location = new GeoLatLng(parsedLat, parsedLng);
        this.closeGeoLinkPreview();
        const menu = new Menu();
        menus.addShowOnMap(
            menu,
            location,
            null,
            null,
            this,
            this.settings,
            markerId,
        );
        menus.addOpenWith(menu, location, name, this.settings);
        menu.showAtPosition(event);
        return true;
    }

    /**
     * Suppresses default Obsidian link-handling on `pointerup` for decorated
     * `geo:` links on non-iOS platforms so click handling stays in Map View.
     *
     * @param event Pointer-up event on a `geo:` link element.
     * @returns `true` if the event was intercepted (non-iOS); `false` on iOS.
     */
    public handleGeoLinkPointerUp(event: PointerEvent): boolean {
        // Special iOS behavior (https://github.com/esm7/obsidian-map-view/issues/301)
        if (!Platform.isIosApp) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return true;
        }
        return false;
    }

    /**
     * Closes any active hover preview on `pointerdown` and suppresses default
     * pointer handling on non-iOS platforms.
     *
     * @param event Pointer-down event on a `geo:` link element.
     * @returns `true` if the event was intercepted (non-iOS); `false` on iOS.
     */
    public handleGeoLinkPointerDown(event: PointerEvent): boolean {
        // Special iOS behavior (https://github.com/esm7/obsidian-map-view/issues/301)
        this.closeGeoLinkPreview();
        if (!Platform.isIosApp) {
            event.preventDefault();
            event.stopImmediatePropagation();
            return true;
        }
        return false;
    }

    /**
     * Handles `touchstart` on `geo:` links specifically on iOS, where standard
     * pointer/click interception is bypassed by CodeMirror/WebKit.
     *
     * @param event Touch-start event on a `geo:` link element.
     * @param documentLocation Optional character offset in the document.
     * @param markerId Optional marker ID to highlight.
     * @param lat Latitude string.
     * @param lng Longitude string.
     * @returns `true` on iOS after launching `openGeoLink`; `false` on other platforms.
     */
    public handleGeoLinkTouchStart(
        event: TouchEvent,
        documentLocation: number | null,
        markerId: string | null,
        lat: string,
        lng: string,
    ): boolean {
        // Special iOS behavior (https://github.com/esm7/obsidian-map-view/issues/301)
        // Unfortunately this means that a single tap launches the link in iOS, even if the user intended to drag.
        if (Platform.isIosApp) {
            this.openGeoLink(event, documentLocation, markerId, lat, lng);
            return true;
        }
        return false;
    }

    /**
     * Opens a fresh `MapPreviewPopup` anchored to the hovered `geo:` link when
     * `settings.showGeolinkPreview` is enabled, replacing any previously open preview.
     *
     * @param event Hover mouse event providing the anchor `targetNode`.
     * @param documentLocation Optional character offset in the document.
     * @param markerId Optional marker ID to highlight in the preview map.
     * @param lat Latitude string parsed via `parseFloat`.
     * @param lng Longitude string parsed via `parseFloat`.
     */
    public openGeoLinkPreview(
        event: MouseEvent,
        documentLocation: number | null,
        markerId: string | null,
        lat: string,
        lng: string,
    ) {
        if (!this.settings.showGeolinkPreview) return;
        const parsedLat = parseFloat(lat);
        const parsedLng = parseFloat(lng);
        if (!Number.isFinite(parsedLat) || !Number.isFinite(parsedLng)) return;
        if (this.mapPreviewPopup) {
            this.mapPreviewPopup.close(null);
            this.mapPreviewPopup = null;
        }
        // See the class comment in MapPreviewPopup.
        // This is inefficient: the map is loaded every time a user hovers a link, which can be time-consuming
        // for huge vaults.
        this.mapPreviewPopup = new MapPreviewPopup(
            this.settings,
            this,
            this.app,
        );
        void this.mapPreviewPopup.open(
            event as PointerEvent,
            documentLocation,
            markerId,
            lat,
            lng,
        );
    }

    /**
     * Dismisses and clears the currently active `MapPreviewPopup`, if any.
     */
    public closeGeoLinkPreview() {
        this.mapPreviewPopup?.close(null);
        this.mapPreviewPopup = null;
    }

    /**
     * Obsidian plugin teardown hook. Removes injected note-header buttons, closes
     * hover previews and all tracked `MapContainer` instances, disposes the shared
     * WebGL context pool, releases the `mv-offline://` and vector protocols, stops
     * global real-time GPS watchers, and unregisters spatial file embed extensions.
     */
    onunload() {
        this.removeAllNoteHeaderPinButtons();
        this.closeGeoLinkPreview();
        for (const container of [...this.allMapContainers]) {
            container.onClose();
        }
        this.allMapContainers = [];
        disposeSharedWebGLContextPool();
        clearRemoteStyleCache();
        if (this.offlineProtocolAcquired) {
            this.offlineProtocolAcquired = false;
            releaseOfflineProtocol();
        }
        void disposeVectorProtocols();
        cleanupRealTimeLocation();
        disposeDebugLogs(true);
        if (this.settings?.handlePathEmbeds) {
            const embedRegistry: EmbedRegistry = this.app.embedRegistry;
            if (embedRegistry) {
                embedRegistry.unregisterExtensions(GEOJSON_FILE_FILTER);
            }
        }
    }

    /**
     * Loads persisted plugin settings merged onto a deep clone of
     * `DEFAULT_SETTINGS` and wraps them in a reactive Svelte store proxy.
     *
     * @returns Promise resolving once settings are loaded and reactive.
     */
    async loadSettings() {
        const clonedDefaults = utils.safeDeepClone(DEFAULT_SETTINGS);
        const savedData =
            (await this.loadData()) as Partial<PluginSettings> | null;
        this.settings = Object.assign({}, clonedDefaults, savedData ?? {});
        const mergedDefaultState = Object.assign(
            {},
            clonedDefaults.defaultState,
            savedData?.defaultState ?? {},
        );
        const rawCenter = mergedDefaultState.mapCenter as
            | { lat?: unknown; lng?: unknown }
            | null
            | undefined;
        if (
            rawCenter &&
            typeof rawCenter.lat === 'number' &&
            Number.isFinite(rawCenter.lat) &&
            typeof rawCenter.lng === 'number' &&
            Number.isFinite(rawCenter.lng)
        ) {
            mergedDefaultState.mapCenter = new GeoLatLng(
                rawCenter.lat,
                rawCenter.lng,
            );
        } else {
            mergedDefaultState.mapCenter = new GeoLatLng(
                DEFAULT_SETTINGS.defaultState.mapCenter.lat,
                DEFAULT_SETTINGS.defaultState.mapCenter.lng,
            );
        }
        this.settings.defaultState = mergedDefaultState;
        if (Array.isArray(savedData?.excludedGeoJsonPaths)) {
            this.settings.excludedGeoJsonPaths =
                savedData.excludedGeoJsonPaths.filter(
                    (entry): entry is string => typeof entry === 'string',
                );
        } else {
            this.settings.excludedGeoJsonPaths = [
                ...DEFAULT_SETTINGS.excludedGeoJsonPaths,
            ];
        }
        this.settings = makeSettingsReactive(this.settings);
    }

    /**
     * Persists the current plugin settings object to Obsidian's plugin data store.
     *
     * @returns Promise resolving once data has been written.
     */
    async saveSettings() {
        await this.saveData(this.settings);
    }

    /**
     * Opens a `MiniMapView` in the right sidebar if one is not already present.
     * Currently unused while the mini-map feature is frozen.
     */
    initMiniMap() {
        if (
            this.app.workspace.getLeavesOfType(consts.MINI_MAP_VIEW_NAME).length
        )
            return;
        void this.app.workspace
            .getRightLeaf(false)
            .setViewState({ type: consts.MINI_MAP_VIEW_NAME });
    }

    /**
     * Populates Obsidian's file context menu (File Explorer and note header
     * "More options" menu) with Map View actions for frontmatter geolocations,
     * note focusing, and import. On mobile, also delegates to `onEditorMenu`
     * since mobile lacks a separate editor context menu.
     *
     * @param menu Obsidian `Menu` to populate.
     * @param file Target vault file or folder.
     * @param _source Context menu invocation source string (unused).
     * @param leaf Optional workspace leaf associated with the menu.
     */
    onFileMenu(
        menu: Menu,
        file: TAbstractFile,
        _source: string,
        leaf?: WorkspaceLeaf,
    ) {
        const editor =
            leaf && leaf.view instanceof MarkdownView ? leaf.view.editor : null;
        if (file instanceof TFile) {
            const location = getFrontMatterLocation(
                file,
                this.app,
                this.settings,
            );
            if (location) {
                // If there is a geolocation in the front matter of the file
                // Add an option to open it in the map
                menus.addShowOnMap(
                    menu,
                    location,
                    file,
                    null,
                    this,
                    this.settings,
                );
                // Add an option to open it in the default app
                menus.addOpenWith(menu, location, file.name, this.settings);
            } else {
                if (editor) {
                    // If there is no valid geolocation in the front matter, add a menu item to populate it.
                    menus.addGeolocationToNote(
                        menu,
                        this.app,
                        this,
                        editor,
                        file,
                        this.settings,
                    );
                }
            }
            if (utils.isMobile(this.app)) {
                // On mobile there's no editor context menu, so add it here instead
                this.onEditorMenu(menu, editor, leaf.view as MarkdownView);
            }
            menus.addFocusNoteInMapView(menu, file, this.settings, this);
            menus.addImport(menu, editor, file, this.app, this, this.settings);
        }
    }

    /**
     * Populates the Markdown editor right-click menu with contextual Map View
     * items: focus multi-line selections, show/open current line's location,
     * insert an interactive list map above a detected geo-list, drop a GPS pin,
     * convert pasted URLs, and embed a map.
     *
     * @param menu Obsidian `Menu` to populate.
     * @param editor Active Obsidian `Editor`.
     * @param view Hosting `MarkdownView`.
     */
    onEditorMenu(menu: Menu, editor: Editor, view: MarkdownView) {
        if (!editor) return;
        if (view instanceof FileView) {
            let multiLineMode = false;
            const [fromLine, toLine, geolocations] =
                this.geolocationsWithinSelection(editor, view);
            if (geolocations.length > 0) {
                multiLineMode = true;
                menus.addFocusLinesInMapView(
                    menu,
                    view.file,
                    fromLine,
                    toLine,
                    geolocations.length,
                    this,
                    this.settings,
                );
            }
            if (!multiLineMode) {
                const editorLine = editor.getCursor().line;
                const [location, name] =
                    this.getLocationOnEditorLine(
                        editor,
                        editorLine,
                        view,
                        true,
                    ) ?? [];
                if (location) {
                    const editorLine = editor.getCursor().line;
                    menus.addShowOnMap(
                        menu,
                        location,
                        view.file,
                        editorLine,
                        this,
                        this.settings,
                    );
                    menus.addOpenWith(menu, location, name, this.settings);
                }
            }
            const lines = editor.getValue().split('\n');
            const selectionRange = editor.somethingSelected()
                ? {
                      fromLine: editor.getCursor('from').line,
                      toLine: editor.getCursor('to').line,
                  }
                : undefined;
            const detectedList = detectGeoListRange(
                lines,
                editor.getCursor().line,
                selectionRange,
            );
            if (detectedList) {
                menu.addItem((item) => {
                    item.setTitle(
                        `View list on interactive map (${detectedList.pinCount} ${detectedList.pinCount === 1 ? 'pin' : 'pins'})`,
                    );
                    item.setIcon('map');
                    item.setSection('mapview');
                    item.onClick(() => {
                        this.insertInteractiveListMap(editor, view.file);
                    });
                });
            }
            if (this.settings.supportRealTimeGeolocation && view.file) {
                menu.addItem((item) => {
                    item.setTitle('Drop GPS pin here');
                    item.setIcon('map-pin-plus');
                    item.setSection('mapview');
                    item.onClick(() => {
                        void this.quickDropGpsPinInEditor(editor, view.file);
                    });
                });
            }
            menus.addUrlConversionItems(
                this.app,
                menu,
                editor,
                view.file,
                this.suggestor,
                this.urlConvertor,
                this.settings,
            );
            menus.addEmbed(menu, this, editor);
        }
    }

    /**
     * Collects all inline geolocations within the first multi-line selection of `editor`.
     *
     * @param editor Active Obsidian `Editor`.
     * @param view Hosting `MarkdownView`.
     * @returns Tuple `[fromLine, toLine, geolocations]`, or `[null, null, []]` if the selection does not span multiple lines.
     */
    geolocationsWithinSelection(
        editor: Editor,
        view: MarkdownView,
    ): [number, number, GeoLatLng[]] {
        const editorSelections = editor.listSelections();
        if (editorSelections && editorSelections.length > 0) {
            const anchorLine = editorSelections[0].anchor.line;
            const headLine = editorSelections[0].head.line;
            if (anchorLine != headLine) {
                const fromLine = Math.min(anchorLine, headLine);
                const toLine = Math.max(anchorLine, headLine);
                const geolocations: GeoLatLng[] = [];
                for (let line = fromLine; line <= toLine; line++) {
                    const [geolocationOnLine, _] =
                        this.getLocationOnEditorLine(
                            editor,
                            line,
                            view,
                            false,
                        ) ?? [];
                    if (geolocationOnLine) geolocations.push(geolocationOnLine);
                }
                return [fromLine, toLine, geolocations];
            }
        }
        return [null, null, []];
    }

    /**
     * Opens a `LocationSearchDialog` and inserts a fenced `mapview` code block
     * centered on the selected result (clamped to at least `MIN_QUICK_EMBED_ZOOM`)
     * at the current cursor position.
     *
     * @param editor Target Obsidian `Editor` where the code block will be inserted.
     */
    openQuickEmbed(editor: Editor) {
        const searchDialog = new LocationSearchDialog(
            this.app,
            this,
            this.settings,
            'custom',
            'Quick Map Embed',
            editor,
        );
        searchDialog.customOnSelect = (selection, _evt) => {
            const state = mergeStates(this.settings.defaultState, {
                mapCenter: selection.location,
            });
            if (state.mapZoom < consts.MIN_QUICK_EMBED_ZOOM)
                state.mapZoom = consts.MIN_QUICK_EMBED_ZOOM;
            const codeBlock = getCodeBlock(state);
            const cursor = editor.getCursor();
            editor.transaction({
                changes: [{ from: cursor, text: codeBlock }],
            });
            editor.setCursor({
                line: cursor.line + codeBlock.split('\n').length,
                ch: 0,
            });
        };
        searchDialog.setPlaceholder(
            'Quick map embed: search for an address, landmark or business name to center the map on.',
        );
        searchDialog.open();
    }

    /**
     * Synchronizes the "Drop GPS pin in note" header action button across all
     * open `MarkdownView` leaves, removing stale buttons from closed views or
     * removing all buttons when geolocation/header-button settings are disabled.
     */
    public syncNoteHeaderPinButtons() {
        if (
            !this.settings.supportRealTimeGeolocation ||
            this.settings.showNotePinDropButton === false
        ) {
            this.removeAllNoteHeaderPinButtons();
            return;
        }
        const activeViews = new Set<MarkdownView>();
        for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
            if (leaf.view instanceof MarkdownView) {
                const mdView = leaf.view;
                activeViews.add(mdView);
                const existing = this.noteHeaderPinButtons.get(mdView);
                if (!existing?.isConnected) {
                    existing?.remove();
                    const btn = mdView.addAction(
                        'map-pin-plus',
                        'Drop GPS pin in note',
                        () => {
                            void this.quickDropGpsPinInView(mdView);
                        },
                    );
                    this.noteHeaderPinButtons.set(mdView, btn);
                }
            }
        }
        for (const [view, btn] of [...this.noteHeaderPinButtons.entries()]) {
            if (!activeViews.has(view)) {
                btn.remove();
                this.noteHeaderPinButtons.delete(view);
            }
        }
    }

    /**
     * Removes every injected note-header GPS pin button from the DOM and clears tracking state.
     */
    private removeAllNoteHeaderPinButtons() {
        for (const btn of this.noteHeaderPinButtons.values()) {
            btn.remove();
        }
        this.noteHeaderPinButtons.clear();
    }

    /**
     * Inserts an interactive `listMode` embedded `mapview` code block into `editor`.
     *
     * When a geolocation list is detected near the cursor/selection, places the
     * block immediately above that list (scoped to its heading if present) while
     * preserving YAML frontmatter boundaries; otherwise inserts at a safe cursor
     * line after frontmatter and ensures inline-location frontmatter exists.
     *
     * @param editor Active Obsidian `Editor`.
     * @param file Backing `TFile` (used to verify/add inline-location frontmatter), or `null`.
     */
    public insertInteractiveListMap(editor: Editor, file: TFile | null) {
        const lines = editor.getValue().split('\n');
        const selectionRange = editor.somethingSelected()
            ? {
                  fromLine: editor.getCursor('from').line,
                  toLine: editor.getCursor('to').line,
              }
            : undefined;
        const detected = detectGeoListRange(
            lines,
            editor.getCursor().line,
            selectionRange,
        );
        const codeBlock = buildEmbeddedListMapCodeBlock({
            heading: detected?.heading ?? null,
            connectOrder: true,
            embeddedHeight: this.settings.defaultState.embeddedHeight || 320,
        });

        const bodyStartLine = findYamlFrontmatterEndLine(lines);
        if (detected) {
            // Insert right above the detected list while keeping the Markdown list intact
            const insertLine = Math.max(bodyStartLine, detected.startLine);
            const prefix =
                insertLine > 0 && lines[insertLine - 1].trim().length > 0
                    ? '\n'
                    : '';
            const textToInsert = `${prefix}${codeBlock}\n\n`;
            editor.replaceRange(textToInsert, { line: insertLine, ch: 0 });
            new Notice(
                `Inserted interactive map above ${detected.pinCount} ${detected.pinCount === 1 ? 'pin' : 'pins'}.`,
            );
        } else if (bodyStartLine >= lines.length && bodyStartLine > 0) {
            // Frontmatter closes on the last line with no trailing newline — append cleanly AFTER `---`
            const lastIdx = lines.length - 1;
            const insertPos = { line: lastIdx, ch: lines[lastIdx].length };
            const textToInsert = `\n\n${codeBlock}\n`;
            editor.replaceRange(textToInsert, insertPos);
            editor.setCursor({
                line: lastIdx + textToInsert.split('\n').length - 1,
                ch: 0,
            });
            new Notice('Inserted interactive list map for this note.');
        } else {
            const rawCursor = editor.getCursor();
            const safeLine = Math.max(bodyStartLine, rawCursor.line);
            const insertPos =
                safeLine > rawCursor.line
                    ? { line: safeLine, ch: 0 }
                    : rawCursor;
            const currentLine = editor.getLine(insertPos.line) ?? '';
            const prefix =
                insertPos.ch > 0 && currentLine.trim().length > 0 ? '\n\n' : '';
            const suffix =
                insertPos.ch === 0 && currentLine.trim().length > 0
                    ? '\n\n'
                    : '\n';
            const textToInsert = `${prefix}${codeBlock}${suffix}`;
            editor.replaceRange(textToInsert, insertPos);
            editor.setCursor({
                line: insertPos.line + textToInsert.split('\n').length - 1,
                ch: 0,
            });
            new Notice('Inserted interactive list map for this note.');
        }

        if (file) {
            void utils.verifyOrAddFrontMatterForInline(
                this.app,
                editor,
                file,
                this.settings,
            );
        }
    }

    /**
     * Drops a GPS pin into `view`: delegates to `quickDropGpsPinInEditor` in
     * source/Live Preview mode, or acquires a fix and appends the pin directly
     * to the file in Reading mode.
     *
     * @param view Active `MarkdownView` receiving the GPS pin.
     * @returns Promise resolving once the pin drop finishes or fails gracefully.
     */
    public async quickDropGpsPinInView(view: MarkdownView) {
        const targetFile = view.file;
        if (!targetFile) return;
        if (view.getMode() === 'source' && view.editor) {
            await this.quickDropGpsPinInEditor(view.editor, targetFile);
            return;
        }
        // Reading mode: acquire location and append cleanly to the originating note
        const loc = await askForLocation(this.app, this.settings, {
            showNotices: true,
        });
        if (!loc) return;
        const label = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            this.countInlinePinsInFile(targetFile),
        );
        try {
            await appendPinToNote(
                this.app,
                targetFile,
                this.settings,
                {
                    lat: loc.center.lat,
                    lng: loc.center.lng,
                    label,
                },
                { asBullet: this.settings.quickPinAsBullet ?? true },
            );
            new Notice(`Pin dropped (${formatAccuracyMeters(loc.accuracy)})`);
        } catch (err: unknown) {
            console.error('Map View reading-mode GPS pin drop failed:', err);
            new Notice('Map View could not save the GPS pin to this note.');
        }
    }

    /**
     * Counts cached `FileMarker` layers currently indexed for `file` to derive
     * sequential default pin labels.
     *
     * @param file Vault note to inspect.
     * @returns Number of cached `FileMarker` layers belonging to `file`.
     */
    private countInlinePinsInFile(file: TFile): number {
        let count = 0;
        if (this.layerCache) {
            for (const layer of this.layerCache.layers) {
                if (
                    layer instanceof FileMarker &&
                    layer.file?.path === file.path
                ) {
                    count++;
                }
            }
        }
        return count;
    }

    /**
     * Locates a currently open `Editor` for `file` (preferring `preferredEditor`
     * if still mounted on the same file) so progressive GPS updates write through
     * the live editor buffer instead of conflicting with disk writes.
     *
     * @param file Target vault file.
     * @param preferredEditor Optional originally active editor instance to prefer.
     * @returns Matching live `Editor`, or `null` if the file is no longer open in any Markdown leaf.
     */
    private findOpenEditorForFile(
        file: TFile,
        preferredEditor?: Editor,
    ): Editor | null {
        const leaves = this.app.workspace.getLeavesOfType('markdown');
        if (preferredEditor) {
            for (const leaf of leaves) {
                if (
                    leaf.view instanceof MarkdownView &&
                    leaf.view.file?.path === file.path &&
                    leaf.view.editor === preferredEditor
                ) {
                    return preferredEditor;
                }
            }
        }
        for (const leaf of leaves) {
            if (
                leaf.view instanceof MarkdownView &&
                leaf.view.file?.path === file.path &&
                leaf.view.editor
            ) {
                return leaf.view.editor;
            }
        }
        return null;
    }

    /**
     * Searches outward from `hintLine` for the nearest occurrence of `needle`,
     * enabling resilient in-place replacement even if the user inserts or deletes
     * lines while a GPS fix is converging.
     *
     * @param lines Document lines to search.
     * @param hintLine Last known zero-based line index of the token.
     * @param needle Exact substring to locate.
     * @returns Match coordinates `{ lineIndex, chStart, chEnd }`, or `null` if not found.
     */
    private findSubstringNearLine(
        lines: string[],
        hintLine: number,
        needle: string,
    ): { lineIndex: number; chStart: number; chEnd: number } | null {
        const clamped = Math.max(0, Math.min(lines.length - 1, hintLine));
        const directIdx = lines[clamped]?.indexOf(needle) ?? -1;
        if (directIdx >= 0) {
            return {
                lineIndex: clamped,
                chStart: directIdx,
                chEnd: directIdx + needle.length,
            };
        }
        for (let offset = 1; offset < lines.length; offset++) {
            for (const idx of [clamped - offset, clamped + offset]) {
                if (idx < 0 || idx >= lines.length) continue;
                const found = lines[idx].indexOf(needle);
                if (found >= 0) {
                    return {
                        lineIndex: idx,
                        chStart: found,
                        chEnd: found + needle.length,
                    };
                }
            }
        }
        return null;
    }

    /**
     * Zero-modal, non-blocking GPS pin drop designed for mobile fieldwork:
     * ensures inline frontmatter before insertion, immediately inserts a pending
     * placeholder link and places the cursor right after it so typing or voice
     * dictation starts with zero delay, then progressively refines the `(geo:...)`
     * coordinates in place (or removes only the placeholder on failure) via a
     * serialized persistence chain.
     *
     * @param editor Active Obsidian `Editor` where the pin is inserted.
     * @param file Backing `TFile` for frontmatter verification and disk fallback if the leaf closes mid-fix.
     * @returns Promise resolving once location acquisition settles and all pending replacements complete.
     */
    public async quickDropGpsPinInEditor(editor: Editor, file: TFile) {
        if (!this.settings.supportRealTimeGeolocation) {
            new Notice(
                'Enable "Support real-time geolocation" in Map View settings to drop GPS pins.',
            );
            return;
        }
        if (
            typeof navigator === 'undefined' ||
            !navigator.geolocation ||
            typeof navigator.geolocation.watchPosition !== 'function'
        ) {
            new Notice('Map View: this device does not support geolocation.');
            return;
        }

        // Ensure frontmatter BEFORE inserting so processFrontMatter never interrupts mobile dictation mid-sentence
        await utils.verifyOrAddFrontMatterForInline(
            this.app,
            editor,
            file,
            this.settings,
        );

        const label = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            this.countInlinePinsInFile(file),
        );
        const pendingToken = `pending-${Date.now()}-${Math.floor(Math.random() * 10000)}`;
        const pendingLink = `[${label ? `${label} ` : ''}⏳](geo:${pendingToken})`;

        const plan = computeQuickDropInsertion(
            editor.getValue(),
            editor.getCursor(),
            this.settings.quickPinAsBullet ?? true,
            pendingLink,
        );

        const insertPos = { line: plan.insertLine, ch: plan.insertCh };
        editor.replaceRange(plan.insertText, insertPos, insertPos);
        let trackedLine = plan.trackedLine;
        editor.setCursor({ line: plan.cursorLine, ch: plan.cursorCh });
        editor.focus();

        // Track only the `(geo:...)` token after the first ⏳ swap so renaming the label
        // while GPS refines never breaks in-place coordinate updates or touches an unrelated pin.
        let replacedPendingEmoji = false;
        let currentNeedle = pendingLink;
        let lastAccuracy: number | null = null;
        let lastErrorMessage: string | null = null;
        let persistChain: Promise<void> = Promise.resolve();

        const queueTargetReplacement = (
            buildReplacement: (isFirstSwap: boolean) => {
                nextText: string;
                nextNeedle: string;
            },
        ) => {
            persistChain = persistChain
                .then(async () => {
                    const isFirstSwap = !replacedPendingEmoji;
                    const needle = currentNeedle;
                    if (!needle) return;
                    const { nextText, nextNeedle } =
                        buildReplacement(isFirstSwap);

                    const liveEditor = this.findOpenEditorForFile(file, editor);
                    if (liveEditor) {
                        const edLines = liveEditor.getValue().split('\n');
                        const match = this.findSubstringNearLine(
                            edLines,
                            trackedLine,
                            needle,
                        );
                        if (match) {
                            liveEditor.replaceRange(
                                nextText,
                                { line: match.lineIndex, ch: match.chStart },
                                { line: match.lineIndex, ch: match.chEnd },
                            );
                            trackedLine = match.lineIndex;
                            replacedPendingEmoji = true;
                            currentNeedle = nextNeedle;
                        }
                        // Never fall back to disk vault.process while a live editor for this file is open
                        return;
                    }

                    await this.app.vault.process(file, (content) => {
                        const diskLines = content.split('\n');
                        const match = this.findSubstringNearLine(
                            diskLines,
                            trackedLine,
                            needle,
                        );
                        if (!match) return content;
                        const target = diskLines[match.lineIndex];
                        diskLines[match.lineIndex] =
                            target.slice(0, match.chStart) +
                            nextText +
                            target.slice(match.chEnd);
                        trackedLine = match.lineIndex;
                        replacedPendingEmoji = true;
                        currentNeedle = nextNeedle;
                        return diskLines.join('\n');
                    });
                })
                .catch((err: unknown) => {
                    console.error('Map View quick GPS pin update failed:', err);
                });
        };

        const applyCoordinates = (lat: number, lng: number) => {
            const coords = formatCoordinatePair(lat, lng);
            queueTargetReplacement((isFirstSwap) => {
                if (isFirstSwap) {
                    return {
                        nextText: `[${label}](geo:${coords})`,
                        nextNeedle: `(geo:${coords})`,
                    };
                }
                return {
                    nextText: `(geo:${coords})`,
                    nextNeedle: `(geo:${coords})`,
                };
            });
        };

        const handle = startLocationAcquisition(this.app, this.settings, {
            targetAccuracyMeters: 12,
            maxWaitMs: 7000,
            showNotices: false,
            onProgress: (loc) => {
                lastAccuracy = loc.accuracy;
                applyCoordinates(loc.center.lat, loc.center.lng);
            },
            onError: (err) => {
                lastErrorMessage = err.message;
            },
        });

        const finalLoc = await handle.promise;
        await persistChain;

        if (!finalLoc) {
            // Remove only the placeholder link cleanly so dictated prose next to it is preserved
            queueTargetReplacement(() => ({
                nextText: '',
                nextNeedle: '',
            }));
            await persistChain;
            new Notice(
                lastErrorMessage
                    ? `Map View failed to get GPS location: ${lastErrorMessage}`
                    : 'Map View could not acquire a GPS fix.',
                5000,
            );
            return;
        }

        const finalCoords = formatCoordinatePair(
            finalLoc.center.lat,
            finalLoc.center.lng,
        );
        if (currentNeedle !== `(geo:${finalCoords})`) {
            applyCoordinates(finalLoc.center.lat, finalLoc.center.lng);
            await persistChain;
        }

        const acc = lastAccuracy ?? finalLoc.accuracy;
        const quality = classifyAccuracy(acc);
        const accText = formatAccuracyMeters(acc);
        if (quality === 'approximate') {
            new Notice(
                `Pin dropped (${accText}) — enable Precise Location in iOS Settings → Obsidian → Location.`,
                6000,
            );
        } else if (quality === 'low') {
            new Notice(`Pin dropped (${accText} — weak GPS)`, 4000);
        } else {
            new Notice(`Pin dropped (${accText})`, 2500);
        }
    }

    /**
     * Creates a new Markdown note populated with a frontmatter geolocation for
     * `location` (using configured name format and template) and opens it either
     * via an open `MainMapView.mapContainer.goToFile` or in the current leaf.
     *
     * @param location Coordinates to store in frontmatter.
     * @param ev Optional mouse/keyboard event; `ctrlKey` opens in a dedicated pane when a Map View is open.
     * @param query Search query or label interpolated into `newNoteNameFormat`.
     * @param extraLocationData Additional template variables (e.g. reverse-geocoded metadata).
     * @returns Promise resolving once the note is created, opened, and cursor positioned.
     */
    async newFrontMatterNote(
        location: GeoLatLng | LatLngLike,
        ev: MouseEvent | KeyboardEvent | null,
        query: string,
        extraLocationData: utils.ExtraLocationData,
    ) {
        const locationString = `${location.lat},${location.lng}`;
        const newFileName = utils.formatWithTemplates(
            this.settings.newNoteNameFormat,
            query,
        );
        const [file, cursorPos] = await utils.newNote(
            this.app,
            'singleLocation',
            this.settings.newNotePath,
            newFileName,
            locationString,
            this.settings.frontMatterKey,
            this.settings.newNoteTemplate,
            extraLocationData,
        );
        // If there is an open map view, use it to decide how and where to open the file.
        // Otherwise, open the file from the active leaf
        const mapView = findOpenMapView(this.app);
        if (mapView) {
            await mapView.mapContainer.goToFile(
                file,
                ev?.ctrlKey ? 'dedicatedPane' : 'replaceCurrent',
                async (editor) =>
                    utils.goToEditorLocation(editor, cursorPos, false),
            );
        } else {
            const leaf = this.app.workspace.getLeaf(false);
            await leaf.openFile(file, { active: true });
            const editor = utils.getEditor(this.app);
            if (editor)
                await utils.goToEditorLocation(editor, cursorPos, false);
        }
    }

    /**
     * Scans all Markdown and GeoJSON/GPX/KML files in the vault once to populate
     * `this.layerCache` and `this.allTags`. Guarded by `layerCacheInitStarted`
     * so concurrent callers from `onLayoutReady` and early `MapContainer` opens
     * only perform one vault scan, publishing `this.layerCache` atomically on completion.
     *
     * @returns Promise resolving once the initial `LayerCache` is published.
     */
    private async buildInitialLayersCache() {
        // This initialization can happen from two places:
        // 1. From the layout-ready event, if the settings allow it.
        // 2. From a mapContainer, if it needs to open Map View before the layout-ready event (this happens if Obsidian opens with a
        //    Map View already).
        if (this.layerCacheInitStarted) return;
        const startTime = this.settings.debug ? performance.now() : 0;
        this.layerCacheInitStarted = true;
        const files = this.app.vault.getMarkdownFiles();
        const excludedGeoJsonPaths = this.settings.excludedGeoJsonPaths;
        const geoJsonFiles = this.app.vault
            .getFiles()
            .filter(
                (file) =>
                    GEOJSON_EVERYTHING.includes(file.extension) &&
                    !isPathExcludedByPatterns(file.path, excludedGeoJsonPaths),
            );
        const newMarkers = await buildAndAppendFileMarkers(
            files,
            this.settings,
            this.app,
            this,
        );
        const geoJsonLayers = await buildGeoJsonLayers(
            geoJsonFiles,
            this.settings,
            this.app,
            this,
        );
        const allLayers = Array.combine([newMarkers, geoJsonLayers]);
        cacheTagsFromLayers(allLayers, this.allTags);
        const layerCache = new LayerCache(undefined, excludedGeoJsonPaths);
        // We do this on a variable rather than directly on the member so Map Views will be able to easily know when the initialization
        // was done
        for (const layer of allLayers) layerCache.add(layer);
        this.layerCache = layerCache;
        logInfo('plugin:layerCache', 'Layer cache ready', {
            count: this.layerCache.size,
            markdownFiles: files.length,
            geoJsonFiles: geoJsonFiles.length,
            elapsedMs: this.settings.debug
                ? Number((performance.now() - startTime).toFixed(1))
                : undefined,
        });
    }

    /**
     * Incrementally updates the global `layerCache` and every connected
     * `MapContainer` when a vault file is created, modified, or deleted.
     *
     * On file modification, both `fileRemoved` and `fileAddedOrChanged` reference
     * the same file so old layers are pruned and re-parsed. Hot path: called
     * repeatedly during typing while any Map View is open.
     *
     * @param fileRemoved Previous vault path whose layers should be removed, or `null` on creation.
     * @param fileAddedOrChanged Created or modified vault file to re-index, or `null` on deletion.
     * @param _skipMetadata Reserved flag for skipping metadata lookups (currently unused).
     * @returns Promise resolving to the newly constructed layers for `fileAddedOrChanged`, or `undefined` if `layerCache` is not yet initialized.
     */
    public async updateMarkersWithRelationToFile(
        fileRemoved: string,
        fileAddedOrChanged: TAbstractFile,
        _skipMetadata: boolean,
    ): Promise<BaseGeoLayer[]> {
        if (!this.layerCache) return;
        if (fileRemoved) {
            this.layerCache.deleteAllFromFile(fileRemoved);
        }
        let newLayers: BaseGeoLayer[] = [];
        if (fileAddedOrChanged && fileAddedOrChanged instanceof TFile) {
            // Add file layers from the added/modified file. These layers may be (and usually are) identical
            // to the ones already on the map
            newLayers = await buildAndAppendFileMarkers(
                [fileAddedOrChanged],
                this.settings,
                this.app,
                this,
            );

            if (GEOJSON_EVERYTHING.includes(fileAddedOrChanged.extension)) {
                const geoJsonLayers = await buildGeoJsonLayers(
                    [fileAddedOrChanged],
                    this.settings,
                    this.app,
                    this,
                );
                newLayers.push(...geoJsonLayers);
            }
            cacheTagsFromLayers(newLayers, this.allTags);
        }
        for (const layer of newLayers) {
            if (this.layerCache.get(layer.id))
                console.error(`Layer ID ${layer.id} already in map!`);
            this.layerCache.add(layer);
        }
        this.maintainMapContainersList();
        for (const mapContainer of this.allMapContainers) {
            // We want to update each map container about the updated list of layers.
            // To do this, we take all its layers, remove the ones that belong to fileRemoved if any, and add
            // those from newLayers.
            // The mapContainer then compares this list to what it has internally and updates the map layers.
            // As an optimization, if we don't remove any layers, we'll use the mapContainer.display.layers object as-is.
            // If we do, we'll copy it aside, because we don't want to modify the mapContainer's internal structure here.
            const existingLayers =
                fileRemoved &&
                mapContainer.display.layers.hasLayersFromFile(fileRemoved)
                    ? new LayerCache(mapContainer.display.layers)
                    : mapContainer.display.layers;
            if (fileRemoved) existingLayers.deleteAllFromFile(fileRemoved);
            const newMarkers = mapContainer.filterAndPrepareMarkers(
                newLayers,
                mapContainer.state,
            );
            const combinedLayersIterator = utils.combineIterables(
                existingLayers.layers,
                newMarkers,
            );
            try {
                mapContainer.updateMapLayers(combinedLayersIterator);
            } catch (e) {
                console.error('Error updating layers on file modification:', e);
                console.error(
                    'This happened on container:',
                    mapContainer,
                    'which:',
                    Boolean(mapContainer.display.mapDiv?.isConnected),
                );
            }
        }
        return newLayers;
    }

    /**
     * Updates cached file-path indices in the global `layerCache`, every live
     * `MapContainer`'s layer cache, and each affected `BaseGeoLayer` in place
     * when a vault file is renamed.
     *
     * Uses a dedicated in-place rename path because Obsidian does not rebuild
     * `metadataCache` or emit a metadata change event on file renames.
     *
     * @param oldPath Former vault path of the renamed file.
     * @param file Renamed vault file object.
     * @returns Promise resolving after all cache references have been updated.
     */
    public async renameFile(oldPath: string, file: TAbstractFile) {
        if (file instanceof TFile) {
            if (!this.layerCache) return;
            const isGeoJsonCandidate = GEOJSON_EVERYTHING.includes(
                file.extension,
            );
            const excluded = this.settings.excludedGeoJsonPaths;
            const wasExcluded = isPathExcludedByPatterns(oldPath, excluded);
            const isExcluded = isPathExcludedByPatterns(file.path, excluded);

            if (isGeoJsonCandidate && wasExcluded !== isExcluded) {
                this.layerCache.renameFile(oldPath, file.path);
                this.maintainMapContainersList();
                if (isExcluded) {
                    const survivingLayers = this.layerCache.getLayersByFile(
                        file.path,
                    );
                    for (const layer of survivingLayers) {
                        layer.renameContainingFile(file);
                    }
                    // Renamed INTO an excluded path: re-key live container caches so delete() finds
                    // the moved path bucket, then evict excluded GeoJSON layers from every open map.
                    for (const mapContainer of this.allMapContainers) {
                        mapContainer.display.layers.renameFile(
                            oldPath,
                            file.path,
                        );
                        const nextLayers = new LayerCache(
                            mapContainer.display.layers,
                            excluded,
                        );
                        nextLayers.pruneExcludedGeoJsonLayers(excluded);
                        try {
                            mapContainer.updateMapLayers(nextLayers.layers);
                        } catch (e) {
                            console.error(
                                'Error updating layers on excluded file rename:',
                                e,
                            );
                        }
                        mapContainer.display.layers.pruneExcludedGeoJsonLayers(
                            excluded,
                        );
                    }
                } else {
                    // Renamed OUT OF an excluded path: re-key any existing non-GeoJSON layers,
                    // then parse/load newly un-excluded GeoJSON layers and refresh open maps.
                    for (const mapContainer of this.allMapContainers) {
                        mapContainer.display.layers.renameFile(
                            oldPath,
                            file.path,
                        );
                    }
                    await this.updateMarkersWithRelationToFile(
                        file.path,
                        file,
                        false,
                    );
                }
                return;
            }

            this.layerCache.renameFile(oldPath, file.path);
            const fileLayers = this.layerCache.getLayersByFile(file.path);
            for (const layer of fileLayers) layer.renameContainingFile(file);
            this.maintainMapContainersList();
            for (const mapContainer of this.allMapContainers) {
                const hadLayersForFile =
                    mapContainer.display.layers.hasLayersFromFile(oldPath);
                mapContainer.display.layers.renameFile(oldPath, file.path);
                if (hadLayersForFile) {
                    const containerLayers =
                        mapContainer.display.layers.getLayersByFile(file.path);
                    for (const layer of containerLayers) {
                        layer.renameContainingFile(file);
                    }
                    try {
                        mapContainer.updateMapLayers(
                            Array.from(mapContainer.display.layers.layers),
                        );
                    } catch (e) {
                        console.error(
                            'Error updating layers on file rename:',
                            e,
                        );
                    }
                }
            }
        }
    }

    /**
     * Ensures initial vault layer indexing has started and polls every 100ms
     * until `this.layerCache` is populated.
     *
     * @returns Promise resolving once `this.layerCache` is non-null.
     */
    public async waitForInitialization() {
        if (!this.layerCacheInitStarted) await this.buildInitialLayersCache();
        while (true) {
            if (this.layerCache) break;
            await new Promise((resolve) => window.setTimeout(resolve, 100));
        }
    }

    /**
     * Recompiles `displayRulesCache` from `settings.displayRules` and re-evaluates
     * icon/path display rules for every layer in `layerCache`.
     */
    public refreshDisplayRules() {
        this.displayRulesCache.build(this.settings.displayRules);
        for (const layer of this.layerCache.layers) {
            layer.runDisplayRules(this);
        }
    }

    /**
     * Re-applies `settings.excludedGeoJsonPaths` against the global `layerCache`,
     * evicting newly excluded GeoJSON layers and loading any newly un-excluded
     * standalone/inline GeoJSON files before refreshing open map views.
     *
     * @returns Promise resolving once GeoJSON layers have been synchronized.
     */
    public async reloadGeoJsonLayers() {
        if (!this.layerCache) return;
        const excluded = this.settings.excludedGeoJsonPaths;
        this.layerCache.setExcludedGeoJsonPaths(excluded);

        const candidateFiles = this.app.vault
            .getFiles()
            .filter(
                (file) =>
                    GEOJSON_EVERYTHING.includes(file.extension) &&
                    !isPathExcludedByPatterns(file.path, excluded),
            );
        const filesToLoad = candidateFiles.filter((file) => {
            for (const existing of this.layerCache.getLayersByFile(file.path)) {
                if (existing.layerType === 'geojson') {
                    return false;
                }
            }
            return true;
        });

        if (filesToLoad.length > 0) {
            const newGeoJsonLayers = await buildGeoJsonLayers(
                filesToLoad,
                this.settings,
                this.app,
                this,
            );
            cacheTagsFromLayers(newGeoJsonLayers, this.allTags);
            for (const layer of newGeoJsonLayers) {
                if (!this.layerCache.get(layer.id)) {
                    this.layerCache.add(layer);
                }
            }
        }
        this.refreshAllMapViews();
    }

    /**
     * Triggers `refreshMap()` on every tracked open `MapContainer` instance (e.g.
     * after settings changes that affect tiles, clustering, or display rules).
     */
    public refreshAllMapViews() {
        for (const mapContainer of this.allMapContainers) {
            if (mapContainer.isOpen) {
                void mapContainer.refreshMap();
            }
        }
    }

    /**
     * Propagates global `settings.chosenMapMode` (`auto`/`light`/`dark`) updates
     * to every open `MapContainer`, swapping vector styles live without rebuilding
     * the WebGL engine and refreshing raster layers as needed.
     */
    public notifyMapModeChangeAllViews() {
        for (const mapContainer of this.allMapContainers) {
            if (mapContainer.isOpen) {
                mapContainer.onMapModeChange();
            }
        }
    }

    /**
     * Prunes disconnected `MapContainer` instances (`!mapDiv?.isConnected`) from
     * `allMapContainers` to prevent retaining detached DOM references.
     */
    private maintainMapContainersList() {
        this.allMapContainers = this.allMapContainers.filter((mapContainer) =>
            Boolean(mapContainer.display.mapDiv?.isConnected),
        );
    }

    /**
     * On mobile, automatically fills an empty (`null`) frontmatter location
     * property on `file` with the current GPS fix when
     * `settings.autoAddLocationIfEmptyProperty` is enabled and `file.path` is
     * not excluded. Hot path invoked on file open and metadata change.
     *
     * @param file Vault note whose frontmatter is checked.
     * @returns Promise resolving after checking or populating the frontmatter key.
     */
    private async addFrontMatterLocationIfEmpty(file: TFile) {
        // Warning: this needs to be very efficient, as it runs many times on file changes!
        if (!file) return;
        if (!utils.isMobile(this.app)) return;
        const exclude = this.settings.autoAddLocationExclude;
        if (exclude && exclude.length > 0 && file.path.contains(exclude))
            return;
        const fileCache = this.app.metadataCache.getFileCache(file);
        const keyName = this.settings.frontMatterKey;
        if (
            fileCache.frontmatter &&
            fileCache.frontmatter[keyName] === null &&
            isLocationPossiblyAvailable(this.settings)
        ) {
            const location = await askForLocation(this.app, this.settings);
            if (location) {
                const locationString = `${location.center.lat},${location.center.lng}`;
                await this.app.fileManager.processFrontMatter(
                    file,
                    (frontmatter: Record<string, unknown>) => {
                        frontmatter[keyName] = locationString;
                    },
                );
            }
        }
    }
}
