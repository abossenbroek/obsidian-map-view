/**
 * @module locationSuggest
 *
 * Editor autocomplete provider for inline Markdown geolinks (`[place](geo:)`).
 * Enforces a zero-leak trigger invariant: only empty/unfinished `[...](geo:)`
 * links trigger geocoding, ensuring that placing the cursor inside an already
 * populated geolink or arbitrary URL never leaks note text to external
 * geocoding services. Also provides batch conversion of selected text lines.
 */
import {
    App,
    Editor,
    type EditorPosition,
    EditorSuggest,
    type EditorSuggestContext,
    type EditorSuggestTriggerInfo,
    Notice,
    TFile,
} from 'obsidian';
import { GeoSearcher, GeoSearchResult, searchDelayMs } from 'src/geosearch';
import { type PluginSettings } from 'src/settings';
import * as utils from 'src/utils';
import { debounce } from 'ts-debounce';

class SuggestInfo extends GeoSearchResult {
    context: EditorSuggestContext;
}

/**
 * Obsidian `EditorSuggest` that resolves unfinished inline `[label](geo:)`
 * links via the configured `GeoSearcher` and updates note front matter when
 * inline geolocations are inserted.
 */
export class LocationSuggest extends EditorSuggest<SuggestInfo> {
    // Match only empty/unfinished [...](geo:) links so moving the cursor into an existing
    // geolink with coordinates never triggers external geocoding queries.
    private cursorInsideGeolinkFinder = /\[([^[\]]*?)\]\(geo:\s*\)/g;
    private settings: PluginSettings;
    private searcher: GeoSearcher;
    private initialized: boolean = false;
    private debouncedSearch: (
        context: EditorSuggestContext,
    ) => Promise<Promise<SuggestInfo[]>>;

    /**
     * Creates a location editor suggester with a debounced geocoding search
     * wrapper configured from `settings`. The underlying `GeoSearcher` is
     * initialized lazily on first use.
     *
     * @param app Obsidian application instance.
     * @param settings Plugin settings supplying geocoding provider and debounce delay.
     */
    constructor(app: App, settings: PluginSettings) {
        super(app);
        this.settings = settings;
        this.debouncedSearch = debounce(
            async (context: EditorSuggestContext) => {
                return await this.doSearch(context);
            },
            searchDelayMs(this.settings),
        );
    }

    /**
     * Lazily instantiates the `GeoSearcher` once on first trigger, suggestion,
     * cursor inspection, or selection-to-link conversion to avoid slowing down
     * Obsidian startup.
     */
    init() {
        // Lazy initialization to not hurt Obsidian's startup time
        if (!this.initialized) {
            this.searcher = new GeoSearcher(this.app, this.settings);
            this.initialized = true;
        }
    }

    /**
     * Activates suggestions only when the cursor lies within the label brackets
     * of an empty/unfinished `[...](geo:)` link (zero-leak short-circuit for
     * existing geolinks with coordinates and non-geo URLs).
     *
     * @param cursor Current editor cursor position.
     * @param editor Active Obsidian editor instance.
     * @param _file Active Markdown file (unused).
     * @returns Trigger span covering the full `[label](geo:)` link and its label text as `query`, or `null` when the cursor is not in an unfinished geolink.
     */
    onTrigger(
        cursor: EditorPosition,
        editor: Editor,
        _file: TFile,
    ): EditorSuggestTriggerInfo | null {
        if (!this.initialized) this.init();
        const currentLink = this.getGeolinkOfCursor(cursor, editor);
        if (currentLink)
            return {
                start: { line: cursor.line, ch: currentLink.index },
                end: { line: cursor.line, ch: currentLink.linkEnd },
                query: currentLink.name,
            };
        return null;
    }

    /**
     * Fetches debounced geocoding suggestions for the active unfinished geolink.
     * Short-circuits and returns an empty array when `context.query.length < 3`
     * to avoid noisy external requests for very short prefixes.
     *
     * @param context Active editor suggestion context holding the label query.
     * @returns Promise resolving to geocoding suggestions, or `[]` when the query is shorter than 3 characters.
     */
    async getSuggestions(
        context: EditorSuggestContext,
    ): Promise<SuggestInfo[]> {
        if (context.query.length < 3) return [];
        if (!this.initialized) this.init();
        const suggestions = await this.debouncedSearch(context);
        return suggestions;
    }

    /**
     * Renders a geocoding suggestion row displaying the resolved place name.
     *
     * @param value Geocoding suggestion item.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: SuggestInfo, el: HTMLElement) {
        el.setText(value.name);
    }

    /**
     * Replaces the unfinished `[label](geo:)` link under the current cursor
     * with `[<query>](geo:<lat>,<lng>)`, moves the cursor immediately after
     * the inserted link, and ensures the note's front matter marks inline
     * locations as present. Re-queries `getGeolinkOfCursor` at selection time
     * in case the user kept typing after suggestions opened.
     *
     * @param value Selected geocoding suggestion containing coordinates and trigger context.
     * @param _evt Originating mouse or keyboard event (unused).
     */
    selectSuggestion(
        value: SuggestInfo,
        _evt: MouseEvent | KeyboardEvent,
    ): void {
        // Replace the link under the cursor with the retrieved location.
        // We call getGeolinkOfCursor again instead of using the original context because it's possible that
        // the user continued to type text after the suggestion was made
        const currentCursor = value.context.editor.getCursor();
        const linkOfCursor = this.getGeolinkOfCursor(
            currentCursor,
            value.context.editor,
        );
        if (!linkOfCursor) return;
        const finalResult = `[${value.context.query}](geo:${value.location.lat},${value.location.lng})`;
        value.context.editor.replaceRange(
            finalResult,
            { line: currentCursor.line, ch: linkOfCursor.index },
            { line: currentCursor.line, ch: linkOfCursor.linkEnd },
        );
        value.context.editor.setCursor({
            line: currentCursor.line,
            ch: linkOfCursor.index + finalResult.length,
        });
        void this.verifyFrontMatterAfterSelect(value);
    }

    private async verifyFrontMatterAfterSelect(value: SuggestInfo) {
        if (
            await utils.verifyOrAddFrontMatterForInline(
                this.app,
                value.context.editor,
                value.context.file,
                this.settings,
            )
        )
            new Notice(
                "The note's front matter was updated to denote locations are present",
            );
    }

    /**
     * Inspects `cursor.line` for an empty/unfinished `[label](geo:)` link whose
     * `[label]` span contains `cursor.ch`. Links that already include
     * coordinates after `geo:` are ignored so external geocoding is never
     * triggered by navigating existing geolinks or regular Markdown links.
     *
     * @param cursor Editor cursor position to test.
     * @param editor Active Obsidian editor instance.
     * @returns Object with `index` (start column of `[`), `name` (label text), and `linkEnd` (exclusive end column after `)`), or `null` if the cursor is outside any unfinished geolink label.
     */
    getGeolinkOfCursor(cursor: EditorPosition, editor: Editor) {
        if (!this.initialized) this.init();
        const results = editor
            .getLine(cursor.line)
            .matchAll(this.cursorInsideGeolinkFinder);
        if (!results) return null;
        for (const result of results) {
            const linkName = result[1];
            if (
                cursor.ch >= result.index &&
                cursor.ch < result.index + linkName.length + 2
            )
                return {
                    index: result.index,
                    name: linkName,
                    linkEnd: result.index + result[0].length,
                };
        }
        return null;
    }

    /**
     * Executes an immediate geocoding search for `context.query` and attaches
     * `context` to each result. Normally invoked via `debouncedSearch`.
     *
     * @param context Active editor suggestion context holding the query string.
     * @returns Promise resolving to suggestion items enriched with `context`.
     */
    async doSearch(context: EditorSuggestContext): Promise<SuggestInfo[]> {
        const suggestions: SuggestInfo[] = [];
        const searchResults = await this.searcher.search(context.query);
        for (const result of searchResults)
            suggestions.push({
                ...result,
                context: context,
            });
        return suggestions;
    }

    /**
     * Geocodes each line of the current editor selection independently,
     * replacing the selection with `[<trimmedLine>](geo:<lat>,<lng>)` links
     * separated by blank lines for every line that yielded a result, and
     * updates the note's front matter if needed. Shows a `Notice` when no line
     * resolves to a location.
     *
     * @param editor Active Obsidian editor containing the text selection.
     * @param file Markdown file being edited, used when verifying inline-location front matter.
     */
    async selectionToLink(editor: Editor, file: TFile) {
        if (!this.initialized) this.init();
        let resultString = '';
        const selectionLines = editor.getSelection().split('\n');
        for (const line of selectionLines) {
            const results = await this.searcher.search(line);
            if (results && results.length > 0) {
                const firstResult = results[0];
                const location = firstResult.location;
                if (resultString.length > 0) resultString += '\n\n';
                resultString += `[${line.trim()}](geo:${location.lat},${location.lng})`;
            }
        }
        if (resultString) {
            editor.replaceSelection(resultString);
            if (
                await utils.verifyOrAddFrontMatterForInline(
                    this.app,
                    editor,
                    file,
                    this.settings,
                )
            )
                new Notice(
                    "The note's front matter was updated to denote locations are present",
                );
        } else {
            new Notice(
                `No location found for the term '${selectionLines.join(',')}'`,
            );
        }
    }
}
