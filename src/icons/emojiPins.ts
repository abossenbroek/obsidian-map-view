/**
 * @module emojiPins
 *
 * Grapheme-aware Unicode emoji classification, sanitization, leading-emoji extraction,
 * and Google-Maps-style curated picker catalogs for Pure-WebGL v7.1.0 emoji pins.
 *
 * Security & compatibility invariants:
 * - Zero regex lookbehinds (`(?<=` / `(?<!`) for full iOS < 16.4 WKWebView safety.
 * - Uses `Intl.Segmenter({ granularity: 'grapheme' })` when available with a deterministic
 *   fallback segmenter for Regional Indicator pairs, keycaps, variation selectors, skin-tone
 *   modifiers, tag sequences, and ZWJ emoji clusters.
 * - Rejects lone UTF-16 surrogates, ASCII/C1 controls, HTML/script markup, ASCII letters,
 *   standalone `#`/`*`/digits, > 2 grapheme clusters, and > 32 UTF-16 code units.
 */

/** Rendering variant for WebGL emoji pins (`'emoji-pin'` teardrop well vs. `'emoji'` floating halo). */
export type EmojiPinStyle = 'emoji-pin' | 'emoji';

/** Curated Google-Maps-style emoji picker category for display rules and field sheets. */
export interface EmojiPinCategory {
    /** Stable machine-readable category slug. */
    readonly id: string;
    /** Human-readable category heading displayed in the picker UI. */
    readonly label: string;
    /** Ordered emoji glyphs belonging to this category. */
    readonly emojis: readonly string[];
}

/**
 * Google-Maps-style curated emoji picker categories tailored for civic landmarks,
 * industrial/forensic fieldwork, landscapes, and archival photography/audio capture.
 */
export const EMOJI_PIN_CATEGORIES: readonly EmojiPinCategory[] = [
    {
        id: 'places',
        label: 'Places & Civic',
        emojis: [
            '🏨',
            '🏛️',
            '🏥',
            '🏫',
            '⛪',
            '🏪',
            '🏠',
            '🚉',
            '✈️',
            '⛽',
            '🪦',
            '🗿',
        ],
    },
    {
        id: 'field',
        label: 'Field & Industrial',
        emojis: [
            '🏭',
            '⛏️',
            '🚧',
            '⚠️',
            '🔥',
            '☢️',
            '🔋',
            '🛢️',
            '🚛',
            '🧪',
            '🏗️',
            '🔦',
        ],
    },
    {
        id: 'landscape',
        label: 'Water & Landscape',
        emojis: [
            '💧',
            '🌊',
            '⛰️',
            '🌋',
            '🌳',
            '🌾',
            '🏜️',
            '💨',
            '☁️',
            '🌡️',
            '❄️',
            '🐾',
        ],
    },
    {
        id: 'pins',
        label: 'Photo, Audio & Pins',
        emojis: [
            '📍',
            '📸',
            '🎙️',
            '🗺️',
            '🧭',
            '📌',
            '🚩',
            '🔍',
            '⭐',
            '🏁',
            '📓',
            '🇿🇦',
        ],
    },
];

/** Quick 1-tap fieldwork emoji bar displayed inside the mobile/desktop `PinDropSheet`. */
export const QUICK_FIELD_EMOJIS: readonly string[] = [
    '📍',
    '📸',
    '🏭',
    '💧',
    '🪦',
    '🏨',
    '⚠️',
    '🔥',
    '🎙️',
    '🌳',
];

/** Maximum UTF-16 code units permitted for any normalized emoji pin glyph. */
const MAX_EMOJI_CODE_UNITS = 32;
/** Maximum grapheme clusters permitted for any normalized emoji pin glyph. */
const MAX_EMOJI_GRAPHEMES = 2;
/** Raw pre-segmentation input ceiling rejecting oversized strings in O(1) time. */
const MAX_RAW_EMOJI_INPUT_LEN = 256;

const ZWJ = '\u200D';
const VS15 = '\uFE0E';
const VS16 = '\uFE0F';
const KEYCAP_MARK = '\u20E3';

/** Bidi overrides and non-ZWJ zero-width formatters stripped during normalization. */
const STRIPPABLE_INVISIBLE_RE =
    /[\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]/g;

/** Markup and delimiter characters forbidden anywhere in normalized emoji strings. */
const FORBIDDEN_MARKUP_RE = /[<>"'`\\&;{}()/=[\]]/;

const KEYCAP_SEQUENCE_RE = /^[#*0-9]\uFE0F\u20E3$/u;
const REGIONAL_INDICATOR_PAIR_RE = /^\p{Regional_Indicator}{2}$/u;
const REGIONAL_INDICATOR_PAIR_SEQ_RE = /^(?:\p{RI}{2}){1,2}$/u;
const TAG_SEQUENCE_RE = /^\u{1F3F4}[\u{E0020}-\u{E007E}]+\u{E007F}$/u;
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
const EMOJI_PROPERTY_RE = /\p{Emoji}/u;
const UNASSIGNED_CODEPOINT_RE = /\p{Cn}/u;
const PICTOGRAPHIC_ATOM_RE =
    /^\p{Extended_Pictographic}\uFE0F?\p{Emoji_Modifier}?$/u;

/** Structural subset of ES2022 `Intl.Segmenter` safe across older iOS/Node typings. */
interface GraphemeSegmenterLike {
    segment(input: string): Iterable<{ segment: string }>;
}

interface IntlWithSegmenter {
    Segmenter?: new (
        locales?: string | string[],
        options?: { granularity: 'grapheme' },
    ) => GraphemeSegmenterLike;
}

let cachedSegmenter: GraphemeSegmenterLike | null | undefined;

/**
 * Resolve a reusable `Intl.Segmenter` configured for `'grapheme'` granularity when
 * supported by the host runtime, caching `null` when unavailable (e.g. older WebKit).
 * @returns Shared {@link GraphemeSegmenterLike} instance, or `null` to trigger fallback segmentation.
 */
function getGraphemeSegmenter(): GraphemeSegmenterLike | null {
    if (cachedSegmenter !== undefined) {
        return cachedSegmenter;
    }
    try {
        const intlObj = Intl as unknown as IntlWithSegmenter;
        if (typeof intlObj?.Segmenter === 'function') {
            cachedSegmenter = new intlObj.Segmenter(undefined, {
                granularity: 'grapheme',
            });
            return cachedSegmenter;
        }
    } catch {
        // Fall through to deterministic manual fallback segmenter.
    }
    cachedSegmenter = null;
    return null;
}

/**
 * Reset the cached `Intl.Segmenter` probe so unit tests can deterministically exercise
 * {@link segmentGraphemesFallback} when `Intl.Segmenter` is absent or stubbed out.
 */
export function resetGraphemeSegmenterCacheForTest(): void {
    cachedSegmenter = undefined;
}

/**
 * Check whether a string contains any unpaired high (`0xD800..0xDBFF`) or low
 * (`0xDC00..0xDFFF`) UTF-16 surrogate code units.
 * @param text Candidate string to inspect.
 * @returns `true` if a lone surrogate is present; otherwise `false`.
 */
function hasLoneSurrogate(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const unit = text.charCodeAt(i);
        if (unit >= 0xd800 && unit <= 0xdbff) {
            const next = i + 1 < text.length ? text.charCodeAt(i + 1) : 0;
            if (next < 0xdc00 || next > 0xdfff) {
                return true;
            }
            i++;
        } else if (unit >= 0xdc00 && unit <= 0xdfff) {
            return true;
        }
    }
    return false;
}

/**
 * Check whether a string contains ASCII C0 (`0x00..0x1F`), DEL (`0x7F`), or C1 (`0x80..0x9F`)
 * control characters.
 * @param text Candidate string to inspect.
 * @returns `true` if any C0/DEL/C1 control character is present; otherwise `false`.
 */
function hasControlCharacters(text: string): boolean {
    for (let i = 0; i < text.length; i++) {
        const code = text.charCodeAt(i);
        if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
            return true;
        }
    }
    return false;
}

/**
 * Test whether a Unicode code point is an Emoji Regional Indicator Symbol Letter (`U+1F1E6..U+1F1FF`).
 * @param cp Unicode scalar value.
 * @returns `true` if `cp` is a Regional Indicator symbol; otherwise `false`.
 */
function isRegionalIndicatorCp(cp: number): boolean {
    return cp >= 0x1f1e6 && cp <= 0x1f1ff;
}

/**
 * Test whether a Unicode code point is an Emoji Fitzpatrick skin-tone modifier (`U+1F3FB..U+1F3FF`).
 * @param cp Unicode scalar value.
 * @returns `true` if `cp` is a skin-tone modifier; otherwise `false`.
 */
function isEmojiModifierCp(cp: number): boolean {
    return cp >= 0x1f3fb && cp <= 0x1f3ff;
}

/**
 * Test whether a Unicode code point is a subdivision-flag tag character (`U+E0020..U+E007F`).
 * @param cp Unicode scalar value.
 * @returns `true` if `cp` is in the Unicode Tags block range for emoji flags.
 */
function isEmojiTagCp(cp: number): boolean {
    return cp >= 0xe0020 && cp <= 0xe007f;
}

/**
 * Deterministic fallback grapheme cluster segmenter used when `Intl.Segmenter` is absent
 * (handling keycaps, Regional Indicator pairs, variation selectors, skin-tone modifiers,
 * subdivision tag sequences, combining marks, and ZWJ joins without regex lookbehinds).
 * @param text Non-empty input string.
 * @returns Array of extended grapheme cluster strings.
 */
export function segmentGraphemesFallback(text: string): string[] {
    const codePoints = Array.from(text);
    const clusters: string[] = [];
    let idx = 0;

    while (idx < codePoints.length) {
        const first = codePoints[idx];
        const firstCp = first.codePointAt(0) ?? 0;
        let cluster = first;
        idx++;

        // Pair Regional Indicator flags (exactly two RI symbols per flag cluster)
        if (isRegionalIndicatorCp(firstCp) && idx < codePoints.length) {
            const nextCp = codePoints[idx].codePointAt(0) ?? 0;
            if (isRegionalIndicatorCp(nextCp)) {
                cluster += codePoints[idx];
                idx++;
            }
            clusters.push(cluster);
            continue;
        }

        // Consume trailing emoji modifiers, variation selectors, keycap marks, tags, and ZWJ joins
        while (idx < codePoints.length) {
            const ch = codePoints[idx];
            const cp = ch.codePointAt(0) ?? 0;

            if (ch === VS15 || ch === VS16 || ch === KEYCAP_MARK) {
                cluster += ch;
                idx++;
                continue;
            }
            if (isEmojiModifierCp(cp) || isEmojiTagCp(cp)) {
                cluster += ch;
                idx++;
                continue;
            }
            // Combining Diacritical / Enclosing marks
            if (
                (cp >= 0x0300 && cp <= 0x036f) ||
                (cp >= 0x1ab0 && cp <= 0x1aff) ||
                (cp >= 0x20d0 && cp <= 0x20ff)
            ) {
                cluster += ch;
                idx++;
                continue;
            }
            if (ch === ZWJ && idx + 1 < codePoints.length) {
                cluster += ch + codePoints[idx + 1];
                idx += 2;
                continue;
            }
            break;
        }

        clusters.push(cluster);
    }

    return clusters;
}

/**
 * Split a string into extended Unicode grapheme clusters so multi-codepoint emojis
 * (`⛏️`, `🇿🇦`, `1️⃣`, `👷🏽`, `👨‍👩‍👧‍👦`) stay atomic.
 * @param text Input text to segment.
 * @returns Array of grapheme clusters (empty array when `text` is empty or non-string).
 */
export function segmentGraphemes(text: string): string[] {
    if (typeof text !== 'string' || text.length === 0) {
        return [];
    }
    const segmenter = getGraphemeSegmenter();
    if (segmenter) {
        const out: string[] = [];
        for (const item of segmenter.segment(text)) {
            if (item.segment.length > 0) {
                out.push(item.segment);
            }
        }
        return out;
    }
    return segmentGraphemesFallback(text);
}

/**
 * Count extended Unicode grapheme clusters in `text`.
 * Ensures compound emojis (VS16 pictographs, flag pairs, skin tones, keycaps, ZWJ sequences)
 * are measured accurately instead of treating UTF-16 code points as separate glyphs.
 * @param text Candidate emoji or label string.
 * @returns Non-negative grapheme cluster count.
 */
export function countGraphemes(text: string): number {
    return segmentGraphemes(text).length;
}

/**
 * Validate whether a single segmented grapheme cluster is a genuine Unicode emoji
 * (Extended Pictographic, Regional Indicator pair, VS16-qualified keycap sequence,
 * `🏴` subdivision tag sequence, or valid ZWJ sequence), rejecting text-default BMP
 * glyphs and keycaps lacking VS16 (`©`, `™`, `⚠`, `1⃣`), VS15 text-presentation glyphs,
 * dangling ZWJs, and plain alphanumeric text.
 * @param grapheme Single segmented grapheme cluster.
 * @returns `true` if `grapheme` is a valid emoji cluster; otherwise `false`.
 */
function isValidEmojiGrapheme(grapheme: string): boolean {
    if (!grapheme || grapheme.includes(VS15)) {
        return false;
    }
    if (UNASSIGNED_CODEPOINT_RE.test(grapheme)) {
        return false;
    }
    if (
        grapheme.startsWith(ZWJ) ||
        grapheme.endsWith(ZWJ) ||
        grapheme.includes(`${ZWJ}${ZWJ}`)
    ) {
        return false;
    }
    if (REGIONAL_INDICATOR_PAIR_RE.test(grapheme)) {
        return true;
    }

    const parts = grapheme.split(ZWJ);
    if (parts.length > 10) {
        return false;
    }

    for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (!part) return false;
        if (parts.length === 1 && KEYCAP_SEQUENCE_RE.test(part)) {
            continue;
        }
        // Unicode tag sequences (U+E0020..U+E007E + U+E007F) are valid ONLY immediately after 🏴 (U+1F3F4).
        if (parts.length === 1 && TAG_SEQUENCE_RE.test(part)) {
            continue;
        }
        if (!PICTOGRAPHIC_ATOM_RE.test(part)) {
            return false;
        }
        const baseCp = part.codePointAt(0) ?? 0;
        const baseGlyph = String.fromCodePoint(baseCp);
        if (!EMOJI_PROPERTY_RE.test(baseGlyph)) {
            return false;
        }
        // Require Emoji_Presentation or explicit VS16 for BMP pictographs so text-default
        // monochrome dingbats (e.g. '✔', '♥', '✖', '⚠', '〰', '〽', '©', '®', '™') are not promoted.
        if (
            baseCp <= 0xffff &&
            !EMOJI_PRESENTATION_RE.test(part) &&
            !part.includes(VS16)
        ) {
            return false;
        }
    }

    return true;
}

/**
 * Normalize and strictly validate an untrusted emoji glyph input.
 *
 * Processing pipeline:
 * 1. Rejects non-strings, strings exceeding `256` raw characters, and lone UTF-16 surrogates.
 * 2. Trims surrounding ASCII whitespace (`' '`, `\t`, `\r`, `\n`), then rejects remaining
 *    interior ASCII/C1 control characters (`0x00..0x1F`, `0x7F..0x9F`).
 * 3. Strips bidirectional overrides and non-ZWJ invisible formatters (`U+00AD`, `U+061C`,
 *    `U+200B`, `U+200C`, `U+200E`, `U+200F`, `U+202A`–`U+202E`, `U+2060`, `U+2066`–`U+2069`,
 *    `U+FEFF`), collapses repeated `U+FE0F` variation selectors to a single canonical `U+FE0F`,
 *    and rejects internal whitespace, ASCII letters, HTML/script/CSS markup tokens, unqualified
 *    BMP/keycap sequences lacking `U+FE0F`, and unassigned Unicode code points (`\p{Cn}`).
 * 4. Caps length at `<= 32` UTF-16 code units and `1..2` validated grapheme clusters.
 *
 * @param raw Candidate emoji value from frontmatter, GeoJSON properties, inline `emoji:` tokens, or UI inputs.
 * @returns Sanitized emoji string (`1..2` graphemes), or `undefined` when invalid or unsafe.
 */
export function normalizeEmojiGlyph(raw: unknown): string | undefined {
    if (typeof raw !== 'string') return undefined;
    if (raw.length === 0 || raw.length > MAX_RAW_EMOJI_INPUT_LEN) {
        return undefined;
    }
    if (hasLoneSurrogate(raw)) {
        return undefined;
    }

    const trimmedOuter = raw.replace(/^[ \t\r\n]+|[ \t\r\n]+$/g, '');
    if (!trimmedOuter || hasControlCharacters(trimmedOuter)) {
        return undefined;
    }

    const cleaned = trimmedOuter
        .replace(STRIPPABLE_INVISIBLE_RE, '')
        .trim()
        .replace(/\uFE0F+/g, VS16);
    if (
        !cleaned ||
        cleaned.length > MAX_EMOJI_CODE_UNITS ||
        hasControlCharacters(cleaned)
    ) {
        return undefined;
    }
    if (/\s/.test(cleaned) || FORBIDDEN_MARKUP_RE.test(cleaned)) {
        return undefined;
    }
    if (/[A-Za-z]/.test(cleaned)) {
        return undefined;
    }
    if (UNASSIGNED_CODEPOINT_RE.test(cleaned)) {
        return undefined;
    }

    // Fast scalar check before grapheme segmentation so plain digits/symbols exit immediately
    if (
        !EXTENDED_PICTOGRAPHIC_RE.test(cleaned) &&
        !REGIONAL_INDICATOR_PAIR_SEQ_RE.test(cleaned) &&
        !cleaned.includes(KEYCAP_MARK)
    ) {
        return undefined;
    }

    const graphemes = segmentGraphemes(cleaned);
    if (graphemes.length === 0 || graphemes.length > MAX_EMOJI_GRAPHEMES) {
        return undefined;
    }

    for (let i = 0; i < graphemes.length; i++) {
        if (!isValidEmojiGrapheme(graphemes[i])) {
            return undefined;
        }
    }

    return graphemes.join('');
}

/**
 * Determine whether `value` is a valid, normalized emoji glyph (handling Extended Pictographic
 * symbols, Regional Indicator flag pairs like `🇿🇦`, keycap sequences `1️⃣`, ZWJ families
 * `👨‍👩‍👧‍👦`, and VS16 glyphs like `⛏️`/`⚠️`).
 * @param value Candidate icon or glyph string.
 * @returns `true` if `value` normalizes to a valid 1–2 grapheme emoji; otherwise `false`.
 */
export function isEmojiGlyph(value: string): boolean {
    return normalizeEmojiGlyph(value) !== undefined;
}

/**
 * Extract and normalize a leading emoji grapheme from a pin display label
 * (e.g. `"🏨 Old Holiday Inn"` -> `"🏨"`, `"🇿🇦 Cape Town"` -> `"🇿🇦"`),
 * returning `undefined` for plain text, timestamps, numbers, or punctuation.
 * @param label Inline pin label or note heading text.
 * @returns First leading emoji grapheme cluster, or `undefined` if the label does not begin with a valid emoji.
 */
export function extractLeadingEmoji(label: string): string | undefined {
    if (typeof label !== 'string' || label.length === 0) {
        return undefined;
    }
    const trimmed = label.trimStart();
    if (!trimmed) return undefined;

    // Strip leading invisible bidi/non-ZWJ formatters before slicing so large invisible prefixes
    // or a surrogate pair sitting on the slice boundary never truncate or split a leading emoji.
    const withoutLeadingInvisibles = trimmed.replace(
        /^[\s\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]+/,
        '',
    );
    if (!withoutLeadingInvisibles) return undefined;

    let sliceEnd = Math.min(
        withoutLeadingInvisibles.length,
        MAX_EMOJI_CODE_UNITS * 2,
    );
    if (sliceEnd > 0 && sliceEnd < withoutLeadingInvisibles.length) {
        const boundaryUnit = withoutLeadingInvisibles.charCodeAt(sliceEnd - 1);
        if (boundaryUnit >= 0xd800 && boundaryUnit <= 0xdbff) {
            sliceEnd++;
        }
    }

    const headWindow = withoutLeadingInvisibles
        .slice(0, sliceEnd)
        .replace(STRIPPABLE_INVISIBLE_RE, '')
        .trimStart();
    if (!headWindow) {
        return undefined;
    }

    const firstGrapheme = segmentGraphemes(headWindow)[0];
    if (!firstGrapheme) return undefined;
    return normalizeEmojiGlyph(firstGrapheme);
}
