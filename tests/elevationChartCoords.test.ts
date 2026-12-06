import type { Feature, FeatureCollection, LineString } from 'geojson';
import * as leaflet from 'leaflet';
import { extractElevationProfile } from 'src/cartography/geojsonStyleResolver';
import { describe, expect, it } from 'vitest';

describe('extractElevationProfile ([lng, lat, z] axis-inversion fix)', () => {
    it('converts GeoJSON [lng, lat, z] into leaflet.latLng(lat, lng) before computing distance', () => {
        // Two points near Secunda, South Africa separated by ~1 degree of latitude (~111.19 km)
        // GeoJSON order is [longitude = 29.18, latitude = -26.51, elevation = 1620m]
        const line: Feature<LineString> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.18, -26.51, 1620],
                    [29.18, -25.51, 1750],
                ],
            },
            properties: { name: 'Highveld Transect' },
        };

        const receivedCoords: Array<[leaflet.LatLng, leaflet.LatLng]> = [];
        const points = extractElevationProfile(line, (a, b) => {
            receivedCoords.push([a, b]);
            return a.distanceTo(b);
        });

        expect(points).toHaveLength(2);
        // Verify exact lat/lng order passed into distance callback (NOT swapped!)
        expect(receivedCoords[0][0].lat).toBeCloseTo(-26.51, 5);
        expect(receivedCoords[0][0].lng).toBeCloseTo(29.18, 5);
        expect(receivedCoords[0][1].lat).toBeCloseTo(-25.51, 5);
        expect(receivedCoords[0][1].lng).toBeCloseTo(29.18, 5);

        // 1 degree of latitude is ~111.2 km (if [lng, lat] were swapped as [lat=29.18, lng=-26.51],
        // a 1-degree longitude shift would instead be ~97 km; testing east-west shift exposes swap even more!)
        expect(points[0]).toEqual({ x: 0, y: 1620 });
        expect(points[1].x).toBeGreaterThan(110);
        expect(points[1].x).toBeLessThan(112.5);
        expect(points[1].y).toBe(1750);
    });

    it('computes accurate east-west distance at high latitude (catches [lng,lat] inversion)', () => {
        // At 60° N (e.g., Oslo), 1° of longitude is ~55.6 km, whereas 1° of latitude would be ~111.2 km!
        // Swapping [lng, lat] would miscompute distance by ~2x!
        const osloLine: Feature<LineString> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [10.0, 60.0, 100],
                    [11.0, 60.0, 250],
                ],
            },
            properties: {},
        };

        const points = extractElevationProfile(osloLine);
        expect(points).toHaveLength(2);
        // True east-west distance at 60°N for Δlng=1° is 111.195 * cos(60°) ≈ 55.6 km
        expect(points[1].x).toBeGreaterThan(54);
        expect(points[1].x).toBeLessThan(57);
    });

    it('uses the hovered Feature geometry directly instead of FeatureCollection features[0]', () => {
        const fc: FeatureCollection = {
            type: 'FeatureCollection',
            features: [
                {
                    type: 'Feature',
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [29.0, -26.0, 1500],
                            [29.1, -26.0, 1510],
                        ],
                    },
                    properties: { name: 'Feature 0' },
                },
                {
                    type: 'Feature',
                    geometry: {
                        type: 'LineString',
                        coordinates: [
                            [29.0, -26.0, 1800],
                            [29.0, -26.1, 1920],
                        ],
                    },
                    properties: { name: 'Feature 1' },
                },
            ],
        };

        const hoveredPoints = extractElevationProfile(fc.features[1]);
        expect(hoveredPoints).toHaveLength(2);
        expect(hoveredPoints[0].y).toBe(1800);
        expect(hoveredPoints[1].y).toBe(1920);
    });

    it('returns empty array when elevation z coordinate is absent', () => {
        const flatLine: Feature<LineString> = {
            type: 'Feature',
            geometry: {
                type: 'LineString',
                coordinates: [
                    [29.1, -26.5],
                    [29.2, -26.5],
                ],
            },
            properties: {},
        };
        expect(extractElevationProfile(flatLine)).toEqual([]);
    });
});
