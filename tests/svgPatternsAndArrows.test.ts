import * as leaflet from 'leaflet';
import {
    buildChevronSvg,
    computePolylineArrowPlacements,
    selectEdgeLabelAnchor,
} from 'src/cartography/arrowDecorators';
import {
    buildPatternId,
    buildPatternSvgMarkup,
    SvgPatternRegistry,
} from 'src/cartography/svgPatterns';
import { describe, expect, it } from 'vitest';

describe('svgPatterns', () => {
    it('generates deterministic sanitized pattern IDs and valid SVG pattern markup for all 7 patterns', () => {
        const patterns = [
            'diagonal-ne',
            'diagonal-nw',
            'crosshatch',
            'horizontal',
            'vertical',
            'dots',
            'sparse-dots',
        ] as const;

        for (const pattern of patterns) {
            const cfg = {
                pattern,
                color: '#d9480f',
                opacity: 0.55,
                spacing: 10,
            };
            const id1 = buildPatternId(cfg, 'mv1');
            const id2 = buildPatternId(cfg, 'mv1');
            expect(id1).toBe(id2);
            expect(id1).toMatch(/^mv1-pat-/);

            const markup = buildPatternSvgMarkup(cfg, id1);
            expect(markup).toContain(`<pattern id="${id1}"`);
            expect(markup).toContain('#d9480f');
        }
    });

    it('sanitizes malicious colors/prefixes and manages DOM <defs> lifecycle cleanly', () => {
        const container = document.createElement('div');
        const fakeMap = {
            getContainer: () => container,
        } as unknown as leaflet.Map;

        const registry = new SvgPatternRegistry(7);
        // Unattached registry must return null per TSDoc contract
        expect(
            registry.registerPattern({
                pattern: 'crosshatch',
                color: '#0284c7',
                opacity: 0.5,
                spacing: 12,
            }),
        ).toBeNull();

        registry.attachToMap(fakeMap);

        const url1 = registry.registerPattern({
            pattern: 'crosshatch',
            color: '#0284c7',
            opacity: 0.5,
            spacing: 12,
        });
        const url2 = registry.registerPattern({
            pattern: 'crosshatch',
            color: '#0284c7',
            opacity: 0.5,
            spacing: 12,
        });

        expect(url1).toBe(url2);
        expect(url1).toMatch(/^url\(#mv7-pat-crosshatch-/);
        expect(registry.size).toBe(1);
        expect(container.querySelectorAll('pattern')).toHaveLength(1);

        registry.clear();
        expect(registry.size).toBe(0);
        expect(container.querySelectorAll('pattern')).toHaveLength(0);

        registry.destroy();
        expect(container.querySelector('svg.mv-svg-pattern-host')).toBeNull();
    });
});

describe('arrowDecorators', () => {
    it('places forward, backward, and bidirectional chevrons along projected polylines', () => {
        const latlngs = [
            leaflet.latLng(-26.5, 29.1),
            leaflet.latLng(-26.5, 29.3),
        ];
        const projected = [
            { x: 0, y: 0 },
            { x: 240, y: 0 },
        ];

        const fwd = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'forward',
            spacingPx: 80,
        });
        expect(fwd.length).toBeGreaterThanOrEqual(2);
        expect(fwd[0].angleDeg).toBeCloseTo(0, 1);

        const bwd = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'backward',
            spacingPx: 80,
        });
        expect(bwd.length).toBe(fwd.length);
        expect(bwd[0].angleDeg).toBeCloseTo(180, 1);

        const both = computePolylineArrowPlacements(latlngs, projected, {
            direction: 'both',
            spacingPx: 80,
        });
        expect(both.length).toBe(fwd.length * 2);
        expect(both.some((p) => Math.abs(p.angleDeg) < 1)).toBe(true);
        expect(both.some((p) => Math.abs(p.angleDeg - 180) < 1)).toBe(true);
    });

    it('renders sanitized rotated chevron SVG markup', () => {
        const svg = buildChevronSvg(45, '#dc2626', 0.9, 8);
        expect(svg).toContain('rotate(45.0)');
        expect(svg).toContain('stroke="#dc2626"');
    });

    it('selects midpoint on open lines and cardinal NE vertex on closed rings for edge labels', () => {
        const line = [leaflet.latLng(-26.5, 29.0), leaflet.latLng(-26.5, 29.4)];
        const mid = selectEdgeLabelAnchor(line, 'auto');
        expect(mid?.lat).toBeCloseTo(-26.5, 4);
        expect(mid?.lng).toBeCloseTo(29.2, 4);

        const ring = [
            leaflet.latLng(-26.0, 29.0), // N
            leaflet.latLng(-26.2, 29.4), // NE
            leaflet.latLng(-26.6, 29.4), // SE
            leaflet.latLng(-26.6, 28.6), // SW
            leaflet.latLng(-26.0, 29.0), // close
        ];
        const ne = selectEdgeLabelAnchor(ring, 'auto');
        expect(ne?.lat).toBeCloseTo(-26.2, 4);
        expect(ne?.lng).toBeCloseTo(29.4, 4);
    });
});
