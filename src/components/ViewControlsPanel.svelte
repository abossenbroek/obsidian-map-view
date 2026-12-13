<script lang="ts">
    import { untrack } from 'svelte';
    import { Notice, App, setIcon, TFile, type HeadingCache } from 'obsidian';
    import {
        inferStyleCategory,
        isVectorTileSource,
        type MapStyleCategory,
        type PluginSettings,
    } from '../settings';
    import { type ViewSettings, MapContainer } from '../mapContainer';
    import MapViewPlugin from '../main';
    import ViewCollapsibleSection from './ViewCollapsibleSection.svelte';
    import QueryTextField from './QueryTextField.svelte';
    import { SimpleInputSuggest } from '../simpleInputSuggest';
    import {
        type MapState,
        areStatesEqual,
        mergeStates,
        copyState,
    } from 'src/mapState';
    import { NewPresetDialog } from 'src/newPresetDialog';
    import * as utils from 'src/utils';
    import { getAllTagNames } from 'src/pluginHelpers';
    import { NoteSelectDialog, type SuggestInfo } from 'src/noteSelectDialog';
    import { type EditModeTools } from 'src/viewControls';
    import { type LayerFileSummary } from 'src/cartography/layerSummary';
    import { type CameraFormat } from 'src/cartography/fovGeometry';
    import {
        type FillPatternType,
        type MarkerShapeType,
        type StrokeDashPreset,
    } from 'src/cartography/geojsonStyleResolver';
    import ChipsList from './ChipsList.svelte';
    import LayerManager from './LayerManager.svelte';

    let {
        plugin,
        app,
        settings,
        viewSettings,
        view,
        // For whatever sad reason, the fields of editModeTools duplicate the states of noteToEdit, noteHeading etc, and these
        // are synced manually
        editModeTools = $bindable(),
    } = $props<{
        plugin: MapViewPlugin;
        app: App;
        settings: PluginSettings;
        viewSettings: ViewSettings;
        view: MapContainer;
        editModeTools: EditModeTools;
    }>();

    let mapState: MapState = $state();

    let presets: MapState[] = $state(
        untrack(() => [view.defaultState, ...(settings.savedStates || [])]),
    );
    let selectedPreset = $state('-1');
    let lastSavedState: MapState = $state();
    let minimized = $state(untrack(() => settings.mapControlsMinimized));
    let previousState: MapState = null;

    // For whatever sad reason, the fields of editModeTools duplicate the states of noteToEdit, noteHeading etc, and these
    // are synced manually
    let noteToEdit: TFile = $state(null);
    let noteHeading: string | null = $state(null);
    let editTags: string[] = $state([]);
    let editStrokeColor: string = $state(
        untrack(() => editModeTools.strokeColor || '#d9480f'),
    );
    let editStrokeDash: StrokeDashPreset = $state(
        untrack(() => editModeTools.strokeDash || 'solid'),
    );
    let editFillPattern: FillPatternType = $state(
        untrack(() => editModeTools.fillPattern || 'none'),
    );
    let editMarkerShape: MarkerShapeType = $state(
        untrack(() => editModeTools.markerShape || 'pin'),
    );
    let editFovDrawMode: boolean = $state(
        untrack(() => Boolean(editModeTools.fovDrawMode)),
    );
    let editFovFormat: CameraFormat = $state(
        untrack(() => editModeTools.fovCameraFormat || '4x5'),
    );
    let editFovFocalMm: number = $state(
        untrack(() => editModeTools.fovFocalLengthMm || 150),
    );
    let layerSummaries: LayerFileSummary[] = $state([]);

    let allNoteHeadings: string[] = $state([]);
    let allTags: string[] = $state(untrack(() => getAllTagNames(app, plugin)));
    let addTagInputElement: HTMLInputElement = $state();

    function lucideIcon(node: HTMLElement, name: string) {
        setIcon(node, name);
        return {
            update(next: string) {
                node.empty();
                setIcon(node, next);
            },
        };
    }

    $effect(() => {
        const snapshot = $state.snapshot(mapState);
        const considerAutoFit = statesDifferOnlyInQuery(
            snapshot,
            previousState,
        );
        if (!areStatesEqual(snapshot, view.getState(), view.display?.map)) {
            view.internalSetViewState(snapshot, false, considerAutoFit);
        }
        // If the new state matches an existing preset, select that preset.
        const preset = findPresetIndexForCurrentState().toString();
        // We don't want this $effect to be called with selectedPreset changes; when the user selects a new
        // reset, the onChangePreset method does the job. Therefore we read selectedPreset using untrack.
        const untrackedSelectedPreset = untrack(() => selectedPreset);
        if (preset !== untrackedSelectedPreset)
            selectedPreset = preset.toString();
        previousState = copyState(snapshot);
    });

    type ViewEditDrawHooks = {
        setEditDrawStyle?: (options: {
            color: string;
            fillColor: string;
            fillOpacity: number;
            weight: number;
        }) => void;
        setEditSnapDistance?: (snapDistance: number) => void;
        disableActiveDraw?: () => void;
    };

    $effect(() => {
        editModeTools.noteHeading = noteHeading;
        editModeTools.tags = editTags;
        editModeTools.strokeColor = editStrokeColor;
        editModeTools.strokeDash = editStrokeDash;
        editModeTools.fillPattern = editFillPattern;
        editModeTools.markerShape = editMarkerShape;
        editModeTools.fovDrawMode = editFovDrawMode;
        editModeTools.fovCameraFormat = editFovFormat;
        editModeTools.fovFocalLengthMm = Math.min(
            2000,
            Math.max(10, Number(editFovFocalMm) || 150),
        );
        editModeTools.onFovDrawModeChange = (active: boolean) => {
            editFovDrawMode = active;
        };
        if (!editFovDrawMode || !mapState?.editMode) {
            view?.cancelFovDraw?.();
        }
        const drawHooks = view as
            | (MapContainer & ViewEditDrawHooks)
            | undefined;
        drawHooks?.setEditDrawStyle?.({
            color: editStrokeColor,
            fillColor: editStrokeColor,
            fillOpacity: 0.14,
            weight: 2.5,
        });
    });

    $effect(() => {
        if (noteToEdit) {
            const headings = app.metadataCache.getFileCache(noteToEdit)
                ?.headings as HeadingCache[];
            allNoteHeadings = headings
                ? headings.map((heading) => heading.heading)
                : [];
        }
    });

    export function updateControlsToState() {
        mapState = view.getState();
        layerSummaries = view.getLayerFileSummaries();
    }

    export function refreshLayerSummaries() {
        layerSummaries = view.getLayerFileSummaries();
    }

    function toggleLayerVisibility(key: string) {
        const current = mapState.hiddenLayers ?? [];
        const exists = current.includes(key);
        mapState.hiddenLayers = exists
            ? current.filter((k) => k !== key)
            : [...current, key];
    }

    function setLayerOpacity(filePath: string, opacity: number) {
        const next = { ...(mapState.layerOpacities ?? {}) };
        if (opacity >= 0.99) {
            delete next[filePath];
        } else {
            next[filePath] = Number(opacity.toFixed(2));
        }
        mapState.layerOpacities = next;
    }

    function selectGeoJsonTarget(filePath: string) {
        if (!filePath) return;
        const abstract = app.vault.getAbstractFileByPath(filePath);
        if (abstract instanceof TFile) {
            noteToEdit = abstract;
            editModeTools.noteToEdit = abstract;
            noteHeading = null;
            mapState.editMode = true;
        }
    }

    export function openEditSection(file?: TFile) {
        settings.mapControlsMinimized = false;
        minimized = false;
        setMapControl('editDisplayed', true);
        if (file) {
            noteToEdit = file;
            editModeTools.noteToEdit = noteToEdit;
        }
    }

    export function openChooseNote() {
        const dialog = new NoteSelectDialog(
            app,
            plugin,
            settings,
            (selection: SuggestInfo, _evt: MouseEvent | KeyboardEvent) => {
                if (selection.file) {
                    noteToEdit = selection.file;
                    editModeTools.noteToEdit = noteToEdit;
                    mapState.editMode = true;
                }
            },
            'Choose a note to edit or press Shift+Enter to create new',
        );
        dialog.open();
    }

    // Update settings.mapControlsSections.<path> about whether a collapsible section of the accordion is open or not.
    function setMapControl(
        path: keyof typeof settings.mapControlsSections,
        value: boolean,
    ) {
        if (value && settings.onlyOneExpanded) {
            // Close all sections
            for (const key in settings.mapControlsSections) {
                settings.mapControlsSections[key] = false;
            }
        }
        settings.mapControlsSections[path] = value;
        plugin.saveSettings();
    }

    function toggleFollowActiveNote() {
        mapState.followActiveNote = !mapState.followActiveNote;
        // To prevent user confusion, clearing "follow active note" resets the query
        if (!mapState.followActiveNote) mapState.query = '';
    }

    function toggleFollowMyLocation() {
        mapState.followMyLocation = !mapState.followMyLocation;
    }

    // We save the current state in previousState before calling updateControlsToState because we don't want this initial
    // call to trigger an auto fit
    previousState = untrack(() => view.getState());
    updateControlsToState();
    // Initialize lastSavedState to the initial map state (this is not a reactive assignment, i.e. it does not update every time mapState changes).
    lastSavedState = untrack(() => mapState);

    $effect(() => {
        if (addTagInputElement) {
            const suggestor = new SimpleInputSuggest(
                app,
                addTagInputElement,
                allTags,
                (selection: string) => {
                    if (editTags.findIndex((tag) => tag === selection) === -1)
                        // Pushing while reassigning the array helps reactivity here
                        editTags = [...editTags, selection];
                    suggestor.close();
                    addTagInputElement.value = '';
                    addTagInputElement.blur();
                },
            );
        }
    });

    // Finds in the presets array a preset that matches the current map state and returns its index, or -1 if none was found
    function findPresetIndexForCurrentState() {
        for (const [index, preset] of presets.entries())
            if (areStatesEqual(preset, mapState, view.display?.map)) {
                return index;
            }
        return -1;
    }

    async function onChangePreset() {
        const presetIndex = parseInt(selectedPreset);
        if (presetIndex > -1) {
            const chosenPreset: MapState = presets[presetIndex];
            const mergedState = mergeStates(
                $state.snapshot(mapState),
                chosenPreset,
            );
            mapState = { ...mergedState };
        }
    }

    async function presetSaveAs() {
        const dialog = new NewPresetDialog(
            app,
            $state.snapshot(mapState),
            plugin,
            settings,
            (index: string) => {
                // If a new preset was added, this small function makes sure it's selected afterwards
                presets = [view.defaultState, ...(settings.savedStates || [])];
                selectedPreset = index.toString();
                onChangePreset();
            },
        );
        dialog.open();
    }

    async function deletePreset() {
        const presetIndex = parseInt(selectedPreset);
        if (presetIndex > 0) {
            settings.savedStates.splice(presetIndex - 1, 1);
            presets = [view.defaultState, ...(settings.savedStates || [])];
            await plugin.saveSettings();
        }
    }

    async function saveAsDefault() {
        const newDefault = { ...$state.snapshot(mapState), name: 'Default' };
        settings.defaultState = newDefault;
        view.defaultState = newDefault;
        presets = [view.defaultState, ...(settings.savedStates || [])];
        await plugin.saveSettings();
        new Notice('Default preset updated');
    }

    async function copyUrl() {
        view.copyStateUrl();
    }

    async function copyBlock() {
        view.copyCodeBlock();
    }

    async function openButtonClick(ev: MouseEvent) {
        const state = $state.snapshot(mapState);
        state.followActiveNote = false;
        state.autoFit = false;
        plugin.openMapWithState(
            state,
            utils.mouseEventToOpenMode(settings, ev, 'openMap'),
            false,
        );
    }

    async function saveButton() {
        view.updateCodeBlockCallback();
        lastSavedState = copyState($state.snapshot(mapState));
    }

    const STYLE_CATEGORIES: { id: MapStyleCategory; label: string }[] = [
        { id: 'light', label: 'Light' },
        { id: 'dark', label: 'Dark' },
        { id: 'topo', label: 'Topo' },
        { id: 'height', label: 'Height' },
        { id: 'satellite', label: 'Satellite' },
    ];

    function getActiveStyleCategory(): MapStyleCategory {
        const current =
            settings.mapSources[mapState?.chosenMapSource ?? 0] ??
            settings.mapSources[0];
        return inferStyleCategory(current);
    }

    function hasCategorySource(category: MapStyleCategory): boolean {
        return settings.mapSources.some(
            (src) => inferStyleCategory(src) === category,
        );
    }

    function selectStyleCategory(category: MapStyleCategory) {
        const matchingIndices: number[] = [];
        for (let i = 0; i < settings.mapSources.length; i++) {
            if (inferStyleCategory(settings.mapSources[i]) === category) {
                matchingIndices.push(i);
            }
        }
        if (matchingIndices.length === 0) return;
        const currentIdx = mapState.chosenMapSource ?? 0;
        const pos = matchingIndices.indexOf(currentIdx);
        if (pos >= 0 && matchingIndices.length > 1) {
            // Clicking the already-active category cycles among variants (e.g. OpenFreeMap vs OSM or Hybrid vs Pure Satellite)
            mapState.chosenMapSource =
                matchingIndices[(pos + 1) % matchingIndices.length];
            return;
        }
        // Prefer crisp FOSS vector / hybrid presets first when entering a category
        const preferred =
            matchingIndices.find((idx) =>
                isVectorTileSource(settings.mapSources[idx]),
            ) ?? matchingIndices[0];
        mapState.chosenMapSource = preferred;
    }

    async function onMapModeDropdownChange() {
        await plugin.saveSettings();
        plugin.notifyMapModeChangeAllViews();
    }

    // Return true if the two states are identical except their query field
    function statesDifferOnlyInQuery(state1: MapState, state2: MapState) {
        if (state1.query == state2.query) return false;
        const state2WithQuery1 = { ...state2, query: state1.query };
        return areStatesEqual(state1, state2WithQuery1, view.display?.map);
    }
</script>

<div class="map-view-graph-controls" class:minimized>
    {#if viewSettings.showMinimizeButton || viewSettings.showFilters}
        <div class="top-right-controls">
            {#if viewSettings.showFilters}
                {#if mapState.query.length > 0}
                    <span class="mv-filters-on" title="Filters are active"
                        >🟠</span
                    >
                {/if}
            {/if}
            {#if viewSettings.showMinimizeButton}
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div
                    class="minimize-button"
                    title={settings.mapControlsMinimized
                        ? 'Expand controls'
                        : 'Minimize controls'}
                    onclick={() => {
                        minimized = !minimized;
                        settings.mapControlsMinimized = minimized;
                        plugin.saveSettings();
                    }}
                    use:lucideIcon={minimized ? 'maximize-2' : 'minimize-2'}
                ></div>
            {/if}
        </div>
    {/if}
    {#if !minimized || !viewSettings.showMinimizeButton}
        <!-- If the view doesn't include the minimize button (e.g. in EmbeddedMapView), we ignore minimization -->
        <div class="graph-control-div">
            {#if viewSettings.showOpenButton}
                <button
                    class="button"
                    title="Open a full Map View with the current state."
                    onclick={openButtonClick}
                >
                    Open
                </button>
            {/if}
            {#if viewSettings.showEmbeddedControls && !areStatesEqual(mapState, lastSavedState, view.display?.map)}
                <button
                    class="button"
                    title="Update the source code block with the updated view state."
                    onclick={() => saveButton()}
                >
                    Save
                </button>
            {/if}
            {#if viewSettings.showFilters}
                <ViewCollapsibleSection
                    headerText="Filters"
                    expanded={settings.mapControlsSections.filtersDisplayed}
                    afterToggle={(expanded) =>
                        setMapControl('filtersDisplayed', expanded)}
                >
                    <QueryTextField
                        {plugin}
                        {app}
                        bind:query={mapState.query}
                        bind:queryError={mapState.queryError}
                    />
                </ViewCollapsibleSection>
            {/if}
            {#if viewSettings.showView}
                <ViewCollapsibleSection
                    headerText="View"
                    expanded={settings.mapControlsSections.viewDisplayed}
                    afterToggle={(expanded) =>
                        setMapControl('viewDisplayed', expanded)}
                >
                    <div
                        class="mv-style-category-pills"
                        role="group"
                        aria-label="Basemap style category"
                    >
                        {#each STYLE_CATEGORIES as cat (cat.id)}
                            {#if hasCategorySource(cat.id)}
                                <button
                                    type="button"
                                    class="mv-style-pill"
                                    class:is-active={getActiveStyleCategory() ===
                                        cat.id}
                                    title={`Switch basemap style to ${cat.label} (click again to cycle variants)`}
                                    onclick={() => selectStyleCategory(cat.id)}
                                >
                                    {cat.label}
                                </button>
                            {/if}
                        {/each}
                    </div>
                    <select
                        class="dropdown mv-map-control"
                        bind:value={mapState.chosenMapSource}
                    >
                        {#each settings.mapSources as source, i}
                            <option value={i}>{source.name}</option>
                        {/each}
                    </select>
                    <select
                        class="dropdown mv-map-control"
                        bind:value={settings.chosenMapMode}
                        onchange={() => onMapModeDropdownChange()}
                    >
                        <option value="auto">Auto</option>
                        <option value="light">Light</option>
                        <option value="dark">Dark</option>
                    </select>
                    <button
                        class="button"
                        title="Reset the view to the defined default."
                        onclick={() => {
                            selectedPreset = '0';
                            onChangePreset();
                        }}
                    >
                        Reset
                    </button>
                    {#if viewSettings.viewTabType === 'regular'}
                        <button
                            class="button"
                            title="Set the map view to fit all currently-displayed markers."
                            onclick={() => {
                                view.autoFitMapToMarkers();
                            }}
                        >
                            Fit
                        </button>
                        <div class="graph-control-toggle-div">
                            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                            <div
                                class="checkbox-container"
                                class:is-enabled={mapState.followMyLocation}
                                onclick={() => toggleFollowMyLocation()}
                            >
                                <input
                                    type="checkbox"
                                    checked={mapState.followMyLocation}
                                    id="follow-location-active"
                                />
                            </div>
                            <label
                                class="follow-location-label"
                                for="follow-location-active"
                                >Follow my location</label
                            >
                        </div>
                        <div class="graph-control-toggle-div">
                            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                            <div
                                class="checkbox-container"
                                class:is-enabled={mapState.followActiveNote}
                                onclick={() => toggleFollowActiveNote()}
                            >
                                <input
                                    type="checkbox"
                                    checked={mapState.followActiveNote}
                                    id="follow-active"
                                />
                            </div>
                            <label class="follow-label" for="follow-active"
                                >Follow active note</label
                            >
                        </div>

                        <select
                            class="dropdown mv-map-control"
                            bind:value={mapState.markerLabels}
                        >
                            <option value="off">No labels</option>
                            <option value="left">Left labels</option>
                            <option value="right">Right labels</option>
                        </select>
                    {/if}
                </ViewCollapsibleSection>
            {/if}
            {#if viewSettings.showView}
                <ViewCollapsibleSection
                    headerText="Layers"
                    expanded={Boolean(
                        settings.mapControlsSections.layersDisplayed,
                    )}
                    afterToggle={(expanded) =>
                        setMapControl('layersDisplayed', expanded)}
                >
                    <LayerManager
                        summaries={layerSummaries}
                        {mapState}
                        onToggleVisibility={toggleLayerVisibility}
                        onOpacityChange={setLayerOpacity}
                        onToggleHidePoints={(hidden) => {
                            mapState.hideGeoJsonPoints = hidden;
                        }}
                        onToggleLegend={(show) => {
                            mapState.showLegend = show;
                        }}
                        onToggleCameraFovs={(show) => {
                            mapState.showCameraFovs = show;
                        }}
                        onFitLayer={(layerId) =>
                            view.fitToGeoJsonLayer(layerId)}
                    />
                </ViewCollapsibleSection>
            {/if}
            {#if viewSettings.showLinks}
                <ViewCollapsibleSection
                    headerText="Links"
                    expanded={settings.mapControlsSections.linksDisplayed}
                    afterToggle={(expanded) =>
                        setMapControl('linksDisplayed', expanded)}
                >
                    <select
                        class="dropdown mv-map-control"
                        value={mapState.showLinks ? 'true' : 'false'}
                        onchange={(e) =>
                            (mapState.showLinks =
                                e.currentTarget.value === 'true')}
                    >
                        <option value="false">Off</option>
                        <option value="true">Show links</option>
                    </select>
                    <input
                        type="text"
                        class="mv-map-control"
                        placeholder="color"
                        bind:value={mapState.linkColor}
                        contenteditable="true"
                        title="Color used for lines (edges). Can be any valid HTML color, e.g. 'red' or '#bc11ff'."
                        style="width: 6em;"
                    />
                </ViewCollapsibleSection>
            {/if}
            {#if viewSettings.showPresets}
                <ViewCollapsibleSection
                    headerText="Presets"
                    expanded={settings.mapControlsSections.presetsDisplayed}
                    afterToggle={(expanded) =>
                        setMapControl('presetsDisplayed', expanded)}
                >
                    <select
                        class="dropdown mv-map-control"
                        bind:value={selectedPreset}
                        onchange={() => onChangePreset()}
                    >
                        <option value="-1">(no preset)</option>
                        {#each presets as preset, i}
                            <option value={i.toString()}>{preset.name}</option>
                        {/each}
                    </select>
                    <button
                        class="button mv-map-control"
                        title="Save the current view as a preset."
                        onclick={() => {
                            presetSaveAs();
                        }}
                    >
                        Save as...
                    </button>
                    <button
                        class="button mv-map-control"
                        title="Delete the currently-selected preset."
                        onclick={() => {
                            deletePreset();
                        }}
                    >
                        Delete
                    </button>
                    <button
                        class="button mv-map-control"
                        title="Save the current view as the default one."
                        onclick={() => {
                            saveAsDefault();
                        }}
                    >
                        Save as Default
                    </button>
                    <button
                        class="button mv-map-control"
                        title="Copy the current view as a URL."
                        onclick={() => {
                            copyUrl();
                        }}
                    >
                        Copy URL
                    </button>
                    <button
                        class="button mv-map-control"
                        title="Copy the current view as a code block you can paste in notes for an inline map."
                        onclick={() => {
                            copyBlock();
                        }}
                    >
                        Copy Block
                    </button>
                </ViewCollapsibleSection>
            {/if}

            {#if viewSettings.showEdit}
                <ViewCollapsibleSection
                    headerText="Edit"
                    expanded={settings.mapControlsSections.editDisplayed}
                    afterToggle={(expanded) =>
                        setMapControl('editDisplayed', expanded)}
                >
                    <div class="graph-control-edit-section">
                        <div class="graph-control-edit-button">
                            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                            <div
                                class="checkbox-container"
                                class:is-enabled={mapState.editMode}
                                onclick={() => {
                                    mapState.editMode = !mapState.editMode;
                                }}
                            >
                                <input
                                    type="checkbox"
                                    checked={mapState.editMode}
                                    id="edit-active"
                                />
                            </div>
                            <label class="edit-label" for="edit-active"
                                >Edit Mode</label
                            >
                        </div>

                        <div class="note-chooser">
                            <button
                                class="button"
                                class:mod-warning={mapState.editMode &&
                                    noteToEdit === null}
                                title={noteToEdit
                                    ? noteToEdit.basename
                                    : 'Choose the note to use for adding markers and paths'}
                                onclick={() => {
                                    openChooseNote();
                                }}
                            >
                                {noteToEdit
                                    ? "Adding to '" +
                                      (noteToEdit.basename.length > 10
                                          ? noteToEdit.basename.substring(
                                                0,
                                                10,
                                            ) + '...'
                                          : noteToEdit.basename) +
                                      "'"
                                    : 'Choose Note...'}
                            </button>
                            {#if noteToEdit !== null}
                                <span
                                    title={noteToEdit.basename}
                                    style="display: flex;"
                                    use:lucideIcon={'check'}
                                ></span>
                            {/if}
                        </div>

                        <select
                            class="dropdown mv-map-control edit-section-dropdown"
                            bind:value={noteHeading}
                            title="Choose where in the selected note you wish markers and paths to be added."
                            disabled={noteToEdit === null}
                        >
                            <option value={null}>Append to end</option>
                            {#each allNoteHeadings as heading}
                                <option value={heading}>{heading}</option>
                            {/each}
                        </select>
                        <div class="mv-edit-tags">
                            <span
                                class="mv-edit-tags-icon"
                                use:lucideIcon={'tag'}
                            ></span>
                            <ChipsList bind:chips={editTags}></ChipsList>
                            <input
                                type="text"
                                bind:this={addTagInputElement}
                                class="text-input-inline mv-tag-input"
                                placeholder="#tag"
                            />
                        </div>

                        {#if layerSummaries.length > 0}
                            <select
                                class="dropdown mv-map-control edit-section-dropdown"
                                value={noteToEdit?.extension === 'geojson'
                                    ? noteToEdit.path
                                    : ''}
                                title="Or append newly drawn features directly into a loaded .geojson file"
                                onchange={(ev) =>
                                    selectGeoJsonTarget(
                                        (ev.currentTarget as HTMLSelectElement)
                                            .value,
                                    )}
                            >
                                <option value=""
                                    >Or append to .geojson file...</option
                                >
                                {#each layerSummaries as layerFile (layerFile.layerId)}
                                    {#if layerFile.filePath.endsWith('.geojson')}
                                        <option value={layerFile.filePath}>
                                            {layerFile.displayName}.geojson
                                        </option>
                                    {/if}
                                {/each}
                            </select>
                        {/if}

                        <div class="mv-edit-style-grid">
                            <label class="mv-edit-style-field">
                                <span>Color</span>
                                <input
                                    type="color"
                                    bind:value={editStrokeColor}
                                    aria-label="Annotation color"
                                />
                            </label>
                            <label class="mv-edit-style-field">
                                <span>Stroke</span>
                                <select
                                    class="dropdown"
                                    bind:value={editStrokeDash}
                                >
                                    <option value="solid">Solid</option>
                                    <option value="dashed">Dashed</option>
                                    <option value="dotted">Dotted</option>
                                    <option value="dash-dot">Dash-dot</option>
                                    <option value="long-dash">Long dash</option>
                                </select>
                            </label>
                            <label class="mv-edit-style-field">
                                <span>Hatch</span>
                                <select
                                    class="dropdown"
                                    bind:value={editFillPattern}
                                >
                                    <option value="none">Solid fill</option>
                                    <option value="diagonal-ne"
                                        >Hatch ///</option
                                    >
                                    <option value="diagonal-nw"
                                        >Hatch \\\</option
                                    >
                                    <option value="crosshatch"
                                        >Crosshatch</option
                                    >
                                    <option value="dots">Dots</option>
                                    <option value="sparse-dots"
                                        >Sparse dots</option
                                    >
                                </select>
                            </label>
                            <label class="mv-edit-style-field">
                                <span>Point</span>
                                <select
                                    class="dropdown"
                                    bind:value={editMarkerShape}
                                >
                                    <option value="pin">Pin</option>
                                    <option value="dot">Dot</option>
                                    <option value="circle">Circle</option>
                                    <option value="diamond">Diamond</option>
                                    <option value="triangle">Triangle</option>
                                    <option value="square">Square</option>
                                    <option value="ring">Ring</option>
                                    <option value="crosshair">Crosshair</option>
                                </select>
                            </label>
                        </div>

                        <div class="mv-edit-fov-row">
                            <button
                                type="button"
                                class="button mv-fov-draw-btn"
                                class:mod-cta={editFovDrawMode}
                                title="Click tripod origin then target point on map to place a geodesic Camera FOV wedge"
                                onclick={() => {
                                    editFovDrawMode = !editFovDrawMode;
                                    if (editFovDrawMode) {
                                        mapState.editMode = true;
                                        (
                                            view as
                                                | (MapContainer &
                                                      ViewEditDrawHooks)
                                                | undefined
                                        )?.disableActiveDraw?.();
                                    }
                                }}
                            >
                                {editFovDrawMode
                                    ? 'Cancel FOV wedge'
                                    : 'Draw FOV wedge'}
                            </button>
                            <select
                                class="dropdown mv-fov-format-select"
                                bind:value={editFovFormat}
                                aria-label="Camera format"
                            >
                                <option value="4x5">4×5</option>
                                <option value="6x7">6×7</option>
                                <option value="iq3-100">IQ3 100</option>
                                <option value="35mm">35mm</option>
                            </select>
                            <input
                                type="number"
                                class="mv-fov-lens-input"
                                min="24"
                                max="1200"
                                step="10"
                                bind:value={editFovFocalMm}
                                title="Focal length in mm (75–1200)"
                                aria-label="Focal length in mm"
                            />
                        </div>
                    </div>
                </ViewCollapsibleSection>
            {/if}
        </div>
    {/if}
</div>

<style>
    .top-right-controls {
        position: absolute;
        padding: 4px;
        top: 4px;
        right: 4px;
        display: flex;
        align-items: center;
    }

    .mv-filters-on {
        position: absolute;
        font-size: 0.3em;
        top: 4px;
        left: 4px;
        z-index: 1;
    }

    .minimize-button {
        background: transparent;
        border: none;
        border-radius: var(--radius-s);
        color: var(--text-muted);
        cursor: pointer;
        padding: 2px;
        display: flex;
        align-items: center;
        justify-content: center;
        transition:
            background-color 100ms ease,
            color 100ms ease;
    }

    .map-view-graph-controls.minimized {
        padding: 4px;
        display: flex;
        justify-content: flex-end;
    }

    .map-view-graph-controls.minimized .top-right-controls {
        position: relative;
        top: 0;
        left: 0;
    }

    .map-view-graph-controls:not(.minimized):has(.top-right-controls) {
        padding-right: 25px;
    }

    .edit-section-dropdown {
        width: 100%;
        box-sizing: border-box;
    }

    .graph-control-div {
        width: 100%;
        box-sizing: border-box;
    }

    .minimize-button:hover {
        background: var(--background-modifier-hover);
        color: var(--text-normal);
    }

    .graph-control-toggle-div {
        display: flex;
        align-items: center;
        gap: 4px;
        margin: 5px;
    }

    .follow-label {
        margin-left: 2px;
        line-height: 1;
    }

    .mv-edit-tags {
        padding: 2px;
        padding-top: 4px;
        display: flex;
        flex-wrap: wrap;
        align-items: center;
        gap: 4px;
        width: 100%;
        box-sizing: border-box;
    }

    .mv-edit-tags-icon {
        display: inline-flex;
        align-items: center;
    }

    .mv-tag-input {
        width: 4em;
        min-width: 4em;
        font-size: var(--font-ui-small);
        height: auto;
        padding: 2px 4px 2px 8px;
    }

    .graph-control-edit-section {
        display: flex;
        flex-direction: column;
        gap: 4px;
        width: 100%;
        box-sizing: border-box;
    }
    .graph-control-edit-button {
        display: flex;
        align-items: center;
        gap: 5px;
        padding: 2px 0;
        width: 100%;
    }
    .note-chooser {
        display: flex;
        align-items: center;
        gap: 5px;
        width: 100%;
    }
    .note-chooser button {
        flex: 1;
        min-width: 0;
        text-overflow: ellipsis;
        white-space: nowrap;
        overflow: hidden;
    }
</style>
