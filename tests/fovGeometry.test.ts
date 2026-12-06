import {
    buildFovWedgeGeoJsonFeature,
    buildFovWedgePoints,
    buildRangeRingPoints,
    CAMERA_GATES,
    computeFrameWidthKm,
    computeHorizontalFovDeg,
    destinationPoint,
    extractFovSpecFromProperties,
    geodesicDistanceAndBearing,
} from 'src/cartography/fovGeometry';
import { describe, expect, it } from 'vitest';

describe('fovGeometry (4x5, 6x7, IQ3 100, 35mm optical & geodesic math)', () => {
    it('defines canonical physical sensor gates for all 4 camera formats', () => {
        expect(CAMERA_GATES['4x5'].widthMm).toBe(120);
        expect(CAMERA_GATES['4x5'].heightMm).toBe(95);
        expect(CAMERA_GATES['6x7'].widthMm).toBe(70);
        expect(CAMERA_GATES['6x7'].heightMm).toBe(56);
        expect(CAMERA_GATES['iq3-100'].widthMm).toBe(53.7);
        expect(CAMERA_GATES['iq3-100'].heightMm).toBe(40.4);
        expect(CAMERA_GATES['35mm'].widthMm).toBe(36);
        expect(CAMERA_GATES['35mm'].heightMm).toBe(24);
    });

    it('computes accurate rectilinear horizontal FOV across 75–1200 mm lenses', () => {
        // 4x5 (120 mm gate): 90mm -> 2 * atan(60/90) = 67.380°
        expect(computeHorizontalFovDeg('4x5', 90)).toBeCloseTo(67.38, 2);
        // 4x5 150mm -> 43.603°
        expect(computeHorizontalFovDeg('4x5', 150)).toBeCloseTo(43.6, 2);
        // 4x5 300mm -> 22.620°
        expect(computeHorizontalFovDeg('4x5', 300)).toBeCloseTo(22.62, 2);
        // 6x7 (70 mm gate) 150mm -> 2 * atan(35/150) = 26.268°
        expect(computeHorizontalFovDeg('6x7', 150)).toBeCloseTo(26.27, 2);
        // IQ3 100 (53.7 mm gate) 150mm -> 20.30°
        expect(computeHorizontalFovDeg('iq3-100', 150)).toBeCloseTo(20.3, 2);
        // 35mm super-telephotos: 600mm -> 3.437°, 800mm -> 2.578°, 1200mm -> 1.719°
        expect(computeHorizontalFovDeg('35mm', 600)).toBeCloseTo(3.44, 2);
        expect(computeHorizontalFovDeg('35mm', 800)).toBeCloseTo(2.58, 2);
        expect(computeHorizontalFovDeg('35mm', 1200)).toBeCloseTo(1.72, 2);

        expect(() => computeHorizontalFovDeg('4x5', 0)).toThrow();
    });

    it('round-trips geodesic destinationPoint and geodesicDistanceAndBearing accurately', () => {
        const originLat = -26.55;
        const originLng = 29.18;
        const dest = destinationPoint(originLat, originLng, 58.0, 59.4);

        const { distanceKm, bearingDeg, backAzimuthDeg } =
            geodesicDistanceAndBearing(
                originLat,
                originLng,
                dest.lat,
                dest.lng,
            );
        expect(distanceKm).toBeCloseTo(59.4, 2);
        expect(bearingDeg).toBeCloseTo(58.0, 1);
        expect(backAzimuthDeg).toBeCloseTo(238.0, 1);
    });

    it('computes projected frame width at target distance (1200mm on 35mm at 60 km ≈ 1.80 km)', () => {
        const fov1200 = computeHorizontalFovDeg('35mm', 1200);
        const widthKm = computeFrameWidthKm(60, fov1200);
        expect(widthKm).toBeCloseTo(1.8, 2);
    });

    it('builds closed FOV wedge polygons, range rings, and valid RFC 7946 GeoJSON features', () => {
        const pts = buildFovWedgePoints(-26.55, 29.18, 171.4, 43.6, 15, 16);
        expect(pts.length).toBe(19); // origin + 17 arc points + origin
        expect(pts[0]).toEqual(pts[pts.length - 1]);

        const ring = buildRangeRingPoints(-26.55, 29.18, 25, 36);
        expect(ring.length).toBe(37);
        const firstDist = geodesicDistanceAndBearing(
            -26.55,
            29.18,
            ring[0].lat,
            ring[0].lng,
        ).distanceKm;
        expect(firstDist).toBeCloseTo(25, 1);

        const feature = buildFovWedgeGeoJsonFeature(-26.55, 29.18, {
            bearingDeg: 171.4,
            fovAngleDeg: 43.6,
            rangeKm: 15,
            cameraFormat: '4x5',
            focalLengthMm: 150,
            color: '#d97706',
        });
        expect(feature.type).toBe('Feature');
        expect(feature.geometry.type).toBe('Polygon');
        expect(feature.properties?.fov_bearing_deg).toBe(171.4);
        expect(feature.properties?.camera_format).toBe('4x5');
        // RFC 7946 [lng, lat] order verified
        expect(feature.geometry.coordinates[0][0][0]).toBeCloseTo(29.18, 4);
        expect(feature.geometry.coordinates[0][0][1]).toBeCloseTo(-26.55, 4);
    });

    it('auto-recognizes existing studio vault camera/sightline properties', () => {
        const vaultProps = {
            bearing_to_secunda_deg: 58.2,
            dist_to_secunda_km: 59.4,
            recommended_4x5_lens_mm: [150, 300],
            primary_lens_4x5_fov_deg: [43.6, 22.6],
        };
        const spec = extractFovSpecFromProperties(vaultProps);
        expect(spec).not.toBeNull();
        expect(spec?.bearingDeg).toBeCloseTo(58.2, 2);
        expect(spec?.rangeKm).toBeCloseTo(59.4, 2);
        expect(spec?.cameraFormat).toBe('4x5');
        expect(spec?.focalLengthMm).toBe(150);
        expect(spec?.fovAngleDeg).toBeCloseTo(43.6, 2);

        // Generic fov_* keys
        const generic = extractFovSpecFromProperties({
            fov_bearing_deg: 270,
            fov_angle_deg: 3.44,
            fov_range_km: 40,
            camera_format: '35mm',
            focal_length_mm: 600,
        });
        expect(generic?.bearingDeg).toBe(270);
        expect(generic?.cameraFormat).toBe('35mm');
        expect(generic?.fovAngleDeg).toBeCloseTo(3.44, 2);
    });
});
