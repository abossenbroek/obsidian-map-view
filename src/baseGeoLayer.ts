/**
 * @module baseGeoLayer
 * Abstract base model for all geographic layers managed by Map View (file markers,
 * GeoJSON tracks, floating markers, and floating paths) along with coordinate
 * validation and shared inline-tag utilities.
 */

import * as leaflet from 'leaflet';
import { type BlockCache, type HeadingCache, TFile } from 'obsidian';
import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';
import * as consts from 'src/consts';
import * as regex from 'src/regex';
import type MapViewPlugin from './main';

type MarkerId = string;

/**
 * Plugin-global logical representation of a geographic feature linked to an Obsidian vault file.
 *
 * A single `BaseGeoLayer` instance may be rendered simultaneously across multiple open
 * `MapContainer` instances, each holding its own Leaflet layer keyed by container ID in {@link geoLayers}.
 */
export abstract class BaseGeoLayer {
    /** Discriminant identifying the concrete geographic layer subclass. */
    public layerType:
        | 'fileMarker'
        | 'geojson'
        | 'floatingMarker'
        | 'floatingPath';
    /** The file object on which this location was found */
    public file: TFile;
    /** An ID to recognize the marker */
    public id: MarkerId;
    /** In the case of an inline location, the position within the file where the location was found */
    public fileLocation?: number;
    /** The leaflet layer on the map; overriden by child classes.
     * For every instance of Map View (specifically: every MapContainer), each logical layer has a different leaflet.Layer object.
     * Some layers may not exist in some MapContainers at all (e.g. if their filter does not include them).
     * Each map container has an ID, which it can use to find the leaflet.Layer object corresponding to a global BaseGeoLayer.
     */
    public abstract geoLayers: Map<number, leaflet.Layer>;
    /** In case of an inline location, the line within the file where the geolocation was found */
    public fileLine?: number;
    /** In case of an inline location, the file heading where the geolocation was found (if it's within a heading) */
    public fileHeading?: HeadingCache;
    /** In case of an inline location, the file block where the geolocation was found (if it's within a block) */
    public fileBlock?: BlockCache;
    /** In case of an inline location, geolocation match */
    public geolocationMatch?: RegExpMatchArray;
    /** Optional extra name that can be set for geolocation links (this is the link name rather than the file name) */
    public extraName?: string;
    /** Optional plain-text note written adjacent to an inline geolocation on the same line */
    public inlineNote?: string;
    /** Tags that this marker includes (inline + file-level tags) */
    public tags: string[] = [];
    /** Tags attached strictly to this inline marker line (excluding frontmatter/other-line file tags) */
    public inlineTags: string[] = [];
    /** A custom field used for optimizations */
    public touched: boolean;

    /**
     * Construct a new BaseGeoLayer object.
     * @param file The vault file the geographic data comes from.
     */
    protected constructor(file: TFile) {
        this.file = file;
    }

    // /**
    //  * Init the leaflet geographic layer from the data
    //  * @param map
    //  */
    // abstract initGeoLayer(map: MapView): void;

    /**
     * Generate and assign a deterministic identifier for this layer on {@link id}.
     */
    abstract generateId(): void;

    /**
     * Display name for this layer, preferring the inline link label over the note basename.
     * @returns `extraName` when defined, otherwise the containing file's basename.
     */
    get name() {
        return this.extraName ?? this.file.basename;
    }

    /**
     * Update the reference to the containing vault file after Obsidian emits a rename event.
     * @param file The updated `TFile` handle at its new vault path.
     */
    public renameContainingFile(file: TFile) {
        this.file = file;
    }

    /**
     * Determine whether this geographic layer is semantically equivalent to another layer.
     * Used during cache diffing to avoid unnecessary Leaflet layer recreation.
     * @param other The other layer to compare against.
     * @returns `true` if both layers represent the same feature and visual styling; otherwise `false`.
     */
    abstract isSame(other: BaseGeoLayer): boolean;

    /**
     * Compute representative coordinate points bounding this layer for map auto-fitting.
     * @returns An array of WGS84 `LatLng` coordinates defining the layer's extent (may be empty).
     */
    abstract getBounds(): leaflet.LatLng[];

    /**
     * Evaluate plugin display rules against this layer to populate visual styling properties.
     * Subclasses override this hook when rule-based styling applies.
     * @param _plugin The Map View plugin instance supplying cached display rules and icon factories.
     */
    public runDisplayRules(_plugin: MapViewPlugin) {}
}

/** Lookup map from deterministic {@link BaseGeoLayer.id} to its layer instance. */
export type LayersMap = Map<MarkerId, BaseGeoLayer>;

/**
 * Validate that a coordinate lies within allowed WGS84 bounds
 * (`-90 <= lat <= 90` and `-180 <= lng <= 180`).
 * @param location The Leaflet latitude/longitude coordinate to validate.
 * @throws When latitude or longitude falls outside `consts.LAT_LIMITS` or `consts.LNG_LIMITS`.
 */
export function verifyLocation(location: leaflet.LatLng) {
    if (
        location.lng < consts.LNG_LIMITS[0] ||
        location.lng > consts.LNG_LIMITS[1]
    )
        throw Error(`Lng ${location.lng} is outside the allowed limits`);
    if (
        location.lat < consts.LAT_LIMITS[0] ||
        location.lat > consts.LAT_LIMITS[1]
    )
        throw Error(`Lat ${location.lat} is outside the allowed limits`);
}

/**
 * Populate a global set of tags from a collection of geographic layers.
 * Needed on top of Obsidian's metadata tag index because Map View also supports inline `tag:`
 * syntax that may not exist as native Obsidian `#tags`, yet should appear in query suggestions.
 * @param layers Geographic layers whose `tags` arrays should be indexed.
 * @param tagsSet Mutable set updated in place with every tag found across `layers`.
 */
export function cacheTagsFromLayers(
    layers: BaseGeoLayer[],
    tagsSet: Set<string>,
) {
    for (const marker of layers) {
        for (const tag of marker.tags) {
            tagsSet.add(tag);
        }
    }
}

/**
 * Parse inline `tag:name` tokens from a string and append them to `layer.tags` normalized
 * with a leading `#` prefix (e.g., `tag:abc tag:bcd` -> `['#abc', '#bcd']`).
 * @param layer Target geographic layer whose `tags` array is appended in place.
 * @param tagsString Raw inline tag substring captured next to a geolocation or GeoJSON block.
 */
export function addTagsToLayer(layer: BaseGeoLayer, tagsString: string) {
    const tagRegex = regex.INLINE_TAG_IN_NOTE;
    const tags = tagsString.matchAll(tagRegex);
    for (const tag of tags)
        if (tag.groups.tag) layer.tags.push('#' + tag.groups.tag);
}
