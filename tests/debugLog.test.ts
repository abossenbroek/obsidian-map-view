import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { registerToLocationUpdatesMock } = vi.hoisted(() => ({
    registerToLocationUpdatesMock: vi.fn(),
}));

vi.mock('leaflet.offline', async (importOriginal) => {
    const actual = await importOriginal<typeof import('leaflet.offline')>();
    return {
        ...actual,
        hasTile: vi.fn(async () => false),
        tileLayerOffline: () => ({
            createTile: () => document.createElement('img'),
            getTileSize: () => ({ x: 256, y: 256 }),
            _getStorageKey: () => 'tile-key',
            remove: vi.fn(),
            addTo: vi.fn(),
        }),
    };
});
vi.mock('leaflet.markercluster', () => ({}));
vi.mock('leaflet-fullscreen', () => ({}));
vi.mock('src/offlineTiles.svelte', () => ({
    openManagerDialog: vi.fn(),
    saveDownloadedTile: vi.fn(),
    purgeTilesBySettings: vi.fn(async () => undefined),
}));
vi.mock('src/components/MarkerPopup.svelte', () => ({ default: {} }));
vi.mock('src/components/CartographicLegend.svelte', () => ({ default: {} }));
vi.mock('src/components/PinDropSheet.svelte', () => ({ default: {} }));
vi.mock('src/components/ViewControlsPanel.svelte', () => ({ default: {} }));
vi.mock('src/components/TextBoxDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/ImportDialog.svelte', () => ({ default: {} }));
vi.mock('src/components/DisplayRules.svelte', () => ({ default: {} }));
vi.mock('src/components/OfflineManagerDialog.svelte', () => ({ default: {} }));
vi.mock('src/settingsReactive.svelte', () => ({
    makeSettingsReactive: (s: unknown) => s,
}));
vi.mock('src/viewControls', () => ({
    ViewControls: class {
        createControls() {}
    },
}));
vi.mock('src/pinDropController', () => ({ PinDropController: class {} }));
vi.mock('src/cartography/legendControl', () => ({ LegendControl: class {} }));
vi.mock('src/realTimeLocation', () => ({
    askForLocation: vi.fn(),
    classifyAccuracy: vi.fn(),
    cleanupRealTimeLocation: vi.fn(),
    formatAccuracyMeters: vi.fn(),
    getAccuracyVisualStyle: vi.fn(),
    isLocationPossiblyAvailable: vi.fn(() => false),
    isSame: vi.fn(() => false),
    registerToLocationUpdates: registerToLocationUpdatesMock,
    startLocationAcquisition: vi.fn(),
    unregisterLocationUpdates: vi.fn(),
}));

import {
    buildEnvironmentDiagnostics,
    clearDebugLogs,
    copyTextToClipboard,
    debugLog,
    disposeDebugLogs,
    formatDebugDetail,
    formatDebugLogsAsText,
    getDebugLogs,
    hasErrorOrWarningLogs,
    isDebugEnabled,
    logDebug,
    logError,
    logInfo,
    logWarn,
    MAX_DEBUG_LOG_ENTRIES,
    redactSensitiveText,
    setDebugEnabled,
    subscribeDebugLogs,
} from '../src/debugLog';
import { DebugLogModal, renderEmbeddedMapErrorBox } from '../src/debugLogModal';
import { EmbeddedMap } from '../src/embeddedMap';
import MapViewPlugin from '../src/main';
import { MapContainer } from '../src/mapContainer';
import { DEFAULT_SETTINGS } from '../src/settings';

function attachObsidianDomHelpers<T extends HTMLElement>(el: T): T {
    const anyEl = el as any;
    anyEl.doc = document;
    anyEl.empty = () => {
        el.replaceChildren();
    };
    anyEl.setText = (text: string) => {
        el.textContent = text;
        return el;
    };
    anyEl.addClass = (cls: string) => {
        for (const part of cls.split(/\s+/).filter(Boolean)) {
            el.classList.add(part);
        }
        return el;
    };
    anyEl.addClasses = (clss: string[]) => {
        for (const cls of clss) {
            anyEl.addClass(cls);
        }
        return el;
    };
    anyEl.removeClass = (cls: string) => {
        el.classList.remove(cls);
        return el;
    };
    anyEl.toggleClass = (cls: string, force: boolean) => {
        el.classList.toggle(cls, force);
        return el;
    };
    anyEl.hasClass = (cls: string) => el.classList.contains(cls);
    anyEl.createDiv = (opts?: string | { cls?: string }) => {
        const div = attachObsidianDomHelpers(document.createElement('div'));
        if (typeof opts === 'string' && opts) div.addClass(opts);
        else if (opts && typeof opts === 'object' && opts.cls)
            (div as any).addClass(opts.cls);
        el.appendChild(div);
        return div;
    };
    anyEl.createSpan = (opts?: string | { cls?: string }) => {
        const span = attachObsidianDomHelpers(document.createElement('span'));
        if (typeof opts === 'string' && opts) (span as any).addClass(opts);
        else if (opts && typeof opts === 'object' && opts.cls)
            (span as any).addClass(opts.cls);
        el.appendChild(span);
        return span;
    };
    anyEl.createEl = (
        tag: string,
        opts?: { cls?: string; attr?: Record<string, string> },
    ) => {
        const child = attachObsidianDomHelpers(document.createElement(tag));
        if (opts?.cls) (child as any).addClass(opts.cls);
        if (opts?.attr) {
            for (const [k, v] of Object.entries(opts.attr)) {
                child.setAttribute(k, v);
            }
        }
        el.appendChild(child);
        return child;
    };
    return el;
}

describe('debugLog bounded store & formatting', () => {
    beforeEach(() => {
        disposeDebugLogs(true);
        vi.spyOn(console, 'debug').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        disposeDebugLogs(true);
        vi.restoreAllMocks();
    });

    it('evicts oldest entries once MAX_DEBUG_LOG_ENTRIES (500) is exceeded', () => {
        setDebugEnabled(true);
        const total = MAX_DEBUG_LOG_ENTRIES + 35;
        for (let i = 1; i <= total; i++) {
            logDebug('ring', `entry-${i}`);
        }
        const logs = getDebugLogs('all');
        expect(logs).toHaveLength(MAX_DEBUG_LOG_ENTRIES);
        expect(logs[0].message).toBe('entry-36');
        expect(logs[logs.length - 1].message).toBe(`entry-${total}`);
    });

    it('always captures warn and error when debug is false, while gating debug and info on debug flag', () => {
        expect(isDebugEnabled()).toBe(false);
        expect(hasErrorOrWarningLogs()).toBe(false);

        expect(logDebug('scope', 'hidden debug')).toBeNull();
        expect(logInfo('scope', 'hidden info')).toBeNull();
        expect(logWarn('scope', 'visible warn')).not.toBeNull();
        expect(logError('scope', 'visible error')).not.toBeNull();

        expect(hasErrorOrWarningLogs()).toBe(true);
        expect(getDebugLogs('all').map((e) => e.level)).toEqual([
            'warn',
            'error',
        ]);
        expect(getDebugLogs('errors')).toHaveLength(2);
        expect(getDebugLogs('debug')).toHaveLength(0);

        setDebugEnabled(true);
        expect(isDebugEnabled()).toBe(true);
        expect(logDebug('scope', 'visible debug')).not.toBeNull();
        expect(logInfo('scope', 'visible info')).not.toBeNull();

        expect(getDebugLogs('all')).toHaveLength(4);
        expect(getDebugLogs('errors').map((e) => e.level)).toEqual([
            'warn',
            'error',
        ]);
        expect(getDebugLogs('debug').map((e) => e.level)).toEqual([
            'debug',
            'info',
        ]);
    });

    it('redacts URL query credentials, basic-auth userinfo, and Bearer tokens without lookbehinds', () => {
        setDebugEnabled(true);
        const leakyUrl =
            'https://user:superpass@tiles.example.com/v1/map.json?key=AIzaSecret123&token=tok_abc_999&api_key=my_api_secret&safe=1';
        const redacted = redactSensitiveText(
            `${leakyUrl} Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload`,
        );

        expect(redacted).not.toContain('superpass');
        expect(redacted).not.toContain('AIzaSecret123');
        expect(redacted).not.toContain('tok_abc_999');
        expect(redacted).not.toContain('my_api_secret');
        expect(redacted).not.toContain('eyJhbGciOiJIUzI1NiJ9');
        expect(redacted).toContain('key=[REDACTED]');
        expect(redacted).toContain('token=[REDACTED]');
        expect(redacted).toContain('api_key=[REDACTED]');
        expect(redacted).toContain('safe=1');
        expect(redacted).toContain('Bearer [REDACTED]');

        const entry = logError('net', `Fetch failed for ${leakyUrl}`, {
            url: leakyUrl,
        });
        expect(entry?.message).not.toContain('AIzaSecret123');
        expect(entry?.details).not.toContain('tok_abc_999');
        expect(entry?.details).not.toContain('my_api_secret');
    });

    it('safely serializes Errors (with stack & 1500-char truncation), circular objects, and primitives', () => {
        const err = new TypeError('Bad coordinate');
        const errDetail = formatDebugDetail(err);
        expect(errDetail).toContain('TypeError: Bad coordinate');
        expect(errDetail?.length).toBeLessThanOrEqual(1500);

        const hugeErr = new Error('x'.repeat(3000));
        const hugeDetail = formatDebugDetail(hugeErr);
        expect(hugeDetail).toBeDefined();
        expect(hugeDetail!.length).toBeLessThanOrEqual(1500);
        expect(hugeDetail).toContain('[truncated]');

        const cyclic: Record<string, unknown> = { ok: true, count: 42 };
        cyclic.self = cyclic;
        const cyclicDetail = formatDebugDetail(cyclic);
        expect(cyclicDetail).toContain('[Circular]');
        expect(cyclicDetail).toContain('"count": 42');

        expect(formatDebugDetail(null)).toBe('null');
        expect(formatDebugDetail(123)).toBe('123');
        expect(formatDebugDetail(false)).toBe('false');
        expect(formatDebugDetail(BigInt('9007199254740993'))).toBe(
            '9007199254740993',
        );
        expect(formatDebugDetail(undefined)).toBeUndefined();
    });

    it('notifies subscribers on log/clear and stops after unsubscribe', () => {
        setDebugEnabled(true);
        const listener = vi.fn();
        const unsubscribe = subscribeDebugLogs(listener);

        debugLog('info', 'test', 'first');
        expect(listener).toHaveBeenCalledTimes(1);

        clearDebugLogs();
        expect(listener).toHaveBeenCalledTimes(2);
        expect(getDebugLogs('all')).toHaveLength(0);

        unsubscribe();
        debugLog('error', 'test', 'second');
        expect(listener).toHaveBeenCalledTimes(2);
    });

    it('formats logs and environment diagnostics cleanly into plain text', () => {
        setDebugEnabled(true);
        const app = new App();
        const env = buildEnvironmentDiagnostics(app, {
            manifest: { version: '6.2.0' },
            settings: { debug: true, mapSources: [{}, {}] },
            layerCache: { size: 17 },
            getActiveMapContainerCount: () => 2,
        });

        expect(env).toContain('Map View v6.2.0');
        expect(env).toContain('isMobile=');
        expect(env).toContain('isIosApp=');
        expect(env).toContain('isDesktopApp=');
        expect(env).toContain('structuredClone=');
        expect(env).toContain('crypto.randomUUID=');
        expect(env).toContain('OPFS(read=');
        expect(env).toContain('mapSources=2');
        expect(env).toContain('activeMapContainers=2');
        expect(env).toContain('ready (17 layers)');

        logInfo('embed:open', 'Opening embedded map', { sourcePath: 'a.md' });
        logError('embed:mapview', 'Render failed', new Error('Boom'));

        const reportAll = formatDebugLogsAsText(env, 'all');
        expect(reportAll).toContain('=== Map View Environment Diagnostics ===');
        expect(reportAll).toContain('[INFO] [embed:open] Opening embedded map');
        expect(reportAll).toContain('[ERROR] [embed:mapview] Render failed');
        expect(reportAll).toContain('Error: Boom');

        const reportErrors = formatDebugLogsAsText(undefined, 'errors');
        expect(reportErrors).not.toContain('Opening embedded map');
        expect(reportErrors).toContain('[ERROR] [embed:mapview] Render failed');
    });

    it('falls back to textarea copy when navigator.clipboard.writeText rejects', async () => {
        const originalClipboard = navigator.clipboard;
        const execCommandMock = vi.fn(() => true);
        const originalExecCommand = document.execCommand;
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: vi.fn(async () => {
                    throw new Error('NotAllowedError');
                }),
            },
        });
        (document as any).execCommand = execCommandMock;
        try {
            const ok = await copyTextToClipboard(
                'diagnostic payload',
                document,
            );
            expect(ok).toBe(true);
            expect(execCommandMock).toHaveBeenCalledWith('copy');
            expect(document.querySelector('.mv-clipboard-fallback')).toBeNull();
        } finally {
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: originalClipboard,
            });
            (document as any).execCommand = originalExecCommand;
        }
    });

    it('renders DebugLogModal safely, reacts to live logs, and unsubscribes onClose', () => {
        setDebugEnabled(true);
        const app = new App();
        const modal = new DebugLogModal(app, {
            manifest: { version: '6.2.0' },
            settings: { debug: true, mapSources: [] },
            layerCache: null,
            getActiveMapContainerCount: () => 0,
        });
        attachObsidianDomHelpers(modal.contentEl);

        logWarn('modal:test', '<img src=x onerror=alert(1)>');
        modal.onOpen();

        // Must never execute or inject HTML tags
        expect(modal.contentEl.querySelector('img')).toBeNull();
        expect(modal.contentEl.textContent).toContain(
            '<img src=x onerror=alert(1)>',
        );

        logError('modal:test', 'Live appended error');
        expect(modal.contentEl.textContent).toContain('Live appended error');

        modal.onClose();
        expect(modal.contentEl.childElementCount).toBe(0);
    });
});

describe('iOS embed hardening', () => {
    beforeEach(() => {
        disposeDebugLogs(true);
        vi.spyOn(console, 'debug').mockImplementation(() => undefined);
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        vi.spyOn(console, 'error').mockImplementation(() => undefined);
    });

    afterEach(() => {
        disposeDebugLogs(true);
        vi.restoreAllMocks();
    });

    it('MapContainer.onOpen() succeeds via cloneMapState() even when structuredClone is undefined or throws', async () => {
        const originalStructuredClone = globalThis.structuredClone;

        const runOpen = async () => {
            const app = new App();
            (app.workspace as any).on = vi.fn(() => ({}));
            (app.workspace as any).offref = vi.fn();
            const parentEl = attachObsidianDomHelpers(
                document.createElement('div'),
            );
            const pluginStub = {
                registerMapContainer: vi.fn(),
                waitForInitialization: vi.fn(async () => undefined),
                layerCache: { layers: [] },
                displayRulesCache: { runOn: vi.fn() },
            } as any;
            const container = new MapContainer(
                parentEl,
                DEFAULT_SETTINGS,
                {
                    showMinimizeButton: false,
                    showZoomButtons: false,
                    showMapControls: false,
                    showFilters: false,
                    showView: false,
                    showLinks: false,
                    viewTabType: 'mini',
                    showEmbeddedControls: false,
                    showPresets: false,
                    showEdit: false,
                    showSearch: false,
                    showRouting: false,
                    showRealTimeButton: false,
                    showPinDropControls: false,
                    showLockButton: false,
                    showOpenButton: false,
                    autoZoom: false,
                    emptyFitRevertsToDefault: true,
                },
                pluginStub,
                app,
            );
            // Stub createMap to isolate onOpen's state cloning without needing full Leaflet DOM layout
            vi.spyOn(container, 'createMap').mockImplementation(async () => {
                container.display.map = {
                    off: vi.fn(),
                    remove: vi.fn(),
                } as any;
            });
            vi.spyOn(container, 'createErrorTile').mockReturnValue('');
            await container.onOpen();
            expect(container.state).not.toBe(container.defaultState);
            expect(container.state.mapCenter).toBeInstanceOf(leaflet.LatLng);
            container.onClose();
        };

        try {
            // Case 1: structuredClone is undefined (older WebKit)
            (globalThis as any).structuredClone = undefined;
            await expect(runOpen()).resolves.toBeUndefined();

            // Case 2: structuredClone throws DataCloneError (Svelte 5 proxy)
            (globalThis as any).structuredClone = () => {
                throw new DOMException('Cannot clone Proxy', 'DataCloneError');
            };
            await expect(runOpen()).resolves.toBeUndefined();
        } finally {
            globalThis.structuredClone = originalStructuredClone;
        }
    });

    it('renders a clean diagnostic error box (and never throws) when mapview embed open fails', async () => {
        const hadActiveDoc = 'activeDocument' in globalThis;
        const prevActiveDoc = (globalThis as any).activeDocument;
        (globalThis as any).activeDocument = document;
        try {
            const app = new App();
            (app.workspace as any).onLayoutReady = vi.fn();
            (app.workspace as any).on = vi.fn(() => ({}));
            (app.workspace as any).offref = vi.fn();
            (app.vault as any).on = vi.fn(() => ({}));
            (app.metadataCache as any).on = vi.fn(() => ({}));

            const processors = new Map<
                string,
                (source: string, el: HTMLElement, ctx: any) => Promise<void>
            >();
            const plugin = new MapViewPlugin(app, { version: '6.2.0' } as any);
            plugin.registerMarkdownCodeBlockProcessor = vi.fn(
                (lang, handler) => {
                    processors.set(lang, handler);
                },
            ) as any;
            plugin.addRibbonIcon = vi.fn() as any;
            plugin.registerView = vi.fn() as any;
            plugin.registerEditorExtension = vi.fn() as any;
            plugin.registerObsidianProtocolHandler = vi.fn() as any;
            plugin.registerMarkdownPostProcessor = vi.fn() as any;
            plugin.registerEditorSuggest = vi.fn() as any;
            plugin.addCommand = vi.fn() as any;
            plugin.addSettingTab = vi.fn() as any;
            plugin.registerEvent = vi.fn() as any;
            plugin.registerDomEvent = vi.fn() as any;

            await plugin.onload();

            const mapviewHandler = processors.get('mapview');
            expect(mapviewHandler).toBeDefined();

            const openSpy = vi
                .spyOn(EmbeddedMap.prototype, 'open')
                .mockRejectedValueOnce(
                    new Error(
                        'WebKit DataCloneError on https://api.test/tiles?key=topsecret',
                    ),
                );
            const modalOpenSpy = vi
                .spyOn(DebugLogModal.prototype, 'open')
                .mockImplementation(() => undefined);

            const el = attachObsidianDomHelpers(document.createElement('div'));
            el.createDiv('stale-child');
            const ctx = {
                sourcePath: 'Field/Note.md',
                addChild: vi.fn(),
                getSectionInfo: vi.fn(),
            };

            await expect(
                mapviewHandler!(
                    JSON.stringify({ name: 'Test Embed', mapZoom: 12 }),
                    el,
                    ctx,
                ),
            ).resolves.toBeUndefined();

            expect(openSpy).toHaveBeenCalledTimes(1);
            const errorBox = el.querySelector('.mv-embed-error-box');
            expect(errorBox).not.toBeNull();
            expect(errorBox?.textContent).toContain(
                'Map View could not render this embedded map:',
            );
            expect(errorBox?.textContent).toContain('key=[REDACTED]');
            expect(errorBox?.textContent).not.toContain('topsecret');

            const viewBtn = el.querySelector(
                '.mv-embed-error-btn',
            ) as HTMLButtonElement | null;
            expect(viewBtn).not.toBeNull();
            viewBtn?.click();
            expect(modalOpenSpy).toHaveBeenCalledTimes(1);

            const errors = getDebugLogs('errors');
            expect(
                errors.some(
                    (e) =>
                        e.scope === 'embed:mapview' &&
                        e.message === 'Failed to render embedded map',
                ),
            ).toBe(true);
        } finally {
            if (hadActiveDoc) {
                (globalThis as any).activeDocument = prevActiveDoc;
            } else {
                delete (globalThis as any).activeDocument;
            }
        }
    });

    it('renderEmbeddedMapErrorBox escapes error text safely with zero innerHTML', () => {
        const el = attachObsidianDomHelpers(document.createElement('div'));
        const onView = vi.fn();
        renderEmbeddedMapErrorBox(
            el,
            new Error('<script>alert(1)</script>'),
            onView,
        );
        expect(el.querySelector('script')).toBeNull();
        expect(el.textContent).toContain('<script>alert(1)</script>');
        const btn = el.querySelector('button');
        btn?.click();
        expect(onView).toHaveBeenCalledTimes(1);
    });
});
