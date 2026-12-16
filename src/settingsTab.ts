/**
 * @module settingsTab
 *
 * Obsidian settings tab UI for Map View.
 * Renders all plugin configuration controls, dynamic list editors for map
 * sources, custom "Open In" actions, and URL parsing rules, plus launchers for
 * Svelte dialogs (Display Rules and Offline Storage manager).
 */
import {
    App,
    DropdownComponent,
    Notice,
    Platform,
    PluginSettingTab,
    Setting,
    type SplitDirection,
    TextComponent,
} from 'obsidian';
import { BaseMapView } from 'src/baseMapView';
import * as consts from 'src/consts';
import { DEFAULT_MAX_TILE_ZOOM, MAX_ZOOM } from 'src/consts';
import {
    buildEnvironmentDiagnostics,
    clearDebugLogs,
    copyTextToClipboard,
    formatDebugLogsAsText,
    getDebugLogs,
    hasErrorOrWarningLogs,
    setDebugEnabled,
    subscribeDebugLogs,
} from 'src/debugLog';
import {
    type CoalescedScheduler,
    createCoalescedScheduler,
    DebugLogModal,
    renderDebugLogEntries,
} from 'src/debugLogModal';
import MapViewPlugin from 'src/main';
import { openManagerDialog } from 'src/offlineTiles.svelte';
import {
    DEFAULT_SETTINGS,
    getMapSourceType,
    inferStyleCategory,
    type LinkNamePopupBehavior,
    type MapSourceType,
    type MapStyleCategory,
    migrateVectorStylePresets,
    type OpenBehavior,
    type ProtomapsFlavor,
    type UrlParsingContentType,
    type UrlParsingRuleType,
} from 'src/settings';
import { SvelteModal } from 'src/svelte';
import {
    deleteOpfsPmtiles,
    importPmtilesToOpfs,
    isOpfsSupported,
    isOpfsWriteSupported,
    listOpfsPmtiles,
} from 'src/vector/pmtilesSource';
import DisplayRules from './components/DisplayRules.svelte';

/**
 * Obsidian `PluginSettingTab` subclass managing Map View's settings panel and
 * deferred map refresh when tile/cluster/provider settings change.
 */
export class SettingsTab extends PluginSettingTab {
    plugin: MapViewPlugin;
    private refreshPluginOnHide: boolean = false;
    private reloadGeoJsonOnHide: boolean = false;
    private debugLogUnsubscribe: (() => void) | null = null;
    private debugLogScheduler: CoalescedScheduler | null = null;

    /**
     * Creates the Map View settings tab.
     *
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance whose settings are edited and saved.
     */
    constructor(app: App, plugin: MapViewPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    /**
     * Intentionally returns an empty array so Obsidian 1.13+ falls back to
     * `display()`, which is required for Map View's dynamic list editors and
     * Svelte modal launchers.
     *
     * @returns Empty array signaling fallback to imperative `display()` rendering.
     */
    getSettingDefinitions(): unknown[] {
        return [];
    }

    /**
     * Rebuilds the entire Map View settings pane inside `this.containerEl`,
     * covering geocoding, note templates, clustering/zoom, geolinks, hover
     * previews, pane/tab behaviors, tile sources, "Open In" URLs, URL parsing
     * rules, display rules, paths/GeoJSON, routing, offline tiles, GPS/quick
     * pin-drop options, and debug logging.
     */
    display(): void {
        const { containerEl } = this;
        this.unsubscribeDebugLogs();

        containerEl.empty();

        new Setting(containerEl)
            .setName('Pre-load markers and paths')
            .setDesc(
                'Load map markers and paths cache in the background when Obsidian starts. This greatly speeds up Map View but takes memory even when unused. When off, the map content will load only when Map View is first used.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.loadLayersAhead)
                    .onChange(async (value) => {
                        this.plugin.settings.loadLayersAhead = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('Map follows search results')
            .setDesc(
                'Auto zoom & pan the map to fit search results, including Follow Active Note.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.autoZoom)
                    .onChange(async (value) => {
                        this.plugin.settings.autoZoom = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('Only one controls section expanded at a time')
            .setDesc(
                'Keep only one controls section expanded at a time, i.e. collapse the currently-expanded section when you click another one. (Restart Map View for this to take effect.)',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.onlyOneExpanded)
                    .onChange(async (value) => {
                        this.plugin.settings.onlyOneExpanded = value;
                        await this.plugin.saveSettings();
                    });
            });

        let apiKeyControl: Setting = null;
        let osmUser: Setting = null;
        new Setting(containerEl)
            .setName('Geocoding search provider')
            .setDesc(
                'The service used for searching for geolocations. To use Google, see details in the plugin documentation.',
            )
            .addDropdown((component) => {
                component
                    .addOption('osm', 'OpenStreetMap')
                    .addOption('google', 'Google (API key required)')
                    .setValue(
                        this.plugin.settings.searchProvider ||
                            DEFAULT_SETTINGS.searchProvider,
                    )
                    .onChange(async (value: 'osm' | 'google') => {
                        this.plugin.settings.searchProvider = value;
                        await this.plugin.saveSettings();
                        this.refreshPluginOnHide = true;
                        osmUser.settingEl.toggleClass(
                            'mv-hidden',
                            value !== 'osm',
                        );
                        apiKeyControl.settingEl.toggleClass(
                            'mv-hidden',
                            value !== 'google',
                        );
                        googlePlacesControl.settingEl.toggleClass(
                            'mv-hidden',
                            this.plugin.settings.searchProvider !== 'google',
                        );
                        googlePlacesDataFields.settingEl.toggleClass(
                            'mv-hidden',
                            this.plugin.settings.searchProvider !== 'google',
                        );
                    });
            });

        osmUser = new Setting(containerEl)
            .setName('OpenStreetMap user e-mail')
            .setDesc(
                'The OpenStreetMap Nominatim provider requires a user email. Restart Map View after setting it.',
            )
            .addText((component) => {
                component
                    .setValue(this.plugin.settings.osmUser)
                    .onChange(async (value) => {
                        this.plugin.settings.osmUser = value;
                        await this.plugin.saveSettings();
                        component.inputEl.toggleClass(
                            'mv-setting-input-error',
                            !value,
                        );
                    });
                component.inputEl.toggleClass(
                    'mv-setting-input-error',
                    !this.plugin.settings.osmUser,
                );
            });

        const pluginDataPath = `${this.app.vault.configDir}/plugins/${this.plugin.manifest.id}/data.json`;

        apiKeyControl = new Setting(containerEl)
            .setName('Geocoding API key')
            .setDesc(
                `If using Google as the geocoding search provider, paste the API key here. See the plugin documentation for more details. Changes are applied after restart. Note: keys are stored in ${pluginDataPath} and will sync if plugin-settings sync is enabled.`,
            )
            .addText((component) => {
                component.inputEl.type = 'password';
                component.inputEl.autocomplete = 'off';
                component
                    .setValue(this.plugin.settings.geocodingApiKey)
                    .onChange(async (value) => {
                        this.plugin.settings.geocodingApiKey = value;
                        await this.plugin.saveSettings();
                        component.inputEl.toggleClass(
                            'mv-setting-input-error',
                            !value,
                        );
                    });
                component.inputEl.toggleClass(
                    'mv-setting-input-error',
                    !this.plugin.settings.geocodingApiKey,
                );
            });
        const googlePlacesControl = new Setting(containerEl)
            .setName('Use Google Places for searches')
            .setDesc(
                'Use Google Places API instead of Google Geocoding to get higher-quality results. Your API key must have a specific "Google Places (New)" permission turned on! See the plugin documentation for more details.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.useGooglePlacesNew2025 ??
                            DEFAULT_SETTINGS.useGooglePlacesNew2025,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.useGooglePlacesNew2025 = value;
                        await this.plugin.saveSettings();
                    });
            });
        const googlePlacesDataFields = new Setting(containerEl)
            .setName('Google Places data fields to query')
            .setDesc(
                'To use Places API templates (see the documentation -- i.e. "googleMapsPlaceData.place_id"), enlist here the fields you are interested to query, separated by commas, e.g. place_id,business_status.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.googlePlacesDataFields ||
                            DEFAULT_SETTINGS.googlePlacesDataFields,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.googlePlacesDataFields = value;
                        await this.plugin.saveSettings();
                    });
            });

        // Display the user or API key control only if the search provider requires it
        osmUser.settingEl.toggleClass(
            'mv-hidden',
            this.plugin.settings.searchProvider !== 'osm',
        );
        apiKeyControl.settingEl.toggleClass(
            'mv-hidden',
            this.plugin.settings.searchProvider !== 'google',
        );
        googlePlacesControl.settingEl.toggleClass(
            'mv-hidden',
            this.plugin.settings.searchProvider !== 'google',
        );
        googlePlacesDataFields.settingEl.toggleClass(
            'mv-hidden',
            this.plugin.settings.searchProvider !== 'google',
        );
        new Setting(containerEl)
            .setName('Search delay while typing')
            .setDesc(
                'Delay in ms to wait before searching while you type (required to not flood the search provider with every key). In the OSM search provider, a minimum of 1 second is required and enforced.',
            )
            .addSlider((slider) => {
                slider
                    .setLimits(100, 2000, 50)
                    .setValue(
                        this.plugin.settings.searchDelayMs ??
                            DEFAULT_SETTINGS.searchDelayMs,
                    )
                    .onChange(async (value: number) => {
                        this.plugin.settings.searchDelayMs = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setName('New note name format')
            .setDesc(
                'Date/times in the format can be wrapped in {{date:...}}, e.g. "note-{{date:YYYY-MM-DD}}". Search queries can be added with {{query}}.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.newNoteNameFormat ||
                            DEFAULT_SETTINGS.newNoteNameFormat,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.newNoteNameFormat = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('New note path')
            .setDesc('Disk path for notes created from the map.')
            .addText((component) => {
                component
                    .setValue(this.plugin.settings.newNotePath || '')
                    .onChange(async (value: string) => {
                        this.plugin.settings.newNotePath = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Template file path')
            .setDesc(
                'Choose the file to use as a template, e.g. "templates/map-log.md".',
            )
            .addText((component) => {
                component
                    .setValue(this.plugin.settings.newNoteTemplate || '')
                    .onChange(async (value: string) => {
                        this.plugin.settings.newNoteTemplate = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Max cluster size in pixels')
            .setDesc(
                'Maximal radius in pixels to cover in a marker cluster. Higher values will group more markers together, which leads to better performance. (Requires restart.)',
            )
            .addSlider((slider) => {
                slider
                    .setLimits(0, 200, 5)
                    .setValue(
                        this.plugin.settings.maxClusterRadiusPixels ??
                            DEFAULT_SETTINGS.maxClusterRadiusPixels,
                    )
                    .onChange(async (value: number) => {
                        this.plugin.settings.maxClusterRadiusPixels = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Default zoom for "show on map" action')
            .setDesc(
                'When jumping to the map from a note, what should be the display zoom? This is also used as a max zoom for "Map follows search results" above.',
            )
            .addSlider((component) => {
                component
                    .setLimits(1, 18, 1)
                    .setValue(
                        this.plugin.settings.zoomOnGoFromNote ??
                            DEFAULT_SETTINGS.zoomOnGoFromNote,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.zoomOnGoFromNote = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Allow zooming beyond the defined maximum')
            .setDesc(
                'Allow zooming further than the maximum defined for the map source, interpolating the image of the highest available zoom.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.letZoomBeyondMax ??
                            DEFAULT_SETTINGS.letZoomBeyondMax,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.letZoomBeyondMax = value;
                        this.refreshPluginOnHide = true;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Save back/forward history')
            .setDesc(
                'While making changes to the map, save the history to be browsable through Obsidian back/forward buttons.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.saveHistory)
                    .onChange(async (value) => {
                        this.plugin.settings.saveHistory = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Query format for "follow active note"')
            .setDesc(
                'What query to use for following active notes (in the main or mini view), $PATH$ being the file path.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.queryForFollowActiveNote ||
                            DEFAULT_SETTINGS.queryForFollowActiveNote,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.queryForFollowActiveNote = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Fix front-matter on inline geolocation paste')
            .setDesc(
                'Monitor the clipboard and add a "locations:" front-matter if a supported geolocation is pasted from the keyboard.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.fixFrontMatterOnPaste ??
                            DEFAULT_SETTINGS.fixFrontMatterOnPaste,
                    )
                    .onChange(async (value: boolean) => {
                        this.plugin.settings.fixFrontMatterOnPaste = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Key for front matter location')
            .setDesc(
                'The key Map View uses to denote a front matter geolocation. Restart required. Beware: changing this will make your old front matter key not recognized as geolocations by Map View.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.frontMatterKey ??
                            DEFAULT_SETTINGS.frontMatterKey,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.frontMatterKey = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Tag name to denote inline geolocations')
            .setDesc(
                'Instead or in addition to the "locations:" YAML tag, you can use a regular tag that will mark for Map View that a note has inline geolocations, e.g. "#hasLocations". (Note: this has a performance penalty for the time being.)',
            )
            .addText((component) => {
                component
                    .setValue(this.plugin.settings.tagForGeolocationNotes ?? '')
                    .onChange(async (value: string) => {
                        this.plugin.settings.tagForGeolocationNotes = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setHeading()
            .setName('Geolinks in Notes')
            .setDesc(
                'How and if Map View handles geolinks in notes (both front matter and inline)',
            );
        new Setting(containerEl)
            .setName('Handle geolinks in notes')
            .setDesc(
                'When turned on, Map View will handle geolinks internally, and turn front matter locations into links. (Requires restarting Obsidian to update correctly.)',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.handleGeolinksInNotes ??
                            DEFAULT_SETTINGS.handleGeolinksInNotes,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.handleGeolinksInNotes = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show geolink previews in notes')
            .setDesc(
                'Show a popup with a map preview when hovering on geolinks in notes. Requires "Geolinks in Notes" above.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.showGeolinkPreview ??
                            DEFAULT_SETTINGS.showGeolinkPreview,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.showGeolinkPreview = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Zoom of the geolink map preview')
            .setDesc('Zoom level to use for the geolink map preview popup.')
            .addSlider((component) => {
                component
                    .setLimits(1, 18, 1)
                    .setValue(
                        this.plugin.settings.zoomOnGeolinkPreview ??
                            DEFAULT_SETTINGS.zoomOnGeolinkPreview,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.zoomOnGeolinkPreview = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Geolink context menu in notes')
            .setDesc(
                'Override the Obsidian context menu for geolinks in notes, making sure Map View "open in" items are shown correctly. Requires "Geolinks in Notes" above. Does not currently work in iOS.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.handleGeolinkContextMenu ??
                            DEFAULT_SETTINGS.handleGeolinkContextMenu,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.handleGeolinkContextMenu = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setHeading()
            .setName('Marker Hover & Previews')
            .setDesc(
                'What is shown when hovering (desktop) or clicking (mobile) map markers.',
            );
        new Setting(containerEl)
            .setName('Show note name on marker hover')
            .setDesc(
                'Show a popup with the note name when hovering on a map marker.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.showNoteNamePopup)
                    .onChange(async (value) => {
                        this.plugin.settings.showNoteNamePopup = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show inline link name on marker hover')
            .setDesc(
                'In the popup above, show also the link name, in the case of an inline link.',
            )
            .addDropdown((component) => {
                component
                    .addOption('always', 'Always')
                    .addOption('mobileOnly', 'Only on mobile')
                    .addOption('never', 'Never')
                    .setValue(
                        this.plugin.settings.showLinkNameInPopup ??
                            DEFAULT_SETTINGS.showLinkNameInPopup,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.showLinkNameInPopup =
                            value as LinkNamePopupBehavior;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show note preview on marker hover')
            .setDesc(
                'In addition to the note name, show a preview if the note contents. Either way, it will be displayed only if the map is large enough to contain it.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.showNotePreview)
                    .onChange(async (value) => {
                        this.plugin.settings.showNotePreview = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show native Obsidian popup on marker hover')
            .setDesc(
                'In addition to the above settings, trigger the native Obsidian note preview when hovering on a marker. ' +
                    'The native Obsidian preview is more feature-rich than the above, and not recommended together with it, but Map View cannot control its placement and cannot add to it the note name, marker name etc.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.showNativeObsidianHoverPopup)
                    .onChange(async (value) => {
                        this.plugin.settings.showNativeObsidianHoverPopup =
                            value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show preview for marker clusters')
            .setDesc(
                'Show a hover popup summarizing the icons inside a marker cluster.',
            )
            .addToggle((component) => {
                component
                    .setValue(this.plugin.settings.showClusterPreview)
                    .onChange(async (value) => {
                        this.plugin.settings.showClusterPreview = value;
                        this.refreshPluginOnHide = true;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl)
            .setHeading()
            .setName('Pane & Tab Usage')
            .setDesc(
                'Control when and if Map View should use panes vs tabs, new panes vs existing ones etc.',
            );

        // Name is 'click', 'Ctrl+click' and 'middle click'
        const addOpenBehaviorOptions = (
            setting: Setting,
            setValue: (value: OpenBehavior) => void,
            getValue: () => OpenBehavior,
            includeLatest: boolean,
        ) => {
            setting.addDropdown((component) => {
                component
                    .addOption(
                        'replaceCurrent',
                        'Open in same pane (replace Map View)',
                    )
                    .addOption(
                        'dedicatedPane',
                        'Open in a 2nd pane and keep reusing it',
                    )
                    .addOption('alwaysNew', 'Always open a new pane')
                    .addOption(
                        'dedicatedTab',
                        'Open in a new tab and keep reusing it',
                    )
                    .addOption('alwaysNewTab', 'Always open a new tab');
                if (includeLatest)
                    component.addOption('lastUsed', 'Open in last-used pane');
                component
                    .setValue(getValue() || 'samePane')
                    .onChange(async (value: OpenBehavior) => {
                        setValue(value);
                        await this.plugin.saveSettings();
                    });
            });
        };

        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Default action for map marker click')
                .setDesc(
                    'How should the corresponding note be opened following a click on a marker?',
                ),
            (value: OpenBehavior) => {
                this.plugin.settings.markerClickBehavior = value;
            },
            () => {
                return this.plugin.settings.markerClickBehavior;
            },
            true,
        );
        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Default action for map marker Ctrl+click')
                .setDesc(
                    'How should the corresponding note be opened following a Ctrl+click on a marker?',
                ),
            (value: OpenBehavior) => {
                this.plugin.settings.markerCtrlClickBehavior = value;
            },
            () => {
                return this.plugin.settings.markerCtrlClickBehavior;
            },
            true,
        );
        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Default action for map marker middle-click')
                .setDesc(
                    'How should the corresponding note be opened following a middle-click on a marker?',
                ),
            (value: OpenBehavior) => {
                this.plugin.settings.markerMiddleClickBehavior = value;
            },
            () => {
                return this.plugin.settings.markerMiddleClickBehavior;
            },
            true,
        );

        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Default mode for opening Map View')
                .setDesc(
                    'How should Map View open by default (e.g. when clicking the ribbon icon, or from within a note).',
                ),
            (value: OpenBehavior) => {
                this.plugin.settings.openMapBehavior = value;
            },
            () => {
                return this.plugin.settings.openMapBehavior;
            },
            false,
        );
        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Opening Map View with Ctrl+Click')
                .setDesc('How should Map View open when Ctrl is pressed.'),
            (value: OpenBehavior) => {
                this.plugin.settings.openMapCtrlClickBehavior = value;
            },
            () => {
                return this.plugin.settings.openMapCtrlClickBehavior;
            },
            false,
        );
        addOpenBehaviorOptions(
            new Setting(containerEl)
                .setName('Opening Map View with middle-Click')
                .setDesc('How should Map View open when using middle-click.'),
            (value: OpenBehavior) => {
                this.plugin.settings.openMapMiddleClickBehavior = value;
            },
            () => {
                return this.plugin.settings.openMapMiddleClickBehavior;
            },
            false,
        );

        new Setting(containerEl)
            .setName('New pane split direction')
            .setDesc(
                'Which way should the pane be split when opening in a new pane.',
            )
            .addDropdown((component) => {
                component
                    .addOption('horizontal', 'Horizontal')
                    .addOption('vertical', 'Vertical')
                    .setValue(
                        this.plugin.settings.newPaneSplitDirection ||
                            'horizontal',
                    )
                    .onChange(async (value: SplitDirection) => {
                        this.plugin.settings.newPaneSplitDirection = value;
                        await this.plugin.saveSettings();
                    });
            });

        const mapSourcesDesc = createFragment((fragment) => {
            fragment.appendText(
                'Change and switch between sources for map tiles. An optional dark mode URL can be defined for each source. If no such URL is defined and dark mode is used, the map colors are reverted. See ',
            );
            fragment.createEl('a', {
                text: 'the documentation',
                href: 'https://esm7.github.io/obsidian-map-view/map-sources',
            });
            fragment.appendText(' for more details.');
        });
        new Setting(containerEl)
            .setHeading()
            .setName('Map Sources')
            .setDesc(mapSourcesDesc);

        let mapSourcesDiv: HTMLDivElement = null;
        new Setting(containerEl)
            .addButton((component) =>
                component.setButtonText('New map source').onClick(() => {
                    this.plugin.settings.mapSources.push({
                        name: '',
                        type: 'raster',
                        styleCategory: 'light',
                        urlLight: '',
                        maxZoom: DEFAULT_MAX_TILE_ZOOM,
                        currentMode: 'auto',
                    });
                    this.refreshMapSourceSettings(mapSourcesDiv);
                    this.refreshPluginOnHide = true;
                }),
            )
            .addButton((component) =>
                component
                    .setButtonText('Restore FOSS vector presets')
                    .onClick(async () => {
                        this.plugin.settings.vectorPresetsMigrated = false;
                        const report = migrateVectorStylePresets(
                            this.plugin.settings,
                        );
                        await this.plugin.saveSettings();
                        this.refreshMapSourceSettings(mapSourcesDiv);
                        this.refreshPluginOnHide = true;
                        new Notice(
                            report.addedPresets > 0
                                ? `Map View: added ${report.addedPresets} FOSS vector/basemap preset(s).`
                                : 'Map View: all built-in FOSS vector presets are already present.',
                        );
                    }),
            );
        mapSourcesDiv = containerEl.createDiv();
        this.refreshMapSourceSettings(mapSourcesDiv);

        new Setting(containerEl)
            .setHeading()
            .setName('Custom "Open In" Actions')
            .setDesc(
                "'Open in' actions showing in geolocation-relevant popup menus. URL should have {x} and {y} as parameters to transfer, and an optional {name} parameter can be used.",
            );

        let openInActionsDiv: HTMLDivElement = null;
        new Setting(containerEl).addButton((component) =>
            component.setButtonText('New Custom Action').onClick(() => {
                this.plugin.settings.openIn.push({ name: '', urlPattern: '' });
                this.refreshOpenInSettings(openInActionsDiv);
            }),
        );
        openInActionsDiv = containerEl.createDiv();
        this.refreshOpenInSettings(openInActionsDiv);

        new Setting(containerEl)
            .setHeading()
            .setName('URL Parsing Rules')
            .setDesc(
                'Customizable rules for converting URLs of various mapping services to coordinates, for the purpose of the "Convert URL" action.',
            );

        let parsingRulesDiv: HTMLDivElement = null;
        new Setting(containerEl).addButton((component) =>
            component.setButtonText('New Parsing Rule').onClick(() => {
                this.plugin.settings.urlParsingRules.push({
                    name: '',
                    regExp: '',
                    preset: false,
                    ruleType: 'latLng',
                });
                this.refreshUrlParsingRules(parsingRulesDiv);
            }),
        );
        parsingRulesDiv = containerEl.createDiv();
        this.refreshUrlParsingRules(parsingRulesDiv);

        const iconRulesDesc = createFragment((fragment) => {
            fragment.appendText(
                'Customize map markers by note tags. Refer to ',
            );
            fragment.createEl('a', {
                text: 'Font Awesome',
                href: 'https://fontawesome.com/',
            });
            fragment.appendText(' for icon names or use ');
            fragment.createEl('a', {
                text: 'emojis',
                href: 'https://emojipedia.org',
            });
            fragment.appendText(', and see ');
            fragment.createEl('a', {
                text: 'here',
                href: 'https://github.com/coryasilva/Leaflet.ExtraMarkers#properties',
            });
            fragment.appendText(' for the other properties.');
            fragment.createEl('br');
            fragment.appendText(
                'The rules override each other, starting from the default. Refer to the plugin documentation for more details.',
            );
        });
        new Setting(containerEl)
            .setHeading()
            .setName('Marker & Path Display Rules')
            .setDesc(iconRulesDesc);

        new Setting(containerEl).addButton((component) =>
            component
                .setButtonText('Marker & Path Display Rules...')
                .onClick(() => {
                    const dialog = new SvelteModal(
                        DisplayRules,
                        this.app,
                        this.plugin,
                        this.plugin.settings,
                        {
                            settings: this.plugin.settings,
                            app: this.app,
                            plugin: this.plugin,
                        },
                        ['mod-settings'],
                    );
                    dialog.open();
                }),
        );

        new Setting(containerEl).setHeading().setName('Paths, GeoJSONs, GPXs');
        new Setting(containerEl)
            .setName("Handle 'geojson' code blocks")
            .setDesc("Display an embedded map for a 'geojson' code block.")
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.handleGeoJsonCodeBlocks ??
                            DEFAULT_SETTINGS.handleGeoJsonCodeBlocks,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.handleGeoJsonCodeBlocks = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Handle supported path embeds')
            .setDesc(
                'Display an embedded map for embeds (e.g. `![[my path.gpx]]`) of supported path files.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.handlePathEmbeds ??
                            DEFAULT_SETTINGS.handlePathEmbeds,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.handlePathEmbeds = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Excluded GeoJSON folders/paths')
            .setDesc(
                'Folder or path patterns (one per line) to skip when loading GeoJSON, GPX, KML, and TCX layers (e.g. _sources/ or *_raw.geojson). Leave empty to load all.',
            )
            .addTextArea((component) => {
                component
                    .setPlaceholder('_sources/')
                    .setValue(
                        (
                            this.plugin.settings.excludedGeoJsonPaths ??
                            DEFAULT_SETTINGS.excludedGeoJsonPaths
                        ).join('\n'),
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.excludedGeoJsonPaths = value
                            .split(/\r?\n/)
                            .map((line) => line.trim())
                            .filter((line) => line.length > 0);
                        this.reloadGeoJsonOnHide = true;
                        this.refreshPluginOnHide = true;
                        await this.plugin.saveSettings();
                    });
                component.inputEl.rows = 3;
                component.inputEl.addClass('mv-setting-textarea-paths');
            });

        new Setting(containerEl).setHeading().setName('Routing');
        new Setting(containerEl)
            .setName('External routing service URL')
            .setDesc(
                'URL to use for an external routing service, used for "route to point". {x0},{y0} are the source lat,lng and {x1},{y1} are the destination lat,lng.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.routingUrl ??
                            DEFAULT_SETTINGS.routingUrl,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.routingUrl = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('GraphHopper API key')
            .setDesc(
                `You may obtain a free or a paid key from GraphHopper to enable native routing in Map View. Note: keys are stored in ${pluginDataPath} and will sync if plugin-settings sync is enabled.`,
            )
            .addText((component) => {
                component.inputEl.type = 'password';
                component.inputEl.autocomplete = 'off';
                component
                    .setValue(this.plugin.settings.routingGraphHopperApiKey)
                    .onChange(async (value: string) => {
                        this.plugin.settings.routingGraphHopperApiKey = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('GraphHopper profiles')
            .setDesc(
                'A comma-delimited list of profiles to support. Note that the free plan supports only the default values listed here.',
            )
            .addText((component) => {
                component
                    .setValue(this.plugin.settings.routingGraphHopperProfiles)
                    .onChange(async (value: string) => {
                        this.plugin.settings.routingGraphHopperProfiles = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('GraphHopper extra parameters (advanced)')
            .setDesc(
                'Paste here a JSON (wrapped in {...}) of valid GraphHopper parameters. See the GraphHopper routing POST documentation for more details.',
            )
            .addText((component) => {
                component
                    .setValue(
                        JSON.stringify(
                            this.plugin.settings.routingGraphHopperExtra ?? {},
                        ),
                    )
                    .onChange(async (value: string) => {
                        try {
                            const parsed: unknown = JSON.parse(value);
                            if (
                                parsed &&
                                typeof parsed === 'object' &&
                                !Array.isArray(parsed)
                            ) {
                                this.plugin.settings.routingGraphHopperExtra =
                                    parsed as Record<string, unknown>;
                            } else {
                                this.plugin.settings.routingGraphHopperExtra = {
                                    ...DEFAULT_SETTINGS.routingGraphHopperExtra,
                                };
                            }
                        } catch {
                            this.plugin.settings.routingGraphHopperExtra = {
                                ...DEFAULT_SETTINGS.routingGraphHopperExtra,
                            };
                        }
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl).setHeading().setName('Offline Maps');
        new Setting(containerEl)
            .setName('Manage offline storage')
            .setDesc(
                'Save and delete tiles for offline usage. Also available via the context menu of the map.',
            )
            .addButton((component) => {
                component.setButtonText('Offline storage...').onClick(() => {
                    const mapView = this.findMapView();
                    if (mapView)
                        openManagerDialog(
                            this.plugin,
                            this.plugin.settings,
                            mapView.mapContainer,
                        );
                    else new Notice('This requires an open Map View.');
                });
            });
        new Setting(containerEl)
            .setName('Auto cache')
            .setDesc(
                'Automatically store all viewed tiles to be available locally. Great for performance but takes some storage. When this is off, only tiles explicitly downloaded for offline storage are kept.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.cacheAllTiles ??
                            DEFAULT_SETTINGS.cacheAllTiles,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.cacheAllTiles = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Auto-purge tiles older than...')
            .setDesc(
                'Remove old tiles on Obsidian startup to keep your map up-to-date. This currently applies both to auto-cached and explicitly downloaded tiles.',
            )
            .addDropdown((component) => {
                component
                    .addOption('1', '1 month')
                    .addOption('3', '3 months')
                    .addOption('6', '6 months')
                    .addOption('12', '12 months')
                    .addOption('0', 'Never')
                    .setValue(
                        (
                            this.plugin.settings.offlineMaxTileAgeMonths ?? 0
                        ).toString(),
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.offlineMaxTileAgeMonths =
                            parseInt(value);
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Max offline tiles storage (GB)')
            .setDesc(
                'Remove tiles by age on Obsidian startup if the storage size is too high. This currently applies both to auto-cached and explicitly downloaded tiles.',
            )
            .addText((component) => {
                component
                    .setValue(
                        (
                            this.plugin.settings.offlineMaxStorageGb ?? 0
                        ).toString(),
                    )
                    .onChange(async (value) => {
                        const numValue = parseFloat(value);
                        if (!Number.isNaN(numValue) && numValue >= 0) {
                            this.plugin.settings.offlineMaxStorageGb = numValue;
                            await this.plugin.saveSettings();
                        }
                    });
            });

        new Setting(containerEl)
            .setHeading()
            .setName('Offline Vector Basemaps (PMTiles)')
            .setDesc(
                'Use single-file .pmtiles vector archives for 100% offline, zero-CDN maps with native Light/Dark switching. On desktop, reference external paths like ~/Maps/region.pmtiles (keeps Obsidian Sync clean). On mobile, import .pmtiles into device-local OPFS storage for O(1)-RAM streaming.',
            );

        if (Platform.isDesktopApp) {
            let localName = '';
            let localPath = '';
            let localFlavor: ProtomapsFlavor = 'light';
            new Setting(containerEl)
                .setName('Add local offline .pmtiles basemap (Desktop)')
                .setDesc(
                    'Enter an external path (e.g. ~/Maps/highveld.pmtiles) or a vault-relative path.',
                )
                .addText((text) => {
                    text.setPlaceholder('Name (e.g. Offline Highveld)')
                        .onChange((val) => {
                            localName = val.trim();
                        })
                        .inputEl.addClass('mv-setting-input-medium');
                })
                .addText((text) => {
                    text.setPlaceholder('~/Maps/highveld.pmtiles').onChange(
                        (val) => {
                            localPath = val.trim();
                        },
                    );
                })
                .addDropdown((dropdown) => {
                    dropdown
                        .addOption('light', 'Light')
                        .addOption('dark', 'Dark')
                        .addOption('grayscale', 'Grayscale')
                        .addOption('white', 'White')
                        .addOption('black', 'Black')
                        .setValue(localFlavor)
                        .onChange((val) => {
                            localFlavor = val as ProtomapsFlavor;
                        });
                })
                .addButton((btn) => {
                    btn.setButtonText('Add basemap')
                        .setCta()
                        .onClick(async () => {
                            if (!localPath) {
                                new Notice(
                                    'Please enter a path to a .pmtiles archive first.',
                                );
                                return;
                            }
                            const derivedName =
                                localName ||
                                localPath
                                    .split(/[/\\]/)
                                    .pop()
                                    ?.replace(/\.pmtiles$/i, '') ||
                                'Offline PMTiles';
                            this.plugin.settings.mapSources.push({
                                name: derivedName,
                                type: 'pmtiles',
                                styleCategory:
                                    localFlavor === 'dark' ||
                                    localFlavor === 'black'
                                        ? 'dark'
                                        : 'light',
                                urlLight: localPath,
                                vectorFlavor: localFlavor,
                                offlineOnly: true,
                                maxZoom: 19,
                                currentMode: 'auto',
                            });
                            await this.plugin.saveSettings();
                            this.refreshMapSourceSettings(mapSourcesDiv);
                            this.refreshPluginOnHide = true;
                            new Notice(
                                `Added offline PMTiles basemap "${derivedName}".`,
                            );
                        });
                });
        }

        const opfsListDiv = containerEl.createDiv('mv-opfs-list');
        const opfsFileInput = containerEl.createEl('input', {
            type: 'file',
            cls: 'mv-opfs-file-input',
        });
        // On iOS Safari/WKWebView, `.pmtiles` is an unregistered UTI and setting `accept=".pmtiles"` greys files out.
        if (!Platform.isMobileApp) {
            opfsFileInput.accept = '.pmtiles';
        }
        opfsFileInput.addEventListener('change', () => {
            const file = opfsFileInput.files?.[0];
            opfsFileInput.value = '';
            if (!file) return;
            void (async () => {
                try {
                    new Notice(
                        `Importing "${file.name}" into device offline storage (OPFS)...`,
                        4000,
                    );
                    const imported = await importPmtilesToOpfs(file);
                    const exists = this.plugin.settings.mapSources.some(
                        (s) => s.urlLight === imported.uri,
                    );
                    if (!exists) {
                        const baseName = imported.name.replace(
                            /\.pmtiles$/i,
                            '',
                        );
                        this.plugin.settings.mapSources.push({
                            name: `${baseName} (Offline OPFS)`,
                            type: 'pmtiles',
                            styleCategory: 'light',
                            urlLight: imported.uri,
                            vectorFlavor: 'light',
                            offlineOnly: true,
                            maxZoom: 19,
                            currentMode: 'auto',
                        });
                        await this.plugin.saveSettings();
                        this.refreshMapSourceSettings(mapSourcesDiv);
                    }
                    this.refreshPluginOnHide = true;
                    this.plugin.refreshAllMapViews();
                    await this.refreshOpfsPmtilesList(
                        opfsListDiv,
                        mapSourcesDiv,
                    );
                    new Notice(
                        `Imported "${imported.name}" (${(imported.sizeBytes / (1024 * 1024)).toFixed(1)} MB) to device storage.`,
                    );
                } catch (err) {
                    new Notice(
                        `Failed to import .pmtiles: ${err instanceof Error ? err.message : String(err)}`,
                        7000,
                    );
                }
            })();
        });

        const opfsCanWrite = isOpfsWriteSupported();
        new Setting(containerEl)
            .setName('Import .pmtiles to device storage (OPFS)')
            .setDesc(
                opfsCanWrite
                    ? 'Copy a .pmtiles archive into local Origin Private File System storage (excluded from Obsidian Sync; works on iOS, Android, and Desktop).'
                    : 'OPFS writing is not supported in this browser/WebView.',
            )
            .addButton((btn) => {
                btn.setButtonText('Import .pmtiles...')
                    .setDisabled(!opfsCanWrite)
                    .onClick(() => {
                        opfsFileInput.click();
                    });
            });

        // Move opfsListDiv directly beneath the import setting
        containerEl.appendChild(opfsListDiv);
        void this.refreshOpfsPmtilesList(opfsListDiv, mapSourcesDiv);

        const gpsTitle = new Setting(containerEl).setHeading().setName('GPS');
        const warningFragment = createFragment((fragment) => {
            fragment.createDiv({ text: 'Requires location permissions.' });
        });
        gpsTitle.setDesc(warningFragment);
        new Setting(containerEl)
            .setName('Enable GPS support')
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.supportRealTimeGeolocation ??
                            DEFAULT_SETTINGS.supportRealTimeGeolocation,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.supportRealTimeGeolocation = value;
                        await this.plugin.saveSettings();
                        this.plugin.syncNoteHeaderPinButtons();
                    });
            });
        new Setting(containerEl)
            .setName('Show GPS pin-drop button in note header')
            .setDesc(
                'Display a one-tap pin button in the top-right header of every note to drop your current GPS location.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.showNotePinDropButton ??
                            DEFAULT_SETTINGS.showNotePinDropButton,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.showNotePinDropButton = value;
                        await this.plugin.saveSettings();
                        this.plugin.syncNoteHeaderPinButtons();
                    });
            });
        new Setting(containerEl)
            .setName('Quick pin label format')
            .setDesc(
                'Default label automatically filled when dropping a GPS or thumb pin without opening a modal dialog.',
            )
            .addDropdown((component) => {
                component
                    .addOption('time', 'Timestamp (HH:mm)')
                    .addOption('sequential', 'Sequential (Pin 1, Pin 2...)')
                    .addOption('empty', 'Blank')
                    .setValue(
                        this.plugin.settings.quickPinLabelFormat ??
                            DEFAULT_SETTINGS.quickPinLabelFormat,
                    )
                    .onChange(
                        async (value: 'time' | 'sequential' | 'empty') => {
                            this.plugin.settings.quickPinLabelFormat = value;
                            await this.plugin.saveSettings();
                        },
                    );
            });
        new Setting(containerEl)
            .setName('Insert quick GPS pins as Markdown bullets')
            .setDesc(
                'When using the note header button or quick-drop command, format new pins as list bullets so you can write notes right next to them.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.quickPinAsBullet ??
                            DEFAULT_SETTINGS.quickPinAsBullet,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.quickPinAsBullet = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Show accuracy circle on map')
            .setDesc(
                'Draw a map-scale accuracy ring around GPS and thumb-dropped pins at the current zoom level.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.showGpsAccuracyCircle ??
                            DEFAULT_SETTINGS.showGpsAccuracyCircle,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.showGpsAccuracyCircle = value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Pin-drop quick tags')
            .setDesc(
                'Comma-separated tags prioritized in the pin-drop sheet (for example: #vantage, #road, #plume). Leave empty to infer from current note pins and display rules.',
            )
            .addText((component) => {
                component
                    .setPlaceholder('#vantage, #road, #plume')
                    .setValue(
                        (this.plugin.settings.pinDropQuickTags ?? []).join(
                            ', ',
                        ),
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.pinDropQuickTags = value
                            .split(/[,\s]+/)
                            .map((t) => t.trim())
                            .filter((t) => t.length > 0)
                            .map((t) => (t.startsWith('#') ? t : `#${t}`));
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Auto-detect emoji from inline pin labels')
            .setDesc(
                'Automatically render a leading emoji in inline pin labels (such as - [🏨 Old Holiday Inn](geo:...)) as a WebGL emoji pin unless an explicit emoji: token or a matched display rule with an icon overrides it.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.autoEmojiFromPinLabel ??
                            DEFAULT_SETTINGS.autoEmojiFromPinLabel ??
                            true,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.autoEmojiFromPinLabel = value;
                        await this.plugin.saveSettings();
                        this.refreshPluginOnHide = true;
                    });
            });
        new Setting(containerEl)
            .setName('Default emoji pin style')
            .setDesc(
                'Choose whether emoji pins from frontmatter or inline geo: links default to a Google-Maps-style teardrop pin or a floating circular halo badge.',
            )
            .addDropdown((component) => {
                component
                    .addOption('emoji-pin', 'Teardrop Pin (Google Maps)')
                    .addOption('emoji', 'Floating Emoji Badge')
                    .setValue(
                        this.plugin.settings.defaultEmojiPinStyle ??
                            DEFAULT_SETTINGS.defaultEmojiPinStyle ??
                            'emoji-pin',
                    )
                    .onChange(async (value: 'emoji-pin' | 'emoji') => {
                        this.plugin.settings.defaultEmojiPinStyle = value;
                        await this.plugin.saveSettings();
                        this.plugin.refreshDisplayRules();
                        this.plugin.refreshAllMapViews();
                    });
            });
        new Setting(containerEl)
            .setName(
                'Auto-add geolocation to an empty location proprty (mobile only)',
            )
            .setDesc(
                "When an empty front-matter location key is found in a note (either 'location' or a custom key set above), and real-time location is available, auto-fill the location. Can be used together with templates to auto-fill a daily location etc. Only available on mobile.",
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.autoAddLocationIfEmptyProperty ??
                            DEFAULT_SETTINGS.autoAddLocationIfEmptyProperty,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.autoAddLocationIfEmptyProperty =
                            value;
                        await this.plugin.saveSettings();
                    });
            });
        new Setting(containerEl)
            .setName('Path patterns to never auto-fill location for')
            .setDesc(
                'File with paths including this text will not auto-fill on an empty location property. Important so Map View will not ruin templates.',
            )
            .addText((component) => {
                component
                    .setValue(
                        this.plugin.settings.autoAddLocationExclude ||
                            DEFAULT_SETTINGS.autoAddLocationExclude,
                    )
                    .onChange(async (value: string) => {
                        this.plugin.settings.autoAddLocationExclude = value;
                        await this.plugin.saveSettings();
                    });
            });

        new Setting(containerEl).setHeading().setName('Advanced');

        let debugLogHostEl: HTMLElement | null = null;

        new Setting(containerEl)
            .setName('Debug logs (advanced)')
            .setDesc(
                'Capture verbose lifecycle breadcrumbs and display an inline debug log viewer directly below. Warnings and errors are always captured.',
            )
            .addToggle((component) => {
                component
                    .setValue(
                        this.plugin.settings.debug != null
                            ? this.plugin.settings.debug
                            : DEFAULT_SETTINGS.debug,
                    )
                    .onChange(async (value) => {
                        this.plugin.settings.debug = value;
                        setDebugEnabled(value);
                        await this.plugin.saveSettings();
                        if (debugLogHostEl) {
                            this.renderDebugLogsSection(debugLogHostEl);
                        }
                    });
            });

        debugLogHostEl = containerEl.createDiv({ cls: 'mv-debug-log-host' });
        this.renderDebugLogsSection(debugLogHostEl);
    }

    private unsubscribeDebugLogs(): void {
        if (this.debugLogUnsubscribe) {
            this.debugLogUnsubscribe();
            this.debugLogUnsubscribe = null;
        }
        if (this.debugLogScheduler) {
            this.debugLogScheduler.cancel();
            this.debugLogScheduler = null;
        }
    }

    private renderDebugLogsSection(hostEl: HTMLElement): void {
        this.unsubscribeDebugLogs();
        hostEl.empty();

        const debugEnabled = Boolean(this.plugin.settings.debug);
        if (!debugEnabled) {
            if (hasErrorOrWarningLogs()) {
                new Setting(hostEl)
                    .setName('Captured warnings or errors')
                    .setDesc(
                        'Map View recorded warnings or errors even while verbose debug logging is off.',
                    )
                    .addButton((btn) => {
                        btn.setButtonText('View debug logs').onClick(() => {
                            new DebugLogModal(this.app, this.plugin).open();
                        });
                    });
            }
            return;
        }

        const panelEl = hostEl.createDiv({ cls: 'mv-debug-log-panel' });
        const headerEl = panelEl.createDiv({ cls: 'mv-debug-panel-header' });
        const titleEl = headerEl.createDiv({ cls: 'mv-debug-panel-title' });
        titleEl.textContent = 'Debug logs viewer';
        const countEl = headerEl.createSpan({ cls: 'mv-debug-count-badge' });

        const envPreEl = panelEl.createEl('pre', { cls: 'mv-debug-env-pre' });
        const refreshEnv = () => {
            envPreEl.textContent = buildEnvironmentDiagnostics(
                this.app,
                this.plugin,
            );
        };
        refreshEnv();

        const actionsEl = panelEl.createDiv({ cls: 'mv-debug-panel-actions' });

        const openModalBtn = actionsEl.createEl('button', {
            cls: 'mod-cta mv-debug-action-btn',
            attr: { type: 'button' },
        });
        openModalBtn.textContent = 'Open fullscreen log viewer';
        openModalBtn.addEventListener('click', () => {
            new DebugLogModal(this.app, this.plugin).open();
        });

        const copyBtn = actionsEl.createEl('button', {
            cls: 'mv-debug-action-btn',
            attr: { type: 'button' },
        });
        copyBtn.textContent = 'Copy logs';
        copyBtn.addEventListener('click', () => {
            void (async () => {
                const envSummary = buildEnvironmentDiagnostics(
                    this.app,
                    this.plugin,
                );
                const ok = await copyTextToClipboard(
                    formatDebugLogsAsText(envSummary, 'all'),
                    this.containerEl.doc,
                );
                if (ok) {
                    new Notice('Copied Map View debug logs to clipboard.');
                } else {
                    new Notice(
                        'Could not access clipboard. Open the fullscreen viewer to copy logs manually.',
                    );
                }
            })();
        });

        const clearBtn = actionsEl.createEl('button', {
            cls: 'mv-debug-action-btn',
            attr: { type: 'button' },
        });
        clearBtn.textContent = 'Clear';
        clearBtn.addEventListener('click', () => {
            clearDebugLogs();
            new Notice('Debug logs cleared.');
        });

        const viewerEl = panelEl.createDiv({
            cls: 'mv-debug-log-viewer mv-debug-log-viewer-inline',
        });

        let wasConnected = viewerEl.isConnected;
        const renderInlinePreview = (isInitial: boolean) => {
            if (viewerEl.isConnected) {
                wasConnected = true;
            } else if (wasConnected) {
                this.unsubscribeDebugLogs();
                return;
            }
            const allLogs = getDebugLogs('all');
            countEl.textContent = `${allLogs.length} entries`;
            refreshEnv();
            renderDebugLogEntries(viewerEl, allLogs, {
                maxEntries: 80,
                isInitial,
            });
        };

        renderInlinePreview(true);
        this.debugLogScheduler = createCoalescedScheduler(() => {
            renderInlinePreview(false);
        });
        this.debugLogUnsubscribe = subscribeDebugLogs(() => {
            this.debugLogScheduler?.schedule();
        });
    }

    /**
     * Triggered when the settings tab closes. Unsubscribes any live debug log
     * listener and refreshes an open Map View if any map-affecting setting
     * (such as tile sources, zoom limits, or cluster previews) was modified
     * during the session.
     */
    hide() {
        this.unsubscribeDebugLogs();
        if (this.reloadGeoJsonOnHide) {
            this.reloadGeoJsonOnHide = false;
            this.refreshPluginOnHide = false;
            void this.plugin.reloadGeoJsonLayers();
            return;
        }
        if (this.refreshPluginOnHide) {
            this.refreshPluginOnHide = false;
            const mapView = this.findMapView();
            if (mapView) void mapView.mapContainer.refreshMap();
        }
    }

    /**
     * Finds the first open Map View leaf in the workspace.
     *
     * @returns First open `BaseMapView` instance, or `null` if no Map View leaf is currently open.
     */
    findMapView() {
        const mapViews = this.app.workspace.getLeavesOfType(
            consts.MAP_VIEW_NAME,
        );
        for (const leaf of mapViews) {
            if (leaf.view) return leaf.view as BaseMapView;
        }
        return null;
    }

    /**
     * Re-renders the editable list of tile map sources inside `containerEl`,
     * supporting raster XYZ servers, online FOSS vector styles, hybrid raster +
     * vector labels, and 100% offline PMTiles archives.
     *
     * Clamps edited `maxZoom` values to `[0, MAX_ZOOM]`, marks
     * `refreshPluginOnHide`, and hides the Delete button for built-in preset
     * sources (`setting.preset === true`).
     *
     * @param containerEl Container element cleared and repopulated with tile source rows.
     */
    refreshMapSourceSettings(containerEl: HTMLElement) {
        containerEl.empty();
        for (const setting of this.plugin.settings.mapSources) {
            const card = containerEl.createDiv('mv-map-source-card');
            const sourceType = getMapSourceType(setting);

            const row1 = new Setting(card)
                .addText((component) => {
                    component
                        .setPlaceholder('Name')
                        .setValue(setting.name)
                        .onChange(async (value: string) => {
                            setting.name = value;
                            this.refreshPluginOnHide = true;
                            await this.plugin.saveSettings();
                        })
                        .inputEl.addClass('mv-setting-input-medium');
                })
                .addDropdown((component) => {
                    component
                        .addOption('raster', 'Raster XYZ')
                        .addOption('vector-style', 'Vector Style')
                        .addOption('pmtiles', 'Offline PMTiles')
                        .setValue(sourceType)
                        .onChange(async (value: string) => {
                            const nextType = value as MapSourceType;
                            setting.type = nextType;
                            if (nextType === 'pmtiles') {
                                setting.offlineOnly = true;
                                setting.vectorFlavor ??= 'light';
                            } else {
                                setting.offlineOnly = false;
                            }
                            this.refreshPluginOnHide = true;
                            await this.plugin.saveSettings();
                            this.refreshMapSourceSettings(containerEl);
                        });
                })
                .addDropdown((component) => {
                    component
                        .addOption('light', 'Light')
                        .addOption('dark', 'Dark')
                        .addOption('topo', 'Topo')
                        .addOption('height', 'Height')
                        .addOption('satellite', 'Satellite')
                        .setValue(inferStyleCategory(setting))
                        .onChange(async (value: string) => {
                            setting.styleCategory = value as MapStyleCategory;
                            this.refreshPluginOnHide = true;
                            await this.plugin.saveSettings();
                        });
                })
                .addText((component) => {
                    component
                        .setPlaceholder('Max Zoom')
                        .setValue(
                            (
                                setting.maxZoom ?? DEFAULT_MAX_TILE_ZOOM
                            ).toString(),
                        )
                        .onChange(async (value: string) => {
                            let zoom = parseInt(value, 10);
                            if (!Number.isNaN(zoom)) {
                                zoom = Math.min(Math.max(0, zoom), MAX_ZOOM);
                                setting.maxZoom = zoom;
                                this.refreshPluginOnHide = true;
                                await this.plugin.saveSettings();
                            }
                        })
                        .inputEl.addClass('mv-setting-input-short');
                });
            if (!setting.preset) {
                row1.addButton((component) =>
                    component.setButtonText('Delete').onClick(async () => {
                        this.plugin.settings.mapSources.remove(setting);
                        this.refreshPluginOnHide = true;
                        await this.plugin.saveSettings();
                        this.refreshMapSourceSettings(containerEl);
                    }),
                );
            }
            row1.settingEl.addClass('mv-setting-compact');

            const lightPlaceholder =
                sourceType === 'pmtiles'
                    ? 'Path: ~/Maps/region.pmtiles or opfs://region.pmtiles'
                    : sourceType === 'vector-style'
                      ? 'Style JSON URL (e.g. https://tiles.openfreemap.org/styles/bright)'
                      : 'URL (light/default)';

            const row2 = new Setting(card).addText((component) => {
                component
                    .setPlaceholder(lightPlaceholder)
                    .setValue(setting.urlLight ?? '')
                    .onChange(async (value: string) => {
                        setting.urlLight = value;
                        this.refreshPluginOnHide = true;
                        await this.plugin.saveSettings();
                    });
            });

            if (sourceType !== 'pmtiles') {
                row2.addText((component) => {
                    component
                        .setPlaceholder('URL (dark) (opt.)')
                        .setValue(setting.urlDark ?? '')
                        .onChange(async (value: string) => {
                            setting.urlDark = value;
                            this.refreshPluginOnHide = true;
                            await this.plugin.saveSettings();
                        })
                        .inputEl.addClass('mv-setting-input-medium');
                });
            }
            row2.settingEl.addClass('mv-setting-compact');

            if (sourceType === 'pmtiles') {
                const row3 = new Setting(card)
                    .setName('Offline PMTiles options')
                    .setDesc(
                        'Protomaps flavor, optional local PBF glyphs dir (leave empty for TinySDF), and offline-only firewall (always on for local files).',
                    )
                    .addDropdown((component) => {
                        component
                            .addOption('light', 'Flavor: Light')
                            .addOption('dark', 'Flavor: Dark')
                            .addOption('grayscale', 'Flavor: Grayscale')
                            .addOption('white', 'Flavor: White')
                            .addOption('black', 'Flavor: Black')
                            .setValue(setting.vectorFlavor ?? 'light')
                            .onChange(async (value: string) => {
                                setting.vectorFlavor = value as ProtomapsFlavor;
                                this.refreshPluginOnHide = true;
                                await this.plugin.saveSettings();
                            });
                    })
                    .addText((component) => {
                        component
                            .setPlaceholder(
                                'Local glyphs dir (empty = TinySDF)',
                            )
                            .setValue(setting.localGlyphsPath ?? '')
                            .onChange(async (value: string) => {
                                setting.localGlyphsPath = value.trim();
                                this.refreshPluginOnHide = true;
                                await this.plugin.saveSettings();
                            })
                            .inputEl.addClass('mv-setting-input-medium');
                    })
                    .addToggle((toggle) => {
                        toggle
                            .setTooltip(
                                'Offline-only firewall: block all outbound remote requests',
                            )
                            .setValue(setting.offlineOnly ?? true)
                            .onChange(async (val) => {
                                setting.offlineOnly = val;
                                this.refreshPluginOnHide = true;
                                await this.plugin.saveSettings();
                            });
                    });
                row3.settingEl.addClass('mv-setting-compact');
            } else if (sourceType === 'raster') {
                const row3 = new Setting(card)
                    .setName('Hybrid vector labels (opt.)')
                    .addText((component) => {
                        component
                            .setPlaceholder(
                                'Optional FOSS vector style URL for labels',
                            )
                            .setValue(setting.hybridLabelStyleUrl ?? '')
                            .onChange(async (value: string) => {
                                setting.hybridLabelStyleUrl = value.trim();
                                this.refreshPluginOnHide = true;
                                await this.plugin.saveSettings();
                            });
                    });
                row3.settingEl.addClass('mv-setting-compact');
            }
        }
    }

    /**
     * Populates `containerEl` with all `.pmtiles` archives currently cached in
     * device-local OPFS storage, providing buttons to add each archive as a map
     * source or delete it from device storage.
     *
     * @param containerEl Host element cleared and repopulated with OPFS archive rows.
     * @param mapSourcesDiv Map sources list container refreshed when adding a basemap entry.
     * @returns Promise resolving after the OPFS listing finishes rendering.
     */
    async refreshOpfsPmtilesList(
        containerEl: HTMLElement,
        mapSourcesDiv: HTMLElement,
    ): Promise<void> {
        containerEl.empty();
        if (!isOpfsSupported()) {
            return;
        }
        try {
            const entries = await listOpfsPmtiles();
            if (entries.length === 0) {
                containerEl.createDiv({
                    cls: 'mv-opfs-empty',
                    text: 'No .pmtiles archives imported into device OPFS storage yet.',
                });
                return;
            }
            for (const entry of entries) {
                const sizeMb = (entry.sizeBytes / (1024 * 1024)).toFixed(1);
                const row = new Setting(containerEl)
                    .setName(entry.name)
                    .setDesc(`${entry.uri} (${sizeMb} MB)`)
                    .addButton((btn) => {
                        btn.setButtonText('Add as basemap').onClick(
                            async () => {
                                const already =
                                    this.plugin.settings.mapSources.some(
                                        (s) => s.urlLight === entry.uri,
                                    );
                                if (already) {
                                    new Notice(
                                        `"${entry.name}" is already in Map Sources.`,
                                    );
                                    return;
                                }
                                this.plugin.settings.mapSources.push({
                                    name: `${entry.name.replace(/\.pmtiles$/i, '')} (Offline OPFS)`,
                                    type: 'pmtiles',
                                    styleCategory: 'light',
                                    urlLight: entry.uri,
                                    vectorFlavor: 'light',
                                    offlineOnly: true,
                                    maxZoom: 19,
                                    currentMode: 'auto',
                                });
                                await this.plugin.saveSettings();
                                this.refreshMapSourceSettings(mapSourcesDiv);
                                this.refreshPluginOnHide = true;
                                new Notice(
                                    `Added "${entry.name}" to Map Sources.`,
                                );
                            },
                        );
                    })
                    .addButton((btn) => {
                        btn.setButtonText('Delete').onClick(async () => {
                            await deleteOpfsPmtiles(entry.name);
                            this.refreshPluginOnHide = true;
                            this.plugin.refreshAllMapViews();
                            await this.refreshOpfsPmtilesList(
                                containerEl,
                                mapSourcesDiv,
                            );
                            const referenced =
                                this.plugin.settings.mapSources.some(
                                    (s) => s.urlLight === entry.uri,
                                );
                            new Notice(
                                referenced
                                    ? `Deleted "${entry.name}" from device storage. Note: a Map Source still references ${entry.uri} — remove or update it in Map Sources.`
                                    : `Deleted "${entry.name}" from device storage.`,
                                referenced ? 7000 : 4000,
                            );
                        });
                        btn.buttonEl.addClass('mod-warning');
                    });
                row.settingEl.addClass('mv-setting-compact');
            }
        } catch (err) {
            containerEl.createDiv({
                cls: 'mv-opfs-empty',
                text: `Unable to read OPFS storage: ${err instanceof Error ? err.message : String(err)}`,
            });
        }
    }

    /**
     * Re-renders the editable list of custom "Open In" external URL templates
     * inside `containerEl`.
     *
     * @param containerEl Container element cleared and repopulated with "Open In" action rows.
     */
    refreshOpenInSettings(containerEl: HTMLElement) {
        containerEl.empty();
        for (const setting of this.plugin.settings.openIn) {
            const controls = new Setting(containerEl)
                .addText((component) => {
                    component
                        .setPlaceholder('Name')
                        .setValue(setting.name)
                        .onChange(async (value: string) => {
                            setting.name = value;
                            await this.plugin.saveSettings();
                        });
                })
                .addText((component) => {
                    component
                        .setPlaceholder('URL template')
                        .setValue(setting.urlPattern)
                        .onChange(async (value: string) => {
                            setting.urlPattern = value;
                            await this.plugin.saveSettings();
                        });
                })
                .addButton((component) =>
                    component.setButtonText('Delete').onClick(async () => {
                        this.plugin.settings.openIn.remove(setting);
                        await this.plugin.saveSettings();
                        this.refreshOpenInSettings(containerEl);
                    }),
                );
            controls.settingEl.addClass('mv-setting-compact');
        }
    }

    /**
     * Re-renders the editable list of URL parsing rules inside `containerEl`.
     * Automatically appends any missing default rules from
     * `DEFAULT_SETTINGS.urlParsingRules` (persisting settings if updated),
     * toggles secondary content-parsing controls for `'fetch'` rules, and
     * prevents deletion of preset rules (`setting.preset === true`).
     *
     * @param containerEl Container element cleared and repopulated with URL parsing rule editors.
     */
    refreshUrlParsingRules(containerEl: HTMLElement) {
        containerEl.empty();
        const parsingRules = this.plugin.settings.urlParsingRules;
        let rulesUpdated = false;
        // Make sure that the default settings are included. That's because I'll want to add more parsing
        // rules in the future, and I want existing users to receive them
        for (const defaultSetting of DEFAULT_SETTINGS.urlParsingRules)
            if (
                parsingRules.findIndex(
                    (rule) => rule.name === defaultSetting.name,
                ) === -1
            ) {
                parsingRules.push(defaultSetting);
                rulesUpdated = true;
            }
        if (rulesUpdated) void this.plugin.saveSettings();
        for (const setting of parsingRules) {
            const parsingRuleDiv = containerEl.createDiv('parsing-rule');
            const line1 = parsingRuleDiv.createDiv('parsing-rule-line-1');
            let line2: HTMLDivElement = null;
            const adjustToRuleType = (ruleType: UrlParsingRuleType) => {
                text.setPlaceholder(
                    ruleType === 'fetch'
                        ? 'Regex with 1 capture group'
                        : 'Regex with 2 capture groups',
                );
                if (line2) line2.toggleClass('mv-hidden', ruleType !== 'fetch');
            };
            const controls = new Setting(line1).addText((component) => {
                component
                    .setPlaceholder('Name')
                    .setValue(setting.name)
                    .onChange(async (value: string) => {
                        setting.name = value;
                        await this.plugin.saveSettings();
                    });
            });
            const text = new TextComponent(controls.controlEl);
            text.setValue(setting.regExp).onChange(async (value: string) => {
                setting.regExp = value;
                await this.plugin.saveSettings();
            });
            controls.addDropdown((component) =>
                component
                    .addOption('latLng', '(lat)(lng)')
                    .addOption('lngLat', '(lng)(lat)')
                    .addOption('fetch', 'fetch')
                    .setValue(setting.ruleType ?? 'latLng')
                    .onChange(async (value: UrlParsingRuleType) => {
                        setting.ruleType = value;
                        adjustToRuleType(value);
                        await this.plugin.saveSettings();
                    })
                    .selectEl.addClass('url-rule-dropdown'),
            );
            controls.settingEl.addClass('mv-setting-flush');
            if (!setting.preset)
                controls.addButton((component) =>
                    component.setButtonText('Delete').onClick(async () => {
                        this.plugin.settings.urlParsingRules.remove(setting);
                        await this.plugin.saveSettings();
                        this.refreshUrlParsingRules(containerEl);
                    }),
                );
            line2 = parsingRuleDiv.createDiv('parsing-rule-line-2');
            adjustToRuleType(setting.ruleType);
            const contentLabel = line2.createEl('label');
            contentLabel.setText('Content parsing expression:');
            contentLabel.addClass('mv-setting-inline-label');
            new TextComponent(line2)
                .setPlaceholder('Regex with 1-2 capture groups')
                .setValue(setting.contentParsingRegExp)
                .onChange(async (value) => {
                    setting.contentParsingRegExp = value;
                    await this.plugin.saveSettings();
                });
            new DropdownComponent(line2)
                .addOption('latLng', '(lat)(lng)')
                .addOption('lngLat', '(lng)(lat)')
                .addOption('googlePlace', '(google-place)')
                .setValue(setting.contentType ?? 'latLng')
                .onChange(async (value) => {
                    setting.contentType = value as UrlParsingContentType;
                    await this.plugin.saveSettings();
                });
        }
    }
}
