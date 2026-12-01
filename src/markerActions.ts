import * as leaflet from 'leaflet';
import { App, TFile } from 'obsidian';

import { type FileMarker } from 'src/fileMarker';
import { type PluginSettings } from 'src/settings';
import type MapViewPlugin from 'src/main';
import { SvelteModal } from 'src/svelte';
import { appendGeolocationToNote } from 'src/utils';
import * as utils from 'src/utils';
import TextBoxDialog from './components/TextBoxDialog.svelte';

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
                const parentName = marker.file.parent?.name ?? '';
                const fileName = `${text}.${marker.file.extension}`;
                const newPath = parentName
                    ? `${parentName}/${fileName}`
                    : fileName;
                void app.vault.rename(marker.file, newPath);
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

export async function createMarkerInFile(
    location: leaflet.LatLng,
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
