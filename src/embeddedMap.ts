/**
 * @module embeddedMap
 * Manages inline maps embedded in Markdown notes (`mapview` and `geojson` code
 * blocks), standalone spatial file embeds, and geolink hover previews. Handles
 * `MarkdownRenderChild` teardown, `ResizeObserver` size invalidation, `listMode`
 * interactive pin-drop wiring, and writing modified map state back to source code blocks.
 */

import {
    App,
    type MarkdownPostProcessorContext,
    MarkdownRenderChild,
    Notice,
    TFile,
} from 'obsidian';
import { logDebug } from 'src/debugLog';
import MapViewPlugin from 'src/main';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { getCodeBlock, type MapState } from 'src/mapState';
import { findOpenMapView } from 'src/pluginHelpers';
import * as regex from 'src/regex';
import { type PluginSettings } from 'src/settings';
import { getEditor } from 'src/utils';

/**
 * Wrapper around `MapContainer` for non-leaf embedded map surfaces.
 *
 * When constructed with a `MarkdownPostProcessorContext`, automatically attaches
 * a `MarkdownRenderChild` so `close()` runs as soon as Obsidian unmounts the
 * rendered block.
 */
export class EmbeddedMap {
    /** Underlying map container hosting Leaflet, layers, and controls. */
    public mapContainer: MapContainer;
    private resizeObserver: ResizeObserver;
    private settings: PluginSettings;
    private app: App;
    private markdownContext: MarkdownPostProcessorContext;
    private parentEl: HTMLElement;
    private customViewSettings: Partial<ViewSettings>;
    private closed: boolean = false;

    /**
     * Returns whether `close()` has already been called on this embedded map.
     *
     * @returns `true` after teardown has begun.
     */
    public get isClosed(): boolean {
        return this.closed;
    }

    /**
     * Creates an embedded map container and wires code-block persistence and
     * unload cleanup hooks.
     *
     * @param parentEl DOM container into which the map is mounted.
     * @param ctx Markdown post-processor context for code-block embeds, or `null` for standalone/preview embeds.
     * @param app Obsidian `App` instance.
     * @param settings Global plugin settings.
     * @param plugin Owning `MapViewPlugin` instance.
     * @param customViewSettings Optional `ViewSettings` overrides merged onto embedded defaults.
     */
    constructor(
        parentEl: HTMLElement,
        ctx: MarkdownPostProcessorContext,
        app: App,
        settings: PluginSettings,
        plugin: MapViewPlugin,
        customViewSettings: Partial<ViewSettings> = null,
    ) {
        this.app = app;
        this.settings = settings;
        this.markdownContext = ctx;
        this.parentEl = parentEl;
        this.customViewSettings = customViewSettings;

        const viewSettings: ViewSettings = {
            showMinimizeButton: false,
            showZoomButtons: true,
            showMapControls: true,
            showFilters: false,
            showView: true,
            showLinks: false,
            viewTabType: 'mini',
            showEmbeddedControls: true,
            showPresets: false,
            showEdit: false,
            showSearch: false,
            showRouting: false,
            showRealTimeButton: false,
            showPinDropControls: false,
            showLockButton: true,
            showOpenButton: true,
            autoZoom: true,
            emptyFitRevertsToDefault: true,
            ...customViewSettings,
        };

        this.mapContainer = new MapContainer(
            parentEl,
            settings,
            viewSettings,
            plugin,
            plugin.app,
        );

        if (this.markdownContext) {
            const renderChild = new MarkdownRenderChild(this.parentEl);
            renderChild.onunload = () => {
                this.close();
            };
            this.markdownContext.addChild(renderChild);
        }

        this.mapContainer.updateCodeBlockCallback = async () => {
            await this.updateCodeBlockWithState(this.mapContainer.state);
        };

        this.mapContainer.updateCodeBlockFromMapViewCallback = async () => {
            const view = findOpenMapView(this.app);
            if (!view) {
                new Notice(
                    "Can't find another Map View instance to copy the state from",
                );
                return;
            }
            const state = view.mapContainer.state;
            const success = await this.updateCodeBlockWithState(state);
            if (success)
                new Notice('Successfully copied another open Map View');
        };
    }

    /**
     * Rewrites the originating fenced `mapview` code block in the active editor
     * with the serialized `state` (preserving `customViewSettings`) and places
     * the cursor on an adjacent line to prevent Obsidian from scrolling away.
     *
     * @param state Map state to serialize into the Markdown code block.
     * @returns Promise resolving to `true` if the block was updated, or `false` if section info or an editor could not be resolved.
     */
    async updateCodeBlockWithState(state: MapState) {
        const sectionInfo = this.markdownContext.getSectionInfo(this.parentEl);
        if (!sectionInfo) {
            new Notice('Unable to find section info');
            return false;
        }
        const editor = getEditor(this.app);
        if (!editor) {
            new Notice('Unable to find the current editor');
            return false;
        } else {
            const lastLineLength = editor.getLine(sectionInfo.lineEnd).length;
            const newBlock = getCodeBlock(state, this.customViewSettings);
            editor.replaceRange(
                newBlock,
                { line: sectionInfo.lineStart, ch: 0 },
                { line: sectionInfo.lineEnd, ch: lastLineLength },
            );
            // If the cursor was in an invisible location of the document (e.g. above the current viewport),
            // calling replaceRange above would scroll back to it. In order to prevent such a jump, and ensure
            // the map stays in view after the replacement, we move the cursor to be next to it
            let freeLine: number;
            if (sectionInfo.lineEnd != editor.lastLine())
                freeLine = sectionInfo.lineEnd + 1;
            else freeLine = sectionInfo.lineStart - 1;
            editor.setCursor({ line: freeLine, ch: 0 });
            return true;
        }
    }

    /**
     * Initializes the embedded `MapContainer`, binds containing-note metadata
     * (`sourceFile`, `sourceHeading`) and `listMode` interactive controls (unlocking
     * unless `state.lock` was explicitly set), attaches a `ResizeObserver`, applies
     * `embeddedHeight`, and renders `state`.
     *
     * @param state Initial merged `MapState` to open.
     * @returns Promise resolving once the map has opened and rendered its initial state.
     */
    async open(state: MapState) {
        const sourcePath = this.markdownContext?.sourcePath ?? null;
        if (this.closed) {
            logDebug(
                'embed:open',
                'Aborted early: already closed before open',
                {
                    sourcePath,
                },
            );
            return;
        }
        logDebug('embed:open', 'Opening embedded map', {
            sourcePath,
            embeddedHeight: state.embeddedHeight ?? null,
            chosenMapSource: state.chosenMapSource,
            listMode: Boolean(state.listMode),
        });
        if (this.markdownContext?.sourcePath) {
            const abstractFile = this.app.vault.getAbstractFileByPath(
                this.markdownContext.sourcePath,
            );
            if (abstractFile instanceof TFile) {
                this.mapContainer.sourceFile = abstractFile;
            }
        }
        if (state.query) {
            const headingMatch = Array.from(
                state.query.matchAll(regex.HEADING_QUERY_WITH_HEADER),
            )[0];
            if (headingMatch?.[1]) {
                this.mapContainer.sourceHeading = headingMatch[1].replace(
                    /\\([\\"])/g,
                    '$1',
                );
            }
        }
        if (state.listMode) {
            this.mapContainer.viewSettings.showPinDropControls = true;
            this.mapContainer.viewSettings.showRealTimeButton = true;
            // Ensure list-mode maps stay interactive unless user explicitly locked them
            if (state.lock === undefined) {
                state.lock = false;
            }
        }
        this.mapContainer.defaultState = state;
        await this.mapContainer.onOpen();
        if (
            this.closed ||
            !this.mapContainer.isOpen ||
            !this.mapContainer.display.map
        ) {
            logDebug('embed:open', 'Closed early after onOpen', {
                sourcePath,
                reason: this.closed
                    ? 'embeddedMap.closed'
                    : !this.mapContainer.isOpen
                      ? 'mapContainer.closed'
                      : 'leafletMap.missing',
            });
            return;
        }
        logDebug('embed:open', 'onOpen done', { sourcePath });
        this.resizeObserver?.disconnect();
        this.resizeObserver = new ResizeObserver(() => {
            this.onResize();
        });
        this.resizeObserver.observe(this.mapContainer.display.mapDiv);
        await this.mapContainer.highLevelSetViewStateAsync(state);
        if (
            this.closed ||
            !this.mapContainer.isOpen ||
            !this.mapContainer.display.map
        ) {
            logDebug('embed:open', 'Closed early after highLevelSetViewState', {
                sourcePath,
                reason: this.closed
                    ? 'embeddedMap.closed'
                    : !this.mapContainer.isOpen
                      ? 'mapContainer.closed'
                      : 'leafletMap.missing',
            });
            this.resizeObserver?.disconnect();
            this.resizeObserver = null;
            return;
        }
        logDebug('embed:open', 'highLevelSetViewState done', { sourcePath });
        if (state.embeddedHeight && state.embeddedHeight > 0)
            this.parentEl.style.height = `${state.embeddedHeight}px`;
        this.settings.mapControlsSections.viewDisplayed = false;
        this.onResize();
        logDebug('embed:open', 'Height applied', {
            sourcePath,
            embeddedHeight: state.embeddedHeight ?? null,
        });
    }

    /**
     * Disconnects the `ResizeObserver` and invokes `MapContainer.onClose()` to
     * clean up listeners, intervals, pin-drop overlays, and GPS subscriptions.
     */
    close() {
        logDebug('embed:close', 'Closing embedded map', {
            sourcePath: this.markdownContext?.sourcePath ?? null,
            alreadyClosed: this.closed,
        });
        this.closed = true;
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.mapContainer?.onClose();
    }

    /**
     * Applies a partial state update to the underlying `MapContainer`.
     *
     * @param state Partial `MapState` fields to merge.
     * @returns Promise resolving to the updated `MapState`, or `null`/`undefined` if no update occurred.
     */
    async setState(state: Partial<MapState>): Promise<MapState> {
        return this.mapContainer.highLevelSetViewState(state);
    }

    /**
     * Invalidates Leaflet's cached container size and re-runs `autoFitMapToMarkers`
     * when `autoFit` is active and the container has non-zero dimensions.
     *
     * Intentionally skips auto-fitting while `pinDropController.hasActiveSession()`
     * is true so soft-keyboard resize events (e.g. on iOS) do not yank the viewport
     * away during pin placement or editing.
     */
    onResize() {
        if (this.closed || !this.mapContainer.isOpen) return;
        if (this.mapContainer.display.mapDiv && this.mapContainer.display.map) {
            this.mapContainer.display.map.invalidateSize();
            const mapSize = this.mapContainer.display.map.getSize();
            if (mapSize.x > 0 && mapSize.y > 0) {
                // On a size invalidation, if the state requires us to auto-fit, we must run it again,
                // unless the user is actively dropping/editing a pin (e.g. iOS soft keyboard opening).
                if (
                    this.mapContainer.getState().autoFit &&
                    !this.mapContainer.pinDropController?.hasActiveSession()
                )
                    void this.mapContainer.autoFitMapToMarkers();
            }
        }
    }
}
