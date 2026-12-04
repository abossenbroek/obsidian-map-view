/**
 * @module floatingPath
 * Lightweight `BaseGeoLayer` wrapper for transient GeoJSON paths (such as calculated
 * turn-by-turn routes) that are displayed on a map without being persisted as regular note layers.
 */

import * as leaflet from 'leaflet';
import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';
import { type GeoJSON } from 'geojson';
import { TFile } from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import { type RoutingResult } from 'src/routing';

/**
 * Represents a path that is not stored in a note in the regular Map View manner,
 * such as a dynamically calculated route.
 *
 * Unlike {@link GeoJsonLayer}, a floating path corresponds to a single GeoJSON payload and
 * Leaflet layer via {@link geoLayer} rather than the per-container {@link geoLayers} map.
 */
export class FloatingPath extends BaseGeoLayer {
    /** Unused per-container map (`null` because a floating path owns a single {@link geoLayer}). */
    public geoLayers: Map<number, leaflet.Layer> = null;
    /** The Leaflet layer rendering this floating path, if already instantiated. */
    public geoLayer: leaflet.Layer;
    /** GeoJSON geometry or feature collection describing the path. */
    public geojson: GeoJSON;
    /** Optional title shown in popups or route summary UI. */
    public header: string;
    /** Optional description shown in popups or route summary UI. */
    public description: string;
    /** Optional routing engine metadata (distance, duration, waypoints) attached to the path. */
    public routingResult: RoutingResult;

    /**
     * Construct a new `FloatingPath` wrapping a GeoJSON payload.
     * @param file Optional vault file associated with the path, or `null` for ephemeral routes.
     * @param geojson GeoJSON object defining the path geometry.
     * @param existingLayer Optional pre-created Leaflet layer to bind to {@link geoLayer}.
     */
    constructor(file: TFile, geojson: GeoJSON, existingLayer?: leaflet.Layer) {
        super(file);
        this.layerType = 'floatingPath';
        this.geoLayer = existingLayer;
        this.geojson = geojson;
        this.generateId();
    }

    /**
     * Set an empty identifier string because floating paths are not indexed in `LayerCache`.
     */
    generateId() {
        // Not really used
        this.id = '';
    }

    /**
     * Extract the southwest and northeast corners from the first bounded Leaflet layer in {@link geoLayers}.
     * @returns A two-element `[southWest, northEast]` coordinate array when valid bounds exist, or an empty array otherwise.
     */
    getBounds(): leaflet.LatLng[] {
        if (this.geoLayers && this.geoLayers.size > 0) {
            for (const firstLayer of this.geoLayers.values()) {
                if (
                    firstLayer &&
                    'getBounds' in firstLayer &&
                    typeof firstLayer.getBounds === 'function'
                ) {
                    const bounds = (
                        firstLayer as leaflet.FeatureGroup
                    ).getBounds();
                    if (bounds?.isValid()) {
                        return [bounds.getSouthWest(), bounds.getNorthEast()];
                    }
                }
                break;
            }
        }
        return [];
    }

    /**
     * Compare two layers by floating-path type, GeoJSON reference, and Leaflet layer identity.
     * @param other Another geographic layer to compare against.
     * @returns `true` if `other` is a `FloatingPath` referencing the same `geojson` and `geoLayer`; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof FloatingPath &&
            other.geojson === this.geojson &&
            other.geoLayer === this.geoLayer
        );
    }
}
