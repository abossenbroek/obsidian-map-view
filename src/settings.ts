/**
 * @module settings
 *
 * Persistent plugin settings schema, default configuration, tile URL helpers,
 * and forward-migration routines for Map View.
 * Covers tile source configuration (including hostname-exact CartoDB detection,
 * index-preserving in-place CartoDB migration, and tile subdomain derivation),
 * display rules, URL parsing rules, offline caching, routing, and quick GPS/thumb
 * pin-drop preferences.
 */
import { Notice, type SplitDirection } from 'obsidian';
import * as consts from 'src/consts';
import { GeoLatLng } from 'src/geo/latLng';
import type { VectorPathStyle } from 'src/geo/pathStyle';
import type MapViewPlugin from 'src/main';
import { type LegacyMapState, type MapState, mergeStates } from 'src/mapState';

/**
 * Deprecated pre-v3 pane-opening modes migrated by `convertLegacyOpenBehavior`.
 */
export type LegacyOpenBehavior = 'samePane' | 'secondPane' | 'alwaysNew';

/**
 * Strategy controlling which Obsidian pane or tab receives an opened note or Map View.
 */
export type OpenBehavior =
    | 'replaceCurrent'
    | 'dedicatedPane'
    | 'alwaysNewPane'
    | 'dedicatedTab'
    | 'alwaysNewTab'
    | 'lastUsed';

/**
 * Policy controlling when an inline geolink's label is included in marker hover popups.
 */
export type LinkNamePopupBehavior = 'never' | 'always' | 'mobileOnly';

/**
 * Complete persisted configuration schema for the Map View plugin (`data.json`).
 */
export type PluginSettings = {
    /** Baseline `MapState` applied when opening a map without an explicit state or preset. */
    defaultState: MapState;
    // Since the plugin evolves with time, we assume saved states to be partial, i.e. they may not include
    // all the fields of a full map state.
    /** User-saved preset map states; completed against `DEFAULT_SETTINGS.defaultState` on load. */
    savedStates: Partial<MapState[]>;
    /** Ordered list of marker/path/badge styling rules evaluated sequentially from the default rule. */
    displayRules: DisplayRule[];
    /** Target zoom level when jumping from a note to the map, and upper zoom bound for `autoZoom`. */
    zoomOnGoFromNote: number;
    /** Configured tile servers indexed by `MapState.chosenMapSource`. */
    mapSources: TileSource[];
    /** YAML front-matter property name parsed as a note's primary geolocation (default `'location'`). */
    frontMatterKey: string;
    /** Preferred tile theme mode (`'auto'`, `'light'`, or `'dark'`). */
    chosenMapMode?: MapLightDark;
    /** Whether the map automatically zooms and pans to fit query or follow-active-note results. */
    autoZoom: boolean;
    /** Whether expanding one control panel section collapses the others. */
    onlyOneExpanded: boolean;
    /** Whether the map renderer may interpolate tiles beyond the active source's `maxZoom`. */
    letZoomBeyondMax: boolean;
    markerClickBehavior: OpenBehavior;
    markerCtrlClickBehavior: OpenBehavior;
    markerMiddleClickBehavior: OpenBehavior;
    openMapBehavior: OpenBehavior;
    openMapCtrlClickBehavior: OpenBehavior;
    openMapMiddleClickBehavior: OpenBehavior;
    newPaneSplitDirection: SplitDirection;
    /** Filename template supporting `{{date:...}}` and `{{query}}` placeholders for notes created from the map. */
    newNoteNameFormat: string;
    newNotePath: string;
    newNoteTemplate: string;
    showNoteNamePopup: boolean;
    showLinkNameInPopup: LinkNamePopupBehavior;
    showNativeObsidianHoverPopup: boolean;
    showNotePreview: boolean;
    showClusterPreview: boolean;
    debug: boolean;
    /** External map URL templates shown in "Open in ..." context menus. */
    openIn: OpenInSettings[];
    /** Regex rules for extracting coordinates from pasted or inline map URLs. */
    urlParsingRules: UrlParsingRule[];
    mapControlsSections: MapControlsSections;
    mapControlsMinimized: boolean;
    /** Maximum marker cluster radius in pixels (`0` disables clustering). */
    maxClusterRadiusPixels: number;
    /** Active geocoding backend (`'osm'` Nominatim or `'google'`). */
    searchProvider: 'osm' | 'google';
    /** Contact email required by OpenStreetMap Nominatim usage policy. */
    osmUser: string;
    /** Debounce delay in milliseconds before firing geocoding queries while typing. */
    searchDelayMs: number;
    geocodingApiKey: string;
    /** Whether Google searches use the Google Places API (New) instead of legacy Geocoding. */
    useGooglePlacesNew2025: boolean;
    /** Comma-separated Google Places API field mask entries exposed to note templates. */
    googlePlacesDataFields: string;
    saveHistory: boolean;
    /** Query template for Follow Active Note where `$PATH$` is replaced with the active file path. */
    queryForFollowActiveNote: string;
    supportRealTimeGeolocation: boolean;
    autoAddLocationIfEmptyProperty: boolean;
    /** Path substring excluded from mobile empty-property location auto-fill (e.g. `'template'`). */
    autoAddLocationExclude: string;
    fixFrontMatterOnPaste: boolean;
    /** Optional vault tag that marks notes containing inline geolocations without requiring `locations:` YAML. */
    tagForGeolocationNotes: string;
    handleGeolinksInNotes: boolean;
    handlePathEmbeds: boolean;
    showGeolinkPreview: boolean;
    zoomOnGeolinkPreview: number;
    handleGeolinkContextMenu: boolean;
    /** External routing URL template using `{x0},{y0}` (origin) and `{x1},{y1}` (destination). */
    routingUrl: string;
    routingGraphHopperApiKey: string;
    /** Comma-separated GraphHopper routing profile names (e.g. `'foot, bike, car'`). */
    routingGraphHopperProfiles: string;
    /** Extra JSON parameters merged into GraphHopper routing POST payloads. */
    routingGraphHopperExtra: Record<string, unknown>;
    /** Whether all viewed map tiles are automatically persisted into offline storage. */
    cacheAllTiles: boolean;
    /** Maximum cached tile age in months before startup auto-purge (`0` disables age purging). */
    offlineMaxTileAgeMonths: number;
    /** Maximum offline tile cache size in gigabytes before startup auto-purge (`0` disables size purging). */
    offlineMaxStorageGb: number;
    loadLayersAhead: boolean;
    handleGeoJsonCodeBlocks: boolean;
    /** Vault folder or path patterns skipped when loading GeoJSON/GPX/KML/TCX layers (default `[]`). */
    excludedGeoJsonPaths: string[];
    /** One-shot migration guard indicating legacy CartoDB tile sources have already been migrated. */
    migratedFromCarto?: boolean;
    /** One-shot migration guard indicating built-in FOSS vector and 5-style presets have been appended. */
    vectorPresetsMigrated?: boolean;
    /** Whether to render a one-tap GPS pin-drop button in note view headers. */
    showNotePinDropButton?: boolean;
    /** Default auto-generated label style for quick GPS/thumb pins (`'time'`, `'sequential'`, or `'empty'`). */
    quickPinLabelFormat?: 'time' | 'sequential' | 'empty';
    /** Whether quick-dropped pins are formatted as Markdown list bullets. */
    quickPinAsBullet?: boolean;
    /** Whether to render a map-scale GPS accuracy circle around dropped pins. */
    showGpsAccuracyCircle?: boolean;
    /** User-configured quick-tag suggestions prioritized inside the pin-drop bottom sheet. */
    pinDropQuickTags?: string[];
    /** Automatically detect a leading emoji in inline `[🏨 Name](geo:...)` pin labels (default `true`). */
    autoEmojiFromPinLabel?: boolean;
    /** Default Google-Maps-style WebGL rendering shape for emoji pins (`'emoji-pin'` or `'emoji'`, default `'emoji-pin'`). */
    defaultEmojiPinStyle?: 'emoji-pin' | 'emoji';
    /** Optional frontmatter keys surfaced as compact metadata chips in marker hover popups. */
    popupFrontmatterKeys?: string[];
};

/**
 * Marker icon styling properties forwarded to the pin/sprite renderer and Font Awesome icon lookup.
 */
export type IconDetails = {
    prefix?: string;
    icon?: string;
    markerColor?: string;
    iconColor?: string;
    shape?: string;
    opacity?: number;
    extraClasses?: string;
    iconRotate?: number;
    number?: string;
    svg?: boolean;
    [key: string]: unknown;
};

/**
 * Legacy settings properties retained solely for one-time startup migration
 * from older Map View versions.
 */
export type DepracatedFields = {
    markerIcons?: Record<string, IconDetails>;
    markerIconRules?: MarkerIconRule[];
    tilesUrl?: string;
    chosenMapSource?: number;
    defaultMapCenter?: GeoLatLng;
    defaultZoom?: number;
    defaultTags?: string[];
    snippetLines?: number;
    useGooglePlaces?: boolean;
};

/**
 * Tile rendering color scheme preference: follow Obsidian theme (`'auto'`),
 * force light tiles (`'light'`), or force dark tiles/inversion (`'dark'`).
 */
export type MapLightDark = 'auto' | 'light' | 'dark';

/**
 * Basemap backend renderer type. Defaults to `'raster'` when omitted so existing
 * `data.json` files and `chosenMapSource` embeds stay 100% backwards-compatible.
 */
export type MapSourceType = 'raster' | 'vector-style' | 'pmtiles';

/**
 * High-level cartographic style category surfaced in the quick-switcher UI.
 */
export type MapStyleCategory =
    | 'light'
    | 'dark'
    | 'topo'
    | 'height'
    | 'satellite';

/**
 * Built-in `@protomaps/basemaps` visual flavor used when rendering offline `.pmtiles` archives.
 */
export type ProtomapsFlavor =
    | 'light'
    | 'dark'
    | 'grayscale'
    | 'white'
    | 'black';

/**
 * Configuration entry for a raster tile layer, MapLibre FOSS vector style URL,
 * hybrid raster + vector labels basemap, or 100% offline PMTiles vector archive.
 */
export type TileSource = {
    /** Display label shown in the map source switcher. */
    name: string;
    /** Basemap backend type (`'raster'`, `'vector-style'`, or `'pmtiles'`). Defaults to `'raster'`. */
    type?: MapSourceType;
    /** First-class basemap category used by the quick-switcher (`light`, `dark`, `topo`, `height`, `satellite`). */
    styleCategory?: MapStyleCategory;
    /**
     * Primary (light/default) tile source location:
     * - `'raster'`: XYZ/TMS tile URL template supporting `{z}`, `{x}`, `{y}`, and optional `{s}`.
     * - `'vector-style'`: MapLibre v8 style JSON URL (e.g. `https://tiles.openfreemap.org/styles/bright`).
     * - `'pmtiles'`: Local vault path, desktop path (e.g. `~/Maps/highveld.pmtiles`), or `opfs://<file>.pmtiles`.
     */
    urlLight: string;
    /** Optional dark-mode URL (raster tile template or MapLibre vector style JSON URL). */
    urlDark?: string;
    /** Protomaps visual flavor used for `'pmtiles'` sources (`'light'`, `'dark'`, `'grayscale'`, `'white'`, `'black'`). */
    vectorFlavor?: ProtomapsFlavor;
    /** When `true` (always enforced for local `'pmtiles'` sources), blocks all outbound `http(s)://` requests. */
    offlineOnly?: boolean;
    /** Optional local directory path containing PBF glyph ranges (`{fontstack}/{range}.pbf`); omit to use local TinySDF. */
    localGlyphsPath?: string;
    /** Optional transparent FOSS vector style URL rendered as a road/place-label overlay atop raster imagery (e.g. Satellite or Terrain Relief). */
    hybridLabelStyleUrl?: string;
    /** Preferred label language code for `@protomaps/basemaps` (defaults to `'en'`). */
    labelLang?: string;
    /** Per-source theme mode override. */
    currentMode?: MapLightDark;
    /** When `true`, marks a built-in preset source that cannot be deleted in Settings. */
    preset?: boolean;
    /** Suppresses tile loading error notifications when `true`. */
    ignoreErrors?: boolean;
    /** Native maximum tile zoom level supported by the tile server or vector archive. */
    maxZoom?: number;
};

/**
 * Built-in FOSS vector, terrain relief, and hybrid satellite basemap presets
 * appended after the legacy raster slots (preserving index `0 = OpenStreetMap`).
 *
 * `Light` and `Topo` intentionally omit `urlDark` so all 5 style categories
 * (`Light`, `Dark`, `Topo`, `Height`, `Satellite`) remain visually distinct
 * in both Obsidian Light and Dark themes.
 */
export const FOSS_VECTOR_STYLE_PRESETS: TileSource[] = [
    {
        name: 'OpenFreeMap Bright (Vector Light)',
        type: 'vector-style',
        styleCategory: 'light',
        urlLight: 'https://tiles.openfreemap.org/styles/bright',
        maxZoom: 19,
        currentMode: 'light',
    },
    {
        name: 'OpenFreeMap Dark (Vector Dark)',
        type: 'vector-style',
        styleCategory: 'dark',
        urlLight: 'https://tiles.openfreemap.org/styles/dark',
        urlDark: 'https://tiles.openfreemap.org/styles/dark',
        maxZoom: 19,
        currentMode: 'dark',
    },
    {
        name: 'VersaTiles Eclipse (Vector Dark)',
        type: 'vector-style',
        styleCategory: 'dark',
        urlLight:
            'https://tiles.versatiles.org/assets/styles/eclipse/style.json',
        urlDark:
            'https://tiles.versatiles.org/assets/styles/eclipse/style.json',
        maxZoom: 19,
        currentMode: 'dark',
    },
    {
        name: 'OpenFreeMap Liberty (Vector Topo)',
        type: 'vector-style',
        styleCategory: 'topo',
        urlLight: 'https://tiles.openfreemap.org/styles/liberty',
        maxZoom: 19,
        currentMode: 'light',
    },
    {
        name: 'Terrain Relief (Esri Hillshade + FOSS Labels)',
        type: 'raster',
        styleCategory: 'height',
        urlLight:
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}',
        hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
        maxZoom: 13,
        currentMode: 'auto',
    },
    {
        name: 'Satellite Imagery (Esri + FOSS Labels)',
        type: 'raster',
        styleCategory: 'satellite',
        urlLight:
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
        maxZoom: 19,
        currentMode: 'auto',
    },
];

/**
 * Definition of a custom "Open in ..." external map action using `{x}`, `{y}`,
 * and optional `{name}` placeholders.
 */
export type OpenInSettings = {
    name: string;
    urlPattern: string;
};

/**
 * Extraction mode for a `UrlParsingRule`: direct `(lat, lng)` groups,
 * reversed `(lng, lat)` groups, or HTTP `'fetch'` followed by secondary parsing.
 */
export type UrlParsingRuleType = 'latLng' | 'lngLat' | 'fetch';

/**
 * Format of the secondary capture group(s) extracted from fetched page content
 * when a `UrlParsingRule` uses `ruleType: 'fetch'`.
 */
export type UrlParsingContentType = 'latLng' | 'lngLat' | 'googlePlace';

/**
 * Regex-based rule that converts a mapping service URL or coordinate string
 * into geographic coordinates.
 */
export type UrlParsingRule = {
    name: string;
    /** Primary regex source string (2 capture groups for `latLng`/`lngLat`, or 1 URL capture group for `fetch`). */
    regExp: string;
    ruleType: UrlParsingRuleType;
    /** Secondary regex source applied to fetched response body when `ruleType === 'fetch'`. */
    contentParsingRegExp?: string;
    contentType?: UrlParsingContentType;
    /** When `true`, marks a built-in rule that cannot be deleted in Settings. */
    preset: boolean;
};

/**
 * Deprecated `UrlParsingRule` shape using `order` prior to migration by `convertUrlParsingRules1`.
 */
export type LegacyUrlParsingRule = UrlParsingRule & {
    order: 'latFirst' | 'lngFirst';
};

/**
 * Expanded/collapsed visibility flags for each accordion section of the Map View control panel.
 */
export type MapControlsSections = {
    filtersDisplayed: boolean;
    viewDisplayed: boolean;
    layersDisplayed?: boolean;
    linksDisplayed: boolean;
    presetsDisplayed: boolean;
    editDisplayed: boolean;
};

/**
 * Deprecated tag-only icon rule migrated into `DisplayRule` by `convertMarkerIconRulesToDisplayRules`.
 */
export type MarkerIconRule = {
    ruleName: string;
    preset: boolean;
    iconDetails: IconDetails;
};

/**
 * Visual badge and CSS filter overlay options applied to matched markers.
 */
export type IconBadgeOptions = {
    badge?: string;
    textColor?: string;
    backColor?: string;
    cssFilters?: string;
    border?: string;
};

/**
 * Query-driven styling rule overriding marker icons, GeoJSON/GPX path styles,
 * and/or badge overlays for matching map items.
 */
export type DisplayRule = {
    /** Map View filter query matched against markers and paths (empty string for the default preset rule). */
    query: string;
    /** When `true`, denotes the base default rule applied before all custom rules. */
    preset: boolean;
    iconDetails?: IconDetails;
    pathOptions?: VectorPathStyle;
    badgeOptions?: IconBadgeOptions;
};

/**
 * Blank `DisplayRule` skeleton used when initializing new custom display rules in the UI.
 */
export const EMPTY_DISPLAY_RULE: Partial<DisplayRule> = {
    iconDetails: { icon: '', markerColor: '', shape: '', opacity: 1.0 },
    pathOptions: { color: '', weight: 0, opacity: 0 },
    badgeOptions: {
        badge: '',
        textColor: '',
        backColor: '',
        cssFilters: '',
        border: '',
    },
};

/**
 * Factory default `PluginSettings` merged with persisted user configuration on startup.
 */
export const DEFAULT_SETTINGS: PluginSettings = {
    defaultState: {
        name: 'Default',
        mapZoom: 1.0,
        mapCenter: new GeoLatLng(40.44694705960048, -180.70312500000003),
        query: '',
        queryError: false,
        chosenMapSource: 0,
        forceHistorySave: false,
        followActiveNote: false,
        followMyLocation: false,
        embeddedHeight: 300,
        autoFit: false,
        lock: false,
        showLinks: false,
        linkColor: 'red',
        markerLabels: 'off',
        editMode: false,
        hiddenLayers: [],
        layerOpacities: {},
        hideGeoJsonPoints: false,
        showLegend: false,
        showCameraFovs: false,
    },
    savedStates: [],
    displayRules: [
        {
            query: '',
            preset: true,
            iconDetails: {
                prefix: 'fas',
                icon: 'fa-circle',
                markerColor: 'blue',
                opacity: 1.0,
            },
            pathOptions: {
                color: 'blue',
                weight: 5,
                opacity: 0.8,
            },
            badgeOptions: {},
        },
        {
            query: 'tag:#trip',
            preset: false,
            iconDetails: {
                prefix: 'fas',
                icon: 'fa-hiking',
                markerColor: 'green',
            },
        },
        {
            query: 'tag:#trip-water',
            preset: false,
            iconDetails: { prefix: 'fas', markerColor: 'blue' },
        },
        {
            query: 'tag:#dogs',
            preset: false,
            iconDetails: { prefix: 'fas', icon: 'fa-paw' },
        },
    ],
    zoomOnGoFromNote: 15,
    autoZoom: true,
    onlyOneExpanded: true,
    markerClickBehavior: 'replaceCurrent',
    markerCtrlClickBehavior: 'dedicatedPane',
    markerMiddleClickBehavior: 'dedicatedTab',
    openMapBehavior: 'replaceCurrent',
    openMapCtrlClickBehavior: 'dedicatedPane',
    openMapMiddleClickBehavior: 'dedicatedTab',
    newPaneSplitDirection: 'vertical',
    newNoteNameFormat: 'Location added on {{date:YYYY-MM-DD}}T{{date:HH-mm}}',
    newNotePath: '',
    newNoteTemplate: '',
    showNoteNamePopup: true,
    showLinkNameInPopup: 'always',
    showNativeObsidianHoverPopup: false,
    showNotePreview: true,
    showClusterPreview: true,
    debug: false,
    openIn: [
        {
            name: 'Google Maps',
            urlPattern: 'https://maps.google.com/?q={x},{y}',
        },
    ],
    urlParsingRules: [
        {
            name: 'OpenStreetMap Show Address',
            regExp: /https:\/\/www.openstreetmap.org\S*query=([0-9.-]+%2C[0-9.-]+)\S*/
                .source,
            ruleType: 'latLng',
            preset: true,
        },
        {
            name: 'Generic Lat,Lng',
            regExp: /([0-9.-]+),\s*([0-9.-]+)/.source,
            ruleType: 'latLng',
            preset: true,
        },
        {
            name: 'Geolocation Link',
            regExp: /\[.*\]\(geo:([0-9.-]+),([0-9.-]+)\)/.source,
            ruleType: 'latLng',
            preset: true,
        },
    ],
    mapControlsSections: {
        filtersDisplayed: true,
        viewDisplayed: true,
        layersDisplayed: false,
        linksDisplayed: false,
        presetsDisplayed: false,
        editDisplayed: false,
    },
    mapControlsMinimized: false,
    maxClusterRadiusPixels: 25,
    searchProvider: 'osm',
    osmUser: '',
    searchDelayMs: 250,
    geocodingApiKey: '',
    useGooglePlacesNew2025: false,
    googlePlacesDataFields: '',
    mapSources: [
        {
            name: 'OpenStreetMap',
            type: 'raster',
            styleCategory: 'light',
            urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            maxZoom: 19,
            currentMode: 'auto',
            preset: true,
        },
        {
            name: 'OpenTopoMap',
            type: 'raster',
            styleCategory: 'topo',
            urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
            maxZoom: 17,
            currentMode: 'auto',
        },
        {
            name: 'Esri World Topo',
            type: 'raster',
            styleCategory: 'topo',
            urlLight:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}',
            maxZoom: 19,
            currentMode: 'auto',
        },
        {
            name: 'Esri World Imagery',
            type: 'raster',
            styleCategory: 'satellite',
            urlLight:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            maxZoom: 19,
            currentMode: 'auto',
        },
        ...FOSS_VECTOR_STYLE_PRESETS.map((preset) => ({ ...preset })),
    ],
    frontMatterKey: 'location',
    chosenMapMode: 'auto',
    saveHistory: true,
    letZoomBeyondMax: false,
    queryForFollowActiveNote: 'path:"$PATH$"',
    supportRealTimeGeolocation: false,
    autoAddLocationIfEmptyProperty: true,
    autoAddLocationExclude: 'template',
    fixFrontMatterOnPaste: true,
    tagForGeolocationNotes: '',
    handleGeolinksInNotes: true,
    handlePathEmbeds: true,
    showGeolinkPreview: false,
    zoomOnGeolinkPreview: 10,
    handleGeolinkContextMenu: true,
    routingUrl:
        'https://www.google.com/maps/dir/?api=1&origin={x0},{y0}&destination={x1},{y1}',
    routingGraphHopperApiKey: '',
    routingGraphHopperProfiles: 'foot, bike, car',
    routingGraphHopperExtra: {},
    cacheAllTiles: true,
    // 0 means never automatically purge
    offlineMaxTileAgeMonths: 6,
    // 0 means never automatically purge
    offlineMaxStorageGb: 2,
    loadLayersAhead: true,
    handleGeoJsonCodeBlocks: true,
    excludedGeoJsonPaths: [],
    migratedFromCarto: false,
    vectorPresetsMigrated: false,
    showNotePinDropButton: true,
    quickPinLabelFormat: 'time',
    quickPinAsBullet: true,
    showGpsAccuracyCircle: true,
    pinDropQuickTags: [],
    autoEmojiFromPinLabel: true,
    defaultEmojiPinStyle: 'emoji-pin',
    popupFrontmatterKeys: [],
};

/**
 * Migrates the deprecated `markerIcons` key-value map into `markerIconRules`
 * (which is subsequently migrated to `displayRules`) and deletes `markerIcons`.
 *
 * @param settings Settings object potentially containing deprecated `markerIcons`.
 * @returns `true` if `markerIcons` existed and was converted; `false` otherwise.
 */
export function convertLegacyMarkerIcons(
    settings: PluginSettings & DepracatedFields,
): boolean {
    if (settings.markerIcons) {
        settings.markerIconRules = [];
        for (const key in settings.markerIcons) {
            const newRule: MarkerIconRule = {
                ruleName: key,
                preset: key === 'default',
                iconDetails: settings.markerIcons[key],
            };
            settings.markerIconRules.push(newRule);
        }
        delete settings.markerIcons;
        return true;
    }
    return false;
}

/**
 * Migrates a deprecated single `tilesUrl` string into a one-element
 * `mapSources` array and clears `tilesUrl`.
 *
 * @param settings Settings object potentially containing deprecated `tilesUrl`.
 * @returns `true` if `tilesUrl` existed and was converted; `false` otherwise.
 */
export function convertLegacyTilesUrl(
    settings: PluginSettings & DepracatedFields,
): boolean {
    if (settings.tilesUrl) {
        settings.mapSources = [
            {
                name: 'Default',
                urlLight: settings.tilesUrl,
                maxZoom: consts.DEFAULT_MAX_TILE_ZOOM,
            },
        ];
        settings.tilesUrl = null;
        return true;
    }
    return false;
}

/**
 * Migrates deprecated top-level default state fields (`defaultTags`,
 * `defaultZoom`, `defaultMapCenter`, `chosenMapSource`) into
 * `settings.defaultState` and nulls out the legacy fields.
 *
 * @param settings Settings object potentially containing top-level legacy state fields.
 * @returns `true` if any legacy default state field was present and migrated; `false` otherwise.
 */
export function convertLegacyDefaultState(
    settings: PluginSettings & DepracatedFields,
): boolean {
    if (
        settings.defaultTags ||
        settings.defaultZoom ||
        settings.defaultMapCenter ||
        settings.chosenMapSource
    ) {
        settings.defaultState = mergeStates(DEFAULT_SETTINGS.defaultState, {
            name: 'Default',
            mapZoom:
                settings.defaultZoom || DEFAULT_SETTINGS.defaultState.mapZoom,
            mapCenter:
                settings.defaultMapCenter ||
                DEFAULT_SETTINGS.defaultState.mapCenter,
            query:
                settings.defaultTags.join(' OR ') ||
                DEFAULT_SETTINGS.defaultState.query,
            chosenMapSource:
                settings.chosenMapSource ??
                DEFAULT_SETTINGS.defaultState.chosenMapSource,
        });
        settings.defaultTags =
            settings.defaultZoom =
            settings.defaultMapCenter =
            settings.chosenMapSource =
                null;
        return true;
    }
    return false;
}

/**
 * Returns the effective {@link MapSourceType} for `source`, defaulting omitted
 * `type` fields to `'raster'` for full backwards-compatibility.
 *
 * @param source Candidate tile source configuration, or `null`/`undefined`.
 * @returns `'raster'`, `'vector-style'`, or `'pmtiles'`.
 */
export function getMapSourceType(source?: TileSource | null): MapSourceType {
    const t = source?.type;
    if (t === 'vector-style' || t === 'pmtiles' || t === 'raster') {
        return t;
    }
    return 'raster';
}

/**
 * Checks whether `source` should be rendered as a MapLibre GL vector basemap
 * rather than a pure raster XYZ tile source.
 *
 * Returns `true` for `'vector-style'` sources, `'pmtiles'` offline archives, and
 * hybrid raster sources configured with a transparent `hybridLabelStyleUrl` overlay.
 *
 * @param source Candidate tile source configuration, or `null`/`undefined`.
 * @returns `true` if the source renders through `VectorBasemapLayer`; `false` for pure raster sources.
 */
export function isVectorTileSource(source?: TileSource | null): boolean {
    if (!source) return false;
    const type = getMapSourceType(source);
    if (type === 'vector-style' || type === 'pmtiles') {
        return true;
    }
    return Boolean(source.hybridLabelStyleUrl?.trim());
}

/**
 * Resolves the {@link MapStyleCategory} for `source`, honoring an explicit
 * `source.styleCategory` and otherwise inferring a sensible category from the
 * source's name, flavor, or URL.
 *
 * @param source Candidate tile source configuration, or `null`/`undefined`.
 * @returns One of `'light'`, `'dark'`, `'topo'`, `'height'`, or `'satellite'`.
 */
export function inferStyleCategory(
    source?: TileSource | null,
): MapStyleCategory {
    if (source?.styleCategory) {
        return source.styleCategory;
    }
    const haystack =
        `${source?.name ?? ''} ${source?.urlLight ?? ''}`.toLowerCase();
    if (
        haystack.includes('satellite') ||
        haystack.includes('world_imagery') ||
        haystack.includes('imagery') ||
        haystack.includes('aerial')
    ) {
        return 'satellite';
    }
    if (
        haystack.includes('shaded_relief') ||
        haystack.includes('hillshade') ||
        haystack.includes('elevation') ||
        haystack.includes('height') ||
        haystack.includes('terrain')
    ) {
        return 'height';
    }
    if (
        haystack.includes('topo') ||
        haystack.includes('liberty') ||
        haystack.includes('contour')
    ) {
        return 'topo';
    }
    if (
        source?.vectorFlavor === 'dark' ||
        source?.vectorFlavor === 'black' ||
        haystack.includes('dark') ||
        haystack.includes('eclipse') ||
        haystack.includes('night')
    ) {
        return 'dark';
    }
    return 'light';
}

/**
 * Summary returned by {@link migrateVectorStylePresets} describing any appended
 * built-in FOSS vector/5-style presets and backfilled style categories.
 */
export interface VectorPresetMigrationReport {
    /** `true` if any preset was appended, any category was backfilled, or the migration flag changed. */
    changed: boolean;
    /** Number of new built-in FOSS vector, terrain height, or hybrid satellite presets appended. */
    addedPresets: number;
    /** Number of existing sources whose missing `styleCategory` was inferred in-place. */
    backfilledCategories: number;
}

/**
 * Idempotently appends the built-in 5-style FOSS vector, height, and hybrid
 * satellite presets after a user's existing `mapSources` without shifting index `0`
 * or overwriting customized entries.
 *
 * Guarded by `settings.vectorPresetsMigrated` so presets intentionally deleted by
 * the user are never re-added on subsequent startups.
 *
 * @param settings Plugin settings mutated in-place.
 * @returns {@link VectorPresetMigrationReport} detailing appended presets and backfilled categories.
 */
export function migrateVectorStylePresets(
    settings: PluginSettings,
): VectorPresetMigrationReport {
    settings.mapSources ??= [];
    if (settings.vectorPresetsMigrated === true) {
        return {
            changed: false,
            addedPresets: 0,
            backfilledCategories: 0,
        };
    }

    const knownDefaultUrlCategory = (url: string): MapStyleCategory | null => {
        const lower = url.trim().toLowerCase();
        if (lower.includes('tile.openstreetmap.org/')) return 'light';
        if (lower.includes('tile.opentopomap.org/')) return 'topo';
        if (lower.includes('world_topo_map')) return 'topo';
        if (lower.includes('world_imagery')) return 'satellite';
        if (lower.includes('world_shaded_relief')) return 'height';
        if (lower.includes('tiles.openfreemap.org/styles/bright'))
            return 'light';
        if (lower.includes('tiles.openfreemap.org/styles/dark')) return 'dark';
        if (lower.includes('tiles.openfreemap.org/styles/liberty'))
            return 'topo';
        if (lower.includes('tiles.versatiles.org/assets/styles/eclipse'))
            return 'dark';
        return null;
    };

    let backfilledCategories = 0;
    for (const source of settings.mapSources) {
        if (source && !source.styleCategory) {
            const matched = knownDefaultUrlCategory(source.urlLight ?? '');
            if (matched) {
                source.styleCategory = matched;
                backfilledCategories++;
            }
        }
    }

    const presetSignature = (s: TileSource): string =>
        `${getMapSourceType(s)}|${(s.urlLight ?? '').trim().toLowerCase()}|${(s.hybridLabelStyleUrl ?? '').trim().toLowerCase()}`;

    const existingSignatures = new Set(
        settings.mapSources.filter(Boolean).map(presetSignature),
    );
    const existingNames = new Set(
        settings.mapSources
            .filter(Boolean)
            .map((s) => (s.name ?? '').trim().toLowerCase()),
    );

    let addedPresets = 0;
    for (const preset of FOSS_VECTOR_STYLE_PRESETS) {
        const sig = presetSignature(preset);
        const normName = preset.name.trim().toLowerCase();
        if (!existingSignatures.has(sig) && !existingNames.has(normName)) {
            settings.mapSources.push({ ...preset });
            existingSignatures.add(sig);
            existingNames.add(normName);
            addedPresets++;
        }
    }

    settings.vectorPresetsMigrated = true;
    return {
        changed: addedPresets > 0 || backfilledCategories > 0,
        addedPresets,
        backfilledCategories,
    };
}

/**
 * Summary returned by `migrateLegacyCartoSources` describing any in-place
 * tile source replacements, dark-URL cleanups, or empty-list backfills.
 */
export interface CartoMigrationReport {
    /** `true` if any source was replaced, any dark URL was cleared, an empty list was populated, or any saved `chosenMapSource` index was clamped. */
    changed: boolean;
    /** Number of `mapSources` entries replaced in-place with the default OpenStreetMap source. */
    replacedSources: number;
    /** Number of non-Carto `mapSources` entries whose CartoDB `urlDark` was cleared. */
    clearedDarkUrls: number;
    /** `true` if `mapSources` was empty and seeded with the default OpenStreetMap source. */
    populatedEmpty: boolean;
}

/**
 * Checks whether `url` points to a CartoDB tile server using exact hostname
 * label matching rather than naive substring checks.
 * Sanitizes XYZ tile template placeholders (`{s}` -> `a`, `{...}` -> `0`),
 * normalizes protocol-relative `//` URLs, strips trailing DNS dots, and returns
 * `true` only when the hostname's second-level and top-level labels are
 * `<carto|cartocdn|cartodb>.com`.
 *
 * @param url Candidate tile URL template to inspect.
 * @returns `true` if `url` parses to a Carto/CartoCDN/CartoDB `.com` host; `false` for empty, malformed, or non-Carto URLs.
 */
export function isCartoTileUrl(url?: string): boolean {
    if (!url?.trim()) {
        return false;
    }
    try {
        const sanitized = url
            .trim()
            .replace(/\{s\}/gi, 'a')
            .replace(/\{[^}]+\}/g, '0');
        const normalized = sanitized.startsWith('//')
            ? `https:${sanitized}`
            : sanitized;
        const hostname = new URL(normalized).hostname
            .toLowerCase()
            .replace(/\.+$/, '');
        const parts = hostname.split('.');
        if (parts.length < 2) {
            return false;
        }
        const tld = parts[parts.length - 1];
        const sld = parts[parts.length - 2];
        return (
            tld === 'com' &&
            (sld === 'carto' || sld === 'cartocdn' || sld === 'cartodb')
        );
    } catch {
        return false;
    }
}

/**
 * Derives the `{s}` subdomain list appropriate for `mapSourceUrl`:
 * - Returns `['0', '1', '2', '3']` when the hostname contains `mt{s}` (e.g. `mt{s}.google.com`).
 * - Returns `['mt0', 'mt1', 'mt2', 'mt3']` for `google.com` or `googleapis.com` hosts without the `mt` prefix baked into the template.
 * - Falls back to `['a', 'b', 'c']` for standard tile servers and invalid/non-standard URLs.
 *
 * @param mapSourceUrl Tile URL template whose `{s}` placeholder subdomains are being determined.
 * @returns Array of subdomain strings expanded into the tile source URL template.
 */
export function getTileSubdomains(mapSourceUrl: string): string[] {
    try {
        const sanitized = mapSourceUrl
            .replace(/\{s\}/gi, '__sub__')
            .replace(/\{[^}]+\}/g, '0');
        const hostname = new URL(sanitized).hostname.toLowerCase();
        if (hostname.includes('mt__sub__')) {
            return ['0', '1', '2', '3'];
        }
        if (
            hostname === 'google.com' ||
            hostname.endsWith('.google.com') ||
            hostname === 'googleapis.com' ||
            hostname.endsWith('.googleapis.com')
        ) {
            return ['mt0', 'mt1', 'mt2', 'mt3'];
        }
    } catch {
        // Fall back to default subdomains for invalid or non-standard URLs.
    }
    return ['a', 'b', 'c'];
}

/**
 * Migrates legacy CartoDB tile sources in-place without removing or reordering
 * array entries, preserving `chosenMapSource` indices stored in `defaultState`
 * and `savedStates`.
 *
 * Invariants:
 * - Short-circuits immediately when `settings.migratedFromCarto === true` and `mapSources` is non-empty.
 * - Replaces nullish entries, Carto `urlLight` entries, or legacy `'CartoDB'`-named entries (with empty/Carto `urlLight`) in-place with the default OpenStreetMap source while retaining any non-Carto `urlDark` and original `preset` flag.
 * - Clears `urlDark` in-place when only the dark URL points to Carto.
 * - Populates a default OpenStreetMap source if `mapSources` is empty.
 * - Clamps any non-integer or out-of-bounds `chosenMapSource` in `defaultState` and `savedStates` to `0`, and sets `settings.migratedFromCarto = true`.
 *
 * @param settings Plugin settings mutated in-place.
 * @returns `CartoMigrationReport` detailing whether changes occurred and counts of migrated entries.
 */
export function migrateLegacyCartoSources(
    settings: PluginSettings,
): CartoMigrationReport {
    settings.mapSources ??= [];
    if (settings.migratedFromCarto === true && settings.mapSources.length > 0) {
        return {
            changed: false,
            replacedSources: 0,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        };
    }

    const defaultSource = DEFAULT_SETTINGS.mapSources[0];
    let replacedSources = 0;
    let clearedDarkUrls = 0;
    let populatedEmpty = false;
    let clampedIndices = false;

    for (let i = 0; i < settings.mapSources.length; i++) {
        const item = settings.mapSources[i];
        if (!item) {
            settings.mapSources[i] = { ...defaultSource };
            replacedSources++;
            continue;
        }
        const lightIsCarto = isCartoTileUrl(item.urlLight);
        const darkIsCarto = isCartoTileUrl(item.urlDark);
        const nameIsLegacyCarto =
            item.name?.trim().toLowerCase() === 'cartodb' &&
            (!item.urlLight || lightIsCarto);

        if (lightIsCarto || nameIsLegacyCarto) {
            const replacement: TileSource = {
                ...defaultSource,
            };
            if (item.urlDark && !darkIsCarto) {
                replacement.urlDark = item.urlDark;
            }
            if (item.preset) {
                replacement.preset = true;
            } else {
                delete replacement.preset;
            }
            settings.mapSources[i] = replacement;
            replacedSources++;
        } else if (darkIsCarto) {
            delete item.urlDark;
            clearedDarkUrls++;
        }
    }

    if (settings.mapSources.length === 0) {
        settings.mapSources.push({ ...defaultSource });
        populatedEmpty = true;
    }

    const clampSourceIndex = (idx: unknown): number => {
        if (
            typeof idx === 'number' &&
            Number.isInteger(idx) &&
            idx >= 0 &&
            idx < settings.mapSources.length
        ) {
            return idx;
        }
        return 0;
    };

    if (settings.defaultState) {
        const clamped = clampSourceIndex(settings.defaultState.chosenMapSource);
        if (clamped !== settings.defaultState.chosenMapSource) {
            settings.defaultState.chosenMapSource = clamped;
            clampedIndices = true;
        }
    }

    for (const preset of settings.savedStates ?? []) {
        if (preset && preset.chosenMapSource !== undefined) {
            const clamped = clampSourceIndex(preset.chosenMapSource);
            if (clamped !== preset.chosenMapSource) {
                preset.chosenMapSource = clamped;
                clampedIndices = true;
            }
        }
    }

    settings.migratedFromCarto = true;

    return {
        changed:
            replacedSources > 0 ||
            clearedDarkUrls > 0 ||
            populatedEmpty ||
            clampedIndices,
        replacedSources,
        clearedDarkUrls,
        populatedEmpty,
    };
}

/**
 * Removes the deprecated built-in `'Google Maps'` URL parsing preset rule and
 * delegates to `migrateLegacyCartoSources`.
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if the legacy Google Maps preset rule was removed or Carto sources were migrated; `false` otherwise.
 */
export function removeLegacyPresets1(
    settings: PluginSettings & DepracatedFields,
): boolean {
    let changed = false;
    settings.urlParsingRules ??= [];
    const googleMapsParsingRule = settings.urlParsingRules.findIndex(
        (rule) => rule.name == 'Google Maps' && rule.preset,
    );
    if (googleMapsParsingRule > -1) {
        settings.urlParsingRules.splice(googleMapsParsingRule, 1);
        changed = true;
    }

    const cartoReport = migrateLegacyCartoSources(settings);
    if (cartoReport.changed) {
        changed = true;
    }

    return changed;
}

/**
 * Converts deprecated `tags: string[]` arrays on `defaultState` and each
 * entry of `savedStates` into `OR`-joined `query` strings and deletes `tags`.
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if any state had legacy `tags` converted; `false` otherwise.
 */
export function convertTagsToQueries(settings: PluginSettings): boolean {
    let changed = false;
    const defaultState = settings.defaultState as LegacyMapState;
    if (defaultState.tags && defaultState.tags.length > 0) {
        defaultState.query = defaultState.tags.join(' OR ');
        delete defaultState.tags;
        changed = true;
    }
    for (const preset of settings.savedStates) {
        const legacyPreset = preset as LegacyMapState;
        if (legacyPreset.tags && legacyPreset.tags.length > 0) {
            legacyPreset.query = legacyPreset.tags.join(' OR ');
            delete legacyPreset.tags;
            changed = true;
        }
    }
    return changed;
}

/**
 * Migrates deprecated `UrlParsingRule.order` (`'latFirst' | 'lngFirst'`) into
 * `ruleType` (`'latLng' | 'lngLat'`) and deletes `order`.
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if any URL parsing rule was migrated; `false` otherwise.
 */
export function convertUrlParsingRules1(settings: PluginSettings): boolean {
    let changed = false;
    for (const rule of settings.urlParsingRules) {
        const legacyRule = rule as LegacyUrlParsingRule;
        if (legacyRule.order) {
            rule.ruleType =
                legacyRule.order === 'latFirst' ? 'latLng' : 'lngLat';
            delete legacyRule.order;
            changed = true;
        }
    }
    return changed;
}

/**
 * Migrates deprecated `LegacyOpenBehavior` values (`'samePane'`, `'secondPane'`,
 * `'alwaysNew'`) on `markerClickBehavior` into the current `OpenBehavior`
 * values for both click and Ctrl+click.
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if a legacy open behavior was detected and converted; `false` otherwise.
 */
export function convertLegacyOpenBehavior(settings: PluginSettings): boolean {
    let changed = false;
    const legacyMarkerClick = settings.markerClickBehavior as
        | OpenBehavior
        | LegacyOpenBehavior;
    if (legacyMarkerClick === 'samePane') {
        settings.markerClickBehavior = 'replaceCurrent';
        settings.markerCtrlClickBehavior = 'dedicatedPane';
        changed = true;
    } else if (legacyMarkerClick === 'secondPane') {
        settings.markerClickBehavior = 'dedicatedPane';
        settings.markerCtrlClickBehavior = 'replaceCurrent';
        changed = true;
    } else if (legacyMarkerClick === 'alwaysNew') {
        settings.markerClickBehavior = 'alwaysNewPane';
        settings.markerCtrlClickBehavior = 'replaceCurrent';
        changed = true;
    }
    return changed;
}

/**
 * Migrates the deprecated `useGooglePlaces` flag to `useGooglePlacesNew2025`
 * and displays a persistent `Notice` alerting the user to update their API key
 * for Google Places API (New).
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if `useGooglePlaces` was truthy and migrated; `false` otherwise.
 */
export function convertLegacyGooglePlaces(settings: PluginSettings): boolean {
    let changed = false;
    if ((settings as DepracatedFields).useGooglePlaces) {
        (settings as DepracatedFields).useGooglePlaces = false;
        settings.useGooglePlacesNew2025 = true;
        changed = true;
        new Notice(
            'IMPORTANT! Map View now uses the new "Google Places (New)" API, which requires that you update your API key. See the "Migrating to Google Places API (New)" section of the README. Your geo searches might fail until you do this update!',
            0,
        );
    }
    return changed;
}

/**
 * Converts deprecated `markerIconRules` into `displayRules` (inheriting default
 * `pathOptions` and `badgeOptions` for the preset rule), prunes invalid empty
 * non-preset rules (`''`, `'tag:'`, `'tag:#'`), and deletes `markerIconRules`.
 *
 * @param settings Settings object mutated in-place.
 * @returns `true` if any rule was converted or pruned; `false` otherwise.
 */
export function convertMarkerIconRulesToDisplayRules(
    settings: PluginSettings & DepracatedFields,
) {
    let changed = false;
    if (settings.markerIconRules && settings.markerIconRules.length > 0) {
        // Make sure not to add to any defaults
        settings.displayRules = [];
        for (const rule of settings.markerIconRules) {
            let displayRule: DisplayRule = null;
            if (rule.preset) {
                // If it's the user's default rule we're converting, take the icon details, then the path options and the badge options
                // from the plugin's default (as the user doesn't have any yet)
                const defaultRule = DEFAULT_SETTINGS.displayRules.find(
                    (rule) => rule.preset == true,
                );
                displayRule = {
                    query: '',
                    preset: true,
                    iconDetails: rule.iconDetails,
                    pathOptions: defaultRule.pathOptions,
                    badgeOptions: defaultRule.badgeOptions,
                };
            } else if (rule.ruleName.trim().length > 0) {
                displayRule = {
                    query: `tag:${rule.ruleName}`,
                    preset: false,
                    iconDetails: rule.iconDetails,
                };
            }
            if (displayRule) {
                settings.displayRules.push(displayRule);
                changed = true;
            }
        }
    }
    // Remove empty display rules that are not the default, or ones with an empty tag, which might
    // have been the result of a faulty conversion (see https://github.com/esm7/obsidian-map-view/issues/359)
    const fixedRules = settings.displayRules.filter((rule) => {
        const query = rule.query.trim();
        return (
            rule.preset === true ||
            (query.length > 0 && query !== 'tag:' && query !== 'tag:#')
        );
    });
    if (fixedRules.length != settings.displayRules.length) {
        changed = true;
        settings.displayRules = fixedRules;
    }
    delete settings.markerIconRules;
    return changed;
}

/**
 * Normalize a vault-relative file path or exclusion pattern to forward slashes,
 * collapsing repeated separators and stripping leading `./` or `/`.
 *
 * @param raw Raw file path or pattern string.
 * @returns Normalized slash-delimited string.
 */
function normalizeVaultPathForExclusion(raw: string): string {
    return raw
        .trim()
        .replace(/\\/g, '/')
        .replace(/\/{2,}/g, '/')
        .replace(/^(?:\.\/|\/)+/, '');
}

/**
 * Bounded two-pointer glob matcher supporting `*` (zero or more chars) and `?`
 * (exactly one char) in linear time without regex backtracking.
 *
 * @param text Candidate lowercase string (path or path segment).
 * @param pattern Lowercase glob pattern containing `*` and/or `?`.
 * @returns `true` if `pattern` matches the entire `text`.
 */
function matchGlobAnchored(text: string, pattern: string): boolean {
    let ti = 0;
    let pi = 0;
    let starIdx = -1;
    let matchIdx = 0;

    while (ti < text.length) {
        if (
            pi < pattern.length &&
            (pattern[pi] === '?' || pattern[pi] === text[ti])
        ) {
            ti++;
            pi++;
        } else if (pi < pattern.length && pattern[pi] === '*') {
            starIdx = pi;
            matchIdx = ti;
            pi++;
        } else if (starIdx !== -1) {
            pi = starIdx + 1;
            matchIdx++;
            ti = matchIdx;
        } else {
            return false;
        }
    }

    while (pi < pattern.length && pattern[pi] === '*') {
        pi++;
    }
    return pi === pattern.length;
}

/**
 * Polynomial $O(S \cdot P)$ dynamic-programming path-segment glob matcher supporting
 * `**` (zero or more path segments), `*` (zero or more non-slash chars within a segment),
 * and `?` (exactly one non-slash char within a segment) with zero exponential backtracking.
 *
 * @param pathSegments Lowercase vault-relative path split on `/`.
 * @param patternSegments Lowercase glob pattern split on `/`.
 * @returns `true` if `patternSegments` matches `pathSegments`.
 */
function matchPathSegmentsGlob(
    pathSegments: string[],
    patternSegments: string[],
): boolean {
    const m = patternSegments.length;
    let dp = new Uint8Array(m + 1);
    dp[0] = 1;
    for (let j = 0; j < m; j++) {
        if (isDoubleStarSegment(patternSegments[j]) && dp[j]) {
            dp[j + 1] = 1;
        }
    }

    let next = new Uint8Array(m + 1);
    for (let i = 0; i < pathSegments.length; i++) {
        const seg = pathSegments[i];
        next.fill(0);
        for (let j = 0; j < m; j++) {
            const pat = patternSegments[j];
            if (isDoubleStarSegment(pat)) {
                if (dp[j] || dp[j + 1] || next[j]) {
                    next[j + 1] = 1;
                }
            } else if (dp[j] && matchGlobAnchored(seg, pat)) {
                next[j + 1] = 1;
            }
        }
        const swap = dp;
        dp = next;
        next = swap;
    }

    return dp[m] === 1;
}

/**
 * Check whether a glob path segment consists solely of two or more `*` wildcards (`**`).
 * @param segment Normalized path pattern segment.
 * @returns `true` if the segment acts as a multi-segment `**` wildcard.
 */
function isDoubleStarSegment(segment: string): boolean {
    if (segment.length < 2) return false;
    for (let i = 0; i < segment.length; i++) {
        if (segment[i] !== '*') return false;
    }
    return true;
}

/**
 * Determine whether `filePath` matches any configured GeoJSON exclusion pattern.
 *
 * Normalizes Windows backslashes (`\`) to `/` and matches case-insensitively with
 * segment-aware semantics:
 * - Glob patterns containing `*` or `?` are evaluated before literal directory rules:
 *   - Trailing-slash glob directories without internal `/` (e.g. `'draft_*\/'`, `'202?/'`)
 *     match against any directory segment (`segments.slice(0, -1)`).
 *   - Trailing-slash multi-segment glob directories (e.g. `'**\/_sources/'`, `'*\/raw/'`)
 *     match any file nested beneath a matching directory, with `**\/` matching zero or more
 *     leading/intermediate segments.
 *   - Multi-segment path globs (e.g. `'**\/_sources/*.geojson'`, `'research/*\/*.geojson'`)
 *     use polynomial segment-level DP matching where `**` matches zero or more segments.
 *   - Single-segment globs (e.g. `'*_raw.geojson'`) match against any path segment.
 * - Literal directory patterns ending in `/` (e.g. `'_sources/'`) match on path-segment boundaries
 *   so `'_sources/'` matches `'1. Projects/.../_sources/gee/file.geojson'` without matching
 *   `'my_sources/file.geojson'`.
 * - Plain multi-segment patterns without wildcards (e.g. `'4. Archive/raw_dump.geojson'` or
 *   `'research/_sources'`) match exact paths or slash-delimited prefixes/subpaths.
 * - Plain single-segment patterns without wildcards (e.g. `'_sources'` or `'dump.geojson'`)
 *   match exact path segments rather than arbitrary substrings (so `'a'` does not exclude
 *   unrelated paths like `'Secunda/map.geojson'`).
 *
 * @param filePath Vault-relative path to evaluate (e.g. `TFile.path`).
 * @param patterns Optional array of exclusion patterns (`undefined` or `[]` excludes nothing).
 * @returns `true` if `filePath` matches at least one non-empty pattern; otherwise `false`.
 */
export function isPathExcludedByPatterns(
    filePath: string,
    patterns?: string[],
): boolean {
    if (!filePath || !Array.isArray(patterns) || patterns.length === 0) {
        return false;
    }
    const normPath = normalizeVaultPathForExclusion(filePath).toLowerCase();
    if (!normPath) return false;
    const segments = normPath.split('/');

    for (const rawPattern of patterns) {
        if (typeof rawPattern !== 'string') continue;
        const normPattern =
            normalizeVaultPathForExclusion(rawPattern).toLowerCase();
        if (!normPattern) continue;

        const hasGlob = normPattern.includes('*') || normPattern.includes('?');
        const endsWithSlash = normPattern.endsWith('/');

        if (hasGlob) {
            if (endsWithSlash) {
                const dirGlob = normPattern.slice(0, -1);
                if (!dirGlob) continue;
                if (!dirGlob.includes('/')) {
                    if (
                        segments
                            .slice(0, -1)
                            .some((seg) => matchGlobAnchored(seg, dirGlob))
                    ) {
                        return true;
                    }
                } else if (
                    matchPathSegmentsGlob(segments, [
                        ...dirGlob.split('/'),
                        '*',
                        '**',
                    ])
                ) {
                    return true;
                }
                continue;
            }

            if (normPattern.includes('/')) {
                if (matchPathSegmentsGlob(segments, normPattern.split('/'))) {
                    return true;
                }
            } else if (
                segments.some((seg) => matchGlobAnchored(seg, normPattern))
            ) {
                return true;
            }
            continue;
        }

        if (endsWithSlash) {
            if (
                normPath.startsWith(normPattern) ||
                normPath.includes('/' + normPattern)
            ) {
                return true;
            }
            continue;
        }

        if (normPattern.includes('/')) {
            if (
                normPath === normPattern ||
                normPath.startsWith(normPattern + '/') ||
                normPath.includes('/' + normPattern + '/') ||
                normPath.endsWith('/' + normPattern)
            ) {
                return true;
            }
        } else if (segments.includes(normPattern)) {
            return true;
        }
    }
    return false;
}

/**
 * Backfill `settings.excludedGeoJsonPaths` with `DEFAULT_SETTINGS.excludedGeoJsonPaths`
 * (`[]`) when the field is missing (`undefined` / non-array), while strictly preserving
 * any explicit array configured by the user.
 *
 * @param settings Plugin settings object mutated in-place.
 * @returns `true` if `excludedGeoJsonPaths` was missing and backfilled; `false` otherwise.
 */
export function ensureExcludedGeoJsonPaths(settings: PluginSettings): boolean {
    if (!Array.isArray(settings.excludedGeoJsonPaths)) {
        settings.excludedGeoJsonPaths = [
            ...DEFAULT_SETTINGS.excludedGeoJsonPaths,
        ];
        return true;
    }
    return false;
}

/*
 * The more Map View evolves, fields get added to the MapState class, leading to old saved states having
 * missing fields.
 * This completes missing fields from the default settings.
 */
function completePartialSavedStates(settings: PluginSettings) {
    const newStates: MapState[] = [];
    for (const savedState of settings.savedStates) {
        const state = mergeStates(DEFAULT_SETTINGS.defaultState, savedState);
        newStates.push(state);
    }
    settings.savedStates = newStates;
}

/**
 * Runs all legacy settings migrations in sequence during plugin startup,
 * surfaces user-facing `Notice`s for each applied migration, backfills missing
 * fields on `savedStates` from `DEFAULT_SETTINGS.defaultState`, and persists
 * settings via `plugin.saveSettings()` if any migration modified data.
 *
 * @param settings Loaded plugin settings object to upgrade in-place.
 * @param plugin Active Map View plugin instance used to persist migrated settings.
 */
export async function convertLegacySettings(
    settings: PluginSettings,
    plugin: MapViewPlugin,
) {
    let changed = false;
    // Convert old settings formats that are no longer supported
    if (convertLegacyMarkerIcons(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy marker icons were converted to the new format',
        );
    }
    if (convertLegacyTilesUrl(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy tiles URL was converted to the new format',
        );
    }
    if (convertLegacyDefaultState(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy default state was converted to the new format',
        );
    }
    const hadMigratedFromCarto = settings.migratedFromCarto === true;
    const cartoReport = migrateLegacyCartoSources(settings);
    if (cartoReport.changed || !hadMigratedFromCarto) {
        changed = true;
    }
    if (cartoReport.replacedSources > 0 || cartoReport.clearedDarkUrls > 0) {
        if (
            cartoReport.replacedSources > 0 &&
            cartoReport.clearedDarkUrls > 0
        ) {
            new Notice(
                `Map View: migrated ${cartoReport.replacedSources} legacy CartoDB tile ${cartoReport.replacedSources === 1 ? 'source' : 'sources'} in-place to OpenStreetMap and cleared ${cartoReport.clearedDarkUrls} legacy dark tile ${cartoReport.clearedDarkUrls === 1 ? 'URL' : 'URLs'} without shifting saved map indices.`,
            );
        } else if (cartoReport.replacedSources > 0) {
            new Notice(
                `Map View: migrated ${cartoReport.replacedSources} legacy CartoDB tile ${cartoReport.replacedSources === 1 ? 'source' : 'sources'} in-place to OpenStreetMap without shifting saved map indices.`,
            );
        } else {
            new Notice(
                `Map View: cleared ${cartoReport.clearedDarkUrls} legacy CartoDB dark tile ${cartoReport.clearedDarkUrls === 1 ? 'URL' : 'URLs'} in-place without shifting saved map indices.`,
            );
        }
    }
    const hadVectorPresetsMigrated = settings.vectorPresetsMigrated === true;
    const vectorPresetReport = migrateVectorStylePresets(settings);
    if (vectorPresetReport.changed || !hadVectorPresetsMigrated) {
        changed = true;
    }
    if (removeLegacyPresets1(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy URL parsing rules and/or map sources were converted. See the release notes',
        );
    }
    if (convertTagsToQueries(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy tag queries were converted to the new query format',
        );
    }
    if (convertUrlParsingRules1(settings)) {
        changed = true;
        new Notice(
            'Map View: URL parsing rules were converted to the new format',
        );
    }
    if (convertLegacyOpenBehavior(settings)) {
        changed = true;
        new Notice(
            'Map View: marker click settings were converted to the new settings format (check the settings for new options!)',
        );
    }
    if (convertLegacyGooglePlaces(settings)) changed = true;
    if (convertMarkerIconRulesToDisplayRules(settings)) {
        changed = true;
        new Notice(
            'Map View: legacy marker icon rules were converted to the new "display rules" format.',
        );
    }

    if (ensureExcludedGeoJsonPaths(settings)) {
        changed = true;
    }

    completePartialSavedStates(settings);

    if (changed) await plugin.saveSettings();
}
