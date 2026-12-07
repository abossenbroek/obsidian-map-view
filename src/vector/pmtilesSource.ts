/**
 * @module pmtilesSource
 *
 * Cross-platform O(1)-RAM PMTiles byte-range readers and singleton MapLibre
 * protocol registrations (`pmtiles://` and `mv-asset://`).
 *
 * Implements a 3-tier reader strategy safe across Electron Desktop and
 * iOS/Android Capacitor WKWebView:
 * 1. {@link ElectronFsPMTilesSource}: Lazy desktop `fs.promises.open` byte-range
 *    reader with pooled, idle-closed `FileHandle`s, in-flight read reference
 *    counting, and monotonic close-epoch guards supporting external paths such
 *    as `~/Maps/highveld.pmtiles` without touching Obsidian Sync.
 * 2. {@link OpfsPMTilesSource}: Web Origin Private File System (`opfs://<file>`)
 *    using cached handle lookup + `File.slice().arrayBuffer()` for O(1) RAM on
 *    mobile and desktop, plus atomic OPFS import supporting both `createWritable()`
 *    and an inline Dedicated Web Worker `createSyncAccessHandle()` fallback for
 *    iOS Safari / WKWebView < 26.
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
import { logDebug, logWarn } from 'src/debugLog';
import {
    hasNativeCreateWritable,
    isOpfsSupported,
    isOpfsWriteSupported,
} from 'src/vector/opfsSupport';

export { isOpfsSupported, isOpfsWriteSupported };

/** URI prefix identifying an archive stored in the device's Origin Private File System (OPFS). */
export const OPFS_PREFIX = 'opfs://';

/** Subdirectory inside OPFS where imported `.pmtiles` archives are stored. */
export const OPFS_PMTILES_DIR = 'obsidian-map-view-pmtiles';

/**
 * Maximum archive size (32 MiB) permitted for {@link VaultMemoryPMTilesSource}
 * before refusing in-memory loading to protect mobile WebViews from OOM kills.
 */
export const MAX_VAULT_MEMORY_PMTILES_BYTES = 32 * 1024 * 1024;

/** Minimum valid byte size for a PMTiles v3 archive header. */
export const PMTILES_HEADER_MIN_BYTES = 127;

/** ASCII magic prefix bytes (`"PMTiles"`) required at offset 0 of valid PMTiles archives. */
const PMTILES_MAGIC_BYTES = [0x50, 0x4d, 0x54, 0x69, 0x6c, 0x65, 0x73];

/** Default idle duration (ms) before a pooled desktop `FileHandle` is closed. */
const DEFAULT_IDLE_CLOSE_MS = 30_000;

/** Strict pattern validating PBF glyph range filenames (e.g. `0-255.pbf`). */
const GLYPH_RANGE_FILENAME_RE = /^\d+-\d+\.pbf$/;

/** Strict pattern validating opaque per-source glyph root identifiers. */
const GLYPH_ROOT_ID_RE = /^[a-zA-Z0-9_-]{1,64}$/;

/**
 * Checks whether `value` contains any ASCII control character (`0x00-0x1f` or `0x7f`).
 *
 * @param value Candidate path segment string to inspect.
 * @returns `true` if any ASCII control character is present.
 */
function hasAsciiControlChar(value: string): boolean {
    for (let i = 0; i < value.length; i++) {
        const code = value.charCodeAt(i);
        if (code <= 0x1f || code === 0x7f) {
            return true;
        }
    }
    return false;
}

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
    /** Resolves symlinks to a canonical absolute path (used for containment verification). */
    realpath?(filePath: string): Promise<string>;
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
    relative(from: string, to: string): string;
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
export interface OpfsWritableStreamLike {
    /** Writes a chunk of bytes into the staging swap file. */
    write(data: Uint8Array | ArrayBuffer | Blob): Promise<void>;
    /** Atomically commits written bytes into the target OPFS file. */
    close(): Promise<void>;
    /** Aborts the write without modifying any pre-existing target file. */
    abort?(reason?: unknown): Promise<void>;
}

/**
 * Minimal subset of OPFS `FileSystemFileHandle`.
 */
export interface OpfsFileHandleLike {
    /** Handle kind discriminator (`'file'`). */
    kind: 'file';
    /** Basename of the OPFS file. */
    name: string;
    /** Returns a `File` snapshot usable for O(1)-RAM `slice().arrayBuffer()` reads. */
    getFile(): Promise<File>;
    /** Optional File System Access API writable stream (absent on iOS Safari < 26). */
    createWritable?: () => Promise<OpfsWritableStreamLike>;
}

/**
 * Minimal subset of OPFS `FileSystemDirectoryHandle`.
 */
export interface OpfsDirectoryHandleLike {
    /** Handle kind discriminator (`'directory'`). */
    kind: 'directory';
    /** Directory name. */
    name: string;
    /** Opens or creates a child subdirectory handle. */
    getDirectoryHandle(
        name: string,
        options?: { create?: boolean },
    ): Promise<OpfsDirectoryHandleLike>;
    /** Opens or creates a child file handle. */
    getFileHandle(
        name: string,
        options?: { create?: boolean },
    ): Promise<OpfsFileHandleLike>;
    /** Deletes a child entry by name. */
    removeEntry(name: string): Promise<void>;
    /** Optional async entry iterator. */
    entries?: () => AsyncIterable<
        [string, OpfsFileHandleLike | OpfsDirectoryHandleLike]
    >;
    /** Optional async value iterator. */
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
 * Parsed and strictly validated components of an `mv-asset://fonts/<rootId>/<fontstack>/<range>.pbf` URL.
 */
export interface ValidatedMvAssetGlyphPath {
    /** Opaque per-source root identifier registered via {@link registerLocalGlyphRoot}. */
    rootId: string;
    /** Validated single-segment font stack directory name (no separators, traversal, or control chars). */
    fontstack: string;
    /** Validated PBF range filename strictly matching `/^\d+-\d+\.pbf$/`. */
    rangeFile: string;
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

/**
 * Optional dependency-injection hooks for {@link importPmtilesToOpfs} (used in unit tests).
 */
export interface ImportOpfsOptions {
    /** Optional OPFS directory provider overriding `navigator.storage.getDirectory()`. */
    dirOverride?: () => Promise<OpfsDirectoryHandleLike>;
    /** Optional storage quota estimator overriding `navigator.storage.estimate()`. */
    estimateStorage?: () => Promise<{ quota?: number; usage?: number }>;
    /** Optional worker import runner overriding the inline Dedicated Web Worker fallback. */
    workerImportRunner?: (file: Blob, safeName: string) => Promise<void>;
    /** Optional explicit override for whether `createWritable` is available. */
    supportsCreateWritable?: boolean;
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
 * Lazily loads Node's `path` module on Desktop Electron only.
 *
 * @returns `NodePathLike` implementation, or `null` on mobile/non-Node runtimes.
 */
function loadDesktopPath(): NodePathLike | null {
    const nodeRequire = getDesktopNodeRequire();
    if (!nodeRequire) return null;
    try {
        return nodeRequire('path') as NodePathLike;
    } catch {
        return null;
    }
}

/**
 * Resolves a user-configured local desktop filesystem path (trusted settings
 * input, NEVER untrusted URL segments), expanding a leading `~` via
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

    const pathMod = loadDesktopPath();
    if (pathMod) {
        try {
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
 * Parses and strictly validates an `mv-asset://fonts/<rootId>/<fontstack>/<range>.pbf`
 * request URL against path traversal, tilde expansion, drive letters, null bytes,
 * control characters, malformed percent-encoding, and non-PBF extensions.
 *
 * @param url Candidate `mv-asset://` request URL.
 * @returns Strictly validated `{ rootId, fontstack, rangeFile }` components.
 * @throws When the URL scheme, segment count, encoding, characters, or `.pbf` range syntax are invalid.
 */
export function parseAndValidateMvAssetGlyphUrl(
    url: string,
): ValidatedMvAssetGlyphPath {
    const prefix = 'mv-asset://fonts/';
    if (!url.startsWith(prefix)) {
        throw new Error(`Unsupported mv-asset URL: ${url}`);
    }
    const rawTail = url.slice(prefix.length);
    const rawSegments = rawTail.split('/');
    if (rawSegments.length !== 3) {
        throw new Error(
            `Rejected mv-asset glyph URL with invalid segment count: ${url}`,
        );
    }

    const decoded: string[] = [];
    for (const seg of rawSegments) {
        let value: string;
        try {
            value = decodeURIComponent(seg);
        } catch (err: unknown) {
            throw new Error(
                `Rejected malformed percent-encoding in mv-asset URL: ${url}`,
                { cause: err },
            );
        }
        if (
            !value ||
            value === '.' ||
            value === '..' ||
            value.includes('..') ||
            value.includes('/') ||
            value.includes('\\') ||
            value.includes(':') ||
            value.startsWith('~') ||
            hasAsciiControlChar(value)
        ) {
            throw new Error(`Rejected unsafe mv-asset glyph segment: ${value}`);
        }
        decoded.push(value);
    }

    const [rootId, fontstack, rangeFile] = decoded;
    if (!GLYPH_ROOT_ID_RE.test(rootId)) {
        throw new Error(`Rejected invalid mv-asset glyph root ID: ${rootId}`);
    }
    if (!GLYPH_RANGE_FILENAME_RE.test(rangeFile)) {
        throw new Error(
            `Rejected non-PBF glyph range filename in mv-asset URL: ${rangeFile}`,
        );
    }

    return { rootId, fontstack, rangeFile };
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
 * Shares a single lazily-opened `FileHandle` per archive, defers idle closing
 * while any read is in flight (`inFlightReads > 0`), and uses a monotonic
 * `closeEpoch` so a concurrent `close()` never leaks or poisons a resolving
 * `fs.promises.open()`.
 */
export class ElectronFsPMTilesSource implements Source {
    private readonly rawPath: string;
    private readonly resolvedPath: string;
    private readonly idleCloseMs: number;
    private readonly injectedFs?: FsPromisesLike;
    private handle: FsFileHandleLike | null = null;
    private openPromise: Promise<FsFileHandleLike> | null = null;
    private idleTimer: number | null = null;
    private inFlightReads = 0;
    private closeEpoch = 0;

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
            50,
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
        this.cancelIdleClose();
        this.inFlightReads++;
        try {
            const fh = await this.acquireHandle();
            throwIfAborted(signal);

            const buffer = new Uint8Array(length);
            if (length === 0) {
                return { data: buffer.buffer };
            }

            const { bytesRead } = await fh.read(buffer, 0, length, offset);
            throwIfAborted(signal);

            if (bytesRead === length) {
                return { data: buffer.buffer };
            }
            const trimmed = buffer.slice(0, bytesRead);
            return { data: trimmed.buffer };
        } finally {
            this.inFlightReads = Math.max(0, this.inFlightReads - 1);
            if (this.inFlightReads === 0 && this.handle !== null) {
                this.scheduleIdleClose();
            }
        }
    }

    /**
     * Immediately increments `closeEpoch`, cancels pending idle timers, and
     * closes any active or in-flight `FileHandle`.
     *
     * @returns Promise resolving once the handle is closed.
     */
    async close(): Promise<void> {
        this.closeEpoch++;
        this.cancelIdleClose();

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
                // Ignore failed or already-closed open during teardown.
            }
        }
    }

    private async acquireHandle(): Promise<FsFileHandleLike> {
        if (this.handle !== null) {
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
        const openEpoch = this.closeEpoch;
        const opening = fsMod
            .open(this.resolvedPath, 'r')
            .then(async (opened) => {
                if (this.closeEpoch !== openEpoch) {
                    try {
                        await opened.close();
                    } catch {
                        // Ignore close error on stale handle.
                    }
                    throw new Error(
                        `PMTiles file handle closed while opening (${this.rawPath})`,
                    );
                }
                this.handle = opened;
                if (this.openPromise === opening) {
                    this.openPromise = null;
                }
                return opened;
            })
            .catch((err: unknown) => {
                if (this.openPromise === opening) {
                    this.openPromise = null;
                }
                throw err;
            });
        this.openPromise = opening;
        return opening;
    }

    private cancelIdleClose(): void {
        if (this.idleTimer !== null) {
            window.clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private scheduleIdleClose(): void {
        this.cancelIdleClose();
        this.idleTimer = window.setTimeout(() => {
            this.idleTimer = null;
            if (this.inFlightReads === 0) {
                void this.close();
            }
        }, this.idleCloseMs);
    }
}

/**
 * Sanitizes an OPFS archive name, stripping any `opfs://` prefix
 * case-insensitively before trimming and rejecting path traversal, separators,
 * colons, control characters, or empty names.
 *
 * @param rawName Raw filename or `opfs://` URI.
 * @returns Safe basename suitable for OPFS `getFileHandle`.
 * @throws When the name is empty, contains path traversal (`..`), or contains invalid path characters.
 */
export function sanitizeOpfsFileName(rawName: string): string {
    const withoutScheme = rawName
        .trim()
        .replace(/^opfs:\/\//i, '')
        .trim();
    if (
        !withoutScheme ||
        withoutScheme === '.' ||
        withoutScheme === '..' ||
        withoutScheme.includes('/') ||
        withoutScheme.includes('\\') ||
        withoutScheme.includes('..') ||
        withoutScheme.includes(':') ||
        withoutScheme.startsWith('~') ||
        hasAsciiControlChar(withoutScheme)
    ) {
        throw new Error(`Invalid OPFS PMTiles filename: "${rawName}"`);
    }
    return withoutScheme.replace(/[^a-zA-Z0-9._-]/g, '_');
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
 * Verifies that `file` begins with the 7-byte ASCII `"PMTiles"` magic header
 * and meets the minimum 127-byte PMTiles v3 header size.
 *
 * @param file Candidate `.pmtiles` `File` or `Blob`.
 * @returns Promise resolving once the header bytes are validated.
 * @throws When the file is too small or lacks the `"PMTiles"` magic header.
 */
export async function validatePmtilesMagicHeader(file: Blob): Promise<void> {
    if (file.size < PMTILES_HEADER_MIN_BYTES) {
        throw new Error(
            `File is too small (${file.size} bytes) to be a valid PMTiles archive (minimum ${PMTILES_HEADER_MIN_BYTES} bytes).`,
        );
    }
    const headBuf = await file
        .slice(0, PMTILES_MAGIC_BYTES.length)
        .arrayBuffer();
    const head = new Uint8Array(headBuf);
    if (head.byteLength < PMTILES_MAGIC_BYTES.length) {
        throw new Error('Could not read PMTiles header bytes from file.');
    }
    for (let i = 0; i < PMTILES_MAGIC_BYTES.length; i++) {
        if (head[i] !== PMTILES_MAGIC_BYTES[i]) {
            throw new Error(
                'Selected file is not a valid PMTiles archive (missing "PMTiles" magic header).',
            );
        }
    }
}

/**
 * Builds the self-contained Dedicated Web Worker JavaScript source used on
 * platforms lacking `FileSystemFileHandle.createWritable()` (notably iOS
 * Safari / WKWebView < 26).
 *
 * Uses `await` on all `FileSystemSyncAccessHandle` operations for compatibility
 * with older async iOS 15.2-16.3 WebKit implementations as well as synchronous
 * modern WebKit/Chromium handles. Writes into `<targetName>.part` first:
 * pre-existing archives are preserved atomically when `FileSystemFileHandle.move()`
 * succeeds or if failure occurs during `.part` staging before copying begins;
 * when `move()` is unavailable, the staged copy fallback truncates the target
 * before copying and cannot guarantee atomicity on mid-copy quota/I/O failures
 * (newly created targets are deleted on error).
 *
 * @returns Plain ES5-compatible worker script string (zero Node APIs, zero regex lookbehinds).
 */
export function buildOpfsImportWorkerSource(): string {
    return [
        'self.onmessage = async function (ev) {',
        '  var msg = ev.data;',
        '  var blob = msg.blob;',
        '  var dirName = msg.dirName;',
        '  var targetName = msg.targetName;',
        '  var existedBefore = Boolean(msg.existedBefore);',
        '  var partName = targetName + ".part";',
        '  var dir = null;',
        '  var partHandle = null;',
        '  var access = null;',
        '  var targetAccess = null;',
        '  var beganCopyToTarget = false;',
        '  try {',
        '    var root = await navigator.storage.getDirectory();',
        '    dir = await root.getDirectoryHandle(dirName, { create: true });',
        '    partHandle = await dir.getFileHandle(partName, { create: true });',
        '    if (typeof partHandle.createSyncAccessHandle !== "function") {',
        '      throw new Error("OPFS createSyncAccessHandle() is unavailable in this WebView.");',
        '    }',
        '    access = await partHandle.createSyncAccessHandle();',
        '    await access.truncate(0);',
        '    var chunkSize = 4 * 1024 * 1024;',
        '    for (var offset = 0; offset < blob.size; offset += chunkSize) {',
        '      var slice = blob.slice(offset, Math.min(blob.size, offset + chunkSize));',
        '      var buf = await slice.arrayBuffer();',
        '      await access.write(new Uint8Array(buf), { at: offset });',
        '    }',
        '    await access.flush();',
        '    await access.close();',
        '    access = null;',
        '    var moved = false;',
        '    if (typeof partHandle.move === "function") {',
        '      try {',
        '        await partHandle.move(dir, targetName);',
        '        moved = true;',
        '      } catch (_moveTwoArgErr) {',
        '        try {',
        '          await partHandle.move(targetName);',
        '          moved = true;',
        '        } catch (_moveOneArgErr) {',
        '          moved = false;',
        '        }',
        '      }',
        '    }',
        '    if (!moved) {',
        '      var stagedFile = await partHandle.getFile();',
        '      var targetHandle = await dir.getFileHandle(targetName, { create: true });',
        '      beganCopyToTarget = true;',
        '      targetAccess = await targetHandle.createSyncAccessHandle();',
        '      await targetAccess.truncate(0);',
        '      for (var pos = 0; pos < stagedFile.size; pos += chunkSize) {',
        '        var partBuf = await stagedFile.slice(pos, Math.min(stagedFile.size, pos + chunkSize)).arrayBuffer();',
        '        await targetAccess.write(new Uint8Array(partBuf), { at: pos });',
        '      }',
        '      await targetAccess.flush();',
        '      await targetAccess.close();',
        '      targetAccess = null;',
        '      await dir.removeEntry(partName);',
        '    }',
        '    self.postMessage({ ok: true });',
        '  } catch (err) {',
        '    try { if (access) await access.close(); } catch (_e1) {}',
        '    try { if (targetAccess) await targetAccess.close(); } catch (_e2) {}',
        '    try { if (dir) await dir.removeEntry(partName); } catch (_e3) {}',
        '    try { if (dir && beganCopyToTarget && !existedBefore) await dir.removeEntry(targetName); } catch (_e4) {}',
        '    self.postMessage({ ok: false, error: err && err.message ? err.message : String(err) });',
        '  }',
        '};',
    ].join('\n');
}

/**
 * Runs an inline Dedicated Web Worker that streams `file` into OPFS via
 * `FileSystemFileHandle.createSyncAccessHandle()` (required on iOS Safari /
 * WKWebView < 26 where `createWritable()` is absent).
 *
 * Writes into a temporary `<safeName>.part` staging file first. Where
 * `FileSystemFileHandle.move()` is supported, promotes atomically; otherwise
 * falls back to a staged copy into `<safeName>` while preserving any
 * pre-existing archive if staging fails.
 *
 * @param file Validated `.pmtiles` `Blob` or `File`.
 * @param safeName Sanitized destination filename inside `OPFS_PMTILES_DIR`.
 * @param existedBefore Whether `<safeName>` already existed in OPFS before this import.
 * @returns Promise resolving once the archive is fully flushed and finalized.
 * @throws When the worker cannot start or `createSyncAccessHandle()` fails.
 */
function importPmtilesViaSyncAccessWorker(
    file: Blob,
    safeName: string,
    existedBefore: boolean,
): Promise<void> {
    const workerSource = buildOpfsImportWorkerSource();

    return new Promise<void>((resolve, reject) => {
        const blobUrl = URL.createObjectURL(
            new Blob([workerSource], { type: 'text/javascript' }),
        );
        let worker: Worker;
        try {
            worker = new Worker(blobUrl);
        } catch (err: unknown) {
            URL.revokeObjectURL(blobUrl);
            reject(
                new Error(
                    `Failed to start OPFS import worker: ${err instanceof Error ? err.message : 'worker error'}`,
                    { cause: err },
                ),
            );
            return;
        }

        const cleanup = () => {
            worker.terminate();
            URL.revokeObjectURL(blobUrl);
        };

        worker.onmessage = (
            ev: MessageEvent<{ ok: boolean; error?: string }>,
        ) => {
            cleanup();
            if (ev.data?.ok) {
                resolve();
            } else {
                reject(
                    new Error(
                        ev.data?.error ||
                            'OPFS Dedicated Worker import failed.',
                    ),
                );
            }
        };
        worker.onerror = (ev: ErrorEvent) => {
            cleanup();
            reject(
                new Error(
                    ev.message || 'OPFS Dedicated Worker encountered an error.',
                ),
            );
        };

        worker.postMessage({
            blob: file,
            dirName: OPFS_PMTILES_DIR,
            targetName: safeName,
            existedBefore,
        });
    });
}

/**
 * Cross-platform O(1)-RAM PMTiles `Source` backed by the Web Origin Private
 * File System (`opfs://<filename>`).
 *
 * Caches the resolved OPFS `File` snapshot across byte-range reads (invalidated
 * automatically on overwrite/delete via {@link invalidateCache}) and slices
 * ranges via `File.slice().arrayBuffer()` to avoid iOS WKWebView OOM kills and
 * Capacitor HTTP `206` bugs.
 */
export class OpfsPMTilesSource implements Source {
    private readonly fileName: string;
    private readonly dirOverride?: () => Promise<OpfsDirectoryHandleLike>;
    private cachedFilePromise: Promise<File> | null = null;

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
     * Invalidates the cached OPFS `File` handle so subsequent reads open any
     * newly imported version of the archive.
     */
    invalidateCache(): void {
        this.cachedFilePromise = null;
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
        const file = await this.getCachedFile();
        throwIfAborted(signal);
        const slice = file.slice(offset, offset + length);
        const data = await slice.arrayBuffer();
        throwIfAborted(signal);
        return { data };
    }

    private getCachedFile(): Promise<File> {
        if (this.cachedFilePromise !== null) {
            return this.cachedFilePromise;
        }
        const loading = (async () => {
            const dir = this.dirOverride
                ? await this.dirOverride()
                : await getOpfsPmtilesDirectory();
            const fileHandle = await dir.getFileHandle(this.fileName, {
                create: false,
            });
            return fileHandle.getFile();
        })().catch((err: unknown) => {
            if (this.cachedFilePromise === loading) {
                this.cachedFilePromise = null;
            }
            throw err;
        });
        this.cachedFilePromise = loading;
        return loading;
    }
}

/**
 * Imports a user-selected `.pmtiles` `File` or `Blob` into device-local OPFS
 * storage (`opfs://<filename>`) so large regional archives stay excluded from
 * Obsidian Sync and readable in O(1) RAM on iOS/Android and Desktop.
 *
 * Enforces:
 * 1. PMTiles magic header & minimum size validation BEFORE touching OPFS.
 * 2. Storage quota check via `navigator.storage.estimate()` when available.
 * 3. Feature detection BEFORE creating any OPFS entry (zero 0-byte ghost files).
 * 4. Atomic `writable.abort()` on failure (never committing truncated data over
 *    a pre-existing archive) AND Dedicated Web Worker `createSyncAccessHandle()`
 *    staging fallback for iOS Safari / WKWebView < 26.
 * 5. Cache eviction of any previously loaded `opfs://<safeName>` protocol entry.
 *
 * @param file User-selected `File` or `Blob` to persist into OPFS.
 * @param fileName Optional explicit archive name (defaults to `file.name` when `file` is a `File`).
 * @param options Optional dependency overrides for unit testing.
 * @returns Promise resolving to the stored archive name, canonical `opfs://` URI, and byte size.
 * @throws When validation fails, quota is exceeded, OPFS writing is unsupported, or writing fails.
 */
export async function importPmtilesToOpfs(
    file: File | Blob,
    fileName?: string,
    options: ImportOpfsOptions = {},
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

    // 1. Validate PMTiles v3 magic header & minimum size before touching OPFS
    await validatePmtilesMagicHeader(file);

    // 2. Check available storage quota before writing
    const estimator =
        options.estimateStorage ??
        (typeof (window.navigator as { storage?: { estimate?: unknown } })
            ?.storage?.estimate === 'function'
            ? () =>
                  (
                      window.navigator as unknown as {
                          storage: {
                              estimate(): Promise<{
                                  quota?: number;
                                  usage?: number;
                              }>;
                          };
                      }
                  ).storage.estimate()
            : null);
    if (estimator) {
        try {
            const est = await estimator();
            if (
                typeof est.quota === 'number' &&
                typeof est.usage === 'number' &&
                est.quota > 0
            ) {
                const available = Math.max(0, est.quota - est.usage);
                if (file.size > available) {
                    const neededMb = (file.size / (1024 * 1024)).toFixed(1);
                    const availMb = (available / (1024 * 1024)).toFixed(1);
                    throw new Error(
                        `Insufficient device offline storage quota: "${safeName}" needs ${neededMb} MB, only ${availMb} MB available.`,
                    );
                }
            }
        } catch (err: unknown) {
            if (
                err instanceof Error &&
                err.message.startsWith('Insufficient device offline storage')
            ) {
                throw err;
            }
            // Non-fatal: some WebViews throw or omit quota details in estimate().
        }
    }

    const dir = options.dirOverride
        ? await options.dirOverride()
        : await getOpfsPmtilesDirectory();

    // Check if an archive with this name already existed so error cleanup never deletes a good file
    let existingHandle: OpfsFileHandleLike | null;
    try {
        existingHandle = await dir.getFileHandle(safeName, { create: false });
    } catch {
        existingHandle = null;
    }
    const existedBefore = existingHandle !== null;

    // 3. Feature-detect createWritable BEFORE creating any target file handle
    const canTryCreateWritable =
        options.supportsCreateWritable !== undefined
            ? options.supportsCreateWritable
            : existingHandle !== null
              ? typeof existingHandle.createWritable === 'function'
              : hasNativeCreateWritable();

    let usedCreateWritable = false;
    if (canTryCreateWritable) {
        const fileHandle =
            existingHandle ??
            (await dir.getFileHandle(safeName, { create: true }));

        if (typeof fileHandle.createWritable === 'function') {
            usedCreateWritable = true;
            const writable = await fileHandle.createWritable();
            try {
                const chunkSize = 4 * 1024 * 1024;
                for (let offset = 0; offset < file.size; offset += chunkSize) {
                    const chunkBuf = await file
                        .slice(offset, Math.min(file.size, offset + chunkSize))
                        .arrayBuffer();
                    await writable.write(chunkBuf);
                }
                await writable.close();
            } catch (err: unknown) {
                try {
                    if (typeof writable.abort === 'function') {
                        await writable.abort(err);
                    }
                } catch {
                    // Ignore secondary abort error.
                }
                if (!existedBefore) {
                    try {
                        await dir.removeEntry(safeName);
                    } catch {
                        // Ignore cleanup error if entry was not committed.
                    }
                }
                throw err;
            }
        } else if (!existedBefore) {
            // Remove newly-created empty placeholder before falling back to Worker
            try {
                await dir.removeEntry(safeName);
            } catch {
                // Ignore cleanup error.
            }
        }
    }

    if (!usedCreateWritable) {
        if (options.workerImportRunner) {
            await options.workerImportRunner(file, safeName);
        } else {
            await importPmtilesViaSyncAccessWorker(
                file,
                safeName,
                existedBefore,
            );
        }
    }

    const uri = `${OPFS_PREFIX}${safeName}`;
    refreshRegisteredOpfsArchive(uri);
    logDebug('vector:opfs', 'Imported PMTiles archive to OPFS', {
        name: safeName,
        sizeBytes: file.size,
        method: usedCreateWritable ? 'createWritable' : 'syncAccessWorker',
    });

    return {
        name: safeName,
        uri,
        sizeBytes: file.size,
    };
}

/**
 * Lists all `.pmtiles` archives currently stored in device-local OPFS storage
 * (excluding temporary `.part` staging files).
 *
 * @param dirOverride Optional OPFS directory provider injected for unit tests.
 * @returns Promise resolving to sorted {@link OpfsPmtilesEntry} records (empty array if OPFS is unavailable).
 */
export async function listOpfsPmtiles(
    dirOverride?: () => Promise<OpfsDirectoryHandleLike>,
): Promise<OpfsPmtilesEntry[]> {
    if (!dirOverride && !isOpfsSupported()) {
        return [];
    }
    const dir = dirOverride
        ? await dirOverride()
        : await getOpfsPmtilesDirectory();
    const entries: OpfsPmtilesEntry[] = [];

    const pushIfArchive = async (
        name: string,
        handle: OpfsFileHandleLike | OpfsDirectoryHandleLike,
    ) => {
        if (handle.kind !== 'file' || name.endsWith('.part')) {
            return;
        }
        const file = await handle.getFile();
        entries.push({
            name,
            uri: `${OPFS_PREFIX}${name}`,
            sizeBytes: file.size,
            lastModified: file.lastModified ?? 0,
        });
    };

    if (typeof dir.values === 'function') {
        for await (const handle of dir.values()) {
            await pushIfArchive(handle.name, handle);
        }
    } else if (typeof dir.entries === 'function') {
        for await (const [name, handle] of dir.entries()) {
            await pushIfArchive(name, handle);
        }
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

/**
 * Deletes a `.pmtiles` archive from device-local OPFS storage and evicts any
 * cached protocol/reader entry for `opfs://<safeName>`.
 *
 * @param name Archive filename or `opfs://<filename>` URI to remove.
 * @param dirOverride Optional OPFS directory provider injected for unit tests.
 * @returns Promise resolving to `true` if deleted, or `false` if OPFS is unsupported or file was absent.
 */
export async function deleteOpfsPmtiles(
    name: string,
    dirOverride?: () => Promise<OpfsDirectoryHandleLike>,
): Promise<boolean> {
    if (!dirOverride && !isOpfsSupported()) {
        return false;
    }
    const safeName = sanitizeOpfsFileName(name);
    const dir = dirOverride
        ? await dirOverride()
        : await getOpfsPmtilesDirectory();
    try {
        await dir.removeEntry(safeName);
        await evictPMTilesArchiveCache(`${OPFS_PREFIX}${safeName}`);
        logDebug('vector:opfs', 'Deleted PMTiles archive from OPFS', {
            name: safeName,
        });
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
        })().catch((err: unknown) => {
            this.loadPromise = null;
            throw err;
        });
        this.loadPromise = loading;
        return loading;
    }
}

interface RegisteredGlyphRoot {
    rawPath: string;
    vaultBasePath: string;
}

/**
 * Extracts the archive key from a MapLibre `pmtiles://` tile or TileJSON request URL.
 *
 * Strips the leading `pmtiles://` prefix and any trailing `/{z}/{x}/{y}` tile coordinates.
 *
 * @param url Full `pmtiles://...` request URL.
 * @returns Archive key registered in `PMTilesProtocolRegistry`.
 */
export function extractPMTilesArchiveKeyFromUrl(url: string): string {
    const withoutScheme = url.replace(/^pmtiles:\/\//i, '');
    return withoutScheme.replace(/\/\d+\/\d+\/\d+$/, '');
}

/** Minimum interval between repeated PMTiles warning log entries per archive key. */
const PMTILES_WARN_THROTTLE_MS = 5000;

/**
 * Manages singleton `pmtiles://` and `mv-asset://` MapLibre GL protocols,
 * per-source local glyph root containment, strict archive-key allowlisting, and
 * clean disposal of all open file handles on plugin unload.
 */
export class VectorProtocolRegistry {
    private protocol: Protocol | null = null;
    private protocolsRegistered = false;
    private desktopSources = new Map<string, ElectronFsPMTilesSource>();
    private opfsSources = new Map<string, OpfsPMTilesSource>();
    private vaultMemorySources = new Map<string, VaultMemoryPMTilesSource>();
    private registeredArchives = new Map<
        string,
        { archive: PMTiles; source: Source }
    >();
    private registeredRemoteOnlineKeys = new Set<string>();
    private glyphRoots = new Map<string, RegisteredGlyphRoot>();
    private glyphPathToRootId = new Map<string, string>();
    private lastWarnAtByArchive = new Map<string, number>();
    private nextGlyphRootSeq = 1;
    private vaultAdapter: VaultAdapterLike | null = null;
    private vaultBasePath = '';
    private readonly fsPromisesOverride?: FsPromisesLike;
    private readonly pathOverride?: NodePathLike;

    /**
     * Constructs a `VectorProtocolRegistry` (with optional fs/path overrides for unit testing).
     *
     * @param overrides Optional desktop `fs/promises` and `path` mocks used in tests.
     */
    constructor(overrides?: {
        fsPromises?: FsPromisesLike;
        pathMod?: NodePathLike;
    }) {
        this.fsPromisesOverride = overrides?.fsPromises;
        this.pathOverride = overrides?.pathMod;
    }

    /**
     * Idempotently registers the singleton `pmtiles` and `mv-asset` protocols
     * with `maplibregl.addProtocol()`.
     */
    ensureRegistered(): void {
        if (this.protocolsRegistered) {
            return;
        }
        this.protocol = new Protocol();
        maplibregl.addProtocol('pmtiles', (params, abortController) =>
            this.handlePMTilesRequest(params, abortController),
        );
        maplibregl.addProtocol('mv-asset', (params, abortController) =>
            this.handleMvAssetRequest(params.url, abortController),
        );
        this.protocolsRegistered = true;
    }

    /**
     * Registers a per-source local glyph directory and returns an opaque
     * `rootId` encoded into `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf`.
     *
     * Multiple open maps with different `localGlyphsPath` settings (or TinySDF
     * vs local PBF) stay completely isolated.
     *
     * @param glyphsPath Local desktop or vault folder containing PBF font ranges.
     * @param app Optional Obsidian `App` providing vault adapter access.
     * @returns Opaque `rootId` string, or `''` if `glyphsPath` is empty.
     */
    registerLocalGlyphRoot(glyphsPath: string, app?: App): string {
        if (app?.vault?.adapter) {
            this.captureVaultAdapter(app);
        }
        const trimmed = glyphsPath.trim();
        if (!trimmed) {
            return '';
        }
        const dedupKey = `${this.vaultBasePath}|${trimmed}`;
        const existingId = this.glyphPathToRootId.get(dedupKey);
        if (existingId) {
            return existingId;
        }
        const rootId = `r${this.nextGlyphRootSeq++}`;
        this.glyphRoots.set(rootId, {
            rawPath: trimmed,
            vaultBasePath: this.vaultBasePath,
        });
        this.glyphPathToRootId.set(dedupKey, rootId);
        return rootId;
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
            this.registeredRemoteOnlineKeys.add(trimmed);
            return `pmtiles://${trimmed}`;
        }

        let source: Source;
        if (/^opfs:\/\//i.test(trimmed)) {
            const safeName = sanitizeOpfsFileName(trimmed);
            const canonicalKey = `${OPFS_PREFIX}${safeName}`;
            let opfsSource = this.opfsSources.get(canonicalKey);
            if (!opfsSource) {
                opfsSource = new OpfsPMTilesSource(canonicalKey);
                this.opfsSources.set(canonicalKey, opfsSource);
            }
            source = opfsSource;
        } else if (Platform.isDesktopApp) {
            const resolved = resolveDesktopPath(trimmed, this.vaultBasePath);
            let desktopSource = this.desktopSources.get(resolved);
            if (!desktopSource) {
                desktopSource = new ElectronFsPMTilesSource(trimmed, {
                    vaultBasePath: this.vaultBasePath,
                    fsPromises: this.fsPromisesOverride,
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
            this.registeredArchives.set(archiveKey, { archive, source });
        }
        return `pmtiles://${archiveKey}`;
    }

    /**
     * Refreshes an already-registered OPFS archive in-place (invoked when
     * `importPmtilesToOpfs()` overwrites an existing filename) so live open
     * maps keep a valid registered key while immediately reading the new bytes.
     *
     * @param archiveKey Canonical `opfs://<filename>` key.
     * @param dirOverride Optional OPFS directory provider injected for unit tests.
     */
    refreshRegisteredOpfsArchive(
        archiveKey: string,
        dirOverride?: () => Promise<OpfsDirectoryHandleLike>,
    ): void {
        const wasRegistered =
            this.registeredArchives.has(archiveKey) ||
            this.opfsSources.has(archiveKey);
        const oldOpfs = this.opfsSources.get(archiveKey);
        if (oldOpfs) {
            oldOpfs.invalidateCache();
            this.opfsSources.delete(archiveKey);
        }
        this.registeredArchives.delete(archiveKey);
        this.protocol?.tiles.delete(archiveKey);

        if (wasRegistered && /^opfs:\/\//i.test(archiveKey)) {
            const freshSource = new OpfsPMTilesSource(archiveKey, dirOverride);
            const freshArchive = new PMTiles(freshSource);
            this.opfsSources.set(archiveKey, freshSource);
            this.registeredArchives.set(archiveKey, {
                archive: freshArchive,
                source: freshSource,
            });
            this.protocol?.add(freshArchive);
        }
    }

    /**
     * Replaces the cached `PMTiles` wrapper in-place for a registered local
     * archive (`desktop-fs://`, `opfs://`, or `vault-mem://`) while keeping
     * `archiveKey` registered and preserving active desktop file handles for
     * other open maps.
     *
     * Clears `pmtiles`'s rejected header promise (and any cached OPFS `File`
     * handle) so subsequent tile or TileJSON retries recover automatically
     * without requiring `registerArchive()` to be called again.
     *
     * @param archiveKey Canonical local archive key.
     */
    resetLocalArchiveCacheInPlace(archiveKey: string): void {
        const entry = this.registeredArchives.get(archiveKey);
        if (!entry) {
            return;
        }
        const opfs = this.opfsSources.get(archiveKey);
        if (opfs) {
            opfs.invalidateCache();
        }
        const freshArchive = new PMTiles(entry.source);
        this.registeredArchives.set(archiveKey, {
            archive: freshArchive,
            source: entry.source,
        });
        this.protocol?.add(freshArchive);
    }

    /**
     * Evicts a cached OPFS, desktop filesystem, or vault-memory archive entry
     * (closing any open desktop file handle cleanly) so deleted or failed
     * archives are removed from the registry and can recover on retry.
     *
     * @param archiveKey Canonical archive key (e.g. `opfs://...`, `desktop-fs://...`, `vault-mem://...`).
     * @returns Promise resolving once any associated desktop `FileHandle` is closed.
     */
    async evictArchive(archiveKey: string): Promise<void> {
        const opfs = this.opfsSources.get(archiveKey);
        if (opfs) {
            opfs.invalidateCache();
            this.opfsSources.delete(archiveKey);
        }

        const closing: Promise<void>[] = [];
        for (const [resolvedPath, desktopSource] of this.desktopSources) {
            if (
                desktopSource.getKey() === archiveKey ||
                resolvedPath === archiveKey
            ) {
                closing.push(desktopSource.close());
                this.desktopSources.delete(resolvedPath);
            }
        }
        for (const [vaultPath, memSource] of this.vaultMemorySources) {
            if (memSource.getKey() === archiveKey || vaultPath === archiveKey) {
                memSource.dispose();
                this.vaultMemorySources.delete(vaultPath);
            }
        }

        this.registeredArchives.delete(archiveKey);
        this.registeredRemoteOnlineKeys.delete(archiveKey);
        this.lastWarnAtByArchive.delete(archiveKey);
        this.lastWarnAtByArchive.delete(`unregistered:${archiveKey}`);
        this.protocol?.tiles.delete(archiveKey);
        await Promise.all(closing);
    }

    /**
     * Handles a `pmtiles://` protocol request, strictly refusing any
     * unregistered archive key so `pmtiles.Protocol` can NEVER silently spawn a
     * network `FetchSource` for an unknown key.
     *
     * On non-abort I/O or header errors for local archives (`desktop-fs://`,
     * `opfs://`, `vault-mem://`), replaces the `PMTiles` wrapper in-place via
     * `resetLocalArchiveCacheInPlace()` while keeping the archive key
     * registered so `pmtiles`'s cached rejected header promise clears and
     * subsequent retries recover automatically.
     *
     * For remote online archives, deletes only the cached `Protocol.tiles`
     * entry (`activeProtocol.tiles.delete(archiveKey)`) on non-abort errors
     * while keeping `archiveKey` in `registeredRemoteOnlineKeys`. This is an
     * intentional trade-off: evicting the `Protocol.tiles` entry guarantees
     * that BOTH poisoned header promises AND poisoned leaf-directory promises
     * inside `pmtiles@4.5.0`'s `SharedPromiseCache` are cleared so a briefly
     * offline remote archive recovers cleanly on retry, at the cost of
     * re-fetching the archive header/directories after a transient tile-body
     * failure.
     *
     * @param params MapLibre `RequestParameters` for a `pmtiles://` URL.
     * @param abortController Abort controller for the tile request.
     * @returns Promise resolving to the tile or TileJSON resource response.
     * @throws When the protocol is disposed, the archive key was not registered, or reading fails.
     */
    async handlePMTilesRequest(
        params: {
            url: string;
            type?: 'string' | 'json' | 'arrayBuffer' | 'image';
        },
        abortController: AbortController,
    ): Promise<{ data: unknown; cacheControl?: string; expires?: string }> {
        const activeProtocol = this.protocol;
        if (!activeProtocol) {
            throw new Error('PMTiles protocol has been disposed');
        }
        const archiveKey = extractPMTilesArchiveKeyFromUrl(params.url);
        if (
            !this.registeredArchives.has(archiveKey) &&
            !this.registeredRemoteOnlineKeys.has(archiveKey)
        ) {
            this.logThrottledArchiveWarn(
                `unregistered:${archiveKey}`,
                'Refused unregistered PMTiles archive key',
                archiveKey,
            );
            throw new Error(
                `[Map View Offline Guard] Refused unregistered PMTiles archive key: ${archiveKey}`,
            );
        }
        let failedInstance: PMTiles | undefined;
        try {
            const pending = activeProtocol.tilev4(params, abortController);
            failedInstance = activeProtocol.tiles.get(archiveKey);
            return await pending;
        } catch (err: unknown) {
            const isAbortErrorName =
                typeof err === 'object' &&
                err !== null &&
                (err as { name?: unknown }).name === 'AbortError';
            const isAbort =
                isAbortErrorName ||
                (abortController.signal.aborted &&
                    err === abortController.signal.reason);
            if (!isAbort) {
                this.logThrottledArchiveWarn(
                    archiveKey,
                    `PMTiles request failed for "${archiveKey}"`,
                    err,
                );
            }
            if (
                !isAbort &&
                this.protocol === activeProtocol &&
                failedInstance !== undefined &&
                activeProtocol.tiles.get(archiveKey) === failedInstance
            ) {
                if (this.registeredArchives.has(archiveKey)) {
                    this.resetLocalArchiveCacheInPlace(archiveKey);
                } else if (this.registeredRemoteOnlineKeys.has(archiveKey)) {
                    activeProtocol.tiles.delete(archiveKey);
                }
            }
            throw err;
        }
    }

    /**
     * Handles an `mv-asset://fonts/<rootId>/<fontstack>/<range>.pbf` glyph
     * request with strict path containment and desktop `realpath` symlink checks.
     *
     * @param url Request URL starting with `mv-asset://fonts/`.
     * @param abortController Abort controller for the request.
     * @returns Promise resolving to the raw PBF `ArrayBuffer`.
     * @throws When the URL fails validation, the root ID is unknown, containment fails, or reading fails.
     */
    async handleMvAssetRequest(
        url: string,
        abortController: AbortController,
    ): Promise<{ data: ArrayBuffer }> {
        throwIfAborted(abortController.signal);
        const { rootId, fontstack, rangeFile } =
            parseAndValidateMvAssetGlyphUrl(url);
        const root = this.glyphRoots.get(rootId);
        if (!root) {
            throw new Error(`Unknown mv-asset glyph root ID: ${rootId}`);
        }

        if (Platform.isDesktopApp) {
            const fsMod = this.fsPromisesOverride ?? loadDesktopFsPromises();
            const pathMod = this.pathOverride ?? loadDesktopPath();
            if (!fsMod || !pathMod) {
                throw new Error(
                    'Desktop fs/path unavailable for mv-asset glyphs',
                );
            }
            const baseDir = resolveDesktopPath(
                root.rawPath,
                root.vaultBasePath,
            );
            const fullPath = pathMod.resolve(baseDir, fontstack, rangeFile);
            const rel = pathMod.relative(baseDir, fullPath);
            if (!rel || rel.startsWith('..') || pathMod.isAbsolute(rel)) {
                throw new Error(
                    `Rejected mv-asset glyph path escaping root directory: ${url}`,
                );
            }

            if (typeof fsMod.realpath !== 'function') {
                throw new Error(
                    'Desktop fs.realpath is unavailable; refusing unverified mv-asset glyph path.',
                );
            }
            const realBase = await fsMod.realpath(baseDir);
            const realTarget = await fsMod.realpath(fullPath);
            const realRel = pathMod.relative(realBase, realTarget);
            if (
                !realRel ||
                realRel.startsWith('..') ||
                pathMod.isAbsolute(realRel)
            ) {
                throw new Error(
                    `Rejected mv-asset symlink escaping glyph root directory: ${url}`,
                );
            }

            const buf = await fsMod.readFile(realTarget);
            throwIfAborted(abortController.signal);
            const copy = new Uint8Array(buf.byteLength);
            copy.set(buf);
            return { data: copy.buffer };
        }

        if (!this.vaultAdapter) {
            throw new Error('Vault adapter unavailable for mv-asset glyphs');
        }
        const vaultFullPath = `${root.rawPath.replace(/\/+$/, '')}/${fontstack}/${rangeFile}`;
        const data = await this.vaultAdapter.readBinary(vaultFullPath);
        throwIfAborted(abortController.signal);
        return { data };
    }

    /**
     * Unregisters `pmtiles` and `mv-asset` protocols, closes all pooled desktop
     * `FileHandle`s, clears glyph roots, and frees mobile archive caches.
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
        this.registeredRemoteOnlineKeys.clear();
        this.lastWarnAtByArchive.clear();
        this.glyphRoots.clear();
        this.glyphPathToRootId.clear();

        const closing: Promise<void>[] = [];
        for (const source of this.desktopSources.values()) {
            closing.push(source.close());
        }
        this.desktopSources.clear();

        for (const opfs of this.opfsSources.values()) {
            opfs.invalidateCache();
        }
        this.opfsSources.clear();

        for (const mem of this.vaultMemorySources.values()) {
            mem.dispose();
        }
        this.vaultMemorySources.clear();
        await Promise.all(closing);
    }

    private logThrottledArchiveWarn(
        throttleKey: string,
        message: string,
        detail: unknown,
    ): void {
        const now = Date.now();
        const lastWarn = this.lastWarnAtByArchive.get(throttleKey) ?? 0;
        if (now - lastWarn >= PMTILES_WARN_THROTTLE_MS) {
            this.lastWarnAtByArchive.set(throttleKey, now);
            logWarn('vector:pmtiles', message, detail);
        }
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
}

const sharedRegistry = new VectorProtocolRegistry();

/**
 * Ensures the singleton `pmtiles://` and `mv-asset://` MapLibre protocols are registered.
 */
export function ensureVectorProtocolsRegistered(): void {
    sharedRegistry.ensureRegistered();
}

/**
 * Registers a per-source local glyph root directory and returns its MapLibre
 * `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` URL template (or `undefined`
 * when `glyphsPath` is empty so MapLibre v5 uses built-in `TinySDF`).
 *
 * @param glyphsPath Local desktop or vault path containing PBF font ranges, or `''` for TinySDF.
 * @param app Optional Obsidian `App` instance.
 * @returns Per-source `mv-asset://` glyph URL template, or `undefined` if unset.
 */
export function registerLocalGlyphRootTemplate(
    glyphsPath: string,
    app?: App,
): string | undefined {
    const rootId = sharedRegistry.registerLocalGlyphRoot(glyphsPath, app);
    if (!rootId) {
        return undefined;
    }
    return `mv-asset://fonts/${rootId}/{fontstack}/{range}.pbf`;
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
 * Refreshes an already-registered OPFS archive in-place on the singleton
 * registry so overwriting a `.pmtiles` file keeps live maps registered while
 * reading the updated bytes.
 *
 * @param archiveKey Canonical `opfs://<filename>` key.
 */
export function refreshRegisteredOpfsArchive(archiveKey: string): void {
    sharedRegistry.refreshRegisteredOpfsArchive(archiveKey);
}

/**
 * Evicts any cached PMTiles archive handle/reader for `archiveKey` from the
 * singleton registry (closing any open desktop file handle cleanly).
 *
 * @param archiveKey Canonical archive key (e.g. `opfs://...`, `desktop-fs://...`, `vault-mem://...`).
 * @returns Promise resolving once any open file handle is closed.
 */
export async function evictPMTilesArchiveCache(
    archiveKey: string,
): Promise<void> {
    await sharedRegistry.evictArchive(archiveKey);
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
