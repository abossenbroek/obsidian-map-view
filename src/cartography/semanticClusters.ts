/**
 * @module semanticClusters
 *
 * Pure semantic color tallying and SVG donut-ring badge builders for marker
 * clusters, coloring cluster rings proportionally by child marker categories.
 */

import { clampNumber } from 'src/cartography/geojsonStyleResolver';
import { sanitizeCssColor } from 'src/markerIcons';

const DEFAULT_CLUSTER_COLOR = '#2563eb';
const MAX_CLUSTER_COLOR_SAMPLES = 200;

/** A single color slice inside a semantic donut cluster ring. */
export interface ClusterColorSlice {
    /** Sanitized CSS color string for this category. */
    color: string;
    /** Number of child markers in this color bucket. */
    count: number;
}

/**
 * Plain marker color input accepted by semantic cluster color helpers.
 */
export interface SemanticClusterMarkerLike {
    /** Primary semantic display color for this marker. */
    color?: string;
    /** Optional secondary icon/glyph color fallback. */
    iconColor?: string;
    /** Optional legacy marker color field. */
    markerColor?: string;
}

/**
 * Engine-agnostic semantic cluster badge specification returned by
 * {@link buildSemanticClusterSpec}.
 */
export interface SemanticClusterSpec {
    /** Aggregated proportional color slices for the donut ring. */
    slices: ClusterColorSlice[];
    /** Total marker count represented by this cluster. */
    totalCount: number;
    /** Compact human-readable count label (e.g. `'42'`, `'1.2k'`). */
    formattedCount: string;
    /** Recommended square badge diameter in pixels (`36`, `40`, or `44`). */
    sizePx: number;
    /** Self-contained inline `<svg>` donut-ring markup. */
    svg: string;
}

/**
 * Format a cluster marker count into a compact label (`'12'`, `'1.2k'`, `'12k'`).
 * @param totalCount Raw cluster marker count.
 * @returns Compact human-readable count string.
 */
export function formatClusterCount(totalCount: number): string {
    const count = Math.max(
        0,
        Math.trunc(Number.isFinite(totalCount) ? totalCount : 0),
    );
    if (count >= 10_000) {
        return `${Math.round(count / 1_000)}k`;
    }
    if (count >= 1_000) {
        const formatted = (count / 1_000).toFixed(1).replace(/\.0$/, '');
        return `${formatted}k`;
    }
    return String(count);
}

/**
 * Resolve a child marker's semantic display color from `color`, `markerColor`, or `iconColor`.
 * @param marker Plain marker color descriptor belonging to a cluster.
 * @returns Sanitized CSS color string (falls back to `#2563eb`).
 */
export function extractMarkerSemanticColor(
    marker: SemanticClusterMarkerLike | null | undefined,
): string {
    const safeColor = sanitizeCssColor(marker?.color);
    if (safeColor) return safeColor;

    const safeMarkerColor = sanitizeCssColor(marker?.markerColor);
    if (safeMarkerColor) return safeMarkerColor;

    const safeIconColor = sanitizeCssColor(marker?.iconColor);
    if (safeIconColor) return safeIconColor;

    return DEFAULT_CLUSTER_COLOR;
}

/**
 * Tally child marker colors into at most `maxSlices` sorted color buckets (collapsing
 * tail colors into a muted slate bucket when distinct categories exceed `maxSlices`).
 * @param colors Array of raw CSS color strings from child markers.
 * @param maxSlices Maximum number of distinct ring segments (defaults to `4`).
 * @returns Descending-count list of {@link ClusterColorSlice} entries.
 */
export function aggregateClusterColors(
    colors: string[],
    maxSlices = 4,
): ClusterColorSlice[] {
    const counts = new Map<string, number>();
    for (const raw of colors) {
        const safe = sanitizeCssColor(raw) || DEFAULT_CLUSTER_COLOR;
        counts.set(safe, (counts.get(safe) ?? 0) + 1);
    }
    const sorted: ClusterColorSlice[] = [...counts.entries()]
        .map(([color, count]) => ({ color, count }))
        .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color));

    if (sorted.length <= maxSlices) {
        return sorted;
    }
    const top = sorted.slice(0, maxSlices - 1);
    const otherCount = sorted
        .slice(maxSlices - 1)
        .reduce((acc, item) => acc + item.count, 0);
    top.push({ color: '#64748b', count: otherCount });
    return top;
}

/**
 * Tally semantic colors from a list of plain `{ color?, iconColor? }` marker descriptors
 * using bounded strided sampling (`<= 200` markers) and deduplicated CSS sanitization
 * so large clusters aggregate in sub-millisecond time.
 * @param markers Child marker color descriptors belonging to a cluster.
 * @param maxSlices Maximum number of distinct ring segments (defaults to `4`).
 * @returns Descending-count list of {@link ClusterColorSlice} entries.
 */
export function extractClusterColorSlices(
    markers: ReadonlyArray<SemanticClusterMarkerLike>,
    maxSlices = 4,
): ClusterColorSlice[] {
    const rawCounts = new Map<string, number>();
    const step =
        markers.length > MAX_CLUSTER_COLOR_SAMPLES
            ? Math.ceil(markers.length / MAX_CLUSTER_COLOR_SAMPLES)
            : 1;
    for (let i = 0; i < markers.length; i += step) {
        const m = markers[i];
        const raw =
            m?.color ?? m?.markerColor ?? m?.iconColor ?? DEFAULT_CLUSTER_COLOR;
        const key = typeof raw === 'string' ? raw : DEFAULT_CLUSTER_COLOR;
        rawCounts.set(key, (rawCounts.get(key) ?? 0) + 1);
    }

    const sanitizedCounts = new Map<string, number>();
    for (const [raw, tally] of rawCounts.entries()) {
        const safe = sanitizeCssColor(raw) || DEFAULT_CLUSTER_COLOR;
        sanitizedCounts.set(safe, (sanitizedCounts.get(safe) ?? 0) + tally);
    }

    const sorted: ClusterColorSlice[] = [...sanitizedCounts.entries()]
        .map(([color, tally]) => ({ color, count: tally }))
        .sort((a, b) => b.count - a.count || a.color.localeCompare(b.color));

    if (sorted.length <= maxSlices) {
        return sorted;
    }
    const cap = Math.max(1, Math.trunc(maxSlices));
    const top = sorted.slice(0, cap - 1);
    let otherCount = 0;
    for (let i = cap - 1; i < sorted.length; i++) {
        otherCount += sorted[i].count;
    }
    top.push({ color: '#64748b', count: otherCount });
    return top;
}

/**
 * Build a crisp inline SVG donut-ring (or solid single-color ring when homogeneous)
 * displaying `totalCount` in a high-contrast center badge.
 * @param slices Aggregated color slices produced by {@link aggregateClusterColors} or {@link extractClusterColorSlices}.
 * @param totalCount Total number of markers in the cluster.
 * @param sizePx Overall square SVG dimension in pixels (clamped to `[32, 56]`).
 * @returns Self-contained `<svg>` markup string.
 */
export function buildSemanticClusterSvg(
    slices: ClusterColorSlice[],
    totalCount: number,
    sizePx?: number,
): string {
    const count = Math.max(0, Math.trunc(totalCount));
    const computedSize = sizePx ?? (count >= 100 ? 44 : count >= 10 ? 40 : 36);
    const size = Math.round(clampNumber(computedSize, 32, 56, 38));
    const center = size / 2;
    const strokeWidth = 5;
    const radius = center - strokeWidth / 2 - 1;
    const circumference = 2 * Math.PI * radius;
    const innerRadius = radius - strokeWidth / 2 - 0.5;
    const fontSize = count >= 1000 ? 10 : count >= 100 ? 11 : 12;

    const effectiveSlices =
        slices.length > 0
            ? slices
            : [{ color: DEFAULT_CLUSTER_COLOR, count: Math.max(1, count) }];
    const sliceSum = effectiveSlices.reduce((sum, s) => sum + s.count, 0) || 1;

    let ringMarkup: string;
    if (effectiveSlices.length === 1) {
        const safeColor =
            sanitizeCssColor(effectiveSlices[0].color) || DEFAULT_CLUSTER_COLOR;
        ringMarkup = `<circle cx="${center}" cy="${center}" r="${radius.toFixed(2)}" fill="none" stroke="${safeColor}" stroke-width="${strokeWidth}"/>`;
    } else {
        let offset = 0;
        const segments: string[] = [];
        for (const slice of effectiveSlices) {
            const safeColor =
                sanitizeCssColor(slice.color) || DEFAULT_CLUSTER_COLOR;
            const fraction = slice.count / sliceSum;
            const segLen = fraction * circumference;
            const dashOffset = -offset;
            segments.push(
                `<circle cx="${center}" cy="${center}" r="${radius.toFixed(2)}" fill="none" stroke="${safeColor}" stroke-width="${strokeWidth}" stroke-dasharray="${segLen.toFixed(2)} ${(circumference - segLen).toFixed(2)}" stroke-dashoffset="${dashOffset.toFixed(2)}" transform="rotate(-90 ${center} ${center})"/>`,
            );
            offset += segLen;
        }
        ringMarkup = segments.join('');
    }

    return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" class="mv-semantic-cluster-svg" aria-hidden="true"><circle cx="${center}" cy="${center}" r="${(center - 0.5).toFixed(2)}" fill="var(--background-primary, #ffffff)" fill-opacity="0.92"/>${ringMarkup}<circle cx="${center}" cy="${center}" r="${innerRadius.toFixed(2)}" fill="var(--background-primary, #ffffff)" fill-opacity="0.95"/><text x="${center}" y="${(center + fontSize * 0.35).toFixed(2)}" text-anchor="middle" font-size="${fontSize}" font-weight="700" font-family="var(--font-interface, sans-serif)" fill="var(--text-normal, #1e293b)">${count}</text></svg>`;
}

/**
 * Build a complete {@link SemanticClusterSpec} (color slices, formatted count, pixel size,
 * and inline SVG donut ring) from plain child marker color descriptors.
 * @param markers Child marker descriptors providing `color` / `iconColor`.
 * @param totalCount Optional total cluster size override (defaults to `markers.length`).
 * @param maxSlices Maximum number of distinct ring segments (defaults to `4`).
 * @returns Resolved {@link SemanticClusterSpec} ready for GPU canvas/sprite or DOM rendering.
 */
export function buildSemanticClusterSpec(
    markers: ReadonlyArray<SemanticClusterMarkerLike>,
    totalCount?: number,
    maxSlices = 4,
): SemanticClusterSpec {
    const count = Math.max(
        0,
        Math.trunc(
            totalCount !== undefined && Number.isFinite(totalCount)
                ? totalCount
                : markers.length,
        ),
    );
    const slices = extractClusterColorSlices(markers, maxSlices);
    const sizePx = count >= 100 ? 44 : count >= 10 ? 40 : 36;
    const svg = buildSemanticClusterSvg(slices, count, sizePx);
    return {
        slices,
        totalCount: count,
        formattedCount: formatClusterCount(count),
        sizePx,
        svg,
    };
}
