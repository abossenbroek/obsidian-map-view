import * as leaflet from 'leaflet';

// import '@fortawesome/fontawesome-free/js/all.min';
import { fas } from '@fortawesome/free-solid-svg-icons';
import { far } from '@fortawesome/free-regular-svg-icons';
import { fab } from '@fortawesome/free-brands-svg-icons';
import {
    library,
    type IconPrefix,
    type IconName,
    config as faConfig,
    findIconDefinition,
    icon as faIcon,
} from '@fortawesome/fontawesome-svg-core';

import 'leaflet-extra-markers';
import 'leaflet-extra-markers/dist/css/leaflet.extra-markers.min.css';
// Ugly hack for obsidian-leaflet compatability, see https://github.com/esm7/obsidian-map-view/issues/6
// @ts-ignore
let localL = L;
import wildcard from 'wildcard';

import { type IconBadgeOptions } from 'src/settings';
import type { FileMarker } from 'src/fileMarker';
import type { DisplayRulesCache } from './displayRulesCache';

// An extended Map View icon options, adding 'simple-circle' to the options of the 'shape' field.
export interface IconOptions extends Omit<
    leaflet.ExtraMarkers.IconOptions,
    'shape' | 'markerColor'
> {
    shape?: leaflet.ExtraMarkers.IconOptions['shape'] | 'simple-circle';
    markerColor?:
        | leaflet.ExtraMarkers.IconOptions['markerColor']
        | (string & {});
    opacity?: number;
}

// Returns the icon element and an opacity number which is not part of the Icon itself but a marker property in Leaflet.js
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
    'x',
    'y',
    'x1',
    'y1',
    'x2',
    'y2',
    'width',
    'height',
    'points',
    'xmlns',
    'style',
]);

const ALLOWED_STYLE_PROPS = new Set([
    'color',
    'background-color',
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
const SAFE_CSS_TRANSFORM_RE =
    /^(?:none|(?:(?:translate[XY]?|scale[XY]?|rotate|matrix)\(\s*[-+\d.,\s%a-zA-Z]+\s*\)\s*)+)$/i;

function hasControlChars(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) return true;
    }
    return false;
}

export function sanitizeCssColor(value: string | undefined): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (
        !trimmed ||
        hasControlChars(trimmed) ||
        /[;{}\\]/.test(trimmed) ||
        DANGEROUS_VALUE_RE.test(trimmed)
    ) {
        return '';
    }
    return SAFE_CSS_COLOR_RE.test(trimmed) ? trimmed : '';
}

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
        if (prop === 'color' || prop === 'background-color') {
            const lowerVal = val.toLowerCase();
            if (
                lowerVal === 'transparent' ||
                lowerVal === 'currentcolor' ||
                lowerVal === 'inherit'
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

function removeAttr(el: Element, attr: Attr) {
    if (attr.namespaceURI) {
        el.removeAttributeNS(attr.namespaceURI, attr.localName);
    } else {
        el.removeAttribute(attr.name);
    }
}

function sanitizeImportedNode(node: Node): Node | null {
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
        if (!ALLOWED_ICON_ATTRS.has(lowerName)) {
            removeAttr(el, attr);
            continue;
        }
        const rawVal = attr.value;
        if (hasControlChars(rawVal)) {
            removeAttr(el, attr);
            continue;
        }

        if (lowerName === 'style') {
            const safeStyle = sanitizeInlineStyle(rawVal);
            if (safeStyle) {
                el.setAttribute('style', safeStyle);
            } else {
                removeAttr(el, attr);
            }
        } else if (lowerName === 'fill' || lowerName === 'stroke') {
            const trimmed = rawVal.trim();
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
            if (rawVal.trim() !== 'http://www.w3.org/2000/svg') {
                removeAttr(el, attr);
            }
        } else if (DANGEROUS_VALUE_RE.test(rawVal)) {
            removeAttr(el, attr);
        }
    }

    for (const child of Array.from(el.childNodes)) {
        if (!sanitizeImportedNode(child)) {
            el.removeChild(child);
        }
    }
    return el;
}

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
    // @ts-ignore
    const backupL = L;
    let icon: leaflet.Icon | leaflet.DivIcon;
    try {
        // @ts-ignore
        L = localL;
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
        // @ts-ignore
        L = backupL;
    }
    return addBadges(icon, badgeOptions);
}

function addBadges(
    leafletIcon: leaflet.Icon | leaflet.DivIcon,
    badgeOptions: IconBadgeOptions[],
) {
    if (!badgeOptions || badgeOptions.length === 0) return leafletIcon;
    const oldCreator = leafletIcon.createIcon.bind(leafletIcon) as (
        oldIcon?: HTMLElement,
    ) => HTMLElement;
    // The following wraps the createIcon function with one that adds a badge div if such exists.
    leafletIcon.createIcon = function (oldIcon?: HTMLElement): HTMLElement {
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

export function createIconElement(
    containerEl: HTMLElement,
    icon: leaflet.Icon | leaflet.DivIcon,
): HTMLElement {
    if ('html' in icon.options) {
        const element = containerEl.createDiv();
        const html = icon.options.html;
        const doc = containerEl.ownerDocument;
        if (typeof html === 'string') {
            const parsed = new DOMParser().parseFromString(html, 'text/html');
            for (const child of Array.from(parsed.body.childNodes)) {
                const sanitized = sanitizeImportedNode(child);
                if (sanitized) {
                    element.appendChild(doc.importNode(sanitized, true));
                }
            }
        } else if (
            typeof html === 'object' &&
            html !== null &&
            'nodeType' in html &&
            (html as Node).nodeType === Node.ELEMENT_NODE
        ) {
            const inertDoc = doc.implementation.createHTMLDocument('');
            const cloned = inertDoc.importNode(html as Node, true);
            const sanitized = sanitizeImportedNode(cloned);
            if (sanitized) {
                element.appendChild(doc.importNode(sanitized, true));
            }
        }
        return element;
    } else return icon.createIcon();
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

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

function isFontAwesome(iconName: string) {
    if (iconName.startsWith('fa-')) return true;
}

function isText(iconName: string) {
    // Some emojis have a longer length so just checking for the string length isn't enough
    return (
        iconName.length <= 2 ||
        /\p{Extended_Pictographic}/u.test(iconName) ||
        /\p{Regional_Indicator}/u.test(iconName)
    );
}

// Utilizes the SVG capabilities of Font Awesome to generate icons, instead of using Web Fonts.
// Since we create the SVGs directly where they are needed, we can afford to turn off the slow
// Font Awesome MutationObserver, see the issue here: https://github.com/esm7/obsidian-map-view/issues/216
export class IconFactory {
    initialized: boolean = false;

    constructor(containerEl: HTMLElement) {
        faConfig.observeMutations = false;
        faConfig.autoReplaceSvg = false;
    }

    init() {
        // Lazy initialization to not hurt Obsidian's startup time
        if (!this.initialized) {
            this.initialized = true;
            library.add(fas, far, fab);
        }
    }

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

const wildcardMatch = wildcard as (
    pattern: string,
    input: string[],
) => string[];

export function checkTagPatternMatch(
    tagPattern: string,
    tags: string[],
): boolean {
    const match = wildcardMatch(tagPattern, tags);
    return Array.isArray(match) && match.length > 0;
}

/*
 * Creates a marker icon of a simple circle instead of the Leaflet special marker.
 * The image in the middle of the circle is rendered with the same logic of regular markers.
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
