import type { Map as MapLibreMap } from 'maplibre-gl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { TileSource } from 'src/settings';

const mockObsidianState = vi.hoisted(() => ({
    isMobile: false,
    setIconCalls: [] as Array<{ el: HTMLElement; icon: string }>,
}));

vi.mock('obsidian', async (importOriginal) => {
    const actual = await importOriginal<typeof import('obsidian')>();
    return {
        ...actual,
        Platform: {
            ...actual.Platform,
            get isMobile() {
                return mockObsidianState.isMobile;
            },
        },
        setIcon: vi.fn((el: HTMLElement, iconName: string) => {
            mockObsidianState.setIconCalls.push({ el, icon: iconName });
            const doc = el.ownerDocument ?? document;
            const svg = doc.createElementNS(
                'http://www.w3.org/2000/svg',
                'svg',
            );
            svg.setAttribute('data-lucide', iconName);
            el.appendChild(svg);
        }),
    };
});

import {
    classifyBasemapSource,
    computeScaleBarSpec,
    computeScaleBarWidth,
    MvBasemapQuickSwitcherControl,
    MvFullscreenControl,
    MvLocateControl,
    MvScaleBarControl,
    MvSvelteHostControl,
    MvZoomCompassControl,
} from 'src/engine/mapHudControls';

interface MockMapState {
    zoom: number;
    minZoom: number;
    maxZoom: number;
    bearing: number;
    pitch: number;
    center: { lng: number; lat: number };
}

interface MockMapHarness {
    map: MapLibreMap;
    container: HTMLDivElement;
    state: MockMapState;
    emit: (event: string) => void;
    listenerCount: (event: string) => number;
    zoomIn: ReturnType<typeof vi.fn>;
    zoomOut: ReturnType<typeof vi.fn>;
    easeTo: ReturnType<typeof vi.fn>;
    jumpTo: ReturnType<typeof vi.fn>;
    resetNorthPitch: ReturnType<typeof vi.fn>;
    on: ReturnType<typeof vi.fn>;
    off: ReturnType<typeof vi.fn>;
}

function createMockMap(
    initial?: Partial<MockMapState> & { doc?: Document },
): MockMapHarness {
    const doc = initial?.doc ?? document;
    const container = doc.createElement('div');
    doc.body.appendChild(container);

    const state: MockMapState = {
        zoom: initial?.zoom ?? 14,
        minZoom: initial?.minZoom ?? 0,
        maxZoom: initial?.maxZoom ?? 20,
        bearing: initial?.bearing ?? 0,
        pitch: initial?.pitch ?? 0,
        center: initial?.center ?? { lng: 29.205, lat: -26.516 }, // Secunda, Highveld
    };

    const listeners = new Map<string, Set<() => void>>();

    const on = vi.fn((event: string, fn: () => void) => {
        let set = listeners.get(event);
        if (!set) {
            set = new Set();
            listeners.set(event, set);
        }
        set.add(fn);
    });

    const off = vi.fn((event: string, fn: () => void) => {
        listeners.get(event)?.delete(fn);
    });

    const emit = (event: string) => {
        for (const fn of [...(listeners.get(event) ?? [])]) {
            fn();
        }
    };

    const zoomIn = vi.fn(() => {
        state.zoom = Math.min(state.maxZoom, state.zoom + 1);
        emit('zoom');
    });

    const zoomOut = vi.fn(() => {
        state.zoom = Math.max(state.minZoom, state.zoom - 1);
        emit('zoom');
    });

    const easeTo = vi.fn((opts: { bearing?: number; pitch?: number }) => {
        if (typeof opts.bearing === 'number') state.bearing = opts.bearing;
        if (typeof opts.pitch === 'number') state.pitch = opts.pitch;
        emit('rotate');
        emit('pitch');
    });

    const jumpTo = vi.fn((opts: { bearing?: number; pitch?: number }) => {
        if (typeof opts.bearing === 'number') state.bearing = opts.bearing;
        if (typeof opts.pitch === 'number') state.pitch = opts.pitch;
        emit('rotate');
        emit('pitch');
    });

    const resetNorthPitch = vi.fn(() => {
        state.bearing = 0;
        state.pitch = 0;
        emit('rotate');
        emit('pitch');
    });

    const map = {
        getContainer: () => container,
        getZoom: () => state.zoom,
        getMinZoom: () => state.minZoom,
        getMaxZoom: () => state.maxZoom,
        getBearing: () => state.bearing,
        getPitch: () => state.pitch,
        getCenter: () => state.center,
        zoomIn,
        zoomOut,
        easeTo,
        jumpTo,
        resetNorthPitch,
        on,
        off,
    } as unknown as MapLibreMap;

    return {
        map,
        container,
        state,
        emit,
        listenerCount: (event: string) => listeners.get(event)?.size ?? 0,
        zoomIn,
        zoomOut,
        easeTo,
        jumpTo,
        resetNorthPitch,
        on,
        off,
    };
}

const SAMPLE_SOURCES: TileSource[] = [
    {
        name: 'OpenStreetMap',
        type: 'raster',
        styleCategory: 'light',
        urlLight: 'https://tile.openstreetmap.org/{z}/{x}/{y}.png',
        maxZoom: 19,
    },
    {
        name: 'OpenTopoMap',
        type: 'raster',
        styleCategory: 'topo',
        urlLight: 'https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png',
        maxZoom: 17,
    },
    {
        name: 'Highveld Offline PMTiles',
        type: 'pmtiles',
        styleCategory: 'light',
        urlLight: 'Maps/highveld.pmtiles',
        vectorFlavor: 'light',
        offlineOnly: true,
        maxZoom: 16,
    },
    {
        name: 'OpenFreeMap Bright (Vector Light)',
        type: 'vector-style',
        styleCategory: 'light',
        urlLight: 'https://tiles.openfreemap.org/styles/bright',
        maxZoom: 19,
    },
    {
        name: 'Satellite Pure (Esri)',
        type: 'raster',
        styleCategory: 'satellite',
        urlLight:
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        maxZoom: 19,
    },
    {
        name: 'Satellite Imagery (Esri + FOSS Labels)',
        type: 'raster',
        styleCategory: 'satellite',
        urlLight:
            'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        hybridLabelStyleUrl: 'https://tiles.openfreemap.org/styles/bright',
        maxZoom: 19,
    },
];

describe('MvZoomCompassControl', () => {
    beforeEach(() => {
        mockObsidianState.isMobile = false;
        mockObsidianState.setIconCalls = [];
        document.body.replaceChildren();
    });

    it('invokes zoomIn and zoomOut with animation duration and respects skipAnimations', () => {
        const harness = createMockMap({ zoom: 12 });
        const onZoomIn = vi.fn();
        const onZoomOut = vi.fn();
        const ctrl = new MvZoomCompassControl({
            animationDurationMs: 240,
            onZoomIn,
            onZoomOut,
        });

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const zoomInBtn =
            el.querySelector<HTMLButtonElement>('.mv-hud-zoom-in');
        const zoomOutBtn =
            el.querySelector<HTMLButtonElement>('.mv-hud-zoom-out');
        expect(zoomInBtn?.type).toBe('button');
        expect(zoomOutBtn?.type).toBe('button');
        expect(zoomInBtn?.getAttribute('aria-label')).toBe('Zoom in');
        expect(zoomOutBtn?.getAttribute('aria-label')).toBe('Zoom out');
        expect(zoomInBtn?.dataset.mvIcon).toBe('plus');
        expect(zoomOutBtn?.dataset.mvIcon).toBe('minus');

        zoomInBtn?.click();
        expect(harness.zoomIn).toHaveBeenCalledWith({ duration: 240 });
        expect(onZoomIn).toHaveBeenCalledTimes(1);

        zoomOutBtn?.click();
        expect(harness.zoomOut).toHaveBeenCalledWith({ duration: 240 });
        expect(onZoomOut).toHaveBeenCalledTimes(1);

        ctrl.onRemove(harness.map);

        // With skipAnimations: true, duration should be 0
        const instantCtrl = new MvZoomCompassControl({ skipAnimations: true });
        const instantEl = instantCtrl.onAdd(harness.map);
        instantEl.querySelector<HTMLButtonElement>('.mv-hud-zoom-in')?.click();
        expect(harness.zoomIn).toHaveBeenLastCalledWith({ duration: 0 });
        instantCtrl.onRemove(harness.map);
    });

    it('rotates compass needle live on rotate/pitch, toggles data-rotated, and resets north+pitch', () => {
        const harness = createMockMap({ bearing: 0, pitch: 0 });
        const onResetNorthPitch = vi.fn();
        const ctrl = new MvZoomCompassControl({ onResetNorthPitch });
        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const compassBtn =
            el.querySelector<HTMLButtonElement>('.mv-hud-compass');
        const needle = el.querySelector<HTMLElement>('.mv-hud-compass-needle');
        expect(compassBtn).not.toBeNull();
        expect(needle).not.toBeNull();

        // Initially north-up and flat
        expect(compassBtn?.dataset.rotated).toBe('false');
        expect(compassBtn?.classList.contains('is-active')).toBe(false);
        expect(needle?.style.transform).toBe('rotate(0deg)');

        // Rotate map clockwise 37 degrees -> needle rotates -37deg
        harness.state.bearing = 37;
        harness.emit('rotate');
        expect(compassBtn?.dataset.rotated).toBe('true');
        expect(compassBtn?.classList.contains('is-active')).toBe(true);
        expect(needle?.style.transform).toBe('rotate(-37deg)');

        // Pitch only (bearing back to 0, pitch = 45) -> still data-rotated="true"
        harness.state.bearing = 0;
        harness.state.pitch = 45;
        harness.emit('pitch');
        expect(compassBtn?.dataset.rotated).toBe('true');
        expect(needle?.style.transform).toBe('rotate(0deg)');

        // Clicking compass eases back to bearing: 0, pitch: 0
        compassBtn?.click();
        expect(harness.easeTo).toHaveBeenCalledWith({
            bearing: 0,
            pitch: 0,
            duration: 260,
        });
        expect(onResetNorthPitch).toHaveBeenCalledTimes(1);
        expect(compassBtn?.dataset.rotated).toBe('false');
        expect(compassBtn?.classList.contains('is-active')).toBe(false);

        ctrl.onRemove(harness.map);
    });

    it('toggles 2D <-> 3D pitch cleanly and respects skipAnimations', () => {
        const harness = createMockMap({ pitch: 0 });
        const onPitchToggle = vi.fn();
        const ctrl = new MvZoomCompassControl({
            tiltPitchDeg: 45,
            onPitchToggle,
        });
        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const pitchBtn = el.querySelector<HTMLButtonElement>(
            '.mv-hud-pitch-toggle',
        );
        expect(pitchBtn?.textContent).toBe('2D');
        expect(pitchBtn?.dataset.mode).toBe('2d');
        expect(pitchBtn?.getAttribute('aria-pressed')).toBe('false');

        // 2D -> 3D (45 deg)
        pitchBtn?.click();
        expect(harness.easeTo).toHaveBeenCalledWith({
            pitch: 45,
            duration: 260,
        });
        expect(onPitchToggle).toHaveBeenLastCalledWith(45);
        expect(pitchBtn?.textContent).toBe('3D');
        expect(pitchBtn?.dataset.mode).toBe('3d');
        expect(pitchBtn?.getAttribute('aria-pressed')).toBe('true');

        // 3D -> 2D (0 deg)
        pitchBtn?.click();
        expect(harness.easeTo).toHaveBeenLastCalledWith({
            pitch: 0,
            duration: 260,
        });
        expect(onPitchToggle).toHaveBeenLastCalledWith(0);
        expect(pitchBtn?.textContent).toBe('2D');
        expect(pitchBtn?.dataset.mode).toBe('2d');
        expect(pitchBtn?.getAttribute('aria-pressed')).toBe('false');

        ctrl.onRemove(harness.map);

        // When skipAnimations: true, jumpTo is used instead of easeTo
        const instantCtrl = new MvZoomCompassControl({ skipAnimations: true });
        const instantEl = instantCtrl.onAdd(harness.map);
        instantEl
            .querySelector<HTMLButtonElement>('.mv-hud-pitch-toggle')
            ?.click();
        expect(harness.jumpTo).toHaveBeenCalledWith({ pitch: 45 });
        instantCtrl.onRemove(harness.map);
    });

    it('applies is-mobile touch-target classes and removes all map listeners on onRemove()', () => {
        mockObsidianState.isMobile = true;
        const harness = createMockMap({ zoom: 14 });
        const ctrl = new MvZoomCompassControl();
        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        expect(el.classList.contains('is-mobile')).toBe(true);
        const buttons = Array.from(el.querySelectorAll('button'));
        expect(buttons.length).toBe(4);
        for (const btn of buttons) {
            expect(btn.classList.contains('is-mobile')).toBe(true);
        }

        expect(harness.listenerCount('rotate')).toBe(1);
        expect(harness.listenerCount('pitch')).toBe(1);
        expect(harness.listenerCount('zoom')).toBe(1);

        ctrl.onRemove(harness.map);

        expect(harness.listenerCount('rotate')).toBe(0);
        expect(harness.listenerCount('pitch')).toBe(0);
        expect(harness.listenerCount('zoom')).toBe(0);
        expect(el.isConnected).toBe(false);
    });

    it('uses ownerDocument from popout windows rather than global document', () => {
        const popoutDoc =
            document.implementation.createHTMLDocument('Obsidian Popout');
        const harness = createMockMap({ doc: popoutDoc });
        const ctrl = new MvZoomCompassControl();
        const el = ctrl.onAdd(harness.map);

        expect(el.ownerDocument).toBe(popoutDoc);
        expect(el.querySelector('.mv-hud-compass-svg')?.ownerDocument).toBe(
            popoutDoc,
        );

        ctrl.onRemove(harness.map);
    });

    it('disables zoom buttons at min/max zoom bounds and honors prefers-reduced-motion', () => {
        const harness = createMockMap({ zoom: 20, minZoom: 2, maxZoom: 20 });
        const origMatchMedia = window.matchMedia;
        Object.defineProperty(window, 'matchMedia', {
            configurable: true,
            value: vi.fn((query: string) => ({
                matches: query === '(prefers-reduced-motion: reduce)',
            })),
        });

        try {
            const ctrl = new MvZoomCompassControl();
            const el = ctrl.onAdd(harness.map);

            const zoomInBtn =
                el.querySelector<HTMLButtonElement>('.mv-hud-zoom-in');
            const zoomOutBtn =
                el.querySelector<HTMLButtonElement>('.mv-hud-zoom-out');
            const compassBtn =
                el.querySelector<HTMLButtonElement>('.mv-hud-compass');

            expect(zoomInBtn?.disabled).toBe(true);
            expect(zoomInBtn?.getAttribute('aria-disabled')).toBe('true');
            expect(zoomOutBtn?.disabled).toBe(false);

            // Reduced motion triggers instant jumpTo rather than animated easeTo
            harness.state.bearing = 42;
            harness.emit('rotate');
            compassBtn?.click();
            expect(harness.jumpTo).toHaveBeenCalledWith({
                bearing: 0,
                pitch: 0,
            });

            // Drop to minZoom -> zoomOut disabled
            harness.state.zoom = 2;
            harness.emit('zoom');
            expect(zoomOutBtn?.disabled).toBe(true);
            expect(zoomInBtn?.disabled).toBe(false);

            ctrl.onRemove(harness.map);
        } finally {
            Object.defineProperty(window, 'matchMedia', {
                configurable: true,
                value: origMatchMedia,
            });
        }
    });
});

describe('MvFullscreenControl', () => {
    afterEach(() => {
        document.body.replaceChildren();
        vi.restoreAllMocks();
    });

    function createFullscreenDoc(supported: boolean) {
        const doc = document.implementation.createHTMLDocument('FS Test');
        let currentFsEl: Element | null = null;

        Object.defineProperty(doc, 'fullscreenEnabled', {
            configurable: true,
            get: () => supported,
        });
        Object.defineProperty(doc, 'fullscreenElement', {
            configurable: true,
            get: () => currentFsEl,
        });
        const exitFullscreen = vi.fn(() => {
            currentFsEl = null;
            doc.dispatchEvent(new Event('fullscreenchange'));
            return Promise.resolve();
        });
        (
            doc as unknown as { exitFullscreen: () => Promise<void> }
        ).exitFullscreen = exitFullscreen;

        return {
            doc,
            exitFullscreen,
            setFullscreenElement(el: Element | null) {
                currentFsEl = el;
            },
        };
    }

    it('toggles fullscreen enter/exit state, swaps maximize-2/minimize-2 icons, and cleans up on onRemove()', () => {
        const fsDoc = createFullscreenDoc(true);
        const harness = createMockMap({ doc: fsDoc.doc });
        const requestFullscreen = vi.fn(() => {
            fsDoc.setFullscreenElement(harness.container);
            fsDoc.doc.dispatchEvent(new Event('fullscreenchange'));
            return Promise.resolve();
        });
        (
            harness.container as unknown as {
                requestFullscreen: () => Promise<void>;
            }
        ).requestFullscreen = requestFullscreen;

        const onFullscreenChange = vi.fn();
        const ctrl = new MvFullscreenControl({ onFullscreenChange });
        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        expect(ctrl.isSupported()).toBe(true);
        expect(el.classList.contains('mv-hidden')).toBe(false);

        const btn = el.querySelector<HTMLButtonElement>(
            '.mv-hud-fullscreen-btn',
        );
        expect(btn?.dataset.mvIcon).toBe('maximize-2');
        expect(btn?.dataset.fullscreen).toBe('false');
        expect(btn?.getAttribute('aria-pressed')).toBe('false');

        // Enter fullscreen
        btn?.click();
        expect(requestFullscreen).toHaveBeenCalledTimes(1);
        expect(ctrl.isFullscreen()).toBe(true);
        expect(btn?.dataset.mvIcon).toBe('minimize-2');
        expect(btn?.dataset.fullscreen).toBe('true');
        expect(btn?.getAttribute('aria-pressed')).toBe('true');
        expect(onFullscreenChange).toHaveBeenLastCalledWith(true);

        // Exit fullscreen
        btn?.click();
        expect(fsDoc.exitFullscreen).toHaveBeenCalledTimes(1);
        expect(ctrl.isFullscreen()).toBe(false);
        expect(btn?.dataset.mvIcon).toBe('maximize-2');
        expect(btn?.dataset.fullscreen).toBe('false');
        expect(onFullscreenChange).toHaveBeenLastCalledWith(false);

        // Remove control and verify document listener is detached
        ctrl.onRemove(harness.map);
        expect(el.isConnected).toBe(false);

        fsDoc.setFullscreenElement(harness.container);
        fsDoc.doc.dispatchEvent(new Event('fullscreenchange'));
        expect(onFullscreenChange).toHaveBeenCalledTimes(2);
    });

    it('auto-hides gracefully when document.fullscreenEnabled is false (e.g. iOS Safari)', () => {
        const fsDoc = createFullscreenDoc(false);
        const harness = createMockMap({ doc: fsDoc.doc });
        const ctrl = new MvFullscreenControl();
        const el = ctrl.onAdd(harness.map);

        expect(ctrl.isSupported()).toBe(false);
        expect(el.classList.contains('mv-hidden')).toBe(true);
        expect(el.dataset.supported).toBe('false');
        expect(el.getAttribute('aria-hidden')).toBe('true');
        expect(el.querySelector('button')).toBeNull();

        ctrl.onRemove(harness.map);
    });

    it('supports webkit fullscreen fallback APIs when standard fullscreen is absent', () => {
        const doc = document.implementation.createHTMLDocument('Webkit FS');
        let wkFsEl: Element | null = null;

        Object.defineProperty(doc, 'fullscreenEnabled', {
            configurable: true,
            get: () => false,
        });
        Object.defineProperty(doc, 'webkitFullscreenEnabled', {
            configurable: true,
            get: () => true,
        });
        Object.defineProperty(doc, 'webkitFullscreenElement', {
            configurable: true,
            get: () => wkFsEl,
        });
        const webkitExitFullscreen = vi.fn(() => {
            wkFsEl = null;
            doc.dispatchEvent(new Event('webkitfullscreenchange'));
        });
        (doc as any).webkitExitFullscreen = webkitExitFullscreen;

        const harness = createMockMap({ doc });
        const webkitRequestFullscreen = vi.fn(() => {
            wkFsEl = harness.container;
            doc.dispatchEvent(new Event('webkitfullscreenchange'));
        });
        (harness.container as any).webkitRequestFullscreen =
            webkitRequestFullscreen;

        const ctrl = new MvFullscreenControl();
        const el = ctrl.onAdd(harness.map);
        const btn = el.querySelector<HTMLButtonElement>(
            '.mv-hud-fullscreen-btn',
        );

        expect(ctrl.isSupported()).toBe(true);
        btn?.click();
        expect(webkitRequestFullscreen).toHaveBeenCalledTimes(1);
        expect(ctrl.isFullscreen()).toBe(true);

        btn?.click();
        expect(webkitExitFullscreen).toHaveBeenCalledTimes(1);
        expect(ctrl.isFullscreen()).toBe(false);

        ctrl.onRemove(harness.map);
    });
});

describe('MvBasemapQuickSwitcherControl', () => {
    beforeEach(() => {
        document.body.replaceChildren();
    });

    it('classifies Raster, PMTiles, Vector, Satellite, and Hybrid basemap sources accurately', () => {
        expect(classifyBasemapSource(SAMPLE_SOURCES[0]).kind).toBe('raster');
        expect(classifyBasemapSource(SAMPLE_SOURCES[2]).kind).toBe('pmtiles');
        expect(classifyBasemapSource(SAMPLE_SOURCES[3]).kind).toBe('vector');
        expect(classifyBasemapSource(SAMPLE_SOURCES[4]).kind).toBe('satellite');
        expect(classifyBasemapSource(SAMPLE_SOURCES[5]).kind).toBe('hybrid');
        expect(classifyBasemapSource(SAMPLE_SOURCES[5]).isHybrid).toBe(true);

        // P2-8: Explicit type: 'hybrid' with local PMTiles (no remote hybridLabelStyleUrl) MUST classify as hybrid
        const localHybrid = classifyBasemapSource({
            name: 'Satellite + Local PMTiles',
            type: 'hybrid',
            styleCategory: 'satellite',
            urlLight:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        });
        expect(localHybrid.kind).toBe('hybrid');
        expect(localHybrid.isHybrid).toBe(true);
        expect(localHybrid.badge).toBe('Hybrid');
        expect(localHybrid.icon).toBe('layers');
    });

    it('lists all configured basemap sources, fires onSelectSource, and updates hybrid opacity live', () => {
        const harness = createMockMap();
        const onSelectSource = vi.fn();
        const onHybridOpacityChange = vi.fn();

        const ctrl = new MvBasemapQuickSwitcherControl({
            sources: SAMPLE_SOURCES,
            activeIndex: 0,
            hybridOverlayOpacity: 0.85,
            onSelectSource,
            onHybridOpacityChange,
        });

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const trigger = el.querySelector<HTMLButtonElement>(
            '.mv-hud-basemap-trigger',
        );
        const popover = el.querySelector<HTMLDivElement>(
            '.mv-hud-basemap-popover',
        );
        const hybridSection = el.querySelector<HTMLDivElement>(
            '.mv-hud-hybrid-opacity',
        );
        const slider = el.querySelector<HTMLInputElement>(
            '.mv-hud-hybrid-opacity-slider',
        );
        const opacityReadout = el.querySelector<HTMLSpanElement>(
            '.mv-hud-hybrid-opacity-value',
        );

        expect(ctrl.isOpen()).toBe(false);
        expect(popover?.classList.contains('mv-hidden')).toBe(true);
        expect(
            el.querySelector('.mv-hud-basemap-current-name')?.textContent,
        ).toBe('OpenStreetMap');

        // Open popover
        trigger?.click();
        expect(ctrl.isOpen()).toBe(true);
        expect(popover?.classList.contains('mv-hidden')).toBe(false);
        expect(trigger?.getAttribute('aria-expanded')).toBe('true');

        // All 6 sources rendered with exact kinds
        const items = el.querySelectorAll<HTMLButtonElement>(
            '.mv-hud-basemap-item',
        );
        expect(items.length).toBe(SAMPLE_SOURCES.length);
        expect(items[0].dataset.basemapKind).toBe('raster');
        expect(items[2].dataset.basemapKind).toBe('pmtiles');
        expect(items[3].dataset.basemapKind).toBe('vector');
        expect(items[4].dataset.basemapKind).toBe('satellite');
        expect(items[5].dataset.basemapKind).toBe('hybrid');

        // Hybrid slider hidden while non-hybrid raster is active
        expect(hybridSection?.classList.contains('mv-hidden')).toBe(true);

        // Select Vector source (index 3)
        items[3].click();
        expect(onSelectSource).toHaveBeenCalledWith(3, SAMPLE_SOURCES[3]);
        expect(items[3].getAttribute('aria-checked')).toBe('true');
        expect(items[0].getAttribute('aria-checked')).toBe('false');
        expect(hybridSection?.classList.contains('mv-hidden')).toBe(true);

        // Select Hybrid Satellite+Vector source (index 5) -> slider becomes visible
        items[5].click();
        expect(onSelectSource).toHaveBeenCalledWith(5, SAMPLE_SOURCES[5]);
        expect(hybridSection?.classList.contains('mv-hidden')).toBe(false);
        expect(opacityReadout?.textContent).toBe('85%');

        // Adjust live opacity slider -> fires callback without flicker
        if (slider) {
            slider.value = '0.45';
            slider.dispatchEvent(new Event('input', { bubbles: true }));
        }
        expect(onHybridOpacityChange).toHaveBeenCalledWith(0.45);
        expect(opacityReadout?.textContent).toBe('45%');

        ctrl.onRemove(harness.map);
    });

    it('closes popover on Escape key and on outside click, and cleans up document listeners', () => {
        const harness = createMockMap();
        const ctrl = new MvBasemapQuickSwitcherControl({
            sources: SAMPLE_SOURCES,
            onSelectSource: vi.fn(),
        });

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const outsideEl = document.createElement('div');
        document.body.appendChild(outsideEl);

        // Open and dismiss with Escape (P2-6: capture-phase intercepts Escape before container draw/interaction listeners)
        const containerEscapeSpy = vi.fn();
        harness.container.addEventListener('keydown', containerEscapeSpy);
        ctrl.open();
        expect(ctrl.isOpen()).toBe(true);
        const escEv = new KeyboardEvent('keydown', {
            key: 'Escape',
            bubbles: true,
            cancelable: true,
        });
        harness.container.dispatchEvent(escEv);
        expect(ctrl.isOpen()).toBe(false);
        expect(escEv.defaultPrevented).toBe(true);
        expect(containerEscapeSpy).not.toHaveBeenCalled();

        // Once closed, Escape propagates normally to container listeners
        harness.container.dispatchEvent(
            new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
        );
        expect(containerEscapeSpy).toHaveBeenCalledTimes(1);
        harness.container.removeEventListener('keydown', containerEscapeSpy);

        // Open and dismiss by clicking outside the control
        ctrl.open();
        expect(ctrl.isOpen()).toBe(true);
        outsideEl.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        expect(ctrl.isOpen()).toBe(false);

        // Clicking inside does NOT dismiss
        ctrl.open();
        el.querySelector('.mv-hud-basemap-popover')?.dispatchEvent(
            new MouseEvent('mousedown', { bubbles: true }),
        );
        expect(ctrl.isOpen()).toBe(true);

        ctrl.onRemove(harness.map);
        expect(ctrl.isOpen()).toBe(false);
    });

    it('supports imperative setSources, setActiveIndex, setHybridOpacity, and closeOnSelect', () => {
        const harness = createMockMap();
        const onSelectSource = vi.fn();
        const ctrl = new MvBasemapQuickSwitcherControl({
            sources: SAMPLE_SOURCES.slice(0, 2),
            activeIndex: 0,
            closeOnSelect: true,
            onSelectSource,
        });

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        ctrl.setSources(SAMPLE_SOURCES, 5);
        expect(el.querySelectorAll('.mv-hud-basemap-item').length).toBe(
            SAMPLE_SOURCES.length,
        );
        expect(
            el.querySelector('.mv-hud-basemap-current-name')?.textContent,
        ).toBe('Satellite Imagery (Esri + FOSS Labels)');

        ctrl.setHybridOpacity(0.6);
        expect(
            el.querySelector('.mv-hud-hybrid-opacity-value')?.textContent,
        ).toBe('60%');

        // Clicking a non-hybrid item closes when closeOnSelect: true
        ctrl.open();
        el.querySelectorAll<HTMLButtonElement>(
            '.mv-hud-basemap-item',
        )[1].click();
        expect(onSelectSource).toHaveBeenCalledWith(1, SAMPLE_SOURCES[1]);
        expect(ctrl.isOpen()).toBe(false);

        // External sync via setActiveIndex does not re-fire onSelectSource
        ctrl.setActiveIndex(2);
        expect(onSelectSource).toHaveBeenCalledTimes(1);
        expect(
            el.querySelector('.mv-hud-basemap-current-name')?.textContent,
        ).toBe('Highveld Offline PMTiles');

        ctrl.onRemove(harness.map);
    });
});

describe('MvLocateControl', () => {
    beforeEach(() => {
        document.body.replaceChildren();
    });

    it('transitions cleanly across idle, locating, following, and error states', () => {
        const harness = createMockMap();
        const onLocateClick = vi.fn();
        const ctrl = new MvLocateControl({ onLocateClick });
        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const btn = el.querySelector<HTMLButtonElement>('.mv-hud-locate-btn');
        expect(ctrl.getState()).toBe('idle');
        expect(btn?.dataset.state).toBe('idle');
        expect(btn?.dataset.mvIcon).toBe('locate');

        btn?.click();
        expect(onLocateClick).toHaveBeenCalledWith('idle');

        ctrl.setState('locating');
        expect(btn?.dataset.state).toBe('locating');
        expect(btn?.dataset.mvIcon).toBe('locate-fixed');
        expect(btn?.classList.contains('mv-busy')).toBe(true);
        expect(btn?.getAttribute('aria-pressed')).toBe('true');

        ctrl.setState('following');
        expect(btn?.dataset.state).toBe('following');
        expect(btn?.dataset.mvIcon).toBe('locate-fixed');
        expect(btn?.classList.contains('mv-busy')).toBe(false);
        expect(btn?.classList.contains('is-active')).toBe(true);

        ctrl.setState('error', 'GPS permission denied');
        expect(btn?.dataset.state).toBe('error');
        expect(btn?.dataset.mvIcon).toBe('locate-off');
        expect(btn?.classList.contains('is-error')).toBe(true);
        expect(btn?.title).toBe('GPS permission denied');
        expect(btn?.getAttribute('aria-pressed')).toBe('false');

        ctrl.onRemove(harness.map);
        expect(el.isConnected).toBe(false);
    });
});

describe('computeScaleBarSpec, computeScaleBarWidth & MvScaleBarControl', () => {
    const SECUNDA_LAT = -26.516;
    const EARTH_CIRC_M = 40_075_016.68557849;

    function secundaMetersPerPixel(zoom: number): number {
        return (
            (EARTH_CIRC_M * Math.cos((SECUNDA_LAT * Math.PI) / 180)) /
            (512 * Math.pow(2, zoom))
        );
    }

    it('produces crisp 1-2-5 metric (m/km) and imperial (ft/mi) scale specs across Secunda zoom levels z10–z19', () => {
        const expectedMetric: Record<number, string> = {
            10: '5 km',
            11: '2 km',
            12: '2 km',
            13: '1 km',
            14: '500 m',
            15: '200 m',
            16: '100 m',
            17: '50 m',
            18: '20 m',
            19: '10 m',
        };

        const expectedImperial: Record<number, string> = {
            10: '5 mi',
            11: '2 mi',
            12: '1 mi',
            13: '2000 ft',
            14: '1000 ft',
            15: '500 ft',
            16: '200 ft',
            17: '200 ft',
            18: '100 ft',
            19: '50 ft',
        };

        for (let z = 10; z <= 19; z++) {
            const mpp = secundaMetersPerPixel(z);

            const metricSpec = computeScaleBarSpec(mpp, 120, 'metric');
            expect(metricSpec.label).toBe(expectedMetric[z]);
            expect(metricSpec.widthPx).toBeGreaterThan(0);
            expect(metricSpec.widthPx).toBeLessThanOrEqual(120);
            expect(computeScaleBarWidth(mpp, 120, 'metric')).toBe(
                metricSpec.widthPx,
            );

            const imperialSpec = computeScaleBarSpec(mpp, 120, 'imperial');
            expect(imperialSpec.label).toBe(expectedImperial[z]);
            expect(imperialSpec.widthPx).toBeGreaterThan(0);
            expect(imperialSpec.widthPx).toBeLessThanOrEqual(120);
            expect(computeScaleBarWidth(mpp, 120, 'imperial')).toBe(
                imperialSpec.widthPx,
            );
        }
    });

    it('handles invalid or non-positive resolution gracefully', () => {
        expect(computeScaleBarSpec(0, 100, 'metric').widthPx).toBe(0);
        expect(computeScaleBarSpec(-5, 100, 'metric').label).toBe('');
        expect(computeScaleBarSpec(Number.NaN, 100, 'imperial').widthPx).toBe(
            0,
        );
    });

    it('updates DOM pill live on zoom/move events and cleans up listeners on onRemove()', () => {
        const harness = createMockMap({
            zoom: 15,
            center: { lng: 29.205, lat: SECUNDA_LAT },
        });
        const onUnitChange = vi.fn();
        const ctrl = new MvScaleBarControl({
            maxWidthPx: 120,
            unit: 'metric',
            onUnitChange,
        });

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        const labelEl = el.querySelector<HTMLElement>('.mv-hud-scale-label');
        const lineEl = el.querySelector<HTMLElement>('.mv-hud-scale-line');
        const pillEl = el.querySelector<HTMLElement>('.mv-hud-scale-pill');

        expect(labelEl?.textContent).toBe('200 m');
        expect(lineEl?.style.width).toMatch(/^\d+px$/);
        expect(el.classList.contains('maplibregl-ctrl-scale')).toBe(false);

        // Zoom in to z17 -> 50 m
        harness.state.zoom = 17;
        harness.emit('zoom');
        expect(labelEl?.textContent).toBe('50 m');

        // Zoom out to z10 -> 5 km
        harness.state.zoom = 10;
        harness.emit('move');
        expect(labelEl?.textContent).toBe('5 km');

        // Click pill toggles to imperial -> 5 mi
        pillEl?.click();
        expect(ctrl.getUnit()).toBe('imperial');
        expect(onUnitChange).toHaveBeenCalledWith('imperial');
        expect(labelEl?.textContent).toBe('5 mi');

        expect(harness.listenerCount('zoom')).toBe(1);
        expect(harness.listenerCount('move')).toBe(1);

        ctrl.onRemove(harness.map);
        expect(harness.listenerCount('zoom')).toBe(0);
        expect(harness.listenerCount('move')).toBe(0);
        expect(el.isConnected).toBe(false);
    });

    it('uses live map.unproject Haversine distance when viewport dimensions are non-zero', () => {
        const harness = createMockMap({
            zoom: 14,
            center: { lng: 29.205, lat: SECUNDA_LAT },
        });
        Object.defineProperty(harness.container, 'clientWidth', {
            configurable: true,
            value: 800,
        });
        Object.defineProperty(harness.container, 'clientHeight', {
            configurable: true,
            value: 600,
        });
        // ~2 meters per pixel along latitude -26.516: 120px span = ~240 m -> rounds to 200 m
        const metersPerDegLng =
            ((Math.PI * 6_371_008.8) / 180) *
            Math.cos((SECUNDA_LAT * Math.PI) / 180);
        (harness.map as any).unproject = vi.fn(([x]: [number, number]) => ({
            lng: 29.205 + ((x - 400) * 2.0) / metersPerDegLng,
            lat: SECUNDA_LAT,
        }));

        const ctrl = new MvScaleBarControl({ maxWidthPx: 120, unit: 'metric' });
        const el = ctrl.onAdd(harness.map);
        const spec = ctrl.getCurrentSpec();

        expect(spec?.label).toBe('200 m');
        expect(spec?.widthPx).toBe(100);
        expect(el.querySelector('.mv-hud-scale-label')?.textContent).toBe(
            '200 m',
        );

        ctrl.onRemove(harness.map);
    });
});

describe('MvSvelteHostControl', () => {
    beforeEach(() => {
        document.body.replaceChildren();
    });

    it('mounts panel into host, isolates wheel/pointerdown/dblclick events, and runs cleanup on onRemove()', () => {
        const harness = createMockMap();
        const mountTeardown = vi.fn();
        const onUnmount = vi.fn();

        const ctrl = new MvSvelteHostControl({
            className: 'mv-hud-controls-panel-host',
            ariaLabel: 'Map view controls',
            defaultPosition: 'top-left',
            mount: (container) => {
                const inner = container.ownerDocument.createElement('div');
                inner.className = 'inner-panel';
                container.appendChild(inner);
                return mountTeardown;
            },
            onUnmount,
        });

        expect(ctrl.getDefaultPosition()).toBe('top-left');

        const el = ctrl.onAdd(harness.map);
        harness.container.appendChild(el);

        expect(ctrl.getContainer()).toBe(el);
        expect(el.classList.contains('mv-hud-svelte-host')).toBe(true);
        expect(el.classList.contains('mv-hud-controls-panel-host')).toBe(true);
        expect(el.getAttribute('role')).toBe('region');
        expect(el.getAttribute('aria-label')).toBe('Map view controls');

        const inner = el.querySelector('.inner-panel') as HTMLElement;
        expect(inner).not.toBeNull();

        // Parent map container should NOT receive wheel, pointerdown, mousedown, or dblclick from inside the panel
        const parentWheel = vi.fn();
        const parentPointerDown = vi.fn();
        const parentMouseDown = vi.fn();
        const parentDblClick = vi.fn();
        harness.container.addEventListener('wheel', parentWheel);
        harness.container.addEventListener('pointerdown', parentPointerDown);
        harness.container.addEventListener('mousedown', parentMouseDown);
        harness.container.addEventListener('dblclick', parentDblClick);

        inner.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
        inner.dispatchEvent(new Event('pointerdown', { bubbles: true }));
        inner.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
        inner.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));

        expect(parentWheel).not.toHaveBeenCalled();
        expect(parentPointerDown).not.toHaveBeenCalled();
        expect(parentMouseDown).not.toHaveBeenCalled();
        expect(parentDblClick).not.toHaveBeenCalled();

        // onRemove runs both teardown and onUnmount exactly once (idempotent on second call)
        ctrl.onRemove(harness.map);
        ctrl.onRemove(harness.map);

        expect(mountTeardown).toHaveBeenCalledTimes(1);
        expect(onUnmount).toHaveBeenCalledTimes(1);
        expect(ctrl.getContainer()).toBeNull();
        expect(el.isConnected).toBe(false);
    });
});
