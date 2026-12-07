/**
 * @module debugLogModal
 *
 * Mobile-friendly Obsidian `Modal` for viewing, filtering, refreshing, clearing,
 * and copying structured Map View debug logs and environment diagnostics, plus
 * shared safe DOM helpers for inline settings previews, coalesced rendering,
 * and embedded-map error boxes.
 */

import { type App, Modal, Notice } from 'obsidian';
import {
    buildEnvironmentDiagnostics,
    clearDebugLogs,
    copyTextToClipboard,
    type DebugLogEntry,
    type DebugLogFilter,
    type DiagnosticsPluginLike,
    formatDebugLogsAsText,
    getDebugLogs,
    isDebugEnabled,
    redactSensitiveText,
    subscribeDebugLogs,
} from 'src/debugLog';

/** Maximum character length displayed inside an inline embedded-map error card. */
const MAX_EMBED_ERROR_MESSAGE_LENGTH = 400;

/** Distance in pixels from the bottom scroll edge considered "pinned to bottom". */
const AUTO_SCROLL_BOTTOM_THRESHOLD_PX = 24;

/** Fallback debounce interval when `requestAnimationFrame` is unavailable. */
const FALLBACK_RENDER_COALESCE_MS = 50;

/** Options controlling how {@link renderDebugLogEntries} formats a log list. */
export interface RenderDebugLogOptions {
    /** Optional maximum number of latest entries to render (defaults to all provided entries). */
    maxEntries?: number;
    /** Optional empty-state message shown when `entries` is empty. */
    emptyHint?: string;
    /** When `true`, forces scrolling to the latest entry (e.g. initial render or filter change). */
    isInitial?: boolean;
}

/** Handle returned by {@link createCoalescedScheduler}. */
export interface CoalescedScheduler {
    /** Queues one deferred invocation of `callback` if not already scheduled. */
    schedule: () => void;
    /** Cancels any pending scheduled invocation cleanly. */
    cancel: () => void;
}

/**
 * Creates a frame-coalescing scheduler backed by `requestAnimationFrame` (or a
 * 50ms `setTimeout` fallback in headless environments) so rapid log bursts
 * rebuild DOM views at most once per animation frame.
 *
 * @param callback Render callback executed once per coalesced window.
 * @returns {@link CoalescedScheduler} handle with `schedule()` and `cancel()`.
 */
export function createCoalescedScheduler(
    callback: () => void,
): CoalescedScheduler {
    let rafId: number | null = null;
    let timerId: number | null = null;

    const schedule = (): void => {
        if (rafId !== null || timerId !== null) {
            return;
        }
        if (
            typeof window !== 'undefined' &&
            typeof window.requestAnimationFrame === 'function'
        ) {
            rafId = window.requestAnimationFrame(() => {
                rafId = null;
                callback();
            });
        } else if (typeof window !== 'undefined') {
            timerId = window.setTimeout(() => {
                timerId = null;
                callback();
            }, FALLBACK_RENDER_COALESCE_MS);
        } else {
            callback();
        }
    };

    const cancel = (): void => {
        if (
            rafId !== null &&
            typeof window !== 'undefined' &&
            typeof window.cancelAnimationFrame === 'function'
        ) {
            window.cancelAnimationFrame(rafId);
        }
        rafId = null;
        if (timerId !== null && typeof window !== 'undefined') {
            window.clearTimeout(timerId);
            timerId = null;
        }
    };

    return { schedule, cancel };
}

/**
 * Formats an ISO-8601 timestamp string as compact `HH:MM:SS.mmm` for narrow mobile screens.
 *
 * @param isoTimestamp ISO-8601 UTC timestamp string.
 * @returns Compact time string (falls back to `isoTimestamp` if unparseable).
 */
function formatShortTimestamp(isoTimestamp: string): string {
    const tIdx = isoTimestamp.indexOf('T');
    if (tIdx >= 0) {
        return isoTimestamp.slice(tIdx + 1).replace(/Z$/, '');
    }
    return isoTimestamp;
}

/**
 * Safely renders structured {@link DebugLogEntry} items into `containerEl` using
 * DOM creation helpers and `textContent` only (never `innerHTML`).
 *
 * Preserves the user's current scroll position when reading earlier entries,
 * only auto-scrolling to the bottom on initial render or when already within
 * {@link AUTO_SCROLL_BOTTOM_THRESHOLD_PX} pixels of the bottom.
 *
 * @param containerEl Target scrollable container element to clear and populate.
 * @param entries Chronological list of entries to render.
 * @param options Optional display truncation, empty-state hint, and auto-scroll settings.
 */
export function renderDebugLogEntries(
    containerEl: HTMLElement,
    entries: DebugLogEntry[],
    options: RenderDebugLogOptions = {},
): void {
    const distanceFromBottom =
        containerEl.scrollHeight -
        containerEl.scrollTop -
        containerEl.clientHeight;
    const shouldAutoScroll =
        options.isInitial === true ||
        distanceFromBottom <= AUTO_SCROLL_BOTTOM_THRESHOLD_PX;
    const previousScrollTop = containerEl.scrollTop;

    if (typeof containerEl.empty === 'function') {
        containerEl.empty();
    } else {
        containerEl.textContent = '';
    }

    const visibleEntries =
        options.maxEntries && entries.length > options.maxEntries
            ? entries.slice(entries.length - options.maxEntries)
            : entries;

    if (visibleEntries.length === 0) {
        const emptyEl = containerEl.createDiv({ cls: 'mv-debug-empty' });
        emptyEl.textContent =
            options.emptyHint ??
            (isDebugEnabled()
                ? 'No debug log entries recorded yet.'
                : 'No warnings or errors recorded. Enable debug logs in settings to capture verbose lifecycle traces.');
        return;
    }

    if (options.maxEntries && entries.length > options.maxEntries) {
        const truncatedNote = containerEl.createDiv({
            cls: 'mv-debug-truncated-note',
        });
        truncatedNote.textContent = `Showing latest ${visibleEntries.length} of ${entries.length} entries. Open the fullscreen viewer or copy logs for the full history.`;
    }

    for (const entry of visibleEntries) {
        const row = containerEl.createDiv({
            cls: `mv-debug-log-entry mv-debug-entry-${entry.level}`,
        });

        const meta = row.createDiv({ cls: 'mv-debug-entry-meta' });
        const badge = meta.createSpan({
            cls: `mv-debug-level-badge mv-debug-level-${entry.level}`,
        });
        badge.textContent = entry.level.toUpperCase();

        const timeEl = meta.createSpan({ cls: 'mv-debug-entry-time' });
        timeEl.textContent = formatShortTimestamp(entry.timestamp);

        const scopeEl = meta.createSpan({ cls: 'mv-debug-entry-scope' });
        scopeEl.textContent = `[${entry.scope}]`;

        const msgEl = row.createDiv({ cls: 'mv-debug-entry-msg' });
        msgEl.textContent = entry.message;

        if (entry.details) {
            const detailsEl = row.createEl('pre', {
                cls: 'mv-debug-entry-details',
            });
            detailsEl.textContent = entry.details;
        }
    }

    if (shouldAutoScroll) {
        containerEl.scrollTop = containerEl.scrollHeight;
    } else {
        containerEl.scrollTop = previousScrollTop;
    }
}

/**
 * Renders a non-destructive inline diagnostic card inside an embedded map code
 * block container whenever rendering fails, preventing an unexplained blank
 * black rectangle on iOS or desktop.
 *
 * @param el Code-block container element owned by Obsidian's Markdown post-processor.
 * @param error Thrown error or rejection reason.
 * @param onViewLogs Callback invoked when the user taps "View debug logs".
 */
export function renderEmbeddedMapErrorBox(
    el: HTMLElement,
    error: unknown,
    onViewLogs: () => void,
): void {
    if (typeof el.empty === 'function') {
        el.empty();
    } else {
        el.textContent = '';
    }

    const rawMessage =
        error instanceof Error
            ? error.message || error.name
            : typeof error === 'string'
              ? error
              : 'Unknown error';
    const redacted = redactSensitiveText(rawMessage);
    const safeMessage =
        redacted.length > MAX_EMBED_ERROR_MESSAGE_LENGTH
            ? redacted.slice(0, MAX_EMBED_ERROR_MESSAGE_LENGTH - 1) + '…'
            : redacted;

    const box = el.createDiv({ cls: 'mv-embed-error-box' });

    const titleEl = box.createDiv({ cls: 'mv-embed-error-title' });
    titleEl.textContent = `Map View could not render this embedded map: ${safeMessage}`;

    const actionsEl = box.createDiv({ cls: 'mv-embed-error-actions' });

    const btn = actionsEl.createEl('button', {
        cls: 'mv-embed-error-btn',
        attr: { type: 'button' },
    });
    btn.textContent = 'View debug logs';
    btn.addEventListener('click', () => {
        onViewLogs();
    });
}

/**
 * Fullscreen-friendly modal displaying Map View environment diagnostics and
 * live-updating structured debug logs with severity filters and one-tap copy.
 */
export class DebugLogModal extends Modal {
    private plugin: DiagnosticsPluginLike;
    private filter: DebugLogFilter = 'all';
    private unsubscribe: (() => void) | null = null;
    private renderScheduler: CoalescedScheduler | null = null;
    private envPreEl: HTMLPreElement | null = null;
    private logListEl: HTMLElement | null = null;
    private countBadgeEl: HTMLElement | null = null;
    private filterButtons = new Map<DebugLogFilter, HTMLButtonElement>();

    /**
     * Creates a debug log viewer modal bound to the active plugin instance.
     *
     * @param app Obsidian application instance.
     * @param plugin Active Map View plugin instance (or diagnostics stub).
     */
    constructor(app: App, plugin: DiagnosticsPluginLike) {
        super(app);
        this.plugin = plugin;
    }

    /**
     * Builds the modal header, collapsible environment diagnostics block,
     * filter/action toolbar, scrollable log list, and coalesced live buffer
     * subscription.
     */
    onOpen(): void {
        this.cleanupSubscription();

        const { contentEl } = this;
        contentEl.empty();
        this.modalEl?.addClass?.('mv-debug-log-modal');
        contentEl.addClass('mv-debug-log-modal-content');

        const headerEl = contentEl.createDiv({ cls: 'mv-debug-modal-header' });
        const titleEl = headerEl.createEl('h3', {
            cls: 'mv-debug-modal-title',
        });
        titleEl.textContent = 'Map View debug logs';

        this.countBadgeEl = headerEl.createSpan({
            cls: 'mv-debug-count-badge',
        });

        const envDetails = contentEl.createEl('details', {
            cls: 'mv-debug-env-details',
        });
        envDetails.open = true;
        const envSummaryEl = envDetails.createEl('summary', {
            cls: 'mv-debug-env-summary',
        });
        envSummaryEl.textContent = 'Environment diagnostics';
        this.envPreEl = envDetails.createEl('pre', {
            cls: 'mv-debug-env-pre',
        });

        const toolbarEl = contentEl.createDiv({ cls: 'mv-debug-toolbar' });
        const filtersEl = toolbarEl.createDiv({ cls: 'mv-debug-filter-group' });
        this.filterButtons.clear();

        const filterDefs: Array<{ id: DebugLogFilter; label: string }> = [
            { id: 'all', label: 'All' },
            { id: 'errors', label: 'Errors & warnings' },
            { id: 'debug', label: 'Debug & info' },
        ];
        for (const def of filterDefs) {
            const btn = filtersEl.createEl('button', {
                cls: 'mv-debug-filter-btn',
                attr: { type: 'button' },
            });
            btn.textContent = def.label;
            btn.addEventListener('click', () => {
                this.filter = def.id;
                this.updateFilterButtons();
                this.renderLogs(true);
            });
            this.filterButtons.set(def.id, btn);
        }

        const actionsEl = toolbarEl.createDiv({ cls: 'mv-debug-action-group' });
        const copyBtn = actionsEl.createEl('button', {
            cls: 'mod-cta mv-debug-action-btn',
            attr: { type: 'button' },
        });
        copyBtn.textContent = 'Copy logs';
        copyBtn.addEventListener('click', () => {
            void this.handleCopyLogs();
        });

        const refreshBtn = actionsEl.createEl('button', {
            cls: 'mv-debug-action-btn',
            attr: { type: 'button' },
        });
        refreshBtn.textContent = 'Refresh';
        refreshBtn.addEventListener('click', () => {
            this.renderEnvironment();
            this.renderLogs(true);
        });

        const clearBtn = actionsEl.createEl('button', {
            cls: 'mv-debug-action-btn',
            attr: { type: 'button' },
        });
        clearBtn.textContent = 'Clear';
        clearBtn.addEventListener('click', () => {
            clearDebugLogs();
            new Notice('Debug logs cleared.');
        });

        this.logListEl = contentEl.createDiv({ cls: 'mv-debug-log-viewer' });

        this.updateFilterButtons();
        this.renderEnvironment();
        this.renderLogs(true);

        this.renderScheduler = createCoalescedScheduler(() => {
            this.renderLogs(false);
        });
        this.unsubscribe = subscribeDebugLogs(() => {
            this.renderScheduler?.schedule();
        });
    }

    /**
     * Unsubscribes from live log buffer updates, cancels any queued animation
     * frame, and releases DOM references.
     */
    onClose(): void {
        this.cleanupSubscription();
        this.filterButtons.clear();
        this.envPreEl = null;
        this.logListEl = null;
        this.countBadgeEl = null;
        this.contentEl.empty();
    }

    private cleanupSubscription(): void {
        if (this.unsubscribe) {
            this.unsubscribe();
            this.unsubscribe = null;
        }
        if (this.renderScheduler) {
            this.renderScheduler.cancel();
            this.renderScheduler = null;
        }
    }

    private updateFilterButtons(): void {
        for (const [id, btn] of this.filterButtons) {
            btn.toggleClass('is-active', id === this.filter);
        }
    }

    private renderEnvironment(): void {
        if (!this.envPreEl) return;
        this.envPreEl.textContent = buildEnvironmentDiagnostics(
            this.app,
            this.plugin,
        );
    }

    private renderLogs(isInitial: boolean): void {
        if (!this.logListEl) return;
        const filtered = getDebugLogs(this.filter);
        const total = getDebugLogs('all').length;
        if (this.countBadgeEl) {
            this.countBadgeEl.textContent =
                this.filter === 'all'
                    ? `${total} entries`
                    : `${filtered.length} / ${total} entries`;
        }
        renderDebugLogEntries(this.logListEl, filtered, { isInitial });
    }

    private async handleCopyLogs(): Promise<void> {
        const envText = buildEnvironmentDiagnostics(this.app, this.plugin);
        const report = formatDebugLogsAsText(envText, this.filter);
        const ok = await copyTextToClipboard(report, this.contentEl.doc);
        if (ok) {
            new Notice('Copied Map View debug logs to clipboard.');
        } else {
            new Notice(
                'Could not access clipboard. Select and copy text from the log viewer manually.',
            );
        }
    }
}
