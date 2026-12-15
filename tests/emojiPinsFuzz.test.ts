/**
 * @module emojiPinsFuzz.test
 *
 * Deterministic Mulberry32 adversarial fuzzer and multi-channel integration test suite
 * for Google-Maps-style Pure-WebGL Emoji Pins (`v7.1.0`).
 *
 * Covers:
 * 1. Unicode grapheme classification & sanitization (`emojiPins.ts`, `faToLucide.ts`, `markerIcons.ts`):
 *    ZWJ families, Regional Indicator flags, VS16 pictographs, skin tones, keycaps, subdivision
 *    flags, lone UTF-16 surrogates, bidi overrides, zero-width controls, null bytes, 10 KB emoji
 *    bombs, XSS injection strings, prototype-pollution keys, and no-`Intl.Segmenter` fallback.
 * 2. 600+ seeded `SpriteAtlas` fuzzing calls: `MAX_SPRITES` LRU bounds, zero `NaN` dimensions,
 *    deterministic IDs (bare `'emoji'` halo vs explicit `markerColor` ring), and Canvas2D draw
 *    verification (`'emoji-pin'` white well, `'emoji'` halo, un-shrunk `⛏️`/`🇿🇦`/`👨‍👩‍👧‍👦`/`1️⃣`).
 * 3. GPU anchor alignment in `MarkerClusterGpuLayer` (`'bottom'` vs `'center'`) and `GeoJsonGpuLayer`.
 * 4. All 5 emoji input channels (Frontmatter, Inline `geo:`, GeoJSON + Legend swatches, Display Rules,
 *    and `PinDropController` + Markdown persistence).
 */

import { App, TFile } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';

const obsidianTestState = vi.hoisted(() => ({
    allTags: [] as string[],
}));

vi.mock('obsidian', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        setIcon: vi.fn(),
        getIcon: vi.fn(() => null),
        getAllTags: vi.fn(() => obsidianTestState.allTags),
    };
});

vi.mock('src/offlineTiles.svelte', () => ({
    OfflineTilesManager: class {},
    clearOfflineTileCache: vi.fn(),
    openManagerDialog: vi.fn(),
}));

vi.mock('src/noteSelectDialog', () => ({
    NoteSelectDialog: class {},
}));

import {
    resolveFeatureStyle,
    resolveGeoJsonPointRenderSpec,
} from 'src/cartography/geojsonStyleResolver';
import { buildCartographicLegendEntries } from 'src/cartography/layerSummary';
import { buildLegendEmojiPointSvg } from 'src/cartography/legendSwatches';
import DisplayRuleLine from 'src/components/DisplayRuleLine.svelte';
import DisplayRules from 'src/components/DisplayRules.svelte';
import EditDisplayRuleDialog from 'src/components/EditDisplayRuleDialog.svelte';
import {
    DisplayRulesCache,
    resolveRulePreviewIconOptions,
} from 'src/displayRulesCache';
import { GeoJsonGpuLayer } from 'src/engine/geojsonGpuLayer';
import {
    createMapVirtualAnchor,
    resolvePinPopupAnchorBounds,
} from 'src/engine/interactionController';
import {
    GPU_LAYER_IDS,
    GPU_SOURCE_IDS,
    MarkerClusterGpuLayer,
} from 'src/engine/markerClusterGpuLayer';
import {
    buildAndAppendFileMarkers,
    FileMarker,
    getMarkersFromFileContent,
} from 'src/fileMarker';
import { geoLatLng } from 'src/geo/latLng';
import { GeoJsonLayer } from 'src/geojsonLayer';
import {
    countGraphemes,
    EMOJI_PIN_CATEGORIES,
    extractLeadingEmoji,
    isEmojiGlyph,
    normalizeEmojiGlyph,
    QUICK_FIELD_EMOJIS,
    resetGraphemeSegmenterCacheForTest,
    segmentGraphemes,
    segmentGraphemesFallback,
} from 'src/icons/emojiPins';
import { resolveIconGlyph } from 'src/icons/faToLucide';
import {
    buildPinSpriteId,
    buildShapeSpriteId,
    EMOJI_FONT_STACK,
    MAX_SPRITES,
    type PinShape,
    SpriteAtlas,
} from 'src/icons/spriteAtlas';
import type MapViewPlugin from 'src/main';
import type { MapContainer } from 'src/mapContainer';
import { getIconFromOptions, sanitizeIconOptions } from 'src/markerIcons';
import { PinDropController } from 'src/pinDropController';
import {
    formatPinLine,
    parseInlinePinTail,
    replacePinInContent,
} from 'src/pinListUtils';
import {
    DEFAULT_SETTINGS,
    type DisplayRule,
    type PluginSettings,
} from 'src/settings';
import { WebGLContextPool } from 'src/vector/webglPool';
import { flushSync, mount, unmount } from 'svelte';
import { createMockMapLibreFactory, makeApp, makeFile } from './testHelpers';

const FUZZ_SEED = 0x5eed2026;

/**
 * Deterministic 32-bit Mulberry32 PRNG for reproducible fuzz test execution.
 * @param seed Initial unsigned 32-bit seed.
 * @returns Stateful closure yielding numbers in `[0, 1)`.
 */
function createMulberry32(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

/**
 * Create a lightweight Canvas2D mock recording fonts, fill styles, strokes, arcs, and `fillText`
 * calls while filling distinct non-zero RGBA pixels so rasterized sprites can be inspected.
 */
function createEmojiRecordingCanvas2d(options?: {
    measureWidthOverride?: (text: string, font: string) => number;
}) {
    const fonts: string[] = [];
    const fillStyles: string[] = [];
    const strokeStyles: string[] = [];
    const fillTexts: Array<{ text: string; font: string; fillStyle: string }> =
        [];
    let arcCalls = 0;

    const ctx = {
        globalAlpha: 1,
        lineWidth: 1,
        lineCap: 'butt' as CanvasLineCap,
        lineJoin: 'miter' as CanvasLineJoin,
        textAlign: 'start' as CanvasTextAlign,
        textBaseline: 'alphabetic' as CanvasTextBaseline,
        _font: '',
        _fillStyle: '',
        _strokeStyle: '',
        get font() {
            return this._font;
        },
        set font(v: string) {
            this._font = v;
            fonts.push(String(v));
        },
        get fillStyle() {
            return this._fillStyle;
        },
        set fillStyle(v: string) {
            this._fillStyle = v;
            fillStyles.push(String(v));
        },
        get strokeStyle() {
            return this._strokeStyle;
        },
        set strokeStyle(v: string) {
            this._strokeStyle = v;
            strokeStyles.push(String(v));
        },
        save: vi.fn(),
        restore: vi.fn(),
        translate: vi.fn(),
        scale: vi.fn(),
        rotate: vi.fn(),
        beginPath: vi.fn(),
        closePath: vi.fn(),
        moveTo: vi.fn(),
        lineTo: vi.fn(),
        bezierCurveTo: vi.fn(),
        quadraticCurveTo: vi.fn(),
        arc: vi.fn(() => {
            arcCalls++;
        }),
        ellipse: vi.fn(),
        rect: vi.fn(),
        fill: vi.fn(),
        stroke: vi.fn(),
        fillText: vi.fn((text: string) => {
            fillTexts.push({
                text: String(text),
                font: ctx._font,
                fillStyle: ctx._fillStyle,
            });
        }),
        measureText: vi.fn((text: string) => {
            if (options?.measureWidthOverride) {
                return {
                    width: options.measureWidthOverride(
                        String(text),
                        ctx._font,
                    ),
                };
            }
            const s = String(text);
            if (ctx._font.includes('Emoji')) {
                const fontMatch = /^([\d.]+)px/.exec(ctx._font);
                const fontPx = fontMatch ? Number.parseFloat(fontMatch[1]) : 16;
                return { width: countGraphemes(s) * fontPx };
            }
            return { width: s.length * 7 };
        }),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
            // Paint deterministic pixels encoding arcCount and fillStyle diversity for differentiation assertions
            const data = new Uint8ClampedArray(w * h * 4);
            const hasWhiteWell = fillStyles.includes('#ffffff') ? 1 : 0;
            const hasHalo = fillStyles.some((s) =>
                s.includes('255, 255, 255, 0.92'),
            )
                ? 1
                : 0;
            const cx = w / 2;
            const cy = h / 2;
            for (let py = 0; py < h; py++) {
                for (let px = 0; px < w; px++) {
                    const dist = Math.hypot(px - cx, py - cy);
                    if (dist < Math.min(w, h) * 0.4) {
                        const idx = (py * w + px) * 4;
                        data[idx] = hasWhiteWell ? 214 : 40;
                        data[idx + 1] = hasHalo ? 245 : 62;
                        data[idx + 2] = fillTexts.length > 0 ? 180 : 42;
                        data[idx + 3] = 255;
                    }
                }
            }
            return { width: w, height: h, data };
        }),
    };

    return {
        ctx,
        fonts,
        fillStyles,
        strokeStyles,
        fillTexts,
        getArcCalls: () => arcCalls,
    };
}

function withRecordingCanvas<T>(
    fn: (
        getLastCtx: () => ReturnType<typeof createEmojiRecordingCanvas2d>,
    ) => T,
    options?: { measureWidthOverride?: (text: string, font: string) => number },
): T {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    let latest = createEmojiRecordingCanvas2d(options);

    HTMLCanvasElement.prototype.getContext = vi.fn(() => {
        latest = createEmojiRecordingCanvas2d(options);
        return latest.ctx as unknown as CanvasRenderingContext2D;
    }) as unknown as typeof HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.toDataURL = vi.fn(
        () => 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB',
    );

    try {
        return fn(() => latest);
    } finally {
        HTMLCanvasElement.prototype.getContext = origGetContext;
        HTMLCanvasElement.prototype.toDataURL = origToDataURL;
    }
}

function attachObsidianDomHelpers(target: HTMLDivElement): HTMLDivElement {
    const ext = target as unknown as {
        createDiv: (cls: string) => HTMLDivElement;
        setCssProps: (props: Record<string, string>) => void;
        empty: () => void;
    };
    ext.createDiv = (cls: string) => {
        const el = attachObsidianDomHelpers(document.createElement('div'));
        el.className = cls;
        target.appendChild(el);
        return el;
    };
    ext.setCssProps = (props: Record<string, string>) => {
        for (const [k, v] of Object.entries(props)) {
            target.style.setProperty(k, v);
        }
    };
    ext.empty = () => {
        target.replaceChildren();
    };
    return target;
}

describe('emojiPinsFuzz — Unicode validation, security sanitization & seeded fuzzing', () => {
    it('validates ZWJ families, flags, VS16, skin tones, keycaps, and subdivision flags accurately', () => {
        const validEmojis = [
            '🏭',
            '🏨',
            '💧',
            '🪦',
            '🔥',
            '🇿🇦',
            '🇳🇱',
            '⛏️',
            '⚠️',
            '🎙️',
            '1️⃣',
            '0️⃣',
            '#️⃣',
            '*️⃣',
            '👷🏽',
            '👨‍👩‍👧‍👦',
            '🏴󠁧󠁢󠁳󠁣󠁴󠁿',
            '©️',
            '⌚',
        ];
        for (const em of validEmojis) {
            expect(isEmojiGlyph(em)).toBe(true);
            expect(normalizeEmojiGlyph(em)).toBe(em);
            expect(countGraphemes(em)).toBe(1);
            expect(resolveIconGlyph(em)).toEqual({ kind: 'emoji', emoji: em });
        }

        // Bidi/non-ZWJ formatters around valid emoji are stripped cleanly
        expect(normalizeEmojiGlyph('\u202E🏭\u200B\uFEFF')).toBe('🏭');
        expect(normalizeEmojiGlyph('  🇿🇦  ')).toBe('🇿🇦');
        expect(normalizeEmojiGlyph('🏭🔥')).toBe('🏭🔥');
        expect(countGraphemes('🏭🔥')).toBe(2);
        // Two-flag sequences (4 Regional Indicator scalars) are accepted as 2 graphemes
        expect(isEmojiGlyph('🇿🇦🇺🇸')).toBe(true);
        expect(normalizeEmojiGlyph('🇿🇦🇺🇸')).toBe('🇿🇦🇺🇸');
        expect(countGraphemes('🇿🇦🇺🇸')).toBe(2);
        expect(resolveIconGlyph('🇿🇦🇺🇸')).toEqual({
            kind: 'emoji',
            emoji: '🇿🇦🇺🇸',
        });
        expect(isEmojiGlyph('🏃\u200D♀\uFE0F')).toBe(true);
        expect(normalizeEmojiGlyph('🏃\u200D♀\uFE0F')).toBe('🏃\u200D♀\uFE0F');

        // Quick field & picker catalogs must 100% normalize cleanly
        expect(QUICK_FIELD_EMOJIS.length).toBe(10);
        for (const e of QUICK_FIELD_EMOJIS) {
            expect(isEmojiGlyph(e)).toBe(true);
        }
        for (const cat of EMOJI_PIN_CATEGORIES) {
            for (const e of cat.emojis) {
                expect(isEmojiGlyph(e)).toBe(true);
            }
        }
    });

    it('rejects lone surrogates, control chars, XSS payloads, prototype keys, bombs, and plain text', () => {
        const invalidInputs: unknown[] = [
            '',
            '   ',
            null,
            undefined,
            42,
            {},
            ['🏭'],
            '1',
            '42',
            'HQ',
            '★',
            '©',
            '™',
            'fa-industry',
            'lucide:map-pin',
            '<img src=x onerror=alert(1)>',
            '<script>alert(1)</script>',
            'javascript:alert(1)',
            '🏭<script>',
            '🏭\0',
            '\uD800',
            '\uDC00',
            '\uD83C',
            '\uD800🏭',
            '1\u200Da',
            '\u200D🏭',
            '🏭\u200D',
            '🏭\uFE0E',
            '__proto__',
            'constructor',
            'prototype',
            '🇺🇸🇨🇦🇿🇦',
            '🏭'.repeat(5000),
            '🇿',
            '#',
            '*',
            // Unqualified keycap & BMP ZWJ sequences lacking VS16 (\uFE0F) are consistently rejected
            '1\u20E3',
            '#\u20E3',
            '*\u20E3',
            '🏃\u200D♀',
            // Text-default monochrome BMP dingbats without VS16 must NOT become emoji pins
            '✔',
            '♥',
            '✖',
            '⚠',
            '〰',
            '〽',
            '®',
            // Tag sequences on non-🏴 bases, empty tag sequence, or unterminated tags
            '😀\u{E0061}\u{E0062}\u{E007F}',
            '🏭\u{E0067}\u{E007F}',
            '🏴\u{E007F}',
            '🏴\u{E0067}',
            // Unassigned Unicode code point inside Extended_Pictographic range
            '\u{1FAFF}',
            // Interior control characters remain rejected
            '🏨\n🏭',
            '🏨\t🏭',
        ];

        for (const bad of invalidInputs) {
            expect(normalizeEmojiGlyph(bad)).toBeUndefined();
            if (typeof bad === 'string') {
                expect(isEmojiGlyph(bad)).toBe(false);
            }
        }

        // Surrounding ASCII whitespace is trimmed before rejecting interior control chars
        expect(normalizeEmojiGlyph(' \t🏨\r\n ')).toBe('🏨');
        expect(normalizeEmojiGlyph('🏨\n')).toBe('🏨');
        // Repeated VS16 selectors collapse to a single canonical \uFE0F
        expect(normalizeEmojiGlyph('⛏\uFE0F\uFE0F\uFE0F')).toBe('⛏\uFE0F');
        expect(normalizeEmojiGlyph('1\uFE0F\uFE0F\u20E3')).toBe(
            '1\uFE0F\u20E3',
        );
        // Text-default BMP dingbats WITH explicit VS16 remain valid
        expect(normalizeEmojiGlyph('✔️')).toBe('✔️');
        expect(normalizeEmojiGlyph('⚠️')).toBe('⚠️');
        expect(normalizeEmojiGlyph('❤️')).toBe('❤️');
        expect(normalizeEmojiGlyph('🏴󠁧󠁢󠁷󠁬󠁳󠁿')).toBe('🏴󠁧󠁢󠁷󠁬󠁳󠁿');

        // Leading emoji extraction works for place labels and rejects plain text/numbers
        expect(extractLeadingEmoji('🏨 Old Holiday Inn')).toBe('🏨');
        expect(extractLeadingEmoji('🏨 Old Hotel \uD800')).toBe('🏨');
        expect(extractLeadingEmoji(`${'\u200B'.repeat(63)}🏨 Hotel`)).toBe(
            '🏨',
        );
        expect(extractLeadingEmoji('\uD800🏨 Hotel')).toBeUndefined();
        expect(extractLeadingEmoji('✔ Check valve')).toBeUndefined();
        expect(extractLeadingEmoji('⚠ Warning')).toBeUndefined();
        expect(extractLeadingEmoji('♥ Favorite')).toBeUndefined();
        expect(extractLeadingEmoji('🇿🇦 Secunda Plume')).toBe('🇿🇦');
        expect(extractLeadingEmoji('1️⃣ Gate One')).toBe('1️⃣');
        expect(extractLeadingEmoji('⛏️ Tailings Dam')).toBe('⛏️');
        expect(extractLeadingEmoji('⚠️ SO2 Exceedance')).toBe('⚠️');
        expect(extractLeadingEmoji('\u202E🏨 Secunda')).toBe('🏨');
        expect(extractLeadingEmoji('Old Holiday Inn')).toBeUndefined();
        expect(extractLeadingEmoji('12:30 Checkpoint')).toBeUndefined();
        expect(extractLeadingEmoji('#vantage Stop')).toBeUndefined();
        expect(
            extractLeadingEmoji('<script>alert(1)</script>'),
        ).toBeUndefined();
        expect(extractLeadingEmoji('1\u200Da Fake')).toBeUndefined();
    });

    it('runs Mulberry32 adversarial fuzz across Unicode/ASCII fragments and fallback segmenter', () => {
        const rng = createMulberry32(FUZZ_SEED);
        const tokens = [
            '🏭',
            '💧',
            '⛏️',
            '⚠️',
            '🇿',
            '🇦',
            '🇳',
            '🇱',
            '👨',
            '👩',
            '👧',
            '1',
            '#',
            '*',
            '\u200D',
            '\uFE0F',
            '\uFE0E',
            '\u20E3',
            '\u200B',
            '\u202E',
            '\uD800',
            '\uDC00',
            '\0',
            '<',
            '>',
            'a',
            ' ',
            '★',
            '👷',
            '🏽',
        ];

        // Test both native Intl.Segmenter and forced manual fallback (clearing cachedSegmenter!)
        const intlRecord = Intl as unknown as { Segmenter?: unknown };
        const origSegmenter = intlRecord.Segmenter;
        try {
            for (let pass = 0; pass < 2; pass++) {
                resetGraphemeSegmenterCacheForTest();
                if (pass === 1) {
                    intlRecord.Segmenter = undefined;
                }
                for (let i = 0; i < 400; i++) {
                    const count = 1 + Math.floor(rng() * 8);
                    let candidate = '';
                    for (let k = 0; k < count; k++) {
                        candidate += tokens[Math.floor(rng() * tokens.length)];
                    }
                    const norm = normalizeEmojiGlyph(candidate);
                    if (norm !== undefined) {
                        expect(norm.length).toBeGreaterThan(0);
                        expect(norm.length).toBeLessThanOrEqual(32);
                        expect(countGraphemes(norm)).toBeGreaterThanOrEqual(1);
                        expect(countGraphemes(norm)).toBeLessThanOrEqual(2);
                        expect(segmentGraphemes(norm).join('')).toBe(norm);
                        expect(norm).not.toMatch(/[<>"'`\\&;{}()/=A-Za-z\0]/);
                        expect(isEmojiGlyph(norm)).toBe(true);
                    }
                }
            }
            // Directly verify segmentGraphemesFallback clusters multi-codepoint emojis atomically
            expect(segmentGraphemesFallback('⛏️🇿🇦1️⃣👷🏽🏴󠁧󠁢󠁳󠁣󠁴󠁿👨‍👩‍👧‍👦')).toEqual([
                '⛏️',
                '🇿🇦',
                '1️⃣',
                '👷🏽',
                '🏴󠁧󠁢󠁳󠁣󠁴󠁿',
                '👨‍👩‍👧‍👦',
            ]);
        } finally {
            intlRecord.Segmenter = origSegmenter;
            resetGraphemeSegmenterCacheForTest();
        }
    });
});

describe('emojiPinsFuzz — SpriteAtlas, pixel differentiation & bounded LRU fuzzing', () => {
    it('renders Google-Maps emoji-pin (36x46 well) and floating emoji (36x36 halo) with unshrunk multi-codepoint emojis', () => {
        withRecordingCanvas((getLastCtx) => {
            const atlas = new SpriteAtlas({ pixelRatio: 2 });

            const teardrop = atlas.getOrCreatePinSprite({
                shape: 'emoji-pin',
                markerColor: '#d63e2a',
                icon: '⛏️',
            });
            const ctxTeardrop = getLastCtx();
            expect(teardrop.image.width).toBe(72);
            expect(teardrop.image.height).toBe(92);
            expect(ctxTeardrop.fillStyles).toContain('#ffffff');
            expect(
                ctxTeardrop.fillTexts.some(
                    (f) => f.text === '⛏️' && f.font.includes('18px'),
                ),
            ).toBe(true);
            expect(
                ctxTeardrop.fonts.some((f) => f.includes(EMOJI_FONT_STACK)),
            ).toBe(true);

            const floatingBare = atlas.getOrCreatePinSprite({
                shape: 'emoji',
                icon: '🇿🇦',
            });
            const ctxFloating = getLastCtx();
            expect(floatingBare.image.width).toBe(72);
            expect(floatingBare.image.height).toBe(72);
            expect(ctxFloating.fillStyles).toContain(
                'rgba(255, 255, 255, 0.92)',
            );
            expect(
                ctxFloating.fillTexts.some(
                    (f) => f.text === '🇿🇦' && f.font.includes('22px'),
                ),
            ).toBe(true);
            expect(ctxFloating.strokeStyles).not.toContain('#2563eb');

            // Floating emoji with explicit accent ring gets a distinct sprite ID and colored stroke
            const floatingRinged = atlas.getOrCreatePinSprite({
                shape: 'emoji',
                markerColor: '#2563eb',
                icon: '🇿🇦',
            });
            const ctxRinged = getLastCtx();
            expect(floatingRinged.id).not.toBe(floatingBare.id);
            expect(ctxRinged.strokeStyles).toContain('#2563eb');

            // Two-grapheme emoji fits smoothly inside well without overflow
            atlas.getOrCreatePinSprite({
                shape: 'emoji-pin',
                icon: '🏭🔥',
            });
            expect(getLastCtx().fillTexts.some((f) => f.text === '🏭🔥')).toBe(
                true,
            );

            // Wide fallback glyphs (e.g. Windows 'ZA' or unsupported ZWJ width > well) scale down to fit
            withRecordingCanvas(
                (getWideCtx) => {
                    const wideAtlas = new SpriteAtlas({ pixelRatio: 2 });
                    wideAtlas.getOrCreatePinSprite({
                        shape: 'emoji-pin',
                        icon: '🇿🇦',
                    });
                    const pinDraw = getWideCtx().fillTexts.find(
                        (f) => f.text === '🇿🇦',
                    );
                    expect(pinDraw).toBeDefined();
                    const pinPx = Number.parseFloat(pinDraw?.font ?? '18');
                    expect(pinPx).toBeLessThan(18);

                    wideAtlas.getOrCreatePinSprite({
                        shape: 'emoji',
                        icon: '🇿🇦',
                    });
                    const floatDraw = getWideCtx().fillTexts.find(
                        (f) => f.text === '🇿🇦',
                    );
                    const floatPx = Number.parseFloat(floatDraw?.font ?? '22');
                    expect(floatPx).toBeLessThan(22);

                    wideAtlas.getOrCreatePinSprite({
                        shape: 'circle',
                        icon: '🇿🇦',
                    });
                    const classicDraw = getWideCtx().fillTexts.find(
                        (f) => f.text === '🇿🇦',
                    );
                    const classicPx = Number.parseFloat(
                        classicDraw?.font ?? '14.5',
                    );
                    expect(classicPx).toBeLessThan(14.5);

                    wideAtlas.getOrCreateShapeSprite({
                        shape: 'emoji-pin',
                        fill: '#d63e2a',
                        size: 36,
                        symbol: '🇿🇦',
                    });
                    const gjDraw = getWideCtx().fillTexts.find(
                        (f) => f.text === '🇿🇦',
                    );
                    const gjPx = Number.parseFloat(gjDraw?.font ?? '18');
                    expect(gjPx).toBeLessThan(18);
                },
                { measureWidthOverride: () => 44 },
            );

            // Classic geometric pins also render multi-codepoint ZWJ/VS16 emojis at full 14.5px (not 9.5px)
            atlas.getOrCreatePinSprite({
                shape: 'circle',
                markerColor: '#0284c7',
                icon: '👨‍👩‍👧‍👦',
            });
            expect(
                getLastCtx().fillTexts.some(
                    (f) =>
                        f.text === '👨‍👩‍👧‍👦' &&
                        f.font.includes('14.5px') &&
                        f.font.includes('Apple Color Emoji'),
                ),
            ).toBe(true);

            // GeoJSON shape sprites support emoji-pin & emoji IDs and round-trip cleanly
            const gjPinId = buildShapeSpriteId({
                shape: 'emoji-pin',
                fill: '#d63e2a',
                stroke: '#ffffff',
                size: 36,
                symbol: '🪦',
            });
            expect(gjPinId.startsWith('mv-shape:emoji-pin:')).toBe(true);
            const gjSprite = atlas.getOrCreateShapeSprite({
                shape: 'emoji-pin',
                fill: '#d63e2a',
                size: 36,
                symbol: '🪦',
            });
            expect(gjSprite.image.width).toBe(72);
            expect(gjSprite.image.height).toBe(92);
            expect(teardrop.image.data).not.toEqual(floatingBare.image.data);

            // Whitespace-only icon falls back to trimmed number identically in buildPinSpriteId & rasterizePinSprite
            const numFallbackSpec = {
                shape: 'circle',
                icon: '   ',
                number: '7',
            };
            const numSprite = atlas.getOrCreatePinSprite(numFallbackSpec);
            expect(numSprite.id).toBe(buildPinSpriteId(numFallbackSpec));
            expect(getLastCtx().fillTexts.some((f) => f.text === '7')).toBe(
                true,
            );
        });
    });

    it('survives 650 Mulberry32-seeded SpriteAtlas emoji fuzz renders within MAX_SPRITES LRU bounds', () => {
        withRecordingCanvas(() => {
            const rng = createMulberry32(FUZZ_SEED ^ 0xa5a55a5a);
            const atlas = new SpriteAtlas({ pixelRatio: 2 });
            const shapes: PinShape[] = [
                'circle',
                'square',
                'star',
                'penta',
                'simple-circle',
                'emoji-pin',
                'emoji',
            ];
            const emojis = [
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
                '🇿🇦',
                '⛏️',
                '👨‍👩‍👧‍👦',
                '1️⃣',
                '👷🏽',
            ];
            const colors = [
                '#d63e2a',
                '#2563eb',
                '#16a34a',
                '#9333ea',
                '#0f172a',
                '#f8fafc',
                'orange',
                undefined,
            ];

            for (let i = 0; i < 650; i++) {
                const shape = shapes[Math.floor(rng() * shapes.length)];
                const icon = emojis[Math.floor(rng() * emojis.length)];
                const markerColor = colors[Math.floor(rng() * colors.length)];
                // Guarantee >512 unique keys by adding rotating corner badges as needed
                const badgeText = `B${i % 20}`;
                const { id, image } = atlas.getOrCreatePinSprite({
                    shape,
                    markerColor,
                    icon,
                    badges:
                        i % 2 === 0
                            ? [
                                  {
                                      badge: badgeText,
                                      backColor:
                                          i % 3 === 0 ? '#dc2626' : '#0284c7',
                                  },
                              ]
                            : undefined,
                });

                expect(id).toBe(
                    buildPinSpriteId({
                        shape,
                        markerColor,
                        icon,
                        badges:
                            i % 2 === 0
                                ? [
                                      {
                                          badge: badgeText,
                                          backColor:
                                              i % 3 === 0
                                                  ? '#dc2626'
                                                  : '#0284c7',
                                      },
                                  ]
                                : undefined,
                    }),
                );
                expect(Number.isFinite(image.width)).toBe(true);
                expect(Number.isFinite(image.height)).toBe(true);
                expect(image.width).toBeGreaterThan(0);
                expect(image.height).toBeGreaterThan(0);
                expect(image.data.length).toBe(image.width * image.height * 4);
            }

            expect(atlas.size).toBeLessThanOrEqual(MAX_SPRITES);
        });
    });
});

describe('emojiPinsFuzz — GPU Anchors & All 5 Emoji Input Channels', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('assigns bottom anchor to emoji-pin and center anchor to floating emoji in MarkerClusterGpuLayer and GeoJsonGpuLayer', async () => {
        const mockFactory = createMockMapLibreFactory();
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const containerEl = document.createElement('div');
        Object.defineProperty(containerEl, 'clientWidth', { value: 800 });
        Object.defineProperty(containerEl, 'clientHeight', { value: 600 });

        const { MapEngine } = await import('src/engine/mapEngine');
        const engine = new MapEngine({
            container: containerEl,
            center: geoLatLng(-26.51, 29.18),
            zoom: 12,
            mapFactory: mockFactory.mapFactory,
            pool,
        });
        const harness = mockFactory.getLatestHarness()!;

        const clusterLayer = new MarkerClusterGpuLayer(engine);
        clusterLayer.syncMarkers([
            {
                id: 'm-teardrop',
                location: geoLatLng(-26.51, 29.18),
                title: 'Factory',
                icon: {
                    shape: 'emoji-pin',
                    icon: '🏭',
                    markerColor: '#d63e2a',
                },
            },
            {
                id: 'm-floating',
                location: geoLatLng(-26.52, 29.19),
                title: 'Water',
                icon: { shape: 'emoji', icon: '💧' },
            },
        ]);

        const markerSrc = harness.sources.get('mv-markers') as {
            data?: {
                features?: Array<{
                    id?: string;
                    properties?: Record<string, unknown>;
                }>;
            };
        };
        const mFeatures = markerSrc?.data?.features ?? [];
        const fTeardrop = mFeatures.find((f) => f.id === 'm-teardrop');
        const fFloating = mFeatures.find((f) => f.id === 'm-floating');
        expect(fTeardrop?.properties?._mvAnchor).toBe('bottom');
        expect(fFloating?.properties?._mvAnchor).toBe('center');

        const gjLayer = new GeoJsonGpuLayer(engine);
        gjLayer.syncLayers([
            {
                layerId: 'gj-emoji',
                filePath: 'Layers/sites.geojson',
                geojson: {
                    type: 'FeatureCollection',
                    features: [
                        {
                            type: 'Feature',
                            geometry: {
                                type: 'Point',
                                coordinates: [29.18, -26.51],
                            },
                            properties: {
                                name: 'Graveyard',
                                'marker-emoji': '🪦',
                            },
                        },
                        {
                            type: 'Feature',
                            geometry: {
                                type: 'Point',
                                coordinates: [29.19, -26.52],
                            },
                            properties: {
                                name: 'Camera',
                                'marker-symbol': '📸',
                                'marker-shape': 'emoji',
                            },
                        },
                    ],
                },
            },
        ]);

        const gjPointSrc = harness.sources.get('mv-geo-points') as {
            data?: {
                features?: Array<{ properties?: Record<string, unknown> }>;
            };
        };
        const gjPts = gjPointSrc?.data?.features ?? [];
        expect(gjPts).toHaveLength(2);
        expect(gjPts[0].properties?._mvIconAnchor).toBe('bottom');
        expect(String(gjPts[0].properties?._mvShapeSpriteId ?? '')).toContain(
            'mv-shape:emoji-pin:',
        );
        expect(gjPts[1].properties?._mvIconAnchor).toBe('center');
        expect(String(gjPts[1].properties?._mvShapeSpriteId ?? '')).toContain(
            'mv-shape:emoji:',
        );

        gjLayer.dispose();
        clusterLayer.dispose();
        engine.destroy();
    });

    it('Channel 1 & 2: handles frontmatter emoji/marker-emoji props, inline emoji:<glyph>, leading-emoji labels, corner badges, and FileMarker.isSame()', async () => {
        const settings: PluginSettings = {
            ...DEFAULT_SETTINGS,
            displayRules: [
                {
                    query: '',
                    preset: true,
                    iconDetails: {
                        prefix: 'fas',
                        icon: 'fa-circle',
                        markerColor: 'blue',
                    },
                },
                {
                    query: 'tag:#hazard',
                    preset: false,
                    iconDetails: { markerColor: '#dc2626' },
                    badgeOptions: { badge: '!', backColor: '#000000' },
                },
            ],
        };

        const hotelFile = makeFile('Sites/Hotel.md');
        const body = [
            '- [🏨 Old Holiday Inn](geo:-26.505293,29.184568) #hazard Corner intersection',
            '- [Sampling Point](geo:-26.506,29.185) emoji:🏭 Stack upwind',
            '- [Multi A](geo:-26.507,29.186) emoji:🇿🇦 Site A [Multi B](geo:-26.508,29.187) emoji:💧 Site B',
        ].join('\n');

        obsidianTestState.allTags = ['#hazard'];
        const { app } = makeApp({
            frontmatter: {
                location: '-26.505,29.184',
                locations: 'all',
                emoji: '🪦',
                'marker-shape': 'emoji',
                'marker-color': '#16a34a',
            },
            fileContent: body,
        });

        const rulesCache = new DisplayRulesCache(app);
        rulesCache.build(settings.displayRules);
        const fakePlugin = {
            displayRulesCache: rulesCache,
            settings,
        } as unknown as MapViewPlugin;

        const layers = await buildAndAppendFileMarkers(
            [hotelFile],
            settings,
            app,
            fakePlugin,
        );
        expect(layers).toHaveLength(5);

        // Frontmatter marker respects explicit marker-shape: 'emoji', marker-color, and keeps rule corner badge!
        const fmMarker = layers[0];
        expect(fmMarker.emoji).toBe('🪦');
        expect(fmMarker.emojiShape).toBe('emoji');
        expect(fmMarker.icon?.icon).toBe('🪦');
        expect(fmMarker.icon?.shape).toBe('emoji');
        expect(fmMarker.icon?.markerColor).toBe('#16a34a');
        expect(fmMarker.badgeOptions).toEqual([
            { badge: '!', backColor: '#000000' },
        ]);

        // Inline marker 1: leading label emoji + inherits display-rule #hazard color and badge
        const hotelPin = layers[1];
        expect(hotelPin.emoji).toBe('🏨');
        expect(hotelPin.icon?.icon).toBe('🏨');
        expect(hotelPin.icon?.shape).toBe('emoji-pin');
        expect(hotelPin.icon?.markerColor).toBe('#dc2626');
        expect(hotelPin.badgeOptions).toEqual([
            { badge: '!', backColor: '#000000' },
        ]);
        expect(hotelPin.inlineNote).toBe('Corner intersection');

        // Inline marker 2: explicit emoji:🏭 token stripped cleanly from inlineNote
        const plantPin = layers[2];
        expect(plantPin.emoji).toBe('🏭');
        expect(plantPin.inlineNote).toBe('Stack upwind');
        expect(plantPin.inlineNote).not.toContain('emoji:');

        // Multi-pin line preserves isolated emojis without cross-bleeding
        expect(layers[3].emoji).toBe('🇿🇦');
        expect(layers[3].inlineNote).toBe('Site A');
        expect(layers[4].emoji).toBe('💧');
        expect(layers[4].inlineNote).toBe('Site B');

        const body2 = body;
        const { app: app2 } = makeApp({
            frontmatter: { locations: 'all' },
            fileContent: body2,
        });
        const disabledMarkers = await getMarkersFromFileContent(
            hotelFile,
            { ...settings, autoEmojiFromPinLabel: false },
            app2,
        );
        expect(disabledMarkers[0].emoji).toBeUndefined();
        expect(disabledMarkers[1].emoji).toBe('🏭');

        // FileMarker.isSame() detects emoji edits
        const clone = new FileMarker(hotelFile, fmMarker.location);
        clone.tags = [...fmMarker.tags];
        clone.emoji = fmMarker.emoji;
        clone.emojiSource = fmMarker.emojiSource;
        clone.emojiShape = fmMarker.emojiShape;
        clone.frontmatterMarkerColor = fmMarker.frontmatterMarkerColor;
        clone.runDisplayRules(fakePlugin);
        expect(fmMarker.isSame(clone)).toBe(true);
        clone.emoji = '🏥';
        expect(fmMarker.isSame(clone)).toBe(false);
    });

    it('Channel 2 & 5 round-trips: formatPinLine, parseInlinePinTail, replacePinInContent & PinDropController', async () => {
        const line = formatPinLine({
            lat: -26.512345,
            lng: 29.187654,
            label: 'Filter Plant',
            tags: ['#water'],
            emoji: '💧',
            note: 'Effluent outfall',
        });
        expect(line).toBe(
            '- [Filter Plant](geo:-26.512345,29.187654) #water emoji:💧 Effluent outfall',
        );
        expect(parseInlinePinTail(line, line.indexOf(')') + 1)).toEqual({
            tags: ['#water'],
            note: 'Effluent outfall',
            emoji: '💧',
        });

        const replaced = replacePinInContent(
            line,
            0,
            { lat: -26.512345, lng: 29.187654 },
            {
                lat: -26.512345,
                lng: 29.187654,
                label: 'Filter Plant',
                tags: ['#water'],
                emoji: '⚠️',
                note: 'Effluent outfall',
            },
        );
        expect(replaced?.updatedContent).toBe(
            '- [Filter Plant](geo:-26.512345,29.187654) #water emoji:⚠️ Effluent outfall',
        );

        // Adversarial inline emoji token is NOT stripped or treated as valid emoji
        const unsafeLine =
            '- [Probe](geo:-26.5,29.1) emoji:<script>alert(1)</script> Keep safe';
        const unsafeTail = parseInlinePinTail(
            unsafeLine,
            unsafeLine.indexOf(')') + 1,
        );
        expect(unsafeTail.emoji).toBeUndefined();

        // PinDropController preserves and updates emoji in mv-pindrop overlay and Markdown note
        const app = new App();
        const file = new TFile();
        file.path = 'Field/Recon.md';
        file.name = 'Recon.md';
        file.basename = 'Recon';
        file.extension = 'md';
        let noteBody = '- [Pump](geo:-26.51,29.18) #water Intake pipe';
        app.vault.process = vi.fn(
            async (_f: TFile, fn: (c: string) => string) => {
                noteBody = fn(noteBody);
                return noteBody;
            },
        );
        app.fileManager = {
            processFrontMatter: vi.fn(async () => {}),
        } as unknown as App['fileManager'];

        const setPinDropState = vi.fn();

        const attachDomHelpers = (target: HTMLDivElement): HTMLDivElement => {
            const ext = target as unknown as {
                createDiv: (cls: string) => HTMLDivElement;
                setCssProps: (props: Record<string, string>) => void;
                empty: () => void;
            };
            ext.createDiv = (cls: string) => {
                const el = attachDomHelpers(document.createElement('div'));
                el.className = cls;
                target.appendChild(el);
                return el;
            };
            ext.setCssProps = (props: Record<string, string>) => {
                for (const [k, v] of Object.entries(props)) {
                    target.style.setProperty(k, v);
                }
            };
            ext.empty = () => {
                target.replaceChildren();
            };
            return target;
        };

        const mockFactory = createMockMapLibreFactory();
        const { MapEngine } = await import('src/engine/mapEngine');
        const mapDiv = attachDomHelpers(document.createElement('div'));
        document.body.appendChild(mapDiv);
        Object.defineProperty(mapDiv, 'clientWidth', { value: 600 });
        Object.defineProperty(mapDiv, 'clientHeight', { value: 600 });
        const engine = new MapEngine({
            container: mapDiv,
            center: geoLatLng(-26.51, 29.18),
            zoom: 16,
            mapFactory: mockFactory.mapFactory,
            pool: new WebGLContextPool(),
        });

        const controller = new PinDropController(
            app,
            { layerCache: { layers: [] } } as unknown as MapViewPlugin,
            { ...DEFAULT_SETTINGS },
            {
                display: { mapDiv, engine, controls: {} },
                state: { lock: false },
                viewSettings: { showPinDropControls: true },
                setPinDropState,
            } as unknown as MapContainer,
        );

        const existing = new FileMarker(file, geoLatLng(-26.51, 29.18));
        existing.fileLine = 0;
        existing.extraName = 'Pump';
        existing.inlineNote = 'Intake pipe';
        existing.inlineTags = ['#water'];
        existing.emoji = '💧';

        controller.openExistingMarker(existing);
        flushSync();
        expect(setPinDropState).toHaveBeenLastCalledWith(
            expect.objectContaining({
                icon: expect.objectContaining({
                    shape: 'emoji-pin',
                    icon: '💧',
                }),
            }),
        );

        // Real Svelte PinDropSheet mounted inside mapDiv: tap 🏭 quick-field emoji chip
        const buttons = Array.from(mapDiv.querySelectorAll('button'));
        const factoryBtn =
            buttons.find(
                (b) => b.getAttribute('aria-label') === 'Use 🏭 pin emoji',
            ) ?? null;
        expect(factoryBtn).not.toBeNull();
        factoryBtn?.click();
        await Promise.resolve();
        await Promise.resolve();
        await new Promise((r) => setTimeout(r, 15));

        expect(setPinDropState).toHaveBeenLastCalledWith(
            expect.objectContaining({
                icon: expect.objectContaining({
                    shape: 'emoji-pin',
                    icon: '🏭',
                }),
            }),
        );
        expect(noteBody).toBe(
            '- [Pump](geo:-26.51,29.18) #water emoji:🏭 Intake pipe',
        );

        // Tap None to clear emoji cleanly from both GPU preview and Markdown note
        const noneBtn = mapDiv.querySelector(
            'button.mv-pin-emoji-none',
        ) as HTMLButtonElement | null;
        expect(noneBtn).not.toBeNull();
        noneBtn?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(noteBody).toBe('- [Pump](geo:-26.51,29.18) #water Intake pipe');

        const origEmpty = (HTMLElement.prototype as { empty?: () => void })
            .empty;
        (HTMLElement.prototype as { empty?: () => void }).empty = function (
            this: HTMLElement,
        ) {
            this.replaceChildren();
        };

        try {
            // Also mount real EditDisplayRuleDialog (Channel 4) and verify Emoji Picker + shape selection
            const dialogHost = document.createElement('div');
            document.body.appendChild(dialogHost);
            const onSaveRule = vi.fn();
            const ruleDialog = mount(EditDisplayRuleDialog, {
                target: dialogHost,
                props: {
                    close: vi.fn(),
                    displayRule: {
                        query: 'tag:#hotel',
                        preset: false,
                        iconDetails: {},
                    },
                    allRules: DEFAULT_SETTINGS.displayRules,
                    plugin: {
                        iconFactory: undefined,
                    } as unknown as MapViewPlugin,
                    app,
                    onSave: onSaveRule,
                },
            });
            flushSync();
            const pickerToggle = dialogHost.querySelector(
                'button.mv-emoji-picker-toggle',
            ) as HTMLButtonElement | null;
            expect(pickerToggle).not.toBeNull();
            pickerToggle?.click();
            flushSync();
            const hotelEmojiBtn =
                Array.from(
                    dialogHost.querySelectorAll('button.mv-rule-emoji-btn'),
                ).find(
                    (b) => b.getAttribute('aria-label') === 'Select emoji 🏨',
                ) ?? null;
            expect(hotelEmojiBtn).not.toBeNull();
            (hotelEmojiBtn as HTMLButtonElement | null)?.click();
            flushSync();
            // Verify shape selector includes 'emoji-pin' and 'emoji' options
            const shapeSelect = dialogHost.querySelector(
                'select.rule-select',
            ) as HTMLSelectElement | null;
            expect(shapeSelect?.value).toBe('emoji-pin');
            expect(
                Array.from(shapeSelect?.options ?? []).map((o) => o.value),
            ).toEqual(expect.arrayContaining(['emoji-pin', 'emoji']));
            const saveBtn = dialogHost.querySelector(
                'button.mod-cta',
            ) as HTMLButtonElement | null;
            saveBtn?.click();
            flushSync();
            expect(onSaveRule).toHaveBeenCalledWith(
                expect.objectContaining({
                    query: 'tag:#hotel',
                    iconDetails: expect.objectContaining({
                        icon: '🏨',
                        shape: 'emoji-pin',
                    }),
                }),
            );
            void unmount(ruleDialog);
            dialogHost.remove();
        } finally {
            (HTMLElement.prototype as { empty?: () => void }).empty = origEmpty;
        }

        expect(
            getIconFromOptions({
                shape: 'emoji-pin',
                icon: '💧',
                markerColor: '#ef4444',
            }).spriteSpec,
        ).toEqual({
            shape: 'emoji-pin',
            icon: '💧',
            markerColor: '#ef4444',
        });
        expect(
            sanitizeIconOptions({ shape: 'emoji', icon: '<b>x</b>' }).icon,
        ).toBeUndefined();

        controller.destroy();
        mapDiv.remove();
        engine.destroy();
    });

    it('Channel 3: resolves GeoJSON marker-emoji, marker-shape, legend entries & XSS-safe emoji legend swatches', () => {
        const layer = new GeoJsonLayer(makeFile('hazards.geojson'));
        layer.geojson = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.18, -26.51] },
                    properties: {
                        'legend-label': 'Cemetery',
                        'marker-emoji': '🪦',
                        'marker-color': '#7c3aed',
                    },
                },
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.19, -26.52] },
                    properties: {
                        'legend-label': 'Water Station',
                        'marker-symbol': '💧',
                        'marker-shape': 'emoji',
                    },
                },
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.2, -26.53] },
                    properties: {
                        'legend-label': 'XSS Attempt',
                        'marker-emoji': '<img src=x onerror=alert(1)>',
                        'marker-color': 'red; expression(alert(1))',
                    },
                },
            ],
        };

        const f0 = resolveFeatureStyle(layer.geojson.features[0]);
        expect(f0.markerShape).toBe('emoji-pin');
        expect(f0.markerSymbol).toBe('🪦');
        expect(f0.markerColor).toBe('#7c3aed');
        expect(
            resolveGeoJsonPointRenderSpec(geoLatLng(-26.51, 29.18), f0).pinSpec,
        ).toMatchObject({
            shape: 'emoji-pin',
            icon: '🪦',
            markerColor: '#7c3aed',
        });

        const f1 = resolveFeatureStyle(layer.geojson.features[1]);
        expect(f1.markerShape).toBe('emoji');
        expect(f1.markerSymbol).toBe('💧');
        expect(f1.hasExplicitMarkerColor).toBe(false);

        const f2 = resolveFeatureStyle(layer.geojson.features[2]);
        expect(f2.markerShape).toBe('pin');
        expect(f2.markerSymbol).toBe('');

        const legendEntries = buildCartographicLegendEntries([layer]);
        expect(legendEntries).toHaveLength(3);
        const cemeteryEntry = legendEntries.find((e) => e.label === 'Cemetery');
        const waterEntry = legendEntries.find(
            (e) => e.label === 'Water Station',
        );
        expect(cemeteryEntry?.markerShape).toBe('emoji-pin');
        expect(cemeteryEntry?.markerSymbol).toBe('🪦');
        expect(waterEntry?.markerShape).toBe('emoji');
        expect(waterEntry?.markerSymbol).toBe('💧');

        const svgPin = buildLegendEmojiPointSvg(
            'emoji-pin',
            cemeteryEntry!.markerColor,
            cemeteryEntry!.markerSymbol ?? '',
        );
        expect(svgPin).toContain('<svg');
        expect(svgPin).toContain('🪦');
        expect(svgPin).toContain('#7c3aed');

        const svgFloating = buildLegendEmojiPointSvg(
            'emoji',
            waterEntry!.markerColor,
            waterEntry!.markerSymbol ?? '',
            18,
            false,
        );
        expect(svgFloating).toContain('<svg');
        expect(svgFloating).toContain('💧');

        // XSS payloads injected into legend swatch builder are sanitized cleanly
        const svgSafe = buildLegendEmojiPointSvg(
            'emoji-pin',
            'url(javascript:alert(1))',
            '<script>alert(1)</script>',
        );
        expect(svgSafe).not.toContain('<script');
        expect(svgSafe).not.toContain('javascript:');
    });

    it('Round-2 hardening: display-rule icon precedence, frontmatter fallback, trailing punct, PinDrop label/frontmatter/IME, popup/label offsets, cluster donut default, legend dedup & EditDisplayRuleDialog inheritance', async () => {
        // 1. Display-rule precedence: matched rule WITH icon beats label emoji, while color-only rule lets label emoji apply, and explicit token/frontmatter wins over icon rules
        const settings: PluginSettings = {
            ...DEFAULT_SETTINGS,
            autoEmojiFromPinLabel: true,
            defaultEmojiPinStyle: 'emoji-pin',
            displayRules: [
                ...DEFAULT_SETTINGS.displayRules,
                {
                    query: 'tag:#trip',
                    preset: false,
                    iconDetails: {
                        prefix: 'fas',
                        icon: 'fa-hiking',
                        markerColor: 'green',
                    },
                },
                {
                    query: 'tag:#coloronly',
                    preset: false,
                    iconDetails: {
                        markerColor: '#ea580c',
                    },
                },
            ],
        };
        const noteMd = [
            '---',
            'locations: all',
            '---',
            '- [🏨 Lodge](geo:-26.51,29.18) #trip',
            '- [🏨 Lodge](geo:-26.52,29.19) #trip emoji:🏨',
            '- [💧 Spring](geo:-26.53,29.20) #coloronly',
        ].join('\n');
        const file = makeFile('Sites/Precedence.md');
        const { app } = makeApp({
            frontmatter: {
                locations: 'all',
                location: '-26.50,29.17',
                'marker-emoji': 'not-an-emoji',
                emoji: '🏭',
            },
            fileContent: noteMd,
        });
        const rulesCache = new DisplayRulesCache(app);
        rulesCache.build(settings.displayRules);
        const pluginMock = {
            settings,
            displayRulesCache: rulesCache,
            iconFactory: undefined,
        } as unknown as MapViewPlugin;

        const allMarkers = await buildAndAppendFileMarkers(
            [file],
            settings,
            app,
            pluginMock,
        );
        // Frontmatter marker fell back from invalid marker-emoji to valid emoji: '🏭', overriding default/icon rules
        const fm = allMarkers[0];
        expect(fm.emoji).toBe('🏭');
        expect(fm.emojiSource).toBe('frontmatter');
        expect(fm.icon?.icon).toBe('🏭');
        expect(fm.icon?.shape).toBe('emoji-pin');

        // Inline 1: label emoji '🏨' deferred to matched #trip display rule's explicit 'fa-hiking' icon
        const inlineRuleWins = allMarkers[1];
        expect(inlineRuleWins.emojiSource).toBe('label');
        expect(inlineRuleWins.icon?.icon).toBe('fa-hiking');
        expect(inlineRuleWins.icon?.markerColor).toBe('green');

        // Inline 2: explicit emoji:🏨 token overrides #trip display rule's explicit icon
        const inlineTokenWins = allMarkers[2];
        expect(inlineTokenWins.emojiSource).toBe('token');
        expect(inlineTokenWins.icon?.icon).toBe('🏨');
        expect(inlineTokenWins.icon?.shape).toBe('emoji-pin');

        // Inline 3: color-only rule #coloronly sets no icon, so label emoji '💧' applies with rule color '#ea580c'
        const inlineColorRule = allMarkers[3];
        expect(inlineColorRule.emojiSource).toBe('label');
        expect(inlineColorRule.icon?.icon).toBe('💧');
        expect(inlineColorRule.icon?.markerColor).toBe('#ea580c');

        // 2. parseInlinePinTail strips trailing punctuation on emoji:<glyph> cleanly
        for (const punct of [',', '.', ';', ')', ']']) {
            const parsed = parseInlinePinTail(
                `- [Site](geo:1,2) emoji:🏭${punct} downstream`,
                '- [Site](geo:1,2)'.length,
            );
            expect(parsed.emoji).toBe('🏭');
            expect(parsed.note).toBe('downstream');
        }

        // 3. PinDropController: editing note on a 'label'-emoji pin does NOT write sticky emoji: token,
        //    clicking None strips leading emoji from label permanently, and frontmatter markers edit via processFrontMatter
        let liveNote = '- [🏨 Old Holiday Inn](geo:-26.51,29.18) #hazard';
        const fmData: Record<string, unknown> = {
            location: '-26.50,29.17',
            'marker-emoji': '🪦',
            'marker-shape': 'emoji',
        };
        const dropFile = makeFile('DropTarget.md');
        const processFrontMatter = vi.fn(
            async (_f: TFile, cb: (fm: Record<string, unknown>) => void) => {
                cb(fmData);
            },
        );
        const dropApp = {
            vault: {
                read: vi.fn(async () => liveNote),
                process: vi.fn(
                    async (_f: TFile, cb: (content: string) => string) => {
                        liveNote = cb(liveNote);
                    },
                ),
            },
            fileManager: { processFrontMatter },
            metadataCache: {
                getFileCache: vi.fn(() => ({ frontmatter: fmData })),
            },
            workspace: {
                getActiveViewOfType: vi.fn(() => null),
                getActiveFile: vi.fn(() => null),
                getLeaf: vi.fn(() => ({ openFile: vi.fn() })),
            },
        } as unknown as App;
        const mapDiv = attachObsidianDomHelpers(document.createElement('div'));
        document.body.appendChild(mapDiv);
        mapDiv.getBoundingClientRect = () =>
            ({
                left: 0,
                top: 0,
                right: 800,
                bottom: 600,
                width: 800,
                height: 600,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            }) as DOMRect;
        const mockFactory = createMockMapLibreFactory();
        const engine = new (await import('src/engine/mapEngine')).MapEngine({
            container: mapDiv,
            id: 'r2-pindrop-sim',
            center: geoLatLng(-26.51, 29.18),
            zoom: 14,
            mapFactory: mockFactory.mapFactory,
            pool: new WebGLContextPool(),
        });
        const setPinDropState = vi.fn();
        const controller = new PinDropController(
            dropApp,
            { layerCache: { layers: [] } } as unknown as MapViewPlugin,
            { ...DEFAULT_SETTINGS, defaultEmojiPinStyle: 'emoji' },
            {
                display: { mapDiv, engine, controls: {} },
                state: { lock: false },
                viewSettings: { showPinDropControls: true },
                setPinDropState,
            } as unknown as MapContainer,
        );
        controller.attachToMap();

        // Open label-emoji marker
        const labelMarker = new FileMarker(dropFile, geoLatLng(-26.51, 29.18));
        labelMarker.fileLine = 0;
        labelMarker.extraName = '🏨 Old Holiday Inn';
        labelMarker.inlineTags = ['#hazard'];
        labelMarker.emoji = '🏨';
        labelMarker.emojiSource = 'label';
        labelMarker.icon = { shape: 'emoji', icon: '🏨' };

        controller.openExistingMarker(labelMarker);
        flushSync();
        // Ringless floating 'emoji' preview MUST NOT get forced #ef4444 markerColor
        const initialOverlay = setPinDropState.mock.calls.at(-1)?.[0];
        expect(initialOverlay.icon.shape).toBe('emoji');
        expect(initialOverlay.icon.markerColor).toBeUndefined();
        // Role="group" present on quick-emoji row
        expect(
            mapDiv.querySelector('.mv-pin-emoji-row')?.getAttribute('role'),
        ).toBe('group');

        // Symmetric center-anchored drag hitbox for floating 'emoji':
        // (1) point 16 px below center IS inside ±22 px hitbox -> drag starts & stops propagation
        const projected = engine.project(labelMarker.location);
        const insideBottomEv = new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
            pointerId: 101,
            clientX: projected.x,
            clientY: projected.y + 16,
        });
        mapDiv.dispatchEvent(insideBottomEv);
        expect(insideBottomEv.defaultPrevented).toBe(true);
        mapDiv.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                pointerType: 'mouse',
                pointerId: 101,
            }),
        );
        // (2) point 30 px above center is empty sky outside ±22 px -> does NOT intercept
        const outsideTopEv = new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
            pointerId: 102,
            clientX: projected.x,
            clientY: projected.y - 30,
        });
        mapDiv.dispatchEvent(outsideTopEv);
        expect(outsideTopEv.defaultPrevented).toBe(false);

        // Edit note only -> NO sticky emoji:🏨 token written!
        const noteInput = mapDiv.querySelector(
            'input.mv-pin-note-input',
        ) as HTMLInputElement;
        noteInput.value = 'Closed 2020';
        noteInput.dispatchEvent(new Event('input', { bubbles: true }));
        noteInput.dispatchEvent(new Event('blur', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 15));
        expect(liveNote).toBe(
            '- [🏨 Old Holiday Inn](geo:-26.51,29.18) #hazard Closed 2020',
        );
        expect(liveNote).not.toContain('emoji:');

        // Custom emoji IME composition: typing partial '👨' during compositionstart does NOT commit!
        const customInput = mapDiv.querySelector(
            'input.mv-pin-emoji-custom',
        ) as HTMLInputElement;
        customInput.dispatchEvent(
            new CompositionEvent('compositionstart', { bubbles: true }),
        );
        customInput.value = '👨';
        customInput.dispatchEvent(new Event('input', { bubbles: true }));
        customInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 10));
        expect(liveNote).not.toContain('emoji:👨');
        customInput.value = '👨‍👩‍👧‍👦';
        customInput.dispatchEvent(new Event('input', { bubbles: true }));
        customInput.dispatchEvent(
            new CompositionEvent('compositionend', { bubbles: true }),
        );
        customInput.dispatchEvent(new Event('change', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 15));
        expect(liveNote).toContain('emoji:👨‍👩‍👧‍👦');

        // Re-open as label-emoji and click None -> strips leading emoji from label so reload stays cleared!
        liveNote = '- [🏨 Old Holiday Inn](geo:-26.51,29.18) #hazard';
        controller.openExistingMarker(labelMarker);
        flushSync();
        const noneBtn = mapDiv.querySelector(
            'button.mv-pin-emoji-none',
        ) as HTMLButtonElement;
        noneBtn.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(liveNote).toBe('- [Old Holiday Inn](geo:-26.51,29.18) #hazard');
        const reloadedAfterNone = await getMarkersFromFileContent(
            dropFile,
            settings,
            dropApp,
        );
        expect(reloadedAfterNone[0].emoji).toBeUndefined();

        // Frontmatter marker open + emoji change via processFrontMatter preserves location & generic emoji key
        const fmPin = new FileMarker(dropFile, geoLatLng(-26.5, 29.17));
        fmPin.emoji = '🪦';
        fmPin.emojiSource = 'frontmatter';
        fmPin.emojiShape = 'emoji';
        fmPin.icon = { shape: 'emoji', icon: '🪦' };
        controller.openExistingMarker(fmPin);
        flushSync();
        const factoryChip = Array.from(mapDiv.querySelectorAll('button')).find(
            (b) => b.getAttribute('aria-label') === 'Use 🏭 pin emoji',
        );
        factoryChip?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(processFrontMatter).toHaveBeenCalled();
        expect(fmData['marker-emoji']).toBe('🏭');
        expect(fmData.location).toBe('-26.50,29.17');

        // Clicking Delete on frontmatter pin cleans location & marker-emoji while preserving markerColor/non-emoji shape
        fmData['marker-shape'] = 'square';
        fmData.markerColor = '#16a34a';
        const delBtn = mapDiv.querySelector(
            'button[aria-label="Delete pin"]',
        ) as HTMLButtonElement | null;
        delBtn?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(fmData.location).toBeUndefined();
        expect(fmData['marker-emoji']).toBeUndefined();
        expect(fmData['marker-shape']).toBe('square');
        expect(fmData.markerColor).toBe('#16a34a');

        // 4. GeoJSON 'pin' + emoji unifies to 'emoji-pin', and legend dedup collapses numbered symbols "1", "2"
        const gjLayer = new GeoJsonLayer(makeFile('unified.geojson'));
        gjLayer.geojson = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.18, -26.51] },
                    properties: {
                        'legend-label': 'Stations',
                        'marker-shape': 'pin',
                        'marker-symbol': '🏭',
                    },
                },
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.19, -26.52] },
                    properties: {
                        'legend-label': 'Waypoints',
                        'marker-shape': 'circle',
                        'marker-symbol': '1',
                    },
                },
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.2, -26.53] },
                    properties: {
                        'legend-label': 'Waypoints',
                        'marker-shape': 'circle',
                        'marker-symbol': '2',
                    },
                },
            ],
        };
        const unifiedStyle = resolveFeatureStyle(gjLayer.geojson.features[0]);
        expect(unifiedStyle.markerShape).toBe('emoji-pin');
        expect(unifiedStyle.markerSymbol).toBe('🏭');
        const dedupedLegend = buildCartographicLegendEntries([gjLayer]);
        expect(dedupedLegend).toHaveLength(2);
        const waypointsRow = dedupedLegend.find((e) => e.label === 'Waypoints');
        expect(waypointsRow?.count).toBe(2);

        // 5. MarkerClusterGpuLayer: semantic donut uses #d63e2a default for emoji-pin, and per-feature label offsets
        const clusterHarnessFactory = createMockMapLibreFactory();
        const clusterEngine = new (
            await import('src/engine/mapEngine')
        ).MapEngine({
            container: mapDiv,
            id: 'r2-cluster-sim',
            center: geoLatLng(-26.51, 29.18),
            zoom: 12,
            mapFactory: clusterHarnessFactory.mapFactory,
            pool: new WebGLContextPool(),
        });
        const clusterHarness = clusterHarnessFactory.getLatestHarness()!;
        const clusterGpu = new MarkerClusterGpuLayer(clusterEngine, {
            markerLabels: 'right',
        });
        clusterGpu.syncMarkers([
            {
                id: 'ep-default',
                location: geoLatLng(-26.51, 29.18),
                title: 'Red Pin',
                icon: { shape: 'emoji-pin', icon: '🏭' },
            },
            {
                id: 'ep-float',
                location: geoLatLng(-26.52, 29.19),
                title: 'Water',
                icon: { shape: 'emoji', icon: '💧' },
            },
        ]);
        expect(clusterGpu.getClusterPalette()).toContain('#d63e2a');
        const initialLabelOffset = clusterHarness.layers.get(
            GPU_LAYER_IDS.MARKERS_LABELS,
        )?.layout?.['icon-offset'];
        expect(Array.isArray(initialLabelOffset)).toBe(true);
        expect(JSON.stringify(initialLabelOffset)).toContain('[20,0]');
        expect(JSON.stringify(initialLabelOffset)).toContain('[20,-27]');
        expect(JSON.stringify(initialLabelOffset)).toContain('[24,-31]');
        expect(JSON.stringify(initialLabelOffset)).toContain('[22,-18]');
        clusterGpu.setMarkerLabelsMode('left');
        const leftLabelOffset = clusterHarness.layoutProps
            .get(GPU_LAYER_IDS.MARKERS_LABELS)
            ?.get('icon-offset');
        expect(JSON.stringify(leftLabelOffset)).toContain('[-20,0]');
        expect(JSON.stringify(leftLabelOffset)).toContain('[-20,-27]');
        expect(JSON.stringify(leftLabelOffset)).toContain('[-24,-31]');
        expect(JSON.stringify(leftLabelOffset)).toContain('[-22,-18]');
        const trackedFeatures =
            clusterEngine.getTrackedGeoJsonData(GPU_SOURCE_IDS.MARKERS)
                ?.features ?? [];
        expect(trackedFeatures[0]?.properties?._mvAnchor).toBe('bottom');
        expect(trackedFeatures[0]?.properties?._mvShape).toBe('emoji-pin');
        expect(trackedFeatures[1]?.properties?._mvAnchor).toBe('center');

        // 6. getIconFromOptions natural dimensions + transparent ringless emoji + popup bounds
        const floatIcon = getIconFromOptions({ shape: 'emoji', icon: '💧' });
        expect(floatIcon.color).toBe('transparent');
        const teardropIcon = getIconFromOptions({
            shape: 'emoji-pin',
            icon: '🏭',
        });
        expect(teardropIcon.color).toBe('#d63e2a');
        expect(resolvePinPopupAnchorBounds({ shape: 'emoji-pin' }).topPx).toBe(
            46,
        );
        expect(resolvePinPopupAnchorBounds({ shape: 'emoji' })).toEqual({
            topPx: 18,
            bottomPx: 18,
            halfWidthPx: 18,
        });
        const virtualPinAnchor = createMapVirtualAnchor(
            engine,
            geoLatLng(-26.51, 29.18),
            resolvePinPopupAnchorBounds({ shape: 'emoji-pin' }),
        );
        expect(virtualPinAnchor.getBoundingClientRect().height).toBe(46);

        // 7. EditDisplayRuleDialog + DisplayRuleLine + DisplayRules: ringless 'emoji' preview has NO blue ring,
        //    Default (inherit) deletes shape instead of writing '', and emoji pick does NOT overwrite explicit 'circle'
        const origEmpty = (HTMLElement.prototype as { empty?: () => void })
            .empty;
        (HTMLElement.prototype as { empty?: () => void }).empty = function (
            this: HTMLElement,
        ) {
            this.replaceChildren();
        };
        try {
            const dlgHost = document.createElement('div');
            document.body.appendChild(dlgHost);
            const savedRules: unknown[] = [];
            const dlg = mount(EditDisplayRuleDialog, {
                target: dlgHost,
                props: {
                    close: vi.fn(),
                    displayRule: {
                        query: 'tag:#water',
                        preset: false,
                        iconDetails: { icon: '💧', shape: 'emoji' },
                    },
                    allRules: DEFAULT_SETTINGS.displayRules,
                    plugin: {
                        iconFactory: undefined,
                    } as unknown as MapViewPlugin,
                    app,
                    onSave: (r: DisplayRule) => savedRules.push(r),
                },
            });
            flushSync();
            // Preview wrapper for ringless 'emoji' has transparent background (no defaultRule blue!)
            const previewEl = dlgHost.querySelector(
                '.icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(previewEl?.style.backgroundColor).toBe('transparent');

            // Switch shape to 'circle', pick an emoji -> keeps 'circle'!
            const selectEl = dlgHost.querySelector(
                'select.rule-select',
            ) as HTMLSelectElement;
            selectEl.value = 'circle';
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            flushSync();
            const toggleBtn = dlgHost.querySelector(
                'button.mv-emoji-picker-toggle',
            ) as HTMLButtonElement;
            toggleBtn.click();
            flushSync();
            const hotelBtn = Array.from(
                dlgHost.querySelectorAll('button.mv-rule-emoji-btn'),
            ).find((b) => b.getAttribute('aria-label') === 'Select emoji 🏨');
            (hotelBtn as HTMLButtonElement)?.click();
            flushSync();
            expect(selectEl.value).toBe('circle');

            // Switch to Default (inherit) ('') -> deletes shape on save!
            selectEl.value = '';
            selectEl.dispatchEvent(new Event('change', { bubbles: true }));
            flushSync();
            (
                dlgHost.querySelector('button.mod-cta') as HTMLButtonElement
            )?.click();
            flushSync();
            expect(
                (savedRules[0] as { iconDetails: Record<string, unknown> })
                    .iconDetails,
            ).not.toHaveProperty('shape');

            void unmount(dlg);
            dlgHost.remove();

            // DisplayRuleLine & DisplayRules ringless 'emoji' previews also omit defaultRule blue
            const lineHost = document.createElement('div');
            document.body.appendChild(lineHost);
            const lineCmp = mount(DisplayRuleLine, {
                target: lineHost,
                props: {
                    displayRule: {
                        query: 'tag:#water',
                        preset: false,
                        iconDetails: { icon: '💧', shape: 'emoji' },
                    },
                    allRules: DEFAULT_SETTINGS.displayRules,
                    plugin: {
                        iconFactory: undefined,
                        layerCache: { map: new Map() },
                    } as unknown as MapViewPlugin,
                    app,
                    doDelete: vi.fn(),
                    doMove: vi.fn(),
                },
            });
            flushSync();
            const linePreview = lineHost.querySelector(
                '.icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(linePreview?.style.backgroundColor).toBe('transparent');
            void unmount(lineCmp);
            lineHost.remove();

            // DisplayRules Rule Tester preview also respects ringless 'emoji'
            const testMarker = new FileMarker(file, geoLatLng(-26.5, 29.18));
            testMarker.tags = ['#water'];
            const rulesHost = document.createElement('div');
            document.body.appendChild(rulesHost);
            const rulesCmp = mount(DisplayRules, {
                target: rulesHost,
                props: {
                    close: vi.fn(),
                    app,
                    plugin: {
                        iconFactory: undefined,
                        layerCache: {
                            layers: new Set([testMarker]),
                            map: new Map([['w', testMarker]]),
                            findName: (n: string) =>
                                n === testMarker.name ? testMarker : null,
                        },
                    } as unknown as MapViewPlugin,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        displayRules: [
                            ...DEFAULT_SETTINGS.displayRules,
                            {
                                query: 'tag:#water',
                                preset: false,
                                iconDetails: { icon: '💧', shape: 'emoji' },
                            },
                        ],
                    },
                },
            });
            flushSync();
            const testerInput = rulesHost.querySelector(
                'input.input',
            ) as HTMLInputElement;
            testerInput.value = testMarker.name;
            testerInput.dispatchEvent(new Event('input', { bubbles: true }));
            flushSync();
            const testerPreview = rulesHost.querySelector(
                '.setting-item-control .icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(testerPreview?.style.backgroundColor).toBe('transparent');
            void unmount(rulesCmp);
            rulesHost.remove();
        } finally {
            (HTMLElement.prototype as { empty?: () => void }).empty = origEmpty;
        }

        clusterGpu.dispose();
        clusterEngine.destroy();
        controller.destroy();
        mapDiv.remove();
        engine.destroy();
    });

    it('Round-3 hardening: 1:1 preview/map/cluster color parity, non-destructive frontmatter edits, display-rule PinDrop precedence/drag/hitbox & inline invalid emoji hint', async () => {
        // 1. Preview vs Live Map vs PinDrop vs Cluster color parity
        const defaultBluePreset: DisplayRule = {
            query: '',
            preset: true,
            iconDetails: {
                prefix: 'fas',
                icon: 'fa-circle',
                markerColor: 'blue',
                opacity: 1.0,
            },
        };
        const customWaterBlueRule: DisplayRule = {
            query: 'tag:#water',
            preset: false,
            iconDetails: {
                icon: '💧',
                shape: 'emoji',
                markerColor: 'blue',
            },
        };
        const presetEmojiBlueRule: DisplayRule = {
            query: '',
            preset: true,
            iconDetails: {
                icon: '💧',
                shape: 'emoji',
                markerColor: 'blue',
            },
        };
        const presetEmojiPinBlueRule: DisplayRule = {
            query: '',
            preset: true,
            iconDetails: {
                icon: '🏭',
                shape: 'emoji-pin',
                markerColor: 'blue',
            },
        };

        // Custom rule { shape: 'emoji', markerColor: 'blue' } keeps blue in preview AND map
        const customPreviewOpts = resolveRulePreviewIconOptions(
            defaultBluePreset.iconDetails,
            customWaterBlueRule.iconDetails,
            false,
        );
        expect(customPreviewOpts.markerColor).toBe('blue');
        expect(getIconFromOptions(customPreviewOpts).color).toBe('#38aadd');

        // Preset rules with 'emoji' or 'emoji-pin' strip preset markerColor in BOTH preview and map
        const presetEmojiPreviewOpts = resolveRulePreviewIconOptions(
            presetEmojiBlueRule.iconDetails,
            presetEmojiBlueRule.iconDetails,
            true,
        );
        expect(presetEmojiPreviewOpts.markerColor).toBeUndefined();
        expect(getIconFromOptions(presetEmojiPreviewOpts).color).toBe(
            'transparent',
        );

        const presetPinPreviewOpts = resolveRulePreviewIconOptions(
            presetEmojiPinBlueRule.iconDetails,
            presetEmojiPinBlueRule.iconDetails,
            true,
        );
        expect(presetPinPreviewOpts.markerColor).toBeUndefined();
        expect(getIconFromOptions(presetPinPreviewOpts).color).toBe('#d63e2a');

        // Verify live FileMarker + DisplayRuleLine + EditDisplayRuleDialog + DisplayRules + MarkerClusterGpuLayer parity
        const { app } = makeApp({ frontmatter: {} });
        const customCache = new DisplayRulesCache(app);
        customCache.build([defaultBluePreset, customWaterBlueRule]);
        const waterMarker = new FileMarker(
            makeFile('Water.md'),
            geoLatLng(-26.51, 29.18),
        );
        waterMarker.tags = ['#water'];
        waterMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                displayRules: [defaultBluePreset, customWaterBlueRule],
            },
            displayRulesCache: customCache,
        } as unknown as MapViewPlugin);
        expect(waterMarker.icon?.shape).toBe('emoji');
        expect(waterMarker.icon?.markerColor).toBe('blue');

        const defaultPinNoteMarker = new FileMarker(
            makeFile('Factory.md'),
            geoLatLng(-26.52, 29.19),
        );
        defaultPinNoteMarker.emoji = '🏭';
        defaultPinNoteMarker.emojiSource = 'token';
        defaultPinNoteMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                defaultEmojiPinStyle: 'emoji-pin',
                displayRules: [defaultBluePreset, customWaterBlueRule],
            },
            displayRulesCache: customCache,
        } as unknown as MapViewPlugin);
        expect(defaultPinNoteMarker.icon?.shape).toBe('emoji-pin');
        expect(defaultPinNoteMarker.icon?.markerColor).toBeUndefined();
        expect(getIconFromOptions(defaultPinNoteMarker.icon!).color).toBe(
            '#d63e2a',
        );

        // Preset { shape: 'emoji', markerColor: 'blue' } on live FileMarker also strips blue -> transparent
        const presetEmojiCache = new DisplayRulesCache(app);
        presetEmojiCache.build([presetEmojiBlueRule]);
        const presetEmojiMarker = new FileMarker(
            makeFile('PresetEmoji.md'),
            geoLatLng(-26.53, 29.2),
        );
        presetEmojiMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                displayRules: [presetEmojiBlueRule],
            },
            displayRulesCache: presetEmojiCache,
        } as unknown as MapViewPlugin);
        expect(presetEmojiMarker.icon?.shape).toBe('emoji');
        expect(presetEmojiMarker.icon?.markerColor).toBeUndefined();

        // Semantic cluster palette receives #d63e2a for default emoji-pin and #38aadd for custom blue-ringed emoji
        const parityFactory = createMockMapLibreFactory();
        const parityMapDiv = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        document.body.appendChild(parityMapDiv);
        parityMapDiv.getBoundingClientRect = () =>
            ({
                left: 0,
                top: 0,
                right: 800,
                bottom: 600,
                width: 800,
                height: 600,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            }) as DOMRect;
        const { MapEngine } = await import('src/engine/mapEngine');
        const parityEngine = new MapEngine({
            container: parityMapDiv,
            id: 'r3-parity-sim',
            center: geoLatLng(-26.51, 29.18),
            zoom: 15,
            mapFactory: parityFactory.mapFactory,
            pool: new WebGLContextPool(),
        });
        const parityCluster = new MarkerClusterGpuLayer(parityEngine);
        parityCluster.syncMarkers([
            {
                id: 'r3-factory',
                location: defaultPinNoteMarker.location,
                title: 'Factory',
                icon: defaultPinNoteMarker.toPinSpriteSpec(),
            },
            {
                id: 'r3-water',
                location: waterMarker.location,
                title: 'Water',
                icon: waterMarker.toPinSpriteSpec(),
            },
        ]);
        expect(parityCluster.getClusterPalette()).toEqual(
            expect.arrayContaining(['#d63e2a', '#38aadd']),
        );

        // UI Rule Previews (DisplayRuleLine & EditDisplayRuleDialog & DisplayRules Rule Tester) match live map 1:1
        const origEmpty = (HTMLElement.prototype as { empty?: () => void })
            .empty;
        (HTMLElement.prototype as { empty?: () => void }).empty = function (
            this: HTMLElement,
        ) {
            this.replaceChildren();
        };
        try {
            const lineHost = document.createElement('div');
            document.body.appendChild(lineHost);
            const lineCmp = mount(DisplayRuleLine, {
                target: lineHost,
                props: {
                    displayRule: customWaterBlueRule,
                    allRules: [defaultBluePreset, customWaterBlueRule],
                    plugin: {
                        iconFactory: undefined,
                        layerCache: { map: new Map() },
                    } as unknown as MapViewPlugin,
                    app,
                    doDelete: vi.fn(),
                    doMove: vi.fn(),
                },
            });
            flushSync();
            const linePreviewEl = lineHost.querySelector(
                '.icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(linePreviewEl?.style.backgroundColor).toBe(
                'rgb(56, 170, 221)',
            );
            void unmount(lineCmp);
            lineHost.remove();

            const dlgHost = document.createElement('div');
            document.body.appendChild(dlgHost);
            const dlgCmp = mount(EditDisplayRuleDialog, {
                target: dlgHost,
                props: {
                    close: vi.fn(),
                    displayRule: customWaterBlueRule,
                    allRules: [defaultBluePreset, customWaterBlueRule],
                    plugin: {
                        iconFactory: undefined,
                    } as unknown as MapViewPlugin,
                    app,
                    onSave: vi.fn(),
                },
            });
            flushSync();
            const dlgPreviewEl = dlgHost.querySelector(
                '.icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(dlgPreviewEl?.style.backgroundColor).toBe(
                'rgb(56, 170, 221)',
            );
            void unmount(dlgCmp);
            dlgHost.remove();

            const rulesHost = document.createElement('div');
            document.body.appendChild(rulesHost);
            const rulesCmp = mount(DisplayRules, {
                target: rulesHost,
                props: {
                    close: vi.fn(),
                    app,
                    plugin: {
                        iconFactory: undefined,
                        layerCache: {
                            layers: new Set([waterMarker]),
                            map: new Map([['w', waterMarker]]),
                            findName: (n: string) =>
                                n === waterMarker.name ? waterMarker : null,
                        },
                    } as unknown as MapViewPlugin,
                    settings: {
                        ...DEFAULT_SETTINGS,
                        displayRules: [defaultBluePreset, customWaterBlueRule],
                    },
                },
            });
            flushSync();
            const testerInput = rulesHost.querySelector(
                'input.input',
            ) as HTMLInputElement;
            testerInput.value = waterMarker.name;
            testerInput.dispatchEvent(new Event('input', { bubbles: true }));
            flushSync();
            const testerPreviewEl = rulesHost.querySelector(
                '.setting-item-control .icon-preview .mv-pin-preview',
            ) as HTMLElement | null;
            expect(testerPreviewEl?.style.backgroundColor).toBe(
                'rgb(56, 170, 221)',
            );
            void unmount(rulesCmp);
            rulesHost.remove();
        } finally {
            (HTMLElement.prototype as { empty?: () => void }).empty = origEmpty;
        }

        // 2 & 3. PinDropController: frontmatter preservation + display-rule precedence + drag + tight hitbox + inline hint
        const tripRule: DisplayRule = {
            query: 'tag:#trip',
            preset: false,
            iconDetails: {
                prefix: 'fas',
                icon: 'fa-hiking',
                markerColor: 'green',
            },
        };
        const dropRulesCache = new DisplayRulesCache(app);
        dropRulesCache.build([
            defaultBluePreset,
            tripRule,
            customWaterBlueRule,
        ]);

        let liveNote = '- [🏨 Alpine Lodge](geo:-26.51,29.18) #trip';
        let fmState: Record<string, unknown> = {
            location: [-26.5, 29.17],
            emoji: '🪦',
            'marker-shape': 'emoji-pin',
            markerColor: '#16a34a',
        };
        const dropFile = makeFile('Sites/R3PinDrop.md');
        const dropApp = {
            vault: {
                read: vi.fn(async () => liveNote),
                process: vi.fn(
                    async (_f: TFile, cb: (content: string) => string) => {
                        liveNote = cb(liveNote);
                    },
                ),
            },
            fileManager: {
                processFrontMatter: vi.fn(
                    async (
                        _f: TFile,
                        cb: (fm: Record<string, unknown>) => void,
                    ) => {
                        cb(fmState);
                    },
                ),
            },
            metadataCache: {
                getFileCache: vi.fn(() => ({ frontmatter: fmState })),
            },
            workspace: {
                getActiveViewOfType: vi.fn(() => null),
                getActiveFile: vi.fn(() => null),
                getLeaf: vi.fn(() => ({ openFile: vi.fn() })),
            },
        } as unknown as App;

        const setPinDropState = vi.fn();
        const dropController = new PinDropController(
            dropApp,
            {
                layerCache: { layers: [] },
                displayRulesCache: dropRulesCache,
            } as unknown as MapViewPlugin,
            {
                ...DEFAULT_SETTINGS,
                defaultEmojiPinStyle: 'emoji-pin',
                displayRules: [
                    defaultBluePreset,
                    tripRule,
                    customWaterBlueRule,
                ],
            },
            {
                display: {
                    mapDiv: parityMapDiv,
                    engine: parityEngine,
                    controls: {},
                },
                state: { lock: false },
                viewSettings: { showPinDropControls: true },
                setPinDropState,
            } as unknown as MapContainer,
        );
        dropController.attachToMap();

        // 2a-c. Frontmatter array location & unrelated keys preservation
        const fmMarker = new FileMarker(dropFile, geoLatLng(-26.5, 29.17));
        fmMarker.emoji = '🪦';
        fmMarker.emojiSource = 'frontmatter';
        fmMarker.emojiShape = 'emoji-pin';
        fmMarker.frontmatterMarkerColor = '#16a34a';
        fmMarker.icon = {
            shape: 'emoji-pin',
            icon: '🪦',
            markerColor: '#16a34a',
        };
        dropController.openExistingMarker(fmMarker);
        flushSync();

        // Setting marker-emoji preserves [lat, lng] array AND pre-existing generic `emoji` key!
        const factoryChip = Array.from(
            parityMapDiv.querySelectorAll('button'),
        ).find((b) => b.getAttribute('aria-label') === 'Use 🏭 pin emoji');
        factoryChip?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(fmState['marker-emoji']).toBe('🏭');
        expect(fmState.emoji).toBe('🪦');
        expect(fmState.location).toEqual([-26.5, 29.17]);

        // Clicking "None" removes marker-emoji, valid-emoji `emoji`, and `marker-shape: emoji-pin`
        const noneBtn = parityMapDiv.querySelector(
            'button.mv-pin-emoji-none',
        ) as HTMLButtonElement;
        noneBtn.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(fmState['marker-emoji']).toBeUndefined();
        expect(fmState.emoji).toBeUndefined();
        expect(fmState['marker-shape']).toBeUndefined();
        expect(fmState.location).toEqual([-26.5, 29.17]);

        // Clicking "None" preserves non-emoji `emoji` text AND non-emoji `marker-shape: square`
        fmState = {
            location: [-26.5, 29.17],
            'marker-emoji': '🏭',
            emoji: 'custom-non-emoji-flag',
            'marker-shape': 'square',
            markerShape: 'emoji',
        };
        dropController.openExistingMarker(fmMarker);
        flushSync();
        (
            parityMapDiv.querySelector(
                'button.mv-pin-emoji-none',
            ) as HTMLButtonElement
        ).click();
        await new Promise((r) => setTimeout(r, 15));
        expect(fmState['marker-emoji']).toBeUndefined();
        expect(fmState.emoji).toBe('custom-non-emoji-flag');
        expect(fmState['marker-shape']).toBe('square');
        expect(fmState.markerShape).toBeUndefined();

        // 2d. Deleting frontmatter pin preserves markerColor, generic `emoji`, and non-emoji `marker-shape`
        fmState = {
            location: '-26.50,29.17',
            'marker-emoji': '🏭',
            emoji: '🪦',
            'marker-shape': 'square',
            markerShape: 'emoji-pin',
            'marker-color': '#dc2626',
            markerColor: '#16a34a',
        };
        dropController.openExistingMarker(fmMarker);
        flushSync();
        (
            parityMapDiv.querySelector(
                'button[aria-label="Delete pin"]',
            ) as HTMLButtonElement
        ).click();
        await new Promise((r) => setTimeout(r, 15));
        expect(fmState.location).toBeUndefined();
        expect(fmState['marker-emoji']).toBeUndefined();
        expect(fmState.emoji).toBe('🪦');
        expect(fmState['marker-shape']).toBe('square');
        expect(fmState.markerShape).toBeUndefined();
        expect(fmState['marker-color']).toBe('#dc2626');
        expect(fmState.markerColor).toBe('#16a34a');

        // 3a. openExistingMarker respects display-rule precedence over 'label' emoji
        const lodgeMarker = new FileMarker(dropFile, geoLatLng(-26.51, 29.18));
        lodgeMarker.fileLine = 0;
        lodgeMarker.extraName = '🏨 Alpine Lodge';
        lodgeMarker.inlineTags = ['#trip'];
        lodgeMarker.emoji = '🏨';
        lodgeMarker.emojiSource = 'label';
        lodgeMarker.tags = ['#trip'];
        lodgeMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                displayRules: [
                    defaultBluePreset,
                    tripRule,
                    customWaterBlueRule,
                ],
            },
            displayRulesCache: dropRulesCache,
        } as unknown as MapViewPlugin);
        expect(lodgeMarker.icon?.icon).toBe('fa-hiking');
        dropController.openExistingMarker(lodgeMarker);
        flushSync();
        expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon).toMatchObject({
            icon: 'fa-hiking',
            markerColor: 'green',
        });
        expect(
            parityMapDiv
                .querySelector('button.mv-pin-emoji-none')
                ?.classList.contains('is-active'),
        ).toBe(true);

        // Editing note only does NOT write sticky emoji: token
        const noteField = parityMapDiv.querySelector(
            'input.mv-pin-note-input',
        ) as HTMLInputElement;
        noteField.value = 'Trailhead';
        noteField.dispatchEvent(new Event('input', { bubbles: true }));
        noteField.dispatchEvent(new Event('blur', { bubbles: true }));
        await new Promise((r) => setTimeout(r, 15));
        expect(liveNote).toBe(
            '- [🏨 Alpine Lodge](geo:-26.51,29.18) #trip Trailhead',
        );

        // Picking a chip promotes to emojiSource='token' and writes emoji:🔥
        const fireChip = Array.from(
            parityMapDiv.querySelectorAll('button'),
        ).find((b) => b.getAttribute('aria-label') === 'Use 🔥 pin emoji');
        fireChip?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(liveNote).toContain('emoji:🔥');

        // 3b. Display-rule emoji pin preserves actual emoji overlay when opened/dragged
        dropController.openExistingMarker(waterMarker);
        flushSync();
        const waterOverlay = setPinDropState.mock.calls.at(-1)?.[0];
        expect(waterOverlay.icon).toMatchObject({
            shape: 'emoji',
            icon: '💧',
            markerColor: 'blue',
        });

        // 3c. PinDrop overlay on saved default emoji-pin stays #d63e2a (no red -> blue jump!)
        // AND opening a non-emoji preset-blue marker and tapping 🏭 renders #d63e2a (not blue!)
        dropController.openExistingMarker(defaultPinNoteMarker);
        flushSync();
        expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon).toMatchObject({
            shape: 'emoji-pin',
            icon: '🏭',
            markerColor: '#d63e2a',
        });

        const plainPresetMarker = new FileMarker(
            dropFile,
            geoLatLng(-26.54, 29.21),
        );
        plainPresetMarker.fileLine = 0;
        plainPresetMarker.extraName = 'Plain Stop';
        plainPresetMarker.tags = [];
        plainPresetMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                displayRules: [defaultBluePreset, customWaterBlueRule],
            },
            displayRulesCache: dropRulesCache,
        } as unknown as MapViewPlugin);
        expect(plainPresetMarker.icon?.markerColor).toBe('blue');
        dropController.openExistingMarker(plainPresetMarker);
        flushSync();
        const plainFactoryChip = Array.from(
            parityMapDiv.querySelectorAll('button'),
        ).find((b) => b.getAttribute('aria-label') === 'Use 🏭 pin emoji');
        plainFactoryChip?.click();
        await new Promise((r) => setTimeout(r, 15));
        expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon).toMatchObject({
            shape: 'emoji-pin',
            icon: '🏭',
            markerColor: '#d63e2a',
        });
        dropController.openExistingMarker(defaultPinNoteMarker);
        flushSync();

        // Tightened 'emoji-pin' drag hitbox (±20 px horizontal, 48 px above tip, 10 px below tip)
        const epPx = parityEngine.project(defaultPinNoteMarker.location);
        const epInside = new PointerEvent('pointerdown', {
            bubbles: true,
            cancelable: true,
            button: 0,
            pointerType: 'mouse',
            pointerId: 201,
            clientX: epPx.x + 19,
            clientY: epPx.y - 46,
        });
        parityMapDiv.dispatchEvent(epInside);
        expect(epInside.defaultPrevented).toBe(true);
        parityMapDiv.dispatchEvent(
            new PointerEvent('pointerup', {
                bubbles: true,
                pointerType: 'mouse',
                pointerId: 201,
            }),
        );
        for (const [dx, dy] of [
            [22, -18],
            [0, 12],
            [0, -50],
        ]) {
            const epMiss = new PointerEvent('pointerdown', {
                bubbles: true,
                cancelable: true,
                button: 0,
                pointerType: 'mouse',
                pointerId: 202,
                clientX: epPx.x + dx,
                clientY: epPx.y + dy,
            });
            parityMapDiv.dispatchEvent(epMiss);
            expect(epMiss.defaultPrevented).toBe(false);
        }

        // 3d. PinDropSheet custom emoji input shows accessible inline hint (role="status") on invalid commit and clears on valid input
        const customEmojiField = parityMapDiv.querySelector(
            'input.mv-pin-emoji-custom',
        ) as HTMLInputElement;
        customEmojiField.value = 'not-emoji';
        customEmojiField.dispatchEvent(new Event('input', { bubbles: true }));
        customEmojiField.dispatchEvent(new Event('change', { bubbles: true }));
        flushSync();
        const statusHint = parityMapDiv.querySelector(
            '.mv-pin-emoji-error[role="status"]',
        );
        expect(statusHint?.textContent).toMatch(/valid emoji/i);
        expect(customEmojiField.getAttribute('aria-invalid')).toBe('true');

        customEmojiField.value = '📸';
        customEmojiField.dispatchEvent(new Event('input', { bubbles: true }));
        flushSync();
        expect(
            parityMapDiv.querySelector('.mv-pin-emoji-error[role="status"]'),
        ).toBeNull();
        customEmojiField.dispatchEvent(new Event('change', { bubbles: true }));
        flushSync();
        expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon?.icon).toBe('📸');

        // 3e. Clearing a label-derived emoji directly in the label <input> resets mv-pindrop overlay to non-emoji fallback
        liveNote = '- [🏨 Alpine Lodge](geo:-26.510000,29.180000)';
        const labelOnlyFile = new TFile();
        labelOnlyFile.path = 'label-clear-inline.md';
        labelOnlyFile.name = 'label-clear-inline.md';
        labelOnlyFile.basename = 'label-clear-inline';
        const labelEmojiMarker = new FileMarker(
            labelOnlyFile,
            geoLatLng(-26.51, 29.18),
        );
        labelEmojiMarker.fileLine = 0;
        labelEmojiMarker.extraName = '🏨 Alpine Lodge';
        labelEmojiMarker.emoji = '🏨';
        labelEmojiMarker.emojiSource = 'label';
        labelEmojiMarker.icon = { shape: 'emoji-pin', icon: '🏨' };

        setPinDropState.mockClear();
        dropController.openExistingMarker(labelEmojiMarker);
        flushSync();
        expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon?.icon).toBe('🏨');

        const labelInputEl = parityMapDiv.querySelector(
            'input.mv-pin-label-input',
        ) as HTMLInputElement;
        labelInputEl.value = 'Alpine Lodge';
        labelInputEl.dispatchEvent(new Event('input', { bubbles: true }));
        labelInputEl.dispatchEvent(new Event('blur', { bubbles: true }));
        flushSync();
        await new Promise((r) => setTimeout(r, 15));

        const clearedOverlaySpec = setPinDropState.mock.calls.at(-1)?.[0]?.icon;
        expect(clearedOverlaySpec?.icon).not.toBe('🏨');
        expect(clearedOverlaySpec?.shape).not.toBe('emoji-pin');
        expect(liveNote).toBe('- [Alpine Lodge](geo:-26.51,29.18)');

        // 3f. Same label-input clear when an explicit color-only Display Rule applies restores the rule-colored circle fallback
        liveNote = '- [🏨 Heritage Hotel](geo:-26.510000,29.180000) #heritage';
        const heritageColorRule: DisplayRule = {
            query: 'tag:#heritage',
            iconDetails: { markerColor: 'purple' },
            preset: false,
        };
        dropRulesCache.build([
            defaultBluePreset,
            tripRule,
            customWaterBlueRule,
            heritageColorRule,
        ]);
        const ruledLabelMarker = new FileMarker(
            labelOnlyFile,
            geoLatLng(-26.51, 29.18),
        );
        ruledLabelMarker.fileLine = 0;
        ruledLabelMarker.extraName = '🏨 Heritage Hotel';
        ruledLabelMarker.inlineTags = ['#heritage'];
        ruledLabelMarker.tags = ['#heritage'];
        ruledLabelMarker.emoji = '🏨';
        ruledLabelMarker.emojiSource = 'label';
        ruledLabelMarker.runDisplayRules({
            settings: {
                ...DEFAULT_SETTINGS,
                displayRules: [
                    defaultBluePreset,
                    tripRule,
                    customWaterBlueRule,
                    heritageColorRule,
                ],
            },
            displayRulesCache: dropRulesCache,
        } as unknown as MapViewPlugin);
        expect(ruledLabelMarker.icon).toMatchObject({
            shape: 'emoji-pin',
            icon: '🏨',
            markerColor: 'purple',
        });

        try {
            setPinDropState.mockClear();
            dropController.openExistingMarker(ruledLabelMarker);
            flushSync();
            expect(setPinDropState.mock.calls.at(-1)?.[0]?.icon).toMatchObject({
                shape: 'emoji-pin',
                icon: '🏨',
                markerColor: 'purple',
            });

            const ruledLabelInput = parityMapDiv.querySelector(
                'input.mv-pin-label-input',
            ) as HTMLInputElement;
            ruledLabelInput.value = 'Heritage Hotel';
            ruledLabelInput.dispatchEvent(
                new Event('input', { bubbles: true }),
            );
            ruledLabelInput.dispatchEvent(new Event('blur', { bubbles: true }));
            flushSync();
            await new Promise((r) => setTimeout(r, 15));

            const ruledFallbackSpec =
                setPinDropState.mock.calls.at(-1)?.[0]?.icon;
            expect(ruledFallbackSpec?.shape).toBe('circle');
            expect(ruledFallbackSpec?.icon).toBe('lucide:map-pin');
            expect(ruledFallbackSpec?.markerColor).toBe('purple');
            expect(liveNote).toBe(
                '- [Heritage Hotel](geo:-26.51,29.18) #heritage',
            );
        } finally {
            dropRulesCache.build([
                defaultBluePreset,
                tripRule,
                customWaterBlueRule,
            ]);
        }

        dropController.destroy();
        parityCluster.dispose();
        parityEngine.destroy();
        parityMapDiv.remove();
    });
});
