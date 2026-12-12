<script lang="ts">
    import { Modal, Notice, App, setIcon } from 'obsidian';
    import {
        isVectorTileSource,
        type PluginSettings,
        type TileSource,
    } from '../settings';
    import type MapViewPlugin from '../main';
    import { SvelteModal } from '../svelte';
    import OfflineNewJobDialog from './OfflineNewJobDialog.svelte';
    import OfflinePurgeDialog from './OfflinePurgeDialog.svelte';
    import type { MapContainer } from '../mapContainer';
    import type { GeoLatLngBounds } from '../geo/latLng';
    import * as offlineTiles from '../offlineTiles.svelte';

    let { plugin, app, close, settings, mapContainer, tileSource } = $props<{
        plugin: MapViewPlugin;
        app: App;
        close: () => void;
        settings: PluginSettings;
        mapContainer: MapContainer;
        tileSource?: TileSource;
    }>();

    interface DownloadedLayerInfo {
        url: string;
        urlTemplate: string;
        tiles: number;
        totalSize: number;
        oldestTile?: number;
    }

    const manager = offlineTiles.getOfflineTilesManager();
    let downloadedTiles: DownloadedLayerInfo[] = $state([]);

    function lucideIcon(node: HTMLElement, name: string) {
        setIcon(node, name);
        return {
            update(next: string) {
                node.empty();
                setIcon(node, next);
            },
        };
    }

    function confirmDelete(message: string): Promise<boolean> {
        return new Promise((resolve) => {
            let resolved = false;
            const modal = new Modal(app);
            modal.contentEl.createEl('p', { text: message });
            const buttonRow = modal.contentEl.createDiv({
                cls: 'modal-button-container',
            });
            const cancelBtn = buttonRow.createEl('button', {
                text: 'Cancel',
            });
            cancelBtn.addEventListener('click', () => {
                resolved = true;
                modal.close();
                resolve(false);
            });
            const deleteBtn = buttonRow.createEl('button', {
                text: 'Delete',
                cls: 'mod-warning',
            });
            deleteBtn.addEventListener('click', () => {
                resolved = true;
                modal.close();
                resolve(true);
            });
            modal.onClose = () => {
                if (!resolved) resolve(false);
            };
            modal.open();
        });
    }

    async function getDownloadedTiles() {
        await manager.refreshStats();
        const bySource = manager.storedBySource;
        const seen = new Set<string>();
        const layers: DownloadedLayerInfo[] = [];

        for (const mapSource of settings.mapSources) {
            if (
                isVectorTileSource(mapSource) ||
                !/^https?:\/\//i.test(mapSource.urlLight ?? '')
            ) {
                continue;
            }
            const candidates = [mapSource.urlLight];
            if (
                mapSource.urlDark &&
                /^https?:\/\//i.test(mapSource.urlDark) &&
                mapSource.urlDark !== mapSource.urlLight
            ) {
                candidates.push(mapSource.urlDark);
            }
            for (const url of candidates) {
                if (seen.has(url)) continue;
                seen.add(url);
                const summary = bySource[url];
                if (summary && summary.count > 0) {
                    layers.push({
                        url: offlineTiles.formatSourceHostname(url),
                        urlTemplate: url,
                        tiles: summary.count,
                        totalSize: summary.bytes,
                        oldestTile: summary.oldestCachedAt,
                    });
                }
            }
        }

        // Include any cached raster source buckets whose templates were removed from settings.
        for (const [sourceId, summary] of Object.entries(bySource)) {
            if (seen.has(sourceId) || summary.count <= 0) continue;
            layers.push({
                url: offlineTiles.formatSourceHostname(sourceId),
                urlTemplate: sourceId,
                tiles: summary.count,
                totalSize: summary.bytes,
                oldestTile: summary.oldestCachedAt,
            });
        }

        downloadedTiles = layers;
    }

    void getDownloadedTiles();

    function openPurgeDialog(layer: DownloadedLayerInfo) {
        const dialog = new SvelteModal(
            OfflinePurgeDialog,
            app,
            plugin,
            settings,
            {
                urlTemplate: layer.urlTemplate,
                beforeClose: () => {
                    void getDownloadedTiles();
                },
            },
        );
        dialog.open();
    }

    async function deleteDownload(layer: DownloadedLayerInfo) {
        if (
            !(await confirmDelete(
                'This will delete all the tiles for the selected URL, are you sure?',
            ))
        )
            return;
        await manager.purgeTiles({ sourceId: layer.urlTemplate });
        await getDownloadedTiles();
        mapContainer.refreshMap();
    }

    function openNewDownloadDialog() {
        const activeSource = tileSource ?? mapContainer.getMapSource();
        if (
            !activeSource ||
            isVectorTileSource(activeSource) ||
            !/^https?:\/\//i.test(activeSource.urlLight ?? '')
        ) {
            new Notice(
                'Offline tile download requires an active raster tile source.',
            );
            return;
        }
        const viewport = offlineTiles.getViewportFromMapContainer(mapContainer);
        if (!viewport) {
            new Notice('Map viewport bounds are not available yet.');
            return;
        }
        const dialog = new SvelteModal(
            OfflineNewJobDialog,
            app,
            plugin,
            settings,
            {
                bounds: viewport.bounds,
                currentZoom: viewport.zoom,
                urlTemplate: activeSource.urlLight,
                sourceName: activeSource.name,
                onStart: (options: {
                    bounds: GeoLatLngBounds;
                    minZoom: number;
                    maxZoom: number;
                    skipExisting: boolean;
                    requestsPerSecond: number;
                }) =>
                    startJob(
                        activeSource,
                        options.bounds,
                        options.minZoom,
                        options.maxZoom,
                        options.skipExisting,
                        options.requestsPerSecond,
                    ),
            },
        );
        dialog.open();
    }

    function startJob(
        source: TileSource,
        bounds: GeoLatLngBounds,
        minZoom: number,
        maxZoom: number,
        skipExisting: boolean,
        requestsPerSecond: number,
    ) {
        manager.startDownloadJob({
            urlTemplate: source.urlLight,
            sourceName: source.name,
            bounds,
            minZoom,
            maxZoom,
            skipExisting,
            requestsPerSecond,
            offlineOnly: source.offlineOnly,
            onFinish: async () => {
                await getDownloadedTiles();
                mapContainer.refreshMap();
                // The job runs in offlineTiles.svelte.ts regardless of whether this dialog stays open.
                // Notify the user if the dialog was already closed when the job completes.
                if (
                    !activeDocument.body.contains(
                        activeDocument.querySelector('.offline-manager'),
                    )
                ) {
                    new Notice(
                        'Map View: an offline background download has finished.',
                    );
                }
            },
        });
    }
</script>

<div class="offline-manager">
    <div class="setting-item-container">
        <div class="setting-item-heading">
            Downloaded Tiles
            {#if manager.totalStoredTiles > 0}
                ({manager.totalStoredTiles} tiles, {(
                    manager.totalStoredBytes /
                    (1024 * 1024)
                ).toFixed(1)}MB)
            {/if}
        </div>
        {#if downloadedTiles.length > 0}
            {#each downloadedTiles as layer (layer.urlTemplate)}
                <div class="setting-item">
                    <div class="setting-item-info">
                        <div class="setting-item-name">{layer.url}</div>
                        <div class="setting-item-description">
                            {layer.tiles} tiles, total
                            <b
                                >{(layer.totalSize / (1024 * 1024)).toFixed(
                                    1,
                                )}MB</b
                            >.
                            {#if layer.oldestTile !== undefined}
                                <br />
                                Oldest tile is from {new Date(layer.oldestTile)
                                    .toISOString()
                                    .split('T')[0]}.
                            {/if}
                        </div>
                    </div>
                    <div class="setting-item-control">
                        <button onclick={() => openPurgeDialog(layer)}>
                            Purge old...
                        </button>
                        <button
                            class="mod-warning"
                            onclick={() => deleteDownload(layer)}
                        >
                            Delete
                        </button>
                    </div>
                </div>
            {/each}
        {:else}
            <div class="setting-item">
                <div class="setting-item-info">
                    <div class="setting-item-name">
                        No tiles were downloaded yet.
                    </div>
                    <div class="setting-item-description">
                        {#if manager.jobs.length > 0}
                            Once the ongoing job(s) finish, you will see them
                            here.
                        {:else}
                            You can make the current view available offline
                            using the button below.
                        {/if}
                    </div>
                </div>
            </div>
        {/if}
    </div>

    <div class="info-container">
        <div class="info-icon" use:lucideIcon={'info'}></div>
        <p>
            You can see a visualization of your offline tiles using the
            "Highlight Offline Tiles" option in the Map View context menu.
        </p>
    </div>
    {#if manager.jobs.length > 0}
        <div class="setting-item">
            <div class="setting-item-name"><b>Ongoing Downloads</b></div>
        </div>
        <div class="jobs-container">
            {#each manager.jobs as job (job.id)}
                <div class="setting-item">
                    <div class="setting-item-info">
                        <div class="setting-item-name">{job.name}</div>
                        <div class="setting-item-description">
                            <span>Progress: {Math.round(job.progress)}%</span>
                        </div>
                    </div>
                    <div class="setting-item-control">
                        <button onclick={() => manager.cancelJob(job.id)}>
                            Cancel
                        </button>
                    </div>
                </div>
            {/each}
            <div class="info-container">
                <div class="info-icon" use:lucideIcon={'info'}></div>
                <p>
                    Downloads will continue in the background whether or not
                    this dialog is open.
                </p>
            </div>
        </div>
    {/if}

    <div class="setting-item">
        <div class="setting-item-control">
            <button class="mod-cta" onclick={openNewDownloadDialog}>
                Download Tiles...
            </button>
        </div>
    </div>
</div>

<style>
    .offline-manager {
        padding: var(--size-4-2);
    }

    .jobs-container {
        margin-bottom: var(--size-4-2);
    }

    .info-container {
        display: flex;
        align-items: center;
        gap: var(--size-4-2);
        color: var(--text-muted);
    }

    .info-icon {
        width: 16px;
        height: 16px;
    }
</style>
