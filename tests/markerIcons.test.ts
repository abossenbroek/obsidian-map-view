import { describe, expect, it, vi } from 'vitest';

vi.mock('leaflet', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet')>();
    return {
        ...actual,
        ExtraMarkers: {
            icon: (options: any) => ({
                createIcon: (): HTMLElement | null => null,
                createShadow: (): HTMLElement | null => null,
                options,
            }),
        },
    };
});

import {
    checkTagPatternMatch,
    createIconElement,
    getIconFromOptions,
    getIconFromRules,
    IconFactory,
    sanitizeIconHtmlToDocumentFragment,
    sanitizeImportedNode,
} from 'src/markerIcons';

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
        const factory = new IconFactory(document.createElement('div'));
        expect(factory.initialized).toBe(false);
    });

    it('becomes initialized after first getIcon call', () => {
        const factory = new IconFactory(document.createElement('div'));
        factory.getIcon({ prefix: 'fas', icon: 'fa-circle' } as any);
        expect(factory.initialized).toBe(true);
    });

    it('returns an SVGElement for a known FA solid icon', () => {
        const factory = new IconFactory(document.createElement('div'));
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
        } as any);
        expect(svg).not.toBeNull();
        expect(svg!.tagName.toLowerCase()).toBe('svg');
    });

    it('returns an SVGElement for a known FA regular icon', () => {
        const factory = new IconFactory(document.createElement('div'));
        const svg = factory.getIcon({
            prefix: 'far',
            icon: 'fa-circle',
        } as any);
        expect(svg).not.toBeNull();
    });

    it('returns null for an unknown icon name', () => {
        const factory = new IconFactory(document.createElement('div'));
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-this-icon-does-not-exist-xyz',
        } as any);
        expect(svg).toBeNull();
    });

    it('applies iconColor to the SVG element', () => {
        const factory = new IconFactory(document.createElement('div'));
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
            iconColor: 'red',
        } as any);
        expect(svg!.style.color).toBe('red');
    });

    it('defaults iconColor to white when not specified', () => {
        const factory = new IconFactory(document.createElement('div'));
        const svg = factory.getIcon({
            prefix: 'fas',
            icon: 'fa-circle',
        } as any);
        expect(svg!.style.color).toBe('white');
    });

    it('init() is idempotent: calling twice does not throw', () => {
        const factory = new IconFactory(document.createElement('div'));
        expect(() => {
            factory.init();
            factory.init();
        }).not.toThrow();
    });
});

// ─── getIconFromOptions ────────────────────────────────────────────────────────

describe('getIconFromOptions', () => {
    const factory = new IconFactory(document.createElement('div'));

    // Baseline: returns an object for a standard FA icon
    it('returns a non-null object for a standard FA icon', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-map-marker', markerColor: 'blue' },
            [],
            factory,
        );
        expect(icon).toBeTruthy();
    });

    it('passes options through to ExtraMarkers (markerColor preserved)', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'red' },
            [],
            factory,
        ) as any;
        expect(icon.options.markerColor).toBe('red');
    });

    it('sets innerHTML for a Font Awesome icon (SVG rendering path)', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        ) as any;
        // innerHTML is set to the SVG outerHTML by getInternalIconFromOptions
        expect(icon.options.innerHTML).toBeTruthy();
        expect(icon.options.innerHTML).toContain('<svg');
    });

    it('sets emoji HTML for a short-text (emoji) icon', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: '🌍', markerColor: 'blue' },
            [],
            factory,
        ) as any;
        expect(icon.options.innerHTML).toContain('🌍');
        expect(icon.options.innerHTML).toContain('mv-emoji-icon');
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
        ) as any;
        expect(icon.options.innerHTML).toContain('color:yellow');
    });

    it('emoji icon defaults to white when iconColor is not specified', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: '🏕️', markerColor: 'blue' },
            [],
            factory,
        ) as any;
        expect(icon.options.innerHTML).toContain('color:white');
    });

    it('simple-circle shape returns a DivIcon (has html option)', () => {
        const icon = getIconFromOptions(
            { shape: 'simple-circle', icon: 'fa-circle', markerColor: 'green' },
            [],
            factory,
        ) as any;
        // leaflet.divIcon produces an object with options.html
        expect(icon.options.html).toBeTruthy();
        expect(icon.options.html).toContain('mv-simple-circle-marker');
    });

    it('simple-circle embeds the markerColor in the HTML', () => {
        const icon = getIconFromOptions(
            {
                shape: 'simple-circle',
                icon: 'fa-circle',
                markerColor: 'magenta',
            } as any,
            [],
            factory,
        ) as any;
        expect(icon.options.html).toContain('magenta');
    });

    it('simple-circle with emoji icon embeds the emoji in the HTML', () => {
        const icon = getIconFromOptions(
            { shape: 'simple-circle', icon: '🏔️', markerColor: 'blue' },
            [],
            factory,
        ) as any;
        expect(icon.options.html).toContain('🏔️');
    });

    // ── badge wrapping ──

    it('no badges: createIcon is the original stub function', () => {
        const icon = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        );
        // The ExtraMarkers stub sets createIcon to () => null
        expect(icon.createIcon()).toBeNull();
    });

    it('with badge: createIcon is replaced by a wrapper function', () => {
        const iconNoBadge = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        );
        const iconWithBadge = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [{ badge: '★', backColor: 'gold', textColor: 'black' }],
            factory,
        );
        // The wrapped function is a different reference
        expect(iconWithBadge.createIcon).not.toBe(iconNoBadge.createIcon);
    });

    it('badges do not affect the icon when badgeOptions array is empty', () => {
        const icon1 = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        );
        const icon2 = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [],
            factory,
        );
        // Both should behave identically — call createIcon and get null from stub
        expect(icon1.createIcon()).toBeNull();
        expect(icon2.createIcon()).toBeNull();
    });

    it('multiple badges each wrap createIcon once (single wrapper handles all)', () => {
        // The wrapping happens once regardless of badge count
        const iconOne = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [{ badge: 'A' }],
            factory,
        );
        const iconThree = getIconFromOptions(
            { prefix: 'fas', icon: 'fa-circle', markerColor: 'blue' },
            [{ badge: 'A' }, { badge: 'B' }, { badge: 'C' }],
            factory,
        );
        // Both have a wrapped createIcon (not the original null-returning stub)
        expect(iconOne.createIcon).not.toBe(iconThree.createIcon); // different closures
        // But both ARE wrappers (not the original stub reference)
        const originalStub = (): null => null;
        expect(iconOne.createIcon).not.toBe(originalStub);
        expect(iconThree.createIcon).not.toBe(originalStub);
    });
});

// ─── getIconFromRules ──────────────────────────────────────────────────────────

describe('getIconFromRules', () => {
    const factory = new IconFactory(document.createElement('div'));

    function mockMarker(tags: string[] = []): any {
        return {
            tags,
            extraName: null,
            fileLine: null,
            file: { name: 'test.md', path: 'test.md', basename: 'test' },
        };
    }

    it('returns [icon, opacity] tuple', () => {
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
        const result = getIconFromRules(mockMarker(), mockRulesCache, factory);
        expect(result).toHaveLength(2);
    });

    it('icon in the returned tuple is truthy', () => {
        const mockRulesCache = {
            runOn: vi.fn().mockReturnValue([
                {
                    prefix: 'fas',
                    icon: 'fa-circle',
                    markerColor: 'blue',
                    opacity: 0.8,
                },
                {},
                [],
            ]),
        } as any;
        const [icon] = getIconFromRules(mockMarker(), mockRulesCache, factory);
        expect(icon).toBeTruthy();
    });

    it('opacity in the returned tuple matches the iconOptions opacity', () => {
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
        const [, opacity] = getIconFromRules(
            mockMarker(),
            mockRulesCache,
            factory,
        );
        expect(opacity).toBe(0.42);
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

    it('badge options from runOn are passed to the icon factory', () => {
        // When runOn returns badge options, the resulting icon should have a wrapped createIcon
        const noBadgeCache = {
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
        const [iconNoBadge] = getIconFromRules(
            mockMarker(),
            noBadgeCache,
            factory,
        );
        const [iconWithBadge] = getIconFromRules(
            mockMarker(),
            withBadgeCache,
            factory,
        );
        expect(iconWithBadge.createIcon).not.toBe(iconNoBadge.createIcon);
    });

    it('prevents leaflet-extra-markers _createInner XSS by clearing icon and stripping unsafe fields', () => {
        const hostileSpec = {
            prefix: 'fas',
            icon: '"><img src=x onerror=alert(1)>',
            markerColor: 'blue',
            name: '<img src=x onerror=alert(2)>',
            number: '<script>alert(3)</script>',
            extraClasses: '"><svg onload=alert(4)>',
        } as unknown as Parameters<typeof getIconFromOptions>[0];
        const icon = getIconFromOptions(
            hostileSpec,
            [],
            factory,
        ) as unknown as {
            options: Record<string, unknown>;
        };
        expect(icon.options.icon).toBe('');
        expect(icon.options.name).toBeUndefined();
        expect(icon.options.number).toBeUndefined();
        expect(icon.options.extraClasses).toBeUndefined();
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
        } as unknown as Parameters<typeof createIconElement>[1];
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
