<script module lang="ts">
    let nextLegendInstanceId = 1;
</script>

<script lang="ts">
    import { setIcon } from 'obsidian';
    import { untrack } from 'svelte';
    import { buildGeometricShapeSvg } from '../cartography/geojsonStyleResolver';
    import type { LegendEntry } from '../cartography/layerSummary';
    import {
        buildLegendEmojiPointSvg,
        buildLegendPatternId,
        buildLegendPatternSvgMarkup,
    } from '../cartography/legendSwatches';
    import { normalizeEmojiGlyph } from '../icons/emojiPins';

    const legendInstanceId = nextLegendInstanceId++;

    let { initialEntries, onClose } = $props<{
        initialEntries: LegendEntry[];
        onClose?: () => void;
    }>();

    let entries = $state<LegendEntry[]>(untrack(() => initialEntries ?? []));
    let collapsed = $state(false);

    export function updateEntries(nextEntries: LegendEntry[]) {
        entries = nextEntries;
    }

    function lucideIcon(node: HTMLElement, name: string) {
        setIcon(node, name);
        return {
            update(next: string) {
                node.empty();
                setIcon(node, next);
            },
        };
    }

    function stopPropagation(ev: Event) {
        ev.stopPropagation();
    }

    function swatchPatternId(entry: LegendEntry, idx: number): string {
        if (!entry.pattern) return '';
        return buildLegendPatternId(
            entry.pattern,
            `mvleg${legendInstanceId}_${idx}`,
        );
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="mv-cartographic-legend"
    class:is-collapsed={collapsed}
    onclick={stopPropagation}
    ondblclick={stopPropagation}
    onmousedown={stopPropagation}
    onwheel={stopPropagation}
>
    <div class="mv-legend-header">
        <button
            type="button"
            class="mv-legend-title-btn"
            onclick={() => (collapsed = !collapsed)}
        >
            <span
                class="mv-legend-chevron"
                use:lucideIcon={collapsed ? 'chevron-right' : 'chevron-down'}
            ></span>
            <span>Legend</span>
            <span class="mv-legend-badge">{entries.length}</span>
        </button>
        {#if onClose}
            <button
                type="button"
                class="mv-legend-close-btn"
                title="Hide legend"
                aria-label="Hide legend"
                onclick={onClose}
                use:lucideIcon={'x'}
            ></button>
        {/if}
    </div>

    {#if !collapsed}
        {#if entries.length === 0}
            <div class="mv-legend-empty">No styled vector layers visible.</div>
        {:else}
            <div class="mv-legend-items">
                {#each entries as entry, idx (entry.key)}
                    <div class="mv-legend-row" title={entry.sourceName}>
                        <span class="mv-legend-swatch" aria-hidden="true">
                            {#if entry.kind === 'line'}
                                <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    width="28"
                                    height="14"
                                    viewBox="0 0 28 14"
                                >
                                    <line
                                        x1="2"
                                        y1="7"
                                        x2="26"
                                        y2="7"
                                        stroke={entry.strokeColor}
                                        stroke-width={Math.min(
                                            4,
                                            Math.max(1.5, entry.strokeWidth),
                                        )}
                                        stroke-dasharray={entry.dashArray ||
                                            undefined}
                                        stroke-linecap="round"
                                    />
                                    {#if entry.flowDirection === 'forward' || entry.flowDirection === 'both'}
                                        <path
                                            d="M17,3.5 L22.5,7 L17,10.5"
                                            fill="none"
                                            stroke={entry.strokeColor}
                                            stroke-width="1.8"
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                        />
                                    {/if}
                                    {#if entry.flowDirection === 'backward' || entry.flowDirection === 'both'}
                                        <path
                                            d="M11,3.5 L5.5,7 L11,10.5"
                                            fill="none"
                                            stroke={entry.strokeColor}
                                            stroke-width="1.8"
                                            stroke-linecap="round"
                                            stroke-linejoin="round"
                                        />
                                    {/if}
                                </svg>
                            {:else if entry.kind === 'polygon'}
                                {@const patId = swatchPatternId(entry, idx)}
                                <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    width="22"
                                    height="14"
                                    viewBox="0 0 22 14"
                                >
                                    {#if entry.pattern && patId}
                                        <defs>
                                            {@html buildLegendPatternSvgMarkup(
                                                entry.pattern,
                                                patId,
                                            )}
                                        </defs>
                                        <rect
                                            x="1.5"
                                            y="1.5"
                                            width="19"
                                            height="11"
                                            rx="2"
                                            fill={`url(#${patId})`}
                                            stroke={entry.strokeColor}
                                            stroke-width="1.5"
                                            stroke-dasharray={entry.dashArray ||
                                                undefined}
                                        />
                                    {:else}
                                        <rect
                                            x="1.5"
                                            y="1.5"
                                            width="19"
                                            height="11"
                                            rx="2"
                                            fill={entry.fillColor}
                                            fill-opacity={Math.max(
                                                0.18,
                                                entry.fillOpacity,
                                            )}
                                            stroke={entry.strokeColor}
                                            stroke-width="1.5"
                                            stroke-dasharray={entry.dashArray ||
                                                undefined}
                                        />
                                    {/if}
                                </svg>
                            {:else if entry.markerShape === 'emoji-pin' || entry.markerShape === 'emoji' || (entry.markerShape === 'pin' && Boolean(normalizeEmojiGlyph(entry.markerSymbol)))}
                                {@html buildLegendEmojiPointSvg(
                                    entry.markerShape === 'emoji'
                                        ? 'emoji'
                                        : 'emoji-pin',
                                    entry.markerColor,
                                    entry.markerSymbol ?? '',
                                    18,
                                    Boolean(entry.hasExplicitMarkerColor),
                                )}
                            {:else if entry.markerShape === 'pin'}
                                <svg
                                    xmlns="http://www.w3.org/2000/svg"
                                    width="16"
                                    height="16"
                                    viewBox="0 0 24 24"
                                >
                                    <path
                                        d="M12 2C8.13 2 5 5.13 5 9c0 5.25 7 13 7 13s7-7.75 7-13c0-3.87-3.13-7-7-7z"
                                        fill={entry.markerColor}
                                        stroke="#ffffff"
                                        stroke-width="1.5"
                                    />
                                    <circle
                                        cx="12"
                                        cy="9"
                                        r="2.5"
                                        fill="#ffffff"
                                    />
                                </svg>
                            {:else if entry.markerShape !== 'none'}
                                {@html buildGeometricShapeSvg(
                                    entry.markerShape,
                                    entry.markerColor,
                                    '#ffffff',
                                    16,
                                    entry.markerSymbol ?? '',
                                )}
                            {/if}
                        </span>
                        <span class="mv-legend-label">{entry.label}</span>
                        {#if entry.count > 1}
                            <span class="mv-legend-count">{entry.count}</span>
                        {/if}
                    </div>
                {/each}
            </div>
        {/if}
    {/if}
</div>
