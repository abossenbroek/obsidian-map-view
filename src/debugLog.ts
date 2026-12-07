/**
 * @module debugLog
 *
 * Bounded, in-memory structured debug log store and environment diagnostics
 * helper for Map View. Always retains warnings and errors even when verbose
 * debug logging is disabled so recent failures are immediately visible on
 * iOS and desktop without requiring remote DevTools.
 */

import { type App, Platform } from 'obsidian';
import { isMobile } from 'src/utils';
import { isOpfsSupported, isOpfsWriteSupported } from 'src/vector/opfsSupport';

/** Maximum number of structured log entries retained in the ring buffer. */
export const MAX_DEBUG_LOG_ENTRIES = 500;

/** Maximum character length of a stored entry `message`. */
const MAX_MESSAGE_LENGTH = 1000;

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
    /(^|[?&#]|%3[fF]|%26)((?:key|api[_-]?key|apikey|x[_-]?api[_-]?key|subscription[_-]?key|app[_-]?code|x[_-]?amz[_-]?signature|x[_-]?amz[_-]?credential|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?id|sig|signature|auth|authorization|jwt|code|secret|api[_-]?secret|client[_-]?secret|private[_-]?key|password|passwd|pwd)(?:=|%3[dD]))((?:[^&#\s"'<>%]|%(?!26|23|20))+)/gi;
const URL_SIMPLE_USERINFO_RE = /(https?:\/\/)([^@\s/?#]+)@/gi;
const URL_SLASH_PASSWORD_USERINFO_RE =
    /(https?:\/\/)([^@\s/?#.:]+:[^@\s?#\d][^@\s?#]*[^@\s?#/])@([a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+)/gi;
const AUTH_HEADER_RE =
    /(\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey)\s+)?)([^\s"',;]+)/gi;
const X_API_KEY_HEADER_RE = /(\bX-Api-Key\s*:\s*)([^\s"',;]+)/gi;
const STANDALONE_BEARER_RE = /(\bBearer\s+)([A-Za-z0-9._~+/=-]{8,})/gi;
const STANDALONE_BASIC_RE =
    /(\bBasic\s+)([A-Za-z0-9+/]{8,}={0,2})(?=$|[\s"',;])/g;
const JSON_SECRET_FIELD_RE =
    /("(?:key|api[_-]?key|apikey|x[_-]?api[_-]?key|geocodingapikey|routinggraphhopperapikey|subscription[_-]?key|app[_-]?code|password|passwd|pwd|secret|api[_-]?secret|client[_-]?secret|private[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?id|sig|auth|authorization|credential|signature)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;
const SENSITIVE_OBJECT_KEY_RE =
    /^(?:key|api[_-]?key|apikey|x[_-]?api[_-]?key|geocodingapikey|routinggraphhopperapikey|subscription[_-]?key|app[_-]?code|password|passwd|pwd|secret|api[_-]?secret|client[_-]?secret|private[_-]?key|token|access[_-]?token|refresh[_-]?token|id[_-]?token|auth[_-]?token|session[_-]?id|sig|auth|authorization|credential|signature)$/i;

let debugEnabled = false;
let nextEntryId = 1;
const entries: DebugLogEntry[] = [];
const listeners = new Set<DebugLogListener>();

/**
 * Redacts query-parameter credentials, percent-encoded secret params, URL
 * userinfo (including single-part tokens and passwords containing `/`),
 * Authorization/X-Api-Key headers, Bearer/Basic tokens, and serialized JSON
 * secret fields before storing or displaying text.
 *
 * @param input Raw string that may contain URLs or credentials.
 * @returns Sanitized string with secret values replaced by `[REDACTED]`.
 */
export function redactSensitiveText(input: string): string {
    return input
        .replace(URL_SIMPLE_USERINFO_RE, '$1[REDACTED]@')
        .replace(URL_SLASH_PASSWORD_USERINFO_RE, '$1[REDACTED]@$3')
        .replace(QUERY_SECRET_RE, '$1$2[REDACTED]')
        .replace(AUTH_HEADER_RE, '$1[REDACTED]')
        .replace(X_API_KEY_HEADER_RE, '$1[REDACTED]')
        .replace(STANDALONE_BEARER_RE, '$1[REDACTED]')
        .replace(
            STANDALONE_BASIC_RE,
            (full: string, prefix: string, candidate: string) => {
                // Require Base64 credential shape (digit, '+', '/', '=', >= 24 chars,
                // or non-Title-Case mixed casing) so prose such as
                // "Basic authentication failed" or "Basic Authentication failed" is preserved.
                const hasBase64Signal =
                    candidate.length >= 24 ||
                    /[0-9+/=]/.test(candidate) ||
                    (/[A-Z]/.test(candidate) &&
                        /[a-z]/.test(candidate) &&
                        !/^[A-Z][a-z]+$/.test(candidate));
                if (!hasBase64Signal) {
                    return full;
                }
                return `${prefix}[REDACTED]`;
            },
        )
        .replace(JSON_SECRET_FIELD_RE, '$1[REDACTED]$3');
}

/**
 * Truncates `text` to `maxLength` characters with a clear suffix.
 *
 * @param text Sanitized text string to bound.
 * @param maxLength Maximum allowed length in characters.
 * @returns Bounded string of length at most `maxLength`.
 */
function truncateText(text: string, maxLength: number): string {
    if (text.length <= maxLength) {
        return text;
    }
    const suffix = '… [truncated]';
    return text.slice(0, Math.max(0, maxLength - suffix.length)) + suffix;
}

/**
 * Safely serializes an unknown value into a redacted, length-bounded detail string.
 *
 * Handles `Error` instances (including stack traces), sensitive object keys,
 * circular objects, `BigInt` values, and primitives without throwing.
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
        return truncateText(redactSensitiveText(combined), MAX_DETAIL_LENGTH);
    }

    if (typeof detail === 'string') {
        return truncateText(redactSensitiveText(detail), MAX_DETAIL_LENGTH);
    }

    if (detail === null) {
        return 'null';
    }

    if (
        typeof detail === 'number' ||
        typeof detail === 'boolean' ||
        typeof detail === 'bigint'
    ) {
        return truncateText(
            redactSensitiveText(String(detail)),
            MAX_DETAIL_LENGTH,
        );
    }

    if (typeof detail === 'symbol') {
        return truncateText(
            redactSensitiveText(detail.toString()),
            MAX_DETAIL_LENGTH,
        );
    }

    if (typeof detail === 'function') {
        return truncateText(
            redactSensitiveText(`[Function ${detail.name || 'anonymous'}]`),
            MAX_DETAIL_LENGTH,
        );
    }

    const seen = new WeakSet<object>();
    try {
        const serialized = JSON.stringify(
            detail,
            (key, value: unknown) => {
                if (
                    key &&
                    SENSITIVE_OBJECT_KEY_RE.test(key) &&
                    (typeof value === 'string' || typeof value === 'number')
                ) {
                    return '[REDACTED]';
                }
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
            return truncateText(
                redactSensitiveText(serialized),
                MAX_DETAIL_LENGTH,
            );
        }
    } catch {
        // Fall through to Object.prototype.toString fallback when a getter throws.
    }

    try {
        const tag = Object.prototype.toString.call(detail) as string;
        return truncateText(redactSensitiveText(tag), MAX_DETAIL_LENGTH);
    } catch {
        return '[Unserializable detail]';
    }
}

/**
 * Notifies all registered UI listeners that the log buffer changed, isolating
 * and reporting any listener exception so logging never fails callers.
 */
function notifyListeners(): void {
    for (const listener of [...listeners]) {
        try {
            listener();
        } catch (err: unknown) {
            console.error('Map View debug log listener error:', err);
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
 * `'warn'` and `'error'` entries are always stored and receive priority
 * retention: when the buffer reaches {@link MAX_DEBUG_LOG_ENTRIES}, the oldest
 * `'debug'` or `'info'` entry is evicted first. If all 500 slots are already
 * occupied by `'warn'`/`'error'` entries, incoming `'debug'`/`'info'` entries
 * are echoed to `console.debug` without evicting stored warnings/errors, while
 * incoming `'warn'`/`'error'` entries evict the oldest slot.
 *
 * @param level Severity level for the entry.
 * @param scope Subsystem scope tag (for example `embed:mapview`).
 * @param message Concise diagnostic message (URL secrets are automatically redacted).
 * @param detail Optional error, metadata object, or primitive to attach.
 * @returns The stored {@link DebugLogEntry}, or `null` if skipped because verbose debug mode is off or the buffer is saturated with warnings/errors.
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
    const safeMessage = truncateText(
        redactSensitiveText(String(message)),
        MAX_MESSAGE_LENGTH,
    );
    const safeDetails = formatDebugDetail(detail);

    const entry: DebugLogEntry = {
        id: nextEntryId++,
        timestamp: new Date().toISOString(),
        level,
        scope: safeScope,
        message: safeMessage,
        ...(safeDetails !== undefined ? { details: safeDetails } : {}),
    };

    let stored = true;
    if (entries.length >= MAX_DEBUG_LOG_ENTRIES) {
        const evictIdx = entries.findIndex(
            (existing) =>
                existing.level === 'debug' || existing.level === 'info',
        );
        if (evictIdx >= 0) {
            entries.splice(evictIdx, 1);
        } else if (level === 'warn' || level === 'error') {
            entries.splice(0, 1);
        } else {
            stored = false;
        }
    }
    if (stored) {
        entries.push(entry);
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

    if (stored) {
        notifyListeners();
        return entry;
    }
    return null;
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
 * @param app Optional Obsidian `App` instance used for mobile/environment detection.
 * @param plugin Optional Map View plugin instance (or lightweight diagnostics stub).
 * @returns Multi-line plain-text diagnostic summary.
 */
export function buildEnvironmentDiagnostics(
    app?: App | null,
    plugin?: DiagnosticsPluginLike | null,
): string {
    const version = plugin?.manifest?.version ?? 'unknown';
    const debugFlag = Boolean(plugin?.settings?.debug ?? debugEnabled);
    const mobileDetected = app ? isMobile(app) : Boolean(Platform.isMobile);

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
        `Platform: isMobile=${mobileDetected}, isIosApp=${Boolean(Platform.isIosApp)}, isDesktopApp=${Boolean(Platform.isDesktopApp)}`,
        `Viewport: ${viewport} | isSecureContext=${secureContext}`,
        `APIs: structuredClone=${structuredCloneType}, crypto.randomUUID=${randomUuidType}, OPFS(read=${opfsRead}, write=${opfsWrite})`,
        `State: mapSources=${mapSourcesCount}, activeMapContainers=${activeContainers}, layerCache=${layerCacheState}`,
    ].join('\n');
}

/**
 * Copies plain text to the system clipboard. Uses `navigator.clipboard.writeText`
 * when running in a secure context, and runs a synchronous hidden-`<textarea>`
 * selection fallback (preserving user activation, preventing iOS viewport zoom,
 * and restoring previous focus) when the context is non-secure or the async
 * Clipboard API rejects.
 *
 * @param text Plain-text payload to copy.
 * @param targetDoc Optional owning `Document` (defaults to Obsidian's `activeDocument`, then `window.document`).
 * @returns Promise resolving to `true` if copying succeeded, or `false` otherwise.
 */
export async function copyTextToClipboard(
    text: string,
    targetDoc?: Document,
): Promise<boolean> {
    const isSecure =
        typeof window === 'undefined' || window.isSecureContext === true;
    if (
        isSecure &&
        typeof navigator !== 'undefined' &&
        navigator.clipboard &&
        typeof navigator.clipboard.writeText === 'function'
    ) {
        try {
            await navigator.clipboard.writeText(text);
            return true;
        } catch {
            // Fall through to legacy textarea selection fallback.
        }
    }

    const doc =
        targetDoc ??
        (typeof activeDocument !== 'undefined'
            ? activeDocument
            : typeof window !== 'undefined' && window.document
              ? window.document
              : null);
    if (!doc?.body) {
        return false;
    }

    const previouslyFocused = doc.activeElement as HTMLElement | null;
    const textarea = doc.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.className = 'mv-clipboard-fallback';
    doc.body.appendChild(textarea);

    try {
        textarea.focus({ preventScroll: true });
        textarea.select();
        const selection = doc.defaultView?.getSelection?.();
        if (selection && typeof doc.createRange === 'function') {
            const range = doc.createRange();
            range.selectNodeContents(textarea);
            selection.removeAllRanges();
            selection.addRange(range);
        }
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
        if (
            previouslyFocused &&
            previouslyFocused !== textarea &&
            typeof previouslyFocused.focus === 'function'
        ) {
            try {
                previouslyFocused.focus({ preventScroll: true });
            } catch {
                // Ignore focus-restoration errors on detached elements.
            }
        }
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
