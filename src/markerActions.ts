/**
 * @module markerActions
 * Modal-driven user actions for renaming existing `FileMarker` instances and creating new
 * inline markers inside vault notes.
 */

import { App, TFile } from 'obsidian';

import { type FileMarker } from 'src/fileMarker';
import type { LatLngLike } from 'src/geo/latLng';
import type MapViewPlugin from 'src/main';
import { type PluginSettings } from 'src/settings';
import { SvelteModal } from 'src/svelte';
import * as utils from 'src/utils';
import { appendGeolocationToNote, joinVaultPath } from 'src/utils';
import TextBoxDialog from './components/TextBoxDialog.svelte';

/**
 * Open a text-input modal to rename an existing marker.
 *
 * For frontmatter markers, confirming renames the underlying vault file via `app.fileManager.renameFile`
 * while preserving its parent folder and extension. For inline markers, confirming updates the
 * Markdown link label in place via `updateInlineGeolocation`.
 * @param marker The marker to rename.
 * @param settings Current Map View plugin settings passed to the modal host.
 * @param app Obsidian `App` instance used for modal display and vault edits.
 * @param plugin Active `MapViewPlugin` instance passed to `SvelteModal`.
 * @returns A promise that resolves once the rename dialog has been opened (edits occur asynchronously on confirmation).
 */
export async function renameMarker(
    marker: FileMarker,
    settings: PluginSettings,
    app: App,
    plugin: MapViewPlugin,
) {
    const dialog = new SvelteModal(TextBoxDialog, app, plugin, settings, {
        label: 'Select a name for the new marker:',
        description: marker.isFrontmatterMarker
            ? 'This will rename the file the marker is stored at.'
            : undefined,
        existingText: marker.name,
        onOk: (text: string) => {
            if (marker.isFrontmatterMarker) {
                const newFileName = `${text}.${marker.file.extension}`;
                const newPath = joinVaultPath(
                    marker.file.parent?.isRoot()
                        ? ''
                        : (marker.file.parent?.path ?? ''),
                    newFileName,
                );
                void app.fileManager.renameFile(marker.file, newPath);
            } else if (marker.geolocationMatch?.groups) {
                void utils.updateInlineGeolocation(
                    app,
                    marker.file,
                    marker.fileLocation,
                    marker.geolocationMatch,
                    marker.location,
                    text,
                );
            }
        },
    });
    dialog.open();
}

/**
 * Open a text-input modal prompting for a marker label, then append a new inline geolocation
 * link at the specified note and optional heading upon confirmation.
 * @param location WGS84 coordinate where the new marker should be placed.
 * @param file Target Markdown note that will receive the appended inline geolocation.
 * @param heading Optional heading text under which to insert the link, or `null` to append at the end of the note.
 * @param tags Inline tags to attach to the created geolocation link.
 * @param app Obsidian `App` instance used for modal display and vault writes.
 * @param settings Current Map View plugin settings controlling inline link formatting and frontmatter markers.
 * @param plugin Active `MapViewPlugin` instance passed to `SvelteModal`.
 * @returns A promise that resolves once the creation dialog has been opened (the note write runs asynchronously on confirmation).
 */
export async function createMarkerInFile(
    location: LatLngLike,
    file: TFile,
    heading: string | null,
    tags: string[],
    app: App,
    settings: PluginSettings,
    plugin: MapViewPlugin,
) {
    const dialog = new SvelteModal(TextBoxDialog, app, plugin, settings, {
        label: 'Select a name for the new marker:',
        existingText: 'New Marker',
        onOk: (text: string) => {
            void appendGeolocationToNote(
                file,
                heading,
                text,
                location,
                tags,
                app,
                settings,
            );
        },
    });
    dialog.open();
}
