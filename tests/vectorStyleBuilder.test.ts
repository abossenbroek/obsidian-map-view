import type { ResourceType } from 'maplibre-gl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_SETTINGS,
    FOSS_VECTOR_STYLE_PRESETS,
    getMapSourceType,
    inferStyleCategory,
    isVectorTileSource,
    migrateVectorStylePresets,
    type PluginSettings,
    type ProtomapsFlavor,
} from '../src/settings';
import {
    buildHybridRasterVectorStyle,
    buildProtomapsOfflineStyle,
    clearRemoteStyleCache,
    createOfflineTransformRequest,
    loadRemoteVectorStyle,
    resolveProtomapsFlavor,
    resolveTileSourceAttribution,
} from '../src/vector/vectorStyleBuilder';

describe('createOfflineTransformRequest (Strict Allowlist Offline Firewall)', () => {
    it('hard-blocks every remote, relative, obfuscated, and control-char URL when offlineOnly is true', () => {
        const transform = createOfflineTransformRequest(true);
        const blocked = [
            'https://tiles.openfreemap.org/styles/bright',
            'http://example.com/tiles/0/0/0.pbf',
            'https:/tiles.openfreemap.org/styles/bright',
            'https:\\\\tiles.openfreemap.org/styles/bright',
            '//cdn.example.com/glyphs/0-255.pbf',
            '/relative/tiles/0/0/0.pbf',
            'tiles/0/0/0.pbf',
            'pmtiles://https://build.protomaps.com/20261205.pmtiles',
            'ht\ttp://example.com/tiles/0/0/0.pbf',
            'pmtiles://opfs://bad\n.pmtiles',
            'HTTPS://FONTS.EXAMPLE.ORG/noto.pbf',
            'wss://telemetry.example.com/socket',
            'ftp://files.example.com/map.pmtiles',
            '',
        ];
        for (const url of blocked) {
            expect(() => transform(url, 'Tile' as ResourceType)).toThrow(
                /Offline Guard.*Blocked outbound/i,
            );
        }
    });

    it('permits ONLY local pmtiles://(desktop-fs|opfs|vault-mem)://, mv-asset://, data:, and blob: URLs when offlineOnly is true', () => {
        const transform = createOfflineTransformRequest(true);
        const allowed = [
            'pmtiles://desktop-fs:///Users/anton/Maps/highveld.pmtiles',
            'pmtiles://opfs://highveld.pmtiles',
            'pmtiles://vault-mem://_maps/site.pmtiles',
            'mv-asset://fonts/r1/Noto%20Sans%20Regular/0-255.pbf',
            'data:image/png;base64,AAAA',
            'blob:app://obsidian.md/worker-123',
        ];
        for (const url of allowed) {
            expect(transform(url, 'Tile' as ResourceType)).toEqual({ url });
        }
    });

    it('permits https:// URLs when offlineOnly is false', () => {
        const transform = createOfflineTransformRequest(false);
        const url = 'https://tiles.openfreemap.org/planet/20261205/0/0/0.pbf';
        expect(transform(url, 'Tile' as ResourceType)).toEqual({ url });
    });
});

describe('buildProtomapsOfflineStyle (@protomaps/basemaps + TinySDF zero-CDN)', () => {
    const flavors: ProtomapsFlavor[] = [
        'light',
        'dark',
        'grayscale',
        'white',
        'black',
    ];

    it.each(flavors)(
        'generates a complete MapLibre v8 offline style for flavor "%s" with zero external URLs',
        (flavor) => {
            const style = buildProtomapsOfflineStyle({
                pmtilesUrl: 'pmtiles://opfs://highveld.pmtiles',
                flavor,
                isDark: false,
            });

            expect(style.version).toBe(8);
            expect(style.sources.protomaps).toBeDefined();
            expect((style.sources.protomaps as { url?: string }).url).toBe(
                'pmtiles://opfs://highveld.pmtiles',
            );
            expect(style.layers.length).toBeGreaterThan(20);
            expect(style.glyphs).toBeUndefined();
            expect(style.sprite).toBeUndefined();

            for (const layer of style.layers) {
                if (layer.type === 'symbol' && layer.layout) {
                    expect(
                        'icon-image' in
                            (layer.layout as Record<string, unknown>),
                    ).toBe(false);
                }
            }
        },
    );

    it('uses per-source glyphsProtocolTemplate when provided', () => {
        const style = buildProtomapsOfflineStyle({
            pmtilesUrl: 'pmtiles://desktop-fs:///Maps/highveld.pmtiles',
            flavor: 'light',
            glyphsProtocolTemplate:
                'mv-asset://fonts/r42/{fontstack}/{range}.pbf',
        });
        expect(style.glyphs).toBe(
            'mv-asset://fonts/r42/{fontstack}/{range}.pbf',
        );
        expect(style.sprite).toBeUndefined();
    });

    it('swaps light->dark and white->black automatically in dark mode', () => {
        expect(resolveProtomapsFlavor('light', true)).toBe('dark');
        expect(resolveProtomapsFlavor('white', true)).toBe('black');
        expect(resolveProtomapsFlavor('grayscale', true)).toBe('grayscale');
        expect(resolveProtomapsFlavor('dark', false)).toBe('dark');
        expect(resolveProtomapsFlavor(undefined, true)).toBe('dark');
        expect(resolveProtomapsFlavor(undefined, false)).toBe('light');
    });
});

describe('loadRemoteVectorStyle & buildHybridRasterVectorStyle', () => {
    beforeEach(() => {
        clearRemoteStyleCache();
    });

    it('normalizes relative url AND sources[id].tiles[] entries and caches cloned results', async () => {
        const requester = vi.fn().mockResolvedValue({
            status: 200,
            text: '',
            json: {
                version: 8,
                glyphs: '../fonts/{fontstack}/{range}.pbf',
                sprite: './sprite',
                sources: {
                    openmaptiles: {
                        type: 'vector',
                        url: '/planet',
                    },
                    versatiles_osm: {
                        type: 'vector',
                        tiles: ['../tiles/osm/{z}/{x}/{y}.pbf'],
                    },
                },
                layers: [
                    { id: 'background', type: 'background' },
                    {
                        id: 'place_city',
                        type: 'symbol',
                        source: 'openmaptiles',
                    },
                ],
            },
        });

        const url =
            'https://tiles.versatiles.org/assets/styles/eclipse/style.json';
        const style1 = await loadRemoteVectorStyle(url, requester);
        expect(style1.version).toBe(8);
        expect(style1.glyphs).toBe(
            'https://tiles.versatiles.org/assets/styles/fonts/{fontstack}/{range}.pbf',
        );
        expect(style1.sprite).toBe(
            'https://tiles.versatiles.org/assets/styles/eclipse/sprite',
        );
        expect((style1.sources.openmaptiles as { url?: string }).url).toBe(
            'https://tiles.versatiles.org/planet',
        );
        expect(
            (style1.sources.versatiles_osm as { tiles?: string[] }).tiles,
        ).toEqual([
            'https://tiles.versatiles.org/assets/styles/tiles/osm/{z}/{x}/{y}.pbf',
        ]);

        // Mutate returned copy and confirm second call hits cache without refetching or leaking mutation
        style1.name = 'MUTATED';
        const style2 = await loadRemoteVectorStyle(url, requester);
        expect(requester).toHaveBeenCalledTimes(1);
        expect(style2.name).not.toBe('MUTATED');
    });

    it('handles Obsidian throwing response.json getter on HTML captive-portal HTTP 200 cleanly', async () => {
        const requester = vi.fn().mockResolvedValue({
            status: 200,
            text: '<html><body>Captive Portal Login</body></html>',
            get json(): unknown {
                throw new SyntaxError('Unexpected token < in JSON');
            },
        });

        await expect(
            loadRemoteVectorStyle(
                'https://tiles.openfreemap.org/styles/bright',
                requester,
            ),
        ).rejects.toThrow(/Invalid JSON in vector map style/i);
    });

    it('composes hybrid satellite + transparent vector labels and strips opaque fill/background layers', async () => {
        const requester = vi.fn().mockResolvedValue({
            status: 200,
            text: '',
            json: {
                version: 8,
                glyphs: 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
                sources: {
                    openmaptiles: {
                        type: 'vector',
                        url: 'https://tiles.openfreemap.org/planet',
                    },
                },
                layers: [
                    { id: 'background', type: 'background' },
                    { id: 'landcover', type: 'fill', source: 'openmaptiles' },
                    {
                        id: 'highway_primary',
                        type: 'line',
                        source: 'openmaptiles',
                    },
                    {
                        id: 'place_town',
                        type: 'symbol',
                        source: 'openmaptiles',
                    },
                ],
            },
        });

        const style = await buildHybridRasterVectorStyle({
            rasterTileUrl:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
            requester,
        });

        expect(style.layers[0].id).toBe('mv-hybrid-raster-layer');
        const layerIds = style.layers.map((l) => l.id);
        expect(layerIds).toContain('highway_primary');
        expect(layerIds).toContain('place_town');
        expect(layerIds).not.toContain('background');
        expect(layerIds).not.toContain('landcover');
    });

    it('gracefully falls back to base raster imagery when hybrid label fetch fails offline', async () => {
        const requester = vi.fn().mockRejectedValue(new Error('offline'));
        const style = await buildHybridRasterVectorStyle({
            rasterTileUrl:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Shaded_Relief/MapServer/tile/{z}/{y}/{x}',
            hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
            requester,
        });
        expect(style.layers).toHaveLength(1);
        expect(style.layers[0].id).toBe('mv-hybrid-raster-layer');
    });
});

describe('5-Style Basemap Presets & Idempotent Migration', () => {
    it('preserves slot 0 = OpenStreetMap, covers all 5 categories, and keeps Light/Topo distinct in dark mode', () => {
        expect(DEFAULT_SETTINGS.mapSources[0].name).toBe('OpenStreetMap');
        expect(getMapSourceType(DEFAULT_SETTINGS.mapSources[0])).toBe('raster');

        const categories = new Set(
            DEFAULT_SETTINGS.mapSources.map((s) => inferStyleCategory(s)),
        );
        expect(categories).toEqual(
            new Set(['light', 'dark', 'topo', 'height', 'satellite']),
        );

        const bright = DEFAULT_SETTINGS.mapSources.find((s) =>
            s.name.includes('OpenFreeMap Bright'),
        );
        const liberty = DEFAULT_SETTINGS.mapSources.find((s) =>
            s.name.includes('OpenFreeMap Liberty'),
        );
        const relief = DEFAULT_SETTINGS.mapSources.find((s) =>
            s.name.includes('Terrain Relief'),
        );
        const satHybrid = DEFAULT_SETTINGS.mapSources.find((s) =>
            s.name.includes('Satellite Imagery'),
        );

        expect(bright).toBeDefined();
        expect(bright?.urlDark).toBeUndefined();
        expect(liberty).toBeDefined();
        expect(liberty?.urlDark).toBeUndefined();
        expect(isVectorTileSource(bright)).toBe(true);
        expect(resolveTileSourceAttribution(bright!)).toContain('OpenFreeMap');
        expect(resolveTileSourceAttribution(relief!)).toContain(
            'World Shaded Relief',
        );
        expect(resolveTileSourceAttribution(satHybrid!)).toContain(
            'World Imagery',
        );
    });

    it('appends FOSS vector presets without shifting legacy indices, leaves custom sources un-guessed, and stays idempotent', () => {
        const settings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete settings.vectorPresetsMigrated;
        settings.mapSources = [
            {
                name: 'OpenStreetMap',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                preset: true,
            },
            {
                name: 'My Custom Studio Tiles',
                urlLight: 'https://tiles.studio.example/{z}/{x}/{y}.png',
            },
        ];

        const first = migrateVectorStylePresets(settings);
        expect(first.changed).toBe(true);
        expect(first.addedPresets).toBe(FOSS_VECTOR_STYLE_PRESETS.length);
        expect(settings.mapSources[0].name).toBe('OpenStreetMap');
        expect(settings.mapSources[0].styleCategory).toBe('light');
        // Custom user source must NOT get a speculative guessed styleCategory persisted
        expect(settings.mapSources[1].name).toBe('My Custom Studio Tiles');
        expect(settings.mapSources[1].styleCategory).toBeUndefined();
        expect(settings.vectorPresetsMigrated).toBe(true);

        // User intentionally deletes a preset -> second run MUST NOT re-add it
        settings.mapSources.pop();
        const countAfterDelete = settings.mapSources.length;
        const second = migrateVectorStylePresets(settings);
        expect(second.changed).toBe(false);
        expect(second.addedPresets).toBe(0);
        expect(settings.mapSources).toHaveLength(countAfterDelete);
    });
});
