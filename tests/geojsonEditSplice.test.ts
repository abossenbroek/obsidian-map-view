import type { Feature, FeatureCollection, Geometry } from 'geojson';
import {
    appendFeatureToGeoJson,
    appendFeatureToGeoJsonFile,
    editGeoJson,
    GeoJsonLayer,
    spliceEditedFeature,
} from 'src/geojsonLayer';
import type { PluginSettings } from 'src/settings';
import { describe, expect, it } from 'vitest';
import { makeApp, makeFile } from './testHelpers';

const MULTI_FEATURE_COLLECTION: FeatureCollection = {
    type: 'FeatureCollection',
    features: [
        {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.5],
                ],
            },
            properties: {
                name: 'ROMPCO Gas Line',
                corridor_class: 'gas',
                stroke: '#d97706',
                evidence_tier: '[EVIDENCE]',
            },
        },
        {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.15, -26.52],
                    [29.25, -26.54],
                ],
            },
            properties: {
                name: 'Vaal Water Pipeline',
                corridor_class: 'water_slurry',
                stroke: '#0284c7',
                diameter_mm: 1200,
            },
        },
        {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.18, -26.51] },
            properties: {
                name: 'Secunda B2 Stack',
                role: 'emission_source',
            },
        },
    ],
};

describe('spliceEditedFeature (multi-feature pm:edit data-loss fix)', () => {
    it('replaces ONLY the edited feature index while preserving all siblings and original properties', () => {
        const editedLine: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.15, -26.52],
                    [29.28, -26.55],
                ],
            },
            properties: {},
        };

        const result = spliceEditedFeature(
            MULTI_FEATURE_COLLECTION,
            1,
            editedLine,
        ) as FeatureCollection;

        expect(result.type).toBe('FeatureCollection');
        expect(result.features).toHaveLength(3);
        // Sibling 0 and 2 untouched
        expect(result.features[0]).toEqual(
            MULTI_FEATURE_COLLECTION.features[0],
        );
        expect(result.features[2]).toEqual(
            MULTI_FEATURE_COLLECTION.features[2],
        );
        // Edited feature 1 has new geometry AND preserved original properties
        expect(result.features[1].geometry).toEqual(editedLine.geometry);
        expect(result.features[1].properties).toEqual({
            name: 'Vaal Water Pipeline',
            corridor_class: 'water_slurry',
            stroke: '#0284c7',
            diameter_mm: 1200,
        });
        // Original input collection is not mutated
        expect(
            (MULTI_FEATURE_COLLECTION.features[1].geometry as any)
                .coordinates[1],
        ).toEqual([29.25, -26.54]);
    });

    it('preserves top-level extra metadata fields on a FeatureCollection', () => {
        const withMeta = {
            ...MULTI_FEATURE_COLLECTION,
            metadata: { crs: 'EPSG:4326', z_datum: 'EGM96' },
        } as FeatureCollection & { metadata: Record<string, string> };

        const editedPoint: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.19, -26.52] },
            properties: { updated: true },
        };

        const result = spliceEditedFeature(
            withMeta,
            2,
            editedPoint,
        ) as FeatureCollection & { metadata?: Record<string, string> };

        expect(result.metadata).toEqual({ crs: 'EPSG:4326', z_datum: 'EGM96' });
        expect(result.features[2].properties).toEqual({
            name: 'Secunda B2 Stack',
            role: 'emission_source',
            updated: true,
        });
    });

    it('writes spliced FeatureCollection to disk via editGeoJson(..., featureIndex) without data loss', async () => {
        const { app } = makeApp();
        const file = makeFile('pipelines.geojson');
        const layer = new GeoJsonLayer(file);
        layer.sourceType = 'geojson';
        layer.geojson = MULTI_FEATURE_COLLECTION;

        const editedFeature: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.11, -26.51],
                    [29.22, -26.52],
                ],
            },
            properties: {},
        };

        await editGeoJson(layer, editedFeature, {} as PluginSettings, app, 0);

        expect(app.vault.modify).toHaveBeenCalledTimes(1);
        const [, writtenText] = (app.vault.modify as any).mock.calls[0];
        const parsed = JSON.parse(writtenText) as FeatureCollection;
        expect(parsed.type).toBe('FeatureCollection');
        expect(parsed.features).toHaveLength(3);
        expect(parsed.features[0].properties?.name).toBe('ROMPCO Gas Line');
        expect(parsed.features[0].properties?.stroke).toBe('#d97706');
        expect((parsed.features[0].geometry as any).coordinates[1]).toEqual([
            29.22, -26.52,
        ]);
        expect(parsed.features[1].properties?.name).toBe('Vaal Water Pipeline');
        expect(parsed.features[2].properties?.name).toBe('Secunda B2 Stack');
    });

    it('safely appends new features to standalone .geojson files via appendFeatureToGeoJsonFile', async () => {
        const { app } = makeApp({
            fileContent: JSON.stringify(MULTI_FEATURE_COLLECTION),
        });
        const file = makeFile('pipelines.geojson');
        const newFeat: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.3, -26.6] },
            properties: {
                name: 'New Sampling Point',
                'marker-shape': 'diamond',
            },
        };

        const updated = await appendFeatureToGeoJsonFile(newFeat, file, app);
        expect(updated.features).toHaveLength(4);
        expect(updated.features[3].properties?.name).toBe('New Sampling Point');
        expect(app.vault.modify).toHaveBeenCalledTimes(1);

        // Standalone Feature upgrades cleanly to FeatureCollection
        const upgraded = appendFeatureToGeoJson(
            MULTI_FEATURE_COLLECTION.features[0],
            newFeat,
        );
        expect(upgraded.type).toBe('FeatureCollection');
        expect(upgraded.features).toHaveLength(2);
    });
});
