/**
 * @module baseGeoLayer
 * Abstract base model for all geographic layers managed by Map View (file markers,
 * GeoJSON tracks, floating markers, and floating paths) along with coordinate
 * validation and shared inline-tag utilities.
 */

import { type BlockCache, type HeadingCache, TFile } from 'obsidian';
import * as consts from 'src/consts';
import { type GeoLatLngBounds, type LatLngLike } from 'src/geo/latLng';
import * as regex from 'src/regex';
import type MapViewPlugin from './main';

type MarkerId = string;

/**
 * Plugin-global logical representation of a geographic feature linked to an Obsidian vault file.
 *
 * Pure geographic data model consumed by Map View's WebGL GPU rendering layers
 * (`MarkerClusterGpuLayer` and `GeoJsonGpuLayer`) without holding DOM layer state.
 */
export abstract class BaseGeoLayer {
    /** Discriminant identifying the concrete geographic layer subclass. */
    public layerType:
        | 'fileMarker'
        | 'geojson'
        | 'floatingMarker'
        | 'floatingPath';
    /** The file object on which this location was found. */
    public file: TFile;
    /** Deterministic identifier recognizing this geographic layer. */
    public id: MarkerId;
    /** In the case of an inline location, the position within the file where the location was found. */
    public fileLocation?: number;
    /** In case of an inline location, the line within the file where the geolocation was found. */
    public fileLine?: number;
    /** In case of an inline location, the file heading where the geolocation was found (if within a heading). */
    public fileHeading?: HeadingCache;
    /** In case of an inline location, the file block where the geolocation was found (if within a block). */
    public fileBlock?: BlockCache;
    /** In case of an inline location, geolocation regex match. */
    public geolocationMatch?: RegExpMatchArray;
    /** Optional extra name that can be set for geolocation links (link label rather than file name). */
    public extraName?: string;
    /** Optional plain-text note written adjacent to an inline geolocation on the same line. */
    public inlineNote?: string;
    /** Tags that this marker includes (inline + file-level tags). */
    public tags: string[] = [];
    /** Tags attached strictly to this inline marker line (excluding frontmatter/other-line file tags). */
    public inlineTags: string[] = [];
    /** A custom flag used for cache-diffing optimizations. */
    public touched: boolean;
    /** Optional arbitrary caller metadata attached to this geographic layer. */
    public extraData?: Record<string, unknown>;
    /** Cached or precomputed geographic bounding box for this layer, when available. */
    public bounds?: GeoLatLngBounds;

    /**
     * Construct a new `BaseGeoLayer` object.
     * @param file The vault file the geographic data comes from.
     */
    protected constructor(file: TFile) {
        this.file = file;
    }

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
     * Used during cache diffing to avoid unnecessary GPU layer rebuilds.
     * @param other The other layer to compare against.
     * @returns `true` if both layers represent the same feature and visual styling; otherwise `false`.
     */
    abstract isSame(other: BaseGeoLayer): boolean;

    /**
     * Compute the WGS84 geographic bounding box enclosing this layer for map auto-fitting.
     * @returns A valid {@link GeoLatLngBounds} when coordinates exist, or `null` otherwise.
     */
    abstract getBounds(): GeoLatLngBounds | null;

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
 * @param location WGS84 latitude/longitude coordinate to validate.
 * @throws When latitude or longitude is non-finite or falls outside `consts.LAT_LIMITS` or `consts.LNG_LIMITS`.
 */
export function verifyLocation(location: LatLngLike) {
    if (
        !Number.isFinite(location.lng) ||
        location.lng < consts.LNG_LIMITS[0] ||
        location.lng > consts.LNG_LIMITS[1]
    )
        throw Error(`Lng ${location.lng} is outside the allowed limits`);
    if (
        !Number.isFinite(location.lat) ||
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
