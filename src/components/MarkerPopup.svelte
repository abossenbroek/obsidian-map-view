<script lang="ts">
    import { onMount, untrack } from 'svelte';
    import MapViewPlugin from '../main';
    import {
        App,
        Notice,
        setIcon,
        Component,
        MarkdownRenderer,
    } from 'obsidian';
    import { type PluginSettings } from '../settings';
    import { MapContainer } from '../mapContainer';
    import { BaseGeoLayer } from '../baseGeoLayer';
    import { FileMarker } from '../fileMarker';
    import { GeoJsonFeatureHandle, GeoJsonLayer } from '../geojsonLayer';
    import { FloatingMarker } from '../floatingMarker';
    import { FloatingPath } from '../floatingPath';
    import {
        extractLinePositions,
        sanitizeGoogleMapsUrl,
    } from '../cartography/geojsonStyleResolver';
    import ElevationProfile, {
        extractElevationSamplesFromPositions,
        type ElevationSample,
        type ElevationScrubCoord,
    } from './ElevationProfile.svelte';
    import * as utils from '../utils';
    import * as consts from '../consts';
    import { type GeoLatLng } from '../geo/latLng';

    let {
        plugin,
        app,
        settings,
        view,
        layer,
        onOpenMenu,
        anchorElement,
        doClose,
        onScrubCoord,
        isPinned = false,
        onTogglePin,
    } = $props<{
        plugin: MapViewPlugin;
        app: App;
        settings: PluginSettings;
        view: MapContainer;
        layer: BaseGeoLayer;
        onOpenMenu?: (ev: MouseEvent) => void;
        anchorElement?: HTMLElement | null;
        doClose: () => void;
        onScrubCoord?: (coord: ElevationScrubCoord | null) => void;
        isPinned?: boolean;
        onTogglePin?: () => void;
    }>();

    let pinnedState = $state(untrack(() => Boolean(isPinned)));

    $effect(() => {
        pinnedState = Boolean(isPinned);
    });

    export function setPinned(nextPinned: boolean) {
        pinnedState = nextPinned;
    }

    function handleTogglePin() {
        if (onTogglePin) {
            onTogglePin();
        } else {
            pinnedState = !pinnedState;
        }
    }

    type MetadataChip = { label: string; value: string };

    let header = $state('');
    let subHeader = $state('');
    let inlineNote = $state('');
    let swatchColor = $state('');
    let evidenceTier = $state('');
    let unmodeledResidue = $state('');
    let metadataChips = $state<MetadataChip[]>([]);
    let coords = $state<GeoLatLng | null>(null);
    let googleMapsUrl = $state('');

    let showSubHeader: boolean = $state(false);
    let showPreview: boolean = $state(false);
    let showElevation: boolean = $state(false);
    let elevationSamples: ElevationSample[] = $state([]);

    const FIELDWORK_PROPERTY_LABELS: Array<[string, string]> = [
        ['corridor_class', 'Class'],
        ['role', 'Role'],
        ['location', 'Placement'],
        ['operator', 'Operator'],
        ['substance', 'Substance'],
        ['diameter_mm', 'Diameter (mm)'],
        ['radius_km', 'Radius (km)'],
        ['dist_to_secunda_km', 'Dist Secunda (km)'],
        ['bearing_to_secunda_deg', 'Bearing (°)'],
        ['dist_to_b2_km', 'Dist B2 (km)'],
        ['bearing_to_b2_deg', 'Bearing B2 (°)'],
        ['obs_elev_amsl_m', 'Elev (m AMSL)'],
        ['visible_stack_m', 'Visible stack (m)'],
        ['recommended_4x5_lens_mm', '4×5 lens (mm)'],
        ['primary_lens_4x5_fov_deg', '4×5 FOV (°)'],
        ['fov_bearing_deg', 'FOV bearing (°)'],
        ['fov_angle_deg', 'FOV angle (°)'],
        ['fov_range_km', 'FOV range (km)'],
        ['camera_format', 'Camera'],
        ['focal_length_mm', 'Lens (mm)'],
        ['elapsed_hr', 'Elapsed (h)'],
        ['z_m', 'Alt (m)'],
        ['year', 'Year'],
        ['tier_label', 'Tier'],
    ];

    function lucideIcon(node: HTMLElement, name: string) {
        setIcon(node, name);
        return {
            update(next: string) {
                node.empty();
                setIcon(node, next);
            },
        };
    }

    function formatChipValue(raw: unknown): string {
        if (typeof raw === 'number' && Number.isFinite(raw)) {
            return Number.isInteger(raw) ? String(raw) : raw.toFixed(2);
        }
        if (typeof raw === 'boolean') return raw ? 'yes' : 'no';
        if (typeof raw === 'string') return raw.trim();
        if (Array.isArray(raw)) {
            return raw
                .map((v) => formatChipValue(v))
                .filter((s) => s.length > 0)
                .join(', ');
        }
        return '';
    }

    function extractMetadataChips(
        props: Record<string, unknown> | null | undefined,
        extraKeys: string[] = [],
    ): MetadataChip[] {
        if (!props) return [];
        const chips: MetadataChip[] = [];
        const seen = new Set<string>();
        for (const [key, label] of FIELDWORK_PROPERTY_LABELS) {
            if (chips.length >= 8) break;
            if (props[key] !== undefined && props[key] !== null) {
                const formatted = formatChipValue(props[key]);
                if (formatted) {
                    seen.add(key);
                    chips.push({ label, value: formatted });
                }
            }
        }
        for (const key of extraKeys) {
            if (chips.length >= 8 || seen.has(key)) continue;
            if (props[key] !== undefined && props[key] !== null) {
                const formatted = formatChipValue(props[key]);
                if (formatted) {
                    seen.add(key);
                    chips.push({ label: key, value: formatted });
                }
            }
        }
        return chips;
    }

    function evidenceTierClass(tier: string): string {
        const up = tier.toUpperCase();
        if (up.includes('EVIDENCE')) return 'mv-tier-evidence';
        if (up.includes('GAP')) return 'mv-tier-gap';
        if (up.includes('INFERENCE')) return 'mv-tier-inference';
        return 'mv-tier-neutral';
    }

    init();

    let previewDiv: HTMLDivElement = $state();
    let previewComponent: Component | null = null;
    let isMounted = true;

    function init() {
        const mapHeight = view.display.mapDiv.clientHeight;
        const showLinkSetting = settings.showLinkNameInPopup;
        showPreview =
            settings.showNotePreview &&
            mapHeight >= consts.MIN_HEIGHT_TO_SHOW_MARKER_POPUP;
        showSubHeader =
            (showLinkSetting === 'always' ||
                (showLinkSetting === 'mobileOnly' && utils.isMobile(app))) &&
            Boolean(layer.extraName && layer.extraName.length > 0);
        if (showSubHeader) subHeader = layer.extraName;
        inlineNote = layer.inlineNote ?? '';

        if (layer instanceof FileMarker) {
            const fileName = layer.file.name;
            header = fileName.endsWith('.md')
                ? fileName.substring(0, fileName.lastIndexOf('.md'))
                : fileName;
            coords = layer.location ?? null;
            const fm = app.metadataCache.getFileCache(layer.file)
                ?.frontmatter as Record<string, unknown> | undefined;
            if (fm) {
                if (typeof fm.evidence_tier === 'string') {
                    evidenceTier = fm.evidence_tier.trim();
                }
                metadataChips = extractMetadataChips(
                    fm,
                    settings.popupFrontmatterKeys ?? [],
                );
            }
        } else if (layer instanceof GeoJsonFeatureHandle) {
            header = layer.header;
            coords = layer.location ?? null;
            evidenceTier = layer.evidenceTier;
            unmodeledResidue = layer.unmodeledResidue;
            googleMapsUrl = layer.googleMapsUrl;
            if (layer.resolvedStyle) {
                const geomType = layer.feature?.geometry?.type;
                swatchColor =
                    geomType === 'Point' || geomType === 'MultiPoint'
                        ? layer.resolvedStyle.markerColor
                        : layer.resolvedStyle.strokeColor;
            }
            const props = (layer.feature?.properties ?? {}) as Record<
                string,
                unknown
            >;
            metadataChips = extractMetadataChips(props);
            elevationSamples = extractElevationSamplesFromPositions(
                extractLinePositions(layer.feature),
            );
            showElevation = elevationSamples.length >= 2;
            showPreview = Boolean(layer.description) && showPreview;
        } else if (layer instanceof GeoJsonLayer) {
            const fileName = layer.file.name;
            header = fileName.endsWith('.md')
                ? fileName.substring(0, fileName.lastIndexOf('.md'))
                : fileName;
            coords = layer.location ?? null;
            elevationSamples = extractElevationSamplesFromPositions(
                extractLinePositions(layer.geojson),
            );
            showElevation = elevationSamples.length >= 2;
        } else if (layer instanceof FloatingMarker) {
            header = layer.header;
            coords = layer.location ?? null;
        } else if (layer instanceof FloatingPath) {
            header = layer.routingResult
                ? `Routing with ${layer.routingResult.profileUsed}`
                : layer.header || 'Route';
            elevationSamples = extractElevationSamplesFromPositions(
                extractLinePositions(layer.geojson),
            );
            showElevation = true;
            showPreview = false;
        }
    }

    async function createNotePreview(
        targetLayer: BaseGeoLayer,
        element: HTMLDivElement,
        _settings: PluginSettings,
        targetApp: App,
    ) {
        if (previewComponent) {
            previewComponent.unload();
            previewComponent = null;
        }
        element.empty();
        if (targetLayer instanceof FileMarker) {
            const content = await targetApp.vault.read(targetLayer.file);
            if (!isMounted || !element.isConnected) return;
            const snippet = extractSnippet(content, 15, targetLayer.fileLine);
            if (snippet) {
                previewComponent = new Component();
                previewComponent.load();
                await MarkdownRenderer.render(
                    targetApp,
                    snippet,
                    element,
                    targetLayer.file.path,
                    previewComponent,
                );
            }
        } else if (targetLayer instanceof GeoJsonFeatureHandle) {
            if (targetLayer.description) {
                element.setText(targetLayer.description);
            }
        } else if (targetLayer instanceof FloatingMarker) {
            if (targetLayer.description) {
                element.setText(targetLayer.description);
            }
        } else if (targetLayer instanceof GeoJsonLayer) {
            if (targetLayer.text) {
                element.setText(targetLayer.text);
            }
        }
    }

    /**
     * Extract a line snippet around `fileLine` and wrap the matching line in `<mark>`.
     */
    function extractSnippet(
        content: string,
        snippetLines: number,
        fileLine?: number,
    ): string {
        const lines = content.split('\n');
        if (fileLine) {
            const linesAbove = Math.floor((snippetLines - 1) / 2);
            const linesBelow = Math.ceil((snippetLines - 1) / 2);
            const start = Math.max(fileLine - linesAbove, 0);
            const end = Math.min(fileLine + linesBelow + 1, lines.length);
            lines[fileLine] =
                `<mark class="mv-marked-line">${lines[fileLine]}</mark>`;
            return lines.slice(start, end).join('\n');
        } else {
            return lines.slice(0, snippetLines).join('\n');
        }
    }

    /**
     * Scroll the note preview container so the highlighted `<mark>` line is centered.
     */
    export function scrollPopupToHighlight(element: HTMLDivElement) {
        const markedLine = element?.querySelector(
            'mark.mv-marked-line',
        ) as HTMLElement;
        if (element && markedLine) {
            const containerRect = element.getBoundingClientRect();
            const markedLineRect = markedLine.getBoundingClientRect();
            const markTop = markedLineRect.top - containerRect.top;
            const markHeight = markedLine.offsetHeight;
            const containerHeight = element.offsetHeight;
            const scrollTopPosition =
                markTop + markHeight / 2 - containerHeight / 2;
            element.scrollTop = scrollTopPosition;
        }
    }

    onMount(() => {
        isMounted = true;
        void (async () => {
            if (showPreview && previewDiv) {
                await createNotePreview(layer, previewDiv, settings, app);
                if (isMounted && previewDiv) {
                    scrollPopupToHighlight(previewDiv);
                }
            }
        })();

        return () => {
            isMounted = false;
            if (previewComponent) {
                previewComponent.unload();
                previewComponent = null;
            }
        };
    });

    function openMenu(ev: MouseEvent) {
        if (onOpenMenu) {
            onOpenMenu(ev);
            return;
        }
        if (anchorElement) {
            const targetWin =
                ev.view ??
                anchorElement.ownerDocument?.defaultView ??
                (typeof activeWindow !== 'undefined' ? activeWindow : window);
            const realmCtor = (
                targetWin as
                    | (Window & { MouseEvent?: typeof MouseEvent })
                    | null
            )?.MouseEvent;
            const EventCtor = realmCtor ?? MouseEvent;
            const eventView = realmCtor ? targetWin : window;
            anchorElement.dispatchEvent(
                new EventCtor('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    view: eventView,
                    button: 2,
                    buttons: 2,
                    clientX: ev.clientX,
                    clientY: ev.clientY,
                    screenX: ev.screenX,
                    screenY: ev.screenY,
                }),
            );
        }
    }

    function openNote(ev: MouseEvent) {
        const target =
            layer instanceof GeoJsonFeatureHandle ? layer.parentLayer : layer;
        view.goToMarker(
            target,
            utils.mouseEventToOpenMode(settings, ev, 'openNote'),
            true,
        );
    }

    async function copyCoords() {
        if (!coords) return;
        const text = `${coords.lat.toFixed(6)}, ${coords.lng.toFixed(6)}`;
        try {
            await navigator.clipboard.writeText(text);
            new Notice(`Copied coordinates: ${text}`);
        } catch {
            new Notice(`Coordinates: ${text}`);
        }
    }

    function openGoogleMaps() {
        const safeUrl = sanitizeGoogleMapsUrl(googleMapsUrl);
        if (safeUrl) {
            window.open(safeUrl, '_blank', 'noopener,noreferrer');
            return;
        }
        if (!coords) return;
        const url = `https://www.google.com/maps/search/?api=1&query=${coords.lat.toFixed(6)},${coords.lng.toFixed(6)}`;
        window.open(url, '_blank', 'noopener,noreferrer');
    }
</script>

<div
    class="mv-marker-popup-internal"
    class:with-content={showPreview || showElevation}
>
    <div class="top-row">
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div class="headlines clickable" onclick={openNote}>
            <p class="map-view-marker-name">
                {#if swatchColor}
                    <span
                        class="mv-popup-swatch"
                        style={`background-color:${swatchColor}`}
                    ></span>
                {/if}
                {header}
                {#if evidenceTier}
                    <span
                        class={`mv-popup-tier-pill ${evidenceTierClass(evidenceTier)}`}
                    >
                        {evidenceTier}
                    </span>
                {/if}
            </p>
            {#if showSubHeader}
                <p class="map-view-marker-sub-name">
                    {subHeader}
                </p>
            {/if}
            {#if inlineNote}
                <p class="map-view-marker-inline-note">
                    {inlineNote}
                </p>
            {/if}
        </div>
        <div class="top-right-controls">
            {#if coords}
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div
                    class="button clickable"
                    title="Copy WGS84 coordinates"
                    onclick={() => void copyCoords()}
                    use:lucideIcon={'copy'}
                ></div>
                <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
                <div
                    class="button clickable"
                    title="Open in Google Maps"
                    onclick={openGoogleMaps}
                    use:lucideIcon={'map'}
                ></div>
            {/if}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
                class="button clickable"
                title="Open source file"
                onclick={openNote}
                use:lucideIcon={'external-link'}
            ></div>
            {#if onTogglePin}
                <button
                    type="button"
                    class="button clickable mv-popup-pin-btn"
                    class:is-pinned={pinnedState}
                    aria-pressed={pinnedState}
                    aria-label={pinnedState ? 'Unpin popup' : 'Pin popup'}
                    title={pinnedState ? 'Unpin popup' : 'Pin popup'}
                    onclick={handleTogglePin}
                    use:lucideIcon={pinnedState ? 'pin-off' : 'pin'}
                ></button>
            {/if}
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
                class="button clickable"
                title="More actions"
                onclick={openMenu}
                use:lucideIcon={'ellipsis-vertical'}
            ></div>
            <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
            <div
                class="button clickable"
                title="Close"
                onclick={doClose}
                use:lucideIcon={'x'}
            ></div>
        </div>
    </div>

    {#if metadataChips.length > 0}
        <div class="mv-popup-chips">
            {#each metadataChips as chip}
                <span class="mv-popup-chip">
                    <span class="mv-popup-chip-key">{chip.label}:</span>
                    <span class="mv-popup-chip-val">{chip.value}</span>
                </span>
            {/each}
        </div>
    {/if}

    {#if unmodeledResidue}
        <div class="mv-popup-residue">
            {unmodeledResidue}
        </div>
    {/if}

    {#if showPreview}
        <!-- Adding all these classes to get the preview as closest to Obsidian's preview as possible -->
        <!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
        <div
            class="markdown-embed markdown-embed-content markdown-preview-view markdown-rendered allow-fold-headings allow-fold-lists"
            bind:this={previewDiv}
        ></div>
    {/if}
    {#if showElevation}
        <div class="elevation">
            {#if layer instanceof FloatingPath && layer.routingResult}
                {@const route = layer.routingResult}
                Distance: {(route.distanceMeters / 1000).toFixed(1)}km <br />
                Time: {utils.formatTime(route.timeMinutes)}
                {@const ascent = route?.totalAscentMeters}
                {@const descent = route?.totalDescentMeters}
                {#if ascent > 0 || descent > 0}
                    <br />
                    {#if ascent > 0}
                        Total ascent: {Math.round(ascent)}m
                    {/if}
                    {#if ascent > 0 && descent > 0}
                        ,
                    {/if}
                    {#if descent > 0}
                        Total descent: {Math.round(descent)}m
                    {/if}
                {/if}
            {/if}
            {#if elevationSamples.length >= 2}
                <div class="elevation-graph-container">
                    <ElevationProfile
                        samples={elevationSamples}
                        {onScrubCoord}
                    />
                </div>
            {/if}
        </div>
    {/if}
</div>

<style>
    .mv-marker-popup-internal {
        display: flex;
        flex-direction: column;
        position: relative;
        padding: 8px 10px;
        gap: 8px;
        box-sizing: border-box;
    }

    .with-content {
        height: 300px;
    }

    .top-row {
        display: flex;
        align-items: flex-start;
        gap: 8px;
        width: 100%;
        flex: 0 0 auto;
    }

    .headlines {
        flex: 1;
        min-width: 0;
    }

    .markdown-embed {
        width: 100%;
        flex: 1 1 auto;
        overflow-y: auto;
        padding: 5px;
    }

    .elevation-graph-container {
        width: 100%;
        padding-top: 6px;
        display: flex;
        justify-content: center;
        align-items: stretch;
    }

    .elevation {
        width: 100%;
        padding: 4px 2px 2px;
    }

    .map-view-marker-name {
        color: var(--text-normal);
        font-size: var(--font-text-size);
        font-family: var(--font-text);
        font-weight: 600;
        margin: 0;
        line-height: 1.3;
        max-height: calc(1.3em * 3);
        overflow: hidden;
        display: flex;
        align-items: center;
        flex-wrap: wrap;
        gap: 5px;
    }

    .map-view-marker-sub-name {
        color: var(--text-muted);
        font-size: var(--font-ui-small);
        font-family: var(--font-interface);
        margin: 3px 0 0 0;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
    }

    .top-right-controls {
        flex-shrink: 0;
        display: flex;
        align-items: center;
        gap: 2px;
    }

    .button {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        width: 24px;
        height: 24px;
        padding: 0;
        border: none;
        background: transparent;
        box-shadow: none;
        border-radius: var(--radius-s);
        color: var(--text-muted);
        transition:
            background-color 100ms ease,
            color 100ms ease;
    }

    .clickable {
        cursor: pointer;
    }

    .button:hover {
        background: var(--background-modifier-hover);
        color: var(--text-normal);
    }

    .mv-popup-pin-btn.is-pinned {
        background: color-mix(
            in srgb,
            var(--interactive-accent, #7c3aed) 16%,
            transparent
        );
        color: var(--interactive-accent, #7c3aed);
    }

    .mv-popup-pin-btn.is-pinned:hover {
        background: color-mix(
            in srgb,
            var(--interactive-accent, #7c3aed) 24%,
            transparent
        );
        color: var(--interactive-accent, #7c3aed);
    }

    .mv-popup-pin-btn:focus-visible {
        outline: 2px solid var(--background-modifier-border-focus);
        outline-offset: 1px;
    }
</style>
