import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    ElectronFsPMTilesSource,
    MAX_VAULT_MEMORY_PMTILES_BYTES,
    OPFS_PREFIX,
    OpfsPMTilesSource,
    resolveDesktopPath,
    sanitizeOpfsFileName,
    type VaultAdapterLike,
    VaultMemoryPMTilesSource,
} from '../src/vector/pmtilesSource';

describe('ElectronFsPMTilesSource (Desktop O(1)-RAM byte-range reader)', () => {
    const tmpFiles: string[] = [];

    afterEach(() => {
        for (const f of tmpFiles.splice(0)) {
            if (fs.existsSync(f)) {
                fs.unlinkSync(f);
            }
        }
    });

    it('reads exact byte slices from a synthetic .pmtiles file via fs.promises.open', async () => {
        const tmpPath = path.join(
            os.tmpdir(),
            `mv-pmtiles-test-${process.pid}-${Date.now()}.pmtiles`,
        );
        const payload = new Uint8Array(4096);
        // Synthetic PMTiles v3 magic header ("PMTiles" + version 3)
        const magic = new TextEncoder().encode('PMTiles');
        payload.set(magic, 0);
        payload[7] = 3;
        for (let i = 8; i < payload.length; i++) {
            payload[i] = i % 251;
        }
        fs.writeFileSync(tmpPath, payload);
        tmpFiles.push(tmpPath);

        const source = new ElectronFsPMTilesSource(tmpPath, {
            fsPromises: fs.promises as unknown as {
                open: (
                    filePath: string,
                    flags: string,
                ) => Promise<{
                    read: (
                        buffer: Uint8Array,
                        offset: number,
                        length: number,
                        position: number,
                    ) => Promise<{ bytesRead: number; buffer: Uint8Array }>;
                    close: () => Promise<void>;
                }>;
                readFile: (filePath: string) => Promise<Uint8Array>;
            },
            idleCloseMs: 5000,
        });

        expect(source.getKey()).toContain(tmpPath);

        // Read header slice [0, 8)
        const headerRes = await source.getBytes(0, 8);
        const headerBytes = new Uint8Array(headerRes.data);
        expect(headerBytes.byteLength).toBe(8);
        expect(new TextDecoder().decode(headerBytes.slice(0, 7))).toBe(
            'PMTiles',
        );
        expect(headerBytes[7]).toBe(3);

        // Read arbitrary middle slice [1024, 1024 + 64)
        const midRes = await source.getBytes(1024, 64);
        const midBytes = new Uint8Array(midRes.data);
        expect(midBytes.byteLength).toBe(64);
        for (let i = 0; i < 64; i++) {
            expect(midBytes[i]).toBe((1024 + i) % 251);
        }

        // Read truncated slice past EOF [4080, 4080 + 100) -> 16 bytes
        const eofRes = await source.getBytes(4080, 100);
        expect(new Uint8Array(eofRes.data).byteLength).toBe(16);

        await source.close();
    });

    it('expands leading ~ and resolves vault-relative paths cleanly', () => {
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

describe('OpfsPMTilesSource (Mobile/Desktop OPFS O(1)-RAM reader)', () => {
    it('sanitizes filenames and rejects path traversal attempts', () => {
        expect(sanitizeOpfsFileName('opfs://highveld-2026.pmtiles')).toBe(
            'highveld-2026.pmtiles',
        );
        expect(sanitizeOpfsFileName('secunda.pmtiles')).toBe('secunda.pmtiles');
        expect(() => sanitizeOpfsFileName('../escape.pmtiles')).toThrow();
        expect(() => sanitizeOpfsFileName('dir/nested.pmtiles')).toThrow();
        expect(() => sanitizeOpfsFileName('')).toThrow();
    });

    it('streams exact byte slices via OPFS File.slice().arrayBuffer()', async () => {
        const data = new Uint8Array(512);
        for (let i = 0; i < data.length; i++) {
            data[i] = (i * 7) & 0xff;
        }
        const mockFile = {
            name: 'highveld.pmtiles',
            size: data.byteLength,
            lastModified: 1700000000000,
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
        } as unknown as File;

        const getFileHandle = vi.fn().mockResolvedValue({
            kind: 'file',
            name: 'highveld.pmtiles',
            getFile: vi.fn().mockResolvedValue(mockFile),
        });

        const source = new OpfsPMTilesSource(
            `${OPFS_PREFIX}highveld.pmtiles`,
            async () =>
                ({
                    kind: 'directory',
                    name: 'obsidian-map-view-pmtiles',
                    getDirectoryHandle: vi.fn(),
                    getFileHandle,
                    removeEntry: vi.fn(),
                }) as any,
        );

        expect(source.getKey()).toBe('opfs://highveld.pmtiles');
        const range = await source.getBytes(100, 32);
        const bytes = new Uint8Array(range.data);
        expect(bytes.byteLength).toBe(32);
        for (let i = 0; i < 32; i++) {
            expect(bytes[i]).toBe(((100 + i) * 7) & 0xff);
        }
        expect(getFileHandle).toHaveBeenCalledWith('highveld.pmtiles', {
            create: false,
        });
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

        // Second read reuses cached Uint8Array (readBinary called only once)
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
});
