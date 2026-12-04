/**
 * @module newPresetDialog
 *
 * Modal dialog for naming and persisting the current `MapState` as a saved preset.
 * Handles overwrite warnings, reserved name validation (`"Default"`), and
 * updating the view's preset selector after saving.
 */
import { App, ButtonComponent, Modal, TextComponent } from 'obsidian';
import MapViewPlugin from 'src/main';
import { type MapState } from 'src/mapState';
import { type PluginSettings } from 'src/settings';

/**
 * Obsidian modal prompting the user for a preset name to save or overwrite a
 * `MapState` entry in `settings.savedStates`.
 */
export class NewPresetDialog extends Modal {
    private plugin: MapViewPlugin;
    private settings: PluginSettings;
    private stateToSave: MapState;
    private callback: (index: string) => void;

    /**
     * Creates a new preset save dialog.
     *
     * @param app Obsidian application instance.
     * @param stateToSave Snapshot of the map state to persist under the chosen name.
     * @param plugin Active Map View plugin instance used to persist settings.
     * @param settings Plugin settings object whose `savedStates` array will be updated.
     * @param callback Invoked after saving with the 1-based string index of the saved preset (index `"0"` is reserved for the default state in UI controls).
     */
    constructor(
        app: App,
        stateToSave: MapState,
        plugin: MapViewPlugin,
        settings: PluginSettings,
        callback: (index: string) => void,
    ) {
        super(app);
        this.plugin = plugin;
        this.settings = settings;
        this.stateToSave = stateToSave;
        this.callback = callback;
    }

    /**
     * Builds the preset name input, overwrite warning status label, and
     * Save/Cancel buttons. Disables saving when the name is empty or `"Default"`,
     * binds Enter to trigger Save, updates an existing preset in-place on name
     * collision, persists settings, and notifies `callback` with the 1-based preset index.
     */
    onOpen() {
        let statusLabel: HTMLDivElement = null;
        const grid = this.contentEl.createDiv({ cls: 'newPresetDialogGrid' });
        const row1 = grid.createDiv({ cls: 'newPresetDialogLine' });
        grid.createDiv({ cls: 'newPresetDialogLine' });
        const row3 = grid.createDiv({ cls: 'newPresetDialogLine' });
        const name = new TextComponent(row1).onChange((value) => {
            if (value == 'Default' || value.length === 0)
                saveButton.disabled = true;
            else saveButton.disabled = false;
            if (this.findPresetByName(value))
                statusLabel.setText(
                    "Clicking 'Save' will overwrite an existing preset.",
                );
            else statusLabel.setText('');
        });
        name.inputEl.addClass('mv-new-preset-input');
        name.inputEl.addEventListener('keypress', (ev: KeyboardEvent) => {
            if (ev.key == 'Enter') saveButton.buttonEl.click();
        });
        const saveButton = new ButtonComponent(row3)
            .setButtonText('Save')
            .onClick(async () => {
                const existingPreset = this.findPresetByName(name.getValue());
                let newState = { ...this.stateToSave, name: name.getValue() };
                if (existingPreset) {
                    Object.assign(existingPreset, newState);
                    newState = existingPreset;
                } else {
                    this.settings.savedStates.push(newState);
                }
                await this.plugin.saveSettings();
                // Update the presets list
                const presetIndex = this.settings.savedStates.indexOf(newState);
                // Select the new preset in the view's controls
                this.callback((presetIndex + 1).toString());
                this.close();
            });
        new ButtonComponent(row3).setButtonText('Cancel').onClick(() => {
            this.close();
        });
        statusLabel = row3.createDiv();
        name.onChanged();
        name.inputEl.focus();
    }

    /**
     * Finds an existing saved preset with an exact matching name.
     *
     * @param name Exact preset name to look up.
     * @returns Matching saved `MapState`, or `undefined` if no preset has that name.
     */
    findPresetByName(name: string) {
        return this.settings.savedStates?.find(
            (preset) => preset.name === name,
        );
    }
}
