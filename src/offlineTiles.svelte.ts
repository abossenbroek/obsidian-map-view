/**
 * @module offlineTiles
 *
 * Svelte 5 reactive offline tile management (`OfflineTilesManager`) built on
 * native IndexedDB storage (`src/offline/tileStore.ts`) and the `mv-offline://`
 * custom protocol downloader (`src/offline/offlineProtocol.ts`). Handles
 * reactive download-job tracking, viewport tile estimation, per-source and
 * age/size cache purging, and the Offline Tile Manager modal entry point.
 */
import { Notice } from 'obsidian';
import { GeoLatLngBounds, type LatLngBoundsLike } from 'src/geo/latLng';
import type MapViewPlugin from 'src/main';
import type { MapContainer } from 'src/mapContainer';
import {
    downloadRegion,
    type OfflineTileSourceConfig,
    type RegionDownloadProgress,
    type RegionDownloadResult,
} from 'src/offline/offlineProtocol';
import {
    DEFAULT_MAX_TILES,
    getCanonicalTileKey,
    getSharedOfflineTileStore,
    getTilesInBounds,
    OFFLINE_TILE_DB_NAME,
    OFFLINE_TILE_STORE_NAME,
    type OfflineStorageStats,
    type OfflineTileRecord,
    type OfflineTileStore,
    resolveDefaultTileSubdomains,
    type TileGeoBounds,
} from 'src/offline/tileStore';
import {
    isVectorTileSource,
    type PluginSettings,
    type TileSource,
} from 'src/settings';
import { SvelteModal } from 'src/svelte';
import OfflineManagerDialog from './components/OfflineManagerDialog.svelte';

const MS_PER_MONTH = 1000 * 60 * 60 * 24 * 30;
const BYTES_PER_GIB = 1024 * 1024 * 1024;
const DEFAULT_MANAGER_MAX_TILES = 100_000;
const YIELD_INTERVAL_TILES = 250;

/**
 * Reactive state entry representing an active offline raster tile download job.
 */
export interface OfflineDownloadJob {
    /** Unique monotonic job identifier. */
    id: number;
    /** Human-readable job label shown in the Offline Manager dialog. */
    name: string;
    /** Upstream raster tile URL template being downloaded. */
    urlTemplate: string;
    /** Total number of tiles enumerated for this job. */
    total: number;
    /** Number of tiles processed so far (`downloaded + skipped + failed`). */
    completed: number;
    /** Number of tiles freshly fetched and persisted. */
    downloaded: number;
    /** Number of tiles skipped because they were already present in cache. */
    skipped: number;
    /** Number of tiles that failed to download. */
    failed: number;
    /** Completion percentage in `[0, 100]`. */
    progress: number;
}

/**
 * Per-source storage metrics tracked reactively by {@link OfflineTilesManager}.
 */
export interface OfflineSourceStorageSummary {
    /** Number of cached tiles belonging to this source. */
    count: number;
    /** Total bytes stored for this source. */
    bytes: number;
    /** Earliest `cachedAt` timestamp (ms) found for this source, if known. */
    oldestCachedAt?: number;
}

/**
 * Minimal viewport provider interface satisfied by `MapEngine` and any
 * map viewport adapter exposing `getBounds()` and `getZoom()`.
 */
export interface OfflineViewportSource {
    /** Returns the current geographic viewport bounds. */
    getBounds(): GeoLatLngBounds | LatLngBoundsLike | null;
    /** Returns the current canonical 256 px zoom level. */
    getZoom(): number;
}

/**
 * Parameters for starting an offline region download job via
 * {@link OfflineTilesManager.startDownloadJob}.
 */
export interface StartDownloadJobOptions {
    /** Upstream raster tile URL template. */
    urlTemplate: string;
    /** Optional display name for the source (defaults to hostname). */
    sourceName?: string;
    /** Optional explicit `{s}` subdomain list. */
    subdomains?: string[];
    /** Geographic bounds covering the download region. */
    bounds: GeoLatLngBounds | LatLngBoundsLike | TileGeoBounds;
    /** Inclusive lower zoom level. */
    minZoom: number;
    /** Inclusive upper zoom level. */
    maxZoom: number;
    /** When `true`, skips tiles already present in cache (default `true`). */
    skipExisting?: boolean;
    /** Approximate target request rate used to bound download concurrency. */
    requestsPerSecond?: number;
    /** Hard upper bound on enumerated tiles (defaults to `100_000`). */
    maxTiles?: number;
    /** When `true`, blocks outbound network download with an offline guard error. */
    offlineOnly?: boolean;
    /** Optional callback invoked when the job finishes, cancels, or errors. */
    onFinish?: (result: RegionDownloadResult | null) => void | Promise<void>;
}

/**
 * Parameters for purging cached offline tiles via {@link OfflineTilesManager.purgeTiles}.
 */
export interface PurgeTilesOptions {
    /** Optional raster source URL template (`sourceId`) to scope the purge. */
    sourceId?: string;
    /** Optional maximum age in 30-day months; tiles older than this are removed. */
    maxAgeMonths?: number;
    /** When `true`, removes all cached tiles from the store. */
    purgeAll?: boolean;
    /** Optional reference epoch timestamp in ms (defaults to `Date.now()`). */
    now?: number;
}

/**
 * Options for estimating downloadable tile counts via
 * {@link OfflineTilesManager.getTileCountForBounds}.
 */
export interface TileCountBoundsOptions {
    /** When `true`, excludes tiles already stored in cache. */
    skipExisting?: boolean;
    /** Raster URL template required when `skipExisting` is `true`. */
    urlTemplate?: string;
    /** Optional `{s}` subdomain list used with `urlTemplate`. */
    subdomains?: string[];
    /** Hard cap on enumerated tiles (defaults to `100_000`). */
    maxTiles?: number;
    /** Optional `AbortSignal` allowing cancellation during cache lookups. */
    signal?: AbortSignal;
}

/**
 * Safely extracts a clean hostname label from a raster tile URL template
 * containing `{s}`, `{z}`, `{x}`, `{y}` placeholders without throwing on
 * template braces.
 *
 * @param urlTemplate Upstream raster tile URL template.
 * @returns Parsed hostname or the trimmed template string as fallback.
 */
export function formatSourceHostname(urlTemplate: string): string {
    const trimmed = (urlTemplate ?? '').trim();
    if (!trimmed) return 'unknown';
    try {
        const sanitized = trimmed
            .replace(/\{s\}/gi, 'a')
            .replace(/\{[^}]+\}/g, '0');
        return new URL(sanitized).hostname || trimmed;
    } catch {
        return trimmed;
    }
}

/**
 * Normalizes a {@link GeoLatLngBounds}, structural {@link LatLngBoundsLike}, or
 * plain {@link TileGeoBounds} into a plain {@link TileGeoBounds} record.
 *
 * @param bounds Geographic bounds in any supported representation.
 * @returns Plain `{ north, south, east, west }` bounding box.
 */
export function toTileGeoBounds(
    bounds: GeoLatLngBounds | LatLngBoundsLike | TileGeoBounds,
): TileGeoBounds {
    if (
        'north' in bounds &&
        'south' in bounds &&
        'east' in bounds &&
        'west' in bounds
    ) {
        return {
            north: bounds.north,
            south: bounds.south,
            east: bounds.east,
            west: bounds.west,
        };
    }
    const sw = bounds.getSouthWest();
    const ne = bounds.getNorthEast();
    return {
        north: ne.lat,
        south: sw.lat,
        east: ne.lng,
        west: sw.lng,
    };
}

/**
 * Extracts the current geographic viewport bounds and canonical zoom level
 * from a {@link MapContainer}, supporting both the Pure-WebGL `MapEngine`
 * (`engine` or `display.map`) and fallback logical state.
 *
 * @param mapContainer Active map container instance.
 * @returns Viewport `{ bounds, zoom }` snapshot, or `null` when unavailable.
 */
export function getViewportFromMapContainer(
    mapContainer: MapContainer,
): { bounds: GeoLatLngBounds; zoom: number } | null {
    const host = mapContainer as MapContainer & {
        engine?: OfflineViewportSource;
        display?: { map?: OfflineViewportSource };
    };
    const viewport = host.engine ?? host.display?.map;
    if (!viewport || typeof viewport.getBounds !== 'function') {
        return null;
    }
    const rawBounds = viewport.getBounds();
    if (!rawBounds || !rawBounds.isValid()) {
        return null;
    }
    const sw = rawBounds.getSouthWest();
    const ne = rawBounds.getNorthEast();
    const bounds =
        rawBounds instanceof GeoLatLngBounds
            ? rawBounds
            : new GeoLatLngBounds(sw, ne);
    const rawZoom =
        typeof viewport.getZoom === 'function'
            ? viewport.getZoom()
            : mapContainer.getState()?.mapZoom;
    const zoom = Number.isFinite(rawZoom) ? Math.round(rawZoom) : 10;
    return { bounds, zoom };
}

/**
 * Opens an existing `mv-offline-tiles` IndexedDB handle without creating a new
 * empty store if absent, used for metadata queries (`oldestCachedAt`, per-source
 * age purges, and oldest-first storage-cap eviction).
 *
 * @returns Open `IDBDatabase` handle, or `null` when IndexedDB or the store is unavailable.
 */
async function openExistingPrimaryIdb(): Promise<IDBDatabase | null> {
    if (
        typeof window === 'undefined' ||
        typeof window.indexedDB === 'undefined' ||
        window.indexedDB === null
    ) {
        return null;
    }
    const idb = window.indexedDB;
    try {
        if (typeof idb.databases === 'function') {
            const dbs = await idb.databases();
            if (!dbs.some((d) => d.name === OFFLINE_TILE_DB_NAME)) {
                return null;
            }
        }
    } catch {
        // Continue to direct open when databases() enumeration is restricted.
    }

    return new Promise<IDBDatabase | null>((resolve) => {
        try {
            const req = idb.open(OFFLINE_TILE_DB_NAME, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(OFFLINE_TILE_STORE_NAME)) {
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
            req.onsuccess = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains(OFFLINE_TILE_STORE_NAME)) {
                    try {
                        db.close();
                    } catch {
                        // Ignore close errors.
                    }
                    resolve(null);
                    return;
                }
                resolve(db);
            };
            req.onerror = () => resolve(null);
            req.onblocked = () => resolve(null);
        } catch {
            resolve(null);
        }
    });
}

/**
 * Collects the earliest `cachedAt` timestamp per `sourceId` from IndexedDB when available.
 *
 * @returns Map of `sourceId -> oldest cachedAt (ms)`.
 */
async function collectOldestTimestampsBySource(): Promise<Map<string, number>> {
    const oldest = new Map<string, number>();
    const db = await openExistingPrimaryIdb();
    if (!db) return oldest;

    try {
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
                if (
                    rec?.sourceId &&
                    typeof rec.cachedAt === 'number' &&
                    Number.isFinite(rec.cachedAt)
                ) {
                    const prev = oldest.get(rec.sourceId);
                    if (prev === undefined || rec.cachedAt < prev) {
                        oldest.set(rec.sourceId, rec.cachedAt);
                    }
                }
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(cursorReq.error ?? new Error('Oldest-tile scan failed'));
        });
    } catch {
        // Non-fatal; storage stats still work without oldestCachedAt.
    } finally {
        try {
            db.close();
        } catch {
            // Ignore close errors.
        }
    }
    return oldest;
}

/**
 * Purges tiles belonging to `sourceId` whose `cachedAt` is strictly earlier than `cutoffMs`.
 *
 * @param sourceId Raster URL template matching `record.sourceId`.
 * @param cutoffMs Epoch millisecond threshold.
 * @returns Number of removed tile records, or `null` if IndexedDB is unavailable.
 */
async function purgeOldTilesForSourceInIdb(
    sourceId: string,
    cutoffMs: number,
): Promise<number | null> {
    const db = await openExistingPrimaryIdb();
    if (!db) return null;

    let deleted = 0;
    try {
        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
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
                if (
                    rec &&
                    (useIndex || rec.sourceId === sourceId) &&
                    rec.cachedAt < cutoffMs
                ) {
                    cursor.delete();
                    deleted++;
                }
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(
                    cursorReq.error ??
                        new Error('Per-source age purge cursor failed'),
                );
        });
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () =>
                reject(tx.error ?? new Error('Per-source purge tx failed'));
            tx.onabort = () =>
                reject(tx.error ?? new Error('Per-source purge tx aborted'));
        });
    } finally {
        try {
            db.close();
        } catch {
            // Ignore close errors.
        }
    }
    return deleted;
}

/**
 * Evicts the oldest tiles (ascending `cachedAt`) from IndexedDB until total
 * stored bytes drop to or below `maxBytes`.
 *
 * @param currentTotalBytes Current total byte usage in the tile store.
 * @param maxBytes Maximum allowed byte budget.
 * @returns Number of evicted tile records.
 */
async function evictOldestTilesToByteBudget(
    currentTotalBytes: number,
    maxBytes: number,
): Promise<number> {
    if (currentTotalBytes <= maxBytes) return 0;
    const db = await openExistingPrimaryIdb();
    if (!db) return 0;

    let remainingBytes = currentTotalBytes;
    let evicted = 0;
    try {
        const tx = db.transaction(OFFLINE_TILE_STORE_NAME, 'readwrite');
        const store = tx.objectStore(OFFLINE_TILE_STORE_NAME);
        await new Promise<void>((resolve, reject) => {
            const cursorReq = store.indexNames.contains('cachedAt')
                ? store.index('cachedAt').openCursor(null, 'next')
                : store.openCursor();
            cursorReq.onsuccess = () => {
                const cursor = cursorReq.result;
                if (!cursor || remainingBytes <= maxBytes) {
                    resolve();
                    return;
                }
                const rec = cursor.value as OfflineTileRecord | undefined;
                const size =
                    typeof rec?.sizeBytes === 'number' && rec.sizeBytes >= 0
                        ? rec.sizeBytes
                        : rec?.blob instanceof ArrayBuffer
                          ? rec.blob.byteLength
                          : 0;
                cursor.delete();
                remainingBytes -= size;
                evicted++;
                cursor.continue();
            };
            cursorReq.onerror = () =>
                reject(cursorReq.error ?? new Error('Storage eviction failed'));
        });
        await new Promise<void>((resolve, reject) => {
            tx.oncomplete = () => resolve();
            tx.onerror = () =>
                reject(tx.error ?? new Error('Storage eviction tx failed'));
            tx.onabort = () =>
                reject(tx.error ?? new Error('Storage eviction tx aborted'));
        });
    } finally {
        try {
            db.close();
        } catch {
            // Ignore close errors.
        }
    }
    return evicted;
}

/**
 * Reactive Svelte 5 manager coordinating offline raster tile downloads,
 * storage telemetry, viewport tile estimation, and retention purging on top of
 * {@link OfflineTileStore} and {@link downloadRegion}.
 */
export class OfflineTilesManager {
    /** Active in-flight download jobs tracked reactively in Svelte `$state`. */
    public jobs: OfflineDownloadJob[] = $state<OfflineDownloadJob[]>([]);
    /** Total number of raster tiles persisted in the offline store. */
    public totalStoredTiles: number = $state(0);
    /** Total bytes occupied by raster tiles in the offline store. */
    public totalStoredBytes: number = $state(0);
    /** Per-source tile count, byte usage, and oldest timestamp keyed by `sourceId`. */
    public storedBySource: Record<string, OfflineSourceStorageSummary> = $state(
        {},
    );

    private readonly storeOverride?: OfflineTileStore;
    private readonly jobControllers = new Map<number, AbortController>();
    private nextJobId = 1;

    /**
     * Creates a new `OfflineTilesManager`.
     *
     * @param store Optional {@link OfflineTileStore} override (defaults to {@link getSharedOfflineTileStore}).
     */
    constructor(store?: OfflineTileStore) {
        this.storeOverride = store;
    }

    private getStore(): OfflineTileStore {
        return this.storeOverride ?? getSharedOfflineTileStore();
    }

    /**
     * Refreshes reactive storage counters (`totalStoredTiles`, `totalStoredBytes`,
     * and `storedBySource`) from the underlying {@link OfflineTileStore}.
     *
     * @returns Latest {@link OfflineStorageStats} snapshot.
     */
    public async refreshStats(): Promise<OfflineStorageStats> {
        const store = this.getStore();
        const stats = await store.getStorageStats();
        const oldestMap = store.isUsingMemoryFallback()
            ? new Map<string, number>()
            : await collectOldestTimestampsBySource();

        const nextBySource: Record<string, OfflineSourceStorageSummary> = {};
        for (const [sourceId, entry] of Object.entries(stats.bySource)) {
            const oldestCachedAt = oldestMap.get(sourceId);
            nextBySource[sourceId] =
                oldestCachedAt !== undefined
                    ? {
                          count: entry.count,
                          bytes: entry.bytes,
                          oldestCachedAt,
                      }
                    : {
                          count: entry.count,
                          bytes: entry.bytes,
                      };
        }

        this.totalStoredTiles = stats.count;
        this.totalStoredBytes = stats.totalBytes;
        this.storedBySource = nextBySource;
        return stats;
    }

    /**
     * Estimates how many tiles intersect `bounds` across `[minZoom, maxZoom]`.
     * When `options.skipExisting` is `true`, excludes tiles already stored in
     * {@link OfflineTileStore}, yielding periodically to keep the UI responsive
     * and stopping cleanly if `options.signal` aborts.
     *
     * @param bounds Geographic bounding box covering the candidate region.
     * @param minZoom Inclusive lower zoom level.
     * @param maxZoom Inclusive upper zoom level.
     * @param options Optional cache-skipping, template, cap, and cancellation settings.
     * @returns Estimated number of tiles to download (`0` when aborted or empty).
     */
    public async getTileCountForBounds(
        bounds: GeoLatLngBounds | LatLngBoundsLike | TileGeoBounds,
        minZoom: number,
        maxZoom: number,
        options: TileCountBoundsOptions = {},
    ): Promise<number> {
        const tileBounds = toTileGeoBounds(bounds);
        const maxTiles = options.maxTiles ?? DEFAULT_MANAGER_MAX_TILES;
        const tiles = getTilesInBounds(tileBounds, minZoom, maxZoom, maxTiles);
        if (!options.skipExisting || !options.urlTemplate) {
            return tiles.length;
        }

        const store = this.getStore();
        const subdomains =
            options.subdomains && options.subdomains.length > 0
                ? options.subdomains
                : resolveDefaultTileSubdomains(options.urlTemplate);

        let uncachedCount = 0;
        for (let i = 0; i < tiles.length; i++) {
            if (options.signal?.aborted) {
                return 0;
            }
            if (i > 0 && i % YIELD_INTERVAL_TILES === 0) {
                await new Promise((resolve) => window.setTimeout(resolve, 0));
                if (options.signal?.aborted) {
                    return 0;
                }
            }
            const tile = tiles[i];
            const key = getCanonicalTileKey(
                options.urlTemplate,
                tile.z,
                tile.x,
                tile.y,
                subdomains,
            );
            if (!(await store.hasTile(key))) {
                uncachedCount++;
            }
        }
        return uncachedCount;
    }

    /**
     * Enqueues and immediately starts a background offline tile download job
     * powered by {@link downloadRegion}, tracking progress reactively in {@link jobs}
     * and refreshing storage statistics upon completion.
     *
     * @param options Region bounds, zoom range, raster source template, and callbacks.
     * @returns Newly created {@link OfflineDownloadJob} entry.
     */
    public startDownloadJob(
        options: StartDownloadJobOptions,
    ): OfflineDownloadJob {
        const jobId = this.nextJobId++;
        const tileBounds = toTileGeoBounds(options.bounds);
        const maxTiles = options.maxTiles ?? DEFAULT_MANAGER_MAX_TILES;
        const estimatedTotal = getTilesInBounds(
            tileBounds,
            options.minZoom,
            options.maxZoom,
            maxTiles,
        ).length;
        const hostLabel =
            options.sourceName?.trim() ||
            formatSourceHostname(options.urlTemplate);
        const jobName = `${estimatedTotal} tiles / ${hostLabel} / started ${new Date().toLocaleTimeString()}`;

        const abortController = new AbortController();
        this.jobControllers.set(jobId, abortController);

        const job: OfflineDownloadJob = {
            id: jobId,
            name: jobName,
            urlTemplate: options.urlTemplate,
            total: estimatedTotal,
            completed: 0,
            downloaded: 0,
            skipped: 0,
            failed: 0,
            progress: 0,
        };
        this.jobs = [...this.jobs, job];

        const sourceConfig: OfflineTileSourceConfig = {
            urlTemplate: options.urlTemplate,
            subdomains:
                options.subdomains && options.subdomains.length > 0
                    ? options.subdomains
                    : resolveDefaultTileSubdomains(options.urlTemplate),
            offlineOnly: options.offlineOnly,
        };
        const rps = options.requestsPerSecond ?? 8;
        const concurrency = Math.max(1, Math.min(8, Math.round(rps / 2)));

        void this.runDownloadJob(
            jobId,
            sourceConfig,
            tileBounds,
            options.minZoom,
            options.maxZoom,
            {
                concurrency,
                maxTiles,
                skipExisting: options.skipExisting ?? true,
                store: this.getStore(),
            },
            abortController,
            options.onFinish,
        );

        return job;
    }

    /**
     * Signals cancellation for an in-flight download job via its `AbortController`.
     * Does nothing if no active job matches `jobId`.
     *
     * @param jobId Numeric identifier of the job to cancel.
     */
    public cancelJob(jobId: number): void {
        const controller = this.jobControllers.get(jobId);
        if (controller) {
            controller.abort();
        }
    }

    /**
     * Removes cached tiles from the store according to `options`:
     * - `purgeAll: true` clears the entire store.
     * - `sourceId` + `maxAgeMonths` removes tiles for that source older than `maxAgeMonths`.
     * - `sourceId` alone removes all cached tiles belonging to that source.
     * - `maxAgeMonths` alone removes tiles older than `maxAgeMonths` across all sources.
     *
     * Refreshes reactive storage counters after deletion.
     *
     * @param options Purge scope and age filter.
     * @returns Number of tiles removed from storage.
     */
    public async purgeTiles(options: PurgeTilesOptions = {}): Promise<number> {
        const store = this.getStore();
        const now = options.now ?? Date.now();
        let purged = 0;

        if (options.purgeAll) {
            const before = await store.getStorageStats();
            await store.purgeAll();
            purged = before.count;
        } else if (
            options.sourceId &&
            typeof options.maxAgeMonths === 'number' &&
            options.maxAgeMonths > 0
        ) {
            const stats = await store.getStorageStats();
            if ((stats.bySource[options.sourceId]?.count ?? 0) > 0) {
                const maxAgeMs = options.maxAgeMonths * MS_PER_MONTH;
                const cutoffMs = now - maxAgeMs;
                const idbDeleted = store.isUsingMemoryFallback()
                    ? null
                    : await purgeOldTilesForSourceInIdb(
                          options.sourceId,
                          cutoffMs,
                      );
                purged =
                    idbDeleted !== null
                        ? idbDeleted
                        : await store.purgeOlderThan(maxAgeMs, now);
            }
        } else if (options.sourceId) {
            purged = await store.deleteTilesBySource(options.sourceId);
        } else if (
            typeof options.maxAgeMonths === 'number' &&
            options.maxAgeMonths > 0
        ) {
            purged = await store.purgeOlderThan(
                options.maxAgeMonths * MS_PER_MONTH,
                now,
            );
        }

        await this.refreshStats();
        return purged;
    }

    private async runDownloadJob(
        jobId: number,
        source: OfflineTileSourceConfig,
        bounds: TileGeoBounds,
        minZoom: number,
        maxZoom: number,
        downloadOptions: {
            concurrency: number;
            maxTiles: number;
            skipExisting: boolean;
            store: OfflineTileStore;
        },
        abortController: AbortController,
        onFinish?: (
            result: RegionDownloadResult | null,
        ) => void | Promise<void>,
    ): Promise<void> {
        let result: RegionDownloadResult | null = null;
        try {
            result = await downloadRegion(
                source,
                bounds,
                minZoom,
                maxZoom,
                (progress: RegionDownloadProgress) => {
                    const active = this.jobs.find((j) => j.id === jobId);
                    if (active) {
                        active.total = progress.total;
                        active.completed = progress.completed;
                        active.downloaded = progress.downloaded;
                        active.skipped = progress.skipped;
                        active.failed = progress.failed;
                        active.progress = progress.percent;
                    }
                },
                abortController.signal,
                downloadOptions,
            );
            if (result.failed > 0 && !result.aborted) {
                new Notice(
                    `Offline tiles download finished with ${result.failed} failed tiles.`,
                );
            }
        } catch (error: unknown) {
            const rawDetails =
                error instanceof Error
                    ? error.message
                    : typeof error === 'string'
                      ? error
                      : 'Unknown error';
            const redactedDetails = rawDetails.replace(
                /(https?:\/\/[^\s?]+)\?[^\s'"]*/gi,
                '$1?[REDACTED]',
            );
            console.error(
                `Failed to download offline tiles for ${formatSourceHostname(source.urlTemplate)}:`,
                redactedDetails,
            );
            new Notice(
                'Offline tiles download failed, see the console for more details.',
            );
        } finally {
            this.jobControllers.delete(jobId);
            this.jobs = this.jobs.filter((j) => j.id !== jobId);
            await this.refreshStats();
            await onFinish?.(result);
        }
    }
}

const sharedOfflineTilesManager = new OfflineTilesManager();

/**
 * Returns the shared singleton {@link OfflineTilesManager} instance.
 *
 * @returns Shared {@link OfflineTilesManager}.
 */
export function getOfflineTilesManager(): OfflineTilesManager {
    return sharedOfflineTilesManager;
}

/**
 * Opens the Svelte-backed Offline Tile Manager modal bound to the active map
 * container and its current raster tile source. Displays an informative notice
 * when the active source is a vector or PMTiles basemap.
 *
 * @param plugin Active Map View plugin instance.
 * @param settings Current plugin settings.
 * @param mapContainer Map container providing viewport bounds and active source.
 */
export function openManagerDialog(
    plugin: MapViewPlugin,
    settings: PluginSettings,
    mapContainer: MapContainer,
): void {
    const activeSource: TileSource | undefined = mapContainer.getMapSource();
    if (isVectorTileSource(activeSource)) {
        new Notice(
            'Offline tile manager applies to raster tile sources. For offline vector maps, configure a local .pmtiles archive in settings.',
            7000,
        );
        return;
    }
    const dialog = new SvelteModal(
        OfflineManagerDialog,
        plugin.app,
        plugin,
        settings,
        {
            mapContainer,
            tileSource: activeSource,
        },
    );
    dialog.open();
}

/**
 * Returns the reactive list of currently running offline tile download jobs.
 *
 * @returns Array of active {@link OfflineDownloadJob} entries tracked in Svelte `$state`.
 */
export function getJobs(): OfflineDownloadJob[] {
    return sharedOfflineTilesManager.jobs;
}

/**
 * Signals cancellation for an in-flight download job via its `AbortController`.
 *
 * @param jobId Numeric identifier of the job to cancel.
 */
export function cancelJob(jobId: number): void {
    sharedOfflineTilesManager.cancelJob(jobId);
}

/**
 * Starts a background offline raster tile download job on the shared
 * {@link OfflineTilesManager}.
 *
 * @param options Download bounds, zoom range, source template, and callbacks.
 * @returns Newly created {@link OfflineDownloadJob} descriptor.
 */
export function startDownloadJob(
    options: StartDownloadJobOptions,
): OfflineDownloadJob {
    return sharedOfflineTilesManager.startDownloadJob(options);
}

/**
 * Purges cached tiles on the shared {@link OfflineTilesManager}.
 *
 * @param options Purge scope and age filter.
 * @returns Number of tiles removed.
 */
export async function purgeTiles(
    options: PurgeTilesOptions = {},
): Promise<number> {
    return sharedOfflineTilesManager.purgeTiles(options);
}

/**
 * Refreshes reactive storage counters on the shared {@link OfflineTilesManager}.
 *
 * @returns Latest {@link OfflineStorageStats} snapshot.
 */
export async function refreshStats(): Promise<OfflineStorageStats> {
    return sharedOfflineTilesManager.refreshStats();
}

/**
 * Estimates downloadable tiles for `bounds` across `[minZoom, maxZoom]` on the
 * shared {@link OfflineTilesManager}.
 *
 * @param bounds Geographic bounding box covering the candidate region.
 * @param minZoom Inclusive lower zoom level.
 * @param maxZoom Inclusive upper zoom level.
 * @param options Optional cache-skipping, template, cap, and cancellation settings.
 * @returns Estimated number of tiles to download (`0` when aborted or empty).
 */
export async function getTileCountForBounds(
    bounds: GeoLatLngBounds | LatLngBoundsLike | TileGeoBounds,
    minZoom: number,
    maxZoom: number,
    options: TileCountBoundsOptions = {},
): Promise<number> {
    return sharedOfflineTilesManager.getTileCountForBounds(
        bounds,
        minZoom,
        maxZoom,
        options,
    );
}

/**
 * Removes all cached tiles for `urlTemplate` whose age exceeds `maxMonths`
 * (approximated as 30-day months from `Date.now()`).
 *
 * @param urlTemplate Tile source URL template identifying the storage bucket.
 * @param maxMonths Maximum permitted tile age in 30-day months.
 * @returns Promise resolving to the number of purged tiles.
 */
export async function purgeOldTiles(
    urlTemplate: string,
    maxMonths: number,
): Promise<number> {
    return sharedOfflineTilesManager.purgeTiles({
        sourceId: urlTemplate,
        maxAgeMonths: maxMonths,
    });
}

/**
 * Enforces configured offline tile retention limits across the offline store:
 * 1. Deletes tiles older than `settings.offlineMaxTileAgeMonths` (anchored to
 *    local midnight so age-based purging stabilizes to once per day).
 * 2. If `settings.offlineMaxStorageGb` is positive, evicts remaining tiles
 *    oldest-first until total stored bytes fall within the configured cap.
 *
 * Displays an Obsidian `Notice` if at least one tile is removed.
 *
 * @param settings Current plugin settings containing `offlineMaxTileAgeMonths` and `offlineMaxStorageGb`.
 * @returns Promise resolving to the total number of purged tiles.
 */
export async function purgeTilesBySettings(
    settings: PluginSettings,
): Promise<number> {
    if (
        settings.offlineMaxTileAgeMonths === 0 &&
        settings.offlineMaxStorageGb === 0
    ) {
        return 0;
    }

    const store = getSharedOfflineTileStore();
    let numPurged = 0;

    // Anchor age checks to local midnight so startup pruning runs once per day.
    const midnight = new Date();
    midnight.setHours(0, 0, 0, 0);
    const todayMidnight = midnight.getTime();

    if (settings.offlineMaxTileAgeMonths > 0) {
        numPurged += await store.purgeOlderThan(
            settings.offlineMaxTileAgeMonths * MS_PER_MONTH,
            todayMidnight,
        );
    }

    if (settings.offlineMaxStorageGb > 0) {
        const maxBytes = settings.offlineMaxStorageGb * BYTES_PER_GIB;
        const stats = await store.getStorageStats();
        if (stats.totalBytes > maxBytes) {
            if (!store.isUsingMemoryFallback()) {
                numPurged += await evictOldestTilesToByteBudget(
                    stats.totalBytes,
                    maxBytes,
                );
            } else {
                const beforeCount = stats.count;
                await store.purgeAll();
                numPurged += beforeCount;
            }
        }
    }

    await sharedOfflineTilesManager.refreshStats();

    if (numPurged > 0) {
        new Notice(
            `Map View removed ${numPurged} old offline tiles according to the settings.`,
        );
    }
    return numPurged;
}

export { DEFAULT_MAX_TILES };
