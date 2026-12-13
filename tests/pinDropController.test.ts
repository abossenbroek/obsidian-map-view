import { App, TFile } from 'obsidian';
import { MapEngine } from 'src/engine/mapEngine';
import type { GpuPinDropState } from 'src/engine/markerClusterGpuLayer';
import { FileMarker } from 'src/fileMarker';
import { GeoLatLng } from 'src/geo/latLng';
import { normalizeLatLng } from 'src/pinListUtils';
import type { RealTimeLocation } from 'src/realTimeLocation';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';
import { WebGLContextPool } from 'src/vector/webglPool';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    createMockMapLibreFactory,
    type MockMapLibreHarness,
} from './testHelpers';

const {
    mockMount,
    mockUnmount,
    mockUpdateState,
    mockStartLocationAcquisition,
    mockNoteDialogState,
} = vi.hoisted(() => ({
    mockMount: vi.fn(),
    mockUnmount: vi.fn(),
    mockUpdateState: vi.fn(),
    mockStartLocationAcquisition: vi.fn(),
    mockNoteDialogState: {
        autoSelectFile: null as TFile | null,
    },
}));

vi.mock('src/realTimeLocation', async (importOriginal) => {
    const actual =
        await importOriginal<typeof import('src/realTimeLocation')>();
    return {
        ...actual,
        startLocationAcquisition: mockStartLocationAcquisition,
    };
});

vi.mock('svelte', () => ({
    mount: mockMount,
    unmount: mockUnmount,
}));

vi.mock('src/components/PinDropSheet.svelte', () => ({
    default: {},
}));

vi.mock('src/noteSelectDialog', () => ({
    NoteSelectDialog: class {
        private cb: (sel: { file?: TFile }) => void;
        constructor(
            _app: unknown,
            _plugin: unknown,
            _settings: unknown,
            cb: (sel: { file?: TFile }) => void,
        ) {
            this.cb = cb;
        }
        open() {
            // Simulate Obsidian SuggestModal ordering: onClose() fires synchronously BEFORE onChooseSuggestion()!
            this.onClose();
            if (mockNoteDialogState.autoSelectFile) {
                this.cb({ file: mockNoteDialogState.autoSelectFile });
            }
        }
        onClose() {}
    },
}));

import type MapViewPlugin from 'src/main';
import type { MapContainer } from 'src/mapContainer';
import { PinDropController } from 'src/pinDropController';

describe('PinDropController (Pure-WebGL)', () => {
    let app: App;
    let settings: PluginSettings;
    let file: TFile;
    let mapDiv: HTMLDivElement;
    let engine: MapEngine;
    let harness: MockMapLibreHarness;
    let pool: WebGLContextPool;
    let setPinDropStateSpy: ReturnType<
        typeof vi.fn<(state: GpuPinDropState | null) => void>
    >;
    let mapContainer: MapContainer;
    let plugin: MapViewPlugin;
    let lastSheetProps: Record<string, unknown> | null = null;
    let fileContent: string;

    beforeEach(() => {
        mockMount.mockReset();
        mockUnmount.mockReset();
        mockUpdateState.mockReset();
        mockStartLocationAcquisition.mockReset();
        mockNoteDialogState.autoSelectFile = null;
        lastSheetProps = null;

        mockMount.mockImplementation(
            (_comp: unknown, opts: { props: Record<string, unknown> }) => {
                lastSheetProps = opts.props;
                return {
                    updateState: mockUpdateState,
                    flushDraft: vi.fn(),
                };
            },
        );

        app = new App();
        file = new TFile();
        file.path = 'Recon/Drive.md';
        file.name = 'Drive.md';
        file.basename = 'Drive';
        file.extension = 'md';

        // Stub vault.process and fileManager.processFrontMatter
        fileContent = '- [Stop 1](geo:-26.51,29.18) #vantage Great view';
        app.vault.process = vi.fn(
            async (_f: TFile, fn: (data: string) => string) => {
                fileContent = fn(fileContent);
                return fileContent;
            },
        );
        app.vault.read = vi.fn(async () => fileContent);
        app.fileManager = {
            processFrontMatter: vi.fn(async () => {}),
        } as unknown as App['fileManager'];

        settings = {
            ...structuredClone(DEFAULT_SETTINGS),
            supportRealTimeGeolocation: true,
        };

        const attachDomHelpers = (target: HTMLDivElement): HTMLDivElement => {
            (
                target as unknown as {
                    createDiv: (cls: string) => HTMLDivElement;
                    setCssProps: (props: Record<string, string>) => void;
                }
            ).createDiv = (cls: string) => {
                const el = attachDomHelpers(document.createElement('div'));
                el.className = cls;
                target.appendChild(el);
                return el;
            };
            (
                target as unknown as {
                    setCssProps: (props: Record<string, string>) => void;
                }
            ).setCssProps = (props: Record<string, string>) => {
                for (const [k, v] of Object.entries(props)) {
                    target.style.setProperty(k, v);
                }
            };
            return target;
        };

        mapDiv = attachDomHelpers(document.createElement('div'));
        vi.spyOn(mapDiv, 'getBoundingClientRect').mockReturnValue({
            left: 0,
            top: 0,
            right: 800,
            bottom: 600,
            width: 800,
            height: 600,
            x: 0,
            y: 0,
            toJSON: () => ({}),
        });
        document.body.appendChild(mapDiv);

        pool = new WebGLContextPool({ maxActiveContexts: 6 });
        const mockFactory = createMockMapLibreFactory();
        engine = new MapEngine({
            container: mapDiv,
            id: 'pin-drop-test-engine',
            center: new GeoLatLng(-26.51, 29.18),
            zoom: 16,
            pool,
            mapFactory: mockFactory.mapFactory,
        });
        harness = mockFactory.getLatestHarness()!;
        // Use a deterministic pixel projection around (-26.51, 29.18) -> (200, 200)
        harness.instance.project = vi.fn((lnglat: [number, number]) => ({
            x: 200 + (lnglat[0] - 29.18) * 10_000,
            y: 200 - (lnglat[1] - -26.51) * 10_000,
        }));
        harness.instance.unproject = vi.fn((pt: any) => {
            const x = Array.isArray(pt) ? pt[0] : pt.x;
            const y = Array.isArray(pt) ? pt[1] : pt.y;
            return {
                lng: 29.18 + (x - 200) / 10_000,
                lat: -26.51 - (y - 200) / 10_000,
            };
        });

        setPinDropStateSpy = vi.fn<(state: GpuPinDropState | null) => void>();

        mapContainer = {
            sourceFile: file,
            sourceHeading: null,
            state: { lock: false },
            viewSettings: { showPinDropControls: true },
            setPinDropState: setPinDropStateSpy,
            display: {
                engine,
                map: engine,
                mapDiv,
                thumbPinControl: { updateIcon: vi.fn() },
                gpsPinControl: { setBusy: vi.fn() },
            },
        } as unknown as MapContainer;

        plugin = {
            layerCache: null,
            allTags: new Set<string>(['#vantage', '#road']),
        } as unknown as MapViewPlugin;
    });

    afterEach(() => {
        engine.destroy();
        vi.restoreAllMocks();
        mapDiv.remove();
    });

    it('pushes GPU pin-drop state via setPinDropState and tolerates null layerCache on thumb drop', async () => {
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        await controller.dropPinAtLatLng(
            new GeoLatLng(-26.512, 389.187), // wrapped longitude > 180
            'thumb',
        );

        expect(setPinDropStateSpy).toHaveBeenCalled();
        const pushed = setPinDropStateSpy.mock.calls.at(-1)?.[0];
        expect(pushed).not.toBeNull();
        const pushedCoord = GeoLatLng.from(pushed!.location);
        expect(pushedCoord.lat).toBeCloseTo(-26.512, 4);
        expect(pushedCoord.lng).toBeCloseTo(29.187, 3);
        expect(pushed?.icon).toMatchObject({
            shape: 'circle',
            markerColor: '#ef4444',
            icon: 'lucide:map-pin',
        });
        expect(pushed?.accuracyMeters).toBeGreaterThanOrEqual(1);

        expect(controller.hasActiveSession()).toBe(true);
        expect(lastSheetProps).not.toBeNull();
        const initialState = lastSheetProps?.initialState as {
            mode: string;
            lng: number;
        };
        expect(initialState.mode).toBe('pin');
        expect(initialState.lng).toBeCloseTo(29.187, 3);

        controller.destroy();
        expect(controller.hasActiveSession()).toBe(false);
        expect(setPinDropStateSpy).toHaveBeenLastCalledWith(null);
    });

    it('openExistingMarker works at fileLine === 0 and isolates inlineTags from file-level tags', () => {
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        const marker = new FileMarker(file, new GeoLatLng(-26.51, 29.18));
        marker.fileLine = 0; // line 0 must NOT be treated as falsy
        marker.extraName = 'Stop 1';
        marker.inlineNote = 'Great view';
        marker.inlineTags = ['#vantage'];
        marker.tags = ['#vantage', '#frontmatter-tag', '#other-pin-tag'];

        controller.openExistingMarker(marker);
        expect(controller.hasActiveSession()).toBe(true);
        expect(setPinDropStateSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                label: 'Stop 1',
            }),
        );

        const initialState = lastSheetProps?.initialState as {
            mode: string;
            label: string;
            note: string;
            tags: string[];
        };
        expect(initialState.mode).toBe('pin');
        expect(initialState.label).toBe('Stop 1');
        expect(initialState.note).toBe('Great view');
        expect(initialState.tags).toEqual(['#vantage']);

        controller.destroy();
    });

    it('normalizes out-of-range latitudes and wrapped longitudes safely', () => {
        const norm = normalizeLatLng(new GeoLatLng(95, 390));
        expect(norm.lat).toBe(90);
        expect(norm.lng).toBeCloseTo(30, 5);
    });

    it('dropPinAtGps succeeds on synchronous warm-cache onProgress without TDZ ReferenceError', async () => {
        const cachedLoc: RealTimeLocation = {
            center: new GeoLatLng(-26.5123, 29.1876),
            accuracy: 6,
            direction: null,
            timestamp: Date.now(),
            altitude: 1640,
            altitudeAccuracy: 4,
            speed: 0,
        };
        mockStartLocationAcquisition.mockImplementation(
            (
                _app: unknown,
                _settings: unknown,
                opts: {
                    onProgress?: (
                        loc: typeof cachedLoc,
                        q: string,
                        ref: boolean,
                    ) => void;
                },
            ) => {
                // Synchronous warm-cache callback before return (regression test for H1 TDZ crash)
                opts.onProgress?.(cachedLoc, 'high', false);
                return {
                    promise: Promise.resolve(cachedLoc),
                    lockNow: () => cachedLoc,
                    cancel: () => {},
                };
            },
        );

        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        await controller.dropPinAtGps();
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(controller.hasActiveSession()).toBe(true);
        expect(
            mapContainer.display.gpsPinControl?.setBusy,
        ).toHaveBeenLastCalledWith(false);
        expect(app.vault.process).toHaveBeenCalled();
        const pushed = setPinDropStateSpy.mock.calls.at(-1)?.[0];
        expect(pushed).not.toBeNull();
        expect(GeoLatLng.from(pushed!.location).lat).toBeCloseTo(-26.5123, 4);
        expect(pushed?.accuracyMeters).toBe(6);

        controller.destroy();
    });

    it('resolves target note from NoteSelectDialog even when onClose runs before onChooseSuggestion', async () => {
        // Clear sourceFile and active views so NoteSelectDialog path runs
        mapContainer.sourceFile = null;
        app.workspace.getActiveViewOfType = vi.fn(() => null);
        app.workspace.getActiveFile = vi.fn(() => null);
        mockNoteDialogState.autoSelectFile = file;

        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        await controller.dropPinAtLatLng(new GeoLatLng(-26.51, 29.18), 'thumb');

        expect(controller.hasActiveSession()).toBe(true);
        const initialState = lastSheetProps?.initialState as {
            targetNoteName: string;
        };
        expect(initialState.targetNoteName).toBe('Drive');

        controller.destroy();
    });

    it('blocks pin drops when map is locked', async () => {
        mapContainer.state.lock = true;
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        await controller.dropPinAtLatLng(new GeoLatLng(-26.51, 29.18), 'thumb');
        expect(controller.hasActiveSession()).toBe(false);
        expect(app.vault.process).not.toHaveBeenCalled();
        expect(setPinDropStateSpy).not.toHaveBeenCalled();
        controller.destroy();
    });

    it('updates GPU crosshair ring on map move and drags active GPU pin via pointer events', async () => {
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        controller.attachToMap();

        // Enter crosshair mode -> syncs GPU crosshair ring and refreshes on map move
        await controller.toggleCrosshairMode();
        expect(controller.hasActiveSession()).toBe(true);
        expect(setPinDropStateSpy).toHaveBeenCalledWith(
            expect.objectContaining({
                icon: expect.objectContaining({ shape: 'simple-circle' }),
                color: '#2563eb',
            }),
        );

        const callsBeforeMove = setPinDropStateSpy.mock.calls.length;
        harness.emit('move');
        expect(setPinDropStateSpy.mock.calls.length).toBeGreaterThan(
            callsBeforeMove,
        );

        // Exit crosshair mode and drop a pin at (-26.51, 29.18) -> projected at (200, 200)
        await controller.toggleCrosshairMode();
        await controller.dropPinAtLatLng(new GeoLatLng(-26.51, 29.18), 'thumb');

        // Pointer drag on mapDiv hitting the active GPU pin at (200, 190) -> moves to (250, 160)
        const downEv = new Event('pointerdown', {
            bubbles: true,
            cancelable: true,
        }) as PointerEvent;
        Object.defineProperties(downEv, {
            pointerId: { value: 7 },
            pointerType: { value: 'mouse' },
            button: { value: 0 },
            clientX: { value: 200 },
            clientY: { value: 190 },
        });
        mapDiv.dispatchEvent(downEv);
        expect(harness.handlers.dragPan.disable).toHaveBeenCalled();

        const moveEv = new Event('pointermove', {
            bubbles: true,
            cancelable: true,
        }) as PointerEvent;
        Object.defineProperties(moveEv, {
            pointerId: { value: 7 },
            pointerType: { value: 'mouse' },
            clientX: { value: 250 },
            clientY: { value: 160 },
        });
        mapDiv.dispatchEvent(moveEv);

        const afterDragState = setPinDropStateSpy.mock.calls.at(-1)?.[0];
        expect(afterDragState).not.toBeNull();
        const draggedCoord = GeoLatLng.from(afterDragState!.location);
        expect(draggedCoord.lng).toBeCloseTo(29.185, 3);
        expect(draggedCoord.lat).toBeCloseTo(-26.507, 3);

        const upEv = new Event('pointerup', {
            bubbles: true,
            cancelable: true,
        }) as PointerEvent;
        Object.defineProperties(upEv, {
            pointerId: { value: 7 },
            pointerType: { value: 'mouse' },
            clientX: { value: 250 },
            clientY: { value: 160 },
        });
        mapDiv.dispatchEvent(upEv);
        expect(harness.handlers.dragPan.enable).toHaveBeenCalled();

        controller.destroy();
    });

    it('P0-4 & P2-5c: handles foreign-realm chrome targets and clears popout longPressTimer on owning window', async () => {
        const popoutClearTimeout = vi.fn();
        const popoutSetTimeout = vi.fn(() => 4242);
        const popoutWin = {
            setTimeout: popoutSetTimeout,
            clearTimeout: popoutClearTimeout,
        };
        const popoutDoc = {
            defaultView: popoutWin,
        };
        Object.defineProperty(mapDiv, 'ownerDocument', {
            value: popoutDoc,
            configurable: true,
        });

        mapContainer.state = { lock: false, listMode: true } as any;
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        controller.attachToMap();

        // 1. Foreign-realm element target inside interactive HUD chrome must NOT start long-press timer
        const foreignChromeTarget = Object.assign(Object.create(null), {
            closest: vi.fn((selector: string) =>
                selector.includes('.mv-pin-drop-sheet') ? {} : null,
            ),
        });
        expect(foreignChromeTarget instanceof Element).toBe(false);

        const chromeTouch = new Event('touchstart', {
            bubbles: true,
            cancelable: true,
        }) as unknown as TouchEvent;
        Object.defineProperties(chromeTouch, {
            touches: { value: [{ clientX: 100, clientY: 100 }] },
            target: { value: foreignChromeTarget },
        });
        // Dispatch via handler lookup by invoking touchstart on mapDiv with custom target override
        (
            controller as unknown as {
                boundTouchStart: (ev: TouchEvent) => void;
            }
        ).boundTouchStart(chromeTouch);
        expect(popoutSetTimeout).not.toHaveBeenCalled();

        // 2. Non-chrome touchstart starts timer on popoutWin, and destroy() clears it on popoutWin
        // even after mapDiv's ownerDocument changes/detaches
        const foreignMapTarget = Object.assign(Object.create(null), {
            closest: vi.fn(() => null),
        });
        const mapTouch = new Event('touchstart', {
            bubbles: true,
            cancelable: true,
        }) as unknown as TouchEvent;
        Object.defineProperties(mapTouch, {
            touches: { value: [{ clientX: 150, clientY: 160 }] },
            target: { value: foreignMapTarget },
        });
        (
            controller as unknown as {
                boundTouchStart: (ev: TouchEvent) => void;
            }
        ).boundTouchStart(mapTouch);
        expect(popoutSetTimeout).toHaveBeenCalledTimes(1);

        // Detach mapDiv back to main document before destroy()
        Object.defineProperty(mapDiv, 'ownerDocument', {
            value: document,
            configurable: true,
        });

        controller.destroy();
        expect(popoutClearTimeout).toHaveBeenCalledWith(4242);
    });
});
