/**
 * @module webglPool
 *
 * Manages a bounded LRU pool of live MapLibre GL WebGL contexts across full-page
 * and embedded maps so notes with 10+ embedded `mapview` blocks never exhaust
 * browser or WKWebView WebGL context limits (typically 8-16 contexts/page).
 *
 * Uses `IntersectionObserver` to lazily mount embedded maps as they approach
 * the viewport and evicts least-recently-used contexts (preferring off-screen
 * embeds first) by instructing each client to snapshot its canvas to a static
 * `<img>` placeholder before releasing its WebGL context.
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
     * Captures a static canvas PNG snapshot (if available), displays the
     * lightweight `<img>` placeholder, and calls `glMap.remove()` to free WebGL.
     *
     * @returns Captured snapshot data URL, or `null` if no snapshot was produced.
     */
    evictWebGL(): string | null;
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
}

/**
 * Bounded LRU pool coordinating live MapLibre GL WebGL contexts with optional
 * `IntersectionObserver` lazy hydration for embedded maps.
 */
export class WebGLContextPool {
    private readonly maxActiveContexts: number;
    private readonly rootMargin: string;
    private readonly entries = new Map<string, PoolEntry>();
    private readonly elementToId = new WeakMap<Element, string>();
    private activeOrder: string[] = [];
    private observer: IntersectionObserver | null = null;
    private lastSnapshots = new Map<string, string>();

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
     * Returns the last captured snapshot data URL for an evicted client, if any.
     *
     * @param clientId Client identifier to look up.
     * @returns Captured PNG data URL, or `undefined`.
     */
    getLastSnapshot(clientId: string): string | undefined {
        return this.lastSnapshots.get(clientId);
    }

    /**
     * Registers an embedded client with `IntersectionObserver` so it mounts
     * lazily once it scrolls near the viewport. Falls back to immediate
     * {@link acquire} when `IntersectionObserver` is unavailable or no element exists.
     *
     * @param client Pool client representing an embedded map basemap.
     */
    registerAndObserve(client: WebGLPoolClient): void {
        const el = client.getContainerElement();
        if (!el || typeof IntersectionObserver === 'undefined') {
            this.acquire(client);
            return;
        }
        const existing = this.entries.get(client.id);
        if (existing?.observedEl && existing.observedEl !== el) {
            this.observer?.unobserve(existing.observedEl);
        }
        this.entries.set(client.id, {
            client,
            visible: false,
            observedEl: el,
        });
        this.elementToId.set(el, client.id);
        this.ensureObserver().observe(el);
    }

    /**
     * Acquires an active WebGL slot for `client`, evicting the least-recently-used
     * inactive/off-screen client first if the pool is at capacity.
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
            }
            return;
        }

        while (this.activeOrder.length >= this.maxActiveContexts) {
            const victimId = this.pickEvictionCandidate(client.id);
            if (!victimId) {
                break;
            }
            this.evictById(victimId);
        }

        this.activeOrder.push(client.id);
        client.mountWebGL();
    }

    /**
     * Marks `clientId` as most-recently-used and transparently re-hydrates its
     * WebGL context if it had previously been evicted to a snapshot placeholder.
     *
     * @param clientId Identifier of the interacted or newly visible client.
     */
    touch(clientId: string): void {
        const entry = this.entries.get(clientId);
        if (!entry) {
            return;
        }
        entry.visible = true;
        if (this.activeOrder.includes(clientId)) {
            this.promote(clientId);
            if (!entry.client.isWebGLActive()) {
                entry.client.mountWebGL();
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
            this.evictById(clientId);
        }
    }

    /**
     * Releases `clientId` completely from the pool and stops observing its DOM
     * container (invoked from `VectorBasemapLayer.onRemove()`).
     *
     * @param clientId Client identifier being torn down.
     */
    release(clientId: string): void {
        const entry = this.entries.get(clientId);
        if (entry?.observedEl) {
            this.observer?.unobserve(entry.observedEl);
        }
        this.entries.delete(clientId);
        this.lastSnapshots.delete(clientId);
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
    }

    /**
     * Evicts every active WebGL client, disconnects the `IntersectionObserver`,
     * and resets all pool state (invoked on plugin `onunload()`).
     */
    disposeAll(): void {
        const activeIds = [...this.activeOrder];
        for (const id of activeIds) {
            this.evictById(id);
        }
        this.observer?.disconnect();
        this.observer = null;
        this.entries.clear();
        this.activeOrder = [];
        this.lastSnapshots.clear();
    }

    private ensureObserver(): IntersectionObserver {
        if (!this.observer) {
            this.observer = new IntersectionObserver(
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
                                Math.max(
                                    1,
                                    Math.floor(this.maxActiveContexts / 2),
                                );
                            this.markOffscreen(id, shouldEvict);
                        }
                    }
                },
                { rootMargin: this.rootMargin },
            );
        }
        return this.observer;
    }

    private promote(clientId: string): void {
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
        this.activeOrder.push(clientId);
    }

    private pickEvictionCandidate(excludeId: string): string | null {
        // Prefer evicting the oldest off-screen active client first.
        for (const id of this.activeOrder) {
            if (id === excludeId) continue;
            const entry = this.entries.get(id);
            if (entry && !entry.visible) {
                return id;
            }
        }
        // Otherwise evict the oldest active embedded client before full-page views.
        for (const id of this.activeOrder) {
            if (id === excludeId) continue;
            const entry = this.entries.get(id);
            if (entry?.client.isEmbedded) {
                return id;
            }
        }
        // Fallback: evict the overall least-recently-used active client.
        for (const id of this.activeOrder) {
            if (id !== excludeId) {
                return id;
            }
        }
        return null;
    }

    private evictById(clientId: string): void {
        this.activeOrder = this.activeOrder.filter((id) => id !== clientId);
        const entry = this.entries.get(clientId);
        if (!entry) return;
        try {
            const snapshot = entry.client.evictWebGL();
            if (snapshot) {
                this.lastSnapshots.set(clientId, snapshot);
            }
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
