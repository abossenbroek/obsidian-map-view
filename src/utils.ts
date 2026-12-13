/**
 * @module utils
 * Shared utility functions for desktop- and mobile-safe vault path manipulation,
 * template and safe JSON-path expansion, Markdown note/front matter/inline geolocation
 * editing, workspace leaf lookup, tag/query helpers, and API-key log scrubbing.
 */
import dayjs from 'dayjs';
import {
    App,
    type BlockCache,
    type CachedMetadata,
    Editor,
    type EditorPosition,
    type FrontMatterCache,
    getAllTags,
    getFrontMatterInfo,
    type HeadingCache,
    MarkdownView,
    Notice,
    Platform,
    TFile,
    WorkspaceLeaf,
} from 'obsidian';
import type { LatLngLike } from 'src/geo/latLng';
import wildcard from 'wildcard';
import * as regex from './regex';
import * as settings from './settings';

/**
 * Pure TypeScript vault path joiner and normalizer (desktop & mobile safe; avoids Node.js `path`).
 * Converts backslashes to `/`, drops empty and `.` segments, and resolves `..` segments
 * clamped at the vault root.
 *
 * @param parts Path segments or relative subpaths to join.
 * @returns Normalized `/`-separated vault-relative path.
 */
export function joinVaultPath(...parts: string[]): string {
    const segments: string[] = [];
    for (const part of parts) {
        if (!part) continue;
        for (const segment of part.replace(/\\/g, '/').split('/')) {
            if (!segment || segment === '.') continue;
            if (segment === '..') {
                if (segments.length > 0) segments.pop();
            } else {
                segments.push(segment);
            }
        }
    }
    return segments.join('/');
}

/**
 * An ordered stack (most recently active first) of recently used workspace leaves,
 * maintained by the main plugin object.
 */
export const lastUsedLeaves: WorkspaceLeaf[] = [];

/**
 * Returns the most recently used attached, unpinned `MarkdownView` leaf from {@link lastUsedLeaves}.
 *
 * @returns The first valid unpinned Markdown leaf, or `null` if none exists.
 */
export function getLastUsedValidMarkdownLeaf() {
    for (const leaf of lastUsedLeaves) {
        if (
            leaf.parent &&
            leaf.view instanceof MarkdownView &&
            !leaf.getViewState()?.pinned
        ) {
            return leaf;
        }
    }
    return null;
}

const FORBIDDEN_JSON_PATH_PARTS = new Set([
    '__proto__',
    'constructor',
    'prototype',
]);

/**
 * Resolves a dot-delimited JSON path (optionally wrapped in curly braces, e.g. `"a.b.0"`)
 * against an arbitrary JSON-like value using safe own-property lookups only.
 * Blocks prototype-chain traversal (`__proto__`, `constructor`, `prototype`) to prevent
 * prototype pollution or unintended property leakage.
 *
 * @param json Root object or array to traverse.
 * @param path Dot-separated property/index path.
 * @returns Stringified primitive value (`string`, `number`, or `boolean`) at `path`, or `undefined` if missing, blocked, or non-primitive.
 */
export function resolveJsonPath(
    json: unknown,
    path: string,
): string | undefined {
    // Convert a string path like "some.path.to.data.0" to the value at that path in JSON
    // Remove leading/trailing curly braces and split the path into parts
    const pathParts = path.replace(/[{}]/g, '').split('.');
    // Use reduce with safe own-property record lookups to traverse the path
    const value = pathParts.reduce<unknown>((current, part) => {
        if (FORBIDDEN_JSON_PATH_PARTS.has(part)) {
            return undefined;
        }
        if (
            current !== null &&
            typeof current === 'object' &&
            Object.keys(current).includes(part)
        ) {
            return (current as Record<string, unknown>)[part];
        }
        return undefined;
    }, json);
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean')
        return String(value);
    return undefined;
}

/**
 * Minimal typed shape for a place object returned by the Google Places API (New).
 */
export type GooglePlacesApiPlace = {
    location?: {
        latitude?: number;
        longitude?: number;
    };
    displayName?: {
        text?: string;
    };
    formattedAddress?: string;
    [key: string]: unknown;
};

/**
 * Optional provider-specific metadata attached to a search result for note template interpolation.
 */
export type ExtraLocationData = {
    googleMapsPlaceData?: google.maps.places.PlaceResult | GooglePlacesApiPlace;
};

function replaceJsonPaths(content: string, json: ExtraLocationData) {
    // Use regex to find all patterns like {{some.path.to.data.0}}

    // Find patterns to replace that start with an attribute of json
    for (const [key, data] of Object.entries(json)) {
        const regex = new RegExp(`{{${key}\\.(.*?)}}`, 'g');
        return content.replace(regex, (_, path: string) => {
            const result = resolveJsonPath(data, path);
            return result ? result : '';
        });
    }
    return content;
}

/**
 * Expands Map View template placeholders in `s`:
 * - `{{date:<dayjs-format>}}` formatted with the current local time via `dayjs`
 * - `{{query}}` replaced with `query`
 * - `{{<key>.<jsonPath>}}` resolved safely against `extraLocationData` via {@link resolveJsonPath}
 *
 * @param s Template string to expand.
 * @param query Replacement value for `{{query}}`. Defaults to `''`.
 * @param extraLocationData Optional structured location metadata for JSON-path placeholders. Defaults to `{}`.
 * @returns The expanded string.
 */
export function formatWithTemplates(
    s: string,
    query = '',
    extraLocationData: ExtraLocationData = {},
) {
    const datePattern = /{{date:([a-zA-Z\-/.:]*)}}/g;
    const queryPattern = /{{query}}/g;
    let replaced = s
        .replace(datePattern, (_, pattern: string) => {
            return dayjs().format(pattern);
        })
        .replace(queryPattern, query);

    replaced = replaceJsonPaths(replaced, extraLocationData);

    return replaced;
}

/**
 * Replaces `$filename$` placeholders inside embedded map query templates with `fileName`.
 *
 * @param s Template string containing optional `$filename$` tokens.
 * @param fileName File name to substitute for `$filename$`.
 * @returns The formatted string.
 */
export function formatEmbeddedWithTemplates(s: string, fileName: string) {
    const fileNamePattern = /\$filename\$/g;
    const replaced = s.replace(fileNamePattern, fileName);
    return replaced;
}

/**
 * Escapes all double-quote (`"`) characters in `s` as `\"` for inclusion in quoted query clauses.
 *
 * @param s Raw string to escape.
 * @returns String with double quotes backslash-escaped.
 */
export function escapeDoubleQuotes(s: string) {
    const escapePattern = /"/g;
    const replaced = s.replace(escapePattern, '\\$&');
    return replaced;
}

type NewNoteType = 'singleLocation' | 'multiLocation';

const CURSOR = '$CURSOR$';

function sanitizeFileName(s: string) {
    // Note that the slash character '/' is deliberately not here. It must be considered as a legal part of a file
    // name so users can specify directories
    const illegalChars = /[?<>:*|"]/g;
    return s.replace(illegalChars, '-');
}

/**
 * Sanitizes a place name for use as a standalone note filename by replacing filesystem-illegal
 * characters (`?<>:*|"`) as well as forward slashes (`/`) with `-`.
 *
 * @param s Raw place name string.
 * @returns Safe filename stem without directory separators or illegal characters.
 */
export function sanitizePlaceNameForNoteName(s: string) {
    const initiallySanitized = sanitizeFileName(s);
    // In addition to the sanitization used for file names, we do additional sanitization that is meant for
    // *place names*, which are not supposed to include a slash
    const moreIllegalCars = /\//g;
    return initiallySanitized.replace(moreIllegalCars, '-');
}

/**
 * Creates a new Markdown note populated with either a front matter location property
 * (`'singleLocation'`) or an empty `locations:` front matter entry plus an inline `geo:` link
 * (`'multiLocation'`), merging optional template content and avoiding filename collisions.
 *
 * @param app Obsidian App instance.
 * @param newNoteType Location format (`'singleLocation'` for front matter or `'multiLocation'` for inline geolink).
 * @param directory Vault-relative target directory path (empty string for vault root).
 * @param fileName Note name without `.md` extension (may include subdirectories).
 * @param location Coordinate string formatted as `lat,lng`.
 * @param frontMatterKey YAML property name used when `newNoteType` is `'singleLocation'`.
 * @param templatePath Optional vault path to a Markdown template file whose front matter and body are merged.
 * @param extraLocationData Optional provider metadata used for template placeholder expansion.
 * @returns Promise resolving to `[createdFile, cursorOffset]` where `cursorOffset` is the character index for initial cursor placement.
 * @throws When `app.vault.create` fails (wraps the underlying error on `error.cause`).
 */
export async function newNote(
    app: App,
    newNoteType: NewNoteType,
    directory: string,
    fileName: string,
    location: string,
    frontMatterKey: string,
    templatePath: string,
    extraLocationData?: ExtraLocationData,
): Promise<[TFile, number]> {
    let templateContent = '';
    if (templatePath && templatePath.length > 0)
        templateContent = await app.vault.adapter.read(templatePath);

    templateContent = formatWithTemplates(
        templateContent,
        '',
        extraLocationData,
    );

    const templateFrontMatterInfo = getFrontMatterInfo(templateContent);

    let newFrontMatterContents: string;
    let contentsBody: string;
    // `$CURSOR$` is used to set the cursor
    if (newNoteType === 'singleLocation') {
        newFrontMatterContents = `${frontMatterKey}: "${location}"`;
        contentsBody = CURSOR;
    } else {
        newFrontMatterContents = 'locations:';
        contentsBody = `[${CURSOR}](geo:${location})\n`;
    }
    let content = `---\n${newFrontMatterContents}\n${
        templateFrontMatterInfo.frontmatter
    }---\n\n${contentsBody}${templateContent.substring(
        templateFrontMatterInfo.contentStart,
    )}`;

    if (!directory) directory = '';
    if (!fileName) fileName = '';
    const filePath = joinVaultPath(directory, fileName);
    let fullName = sanitizeFileName(filePath);
    if (await app.vault.adapter.exists(fullName + '.md'))
        fullName += Math.random() * 1000;
    const cursorLocation = content.indexOf(CURSOR);
    content = content.replace(CURSOR, '');
    try {
        const file = await app.vault.create(fullName + '.md', content);
        return [file, cursorLocation];
    } catch (e: unknown) {
        console.error('Map View: cannot create file', fullName, e);
        const detail =
            e instanceof Error
                ? e.message
                : typeof e === 'string'
                  ? e
                  : 'unknown error';
        const error: Error & { cause?: unknown } = new Error(
            `Cannot create file named ${fullName}: ${detail}`,
        );
        error.cause = e;
        throw error;
    }
}

/**
 * Moves the editor cursor (or highlights the entire target line) to a character offset
 * within the note and focuses the editor.
 *
 * @param editor Obsidian `Editor` instance to navigate.
 * @param fileLocation Zero-based character offset in the document (`0` focuses without repositioning).
 * @param highlight When `true`, selects the entire line containing `fileLocation`; otherwise places the cursor.
 * @returns Promise resolving after cursor/selection update and focus.
 */
export async function goToEditorLocation(
    editor: Editor,
    fileLocation: number,
    highlight: boolean,
) {
    if (fileLocation) {
        const pos = editor.offsetToPos(fileLocation);
        if (highlight) {
            const lineContent = editor.getLine(pos.line);
            editor.setSelection(
                { ch: 0, line: pos.line },
                { ch: lineContent.length, line: pos.line },
            );
        } else {
            editor.setCursor(pos);
            editor.refresh();
        }
    }
    editor.focus();
}

/**
 * Creates or updates a YAML front matter property (`fieldName: fieldValue`) on `file`
 * using `app.fileManager.processFrontMatter`.
 *
 * @param app Obsidian App instance.
 * @param file Target Markdown file to update.
 * @param fieldName Front matter key name.
 * @param fieldValue Value to assign to `fieldName`.
 * @param skipIfExists When `true` (default), leaves an existing non-null property untouched.
 * @returns Promise resolving to `true` if the front matter was modified, or `false` if skipped.
 */
export async function verifyOrAddFrontMatter(
    app: App,
    file: TFile,
    fieldName: string,
    fieldValue: string,
    skipIfExists: boolean = true,
): Promise<boolean> {
    let locationAdded = false;
    await app.fileManager.processFrontMatter(
        file,
        (frontmatter: Record<string, unknown>) => {
            if (
                fieldName in frontmatter &&
                frontmatter[fieldName] !== null &&
                skipIfExists
            ) {
                locationAdded = false;
                return;
            }
            frontmatter[fieldName] = fieldValue;
            locationAdded = true;
        },
    );
    return locationAdded;
}

/**
 * Ensures `file` will be scanned by Map View for inline geolocations, either because it
 * already contains `settings.tagForGeolocationNotes` or by adding an empty `locations:`
 * front matter property.
 *
 * @param app Obsidian App instance.
 * @param editor Optional active `Editor` to inspect in-memory text; when `null`, reads `file` from the vault.
 * @param file Target Markdown file.
 * @param settings Current plugin settings supplying `tagForGeolocationNotes`.
 * @returns Promise resolving to `true` if front matter was modified, or `false` if the note was already eligible.
 */
export async function verifyOrAddFrontMatterForInline(
    app: App,
    // If no editor, the content of the file is used instead
    editor: Editor | null,
    file: TFile,
    settings: settings.PluginSettings,
): Promise<boolean> {
    // If the user has a custom tag to denote a location, and this tag exists in the note, there's no need to add
    // a front-matter
    const tagNameToSearch = settings.tagForGeolocationNotes?.trim();
    if (tagNameToSearch?.length > 0) {
        if (editor) {
            // If the user supplied an editor, use it to search for the tag name
            if (editor.getValue()?.contains(tagNameToSearch)) return false;
        } else {
            // Otherwise we need to open the file
            const content = await app.vault.read(file);
            if (content.includes(tagNameToSearch)) return false;
        }
    }
    // Otherwise, verify this note has a front matter with an empty 'locations' tag
    return await verifyOrAddFrontMatter(app, file, 'locations', '');
}

/**
 * Updates the coordinates and optional display label of an existing inline `[name](geo:lat,lng)`
 * link in `file`, preserving any trailing inline `tag:...` annotations that followed the link.
 *
 * @param app Obsidian App instance.
 * @param file The `TFile` containing the inline geolocation to update.
 * @param fileLocation Zero-based character offset in `file` where the inline link begins.
 * @param geolocationMatch Regex match result (with named capture groups `name`, `lat`, `lng`) for the inline geolocation.
 * @param newLocation Replacement geographic coordinate.
 * @param newName Replacement link label, or `null` to keep the existing matched `name`.
 * @returns Promise resolving once the vault file has been modified (or no-oping if the match cannot be re-parsed).
 */
export async function updateInlineGeolocation(
    app: App,
    file: TFile,
    fileLocation: number,
    geolocationMatch: RegExpMatchArray,
    newLocation: LatLngLike,
    newName: string | null,
): Promise<void> {
    const content = await app.vault.read(file);
    const groups = geolocationMatch?.groups;
    if (groups) {
        const newGeoLocationText = `[${newName ?? groups.name}](geo:${newLocation.lat},${newLocation.lng})`;
        // We want to replace just the part containing the coordinates, not optional tags that follow and are
        // included in geolocationMatch. So we do a re-match without any tags, to know the length of the part
        // we want to replace.
        // The "old" inline syntax isn't supported here, but it's so antique I think it's fine.
        const matchWithoutTags = geolocationMatch[0].match(
            regex.INLINE_LOCATION_WITHOUT_TAGS,
        );
        if (!matchWithoutTags) {
            console.error(
                'Cannot update inline geolocation:',
                geolocationMatch[0],
            );
            return;
        }
        const oldGeolocationText = matchWithoutTags[0];
        const before = content.slice(0, fileLocation);
        const after = content.slice(fileLocation + oldGeolocationText.length);
        await app.vault.modify(file, `${before}${newGeoLocationText}${after}`);
    }
}

/**
 * Substitutes `$PATH$` placeholders in `settings.queryForFollowActiveNote` with `file.path`.
 *
 * @param file Active note file whose vault path will be interpolated.
 * @param settings Current plugin settings containing `queryForFollowActiveNote`.
 * @returns Resolved Map View query string for follow-active-note mode.
 */
export function replaceFollowActiveNoteQuery(
    file: TFile,
    settings: settings.PluginSettings,
) {
    return settings.queryForFollowActiveNote.replace(/\$PATH\$/g, file.path);
}

/**
 * Returns the `MarkdownView` for `leafToUse` if it holds one, falling back to the workspace's
 * currently active `MarkdownView`.
 *
 * @param app Obsidian App instance.
 * @param leafToUse Optional preferred workspace leaf.
 * @returns The resolved `MarkdownView`, or `null` if no Markdown view is active.
 */
export function getView(app: App, leafToUse?: WorkspaceLeaf): MarkdownView {
    const view =
        leafToUse && leafToUse.view instanceof MarkdownView
            ? leafToUse.view
            : app.workspace.getActiveViewOfType(MarkdownView);
    return view;
}

/**
 * Returns the `Editor` associated with `leafToUse` or the active `MarkdownView`.
 *
 * @param app Obsidian App instance.
 * @param leafToUse Optional preferred workspace leaf.
 * @returns The active `Editor`, or `null` when no Markdown view is found.
 */
export function getEditor(app: App, leafToUse?: WorkspaceLeaf): Editor {
    const view = getView(app, leafToUse);
    if (view) return view.editor;
    return null;
}

/**
 * Returns the `TFile` open in `leafToUse` or the active `MarkdownView`.
 *
 * @param app Obsidian App instance.
 * @param leafToUse Optional preferred workspace leaf.
 * @returns The associated `TFile`, or `null` when no Markdown view is found.
 */
export function getFile(app: App, leafToUse?: WorkspaceLeaf): TFile {
    const view = getView(app, leafToUse);
    if (view) return view.file;
    return null;
}

/**
 * Inserts an inline `[label](geo:lat,lng)` link into `editor` at the current selection or
 * over an explicit single-line replacement span, places the cursor right inside `[`, and
 * ensures `file` has inline-location front matter registration.
 *
 * @param app Obsidian App instance.
 * @param location Geographic coordinate to format as `geo:lat,lng`.
 * @param editor Target Obsidian `Editor` instance.
 * @param file Backing `TFile` for front matter verification.
 * @param settings Current plugin settings.
 * @param replaceStart Optional start position of the range to replace; when omitted (or `replaceLength` is falsy), replaces the current selection.
 * @param replaceLength Optional number of characters on `replaceStart.line` to replace starting at `replaceStart.ch`.
 * @param label Optional initial text placed inside `[...]`. Defaults to `''`.
 * @returns Promise resolving after insertion and front matter verification.
 */
export async function insertLocationToEditor(
    app: App,
    location: LatLngLike,
    editor: Editor,
    file: TFile,
    settings: settings.PluginSettings,
    replaceStart?: EditorPosition,
    replaceLength?: number,
    label?: string,
) {
    const locationString = `[${label ?? ''}](geo:${location.lat},${
        location.lng
    })`;
    const cursor = editor.getCursor();
    if (replaceStart && replaceLength) {
        editor.replaceRange(locationString, replaceStart, {
            line: replaceStart.line,
            ch: replaceStart.ch + replaceLength,
        });
    } else editor.replaceSelection(locationString);
    // We want to put the cursor right after the beginning of the newly-inserted link
    const newCursorPos = replaceStart ? replaceStart.ch + 1 : cursor.ch + 1;
    editor.setCursor({ line: cursor.line, ch: newCursorPos });
    await verifyOrAddFrontMatterForInline(app, editor, file, settings);
}

/**
 * Matches string `s` against global regex `r` and returns the match spanning `position`
 * (inclusive of both endpoints), typically used for cursor-aware autocomplete.
 *
 * @param s Input string (e.g. an editor line or query string).
 * @param r Global regular expression (`g` flag required by `matchAll`).
 * @param position Zero-based character offset to test for containment.
 * @returns The matching `RegExpMatchArray` containing `position`, or `null` if none spans it.
 */
export function matchByPosition(
    s: string,
    r: RegExp,
    position: number,
): RegExpMatchArray {
    const matches = s.matchAll(r);
    for (const match of matches) {
        if (
            match.index <= position &&
            position <= match.index + match[0].length
        )
            return match;
    }
    return null;
}

/**
 * Returns whether Obsidian is currently running on a mobile platform (`Platform.isMobile`).
 *
 * @param _app Obsidian App instance (reserved for legacy callers).
 * @returns `true` on iOS/Android mobile Obsidian, `false` on desktop.
 */
export function isMobile(_app: App): boolean {
    return Platform.isMobile;
}

/**
 * Shortens `file.basename` with a middle ellipsis (`first6...last6`) when longer than 12 characters.
 *
 * @param file Target Obsidian file.
 * @returns Original basename if `<= 12` characters, otherwise a 15-character middle-truncated string.
 */
export function trimmedFileName(file: TFile) {
    const MAX_LENGTH = 12;
    const name = file.basename;
    if (name.length > MAX_LENGTH)
        return (
            name.slice(0, MAX_LENGTH / 2) +
            '...' +
            name.slice(name.length - MAX_LENGTH / 2)
        );
    else return name;
}

/**
 * Resolves the configured pane/tab opening behavior for a mouse interaction based on
 * middle-click (`ev.button === 1`), Ctrl-click (`ev.ctrlKey`), or regular click.
 *
 * @param settings Current plugin settings containing click-behavior preferences.
 * @param ev Triggering DOM `MouseEvent`.
 * @param settingType Whether to resolve note-opening (`'openNote'`) or map-opening (`'openMap'`) behavior.
 * @returns The configured open-behavior setting value.
 */
export function mouseEventToOpenMode(
    settings: settings.PluginSettings,
    ev: MouseEvent,
    settingType: 'openMap' | 'openNote',
) {
    // There are events that don't include middle-click information (some 'click' handlers), so in such cases
    // we invoke this function from keyDown, and don't want to invoke it twice in case it wasn't actually
    // a middle click
    if (settingType === 'openNote') {
        if (ev.button === 1) return settings.markerMiddleClickBehavior;
        else if (ev.ctrlKey) return settings.markerCtrlClickBehavior;
        else return settings.markerClickBehavior;
    } else {
        if (ev.button === 1) return settings.openMapMiddleClickBehavior;
        else if (ev.ctrlKey) return settings.openMapCtrlClickBehavior;
        else return settings.openMapBehavior;
    }
}

/**
 * Computes a fast non-cryptographic DJB2 32-bit hash string for cache/marker ID generation.
 *
 * @param s Input string to hash.
 * @returns Base-10 string representation of the signed 32-bit DJB2 hash.
 */
export function djb2Hash(s: string) {
    let hash = 5381;
    for (let i = 0; i < s.length; i++) {
        hash = (hash << 5) + hash + s.charCodeAt(i); /* hash * 33 + c */
    }
    return hash.toString();
}

/**
 * Locates the nearest preceding heading and the enclosing block (if any) for a character
 * offset inside a Markdown file's cached metadata.
 *
 * @param fileMetadata Obsidian `CachedMetadata` for the file.
 * @param fileOffset Zero-based character offset within the file.
 * @returns Tuple `[heading, block]` where either element may be `null` or `undefined` if not found.
 */
export function getHeadingAndBlockForFilePosition(
    fileMetadata: CachedMetadata,
    fileOffset: number,
): [HeadingCache?, BlockCache?] {
    const headings = fileMetadata.headings;
    const blocks = fileMetadata.blocks;
    let foundHeading: HeadingCache = null;
    let foundBlock: BlockCache = null;
    if (headings) {
        // Find the last heading that was before the file offset, if any (this counts as the location's heading)
        for (
            let arrayIndex = headings.length - 1;
            arrayIndex >= 0 && !foundHeading;
            arrayIndex--
        ) {
            if (headings[arrayIndex].position.start.offset <= fileOffset) {
                foundHeading = headings[arrayIndex];
            }
        }
    }
    if (blocks) {
        foundBlock = Object.values(blocks).find((block: BlockCache) => {
            return (
                block.position.start.offset <= fileOffset &&
                fileOffset <= block.position.end.offset
            );
        });
    }
    return [foundHeading, foundBlock];
}

/**
 * Momentarily captures the pointer coordinates on the next `mousemove` event without
 * maintaining a persistent listener on `activeDocument`.
 *
 * @returns Promise resolving to `{ x, y }` client viewport coordinates on the next mouse movement.
 */
export async function getMousePosition(): Promise<{ x: number; y: number }> {
    return new Promise((resolve) => {
        activeDocument.addEventListener(
            'mousemove',
            function handler(ev: MouseEvent) {
                activeDocument.removeEventListener('mousemove', handler);
                resolve({ x: ev.clientX, y: ev.clientY });
            },
        );
    });
}

/**
 * Returns the regex match if `cursorPosition` lies within a `tag:...` expression on `line`.
 *
 * @param line Text line to inspect.
 * @param cursorPosition Zero-based character offset of the cursor within `line`.
 * @returns Matching `RegExpMatchArray` for {@link regex.TAG_NAME_WITH_HEADER}, or `null` if none spans `cursorPosition`.
 */
export function getTagUnderCursor(
    line: string,
    cursorPosition: number,
): RegExpMatchArray {
    return matchByPosition(line, regex.TAG_NAME_WITH_HEADER, cursorPosition);
}

/**
 * Lazily concatenates multiple iterables (potentially of different backing types such as
 * `Map` values and `Array`s) into a single single-pass generator without copying.
 * Because generators are single-use, callers requiring multiple passes must invoke this again.
 *
 * @param iterables Zero or more iterables to yield sequentially.
 * @returns A single-pass `Iterable` yielding all elements from each input iterable in order.
 * @yields Each element from the input iterables in sequence.
 */
export function* combineIterables<T>(...iterables: Iterable<T>[]): Iterable<T> {
    for (const iterable of iterables) {
        yield* iterable;
    }
}

/**
 * Determines whether a note opts in to inline-geolocation scanning, either by declaring a
 * `locations` front matter key or by carrying a tag matching `settings.tagForGeolocationNotes`
 * (supports wildcard matching).
 *
 * @param frontMatter Parsed YAML front matter cache for the note, if any.
 * @param fileCache Full Obsidian `CachedMetadata` for the note.
 * @param settings Current plugin settings supplying `tagForGeolocationNotes`.
 * @returns `true` if the note should be parsed for inline geolocations; otherwise `false`.
 */
export function hasFrontMatterLocations(
    frontMatter: FrontMatterCache,
    fileCache: CachedMetadata,
    settings: settings.PluginSettings,
): boolean {
    const tagNameToSearch = settings.tagForGeolocationNotes?.trim();
    const wildcardMatch = wildcard as (
        pattern: string,
        tags: string[] | null,
    ) => string[] | boolean;
    return Boolean(
        (frontMatter && 'locations' in frontMatter) ||
        (tagNameToSearch?.length > 0 &&
            wildcardMatch(tagNameToSearch, getAllTags(fileCache))),
    );
}

/**
 * Appends a formatted `[label](geo:lat,lng)` inline link (with optional `tag:...` suffixes)
 * under a chosen heading or at the end of `file`, then ensures inline-location front matter
 * registration via {@link verifyOrAddFrontMatterForInline}.
 *
 * @param file Target note file.
 * @param heading Exact heading text under which to insert, or `null` to append to the end of the file.
 * @param label Link display label.
 * @param location Geographic coordinate to serialize.
 * @param tags Inline tags (with or without leading `#`) appended via {@link makeInlineTagsList}.
 * @param app Obsidian App instance.
 * @param settings Current plugin settings.
 * @returns Promise resolving after the note content and front matter have been updated.
 */
export async function appendGeolocationToNote(
    file: TFile,
    heading: string | null,
    label: string,
    location: LatLngLike,
    tags: string[],
    app: App,
    settings: settings.PluginSettings,
) {
    const tagsString = tags.length > 0 ? ' ' + makeInlineTagsList(tags) : '';
    const locationString = `\n[${label}](geo:${location.lat},${location.lng})${tagsString}\n`;
    await appendToNoteAtHeadingOrEnd(file, heading, locationString, app);
    await verifyOrAddFrontMatterForInline(app, null, file, settings);
}

/**
 * Appends `text` either immediately before the heading following `heading` (i.e. at the end
 * of that section) or at the end of `file` when `heading` is `null` or is the last heading.
 * Displays an Obsidian `Notice` and aborts without writing if a non-null `heading` is no
 * longer present in the file's cached headings.
 *
 * @param file Target note file.
 * @param heading Exact heading text to append under, or `null` to append at EOF.
 * @param text Markdown text to insert.
 * @param app Obsidian App instance.
 * @returns Promise resolving once the append/modify completes or aborts.
 */
export async function appendToNoteAtHeadingOrEnd(
    file: TFile,
    heading: string | null, // When null, appending to the end of the file
    text: string,
    app: App,
) {
    let nextHeading: HeadingCache | null = null;
    // If a heading is given, try to locate it.
    // If we managed to, our goal is to find the *next* heading in the file, and append right before it.
    if (heading) {
        const fileHeadings = app.metadataCache.getFileCache(file)?.headings;
        const headingObject =
            fileHeadings?.findIndex((h) => h.heading === heading) ?? null;
        if (headingObject > -1) nextHeading = fileHeadings[headingObject + 1];
        else {
            new Notice(
                `Can't find heading ${heading}, file may have changed after you selected it.`,
            );
            return;
        }
    }
    // If we found a next heading, we append right before it.
    // If we haven't, or if heading was not given in the first place, append at the end of the file.
    if (nextHeading) {
        const fileContent = await app.vault.read(file);
        const posToAppend = nextHeading.position.start.offset - 1;
        const newContent =
            fileContent.slice(0, posToAppend) +
            text +
            fileContent.slice(posToAppend);
        await app.vault.modify(file, newContent);
    } else {
        // Append at the end of file
        await app.vault.append(file, text);
    }
}

/**
 * Converts a list of Obsidian tags (e.g. `['#abc', '#def']`) into Map View's space-separated
 * inline tag syntax (`'tag:abc tag:def'`), stripping the first `#` from each tag.
 *
 * @param tags Array of tag strings (with or without leading `#`).
 * @returns Space-delimited inline `tag:...` string.
 */
export function makeInlineTagsList(tags: string[]) {
    // Remove the '#' symbols
    const rawTags = tags.map((tag) => tag.replace('#', ''));
    return rawTags
        .map((tag) => {
            return `tag:${tag}`;
        })
        .join(' ');
}

/**
 * Formats a duration in minutes as `"<m> minutes"` (when `< 60`) or `"<h>:<mm> hours"`.
 *
 * @param minutes Duration in minutes.
 * @returns Human-readable duration string.
 */
export function formatTime(minutes: number) {
    if (minutes < 60) {
        return `${Math.floor(minutes)} minutes`;
    } else {
        const hours = Math.floor(minutes / 60);
        const remainingMinutes = Math.floor(minutes % 60);
        return `${hours}:${remainingMinutes.toString().padStart(2, '0')} hours`;
    }
}

/**
 * Scrubs API keys from log or error text by:
 * 1. Replacing values of `api_key=`, `apikey=`, and `key=` query parameters with `[REDACTED]`.
 * 2. Replacing every literal occurrence of each provided secret (of length `>= 6` to avoid
 *    mangling short unrelated substrings) with `[REDACTED]`.
 *
 * @param text Raw error message, URL, or log string to sanitize.
 * @param secrets Optional list of configured secret strings to scrub verbatim. Defaults to `[]`.
 * @returns Sanitized text with sensitive keys replaced by `[REDACTED]`.
 */
export function scrubApiKeys(
    text: string,
    secrets: Array<string | undefined> = [],
): string {
    let scrubbed = text.replace(
        /([?&](?:api_?key|key)=)[^&\s'"`)]+/gi,
        '$1[REDACTED]',
    );
    for (const secret of secrets) {
        if (secret && secret.length >= 6) {
            scrubbed = scrubbed.split(secret).join('[REDACTED]');
        }
    }
    return scrubbed;
}

let collapsibleIdCounter = 0;

/**
 * Generates a unique DOM `id` for collapsible UI sections, using
 * `crypto.randomUUID()` when available and falling back to a monotonic
 * counter + timestamp/random suffix in non-secure WebView contexts.
 *
 * @returns Unique `collapsible-...` element identifier.
 */
export function generateCollapsibleId(): string {
    collapsibleIdCounter += 1;
    const randomPart =
        typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
            ? crypto.randomUUID()
            : `${Date.now().toString(36)}-${collapsibleIdCounter.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    return `collapsible-${randomPart}`;
}

/**
 * Performs a WebKit- and Svelte-5-proxy-safe deep clone of plain JSON-compatible
 * data structures. Uses `structuredClone` when available and transparently falls
 * back to `JSON.parse(JSON.stringify(...))` if `structuredClone` is missing or
 * throws (such as `DataCloneError` on Svelte `$state` proxies).
 *
 * @param value Value to deep-clone.
 * @returns Detached deep clone of `value`.
 */
export function safeDeepClone<T>(value: T): T {
    if (value === null || typeof value !== 'object') {
        return value;
    }
    if (typeof structuredClone === 'function') {
        try {
            return structuredClone(value);
        } catch {
            // Fall back to JSON clone for Svelte 5 proxies or non-cloneable host wrappers.
        }
    }
    return JSON.parse(JSON.stringify(value)) as T;
}
