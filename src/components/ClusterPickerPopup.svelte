<script module lang="ts">
    const MAX_SANITIZED_ICON_CACHE = 256;
    // Cache sanitized DocumentFragments owned by a single inert Document (never a popout Window's
    // live Document) so popout windows remain GC-safe with zero HTML re-parsing / zero mXSS risk.
    const sanitizedIconFragmentCache = new Map<string, DocumentFragment>();
    let sharedInertIconDoc: Document | null = null;
    let nextListboxSeq = 0;

    function getInertIconDocument(fallbackDoc: Document): Document {
        if (!sharedInertIconDoc) {
            const impl =
                typeof document !== 'undefined' && document.implementation
                    ? document.implementation
                    : fallbackDoc.implementation;
            sharedInertIconDoc = impl.createHTMLDocument('');
        }
        return sharedInertIconDoc;
    }
</script>

<script lang="ts">
    import type { ClusterPickerItem } from '../cartography/clusterPickerTypes';
    import {
        isSafePngDataUrl,
        sanitizeCssColor,
        sanitizeIconHtmlToDocumentFragment,
    } from '../markerIcons';

    let { items, onSelect, onHover, onContextMenu, onClose } = $props<{
        items: ClusterPickerItem[];
        onSelect: (
            item: ClusterPickerItem,
            ev: MouseEvent | KeyboardEvent,
        ) => void;
        onHover?: (item: ClusterPickerItem | null) => void;
        onContextMenu?: (item: ClusterPickerItem, ev: MouseEvent) => void;
        onClose: () => void;
    }>();

    const listboxId = `mv-cluster-picker-list-${++nextListboxSeq}`;

    let searchQuery = $state('');
    let activeIndex = $state(0);
    let rootEl: HTMLDivElement | undefined = $state(undefined);
    let listEl: HTMLDivElement | undefined = $state(undefined);

    $effect(() => {
        if (rootEl && typeof rootEl.focus === 'function') {
            rootEl.focus({ preventScroll: true });
        }
    });

    const showSearch = $derived(items.length > 8);
    const normalizedQuery = $derived(searchQuery.trim().toLowerCase());
    const filteredItems = $derived.by(() => {
        if (!normalizedQuery) return items;
        return items.filter((item) => {
            if (item.title.toLowerCase().includes(normalizedQuery)) {
                return true;
            }
            if (
                item.subtitle &&
                item.subtitle.toLowerCase().includes(normalizedQuery)
            ) {
                return true;
            }
            if (
                item.tags &&
                item.tags.some((tag) =>
                    tag.toLowerCase().includes(normalizedQuery),
                )
            ) {
                return true;
            }
            return false;
        });
    });

    const activeOptionId = $derived(
        activeIndex >= 0 && activeIndex < filteredItems.length
            ? `${listboxId}-opt-${activeIndex}`
            : undefined,
    );

    $effect(() => {
        if (filteredItems.length === 0) {
            activeIndex = -1;
        } else if (activeIndex < 0 || activeIndex >= filteredItems.length) {
            activeIndex = 0;
        }
    });

    function getOrBuildSanitizedIconFragment(
        raw: string,
        targetDoc: Document,
    ): DocumentFragment {
        const cached = sanitizedIconFragmentCache.get(raw);
        if (cached !== undefined) {
            // Refresh LRU recency without ever re-parsing HTML
            sanitizedIconFragmentCache.delete(raw);
            sanitizedIconFragmentCache.set(raw, cached);
            return targetDoc.importNode(cached, true) as DocumentFragment;
        }

        const inertDoc = getInertIconDocument(targetDoc);
        const sanitizedFrag = sanitizeIconHtmlToDocumentFragment(raw, inertDoc);

        if (sanitizedIconFragmentCache.size >= MAX_SANITIZED_ICON_CACHE) {
            const oldest = sanitizedIconFragmentCache.keys().next().value;
            if (oldest !== undefined) {
                sanitizedIconFragmentCache.delete(oldest);
            }
        }
        sanitizedIconFragmentCache.set(raw, sanitizedFrag);
        return targetDoc.importNode(sanitizedFrag, true) as DocumentFragment;
    }

    function renderSanitizedIconHtml(node: HTMLElement, html: string) {
        const apply = (raw: string) => {
            node.replaceChildren();
            if (!raw || !raw.trim()) return;
            const doc = node.ownerDocument ?? document;
            node.appendChild(getOrBuildSanitizedIconFragment(raw, doc));
        };
        apply(html);
        return {
            update(nextHtml: string) {
                apply(nextHtml);
            },
        };
    }

    function swatchStyle(color?: string): string {
        const safe = sanitizeCssColor(color);
        return `background-color:${safe || 'var(--interactive-accent)'}`;
    }

    function syncActiveOption(index: number, moveFocus: boolean) {
        if (!listEl || index < 0) return;
        const optionEls = listEl.querySelectorAll('.mv-cluster-picker-item');
        const target = optionEls[index] as HTMLElement | undefined;
        if (!target) return;
        if (typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ block: 'nearest' });
        }
        if (moveFocus && typeof target.focus === 'function') {
            target.focus({ preventScroll: true });
        }
    }

    function handleContainerKeydown(ev: KeyboardEvent) {
        if (ev.key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation();
            onClose();
            return;
        }
        if (filteredItems.length === 0) return;

        const targetEl = ev.target as HTMLElement | null;
        const inSearchInput = Boolean(
            targetEl?.classList.contains('mv-cluster-picker-search'),
        );
        const onCloseButton = Boolean(
            targetEl?.closest?.('.mv-cluster-picker-close'),
        );

        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            ev.stopPropagation();
            const next =
                activeIndex < 0 ? 0 : (activeIndex + 1) % filteredItems.length;
            activeIndex = next;
            syncActiveOption(next, !inSearchInput);
            onHover?.(filteredItems[next] ?? null);
        } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            ev.stopPropagation();
            const next =
                activeIndex <= 0 ? filteredItems.length - 1 : activeIndex - 1;
            activeIndex = next;
            syncActiveOption(next, !inSearchInput);
            onHover?.(filteredItems[next] ?? null);
        } else if (ev.key === 'Enter' || (ev.key === ' ' && !inSearchInput)) {
            if (onCloseButton) {
                return;
            }
            const activeItem = filteredItems[activeIndex];
            if (activeItem) {
                ev.preventDefault();
                ev.stopPropagation();
                onSelect(activeItem, ev);
            }
        }
    }

    function handleCloseClick(ev: MouseEvent) {
        ev.preventDefault();
        ev.stopPropagation();
        onClose();
    }

    function handleItemClick(
        item: ClusterPickerItem,
        idx: number,
        ev: MouseEvent,
    ) {
        ev.stopPropagation();
        activeIndex = idx;
        onSelect(item, ev);
    }

    function handleItemAuxClick(
        item: ClusterPickerItem,
        idx: number,
        ev: MouseEvent,
    ) {
        if (ev.button !== 1) return;
        ev.preventDefault();
        ev.stopPropagation();
        activeIndex = idx;
        onSelect(item, ev);
    }

    function handleItemHover(item: ClusterPickerItem, idx: number) {
        activeIndex = idx;
        onHover?.(item);
    }

    function handleItemContextMenu(
        item: ClusterPickerItem,
        idx: number,
        ev: MouseEvent,
    ) {
        if (!onContextMenu) return;
        ev.preventDefault();
        ev.stopPropagation();
        activeIndex = idx;
        onContextMenu(item, ev);
    }

    function stopPropagation(ev: Event) {
        ev.stopPropagation();
    }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
    class="mv-cluster-picker"
    role="dialog"
    aria-label={`${items.length} ${items.length === 1 ? 'pin' : 'pins'} at this location`}
    tabindex="-1"
    bind:this={rootEl}
    onkeydown={handleContainerKeydown}
    onwheel={stopPropagation}
    onmousedown={stopPropagation}
    ondblclick={stopPropagation}
>
    <div class="mv-cluster-picker-header">
        <span class="mv-cluster-picker-title">
            {items.length}
            {items.length === 1 ? 'pin' : 'pins'} at this location
        </span>
        <button
            type="button"
            class="mv-cluster-picker-close"
            aria-label="Close"
            title="Close"
            onclick={handleCloseClick}
        >
            <svg
                width="14"
                height="14"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                stroke-linejoin="round"
                aria-hidden="true"
            >
                <line x1="18" y1="6" x2="6" y2="18"></line>
                <line x1="6" y1="6" x2="18" y2="18"></line>
            </svg>
        </button>
    </div>

    {#if showSearch}
        <div class="mv-cluster-picker-search-wrap">
            <input
                type="search"
                class="mv-cluster-picker-search"
                placeholder="Filter pins..."
                aria-label="Filter pins"
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                bind:value={searchQuery}
            />
        </div>
    {/if}

    <div
        id={listboxId}
        class="mv-cluster-picker-list"
        role="listbox"
        tabindex="-1"
        aria-label="Pins at this location"
        aria-activedescendant={activeOptionId}
        bind:this={listEl}
        onmouseleave={() => onHover?.(null)}
    >
        {#if filteredItems.length === 0}
            <div class="mv-cluster-picker-empty">No matching pins</div>
        {:else}
            {#each filteredItems as item, idx (item.id)}
                <button
                    id={`${listboxId}-opt-${idx}`}
                    type="button"
                    class="mv-cluster-picker-item"
                    class:is-active={idx === activeIndex}
                    role="option"
                    aria-selected={idx === activeIndex}
                    onclick={(ev) => handleItemClick(item, idx, ev)}
                    onauxclick={(ev) => handleItemAuxClick(item, idx, ev)}
                    onmouseenter={() => handleItemHover(item, idx)}
                    onfocus={() => handleItemHover(item, idx)}
                    oncontextmenu={(ev) => handleItemContextMenu(item, idx, ev)}
                >
                    {#if isSafePngDataUrl(item.iconDataUrl)}
                        <span class="mv-cluster-picker-icon" aria-hidden="true">
                            <img
                                class="mv-cluster-picker-icon-img"
                                src={item.iconDataUrl}
                                alt=""
                            />
                        </span>
                    {:else if item.iconHtml && item.iconHtml.trim()}
                        <span
                            class="mv-cluster-picker-icon"
                            aria-hidden="true"
                            use:renderSanitizedIconHtml={item.iconHtml}
                        ></span>
                    {:else}
                        <span
                            class="mv-cluster-picker-swatch"
                            aria-hidden="true"
                            style={swatchStyle(item.color)}
                        ></span>
                    {/if}
                    <span class="mv-cluster-picker-item-body">
                        <span class="mv-cluster-picker-item-title">
                            {item.title}
                        </span>
                        {#if item.subtitle}
                            <span class="mv-cluster-picker-item-subtitle">
                                {item.subtitle}
                            </span>
                        {/if}
                        {#if item.tags && item.tags.length > 0}
                            <span class="mv-cluster-picker-tags">
                                {#each item.tags.slice(0, 3) as tag, tagIdx (`${tagIdx}-${tag}`)}
                                    <span class="mv-cluster-picker-tag">
                                        {tag}
                                    </span>
                                {/each}
                            </span>
                        {/if}
                    </span>
                </button>
            {/each}
        {/if}
    </div>
</div>
