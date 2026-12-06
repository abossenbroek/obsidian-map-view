/**
 * @module svgPatterns
 *
 * Zero-dependency SVG `<defs><pattern>` hatching and stipple registry for Leaflet vector layers.
 * Enables multiple overlapping GeoJSON polygons (e.g., pollution envelopes, subsidence zones,
 * and hydrological basins) to remain simultaneously legible without blending into opaque flat mud.
 */

import * as leaflet from 'leaflet';
import {
    clampNumber,
    type ResolvedPatternConfig,
} from 'src/cartography/geojsonStyleResolver';
import { sanitizeCssColor } from 'src/markerIcons';

const SVG_NS = 'http://www.w3.org/2000/svg';

/**
 * Compute a deterministic, CSS/XML-safe pattern element ID for a {@link ResolvedPatternConfig}.
 * @param config Resolved SVG pattern parameters.
 * @param scopePrefix Optional per-map namespace prefix to avoid ID collisions across multiple open maps.
 * @returns Sanitized DOM ID string safe for `id="..."` and `url(#...)`.
 */
export function buildPatternId(
    config: ResolvedPatternConfig,
    scopePrefix = 'mv',
): string {
    const safePrefix = scopePrefix.replace(/[^a-zA-Z0-9_-]/g, '');
    const safePattern = String(config.pattern).replace(/[^a-zA-Z0-9_-]/g, '');
    const safeColor = (sanitizeCssColor(config.color) || '#2563eb').replace(
        /[^a-zA-Z0-9]/g,
        '',
    );
    const spacing = Math.round(clampNumber(config.spacing, 4, 32, 10));
    const opacityPct = Math.round(
        clampNumber(config.opacity, 0, 1, 0.55) * 100,
    );
    return `${safePrefix}-pat-${safePattern}-${safeColor}-${spacing}-${opacityPct}`;
}

/**
 * Generate self-contained `<pattern>` SVG inner markup for a {@link ResolvedPatternConfig}.
 * Reused both by {@link SvgPatternRegistry} and by Cartographic Legend mini-swatches.
 * @param config Resolved hatch/stipple pattern configuration.
 * @param patternId Deterministic pattern DOM ID returned by {@link buildPatternId}.
 * @returns `<pattern ...>...</pattern>` SVG markup string.
 */
export function buildPatternSvgMarkup(
    config: ResolvedPatternConfig,
    patternId: string,
): string {
    const safeId = patternId.replace(/[^a-zA-Z0-9_-]/g, '');
    const color = sanitizeCssColor(config.color) || '#2563eb';
    const spacing = Math.round(clampNumber(config.spacing, 4, 32, 10));
    const opacity = clampNumber(config.opacity, 0, 1, 0.55).toFixed(2);
    const half = spacing / 2;
    const strokeWidth = spacing <= 6 ? 1.1 : 1.4;

    let body = '';
    switch (config.pattern) {
        case 'diagonal-ne':
            body = `<path d="M-2,${spacing + 2} L${spacing + 2},-2 M-${half},${half} L${half},-${half} M${half},${spacing + half} L${spacing + half},${half}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'diagonal-nw':
            body = `<path d="M-2,-2 L${spacing + 2},${spacing + 2} M-${half},${half} L${half},${spacing + half} M${half},-${half} L${spacing + half},${half}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'crosshatch':
            body = `<path d="M-2,${spacing + 2} L${spacing + 2},-2 M-2,-2 L${spacing + 2},${spacing + 2}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'horizontal':
            body = `<line x1="0" y1="${half}" x2="${spacing}" y2="${half}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'vertical':
            body = `<line x1="${half}" y1="0" x2="${half}" y2="${spacing}" stroke="${color}" stroke-width="${strokeWidth}" stroke-opacity="${opacity}"/>`;
            break;
        case 'dots':
            body = `<circle cx="${half}" cy="${half}" r="${Math.max(1.2, spacing * 0.16).toFixed(2)}" fill="${color}" fill-opacity="${opacity}"/>`;
            break;
        case 'sparse-dots': {
            const tile = spacing * 2;
            const r = Math.max(1.2, spacing * 0.15).toFixed(2);
            return `<pattern id="${safeId}" width="${tile}" height="${tile}" patternUnits="userSpaceOnUse"><circle cx="${half}" cy="${half}" r="${r}" fill="${color}" fill-opacity="${opacity}"/><circle cx="${spacing + half}" cy="${spacing + half}" r="${r}" fill="${color}" fill-opacity="${opacity}"/></pattern>`;
        }
    }

    return `<pattern id="${safeId}" width="${spacing}" height="${spacing}" patternUnits="userSpaceOnUse">${body}</pattern>`;
}

/**
 * Per-`MapContainer` registry managing shared SVG `<defs><pattern>` definitions mounted
 * inside a hidden host `<svg>` attached to the Leaflet map container.
 *
 * Mounting definitions inside a dedicated zero-size `<svg class="mv-svg-pattern-host">` inside
 * the map container ensures every Leaflet SVG renderer pane (`mv-polygons`, `overlayPane`, etc.)
 * can reference `url(#id)` immediately, even before Leaflet instantiates a pane's SVG root,
 * and guarantees clean teardown on `MapContainer.onClose()`.
 */
export class SvgPatternRegistry {
    private hostSvg: SVGSVGElement | null = null;
    private defsEl: SVGDefsElement | null = null;
    private registered = new Map<string, ResolvedPatternConfig>();
    private scopePrefix: string;

    /**
     * Create a pattern registry scoped to a specific map container.
     * @param containerId Numeric ID of the owning `MapContainer` to keep pattern IDs globally unique across open map panes.
     */
    constructor(containerId: number) {
        this.scopePrefix = `mv${Math.abs(Math.trunc(containerId))}`;
    }

    /**
     * Attach the registry's shared `<svg><defs>` host into the given Leaflet map container.
     * @param map Active Leaflet map instance.
     */
    public attachToMap(map: leaflet.Map) {
        this.destroy();
        const container = map.getContainer();
        if (!container || typeof container.ownerDocument === 'undefined') {
            return;
        }
        const doc = container.ownerDocument;
        const svg = doc.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('aria-hidden', 'true');
        svg.setAttribute('width', '0');
        svg.setAttribute('height', '0');
        svg.classList.add('mv-svg-pattern-host');
        const defs = doc.createElementNS(SVG_NS, 'defs');
        svg.appendChild(defs);
        container.appendChild(svg);
        this.hostSvg = svg;
        this.defsEl = defs;
    }

    /**
     * Register a hatch or stipple pattern if not already present and return its CSS `url(#...)` fill value.
     * @param config Resolved pattern parameters.
     * @returns CSS `url(#<patternId>)` fill reference, or `null` if the registry is not attached.
     */
    public registerPattern(config: ResolvedPatternConfig): string | null {
        if (!this.defsEl) return null;
        const id = buildPatternId(config, this.scopePrefix);
        if (!this.registered.has(id)) {
            this.registered.set(id, config);
            this.appendPatternElement(id, config);
        }
        return `url(#${id})`;
    }

    /**
     * Number of distinct SVG patterns currently registered on this map.
     * @returns Count of active pattern definitions.
     */
    public get size(): number {
        return this.registered.size;
    }

    /**
     * Remove all registered `<pattern>` elements while keeping the host `<svg>` attached.
     */
    public clear() {
        this.registered.clear();
        if (this.defsEl) {
            while (this.defsEl.firstChild) {
                this.defsEl.removeChild(this.defsEl.firstChild);
            }
        }
    }

    /**
     * Detach and remove the host `<svg>` and all registered `<pattern>` definitions.
     */
    public destroy() {
        this.registered.clear();
        if (this.hostSvg && this.hostSvg.parentNode) {
            this.hostSvg.parentNode.removeChild(this.hostSvg);
        }
        this.hostSvg = null;
        this.defsEl = null;
    }

    /**
     * Construct a DOM `<pattern>` node via `createElementNS` (avoiding `innerHTML` injection)
     * and append it to `this.defsEl`.
     * @param patternId Deterministic safe pattern ID.
     * @param config Resolved pattern parameters.
     */
    private appendPatternElement(
        patternId: string,
        config: ResolvedPatternConfig,
    ) {
        if (!this.defsEl) return;
        const doc = this.defsEl.ownerDocument;
        const color = sanitizeCssColor(config.color) || '#2563eb';
        const spacing = Math.round(clampNumber(config.spacing, 4, 32, 10));
        const opacity = clampNumber(config.opacity, 0, 1, 0.55).toFixed(2);
        const half = spacing / 2;
        const strokeWidth = String(spacing <= 6 ? 1.1 : 1.4);

        const pat = doc.createElementNS(SVG_NS, 'pattern');
        pat.setAttribute('id', patternId);
        pat.setAttribute('patternUnits', 'userSpaceOnUse');

        const isSparse = config.pattern === 'sparse-dots';
        const tileSize = isSparse ? spacing * 2 : spacing;
        pat.setAttribute('width', String(tileSize));
        pat.setAttribute('height', String(tileSize));

        const addPath = (d: string) => {
            const p = doc.createElementNS(SVG_NS, 'path');
            p.setAttribute('d', d);
            p.setAttribute('stroke', color);
            p.setAttribute('stroke-width', strokeWidth);
            p.setAttribute('stroke-opacity', opacity);
            p.setAttribute('fill', 'none');
            pat.appendChild(p);
        };
        const addLine = (x1: number, y1: number, x2: number, y2: number) => {
            const line = doc.createElementNS(SVG_NS, 'line');
            line.setAttribute('x1', String(x1));
            line.setAttribute('y1', String(y1));
            line.setAttribute('x2', String(x2));
            line.setAttribute('y2', String(y2));
            line.setAttribute('stroke', color);
            line.setAttribute('stroke-width', strokeWidth);
            line.setAttribute('stroke-opacity', opacity);
            pat.appendChild(line);
        };
        const addCircle = (cx: number, cy: number, r: number) => {
            const c = doc.createElementNS(SVG_NS, 'circle');
            c.setAttribute('cx', String(cx));
            c.setAttribute('cy', String(cy));
            c.setAttribute('r', r.toFixed(2));
            c.setAttribute('fill', color);
            c.setAttribute('fill-opacity', opacity);
            pat.appendChild(c);
        };

        switch (config.pattern) {
            case 'diagonal-ne':
                addPath(
                    `M-2,${spacing + 2} L${spacing + 2},-2 M-${half},${half} L${half},-${half} M${half},${spacing + half} L${spacing + half},${half}`,
                );
                break;
            case 'diagonal-nw':
                addPath(
                    `M-2,-2 L${spacing + 2},${spacing + 2} M-${half},${half} L${half},${spacing + half} M${half},-${half} L${spacing + half},${half}`,
                );
                break;
            case 'crosshatch':
                addPath(
                    `M-2,${spacing + 2} L${spacing + 2},-2 M-2,-2 L${spacing + 2},${spacing + 2}`,
                );
                break;
            case 'horizontal':
                addLine(0, half, spacing, half);
                break;
            case 'vertical':
                addLine(half, 0, half, spacing);
                break;
            case 'dots':
                addCircle(half, half, Math.max(1.2, spacing * 0.16));
                break;
            case 'sparse-dots': {
                const r = Math.max(1.2, spacing * 0.15);
                addCircle(half, half, r);
                addCircle(spacing + half, spacing + half, r);
                break;
            }
        }

        this.defsEl.appendChild(pat);
    }
}
