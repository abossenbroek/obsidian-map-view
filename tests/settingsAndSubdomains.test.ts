import { describe, it, expect } from 'vitest';
import {
    DEFAULT_SETTINGS,
    getTileSubdomains,
    removeLegacyPresets1,
    type PluginSettings,
} from '../src/settings';
import {
    sanitizeCssColor,
    getIconFromOptions,
    createIconElement,
    IconFactory,
} from '../src/markerIcons';
import { resolveJsonPath, joinVaultPath, scrubApiKeys } from '../src/utils';
import { stateFromParsedUrl } from '../src/mapState';

describe('CartoDB removal & legacy preset migration', () => {
    it('contains zero CartoDB / cartocdn sources in DEFAULT_SETTINGS', () => {
        expect(DEFAULT_SETTINGS.mapSources.length).toBeGreaterThanOrEqual(4);
        for (const source of DEFAULT_SETTINGS.mapSources) {
            expect(source.name.toLowerCase()).not.toContain('carto');
            expect(source.urlLight.toLowerCase()).not.toContain('carto');
            expect((source.urlDark ?? '').toLowerCase()).not.toContain('carto');
        }
        expect(DEFAULT_SETTINGS.mapSources[0].name).toBe('OpenStreetMap');
        expect(DEFAULT_SETTINGS.mapSources[0].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(DEFAULT_SETTINGS.mapSources[0].preset).toBe(true);
    });

    it('migrates legacy CartoDB map sources to OpenStreetMap and remaps defaultState & savedStates', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        legacy.mapSources = [
            {
                name: 'CartoDB',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
                preset: true,
            },
            {
                name: 'Custom Topo',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                maxZoom: 17,
            },
            {
                name: 'OpenStreetMap',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                maxZoom: 19,
            },
        ];
        legacy.defaultState.chosenMapSource = 1;
        legacy.savedStates = [
            {
                ...structuredClone(legacy.defaultState),
                name: 'Carto Preset',
                chosenMapSource: 0,
            },
            {
                ...structuredClone(legacy.defaultState),
                name: 'Custom Preset',
                chosenMapSource: 1,
            },
        ];

        const changed = removeLegacyPresets1(legacy);
        expect(changed).toBe(true);
        expect(legacy.mapSources.some((s) => /carto/i.test(s.name))).toBe(
            false,
        );
        expect(legacy.mapSources.some((s) => /carto/i.test(s.urlLight))).toBe(
            false,
        );
        const osmIdx = legacy.mapSources.findIndex(
            (s) => s.name === 'OpenStreetMap',
        );
        const customIdx = legacy.mapSources.findIndex(
            (s) => s.name === 'Custom Topo',
        );
        expect(osmIdx).toBeGreaterThanOrEqual(0);
        expect(customIdx).toBeGreaterThanOrEqual(0);
        expect(legacy.defaultState.chosenMapSource).toBe(customIdx);
        expect(legacy.savedStates[0].chosenMapSource).toBe(osmIdx);
        expect(legacy.savedStates[1].chosenMapSource).toBe(customIdx);
    });

    it('preserves custom light source when only urlDark points to CartoDB', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        legacy.mapSources = [
            {
                name: 'My Topo',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                urlDark:
                    'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
            },
        ];
        legacy.defaultState.chosenMapSource = 0;

        const changed = removeLegacyPresets1(legacy);
        expect(changed).toBe(true);
        const myTopoIdx = legacy.mapSources.findIndex(
            (s) => s.name === 'My Topo',
        );
        expect(myTopoIdx).toBe(1); // OpenStreetMap inserted at 0
        expect(legacy.mapSources[myTopoIdx].urlLight).toBe(
            'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[myTopoIdx].urlDark).toBeUndefined();
        expect(legacy.defaultState.chosenMapSource).toBe(1);
    });
});

describe('getTileSubdomains', () => {
    it('returns a/b/c for OpenTopoMap, OSM, and non-Google domains mentioning google.com', () => {
        expect(
            getTileSubdomains(
                'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
            ),
        ).toEqual(['a', 'b', 'c']);
        expect(
            getTileSubdomains(
                'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
            ),
        ).toEqual(['a', 'b', 'c']);
        expect(
            getTileSubdomains('https://{s}.notgoogle.com/{z}/{x}/{y}.png'),
        ).toEqual(['a', 'b', 'c']);
        expect(
            getTileSubdomains(
                'https://{s}.example.com/{z}/{x}/{y}.png?ref=google.com',
            ),
        ).toEqual(['a', 'b', 'c']);
    });

    it('returns 0..3 for Google mt{s} templates and mt0..mt3 for Google {s} templates', () => {
        expect(
            getTileSubdomains(
                'https://mt{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
            ),
        ).toEqual(['0', '1', '2', '3']);
        expect(
            getTileSubdomains(
                'https://{s}.google.com/vt/lyrs=m&x={x}&y={y}&z={z}',
            ),
        ).toEqual(['mt0', 'mt1', 'mt2', 'mt3']);
    });
});

describe('Security & hardening invariants', () => {
    it('blocks CSS injection in sanitizeCssColor while permitting valid colors', () => {
        expect(sanitizeCssColor('#ff00aa')).toBe('#ff00aa');
        expect(sanitizeCssColor('steelblue')).toBe('steelblue');
        expect(sanitizeCssColor('rgb(10, 20, 30)')).toBe('rgb(10, 20, 30)');
        expect(
            sanitizeCssColor(
                'red; background-image: url(https://evil.example/leak)',
            ),
        ).toBe('');
        expect(sanitizeCssColor('expression(alert(1))')).toBe('');
    });

    it('blocks prototype traversal in resolveJsonPath', () => {
        const obj = { nested: { safe: 'ok' } };
        expect(resolveJsonPath(obj, 'nested.safe')).toBe('ok');
        expect(resolveJsonPath(obj, '__proto__.toString')).toBeUndefined();
        expect(resolveJsonPath(obj, 'constructor.prototype')).toBeUndefined();
    });

    it('normalizes nested vault paths safely in joinVaultPath', () => {
        expect(joinVaultPath('Trips/2026', 'note.md')).toBe(
            'Trips/2026/note.md',
        );
        expect(joinVaultPath('', 'note.md')).toBe('note.md');
    });

    it('returns null instead of NaN for malformed numeric URL params', () => {
        const state = stateFromParsedUrl({
            mapZoom: 'abc',
            centerLat: 'not-a-number',
            chosenMapSource: 'xyz',
        });
        expect(state.mapZoom).toBeNull();
        expect(state.mapCenter).toBeNull();
        expect(state.chosenMapSource).toBeNull();
    });

    it('scrubs API keys from CLI error strings', () => {
        const scrubbed = scrubApiKeys(
            'Request failed: https://graphhopper.com/api/1/route?key=SUPER_SECRET_123&profile=car',
            ['SUPER_SECRET_123'],
        );
        expect(scrubbed).not.toContain('SUPER_SECRET_123');
        expect(scrubbed).toContain('[REDACTED]');
    });

    it('prevents leaflet-extra-markers _createInner XSS by clearing icon and stripping unsafe fields', () => {
        const factory = new IconFactory(document.createElement('div'));
        const hostileSpec = {
            prefix: 'fas',
            icon: '"><img src=x onerror=alert(1)>',
            markerColor: 'blue',
            name: '<img src=x onerror=alert(2)>',
            number: '<script>alert(3)</script>',
            extraClasses: '"><svg onload=alert(4)>',
        } as unknown as Parameters<typeof getIconFromOptions>[0];
        const icon = getIconFromOptions(hostileSpec, [], factory) as {
            options: Record<string, unknown>;
        };
        expect(icon.options.icon).toBe('');
        expect(icon.options.name).toBeUndefined();
        expect(icon.options.number).toBeUndefined();
        expect(icon.options.extraClasses).toBeUndefined();
    });

    it('sanitizes hostile HTML in inert document before importing into target document', () => {
        const container = document.createElement('div');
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
});
