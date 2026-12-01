import * as leaflet from 'leaflet';
import { App, MarkdownView, Notice, TFile } from 'obsidian';
import { FileMarker } from 'src/fileMarker';
import type MapViewPlugin from 'src/main';
import type { MapContainer } from 'src/mapContainer';
import { getIconFromOptions } from 'src/markerIcons';
import { NoteSelectDialog } from 'src/noteSelectDialog';
import {
    appendPinToNote,
    deletePinFromNote,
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
import type { PluginSettings } from 'src/settings';
import { mount, unmount } from 'svelte';
import PinDropSheet from './components/PinDropSheet.svelte';

type ActivePinSession = {
    source: 'gps' | 'thumb' | 'crosshair' | 'existing';
    file: TFile;
    heading: string | null;
    lineIndex: number | undefined;
    latlng: leaflet.LatLng;
    accuracyMeters: number;
    isRefining: boolean;
    altitudeMeters: number | null;
    label: string;
    note: string;
    tags: string[];
    userMovedPin: boolean;
    /** True once a create/append write has been scheduled or pin came from an existing note line */
    persisted: boolean;
    /** True if the pin's label, note, or tags were explicitly edited in this session */
    metadataEdited: boolean;
};

type TargetNoteRef = {
    file: TFile;
    heading: string | null;
};

type PinDropSheetInstance = {
    updateState: (next: PinDropSheetState, resetDraft?: boolean) => void;
    flushDraft: () => void;
};

const DEFAULT_QUICK_TAGS = ['#vantage', '#road', '#plume', '#stop'];
const LONG_PRESS_DURATION_MS = 480;
const LONG_PRESS_MOVE_TOLERANCE_PX = 12;
const LONG_PRESS_CONTEXTMENU_SUPPRESS_MS = 450;
const PIN_DROP_MIN_ZOOM = 15;

export class PinDropController {
    private app: App;
    private plugin: MapViewPlugin;
    private settings: PluginSettings;
    private mapContainer: MapContainer;

    private activeMarker: leaflet.Marker | null = null;
    private accuracyCircle: leaflet.Circle | null = null;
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

    // Long-press touch tracking for dropping a pin wherever the thumb presses
    private longPressTimer: number | null = null;
    private longPressOrigin: { x: number; y: number } | null = null;
    private boundTouchStart: ((ev: TouchEvent) => void) | null = null;
    private boundTouchMove: ((ev: TouchEvent) => void) | null = null;
    private boundTouchEnd: (() => void) | null = null;
    private boundMapMove: (() => void) | null = null;
    private boundMapZoomEnd: (() => void) | null = null;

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

    public hasActiveSession(): boolean {
        return this.session !== null || this.isCrosshairActive;
    }

    public shouldSuppressContextMenu(): boolean {
        return (
            Date.now() - this.lastLongPressDropAt <
            LONG_PRESS_CONTEXTMENU_SUPPRESS_MS
        );
    }

    private isLocked(): boolean {
        return Boolean(this.mapContainer.state?.lock);
    }

    public attachToMap() {
        const map = this.mapContainer.display.map;
        const mapDiv = this.mapContainer.display.mapDiv;
        if (!map || !mapDiv) return;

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
        map.on('move', this.boundMapMove);
        map.on('zoomend', this.boundMapZoomEnd);

        // Long-press drops a pin directly under the thumb in listMode embeds or while
        // crosshair pin-drop mode is active (preserving normal touch context menu in full Map View).
        this.boundTouchStart = (ev: TouchEvent) => {
            const allowDirectLongPress =
                !this.isLocked() &&
                Boolean(this.mapContainer.viewSettings.showPinDropControls) &&
                (Boolean(this.mapContainer.state?.listMode) ||
                    this.isCrosshairActive);
            if (!allowDirectLongPress) {
                return;
            }
            if (ev.touches.length !== 1) {
                this.cancelLongPress();
                return;
            }
            const rawTarget = ev.target;
            const targetEl =
                rawTarget instanceof Element
                    ? rawTarget
                    : ((rawTarget as Node | null)?.parentElement ?? null);
            if (
                targetEl?.closest(
                    '.mv-pin-drop-sheet, .leaflet-control, .leaflet-marker-icon, .marker-cluster, .leaflet-popup, .mv-marker-popup-container, .leaflet-interactive',
                )
            ) {
                return;
            }
            const touch = ev.touches[0];
            this.longPressOrigin = { x: touch.clientX, y: touch.clientY };
            this.clearLongPressTimer();
            this.longPressTimer = window.setTimeout(() => {
                this.longPressTimer = null;
                if (!this.longPressOrigin || this.destroyed) return;
                if (this.isLocked()) {
                    this.longPressOrigin = null;
                    return;
                }
                const rect = mapDiv.getBoundingClientRect();
                const containerPt = leaflet.point(
                    this.longPressOrigin.x - rect.left,
                    this.longPressOrigin.y - rect.top,
                );
                const latlng = normalizeLatLng(
                    map.containerPointToLatLng(containerPt),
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

    public destroy() {
        this.destroyed = true;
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

        const map = this.mapContainer.display?.map;
        const mapDiv = this.mapContainer.display?.mapDiv;
        if (map) {
            if (this.boundMapMove) map.off('move', this.boundMapMove);
            if (this.boundMapZoomEnd) map.off('zoomend', this.boundMapZoomEnd);
        }
        if (mapDiv) {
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
        this.boundTouchStart = null;
        this.boundTouchMove = null;
        this.boundTouchEnd = null;
    }

    public isCrosshairMode(): boolean {
        return this.isCrosshairActive;
    }

    public toggleCrosshairMode() {
        if (this.isCrosshairActive) {
            this.closeAll();
            return;
        }
        void this.startCrosshairMode();
    }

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
        this.crosshairEl = mapDiv.createDiv('mv-pin-crosshair-overlay');
        this.crosshairEl.createDiv('mv-pin-crosshair-stem');
        this.crosshairEl.createDiv('mv-pin-crosshair-dot');

        this.refreshCrosshairOverlay();
    }

    private refreshCrosshairOverlay() {
        const map = this.mapContainer.display.map;
        if (!map || !this.isCrosshairActive) return;

        const center = normalizeLatLng(map.getCenter());
        const zoom = map.getZoom();
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            center,
            18,
        );
        this.drawAccuracyCircle(center, precisionMeters, false);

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

    public async dropPinAtGps() {
        if (this.isLocked()) {
            new Notice('Unlock the map to drop pins.');
            return;
        }
        const target = await this.resolveTargetNote();
        if (!target || this.destroyed || this.isLocked()) return;

        this.closeAll();
        const map = this.mapContainer.display.map;
        if (!map) return;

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

    private startGpsPinSession(
        file: TFile,
        heading: string | null,
        loc: RealTimeLocation,
        label: string,
        isRefining: boolean,
    ) {
        const map = this.mapContainer.display.map;
        if (!map) return;

        const normalizedCenter = normalizeLatLng(loc.center);
        // Zoom in enough so the accuracy circle at zoom level is clearly visible
        const targetZoom = Math.max(map.getZoom(), PIN_DROP_MIN_ZOOM);
        map.setView(normalizedCenter, targetZoom, { animate: true });

        const quality = classifyAccuracy(loc.accuracy);
        // Avoid writing a ~km iOS Approximate Location tick prematurely while still refining
        const deferWriteUntilSharper = quality === 'approximate' && isRefining;

        this.session = {
            source: 'gps',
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
            userMovedPin: false,
            persisted: false,
            metadataEdited: false,
        };

        this.drawDraggablePin(normalizedCenter);
        this.drawAccuracyCircle(normalizedCenter, loc.accuracy, true);
        this.renderActivePinSheet(true);

        if (!deferWriteUntilSharper) {
            this.persistNewSession(this.session);
        }
    }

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

        this.activeMarker?.setLatLng(nextCenter);
        this.drawAccuracyCircle(nextCenter, loc.accuracy, true);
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

    public async dropPinAtLatLng(
        latlng: leaflet.LatLng,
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
        const map = this.mapContainer.display.map;
        if (!map) return;

        const normalizedCenter = normalizeLatLng(latlng);
        const existingCount = this.countPinsInFile(target.file);
        const label = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            existingCount,
        );
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            normalizedCenter,
            18,
        );

        this.session = {
            source,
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
            userMovedPin: false,
            persisted: false,
            metadataEdited: false,
        };

        this.drawDraggablePin(normalizedCenter);
        this.drawAccuracyCircle(normalizedCenter, precisionMeters, false);
        this.renderActivePinSheet(true);
        this.persistNewSession(this.session);
    }

    public openExistingMarker(marker: FileMarker) {
        if (this.isLocked()) return;
        if (!marker.file || marker.fileLine === undefined) return;
        this.closeAll();

        const map = this.mapContainer.display.map;
        if (!map) return;
        const normalizedCenter = normalizeLatLng(marker.location);
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            normalizedCenter,
            18,
        );

        // Use strictly inlineTags (never frontmatter/other-line file tags)
        const inlineTags = normalizePinTags(marker.inlineTags);

        this.session = {
            source: 'existing',
            file: marker.file,
            heading: marker.fileHeading?.heading ?? null,
            lineIndex: marker.fileLine,
            latlng: normalizedCenter,
            accuracyMeters: precisionMeters,
            isRefining: false,
            altitudeMeters: null,
            label: marker.extraName ?? '',
            note: marker.inlineNote ?? '',
            tags: inlineTags,
            userMovedPin: false,
            persisted: true,
            metadataEdited: false,
        };

        this.drawDraggablePin(normalizedCenter);
        this.drawAccuracyCircle(normalizedCenter, precisionMeters, false);
        this.renderActivePinSheet(true);
    }

    private drawDraggablePin(latlng: leaflet.LatLng) {
        const map = this.mapContainer.display.map;
        if (!map) return;
        if (this.activeMarker) {
            this.activeMarker.removeFrom(map);
            this.activeMarker = null;
        }
        const icon = getIconFromOptions(
            {
                prefix: 'fas',
                icon: 'fa-map-pin',
                markerColor: 'red',
            },
            [],
            this.plugin.iconFactory,
        );
        const marker = leaflet.marker(latlng, {
            icon,
            draggable: true,
            zIndexOffset: 1000,
        });

        marker.on('drag', () => {
            const next = normalizeLatLng(marker.getLatLng());
            if (!this.session) return;
            this.session.userMovedPin = true;
            if (this.session.isRefining) {
                this.stopAcquisition();
                this.session.isRefining = false;
            }
            const touchMeters = computeZoomTouchPrecisionMeters(map, next, 18);
            this.session.accuracyMeters = touchMeters;
            this.drawAccuracyCircle(next, touchMeters, false);
        });

        marker.on('dragend', () => {
            this.flushPendingDraft();
            const next = normalizeLatLng(marker.getLatLng());
            if (!this.session) return;
            const activeSession = this.session;
            const prevLatLng = activeSession.latlng;
            const prevLabel = activeSession.label;

            activeSession.latlng = next;
            activeSession.userMovedPin = true;
            activeSession.source =
                activeSession.source === 'gps' ? 'thumb' : activeSession.source;
            const touchMeters = computeZoomTouchPrecisionMeters(map, next, 18);
            activeSession.accuracyMeters = touchMeters;
            this.drawAccuracyCircle(next, touchMeters, false);
            this.renderActivePinSheet();

            if (!activeSession.persisted) {
                this.persistNewSession(activeSession);
                return;
            }

            const file = activeSession.file;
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
        });

        marker.addTo(map);
        this.activeMarker = marker;
    }

    private drawAccuracyCircle(
        latlng: leaflet.LatLng,
        radiusMeters: number,
        isGps: boolean,
    ) {
        const map = this.mapContainer.display.map;
        if (!map) return;
        if (this.settings.showGpsAccuracyCircle === false) {
            if (this.accuracyCircle) {
                this.accuracyCircle.removeFrom(map);
                this.accuracyCircle = null;
            }
            return;
        }

        const safeRadius = Math.max(
            1,
            Number.isFinite(radiusMeters) ? radiusMeters : 10,
        );
        const style = isGps
            ? getAccuracyVisualStyle(safeRadius)
            : {
                  color: '#2563eb',
                  fillColor: '#3b82f6',
                  fillOpacity: 0.14,
                  dashArray: '4 4',
              };

        if (this.accuracyCircle) {
            this.accuracyCircle.setLatLng(latlng);
            this.accuracyCircle.setRadius(safeRadius);
            this.accuracyCircle.setStyle({
                color: style.color,
                fillColor: style.fillColor,
                fillOpacity: style.fillOpacity,
                dashArray: style.dashArray ?? undefined,
                weight: 2,
            });
            return;
        }

        this.accuracyCircle = leaflet
            .circle(latlng, {
                radius: safeRadius,
                color: style.color,
                fillColor: style.fillColor,
                fillOpacity: style.fillOpacity,
                dashArray: style.dashArray ?? undefined,
                weight: 2,
                interactive: false,
            })
            .addTo(map);
    }

    private updateThumbPrecisionAtZoom() {
        const map = this.mapContainer.display.map;
        if (!map || !this.session) return;
        const precision = computeZoomTouchPrecisionMeters(
            map,
            this.session.latlng,
            18,
        );
        this.session.accuracyMeters = precision;
        this.drawAccuracyCircle(this.session.latlng, precision, false);
        this.renderActivePinSheet();
    }

    private renderActivePinSheet(resetDraft = false) {
        if (!this.session) return;
        const map = this.mapContainer.display.map;
        const zoom = map ? map.getZoom() : 15;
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
                suggestedTags: this.getSuggestedTags(),
                targetNoteName: this.session.file.basename,
            },
            resetDraft,
        );
    }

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
                    const center = this.mapContainer.display.map?.getCenter();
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
                }) => {
                    if (!this.session) return;
                    const activeSession = this.session;
                    const normalizedTags = normalizePinTags(updates.tags);
                    const changed =
                        updates.label !== activeSession.label ||
                        updates.note !== activeSession.note ||
                        normalizedTags.join(',') !==
                            activeSession.tags.join(',');
                    if (!changed) return;

                    const prevLabel = activeSession.label;
                    const targetLatLng = activeSession.latlng;
                    activeSession.label = updates.label;
                    activeSession.note = updates.note;
                    activeSession.tags = normalizedTags;
                    activeSession.metadataEdited = true;

                    if (!activeSession.persisted) {
                        this.persistNewSession(activeSession);
                        return;
                    }

                    const pinData = this.sessionToPinData(activeSession);
                    const file = activeSession.file;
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
                    void this.persistQueue.then(() =>
                        this.jumpToNoteLine(file, activeSession.lineIndex),
                    );
                },
                onDeletePin: () => {
                    if (!this.session) return;
                    const activeSession = this.session;
                    const targetLatLng = activeSession.latlng;
                    const targetLabel = activeSession.label;
                    const wasPersisted = activeSession.persisted;
                    this.closeAll(false);
                    if (!wasPersisted) return;
                    this.enqueuePersist(async () => {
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

    private async jumpToNoteLine(file: TFile, line: number | undefined) {
        const leaf = this.app.workspace.getLeaf(false);
        await leaf.openFile(file, {
            eState: line !== undefined ? { line } : undefined,
        });
    }

    private flushPendingDraft() {
        if (this.session && this.sheetInstance) {
            this.sheetInstance.flushDraft();
        }
    }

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

    private stopAcquisition() {
        this.acquisitionSeq++;
        if (this.acquisitionHandle) {
            this.acquisitionHandle.cancel();
            this.acquisitionHandle = null;
        }
        this.mapContainer.display?.gpsPinControl?.setBusy(false);
    }

    private clearOverlays() {
        const map = this.mapContainer.display?.map;
        if (this.activeMarker && map) {
            this.activeMarker.removeFrom(map);
        }
        this.activeMarker = null;
        if (this.accuracyCircle && map) {
            this.accuracyCircle.removeFrom(map);
        }
        this.accuracyCircle = null;
        if (this.crosshairEl) {
            this.crosshairEl.remove();
            this.crosshairEl = null;
        }
    }

    private unmountSheetOnly() {
        if (this.sheetInstance) {
            void unmount(this.sheetInstance);
            this.sheetInstance = null;
        }
    }

    private unmountSheet() {
        this.unmountSheetOnly();
        if (this.sheetHostEl) {
            this.sheetHostEl.remove();
            this.sheetHostEl = null;
        }
    }

    private clearLongPressTimer() {
        if (this.longPressTimer !== null) {
            window.clearTimeout(this.longPressTimer);
            this.longPressTimer = null;
        }
    }

    private cancelLongPress() {
        this.clearLongPressTimer();
        this.longPressOrigin = null;
    }

    private enqueuePersist(task: () => Promise<void>) {
        this.persistQueue = this.persistQueue
            .then(task)
            .catch((err: unknown) => {
                console.error('Map View pin persistence error:', err);
                new Notice('Map View could not save pin changes to note.');
            });
    }

    private sessionToPinData(s: ActivePinSession): PinLineData {
        return {
            lat: s.latlng.lat,
            lng: s.latlng.lng,
            label: s.label,
            note: s.note,
            tags: s.tags,
        };
    }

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
            class PinTargetNoteDialog extends NoteSelectDialog {
                onClose() {
                    super.onClose();
                    window.setTimeout(() => {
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

    private getSuggestedTags(): string[] {
        const result: string[] = [];
        const seen = new Set<string>();
        const push = (t: string) => {
            const norm = t.startsWith('#') ? t : `#${t}`;
            const key = norm.toLowerCase();
            if (!seen.has(key) && result.length < 6) {
                seen.add(key);
                result.push(norm);
            }
        };
        if (this.session) {
            for (const t of this.session.tags) push(t);
        }
        for (const t of this.plugin.allTags) {
            if (t.length > 1 && t.length <= 24) push(t);
        }
        for (const d of DEFAULT_QUICK_TAGS) push(d);
        return result;
    }
}
