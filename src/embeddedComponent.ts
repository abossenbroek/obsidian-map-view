/**
 * @module embeddedComponent
 * Obsidian `Component` registered with `app.embedRegistry` to render standalone
 * spatial files (e.g. `.geojson`, `.gpx`, `.kml`) embedded via `![[...]]` syntax.
 */

import { App, Component, TFile } from 'obsidian';
import { logDebug, logError } from 'src/debugLog';
import { DebugLogModal, renderEmbeddedMapErrorBox } from 'src/debugLogModal';
import { EmbeddedMap } from 'src/embeddedMap';
import MapViewPlugin from 'src/main';
import { mergeStates } from 'src/mapState';
import { type PluginSettings } from 'src/settings';

/**
 * Lifecycle-managed Obsidian embed component that mounts a locked, auto-fitted
 * `EmbeddedMap` filtered to a single embedded spatial file and tears it down on
 * unload.
 */
export class EmbeddedComponent extends Component {
    private plugin: MapViewPlugin;
    private contentEl: HTMLElement;
    private app: App;
    private file: TFile;
    private settings: PluginSettings;
    private map: EmbeddedMap | null = null;

    /**
     * Creates an embed component for a standalone spatial file.
     *
     * @param contentEl Host container element provided by Obsidian's `EmbedContext`.
     * @param plugin Owning `MapViewPlugin` instance.
     * @param app Obsidian `App` instance.
     * @param settings Global plugin settings.
     * @param file Vault file being embedded.
     * @param _linkText Optional subpath/link text supplied by the embed registry (unused).
     */
    public constructor(
        contentEl: HTMLElement,
        plugin: MapViewPlugin,
        app: App,
        settings: PluginSettings,
        file: TFile,
        _linkText: string | null,
    ) {
        super();
        this.contentEl = contentEl;
        this.plugin = plugin;
        this.app = app;
        this.file = file;
        this.settings = settings;
    }

    /**
     * No-op hook required by Obsidian's `EmbedRegistry` component contract.
     */
    loadFile() {}

    /**
     * Mounts an `EmbeddedMap` scoped to `this.file.path` with `lock: true`,
     * `autoFit: true`, and `showEmbeddedControls: false` (since there is no
     * `mapview` code block to save back to).
     */
    onload() {
        const query = `path:"${this.file.path}"`;
        this.map = new EmbeddedMap(
            this.contentEl,
            null,
            this.app,
            this.settings,
            this.plugin,
            // The 'Save' button is extremely unwelcome here
            { showEmbeddedControls: false },
        );
        const fullState = mergeStates(this.settings.defaultState, {
            query,
            lock: true,
            autoFit: true,
        });
        const activeMap = this.map;
        void activeMap.open(fullState).catch((err: unknown) => {
            if (activeMap.isClosed) {
                logDebug(
                    'embed:file',
                    `Ignored spatial embed error after unload for "${this.file.path}"`,
                    err,
                );
                return;
            }
            try {
                activeMap.close();
            } catch {
                // Ignore secondary teardown failures when rendering error fallback.
            }
            logError(
                'embed:file',
                `Failed to render embedded spatial file "${this.file.path}"`,
                err,
            );
            renderEmbeddedMapErrorBox(this.contentEl, err, () => {
                new DebugLogModal(this.app, this.plugin).open();
            });
        });
    }

    /**
     * Closes the embedded map and releases its `ResizeObserver`, DOM listeners,
     * and real-time location subscriptions.
     */
    onunload() {
        this.map?.close();
        this.map = null;
    }
}
