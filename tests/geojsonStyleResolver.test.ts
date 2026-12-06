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

import type { Feature, Geometry, Point } from 'geojson';
import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import {
    buildGeometricShapeSvg,
    CARTOGRAPHY_PANE_ZINDEX,
    CARTOGRAPHY_PANES,
    clampNumber,
    createGeoJsonPointLayer,
    extractFeatureDescription,
    extractFeatureGroup,
    extractFeatureTitle,
    resolveFeaturePathOptions,
    resolveFeatureStyle,
    sanitizeDashArray,
    sanitizeGoogleMapsUrl,
} from 'src/cartography/geojsonStyleResolver';
import {
    buildCartographicLegendEntries,
    buildLayerFileSummaries,
    isFeatureHiddenByState,
} from 'src/cartography/layerSummary';
import { GeoJsonFeatureHandle, GeoJsonLayer } from 'src/geojsonLayer';
import { IconFactory } from 'src/markerIcons';
import { normalizePropertyValues, Query } from 'src/query';
import { makeApp, makeFile } from './testHelpers';

describe('geojsonStyleResolver', () => {
    it('clamps numbers and handles numeric strings or invalid inputs safely', () => {
        expect(clampNumber(5, 0, 10, 2)).toBe(5);
        expect(clampNumber('12.5', 0, 10, 2)).toBe(10);
        expect(clampNumber(-3, 0, 10, 2)).toBe(0);
        expect(clampNumber(Number.NaN, 0, 10, 2)).toBe(2);
        expect(clampNumber('not-a-number', 0, 10, 2)).toBe(2);
    });

    it('resolves named stroke-dasharray presets and sanitizes numeric sequences', () => {
        expect(sanitizeDashArray('solid')).toBe('');
        expect(sanitizeDashArray('dashed')).toBe('8 4');
        expect(sanitizeDashArray('dotted')).toBe('2 5');
        expect(sanitizeDashArray('dash-dot')).toBe('10 4 2 4');
        expect(sanitizeDashArray('long-dash')).toBe('14 6');
        expect(sanitizeDashArray('rail-ticks')).toBe('2 8');
        expect(sanitizeDashArray('6, 4, 2, 4')).toBe('6 4 2 4');
        expect(sanitizeDashArray('url(javascript:alert(1))')).toBe('');
        expect(sanitizeDashArray('6; stroke:red')).toBe('');
    });

    it('applies geometry-aware polygon defaults (fillOpacity 0.14, weight 1.8, mv-polygons pane)', () => {
        const polygon: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [
                    [
                        [29.1, -26.5],
                        [29.2, -26.5],
                        [29.2, -26.4],
                        [29.1, -26.5],
                    ],
                ],
            },
            properties: {
                name: 'SO2 25 km Shell',
                display_color: '#d9480f',
            },
        };

        const resolved = resolveFeatureStyle(polygon);
        expect(resolved.strokeColor).toBe('#d9480f');
        expect(resolved.fillColor).toBe('#d9480f');
        expect(resolved.pathOptions.weight).toBe(1.8);
        expect(resolved.pathOptions.fillOpacity).toBeCloseTo(0.14);
        expect(resolved.pathOptions.fill).toBe(true);
        expect(resolved.pane).toBe(CARTOGRAPHY_PANES.POLYGONS);
    });

    it('defaults trajectory_node points to lightweight non-clustered dot markers', () => {
        const node: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.18, -26.51] },
            properties: {
                role: 'trajectory_node',
                elapsed_hr: 6,
                stroke: '#e8590c',
            },
        };

        const resolved = resolveFeatureStyle(node);
        expect(resolved.markerShape).toBe('dot');
        expect(resolved.markerSizePx).toBe(4.5);
        expect(resolved.markerCluster).toBe('never');
        expect(resolved.markerColor).toBe('#e8590c');
        expect(resolved.pane).toBe(CARTOGRAPHY_PANES.GEOJSON_POINTS);
    });

    it('sanitizes XSS color injection payloads and falls back safely', () => {
        const malicious: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.4],
                ],
            },
            properties: {
                stroke: 'red; background:url(javascript:alert(1))',
                'stroke-dasharray': '4 2; opacity: 0',
                'marker-color': 'expression(alert(1))',
            },
        };

        const resolved = resolveFeatureStyle(malicious, {
            fallbackPathOptions: { color: '#0284c7' },
        });
        expect(resolved.strokeColor).toBe('#0284c7');
        expect(resolved.dashArray).toBe('');
        expect(resolved.markerColor).toBe('#0284c7');
    });

    it('derives semantic dashes for underground pipelines and [GAP]/[INFERENCE] evidence tiers', () => {
        const underground: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.5],
                ],
            },
            properties: { location: 'underground', stroke: '#0284c7' },
        };
        const gapPoly: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [
                    [
                        [29.1, -26.5],
                        [29.2, -26.5],
                        [29.2, -26.4],
                        [29.1, -26.5],
                    ],
                ],
            },
            properties: { evidence_tier: '[GAP]' },
        };

        expect(resolveFeaturePathOptions(underground).dashArray).toBe('6 4');
        expect(resolveFeaturePathOptions(gapPoly).dashArray).toBe('2 5');
    });

    it('resolves SVG fill-pattern URL callback and scales opacity multiplier cleanly', () => {
        const poly: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [
                    [
                        [29.1, -26.5],
                        [29.2, -26.5],
                        [29.2, -26.4],
                        [29.1, -26.5],
                    ],
                ],
            },
            properties: {
                fill: '#ae3ec9',
                'fill-pattern': 'diagonal-ne',
                'fill-pattern-spacing': 12,
                'fill-pattern-opacity': 0.6,
            },
        };

        const resolved = resolveFeatureStyle(poly, {
            opacityMultiplier: 0.5,
            registerPatternUrl: (cfg) => `url(#test-${cfg.pattern})`,
        });
        expect(resolved.pattern?.pattern).toBe('diagonal-ne');
        expect(resolved.pattern?.spacing).toBe(12);
        expect(resolved.pattern?.opacity).toBeCloseTo(0.3);
        expect(resolved.pathOptions.fillColor).toBe('url(#test-diagonal-ne)');
        expect(resolved.pathOptions.fillOpacity).toBeCloseTo(0.5);
    });

    it('builds escaped geometric SVG shapes for diamond, triangle, square, ring, and crosshair', () => {
        for (const shape of [
            'circle',
            'dot',
            'diamond',
            'triangle',
            'square',
            'ring',
            'crosshair',
        ] as const) {
            const svg = buildGeometricShapeSvg(
                shape,
                '#d9480f',
                '#ffffff',
                24,
                '<X',
            );
            expect(svg).toContain('<svg');
            expect(svg).not.toContain('<X');
            expect(svg).toContain('#d9480f');
        }
    });

    it('extracts title, description, and layer-group fallback chains cleanly', () => {
        const feat: Feature<Geometry> = {
            type: 'Feature',
            geometry: { type: 'Point', coordinates: [29.1, -26.5] },
            properties: {
                title: 'ROMPCO Valve 4',
                description: 'Mozambique gas trunkline crossing',
                corridor_class: 'gas',
            },
        };
        expect(extractFeatureTitle(feat, 'fallback')).toBe('ROMPCO Valve 4');
        expect(extractFeatureDescription(feat)).toBe(
            'Mozambique gas trunkline crossing',
        );
        expect(extractFeatureGroup(feat)).toBe('gas');
    });
});

describe('layerSummary & Cartographic Legend aggregation', () => {
    it('groups GeoJSON features by sub-group and deduplicates visible legend entries', () => {
        const layer = new GeoJsonLayer(makeFile('pipelines.geojson'));
        layer.geojson = {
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
                        corridor_class: 'gas',
                        stroke: '#d97706',
                        'flow-direction': 'forward',
                    },
                },
                {
                    type: 'Feature',
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [29.2, -26.5],
                            [29.3, -26.5],
                        ],
                    },
                    properties: {
                        corridor_class: 'gas',
                        stroke: '#d97706',
                        'flow-direction': 'forward',
                    },
                },
                {
                    type: 'Feature',
                    geometry: { type: 'Point', coordinates: [29.1, -26.5] },
                    properties: {
                        role: 'trajectory_node',
                        stroke: '#0284c7',
                    },
                },
            ],
        };

        const summaries = buildLayerFileSummaries([layer]);
        expect(summaries).toHaveLength(1);
        expect(summaries[0].featureCount).toBe(3);
        expect(summaries[0].pointCount).toBe(1);
        expect(summaries[0].subGroups).toHaveLength(2);

        const legendAll = buildCartographicLegendEntries([layer], [], false);
        expect(legendAll).toHaveLength(2);
        const gasRow = legendAll.find((e) => e.label === 'Gas');
        expect(gasRow?.count).toBe(2);
        expect(gasRow?.flowDirection).toBe('forward');

        const legendNoPoints = buildCartographicLegendEntries(
            [layer],
            [],
            true,
        );
        expect(legendNoPoints).toHaveLength(1);
        expect(
            isFeatureHiddenByState(
                'pipelines.geojson',
                'gas',
                'LineString',
                new Set(['pipelines.geojson::gas']),
                false,
            ),
        ).toBe(true);
    });
});

describe('Query GeoJSON [prop:val] and geom: operators', () => {
    it('evaluates [prop:val] and geom:polygon|line|point against GeoJsonLayer and GeoJsonFeatureHandle', () => {
        const { app } = makeApp();
        const file = makeFile('corridors.geojson');
        const layer = new GeoJsonLayer(file);
        const polyFeature: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'Polygon',
                coordinates: [
                    [
                        [29.1, -26.5],
                        [29.2, -26.5],
                        [29.2, -26.4],
                        [29.1, -26.5],
                    ],
                ],
            },
            properties: {
                corridor_class: 'water_slurry',
                evidence_tier: '[EVIDENCE]',
                nested: { raw: 1 },
            },
        };
        const lineFeature: Feature<Geometry> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.5],
                ],
            },
            properties: {
                corridor_class: 'gas',
                location: 'underground',
            },
        };
        layer.geojson = {
            type: 'FeatureCollection',
            features: [polyFeature, lineFeature],
        };

        const qPoly = new Query(app as unknown as App, 'geom:polygon');
        expect(qPoly.testLayer(layer)).toBe(true);
        expect(qPoly.testLayer(layer, polyFeature)).toBe(true);
        expect(qPoly.testLayer(layer, lineFeature)).toBe(false);

        const qGasUnderground = new Query(
            app as unknown as App,
            '[corridor_class:gas] AND [location:underground] AND geom:line',
        );
        expect(qGasUnderground.testLayer(layer, lineFeature)).toBe(true);
        expect(qGasUnderground.testLayer(layer, polyFeature)).toBe(false);

        const handle = new GeoJsonFeatureHandle(layer, polyFeature, 0);
        expect(
            new Query(
                app as unknown as App,
                '[evidence_tier:evidence]',
            ).testLayer(handle),
        ).toBe(true);

        // Compound AND across a FeatureCollection MUST evaluate per-feature (never cross-matching Feature 0 + Feature 1)
        const crossMatchQuery = new Query(
            app as unknown as App,
            '[corridor_class:water_slurry] AND [location:underground]',
        );
        expect(crossMatchQuery.testLayer(layer)).toBe(false);

        // Array-of-objects properties must not throw in normalizePropertyValues
        expect(normalizePropertyValues([{ id: 1 }, 'verified', 42])).toEqual([
            'verified',
            '42',
        ]);

        // Quote-safe geom: does not corrupt [geom:line] property queries
        const propGeomQuery = new Query(app as unknown as App, '[geom:line]');
        expect(propGeomQuery.testLayer(layer)).toBe(false);
    });
});

describe('Leaflet pointToLayer style isolation, pin symbols, z-index & Google Maps URL allowlist', () => {
    it('preserves dot fillOpacity > 0 and none opacity === 0 when rendered through real L.geoJSON()', () => {
        const fc = {
            type: 'FeatureCollection' as const,
            features: [
                {
                    type: 'Feature' as const,
                    geometry: {
                        type: 'Point' as const,
                        coordinates: [29.18, -26.51],
                    },
                    properties: {
                        role: 'trajectory_node',
                        stroke: '#d9480f',
                    },
                },
                {
                    type: 'Feature' as const,
                    geometry: {
                        type: 'Point' as const,
                        coordinates: [29.2, -26.52],
                    },
                    properties: {
                        'marker-shape': 'none',
                    },
                },
            ],
        };
        const iconFactory = new IconFactory({} as any);
        const layers: leaflet.CircleMarker[] = [];

        leaflet.geoJSON(fc, {
            style: (feature) => {
                const gType = feature?.geometry?.type;
                if (gType === 'Point' || gType === 'MultiPoint') return {};
                return resolveFeatureStyle(feature).pathOptions;
            },
            pointToLayer: (feature: Feature<Point>, latlng: leaflet.LatLng) => {
                const resolved = resolveFeatureStyle(feature);
                const pt = createGeoJsonPointLayer(
                    latlng,
                    resolved,
                    iconFactory,
                );
                layers.push(pt as leaflet.CircleMarker);
                return pt;
            },
        });

        expect(layers).toHaveLength(2);
        // trajectory_node dot keeps fillOpacity > 0 and radius 4.5
        expect(layers[0].options.radius).toBe(4.5);
        expect(layers[0].options.fillOpacity).toBeGreaterThan(0);
        // marker-shape: none stays completely hidden and non-interactive
        expect(layers[1].options.opacity).toBe(0);
        expect(layers[1].options.fillOpacity).toBe(0);
        expect(layers[1].options.interactive).toBe(false);
        expect(CARTOGRAPHY_PANE_ZINDEX[CARTOGRAPHY_PANES.GEOJSON_POINTS]).toBe(
            550,
        );
    });

    it('renders non-FA marker-symbol ("1", "B2", "🏭") on pin shape without falling back to ❓', () => {
        const iconFactory = new IconFactory({} as any);
        for (const sym of ['1', 'B2', '🏭']) {
            const feat: Feature<Point> = {
                type: 'Feature',
                geometry: { type: 'Point', coordinates: [29.18, -26.51] },
                properties: {
                    'marker-shape': 'pin',
                    'marker-color': '#d9480f',
                    'marker-symbol': sym,
                },
            };
            const resolved = resolveFeatureStyle(feat);
            const marker = createGeoJsonPointLayer(
                leaflet.latLng(-26.51, 29.18),
                resolved,
                iconFactory,
            ) as leaflet.Marker;
            const inner = String(
                (marker.options.icon?.options as { innerHTML?: string })
                    ?.innerHTML ?? '',
            );
            expect(inner).toContain(sym);
            expect(inner).not.toContain('❓');
        }
    });

    it('strictly allowlists HTTPS Google Maps hosts and rejects untrusted URLs', () => {
        expect(
            sanitizeGoogleMapsUrl('https://maps.google.com/?q=-26.51,29.18'),
        ).toBe('https://maps.google.com/?q=-26.51,29.18');
        expect(
            sanitizeGoogleMapsUrl(
                'https://www.google.com/maps/place/-26.51,29.18',
            ),
        ).toBe('https://www.google.com/maps/place/-26.51,29.18');
        expect(sanitizeGoogleMapsUrl('https://maps.app.goo.gl/abc123')).toBe(
            'https://maps.app.goo.gl/abc123',
        );
        expect(
            sanitizeGoogleMapsUrl('http://maps.google.com/?q=-26.51,29.18'),
        ).toBe('');
        expect(sanitizeGoogleMapsUrl('https://evil.example.com/phish')).toBe(
            '',
        );
        expect(sanitizeGoogleMapsUrl('https://www.google.com/search?q=x')).toBe(
            '',
        );
        expect(sanitizeGoogleMapsUrl('javascript:alert(1)')).toBe('');
    });
});
