import {
    aggregateClusterColors,
    buildSemanticClusterSpec,
    buildSemanticClusterSvg,
    extractClusterColorSlices,
    extractMarkerSemanticColor,
    formatClusterCount,
} from 'src/cartography/semanticClusters';
import { describe, expect, it } from 'vitest';

describe('semanticClusters (proportional SVG donut cluster icons)', () => {
    it('aggregates child marker colors sorted by frequency and caps slices cleanly', () => {
        const slices = aggregateClusterColors(
            [
                '#0284c7',
                '#0284c7',
                '#0284c7',
                '#d97706',
                '#d97706',
                '#dc2626',
                '#7c3aed',
                '#10b981',
            ],
            4,
        );
        expect(slices).toHaveLength(4);
        expect(slices[0]).toEqual({ color: '#0284c7', count: 3 });
        expect(slices[1]).toEqual({ color: '#d97706', count: 2 });
        // Remaining 2 colors collapse into muted slate tail slice
        expect(slices[3]).toEqual({ color: '#64748b', count: 2 });
    });

    it('renders a solid single-color ring when all child markers share one category', () => {
        const svg = buildSemanticClusterSvg(
            [{ color: '#d9480f', count: 12 }],
            12,
        );
        expect(svg).toContain('stroke="#d9480f"');
        expect(svg).not.toContain('stroke-dasharray');
        expect(svg).toContain('>12</text>');
    });

    it('renders proportional multi-segment donut arcs when multiple categories exist', () => {
        const svg = buildSemanticClusterSvg(
            [
                { color: '#0284c7', count: 6 },
                { color: '#d97706', count: 4 },
            ],
            10,
        );
        expect(svg).toContain('stroke="#0284c7"');
        expect(svg).toContain('stroke="#d97706"');
        expect(svg).toContain('stroke-dasharray=');
        expect(svg).toContain('>10</text>');
    });

    it('formats compact cluster counts cleanly across magnitude thresholds', () => {
        expect(formatClusterCount(0)).toBe('0');
        expect(formatClusterCount(42)).toBe('42');
        expect(formatClusterCount(1_000)).toBe('1k');
        expect(formatClusterCount(1_250)).toBe('1.3k');
        expect(formatClusterCount(12_400)).toBe('12k');
    });

    it('extracts colors from plain marker descriptors and builds a complete SemanticClusterSpec', () => {
        const markers = [
            { color: '#0284c7' },
            { color: '#dc2626' },
            { iconColor: '#10b981' },
        ];

        expect(extractMarkerSemanticColor(markers[0])).toBe('#0284c7');
        expect(extractMarkerSemanticColor(markers[2])).toBe('#10b981');

        const slices = extractClusterColorSlices(markers);
        expect(slices).toHaveLength(3);

        const spec = buildSemanticClusterSpec(markers);
        expect(spec.totalCount).toBe(3);
        expect(spec.formattedCount).toBe('3');
        expect(spec.sizePx).toBe(36);
        expect(spec.svg).toContain('#0284c7');
        expect(spec.svg).toContain('#dc2626');
        expect(spec.svg).toContain('#10b981');
        expect(spec.svg).toContain('>3</text>');
    });
});
