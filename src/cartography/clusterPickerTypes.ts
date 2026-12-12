/**
 * @module clusterPickerTypes
 *
 * Shared TypeScript interfaces for the interactive stacked-marker cluster picker
 * popup rendered when clicking co-located or stacked marker clusters.
 */

import type { BaseGeoLayer } from 'src/baseGeoLayer';
import type { FileMarker } from 'src/fileMarker';
import type { GeoLatLng } from 'src/geo/latLng';

/**
 * Single selectable marker entry displayed inside `ClusterPickerPopup.svelte`.
 */
export interface ClusterPickerItem {
    /** Stable unique identifier used as the Svelte list key and option identity. */
    id: string;
    /** Stable marker identifier backing this entry in the GPU cluster layer. */
    markerId: string;
    /** Primary display title shown for the marker (e.g. note title or inline label). */
    title: string;
    /** Optional secondary subtitle (e.g. vault folder path or inline note snippet). */
    subtitle?: string;
    /** Optional list of tags associated with the marker (up to 3 compact pills shown). */
    tags?: string[];
    /** Optional representative CSS color for the row swatch dot. */
    color?: string;
    /** Optional PNG data URL rendered synchronously via `SpriteAtlas` for the row icon slot. */
    iconDataUrl?: string | null;
    /** Optional sanitized marker icon HTML fragment rendered inside the row icon slot. */
    iconHtml?: string;
    /** Optional WGS84 coordinate of the marker. */
    location?: GeoLatLng;
    /** Optional Map View `FileMarker` backing this entry. */
    fileMarker?: FileMarker;
    /** Optional Map View `BaseGeoLayer` (e.g. `FileMarker`) backing this marker. */
    geoLayer?: BaseGeoLayer;
}
