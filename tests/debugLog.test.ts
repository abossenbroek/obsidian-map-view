import { App } from 'obsidian';
import { GeoLatLng } from 'src/geo/latLng';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockMapLibreFactory } from './testHelpers';

const { registerToLocationUpdatesMock, mapLibreFactory } = vi.hoisted(() => ({
    registerToLocationUpdatesMock: vi.fn(),
    mapLibreFactory: {
        current: null as ReturnType<typeof createMockMapLibreFactory> | null,
    },
}));

vi.mock('maplibre-gl', () => ({
    default: {
        Map: function MockMap(options: any) {
            if (!mapLibreFactory.current) {
                mapLibreFactory.current = createMockMapLibreFactory();
            }
            return mapLibreFactory.current.mapFactory(options);
        },
        addProtocol: vi.fn(),
        removeProtocol: vi.fn(),
    },
    addProtocol: vi.fn(),
    removeProtocol: vi.fn(),
}));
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
        destroy() {}
        updateControlsToState() {}
        refreshLayerSummaries() {}
        reload() {}
    },
    AddFileControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
    },
    EditControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
        updateFromState = () => {};
    },
    GpsPinDropControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
        setBusy = () => {};
    },
    LegendControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
        updateEntries = () => {};
        setVisible = () => {};
    },
    LockControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
        updateFromState = () => {};
    },
    RealTimeControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
    },
    RoutingControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
    },
    SearchControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
    },
    ThumbPinDropControl: class {
        onAdd = () => document.createElement('div');
        onRemove = () => {};
        updateIcon = () => {};
    },
}));
vi.mock('src/pinDropController', () => ({
    PinDropController: class {
        attachToMap() {}
        destroy() {}
        hasActiveSession() {
            return false;
        }
        shouldSuppressContextMenu() {
            return false;
        }
    },
}));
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
import {
    DebugLogModal,
    renderDebugLogEntries,
    renderEmbeddedMapErrorBox,
} from '../src/debugLogModal';
import { EmbeddedMap } from '../src/embeddedMap';
import MapViewPlugin from '../src/main';
import { MapContainer } from '../src/mapContainer';
import { cloneMapState, type MapState } from '../src/mapState';
import { DEFAULT_SETTINGS } from '../src/settings';
import { SettingsTab } from '../src/settingsTab';
import { generateCollapsibleId, safeDeepClone } from '../src/utils';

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
        if (typeof opts === 'string' && opts) (div as any).addClass(opts);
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

describe('debugLog bounded store, redaction & retention', () => {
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

    it('evicts oldest debug/info entries first and preserves warn/error entries during debug floods', () => {
        setDebugEnabled(true);
        logError('boot', 'root-cause-error');
        logWarn('boot', 'root-cause-warn');

        for (let i = 1; i <= MAX_DEBUG_LOG_ENTRIES + 40; i++) {
            logDebug('flood', `debug-${i}`);
        }

        const logs = getDebugLogs('all');
        expect(logs).toHaveLength(MAX_DEBUG_LOG_ENTRIES);
        expect(logs[0].message).toBe('root-cause-error');
        expect(logs[1].message).toBe('root-cause-warn');
        expect(logs[logs.length - 1].message).toBe(
            `debug-${MAX_DEBUG_LOG_ENTRIES + 40}`,
        );

        // When all 500 slots are warn/error:
        // - an incoming debug/info entry does NOT evict any warn/error
        // - an incoming warn/error falls back to evicting the oldest warn/error
        clearDebugLogs();
        for (let i = 1; i <= MAX_DEBUG_LOG_ENTRIES; i++) {
            logError('storm', `err-${i}`);
        }
        expect(logDebug('storm', 'debug-ignored-when-full')).toBeNull();
        expect(logInfo('storm', 'info-ignored-when-full')).toBeNull();
        const saturatedLogs = getDebugLogs('all');
        expect(saturatedLogs).toHaveLength(MAX_DEBUG_LOG_ENTRIES);
        expect(saturatedLogs[0].message).toBe('err-1');
        expect(saturatedLogs[saturatedLogs.length - 1].message).toBe(
            `err-${MAX_DEBUG_LOG_ENTRIES}`,
        );

        for (
            let i = MAX_DEBUG_LOG_ENTRIES + 1;
            i <= MAX_DEBUG_LOG_ENTRIES + 5;
            i++
        ) {
            logError('storm', `err-${i}`);
        }
        const errLogs = getDebugLogs('all');
        expect(errLogs).toHaveLength(MAX_DEBUG_LOG_ENTRIES);
        expect(errLogs[0].message).toBe('err-6');
        expect(errLogs[errLogs.length - 1].message).toBe(
            `err-${MAX_DEBUG_LOG_ENTRIES + 5}`,
        );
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

    it('redacts widened query params, percent-encoded secrets, URL userinfo variants, JSON keys, and avoids prose/path over-redaction', () => {
        setDebugEnabled(true);
        const samples = [
            'https://maps.example.com/t?subscription-key=sub_123&app_code=app_456&X-Amz-Signature=sig_789&jwt=eyJabc.def.ghi&x-api-key=xkey_999&sig=short_sig_1&signature=long_sig_2&auth_token=atok_3&session_id=sid_4&safe=1',
            'access_token=bare_tok_111',
            'redirect=https%3A%2F%2Fauth.test%3Faccess_token%3Dencoded_secret_222%26next%3Dhome',
            'https://ghp_singleparttoken999@github.com/org/repo',
            'https://alice:pa/ss/word@tiles.example.com/a',
            'https://example.com/@username/post',
            'http://localhost:8080/tiles/1/2/3@2x.png',
            'https://tile.example.com?email=a@b.com',
            'status code=404 archive key=maps/world.pmtiles',
            'Basic authentication failed for upstream proxy',
            'Basic Authentication failed for upstream proxy',
            'Authorization: Basic dXNlcjpwYXNz',
            'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload',
            'X-Api-Key: hdr_secret_555',
            '{"apiKey": "json_inline_secret", "session_id": "sess_99", "safe": "ok"}',
        ];

        const redacted = samples.map((s) => redactSensitiveText(s));

        expect(redacted[0]).not.toContain('sub_123');
        expect(redacted[0]).not.toContain('app_456');
        expect(redacted[0]).not.toContain('sig_789');
        expect(redacted[0]).not.toContain('eyJabc');
        expect(redacted[0]).not.toContain('xkey_999');
        expect(redacted[0]).not.toContain('short_sig_1');
        expect(redacted[0]).not.toContain('long_sig_2');
        expect(redacted[0]).not.toContain('atok_3');
        expect(redacted[0]).not.toContain('sid_4');
        expect(redacted[0]).toContain('safe=1');

        expect(redacted[1]).toBe('access_token=[REDACTED]');

        expect(redacted[2]).not.toContain('encoded_secret_222');
        expect(redacted[2]).toContain(
            'access_token%3D[REDACTED]%26next%3Dhome',
        );

        expect(redacted[3]).toBe('https://[REDACTED]@github.com/org/repo');
        expect(redacted[4]).toBe('https://[REDACTED]@tiles.example.com/a');

        // Must NOT mangle @ in paths/queries, prose key/code words, or Basic auth prose
        expect(redacted[5]).toBe('https://example.com/@username/post');
        expect(redacted[6]).toBe('http://localhost:8080/tiles/1/2/3@2x.png');
        expect(redacted[7]).toBe('https://tile.example.com?email=a@b.com');
        expect(redacted[8]).toBe(
            'status code=404 archive key=maps/world.pmtiles',
        );
        expect(redacted[9]).toBe(
            'Basic authentication failed for upstream proxy',
        );
        expect(redacted[10]).toBe(
            'Basic Authentication failed for upstream proxy',
        );

        expect(redacted[11]).toBe('Authorization: Basic [REDACTED]');
        expect(redacted[12]).toBe('Authorization: Bearer [REDACTED]');
        expect(redacted[13]).toBe('X-Api-Key: [REDACTED]');
        expect(redacted[14]).toBe(
            '{"apiKey": "[REDACTED]", "session_id": "[REDACTED]", "safe": "ok"}',
        );

        // Object key redaction inside formatDebugDetail
        const detail = formatDebugDetail({
            apiKey: 'secret_a',
            geocodingApiKey: 'secret_b',
            password: 'secret_c',
            authorization: 'Bearer secret_d',
            auth_token: 'secret_e',
            session_id: 'secret_f',
            sourceName: 'OpenFreeMap',
        });
        expect(detail).not.toContain('secret_a');
        expect(detail).not.toContain('secret_b');
        expect(detail).not.toContain('secret_c');
        expect(detail).not.toContain('secret_d');
        expect(detail).not.toContain('secret_e');
        expect(detail).not.toContain('secret_f');
        expect(detail).toContain('"sourceName": "OpenFreeMap"');
    });

    it('caps message length (1000 chars) and detail length (1500 chars), and safely serializes Errors, circular objects, and primitives', () => {
        setDebugEnabled(true);
        const longMsgEntry = logError('cap', 'M'.repeat(2000));
        expect(longMsgEntry).not.toBeNull();
        expect(longMsgEntry!.message.length).toBeLessThanOrEqual(1000);
        expect(longMsgEntry!.message).toContain('[truncated]');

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

    it('isolates throwing subscribers, reports via console.error, and still notifies subsequent listeners', () => {
        setDebugEnabled(true);
        const errorSpy = vi.mocked(console.error);
        const badListener = vi.fn(() => {
            throw new Error('listener boom');
        });
        const goodListener = vi.fn();

        const unsubBad = subscribeDebugLogs(badListener);
        const unsubGood = subscribeDebugLogs(goodListener);

        expect(() => logError('sub', 'trigger')).not.toThrow();
        expect(badListener).toHaveBeenCalledTimes(1);
        expect(goodListener).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
            'Map View debug log listener error:',
            expect.any(Error),
        );

        unsubBad();
        unsubGood();
        debugLog('error', 'sub', 'after unsub');
        expect(goodListener).toHaveBeenCalledTimes(1);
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
});

describe('copyTextToClipboard iOS fallback hardening', () => {
    afterEach(() => {
        vi.restoreAllMocks();
    });

    it('skips navigator.clipboard.writeText synchronously when window.isSecureContext is false and restores focus', async () => {
        const originalClipboard = navigator.clipboard;
        const originalSecure = Object.getOwnPropertyDescriptor(
            window,
            'isSecureContext',
        );
        const originalExecCommand = (document as any).execCommand;

        const writeTextSpy = vi.fn(async () => undefined);
        const execCommandMock = vi.fn(() => true);
        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: writeTextSpy },
        });
        Object.defineProperty(window, 'isSecureContext', {
            configurable: true,
            value: false,
        });
        (document as any).execCommand = execCommandMock;

        const prevBtn = document.createElement('button');
        document.body.appendChild(prevBtn);
        prevBtn.focus();
        expect(document.activeElement).toBe(prevBtn);

        try {
            const ok = await copyTextToClipboard('ios payload', document);
            expect(ok).toBe(true);
            expect(writeTextSpy).not.toHaveBeenCalled();
            expect(execCommandMock).toHaveBeenCalledWith('copy');
            expect(document.querySelector('.mv-clipboard-fallback')).toBeNull();
            expect(document.activeElement).toBe(prevBtn);
        } finally {
            prevBtn.remove();
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: originalClipboard,
            });
            if (originalSecure) {
                Object.defineProperty(
                    window,
                    'isSecureContext',
                    originalSecure,
                );
            } else {
                delete (window as any).isSecureContext;
            }
            (document as any).execCommand = originalExecCommand;
        }
    });

    it('returns false cleanly when execCommand returns false or throws and cleans up textarea', async () => {
        const originalClipboard = navigator.clipboard;
        const originalExecCommand = (document as any).execCommand;

        Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: {
                writeText: vi.fn(async () => {
                    throw new Error('NotAllowedError');
                }),
            },
        });

        try {
            (document as any).execCommand = vi.fn(() => false);
            await expect(
                copyTextToClipboard('payload', document),
            ).resolves.toBe(false);
            expect(document.querySelector('.mv-clipboard-fallback')).toBeNull();

            (document as any).execCommand = vi.fn(() => {
                throw new Error('execCommand blocked');
            });
            await expect(
                copyTextToClipboard('payload', document),
            ).resolves.toBe(false);
            expect(document.querySelector('.mv-clipboard-fallback')).toBeNull();
        } finally {
            Object.defineProperty(navigator, 'clipboard', {
                configurable: true,
                value: originalClipboard,
            });
            (document as any).execCommand = originalExecCommand;
        }
    });
});

describe('DebugLogModal & SettingsTab coalescing, smart auto-scroll & detached-DOM cleanup', () => {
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

    it('coalesces burst updates into a single requestAnimationFrame render and cancels onClose', () => {
        setDebugEnabled(true);
        const queuedFrames: FrameRequestCallback[] = [];
        const rafSpy = vi
            .spyOn(window, 'requestAnimationFrame')
            .mockImplementation((cb: FrameRequestCallback) => {
                queuedFrames.push(cb);
                return queuedFrames.length;
            });
        const cancelSpy = vi
            .spyOn(window, 'cancelAnimationFrame')
            .mockImplementation(() => undefined);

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

        expect(modal.contentEl.querySelector('img')).toBeNull();
        expect(modal.contentEl.textContent).toContain(
            '<img src=x onerror=alert(1)>',
        );

        // Burst of 5 logs should schedule only ONE animation frame
        for (let i = 1; i <= 5; i++) {
            logError('modal:burst', `burst-${i}`);
        }
        expect(rafSpy).toHaveBeenCalledTimes(1);
        expect(modal.contentEl.textContent).not.toContain('burst-5');

        // Flush frame -> all 5 appear in one pass
        queuedFrames[0](16);
        expect(modal.contentEl.textContent).toContain('burst-5');

        // Schedule another frame then close -> frame is cancelled cleanly
        logError('modal:burst', 'after-flush');
        expect(rafSpy).toHaveBeenCalledTimes(2);
        modal.onClose();
        expect(cancelSpy).toHaveBeenCalledWith(2);
        expect(modal.contentEl.childElementCount).toBe(0);
    });

    it('preserves scrollTop when user scrolled up to read earlier entries and auto-scrolls when pinned to bottom', () => {
        setDebugEnabled(true);
        logInfo('scroll', 'entry-1');
        logInfo('scroll', 'entry-2');

        const viewerEl = attachObsidianDomHelpers(
            document.createElement('div'),
        );
        Object.defineProperty(viewerEl, 'scrollHeight', {
            configurable: true,
            get: () => 500,
        });
        Object.defineProperty(viewerEl, 'clientHeight', {
            configurable: true,
            get: () => 100,
        });

        // Initial render pins to bottom (500)
        renderDebugLogEntries(viewerEl, getDebugLogs('all'), {
            isInitial: true,
        });
        expect(viewerEl.scrollTop).toBe(500);

        // User scrolls up to 120 (farther than 24px from bottom=400)
        viewerEl.scrollTop = 120;
        logInfo('scroll', 'entry-3');
        renderDebugLogEntries(viewerEl, getDebugLogs('all'), {
            isInitial: false,
        });
        expect(viewerEl.scrollTop).toBe(120);

        // User scrolls back near bottom (390 -> within 24px of 400)
        viewerEl.scrollTop = 390;
        logInfo('scroll', 'entry-4');
        renderDebugLogEntries(viewerEl, getDebugLogs('all'), {
            isInitial: false,
        });
        expect(viewerEl.scrollTop).toBe(500);
    });

    it('drives the rendered Debug logs toggle onChange to update .mv-debug-log-host without re-calling display(), and auto-unsubscribes when detached', async () => {
        const queuedFrames: FrameRequestCallback[] = [];
        vi.spyOn(window, 'requestAnimationFrame').mockImplementation(
            (cb: FrameRequestCallback) => {
                queuedFrames.push(cb);
                return queuedFrames.length;
            },
        );
        vi.spyOn(window, 'cancelAnimationFrame').mockImplementation(
            () => undefined,
        );

        const app = new App();
        const pluginStub = {
            manifest: { version: '6.2.0' },
            settings: {
                ...safeDeepClone(DEFAULT_SETTINGS),
                debug: false,
            },
            layerCache: null,
            saveSettings: vi.fn(async () => undefined),
            getActiveMapContainerCount: () => 0,
        } as any;

        const tab = new SettingsTab(app, pluginStub);
        attachObsidianDomHelpers(tab.containerEl);
        document.body.appendChild(tab.containerEl);

        const hadCreateFragment = 'createFragment' in globalThis;
        const prevCreateFragment = (globalThis as any).createFragment;
        (globalThis as any).createFragment = (
            cb?: (frag: DocumentFragment) => void,
        ) => {
            const frag = document.createDocumentFragment();
            const anyFrag = frag as any;
            anyFrag.appendText = (text: string) => {
                frag.appendChild(document.createTextNode(text));
            };
            anyFrag.createDiv = (
                opts?: string | { cls?: string; text?: string },
            ) => {
                const div = attachObsidianDomHelpers(
                    document.createElement('div'),
                );
                if (typeof opts === 'string' && opts)
                    (div as any).addClass(opts);
                else if (opts && typeof opts === 'object') {
                    if (opts.cls) (div as any).addClass(opts.cls);
                    if (opts.text) div.textContent = opts.text;
                }
                frag.appendChild(div);
                return div;
            };
            anyFrag.createEl = (
                tag: string,
                opts?: { cls?: string; text?: string; href?: string },
            ) => {
                const el = attachObsidianDomHelpers(
                    document.createElement(tag),
                );
                if (opts?.cls) (el as any).addClass(opts.cls);
                if (opts?.text) el.textContent = opts.text;
                if (opts?.href) el.setAttribute('href', opts.href);
                frag.appendChild(el);
                return el;
            };
            cb?.(frag);
            return frag;
        };

        const displaySpy = vi.spyOn(tab, 'display');
        try {
            tab.display();
            expect(displaySpy).toHaveBeenCalledTimes(1);

            const hostEl = tab.containerEl.querySelector('.mv-debug-log-host');
            expect(hostEl).not.toBeNull();
            expect(hostEl?.querySelector('.mv-debug-log-panel')).toBeNull();

            // Locate the real rendered "Debug logs (advanced)" toggle input
            const settingItems = Array.from(
                tab.containerEl.querySelectorAll('.setting-item'),
            );
            const debugSetting = settingItems.find((item) =>
                item.textContent?.includes('Debug logs (advanced)'),
            );
            const toggleInput = debugSetting?.querySelector(
                'input[type="checkbox"]',
            ) as HTMLInputElement | null;
            expect(toggleInput).not.toBeNull();

            // Flip toggle ON -> updates .mv-debug-log-host in place, NEVER re-calls display()
            toggleInput!.checked = true;
            toggleInput!.dispatchEvent(new Event('change'));
            await new Promise((r) => setTimeout(r, 0));

            expect(pluginStub.settings.debug).toBe(true);
            expect(isDebugEnabled()).toBe(true);
            expect(hostEl?.querySelector('.mv-debug-log-panel')).not.toBeNull();
            expect(displaySpy).toHaveBeenCalledTimes(1);

            // Detach from document without calling hide() -> next flush auto-unsubscribes
            tab.containerEl.remove();
            logError('detached', 'after-detach-1');
            expect(queuedFrames).toHaveLength(1);
            queuedFrames[0](16);

            // Subsequent logs no longer schedule any frames because listener auto-unsubscribed
            logError('detached', 'after-detach-2');
            expect(queuedFrames).toHaveLength(1);

            // Re-attach and flip toggle OFF -> removes panel in place without re-calling display()
            document.body.appendChild(tab.containerEl);
            toggleInput!.checked = false;
            toggleInput!.dispatchEvent(new Event('change'));
            await new Promise((r) => setTimeout(r, 0));

            expect(pluginStub.settings.debug).toBe(false);
            expect(isDebugEnabled()).toBe(false);
            expect(hostEl?.querySelector('.mv-debug-log-panel')).toBeNull();
            expect(displaySpy).toHaveBeenCalledTimes(1);
        } finally {
            tab.hide();
            tab.containerEl.remove();
            if (hadCreateFragment) {
                (globalThis as any).createFragment = prevCreateFragment;
            } else {
                delete (globalThis as any).createFragment;
            }
        }
    });
});

describe('iOS embed hardening, safeDeepClone, loadSettings & collapsible IDs', () => {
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

    it('MapContainer.onOpen() succeeds via cloneMapState() when structuredClone is undefined AND with real non-cloneable Svelte-like Proxy defaultState', async () => {
        const originalStructuredClone = globalThis.structuredClone;

        const runOpen = async (useProxyState: boolean) => {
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
            if (useProxyState) {
                const proxiedState = new Proxy(
                    {
                        ...DEFAULT_SETTINGS.defaultState,
                        mapCenter: new Proxy(
                            { lat: -26.5, lng: 29.2 },
                            {},
                        ) as unknown as GeoLatLng,
                        hiddenLayers: new Proxy(['layer-a'], {}),
                    },
                    {},
                );
                // Confirm real native structuredClone actually rejects this Proxy
                expect(() => originalStructuredClone(proxiedState)).toThrow();
                container.defaultState = proxiedState;
            }
            await container.onOpen();
            expect(container.state).not.toBe(container.defaultState);
            expect(container.state.mapCenter).toBeInstanceOf(GeoLatLng);
            container.onClose();
        };

        try {
            // Case 1: structuredClone is undefined (older WebKit)
            (globalThis as any).structuredClone = undefined;
            await expect(runOpen(false)).resolves.toBeUndefined();

            // Case 2: native structuredClone present, defaultState is a real non-cloneable Proxy
            globalThis.structuredClone = originalStructuredClone;
            await expect(runOpen(true)).resolves.toBeUndefined();
        } finally {
            globalThis.structuredClone = originalStructuredClone;
        }
    });

    it('cloneMapState handles null/undefined, NaN mapCenter, and Proxy inputs safely', () => {
        expect(cloneMapState(null as unknown as MapState)).toBeNull();
        expect(cloneMapState(undefined as unknown as MapState)).toBeUndefined();

        const malformed = {
            ...DEFAULT_SETTINGS.defaultState,
            mapCenter: {
                lat: Number.NaN,
                lng: 28.0,
            } as unknown as GeoLatLng,
        };
        const clonedMalformed = cloneMapState(malformed);
        expect(clonedMalformed.mapCenter).toBeNull();

        const proxyState = new Proxy(
            {
                ...DEFAULT_SETTINGS.defaultState,
                mapCenter: { lat: -26.2, lng: 28.0 } as unknown as GeoLatLng,
            },
            {},
        );
        const clonedProxy = cloneMapState(proxyState);
        expect(clonedProxy.mapCenter).toBeInstanceOf(GeoLatLng);
        expect(clonedProxy.mapCenter.lat).toBeCloseTo(-26.2);
    });

    it('loadSettings normalizes plain-object mapCenter, preserves defaultState fields, and recovers from NaN mapCenter without structuredClone', async () => {
        const originalStructuredClone = globalThis.structuredClone;
        const app = new App();
        const plugin = new MapViewPlugin(app, { version: '6.2.0' } as any);

        try {
            (globalThis as any).structuredClone = undefined;

            // Case 1: persisted plain-object mapCenter + partial defaultState
            plugin.loadData = vi.fn(async () => ({
                defaultState: {
                    mapZoom: 9,
                    mapCenter: { lat: -26.55, lng: 29.18 },
                },
            }));
            await plugin.loadSettings();
            expect(plugin.settings.defaultState.mapZoom).toBe(9);
            expect(plugin.settings.defaultState.mapCenter).toBeInstanceOf(
                GeoLatLng,
            );
            expect(plugin.settings.defaultState.mapCenter.lat).toBeCloseTo(
                -26.55,
            );
            expect(plugin.settings.defaultState.chosenMapSource).toBe(
                DEFAULT_SETTINGS.defaultState.chosenMapSource,
            );

            // Case 2: malformed NaN mapCenter falls back to DEFAULT_SETTINGS.defaultState.mapCenter
            plugin.loadData = vi.fn(async () => ({
                defaultState: {
                    mapCenter: { lat: Number.NaN, lng: 'bad' },
                },
            }));
            await plugin.loadSettings();
            expect(plugin.settings.defaultState.mapCenter).toBeInstanceOf(
                GeoLatLng,
            );
            expect(plugin.settings.defaultState.mapCenter.lat).toBeCloseTo(
                DEFAULT_SETTINGS.defaultState.mapCenter.lat,
            );
        } finally {
            globalThis.structuredClone = originalStructuredClone;
        }
    });

    it('handles mapview error fallback, closed-before-error race, and geojson error fallback cleanly', async () => {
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
            const geojsonHandler = processors.get('geojson');
            expect(mapviewHandler).toBeDefined();
            expect(geojsonHandler).toBeDefined();

            const modalOpenSpy = vi
                .spyOn(DebugLogModal.prototype, 'open')
                .mockImplementation(() => undefined);

            // 1. Live mapview open error renders diagnostic card with redacted URL
            vi.spyOn(EmbeddedMap.prototype, 'open').mockRejectedValueOnce(
                new Error(
                    'WebKit DataCloneError on https://api.test/tiles?key=topsecret',
                ),
            );
            const el = attachObsidianDomHelpers(document.createElement('div'));
            el.createDiv('stale-child');
            const ctx = {
                sourcePath: 'Field/Note.md',
                addChild: vi.fn(),
                getSectionInfo: vi.fn(() => ({ lineStart: 4, lineEnd: 10 })),
            };

            await expect(
                mapviewHandler!(
                    JSON.stringify({ name: 'Test Embed', mapZoom: 12 }),
                    el,
                    ctx,
                ),
            ).resolves.toBeUndefined();

            const errorBox = el.querySelector('.mv-embed-error-box');
            expect(errorBox).not.toBeNull();
            expect(errorBox?.textContent).toContain('key=[REDACTED]');
            expect(errorBox?.textContent).not.toContain('topsecret');
            (
                el.querySelector('.mv-embed-error-btn') as HTMLButtonElement
            ).click();
            expect(modalOpenSpy).toHaveBeenCalledTimes(1);

            // 2. Closed-before-error race skips rendering error box into unmounted container
            const unmountedEl = attachObsidianDomHelpers(
                document.createElement('div'),
            );
            vi.spyOn(EmbeddedMap.prototype, 'open').mockImplementationOnce(
                async function (this: EmbeddedMap) {
                    this.close();
                    throw new Error('Late rejection after unmount');
                },
            );
            await expect(
                mapviewHandler!(
                    JSON.stringify({ name: 'Race Embed', mapZoom: 10 }),
                    unmountedEl,
                    ctx,
                ),
            ).resolves.toBeUndefined();
            expect(unmountedEl.querySelector('.mv-embed-error-box')).toBeNull();

            // 3. geojson processor error renders diagnostic card cleanly without throwing
            const geoEl = attachObsidianDomHelpers(
                document.createElement('div'),
            );
            vi.spyOn(EmbeddedMap.prototype, 'open').mockRejectedValueOnce(
                new Error('GeoJSON layer init failed'),
            );
            await expect(
                geojsonHandler!('{"type":"FeatureCollection"}', geoEl, ctx),
            ).resolves.toBeUndefined();
            expect(geoEl.querySelector('.mv-embed-error-box')).not.toBeNull();
            expect(geoEl.textContent).toContain('GeoJSON layer init failed');
        } finally {
            if (hadActiveDoc) {
                (globalThis as any).activeDocument = prevActiveDoc;
            } else {
                delete (globalThis as any).activeDocument;
            }
        }
    });

    it('renderEmbeddedMapErrorBox escapes HTML and caps overly long messages at 400 chars', () => {
        const el = attachObsidianDomHelpers(document.createElement('div'));
        const onView = vi.fn();
        renderEmbeddedMapErrorBox(
            el,
            new Error('<script>alert(1)</script> ' + 'E'.repeat(1000)),
            onView,
        );
        expect(el.querySelector('script')).toBeNull();
        expect(el.textContent).toContain('<script>alert(1)</script>');
        const titleText =
            el.querySelector('.mv-embed-error-title')?.textContent ?? '';
        const prefix = 'Map View could not render this embedded map: ';
        expect(titleText.startsWith(prefix)).toBe(true);
        expect(titleText.length - prefix.length).toBeLessThanOrEqual(400);
        el.querySelector('button')?.click();
        expect(onView).toHaveBeenCalledTimes(1);
    });

    it('generateCollapsibleId produces unique IDs across rapid synchronous calls without crypto.randomUUID, and safeDeepClone handles missing structuredClone and Proxies', () => {
        const originalCrypto = globalThis.crypto;
        const originalStructuredClone = globalThis.structuredClone;
        vi.spyOn(Date, 'now').mockReturnValue(1700000000000);
        vi.spyOn(Math, 'random').mockReturnValue(0.123456789);
        Object.defineProperty(globalThis, 'crypto', {
            configurable: true,
            value: undefined,
        });

        try {
            const ids = new Set<string>();
            for (let i = 0; i < 20; i++) {
                const id = generateCollapsibleId();
                expect(id.startsWith('collapsible-')).toBe(true);
                ids.add(id);
            }
            expect(ids.size).toBe(20);

            (globalThis as any).structuredClone = undefined;
            const src = { nested: { list: [1, 2, 3] } };
            const clonedNoSc = safeDeepClone(src);
            expect(clonedNoSc).toEqual(src);
            expect(clonedNoSc).not.toBe(src);

            globalThis.structuredClone = originalStructuredClone;
            const proxied = new Proxy({ a: 1, b: [2, 3] }, {});
            expect(safeDeepClone(proxied)).toEqual({ a: 1, b: [2, 3] });
        } finally {
            Object.defineProperty(globalThis, 'crypto', {
                configurable: true,
                value: originalCrypto,
            });
            globalThis.structuredClone = originalStructuredClone;
        }
    });
});
