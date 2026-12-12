/**
 * @module menus
 *
 * Context menu builders for Map View across editor notes, map canvases,
 * markers, and GeoJSON/GPX path layers.
 * Enforces an explicit external URL protocol allowlist (`https:`, `http:`,
 * `geo:`), validates finite coordinates before external launches, gates quick
 * pin-drop actions by view settings and map lock state, and patches Obsidian
 * `MenuItem` DOM nodes to support middle-click open modes.
 */
import type { GeoJSON } from 'geojson';

import {
    App,
    Editor,
    Menu,
    MenuItem,
    Notice,
    type Pos,
    TAbstractFile,
    TFile,
} from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import { FileMarker } from 'src/fileMarker';
import { GeoLatLng, type LatLngLike } from 'src/geo/latLng';
import { createGeoJsonInFile, GeoJsonLayer } from 'src/geojsonLayer';
import { LocationSearchDialog } from 'src/locationSearchDialog';
import { LocationSuggest } from 'src/locationSuggest';
import MapViewPlugin from 'src/main';
import { MapContainer } from 'src/mapContainer';
import { type MapState } from 'src/mapState';
import { createMarkerInFile, renameMarker } from 'src/markerActions';
import { getMarkerFromUser } from 'src/markerSelectDialog';
import { doRouting } from 'src/routing';
import * as settings from 'src/settings';
import { type PluginSettings } from 'src/settings';
import { SvelteModal } from 'src/svelte';
import { UrlConvertor } from 'src/urlConvertor';
import * as utils from 'src/utils';
import ImportDialog from './components/ImportDialog.svelte';
import TextBoxDialog from './components/TextBoxDialog.svelte';

/**
 * Adds a "Show on map" menu item (with left-, Ctrl-, and middle-click open-mode
 * support) when `geolocation` is truthy.
 *
 * @param menu Target Obsidian context menu.
 * @param geolocation Coordinates to focus on the map; no item is added if falsy.
 * @param file Source note associated with the geolocation.
 * @param editorLine Zero-based editor line number of the geolocation, if applicable.
 * @param plugin Active Map View plugin instance.
 * @param settings Plugin settings determining click/Ctrl/middle-click open behavior.
 * @param markerIdToHighlight Optional marker ID to highlight once the map opens.
 */
export function addShowOnMap(
    menu: Menu,
    geolocation: GeoLatLng | LatLngLike,
    file: TAbstractFile,
    editorLine: number,
    plugin: MapViewPlugin,
    settings: PluginSettings,
    markerIdToHighlight: string = null,
) {
    if (geolocation) {
        const target =
            geolocation instanceof GeoLatLng
                ? geolocation
                : GeoLatLng.from(geolocation);
        menu.addItem((item: MenuItem) => {
            item.setTitle('Show on map');
            item.setSection('mapview');
            item.setIcon('globe');
            const openFunc = async (evt: MouseEvent) =>
                await plugin.openMapWithLocation(
                    target,
                    utils.mouseEventToOpenMode(settings, evt, 'openMap'),
                    file,
                    editorLine,
                    evt.shiftKey,
                    markerIdToHighlight,
                );
            item.onClick(openFunc);
            addPatchyMiddleClickHandler(item, menu, openFunc);
        });
    }
}

const ALLOWED_EXTERNAL_PROTOCOLS = new Set(['https:', 'http:', 'geo:']);

/**
 * Validates `rawUrl` against the strict external protocol allowlist
 * (`https:`, `http:`, `geo:`) and opens it in a new window with
 * `noopener,noreferrer`. Displays a `Notice` and blocks navigation for
 * malformed URLs or disallowed schemes (such as `javascript:`, `file:`, or
 * `obsidian:`).
 *
 * @param rawUrl Candidate external URL string to validate and open.
 * @returns `true` if the URL passed validation and `window.open` was invoked; `false` if blocked.
 */
export function openSafeExternalUrl(rawUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        new Notice('Blocked invalid external URL.');
        return false;
    }
    if (!ALLOWED_EXTERNAL_PROTOCOLS.has(parsed.protocol)) {
        new Notice(
            `Blocked external URL with unsupported protocol: ${parsed.protocol}`,
        );
        return false;
    }
    window.open(parsed.href, '_blank', 'noopener,noreferrer');
    return true;
}

/**
 * Adds "Open with default app" (`geo:lat,lng`, guarded for finite coordinates)
 * and all user-configured "Open in ..." items when `geolocation` is truthy.
 *
 * @param menu Target Obsidian context menu.
 * @param geolocation Coordinates to open externally; no items are added if falsy.
 * @param name Optional place or note name substituted into `{name}` URL templates.
 * @param settings Plugin settings providing the `openIn` template list.
 */
export function addOpenWith(
    menu: Menu,
    geolocation: GeoLatLng | LatLngLike,
    name: string,
    settings: settings.PluginSettings,
) {
    if (geolocation) {
        menu.addItem((item: MenuItem) => {
            item.setTitle('Open with default app');
            item.setIcon('map-pin');
            item.setSection('mapview');
            item.onClick((_ev) => {
                if (
                    !Number.isFinite(geolocation.lat) ||
                    !Number.isFinite(geolocation.lng)
                ) {
                    new Notice('Cannot open location: invalid coordinates.');
                    return;
                }
                openSafeExternalUrl(
                    `geo:${encodeURIComponent(geolocation.lat.toString())},${encodeURIComponent(geolocation.lng.toString())}`,
                );
            });
        });
        // Populate menu items from user defined "Open In" strings
        populateOpenInItems(menu, geolocation, name, settings);
    }
}

/**
 * Populates `menu` with user-configured "Open in ..." items from
 * `settings.openIn`, URL-encoding `{x}` (latitude), `{y}` (longitude), and
 * `{name}` placeholders and opening each result via `openSafeExternalUrl`.
 * Silently skips if either coordinate is non-finite or an entry lacks a name
 * or URL pattern.
 *
 * @param menu Target Obsidian context menu.
 * @param location Geolocation coordinates substituted into `{x}` and `{y}`.
 * @param name Optional label substituted into `{name}` (defaults to empty string when falsy).
 * @param settings Plugin settings providing `openIn` definitions.
 */
export function populateOpenInItems(
    menu: Menu,
    location: GeoLatLng | LatLngLike,
    name: string,
    settings: settings.PluginSettings,
) {
    if (!Number.isFinite(location.lat) || !Number.isFinite(location.lng))
        return;
    const encodedLat = encodeURIComponent(location.lat.toString());
    const encodedLng = encodeURIComponent(location.lng.toString());
    const encodedName = encodeURIComponent(name || '');
    for (const setting of settings.openIn) {
        if (!setting.name || !setting.urlPattern) continue;
        const fullUrl = setting.urlPattern
            .replace(/{x}/g, encodedLat)
            .replace(/{y}/g, encodedLng)
            .replace(/{name}/g, encodedName);
        menu.addItem((item: MenuItem) => {
            item.setTitle(`Open in ${setting.name}`);
            item.setIcon('map-pin');
            item.setSection('mapview');
            item.onClick((_ev) => {
                openSafeExternalUrl(fullUrl);
            });
        });
    }
}

/**
 * Adds an "Add geolocation (front matter)" item that opens a
 * `LocationSearchDialog` configured to write the chosen coordinates into
 * `file`'s front matter.
 *
 * @param menu Target Obsidian context menu.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 * @param editor Active Obsidian editor for `file`.
 * @param file Target Markdown note whose front matter will be updated.
 * @param settings Plugin settings.
 */
export function addGeolocationToNote(
    menu: Menu,
    app: App,
    plugin: MapViewPlugin,
    editor: Editor,
    file: TFile,
    settings: settings.PluginSettings,
) {
    menu.addItem((item: MenuItem) => {
        item.setTitle('Add geolocation (front matter)');
        item.setSection('mapview');
        item.setIcon('map-pin-plus');
        item.onClick(async (_evt: MouseEvent) => {
            const dialog = new LocationSearchDialog(
                app,
                plugin,
                settings,
                'addToNote',
                'Add geolocation to note',
                editor,
                file,
            );
            dialog.open();
        });
    });
}

/**
 * Adds a "Focus '<note>' in Map View" item that opens Map View filtered by the
 * configured `queryForFollowActiveNote` template for `file`.
 *
 * @param menu Target Obsidian context menu.
 * @param file Markdown note to focus in Map View.
 * @param settings Plugin settings supplying the follow-active-note query template and open mode.
 * @param plugin Active Map View plugin instance.
 */
export function addFocusNoteInMapView(
    menu: Menu,
    file: TFile,
    settings: settings.PluginSettings,
    plugin: MapViewPlugin,
) {
    menu.addItem((item: MenuItem) => {
        const fileName = utils.trimmedFileName(file);
        item.setTitle(`Focus '${fileName}' in Map View`);
        item.setIcon('map-pinned');
        item.setSection('mapview');
        const openFunc = async (evt: MouseEvent) =>
            await plugin.openMapWithState(
                {
                    query: utils.replaceFollowActiveNoteQuery(file, settings),
                } as MapState,
                utils.mouseEventToOpenMode(settings, evt, 'openMap'),
                true,
            );
        item.onClick(openFunc);
        addPatchyMiddleClickHandler(item, menu, openFunc);
    });
}

/**
 * Adds editor context menu actions for converting text or URLs into inline
 * geolocations: geosearch of the active selection (when non-empty), URL
 * conversion at the cursor (when matched by a parsing rule), and "Paste as
 * geolocation" from the system clipboard.
 *
 * @param app Obsidian application instance.
 * @param menu Target editor context menu.
 * @param editor Active Obsidian editor instance.
 * @param file Markdown file currently open in `editor`.
 * @param suggestor `LocationSuggest` instance used to geocode selected text lines.
 * @param urlConvertor `UrlConvertor` instance used to match and parse geolocation URLs.
 * @param settings Plugin settings.
 */
export function addUrlConversionItems(
    app: App,
    menu: Menu,
    editor: Editor,
    file: TFile,
    suggestor: LocationSuggest,
    urlConvertor: UrlConvertor,
    settings: PluginSettings,
) {
    if (editor.getSelection()) {
        // If there is text selected, add a menu item to convert it to coordinates using geosearch
        menu.addItem((item: MenuItem) => {
            item.setTitle('Convert to geolocation (geosearch)');
            item.setIcon('search');
            item.setSection('mapview');
            item.onClick(
                async () => await suggestor.selectionToLink(editor, file),
            );
        });
    }

    if (urlConvertor.hasMatchInLine(editor))
        // If the line contains a recognized geolocation that can be converted from a URL parsing rule
        menu.addItem((item: MenuItem) => {
            item.setTitle('Convert to geolocation');
            item.setIcon('search');
            item.setSection('mapview');
            item.onClick(async () => {
                await urlConvertor.convertUrlAtCursorToGeolocation(
                    editor,
                    file,
                );
            });
        });

    menu.addItem((item: MenuItem) => {
        item.setTitle('Paste as geolocation');
        item.setSection('mapview');
        item.setIcon('clipboard-x');
        item.onClick(async () => {
            const clipboard = await navigator.clipboard.readText();
            let clipboardLocation =
                urlConvertor.parseLocationFromUrl(clipboard);
            if (clipboardLocation instanceof Promise)
                clipboardLocation = await clipboardLocation;
            if (clipboardLocation)
                await utils.insertLocationToEditor(
                    app,
                    clipboardLocation.location,
                    editor,
                    file,
                    settings,
                );
        });
    });
}

/**
 * Adds an "Embed a Map View" item that launches the quick-embed picker for `editor`.
 *
 * @param menu Target editor context menu.
 * @param plugin Active Map View plugin instance.
 * @param editor Active Obsidian editor receiving the embedded map block.
 */
export function addEmbed(menu: Menu, plugin: MapViewPlugin, editor: Editor) {
    menu.addItem((item: MenuItem) => {
        item.setTitle('Embed a Map View');
        item.setSection('mapview');
        item.setIcon('log-in');
        item.onClick(() => {
            plugin.openQuickEmbed(editor);
        });
    });
}

/**
 * Adds "New note here (inline)" and "New note here (front matter)" items that
 * create a new note at `geolocation` using the configured filename format,
 * folder, and template, then open it at the returned cursor position.
 *
 * @param menu Target map context menu.
 * @param geolocation Coordinates stored in the newly created note.
 * @param mapContainer Map view container used to open the created note.
 * @param settings Plugin settings providing note creation templates and open modes.
 * @param app Obsidian application instance.
 */
export function addNewNoteItems(
    menu: Menu,
    geolocation: GeoLatLng | LatLngLike,
    mapContainer: MapContainer,
    settings: settings.PluginSettings,
    app: App,
) {
    const locationString = `${geolocation.lat},${geolocation.lng}`;
    menu.addItem((item: MenuItem) => {
        item.setTitle('New note here (inline)');
        item.setIcon('edit');
        item.setSection('new');
        const openFunc = async (ev: MouseEvent) => {
            const newFileName = utils.formatWithTemplates(
                settings.newNoteNameFormat,
            );
            const [file, cursorPos] = await utils.newNote(
                app,
                'multiLocation',
                settings.newNotePath,
                newFileName,
                locationString,
                settings.frontMatterKey,
                settings.newNoteTemplate,
            );
            await mapContainer.goToFile(
                file,
                utils.mouseEventToOpenMode(settings, ev, 'openNote'),
                async (editor) =>
                    utils.goToEditorLocation(editor, cursorPos, false),
            );
        };
        item.onClick(openFunc);
        addPatchyMiddleClickHandler(item, menu, openFunc);
    });
    menu.addItem((item: MenuItem) => {
        item.setTitle('New note here (front matter)');
        item.setIcon('edit');
        item.setSection('new');
        const openFunc = async (ev: MouseEvent) => {
            const newFileName = utils.formatWithTemplates(
                settings.newNoteNameFormat,
            );
            const [file, cursorPos] = await utils.newNote(
                app,
                'singleLocation',
                settings.newNotePath,
                newFileName,
                locationString,
                settings.frontMatterKey,
                settings.newNoteTemplate,
            );
            await mapContainer.goToFile(
                file,
                utils.mouseEventToOpenMode(settings, ev, 'openNote'),
                async (editor) =>
                    utils.goToEditorLocation(editor, cursorPos, false),
            );
        };
        item.onClick(openFunc);
        addPatchyMiddleClickHandler(item, menu, openFunc);
    });
}

/**
 * Adds clipboard copy items for `geolocation`: an inline Markdown geolink
 * (prompting for a marker label via `TextBoxDialog`) and a YAML front-matter
 * block.
 *
 * @param menu Target context menu.
 * @param geolocation Coordinates to format and copy to the clipboard.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 * @param settings Plugin settings forwarded to `SvelteModal`.
 */
export function addCopyGeolocationItems(
    menu: Menu,
    geolocation: GeoLatLng | LatLngLike,
    app: App,
    plugin: MapViewPlugin,
    settings: PluginSettings,
) {
    const locationString = `${geolocation.lat},${geolocation.lng}`;
    menu.addItem((item: MenuItem) => {
        item.setTitle(`Copy geolocation`);
        item.setIcon('copy');
        item.setSection('copy');
        item.onClick((_ev) => {
            const dialog = new SvelteModal(
                TextBoxDialog,
                app,
                plugin,
                settings,
                {
                    label: 'Select a name for the new marker:',
                    existingText: '',
                    onOk: (text: string) => {
                        void navigator.clipboard.writeText(
                            `[${text}](geo:${locationString})`,
                        );
                    },
                },
            );
            dialog.open();
        });
    });
    menu.addItem((item: MenuItem) => {
        item.setTitle(`Copy geolocation as front matter`);
        item.setIcon('copy');
        item.setSection('copy');
        item.onClick((_ev) => {
            void navigator.clipboard.writeText(
                `---\nlocation: "${locationString}"\n---\n\n`,
            );
        });
    });
}

/**
 * Adds a "Focus N geolocation(s) in Map View" item that opens Map View with a
 * `path:"..." AND lines:from-to` query scoped to the selected line range.
 *
 * @param menu Target editor context menu.
 * @param file Markdown note containing the selected lines.
 * @param fromLine Starting line number of the selection.
 * @param toLine Ending line number of the selection.
 * @param numLocations Number of geolocations found in the selected range (used for singular/plural title).
 * @param plugin Active Map View plugin instance.
 * @param settings Plugin settings determining open mode.
 */
export function addFocusLinesInMapView(
    menu: Menu,
    file: TFile,
    fromLine: number,
    toLine: number,
    numLocations: number,
    plugin: MapViewPlugin,
    settings: settings.PluginSettings,
) {
    menu.addItem((item: MenuItem) => {
        item.setTitle(
            `Focus ${numLocations} ${
                numLocations > 1 ? 'geolocations' : 'geolocation'
            } in Map View`,
        );
        item.setIcon('map-pinned');
        item.setSection('mapview');
        const openFunc = async (evt: MouseEvent) =>
            await plugin.openMapWithState(
                {
                    query: `path:"${file.path}" AND lines:${fromLine}-${toLine}`,
                } as MapState,
                utils.mouseEventToOpenMode(settings, evt, 'openMap'),
                true,
            );
        item.onClick(openFunc);
        addPatchyMiddleClickHandler(item, menu, openFunc);
    });
}

/**
 * Adds an "Import geolocations from file..." item that opens `ImportDialog`
 * targeting `editor` and `file`.
 *
 * @param menu Target editor context menu.
 * @param editor Active Obsidian editor instance.
 * @param file Markdown note into which imported geolocations will be written.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 * @param settings Plugin settings forwarded to `SvelteModal`.
 */
export function addImport(
    menu: Menu,
    editor: Editor,
    file: TFile,
    app: App,
    plugin: MapViewPlugin,
    settings: settings.PluginSettings,
) {
    menu.addItem((item: MenuItem) => {
        item.setTitle('Import geolocations from file...');
        item.setIcon('map-pin-plus-inside');
        item.setSection('mapview');
        item.onClick(async (_evt: MouseEvent) => {
            const dialog = new SvelteModal(
                ImportDialog,
                app,
                plugin,
                settings,
                { editor, file },
            );
            dialog.open();
        });
    });
}

/**
 * Adds an "Open note" item for a `FileMarker` supporting left-, Ctrl-, and
 * middle-click open modes.
 *
 * @param mapContainer Map container used to navigate to the marker's note.
 * @param fileMarker Target marker whose backing note will be opened.
 * @param menu Target marker context menu.
 * @param settings Plugin settings determining note open behavior.
 */
export function populateOpenNote(
    mapContainer: MapContainer,
    fileMarker: FileMarker,
    menu: Menu,
    settings: PluginSettings,
) {
    menu.addItem((item: MenuItem) => {
        item.setTitle('Open note');
        item.setIcon('file');
        item.setSection('open-note');
        item.onClick(async (evt: MouseEvent) => {
            await mapContainer.goToMarker(
                fileMarker,
                utils.mouseEventToOpenMode(settings, evt, 'openNote'),
                true,
            );
        });
        addPatchyMiddleClickHandler(item, menu, async (evt: MouseEvent) => {
            await mapContainer.goToMarker(
                fileMarker,
                utils.mouseEventToOpenMode(settings, evt, 'openNote'),
                true,
            );
        });
    });
}

/**
 * Adds a "Rename..." item that launches `renameMarker` for `fileMarker`.
 *
 * @param _mapContainer Owning map container (unused; retained for uniform marker-menu helper signatures).
 * @param fileMarker Marker to rename.
 * @param menu Target marker context menu.
 * @param settings Plugin settings.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 */
export function populateRename(
    _mapContainer: MapContainer,
    fileMarker: FileMarker,
    menu: Menu,
    settings: PluginSettings,
    app: App,
    plugin: MapViewPlugin,
) {
    menu.addItem((item: MenuItem) => {
        item.setTitle('Rename...');
        item.setIcon('folder-pen');
        item.setSection('open-note');
        item.onClick(async (_evt: MouseEvent) => {
            await renameMarker(fileMarker, settings, app, plugin);
        });
    });
}

/**
 * Adds a "Start Edit Mode" item for `fileMarker` when the marker has a backing
 * file and `mapContainer.viewSettings.showEdit` is enabled. Clicking enters
 * Edit Mode and opens the Edit section pre-targeted to `fileMarker.file`.
 *
 * @param mapContainer Owning map container.
 * @param fileMarker Marker whose file will be selected as the Edit Mode note.
 * @param menu Target marker context menu.
 * @param _settings Plugin settings (unused).
 * @param _app Obsidian application instance (unused).
 * @param _plugin Active Map View plugin instance (unused).
 */
export function addStartEditMode(
    mapContainer: MapContainer,
    fileMarker: FileMarker,
    menu: Menu,
    _settings: PluginSettings,
    _app: App,
    _plugin: MapViewPlugin,
) {
    if (!fileMarker.file) return;
    if (!mapContainer.viewSettings.showEdit) return;
    menu.addItem((item: MenuItem) => {
        item.setTitle('Start Edit Mode');
        item.setIcon('pencil');
        item.setSection('open-note');
        item.onClick(async (_evt: MouseEvent) => {
            mapContainer.highLevelSetViewState({ editMode: true });
            mapContainer.display.controls.openEditSection(fileMarker.file);
        });
    });
}

// The MenuItem object in the Obsidian API doesn't let us listen to a middle-click, so we patch around it
function addPatchyMiddleClickHandler(
    item: MenuItem,
    menu: Menu,
    handler: (ev: MouseEvent) => void | Promise<void>,
) {
    const itemDom = item.dom;
    if (itemDom) {
        itemDom.addEventListener('mousedown', (ev: MouseEvent) => {
            if (ev.button === 1) {
                menu.hide();
                void handler(ev);
            }
        });
    }
}

function extractLatLngLike(value: unknown): LatLngLike | null {
    if (!value || typeof value !== 'object') return null;
    if ('lat' in value && 'lng' in value) {
        if (typeof value.lat === 'number' && typeof value.lng === 'number') {
            return { lat: value.lat, lng: value.lng };
        }
    }
    return null;
}

function resolveRoutingSourceLatLng(source: unknown): LatLngLike | null {
    const direct = extractLatLngLike(source);
    if (direct) return direct;
    if (!source || typeof source !== 'object') return null;
    if ('location' in source) {
        const fromLocation = extractLatLngLike(source.location);
        if (fromLocation) return fromLocation;
    }
    if ('getLatLng' in source && typeof source.getLatLng === 'function') {
        return extractLatLngLike((source.getLatLng as () => unknown)());
    }
    return null;
}

/**
 * Adds routing actions for `geolocation`: "Mark as routing source", a "Route to
 * point" submenu whenever an explicit routing source or real-time GPS fix
 * exists, and "Route from..." to pick a source marker when no explicit routing
 * source is set yet.
 *
 * @param mapContainer Owning map container managing routing state.
 * @param geolocation Target coordinates for the routing actions; no items are added if falsy.
 * @param menu Target context menu.
 * @param settings Plugin settings providing external routing URL and GraphHopper profiles.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 * @param originalEvent Originating mouse event used to anchor the follow-up routing menu after picking a source marker.
 * @param existingLayer Optional geo layer at `geolocation` whose `name` labels the routing source marker.
 */
export function populateRouting(
    mapContainer: MapContainer,
    geolocation: GeoLatLng | LatLngLike,
    menu: Menu,
    settings: settings.PluginSettings,
    app: App,
    plugin: MapViewPlugin,
    originalEvent: MouseEvent,
    existingLayer?: BaseGeoLayer,
) {
    if (geolocation) {
        const target =
            geolocation instanceof GeoLatLng
                ? geolocation
                : GeoLatLng.from(geolocation);
        menu.addItem((item: MenuItem) => {
            item.setTitle('Mark as routing source');
            item.setSection('mapview');
            item.setIcon('flag');
            item.onClick(() => {
                mapContainer.setRoutingSource(target, existingLayer?.name);
            });
        });

        // We allow "route to point" either from the real-time location or an explicitly selected source
        if (
            mapContainer.display.routingSource ||
            mapContainer.lastRealTimeLocation !== null
        ) {
            menu.addItem((item: MenuItem) => {
                item.setTitle('Route to point');
                item.setSection('mapview');
                item.setIcon('milestone');
                const submenu = item.setSubmenu();
                populateRouteToPoint(mapContainer, target, submenu, settings);
            });
        }
        // If there is no explicitly-selected source, we may have added "route to point" from the GPS location, but still
        // show "route from"
        if (!mapContainer.display.routingSource) {
            menu.addItem((item: MenuItem) => {
                item.setTitle('Route from...');
                item.setSection('mapview');
                item.setIcon('milestone');
                item.onClick(async () => {
                    const result = await getMarkerFromUser(
                        mapContainer.getState().mapCenter,
                        'Select a marker for routing',
                        app,
                        plugin,
                        settings,
                    );
                    if (result) {
                        const [newSource, _] = result;
                        if (newSource && newSource instanceof FileMarker) {
                            mapContainer.setRoutingSource(
                                newSource.location,
                                newSource.name,
                            );
                            const menu = new Menu();
                            populateRouteToPoint(
                                mapContainer,
                                target,
                                menu,
                                settings,
                            );
                            menu.showAtMouseEvent(originalEvent);
                        }
                    }
                });
            });
        }
    }
}

/**
 * Populates `menu` with an external routing URL item (validated for finite
 * coordinates and opened via `openSafeExternalUrl`) plus one item per
 * comma-delimited GraphHopper profile configured in `settings`.
 * Prefers `mapContainer.display.routingSource` over `lastRealTimeLocation`.
 *
 * @param mapContainer Owning map container providing the routing origin.
 * @param geolocation Destination coordinates.
 * @param menu Target menu or submenu receiving routing items.
 * @param settings Plugin settings providing `routingUrl` and `routingGraphHopperProfiles`.
 * @throws If neither an explicit routing source nor a real-time GPS location is available.
 */
export function populateRouteToPoint(
    mapContainer: MapContainer,
    geolocation: GeoLatLng | LatLngLike,
    menu: Menu,
    settings: settings.PluginSettings,
) {
    // The first priority is to choose the user-selected routing source.
    // If there isn't any, we try the real-time (GPS) location.
    const routingSource =
        resolveRoutingSourceLatLng(mapContainer.display.routingSource) ??
        mapContainer.lastRealTimeLocation?.center ??
        null;
    if (!routingSource)
        throw Error('Called populateRouteToPoint with no routing source');
    menu.addItem((item: MenuItem) => {
        item.setTitle('With external service');
        item.onClick(() => {
            if (
                !Number.isFinite(routingSource.lat) ||
                !Number.isFinite(routingSource.lng) ||
                !Number.isFinite(geolocation.lat) ||
                !Number.isFinite(geolocation.lng)
            ) {
                new Notice('Cannot open route: invalid coordinates.');
                return;
            }
            const routingTemplate = settings.routingUrl;
            const url = routingTemplate
                .replace(
                    /{x0}/g,
                    encodeURIComponent(routingSource.lat.toString()),
                )
                .replace(
                    /{y0}/g,
                    encodeURIComponent(routingSource.lng.toString()),
                )
                .replace(
                    /{x1}/g,
                    encodeURIComponent(geolocation.lat.toString()),
                )
                .replace(
                    /{y1}/g,
                    encodeURIComponent(geolocation.lng.toString()),
                );
            openSafeExternalUrl(url);
        });
    });
    const profiles = settings.routingGraphHopperProfiles.split(',');
    for (const profile of profiles) {
        const cleanedProfile = profile.trim();
        menu.addItem((item: MenuItem) => {
            item.setTitle(`GraphHopper: ${cleanedProfile}`);
            item.onClick(() => {
                void doRouting(
                    routingSource,
                    geolocation,
                    'graphhopper',
                    { profile: cleanedProfile },
                    mapContainer,
                    settings,
                );
            });
        });
    }
}

/**
 * Adds an "Add to Edit Mode note" item that inserts a new inline marker at
 * `geolocation` into the active Edit Mode target note. The item is disabled
 * unless Edit Mode is enabled and a target note (`editModeTools.noteToEdit`)
 * has been selected.
 *
 * @param menu Target map context menu.
 * @param geolocation Coordinates of the marker to append.
 * @param mapContainer Owning map container supplying Edit Mode state and tools.
 * @param settings Plugin settings.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 */
export function addMarkerAddToNote(
    menu: Menu,
    geolocation: GeoLatLng | LatLngLike,
    mapContainer: MapContainer,
    settings: settings.PluginSettings,
    app: App,
    plugin: MapViewPlugin,
) {
    const enabled =
        mapContainer.getState().editMode &&
        mapContainer.display.controls.editModeTools.noteToEdit;
    menu.addItem((item: MenuItem) => {
        item.setTitle('Add to Edit Mode note');
        item.setIcon('edit');
        item.setSection('new');
        item.setDisabled(!enabled);
        item.onClick(() => {
            const file = mapContainer.display.controls.editModeTools.noteToEdit;
            const heading =
                mapContainer.display.controls.editModeTools.noteHeading;
            const tags = mapContainer.display.controls.editModeTools.tags;
            void createMarkerInFile(
                geolocation,
                file,
                heading,
                tags,
                app,
                settings,
                plugin,
            );
        });
    });
}

/**
 * Adds an "Add to Edit Mode note" item that writes `geojson` as an inline code
 * block into the selected Edit Mode note, disabled unless Edit Mode is active
 * with a target note selected.
 *
 * @param menu Target path context menu.
 * @param geojson GeoJSON payload to serialize into the note.
 * @param mapContainer Owning map container supplying Edit Mode state and tools.
 * @param settings Plugin settings.
 * @param app Obsidian application instance.
 * @param _plugin Active Map View plugin instance (unused).
 * @param doAfterAdd Optional callback invoked immediately after scheduling insertion.
 */
export function addPathAddToNote(
    menu: Menu,
    geojson: GeoJSON,
    mapContainer: MapContainer,
    settings: settings.PluginSettings,
    app: App,
    _plugin: MapViewPlugin,
    doAfterAdd: () => void,
) {
    const enabled =
        mapContainer.getState().editMode &&
        mapContainer.display.controls.editModeTools.noteToEdit;
    menu.addItem((item: MenuItem) => {
        item.setTitle('Add to Edit Mode note');
        item.setIcon('edit');
        item.setDisabled(!enabled);
        item.onClick(() => {
            const file = mapContainer.display.controls.editModeTools.noteToEdit;
            const heading =
                mapContainer.display.controls.editModeTools.noteHeading;
            const tags = mapContainer.display.controls.editModeTools.tags;
            void createGeoJsonInFile(
                geojson,
                file,
                heading,
                tags,
                app,
                settings,
            );
            if (doAfterAdd) doAfterAdd();
        });
    });
}

/**
 * Populates the context menu for an empty spot on the map canvas.
 * Conditionally prepends "Drop pin here into note" only when
 * `mapContainer.viewSettings.showPinDropControls` is enabled and the map is not
 * locked (`!mapContainer.state?.lock`), followed by new-note creation,
 * Edit Mode insertion, clipboard copy, routing, and external "Open with" items.
 *
 * @param mapPopup Target map context menu.
 * @param geolocation Map coordinates where the context menu was invoked.
 * @param mapContainer Owning map container.
 * @param settings Plugin settings.
 * @param app Obsidian application instance.
 * @param plugin Active Map View plugin instance.
 * @param originalEvent Originating mouse event forwarded to routing submenus.
 */
export function addMapContextMenuItems(
    mapPopup: Menu,
    geolocation: GeoLatLng | LatLngLike,
    mapContainer: MapContainer,
    settings: settings.PluginSettings,
    app: App,
    plugin: MapViewPlugin,
    originalEvent: MouseEvent,
) {
    const target =
        geolocation instanceof GeoLatLng
            ? geolocation
            : GeoLatLng.from(geolocation);
    if (
        mapContainer.viewSettings.showPinDropControls &&
        !mapContainer.state?.lock
    ) {
        mapPopup.addItem((item: MenuItem) => {
            item.setTitle('Drop pin here into note');
            item.setIcon('map-pin-plus');
            item.setSection('new');
            item.onClick(() => {
                void mapContainer.dropPinAtLatLng(target, 'thumb');
            });
        });
    }
    addNewNoteItems(mapPopup, target, mapContainer, settings, app);
    addMarkerAddToNote(mapPopup, target, mapContainer, settings, app, plugin);
    addCopyGeolocationItems(mapPopup, target, app, plugin, settings);
    populateRouting(
        mapContainer,
        target,
        mapPopup,
        settings,
        app,
        plugin,
        originalEvent,
    );
    addOpenWith(mapPopup, target, null, settings);
}

/**
 * Populates the context menu for a `GeoJsonLayer` path: jumps to the inline
 * GeoJSON block definition when embedded in a note (`fileLocation > 0`), lists
 * vault notes linking/embedding a standalone path file (`!fileLocation`), and
 * offers "Reveal in file explorer" for non-Markdown path attachments.
 *
 * @param menu Target path context menu.
 * @param layer Clicked `GeoJsonLayer` instance.
 * @param _featureLayer Optional underlying feature/GPU layer handle (unused).
 * @param mouseEvent Originating mouse event used to resolve click/Ctrl/middle open modes.
 * @param mapContainer Owning map container.
 * @param settings Plugin settings.
 * @param app Obsidian application instance.
 * @param _plugin Active Map View plugin instance (unused).
 */
export function addPathContextMenuItems(
    menu: Menu,
    layer: GeoJsonLayer,
    _featureLayer: unknown,
    mouseEvent: MouseEvent,
    mapContainer: MapContainer,
    settings: settings.PluginSettings,
    app: App,
    _plugin: MapViewPlugin,
) {
    // In the case of an embedded JSON...
    if (layer.sourceType === 'geojson' && layer.fileLocation > 0) {
        menu.addItem((item: MenuItem) => {
            item.setTitle('Go to path definition');
            item.onClick(() => {
                void mapContainer.goToMarker(
                    layer,
                    utils.mouseEventToOpenMode(
                        settings,
                        mouseEvent,
                        'openNote',
                    ),
                    false,
                    // Move the cursor right before the GeoJSON in the file, so it will show the map preview and not the source code
                    -1,
                );
            });
        });
    }

    // In the case of a stand-alone file, try to list references to it
    if (layer.file && !layer.fileLocation) {
        const target = layer.file;
        type FoundFile = {
            file: TFile;
            position: Pos | null;
        };
        const results: FoundFile[] = [];
        for (const file of app.vault.getFiles()) {
            const linksFrom = app.metadataCache.getFileCache(file);
            const linksWithPosition = [
                ...(linksFrom?.links ?? []),
                ...(linksFrom?.embeds ?? []),
            ];
            for (const link of linksWithPosition) {
                if (link.link === target.name) {
                    results.push({ file: file, position: link.position });
                }
            }
            for (const link of [...(linksFrom?.frontmatterLinks ?? [])]) {
                if (link.link === target.name) {
                    results.push({ file: file, position: null });
                }
            }
        }
        if (results.length > 0) {
            const addRefernece = (
                menu: Menu,
                reference: FoundFile,
                isSingle: boolean,
            ) => {
                menu.addItem((item: MenuItem) => {
                    item.setTitle(
                        isSingle
                            ? `Open '${reference.file.basename}'`
                            : reference.file.basename,
                    );
                    item.onClick((evt) => {
                        const openMode = utils.mouseEventToOpenMode(
                            settings,
                            evt as MouseEvent,
                            'openNote',
                        );
                        void mapContainer.goToFile(
                            reference.file,
                            openMode,
                            async (editor) => {
                                await utils.goToEditorLocation(
                                    editor,
                                    reference.position
                                        ? reference.position.start.offset
                                        : null,
                                    false,
                                );
                            },
                        );
                    });
                });
            };
            // If there's just one reference to the file -- list it.
            // If there are more, show a submenu.
            if (results.length === 1) {
                addRefernece(menu, results[0], true);
            } else {
                menu.addItem((item: MenuItem) => {
                    item.setTitle('Go to reference...');
                    const submenu = item.setSubmenu();
                    for (const reference of results)
                        addRefernece(submenu, reference, false);
                });
            }
        }
    }

    // Finally, add an option to reveal non-notes in the file explorer
    if (layer.file && layer.file.extension !== 'md') {
        menu.addItem((item: MenuItem) => {
            item.setTitle('Reveal in file explorer');
            item.onClick(() => {
                if (!app.vault.config?.showUnsupportedFiles)
                    new Notice(
                        'Some file types can only be displayed if you turn on "detect all file extensions" in the Obsidian "Files and links" settings.',
                        60 * 1000,
                    );
                const fileExplorer =
                    app.internalPlugins?.getEnabledPluginById('file-explorer');
                fileExplorer?.revealInFolder(layer.file);
            });
        });
    }
}
