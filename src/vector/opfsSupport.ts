/**
 * @module vector/opfsSupport
 *
 * Lightweight runtime capability probes for Origin Private File System (OPFS)
 * read and write support across desktop Electron, desktop browsers, and iOS
 * Safari / WKWebView.
 */

/**
 * Checks whether the current WebView/browser supports reading from the Origin
 * Private File System (`navigator.storage.getDirectory`).
 *
 * @returns `true` if OPFS directory access is available; `false` otherwise.
 */
export function isOpfsSupported(): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    const nav = window.navigator as
        | { storage?: { getDirectory?: unknown } }
        | undefined;
    return typeof nav?.storage?.getDirectory === 'function';
}

/**
 * Checks whether native `FileSystemFileHandle.prototype.createWritable` is available.
 *
 * @returns `true` when main-thread `createWritable()` is supported.
 */
export function hasNativeCreateWritable(): boolean {
    if (typeof window === 'undefined') {
        return false;
    }
    const ctor = (
        window as unknown as {
            FileSystemFileHandle?: { prototype?: { createWritable?: unknown } };
        }
    ).FileSystemFileHandle;
    return typeof ctor?.prototype?.createWritable === 'function';
}

/**
 * Checks whether OPFS writing is supported on this platform via either main-thread
 * `createWritable()` or an inline Dedicated Web Worker using `createSyncAccessHandle()`
 * (iOS Safari / WKWebView < 26).
 *
 * @returns `true` if importing `.pmtiles` into OPFS is supported; `false` otherwise.
 */
export function isOpfsWriteSupported(): boolean {
    if (!isOpfsSupported()) {
        return false;
    }
    if (hasNativeCreateWritable()) {
        return true;
    }
    const winWithWorker = window as unknown as {
        Worker?: unknown;
        Blob?: unknown;
        URL?: { createObjectURL?: unknown };
    };
    return (
        typeof winWithWorker.Worker === 'function' &&
        typeof winWithWorker.Blob === 'function' &&
        typeof winWithWorker.URL?.createObjectURL === 'function'
    );
}
