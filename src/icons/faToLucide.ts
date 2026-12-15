/**
 * @module faToLucide
 *
 * Font Awesome to Lucide icon alias table and icon-glyph classifier for Pure-WebGL v7.0.
 * Maps 200+ legacy Font Awesome (`fa-*`) icon names—including all default Map View icons
 * and industrial/fieldwork/cartographic icons—to Obsidian's bundled Lucide icon slugs,
 * and classifies arbitrary icon strings into Lucide icons, short text/emoji glyphs, or none.
 */

import * as obsidian from 'obsidian';
import { normalizeEmojiGlyph } from 'src/icons/emojiPins';

/**
 * Discriminated union representing a classified marker glyph.
 */
export type ResolvedIconGlyph =
    | { kind: 'lucide'; name: string }
    | { kind: 'emoji'; emoji: string }
    | { kind: 'text'; text: string }
    | { kind: 'none' };

/**
 * Optional callback resolving a Lucide icon name to a live `<svg>` element
 * (defaults to Obsidian's `getIcon`).
 */
export type LucideIconLookup = (lucideName: string) => SVGElement | null;

/**
 * Comprehensive Font Awesome (`fa-*`) to Lucide icon slug table covering
 * all default Map View icons, Font Awesome v5/v6 aliases, outdoor/navigation
 * symbols, industrial/forensic fieldwork markers, transport, weather, and UI glyphs.
 */
export const FA_TO_LUCIDE: Readonly<Record<string, string>> = {
    // Core Map View defaults & navigation
    'fa-circle': 'circle',
    'fa-dot-circle': 'circle-dot',
    'fa-circle-dot': 'circle-dot',
    'fa-search': 'search',
    'fa-magnifying-glass': 'search',
    'fa-flag': 'flag',
    'fa-flag-checkered': 'flag',
    'fa-up-down-left-right': 'move',
    'fa-arrows-alt': 'move',
    'fa-arrows-up-down-left-right': 'move',
    'fa-hiking': 'footprints',
    'fa-person-hiking': 'footprints',
    'fa-walking': 'footprints',
    'fa-person-walking': 'footprints',
    'fa-running': 'footprints',
    'fa-person-running': 'footprints',
    'fa-shoe-prints': 'footprints',
    'fa-paw': 'paw-print',
    'fa-map-pin': 'map-pin',
    'fa-location-dot': 'map-pin',
    'fa-map-marker': 'map-pin',
    'fa-map-marker-alt': 'map-pin',
    'fa-location-pin': 'map-pin',
    'fa-thumbtack': 'pin',
    'fa-crosshairs': 'crosshair',
    'fa-location-crosshairs': 'locate-fixed',
    'fa-location-arrow': 'navigation',
    'fa-compass': 'compass',
    'fa-map': 'map',
    'fa-map-marked': 'map-pinned',
    'fa-map-marked-alt': 'map-pinned',
    'fa-map-location': 'map-pinned',
    'fa-map-location-dot': 'map-pinned',
    'fa-globe': 'globe',
    'fa-globe-americas': 'globe',
    'fa-globe-europe': 'globe',
    'fa-globe-africa': 'globe',
    'fa-globe-asia': 'globe',
    'fa-earth-americas': 'globe',
    'fa-earth-europe': 'globe',
    'fa-earth-africa': 'globe',
    'fa-earth-asia': 'globe',
    'fa-route': 'route',
    'fa-road': 'route',
    'fa-directions': 'navigation',
    'fa-diamond-turn-right': 'navigation',
    'fa-signs-post': 'signpost',
    'fa-map-signs': 'signpost',
    'fa-sign': 'signpost',
    'fa-parking': 'square-parking',
    'fa-square-parking': 'square-parking',

    // Favorites, ratings & status
    'fa-star': 'star',
    'fa-star-half': 'star-half',
    'fa-heart': 'heart',
    'fa-bookmark': 'bookmark',
    'fa-tag': 'tag',
    'fa-tags': 'tags',
    'fa-check': 'check',
    'fa-check-circle': 'check-circle',
    'fa-circle-check': 'check-circle',
    'fa-times': 'x',
    'fa-xmark': 'x',
    'fa-times-circle': 'x-circle',
    'fa-circle-xmark': 'x-circle',
    'fa-plus': 'plus',
    'fa-plus-circle': 'plus-circle',
    'fa-circle-plus': 'plus-circle',
    'fa-minus': 'minus',
    'fa-minus-circle': 'minus-circle',
    'fa-circle-minus': 'minus-circle',
    'fa-info': 'info',
    'fa-info-circle': 'info',
    'fa-circle-info': 'info',
    'fa-question': 'help-circle',
    'fa-question-circle': 'help-circle',
    'fa-circle-question': 'help-circle',
    'fa-exclamation': 'alert-circle',
    'fa-exclamation-circle': 'alert-circle',
    'fa-circle-exclamation': 'alert-circle',
    'fa-triangle-exclamation': 'alert-triangle',
    'fa-exclamation-triangle': 'alert-triangle',
    'fa-ban': 'ban',
    'fa-bell': 'bell',
    'fa-bell-slash': 'bell-off',

    // Industrial, energy, mining, hazards & fieldwork
    'fa-industry': 'factory',
    'fa-fire': 'flame',
    'fa-fire-flame-curved': 'flame',
    'fa-fire-flame-simple': 'flame',
    'fa-fire-extinguisher': 'flame-kindling',
    'fa-tint': 'droplet',
    'fa-droplet': 'droplet',
    'fa-water': 'waves',
    'fa-gas-pump': 'fuel',
    'fa-oil-can': 'fuel',
    'fa-bolt': 'zap',
    'fa-bolt-lightning': 'zap',
    'fa-skull': 'skull',
    'fa-skull-crossbones': 'skull',
    'fa-radiation': 'radiation',
    'fa-biohazard': 'biohazard',
    'fa-smog': 'cloud-fog',
    'fa-wind': 'wind',
    'fa-temperature-high': 'thermometer',
    'fa-temperature-low': 'thermometer-snowflake',
    'fa-thermometer-half': 'thermometer',
    'fa-hard-hat': 'hard-hat',
    'fa-helmet-safety': 'hard-hat',
    'fa-person-digging': 'shovel',
    'fa-digging': 'shovel',
    'fa-dumpster': 'trash-2',
    'fa-recycle': 'recycle',
    'fa-warehouse': 'warehouse',
    'fa-hammer': 'hammer',
    'fa-wrench': 'wrench',
    'fa-screwdriver-wrench': 'wrench',
    'fa-tools': 'wrench',
    'fa-cog': 'settings',
    'fa-gear': 'settings',
    'fa-cogs': 'cog',
    'fa-gears': 'cog',
    'fa-flask': 'flask-conical',
    'fa-vial': 'test-tube',
    'fa-microscope': 'microscope',
    'fa-atom': 'atom',
    'fa-magnet': 'magnet',
    'fa-gauge': 'gauge',
    'fa-tachometer-alt': 'gauge',
    'fa-battery-full': 'battery-full',
    'fa-battery-half': 'battery-medium',
    'fa-plug': 'plug',
    'fa-solar-panel': 'sun',
    'fa-lightbulb': 'lightbulb',

    // Buildings, civic, religion & landmarks
    'fa-home': 'home',
    'fa-house': 'home',
    'fa-building': 'building',
    'fa-building-columns': 'landmark',
    'fa-city': 'building-2',
    'fa-landmark': 'landmark',
    'fa-monument': 'landmark',
    'fa-archway': 'landmark',
    'fa-bridge': 'waypoints',
    'fa-bridge-water': 'waypoints',
    'fa-church': 'church',
    'fa-mosque': 'landmark',
    'fa-synagogue': 'landmark',
    'fa-torii-gate': 'landmark',
    'fa-cross': 'cross',
    'fa-hospital': 'hospital',
    'fa-clinic-medical': 'hospital',
    'fa-first-aid': 'briefcase-medical',
    'fa-kit-medical': 'briefcase-medical',
    'fa-suitcase-medical': 'briefcase-medical',
    'fa-pills': 'pill',
    'fa-stethoscope': 'stethoscope',
    'fa-school': 'school',
    'fa-graduation-cap': 'graduation-cap',
    'fa-university': 'landmark',
    'fa-store': 'store',
    'fa-shop': 'store',
    'fa-hotel': 'hotel',
    'fa-bed': 'bed',
    'fa-campground': 'tent',
    'fa-tent': 'tent',

    // Nature, terrain & animals
    'fa-mountain': 'mountain',
    'fa-mountain-sun': 'mountain',
    'fa-tree': 'tree-pine',
    'fa-trees': 'trees',
    'fa-leaf': 'leaf',
    'fa-seedling': 'sprout',
    'fa-feather': 'feather',
    'fa-feather-alt': 'feather',
    'fa-feather-pointed': 'feather',
    'fa-crow': 'bird',
    'fa-dove': 'bird',
    'fa-kiwi-bird': 'bird',
    'fa-fish': 'fish',
    'fa-horse': 'footprints',
    'fa-dog': 'dog',
    'fa-cat': 'cat',
    'fa-bug': 'bug',
    'fa-spider': 'bug',
    'fa-sun': 'sun',
    'fa-moon': 'moon',
    'fa-cloud': 'cloud',
    'fa-cloud-rain': 'cloud-rain',
    'fa-cloud-sun': 'cloud-sun',
    'fa-snowflake': 'snowflake',
    'fa-umbrella': 'umbrella',
    'fa-umbrella-beach': 'umbrella',
    'fa-swimming-pool': 'waves',
    'fa-person-swimming': 'waves',
    'fa-life-ring': 'life-buoy',

    // Transport & vehicles
    'fa-car': 'car',
    'fa-car-side': 'car',
    'fa-taxi': 'car',
    'fa-truck': 'truck',
    'fa-truck-pickup': 'truck',
    'fa-tractor': 'tractor',
    'fa-bicycle': 'bike',
    'fa-biking': 'bike',
    'fa-person-biking': 'bike',
    'fa-motorcycle': 'bike',
    'fa-bus': 'bus',
    'fa-bus-alt': 'bus',
    'fa-bus-simple': 'bus',
    'fa-train': 'train-front',
    'fa-train-subway': 'train-front',
    'fa-subway': 'train-front',
    'fa-tram': 'tram-front',
    'fa-plane': 'plane',
    'fa-plane-departure': 'plane-takeoff',
    'fa-plane-arrival': 'plane-landing',
    'fa-helicopter': 'plane',
    'fa-rocket': 'rocket',
    'fa-ship': 'ship',
    'fa-ferry': 'ship',
    'fa-sailboat': 'sailboat',
    'fa-anchor': 'anchor',

    // Food, drink & leisure
    'fa-utensils': 'utensils',
    'fa-cutlery': 'utensils',
    'fa-coffee': 'coffee',
    'fa-mug-hot': 'coffee',
    'fa-mug-saucer': 'coffee',
    'fa-beer': 'beer',
    'fa-beer-mug-empty': 'beer',
    'fa-wine-glass': 'wine',
    'fa-wine-glass-alt': 'wine',
    'fa-wine-bottle': 'wine',
    'fa-martini-glass': 'martini',
    'fa-cocktail': 'martini',
    'fa-pizza-slice': 'pizza',
    'fa-burger': 'utensils',
    'fa-ice-cream': 'ice-cream-cone',
    'fa-cake-candles': 'cake',
    'fa-birthday-cake': 'cake',

    // Media, photography, sound & comms
    'fa-camera': 'camera',
    'fa-camera-retro': 'camera',
    'fa-video': 'video',
    'fa-film': 'film',
    'fa-image': 'image',
    'fa-images': 'images',
    'fa-photo-film': 'image',
    'fa-eye': 'eye',
    'fa-eye-slash': 'eye-off',
    'fa-binoculars': 'binoculars',
    'fa-music': 'music',
    'fa-microphone': 'mic',
    'fa-microphone-alt': 'mic',
    'fa-headphones': 'headphones',
    'fa-headphones-alt': 'headphones',
    'fa-volume-high': 'volume-2',
    'fa-volume-up': 'volume-2',
    'fa-volume-mute': 'volume-x',
    'fa-volume-xmark': 'volume-x',
    'fa-wave-square': 'audio-waveform',
    'fa-tower-broadcast': 'radio-tower',
    'fa-broadcast-tower': 'radio-tower',
    'fa-radio': 'radio',
    'fa-satellite': 'satellite',
    'fa-satellite-dish': 'satellite-dish',
    'fa-wifi': 'wifi',
    'fa-signal': 'signal',
    'fa-phone': 'phone',
    'fa-phone-alt': 'phone',
    'fa-mobile': 'smartphone',
    'fa-mobile-alt': 'smartphone',
    'fa-envelope': 'mail',
    'fa-envelope-open': 'mail-open',
    'fa-comment': 'message-circle',
    'fa-comments': 'messages-square',

    // Documents, office, security & people
    'fa-book': 'book',
    'fa-book-open': 'book-open',
    'fa-newspaper': 'newspaper',
    'fa-file': 'file',
    'fa-file-alt': 'file-text',
    'fa-file-lines': 'file-text',
    'fa-folder': 'folder',
    'fa-folder-open': 'folder-open',
    'fa-archive': 'archive',
    'fa-box-archive': 'archive',
    'fa-box': 'box',
    'fa-pen': 'pen',
    'fa-pencil': 'pencil',
    'fa-pencil-alt': 'pencil',
    'fa-edit': 'pencil',
    'fa-trash': 'trash-2',
    'fa-trash-alt': 'trash-2',
    'fa-trash-can': 'trash-2',
    'fa-download': 'download',
    'fa-upload': 'upload',
    'fa-link': 'link',
    'fa-external-link-alt': 'external-link',
    'fa-up-right-from-square': 'external-link',
    'fa-share': 'share-2',
    'fa-share-alt': 'share-2',
    'fa-share-nodes': 'share-2',
    'fa-clock': 'clock',
    'fa-calendar': 'calendar',
    'fa-calendar-alt': 'calendar',
    'fa-calendar-days': 'calendar',
    'fa-history': 'history',
    'fa-clock-rotate-left': 'history',
    'fa-hourglass': 'hourglass',
    'fa-shield': 'shield',
    'fa-shield-alt': 'shield',
    'fa-shield-halved': 'shield',
    'fa-lock': 'lock',
    'fa-unlock': 'unlock',
    'fa-key': 'key',
    'fa-user': 'user',
    'fa-users': 'users',
    'fa-user-group': 'users',
    'fa-briefcase': 'briefcase',

    // Commerce, awards & misc
    'fa-shopping-cart': 'shopping-cart',
    'fa-cart-shopping': 'shopping-cart',
    'fa-shopping-bag': 'shopping-bag',
    'fa-bag-shopping': 'shopping-bag',
    'fa-money-bill': 'banknote',
    'fa-money-bill-wave': 'banknote',
    'fa-coins': 'coins',
    'fa-credit-card': 'credit-card',
    'fa-gem': 'gem',
    'fa-crown': 'crown',
    'fa-trophy': 'trophy',
    'fa-medal': 'medal',
    'fa-award': 'award',
    'fa-gift': 'gift',
    'fa-ticket': 'ticket',
    'fa-ticket-alt': 'ticket',
    'fa-palette': 'palette',
    'fa-paint-brush': 'paintbrush',
    'fa-paintbrush': 'paintbrush',
    'fa-theater-masks': 'drama',
    'fa-masks-theater': 'drama',
    'fa-landmark-dome': 'landmark',
    'fa-scale-balanced': 'scale',
    'fa-balance-scale': 'scale',
    'fa-gavel': 'gavel',
    'fa-code': 'code',
    'fa-terminal': 'terminal',
    'fa-database': 'database',
    'fa-server': 'server',
    'fa-layer-group': 'layers',
    'fa-sliders': 'sliders-horizontal',
    'fa-filter': 'filter',
    'fa-sync': 'refresh-cw',
    'fa-arrows-rotate': 'refresh-cw',
    'fa-expand': 'maximize-2',
    'fa-compress': 'minimize-2',
};

/** Set of all canonical Lucide target icon names referenced in {@link FA_TO_LUCIDE}. */
const KNOWN_LUCIDE_NAMES = new Set<string>(Object.values(FA_TO_LUCIDE));

const LUCIDE_SLUG_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const DIGITS_ONLY_RE = /^\d{1,3}$/;

/**
 * Safely invoke Obsidian's built-in `getIcon(name)` helper if available in the runtime.
 * Works cleanly in Obsidian Desktop/Mobile as well as headless Vitest suites where
 * the test mock may not export `getIcon`.
 * @param lucideName Canonical Lucide icon slug (e.g. `'factory'`, `'map-pin'`).
 * @returns Live `SVGElement` cloned/created by Obsidian, or `null` when unavailable.
 */
export function lookupObsidianLucideIcon(
    lucideName: string,
): SVGElement | null {
    const trimmed = lucideName.trim();
    if (!trimmed) return null;
    const maybeGetIcon = obsidian.getIcon;
    if (typeof maybeGetIcon !== 'function') {
        return null;
    }
    try {
        return maybeGetIcon(trimmed) ?? null;
    } catch {
        return null;
    }
}

/**
 * Map a Font Awesome icon name (with or without leading `fa-` prefix) to its
 * canonical Lucide slug using {@link FA_TO_LUCIDE}.
 * @param faName Font Awesome icon identifier (e.g. `'fa-industry'` or `'industry'`).
 * @returns Matching Lucide icon slug, or `null` if not present in the alias table.
 */
export function mapFaToLucide(faName: string): string | null {
    if (typeof faName !== 'string') return null;
    const lower = faName.trim().toLowerCase();
    if (!lower) return null;
    if (lower in FA_TO_LUCIDE) {
        return FA_TO_LUCIDE[lower];
    }
    const prefixed = lower.startsWith('fa-') ? lower : `fa-${lower}`;
    if (prefixed in FA_TO_LUCIDE) {
        return FA_TO_LUCIDE[prefixed];
    }
    return null;
}

/**
 * Classify a marker or badge icon specification into a Lucide icon slug,
 * a short textual/emoji glyph, or `'none'`.
 *
 * Resolution order:
 * 1. Blank/whitespace -> `{ kind: 'none' }`.
 * 2. Validated Unicode emojis / flag pairs / keycaps / ZWJ sequences -> `{ kind: 'emoji', emoji }`.
 * 3. Explicit `lucide:<slug>` prefix -> `{ kind: 'lucide', name }`.
 * 4. Font Awesome `fa-<name>` prefix -> lookup in {@link FA_TO_LUCIDE}, falling back
 *    to the stripped kebab-case slug so Obsidian `getIcon` can still resolve matching names.
 * 5. Pure digits (`'1'`, `'42'`) or single characters (`'A'`, `'?'`) -> `{ kind: 'text', text }`.
 * 6. Known Lucide / bare Font Awesome alias (or confirmed by `lookupLucide` / Obsidian `getIcon`),
 *    or multi-character lowercase kebab-case slug (`length >= 4`) -> `{ kind: 'lucide', name }`.
 * 7. Short 1–3 code-point labels (`'HQ'`, `'S1'`, `'★'`) -> `{ kind: 'text', text }`.
 * 8. Otherwise `{ kind: 'none' }`.
 *
 * @param iconName Raw icon string from `IconOptions.icon`, display rules, or GeoJSON `marker-symbol`.
 * @param prefix Optional icon prefix (e.g. `'fas'`, `'far'`, `'fab'`, `'lucide'`).
 * @param lookupLucide Optional Lucide icon probe (defaults to {@link lookupObsidianLucideIcon}).
 * @returns Classified {@link ResolvedIconGlyph} discriminated union.
 */
export function resolveIconGlyph(
    iconName?: string,
    prefix?: string,
    lookupLucide: LucideIconLookup = lookupObsidianLucideIcon,
): ResolvedIconGlyph {
    if (typeof iconName !== 'string') {
        return { kind: 'none' };
    }
    const trimmed = iconName.trim();
    if (!trimmed) {
        return { kind: 'none' };
    }

    // 1. Validated Unicode emojis and flag pictographs (grapheme-normalized)
    const normalizedEmoji = normalizeEmojiGlyph(trimmed);
    if (normalizedEmoji) {
        return { kind: 'emoji', emoji: normalizedEmoji };
    }

    const lower = trimmed.toLowerCase();
    const lowerPrefix =
        typeof prefix === 'string' ? prefix.trim().toLowerCase() : '';

    // 2. Explicit `lucide:` prefix
    if (lower.startsWith('lucide:')) {
        const slug = lower.slice('lucide:'.length).trim();
        if (slug && LUCIDE_SLUG_RE.test(slug)) {
            return { kind: 'lucide', name: slug };
        }
        return { kind: 'none' };
    }

    // 3. Explicit `fa-` prefix
    if (lower.startsWith('fa-')) {
        const mapped = FA_TO_LUCIDE[lower];
        if (mapped) {
            return { kind: 'lucide', name: mapped };
        }
        const bare = lower.slice(3).trim();
        if (bare && LUCIDE_SLUG_RE.test(bare)) {
            return { kind: 'lucide', name: bare };
        }
        return { kind: 'none' };
    }

    // 4. Pure 1–3 digit numbers or single characters are short text badges/labels
    const codePoints = Array.from(trimmed);
    if (DIGITS_ONLY_RE.test(trimmed)) {
        return { kind: 'text', text: trimmed };
    }
    if (codePoints.length === 1) {
        if (lowerPrefix === 'lucide' && LUCIDE_SLUG_RE.test(lower)) {
            return { kind: 'lucide', name: lower };
        }
        return { kind: 'text', text: trimmed };
    }

    // 5. Lowercase kebab-case identifiers: match FA aliases, known Lucide names, or runtime Obsidian lookup
    if (trimmed === lower && LUCIDE_SLUG_RE.test(lower)) {
        const mappedFa = FA_TO_LUCIDE[`fa-${lower}`];
        if (mappedFa) {
            return { kind: 'lucide', name: mappedFa };
        }
        if (KNOWN_LUCIDE_NAMES.has(lower)) {
            return { kind: 'lucide', name: lower };
        }
        if (lookupLucide(lower) !== null) {
            return { kind: 'lucide', name: lower };
        }
        if (
            lowerPrefix === 'lucide' ||
            lowerPrefix === 'fas' ||
            lowerPrefix === 'far' ||
            lowerPrefix === 'fab' ||
            lowerPrefix === 'fa' ||
            lower.length >= 4 ||
            lower.includes('-')
        ) {
            return { kind: 'lucide', name: lower };
        }
    }

    // 6. Short 1–3 code-point labels (e.g. 'HQ', 'S1', 'AB', 'P2')
    if (codePoints.length <= 3) {
        return { kind: 'text', text: trimmed };
    }

    // 7. Mixed-case bare Font Awesome or Lucide name fallback when explicitly prefixed
    if (
        (lowerPrefix === 'fas' ||
            lowerPrefix === 'far' ||
            lowerPrefix === 'fab' ||
            lowerPrefix === 'fa' ||
            lowerPrefix === 'lucide') &&
        LUCIDE_SLUG_RE.test(lower)
    ) {
        const mappedFa = FA_TO_LUCIDE[`fa-${lower}`];
        if (mappedFa) {
            return { kind: 'lucide', name: mappedFa };
        }
        return { kind: 'lucide', name: lower };
    }

    return { kind: 'none' };
}
