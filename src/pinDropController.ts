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
    normalizePinTags,
    type PinDropSheetState,
    type PinLineData,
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
};

const DEFAULT_QUICK_TAGS = ['#vantage', '#road', '#plume', '#stop'];
const LONG_PRESS_DURATION_MS = 480;
const LONG_PRESS_MOVE_TOLERANCE_PX = 12;
const PIN_DROP_MIN_ZOOM = 15;

type PinDropSheetInstance = {
    updateState: (next: PinDropSheetState, resetDraft?: boolean) => void;
};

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
    private acquisitionHandle: AcquireLocationHandle | null = null;
    private persistQueue: Promise<void> = Promise.resolve();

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

        // Long-press anywhere on the map with a single thumb drops a pin right under the thumb
        this.boundTouchStart = (ev: TouchEvent) => {
            if (ev.touches.length !== 1) {
                this.cancelLongPress();
                return;
            }
            const target = ev.target as HTMLElement | null;
            if (
                target?.closest(
                    '.mv-pin-drop-sheet, .leaflet-control, .leaflet-marker-icon',
                )
            ) {
                return;
            }
            const touch = ev.touches[0];
            this.longPressOrigin = { x: touch.clientX, y: touch.clientY };
            this.clearLongPressTimer();
            this.longPressTimer = window.setTimeout(() => {
                this.longPressTimer = null;
                if (!this.longPressOrigin) return;
                const rect = mapDiv.getBoundingClientRect();
                const containerPt = leaflet.point(
                    this.longPressOrigin.x - rect.left,
                    this.longPressOrigin.y - rect.top,
                );
                const latlng = map.containerPointToLatLng(containerPt);
                this.longPressOrigin = null;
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
        this.cancelLongPress();
        this.stopAcquisition();
        this.clearOverlays();
        this.unmountSheet();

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
        const target = await this.resolveTargetNote();
        if (!target) return;

        this.stopAcquisition();
        this.session = null;
        this.clearOverlays();
        this.isCrosshairActive = true;
        this.mapContainer.display.thumbPinControl?.updateIcon(true);

        const mapDiv = this.mapContainer.display.mapDiv;
        this.crosshairEl = mapDiv.createDiv('mv-pin-crosshair-overlay');
        this.crosshairEl.createDiv('mv-pin-crosshair-stem');
        this.crosshairEl.createDiv('mv-pin-crosshair-dot');

        this.refreshCrosshairOverlay(target.file.basename);
    }

    private refreshCrosshairOverlay(targetNoteName?: string) {
        const map = this.mapContainer.display.map;
        if (!map || !this.isCrosshairActive) return;

        const center = map.getCenter();
        const zoom = map.getZoom();
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            center,
            18,
        );
        this.drawAccuracyCircle(center, precisionMeters, false);

        const resolvedName =
            targetNoteName ??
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
        const target = await this.resolveTargetNote();
        if (!target) return;

        this.closeAll();
        const map = this.mapContainer.display.map;
        if (!map) return;

        this.mapContainer.display.gpsPinControl?.setBusy(true);
        const existingCount = this.countPinsInFile(target.file);
        const defaultLabel = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            existingCount,
        );

        let createdInNote = false;

        this.acquisitionHandle = startLocationAcquisition(
            this.app,
            this.settings,
            {
                targetAccuracyMeters: 12,
                maxWaitMs: 7000,
                showNotices: true,
                onProgress: (loc, _quality, isRefining) => {
                    if (!createdInNote) {
                        createdInNote = true;
                        void this.startGpsPinSession(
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
            },
        );

        const finalLoc = await this.acquisitionHandle.promise;
        this.acquisitionHandle = null;
        this.mapContainer.display.gpsPinControl?.setBusy(false);

        if (!finalLoc && !createdInNote) {
            return;
        }
        if (finalLoc && !createdInNote) {
            createdInNote = true;
            await this.startGpsPinSession(
                target.file,
                target.heading,
                finalLoc,
                defaultLabel,
                false,
            );
        } else if (this.session && this.session.source === 'gps') {
            this.session.isRefining = false;
            this.renderActivePinSheet();
        }
    }

    private async startGpsPinSession(
        file: TFile,
        heading: string | null,
        loc: RealTimeLocation,
        label: string,
        isRefining: boolean,
    ) {
        const map = this.mapContainer.display.map;
        if (!map) return;

        // Zoom in enough so the accuracy circle at zoom level is clearly visible
        const targetZoom = Math.max(map.getZoom(), PIN_DROP_MIN_ZOOM);
        map.setView(loc.center, targetZoom, { animate: true });

        this.session = {
            source: 'gps',
            file,
            heading,
            lineIndex: undefined,
            latlng: loc.center,
            accuracyMeters: loc.accuracy,
            isRefining,
            altitudeMeters: loc.altitude ?? null,
            label,
            note: '',
            tags: [],
            userMovedPin: false,
        };

        this.drawDraggablePin(loc.center);
        this.drawAccuracyCircle(loc.center, loc.accuracy, true);
        this.renderActivePinSheet();

        const snapshotSession = this.session;
        const pinData = this.sessionToPinData(snapshotSession);
        this.enqueuePersist(async () => {
            const inserted = await appendPinToNote(
                this.app,
                file,
                this.settings,
                pinData,
                {
                    heading,
                    asBullet: this.settings.quickPinAsBullet ?? true,
                },
            );
            snapshotSession.lineIndex = inserted.lineIndex;
        });
    }

    private applyGpsRefinement(loc: RealTimeLocation, isRefining: boolean) {
        if (!this.session || this.session.userMovedPin) return;
        const prevLatLng = this.session.latlng;
        this.session.latlng = loc.center;
        this.session.accuracyMeters = loc.accuracy;
        this.session.altitudeMeters = loc.altitude ?? null;
        this.session.isRefining = isRefining;

        this.activeMarker?.setLatLng(loc.center);
        this.drawAccuracyCircle(loc.center, loc.accuracy, true);
        this.renderActivePinSheet();

        const activeSession = this.session;
        const pinData = this.sessionToPinData(activeSession);
        this.enqueuePersist(async () => {
            const res = await updatePinInNote(
                this.app,
                activeSession.file,
                activeSession.lineIndex,
                prevLatLng,
                pinData,
            );
            if (res && this.session === activeSession) {
                activeSession.lineIndex = res.lineIndex;
            }
        });
    }

    public async dropPinAtLatLng(
        latlng: leaflet.LatLng,
        source: 'thumb' | 'crosshair',
    ) {
        const target = await this.resolveTargetNote();
        if (!target) return;

        this.closeAll();
        const map = this.mapContainer.display.map;
        if (!map) return;

        const existingCount = this.countPinsInFile(target.file);
        const label = formatDefaultPinLabel(
            this.settings.quickPinLabelFormat ?? 'time',
            existingCount,
        );
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            latlng,
            18,
        );

        this.session = {
            source,
            file: target.file,
            heading: target.heading,
            lineIndex: undefined,
            latlng,
            accuracyMeters: precisionMeters,
            isRefining: false,
            altitudeMeters: null,
            label,
            note: '',
            tags: [],
            userMovedPin: false,
        };

        this.drawDraggablePin(latlng);
        this.drawAccuracyCircle(latlng, precisionMeters, false);
        this.renderActivePinSheet();

        const snapshotSession = this.session;
        const pinData = this.sessionToPinData(snapshotSession);
        this.enqueuePersist(async () => {
            const inserted = await appendPinToNote(
                this.app,
                target.file,
                this.settings,
                pinData,
                {
                    heading: target.heading,
                    asBullet: this.settings.quickPinAsBullet ?? true,
                },
            );
            snapshotSession.lineIndex = inserted.lineIndex;
        });
    }

    public openExistingMarker(marker: FileMarker) {
        if (!marker.file || marker.fileLine === undefined) return;
        this.closeAll();

        const map = this.mapContainer.display.map;
        if (!map) return;
        const precisionMeters = computeZoomTouchPrecisionMeters(
            map,
            marker.location,
            18,
        );

        const inlineTags = normalizePinTags(
            marker.tags.filter((t) => {
                // Keep only tags explicitly attached to this pin (exclude frontmatter-only file tags when editing line)
                return t.length > 0;
            }),
        );

        this.session = {
            source: 'existing',
            file: marker.file,
            heading: marker.fileHeading?.heading ?? null,
            lineIndex: marker.fileLine,
            latlng: marker.location,
            accuracyMeters: precisionMeters,
            isRefining: false,
            altitudeMeters: null,
            label: marker.extraName ?? '',
            note: marker.inlineNote ?? '',
            tags: inlineTags,
            userMovedPin: false,
        };

        this.drawDraggablePin(marker.location);
        this.drawAccuracyCircle(marker.location, precisionMeters, false);
        this.renderActivePinSheet();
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
            this.plugin.iconFactory,
        );
        const marker = leaflet.marker(latlng, {
            icon,
            draggable: true,
            zIndexOffset: 1000,
        });

        marker.on('drag', () => {
            const next = marker.getLatLng();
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
            const next = marker.getLatLng();
            if (!this.session) return;
            const prevLatLng = this.session.latlng;
            this.session.latlng = next;
            this.session.userMovedPin = true;
            this.session.source =
                this.session.source === 'gps' ? 'thumb' : this.session.source;
            const touchMeters = computeZoomTouchPrecisionMeters(map, next, 18);
            this.session.accuracyMeters = touchMeters;
            this.drawAccuracyCircle(next, touchMeters, false);
            this.renderActivePinSheet();

            const snapshot = this.session;
            const pinData = this.sessionToPinData(snapshot);
            this.enqueuePersist(async () => {
                const res = await updatePinInNote(
                    this.app,
                    snapshot.file,
                    snapshot.lineIndex,
                    prevLatLng,
                    pinData,
                );
                if (res) {
                    snapshot.lineIndex = res.lineIndex;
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
                    if (center) {
                        void this.dropPinAtLatLng(center, 'crosshair');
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
                    const changed =
                        updates.label !== this.session.label ||
                        updates.note !== this.session.note ||
                        updates.tags.join(',') !== this.session.tags.join(',');
                    if (!changed) return;
                    this.session.label = updates.label;
                    this.session.note = updates.note;
                    this.session.tags = normalizePinTags(updates.tags);
                    const snapshot = this.session;
                    const pinData = this.sessionToPinData(snapshot);
                    this.enqueuePersist(async () => {
                        const res = await updatePinInNote(
                            this.app,
                            snapshot.file,
                            snapshot.lineIndex,
                            snapshot.latlng,
                            pinData,
                        );
                        if (res) {
                            snapshot.lineIndex = res.lineIndex;
                        }
                    });
                },
                onLockGps: () => {
                    const locked = this.acquisitionHandle?.lockNow();
                    if (locked && this.session) {
                        this.applyGpsRefinement(locked, false);
                    }
                },
                onRetryGps: () => {
                    if (!this.session) return;
                    this.retryGpsForCurrentPin();
                },
                onOpenInNote: () => {
                    if (!this.session) return;
                    const file = this.session.file;
                    const line = this.session.lineIndex;
                    void this.jumpToNoteLine(file, line);
                },
                onDeletePin: () => {
                    if (!this.session) return;
                    const snapshot = this.session;
                    this.closeAll();
                    this.enqueuePersist(async () => {
                        const removed = await deletePinFromNote(
                            this.app,
                            snapshot.file,
                            snapshot.lineIndex,
                            snapshot.latlng,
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
        if (!this.session) return;
        this.stopAcquisition();
        this.session.source = 'gps';
        this.session.userMovedPin = false;
        this.session.isRefining = true;
        this.renderActivePinSheet();

        this.acquisitionHandle = startLocationAcquisition(
            this.app,
            this.settings,
            {
                targetAccuracyMeters: 12,
                maxWaitMs: 7000,
                warmCacheMaxAgeMs: 0,
                showNotices: false,
                onProgress: (loc, _q, isRefining) => {
                    if (this.session && !this.session.userMovedPin) {
                        this.applyGpsRefinement(loc, isRefining);
                    }
                },
            },
        );
        void this.acquisitionHandle.promise.then((finalLoc) => {
            this.acquisitionHandle = null;
            if (this.session) {
                if (finalLoc && !this.session.userMovedPin) {
                    this.applyGpsRefinement(finalLoc, false);
                } else {
                    this.session.isRefining = false;
                    this.renderActivePinSheet();
                }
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

    public closeAll() {
        this.stopAcquisition();
        this.isCrosshairActive = false;
        this.session = null;
        this.mapContainer.display.thumbPinControl?.updateIcon(false);
        this.mapContainer.display.gpsPinControl?.setBusy(false);
        this.clearOverlays();
        this.unmountSheet();
    }

    private stopAcquisition() {
        if (this.acquisitionHandle) {
            this.acquisitionHandle.cancel();
            this.acquisitionHandle = null;
        }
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

    private async resolveTargetNote(): Promise<{
        file: TFile;
        heading: string | null;
    } | null> {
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

        // Fall back to Obsidian's NoteSelectDialog when no note is open
        return new Promise((resolve) => {
            let resolved = false;
            class PinTargetNoteDialog extends NoteSelectDialog {
                onClose() {
                    super.onClose();
                    if (!resolved) {
                        resolved = true;
                        resolve(null);
                    }
                }
            }
            const dialog = new PinTargetNoteDialog(
                this.app,
                this.plugin,
                this.settings,
                (selection) => {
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
