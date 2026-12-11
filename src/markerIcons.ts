/**
 * @module markerIcons
 * Marker icon construction, Font Awesome SVG factory, corner badge decoration, wildcard tag
 * matching, and XSS defense-in-depth sanitization for user-supplied icon specs and HTML payloads.
 *
 * Security invariants:
 * - Untrusted `innerHTML` is stripped from `IconOptions` before passing specs to Leaflet ExtraMarkers.
 * - All CSS colors, inline styles, borders, and CSS filters are validated against strict allowlists.
 * - Rendering `DivIcon` HTML into UI previews (`createIconElement`) parses strings via `DOMParser`
 *   and clones DOM elements into an inert `createHTMLDocument` before running {@link sanitizeImportedNode}
 *   and importing into the live document.
 */

import {
    config as faConfig,
    icon as faIcon,
    findIconDefinition,
    type IconName,
    type IconPrefix,
    library,
} from '@fortawesome/fontawesome-svg-core';
import { fab } from '@fortawesome/free-brands-svg-icons';
import { far } from '@fortawesome/free-regular-svg-icons';
// import '@fortawesome/fontawesome-free/js/all.min';
import { fas } from '@fortawesome/free-solid-svg-icons';
import * as leaflet from 'leaflet';

import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';

// Ugly hack for obsidian-leaflet compatability, see https://github.com/esm7/obsidian-map-view/issues/6
const localL = window.L;

import type { FileMarker } from 'src/fileMarker';

import { type IconBadgeOptions } from 'src/settings';
import type { DisplayRulesCache } from './displayRulesCache';

/**
 * Extended Map View marker icon specification built on Leaflet ExtraMarkers options.
 * Adds the `'simple-circle'` div-icon shape, arbitrary CSS color strings for `markerColor`,
 * and marker `opacity`.
 */
export interface IconOptions extends Omit<
    leaflet.ExtraMarkers.IconOptions,
    'shape' | 'markerColor'
> {
    /** ExtraMarkers pin shape (`'circle'`, `'square'`, `'star'`, `'penta'`) or Map View's `'simple-circle'` div icon. */
    shape?: leaflet.ExtraMarkers.IconOptions['shape'] | 'simple-circle';
    /** ExtraMarkers named color or any CSS color accepted by {@link sanitizeCssColor}. */
    markerColor?:
        | leaflet.ExtraMarkers.IconOptions['markerColor']
        | (string & {});
    /** Marker opacity (`0`–`1`) forwarded separately to Leaflet marker options. */
    opacity?: number;
}

/**
 * Evaluate display rules for a `FileMarker` and construct its Leaflet icon plus marker opacity.
 * @param marker The marker to style.
 * @param displayRulesCache Pre-compiled display rules cache evaluated in rule order.
 * @param iconFactory Lazy Font Awesome SVG factory.
 * @returns Tuple `[icon, opacity]` where `opacity` is applied as a Leaflet `Marker` option rather than on the `Icon`.
 */
export function getIconFromRules(
    marker: FileMarker,
    displayRulesCache: DisplayRulesCache,
    iconFactory: IconFactory,
): [leaflet.Icon | leaflet.DivIcon, number] {
    // We iterate over the rules and apply them one by one, so later rules override earlier ones
    const [iconOptions, _, badgeOptions] = displayRulesCache.runOn(marker);
    return [
        getIconFromOptions(iconOptions, badgeOptions, iconFactory),
        iconOptions.opacity,
    ];
}

const SAFE_CSS_COLOR_RE =
    /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,30}(?:-[a-zA-Z]{1,15})?|rgba?\(\s*\d{1,3}(?:\s*,\s*\d{1,3}){2}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

const DANGEROUS_VALUE_RE = /url\s*\(|expression\s*\(|@import|javascript:|\\/i;

const ALLOWED_ICON_TAGS = new Set([
    'div',
    'span',
    'i',
    'p',
    'b',
    'strong',
    'em',
    'small',
    'svg',
    'path',
    'circle',
    'rect',
    'line',
    'polyline',
    'polygon',
    'g',
]);

const ALLOWED_ICON_ATTRS = new Set([
    'class',
    'title',
    'role',
    'aria-label',
    'aria-hidden',
    'viewbox',
    'd',
    'fill',
    'stroke',
    'stroke-width',
    'stroke-linecap',
    'stroke-linejoin',
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'width',
    'height',
    'points',
    'transform',
    'xmlns',
    'style',
]);

const ALLOWED_STYLE_PROPS = new Set([
    'color',
    'background-color',
    'fill',
    'stroke',
    'font-size',
    'line-height',
    'opacity',
    'transform',
    'top',
    'left',
    'margin',
    'width',
    'height',
]);

const SAFE_CSS_OPACITY_RE = /^(?:0|1|0?\.\d+)$/;
const SAFE_CSS_LENGTH_RE =
    /^(?:auto|0|-?\d+(?:\.\d+)?(?:px|%|em|rem))(?:\s+(?:auto|0|-?\d+(?:\.\d+)?(?:px|%|em|rem))){0,3}$/i;
const SAFE_CSS_LINE_HEIGHT_RE = /^(?:normal|0|\d+(?:\.\d+)?(?:px|%|em|rem)?)$/i;
const SAFE_CSS_TRANSFORM_RE =
    /^(?:none|\s*(?:(?:translate[XY]?|scale[XY]?|rotate|skew[XY]|matrix)\(\s*[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|deg|rad|turn)?(?:\s*,\s*[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|deg|rad|turn)?|\s+[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:%|px|deg|rad|turn)?)*\s*\)\s*)+)$/i;
const SAFE_SVG_VIEWBOX_RE = /^-?\d+(?:\.\d+)?(?:[\s,]+-?\d+(?:\.\d+)?){3}$/;
const SAFE_SVG_PATH_D_RE = /^[MmLlHhVvCcSsQqTtAaZz0-9.,+\-\sEe]+$/;
const SAFE_SVG_POINTS_RE = /^[-+\d.,\sEe]+$/;
const SAFE_SVG_COORD_RE = /^-?\d+(?:\.\d+)?(?:px|%|em|rem)?$/i;
const SAFE_SVG_LINECAP_RE = /^(?:butt|round|square)$/i;
const SAFE_SVG_LINEJOIN_RE = /^(?:miter|round|bevel)$/i;
const SAFE_CLASS_LIST_RE = /^[a-zA-Z0-9_\-\s]+$/;

const SVG_NUMERIC_ATTRS = new Set([
    'cx',
    'cy',
    'r',
    'rx',
    'ry',
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'width',
    'height',
    'stroke-width',
]);

/**
 * Check whether a string contains ASCII control characters (`0x00`–`0x1F` or `0x7F`).
 * @param value Candidate string to inspect.
 * @returns `true` if any control character is present; otherwise `false`.
 */
function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

/**
 * Validate and trim a user-supplied CSS color value against an XSS-safe color allowlist
 * (hex, named/hyphenated colors, `rgb()`/`rgba()`, `hsl()`/`hsla()`).
 * Rejects control characters, rule-breaking punctuation (`;`, `{`, `}`, `\`), and dangerous CSS functions.
 * @param value Candidate CSS color string, or `undefined`.
 * @returns The trimmed safe CSS color string, or `''` if invalid or unsafe.
 */
export function sanitizeCssColor(value: string | undefined): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (
        !trimmed ||
        trimmed.length > 64 ||
        hasControlChars(trimmed) ||
        /[;{}\\]/.test(trimmed) ||
        DANGEROUS_VALUE_RE.test(trimmed)
    ) {
        return '';
    }
    return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : '';
}

/**
 * Sanitize an inline `style` attribute by keeping only allowlisted CSS properties whose values
 * match strict color, opacity, transform, or length validators.
 * @param styleValue Raw CSS declaration list from an element's `style` attribute.
 * @returns Reconstructed safe declaration list joined by `'; '`, or `''` if rejected/empty.
 */
function sanitizeInlineStyle(styleValue: string): string {
    if (
        !styleValue ||
        hasControlChars(styleValue) ||
        /[{}]/.test(styleValue) ||
        DANGEROUS_VALUE_RE.test(styleValue)
    ) {
        return '';
    }
    const safeDeclarations: string[] = [];
    for (const part of styleValue.split(';')) {
        const colonIdx = part.indexOf(':');
        if (colonIdx === -1) continue;
        const prop = part.slice(0, colonIdx).trim().toLowerCase();
        const val = part.slice(colonIdx + 1).trim();
        if (!ALLOWED_STYLE_PROPS.has(prop) || !val) continue;
        if (
            prop === 'color' ||
            prop === 'background-color' ||
            prop === 'fill' ||
            prop === 'stroke'
        ) {
            const lowerVal = val.toLowerCase();
            if (
                lowerVal === 'transparent' ||
                lowerVal === 'currentcolor' ||
                lowerVal === 'inherit' ||
                ((prop === 'fill' || prop === 'stroke') && lowerVal === 'none')
            ) {
                safeDeclarations.push(`${prop}: ${val}`);
            } else {
                const safeColor = sanitizeCssColor(val);
                if (safeColor) safeDeclarations.push(`${prop}: ${safeColor}`);
            }
        } else if (prop === 'opacity') {
            if (SAFE_CSS_OPACITY_RE.test(val)) {
                safeDeclarations.push(`${prop}: ${val}`);
            }
        } else if (prop === 'line-height') {
            if (SAFE_CSS_LINE_HEIGHT_RE.test(val)) {
                safeDeclarations.push(`${prop}: ${val}`);
            }
        } else if (prop === 'transform') {
            if (SAFE_CSS_TRANSFORM_RE.test(val)) {
                safeDeclarations.push(`${prop}: ${val}`);
            }
        } else if (SAFE_CSS_LENGTH_RE.test(val)) {
            safeDeclarations.push(`${prop}: ${val}`);
        }
    }
    return safeDeclarations.join('; ');
}

/**
 * Remove an attribute from a DOM element, handling both namespaced (e.g. `xlink:href`) and regular attributes.
 * @param el Element whose attribute is being removed.
 * @param attr The `Attr` node to detach.
 */
function removeAttr(el: Element, attr: Attr) {
    if (attr.namespaceURI) {
        el.removeAttributeNS(attr.namespaceURI, attr.localName);
    } else {
        el.removeAttribute(attr.name);
    }
}

/**
 * Recursively sanitize a DOM node inside an inert document before importing it into the live DOM.
 *
 * Uses a strict tag and attribute allowlist (`ALLOWED_ICON_TAGS` / `ALLOWED_ICON_ATTRS`) that
 * drops rawtext/foreign-content mXSS vectors (`<template>`, `<math>`, `<mtext>`, `<mglyph>`,
 * `<noembed>`, `<xmp>`, `<foreignObject>`, `<animate>`, `<use>`, `<img>`, `<script>`, `<style>`),
 * strips namespaced attributes via `removeAttributeNS`, and strictly validates `style`, `fill`,
 * `stroke`, `xmlns`, `transform`, `viewBox`, `d`, `points`, `class`, and SVG geometry coordinates.
 * @param node Detached or inert-document DOM node to sanitize in place.
 * @returns The sanitized `node`, or `null` if the node itself must be dropped.
 */
export function sanitizeImportedNode(node: Node): Node | null {
    if (node.nodeType === Node.TEXT_NODE) {
        return node;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
        return null;
    }
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    if (!ALLOWED_ICON_TAGS.has(tag)) {
        return null;
    }

    for (const attr of Array.from(el.attributes)) {
        const lowerName = attr.name.toLowerCase();
        // Reject all namespaced attributes (e.g. xlink:href, xml:base, xmlns:xlink) except plain `xmlns`
        if (
            attr.namespaceURI &&
            !(
                lowerName === 'xmlns' &&
                attr.namespaceURI === 'http://www.w3.org/2000/xmlns/'
            )
        ) {
            removeAttr(el, attr);
            continue;
        }
        if (!ALLOWED_ICON_ATTRS.has(lowerName)) {
            removeAttr(el, attr);
            continue;
        }
        const rawVal = attr.value;
        if (hasControlChars(rawVal) || DANGEROUS_VALUE_RE.test(rawVal)) {
            removeAttr(el, attr);
            continue;
        }

        const trimmed = rawVal.trim();
        if (lowerName === 'style') {
            const safeStyle = sanitizeInlineStyle(rawVal);
            if (safeStyle) {
                el.setAttribute('style', safeStyle);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'fill' || lowerName === 'stroke') {
            const lowerVal = trimmed.toLowerCase();
            if (
                lowerVal === 'none' ||
                lowerVal === 'currentcolor' ||
                lowerVal === 'transparent' ||
                sanitizeCssColor(trimmed) !== ''
            ) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'xmlns') {
            if (tag !== 'svg' || trimmed !== 'http://www.w3.org/2000/svg') {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'transform') {
            if (SAFE_CSS_TRANSFORM_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'viewbox') {
            if (SAFE_SVG_VIEWBOX_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'd') {
            if (SAFE_SVG_PATH_D_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'points') {
            if (SAFE_SVG_POINTS_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (SVG_NUMERIC_ATTRS.has(lowerName)) {
            if (SAFE_SVG_COORD_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'stroke-linecap') {
            if (SAFE_SVG_LINECAP_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'stroke-linejoin') {
            if (SAFE_SVG_LINEJOIN_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'class') {
            if (!trimmed || SAFE_CLASS_LIST_RE.test(trimmed)) {
                el.setAttribute(attr.name, trimmed);
            } else {
                removeAttr(el, attr);
            }
        }
    }

    for (const child of Array.from(el.childNodes)) {
        if (!sanitizeImportedNode(child)) {
            el.removeChild(child);
        }
    }
    return el;
}

/**
 * Parse an untrusted icon HTML string inside an inert `DOMParser` document, apply the strict
 * allowlist sanitizer {@link sanitizeImportedNode}, and import the resulting safe DOM nodes
 * directly into a `DocumentFragment` owned by `targetDoc` (zero HTML re-serialization / zero mXSS).
 *
 * @param html Raw icon HTML markup (e.g. from a Leaflet `DivIcon`).
 * @param targetDoc Target `Document` that will own the returned `DocumentFragment`.
 * @returns Sanitized `DocumentFragment` ready to append or clone into `targetDoc`.
 */
export function sanitizeIconHtmlToDocumentFragment(
    html: string,
    targetDoc: Document,
): DocumentFragment {
    const obsidianDoc = targetDoc as Document & {
        win?: { createFragment?: () => DocumentFragment };
    };
    const fragment =
        typeof obsidianDoc.win?.createFragment === 'function'
            ? obsidianDoc.win.createFragment()
            : new DocumentFragment();
    if (!html || !html.trim()) {
        return fragment;
    }
    const parsed = new DOMParser().parseFromString(html, 'text/html');
    for (const child of Array.from(parsed.body.childNodes)) {
        const sanitized = sanitizeImportedNode(child);
        if (sanitized) {
            fragment.appendChild(targetDoc.importNode(sanitized, true));
        }
    }
    return fragment;
}

/**
 * Construct a Leaflet `Icon` or `DivIcon` from sanitized display-rule icon and badge options.
 *
 * Strips any untrusted `innerHTML` property, validates `iconColor`/`markerColor` via
 * {@link sanitizeCssColor}, temporarily restores `window.L` for `obsidian-leaflet` compatibility
 * in a `try`/`finally` guard, builds either a simple-circle or ExtraMarkers icon, and wraps
 * `createIcon` to render corner badges.
 * @param iconSpec Raw icon specification (typically merged from display rules).
 * @param badgeOptions Ordered list of corner badge definitions to render onto the icon.
 * @param iconFactory Lazy Font Awesome SVG factory.
 * @returns Configured Leaflet `Icon` or `DivIcon` ready to attach to a `leaflet.Marker`.
 */
export function getIconFromOptions(
    iconSpec: IconOptions,
    badgeOptions: IconBadgeOptions[],
    iconFactory: IconFactory,
): leaflet.Icon | leaflet.DivIcon {
    // Strip untrusted innerHTML and sanitize color fields before constructing icons
    const {
        innerHTML: _ignoredInnerHtml,
        iconColor,
        markerColor,
        ...restSpec
    } = (iconSpec ?? {}) as IconOptions & { innerHTML?: unknown };
    const safeIconColor = sanitizeCssColor(iconColor);
    const safeMarkerColor = sanitizeCssColor(markerColor);
    const safeSpec: IconOptions = {
        ...restSpec,
        ...(safeIconColor ? { iconColor: safeIconColor } : {}),
        ...(safeMarkerColor ? { markerColor: safeMarkerColor } : {}),
    };

    // Ugly hack for obsidian-leaflet compatability, see https://github.com/esm7/obsidian-map-view/issues/6
    const backupL = window.L;
    let icon: leaflet.Icon | leaflet.DivIcon;
    try {
        window.L = localL;
        if (safeSpec.shape == 'simple-circle') {
            icon = createSimpleCircleMarker(safeSpec, iconFactory);
        } else {
            const extraMarkerOptions: leaflet.ExtraMarkers.IconOptions & {
                opacity?: number;
            } = {
                icon: '',
                ...(safeSpec.shape ? { shape: safeSpec.shape } : {}),
                ...(safeSpec.markerColor
                    ? {
                          markerColor:
                              safeSpec.markerColor as leaflet.ExtraMarkers.IconOptions['markerColor'],
                      }
                    : {}),
                ...(safeSpec.iconColor
                    ? { iconColor: safeSpec.iconColor }
                    : {}),
                ...(safeSpec.className
                    ? { className: safeSpec.className }
                    : {}),
                ...(safeSpec.iconSize ? { iconSize: safeSpec.iconSize } : {}),
                ...(safeSpec.iconAnchor
                    ? { iconAnchor: safeSpec.iconAnchor }
                    : {}),
                ...(safeSpec.popupAnchor
                    ? { popupAnchor: safeSpec.popupAnchor }
                    : {}),
                ...(safeSpec.shadowAnchor
                    ? { shadowAnchor: safeSpec.shadowAnchor }
                    : {}),
                ...(safeSpec.shadowSize
                    ? { shadowSize: safeSpec.shadowSize }
                    : {}),
                ...(safeSpec.opacity !== undefined
                    ? { opacity: safeSpec.opacity }
                    : {}),
                ...(safeSpec.icon
                    ? {
                          innerHTML: getInternalIconFromOptions(
                              safeSpec,
                              iconFactory,
                          ),
                      }
                    : {}),
            };
            icon = leaflet.ExtraMarkers.icon(extraMarkerOptions);
        }
    } finally {
        window.L = backupL;
    }
    return addBadges(icon, badgeOptions);
}

/**
 * Monkey-patch `leafletIcon.createIcon` so up to four corner badges (`tl`, `tr`, `bl`, `br`)
 * are appended to the generated marker element. Badges beyond four wrap around modulo 4.
 * @param leafletIcon Icon instance to decorate in place.
 * @param badgeOptions Corner badge configurations; no-op when empty.
 * @returns The same `leafletIcon` instance with wrapped `createIcon`.
 */
function addBadges(
    leafletIcon: leaflet.Icon | leaflet.DivIcon,
    badgeOptions: IconBadgeOptions[],
) {
    if (!badgeOptions || badgeOptions.length === 0) return leafletIcon;
    const oldCreator = leafletIcon.createIcon.bind(leafletIcon) as (
        oldIcon?: HTMLElement,
    ) => HTMLElement;
    // The following wraps the createIcon function with one that adds a badge div if such exists.
    leafletIcon.createIcon = (oldIcon?: HTMLElement): HTMLElement => {
        const iconDiv = oldCreator(oldIcon);
        if (iconDiv) {
            // We support up to 4 badges, at the 4 corners of the icon, starting from the top left.
            // So we iterate over the badges required for this marker and cycle between the badge locations.
            // If there are more than 4 badges, the 5th will overwrite the 1st in the top-left corner.
            const CLASS_NAMES = [
                'mv-badge-tl',
                'mv-badge-tr',
                'mv-badge-bl',
                'mv-badge-br',
            ];
            let index = 0;
            for (const badge of badgeOptions) {
                if (badge.badge) {
                    createBadge(
                        iconDiv,
                        badge,
                        CLASS_NAMES[index % CLASS_NAMES.length],
                    );
                    index++;
                }
            }
        }
        return iconDiv;
    };
    return leafletIcon;
}

/**
 * Create and append a single sanitized corner badge element inside a marker's icon container.
 * @param iconDiv Root marker DOM element returned by Leaflet's `createIcon`.
 * @param badgeOptions Badge label, colors, border, and optional CSS filter settings.
 * @param badgePositionClass Corner positioning CSS class (`mv-badge-tl`, `tr`, `bl`, or `br`).
 */
function createBadge(
    iconDiv: HTMLElement,
    badgeOptions: IconBadgeOptions,
    badgePositionClass: string,
) {
    const badgeDiv = iconDiv.createDiv();
    badgeDiv.classList.add('mv-badge', badgePositionClass);
    const backColor = sanitizeCssColor(badgeOptions.backColor);
    if (backColor) badgeDiv.style.backgroundColor = backColor;
    const textColor = sanitizeCssColor(badgeOptions.textColor);
    if (textColor) badgeDiv.style.color = textColor;
    if (
        badgeOptions.border &&
        !hasControlChars(badgeOptions.border) &&
        !/[;{}\\]/.test(badgeOptions.border) &&
        !DANGEROUS_VALUE_RE.test(badgeOptions.border)
    ) {
        badgeDiv.style.border = badgeOptions.border;
    }
    const textSpan = badgeDiv.createSpan('mv-badge-text');
    textSpan.setText(badgeOptions.badge);
    if (
        badgeOptions.cssFilters &&
        !hasControlChars(badgeOptions.cssFilters) &&
        !/[;{}\\]/.test(badgeOptions.cssFilters) &&
        !DANGEROUS_VALUE_RE.test(badgeOptions.cssFilters)
    ) {
        textSpan.style.filter = badgeOptions.cssFilters;
    }
}

/**
 * Render a Leaflet `Icon` or `DivIcon` into a standalone DOM element (for example in display-rule
 * previews or settings UI) with XSS-safe inert-DOM sanitization.
 *
 * When `icon.options` carries an `html` payload, HTML strings are parsed via `DOMParser` and
 * `Element` payloads are cloned into an inert `document.implementation.createHTMLDocument('')`
 * so event handlers and scripts never execute before {@link sanitizeImportedNode} strips unsafe
 * tags/attributes and `doc.importNode` inserts the sanitized tree into `containerEl`.
 * @param containerEl Host container element used to create the wrapper `div` for `DivIcon`s.
 * @param icon Leaflet `Icon` or `DivIcon` to render.
 * @returns The rendered `HTMLElement` (appended into `containerEl` for `DivIcon`s, or returned from `icon.createIcon()` for standard icons).
 */
export function createIconElement(
    containerEl: HTMLElement,
    icon: leaflet.Icon | leaflet.DivIcon,
): HTMLElement {
    if ('html' in icon.options) {
        const element = containerEl.createDiv();
        const html = icon.options.html;
        const doc = containerEl.ownerDocument;
        if (typeof html === 'string') {
            element.appendChild(sanitizeIconHtmlToDocumentFragment(html, doc));
        } else if (
            typeof html === 'object' &&
            html !== null &&
            'nodeType' in html &&
            html.nodeType === Node.ELEMENT_NODE
        ) {
            const inertDoc = doc.implementation.createHTMLDocument('');
            const cloned = inertDoc.importNode(html, true);
            const sanitized = sanitizeImportedNode(cloned);
            if (sanitized) {
                element.appendChild(doc.importNode(sanitized, true));
            }
        }
        return element;
    } else return icon.createIcon();
}

/**
 * Escape HTML special characters (`&`, `<`, `>`, `"`, `'`) in text before embedding into markup.
 * @param value Raw text string.
 * @returns HTML-entity-escaped string.
 */
function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/**
 * Build the inner HTML markup for a marker icon—either a serialized Font Awesome SVG symbol,
 * an HTML-escaped short text/emoji `<p>` tag, or a fallback `'❓'` error icon.
 * @param iconSpec Sanitized icon specification.
 * @param iconFactory Lazy Font Awesome SVG factory.
 * @returns Markup string inserted inside the marker body.
 */
function getInternalIconFromOptions(
    iconSpec: IconOptions,
    iconFactory: IconFactory,
): string {
    const errorIcon = '<p class="mv-emoji-icon" style="color:white">❓</p>';
    if (!iconSpec.icon) return errorIcon;
    if (isFontAwesome(iconSpec.icon)) {
        // The behavior of Leaflet Extra Markers is to render Font Awesome with Web Fonts & CSS, which has
        // proven too slow for displaying hundreds of markers.
        // This overrides the HTML generated by Extra Markers to use the SVG Symbols alternative, which
        // seems much faster.
        // See here for more details: https://fontawesome.com/v5/docs/web/advanced/svg-symbols
        const icon = iconFactory.getIcon(iconSpec);
        return icon ? new XMLSerializer().serializeToString(icon) : errorIcon;
    } else if (isText(iconSpec.icon)) {
        // Emoji or other short textual icon
        const color = sanitizeCssColor(iconSpec.iconColor) || 'white';
        const safeIcon = escapeHtml(iconSpec.icon);
        return `<p class="mv-emoji-icon" style="color:${color}">${safeIcon}</p>`;
    } else return errorIcon;
}

/**
 * Check whether an icon identifier uses the Font Awesome `fa-` prefix.
 * @param iconName Icon name string from `IconOptions.icon`.
 * @returns `true` if `iconName` starts with `'fa-'`; otherwise `undefined`.
 */
function isFontAwesome(iconName: string) {
    if (iconName.startsWith('fa-')) return true;
}

/**
 * Check whether an icon string should be rendered as a textual glyph or emoji
 * (up to 2 UTF-16 code units, or containing Unicode pictographic / regional indicator characters).
 * @param iconName Candidate icon string.
 * @returns `true` if `iconName` is a short text or emoji glyph; otherwise `false`.
 */
function isText(iconName: string) {
    // Some emojis have a longer length so just checking for the string length isn't enough
    return (
        iconName.length <= 2 ||
        /\p{Extended_Pictographic}/u.test(iconName) ||
        /\p{Regional_Indicator}/u.test(iconName)
    );
}

/**
 * Lazy Font Awesome SVG icon generator.
 *
 * Uses `@fortawesome/fontawesome-svg-core` to build SVG elements directly rather than Font Awesome
 * Web Fonts, and disables Font Awesome's global `MutationObserver` and `autoReplaceSvg` so
 * displaying hundreds of map markers does not stall Obsidian's DOM.
 */
export class IconFactory {
    /** Whether the solid, regular, and brand Font Awesome packs have been registered in `library`. */
    initialized: boolean = false;

    /**
     * Configure Font Awesome SVG core for manual, mutation-observer-free rendering.
     * @param _containerEl Reserved host container element (unused by the constructor).
     */
    constructor(_containerEl: HTMLElement) {
        faConfig.observeMutations = false;
        faConfig.autoReplaceSvg = false;
    }

    /**
     * Lazily register the `fas`, `far`, and `fab` Font Awesome icon packs on first icon request
     * so plugin startup time is unaffected when no map is open.
     */
    init() {
        // Lazy initialization to not hurt Obsidian's startup time
        if (!this.initialized) {
            this.initialized = true;
            library.add(fas, far, fab);
        }
    }

    /**
     * Look up a Font Awesome icon definition and render it as a styled `<svg>` element.
     * @param iconSpec Icon specification providing `prefix` (`'fas'`/`'far'`/`'fab'`), `icon` (`fa-...`), and optional `iconColor`.
     * @returns Rendered `SVGElement` colored with a sanitized CSS color (defaulting to `'white'`), or `null` if the icon is not found.
     */
    getIcon(iconSpec: IconOptions): SVGElement {
        if (!this.initialized) this.init();
        const iconName = iconSpec.icon.replace('fa-', '') as IconName;
        const newIconDef = findIconDefinition({
            prefix: iconSpec.prefix as IconPrefix,
            iconName: iconName,
        });
        if (!newIconDef) return null;
        const newIcon = faIcon(newIconDef);
        if (!newIcon) return null;
        const iconNode = newIcon.node[0] as SVGElement;
        iconNode.style.color = sanitizeCssColor(iconSpec.iconColor) || 'white';
        return iconNode;
    }
}

/**
 * Polynomial $O(N \cdot M)$ dynamic-programming wildcard matcher preserving exact legacy
 * `wildcard` package semantics (unanchored match within a segment where `*` matches zero or
 * more characters and `?` matches zero or one character) with zero RegExp compilation or ReDoS risk.
 * @param pattern Wildcard pattern segment.
 * @param text Candidate string segment.
 * @returns `true` if `pattern` matches anywhere within `text`.
 */
function matchWildcardSegmentDp(pattern: string, text: string): boolean {
    const m = pattern.length;
    if (m === 0) return true;

    let dp = new Uint8Array(m + 1);
    dp[0] = 1;
    for (let j = 0; j < m; j++) {
        if ((pattern[j] === '*' || pattern[j] === '?') && dp[j]) {
            dp[j + 1] = 1;
        }
    }
    if (dp[m]) return true;

    let next = new Uint8Array(m + 1);
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        next.fill(0);
        // Unanchored: a match may start at any position in `text`
        next[0] = 1;
        for (let j = 0; j < m; j++) {
            const p = pattern[j];
            if (p === '*') {
                if (dp[j + 1] || next[j]) {
                    next[j + 1] = 1;
                }
            } else if (p === '?') {
                // Legacy `wildcard` compiled `?` to `.?` (zero or one char)
                if (dp[j] || next[j]) {
                    next[j + 1] = 1;
                }
            } else if (dp[j] && p === ch) {
                next[j + 1] = 1;
            }
        }
        if (next[m]) return true;
        const swap = dp;
        dp = next;
        next = swap;
    }

    return false;
}

/**
 * Test whether a single tag matches a wildcard tag pattern, preserving exact legacy `wildcard`
 * hierarchy semantics (`/` and `.` separators; trailing `/*` matches both `#trip` and `#trip/sub`;
 * `*` matches zero or more chars and `?` matches zero or one char) in polynomial $O(N \cdot M)$
 * time without ReDoS risk.
 * @param pattern Wildcard tag pattern (e.g. `#trip*`, `#trip/*`).
 * @param tag Candidate normalized tag string.
 * @returns `true` if `tag` matches `pattern`.
 */
function matchesSingleTag(pattern: string, tag: string): boolean {
    if (pattern.indexOf('*') === -1) {
        return pattern === tag;
    }
    const patternParts = pattern.split(/[/.]/);
    const tagParts = tag.split(/[/.]/);
    for (let i = 0; i < patternParts.length; i++) {
        const part = patternParts[i];
        // Matches legacy `wildcard`: a `*` segment succeeds even if the tag has fewer segments
        // (so `#trip/*` matches both `#trip` and `#trip/sub`).
        if (part === '*') continue;
        if (i >= tagParts.length) return false;
        const candidate = tagParts[i];
        if (part.indexOf('*') === -1 && part.indexOf('?') === -1) {
            if (part !== candidate) return false;
        } else if (!matchWildcardSegmentDp(part, candidate)) {
            return false;
        }
    }
    return true;
}

/**
 * Test whether any tag in `tags` matches a wildcard pattern (e.g. `#trip/*`).
 * Uses a polynomial $O(N \cdot M)$ dynamic-programming matcher immune to ReDoS backtracking
 * while preserving exact legacy `wildcard` segment semantics (exact equality unless `*` is present).
 * @param tagPattern Wildcard tag pattern supporting `*` (and `?` alongside `*`) wildcards.
 * @param tags List of normalized `#tag` strings attached to a layer.
 * @returns `true` if at least one tag matches `tagPattern`; otherwise `false`.
 */
export function checkTagPatternMatch(
    tagPattern: string,
    tags: string[],
): boolean {
    if (!tagPattern || !Array.isArray(tags) || tags.length === 0) {
        return false;
    }
    if (tagPattern.indexOf('*') === -1) {
        for (let i = 0; i < tags.length; i++) {
            if (tags[i] === tagPattern) return true;
        }
        return false;
    }
    for (let i = 0; i < tags.length; i++) {
        if (matchesSingleTag(tagPattern, tags[i])) return true;
    }
    return false;
}

/**
 * Create a 30×30 centered circular `DivIcon` marker as a lightweight alternative to Leaflet ExtraMarkers.
 * The inner glyph/SVG is rendered with the same {@link getInternalIconFromOptions} pipeline.
 * @param iconSpec Sanitized icon specification (`markerColor`, `icon`, `iconColor`, `prefix`).
 * @param iconFactory Lazy Font Awesome SVG factory.
 * @returns Centered Leaflet `DivIcon` for the simple-circle marker.
 */
function createSimpleCircleMarker(
    iconSpec: IconOptions,
    iconFactory: IconFactory,
): leaflet.DivIcon {
    const internalIcon = getInternalIconFromOptions(iconSpec, iconFactory);
    const markerColor = sanitizeCssColor(iconSpec.markerColor);
    const styleAttr = markerColor
        ? ` style="background-color: ${markerColor}"`
        : '';
    const circleIcon = leaflet.divIcon({
        className: '',
        html: `<div class="mv-simple-circle-marker"${styleAttr}>
		           ${internalIcon}
		       </div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 15],
    });
    return circleIcon;
}
