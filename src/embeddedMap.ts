import {
    App,
    type MarkdownPostProcessorContext,
    MarkdownRenderChild,
    Notice,
    TFile,
} from 'obsidian';
import MapViewPlugin from 'src/main';
import { MapContainer, type ViewSettings } from 'src/mapContainer';
import { getCodeBlock, type MapState } from 'src/mapState';
import { findOpenMapView } from 'src/pluginHelpers';
import * as regex from 'src/regex';
import { type PluginSettings } from 'src/settings';
import { getEditor } from 'src/utils';

export class EmbeddedMap {
    public mapContainer: MapContainer;
    private resizeObserver: ResizeObserver;
    private settings: PluginSettings;
    private app: App;
    private markdownContext: MarkdownPostProcessorContext;
    private parentEl: HTMLElement;
    private customViewSettings: Partial<ViewSettings>;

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

    async open(state: MapState) {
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
        this.resizeObserver = new ResizeObserver(() => {
            this.onResize();
        });
        this.resizeObserver.observe(this.mapContainer.display.mapDiv);
        await this.mapContainer.highLevelSetViewStateAsync(state);
        if (state.embeddedHeight && state.embeddedHeight > 0)
            this.parentEl.style.height = `${state.embeddedHeight}px`;
        this.settings.mapControlsSections.viewDisplayed = false;
        this.onResize();
    }

    close() {
        this.resizeObserver?.disconnect();
        this.resizeObserver = null;
        this.mapContainer?.onClose();
    }

    async setState(state: Partial<MapState>): Promise<MapState> {
        return this.mapContainer.highLevelSetViewState(state);
    }

    onResize() {
        if (this.mapContainer.display.mapDiv) {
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
