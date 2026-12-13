/**
 * @module geo/latLng
 *
 * Zero-dependency WGS84 geographic coordinate, bounding-box, and Web Mercator
 * zoom-bridge primitives used across Map View's Pure-WebGL architecture.
 *
 * @remarks
 * Key behavioral invariants:
 * - **Canonical 256 px ↔ MapLibre 512 px Zoom Bridge**: {@link canonicalZoomToMapLibre}
 *   (`Math.max(0, canonicalZoom - 1)`) and {@link mapLibreZoomToCanonical} (`glZoom + 1`)
 *   translate between Map View's persisted 256 px tile zoom (used in saved `mapview` code
 *   blocks, presets, settings, and deep links) and MapLibre GL's 512 px tile zoom, where
 *   every zoom level shows twice the linear extent of a 256 px tile. Clamping at `0`
 *   prevents invalid negative MapLibre zoom values.
 * - **Antipode-Safe Haversine Distance**: {@link GeoLatLng.distanceTo} computes great-circle
 *   surface distance on the WGS84 mean spherical radius (`EARTH_MEAN_RADIUS_METERS = 6_371_000` m,
 *   matching Leaflet's `CRS.Earth.R`) and clamps the Haversine radicand `a` to `[0, 1]` before
 *   `Math.sqrt(1 - a)` so floating-point overshoot on antipodal points never yields `NaN`.
 * - **Non-Finite Poisoning Guards**: {@link GeoLatLng}, {@link GeoLatLngBounds},
 *   {@link clampLat}, and {@link normalizeLng} reject or isolate `NaN` and `±Infinity` so
 *   malformed frontmatter or GeoJSON coordinates never poison bounds or equality checks.
 */

/** WGS84 mean Earth radius in meters (matches Leaflet `CRS.Earth.R`). */
export const EARTH_MEAN_RADIUS_METERS = 6_371_000;

/** WGS84 equatorial circumference in meters used for meter-to-degree box sizing. */
const EARTH_EQUATORIAL_CIRCUMFERENCE_METERS = 40_075_017;

/** Maximum latitude representable in Web Mercator (EPSG:3857) projection. */
export const MAX_MERCATOR_LAT = 85.05112878;

const DEG_TO_RAD = Math.PI / 180;
const DEFAULT_EQUALS_MARGIN = 1e-9;

/**
 * Plain structural geographic coordinate accepted across Map View utilities.
 */
export interface LatLngLike {
    /** Latitude in WGS84 degrees (`-90` to `90`). */
    lat: number;
    /** Longitude in WGS84 degrees (`-180` to `180`, or unwrapped). */
    lng: number;
    /** Optional altitude in meters above the WGS84 ellipsoid. */
    alt?: number;
}

/**
 * Flexible geographic coordinate input accepted by {@link GeoLatLng.from} and
 * geometry helpers: a {@link GeoLatLng}, a {@link LatLngLike} object, or a
 * `[lat, lng]` / `[lat, lng, alt]` tuple.
 */
export type LatLngInput =
    | GeoLatLng
    | LatLngLike
    | [number, number]
    | [number, number, number]
    | [number, number, number?];

/**
 * Structural bounding-box interface compatible with both {@link GeoLatLngBounds}
 * and legacy Leaflet `LatLngBounds` instances during staged migration.
 */
export interface LatLngBoundsLike {
    /** Return `true` when the bounding box contains finite corners. */
    isValid(): boolean;
    /** Return the southwest corner. */
    getSouthWest(): LatLngLike;
    /** Return the northeast corner. */
    getNorthEast(): LatLngLike;
}

/**
 * Flexible bounding-box input accepted by {@link GeoLatLngBounds} comparison
 * and containment helpers.
 */
export type LatLngBoundsInput =
    | GeoLatLngBounds
    | LatLngBoundsLike
    | LatLngInput[];

/**
 * Two-dimensional screen or projected plane coordinate in pixels.
 */
export interface GeoPoint2D {
    /** Horizontal pixel coordinate. */
    x: number;
    /** Vertical pixel coordinate. */
    y: number;
}

/**
 * Convert a {@link LatLngInput} into a plain `{ lat, lng, alt }` record without
 * throwing on malformed runtime values.
 * @param input Candidate coordinate object or `[lat, lng, alt?]` tuple.
 * @returns Normalized {@link LatLngLike} object, or `null` when `input` is malformed.
 */
function coerceLatLngLike(input: unknown): LatLngLike | null {
    if (input === null || input === undefined) {
        return null;
    }
    if (Array.isArray(input)) {
        const items: unknown[] = input;
        if (items.length < 2) {
            return null;
        }
        const lat = items[0];
        const lng = items[1];
        if (typeof lat !== 'number' || typeof lng !== 'number') {
            return null;
        }
        const alt = items.length >= 3 ? items[2] : undefined;
        if (alt !== undefined && typeof alt !== 'number') {
            return null;
        }
        return typeof alt === 'number' ? { lat, lng, alt } : { lat, lng };
    }
    if (typeof input === 'object') {
        const record = input as {
            lat?: unknown;
            lng?: unknown;
            alt?: unknown;
        };
        if (typeof record.lat !== 'number' || typeof record.lng !== 'number') {
            return null;
        }
        const alt = record.alt;
        if (alt !== undefined && typeof alt !== 'number') {
            return null;
        }
        return typeof alt === 'number'
            ? { lat: record.lat, lng: record.lng, alt }
            : { lat: record.lat, lng: record.lng };
    }
    return null;
}

/**
 * Check whether an unknown value is a bounds-like object exposing
 * `getSouthWest()` and `getNorthEast()`.
 * @param input Candidate bounds value.
 * @returns `true` if `input` exposes `GeoLatLngBounds`-compatible corner getters.
 */
function isBoundsLike(input: unknown): input is {
    isValid(): boolean;
    getSouthWest(): LatLngLike;
    getNorthEast(): LatLngLike;
} {
    if (input === null || typeof input !== 'object' || Array.isArray(input)) {
        return false;
    }
    const candidate = input as Record<string, unknown>;
    return (
        typeof candidate.getSouthWest === 'function' &&
        typeof candidate.getNorthEast === 'function' &&
        typeof candidate.isValid === 'function'
    );
}

/**
 * Coerce a {@link GeoLatLngBounds} or {@link LatLngBoundsInput} into a
 * {@link GeoLatLngBounds} instance.
 * @param input Bounds instance, bounds-like object, or array of coordinates.
 * @returns Resolved {@link GeoLatLngBounds} (possibly invalid if input was empty/malformed).
 */
function coerceBounds(input: unknown): GeoLatLngBounds {
    if (input instanceof GeoLatLngBounds) {
        return input;
    }
    if (isBoundsLike(input)) {
        if (!input.isValid()) {
            return new GeoLatLngBounds();
        }
        return new GeoLatLngBounds(input.getSouthWest(), input.getNorthEast());
    }
    if (Array.isArray(input)) {
        const bounds = new GeoLatLngBounds();
        for (const item of input) {
            const pt = coerceLatLngLike(item);
            if (pt) {
                bounds.extend(pt);
            }
        }
        return bounds;
    }
    return new GeoLatLngBounds();
}

/**
 * Clamp a latitude to the Web Mercator (EPSG:3857) representable range
 * `[-85.05112878, 85.05112878]`. Preserves `NaN` so upstream callers can detect
 * corrupted inputs.
 * @param lat Raw latitude in degrees.
 * @returns Clamped latitude in `[-85.05112878, 85.05112878]`, or `NaN` if `lat` is `NaN`.
 */
export function clampLat(lat: number): number {
    if (Number.isNaN(lat)) {
        return Number.NaN;
    }
    if (lat > MAX_MERCATOR_LAT) {
        return MAX_MERCATOR_LAT;
    }
    if (lat < -MAX_MERCATOR_LAT) {
        return -MAX_MERCATOR_LAT;
    }
    return lat === 0 ? 0 : lat;
}

/**
 * Normalize a longitude in degrees into the canonical `[-180, 180]` interval.
 * Preserves exact `+180` and `-180`, normalizes `-0` to `0`, and returns `NaN`
 * for non-finite inputs (`NaN`, `±Infinity`).
 * @param lng Raw longitude in degrees (may span multiple world wraps).
 * @returns Wrapped longitude in `[-180, 180]`, or `NaN` if `lng` is non-finite.
 */
export function normalizeLng(lng: number): number {
    if (!Number.isFinite(lng)) {
        return Number.NaN;
    }
    if (lng === 180) {
        return 180;
    }
    const wrapped = ((((lng + 180) % 360) + 360) % 360) - 180;
    return wrapped === 0 ? 0 : wrapped;
}

/**
 * Convert a canonical 256 px tile zoom level (used in saved `mapview` blocks,
 * settings, and URLs) into the equivalent MapLibre GL 512 px zoom level.
 *
 * @remarks
 * Because MapLibre GL's tile grid uses 512 px tiles while persisted Map View
 * zoom values follow the 256 px slippy-map convention, MapLibre zoom is always
 * `canonicalZoom - 1` for identical ground scale. Clamped at `0` because
 * MapLibre GL zoom levels cannot be negative.
 *
 * @param canonicalZoom Canonical 256 px tile zoom level.
 * @returns Equivalent MapLibre GL 512 px zoom level (`Math.max(0, canonicalZoom - 1)`).
 */
export function canonicalZoomToMapLibre(canonicalZoom: number): number {
    return Math.max(0, canonicalZoom - 1);
}

/**
 * Convert a MapLibre GL 512 px zoom level back into the canonical 256 px tile
 * zoom level persisted by Map View states, presets, and `mapview` code blocks.
 * @param glZoom MapLibre GL 512 px zoom level.
 * @returns Equivalent canonical 256 px tile zoom level (`glZoom + 1`).
 */
export function mapLibreZoomToCanonical(glZoom: number): number {
    return glZoom + 1;
}

/**
 * Immutable-style WGS84 geographic coordinate with Haversine distance,
 * antimeridian wrapping, and MapLibre `[lng, lat]` tuple conversion.
 */
export class GeoLatLng implements LatLngLike {
    /** Latitude in WGS84 degrees. */
    lat: number;
    /** Longitude in WGS84 degrees. */
    lng: number;
    /** Optional altitude in meters above the WGS84 ellipsoid. */
    alt?: number;

    /**
     * Create a new {@link GeoLatLng} coordinate.
     * @param lat Latitude in WGS84 degrees.
     * @param lng Longitude in WGS84 degrees.
     * @param alt Optional altitude in meters.
     */
    constructor(lat: number, lng: number, alt?: number) {
        this.lat = lat;
        this.lng = lng;
        if (alt !== undefined) {
            this.alt = alt;
        }
    }

    /**
     * Construct a {@link GeoLatLng} from a {@link GeoLatLng}, {@link LatLngLike}
     * object, or `[lat, lng]` / `[lat, lng, alt]` tuple.
     * @param input Coordinate instance, literal object, or numeric tuple.
     * @returns Newly allocated {@link GeoLatLng} instance.
     * @throws {TypeError} When `input` is not a valid coordinate object or tuple.
     */
    static from(input: LatLngInput): GeoLatLng {
        const coerced = coerceLatLngLike(input);
        if (!coerced) {
            throw new TypeError(
                'GeoLatLng.from expected a { lat, lng } object or [lat, lng] tuple.',
            );
        }
        return new GeoLatLng(coerced.lat, coerced.lng, coerced.alt);
    }

    /**
     * Verify that an unknown value is a finite coordinate object (`{ lat, lng }`)
     * or numeric `[lat, lng, alt?]` tuple whose components are all finite numbers.
     * @param input Candidate value to validate.
     * @returns `true` if `lat`, `lng`, and any defined `alt` are finite numbers.
     */
    static isFinite(input: unknown): boolean {
        const coerced = coerceLatLngLike(input);
        if (!coerced) {
            return false;
        }
        if (!Number.isFinite(coerced.lat) || !Number.isFinite(coerced.lng)) {
            return false;
        }
        if (coerced.alt !== undefined && !Number.isFinite(coerced.alt)) {
            return false;
        }
        return true;
    }

    /**
     * Compute the great-circle surface distance in meters between this coordinate
     * and `other` using the Haversine formula on WGS84 mean radius (`6,371,000` m).
     *
     * @remarks
     * Matches Leaflet's `CRS.Earth.distance` constant (`EARTH_MEAN_RADIUS_METERS = 6_371_000`)
     * and clamps the intermediate Haversine term `a` to `[0, 1]` before `Math.sqrt(1 - a)`
     * so IEEE-754 rounding overshoot on exact antipodal pairs never produces `NaN`.
     *
     * @param other Target coordinate.
     * @returns Distance in meters, or `NaN` if either coordinate is non-finite.
     */
    distanceTo(other: LatLngInput): number {
        const target = coerceLatLngLike(other);
        if (
            !target ||
            !Number.isFinite(this.lat) ||
            !Number.isFinite(this.lng) ||
            !Number.isFinite(target.lat) ||
            !Number.isFinite(target.lng)
        ) {
            return Number.NaN;
        }
        const lat1 = this.lat * DEG_TO_RAD;
        const lat2 = target.lat * DEG_TO_RAD;
        const sinDLat = Math.sin(((target.lat - this.lat) * DEG_TO_RAD) / 2);
        const sinDLng = Math.sin(((target.lng - this.lng) * DEG_TO_RAD) / 2);
        const rawA =
            sinDLat * sinDLat +
            Math.cos(lat1) * Math.cos(lat2) * sinDLng * sinDLng;
        const a = Math.min(1, Math.max(0, rawA));
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        return EARTH_MEAN_RADIUS_METERS * c;
    }

    /**
     * Test whether this coordinate equals `other` within `maxMargin` degrees on
     * both latitude and longitude. Returns `false` for `null`, `undefined`, or
     * non-finite coordinates.
     * @param other Coordinate to compare against.
     * @param maxMargin Maximum allowed absolute degree difference (defaults to `1e-9`).
     * @returns `true` if both coordinates are finite and within `maxMargin` degrees.
     */
    equals(
        other: LatLngInput | null | undefined,
        maxMargin: number = DEFAULT_EQUALS_MARGIN,
    ): boolean {
        if (!other || !Number.isFinite(maxMargin) || maxMargin < 0) {
            return false;
        }
        const target = coerceLatLngLike(other);
        if (
            !target ||
            !Number.isFinite(this.lat) ||
            !Number.isFinite(this.lng) ||
            !Number.isFinite(target.lat) ||
            !Number.isFinite(target.lng)
        ) {
            return false;
        }
        const margin = Math.max(
            Math.abs(this.lat - target.lat),
            Math.abs(this.lng - target.lng),
        );
        return margin <= maxMargin;
    }

    /**
     * Return a new {@link GeoLatLng} with longitude wrapped into `[-180, 180]`,
     * preserving latitude and optional altitude.
     * @returns Wrapped {@link GeoLatLng} copy.
     */
    wrap(): GeoLatLng {
        return new GeoLatLng(this.lat, normalizeLng(this.lng), this.alt);
    }

    /**
     * Return an independent shallow copy of this coordinate.
     * @returns Cloned {@link GeoLatLng}.
     */
    clone(): GeoLatLng {
        return new GeoLatLng(this.lat, this.lng, this.alt);
    }

    /**
     * Create a square-ish geographic bounding box centered on this coordinate
     * whose height and width are approximately `sizeInMeters`.
     * @param sizeInMeters Full width/height of the bounding box in meters.
     * @returns {@link GeoLatLngBounds} enclosing the requested meter span, or an invalid bounds if inputs are non-finite.
     */
    toBounds(sizeInMeters: number): GeoLatLngBounds {
        if (
            !Number.isFinite(sizeInMeters) ||
            !Number.isFinite(this.lat) ||
            !Number.isFinite(this.lng)
        ) {
            return new GeoLatLngBounds();
        }
        const latAccuracy =
            (180 * Math.abs(sizeInMeters)) /
            EARTH_EQUATORIAL_CIRCUMFERENCE_METERS;
        const cosLat = Math.cos(this.lat * DEG_TO_RAD);
        const lngAccuracy =
            Math.abs(cosLat) > 1e-12 ? latAccuracy / cosLat : 180;
        return new GeoLatLngBounds(
            new GeoLatLng(
                Math.max(-90, this.lat - latAccuracy),
                this.lng - lngAccuracy,
            ),
            new GeoLatLng(
                Math.min(90, this.lat + latAccuracy),
                this.lng + lngAccuracy,
            ),
        );
    }

    /**
     * Convert this coordinate into a `[lng, lat]` tuple in GeoJSON / MapLibre GL order.
     * @returns Two-element `[lng, lat]` tuple.
     */
    toLngLat(): [number, number] {
        return [this.lng, this.lat];
    }

    /**
     * Convert this coordinate into a `[lat, lng]` tuple.
     * @returns Two-element `[lat, lng]` tuple.
     */
    toArray(): [number, number] {
        return [this.lat, this.lng];
    }

    /**
     * Format this coordinate as a readable string (`LatLng(lat, lng)`).
     * @returns Human-readable coordinate string.
     */
    toString(): string {
        return `LatLng(${this.lat}, ${this.lng})`;
    }
}

/**
 * Axis-aligned geographic bounding box defined by southwest and northeast
 * corners in WGS84 degrees.
 */
export class GeoLatLngBounds {
    private _sw: GeoLatLng | null = null;
    private _ne: GeoLatLng | null = null;

    /**
     * Construct a {@link GeoLatLngBounds} from optional corner coordinates or an
     * array of points. An empty constructor produces an invalid bounds (`isValid() === false`)
     * until {@link extend} is called with at least one finite point.
     * @param sw Optional southwest corner (or array of coordinates to enclose).
     * @param ne Optional northeast corner.
     */
    constructor(sw?: LatLngInput | LatLngInput[], ne?: LatLngInput) {
        if (sw !== undefined) {
            this.extend(sw);
        }
        if (ne !== undefined) {
            this.extend(ne);
        }
    }

    /**
     * Expand this bounding box in-place to enclose `pointOrBounds`. Non-finite
     * points or invalid bounds are silently ignored so valid bounds cannot be
     * poisoned by `NaN`.
     * @param pointOrBounds Coordinate, coordinate array, or bounding box to include.
     * @returns `this` for method chaining.
     */
    extend(
        pointOrBounds: LatLngInput | GeoLatLngBounds | LatLngBoundsInput,
    ): this {
        if (pointOrBounds instanceof GeoLatLngBounds) {
            if (pointOrBounds.isValid()) {
                this.extendPoint(pointOrBounds.getSouthWest());
                this.extendPoint(pointOrBounds.getNorthEast());
            }
            return this;
        }
        if (isBoundsLike(pointOrBounds)) {
            if (pointOrBounds.isValid()) {
                this.extendPoint(pointOrBounds.getSouthWest());
                this.extendPoint(pointOrBounds.getNorthEast());
            }
            return this;
        }
        if (Array.isArray(pointOrBounds)) {
            if (
                pointOrBounds.length >= 2 &&
                typeof pointOrBounds[0] === 'number'
            ) {
                const pt = coerceLatLngLike(pointOrBounds);
                if (pt) {
                    this.extendPoint(pt);
                }
            } else {
                for (const item of pointOrBounds) {
                    const pt = coerceLatLngLike(item);
                    if (pt) {
                        this.extendPoint(pt);
                    }
                }
            }
            return this;
        }
        const pt = coerceLatLngLike(pointOrBounds);
        if (pt) {
            this.extendPoint(pt);
        }
        return this;
    }

    /**
     * Expand `_sw` and `_ne` with a single validated coordinate.
     * @param pt Coordinate candidate.
     */
    private extendPoint(pt: LatLngLike): void {
        if (!Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) {
            return;
        }
        if (!this._sw || !this._ne) {
            this._sw = new GeoLatLng(pt.lat, pt.lng);
            this._ne = new GeoLatLng(pt.lat, pt.lng);
            return;
        }
        this._sw.lat = Math.min(this._sw.lat, pt.lat);
        this._sw.lng = Math.min(this._sw.lng, pt.lng);
        this._ne.lat = Math.max(this._ne.lat, pt.lat);
        this._ne.lng = Math.max(this._ne.lng, pt.lng);
    }

    /**
     * Test whether this bounding box completely contains a point or another
     * bounding box (inclusive of boundary edges).
     * @param pointOrBounds Coordinate or bounding box to test.
     * @returns `true` if `pointOrBounds` lies within this box; `false` if invalid or outside.
     */
    contains(
        pointOrBounds: LatLngInput | GeoLatLngBounds | LatLngBoundsInput,
    ): boolean {
        if (!this._sw || !this._ne) {
            return false;
        }
        if (
            pointOrBounds instanceof GeoLatLngBounds ||
            isBoundsLike(pointOrBounds) ||
            (Array.isArray(pointOrBounds) &&
                (pointOrBounds.length === 0 ||
                    typeof pointOrBounds[0] !== 'number'))
        ) {
            const other = coerceBounds(pointOrBounds);
            if (!other.isValid()) {
                return false;
            }
            return (
                other.getSouth() >= this._sw.lat &&
                other.getNorth() <= this._ne.lat &&
                other.getWest() >= this._sw.lng &&
                other.getEast() <= this._ne.lng
            );
        }
        const pt = coerceLatLngLike(pointOrBounds);
        if (!pt || !Number.isFinite(pt.lat) || !Number.isFinite(pt.lng)) {
            return false;
        }
        return (
            pt.lat >= this._sw.lat &&
            pt.lat <= this._ne.lat &&
            pt.lng >= this._sw.lng &&
            pt.lng <= this._ne.lng
        );
    }

    /**
     * Test whether this bounding box intersects `other`, including shared edges
     * or corners.
     * @param other Bounding box to test for intersection.
     * @returns `true` if the two valid boxes share at least one point.
     */
    intersects(other: GeoLatLngBounds | LatLngBoundsInput): boolean {
        if (!this._sw || !this._ne) {
            return false;
        }
        const b = coerceBounds(other);
        if (!b.isValid()) {
            return false;
        }
        const latIntersects =
            b.getNorth() >= this._sw.lat && b.getSouth() <= this._ne.lat;
        const lngIntersects =
            b.getEast() >= this._sw.lng && b.getWest() <= this._ne.lng;
        return latIntersects && lngIntersects;
    }

    /**
     * Test whether this bounding box strictly overlaps `other` (excluding
     * edge-only contact).
     * @param other Bounding box to test for interior overlap.
     * @returns `true` if the two valid boxes share non-zero interior area.
     */
    overlaps(other: GeoLatLngBounds | LatLngBoundsInput): boolean {
        if (!this._sw || !this._ne) {
            return false;
        }
        const b = coerceBounds(other);
        if (!b.isValid()) {
            return false;
        }
        const latOverlaps =
            b.getNorth() > this._sw.lat && b.getSouth() < this._ne.lat;
        const lngOverlaps =
            b.getEast() > this._sw.lng && b.getWest() < this._ne.lng;
        return latOverlaps && lngOverlaps;
    }

    /**
     * Return a new {@link GeoLatLngBounds} expanded (or shrunk for negative
     * ratios) by `bufferRatio` of the box's latitude height and longitude width
     * on each side.
     * @param bufferRatio Fractional padding ratio (e.g. `0.1` adds 10% on each side).
     * @returns Padded {@link GeoLatLngBounds}, or an invalid bounds when this box or `bufferRatio` is invalid.
     */
    pad(bufferRatio: number): GeoLatLngBounds {
        if (!this._sw || !this._ne || !Number.isFinite(bufferRatio)) {
            return new GeoLatLngBounds();
        }
        const heightBuffer =
            Math.abs(this._sw.lat - this._ne.lat) * bufferRatio;
        const widthBuffer = Math.abs(this._sw.lng - this._ne.lng) * bufferRatio;
        return new GeoLatLngBounds(
            new GeoLatLng(
                this._sw.lat - heightBuffer,
                this._sw.lng - widthBuffer,
            ),
            new GeoLatLng(
                this._ne.lat + heightBuffer,
                this._ne.lng + widthBuffer,
            ),
        );
    }

    /**
     * Compute the geographic midpoint of this bounding box.
     * @returns Center {@link GeoLatLng}, or `GeoLatLng(NaN, NaN)` when invalid.
     */
    getCenter(): GeoLatLng {
        if (!this._sw || !this._ne) {
            return new GeoLatLng(Number.NaN, Number.NaN);
        }
        return new GeoLatLng(
            (this._sw.lat + this._ne.lat) / 2,
            (this._sw.lng + this._ne.lng) / 2,
        );
    }

    /**
     * Return a copy of the southwest corner `(south, west)`.
     * @returns Southwest {@link GeoLatLng}, or `GeoLatLng(NaN, NaN)` when invalid.
     */
    getSouthWest(): GeoLatLng {
        return this._sw
            ? this._sw.clone()
            : new GeoLatLng(Number.NaN, Number.NaN);
    }

    /**
     * Return a copy of the northeast corner `(north, east)`.
     * @returns Northeast {@link GeoLatLng}, or `GeoLatLng(NaN, NaN)` when invalid.
     */
    getNorthEast(): GeoLatLng {
        return this._ne
            ? this._ne.clone()
            : new GeoLatLng(Number.NaN, Number.NaN);
    }

    /**
     * Return a copy of the northwest corner `(north, west)`.
     * @returns Northwest {@link GeoLatLng}, or `GeoLatLng(NaN, NaN)` when invalid.
     */
    getNorthWest(): GeoLatLng {
        if (!this._sw || !this._ne) {
            return new GeoLatLng(Number.NaN, Number.NaN);
        }
        return new GeoLatLng(this._ne.lat, this._sw.lng);
    }

    /**
     * Return a copy of the southeast corner `(south, east)`.
     * @returns Southeast {@link GeoLatLng}, or `GeoLatLng(NaN, NaN)` when invalid.
     */
    getSouthEast(): GeoLatLng {
        if (!this._sw || !this._ne) {
            return new GeoLatLng(Number.NaN, Number.NaN);
        }
        return new GeoLatLng(this._sw.lat, this._ne.lng);
    }

    /**
     * Return the northernmost latitude of the bounding box.
     * @returns Maximum latitude in degrees, or `NaN` when invalid.
     */
    getNorth(): number {
        return this._ne ? this._ne.lat : Number.NaN;
    }

    /**
     * Return the southernmost latitude of the bounding box.
     * @returns Minimum latitude in degrees, or `NaN` when invalid.
     */
    getSouth(): number {
        return this._sw ? this._sw.lat : Number.NaN;
    }

    /**
     * Return the easternmost longitude of the bounding box.
     * @returns Maximum longitude in degrees, or `NaN` when invalid.
     */
    getEast(): number {
        return this._ne ? this._ne.lng : Number.NaN;
    }

    /**
     * Return the westernmost longitude of the bounding box.
     * @returns Minimum longitude in degrees, or `NaN` when invalid.
     */
    getWest(): number {
        return this._sw ? this._sw.lng : Number.NaN;
    }

    /**
     * Check whether this bounding box has been initialized with at least one
     * finite coordinate.
     * @returns `true` if both southwest and northeast corners are finite.
     */
    isValid(): boolean {
        return (
            this._sw !== null &&
            this._ne !== null &&
            GeoLatLng.isFinite(this._sw) &&
            GeoLatLng.isFinite(this._ne)
        );
    }

    /**
     * Test whether this bounding box matches `other` within `maxMargin` degrees
     * on both southwest and northeast corners.
     * @param other Bounding box to compare against.
     * @param maxMargin Maximum allowed absolute degree difference (defaults to `1e-9`).
     * @returns `true` if both bounds are valid and their corners match within `maxMargin`.
     */
    equals(
        other: GeoLatLngBounds | LatLngBoundsInput,
        maxMargin: number = DEFAULT_EQUALS_MARGIN,
    ): boolean {
        if (!this._sw || !this._ne || !other) {
            return false;
        }
        const b = coerceBounds(other);
        if (!b.isValid()) {
            return false;
        }
        return (
            this._sw.equals(b.getSouthWest(), maxMargin) &&
            this._ne.equals(b.getNorthEast(), maxMargin)
        );
    }

    /**
     * Convert this bounding box into MapLibre GL's `LngLatBoundsLike` tuple
     * format: `[[west, south], [east, north]]`.
     * @returns Two-corner `[[west, south], [east, north]]` tuple.
     */
    toMapLibreBounds(): [[number, number], [number, number]] {
        return [
            [this.getWest(), this.getSouth()],
            [this.getEast(), this.getNorth()],
        ];
    }

    /**
     * Format this bounding box as a comma-separated OGC/WMS bbox string
     * (`west,south,east,north`).
     * @returns Comma-separated `west,south,east,north` string.
     */
    toBBoxString(): string {
        return `${this.getWest()},${this.getSouth()},${this.getEast()},${this.getNorth()}`;
    }
}

/**
 * Factory helper returning a new {@link GeoLatLng}.
 * @param lat Latitude in WGS84 degrees.
 * @param lng Longitude in WGS84 degrees.
 * @param alt Optional altitude in meters.
 * @returns Newly constructed {@link GeoLatLng}.
 */
export function geoLatLng(lat: number, lng: number, alt?: number): GeoLatLng {
    return new GeoLatLng(lat, lng, alt);
}

/**
 * Factory helper returning a new {@link GeoLatLngBounds}.
 * @param sw Optional southwest corner or coordinate list.
 * @param ne Optional northeast corner.
 * @returns Newly constructed {@link GeoLatLngBounds}.
 */
export function geoLatLngBounds(
    sw?: LatLngInput | LatLngInput[],
    ne?: LatLngInput,
): GeoLatLngBounds {
    return new GeoLatLngBounds(sw, ne);
}
