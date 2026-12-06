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
});
