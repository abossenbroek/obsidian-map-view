import { describe, expect, it, vi } from 'vitest';

import {
    checkTagPatternMatch,
    createIconElement,
    EXTRA_MARKER_COLOR_PALETTE,
    getIconFromOptions,
    getIconFromRules,
    IconFactory,
    isSafePngDataUrl,
    sanitizeCssColor,
    sanitizeIconHtmlToDocumentFragment,
    sanitizeImportedNode,
} from 'src/markerIcons';

function makeMockLucideSvg(name: string): SVGElement | null {
    if (name === 'this-icon-does-not-exist-xyz') return null;
    const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('d', 'M12 2 L12 22');
    svg.appendChild(path);
    return svg;
}

describe('checkTagPatternMatch', () => {
    it('returns true for exact match', () => {
        expect(checkTagPatternMatch('#foo', ['#foo'])).toBe(true);
    });

    it('returns false for non-matching tag', () => {
        expect(checkTagPatternMatch('#foo', ['#bar'])).toBe(false);
    });

    it('returns true for wildcard match', () => {
        expect(checkTagPatternMatch('#trip*', ['#trip-water'])).toBe(true);
    });

    it('returns false for wildcard non-match', () => {
        expect(checkTagPatternMatch('#trip*', ['#food'])).toBe(false);
    });

    it('returns true when matching tag is in the middle of the array', () => {
        expect(checkTagPatternMatch('#b', ['#a', '#b', '#c'])).toBe(true);
    });

    it('returns false for empty tags array', () => {
        expect(checkTagPatternMatch('#foo', [])).toBe(false);
    });

    it('returns true for emoji wildcard match', () => {
        expect(checkTagPatternMatch('#🌍*', ['#🌍-europe'])).toBe(true);
    });

    it('returns true for exact Japanese tag match', () => {
        expect(checkTagPatternMatch('#旅行', ['#旅行'])).toBe(true);
    });

    it('returns false for Japanese tag mismatch', () => {
        expect(checkTagPatternMatch('#旅行', ['#旅游'])).toBe(false);
    });

    it('preserves legacy wildcard semantics for slash hierarchies (#trip/* matches #trip and #trip/sub)', () => {
        expect(checkTagPatternMatch('#trip/*', ['#trip'])).toBe(true);
        expect(checkTagPatternMatch('#trip/*', ['#trip/sub'])).toBe(true);
        expect(checkTagPatternMatch('#trip/*', ['#trip/a/b'])).toBe(true);
        expect(checkTagPatternMatch('#trip/*', ['#tripping'])).toBe(false);
    });

    it('preserves legacy wildcard behavior for ? without * (exact equality) and ? alongside *', () => {
        // Legacy `wildcard` npm package requires `*` to enter wildcard mode; `?` alone is exact equality
        expect(checkTagPatternMatch('#f?d', ['#f?d'])).toBe(true);
        expect(checkTagPatternMatch('#f?d', ['#fd'])).toBe(false);
        expect(checkTagPatternMatch('#f?d', ['#fad'])).toBe(false);
        // Alongside `*`, `?` matches zero or one char and `*` matches unanchored segments
        expect(checkTagPatternMatch('#f?d*', ['#fd'])).toBe(true);
        expect(checkTagPatternMatch('#f?d*', ['#fad'])).toBe(true);
        expect(checkTagPatternMatch('#f?d*', ['#fads'])).toBe(true);
        expect(checkTagPatternMatch('#f?d*', ['#faad'])).toBe(false);
        expect(checkTagPatternMatch('#f*d', ['#foods'])).toBe(true);
        expect(checkTagPatternMatch('#f*d', ['#bar'])).toBe(false);
    });
});

// ─── IconFactory ──────────────────────────────────────────────────────────────

describe('IconFactory', () => {
    it('starts uninitialized', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        expect(factory.initialized).toBe(false);
    });

    it('becomes initialized after first getIcon call', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        factory.getIcon({ prefix: 'fas', icon: 'fa-circle' });
        expect(factory.initialized).toBe(true);
    });

    it('returns an SVGElement for a known FA solid icon mapped to Lucide', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
        });
        expect(svg).not.toBeNull();
        expect(svg!.tagName.toLowerCase()).toBe('svg');
    });

    it('returns an SVGElement for a known FA regular icon mapped to Lucide', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const svg = factory.getIcon({
            prefix: 'far',
            icon: 'fa-circle',
        });
        expect(svg).not.toBeNull();
    });

    it('returns null for an unknown icon name when Lucide resolver returns null', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-this-icon-does-not-exist-xyz',
        });
        expect(svg).toBeNull();
    });

    it('applies iconColor to the SVG element', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
            iconColor: 'red',
        });
        expect(svg!.style.color).toBe('red');
    });

    it('defaults iconColor to white when not specified', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
        });
        expect(svg!.style.color).toBe('white');
    });

    it('init() is idempotent: calling twice does not throw', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        expect(() => {
            factory.init();
            factory.init();
        }).not.toThrow();
    });

    it('synthesizes a deterministic GPU sprite via SpriteAtlas', () => {
        const factory = new IconFactory(document.createElement('div'), {
            iconResolver: makeMockLucideSvg,
        });
        const sprite = factory.getOrCreatePinSprite({
            shape: 'circle',
            markerColor: 'blue',
            icon: 'fa-circle',
        });
        expect(sprite.id).toMatch(/^mv-pin:/);
        expect(sprite.image.width).toBeGreaterThan(0);
        expect(sprite.image.height).toBeGreaterThan(0);
    });
});

// ─── getIconFromOptions ────────────────────────────────────────────────────────

describe('getIconFromOptions', () => {
    const factory = new IconFactory(document.createElement('div'), {
        iconResolver: makeMockLucideSvg,
    });

    it('returns a compiled RenderedPinIcon for a standard FA icon', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-map-marker', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon).toBeTruthy();
        expect(icon.color).toBe(EXTRA_MARKER_COLOR_PALETTE.blue);
        expect(icon.spriteSpec.icon).toBe('fa-map-marker');
        expect(icon.spriteSpec.markerColor).toBe('blue');
    });

    it('preserves sanitized markerColor in options and spriteSpec', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'red' },
            [],
            factory,
        );
        expect(icon.options.markerColor).toBe('red');
        expect(icon.color).toBe(EXTRA_MARKER_COLOR_PALETTE.red);
    });

    it('renders SVG markup in fallback html for a Font Awesome / Lucide icon', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon.html).toContain('<svg');
    });

    it('renders emoji HTML for a short-text (emoji) icon', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: '🌍', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon.html).toContain('🌍');
        expect(icon.html).toContain('mv-emoji-icon');
    });

    it('emoji icon respects custom iconColor', () => {
        const icon = getIconFromOptions(
            {
                prefix: 'fas',
                icon: '🏕️',
                markerColor: 'blue',
                iconColor: 'yellow',
            },
            [],
            factory,
        );
        expect(icon.html).toContain('color:yellow');
    });

    it('emoji icon defaults to white when iconColor is not specified', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: '🏕️', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon.html).toContain('color:white');
    });

    it('simple-circle shape builds simple-circle preview HTML and spriteSpec', () => {
        const icon = getIconFromOptions(
            { shape: 'simple-circle', icon: 'fa-circle', markerColor: 'green' },
            [],
            factory,
        );
        expect(icon.spriteSpec.shape).toBe('simple-circle');
        expect(icon.html).toContain('mv-simple-circle-marker');
    });

    it('simple-circle embeds the resolved markerColor in the HTML', () => {
        const icon = getIconFromOptions(
            {
                shape: 'simple-circle',
                icon: 'fa-circle',
                markerColor: 'magenta',
            },
            [],
            factory,
        );
        expect(icon.color).toBe('magenta');
        expect(icon.html).toContain('magenta');
    });

    it('simple-circle with emoji icon embeds the emoji in the HTML', () => {
        const icon = getIconFromOptions(
            { shape: 'simple-circle', icon: '🏔️', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon.html).toContain('🏔️');
    });

    // ── badges & DOM fallback preview ──

    it('attaches sanitized badges to descriptor and DOM fallback element', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [
                { badge: '★', backColor: 'gold', textColor: 'black' },
                { badge: '2', backColor: 'javascript:alert(1)' },
            ],
            factory,
        );
        expect(icon.badges).toHaveLength(2);
        expect(icon.badges[0].backColor).toBe('gold');
        expect(icon.badges[1].backColor).toBeUndefined();

        const el = icon.createIcon(document);
        expect(el.classList.contains('mv-pin-preview')).toBe(true);
        const badgeEls = el.querySelectorAll('.mv-badge');
        expect(badgeEls).toHaveLength(2);
        expect(badgeEls[0].classList.contains('mv-badge-tl')).toBe(true);
        expect(badgeEls[1].classList.contains('mv-badge-tr')).toBe(true);
        expect(badgeEls[0].textContent).toBe('★');
    });

    it('renders createIconElement from raw IconOptions and badgeOptions directly', () => {
        const host = document.createElement('div');
        const el = createIconElement(
            host,
            { shape: 'square', markerColor: '#2563eb', icon: '🏔️' },
            [{ badge: 'A', backColor: '#ef4444', textColor: '#ffffff' }],
            factory,
        );
        expect(host.contains(el)).toBe(true);
        expect(el.classList.contains('mv-pin-shape-square')).toBe(true);
        expect(el.textContent).toContain('🏔️');
        expect(el.querySelector('.mv-badge')?.textContent).toBe('A');
    });
});

// ─── getIconFromRules & Security ───────────────────────────────────────────────

describe('getIconFromRules and XSS/mXSS hardening', () => {
    const factory = new IconFactory(document.createElement('div'), {
        iconResolver: makeMockLucideSvg,
    });

    function mockMarker(tags: string[] = []): any {
        return {
            tags,
            extraName: null,
            fileLine: null,
            file: { name: 'test.md', path: 'test.md', basename: 'test' },
        };
    }

    it('returns [icon, opacity] tuple with clamped opacity', () => {
        const mockRulesCache = {
            runOn: vi.fn().mockReturnValue([
                {
                    prefix: 'fas',
                    icon: 'fa-circle',
                    markerColor: 'blue',
                    opacity: 0.42,
                },
                {},
                [],
            ]),
        } as any;
        const result = getIconFromRules(mockMarker(), mockRulesCache, factory);
        expect(result).toHaveLength(2);
        expect(result[0]).toBeTruthy();
        expect(result[1]).toBe(0.42);
    });

    it('calls displayRulesCache.runOn with the given marker', () => {
        const marker = mockMarker(['#trip']);
        const mockRulesCache = {
            runOn: vi.fn().mockReturnValue([
                {
                    prefix: 'fas',
                    icon: 'fa-circle',
                    markerColor: 'blue',
                    opacity: 1.0,
                },
                {},
                [],
            ]),
        } as any;
        getIconFromRules(marker, mockRulesCache, factory);
        expect(mockRulesCache.runOn).toHaveBeenCalledWith(marker);
    });

    it('forwards badge options from runOn into the compiled descriptor', () => {
        const withBadgeCache = {
            runOn: vi.fn().mockReturnValue([
                {
                    prefix: 'fas',
                    icon: 'fa-circle',
                    markerColor: 'blue',
                    opacity: 1.0,
                },
                {},
                [{ badge: '★', backColor: 'red' }],
            ]),
        } as any;
        const [iconWithBadge] = getIconFromRules(
            mockMarker(),
            withBadgeCache,
            factory,
        );
        expect(iconWithBadge.badges).toHaveLength(1);
        expect(iconWithBadge.spriteSpec.badges).toHaveLength(1);
        expect(iconWithBadge.badges[0].badge).toBe('★');
    });

    it('strips hostile icon/name/number/extraClasses/innerHTML fields from IconOptions', () => {
        const hostileSpec = {
            prefix: 'fas',
            icon: '"><img src=x onerror=alert(1)>',
            markerColor: 'blue',
            innerHTML: '<script>alert(0)</script>',
            name: '<img src=x onerror=alert(2)>',
            number: '<script>alert(3)</script>',
            extraClasses: '"><svg onload=alert(4)>',
        } as unknown as Parameters<typeof getIconFromOptions>[0];
        const icon = getIconFromOptions(hostileSpec, [], factory);
        const opts = icon.options as Record<string, unknown>;
        expect(opts.icon).toBeUndefined();
        expect(opts.innerHTML).toBeUndefined();
        expect(opts.name).toBeUndefined();
        expect(opts.number).toBeUndefined();
        expect(opts.extraClasses).toBeUndefined();
        expect(icon.html).not.toContain('<script');
        expect(icon.html).not.toContain('onerror');
    });

    it('validates PNG data URLs strictly via isSafePngDataUrl', () => {
        expect(
            isSafePngDataUrl(
                'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
            ),
        ).toBe(true);
        expect(isSafePngDataUrl('data:image/png;base64,')).toBe(false);
        expect(
            isSafePngDataUrl(
                'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
            ),
        ).toBe(false);
        expect(isSafePngDataUrl('javascript:alert(1)')).toBe(false);
        expect(isSafePngDataUrl('https://evil.example/pin.png')).toBe(false);
        expect(isSafePngDataUrl(null)).toBe(false);
        expect(isSafePngDataUrl(undefined)).toBe(false);
    });

    it('sanitizes CSS colors strictly via sanitizeCssColor', () => {
        expect(sanitizeCssColor('#2563eb')).toBe('#2563eb');
        expect(sanitizeCssColor('rgb(37, 99, 235)')).toBe('rgb(37, 99, 235)');
        expect(sanitizeCssColor('red; background: url(javascript:1)')).toBe('');
        expect(sanitizeCssColor('expression(alert(1))')).toBe('');
    });

    it('sanitizes hostile HTML in inert document before importing into target document', () => {
        const container = document.createElement('div') as HTMLDivElement & {
            createDiv: () => HTMLDivElement;
        };
        container.createDiv = () => {
            const d = document.createElement('div');
            container.appendChild(d);
            return d;
        };
        const fakeDivIcon = {
            options: {
                html: '<span>ok</span><img src="x" onerror="alert(1)"><svg><script>alert(2)</script><path d="M0 0"></path></svg>',
            },
        };
        const el = createIconElement(container, fakeDivIcon);
        expect(el.querySelector('img')).toBeNull();
        expect(el.querySelector('script')).toBeNull();
        expect(el.querySelector('span')?.textContent).toBe('ok');
        expect(el.querySelector('svg path')).not.toBeNull();
    });

    it('drops mXSS foreign-content/rawtext tags, template elements, and namespaced attributes via allowlist', () => {
        const mxssHtml =
            '<math><mtext><table><mglyph><style><!--</style><img title="--&gt;&lt;img src=1 onerror=alert(1)&gt;"></mglyph></table></mtext></math>' +
            '<noembed><img src=x onerror=alert(1)></noembed>' +
            '<xmp><script>alert(1)</script></xmp>' +
            '<template><img src=x onerror=alert(1)></template>' +
            '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 24 24">' +
            '<foreignObject><div onclick="alert(1)">bad</div></foreignObject>' +
            '<animate attributeName="href" to="javascript:alert(1)" />' +
            '<use xlink:href="#bad" />' +
            '<path d="M0 0 L12 12" fill="#2563eb" transform="translate(2, 4)" xlink:href="javascript:alert(1)" />' +
            '</svg>';

        const frag = sanitizeIconHtmlToDocumentFragment(mxssHtml, document);
        const wrapper = document.createElement('div');
        wrapper.appendChild(frag);

        expect(
            wrapper.querySelector(
                'math, mtext, mglyph, noembed, xmp, template, style, script, img, foreignObject, animate, use',
            ),
        ).toBeNull();

        const svg = wrapper.querySelector('svg');
        expect(svg).not.toBeNull();
        expect(svg?.getAttribute('xmlns')).toBe('http://www.w3.org/2000/svg');
        expect(svg?.getAttribute('xmlns:xlink')).toBeNull();
        expect(svg?.getAttribute('viewBox')).toBe('0 0 24 24');

        const path = wrapper.querySelector('svg path');
        expect(path).not.toBeNull();
        expect(path?.getAttribute('d')).toBe('M0 0 L12 12');
        expect(path?.getAttribute('fill')).toBe('#2563eb');
        expect(path?.getAttribute('transform')).toBe('translate(2, 4)');
        expect(path?.getAttribute('xlink:href')).toBeNull();

        // Direct sanitizeImportedNode rejects disallowed tags and strips unsafe attributes
        const tpl = document.createElement('template');
        tpl.innerHTML = '<img src=x onerror=alert(1)>';
        expect(sanitizeImportedNode(tpl)).toBeNull();

        const badPath = document.createElementNS(
            'http://www.w3.org/2000/svg',
            'path',
        );
        badPath.setAttribute('d', 'javascript:alert(1)');
        badPath.setAttribute('transform', 'url(javascript:alert(1))');
        badPath.setAttributeNS(
            'http://www.w3.org/1999/xlink',
            'xlink:href',
            'javascript:alert(1)',
        );
        const sanitizedPath = sanitizeImportedNode(badPath) as Element | null;
        expect(sanitizedPath).not.toBeNull();
        expect(sanitizedPath?.getAttribute('d')).toBeNull();
        expect(sanitizedPath?.getAttribute('transform')).toBeNull();
        expect(
            sanitizedPath?.getAttributeNS(
                'http://www.w3.org/1999/xlink',
                'href',
            ),
        ).toBeNull();
    });
});
