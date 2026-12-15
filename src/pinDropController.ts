/**
 * @module pinDropController
 * Interactive controller orchestrating GPS pin drops, crosshair aiming, touch long-press placement,
 * GPU-rendered draggable pin and geodesic accuracy-ring overlays (`mv-pindrop`), Svelte `PinDropSheet`
 * lifecycle, and serialized vault-note persistence for a single `MapContainer`.
 *
 * Concurrency & persistence invariants:
 * - **Monotonic `acquisitionSeq` & warm-cache safety**: GPS requests increment `acquisitionSeq`
 *   and compare `this.acquisitionSeq === reqSeq` inside `onProgress` / completion handlers without
 *   closing over `const handle`, preventing TDZ `ReferenceError` when `startLocationAcquisition`
 *   invokes `onProgress` synchronously from a warm cache and discarding stale callbacks on cancel.
 * - **Serialized `persistQueue`**: all note writes (`appendPinToNote`, `updatePinCoordsInNote`,
 *   `updatePinInNote`, `deletePinFromNote`) chain onto a single promise queue so overlapping GPS
 *   refinements, drags, and metadata edits execute strictly in order.
 * - **Deferred coarse-GPS writes & pure-drag preservation**: coarse `'approximate'` ticks while
 *   still refining defer note creation until a sharper fix or session close; dragging a pin whose
 *   metadata was not edited updates only `(geo:lat,lng)` so legacy `tag:foo` syntax stays intact.
 */

import { App, MarkdownView, Notice, TFile } from 'obsidian';
import type { DisplayRulesCache } from 'src/displayRulesCache';
import type { MapEngine } from 'src/engine/mapEngine';
import type { GpuPinDropState } from 'src/engine/markerClusterGpuLayer';
import { FileMarker, type EmojiOrigin } from 'src/fileMarker';
import { GeoLatLng, type LatLngInput } from 'src/geo/latLng';
import {
    extractLeadingEmoji,
    normalizeEmojiGlyph,
    segmentGraphemes,
} from 'src/icons/emojiPins';
import type MapViewPlugin from 'src/main';
import type { MapContainer } from 'src/mapContainer';
import type { PinSpriteSpec } from 'src/markerIcons';
import { NoteSelectDialog } from 'src/noteSelectDialog';
import {
    appendPinToNote,
    deletePinFromNote,
    formatCoordinatePair,
    formatDefaultPinLabel,
    normalizeLatLng,
    normalizePinTags,
    type PinDropSheetState,
    type PinLineData,
    updatePinCoordsInNote,
    updatePinInNote,
} from 'src/pinListUtils';
import {
    type AcquireLocationHandle,
    classifyAccuracy,
    computeZoomTouchPrecisionMeters,
    formatAccuracyMeters,
    getAccuracyVisualStyle,
    type RealTimeLocation,
    startLocationAcquisition,
} from 'src/realTimeLocation';
import type { DisplayRule, PluginSettings } from 'src/settings';
import { mount, unmount } from 'svelte';
import PinDropSheet from './components/PinDropSheet.svelte';

type ActivePinSession = {
    source: 'gps' | 'thumb' | 'crosshair' | 'existing';
    isFrontmatter: boolean;
    file: TFile;
    heading: string | null;
    lineIndex: number | undefined;
    latlng: GeoLatLng;
    accuracyMeters: number;
    isRefining: boolean;
    altitudeMeters: number | null;
    label: string;
    note: string;
    tags: string[];
    emoji?: string;
    emojiSource?: EmojiOrigin;
    baseIconSpec?: PinSpriteSpec;
    fallbackIconSpec?: PinSpriteSpec;
    explicitColorRule?: boolean;
    userMovedPin: boolean;
    /** True once a create/append write has been scheduled or pin came from an existing note line */
    persisted: boolean;
    /** True if the pin's label, note, or tags were explicitly edited in this session */
    metadataEdited: boolean;
};

/**
 * Strip a leading emoji grapheme (plus surrounding whitespace/formatters) from an inline
 * pin label so clicking "None" on a label-detected emoji pin permanently clears it.
 * @param label Existing inline pin label.
 * @returns Label text with its leading emoji grapheme removed, or `label` unchanged if none.
 */
function stripLeadingEmojiFromLabel(label: string): string {
    const leading = extractLeadingEmoji(label);
    if (!leading) return label;
    const trimmedStart = label.replace(
        /^[\s\u061C\u200B\u200C\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069\uFEFF\u00AD]+/,
        '',
    );
    const graphemes = segmentGraphemes(trimmedStart);
    const first = graphemes[0];
    if (!first || normalizeEmojiGlyph(first) !== leading) {
        return label;
    }
    return trimmedStart.slice(first.length).trimStart();
}

/**
 * Remove `marker-shape` / `markerShape` from frontmatter ONLY when its normalized
 * value is `'emoji'` or `'emoji-pin'`, preserving unrelated shape settings for other plugins.
 * @param frontmatter Mutable YAML frontmatter object inside `processFrontMatter`.
 * @param key Property name (`'marker-shape'` or `'markerShape'`).
 */
function deleteEmojiOnlyMarkerShape(
    frontmatter: Record<string, unknown>,
    key: string,
): void {
    const raw = frontmatter[key];
    if (typeof raw === 'string') {
        const lower = raw.trim().toLowerCase();
        if (lower === 'emoji' || lower === 'emoji-pin') {
            delete frontmatter[key];
        }
    }
}

type TargetNoteRef = {
    file: TFile;
    heading: string | null;
};

type PinDropSheetInstance = {
    updateState: (next: PinDropSheetState, resetDraft?: boolean) => void;
    flushDraft: () => void;
};

const DEFAULT_QUICK_TAGS = ['#vantage', '#road', '#plume', '#stop'];

/**
 * Input sources for computing prioritized pin-drop quick-tag suggestions.
 */
export interface SuggestedTagSources {
    /** Tags already assigned to the currently edited pin (always included first). */
    activeTags: string[];
    /** User-configured quick tags from `PluginSettings.pinDropQuickTags`. */
    configuredQuickTags?: string[];
    /** Tags found on other pins in the current target note or active map view query. */
    contextualPinTags?: string[];
    /** Display rules whose `query` strings may reference `tag:#...` filters. */
    displayRules?: DisplayRule[];
    /** Maximum number of total suggested tags to return (defaults to `8`; active tags are never truncated). */
    maxSuggestions?: number;
}

/**
 * Extract concrete `#tag` names referenced in display-rule query strings, skipping wildcard patterns.
 * @param displayRules Display rules from plugin settings.
 * @returns Ordered list of `#tag` strings referenced across `displayRules`.
 */
export function extractTagsFromDisplayRules(
    displayRules: DisplayRule[] | undefined,
): string[] {
    if (!displayRules || displayRules.length === 0) return [];
    const extracted: string[] = [];
    const ruleTagRe = /tag:(#?[^\s"')]+)/gi;
    for (const rule of displayRules) {
        if (!rule?.query) continue;
        for (const match of rule.query.matchAll(ruleTagRe)) {
            const raw = match[1]?.trim();
            if (!raw || raw.includes('*')) continue;
            const norm = raw.startsWith('#') ? raw : `#${raw}`;
            if (norm.length > 1) extracted.push(norm);
        }
    }
    return extracted;
}

/**
 * Assemble case-insensitively deduplicated quick-tag suggestions strictly following the
 * 5-tier priority cascade:
 * 1. Active tags on the current pin,
 * 2. User-configured `settings.pinDropQuickTags`,
 * 3. Tags used on other pins in the current note or active map query,
 * 4. Tags referenced in `settings.displayRules`,
 * 5. Built-in `DEFAULT_QUICK_TAGS` fallback.
 *
 * Unrelated vault-wide tags from `plugin.allTags` are intentionally excluded so clippings
 * or non-geographic note tags never pollute the pin-drop sheet.
 * @param sources Prioritized candidate tag sources.
 * @returns Deduplicated `#tag` list preserving priority order.
 */
export function buildSuggestedTags(sources: SuggestedTagSources): string[] {
    const maxCount = Math.max(1, sources.maxSuggestions ?? 8);
    const result: string[] = [];
    const seen = new Set<string>();

    const push = (raw: string, allowOverCap = false) => {
        const trimmed = raw?.trim();
        if (!trimmed) return;
        const norm = trimmed.startsWith('#') ? trimmed : `#${trimmed}`;
        if (norm.length <= 1 || (!allowOverCap && norm.length > 48)) return;
        const key = norm.toLowerCase();
        if (seen.has(key)) return;
        if (!allowOverCap && result.length >= maxCount) return;
        seen.add(key);
        result.push(norm);
    };

    // 1. Active tags on the current pin (always kept even if > maxCount)
    for (const tag of sources.activeTags ?? []) {
        push(tag, true);
    }
    // 2. User-configured pinDropQuickTags
    for (const tag of sources.configuredQuickTags ?? []) {
        push(tag);
    }
    // 3. Tags used on other pins in the current note or active map query
    for (const tag of sources.contextualPinTags ?? []) {
        push(tag);
    }
    // 4. Tags referenced in settings.displayRules
    for (const tag of extractTagsFromDisplayRules(sources.displayRules)) {
        push(tag);
    }
    // 5. Fallback defaults
    for (const tag of DEFAULT_QUICK_TAGS) {
        push(tag);
    }
    return result;
}
const LONG_PRESS_DURATION_MS = 480;
const LONG_PRESS_MOVE_TOLERANCE_PX = 12;
const LONG_PRESS_CONTEXTMENU_SUPPRESS_MS = 450;
const PIN_DROP_MIN_ZOOM = 15;
const PIN_DRAG_HIT_HALF_WIDTH_PX = 24;
const PIN_DRAG_HIT_BELOW_TIP_PX = 14;
const PIN_DRAG_HIT_ABOVE_TIP_PX = 52;
const EMOJI_PIN_DRAG_HIT_HALF_WIDTH_PX = 20;
const EMOJI_PIN_DRAG_HIT_BELOW_TIP_PX = 10;
const EMOJI_PIN_DRAG_HIT_ABOVE_TIP_PX = 48;
const PIN_DRAG_CENTER_HIT_RADIUS_PX = 22;
const PIN_DRAG_THRESHOLD_PX = 3;

const INTERACTIVE_UI_EXCLUDE_SELECTOR =
    '.mv-pin-drop-sheet, .maplibregl-ctrl, .mv-hud-control, .mv-marker-popup-container, .mv-cluster-picker-popup';

const PIN_DROP_ICON_SPEC: PinSpriteSpec = {
    shape: 'circle',
    markerColor: '#ef4444',
    iconColor: '#ffffff',
    icon: 'lucide:map-pin',
};

const CROSSHAIR_RING_ICON_SPEC: PinSpriteSpec = {
    shape: 'simple-circle',
    markerColor: '#2563eb',
    iconColor: '#ffffff',
};

/**
 * Per-`MapContainer` controller managing interactive pin placement, GPS refinement, crosshair
 * aiming, long-press touch dropping, GPU pin dragging, and bottom-sheet editing of inline Markdown pins.
 */
export class PinDropController {
    private app: App;
    private plugin: MapViewPlugin;
    private settings: PluginSettings;
    private mapContainer: MapContainer;

    private crosshairEl: HTMLDivElement | null = null;
    private sheetHostEl: HTMLDivElement | null = null;
    private sheetInstance: PinDropSheetInstance | null = null;

    private session: ActivePinSession | null = null;
    private isCrosshairActive = false;
    private crosshairTarget: TargetNoteRef | null = null;
    private acquisitionHandle: AcquireLocationHandle | null = null;
    private acquisitionSeq = 0;
    private persistQueue: Promise<void> = Promise.resolve();
    private lastLongPressDropAt = 0;
    private destroyed = false;

    // Interactive pointer drag state for the GPU-rendered active pin
    private isDraggingPin = false;
    private dragPointerId: number | null = null;
    private dragMoved = false;
    private dragStartScreen: { x: number; y: number } | null = null;
    private dragPinOffset: { x: number; y: number } | null = null;
    private dragStartLatLng: GeoLatLng | null = null;
    private disabledDragPan = false;
    private hoveringPin = false;
    private boundPointerDown: ((ev: PointerEvent) => void) | null = null;
    private boundPointerMove: ((ev: PointerEvent) => void) | null = null;
    private boundPointerUp: ((ev: PointerEvent) => void) | null = null;

    // Long-press touch tracking for dropping a pin wherever the thumb presses
    private longPressTimer: number | null = null;
    private longPressTimerWin: Window | null = null;
    private longPressOrigin: { x: number; y: number } | null = null;
    private boundTouchStart: ((ev: TouchEvent) => void) | null = null;
    private boundTouchMove: ((ev: TouchEvent) => void) | null = null;
    private boundTouchEnd: (() => void) | null = null;
    private boundMapMove: (() => void) | null = null;
    private boundMapZoomEnd: (() => void) | null = null;

    /**
     * Create a `PinDropController` bound to a specific `MapContainer`.
     * Call {@link attachToMap} once the WebGL `MapEngine` and DOM container are initialized.
     * @param app Obsidian `App` instance.
     * @param plugin Active `MapViewPlugin` providing `iconFactory`, `layerCache`, and `allTags`.
     * @param settings Current plugin settings controlling label format, bullet style, and accuracy circle visibility.
     * @param mapContainer Owning `MapContainer` instance.
     */
    constructor(
        app: App,
        plugin: MapViewPlugin,
        settings: PluginSettings,
        mapContainer: MapContainer,
    ) {
        this.app = app;
        this.plugin = plugin;
        this.settings = settings;
        this.mapContainer = mapContainer;
    }

    /**
     * Return the active WebGL {@link MapEngine} attached to the owning `MapContainer`, if any.
     * @returns Active {@link MapEngine} or `null`.
     */
    private getEngine(): MapEngine | null {
        return this.mapContainer.display?.engine ?? null;
    }

    /**
     * Check whether either an active pin editing session or crosshair aiming mode is currently open.
     * @returns `true` if a pin session or crosshair overlay is active; otherwise `false`.
     */
    public hasActiveSession(): boolean {
        return this.session !== null || this.isCrosshairActive;
    }

    /**
     * Check whether a native/map context menu event should be suppressed because a direct
     * long-press pin drop just occurred within `LONG_PRESS_CONTEXTMENU_SUPPRESS_MS`.
     * @returns `true` when within the post-long-press suppression window; otherwise `false`.
     */
    public shouldSuppressContextMenu(): boolean {
        return (
            Date.now() - this.lastLongPressDropAt <
            LONG_PRESS_CONTEXTMENU_SUPPRESS_MS
        );
    }

    /**
     * Check whether the owning map view is currently locked against interactive mutations.
     * @returns `true` if `mapContainer.state?.lock` is truthy; otherwise `false`.
     */
    private isLocked(): boolean {
        return Boolean(this.mapContainer.state?.lock);
    }

    /**
     * Check whether a container-local pixel coordinate falls within the interactive
     * drag hit-box of the currently active GPU pin.
     * @param engine Active WebGL map engine used to project the pin coordinate.
     * @param localX Horizontal pixel offset relative to `mapDiv`.
     * @param localY Vertical pixel offset relative to `mapDiv`.
     * @returns `true` if `(localX, localY)` hits the active pin; otherwise `false`.
     */
    private isPointNearActivePin(
        engine: MapEngine,
        localX: number,
        localY: number,
    ): boolean {
        if (!this.session) return false;
        const pinPx = engine.project(this.session.latlng);
        const dx = Math.abs(localX - pinPx.x);
        const activeShape = (this.getActivePinIconSpec().shape ?? 'circle')
            .trim()
            .toLowerCase();
        if (activeShape === 'emoji' || activeShape === 'simple-circle') {
            return (
                dx <= PIN_DRAG_CENTER_HIT_RADIUS_PX &&
                Math.abs(localY - pinPx.y) <= PIN_DRAG_CENTER_HIT_RADIUS_PX
            );
        }
        const dy = pinPx.y - localY;
        const halfWidth =
            activeShape === 'emoji-pin'
                ? EMOJI_PIN_DRAG_HIT_HALF_WIDTH_PX
                : PIN_DRAG_HIT_HALF_WIDTH_PX;
        const belowTip =
            activeShape === 'emoji-pin'
                ? EMOJI_PIN_DRAG_HIT_BELOW_TIP_PX
                : PIN_DRAG_HIT_BELOW_TIP_PX;
        const aboveTip =
            activeShape === 'emoji-pin'
                ? EMOJI_PIN_DRAG_HIT_ABOVE_TIP_PX
                : PIN_DRAG_HIT_ABOVE_TIP_PX;
        return dx <= halfWidth && dy >= -belowTip && dy <= aboveTip;
    }

    private setMapCursor(
        mapDiv: HTMLElement | null | undefined,
        cursor: string,
    ) {
        if (!mapDiv) return;
        if (typeof mapDiv.setCssProps === 'function') {
            mapDiv.setCssProps({ cursor });
        }
    }

    private getOwnerWindow(): Window {
        return (
            this.mapContainer.display.mapDiv?.ownerDocument?.defaultView ??
            window
        );
    }

    /**
     * Check whether a DOM event target lies inside a floating map UI overlay
     * (bottom sheet, HUD controls, or marker/cluster popups) that must not
     * initiate pin dragging or long-press drops.
     * @param rawTarget Event target node.
     * @returns `true` if the target is inside an interactive UI chrome element.
     */
    private isInsideInteractiveChrome(rawTarget: EventTarget | null): boolean {
        const targetEl =
            rawTarget && typeof (rawTarget as Element).closest === 'function'
                ? (rawTarget as Element)
                : ((rawTarget as Node | null)?.parentElement ?? null);
        return Boolean(
            targetEl &&
            typeof targetEl.closest === 'function' &&
            targetEl.closest(INTERACTIVE_UI_EXCLUDE_SELECTOR),
        );
    }

    /**
     * Register `MapEngine` `move`/`zoomend` listeners, pointer-drag handlers for the GPU pin,
     * and passive touch long-press handlers on the owning `MapContainer`'s DOM root.
     *
     * Direct touch long-press pin dropping is enabled only when unlocked, pin-drop controls are
     * visible, and either `listMode` or crosshair mode is active—preserving the normal touch
     * context menu in full Map View.
     */
    public attachToMap() {
        const engine = this.getEngine();
        const mapDiv = this.mapContainer.display.mapDiv;
        if (!engine || !mapDiv) return;

        this.boundMapMove = () => {
            if (this.isCrosshairActive) {
                this.refreshCrosshairOverlay();
            }
        };
        this.boundMapZoomEnd = () => {
            if (this.isCrosshairActive) {
                this.refreshCrosshairOverlay();
            } else if (this.session && this.session.source !== 'gps') {
                this.updateThumbPrecisionAtZoom();
            }
        };
        engine.on('move', this.boundMapMove);
        engine.on('zoomend', this.boundMapZoomEnd);

        // Pointer drag handlers for repositioning the active GPU pin on desktop and mobile
        this.boundPointerDown = (ev: PointerEvent) => {
            if (this.destroyed || !this.session || this.isLocked()) return;
            if (ev.pointerType === 'mouse' && ev.button !== 0) return;
            if (this.isInsideInteractiveChrome(ev.target)) return;

            const activeEngine = this.getEngine();
            if (!activeEngine) return;
            const rect = mapDiv.getBoundingClientRect();
            const localX = ev.clientX - rect.left;
            const localY = ev.clientY - rect.top;
            if (!this.isPointNearActivePin(activeEngine, localX, localY)) {
                return;
            }

            this.cancelLongPress();
            const pinPx = activeEngine.project(this.session.latlng);
            this.isDraggingPin = true;
            this.dragPointerId = ev.pointerId;
            this.dragMoved = false;
            this.dragStartScreen = { x: localX, y: localY };
            this.dragPinOffset = {
                x: localX - pinPx.x,
                y: localY - pinPx.y,
            };
            this.dragStartLatLng = this.session.latlng.clone();

            const rawMap = activeEngine.getRawMap();
            if (rawMap?.dragPan) {
                rawMap.dragPan.disable();
                this.disabledDragPan = true;
            }
            try {
                mapDiv.setPointerCapture?.(ev.pointerId);
            } catch {
                // Ignore synthetic or unsupported pointer capture errors.
            }
            this.setMapCursor(mapDiv, 'grabbing');
            ev.preventDefault();
            ev.stopPropagation();
        };

        this.boundPointerMove = (ev: PointerEvent) => {
            const activeEngine = this.getEngine();
            if (!activeEngine) return;

            if (this.isDraggingPin) {
                if (ev.pointerId !== this.dragPointerId || !this.session) {
                    return;
                }
                const rect = mapDiv.getBoundingClientRect();
                const localX = ev.clientX - rect.left;
                const localY = ev.clientY - rect.top;
                if (!this.dragMoved && this.dragStartScreen) {
                    if (
                        Math.hypot(
                            localX - this.dragStartScreen.x,
                            localY - this.dragStartScreen.y,
                        ) < PIN_DRAG_THRESHOLD_PX
                    ) {
                        return;
                    }
                    this.dragMoved = true;
                }
                const offsetX = this.dragPinOffset?.x ?? 0;
                const offsetY = this.dragPinOffset?.y ?? 0;
                const next = normalizeLatLng(
                    activeEngine.unproject({
                        x: localX - offsetX,
                        y: localY - offsetY,
                    }),
                );
                this.handlePinDragMove(activeEngine, next);
                return;
            }

            if (
                ev.pointerType === 'mouse' &&
                this.session &&
                !this.isLocked() &&
                !this.isInsideInteractiveChrome(ev.target)
            ) {
                const rect = mapDiv.getBoundingClientRect();
                const near = this.isPointNearActivePin(
                    activeEngine,
                    ev.clientX - rect.left,
                    ev.clientY - rect.top,
                );
                if (near !== this.hoveringPin) {
                    this.hoveringPin = near;
                    this.setMapCursor(mapDiv, near ? 'grab' : '');
                }
            } else if (this.hoveringPin) {
                this.hoveringPin = false;
                this.setMapCursor(mapDiv, '');
            }
        };

        this.boundPointerUp = (ev: PointerEvent) => {
            if (!this.isDraggingPin || ev.pointerId !== this.dragPointerId) {
                return;
            }
            const wasMoved = this.dragMoved;
            const prevLatLng = this.dragStartLatLng;
            const currentLatLng = this.session?.latlng ?? null;
            this.cancelPinDrag();

            const activeEngine = this.getEngine();
            if (wasMoved && activeEngine && prevLatLng && currentLatLng) {
                this.handlePinDragEnd(activeEngine, prevLatLng, currentLatLng);
            }
        };

        mapDiv.addEventListener('pointerdown', this.boundPointerDown, {
            capture: true,
        });
        mapDiv.addEventListener('pointermove', this.boundPointerMove);
        mapDiv.addEventListener('pointerup', this.boundPointerUp);
        mapDiv.addEventListener('pointercancel', this.boundPointerUp);

        // Long-press drops a pin directly under the thumb in listMode embeds or while
        // crosshair pin-drop mode is active (preserving normal touch context menu in full Map View).
        this.boundTouchStart = (ev: TouchEvent) => {
            const allowDirectLongPress =
                !this.isLocked() &&
                Boolean(this.mapContainer.viewSettings.showPinDropControls) &&
                (Boolean(this.mapContainer.state?.listMode) ||
                    this.isCrosshairActive);
            if (!allowDirectLongPress || this.isDraggingPin) {
                return;
            }
            if (ev.touches.length !== 1) {
                this.cancelLongPress();
                return;
            }
            if (this.isInsideInteractiveChrome(ev.target)) {
                return;
            }
            const touch = ev.touches[0];
            const activeEngine = this.getEngine();
            if (activeEngine && this.session) {
                const rect = mapDiv.getBoundingClientRect();
                if (
                    this.isPointNearActivePin(
                        activeEngine,
                        touch.clientX - rect.left,
                        touch.clientY - rect.top,
                    )
                ) {
                    return;
                }
            }
            this.longPressOrigin = { x: touch.clientX, y: touch.clientY };
            this.clearLongPressTimer();
            const ownerWin = this.getOwnerWindow();
            this.longPressTimerWin = ownerWin;
            this.longPressTimer = ownerWin.setTimeout(() => {
                this.longPressTimer = null;
                this.longPressTimerWin = null;
                if (!this.longPressOrigin || this.destroyed) return;
                if (this.isLocked()) {
                    this.longPressOrigin = null;
                    return;
                }
                const currentEngine = this.getEngine();
                if (!currentEngine) {
                    this.longPressOrigin = null;
                    return;
                }
                const rect = mapDiv.getBoundingClientRect();
                const latlng = normalizeLatLng(
                    currentEngine.unproject({
                        x: this.longPressOrigin.x - rect.left,
                        y: this.longPressOrigin.y - rect.top,
                    }),
                );
                this.longPressOrigin = null;
                this.lastLongPressDropAt = Date.now();
                void this.dropPinAtLatLng(latlng, 'thumb');
            }, LONG_PRESS_DURATION_MS);
        };

        this.boundTouchMove = (ev: TouchEvent) => {
            if (!this.longPressOrigin || ev.touches.length !== 1) {
                this.cancelLongPress();
                return;
            }
            const touch = ev.touches[0];
            const dx = touch.clientX - this.longPressOrigin.x;
            const dy = touch.clientY - this.longPressOrigin.y;
            if (Math.hypot(dx, dy) > LONG_PRESS_MOVE_TOLERANCE_PX) {
                this.cancelLongPress();
            }
        };

        this.boundTouchEnd = () => {
            this.cancelLongPress();
        };

        mapDiv.addEventListener('touchstart', this.boundTouchStart, {
            passive: true,
        });
        mapDiv.addEventListener('touchmove', this.boundTouchMove, {
            passive: true,
        });
        mapDiv.addEventListener('touchend', this.boundTouchEnd, {
            passive: true,
        });
        mapDiv.addEventListener('touchcancel', this.boundTouchEnd, {
            passive: true,
        });
    }

    /**
     * Permanently tear down this controller when its `MapContainer` unloads.
     * Flushes any pending sheet draft, persists an unpersisted pin session if present, cancels
     * in-flight GPS acquisition and pin drags, removes overlays/Svelte sheet, and detaches all
     * engine/DOM listeners.
     */
    public destroy() {
        this.destroyed = true;
        this.cancelPinDrag();
        this.cancelLongPress();
        this.flushPendingDraft();
        if (this.session && !this.session.persisted) {
            this.persistNewSession(this.session);
        }
        this.stopAcquisition();
        this.clearOverlays();
        this.unmountSheet();
        this.session = null;
        this.isCrosshairActive = false;
        this.crosshairTarget = null;

        const engine = this.getEngine();
        const mapDiv = this.mapContainer.display?.mapDiv;
        if (engine) {
            if (this.boundMapMove) engine.off('move', this.boundMapMove);
            if (this.boundMapZoomEnd)
                engine.off('zoomend', this.boundMapZoomEnd);
        }
        if (mapDiv) {
            if (this.boundPointerDown)
                mapDiv.removeEventListener(
                    'pointerdown',
                    this.boundPointerDown,
                    { capture: true },
                );
            if (this.boundPointerMove)
                mapDiv.removeEventListener(
                    'pointermove',
                    this.boundPointerMove,
                );
            if (this.boundPointerUp) {
                mapDiv.removeEventListener('pointerup', this.boundPointerUp);
                mapDiv.removeEventListener(
                    'pointercancel',
                    this.boundPointerUp,
                );
            }
            if (this.boundTouchStart)
                mapDiv.removeEventListener('touchstart', this.boundTouchStart);
            if (this.boundTouchMove)
                mapDiv.removeEventListener('touchmove', this.boundTouchMove);
            if (this.boundTouchEnd) {
                mapDiv.removeEventListener('touchend', this.boundTouchEnd);
                mapDiv.removeEventListener('touchcancel', this.boundTouchEnd);
            }
        }
        this.boundMapMove = null;
        this.boundMapZoomEnd = null;
        this.boundPointerDown = null;
        this.boundPointerMove = null;
        this.boundPointerUp = null;
        this.boundTouchStart = null;
        this.boundTouchMove = null;
        this.boundTouchEnd = null;
    }

    /**
     * Check whether crosshair aiming mode is currently active.
     * @returns `true` while the center crosshair overlay is displayed; otherwise `false`.
     */
    public isCrosshairMode(): boolean {
        return this.isCrosshairActive;
    }

    /**
     * Toggle crosshair pin-aiming mode on or off.
     * Closing crosshair mode calls {@link closeAll}; enabling resolves the target note asynchronously.
     */
    public toggleCrosshairMode() {
        if (this.isCrosshairActive) {
            this.closeAll();
            return;
        }
        void this.startCrosshairMode();
    }

    /**
     * Resolve a target note and activate the center crosshair overlay plus crosshair bottom sheet.
     * Exits without side effects if the map is locked, target selection is cancelled, or the
     * controller is destroyed while awaiting note selection.
     * @returns Promise resolving once crosshair mode is initialized or aborted.
     */
    private async startCrosshairMode() {
        if (this.isLocked()) {
            new Notice('Unlock the map to drop pins.');
            return;
        }
        const target = await this.resolveTargetNote();
        if (!target || this.destroyed || this.isLocked()) return;

        this.closeAll();
        this.isCrosshairActive = true;
        this.crosshairTarget = target;
        this.mapContainer.display.thumbPinControl?.updateIcon(true);

        const mapDiv = this.mapContainer.display.mapDiv;
        if (!mapDiv) return;
        this.crosshairEl = mapDiv.createDiv('mv-pin-crosshair-overlay');
        this.crosshairEl.createDiv('mv-pin-crosshair-stem');
        this.crosshairEl.createDiv('mv-pin-crosshair-dot');

        this.refreshCrosshairOverlay();
    }

    /**
     * Sync the crosshair accuracy circle and bottom-sheet coordinates with the current map center
     * and zoom level during pan/zoom events.
     */
    private refreshCrosshairOverlay() {
        const engine = this.getEngine();
        if (!engine || !this.isCrosshairActive) return;

        const center = normalizeLatLng(engine.getCenter());
        const zoom = engine.getZoom();
        const precisionMeters = computeZoomTouchPrecisionMeters(
            engine,
            center,
            18,
        );
        this.syncCrosshairOverlay(center, precisionMeters);

        const resolvedName =
            this.crosshairTarget?.file.basename ??
            this.getPreferredTargetFile()?.basename ??
            'Active Note';
        this.renderSheet({
            mode: 'crosshair',
            lat: center.lat,
            lng: center.lng,
            zoom,
            precisionMeters,
            targetNoteName: resolvedName,
        });
    }

    /**
     * Acquire the user's current GPS position and start a live-refining pin session.
     *
     * Warm-cache & concurrency invariant: increments monotonic `this.acquisitionSeq` and captures
     * `reqSeq` before calling `startLocationAcquisition`, never referencing `const handle` inside
     * `onProgress`. This prevents a temporal dead zone `ReferenceError` when a warm GPS cache
     * delivers a fix synchronously, and ignores stale callbacks if another acquisition or `closeAll`
     * intervenes.
     * @returns Promise resolving once GPS acquisition finishes, times out, or is superseded.
     */
    public async dropPinAtGps() {
        if (this.isLocked()) {
            new Notice('Unlock the map to drop pins.');
            return;
        }
        const target = await this.resolveTargetNote();
        if (!target || this.destroyed || this.isLocked()) return;

        this.closeAll();
        const engine = this.getEngine();
        if (!engine) return;

        this.mapContainer.display.gpsPinControl?.setBusy(true);
        const existingCount = this.countPinsInFile(target.file);
        const defaultLabel = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            existingCount,
        );

        let sessionStarted = false;
        // Use a monotonic sequence ID (never reading `const handle` inside onProgress)
        // so synchronous warm-cache onProgress callbacks cannot hit a TDZ ReferenceError.
        const reqSeq = ++this.acquisitionSeq;

        const handle = startLocationAcquisition(this.app, this.settings, {
            targetAccuracyMeters: 12,
            maxWaitMs: 7000,
            showNotices: true,
            onProgress: (loc, _quality, isRefining) => {
                if (this.destroyed || this.acquisitionSeq !== reqSeq) return;
                if (!sessionStarted) {
                    sessionStarted = true;
                    this.startGpsPinSession(
                        target.file,
                        target.heading,
                        loc,
                        defaultLabel,
                        isRefining,
                    );
                } else if (
                    this.session &&
                    this.session.source === 'gps' &&
                    !this.session.userMovedPin
                ) {
                    this.applyGpsRefinement(loc, isRefining);
                }
            },
        });
        // If warm cache already settled synchronously, avoid keeping an inert handle around
        if (this.acquisitionSeq === reqSeq && !this.destroyed) {
            this.acquisitionHandle = handle;
        }

        const finalLoc = await handle.promise;
        if (this.destroyed || this.acquisitionSeq !== reqSeq) return;
        this.acquisitionHandle = null;
        this.mapContainer.display.gpsPinControl?.setBusy(false);

        if (!finalLoc && !sessionStarted) {
            return;
        }
        if (finalLoc && !sessionStarted) {
            sessionStarted = true;
            this.startGpsPinSession(
                target.file,
                target.heading,
                finalLoc,
                defaultLabel,
                false,
            );
        } else if (this.session && this.session.source === 'gps') {
            this.session.isRefining = false;
            if (!this.session.persisted) {
                this.persistNewSession(this.session);
            }
            this.renderActivePinSheet();
        }
    }

    /**
     * Initialize a new GPS-backed `ActivePinSession`, pan/zoom the map to at least `PIN_DROP_MIN_ZOOM`,
     * draw the draggable pin and accuracy circle, and immediately persist unless the initial fix
     * is `'approximate'` and still refining.
     * @param file Target vault note for the pin.
     * @param heading Optional heading section inside `file`, or `null`.
     * @param loc Initial GPS fix.
     * @param label Default generated pin label.
     * @param isRefining Whether further GPS fixes are expected.
     */
    private startGpsPinSession(
        file: TFile,
        heading: string | null,
        loc: RealTimeLocation,
        label: string,
        isRefining: boolean,
    ) {
        const engine = this.getEngine();
        if (!engine) return;

        const normalizedCenter = normalizeLatLng(loc.center);
        // Zoom in enough so the accuracy circle at zoom level is clearly visible
        const targetZoom = Math.max(engine.getZoom(), PIN_DROP_MIN_ZOOM);
        engine.setView(normalizedCenter, targetZoom, { animate: true });

        const quality = classifyAccuracy(loc.accuracy);
        // Avoid writing a ~km iOS Approximate Location tick prematurely while still refining
        const deferWriteUntilSharper = quality === 'approximate' && isRefining;

        this.session = {
            source: 'gps',
            isFrontmatter: false,
            file,
            heading,
            lineIndex: undefined,
            latlng: normalizedCenter,
            accuracyMeters: loc.accuracy,
            isRefining,
            altitudeMeters: loc.altitude ?? null,
            label,
            note: '',
            tags: [],
            emoji: undefined,
            emojiSource: undefined,
            userMovedPin: false,
            persisted: false,
            metadataEdited: false,
        };

        this.syncPinDropOverlay(normalizedCenter, loc.accuracy, true, label);
        this.renderActivePinSheet(true);

        if (!deferWriteUntilSharper) {
            this.persistNewSession(this.session);
        }
    }

    /**
     * Enqueue initial note insertion for an unpersisted session, flipping `persisted = true`
     * synchronously to prevent duplicate appends (rolling back to `false` if the write throws).
     * @param targetSession The session to append to its target note.
     */
    private persistNewSession(targetSession: ActivePinSession) {
        if (targetSession.persisted) return;
        targetSession.persisted = true;
        const pinData = this.sessionToPinData(targetSession);
        const file = targetSession.file;
        const heading = targetSession.heading;
        const asBullet = this.settings.quickPinAsBullet ?? true;

        this.enqueuePersist(async () => {
            try {
                const inserted = await appendPinToNote(
                    this.app,
                    file,
                    this.settings,
                    pinData,
                    { heading, asBullet },
                );
                targetSession.lineIndex = inserted.lineIndex;
            } catch (err: unknown) {
                targetSession.persisted = false;
                throw err;
            }
        });
    }

    /**
     * Apply a refined GPS fix to the active session unless the user has manually dragged the pin.
     * Updates marker/circle overlays and either performs the deferred initial write or enqueues
     * a coordinate-only update (`updatePinCoordsInNote`).
     * @param loc Newer GPS measurement.
     * @param isRefining Whether GPS acquisition continues after this update.
     */
    private applyGpsRefinement(loc: RealTimeLocation, isRefining: boolean) {
        if (!this.session || this.session.userMovedPin) return;
        const activeSession = this.session;
        const prevLatLng = activeSession.latlng;
        const prevLabel = activeSession.label;
        const nextCenter = normalizeLatLng(loc.center);

        activeSession.latlng = nextCenter;
        activeSession.accuracyMeters = loc.accuracy;
        activeSession.altitudeMeters = loc.altitude ?? null;
        activeSession.isRefining = isRefining;

        this.syncPinDropOverlay(
            nextCenter,
            loc.accuracy,
            true,
            activeSession.label,
        );
        this.renderActivePinSheet();

        const quality = classifyAccuracy(loc.accuracy);
        if (!activeSession.persisted) {
            if (quality !== 'approximate' || !isRefining) {
                this.persistNewSession(activeSession);
            }
            return;
        }

        const file = activeSession.file;
        this.enqueuePersist(async () => {
            if (activeSession.isFrontmatter) {
                await this.persistFrontMatterPin(file, nextCenter, {
                    updateLocation: true,
                });
                return;
            }
            const res = await updatePinCoordsInNote(
                this.app,
                file,
                activeSession.lineIndex,
                prevLatLng,
                nextCenter,
                prevLabel,
            );
            if (res && this.session === activeSession) {
                activeSession.lineIndex = res.lineIndex;
            }
        });
    }

    /**
     * Drop and immediately persist a new pin at an explicit map coordinate from either a thumb
     * long-press or crosshair confirmation, then open the bottom sheet for optional metadata edits.
     * @param latlng Target coordinate (normalized via `normalizeLatLng`).
     * @param source Placement gesture origin (`'thumb'` or `'crosshair'`).
     * @param explicitTarget Optional pre-resolved `{ file, heading }` overriding `crosshairTarget` / note picker.
     * @returns Promise resolving once the session is opened and its note append is enqueued (or aborted if locked/cancelled).
     */
    public async dropPinAtLatLng(
        latlng: GeoLatLng | LatLngInput,
        source: 'thumb' | 'crosshair',
        explicitTarget?: TargetNoteRef,
    ) {
        if (this.isLocked()) {
            new Notice('Unlock the map to drop pins.');
            return;
        }
        const target =
            explicitTarget ??
            this.crosshairTarget ??
            (await this.resolveTargetNote());
        if (!target || this.destroyed || this.isLocked()) return;

        this.closeAll();
        const engine = this.getEngine();
        if (!engine) return;

        const normalizedCenter = normalizeLatLng(
            latlng instanceof GeoLatLng ? latlng : GeoLatLng.from(latlng),
        );
        const existingCount = this.countPinsInFile(target.file);
        const label = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            existingCount,
        );
        const precisionMeters = computeZoomTouchPrecisionMeters(
            engine,
            normalizedCenter,
            18,
        );

        this.session = {
            source,
            isFrontmatter: false,
            file: target.file,
            heading: target.heading,
            lineIndex: undefined,
            latlng: normalizedCenter,
            accuracyMeters: precisionMeters,
            isRefining: false,
            altitudeMeters: null,
            label,
            note: '',
            tags: [],
            emoji: undefined,
            emojiSource: undefined,
            userMovedPin: false,
            persisted: false,
            metadataEdited: false,
        };

        this.syncPinDropOverlay(
            normalizedCenter,
            precisionMeters,
            false,
            label,
        );
        this.renderActivePinSheet(true);
        this.persistNewSession(this.session);
    }

    /**
     * Open an existing inline or YAML frontmatter `FileMarker` in the interactive pin-drop sheet
     * for dragging, editing emoji/label/note/tags, GPS re-locking, or deletion.
     *
     * Uses strictly `marker.inlineTags` (never inherited frontmatter or other-line file tags)
     * for inline markers so saving edits does not duplicate note-level tags onto the inline pin line.
     * No-op when the map is locked or the marker has no backing `file`.
     * @param marker Existing `FileMarker` selected by the user.
     */
    public openExistingMarker(marker: FileMarker) {
        if (this.isLocked()) return;
        if (!marker.file) return;
        this.closeAll();

        const engine = this.getEngine();
        if (!engine) return;
        const normalizedCenter = normalizeLatLng(marker.location);
        const precisionMeters = computeZoomTouchPrecisionMeters(
            engine,
            normalizedCenter,
            18,
        );
        const isFrontmatter = marker.fileLine === undefined;

        // Use strictly inlineTags (never frontmatter/other-line file tags)
        const inlineTags = isFrontmatter
            ? []
            : normalizePinTags(marker.inlineTags);
        const baseIconSpec = marker.icon ? marker.toPinSpriteSpec() : undefined;
        const isOverriddenLabelEmoji =
            marker.emojiSource === 'label' &&
            Boolean(marker.icon?.icon) &&
            marker.icon?.icon !== marker.emoji;
        const activeEmoji = isOverriddenLabelEmoji ? undefined : marker.emoji;
        const emojiSource: EmojiOrigin | undefined = activeEmoji
            ? (marker.emojiSource ?? (isFrontmatter ? 'frontmatter' : 'token'))
            : undefined;
        const cache = this.plugin?.displayRulesCache as
            | (DisplayRulesCache & {
                  runOnWithMeta?: DisplayRulesCache['runOnWithMeta'];
              })
            | undefined;
        const explicitColorRule = marker.frontmatterMarkerColor
            ? true
            : typeof cache?.runOnWithMeta === 'function'
              ? cache.runOnWithMeta(marker)[3].hasMatchedColorRule
              : Boolean(baseIconSpec?.markerColor);
        const fallbackIconSpec: PinSpriteSpec | undefined =
            !activeEmoji || isOverriddenLabelEmoji
                ? baseIconSpec
                : explicitColorRule && baseIconSpec?.markerColor
                  ? {
                        shape: 'circle',
                        markerColor: baseIconSpec.markerColor,
                        iconColor: '#ffffff',
                        icon: 'lucide:map-pin',
                        ...(baseIconSpec.badges
                            ? { badges: baseIconSpec.badges }
                            : {}),
                    }
                  : undefined;

        this.session = {
            source: 'existing',
            isFrontmatter,
            file: marker.file,
            heading: isFrontmatter
                ? null
                : (marker.fileHeading?.heading ?? null),
            lineIndex: marker.fileLine,
            latlng: normalizedCenter,
            accuracyMeters: precisionMeters,
            isRefining: false,
            altitudeMeters: null,
            label: isFrontmatter
                ? marker.file.basename
                : (marker.extraName ?? ''),
            note: isFrontmatter ? '' : (marker.inlineNote ?? ''),
            tags: inlineTags,
            ...(activeEmoji ? { emoji: activeEmoji } : {}),
            ...(emojiSource ? { emojiSource } : {}),
            ...(baseIconSpec ? { baseIconSpec } : {}),
            ...(fallbackIconSpec ? { fallbackIconSpec } : {}),
            explicitColorRule,
            userMovedPin: false,
            persisted: true,
            metadataEdited: false,
        };

        this.syncPinDropOverlay(
            normalizedCenter,
            precisionMeters,
            false,
            this.session.label,
        );
        this.renderActivePinSheet(true);
    }

    /**
     * Update live pin position and touch precision radius during an interactive pointer drag.
     * Cancels any active GPS refinement so subsequent fixes do not snap the pin back.
     * @param engine Active WebGL map engine.
     * @param next Normalized coordinate under the dragged pointer.
     */
    private handlePinDragMove(engine: MapEngine, next: GeoLatLng) {
        if (!this.session) return;
        this.session.latlng = next;
        this.session.userMovedPin = true;
        if (this.session.isRefining) {
            this.stopAcquisition();
            this.session.isRefining = false;
        }
        const touchMeters = computeZoomTouchPrecisionMeters(engine, next, 18);
        this.session.accuracyMeters = touchMeters;
        this.syncPinDropOverlay(next, touchMeters, false, this.session.label);
    }

    /**
     * Finalize an interactive pointer drag of the active pin: flushes pending sheet edits,
     * refreshes the overlay and bottom sheet, and persists either coordinates-only
     * (`updatePinCoordsInNote` when `!metadataEdited`, preserving legacy `tag:foo` syntax)
     * or the full pin line (`updatePinInNote`).
     * @param engine Active WebGL map engine.
     * @param prevLatLng Previously persisted coordinate prior to drag start.
     * @param next Final normalized pin coordinate.
     */
    private handlePinDragEnd(
        engine: MapEngine,
        prevLatLng: GeoLatLng,
        next: GeoLatLng,
    ) {
        this.flushPendingDraft();
        if (!this.session) return;
        const activeSession = this.session;
        const prevLabel = activeSession.label;

        activeSession.latlng = next;
        activeSession.userMovedPin = true;
        activeSession.source =
            activeSession.source === 'gps' ? 'thumb' : activeSession.source;
        const touchMeters = computeZoomTouchPrecisionMeters(engine, next, 18);
        activeSession.accuracyMeters = touchMeters;
        this.syncPinDropOverlay(next, touchMeters, false, activeSession.label);
        this.renderActivePinSheet();

        if (!activeSession.persisted) {
            this.persistNewSession(activeSession);
            return;
        }

        const file = activeSession.file;
        if (activeSession.isFrontmatter) {
            this.enqueuePersist(async () => {
                await this.persistFrontMatterPin(file, next, {
                    updateLocation: activeSession.userMovedPin,
                    ...(activeSession.metadataEdited
                        ? activeSession.emoji
                            ? { emoji: activeSession.emoji }
                            : { clearEmoji: true }
                        : {}),
                });
            });
            return;
        }
        // Pure drag without metadata edits updates only `(geo:lat,lng)` so existing `tag:foo` syntax stays untouched
        if (!activeSession.metadataEdited) {
            this.enqueuePersist(async () => {
                const res = await updatePinCoordsInNote(
                    this.app,
                    file,
                    activeSession.lineIndex,
                    prevLatLng,
                    next,
                    prevLabel,
                );
                if (res && this.session === activeSession) {
                    activeSession.lineIndex = res.lineIndex;
                }
            });
            return;
        }

        const pinData = this.sessionToPinData(activeSession);
        this.enqueuePersist(async () => {
            const res = await updatePinInNote(
                this.app,
                file,
                activeSession.lineIndex,
                prevLatLng,
                pinData,
                prevLabel,
            );
            if (res && this.session === activeSession) {
                activeSession.lineIndex = res.lineIndex;
            }
        });
    }

    /**
     * Cancel any in-progress pin pointer drag, re-enable map pan if disabled, release
     * pointer capture, and restore the container cursor.
     */
    private cancelPinDrag() {
        const mapDiv = this.mapContainer.display?.mapDiv;
        if (this.dragPointerId !== null && mapDiv) {
            try {
                mapDiv.releasePointerCapture?.(this.dragPointerId);
            } catch {
                // Ignore if pointer capture was already released.
            }
        }
        if (this.disabledDragPan) {
            const engine = this.getEngine();
            const rawMap = engine?.getRawMap();
            if (rawMap?.dragPan && !this.isLocked() && !engine?.isLocked()) {
                rawMap.dragPan.enable();
            }
            this.disabledDragPan = false;
        }
        if (mapDiv && (this.isDraggingPin || this.hoveringPin)) {
            this.setMapCursor(mapDiv, '');
        }
        this.isDraggingPin = false;
        this.dragPointerId = null;
        this.dragMoved = false;
        this.dragStartScreen = null;
        this.dragPinOffset = null;
        this.dragStartLatLng = null;
        this.hoveringPin = false;
    }

    /**
     * Derive the GPU {@link PinSpriteSpec} for the active session's live drag/drop overlay
     * from `session.emoji` and any existing `session.baseIconSpec`, preserving rule colors and
     * keeping floating `'emoji'` previews ringless unless explicitly colored.
     * @returns Resolved {@link PinSpriteSpec} for `mv-pindrop`.
     */
    private getActivePinIconSpec(): PinSpriteSpec {
        const activeEmoji = this.session?.emoji;
        const baseSpec = this.session?.baseIconSpec;
        const baseShapeLower =
            typeof baseSpec?.shape === 'string'
                ? baseSpec.shape.trim().toLowerCase()
                : '';

        if (activeEmoji) {
            const resolvedShape: 'emoji' | 'emoji-pin' =
                baseShapeLower === 'emoji' || baseShapeLower === 'emoji-pin'
                    ? baseShapeLower
                    : this.settings.defaultEmojiPinStyle === 'emoji'
                      ? 'emoji'
                      : 'emoji-pin';
            const spec: PinSpriteSpec = {
                shape: resolvedShape,
                icon: activeEmoji,
            };
            const explicitColor = this.session?.explicitColorRule
                ? baseSpec?.markerColor
                : undefined;
            if (resolvedShape === 'emoji') {
                if (explicitColor) {
                    spec.markerColor = explicitColor;
                }
            } else {
                spec.markerColor = explicitColor || '#d63e2a';
            }
            if (baseSpec?.iconColor) {
                spec.iconColor = baseSpec.iconColor;
            }
            if (baseSpec?.badges && baseSpec.badges.length > 0) {
                spec.badges = baseSpec.badges;
            }
            return spec;
        }

        if (baseSpec) {
            return baseSpec;
        }

        return PIN_DROP_ICON_SPEC;
    }

    /**
     * Render or update the GPU-backed draggable pin and geodesic accuracy ring
     * via `mapContainer.setPinDropState` (`mv-pindrop`).
     * Omits the accuracy ring when `settings.showGpsAccuracyCircle === false`.
     * @param latlng Pin coordinate.
     * @param radiusMeters Accuracy/precision radius in meters (clamped to >= 1 m).
     * @param isGps `true` to color the ring by GPS accuracy tier; `false` for blue touch precision ring.
     * @param label Optional pin label forwarded to the GPU overlay metadata.
     */
    private syncPinDropOverlay(
        latlng: GeoLatLng,
        radiusMeters: number,
        isGps: boolean,
        label?: string,
    ) {
        const showRing = this.settings.showGpsAccuracyCircle !== false;
        const safeRadius = Math.max(
            1,
            Number.isFinite(radiusMeters) ? radiusMeters : 10,
        );
        const ringColor = isGps
            ? getAccuracyVisualStyle(safeRadius).color
            : '#2563eb';
        const iconSpec = this.getActivePinIconSpec();
        const state: GpuPinDropState = {
            location: latlng,
            ...(showRing ? { accuracyMeters: safeRadius } : {}),
            color: ringColor,
            label: label ?? this.session?.label ?? '',
            icon: iconSpec,
        };
        this.mapContainer.setPinDropState?.(state);
    }

    /**
     * Render or clear the GPU-backed geodesic precision ring beneath the DOM crosshair
     * during crosshair aiming mode.
     * @param latlng Current map center coordinate.
     * @param radiusMeters Zoom-derived touch precision radius in meters.
     */
    private syncCrosshairOverlay(latlng: GeoLatLng, radiusMeters: number) {
        if (this.settings.showGpsAccuracyCircle === false) {
            this.mapContainer.setPinDropState?.(null);
            return;
        }
        const safeRadius = Math.max(
            1,
            Number.isFinite(radiusMeters) ? radiusMeters : 10,
        );
        this.mapContainer.setPinDropState?.({
            location: latlng,
            accuracyMeters: safeRadius,
            color: '#2563eb',
            icon: CROSSHAIR_RING_ICON_SPEC,
        });
    }

    /**
     * Recompute zoom-derived touch precision radius for non-GPS active sessions after map zoom changes.
     */
    private updateThumbPrecisionAtZoom() {
        const engine = this.getEngine();
        if (!engine || !this.session) return;
        const precision = computeZoomTouchPrecisionMeters(
            engine,
            this.session.latlng,
            18,
        );
        this.session.accuracyMeters = precision;
        this.syncPinDropOverlay(
            this.session.latlng,
            precision,
            false,
            this.session.label,
        );
        this.renderActivePinSheet();
    }

    /**
     * Push the current `ActivePinSession` state into the `PinDropSheet` Svelte component.
     * @param resetDraft When `true`, resets the sheet's local form inputs to match the session values.
     */
    private renderActivePinSheet(resetDraft = false) {
        if (!this.session) return;
        const engine = this.getEngine();
        const zoom = engine ? engine.getZoom() : 15;
        this.renderSheet(
            {
                mode: 'pin',
                source: this.session.source,
                lat: this.session.latlng.lat,
                lng: this.session.latlng.lng,
                zoom,
                accuracyMeters: this.session.accuracyMeters,
                accuracyQuality: classifyAccuracy(this.session.accuracyMeters),
                isRefining: this.session.isRefining,
                altitudeMeters: this.session.altitudeMeters,
                label: this.session.label,
                note: this.session.note,
                tags: this.session.tags,
                ...(this.session.emoji ? { emoji: this.session.emoji } : {}),
                ...(this.session.isFrontmatter ? { isFrontmatter: true } : {}),
                suggestedTags: this.getSuggestedTags(),
                targetNoteName: this.session.file.basename,
            },
            resetDraft,
        );
    }

    /**
     * Mount `PinDropSheet` into the map container if not yet connected, or update its state in place,
     * wiring all user callbacks (`onDropCrosshair`, `onUpdatePin`, `onLockGps`, `onRetryGps`,
     * `onOpenInNote`, `onDeletePin`, `onClose`).
     * @param sheetState Discriminated crosshair or pin state payload.
     * @param resetDraft Forwarded to `sheetInstance.updateState` to reset controlled inputs when switching sessions.
     */
    private renderSheet(sheetState: PinDropSheetState, resetDraft = false) {
        const mapDiv = this.mapContainer.display.mapDiv;
        if (!mapDiv) return;

        if (this.sheetInstance && this.sheetHostEl?.isConnected) {
            this.sheetInstance.updateState(sheetState, resetDraft);
            return;
        }

        if (this.sheetHostEl && !this.sheetHostEl.isConnected) {
            this.sheetHostEl = null;
        }
        if (!this.sheetHostEl) {
            this.sheetHostEl = mapDiv.createDiv('mv-pin-drop-sheet-host');
        }
        this.unmountSheetOnly();
        this.sheetInstance = mount(PinDropSheet, {
            target: this.sheetHostEl,
            props: {
                initialState: sheetState,
                onDropCrosshair: () => {
                    const center = this.getEngine()?.getCenter();
                    const savedTarget = this.crosshairTarget ?? undefined;
                    if (center) {
                        void this.dropPinAtLatLng(
                            normalizeLatLng(center),
                            'crosshair',
                            savedTarget,
                        );
                    }
                },
                onCancelCrosshair: () => {
                    this.closeAll();
                },
                onUpdatePin: (updates: {
                    label: string;
                    note: string;
                    tags: string[];
                    emoji?: string;
                }) => {
                    if (!this.session) return;
                    const activeSession = this.session;
                    const normalizedTags = activeSession.isFrontmatter
                        ? activeSession.tags
                        : normalizePinTags(updates.tags);
                    const hasEmojiProp = 'emoji' in updates;
                    const normalizedEmoji = hasEmojiProp
                        ? normalizeEmojiGlyph(updates.emoji)
                        : activeSession.emoji;
                    const emojiChanged =
                        normalizedEmoji !== activeSession.emoji;
                    const nextLabel = activeSession.isFrontmatter
                        ? activeSession.label
                        : updates.label;
                    const nextNote = activeSession.isFrontmatter
                        ? activeSession.note
                        : updates.note;
                    const changed =
                        nextLabel !== activeSession.label ||
                        nextNote !== activeSession.note ||
                        normalizedTags.join(',') !==
                            activeSession.tags.join(',') ||
                        emojiChanged;
                    if (!changed) return;

                    const prevLabel = activeSession.label;
                    const prevEmojiSource = activeSession.emojiSource;
                    const targetLatLng = activeSession.latlng;
                    activeSession.note = nextNote;
                    activeSession.tags = normalizedTags;
                    activeSession.metadataEdited = true;

                    let resolvedLabel = nextLabel;
                    let shouldRefreshSheet = false;
                    let overlayNeedsRefresh = emojiChanged;

                    if (emojiChanged) {
                        if (normalizedEmoji) {
                            activeSession.emoji = normalizedEmoji;
                            activeSession.emojiSource =
                                activeSession.isFrontmatter
                                    ? 'frontmatter'
                                    : 'token';
                        } else {
                            activeSession.emoji = undefined;
                            activeSession.emojiSource = undefined;
                            activeSession.baseIconSpec =
                                activeSession.fallbackIconSpec;
                            if (
                                !activeSession.isFrontmatter &&
                                prevEmojiSource === 'label'
                            ) {
                                const stripped =
                                    stripLeadingEmojiFromLabel(nextLabel);
                                if (stripped !== nextLabel) {
                                    resolvedLabel = stripped;
                                    shouldRefreshSheet = true;
                                }
                            }
                        }
                    } else if (
                        !activeSession.isFrontmatter &&
                        activeSession.emojiSource === 'label' &&
                        nextLabel !== prevLabel
                    ) {
                        const autoFromLabel =
                            this.settings.autoEmojiFromPinLabel !== false;
                        const nextLeading = autoFromLabel
                            ? extractLeadingEmoji(nextLabel)
                            : undefined;
                        if (nextLeading !== activeSession.emoji) {
                            activeSession.emoji = nextLeading;
                            activeSession.emojiSource = nextLeading
                                ? 'label'
                                : undefined;
                            if (!nextLeading) {
                                activeSession.baseIconSpec =
                                    activeSession.fallbackIconSpec;
                            }
                            overlayNeedsRefresh = true;
                            shouldRefreshSheet = true;
                        }
                    }

                    activeSession.label = resolvedLabel;

                    if (overlayNeedsRefresh) {
                        this.syncPinDropOverlay(
                            activeSession.latlng,
                            activeSession.accuracyMeters,
                            activeSession.source === 'gps',
                            activeSession.label,
                        );
                    }
                    if (shouldRefreshSheet) {
                        this.renderActivePinSheet(true);
                    }

                    if (!activeSession.persisted) {
                        this.persistNewSession(activeSession);
                        return;
                    }

                    const file = activeSession.file;
                    if (activeSession.isFrontmatter) {
                        this.enqueuePersist(async () => {
                            await this.persistFrontMatterPin(
                                file,
                                targetLatLng,
                                {
                                    updateLocation: false,
                                    ...(activeSession.emoji
                                        ? { emoji: activeSession.emoji }
                                        : { clearEmoji: true }),
                                },
                            );
                        });
                        return;
                    }

                    const pinData = this.sessionToPinData(activeSession);
                    this.enqueuePersist(async () => {
                        const res = await updatePinInNote(
                            this.app,
                            file,
                            activeSession.lineIndex,
                            targetLatLng,
                            pinData,
                            prevLabel,
                        );
                        if (res && this.session === activeSession) {
                            activeSession.lineIndex = res.lineIndex;
                        }
                    });
                },
                onLockGps: () => {
                    const locked = this.acquisitionHandle?.lockNow();
                    if (locked && this.session && !this.session.persisted) {
                        this.persistNewSession(this.session);
                    }
                },
                onRetryGps: () => {
                    if (!this.session) return;
                    this.retryGpsForCurrentPin();
                },
                onOpenInNote: () => {
                    if (!this.session) return;
                    this.flushPendingDraft();
                    const activeSession = this.session;
                    const file = activeSession.file;
                    const targetLine = activeSession.isFrontmatter
                        ? 0
                        : activeSession.lineIndex;
                    void this.persistQueue.then(() =>
                        this.jumpToNoteLine(file, targetLine),
                    );
                },
                onDeletePin: () => {
                    if (!this.session) return;
                    const activeSession = this.session;
                    const targetLatLng = activeSession.latlng;
                    const targetLabel = activeSession.label;
                    const wasPersisted = activeSession.persisted;
                    const wasFrontmatter = activeSession.isFrontmatter;
                    this.closeAll(false);
                    if (!wasPersisted) return;
                    this.enqueuePersist(async () => {
                        if (wasFrontmatter) {
                            await this.deleteFrontMatterPin(activeSession.file);
                            new Notice('Pin removed from note.');
                            return;
                        }
                        const removed = await deletePinFromNote(
                            this.app,
                            activeSession.file,
                            activeSession.lineIndex,
                            targetLatLng,
                            targetLabel,
                        );
                        if (removed) {
                            new Notice('Pin removed from note.');
                        }
                    });
                },
                onClose: () => {
                    this.closeAll();
                },
            },
        }) as unknown as PinDropSheetInstance;
    }

    /**
     * Re-acquire a fresh (non-cached, `warmCacheMaxAgeMs: 0`) GPS fix for the currently open pin
     * session, guarded by the monotonic `acquisitionSeq` counter.
     */
    private retryGpsForCurrentPin() {
        if (!this.session || this.isLocked()) return;
        this.stopAcquisition();
        const activeSession = this.session;
        activeSession.source = 'gps';
        activeSession.userMovedPin = false;
        activeSession.isRefining = true;
        this.renderActivePinSheet();

        const reqSeq = ++this.acquisitionSeq;
        const handle = startLocationAcquisition(this.app, this.settings, {
            targetAccuracyMeters: 12,
            maxWaitMs: 7000,
            warmCacheMaxAgeMs: 0,
            showNotices: false,
            onProgress: (loc, _q, isRefining) => {
                if (this.destroyed || this.acquisitionSeq !== reqSeq) return;
                if (
                    this.session === activeSession &&
                    !activeSession.userMovedPin
                ) {
                    this.applyGpsRefinement(loc, isRefining);
                }
            },
        });
        if (this.acquisitionSeq === reqSeq && !this.destroyed) {
            this.acquisitionHandle = handle;
        }
        void handle.promise.then((finalLoc) => {
            if (this.destroyed || this.acquisitionSeq !== reqSeq) return;
            this.acquisitionHandle = null;
            if (this.session === activeSession) {
                activeSession.isRefining = false;
                if (!activeSession.persisted && finalLoc) {
                    this.persistNewSession(activeSession);
                }
                this.renderActivePinSheet();
            }
            if (finalLoc) {
                new Notice(
                    `GPS updated (${formatAccuracyMeters(finalLoc.accuracy)})`,
                );
            }
        });
    }

    /**
     * Open the backing note in a workspace leaf and scroll/cursor to `line` when known.
     * @param file Vault file containing the pin.
     * @param line Optional 0-based line index of the pin inside `file`.
     * @returns Promise resolving once Obsidian finishes opening the file.
     */
    private async jumpToNoteLine(file: TFile, line: number | undefined) {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file, {
            eState: line !== undefined ? { line } : undefined,
        });
    }

    /**
     * Synchronously flush any debounced label/note/tag edits held inside the mounted `PinDropSheet`.
     */
    private flushPendingDraft() {
        if (this.session && this.sheetInstance) {
            this.sheetInstance.flushDraft();
        }
    }

    /**
     * Close any active pin session and crosshair overlay, stop GPS acquisition, clear map overlays,
     * and unmount the bottom sheet.
     * @param flushDraft When `true` (default), flushes pending sheet edits and persists any unpersisted pin before closing; pass `false` when deleting a pin.
     */
    public closeAll(flushDraft = true) {
        if (flushDraft) {
            this.flushPendingDraft();
            if (this.session && !this.session.persisted) {
                this.persistNewSession(this.session);
            }
        }
        this.stopAcquisition();
        this.isCrosshairActive = false;
        this.crosshairTarget = null;
        this.session = null;
        this.mapContainer.display.thumbPinControl?.updateIcon(false);
        this.clearOverlays();
        this.unmountSheet();
    }

    /**
     * Invalidate all in-flight GPS callbacks by advancing `acquisitionSeq`, cancel the active
     * `AcquireLocationHandle`, and clear the GPS control busy indicator.
     */
    private stopAcquisition() {
        this.acquisitionSeq++;
        if (this.acquisitionHandle) {
            this.acquisitionHandle.cancel();
            this.acquisitionHandle = null;
        }
        this.mapContainer.display?.gpsPinControl?.setBusy(false);
    }

    /**
     * Clear the GPU-rendered pin/accuracy-ring overlay (`mv-pindrop`) and DOM crosshair overlay.
     */
    private clearOverlays() {
        this.cancelPinDrag();
        this.mapContainer.setPinDropState?.(null);
        if (this.crosshairEl) {
            this.crosshairEl.remove();
            this.crosshairEl = null;
        }
    }

    /**
     * Unmount the mounted Svelte `PinDropSheet` component while leaving `sheetHostEl` intact.
     */
    private unmountSheetOnly() {
        if (this.sheetInstance) {
            void unmount(this.sheetInstance);
            this.sheetInstance = null;
        }
    }

    /**
     * Unmount `PinDropSheet` and remove its host DOM container from the map element.
     */
    private unmountSheet() {
        this.unmountSheetOnly();
        if (this.sheetHostEl) {
            this.sheetHostEl.remove();
            this.sheetHostEl = null;
        }
    }

    /**
     * Clear any pending long-press timeout handle without resetting `longPressOrigin`.
     */
    private clearLongPressTimer() {
        if (this.longPressTimer !== null) {
            const ownerWin = this.longPressTimerWin ?? this.getOwnerWindow();
            ownerWin.clearTimeout(this.longPressTimer);
            this.longPressTimer = null;
            this.longPressTimerWin = null;
        }
    }

    /**
     * Cancel an in-progress touch long-press gesture by clearing both its timer and touch origin.
     */
    private cancelLongPress() {
        this.clearLongPressTimer();
        this.longPressOrigin = null;
    }

    /**
     * Append an asynchronous vault-write task onto the serialized `persistQueue`, logging errors
     * and displaying a user `Notice` so a failed write never breaks subsequent queued writes.
     * @param task Async persistence callback to run after prior writes settle.
     */
    private enqueuePersist(task: () => Promise<void>) {
        this.persistQueue = this.persistQueue
            .then(task)
            .catch((err: unknown) => {
                console.error('Map View pin persistence error:', err);
                new Notice('Map View could not save pin changes to note.');
            });
    }

    /**
     * Persist optional `location` and `marker-emoji` updates onto a YAML
     * frontmatter marker note using `app.fileManager.processFrontMatter`.
     *
     * Coordinates under `settings.frontMatterKey` are only rewritten when `options.updateLocation`
     * is `true` so emoji-only edits preserve array `[lat, lng]` formatting and decimal precision.
     * Setting `marker-emoji` leaves any pre-existing `emoji` property intact, while clearing
     * removes `marker-emoji`, valid-emoji `emoji` values, and `'emoji'`/`'emoji-pin'` shape overrides.
     * @param file Target Markdown note.
     * @param latlng Normalized coordinate written when `options.updateLocation` is `true`.
     * @param options Persistence flags controlling coordinate and emoji updates.
     */
    private async persistFrontMatterPin(
        file: TFile,
        latlng: GeoLatLng,
        options: {
            updateLocation: boolean;
            emoji?: string;
            clearEmoji?: boolean;
        },
    ): Promise<void> {
        const coordKey = this.settings.frontMatterKey || 'location';
        await this.app.fileManager.processFrontMatter(
            file,
            (frontmatter: Record<string, unknown>) => {
                if (options.updateLocation) {
                    frontmatter[coordKey] = formatCoordinatePair(
                        latlng.lat,
                        latlng.lng,
                    );
                }
                if (options.emoji) {
                    frontmatter['marker-emoji'] = options.emoji;
                } else if (options.clearEmoji) {
                    delete frontmatter['marker-emoji'];
                    if (
                        'emoji' in frontmatter &&
                        normalizeEmojiGlyph(frontmatter.emoji) !== undefined
                    ) {
                        delete frontmatter.emoji;
                    }
                    deleteEmojiOnlyMarkerShape(frontmatter, 'marker-shape');
                    deleteEmojiOnlyMarkerShape(frontmatter, 'markerShape');
                }
            },
        );
    }

    /**
     * Remove the geolocation, `marker-emoji`, and emoji-only shape properties of a frontmatter
     * marker note via `app.fileManager.processFrontMatter`, preserving unrelated `markerColor`
     * or non-emoji `marker-shape` properties used by other plugins.
     * @param file Target Markdown note.
     */
    private async deleteFrontMatterPin(file: TFile): Promise<void> {
        const coordKey = this.settings.frontMatterKey || 'location';
        await this.app.fileManager.processFrontMatter(
            file,
            (frontmatter: Record<string, unknown>) => {
                delete frontmatter[coordKey];
                delete frontmatter['marker-emoji'];
                deleteEmojiOnlyMarkerShape(frontmatter, 'marker-shape');
                deleteEmojiOnlyMarkerShape(frontmatter, 'markerShape');
            },
        );
    }

    /**
     * Project an `ActivePinSession` into a serializable {@link PinLineData} payload.
     * Auto-detected `'label'` emojis are omitted so editing a label-emoji pin never writes
     * a sticky `emoji:` token into Markdown.
     * @param s Session snapshot to convert.
     * @returns Plain `PinLineData` record.
     */
    private sessionToPinData(s: ActivePinSession): PinLineData {
        return {
            lat: s.latlng.lat,
            lng: s.latlng.lng,
            label: s.label,
            ...(s.emoji && s.emojiSource !== 'label' ? { emoji: s.emoji } : {}),
            note: s.note,
            tags: s.tags,
        };
    }

    /**
     * Synchronously pick the highest-priority default Markdown note for pin saving:
     * 1) embedded map's `sourceFile`, 2) edit-mode toolbar's `noteToEdit`, 3) active `MarkdownView` file,
     * or 4) workspace active `.md` file.
     * @returns Preferred Markdown `TFile`, or `null` when no note context is available.
     */
    private getPreferredTargetFile(): TFile | null {
        if (this.mapContainer.sourceFile) {
            return this.mapContainer.sourceFile;
        }
        if (this.mapContainer.display.controls?.editModeTools?.noteToEdit) {
            return this.mapContainer.display.controls.editModeTools.noteToEdit;
        }
        const activeMd =
            this.app.workspace.getActiveViewOfType(MarkdownView)?.file ?? null;
        if (activeMd) return activeMd;
        const activeFile = this.app.workspace.getActiveFile();
        return activeFile?.extension === 'md' ? activeFile : null;
    }

    /**
     * Resolve the target `{ file, heading }` for a new pin, falling back to Obsidian's
     * `NoteSelectDialog` when no note context is active.
     *
     * Modal dismissal invariant: defers the `onClose()` null resolution by a 0 ms timer because
     * Obsidian's `SuggestModal` invokes `onClose()` synchronously *before* `onChooseSuggestion()`.
     * @returns Promise resolving to the chosen `TargetNoteRef`, or `null` if the user cancels selection.
     */
    private async resolveTargetNote(): Promise<TargetNoteRef | null> {
        if (this.mapContainer.sourceFile) {
            return {
                file: this.mapContainer.sourceFile,
                heading: this.mapContainer.sourceHeading,
            };
        }
        const editTools = this.mapContainer.display.controls?.editModeTools;
        if (editTools?.noteToEdit) {
            return {
                file: editTools.noteToEdit,
                heading: editTools.noteHeading ?? null,
            };
        }
        const preferred = this.getPreferredTargetFile();
        if (preferred) {
            return { file: preferred, heading: null };
        }

        // Fall back to Obsidian's NoteSelectDialog when no note is open.
        // Defer the onClose() cancel fallback because Obsidian's SuggestModal fires
        // onClose() synchronously BEFORE onChooseSuggestion().
        return new Promise((resolve) => {
            let resolved = false;
            const ownerWin = this.getOwnerWindow();
            class PinTargetNoteDialog extends NoteSelectDialog {
                onClose() {
                    super.onClose();
                    ownerWin.setTimeout(() => {
                        if (!resolved) {
                            resolved = true;
                            resolve(null);
                        }
                    }, 0);
                }
            }
            const dialog = new PinTargetNoteDialog(
                this.app,
                this.plugin,
                this.settings,
                (selection) => {
                    if (resolved) return;
                    resolved = true;
                    if (selection.file) {
                        if (editTools) editTools.noteToEdit = selection.file;
                        resolve({ file: selection.file, heading: null });
                    } else {
                        resolve(null);
                    }
                },
                'Choose a note to save pins into',
            );
            dialog.open();
        });
    }

    /**
     * Count how many cached `FileMarker` layers currently belong to `file` (used for sequential pin numbering).
     * @param file Target vault file.
     * @returns Count of `FileMarker` instances in `plugin.layerCache` matching `file.path`.
     */
    private countPinsInFile(file: TFile): number {
        if (!this.plugin.layerCache) return 0;
        let count = 0;
        for (const layer of this.plugin.layerCache.layers) {
            if (layer instanceof FileMarker && layer.file?.path === file.path) {
                count++;
            }
        }
        return count;
    }

    /**
     * Collect contextual inline pin tags from other pins in the active target note, and
     * (only when an explicit map filter query is active) from inline pins matching that query.
     * Deliberately reads strictly `layer.inlineTags` (never whole-note frontmatter/body `layer.tags`)
     * so unrelated note tags like `#clippings` never pollute quick-tag chips.
     * @returns Ordered candidate tag list (may contain duplicates; deduplicated by `buildSuggestedTags`).
     */
    private collectContextualPinTags(): string[] {
        const contextual: string[] = [];
        const targetPath = this.session?.file?.path;
        if (targetPath && this.plugin.layerCache) {
            for (const layer of this.plugin.layerCache.layers) {
                if (
                    layer instanceof FileMarker &&
                    layer.file?.path === targetPath &&
                    layer.inlineTags?.length > 0
                ) {
                    for (const t of layer.inlineTags) contextual.push(t);
                }
            }
        }
        const hasActiveQuery = Boolean(
            this.mapContainer.state?.query &&
            this.mapContainer.state.query.trim().length > 0,
        );
        const activeLayers = this.mapContainer.display?.layers?.layers;
        if (hasActiveQuery && activeLayers) {
            for (const layer of activeLayers) {
                if (
                    layer instanceof FileMarker &&
                    layer.inlineTags?.length > 0
                ) {
                    for (const t of layer.inlineTags) contextual.push(t);
                }
            }
        }
        return contextual;
    }

    /**
     * Assemble prioritized quick-tag suggestions for the pin-drop sheet:
     * 1. Active tags on the current pin,
     * 2. User-configured `settings.pinDropQuickTags`,
     * 3. Tags used on other pins in the current note or active map query,
     * 4. Tags referenced in `settings.displayRules`,
     * 5. `DEFAULT_QUICK_TAGS` fallback (never dumping unrelated vault-wide `plugin.allTags`).
     * @returns Deduplicated array of `#tag` suggestion strings.
     */
    private getSuggestedTags(): string[] {
        return buildSuggestedTags({
            activeTags: this.session ? this.session.tags : [],
            configuredQuickTags: this.settings.pinDropQuickTags,
            contextualPinTags: this.collectContextualPinTags(),
            displayRules: this.settings.displayRules,
            maxSuggestions: 8,
        });
    }
}
