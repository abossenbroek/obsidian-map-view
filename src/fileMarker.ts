/**
 * @module fileMarker
 * Core point-marker layer model (`FileMarker`) and inter-note link graph (`Edge` / `LinkEdge`)
 * for Map View. Handles parsing frontmatter and inline geolocations from vault Markdown notes,
 * distinguishing strictly inline tags (`inlineTags`) from inherited file-level tags (`tags`),
 * resolving note-to-note link edges, and writing moved marker coordinates back to disk.
 */

import {
    App,
    type FrontmatterLinkCache,
    getAllTags,
    type LinkCache,
    parseLinktext,
    type ReferenceCache,
    resolveSubpath,
    TFile,
} from 'obsidian';

import { addTagsToLayer, BaseGeoLayer, verifyLocation } from 'src/baseGeoLayer';
import * as consts from 'src/consts';
import type { DisplayRulesCache } from 'src/displayRulesCache';
import { GeoLatLng, GeoLatLngBounds, type LatLngInput } from 'src/geo/latLng';
import { extractLeadingEmoji, normalizeEmojiGlyph } from 'src/icons/emojiPins';
import {
    type IconOptions,
    type PinSpriteSpec,
    sanitizeBadgeOptions,
    sanitizeCssColor,
    sanitizeIconOptions,
    toPinSpriteSpec,
} from 'src/markerIcons';
import { parseInlinePinTail } from 'src/pinListUtils';
import * as regex from 'src/regex';
import { type IconBadgeOptions, type PluginSettings } from 'src/settings';
import * as utils from 'src/utils';
import { djb2Hash, getHeadingAndBlockForFilePosition } from 'src/utils';
import { GeoJsonLayer } from './geojsonLayer';
import type MapViewPlugin from './main';

/**
 * Engine-agnostic logical link edge descriptor connecting two {@link FileMarker} instances
 * whose source notes link to each other. Consumed directly by `MarkerClusterGpuLayer`.
 */
export interface LinkEdge {
    /** Stable deterministic edge identifier (`${fromId}->${toId}`). */
    readonly id: string;
    /** Identifier of the first endpoint marker. */
    readonly fromId: string;
    /** Identifier of the second endpoint marker. */
    readonly toId: string;
    /** First endpoint marker. */
    readonly marker1: FileMarker;
    /** Second endpoint marker. */
    readonly marker2: FileMarker;
}

/** Origin from which a {@link FileMarker}'s `emoji` was parsed. */
export type EmojiOrigin = 'frontmatter' | 'token' | 'label';

/**
 * Resolve effective {@link IconOptions}, sanitized corner badges, and opacity for any
 * {@link BaseGeoLayer} (preserving `FileMarker` emoji precedence, frontmatter overrides,
 * and ringless floating `'emoji'` semantics). Shared by {@link FileMarker.runDisplayRules}
 * and `DisplayRules.svelte`'s Rule Tester.
 * @param layer Target geographic layer.
 * @param displayRulesCache Active display rules cache.
 * @param settings Plugin settings (used for `defaultEmojiPinStyle`).
 * @param cachedDefaultIconOptions Optional pre-fetched default icon options when using legacy mock caches without `runOnWithMeta`.
 * @returns Tuple `[mergedIconOptions, badgeOptions, opacity]`.
 */
export function resolveMarkerRuleStyling(
    layer: BaseGeoLayer,
    displayRulesCache: DisplayRulesCache,
    settings?: Pick<PluginSettings, 'defaultEmojiPinStyle'>,
    cachedDefaultIconOptions?: IconOptions,
): [IconOptions, IconBadgeOptions[], number] {
    const cache = displayRulesCache as DisplayRulesCache & {
        runOnWithMeta?: DisplayRulesCache['runOnWithMeta'];
        getDefaults?: DisplayRulesCache['getDefaults'];
    };
    let rawIconOptions: IconOptions;
    let rawBadgeOptions: IconBadgeOptions[];
    let hasMatchedIconRule: boolean;
    let hasMatchedColorRule: boolean;

    if (typeof cache.runOnWithMeta === 'function') {
        const [iconOpts, _pathOpts, badgeOpts, meta] =
            cache.runOnWithMeta(layer);
        rawIconOptions = iconOpts;
        rawBadgeOptions = badgeOpts;
        hasMatchedIconRule = meta.hasMatchedIconRule;
        hasMatchedColorRule = meta.hasMatchedColorRule;
    } else {
        const [iconOpts, _pathOpts, badgeOpts] = cache.runOn(layer);
        rawIconOptions = iconOpts;
        rawBadgeOptions = badgeOpts;
        const defaultOptions =
            cachedDefaultIconOptions ??
            (typeof cache.getDefaults === 'function'
                ? cache.getDefaults()[0]
                : undefined);
        hasMatchedIconRule = Boolean(
            rawIconOptions?.icon &&
            (!defaultOptions?.icon ||
                rawIconOptions.icon !== defaultOptions.icon),
        );
        hasMatchedColorRule = Boolean(
            rawIconOptions?.markerColor &&
            (!defaultOptions?.markerColor ||
                rawIconOptions.markerColor !== defaultOptions.markerColor),
        );
    }

    const mergedOptions: IconOptions = { ...(rawIconOptions ?? {}) };
    const fmMarker = layer instanceof FileMarker ? layer : null;
    if (fmMarker?.frontmatterMarkerColor) {
        mergedOptions.markerColor = fmMarker.frontmatterMarkerColor;
    }

    const shouldApplyEmoji =
        Boolean(fmMarker?.emoji) &&
        (fmMarker?.emojiSource !== 'label' || !hasMatchedIconRule);
    if (shouldApplyEmoji && fmMarker?.emoji) {
        mergedOptions.icon = fmMarker.emoji;
        delete mergedOptions.prefix;
        const currentShape =
            typeof mergedOptions.shape === 'string'
                ? mergedOptions.shape.trim().toLowerCase()
                : '';
        if (fmMarker.emojiShape) {
            mergedOptions.shape = fmMarker.emojiShape;
        } else if (currentShape !== 'emoji' && currentShape !== 'emoji-pin') {
            mergedOptions.shape =
                settings?.defaultEmojiPinStyle === 'emoji'
                    ? 'emoji'
                    : 'emoji-pin';
        }
    } else if (fmMarker?.emojiShape) {
        mergedOptions.shape = fmMarker.emojiShape;
    }

    // Preserve clean white halo for floating `'emoji'` and Google-Maps red for `'emoji-pin'`
    // unless a matched non-preset color rule or frontmatter color override is active.
    const effectiveShape =
        typeof mergedOptions.shape === 'string'
            ? mergedOptions.shape.trim().toLowerCase()
            : '';
    if (
        (effectiveShape === 'emoji' || effectiveShape === 'emoji-pin') &&
        !fmMarker?.frontmatterMarkerColor &&
        !hasMatchedColorRule
    ) {
        delete mergedOptions.markerColor;
    }

    const opacity =
        typeof mergedOptions?.opacity === 'number' &&
        Number.isFinite(mergedOptions.opacity)
            ? Math.min(1, Math.max(0, mergedOptions.opacity))
            : 1.0;

    return [mergedOptions, sanitizeBadgeOptions(rawBadgeOptions), opacity];
}

/**
 * Geographic point marker backed by an Obsidian Markdown note—either a note-level
 * frontmatter geolocation (`isFrontmatterMarker === true`) or an inline geolocation link
 * at a specific character offset and line within the note body.
 */
export class FileMarker extends BaseGeoLayer {
    /** WGS84 coordinate of this marker. */
    public location: GeoLatLng;
    /** Pure resolved icon options produced by {@link runDisplayRules}, consumed by `MarkerClusterGpuLayer`. */
    public icon?: IconOptions;
    /** Pure resolved corner badge options produced by {@link runDisplayRules}. */
    public badgeOptions?: IconBadgeOptions[];
    /** Normalized emoji glyph parsed from YAML frontmatter, inline `emoji:` syntax, or a leading pin label. */
    public emoji?: string;
    /** Origin of {@link emoji} controlling precedence over display rules and PinDrop persistence. */
    public emojiSource?: EmojiOrigin;
    /** Explicit Google-Maps-style emoji shape override from frontmatter (`'emoji-pin'` or `'emoji'`). */
    public emojiShape?: 'emoji-pin' | 'emoji';
    /** Sanitized frontmatter `marker-color` override composed ahead of display rules. */
    public frontmatterMarkerColor?: string;
    /** Marker opacity (`0`–`1`) produced by display rules; consumed by `MarkerClusterGpuLayer`. */
    public opacity: number = 1.0;
    private _edges: Edge[] = [];

    /**
     * Construct a new `FileMarker` at the given coordinate and compute its initial deterministic ID.
     * @param file The vault file containing this marker.
     * @param location WGS84 geographic coordinate of the marker.
     */
    constructor(file: TFile, location: GeoLatLng | LatLngInput) {
        super(file);
        this.layerType = 'fileMarker';
        this.location =
            location instanceof GeoLatLng ? location : GeoLatLng.from(location);
        this.bounds = GeoLatLng.isFinite(this.location)
            ? new GeoLatLngBounds(this.location, this.location)
            : undefined;
        this.generateId();
    }

    /**
     * Whether this marker comes from YAML frontmatter rather than an inline body link.
     * @returns `true` when `fileLine` is unset/falsy (frontmatter geolocation); `false` for inline pins.
     */
    get isFrontmatterMarker(): boolean {
        return !this.fileLine;
    }

    /**
     * Logical link edges incident to this marker.
     * Invariant: every `Edge(u, v)` object is stored simultaneously in both `u.edges` and `v.edges`.
     * @returns Array of incident {@link Edge} instances.
     */
    get edges(): Edge[] {
        return this._edges;
    }

    /**
     * Attach a logical link edge to this marker's adjacency list.
     * Callers creating an edge between two markers must register it on both endpoints.
     * @param edge The {@link Edge} connecting this marker to another marker.
     */
    addEdge(edge: Edge) {
        this._edges.push(edge);
    }

    /**
     * Remove all logical edges incident to this marker symmetrically from both endpoints.
     *
     * Because `FileMarker` instances are plugin-global while open map views may apply different
     * filters, edges are rebuilt per filtered view before uploading to `MarkerClusterGpuLayer`.
     */
    removeEdges() {
        if (this._edges.length === 0) return;
        for (let i = 0; i < this._edges.length; i++) {
            const edge = this._edges[i];
            // Make sure the 2nd marker of the edge doesn't keep holding the edge
            if (edge.marker1 !== this) {
                const idx = edge.marker1._edges.indexOf(edge);
                if (idx !== -1) edge.marker1._edges.splice(idx, 1);
            }
            if (edge.marker2 !== this) {
                const idx = edge.marker2._edges.indexOf(edge);
                if (idx !== -1) edge.marker2._edges.splice(idx, 1);
            }
        }
        this._edges.length = 0;
    }

    /**
     * Check whether an existing logical edge directly connects this marker to `marker`.
     * @param marker The candidate neighbor `FileMarker`.
     * @returns `true` if any incident edge has `marker` as either endpoint; otherwise `false`.
     */
    isLinkedTo(marker: FileMarker) {
        return (
            this.edges.find((edge) => {
                return edge.marker1 == marker || edge.marker2 == marker;
            }) != undefined
        );
    }

    /**
     * Build a normalized GPU {@link PinSpriteSpec} from this marker's resolved {@link icon}
     * and {@link badgeOptions} for direct ingestion by `MarkerClusterGpuLayer`.
     * @returns Normalized {@link PinSpriteSpec}.
     */
    toPinSpriteSpec(): PinSpriteSpec {
        return toPinSpriteSpec(this.icon, this.badgeOptions);
    }

    /**
     * Compare this marker against another layer across identity, inline metadata (`extraName`,
     * `inlineNote`, `inlineTags`, `tags`), edge count, and resolved icon/badge/opacity styling.
     * @param other Candidate geographic layer to compare against.
     * @returns `true` if both represent the same marker with identical metadata and visual options; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        if (!(other instanceof FileMarker)) return false;
        const thisIconOptions = this.icon;
        const otherIconOptions = other.icon;
        return (
            this.file.name === other.file.name &&
            this.location.toString() === other.location.toString() &&
            this.fileLocation === other.fileLocation &&
            this.fileLine === other.fileLine &&
            this.extraName === other.extraName &&
            this.inlineNote === other.inlineNote &&
            this.emoji === other.emoji &&
            this.emojiSource === other.emojiSource &&
            this.emojiShape === other.emojiShape &&
            this.frontmatterMarkerColor === other.frontmatterMarkerColor &&
            this.inlineTags.join('\0') === other.inlineTags.join('\0') &&
            this.tags.join('\0') === other.tags.join('\0') &&
            this.edges.length === other.edges.length &&
            thisIconOptions?.iconUrl === otherIconOptions?.iconUrl &&
            thisIconOptions?.icon === otherIconOptions?.icon &&
            thisIconOptions?.prefix === otherIconOptions?.prefix &&
            thisIconOptions?.shape === otherIconOptions?.shape &&
            thisIconOptions?.number === otherIconOptions?.number &&
            thisIconOptions?.iconColor === otherIconOptions?.iconColor &&
            thisIconOptions?.markerColor === otherIconOptions?.markerColor &&
            areBadgeListsEqual(this.badgeOptions, other.badgeOptions) &&
            this.opacity === other.opacity
        );
    }

    /**
     * Recompute and assign this marker's deterministic {@link id} from its filename,
     * coordinates, character offset, and line number.
     */
    generateId() {
        this.id = generateMarkerId(
            this.file.name,
            this.location.lat.toString(),
            this.location.lng.toString(),
            this.fileLocation,
            this.fileLine,
        );
    }

    /**
     * Return a point {@link GeoLatLngBounds} enclosing this marker's position.
     * @returns Valid single-point {@link GeoLatLngBounds}, or `null` if coordinates are non-finite.
     */
    getBounds(): GeoLatLngBounds | null {
        if (!this.location || !GeoLatLng.isFinite(this.location)) {
            return null;
        }
        return new GeoLatLngBounds(this.location, this.location);
    }

    /**
     * Evaluate plugin display rules to compute and store this marker's resolved {@link icon},
     * {@link badgeOptions}, and {@link opacity}.
     * @param plugin Active `MapViewPlugin` providing `displayRulesCache` and optional `iconFactory`.
     * @param cachedDefaultIconOptions Optional pre-fetched default rule icon options to avoid repeated `getDefaults()` allocations in batch builds.
     */
    runDisplayRules(
        plugin: MapViewPlugin,
        cachedDefaultIconOptions?: IconOptions,
    ) {
        const iconLookup = plugin.iconFactory?.getIconLookup();
        const [mergedOptions, badges, opacity] = resolveMarkerRuleStyling(
            this,
            plugin.displayRulesCache,
            plugin.settings,
            cachedDefaultIconOptions,
        );
        this.icon = sanitizeIconOptions(mergedOptions, iconLookup);
        this.badgeOptions = badges;
        this.opacity = opacity;
    }
}

/**
 * Shallow-compare two optional badge arrays for {@link FileMarker.isSame}.
 * @param a First badge array.
 * @param b Second badge array.
 * @returns `true` if both contain equivalent badge definitions in the same order.
 */
function areBadgeListsEqual(
    a?: IconBadgeOptions[],
    b?: IconBadgeOptions[],
): boolean {
    const lenA = a?.length ?? 0;
    const lenB = b?.length ?? 0;
    if (lenA !== lenB) return false;
    if (lenA === 0 || !a || !b) return true;
    for (let i = 0; i < lenA; i++) {
        const ba = a[i];
        const bb = b[i];
        if (
            ba.badge !== bb.badge ||
            ba.backColor !== bb.backColor ||
            ba.textColor !== bb.textColor ||
            ba.border !== bb.border ||
            ba.cssFilters !== bb.cssFilters
        ) {
            return false;
        }
    }
    return true;
}

/** Grouping of a vault file with the filtered `FileMarker` instances originating from it. */
export type FileWithMarkers = {
    /** Source vault file. */
    file: TFile;
    /** Markers belonging to `file` within the current working set. */
    markers: FileMarker[];
};

/**
 * Undirected logical link edge connecting two {@link FileMarker} instances whose source notes
 * link to each other. Pure data descriptor with zero DOM polyline state.
 */
export class Edge implements LinkEdge {
    /** Stable deterministic edge identifier (`${fromId}->${toId}`). */
    public readonly id: string;
    /** Identifier of the first endpoint marker. */
    public readonly fromId: string;
    /** Identifier of the second endpoint marker. */
    public readonly toId: string;
    /** The first endpoint marker of the edge. */
    public marker1: FileMarker;
    /** The second endpoint marker of the edge. */
    public marker2: FileMarker;

    /**
     * Create a logical edge between two markers.
     * @param marker1 First endpoint marker.
     * @param marker2 Second endpoint marker.
     */
    constructor(marker1: FileMarker, marker2: FileMarker) {
        this.marker1 = marker1;
        this.marker2 = marker2;
        this.fromId = marker1.id;
        this.toId = marker2.id;
        this.id = `${marker1.id}->${marker2.id}`;
    }
}

/**
 * Compute a deterministic string identifier for a `FileMarker` from its file name,
 * coordinates, and optional inline source position.
 * @param fileName File name (`TFile.name`) hashed via `djb2Hash`.
 * @param lat Stringified latitude coordinate.
 * @param lng Stringified longitude coordinate.
 * @param fileLocation Optional 0-based character offset of an inline geolocation in the file.
 * @param fileLine Optional 0-based line index used as fallback disambiguator when `fileLocation` is absent.
 * @returns A deterministic marker ID string suitable as a `LayerCache` key.
 */
export function generateMarkerId(
    fileName: string,
    lat: string,
    lng: string,
    fileLocation?: number,
    fileLine?: number,
): string {
    return (
        djb2Hash(fileName) +
        lat +
        lng +
        'loc-' +
        (fileLocation
            ? fileLocation
            : fileLine
              ? 'nofileloc' + fileLine
              : 'nofileline')
    );
}

/**
 * Parse all inline geolocations in a Markdown file body into `FileMarker` objects.
 *
 * Tag separation invariant: each marker's `inlineTags` is snapshotted from strictly inline tags
 * (`tag:...` tokens plus same-line `#tags` extracted by `parseInlinePinTail`) *before* file-level
 * tags (`getAllTags(metadata)`) are concatenated onto `marker.tags`. This allows pin editors to
 * edit inline tags without duplicating or overwriting note-level frontmatter tags.
 *
 * Properties non-essential for filtering (such as resolved icons) are not built here yet; invalid
 * individual coordinate matches are logged and skipped without aborting the file.
 * @param file The Markdown vault file to read and scan for inline geolocations.
 * @param settings Plugin settings controlling automatic leading-emoji extraction (`autoEmojiFromPinLabel`).
 * @param app Obsidian `App` instance used to read file contents and metadata cache.
 * @returns Promise resolving to all valid inline `FileMarker` instances extracted from `file`.
 */
export async function getMarkersFromFileContent(
    file: TFile,
    settings: PluginSettings,
    app: App,
): Promise<FileMarker[]> {
    const autoEmojiFromLabel = settings?.autoEmojiFromPinLabel !== false;
    const markers: FileMarker[] = [];
    // Get the tags of the file, to these we will add the tags associated with each individual marker (inline tags)
    const metadata = app.metadataCache.getFileCache(file);
    const fileTags = getAllTags(metadata);
    const content = await app.vault.read(file);
    const matches = matchInlineLocation(content);
    for (const match of matches) {
        try {
            const location = new GeoLatLng(
                parseFloat(match.groups.lat),
                parseFloat(match.groups.lng),
            );
            verifyLocation(location);
            const marker = new FileMarker(file, location);
            if (match.groups.name && match.groups.name.length > 0)
                marker.extraName = match.groups.name;
            if (match.groups.tags) addTagsToLayer(marker, match.groups.tags);
            marker.fileLocation = match.index;
            marker.geolocationMatch = match;
            const beforeMatch = content.substring(0, marker.fileLocation);
            marker.fileLine = beforeMatch.split('\n').length - 1;
            const lineStartOffset = beforeMatch.lastIndexOf('\n') + 1;
            const nextNewlineOffset = content.indexOf(
                '\n',
                marker.fileLocation,
            );
            const lineText =
                nextNewlineOffset >= 0
                    ? content.slice(lineStartOffset, nextNewlineOffset)
                    : content.slice(lineStartOffset);
            const afterMatchInLine =
                marker.fileLocation - lineStartOffset + match[0].length;
            const {
                tags: lineTags,
                note: lineNote,
                emoji: tailEmoji,
            } = parseInlinePinTail(lineText, afterMatchInLine);
            if (lineNote.length > 0) {
                marker.inlineNote = lineNote;
            }
            if (tailEmoji) {
                marker.emoji = tailEmoji;
                marker.emojiSource = 'token';
            } else if (autoEmojiFromLabel && marker.extraName) {
                const leading = extractLeadingEmoji(marker.extraName);
                if (leading) {
                    marker.emoji = leading;
                    marker.emojiSource = 'label';
                }
            }
            for (const lineTag of lineTags) {
                if (!marker.tags.includes(lineTag)) {
                    marker.tags.push(lineTag);
                }
            }
            // Snapshot strictly inline tags (tag:foo + same-line #tags) before appending file-level tags
            marker.inlineTags = [...marker.tags];
            marker.tags = marker.tags.concat(fileTags);
            const [heading, block] = getHeadingAndBlockForFilePosition(
                metadata,
                marker.fileLocation,
            );
            marker.fileHeading = heading;
            marker.fileBlock = block;
            // Regenerate the ID because the marker details changed since it was generated
            marker.generateId();
            markers.push(marker);
        } catch (e) {
            console.error(
                `Error converting location in file ${file.name}: could not parse ${match[0]}`,
                e,
            );
        }
    }
    return markers;
}

/**
 * Find all inline geolocations in Markdown content across both legacy backtick syntax
 * (`` `location: [lat, lng]` ``) and modern Markdown link syntax (`[name](geo:lat,lng)` with optional `tag:` tokens).
 * @param content Full text content of a Markdown note.
 * @returns Combined array of regex match objects (legacy matches followed by modern `geo:` matches).
 */
export function matchInlineLocation(content: string): RegExpMatchArray[] {
    // Old syntax of ` `location: ... ` `. This syntax doesn't support a name so we leave an empty capture group
    const locationRegex1 = regex.INLINE_LOCATION_OLD_SYNTAX;
    // New syntax of `[name](geo:...)` and an optional tags as `tag:tagName` separated by whitespaces
    const locationRegex2 = regex.INLINE_LOCATION_WITH_TAGS;
    const matches1 = content.matchAll(locationRegex1);
    const matches2 = content.matchAll(locationRegex2);
    return Array.from(matches1).concat(Array.from(matches2));
}

/**
 * Parse and validate the geolocation stored in a file's YAML frontmatter under `settings.frontMatterKey`.
 *
 * Supports both V1 array syntax (`location: [lat, lng]` with numeric or string elements) and
 * V2 string syntax (`location: "lat,lng"` or single-element `location: ["lat,lng"]`).
 * Logs a warning/error and returns `null` when the property is absent, malformed, or out of WGS84 bounds.
 * @param file The vault file whose cached frontmatter is inspected.
 * @param app Obsidian `App` instance providing `metadataCache`.
 * @param settings Plugin settings specifying `frontMatterKey`.
 * @returns Validated {@link GeoLatLng}, or `null` if no valid frontmatter location exists.
 */
export function getFrontMatterLocation(
    file: TFile,
    app: App,
    settings: PluginSettings,
): GeoLatLng | null {
    const fileCache = app.metadataCache.getFileCache(file);
    const frontMatter = fileCache?.frontmatter as
        | Record<string, unknown>
        | undefined;
    if (frontMatter && settings.frontMatterKey in frontMatter) {
        try {
            const frontMatterLocation = frontMatter[settings.frontMatterKey];
            // V1 format: an array in the format of `location: [lat,lng]`
            if (
                Array.isArray(frontMatterLocation) &&
                frontMatterLocation.length === 2
            ) {
                // Allow arrays of either strings or numbers
                const rawLat: unknown = frontMatterLocation[0];
                const rawLng: unknown = frontMatterLocation[1];
                const lat =
                    typeof rawLat === 'number'
                        ? rawLat
                        : typeof rawLat === 'string'
                          ? parseFloat(rawLat)
                          : NaN;
                const lng =
                    typeof rawLng === 'number'
                        ? rawLng
                        : typeof rawLng === 'string'
                          ? parseFloat(rawLng)
                          : NaN;
                if (Number.isNaN(lat) || Number.isNaN(lng)) {
                    console.warn(
                        'Unknown location format:',
                        frontMatterLocation,
                    );
                    return null;
                }
                const location = new GeoLatLng(lat, lng);
                verifyLocation(location);
                return location;
            } else {
                // V2 format: a string in the format of `location: "lat,lng"` or `location: ["lat,lng"]`
                // (which is more compatible with Obsidian's property editor)
                let locationToUse: string | null = null;
                if (
                    Array.isArray(frontMatterLocation) &&
                    frontMatterLocation.length === 1 &&
                    typeof frontMatterLocation[0] === 'string' &&
                    frontMatterLocation[0].length > 0
                ) {
                    // What we have seems like the case of `location: ["lat,lng"]`
                    locationToUse = frontMatterLocation[0];
                } else if (
                    typeof frontMatterLocation === 'string' &&
                    frontMatterLocation.length > 0
                ) {
                    locationToUse = frontMatterLocation;
                }
                if (locationToUse) {
                    const locationV2 = locationToUse.match(regex.COORDINATES);
                    if (locationV2?.groups?.lat && locationV2.groups.lng) {
                        const location = new GeoLatLng(
                            parseFloat(locationV2.groups.lat),
                            parseFloat(locationV2.groups.lng),
                        );
                        verifyLocation(location);
                        return location;
                    } else {
                        console.warn(
                            `Unknown front matter location format: `,
                            frontMatterLocation,
                        );
                    }
                }
            }
        } catch (e) {
            console.error(`Error converting location in file ${file.name}:`, e);
        }
    }
    return null;
}

/**
 * Rebuild logical inter-marker {@link Edge} connections across a (possibly filtered) set of layers
 * based on Obsidian wikilinks and frontmatter links between their source notes.
 *
 * Clears any pre-existing edges on each `FileMarker` in $O(V + E)$ time before reconstructing
 * pure logical edges restricted strictly to files represented in `markers`.
 * @param markers Layers currently active in a map view (non-`FileMarker` layers are ignored).
 * @param app Obsidian `App` instance used to inspect cached links.
 * @param showLinks If `false`, returns an empty array without modifying edges.
 * @returns Array of all newly constructed {@link Edge} descriptors for GPU link rendering.
 */
export function addEdgesToMarkers(
    markers: BaseGeoLayer[],
    app: App,
    showLinks: boolean,
): Edge[] {
    if (!showLinks) return [];

    // Step 1: build a map of the markers we received with the files they belong to,
    // and batch-clear all pre-existing edges in O(V + E) instead of O(E^2).
    const filesWithMarkersMap: Map<string, FileWithMarkers> = new Map();
    const clearingSet = new Set<FileMarker>();
    for (const marker of markers) {
        if (marker instanceof FileMarker) {
            clearingSet.add(marker);
            const path = marker.file.path;
            let bucket = filesWithMarkersMap.get(path);
            if (!bucket) {
                bucket = { file: marker.file, markers: [] };
                filesWithMarkersMap.set(path, bucket);
            }
            bucket.markers.push(marker);
        }
    }
    const externalPeersToPrune = new Set<FileMarker>();
    for (const marker of clearingSet) {
        for (let i = 0; i < marker.edges.length; i++) {
            const edge = marker.edges[i];
            if (edge.marker1 !== marker && !clearingSet.has(edge.marker1)) {
                externalPeersToPrune.add(edge.marker1);
            }
            if (edge.marker2 !== marker && !clearingSet.has(edge.marker2)) {
                externalPeersToPrune.add(edge.marker2);
            }
        }
        marker.edges.length = 0;
    }
    for (const peer of externalPeersToPrune) {
        let writeIdx = 0;
        for (let i = 0; i < peer.edges.length; i++) {
            const e = peer.edges[i];
            if (!clearingSet.has(e.marker1) && !clearingSet.has(e.marker2)) {
                peer.edges[writeIdx++] = e;
            }
        }
        peer.edges.length = writeIdx;
    }

    // Step 2: add edges between markers of linked files, keeping a map of visited notes to avoid cycles.
    const nodesSeen: Set<string> = new Set();
    const createdEdges: Edge[] = [];
    for (const fileWithMarkers of filesWithMarkersMap.values()) {
        addEdgesFromFile(
            fileWithMarkers,
            filesWithMarkersMap,
            app,
            nodesSeen,
            createdEdges,
        );
    }
    return createdEdges;
}

/**
 * Add outgoing logical {@link Edge} connections from every marker in `source` to every targeted
 * marker in linked destination files present in `filesWithMarkersMap`, avoiding revisiting files in `nodesSeen`.
 * @param source Source file and its markers whose outgoing links are scanned.
 * @param filesWithMarkersMap Map of vault file paths to their active markers in the current view.
 * @param app Obsidian `App` instance used for link resolution.
 * @param nodesSeen Set of already-processed file paths to prevent duplicate traversal/cycles.
 * @param createdEdges Mutable collector array receiving newly constructed {@link Edge} instances.
 */
function addEdgesFromFile(
    source: FileWithMarkers,
    filesWithMarkersMap: Map<string, FileWithMarkers>,
    app: App,
    nodesSeen: Set<string>,
    createdEdges: Edge[],
) {
    const file = source.file;
    const path = file.path;
    if (nodesSeen.has(path)) {
        // Bail out if a cycle (loop) has been detected
        return;
    }
    nodesSeen.add(path);
    const fileCache = app.metadataCache.getFileCache(file);
    const allLinks = [
        ...(fileCache?.links ?? []),
        ...(fileCache?.frontmatterLinks ?? []),
    ];
    // For every link in the source file to 'destinationFile':
    //   For every marker X in 'destinationFile':
    //     If the link points to marker X, link all source file markers to destination marker X.
    for (const link of allLinks) {
        const destination = app.metadataCache.getFirstLinkpathDest(
            link.link,
            path,
        );
        if (destination?.path && filesWithMarkersMap.has(destination.path)) {
            const destinationFileWithMarkers = filesWithMarkersMap.get(
                destination.path,
            );
            for (const destinationMarker of destinationFileWithMarkers.markers) {
                if (isLayerLinkedFrom(destinationMarker, link, app)) {
                    for (const sourceMarker of source.markers) {
                        if (sourceMarker != destinationMarker) {
                            const edge = new Edge(
                                sourceMarker,
                                destinationMarker,
                            );
                            sourceMarker.addEdge(edge);
                            destinationMarker.addEdge(edge);
                            createdEdges.push(edge);
                        }
                    }
                }
            }
        }
    }
}

/**
 * Determine whether a geographic layer is targeted by a given Obsidian link reference.
 *
 * Frontmatter markers, `GeoJsonLayer` instances, and links without a subpath match as soon as
 * the link resolves to `marker.file`. When a link includes a `#heading` or `#^block` subpath and
 * `marker` is an inline marker, returns `true` only if the resolved subpath matches `marker.fileHeading`
 * or `marker.fileBlock`.
 * @param marker Candidate target layer.
 * @param linkCache Obsidian link, frontmatter link, or embed reference cache entry.
 * @param app Obsidian `App` instance used to resolve heading/block subpaths in `marker.file`.
 * @returns `true` if `linkCache` points to `marker`; otherwise `false`.
 */
export function isLayerLinkedFrom(
    marker: BaseGeoLayer,
    linkCache: LinkCache | FrontmatterLinkCache | ReferenceCache,
    app: App,
) {
    const parsedLink = parseLinktext(linkCache.link);
    const fileMatches =
        parsedLink.path.toLowerCase() === marker.file.basename.toLowerCase() ||
        parsedLink.path === marker.file.name ||
        linkCache.displayText.toLowerCase() ===
            marker.file.basename.toLowerCase();
    // If the link is not pointing at the marker's file at all, there's nothing more to talk about
    if (!fileMatches) return false;

    // Now if it's a front matter marker, being the right file is all we need
    if (marker instanceof FileMarker && marker.isFrontmatterMarker) return true;
    // Also if it's a GeoJSON marker
    if (marker instanceof GeoJsonLayer) return true;
    // If the link doesn't have a subpath, being the right file is all we need too
    if (!parsedLink.subpath) return true;

    // If we get here, the link we received has a subpath (meaning it links to a header/block) and the marker
    // is an inline one. We will therefore return true only if the marker itself has a header/block and it matches
    // the link
    if (!marker.fileBlock && !marker.fileHeading) {
        return false;
    }

    const markerFileCache = app.metadataCache.getFileCache(marker.file);
    const subpath = resolveSubpath(markerFileCache, parsedLink?.subpath);
    if (subpath) {
        if (
            marker.fileBlock &&
            subpath.type === 'block' &&
            subpath.block.id == marker.fileBlock.id
        )
            return true;
        if (
            marker.fileHeading &&
            subpath.type === 'heading' &&
            subpath.current.heading == marker.fileHeading.heading &&
            subpath.current.level == marker.fileHeading.level
        )
            return true;
    }
    return false;
}

/**
 * Populate validated frontmatter emoji, shape, and color overrides on a frontmatter {@link FileMarker}.
 * @param marker Frontmatter marker instance to annotate.
 * @param frontMatter Cached YAML frontmatter record for `marker.file`.
 */
function applyFrontMatterEmojiProps(
    marker: FileMarker,
    frontMatter: Record<string, unknown> | undefined,
): void {
    if (!frontMatter) return;
    const normEmoji =
        normalizeEmojiGlyph(frontMatter['marker-emoji']) ??
        normalizeEmojiGlyph(frontMatter.emoji);
    if (normEmoji) {
        marker.emoji = normEmoji;
        marker.emojiSource = 'frontmatter';
    }

    const rawShape = frontMatter['marker-shape'] ?? frontMatter.markerShape;
    if (typeof rawShape === 'string') {
        const lower = rawShape.trim().toLowerCase();
        if (lower === 'emoji' || lower === 'emoji-pin') {
            marker.emojiShape = lower;
        }
    }

    const rawColor = frontMatter['marker-color'] ?? frontMatter.markerColor;
    if (typeof rawColor === 'string') {
        const safeColor = sanitizeCssColor(rawColor);
        if (safeColor) {
            marker.frontmatterMarkerColor = safeColor;
        }
    }
}

/**
 * Build `FileMarker` instances for every frontmatter and inline geolocation across the given
 * vault files, then evaluate display rules on each resulting marker.
 * @param files Vault Markdown files to scan.
 * @param settings Plugin settings controlling frontmatter keys and inline-location opt-in tags.
 * @param app Obsidian `App` instance for metadata cache and vault reads.
 * @param plugin Active `MapViewPlugin` used to run display rules on all created markers.
 * @param skipMetadata When `true`, skips extracting frontmatter markers and only parses inline locations.
 * @returns Promise resolving to all constructed and styled `FileMarker` instances.
 */
export async function buildAndAppendFileMarkers(
    files: TFile[],
    settings: PluginSettings,
    app: App,
    plugin: MapViewPlugin,
    skipMetadata?: boolean,
): Promise<FileMarker[]> {
    const layers: FileMarker[] = [];
    for (const file of files) {
        const fileCache = app.metadataCache.getFileCache(file);
        const frontMatter = fileCache?.frontmatter;
        const tagNameToSearch = settings.tagForGeolocationNotes?.trim();
        if (frontMatter || tagNameToSearch?.length > 0) {
            if (frontMatter && !skipMetadata) {
                const location = getFrontMatterLocation(file, app, settings);
                if (location) {
                    verifyLocation(location);
                    const marker = new FileMarker(file, location);
                    marker.tags = getAllTags(fileCache);
                    applyFrontMatterEmojiProps(marker, frontMatter);
                    layers.push(marker);
                }
            }
            if (
                utils.hasFrontMatterLocations(frontMatter, fileCache, settings)
            ) {
                const markersFromFile = await getMarkersFromFileContent(
                    file,
                    settings,
                    app,
                );
                layers.push(...markersFromFile);
            }
        }
    }

    const cachedDefaultIconOptions =
        typeof plugin.displayRulesCache?.getDefaults === 'function'
            ? plugin.displayRulesCache.getDefaults()[0]
            : undefined;
    for (const layer of layers) {
        layer.runDisplayRules(plugin, cachedDefaultIconOptions);
    }

    return layers;
}

/**
 * Persist a dragged/repositioned `FileMarker`'s new coordinates back to its backing note.
 *
 * Clamps longitude to `consts.LNG_LIMITS` for frontmatter writes so dragging across the
 * antimeridian does not write out-of-bounds coordinates that would fail `verifyLocation` on reload.
 * Modifying the note triggers Obsidian's metadata/vault listeners to rebuild the marker instance.
 * @param marker The marker being relocated (`marker.location` is updated in place).
 * @param newLocation Target WGS84 coordinate from the drag or move operation.
 * @param settings Plugin settings providing `frontMatterKey`.
 * @param app Obsidian `App` instance used to update frontmatter or inline link text.
 * @returns Promise resolving once the note edit completes.
 */
export async function moveFileMarker(
    marker: FileMarker,
    newLocation: GeoLatLng | LatLngInput,
    settings: PluginSettings,
    app: App,
) {
    const coerced =
        newLocation instanceof GeoLatLng
            ? newLocation
            : GeoLatLng.from(newLocation);
    marker.location = coerced;
    marker.bounds = GeoLatLng.isFinite(coerced)
        ? new GeoLatLngBounds(coerced, coerced)
        : undefined;
    const newLat = marker.location.lat;
    // Clamp longitude to valid WGS84 bounds so antimeridian drags never persist out-of-range coordinates.
    let newLng = marker.location.lng;
    if (newLng < consts.LNG_LIMITS[0]) {
        newLng = consts.LNG_LIMITS[0];
    }
    if (newLng > consts.LNG_LIMITS[1]) {
        newLng = consts.LNG_LIMITS[1];
    }
    // Modify the note containing the marker; Obsidian's vault listeners will rebuild the marker.
    if (marker.isFrontmatterMarker) {
        await utils.verifyOrAddFrontMatter(
            app,
            marker.file,
            settings.frontMatterKey,
            `${newLat},${newLng}`,
            false,
        );
    } else if (marker.geolocationMatch?.groups) {
        await utils.updateInlineGeolocation(
            app,
            marker.file,
            marker.fileLocation,
            marker.geolocationMatch,
            marker.location,
            null,
        );
    }
}
