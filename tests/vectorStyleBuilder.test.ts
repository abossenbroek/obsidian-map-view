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
    BASEMAP_BACKGROUND_LAYER_ID,
    BASEMAP_HYBRID_LAYER_PREFIX,
    BASEMAP_HYBRID_PMTILES_SOURCE_ID,
    BASEMAP_LAYER_PREFIX,
    BASEMAP_PMTILES_SOURCE_ID,
    BASEMAP_RASTER_LAYER_ID,
    BASEMAP_RASTER_SOURCE_ID,
    buildHybridRasterVectorStyle,
    buildPersistentBasemapBundle,
    buildProtomapsOfflineStyle,
    clearRemoteStyleCache,
    createOfflineTransformRequest,
    createPersistentRootStyle,
    loadRemoteVectorStyle,
    OVERLAY_ANCHOR_LAYER_ID,
    redactUrlQuery,
    resolvePersistentBasemapBundle,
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

describe('createPersistentRootStyle & buildPersistentBasemapBundle (Unified v7 Basemaps)', () => {
    beforeEach(() => {
        clearRemoteStyleCache();
    });

    it('creates a minimal persistent root style with mv-base-bg and invisible mv-overlay-anchor', () => {
        const lightRoot = createPersistentRootStyle(false);
        const darkRoot = createPersistentRootStyle(true);

        expect(lightRoot.version).toBe(8);
        expect(lightRoot.sources).toEqual({});
        expect(lightRoot.layers.map((l) => l.id)).toEqual([
            BASEMAP_BACKGROUND_LAYER_ID,
            OVERLAY_ANCHOR_LAYER_ID,
        ]);
        expect(lightRoot.layers[0].type).toBe('background');
        expect(lightRoot.layers[1].type).toBe('background');
        expect(
            (lightRoot.layers[1].paint as Record<string, unknown>)[
                'background-opacity'
            ],
        ).toBe(0);
        expect(
            (lightRoot.layers[0].paint as Record<string, unknown>)[
                'background-color'
            ],
        ).not.toBe(
            (darkRoot.layers[0].paint as Record<string, unknown>)[
                'background-color'
            ],
        );
    });

    it('permits mv-offline:// through createOfflineTransformRequest(true)', () => {
        const transform = createOfflineTransformRequest(true);
        const url = 'mv-offline://tile.openstreetmap.org-deadbeef/12/2103/1346';
        expect(transform(url, 'Tile' as ResourceType)).toEqual({ url });
    });

    it('builds persistent-swap bundles for Satellite (CD:NGI / ESRI) and OSM/OpenTopoMap rasters with tileSize=256 and WebGL dark dimming', () => {
        const cdngiSat = {
            name: 'CD:NGI 50cm Aerial',
            type: 'raster' as const,
            styleCategory: 'satellite' as const,
            urlLight:
                'https://aerial.openstreetmap.org.za/ngi-aerial/{z}/{x}/{y}.jpg',
            maxZoom: 18,
        };

        const satDay = buildPersistentBasemapBundle(cdngiSat, false, {
            useOfflineProtocol: true,
            offlineSourceKey: 'cdngi-za',
        });
        expect(satDay.mode).toBe('persistent-swap');
        expect(satDay.isHybrid).toBe(false);
        expect(satDay.attribution).toContain('CD:NGI');
        expect(satDay.maxZoom).toBe(18);
        const satSrc = satDay.sources[BASEMAP_RASTER_SOURCE_ID] as {
            type: string;
            tileSize: number;
            tiles: string[];
        };
        expect(satSrc.type).toBe('raster');
        expect(satSrc.tileSize).toBe(256);
        expect(satSrc.tiles).toEqual(['mv-offline://cdngi-za/{z}/{x}/{y}']);
        expect(satDay.layers).toHaveLength(1);
        expect(satDay.layers[0].id).toBe(BASEMAP_RASTER_LAYER_ID);
        expect(
            (satDay.layers[0].paint as Record<string, unknown>)[
                'raster-brightness-max'
            ],
        ).toBeUndefined();

        // Dark mode uses subtle WebGL raster-brightness-max dimming without CSS inversion
        const satDark = buildPersistentBasemapBundle(cdngiSat, true, {
            rasterOpacity: 0.95,
        });
        expect(
            (satDark.layers[0].paint as Record<string, unknown>)[
                'raster-opacity'
            ],
        ).toBe(0.95);
        expect(
            (satDark.layers[0].paint as Record<string, unknown>)[
                'raster-brightness-max'
            ],
        ).toBe(0.9);

        // OSM raster expands {s} subdomains and applies stronger dark dimming when no urlDark
        const osmSource = {
            name: 'OpenStreetMap',
            type: 'raster' as const,
            styleCategory: 'light' as const,
            urlLight: 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
            maxZoom: 19,
        };
        const osmDark = buildPersistentBasemapBundle(osmSource, true);
        expect(osmDark.mode).toBe('persistent-swap');
        const osmSrc = osmDark.sources[BASEMAP_RASTER_SOURCE_ID] as {
            tileSize: number;
            tiles: string[];
        };
        expect(osmSrc.tileSize).toBe(256);
        expect(osmSrc.tiles).toHaveLength(3);
        expect(
            (osmDark.layers[0].paint as Record<string, unknown>)[
                'raster-brightness-max'
            ],
        ).toBe(0.78);
    });

    it('builds persistent-swap PMTiles vector bundle with all layers prefixed mv-base- and remapped source', () => {
        const pmSource = {
            name: 'Highveld Offline PMTiles',
            type: 'pmtiles' as const,
            urlLight: 'opfs://highveld.pmtiles',
            vectorFlavor: 'light' as const,
            offlineOnly: true,
            maxZoom: 15,
        };

        const bundle = buildPersistentBasemapBundle(pmSource, true, {
            pmtilesUrl: 'pmtiles://opfs://highveld.pmtiles',
            glyphsProtocolTemplate:
                'mv-asset://fonts/r7/{fontstack}/{range}.pbf',
        });

        expect(bundle.mode).toBe('persistent-swap');
        expect(bundle.isHybrid).toBe(false);
        expect(bundle.offlineOnly).toBe(true);
        expect(bundle.glyphs).toBe(
            'mv-asset://fonts/r7/{fontstack}/{range}.pbf',
        );
        expect(bundle.sources[BASEMAP_PMTILES_SOURCE_ID]).toBeDefined();
        expect(bundle.layers.length).toBeGreaterThan(20);
        for (const layer of bundle.layers) {
            expect(layer.id.startsWith(BASEMAP_LAYER_PREFIX)).toBe(true);
            if ('source' in layer && layer.source) {
                expect(layer.source).toBe(BASEMAP_PMTILES_SOURCE_ID);
            }
        }
    });

    it('builds Hybrid Satellite + Vector overlay bundle (both PMTiles offline hybrid and remote FOSS hybrid) with controllable opacity', async () => {
        // 1. Offline Hybrid Satellite (mv-offline://) + PMTiles roads/boundaries/labels
        const hybridSource = {
            name: 'Satellite + Offline PMTiles Labels',
            type: 'hybrid' as const,
            styleCategory: 'satellite' as const,
            urlLight:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            offlineOnly: true,
            maxZoom: 19,
        };

        const pmHybrid = buildPersistentBasemapBundle(hybridSource, false, {
            useOfflineProtocol: true,
            offlineSourceKey: 'esri-sat',
            pmtilesUrl: 'pmtiles://opfs://highveld.pmtiles',
            hybridOverlayOpacity: 0.65,
        });

        expect(pmHybrid.mode).toBe('persistent-swap');
        expect(pmHybrid.isHybrid).toBe(true);
        expect(pmHybrid.sources[BASEMAP_RASTER_SOURCE_ID]).toBeDefined();
        expect(
            pmHybrid.sources[BASEMAP_HYBRID_PMTILES_SOURCE_ID],
        ).toBeDefined();
        expect(pmHybrid.layers[0].id).toBe(BASEMAP_RASTER_LAYER_ID);

        const overlayLayers = pmHybrid.layers.slice(1);
        expect(overlayLayers.length).toBeGreaterThan(5);
        const overlayIds = overlayLayers.map((l) => l.id);
        expect(overlayIds.some((id) => id.includes('boundaries'))).toBe(true);
        expect(overlayIds.some((id) => id.includes('roads'))).toBe(true);
        expect(overlayIds.some((id) => id.includes('places'))).toBe(true);
        for (const layer of overlayLayers) {
            expect(layer.id.startsWith(BASEMAP_HYBRID_LAYER_PREFIX)).toBe(true);
            expect(layer.type === 'line' || layer.type === 'symbol').toBe(true);
            const paint = (layer.paint ?? {}) as Record<string, unknown>;
            if (layer.type === 'line') {
                expect(paint['line-opacity']).toBeDefined();
            } else if (layer.type === 'symbol') {
                expect(paint['text-opacity']).toBeDefined();
            }
        }

        // 2. Async remote FOSS hybrid hydration via resolvePersistentBasemapBundle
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
                    { id: 'landuse', type: 'fill', source: 'openmaptiles' },
                    {
                        id: 'contour_major',
                        type: 'line',
                        source: 'openmaptiles',
                        paint: { 'line-opacity': 0.5 },
                    },
                    {
                        id: 'place_village',
                        type: 'symbol',
                        source: 'openmaptiles',
                    },
                ],
            },
        });

        const esriPreset = {
            name: 'Satellite Imagery (Esri + FOSS Labels)',
            type: 'raster' as const,
            styleCategory: 'satellite' as const,
            urlLight:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
            maxZoom: 19,
        };

        const hydrated = await resolvePersistentBasemapBundle(
            esriPreset,
            false,
            {
                hybridOverlayOpacity: 0.5,
                requester,
            },
        );
        expect(hydrated.mode).toBe('persistent-swap');
        expect(hydrated.isHybrid).toBe(true);
        expect(hydrated.glyphs).toBe(
            'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf',
        );
        expect(hydrated.layers.map((l) => l.id)).toEqual([
            BASEMAP_RASTER_LAYER_ID,
            `${BASEMAP_HYBRID_LAYER_PREFIX}contour_major`,
            `${BASEMAP_HYBRID_LAYER_PREFIX}place_village`,
        ]);
        // Existing numeric opacity 0.5 * hybridOverlayOpacity 0.5 = 0.25
        expect(
            (hydrated.layers[1].paint as Record<string, unknown>)[
                'line-opacity'
            ],
        ).toBeCloseTo(0.25, 5);
        expect(
            (hydrated.layers[2].paint as Record<string, unknown>)[
                'text-opacity'
            ],
        ).toBe(0.5);
    });

    it('returns full-style mode for remote vector-style sources and enforces strict offlineOnly blocking', () => {
        const openFreeMap = {
            name: 'OpenFreeMap Bright',
            type: 'vector-style' as const,
            styleCategory: 'light' as const,
            urlLight: 'https://tiles.openfreemap.org/styles/bright',
            urlDark: 'https://tiles.openfreemap.org/styles/dark',
            maxZoom: 19,
        };

        const onlineDark = buildPersistentBasemapBundle(openFreeMap, true);
        expect(onlineDark.mode).toBe('full-style');
        expect(onlineDark.remoteStyleUrl).toBe(
            'https://tiles.openfreemap.org/styles/dark',
        );
        expect(onlineDark.layers).toEqual([]);
        expect(onlineDark.sources).toEqual({});

        // Remote vector-style MUST hard-throw under offlineOnly
        expect(() =>
            buildPersistentBasemapBundle(openFreeMap, false, {
                offlineOnly: true,
            }),
        ).toThrow(/Offline Guard.*Blocked remote vector style/i);

        // Remote PMTiles MUST hard-throw under offlineOnly
        expect(() =>
            buildPersistentBasemapBundle(
                {
                    name: 'Remote PMTiles',
                    type: 'pmtiles',
                    urlLight: 'https://build.protomaps.com/planet.pmtiles',
                    offlineOnly: true,
                },
                false,
            ),
        ).toThrow(/Offline Guard.*Blocked remote PMTiles/i);

        // Unproxied remote raster MUST hard-throw under offlineOnly
        expect(() =>
            buildPersistentBasemapBundle(
                {
                    name: 'Remote OSM',
                    type: 'raster',
                    urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
                    offlineOnly: true,
                },
                false,
            ),
        ).toThrow(/Offline Guard.*Blocked remote raster/i);

        // Cached mv-offline:// raster with remote hybridLabelStyleUrl strips remote labels cleanly when offlineOnly=true
        const offlineCachedHybrid = buildPersistentBasemapBundle(
            {
                name: 'Cached Satellite',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
                hybridLabelStyleUrl:
                    'https://tiles.openfreemap.org/styles/bright',
                offlineOnly: true,
            },
            false,
            { useOfflineProtocol: true, offlineSourceKey: 'cached-sat' },
        );
        expect(offlineCachedHybrid.mode).toBe('persistent-swap');
        expect(offlineCachedHybrid.isHybrid).toBe(false);
        expect(offlineCachedHybrid.remoteStyleUrl).toBeUndefined();
    });

    it('redacts query params and fragments from all error messages so API keys never leak (P2-3)', async () => {
        expect(
            redactUrlQuery(
                'https://api.maptiler.com/maps/outdoor/style.json?key=SUPER_SECRET_KEY#top',
            ),
        ).toBe('https://api.maptiler.com/maps/outdoor/style.json?[redacted]');
        expect(
            redactUrlQuery('https://example.test/style.json#access_token=TOK'),
        ).toBe('https://example.test/style.json');
        expect(redactUrlQuery('https://example.test/plain.json')).toBe(
            'https://example.test/plain.json',
        );

        const secretUrl =
            'https://api.maptiler.com/maps/outdoor/style.json?key=SECRET_API_KEY_123';

        // 1. Offline transformRequest redacts query
        const transform = createOfflineTransformRequest(true);
        try {
            transform(secretUrl, 'Style' as ResourceType);
            expect.unreachable('should have thrown');
        } catch (err) {
            const msg = (err as Error).message;
            expect(msg).not.toContain('SECRET_API_KEY_123');
            expect(msg).toContain('?[redacted]');
        }

        // 2. loadRemoteVectorStyle HTTP error, invalid JSON, and malformed v8 style all redact query
        const errRequester = vi
            .fn()
            .mockResolvedValueOnce({ status: 403, text: 'Forbidden' })
            .mockResolvedValueOnce({ status: 200, text: '<html>nope</html>' })
            .mockResolvedValueOnce({
                status: 200,
                text: '{}',
                json: { version: 7 },
            });

        for (let i = 0; i < 3; i++) {
            await expect(
                loadRemoteVectorStyle(secretUrl, errRequester, false),
            ).rejects.toSatisfy((err: Error) => {
                return (
                    !err.message.includes('SECRET_API_KEY_123') &&
                    err.message.includes('?[redacted]')
                );
            });
        }

        // 3. Offline bundle builders redact query in blocked URL errors (raster, vector-style, pmtiles, hybrid)
        for (const fn of [
            () =>
                buildPersistentBasemapBundle(
                    {
                        name: 'Raster',
                        type: 'raster',
                        urlLight:
                            'https://tiles.example.test/{z}/{x}/{y}.png?access_token=TOK_RASTER',
                        offlineOnly: true,
                    },
                    false,
                ),
            () =>
                buildPersistentBasemapBundle(
                    {
                        name: 'Vector',
                        type: 'vector-style',
                        urlLight:
                            'https://tiles.example.test/style.json?key=TOK_VEC',
                        offlineOnly: true,
                    },
                    false,
                ),
            () =>
                buildPersistentBasemapBundle(
                    {
                        name: 'PMTiles',
                        type: 'pmtiles',
                        urlLight:
                            'https://cdn.example.test/planet.pmtiles?key=TOK_PM',
                        offlineOnly: true,
                    },
                    false,
                ),
            () =>
                buildPersistentBasemapBundle(
                    {
                        name: 'Hybrid',
                        type: 'hybrid',
                        urlLight: 'mv-offline://cached/{z}/{x}/{y}',
                        offlineOnly: true,
                    },
                    false,
                    {
                        pmtilesUrl:
                            'https://cdn.example.test/hybrid.pmtiles?key=TOK_HYB',
                    },
                ),
        ]) {
            expect(fn).toThrow(/\?\[redacted\]/);
            try {
                fn();
            } catch (err) {
                expect((err as Error).message).not.toMatch(/TOK_/);
            }
        }
    });

    it('hydrates remote vector-style bundles via CORS-free loadRemoteVectorStyle into bundle.resolvedStyle with LRU caching and captive-portal rejection (P2-4)', async () => {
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
                    {
                        id: 'background',
                        type: 'background',
                        paint: { 'background-color': '#102030' },
                    },
                ],
            },
        });

        const src = {
            name: 'OpenFreeMap Bright',
            type: 'vector-style' as const,
            styleCategory: 'light' as const,
            urlLight: 'https://tiles.openfreemap.org/styles/bright/style.json',
            maxZoom: 19,
        };

        const resolved1 = await resolvePersistentBasemapBundle(src, false, {
            requester,
        });
        expect(resolved1.mode).toBe('full-style');
        expect(resolved1.resolvedStyle).toBeDefined();
        expect(resolved1.resolvedStyle?.version).toBe(8);
        expect(resolved1.glyphs).toBe(
            'https://tiles.openfreemap.org/styles/fonts/{fontstack}/{range}.pbf',
        );
        expect(resolved1.sprite).toBe(
            'https://tiles.openfreemap.org/styles/bright/sprite',
        );
        expect(resolved1.backgroundColor).toBe('#102030');

        // Second call reuses the LRU cache without refetching
        const resolved2 = await resolvePersistentBasemapBundle(src, false, {
            requester,
        });
        expect(requester).toHaveBeenCalledTimes(1);
        expect(resolved2.resolvedStyle?.version).toBe(8);

        // Captive-portal HTML HTTP 200 rejects cleanly instead of passing broken URL to MapLibre
        const portalRequester = vi.fn().mockResolvedValue({
            status: 200,
            text: '<html><body>WiFi Login</body></html>',
            get json(): unknown {
                throw new SyntaxError('Unexpected token <');
            },
        });
        await expect(
            resolvePersistentBasemapBundle(
                {
                    ...src,
                    urlLight:
                        'https://tiles.openfreemap.org/styles/captive?key=HIDDEN',
                },
                false,
                { requester: portalRequester },
            ),
        ).rejects.toThrow(/Invalid JSON in vector map style/i);
    });
});
