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
import {
    type Feature,
    type FeatureCollection,
    type GeoJSON,
    type Geometry,
} from 'geojson';
import { App, Notice, TFile } from 'obsidian';

import { addTagsToLayer, BaseGeoLayer } from 'src/baseGeoLayer';
import {
    extractFeatureDescription,
    extractFeatureTitle,
    type ResolvedFeatureStyle,
} from 'src/cartography/geojsonStyleResolver';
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
 * Per-feature wrapper extending {@link BaseGeoLayer} that binds a single hovered or clicked
 * GeoJSON `Feature` (and its index inside a `FeatureCollection`) to its parent {@link GeoJsonLayer}.
 *
 * Passing a `GeoJsonFeatureHandle` to `MarkerPopup.svelte` prevents multi-feature `.geojson`
 * files from displaying feature `#0`'s metadata or elevation profile when inspecting sibling features.
 */
export class GeoJsonFeatureHandle extends BaseGeoLayer {
    /** Unused per-container map (`null` because a feature handle references a single Leaflet sub-layer). */
    public geoLayers: Map<number, leaflet.Layer> = null;
    /** Parent `GeoJsonLayer` owning the containing file and full GeoJSON document. */
    public parentLayer: GeoJsonLayer;
    /** The specific GeoJSON `Feature` represented by this handle. */
    public feature: Feature<Geometry>;
    /** Zero-based index of {@link feature} inside `parentLayer.geojson.features` (or `0` for standalone `Feature`). */
    public featureIndex: number;
    /** Resolved display title for this feature (`name` → `title` → `feature_id` → filename). */
    public header: string;
    /** Resolved description text for this feature (`desc` → `description`). */
    public description: string;
    /** Representative WGS84 coordinate for copy-coords and Google Maps actions. */
    public location: leaflet.LatLng | null;
    /** Optional epistemic/evidence tier badge (e.g. `'[EVIDENCE]'`, `'[INFERENCE]'`, `'[GAP]'`). */
    public evidenceTier: string;
    /** Optional unmodeled metrology/fieldwork residue note (`properties.unmodeled_residue`). */
    public unmodeledResidue: string;
    /** Optional explicit external Google Maps URL (`properties.google_maps_url`). */
    public googleMapsUrl: string;
    /** Resolved cartographic style for swatch rendering and accent coloring. */
    public resolvedStyle: ResolvedFeatureStyle | null;

    /**
     * Construct a per-feature popup/inspection handle for a GeoJSON sub-layer.
     * @param parentLayer Owning `GeoJsonLayer`.
     * @param feature Specific GeoJSON `Feature` bound to the sub-layer.
     * @param featureIndex Zero-based index of `feature` within the parent collection.
     * @param location Representative geographic anchor coordinate, or `null` if unavailable.
     * @param resolvedStyle Optional resolved cartographic style for the feature.
     */
    constructor(
        parentLayer: GeoJsonLayer,
        feature: Feature<Geometry>,
        featureIndex: number,
        location: leaflet.LatLng | null = null,
        resolvedStyle: ResolvedFeatureStyle | null = null,
    ) {
        super(parentLayer.file);
        this.layerType = 'geojson';
        this.parentLayer = parentLayer;
        this.feature = feature;
        this.featureIndex = featureIndex;
        this.fileLocation = parentLayer.fileLocation;
        this.fileLine = parentLayer.fileLine;
        this.fileHeading = parentLayer.fileHeading;
        this.fileBlock = parentLayer.fileBlock;
        this.tags = parentLayer.tags;
        this.location = location;
        this.resolvedStyle = resolvedStyle;

        const fallbackTitle =
            parentLayer.file.basename || parentLayer.file.name;
        this.header = extractFeatureTitle(feature, fallbackTitle);
        this.description = extractFeatureDescription(feature);
        this.extraName = `Stored in '${parentLayer.file.name}'`;

        const props = (feature?.properties ?? {}) as Record<string, unknown>;
        this.evidenceTier =
            typeof props.evidence_tier === 'string'
                ? props.evidence_tier.trim()
                : '';
        this.unmodeledResidue =
            typeof props.unmodeled_residue === 'string'
                ? props.unmodeled_residue.trim()
                : '';
        const rawGmaps = props.google_maps_url;
        this.googleMapsUrl =
            typeof rawGmaps === 'string' &&
            /^https?:\/\//i.test(rawGmaps.trim())
                ? rawGmaps.trim()
                : '';
        this.generateId();
    }

    /**
     * Assign a deterministic ID combining the parent layer ID and {@link featureIndex}.
     */
    generateId() {
        this.id = `${this.parentLayer?.id ?? 'geojson'}#f${this.featureIndex ?? 0}`;
    }

    /**
     * Return this feature's representative coordinate when available.
     * @returns Single-element `[location]` array, or `[]` when no representative coordinate exists.
     */
    getBounds(): leaflet.LatLng[] {
        return this.location ? [this.location] : [];
    }

    /**
     * Compare two layers by `GeoJsonFeatureHandle` identity (parent layer ID and feature index).
     * @param other Candidate layer to compare against.
     * @returns `true` if `other` refers to the same parent layer and feature index.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof GeoJsonFeatureHandle &&
            other.parentLayer.id === this.parentLayer.id &&
            other.featureIndex === this.featureIndex
        );
    }
}

/**
 * Pure helper that splices an edited GeoJSON `Feature` back into its original `GeoJSON`
 * document at `featureIndex` without overwriting sibling features, top-level metadata, or
 * existing feature `properties`.
 *
 * Fixes the critical multi-feature `pm:edit` data-loss bug where editing one geometry in a
 * `FeatureCollection` previously replaced the entire file with a single feature.
 * @param originalGeoJson Existing parsed GeoJSON document (`FeatureCollection` or `Feature`).
 * @param featureIndex Zero-based index of the edited feature inside `FeatureCollection.features`.
 * @param updatedFeature GeoJSON `Feature` produced by Leaflet `layer.toGeoJSON()`.
 * @returns New GeoJSON object with only the targeted feature's geometry/properties updated.
 */
export function spliceEditedFeature(
    originalGeoJson: GeoJSON | null | undefined,
    featureIndex: number,
    updatedFeature: Feature<Geometry>,
): GeoJSON {
    if (!originalGeoJson) {
        return updatedFeature;
    }
    if (originalGeoJson.type === 'FeatureCollection') {
        const features = Array.isArray(originalGeoJson.features)
            ? [...originalGeoJson.features]
            : [];
        if (featureIndex >= 0 && featureIndex < features.length) {
            const existing = features[featureIndex];
            const mergedProps = {
                ...(existing?.properties ?? {}),
                ...(updatedFeature.properties ?? {}),
            };
            features[featureIndex] = {
                ...existing,
                ...updatedFeature,
                type: 'Feature',
                geometry: updatedFeature.geometry,
                properties: mergedProps,
            };
            return {
                ...originalGeoJson,
                type: 'FeatureCollection',
                features,
            };
        }
        return {
            ...originalGeoJson,
            type: 'FeatureCollection',
            features: [...features, updatedFeature],
        };
    }
    if (originalGeoJson.type === 'Feature') {
        const mergedProps = {
            ...(originalGeoJson.properties ?? {}),
            ...(updatedFeature.properties ?? {}),
        };
        return {
            ...originalGeoJson,
            ...updatedFeature,
            type: 'Feature',
            geometry: updatedFeature.geometry,
            properties: mergedProps,
        };
    }
    return updatedFeature;
}

/**
 * Pure helper that appends a newly drawn GeoJSON `Feature` onto an existing GeoJSON document,
 * upgrading a standalone `Feature` or empty payload into a `FeatureCollection` while preserving
 * all existing features and top-level metadata.
 * @param originalGeoJson Existing parsed GeoJSON document, or `null` if starting fresh.
 * @param newFeature Newly created GeoJSON `Feature` to append.
 * @returns RFC 7946 `FeatureCollection` containing all prior features plus `newFeature`.
 */
export function appendFeatureToGeoJson(
    originalGeoJson: GeoJSON | null | undefined,
    newFeature: Feature<Geometry>,
): FeatureCollection {
    if (!originalGeoJson) {
        return {
            type: 'FeatureCollection',
            features: [newFeature],
        };
    }
    if (originalGeoJson.type === 'FeatureCollection') {
        const existing = Array.isArray(originalGeoJson.features)
            ? originalGeoJson.features
            : [];
        return {
            ...originalGeoJson,
            type: 'FeatureCollection',
            features: [...existing, newFeature],
        };
    }
    if (originalGeoJson.type === 'Feature') {
        return {
            type: 'FeatureCollection',
            features: [originalGeoJson, newFeature],
        };
    }
    return {
        type: 'FeatureCollection',
        features: [
            {
                type: 'Feature',
                geometry: originalGeoJson,
                properties: {},
            },
            newFeature,
        ],
    };
}

/**
 * Append a newly drawn GeoJSON `Feature` cleanly to an existing standalone `.geojson` vault file
 * without clobbering sibling features or metadata.
 * @param newFeature Styled RFC 7946 `Feature` to append.
 * @param file Target `.geojson` vault file.
 * @param app Obsidian `App` instance used to read and modify the file.
 * @returns Promise resolving to the updated `FeatureCollection`.
 */
export async function appendFeatureToGeoJsonFile(
    newFeature: Feature<Geometry>,
    file: TFile,
    app: App,
): Promise<FeatureCollection> {
    const raw = await app.vault.read(file);
    const parsed =
        raw.trim().length > 0 ? convertToGeoJson(raw, 'geojson') : null;
    const updated = appendFeatureToGeoJson(parsed, newFeature);
    await app.vault.modify(file, JSON.stringify(updated, null, 2) + '\n');
    return updated;
}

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
 * layer displays a user `Notice` and exits without modifying disk. When `featureIndex` is supplied
 * and `geojson` is a single `Feature`, {@link spliceEditedFeature} replaces only that index inside
 * `layer.geojson` so sibling features and existing properties are never lost.
 * @param layer The existing `GeoJsonLayer` whose backing file should be updated.
 * @param geojson Updated GeoJSON payload (either full document or single edited `Feature` when `featureIndex` is passed).
 * @param _settings Plugin settings (reserved parameter, unused).
 * @param app Obsidian `App` instance used to read and modify the vault file.
 * @param featureIndex Optional 0-based index of the edited feature inside a `FeatureCollection`.
 * @returns Promise resolving once the edit completes or aborts.
 */
export async function editGeoJson(
    layer: GeoJsonLayer,
    geojson: GeoJSON,
    _settings: PluginSettings,
    app: App,
    featureIndex?: number,
) {
    if (layer.sourceType !== 'geojson') {
        new Notice(
            'The edit tool currently supports only GeoJSON paths. Your changes will not be saved.',
        );
        return;
    }

    const payloadToWrite: GeoJSON =
        typeof featureIndex === 'number' &&
        geojson?.type === 'Feature' &&
        layer.geojson
            ? spliceEditedFeature(layer.geojson, featureIndex, geojson)
            : geojson;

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
            geoJsonString(payloadToWrite, layer.tags) +
            contentAfterGeoJson.substring(matchEnd);
        layer.geojson = payloadToWrite;
        await app.vault.modify(layer.file, newContent);
    } else {
        layer.geojson = payloadToWrite;
        const serialized =
            typeof featureIndex === 'number'
                ? JSON.stringify(payloadToWrite, null, 2) + '\n'
                : JSON.stringify(payloadToWrite);
        await app.vault.modify(layer.file, serialized);
    }
}
