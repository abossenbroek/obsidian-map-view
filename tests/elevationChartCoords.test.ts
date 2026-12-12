import type { Feature, FeatureCollection, LineString } from 'geojson';
import * as leaflet from 'leaflet';
import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

vi.mock('obsidian', async (importOriginal) => {
    const actual = await importOriginal<typeof import('obsidian')>();
    return {
        ...actual,
        setIcon: vi.fn(),
    };
});

import { extractElevationProfile } from 'src/cartography/geojsonStyleResolver';
import type { LegendEntry } from 'src/cartography/layerSummary';
import {
    buildLegendPatternId,
    buildLegendPatternSvgMarkup,
    type LegendPatternType,
    sanitizeLegendColor,
} from 'src/cartography/legendSwatches';
import CartographicLegend from 'src/components/CartographicLegend.svelte';
import * as ElevationProfileModule from 'src/components/ElevationProfile.svelte';

interface ElevationSample {
    distKm: number;
    elev: number;
    lat?: number;
    lng?: number;
}

interface ElevationScrubCoord {
    lat: number;
    lng: number;
    elev: number;
    distKm: number;
}

interface ElevationProfileStats {
    totalDistanceKm: number;
    minElevM: number;
    maxElevM: number;
    totalAscentM: number;
    totalDescentM: number;
    sampleCount: number;
}

const ElevationProfile = ElevationProfileModule.default;
const {
    extractElevationSamplesFromPositions,
    sampleElevationPoints,
    computeElevationProfileStats,
    computeInstantaneousGradePct,
    formatElevationDistance,
    formatElevationMeters,
    formatElevationGrade,
} = ElevationProfileModule as unknown as {
    extractElevationSamplesFromPositions: (
        positions: ReadonlyArray<ReadonlyArray<number>> | null | undefined,
    ) => ElevationSample[];
    sampleElevationPoints: (
        input:
            | ReadonlyArray<
                  | ElevationSample
                  | { x: number; y: number; lat?: number; lng?: number }
              >
            | null
            | undefined,
        maxSamples?: number,
    ) => ElevationSample[];
    computeElevationProfileStats: (
        input:
            | ReadonlyArray<
                  | ElevationSample
                  | { x: number; y: number; lat?: number; lng?: number }
              >
            | null
            | undefined,
    ) => ElevationProfileStats;
    computeInstantaneousGradePct: (
        samples: ReadonlyArray<ElevationSample>,
        index: number,
    ) => number;
    formatElevationDistance: (km: number) => string;
    formatElevationMeters: (meters: number) => string;
    formatElevationGrade: (pct: number) => string;
};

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

describe('ElevationProfile pure math helpers', () => {
    it('extracts geodesic distances and WGS84 lat/lng accurately without Leaflet', () => {
        // Highveld N-S transect: 1° latitude ≈ 111.195 km
        const nsSamples = extractElevationSamplesFromPositions([
            [29.18, -26.51, 1620],
            [29.18, -25.51, 1750],
        ]);
        expect(nsSamples).toHaveLength(2);
        expect(nsSamples[0]).toEqual({
            distKm: 0,
            elev: 1620,
            lat: -26.51,
            lng: 29.18,
        });
        expect(nsSamples[1].distKm).toBeCloseTo(111.195, 1);
        expect(nsSamples[1].lat).toBe(-25.51);
        expect(nsSamples[1].lng).toBe(29.18);
        expect(nsSamples[1].elev).toBe(1750);

        // Oslo E-W transect at 60°N: 1° longitude ≈ 55.6 km
        const ewSamples = extractElevationSamplesFromPositions([
            [10.0, 60.0, 100],
            [11.0, 60.0, 250],
        ]);
        expect(ewSamples).toHaveLength(2);
        expect(ewSamples[1].distKm).toBeGreaterThan(55.0);
        expect(ewSamples[1].distKm).toBeLessThan(56.2);
    });

    it('skips NaN/missing z coordinates and returns empty for < 2 valid positions', () => {
        expect(extractElevationSamplesFromPositions([])).toEqual([]);
        expect(
            extractElevationSamplesFromPositions([[29.18, -26.51, 1620]]),
        ).toEqual([]);
        expect(
            extractElevationSamplesFromPositions([
                [29.18, -26.51],
                [29.19, -26.51, Number.NaN],
                [29.2, -26.51, Number.POSITIVE_INFINITY],
            ]),
        ).toEqual([]);

        const mixed = extractElevationSamplesFromPositions([
            [29.18, -26.51, 1600],
            [29.19, -26.51, Number.NaN],
            [29.18, -26.5, 1650],
        ]);
        expect(mixed).toHaveLength(2);
        expect(mixed[0].elev).toBe(1600);
        expect(mixed[1].elev).toBe(1650);
    });

    it('computes exact distance, min/max elevation, ascent, descent, and grade', () => {
        const samples: ElevationSample[] = [
            { distKm: 0, elev: 100 },
            { distKm: 1, elev: 200 }, // +100m over 1000m => +10%
            { distKm: 2, elev: 150 }, // -50m over 1000m => -5%
            { distKm: 3, elev: 230 }, // +80m over 1000m => +8%
            { distKm: 4, elev: 230 }, // 0m => 0%
        ];

        const stats = computeElevationProfileStats(samples);
        expect(stats).toEqual({
            totalDistanceKm: 4,
            minElevM: 100,
            maxElevM: 230,
            totalAscentM: 180,
            totalDescentM: 50,
            sampleCount: 5,
        });

        expect(computeInstantaneousGradePct(samples, 0)).toBeCloseTo(10.0, 5);
        // Centered at idx=1: (150 - 100) / 2000m * 100 = +2.5%
        expect(computeInstantaneousGradePct(samples, 1)).toBeCloseTo(2.5, 5);
        // Centered at idx=2: (230 - 200) / 2000m * 100 = +1.5%
        expect(computeInstantaneousGradePct(samples, 2)).toBeCloseTo(1.5, 5);
        // Endpoint at idx=4: (230 - 230) / 1000m = 0%
        expect(computeInstantaneousGradePct(samples, 4)).toBe(0);
    });

    it('handles degenerate tracks (0/1 point, flat elevation, NaN altitudes, zero-distance)', () => {
        expect(computeElevationProfileStats([])).toEqual({
            totalDistanceKm: 0,
            minElevM: 0,
            maxElevM: 0,
            totalAscentM: 0,
            totalDescentM: 0,
            sampleCount: 0,
        });

        expect(
            computeElevationProfileStats([{ distKm: 0, elev: 1540 }]),
        ).toEqual({
            totalDistanceKm: 0,
            minElevM: 1540,
            maxElevM: 1540,
            totalAscentM: 0,
            totalDescentM: 0,
            sampleCount: 1,
        });

        const flat = [
            { x: 0, y: 1620 },
            { x: 2.5, y: 1620 },
            { x: 5.0, y: 1620 },
        ];
        expect(computeElevationProfileStats(flat)).toEqual({
            totalDistanceKm: 5,
            minElevM: 1620,
            maxElevM: 1620,
            totalAscentM: 0,
            totalDescentM: 0,
            sampleCount: 3,
        });

        // Mixed NaN & Infinity points are excluded cleanly
        const dirty = [
            { distKm: 0, elev: 500 },
            { distKm: 1, elev: Number.NaN },
            { distKm: Number.NaN, elev: 700 },
            { distKm: 2, elev: Number.POSITIVE_INFINITY },
            { distKm: 3, elev: 620 },
        ];
        expect(computeElevationProfileStats(dirty)).toEqual({
            totalDistanceKm: 3,
            minElevM: 500,
            maxElevM: 620,
            totalAscentM: 120,
            totalDescentM: 0,
            sampleCount: 2,
        });

        // Zero-distance duplicate samples must yield 0% grade, never NaN/Infinity
        const duplicateDist: ElevationSample[] = [
            { distKm: 1.5, elev: 400 },
            { distKm: 1.5, elev: 450 },
        ];
        expect(computeInstantaneousGradePct(duplicateDist, 0)).toBe(0);
        expect(computeInstantaneousGradePct(duplicateDist, 1)).toBe(0);
    });

    it('downsamples dense tracks while preserving endpoints and global elevation extrema', () => {
        const dense: ElevationSample[] = [];
        for (let i = 0; i <= 1000; i++) {
            let elev = 500 + Math.sin(i / 25) * 40;
            if (i === 333) elev = 980; // sharp ridge peak
            if (i === 777) elev = 120; // sharp gorge trough
            dense.push({ distKm: i * 0.05, elev, lat: -26.5, lng: 29.1 });
        }

        const sampled = sampleElevationPoints(dense, 100);
        expect(sampled.length).toBeLessThanOrEqual(100);
        expect(sampled.length).toBeGreaterThanOrEqual(50);
        expect(sampled[0].distKm).toBe(0);
        expect(sampled[sampled.length - 1].distKm).toBeCloseTo(50, 5);
        expect(Math.max(...sampled.map((s) => s.elev))).toBe(980);
        expect(Math.min(...sampled.map((s) => s.elev))).toBe(120);

        // Monotonic distances preserved
        for (let i = 1; i < sampled.length; i++) {
            expect(sampled[i].distKm).toBeGreaterThanOrEqual(
                sampled[i - 1].distKm,
            );
        }
    });

    it('formats distances, elevations, and grades concisely', () => {
        expect(formatElevationDistance(0)).toBe('0 m');
        expect(formatElevationDistance(0.45)).toBe('450 m');
        expect(formatElevationDistance(2.345)).toBe('2.35 km');
        expect(formatElevationDistance(14.82)).toBe('14.8 km');
        expect(formatElevationMeters(1624.6)).toBe('1625 m');
        expect(formatElevationGrade(0.02)).toBe('0.0%');
        expect(formatElevationGrade(6.44)).toBe('+6.4%');
        expect(formatElevationGrade(-3.21)).toBe('-3.2%');
    });
});

describe('ElevationProfile.svelte rendering & interactive scrubbing', () => {
    const trackSamples: ElevationSample[] = [
        { distKm: 0, elev: 1500, lat: -26.55, lng: 29.15 },
        { distKm: 1.0, elev: 1600, lat: -26.54, lng: 29.16 },
        { distKm: 2.0, elev: 1540, lat: -26.53, lng: 29.17 },
        { distKm: 3.0, elev: 1680, lat: -26.52, lng: 29.18 },
    ];

    it('renders pure SVG area/stroke, summary stats, gridlines, and zero <canvas>', () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ElevationProfile, {
            target: host,
            props: { samples: trackSamples },
        });
        flushSync();

        try {
            expect(host.querySelector('canvas')).toBeNull();
            const svg = host.querySelector('svg.mv-elev-svg');
            expect(svg).not.toBeNull();

            const strokePath = host.querySelector('path.mv-elev-line');
            const areaPath = host.querySelector('path.mv-elev-area');
            expect(strokePath?.getAttribute('vector-effect')).toBe(
                'non-scaling-stroke',
            );
            expect(strokePath?.getAttribute('d')).toBeTruthy();
            expect(strokePath?.getAttribute('d')).not.toContain('NaN');
            expect(areaPath?.getAttribute('d')).toContain('Z');
            expect(areaPath?.getAttribute('d')).not.toContain('NaN');

            // Summary header bar shows distance, min-max elevation, ascent ↑, descent ↓
            const summaryText =
                host.querySelector('.mv-elev-summary')?.textContent ?? '';
            expect(summaryText).toContain('3.00 km');
            expect(summaryText).toContain('1500–1680 m');
            expect(summaryText).toContain('↑ 240 m');
            expect(summaryText).toContain('↓ 60 m');

            // Gridlines & axis ticks rendered
            expect(
                host.querySelectorAll('line.mv-elev-gridline').length,
            ).toBeGreaterThanOrEqual(2);
            expect(
                host.querySelectorAll('text.mv-elev-tick-y').length,
            ).toBeGreaterThanOrEqual(2);
            expect(host.querySelectorAll('text.mv-elev-tick-x')).toHaveLength(
                3,
            );
        } finally {
            void unmount(comp);
            host.remove();
        }
    });

    it('supports mouse hover scrubbing, floating readout pill, and onScrubCoord callback', () => {
        const onScrubCoord =
            vi.fn<(coord: ElevationScrubCoord | null) => void>();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ElevationProfile, {
            target: host,
            props: { samples: trackSamples, onScrubCoord },
        });
        flushSync();

        try {
            const chartWrap = host.querySelector(
                '.mv-elev-chart-wrap',
            ) as HTMLDivElement;
            expect(chartWrap).not.toBeNull();
            vi.spyOn(chartWrap, 'getBoundingClientRect').mockReturnValue({
                left: 0,
                top: 0,
                right: 360,
                bottom: 128,
                width: 360,
                height: 128,
                x: 0,
                y: 0,
                toJSON: () => ({}),
            });

            // Hover near plot midpoint (~x = 44 + 306 * (1/3) = 146 => sample index 1 at distKm=1.0)
            chartWrap.dispatchEvent(
                new MouseEvent('mousemove', { clientX: 146, bubbles: true }),
            );
            flushSync();

            expect(host.querySelector('line.mv-elev-crosshair')).not.toBeNull();
            expect(host.querySelector('circle.mv-elev-dot')).not.toBeNull();
            const readout =
                host.querySelector('.mv-elev-readout')?.textContent ?? '';
            expect(readout).toContain('1.00 km');
            expect(readout).toContain('1600 m');
            expect(readout).toContain('%');

            expect(onScrubCoord).toHaveBeenLastCalledWith({
                lat: -26.54,
                lng: 29.16,
                elev: 1600,
                distKm: 1.0,
            });

            // Mouse leave clears crosshair, readout, and emits null
            chartWrap.dispatchEvent(
                new MouseEvent('mouseleave', { bubbles: true }),
            );
            flushSync();

            expect(host.querySelector('line.mv-elev-crosshair')).toBeNull();
            expect(host.querySelector('.mv-elev-readout')).toBeNull();
            expect(onScrubCoord).toHaveBeenLastCalledWith(null);

            // Touch scrubbing updates readout & emits coords; touchend clears
            const touchMove = new Event('touchmove', { bubbles: true });
            Object.defineProperty(touchMove, 'touches', {
                value: [{ clientX: 350 }],
            });
            chartWrap.dispatchEvent(touchMove);
            flushSync();
            expect(onScrubCoord).toHaveBeenLastCalledWith({
                lat: -26.52,
                lng: 29.18,
                elev: 1680,
                distKm: 3.0,
            });
            chartWrap.dispatchEvent(new Event('touchend', { bubbles: true }));
            flushSync();
            expect(onScrubCoord).toHaveBeenLastCalledWith(null);
        } finally {
            void unmount(comp);
            host.remove();
        }
    });

    it('clears active map scrub highlight on component unmount', () => {
        const onScrubCoord =
            vi.fn<(coord: ElevationScrubCoord | null) => void>();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ElevationProfile, {
            target: host,
            props: { samples: trackSamples, onScrubCoord },
        });
        flushSync();

        const chartWrap = host.querySelector(
            '.mv-elev-chart-wrap',
        ) as HTMLDivElement;
        chartWrap.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }),
        );
        flushSync();
        expect(onScrubCoord).toHaveBeenLastCalledWith({
            lat: -26.55,
            lng: 29.15,
            elev: 1500,
            distKm: 0,
        });

        void unmount(comp);
        flushSync();
        host.remove();
        expect(onScrubCoord).toHaveBeenLastCalledWith(null);
    });

    it('supports keyboard ArrowRight/ArrowLeft/Escape scrubbing and accessibility attributes', () => {
        const onScrubCoord =
            vi.fn<(coord: ElevationScrubCoord | null) => void>();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ElevationProfile, {
            target: host,
            props: { samples: trackSamples, onScrubCoord },
        });
        flushSync();

        try {
            const chartWrap = host.querySelector(
                '.mv-elev-chart-wrap',
            ) as HTMLDivElement;
            expect(chartWrap.getAttribute('tabindex')).toBe('0');
            expect(chartWrap.getAttribute('role')).toBe('slider');

            // First ArrowRight activates index 0
            chartWrap.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowRight',
                    bubbles: true,
                }),
            );
            flushSync();
            expect(onScrubCoord).toHaveBeenLastCalledWith({
                lat: -26.55,
                lng: 29.15,
                elev: 1500,
                distKm: 0,
            });

            // Second ArrowRight moves to index 1
            chartWrap.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowRight',
                    bubbles: true,
                }),
            );
            flushSync();
            expect(onScrubCoord).toHaveBeenLastCalledWith({
                lat: -26.54,
                lng: 29.16,
                elev: 1600,
                distKm: 1.0,
            });

            // ArrowLeft moves back to index 0
            chartWrap.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowLeft',
                    bubbles: true,
                }),
            );
            flushSync();
            expect(onScrubCoord).toHaveBeenLastCalledWith({
                lat: -26.55,
                lng: 29.15,
                elev: 1500,
                distKm: 0,
            });

            // Escape clears active scrub and notifies map
            chartWrap.dispatchEvent(
                new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
            );
            flushSync();
            expect(host.querySelector('.mv-elev-readout')).toBeNull();
            expect(onScrubCoord).toHaveBeenLastCalledWith(null);
        } finally {
            void unmount(comp);
            host.remove();
        }
    });

    it('renders flat elevation cleanly without NaN and omits SVG when < 2 valid samples', () => {
        const host = document.createElement('div');
        document.body.appendChild(host);
        const flatComp = mount(ElevationProfile, {
            target: host,
            props: {
                samples: [
                    { distKm: 0, elev: 1550 },
                    { distKm: 2, elev: 1550 },
                ],
            },
        });
        flushSync();

        try {
            const pathD =
                host.querySelector('path.mv-elev-line')?.getAttribute('d') ??
                '';
            expect(pathD.length).toBeGreaterThan(0);
            expect(pathD).not.toContain('NaN');
        } finally {
            void unmount(flatComp);
        }

        const emptyComp = mount(ElevationProfile, {
            target: host,
            props: { samples: [{ distKm: 0, elev: 1550 }] },
        });
        flushSync();
        try {
            expect(host.querySelector('svg.mv-elev-svg')).toBeNull();
        } finally {
            void unmount(emptyComp);
            host.remove();
        }
    });
});

describe('legendSwatches (Leaflet-free pattern swatches) & CartographicLegend', () => {
    it('generates valid sanitized <pattern> markup for all 7 hatch/stipple pattern types', () => {
        const patterns: LegendPatternType[] = [
            'diagonal-ne',
            'diagonal-nw',
            'crosshatch',
            'horizontal',
            'vertical',
            'dots',
            'sparse-dots',
        ];
        for (const pattern of patterns) {
            const cfg = { pattern, color: '#e11d48', opacity: 0.6, spacing: 8 };
            const id = buildLegendPatternId(cfg, 'mvleg1');
            const markup = buildLegendPatternSvgMarkup(cfg, id);
            expect(markup).toContain(`<pattern id="${id}"`);
            expect(markup).toContain('#e11d48');
            expect(markup).toContain('</pattern>');
        }
    });

    it('strictly sanitizes colors and IDs against XSS / CSS injection payloads', () => {
        expect(sanitizeLegendColor('#ff00aa')).toBe('#ff00aa');
        expect(sanitizeLegendColor('rgba(12, 34, 56, 0.5)')).toBe(
            'rgba(12, 34, 56, 0.5)',
        );
        expect(sanitizeLegendColor('javascript:alert(1)')).toBe('#2563eb');
        expect(sanitizeLegendColor('url(https://evil.test/x)')).toBe('#2563eb');
        expect(sanitizeLegendColor('red" onload="alert(1)')).toBe('#2563eb');

        const hostileMarkup = buildLegendPatternSvgMarkup(
            {
                pattern: 'crosshatch',
                color: '"><script>alert(1)</script>',
                opacity: 0.7,
                spacing: 10,
            },
            'bad"id><script>',
        );
        expect(hostileMarkup).not.toContain('<script>');
        expect(hostileMarkup).toContain('#2563eb');
        expect(hostileMarkup).toContain('id="badidscript"');
    });

    it('mounts CartographicLegend with a hatched polygon swatch using legendSwatches', () => {
        const entries: LegendEntry[] = [
            {
                key: 'poly-1',
                label: 'SO2 Plume Envelope',
                sourceName: 'secunda.geojson',
                kind: 'polygon',
                strokeColor: '#dc2626',
                strokeWidth: 2,
                fillColor: '#dc2626',
                fillOpacity: 0.25,
                dashArray: '',
                markerShape: 'none',
                markerColor: '#dc2626',
                flowDirection: 'none',
                pattern: {
                    pattern: 'diagonal-ne',
                    color: '#dc2626',
                    opacity: 0.55,
                    spacing: 10,
                },
                count: 3,
            },
        ];

        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(CartographicLegend, {
            target: host,
            props: { initialEntries: entries },
        });
        flushSync();

        try {
            const patternEl = host.querySelector('svg defs pattern');
            expect(patternEl).not.toBeNull();
            expect(patternEl?.getAttribute('id')).toMatch(/^mvleg\d+_0-pat-/);
            const rect = host.querySelector('svg rect');
            expect(rect?.getAttribute('fill')).toBe(
                `url(#${patternEl?.getAttribute('id')})`,
            );
        } finally {
            void unmount(comp);
            host.remove();
        }
    });
});
