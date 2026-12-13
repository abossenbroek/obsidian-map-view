import { describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_DESKTOP_WEBGL_CAP,
    DEFAULT_MOBILE_WEBGL_CAP,
    WebGLContextPool,
    type WebGLPoolClient,
} from '../src/vector/webglPool';

function makeMockClient(
    id: string,
    isEmbedded: boolean = true,
    containerEl: HTMLElement = document.createElement('div'),
): WebGLPoolClient & {
    mountCount: number;
    evictCount: number;
    lastCaptureSnapshotArg: boolean | undefined;
    active: boolean;
} {
    const client = {
        id,
        isEmbedded,
        mountCount: 0,
        evictCount: 0,
        lastCaptureSnapshotArg: undefined as boolean | undefined,
        active: false,
        getContainerElement: () => containerEl,
        mountWebGL() {
            client.active = true;
            client.mountCount++;
        },
        evictWebGL(captureSnapshot: boolean = true) {
            client.active = false;
            client.evictCount++;
            client.lastCaptureSnapshotArg = captureSnapshot;
            return captureSnapshot ? `data:image/png;base64,SNAP_${id}` : null;
        },
        isWebGLActive() {
            return client.active;
        },
    };
    return client;
}

describe('WebGLContextPool', () => {
    it('enforces LRU eviction at desktop cap (6) and requests snapshot capture on eviction', () => {
        const pool = new WebGLContextPool({
            maxActiveContexts: DEFAULT_DESKTOP_WEBGL_CAP,
        });
        expect(pool.getMaxContexts()).toBe(6);

        const clients = Array.from({ length: 8 }, (_, idx) =>
            makeMockClient(`embed-${idx + 1}`),
        );

        for (let i = 0; i < 6; i++) {
            pool.acquire(clients[i]);
        }
        expect(pool.getActiveCount()).toBe(6);
        expect(clients[0].evictCount).toBe(0);

        // Touch embed-1 so embed-2 becomes the LRU victim
        pool.touch('embed-1');

        // Acquiring 7th context must evict embed-2 with captureSnapshot = true
        pool.acquire(clients[6]);
        expect(pool.getActiveCount()).toBe(6);
        expect(clients[1].evictCount).toBe(1);
        expect(clients[1].lastCaptureSnapshotArg).toBe(true);
        expect(clients[1].isWebGLActive()).toBe(false);
        expect(clients[0].isWebGLActive()).toBe(true);
        expect(clients[6].isWebGLActive()).toBe(true);

        // Acquiring 8th context evicts embed-3
        pool.acquire(clients[7]);
        expect(pool.getActiveCount()).toBe(6);
        expect(clients[2].evictCount).toBe(1);
    });

    it('enforces mobile cap (4), prefers off-screen & hidden-tab victims first, and rehydrates on touch()', () => {
        const pool = new WebGLContextPool({
            maxActiveContexts: DEFAULT_MOBILE_WEBGL_CAP,
        });
        expect(pool.getMaxContexts()).toBe(4);

        const hiddenTabEl = document.createElement('div');
        hiddenTabEl.style.display = 'none';
        document.body.appendChild(hiddenTabEl);

        const fullHidden = makeMockClient('full-hidden', false, hiddenTabEl);
        const c2 = makeMockClient('m2');
        const c3 = makeMockClient('m3');
        const c4 = makeMockClient('m4');
        const c5 = makeMockClient('m5');

        pool.acquire(fullHidden);
        pool.acquire(c2);
        pool.acquire(c3);
        pool.acquire(c4);

        // Hidden full-page tab should be evicted before visible embeds!
        pool.acquire(c5);
        expect(pool.getActiveCount()).toBe(4);
        expect(fullHidden.evictCount).toBe(1);
        expect(c2.isWebGLActive()).toBe(true);
        expect(c5.isWebGLActive()).toBe(true);

        // Mark c3 off-screen -> evicted next
        pool.markOffscreen('m3', false);
        pool.touch('full-hidden');
        expect(c3.evictCount).toBe(1);
        expect(fullHidden.mountCount).toBe(2);

        hiddenTabEl.remove();
    });

    it('releases slots cleanly on release() and skips GPU snapshots during disposeAll()', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 4 });
        const c1 = makeMockClient('a', false);
        const c2 = makeMockClient('b', true);
        const c3 = makeMockClient('c', true);

        pool.acquire(c1);
        pool.acquire(c2);
        pool.acquire(c3);
        expect(pool.getActiveCount()).toBe(3);

        pool.release('b');
        expect(pool.getActiveCount()).toBe(2);
        expect(pool.isActive('b')).toBe(false);

        const evictSpy1 = vi.spyOn(c1, 'evictWebGL');
        const evictSpy3 = vi.spyOn(c3, 'evictWebGL');
        pool.disposeAll();

        expect(evictSpy1).toHaveBeenCalledWith(false);
        expect(evictSpy3).toHaveBeenCalledWith(false);
        expect(pool.getActiveCount()).toBe(0);
    });

    it('creates isolated per-Window IntersectionObservers for popout windows and disconnects all observers on disposeAll() (P2-5a)', () => {
        interface MockObserverInstance {
            winTag: string;
            observed: Set<Element>;
            unobserved: Element[];
            disconnected: boolean;
            trigger(target: Element, isIntersecting: boolean): void;
        }
        const created: MockObserverInstance[] = [];

        const makeObserverClass = (winTag: string) =>
            class FakeIntersectionObserver {
                private readonly cb: IntersectionObserverCallback;
                readonly observed = new Set<Element>();
                readonly unobserved: Element[] = [];
                disconnected = false;
                readonly winTag = winTag;

                constructor(cb: IntersectionObserverCallback) {
                    this.cb = cb;
                    created.push(this);
                }
                observe(el: Element) {
                    this.observed.add(el);
                }
                unobserve(el: Element) {
                    this.observed.delete(el);
                    this.unobserved.push(el);
                }
                disconnect() {
                    this.disconnected = true;
                    this.observed.clear();
                }
                trigger(target: Element, isIntersecting: boolean) {
                    this.cb(
                        [
                            {
                                target,
                                isIntersecting,
                            } as IntersectionObserverEntry,
                        ],
                        this as unknown as IntersectionObserver,
                    );
                }
            };

        const origMainIo = window.IntersectionObserver;
        window.IntersectionObserver = makeObserverClass(
            'main',
        ) as unknown as typeof IntersectionObserver;

        try {
            const popoutDoc =
                document.implementation.createHTMLDocument('Popout');
            const popoutWin = {
                IntersectionObserver: makeObserverClass('popout'),
            } as unknown as Window;
            Object.defineProperty(popoutDoc, 'defaultView', {
                configurable: true,
                value: popoutWin,
            });

            const mainEl1 = document.createElement('div');
            const mainEl2 = document.createElement('div');
            const popoutEl = popoutDoc.createElement('div');

            const mainClient1 = makeMockClient('main-1', true, mainEl1);
            const mainClient2 = makeMockClient('main-2', true, mainEl2);
            const popoutClient = makeMockClient('popout-1', true, popoutEl);

            const pool = new WebGLContextPool({ maxActiveContexts: 4 });
            pool.registerAndObserve(mainClient1);
            pool.registerAndObserve(mainClient2);
            pool.registerAndObserve(popoutClient);

            // Exactly 2 observers created: one for main window (shared by main-1 & main-2) and one for popout window
            expect(created).toHaveLength(2);
            const mainObs = created.find((o) => o.winTag === 'main')!;
            const popoutObs = created.find((o) => o.winTag === 'popout')!;
            expect(mainObs.observed.has(mainEl1)).toBe(true);
            expect(mainObs.observed.has(mainEl2)).toBe(true);
            expect(popoutObs.observed.has(popoutEl)).toBe(true);
            expect(mainObs.observed.has(popoutEl)).toBe(false);

            // Popout observer intersection mounts popoutClient
            expect(popoutClient.isWebGLActive()).toBe(false);
            popoutObs.trigger(popoutEl, true);
            expect(popoutClient.isWebGLActive()).toBe(true);
            expect(pool.isVisible('popout-1')).toBe(true);

            // release() of the last client in popoutWin immediately unobserves, disconnects,
            // and removes the popout IntersectionObserver while leaving mainObs active
            pool.release('popout-1');
            expect(popoutObs.unobserved).toContain(popoutEl);
            expect(popoutObs.disconnected).toBe(true);
            expect(mainObs.disconnected).toBe(false);

            // Re-registering a new client in the same popoutWin creates a fresh observer
            // (confirming observersByWindow deleted the disconnected observer)
            const popoutEl2 = popoutDoc.createElement('div');
            const popoutClient2 = makeMockClient('popout-2', true, popoutEl2);
            pool.registerAndObserve(popoutClient2);
            expect(created).toHaveLength(3);
            const popoutObs2 = created[2];
            expect(popoutObs2.winTag).toBe('popout');
            expect(popoutObs2.disconnected).toBe(false);
            pool.release('popout-2');
            expect(popoutObs2.disconnected).toBe(true);

            // Releasing one of two main clients keeps mainObs alive (refcount 2 -> 1);
            // releasing the last main client immediately disconnects mainObs (refcount 1 -> 0)
            pool.release('main-1');
            expect(mainObs.disconnected).toBe(false);
            pool.release('main-2');
            expect(mainObs.disconnected).toBe(true);

            pool.disposeAll();
            expect(mainObs.disconnected).toBe(true);
            expect(popoutObs.disconnected).toBe(true);
        } finally {
            window.IntersectionObserver = origMainIo;
        }
    });

    it('frees active slot cleanly on notifyContextLost() without double-evicting and reclaims capacity on notifyContextRestored()', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        const c1 = makeMockClient('c1', false);
        const c2 = makeMockClient('c2', true);
        const c3 = makeMockClient('c3', true);

        pool.acquire(c1);
        pool.acquire(c2);
        expect(pool.getActiveCount()).toBe(2);

        // Context loss frees c1's slot without calling evictWebGL() or dropping registration
        pool.notifyContextLost('c1');
        expect(pool.isActive('c1')).toBe(false);
        expect(pool.has('c1')).toBe(true);
        expect(pool.getActiveCount()).toBe(1);
        expect(c1.evictCount).toBe(0);

        // Acquiring c3 now fits without evicting c2
        pool.acquire(c3);
        expect(pool.getActiveCount()).toBe(2);
        expect(c2.evictCount).toBe(0);

        // Restoring c1 evicts LRU victim c2 so pool stays strictly <= maxActiveContexts
        pool.notifyContextRestored('c1');
        expect(pool.getActiveCount()).toBe(2);
        expect(pool.isActive('c1')).toBe(true);
        expect(pool.isActive('c2')).toBe(false);
        expect(c2.evictCount).toBe(1);

        // Unknown IDs are safe no-ops
        expect(() => {
            pool.notifyContextLost('does-not-exist');
            pool.notifyContextRestored('does-not-exist');
        }).not.toThrow();

        pool.disposeAll();
    });

    it('never evicts healthy active maps when touching a context-lost client at capacity', () => {
        const pool = new WebGLContextPool({ maxActiveContexts: 2 });
        let c1Lost = false;
        const c1Base = makeMockClient('c1', false);
        const c1: ReturnType<typeof makeMockClient> = {
            ...c1Base,
            mountWebGL() {
                if (c1Lost) {
                    // Mirrors MapEngine.mountWebGL() being a no-op while contextLost === true
                    return;
                }
                c1Base.mountWebGL();
            },
            evictWebGL(captureSnapshot?: boolean) {
                return c1Base.evictWebGL(captureSnapshot);
            },
            isWebGLActive() {
                return !c1Lost && c1Base.isWebGLActive();
            },
            get mountCount() {
                return c1Base.mountCount;
            },
            get evictCount() {
                return c1Base.evictCount;
            },
        };
        const c2 = makeMockClient('c2', true);
        const c3 = makeMockClient('c3', true);

        pool.acquire(c1);
        pool.acquire(c2);
        expect(pool.getActiveCount()).toBe(2);

        // Browser loses c1's WebGL context; c3 fills the freed slot so pool is back at cap=2
        c1Lost = true;
        pool.notifyContextLost('c1');
        pool.acquire(c3);
        expect(pool.getActiveIds()).toEqual(['c2', 'c3']);
        expect(c2.evictCount).toBe(0);
        expect(c3.evictCount).toBe(0);

        // Touching the context-lost client at cap must evict ZERO healthy active maps
        const mountsBeforeTouch = c1.mountCount;
        pool.touch('c1');
        pool.touch('c1');
        expect(c2.evictCount).toBe(0);
        expect(c3.evictCount).toBe(0);
        expect(c1.mountCount).toBe(mountsBeforeTouch);
        expect(pool.getActiveIds()).toEqual(['c2', 'c3']);
        expect(pool.isActive('c1')).toBe(false);

        // Once the browser restores c1's context, c1 cleanly reclaims a slot
        c1Lost = false;
        pool.notifyContextRestored('c1');
        expect(pool.isActive('c1')).toBe(true);
        expect(pool.getActiveCount()).toBe(2);

        pool.disposeAll();
    });
});
