<script lang="ts">
    import { setIcon } from 'obsidian';
    import { untrack } from 'svelte';
    import { formatAccuracyMeters } from '../realTimeLocation';
    import {
        formatCoordinatePair,
        type PinDropSheetState,
    } from '../pinListUtils';

    let {
        initialState,
        onDropCrosshair,
        onCancelCrosshair,
        onUpdatePin,
        onLockGps,
        onRetryGps,
        onOpenInNote,
        onDeletePin,
        onClose,
    } = $props<{
        initialState: PinDropSheetState;
        onDropCrosshair: () => void;
        onCancelCrosshair: () => void;
        onUpdatePin: (updates: {
            label: string;
            note: string;
            tags: string[];
        }) => void;
        onLockGps: () => void;
        onRetryGps: () => void;
        onOpenInNote: () => void;
        onDeletePin: () => void;
        onClose: () => void;
    }>();

    const seedState = untrack(() => initialState);
    let sheetState = $state<PinDropSheetState>(seedState);
    let draftLabel = $state(seedState.mode === 'pin' ? seedState.label : '');
    let draftNote = $state(seedState.mode === 'pin' ? seedState.note : '');
    let draftTags = $state<string[]>(
        seedState.mode === 'pin' ? [...seedState.tags] : [],
    );

    export function updateState(
        next: PinDropSheetState,
        resetDraft: boolean = false,
    ) {
        const modeChanged = next.mode !== sheetState.mode;
        sheetState = next;
        if (next.mode === 'pin' && (modeChanged || resetDraft)) {
            draftLabel = next.label;
            draftNote = next.note;
            draftTags = [...next.tags];
        }
    }

    export function flushDraft() {
        commitDraft();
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

    function stopMapPropagation(ev: Event) {
        ev.stopPropagation();
    }

    function commitDraft() {
        if (sheetState.mode !== 'pin') return;
        onUpdatePin({
            label: draftLabel,
            note: draftNote,
            tags: draftTags,
        });
    }

    function toggleTag(tag: string) {
        const normalized = tag.startsWith('#') ? tag : `#${tag}`;
        const lower = normalized.toLowerCase();
        const exists = draftTags.some((t) => t.toLowerCase() === lower);
        draftTags = exists
            ? draftTags.filter((t) => t.toLowerCase() !== lower)
            : [...draftTags, normalized];
        commitDraft();
    }

    function hasTag(tag: string): boolean {
        const normalized = (
            tag.startsWith('#') ? tag : `#${tag}`
        ).toLowerCase();
        return draftTags.some((t) => t.toLowerCase() === normalized);
    }

    function handleDone() {
        commitDraft();
        onClose();
    }

    function handleInputKeydown(ev: KeyboardEvent) {
        if (ev.key === 'Enter' || ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            handleDone();
        }
    }
</script>

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div
    class="mv-pin-drop-sheet"
    onclick={stopMapPropagation}
    ondblclick={stopMapPropagation}
    onmousedown={stopMapPropagation}
    onpointerdown={stopMapPropagation}
    ontouchstart={stopMapPropagation}
    onwheel={stopMapPropagation}
>
    {#if sheetState.mode === 'crosshair'}
        <div class="mv-pin-sheet-row mv-pin-crosshair-bar">
            <div class="mv-pin-crosshair-info">
                <div class="mv-pin-crosshair-title">
                    Move map to aim pin · {sheetState.targetNoteName}
                </div>
                <div class="mv-pin-meta-line">
                    <span class="mv-pin-coords">
                        {formatCoordinatePair(sheetState.lat, sheetState.lng)}
                    </span>
                    <span class="mv-pin-accuracy-pill mv-acc-thumb">
                        {formatAccuracyMeters(sheetState.precisionMeters)} at z{Math.round(
                            sheetState.zoom,
                        )}
                    </span>
                </div>
            </div>
            <div class="mv-pin-crosshair-actions">
                <button
                    type="button"
                    class="mv-pin-btn"
                    onclick={onCancelCrosshair}
                >
                    Cancel
                </button>
                <button
                    type="button"
                    class="mv-pin-btn mod-cta"
                    onclick={onDropCrosshair}
                >
                    Drop here
                </button>
            </div>
        </div>
    {:else}
        <div class="mv-pin-sheet-row mv-pin-header-row">
            <span class="mv-pin-icon" use:lucideIcon={'map-pin'}></span>
            <input
                type="text"
                class="mv-pin-label-input"
                placeholder="Pin label"
                aria-label="Pin label"
                bind:value={draftLabel}
                onblur={commitDraft}
                onkeydown={handleInputKeydown}
            />
            <span
                class="mv-pin-accuracy-pill"
                class:mv-acc-high={sheetState.source === 'gps' &&
                    sheetState.accuracyQuality === 'high'}
                class:mv-acc-medium={sheetState.source === 'gps' &&
                    sheetState.accuracyQuality === 'medium'}
                class:mv-acc-low={sheetState.source === 'gps' &&
                    sheetState.accuracyQuality === 'low'}
                class:mv-acc-approx={sheetState.source === 'gps' &&
                    sheetState.accuracyQuality === 'approximate'}
                class:mv-acc-thumb={sheetState.source !== 'gps'}
                title="Accuracy radius drawn on map at current zoom level"
            >
                {#if sheetState.source === 'gps'}
                    {formatAccuracyMeters(
                        sheetState.accuracyMeters,
                    )}{sheetState.isRefining ? ' · Refining…' : ''}
                {:else}
                    {formatAccuracyMeters(sheetState.accuracyMeters)} · z{Math.round(
                        sheetState.zoom,
                    )}
                {/if}
            </span>
            {#if sheetState.source === 'gps' && sheetState.isRefining}
                <button
                    type="button"
                    class="mv-pin-btn mv-pin-btn-compact"
                    onclick={onLockGps}
                    title="Lock current GPS reading now"
                >
                    Lock
                </button>
            {/if}
            <button
                type="button"
                class="mv-pin-btn mod-cta mv-pin-btn-compact"
                onclick={handleDone}
            >
                Done
            </button>
        </div>

        {#if sheetState.source === 'gps' && sheetState.accuracyQuality === 'approximate'}
            <div class="mv-pin-warning-banner">
                Approximate location ({formatAccuracyMeters(
                    sheetState.accuracyMeters,
                )}) — enable Precise Location in iOS Settings → Obsidian →
                Location, or drag the pin.
            </div>
        {/if}

        <div class="mv-pin-sheet-row">
            <input
                type="text"
                class="mv-pin-note-input"
                placeholder="Add a note (or dictate)..."
                aria-label="Pin note"
                bind:value={draftNote}
                onblur={commitDraft}
                onkeydown={handleInputKeydown}
            />
        </div>

        {#if sheetState.suggestedTags.length > 0}
            <div class="mv-pin-tags-row">
                {#each sheetState.suggestedTags as tag}
                    {@const active = hasTag(tag)}
                    <button
                        type="button"
                        class="mv-pin-tag-chip"
                        class:is-active={active}
                        class:is-suggestion={!active}
                        aria-pressed={active}
                        title={active ? `Remove ${tag}` : `Add ${tag}`}
                        onclick={() => toggleTag(tag)}
                    >
                        {#if active}
                            <span class="mv-pin-tag-label">{tag}</span>
                            <span class="mv-pin-tag-affix" aria-hidden="true"
                                >×</span
                            >
                        {:else}
                            <span class="mv-pin-tag-affix" aria-hidden="true"
                                >+</span
                            >
                            <span class="mv-pin-tag-label">{tag}</span>
                        {/if}
                    </button>
                {/each}
            </div>
        {/if}

        <div class="mv-pin-sheet-row mv-pin-footer-row">
            <div class="mv-pin-meta-line">
                <span class="mv-pin-coords">
                    {formatCoordinatePair(sheetState.lat, sheetState.lng)}
                </span>
                {#if sheetState.altitudeMeters !== null}
                    <span class="mv-pin-alt">
                        {Math.round(sheetState.altitudeMeters)} m
                    </span>
                {/if}
                <span
                    class="mv-pin-target-note"
                    title={sheetState.targetNoteName}
                >
                    {sheetState.targetNoteName}
                </span>
            </div>
            <div class="mv-pin-footer-actions">
                {#if sheetState.source === 'gps' && !sheetState.isRefining && sheetState.accuracyMeters > 15}
                    <button
                        type="button"
                        class="mv-pin-icon-btn"
                        onclick={onRetryGps}
                        title="Retry GPS lock"
                        aria-label="Retry GPS lock"
                        use:lucideIcon={'refresh-cw'}
                    ></button>
                {/if}
                <button
                    type="button"
                    class="mv-pin-icon-btn"
                    onclick={onOpenInNote}
                    title="Jump to pin in note"
                    aria-label="Jump to pin in note"
                    use:lucideIcon={'file-text'}
                ></button>
                <button
                    type="button"
                    class="mv-pin-icon-btn mv-pin-icon-btn-danger"
                    onclick={onDeletePin}
                    title="Delete pin"
                    aria-label="Delete pin"
                    use:lucideIcon={'trash-2'}
                ></button>
            </div>
        </div>
    {/if}
</div>
