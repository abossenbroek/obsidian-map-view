import maplibregl from 'maplibre-gl';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    acquireOfflineProtocol,
    buildOfflineTileUrlTemplate,
    deriveOfflineSourceKey,
    disposeOfflineProtocol,
    downloadRegion,
    encodeOfflineTileUrl,
    getOfflineProtocolRefCount,
    getTransparent1x1PngBuffer,
    OfflineProtocolManager,
    parseOfflineTileUrl,
    releaseOfflineProtocol,
    TRANSPARENT_1X1_PNG_BYTES,
} from '../src/offline/offlineProtocol';
import {
    expandTileUrlTemplate,
    getCanonicalTileKey,
    getTilesInBounds,
    latLngToTileXY,
    LEGACY_LEAFLET_OFFLINE_DB_NAME,
    LEGACY_LEAFLET_OFFLINE_STORE_NAME,
    OFFLINE_TILE_DB_NAME,
    OFFLINE_TILE_STORE_NAME,
    OfflineTileStore,
    tileXYToBounds,
} from '../src/offline/tileStore';

/**
 * Minimal synchronous/microtask fake `IDBFactory` supporting multiple databases,
 * `databases()`, `createObjectStore`, `createIndex`, `get`, `getKey`, `put`,
 * `delete`, `clear`, and store/index `openCursor` for deterministic unit tests.
 */
function createMockIndexedDB() {
    type StoreData = {
        keyPath: string;
        indexes: Map<string, string>;
        rows: Map<string, Record<string, unknown>>;
    };
    type DbData = {
        name: string;
        version: number;
        stores: Map<string, StoreData>;
    };

    const databases = new Map<string, DbData>();

    function makeReq<T>(executor: () => T): IDBRequest<T> {
        const req = {
            result: undefined as unknown as T,
            error: null as DOMException | null,
            onsuccess: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
        } as unknown as IDBRequest<T>;
        queueMicrotask(() => {
            try {
                (req as { result: T }).result = executor();
                req.onsuccess?.(new Event('success'));
            } catch (err) {
                (req as { error: unknown }).error = err;
                req.onerror?.(new Event('error'));
            }
        });
        return req;
    }

    function makeCursorReq(
        storeData: StoreData,
        entries: Array<[string, Record<string, unknown>]>,
    ): IDBRequest<IDBCursorWithValue | null> {
        let idx = 0;
        const req = {
            result: null as IDBCursorWithValue | null,
            error: null as DOMException | null,
            onsuccess: null as ((ev: Event) => void) | null,
            onerror: null as ((ev: Event) => void) | null,
        } as unknown as IDBRequest<IDBCursorWithValue | null>;

        const emit = () => {
            queueMicrotask(() => {
                if (idx >= entries.length) {
                    (req as { result: IDBCursorWithValue | null }).result =
                        null;
                    req.onsuccess?.(new Event('success'));
                    return;
                }
                const [key, value] = entries[idx];
                const cursor = {
                    key,
                    primaryKey: key,
                    value,
                    delete() {
                        storeData.rows.delete(key);
                        return makeReq<undefined>(() => undefined);
                    },
                    continue() {
                        idx++;
                        emit();
                    },
                } as unknown as IDBCursorWithValue;
                (req as { result: IDBCursorWithValue | null }).result = cursor;
                req.onsuccess?.(new Event('success'));
            });
        };
        emit();
        return req;
    }

    function wrapDb(dbData: DbData): IDBDatabase {
        const objectStoreNames = {
            contains: (name: string) => dbData.stores.has(name),
            get length() {
                return dbData.stores.size;
            },
        } as unknown as DOMStringList;

        return {
            name: dbData.name,
            version: dbData.version,
            objectStoreNames,
            createObjectStore(name: string, opts?: IDBObjectStoreParameters) {
                const storeData: StoreData = {
                    keyPath: String(opts?.keyPath ?? 'key'),
                    indexes: new Map(),
                    rows: new Map(),
                };
                dbData.stores.set(name, storeData);
                return {
                    createIndex(indexName: string, keyPath: string) {
                        storeData.indexes.set(indexName, keyPath);
                    },
                } as unknown as IDBObjectStore;
            },
            transaction(storeName: string) {
                const storeData = dbData.stores.get(storeName);
                if (!storeData) {
                    throw new Error(`Missing object store: ${storeName}`);
                }
                const tx = {
                    oncomplete: null as ((ev: Event) => void) | null,
                    onerror: null as ((ev: Event) => void) | null,
                    onabort: null as ((ev: Event) => void) | null,
                    error: null as DOMException | null,
                    objectStore() {
                        return {
                            indexNames: {
                                contains: (idxName: string) =>
                                    storeData.indexes.has(idxName),
                            },
                            get: (key: string) =>
                                makeReq(() => storeData.rows.get(key)),
                            getKey: (key: string) =>
                                makeReq(() =>
                                    storeData.rows.has(key) ? key : undefined,
                                ),
                            put: (val: Record<string, unknown>) => {
                                const k = String(val[storeData.keyPath]);
                                storeData.rows.set(k, val);
                                queueMicrotask(() =>
                                    tx.oncomplete?.(new Event('complete')),
                                );
                                return makeReq(() => k);
                            },
                            delete: (key: string) => {
                                storeData.rows.delete(key);
                                queueMicrotask(() =>
                                    tx.oncomplete?.(new Event('complete')),
                                );
                                return makeReq<undefined>(() => undefined);
                            },
                            clear: () => {
                                storeData.rows.clear();
                                queueMicrotask(() =>
                                    tx.oncomplete?.(new Event('complete')),
                                );
                                return makeReq<undefined>(() => undefined);
                            },
                            openCursor: () => {
                                const req = makeCursorReq(storeData, [
                                    ...storeData.rows.entries(),
                                ]);
                                const origSuccess = req.onsuccess;
                                void origSuccess;
                                // Schedule tx.oncomplete after cursor exhausts.
                                const scheduleDone = () => {
                                    setTimeout(
                                        () =>
                                            tx.oncomplete?.(
                                                new Event('complete'),
                                            ),
                                        0,
                                    );
                                };
                                scheduleDone();
                                return req;
                            },
                            index: (idxName: string) => {
                                const prop =
                                    storeData.indexes.get(idxName) ?? idxName;
                                return {
                                    openCursor: (range?: {
                                        lower?: unknown;
                                    }) => {
                                        const target = range?.lower;
                                        const matched = [
                                            ...storeData.rows.entries(),
                                        ].filter(
                                            ([, row]) =>
                                                target === undefined ||
                                                row[prop] === target,
                                        );
                                        setTimeout(
                                            () =>
                                                tx.oncomplete?.(
                                                    new Event('complete'),
                                                ),
                                            0,
                                        );
                                        return makeCursorReq(
                                            storeData,
                                            matched,
                                        );
                                    },
                                };
                            },
                        };
                    },
                } as unknown as IDBTransaction;
                return tx;
            },
            close() {},
        } as unknown as IDBDatabase;
    }

    const factory = {
        async databases() {
            return [...databases.values()].map((d) => ({
                name: d.name,
                version: d.version,
            }));
        },
        open(name: string, version?: number) {
            const req = {
                result: null as unknown as IDBDatabase,
                error: null as DOMException | null,
                onupgradeneeded: null as ((ev: Event) => void) | null,
                onsuccess: null as ((ev: Event) => void) | null,
                onerror: null as ((ev: Event) => void) | null,
                onblocked: null as ((ev: Event) => void) | null,
            } as unknown as IDBOpenDBRequest;

            queueMicrotask(() => {
                let dbData = databases.get(name);
                const needsUpgrade =
                    !dbData ||
                    (version !== undefined && version > dbData.version);
                if (!dbData) {
                    dbData = {
                        name,
                        version: version ?? 1,
                        stores: new Map(),
                    };
                    databases.set(name, dbData);
                } else if (version !== undefined && version > dbData.version) {
                    dbData.version = version;
                }
                const wrapped = wrapDb(dbData);
                (req as { result: IDBDatabase }).result = wrapped;
                if (needsUpgrade) {
                    req.onupgradeneeded?.(
                        new Event('upgradeneeded') as IDBVersionChangeEvent,
                    );
                }
                req.onsuccess?.(new Event('success'));
            });
            return req;
        },
    } as unknown as IDBFactory;

    // Ensure IDBKeyRange.only exists in jsdom test runtime.
    if (typeof globalThis.IDBKeyRange === 'undefined') {
        (globalThis as unknown as { IDBKeyRange: unknown }).IDBKeyRange = {
            only: (val: unknown) => ({ lower: val, upper: val }),
        };
    }

    return {
        factory,
        seedStore(
            dbName: string,
            storeName: string,
            keyPath: string,
            rows: Array<Record<string, unknown>>,
        ) {
            let dbData = databases.get(dbName);
            if (!dbData) {
                dbData = { name: dbName, version: 2, stores: new Map() };
                databases.set(dbName, dbData);
            }
            const storeData: StoreData = {
                keyPath,
                indexes: new Map(),
                rows: new Map(),
            };
            for (const row of rows) {
                storeData.rows.set(String(row[keyPath]), row);
            }
            dbData.stores.set(storeName, storeData);
        },
        getRows(dbName: string, storeName: string) {
            return databases.get(dbName)?.stores.get(storeName)?.rows;
        },
        clearStore(dbName: string, storeName: string) {
            databases.get(dbName)?.stores.get(storeName)?.rows.clear();
        },
    };
}

function makeBytes(values: number[]): ArrayBuffer {
    return new Uint8Array(values).buffer;
}

describe('Zero-Leaflet Slippy-Map XYZ Math & URL Templates', () => {
    it('converts WGS84 lat/lng to accurate Web Mercator XYZ tiles across hemispheres and clamps poles', () => {
        expect(latLngToTileXY(0, 0, 0)).toEqual({ x: 0, y: 0 });
        expect(latLngToTileXY(0, 0, 1)).toEqual({ x: 1, y: 1 });

        // Amsterdam (52.3676, 4.9041) at z=12 -> x=2103, y=1346
        expect(latLngToTileXY(52.3676, 4.9041, 12)).toEqual({
            x: 2103,
            y: 1346,
        });

        // Secunda, South Africa (-26.516, 29.166) at z=10 -> southern hemisphere y > 512
        const secunda = latLngToTileXY(-26.516, 29.166, 10);
        expect(secunda.x).toBe(594);
        expect(secunda.y).toBe(590);

        // Pole clamping beyond +-85.05112878
        expect(latLngToTileXY(90, -180, 3)).toEqual({ x: 0, y: 0 });
        expect(latLngToTileXY(-90, 179.9999, 3)).toEqual({ x: 7, y: 7 });

        // Longitude wrapping outside [-180, 180]
        expect(latLngToTileXY(0, -181, 2).x).toBe(3);
        expect(latLngToTileXY(0, 181, 2).x).toBe(0);

        // Inverse bounds round-trip contains original coordinate
        const tileBounds = tileXYToBounds(12, 2103, 1346);
        expect(tileBounds.north).toBeGreaterThanOrEqual(52.3676);
        expect(tileBounds.south).toBeLessThanOrEqual(52.3676);
        expect(tileBounds.east).toBeGreaterThanOrEqual(4.9041);
        expect(tileBounds.west).toBeLessThanOrEqual(4.9041);
    });

    it('enumerates tiles in bounds, wraps antimeridian, covers full globe, and enforces maxTiles safety cap', () => {
        // Full globe at z=2 -> exactly 4x4 = 16 unique tiles
        const worldZ2 = getTilesInBounds(
            { north: 90, south: -90, west: -180, east: 180 },
            2,
            2,
        );
        expect(worldZ2).toHaveLength(16);
        const uniqueKeys = new Set(worldZ2.map((t) => `${t.z}/${t.x}/${t.y}`));
        expect(uniqueKeys.size).toBe(16);

        // Antimeridian crossing (west=170 -> east=-170) at z=3 wraps x=7 -> x=0
        const antimeridian = getTilesInBounds(
            { north: 10, south: -10, west: 170, east: -170 },
            3,
            3,
        );
        const xs = new Set(antimeridian.map((t) => t.x));
        expect(xs.has(7)).toBe(true);
        expect(xs.has(0)).toBe(true);

        // Hard safety cap prevents OOM on massive zoom range
        const capped = getTilesInBounds(
            { north: 85, south: -85, west: -180, east: 180 },
            0,
            18,
            50,
        );
        expect(capped).toHaveLength(50);

        // Inverted zoom or zero cap returns []
        expect(
            getTilesInBounds({ north: 1, south: 0, west: 0, east: 1 }, 10, 5),
        ).toEqual([]);
        expect(
            getTilesInBounds({ north: 1, south: 0, west: 0, east: 1 }, 5, 5, 0),
        ).toEqual([]);
    });

    it('expands {z}, {x}, {y}, TMS {-y}, {s} subdomain rotation, and {r} retina tokens cleanly', () => {
        // Standard OSM with subdomain rotation
        expect(
            expandTileUrlTemplate(
                'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}{r}.png',
                10,
                3,
                4,
                ['a', 'b', 'c'],
                false,
            ),
        ).toBe('https://b.tile.openstreetmap.org/10/3/4.png');

        // Retina @2x
        expect(
            expandTileUrlTemplate(
                'https://{s}.tile.example.org/{z}/{x}/{y}{r}.png',
                10,
                3,
                3,
                ['a', 'b', 'c'],
                true,
            ),
        ).toBe('https://a.tile.example.org/10/3/3@2x.png');

        // TMS {-y} flip: at z=4, 2^4 - 1 - 5 = 10
        expect(
            expandTileUrlTemplate(
                'https://tms.example.org/{z}/{x}/{-y}.png',
                4,
                7,
                5,
            ),
        ).toBe('https://tms.example.org/4/7/10.png');

        // Google mt{s} auto-subdomains ['0','1','2','3']
        expect(
            expandTileUrlTemplate(
                'https://mt{s}.google.com/vt/lyrs=s&x={x}&y={y}&z={z}',
                12,
                2,
                1,
            ),
        ).toBe('https://mt3.google.com/vt/lyrs=s&x=2&y=1&z=12');

        // Canonical key pins {s} to subdomains[0] for leaflet.offline parity
        expect(
            getCanonicalTileKey(
                'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
                10,
                3,
                4,
                ['a', 'b', 'c'],
            ),
        ).toBe('https://a.tile.openstreetmap.org/10/3/4.png');
    });
});

describe('OfflineTileStore (In-Memory Fallback + IndexedDB + Legacy Migration)', () => {
    it('degrades gracefully to in-memory adapter when indexedDB is absent and tracks storage stats', async () => {
        const memoryMap = new Map<string, ArrayBuffer>();
        const store = new OfflineTileStore({
            idbFactory: null,
            memoryFallbackMap: memoryMap,
        });
        expect(store.isUsingMemoryFallback()).toBe(true);

        const key1 = 'https://tile.openstreetmap.org/10/1/2.png';
        const key2 = 'https://tile.openstreetmap.org/10/1/3.png';
        const key3 = 'https://esri.example/tile/10/2/1';

        await store.putTile({
            key: key1,
            url: key1,
            blob: makeBytes([1, 2, 3, 4]),
            contentType: 'image/png',
            cachedAt: 1000,
            sourceId: 'osm',
            z: 10,
            x: 1,
            y: 2,
            sizeBytes: 4,
        });
        await store.putTile({
            key: key2,
            url: key2,
            blob: makeBytes([5, 6, 7, 8, 9, 10]),
            contentType: 'image/png',
            cachedAt: 2000,
            sourceId: 'osm',
            z: 10,
            x: 1,
            y: 3,
            sizeBytes: 6,
        });
        await store.putTile({
            key: key3,
            url: key3,
            blob: makeBytes([99, 100]),
            contentType: 'image/jpeg',
            cachedAt: 3000,
            sourceId: 'esri',
            z: 10,
            x: 2,
            y: 1,
            sizeBytes: 2,
        });

        expect(await store.hasTile(key1)).toBe(true);
        const got = await store.getTile(key1);
        expect(got).not.toBeNull();
        expect(Array.from(new Uint8Array(got!))).toEqual([1, 2, 3, 4]);

        const stats = await store.getStorageStats();
        expect(stats.count).toBe(3);
        expect(stats.totalBytes).toBe(12);
        expect(stats.bySource.osm).toEqual({ count: 2, bytes: 10 });
        expect(stats.bySource.esri).toEqual({ count: 1, bytes: 2 });

        const removed = await store.deleteTilesBySource('osm');
        expect(removed).toBe(2);
        expect(await store.hasTile(key1)).toBe(false);
        expect(await store.hasTile(key3)).toBe(true);

        await store.purgeAll();
        expect((await store.getStorageStats()).count).toBe(0);
    });

    it('persists tiles in IndexedDB and transparently reads-through + migrates legacy leaflet.offline tiles', async () => {
        const mockIdb = createMockIndexedDB();
        const legacyKey = 'https://a.tile.openstreetmap.org/12/2103/1346.png';
        const legacyBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x42]);
        const legacyBlobLike = {
            type: 'image/png',
            async arrayBuffer() {
                return legacyBytes.slice().buffer;
            },
        };

        mockIdb.seedStore(
            LEGACY_LEAFLET_OFFLINE_DB_NAME,
            LEGACY_LEAFLET_OFFLINE_STORE_NAME,
            'key',
            [
                {
                    key: legacyKey,
                    url: legacyKey,
                    urlTemplate:
                        'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
                    x: 2103,
                    y: 1346,
                    z: 12,
                    createdAt: 1700000000000,
                    blob: legacyBlobLike,
                },
            ],
        );

        const store = new OfflineTileStore({
            idbFactory: mockIdb.factory,
        });
        expect(store.isUsingMemoryFallback()).toBe(false);
        expect(await store.hasTile(legacyKey)).toBe(true);

        // Read-through fetches from legacy DB and migrates into mv-offline-tiles
        const buf = await store.getTile(legacyKey);
        expect(buf).not.toBeNull();
        expect(Array.from(new Uint8Array(buf!))).toEqual([
            0x89, 0x50, 0x4e, 0x47, 0x42,
        ]);

        // Allow fire-and-forget migration microtask to complete
        await new Promise((r) => setTimeout(r, 10));

        // Wipe legacy store completely -> tile MUST still be served from mv-offline-tiles!
        mockIdb.clearStore(
            LEGACY_LEAFLET_OFFLINE_DB_NAME,
            LEGACY_LEAFLET_OFFLINE_STORE_NAME,
        );
        const primaryRows = mockIdb.getRows(
            OFFLINE_TILE_DB_NAME,
            OFFLINE_TILE_STORE_NAME,
        );
        expect(primaryRows?.has(legacyKey)).toBe(true);

        const migratedBuf = await store.getTile(legacyKey);
        expect(migratedBuf).not.toBeNull();
        expect(Array.from(new Uint8Array(migratedBuf!))).toEqual([
            0x89, 0x50, 0x4e, 0x47, 0x42,
        ]);

        const stats = await store.getStorageStats();
        expect(stats.count).toBe(1);
        expect(stats.totalBytes).toBe(5);

        const deleted = await store.deleteTilesBySource(
            'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(deleted).toBe(1);
        expect((await store.getStorageStats()).count).toBe(0);

        store.close();
    });
});

describe('mv-offline:// MapLibre Custom Protocol & downloadRegion', () => {
    afterEach(() => {
        disposeOfflineProtocol();
        vi.restoreAllMocks();
    });

    it('ref-counts protocol registration idempotently and unregisters on final release', () => {
        const addSpy = vi.fn();
        const removeSpy = vi.fn();
        const mgr = new OfflineProtocolManager({
            store: new OfflineTileStore({ idbFactory: null }),
            addProtocol: addSpy,
            removeProtocol: removeSpy,
        });

        expect(mgr.acquire()).toBe(1);
        expect(mgr.acquire()).toBe(2);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(addSpy).toHaveBeenCalledWith('mv-offline', expect.any(Function));

        expect(mgr.release()).toBe(1);
        expect(removeSpy).not.toHaveBeenCalled();

        expect(mgr.release()).toBe(0);
        expect(removeSpy).toHaveBeenCalledTimes(1);
        expect(removeSpy).toHaveBeenCalledWith('mv-offline');
    });

    it('wires singleton acquire/release/dispose cleanly against maplibregl', () => {
        const addSpy = vi
            .spyOn(maplibregl, 'addProtocol')
            .mockImplementation(() => {});
        const removeSpy = vi
            .spyOn(maplibregl, 'removeProtocol')
            .mockImplementation(() => {});

        expect(getOfflineProtocolRefCount()).toBe(0);
        expect(acquireOfflineProtocol()).toBe(1);
        expect(acquireOfflineProtocol()).toBe(2);
        expect(addSpy).toHaveBeenCalledTimes(1);
        expect(releaseOfflineProtocol()).toBe(1);
        expect(removeSpy).not.toHaveBeenCalled();
        expect(releaseOfflineProtocol()).toBe(0);
        expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    it('encodes/parses mv-offline:// URLs and rejects malformed or traversal URLs', () => {
        const key = deriveOfflineSourceKey(
            'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',
        );
        expect(buildOfflineTileUrlTemplate(key)).toBe(
            `mv-offline://${key}/{z}/{x}/{y}`,
        );
        const concrete = encodeOfflineTileUrl(key, 12, 2103, 1346);
        expect(parseOfflineTileUrl(concrete)).toEqual({
            sourceKey: key,
            z: 12,
            x: 2103,
            y: 1346,
        });

        expect(() => parseOfflineTileUrl('https://example.com/1/2/3')).toThrow(
            /Unsupported mv-offline URL/i,
        );
        expect(() => parseOfflineTileUrl('mv-offline://../1/2/3')).toThrow(
            /Invalid mv-offline sourceKey/i,
        );
        expect(() => parseOfflineTileUrl('mv-offline://osm/12/x/3')).toThrow(
            /Invalid numeric tile coordinates/i,
        );
    });

    it('serves cached tiles immediately with zero network traffic', async () => {
        const store = new OfflineTileStore({ idbFactory: null });
        const template = 'https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png';
        const canonicalKey = getCanonicalTileKey(template, 11, 5, 6);
        await store.putTile({
            key: canonicalKey,
            url: canonicalKey,
            blob: makeBytes([10, 20, 30]),
            contentType: 'image/png',
            cachedAt: Date.now(),
            sourceId: template,
            z: 11,
            x: 5,
            y: 6,
            sizeBytes: 3,
        });

        const requester = vi.fn();
        const mgr = new OfflineProtocolManager({ store, requester });
        const { sourceKey } = mgr.registerSource({
            sourceKey: 'osm-test',
            urlTemplate: template,
            cacheAllTiles: true,
        });

        const res = await mgr.handleRequest(
            { url: encodeOfflineTileUrl(sourceKey, 11, 5, 6) },
            new AbortController(),
        );
        expect(Array.from(new Uint8Array(res.data))).toEqual([10, 20, 30]);
        expect(requester).not.toHaveBeenCalled();
    });

    it('enforces strict zero-network offlineOnly firewall returning valid 1x1 transparent PNG on miss', async () => {
        const store = new OfflineTileStore({ idbFactory: null });
        const requester = vi.fn();
        const fetchFn = vi.fn();
        const mgr = new OfflineProtocolManager({ store, requester, fetchFn });
        const { sourceKey } = mgr.registerSource({
            sourceKey: 'cdngi-offline',
            urlTemplate:
                'https://aerial.openstreetmap.org.za/ngi-aerial/{z}/{x}/{y}.jpg',
            offlineOnly: true,
        });

        const res = await mgr.handleRequest(
            { url: encodeOfflineTileUrl(sourceKey, 14, 9518, 9461) },
            new AbortController(),
        );

        expect(requester).not.toHaveBeenCalled();
        expect(fetchFn).not.toHaveBeenCalled();
        expect(res.data.byteLength).toBe(TRANSPARENT_1X1_PNG_BYTES.byteLength);
        const bytes = new Uint8Array(res.data);
        // Valid PNG magic header
        expect(Array.from(bytes.slice(0, 8))).toEqual([
            0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
        ]);
        // Must return fresh ArrayBuffer copies each time
        expect(res.data).not.toBe(getTransparent1x1PngBuffer());
    });

    it('fetches via requestUrl, writes through asynchronously when cacheAllTiles=true, and supports fetch() fallback', async () => {
        const store = new OfflineTileStore({ idbFactory: null });
        const tileBytes = makeBytes([1, 2, 3, 4, 5]);
        const requester = vi.fn().mockResolvedValue({
            status: 200,
            headers: { 'Content-Type': 'image/jpeg; charset=binary' },
            arrayBuffer: tileBytes,
        });

        const mgr = new OfflineProtocolManager({ store, requester });
        const { sourceKey } = mgr.registerSource({
            sourceKey: 'esri-sat',
            urlTemplate:
                'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
            cacheAllTiles: true,
        });

        // 1st request: network miss -> fetch -> return immediately + async cache write
        const res1 = await mgr.handleRequest(
            { url: encodeOfflineTileUrl(sourceKey, 10, 50, 60) },
            new AbortController(),
        );
        expect(requester).toHaveBeenCalledTimes(1);
        expect(Array.from(new Uint8Array(res1.data))).toEqual([1, 2, 3, 4, 5]);

        // Wait a microtask for async write-through
        await new Promise((r) => setTimeout(r, 5));

        // 2nd request: must hit cache without calling requester again!
        const res2 = await mgr.handleRequest(
            { url: encodeOfflineTileUrl(sourceKey, 10, 50, 60) },
            new AbortController(),
        );
        expect(requester).toHaveBeenCalledTimes(1);
        expect(Array.from(new Uint8Array(res2.data))).toEqual([1, 2, 3, 4, 5]);

        // Test fetch() fallback when requester is null (non-Obsidian browser test)
        const fetchFn = vi.fn().mockResolvedValue({
            ok: true,
            status: 200,
            headers: { get: () => 'image/png' },
            arrayBuffer: async () => makeBytes([7, 8, 9]),
        });
        const fetchMgr = new OfflineProtocolManager({
            store: new OfflineTileStore({ idbFactory: null }),
            requester: null,
            fetchFn,
        });
        const { sourceKey: fetchKey } = fetchMgr.registerSource({
            sourceKey: 'fetch-fallback',
            urlTemplate: 'https://tiles.example.org/{z}/{x}/{y}.png?key=SECRET',
            cacheAllTiles: false,
        });
        const res3 = await fetchMgr.handleRequest(
            { url: encodeOfflineTileUrl(fetchKey, 4, 1, 2) },
            new AbortController(),
        );
        expect(fetchFn).toHaveBeenCalledTimes(1);
        expect(Array.from(new Uint8Array(res3.data))).toEqual([7, 8, 9]);

        // Non-2xx error must redact API key query string
        fetchFn.mockResolvedValueOnce({
            ok: false,
            status: 403,
            headers: { get: () => 'text/plain' },
            arrayBuffer: async () => new ArrayBuffer(0),
        });
        await expect(
            fetchMgr.handleRequest(
                { url: encodeOfflineTileUrl(fetchKey, 4, 1, 3) },
                new AbortController(),
            ),
        ).rejects.toThrow(/\?\[REDACTED\]/);
    });

    it('downloadRegion respects concurrency cap, skips cached tiles, reports progress, and supports abort', async () => {
        const store = new OfflineTileStore({ idbFactory: null });
        const urlTemplate = 'https://tile.openstreetmap.org/{z}/{x}/{y}.png';
        // Pre-seed 1 tile so skipExisting skips it
        const preSeededKey = getCanonicalTileKey(urlTemplate, 2, 0, 0);
        await store.putTile({
            key: preSeededKey,
            url: preSeededKey,
            blob: makeBytes([42]),
            contentType: 'image/png',
            cachedAt: Date.now(),
            sourceId: urlTemplate,
            z: 2,
            x: 0,
            y: 0,
            sizeBytes: 1,
        });

        let active = 0;
        let maxConcurrent = 0;
        const requester = vi.fn(async () => {
            active++;
            maxConcurrent = Math.max(maxConcurrent, active);
            await new Promise((r) => setTimeout(r, 5));
            active--;
            return {
                status: 200,
                headers: { 'content-type': 'image/png' },
                arrayBuffer: makeBytes([1, 2, 3]),
            };
        });

        const progressEvents: number[] = [];
        const result = await downloadRegion(
            { urlTemplate },
            { north: 85, south: -85, west: -180, east: 180 },
            2,
            2,
            (p) => progressEvents.push(p.completed),
            undefined,
            { store, requester, concurrency: 4 },
        );

        expect(result.total).toBe(16);
        expect(result.skipped).toBe(1);
        expect(result.downloaded).toBe(15);
        expect(result.failed).toBe(0);
        expect(result.aborted).toBe(false);
        expect(result.percent).toBe(100);
        expect(maxConcurrent).toBeLessThanOrEqual(4);
        expect(maxConcurrent).toBeGreaterThan(1);
        expect(progressEvents[progressEvents.length - 1]).toBe(16);

        // Verify abort stops download early
        const freshStore = new OfflineTileStore({ idbFactory: null });
        const abortController = new AbortController();
        let calls = 0;
        const slowRequester = vi.fn(async () => {
            calls++;
            if (calls >= 3) {
                abortController.abort();
            }
            await new Promise((r) => setTimeout(r, 10));
            return {
                status: 200,
                headers: { 'content-type': 'image/png' },
                arrayBuffer: makeBytes([9, 9]),
            };
        });

        const abortedResult = await downloadRegion(
            { urlTemplate },
            { north: 85, south: -85, west: -180, east: 180 },
            2,
            2,
            undefined,
            abortController.signal,
            { store: freshStore, requester: slowRequester, concurrency: 2 },
        );
        expect(abortedResult.aborted).toBe(true);
        expect(abortedResult.completed).toBeLessThan(16);

        // Verify offlineOnly refuses region download
        await expect(
            downloadRegion(
                { urlTemplate, offlineOnly: true },
                { north: 10, south: 0, west: 0, east: 10 },
                2,
                2,
                undefined,
                undefined,
                { store: freshStore, requester: slowRequester },
            ),
        ).rejects.toThrow(/Offline Guard/i);
    });
});
