/**
 * @module markerIcons
 * Pure-WebGL marker icon specification, GPU sprite atlas integration (`SpriteAtlas`),
 * Lucide/emoji glyph resolution (`resolveIconGlyph`), corner badge decoration, wildcard tag
 * matching, and XSS/mXSS defense-in-depth sanitization for user-supplied icon specs and HTML payloads.
 *
 * Security invariants:
 * - Untrusted `innerHTML`, unsafe icon strings, arbitrary fields, and invalid colors are
 *   stripped from `IconOptions` before building `PinSpriteSpec` or UI previews.
 * - All CSS colors, inline styles, borders, CSS filters, and PNG data URLs are validated
 *   against strict allowlists.
 * - Rendering legacy HTML payloads into UI previews (`createIconElement` /
 *   `sanitizeIconHtmlToDocumentFragment`) parses strings via `DOMParser` and clones DOM
 *   elements into an inert `createHTMLDocument` before running {@link sanitizeImportedNode}
 *   and importing into the live document.
 */

import type { FileMarker } from 'src/fileMarker';
import {
    lookupObsidianLucideIcon,
    type LucideIconLookup,
    type ResolvedIconGlyph,
    resolveIconGlyph,
} from 'src/icons/faToLucide';
import {
    EXTRA_MARKER_COLOR_PALETTE,
    type PinSpriteSpec,
    resolveMarkerColor,
    SpriteAtlas,
    type SynthesizedSprite,
} from 'src/icons/spriteAtlas';
import { type IconBadgeOptions } from 'src/settings';
import type { DisplayRulesCache } from './displayRulesCache';

export { EXTRA_MARKER_COLOR_PALETTE, type PinSpriteSpec };

/**
 * Standalone, engine-agnostic Map View marker icon specification.
 * Supports teardrop/geometric pin shapes (`'circle'`, `'square'`, `'star'`, `'penta'`),
 * Map View's `'simple-circle'` badge shape, Google-Maps-style `'emoji-pin'` / `'emoji'` shapes,
 * ExtraMarkers named colors or CSS colors, Font Awesome (`fa-*`) / Lucide (`lucide:*`) / emoji / short-text glyphs, and opacity.
 */
export interface IconOptions {
    /** Optional icon pack prefix (`'fas'`, `'far'`, `'fab'`, `'fa'`, or `'lucide'`). */
    prefix?: string;
    /** Icon identifier (`fa-*`, Lucide slug, `lucide:*`, emoji, or short 1–3 char text). */
    icon?: string;
    /** ExtraMarkers named color or any CSS color accepted by {@link sanitizeCssColor}. */
    markerColor?: string;
    /** Inner glyph CSS color accepted by {@link sanitizeCssColor} (defaults to `'white'`). */
    iconColor?: string;
    /** Pin silhouette shape (`'circle'`, `'square'`, `'star'`, `'penta'`, `'simple-circle'`, `'emoji-pin'`, `'emoji'`). */
    shape?:
        | 'circle'
        | 'square'
        | 'star'
        | 'penta'
        | 'simple-circle'
        | 'emoji-pin'
        | 'emoji'
        | (string & {});
    /** Optional sanitized CSS class list appended to DOM preview elements. */
    extraClasses?: string;
    /** Optional short numeric/alphanumeric label rendered when `icon` is omitted. */
    number?: string;
    /** Legacy ExtraMarkers SVG flag retained for JSON display-rule compatibility. */
    svg?: boolean;
    /** Marker opacity (`0`–`1`) consumed by `MarkerClusterGpuLayer` and UI previews. */
    opacity?: number;
    /** Optional CSS class identifier preserved for legacy rule compatibility. */
    className?: string;
    /** Optional `[width, height]` pixel size tuple preserved for legacy rule compatibility. */
    iconSize?: [number, number];
    /** Optional `[x, y]` anchor tuple preserved for legacy rule compatibility. */
    iconAnchor?: [number, number];
    /** Optional `[x, y]` popup anchor tuple preserved for legacy rule compatibility. */
    popupAnchor?: [number, number];
    /** Optional `[x, y]` shadow anchor tuple preserved for legacy rule compatibility. */
    shadowAnchor?: [number, number];
    /** Optional `[width, height]` shadow size tuple preserved for legacy rule compatibility. */
    shadowSize?: [number, number];
    /** Optional legacy icon URL field retained for equality/migration checks. */
    iconUrl?: string;
}

/**
 * Engine-agnostic compiled marker pin descriptor produced by {@link getIconFromOptions}.
 * Carries sanitized options, corner badges, resolved color, GPU `PinSpriteSpec`,
 * optional Canvas2D PNG preview data URL, fallback sanitized HTML, and a DOM preview factory.
 */
export interface RenderedPinIcon {
    /** Sanitized marker icon options with untrusted fields stripped. */
    options: IconOptions;
    /** Ordered list of sanitized corner badge options. */
    badges: IconBadgeOptions[];
    /** Resolved Canvas2D/CSS color string for the pin silhouette. */
    color: string;
    /** Sanitized fallback HTML representation of the pin preview. */
    html: string;
    /** Optional HiDPI PNG `data:image/png;base64,...` preview rendered via {@link SpriteAtlas}. */
    dataUrl?: string;
    /** Normalized {@link PinSpriteSpec} consumed directly by {@link SpriteAtlas} and `MarkerClusterGpuLayer`. */
    spriteSpec: PinSpriteSpec;
    /** Build a standalone DOM element preview of this pin (Canvas2D PNG or safe DOM fallback). */
    createIcon: (targetDoc?: Document) => HTMLElement;
}

/** Alias for {@link RenderedPinIcon}. */
export type PinIconDescriptor = RenderedPinIcon;

/** Structural shape for legacy DivIcon-like objects carrying raw HTML payloads. */
export interface LegacyIconLike {
    /** Legacy options bag optionally carrying an `html` string or `Element`. */
    options?: {
        html?: string | Element;
    };
    /** Optional legacy DOM factory. */
    createIcon?: () => HTMLElement | null;
}

const SAFE_CSS_COLOR_RE =
    /^(#[0-9a-fA-F]{3,8}|[a-zA-Z]{1,30}(?:-[a-zA-Z]{1,15})?|rgba?\(\s*\d{1,3}(?:\s*,\s*\d{1,3}){2}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|hsla?\(\s*\d{1,3}\s*,\s*\d{1,3}%\s*,\s*\d{1,3}%(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\))$/;

const DANGEROUS_VALUE_RE = /url\s*\(|expression\s*\(|@import|javascript:|\\/i;

const SAFE_PNG_DATA_URL_RE = /^data:image\/png;base64,[A-Za-z0-9+/]+=*$/;

const ALLOWED_PIN_SHAPES = new Set([
    'circle',
    'square',
    'star',
    'penta',
    'simple-circle',
    'emoji-pin',
    'emoji',
]);

const ALLOWED_ICON_PREFIXES = new Set(['fas', 'far', 'fab', 'fa', 'lucide']);

const SAFE_NUMBER_LABEL_RE = /^[a-zA-Z0-9._+-]{1,4}$/;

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

const BADGE_POSITION_CLASSES = [
    'mv-badge-tl',
    'mv-badge-tr',
    'mv-badge-bl',
    'mv-badge-br',
] as const;

let sharedDefaultIconFactory: IconFactory | null = null;

/**
 * Lazily obtain a process-shared {@link IconFactory} when callers omit an explicit factory.
 * @returns Shared {@link IconFactory} instance.
 */
function getDefaultIconFactory(): IconFactory {
    if (!sharedDefaultIconFactory) {
        sharedDefaultIconFactory = new IconFactory();
    }
    return sharedDefaultIconFactory;
}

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
 * Validate that a candidate value is a strict base64-encoded PNG data URL
 * (`data:image/png;base64,...`), rejecting SVG data URLs, `javascript:` URIs,
 * remote URLs, or malformed payloads before binding to `<img src>`.
 * @param value Candidate data URL string.
 * @returns `true` if `value` is a strict PNG base64 data URL; otherwise `false`.
 */
export function isSafePngDataUrl(value: unknown): value is string {
    return (
        typeof value === 'string' &&
        value.length > 'data:image/png;base64,'.length &&
        SAFE_PNG_DATA_URL_RE.test(value)
    );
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
 * Sanitize a raw user-supplied CSS border or filter string against control chars and CSS injection.
 * @param value Candidate CSS value.
 * @returns Trimmed safe string, or `''` when rejected.
 */
function sanitizeSafeCssTextValue(value: string | undefined): string {
    if (typeof value !== 'string') return '';
    const trimmed = value.trim();
    if (
        !trimmed ||
        trimmed.length > 128 ||
        hasControlChars(trimmed) ||
        /[;{}\\]/.test(trimmed) ||
        DANGEROUS_VALUE_RE.test(trimmed)
    ) {
        return '';
    }
    return trimmed;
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
 * @param html Raw icon HTML markup.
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
 * Sanitize a raw {@link IconOptions} object by stripping untrusted HTML/fields,
 * validating colors, shapes, prefixes, icon identifiers, numeric labels, class lists,
 * and numeric opacity.
 * @param iconSpec Raw icon specification from display rules or user JSON.
 * @param iconLookup Optional Lucide icon probe for glyph classification.
 * @returns Sanitized {@link IconOptions} safe for sprite synthesis and DOM preview rendering.
 */
export function sanitizeIconOptions(
    iconSpec: IconOptions | null | undefined,
    iconLookup: LucideIconLookup = (name) => {
        try {
            return lookupObsidianLucideIcon(name);
        } catch {
            return null;
        }
    },
): IconOptions {
    const raw = (iconSpec ?? {}) as Record<string, unknown>;
    const safe: IconOptions = {};

    if (typeof raw.prefix === 'string') {
        const prefixLower = raw.prefix.trim().toLowerCase();
        if (ALLOWED_ICON_PREFIXES.has(prefixLower)) {
            safe.prefix = prefixLower;
        }
    }

    const safeMarkerColor = sanitizeCssColor(
        typeof raw.markerColor === 'string' ? raw.markerColor : undefined,
    );
    if (safeMarkerColor) {
        safe.markerColor = safeMarkerColor;
    }

    const safeIconColor = sanitizeCssColor(
        typeof raw.iconColor === 'string' ? raw.iconColor : undefined,
    );
    if (safeIconColor) {
        safe.iconColor = safeIconColor;
    }

    if (typeof raw.shape === 'string') {
        const shapeLower = raw.shape.trim().toLowerCase();
        if (ALLOWED_PIN_SHAPES.has(shapeLower)) {
            safe.shape = shapeLower;
        }
    }

    if (typeof raw.icon === 'string') {
        const trimmedIcon = raw.icon.trim();
        if (
            trimmedIcon &&
            !hasControlChars(trimmedIcon) &&
            !/[<>"'`\\]/.test(trimmedIcon) &&
            !DANGEROUS_VALUE_RE.test(trimmedIcon)
        ) {
            const glyph = resolveIconGlyph(
                trimmedIcon,
                safe.prefix,
                iconLookup,
            );
            if (glyph.kind === 'emoji') {
                safe.icon = glyph.emoji;
            } else if (glyph.kind !== 'none') {
                safe.icon = trimmedIcon;
            }
        }
    }

    if (typeof raw.number === 'string') {
        const trimmedNum = raw.number.trim();
        if (SAFE_NUMBER_LABEL_RE.test(trimmedNum)) {
            safe.number = trimmedNum;
        }
    }

    if (typeof raw.extraClasses === 'string') {
        const trimmedClasses = raw.extraClasses.trim();
        if (trimmedClasses && SAFE_CLASS_LIST_RE.test(trimmedClasses)) {
            safe.extraClasses = trimmedClasses;
        }
    }

    if (typeof raw.className === 'string') {
        const trimmedClassName = raw.className.trim();
        if (trimmedClassName && SAFE_CLASS_LIST_RE.test(trimmedClassName)) {
            safe.className = trimmedClassName;
        }
    }

    if (typeof raw.svg === 'boolean') {
        safe.svg = raw.svg;
    }

    if (typeof raw.opacity === 'number' && Number.isFinite(raw.opacity)) {
        safe.opacity = Math.min(1, Math.max(0, raw.opacity));
    } else if (typeof raw.opacity === 'string') {
        const parsedOpacity = Number.parseFloat(raw.opacity);
        if (Number.isFinite(parsedOpacity)) {
            safe.opacity = Math.min(1, Math.max(0, parsedOpacity));
        }
    }

    return safe;
}

/**
 * Sanitize an ordered array of corner badge specifications, dropping empty badges
 * and validating CSS colors, borders, and filters.
 * @param badgeOptions Raw corner badge options list.
 * @returns Sanitized array of active {@link IconBadgeOptions}.
 */
export function sanitizeBadgeOptions(
    badgeOptions: IconBadgeOptions[] | null | undefined,
): IconBadgeOptions[] {
    if (!Array.isArray(badgeOptions) || badgeOptions.length === 0) {
        return [];
    }
    const result: IconBadgeOptions[] = [];
    for (const raw of badgeOptions) {
        if (!raw || typeof raw.badge !== 'string') continue;
        const badgeText = raw.badge.trim();
        if (!badgeText || hasControlChars(badgeText)) continue;
        const safeBadge: IconBadgeOptions = { badge: badgeText };
        const backColor = sanitizeCssColor(raw.backColor);
        if (backColor) safeBadge.backColor = backColor;
        const textColor = sanitizeCssColor(raw.textColor);
        if (textColor) safeBadge.textColor = textColor;
        const border = sanitizeSafeCssTextValue(raw.border);
        if (border) safeBadge.border = border;
        const cssFilters = sanitizeSafeCssTextValue(raw.cssFilters);
        if (cssFilters) safeBadge.cssFilters = cssFilters;
        result.push(safeBadge);
    }
    return result;
}

/**
 * Convert sanitized {@link IconOptions} and {@link IconBadgeOptions} into a normalized
 * {@link PinSpriteSpec} ready for {@link SpriteAtlas} and `MarkerClusterGpuLayer`.
 * @param iconSpec Raw or sanitized icon specification.
 * @param badgeOptions Optional corner badge specifications.
 * @returns Normalized {@link PinSpriteSpec}.
 */
export function toPinSpriteSpec(
    iconSpec: IconOptions | null | undefined,
    badgeOptions?: IconBadgeOptions[] | null,
): PinSpriteSpec {
    const safeSpec = sanitizeIconOptions(iconSpec);
    const safeBadges = sanitizeBadgeOptions(badgeOptions);
    const spriteSpec: PinSpriteSpec = {};
    if (safeSpec.shape) spriteSpec.shape = safeSpec.shape;
    if (safeSpec.markerColor) spriteSpec.markerColor = safeSpec.markerColor;
    if (safeSpec.iconColor) spriteSpec.iconColor = safeSpec.iconColor;
    if (safeSpec.icon) spriteSpec.icon = safeSpec.icon;
    if (safeSpec.prefix) spriteSpec.prefix = safeSpec.prefix;
    if (safeSpec.number) spriteSpec.number = safeSpec.number;
    if (safeBadges.length > 0) spriteSpec.badges = safeBadges;
    return spriteSpec;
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
 * Build sanitized inner HTML markup for a pin preview from resolved Lucide/emoji/text glyphs.
 * @param safeSpec Sanitized icon specification.
 * @param iconFactory {@link IconFactory} used for glyph classification and SVG lookup.
 * @returns Sanitized inner HTML fragment string.
 */
function buildFallbackInnerHtml(
    safeSpec: IconOptions,
    iconFactory: IconFactory,
): string {
    const color = safeSpec.iconColor || 'white';
    const glyph = iconFactory.resolveGlyph(safeSpec);
    if (glyph.kind === 'lucide') {
        const svgEl = iconFactory.getIcon(safeSpec);
        if (svgEl) {
            return new XMLSerializer().serializeToString(svgEl);
        }
        return `<span class="mv-lucide-icon" aria-hidden="true" style="color:${color}"></span>`;
    }
    if (glyph.kind === 'emoji') {
        return `<p class="mv-emoji-icon" style="color:${color}">${escapeHtml(glyph.emoji)}</p>`;
    }
    if (glyph.kind === 'text') {
        return `<p class="mv-emoji-icon" style="color:${color}">${escapeHtml(glyph.text)}</p>`;
    }
    if (safeSpec.number) {
        return `<p class="mv-emoji-icon" style="color:${color}">${escapeHtml(safeSpec.number)}</p>`;
    }
    return '';
}

/**
 * Build sanitized fallback HTML representing a marker pin and its inner glyph.
 * @param safeSpec Sanitized icon specification.
 * @param resolvedColor Resolved hex/CSS color for the pin background.
 * @param iconFactory {@link IconFactory} used for glyph rendering.
 * @returns Sanitized HTML string for fallback UI previews.
 */
function buildPinFallbackHtml(
    safeSpec: IconOptions,
    resolvedColor: string,
    iconFactory: IconFactory,
): string {
    const inner = buildFallbackInnerHtml(safeSpec, iconFactory);
    const shape = safeSpec.shape || 'circle';
    if (shape === 'simple-circle') {
        return `<div class="mv-simple-circle-marker" style="background-color: ${resolvedColor}">${inner}</div>`;
    }
    const extraCls = safeSpec.extraClasses ? ` ${safeSpec.extraClasses}` : '';
    return `<div class="mv-pin-preview mv-pin-shape-${shape}${extraCls}" style="background-color: ${resolvedColor}">${inner}</div>`;
}

/**
 * Resolve the active DOM `Document` safely across Obsidian popout windows and JSDOM tests.
 * @returns Active `Document` instance, or `undefined` in non-DOM runtimes.
 */
function getDefaultDocument(): Document | undefined {
    if (typeof activeDocument !== 'undefined') return activeDocument;
    return typeof window !== 'undefined' ? window.document : undefined;
}

/**
 * Create a typed HTML element in `doc`, preferring Obsidian's popout-safe `doc.win.createEl()`
 * helper when available and falling back to standard DOM `doc.createElement()` in headless tests.
 * @param doc Owning `Document`.
 * @param tag HTML tag name.
 * @returns Newly created element owned by `doc`.
 */
function createDocElement<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
): HTMLElementTagNameMap[K] {
    const obsidianDoc = doc as Document & {
        win?: { createEl?: (tagName: K) => HTMLElementTagNameMap[K] };
    };
    if (typeof obsidianDoc.win?.createEl === 'function') {
        return obsidianDoc.win.createEl(tag);
    }
    return doc.createElement(tag);
}

/**
 * Append up to four sanitized corner badge DOM elements (`tl`, `tr`, `bl`, `br`) inside a
 * fallback pin preview container.
 * @param rootEl Pin preview container element.
 * @param badges Sanitized corner badge list.
 * @param doc Owning `Document` for DOM node creation.
 */
function appendFallbackBadges(
    rootEl: HTMLElement,
    badges: IconBadgeOptions[],
    doc: Document,
): void {
    let index = 0;
    for (const badge of badges) {
        if (!badge.badge) continue;
        const badgeDiv = createDocElement(doc, 'div');
        badgeDiv.classList.add(
            'mv-badge',
            BADGE_POSITION_CLASSES[index % BADGE_POSITION_CLASSES.length],
        );
        if (badge.backColor) {
            badgeDiv.style.backgroundColor = badge.backColor;
        }
        if (badge.textColor) {
            badgeDiv.style.color = badge.textColor;
        }
        if (badge.border) {
            badgeDiv.style.border = badge.border;
        }
        const textSpan = createDocElement(doc, 'span');
        textSpan.className = 'mv-badge-text';
        textSpan.textContent = badge.badge;
        if (badge.cssFilters) {
            textSpan.style.filter = badge.cssFilters;
        }
        badgeDiv.appendChild(textSpan);
        rootEl.appendChild(badgeDiv);
        index++;
    }
}

/**
 * Render a compiled {@link RenderedPinIcon} into a DOM element using the Canvas2D PNG data URL
 * when available (Electron/Chromium/WebKit) or a clean, XSS-safe DOM fallback (JSDOM/headless).
 * @param descriptor Compiled pin icon descriptor.
 * @param doc Target `Document` that will own the created DOM tree.
 * @param iconFactory {@link IconFactory} providing optional SVG glyph lookup for DOM fallback.
 * @returns Newly constructed `HTMLElement` representing the pin preview.
 */
function renderDescriptorElement(
    descriptor: RenderedPinIcon,
    doc: Document,
    iconFactory: IconFactory,
): HTMLElement {
    const wrapper = createDocElement(doc, 'div');
    wrapper.classList.add('mv-pin-preview');
    const shape = descriptor.options.shape || 'circle';
    wrapper.classList.add(`mv-pin-shape-${shape}`);
    if (descriptor.options.extraClasses) {
        for (const cls of descriptor.options.extraClasses.split(/\s+/)) {
            if (cls) wrapper.classList.add(cls);
        }
    }
    if (
        typeof descriptor.options.opacity === 'number' &&
        Number.isFinite(descriptor.options.opacity) &&
        descriptor.options.opacity < 1
    ) {
        wrapper.style.opacity = String(descriptor.options.opacity);
    }

    if (isSafePngDataUrl(descriptor.dataUrl)) {
        const img = createDocElement(doc, 'img');
        img.className = 'mv-pin-preview-img';
        img.src = descriptor.dataUrl;
        img.alt = '';
        img.setAttribute('aria-hidden', 'true');
        const hasBadges = descriptor.badges.length > 0;
        if (shape === 'emoji') {
            img.width = hasBadges ? 42 : 36;
            img.height = hasBadges ? 42 : 36;
        } else if (shape === 'emoji-pin') {
            img.width = hasBadges ? 44 : 36;
            img.height = hasBadges ? 52 : 46;
        } else if (shape === 'simple-circle') {
            img.width = 38;
            img.height = 38;
        } else {
            img.width = 44;
            img.height = 52;
        }
        wrapper.appendChild(img);
        return wrapper;
    }

    // Safe DOM fallback (e.g. JSDOM where Canvas2D returns null)
    wrapper.classList.add('mv-pin-preview-fallback');
    if (shape === 'simple-circle' || shape === 'emoji') {
        wrapper.classList.add('mv-simple-circle-marker');
    }
    wrapper.style.backgroundColor = descriptor.color;

    const glyph = iconFactory.resolveGlyph(descriptor.options);
    const glyphColor =
        descriptor.options.iconColor ||
        (shape === 'emoji' || shape === 'emoji-pin' ? '#1e293b' : 'white');
    if (glyph.kind === 'lucide') {
        const svgEl = iconFactory.getIcon(descriptor.options);
        if (svgEl) {
            const inertDoc = doc.implementation.createHTMLDocument('');
            const cloned = inertDoc.importNode(svgEl, true);
            const sanitized = sanitizeImportedNode(cloned);
            if (sanitized) {
                wrapper.appendChild(doc.importNode(sanitized, true));
            }
        } else {
            const glyphSpan = createDocElement(doc, 'span');
            glyphSpan.className = 'mv-lucide-icon';
            glyphSpan.dataset.lucide = glyph.name;
            glyphSpan.style.color = glyphColor;
            wrapper.appendChild(glyphSpan);
        }
    } else if (glyph.kind === 'emoji') {
        const emojiEl = createDocElement(doc, 'p');
        emojiEl.className = 'mv-emoji-icon';
        emojiEl.style.color = glyphColor;
        emojiEl.textContent = glyph.emoji;
        wrapper.appendChild(emojiEl);
    } else if (glyph.kind === 'text') {
        const textEl = createDocElement(doc, 'p');
        textEl.className = 'mv-emoji-icon';
        textEl.style.color = glyphColor;
        textEl.textContent = glyph.text;
        wrapper.appendChild(textEl);
    } else if (descriptor.options.number) {
        const numEl = createDocElement(doc, 'p');
        numEl.className = 'mv-emoji-icon';
        numEl.style.color = glyphColor;
        numEl.textContent = descriptor.options.number;
        wrapper.appendChild(numEl);
    }

    if (descriptor.badges.length > 0) {
        appendFallbackBadges(wrapper, descriptor.badges, doc);
    }
    return wrapper;
}

/**
 * Evaluate display rules for a `FileMarker` and construct its pure-WebGL
 * {@link RenderedPinIcon} descriptor plus clamped marker opacity.
 * @param marker The marker to style.
 * @param displayRulesCache Pre-compiled display rules cache evaluated in rule order.
 * @param iconFactory Optional {@link IconFactory} wrapping `SpriteAtlas` and Lucide lookup.
 * @returns Tuple `[icon, opacity]` where `opacity` is clamped to `[0, 1]`.
 */
export function getIconFromRules(
    marker: FileMarker,
    displayRulesCache: DisplayRulesCache,
    iconFactory?: IconFactory,
): [RenderedPinIcon, number] {
    const [iconOptions, _pathOptions, badgeOptions] =
        displayRulesCache.runOn(marker);
    const opacity =
        typeof iconOptions?.opacity === 'number' &&
        Number.isFinite(iconOptions.opacity)
            ? Math.min(1, Math.max(0, iconOptions.opacity))
            : 1.0;
    return [
        getIconFromOptions(iconOptions, badgeOptions, iconFactory),
        opacity,
    ];
}

/**
 * Construct a pure-WebGL {@link RenderedPinIcon} descriptor from sanitized display-rule
 * icon and badge options using {@link SpriteAtlas} for HiDPI PNG synthesis.
 *
 * Strips any untrusted `innerHTML` or arbitrary fields, validates colors via
 * {@link sanitizeCssColor}, resolves named ExtraMarkers palette aliases via
 * {@link resolveMarkerColor}, and builds a {@link PinSpriteSpec} ready for GPU rendering.
 * @param iconSpec Raw icon specification (typically merged from display rules).
 * @param badgeOptions Ordered list of corner badge definitions to render onto the icon.
 * @param iconFactory Optional {@link IconFactory} (defaults to a lazy shared instance).
 * @returns Compiled {@link RenderedPinIcon} descriptor with `spriteSpec`, `dataUrl`, `html`, and `createIcon()`.
 */
export function getIconFromOptions(
    iconSpec: IconOptions,
    badgeOptions: IconBadgeOptions[] = [],
    iconFactory?: IconFactory,
): RenderedPinIcon {
    const factory = iconFactory ?? getDefaultIconFactory();
    const safeSpec = sanitizeIconOptions(iconSpec, factory.getIconLookup());
    const safeBadges = sanitizeBadgeOptions(badgeOptions);
    const spriteSpec: PinSpriteSpec = {};
    if (safeSpec.shape) spriteSpec.shape = safeSpec.shape;
    if (safeSpec.markerColor) spriteSpec.markerColor = safeSpec.markerColor;
    if (safeSpec.iconColor) spriteSpec.iconColor = safeSpec.iconColor;
    if (safeSpec.icon) spriteSpec.icon = safeSpec.icon;
    if (safeSpec.prefix) spriteSpec.prefix = safeSpec.prefix;
    if (safeSpec.number) spriteSpec.number = safeSpec.number;
    if (safeBadges.length > 0) spriteSpec.badges = safeBadges;

    const shapeLower = (safeSpec.shape ?? '').trim().toLowerCase();
    const color =
        shapeLower === 'emoji'
            ? safeSpec.markerColor
                ? resolveMarkerColor(safeSpec.markerColor, 'transparent')
                : 'transparent'
            : shapeLower === 'emoji-pin'
              ? resolveMarkerColor(safeSpec.markerColor, '#d63e2a')
              : resolveMarkerColor(safeSpec.markerColor);
    const rawDataUrl = factory.renderPinDataUrl(spriteSpec);
    const dataUrl = isSafePngDataUrl(rawDataUrl) ? rawDataUrl : undefined;
    const html = buildPinFallbackHtml(safeSpec, color, factory);

    const descriptor: RenderedPinIcon = {
        options: safeSpec,
        badges: safeBadges,
        color,
        html,
        ...(dataUrl ? { dataUrl } : {}),
        spriteSpec,
        createIcon: (targetDoc?: Document): HTMLElement => {
            const doc = targetDoc ?? getDefaultDocument();
            if (!doc) {
                throw new Error(
                    'Cannot create pin icon element without an active Document.',
                );
            }
            return renderDescriptorElement(descriptor, doc, factory);
        },
    };
    return descriptor;
}

/**
 * Type guard identifying a compiled {@link RenderedPinIcon} descriptor.
 * @param value Candidate value to inspect.
 * @returns `true` if `value` is a {@link RenderedPinIcon}.
 */
function isRenderedPinIcon(value: unknown): value is RenderedPinIcon {
    if (!value || typeof value !== 'object') return false;
    const rec = value as Record<string, unknown>;
    return (
        typeof rec.spriteSpec === 'object' &&
        rec.spriteSpec !== null &&
        typeof rec.options === 'object' &&
        rec.options !== null &&
        Array.isArray(rec.badges)
    );
}

/**
 * Type guard identifying a legacy DivIcon-like object carrying `options.html`.
 * @param value Candidate value to inspect.
 * @returns `true` if `value` carries an `options.html` payload.
 */
function isLegacyHtmlIcon(value: unknown): value is LegacyIconLike {
    if (!value || typeof value !== 'object') return false;
    const rec = value as Record<string, unknown>;
    return (
        typeof rec.options === 'object' &&
        rec.options !== null &&
        'html' in (rec.options as Record<string, unknown>)
    );
}

/**
 * Render a compiled {@link RenderedPinIcon} or legacy HTML icon object into `containerEl`
 * with strict inert-DOM XSS sanitization.
 * @param containerEl Host container element receiving the rendered preview element.
 * @param icon Compiled {@link RenderedPinIcon} descriptor or legacy `{ options: { html } }` object.
 * @returns The rendered `HTMLElement` appended into `containerEl`.
 */
export function createIconElement(
    containerEl: HTMLElement,
    icon: RenderedPinIcon | LegacyIconLike,
): HTMLElement;
/**
 * Compile and render marker {@link IconOptions} and optional corner badges directly into
 * `containerEl` using {@link SpriteAtlas} (or safe DOM fallback when Canvas2D is unavailable).
 * @param containerEl Host container element receiving the rendered preview element.
 * @param iconOptions Raw or sanitized marker icon options.
 * @param badgeOptions Optional corner badge definitions.
 * @param iconFactory Optional {@link IconFactory} instance.
 * @returns The rendered `HTMLElement` appended into `containerEl`.
 */
export function createIconElement(
    containerEl: HTMLElement,
    iconOptions: IconOptions,
    badgeOptions?: IconBadgeOptions[],
    iconFactory?: IconFactory,
): HTMLElement;
export function createIconElement(
    containerEl: HTMLElement,
    iconOrOptions: RenderedPinIcon | LegacyIconLike | IconOptions,
    badgeOptions?: IconBadgeOptions[],
    iconFactory?: IconFactory,
): HTMLElement {
    const doc = containerEl.ownerDocument ?? getDefaultDocument();
    if (!doc) {
        throw new Error(
            'Cannot create pin icon element without an active Document.',
        );
    }

    if (isRenderedPinIcon(iconOrOptions)) {
        const el = iconOrOptions.createIcon(doc);
        containerEl.appendChild(el);
        return el;
    }

    if (isLegacyHtmlIcon(iconOrOptions)) {
        const obsidianEl = containerEl as HTMLElement & {
            createDiv?: () => HTMLDivElement;
        };
        const element =
            typeof obsidianEl.createDiv === 'function'
                ? obsidianEl.createDiv()
                : (() => {
                      const d = createDocElement(doc, 'div');
                      containerEl.appendChild(d);
                      return d;
                  })();
        const html = iconOrOptions.options?.html;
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
    }

    if (
        iconOrOptions &&
        typeof iconOrOptions === 'object' &&
        'createIcon' in iconOrOptions &&
        typeof iconOrOptions.createIcon === 'function'
    ) {
        const legacyCreator =
            iconOrOptions.createIcon as () => HTMLElement | null;
        const created = legacyCreator();
        if (created) {
            containerEl.appendChild(created);
            return created;
        }
    }

    const compiled = getIconFromOptions(
        iconOrOptions ?? {},
        badgeOptions ?? [],
        iconFactory,
    );
    const el = compiled.createIcon(doc);
    containerEl.appendChild(el);
    return el;
}

/** Optional configuration for {@link IconFactory}. */
export interface IconFactoryOptions {
    /** Optional pre-existing {@link SpriteAtlas} instance to share. */
    atlas?: SpriteAtlas;
    /** Optional Lucide SVG resolver override (defaults to Obsidian's `getIcon`). */
    iconResolver?: LucideIconLookup;
}

/**
 * Lightweight, pure-WebGL icon factory wrapping {@link SpriteAtlas} and
 * {@link resolveIconGlyph} (Obsidian Lucide icons + emoji/text glyphs) with zero
 * Font Awesome runtime bundle and zero `window.L` mutations.
 */
export class IconFactory {
    /** Whether {@link init} has been invoked (maintained for lazy-init compatibility). */
    public initialized: boolean = false;
    /** Underlying GPU sprite & PNG preview atlas. */
    public readonly atlas: SpriteAtlas;
    private readonly iconLookup: LucideIconLookup;

    /**
     * Create a new {@link IconFactory} optionally bound to an owning DOM container's `Document`.
     * @param containerEl Optional host element used to obtain an owning `Document` for offscreen canvases.
     * @param options Optional shared {@link SpriteAtlas} or custom Lucide icon lookup.
     */
    constructor(
        containerEl?: HTMLElement | null,
        options?: IconFactoryOptions,
    ) {
        const rawLookup = options?.iconResolver ?? lookupObsidianLucideIcon;
        this.iconLookup = (lucideName: string): SVGElement | null => {
            try {
                return rawLookup(lucideName);
            } catch {
                return null;
            }
        };
        this.atlas =
            options?.atlas ??
            new SpriteAtlas({
                doc: containerEl?.ownerDocument ?? undefined,
                iconResolver: this.iconLookup,
            });
    }

    /**
     * Mark the factory as initialized (idempotent no-op because Lucide + SpriteAtlas require no eager pack registration).
     */
    public init(): void {
        this.initialized = true;
    }

    /**
     * Return the Lucide SVG lookup function configured on this factory.
     * @returns Configured {@link LucideIconLookup} callback.
     */
    public getIconLookup(): LucideIconLookup {
        return this.iconLookup;
    }

    /**
     * Classify an {@link IconOptions} glyph into a Lucide slug, short text/emoji, or `'none'`.
     * @param iconSpec Icon specification providing `icon` and optional `prefix`.
     * @returns Classified {@link ResolvedIconGlyph}.
     */
    public resolveGlyph(iconSpec: IconOptions): ResolvedIconGlyph {
        if (!this.initialized) this.init();
        return resolveIconGlyph(
            iconSpec.icon,
            iconSpec.prefix,
            this.iconLookup,
        );
    }

    /**
     * Resolve a Font Awesome (`fa-*`) or Lucide icon specification to a styled `<svg>` element
     * via Obsidian's bundled Lucide icon registry.
     * @param iconSpec Icon specification providing `icon`, optional `prefix`, and optional `iconColor`.
     * @returns Cloned, colored `SVGElement`, or `null` if the icon is not a known Lucide glyph or cannot be resolved.
     */
    public getIcon(iconSpec: IconOptions): SVGElement | null {
        if (!this.initialized) this.init();
        const glyph = resolveIconGlyph(
            iconSpec.icon,
            iconSpec.prefix,
            this.iconLookup,
        );
        if (glyph.kind !== 'lucide') {
            return null;
        }
        const rawSvg = this.iconLookup(glyph.name);
        if (!rawSvg) {
            return null;
        }
        const cloned = rawSvg.cloneNode(true) as SVGElement;
        cloned.style.color = sanitizeCssColor(iconSpec.iconColor) || 'white';
        return cloned;
    }

    /**
     * Render a composite marker pin into a PNG `data:image/png;base64,...` data URL using {@link SpriteAtlas}.
     * @param spec Pin specification (shape, colors, glyph, badges).
     * @returns PNG data URL string, or `null` when Canvas2D encoding is unavailable.
     */
    public renderPinDataUrl(spec: PinSpriteSpec): string | null {
        if (!this.initialized) this.init();
        return this.atlas.renderPinToDataUrl(spec);
    }

    /**
     * Synthesize or retrieve a cached MapLibre RGBA sprite from {@link SpriteAtlas}.
     * @param spec Pin specification (shape, colors, glyph, badges).
     * @returns Deterministic sprite ID and RGBA pixel payload.
     */
    public getOrCreatePinSprite(spec: PinSpriteSpec): SynthesizedSprite {
        if (!this.initialized) this.init();
        return this.atlas.getOrCreatePinSprite(spec);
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
