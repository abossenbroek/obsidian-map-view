/**
 * @module pluginHelpers
 * Lightweight workspace and vault-metadata helpers for locating an open Map View pane
 * and assembling the combined vocabulary of marker and vault tags for autocomplete.
 */
import { App, getAllTags } from 'obsidian';
import * as consts from 'src/consts';
import MapViewPlugin from 'src/main';
import { BaseMapView } from './baseMapView';

/**
 * Returns the first open workspace leaf registered under {@link consts.MAP_VIEW_NAME},
 * if one exists.
 *
 * @param app Obsidian App instance whose workspace leaves will be queried.
 * @returns The first open {@link BaseMapView} instance, or `undefined` if no map view is open.
 */
export function findOpenMapView(app: App) {
    const maps = app.workspace.getLeavesOfType(consts.MAP_VIEW_NAME);
    if (maps && maps.length > 0) return maps[0].view as BaseMapView;
}

/**
 * Collects all known tags across Map View markers (`plugin.allTags`, including inline
 * `tag:...` tags) and every Markdown file in the vault, adding newly discovered vault tags
 * into `plugin.allTags` as a side effect.
 *
 * @param app Obsidian App instance used to enumerate Markdown files and their cached metadata.
 * @param plugin Active Map View plugin instance whose `allTags` set is merged with vault tags.
 * @returns Alphabetically sorted array of unique tag strings.
 */
export function getAllTagNames(app: App, plugin: MapViewPlugin): string[] {
    // Start from all the known tags by markers (which may be inline tags or Obsidian tags), and add to that all
    // the known Obsidian tags, so we can suggest them to the user too
    const tags = plugin.allTags;
    const allFiles = app.vault.getMarkdownFiles();
    for (const file of allFiles) {
        const fileCache = app.metadataCache.getFileCache(file);
        const fileTagNames = getAllTags(fileCache) || [];
        for (const tag of fileTagNames) {
            tags.add(tag);
        }
    }
    const sortedTags = Array.from(tags).sort();
    return sortedTags;
}
