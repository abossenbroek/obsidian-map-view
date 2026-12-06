/**
 * @module offlineTiles
 * Svelte 5 reactive download-job store (`$state`) and IndexedDB tile-caching utilities
 * built on `leaflet.offline`. Handles rate-limited batch tile downloads, live-rendered
 * tile capture via offscreen canvas, viewport tile enumeration, and age/size cache purging.
 */
import * as leaflet from 'leaflet';
import {
    getStorageInfo,
    hasTile,
    removeTile,
    type StoredTile,
    saveTile,
    type TileInfo,
    type TileLayerOffline,
} from 'leaflet.offline';
import { Notice, requestUrl } from 'obsidian';
import MapViewPlugin from 'src/main';
import { MapContainer } from 'src/mapContainer';
import { isVectorTileSource, type PluginSettings } from 'src/settings';
import { SvelteModal } from 'src/svelte';
import { VectorBasemapLayer } from 'src/vector/vectorBasemapLayer';
import OfflineManagerDialog from './components/OfflineManagerDialog.svelte';

interface Job {
    id: number;
    name: string;
    tiles: TileInfo[];
    requestsPerSecond: number;
    progress: number;
    abortController: AbortController;
    onFinish: () => void;
}

let jobs: Job[] = $state<Job[]>([]);

/**
 * Opens the Svelte-backed Offline Tile Manager modal bound to the active map container
 * and its current offline-capable tile layer.
 *
 * @param plugin Active Map View plugin instance.
 * @param settings Current plugin settings.
 * @param mapContainer Map container providing viewport bounds and the active `tileLayer`.
 */
export function openManagerDialog(
    plugin: MapViewPlugin,
    settings: PluginSettings,
    mapContainer: MapContainer,
) {
    const activeSource = mapContainer.getMapSource();
    if (
        mapContainer.display.tileLayer instanceof VectorBasemapLayer ||
        isVectorTileSource(activeSource)
    ) {
        new Notice(
            'Offline Tile Manager applies to raster tile sources. For 100% offline vector maps, configure a local .pmtiles archive in Settings -> Offline Vector Basemaps (PMTiles / OPFS).',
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
            mapContainer: mapContainer,
            tileLayer: mapContainer.display.tileLayer,
        },
    );
    dialog.open();
}

/**
 * Returns the reactive list of currently running offline tile download jobs.
 *
 * @returns Array of active download jobs tracked in Svelte `$state`.
 */
export function getJobs() {
    return jobs;
}

/**
 * Signals cancellation for an in-flight download job via its `AbortController`.
 * Does nothing if no active job matches `jobId`.
 *
 * @param jobId Numeric identifier of the job to cancel.
 */
export function cancelJob(jobId: number) {
    const job = jobs.find((job) => job.id === jobId);
    if (job) {
        job.abortController.abort();
    }
}

/**
 * Enqueues and immediately starts a rate-limited background download job for `tiles`,
 * updating reactive progress percentages in {@link getJobs} and invoking `onFinish` upon
 * completion, cancellation, or error. Query strings are redacted from error logs to avoid
 * leaking tile-provider API keys.
 *
 * @param tiles Ordered list of `leaflet.offline` tile descriptors to fetch and persist.
 * @param requestsPerSecond Maximum download throughput used to pace consecutive tile requests.
 * @param onFinish Callback invoked once the job finishes or stops and is removed from the job list.
 */
export function startJob(
    tiles: TileInfo[],
    requestsPerSecond: number,
    onFinish: () => void,
) {
    const maxId = Math.max(
        0,
        ...jobs.map((job) => (typeof job.id === 'number' ? job.id : 0)),
    );
    const jobUrl = new URL(tiles[0]?.url).hostname;
    const jobName = `${tiles.length} tiles / ${jobUrl} / started ${new Date().toLocaleTimeString()}`;
    const newJob: Job = {
        id: maxId + 1,
        name: jobName,
        tiles,
        requestsPerSecond,
        progress: 0,
        abortController: new AbortController(),
        onFinish,
    };
    jobs = [...jobs, newJob];
    void doDownloadJob(newJob);
}

async function downloadSingleTile(tileInfo: TileInfo) {
    const response = await requestUrl({
        url: tileInfo.url,
        contentType: 'image/png',
    });
    const buffer = response.arrayBuffer;
    const blob = new Blob([buffer], {
        type: 'image/png',
    });
    await saveTile(tileInfo, blob);
}

/**
 * This is a ugly hack that's required to cache an image after the browser (using an img element)
 * has already downloaded it.
 * We want to store the tile in the DB but it's not available to us at a binary form.
 * The straight-forward solution is to download it again programatically with 'fetch', but that's very wasteful.
 * So instead, we take the hard path, of drawing it on a canvas then converting to a blob.
 * It seems annoying and inefficient, but it's considerably better than re-downloading.
 * @param image Loaded tile `<img>` element to rasterize.
 * @param helperCanvas Off-screen canvas reused for drawing and PNG encoding.
 * @returns Promise resolving to the PNG-encoded tile `Blob`.
 */
async function getBlobFromImageElement(
    image: HTMLImageElement,
    helperCanvas: HTMLCanvasElement,
): Promise<Blob> {
    // We can't use the image in a buffer as we intend to do below unless we assure the CORS mechanism we're allowed
    // to do.
    image.crossOrigin = 'Anonymous';
    // Wait for the image to be fully loaded
    await image.decode();
    const bitmap = await createImageBitmap(image);
    const ctx = helperCanvas.getContext('2d');
    helperCanvas.width = bitmap.width;
    helperCanvas.height = bitmap.height;
    ctx.drawImage(bitmap, 0, 0, bitmap.width, bitmap.height);
    return new Promise<Blob>((resolve) => {
        helperCanvas.toBlob((blob) => {
            resolve(blob);
        }, 'image/png');
    });
}

/**
 * Captures an already-loaded tile `<img>` element into a PNG `Blob` via `helperCanvas`
 * and stores it in `leaflet.offline`'s IndexedDB cache without issuing a duplicate network request.
 *
 * @param element Loaded tile image element from Leaflet's tile layer.
 * @param layer Offline-capable tile layer used to derive the matching `TileInfo` key.
 * @param point Tile grid coordinates `(x, y)` at `zoom`.
 * @param zoom Tile zoom level.
 * @param helperCanvas Reusable offscreen 2D canvas used to rasterize the tile into a PNG blob.
 * @returns Promise resolving to `true` if the tile was persisted, or `false` if tile metadata was unavailable or rasterization failed (e.g. CORS restrictions).
 */
export async function saveDownloadedTile(
    element: HTMLImageElement,
    layer: TileLayerOffline,
    point: leaflet.Point,
    zoom: number,
    helperCanvas: HTMLCanvasElement,
) {
    // This function saved an existing image element into a blob that the leaflet.offline library knows how to use.
    // Beware, it gets ugly, as the library wasn't really designed to do this.
    // First we need to craft a TileInfo object that can identify the tile in the DB, we do this by reversing what the
    // getTileUrls expects from the layer object that we have.
    const projectedPoint = point.multiplyBy(layer.getTileSize().x);
    const tiles = layer.getTileUrls(
        leaflet.bounds(projectedPoint, projectedPoint),
        zoom,
    );
    if (tiles?.length > 0) {
        const tile = tiles[0];
        try {
            const blob = await getBlobFromImageElement(element, helperCanvas);
            await saveTile(tile, blob);
            // Success
            return true;
        } catch {
            // Ignore tile caching failures (e.g., CORS-restricted tiles)
        }
    }
    return false;
}

async function doDownloadJob(job: Job) {
    let downloaded = 0;
    for (const tile of job.tiles) {
        try {
            const startTime = Date.now();
            await downloadSingleTile(tile);
            const endTime = Date.now();
            const elapsedMs = endTime - startTime;
            const minTimePerRequest = 1000 / job.requestsPerSecond;
            if (elapsedMs < minTimePerRequest) {
                await new Promise((resolve) =>
                    window.setTimeout(resolve, minTimePerRequest - elapsedMs),
                );
            }
            downloaded++;
            jobs = jobs.map((j) => {
                if (j.id === job.id) {
                    return {
                        ...j,
                        progress: (downloaded / job.tiles.length) * 100,
                    };
                }
                return j;
            });
            if (job.abortController.signal.aborted) break;
        } catch (error) {
            const redactedUrl = tile.url.split('?')[0];
            const rawDetails =
                error instanceof Error ? error.message : String(error);
            const redactedDetails = rawDetails.replace(
                /(https?:\/\/[^\s?]+)\?[^\s'"]*/gi,
                '$1?[REDACTED]',
            );
            console.error(
                `Failed to download tile: ${redactedUrl}`,
                redactedDetails,
            );
            new Notice(
                'Offline tiles downloaded failed, see the console for more details.',
            );
            break;
        }
    }
    jobs = jobs.filter((j) => j.id !== job.id);
    job.onFinish();
}

/**
 * Enumerates tile descriptors covering the map's current viewport across `[fromZoom, toZoom]`.
 * Clamps `fromZoom` to a minimum of `5`, periodically yields to the event loop every 1000
 * tiles to keep the UI responsive, stops early at `maxTiles`, and returns `[]` if `signal` aborts.
 *
 * @param map Active Leaflet map whose current geographic bounds define the download area.
 * @param tileLayer Offline tile layer used to compute tile URLs and storage keys.
 * @param fromZoom Lower inclusive zoom bound (clamped to at least `5`).
 * @param toZoom Upper inclusive zoom bound.
 * @param skipExisting When `true`, skips tiles already present in IndexedDB (`hasTile`).
 * @param maxTiles Hard upper bound on the number of returned tiles.
 * @param signal Optional `AbortSignal` allowing cancellation during long scans.
 * @returns Promise resolving to the list of `TileInfo` entries to download, or `[]` if aborted.
 */
export async function calculateTilesToDownload(
    map: leaflet.Map,
    tileLayer: TileLayerOffline,
    fromZoom: number,
    toZoom: number,
    skipExisting: boolean,
    maxTiles: number,
    signal?: AbortSignal,
) {
    const newTiles: TileInfo[] = [];
    const MIN_ZOOM = 5;
    fromZoom = Math.max(fromZoom, MIN_ZOOM);

    const saveArea = map.getBounds();

    for (let zoom = fromZoom; zoom <= toZoom; zoom++) {
        const area = leaflet.bounds(
            map.project(saveArea.getNorthWest(), zoom),
            map.project(saveArea.getSouthEast(), zoom),
        );
        const tilesInZoomLevel = tileLayer.getTileUrls(area, zoom);
        for (let i = 0; i < tilesInZoomLevel.length; i++) {
            const tile = tilesInZoomLevel[i];

            if (signal?.aborted) {
                return [];
            }

            // Yield to UI every 1000 tiles
            if (i % 1000 === 0) {
                await new Promise((resolve) => window.setTimeout(resolve, 0));
            }

            if (!(skipExisting && (await hasTile(tile.key)))) {
                newTiles.push(tile);
            }

            if (newTiles.length >= maxTiles) {
                console.error('Too many tiles');
                return newTiles;
            }
        }
    }
    return newTiles;
}

/**
 * Removes all cached tiles for `urlTemplate` whose age exceeds `maxMonths` (approximated
 * as 30-day months from `Date.now()`).
 *
 * @param urlTemplate Tile source URL template identifying the `leaflet.offline` storage bucket.
 * @param maxMonths Maximum permitted tile age in 30-day months.
 * @returns Promise resolving to the number of purged tiles.
 */
export async function purgeOldTiles(urlTemplate: string, maxMonths: number) {
    const now = Date.now();
    const storageInfo = await getStorageInfo(urlTemplate);
    let numPurged = 0;
    for (const tile of storageInfo) {
        const tileTime = tile.createdAt;
        const monthsAgo = (now - tileTime) / (1000 * 60 * 60 * 24 * 30);
        if (monthsAgo > maxMonths) {
            await removeTile(tile.key);
            numPurged++;
        }
    }
    return numPurged;
}

/**
 * Enforces configured offline tile retention limits across all `settings.mapSources` (`urlLight`):
 * 1. Deletes tiles older than `settings.offlineMaxTileAgeMonths` (anchored to local midnight so
 *    age-based purging stabilizes to once per day).
 * 2. If `settings.offlineMaxStorageGb` is positive, evicts remaining tiles oldest-first until
 *    total stored blob size is within the configured gigabyte cap.
 *
 * Displays an Obsidian `Notice` if at least one tile is removed.
 *
 * @param settings Current plugin settings containing `mapSources`, `offlineMaxTileAgeMonths`, and `offlineMaxStorageGb`.
 * @returns Promise resolving to `0` immediately when both retention limits are disabled, or `undefined` after completing the purge pass.
 */
export async function purgeTilesBySettings(settings: PluginSettings) {
    if (
        settings.offlineMaxTileAgeMonths === 0 &&
        settings.offlineMaxStorageGb === 0
    )
        return 0;
    const allTiles: StoredTile[] = [];
    let numPurged = 0;
    let totalSize = 0;
    const sources = settings.mapSources;
    // Use today's midnight as the reference time, rather than the actual time right now, in order to do this purging
    // just once per day rather than multiple times a day.
    const now = new Date();
    now.setHours(0, 0, 0, 0);
    const todayMidnight = now.getTime();
    for (const mapSource of sources) {
        if (
            isVectorTileSource(mapSource) ||
            !/^https?:\/\//i.test(mapSource.urlLight ?? '')
        ) {
            continue;
        }
        const url = mapSource.urlLight;
        const storageInfo = await getStorageInfo(url);
        for (const tile of storageInfo) {
            const tileTime = tile.createdAt;
            const monthsAgo =
                (todayMidnight - tileTime) / (1000 * 60 * 60 * 24 * 30);
            if (
                settings.offlineMaxTileAgeMonths > 0 &&
                monthsAgo > settings.offlineMaxTileAgeMonths
            ) {
                await removeTile(tile.key);
                numPurged++;
            } else {
                allTiles.push(tile);
                totalSize += tile.blob.size;
            }
        }
    }
    if (settings.offlineMaxStorageGb > 0) {
        allTiles.sort((a, b) => a.createdAt - b.createdAt);
        // Remove oldest tiles until we're under the storage limit
        while (
            totalSize > settings.offlineMaxStorageGb * 1024 * 1024 * 1024 &&
            allTiles.length > 0
        ) {
            const oldestTile = allTiles.shift();
            totalSize -= oldestTile.blob.size;
            await removeTile(oldestTile.key);
            numPurged++;
        }
    }
    if (numPurged > 0)
        new Notice(
            `Map View removed ${numPurged} old offline tiles according to the settings.`,
        );
}
