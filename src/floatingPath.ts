/**
 * @module floatingPath
 * Lightweight, pure-WebGL `BaseGeoLayer` descriptor for transient GeoJSON paths
 * (such as calculated turn-by-turn routes) rendered by `GeoJsonGpuLayer` /
 * `MarkerClusterGpuLayer` without being persisted as regular note layers.
 */

import type { FeatureCollection, GeoJSON } from 'geojson';
import { TFile } from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import { type GeoLatLngBounds } from 'src/geo/latLng';
import { type VectorPathStyle } from 'src/geo/pathStyle';
import {
    computeGeoJsonBounds,
    normalizeToFeatureCollection,
} from 'src/geojsonLayer';
import { type RoutingResult } from 'src/routing';

/**
 * Pure geographic descriptor for a transient path not stored in a note in the regular
 * Map View manner (most notably a dynamically calculated turn-by-turn route).
 */
export class FloatingPath extends BaseGeoLayer {
    /** Normalized GeoJSON `FeatureCollection` describing the path geometry. */
    public geojson: FeatureCollection;
    /** Engine-agnostic vector stroke/fill styling options for GPU rendering. */
    public pathOptions: VectorPathStyle = {};
    /** Optional title shown in popups or route summary UI. */
    public header: string = '';
    /** Optional description shown in popups or route summary UI. */
    public description: string = '';
    /** Optional routing engine metadata (distance, duration, waypoints) attached to the path. */
    public routingResult?: RoutingResult;

    /**
     * Construct a new `FloatingPath` wrapping a GeoJSON payload.
     * @param file Optional vault file associated with the path, or `null` for ephemeral routes.
     * @param geojson GeoJSON object defining the path geometry (normalized to a `FeatureCollection`).
     * @param pathOptions Optional engine-agnostic vector styling options.
     */
    constructor(
        file: TFile | null,
        geojson: GeoJSON,
        pathOptions?: VectorPathStyle,
    ) {
        super(file);
        this.layerType = 'floatingPath';
        this.geojson = normalizeToFeatureCollection(geojson);
        this.pathOptions = pathOptions ?? {};
        this.bounds = computeGeoJsonBounds(this.geojson) ?? undefined;
        this.generateId();
    }

    /**
     * Set an empty identifier string because floating paths are not indexed in `LayerCache`.
     */
    generateId() {
        this.id = '';
    }

    /**
     * Compute the WGS84 {@link GeoLatLngBounds} enclosing all finite coordinates in {@link geojson}.
     * @returns Valid {@link GeoLatLngBounds}, or `null` when no finite coordinates exist.
     */
    getBounds(): GeoLatLngBounds | null {
        const computed = computeGeoJsonBounds(this.geojson);
        this.bounds = computed ?? undefined;
        return computed;
    }

    /**
     * Compare two layers by floating-path type, GeoJSON payload reference, and metadata.
     * @param other Another geographic layer to compare against.
     * @returns `true` if `other` is a `FloatingPath` referencing the same `geojson` and metadata; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof FloatingPath &&
            other.geojson === this.geojson &&
            other.header === this.header &&
            other.description === this.description
        );
    }
}
