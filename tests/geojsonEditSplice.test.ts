import type { Feature, FeatureCollection, Geometry } from 'geojson';
import {
    appendFeatureToGeoJson,
    appendFeatureToGeoJsonFile,
    editGeoJson,
    type GeoJsonConvertibleGroup,
    type GeoJsonConvertibleLayer,
    GeoJsonLayer,
    reconstructEditedFeature,
    spliceEditedFeature,
} from 'src/geojsonLayer';
import type { PluginSettings } from 'src/settings';
import { describe, expect, it, vi } from 'vitest';
import { makeApp, makeFile } from './testHelpers';

function makePointLayer(lat: number, lng: number): GeoJsonConvertibleLayer {
    return {
        toGeoJSON: () => ({
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [lng, lat] },
            properties: {},
        }),
    };
}

function makeLineLayer(
    latLngs: Array<[number, number]>,
): GeoJsonConvertibleLayer {
    return {
        toGeoJSON: () => ({
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: latLngs.map(([lat, lng]) => [lng, lat]),
            },
            properties: {},
        }),
    };
}

function makeLayerGroup(
    children: Array<GeoJsonConvertibleLayer | GeoJsonConvertibleGroup>,
): GeoJsonConvertibleGroup {
    return {
        eachLayer: (fn) => {
            for (const child of children) {
                fn(child);
            }
        },
    };
}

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

    it('refuses out-of-range featureIndex instead of appending duplicates or corrupting files', async () => {
        expect(() =>
            spliceEditedFeature(MULTI_FEATURE_COLLECTION, 99, {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [29.1, -26.5] },
                properties: {},
            }),
        ).toThrow(/out of bounds/i);

        const { app } = makeApp();
        const layer = new GeoJsonLayer(makeFile('pipelines.geojson'));
        layer.sourceType = 'geojson';
        layer.geojson = MULTI_FEATURE_COLLECTION;

        const saved = await editGeoJson(
            layer,
            {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [29.1, -26.5] },
                properties: {},
            },
            {} as PluginSettings,
            app,
            99,
        );
        expect(saved).toBe(false);
        expect(app.vault.modify).not.toHaveBeenCalled();
    });

    it('strips stale bbox on edited features and collections', () => {
        const withBbox: FeatureCollection = {
            ...MULTI_FEATURE_COLLECTION,
            bbox: [29.0, -26.6, 29.3, -26.4],
            features: [
                {
                    ...MULTI_FEATURE_COLLECTION.features[0],
                    bbox: [29.1, -26.5, 29.2, -26.5],
                },
                ...MULTI_FEATURE_COLLECTION.features.slice(1),
            ],
        };
        const result = spliceEditedFeature(withBbox, 0, {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.5, -26.2],
                ],
            },
            properties: {},
        }) as FeatureCollection;
        expect(result.bbox).toBeUndefined();
        expect(result.features[0].bbox).toBeUndefined();
    });

    it('reconstructs full MultiPoint and GeometryCollection geometries when editing a single child layer', () => {
        const origMultiPoint: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'MultiPoint',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.6],
                ],
            },
            properties: { name: 'Monitoring Pair' },
        };
        const m1 = makePointLayer(-26.51, 29.11);
        const m2 = makePointLayer(-26.6, 29.2);
        const mpGroup = makeLayerGroup([m1, m2]);

        const reconstructedMp = reconstructEditedFeature(
            m1,
            origMultiPoint,
            mpGroup,
        );
        expect(reconstructedMp).not.toBeNull();
        expect(reconstructedMp!.geometry.type).toBe('MultiPoint');
        expect((reconstructedMp!.geometry as any).coordinates).toEqual([
            [29.11, -26.51],
            [29.2, -26.6],
        ]);
        expect(reconstructedMp?.properties?.name).toBe('Monitoring Pair');
        // Without parent group, refuses to clobber MultiPoint with a single Point
        expect(reconstructEditedFeature(m1, origMultiPoint)).toBeNull();

        const origGeomCol: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'GeometryCollection',
                geometries: [
                    { type: 'Point', coordinates: [29.1, -26.5] },
                    {
                        type: 'LineString',
                        coordinates: [
                            [29.1, -26.5],
                            [29.2, -26.6],
                        ],
                    },
                ],
            },
            properties: { name: 'Composite Site' },
        };
        const line = makeLineLayer([
            [-26.5, 29.1],
            [-26.65, 29.25],
        ]);
        const gcGroup = makeLayerGroup([m1, line]);
        const reconstructedGc = reconstructEditedFeature(
            line,
            origGeomCol,
            gcGroup,
        );
        expect(reconstructedGc).not.toBeNull();
        expect(reconstructedGc!.geometry.type).toBe('GeometryCollection');
        expect((reconstructedGc!.geometry as any).geometries).toHaveLength(2);
    });

    it('serializes concurrent appendFeatureToGeoJsonFile calls so neither feature is lost', async () => {
        let disk = JSON.stringify(MULTI_FEATURE_COLLECTION);
        const { app } = makeApp();
        (app.vault.read as any) = vi.fn(async () => {
            await new Promise((r) => setTimeout(r, 5));
            return disk;
        });
        (app.vault.modify as any) = vi.fn(async (_f: unknown, next: string) => {
            disk = next;
        });

        const file = makeFile('concurrent.geojson');
        const fA: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.4, -26.7] },
            properties: { name: 'Feature A' },
        };
        const fB: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.5, -26.8] },
            properties: { name: 'Feature B' },
        };

        await Promise.all([
            appendFeatureToGeoJsonFile(fA, file, app),
            appendFeatureToGeoJsonFile(fB, file, app),
        ]);

        const finalDoc = JSON.parse(disk) as FeatureCollection;
        expect(finalDoc.features).toHaveLength(5);
        expect(finalDoc.features.map((f) => f.properties?.name)).toContain(
            'Feature A',
        );
        expect(finalDoc.features.map((f) => f.properties?.name)).toContain(
            'Feature B',
        );
    });

    it('refuses GeometryCollection overwrite when reconstructed geometry count differs from original', () => {
        const originalFeature: Feature<Geometry> = {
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

        // Parent group missing the Point child (e.g. moved to clusterGroup via marker-cluster: always)
        const onlyLine = makeLineLayer([
            [-26.5, 29.1],
            [-26.6, 29.2],
        ]);
        const partialParent = makeLayerGroup([onlyLine]);
        expect(
            reconstructEditedFeature(onlyLine, originalFeature, partialParent),
        ).toBeNull();

        // When all original child geometries are present, reconstruction succeeds cleanly
        const pointLayer = makePointLayer(-26.55, 29.15);
        const completeParent = makeLayerGroup([onlyLine, pointLayer]);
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

    it('recovers the per-file write lock queue after a rejected write without leaving unhandled rejections', async () => {
        const { app } = makeApp();
        let disk = JSON.stringify(MULTI_FEATURE_COLLECTION);
        let callIdx = 0;
        (app.vault.read as any) = vi.fn(async () => {
            callIdx++;
            if (callIdx === 1) {
                return 'NOT VALID JSON {{{';
            }
            return disk;
        });
        (app.vault.modify as any) = vi.fn(async (_f: unknown, next: string) => {
            disk = next;
        });

        const file = makeFile('recover.geojson');
        const feat1: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.1, -26.5] },
            properties: { name: 'Fails First' },
        };
        const feat2: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.2, -26.6] },
            properties: { name: 'Succeeds Second' },
        };

        // First write rejects on malformed JSON; second queued write on same path MUST still succeed cleanly
        await expect(
            appendFeatureToGeoJsonFile(feat1, file, app),
        ).rejects.toThrow(/not valid GeoJSON/i);
        const updated = await appendFeatureToGeoJsonFile(feat2, file, app);
        expect(updated.features).toHaveLength(4);
        expect(updated.features[3].properties?.name).toBe('Succeeds Second');
    });
});
