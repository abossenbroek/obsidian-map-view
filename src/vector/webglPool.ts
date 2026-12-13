/**
 * @module webglPool
 *
 * Manages a bounded LRU pool of live MapLibre GL WebGL contexts across full-page
 * and embedded maps so notes with 10+ embedded `mapview` blocks never exhaust
 * browser or WKWebView WebGL context limits (typically 8–16 contexts/page).
 *
 * @remarks
 * Key behavioral invariants:
 * - **Ref-Counted Per-Window `IntersectionObserver` Teardown**: creates at most one
 *   `IntersectionObserver` per owning `Window` realm (`observersByWindow` `WeakMap`),
 *   tracking observed elements via `observerRefCounts`. When the last client in a
 *   popout window releases or detaches (`refCount === 0`), the observer is immediately
 *   `disconnect()`ed and removed from `activeObservers`, `observerRefCounts`, and
 *   `observersByWindow`, preventing detached Obsidian popout `Window` memory leaks.
 * - **Priority-Ordered LRU Eviction**: when at capacity (`6` desktop / `4` mobile by
 *   default), evicts the oldest off-screen or hidden-tab client first, then the oldest
 *   embedded client, and only lastly a visible full-page map—snapshotting the canvas
 *   to a static `<img>` placeholder (`captureSnapshot: true`) before releasing WebGL.
 * - **WebGL Context Loss/Restore Slot Accounting**: {@link WebGLContextPool.notifyContextLost}
 *   frees the active pool slot and marks the client context-lost without invoking
 *   `evictWebGL()` (avoiding GPU readback on a dead context) while keeping registration
 *   intact; {@link WebGLContextPool.touch} ignores context-lost clients so interactions
 *   or viewport visibility callbacks never evict healthy active maps while the browser
 *   owns restoring the lost context; and {@link WebGLContextPool.notifyContextRestored}
 *   clears the context-lost flag and reclaims an active slot (evicting LRU victims if
 *   full) without calling `mountWebGL()` because the canvas context was restored in place.
 * - **Failed-Mount Slot Guard**: if `client.mountWebGL()` fails to leave
 *   `client.isWebGLActive() === true`, `acquire()` and `touch()` immediately evict
 *   the failed ID from `activeOrder` so pool capacity is never stranded.
 */

import { Platform } from 'obsidian';

/** Default concurrent WebGL context cap on Desktop Electron. */
export const DEFAULT_DESKTOP_WEBGL_CAP = 6;

/** Default concurrent WebGL context cap on Mobile iOS/Android WebViews. */
export const DEFAULT_MOBILE_WEBGL_CAP = 4;

/**
 * Contract implemented by each pooled vector basemap layer managed by {@link WebGLContextPool}.
 */
export interface WebGLPoolClient {
    /** Globally unique identifier for this basemap layer instance. */
    readonly id: string;
    /** Whether this layer belongs to an embedded map eligible for `IntersectionObserver` lazy mounting. */
    readonly isEmbedded?: boolean;
    /** Returns the DOM element observed for viewport visibility, or `null` if detached. */
    getContainerElement(): HTMLElement | null;
    /** Mounts (or re-hydrates) the live MapLibre GL WebGL context. */
    mountWebGL(): void;
    /**
     * Releases the WebGL context (`glMap.remove()`), optionally capturing a
     * static canvas PNG snapshot into the client's `<img>` placeholder first.
     *
     * Pass `captureSnapshot = false` during plugin unload (`disposeAll`) to
     * skip unnecessary GPU readbacks.
     *
     * @param captureSnapshot Whether to capture a PNG snapshot before removing WebGL (default `true`).
     * @returns Captured snapshot data URL, or `null` when skipped or unavailable.
     */
    evictWebGL(captureSnapshot?: boolean): string | null;
    /** Returns `true` when this client currently owns a live WebGL context. */
    isWebGLActive(): boolean;
}

/**
 * Configuration options for {@link WebGLContextPool}.
 */
export interface WebGLContextPoolOptions {
    /** Explicit maximum concurrent WebGL contexts (defaults to `6` desktop / `4` mobile). */
    maxActiveContexts?: number;
    /** `IntersectionObserver` rootMargin for pre-warming approaching embeds (default `'200px'`). */
    rootMargin?: string;
}

interface PoolEntry {
    client: WebGLPoolClient;
    visible: boolean;
    observedEl: HTMLElement | null;
    observer: IntersectionObserver | null;
    ownerWin: Window | null;
}

/**
 * Resolve the owning `Window` for a DOM element (popout-window safe).
 *
 * @param el Target DOM element.
 * @returns Owning `Window`, or `null` when unavailable.
 */
function resolveElementWindow(el: HTMLElement): Window | null {
    const ownerWin = el.ownerDocument?.defaultView;
    if (ownerWin) {
        return ownerWin;
    }
    return typeof window !== 'undefined' ? window : null;
}

/**
 * Checks whether an attached container element belongs to a hidden document or
 * display-none background tab (`offsetParent === null` when attached to body).
 *
 * @param el Container element returned by a pool client.
 * @returns `true` if the element appears hidden in a backgrounded/collapsed tab.
 */
function isElementHiddenInTab(el: HTMLElement | null): boolean {
    if (!el) return false;
    const ownerDoc = el.ownerDocument;
    if (ownerDoc?.hidden) {
        return true;
    }
    if (el.isConnected && el.style?.display === 'none') {
        return true;
    }
    // Note: in real browsers/Electron, backgrounded Obsidian tabs have display:none -> offsetParent === null.
    // Guard against JSDOM (where offsetParent is always null) by checking whether layout metrics exist.
    if (
        el.isConnected &&
        el.offsetParent === null &&
        el.getBoundingClientRect().width === 0 &&
        el.getBoundingClientRect().height === 0 &&
        ownerDoc?.body &&
        ownerDoc.body.offsetWidth > 0
    ) {
        return true;
    }
    return false;
}

/**
 * Bounded LRU pool coordinating live MapLibre GL WebGL contexts with optional
 * `IntersectionObserver` lazy hydration for embedded maps.
 */
export class WebGLContextPool {
    private readonly maxActiveContexts: number;
    private readonly rootMargin: string;
    private readonly entries = new Map<string, PoolEntry>();
    private readonly contextLostClients = new Set<string>();
    private readonly elementToId = new WeakMap<Element, string>();
    private activeOrder: string[] = [];
    private observersByWindow = new WeakMap<Window, IntersectionObserver>();
    private readonly activeObservers = new Set<IntersectionObserver>();
    private readonly observerRefCounts = new Map<
        IntersectionObserver,
        number
    >();

    /**
     * Creates a new `WebGLContextPool`.
     *
     * @param options Optional cap and `IntersectionObserver` configuration.
     */
    constructor(options: WebGLContextPoolOptions = {}) {
        const defaultCap = Platform.isMobile
            ? DEFAULT_MOBILE_WEBGL_CAP
            : DEFAULT_DESKTOP_WEBGL_CAP;
        this.maxActiveContexts = Math.max(
            1,
            Math.floor(options.maxActiveContexts ?? defaultCap),
        );
        this.rootMargin = options.rootMargin ?? '200px';
    }

    /**
     * Returns the configured maximum number of concurrent active WebGL contexts.
     *
     * @returns Maximum active WebGL context cap.
     */
    getMaxContexts(): number {
        return this.maxActiveContexts;
    }

    /**
     * Returns the current number of active WebGL contexts tracked by the pool.
     *
     * @returns Count of currently active clients.
     */
    getActiveCount(): number {
        return this.activeOrder.length;
    }

    /**
     * Returns a copy of the active client IDs ordered from least-recently-used
     * (index `0`) to most-recently-used (last index).
     *
     * @returns Ordered array of active client IDs.
     */
    getActiveIds(): string[] {
        return [...this.activeOrder];
    }

    /**
     * Checks whether `clientId` currently holds an active slot in the pool.
     *
     * @param clientId Client identifier to check.
     * @returns `true` if currently active; `false` otherwise.
     */
    isActive(clientId: string): boolean {
        return this.activeOrder.includes(clientId);
    }

    /**
     * Checks whether `clientId` is currently marked visible by the pool (e.g.
     * intersecting the viewport via `IntersectionObserver`).
     *
     * @param clientId Client identifier to check.
     * @returns `true` if registered and currently visible; `false` otherwise.
     */
    isVisible(clientId: string): boolean {
        return this.entries.get(clientId)?.visible ?? false;
    }

    /**
     * Checks whether `clientId` is currently registered with this pool (active or evicted).
     *
     * @param clientId Client identifier to check.
     * @returns `true` if registered; `false` otherwise.
     */
    has(clientId: string): boolean {
        return this.entries.has(clientId);
    }

    /**
     * Returns the total number of clients currently registered with the pool
     * (including both active and evicted/observing clients).
     *
     * @returns Count of registered clients.
     */
    getRegisteredCount(): number {
        return this.entries.size;
    }

    /**
     * Registers an embedded client with a ref-counted, per-window `IntersectionObserver`
     * so it mounts lazily once it scrolls near the viewport.
     *
     * @remarks
     * Resolves the container's owning `Window` (`el.ownerDocument?.defaultView`) so
     * Obsidian popout windows get their own realm-local observer whose ref-count is
     * incremented on `observe(el)` and torn down via `disconnect()` as soon as the
     * last client in that window unregisters (preventing popout `Window` leaks).
     * Proactively evicts off-screen embeds when pool utilization exceeds 50%. Falls
     * back to immediate {@link acquire} when `IntersectionObserver` is unavailable,
     * no container exists, or observing a detached realm throws.
     *
     * @param client Pool client representing an embedded map basemap or engine.
     */
    registerAndObserve(client: WebGLPoolClient): void {
        const existing = this.entries.get(client.id);
        const el = client.getContainerElement();
        if (!el) {
            if (existing) {
                this.detachObservation(existing);
            }
            this.acquire(client);
            return;
        }
        const ownerWin = resolveElementWindow(el);
        if (!ownerWin) {
            if (existing) {
                this.detachObservation(existing);
            }
            this.acquire(client);
            return;
        }
        if (
            existing &&
            existing.observedEl === el &&
            existing.ownerWin === ownerWin &&
            existing.observer
        ) {
            existing.client = client;
            this.elementToId.set(el, client.id);
            return;
        }
        if (existing) {
            this.detachObservation(existing);
        }
        const observer = this.ensureObserverForWindow(ownerWin);
        if (!observer) {
            this.acquire(client);
            return;
        }
        const entry: PoolEntry = {
            client,
            visible: false,
            observedEl: el,
            observer,
            ownerWin,
        };
        this.entries.set(client.id, entry);
        this.elementToId.set(el, client.id);
        try {
            observer.observe(el);
            this.observerRefCounts.set(
                observer,
                (this.observerRefCounts.get(observer) ?? 0) + 1,
            );
        } catch {
            entry.observedEl = null;
            entry.observer = null;
            entry.ownerWin = null;
            if (this.elementToId.get(el) === client.id) {
                this.elementToId.delete(el);
            }
            if ((this.observerRefCounts.get(observer) ?? 0) === 0) {
                try {
                    observer.disconnect();
                } catch {
                    // Ignore observer disconnect errors from detached realms.
                }
                this.activeObservers.delete(observer);
                this.observerRefCounts.delete(observer);
                if (this.observersByWindow.get(ownerWin) === observer) {
                    this.observersByWindow.delete(ownerWin);
                }
            }
            this.acquire(client);
        }
    }

    /**
     * Acquires an active WebGL slot for `client`, evicting the least-recently-used
     * off-screen/hidden client first if the pool is at capacity.
     *
     * @param client Pool client requesting a live WebGL context.
     */
    acquire(client: WebGLPoolClient): void {
        let entry = this.entries.get(client.id);
        if (!entry) {
            entry = {
                client,
                visible: true,
                observedEl: null,
                observer: null,
                ownerWin: null,
            };
            this.entries.set(client.id, entry);
        } else {
            entry.client = client;
            entry.visible = true;
        }

        if (this.activeOrder.includes(client.id)) {
            this.promote(client.id);
            if (!client.isWebGLActive()) {
                client.mountWebGL();
                if (!client.isWebGLActive()) {
                    this.activeOrder = this.activeOrder.filter(
                        (id) => id !== client.id,
                    );
                }
            }
            return;
        }

        while (this.activeOrder.length >= this.maxActiveContexts) {
            const victimId = this.pickEvictionCandidate(client.id);
            if (!victimId) {
                break;
            }
            this.evictById(victimId, true);
        }

        this.activeOrder.push(client.id);
        client.mountWebGL();
        // If mounting threw/failed, immediately free the pool slot instead of stranding it in activeOrder.
        if (!client.isWebGLActive()) {
            this.activeOrder = this.activeOrder.filter(
                (id) => id !== client.id,
            );
        } else {
            this.contextLostClients.delete(client.id);
        }
    }

    /**
     * Marks `clientId` as most-recently-used and transparently re-hydrates its
     * WebGL context if it had previously been evicted to a snapshot placeholder.
     *
     * Returns immediately without evicting any healthy active map while `clientId`
     * is marked context-lost (awaiting browser `webglcontextrestored`), because
     * `mountWebGL()` is a no-op during context loss.
     *
     * @param clientId Identifier of the interacted or newly visible client.
     */
    touch(clientId: string): void {
        if (this.contextLostClients.has(clientId)) {
            return;
        }
        const entry = this.entries.get(clientId);
        if (!entry) {
            return;
        }
        entry.visible = true;
        if (this.activeOrder.includes(clientId)) {
            this.promote(clientId);
            if (!entry.client.isWebGLActive()) {
                entry.client.mountWebGL();
                if (!entry.client.isWebGLActive()) {
                    this.activeOrder = this.activeOrder.filter(
                        (id) => id !== clientId,
                    );
                }
            }
            return;
        }
        this.acquire(entry.client);
    }

    /**
     * Notifies the pool that `clientId` has scrolled out of view. Evicts the
     * context immediately if `evictNow` is `true`, otherwise lowers its priority
     * so it is evicted first when another map needs a slot.
     *
     * @param clientId Client identifier that left the viewport.
     * @param evictNow When `true`, immediately snapshots and releases the WebGL context.
     */
    markOffscreen(clientId: string, evictNow: boolean = false): void {
        const entry = this.entries.get(clientId);
        if (!entry) return;
        entry.visible = false;
        if (evictNow && this.activeOrder.includes(clientId)) {
            this.evictById(clientId, true);
        }
    }

    /**
     * Notifies the pool that the browser fired `webglcontextlost` on `clientId`.
     *
     * @remarks
     * Removes `clientId` from `activeOrder` to free its pool slot cleanly WITHOUT
     * calling `client.evictWebGL()` (which would attempt a canvas readback on a lost
     * context) and WITHOUT removing its `entries` registration or `IntersectionObserver`
     * tracking, so a subsequent {@link notifyContextRestored} can reclaim a slot cleanly.
     *
     * @param clientId Identifier of the client whose WebGL context was lost.
     */
    notifyContextLost(clientId: string): void {
        if (!this.entries.has(clientId)) return;
        this.contextLostClients.add(clientId);
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
    }

    /**
     * Notifies the pool that the browser fired `webglcontextrestored` on `clientId`.
     *
     * @remarks
     * Clears `clientId`'s context-lost marker and re-adds it as most-recently-used
     * in `activeOrder` (evicting LRU victims via `pickEvictionCandidate` if the pool
     * reached capacity while the context was lost) WITHOUT invoking `client.mountWebGL()`,
     * because the browser restored the existing canvas WebGL context in place.
     *
     * @param clientId Identifier of the client whose WebGL context was restored.
     */
    notifyContextRestored(clientId: string): void {
        this.contextLostClients.delete(clientId);
        if (!this.entries.has(clientId)) return;
        if (this.activeOrder.includes(clientId)) {
            this.promote(clientId);
            return;
        }
        while (this.activeOrder.length >= this.maxActiveContexts) {
            const victimId = this.pickEvictionCandidate(clientId);
            if (!victimId) {
                break;
            }
            this.evictById(victimId, true);
        }
        this.activeOrder.push(clientId);
    }

    /**
     * Releases `clientId` completely from the pool, removes its active slot, and
     * decrements the owning window's `IntersectionObserver` ref-count (disconnecting
     * and deleting the observer immediately when the last client in that `Window`
     * unregisters so closed popout realms are garbage-collected).
     *
     * @param clientId Client identifier being torn down.
     */
    release(clientId: string): void {
        const entry = this.entries.get(clientId);
        if (entry) {
            this.detachObservation(entry);
        }
        this.entries.delete(clientId);
        this.contextLostClients.delete(clientId);
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
    }

    /**
     * Alias for {@link release} used by {@link MapEngine} during teardown.
     *
     * @param clientId Client identifier being unregistered.
     */
    unregister(clientId: string): void {
        this.release(clientId);
    }

    /**
     * Evicts every active WebGL client WITHOUT capturing GPU snapshots,
     * disconnects the `IntersectionObserver`, and resets all pool state
     * (invoked on plugin `onunload()`).
     */
    disposeAll(): void {
        const activeIds = [...this.activeOrder];
        for (const id of activeIds) {
            this.evictById(id, false);
        }
        for (const observer of this.activeObservers) {
            try {
                observer.disconnect();
            } catch {
                // Ignore observer disconnect errors during teardown.
            }
        }
        this.activeObservers.clear();
        this.observerRefCounts.clear();
        this.observersByWindow = new WeakMap<Window, IntersectionObserver>();
        this.entries.clear();
        this.contextLostClients.clear();
        this.activeOrder = [];
    }

    private detachObservation(entry: PoolEntry): void {
        const { observedEl, observer, ownerWin } = entry;
        entry.observedEl = null;
        entry.observer = null;
        entry.ownerWin = null;
        if (!observer) {
            return;
        }
        if (observedEl) {
            try {
                observer.unobserve(observedEl);
            } catch {
                // Ignore errors from closed or detached popout Window realms.
            }
            if (this.elementToId.get(observedEl) === entry.client.id) {
                this.elementToId.delete(observedEl);
            }
        }
        const prevCount = this.observerRefCounts.get(observer) ?? 0;
        const nextCount = Math.max(0, prevCount - 1);
        if (nextCount === 0) {
            try {
                observer.disconnect();
            } catch {
                // Ignore errors from closed or detached popout Window realms.
            }
            this.activeObservers.delete(observer);
            this.observerRefCounts.delete(observer);
            if (ownerWin && this.observersByWindow.get(ownerWin) === observer) {
                this.observersByWindow.delete(ownerWin);
            }
        } else {
            this.observerRefCounts.set(observer, nextCount);
        }
    }

    private ensureObserverForWindow(win: Window): IntersectionObserver | null {
        const existing = this.observersByWindow.get(win);
        if (existing) {
            return existing;
        }
        const winWithIo = win as Window & {
            IntersectionObserver?: typeof IntersectionObserver;
        };
        const ObserverCtor =
            typeof winWithIo.IntersectionObserver === 'function'
                ? winWithIo.IntersectionObserver
                : typeof IntersectionObserver === 'function'
                  ? IntersectionObserver
                  : null;
        if (!ObserverCtor) {
            return null;
        }
        const observer = new ObserverCtor(
            (records) => {
                for (const record of records) {
                    const id = this.elementToId.get(record.target);
                    if (!id) continue;
                    if (record.isIntersecting) {
                        this.touch(id);
                    } else {
                        // Evict off-screen embedded maps proactively once the pool is >50% utilized.
                        const shouldEvict =
                            this.activeOrder.length >
                            Math.max(1, Math.floor(this.maxActiveContexts / 2));
                        this.markOffscreen(id, shouldEvict);
                    }
                }
            },
            { rootMargin: this.rootMargin },
        );
        this.observersByWindow.set(win, observer);
        this.activeObservers.add(observer);
        return observer;
    }

    private promote(clientId: string): void {
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
        this.activeOrder.push(clientId);
    }

    private pickEvictionCandidate(excludeId: string): string | null {
        // 1. Prefer evicting the oldest off-screen or backgrounded/hidden-tab active client first.
        for (const id of this.activeOrder) {
            if (id === excludeId) continue;
            const entry = this.entries.get(id);
            if (
                entry &&
                (!entry.visible ||
                    isElementHiddenInTab(entry.client.getContainerElement()))
            ) {
                return id;
            }
        }
        // 2. Otherwise evict the oldest active embedded client before visible full-page views.
        for (const id of this.activeOrder) {
            if (id === excludeId) continue;
            const entry = this.entries.get(id);
            if (entry?.client.isEmbedded) {
                return id;
            }
        }
        // 3. Fallback: evict the overall least-recently-used active client.
        for (const id of this.activeOrder) {
            if (id !== excludeId) {
                return id;
            }
        }
        return null;
    }

    private evictById(clientId: string, captureSnapshot: boolean): void {
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
        const entry = this.entries.get(clientId);
        if (!entry) return;
        try {
            entry.client.evictWebGL(captureSnapshot);
        } catch (err) {
            console.warn(
                `Map View: error evicting WebGL context "${clientId}"`,
                err,
            );
        }
    }
}

let sharedWebGLPool: WebGLContextPool | null = null;

/**
 * Returns the process-wide singleton {@link WebGLContextPool}, lazily creating
 * it on first access.
 *
 * @returns Shared {@link WebGLContextPool} instance.
 */
export function getSharedWebGLContextPool(): WebGLContextPool {
    if (!sharedWebGLPool) {
        sharedWebGLPool = new WebGLContextPool();
    }
    return sharedWebGLPool;
}

/**
 * Disposes and resets the singleton {@link WebGLContextPool} during plugin teardown.
 */
export function disposeSharedWebGLContextPool(): void {
    sharedWebGLPool?.disposeAll();
    sharedWebGLPool = null;
}
