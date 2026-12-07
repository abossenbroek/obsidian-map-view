/**
 * @module debugLog
 *
 * Bounded, in-memory structured debug log store and environment diagnostics
 * helper for Map View. Always retains warnings and errors even when verbose
 * debug logging is disabled so recent failures are immediately visible on
 * iOS and desktop without requiring remote DevTools.
 */

import { type App, Platform } from 'obsidian';
import { isOpfsSupported, isOpfsWriteSupported } from 'src/vector/opfsSupport';

/** Maximum number of structured log entries retained in the ring buffer. */
export const MAX_DEBUG_LOG_ENTRIES = 500;

/** Maximum character length of a formatted entry `details` payload. */
const MAX_DETAIL_LENGTH = 1500;

/** Severity level for a structured debug log entry. */
export type DebugLogLevel = 'debug' | 'info' | 'warn' | 'error';

/** Filter category supported by {@link getDebugLogs} and {@link formatDebugLogsAsText}. */
export type DebugLogFilter = 'all' | 'errors' | 'debug';

/** Structured record stored in the bounded debug log ring buffer. */
export interface DebugLogEntry {
    /** Monotonically increasing entry identifier. */
    id: number;
    /** ISO-8601 UTC timestamp when the entry was recorded. */
    timestamp: string;
    /** Severity level (`debug`, `info`, `warn`, or `error`). */
    level: DebugLogLevel;
    /** Short subsystem scope identifier (for example `embed:mapview` or `map:open`). */
    scope: string;
    /** Human-readable redacted message string. */
    message: string;
    /** Optional serialized detail or stack trace (redacted and truncated). */
    details?: string;
}

/** Listener callback invoked whenever the log buffer changes. */
export type DebugLogListener = () => void;

/** Minimal plugin shape consumed by {@link buildEnvironmentDiagnostics}. */
export interface DiagnosticsPluginLike {
    /** Plugin manifest metadata (used for version reporting). */
    manifest?: { version?: string };
    /** Active plugin settings subset inspected for diagnostics. */
    settings?: {
        debug?: boolean;
        mapSources?: unknown[];
    };
    /** Global layer cache reference, or `null` before initialization finishes. */
    layerCache?: { size?: number } | null;
    /** Returns the number of currently tracked `MapContainer` instances. */
    getActiveMapContainerCount?: () => number;
}

// Note: All redaction regexes intentionally avoid lookbehind assertions
// (`(?<=` / `(?<!`) for iOS < 16.4 Safari / WKWebView compatibility.
const QUERY_SECRET_RE =
    /([?&#](?:key|api[_-]?key|apikey|token|access[_-]?token|auth[_-]?token|auth|secret|password|passwd|pwd|client[_-]?secret|session[_-]?id|sig|signature)=)([^&#\s"'<>]+)/gi;
const URL_BASIC_AUTH_RE = /(https?:\/\/)([^:@\s/]+):([^@\s/]+)@/gi;
const AUTH_SCHEME_TOKEN_RE =
    /(\b(?:Bearer|Basic)\s+)([A-Za-z0-9._~+/=-]{6,})/gi;

let debugEnabled = false;
let nextEntryId = 1;
const entries: DebugLogEntry[] = [];
const listeners = new Set<DebugLogListener>();

/**
 * Redacts query-parameter credentials, basic-auth URL userinfo, and Bearer/Basic
 * authorization tokens from a text string before storing or printing it.
 *
 * @param input Raw string that may contain URLs or credentials.
 * @returns Sanitized string with secret values replaced by `[REDACTED]`.
 */
export function redactSensitiveText(input: string): string {
    return input
        .replace(QUERY_SECRET_RE, '$1[REDACTED]')
        .replace(URL_BASIC_AUTH_RE, '$1[REDACTED]:[REDACTED]@')
        .replace(AUTH_SCHEME_TOKEN_RE, '$1[REDACTED]');
}

/**
 * Truncates `text` to {@link MAX_DETAIL_LENGTH} characters with a clear suffix.
 *
 * @param text Sanitized text string to bound.
 * @returns Bounded string of length at most {@link MAX_DETAIL_LENGTH}.
 */
function truncateDetail(text: string): string {
    if (text.length <= MAX_DETAIL_LENGTH) {
        return text;
    }
    const suffix = '… [truncated]';
    return text.slice(0, MAX_DETAIL_LENGTH - suffix.length) + suffix;
}

/**
 * Safely serializes an unknown value into a redacted, length-bounded detail string.
 *
 * Handles `Error` instances (including stack traces), circular objects, `BigInt`
 * values, and primitives without throwing.
 *
 * @param detail Arbitrary diagnostic payload attached to a log call.
 * @returns Redacted, truncated string representation, or `undefined` when `detail` is `undefined`.
 */
export function formatDebugDetail(detail: unknown): string | undefined {
    if (detail === undefined) {
        return undefined;
    }

    if (detail instanceof Error) {
        const name = detail.name || 'Error';
        const msg = detail.message || '';
        const header = msg ? `${name}: ${msg}` : name;
        const stack = typeof detail.stack === 'string' ? detail.stack : '';
        let combined = header;
        if (stack) {
            combined = stack.startsWith(header) ? stack : `${header}\n${stack}`;
        }
        return truncateDetail(redactSensitiveText(combined));
    }

    if (typeof detail === 'string') {
        return truncateDetail(redactSensitiveText(detail));
    }

    if (detail === null) {
        return 'null';
    }

    if (
        typeof detail === 'number' ||
        typeof detail === 'boolean' ||
        typeof detail === 'bigint'
    ) {
        return truncateDetail(redactSensitiveText(String(detail)));
    }

    if (typeof detail === 'symbol') {
        return truncateDetail(redactSensitiveText(detail.toString()));
    }

    if (typeof detail === 'function') {
        return truncateDetail(
            redactSensitiveText(`[Function ${detail.name || 'anonymous'}]`),
        );
    }

    const seen = new WeakSet<object>();
    try {
        const serialized = JSON.stringify(
            detail,
            (_key, value: unknown) => {
                if (typeof value === 'bigint') {
                    return value.toString();
                }
                if (value instanceof Error) {
                    return {
                        name: value.name || 'Error',
                        message: value.message,
                        stack: value.stack,
                    };
                }
                if (typeof value === 'object' && value !== null) {
                    if (seen.has(value)) {
                        return '[Circular]';
                    }
                    seen.add(value);
                }
                return value;
            },
            2,
        );
        if (typeof serialized === 'string') {
            return truncateDetail(redactSensitiveText(serialized));
        }
    } catch {
        // Fall through to String() fallback when a getter or exotic host object throws.
    }

    try {
        const tag = Object.prototype.toString.call(detail) as string;
        return truncateDetail(redactSensitiveText(tag));
    } catch {
        return '[Unserializable detail]';
    }
}

/**
 * Notifies all registered UI listeners that the log buffer changed.
 */
function notifyListeners(): void {
    for (const listener of [...listeners]) {
        try {
            listener();
        } catch {
            // Isolate UI listener errors so logging never crashes callers.
        }
    }
}

/**
 * Returns whether verbose `'debug'` and `'info'` logging is currently enabled.
 *
 * @returns `true` when `settings.debug` is active.
 */
export function isDebugEnabled(): boolean {
    return debugEnabled;
}

/**
 * Updates whether verbose `'debug'` and `'info'` entries are recorded.
 *
 * Note that `'warn'` and `'error'` entries are always captured regardless of
 * this flag so unexpected failures remain visible if debug mode is turned on later.
 *
 * @param enabled Whether verbose debug logging should be active.
 */
export function setDebugEnabled(enabled: boolean): void {
    debugEnabled = Boolean(enabled);
}

/**
 * Records a structured debug log entry in the bounded ring buffer and echoes it
 * to the corresponding `console` method.
 *
 * `'warn'` and `'error'` entries are always stored. `'debug'` and `'info'`
 * entries are only recorded when {@link isDebugEnabled} is `true`.
 *
 * @param level Severity level for the entry.
 * @param scope Subsystem scope tag (for example `embed:mapview`).
 * @param message Concise diagnostic message (URL secrets are automatically redacted).
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}, or `null` if skipped because verbose debug mode is off.
 */
export function debugLog(
    level: DebugLogLevel,
    scope: string,
    message: string,
    detail?: unknown,
): DebugLogEntry | null {
    if (!debugEnabled && (level === 'debug' || level === 'info')) {
        return null;
    }

    const safeScope = scope || 'general';
    const safeMessage = redactSensitiveText(String(message));
    const safeDetails = formatDebugDetail(detail);

    const entry: DebugLogEntry = {
        id: nextEntryId++,
        timestamp: new Date().toISOString(),
        level,
        scope: safeScope,
        message: safeMessage,
        ...(safeDetails !== undefined ? { details: safeDetails } : {}),
    };

    entries.push(entry);
    if (entries.length > MAX_DEBUG_LOG_ENTRIES) {
        entries.splice(0, entries.length - MAX_DEBUG_LOG_ENTRIES);
    }

    const prefix = `[Map View][${safeScope}]`;
    if (level === 'error') {
        if (safeDetails !== undefined) {
            console.error(`${prefix} ${safeMessage}`, safeDetails);
        } else {
            console.error(prefix, safeMessage);
        }
    } else if (level === 'warn') {
        if (safeDetails !== undefined) {
            console.warn(`${prefix} ${safeMessage}`, safeDetails);
        } else {
            console.warn(prefix, safeMessage);
        }
    } else {
        const tag = level === 'info' ? `${prefix} [INFO]` : prefix;
        if (safeDetails !== undefined) {
            console.debug(`${tag} ${safeMessage}`, safeDetails);
        } else {
            console.debug(tag, safeMessage);
        }
    }

    notifyListeners();
    return entry;
}

/**
 * Convenience wrapper recording a `'debug'` entry when verbose debug mode is enabled.
 *
 * @param scope Subsystem scope tag.
 * @param message Concise diagnostic message.
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}, or `null` if debug mode is disabled.
 */
export function logDebug(
    scope: string,
    message: string,
    detail?: unknown,
): DebugLogEntry | null {
    return debugLog('debug', scope, message, detail);
}

/**
 * Convenience wrapper recording an `'info'` entry when verbose debug mode is enabled.
 *
 * @param scope Subsystem scope tag.
 * @param message Concise diagnostic message.
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}, or `null` if debug mode is disabled.
 */
export function logInfo(
    scope: string,
    message: string,
    detail?: unknown,
): DebugLogEntry | null {
    return debugLog('info', scope, message, detail);
}

/**
 * Convenience wrapper recording a `'warn'` entry (always retained regardless of debug flag).
 *
 * @param scope Subsystem scope tag.
 * @param message Concise warning message.
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}.
 */
export function logWarn(
    scope: string,
    message: string,
    detail?: unknown,
): DebugLogEntry | null {
    return debugLog('warn', scope, message, detail);
}

/**
 * Convenience wrapper recording an `'error'` entry (always retained regardless of debug flag).
 *
 * @param scope Subsystem scope tag.
 * @param message Concise error message.
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}.
 */
export function logError(
    scope: string,
    message: string,
    detail?: unknown,
): DebugLogEntry | null {
    return debugLog('error', scope, message, detail);
}

/**
 * Returns a shallow snapshot of buffered log entries matching `filter`.
 *
 * @param filter Optional filter: `'all'` (default), `'errors'` (`warn` + `error`), or `'debug'` (`debug` + `info`).
 * @returns Array of matching {@link DebugLogEntry} items in chronological order.
 */
export function getDebugLogs(filter: DebugLogFilter = 'all'): DebugLogEntry[] {
    if (filter === 'errors') {
        return entries.filter(
            (entry) => entry.level === 'error' || entry.level === 'warn',
        );
    }
    if (filter === 'debug') {
        return entries.filter(
            (entry) => entry.level === 'debug' || entry.level === 'info',
        );
    }
    return [...entries];
}

/**
 * Checks whether at least one `'warn'` or `'error'` entry is currently stored.
 *
 * @returns `true` if any warning or error has been captured.
 */
export function hasErrorOrWarningLogs(): boolean {
    return entries.some(
        (entry) => entry.level === 'error' || entry.level === 'warn',
    );
}

/**
 * Empties the in-memory debug log ring buffer and notifies active listeners.
 */
export function clearDebugLogs(): void {
    entries.length = 0;
    notifyListeners();
}

/**
 * Subscribes a callback to be invoked whenever entries are appended or cleared.
 *
 * @param listener Callback triggered on log buffer mutations.
 * @returns Idempotent unsubscribe function removing `listener`.
 */
export function subscribeDebugLogs(listener: DebugLogListener): () => void {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

/**
 * Formats buffered debug logs (optionally prefixed with an environment
 * diagnostics summary) as copy-ready plain text.
 *
 * @param envSummary Optional multi-line diagnostics summary returned by {@link buildEnvironmentDiagnostics}.
 * @param filter Optional severity filter (`'all'` by default).
 * @returns Plain-text diagnostic report suitable for clipboard export or bug reports.
 */
export function formatDebugLogsAsText(
    envSummary?: string,
    filter: DebugLogFilter = 'all',
): string {
    const sections: string[] = [];
    if (envSummary && envSummary.trim().length > 0) {
        sections.push(
            '=== Map View Environment Diagnostics ===',
            envSummary.trim(),
            '',
        );
    }

    const filtered = getDebugLogs(filter);
    sections.push(
        `=== Debug Logs (${filtered.length} entries, filter=${filter}) ===`,
    );
    if (filtered.length === 0) {
        sections.push('(no log entries)');
    } else {
        for (const entry of filtered) {
            const levelTag = entry.level.toUpperCase();
            sections.push(
                `[${entry.timestamp}] [${levelTag}] [${entry.scope}] ${entry.message}`,
            );
            if (entry.details) {
                const indented = entry.details
                    .split('\n')
                    .map((line) => `  ${line}`)
                    .join('\n');
                sections.push(indented);
            }
        }
    }
    return sections.join('\n');
}

/**
 * Builds a concise multi-line environment diagnostic summary capturing plugin
 * version, Obsidian platform flags, viewport geometry, WebView runtime API
 * support, OPFS capability, and live plugin state.
 *
 * @param _app Optional Obsidian `App` instance (reserved for future workspace diagnostics).
 * @param plugin Optional Map View plugin instance (or lightweight diagnostics stub).
 * @returns Multi-line plain-text diagnostic summary.
 */
export function buildEnvironmentDiagnostics(
    _app?: App | null,
    plugin?: DiagnosticsPluginLike | null,
): string {
    const version = plugin?.manifest?.version ?? 'unknown';
    const debugFlag = Boolean(plugin?.settings?.debug ?? debugEnabled);

    const hasWindow = typeof window !== 'undefined';
    const viewport = hasWindow
        ? `${window.innerWidth}x${window.innerHeight} @ ${window.devicePixelRatio || 1}x`
        : 'unavailable';
    const secureContext = hasWindow
        ? String(Boolean(window.isSecureContext))
        : 'unavailable';

    const structuredCloneType = typeof structuredClone;
    const randomUuidType =
        typeof crypto !== 'undefined' ? typeof crypto.randomUUID : 'undefined';
    const opfsRead = isOpfsSupported();
    const opfsWrite = isOpfsWriteSupported();

    const mapSourcesCount = Array.isArray(plugin?.settings?.mapSources)
        ? plugin.settings.mapSources.length
        : 'unknown';
    const activeContainers =
        typeof plugin?.getActiveMapContainerCount === 'function'
            ? plugin.getActiveMapContainerCount()
            : 'unknown';
    const layerCacheState = plugin?.layerCache
        ? `ready (${plugin.layerCache.size ?? 0} layers)`
        : 'not initialized';

    return [
        `Plugin: Map View v${version} (debug=${debugFlag ? 'on' : 'off'})`,
        `Platform: isMobile=${Boolean(Platform.isMobile)}, isIosApp=${Boolean(Platform.isIosApp)}, isDesktopApp=${Boolean(Platform.isDesktopApp)}`,
        `Viewport: ${viewport} | isSecureContext=${secureContext}`,
        `APIs: structuredClone=${structuredCloneType}, crypto.randomUUID=${randomUuidType}, OPFS(read=${opfsRead}, write=${opfsWrite})`,
        `State: mapSources=${mapSourcesCount}, activeMapContainers=${activeContainers}, layerCache=${layerCacheState}`,
    ].join('\n');
}

/**
 * Copies plain text to the system clipboard using `navigator.clipboard.writeText`
 * with an iOS-safe hidden `<textarea>` fallback when the async Clipboard API is
 * unavailable or rejects (such as non-secure WKWebView contexts).
 *
 * @param text Plain-text payload to copy.
 * @param targetDoc Optional owning `Document` (defaults to Obsidian's `activeDocument` for popout compatibility).
 * @returns Promise resolving to `true` if copying succeeded, or `false` otherwise.
 */
export async function copyTextToClipboard(
    text: string,
    targetDoc?: Document,
): Promise<boolean> {
    if (
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
    ) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to legacy textarea selection fallback for iOS WKWebView.
        }
    }

    const doc =
        targetDoc ??
        (typeof activeDocument !== 'undefined' ? activeDocument : null);
    if (!doc?.body) {
        return false;
    }

    const textarea = doc.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.className = 'mv-clipboard-fallback';
    doc.body.appendChild(textarea);

    try {
        textarea.focus();
        textarea.select();
        textarea.setSelectionRange(0, text.length);
        const execCopy = (
            doc as unknown as {
                execCommand?: (commandId: string) => boolean;
            }
        ).execCommand;
        return (
            typeof execCopy === 'function' &&
            Boolean(execCopy.call(doc, 'copy'))
        );
    } catch {
        return false;
    } finally {
        textarea.remove();
    }
}

/**
 * Disposes active log listeners and resets runtime debug state during plugin
 * unload (`MapViewPlugin.onunload`).
 *
 * @param clearEntries When `true`, also clears buffered log entries (default `false`).
 */
export function disposeDebugLogs(clearEntries: boolean = false): void {
    listeners.clear();
    debugEnabled = false;
    if (clearEntries) {
        entries.length = 0;
        nextEntryId = 1;
    }
}
