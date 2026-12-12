/**
 * @module markerSelectDialog
 *
 * Modal picker and async helper for selecting an existing `FileMarker` from the
 * plugin's `layerCache`, optionally sorted by distance from a reference map center.
 */
import { App, type Instruction, SuggestModal } from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import * as consts from 'src/consts';
import { FileMarker } from 'src/fileMarker';
import { GeoLatLng, type LatLngLike } from 'src/geo/latLng';
import MapViewPlugin from 'src/main';
import { type PluginSettings } from 'src/settings';

/**
 * Opens a `MarkerSelectDialog` and resolves once the user chooses a marker.
 * Note that the returned promise remains pending if the modal is dismissed
 * without making a selection (only selection invokes the resolve callback).
 *
 * @param center Optional map center used to sort marker candidates by ascending geodesic distance; pass `null` to preserve cache order.
 * @param title Placeholder prompt shown in the modal search input.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance providing `layerCache`.
 * @param settings Plugin settings forwarded to `MarkerSelectDialog`.
 * @param customInstuctions Additional keyboard instruction hints appended after the default Enter hint.
 * @returns Promise resolving to a `[layer, event]` tuple for the selected marker, or `null` if the chosen suggestion had no layer.
 */
export async function getMarkerFromUser(
    center: LatLngLike | null,
    title: string,
    app: App,
    plugin: MapViewPlugin,
    settings: PluginSettings,
    customInstuctions: Instruction[] = [],
): Promise<[BaseGeoLayer, MouseEvent | KeyboardEvent] | null> {
    return new Promise((resolve) => {
        const dialog = new MarkerSelectDialog(
            app,
            plugin,
            settings,
            (selection: SuggestInfo, evt: MouseEvent | KeyboardEvent) => {
                if (selection?.layer) {
                    resolve([selection.layer, evt]);
                } else {
                    resolve(null);
                }
            },
            title,
            center,
            customInstuctions,
        );
        dialog.open();
    });
}

interface SuggestModalWithChooser<T> {
    chooser?: {
        selectedItem: number;
        values: T[] | null;
    };
}

/**
 * Suggestion item wrapping an existing `FileMarker` for `MarkerSelectDialog`.
 */
export class SuggestInfo {
    /** Matched `FileMarker` layer from `plugin.layerCache`. */
    layer: FileMarker;
}

/**
 * Obsidian `SuggestModal` for choosing an existing `FileMarker` by name.
 * Filters `FileMarker` layers from `plugin.layerCache`, optionally sorts them
 * by distance to `sortByCenter`, caps results to `MAX_QUERY_SUGGESTIONS`, and
 * supports Shift+Enter selection via Obsidian's internal `chooser`.
 */
export class MarkerSelectDialog extends SuggestModal<SuggestInfo> {
    private plugin: MapViewPlugin;
    private sortByCenter: LatLngLike | null;

    /** Callback invoked when a marker suggestion is chosen. */
    public customOnSelect: (
        selection: SuggestInfo,
        evt: MouseEvent | KeyboardEvent,
    ) => void;

    /**
     * Creates a marker selection modal and binds a Shift+Enter `keypress`
     * workaround on `inputEl` to dispatch `onChooseSuggestion` and close the modal.
     *
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance whose `layerCache` supplies candidate markers.
     * @param _settings Plugin settings (reserved for uniform dialog constructor signatures).
     * @param action Callback invoked with the chosen `SuggestInfo` and triggering event.
     * @param title Placeholder prompt shown in the modal search input.
     * @param sortByCenter Optional coordinates used to sort matching markers closest-first.
     * @param customInstuctions Additional keyboard instruction hints appended after the default Enter hint.
     */
    constructor(
        app: App,
        plugin: MapViewPlugin,
        _settings: PluginSettings,
        action: (
            selection: SuggestInfo,
            evt: MouseEvent | KeyboardEvent,
        ) => void,
        title: string,
        sortByCenter: LatLngLike | null = null,
        customInstuctions: Instruction[] = [],
    ) {
        super(app);
        this.plugin = plugin;
        this.customOnSelect = action;
        this.sortByCenter = sortByCenter;

        this.setPlaceholder(title);
        const instructions = [{ command: 'enter', purpose: 'to use' }].concat(
            customInstuctions,
        );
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
     * Filters `FileMarker` layers in `plugin.layerCache` by case-insensitive
     * substring match on `layer.name`, sorts by distance to `sortByCenter` when
     * provided, and caps the result list at `MAX_QUERY_SUGGESTIONS`.
     *
     * @param query Substring typed by the user in the modal search box.
     * @returns Up to `MAX_QUERY_SUGGESTIONS` matching marker suggestions.
     */
    getSuggestions(query: string) {
        const results: SuggestInfo[] = [];
        for (const layer of this.plugin.layerCache.layers) {
            if (
                layer.name.toLowerCase().includes(query.toLowerCase()) &&
                layer instanceof FileMarker
            ) {
                results.push({ layer });
            }
        }
        if (this.sortByCenter) {
            const center = GeoLatLng.from(this.sortByCenter);
            results.sort(
                (a: SuggestInfo, b: SuggestInfo) =>
                    center.distanceTo(a.layer.location) -
                    center.distanceTo(b.layer.location),
            );
        }
        return results.slice(0, consts.MAX_QUERY_SUGGESTIONS);
    }

    /**
     * Renders a marker suggestion row displaying the marker's `name`.
     *
     * @param value Suggestion item containing the candidate marker.
     * @param el Container element for the suggestion row.
     */
    renderSuggestion(value: SuggestInfo, el: HTMLElement) {
        el.addClass('map-search-suggestion');
        el.appendText(value.layer.name);
    }

    /**
     * Forwards the chosen marker suggestion to `customOnSelect`.
     *
     * @param value Selected marker suggestion.
     * @param evt Mouse or keyboard event that triggered selection (including Shift+Enter).
     */
    onChooseSuggestion(value: SuggestInfo, evt: MouseEvent | KeyboardEvent) {
        this.customOnSelect(value, evt);
    }
}
