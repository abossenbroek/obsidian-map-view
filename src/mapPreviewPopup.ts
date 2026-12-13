/**
 * @module mapPreviewPopup
 * Ephemeral hover-preview popover for inline `geo:` links, rendering a minimal
 * non-animated `EmbeddedMap` anchored via Popper.js with automatic teardown
 * when the hovered link leaves the DOM or becomes hidden.
 */

import { createPopper, type Instance as PopperInstance } from '@popperjs/core';
import { App } from 'obsidian';
import { EmbeddedMap } from 'src/embeddedMap';
import { GeoLatLng } from 'src/geo/latLng';
import { type MapState, mergeStates } from 'src/mapState';
import { type PluginSettings } from 'src/settings';
import MapViewPlugin from './main';

/**
 * Single-use hover preview popover for a geolocation link.
 *
 * Each hover creates a fresh `MapPreviewPopup` and embedded WebGL map instance
 * (rather than recycling one) to avoid visual flashes of the previous location
 * when moving quickly between links.
 */
export class MapPreviewPopup {
    private popupDiv: HTMLDivElement = null;
    private mapDiv: HTMLDivElement = null;
    private map: EmbeddedMap = null;
    private targetElement: HTMLElement = null;
    private popupObserver: MutationObserver = null;
    private settings: PluginSettings;
    private plugin: MapViewPlugin;
    private app: App;
    private popperInstance: PopperInstance;

    /**
     * Allocates the popover container on `activeDocument.body` and creates a
     * stripped-down, animation-free `EmbeddedMap` inside it.
     *
     * @param settings Global plugin settings.
     * @param plugin Owning `MapViewPlugin` instance.
     * @param app Obsidian `App` instance.
     */
    constructor(settings: PluginSettings, plugin: MapViewPlugin, app: App) {
        this.settings = settings;
        this.plugin = plugin;
        this.app = app;

        this.popupDiv = activeDocument.body.createDiv('map-preview-popup');
        this.mapDiv = this.popupDiv.createDiv('map-preview-popup-map');
        this.popupDiv.addClasses(['popover', 'hover-popup']);
        this.map = new EmbeddedMap(
            this.mapDiv,
            null,
            this.app,
            this.settings,
            this.plugin,
            {
                showMinimizeButton: false,
                showZoomButtons: false,
                showMapControls: false,
                showEmbeddedControls: false,
                showOpenButton: false,
                skipAnimations: true,
            },
        );
    }

    /**
     * Positions and opens the preview popover anchored to the hovered link,
     * observes the target's owning document (popout-safe) for detachment or
     * hiding, opens the embedded map centered on `(lat, lng)` at
     * `zoomOnGeolinkPreview`, and highlights `markerId` if found.
     *
     * @param event Pointer/mouse hover event whose `targetNode` anchors Popper placement.
     * @param _documentLocation Character offset of the link in the document (unused).
     * @param markerId Optional marker ID to highlight once layers finish loading.
     * @param lat Latitude string parsed with `parseFloat`.
     * @param lng Longitude string parsed with `parseFloat`.
     * @returns Promise resolving after the map opens and optional highlight is applied.
     */
    async open(
        event: PointerEvent,
        _documentLocation: number,
        markerId: string,
        lat: string,
        lng: string,
    ) {
        // We don't know how to place the element
        const target = event.targetNode;
        if (!target?.instanceOf(HTMLElement)) return;
        this.targetElement = target;

        // This causes some recalculation of the DOM which for some reason is required to make the animations
        // work as expected
        void this.popupDiv.offsetWidth;
        // This makes sure that we know to close the popup not only when the mouse leaves it, but also when
        // the target element (i.e. the link that caused the popup) is removed from the document, e.g. when
        // the user opens another file or something else happens to the view
        const targetDoc = this.targetElement.doc;
        this.popupObserver = new MutationObserver((_mutations) => {
            if (
                !this.targetElement ||
                !targetDoc.body.contains(this.targetElement) ||
                this.isElementHidden(this.targetElement)
            ) {
                this.close(null);
            }
        });
        this.popupObserver.observe(targetDoc.body, {
            childList: true,
            subtree: true,
        });

        this.popperInstance = createPopper(target, this.popupDiv, {
            placement: 'bottom-start',
        });
        await this.popperInstance.update();
        this.popupDiv.addClass('show');

        const state: Partial<MapState> = {
            mapCenter: new GeoLatLng(parseFloat(lat), parseFloat(lng)),
            mapZoom: this.settings.zoomOnGeolinkPreview,
            embeddedHeight: 0,
        };
        await this.map.open(mergeStates(this.settings.defaultState, state));
        const marker = markerId
            ? this.map.mapContainer?.findMarkerById(markerId)
            : null;
        if (marker) this.map.mapContainer.setHighlight(marker);
    }

    /**
     * Hides the popover, disconnects the `MutationObserver`, destroys the Popper
     * instance, closes the embedded map, and removes the popover element from the
     * DOM after a 1-second delay to allow CSS fadeout animations to complete.
     *
     * @param _event Triggering pointer event or `null` when closed programmatically.
     */
    close(_event: PointerEvent) {
        this.popupDiv?.removeClass('show');
        this.popupObserver?.disconnect();
        this.popperInstance?.destroy();
        this.map?.close();
        // The animation makes it difficult to find the right time to clean up the popup div, so
        // we're just doing it a second after the popup closes
        window.setTimeout(() => {
            if (this.popupDiv)
                this.popupDiv.parentNode?.removeChild(this.popupDiv);
        }, 1000);
    }

    /**
     * Checks whether a DOM element is missing or visually hidden via computed CSS
     * (`display: none`, `visibility: hidden`, or `opacity: 0`).
     *
     * @param el Element to inspect.
     * @returns `true` if `el` is nullish or hidden; `false` otherwise.
     */
    isElementHidden(el: HTMLElement) {
        if (!el) {
            return true;
        }

        // Check if element is hidden by styles
        const style = window.getComputedStyle(el);
        return (
            style.display === 'none' ||
            style.visibility === 'hidden' ||
            style.opacity === '0'
        );
    }
}
