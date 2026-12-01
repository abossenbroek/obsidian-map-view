/**
 * @module simpleInputSuggest
 *
 * Generic text-input suggestion popover backed by a static list of string options.
 * Used by Map View UI fields that need lightweight case-insensitive substring completion.
 */
import { AbstractInputSuggest, App } from 'obsidian';

/**
 * Obsidian `AbstractInputSuggest` implementation that filters a fixed array of
 * string choices by case-insensitive substring match and invokes a callback on selection.
 */
export class SimpleInputSuggest extends AbstractInputSuggest<string> {
    private options: string[];
    private action: (selection: string) => void;

    /**
     * Attaches a string suggestion popover to an input element.
     *
     * @param app Obsidian application instance.
     * @param textInputEl Text input or contenteditable div that triggers suggestions.
     * @param options Candidate strings available for completion.
     * @param action Callback invoked with the chosen option string when selected.
     */
    constructor(
        app: App,
        textInputEl: HTMLInputElement | HTMLDivElement,
        options: string[],
        action: (selection: string) => void,
    ) {
        super(app, textInputEl);
        this.options = options;
        this.action = action;
    }

    /**
     * Filters `options` to those containing `query` (case-insensitively).
     *
     * @param query Current text value in the bound input element.
     * @returns Matching option strings in their original order.
     */
    protected getSuggestions(query: string) {
        return this.options.filter((option) =>
            option.toLowerCase().contains(query.toLowerCase()),
        );
    }

    /**
     * Dispatches the user's selected string to the configured callback.
     *
     * @param value Selected suggestion string.
     * @param _evt Originating mouse or keyboard event (unused).
     */
    selectSuggestion(value: string, _evt: MouseEvent | KeyboardEvent): void {
        this.action(value);
    }

    /**
     * Renders a suggestion entry as plain text inside the popover item element.
     *
     * @param value Suggestion string to display.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: string, el: HTMLElement): void {
        el.setText(value);
    }
}
