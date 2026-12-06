/**
 * @module pmtilesSource
 *
 * Cross-platform O(1)-RAM PMTiles byte-range readers and singleton MapLibre
 * protocol registrations (`pmtiles://` and `mv-asset://`).
 *
 * Implements a 3-tier reader strategy safe across Electron Desktop and
 * iOS/Android Capacitor WKWebView:
 * 1. {@link ElectronFsPMTilesSource}: Lazy desktop `fs.promises.open` byte-range
 *    reader with pooled, idle-closed `FileHandle`s supporting external paths
 *    such as `~/Maps/highveld.pmtiles` without touching Obsidian Sync.
 * 2. {@link OpfsPMTilesSource}: Web Origin Private File System (`opfs://<file>`)
 *    using `File.slice().arrayBuffer()` for O(1) RAM on mobile and desktop.
 * 3. {@link VaultMemoryPMTilesSource}: Bounded `<= 32 MiB` vault-binary reader
 *    for small single-site mobile extracts, explicitly refusing larger archives
 *    with a user-facing `Notice` directing to one-tap OPFS import.
 *
 * Node builtins (`fs/promises`, `os`, `path`) are NEVER imported at module top
 * level; they are loaded strictly at runtime behind `Platform.isDesktopApp` so
 * the production bundle stays 100% iOS WKWebView and JavaScriptCore compliant.
 */

import maplibregl from 'maplibre-gl';
import { type App, Notice, Platform } from 'obsidian';
import { PMTiles, Protocol, type RangeResponse, type Source } from 'pmtiles';

/** URI prefix identifying an archive stored in the device's Origin Private File System (OPFS). */
export const OPFS_PREFIX = 'opfs://';

/** Subdirectory inside OPFS where imported `.pmtiles` archives are stored. */
export const OPFS_PMTILES_DIR = 'obsidian-map-view-pmtiles';

/**
 * Maximum archive size (32 MiB) permitted for {@link VaultMemoryPMTilesSource}
 * before refusing in-memory loading to protect mobile WebViews from OOM kills.
 */
export const MAX_VAULT_MEMORY_PMTILES_BYTES = 32 * 1024 * 1024;

/** Default idle duration (ms) before a pooled desktop `FileHandle` is closed. */
const DEFAULT_IDLE_CLOSE_MS = 30_000;

/**
 * Minimal subset of Node's `fs.promises.FileHandle` used by {@link ElectronFsPMTilesSource}.
 */
export interface FsFileHandleLike {
    /** Reads `length` bytes from `position` into `buffer` starting at `offset`. */
    read(
        buffer: Uint8Array,
        offset: number,
        length: number,
        position: number,
    ): Promise<{ bytesRead: number; buffer: Uint8Array }>;
    /** Closes the underlying file descriptor. */
    close(): Promise<void>;
}

/**
 * Minimal subset of Node's `fs/promises` module accessed lazily on Desktop.
 */
export interface FsPromisesLike {
    /** Opens a file path with the given flags (e.g. `'r'`). */
    open(filePath: string, flags: string): Promise<FsFileHandleLike>;
    /** Reads an entire file into a byte buffer (used for small local PBF glyph ranges). */
    readFile(filePath: string): Promise<Uint8Array>;
}

/**
 * Minimal subset of Node's `os` module accessed lazily on Desktop.
 */
interface NodeOsLike {
    homedir(): string;
}

/**
 * Minimal subset of Node's `path` module accessed lazily on Desktop.
 */
interface NodePathLike {
    isAbsolute(p: string): boolean;
    resolve(...segments: string[]): string;
}

/**
 * Minimal Obsidian vault adapter interface required by {@link VaultMemoryPMTilesSource}.
 */
export interface VaultAdapterLike {
    /** Returns file metadata (including byte `size`) or `null` if absent. */
    stat(normalizedPath: string): Promise<{ size: number } | null>;
    /** Reads a vault file completely as an `ArrayBuffer`. */
    readBinary(normalizedPath: string): Promise<ArrayBuffer>;
    /** Optional desktop method returning the vault's absolute filesystem root. */
    getBasePath?: () => string;
}

/**
 * Minimal subset of OPFS `FileSystemWritableFileStream`.
 */
interface OpfsWritableStreamLike {
    write(data: Uint8Array | ArrayBuffer | Blob): Promise<void>;
    close(): Promise<void>;
}

/**
 * Minimal subset of OPFS `FileSystemFileHandle`.
 */
interface OpfsFileHandleLike {
    kind: 'file';
    name: string;
    getFile(): Promise<File>;
    createWritable?: () => Promise<OpfsWritableStreamLike>;
}

/**
 * Minimal subset of OPFS `FileSystemDirectoryHandle`.
 */
interface OpfsDirectoryHandleLike {
    kind: 'directory';
    name: string;
    getDirectoryHandle(
        name: string,
        options?: { create?: boolean },
    ): Promise<OpfsDirectoryHandleLike>;
    getFileHandle(
        name: string,
        options?: { create?: boolean },
    ): Promise<OpfsFileHandleLike>;
    removeEntry(name: string): Promise<void>;
    entries?: () => AsyncIterable<
        [string, OpfsFileHandleLike | OpfsDirectoryHandleLike]
    >;
    values?: () => AsyncIterable<OpfsFileHandleLike | OpfsDirectoryHandleLike>;
}

/**
 * Metadata describing a single `.pmtiles` archive stored in OPFS.
 */
export interface OpfsPmtilesEntry {
    /** Sanitized archive filename (e.g. `highveld-2026.pmtiles`). */
    name: string;
    /** Canonical `opfs://` URI usable directly in `TileSource.urlLight`. */
    uri: string;
    /** Total file size in bytes. */
    sizeBytes: number;
    /** Last-modified timestamp (ms since Unix epoch). */
    lastModified: number;
}

/**
 * Optional dependency-injection hooks for {@link ElectronFsPMTilesSource} (primarily for unit testing).
 */
export interface ElectronFsSourceOptions {
    /** Vault root directory used to resolve relative archive paths. */
    vaultBasePath?: string;
    /** Milliseconds of inactivity before auto-closing the pooled file handle (default `30000`). */
    idleCloseMs?: number;
    /** Optional injected `fs/promises`-compatible loader for tests. */
    fsPromises?: FsPromisesLike;
    /** Optional home directory override used for `~` expansion in tests. */
    homeDir?: string;
}

type DesktopNodeRequire = (id: string) => unknown;

/**
 * Safely obtains Node's runtime `require` function ONLY when running inside
 * Obsidian's Desktop Electron environment. Returns `null` on iOS/Android/Web.
 *
 * @returns Desktop `require` function or `null` when unavailable.
 */
function getDesktopNodeRequire(): DesktopNodeRequire | null {
    if (!Platform.isDesktopApp) {
        return null;
    }
    const candidate = (window as unknown as { require?: unknown }).require;
    if (typeof candidate === 'function') {
        return candidate as DesktopNodeRequire;
    }
    return null;
}

/**
 * Lazily loads Node's `fs/promises` module on Desktop Electron only.
 *
 * @returns `FsPromisesLike` implementation, or `null` on mobile/non-Node runtimes.
 */
function loadDesktopFsPromises(): FsPromisesLike | null {
    const nodeRequire = getDesktopNodeRequire();
    if (!nodeRequire) return null;
    try {
        return nodeRequire('fs/promises') as FsPromisesLike;
    } catch {
        return null;
    }
}

/**
 * Resolves a local desktop filesystem path, expanding a leading `~` via
 * `os.homedir()` and resolving vault-relative paths against `vaultBasePath`.
 *
 * @param rawPath Raw path configured by the user (e.g. `~/Maps/highveld.pmtiles` or `_maps/site.pmtiles`).
 * @param vaultBasePath Optional absolute vault root path.
 * @param homeDirOverride Optional home directory string (used in unit tests).
 * @returns Resolved absolute filesystem path string.
 */
export function resolveDesktopPath(
    rawPath: string,
    vaultBasePath?: string,
    homeDirOverride?: string,
): string {
    const trimmed = rawPath.trim();
    const nodeRequire = getDesktopNodeRequire();
    let expanded = trimmed;
    if (
        trimmed === '~' ||
        trimmed.startsWith('~/') ||
        trimmed.startsWith('~\\')
    ) {
        let home = homeDirOverride ?? '';
        if (!home && nodeRequire) {
            try {
                const osMod = nodeRequire('os') as NodeOsLike;
                home = osMod.homedir();
            } catch {
                home = '';
            }
        }
        if (home) {
            expanded =
                trimmed === '~'
                    ? home
                    : `${home.replace(/[/\\]+$/, '')}/${trimmed.slice(2)}`;
        }
    }

    if (nodeRequire) {
        try {
            const pathMod = nodeRequire('path') as NodePathLike;
            if (pathMod.isAbsolute(expanded)) {
                return pathMod.resolve(expanded);
            }
            if (vaultBasePath) {
                return pathMod.resolve(vaultBasePath, expanded);
            }
            return pathMod.resolve(expanded);
        } catch {
            // Fall through to pure-string join below.
        }
    }

    if (expanded.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(expanded)) {
        return expanded;
    }
    if (vaultBasePath) {
        return `${vaultBasePath.replace(/[/\\]+$/, '')}/${expanded.replace(/^[/\\]+/, '')}`;
    }
    return expanded;
}

/**
 * Throws an `AbortError`-shaped error if `signal` has been aborted.
 *
 * @param signal Optional `AbortSignal` from a PMTiles byte-range request.
 * @throws When `signal.aborted` is `true`.
 */
function throwIfAborted(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const err = new Error('PMTiles byte-range request aborted');
        err.name = 'AbortError';
        throw err;
    }
}

/**
 * Desktop Electron O(1)-RAM PMTiles `Source` backed by Node `fs.promises.open`.
 *
 * Shares a single lazily-opened `FileHandle` per archive, closes it after an
 * idle timeout to avoid descriptor leaks, and exposes {@link close} for explicit
 * plugin teardown.
 */
export class ElectronFsPMTilesSource implements Source {
    private readonly rawPath: string;
    private readonly resolvedPath: string;
    private readonly idleCloseMs: number;
    private readonly injectedFs?: FsPromisesLike;
    private handle: FsFileHandleLike | null = null;
    private openPromise: Promise<FsFileHandleLike> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;

    /**
     * Constructs a desktop filesystem PMTiles reader for `filePath`.
     *
     * @param filePath External absolute/tilde path or vault-relative `.pmtiles` path.
     * @param options Optional vault base path, idle timeout, and test injections.
     */
    constructor(filePath: string, options: ElectronFsSourceOptions = {}) {
        this.rawPath = filePath;
        this.resolvedPath = resolveDesktopPath(
            filePath,
            options.vaultBasePath,
            options.homeDir,
        );
        this.idleCloseMs = Math.max(
            500,
            options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS,
        );
        this.injectedFs = options.fsPromises;
    }

    /**
     * Returns the stable PMTiles cache key identifying this archive path.
     *
     * @returns Normalized resolved filesystem path key.
     */
    getKey(): string {
        return `desktop-fs://${this.resolvedPath}`;
    }

    /**
     * Returns the resolved absolute filesystem path for diagnostics and tests.
     *
     * @returns Resolved absolute path string.
     */
    getResolvedPath(): string {
        return this.resolvedPath;
    }

    /**
     * Reads `[offset, offset + length)` directly from disk with O(1) RAM overhead.
     *
     * @param offset Zero-based starting byte offset inside the `.pmtiles` archive.
     * @param length Number of bytes to read.
     * @param signal Optional `AbortSignal` allowing cancellation.
     * @param _etag Optional ETag token (unused for local immutable archives).
     * @returns Promise resolving to a `RangeResponse` whose `data` holds the exact bytes read.
     * @throws When executed outside Desktop Electron, when `signal` aborts, or when disk I/O fails.
     */
    async getBytes(
        offset: number,
        length: number,
        signal?: AbortSignal,
        _etag?: string,
    ): Promise<RangeResponse> {
        throwIfAborted(signal);
        if (offset < 0 || length < 0) {
            throw new RangeError(
                `Invalid PMTiles byte range: offset=${offset}, length=${length}`,
            );
        }
        const fh = await this.acquireHandle();
        throwIfAborted(signal);
        this.scheduleIdleClose();

        const buffer = new Uint8Array(length);
        if (length === 0) {
            return { data: buffer.buffer };
        }

        const { bytesRead } = await fh.read(buffer, 0, length, offset);
        this.scheduleIdleClose();
        throwIfAborted(signal);

        if (bytesRead === length) {
            return { data: buffer.buffer };
        }
        const trimmed = buffer.slice(0, bytesRead);
        return { data: trimmed.buffer };
    }

    /**
     * Immediately closes any open `FileHandle` and cancels pending idle timers.
     *
     * @returns Promise resolving once the handle is closed.
     */
    async close(): Promise<void> {
        if (this.idleTimer !== null) {
            window.clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
        const pendingOpen = this.openPromise;
        this.openPromise = null;
        const activeHandle = this.handle;
        this.handle = null;

        if (activeHandle) {
            try {
                await activeHandle.close();
            } catch {
                // Ignore double-close errors during teardown.
            }
            return;
        }
        if (pendingOpen !== null) {
            try {
                const opened = await pendingOpen;
                await opened.close();
            } catch {
                // Ignore failed open during teardown.
            }
        }
    }

    private async acquireHandle(): Promise<FsFileHandleLike> {
        if (this.handle) {
            return this.handle;
        }
        if (this.openPromise !== null) {
            return this.openPromise;
        }
        const fsMod = this.injectedFs ?? loadDesktopFsPromises();
        if (!fsMod) {
            throw new Error(
                `Desktop filesystem PMTiles reader is unavailable on this platform (${this.rawPath}). Use opfs:// import on mobile.`,
            );
        }
        const opening = fsMod
            .open(this.resolvedPath, 'r')
            .then((opened) => {
                this.handle = opened;
                this.openPromise = null;
                return opened;
            })
            .catch((err) => {
                this.openPromise = null;
                throw err;
            });
        this.openPromise = opening;
        return opening;
    }

    private scheduleIdleClose(): void {
        if (this.idleTimer !== null) {
            window.clearTimeout(this.idleTimer);
        }
        this.idleTimer = window.setTimeout(() => {
            this.idleTimer = null;
            void this.close();
        }, this.idleCloseMs);
    }
}

/**
 * Sanitizes an OPFS archive name, stripping any `opfs://` prefix and rejecting
 * path traversal or directory separators.
 *
 * @param rawName Raw filename or `opfs://` URI.
 * @returns Safe basename suitable for OPFS `getFileHandle`.
 * @throws When the name is empty, contains path traversal (`..`), or contains invalid path characters.
 */
export function sanitizeOpfsFileName(rawName: string): string {
    const stripped = rawName.trim().startsWith(OPFS_PREFIX)
        ? rawName.trim().slice(OPFS_PREFIX.length)
        : rawName.trim();
    if (
        !stripped ||
        stripped === '.' ||
        stripped === '..' ||
        stripped.includes('/') ||
        stripped.includes('\\') ||
        stripped.includes('..')
    ) {
        throw new Error(`Invalid OPFS PMTiles filename: "${rawName}"`);
    }
    return stripped.replace(/[^a-zA-Z0-9._-]/g, '_');
}

/**
 * Checks whether the current WebView/browser supports the Origin Private File
 * System (`navigator.storage.getDirectory`).
 *
 * @returns `true` if OPFS directory access is available; `false` otherwise.
 */
export function isOpfsSupported(): boolean {
    const nav = window.navigator as
        | { storage?: { getDirectory?: unknown } }
        | undefined;
    return typeof nav?.storage?.getDirectory === 'function';
}

/**
 * Opens (and creates if needed) the dedicated Map View OPFS subdirectory for
 * offline `.pmtiles` archives.
 *
 * @returns Promise resolving to the OPFS `FileSystemDirectoryHandle`.
 * @throws When OPFS is unsupported in the current runtime.
 */
async function getOpfsPmtilesDirectory(): Promise<OpfsDirectoryHandleLike> {
    if (!isOpfsSupported()) {
        throw new Error(
            'Origin Private File System (OPFS) is not supported in this browser/WebView.',
        );
    }
    const nav = window.navigator as unknown as {
        storage: { getDirectory(): Promise<OpfsDirectoryHandleLike> };
    };
    const root = await nav.storage.getDirectory();
    return root.getDirectoryHandle(OPFS_PMTILES_DIR, { create: true });
}

/**
 * Cross-platform O(1)-RAM PMTiles `Source` backed by the Web Origin Private
 * File System (`opfs://<filename>`).
 *
 * Uses `File.slice(offset, offset + length).arrayBuffer()` instead of loading
 * the archive into memory, avoiding iOS WKWebView OOM kills and Capacitor HTTP
 * `206 Partial Content` bugs.
 */
export class OpfsPMTilesSource implements Source {
    private readonly fileName: string;
    private readonly dirOverride?: () => Promise<OpfsDirectoryHandleLike>;

    /**
     * Constructs an OPFS PMTiles reader for `opfsUriOrName`.
     *
     * @param opfsUriOrName Archive filename or `opfs://<filename>` URI.
     * @param dirOverride Optional OPFS directory provider injected for unit tests.
     */
    constructor(
        opfsUriOrName: string,
        dirOverride?: () => Promise<OpfsDirectoryHandleLike>,
    ) {
        this.fileName = sanitizeOpfsFileName(opfsUriOrName);
        this.dirOverride = dirOverride;
    }

    /**
     * Returns the stable canonical `opfs://` key for this archive.
     *
     * @returns Canonical `opfs://<filename>` key string.
     */
    getKey(): string {
        return `${OPFS_PREFIX}${this.fileName}`;
    }

    /**
     * Reads `[offset, offset + length)` directly from OPFS via `File.slice()`.
     *
     * @param offset Zero-based starting byte offset.
     * @param length Number of bytes to read.
     * @param signal Optional `AbortSignal` allowing cancellation.
     * @param _etag Optional ETag token (unused).
     * @returns Promise resolving to a `RangeResponse` with the requested slice bytes.
     * @throws When aborted, when the OPFS file is missing, or when OPFS is unavailable.
     */
    async getBytes(
        offset: number,
        length: number,
        signal?: AbortSignal,
        _etag?: string,
    ): Promise<RangeResponse> {
        throwIfAborted(signal);
        if (offset < 0 || length < 0) {
            throw new RangeError(
                `Invalid OPFS PMTiles byte range: offset=${offset}, length=${length}`,
            );
        }
        const dir = this.dirOverride
            ? await this.dirOverride()
            : await getOpfsPmtilesDirectory();
        throwIfAborted(signal);
        const fileHandle = await dir.getFileHandle(this.fileName, {
            create: false,
        });
        const file = await fileHandle.getFile();
        throwIfAborted(signal);
        const slice = file.slice(offset, offset + length);
        const data = await slice.arrayBuffer();
        throwIfAborted(signal);
        return { data };
    }
}

/**
 * Imports a user-selected `.pmtiles` `File` or `Blob` into device-local OPFS
 * storage (`opfs://<filename>`) so large regional archives stay excluded from
 * Obsidian Sync and readable in O(1) RAM on iOS/Android and Desktop.
 *
 * @param file User-selected `File` or `Blob` to persist into OPFS.
 * @param fileName Optional explicit archive name (defaults to `file.name` when `file` is a `File`).
 * @returns Promise resolving to the stored archive name, canonical `opfs://` URI, and byte size.
 * @throws When OPFS is unsupported, the filename is invalid, or writing fails.
 */
export async function importPmtilesToOpfs(
    file: File | Blob,
    fileName?: string,
): Promise<{ name: string; uri: string; sizeBytes: number }> {
    const rawName =
        fileName ??
        ('name' in file && typeof file.name === 'string' && file.name
            ? file.name
            : 'offline-basemap.pmtiles');
    const safeName = sanitizeOpfsFileName(
        rawName.toLowerCase().endsWith('.pmtiles')
            ? rawName
            : `${rawName}.pmtiles`,
    );
    const dir = await getOpfsPmtilesDirectory();
    const fileHandle = await dir.getFileHandle(safeName, { create: true });

    if (typeof fileHandle.createWritable !== 'function') {
        throw new Error(
            'This WebView does not support OPFS createWritable() for importing .pmtiles files.',
        );
    }
    const writable = await fileHandle.createWritable();
    try {
        // Stream in bounded chunks (4 MiB) to avoid large contiguous memory spikes on mobile.
        const chunkSize = 4 * 1024 * 1024;
        for (let offset = 0; offset < file.size; offset += chunkSize) {
            const chunkBuf = await file
                .slice(offset, Math.min(file.size, offset + chunkSize))
                .arrayBuffer();
            await writable.write(chunkBuf);
        }
        await writable.close();
    } catch (err) {
        try {
            await writable.close();
        } catch {
            // Ignore secondary close error.
        }
        throw err;
    }

    return {
        name: safeName,
        uri: `${OPFS_PREFIX}${safeName}`,
        sizeBytes: file.size,
    };
}

/**
 * Lists all `.pmtiles` archives currently stored in device-local OPFS storage.
 *
 * @returns Promise resolving to sorted {@link OpfsPmtilesEntry} records (empty array if OPFS is unavailable).
 */
export async function listOpfsPmtiles(): Promise<OpfsPmtilesEntry[]> {
    if (!isOpfsSupported()) {
        return [];
    }
    const dir = await getOpfsPmtilesDirectory();
    const entries: OpfsPmtilesEntry[] = [];

    if (typeof dir.values === 'function') {
        for await (const handle of dir.values()) {
            if (handle.kind === 'file') {
                const file = await handle.getFile();
                entries.push({
                    name: handle.name,
                    uri: `${OPFS_PREFIX}${handle.name}`,
                    sizeBytes: file.size,
                    lastModified: file.lastModified ?? 0,
                });
            }
        }
    } else if (typeof dir.entries === 'function') {
        for await (const [name, handle] of dir.entries()) {
            if (handle.kind === 'file') {
                const file = await handle.getFile();
                entries.push({
                    name,
                    uri: `${OPFS_PREFIX}${name}`,
                    sizeBytes: file.size,
                    lastModified: file.lastModified ?? 0,
                });
            }
        }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

/**
 * Deletes a `.pmtiles` archive from device-local OPFS storage.
 *
 * @param name Archive filename or `opfs://<filename>` URI to remove.
 * @returns Promise resolving to `true` if deleted, or `false` if OPFS is unsupported or file was absent.
 */
export async function deleteOpfsPmtiles(name: string): Promise<boolean> {
    if (!isOpfsSupported()) {
        return false;
    }
    const safeName = sanitizeOpfsFileName(name);
    const dir = await getOpfsPmtilesDirectory();
    try {
        await dir.removeEntry(safeName);
        return true;
    } catch {
        return false;
    }
}

/**
 * Bounded in-memory PMTiles `Source` for small (`<= 32 MiB`) vault-stored
 * `.pmtiles` extracts on mobile platforms where Node `fs` is unavailable.
 *
 * Refuses any archive exceeding {@link MAX_VAULT_MEMORY_PMTILES_BYTES} with a
 * clear Obsidian `Notice` guiding the user to one-tap OPFS import.
 */
export class VaultMemoryPMTilesSource implements Source {
    private readonly adapter: VaultAdapterLike;
    private readonly vaultPath: string;
    private readonly maxBytes: number;
    private cachedBytes: Uint8Array | null = null;
    private loadPromise: Promise<Uint8Array> | null = null;
    private noticedOversize = false;

    /**
     * Constructs a bounded vault-memory PMTiles reader.
     *
     * @param adapter Obsidian `vault.adapter` (or test stub) providing `stat` and `readBinary`.
     * @param vaultPath Normalized vault-relative path to the `.pmtiles` file.
     * @param maxBytes Optional byte-size cap override (defaults to `32 MiB`).
     */
    constructor(
        adapter: VaultAdapterLike,
        vaultPath: string,
        maxBytes: number = MAX_VAULT_MEMORY_PMTILES_BYTES,
    ) {
        this.adapter = adapter;
        this.vaultPath = vaultPath;
        this.maxBytes = maxBytes;
    }

    /**
     * Returns the stable PMTiles cache key for this vault file.
     *
     * @returns Vault-scoped key string.
     */
    getKey(): string {
        return `vault-mem://${this.vaultPath}`;
    }

    /**
     * Reads `[offset, offset + length)` from the bounded cached byte array.
     *
     * @param offset Zero-based starting byte offset.
     * @param length Number of bytes to read.
     * @param signal Optional `AbortSignal` allowing cancellation.
     * @param _etag Optional ETag token (unused).
     * @returns Promise resolving to a `RangeResponse` containing a slice copy of the requested range.
     * @throws When the vault file is missing, exceeds the 32 MiB safety cap, or `signal` aborts.
     */
    async getBytes(
        offset: number,
        length: number,
        signal?: AbortSignal,
        _etag?: string,
    ): Promise<RangeResponse> {
        throwIfAborted(signal);
        if (offset < 0 || length < 0) {
            throw new RangeError(
                `Invalid vault PMTiles byte range: offset=${offset}, length=${length}`,
            );
        }
        const bytes = await this.ensureLoaded();
        throwIfAborted(signal);
        const end = Math.min(bytes.byteLength, offset + length);
        const start = Math.min(bytes.byteLength, offset);
        const slice = bytes.slice(start, end);
        return { data: slice.buffer };
    }

    /**
     * Releases the cached byte buffer from memory.
     */
    dispose(): void {
        this.cachedBytes = null;
        this.loadPromise = null;
    }

    private async ensureLoaded(): Promise<Uint8Array> {
        if (this.cachedBytes) {
            return this.cachedBytes;
        }
        if (this.loadPromise !== null) {
            return this.loadPromise;
        }
        const loading = (async () => {
            const stat = await this.adapter.stat(this.vaultPath);
            if (!stat) {
                throw new Error(
                    `Offline PMTiles archive not found in vault: "${this.vaultPath}"`,
                );
            }
            if (stat.size > this.maxBytes) {
                const sizeMb = (stat.size / (1024 * 1024)).toFixed(1);
                const capMb = (this.maxBytes / (1024 * 1024)).toFixed(0);
                const message =
                    `Map View: "${this.vaultPath}" (${sizeMb} MiB) exceeds the ${capMb} MiB mobile in-memory safety limit. ` +
                    'Import it in Settings -> Offline PMTiles (OPFS) for O(1)-RAM mobile streaming.';
                if (!this.noticedOversize) {
                    this.noticedOversize = true;
                    new Notice(message, 8000);
                }
                throw new Error(message);
            }
            const raw = await this.adapter.readBinary(this.vaultPath);
            const bytes = new Uint8Array(raw);
            this.cachedBytes = bytes;
            this.loadPromise = null;
            return bytes;
        })().catch((err) => {
            this.loadPromise = null;
            throw err;
        });
        this.loadPromise = loading;
        return loading;
    }
}

/**
 * Manages singleton `pmtiles://` and `mv-asset://` MapLibre GL protocols and
 * tracks open archive handles for clean disposal on plugin unload.
 */
class VectorProtocolRegistry {
    private protocol: Protocol | null = null;
    private protocolsRegistered = false;
    private desktopSources = new Map<string, ElectronFsPMTilesSource>();
    private vaultMemorySources = new Map<string, VaultMemoryPMTilesSource>();
    private registeredArchives = new Map<string, PMTiles>();
    private localGlyphsBasePath = '';
    private vaultAdapter: VaultAdapterLike | null = null;
    private vaultBasePath = '';

    /**
     * Idempotently registers the singleton `pmtiles` and `mv-asset` protocols
     * with `maplibregl.addProtocol()`.
     */
    ensureRegistered(): void {
        if (this.protocolsRegistered) {
            return;
        }
        this.protocol = new Protocol();
        maplibregl.addProtocol('pmtiles', (params, abortController) => {
            if (!this.protocol) {
                return Promise.reject(
                    new Error('PMTiles protocol has been disposed'),
                );
            }
            return this.protocol.tilev4(params, abortController);
        });
        maplibregl.addProtocol('mv-asset', (params, abortController) =>
            this.handleMvAssetRequest(params.url, abortController),
        );
        this.protocolsRegistered = true;
    }

    /**
     * Updates the local filesystem or vault folder used to serve
     * `mv-asset://fonts/{fontstack}/{range}.pbf` glyph ranges.
     *
     * @param glyphsPath Local directory path (desktop absolute/`~` or vault-relative), or `''` to disable.
     * @param app Optional Obsidian `App` providing vault adapter access.
     */
    configureLocalGlyphs(glyphsPath: string, app?: App): void {
        this.localGlyphsBasePath = glyphsPath.trim();
        if (app?.vault?.adapter) {
            this.captureVaultAdapter(app);
        }
    }

    /**
     * Resolves a local or OPFS `.pmtiles` archive path into a `pmtiles://` URL
     * registered on the shared `pmtiles.Protocol` instance.
     *
     * @param rawPath Configured archive path (`opfs://...`, `~/Maps/...`, `/abs/...`, vault-relative, or `https://...`).
     * @param app Obsidian `App` providing vault adapter and desktop base path.
     * @param offlineOnly When `true`, refuses remote `http(s)://` archive URLs.
     * @returns Canonical `pmtiles://...` URL ready for MapLibre vector source `url`.
     * @throws When `rawPath` is empty or `offlineOnly` blocks a remote HTTP(S) archive.
     */
    registerArchive(
        rawPath: string,
        app: App,
        offlineOnly: boolean = true,
    ): string {
        this.ensureRegistered();
        this.captureVaultAdapter(app);

        const trimmed = rawPath.trim();
        if (!trimmed) {
            throw new Error('PMTiles source path cannot be empty.');
        }

        if (/^pmtiles:\/\//i.test(trimmed)) {
            const inner = trimmed.slice('pmtiles://'.length);
            return this.registerArchive(inner, app, offlineOnly);
        }

        if (/^(?:https?:)?\/\//i.test(trimmed)) {
            if (offlineOnly) {
                throw new Error(
                    `[Map View Offline Guard] Blocked remote PMTiles URL in offline-only mode: ${trimmed}`,
                );
            }
            return `pmtiles://${trimmed}`;
        }

        let source: Source;
        if (trimmed.toLowerCase().startsWith(OPFS_PREFIX)) {
            source = new OpfsPMTilesSource(trimmed);
        } else if (Platform.isDesktopApp) {
            const resolved = resolveDesktopPath(trimmed, this.vaultBasePath);
            let desktopSource = this.desktopSources.get(resolved);
            if (!desktopSource) {
                desktopSource = new ElectronFsPMTilesSource(trimmed, {
                    vaultBasePath: this.vaultBasePath,
                });
                this.desktopSources.set(resolved, desktopSource);
            }
            source = desktopSource;
        } else {
            const normalized = trimmed.replace(/^\/+/, '');
            let memSource = this.vaultMemorySources.get(normalized);
            if (!memSource) {
                if (!this.vaultAdapter) {
                    throw new Error(
                        `Cannot open mobile vault PMTiles "${trimmed}": vault adapter unavailable.`,
                    );
                }
                memSource = new VaultMemoryPMTilesSource(
                    this.vaultAdapter,
                    normalized,
                );
                this.vaultMemorySources.set(normalized, memSource);
            }
            source = memSource;
        }

        const archiveKey = source.getKey();
        if (!this.registeredArchives.has(archiveKey)) {
            const archive = new PMTiles(source);
            this.protocol?.add(archive);
            this.registeredArchives.set(archiveKey, archive);
        }
        return `pmtiles://${archiveKey}`;
    }

    /**
     * Unregisters `pmtiles` and `mv-asset` protocols, closes all pooled desktop
     * `FileHandle`s, and frees mobile in-memory archive caches.
     *
     * @returns Promise resolving once all open handles have been closed.
     */
    async dispose(): Promise<void> {
        if (this.protocolsRegistered) {
            try {
                maplibregl.removeProtocol('pmtiles');
            } catch {
                // Ignore if already removed.
            }
            try {
                maplibregl.removeProtocol('mv-asset');
            } catch {
                // Ignore if already removed.
            }
            this.protocolsRegistered = false;
        }
        this.protocol = null;
        this.registeredArchives.clear();

        const closing: Promise<void>[] = [];
        for (const source of this.desktopSources.values()) {
            closing.push(source.close());
        }
        this.desktopSources.clear();

        for (const mem of this.vaultMemorySources.values()) {
            mem.dispose();
        }
        this.vaultMemorySources.clear();
        await Promise.all(closing);
    }

    private captureVaultAdapter(app: App): void {
        const adapter = app?.vault?.adapter as unknown as
            | VaultAdapterLike
            | undefined;
        if (adapter) {
            this.vaultAdapter = adapter;
            if (typeof adapter.getBasePath === 'function') {
                this.vaultBasePath = adapter.getBasePath() ?? '';
            }
        }
    }

    private async handleMvAssetRequest(
        url: string,
        abortController: AbortController,
    ): Promise<{ data: ArrayBuffer }> {
        throwIfAborted(abortController.signal);
        const prefix = 'mv-asset://fonts/';
        if (!url.startsWith(prefix) || !this.localGlyphsBasePath) {
            throw new Error(`Unsupported or unconfigured mv-asset URL: ${url}`);
        }

        const rawRel = decodeURIComponent(url.slice(prefix.length));
        const segments = rawRel.split('/').filter((s) => s.length > 0);
        if (
            segments.length === 0 ||
            segments.some((s) => s === '.' || s === '..' || s.includes('\\'))
        ) {
            throw new Error(`Rejected unsafe mv-asset glyph path: ${rawRel}`);
        }
        const safeRel = segments.join('/');

        if (Platform.isDesktopApp) {
            const fsMod = loadDesktopFsPromises();
            if (!fsMod) {
                throw new Error('Desktop fs unavailable for mv-asset glyphs');
            }
            const base = resolveDesktopPath(
                this.localGlyphsBasePath,
                this.vaultBasePath,
            );
            const fullPath = resolveDesktopPath(safeRel, base);
            const buf = await fsMod.readFile(fullPath);
            throwIfAborted(abortController.signal);
            const copy = new Uint8Array(buf.byteLength);
            copy.set(buf);
            return { data: copy.buffer };
        }

        if (!this.vaultAdapter) {
            throw new Error('Vault adapter unavailable for mv-asset glyphs');
        }
        const vaultFullPath = `${this.localGlyphsBasePath.replace(/\/+$/, '')}/${safeRel}`;
        const data = await this.vaultAdapter.readBinary(vaultFullPath);
        throwIfAborted(abortController.signal);
        return { data };
    }
}

const sharedRegistry = new VectorProtocolRegistry();

/**
 * Ensures the singleton `pmtiles://` and `mv-asset://` MapLibre protocols are registered.
 */
export function ensureVectorProtocolsRegistered(): void {
    sharedRegistry.ensureRegistered();
}

/**
 * Configures the local glyph directory used by `mv-asset://fonts/{fontstack}/{range}.pbf`.
 *
 * @param glyphsPath Local desktop or vault path containing PBF font ranges, or `''` for TinySDF.
 * @param app Optional Obsidian `App` instance.
 */
export function setLocalGlyphsBasePath(glyphsPath: string, app?: App): void {
    sharedRegistry.configureLocalGlyphs(glyphsPath, app);
}

/**
 * Registers a local desktop, OPFS, or small mobile vault `.pmtiles` archive on
 * the singleton `pmtiles://` protocol and returns its MapLibre-ready URL.
 *
 * @param rawPath Archive path (`opfs://...`, `~/Maps/...`, vault-relative, or remote URL).
 * @param app Obsidian `App` instance.
 * @param offlineOnly When `true`, blocks remote `http(s)://` PMTiles URLs (default `true`).
 * @returns Canonical `pmtiles://...` URL string.
 */
export function registerPMTilesArchive(
    rawPath: string,
    app: App,
    offlineOnly: boolean = true,
): string {
    return sharedRegistry.registerArchive(rawPath, app, offlineOnly);
}

/**
 * Disposes singleton MapLibre protocols (`pmtiles://`, `mv-asset://`) and closes
 * all open desktop `FileHandle`s and mobile archive buffers on plugin unload.
 *
 * @returns Promise resolving once all handles and caches are released.
 */
export async function disposeVectorProtocols(): Promise<void> {
    await sharedRegistry.dispose();
}
