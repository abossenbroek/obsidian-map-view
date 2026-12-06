import type { Feature, GeometryCollection } from 'geojson';
import * as leaflet from 'leaflet';
import type maplibregl from 'maplibre-gl';
import { App } from 'obsidian';
import { describe, expect, it, vi } from 'vitest';
import { reconstructEditedFeature } from '../src/geojsonLayer';
import {
    leafletZoomToMapLibreZoom,
    type MapLibreInstanceLike,
    shouldSuppressDarkModeCssInvert,
    VectorBasemapLayer,
} from '../src/vector/vectorBasemapLayer';
import { WebGLContextPool } from '../src/vector/webglPool';

describe('VectorBasemapLayer math & dark-mode invert suppression', () => {
    it('maps Leaflet 256px zoom to MapLibre 512px zoom via max(0, zoom - 1)', () => {
        expect(leafletZoomToMapLibreZoom(15)).toBe(14);
        expect(leafletZoomToMapLibreZoom(10.5)).toBe(9.5);
        expect(leafletZoomToMapLibreZoom(1)).toBe(0);
        expect(leafletZoomToMapLibreZoom(0)).toBe(0);
        expect(leafletZoomToMapLibreZoom(-2)).toBe(0);
        expect(leafletZoomToMapLibreZoom(Number.NaN)).toBe(0);
    });

    it('suppresses legacy .dark-mode CSS invert() for vector, PMTiles, hybrid, dark, and satellite sources', () => {
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'OpenFreeMap Dark',
                type: 'vector-style',
                styleCategory: 'dark',
                urlLight: 'https://tiles.openfreemap.org/styles/dark',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Offline Highveld',
                type: 'pmtiles',
                urlLight: '~/Maps/highveld.pmtiles',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Satellite Hybrid',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight: 'https://example.com/{z}/{y}/{x}',
                hybridLabelStyleUrl:
                    'https://tiles.openfreemap.org/styles/bright',
            }),
        ).toBe(true);
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'Esri World Imagery',
                type: 'raster',
                styleCategory: 'satellite',
                urlLight:
                    'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            }),
        ).toBe(true);
        // Plain light raster OSM still allows fallback CSS dark inversion when urlDark is unset
        expect(
            shouldSuppressDarkModeCssInvert({
                name: 'OpenStreetMap',
                type: 'raster',
                styleCategory: 'light',
                urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
            }),
        ).toBe(false);
    });
});

describe('VectorBasemapLayer lifecycle, sync & WebGL disposal', () => {
    it('syncs Leaflet move/zoom to MapLibre jumpTo(zoom - 1) and disposes cleanly on onRemove()', () => {
        const container = document.createElement('div');
        container.style.width = '800px';
        container.style.height = '600px';
        document.body.appendChild(container);

        const map = leaflet.map(container, {
            center: [-26.516, 29.19],
            zoom: 12,
            zoomControl: false,
            attributionControl: false,
        });

        const jumpTo = vi.fn();
        const resize = vi.fn();
        const setStyle = vi.fn();
        const remove = vi.fn();
        const mockCanvas = document.createElement('canvas');
        mockCanvas.toDataURL = vi.fn(() => 'data:image/png;base64,MOCK');

        const mockGlInstance: MapLibreInstanceLike = {
            jumpTo,
            resize,
            setStyle,
            getCanvas: () => mockCanvas,
            remove,
        };
        const mapFactory = vi.fn(
            (_opts: maplibregl.MapOptions) => mockGlInstance,
        );
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const app = new App();

        const layer = new VectorBasemapLayer({
            source: {
                name: 'Offline Test',
                type: 'pmtiles',
                urlLight: 'opfs://test.pmtiles',
                vectorFlavor: 'light',
                offlineOnly: true,
            },
            isDark: false,
            app,
            pool,
            mapFactory,
        });

        map.addLayer(layer);
        expect(mapFactory).toHaveBeenCalledTimes(1);
        expect(pool.getActiveCount()).toBe(1);
        expect(layer.isWebGLActive()).toBe(true);

        // Verify initial camera sync mapped Leaflet zoom 12 -> MapLibre zoom 11
        expect(jumpTo).toHaveBeenCalledWith(
            expect.objectContaining({
                zoom: 11,
                bearing: 0,
                pitch: 0,
            }),
        );

        // Verify offline transformRequest blocks outbound http(s)://
        const passedOpts = mapFactory.mock.calls[0][0];
        expect(() =>
            passedOpts.transformRequest?.(
                'https://tiles.openfreemap.org/styles/bright',
                'Style',
            ),
        ).toThrow(/Offline Guard/i);

        // Pan & zoom Leaflet map and confirm jumpTo receives updated zoom - 1
        jumpTo.mockClear();
        map.setView([-26.55, 29.22], 14, { animate: false });
        expect(jumpTo).toHaveBeenCalledWith(
            expect.objectContaining({
                zoom: 13,
            }),
        );
        const lastCall = jumpTo.mock.calls[jumpTo.mock.calls.length - 1][0];
        expect(lastCall.center[0]).toBeCloseTo(29.22, 2);
        expect(lastCall.center[1]).toBeCloseTo(-26.55, 2);

        // Removing layer frees WebGL context and releases pool slot
        map.removeLayer(layer);
        expect(remove).toHaveBeenCalledTimes(1);
        expect(pool.getActiveCount()).toBe(0);
        expect(layer.isWebGLActive()).toBe(false);

        map.remove();
        container.remove();
    });
});

describe('reconstructEditedFeature GeometryCollection count-mismatch guard', () => {
    it('refuses GeometryCollection overwrite when reconstructed geometry count differs from original', () => {
        const originalFeature: Feature<GeometryCollection> = {
            type: 'Feature',
            properties: { name: 'Mixed collection' },
            geometry: {
                type: 'GeometryCollection',
                geometries: [
                    {
                        type: 'LineString',
                        coordinates: [
                            [29.1, -26.5],
                            [29.2, -26.6],
                        ],
                    },
                    {
                        type: 'Point',
                        coordinates: [29.15, -26.55],
                    },
                ],
            },
        };

        // Simulate a parent FeatureGroup missing the Point child (e.g. moved to clusterGroup via marker-cluster: always)
        const onlyLine = leaflet.polyline([
            [-26.5, 29.1],
            [-26.6, 29.2],
        ]);
        const partialParent = leaflet.featureGroup([onlyLine]);

        const result = reconstructEditedFeature(
            onlyLine,
            originalFeature,
            partialParent,
        );
        expect(result).toBeNull();

        // When all original child geometries are present, reconstruction succeeds cleanly
        const pointLayer = leaflet.marker([-26.55, 29.15]);
        const completeParent = leaflet.featureGroup([onlyLine, pointLayer]);
        const validResult = reconstructEditedFeature(
            onlyLine,
            originalFeature,
            completeParent,
        );
        expect(validResult).not.toBeNull();
        expect(validResult?.geometry.type).toBe('GeometryCollection');
        if (validResult?.geometry.type === 'GeometryCollection') {
            expect(validResult.geometry.geometries).toHaveLength(2);
        }
    });
});
