import * as leaflet from 'leaflet';
import {
    aggregateClusterColors,
    buildSemanticClusterSvg,
    createSemanticClusterIcon,
    extractMarkerSemanticColor,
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

    it('extracts _mvColor from child markers and produces a valid DivIcon in createSemanticClusterIcon', () => {
        const m1 = leaflet.marker([0, 0]);
        (m1 as leaflet.Marker & { _mvColor?: string })._mvColor = '#0284c7';
        const m2 = leaflet.marker([0, 0]);
        (m2 as leaflet.Marker & { _mvColor?: string })._mvColor = '#dc2626';

        expect(extractMarkerSemanticColor(m1)).toBe('#0284c7');

        const fakeCluster = {
            getAllChildMarkers: () => [m1, m2],
            getChildCount: () => 2,
        } as unknown as leaflet.MarkerCluster;

        const icon = createSemanticClusterIcon(fakeCluster);
        expect(icon.options.className).toBe('mv-semantic-cluster-icon');
        expect(String(icon.options.html)).toContain('#0284c7');
        expect(String(icon.options.html)).toContain('#dc2626');
        expect(String(icon.options.html)).toContain('>2</text>');
    });
});
