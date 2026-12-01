import * as leaflet from 'leaflet';
import { App, TFile } from 'obsidian';
import type { AccuracyQuality } from 'src/realTimeLocation';
import * as regex from 'src/regex';
import type { PluginSettings } from 'src/settings';
import { verifyOrAddFrontMatterForInline } from 'src/utils';

export type QuickPinLabelFormat = 'time' | 'sequential' | 'empty';

export type PinDropSheetState =
    | {
          mode: 'crosshair';
          lat: number;
          lng: number;
          zoom: number;
          precisionMeters: number;
          targetNoteName: string;
      }
    | {
          mode: 'pin';
          source: 'gps' | 'thumb' | 'crosshair' | 'existing';
          lat: number;
          lng: number;
          zoom: number;
          accuracyMeters: number;
          accuracyQuality: AccuracyQuality;
          isRefining: boolean;
          altitudeMeters: number | null;
          label: string;
          note: string;
          tags: string[];
          suggestedTags: string[];
          targetNoteName: string;
      };

export type PinLineData = {
    lat: number;
    lng: number;
    label: string;
    note?: string;
    tags?: string[];
};

export type DetectedGeoList = {
    startLine: number;
    endLine: number;
    pinCount: number;
    heading: string | null;
};

const HASHTAG_TOKEN_REGEX =
    /(^|\s)#([\p{L}\p{Extended_Pictographic}\p{So}_][\p{L}\p{N}\p{Extended_Pictographic}\p{So}_/-]*)/gu;

const LIST_ITEM_PREFIX_REGEX = /^(\s*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?)/;
const HEADING_LINE_REGEX = /^#{1,6}\s+(.+?)\s*#*\s*$/;

export function formatCoordinatePair(lat: number, lng: number): string {
    const roundedLat = Number(lat.toFixed(6));
    const roundedLng = Number(lng.toFixed(6));
    return `${roundedLat},${roundedLng}`;
}

export function sanitizePinLabel(label: string): string {
    return label
        .replace(/[\r\n]+/g, ' ')
        .replace(/[[\]]/g, '')
        .trim();
}

export function sanitizePinNote(note: string): string {
    return note.replace(/[\r\n]+/g, ' ').trim();
}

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
    const note = sanitizePinNote(pin.note ?? '');

    const parts = [`${prefix}[${label}](geo:${coords})`];
    if (tags.length > 0) {
        parts.push(tags.join(' '));
    }
    if (note.length > 0) {
        parts.push(note);
    }
    return parts.join(' ');
}

/**
 * Given a single Markdown line and the character index immediately after a matched
 * inline geolocation (including any `tag:...` tokens), extracts standard `#tags`
 * and plain-text notes written adjacent to that pin on the same line.
 */
export function parseInlinePinTail(
    lineText: string,
    afterMatchIndex: number,
): { tags: string[]; note: string } {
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
    const stripped = tail.replace(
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

    const note = stripped
        .replace(/^[\s—–:-]+/, (lead) => {
            // Strip a single decorative separator like " - " or " — " between link and note
            return /^[\s]*(?:—|–|-|:)\s+$/.test(lead) ? '' : lead.trimStart();
        })
        .replace(/\s{2,}/g, ' ')
        .trim();

    return { tags, note };
}

function findMatchingGeoLinkInLine(
    line: string,
    expectedLat: number,
    expectedLng: number,
): RegExpMatchArray | null {
    const matches = Array.from(line.matchAll(regex.INLINE_LOCATION_WITH_TAGS));
    if (matches.length === 0) return null;
    if (matches.length === 1) {
        const only = matches[0];
        const lat = Number.parseFloat(only.groups?.lat ?? '');
        const lng = Number.parseFloat(only.groups?.lng ?? '');
        if (
            Math.abs(lat - expectedLat) < 1e-4 &&
            Math.abs(lng - expectedLng) < 1e-4
        ) {
            return only;
        }
        return null;
    }
    for (const m of matches) {
        const lat = Number.parseFloat(m.groups?.lat ?? '');
        const lng = Number.parseFloat(m.groups?.lng ?? '');
        if (
            Math.abs(lat - expectedLat) < 1e-4 &&
            Math.abs(lng - expectedLng) < 1e-4
        ) {
            return m;
        }
    }
    return null;
}

function resolvePinLineIndex(
    lines: string[],
    hintLine: number | undefined,
    expectedLat: number,
    expectedLng: number,
): { lineIndex: number; match: RegExpMatchArray } | null {
    if (hintLine !== undefined && hintLine >= 0 && hintLine < lines.length) {
        const direct = findMatchingGeoLinkInLine(
            lines[hintLine],
            expectedLat,
            expectedLng,
        );
        if (direct) return { lineIndex: hintLine, match: direct };
    }

    // Search outward from hintLine if concurrent edits shifted line numbers
    const start =
        hintLine !== undefined
            ? Math.max(0, Math.min(lines.length - 1, hintLine))
            : 0;
    for (let offset = 1; offset < lines.length; offset++) {
        for (const idx of [start - offset, start + offset]) {
            if (idx < 0 || idx >= lines.length) continue;
            const found = findMatchingGeoLinkInLine(
                lines[idx],
                expectedLat,
                expectedLng,
            );
            if (found) return { lineIndex: idx, match: found };
        }
    }
    return null;
}

export function replacePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
    updatedPin: PinLineData,
): { updatedContent: string; lineIndex: number } | null {
    const lines = content.split('\n');
    const resolved = resolvePinLineIndex(
        lines,
        hintLine,
        oldLatLng.lat,
        oldLatLng.lng,
    );
    if (!resolved) return null;

    const line = lines[resolved.lineIndex];
    const prefixMatch = line.match(LIST_ITEM_PREFIX_REGEX);
    const matchIndex = resolved.match.index ?? 0;
    const isSoleListPin =
        (prefixMatch && matchIndex === prefixMatch[1].length) ||
        line.slice(0, matchIndex).trim().length === 0;

    if (isSoleListPin) {
        const preservedPrefix = prefixMatch
            ? prefixMatch[1]
            : line.slice(0, matchIndex);
        lines[resolved.lineIndex] = formatPinLine(updatedPin, {
            prefix: preservedPrefix,
        });
    } else {
        // Inline inside a larger sentence: replace just the link + trailing tag/note slice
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

export function deletePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
): { updatedContent: string; removedLineIndex: number } | null {
    const lines = content.split('\n');
    const resolved = resolvePinLineIndex(
        lines,
        hintLine,
        oldLatLng.lat,
        oldLatLng.lng,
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
        lines[resolved.lineIndex] = `${before}${after}`
            .replace(/\s{2,}/g, ' ')
            .trimEnd();
    }

    return {
        updatedContent: lines.join('\n'),
        removedLineIndex: resolved.lineIndex,
    };
}

export function appendPinToContent(
    content: string,
    pinLine: string,
    heading?: string | null,
): { updatedContent: string; insertedLine: number } {
    const lines = content.length > 0 ? content.split('\n') : [];

    if (heading && heading.trim().length > 0) {
        const normalizedTarget = heading.trim().toLowerCase();
        let headingIdx = -1;
        let headingLevel = 0;
        for (let i = 0; i < lines.length; i++) {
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

function isListLine(line: string): boolean {
    return LIST_ITEM_PREFIX_REGEX.test(line);
}

function countGeoLinksInLine(line: string): number {
    return Array.from(line.matchAll(regex.INLINE_LOCATION_WITH_TAGS)).length;
}

/**
 * Detects a contiguous list (or explicit selection) containing inline geolocations
 * around the cursor, along with the nearest preceding heading if any.
 */
export function detectGeoListRange(
    lines: string[],
    cursorLine: number,
    selection?: { fromLine: number; toLine: number },
): DetectedGeoList | null {
    if (lines.length === 0) return null;

    let startLine: number;
    let endLine: number;

    if (selection && selection.toLine >= selection.fromLine) {
        startLine = Math.max(0, selection.fromLine);
        endLine = Math.min(lines.length - 1, selection.toLine);
    } else {
        const clamped = Math.max(0, Math.min(lines.length - 1, cursorLine));
        if (
            !isListLine(lines[clamped]) &&
            countGeoLinksInLine(lines[clamped]) === 0
        ) {
            return null;
        }
        startLine = clamped;
        endLine = clamped;
        while (
            startLine > 0 &&
            (isListLine(lines[startLine - 1]) ||
                countGeoLinksInLine(lines[startLine - 1]) > 0)
        ) {
            startLine--;
        }
        while (
            endLine < lines.length - 1 &&
            (isListLine(lines[endLine + 1]) ||
                countGeoLinksInLine(lines[endLine + 1]) > 0)
        ) {
            endLine++;
        }
    }

    let pinCount = 0;
    for (let i = startLine; i <= endLine; i++) {
        pinCount += countGeoLinksInLine(lines[i]);
    }
    if (pinCount === 0) return null;

    // Look upward for the nearest heading (stopping if we hit another mapview codeblock or frontmatter)
    let heading: string | null = null;
    for (let i = startLine - 1; i >= 0; i--) {
        const trimmed = lines[i].trim();
        if (trimmed === '---' && i > 0) break;
        const hm = trimmed.match(HEADING_LINE_REGEX);
        if (hm) {
            heading = hm[1].trim();
            break;
        }
    }

    return { startLine, endLine, pinCount, heading };
}

export function escapeQueryQuotes(value: string): string {
    return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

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
        listMode: true,
        connectOrder: options.connectOrder ?? true,
        embeddedHeight: options.embeddedHeight ?? 320,
    };
    return `\`\`\`mapview\n${JSON.stringify(payload)}\n\`\`\``;
}

export async function appendPinToNote(
    app: App,
    file: TFile,
    settings: PluginSettings,
    pin: PinLineData,
    options: { heading?: string | null; asBullet?: boolean } = {},
): Promise<{ lineIndex: number; lineText: string }> {
    const pinLine = formatPinLine(pin, {
        asBullet: options.asBullet ?? true,
    });
    let insertedLine = 0;
    await app.vault.process(file, (content) => {
        const result = appendPinToContent(content, pinLine, options.heading);
        insertedLine = result.insertedLine;
        return result.updatedContent;
    });
    await verifyOrAddFrontMatterForInline(app, null, file, settings);
    return { lineIndex: insertedLine, lineText: pinLine };
}

export async function updatePinInNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
    updatedPin: PinLineData,
): Promise<{ lineIndex: number } | null> {
    let resultLine: number | null = null;
    await app.vault.process(file, (content) => {
        const result = replacePinInContent(
            content,
            hintLine,
            oldLatLng,
            updatedPin,
        );
        if (!result) return content;
        resultLine = result.lineIndex;
        return result.updatedContent;
    });
    return resultLine !== null ? { lineIndex: resultLine } : null;
}

export async function deletePinFromNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
): Promise<boolean> {
    let removed = false;
    await app.vault.process(file, (content) => {
        const result = deletePinInContent(content, hintLine, oldLatLng);
        if (!result) return content;
        removed = true;
        return result.updatedContent;
    });
    return removed;
}
