import * as obsidian from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    canonicalZoomToMapLibre,
    clampLat,
    EARTH_MEAN_RADIUS_METERS,
    GeoLatLng,
    GeoLatLngBounds,
    geoLatLng,
    geoLatLngBounds,
    MAX_MERCATOR_LAT,
    mapLibreZoomToCanonical,
    normalizeLng,
} from 'src/geo/latLng';
import { normalizeDashArray, type VectorPathStyle } from 'src/geo/pathStyle';
import {
    DEFAULT_NOMINATIM_SEARCH_URL,
    GeoSearcher,
    googlePlacesSearch,
    nominatimSearch,
    searchDelayMs,
} from 'src/geosearch';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';

function makeSettings(
    overrides: Partial<PluginSettings> & { osmSearchUrl?: string } = {},
): PluginSettings & { osmSearchUrl?: string } {
    return {
        ...DEFAULT_SETTINGS,
        searchProvider: 'osm',
        osmUser: 'researcher@example.org',
        ...overrides,
    };
}

describe('GeoLatLng', () => {
    it('constructs with lat, lng, optional alt and factory helper', () => {
        const p1 = new GeoLatLng(-26.5514, 29.1667);
        expect(p1.lat).toBe(-26.5514);
        expect(p1.lng).toBe(29.1667);
        expect(p1.alt).toBeUndefined();

        const p2 = geoLatLng(-26.5514, 29.1667, 1620);
        expect(p2).toBeInstanceOf(GeoLatLng);
        expect(p2.alt).toBe(1620);
        expect(p2.toLngLat()).toEqual([29.1667, -26.5514]);
        expect(p2.toArray()).toEqual([-26.5514, 29.1667]);
        expect(p2.toString()).toBe('LatLng(-26.5514, 29.1667)');
    });

    it('creates instances via GeoLatLng.from for objects, tuples, and GeoLatLng', () => {
        const fromObj = GeoLatLng.from({ lat: 52.3676, lng: 4.9041 });
        expect(fromObj.lat).toBe(52.3676);
        expect(fromObj.lng).toBe(4.9041);

        const fromTuple2 = GeoLatLng.from([-26.2041, 28.0473]);
        expect(fromTuple2.toArray()).toEqual([-26.2041, 28.0473]);

        const fromTuple3 = GeoLatLng.from([-26.2041, 28.0473, 1753]);
        expect(fromTuple3.alt).toBe(1753);

        const clonedFromExisting = GeoLatLng.from(fromTuple3);
        expect(clonedFromExisting).not.toBe(fromTuple3);
        expect(clonedFromExisting.equals(fromTuple3)).toBe(true);
        expect(clonedFromExisting.alt).toBe(1753);

        expect(() => GeoLatLng.from(null as any)).toThrow(TypeError);
        expect(() => GeoLatLng.from('52.3,4.9' as any)).toThrow(TypeError);
        expect(() => GeoLatLng.from([52.3] as any)).toThrow(TypeError);
    });

    it('validates finiteness with GeoLatLng.isFinite across valid and invalid inputs', () => {
        expect(GeoLatLng.isFinite(new GeoLatLng(-26.55, 29.16))).toBe(true);
        expect(GeoLatLng.isFinite({ lat: 0, lng: 0, alt: 100 })).toBe(true);
        expect(GeoLatLng.isFinite([52.37, 4.9])).toBe(true);
        expect(GeoLatLng.isFinite([52.37, 4.9, 12])).toBe(true);

        expect(GeoLatLng.isFinite(new GeoLatLng(Number.NaN, 29.16))).toBe(
            false,
        );
        expect(
            GeoLatLng.isFinite({ lat: -26.55, lng: Number.POSITIVE_INFINITY }),
        ).toBe(false);
        expect(GeoLatLng.isFinite({ lat: 0, lng: 0, alt: Number.NaN })).toBe(
            false,
        );
        expect(GeoLatLng.isFinite([Number.NEGATIVE_INFINITY, 0])).toBe(false);
        expect(GeoLatLng.isFinite([52.37])).toBe(false);
        expect(GeoLatLng.isFinite(null)).toBe(false);
        expect(GeoLatLng.isFinite(undefined)).toBe(false);
        expect(GeoLatLng.isFinite({})).toBe(false);
        expect(GeoLatLng.isFinite('52.37,4.9')).toBe(false);
    });

    it('computes accurate Haversine distances on Highveld, global, zero, and antipodal pairs', () => {
        const refHaversine = (
            lat1: number,
            lng1: number,
            lat2: number,
            lng2: number,
        ): number => {
            const rad = Math.PI / 180;
            const phi1 = lat1 * rad;
            const phi2 = lat2 * rad;
            const sinDLat = Math.sin(((lat2 - lat1) * rad) / 2);
            const sinDLng = Math.sin(((lng2 - lng1) * rad) / 2);
            const a =
                sinDLat * sinDLat +
                Math.cos(phi1) * Math.cos(phi2) * sinDLng * sinDLng;
            return (
                2 *
                EARTH_MEAN_RADIUS_METERS *
                Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)))
            );
        };

        // Highveld: Secunda Synfuels to Sasolburg (~136.4 km)
        const secunda = new GeoLatLng(-26.5514, 29.1667);
        const sasolburg = new GeoLatLng(-26.8136, 27.8269);
        const expectedHighveld = refHaversine(
            secunda.lat,
            secunda.lng,
            sasolburg.lat,
            sasolburg.lng,
        );
        const geoHighveld = secunda.distanceTo(sasolburg);
        expect(geoHighveld).toBeCloseTo(expectedHighveld, 6);
        expect(geoHighveld).toBeGreaterThan(135_000);
        expect(geoHighveld).toBeLessThan(138_000);

        // Global: Amsterdam to New York (~5862 km)
        const amsterdam = new GeoLatLng(52.3676, 4.9041);
        const newYork = new GeoLatLng(40.7128, -74.006);
        const expectedTransatlantic = refHaversine(
            amsterdam.lat,
            amsterdam.lng,
            newYork.lat,
            newYork.lng,
        );
        const geoTransatlantic = amsterdam.distanceTo(newYork);
        expect(geoTransatlantic).toBeCloseTo(expectedTransatlantic, 4);
        expect(geoTransatlantic).toBeGreaterThan(5_850_000);
        expect(geoTransatlantic).toBeLessThan(5_875_000);

        // Zero distance
        expect(secunda.distanceTo(secunda.clone())).toBe(0);

        // Antipodal points: must equal pi * R and never produce NaN
        const antipodeDist = new GeoLatLng(0, 0).distanceTo(
            new GeoLatLng(0, 180),
        );
        expect(antipodeDist).toBeCloseTo(Math.PI * EARTH_MEAN_RADIUS_METERS, 4);

        // Non-finite guard
        expect(
            Number.isNaN(secunda.distanceTo(new GeoLatLng(Number.NaN, 29))),
        ).toBe(true);
        expect(
            Number.isNaN(
                new GeoLatLng(Number.POSITIVE_INFINITY, 0).distanceTo(secunda),
            ),
        ).toBe(true);
    });

    it('evaluates equals with default margin, custom margin, and null/NaN guards', () => {
        const a = new GeoLatLng(-26.5514, 29.1667);
        expect(a.equals(new GeoLatLng(-26.5514, 29.1667))).toBe(true);
        expect(a.equals({ lat: -26.5514 + 5e-10, lng: 29.1667 })).toBe(true);
        expect(a.equals({ lat: -26.5514 + 1e-6, lng: 29.1667 })).toBe(false);
        expect(a.equals({ lat: -26.5514 + 1e-6, lng: 29.1667 }, 1e-5)).toBe(
            true,
        );
        expect(a.equals([-26.5514, 29.1667])).toBe(true);
        expect(a.equals(null)).toBe(false);
        expect(a.equals(undefined)).toBe(false);
        expect(a.equals(a, -1)).toBe(false);
        expect(a.equals(new GeoLatLng(Number.NaN, 29.1667))).toBe(false);
        expect(new GeoLatLng(Number.NaN, 0).equals(a)).toBe(false);
    });

    it('wraps antimeridian longitudes and preserves lat/alt on wrap() and clone()', () => {
        expect(new GeoLatLng(-26.5, 180, 1600).wrap().toArray()).toEqual([
            -26.5, 180,
        ]);
        expect(new GeoLatLng(-26.5, 180, 1600).wrap().alt).toBe(1600);
        expect(new GeoLatLng(-26.5, -180).wrap().lng).toBe(-180);
        expect(new GeoLatLng(-26.5, 181).wrap().lng).toBeCloseTo(-179, 9);
        expect(new GeoLatLng(-26.5, -181).wrap().lng).toBeCloseTo(179, 9);
        expect(new GeoLatLng(-26.5, 390).wrap().lng).toBeCloseTo(30, 9);
        expect(Object.is(new GeoLatLng(0, -360).wrap().lng, 0)).toBe(true);

        const orig = new GeoLatLng(10, 20, 30);
        const copy = orig.clone();
        copy.lat = 99;
        expect(orig.lat).toBe(10);
        expect(copy.alt).toBe(30);
    });

    it('computes toBounds(sizeInMeters) symmetrically and guards non-finite inputs', () => {
        const center = new GeoLatLng(-26.5514, 29.1667);
        const bounds = center.toBounds(2000);
        expect(bounds.isValid()).toBe(true);
        expect(bounds.getCenter().equals(center, 1e-9)).toBe(true);
        expect(bounds.contains(center)).toBe(true);

        expect(center.toBounds(Number.NaN).isValid()).toBe(false);
        expect(new GeoLatLng(Number.NaN, 29).toBounds(1000).isValid()).toBe(
            false,
        );
    });
});

describe('GeoLatLngBounds', () => {
    it('handles empty invalid bounds safely', () => {
        const empty = geoLatLngBounds();
        expect(empty.isValid()).toBe(false);
        expect(Number.isNaN(empty.getNorth())).toBe(true);
        expect(Number.isNaN(empty.getSouth())).toBe(true);
        expect(Number.isNaN(empty.getEast())).toBe(true);
        expect(Number.isNaN(empty.getWest())).toBe(true);
        expect(GeoLatLng.isFinite(empty.getCenter())).toBe(false);
        expect(empty.contains(new GeoLatLng(0, 0))).toBe(false);
        expect(empty.intersects(empty)).toBe(false);
        expect(empty.overlaps(empty)).toBe(false);
        expect(empty.equals(empty)).toBe(false);
        expect(empty.pad(0.1).isValid()).toBe(false);
    });

    it('normalizes corner order, extends points/bounds, and ignores non-finite values', () => {
        // Deliberately pass NE first and SW second
        const b = new GeoLatLngBounds(
            { lat: -25.5, lng: 30.0 },
            { lat: -27.0, lng: 27.5 },
        );
        expect(b.isValid()).toBe(true);
        expect(b.getSouth()).toBe(-27.0);
        expect(b.getNorth()).toBe(-25.5);
        expect(b.getWest()).toBe(27.5);
        expect(b.getEast()).toBe(30.0);
        expect(b.getSouthWest().toArray()).toEqual([-27.0, 27.5]);
        expect(b.getNorthEast().toArray()).toEqual([-25.5, 30.0]);
        expect(b.getNorthWest().toArray()).toEqual([-25.5, 27.5]);
        expect(b.getSouthEast().toArray()).toEqual([-27.0, 30.0]);
        expect(b.getCenter().toArray()).toEqual([-26.25, 28.75]);

        // Mutating returned corners must not mutate internal bounds
        const sw = b.getSouthWest();
        sw.lat = 0;
        expect(b.getSouth()).toBe(-27.0);

        // Non-finite points must NOT poison valid bounds
        b.extend({ lat: Number.NaN, lng: 28.0 });
        b.extend({ lat: -26.0, lng: Number.POSITIVE_INFINITY });
        expect(b.isValid()).toBe(true);
        expect(b.getSouth()).toBe(-27.0);
        expect(b.getEast()).toBe(30.0);

        // Extend with another GeoLatLngBounds
        b.extend(new GeoLatLngBounds([-28.0, 26.0], [-25.0, 31.0]));
        expect(b.toMapLibreBounds()).toEqual([
            [26.0, -28.0],
            [31.0, -25.0],
        ]);
        expect(b.toBBoxString()).toBe('26,-28,31,-25');
    });

    it('supports contains, intersects, overlaps, pad, and equals', () => {
        const outer = new GeoLatLngBounds([-27, 27], [-25, 30]);
        const inner = new GeoLatLngBounds([-26.5, 28], [-25.5, 29.5]);
        const edgeTouching = new GeoLatLngBounds([-27, 30], [-25, 32]);
        const disjoint = new GeoLatLngBounds([50, 4], [53, 6]);

        expect(outer.contains({ lat: -26, lng: 28.5 })).toBe(true);
        expect(outer.contains({ lat: -27, lng: 27 })).toBe(true); // boundary inclusive
        expect(outer.contains({ lat: -24, lng: 28.5 })).toBe(false);
        expect(outer.contains({ lat: Number.NaN, lng: 28.5 })).toBe(false);
        expect(outer.contains(inner)).toBe(true);
        expect(inner.contains(outer)).toBe(false);

        expect(outer.intersects(inner)).toBe(true);
        expect(outer.intersects(edgeTouching)).toBe(true);
        expect(outer.overlaps(edgeTouching)).toBe(false);
        expect(outer.overlaps(inner)).toBe(true);
        expect(outer.intersects(disjoint)).toBe(false);

        const padded = outer.pad(0.5);
        // lat span = 2 -> buffer = 1; lng span = 3 -> buffer = 1.5
        expect(padded.getSouth()).toBeCloseTo(-28, 9);
        expect(padded.getNorth()).toBeCloseTo(-24, 9);
        expect(padded.getWest()).toBeCloseTo(25.5, 9);
        expect(padded.getEast()).toBeCloseTo(31.5, 9);

        expect(outer.equals(new GeoLatLngBounds([-27, 27], [-25, 30]))).toBe(
            true,
        );
        expect(outer.equals(inner)).toBe(false);
        expect(
            outer.equals(
                new GeoLatLngBounds([-27 + 1e-6, 27], [-25, 30]),
                1e-5,
            ),
        ).toBe(true);
    });
});

describe('Zoom bridge and coordinate clamping', () => {
    it('maps canonical 256px zoom to MapLibre 512px zoom and back', () => {
        expect(canonicalZoomToMapLibre(14)).toBe(13);
        expect(canonicalZoomToMapLibre(14.5)).toBe(13.5);
        expect(canonicalZoomToMapLibre(1)).toBe(0);
        expect(canonicalZoomToMapLibre(0)).toBe(0);
        expect(canonicalZoomToMapLibre(-2)).toBe(0);

        expect(mapLibreZoomToCanonical(13)).toBe(14);
        expect(mapLibreZoomToCanonical(0)).toBe(1);
        expect(mapLibreZoomToCanonical(13.5)).toBe(14.5);

        for (const z of [1, 4, 10, 14, 18.25, 22]) {
            expect(mapLibreZoomToCanonical(canonicalZoomToMapLibre(z))).toBe(z);
        }
    });

    it('clamps Web Mercator latitude and normalizes longitudes', () => {
        expect(clampLat(90)).toBe(MAX_MERCATOR_LAT);
        expect(clampLat(-90)).toBe(-MAX_MERCATOR_LAT);
        expect(clampLat(Number.POSITIVE_INFINITY)).toBe(MAX_MERCATOR_LAT);
        expect(clampLat(Number.NEGATIVE_INFINITY)).toBe(-MAX_MERCATOR_LAT);
        expect(clampLat(-26.5514)).toBe(-26.5514);
        expect(Object.is(clampLat(-0), 0)).toBe(true);
        expect(Number.isNaN(clampLat(Number.NaN))).toBe(true);

        expect(normalizeLng(0)).toBe(0);
        expect(normalizeLng(180)).toBe(180);
        expect(normalizeLng(-180)).toBe(-180);
        expect(normalizeLng(181)).toBe(-179);
        expect(normalizeLng(-181)).toBe(179);
        expect(normalizeLng(390)).toBe(30);
        expect(normalizeLng(540)).toBe(-180);
        expect(Object.is(normalizeLng(-360), 0)).toBe(true);
        expect(Number.isNaN(normalizeLng(Number.NaN))).toBe(true);
        expect(Number.isNaN(normalizeLng(Number.POSITIVE_INFINITY))).toBe(true);
    });
});

describe('VectorPathStyle and normalizeDashArray', () => {
    it('normalizes valid SVG/CSS strings and numeric arrays and rejects empty/invalid inputs', () => {
        const style: VectorPathStyle = {
            stroke: true,
            color: '#c92a2a',
            weight: 3,
            opacity: 0.9,
            lineCap: 'round',
            lineJoin: 'bevel',
            dashArray: '8, 4',
            fill: false,
        };
        expect(normalizeDashArray(style.dashArray)).toEqual([8, 4]);
        expect(normalizeDashArray('5 10 2 10')).toEqual([5, 10, 2, 10]);
        expect(normalizeDashArray('8px, 4px')).toEqual([8, 4]);
        expect(normalizeDashArray('1.5, 2.5')).toEqual([1.5, 2.5]);

        const source = [4, 2];
        const normalized = normalizeDashArray(source);
        expect(normalized).toEqual([4, 2]);
        expect(normalized).not.toBe(source);

        expect(normalizeDashArray([4, -1, Number.NaN, 2])).toEqual([4, 2]);
        expect(normalizeDashArray('4, bogus, 2')).toEqual([4, 2]);

        expect(normalizeDashArray(undefined)).toBeUndefined();
        expect(normalizeDashArray('')).toBeUndefined();
        expect(normalizeDashArray('   ')).toBeUndefined();
        expect(normalizeDashArray('none')).toBeUndefined();
        expect(normalizeDashArray('NONE')).toBeUndefined();
        expect(normalizeDashArray([])).toBeUndefined();
        expect(normalizeDashArray([0, 0])).toBeUndefined();
        expect(normalizeDashArray('0, 0')).toBeUndefined();
        expect(normalizeDashArray('invalid')).toBeUndefined();
    });
});

describe('geosearch direct Nominatim & Google Places integration', () => {
    afterEach(() => {
        vi.restoreAllMocks();
        vi.useRealTimers();
    });

    it('queries Nominatim directly via requestUrl, parses GeoLatLng results, and respects custom osmSearchUrl', async () => {
        const spy = vi.spyOn(obsidian, 'requestUrl').mockResolvedValue({
            status: 200,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: [],
            text: JSON.stringify([
                {
                    lat: '-26.5514',
                    lon: '29.1667',
                    display_name: 'Secunda, Mpumalanga, South Africa',
                },
                {
                    lat: 'not-a-number',
                    lon: '29.0',
                    display_name: 'Invalid Coordinate Entry',
                },
                {
                    lat: '-26.8136',
                    lon: '27.8269',
                    display_name: 'Sasolburg, Free State, South Africa',
                },
            ]),
        });

        const settings = makeSettings({
            osmSearchUrl: 'https://custom-nominatim.example.org/search',
        });
        const results = await nominatimSearch('Secunda', settings);

        expect(spy).toHaveBeenCalledTimes(1);
        const calledUrl = new URL(
            (spy.mock.calls[0][0] as { url: string }).url,
        );
        expect(`${calledUrl.origin}${calledUrl.pathname}`).toBe(
            'https://custom-nominatim.example.org/search',
        );
        expect(calledUrl.searchParams.get('q')).toBe('Secunda');
        expect(calledUrl.searchParams.get('format')).toBe('json');
        expect(calledUrl.searchParams.get('email')).toBe(
            'researcher@example.org',
        );
        expect(calledUrl.searchParams.get('limit')).toBe('5');

        expect(results).toHaveLength(2);
        expect(results[0].name).toBe('Secunda, Mpumalanga, South Africa');
        expect(results[0].location).toBeInstanceOf(GeoLatLng);
        expect(results[0].location.lat).toBe(-26.5514);
        expect(results[0].location.lng).toBe(29.1667);
        expect(results[0].resultType).toBe('searchResult');
    });

    it('falls back to default Nominatim endpoint when osmSearchUrl is omitted or invalid', async () => {
        const spy = vi.spyOn(obsidian, 'requestUrl').mockResolvedValue({
            status: 200,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: [],
            text: '[]',
        });

        await nominatimSearch(
            'Amsterdam',
            makeSettings({ osmSearchUrl: 'not a valid url' }),
        );
        const calledUrl = (spy.mock.calls[0][0] as { url: string }).url;
        expect(calledUrl.startsWith(DEFAULT_NOMINATIM_SEARCH_URL)).toBe(true);
    });

    it('parses local rules or short-circuits URLs, geo: links, and raw lat,lng queries without contacting external APIs', async () => {
        const spy = vi.spyOn(obsidian, 'requestUrl');
        const defaultSearcher = new GeoSearcher(
            new obsidian.App(),
            makeSettings(),
        );

        expect(await defaultSearcher.search('https://example.com/map')).toEqual(
            [],
        );
        const geoParsed = await defaultSearcher.search('geo:-26.5514,29.1667');
        expect(geoParsed).toHaveLength(1);
        expect(geoParsed[0].resultType).toBe('url');
        expect(geoParsed[0].location).toBeInstanceOf(GeoLatLng);
        expect((geoParsed[0].location as GeoLatLng).toArray()).toEqual([
            -26.5514, 29.1667,
        ]);

        const noRulesSearcher = new GeoSearcher(
            new obsidian.App(),
            makeSettings({ urlParsingRules: [] }),
        );
        expect(await noRulesSearcher.search('https://example.com/map')).toEqual(
            [],
        );
        expect(await noRulesSearcher.search('geo:-26.5514,29.1667')).toEqual(
            [],
        );
        expect(await noRulesSearcher.search('-26.5514, 29.1667')).toEqual([]);
        expect(spy).not.toHaveBeenCalled();
    });

    it('does not issue Nominatim requests when osmUser is missing', async () => {
        const spy = vi.spyOn(obsidian, 'requestUrl');
        const searcher = new GeoSearcher(
            new obsidian.App(),
            makeSettings({ osmUser: '' }),
        );
        expect(await searcher.search('Secunda')).toEqual([]);
        expect(spy).not.toHaveBeenCalled();
    });

    it('redacts osmUser email from Nominatim error logs and handles non-2xx responses safely', async () => {
        const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {});
        vi.spyOn(obsidian, 'requestUrl').mockRejectedValue(
            new Error(
                'Network error for https://nominatim.openstreetmap.org/search?email=secret%40example.org',
            ),
        );

        const results = await nominatimSearch(
            'Secunda',
            makeSettings({ osmUser: 'secret@example.org' }),
        );
        expect(results).toEqual([]);
        expect(errorSpy).toHaveBeenCalled();
        const logged = errorSpy.mock.calls.flat().join(' ');
        expect(logged).not.toContain('secret@example.org');
        expect(logged).not.toContain('secret%40example.org');
    });

    it('enforces abort signals, timeouts, and Nominatim 1 req/s rate-limit spacing', async () => {
        vi.useFakeTimers();
        const spy = vi.spyOn(obsidian, 'requestUrl').mockResolvedValue({
            status: 200,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: [],
            text: JSON.stringify([
                { lat: '52.37', lon: '4.9', display_name: 'Amsterdam' },
            ]),
        });

        const searcher = new GeoSearcher(new obsidian.App(), makeSettings());

        // Pre-aborted signal never invokes requestUrl
        const preAborted = new AbortController();
        preAborted.abort();
        expect(
            await searcher.search('Amsterdam', null, preAborted.signal),
        ).toEqual([]);
        expect(spy).not.toHaveBeenCalled();

        // Two rapid searches are spaced by >= 1000ms
        const firstPromise = searcher.search('Amsterdam');
        const secondPromise = searcher.search('Rotterdam');
        await vi.advanceTimersByTimeAsync(0);
        expect(spy).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(999);
        expect(spy).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(1);
        const [first, second] = await Promise.all([
            firstPromise,
            secondPromise,
        ]);
        expect(spy).toHaveBeenCalledTimes(2);
        expect(first).toHaveLength(1);
        expect(second).toHaveLength(1);

        // Hanging request times out cleanly
        const errorSpy = vi
            .spyOn(console, 'error')
            .mockImplementation(() => {});
        spy.mockImplementation(() => new Promise(() => {}) as any);
        const timedOutPromise = nominatimSearch(
            'SlowQuery',
            makeSettings(),
            undefined,
            250,
        );
        await vi.advanceTimersByTimeAsync(250);
        expect(await timedOutPromise).toEqual([]);
        expect(errorSpy).toHaveBeenCalled();
    });

    it('supports Google Places REST search via requestUrl with GeoLatLng results and minimum OSM delay floor', async () => {
        const spy = vi.spyOn(obsidian, 'requestUrl').mockResolvedValue({
            status: 200,
            headers: {},
            arrayBuffer: new ArrayBuffer(0),
            json: {},
            text: JSON.stringify({
                places: [
                    {
                        displayName: { text: 'Rijksmuseum' },
                        formattedAddress: 'Museumstraat 1, Amsterdam',
                        location: { latitude: 52.36, longitude: 4.8852 },
                    },
                ],
            }),
        });

        const googleSettings = makeSettings({
            searchProvider: 'google',
            geocodingApiKey: 'test-key-123',
            googlePlacesDataFields: 'websiteUri',
            searchDelayMs: 250,
        });
        const results = await googlePlacesSearch(
            'Rijksmuseum',
            googleSettings,
            new GeoLatLng(52.37, 4.9),
        );
        expect(spy).toHaveBeenCalledTimes(1);
        expect(results).toHaveLength(1);
        expect(results[0].name).toBe('Rijksmuseum (Museumstraat 1, Amsterdam)');
        expect(results[0].location).toBeInstanceOf(GeoLatLng);
        expect((results[0].location as GeoLatLng).toArray()).toEqual([
            52.36, 4.8852,
        ]);

        expect(searchDelayMs(googleSettings)).toBe(250);
        expect(
            searchDelayMs(
                makeSettings({ searchProvider: 'osm', searchDelayMs: 250 }),
            ),
        ).toBe(1000);
    });
});
