import {
    buildFovOverlayGeometry,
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
import { GeoLatLng, geoLatLng } from 'src/geo/latLng';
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
        // IQ3 100 (53.7 mm gate): 150mm, 600mm, 800mm, 1200mm
        expect(computeHorizontalFovDeg('iq3-100', 150)).toBeCloseTo(20.3, 2);
        expect(computeHorizontalFovDeg('iq3-100', 600)).toBeCloseTo(5.12, 2);
        expect(computeHorizontalFovDeg('iq3-100', 800)).toBeCloseTo(3.84, 2);
        expect(computeHorizontalFovDeg('iq3-100', 1200)).toBeCloseTo(2.56, 2);
        // 4x5 super-telephoto checks: 600mm -> 11.42°, 800mm -> 8.58°, 1200mm -> 5.72°
        expect(computeHorizontalFovDeg('4x5', 600)).toBeCloseTo(11.42, 2);
        expect(computeHorizontalFovDeg('4x5', 800)).toBeCloseTo(8.58, 2);
        expect(computeHorizontalFovDeg('4x5', 1200)).toBeCloseTo(5.72, 2);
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
        // True spherical reverse bearing at 26.55°S includes ~-0.22° meridian convergence
        expect(backAzimuthDeg).toBeCloseTo(237.78, 1);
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

        // RFC 7946 §3.1.6 counter-clockwise (CCW) exterior ring winding verified (signed shoelace area > 0)
        const coords = feature.geometry.coordinates[0];
        let signedArea2 = 0;
        for (let i = 0; i < coords.length - 1; i++) {
            signedArea2 +=
                coords[i][0] * coords[i + 1][1] -
                coords[i + 1][0] * coords[i][1];
        }
        expect(signedArea2).toBeGreaterThan(0);
    });

    it('computes true spherical reverse bearing on long east-west high-latitude rays', () => {
        // At 60°N going due East (90°) for 1000 km, meridian convergence makes true reverse bearing != 270°
        const dest = destinationPoint(60.0, 10.0, 90.0, 1000);
        const { bearingDeg, backAzimuthDeg } = geodesicDistanceAndBearing(
            60.0,
            10.0,
            dest.lat,
            dest.lng,
        );
        expect(bearingDeg).toBeCloseTo(90.0, 1);
        expect(Math.abs(backAzimuthDeg - 270.0)).toBeGreaterThan(5);
    });

    it('rejects generic bare bearing, caps rangeRadiiKm at 8, and builds Leaflet-free FOV overlay geometry', () => {
        expect(extractFovSpecFromProperties({ bearing: 120 })).toBeNull();

        const capped = extractFovSpecFromProperties({
            fov_bearing_deg: 90,
            range_radii_km: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10],
        });
        expect(capped?.rangeRadiiKm).toHaveLength(8);

        const overlay = buildFovOverlayGeometry(
            geoLatLng(-26.55, 29.18),
            capped!,
        );
        expect(overlay.wedgePoints.length).toBeGreaterThan(20);
        expect(overlay.wedgePoints[0]).toBeInstanceOf(GeoLatLng);
        expect(overlay.centerline).toHaveLength(2);
        expect(overlay.rangeRings).toHaveLength(8);
        expect(overlay.midpointBadge).not.toBeNull();
        expect(overlay.midpointBadge?.location).toBeInstanceOf(GeoLatLng);
        expect(overlay.midpointBadge?.html).toContain('mv-fov-badge');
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

        // Vault Vantages/ + Shotlist/ dist_km fallback (should not clamp to 12 km default)
        const distKmSpec = extractFovSpecFromProperties({
            fov_bearing_deg: 112.5,
            dist_km: 7.14,
            camera_format: '4x5',
            focal_length_mm: 150,
        });
        expect(distKmSpec).not.toBeNull();
        expect(distKmSpec?.rangeKm).toBeCloseTo(7.14, 2);

        // Precedence: range_km wins over dist_km
        const precedenceSpec = extractFovSpecFromProperties({
            fov_bearing_deg: 112.5,
            range_km: 9.5,
            dist_km: 4.2,
        });
        expect(precedenceSpec?.rangeKm).toBeCloseTo(9.5, 2);

        // Unit-suffixed kilometer string ("7.14 km") parses cleanly
        const unitSuffixSpec = extractFovSpecFromProperties({
            fov_bearing_deg: 112.5,
            dist_km: '7.14 km',
        });
        expect(unitSuffixSpec?.rangeKm).toBeCloseTo(7.14, 2);

        // Non-positive, non-numeric, or non-km values fall through to next key / 12 km default (never clamped to 0.2)
        expect(
            extractFovSpecFromProperties({
                fov_bearing_deg: 112.5,
                dist_km: 0,
            })?.rangeKm,
        ).toBe(12);
        expect(
            extractFovSpecFromProperties({
                fov_bearing_deg: 112.5,
                dist_km: -5,
            })?.rangeKm,
        ).toBe(12);
        expect(
            extractFovSpecFromProperties({
                fov_bearing_deg: 112.5,
                dist_km: 'not-a-number',
            })?.rangeKm,
        ).toBe(12);
        expect(
            extractFovSpecFromProperties({
                fov_bearing_deg: 112.5,
                dist_km: '10 m',
            })?.rangeKm,
        ).toBe(12);
        expect(
            extractFovSpecFromProperties({
                fov_bearing_deg: 112.5,
                range_km: 0,
                dist_km: '6.5 km',
            })?.rangeKm,
        ).toBeCloseTo(6.5, 2);
    });
});
