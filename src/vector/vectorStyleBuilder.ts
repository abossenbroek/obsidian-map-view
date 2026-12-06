/**
 * @module vectorStyleBuilder
 *
 * Builds MapLibre GL JS v8 `StyleSpecification` objects for:
 * 1. 100% offline Protomaps `.pmtiles` vector archives via `@protomaps/basemaps`
 *    with zero-CDN `TinySDF` local OS-font label synthesis (or optional per-source
 *    local `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` glyphs) and
 *    stripped external sprites.
 * 2. Online FOSS vector style URLs (OpenFreeMap, VersaTiles, etc.) fetched
 *    via `Obsidian.requestUrl` (CORS-free) with bounded in-memory style caching,
 *    relative `sources[id].tiles[]` normalization, and safe JSON parsing.
 * 3. Hybrid raster + transparent FOSS vector road/place-label overlays (for
 *    Satellite Hybrid and Terrain Relief / Height styles).
 * 4. Strict allowlist zero-leak offline `transformRequest` firewall permitting
 *    ONLY local `pmtiles://(desktop-fs|opfs|vault-mem)://`, `mv-asset://`,
 *    `data:`, and `blob:` URLs whenever `offlineOnly === true`.
 */

import { layers as protomapsLayers, namedFlavor } from '@protomaps/basemaps';
import type {
    LayerSpecification,
    RequestParameters,
    RequestTransformFunction,
    ResourceType,
    SourceSpecification,
    StyleSpecification,
} from 'maplibre-gl';
import { requestUrl } from 'obsidian';
import {
    getMapSourceType,
    getTileSubdomains,
    type ProtomapsFlavor,
    type TileSource,
} from 'src/settings';

/** Default attribution string for local Protomaps `.pmtiles` archives. */
export const DEFAULT_PROTOMAPS_ATTRIBUTION =
    'Protomaps &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/** Maximum number of remote MapLibre style specifications cached in memory. */
const MAX_REMOTE_STYLE_CACHE = 16;

const remoteStyleCache = new Map<string, StyleSpecification>();

/**
 * Checks whether `value` contains any ASCII control character (`0x00-0x1f` or `0x7f`).
 *
 * @param value Raw candidate URL string.
 * @returns `true` if any control character is present.
 */
function hasAsciiControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

/**
 * Strict allowlist patterns permitted by {@link createOfflineTransformRequest}
 * when `offlineOnly === true`.
 */
const OFFLINE_ALLOWED_URL_PATTERNS: RegExp[] = [
    /^pmtiles:\/\/(?:desktop-fs|opfs|vault-mem):\/\//i,
    /^mv-asset:\/\//i,
    /^data:/i,
    /^blob:/i,
];

/**
 * Minimal HTTP requester signature matching `Obsidian.requestUrl` (injectable for tests).
 */
export type StyleUrlRequester = (request: {
    url: string;
    throw?: boolean;
}) => Promise<{ status: number; text: string; json?: unknown }>;

/**
 * Configuration options for building an offline `@protomaps/basemaps` style.
 */
export interface ProtomapsOfflineStyleOptions {
    /** Registered `pmtiles://...` source URL. */
    pmtilesUrl: string;
    /** Base Protomaps visual flavor (`'light'`, `'dark'`, `'grayscale'`, `'white'`, `'black'`). */
    flavor?: ProtomapsFlavor;
    /** Whether Obsidian / Map View is currently in dark mode. */
    isDark?: boolean;
    /** Preferred label language code (defaults to `'en'`). */
    lang?: string;
    /** Optional local directory containing PBF glyph ranges; when omitted, `style.glyphs` is left `undefined` so MapLibre v5 uses built-in `TinySDF`. */
    localGlyphsPath?: string;
    /** Per-source `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` glyph template when local glyphs are configured. */
    glyphsProtocolTemplate?: string;
    /** Optional HTML attribution string attached to the `protomaps` vector source. */
    attribution?: string;
}

/**
 * Configuration options for building a hybrid raster + transparent FOSS vector
 * road/place-label composite MapLibre style.
 */
export interface HybridRasterStyleOptions {
    /** XYZ raster tile URL template (supporting optional `{s}` subdomains). */
    rasterTileUrl: string;
    /** Optional maximum native zoom level for the raster tiles (default `19`). */
    maxZoom?: number;
    /** Optional HTML attribution string for the raster imagery. */
    attribution?: string;
    /** Optional transparent FOSS vector style URL layered on top of the raster tiles. */
    hybridLabelStyleUrl?: string;
    /** Optional custom requester overriding `Obsidian.requestUrl` (for tests). */
    requester?: StyleUrlRequester;
}

/**
 * Creates a strict allowlist MapLibre GL `transformRequest` callback that
 * enforces a zero-leak offline network firewall whenever `offlineOnly === true`.
 *
 * When `offlineOnly` is enabled:
 * - Rejects any URL containing ASCII control characters (`0x00-0x1f`, `0x7f`).
 * - Permits ONLY `pmtiles://desktop-fs://...`, `pmtiles://opfs://...`,
 *   `pmtiles://vault-mem://...`, `mv-asset://...`, `data:...`, and `blob:...`.
 * - Hard-throws on EVERY other URL, including `http://`, `https://`, `https:/`,
 *   `https:\\`, protocol-relative `//`, relative `/tiles/...`, `pmtiles://https://`,
 *   `ws://`, `wss://`, and `ftp://`.
 *
 * @param offlineOnly When `true`, enforces the strict local-only allowlist.
 * @returns MapLibre `RequestTransformFunction` ready for `new maplibregl.Map({ transformRequest })`.
 */
export function createOfflineTransformRequest(
    offlineOnly: boolean,
): RequestTransformFunction {
    return (url: string, resourceType?: ResourceType): RequestParameters => {
        if (offlineOnly) {
            const raw = url ?? '';
            const trimmed = raw.trim();
            if (
                !trimmed ||
                hasAsciiControlChars(raw) ||
                !OFFLINE_ALLOWED_URL_PATTERNS.some((re) => re.test(trimmed))
            ) {
                throw new Error(
                    `[Map View Offline Guard] Blocked outbound ${resourceType ?? 'network'} request: ${trimmed}`,
                );
            }
        }
        return { url };
    };
}

/**
 * Resolves the effective {@link ProtomapsFlavor} given an optional user flavor
 * preference and the active dark-mode flag.
 *
 * Automatically swaps `'light' -> 'dark'` and `'white' -> 'black'` when dark
 * mode is active so Obsidian theme switches stay crisp without CSS inversion.
 *
 * @param flavor Optional configured flavor (`'light' | 'dark' | 'grayscale' | 'white' | 'black'`).
 * @param isDark Whether dark mode is active.
 * @returns Effective {@link ProtomapsFlavor}.
 */
export function resolveProtomapsFlavor(
    flavor?: ProtomapsFlavor,
    isDark: boolean = false,
): ProtomapsFlavor {
    if (!flavor) {
        return isDark ? 'dark' : 'light';
    }
    if (isDark) {
        if (flavor === 'light') return 'dark';
        if (flavor === 'white') return 'black';
    }
    return flavor;
}

/**
 * Removes external `icon-image` layout references from symbol layers when no
 * offline sprite sheet is attached, preventing MapLibre missing-sprite warnings.
 *
 * @param rawLayers Layer array generated by `@protomaps/basemaps`.
 * @returns Sanitized copy of the layer specifications without external icon dependencies.
 */
function stripExternalSpriteIcons(
    rawLayers: LayerSpecification[],
): LayerSpecification[] {
    return rawLayers.map((layer) => {
        if (layer.type !== 'symbol' || !layer.layout) {
            return layer;
        }
        const layoutRecord = layer.layout as Record<string, unknown>;
        if (!('icon-image' in layoutRecord)) {
            return layer;
        }
        const cleanedLayout: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(layoutRecord)) {
            if (key !== 'icon-image') {
                cleanedLayout[key] = val;
            }
        }
        return {
            ...layer,
            layout: cleanedLayout,
        };
    });
}

/**
 * Builds a complete, self-contained MapLibre v8 `StyleSpecification` in memory
 * for a local `.pmtiles` archive using `@protomaps/basemaps`.
 *
 * Guarantees zero external CDN calls:
 * - Omits `sprite` completely.
 * - Omits `glyphs` (`undefined`) when neither `glyphsProtocolTemplate` nor
 *   `localGlyphsPath` is set so MapLibre v5 synthesizes all Unicode labels
 *   locally via built-in `TinySDF`.
 * - Points `glyphs` to the per-source `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf`
 *   template when local glyphs are configured.
 *
 * @param options Offline Protomaps style configuration.
 * @returns Complete MapLibre v8 `StyleSpecification` with zero external URLs.
 */
export function buildProtomapsOfflineStyle(
    options: ProtomapsOfflineStyleOptions,
): StyleSpecification {
    const effectiveFlavor = resolveProtomapsFlavor(
        options.flavor,
        Boolean(options.isDark),
    );
    const flavorPalette = namedFlavor(effectiveFlavor);
    const rawLayers: LayerSpecification[] = protomapsLayers(
        'protomaps',
        flavorPalette,
        {
            lang: options.lang?.trim() || 'en',
        },
    );

    const cleanLayers = stripExternalSpriteIcons(rawLayers);
    const style: StyleSpecification = {
        version: 8,
        name: `Protomaps ${effectiveFlavor} (Offline)`,
        sources: {
            protomaps: {
                type: 'vector',
                url: options.pmtilesUrl,
                attribution:
                    options.attribution ?? DEFAULT_PROTOMAPS_ATTRIBUTION,
            },
        },
        layers: cleanLayers,
    };

    if (options.glyphsProtocolTemplate?.trim()) {
        style.glyphs = options.glyphsProtocolTemplate.trim();
    } else if (options.localGlyphsPath?.trim()) {
        style.glyphs = 'mv-asset://fonts/default/{fontstack}/{range}.pbf';
    }

    return style;
}

/**
 * Resolves a potentially relative style asset URL (`glyphs`, `sprite`, TileJSON
 * `url`, or `tiles[]` entry) against the base style JSON URL while preserving
 * `{z}`, `{x}`, `{y}`, `{fontstack}`, and `{range}` placeholders.
 *
 * @param candidate Raw asset URL or template string from a remote MapLibre style.
 * @param baseStyleUrl Absolute URL from which the style JSON was fetched.
 * @returns Absolute URL string.
 */
function resolveRelativeStyleUrl(
    candidate: string,
    baseStyleUrl: string,
): string {
    const trimmed = candidate.trim();
    if (
        !trimmed ||
        /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed) ||
        trimmed.startsWith('//')
    ) {
        return trimmed;
    }
    try {
        const placeholders: string[] = [];
        const masked = trimmed.replace(/\{[^}]+\}/g, (match) => {
            const token = `__MV_TPL_${placeholders.length}__`;
            placeholders.push(match);
            return token;
        });
        let resolved = new URL(masked, baseStyleUrl).toString();
        for (let i = 0; i < placeholders.length; i++) {
            resolved = resolved.replace(`__MV_TPL_${i}__`, placeholders[i]);
        }
        return resolved;
    } catch {
        return trimmed;
    }
}

/**
 * Clears the in-memory remote vector style JSON cache (used on plugin unload
 * and in unit tests).
 */
export function clearRemoteStyleCache(): void {
    remoteStyleCache.clear();
}

/**
 * Fetches, validates, normalizes, and caches a remote MapLibre v8 vector style
 * JSON document via `Obsidian.requestUrl({ url, throw: false })` so CORS
 * restrictions never block OpenFreeMap, VersaTiles, or self-hosted FOSS styles.
 *
 * Normalizes both `sources[id].url` and `sources[id].tiles[]` relative URLs,
 * safely guards Obsidian's throwing `response.json` getter (e.g. HTML captive
 * portals returning HTTP 200), and returns a cloned specification from a bounded
 * LRU cache to avoid redundant network fetches on mount/rehydrate/theme swaps.
 *
 * @param styleUrl Remote MapLibre style JSON URL.
 * @param requester Optional requester override for unit testing (defaults to `Obsidian.requestUrl`).
 * @param useCache Whether to read/write the in-memory style cache (default `true`).
 * @returns Promise resolving to a normalized MapLibre v8 `StyleSpecification`.
 * @throws When the network request fails, returns a non-2xx HTTP status, or yields invalid style JSON.
 */
export async function loadRemoteVectorStyle(
    styleUrl: string,
    requester: StyleUrlRequester = requestUrl,
    useCache: boolean = true,
): Promise<StyleSpecification> {
    const cacheKey = styleUrl.trim();
    if (useCache) {
        const cached = remoteStyleCache.get(cacheKey);
        if (cached) {
            // Promote to MRU tail
            remoteStyleCache.delete(cacheKey);
            remoteStyleCache.set(cacheKey, cached);
            return structuredClone(cached);
        }
    }

    const response = await requester({
        url: cacheKey,
        throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
        throw new Error(
            `Failed to load vector map style (${response.status}) from ${cacheKey}`,
        );
    }

    let parsed: unknown = null;
    try {
        // Guard response.json inside try/catch because Obsidian's getter calls JSON.parse(this.text)
        // and throws SyntaxError on HTML/captive-portal HTTP 200 responses.
        const fromGetter: unknown = response.json;
        if (fromGetter && typeof fromGetter === 'object') {
            parsed = fromGetter;
        }
    } catch {
        parsed = null;
    }

    if (!parsed || typeof parsed !== 'object') {
        try {
            const rawParsed: unknown = JSON.parse(response.text);
            parsed = rawParsed;
        } catch (err: unknown) {
            const detail =
                err instanceof Error
                    ? err.message
                    : typeof err === 'string'
                      ? err
                      : 'parse error';
            throw new Error(
                `Invalid JSON in vector map style from ${cacheKey}: ${detail}`,
                { cause: err },
            );
        }
    }

    const style = parsed as Partial<StyleSpecification>;
    if (
        style.version !== 8 ||
        !style.sources ||
        typeof style.sources !== 'object' ||
        !Array.isArray(style.layers)
    ) {
        throw new Error(
            `Malformed MapLibre v8 style specification from ${cacheKey}`,
        );
    }

    const normalizedSources: Record<string, SourceSpecification> = {};
    for (const [id, src] of Object.entries(style.sources)) {
        if (src && typeof src === 'object') {
            let nextSrc: SourceSpecification = src;
            if ('url' in src && typeof src.url === 'string') {
                nextSrc = {
                    ...nextSrc,
                    url: resolveRelativeStyleUrl(src.url, cacheKey),
                } as SourceSpecification;
            }
            if ('tiles' in src && Array.isArray(src.tiles)) {
                nextSrc = {
                    ...nextSrc,
                    tiles: src.tiles.map((t) =>
                        typeof t === 'string'
                            ? resolveRelativeStyleUrl(t, cacheKey)
                            : t,
                    ),
                } as SourceSpecification;
            }
            normalizedSources[id] = nextSrc;
        } else {
            normalizedSources[id] = src;
        }
    }

    const normalized: StyleSpecification = {
        ...(style as StyleSpecification),
        sources: normalizedSources,
    };

    if (typeof normalized.glyphs === 'string') {
        normalized.glyphs = resolveRelativeStyleUrl(
            normalized.glyphs,
            cacheKey,
        );
    }
    if (typeof normalized.sprite === 'string') {
        normalized.sprite = resolveRelativeStyleUrl(
            normalized.sprite,
            cacheKey,
        );
    } else if (Array.isArray(normalized.sprite)) {
        normalized.sprite = normalized.sprite.map((entry) => ({
            ...entry,
            url: resolveRelativeStyleUrl(entry.url, cacheKey),
        }));
    }

    if (useCache) {
        if (remoteStyleCache.size >= MAX_REMOTE_STYLE_CACHE) {
            for (const oldestKey of remoteStyleCache.keys()) {
                remoteStyleCache.delete(oldestKey);
                break;
            }
        }
        remoteStyleCache.set(cacheKey, structuredClone(normalized));
    }

    return normalized;
}

/**
 * Expands a Leaflet XYZ `{s}` template into concrete MapLibre raster tile URLs.
 *
 * @param rasterTileUrl XYZ tile template (e.g. `https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png`).
 * @returns Array of one or more concrete tile URL templates.
 */
function expandRasterTileUrls(rasterTileUrl: string): string[] {
    if (!/\{s\}/i.test(rasterTileUrl)) {
        return [rasterTileUrl];
    }
    const subdomains = getTileSubdomains(rasterTileUrl);
    return subdomains.map((sub) => rasterTileUrl.replace(/\{s\}/gi, sub));
}

/**
 * Selects transparent road, boundary, and place-label overlay layers from a
 * remote vector style so underlying satellite or shaded-relief imagery remains visible.
 *
 * @param remoteLayers Layers from a full FOSS vector basemap style.
 * @returns Filtered subset containing symbol labels and subtle road/boundary lines.
 */
function extractTransparentOverlayLayers(
    remoteLayers: LayerSpecification[],
): LayerSpecification[] {
    return remoteLayers.filter((layer) => {
        if (layer.type === 'symbol') {
            return true;
        }
        if (layer.type === 'line') {
            const id = layer.id.toLowerCase();
            return (
                id.includes('boundary') ||
                id.includes('border') ||
                id.includes('admin') ||
                id.includes('road') ||
                id.includes('highway') ||
                id.includes('motorway') ||
                id.includes('trunk') ||
                id.includes('primary') ||
                id.includes('rail') ||
                id.includes('contour') ||
                id.includes('waterway')
            );
        }
        return false;
    });
}

/**
 * Builds a MapLibre v8 composite `StyleSpecification` combining a base raster
 * tile layer (e.g. Esri World Imagery or Esri World Shaded Relief) with an
 * optional transparent FOSS vector road/place-label overlay.
 *
 * If fetching `hybridLabelStyleUrl` fails (e.g. offline), gracefully returns
 * the base raster-only style instead of throwing.
 *
 * @param options Hybrid raster and optional vector-label overlay options.
 * @returns Promise resolving to a MapLibre v8 `StyleSpecification`.
 */
export async function buildHybridRasterVectorStyle(
    options: HybridRasterStyleOptions,
): Promise<StyleSpecification> {
    const baseSourceId = 'mv-hybrid-raster';
    const baseSources: Record<string, SourceSpecification> = {
        [baseSourceId]: {
            type: 'raster',
            tiles: expandRasterTileUrls(options.rasterTileUrl),
            tileSize: 256,
            maxzoom: options.maxZoom ?? 19,
            attribution: options.attribution ?? '',
        },
    };
    const baseLayers: LayerSpecification[] = [
        {
            id: 'mv-hybrid-raster-layer',
            type: 'raster',
            source: baseSourceId,
        },
    ];

    const labelUrl = options.hybridLabelStyleUrl?.trim();
    if (!labelUrl) {
        return {
            version: 8,
            sources: baseSources,
            layers: baseLayers,
        };
    }

    try {
        const labelStyle = await loadRemoteVectorStyle(
            labelUrl,
            options.requester,
            !options.requester,
        );
        const overlayLayers = extractTransparentOverlayLayers(
            labelStyle.layers,
        );
        const mergedSources: Record<string, SourceSpecification> = {
            ...baseSources,
        };
        for (const [key, src] of Object.entries(labelStyle.sources)) {
            if (key !== baseSourceId) {
                mergedSources[key] = src;
            }
        }
        const composite: StyleSpecification = {
            version: 8,
            sources: mergedSources,
            layers: [...baseLayers, ...overlayLayers],
        };
        if (labelStyle.glyphs) {
            composite.glyphs = labelStyle.glyphs;
        }
        if (labelStyle.sprite) {
            composite.sprite = labelStyle.sprite;
        }
        return composite;
    } catch (err) {
        console.warn(
            'Map View: hybrid vector label overlay unavailable, falling back to base imagery.',
            err,
        );
        return {
            version: 8,
            sources: baseSources,
            layers: baseLayers,
        };
    }
}

/**
 * Returns required HTML attribution markup for known FOSS vector, offline
 * Protomaps, and raster tile providers (distinguishing Esri imagery/relief
 * attribution cleanly from FOSS vector labels).
 *
 * @param source Active {@link TileSource} configuration.
 * @param effectiveUrl Optional resolved URL currently in use (e.g. `urlDark` vs `urlLight`).
 * @returns Attribution HTML string, or `''` for custom/unknown URLs.
 */
export function resolveTileSourceAttribution(
    source: TileSource,
    effectiveUrl?: string,
): string {
    const type = getMapSourceType(source);
    if (type === 'pmtiles') {
        return DEFAULT_PROTOMAPS_ATTRIBUTION;
    }
    const candidateUrl = effectiveUrl ?? source.urlLight ?? '';
    const parts: string[] = [];

    const appendHostAttribution = (rawUrl: string, isLabelOverlay: boolean) => {
        if (!rawUrl.trim()) return;
        let hostname: string;
        let pathname: string;
        try {
            const normalizedUrl = rawUrl.replace(/\{[^}]+\}/g, 'a');
            const parsed = new URL(normalizedUrl);
            hostname = parsed.hostname.toLowerCase();
            pathname = parsed.pathname.toLowerCase();
        } catch {
            return;
        }
        const matchesHost = (domain: string) =>
            hostname === domain || hostname.endsWith(`.${domain}`);

        let attr = '';
        if (matchesHost('openfreemap.org')) {
            attr = isLabelOverlay
                ? 'Labels &copy; <a href="https://openfreemap.org">OpenFreeMap</a> / <a href="https://www.openstreetmap.org/copyright">OSM</a>'
                : '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openmaptiles.org/">OpenMapTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
        } else if (matchesHost('versatiles.org')) {
            attr = isLabelOverlay
                ? 'Labels &copy; <a href="https://versatiles.org">VersaTiles</a> / <a href="https://www.openstreetmap.org/copyright">OSM</a>'
                : '&copy; <a href="https://versatiles.org">VersaTiles</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
        } else if (matchesHost('opentopomap.org')) {
            attr =
                'Map data: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors | Map style: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (<a href="https://creativecommons.org/licenses/by-sa/3.0/">CC-BY-SA</a>)';
        } else if (matchesHost('openstreetmap.org')) {
            attr =
                '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';
        } else if (
            matchesHost('arcgisonline.com') ||
            matchesHost('arcgis.com')
        ) {
            if (pathname.includes('world_shaded_relief')) {
                attr =
                    'Tiles &copy; <a href="https://www.esri.com/">Esri</a> — World Shaded Relief';
            } else if (pathname.includes('world_imagery')) {
                attr =
                    'Tiles &copy; <a href="https://www.esri.com/">Esri</a> — World Imagery';
            } else {
                attr = 'Tiles &copy; <a href="https://www.esri.com/">Esri</a>';
            }
        }
        if (attr && !parts.includes(attr)) {
            parts.push(attr);
        }
    };

    appendHostAttribution(candidateUrl, false);
    if (source.hybridLabelStyleUrl) {
        appendHostAttribution(source.hybridLabelStyleUrl, true);
    }

    return parts.join(' · ');
}
