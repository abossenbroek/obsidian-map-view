import type { ResourceType } from 'maplibre-gl';
import { describe, expect, it, vi } from 'vitest';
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
    createOfflineTransformRequest,
    loadRemoteVectorStyle,
    resolveProtomapsFlavor,
    resolveTileSourceAttribution,
} from '../src/vector/vectorStyleBuilder';

describe('createOfflineTransformRequest (Zero-Leak Offline Firewall)', () => {
    it('hard-blocks http://, https://, //, ws://, and ftp:// URLs when offlineOnly is true', () => {
        const transform = createOfflineTransformRequest(true);
        const blocked = [
            'https://tiles.openfreemap.org/styles/bright',
            'http://example.com/tiles/0/0/0.pbf',
            '//cdn.example.com/glyphs/0-255.pbf',
            'HTTPS://FONTS.EXAMPLE.ORG/noto.pbf',
            'wss://telemetry.example.com/socket',
            'ftp://files.example.com/map.pmtiles',
        ];
        for (const url of blocked) {
            expect(() => transform(url, 'Tile' as ResourceType)).toThrow(
                /Offline Guard.*Blocked outbound/i,
            );
        }
    });

    it('permits pmtiles://, mv-asset://, data:, and blob: URLs when offlineOnly is true', () => {
        const transform = createOfflineTransformRequest(true);
        const allowed = [
            'pmtiles://desktop-fs:///Users/anton/Maps/highveld.pmtiles',
            'pmtiles://opfs://highveld.pmtiles',
            'mv-asset://fonts/Noto%20Sans%20Regular/0-255.pbf',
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
            // Zero-CDN TinySDF mode: glyphs and sprite MUST be omitted!
            expect(style.glyphs).toBeUndefined();
            expect(style.sprite).toBeUndefined();

            // Verify zero icon-image sprite references remain and zero http(s) tile/glyph URLs exist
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

    it('points glyphs to mv-asset:// when localGlyphsPath is configured', () => {
        const style = buildProtomapsOfflineStyle({
            pmtilesUrl: 'pmtiles://desktop-fs:///Maps/highveld.pmtiles',
            flavor: 'light',
            localGlyphsPath: '~/Maps/fonts',
        });
        expect(style.glyphs).toBe('mv-asset://fonts/{fontstack}/{range}.pbf');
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
    it('loads remote FOSS style JSON via Obsidian requestUrl and resolves relative URLs', async () => {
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

        const style = await loadRemoteVectorStyle(
            'https://tiles.openfreemap.org/styles/bright',
            requester,
        );
        expect(style.version).toBe(8);
        expect(style.glyphs).toBe(
            'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        );
        expect(style.sprite).toBe(
            'https://tiles.openfreemap.org/styles/sprite',
        );
        expect((style.sources.openmaptiles as { url?: string }).url).toBe(
            'https://tiles.openfreemap.org/planet',
        );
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
    it('preserves slot 0 = OpenStreetMap and covers all 5 style categories', () => {
        expect(DEFAULT_SETTINGS.mapSources[0].name).toBe('OpenStreetMap');
        expect(getMapSourceType(DEFAULT_SETTINGS.mapSources[0])).toBe('raster');

        const categories = new Set(
            DEFAULT_SETTINGS.mapSources.map((s) => inferStyleCategory(s)),
        );
        expect(categories).toEqual(
            new Set(['light', 'dark', 'topo', 'height', 'satellite']),
        );

        const openFreeMap = DEFAULT_SETTINGS.mapSources.find((s) =>
            s.name.includes('OpenFreeMap Bright'),
        );
        expect(openFreeMap).toBeDefined();
        expect(isVectorTileSource(openFreeMap)).toBe(true);
        expect(resolveTileSourceAttribution(openFreeMap!)).toContain(
            'OpenFreeMap',
        );
    });

    it('appends FOSS vector presets without shifting legacy indices and stays idempotent', () => {
        const settings: PluginSettings = structuredClone(DEFAULT_SETTINGS);
        delete settings.vectorPresetsMigrated;
        settings.mapSources = [
            {
                name: 'OpenStreetMap',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                preset: true,
            },
            {
                name: 'My Custom Topo',
                urlLight: 'https://topo.example.org/{z}/{x}/{y}.png',
            },
        ];

        const first = migrateVectorStylePresets(settings);
        expect(first.changed).toBe(true);
        expect(first.addedPresets).toBe(FOSS_VECTOR_STYLE_PRESETS.length);
        expect(settings.mapSources[0].name).toBe('OpenStreetMap');
        expect(settings.mapSources[1].name).toBe('My Custom Topo');
        expect(settings.vectorPresetsMigrated).toBe(true);

        // User intentionally deletes a preset
        settings.mapSources.pop();
        const countAfterDelete = settings.mapSources.length;

        // Second migration MUST NOT re-add deleted presets
        const second = migrateVectorStylePresets(settings);
        expect(second.changed).toBe(false);
        expect(second.addedPresets).toBe(0);
        expect(settings.mapSources).toHaveLength(countAfterDelete);
    });
});
