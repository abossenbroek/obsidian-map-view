/**
 * @module offlineProtocol
 *
 * MapLibre GL custom protocol (`mv-offline://`) for zero-Leaflet offline-first
 * raster tile serving, write-through caching via `Obsidian.requestUrl` (with
 * `fetch()` fallback in non-Obsidian browser contexts), strict zero-leak
 * `offlineOnly` firewalling, and abortable concurrent region downloading.
 *
 * @remarks
 * Key behavioral invariants:
 * - **Strict Zero-Leak `offlineOnly` Firewall**: when `config.offlineOnly === true`,
 *   {@link OfflineProtocolManager.handleRequest} serves cached tiles from
 *   {@link OfflineTileStore} and returns a fresh 70-byte 1×1 transparent PNG
 *   ({@link getTransparent1x1PngBuffer}) on cache miss with ZERO outbound network
 *   requests; {@link downloadRegion} hard-throws immediately if `offlineOnly` is set.
 * - **CORS-Free `Obsidian.requestUrl` Tile Hydration**: online fetches default to
 *   Obsidian's native `requestUrl({ url, headers, throw: false })` so cross-origin
 *   tile servers never fail browser CORS checks, falling back to `fetch()` outside
 *   Obsidian. When `cacheAllTiles` is enabled on HTTP `200`, the buffer is cloned
 *   before fire-and-forget persistence because MapLibre transfers the returned
 *   `ArrayBuffer` to its Web Worker.
 * - **API-Key Redaction (`redactUrlQuery`)**: all upstream HTTP error messages
 *   strip query strings (`?[REDACTED]`) so tile-provider API keys never leak to logs.
 * - **Ref-Counted Protocol Lifecycle**: {@link OfflineProtocolManager.acquire} /
 *   {@link OfflineProtocolManager.release} register `maplibregl.addProtocol('mv-offline', ...)`
 *   on `0 -> 1` and remove it on `1 -> 0` so multiple open map panes share one handler cleanly.
 */

import maplibregl from 'maplibre-gl';
import { requestUrl } from 'obsidian';
import {
    DEFAULT_MAX_TILES,
    expandTileUrlTemplate,
    getCanonicalTileKey,
    getSharedOfflineTileStore,
    getTilesInBounds,
    type OfflineTileStore,
    type TileGeoBounds,
} from './tileStore';

/** MapLibre custom protocol scheme name registered via `maplibregl.addProtocol`. */
export const MV_OFFLINE_PROTOCOL_SCHEME = 'mv-offline';

/** URL prefix for MapLibre raster tile templates routed through the offline protocol. */
export const MV_OFFLINE_PROTOCOL_PREFIX = `${MV_OFFLINE_PROTOCOL_SCHEME}://`;

/** Default maximum concurrent upstream tile fetches in {@link downloadRegion}. */
export const DEFAULT_DOWNLOAD_CONCURRENCY = 4;

/**
 * Valid 1x1 transparent RGBA PNG (70 bytes) returned for uncached tiles when
 * `offlineOnly === true` so MapLibre renders cleanly with zero network traffic.
 */
export const TRANSPARENT_1X1_PNG_BYTES = new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
    0x49, 0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00,
    0x0d, 0x49, 0x44, 0x41, 0x54, 0x78, 0xda, 0x63, 0x64, 0xf8, 0xcf, 0x50,
    0x0f, 0x00, 0x03, 0x86, 0x01, 0x80, 0x5a, 0x34, 0x7d, 0x6b, 0x00, 0x00,
    0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82,
]);

/** Pattern restricting opaque offline source keys to URL-safe single segments. */
const SAFE_SOURCE_KEY_RE = /^[a-zA-Z0-9._-]{1,128}$/;

/** Strict non-negative integer token pattern for `{z}`, `{x}`, `{y}` segments. */
const NON_NEG_INT_RE = /^\d+$/;

/**
 * Minimal HTTP binary requester matching `Obsidian.requestUrl` (injectable for tests).
 */
export type OfflineTileRequester = (request: {
    url: string;
    headers?: Record<string, string>;
    throw?: boolean;
}) => Promise<{
    status: number;
    headers?: Record<string, string>;
    arrayBuffer: ArrayBuffer;
}>;

/**
 * Minimal `fetch()`-compatible signature used as fallback outside Obsidian.
 */
export type OfflineFetchFn = (
    input: string,
    init?: { headers?: Record<string, string>; signal?: AbortSignal },
) => Promise<{
    ok: boolean;
    status: number;
    headers?: { get(name: string): string | null };
    arrayBuffer(): Promise<ArrayBuffer>;
}>;

/**
 * Registration configuration for an active raster tile source served via `mv-offline://`.
 */
export interface OfflineTileSourceConfig {
    /** Optional explicit opaque source identifier (auto-derived deterministically when omitted). */
    sourceKey?: string;
    /** Upstream XYZ/TMS raster tile URL template (supporting `{z}`, `{x}`, `{y}`, `{-y}`, `{s}`, `{r}`). */
    urlTemplate: string;
    /** Optional explicit `{s}` subdomain list overriding default derivation. */
    subdomains?: string[];
    /** When `true`, blocks ALL outbound network requests and returns a transparent 1x1 PNG on cache miss. */
    offlineOnly?: boolean;
    /** When `true`, asynchronously persists fetched HTTP 200 tiles into {@link OfflineTileStore}. */
    cacheAllTiles?: boolean;
    /** Optional flag tracking whether cached/uncached overlay highlighting is enabled for this source. */
    highlightOffline?: boolean;
    /** Optional HTTP headers forwarded on upstream tile fetches. */
    headers?: Record<string, string>;
    /** When `true`, expands `{r}` templates to `'@2x'`. */
    retina?: boolean;
}

/**
 * Parsed coordinates and source key extracted from an `mv-offline://<sourceKey>/<z>/<x>/<y>` URL.
 */
export interface ParsedOfflineTileUrl {
    /** Registered opaque source key. */
    sourceKey: string;
    /** Slippy-map zoom level. */
    z: number;
    /** Slippy-map tile column index. */
    x: number;
    /** Slippy-map tile row index. */
    y: number;
}

/**
 * Progress snapshot emitted during {@link downloadRegion}.
 */
export interface RegionDownloadProgress {
    /** Total tiles enumerated in the requested bounds and zoom range. */
    total: number;
    /** Number of tiles processed so far (`downloaded + skipped + failed`). */
    completed: number;
    /** Number of tiles freshly fetched over the network and persisted. */
    downloaded: number;
    /** Number of tiles skipped because they were already present in cache. */
    skipped: number;
    /** Number of tiles that failed to download. */
    failed: number;
    /** Completion percentage in `[0, 100]`. */
    percent: number;
}

/**
 * Final summary returned by {@link downloadRegion}.
 */
export interface RegionDownloadResult extends RegionDownloadProgress {
    /** `true` if the download was cancelled via `abortSignal` before finishing. */
    aborted: boolean;
}

/**
 * Optional settings controlling {@link downloadRegion} behavior.
 */
export interface DownloadRegionOptions {
    /** Maximum concurrent upstream requests (default `4`). */
    concurrency?: number;
    /** Hard cap on enumerated tiles (defaults to {@link DEFAULT_MAX_TILES}). */
    maxTiles?: number;
    /** When `true`, skips tiles already stored in the cache (default `true`). */
    skipExisting?: boolean;
    /** Optional {@link OfflineTileStore} override (defaults to shared store). */
    store?: OfflineTileStore;
    /** Optional requester override matching `Obsidian.requestUrl`. */
    requester?: OfflineTileRequester | null;
    /** Optional `fetch()` override for non-Obsidian test environments. */
    fetchFn?: OfflineFetchFn | null;
}

/**
 * Dependency-injection hooks for constructing an isolated {@link OfflineProtocolManager}.
 */
export interface OfflineProtocolManagerOptions {
    /** Tile store backing cache lookups and write-through persistence. */
    store?: OfflineTileStore;
    /** Optional HTTP requester override (`null` forces `fetchFn` fallback). */
    requester?: OfflineTileRequester | null;
    /** Optional `fetch()` fallback implementation (defaults to `globalThis.fetch`). */
    fetchFn?: OfflineFetchFn | null;
    /** Optional `maplibregl.addProtocol` override for unit tests. */
    addProtocol?: typeof maplibregl.addProtocol;
    /** Optional `maplibregl.removeProtocol` override for unit tests. */
    removeProtocol?: typeof maplibregl.removeProtocol;
}

/**
 * Returns a fresh `ArrayBuffer` copy of the 1x1 transparent PNG so transferring
 * the buffer to a MapLibre Web Worker can never detach the shared byte array.
 *
 * @returns Fresh 70-byte transparent PNG `ArrayBuffer`.
 */
export function getTransparent1x1PngBuffer(): ArrayBuffer {
    const copy = new Uint8Array(TRANSPARENT_1X1_PNG_BYTES.byteLength);
    copy.set(TRANSPARENT_1X1_PNG_BYTES);
    return copy.buffer;
}

/**
 * Redacts query strings from URLs before surfacing them in error messages so
 * tile-provider API keys are never leaked to consoles or logs.
 *
 * @param url Raw tile URL string.
 * @returns URL string with query parameters redacted.
 */
function redactUrlQuery(url: string): string {
    const queryIdx = url.indexOf('?');
    return queryIdx >= 0 ? `${url.slice(0, queryIdx)}?[REDACTED]` : url;
}

/**
 * Throws a DOM-style `AbortError` if `signal` has been aborted.
 *
 * @param signal Optional `AbortSignal` to inspect.
 * @throws When `signal.aborted` is `true`.
 */
function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const err = new Error('Offline tile request aborted');
        err.name = 'AbortError';
        throw err;
    }
}

/**
 * Computes a deterministic, URL-safe opaque `sourceKey` for a raster tile URL
 * template using a sanitized host prefix plus a 32-bit FNV-1a hash.
 *
 * @param urlTemplate Upstream raster tile URL template.
 * @returns Stable source key matching `/^[a-zA-Z0-9._-]{1,128}$/`.
 */
export function deriveOfflineSourceKey(urlTemplate: string): string {
    const normalized = urlTemplate.trim();
    let hash = 0x811c9dc5;
    for (let i = 0; i < normalized.length; i++) {
        hash ^= normalized.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    const hex = hash.toString(16).padStart(8, '0');

    let hostSlug = 'tiles';
    try {
        const sanitized = normalized
            .replace(/\{s\}/gi, 'a')
            .replace(/\{[^}]+\}/g, '0');
        const host = new URL(sanitized).hostname.toLowerCase();
        const cleaned = host.replace(/[^a-z0-9.-]+/g, '-').slice(0, 48);
        if (cleaned) {
            hostSlug = cleaned;
        }
    } catch {
        // Keep generic prefix when template is non-standard.
    }

    return `${hostSlug}-${hex}`;
}

/**
 * Validates an explicit `sourceKey` against traversal, slashes, whitespace, and
 * control characters.
 *
 * @param sourceKey Candidate source identifier.
 * @returns Validated `sourceKey` string.
 * @throws When `sourceKey` is empty or contains unsafe characters.
 */
function validateSourceKey(sourceKey: string): string {
    const trimmed = sourceKey.trim();
    if (
        !trimmed ||
        trimmed === '.' ||
        trimmed === '..' ||
        trimmed.includes('..') ||
        !SAFE_SOURCE_KEY_RE.test(trimmed)
    ) {
        throw new Error(`Invalid mv-offline sourceKey: "${sourceKey}"`);
    }
    return trimmed;
}

/**
 * Builds the MapLibre raster tile URL template `mv-offline://<sourceKey>/{z}/{x}/{y}`.
 *
 * @param sourceKey Registered opaque source key.
 * @returns MapLibre raster source tile template string.
 */
export function buildOfflineTileUrlTemplate(sourceKey: string): string {
    const validKey = validateSourceKey(sourceKey);
    return `${MV_OFFLINE_PROTOCOL_PREFIX}${validKey}/{z}/{x}/{y}`;
}

/**
 * Encodes concrete coordinates into an `mv-offline://<sourceKey>/<z>/<x>/<y>` URL.
 *
 * @param sourceKey Registered opaque source key.
 * @param z Tile zoom level.
 * @param x Tile column index.
 * @param y Tile row index.
 * @returns Concrete `mv-offline://` tile URL.
 */
export function encodeOfflineTileUrl(
    sourceKey: string,
    z: number,
    x: number,
    y: number,
): string {
    const validKey = validateSourceKey(sourceKey);
    return `${MV_OFFLINE_PROTOCOL_PREFIX}${validKey}/${z}/${x}/${y}`;
}

/**
 * Parses and strictly validates an `mv-offline://<sourceKey>/<z>/<x>/<y>` URL.
 *
 * @param url Incoming MapLibre protocol request URL.
 * @returns Parsed `{ sourceKey, z, x, y }` descriptor.
 * @throws When the scheme, segment count, sourceKey, or integer coordinates are invalid.
 */
export function parseOfflineTileUrl(url: string): ParsedOfflineTileUrl {
    if (!url.startsWith(MV_OFFLINE_PROTOCOL_PREFIX)) {
        throw new Error(`Unsupported mv-offline URL: ${url}`);
    }
    const tail = url.slice(MV_OFFLINE_PROTOCOL_PREFIX.length);
    const segments = tail.split('/');
    if (segments.length !== 4) {
        throw new Error(
            `Malformed mv-offline URL (expected <sourceKey>/<z>/<x>/<y>): ${url}`,
        );
    }

    const [rawKey, rawZ, rawX, rawY] = segments;
    let decodedKey: string;
    try {
        decodedKey = decodeURIComponent(rawKey);
    } catch (err: unknown) {
        throw new Error(
            `Malformed percent-encoding in mv-offline URL: ${url}`,
            { cause: err },
        );
    }
    const sourceKey = validateSourceKey(decodedKey);

    if (
        !NON_NEG_INT_RE.test(rawZ) ||
        !NON_NEG_INT_RE.test(rawX) ||
        !NON_NEG_INT_RE.test(rawY)
    ) {
        throw new Error(`Invalid numeric tile coordinates in URL: ${url}`);
    }

    const z = Number.parseInt(rawZ, 10);
    const x = Number.parseInt(rawX, 10);
    const y = Number.parseInt(rawY, 10);

    return { sourceKey, z, x, y };
}

/**
 * Extracts a normalized MIME content type from a response header map or `Headers` object.
 *
 * @param headers Optional plain header dictionary or Fetch `Headers`-like object.
 * @returns Content type string (defaults to `'image/png'`).
 */
function extractContentType(
    headers?:
        | Record<string, string>
        | { get(name: string): string | null }
        | null,
): string {
    if (!headers) {
        return 'image/png';
    }
    if (typeof (headers as { get?: unknown }).get === 'function') {
        const val = (headers as { get(name: string): string | null }).get(
            'content-type',
        );
        return val?.split(';')[0]?.trim() || 'image/png';
    }
    const record = headers as Record<string, string>;
    for (const [k, v] of Object.entries(record)) {
        if (k.toLowerCase() === 'content-type' && typeof v === 'string') {
            return v.split(';')[0]?.trim() || 'image/png';
        }
    }
    return 'image/png';
}

/**
 * Fetches a single upstream raster tile using Obsidian's CORS-free `requestUrl`
 * when available, falling back to `fetch()` in non-Obsidian browser contexts.
 *
 * @param fetchUrl Concrete HTTP(S) tile URL.
 * @param headers Optional HTTP headers to include.
 * @param abortSignal Optional `AbortSignal` for cancellation.
 * @param requesterOverride Optional requester override (`null` forces `fetchFn`).
 * @param fetchOverride Optional `fetch()` implementation override.
 * @returns Promise resolving to HTTP status, `ArrayBuffer` payload, and MIME content type.
 * @throws When neither `requestUrl` nor `fetch` is available or the request aborts/fails.
 */
async function fetchTileBytes(
    fetchUrl: string,
    headers: Record<string, string> | undefined,
    abortSignal: AbortSignal | undefined,
    requesterOverride?: OfflineTileRequester | null,
    fetchOverride?: OfflineFetchFn | null,
): Promise<{ status: number; arrayBuffer: ArrayBuffer; contentType: string }> {
    throwIfAborted(abortSignal);

    const effectiveRequester: OfflineTileRequester | null =
        requesterOverride !== undefined
            ? requesterOverride
            : typeof requestUrl === 'function'
              ? requestUrl
              : null;

    if (effectiveRequester) {
        const response = await effectiveRequester({
            url: fetchUrl,
            headers,
            throw: false,
        });
        throwIfAborted(abortSignal);
        return {
            status: response.status,
            arrayBuffer: response.arrayBuffer,
            contentType: extractContentType(response.headers),
        };
    }

    const effectiveFetch: OfflineFetchFn | null =
        fetchOverride !== undefined
            ? fetchOverride
            : typeof window !== 'undefined' &&
                typeof window.fetch === 'function'
              ? (window.fetch.bind(window) as OfflineFetchFn)
              : null;

    if (!effectiveFetch) {
        throw new Error(
            'No HTTP client available (neither Obsidian requestUrl nor fetch).',
        );
    }

    const res = await effectiveFetch(fetchUrl, {
        headers,
        signal: abortSignal,
    });
    throwIfAborted(abortSignal);
    const arrayBuffer = await res.arrayBuffer();
    throwIfAborted(abortSignal);
    return {
        status: res.status,
        arrayBuffer,
        contentType: extractContentType(res.headers),
    };
}

/**
 * Ref-counted manager owning the `mv-offline://` MapLibre GL custom protocol
 * handler and its registry of active raster tile source templates.
 */
export class OfflineProtocolManager {
    private readonly storeOverride?: OfflineTileStore;
    private readonly requesterOverride?: OfflineTileRequester | null;
    private readonly fetchOverride?: OfflineFetchFn | null;
    private readonly addProtocolFn?: typeof maplibregl.addProtocol;
    private readonly removeProtocolFn?: typeof maplibregl.removeProtocol;
    private readonly sources = new Map<string, OfflineTileSourceConfig>();
    private refCount = 0;
    private protocolRegistered = false;

    /**
     * Creates an `OfflineProtocolManager` with optional dependency injection hooks.
     *
     * @param options Optional tile store, HTTP requester, and MapLibre protocol overrides.
     */
    constructor(options: OfflineProtocolManagerOptions = {}) {
        this.storeOverride = options.store;
        this.requesterOverride = options.requester;
        this.fetchOverride = options.fetchFn;
        this.addProtocolFn = options.addProtocol;
        this.removeProtocolFn = options.removeProtocol;
    }

    /**
     * Returns the current reference count of active `mv-offline://` consumers.
     *
     * @returns Non-negative integer reference count.
     */
    getRefCount(): number {
        return this.refCount;
    }

    /**
     * Reports whether the `mv-offline://` protocol is currently registered with MapLibre.
     *
     * @returns `true` if registered; `false` otherwise.
     */
    isRegistered(): boolean {
        return this.protocolRegistered;
    }

    /**
     * Acquires a ref-counted lease on the `mv-offline://` MapLibre protocol,
     * calling `maplibregl.addProtocol('mv-offline', ...)` idempotently on `0 -> 1`.
     *
     * @returns New active reference count.
     */
    acquire(): number {
        this.refCount++;
        if (!this.protocolRegistered) {
            const register =
                this.addProtocolFn ??
                ((
                    scheme: string,
                    fn: Parameters<typeof maplibregl.addProtocol>[1],
                ) => maplibregl.addProtocol(scheme, fn));
            register(MV_OFFLINE_PROTOCOL_SCHEME, (params, abortController) =>
                this.handleRequest(params, abortController),
            );
            this.protocolRegistered = true;
        }
        return this.refCount;
    }

    /**
     * Releases one ref-counted lease on the `mv-offline://` protocol, calling
     * `maplibregl.removeProtocol('mv-offline')` when the last consumer releases.
     *
     * @returns Remaining active reference count.
     */
    release(): number {
        if (this.refCount > 0) {
            this.refCount--;
        }
        if (this.refCount === 0 && this.protocolRegistered) {
            this.unregisterProtocolNow();
        }
        return this.refCount;
    }

    /**
     * Registers or updates a raster tile source template on this protocol
     * manager and returns its canonical `sourceKey` and MapLibre tile URL template.
     *
     * @param config Raster source template and offline/caching options.
     * @returns Object containing `{ sourceKey, tileUrlTemplate }`.
     */
    registerSource(config: OfflineTileSourceConfig): {
        sourceKey: string;
        tileUrlTemplate: string;
    } {
        const sourceKey = config.sourceKey
            ? validateSourceKey(config.sourceKey)
            : deriveOfflineSourceKey(config.urlTemplate);
        this.sources.set(sourceKey, {
            ...config,
            sourceKey,
        });
        return {
            sourceKey,
            tileUrlTemplate: buildOfflineTileUrlTemplate(sourceKey),
        };
    }

    /**
     * Removes a previously registered raster source configuration by `sourceKey`.
     *
     * @param sourceKey Opaque source key to remove.
     */
    unregisterSource(sourceKey: string): void {
        this.sources.delete(sourceKey);
    }

    /**
     * Retrieves the registered {@link OfflineTileSourceConfig} for `sourceKey`.
     *
     * @param sourceKey Opaque source key to look up.
     * @returns Source configuration or `undefined` if not registered.
     */
    getSource(sourceKey: string): OfflineTileSourceConfig | undefined {
        return this.sources.get(sourceKey);
    }

    /**
     * Handles an incoming MapLibre `mv-offline://<sourceKey>/<z>/<x>/<y>` request.
     *
     * @remarks
     * Resolution pipeline (checking `abortController.signal` at every async boundary):
     * 1. Parses and strictly validates `<sourceKey>/<z>/<x>/<y>` (rejecting path traversal
     *    or non-integer coordinates) and looks up the registered source config.
     * 2. Computes the subdomain-invariant canonical key ({@link getCanonicalTileKey}) and
     *    serves cached bytes directly from {@link OfflineTileStore} (including legacy
     *    `leaflet.offline` read-through migration) with zero network traffic.
     * 3. **Zero-Leak `offlineOnly` Firewall**: if `config.offlineOnly === true` and the
     *    tile is uncached, immediately returns a fresh 70-byte 1×1 transparent PNG
     *    (`getTransparent1x1PngBuffer()`, cloned so worker transfer never detaches the
     *    module template) without touching the network.
     * 4. Otherwise fetches via CORS-free `Obsidian.requestUrl` (or `fetch()` fallback).
     *    Non-2xx responses throw with query strings stripped via `redactUrlQuery()`.
     *    On HTTP `200` with `cacheAllTiles === true`, clones the `ArrayBuffer` before
     *    asynchronously persisting it (MapLibre transfers the returned buffer to its worker).
     *
     * @param params MapLibre `RequestParameters` carrying the `mv-offline://` URL.
     * @param abortController Abort controller cancelled by MapLibre if the tile is evicted.
     * @returns Promise resolving to `{ data: ArrayBuffer }`.
     * @throws When the URL is invalid, the source key is unregistered, the request aborts, or upstream fetch fails.
     */
    async handleRequest(
        params: { url: string },
        abortController: AbortController,
    ): Promise<{ data: ArrayBuffer }> {
        throwIfAborted(abortController.signal);
        const { sourceKey, z, x, y } = parseOfflineTileUrl(params.url);
        const config = this.sources.get(sourceKey);
        if (!config) {
            throw new Error(
                `Unregistered mv-offline tile sourceKey: "${sourceKey}"`,
            );
        }

        const store = this.storeOverride ?? getSharedOfflineTileStore();
        const canonicalKey = getCanonicalTileKey(
            config.urlTemplate,
            z,
            x,
            y,
            config.subdomains,
            config.retina,
        );

        const cached = await store.getTile(canonicalKey);
        throwIfAborted(abortController.signal);
        if (cached) {
            return { data: cached };
        }

        if (config.offlineOnly) {
            return { data: getTransparent1x1PngBuffer() };
        }

        const fetchUrl = expandTileUrlTemplate(
            config.urlTemplate,
            z,
            x,
            y,
            config.subdomains,
            config.retina,
        );

        const response = await fetchTileBytes(
            fetchUrl,
            config.headers,
            abortController.signal,
            this.requesterOverride,
            this.fetchOverride,
        );

        if (response.status < 200 || response.status >= 300) {
            throw new Error(
                `Failed to fetch raster tile (${response.status}): ${redactUrlQuery(fetchUrl)}`,
            );
        }

        if (
            config.cacheAllTiles &&
            response.status === 200 &&
            response.arrayBuffer.byteLength > 0
        ) {
            // Clone before returning because MapLibre transfers the returned ArrayBuffer to its worker.
            const toPersist = response.arrayBuffer.slice(0);
            void store
                .putTile({
                    key: canonicalKey,
                    url: fetchUrl,
                    blob: toPersist,
                    contentType: response.contentType,
                    cachedAt: Date.now(),
                    sourceId: config.urlTemplate,
                    z,
                    x,
                    y,
                    sizeBytes: toPersist.byteLength,
                })
                .catch(() => {
                    // Best-effort cache write; never fail tile rendering on quota/IDB error.
                });
        }

        return { data: response.arrayBuffer };
    }

    /**
     * Forcefully unregisters `mv-offline://`, resets the reference count to `0`,
     * and clears all registered sources (used on plugin unload and test teardown).
     */
    dispose(): void {
        this.refCount = 0;
        this.sources.clear();
        if (this.protocolRegistered) {
            this.unregisterProtocolNow();
        }
    }

    private unregisterProtocolNow(): void {
        const unregister =
            this.removeProtocolFn ??
            ((scheme: string) => maplibregl.removeProtocol(scheme));
        try {
            unregister(MV_OFFLINE_PROTOCOL_SCHEME);
        } catch {
            // Ignore if already removed.
        }
        this.protocolRegistered = false;
    }
}

const sharedOfflineProtocolManager = new OfflineProtocolManager();

/**
 * Acquires a ref-counted lease on the singleton `mv-offline://` MapLibre protocol.
 *
 * @returns New active reference count.
 */
export function acquireOfflineProtocol(): number {
    return sharedOfflineProtocolManager.acquire();
}

/**
 * Releases one ref-counted lease on the singleton `mv-offline://` MapLibre protocol.
 *
 * @returns Remaining active reference count.
 */
export function releaseOfflineProtocol(): number {
    return sharedOfflineProtocolManager.release();
}

/**
 * Returns the active reference count for the singleton `mv-offline://` protocol.
 *
 * @returns Current reference count.
 */
export function getOfflineProtocolRefCount(): number {
    return sharedOfflineProtocolManager.getRefCount();
}

/**
 * Registers or updates a raster tile source template on the singleton
 * `mv-offline://` protocol manager and returns its `sourceKey` and MapLibre
 * tile URL template (`mv-offline://<sourceKey>/{z}/{x}/{y}`).
 *
 * @param config Raster source configuration.
 * @returns Object containing `{ sourceKey, tileUrlTemplate }`.
 */
export function registerOfflineTileSource(config: OfflineTileSourceConfig): {
    sourceKey: string;
    tileUrlTemplate: string;
} {
    return sharedOfflineProtocolManager.registerSource(config);
}

/**
 * Unregisters a raster source template from the singleton `mv-offline://` manager.
 *
 * @param sourceKey Opaque source key previously returned by {@link registerOfflineTileSource}.
 */
export function unregisterOfflineTileSource(sourceKey: string): void {
    sharedOfflineProtocolManager.unregisterSource(sourceKey);
}

/**
 * Forcefully disposes the singleton `mv-offline://` protocol registration and
 * clears all registered tile sources.
 */
export function disposeOfflineProtocol(): void {
    sharedOfflineProtocolManager.dispose();
}

/**
 * Downloads and caches all raster tiles for `source` intersecting `bounds`
 * across `[minZoom, maxZoom]` using a bounded concurrency pool (default `4`),
 * emitting progress callbacks after each tile and stopping cleanly on `abortSignal`.
 *
 * Refuses outbound downloads immediately when `source.offlineOnly` is `true`.
 *
 * @param source Raster tile source template and fetch options.
 * @param bounds Geographic bounding box in WGS84 degrees.
 * @param minZoom Lower inclusive zoom level.
 * @param maxZoom Upper inclusive zoom level.
 * @param onProgress Optional callback invoked after each tile completes.
 * @param abortSignal Optional `AbortSignal` to cancel the download batch cleanly.
 * @param options Optional concurrency, tile cap, store, and requester overrides.
 * @returns Promise resolving to a {@link RegionDownloadResult} summary.
 * @throws When `source.offlineOnly` is `true`.
 */
export async function downloadRegion(
    source: OfflineTileSourceConfig,
    bounds: TileGeoBounds,
    minZoom: number,
    maxZoom: number,
    onProgress?: (progress: RegionDownloadProgress) => void,
    abortSignal?: AbortSignal,
    options: DownloadRegionOptions = {},
): Promise<RegionDownloadResult> {
    if (source.offlineOnly) {
        throw new Error(
            '[Map View Offline Guard] Cannot download tiles while offlineOnly is enabled.',
        );
    }

    const tiles = getTilesInBounds(
        bounds,
        minZoom,
        maxZoom,
        options.maxTiles ?? DEFAULT_MAX_TILES,
    );
    const total = tiles.length;
    if (total === 0) {
        const empty: RegionDownloadResult = {
            total: 0,
            completed: 0,
            downloaded: 0,
            skipped: 0,
            failed: 0,
            percent: 100,
            aborted: Boolean(abortSignal?.aborted),
        };
        onProgress?.(empty);
        return empty;
    }

    const store = options.store ?? getSharedOfflineTileStore();
    const skipExisting = options.skipExisting ?? true;
    const concurrency = Math.max(
        1,
        Math.floor(options.concurrency ?? DEFAULT_DOWNLOAD_CONCURRENCY),
    );

    let nextIndex = 0;
    let completed = 0;
    let downloaded = 0;
    let skipped = 0;
    let failed = 0;
    let aborted = false;

    const emitProgress = () => {
        onProgress?.({
            total,
            completed,
            downloaded,
            skipped,
            failed,
            percent: total > 0 ? (completed / total) * 100 : 100,
        });
    };

    const worker = async () => {
        while (true) {
            if (abortSignal?.aborted) {
                aborted = true;
                return;
            }
            const idx = nextIndex++;
            if (idx >= total) {
                return;
            }
            const tile = tiles[idx];
            const canonicalKey = getCanonicalTileKey(
                source.urlTemplate,
                tile.z,
                tile.x,
                tile.y,
                source.subdomains,
                source.retina,
            );

            try {
                if (skipExisting && (await store.hasTile(canonicalKey))) {
                    skipped++;
                    completed++;
                    emitProgress();
                    continue;
                }
                if (abortSignal?.aborted) {
                    aborted = true;
                    return;
                }

                const fetchUrl = expandTileUrlTemplate(
                    source.urlTemplate,
                    tile.z,
                    tile.x,
                    tile.y,
                    source.subdomains,
                    source.retina,
                );
                const res = await fetchTileBytes(
                    fetchUrl,
                    source.headers,
                    abortSignal,
                    options.requester,
                    options.fetchFn,
                );
                if (abortSignal?.aborted) {
                    aborted = true;
                    return;
                }
                if (
                    res.status >= 200 &&
                    res.status < 300 &&
                    res.arrayBuffer.byteLength > 0
                ) {
                    await store.putTile({
                        key: canonicalKey,
                        url: fetchUrl,
                        blob: res.arrayBuffer,
                        contentType: res.contentType,
                        cachedAt: Date.now(),
                        sourceId: source.urlTemplate,
                        z: tile.z,
                        x: tile.x,
                        y: tile.y,
                        sizeBytes: res.arrayBuffer.byteLength,
                    });
                    downloaded++;
                } else {
                    failed++;
                }
                completed++;
                emitProgress();
            } catch (err: unknown) {
                const isAbort =
                    abortSignal?.aborted ||
                    (typeof err === 'object' &&
                        err !== null &&
                        (err as { name?: unknown }).name === 'AbortError');
                if (isAbort) {
                    aborted = true;
                    return;
                }
                failed++;
                completed++;
                emitProgress();
            }
        }
    };

    const workerCount = Math.min(concurrency, total);
    const workers: Promise<void>[] = [];
    for (let i = 0; i < workerCount; i++) {
        workers.push(worker());
    }
    await Promise.all(workers);

    return {
        total,
        completed,
        downloaded,
        skipped,
        failed,
        percent: total > 0 ? (completed / total) * 100 : 100,
        aborted: aborted || Boolean(abortSignal?.aborted),
    };
}
