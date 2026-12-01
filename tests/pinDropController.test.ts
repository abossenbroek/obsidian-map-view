import * as leaflet from 'leaflet';
import { App, TFile } from 'obsidian';
import { FileMarker } from 'src/fileMarker';
import { normalizeLatLng } from 'src/pinListUtils';
import type { RealTimeLocation } from 'src/realTimeLocation';
import { DEFAULT_SETTINGS, type PluginSettings } from 'src/settings';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const {
    mockGetIconFromOptions,
    mockMount,
    mockUnmount,
    mockUpdateState,
    mockStartLocationAcquisition,
    mockNoteDialogState,
} = vi.hoisted(() => ({
    mockGetIconFromOptions: vi.fn((_spec, badges, factory) => {
        if (!Array.isArray(badges) || !factory) {
            throw new TypeError(
                'getIconFromOptions requires (iconSpec, badgeOptions[], iconFactory)',
            );
        }
        return new leaflet.Icon.Default();
    }),
    mockMount: vi.fn(),
    mockUnmount: vi.fn(),
    mockUpdateState: vi.fn(),
    mockStartLocationAcquisition: vi.fn(),
    mockNoteDialogState: {
        autoSelectFile: null as TFile | null,
    },
}));

vi.mock('leaflet', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet')>();
    return {
        ...actual,
        marker: vi.fn((latlng: leaflet.LatLngExpression) => {
            const pos = actual.latLng(latlng);
            const m = {
                on: vi.fn(),
                addTo: vi.fn(() => m),
                removeFrom: vi.fn(() => m),
                setLatLng: vi.fn(),
                getLatLng: vi.fn(() => pos),
            };
            return m;
        }),
        circle: vi.fn(() => {
            const c = {
                addTo: vi.fn(() => c),
                removeFrom: vi.fn(() => c),
                setLatLng: vi.fn(),
                setRadius: vi.fn(),
                setStyle: vi.fn(),
            };
            return c;
        }),
    };
});

vi.mock('src/markerIcons', () => ({
    getIconFromOptions: mockGetIconFromOptions,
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

function makeMockMap() {
    const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
    const layers: unknown[] = [];
    const mockMap = {
        getZoom: vi.fn(() => 16),
        getCenter: vi.fn(() => new leaflet.LatLng(-26.51, 29.18)),
        setView: vi.fn(),
        latLngToContainerPoint: vi.fn(() => leaflet.point(100, 100)),
        containerPointToLatLng: vi.fn(() => new leaflet.LatLng(-26.51, 29.18)),
        distance: vi.fn(() => 14),
        on: vi.fn((ev: string, cb: (...args: unknown[]) => void) => {
            const list = handlers.get(ev) ?? [];
            list.push(cb);
            handlers.set(ev, list);
        }),
        off: vi.fn(),
        addLayer: vi.fn((layer: unknown) => {
            layers.push(layer);
        }),
        removeLayer: vi.fn(),
        hasLayer: vi.fn(() => true),
    };
    return mockMap as unknown as leaflet.Map;
}

describe('PinDropController', () => {
    let app: App;
    let settings: PluginSettings;
    let file: TFile;
    let mapDiv: HTMLDivElement;
    let mapContainer: MapContainer;
    let plugin: MapViewPlugin;
    let lastSheetProps: Record<string, unknown> | null = null;

    beforeEach(() => {
        mockGetIconFromOptions.mockClear();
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
        let fileContent = '- [Stop 1](geo:-26.51,29.18) #vantage Great view';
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

        mapDiv = document.createElement('div');
        // Provide Obsidian's createDiv helper on the DOM element
        (
            mapDiv as unknown as { createDiv: (cls: string) => HTMLDivElement }
        ).createDiv = (cls: string) => {
            const el = document.createElement('div');
            el.className = cls;
            mapDiv.appendChild(el);
            return el;
        };
        document.body.appendChild(mapDiv);

        const mockMap = makeMockMap();

        mapContainer = {
            sourceFile: file,
            sourceHeading: null,
            state: { lock: false },
            viewSettings: { showPinDropControls: true },
            display: {
                map: mockMap,
                mapDiv,
                thumbPinControl: { updateIcon: vi.fn() },
                gpsPinControl: { setBusy: vi.fn() },
            },
        } as unknown as MapContainer;

        plugin = {
            iconFactory: { getIcon: vi.fn() },
            layerCache: null,
            allTags: new Set<string>(['#vantage', '#road']),
        } as unknown as MapViewPlugin;
    });

    afterEach(() => {
        vi.restoreAllMocks();
        mapDiv.remove();
    });

    it('calls getIconFromOptions with all 3 arguments and tolerates null layerCache on thumb drop', async () => {
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        await controller.dropPinAtLatLng(
            new leaflet.LatLng(-26.512, 389.187), // wrapped longitude > 180
            'thumb',
        );

        expect(mockGetIconFromOptions).toHaveBeenCalledTimes(1);
        expect(mockGetIconFromOptions).toHaveBeenCalledWith(
            expect.objectContaining({ icon: 'fa-map-pin' }),
            [],
            plugin.iconFactory,
        );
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
    });

    it('openExistingMarker works at fileLine === 0 and isolates inlineTags from file-level tags', () => {
        const controller = new PinDropController(
            app,
            plugin,
            settings,
            mapContainer,
        );
        const marker = new FileMarker(file, new leaflet.LatLng(-26.51, 29.18));
        marker.fileLine = 0; // line 0 must NOT be treated as falsy
        marker.extraName = 'Stop 1';
        marker.inlineNote = 'Great view';
        marker.inlineTags = ['#vantage'];
        marker.tags = ['#vantage', '#frontmatter-tag', '#other-pin-tag'];

        controller.openExistingMarker(marker);
        expect(controller.hasActiveSession()).toBe(true);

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
        const norm = normalizeLatLng(new leaflet.LatLng(95, 390));
        expect(norm.lat).toBe(90);
        expect(norm.lng).toBeCloseTo(30, 5);
    });

    it('dropPinAtGps succeeds on synchronous warm-cache onProgress without TDZ ReferenceError', async () => {
        const cachedLoc: RealTimeLocation = {
            center: new leaflet.LatLng(-26.5123, 29.1876),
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
        await controller.dropPinAtLatLng(
            new leaflet.LatLng(-26.51, 29.18),
            'thumb',
        );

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
        await controller.dropPinAtLatLng(
            new leaflet.LatLng(-26.51, 29.18),
            'thumb',
        );
        expect(controller.hasActiveSession()).toBe(false);
        expect(app.vault.process).not.toHaveBeenCalled();
        controller.destroy();
    });
});
