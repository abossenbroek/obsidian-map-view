/**
 * @module clusterPickerTypes
 *
 * Shared TypeScript interfaces for the interactive stacked-marker cluster picker
 * popup rendered when clicking co-located or stacked marker clusters.
 */

import type * as leaflet from 'leaflet';
import type { BaseGeoLayer } from 'src/baseGeoLayer';

/**
 * Single selectable marker entry displayed inside `ClusterPickerPopup.svelte`.
 */
export interface ClusterPickerItem {
    /** Stable unique identifier used as the Svelte list key and option identity. */
    id: string;
    /** Primary display title shown for the marker (e.g. note title or inline label). */
    title: string;
    /** Optional secondary subtitle (e.g. vault folder path or inline note snippet). */
    subtitle?: string;
    /** Optional list of tags associated with the marker (up to 3 compact pills shown). */
    tags?: string[];
    /** Optional representative CSS color for the row swatch dot. */
    color?: string;
    /** Optional marker icon HTML fragment rendered inside the row icon slot. */
    iconHtml?: string;
    /** Underlying Leaflet marker/layer belonging to the cluster. */
    marker: leaflet.Layer;
    /** Optional Map View `BaseGeoLayer` (e.g. `FileMarker`) backing this marker. */
    geoLayer?: BaseGeoLayer;
}
