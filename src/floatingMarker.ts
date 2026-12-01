/**
 * @module floatingMarker
 * Lightweight `BaseGeoLayer` wrapper for ephemeral or embedded point markers (such as
 * waypoints nested inside a GeoJSON/GPX layer) that are not backed by standard frontmatter
 * or inline note geolocations.
 */

import * as leaflet from 'leaflet';
import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';
import { TFile } from 'obsidian';

import { BaseGeoLayer } from 'src/baseGeoLayer';

/**
 * Represents a point marker that is not stored in a note in the regular Map View manner,
 * most notably an internal waypoint created from a GeoJSON or GPX feature.
 *
 * Unlike {@link FileMarker}, a floating marker is bound to a single Leaflet layer instance
 * via {@link geoLayer} rather than the per-container {@link geoLayers} map.
 */
export class FloatingMarker extends BaseGeoLayer {
    /** Unused per-container map (`null` because a floating marker owns a single {@link geoLayer}). */
    public geoLayers: Map<number, leaflet.Layer> = null;
    /** The underlying Leaflet marker or vector layer bound to this floating marker. */
    public geoLayer: leaflet.Layer;
    /** Geographic coordinate of the floating marker. */
    public location: leaflet.LatLng;
    /** Optional heading/title displayed in the marker's popup or preview. */
    public header: string;
    /** Optional descriptive body text displayed in the marker's popup or preview. */
    public description: string;

    /**
     * Construct a new `FloatingMarker` associated with an optional source file.
     * @param file The vault file from which the floating marker originated, if any.
     * @param _existingMarker Reserved Leaflet marker parameter (unused by the constructor; callers assign {@link geoLayer} directly).
     */
    constructor(file: TFile, _existingMarker: leaflet.Marker) {
        super(file);
        this.layerType = 'floatingMarker';
        this.generateId();
    }

    /**
     * Set an empty identifier string because floating markers are not indexed in `LayerCache`.
     */
    generateId() {
        // Not really used
        this.id = '';
    }

    /**
     * Return this floating marker's coordinate as a single-element bounds array.
     * @returns A one-element array containing {@link location}.
     */
    getBounds(): leaflet.LatLng[] {
        return [this.location];
    }

    /**
     * Compare two layers by floating-marker type and underlying Leaflet layer reference.
     * @param other Another geographic layer to compare against.
     * @returns `true` if `other` is a `FloatingMarker` wrapping the same Leaflet layer instance; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        return (
            other instanceof FloatingMarker && other.geoLayer == this.geoLayer
        );
    }
}
