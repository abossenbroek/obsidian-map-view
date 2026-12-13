/**
 * @module tileStore
 *
 * Pure, zero-Leaflet slippy-map XYZ/TMS tile math and native IndexedDB offline
 * raster tile storage (`mv-offline-tiles`) with seamless read-through migration
 * fallback from legacy `leaflet.offline` (`tileStore`) caches and an optional
 * in-memory adapter for environments where IndexedDB is unavailable.
 *
 * @remarks
 * Key behavioral invariants:
 * - **Legacy `leaflet.offline` IDB Read-Through Migration**: on primary cache miss
 *   in `mv-offline-tiles` (`tiles` store), {@link OfflineTileStore.getTile} checks
 *   whether `leaflet.offline` exists (via `indexedDB.databases()` where supported to
 *   avoid creating empty ghost DBs), reads legacy `Blob`/`ArrayBuffer` tiles from
 *   `tileStore`, returns the bytes immediately, and asynchronously migrates a cloned
 *   copy into `mv-offline-tiles` without blocking tile rendering.
 * - **Subdomain-Invariant Canonical Keys**: {@link getCanonicalTileKey} pins `{s}` to
 *   `subdomains[0]` so lookups survive subdomain rotation and stay 100% key-compatible
 *   with pre-v7 `leaflet.offline` entries.
 * - **Worker-Transfer Safety & Graceful Fallback**: every read/write clones its
 *   `ArrayBuffer` so transferring tile bytes to MapLibre Web Workers never detaches
 *   in-memory records, and blocked/missing IndexedDB falls back seamlessly to an
 *   in-memory `Map` without throwing.
 */

/** Maximum Web Mercator latitude (degrees) for slippy-map projection clamping. */
export const MAX_MERCATOR_LAT = 85.05112878;

/** Maximum slippy-map zoom level supported without floating-point precision loss. */
export const MAX_TILE_ZOOM = 24;

/** Default hard cap on tiles enumerated by {@link getTilesInBounds} to prevent OOM. */
export const DEFAULT_MAX_TILES = 10_000;

/** Primary IndexedDB database name for v7+ offline raster tile storage. */
export const OFFLINE_TILE_DB_NAME = 'mv-offline-tiles';

/** Primary IndexedDB object store name holding {@link OfflineTileRecord} entries. */
export const OFFLINE_TILE_STORE_NAME = 'tiles';

/** Legacy `leaflet.offline` IndexedDB database name checked on read-through miss. */
export const LEGACY_LEAFLET_OFFLINE_DB_NAME = 'leaflet.offline';

/** Legacy `leaflet.offline` IndexedDB object store name. */
export const LEGACY_LEAFLET_OFFLINE_STORE_NAME = 'tileStore';

/**
 * Slippy-map integer tile column and row coordinates at a specific zoom level.
 */
export interface TileXY {
    /** Tile column index in `[0, 2^z - 1]`. */
    x: number;
    /** Tile row index in `[0, 2^z - 1]` (XYZ top-to-bottom origin). */
    y: number;
}

/**
 * Slippy-map tile coordinate triple `(z, x, y)`.
 */
export interface TileCoord extends TileXY {
    /** Integer zoom level (`>= 0`). */
    z: number;
}

/**
 * Geographic bounding box in WGS84 decimal degrees.
 */
export interface TileGeoBounds {
    /** Northern latitude bound in degrees (`[-90, 90]`). */
    north: number;
    /** Southern latitude bound in degrees (`[-90, 90]`). */
    south: number;
    /** Eastern longitude bound in degrees (`[-180, 180]`, or unwrapped `> 180`). */
    east: number;
    /** Western longitude bound in degrees (`[-180, 180]`). */
    west: number;
}

/**
 * Persisted raster tile record stored in the `mv-offline-tiles` IndexedDB store.
 */
export interface OfflineTileRecord {
    /** Canonical storage key (typically canonical URL with primary subdomain). */
    key: string;
    /** Concrete tile URL fetched from the upstream tile server. */
    url: string;
    /** Raw encoded raster tile bytes (PNG, JPEG, WebP, etc.). */
    blob: ArrayBuffer;
    /** MIME content type of `blob` (e.g. `'image/png'`). */
    contentType: string;
    /** Unix timestamp in milliseconds when the tile was cached. */
    cachedAt: number;
    /** Logical source identifier (typically the tile URL template or source key). */
    sourceId: string;
    /** Tile zoom level. */
    z: number;
    /** Tile column index. */
    x: number;
    /** Tile row index. */
    y: number;
    /** Byte size of `blob`. */
    sizeBytes: number;
}

/**
 * Aggregated storage metrics returned by {@link OfflineTileStore.getStorageStats}.
 */
export interface OfflineStorageStats {
    /** Total number of cached tiles across all sources. */
    count: number;
    /** Total bytes stored across all cached tiles. */
    totalBytes: number;
    /** Per-source tile counts and byte totals keyed by `sourceId`. */
    bySource: Record<string, { count: number; bytes: number }>;
}

/**
 * Configuration options for constructing an {@link OfflineTileStore}.
 */
export interface OfflineTileStoreOptions {
    /** Primary IndexedDB database name (defaults to `'mv-offline-tiles'`). */
    dbName?: string;
    /** Legacy `leaflet.offline` database name checked on read-through misses (defaults to `'leaflet.offline'`). */
    legacyDbName?: string;
    /** Optional `IDBFactory` override (pass `null` to force in-memory fallback in tests). */
    idbFactory?: IDBFactory | null;
    /** Optional in-memory backing map (`key -> ArrayBuffer`) used when IndexedDB is unavailable. */
    memoryFallbackMap?: Map<string, ArrayBuffer>;
    /** Whether to check the legacy `leaflet.offline` database on primary cache misses (default `true`). */
    enableLegacyFallback?: boolean;
}

/**
 * Internal shape of a legacy `leaflet.offline` record in `'tileStore'`.
 */
interface LegacyLeafletTileRecord {
    key?: string;
    url?: string;
    urlTemplate?: string;
    x?: number;
    y?: number;
    z?: number;
    createdAt?: number;
    blob?: Blob | ArrayBuffer | ArrayBufferView;
}

/**
 * Derives default `{s}` subdomains for a raster tile URL template without
 * importing Leaflet or plugin settings.
 *
 * Matches Google `mt{s}` (`['0', '1', '2', '3']`), Google hosts without `mt`
 * (`['mt0', 'mt1', 'mt2', 'mt3']`), and falls back to `['a', 'b', 'c']`.
 *
 * @param urlTemplate Raster tile URL template.
 * @returns Non-empty array of subdomain tokens.
 */
export function resolveDefaultTileSubdomains(urlTemplate: string): string[] {
    try {
        const sanitized = urlTemplate
            .replace(/\{s\}/gi, '__sub__')
            .replace(/\{[^}]+\}/g, '0');
        const hostname = new URL(sanitized).hostname.toLowerCase();
        if (hostname.includes('mt__sub__')) {
            return ['0', '1', '2', '3'];
        }
        if (
            hostname === 'google.com' ||
            hostname.endsWith('.google.com') ||
            hostname === 'googleapis.com' ||
            hostname.endsWith('.googleapis.com')
        ) {
            return ['mt0', 'mt1', 'mt2', 'mt3'];
        }
    } catch {
        // Fall back to standard OSM-style subdomains for non-standard templates.
    }
    return ['a', 'b', 'c'];
}

/**
 * Converts a WGS84 `(lat, lng)` coordinate to Web Mercator slippy-map XYZ tile
 * coordinates `(x, y)` at integer zoom level `z`.
 *
 * Latitude is clamped to the Web Mercator domain `[-85.05112878, 85.05112878]`,
 * `x` is wrapped modulo `2^z`, and `y` is clamped to `[0, 2^z - 1]`.
 *
 * @param lat Latitude in decimal degrees.
 * @param lng Longitude in decimal degrees.
 * @param z Zoom level (floored and clamped to `[0, 24]`).
 * @returns Slippy-map `{ x, y }` tile indices.
 */
export function latLngToTileXY(lat: number, lng: number, z: number): TileXY {
    const zoom = Math.max(
        0,
        Math.min(MAX_TILE_ZOOM, Number.isFinite(z) ? Math.floor(z) : 0),
    );
    const n = Math.pow(2, zoom);

    const safeLat = Number.isFinite(lat) ? lat : 0;
    const safeLng = Number.isFinite(lng) ? lng : 0;
    const clampedLat = Math.max(
        -MAX_MERCATOR_LAT,
        Math.min(MAX_MERCATOR_LAT, safeLat),
    );
    const latRad = (clampedLat * Math.PI) / 180;

    const rawX = Math.floor(((safeLng + 180) / 360) * n);
    const x = ((rawX % n) + n) % n;

    const mercN = Math.log(Math.tan(latRad) + 1 / Math.cos(latRad));
    const rawY = Math.floor(((1 - mercN / Math.PI) / 2) * n);
    const y = Math.max(0, Math.min(n - 1, rawY));

    return { x, y };
}

/**
 * Converts a slippy-map tile `(z, x, y)` back into its WGS84 geographic bounding box.
 *
 * @param z Zoom level.
 * @param x Tile column index.
 * @param y Tile row index (XYZ origin).
 * @returns WGS84 `{ north, south, east, west }` bounding box for the tile.
 */
export function tileXYToBounds(z: number, x: number, y: number): TileGeoBounds {
    const zoom = Math.max(
        0,
        Math.min(MAX_TILE_ZOOM, Number.isFinite(z) ? Math.floor(z) : 0),
    );
    const n = Math.pow(2, zoom);
    const west = (x / n) * 360 - 180;
    const east = ((x + 1) / n) * 360 - 180;
    const northRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * y) / n)));
    const southRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (y + 1)) / n)));
    return {
        north: (northRad * 180) / Math.PI,
        south: (southRad * 180) / Math.PI,
        east,
        west,
    };
}

/**
 * Enumerates all Web Mercator slippy-map XYZ tiles intersecting `bounds` across
 * `[minZoom, maxZoom]` inclusive, stopping cleanly at `maxTiles` so massive
 * high-zoom regions cannot exhaust memory.
 *
 * Latitudes are clamped to `±85.05112878`, inverted north/south inputs are
 * normalized, antimeridian spans (`west > east` or `east > 180`) wrap `x`
 * cleanly modulo `2^z`, and full-globe spans (`>= 360°`) cover `[0, 2^z - 1]`
 * without duplicating columns.
 *
 * @param bounds Geographic bounding box in WGS84 degrees.
 * @param minZoom Lower inclusive zoom level.
 * @param maxZoom Upper inclusive zoom level.
 * @param maxTiles Hard cap on returned tiles (defaults to {@link DEFAULT_MAX_TILES}).
 * @returns Ordered array of `{ z, x, y }` tile coordinates.
 */
export function getTilesInBounds(
    bounds: TileGeoBounds,
    minZoom: number,
    maxZoom: number,
    maxTiles: number = DEFAULT_MAX_TILES,
): TileCoord[] {
    const cap = Number.isFinite(maxTiles)
        ? Math.max(0, Math.floor(maxTiles))
        : DEFAULT_MAX_TILES;
    if (cap === 0) {
        return [];
    }

    const zStart = Math.max(
        0,
        Math.min(
            MAX_TILE_ZOOM,
            Number.isFinite(minZoom) ? Math.floor(minZoom) : 0,
        ),
    );
    const zEnd = Math.max(
        0,
        Math.min(
            MAX_TILE_ZOOM,
            Number.isFinite(maxZoom) ? Math.floor(maxZoom) : 0,
        ),
    );
    if (zStart > zEnd) {
        return [];
    }

    const north = Math.max(
        -MAX_MERCATOR_LAT,
        Math.min(MAX_MERCATOR_LAT, Math.max(bounds.north, bounds.south)),
    );
    const south = Math.max(
        -MAX_MERCATOR_LAT,
        Math.min(MAX_MERCATOR_LAT, Math.min(bounds.north, bounds.south)),
    );

    const west = Number.isFinite(bounds.west) ? bounds.west : -180;
    const east = Number.isFinite(bounds.east) ? bounds.east : 180;
    const span = east >= west ? east - west : east + 360 - west;
    const isFullWorldLon = span >= 360;

    const tiles: TileCoord[] = [];

    for (let z = zStart; z <= zEnd; z++) {
        const n = Math.pow(2, z);
        const topLeft = latLngToTileXY(north, west, z);
        const bottomRight = latLngToTileXY(south, west, z);
        const minY = Math.min(topLeft.y, bottomRight.y);
        const maxY = Math.max(topLeft.y, bottomRight.y);

        let xColumns: number[];
        if (isFullWorldLon) {
            xColumns = [];
            for (let x = 0; x < n && x < cap; x++) {
                xColumns.push(x);
            }
        } else {
            const effectiveEast =
                east >= west
                    ? east === 180 && west < 180
                        ? 180 - 1e-12
                        : east
                    : east + 360;
            const rawMinX = Math.floor(((west + 180) / 360) * n);
            const rawMaxX = Math.floor(((effectiveEast + 180) / 360) * n);
            const colCount = Math.min(n, Math.max(1, rawMaxX - rawMinX + 1));
            xColumns = [];
            for (let offset = 0; offset < colCount; offset++) {
                const wrappedX = (((rawMinX + offset) % n) + n) % n;
                xColumns.push(wrappedX);
            }
        }

        for (let y = minY; y <= maxY; y++) {
            for (let i = 0; i < xColumns.length; i++) {
                tiles.push({ z, x: xColumns[i], y });
                if (tiles.length >= cap) {
                    return tiles;
                }
            }
        }
    }

    return tiles;
}

/**
 * Expands a raster tile URL template containing `{z}`, `{x}`, `{y}`, `{-y}`
 * (TMS vertical flip), `{s}` (subdomain), and `{r}` (retina suffix) tokens into
 * a concrete tile URL.
 *
 * When `subdomains` is omitted, derives defaults via
 * {@link resolveDefaultTileSubdomains}. Rotates across subdomains deterministically
 * using `Math.abs(x + y) % subdomains.length`.
 *
 * @param urlTemplate Raster tile URL template.
 * @param z Tile zoom level.
 * @param x Tile column index.
 * @param y Tile row index (XYZ origin).
 * @param subdomains Optional list of `{s}` subdomain tokens.
 * @param retina When `true`, expands `{r}` to `'@2x'`; otherwise `''`.
 * @returns Expanded tile URL string.
 */
export function expandTileUrlTemplate(
    urlTemplate: string,
    z: number,
    x: number,
    y: number,
    subdomains?: string[],
    retina: boolean = false,
): string {
    const subs =
        subdomains && subdomains.length > 0
            ? subdomains
            : resolveDefaultTileSubdomains(urlTemplate);
    const subIdx =
        ((Math.abs(x + y) % subs.length) + subs.length) % subs.length;
    const chosenSubdomain = subs[subIdx] ?? 'a';
    const tmsY = Math.pow(2, z) - 1 - y;
    const retinaSuffix = retina ? '@2x' : '';

    return urlTemplate
        .replace(/\{z\}/gi, String(z))
        .replace(/\{x\}/gi, String(x))
        .replace(/\{-y\}/gi, String(tmsY))
        .replace(/\{y\}/gi, String(y))
        .replace(/\{s\}/gi, chosenSubdomain)
        .replace(/\{r\}/gi, retinaSuffix);
}

/**
 * Computes the canonical storage key for a tile at `(z, x, y)`, always pinning
 * `{s}` to the primary subdomain (`subdomains[0]`) so cached lookups are
 * invariant to subdomain rotation and remain 100% key-compatible with legacy
 * `leaflet.offline` caches.
 *
 * @param urlTemplate Raster tile URL template.
 * @param z Tile zoom level.
 * @param x Tile column index.
 * @param y Tile row index (XYZ origin).
 * @param subdomains Optional list of `{s}` subdomain tokens.
 * @param retina When `true`, expands `{r}` to `'@2x'`; otherwise `''`.
 * @returns Canonical storage key URL string.
 */
export function getCanonicalTileKey(
    urlTemplate: string,
    z: number,
    x: number,
    y: number,
    subdomains?: string[],
    retina: boolean = false,
): string {
    const subs =
        subdomains && subdomains.length > 0
            ? subdomains
            : resolveDefaultTileSubdomains(urlTemplate);
    return expandTileUrlTemplate(urlTemplate, z, x, y, [subs[0]], retina);
}

/**
 * Extracts a fresh `ArrayBuffer` from a `Blob`, `ArrayBuffer`, or `ArrayBufferView`
 * payload stored in IndexedDB (handling both modern v7 `ArrayBuffer` records and
 * legacy `leaflet.offline` `Blob` records).
 *
 * @param payload Stored binary payload from IndexedDB.
 * @returns Promise resolving to a copied `ArrayBuffer`, or `null` if unsupported.
 */
async function payloadToArrayBuffer(
    payload: unknown,
): Promise<ArrayBuffer | null> {
    if (!payload) {
        return null;
    }
    if (payload instanceof ArrayBuffer) {
        return payload.slice(0);
    }
    if (ArrayBuffer.isView(payload)) {
        const view = new Uint8Array(
            payload.buffer,
            payload.byteOffset,
            payload.byteLength,
        );
        const copy = new Uint8Array(view.byteLength);
        copy.set(view);
        return copy.buffer;
    }
    if (
        typeof Blob !== 'undefined' &&
        payload instanceof Blob &&
        typeof payload.arrayBuffer === 'function'
    ) {
        return payload.arrayBuffer();
    }
    if (
        typeof payload === 'object' &&
        'arrayBuffer' in payload &&
        typeof (payload as { arrayBuffer?: unknown }).arrayBuffer === 'function'
    ) {
        const result = await (
            payload as { arrayBuffer(): Promise<ArrayBuffer> }
        ).arrayBuffer();
        return result instanceof ArrayBuffer ? result : null;
    }
    return null;
}

/**
 * Wraps an IndexedDB `IDBRequest` into a standard `Promise`.
 *
 * @param request Pending `IDBRequest`.
 * @returns Promise resolving with `request.result` or rejecting with `request.error`.
 */
function idbRequestToPromise<T>(request: IDBRequest<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () =>
            reject(request.error ?? new Error('IndexedDB request failed'));
    });
}

/**
 * Waits for an IndexedDB `IDBTransaction` to complete cleanly.
 *
 * @param tx Active `IDBTransaction`.
 * @returns Promise resolving on `oncomplete` or rejecting on `onerror`/`onabort`.
 */
function waitForTransaction(tx: IDBTransaction): Promise<void> {
    return new Promise<void>((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () =>
            reject(tx.error ?? new Error('IndexedDB transaction error'));
        tx.onabort = () =>
            reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
}

/**
 * Native IndexedDB offline tile store (`mv-offline-tiles`) with:
 * - Zero Leaflet dependencies.
 * - Automatic read-through migration fallback from legacy `leaflet.offline`
 *   (`tileStore`) databases so existing user caches survive v7 upgrade.
 * - Graceful in-memory fallback when IndexedDB is unavailable (JSDOM, private
 *   browsing mode, or explicit test injection).
 */
export class OfflineTileStore {
    private readonly dbName: string;
    private readonly legacyDbName: string;
    private readonly idbFactory: IDBFactory | null;
    private readonly enableLegacyFallback: boolean;
    private readonly memoryFallbackMap: Map<string, ArrayBuffer>;
    private readonly memoryRecords = new Map<string, OfflineTileRecord>();
    private primaryDbPromise: Promise<IDBDatabase | null> | null = null;
    private primaryDb: IDBDatabase | null = null;
    private legacyDbPromise: Promise<IDBDatabase | null> | null = null;
    private legacyDb: IDBDatabase | null = null;
    private legacyUnavailable = false;
    private usingMemoryFallback = false;

    /**
     * Creates a new `OfflineTileStore`.
     *
     * @param options Optional database names, IndexedDB factory override, and in-memory fallback adapter.
     */
    constructor(options: OfflineTileStoreOptions = {}) {
        this.dbName = options.dbName ?? OFFLINE_TILE_DB_NAME;
        this.legacyDbName =
            options.legacyDbName ?? LEGACY_LEAFLET_OFFLINE_DB_NAME;
        this.enableLegacyFallback = options.enableLegacyFallback ?? true;
        this.memoryFallbackMap =
            options.memoryFallbackMap ?? new Map<string, ArrayBuffer>();

        if (options.idbFactory !== undefined) {
            this.idbFactory = options.idbFactory;
        } else if (
            typeof window !== 'undefined' &&
            typeof window.indexedDB !== 'undefined' &&
            window.indexedDB !== null
        ) {
            this.idbFactory = window.indexedDB;
        } else {
            this.idbFactory = null;
        }

        if (this.idbFactory === null) {
            this.usingMemoryFallback = true;
            // Seed metadata records for any pre-populated memoryFallbackMap entries.
            for (const [key, buf] of this.memoryFallbackMap.entries()) {
                this.memoryRecords.set(key, {
                    key,
                    url: key,
                    blob: buf.slice(0),
                    contentType: 'image/png',
                    cachedAt: Date.now(),
                    sourceId: 'memory',
                    z: 0,
                    x: 0,
                    y: 0,
                    sizeBytes: buf.byteLength,
                });
            }
        }
    }

    /**
     * Reports whether this store is currently operating on its in-memory fallback
     * adapter rather than IndexedDB.
     *
     * @returns `true` if using in-memory storage; `false` if backed by IndexedDB.
     */
    isUsingMemoryFallback(): boolean {
        return this.usingMemoryFallback;
    }

    /**
     * Retrieves raw raster tile bytes for `key`.
     *
     * @remarks
     * Checks the primary `mv-offline-tiles` store first. On a cache miss (or transient
     * primary read error) when `enableLegacyFallback` is `true`, probes the legacy
     * `leaflet.offline` (`tileStore`) database—using `indexedDB.databases()` when
     * available to avoid creating empty ghost databases—decodes legacy `Blob` or
     * `ArrayBuffer` payloads, returns the bytes immediately, and triggers a best-effort
     * asynchronous background write into `mv-offline-tiles` so subsequent reads hit the
     * primary store directly. Always returns a fresh `ArrayBuffer` copy safe for Web
     * Worker transfer.
     *
     * @param key Canonical tile key string.
     * @returns Promise resolving to a fresh `ArrayBuffer` copy, or `null` if not cached.
     */
    async getTile(key: string): Promise<ArrayBuffer | null> {
        const db = await this.openPrimaryDb();
        if (!db) {
            const memRec = this.memoryRecords.get(key);
            if (memRec) {
                return memRec.blob.slice(0);
            }
            const rawBuf = this.memoryFallbackMap.get(key);
            return rawBuf ? rawBuf.slice(0) : null;
        }

        try {
            const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readonly');
            const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
            const record = (await idbRequestToPromise(store.get(key))) as
                | OfflineTileRecord
                | undefined;
            if (record?.blob) {
                const buf = await payloadToArrayBuffer(record.blob);
                if (buf) {
                    return buf;
                }
            }
        } catch {
            // Fall through to legacy read-through if primary read failed transiently.
        }

        if (!this.enableLegacyFallback) {
            return null;
        }
        return this.readThroughLegacyTile(key);
    }

    /**
     * Persists a raster tile record into the primary store.
     *
     * @param record Complete {@link OfflineTileRecord} to write.
     * @returns Promise resolving once the tile is stored.
     */
    async putTile(record: OfflineTileRecord): Promise<void> {
        const clonedBlob = record.blob.slice(0);
        const normalized: OfflineTileRecord = {
            ...record,
            blob: clonedBlob,
            sizeBytes: clonedBlob.byteLength,
        };

        const db = await this.openPrimaryDb();
        if (!db) {
            this.memoryRecords.set(normalized.key, normalized);
            this.memoryFallbackMap.set(normalized.key, clonedBlob);
            return;
        }

        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
        store.put(normalized);
        await waitForTransaction(tx);
    }

    /**
     * Checks whether a tile with canonical `key` exists in the primary store
     * (or in the legacy `leaflet.offline` store when legacy fallback is enabled).
     *
     * @param key Canonical tile key string.
     * @returns Promise resolving to `true` if cached; `false` otherwise.
     */
    async hasTile(key: string): Promise<boolean> {
        const db = await this.openPrimaryDb();
        if (!db) {
            return (
                this.memoryRecords.has(key) || this.memoryFallbackMap.has(key)
            );
        }

        try {
            const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readonly');
            const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
            const existingKey = await idbRequestToPromise(store.getKey(key));
            if (existingKey !== undefined) {
                return true;
            }
        } catch {
            return false;
        }

        if (!this.enableLegacyFallback) {
            return false;
        }

        const legacyDb = await this.openLegacyDb();
        if (!legacyDb) {
            return false;
        }
        try {
            const tx = legacyDb.transaction(
                LEGACY_LEAFLET_OFFLINE_STORE_NAME,
                'readonly',
            );
            const store = tx.objectStore(LEGACY_LEAFLET_OFFLINE_STORE_NAME);
            const existingKey = await idbRequestToPromise(store.getKey(key));
            return existingKey !== undefined;
        } catch {
            return false;
        }
    }

    /**
     * Deletes a single cached tile by canonical `key` from the primary store.
     *
     * @param key Canonical tile key string to remove.
     * @returns Promise resolving once deletion completes.
     */
    async deleteTile(key: string): Promise<void> {
        const db = await this.openPrimaryDb();
        if (!db) {
            this.memoryRecords.delete(key);
            this.memoryFallbackMap.delete(key);
            return;
        }
        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        tx.objectStore(OFFLINE_TILE_STORE_NAME).delete(key);
        await waitForTransaction(tx);
    }

    /**
     * Deletes all cached tiles belonging to `sourceId` and returns the number
     * of removed tiles.
     *
     * @param sourceId Logical source identifier matching `record.sourceId`.
     * @returns Promise resolving to the number of deleted tile records.
     */
    async deleteTilesBySource(sourceId: string): Promise<number> {
        const db = await this.openPrimaryDb();
        if (!db) {
            let deleted = 0;
            for (const [key, rec] of this.memoryRecords.entries()) {
                if (rec.sourceId === sourceId) {
                    this.memoryRecords.delete(key);
                    this.memoryFallbackMap.delete(key);
                    deleted++;
                }
            }
            return deleted;
        }

        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
        let deleted = 0;

        await new Promise<void>((resolve, reject) => {
            const useIndex = store.indexNames.contains('sourceId');
            const cursorReq = useIndex
                ? store.index('sourceId').openCursor(IDBKeyRange.only(sourceId))
                : store.openCursor();

            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                const rec = cursor.value as OfflineTileRecord | undefined;
                if (useIndex || rec?.sourceId === sourceId) {
                    cursor.delete();
                    deleted++;
                }
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(cursorReq.error ?? new Error('Cursor delete failed'));
        });

        await waitForTransaction(tx);
        return deleted;
    }

    /**
     * Deletes all cached tiles whose `cachedAt` timestamp is older than
     * `now - maxAgeMs` and returns the number of removed tiles.
     *
     * @param maxAgeMs Maximum tile age in milliseconds.
     * @param now Optional reference epoch timestamp (defaults to `Date.now()`).
     * @returns Promise resolving to the number of purged tiles.
     */
    async purgeOlderThan(
        maxAgeMs: number,
        now: number = Date.now(),
    ): Promise<number> {
        if (!Number.isFinite(maxAgeMs) || maxAgeMs <= 0) {
            return 0;
        }
        const cutoff = now - maxAgeMs;
        const db = await this.openPrimaryDb();
        if (!db) {
            let deleted = 0;
            for (const [key, rec] of this.memoryRecords.entries()) {
                if (rec.cachedAt < cutoff) {
                    this.memoryRecords.delete(key);
                    this.memoryFallbackMap.delete(key);
                    deleted++;
                }
            }
            return deleted;
        }

        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
        let deleted = 0;

        await new Promise<void>((resolve, reject) => {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                const rec = cursor.value as OfflineTileRecord | undefined;
                if (rec && rec.cachedAt < cutoff) {
                    cursor.delete();
                    deleted++;
                }
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(cursorReq.error ?? new Error('Age purge cursor failed'));
        });

        await waitForTransaction(tx);
        return deleted;
    }

    /**
     * Removes all tiles from the primary offline tile store.
     *
     * @returns Promise resolving once the store is cleared.
     */
    async purgeAll(): Promise<void> {
        this.memoryRecords.clear();
        this.memoryFallbackMap.clear();
        const db = await this.openPrimaryDb();
        if (!db) {
            return;
        }
        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        tx.objectStore(OFFLINE_TILE_STORE_NAME).clear();
        await waitForTransaction(tx);
    }

    /**
     * Computes aggregate tile count, total byte usage, and per-source breakdown
     * across all tiles persisted in the primary store.
     *
     * @returns Promise resolving to {@link OfflineStorageStats}.
     */
    async getStorageStats(): Promise<OfflineStorageStats> {
        const stats: OfflineStorageStats = {
            count: 0,
            totalBytes: 0,
            bySource: {},
        };

        const accumulate = (rec: OfflineTileRecord) => {
            const bytes =
                typeof rec.sizeBytes === 'number' && rec.sizeBytes >= 0
                    ? rec.sizeBytes
                    : rec.blob instanceof ArrayBuffer
                      ? rec.blob.byteLength
                      : 0;
            const sourceId = rec.sourceId || 'unknown';
            stats.count++;
            stats.totalBytes += bytes;
            const bucket = stats.bySource[sourceId] ?? { count: 0, bytes: 0 };
            bucket.count++;
            bucket.bytes += bytes;
            stats.bySource[sourceId] = bucket;
        };

        const db = await this.openPrimaryDb();
        if (!db) {
            for (const rec of this.memoryRecords.values()) {
                accumulate(rec);
            }
            return stats;
        }

        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readonly');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
        await new Promise<void>((resolve, reject) => {
            const cursorReq = store.openCursor();
            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor) {
                    resolve();
                    return;
                }
                const rec = cursor.value as OfflineTileRecord | undefined;
                if (rec) {
                    accumulate(rec);
                }
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(cursorReq.error ?? new Error('Stats cursor failed'));
        });

        return stats;
    }

    /**
     * Closes any open primary or legacy IndexedDB database handles.
     */
    close(): void {
        if (this.primaryDb) {
            try {
                this.primaryDb.close();
            } catch {
                // Ignore close errors during teardown.
            }
            this.primaryDb = null;
        }
        this.primaryDbPromise = null;

        if (this.legacyDb) {
            try {
                this.legacyDb.close();
            } catch {
                // Ignore close errors during teardown.
            }
            this.legacyDb = null;
        }
        this.legacyDbPromise = null;
    }

    private async openPrimaryDb(): Promise<IDBDatabase | null> {
        if (this.usingMemoryFallback || !this.idbFactory) {
            this.usingMemoryFallback = true;
            return null;
        }
        if (this.primaryDb) {
            return this.primaryDb;
        }
        if (this.primaryDbPromise !== null) {
            return this.primaryDbPromise;
        }

        const idb = this.idbFactory;
        this.primaryDbPromise = new Promise<IDBDatabase | null>((resolve) => {
            try {
                const openReq = idb.open(this.dbName, 1);
                openReq.onupgradeneeded = () => {
                    const db = openReq.result;
                    if (
                        !db.objectStoreNames.contains(OFFLINE_TILE_STORE_NAME)
                    ) {
                        const store = db.createObjectStore(
                            OFFLINE_TILE_STORE_NAME,
                            { keyPath: 'key' },
                        );
                        store.createIndex('sourceId', 'sourceId', {
                            unique: false,
                        });
                        store.createIndex('cachedAt', 'cachedAt', {
                            unique: false,
                        });
                    }
                };
                openReq.onsuccess = () => {
                    this.primaryDb = openReq.result;
                    resolve(this.primaryDb);
                };
                openReq.onerror = () => {
                    this.usingMemoryFallback = true;
                    this.primaryDbPromise = null;
                    resolve(null);
                };
                openReq.onblocked = () => {
                    this.usingMemoryFallback = true;
                    this.primaryDbPromise = null;
                    resolve(null);
                };
            } catch {
                this.usingMemoryFallback = true;
                this.primaryDbPromise = null;
                resolve(null);
            }
        });

        return this.primaryDbPromise;
    }

    private async openLegacyDb(): Promise<IDBDatabase | null> {
        if (this.legacyUnavailable || !this.idbFactory) {
            return null;
        }
        if (this.legacyDb) {
            return this.legacyDb;
        }
        if (this.legacyDbPromise !== null) {
            return this.legacyDbPromise;
        }

        const idb = this.idbFactory;
        this.legacyDbPromise = (async (): Promise<IDBDatabase | null> => {
            try {
                if (typeof idb.databases === 'function') {
                    const dbs = await idb.databases();
                    const exists = dbs.some(
                        (d) => d.name === this.legacyDbName,
                    );
                    if (!exists) {
                        this.legacyUnavailable = true;
                        return null;
                    }
                }
            } catch {
                // Proceed to open check if databases() enumeration is restricted.
            }

            return new Promise<IDBDatabase | null>((resolve) => {
                try {
                    const openReq = idb.open(this.legacyDbName);
                    openReq.onsuccess = () => {
                        const db = openReq.result;
                        if (
                            !db.objectStoreNames.contains(
                                LEGACY_LEAFLET_OFFLINE_STORE_NAME,
                            )
                        ) {
                            try {
                                db.close();
                            } catch {
                                // Ignore close error on empty ghost DB.
                            }
                            this.legacyUnavailable = true;
                            resolve(null);
                            return;
                        }
                        this.legacyDb = db;
                        resolve(db);
                    };
                    openReq.onerror = () => {
                        this.legacyUnavailable = true;
                        resolve(null);
                    };
                } catch {
                    this.legacyUnavailable = true;
                    resolve(null);
                }
            });
        })();

        return this.legacyDbPromise;
    }

    private async readThroughLegacyTile(
        key: string,
    ): Promise<ArrayBuffer | null> {
        const legacyDb = await this.openLegacyDb();
        if (!legacyDb) {
            return null;
        }
        try {
            const tx = legacyDb.transaction(
                LEGACY_LEAFLET_OFFLINE_STORE_NAME,
                'readonly',
            );
            const store = tx.objectStore(LEGACY_LEAFLET_OFFLINE_STORE_NAME);
            const legacyRec = (await idbRequestToPromise(store.get(key))) as
                | LegacyLeafletTileRecord
                | undefined;
            if (!legacyRec?.blob) {
                return null;
            }
            const buffer = await payloadToArrayBuffer(legacyRec.blob);
            if (!buffer) {
                return null;
            }

            const contentType =
                typeof Blob !== 'undefined' &&
                legacyRec.blob instanceof Blob &&
                legacyRec.blob.type
                    ? legacyRec.blob.type
                    : 'image/png';

            // Best-effort background migration into the primary v7 store.
            const migratedCopy = buffer.slice(0);
            void this.putTile({
                key,
                url: legacyRec.url ?? key,
                blob: migratedCopy,
                contentType,
                cachedAt:
                    typeof legacyRec.createdAt === 'number'
                        ? legacyRec.createdAt
                        : Date.now(),
                sourceId: legacyRec.urlTemplate ?? 'legacy-leaflet-offline',
                z: typeof legacyRec.z === 'number' ? legacyRec.z : 0,
                x: typeof legacyRec.x === 'number' ? legacyRec.x : 0,
                y: typeof legacyRec.y === 'number' ? legacyRec.y : 0,
                sizeBytes: migratedCopy.byteLength,
            }).catch(() => {
                // Ignore background migration write errors; caller still gets the tile bytes.
            });

            return buffer;
        } catch {
            return null;
        }
    }
}

let sharedOfflineTileStore: OfflineTileStore | null = null;

/**
 * Returns the shared singleton {@link OfflineTileStore} instance.
 *
 * @returns Singleton {@link OfflineTileStore}.
 */
export function getSharedOfflineTileStore(): OfflineTileStore {
    sharedOfflineTileStore ??= new OfflineTileStore();
    return sharedOfflineTileStore;
}

/**
 * Closes and resets the shared singleton {@link OfflineTileStore} (used on
 * plugin unload and in unit tests).
 */
export function resetSharedOfflineTileStore(): void {
    if (sharedOfflineTileStore) {
        sharedOfflineTileStore.close();
        sharedOfflineTileStore = null;
    }
}
