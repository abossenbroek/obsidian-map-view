import type { GeoJSON } from 'geojson';
import { describe, expect, it, vi } from 'vitest';

vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: vi.fn(),
}));
vi.mock('src/components/MarkerPopup.svelte', () => ({ default: {} }));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ClusterPickerPopup.svelte', () => ({ default: {} }));
vi.mock('src/settingsReactive.svelte', () => ({
    makeSettingsReactive: (s: unknown) => s,
}));
vi.mock('obsidian', async (importOriginal) => {
    const actual = await importOriginal<Record<string, unknown>>();
    return {
        ...actual,
        getAllTags: vi.fn(() => []),
    };
});

import { FileMarker } from 'src/fileMarker';
import { GeoLatLng } from 'src/geo/latLng';
import { GeoJsonLayer } from 'src/geojsonLayer';
import { LayerCache } from 'src/layerCache';
import MapViewPlugin from 'src/main';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';
import { makeApp, makeFile } from './testHelpers';

describe('MapViewPlugin.renameFile crossing excludedGeoJsonPaths boundary', () => {
    it('evicts GeoJSON layers moved INTO excluded paths and loads GeoJSON files moved OUT OF excluded paths', async () => {
        const geojsonText = JSON.stringify({
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.18, -26.52] },
                    properties: { name: 'Route' },
                },
            ],
        });
        const file = makeFile('maps/route.geojson');
        const { app } = makeApp({ fileContent: geojsonText });
        const settings: PluginSettings = {
            ...structuredClone(DEFAULT_SETTINGS),
            excludedGeoJsonPaths: ['_sources/'],
        };

        const geoLayer = new GeoJsonLayer(file);
        geoLayer.geojson = JSON.parse(geojsonText) as GeoJSON;

        const globalCache = new LayerCache(undefined, ['_sources/']);
        globalCache.add(geoLayer);

        const containerCache = new LayerCache();
        containerCache.add(geoLayer);

        const updateMapLayersSpy = vi.fn((iter: Iterable<GeoJsonLayer>) => {
            const incomingList = Array.from(iter);
            const keptIds = new Set(incomingList.map((l) => l.id));
            for (const existing of Array.from(containerCache.layers)) {
                if (!keptIds.has(existing.id)) {
                    containerCache.delete(existing.id);
                }
            }
            for (const incoming of incomingList) {
                if (!containerCache.get(incoming.id)) {
                    containerCache.add(incoming);
                }
            }
        });

        const fakeContainer = {
            isOpen: true,
            state: {},
            display: {
                mapDiv: { isConnected: true },
                layers: containerCache,
            },
            filterAndPrepareMarkers: vi.fn((layers: unknown[]) => layers),
            updateMapLayers: updateMapLayersSpy,
        };

        const fakePlugin = {
            app,
            settings,
            layerCache: globalCache,
            allTags: new Set<string>(),
            allMapContainers: [fakeContainer],
            displayRulesCache: {
                runOn: vi.fn(() => [{}, {}, []]),
            },
            maintainMapContainersList: vi.fn(),
            updateMarkersWithRelationToFile:
                MapViewPlugin.prototype.updateMarkersWithRelationToFile,
        };

        // Direction 1: maps/route.geojson -> _sources/route.geojson (into excluded path)
        file.path = '_sources/route.geojson';
        await MapViewPlugin.prototype.renameFile.call(
            fakePlugin,
            'maps/route.geojson',
            file,
        );
        expect(globalCache.get(geoLayer.id)).toBeUndefined();
        expect(containerCache.get(geoLayer.id)).toBeUndefined();
        expect(
            Array.from(
                containerCache.getLayersByFile('_sources/route.geojson'),
            ),
        ).toHaveLength(0);
        expect(
            Array.from(containerCache.getLayersByFile('maps/route.geojson')),
        ).toHaveLength(0);
        expect(updateMapLayersSpy).toHaveBeenCalledTimes(1);

        // Direction 2: _sources/route.geojson -> maps/route.geojson (out of excluded path)
        updateMapLayersSpy.mockClear();
        file.path = 'maps/route.geojson';
        await MapViewPlugin.prototype.renameFile.call(
            fakePlugin,
            '_sources/route.geojson',
            file,
        );
        const reloaded = Array.from(
            globalCache.getLayersByFile('maps/route.geojson'),
        );
        expect(reloaded).toHaveLength(1);
        expect(reloaded[0].layerType).toBe('geojson');
        expect(
            Array.from(containerCache.getLayersByFile('maps/route.geojson')),
        ).toHaveLength(1);
        expect(updateMapLayersSpy).toHaveBeenCalledTimes(1);
    });

    it('P2-9c: refreshes open-map GPU labels & Layer Manager on non-exclusion file rename for affected containers only', async () => {
        const noteFile = makeFile('notes/old-title.md');
        const otherFile = makeFile('notes/unrelated.md');
        const { app } = makeApp();
        const settings: PluginSettings = {
            ...structuredClone(DEFAULT_SETTINGS),
            excludedGeoJsonPaths: ['_sources/'],
        };

        const noteMarker = new FileMarker(
            noteFile,
            new GeoLatLng(-26.51, 29.18),
        );
        const unrelatedMarker = new FileMarker(
            otherFile,
            new GeoLatLng(-26.55, 29.2),
        );

        const globalCache = new LayerCache(undefined, ['_sources/']);
        globalCache.add(noteMarker);
        globalCache.add(unrelatedMarker);

        const affectedCache = new LayerCache();
        affectedCache.add(noteMarker);

        const unaffectedCache = new LayerCache();
        unaffectedCache.add(unrelatedMarker);

        let observedFilePathDuringUpdate: string | undefined;
        let observedBasenameDuringUpdate: string | undefined;
        const affectedUpdateSpy = vi.fn((layers: Iterable<FileMarker>) => {
            const list = Array.from(layers);
            observedFilePathDuringUpdate = list[0]?.file?.path;
            observedBasenameDuringUpdate = list[0]?.file?.basename;
        });
        const unaffectedUpdateSpy = vi.fn();

        const fakePlugin = {
            app,
            settings,
            layerCache: globalCache,
            allTags: new Set<string>(),
            allMapContainers: [
                {
                    isOpen: true,
                    state: {},
                    display: {
                        mapDiv: { isConnected: true },
                        layers: affectedCache,
                    },
                    updateMapLayers: affectedUpdateSpy,
                },
                {
                    isOpen: true,
                    state: {},
                    display: {
                        mapDiv: { isConnected: true },
                        layers: unaffectedCache,
                    },
                    updateMapLayers: unaffectedUpdateSpy,
                },
            ],
            maintainMapContainersList: vi.fn(),
        };

        noteFile.path = 'notes/new-title.md';
        noteFile.name = 'new-title.md';
        noteFile.basename = 'new-title';

        await MapViewPlugin.prototype.renameFile.call(
            fakePlugin,
            'notes/old-title.md',
            noteFile,
        );

        expect(affectedUpdateSpy).toHaveBeenCalledTimes(1);
        expect(observedFilePathDuringUpdate).toBe('notes/new-title.md');
        expect(observedBasenameDuringUpdate).toBe('new-title');
        expect(unaffectedUpdateSpy).not.toHaveBeenCalled();
        expect(
            Array.from(affectedCache.getLayersByFile('notes/new-title.md')),
        ).toHaveLength(1);
        expect(
            Array.from(affectedCache.getLayersByFile('notes/old-title.md')),
        ).toHaveLength(0);
    });
});
