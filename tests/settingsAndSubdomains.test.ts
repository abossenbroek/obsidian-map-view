import { describe, expect, it } from 'vitest';
import { stateFromParsedUrl } from '../src/mapState';
import { sanitizeCssColor } from '../src/markerIcons';
import {
    DEFAULT_SETTINGS,
    ensureExcludedGeoJsonPaths,
    getTileSubdomains,
    isCartoTileUrl,
    isPathExcludedByPatterns,
    migrateLegacyCartoSources,
    type PluginSettings,
    removeLegacyPresets1,
} from '../src/settings';
import { joinVaultPath, resolveJsonPath, scrubApiKeys } from '../src/utils';

describe('CartoDB removal & index-preserving legacy migration', () => {
    it('contains zero CartoDB / cartocdn sources in DEFAULT_SETTINGS', () => {
        expect(DEFAULT_SETTINGS.mapSources.length).toBeGreaterThanOrEqual(4);
        for (const source of DEFAULT_SETTINGS.mapSources) {
            expect(source.name.toLowerCase()).not.toContain('carto');
            expect(isCartoTileUrl(source.urlLight)).toBe(false);
            expect(isCartoTileUrl(source.urlDark)).toBe(false);
        }
        expect(DEFAULT_SETTINGS.mapSources[0].name).toBe('OpenStreetMap');
        expect(DEFAULT_SETTINGS.mapSources[0].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(DEFAULT_SETTINGS.mapSources[0].preset).toBe(true);
        expect(DEFAULT_SETTINGS.migratedFromCarto).toBe(false);
    });

    it('matches only true Carto hostnames via strict parsed URL matching', () => {
        expect(
            isCartoTileUrl(
                'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
            ),
        ).toBe(true);
        expect(
            isCartoTileUrl(
                'https://cartodb-basemaps-{s}.global.ssl.fastly.net/{z}/{x}/{y}.png',
            ),
        ).toBe(false);
        expect(
            isCartoTileUrl('https://a.cartodb.com/light_all/{z}/{x}/{y}.png'),
        ).toBe(true);
        expect(isCartoTileUrl('https://carto.com/tiles/{z}/{x}/{y}.png')).toBe(
            true,
        );
        expect(
            isCartoTileUrl(
                '//a.basemaps.cartocdn.com./dark_all/{z}/{x}/{y}.png',
            ),
        ).toBe(true);

        // Non-Carto URLs containing "carto" in path or unrelated hostnames must NOT match
        expect(
            isCartoTileUrl(
                'https://tiles.example.com/carto.png/{z}/{x}/{y}.png',
            ),
        ).toBe(false);
        expect(
            isCartoTileUrl('https://my.carto.example.org/{z}/{x}/{y}.png'),
        ).toBe(false);
        expect(
            isCartoTileUrl('https://notcarto.com/tiles/{z}/{x}/{y}.png'),
        ).toBe(false);
        expect(
            isCartoTileUrl('https://cartocdn.example.com/{z}/{x}/{y}.png'),
        ).toBe(false);
        expect(isCartoTileUrl('')).toBe(false);
        expect(isCartoTileUrl(undefined)).toBe(false);
        expect(isCartoTileUrl('not a valid url')).toBe(false);
    });

    it('upgrades a realistic upstream esm7 6.1.4 data.json in-place without shifting indices', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'CartoDB',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
                preset: true,
                currentMode: 'auto',
            },
            {
                name: 'OpenTopoMap',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                maxZoom: 17,
                currentMode: 'auto',
            },
            {
                name: 'Custom',
                urlLight: 'https://tiles.studio.example/aerial/{z}/{x}/{y}.png',
                maxZoom: 18,
                currentMode: 'auto',
            },
        ];
        legacy.defaultState.chosenMapSource = 0;
        legacy.savedStates = [
            {
                ...structuredClone(legacy.defaultState),
                name: 'Default Base Preset',
                chosenMapSource: 0,
            },
            {
                ...structuredClone(legacy.defaultState),
                name: 'Topo Fieldwork Preset',
                chosenMapSource: 1,
            },
            {
                ...structuredClone(legacy.defaultState),
                name: 'Custom Aerial Preset',
                chosenMapSource: 2,
            },
        ];

        // Simulated inline note codeblock references (`chosenMapSource: 1` and `2`)
        const noteCodeblockTopoIdx = 1;
        const noteCodeblockCustomIdx = 2;

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: true,
            replacedSources: 1,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        });
        expect(legacy.migratedFromCarto).toBe(true);
        expect(legacy.mapSources).toHaveLength(3);

        // Index 0 replaced in-place with OpenStreetMap preserving preset: true
        expect(legacy.mapSources[0].name).toBe('OpenStreetMap');
        expect(legacy.mapSources[0].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[0].preset).toBe(true);

        // Indices 1 and 2 untouched — saved states & note codeblocks stay valid
        expect(legacy.mapSources[noteCodeblockTopoIdx].name).toBe(
            'OpenTopoMap',
        );
        expect(legacy.mapSources[noteCodeblockCustomIdx].name).toBe('Custom');
        expect(legacy.defaultState.chosenMapSource).toBe(0);
        expect(legacy.savedStates[0].chosenMapSource).toBe(0);
        expect(legacy.savedStates[1].chosenMapSource).toBe(1);
        expect(legacy.savedStates[2].chosenMapSource).toBe(2);
    });

    it('never injects OpenStreetMap into a non-empty self-hosted custom tile list', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'MyPrivateTileServer',
                urlLight: 'https://tiles.internal.lan/osm/{z}/{x}/{y}.png',
                maxZoom: 18,
            },
        ];
        legacy.defaultState.chosenMapSource = 0;

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: false,
            replacedSources: 0,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        });
        expect(legacy.migratedFromCarto).toBe(true);
        expect(legacy.mapSources).toHaveLength(1);
        expect(legacy.mapSources[0].name).toBe('MyPrivateTileServer');
        expect(legacy.defaultState.chosenMapSource).toBe(0);
    });

    it('leaves non-Carto URLs containing carto in path or non-Carto hostnames untouched', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'Path Carto Tiles',
                urlLight: 'https://tiles.example.com/carto.png/{z}/{x}/{y}.png',
            },
            {
                name: 'Subdomain Example Tiles',
                urlLight: 'https://my.carto.example.org/{z}/{x}/{y}.png',
                urlDark:
                    'https://my.carto.example.org/dark/carto.png/{z}/{x}/{y}.png',
            },
        ];
        legacy.defaultState.chosenMapSource = 1;

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: false,
            replacedSources: 0,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        });
        expect(legacy.mapSources).toHaveLength(2);
        expect(legacy.mapSources[0].urlLight).toBe(
            'https://tiles.example.com/carto.png/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[1].urlLight).toBe(
            'https://my.carto.example.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[1].urlDark).toBe(
            'https://my.carto.example.org/dark/carto.png/{z}/{x}/{y}.png',
        );
        expect(legacy.defaultState.chosenMapSource).toBe(1);
    });

    it('clears urlDark in-place when only urlDark points to CartoDB without shifting index', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'My Topo',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                urlDark:
                    'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',
            },
        ];
        legacy.defaultState.chosenMapSource = 0;

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: true,
            replacedSources: 0,
            clearedDarkUrls: 1,
            populatedEmpty: false,
        });
        expect(legacy.mapSources).toHaveLength(1);
        expect(legacy.mapSources[0].name).toBe('My Topo');
        expect(legacy.mapSources[0].urlLight).toBe(
            'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[0].urlDark).toBeUndefined();
        expect(legacy.defaultState.chosenMapSource).toBe(0);
    });

    it('replaces non-zero CartoDB entries in-place while preserving surrounding indices and non-Carto dark URLs', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'MyCustom',
                urlLight: 'https://tiles.custom.example/{z}/{x}/{y}.png',
            },
            {
                name: 'CartoDB',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
                urlDark: 'https://tiles.custom.example/dark/{z}/{x}/{y}.png',
            },
            {
                name: 'Esri',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            },
        ];
        legacy.defaultState.chosenMapSource = 2;

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: true,
            replacedSources: 1,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        });
        expect(legacy.mapSources).toHaveLength(3);
        expect(legacy.mapSources[0].name).toBe('MyCustom');
        expect(legacy.mapSources[1].name).toBe('OpenStreetMap');
        expect(legacy.mapSources[1].urlLight).toBe(
            'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[1].urlDark).toBe(
            'https://tiles.custom.example/dark/{z}/{x}/{y}.png',
        );
        expect(legacy.mapSources[1].preset).toBeUndefined();
        expect(legacy.mapSources[2].name).toBe('Esri');
        expect(legacy.defaultState.chosenMapSource).toBe(2);
    });

    it('populates OpenStreetMap at index 0 when mapSources is empty and clamps invalid indices', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [];
        legacy.defaultState.chosenMapSource = 4;
        legacy.savedStates = [
            {
                ...structuredClone(legacy.defaultState),
                name: 'Out of bounds',
                chosenMapSource: -2,
            },
        ];

        const report = migrateLegacyCartoSources(legacy);
        expect(report).toEqual({
            changed: true,
            replacedSources: 0,
            clearedDarkUrls: 0,
            populatedEmpty: true,
        });
        expect(legacy.mapSources).toHaveLength(1);
        expect(legacy.mapSources[0].name).toBe('OpenStreetMap');
        expect(legacy.defaultState.chosenMapSource).toBe(0);
        expect(legacy.savedStates[0].chosenMapSource).toBe(0);
    });

    it('is idempotent once migratedFromCarto is true', () => {
        const settings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        settings.migratedFromCarto = true;
        settings.mapSources = [
            {
                name: 'Intentional User Override',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
            },
        ];

        const report = migrateLegacyCartoSources(settings);
        expect(report).toEqual({
            changed: false,
            replacedSources: 0,
            clearedDarkUrls: 0,
            populatedEmpty: false,
        });
        expect(settings.mapSources[0].name).toBe('Intentional User Override');
    });

    it('runs index-preserving Carto migration via removeLegacyPresets1', () => {
        const legacy: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete legacy.migratedFromCarto;
        legacy.mapSources = [
            {
                name: 'CartoDB',
                urlLight:
                    'https://{s}.basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}{r}.png',
                preset: true,
            },
            {
                name: 'OpenTopoMap',
                urlLight: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
                maxZoom: 17,
            },
        ];
        legacy.defaultState.chosenMapSource = 1;

        expect(removeLegacyPresets1(legacy)).toBe(true);
        expect(legacy.mapSources[0].name).toBe('OpenStreetMap');
        expect(legacy.mapSources[1].name).toBe('OpenTopoMap');
        expect(legacy.defaultState.chosenMapSource).toBe(1);
        // Second invocation is a no-op
        expect(removeLegacyPresets1(legacy)).toBe(false);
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
});

describe('excludedGeoJsonPaths defaults, matching & migration', () => {
    it('defaults to [] in DEFAULT_SETTINGS so third-party vaults never silently drop files on upgrade', () => {
        expect(DEFAULT_SETTINGS.excludedGeoJsonPaths).toEqual([]);
    });

    it('matches nested segments, root prefixes, Windows backslashes, globs, and exact segments without over-matching single letters', () => {
        expect(
            isPathExcludedByPatterns(
                '1. Projects/Secunda/Research/_sources/gee/file.geojson',
                ['_sources/'],
            ),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('_sources/raw.geojson', ['_sources/']),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns(
                '1. Projects\\Secunda\\Research\\_sources\\gee\\file.geojson',
                ['_sources/'],
            ),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns(
                '1. Projects/Secunda/Research/_SOURCES/raw.geojson',
                ['_sources/'],
            ),
        ).toBe(true);
        // Directory pattern ending in '/' respects path-segment boundaries
        expect(
            isPathExcludedByPatterns(
                '1. Projects/Secunda/my_sources/file.geojson',
                ['_sources/'],
            ),
        ).toBe(false);
        expect(
            isPathExcludedByPatterns(
                '1. Projects/Secunda/Research/secunda_plumes.geojson',
                ['_sources/'],
            ),
        ).toBe(false);
        // Plain patterns without wildcards match exact path segments or multi-segment subpaths (NOT single-char substrings!)
        expect(isPathExcludedByPatterns('Secunda/map.geojson', ['a'])).toBe(
            false,
        );
        expect(
            isPathExcludedByPatterns(
                '1. Projects/Secunda/_sources/raw_dump.geojson',
                ['_sources'],
            ),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('4. Archive/raw_dump.geojson', [
                'raw_dump.geojson',
            ]),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('4. Archive/raw_dump.geojson', [
                '4. Archive/raw_dump.geojson',
            ]),
        ).toBe(true);
        // Glob patterns match segments or full paths cleanly
        expect(
            isPathExcludedByPatterns('4. Archive/secunda_raw.geojson', [
                '*_raw.geojson',
            ]),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('research/gee/plume.geojson', [
                'research/*/*.geojson',
            ]),
        ).toBe(true);
        // Empty or undefined pattern lists exclude nothing
        expect(isPathExcludedByPatterns('_sources/raw.geojson', [])).toBe(
            false,
        );
        expect(
            isPathExcludedByPatterns('_sources/raw.geojson', undefined),
        ).toBe(false);
    });

    it('handles trailing-slash directory globs and zero-segment **/ prefixes without ReDoS', () => {
        // **/_sources/ matches both root-level and deeply nested _sources/ directories
        expect(
            isPathExcludedByPatterns('_sources/x.geojson', ['**/_sources/']),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('a/_sources/x.geojson', ['**/_sources/']),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('a/b/_sources/sub/x.geojson', [
                '**/_sources/',
            ]),
        ).toBe(true);
        expect(isPathExcludedByPatterns('_sources', ['**/_sources/'])).toBe(
            false,
        );
        expect(
            isPathExcludedByPatterns('a/my_sources/x.geojson', [
                '**/_sources/',
            ]),
        ).toBe(false);

        // **/_sources/*.geojson matches BOTH nested and root-level _sources/
        expect(
            isPathExcludedByPatterns('_sources/x.geojson', [
                '**/_sources/*.geojson',
            ]),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('a/b/_sources/x.geojson', [
                '**/_sources/*.geojson',
            ]),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('_sources/sub/x.geojson', [
                '**/_sources/*.geojson',
            ]),
        ).toBe(false);

        // */raw/ matches one leading directory segment before raw/
        expect(
            isPathExcludedByPatterns('project/raw/file.geojson', ['*/raw/']),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('project/raw/sub/file.geojson', [
                '*/raw/',
            ]),
        ).toBe(true);
        expect(isPathExcludedByPatterns('raw/file.geojson', ['*/raw/'])).toBe(
            false,
        );
        expect(
            isPathExcludedByPatterns('a/b/raw/file.geojson', ['*/raw/']),
        ).toBe(false);

        // Single-segment trailing-slash globs (draft_*/, 202?/) match directory segments only
        expect(
            isPathExcludedByPatterns('draft_1/map.geojson', ['draft_*/']),
        ).toBe(true);
        expect(
            isPathExcludedByPatterns('projects/draft_old/sub/map.geojson', [
                'draft_*/',
            ]),
        ).toBe(true);
        expect(isPathExcludedByPatterns('draft_1.geojson', ['draft_*/'])).toBe(
            false,
        );
        expect(
            isPathExcludedByPatterns('projects/draft_1.geojson', ['draft_*/']),
        ).toBe(false);

        expect(isPathExcludedByPatterns('2026/map.geojson', ['202?/'])).toBe(
            true,
        );
        expect(
            isPathExcludedByPatterns('archive/2024/sub/map.geojson', ['202?/']),
        ).toBe(true);
        expect(isPathExcludedByPatterns('20260/map.geojson', ['202?/'])).toBe(
            false,
        );
        expect(isPathExcludedByPatterns('2026.geojson', ['202?/'])).toBe(false);

        // Adversarial repeated **/ stays polynomial (< 25ms)
        const deepPath = Array.from({ length: 40 }, () => 'a').join('/') + '/b';
        const hostilePattern =
            Array.from({ length: 20 }, () => '**').join('/') +
            '/nomatch.geojson';
        const t0 = performance.now();
        expect(isPathExcludedByPatterns(deepPath, [hostilePattern])).toBe(
            false,
        );
        expect(performance.now() - t0).toBeLessThan(25);
    });

    it('backfills missing excludedGeoJsonPaths to [] while preserving explicit user arrays', () => {
        const legacy = structuredClone(DEFAULT_SETTINGS) as PluginSettings & {
            excludedGeoJsonPaths?: string[];
        };
        delete legacy.excludedGeoJsonPaths;
        expect(ensureExcludedGeoJsonPaths(legacy)).toBe(true);
        expect(legacy.excludedGeoJsonPaths).toEqual([]);

        const configured = structuredClone(DEFAULT_SETTINGS);
        configured.excludedGeoJsonPaths = ['_sources/'];
        expect(ensureExcludedGeoJsonPaths(configured)).toBe(false);
        expect(configured.excludedGeoJsonPaths).toEqual(['_sources/']);
    });
});
