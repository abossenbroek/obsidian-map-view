<script lang="ts">
    import { setIcon } from 'obsidian';
    import { onDestroy } from 'svelte';
    import {
        formatVertexCount,
        HEAVY_LAYER_VERTEX_THRESHOLD,
        type LayerFileSummary,
    } from '../cartography/layerSummary';
    import type { MapState } from '../mapState';

    let {
        summaries,
        mapState,
        onToggleVisibility,
        onOpacityChange,
        onToggleHidePoints,
        onToggleLegend,
        onToggleCameraFovs,
        onFitLayer,
    } = $props<{
        summaries: LayerFileSummary[];
        mapState: MapState;
        onToggleVisibility: (key: string) => void;
        onOpacityChange: (filePath: string, opacity: number) => void;
        onToggleHidePoints: (hidden: boolean) => void;
        onToggleLegend: (show: boolean) => void;
        onToggleCameraFovs: (show: boolean) => void;
        onFitLayer: (layerId: string) => void;
    }>();

    let expandedFiles = $state<Record<string, boolean>>({});
    let draftOpacities = $state<Record<string, number>>({});
    const opacityTimers = new Map<string, ReturnType<typeof setTimeout>>();

    onDestroy(() => {
        for (const timer of opacityTimers.values()) {
            clearTimeout(timer);
        }
        opacityTimers.clear();
    });

    function lucideIcon(node: HTMLElement, name: string) {
        setIcon(node, name);
        return {
            update(next: string) {
                node.empty();
                setIcon(node, next);
            },
        };
    }

    function isHidden(key: string): boolean {
        return (mapState?.hiddenLayers ?? []).includes(key);
    }

    function getOpacityPercent(filePath: string): number {
        if (typeof draftOpacities[filePath] === 'number') {
            return draftOpacities[filePath];
        }
        const val = mapState?.layerOpacities?.[filePath];
        return typeof val === 'number' ? Math.round(val * 100) : 100;
    }

    function scheduleOpacityCommit(
        filePath: string,
        percent: number,
        immediate = false,
    ) {
        draftOpacities = { ...draftOpacities, [filePath]: percent };
        const existing = opacityTimers.get(filePath);
        if (existing) {
            clearTimeout(existing);
            opacityTimers.delete(filePath);
        }
        const commit = () => {
            opacityTimers.delete(filePath);
            const nextDrafts = { ...draftOpacities };
            delete nextDrafts[filePath];
            draftOpacities = nextDrafts;
            onOpacityChange(filePath, percent / 100);
        };
        if (immediate) {
            commit();
        } else {
            opacityTimers.set(filePath, setTimeout(commit, 70));
        }
    }

    function toggleExpand(filePath: string) {
        expandedFiles = {
            ...expandedFiles,
            [filePath]: !expandedFiles[filePath],
        };
    }
</script>

<div class="mv-layer-manager">
    <div class="mv-layer-global-toggles">
        <label class="mv-layer-toggle-row">
            <input
                type="checkbox"
                checked={Boolean(mapState?.hideGeoJsonPoints)}
                onchange={(ev) =>
                    onToggleHidePoints(
                        (ev.currentTarget as HTMLInputElement).checked,
                    )}
            />
            <span>Hide GeoJSON points</span>
        </label>
        <label class="mv-layer-toggle-row">
            <input
                type="checkbox"
                checked={Boolean(mapState?.showCameraFovs)}
                onchange={(ev) =>
                    onToggleCameraFovs(
                        (ev.currentTarget as HTMLInputElement).checked,
                    )}
            />
            <span>Camera FOV sightlines</span>
        </label>
        <label class="mv-layer-toggle-row">
            <input
                type="checkbox"
                checked={Boolean(mapState?.showLegend)}
                onchange={(ev) =>
                    onToggleLegend(
                        (ev.currentTarget as HTMLInputElement).checked,
                    )}
            />
            <span>Show legend</span>
        </label>
    </div>

    {#if summaries.length === 0}
        <div class="mv-layer-empty">No GeoJSON layers loaded in this view.</div>
    {:else}
        <div class="mv-layer-list">
            {#each summaries as file (file.layerId)}
                {@const fileHidden = isHidden(file.filePath)}
                {@const opacityPct = getOpacityPercent(file.filePath)}
                {@const hasSubGroups = file.subGroups.length > 1}
                {@const vertexCount = file.vertexCount ?? 0}
                {@const isHeavyLayer =
                    vertexCount > HEAVY_LAYER_VERTEX_THRESHOLD}
                <div class="mv-layer-file-card" class:is-hidden={fileHidden}>
                    <div class="mv-layer-file-header">
                        <input
                            type="checkbox"
                            checked={!fileHidden}
                            aria-label={`Toggle ${file.displayName}`}
                            onchange={() => onToggleVisibility(file.filePath)}
                        />
                        <span
                            class="mv-layer-swatch-dot"
                            style={`background-color:${file.accentColor}`}
                        ></span>
                        <span
                            class="mv-layer-file-name"
                            title={`${file.filePath} (${file.featureCount} features${vertexCount > 0 ? `, ${vertexCount.toLocaleString()} vertices` : ''})`}
                        >
                            {file.displayName}
                        </span>
                        {#if isHeavyLayer}
                            <span
                                class="mv-layer-heavy-badge"
                                title={`Heavy vector layer: ${vertexCount.toLocaleString()} vertices`}
                            >
                                {formatVertexCount(vertexCount)}
                            </span>
                        {/if}
                        <span class="mv-layer-count">{file.featureCount}</span>
                        <button
                            type="button"
                            class="mv-layer-icon-btn"
                            title="Zoom to layer"
                            aria-label={`Zoom to ${file.displayName}`}
                            onclick={() => onFitLayer(file.layerId)}
                            use:lucideIcon={'maximize-2'}
                        ></button>
                        {#if hasSubGroups}
                            <button
                                type="button"
                                class="mv-layer-icon-btn"
                                title="Toggle sub-layers"
                                aria-label={`Expand ${file.displayName} sub-layers`}
                                onclick={() => toggleExpand(file.filePath)}
                                use:lucideIcon={expandedFiles[file.filePath]
                                    ? 'chevron-down'
                                    : 'chevron-right'}
                            ></button>
                        {/if}
                    </div>

                    <div class="mv-layer-opacity-row">
                        <span class="mv-layer-opacity-label">Opacity</span>
                        <input
                            type="range"
                            min="10"
                            max="100"
                            step="5"
                            value={opacityPct}
                            disabled={fileHidden}
                            aria-label={`Opacity for ${file.displayName}`}
                            oninput={(ev) =>
                                scheduleOpacityCommit(
                                    file.filePath,
                                    Number(
                                        (ev.currentTarget as HTMLInputElement)
                                            .value,
                                    ),
                                    false,
                                )}
                            onchange={(ev) =>
                                scheduleOpacityCommit(
                                    file.filePath,
                                    Number(
                                        (ev.currentTarget as HTMLInputElement)
                                            .value,
                                    ),
                                    true,
                                )}
                        />
                        <span class="mv-layer-opacity-val">{opacityPct}%</span>
                    </div>

                    {#if hasSubGroups && expandedFiles[file.filePath]}
                        <div class="mv-layer-subgroups">
                            {#each file.subGroups as sub (sub.visibilityKey)}
                                {@const subHidden =
                                    fileHidden || isHidden(sub.visibilityKey)}
                                <label
                                    class="mv-layer-subgroup-row"
                                    class:is-hidden={subHidden}
                                >
                                    <input
                                        type="checkbox"
                                        checked={!isHidden(sub.visibilityKey)}
                                        disabled={fileHidden}
                                        onchange={() =>
                                            onToggleVisibility(
                                                sub.visibilityKey,
                                            )}
                                    />
                                    <span
                                        class="mv-layer-swatch-dot"
                                        style={`background-color:${sub.color}`}
                                    ></span>
                                    <span class="mv-layer-subgroup-name">
                                        {sub.label}
                                    </span>
                                    <span class="mv-layer-count">
                                        {sub.featureCount}
                                    </span>
                                </label>
                            {/each}
                        </div>
                    {/if}
                </div>
            {/each}
        </div>
    {/if}
</div>
