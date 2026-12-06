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
): WebGLPoolClient & {
    mountCount: number;
    evictCount: number;
    active: boolean;
} {
    const client = {
        id,
        isEmbedded,
        mountCount: 0,
        evictCount: 0,
        active: false,
        getContainerElement: () => document.createElement('div'),
        mountWebGL() {
            client.active = true;
            client.mountCount++;
        },
        evictWebGL() {
            client.active = false;
            client.evictCount++;
            return `data:image/png;base64,SNAP_${id}`;
        },
        isWebGLActive() {
            return client.active;
        },
    };
    return client;
}

describe('WebGLContextPool', () => {
    it('enforces LRU eviction at desktop cap (6) and captures canvas snapshot on eviction', () => {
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

        // Acquiring 7th context must evict embed-2 and store its PNG snapshot
        pool.acquire(clients[6]);
        expect(pool.getActiveCount()).toBe(6);
        expect(clients[1].evictCount).toBe(1);
        expect(clients[1].isWebGLActive()).toBe(false);
        expect(pool.getLastSnapshot('embed-2')).toBe(
            'data:image/png;base64,SNAP_embed-2',
        );
        expect(clients[0].isWebGLActive()).toBe(true);
        expect(clients[6].isWebGLActive()).toBe(true);

        // Acquiring 8th context evicts embed-3
        pool.acquire(clients[7]);
        expect(pool.getActiveCount()).toBe(6);
        expect(clients[2].evictCount).toBe(1);
    });

    it('enforces mobile cap (4), prefers off-screen victims first, and rehydrates on touch()', () => {
        const pool = new WebGLContextPool({
            maxActiveContexts: DEFAULT_MOBILE_WEBGL_CAP,
        });
        expect(pool.getMaxContexts()).toBe(4);

        const c1 = makeMockClient('m1');
        const c2 = makeMockClient('m2');
        const c3 = makeMockClient('m3');
        const c4 = makeMockClient('m4');
        const c5 = makeMockClient('m5');

        pool.acquire(c1);
        pool.acquire(c2);
        pool.acquire(c3);
        pool.acquire(c4);

        // Mark m3 off-screen (even though m1 is older, off-screen m3 should be evicted first!)
        pool.markOffscreen('m3', false);
        pool.acquire(c5);

        expect(pool.getActiveCount()).toBe(4);
        expect(c3.evictCount).toBe(1);
        expect(c1.isWebGLActive()).toBe(true);
        expect(c5.isWebGLActive()).toBe(true);

        // Touching evicted m3 seamlessly rehydrates it and evicts oldest visible (m1)
        pool.touch('m3');
        expect(c3.isWebGLActive()).toBe(true);
        expect(c3.mountCount).toBe(2);
        expect(c1.evictCount).toBe(1);
    });

    it('releases slots cleanly on release() and disposes every active client on disposeAll()', () => {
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

        expect(evictSpy1).toHaveBeenCalledTimes(1);
        expect(evictSpy3).toHaveBeenCalledTimes(1);
        expect(pool.getActiveCount()).toBe(0);
    });
});
