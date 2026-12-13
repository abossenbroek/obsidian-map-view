/**
 * @module floatingMarker
 * Lightweight, pure-WebGL `BaseGeoLayer` descriptor for ephemeral or embedded point markers
 * (such as search pins or waypoints nested inside a GeoJSON/GPX layer) rendered by
 * `MarkerClusterGpuLayer` without being stored as regular note geolocations.
 */

import { TFile } from 'obsidian';

import { BaseGeoLayer } from 'src/baseGeoLayer';
import { GeoLatLng, GeoLatLngBounds, type LatLngInput } from 'src/geo/latLng';
import { type IconOptions } from 'src/markerIcons';
import { type IconBadgeOptions } from 'src/settings';

/**
 * Pure geographic descriptor for a point marker not backed by a standard note geolocation
 * (for example, an ephemeral search pin or waypoint from a GPX/GeoJSON layer).
 */
export class FloatingMarker extends BaseGeoLayer {
    /** Geographic coordinate of the floating marker. */
    public location: GeoLatLng;
    /** Optional icon styling descriptor rendered by `MarkerClusterGpuLayer`. */
    public iconOptions?: IconOptions;
    /** Optional corner badge descriptors rendered alongside the pin. */
    public badgeOptions?: IconBadgeOptions[];
    /** Optional heading/title displayed in the marker's popup or preview. */
    public header: string = '';
    /** Optional descriptive body text displayed in the marker's popup or preview. */
    public description: string = '';

    /**
     * Construct a new `FloatingMarker` associated with an optional source file and coordinate.
     * @param file The vault file from which the floating marker originated, or `null` if ephemeral.
     * @param location Optional WGS84 coordinate for this floating marker.
     * @param iconOptions Optional marker icon options for GPU sprite rendering.
     */
    constructor(
        file: TFile | null,
        location?: GeoLatLng | LatLngInput | null,
        iconOptions?: IconOptions,
    ) {
        super(file);
        this.layerType = 'floatingMarker';
        if (location) {
            this.location =
                location instanceof GeoLatLng
                    ? location
                    : GeoLatLng.from(location);
            this.bounds = GeoLatLng.isFinite(this.location)
                ? new GeoLatLngBounds(this.location, this.location)
                : undefined;
        }
        this.iconOptions = iconOptions;
        this.generateId();
    }

    /**
     * Assign a deterministic floating identifier derived from coordinates when present,
     * or an empty string for unpositioned ephemeral markers.
     */
    generateId() {
        if (this.location && GeoLatLng.isFinite(this.location)) {
            this.id = `floating:${this.location.lat},${this.location.lng}`;
        } else {
            this.id = '';
        }
    }

    /**
     * Return a single-point {@link GeoLatLngBounds} enclosing this floating marker's coordinate.
     * @returns Valid {@link GeoLatLngBounds}, or `null` when {@link location} is unset or non-finite.
     */
    getBounds(): GeoLatLngBounds | null {
        if (!this.location || !GeoLatLng.isFinite(this.location)) {
            return null;
        }
        return new GeoLatLngBounds(this.location, this.location);
    }

    /**
     * Compare two layers by floating-marker type, coordinate equality, and popup metadata.
     * @param other Another geographic layer to compare against.
     * @returns `true` if `other` is a `FloatingMarker` at the same location with identical metadata; otherwise `false`.
     */
    isSame(other: BaseGeoLayer): boolean {
        if (!(other instanceof FloatingMarker)) return false;
        const sameLoc =
            this.location && other.location
                ? this.location.equals(other.location)
                : this.location === other.location;
        return (
            sameLoc &&
            this.header === other.header &&
            this.description === other.description
        );
    }
}
