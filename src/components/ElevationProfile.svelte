<script module lang="ts">
    /** Single sampled point along a 3D track elevation profile. */
    export interface ElevationSample {
        /** Cumulative geodesic distance from start of track in kilometers. */
        distKm: number;
        /** Elevation in meters above vertical datum. */
        elev: number;
        /** Optional WGS84 latitude in degrees for live map cursor synchronization. */
        lat?: number;
        /** Optional WGS84 longitude in degrees for live map cursor synchronization. */
        lng?: number;
    }

    /** Accepted input point shape (supports both `{ distKm, elev }` and legacy `{ x, y }`). */
    export type ElevationPointInput =
        | ElevationSample
        | {
              x: number;
              y: number;
              lat?: number;
              lng?: number;
          };

    /** Coordinate payload emitted to the map while scrubbing the elevation profile. */
    export interface ElevationScrubCoord {
        /** WGS84 latitude in degrees. */
        lat: number;
        /** WGS84 longitude in degrees. */
        lng: number;
        /** Elevation in meters at the scrubbed point. */
        elev: number;
        /** Cumulative distance in kilometers at the scrubbed point. */
        distKm: number;
    }

    /** Summary elevation statistics computed across a track profile. */
    export interface ElevationProfileStats {
        /** Total track length in kilometers. */
        totalDistanceKm: number;
        /** Minimum elevation in meters (`0` when no valid samples exist). */
        minElevM: number;
        /** Maximum elevation in meters (`0` when no valid samples exist). */
        maxElevM: number;
        /** Cumulative positive elevation gain in meters. */
        totalAscentM: number;
        /** Cumulative elevation loss in meters (positive magnitude). */
        totalDescentM: number;
        /** Number of valid finite elevation samples in the source track. */
        sampleCount: number;
    }

    const EARTH_MEAN_RADIUS_M = 6_371_008.8;
    const DEG_TO_RAD = Math.PI / 180;
    let nextGradientSeq = 1;

    /**
     * Compute great-circle haversine distance in meters between two WGS84 points.
     * @param lat1 Start latitude in degrees.
     * @param lng1 Start longitude in degrees.
     * @param lat2 End latitude in degrees.
     * @param lng2 End longitude in degrees.
     * @returns Geodesic distance in meters.
     */
    function haversineMeters(
        lat1: number,
        lng1: number,
        lat2: number,
        lng2: number,
    ): number {
        const dLat = (lat2 - lat1) * DEG_TO_RAD;
        const dLng = (lng2 - lng1) * DEG_TO_RAD;
        const sinLat = Math.sin(dLat / 2);
        const sinLng = Math.sin(dLng / 2);
        const a =
            sinLat * sinLat +
            Math.cos(lat1 * DEG_TO_RAD) *
                Math.cos(lat2 * DEG_TO_RAD) *
                sinLng *
                sinLng;
        const clamped = Math.min(1, Math.max(0, a));
        return 2 * EARTH_MEAN_RADIUS_M * Math.asin(Math.sqrt(clamped));
    }

    /**
     * Normalize an arbitrary point object into a validated {@link ElevationSample},
     * returning `null` if distance or elevation is missing or non-finite.
     * @param raw Candidate sample object.
     * @returns Normalized sample or `null`.
     */
    function normalizePoint(raw: ElevationPointInput): ElevationSample | null {
        if (!raw || typeof raw !== 'object') return null;
        const distKm = 'distKm' in raw ? raw.distKm : raw.x;
        const elev = 'elev' in raw ? raw.elev : raw.y;
        if (
            typeof distKm !== 'number' ||
            typeof elev !== 'number' ||
            !Number.isFinite(distKm) ||
            !Number.isFinite(elev)
        ) {
            return null;
        }
        const sample: ElevationSample = {
            distKm: Math.max(0, distKm),
            elev,
        };
        if (
            typeof raw.lat === 'number' &&
            typeof raw.lng === 'number' &&
            Number.isFinite(raw.lat) &&
            Number.isFinite(raw.lng)
        ) {
            sample.lat = raw.lat;
            sample.lng = raw.lng;
        }
        return sample;
    }

    /**
     * Convert RFC 7946 GeoJSON `[lng, lat, z]` coordinate tuples into ordered
     * {@link ElevationSample} points with cumulative haversine distance and WGS84 coords.
     * Skips any coordinate lacking finite `[lng, lat, z]` values.
     * @param positions GeoJSON `[lng, lat, z]` coordinate array.
     * @returns Ordered elevation samples, or `[]` when fewer than 2 valid 3D positions exist.
     */
    export function extractElevationSamplesFromPositions(
        positions: ReadonlyArray<ReadonlyArray<number>> | null | undefined,
    ): ElevationSample[] {
        if (!Array.isArray(positions) || positions.length < 2) return [];
        const samples: ElevationSample[] = [];
        let cumulativeKm = 0;
        let prevLat: number | null = null;
        let prevLng: number | null = null;

        for (const coord of positions) {
            if (
                !Array.isArray(coord) ||
                coord.length < 3 ||
                typeof coord[0] !== 'number' ||
                typeof coord[1] !== 'number' ||
                typeof coord[2] !== 'number' ||
                !Number.isFinite(coord[0]) ||
                !Number.isFinite(coord[1]) ||
                !Number.isFinite(coord[2])
            ) {
                continue;
            }
            const lng = coord[0];
            const lat = coord[1];
            const elev = coord[2];
            if (prevLat !== null && prevLng !== null) {
                cumulativeKm +=
                    haversineMeters(prevLat, prevLng, lat, lng) / 1000;
            }
            samples.push({ distKm: cumulativeKm, elev, lat, lng });
            prevLat = lat;
            prevLng = lng;
        }

        return samples.length >= 2 ? samples : [];
    }

    /**
     * Filter invalid (`NaN`/non-finite) elevation points, enforce monotonic cumulative
     * distance, and optionally downsample dense tracks to at most `maxSamples` points
     * while preserving start/end endpoints and bucket min/max elevation extrema.
     * @param input Raw elevation points (`{ distKm, elev }` or `{ x, y }`).
     * @param maxSamples Maximum output samples (clamped to `>= 2`; defaults to `240`).
     * @returns Cleaned and optionally downsampled {@link ElevationSample} array.
     */
    export function sampleElevationPoints(
        input: ReadonlyArray<ElevationPointInput> | null | undefined,
        maxSamples = 240,
    ): ElevationSample[] {
        if (!Array.isArray(input) || input.length === 0) return [];
        const valid: ElevationSample[] = [];
        let lastDist = 0;

        for (const raw of input) {
            const normalized = normalizePoint(raw);
            if (!normalized) continue;
            const monotonicDist =
                valid.length === 0
                    ? normalized.distKm
                    : Math.max(lastDist, normalized.distKm);
            lastDist = monotonicDist;
            valid.push(
                monotonicDist === normalized.distKm
                    ? normalized
                    : { ...normalized, distKm: monotonicDist },
            );
        }

        if (valid.length <= 2) return valid;

        const budget =
            typeof maxSamples === 'number' && Number.isFinite(maxSamples)
                ? Math.max(2, Math.floor(maxSamples))
                : 240;

        if (valid.length <= budget) return valid;
        if (budget === 2) return [valid[0], valid[valid.length - 1]];

        // Min-max bucket decimation preserves sharp ridges, valleys, and both endpoints.
        const interiorStart = 1;
        const interiorEnd = valid.length - 1;
        const interiorBudget = budget - 2;
        const bucketCount = Math.max(1, Math.floor(interiorBudget / 2));
        const bucketSpan = (interiorEnd - interiorStart) / bucketCount;

        const chosenIndices = new Set<number>([0, valid.length - 1]);
        for (let b = 0; b < bucketCount; b++) {
            const startIdx = interiorStart + Math.floor(b * bucketSpan);
            const endIdx = Math.min(
                interiorEnd,
                interiorStart + Math.floor((b + 1) * bucketSpan),
            );
            if (startIdx >= endIdx) continue;
            let minIdx = startIdx;
            let maxIdx = startIdx;
            for (let i = startIdx + 1; i < endIdx; i++) {
                if (valid[i].elev < valid[minIdx].elev) minIdx = i;
                if (valid[i].elev > valid[maxIdx].elev) maxIdx = i;
            }
            chosenIndices.add(minIdx);
            chosenIndices.add(maxIdx);
        }

        const sortedIndices = Array.from(chosenIndices).sort((a, b) => a - b);
        return sortedIndices.map((idx) => valid[idx]);
    }

    /**
     * Compute distance, min/max elevation, total ascent, and total descent over a
     * track profile (ignoring non-finite points).
     * @param input Raw or sampled elevation points.
     * @returns Aggregated {@link ElevationProfileStats}.
     */
    export function computeElevationProfileStats(
        input: ReadonlyArray<ElevationPointInput> | null | undefined,
    ): ElevationProfileStats {
        const valid = sampleElevationPoints(input, Number.MAX_SAFE_INTEGER);
        if (valid.length === 0) {
            return {
                totalDistanceKm: 0,
                minElevM: 0,
                maxElevM: 0,
                totalAscentM: 0,
                totalDescentM: 0,
                sampleCount: 0,
            };
        }

        let minElevM = valid[0].elev;
        let maxElevM = valid[0].elev;
        let totalAscentM = 0;
        let totalDescentM = 0;

        for (let i = 1; i < valid.length; i++) {
            const elev = valid[i].elev;
            if (elev < minElevM) minElevM = elev;
            if (elev > maxElevM) maxElevM = elev;
            const delta = elev - valid[i - 1].elev;
            if (delta > 0) {
                totalAscentM += delta;
            } else if (delta < 0) {
                totalDescentM += -delta;
            }
        }

        const totalDistanceKm = Math.max(
            0,
            valid[valid.length - 1].distKm - valid[0].distKm,
        );

        return {
            totalDistanceKm,
            minElevM,
            maxElevM,
            totalAscentM,
            totalDescentM,
            sampleCount: valid.length,
        };
    }

    /**
     * Compute instantaneous slope grade in percent (`(Δz / Δd) * 100`) at sample `index`
     * using a centered difference for interior points and one-sided difference at endpoints.
     * Returns `0` for degenerate or zero-distance segments.
     * @param samples Ordered elevation samples.
     * @param index Target sample index.
     * @returns Slope grade in percent (positive = climb, negative = descent).
     */
    export function computeInstantaneousGradePct(
        samples: ReadonlyArray<ElevationSample>,
        index: number,
    ): number {
        if (samples.length < 2 || index < 0 || index >= samples.length) {
            return 0;
        }
        const leftIdx = Math.max(0, index - 1);
        const rightIdx = Math.min(samples.length - 1, index + 1);
        const deltaDistM =
            (samples[rightIdx].distKm - samples[leftIdx].distKm) * 1000;
        if (!Number.isFinite(deltaDistM) || deltaDistM <= 1e-6) {
            return 0;
        }
        const deltaElevM = samples[rightIdx].elev - samples[leftIdx].elev;
        if (!Number.isFinite(deltaElevM)) return 0;
        return (deltaElevM / deltaDistM) * 100;
    }

    /**
     * Format a distance in kilometers concisely as meters (`< 1 km`) or kilometers (`>= 1 km`).
     * @param km Distance in kilometers.
     * @returns Human-readable distance label.
     */
    export function formatElevationDistance(km: number): string {
        if (!Number.isFinite(km) || km <= 0) return '0 m';
        if (km < 1) return `${Math.round(km * 1000)} m`;
        if (km < 10) return `${km.toFixed(2)} km`;
        return `${km.toFixed(1)} km`;
    }

    /**
     * Format an elevation value in meters rounded to the nearest integer.
     * @param meters Elevation in meters.
     * @returns Human-readable elevation label.
     */
    export function formatElevationMeters(meters: number): string {
        if (!Number.isFinite(meters)) return '0 m';
        return `${Math.round(meters)} m`;
    }

    /**
     * Format a signed slope percentage for the scrub readout pill.
     * @param pct Grade percentage.
     * @returns Signed percentage label (e.g. `+4.2%`, `-2.5%`, `0.0%`).
     */
    export function formatElevationGrade(pct: number): string {
        if (!Number.isFinite(pct) || Math.abs(pct) < 0.05) return '0.0%';
        return `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
    }

    /**
     * Build a Fritsch-Carlson monotone cubic Hermite SVG path string over screen-space
     * coordinates so the elevation line is smooth without overshooting peaks or troughs.
     * @param coords Ordered `(x, y)` SVG coordinates.
     * @returns SVG `d` path string.
     */
    function buildMonotoneSvgPath(
        coords: ReadonlyArray<{ x: number; y: number }>,
    ): string {
        const n = coords.length;
        if (n === 0) return '';
        if (n === 1) {
            return `M${coords[0].x.toFixed(2)},${coords[0].y.toFixed(2)}`;
        }
        if (n === 2) {
            return `M${coords[0].x.toFixed(2)},${coords[0].y.toFixed(2)} L${coords[1].x.toFixed(2)},${coords[1].y.toFixed(2)}`;
        }

        const dx = new Array<number>(n - 1);
        const slopes = new Array<number>(n - 1);
        for (let i = 0; i < n - 1; i++) {
            const span = coords[i + 1].x - coords[i].x;
            dx[i] = span;
            slopes[i] =
                span > 1e-6 ? (coords[i + 1].y - coords[i].y) / span : 0;
        }

        const tangents = new Array<number>(n);
        tangents[0] = slopes[0];
        tangents[n - 1] = slopes[n - 2];
        for (let i = 1; i < n - 1; i++) {
            if (
                slopes[i - 1] * slopes[i] <= 0 ||
                dx[i - 1] <= 1e-6 ||
                dx[i] <= 1e-6
            ) {
                tangents[i] = 0;
            } else {
                tangents[i] = (slopes[i - 1] + slopes[i]) / 2;
            }
        }

        for (let i = 0; i < n - 1; i++) {
            const s = slopes[i];
            if (Math.abs(s) <= 1e-9) {
                tangents[i] = 0;
                tangents[i + 1] = 0;
            } else {
                const alpha = tangents[i] / s;
                const beta = tangents[i + 1] / s;
                const magSq = alpha * alpha + beta * beta;
                if (magSq > 9) {
                    const tau = 3 / Math.sqrt(magSq);
                    tangents[i] = tau * alpha * s;
                    tangents[i + 1] = tau * beta * s;
                }
            }
        }

        const parts: string[] = [
            `M${coords[0].x.toFixed(2)},${coords[0].y.toFixed(2)}`,
        ];
        for (let i = 0; i < n - 1; i++) {
            const span = dx[i];
            if (span <= 1e-6) {
                parts.push(
                    `L${coords[i + 1].x.toFixed(2)},${coords[i + 1].y.toFixed(2)}`,
                );
                continue;
            }
            const third = span / 3;
            const cp1x = coords[i].x + third;
            const cp1y = coords[i].y + tangents[i] * third;
            const cp2x = coords[i + 1].x - third;
            const cp2y = coords[i + 1].y - tangents[i + 1] * third;
            parts.push(
                `C${cp1x.toFixed(2)},${cp1y.toFixed(2)} ${cp2x.toFixed(2)},${cp2y.toFixed(2)} ${coords[i + 1].x.toFixed(2)},${coords[i + 1].y.toFixed(2)}`,
            );
        }
        return parts.join(' ');
    }
</script>

<script lang="ts">
    import { sanitizeLegendColor } from '../cartography/legendSwatches';

    const VB_WIDTH = 360;
    const VB_HEIGHT = 128;
    const PAD_LEFT = 44;
    const PAD_RIGHT = 10;
    const PAD_TOP = 10;
    const PAD_BOTTOM = 22;
    const PLOT_WIDTH = VB_WIDTH - PAD_LEFT - PAD_RIGHT;
    const PLOT_HEIGHT = VB_HEIGHT - PAD_TOP - PAD_BOTTOM;
    const PLOT_BOTTOM = PAD_TOP + PLOT_HEIGHT;

    let {
        samples = [],
        accentColor = undefined,
        maxSamples = 240,
        onScrubCoord = undefined,
    } = $props<{
        samples: ReadonlyArray<ElevationPointInput>;
        accentColor?: string;
        maxSamples?: number;
        onScrubCoord?: (coord: ElevationScrubCoord | null) => void;
    }>();

    const gradientId = `mv-elev-area-grad-${nextGradientSeq++}`;

    let chartWrapEl: HTMLDivElement | undefined = $state(undefined);
    let activeIndex: number | null = $state(null);
    let lastEmittedActive = false;

    const safeAccentStyle = $derived.by(() => {
        if (!accentColor) return undefined;
        const clean = sanitizeLegendColor(accentColor, '');
        return clean ? `--mv-elev-accent: ${clean};` : undefined;
    });

    // Compute exact statistics on the full valid track before SVG downsampling
    const stats = $derived(computeElevationProfileStats(samples));

    // Downsampled track used for crisp SVG rendering and scrubbing
    const displaySamples = $derived(sampleElevationPoints(samples, maxSamples));

    const hasProfile = $derived(displaySamples.length >= 2);

    const yDomain = $derived.by(() => {
        if (!hasProfile) return { min: 0, max: 100 };
        const span = stats.maxElevM - stats.minElevM;
        if (span <= 1e-6) {
            const pad = Math.max(10, Math.abs(stats.minElevM) * 0.02);
            return { min: stats.minElevM - pad, max: stats.maxElevM + pad };
        }
        const pad = span * 0.08;
        return { min: stats.minElevM - pad, max: stats.maxElevM + pad };
    });

    const xDomain = $derived.by(() => {
        if (!hasProfile) return { min: 0, max: 1 };
        const min = displaySamples[0].distKm;
        const max = displaySamples[displaySamples.length - 1].distKm;
        return { min, max };
    });

    const plottedPoints = $derived.by(() => {
        if (!hasProfile) return [];
        const xSpan = xDomain.max - xDomain.min;
        const ySpan = yDomain.max - yDomain.min;
        const count = displaySamples.length;
        return displaySamples.map((sample, idx) => {
            const xNorm =
                xSpan > 1e-9
                    ? (sample.distKm - xDomain.min) / xSpan
                    : count > 1
                      ? idx / (count - 1)
                      : 0;
            const yNorm =
                ySpan > 1e-9 ? (sample.elev - yDomain.min) / ySpan : 0.5;
            return {
                x: PAD_LEFT + Math.min(1, Math.max(0, xNorm)) * PLOT_WIDTH,
                y: PLOT_BOTTOM - Math.min(1, Math.max(0, yNorm)) * PLOT_HEIGHT,
            };
        });
    });

    const linePath = $derived(buildMonotoneSvgPath(plottedPoints));

    const areaPath = $derived.by(() => {
        if (!linePath || plottedPoints.length < 2) return '';
        const first = plottedPoints[0];
        const last = plottedPoints[plottedPoints.length - 1];
        return `${linePath} L${last.x.toFixed(2)},${PLOT_BOTTOM.toFixed(2)} L${first.x.toFixed(2)},${PLOT_BOTTOM.toFixed(2)} Z`;
    });

    const yTicks = $derived.by(() => {
        const minVal = stats.minElevM;
        const maxVal = stats.maxElevM;
        const midVal = (minVal + maxVal) / 2;
        const ySpan = yDomain.max - yDomain.min;
        const toY = (val: number) =>
            ySpan > 1e-9
                ? PLOT_BOTTOM - ((val - yDomain.min) / ySpan) * PLOT_HEIGHT
                : PAD_TOP + PLOT_HEIGHT / 2;

        if (Math.abs(maxVal - minVal) <= 1e-6) {
            return [
                {
                    y: PAD_TOP + PLOT_HEIGHT / 2,
                    label: formatElevationMeters(minVal),
                },
            ];
        }
        return [
            { y: toY(maxVal), label: formatElevationMeters(maxVal) },
            { y: toY(midVal), label: formatElevationMeters(midVal) },
            { y: toY(minVal), label: formatElevationMeters(minVal) },
        ];
    });

    const xTicks = $derived.by(() => {
        const totalKm = stats.totalDistanceKm;
        if (totalKm <= 1e-9) {
            return [{ x: PAD_LEFT, label: '0 m', anchor: 'start' as const }];
        }
        return [
            { x: PAD_LEFT, label: '0', anchor: 'start' as const },
            {
                x: PAD_LEFT + PLOT_WIDTH / 2,
                label: formatElevationDistance(totalKm / 2),
                anchor: 'middle' as const,
            },
            {
                x: PAD_LEFT + PLOT_WIDTH,
                label: formatElevationDistance(totalKm),
                anchor: 'end' as const,
            },
        ];
    });

    const clampedActiveIndex = $derived(
        activeIndex !== null &&
            activeIndex >= 0 &&
            activeIndex < displaySamples.length
            ? activeIndex
            : null,
    );

    const activeSample = $derived(
        clampedActiveIndex !== null ? displaySamples[clampedActiveIndex] : null,
    );

    const activePoint = $derived(
        clampedActiveIndex !== null ? plottedPoints[clampedActiveIndex] : null,
    );

    const activeGradePct = $derived(
        clampedActiveIndex !== null
            ? computeInstantaneousGradePct(displaySamples, clampedActiveIndex)
            : 0,
    );

    const tooltipLeftPct = $derived.by(() => {
        if (!activePoint) return 50;
        const rawPct = (activePoint.x / VB_WIDTH) * 100;
        return Math.min(82, Math.max(18, rawPct));
    });

    const ariaValueText = $derived(
        activeSample
            ? `${formatElevationDistance(activeSample.distKm)}, ${formatElevationMeters(activeSample.elev)}, grade ${formatElevationGrade(activeGradePct)}`
            : `Distance ${formatElevationDistance(stats.totalDistanceKm)}, elevation ${formatElevationMeters(stats.minElevM)} to ${formatElevationMeters(stats.maxElevM)}`,
    );

    function emitScrubForIndex(idx: number | null) {
        if (!onScrubCoord) return;
        if (idx === null || idx < 0 || idx >= displaySamples.length) {
            if (lastEmittedActive) {
                lastEmittedActive = false;
                onScrubCoord(null);
            }
            return;
        }
        const sample = displaySamples[idx];
        if (
            typeof sample.lat === 'number' &&
            typeof sample.lng === 'number' &&
            Number.isFinite(sample.lat) &&
            Number.isFinite(sample.lng)
        ) {
            lastEmittedActive = true;
            onScrubCoord({
                lat: sample.lat,
                lng: sample.lng,
                elev: sample.elev,
                distKm: sample.distKm,
            });
        } else if (lastEmittedActive) {
            lastEmittedActive = false;
            onScrubCoord(null);
        }
    }

    function setActiveIndex(nextIdx: number | null) {
        activeIndex = nextIdx;
        emitScrubForIndex(nextIdx);
    }

    function findNearestSampleIndexByFraction(fraction: number): number {
        const clamped = Math.min(1, Math.max(0, fraction));
        const n = displaySamples.length;
        if (n <= 1) return 0;

        const xSpan = xDomain.max - xDomain.min;
        if (xSpan <= 1e-9) {
            return Math.round(clamped * (n - 1));
        }

        const targetDist = xDomain.min + clamped * xSpan;
        let lo = 0;
        let hi = n - 1;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (displaySamples[mid].distKm < targetDist) {
                lo = mid + 1;
            } else {
                hi = mid;
            }
        }
        if (lo > 0) {
            const prevDiff = Math.abs(
                displaySamples[lo - 1].distKm - targetDist,
            );
            const currDiff = Math.abs(displaySamples[lo].distKm - targetDist);
            if (prevDiff <= currDiff) return lo - 1;
        }
        return lo;
    }

    function scrubAtClientX(clientX: number) {
        if (!chartWrapEl || !hasProfile) return;
        const rect = chartWrapEl.getBoundingClientRect();
        if (rect.width <= 0) {
            setActiveIndex(0);
            return;
        }
        const localX = clientX - rect.left;
        const plotLeftPx = (PAD_LEFT / VB_WIDTH) * rect.width;
        const plotWidthPx = (PLOT_WIDTH / VB_WIDTH) * rect.width;
        const fraction =
            plotWidthPx > 0 ? (localX - plotLeftPx) / plotWidthPx : 0;
        setActiveIndex(findNearestSampleIndexByFraction(fraction));
    }

    function handleMouseMove(ev: MouseEvent) {
        scrubAtClientX(ev.clientX);
    }

    function handleTouchStart(ev: TouchEvent) {
        if (ev.touches.length > 0) {
            scrubAtClientX(ev.touches[0].clientX);
        }
    }

    function handleTouchMove(ev: TouchEvent) {
        if (ev.touches.length > 0) {
            scrubAtClientX(ev.touches[0].clientX);
        }
    }

    function handleClearScrub() {
        setActiveIndex(null);
    }

    function handleKeyDown(ev: KeyboardEvent) {
        if (!hasProfile) return;
        const maxIdx = displaySamples.length - 1;
        switch (ev.key) {
            case 'ArrowRight':
                ev.preventDefault();
                setActiveIndex(
                    clampedActiveIndex === null
                        ? 0
                        : Math.min(maxIdx, clampedActiveIndex + 1),
                );
                break;
            case 'ArrowLeft':
                ev.preventDefault();
                setActiveIndex(
                    clampedActiveIndex === null
                        ? maxIdx
                        : Math.max(0, clampedActiveIndex - 1),
                );
                break;
            case 'Home':
                ev.preventDefault();
                setActiveIndex(0);
                break;
            case 'End':
                ev.preventDefault();
                setActiveIndex(maxIdx);
                break;
            case 'Escape':
                ev.preventDefault();
                setActiveIndex(null);
                break;
        }
    }

    $effect(() => {
        return () => {
            if (lastEmittedActive) {
                lastEmittedActive = false;
                onScrubCoord?.(null);
            }
        };
    });
</script>

{#if hasProfile}
    <div class="mv-elevation-profile" style={safeAccentStyle}>
        <div class="mv-elev-summary" aria-label="Elevation summary">
            <span class="mv-elev-stat" title="Total distance">
                <span class="mv-elev-stat-val">
                    {formatElevationDistance(stats.totalDistanceKm)}
                </span>
            </span>
            <span class="mv-elev-stat" title="Minimum and maximum elevation">
                <span class="mv-elev-stat-val">
                    {Math.round(stats.minElevM)}–{Math.round(stats.maxElevM)} m
                </span>
            </span>
            <span class="mv-elev-stat mv-elev-ascent" title="Total ascent">
                ↑ {Math.round(stats.totalAscentM)} m
            </span>
            <span class="mv-elev-stat mv-elev-descent" title="Total descent">
                ↓ {Math.round(stats.totalDescentM)} m
            </span>
        </div>

        <div
            class="mv-elev-chart-wrap"
            bind:this={chartWrapEl}
            role="slider"
            tabindex="0"
            aria-label="Interactive elevation profile"
            aria-valuemin={0}
            aria-valuemax={Math.max(0, displaySamples.length - 1)}
            aria-valuenow={clampedActiveIndex ?? 0}
            aria-valuetext={ariaValueText}
            onmousemove={handleMouseMove}
            onmouseleave={handleClearScrub}
            ontouchstart={handleTouchStart}
            ontouchmove={handleTouchMove}
            ontouchend={handleClearScrub}
            ontouchcancel={handleClearScrub}
            onkeydown={handleKeyDown}
        >
            {#if activeSample}
                <div
                    class="mv-elev-readout"
                    style={`left: ${tooltipLeftPct.toFixed(1)}%;`}
                    aria-live="polite"
                >
                    <span class="mv-elev-readout-dist">
                        {formatElevationDistance(activeSample.distKm)}
                    </span>
                    <span class="mv-elev-readout-sep" aria-hidden="true">·</span
                    >
                    <span class="mv-elev-readout-elev">
                        {formatElevationMeters(activeSample.elev)}
                    </span>
                    <span class="mv-elev-readout-sep" aria-hidden="true">·</span
                    >
                    <span
                        class="mv-elev-readout-grade"
                        class:is-climb={activeGradePct >= 0.5}
                        class:is-descent={activeGradePct <= -0.5}
                    >
                        {formatElevationGrade(activeGradePct)}
                    </span>
                </div>
            {/if}

            <svg
                class="mv-elev-svg"
                xmlns="http://www.w3.org/2000/svg"
                viewBox={`0 0 ${VB_WIDTH} ${VB_HEIGHT}`}
                aria-hidden="true"
            >
                <defs>
                    <linearGradient id={gradientId} x1="0" y1="0" x2="0" y2="1">
                        <stop
                            offset="0%"
                            stop-color="var(--mv-elev-accent, var(--interactive-accent))"
                            stop-opacity="0.34"
                        />
                        <stop
                            offset="100%"
                            stop-color="var(--mv-elev-accent, var(--interactive-accent))"
                            stop-opacity="0.02"
                        />
                    </linearGradient>
                </defs>

                <!-- Horizontal gridlines and elevation axis ticks -->
                {#each yTicks as tick}
                    <line
                        class="mv-elev-gridline"
                        x1={PAD_LEFT}
                        y1={tick.y}
                        x2={PAD_LEFT + PLOT_WIDTH}
                        y2={tick.y}
                        vector-effect="non-scaling-stroke"
                    />
                    <text
                        class="mv-elev-tick mv-elev-tick-y"
                        x={PAD_LEFT - 5}
                        y={tick.y + 3}
                        text-anchor="end"
                    >
                        {tick.label}
                    </text>
                {/each}

                <!-- Baseline & distance axis ticks -->
                <line
                    class="mv-elev-axis"
                    x1={PAD_LEFT}
                    y1={PLOT_BOTTOM}
                    x2={PAD_LEFT + PLOT_WIDTH}
                    y2={PLOT_BOTTOM}
                    vector-effect="non-scaling-stroke"
                />
                {#each xTicks as tick}
                    <text
                        class="mv-elev-tick mv-elev-tick-x"
                        x={tick.x}
                        y={VB_HEIGHT - 5}
                        text-anchor={tick.anchor}
                    >
                        {tick.label}
                    </text>
                {/each}

                <!-- Elevation area fill & sharp stroke -->
                <path
                    class="mv-elev-area"
                    d={areaPath}
                    fill={`url(#${gradientId})`}
                />
                <path
                    class="mv-elev-line"
                    d={linePath}
                    fill="none"
                    vector-effect="non-scaling-stroke"
                />

                <!-- Interactive scrub crosshair & active point marker -->
                {#if activePoint}
                    <line
                        class="mv-elev-crosshair"
                        x1={activePoint.x}
                        y1={PAD_TOP}
                        x2={activePoint.x}
                        y2={PLOT_BOTTOM}
                        vector-effect="non-scaling-stroke"
                    />
                    <circle
                        class="mv-elev-dot-halo"
                        cx={activePoint.x}
                        cy={activePoint.y}
                        r="5.5"
                    />
                    <circle
                        class="mv-elev-dot"
                        cx={activePoint.x}
                        cy={activePoint.y}
                        r="3.2"
                    />
                {/if}
            </svg>
        </div>
    </div>
{/if}

<style>
    .mv-elevation-profile {
        width: 100%;
        display: flex;
        flex-direction: column;
        gap: 6px;
        background: var(--background-secondary);
        border: 1px solid var(--background-modifier-border);
        border-radius: 6px;
        padding: 6px 8px 4px 8px;
        box-sizing: border-box;
        font-family: var(--font-interface);
    }

    .mv-elev-summary {
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        justify-content: space-between;
        gap: 6px 10px;
        font-size: var(--font-ui-smaller, 11px);
        line-height: 1.25;
        color: var(--text-muted);
        font-variant-numeric: tabular-nums;
        padding-bottom: 4px;
        border-bottom: 1px solid var(--background-modifier-border);
    }

    .mv-elev-stat {
        display: inline-flex;
        align-items: center;
        gap: 2px;
        white-space: nowrap;
    }

    .mv-elev-stat-val {
        color: var(--text-normal);
        font-weight: 600;
    }

    .mv-elev-ascent {
        color: var(--text-normal);
        font-weight: 500;
    }

    .mv-elev-descent {
        color: var(--text-muted);
        font-weight: 500;
    }

    .mv-elev-chart-wrap {
        position: relative;
        width: 100%;
        cursor: crosshair;
        outline: none;
        touch-action: pan-y;
        user-select: none;
        border-radius: 4px;
    }

    .mv-elev-chart-wrap:focus-visible {
        box-shadow: 0 0 0 2px var(--interactive-accent);
    }

    .mv-elev-svg {
        display: block;
        width: 100%;
        height: auto;
        overflow: visible;
    }

    .mv-elev-gridline {
        stroke: var(--background-modifier-border);
        stroke-width: 1;
        stroke-dasharray: 2 3;
        opacity: 0.75;
    }

    .mv-elev-axis {
        stroke: var(--background-modifier-border);
        stroke-width: 1;
    }

    .mv-elev-tick {
        fill: var(--text-muted);
        font-size: 9.5px;
        font-variant-numeric: tabular-nums;
    }

    .mv-elev-line {
        stroke: var(--mv-elev-accent, var(--interactive-accent));
        stroke-width: 2;
        stroke-linecap: round;
        stroke-linejoin: round;
    }

    .mv-elev-crosshair {
        stroke: var(--text-muted);
        stroke-width: 1;
        stroke-dasharray: 3 2;
        opacity: 0.85;
    }

    .mv-elev-dot-halo {
        fill: var(--mv-elev-accent, var(--interactive-accent));
        opacity: 0.25;
    }

    .mv-elev-dot {
        fill: var(--mv-elev-accent, var(--interactive-accent));
        stroke: var(--background-secondary);
        stroke-width: 1.5;
    }

    .mv-elev-readout {
        position: absolute;
        top: 2px;
        transform: translateX(-50%);
        pointer-events: none;
        display: inline-flex;
        align-items: center;
        gap: 4px;
        padding: 2px 7px;
        border-radius: 999px;
        background: var(--background-primary, var(--background-secondary));
        border: 1px solid var(--background-modifier-border);
        box-shadow: 0 2px 6px rgba(0, 0, 0, 0.18);
        font-size: 10.5px;
        line-height: 1.3;
        font-variant-numeric: tabular-nums;
        white-space: nowrap;
        color: var(--text-normal);
        z-index: 2;
    }

    .mv-elev-readout-dist {
        color: var(--text-muted);
    }

    .mv-elev-readout-elev {
        font-weight: 600;
        color: var(--text-normal);
    }

    .mv-elev-readout-sep {
        color: var(--text-faint, var(--text-muted));
    }

    .mv-elev-readout-grade {
        font-weight: 500;
        color: var(--text-muted);
    }

    .mv-elev-readout-grade.is-climb {
        color: var(--interactive-accent);
    }

    .mv-elev-readout-grade.is-descent {
        color: var(--text-normal);
    }
</style>
