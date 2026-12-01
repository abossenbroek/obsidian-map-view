/**
 * @module noteSelectDialog
 *
 * Modal picker for selecting a Markdown note from the vault.
 * Used in Edit Mode and related workflows to target a note for marker or path insertion.
 */
import { App, SuggestModal, TFile } from 'obsidian';

import type MapViewPlugin from 'src/main';
import { type PluginSettings } from 'src/settings';

interface SuggestModalWithChooser<T> {
    chooser?: {
        selectedItem: number;
        values: T[] | null;
    };
}

/**
 * Suggestion item wrapping a vault Markdown file for `NoteSelectDialog`.
 */
export class SuggestInfo {
    /** Matched Markdown file in the vault. */
    file: TFile;
}

/**
 * Obsidian `SuggestModal` that searches vault Markdown notes by basename,
 * orders matches by most recently modified (`stat.mtime`), and forwards both
 * Enter and Shift+Enter selections to a caller-supplied handler.
 */
export class NoteSelectDialog extends SuggestModal<SuggestInfo> {
    /** Callback invoked when the user confirms a note suggestion. */
    public customOnSelect: (
        selection: SuggestInfo,
        evt: MouseEvent | KeyboardEvent,
    ) => void;

    /**
     * Creates a note selection modal.
     * Registers a `keypress` listener on `inputEl` to support Shift+Enter
     * selection (which Obsidian's `SuggestModal` does not natively dispatch):
     * it reads the highlighted item from Obsidian's internal `chooser`,
     * invokes `onChooseSuggestion`, and closes the modal manually.
     *
     * @param app Obsidian application instance.
     * @param _plugin Map View plugin instance (reserved for uniform dialog constructor signatures).
     * @param _settings Plugin settings (reserved for uniform dialog constructor signatures).
     * @param action Callback invoked with the chosen `SuggestInfo` and triggering event.
     * @param title Placeholder prompt shown in the modal search input.
     */
    constructor(
        app: App,
        _plugin: MapViewPlugin,
        _settings: PluginSettings,
        action: (
            selection: SuggestInfo,
            evt: MouseEvent | KeyboardEvent,
        ) => void,
        title: string,
    ) {
        super(app);
        this.customOnSelect = action;

        this.setPlaceholder(title);
        const instructions = [{ command: 'enter', purpose: 'to use' }];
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
                    this as unknown as SuggestModalWithChooser<SuggestInfo>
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
     * Returns all vault Markdown files whose basename contains `query`
     * (case-insensitively), sorted by descending modification time (`mtime`).
     *
     * @param query Substring typed by the user in the modal search box.
     * @returns Matching note suggestions ordered newest-first.
     */
    getSuggestions(query: string) {
        const results: SuggestInfo[] = [];
        for (const file of this.app.vault.getMarkdownFiles()) {
            if (file.basename.toLowerCase().includes(query.toLowerCase())) {
                results.push({ file });
            }
        }
        results.sort((a, b) => b.file.stat.mtime - a.file.stat.mtime);
        return results;
    }

    /**
     * Renders a note suggestion row displaying the file's basename.
     *
     * @param value Suggestion item containing the candidate file.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: SuggestInfo, el: HTMLElement) {
        el.addClass('map-search-suggestion');
        el.appendText(value.file.basename);
    }

    /**
     * Forwards the chosen note suggestion to `customOnSelect`.
     *
     * @param value Selected note suggestion.
     * @param evt Mouse or keyboard event that triggered selection (including Shift+Enter).
     */
    onChooseSuggestion(value: SuggestInfo, evt: MouseEvent | KeyboardEvent) {
        this.customOnSelect(value, evt);
    }
}
