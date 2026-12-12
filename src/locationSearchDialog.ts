/**
 * @module locationSearchDialog
 *
 * Modal geocoding and marker-search dialog built on Obsidian's `SuggestModal`.
 * Combines synchronous local results (such as existing map markers) with
 * debounced asynchronous geocoding lookups, supporting note creation,
 * front-matter insertion, and custom map-search callbacks.
 */
import { App, Editor, type Instruction, SuggestModal, TFile } from 'obsidian';
import * as consts from 'src/consts';
import type { GeoLatLngBounds, LatLngLike } from 'src/geo/latLng';
import {
    GeoSearcher,
    GeoSearchResult,
    type SearchAreaLike,
    searchDelayMs,
} from 'src/geosearch';
import MapViewPlugin from 'src/main';
import {
    createIconElement,
    getIconFromOptions,
    type IconOptions,
} from 'src/markerIcons';
import { type PluginSettings } from 'src/settings';
import * as utils from 'src/utils';
import { debounce } from 'ts-debounce';

interface SuggestModalInternal<T> {
    chooser?: {
        selectedItem: number;
        values: T[] | null;
    };
    updateSuggestions?: () => void;
}

/**
 * Suggestion item extending `GeoSearchResult` with optional marker icon styling
 * rendered alongside results when `hasIcons` is enabled.
 */
export class SuggestInfo extends GeoSearchResult {
    /** Optional marker icon options used to render a marker badge next to the suggestion. */
    icon?: IconOptions;
}

type DialogAction = 'newNote' | 'addToNote' | 'custom';

/**
 * Obsidian `SuggestModal` for searching places via `GeoSearcher` and/or
 * filtering pre-supplied existing markers.
 * Synchronous `includeResults` are always listed ahead of asynchronous
 * geocoding results so fast keyboard selections are not displaced when remote
 * lookups return.
 */
export class LocationSearchDialog extends SuggestModal<SuggestInfo> {
    private plugin: MapViewPlugin;
    private settings: PluginSettings;
    private searcher: GeoSearcher;
    private lastSearch = '';
    private lastSearchResults: SuggestInfo[] = [];
    private includeResults: SuggestInfo[] = [];
    private hasIcons: boolean = false;

    private dialogAction: DialogAction;
    private file: TFile = null;
    private debouncedSearch: (query: string) => Promise<void>;

    /** Callback invoked upon selection when `dialogAction` is `'custom'`. */
    public customOnSelect: (
        selection: SuggestInfo,
        evt: MouseEvent | KeyboardEvent,
    ) => void;
    /** Optional map viewport bounds forwarded to geocoding providers to bias results near the current view. */
    public searchArea: GeoLatLngBounds | SearchAreaLike | null = null;

    /**
     * Creates a location search modal configured for the specified action mode.
     * Registers a `keypress` listener on `inputEl` so Shift+Enter dispatches
     * `customOnSelect` via Obsidian's internal `chooser` and closes the modal.
     *
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance.
     * @param settings Plugin settings supplying geocoding configuration and debounce delay.
     * @param dialogAction Behavior on selection: `'newNote'` creates a front-matter note, `'addToNote'` writes coordinates to `file`, and `'custom'` invokes `customOnSelect`.
     * @param title Prefix displayed in the search input placeholder.
     * @param _editor Active editor instance (unused; retained for caller compatibility).
     * @param file Target note updated when `dialogAction` is `'addToNote'`.
     * @param includeResults Optional synchronous suggestions (e.g. existing map markers) matched and displayed ahead of remote geocoding results.
     * @param hasIcons When `true`, renders marker icons next to each suggestion row.
     * @param moreInstructions Optional keyboard instruction hints appended after the default Enter hint.
     */
    constructor(
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
        dialogAction: DialogAction,
        title: string,
        _editor: Editor = null,
        file: TFile = null,
        includeResults: SuggestInfo[] = null,
        hasIcons: boolean = false,
        moreInstructions: Instruction[] = null,
    ) {
        super(app);
        this.plugin = plugin;
        this.settings = settings;
        this.searcher = new GeoSearcher(app, settings);
        this.dialogAction = dialogAction;
        this.file = file;
        this.includeResults = includeResults;
        this.hasIcons = hasIcons;
        this.debouncedSearch = debounce((query: string) => {
            void this.doSearch(query);
        }, searchDelayMs(this.settings));

        this.setPlaceholder(
            title + ': type a place name or paste a string to parse',
        );
        let instructions = [{ command: 'enter', purpose: 'to use' }];
        if (moreInstructions)
            instructions = instructions.concat(moreInstructions);
        this.setInstructions(instructions);
        this.inputEl.addEventListener('keypress', (ev: KeyboardEvent) => {
            // In the case of a custom select function, trigger it also for Shift+Enter.
            // Obsidian doesn't have an API for that, so we find the selected item in a rather patchy way,
            // and manually close the dialog
            if (
                ev.key == 'Enter' &&
                ev.shiftKey &&
                this.customOnSelect != null
            ) {
                const chooser = (
                    this as unknown as SuggestModalInternal<SuggestInfo>
                ).chooser;
                const selectedItem = chooser?.selectedItem;
                const values = chooser?.values;
                if (
                    chooser &&
                    values &&
                    selectedItem !== undefined &&
                    values[selectedItem]
                ) {
                    this.onChooseSuggestion(values[selectedItem], ev);
                    this.close();
                }
            }
        });
    }

    /**
     * Produces synchronous matches from `includeResults` (capped at
     * `MAX_MARKER_SUGGESTIONS`), appends cached asynchronous geocoding results
     * if `query === lastSearch`, and schedules a debounced `doSearch` whenever
     * `query.length > 3` and the query changed.
     *
     * @param query Current text entered in the modal input.
     * @returns Combined list of synchronous local suggestions followed by any matching cached geocoding results.
     */
    getSuggestions(query: string) {
        let result: SuggestInfo[] = [];
        // Get results from the "to include" list, e.g. existing markers
        const resultsToInclude: SuggestInfo[] = [];
        if (this.includeResults)
            for (const toInclude of this.includeResults) {
                if (
                    query.length == 0 ||
                    toInclude.name.toLowerCase().includes(query.toLowerCase())
                )
                    resultsToInclude.push(toInclude);
                if (resultsToInclude.length >= consts.MAX_MARKER_SUGGESTIONS)
                    break;
            }
        result = result.concat(resultsToInclude);

        // From this point onward, results are added asynchronously.
        // We make sure to add them *after* the synchronuous results, otherwise
        // it will be very annoying for a user who may have already selected something.
        if (query == this.lastSearch) {
            result = result.concat(this.lastSearchResults);
        }
        if (query.length > 3 && query != this.lastSearch)
            void this.debouncedSearch(query);
        return result;
    }

    /**
     * Renders a suggestion row with an optional compiled marker icon (falling
     * back to `SEARCH_RESULT_MARKER` when `hasIcons` is enabled) and the place name.
     *
     * @param value Suggestion item to display.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: SuggestInfo, el: HTMLElement) {
        el.addClass('map-search-suggestion');
        if (this.hasIcons) {
            const iconDiv = el.createDiv('search-icon-div');
            const compiledIcon = getIconFromOptions(
                value.icon ?? consts.SEARCH_RESULT_MARKER,
                [],
                this.plugin.iconFactory,
            );
            const iconElement: HTMLElement = createIconElement(
                iconDiv,
                compiledIcon,
            );
            const style = iconElement.style;
            style.marginLeft = style.marginTop = '0';
            style.position = 'relative';
            iconDiv.append(iconElement);
            const textDiv = el.createDiv('search-text-div');
            textDiv.appendText(value.name);
        } else el.appendText(value.name);
    }

    /**
     * Executes the configured `dialogAction` (`'newNote'`, `'addToNote'`, or
     * `'custom'`) for the chosen suggestion.
     *
     * @param value Selected suggestion item.
     * @param evt Mouse or keyboard event that triggered selection (including Shift+Enter in `'custom'` mode).
     */
    onChooseSuggestion(value: SuggestInfo, evt: MouseEvent | KeyboardEvent) {
        if (this.dialogAction == 'newNote')
            void this.plugin.newFrontMatterNote(
                value.location,
                evt,
                utils.sanitizePlaceNameForNoteName(value.name),
                value.extraLocationData,
            );
        else if (this.dialogAction == 'addToNote')
            void this.addToNote(value.location, evt, value.name);
        else if (this.dialogAction == 'custom' && this.customOnSelect != null)
            this.customOnSelect(value, evt);
    }

    /**
     * Writes `location` as `"lat,lng"` into the configured front-matter
     * location property of `this.file`.
     *
     * @param location Selected geographic coordinates.
     * @param _ev Originating mouse or keyboard event (unused).
     * @param _query Selected place name (unused).
     */
    async addToNote(
        location: LatLngLike,
        _ev: MouseEvent | KeyboardEvent,
        _query: string,
    ) {
        const locationString = `${location.lat},${location.lng}`;
        await utils.verifyOrAddFrontMatter(
            this.app,
            this.file,
            this.settings.frontMatterKey,
            locationString,
            false,
        );
    }

    /**
     * Executes a geocoding query against `GeoSearcher`, caches the results in
     * `lastSearchResults`, and refreshes the modal suggestion list via
     * Obsidian's internal `updateSuggestions` hook. Callers should trigger this
     * via `debouncedSearch` rather than directly.
     *
     * @param query Search string to geocode.
     */
    async doSearch(query: string) {
        this.lastSearch = query;
        this.lastSearchResults = await this.searcher.search(
            query,
            this.searchArea,
        );
        (
            this as unknown as SuggestModalInternal<SuggestInfo>
        ).updateSuggestions?.();
    }
}
