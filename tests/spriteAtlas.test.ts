import {
    FA_TO_LUCIDE,
    mapFaToLucide,
    resolveIconGlyph,
} from 'src/icons/faToLucide';
import {
    buildClusterSpriteId,
    buildLabelSpriteId,
    buildPatternSpriteId,
    buildPinSpriteId,
    buildShapeSpriteId,
    FRAME_PROTECTION_MAX_MS,
    type GeoJsonShapeKind,
    type HatchPatternKind,
    MAX_CLUSTER_SPRITES,
    MAX_SPRITES,
    resolveMarkerColor,
    SDF_SPRITE_IDS,
    SpriteAtlas,
    type SpriteMapLike,
} from 'src/icons/spriteAtlas';
import { drawSvgElementToCanvas2d } from 'src/icons/svgToCanvas2d';
import { describe, expect, it, vi } from 'vitest';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Create a rich mock CanvasRenderingContext2D that records draw operations and
 * returns a synthetic RGBA pixel buffer from `getImageData`.
 */
function createMockCanvas2dContext(options?: { fillMaskOnDraw?: boolean }) {
    const calls: string[] = [];
    const fillTexts: string[] = [];
    const strokeStyles: string[] = [];
    const fillStyles: string[] = [];
    let drewShape = false;

    const ctx = {
        globalAlpha: 1,
        lineWidth: 1,
        lineCap: 'butt' as CanvasLineCap,
        lineJoin: 'miter' as CanvasLineJoin,
        font: '',
        textAlign: 'start' as CanvasTextAlign,
        textBaseline: 'alphabetic' as CanvasTextBaseline,
        _fillStyle: '',
        _strokeStyle: '',
        get fillStyle() {
            return this._fillStyle;
        },
        set fillStyle(val: string) {
            this._fillStyle = val;
            fillStyles.push(String(val));
        },
        get strokeStyle() {
            return this._strokeStyle;
        },
        set strokeStyle(val: string) {
            this._strokeStyle = val;
            strokeStyles.push(String(val));
        },
        save: vi.fn(() => calls.push('save')),
        restore: vi.fn(() => calls.push('restore')),
        translate: vi.fn(() => calls.push('translate')),
        scale: vi.fn(() => calls.push('scale')),
        rotate: vi.fn(() => calls.push('rotate')),
        beginPath: vi.fn(() => calls.push('beginPath')),
        closePath: vi.fn(() => calls.push('closePath')),
        moveTo: vi.fn(() => calls.push('moveTo')),
        lineTo: vi.fn(() => calls.push('lineTo')),
        bezierCurveTo: vi.fn(() => calls.push('bezierCurveTo')),
        quadraticCurveTo: vi.fn(() => calls.push('quadraticCurveTo')),
        arc: vi.fn(() => calls.push('arc')),
        ellipse: vi.fn(() => calls.push('ellipse')),
        rect: vi.fn(() => calls.push('rect')),
        fill: vi.fn(() => {
            drewShape = true;
            calls.push('fill');
        }),
        stroke: vi.fn(() => {
            drewShape = true;
            calls.push('stroke');
        }),
        fillText: vi.fn((text: string) => {
            fillTexts.push(String(text));
            calls.push('fillText');
        }),
        measureText: vi.fn((text: string) => ({
            width: String(text).length * 7,
        })),
        getImageData: vi.fn((_x: number, _y: number, w: number, h: number) => {
            const data = new Uint8ClampedArray(w * h * 4);
            if (options?.fillMaskOnDraw && drewShape) {
                // Paint a centered opaque disc inside the backing pixel buffer so SDF math is genuinely exercised
                const cx = w / 2;
                const cy = h / 2;
                const r = Math.min(w, h) * 0.28;
                for (let py = 0; py < h; py++) {
                    for (let px = 0; px < w; px++) {
                        const dist = Math.hypot(px - cx, py - cy);
                        if (dist <= r) {
                            const idx = (py * w + px) * 4;
                            data[idx] = 255;
                            data[idx + 1] = 255;
                            data[idx + 2] = 255;
                            data[idx + 3] = 255;
                        }
                    }
                }
            }
            return { width: w, height: h, data };
        }),
    };

    return { ctx, calls, fillTexts, strokeStyles, fillStyles };
}

/**
 * Helper to install a Canvas2D mock on `HTMLCanvasElement.prototype` for a callback scope.
 */
function withMockCanvas<T>(
    factory: () => ReturnType<typeof createMockCanvas2dContext>,
    fn: (lastCreated: () => ReturnType<typeof createMockCanvas2dContext>) => T,
): T {
    const origGetContext = HTMLCanvasElement.prototype.getContext;
    const origToDataURL = HTMLCanvasElement.prototype.toDataURL;
    let latest = factory();

    HTMLCanvasElement.prototype.getContext = vi.fn(() => {
        latest = factory();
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

/**
 * Build a minimal mock MapLibre `SpriteMapLike` tracking registered images and `styleimagemissing` listeners.
 */
function createMockMap() {
    const images = new Map<
        string,
        {
            image: { width: number; height: number; data: Uint8ClampedArray };
            options?: { pixelRatio?: number; sdf?: boolean };
        }
    >();
    const listeners = new Set<(event: unknown) => void>();

    const map: SpriteMapLike & {
        images: typeof images;
        emitMissing: (id: string) => void;
    } = {
        images,
        hasImage: vi.fn((id: string) => images.has(id)),
        addImage: vi.fn((id, image, options) => {
            images.set(id, { image, options });
        }),
        removeImage: vi.fn((id: string) => {
            images.delete(id);
        }),
        on: vi.fn((_type, listener) => {
            listeners.add(listener);
        }),
        off: vi.fn((_type, listener) => {
            listeners.delete(listener);
        }),
        emitMissing(id: string) {
            for (const fn of listeners) {
                fn({ id });
            }
        },
    };
    return map;
}

/**
 * Helper to construct a real SVGElement tree in JSDOM.
 */
function makeSvg(
    markupInner: string,
    attrs: Record<string, string> = {},
): SVGElement {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', attrs.viewBox ?? '0 0 24 24');
    svg.setAttribute('stroke', attrs.stroke ?? 'currentColor');
    svg.setAttribute('fill', attrs.fill ?? 'none');
    svg.setAttribute('stroke-width', attrs['stroke-width'] ?? '2');
    for (const [k, v] of Object.entries(attrs)) {
        svg.setAttribute(k, v);
    }
    svg.innerHTML = markupInner;
    return svg;
}

describe('faToLucide', () => {
    it('contains at least 180 Font Awesome -> Lucide mappings covering all default and Anton vault icons', () => {
        expect(Object.keys(FA_TO_LUCIDE).length).toBeGreaterThanOrEqual(180);

        const requiredMappings: Record<string, string> = {
            'fa-industry': 'factory',
            'fa-fire': 'flame',
            'fa-camera': 'camera',
            'fa-car': 'car',
            'fa-tint': 'droplet',
            'fa-droplet': 'droplet',
            'fa-gas-pump': 'fuel',
            'fa-hiking': 'footprints',
            'fa-paw': 'paw-print',
            'fa-road': 'route',
            'fa-star': 'star',
            'fa-map-pin': 'map-pin',
            'fa-location-dot': 'map-pin',
            'fa-circle': 'circle',
            'fa-search': 'search',
            'fa-flag': 'flag',
            'fa-up-down-left-right': 'move',
            'fa-radiation': 'radiation',
            'fa-biohazard': 'biohazard',
            'fa-triangle-exclamation': 'alert-triangle',
            'fa-exclamation-triangle': 'alert-triangle',
            'fa-tower-broadcast': 'radio-tower',
            'fa-satellite': 'satellite',
            'fa-hard-hat': 'hard-hat',
            'fa-helmet-safety': 'hard-hat',
            'fa-person-digging': 'shovel',
            'fa-recycle': 'recycle',
            'fa-smog': 'cloud-fog',
            'fa-wave-square': 'audio-waveform',
        };

        for (const [fa, expectedLucide] of Object.entries(requiredMappings)) {
            expect(mapFaToLucide(fa)).toBe(expectedLucide);
            expect(resolveIconGlyph(fa, 'fas')).toEqual({
                kind: 'lucide',
                name: expectedLucide,
            });
        }
    });

    it('classifies direct Lucide names, lucide: prefix, bare FA names, emojis, numbers, and empty values', () => {
        expect(resolveIconGlyph('factory')).toEqual({
            kind: 'lucide',
            name: 'factory',
        });
        expect(resolveIconGlyph('paw-print')).toEqual({
            kind: 'lucide',
            name: 'paw-print',
        });
        expect(resolveIconGlyph('lucide:compass')).toEqual({
            kind: 'lucide',
            name: 'compass',
        });
        expect(resolveIconGlyph('industry', 'fas')).toEqual({
            kind: 'lucide',
            name: 'factory',
        });

        // Optional Obsidian lookup probe resolves short/custom Lucide slugs
        const fakeSvg = makeSvg('<circle cx="12" cy="12" r="8"/>');
        expect(
            resolveIconGlyph('tv', undefined, (name) =>
                name === 'tv' ? fakeSvg : null,
            ),
        ).toEqual({ kind: 'lucide', name: 'tv' });

        // Emojis & pictographs
        expect(resolveIconGlyph('🏭')).toEqual({ kind: 'emoji', emoji: '🏭' });
        expect(resolveIconGlyph('🔥')).toEqual({ kind: 'emoji', emoji: '🔥' });
        expect(resolveIconGlyph('🇿🇦')).toEqual({
            kind: 'emoji',
            emoji: '🇿🇦',
        });

        // Numbers & short 1-3 character labels
        expect(resolveIconGlyph('1')).toEqual({ kind: 'text', text: '1' });
        expect(resolveIconGlyph('42')).toEqual({ kind: 'text', text: '42' });
        expect(resolveIconGlyph('A')).toEqual({ kind: 'text', text: 'A' });
        expect(resolveIconGlyph('HQ')).toEqual({ kind: 'text', text: 'HQ' });
        expect(resolveIconGlyph('S1')).toEqual({ kind: 'text', text: 'S1' });

        // Blank / undefined
        expect(resolveIconGlyph('')).toEqual({ kind: 'none' });
        expect(resolveIconGlyph('   ')).toEqual({ kind: 'none' });
        expect(resolveIconGlyph(undefined)).toEqual({ kind: 'none' });
    });
});

describe('svgToCanvas2d', () => {
    it('draws path, circle, ellipse, rect, line, polyline, polygon, and nested groups cleanly without Path2D', () => {
        const origPath2D = (globalThis as { Path2D?: unknown }).Path2D;
        // Force the pure Canvas2D fallback path parser so every command is exercised in JSDOM
        (globalThis as { Path2D?: unknown }).Path2D = undefined;

        try {
            const { ctx, calls, strokeStyles, fillStyles } =
                createMockCanvas2dContext();
            const svg = makeSvg(`
                <g transform="translate(1, 2) rotate(15, 12, 12) scale(0.9)" opacity="0.8">
                    <path d="M2 12 L10 4 H16 V10 C18 10 20 12 20 14 S18 18 16 18 Q12 22 8 18 T4 14 A3 3 0 0 1 2 12 Z" />
                    <circle cx="12" cy="12" r="4" fill="currentColor" />
                    <ellipse cx="12" cy="12" rx="6" ry="3" />
                    <rect x="3" y="4" width="18" height="14" rx="2" ry="2" />
                    <line x1="2" y1="2" x2="22" y2="22" />
                    <polyline points="2,20 8,14 14,18 22,10" />
                    <polygon points="12,2 20,20 4,20" fill="#ff0000" />
                    <title>Ignored metadata</title>
                </g>
            `);

            const drew = drawSvgElementToCanvas2d(
                ctx as unknown as CanvasRenderingContext2D,
                svg,
                4,
                4,
                16,
                16,
                '#ffffff',
                '#facc15',
                1.2,
            );

            expect(drew).toBe(true);
            expect(calls).toContain('moveTo');
            expect(calls).toContain('lineTo');
            expect(calls).toContain('bezierCurveTo');
            expect(calls).toContain('quadraticCurveTo');
            expect(calls).toContain('arc');
            expect(calls).toContain('ellipse');
            expect(calls).toContain('closePath');
            expect(calls).toContain('stroke');
            expect(calls).toContain('fill');
            expect(strokeStyles).toContain('#ffffff');
            expect(fillStyles).toContain('#facc15');
            expect(fillStyles).toContain('#ff0000');
        } finally {
            (globalThis as { Path2D?: unknown }).Path2D = origPath2D;
        }
    });

    it('uses Path2D directly when available in browser/WKWebView', () => {
        const origPath2D = (globalThis as { Path2D?: unknown }).Path2D;
        const path2dCtorSpy = vi.fn();
        class FakePath2D {
            d: string;
            constructor(d: string) {
                this.d = d;
                path2dCtorSpy(d);
            }
        }
        (globalThis as { Path2D?: unknown }).Path2D = FakePath2D;

        try {
            const { ctx } = createMockCanvas2dContext();
            const svg = makeSvg('<path d="M4 12 L20 12" />');
            const drew = drawSvgElementToCanvas2d(
                ctx as unknown as CanvasRenderingContext2D,
                svg,
                0,
                0,
                20,
                20,
                '#111827',
            );
            expect(drew).toBe(true);
            expect(path2dCtorSpy).toHaveBeenCalledWith('M4 12 L20 12');
            expect(ctx.stroke).toHaveBeenCalledTimes(1);
        } finally {
            (globalThis as { Path2D?: unknown }).Path2D = origPath2D;
        }
    });

    it('never throws on null, malformed viewBox, NaN attributes, empty paths, or zero dimensions', () => {
        const { ctx } = createMockCanvas2dContext();

        expect(
            drawSvgElementToCanvas2d(
                ctx as unknown as CanvasRenderingContext2D,
                null,
                0,
                0,
                24,
                24,
                '#ffffff',
            ),
        ).toBe(false);

        const brokenSvg = makeSvg(
            `
                <path d="" />
                <path d="NOT_VALID_COMMANDS" />
                <circle cx="abc" cy="def" r="-5" />
                <rect x="0" y="0" width="0" height="10" />
                <line x1="NaN" y1="0" x2="10" y2="10" />
                <polyline points="12" />
                <ellipse cx="10" cy="10" rx="0" ry="5" />
            `,
            { viewBox: 'bad viewbox' },
        );

        expect(() =>
            drawSvgElementToCanvas2d(
                ctx as unknown as CanvasRenderingContext2D,
                brokenSvg,
                0,
                0,
                24,
                24,
                'javascript:alert(1)',
            ),
        ).not.toThrow();

        expect(
            drawSvgElementToCanvas2d(
                ctx as unknown as CanvasRenderingContext2D,
                brokenSvg,
                0,
                0,
                0,
                24,
                '#ffffff',
            ),
        ).toBe(false);
    });
});

describe('SpriteAtlas', () => {
    it('builds all 6 exact-EDT SDF sprites with sdf: true and valid distance gradients', () => {
        withMockCanvas(
            () => createMockCanvas2dContext({ fillMaskOnDraw: true }),
            () => {
                const atlas = new SpriteAtlas({ pixelRatio: 2 });
                const sdfIds = Object.values(SDF_SPRITE_IDS);
                expect(sdfIds).toHaveLength(6);

                for (const id of sdfIds) {
                    const img = atlas.getOrCreateSdfSprite(id);
                    expect(img.sdf).toBe(true);
                    expect(img.pixelRatio).toBe(2);
                    expect(img.width).toBeGreaterThan(0);
                    expect(img.height).toBeGreaterThan(0);
                    expect(img.data).toBeInstanceOf(Uint8ClampedArray);
                    expect(img.data.length).toBe(img.width * img.height * 4);

                    // Center pixel should be strictly inside (>= 192), corner pixel strictly outside (< 192)
                    const centerIdx =
                        (Math.floor(img.height / 2) * img.width +
                            Math.floor(img.width / 2)) *
                        4;
                    const cornerIdx = 0;
                    expect(img.data[centerIdx + 3]).toBeGreaterThanOrEqual(192);
                    expect(img.data[cornerIdx + 3]).toBeLessThan(192);
                }
            },
        );
    });

    it('renders composite pin sprites with Lucide icons, emojis, corner badges, ExtraMarkers colors, and PNG data URLs', () => {
        withMockCanvas(
            () => createMockCanvas2dContext(),
            (getLastCtx) => {
                const lucideFactorySvg = makeSvg(
                    '<path d="M2 20h20V8l-6 4V8l-6 4V4H2z" />',
                );
                const iconResolver = vi.fn((name: string) =>
                    name === 'factory' || name === 'flame'
                        ? lucideFactorySvg
                        : null,
                );
                const atlas = new SpriteAtlas({
                    pixelRatio: 2,
                    iconResolver,
                });

                // 1. Pin with FA -> Lucide glyph + 4 corner badges + ExtraMarkers color alias
                const pinSpec = {
                    shape: 'circle',
                    markerColor: 'orange-dark',
                    iconColor: '#ffffff',
                    icon: 'fa-industry',
                    prefix: 'fas',
                    badges: [
                        {
                            badge: '1',
                            backColor: '#dc2626',
                            textColor: '#ffffff',
                        },
                        {
                            badge: 'fa-fire',
                            backColor: '#f59e0b',
                            textColor: '#ffffff',
                        },
                        {
                            badge: '★',
                            backColor: '#16a34a',
                            border: '1px solid #000000',
                        },
                        { badge: 'P', backColor: 'javascript:alert(1)' },
                    ],
                };
                const { id, image } = atlas.getOrCreatePinSprite(pinSpec);
                expect(id).toMatch(/^mv-pin:[0-9a-f]{8}$/);
                expect(id).toBe(buildPinSpriteId(pinSpec));
                expect(image.sdf).toBe(false);
                expect(image.pixelRatio).toBe(2);
                expect(image.width).toBe(88);
                expect(image.height).toBe(104);
                expect(iconResolver).toHaveBeenCalledWith('factory');
                expect(iconResolver).toHaveBeenCalledWith('flame');

                const last = getLastCtx();
                expect(last.fillTexts).toContain('1');
                expect(last.fillTexts).toContain('★');
                expect(last.fillTexts).toContain('P');
                // ExtraMarkers 'orange-dark' resolved to valid hex
                expect(resolveMarkerColor('orange-dark')).toBe('#d63e2a');
                expect(last.fillStyles).toContain('#d63e2a');

                // Data URL available for Svelte UI previews
                const dataUrl = atlas.toDataUrl(id);
                expect(dataUrl).toMatch(/^data:image\/png;base64,/);
                expect(atlas.renderPinToDataUrl(pinSpec)).toBe(dataUrl);

                // 2. Simple-circle pin with emoji + all other silhouettes
                for (const shape of [
                    'square',
                    'star',
                    'penta',
                    'simple-circle',
                ] as const) {
                    const res = atlas.getOrCreatePinSprite({
                        shape,
                        markerColor: '#2563eb',
                        icon: '🏭',
                    });
                    expect(res.image.data.length).toBe(
                        res.image.width * res.image.height * 4,
                    );
                    expect(getLastCtx().fillTexts).toContain('🏭');
                }
            },
        );
    });

    it('renders all GeoJSON point shapes and letter-in-circle markers cleanly', () => {
        withMockCanvas(
            () => createMockCanvas2dContext(),
            (getLastCtx) => {
                const atlas = new SpriteAtlas({ pixelRatio: 2 });
                const shapes: GeoJsonShapeKind[] = [
                    'circle',
                    'square',
                    'diamond',
                    'triangle',
                    'star',
                    'cross',
                    'hexagon',
                    'pin',
                    'dot',
                    'ring',
                    'crosshair',
                ];

                for (const shape of shapes) {
                    const { id, image } = atlas.getOrCreateShapeSprite({
                        shape,
                        fill: '#0284c7',
                        stroke: '#ffffff',
                        size: 24,
                    });
                    expect(id).toMatch(new RegExp(`^mv-shape:${shape}:`));
                    expect(image.width).toBe(48);
                    expect(image.height).toBe(shape === 'pin' ? 60 : 48);
                    expect(image.data.length).toBe(
                        image.width * image.height * 4,
                    );
                }

                // Letter-in-circle marker
                const letterRes = atlas.getOrCreateShapeSprite({
                    shape: 'circle',
                    fill: '#16a34a',
                    stroke: '#ffffff',
                    size: 26,
                    symbol: 'A',
                });
                expect(letterRes.id).toContain(':A');
                expect(getLastCtx().fillTexts).toContain('A');
            },
        );
    });

    it('renders all 7 HiDPI hatch & stipple fill-pattern sprites (both canonical names and aliases) with integer tile sizes', () => {
        withMockCanvas(
            () => createMockCanvas2dContext(),
            () => {
                const atlas = new SpriteAtlas({ pixelRatio: 2 });
                const allPatternNames: HatchPatternKind[] = [
                    'diagonal',
                    'diagonal-rev',
                    'diagonal-ne',
                    'diagonal-nw',
                    'crosshatch',
                    'horizontal',
                    'vertical',
                    'dots',
                    'stipple',
                    'sparse-dots',
                ];

                for (const pattern of allPatternNames) {
                    const { id, image } = atlas.getOrCreatePatternSprite({
                        pattern,
                        color: '#d9480f',
                        spacing: 10,
                        opacity: 0.55,
                    });
                    expect(id).toMatch(/^mv-pat:/);
                    expect(Number.isInteger(image.width)).toBe(true);
                    expect(Number.isInteger(image.height)).toBe(true);
                    expect(image.width).toBe(image.height);
                    const isSparse =
                        pattern === 'stipple' || pattern === 'sparse-dots';
                    expect(image.width).toBe(isSparse ? 40 : 20);
                    expect(image.data.length).toBe(
                        image.width * image.height * 4,
                    );
                }

                // Aliases deduplicate to the exact same canonical sprite ID
                expect(
                    buildPatternSpriteId({
                        pattern: 'diagonal',
                        color: '#d9480f',
                        spacing: 10,
                        opacity: 0.55,
                    }),
                ).toBe(
                    buildPatternSpriteId({
                        pattern: 'diagonal-ne',
                        color: '#d9480f',
                        spacing: 10,
                        opacity: 0.55,
                    }),
                );
                expect(
                    buildPatternSpriteId({
                        pattern: 'stipple',
                        color: '#d9480f',
                        spacing: 10,
                        opacity: 0.55,
                    }),
                ).toBe(
                    buildPatternSpriteId({
                        pattern: 'sparse-dots',
                        color: '#d9480f',
                        spacing: 10,
                        opacity: 0.55,
                    }),
                );
            },
        );
    });

    it('renders semantic donut cluster rings and offline-safe label pills via Canvas2D without MapLibre glyphs', () => {
        withMockCanvas(
            () => createMockCanvas2dContext(),
            (getLastCtx) => {
                const atlas = new SpriteAtlas({ pixelRatio: 2 });

                // Multi-slice cluster ring in dark theme
                const slices = [
                    { color: '#2563eb', count: 14 },
                    { color: '#dc2626', count: 8 },
                    { color: '#16a34a', count: 3 },
                ];
                const cluster = atlas.getOrCreateClusterSprite(slices, 25, {
                    paletteGen: 'v1',
                    theme: 'dark',
                });
                expect(cluster.id).toBe(
                    buildClusterSpriteId(slices, 25, {
                        paletteGen: 'v1',
                        theme: 'dark',
                    }),
                );
                expect(cluster.image.width).toBe(80);
                expect(cluster.image.height).toBe(80);
                expect(getLastCtx().fillTexts).toContain('25');

                // Offline-safe label pill with accent border and long-label truncation
                const shortLabel = atlas.getOrCreateLabelSprite({
                    text: 'Secunda Stack #1',
                    theme: 'light',
                    accentColor: '#dc2626',
                });
                expect(shortLabel.id).toBe(
                    buildLabelSpriteId({
                        text: 'Secunda Stack #1',
                        theme: 'light',
                        accentColor: '#dc2626',
                    }),
                );
                expect(getLastCtx().fillTexts).toContain('Secunda Stack #1');

                const longLabel = atlas.getOrCreateLabelSprite({
                    text: 'Extremely Long Investigative Corridor Label That Must Truncate Cleanly With Ellipsis',
                    theme: 'dark',
                    maxWidthPx: 100,
                });
                expect(longLabel.image.width).toBeLessThanOrEqual(208);
                expect(getLastCtx().fillTexts[0]).toMatch(/…$/);
            },
        );
    });

    it('enforces bounded LRU eviction (<= maxSprites) and refreshes recency on cache hit', () => {
        withMockCanvas(
            () => createMockCanvas2dContext(),
            () => {
                // Default capacity matches MAX_SPRITES = 512
                const defaultAtlas = new SpriteAtlas();
                expect(defaultAtlas.capacity).toBe(MAX_SPRITES);
                expect(MAX_SPRITES).toBe(512);

                // Verify strict LRU eviction with a small deterministic cap
                const smallAtlas = new SpriteAtlas({ maxSprites: 10 });
                const ids: string[] = [];
                for (let i = 0; i < 10; i++) {
                    const res = smallAtlas.getOrCreatePinSprite({
                        markerColor: '#2563eb',
                        icon: String(i),
                    });
                    ids.push(res.id);
                }
                expect(smallAtlas.size).toBe(10);

                // Touch ids[0] so ids[1] becomes the least-recently-used entry
                expect(smallAtlas.get(ids[0])).toBeDefined();

                // Insert 11th sprite -> must evict ids[1], keeping ids[0]
                const eleventh = smallAtlas.getOrCreatePinSprite({
                    markerColor: '#dc2626',
                    icon: 'X',
                });
                expect(smallAtlas.size).toBe(10);
                expect(smallAtlas.has(ids[0])).toBe(true);
                expect(smallAtlas.has(ids[1])).toBe(false);
                expect(smallAtlas.has(eleventh.id)).toBe(true);

                // Stress test: 600 unique sprites on default atlas never exceeds 512
                for (let i = 0; i < 600; i++) {
                    defaultAtlas.getOrCreateShapeSprite({
                        shape: 'circle',
                        fill: '#2563eb',
                        stroke: '#ffffff',
                        size: 20,
                        symbol: String(i),
                    });
                }
                expect(defaultAtlas.size).toBeLessThanOrEqual(MAX_SPRITES);
            },
        );
    });

    it('handles MapLibre styleimagemissing across all mv-* namespaces, ignores foreign IDs, and manages attach/detach lifecycle', () => {
        withMockCanvas(
            () => createMockCanvas2dContext({ fillMaskOnDraw: true }),
            () => {
                const atlas = new SpriteAtlas({ maxSprites: 8, pixelRatio: 2 });
                const map = createMockMap();

                // attachToMap pre-registers all 6 base SDF sprites and subscribes to styleimagemissing
                atlas.attachToMap(map);
                for (const sdfId of Object.values(SDF_SPRITE_IDS)) {
                    expect(map.hasImage(sdfId)).toBe(true);
                    expect(map.images.get(sdfId)?.options?.sdf).toBe(true);
                }

                // 1. Lazy hatch pattern synthesis via styleimagemissing
                const patId = buildPatternSpriteId({
                    pattern: 'crosshatch',
                    color: '#dc2626',
                    spacing: 12,
                    opacity: 0.6,
                });
                map.emitMissing(patId);
                expect(map.hasImage(patId)).toBe(true);

                // 2. Lazy GeoJSON shape synthesis via styleimagemissing
                const shapeId = buildShapeSpriteId({
                    shape: 'hexagon',
                    fill: '#0284c7',
                    stroke: '#ffffff',
                    size: 24,
                    symbol: 'H',
                });
                map.emitMissing(shapeId);
                expect(map.hasImage(shapeId)).toBe(true);

                // 3. Lazy semantic cluster synthesis via styleimagemissing
                const clusterId = buildClusterSpriteId(
                    [
                        { color: '#2563eb', count: 5 },
                        { color: '#dc2626', count: 3 },
                    ],
                    8,
                    { paletteGen: 'g1', theme: 'light' },
                );
                map.emitMissing(clusterId);
                expect(map.hasImage(clusterId)).toBe(true);

                // 4. Lazy inline label pill synthesis via styleimagemissing
                const inlineLabelId = `mv-label:dark:${encodeURIComponent('Vaal River')}`;
                map.emitMissing(inlineLabelId);
                expect(map.hasImage(inlineLabelId)).toBe(true);

                // 5. Evicted composite pin re-synthesizes seamlessly from bounded spec registry
                const pin = atlas.getOrCreatePinSprite({
                    markerColor: '#72b026',
                    icon: 'fa-hiking',
                });
                for (let i = 0; i < 12; i++) {
                    atlas.getOrCreateShapeSprite({
                        shape: 'square',
                        fill: '#111111',
                        stroke: '#ffffff',
                        size: 16,
                        symbol: String(i),
                    });
                }
                expect(atlas.has(pin.id)).toBe(false);
                expect(atlas.handleStyleImageMissing(map, pin.id)).toBe(true);
                expect(map.hasImage(pin.id)).toBe(true);

                // 6. Foreign (non-Map-View) image IDs return false cleanly
                expect(
                    atlas.handleStyleImageMissing(map, 'poi-airport-15'),
                ).toBe(false);
                expect(map.hasImage('poi-airport-15')).toBe(false);

                // 7. Detach & clear cleanly unsubscribes
                atlas.clear();
                expect(map.off).toHaveBeenCalledTimes(1);
                expect(atlas.size).toBe(0);
            },
        );
    });

    it('degrades safely without throwing when Canvas2D getContext("2d") returns null (unmocked JSDOM)', () => {
        const origGetContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = vi.fn(
            () => null,
        ) as unknown as typeof HTMLCanvasElement.prototype.getContext;

        try {
            const atlas = new SpriteAtlas({ pixelRatio: 2 });
            const sdf = atlas.getOrCreateSdfSprite(SDF_SPRITE_IDS.CHEVRON);
            expect(sdf.sdf).toBe(true);
            expect(sdf.data.length).toBe(sdf.width * sdf.height * 4);

            const pin = atlas.getOrCreatePinSprite({
                markerColor: '#2563eb',
                icon: 'fa-circle',
            });
            expect(pin.image.data.length).toBe(
                pin.image.width * pin.image.height * 4,
            );
        } finally {
            HTMLCanvasElement.prototype.getContext = origGetContext;
        }
    });

    it('bounds GPU ImageManager residency via deferred map.removeImage() without synchronous styleimagemissing livelock, protects pinned static sprites, caps dynamic clusters <= MAX_CLUSTER_SPRITES (256), and prunes stale cluster generations', () => {
        withMockCanvas(
            () => createMockCanvas2dContext({ fillMaskOnDraw: true }),
            () => {
                expect(MAX_CLUSTER_SPRITES).toBe(256);
                expect(MAX_SPRITES).toBe(512);

                // 1. Bounded GPU eviction + active sprite pinning + anti-livelock deferred flush
                const atlas = new SpriteAtlas({
                    maxSprites: 16,
                    maxClusterSprites: 6,
                    pixelRatio: 2,
                });
                const map = createMockMap();
                atlas.attachToMap(map);

                // Pin 2 active static marker pins
                const staticPinA = atlas.getOrCreatePinSprite({
                    markerColor: '#ef4444',
                    icon: 'A',
                });
                const staticPinB = atlas.getOrCreatePinSprite({
                    markerColor: '#16a34a',
                    icon: 'B',
                });
                map.emitMissing(staticPinA.id);
                map.emitMissing(staticPinB.id);
                atlas.setActiveSprites('markers', [
                    staticPinA.id,
                    staticPinB.id,
                ]);
                atlas.flushGpuEvictions();

                // Emit 20 shapes in Frame 1 -> ZERO synchronous map.removeImage() during styleimagemissing!
                for (let i = 0; i < 20; i++) {
                    const shapeId = buildShapeSpriteId({
                        shape: 'circle',
                        fill: '#2563eb',
                        stroke: '#ffffff',
                        size: 20,
                        symbol: `S${i}`,
                    });
                    map.emitMissing(shapeId);
                }
                expect(map.removeImage).not.toHaveBeenCalled();

                // End Frame 1 (releases frameProtectedIds) and emit Frame 2 shapes -> old Frame 1 shapes queue for deferred eviction
                atlas.flushGpuEvictions();
                for (let i = 20; i < 28; i++) {
                    const shapeId = buildShapeSpriteId({
                        shape: 'circle',
                        fill: '#2563eb',
                        stroke: '#ffffff',
                        size: 20,
                        symbol: `S${i}`,
                    });
                    map.emitMissing(shapeId);
                }
                // Still ZERO synchronous removeImage during Frame 2's styleimagemissing burst
                expect(map.removeImage).not.toHaveBeenCalled();

                // Deferred flush drains pending GPU evictions -> GPU residency <= maxSprites (16)
                const flushedShapes = atlas.flushGpuEvictions();
                expect(flushedShapes).toBeGreaterThan(0);
                expect(map.removeImage).toHaveBeenCalled();
                expect(map.images.size).toBeLessThanOrEqual(16);

                // Base SDF sprites and pinned static marker pins survive eviction!
                for (const sdfId of Object.values(SDF_SPRITE_IDS)) {
                    expect(map.hasImage(sdfId)).toBe(true);
                }
                expect(map.hasImage(staticPinA.id)).toBe(true);
                expect(map.hasImage(staticPinB.id)).toBe(true);

                // 2. Dynamic mv-cluster:* hard cap (<= maxClusterSprites) across zoom/pan frames + pruneStaleClusterSprites
                (map.removeImage as ReturnType<typeof vi.fn>).mockClear();
                // Frame A: 10 clusters visible simultaneously (> maxClusterSprites = 6) -> zero synchronous removeImage!
                const frameAClusters: string[] = [];
                for (let i = 2; i <= 11; i++) {
                    const cid = buildClusterSpriteId(
                        [{ color: '#ef4444', count: i }],
                        i,
                        { paletteGen: 'g1', theme: 'light' },
                    );
                    frameAClusters.push(cid);
                    map.emitMissing(cid);
                }
                expect(map.removeImage).not.toHaveBeenCalled();
                atlas.flushGpuEvictions(); // Frame A settles (drains displaced prior-frame shapes)
                (map.removeImage as ReturnType<typeof vi.fn>).mockClear();

                // Frame B: pan/zoom brings in 6 new clusters -> Frame A's 10 clusters queue for deferred eviction
                for (let i = 12; i <= 17; i++) {
                    const cid = buildClusterSpriteId(
                        [{ color: '#ef4444', count: i }],
                        i,
                        { paletteGen: 'g1', theme: 'light' },
                    );
                    map.emitMissing(cid);
                }
                // Still zero synchronous removeImage inside styleimagemissing
                expect(map.removeImage).not.toHaveBeenCalled();
                // Resurrect one Frame A cluster before flush -> must NOT be removed from GPU!
                map.emitMissing(frameAClusters[0]);

                atlas.flushGpuEvictions();
                expect(map.hasImage(frameAClusters[0])).toBe(true);
                const liveG1Clusters = Array.from(map.images.keys()).filter(
                    (k) => k.startsWith('mv-cluster:g1-l:'),
                );
                expect(liveG1Clusters.length).toBeLessThanOrEqual(7); // 6 Frame B + 1 resurrected

                // Frame C with 6 fresh clusters evicts everything down strictly <= maxClusterSprites (6)
                for (let i = 18; i <= 23; i++) {
                    const cid = buildClusterSpriteId(
                        [{ color: '#ef4444', count: i }],
                        i,
                        { paletteGen: 'g1', theme: 'light' },
                    );
                    map.emitMissing(cid);
                }
                atlas.flushGpuEvictions();
                expect(
                    Array.from(map.images.keys()).filter((k) =>
                        k.startsWith('mv-cluster:g1-l:'),
                    ).length,
                ).toBeLessThanOrEqual(6);

                // Synthesize g2-d cluster sprites, then prune stale g1-l sprites IMMEDIATELY (synchronously safe)
                const g2Id = buildClusterSpriteId(
                    [{ color: '#2563eb', count: 12 }],
                    12,
                    { paletteGen: 'g2', theme: 'dark' },
                );
                map.emitMissing(g2Id);
                const pruned =
                    atlas.pruneStaleClusterSprites('mv-cluster:g2-d:');
                expect(pruned).toBeGreaterThan(0);
                expect(
                    Array.from(map.images.keys()).filter((k) =>
                        k.startsWith('mv-cluster:g1-l:'),
                    ),
                ).toHaveLength(0);
                expect(map.hasImage(g2Id)).toBe(true);

                // 3. Default MAX_CLUSTER_SPRITES = 256: single-frame 300-cluster burst never livelocks,
                //    and subsequent pan/zoom frame after 'idle' brings GPU clusters strictly <= 256
                const idleHandlers = new Set<(ev: unknown) => void>();
                const defaultAtlas = new SpriteAtlas({ pixelRatio: 2 });
                const defaultMap = createMockMap();
                defaultMap.once = vi.fn(
                    (type: string, cb: (ev: unknown) => void) => {
                        if (type === 'idle') idleHandlers.add(cb);
                    },
                );
                const emitIdle = () => {
                    for (const fn of Array.from(idleHandlers)) {
                        idleHandlers.delete(fn);
                        fn(undefined);
                    }
                };
                defaultAtlas.attachToMap(defaultMap);

                // Single-frame burst of 300 clusters (exceeds MAX_CLUSTER_SPRITES = 256)
                for (let i = 2; i <= 301; i++) {
                    const cid = buildClusterSpriteId(
                        [{ color: '#2563eb', count: i }],
                        i,
                        { paletteGen: 'g0', theme: 'light' },
                    );
                    defaultMap.emitMissing(cid);
                }
                // All 300 survive the active frame with ZERO synchronous removeImage calls (zero livelock)
                expect(defaultMap.removeImage).not.toHaveBeenCalled();
                expect(
                    Array.from(defaultMap.images.keys()).filter((k) =>
                        k.startsWith('mv-cluster:'),
                    ),
                ).toHaveLength(300);

                // Map settles on 'idle' -> frame protection ends cleanly without evicting active viewport
                emitIdle();
                expect(defaultMap.removeImage).not.toHaveBeenCalled();

                // Next pan/zoom requests 40 new clusters -> obsolete prior-frame clusters evict cleanly on idle
                for (let i = 302; i <= 341; i++) {
                    const cid = buildClusterSpriteId(
                        [{ color: '#16a34a', count: i }],
                        i,
                        { paletteGen: 'g0', theme: 'light' },
                    );
                    defaultMap.emitMissing(cid);
                }
                expect(defaultMap.removeImage).not.toHaveBeenCalled();
                emitIdle();

                const liveDefaultClusters = Array.from(
                    defaultMap.images.keys(),
                ).filter((k) => k.startsWith('mv-cluster:'));
                expect(liveDefaultClusters.length).toBeLessThanOrEqual(
                    MAX_CLUSTER_SPRITES,
                );
                expect(defaultMap.images.size).toBeLessThanOrEqual(MAX_SPRITES);

                atlas.clear();
                defaultAtlas.clear();
            },
        );
    });

    it('releases frameProtectedIds and drains pending GPU evictions via the 1 s ceiling even when MapLibre never fires idle', () => {
        withMockCanvas(
            () => createMockCanvas2dContext({ fillMaskOnDraw: true }),
            () => {
                vi.useFakeTimers();
                try {
                    const atlas = new SpriteAtlas({
                        maxSprites: 16,
                        maxClusterSprites: 6,
                        pixelRatio: 2,
                    });
                    const map = createMockMap();
                    const idleHandlers = new Set<(ev: unknown) => void>();
                    map.once = vi.fn(
                        (type: string, cb: (ev: unknown) => void) => {
                            if (type === 'idle') idleHandlers.add(cb);
                        },
                    );
                    const origOff = map.off;
                    map.off = vi.fn(
                        (type: string, cb: (ev: unknown) => void) => {
                            if (type === 'idle') idleHandlers.delete(cb);
                            origOff?.(type, cb);
                        },
                    );
                    atlas.attachToMap(map);

                    // Frame 1: 8 clusters exceed maxClusterSprites=6; map NEVER fires 'idle' (e.g., continuous animation)
                    for (let i = 2; i <= 9; i++) {
                        const cid = buildClusterSpriteId(
                            [{ color: '#2563eb', count: i }],
                            i,
                            { paletteGen: 'g0', theme: 'light' },
                        );
                        map.emitMissing(cid);
                    }
                    expect(map.removeImage).not.toHaveBeenCalled();
                    expect(idleHandlers.size).toBe(1);

                    // Just before the 1 s ceiling, idle listener is still armed and protection still holds
                    vi.advanceTimersByTime(FRAME_PROTECTION_MAX_MS - 1);
                    expect(idleHandlers.size).toBe(1);

                    // At exactly 1000 ms, bounded timer releases frameProtectedIds and detaches stale 'idle' hook
                    vi.advanceTimersByTime(1);
                    expect(idleHandlers.size).toBe(0);
                    expect(map.off).toHaveBeenCalledWith(
                        'idle',
                        expect.any(Function),
                    );

                    // Frame 2: 4 new clusters arrive while map STILL never fires 'idle' -> old Frame 1 sprites queue & drain cleanly
                    for (let i = 10; i <= 13; i++) {
                        const cid = buildClusterSpriteId(
                            [{ color: '#dc2626', count: i }],
                            i,
                            { paletteGen: 'g0', theme: 'light' },
                        );
                        map.emitMissing(cid);
                    }
                    // Zero synchronous removeImage during styleimagemissing
                    expect(map.removeImage).not.toHaveBeenCalled();

                    // Advance by FRAME_PROTECTION_MAX_MS (1000 ms): pending GPU removeImage() evictions drain and idle hook cancels
                    vi.advanceTimersByTime(FRAME_PROTECTION_MAX_MS);
                    expect(map.removeImage).toHaveBeenCalled();
                    expect(idleHandlers.size).toBe(0);
                    const liveClusters = Array.from(map.images.keys()).filter(
                        (k) => k.startsWith('mv-cluster:'),
                    );
                    expect(liveClusters.length).toBeLessThanOrEqual(6);

                    atlas.clear();
                } finally {
                    vi.useRealTimers();
                }
            },
        );
    });

    it('keeps GeoJSON emoji shape size/color parity across buildShapeSpriteId, eviction, and styleimagemissing; preserves transparent non-emoji fill, badge textColor, and buildPinSpriteId empty icon fallback', () => {
        withMockCanvas(
            () => createMockCanvas2dContext({ fillMaskOnDraw: true }),
            (getLastCtx) => {
                const atlas = new SpriteAtlas({
                    maxSprites: 8,
                    pixelRatio: 2,
                });
                const map = createMockMap();
                atlas.attachToMap(map);

                // 1. GeoJSON emoji-pin with empty fill encodes size=36 and #d63e2a, and survives LRU eviction + styleimagemissing
                const gjId = buildShapeSpriteId({
                    shape: 'EMOJI-PIN' as GeoJsonShapeKind,
                    fill: '',
                    symbol: '🪦',
                });
                expect(gjId).toBe(
                    `mv-shape:emoji-pin:${encodeURIComponent('#d63e2a')}:${encodeURIComponent('#ffffff')}:36:${encodeURIComponent('🪦')}`,
                );
                const first = atlas.getOrCreateShapeSprite({
                    shape: 'emoji-pin',
                    fill: '',
                    symbol: '🪦',
                });
                expect(first.image.width).toBe(72);
                expect(first.image.height).toBe(92);

                // Evict from CPU LRU cache and re-synthesize via styleimagemissing
                for (let i = 0; i < 10; i++) {
                    atlas.getOrCreateShapeSprite({
                        shape: 'circle',
                        fill: `#11223${i}`,
                        size: 20,
                    });
                }
                expect(atlas.has(first.id)).toBe(false);
                map.emitMissing(first.id);
                const restored = map.images.get(first.id)?.image;
                expect(restored?.width).toBe(72);
                expect(restored?.height).toBe(92);
                expect(getLastCtx().fillStyles).toContain('#d63e2a');

                // 2. Non-emoji shape with fill: 'transparent' does NOT get forced to #d63e2a red
                atlas.getOrCreateShapeSprite({
                    shape: 'circle',
                    fill: 'transparent',
                    stroke: '#0ea5e9',
                    size: 24,
                });
                expect(getLastCtx().fillStyles).toContain('transparent');
                expect(getLastCtx().fillStyles).not.toContain('#d63e2a');

                // 3. Badge emoji explicitly sets ctx.fillStyle = textColor before fillText
                atlas.getOrCreatePinSprite({
                    shape: 'circle',
                    markerColor: '#2563eb',
                    icon: 'fa-industry',
                    badges: [
                        {
                            badge: '🔥',
                            backColor: '#111827',
                            textColor: '#facc15',
                        },
                    ],
                });
                const badgeCtx = getLastCtx();
                const yellowIdx = badgeCtx.fillStyles.indexOf('#facc15');
                expect(yellowIdx).toBeGreaterThan(-1);

                // 4. buildPinSpriteId uses (spec.icon || '').trim() || (spec.number || '').trim()
                expect(
                    buildPinSpriteId({
                        shape: 'circle',
                        icon: '',
                        number: '7',
                    }),
                ).toBe(
                    buildPinSpriteId({
                        shape: 'circle',
                        number: '7',
                    }),
                );
                expect(
                    buildPinSpriteId({
                        shape: 'circle',
                        icon: '',
                        number: '7',
                    }),
                ).not.toBe(buildPinSpriteId({ shape: 'circle' }));

                atlas.clear();
            },
        );
    });
});
