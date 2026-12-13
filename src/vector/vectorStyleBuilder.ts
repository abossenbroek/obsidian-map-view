/**
 * @module vectorStyleBuilder
 *
 * Builds MapLibre GL JS v8 `StyleSpecification` objects and persistent-root
 * {@link BasemapLayerBundle} descriptors for all five Map View basemap families.
 *
 * @remarks
 * Key subsystems and behavioral invariants:
 * 1. **100% Offline Protomaps `.pmtiles` Vector Styles**: builds self-contained
 *    `@protomaps/basemaps` styles with zero external sprites and zero-CDN `TinySDF`
 *    local OS-font label synthesis (or per-source `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf`
 *    local glyphs), prefixing layers with `mv-base-` for flicker-free persistent swaps.
 * 2. **CORS-Free `Obsidian.requestUrl` Style Hydration**: {@link loadRemoteVectorStyle}
 *    and {@link resolvePersistentBasemapBundle} fetch remote FOSS styles (OpenFreeMap,
 *    VersaTiles, self-hosted styles) and hybrid vector overlays via `Obsidian.requestUrl`
 *    (`throw: false`), guard Obsidian's throwing `response.json` getter against HTML
 *    captive-portal HTTP 200 responses, normalize relative `sources[id].url`,
 *    `sources[id].tiles[]`, `glyphs`, and `sprite` URLs while preserving `{z}/{x}/{y}`
 *    and `{fontstack}/{range}` templates, and serve deep clones from a 16-entry LRU cache.
 * 3. **Hybrid Raster + Transparent Vector Overlays**: combines `tileSize: 256` raster
 *    imagery (with WebGL `raster-brightness-max` dark dimming and zero CSS inversion)
 *    with filtered `mv-base-hybrid-*` road/boundary/contour/label layers controlled by
 *    `hybridOverlayOpacity`.
 * 4. **Strict Zero-Leak `offlineOnly` Firewall**: {@link createOfflineTransformRequest}
 *    and {@link buildPersistentBasemapBundle} enforce `OFFLINE_ALLOWED_URL_PATTERNS`
 *    (`pmtiles://(desktop-fs|opfs|vault-mem)://`, `mv-asset://`, `mv-offline://`,
 *    `data:`, `blob:`), reject ASCII control characters (`0x00–0x1f`, `0x7f`), and
 *    redact query strings/fragments via {@link redactUrlQuery} (`?[redacted]`) in every
 *    blocked-request or fetch error message so API keys never leak.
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
    buildOfflineTileUrlTemplate,
    deriveOfflineSourceKey,
} from 'src/offline/offlineProtocol';
import {
    getMapSourceType,
    getTileSubdomains,
    inferStyleCategory,
    type ProtomapsFlavor,
    type TileSource,
} from 'src/settings';
import { safeDeepClone } from 'src/utils';

/** Default attribution string for local Protomaps `.pmtiles` archives. */
export const DEFAULT_PROTOMAPS_ATTRIBUTION =
    'Protomaps &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors';

/** Layer ID of the persistent root canvas background layer below all basemap layers. */
export const BASEMAP_BACKGROUND_LAYER_ID = 'mv-base-bg';

/**
 * Layer ID of the zero-cost invisible anchor separating swappable basemap
 * layers (inserted via `beforeId: OVERLAY_ANCHOR_LAYER_ID`) from permanent
 * user GeoJSON, pin, cluster, link, and FOV overlay layers above it.
 */
export const OVERLAY_ANCHOR_LAYER_ID = 'mv-overlay-anchor';

/** Prefix identifying basemap layers managed by persistent-root swapping. */
export const BASEMAP_LAYER_PREFIX = 'mv-base-';

/** Prefix identifying hybrid vector overlay layers rendered above a raster base. */
export const BASEMAP_HYBRID_LAYER_PREFIX = 'mv-base-hybrid-';

/** Source ID used by persistent-root raster and satellite basemaps. */
export const BASEMAP_RASTER_SOURCE_ID = 'mv-base-raster-src';

/** Layer ID used by persistent-root raster and satellite basemaps. */
export const BASEMAP_RASTER_LAYER_ID = 'mv-base-raster';

/** Source ID used by persistent-root Protomaps `.pmtiles` vector basemaps. */
export const BASEMAP_PMTILES_SOURCE_ID = 'mv-base-protomaps';

/** Source ID used by persistent-root hybrid `.pmtiles` vector overlays. */
export const BASEMAP_HYBRID_PMTILES_SOURCE_ID = 'mv-base-hybrid-protomaps';

/** Default canvas background color in light mode. */
const DEFAULT_LIGHT_BG_COLOR = '#f2efe9';

/** Default canvas background color in dark mode. */
const DEFAULT_DARK_BG_COLOR = '#1a1d24';

/** Default WebGL dark-mode brightness cap for bright light/topo raster tiles (zero CSS inversion). */
const DEFAULT_DARK_RASTER_BRIGHTNESS_MAX = 0.78;

/** Default subtle WebGL dark-mode brightness cap for satellite imagery (preserves true radiometry). */
const DEFAULT_DARK_SATELLITE_BRIGHTNESS_MAX = 0.9;

/** Default opacity applied to hybrid vector road/boundary/label overlays above satellite imagery. */
const DEFAULT_HYBRID_OVERLAY_OPACITY = 0.9;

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
    /^mv-offline:\/\//i,
    /^data:/i,
    /^blob:/i,
];

/**
 * Strip query strings (`?...`) and fragments (`#...`) from a URL before
 * interpolating it into logs or error messages so API keys (`?key=`,
 * `?access_token=`, etc.) never leak.
 *
 * @param rawUrl Candidate URL string.
 * @returns URL string with query parameters redacted and fragments stripped.
 */
export function redactUrlQuery(rawUrl: string): string {
    if (!rawUrl) return '';
    const qIdx = rawUrl.indexOf('?');
    const hIdx = rawUrl.indexOf('#');
    let cut = -1;
    if (qIdx >= 0 && hIdx >= 0) {
        cut = Math.min(qIdx, hIdx);
    } else if (qIdx >= 0) {
        cut = qIdx;
    } else if (hIdx >= 0) {
        cut = hIdx;
    }
    if (cut < 0) {
        return rawUrl;
    }
    return rawUrl[cut] === '?'
        ? `${rawUrl.slice(0, cut)}?[redacted]`
        : rawUrl.slice(0, cut);
}

/**
 * Checks whether `url` satisfies the strict local-only offline allowlist.
 *
 * @param url Candidate URL string.
 * @returns `true` if allowed in offline-only mode; `false` otherwise.
 */
function isOfflineAllowedUrl(url: string): boolean {
    const raw = url ?? '';
    const trimmed = raw.trim();
    return Boolean(
        trimmed &&
        !hasAsciiControlChars(raw) &&
        OFFLINE_ALLOWED_URL_PATTERNS.some((re) => re.test(trimmed)),
    );
}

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
    /** Per-source `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` glyph template when local glyphs are configured; omit to use built-in `TinySDF`. */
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
 * @remarks
 * When `offlineOnly` is enabled:
 * - Rejects empty strings and any URL containing ASCII control characters (`0x00–0x1f`, `0x7f`).
 * - Permits ONLY URLs matching `OFFLINE_ALLOWED_URL_PATTERNS`:
 *   `pmtiles://desktop-fs://...`, `pmtiles://opfs://...`, `pmtiles://vault-mem://...`,
 *   `mv-asset://...`, `mv-offline://...`, `data:...`, and `blob:...`.
 * - Hard-throws on EVERY other URL, including `http://`, `https://`, `https:/`,
 *   `https:\\`, protocol-relative `//`, relative `/tiles/...`, `pmtiles://https://`,
 *   `ws://`, `wss://`, and `ftp://`, redacting query parameters and fragments via
 *   {@link redactUrlQuery} before constructing the error message.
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
                    `[Map View Offline Guard] Blocked outbound ${resourceType ?? 'network'} request: ${redactUrlQuery(trimmed)}`,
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
 * @remarks
 * - Guards Obsidian's throwing `response.json` getter inside `try/catch` and falls
 *   back to `JSON.parse(response.text)` so HTML captive-portal HTTP 200 responses
 *   produce a clear error rather than an uncaught getter exception.
 * - Normalizes relative `sources[id].url`, `sources[id].tiles[]`, `glyphs`, and
 *   `sprite` URLs against `styleUrl` while preserving `{z}`, `{x}`, `{y}`,
 *   `{fontstack}`, and `{range}` placeholders intact.
 * - Redacts query strings and fragments via {@link redactUrlQuery} in every thrown
 *   error message so API keys never leak.
 * - Stores normalized specs in a bounded 16-entry LRU cache (`remoteStyleCache`)
 *   and always returns a deep clone (`safeDeepClone`) so caller mutations cannot
 *   corrupt cached entries.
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
            return safeDeepClone(cached);
        }
    }

    const response = await requester({
        url: cacheKey,
        throw: false,
    });
    if (response.status < 200 || response.status >= 300) {
        throw new Error(
            `Failed to load vector map style (${response.status}) from ${redactUrlQuery(cacheKey)}`,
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
                `Invalid JSON in vector map style from ${redactUrlQuery(cacheKey)}: ${detail}`,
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
            `Malformed MapLibre v8 style specification from ${redactUrlQuery(cacheKey)}`,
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
        remoteStyleCache.set(cacheKey, safeDeepClone(normalized));
    }

    return normalized;
}

/**
 * Expands a Leaflet XYZ `{s}` template into concrete MapLibre raster tile URLs.
 *
 * @param rasterTileUrl XYZ tile template (e.g. `https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png`).
 * @param explicitSubdomains Optional explicit subdomain list overriding {@link getTileSubdomains}.
 * @returns Array of one or more concrete tile URL templates.
 */
function expandRasterTileUrls(
    rasterTileUrl: string,
    explicitSubdomains?: string[],
): string[] {
    if (!/\{s\}/i.test(rasterTileUrl)) {
        return [rasterTileUrl];
    }
    const subdomains =
        explicitSubdomains && explicitSubdomains.length > 0
            ? explicitSubdomains
            : getTileSubdomains(rasterTileUrl);
    return subdomains.map((sub) => rasterTileUrl.replace(/\{s\}/gi, sub));
}

/**
 * Selects transparent road, boundary, contour, and place-label overlay layers
 * from a vector style so underlying satellite or shaded-relief imagery remains visible.
 *
 * @param remoteLayers Layers from a full FOSS vector basemap style.
 * @returns Filtered subset containing symbol labels and subtle road/boundary/contour lines.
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
                id.includes('boundar') ||
                id.includes('border') ||
                id.includes('admin') ||
                id.includes('road') ||
                id.includes('highway') ||
                id.includes('motorway') ||
                id.includes('trunk') ||
                id.includes('primary') ||
                id.includes('rail') ||
                id.includes('contour') ||
                id.includes('waterway') ||
                id.includes('water_river') ||
                id.includes('water_stream')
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
            err instanceof Error ? redactUrlQuery(err.message) : err,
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
        } else if (
            matchesHost('ngi.gov.za') ||
            (matchesHost('openstreetmap.org.za') &&
                pathname.includes('aerial')) ||
            pathname.includes('cdngi')
        ) {
            attr =
                'Imagery &copy; <a href="https://www.ngi.gov.za/">CD:NGI South Africa</a>';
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

/**
 * Basemap switching strategy produced by {@link buildPersistentBasemapBundle}:
 * - `'persistent-swap'`: Replaces only basemap sources and `mv-base-*` layers
 *   below {@link OVERLAY_ANCHOR_LAYER_ID} with zero flicker and without
 *   disturbing user GeoJSON/pin/cluster/link layers above the anchor.
 * - `'full-style'`: Applies a remote third-party MapLibre Style JSON URL whose
 *   external glyphs, sprites, and sources require a full style load.
 */
export type BasemapBundleMode = 'persistent-swap' | 'full-style';

/**
 * Tile source descriptor accepted by {@link buildPersistentBasemapBundle},
 * extending {@link TileSource} with optional explicit `'hybrid'` typing and
 * per-source `hybridOverlayOpacity`.
 */
export type BasemapTileSource = Omit<TileSource, 'type'> & {
    /** Basemap backend type (`'raster'`, `'vector-style'`, `'pmtiles'`, or `'hybrid'`). */
    type?: TileSource['type'] | 'hybrid';
    /** Optional default opacity `[0, 1]` for hybrid vector road/boundary/label overlays. */
    hybridOverlayOpacity?: number;
};

/**
 * Unified basemap specification returned by {@link buildPersistentBasemapBundle}
 * covering Satellite/CD:NGI/ESRI raster, OSM/OpenTopoMap raster, offline
 * PMTiles vector, remote FOSS vector styles, and Hybrid Satellite + Vector overlays.
 */
export interface BasemapLayerBundle {
    /** Switching strategy (`'persistent-swap'` below anchor vs `'full-style'` remote style). */
    mode: BasemapBundleMode;
    /** MapLibre source definitions owned by this basemap. */
    sources: Record<string, SourceSpecification>;
    /** Ordered MapLibre layer definitions to mount before {@link OVERLAY_ANCHOR_LAYER_ID}. */
    layers: LayerSpecification[];
    /** Optional glyph PBF URL template (local `mv-asset://` or remote). */
    glyphs?: string;
    /** Optional sprite sheet URL or sprite list. */
    sprite?: StyleSpecification['sprite'];
    /** Resolved remote MapLibre style JSON URL (for `'full-style'` or deferred remote hybrid overlays). */
    remoteStyleUrl?: string;
    /** Optional pre-fetched, validated MapLibre v8 `StyleSpecification` for `'full-style'` swaps (avoids browser CORS `fetch()`). */
    resolvedStyle?: StyleSpecification;
    /** Canvas background color matching the basemap palette and theme. */
    backgroundColor: string;
    /** `true` when combining a raster/satellite base with vector road/boundary/contour/label layers. */
    isHybrid: boolean;
    /** Resolved HTML attribution string for the basemap. */
    attribution?: string;
    /** Effective maximum native tile zoom level. */
    maxZoom?: number;
    /** Effective offline-only firewall flag applied to this bundle. */
    offlineOnly?: boolean;
}

/**
 * Options controlling {@link buildPersistentBasemapBundle} and {@link resolvePersistentBasemapBundle}.
 */
export interface PersistentBasemapBundleOptions {
    /** Pre-resolved `pmtiles://...` URL for `'pmtiles'` or `'hybrid'` PMTiles sources. */
    pmtilesUrl?: string;
    /** Per-source `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` glyph template for local PBF fonts. */
    glyphsProtocolTemplate?: string;
    /** When `true`, routes raster tiles through the local `mv-offline://` MapLibre protocol. */
    useOfflineProtocol?: boolean;
    /** Explicit opaque `sourceKey` for `mv-offline://<sourceKey>/{z}/{x}/{y}` (auto-derived if omitted). */
    offlineSourceKey?: string;
    /** Global offline-only firewall flag (OR'd with `source.offlineOnly`). */
    offlineOnly?: boolean;
    /** Raster basemap layer opacity in `[0, 1]` (defaults to `1`). */
    rasterOpacity?: number;
    /** Hybrid vector road/boundary/contour/label overlay opacity in `[0, 1]` (defaults to `0.9`). */
    hybridOverlayOpacity?: number;
    /** Pre-loaded vector `StyleSpecification` whose transparent overlay layers are mounted atop raster imagery. */
    hybridOverlayStyle?: StyleSpecification;
    /** Local `pmtiles://...` archive URL providing 100% offline vector roads/labels atop satellite imagery. */
    hybridOverlayPmtilesUrl?: string;
    /** Optional explicit HTML attribution string overriding {@link resolveTileSourceAttribution}. */
    attribution?: string;
    /** Optional explicit raster `{s}` subdomain list overriding {@link getTileSubdomains}. */
    subdomains?: string[];
    /** Optional explicit WebGL `raster-brightness-max` `[0, 1]` override for dark-mode dimming (zero CSS inversion). */
    darkModeRasterBrightnessMax?: number;
    /** Optional HTTP requester override used by {@link resolvePersistentBasemapBundle} for remote hybrid overlays. */
    requester?: StyleUrlRequester;
}

/**
 * Clamps a numeric opacity or brightness factor cleanly into `[0, 1]`.
 *
 * @param value Candidate number.
 * @param fallback Default value used when `value` is undefined or non-finite.
 * @returns Clamped number in `[0, 1]`.
 */
function clampUnitInterval(
    value: number | undefined,
    fallback: number,
): number {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
        return fallback;
    }
    return Math.max(0, Math.min(1, value));
}

/**
 * Creates a minimal, valid MapLibre v8 persistent root `StyleSpecification`
 * containing ONLY the canvas background layer (`mv-base-bg`) and an invisible,
 * zero-cost anchor layer (`mv-overlay-anchor`).
 *
 * All basemap layers are inserted with `beforeId: 'mv-overlay-anchor'`, while
 * all user GeoJSON, pin, cluster, link, and camera-FOV layers live permanently
 * above `mv-overlay-anchor` so basemap switches never flicker or drop overlays.
 *
 * @param isDark Whether dark mode is active.
 * @returns Minimal MapLibre v8 root `StyleSpecification`.
 */
export function createPersistentRootStyle(isDark: boolean): StyleSpecification {
    return {
        version: 8,
        name: isDark
            ? 'Map View Persistent Root (Dark)'
            : 'Map View Persistent Root (Light)',
        sources: {},
        layers: [
            {
                id: BASEMAP_BACKGROUND_LAYER_ID,
                type: 'background',
                paint: {
                    'background-color': isDark
                        ? DEFAULT_DARK_BG_COLOR
                        : DEFAULT_LIGHT_BG_COLOR,
                },
            },
            {
                id: OVERLAY_ANCHOR_LAYER_ID,
                type: 'background',
                paint: {
                    'background-color': '#000000',
                    'background-opacity': 0,
                },
            },
        ],
    };
}

/**
 * Applies a scalar opacity multiplier to a MapLibre line or symbol paint
 * property without mutating the source layer specification.
 *
 * @param existing Existing paint property value (number, expression, or undefined).
 * @param opacity Target opacity multiplier in `[0, 1]`.
 * @returns Updated opacity number or MapLibre multiply expression.
 */
function scalePaintOpacity(existing: unknown, opacity: number): unknown {
    if (typeof existing === 'number' && Number.isFinite(existing)) {
        return clampUnitInterval(existing * opacity, opacity);
    }
    if (Array.isArray(existing)) {
        return opacity === 1 ? existing : ['*', opacity, existing];
    }
    return opacity;
}

/**
 * Returns a cloned vector overlay layer with prefixed layer ID, remapped source
 * ID, and controllable `hybridOverlayOpacity` applied to line/text/icon paint.
 *
 * @param layer Source MapLibre layer specification.
 * @param sourceIdMap Mapping from original source IDs to prefixed basemap source IDs.
 * @param idPrefix Prefix prepended to `layer.id`.
 * @param opacity Opacity multiplier in `[0, 1]`.
 * @returns Cloned and prefixed `LayerSpecification`.
 */
function transformOverlayLayer(
    layer: LayerSpecification,
    sourceIdMap: Map<string, string>,
    idPrefix: string,
    opacity: number,
): LayerSpecification {
    const cloned = safeDeepClone(layer) as LayerSpecification & {
        source?: string;
        paint?: Record<string, unknown>;
    };
    cloned.id = cloned.id.startsWith(idPrefix)
        ? cloned.id
        : `${idPrefix}${cloned.id}`;

    if (typeof cloned.source === 'string') {
        const mapped = sourceIdMap.get(cloned.source);
        if (mapped) {
            cloned.source = mapped;
        }
    }

    if (cloned.type === 'line') {
        const paint = (cloned.paint ?? {}) as Record<string, unknown>;
        paint['line-opacity'] = scalePaintOpacity(
            paint['line-opacity'],
            opacity,
        );
        cloned.paint = paint;
    } else if (cloned.type === 'symbol') {
        const paint = (cloned.paint ?? {}) as Record<string, unknown>;
        paint['text-opacity'] = scalePaintOpacity(
            paint['text-opacity'],
            opacity,
        );
        if (
            cloned.layout &&
            'icon-image' in (cloned.layout as Record<string, unknown>)
        ) {
            paint['icon-opacity'] = scalePaintOpacity(
                paint['icon-opacity'],
                opacity,
            );
        }
        cloned.paint = paint;
    }

    return cloned;
}

/**
 * Extracts a solid hex/CSS background color from a style's `background` layer,
 * falling back to theme defaults when absent or expression-driven.
 *
 * @param layers Style layer list to inspect.
 * @param isDark Whether dark mode is active.
 * @returns CSS background color string.
 */
function extractBackgroundColor(
    layers: LayerSpecification[],
    isDark: boolean,
): string {
    for (const layer of layers) {
        if (layer.type === 'background' && layer.paint) {
            const bg = (layer.paint as Record<string, unknown>)[
                'background-color'
            ];
            if (typeof bg === 'string' && bg.trim()) {
                return bg.trim();
            }
        }
    }
    return isDark ? DEFAULT_DARK_BG_COLOR : DEFAULT_LIGHT_BG_COLOR;
}

/**
 * Builds the raster source and layer pair (`mv-base-raster-src` + `mv-base-raster`)
 * for raster, satellite, or hybrid basemaps, enforcing `tileSize: 256`, optional
 * `mv-offline://` routing, strict `offlineOnly` protection, and WebGL-native
 * dark-mode dimming (`raster-brightness-max`) without CSS filter inversion.
 *
 * @param source Active tile source configuration.
 * @param isDark Whether dark mode is active.
 * @param effectiveUrl Resolved raster tile URL template (`urlDark` or `urlLight`).
 * @param attribution Resolved HTML attribution string.
 * @param offlineOnly Effective offline-only guard flag.
 * @param options Optional persistent bundle overrides.
 * @returns Object containing the raster source spec and raster layer spec.
 * @throws When `offlineOnly` is `true`, `useOfflineProtocol` is `false`, and `effectiveUrl` is remote.
 */
function buildRasterBaseComponents(
    source: BasemapTileSource,
    isDark: boolean,
    effectiveUrl: string,
    attribution: string,
    offlineOnly: boolean,
    options: PersistentBasemapBundleOptions,
): {
    sourceSpec: SourceSpecification;
    layerSpec: LayerSpecification;
} {
    let tiles: string[];
    if (options.useOfflineProtocol) {
        const sourceKey =
            options.offlineSourceKey?.trim() ||
            deriveOfflineSourceKey(effectiveUrl);
        tiles = [buildOfflineTileUrlTemplate(sourceKey)];
    } else {
        if (offlineOnly && !isOfflineAllowedUrl(effectiveUrl)) {
            throw new Error(
                `[Map View Offline Guard] Blocked remote raster tile source in offline-only mode: ${redactUrlQuery(effectiveUrl)}`,
            );
        }
        tiles = expandRasterTileUrls(effectiveUrl, options.subdomains);
    }

    const sourceSpec: SourceSpecification = {
        type: 'raster',
        tiles,
        tileSize: 256,
        maxzoom: source.maxZoom ?? 19,
        attribution,
    };

    const paint: Record<string, number> = {
        'raster-opacity': clampUnitInterval(options.rasterOpacity, 1),
    };

    const category = inferStyleCategory(source as TileSource);
    const hasDedicatedDarkTiles =
        Boolean(source.urlDark?.trim()) || category === 'dark';

    if (isDark) {
        if (options.darkModeRasterBrightnessMax !== undefined) {
            paint['raster-brightness-max'] = clampUnitInterval(
                options.darkModeRasterBrightnessMax,
                DEFAULT_DARK_RASTER_BRIGHTNESS_MAX,
            );
        } else if (!hasDedicatedDarkTiles) {
            paint['raster-brightness-max'] =
                category === 'satellite'
                    ? DEFAULT_DARK_SATELLITE_BRIGHTNESS_MAX
                    : DEFAULT_DARK_RASTER_BRIGHTNESS_MAX;
        }
    }

    const layerSpec: LayerSpecification = {
        id: BASEMAP_RASTER_LAYER_ID,
        type: 'raster',
        source: BASEMAP_RASTER_SOURCE_ID,
        paint,
    };

    return { sourceSpec, layerSpec };
}

/**
 * Builds a unified {@link BasemapLayerBundle} for the persistent-root MapLibre
 * WebGL architecture, supporting all five basemap families:
 * 1. **Satellite / Aerial Raster** (CD:NGI, ESRI World Imagery, WorldView-3) — `'persistent-swap'`, `tileSize: 256`, optional `mv-offline://`, WebGL dark dimming without CSS inversion.
 * 2. **Cartographic Raster** (OSM, OpenTopoMap, custom XYZ/TMS) — `'persistent-swap'`, `tileSize: 256`, optional `mv-offline://`.
 * 3. **Offline Vector PMTiles** (`@protomaps/basemaps`) — `'persistent-swap'`, all layer IDs prefixed with `mv-base-` so swaps never disturb user overlays.
 * 4. **Hybrid Satellite + Vector Labels/Roads/Contours** (`type === 'hybrid'` or raster + vector overlay) — `'persistent-swap'`, `mv-base-raster` (`tileSize: 256`) plus translucent `mv-base-hybrid-*` vector lines/labels with controllable `hybridOverlayOpacity`.
 * 5. **Remote Third-Party Vector Style JSON** (`type === 'vector-style'` such as OpenFreeMap / VersaTiles) — `'full-style'` with strict `offlineOnly` firewalling.
 *
 * @param source Active {@link BasemapTileSource} configuration.
 * @param isDark Whether dark mode is active.
 * @param options Optional protocol, PMTiles, hybrid overlay, and dimming overrides.
 * @returns {@link BasemapLayerBundle} ready for persistent-root mounting or full-style loading.
 * @throws When `offlineOnly` blocks a remote style, remote PMTiles URL, or unproxied remote raster URL.
 */
export function buildPersistentBasemapBundle(
    source: BasemapTileSource,
    isDark: boolean,
    options: PersistentBasemapBundleOptions = {},
): BasemapLayerBundle {
    const rawType = source.type;
    const effectiveUrl =
        isDark && source.urlDark?.trim()
            ? source.urlDark.trim()
            : (source.urlLight ?? '').trim();
    const attribution =
        options.attribution ??
        resolveTileSourceAttribution(source as TileSource, effectiveUrl);
    const maxZoom = source.maxZoom ?? 19;

    // 1. Remote third-party MapLibre Vector Style JSON -> 'full-style'
    if (rawType === 'vector-style') {
        const offlineOnly = Boolean(options.offlineOnly || source.offlineOnly);
        if (offlineOnly && !isOfflineAllowedUrl(effectiveUrl)) {
            throw new Error(
                `[Map View Offline Guard] Blocked remote vector style in offline-only mode: ${redactUrlQuery(effectiveUrl)}`,
            );
        }
        return {
            mode: 'full-style',
            sources: {},
            layers: [],
            remoteStyleUrl: effectiveUrl,
            backgroundColor: isDark
                ? DEFAULT_DARK_BG_COLOR
                : DEFAULT_LIGHT_BG_COLOR,
            isHybrid: false,
            attribution,
            maxZoom,
            offlineOnly,
        };
    }

    // 2. Local / Offline PMTiles Vector Archive -> 'persistent-swap'
    if (rawType === 'pmtiles') {
        const offlineOnly = options.offlineOnly ?? source.offlineOnly ?? true;
        const pmtilesUrl = (options.pmtilesUrl ?? effectiveUrl).trim();
        if (offlineOnly && !isOfflineAllowedUrl(pmtilesUrl)) {
            throw new Error(
                `[Map View Offline Guard] Blocked remote PMTiles archive in offline-only mode: ${redactUrlQuery(pmtilesUrl)}`,
            );
        }
        const style = buildProtomapsOfflineStyle({
            pmtilesUrl,
            flavor: source.vectorFlavor,
            isDark,
            lang: source.labelLang,
            glyphsProtocolTemplate: options.glyphsProtocolTemplate,
            attribution,
        });

        const backgroundColor = extractBackgroundColor(style.layers, isDark);
        const sourceIdMap = new Map<string, string>([
            ['protomaps', BASEMAP_PMTILES_SOURCE_ID],
        ]);
        const sources: Record<string, SourceSpecification> = {
            [BASEMAP_PMTILES_SOURCE_ID]: safeDeepClone(style.sources.protomaps),
        };

        const layers: LayerSpecification[] = style.layers.map((layer) => {
            const cloned = safeDeepClone(layer) as LayerSpecification & {
                source?: string;
            };
            cloned.id = cloned.id.startsWith(BASEMAP_LAYER_PREFIX)
                ? cloned.id
                : `${BASEMAP_LAYER_PREFIX}${cloned.id}`;
            if (typeof cloned.source === 'string') {
                const mapped = sourceIdMap.get(cloned.source);
                if (mapped) {
                    cloned.source = mapped;
                }
            }
            return cloned;
        });

        const bundle: BasemapLayerBundle = {
            mode: 'persistent-swap',
            sources,
            layers,
            backgroundColor,
            isHybrid: false,
            attribution,
            maxZoom,
            offlineOnly,
        };
        if (style.glyphs) {
            bundle.glyphs = style.glyphs;
        }
        return bundle;
    }

    // 3. Raster, Satellite, and Hybrid Satellite + Vector Overlays -> 'persistent-swap'
    const offlineOnly = Boolean(options.offlineOnly || source.offlineOnly);
    const { sourceSpec: rasterSourceSpec, layerSpec: rasterLayerSpec } =
        buildRasterBaseComponents(
            source,
            isDark,
            effectiveUrl,
            attribution,
            offlineOnly,
            options,
        );

    const sources: Record<string, SourceSpecification> = {
        [BASEMAP_RASTER_SOURCE_ID]: rasterSourceSpec,
    };
    const layers: LayerSpecification[] = [rasterLayerSpec];

    const hybridOverlayOpacity = clampUnitInterval(
        options.hybridOverlayOpacity ?? source.hybridOverlayOpacity,
        DEFAULT_HYBRID_OVERLAY_OPACITY,
    );

    const hybridPmtilesUrl =
        options.hybridOverlayPmtilesUrl?.trim() ||
        (rawType === 'hybrid' ? options.pmtilesUrl?.trim() : undefined);
    const remoteHybridLabelUrl = source.hybridLabelStyleUrl?.trim() || '';

    let isHybrid = false;
    let glyphs: string | undefined;
    let sprite: StyleSpecification['sprite'] | undefined;
    let deferredRemoteOverlayUrl: string | undefined;

    if (options.hybridOverlayStyle) {
        const overlayStyle = options.hybridOverlayStyle;
        const sourceIdMap = new Map<string, string>();
        for (const [srcId, srcSpec] of Object.entries(overlayStyle.sources)) {
            if (offlineOnly) {
                const srcUrl =
                    'url' in srcSpec && typeof srcSpec.url === 'string'
                        ? srcSpec.url
                        : '';
                const srcTiles =
                    'tiles' in srcSpec && Array.isArray(srcSpec.tiles)
                        ? srcSpec.tiles
                        : [];
                const hasBlockedUrl =
                    (srcUrl && !isOfflineAllowedUrl(srcUrl)) ||
                    srcTiles.some(
                        (t) => typeof t === 'string' && !isOfflineAllowedUrl(t),
                    );
                if (hasBlockedUrl) {
                    continue;
                }
            }
            const prefixedSrcId = `${BASEMAP_HYBRID_LAYER_PREFIX}src-${srcId}`;
            sourceIdMap.set(srcId, prefixedSrcId);
            sources[prefixedSrcId] = safeDeepClone(srcSpec);
        }

        const filteredOverlayLayers = extractTransparentOverlayLayers(
            overlayStyle.layers,
        ).filter((layer) => {
            const src = (layer as { source?: string }).source;
            return !src || sourceIdMap.has(src);
        });

        for (const overlayLayer of filteredOverlayLayers) {
            layers.push(
                transformOverlayLayer(
                    overlayLayer,
                    sourceIdMap,
                    BASEMAP_HYBRID_LAYER_PREFIX,
                    hybridOverlayOpacity,
                ),
            );
        }
        if (filteredOverlayLayers.length > 0) {
            isHybrid = true;
            if (
                overlayStyle.glyphs &&
                (!offlineOnly || isOfflineAllowedUrl(overlayStyle.glyphs))
            ) {
                glyphs = overlayStyle.glyphs;
            }
            if (overlayStyle.sprite && !offlineOnly) {
                sprite = safeDeepClone(overlayStyle.sprite);
            }
        }
    } else if (hybridPmtilesUrl) {
        if (offlineOnly && !isOfflineAllowedUrl(hybridPmtilesUrl)) {
            throw new Error(
                `[Map View Offline Guard] Blocked remote hybrid PMTiles archive in offline-only mode: ${redactUrlQuery(hybridPmtilesUrl)}`,
            );
        }
        const category = inferStyleCategory(source as TileSource);
        const overlayFlavor: ProtomapsFlavor =
            source.vectorFlavor ??
            (category === 'satellite' || isDark ? 'dark' : 'light');
        const pmStyle = buildProtomapsOfflineStyle({
            pmtilesUrl: hybridPmtilesUrl,
            flavor: overlayFlavor,
            isDark: false,
            lang: source.labelLang,
            glyphsProtocolTemplate: options.glyphsProtocolTemplate,
            attribution: DEFAULT_PROTOMAPS_ATTRIBUTION,
        });

        const sourceIdMap = new Map<string, string>([
            ['protomaps', BASEMAP_HYBRID_PMTILES_SOURCE_ID],
        ]);
        sources[BASEMAP_HYBRID_PMTILES_SOURCE_ID] = safeDeepClone(
            pmStyle.sources.protomaps,
        );

        const filteredOverlayLayers = extractTransparentOverlayLayers(
            pmStyle.layers,
        );
        for (const overlayLayer of filteredOverlayLayers) {
            layers.push(
                transformOverlayLayer(
                    overlayLayer,
                    sourceIdMap,
                    BASEMAP_HYBRID_LAYER_PREFIX,
                    hybridOverlayOpacity,
                ),
            );
        }
        isHybrid = filteredOverlayLayers.length > 0;
        if (pmStyle.glyphs) {
            glyphs = pmStyle.glyphs;
        }
    } else if (remoteHybridLabelUrl) {
        if (!offlineOnly || isOfflineAllowedUrl(remoteHybridLabelUrl)) {
            isHybrid = true;
            deferredRemoteOverlayUrl = remoteHybridLabelUrl;
        }
    }

    const bundle: BasemapLayerBundle = {
        mode: 'persistent-swap',
        sources,
        layers,
        backgroundColor: isDark
            ? DEFAULT_DARK_BG_COLOR
            : DEFAULT_LIGHT_BG_COLOR,
        isHybrid,
        attribution,
        maxZoom,
        offlineOnly,
    };
    if (glyphs) {
        bundle.glyphs = glyphs;
    }
    if (sprite) {
        bundle.sprite = sprite;
    }
    if (deferredRemoteOverlayUrl) {
        bundle.remoteStyleUrl = deferredRemoteOverlayUrl;
    }

    return bundle;
}

/**
 * Asynchronous companion to {@link buildPersistentBasemapBundle} that:
 * - For remote `vector-style` sources (`mode: 'full-style'`), fetches,
 *   validates, and normalizes the style JSON via CORS-free
 *   {@link loadRemoteVectorStyle} (reusing the LRU cache and captive-portal
 *   HTML rejection) and populates `bundle.resolvedStyle`.
 * - For hybrid raster sources with a remote `source.hybridLabelStyleUrl`,
 *   hydrates the transparent vector overlay via {@link loadRemoteVectorStyle},
 *   gracefully falling back to the base raster bundle if fetching fails.
 *
 * @param source Active {@link BasemapTileSource} configuration.
 * @param isDark Whether dark mode is active.
 * @param options Optional protocol, PMTiles, hybrid overlay, and requester overrides.
 * @returns Promise resolving to a fully hydrated {@link BasemapLayerBundle}.
 */
export async function resolvePersistentBasemapBundle(
    source: BasemapTileSource,
    isDark: boolean,
    options: PersistentBasemapBundleOptions = {},
): Promise<BasemapLayerBundle> {
    const offlineOnly = Boolean(options.offlineOnly || source.offlineOnly);

    if (source.type === 'vector-style') {
        const bundle = buildPersistentBasemapBundle(source, isDark, options);
        if (bundle.remoteStyleUrl && !offlineOnly) {
            const resolvedStyle = await loadRemoteVectorStyle(
                bundle.remoteStyleUrl,
                options.requester,
                true,
            );
            bundle.resolvedStyle = resolvedStyle;
            bundle.backgroundColor = extractBackgroundColor(
                resolvedStyle.layers,
                isDark,
            );
            if (typeof resolvedStyle.glyphs === 'string') {
                bundle.glyphs = resolvedStyle.glyphs;
            }
            if (resolvedStyle.sprite) {
                bundle.sprite = safeDeepClone(resolvedStyle.sprite);
            }
        }
        return bundle;
    }

    const labelUrl = source.hybridLabelStyleUrl?.trim();

    if (
        source.type !== 'pmtiles' &&
        labelUrl &&
        !offlineOnly &&
        !options.hybridOverlayStyle &&
        !options.hybridOverlayPmtilesUrl
    ) {
        try {
            const loadedOverlay = await loadRemoteVectorStyle(
                labelUrl,
                options.requester,
                !options.requester,
            );
            return buildPersistentBasemapBundle(source, isDark, {
                ...options,
                hybridOverlayStyle: loadedOverlay,
            });
        } catch (err) {
            console.warn(
                'Map View: persistent hybrid vector label overlay unavailable, falling back to base raster.',
                err instanceof Error ? redactUrlQuery(err.message) : err,
            );
        }
    }

    return buildPersistentBasemapBundle(source, isDark, options);
}
