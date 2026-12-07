import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { App } from 'obsidian';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    buildOpfsImportWorkerSource,
    deleteOpfsPmtiles,
    ElectronFsPMTilesSource,
    type FsFileHandleLike,
    type FsPromisesLike,
    importPmtilesToOpfs,
    listOpfsPmtiles,
    MAX_VAULT_MEMORY_PMTILES_BYTES,
    OPFS_PREFIX,
    type OpfsDirectoryHandleLike,
    type OpfsFileHandleLike,
    OpfsPMTilesSource,
    parseAndValidateMvAssetGlyphUrl,
    PMTILES_HEADER_MIN_BYTES,
    resolveDesktopPath,
    sanitizeOpfsFileName,
    type VaultAdapterLike,
    VaultMemoryPMTilesSource,
    VectorProtocolRegistry,
} from '../src/vector/pmtilesSource';

function makeValidPmtilesV3Archive(
    tilePayload: Uint8Array = new Uint8Array([0x1a, 0x05, 0x77, 0x61, 0x74]),
): { bytes: Uint8Array; tileDataOffset: number; tileDataLength: number } {
    // 1-entry root directory for tile 0/0/0 (tileId=0, runLength=1, length=tilePayload.byteLength, offset=0 -> varint 1)
    const rootDir = new Uint8Array([1, 0, 1, tilePayload.byteLength, 1]);
    const jsonMetadata = new TextEncoder().encode(
        JSON.stringify({ name: 'test', vector_layers: [{ id: 'water' }] }),
    );
    const rootDirOffset = 127;
    const jsonMetadataOffset = rootDirOffset + rootDir.byteLength;
    const tileDataOffset = jsonMetadataOffset + jsonMetadata.byteLength;
    const totalLength = tileDataOffset + tilePayload.byteLength;

    const bytes = new Uint8Array(totalLength);
    const view = new DataView(bytes.buffer);
    const writeUint64 = (byteOffset: number, value: number) => {
        view.setUint32(byteOffset, value >>> 0, true);
        view.setUint32(byteOffset + 4, Math.floor(value / 2 ** 32) >>> 0, true);
    };

    bytes.set(new TextEncoder().encode('PMTiles'), 0);
    view.setUint8(7, 3); // specVersion = 3
    writeUint64(8, rootDirOffset);
    writeUint64(16, rootDir.byteLength);
    writeUint64(24, jsonMetadataOffset);
    writeUint64(32, jsonMetadata.byteLength);
    writeUint64(40, 0); // leafDirectoryOffset
    writeUint64(48, 0); // leafDirectoryLength
    writeUint64(56, tileDataOffset);
    writeUint64(64, tilePayload.byteLength);
    writeUint64(72, 1); // numAddressedTiles
    writeUint64(80, 1); // numTileEntries
    writeUint64(88, 1); // numTileContents
    view.setUint8(96, 1); // clustered
    view.setUint8(97, 1); // internalCompression = Compression.None
    view.setUint8(98, 1); // tileCompression = Compression.None
    view.setUint8(99, 1); // tileType = TileType.Mvt
    view.setUint8(100, 0); // minZoom
    view.setUint8(101, 14); // maxZoom
    view.setInt32(102, -180 * 1e7, true); // minLon
    view.setInt32(106, -85 * 1e7, true); // minLat
    view.setInt32(110, 180 * 1e7, true); // maxLon
    view.setInt32(114, 85 * 1e7, true); // maxLat
    view.setUint8(118, 2); // centerZoom
    view.setInt32(119, 0, true); // centerLon
    view.setInt32(123, 0, true); // centerLat

    bytes.set(rootDir, rootDirOffset);
    bytes.set(jsonMetadata, jsonMetadataOffset);
    bytes.set(tilePayload, tileDataOffset);

    return {
        bytes,
        tileDataOffset,
        tileDataLength: tilePayload.byteLength,
    };
}

function serveArchiveByteRange(
    bytes: Uint8Array,
    init?: RequestInit,
): Response {
    const rawHeaders = init?.headers;
    let rangeHeader = '';
    if (rawHeaders instanceof Headers) {
        rangeHeader = rawHeaders.get('Range') ?? rawHeaders.get('range') ?? '';
    } else if (Array.isArray(rawHeaders)) {
        const match = rawHeaders.find(([k]) => k.toLowerCase() === 'range');
        rangeHeader = match?.[1] ?? '';
    } else if (rawHeaders && typeof rawHeaders === 'object') {
        const rec = rawHeaders as Record<string, string>;
        rangeHeader = rec.Range ?? rec.range ?? '';
    }
    const parsed = /^bytes=(\d+)-(\d+)$/.exec(rangeHeader);
    const start = parsed ? Number(parsed[1]) : 0;
    const end = parsed
        ? Math.min(Number(parsed[2]), bytes.byteLength - 1)
        : bytes.byteLength - 1;
    const slice = bytes.slice(start, end + 1);
    return new Response(slice, {
        status: 206,
        headers: {
            'Content-Length': String(slice.byteLength),
            'Content-Range': `bytes ${start}-${end}/${bytes.byteLength}`,
        },
    });
}

function makeValidPmtilesBlob(
    totalBytes: number = 512,
    fillByte: number = 7,
): File {
    const bytes = new Uint8Array(
        Math.max(PMTILES_HEADER_MIN_BYTES, totalBytes),
    );
    const magic = new TextEncoder().encode('PMTiles');
    bytes.set(magic, 0);
    bytes[7] = 3;
    for (let i = 8; i < bytes.length; i++) {
        bytes[i] = (i + fillByte) & 0xff;
    }
    const blob = new Blob([bytes], { type: 'application/octet-stream' });
    Object.defineProperty(blob, 'name', { value: 'highveld.pmtiles' });
    return blob as unknown as File;
}

function makeInMemoryOpfsDir(supportsWritable: boolean = true) {
    const files = new Map<string, Uint8Array>();

    const makeFileHandle = (name: string): OpfsFileHandleLike => {
        const handle: OpfsFileHandleLike = {
            kind: 'file',
            name,
            async getFile() {
                const bytes = files.get(name) ?? new Uint8Array(0);
                const fakeFile = {
                    name,
                    size: bytes.byteLength,
                    lastModified: 1700000000000,
                    slice(start: number, end: number) {
                        const sub = bytes.slice(start, end);
                        return {
                            async arrayBuffer() {
                                return sub.buffer.slice(
                                    sub.byteOffset,
                                    sub.byteOffset + sub.byteLength,
                                );
                            },
                        };
                    },
                };
                return fakeFile as unknown as File;
            },
        };
        if (supportsWritable) {
            handle.createWritable = async () => {
                const chunks: Uint8Array[] = [];
                let aborted = false;
                return {
                    async write(data: Uint8Array | ArrayBuffer | Blob) {
                        if (data instanceof Uint8Array) {
                            chunks.push(new Uint8Array(data));
                        } else if (data instanceof ArrayBuffer) {
                            chunks.push(new Uint8Array(data));
                        } else {
                            chunks.push(
                                new Uint8Array(await data.arrayBuffer()),
                            );
                        }
                    },
                    async abort() {
                        aborted = true;
                        chunks.length = 0;
                    },
                    async close() {
                        if (aborted) return;
                        const total = chunks.reduce(
                            (sum, c) => sum + c.byteLength,
                            0,
                        );
                        const merged = new Uint8Array(total);
                        let pos = 0;
                        for (const c of chunks) {
                            merged.set(c, pos);
                            pos += c.byteLength;
                        }
                        files.set(name, merged);
                    },
                };
            };
        }
        return handle;
    };

    const dir: OpfsDirectoryHandleLike = {
        kind: 'directory',
        name: 'obsidian-map-view-pmtiles',
        async getDirectoryHandle() {
            return dir;
        },
        async getFileHandle(name: string, opts?: { create?: boolean }) {
            if (!files.has(name)) {
                if (!opts?.create) {
                    throw new Error(`NotFoundError: ${name}`);
                }
                files.set(name, new Uint8Array(0));
            }
            return makeFileHandle(name);
        },
        async removeEntry(name: string) {
            if (!files.delete(name)) {
                throw new Error(`NotFoundError: ${name}`);
            }
        },
        async *values() {
            for (const name of files.keys()) {
                yield makeFileHandle(name);
            }
        },
    };

    return { dir, files };
}

describe('ElectronFsPMTilesSource (Desktop O(1)-RAM reader & concurrency guards)', () => {
    const tmpPaths: string[] = [];

    afterEach(() => {
        for (const p of tmpPaths.splice(0)) {
            if (fs.existsSync(p)) {
                fs.rmSync(p, { recursive: true, force: true });
            }
        }
    });

    it('reads exact byte slices from a synthetic .pmtiles file via fs.promises.open', async () => {
        const tmpPath = path.join(
            os.tmpdir(),
            `mv-pmtiles-test-${process.pid}-${Date.now()}.pmtiles`,
        );
        const payload = new Uint8Array(4096);
        const magic = new TextEncoder().encode('PMTiles');
        payload.set(magic, 0);
        payload[7] = 3;
        for (let i = 8; i < payload.length; i++) {
            payload[i] = i % 251;
        }
        fs.writeFileSync(tmpPath, payload);
        tmpPaths.push(tmpPath);

        const source = new ElectronFsPMTilesSource(tmpPath, {
            fsPromises: fs.promises as unknown as FsPromisesLike,
            idleCloseMs: 5000,
        });

        expect(source.getKey()).toContain(tmpPath);

        const headerRes = await source.getBytes(0, 8);
        const headerBytes = new Uint8Array(headerRes.data);
        expect(headerBytes.byteLength).toBe(8);
        expect(new TextDecoder().decode(headerBytes.slice(0, 7))).toBe(
            'PMTiles',
        );
        expect(headerBytes[7]).toBe(3);

        const midRes = await source.getBytes(1024, 64);
        const midBytes = new Uint8Array(midRes.data);
        expect(midBytes.byteLength).toBe(64);
        for (let i = 0; i < 64; i++) {
            expect(midBytes[i]).toBe((1024 + i) % 251);
        }

        const eofRes = await source.getBytes(4080, 100);
        expect(new Uint8Array(eofRes.data).byteLength).toBe(16);

        await source.close();
    });

    it('defers idle close while a slow read is in flight (prevents EBADF)', async () => {
        let closed = false;
        let finishSlowRead: (() => void) | null = null;
        const closeFn = vi.fn(async () => {
            closed = true;
        });
        const mockHandle: FsFileHandleLike = {
            read: vi.fn(async (buf: Uint8Array, _off: number, len: number) => {
                await new Promise<void>((resolve) => {
                    finishSlowRead = resolve;
                });
                if (closed) {
                    throw new Error('EBADF: handle closed during read');
                }
                buf.fill(42, 0, len);
                return { bytesRead: len, buffer: buf };
            }),
            close: closeFn,
        };
        const fsMock: FsPromisesLike = {
            open: vi.fn().mockResolvedValue(mockHandle),
            readFile: vi.fn(),
        };

        const source = new ElectronFsPMTilesSource('/maps/test.pmtiles', {
            fsPromises: fsMock,
            idleCloseMs: 50,
        });

        const readPromise = source.getBytes(0, 16);
        // Wait longer than idleCloseMs while read is still in flight
        await new Promise((r) => setTimeout(r, 90));
        expect(closeFn).not.toHaveBeenCalled();

        finishSlowRead?.();
        const result = await readPromise;
        expect(new Uint8Array(result.data)[0]).toBe(42);

        // After in-flight reads drain, idle timer closes the handle
        await new Promise((r) => setTimeout(r, 90));
        expect(closeFn).toHaveBeenCalledTimes(1);
    });

    it('disposes stale handle when close() races with an in-flight fs.promises.open()', async () => {
        let resolveOpen: ((fh: FsFileHandleLike) => void) | null = null;
        const staleHandleClose = vi.fn().mockResolvedValue(undefined);
        const staleHandle: FsFileHandleLike = {
            read: vi.fn(),
            close: staleHandleClose,
        };
        const freshHandle: FsFileHandleLike = {
            read: vi.fn(async (buf: Uint8Array, _off: number, len: number) => {
                buf.fill(99, 0, len);
                return { bytesRead: len, buffer: buf };
            }),
            close: vi.fn().mockResolvedValue(undefined),
        };
        let openCallCount = 0;
        const fsMock: FsPromisesLike = {
            open: vi.fn(() => {
                openCallCount++;
                if (openCallCount === 1) {
                    return new Promise<FsFileHandleLike>((resolve) => {
                        resolveOpen = resolve;
                    });
                }
                return Promise.resolve(freshHandle);
            }),
            readFile: vi.fn(),
        };

        const source = new ElectronFsPMTilesSource('/maps/race.pmtiles', {
            fsPromises: fsMock,
            idleCloseMs: 5000,
        });

        const racingRead = source.getBytes(0, 8);
        const closePromise = source.close();

        // Resolve the first open AFTER close() incremented closeEpoch
        resolveOpen?.(staleHandle);
        await expect(racingRead).rejects.toThrow(/closed while opening/i);
        await closePromise;
        expect(staleHandleClose).toHaveBeenCalled();

        // Subsequent read opens a clean fresh handle instead of reusing the closed handle
        const okRes = await source.getBytes(0, 4);
        expect(Array.from(new Uint8Array(okRes.data))).toEqual([
            99, 99, 99, 99,
        ]);
        await source.close();
    });

    it('expands leading ~ and resolves vault-relative and Windows paths cleanly', () => {
        expect(
            resolveDesktopPath(
                '~/Maps/highveld.pmtiles',
                '/vault',
                '/Users/test',
            ),
        ).toBe('/Users/test/Maps/highveld.pmtiles');
        expect(
            resolveDesktopPath('_maps/secunda.pmtiles', '/Users/test/Vault'),
        ).toBe('/Users/test/Vault/_maps/secunda.pmtiles');
    });

    it('aborts immediately when AbortSignal is already aborted', async () => {
        const controller = new AbortController();
        controller.abort();
        const source = new ElectronFsPMTilesSource('/nonexistent/file.pmtiles');
        await expect(
            source.getBytes(0, 128, controller.signal),
        ).rejects.toThrow(/aborted/i);
    });
});

describe('mv-asset:// Path Traversal Containment & Per-Source Glyph Root Isolation', () => {
    const tmpDirs: string[] = [];

    afterEach(() => {
        for (const d of tmpDirs.splice(0)) {
            if (fs.existsSync(d)) {
                fs.rmSync(d, { recursive: true, force: true });
            }
        }
    });

    it('rejects every path traversal, tilde, drive-letter, null-byte, malformed-% and non-PBF URL', () => {
        const malicious = [
            'mv-asset://fonts/r1/~/0-255.pbf',
            'mv-asset://fonts/r1/../0-255.pbf',
            'mv-asset://fonts/r1/%2e%2e/0-255.pbf',
            'mv-asset://fonts/r1/C:/0-255.pbf',
            'mv-asset://fonts/r1/Noto%00Sans/0-255.pbf',
            'mv-asset://fonts/r1/Noto%20Sans/passwd.txt',
            'mv-asset://fonts/r1/Noto%20Sans/0-255.pbf/extra',
            'mv-asset://fonts/r1/%ZZ/0-255.pbf',
            'mv-asset://fonts/r1/Noto%20Sans/..%2f0-255.pbf',
            'mv-asset://fonts/r1/Noto%20Sans/0-255.pbf%00',
            'mv-asset://sprites/light',
        ];
        for (const bad of malicious) {
            expect(() => parseAndValidateMvAssetGlyphUrl(bad)).toThrow();
        }

        expect(
            parseAndValidateMvAssetGlyphUrl(
                'mv-asset://fonts/r1/Noto%20Sans%20Regular/0-255.pbf',
            ),
        ).toEqual({
            rootId: 'r1',
            fontstack: 'Noto Sans Regular',
            rangeFile: '0-255.pbf',
        });
    });

    it('isolates two concurrent glyph roots and blocks symlink escapes via realpath()', async () => {
        const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-glyphs-'));
        tmpDirs.push(baseTmp);

        const rootA = path.join(baseTmp, 'rootA');
        const rootB = path.join(baseTmp, 'rootB');
        const secretDir = path.join(baseTmp, 'secret');
        fs.mkdirSync(path.join(rootA, 'Noto Sans'), { recursive: true });
        fs.mkdirSync(path.join(rootB, 'Noto Sans'), { recursive: true });
        fs.mkdirSync(secretDir, { recursive: true });

        fs.writeFileSync(
            path.join(rootA, 'Noto Sans', '0-255.pbf'),
            new Uint8Array([1, 2, 3]),
        );
        fs.writeFileSync(
            path.join(rootB, 'Noto Sans', '0-255.pbf'),
            new Uint8Array([4, 5, 6, 7]),
        );
        const secretFile = path.join(secretDir, '0-255.pbf');
        fs.writeFileSync(secretFile, new Uint8Array([9, 9, 9]));
        fs.symlinkSync(
            secretFile,
            path.join(rootA, 'Noto Sans', '256-511.pbf'),
        );

        const registry = new VectorProtocolRegistry({
            fsPromises: fs.promises as unknown as FsPromisesLike,
            pathMod: path,
        });
        const idA = registry.registerLocalGlyphRoot(rootA);
        const idB = registry.registerLocalGlyphRoot(rootB);
        expect(idA).not.toBe(idB);
        expect(registry.registerLocalGlyphRoot('')).toBe('');

        const ac = new AbortController();
        const resA = await registry.handleMvAssetRequest(
            `mv-asset://fonts/${idA}/Noto%20Sans/0-255.pbf`,
            ac,
        );
        const resB = await registry.handleMvAssetRequest(
            `mv-asset://fonts/${idB}/Noto%20Sans/0-255.pbf`,
            ac,
        );
        expect(Array.from(new Uint8Array(resA.data))).toEqual([1, 2, 3]);
        expect(Array.from(new Uint8Array(resB.data))).toEqual([4, 5, 6, 7]);

        // Symlink pointing outside rootA MUST be rejected by realpath containment check
        await expect(
            registry.handleMvAssetRequest(
                `mv-asset://fonts/${idA}/Noto%20Sans/256-511.pbf`,
                ac,
            ),
        ).rejects.toThrow(/symlink escaping/i);

        // Missing realpath implementation MUST fail closed on Desktop
        const noRealpathRegistry = new VectorProtocolRegistry({
            fsPromises: {
                open: fs.promises.open as unknown as FsPromisesLike['open'],
                readFile: fs.promises
                    .readFile as unknown as FsPromisesLike['readFile'],
            },
            pathMod: path,
        });
        const idNoReal = noRealpathRegistry.registerLocalGlyphRoot(rootA);
        await expect(
            noRealpathRegistry.handleMvAssetRequest(
                `mv-asset://fonts/${idNoReal}/Noto%20Sans/0-255.pbf`,
                ac,
            ),
        ).rejects.toThrow(/realpath is unavailable/i);

        await registry.dispose();
        await noRealpathRegistry.dispose();
    });
});

describe('VectorProtocolRegistry archive registration, overwrite refresh & unregistered-key refusal', () => {
    it('blocks remote http(s) PMTiles in offline mode and refuses unregistered keys in protocol handler', async () => {
        const registry = new VectorProtocolRegistry();
        const app = new App();

        expect(() =>
            registry.registerArchive(
                'https://build.protomaps.com/20261205.pmtiles',
                app,
                true,
            ),
        ).toThrow(/Offline Guard/i);

        const registeredUrl = registry.registerArchive(
            'opfs://highveld.pmtiles',
            app,
            true,
        );
        expect(registeredUrl).toBe('pmtiles://opfs://highveld.pmtiles');

        // Unregistered key MUST be rejected instead of falling back to network FetchSource
        await expect(
            registry.handlePMTilesRequest(
                { url: 'pmtiles://https://evil.example/leak.pmtiles/0/0/0' },
                new AbortController(),
            ),
        ).rejects.toThrow(/unregistered PMTiles archive key/i);

        await registry.dispose();
    });

    it('keeps overwritten OPFS archive registered and reads refreshed bytes after refreshRegisteredOpfsArchive()', async () => {
        const { dir, files } = makeInMemoryOpfsDir(true);
        const v1 = new Uint8Array(256);
        v1.set(new TextEncoder().encode('PMTiles'), 0);
        v1[7] = 3;
        v1[8] = 11;
        files.set('live.pmtiles', v1);

        const registry = new VectorProtocolRegistry();
        const app = new App();
        registry.registerArchive('opfs://live.pmtiles', app, true);

        // Overwrite archive on disk with v2 bytes and refresh the registered OPFS archive in-place
        const v2 = new Uint8Array(256);
        v2.set(new TextEncoder().encode('PMTiles'), 0);
        v2[7] = 3;
        v2[8] = 77;
        files.set('live.pmtiles', v2);
        registry.refreshRegisteredOpfsArchive(
            'opfs://live.pmtiles',
            async () => dir,
        );

        // Verify archive stays registered (does NOT throw "unregistered PMTiles archive key")
        const reqPromise = registry.handlePMTilesRequest(
            { url: 'pmtiles://opfs://live.pmtiles' },
            new AbortController(),
        );
        await expect(reqPromise).rejects.not.toThrow(/unregistered PMTiles/i);

        // Confirm underlying OPFS source reads the new v2 bytes
        const refreshedSource = new OpfsPMTilesSource(
            'opfs://live.pmtiles',
            async () => dir,
        );
        const slice = await refreshedSource.getBytes(8, 1);
        expect(new Uint8Array(slice.data)[0]).toBe(77);

        // Evicting archive removes it completely so subsequent requests are refused
        await registry.evictArchive('opfs://live.pmtiles');
        await expect(
            registry.handlePMTilesRequest(
                { url: 'pmtiles://opfs://live.pmtiles' },
                new AbortController(),
            ),
        ).rejects.toThrow(/unregistered PMTiles archive key/i);

        await registry.dispose();
    });

    it('resets local PMTiles cache in-place on async read failure (desktop & vault-memory) and keeps remote online archives registered on transient errors', async () => {
        // 1. Desktop archive: first open fails (ENOENT / unmounted drive), resets PMTiles wrapper in-place,
        // and recovers automatically on the very next handlePMTilesRequest() WITHOUT calling registerArchive() again!
        let desktopShouldFail = true;
        const desktopClose = vi.fn().mockResolvedValue(undefined);
        const desktopFs: FsPromisesLike = {
            open: vi.fn(async () => {
                if (desktopShouldFail) {
                    throw new Error('ENOENT: volume unmounted');
                }
                return {
                    read: vi.fn(
                        async (buf: Uint8Array, _off: number, len: number) => {
                            buf.fill(0, 0, len);
                            return { bytesRead: len, buffer: buf };
                        },
                    ),
                    close: desktopClose,
                };
            }),
            readFile: vi.fn(),
        };
        const desktopRegistry = new VectorProtocolRegistry({
            fsPromises: desktopFs,
            pathMod: path,
        });
        const app = new App();
        const desktopUrl = desktopRegistry.registerArchive(
            '/Volumes/FieldDrive/highveld.pmtiles',
            app,
            true,
        );

        await expect(
            desktopRegistry.handlePMTilesRequest(
                { url: desktopUrl, type: 'json' },
                new AbortController(),
            ),
        ).rejects.toThrow(/ENOENT/i);

        // Once the drive remounts, the VERY NEXT request recovers automatically
        // (stays registered, clears pmtiles's rejected header promise, attempts fresh open())
        desktopShouldFail = false;
        await expect(
            desktopRegistry.handlePMTilesRequest(
                { url: desktopUrl, type: 'json' },
                new AbortController(),
            ),
        ).rejects.not.toThrow(/ENOENT|unregistered PMTiles archive key/i);
        expect(desktopFs.open).toHaveBeenCalledTimes(2);
        await desktopRegistry.dispose();

        // 2. Vault-memory archive (mobile path): fails first, resets in-place, recovers without re-registering
        const { Platform } = await import('obsidian');
        const origDesktop = Platform.isDesktopApp;
        (Platform as { isDesktopApp: boolean }).isDesktopApp = false;
        try {
            let vaultShouldFail = true;
            const mobileApp = new App();
            mobileApp.vault = {
                adapter: {
                    stat: vi.fn(async () =>
                        vaultShouldFail
                            ? null
                            : {
                                  type: 'file' as const,
                                  ctime: 0,
                                  mtime: 0,
                                  size: 256,
                              },
                    ),
                    readBinary: vi.fn(async () => new Uint8Array(256).buffer),
                },
            } as any;
            const mobileRegistry = new VectorProtocolRegistry();
            const vaultUrl = mobileRegistry.registerArchive(
                '_maps/site.pmtiles',
                mobileApp,
                true,
            );
            await expect(
                mobileRegistry.handlePMTilesRequest(
                    { url: vaultUrl, type: 'json' },
                    new AbortController(),
                ),
            ).rejects.toThrow(/not found in vault/i);

            // Recovers automatically on the very next request without registerArchive()
            vaultShouldFail = false;
            await expect(
                mobileRegistry.handlePMTilesRequest(
                    { url: vaultUrl, type: 'json' },
                    new AbortController(),
                ),
            ).rejects.not.toThrow(
                /not found in vault|unregistered PMTiles archive key/i,
            );
            await mobileRegistry.dispose();
        } finally {
            (Platform as { isDesktopApp: boolean }).isDesktopApp = origDesktop;
        }

        // 3. Remote online archive: a transient single-tile 503 NEVER unregisters the key
        const remoteRegistry = new VectorProtocolRegistry();
        const remoteUrl = remoteRegistry.registerArchive(
            'https://build.protomaps.com/transient.pmtiles',
            app,
            false,
        );
        const tilev4Spy = vi
            .spyOn(
                (
                    remoteRegistry as unknown as {
                        protocol: { tilev4: (...args: unknown[]) => unknown };
                    }
                ).protocol,
                'tilev4',
            )
            .mockRejectedValueOnce(new Error('HTTP 503 Service Unavailable'))
            .mockResolvedValueOnce({ data: new Uint8Array([1, 2, 3]) });

        await expect(
            remoteRegistry.handlePMTilesRequest(
                { url: `${remoteUrl}/10/512/341` },
                new AbortController(),
            ),
        ).rejects.toThrow(/503/i);

        // Next tile request stays registered and succeeds cleanly
        const okResp = await remoteRegistry.handlePMTilesRequest(
            { url: `${remoteUrl}/10/512/342` },
            new AbortController(),
        );
        expect(okResp.data).toEqual(new Uint8Array([1, 2, 3]));
        expect(tilev4Spy).toHaveBeenCalledTimes(2);
        await remoteRegistry.dispose();
    });

    it('recovers from a transient offline initial header fetch on a remote online archive and resolves valid TileJSON on retry', async () => {
        const registry = new VectorProtocolRegistry();
        const app = new App();
        const archiveKey = 'https://build.protomaps.com/offline-retry.pmtiles';
        const remoteUrl = registry.registerArchive(archiveKey, app, false);
        expect(remoteUrl).toBe(`pmtiles://${archiveKey}`);

        const internals = registry as unknown as {
            protocol: {
                tiles: Map<string, unknown>;
            };
            registeredRemoteOnlineKeys: Set<string>;
        };
        const deleteSpy = vi.spyOn(internals.protocol.tiles, 'delete');
        const archive = makeValidPmtilesV3Archive();

        let offline = true;
        const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
            if (offline) {
                throw new Error('Network offline');
            }
            return serveArchiveByteRange(archive.bytes, init);
        });
        vi.stubGlobal('fetch', fetchMock);
        try {
            // 1. Initial header fetch fails -> protocol.tiles.delete(archiveKey) clears cached rejected header promise
            await expect(
                registry.handlePMTilesRequest(
                    { url: remoteUrl, type: 'json' },
                    new AbortController(),
                ),
            ).rejects.toThrow(/Network offline/i);

            expect(deleteSpy).toHaveBeenCalledWith(archiveKey);
            expect(internals.protocol.tiles.has(archiveKey)).toBe(false);
            expect(internals.registeredRemoteOnlineKeys.has(archiveKey)).toBe(
                true,
            );
            expect(fetchMock).toHaveBeenCalledTimes(1);

            // 2. Network returns -> retry resolves with valid TileJSON (proving SharedPromiseCache was cleared!)
            offline = false;
            const tileJsonResp = await registry.handlePMTilesRequest(
                { url: remoteUrl, type: 'json' },
                new AbortController(),
            );
            expect(tileJsonResp.data).toEqual({
                tiles: [`${remoteUrl}/{z}/{x}/{y}`],
                minzoom: 0,
                maxzoom: 14,
                bounds: [-180, -85, 180, 85],
            });
            expect(fetchMock).toHaveBeenCalledTimes(2);
            expect(internals.registeredRemoteOnlineKeys.has(archiveKey)).toBe(
                true,
            );
        } finally {
            vi.unstubAllGlobals();
            await registry.dispose();
        }
    });

    it('recovers cleanly from a transient 503 tile-body failure on a remote online archive via real Protocol.tilev4', async () => {
        const registry = new VectorProtocolRegistry();
        const app = new App();
        const archiveKey = 'https://build.protomaps.com/tile-503.pmtiles';
        const remoteUrl = registry.registerArchive(archiveKey, app, false);

        const internals = registry as unknown as {
            protocol: {
                tiles: Map<string, unknown>;
            };
            registeredRemoteOnlineKeys: Set<string>;
        };
        const deleteSpy = vi.spyOn(internals.protocol.tiles, 'delete');
        const expectedTile = new Uint8Array([0x1a, 0x05, 0x77, 0x61, 0x74]);
        const archive = makeValidPmtilesV3Archive(expectedTile);

        let failNextTileBody = true;
        const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
            const rawHeaders = init?.headers as
                | Record<string, string>
                | Headers
                | undefined;
            const range =
                rawHeaders instanceof Headers
                    ? (rawHeaders.get('Range') ?? '')
                    : ((rawHeaders as Record<string, string> | undefined)
                          ?.Range ??
                      (rawHeaders as Record<string, string> | undefined)
                          ?.range ??
                      '');
            if (
                failNextTileBody &&
                range.startsWith(`bytes=${archive.tileDataOffset}-`)
            ) {
                failNextTileBody = false;
                return new Response(null, { status: 503 });
            }
            return serveArchiveByteRange(archive.bytes, init);
        });
        vi.stubGlobal('fetch', fetchMock);
        try {
            // 1. Header/TileJSON succeeds first
            const tileJson = await registry.handlePMTilesRequest(
                { url: remoteUrl, type: 'json' },
                new AbortController(),
            );
            expect(tileJson.data).toMatchObject({ minzoom: 0, maxzoom: 14 });
            expect(internals.protocol.tiles.has(archiveKey)).toBe(true);

            // 2. Tile-body range fetch fails with HTTP 503 -> evicts Protocol.tiles entry while keeping key registered
            await expect(
                registry.handlePMTilesRequest(
                    { url: `${remoteUrl}/0/0/0`, type: 'arrayBuffer' },
                    new AbortController(),
                ),
            ).rejects.toThrow(/503/);
            expect(deleteSpy).toHaveBeenCalledWith(archiveKey);
            expect(internals.protocol.tiles.has(archiveKey)).toBe(false);
            expect(internals.registeredRemoteOnlineKeys.has(archiveKey)).toBe(
                true,
            );

            // 3. Subsequent retry re-fetches header + tile body and resolves with the exact tile payload
            const tileResp = await registry.handlePMTilesRequest(
                { url: `${remoteUrl}/0/0/0`, type: 'arrayBuffer' },
                new AbortController(),
            );
            expect(Array.from(tileResp.data as Uint8Array)).toEqual(
                Array.from(expectedTile),
            );
            expect(internals.protocol.tiles.has(archiveKey)).toBe(true);
        } finally {
            vi.unstubAllGlobals();
            await registry.dispose();
        }
    });

    it('preserves cached remote Protocol.tiles entries on AbortError, custom abort reason, and cross-realm AbortError, while evicting on non-abort errors with an aborted signal', async () => {
        const registry = new VectorProtocolRegistry();
        const app = new App();
        const archiveKey = 'https://build.protomaps.com/abort-checks.pmtiles';
        const remoteUrl = registry.registerArchive(archiveKey, app, false);

        const internals = registry as unknown as {
            protocol: {
                tiles: Map<string, unknown>;
                tilev4: (...args: unknown[]) => Promise<unknown>;
            };
            registeredRemoteOnlineKeys: Set<string>;
        };
        const deleteSpy = vi.spyOn(internals.protocol.tiles, 'delete');
        const cachedEntry = { marker: 'live-remote-instance' };
        try {
            // 1. Standard AbortError preserves cached remote entry
            internals.protocol.tiles.set(archiveKey, cachedEntry);
            const abortCtrl = new AbortController();
            abortCtrl.abort();
            const abortErr = new Error('Aborted');
            abortErr.name = 'AbortError';
            vi.spyOn(internals.protocol, 'tilev4').mockRejectedValueOnce(
                abortErr,
            );
            await expect(
                registry.handlePMTilesRequest(
                    { url: `${remoteUrl}/10/512/341` },
                    abortCtrl,
                ),
            ).rejects.toThrow(/Aborted/i);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(internals.protocol.tiles.get(archiveKey)).toBe(cachedEntry);

            // 2. Custom non-Error abort reason preserves cached remote entry
            const customAbortCtrl = new AbortController();
            customAbortCtrl.abort('user-cancelled');
            vi.spyOn(internals.protocol, 'tilev4').mockRejectedValueOnce(
                'user-cancelled',
            );
            await expect(
                registry.handlePMTilesRequest(
                    { url: `${remoteUrl}/10/512/341` },
                    customAbortCtrl,
                ),
            ).rejects.toBe('user-cancelled');
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(internals.protocol.tiles.get(archiveKey)).toBe(cachedEntry);

            // 3. Cross-realm/WebKit non-Error { name: 'AbortError' } preserves cached remote entry
            const crossRealmAbortCtrl = new AbortController();
            crossRealmAbortCtrl.abort();
            const crossRealmDomEx = Object.create(null);
            crossRealmDomEx.name = 'AbortError';
            vi.spyOn(internals.protocol, 'tilev4').mockRejectedValueOnce(
                crossRealmDomEx,
            );
            await expect(
                registry.handlePMTilesRequest(
                    { url: `${remoteUrl}/10/512/342` },
                    crossRealmAbortCtrl,
                ),
            ).rejects.toBe(crossRealmDomEx);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(internals.protocol.tiles.get(archiveKey)).toBe(cachedEntry);

            // 4. Aborted AbortController paired with a real non-abort network failure STILL evicts poisoned cache entry
            const abortedNetworkCtrl = new AbortController();
            abortedNetworkCtrl.abort();
            vi.spyOn(internals.protocol, 'tilev4').mockRejectedValueOnce(
                new Error('TypeError: Failed to fetch'),
            );
            await expect(
                registry.handlePMTilesRequest(
                    { url: remoteUrl, type: 'json' },
                    abortedNetworkCtrl,
                ),
            ).rejects.toThrow(/Failed to fetch/i);
            expect(deleteSpy).toHaveBeenCalledWith(archiveKey);
            expect(internals.protocol.tiles.has(archiveKey)).toBe(false);
            expect(internals.registeredRemoteOnlineKeys.has(archiveKey)).toBe(
                true,
            );
        } finally {
            await registry.dispose();
        }
    });

    it('prevents stale rejections, unobserved failures, and post-dispose errors from evicting healthy cached PMTiles instances', async () => {
        const registry = new VectorProtocolRegistry();
        const app = new App();
        const archiveKey = 'https://build.protomaps.com/stale-guard.pmtiles';
        const remoteUrl = registry.registerArchive(archiveKey, app, false);

        const internals = registry as unknown as {
            protocol: {
                tiles: Map<string, unknown>;
                tilev4: (...args: unknown[]) => Promise<unknown>;
            };
        };
        const deleteSpy = vi.spyOn(internals.protocol.tiles, 'delete');
        const oldInstance = { marker: 'old-instance' };
        const freshInstance = { marker: 'fresh-healthy-instance' };
        try {
            // 1. Stale rejection from an older remote instance does NOT evict newer healthy instance
            internals.protocol.tiles.set(archiveKey, oldInstance);
            let rejectStale!: (err: Error) => void;
            vi.spyOn(internals.protocol, 'tilev4').mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectStale = reject;
                    }),
            );
            const staleReq = registry.handlePMTilesRequest(
                { url: remoteUrl, type: 'json' },
                new AbortController(),
            );
            internals.protocol.tiles.set(archiveKey, freshInstance);
            rejectStale(new Error('Stale network failure'));
            await expect(staleReq).rejects.toThrow(/Stale network failure/i);
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(internals.protocol.tiles.get(archiveKey)).toBe(
                freshInstance,
            );

            // 2. Unobserved failedInstance (empty tiles map at invocation) does NOT evict concurrently inserted healthy instance
            internals.protocol.tiles.delete(archiveKey);
            deleteSpy.mockClear();
            let rejectUnobserved!: (err: Error) => void;
            vi.spyOn(internals.protocol, 'tilev4').mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectUnobserved = reject;
                    }),
            );
            const unobservedReq = registry.handlePMTilesRequest(
                { url: remoteUrl, type: 'json' },
                new AbortController(),
            );
            internals.protocol.tiles.set(archiveKey, freshInstance);
            rejectUnobserved(new Error('Early failure before cache write'));
            await expect(unobservedReq).rejects.toThrow(
                /Early failure before cache write/i,
            );
            expect(deleteSpy).not.toHaveBeenCalled();
            expect(internals.protocol.tiles.get(archiveKey)).toBe(
                freshInstance,
            );

            // 3. Local archive stale-instance guard & non-abort failure with aborted signal
            const localKey = 'opfs://local-guard.pmtiles';
            const localUrl = registry.registerArchive(localKey, app, true);
            const resetSpy = vi.spyOn(
                registry,
                'resetLocalArchiveCacheInPlace',
            );
            let rejectLocalStale!: (err: Error) => void;
            vi.spyOn(internals.protocol, 'tilev4').mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectLocalStale = reject;
                    }),
            );
            const localStaleReq = registry.handlePMTilesRequest(
                { url: localUrl, type: 'json' },
                new AbortController(),
            );
            registry.resetLocalArchiveCacheInPlace(localKey);
            resetSpy.mockClear();
            rejectLocalStale(new Error('Stale local read error'));
            await expect(localStaleReq).rejects.toThrow(
                /Stale local read error/i,
            );
            expect(resetSpy).not.toHaveBeenCalled();

            const localAbortedCtrl = new AbortController();
            localAbortedCtrl.abort();
            vi.spyOn(internals.protocol, 'tilev4').mockRejectedValueOnce(
                new Error('NotFoundError: OPFS file removed'),
            );
            await expect(
                registry.handlePMTilesRequest(
                    { url: localUrl, type: 'json' },
                    localAbortedCtrl,
                ),
            ).rejects.toThrow(/NotFoundError/i);
            expect(resetSpy).toHaveBeenCalledWith(localKey);

            // 4. Concurrent dispose() + re-register: late error from old protocol NEVER evicts new protocol's entry
            internals.protocol.tiles.set(archiveKey, freshInstance);
            let rejectPreDispose!: (err: Error) => void;
            vi.spyOn(internals.protocol, 'tilev4').mockImplementationOnce(
                () =>
                    new Promise((_resolve, reject) => {
                        rejectPreDispose = reject;
                    }),
            );
            const preDisposeReq = registry.handlePMTilesRequest(
                { url: remoteUrl, type: 'json' },
                new AbortController(),
            );
            await registry.dispose();
            registry.registerArchive(archiveKey, app, false);
            const newProtocol = (
                registry as unknown as {
                    protocol: { tiles: Map<string, unknown> };
                }
            ).protocol;
            const postDisposeHealthy = { marker: 'new-protocol-healthy' };
            newProtocol.tiles.set(archiveKey, postDisposeHealthy);
            const newDeleteSpy = vi.spyOn(newProtocol.tiles, 'delete');
            rejectPreDispose(new Error('Late error from disposed protocol'));
            await expect(preDisposeReq).rejects.toThrow(
                /Late error from disposed protocol/i,
            );
            expect(newDeleteSpy).not.toHaveBeenCalled();
            expect(newProtocol.tiles.get(archiveKey)).toBe(postDisposeHealthy);
        } finally {
            await registry.dispose();
        }
    });
});

describe('OPFS PMTiles Reader, Atomic Import, Worker Fallback & Cache Eviction', () => {
    it('sanitizes OPFS filenames case-insensitively and rejects whitespace/traversal', () => {
        expect(sanitizeOpfsFileName('opfs://highveld-2026.pmtiles')).toBe(
            'highveld-2026.pmtiles',
        );
        expect(sanitizeOpfsFileName('OPFS://Highveld.pmtiles')).toBe(
            'Highveld.pmtiles',
        );
        expect(sanitizeOpfsFileName('secunda.pmtiles')).toBe('secunda.pmtiles');
        expect(() => sanitizeOpfsFileName('opfs://   ')).toThrow();
        expect(() => sanitizeOpfsFileName('../escape.pmtiles')).toThrow();
        expect(() => sanitizeOpfsFileName('dir/nested.pmtiles')).toThrow();
        expect(() => sanitizeOpfsFileName('C:drive.pmtiles')).toThrow();
        expect(() => sanitizeOpfsFileName('')).toThrow();
    });

    it('caches File handle across OPFS byte-range reads and refreshes after invalidateCache()', async () => {
        const { dir, files } = makeInMemoryOpfsDir(true);
        const bytes = new Uint8Array(512);
        for (let i = 0; i < bytes.length; i++) bytes[i] = (i * 7) & 0xff;
        files.set('highveld.pmtiles', bytes);

        const getFileHandleSpy = vi.spyOn(dir, 'getFileHandle');
        const source = new OpfsPMTilesSource(
            `${OPFS_PREFIX}highveld.pmtiles`,
            async () => dir,
        );

        const r1 = await source.getBytes(100, 32);
        const r2 = await source.getBytes(200, 16);
        expect(new Uint8Array(r1.data)[0]).toBe((100 * 7) & 0xff);
        expect(new Uint8Array(r2.data)[0]).toBe((200 * 7) & 0xff);
        // Cached File handle avoided re-opening OPFS on second read
        expect(getFileHandleSpy).toHaveBeenCalledTimes(1);

        source.invalidateCache();
        await source.getBytes(0, 8);
        expect(getFileHandleSpy).toHaveBeenCalledTimes(2);
    });

    it('validates PMTiles magic header and storage quota before touching OPFS', async () => {
        const { dir, files } = makeInMemoryOpfsDir(true);
        const bogus = new Blob([new Uint8Array(256).fill(0x41)]);

        await expect(
            importPmtilesToOpfs(bogus, 'not-pmtiles.pmtiles', {
                dirOverride: async () => dir,
                supportsCreateWritable: true,
            }),
        ).rejects.toThrow(/magic header/i);
        expect(files.size).toBe(0);

        const valid = makeValidPmtilesBlob(1024);
        await expect(
            importPmtilesToOpfs(valid, 'too-big.pmtiles', {
                dirOverride: async () => dir,
                supportsCreateWritable: true,
                estimateStorage: async () => ({ quota: 2000, usage: 1500 }),
            }),
        ).rejects.toThrow(/Insufficient device offline storage/i);
        expect(files.size).toBe(0);
    });

    it('imports via createWritable, lists, deletes, and aborts cleanly on error without corrupting existing archive', async () => {
        const { dir, files } = makeInMemoryOpfsDir(true);
        const original = makeValidPmtilesBlob(256, 11);

        const imported = await importPmtilesToOpfs(original, 'site.pmtiles', {
            dirOverride: async () => dir,
            supportsCreateWritable: true,
        });
        expect(imported).toEqual({
            name: 'site.pmtiles',
            uri: 'opfs://site.pmtiles',
            sizeBytes: 256,
        });

        // Verify listOpfsPmtiles excludes .part staging files
        files.set('site.pmtiles.part', new Uint8Array(10));
        const listed = await listOpfsPmtiles(async () => dir);
        expect(listed.map((e) => e.name)).toEqual(['site.pmtiles']);

        // Simulate write failure overwriting existing site.pmtiles -> abort() preserves original bytes!
        const origBytesSnapshot = new Uint8Array(files.get('site.pmtiles')!);
        const failingDir: OpfsDirectoryHandleLike = {
            ...dir,
            async getFileHandle(name: string, opts?: { create?: boolean }) {
                const base = await dir.getFileHandle(name, opts);
                return {
                    ...base,
                    async createWritable() {
                        return {
                            write: vi
                                .fn()
                                .mockRejectedValue(new Error('disk full')),
                            abort: vi.fn().mockResolvedValue(undefined),
                            close: vi.fn(),
                        };
                    },
                };
            },
        };
        await expect(
            importPmtilesToOpfs(makeValidPmtilesBlob(256, 99), 'site.pmtiles', {
                dirOverride: async () => failingDir,
                supportsCreateWritable: true,
            }),
        ).rejects.toThrow(/disk full/i);
        expect(Array.from(files.get('site.pmtiles')!)).toEqual(
            Array.from(origBytesSnapshot),
        );

        // Delete removes entry cleanly
        const deleted = await deleteOpfsPmtiles(
            'opfs://site.pmtiles',
            async () => dir,
        );
        expect(deleted).toBe(true);
        expect(files.has('site.pmtiles')).toBe(false);
    });

    it('uses Dedicated Worker createSyncAccessHandle fallback without leaving a 0-byte ghost file when createWritable is absent', async () => {
        const { dir, files } = makeInMemoryOpfsDir(false);
        const valid = makeValidPmtilesBlob(300);
        const workerRunner = vi.fn(async (blob: Blob, safeName: string) => {
            files.set(safeName, new Uint8Array(await blob.arrayBuffer()));
        });

        const res = await importPmtilesToOpfs(valid, 'ios-field.pmtiles', {
            dirOverride: async () => dir,
            supportsCreateWritable: false,
            workerImportRunner: workerRunner,
        });
        expect(workerRunner).toHaveBeenCalledTimes(1);
        expect(res.uri).toBe('opfs://ios-field.pmtiles');
        expect(files.get('ios-field.pmtiles')?.byteLength).toBe(300);

        // If the worker fails on a new file, ZERO ghost file exists in OPFS
        await expect(
            importPmtilesToOpfs(valid, 'failed-ios.pmtiles', {
                dirOverride: async () => dir,
                supportsCreateWritable: false,
                workerImportRunner: async () => {
                    throw new Error('sync access failed');
                },
            }),
        ).rejects.toThrow(/sync access failed/i);
        expect(files.has('failed-ios.pmtiles')).toBe(false);
    });

    it('executes the real generated buildOpfsImportWorkerSource() across move(), copy-fallback, and error cleanup', async () => {
        const runWorkerScript = async (opts: {
            supportsMove: boolean;
            moveThrows?: boolean;
            failOnTargetWrite?: boolean;
            existedBefore: boolean;
            initialFiles?: Record<string, Uint8Array>;
            blob: Blob;
            targetName: string;
        }) => {
            const store = new Map<string, Uint8Array>(
                Object.entries(opts.initialFiles ?? {}),
            );
            const makeWorkerHandle = (name: string) => {
                const handle: Record<string, any> = {
                    kind: 'file',
                    name,
                    async getFile() {
                        const data = store.get(name) ?? new Uint8Array(0);
                        return {
                            size: data.byteLength,
                            slice(start: number, end: number) {
                                const sub = data.slice(start, end);
                                return {
                                    async arrayBuffer() {
                                        return sub.buffer.slice(
                                            sub.byteOffset,
                                            sub.byteOffset + sub.byteLength,
                                        );
                                    },
                                };
                            },
                        };
                    },
                    async createSyncAccessHandle() {
                        const initial = store.get(name);
                        let buf = initial
                            ? new Uint8Array(initial)
                            : new Uint8Array(0);
                        return {
                            async truncate(size: number) {
                                buf = buf.slice(0, size);
                                store.set(name, buf);
                            },
                            async write(
                                chunk: Uint8Array,
                                writeOpts?: { at?: number },
                            ) {
                                if (
                                    opts.failOnTargetWrite &&
                                    name === opts.targetName
                                ) {
                                    throw new Error('target write failed');
                                }
                                const at = writeOpts?.at ?? 0;
                                const nextLen = Math.max(
                                    buf.byteLength,
                                    at + chunk.byteLength,
                                );
                                const grown = new Uint8Array(nextLen);
                                grown.set(buf, 0);
                                grown.set(chunk, at);
                                buf = grown;
                                store.set(name, buf);
                                return chunk.byteLength;
                            },
                            async flush() {},
                            async close() {},
                        };
                    },
                };
                if (opts.supportsMove) {
                    handle.move = async (arg1: unknown, arg2?: string) => {
                        if (opts.moveThrows) {
                            throw new Error('InvalidModificationError');
                        }
                        const dest = typeof arg1 === 'string' ? arg1 : arg2!;
                        const bytes = store.get(name) ?? new Uint8Array(0);
                        store.set(dest, bytes);
                        store.delete(name);
                    };
                }
                return handle;
            };

            const mockDir = {
                async getDirectoryHandle() {
                    return mockDir;
                },
                async getFileHandle(name: string) {
                    if (!store.has(name)) store.set(name, new Uint8Array(0));
                    return makeWorkerHandle(name);
                },
                async removeEntry(name: string) {
                    store.delete(name);
                },
            };

            let postedResult: { ok: boolean; error?: string } | null = null;
            let resolvePosted!: () => void;
            const postedPromise = new Promise<void>((resolve) => {
                resolvePosted = resolve;
            });

            const sandbox: Record<string, any> = {
                Uint8Array,
                Math,
                Error,
                Boolean,
                String,
                navigator: {
                    storage: {
                        getDirectory: async () => mockDir,
                    },
                },
            };
            sandbox.self = sandbox;
            sandbox.postMessage = (msg: { ok: boolean; error?: string }) => {
                postedResult = msg;
                resolvePosted();
            };

            vm.runInNewContext(buildOpfsImportWorkerSource(), sandbox);
            await sandbox.onmessage({
                data: {
                    blob: opts.blob,
                    dirName: 'obsidian-map-view-pmtiles',
                    targetName: opts.targetName,
                    existedBefore: opts.existedBefore,
                },
            });
            await postedPromise;
            return { result: postedResult!, store };
        };

        const payload = makeValidPmtilesBlob(320, 15);
        const expectedBytes = new Uint8Array(await payload.arrayBuffer());

        // 1. Atomic move() path (modern iOS Safari 17.2+)
        const movedRun = await runWorkerScript({
            supportsMove: true,
            existedBefore: false,
            blob: payload,
            targetName: 'moved.pmtiles',
        });
        expect(movedRun.result.ok).toBe(true);
        expect(Array.from(movedRun.store.get('moved.pmtiles')!)).toEqual(
            Array.from(expectedBytes),
        );
        expect(movedRun.store.has('moved.pmtiles.part')).toBe(false);

        // 2. Copy fallback when move() throws or is absent (older iOS 15.2-16.x)
        const copyRun = await runWorkerScript({
            supportsMove: true,
            moveThrows: true,
            existedBefore: false,
            blob: payload,
            targetName: 'copied.pmtiles',
        });
        expect(copyRun.result.ok).toBe(true);
        expect(Array.from(copyRun.store.get('copied.pmtiles')!)).toEqual(
            Array.from(expectedBytes),
        );
        expect(copyRun.store.has('copied.pmtiles.part')).toBe(false);

        // 3. Error during copy fallback removes newly-created target (!existedBefore) & .part
        const failedNewRun = await runWorkerScript({
            supportsMove: false,
            failOnTargetWrite: true,
            existedBefore: false,
            blob: payload,
            targetName: 'broken-new.pmtiles',
        });
        expect(failedNewRun.result.ok).toBe(false);
        expect(failedNewRun.store.has('broken-new.pmtiles')).toBe(false);
        expect(failedNewRun.store.has('broken-new.pmtiles.part')).toBe(false);

        // 4. Staging failure when existedBefore: true preserves the pre-existing archive untouched
        const existingBytes = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
        const failingBlob = {
            size: 512,
            slice() {
                return {
                    async arrayBuffer() {
                        throw new Error('staging slice read error');
                    },
                };
            },
        } as unknown as Blob;
        const failedExistingRun = await runWorkerScript({
            supportsMove: false,
            existedBefore: true,
            initialFiles: { 'keep-existing.pmtiles': existingBytes },
            blob: failingBlob,
            targetName: 'keep-existing.pmtiles',
        });
        expect(failedExistingRun.result.ok).toBe(false);
        expect(
            Array.from(failedExistingRun.store.get('keep-existing.pmtiles')!),
        ).toEqual(Array.from(existingBytes));
        expect(failedExistingRun.store.has('keep-existing.pmtiles.part')).toBe(
            false,
        );
    });
});

describe('VaultMemoryPMTilesSource (<= 32 MiB mobile fallback cap)', () => {
    it('serves byte slices cleanly for small extracts within the 32 MiB limit', async () => {
        const raw = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80]);
        const adapter: VaultAdapterLike = {
            stat: vi.fn().mockResolvedValue({ size: raw.byteLength }),
            readBinary: vi.fn().mockResolvedValue(raw.buffer),
        };
        const source = new VaultMemoryPMTilesSource(
            adapter,
            '_maps/tiny.pmtiles',
        );

        const slice1 = await source.getBytes(2, 4);
        expect(Array.from(new Uint8Array(slice1.data))).toEqual([
            30, 40, 50, 60,
        ]);

        const slice2 = await source.getBytes(0, 2);
        expect(Array.from(new Uint8Array(slice2.data))).toEqual([10, 20]);
        expect(adapter.readBinary).toHaveBeenCalledTimes(1);

        source.dispose();
    });

    it('explicitly refuses archives larger than 32 MiB and directs user to OPFS import', async () => {
        const adapter: VaultAdapterLike = {
            stat: vi.fn().mockResolvedValue({
                size: MAX_VAULT_MEMORY_PMTILES_BYTES + 1024,
            }),
            readBinary: vi.fn(),
        };
        const source = new VaultMemoryPMTilesSource(
            adapter,
            '_maps/huge-sa.pmtiles',
        );

        await expect(source.getBytes(0, 127)).rejects.toThrow(/OPFS/i);
        expect(adapter.readBinary).not.toHaveBeenCalled();
    });

    it('throttles repeated per-archive PMTiles warning logs within 5s and resets on evictArchive/dispose', async () => {
        const { disposeDebugLogs, getDebugLogs } =
            await import('../src/debugLog');
        disposeDebugLogs(true);
        const warnSpy = vi
            .spyOn(console, 'warn')
            .mockImplementation(() => undefined);
        let nowMs = 1_700_000_000_000;
        const dateNowSpy = vi
            .spyOn(Date, 'now')
            .mockImplementation(() => nowMs);
        const registry = new VectorProtocolRegistry();
        try {
            registry.ensureRegistered();
            const controller = new AbortController();

            // Two rapid unregistered requests for the same archive key -> only 1 warning logged
            await expect(
                registry.handlePMTilesRequest(
                    { url: 'pmtiles://opfs://missing.pmtiles/1/2/3' },
                    controller,
                ),
            ).rejects.toThrow(/Offline Guard/i);
            await expect(
                registry.handlePMTilesRequest(
                    { url: 'pmtiles://opfs://missing.pmtiles/1/2/4' },
                    controller,
                ),
            ).rejects.toThrow(/Offline Guard/i);
            expect(
                getDebugLogs('errors').filter(
                    (e) => e.scope === 'vector:pmtiles',
                ),
            ).toHaveLength(1);

            // Advancing time past 5s window allows another warning
            nowMs += 5001;
            await expect(
                registry.handlePMTilesRequest(
                    { url: 'pmtiles://opfs://missing.pmtiles/1/2/5' },
                    controller,
                ),
            ).rejects.toThrow(/Offline Guard/i);
            expect(
                getDebugLogs('errors').filter(
                    (e) => e.scope === 'vector:pmtiles',
                ),
            ).toHaveLength(2);

            // evictArchive clears the per-archive throttle immediately without waiting 5s
            await registry.evictArchive('opfs://missing.pmtiles');
            await expect(
                registry.handlePMTilesRequest(
                    { url: 'pmtiles://opfs://missing.pmtiles/1/2/6' },
                    controller,
                ),
            ).rejects.toThrow(/Offline Guard/i);
            expect(
                getDebugLogs('errors').filter(
                    (e) => e.scope === 'vector:pmtiles',
                ),
            ).toHaveLength(3);

            // dispose also resets throttle map cleanly
            await registry.dispose();
            registry.ensureRegistered();
            await expect(
                registry.handlePMTilesRequest(
                    { url: 'pmtiles://opfs://missing.pmtiles/1/2/7' },
                    controller,
                ),
            ).rejects.toThrow(/Offline Guard/i);
            expect(
                getDebugLogs('errors').filter(
                    (e) => e.scope === 'vector:pmtiles',
                ),
            ).toHaveLength(4);
        } finally {
            await registry.dispose();
            dateNowSpy.mockRestore();
            warnSpy.mockRestore();
            disposeDebugLogs(true);
        }
    });
});
