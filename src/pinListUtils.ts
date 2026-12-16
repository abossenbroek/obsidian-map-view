/**
 * @module pinListUtils
 * Pure Markdown pin-list utilities and atomic Obsidian `vault.process` wrappers for quick
 * GPS/thumb/crosshair pin dropping and editing.
 *
 * Key invariants:
 * - **3-pass pin disambiguation** ({@link resolvePinLineIndex}): locates an inline pin reliably
 *   even when concurrent edits shift line numbers or rename labels externally.
 * - **YAML frontmatter & fenced-code-block safety**: {@link findYamlFrontmatterEndLine} and
 *   {@link computeFencedLineMask} ensure headings, list detection, and quick-drop insertions never
 *   corrupt YAML frontmatter or misinterpret `# comments` inside fenced code blocks as headings.
 * - **Frontmatter-before-line-index ordering**: {@link appendPinToNote} ensures inline-location
 *   frontmatter exists *before* inserting and computing the returned 0-based `lineIndex`.
 */

import { App, TFile } from 'obsidian';
import { GeoLatLng, type LatLngLike, normalizeLng } from 'src/geo/latLng';
import { normalizeEmojiGlyph } from 'src/icons/emojiPins';
import type { AccuracyQuality } from 'src/realTimeLocation';
import * as regex from 'src/regex';
import type { PluginSettings } from 'src/settings';
import { verifyOrAddFrontMatterForInline } from 'src/utils';

/** Auto-generated default label style for newly dropped quick pins. */
export type QuickPinLabelFormat = 'time' | 'sequential' | 'empty';

/**
 * Discriminated UI state rendered by `PinDropSheet.svelte` during either crosshair aiming
 * (`mode: 'crosshair'`) or active pin placement/editing (`mode: 'pin'`).
 */
export type PinDropSheetState =
    | {
          /** Crosshair aiming mode before a pin is committed. */
          mode: 'crosshair';
          /** Current map center latitude in degrees. */
          lat: number;
          /** Current map center longitude in degrees. */
          lng: number;
          /** Current Leaflet zoom level. */
          zoom: number;
          /** Estimated touch/crosshair placement uncertainty radius in meters at `zoom`. */
          precisionMeters: number;
          /** Basename of the note that will receive the dropped pin. */
          targetNoteName: string;
      }
    | {
          /** Active dropped or opened pin editing mode. */
          mode: 'pin';
          /** Origin of the active pin session (`'gps'`, `'thumb'`, `'crosshair'`, or `'existing'`). */
          source: 'gps' | 'thumb' | 'crosshair' | 'existing';
          /** Current pin latitude in degrees. */
          lat: number;
          /** Current pin longitude in degrees. */
          lng: number;
          /** Current Leaflet zoom level. */
          zoom: number;
          /** Reported GPS accuracy or zoom-derived touch precision radius in meters. */
          accuracyMeters: number;
          /** Qualitative accuracy tier derived from `accuracyMeters`. */
          accuracyQuality: AccuracyQuality;
          /** `true` while GPS acquisition is still actively refining coordinates. */
          isRefining: boolean;
          /** Optional GPS altitude in meters above WGS84 ellipsoid, or `null` when unavailable. */
          altitudeMeters: number | null;
          /** Current pin display label. */
          label: string;
          /** Current single-line inline note written after the pin link. */
          note: string;
          /** Strictly inline normalized `#tags` attached to this pin. */
          tags: string[];
          /** Optional normalized emoji glyph stored on this pin (`emoji:<glyph>`). */
          emoji?: string;
          /** `true` when editing a note-level frontmatter marker instead of an inline Markdown pin line. */
          isFrontmatter?: boolean;
          /** Quick-pick tag suggestions shown in the sheet. */
          suggestedTags: string[];
          /** Basename of the backing note. */
          targetNoteName: string;
      };

/** Structured data serialized into or updated on a single inline Markdown pin line. */
export type PinLineData = {
    /** Pin latitude in WGS84 degrees. */
    lat: number;
    /** Pin longitude in WGS84 degrees. */
    lng: number;
    /** Display label inside `[label](geo:...)` (sanitized before serialization). */
    label: string;
    /** Optional normalized emoji serialized as an `emoji:<glyph>` token. */
    emoji?: string;
    /** Optional plain-text note appended on the same line after any inline tags. */
    note?: string;
    /** Optional inline tags (normalized to `#tag` format and deduplicated). */
    tags?: string[];
};

/** Contiguous range of Markdown lines containing inline geolocations detected around a cursor or selection. */
export type DetectedGeoList = {
    /** Inclusive 0-based first line index of the detected pin list/selection. */
    startLine: number;
    /** Inclusive 0-based last line index of the detected pin list/selection. */
    endLine: number;
    /** Total count of non-fenced inline `geo:` links inside `[startLine, endLine]`. */
    pinCount: number;
    /** Text of the nearest preceding non-fenced Markdown heading above `startLine`, or `null` if none. */
    heading: string | null;
};

const HASHTAG_TOKEN_REGEX =
    /(^|\s)#([\p{L}\p{Extended_Pictographic}\p{So}_][\p{L}\p{N}\p{Extended_Pictographic}\p{So}_/-]*)/gu;

const INLINE_EMOJI_TOKEN_REGEX = /(^|\s)emoji:([^\s]+)/gu;

const LIST_ITEM_PREFIX_REGEX = /^(\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/;
const HEADING_LINE_REGEX = /^#{1,6}\s+(.+?)\s*#*\s*$/;
const FENCE_LINE_REGEX = /^\s*(`{3,}|~{3,})/;

/**
 * Wrap longitude into `[-180, 180]` and clamp latitude to `[-90, 90]`,
 * preserving optional altitude.
 * @param latlng Raw geographic coordinate that may have wrapped across the antimeridian.
 * @returns A normalized {@link GeoLatLng} guaranteed to satisfy `verifyLocation`.
 */
export function normalizeLatLng(latlng: LatLngLike): GeoLatLng {
    const wrappedLng = normalizeLng(latlng.lng);
    const clampedLat = Math.max(-90, Math.min(90, latlng.lat));
    return new GeoLatLng(clampedLat, wrappedLng, latlng.alt);
}

/**
 * Format a latitude/longitude pair as `"lat,lng"` rounded to 6 decimal places (~0.11 m precision)
 * without trailing zeroes.
 * @param lat Latitude in WGS84 degrees.
 * @param lng Longitude in WGS84 degrees.
 * @returns Compact comma-separated coordinate pair suitable for `(geo:lat,lng)`.
 */
export function formatCoordinatePair(lat: number, lng: number): string {
    const roundedLat = Number(lat.toFixed(6));
    const roundedLng = Number(lng.toFixed(6));
    return `${roundedLat},${roundedLng}`;
}

/**
 * Sanitize a pin label so it can safely appear inside Markdown `[label](geo:...)` link brackets.
 * Collapses newlines to spaces, strips square brackets `[` / `]`, and removes trailing backslashes
 * that would otherwise escape the closing `]`.
 * @param label Raw user-entered pin label.
 * @returns Single-line bracket-safe label string.
 */
export function sanitizePinLabel(label: string): string {
    return label
        .replace(/[\r\n]+/g, ' ')
        .replace(/[[\]]/g, '')
        .trim()
        .replace(/\\+$/, '')
        .trim();
}

/**
 * Collapse embedded newlines in a pin note into single spaces and trim surrounding whitespace
 * so the note remains on the pin's single Markdown line.
 * @param note Raw user-entered note text.
 * @returns Single-line trimmed note string.
 */
export function sanitizePinNote(note: string): string {
    return note.replace(/[\r\n]+/g, ' ').trim();
}

/**
 * Normalize a list of raw tag strings into unique `#tag` tokens.
 * Strips optional leading `tag:` prefixes, redundant `#` signs, and internal whitespace, then
 * deduplicates case-insensitively while preserving the first-seen casing.
 * @param tags Raw tag array, or `undefined`.
 * @returns Deduplicated array of normalized `#tag` strings.
 */
export function normalizePinTags(tags: string[] | undefined): string[] {
    if (!tags || tags.length === 0) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const raw of tags) {
        const cleaned = raw
            .trim()
            .replace(/^tag:/i, '')
            .replace(/^#+/, '')
            .replace(/\s+/g, '');
        if (!cleaned) continue;
        const normalized = `#${cleaned}`;
        const key = normalized.toLowerCase();
        if (!seen.has(key)) {
            seen.add(key);
            result.push(normalized);
        }
    }
    return result;
}

/**
 * Generate a default label for a newly dropped pin according to user settings.
 * @param format Configured label style (`'time'` -> `HH:MM`, `'sequential'` -> `Pin N`, `'empty'` -> `''`).
 * @param existingPinCount Number of existing pins in the target note (used for `'sequential'`).
 * @param now Reference timestamp for `'time'` formatting (defaults to `new Date()`).
 * @returns Generated default label string.
 */
export function formatDefaultPinLabel(
    format: QuickPinLabelFormat,
    existingPinCount: number,
    now: Date = new Date(),
): string {
    switch (format) {
        case 'time': {
            const hh = String(now.getHours()).padStart(2, '0');
            const mm = String(now.getMinutes()).padStart(2, '0');
            return `${hh}:${mm}`;
        }
        case 'sequential':
            return `Pin ${existingPinCount + 1}`;
        case 'empty':
            return '';
    }
}

/**
 * Serialize a {@link PinLineData} record into a single Markdown line:
 * `<prefix>[label](geo:lat,lng) #tag1 #tag2 note`.
 * @param pin Pin coordinates, label, optional tags, and optional note.
 * @param options Formatting controls: explicit `prefix` overrides `asBullet`; when omitted, `asBullet` defaults to `true` (`'- '`).
 * @returns Formatted single-line Markdown string (without a trailing newline).
 */
export function formatPinLine(
    pin: PinLineData,
    options: { asBullet?: boolean; prefix?: string } = {},
): string {
    const prefix =
        options.prefix !== undefined
            ? options.prefix
            : options.asBullet !== false
              ? '- '
              : '';
    const label = sanitizePinLabel(pin.label);
    const coords = formatCoordinatePair(pin.lat, pin.lng);
    const tags = normalizePinTags(pin.tags);
    const emoji = normalizeEmojiGlyph(pin.emoji);
    const note = sanitizePinNote(pin.note ?? '');

    const parts = [`${prefix}[${label}](geo:${coords})`];
    if (tags.length > 0) {
        parts.push(tags.join(' '));
    }
    if (emoji) {
        parts.push(`emoji:${emoji}`);
    }
    if (note.length > 0) {
        parts.push(note);
    }
    return parts.join(' ');
}

/**
 * Extract standard `#tags`, explicit `emoji:<glyph>` metadata tokens, and plain-text notes
 * written adjacent to an inline geolocation link on the same Markdown line.
 *
 * Scans only up to the start of any subsequent `[...](geo:` link on the same line so multi-pin
 * lines do not bleed tags, emoji tokens, or notes across adjacent pins, and strips valid
 * `emoji:<glyph>` tokens plus a single decorative leading separator (`-`, `–`, `—`, `:`)
 * cleanly so marker popups never display raw `emoji:...` syntax.
 * @param lineText Full text of the Markdown line containing the matched geolocation.
 * @param afterMatchIndex 0-based character index in `lineText` immediately following the matched geolocation (including any `tag:...` tokens).
 * @returns Object `{ tags, note, emoji? }` containing deduplicated `#tags`, cleaned inline note, and optional normalized emoji.
 */
export function parseInlinePinTail(
    lineText: string,
    afterMatchIndex: number,
): { tags: string[]; note: string; emoji?: string } {
    if (afterMatchIndex >= lineText.length) {
        return { tags: [], note: '' };
    }
    let tail = lineText.slice(afterMatchIndex);

    // Stop before a second inline geo link on the same line, if present
    const nextGeoIndex = tail.search(/\[[^\]]*?\]\(geo:/);
    if (nextGeoIndex >= 0) {
        tail = tail.slice(0, nextGeoIndex);
    }

    const tags: string[] = [];
    const seen = new Set<string>();
    const withoutTags = tail.replace(
        HASHTAG_TOKEN_REGEX,
        (_full, lead: string, name: string) => {
            const tag = `#${name}`;
            const key = tag.toLowerCase();
            if (!seen.has(key)) {
                seen.add(key);
                tags.push(tag);
            }
            return lead;
        },
    );

    let emoji: string | undefined;
    const stripped = withoutTags.replace(
        INLINE_EMOJI_TOKEN_REGEX,
        (full, lead: string, candidate: string) => {
            const cleanedCandidate = candidate.replace(/[,.;)\]]+$/, '');
            const normalized = normalizeEmojiGlyph(cleanedCandidate);
            if (!normalized) {
                return full;
            }
            if (!emoji) {
                emoji = normalized;
            }
            return lead;
        },
    );

    const note = stripped
        .replace(/^[\s—–:-]+/, (lead) => {
            // Strip a single decorative separator like " - " or " — " between link and note
            return /^[\s]*(?:—|–|-|:)\s+$/.test(lead) ? '' : lead.trimStart();
        })
        .replace(/\s{2,}/g, ' ')
        .trim();

    return emoji !== undefined ? { tags, note, emoji } : { tags, note };
}

/**
 * Find the best-matching inline `geo:` regex match within a single Markdown line given coordinate
 * tolerance and optional label constraints.
 * @param line Single Markdown line to search.
 * @param expectedLat Target latitude in degrees.
 * @param expectedLng Target longitude in degrees.
 * @param toleranceDeg Maximum allowed absolute difference in both latitude and longitude (degrees).
 * @param expectedLabel Optional expected pin label used to disambiguate co-located pins.
 * @param requireLabel When `true`, returns `null` if no coordinate-matching link also matches `expectedLabel`.
 * @returns The matched `RegExpMatchArray`, or `null` if no candidate satisfies the constraints.
 */
function findMatchingGeoLinkInLine(
    line: string,
    expectedLat: number,
    expectedLng: number,
    toleranceDeg: number,
    expectedLabel?: string,
    requireLabel = false,
): RegExpMatchArray | null {
    const matches = Array.from(line.matchAll(regex.INLINE_LOCATION_WITH_TAGS));
    if (matches.length === 0) return null;

    const candidates = matches.filter((m) => {
        const lat = Number.parseFloat(m.groups?.lat ?? '');
        const lng = Number.parseFloat(m.groups?.lng ?? '');
        return (
            Math.abs(lat - expectedLat) <= toleranceDeg &&
            Math.abs(lng - expectedLng) <= toleranceDeg
        );
    });
    if (candidates.length === 0) return null;

    if (expectedLabel !== undefined) {
        const normalizedExpected = sanitizePinLabel(expectedLabel);
        const exactLabelMatch = candidates.find(
            (m) =>
                sanitizePinLabel(m.groups?.name ?? '') === normalizedExpected,
        );
        if (exactLabelMatch) return exactLabelMatch;
        if (requireLabel) return null;
    }

    return candidates[0];
}

/**
 * Locate an existing inline pin across `lines` using a 3-pass disambiguation strategy expanding
 * outward from `hintLine`:
 * 1. Tight tolerance (`1e-5°`, ~1.1 m) + exact sanitized label (when `expectedLabel` is provided).
 * 2. Wider tolerance (`1e-4°`, ~11 m) + exact sanitized label.
 * 3. Tight tolerance (`1e-5°`, ~1.1 m) coordinate-only fallback in case the user renamed the label externally.
 *
 * Each pass checks `start` (offset 0) first before radiating outward `start ± offset`, so line 0
 * and post-shrink final lines are never skipped when concurrent edits shift line numbers.
 * @param lines Note lines split on `'\n'`.
 * @param hintLine Optional 0-based line index hint (clamped into `[0, lines.length - 1]`).
 * @param expectedLat Target latitude in degrees.
 * @param expectedLng Target longitude in degrees.
 * @param expectedLabel Optional previous pin label for disambiguation.
 * @returns `{ lineIndex, match }` for the resolved pin, or `null` if not found.
 */
function resolvePinLineIndex(
    lines: string[],
    hintLine: number | undefined,
    expectedLat: number,
    expectedLng: number,
    expectedLabel?: string,
): { lineIndex: number; match: RegExpMatchArray } | null {
    if (lines.length === 0) return null;

    // 3 explicit passes:
    // 1) tight (~1.1 m) + exact label, 2) wider (~11 m) + exact label,
    // 3) tight (~1.1 m) coordinate-only fallback if label was renamed externally.
    const passes: Array<{ tol: number; requireLabel: boolean }> =
        expectedLabel !== undefined
            ? [
                  { tol: 1e-5, requireLabel: true },
                  { tol: 1e-4, requireLabel: true },
                  { tol: 1e-5, requireLabel: false },
              ]
            : [
                  { tol: 1e-5, requireLabel: false },
                  { tol: 1e-4, requireLabel: false },
              ];

    const start =
        hintLine !== undefined
            ? Math.max(0, Math.min(lines.length - 1, hintLine))
            : 0;

    for (const pass of passes) {
        // Always check `start` first (offset 0) so line 0 and post-shrink last line are never skipped
        const direct = findMatchingGeoLinkInLine(
            lines[start],
            expectedLat,
            expectedLng,
            pass.tol,
            expectedLabel,
            pass.requireLabel,
        );
        if (direct) return { lineIndex: start, match: direct };

        // Search outward from `start` if concurrent edits shifted line numbers
        for (let offset = 1; offset < lines.length; offset++) {
            for (const idx of [start - offset, start + offset]) {
                if (idx < 0 || idx >= lines.length) continue;
                const found = findMatchingGeoLinkInLine(
                    lines[idx],
                    expectedLat,
                    expectedLng,
                    pass.tol,
                    expectedLabel,
                    pass.requireLabel,
                );
                if (found) return { lineIndex: idx, match: found };
            }
        }
    }
    return null;
}

/**
 * Pure string transformation that locates an existing inline pin via {@link resolvePinLineIndex}
 * and rewrites it with `updatedPin`.
 *
 * When the pin is the sole item on a bullet/indented line, preserves its existing list/indentation
 * prefix and rewrites the whole line. On prose or multi-pin lines, replaces only the matched link
 * and its tail up to the next `geo:` link so surrounding prose and sibling pins remain intact.
 * @param content Full Markdown note text.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Previous pin coordinates used to locate the pin.
 * @param updatedPin New coordinates, label, tags, and note to write.
 * @param expectedLabel Optional previous label to disambiguate co-located pins.
 * @returns `{ updatedContent, lineIndex }`, or `null` if no matching pin was found.
 */
export function replacePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    updatedPin: PinLineData,
    expectedLabel?: string,
): { updatedContent: string; lineIndex: number } | null {
    const lines = content.split('\n');
    const resolved = resolvePinLineIndex(
        lines,
        hintLine,
        oldLatLng.lat,
        oldLatLng.lng,
        expectedLabel,
    );
    if (!resolved) return null;

    const line = lines[resolved.lineIndex];
    const prefixMatch = line.match(LIST_ITEM_PREFIX_REGEX);
    const matchIndex = resolved.match.index ?? 0;
    const allGeoMatches = Array.from(
        line.matchAll(regex.INLINE_LOCATION_WITH_TAGS),
    );
    const isSoleListPin =
        allGeoMatches.length === 1 &&
        ((prefixMatch && matchIndex === prefixMatch[1].length) ||
            line.slice(0, matchIndex).trim().length === 0);

    if (isSoleListPin) {
        const preservedPrefix = prefixMatch
            ? prefixMatch[1]
            : line.slice(0, matchIndex);
        lines[resolved.lineIndex] = formatPinLine(updatedPin, {
            prefix: preservedPrefix,
        });
    } else {
        // Inline or multi-pin line: replace only this link + its tail up to the next geo link
        const before = line.slice(0, matchIndex);
        const linkEnd = matchIndex + resolved.match[0].length;
        const after = line.slice(linkEnd);
        const nextGeoIdx = after.search(/\[[^\]]*?\]\(geo:/);
        const preservedRest =
            nextGeoIdx >= 0 ? ' ' + after.slice(nextGeoIdx) : '';
        const replacement = formatPinLine(updatedPin, { prefix: '' });
        lines[resolved.lineIndex] = `${before}${replacement}${preservedRest}`;
    }

    return {
        updatedContent: lines.join('\n'),
        lineIndex: resolved.lineIndex,
    };
}

/**
 * Pure string transformation that removes a located inline pin from Markdown content.
 *
 * Deletes the entire line when the pin is the sole item on a bullet or standalone line; on
 * prose or multi-pin lines, splices out only the matched link while preserving leading indentation
 * and collapsing doubled spaces.
 * @param content Full Markdown note text.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Pin coordinates used to locate the pin.
 * @param expectedLabel Optional pin label to disambiguate co-located pins.
 * @returns `{ updatedContent, removedLineIndex }`, or `null` if no matching pin was found.
 */
export function deletePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    expectedLabel?: string,
): { updatedContent: string; removedLineIndex: number } | null {
    const lines = content.split('\n');
    const resolved = resolvePinLineIndex(
        lines,
        hintLine,
        oldLatLng.lat,
        oldLatLng.lng,
        expectedLabel,
    );
    if (!resolved) return null;

    const line = lines[resolved.lineIndex];
    const matchIndex = resolved.match.index ?? 0;
    const prefixMatch = line.match(LIST_ITEM_PREFIX_REGEX);
    const otherGeoMatches = Array.from(
        line.matchAll(regex.INLINE_LOCATION_WITH_TAGS),
    );
    const isWholePinLine =
        otherGeoMatches.length === 1 &&
        ((prefixMatch && matchIndex === prefixMatch[1].length) ||
            line.slice(0, matchIndex).trim().length === 0);

    if (isWholePinLine) {
        lines.splice(resolved.lineIndex, 1);
    } else {
        const before = line.slice(0, matchIndex);
        const after = line.slice(matchIndex + resolved.match[0].length);
        const combined = `${before}${after}`;
        const indentMatch = combined.match(/^(\s*)/);
        const leadingIndent = indentMatch ? indentMatch[1] : '';
        const body = combined
            .slice(leadingIndent.length)
            .replace(/\s{2,}/g, ' ')
            .trimEnd();
        lines[resolved.lineIndex] = `${leadingIndent}${body}`;
    }

    return {
        updatedContent: lines.join('\n'),
        removedLineIndex: resolved.lineIndex,
    };
}

/**
 * Pure string transformation that updates only the `(geo:lat,lng)` coordinates of an existing
 * inline pin without altering its label, `tag:...` / `#tag` syntax, or surrounding prose.
 * @param content Full Markdown note text.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Previous pin coordinates used to locate the pin.
 * @param newLatLng Replacement coordinates to format into `(geo:lat,lng)`.
 * @param expectedLabel Optional pin label to disambiguate co-located pins.
 * @returns `{ updatedContent, lineIndex }`, or `null` if the pin could not be found or lacks a `(geo:` substring.
 */
export function updatePinCoordsInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    newLatLng: LatLngLike,
    expectedLabel?: string,
): { updatedContent: string; lineIndex: number } | null {
    const lines = content.split('\n');
    const resolved = resolvePinLineIndex(
        lines,
        hintLine,
        oldLatLng.lat,
        oldLatLng.lng,
        expectedLabel,
    );
    if (!resolved) return null;

    const line = lines[resolved.lineIndex];
    const matchIndex = resolved.match.index ?? 0;
    const linkText = resolved.match.groups?.link ?? resolved.match[0];
    const geoStart = linkText.lastIndexOf('(geo:');
    if (geoStart < 0) return null;
    const newCoords = formatCoordinatePair(newLatLng.lat, newLatLng.lng);
    const updatedLink = `${linkText.slice(0, geoStart)}(geo:${newCoords})`;
    lines[resolved.lineIndex] =
        line.slice(0, matchIndex) +
        updatedLink +
        line.slice(matchIndex + linkText.length);
    return {
        updatedContent: lines.join('\n'),
        lineIndex: resolved.lineIndex,
    };
}

/**
 * Compute the 0-based line index immediately after YAML frontmatter (`---` ... `---` or `...`).
 * Returns `0` when no valid closing frontmatter block exists, or `lines.length` when frontmatter
 * ends on the very last line of the file with no trailing newline.
 * @param lines Note lines split on `'\n'`.
 * @returns First 0-based line index belonging to the Markdown body (or `lines.length` if EOF).
 */
export function findYamlFrontmatterEndLine(lines: string[]): number {
    if (lines.length < 2 || lines[0].trim() !== '---') return 0;
    for (let i = 1; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (trimmed === '---' || trimmed === '...') {
            return i + 1;
        }
    }
    return 0;
}

/**
 * Compute a boolean mask marking every line inside a fenced code block (```` ``` ```` or `~~~`,
 * matching fence character and closing length `>=` opening length) so `# comments` inside code
 * blocks are never misparsed as Markdown headings or pin lists.
 * @param lines Note lines split on `'\n'`.
 * @returns Boolean array parallel to `lines` where `true` marks fence delimiters and fenced body lines.
 */
function computeFencedLineMask(lines: string[]): boolean[] {
    const insideFence: boolean[] = new Array<boolean>(lines.length).fill(false);
    let activeFenceChar: string | null = null;
    let activeFenceLen = 0;

    for (let i = 0; i < lines.length; i++) {
        const match = lines[i].match(FENCE_LINE_REGEX);
        if (match) {
            const fence = match[1];
            const char = fence[0];
            if (activeFenceChar === null) {
                activeFenceChar = char;
                activeFenceLen = fence.length;
                insideFence[i] = true;
            } else if (
                char === activeFenceChar &&
                fence.length >= activeFenceLen
            ) {
                insideFence[i] = true;
                activeFenceChar = null;
                activeFenceLen = 0;
            } else {
                insideFence[i] = true;
            }
        } else {
            insideFence[i] = activeFenceChar !== null;
        }
    }
    return insideFence;
}

/**
 * Pure string transformation that appends a formatted pin line either at the end of a target
 * Markdown heading section (skipping YAML frontmatter and fenced code blocks, and trimming
 * trailing blank lines so list items stay contiguous) or at the end of the note if `heading`
 * is omitted or not found.
 * @param content Full Markdown note text.
 * @param pinLine Pre-formatted single-line pin text (e.g. from {@link formatPinLine}).
 * @param heading Optional case-insensitive heading text under which to insert `pinLine`.
 * @returns `{ updatedContent, insertedLine }` with the 0-based line index where `pinLine` was inserted.
 */
export function appendPinToContent(
    content: string,
    pinLine: string,
    heading?: string | null,
): { updatedContent: string; insertedLine: number } {
    const lines = content.length > 0 ? content.split('\n') : [];
    const fenced = computeFencedLineMask(lines);
    const bodyStartLine = findYamlFrontmatterEndLine(lines);

    if (heading && heading.trim().length > 0) {
        const normalizedTarget = heading.trim().toLowerCase();
        let headingIdx = -1;
        let headingLevel = 0;
        for (let i = bodyStartLine; i < lines.length; i++) {
            if (fenced[i]) continue;
            const hm = lines[i].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
            if (hm && hm[2].trim().toLowerCase() === normalizedTarget) {
                headingIdx = i;
                headingLevel = hm[1].length;
                break;
            }
        }
        if (headingIdx >= 0) {
            let sectionEnd = lines.length;
            for (let i = headingIdx + 1; i < lines.length; i++) {
                if (fenced[i]) continue;
                const hm = lines[i].match(/^(#{1,6})\s+/);
                if (hm && hm[1].length <= headingLevel) {
                    sectionEnd = i;
                    break;
                }
            }
            // Trim trailing blank lines at the end of the section so consecutive bullets stay tight
            let insertAt = sectionEnd;
            while (
                insertAt > headingIdx + 1 &&
                lines[insertAt - 1].trim().length === 0
            ) {
                insertAt--;
            }
            lines.splice(insertAt, 0, pinLine);
            return {
                updatedContent: lines.join('\n'),
                insertedLine: insertAt,
            };
        }
    }

    // Trim trailing empty lines so bullets append cleanly at the bottom of the note
    while (lines.length > 0 && lines[lines.length - 1].trim().length === 0) {
        lines.pop();
    }
    const insertedLine = lines.length;
    lines.push(pinLine);
    return {
        updatedContent: lines.join('\n'),
        insertedLine,
    };
}

/**
 * Test whether a line starts with a Markdown unordered, ordered, or task list prefix.
 * @param line Single Markdown line.
 * @returns `true` if `line` begins with a list marker prefix.
 */
function isListLine(line: string): boolean {
    return LIST_ITEM_PREFIX_REGEX.test(line);
}

/**
 * Count inline `geo:` links matched by `regex.INLINE_LOCATION_WITH_TAGS` on a single line.
 * @param line Single Markdown line.
 * @returns Number of inline geolocation matches on `line`.
 */
function countGeoLinksInLine(line: string): number {
    return Array.from(line.matchAll(regex.INLINE_LOCATION_WITH_TAGS)).length;
}

/**
 * Detect a contiguous Markdown list (or explicit line selection) containing at least one
 * non-fenced inline geolocation around `cursorLine`, along with the nearest preceding non-fenced
 * Markdown heading above the list (never crossing into YAML frontmatter).
 * @param lines Note lines split on `'\n'`.
 * @param cursorLine 0-based cursor line index used when `selection` is omitted.
 * @param selection Optional explicit inclusive line range (`fromLine`..`toLine`) overriding contiguous expansion.
 * @returns A {@link DetectedGeoList} descriptor, or `null` if the cursor/selection contains no non-fenced inline pins.
 */
export function detectGeoListRange(
    lines: string[],
    cursorLine: number,
    selection?: { fromLine: number; toLine: number },
): DetectedGeoList | null {
    if (lines.length === 0) return null;
    const fenced = computeFencedLineMask(lines);

    let startLine: number;
    let endLine: number;

    if (selection && selection.toLine >= selection.fromLine) {
        startLine = Math.max(0, selection.fromLine);
        endLine = Math.min(lines.length - 1, selection.toLine);
    } else {
        const clamped = Math.max(0, Math.min(lines.length - 1, cursorLine));
        if (
            fenced[clamped] ||
            (!isListLine(lines[clamped]) &&
                countGeoLinksInLine(lines[clamped]) === 0)
        ) {
            return null;
        }
        startLine = clamped;
        endLine = clamped;
        while (
            startLine > 0 &&
            !fenced[startLine - 1] &&
            (isListLine(lines[startLine - 1]) ||
                countGeoLinksInLine(lines[startLine - 1]) > 0)
        ) {
            startLine--;
        }
        while (
            endLine < lines.length - 1 &&
            !fenced[endLine + 1] &&
            (isListLine(lines[endLine + 1]) ||
                countGeoLinksInLine(lines[endLine + 1]) > 0)
        ) {
            endLine++;
        }
    }

    let pinCount = 0;
    for (let i = startLine; i <= endLine; i++) {
        if (!fenced[i]) {
            pinCount += countGeoLinksInLine(lines[i]);
        }
    }
    if (pinCount === 0) return null;

    // Look upward for the nearest non-fenced heading above the list, stopping at YAML frontmatter end
    const bodyStartLine = findYamlFrontmatterEndLine(lines);
    let heading: string | null = null;
    for (let i = startLine - 1; i >= bodyStartLine; i--) {
        if (fenced[i]) continue;
        const trimmed = lines[i].trim();
        const hm = trimmed.match(HEADING_LINE_REGEX);
        if (hm) {
            heading = hm[1].trim();
            break;
        }
    }

    return { startLine, endLine, pinCount, heading };
}

/**
 * Escape backslashes and double quotes for safe embedding inside a double-quoted Map View query clause.
 * Strips trailing backslashes first so `boon-js` never mistakes a trailing `\\"` for an escaped closing quote.
 * @param value Raw text value (such as a heading name).
 * @returns Escaped string safe inside `"..."` in a Map View query.
 */
export function escapeQueryQuotes(value: string): string {
    // Strip trailing backslashes so boon-js never mistakes a trailing `\\"` for an escaped quote
    return value
        .replace(/\\+$/, '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
}

/** Coordinates and text payload describing an atomic editor insertion for quick GPS pin drops. */
export type EditorInsertionPlan = {
    /** 0-based line index where `insertText` should be spliced in. */
    insertLine: number;
    /** 0-based character column on `insertLine` where `insertText` starts. */
    insertCh: number;
    /** Exact Markdown snippet (including any leading/trailing newlines or bullet prefix) to insert. */
    insertText: string;
    /** 0-based line index where the editor cursor should be placed after insertion. */
    cursorLine: number;
    /** 0-based character column where the editor cursor should be placed after insertion. */
    cursorCh: number;
    /** 0-based line index of the newly inserted pin tracked for subsequent GPS coordinate refinement. */
    trackedLine: number;
};

/**
 * Compute a YAML-frontmatter-safe, heading-safe {@link EditorInsertionPlan} for one-tap
 * quick GPS drops in Obsidian's Markdown editor.
 *
 * Handles three structural cases:
 * 1. Frontmatter ending on the final line of the file without a trailing newline (appends `\n`).
 * 2. Cursor currently inside YAML frontmatter (relocates cleanly onto or above the first body line).
 * 3. Normal body cursor (reuses empty bullet lines, fills blank lines, inserts above a heading when
 *    at column 0, starts a new bullet line at EOL, or inserts inline mid-line).
 * @param content Full current Markdown editor text.
 * @param rawCursor Current 0-based `{ line, ch }` editor cursor position.
 * @param asBullet Whether quick pins should be formatted as Markdown `- ` bullet items.
 * @param pendingLink Placeholder or resolved Markdown `[label](geo:...)` link text to insert.
 * @returns Pure {@link EditorInsertionPlan} describing insertion point, text, final cursor, and tracked line.
 */
export function computeQuickDropInsertion(
    content: string,
    rawCursor: { line: number; ch: number },
    asBullet: boolean,
    pendingLink: string,
): EditorInsertionPlan {
    const lines = content.split('\n');
    const bodyStartLine = findYamlFrontmatterEndLine(lines);
    const bulletPrefix = asBullet ? '- ' : '';

    // Case 1: Frontmatter ends on the final line of the file (no trailing newline after `---`)
    if (bodyStartLine >= lines.length && bodyStartLine > 0) {
        const lastIdx = lines.length - 1;
        const insertText = `\n${bulletPrefix}${pendingLink} `;
        return {
            insertLine: lastIdx,
            insertCh: lines[lastIdx].length,
            insertText,
            cursorLine: lastIdx + 1,
            cursorCh: `${bulletPrefix}${pendingLink} `.length,
            trackedLine: lastIdx + 1,
        };
    }

    // Case 2: Cursor is inside YAML frontmatter — relocate cleanly below frontmatter
    if (rawCursor.line < bodyStartLine) {
        const firstBodyText = lines[bodyStartLine] ?? '';
        if (firstBodyText.trim().length === 0) {
            const insertText = `${bulletPrefix}${pendingLink} `;
            return {
                insertLine: bodyStartLine,
                insertCh: 0,
                insertText,
                cursorLine: bodyStartLine,
                cursorCh: insertText.length,
                trackedLine: bodyStartLine,
            };
        }
        // First body line has content (e.g. `# Heading`) — insert a dedicated line ABOVE it
        const lineText = `${bulletPrefix}${pendingLink} `;
        return {
            insertLine: bodyStartLine,
            insertCh: 0,
            insertText: `${lineText}\n`,
            cursorLine: bodyStartLine,
            cursorCh: lineText.length,
            trackedLine: bodyStartLine,
        };
    }

    // Case 3: Normal body cursor
    const lineIdx = Math.max(0, Math.min(lines.length - 1, rawCursor.line));
    const currentLine = lines[lineIdx] ?? '';
    const isEmptyBulletLine = /^\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?$/.test(
        currentLine,
    );

    if (asBullet) {
        if (isEmptyBulletLine) {
            const insertText = `${pendingLink} `;
            return {
                insertLine: lineIdx,
                insertCh: currentLine.length,
                insertText,
                cursorLine: lineIdx,
                cursorCh: currentLine.length + insertText.length,
                trackedLine: lineIdx,
            };
        }
        if (currentLine.trim().length === 0) {
            const insertText = `- ${pendingLink} `;
            return {
                insertLine: lineIdx,
                insertCh: 0,
                insertText,
                cursorLine: lineIdx,
                cursorCh: insertText.length,
                trackedLine: lineIdx,
            };
        }
        if (rawCursor.ch === 0 && HEADING_LINE_REGEX.test(currentLine)) {
            const lineText = `- ${pendingLink} `;
            return {
                insertLine: lineIdx,
                insertCh: 0,
                insertText: `${lineText}\n`,
                cursorLine: lineIdx,
                cursorCh: lineText.length,
                trackedLine: lineIdx,
            };
        }
        if (rawCursor.ch >= currentLine.length) {
            const insertText = `\n- ${pendingLink} `;
            return {
                insertLine: lineIdx,
                insertCh: currentLine.length,
                insertText,
                cursorLine: lineIdx + 1,
                cursorCh: `- ${pendingLink} `.length,
                trackedLine: lineIdx + 1,
            };
        }
    }

    const ch = Math.max(0, Math.min(currentLine.length, rawCursor.ch));
    const insertText = `${pendingLink} `;
    return {
        insertLine: lineIdx,
        insertCh: ch,
        insertText,
        cursorLine: lineIdx,
        cursorCh: ch + insertText.length,
        trackedLine: lineIdx,
    };
}

/**
 * Atomically update only the `(geo:lat,lng)` coordinates of an existing inline pin inside a vault
 * note via `app.vault.process`, leaving its label, tags, and surrounding prose untouched.
 * @param app Obsidian `App` instance.
 * @param file Target Markdown vault file.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Previous pin coordinates used to locate the pin.
 * @param newLatLng Replacement coordinates.
 * @param expectedLabel Optional previous label to disambiguate co-located pins.
 * @returns Promise resolving to `{ lineIndex }` where the pin was updated, or `null` if not found.
 */
export async function updatePinCoordsInNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    newLatLng: LatLngLike,
    expectedLabel?: string,
): Promise<{ lineIndex: number } | null> {
    let resultLine: number | null = null;
    await app.vault.process(file, (content) => {
        const result = updatePinCoordsInContent(
            content,
            hintLine,
            oldLatLng,
            newLatLng,
            expectedLabel,
        );
        if (!result) return content;
        resultLine = result.lineIndex;
        return result.updatedContent;
    });
    return resultLine !== null ? { lineIndex: resultLine } : null;
}

/**
 * Build a fenced ```` ```mapview ```` code block configured in `listMode` scoped to the current
 * note (`path:"$filename$"`) and optionally narrowed to a specific heading section.
 * @param options Optional heading filter, sequential line-connection flag (defaults to `true`), and height in pixels (defaults to `320`).
 * @returns Fenced Markdown `mapview` code block string.
 */
export function buildEmbeddedListMapCodeBlock(
    options: {
        heading?: string | null;
        connectOrder?: boolean;
        embeddedHeight?: number;
    } = {},
): string {
    const query =
        options.heading && options.heading.trim().length > 0
            ? `path:"$filename$" AND heading:"${escapeQueryQuotes(options.heading.trim())}"`
            : 'path:"$filename$"';
    const payload = {
        query,
        autoFit: true,
        lock: false,
        listMode: true,
        connectOrder: options.connectOrder ?? true,
        embeddedHeight: options.embeddedHeight ?? 320,
    };
    return `\`\`\`mapview\n${JSON.stringify(payload)}\n\`\`\``;
}

/**
 * Append a newly formatted inline pin line to a vault note using `app.vault.process`.
 *
 * Ensures inline-location frontmatter is present via `verifyOrAddFrontMatterForInline` *before*
 * running {@link appendPinToContent} so the returned 0-based `lineIndex` reflects any frontmatter
 * lines that were added at the top of the file.
 * @param app Obsidian `App` instance.
 * @param file Target Markdown vault file.
 * @param settings Plugin settings used by `verifyOrAddFrontMatterForInline`.
 * @param pin Structured pin data to serialize.
 * @param options Optional target `heading` and `asBullet` flag (defaults to `true`).
 * @returns Promise resolving to `{ lineIndex, lineText }` of the inserted pin.
 */
export async function appendPinToNote(
    app: App,
    file: TFile,
    settings: PluginSettings,
    pin: PinLineData,
    options: { heading?: string | null; asBullet?: boolean } = {},
): Promise<{ lineIndex: number; lineText: string }> {
    // Ensure frontmatter BEFORE computing/returning insertedLine so line numbers stay accurate
    await verifyOrAddFrontMatterForInline(app, null, file, settings);
    const pinLine = formatPinLine(pin, {
        asBullet: options.asBullet ?? true,
    });
    let insertedLine = 0;
    await app.vault.process(file, (content) => {
        const result = appendPinToContent(content, pinLine, options.heading);
        insertedLine = result.insertedLine;
        return result.updatedContent;
    });
    return { lineIndex: insertedLine, lineText: pinLine };
}

/**
 * Atomically replace an existing inline pin (coordinates, label, tags, and note) in a vault file
 * via `app.vault.process` and {@link replacePinInContent}.
 * @param app Obsidian `App` instance.
 * @param file Target Markdown vault file.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Previous coordinates used to locate the pin.
 * @param updatedPin Updated pin data to serialize.
 * @param expectedLabel Optional previous label to disambiguate co-located pins.
 * @returns Promise resolving to `{ lineIndex }` where the pin was updated, or `null` if not found.
 */
export async function updatePinInNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    updatedPin: PinLineData,
    expectedLabel?: string,
): Promise<{ lineIndex: number } | null> {
    let resultLine: number | null = null;
    await app.vault.process(file, (content) => {
        const result = replacePinInContent(
            content,
            hintLine,
            oldLatLng,
            updatedPin,
            expectedLabel,
        );
        if (!result) return content;
        resultLine = result.lineIndex;
        return result.updatedContent;
    });
    return resultLine !== null ? { lineIndex: resultLine } : null;
}

/**
 * Atomically delete an existing inline pin from a vault file via `app.vault.process` and
 * {@link deletePinInContent}.
 * @param app Obsidian `App` instance.
 * @param file Target Markdown vault file.
 * @param hintLine Optional 0-based line index hint.
 * @param oldLatLng Pin coordinates used to locate the pin.
 * @param expectedLabel Optional label to disambiguate co-located pins.
 * @returns Promise resolving to `true` if a matching pin was removed, or `false` if not found.
 */
export async function deletePinFromNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: LatLngLike,
    expectedLabel?: string,
): Promise<boolean> {
    let removed = false;
    await app.vault.process(file, (content) => {
        const result = deletePinInContent(
            content,
            hintLine,
            oldLatLng,
            expectedLabel,
        );
        if (!result) return content;
        removed = true;
        return result.updatedContent;
    });
    return removed;
}
