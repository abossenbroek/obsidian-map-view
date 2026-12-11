/**
 * @module semanticClusters
 *
 * Custom `L.MarkerClusterGroup` `iconCreateFunction` rendering crisp SVG donut-ring
 * cluster icons colored proportionally by child marker categories (`_mvColor`),
 * replacing Leaflet.MarkerCluster's undifferentiated green/yellow/orange defaults.
 */

import * as leaflet from 'leaflet';
import { clampNumber } from 'src/cartography/geojsonStyleResolver';
import { sanitizeCssColor } from 'src/markerIcons';

const DEFAULT_CLUSTER_COLOR = '#2563eb';

/** A single color slice inside a semantic donut cluster ring. */
export interface ClusterColorSlice {
    /** Sanitized CSS color string for this category. */
    color: string;
    /** Number of child markers in this color bucket. */
    count: number;
}

/**
 * Resolve a child marker's semantic display color from `_mvColor` or its ExtraMarkers/icon options.
 * @param marker Leaflet marker belonging to a cluster.
 * @returns Sanitized CSS color string (falls back to `#2563eb`).
 */
export function extractMarkerSemanticColor(marker: leaflet.Marker): string {
    const tagged = (marker as leaflet.Marker & { _mvColor?: string })._mvColor;
    const safeTagged = sanitizeCssColor(tagged);
    if (safeTagged) return safeTagged;

    const iconOpts = marker.options?.icon?.options as
        | { markerColor?: string }
        | undefined;
    const safeIconColor = sanitizeCssColor(iconOpts?.markerColor);
    if (safeIconColor) return safeIconColor;

    return DEFAULT_CLUSTER_COLOR;
}

/**
 * Tally child marker colors into at most `maxSlices` sorted color buckets (collapsing
 * tail colors into the last bucket or preserving top categories cleanly).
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
 * Build a crisp inline SVG donut-ring (or solid single-color ring when homogeneous)
 * displaying `totalCount` in a high-contrast center badge.
 * @param slices Aggregated color slices produced by {@link aggregateClusterColors}.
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

const MAX_CLUSTER_COLOR_SAMPLES = 200;

/**
 * Leaflet `MarkerClusterGroup` `iconCreateFunction` producing proportional SVG donut-ring
 * cluster icons derived from each child marker's resolved color.
 *
 * Uses single-pass raw-color tallying with bounded strided sampling (`<= 200` markers) and
 * deduplicated CSS color sanitization so 5,000-marker clusters render in sub-millisecond time.
 * @param cluster Active `leaflet.MarkerCluster` being rendered.
 * @returns `leaflet.DivIcon` containing the semantic donut SVG.
 */
export function createSemanticClusterIcon(
    cluster: leaflet.MarkerCluster,
): leaflet.DivIcon {
    const children = cluster.getAllChildMarkers();
    const count = cluster.getChildCount();

    const rawCounts = new Map<string, number>();
    const step =
        children.length > MAX_CLUSTER_COLOR_SAMPLES
            ? Math.ceil(children.length / MAX_CLUSTER_COLOR_SAMPLES)
            : 1;
    for (let i = 0; i < children.length; i += step) {
        const m = children[i] as leaflet.Marker & { _mvColor?: string };
        const raw =
            m._mvColor ??
            (m.options?.icon?.options as { markerColor?: string } | undefined)
                ?.markerColor ??
            DEFAULT_CLUSTER_COLOR;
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

    let slices: ClusterColorSlice[];
    if (sorted.length <= 4) {
        slices = sorted;
    } else {
        slices = sorted.slice(0, 3);
        let otherCount = 0;
        for (let i = 3; i < sorted.length; i++) {
            otherCount += sorted[i].count;
        }
        slices.push({ color: '#64748b', count: otherCount });
    }

    const size = count >= 100 ? 44 : count >= 10 ? 40 : 36;
    const html = buildSemanticClusterSvg(slices, count, size);
    return leaflet.divIcon({
        html,
        className: 'mv-semantic-cluster-icon',
        iconSize: leaflet.point(size, size),
        iconAnchor: leaflet.point(size / 2, size / 2),
    });
}
