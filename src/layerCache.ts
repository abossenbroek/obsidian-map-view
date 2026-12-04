/**
 * @module layerCache
 * Dual-indexed in-memory store of `BaseGeoLayer` instances keyed both by deterministic
 * layer ID (`layersMap`) and by containing vault file path (`layersByFilePath`) for fast
 * incremental updates on Obsidian vault change and rename events.
 */

import { BaseGeoLayer, type LayersMap } from 'src/baseGeoLayer';

/**
 * In-memory cache of geographic layers maintaining synchronized lookups by layer ID
 * and by source file path.
 */
export class LayerCache {
    private layersMap: LayersMap = new Map();
    private layersByFilePath: Record<string, BaseGeoLayer[]> = {};

    /**
     * Create an empty `LayerCache`, or shallow-clone the structure of an existing cache.
     * When `other` is provided, the ID map and per-file arrays are copied while referencing
     * the same underlying `BaseGeoLayer` instances.
     * @param other Optional existing `LayerCache` to clone.
     */
    constructor(other?: LayerCache) {
        if (other) {
            this.layersMap = new Map(other.layersMap);
            // Deep copy the layersByFilePath object
            this.layersByFilePath = {};
            for (const filePath in other.layersByFilePath) {
                this.layersByFilePath[filePath] = [
                    ...other.layersByFilePath[filePath],
                ];
            }
        }
    }

    /**
     * Iterate over every cached geographic layer across all files.
     * @returns A map value iterator yielding all stored `BaseGeoLayer` instances.
     */
    get layers(): MapIterator<BaseGeoLayer> {
        return this.layersMap.values();
    }

    /**
     * Retrieve an iterator over all cached layers originating from a specific vault file.
     * @param filePath Vault-relative path of the file (matching `TFile.path`).
     * @returns An iterator over the file's layers, or an empty iterator if none are cached.
     */
    public getLayersByFile(filePath: string): MapIterator<BaseGeoLayer> {
        return this.layersByFilePath[filePath]?.values() ?? [].values();
    }

    /**
     * Direct access to the underlying ID-keyed map.
     * @returns The internal `LayersMap` storing layers by `BaseGeoLayer.id`.
     */
    get map(): LayersMap {
        return this.layersMap;
    }

    /**
     * Total number of layers currently stored in the cache.
     * @returns Count of entries in the ID map.
     */
    get size() {
        return this.layersMap.size;
    }

    /**
     * Look up a single layer by its deterministic ID.
     * @param layerId Identifier matching `BaseGeoLayer.id`.
     * @returns The matching `BaseGeoLayer`, or `undefined` if not present.
     */
    public get(layerId: string) {
        return this.layersMap.get(layerId);
    }

    /**
     * Find the first cached layer whose inline `extraName` or containing file basename matches `name`.
     * @param name Exact layer display name or file basename to search for.
     * @returns The first matching `BaseGeoLayer`, or `null` if no match exists.
     */
    public findName(name: string) {
        for (const layer of this.layersMap.values()) {
            if (
                (layer.extraName && layer.extraName === name) ||
                layer.file.basename === name
            ) {
                return layer;
            }
        }
        return null;
    }

    /**
     * Insert a layer into both the ID index and the per-file index.
     * Assumes `layer.id` is not already present; logs an error if a collision occurs and overwrites the ID slot.
     * @param layer The geographic layer to cache.
     */
    public add(layer: BaseGeoLayer) {
        if (this.layersMap.get(layer.id))
            console.error(
                `Layer with ID ${layer.id} already in LayersCache! details:`,
                this.layersMap.get(layer.id),
            );
        this.layersMap.set(layer.id, layer);
        const filePath = layer.file.path;
        if (!this.layersByFilePath[filePath]) {
            this.layersByFilePath[filePath] = [];
        }
        this.layersByFilePath[filePath].push(layer);
    }

    /**
     * Remove a single layer by ID from both the ID index and its file bucket.
     * Assumes `layerId` exists in the cache.
     * @param layerId Identifier of the layer to delete.
     */
    public delete(layerId: string) {
        const filePath = this.layersMap.get(layerId).file.path;
        this.layersMap.delete(layerId);
        this.layersByFilePath[filePath] = this.layersByFilePath[
            filePath
        ].filter((l) => l.id !== layerId);
    }

    /**
     * Remove every cached layer belonging to a given vault file path.
     * @param filePath Vault-relative path of the file whose layers should be purged.
     */
    public deleteAllFromFile(filePath: string) {
        const layersOfFile = this.layersByFilePath[filePath];
        if (layersOfFile) {
            for (const layer of layersOfFile) this.layersMap.delete(layer.id);
            this.layersByFilePath[filePath] = [];
        }
    }

    /**
     * Re-key the per-file layer bucket after Obsidian signals that a vault file was renamed.
     * Callers are expected to also update each layer's `file` reference via `renameContainingFile`.
     * @param oldPath Previous vault-relative path of the renamed file.
     * @param newPath New vault-relative path of the renamed file.
     */
    public renameFile(oldPath: string, newPath: string) {
        this.layersByFilePath[newPath] = this.layersByFilePath[oldPath];
        this.layersByFilePath[oldPath] = [];
    }

    /**
     * Check whether at least one layer is currently cached for a given vault file path.
     * @param filePath Vault-relative path of the file to inspect.
     * @returns `true` if one or more layers exist for `filePath`; otherwise `false`.
     */
    public hasLayersFromFile(filePath: string) {
        return this.layersByFilePath[filePath]?.length > 0;
    }

    /**
     * Remove all entries from both the ID map and the per-file lookup table.
     */
    public clear() {
        this.layersMap.clear();
        this.layersByFilePath = {};
    }
}
