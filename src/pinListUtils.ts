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
const FENCE_LINE_REGEX = /^\s*(`{3,}|~{3,})/;

export function normalizeLatLng(latlng: leaflet.LatLng): leaflet.LatLng {
    const wrapped = latlng.wrap();
    const clampedLat = Math.max(-90, Math.min(90, wrapped.lat));
    return new leaflet.LatLng(clampedLat, wrapped.lng, wrapped.alt);
}

export function formatCoordinatePair(lat: number, lng: number): string {
    const roundedLat = Number(lat.toFixed(6));
    const roundedLng = Number(lng.toFixed(6));
    return `${roundedLat},${roundedLng}`;
}

export function sanitizePinLabel(label: string): string {
    return label
        .replace(/[\r\n]+/g, ' ')
        .replace(/[[\]]/g, '')
        .trim()
        .replace(/\\+$/, '')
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

export function replacePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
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

export function deletePinInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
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
 * Updates only the `(geo:lat,lng)` coordinates of an existing inline pin without
 * altering its label, `tag:...` / `#tag` syntax, or surrounding prose.
 */
export function updatePinCoordsInContent(
    content: string,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
    newLatLng: leaflet.LatLng,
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
 * Returns the line index immediately AFTER YAML frontmatter (or 0 if none exists).
 * If frontmatter exists and ends on the last line of the file (no trailing newline),
 * returns `lines.length`.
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
 * Computes a boolean mask marking every line inside a fenced code block (``` or ~~~)
 * so `# comments` in code blocks are never misparsed as Markdown headings.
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

function isListLine(line: string): boolean {
    return LIST_ITEM_PREFIX_REGEX.test(line);
}

function countGeoLinksInLine(line: string): number {
    return Array.from(line.matchAll(regex.INLINE_LOCATION_WITH_TAGS)).length;
}

/**
 * Detects a contiguous list (or explicit selection) containing inline geolocations
 * around the cursor, along with the nearest preceding non-fenced heading if any.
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

export function escapeQueryQuotes(value: string): string {
    // Strip trailing backslashes so boon-js never mistakes a trailing `\\"` for an escaped quote
    return value
        .replace(/\\+$/, '')
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"');
}

export type EditorInsertionPlan = {
    insertLine: number;
    insertCh: number;
    insertText: string;
    cursorLine: number;
    cursorCh: number;
    trackedLine: number;
};

/**
 * Computes a YAML-frontmatter-safe, heading-safe insertion plan for one-tap
 * quick GPS drops in the Markdown editor.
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

export async function updatePinCoordsInNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
    newLatLng: leaflet.LatLng,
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

export async function updatePinInNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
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

export async function deletePinFromNote(
    app: App,
    file: TFile,
    hintLine: number | undefined,
    oldLatLng: leaflet.LatLng,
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
