/**
 * @module types
 * Ambient TypeScript module declarations for untyped dependencies and global `Window`
 * augmentations needed by Leaflet plugin integrations.
 */

/** Ambient module declaration for the untyped `wildcard` pattern-matching package. */
declare module 'wildcard';

/** Global `Window` augmentation exposing the optional Leaflet namespace attached by plugins. */
interface Window {
    /** Optional global Leaflet namespace reference (`window.L`) used by Leaflet add-ons. */
    L?: typeof import('leaflet');
}
