/**
 * @module arrowDecorators
 *
 * Pure-SVG directional flow arrowheads (`forward`, `backward`, `both`) and arc/cardinal
 * edge labels (`edge-label`) for Leaflet polylines and polygon rings.
 * Updates cleanly on map zoom without external jQuery/plugin dependencies.
 */

import * as leaflet from 'leaflet';
import {
    CARTOGRAPHY_PANES,
    clampNumber,
    type EdgeLabelPosition,
    escapeSvgText,
    type ResolvedFlowConfig,
} from 'src/cartography/geojsonStyleResolver';
import { sanitizeCssColor } from 'src/markerIcons';

/**
 * Computed screen/geographic placement for a single directional arrowhead chevron.
 */
export interface ArrowPlacement {
    /** Geographic anchor coordinate along the polyline. */
    latlng: leaflet.LatLng;
    /** Screen-space rotation angle in degrees clockwise from +X (east). */
    angleDeg: number;
}

/**
 * Pure geometric placement calculator for directional arrowheads along a sequence of
 * projected 2D pixel points paired 1:1 with their geographic coordinates.
 *
 * Places chevrons at `spacingPx` intervals along cumulative pixel distance (defaulting to
 * the midpoint when a visible polyline is shorter than one spacing interval yet >= `18 px`).
 * For `direction === 'both'`, emits forward and backward chevrons offset cleanly along the path.
 * @param latlngs Geographic polyline vertices.
 * @param projectedPoints Matching 2D screen/layer points (`projectedPoints.length === latlngs.length`).
 * @param config Resolved flow direction, spacing, and size settings.
 * @returns Array of {@link ArrowPlacement} descriptors.
 */
export function computePolylineArrowPlacements(
    latlngs: leaflet.LatLng[],
    projectedPoints: Array<{ x: number; y: number }>,
    config: Pick<ResolvedFlowConfig, 'direction' | 'spacingPx'>,
): ArrowPlacement[] {
    if (latlngs.length < 2 || projectedPoints.length !== latlngs.length) {
        return [];
    }

    const spacing = clampNumber(config.spacingPx, 24, 300, 80);
    const segLengths: number[] = [];
    let totalLen = 0;
    for (let i = 0; i < projectedPoints.length - 1; i++) {
        const dx = projectedPoints[i + 1].x - projectedPoints[i].x;
        const dy = projectedPoints[i + 1].y - projectedPoints[i].y;
        const len = Math.hypot(dx, dy);
        segLengths.push(len);
        totalLen += len;
    }

    if (totalLen < 18) return [];

    const sampleAtDistance = (distPx: number): ArrowPlacement | null => {
        let acc = 0;
        for (let i = 0; i < segLengths.length; i++) {
            const segLen = segLengths[i];
            if (segLen <= 0) continue;
            if (acc + segLen >= distPx || i === segLengths.length - 1) {
                const t = Math.min(1, Math.max(0, (distPx - acc) / segLen));
                const a = latlngs[i];
                const b = latlngs[i + 1];
                const lat = a.lat + (b.lat - a.lat) * t;
                const lng = a.lng + (b.lng - a.lng) * t;
                const dx = projectedPoints[i + 1].x - projectedPoints[i].x;
                const dy = projectedPoints[i + 1].y - projectedPoints[i].y;
                const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI;
                return {
                    latlng: leaflet.latLng(lat, lng),
                    angleDeg,
                };
            }
            acc += segLen;
        }
        return null;
    };

    const sampleDistances: number[] = [];
    if (totalLen < spacing * 1.2) {
        sampleDistances.push(totalLen / 2);
    } else {
        for (
            let d = spacing * 0.5;
            d < totalLen - spacing * 0.25;
            d += spacing
        ) {
            sampleDistances.push(d);
        }
    }

    const placements: ArrowPlacement[] = [];
    for (const d of sampleDistances) {
        const base = sampleAtDistance(d);
        if (!base) continue;
        if (config.direction === 'forward') {
            placements.push(base);
        } else if (config.direction === 'backward') {
            placements.push({
                latlng: base.latlng,
                angleDeg: (base.angleDeg + 180) % 360,
            });
        } else {
            // 'both': place forward slightly ahead and backward slightly behind
            const fwd = sampleAtDistance(Math.min(totalLen - 2, d + 7));
            const bwd = sampleAtDistance(Math.max(2, d - 7));
            if (fwd) placements.push(fwd);
            if (bwd) {
                placements.push({
                    latlng: bwd.latlng,
                    angleDeg: (bwd.angleDeg + 180) % 360,
                });
            }
        }
    }
    return placements;
}

/**
 * Build an XSS-safe inline SVG chevron rotated by `angleDeg` degrees clockwise from +X.
 * @param angleDeg Rotation angle in degrees.
 * @param color Sanitized stroke color.
 * @param opacity Stroke opacity in `[0, 1]`.
 * @param sizePx Chevron half-size in pixels.
 * @returns Inline `<svg>` markup string.
 */
export function buildChevronSvg(
    angleDeg: number,
    color: string,
    opacity: number,
    sizePx: number,
): string {
    const safeColor = sanitizeCssColor(color) || '#2563eb';
    const safeOpacity = clampNumber(opacity, 0, 1, 0.9).toFixed(2);
    const size = Math.round(clampNumber(sizePx, 4, 20, 8));
    const box = size * 2 + 4;
    const half = box / 2;
    const rot = Number.isFinite(angleDeg) ? angleDeg.toFixed(1) : '0';
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${box}" height="${box}" viewBox="${-half} ${-half} ${box} ${box}" aria-hidden="true"><g transform="rotate(${rot})"><path d="M${-size * 0.65},${-size * 0.55} L${size * 0.65},0 L${-size * 0.65},${size * 0.55}" fill="none" stroke="${safeColor}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" stroke-opacity="${safeOpacity}"/></g></svg>`;
}

/**
 * Handle returned by {@link createFlowArrowDecorator} allowing zoom-aware refresh and clean disposal.
 */
export interface FlowArrowDecoratorHandle {
    /** Leaflet `LayerGroup` holding the chevron markers. */
    layerGroup: leaflet.LayerGroup;
    /** Recompute chevron positions for the map's current zoom level. */
    refresh: () => void;
    /** Remove all markers and detach the map `zoomend` listener. */
    destroy: () => void;
}

/**
 * Attach zoom-responsive pure-SVG directional flow arrowheads to one or more polyline coordinate arrays.
 * @param map Active Leaflet map instance used for screen projection and `zoomend` updates.
 * @param lines Array of geographic polyline coordinate sequences.
 * @param config Resolved flow arrowhead style and spacing.
 * @returns {@link FlowArrowDecoratorHandle} with `layerGroup`, `refresh()`, and `destroy()`.
 */
export function createFlowArrowDecorator(
    map: leaflet.Map,
    lines: leaflet.LatLng[][],
    config: ResolvedFlowConfig,
): FlowArrowDecoratorHandle {
    const layerGroup = leaflet.layerGroup();

    const refresh = () => {
        layerGroup.clearLayers();
        const box = Math.round(clampNumber(config.sizePx, 4, 20, 8)) * 2 + 4;
        for (const line of lines) {
            if (line.length < 2) continue;
            const projected = line.map((ll) => map.latLngToLayerPoint(ll));
            const placements = computePolylineArrowPlacements(
                line,
                projected,
                config,
            );
            for (const p of placements) {
                const svg = buildChevronSvg(
                    p.angleDeg,
                    config.color,
                    config.opacity,
                    config.sizePx,
                );
                const icon = leaflet.divIcon({
                    html: svg,
                    className: 'mv-flow-arrow-icon',
                    iconSize: [box, box],
                    iconAnchor: [box / 2, box / 2],
                });
                const marker = leaflet.marker(p.latlng, {
                    icon,
                    interactive: false,
                    pane: CARTOGRAPHY_PANES.LINES,
                });
                (
                    marker.options as leaflet.MarkerOptions & {
                        pmIgnore?: boolean;
                    }
                ).pmIgnore = true;
                layerGroup.addLayer(marker);
            }
        }
    };

    const onZoomEnd = () => {
        refresh();
    };
    map.on('zoomend', onZoomEnd);
    refresh();

    return {
        layerGroup,
        refresh,
        destroy: () => {
            map.off('zoomend', onZoomEnd);
            layerGroup.clearLayers();
        },
    };
}

const CARDINAL_VECTORS: Record<
    Exclude<EdgeLabelPosition, 'auto' | 'center'>,
    [number, number]
> = {
    N: [1, 0],
    NE: [Math.SQRT1_2, Math.SQRT1_2],
    E: [0, 1],
    SE: [-Math.SQRT1_2, Math.SQRT1_2],
    S: [-1, 0],
    SW: [-Math.SQRT1_2, -Math.SQRT1_2],
    W: [0, -1],
    NW: [Math.SQRT1_2, -Math.SQRT1_2],
};

/**
 * Pick the geographic anchor point along a polyline or closed polygon ring for an `edge-label`.
 *
 * - `'center'` or `'auto'` on open lines selects the midpoint vertex along cumulative coordinate length.
 * - Cardinal directions (`'N'`, `'NE'`, `'E'`, `'SE'`, `'S'`, `'SW'`, `'W'`, `'NW'`) or `'auto'` on closed
 *   rings pick the vertex furthest in that compass direction relative to the ring centroid (defaulting
 *   closed-ring `'auto'` to `'NE'` so concentric rings align neatly along a diagonal reading rail).
 * @param coords Geographic vertices of the line or ring.
 * @param position Desired cardinal or automatic placement.
 * @returns Anchor `leaflet.LatLng`, or `null` if `coords` is empty.
 */
export function selectEdgeLabelAnchor(
    coords: leaflet.LatLng[],
    position: EdgeLabelPosition = 'auto',
): leaflet.LatLng | null {
    if (!coords || coords.length === 0) return null;
    if (coords.length === 1) return coords[0];

    const first = coords[0];
    const last = coords[coords.length - 1];
    const isClosedRing =
        coords.length >= 4 &&
        Math.abs(first.lat - last.lat) < 1e-4 &&
        Math.abs(first.lng - last.lng) < 1e-4;

    const effectivePos: EdgeLabelPosition =
        position === 'auto' ? (isClosedRing ? 'NE' : 'center') : position;

    if (effectivePos === 'center') {
        const segs: number[] = [];
        let total = 0;
        for (let i = 0; i < coords.length - 1; i++) {
            const d = Math.hypot(
                coords[i + 1].lat - coords[i].lat,
                coords[i + 1].lng - coords[i].lng,
            );
            segs.push(d);
            total += d;
        }
        if (total === 0) return coords[Math.floor(coords.length / 2)];
        const half = total / 2;
        let acc = 0;
        for (let i = 0; i < segs.length; i++) {
            if (acc + segs[i] >= half && segs[i] > 0) {
                const t = (half - acc) / segs[i];
                return leaflet.latLng(
                    coords[i].lat + (coords[i + 1].lat - coords[i].lat) * t,
                    coords[i].lng + (coords[i + 1].lng - coords[i].lng) * t,
                );
            }
            acc += segs[i];
        }
        return coords[Math.floor(coords.length / 2)];
    }

    // Cardinal direction selection relative to centroid
    let sumLat = 0;
    let sumLng = 0;
    for (const c of coords) {
        sumLat += c.lat;
        sumLng += c.lng;
    }
    const cLat = sumLat / coords.length;
    const cLng = sumLng / coords.length;
    const [dLatWeight, dLngWeight] = CARDINAL_VECTORS[effectivePos];

    let best = coords[0];
    let bestScore = -Infinity;
    for (const c of coords) {
        const score = (c.lat - cLat) * dLatWeight + (c.lng - cLng) * dLngWeight;
        if (score > bestScore) {
            bestScore = score;
            best = c;
        }
    }
    return best;
}

/**
 * Create a non-interactive Leaflet pill label marker positioned along a polyline or ring arc.
 * @param coords Geographic vertices of the feature.
 * @param label Human-readable edge label text (escaped before HTML insertion).
 * @param position Cardinal/auto placement along the geometry.
 * @param color Sanitized accent/border color.
 * @returns Non-interactive `leaflet.Marker`, or `null` if `coords` or `label` is empty.
 */
export function createEdgeLabelMarker(
    coords: leaflet.LatLng[],
    label: string,
    position: EdgeLabelPosition,
    color: string,
): leaflet.Marker | null {
    const trimmed = label.trim();
    if (!trimmed) return null;
    const anchor = selectEdgeLabelAnchor(coords, position);
    if (!anchor) return null;

    const safeColor = sanitizeCssColor(color) || '#2563eb';
    const safeText = escapeSvgText(trimmed);
    const html = `<span class="mv-edge-label-pill" style="border-color:${safeColor};color:${safeColor}">${safeText}</span>`;
    const icon = leaflet.divIcon({
        html,
        className: 'mv-edge-label-icon',
        iconSize: undefined,
    });
    const marker = leaflet.marker(anchor, {
        icon,
        interactive: false,
        pane: CARTOGRAPHY_PANES.LINES,
    });
    (
        marker.options as leaflet.MarkerOptions & { pmIgnore?: boolean }
    ).pmIgnore = true;
    return marker;
}
