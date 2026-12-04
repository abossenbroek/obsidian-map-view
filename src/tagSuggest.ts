/**
 * @module tagSuggest
 *
 * Editor autocomplete provider for inline-location `tag:` annotations.
 * Activates exclusively on Markdown lines that already contain an inline
 * geolocation link so typing `tag:` in regular prose never pops up suggestions.
 */
import {
    App,
    Editor,
    type EditorPosition,
    EditorSuggest,
    type EditorSuggestContext,
    type EditorSuggestTriggerInfo,
    TFile,
} from 'obsidian';

import { matchInlineLocation } from 'src/fileMarker';
import MapViewPlugin from 'src/main';
import { getAllTagNames } from 'src/pluginHelpers';
import * as utils from 'src/utils';

class SuggestInfo {
    tagName: string;
    context: EditorSuggestContext;
}

/**
 * Obsidian `EditorSuggest` that completes `tag:<name>` tokens next to inline
 * geolocations using the vault's known tag vocabulary.
 */
export class TagSuggest extends EditorSuggest<SuggestInfo> {
    private plugin: MapViewPlugin;

    /**
     * Creates an inline-location tag suggester.
     *
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance used to gather known vault tags.
     */
    constructor(app: App, plugin: MapViewPlugin) {
        super(app);
        this.plugin = plugin;
    }

    /**
     * Checks whether the cursor sits inside a `tag:` token on a line that
     * contains an inline location (`matchInlineLocation`).
     * Short-circuits and returns `null` if the line has no inline location,
     * preventing spurious completions in normal note text.
     *
     * @param cursor Current editor cursor position.
     * @param editor Active Obsidian editor instance.
     * @param _file Active Markdown file (unused).
     * @returns Trigger span and partial tag query, or `null` when not applicable.
     */
    onTrigger(
        cursor: EditorPosition,
        editor: Editor,
        _file: TFile,
    ): EditorSuggestTriggerInfo | null {
        const line = editor.getLine(cursor.line);
        // Start by verifying that the current line has an inline location.
        // If it doesn't, we don't wanna trigger the completion even if the user
        // starts typing 'tag:'
        const hasLocationMatch = matchInlineLocation(line);
        if (!hasLocationMatch || hasLocationMatch.length == 0) return null;
        const tagMatch = utils.getTagUnderCursor(line, cursor.ch);
        if (tagMatch)
            return {
                start: { line: cursor.line, ch: tagMatch.index },
                end: {
                    line: cursor.line,
                    ch: tagMatch.index + tagMatch[0].length,
                },
                query: tagMatch[1],
            };
        return null;
    }

    /**
     * Returns all known vault tags (with any leading `#` stripped) matching
     * `context.query` via case-insensitive substring comparison.
     *
     * @param context Active editor suggestion context holding the partial tag query.
     * @returns Matching tag suggestions paired with `context`.
     */
    getSuggestions(context: EditorSuggestContext): SuggestInfo[] {
        const noPound = (tagName: string) => {
            return tagName.startsWith('#') ? tagName.substring(1) : tagName;
        };
        const tagQuery = context.query ?? '';
        // Find all tags that include the query
        const matchingTags = getAllTagNames(this.app, this.plugin)
            .map((value) => noPound(value))
            .filter((value) =>
                value.toLowerCase().includes(tagQuery.toLowerCase()),
            );
        return matchingTags.map((tagName) => {
            return {
                tagName: tagName,
                context: context,
            };
        });
    }

    /**
     * Renders a tag suggestion row displaying the normalized tag name (without `#`).
     *
     * @param value Tag suggestion item to render.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: SuggestInfo, el: HTMLElement) {
        el.setText(value.tagName);
    }

    /**
     * Replaces the triggered `tag:` range in the editor with `tag:<tagName> `.
     *
     * @param value Selected tag suggestion and editor context.
     * @param _evt Originating mouse or keyboard event (unused).
     */
    selectSuggestion(value: SuggestInfo, _evt: MouseEvent | KeyboardEvent) {
        const linkResult = `tag:${value.tagName} `;
        value.context.editor.replaceRange(
            linkResult,
            value.context.start,
            value.context.end,
        );
    }
}
