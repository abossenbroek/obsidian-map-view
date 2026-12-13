/**
 * @module fovGeometry
 *
 * Geodesic camera sightline, field-of-view (FOV) wedge, and concentric range-ring
 * geometry engine for large-format (`4x5`), medium-format (`6x7`, `iq3-100`), and
 * full-frame (`35mm`) telephoto photographic fieldwork (`75–1200 mm`).
 *
 * Automatically recognizes studio/vault camera metadata properties such as
 * `bearing_to_secunda_deg`, `dist_to_secunda_km`, `recommended_4x5_lens_mm`,
 * `primary_lens_4x5_fov_deg`, `fov_bearing_deg`, `fov_angle_deg`, and `fov_range_km`.
 */

import type { Feature, Polygon } from 'geojson';
import {
    clampNumber,
    escapeSvgText,
} from 'src/cartography/geojsonStyleResolver';
import { GeoLatLng, geoLatLng, type LatLngLike } from 'src/geo/latLng';
import { sanitizeCssColor } from 'src/markerIcons';

/** IUGG mean spherical Earth radius in kilometers (`6371.0088 km`). */
export const EARTH_RADIUS_KM = 6371.0088;

/** Supported camera sensor/film format identifiers. */
export type CameraFormat = '4x5' | '6x7' | 'iq3-100' | '35mm';

/** Physical usable sensor/film gate dimensions in millimeters. */
export interface CameraGateDimensions {
    /** Usable horizontal gate width in millimeters (landscape orientation). */
    widthMm: number;
    /** Usable vertical gate height in millimeters (landscape orientation). */
    heightMm: number;
    /** Human-readable format display name. */
    label: string;
}

/** Canonical camera gate dimensions for photographic fieldwork formats. */
export const CAMERA_GATES: Record<CameraFormat, CameraGateDimensions> = {
    '4x5': { widthMm: 120, heightMm: 95, label: '4×5 Large Format' },
    '6x7': { widthMm: 70, heightMm: 56, label: '6×7 Medium Format' },
    'iq3-100': {
        widthMm: 53.7,
        heightMm: 40.4,
        label: 'Phase One IQ3 100MP',
    },
    '35mm': { widthMm: 36, heightMm: 24, label: '35mm Full Frame' },
};

/** Geographic latitude/longitude coordinate pair in WGS84 decimal degrees. */
export interface GeoPoint {
    /** Latitude in decimal degrees (`[-90, 90]`). */
    lat: number;
    /** Longitude in decimal degrees (`[-180, 180]`). */
    lng: number;
}

/** Resolved camera sightline / FOV wedge specification extracted from note YAML or GeoJSON properties. */
export interface CameraFovSpec {
    /** Azimuth clockwise from True North in degrees `[0, 360)`. */
    bearingDeg: number;
    /** Full horizontal field-of-view angle in degrees `(0, 170]`. */
    fovAngleDeg: number;
    /** Reach of the sightline / wedge in kilometers. */
    rangeKm: number;
    /** Camera format identifier. */
    cameraFormat: CameraFormat;
    /** Optional focal length in millimeters (e.g., `90`, `150`, `300`, `600`, `800`, `1200`). */
    focalLengthMm?: number;
    /** Whether `fovAngleDeg` was derived from (or consistent with) `focalLengthMm`, controlling badge display. */
    showFocalLengthOnBadge?: boolean;
    /** Optional concentric range ring radii in kilometers (capped at 8 rings). */
    rangeRadiiKm?: number[];
    /** Optional accent CSS color for wedge fill and sightline stroke. */
    color?: string;
    /** Optional display label appended to midpoint badge. */
    label?: string;
}

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;

/**
 * Normalize an angle in degrees into `[0, 360)`.
 * @param deg Input bearing in degrees.
 * @returns Normalized angle in `[0, 360)`.
 */
export function normalizeBearingDeg(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    const mod = deg % 360;
    return mod < 0 ? mod + 360 : mod;
}

/**
 * Compute horizontal field-of-view angle in degrees for a camera format and focal length
 * using the rectilinear pinhole formula `2 * atan(gate / (2 * focalLengthMm))`.
 * @param format Camera sensor/film format (`'4x5'`, `'6x7'`, `'iq3-100'`, or `'35mm'`).
 * @param focalLengthMm Lens focal length in millimeters (must be `> 0`).
 * @param orientation Optional frame orientation (`'landscape'` uses `widthMm`, `'portrait'` uses `heightMm`).
 * @returns Horizontal angular field of view in degrees.
 * @throws When `focalLengthMm` is not a positive finite number.
 */
export function computeHorizontalFovDeg(
    format: CameraFormat,
    focalLengthMm: number,
    orientation: 'landscape' | 'portrait' = 'landscape',
): number {
    if (!Number.isFinite(focalLengthMm) || focalLengthMm <= 0) {
        throw new Error(
            `focalLengthMm must be a positive finite number (got ${focalLengthMm})`,
        );
    }
    const gate = CAMERA_GATES[format];
    const dimMm = orientation === 'portrait' ? gate.heightMm : gate.widthMm;
    return 2 * Math.atan(dimMm / (2 * focalLengthMm)) * RAD_TO_DEG;
}

/**
 * Compute the projected horizontal frame width in kilometers at `distanceKm` for a given `fovAngleDeg`.
 * @param distanceKm Distance from camera to target plane in kilometers.
 * @param fovAngleDeg Full horizontal angular FOV in degrees.
 * @returns Projected frame width in kilometers.
 */
export function computeFrameWidthKm(
    distanceKm: number,
    fovAngleDeg: number,
): number {
    if (
        !Number.isFinite(distanceKm) ||
        distanceKm <= 0 ||
        !Number.isFinite(fovAngleDeg) ||
        fovAngleDeg <= 0 ||
        fovAngleDeg >= 179
    ) {
        return 0;
    }
    return 2 * distanceKm * Math.tan((fovAngleDeg * DEG_TO_RAD) / 2);
}

/**
 * Compute the WGS84 spherical geodesic destination point given an origin, initial true bearing,
 * and surface distance in kilometers.
 * @param lat Origin latitude in decimal degrees.
 * @param lng Origin longitude in decimal degrees.
 * @param bearingDeg Initial azimuth clockwise from True North in degrees.
 * @param distanceKm Great-circle distance in kilometers.
 * @returns Destination {@link GeoPoint} with longitude normalized to `[-180, 180]`.
 */
export function destinationPoint(
    lat: number,
    lng: number,
    bearingDeg: number,
    distanceKm: number,
): GeoPoint {
    const phi1 = lat * DEG_TO_RAD;
    const lambda1 = lng * DEG_TO_RAD;
    const theta = normalizeBearingDeg(bearingDeg) * DEG_TO_RAD;
    const delta = distanceKm / EARTH_RADIUS_KM;

    const sinPhi1 = Math.sin(phi1);
    const cosPhi1 = Math.cos(phi1);
    const sinDelta = Math.sin(delta);
    const cosDelta = Math.cos(delta);

    const sinPhi2 = sinPhi1 * cosDelta + cosPhi1 * sinDelta * Math.cos(theta);
    const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
    const y = Math.sin(theta) * sinDelta * cosPhi1;
    const x = cosDelta - sinPhi1 * Math.sin(phi2);
    const lambda2 = lambda1 + Math.atan2(y, x);

    let destLng = lambda2 * RAD_TO_DEG;
    destLng = ((destLng + 540) % 360) - 180;
    return {
        lat: phi2 * RAD_TO_DEG,
        lng: destLng,
    };
}

/**
 * Compute haversine great-circle distance (km), forward initial bearing, and back azimuth
 * between two WGS84 coordinates.
 * @param lat1 Origin latitude in degrees.
 * @param lng1 Origin longitude in degrees.
 * @param lat2 Target latitude in degrees.
 * @param lng2 Target longitude in degrees.
 * @returns Object containing `distanceKm`, `bearingDeg` (`[0, 360)`), and `backAzimuthDeg` (`[0, 360)`).
 */
export function geodesicDistanceAndBearing(
    lat1: number,
    lng1: number,
    lat2: number,
    lng2: number,
): { distanceKm: number; bearingDeg: number; backAzimuthDeg: number } {
    const phi1 = lat1 * DEG_TO_RAD;
    const phi2 = lat2 * DEG_TO_RAD;
    const dPhi = (lat2 - lat1) * DEG_TO_RAD;
    const dLambda = (lng2 - lng1) * DEG_TO_RAD;

    const sinHalfDPhi = Math.sin(dPhi / 2);
    const sinHalfDLam = Math.sin(dLambda / 2);
    const a =
        sinHalfDPhi * sinHalfDPhi +
        Math.cos(phi1) * Math.cos(phi2) * sinHalfDLam * sinHalfDLam;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    const distanceKm = EARTH_RADIUS_KM * c;

    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x =
        Math.cos(phi1) * Math.sin(phi2) -
        Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    const bearingDeg = normalizeBearingDeg(Math.atan2(y, x) * RAD_TO_DEG);

    // True spherical reverse initial bearing from (lat2, lng2) back to (lat1, lng1)
    const revY = Math.sin(-dLambda) * Math.cos(phi1);
    const revX =
        Math.cos(phi2) * Math.sin(phi1) -
        Math.sin(phi2) * Math.cos(phi1) * Math.cos(-dLambda);
    const backAzimuthDeg = normalizeBearingDeg(
        Math.atan2(revY, revX) * RAD_TO_DEG,
    );

    return { distanceKm, bearingDeg, backAzimuthDeg };
}

/**
 * Build closed geodesic FOV wedge ring vertices `[origin, arc_0, ..., arc_N, origin]` in `[lat, lng]` order.
 * @param originLat Camera tripod latitude in degrees.
 * @param originLng Camera tripod longitude in degrees.
 * @param bearingDeg Centerline azimuth clockwise from True North in degrees.
 * @param fovAngleDeg Full horizontal FOV angle in degrees.
 * @param rangeKm Sightline reach in kilometers.
 * @param arcSteps Number of segments along the far arc (clamped to `[4, 72]`, defaults to `24`).
 * @returns Closed array of {@link GeoPoint} vertices forming the FOV sector polygon.
 */
export function buildFovWedgePoints(
    originLat: number,
    originLng: number,
    bearingDeg: number,
    fovAngleDeg: number,
    rangeKm: number,
    arcSteps = 24,
): GeoPoint[] {
    const clampedFov = clampNumber(fovAngleDeg, 0.2, 175, 40);
    const clampedRange = clampNumber(rangeKm, 0.05, 500, 10);
    const steps = Math.round(clampNumber(arcSteps, 4, 72, 24));
    const halfFov = clampedFov / 2;
    const startBearing = bearingDeg - halfFov;

    const origin: GeoPoint = { lat: originLat, lng: originLng };
    const ring: GeoPoint[] = [origin];
    for (let i = 0; i <= steps; i++) {
        const angle = startBearing + (clampedFov * i) / steps;
        ring.push(destinationPoint(originLat, originLng, angle, clampedRange));
    }
    ring.push(origin);
    return ring;
}

/**
 * Build a geodesic circle (range ring) as closed {@link GeoPoint} coordinates.
 * @param centerLat Center latitude in degrees.
 * @param centerLng Center longitude in degrees.
 * @param radiusKm Radius in kilometers.
 * @param steps Number of angular vertices (clamped to `[16, 180]`, defaults to `72`).
 * @returns Closed array of {@link GeoPoint} vertices.
 */
export function buildRangeRingPoints(
    centerLat: number,
    centerLng: number,
    radiusKm: number,
    steps = 72,
): GeoPoint[] {
    const clampedRadius = clampNumber(radiusKm, 0.01, 2000, 10);
    const n = Math.round(clampNumber(steps, 16, 180, 72));
    const ring: GeoPoint[] = [];
    for (let i = 0; i <= n; i++) {
        const bearing = (360 * i) / n;
        ring.push(
            destinationPoint(centerLat, centerLng, bearing, clampedRadius),
        );
    }
    return ring;
}

/**
 * Build an RFC 7946 GeoJSON `Feature<Polygon>` representing a geodesic FOV wedge,
 * wound counter-clockwise (CCW) per RFC 7946 §3.1.6 and pre-populated with Simplestyle + optical metadata.
 * @param originLat Camera tripod latitude.
 * @param originLng Camera tripod longitude.
 * @param spec Resolved camera FOV parameters.
 * @param extraProps Optional additional properties (such as `stroke`, `fill-pattern`, `name`).
 * @returns Standard RFC 7946 GeoJSON Polygon feature with CCW exterior ring winding.
 */
export function buildFovWedgeGeoJsonFeature(
    originLat: number,
    originLng: number,
    spec: CameraFovSpec,
    extraProps: Record<string, unknown> = {},
): Feature<Polygon> {
    // buildFovWedgePoints sweeps clockwise in compass azimuth; reversing produces
    // an RFC 7946 counter-clockwise (right-hand rule) exterior ring in [lng, lat].
    const cwRing = buildFovWedgePoints(
        originLat,
        originLng,
        spec.bearingDeg,
        spec.fovAngleDeg,
        spec.rangeKm,
        24,
    );
    const ccwRing = [...cwRing].reverse();
    const coords = ccwRing.map((pt) => [
        Number(pt.lng.toFixed(6)),
        Number(pt.lat.toFixed(6)),
    ]);
    const color = sanitizeCssColor(spec.color) || '#d97706';
    return {
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [coords],
        },
        properties: {
            'annotation-type': 'fov-wedge',
            fov_bearing_deg: Number(
                normalizeBearingDeg(spec.bearingDeg).toFixed(2),
            ),
            fov_angle_deg: Number(spec.fovAngleDeg.toFixed(2)),
            fov_range_km: Number(spec.rangeKm.toFixed(2)),
            camera_format: spec.cameraFormat,
            ...(spec.focalLengthMm
                ? { focal_length_mm: spec.focalLengthMm }
                : {}),
            stroke: color,
            'stroke-width': 1.6,
            'stroke-opacity': 0.85,
            fill: color,
            'fill-opacity': 0.14,
            'layer-group': 'camera_fov',
            ...extraProps,
        },
    };
}

/**
 * Parse a finite number from a scalar number, numeric string, or the first element of a numeric array.
 * @param raw Candidate property value.
 * @returns Finite number, or `null` if unavailable.
 */
function parseFirstNumber(raw: unknown): number | null {
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim().length > 0) {
        const parsed = Number(raw.trim());
        if (Number.isFinite(parsed)) return parsed;
    }
    if (Array.isArray(raw) && raw.length > 0) {
        return parseFirstNumber(raw[0]);
    }
    return null;
}

const POSITIVE_KM_RE = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+))\s*(?:km)?\s*$/i;

/**
 * Parse a strictly positive distance in kilometers from a numeric scalar,
 * plain or `km`-suffixed string (e.g. `"7.14 km"`), or the first element of
 * an array. Non-positive values (`<= 0`) and unrecognized units return `null`
 * so callers fall through to subsequent fallback keys or defaults.
 * @param raw Candidate property value.
 * @returns Strictly positive finite kilometer distance, or `null` if invalid/non-positive.
 */
function parsePositiveKm(raw: unknown): number | null {
    if (typeof raw === 'number') {
        return Number.isFinite(raw) && raw > 0 ? raw : null;
    }
    if (typeof raw === 'string') {
        const match = POSITIVE_KM_RE.exec(raw);
        if (!match) return null;
        const parsed = Number(match[1]);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
    }
    if (Array.isArray(raw) && raw.length > 0) {
        return parsePositiveKm(raw[0]);
    }
    return null;
}

/**
 * Parse a camera format token into a canonical {@link CameraFormat}.
 * @param raw Candidate format string.
 * @returns Canonical `CameraFormat`, defaulting to `'4x5'`.
 */
export function parseCameraFormat(raw: unknown): CameraFormat {
    if (typeof raw !== 'string') return '4x5';
    const norm = raw.trim().toLowerCase().replace('×', 'x');
    if (norm === '6x7') return '6x7';
    if (
        norm === 'iq3-100' ||
        norm === 'iq3100' ||
        norm === 'medium-digital' ||
        norm === 'iq3'
    ) {
        return 'iq3-100';
    }
    if (norm === '35mm' || norm === 'ff' || norm === 'full-frame') {
        return '35mm';
    }
    return '4x5';
}

/**
 * Automatically extract a {@link CameraFovSpec} from note YAML frontmatter or GeoJSON
 * `Feature.properties`, recognizing both standard keys (`fov_bearing_deg`, `fov_angle_deg`,
 * `fov_range_km`, `camera_format`, `focal_length_mm`) and studio fieldwork properties
 * (`bearing_to_secunda_deg`, `dist_to_secunda_km`, `dist_to_b2_km`, `range_km`, `dist_km`,
 * `recommended_4x5_lens_mm`, `primary_lens_4x5_fov_deg`).
 *
 * @remarks
 * Range keys are evaluated in strict precedence order:
 * `fov_range_km` -> `fov-range-km` -> `dist_to_secunda_km` -> `dist_to_b2_km` ->
 * `range_km` -> `dist_km`, falling back to `12 km` when absent or invalid.
 * Each candidate accepts a strictly positive finite number or optional `km`-suffixed
 * string (e.g. `"7.14 km"`); non-positive (`<= 0`), non-numeric, or non-kilometer
 * values (e.g. `"10 m"`) fall through to the next key or the `12 km` default.
 *
 * @param props Property dictionary from GeoJSON `feature.properties` or Obsidian frontmatter.
 * @returns Resolved {@link CameraFovSpec}, or `null` when no bearing property is present.
 */
export function extractFovSpecFromProperties(
    props: Record<string, unknown> | null | undefined,
): CameraFovSpec | null {
    if (!props) return null;

    const bearing =
        parseFirstNumber(props.fov_bearing_deg) ??
        parseFirstNumber(props['fov-bearing-deg']) ??
        parseFirstNumber(props.bearing_to_secunda_deg) ??
        parseFirstNumber(props.bearing_to_b2_deg) ??
        parseFirstNumber(props.bearing_to_grootdraai_wall_deg);
    if (bearing === null) return null;

    const has4x5Fields =
        props.recommended_4x5_lens_mm !== undefined ||
        props.primary_lens_4x5_fov_deg !== undefined;
    const cameraFormat = parseCameraFormat(
        props.camera_format ??
            props['camera-format'] ??
            (has4x5Fields ? '4x5' : undefined),
    );

    const focalLengthMm =
        parseFirstNumber(props.focal_length_mm) ??
        parseFirstNumber(props['focal-length-mm']) ??
        parseFirstNumber(props.recommended_4x5_lens_mm) ??
        parseFirstNumber(props.lens_mm) ??
        undefined;

    const explicitFov =
        parseFirstNumber(props.fov_angle_deg) ??
        parseFirstNumber(props['fov-angle-deg']) ??
        parseFirstNumber(props.primary_lens_4x5_fov_deg) ??
        parseFirstNumber(props.fov_deg);

    const hasExplicitFov =
        explicitFov !== null && explicitFov > 0 && explicitFov < 175;
    const fovAngleDeg = hasExplicitFov
        ? explicitFov
        : focalLengthMm && focalLengthMm > 0
          ? computeHorizontalFovDeg(cameraFormat, focalLengthMm)
          : computeHorizontalFovDeg(cameraFormat, 150);

    const showFocalLengthOnBadge = Boolean(
        focalLengthMm &&
        focalLengthMm > 0 &&
        (!hasExplicitFov ||
            Math.abs(
                computeHorizontalFovDeg(cameraFormat, focalLengthMm) -
                    fovAngleDeg,
            ) < 1.5),
    );

    const rangeKm =
        parsePositiveKm(props.fov_range_km) ??
        parsePositiveKm(props['fov-range-km']) ??
        parsePositiveKm(props.dist_to_secunda_km) ??
        parsePositiveKm(props.dist_to_b2_km) ??
        parsePositiveKm(props.range_km) ??
        parsePositiveKm(props.dist_km) ??
        12;

    let rangeRadiiKm: number[] | undefined;
    const rawRadii = props['range-radii-km'] ?? props.range_radii_km;
    if (Array.isArray(rawRadii)) {
        const nums = rawRadii
            .map((r) => parseFirstNumber(r))
            .filter((r): r is number => r !== null && r > 0)
            .slice(0, 8);
        if (nums.length > 0) rangeRadiiKm = nums;
    }

    const color =
        sanitizeCssColor(
            (props['fov-color'] ?? props.stroke ?? props['marker-color']) as
                | string
                | undefined,
        ) || '#d97706';

    return {
        bearingDeg: normalizeBearingDeg(bearing),
        fovAngleDeg,
        rangeKm: clampNumber(rangeKm, 0.2, 400, 12),
        cameraFormat,
        focalLengthMm,
        showFocalLengthOnBadge,
        rangeRadiiKm,
        color,
    };
}

/**
 * Pure geodesic geometry and badge descriptor for a complete camera FOV overlay:
 * - Translucent geodesic FOV sector polygon vertices,
 * - Dashed centerline sightline ray endpoints,
 * - Up to 8 concentric geodesic range-ring polylines,
 * - Optional midpoint distance + azimuth (+ focal length & frame width) badge.
 */
export interface FovOverlayGeometry {
    /** Sanitized CSS color applied to the FOV wedge, sightline, rings, and badge border. */
    color: string;
    /** Closed WGS84 polygon vertices tracing the geodesic FOV wedge. */
    wedgePoints: GeoLatLng[];
    /** Two-point `[origin, tip]` geodesic centerline sightline ray. */
    centerline: [GeoLatLng, GeoLatLng];
    /** Up to 8 closed geodesic range-ring polylines around the camera origin. */
    rangeRings: GeoLatLng[][];
    /** Optional midpoint distance/azimuth/lens badge coordinate and escaped markup. */
    midpointBadge: {
        /** WGS84 midpoint coordinate along the sightline ray. */
        location: GeoLatLng;
        /** Plain-text label summarizing range, azimuth, lens, and frame width. */
        text: string;
        /** Escaped HTML pill markup for DOM or canvas badge rendering. */
        html: string;
    } | null;
}

/**
 * Build pure WGS84 geometry and badge descriptors for a complete camera FOV overlay
 * without coupling to any DOM or rendering engine.
 * @param origin Camera tripod coordinate.
 * @param spec Resolved {@link CameraFovSpec}.
 * @param showMidpointBadge Whether to compute the midpoint distance/azimuth pill (defaults to `true`).
 * @returns {@link FovOverlayGeometry} ready for WebGL or SVG rendering.
 */
export function buildFovOverlayGeometry(
    origin: GeoLatLng | LatLngLike,
    spec: CameraFovSpec,
    showMidpointBadge = true,
): FovOverlayGeometry {
    const color = sanitizeCssColor(spec.color) || '#d97706';
    const originCoord = geoLatLng(origin.lat, origin.lng);

    // 1. FOV cone sector polygon
    const wedgePts = buildFovWedgePoints(
        originCoord.lat,
        originCoord.lng,
        spec.bearingDeg,
        spec.fovAngleDeg,
        spec.rangeKm,
        24,
    );
    const wedgePoints = wedgePts.map((pt) => geoLatLng(pt.lat, pt.lng));

    // 2. Centerline sightline ray
    const tip = destinationPoint(
        originCoord.lat,
        originCoord.lng,
        spec.bearingDeg,
        spec.rangeKm,
    );
    const centerline: [GeoLatLng, GeoLatLng] = [
        originCoord,
        geoLatLng(tip.lat, tip.lng),
    ];

    // 3. Optional range rings (capped at 8)
    const rangeRings: GeoLatLng[][] = [];
    if (spec.rangeRadiiKm && spec.rangeRadiiKm.length > 0) {
        for (const radius of spec.rangeRadiiKm.slice(0, 8)) {
            const ringPts = buildRangeRingPoints(
                originCoord.lat,
                originCoord.lng,
                radius,
                64,
            );
            rangeRings.push(ringPts.map((pt) => geoLatLng(pt.lat, pt.lng)));
        }
    }

    // 4. Midpoint distance / azimuth / optical frame-width badge
    let midpointBadge: FovOverlayGeometry['midpointBadge'] = null;
    if (showMidpointBadge) {
        const mid = destinationPoint(
            originCoord.lat,
            originCoord.lng,
            spec.bearingDeg,
            spec.rangeKm * 0.55,
        );
        const bearingText = `${Math.round(normalizeBearingDeg(spec.bearingDeg))
            .toString()
            .padStart(3, '0')}°`;
        const showFocal =
            spec.focalLengthMm && spec.showFocalLengthOnBadge !== false;
        const lensPart = showFocal
            ? ` · ${spec.cameraFormat} ${Math.round(spec.focalLengthMm)}mm`
            : ` · ${spec.fovAngleDeg.toFixed(1)}°`;
        const frameWidth = computeFrameWidthKm(spec.rangeKm, spec.fovAngleDeg);
        const widthPart =
            frameWidth >= 0.1 ? ` (${frameWidth.toFixed(1)} km)` : '';
        const text = `${spec.rangeKm.toFixed(1)} km · ${bearingText}${lensPart}${widthPart}`;
        midpointBadge = {
            location: geoLatLng(mid.lat, mid.lng),
            text,
            html: `<span class="mv-fov-badge" style="border-color:${color}">${escapeSvgText(text)}</span>`,
        };
    }

    return {
        color,
        wedgePoints,
        centerline,
        rangeRings,
        midpointBadge,
    };
}
