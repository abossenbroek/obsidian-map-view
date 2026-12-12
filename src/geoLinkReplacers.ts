/**
 * @module geoLinkReplacers
 * CodeMirror 6 editor extensions and Reading View Markdown post-processor that turn
 * inline and front matter geolocations into interactive Map View chips.
 *
 * Security & architecture invariant:
 * - Editor decorations emit inert `data-mv-*` HTML attributes on `<a class="geolink">`
 *   marks and rely on a companion delegated `EditorView.domEventHandlers` extension
 *   (and direct `addEventListener` bindings in Reading View), avoiding inline JavaScript
 *   (`onclick`, `onmouseover`, etc.) attributes completely.
 */
import { type Extension, RangeSetBuilder } from '@codemirror/state';
import {
    Decoration,
    type DecorationSet,
    EditorView,
    type PluginValue,
    ViewPlugin,
    ViewUpdate,
} from '@codemirror/view';
import {
    editorInfoField,
    type MarkdownPostProcessorContext,
    MarkdownView,
} from 'obsidian';
import { generateMarkerId, matchInlineLocation } from './fileMarker';
import MapViewPlugin from './main';
import * as regex from './regex';

/**
 * CodeMirror `PluginValue` contract implemented by the geolink editor decoration plugin.
 */
export type GeoLinkReplacePlugin = PluginValue;

interface GeoLinkData {
    el: HTMLElement;
    from: number | null;
    markerId: string | null;
    lat: string;
    lng: string;
    name: string;
}

function isElement(target: EventTarget | null): target is Element {
    return (
        target !== null &&
        typeof target === 'object' &&
        'nodeType' in target &&
        (target as { nodeType: unknown }).nodeType === Node.ELEMENT_NODE &&
        typeof (target as { closest?: unknown }).closest === 'function'
    );
}

function isNodeInside(
    container: HTMLElement,
    target: EventTarget | null,
): boolean {
    return (
        target !== null &&
        typeof target === 'object' &&
        'nodeType' in target &&
        container.contains(target as Node)
    );
}

function getGeoLinkData(target: EventTarget | null): GeoLinkData | null {
    if (!isElement(target)) return null;
    const el = target.closest<HTMLElement>('[data-mv-lat][data-mv-lng]');
    if (!el) return null;
    const lat = el.dataset.mvLat;
    const lng = el.dataset.mvLng;
    if (!lat || !lng) return null;
    const rawFrom = el.dataset.mvFrom;
    const parsedFrom =
        rawFrom !== undefined && rawFrom !== '' ? Number(rawFrom) : null;
    return {
        el,
        from:
            parsedFrom !== null && Number.isFinite(parsedFrom)
                ? parsedFrom
                : null,
        markerId: el.dataset.mvMarkerId || null,
        lat,
        lng,
        name: el.dataset.mvName ?? '',
    };
}

/**
 * Creates the CodeMirror 6 `ViewPlugin` that scans only the visible editor viewport for
 * inline (`[name](geo:lat,lng)`) and front matter (`location:`) geolocations and marks them
 * with `<a class="geolink">` decorations carrying `data-mv-*` metadata attributes.
 *
 * Must be paired with {@link getLinkReplaceDomEventHandlers} so interactions are handled
 * via safe event delegation without inline JavaScript attributes. Produces an empty
 * decoration set when `mapViewPlugin.settings.handleGeolinksInNotes` is disabled.
 *
 * @param mapViewPlugin Active Map View plugin instance supplying settings.
 * @returns A CodeMirror `ViewPlugin` exposing the computed `DecorationSet`.
 */
export function getLinkReplaceEditorPlugin(mapViewPlugin: MapViewPlugin) {
    return ViewPlugin.fromClass(
        class implements GeoLinkReplacePlugin {
            view: EditorView;
            decorations: DecorationSet;
            active = false;
            mapViewPlugin: MapViewPlugin;

            constructor(view: EditorView) {
                this.mapViewPlugin = mapViewPlugin;
                this.decorations = this.buildDecorations(view);
            }

            update(vu: ViewUpdate) {
                if (vu.viewportChanged || vu.docChanged) {
                    this.decorations = this.buildDecorations(vu.view);
                }
            }

            /*
             * This basically searches the document (within the visible viewport) for inline and front matter
             * geolocations, and makes these links that Map View handles internally.
             */
            buildDecorations(view: EditorView) {
                const builder = new RangeSetBuilder<Decoration>();
                if (!this.mapViewPlugin.settings.handleGeolinksInNotes)
                    return builder.finish();
                if (view == null || view.state == null) return builder.finish();

                const matches: {
                    markerId: string;
                    lat: string;
                    lng: string;
                    from: number;
                    to: number;
                    name?: string;
                }[] = [];
                const viewport = view.viewport;
                // Make sure that only the visible area is searched, for performance reasons
                const text = view.state.doc.sliceString(
                    viewport.from,
                    viewport.to,
                );
                const editorInfo = view.state.field(editorInfoField);
                const fileName =
                    editorInfo instanceof MarkdownView
                        ? editorInfo?.file?.name
                        : null;
                // Search for inline geolocations
                const inlineMatches = matchInlineLocation(text);
                for (const match of inlineMatches) {
                    const lat = match.groups.lat;
                    const lng = match.groups.lng;
                    const name = match.groups.name;
                    if (
                        match.groups.link &&
                        match.groups.link.length > 0 &&
                        lat &&
                        lng
                    ) {
                        // For each such link we calculate the marker ID of Map View so it can find the relevant
                        // marker to highlight, and we then tell CodeMirror to add a "decoration" that modifies
                        // the DOM for the relevant mouse events.
                        const from = viewport.from + match.index;
                        const to = from + match.groups.link.length;
                        const markerId = generateMarkerId(
                            fileName,
                            lat,
                            lng,
                            from,
                            null,
                        );
                        matches.push({
                            markerId,
                            lat,
                            lng,
                            from,
                            to,
                            name,
                        });
                    }
                }
                // Now do the same for the document front matter -- convert it into a link
                const frontMatterBlock = regex.extractFrontMatterBlock(text);
                let frontMatterMatch = frontMatterBlock
                    ? frontMatterBlock.match(regex.FRONT_MATTER_LOCATION)
                    : null;
                if (frontMatterBlock && !frontMatterMatch)
                    frontMatterMatch = frontMatterBlock.match(
                        regex.FRONT_MATTER_LOCATION_V2,
                    );
                if (frontMatterBlock && !frontMatterMatch)
                    frontMatterMatch = frontMatterBlock.match(
                        regex.FRONT_MATTER_LOCATION_V3,
                    );
                if (frontMatterMatch) {
                    const lat = frontMatterMatch.groups.lat;
                    const lng = frontMatterMatch.groups.lng;
                    if (lat && lng) {
                        const from =
                            viewport.from +
                            frontMatterMatch.index +
                            frontMatterMatch.groups.header.length;
                        const to = from + frontMatterMatch.groups.loc.length;
                        const markerId = generateMarkerId(
                            fileName,
                            lat,
                            lng,
                            null,
                            null,
                        );
                        matches.push({
                            markerId,
                            lat,
                            lng,
                            from,
                            to,
                            name: fileName,
                        });
                    }
                }
                // The range builder needs the ranges sorted by 'from'
                matches.sort((a, b) => a.from - b.from);
                for (const match of matches) {
                    builder.add(
                        match.from,
                        match.to,
                        this.makeDecoration(
                            match.from,
                            match.to,
                            match.markerId,
                            match.lat,
                            match.lng,
                            match.name,
                        ),
                    );
                }
                return builder.finish();
            }

            makeDecoration(
                from: number,
                _to: number,
                markerId: string,
                lat: string,
                lng: string,
                name?: string,
            ) {
                return Decoration.mark({
                    tagName: 'a',
                    attributes: {
                        'data-mv-from': String(from),
                        'data-mv-marker-id': markerId,
                        'data-mv-lat': lat,
                        'data-mv-lng': lng,
                        'data-mv-name': name ?? '',
                    },
                    class: 'geolink',
                });
            }

            destroy() {}
        },
        { decorations: (v) => v.decorations },
    );
}

/**
 * Creates the companion CodeMirror 6 DOM event-delegation extension for geolink decorations
 * emitted by {@link getLinkReplaceEditorPlugin}.
 *
 * Reads `data-mv-from`, `data-mv-marker-id`, `data-mv-lat`, `data-mv-lng`, and `data-mv-name`
 * directly from the closest decorated ancestor instead of relying on inline JS handlers.
 * Delegates `click`, middle-button `auxclick`, `contextmenu`, `pointerdown`, `pointerup`,
 * `touchstart`, and hover preview `mouseover`/`mouseout` (guarded against child-node
 * boundary crossings via `isNodeInside`).
 *
 * @param mapViewPlugin Active Map View plugin instance receiving delegated geolink events.
 * @returns A CodeMirror `Extension` registering delegated DOM event handlers.
 */
export function getLinkReplaceDomEventHandlers(
    mapViewPlugin: MapViewPlugin,
): Extension {
    return EditorView.domEventHandlers({
        click(event: MouseEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            mapViewPlugin.openGeoLink(
                event,
                data.from,
                data.markerId,
                data.lat,
                data.lng,
            );
            return true;
        },
        auxclick(event: MouseEvent) {
            if (event.button !== 1) return false;
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            mapViewPlugin.openGeoLink(
                event,
                data.from,
                data.markerId,
                data.lat,
                data.lng,
            );
            return true;
        },
        contextmenu(event: MouseEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            return mapViewPlugin.openGeoLinkContextMenu(
                event,
                data.from,
                data.markerId,
                data.lat,
                data.lng,
                data.name,
            );
        },
        pointerdown(event: PointerEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            return mapViewPlugin.handleGeoLinkPointerDown(event);
        },
        pointerup(event: PointerEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            return mapViewPlugin.handleGeoLinkPointerUp(event);
        },
        touchstart(event: TouchEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            return mapViewPlugin.handleGeoLinkTouchStart(
                event,
                data.from,
                data.markerId,
                data.lat,
                data.lng,
            );
        },
        mouseover(event: MouseEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            if (isNodeInside(data.el, event.relatedTarget)) return false;
            mapViewPlugin.openGeoLinkPreview(
                event,
                data.from,
                data.markerId,
                data.lat,
                data.lng,
            );
            return false;
        },
        mouseout(event: MouseEvent) {
            const data = getGeoLinkData(event.target);
            if (!data) return false;
            if (isNodeInside(data.el, event.relatedTarget)) return false;
            mapViewPlugin.closeGeoLinkPreview();
            return false;
        },
    });
}

/**
 * Builds an Obsidian Markdown post-processor for Reading View that locates rendered
 * `<a href="geo:...">` links, stamps `data-mv-*` attributes, and binds direct DOM event
 * listeners (`click`, middle-click `auxclick`, `touchstart`, `mouseenter`, `mouseleave`,
 * and `contextmenu`) without inline JS handlers.
 *
 * Because Reading View DOM elements do not carry reliable source document offsets,
 * delegated callbacks receive `null` for both `from` and `markerId`.
 * No-ops when `mapViewPlugin.settings.handleGeolinksInNotes` is disabled.
 *
 * @param mapViewPlugin Active Map View plugin instance handling clicks, previews, and context menus.
 * @returns A Markdown post-processor callback compatible with `Plugin.registerMarkdownPostProcessor`.
 */
export const replaceLinksPostProcessor = (mapViewPlugin: MapViewPlugin) => {
    return (el: HTMLElement, _ctx: MarkdownPostProcessorContext) => {
        if (!mapViewPlugin.settings.handleGeolinksInNotes) return;
        const links = Array.from(el.querySelectorAll('a'));
        for (const link of links) {
            if (link.href.startsWith('geo:')) {
                // In Reading View we don't have a reliable way to calculate the document position
                // of the links, and thus don't have a marker ID to highlight.
                const match = link.href.substring(4).match(regex.COORDINATES);
                if (match?.groups?.lat && match.groups.lng) {
                    const lat = match.groups.lat;
                    const lng = match.groups.lng;
                    const name = link.textContent?.trim() ?? '';
                    link.dataset.mvLat = lat;
                    link.dataset.mvLng = lng;
                    link.dataset.mvName = name;
                    link.addEventListener('click', (event: MouseEvent) => {
                        mapViewPlugin.openGeoLink(event, null, null, lat, lng);
                    });
                    link.addEventListener('auxclick', (event: MouseEvent) => {
                        if (event.button === 1) {
                            mapViewPlugin.openGeoLink(
                                event,
                                null,
                                null,
                                lat,
                                lng,
                            );
                        }
                    });
                    link.addEventListener('touchstart', (event: TouchEvent) => {
                        mapViewPlugin.openGeoLink(event, null, null, lat, lng);
                    });
                    link.addEventListener('mouseenter', (event: MouseEvent) => {
                        mapViewPlugin.openGeoLinkPreview(
                            event,
                            null,
                            null,
                            lat,
                            lng,
                        );
                    });
                    link.addEventListener('mouseleave', () => {
                        mapViewPlugin.closeGeoLinkPreview();
                    });
                    link.addEventListener(
                        'contextmenu',
                        (event: MouseEvent) => {
                            mapViewPlugin.openGeoLinkContextMenu(
                                event,
                                null,
                                null,
                                lat,
                                lng,
                                name,
                            );
                        },
                    );
                }
            }
        }
    };
};
