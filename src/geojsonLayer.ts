/**
 * @module geojsonLayer
 * Vector track and shape layer model (`GeoJsonLayer`) supporting standalone `.geojson`,
 * `.gpx`, `.kml`, and `.tcx` vault files as well as inline fenced ```` ```geojson ````
 * blocks inside Markdown notes, plus XML-to-GeoJSON conversion and persistence helpers.
 */

import * as leaflet from 'leaflet';
import { type PathOptions } from 'leaflet';
import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';
import * as toGeoJson from '@tmcw/togeojson';
import { type GeoJSON } from 'geojson';
import { App, Notice, TFile } from 'obsidian';

import { addTagsToLayer, BaseGeoLayer } from 'src/baseGeoLayer';
import type MapViewPlugin from 'src/main';
import * as regex from 'src/regex';
import { type PluginSettings } from 'src/settings';
import {
    appendToNoteAtHeadingOrEnd,
    djb2Hash,
    getHeadingAndBlockForFilePosition,
    hasFrontMatterLocations,
    makeInlineTagsList,
    verifyOrAddFrontMatterForInline,
} from 'src/utils';

/** Standalone vault file extensions parsed as geographic vector/track files. */
export const GEOJSON_FILE_FILTER = ['gpx', 'geojson', 'kml', 'tcx'];
/** All vault file extensions capable of containing GeoJSON layers (standalone formats plus Markdown notes with inline blocks). */
export const GEOJSON_EVERYTHING = GEOJSON_FILE_FILTER.concat(['md']);

/**
 * Geographic vector layer representing a GeoJSON path, polygon, or feature collection.
 * Embedded point features within the GeoJSON are surfaced separately at render time as {@link FloatingMarker} instances.
 */
export class GeoJsonLayer extends BaseGeoLayer {
    /** Per-`MapContainer` Leaflet GeoJSON layers keyed by container numeric ID. */
    public geoLayers: Map<number, leaflet.Layer> = new Map();
    /** Optional representative coordinate for the layer. */
    public location: leaflet.LatLng;
    /** Parsed GeoJSON payload rendered by Leaflet. */
    public geojson: GeoJSON;
    /** Leaflet vector styling options produced by {@link runDisplayRules}. */
    public pathOptions: PathOptions = {};
    /** Optional feature description extracted from GeoJSON `properties.desc`. */
    public text: string = '';
    /** Underlying source format class (`'geojson'` for editable JSON/inline blocks, `'gpx'` for XML track formats). */
    public sourceType: 'geojson' | 'gpx';

    /**
     * Construct a new `GeoJsonLayer` backed by a vault file and compute its initial ID.
     * @param file The vault file containing this GeoJSON/track layer.
     */
    constructor(file: TFile) {
        super(file);
        this.layerType = 'geojson';
        this.generateId();
    }

    /**
     * Recompute and assign this layer's deterministic {@link id} from its file name and inline offset/line.
     */
    generateId() {
        this.id = generateLayerId(
            this.file.name,
            this.fileLocation,
            this.fileLine,
        );
    }

    /**
     * Extract the southwest and northeast corners from the first bounded Leaflet layer in {@link geoLayers}.
     * @returns A two-element `[southWest, northEast]` coordinate array when valid bounds exist, or an empty array otherwise.
     */
    getBounds(): leaflet.LatLng[] {
        if (this.geoLayers && this.geoLayers.size > 0) {
            for (const firstLayer of this.geoLayers.values()) {
                if (
                    firstLayer &&
                    'getBounds' in firstLayer &&
                    typeof firstLayer.getBounds === 'function'
                ) {
                    const bounds = (
                        firstLayer as leaflet.FeatureGroup
                    ).getBounds();
                    if (bounds?.isValid()) {
                        return [bounds.getSouthWest(), bounds.getNorthEast()];
                    }
                }
                break;
            }
        }
        return [];
    }

    /**
     * Compare this layer to another layer by type, source file name, inline position, and tag array identity.
     * @param other Candidate geographic layer to compare against.
     * @returns `true` if `other` is a `GeoJsonLayer` matching file name, offset, line, and `tags` reference; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof GeoJsonLayer &&
            this.file.name === other.file.name &&
            this.fileLocation === other.fileLocation &&
            this.fileLine === other.fileLine &&
            this.tags === other.tags
        );
    }

    /**
     * Evaluate plugin display rules against this layer and store the resolved Leaflet {@link pathOptions}.
     * @param plugin Active `MapViewPlugin` providing `displayRulesCache`.
     */
    runDisplayRules(plugin: MapViewPlugin) {
        const [_, pathOptions] = plugin.displayRulesCache.runOn(this);
        this.pathOptions = pathOptions;
    }

    /**
     * Extract human-readable `extraName` (`properties.name`) and `text` (`properties.desc`)
     * from a top-level GeoJSON `Feature` or the first feature of a `FeatureCollection`.
     */
    populateMetadata() {
        if (!this.geojson) return;
        let properties: Record<string, unknown> | null | undefined;
        if (this.geojson.type === 'Feature') {
            properties = this.geojson.properties;
        } else if (
            this.geojson.type === 'FeatureCollection' &&
            this.geojson.features.length > 0
        ) {
            properties = this.geojson.features[0]?.properties;
        }
        if (properties) {
            this.extraName =
                typeof properties.name === 'string' ? properties.name : '';
            this.text =
                typeof properties.desc === 'string' ? properties.desc : '';
        }
    }
}

/** Grouping of a vault file with the `GeoJsonLayer` instances extracted from it. */
export type FileWithGeoJsons = {
    /** Source vault file. */
    file: TFile;
    /** Parsed GeoJSON layers belonging to `file`. */
    layers: GeoJsonLayer[];
};

/**
 * Compute a deterministic identifier for a `GeoJsonLayer` from its filename and optional inline location.
 * @param fileName File name (`TFile.name`) hashed via `djb2Hash`.
 * @param fileLocation Optional 0-based character offset of an inline GeoJSON block.
 * @param fileLine Optional 0-based line index fallback when `fileLocation` is absent.
 * @returns Deterministic layer ID string.
 */
function generateLayerId(
    fileName: string,
    fileLocation?: number,
    fileLine?: number,
): string {
    return (
        djb2Hash(fileName) +
        'loc-' +
        (fileLocation
            ? fileLocation
            : fileLine
              ? 'nofileloc' + fileLine
              : 'nofileline')
    );
}

/**
 * Convert raw text content of a supported track/vector format (`geojson`, `gpx`, `kml`, `tcx`)
 * into a GeoJSON object.
 *
 * XML formats are parsed via `DOMParser` and converted using `@tmcw/togeojson`; malformed XML
 * (`<parsererror>`) or JSON parse exceptions return `null` instead of throwing.
 * @param content Raw UTF-8 text of the track or GeoJSON file.
 * @param extension Lowercase file extension (`'geojson'`, `'gpx'`, `'kml'`, or `'tcx'`).
 * @returns Parsed `GeoJSON` object, or `null` if the extension is unsupported or parsing fails.
 */
export function convertToGeoJson(content: string, extension: string): GeoJSON {
    let geojson: GeoJSON = null;
    try {
        if (extension === 'geojson') {
            geojson = JSON.parse(content) as GeoJSON;
        } else if (
            extension === 'gpx' ||
            extension === 'kml' ||
            extension === 'tcx'
        ) {
            const DomParserCtor =
                typeof window !== 'undefined' ? window.DOMParser : DOMParser;
            const domParser = new DomParserCtor();
            const doc = domParser.parseFromString(content, 'application/xml');
            if (doc.getElementsByTagName('parsererror').length > 0) {
                return null;
            }
            geojson =
                extension === 'gpx'
                    ? toGeoJson.gpx(doc)
                    : extension === 'kml'
                      ? toGeoJson.kml(doc)
                      : toGeoJson.tcx(doc);
        }
    } catch (e) {
        console.error(`Error parsing path of type ${extension}:`, e);
    }
    return geojson;
}

/**
 * Parse standalone GeoJSON/GPX/KML/TCX files and inline ```` ```geojson ```` blocks inside
 * opted-in Markdown notes into styled `GeoJsonLayer` instances.
 * @param files Vault files to inspect (unsupported extensions are skipped).
 * @param settings Plugin settings controlling inline-location opt-in and debug timing logs.
 * @param app Obsidian `App` instance used for metadata lookups and vault reads.
 * @param plugin Active `MapViewPlugin` used to run display rules on all constructed layers.
 * @returns Promise resolving to all parsed and styled `GeoJsonLayer` instances.
 */
export async function buildGeoJsonLayers(
    files: TFile[],
    settings: PluginSettings,
    app: App,
    plugin: MapViewPlugin,
): Promise<BaseGeoLayer[]> {
    const layers: BaseGeoLayer[] = [];
    const startTime = settings.debug ? performance.now() : 0;
    for (const file of files) {
        if (file.extension === 'md') {
            const metadata = app.metadataCache.getFileCache(file);
            const frontMatter = metadata?.frontmatter;
            if (hasFrontMatterLocations(frontMatter, metadata, settings)) {
                // Search for an inline GeoJSON
                const content = await app.vault.read(file);
                const matches = content.matchAll(regex.INLINE_GEOJSON);
                for (const match of matches) {
                    try {
                        const geoJsonString = match.groups?.content;
                        if (geoJsonString) {
                            const geoJson = JSON.parse(
                                geoJsonString,
                            ) as GeoJSON;
                            if (
                                geoJson &&
                                typeof geoJson === 'object' &&
                                Object.keys(geoJson).length > 0
                            ) {
                                const layer = new GeoJsonLayer(file);
                                layer.geojson = geoJson;
                                layer.fileLocation = match.index;
                                layer.fileLine =
                                    content
                                        .substring(0, layer.fileLocation)
                                        .split('\n').length - 1;
                                const [heading, block] =
                                    getHeadingAndBlockForFilePosition(
                                        metadata,
                                        layer.fileLocation,
                                    );
                                layer.fileHeading = heading;
                                layer.fileBlock = block;
                                layer.populateMetadata();
                                layer.generateId();
                                if (match.groups.tags)
                                    addTagsToLayer(layer, match.groups.tags);
                                layer.sourceType = 'geojson';
                                layers.push(layer);
                            }
                        }
                    } catch (e) {
                        console.error(
                            `Error converting inline GeoJSON in file ${file.name}:`,
                            e,
                        );
                    }
                }
            }
        } else if (file.extension === 'geojson') {
            try {
                const content = await app.vault.read(file);
                const layer = new GeoJsonLayer(file);
                layer.geojson = convertToGeoJson(content, 'geojson');
                layer.sourceType = 'geojson';
                layer.populateMetadata();
                layers.push(layer);
            } catch (e) {
                console.error(`Error parsing geojson in ${file.name}`, e);
            }
        } else if (
            file.extension === 'gpx' ||
            file.extension === 'kml' ||
            file.extension === 'tcx'
        ) {
            const content = await app.vault.read(file);
            try {
                const geojson = convertToGeoJson(content, file.extension);
                const layer = new GeoJsonLayer(file);
                layer.geojson = geojson;
                layer.populateMetadata();
                layer.generateId();
                layer.sourceType = 'gpx';
                layers.push(layer);
            } catch (e) {
                console.error(`Error reading path from ${file.name}:`, e);
            }
        }
    }
    // Calculate display rules
    for (const layer of layers) {
        layer.runDisplayRules(plugin);
    }
    if (settings.debug) {
        console.debug(
            `buildGeoJsonLayers: ${(performance.now() - startTime).toFixed(1)}ms`,
        );
    }
    return layers;
}

/**
 * Serialize a GeoJSON payload into a Markdown fenced ```` ```geojson ```` code block
 * followed optionally by a line of inline `tag:` tokens.
 * @param geojson GeoJSON payload to stringify.
 * @param tags Inline tags to format beneath the fenced block when non-empty.
 * @returns Formatted Markdown snippet ending with a trailing newline.
 */
function geoJsonString(geojson: GeoJSON, tags: string[]) {
    let geoJsonString = `\`\`\`geojson
${JSON.stringify(geojson)}
\`\`\`\n`;
    if (tags.length > 0) {
        geoJsonString += makeInlineTagsList(tags) + '\n';
    }
    return geoJsonString;
}

/**
 * Append a new inline ```` ```geojson ```` fenced block to a Markdown note (under an optional
 * heading) and ensure the note has inline-location frontmatter enabled.
 * @param geojson GeoJSON object to persist.
 * @param file Target Markdown note.
 * @param heading Optional heading under which to insert the block, or `null` to append at EOF.
 * @param tags Inline tags to attach below the fenced GeoJSON block.
 * @param app Obsidian `App` instance for vault modifications.
 * @param settings Plugin settings used by `verifyOrAddFrontMatterForInline`.
 * @returns Promise resolving once the block and frontmatter have been written.
 */
export async function createGeoJsonInFile(
    geojson: GeoJSON,
    file: TFile,
    heading: string | null,
    tags: string[],
    app: App,
    settings: PluginSettings,
) {
    await appendToNoteAtHeadingOrEnd(
        file,
        heading,
        '\n' + geoJsonString(geojson, tags),
        app,
    );
    await verifyOrAddFrontMatterForInline(app, null, file, settings);
}

/**
 * Persist edits to an existing `GeoJsonLayer` back to its backing vault file.
 *
 * Only layers with `sourceType === 'geojson'` are editable; attempting to edit a GPX/KML/TCX
 * layer displays a user `Notice` and exits without modifying disk. Inline Markdown blocks are
 * replaced at `layer.fileLocation` while preserving `layer.tags`; standalone `.geojson` files
 * are overwritten with serialized JSON.
 * @param layer The existing `GeoJsonLayer` whose backing file should be updated.
 * @param geojson Updated GeoJSON payload to write.
 * @param _settings Plugin settings (reserved parameter, unused).
 * @param app Obsidian `App` instance used to read and modify the vault file.
 * @returns Promise resolving once the edit completes or aborts.
 */
export async function editGeoJson(
    layer: GeoJsonLayer,
    geojson: GeoJSON,
    _settings: PluginSettings,
    app: App,
) {
    if (layer.sourceType !== 'geojson') {
        new Notice(
            'The edit tool currently supports only inline GeoJSON paths. Your changes will not be saved.',
        );
        return;
    }
    if (layer.fileLocation) {
        // Step 1: delete the GeoJson from the file
        const fileContent = await app.vault.read(layer.file);
        const contentBeforeGeoJson = fileContent.substring(
            0,
            layer.fileLocation,
        );
        const contentAfterGeoJson = fileContent.substring(layer.fileLocation);
        // Find the GeoJSON to remove
        const match = contentAfterGeoJson.match(regex.INLINE_GEOJSON);
        if (!match) {
            console.warn(
                `No GeoJSON block found at the specified location in ${layer.file.name}`,
            );
            return;
        }
        const matchEnd = match[0].length;
        const newContent =
            contentBeforeGeoJson +
            geoJsonString(geojson, layer.tags) +
            contentAfterGeoJson.substring(matchEnd);
        await app.vault.modify(layer.file, newContent);
    } else {
        await app.vault.modify(layer.file, JSON.stringify(geojson));
    }
}
