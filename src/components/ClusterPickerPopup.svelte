<script module lang="ts">
    const MAX_SANITIZED_ICON_CACHE = 128;
    // Store sanitized HTML strings (never detached DOM nodes) so popout windows are GC-safe.
    const sanitizedIconHtmlCache = new Map<string, string>();
</script>

<script lang="ts">
    import type { ClusterPickerItem } from '../cartography/clusterPickerTypes';
    import { sanitizeCssColor } from '../markerIcons';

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

    let searchQuery = $state('');
    let activeIndex = $state(0);
    let rootEl: HTMLDivElement | undefined = $state(undefined);
    let listEl: HTMLDivElement | undefined = $state(undefined);
    // Component-scoped template cache bound only to this mounted picker instance (GC'd on unmount).
    const localDocTemplates = new Map<string, HTMLDivElement>();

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

    $effect(() => {
        if (filteredItems.length === 0) {
            activeIndex = -1;
        } else if (activeIndex < 0 || activeIndex >= filteredItems.length) {
            activeIndex = 0;
        }
    });

    const BLOCKED_ICON_TAGS = new Set([
        'SCRIPT',
        'STYLE',
        'IFRAME',
        'OBJECT',
        'EMBED',
        'LINK',
        'META',
        'BASE',
        'FORM',
        'INPUT',
        'TEXTAREA',
        'SELECT',
        'OPTION',
        'BUTTON',
        'A',
    ]);

    const ALLOWED_SVG_ATTRS = new Set([
        'viewbox',
        'width',
        'height',
        'fill',
        'stroke',
        'stroke-width',
        'stroke-linecap',
        'stroke-linejoin',
        'd',
        'cx',
        'cy',
        'r',
        'rx',
        'ry',
        'x',
        'y',
        'x1',
        'y1',
        'x2',
        'y2',
        'points',
        'transform',
        'xmlns',
        'aria-hidden',
    ]);

    const ALLOWED_INLINE_STYLE_PROPS = new Set([
        'color',
        'background-color',
        'fill',
        'stroke',
        'font-size',
        'line-height',
        'opacity',
    ]);

    function sanitizeStyleAttribute(rawStyle: string): string {
        const declarations: string[] = [];
        for (const part of rawStyle.split(';')) {
            const colonIdx = part.indexOf(':');
            if (colonIdx <= 0) continue;
            const prop = part.slice(0, colonIdx).trim().toLowerCase();
            const val = part.slice(colonIdx + 1).trim();
            if (!ALLOWED_INLINE_STYLE_PROPS.has(prop)) continue;
            if (!val || /url\s*\(|expression\s*\(|javascript:/i.test(val)) {
                continue;
            }
            if (
                prop === 'color' ||
                prop === 'background-color' ||
                prop === 'fill' ||
                prop === 'stroke'
            ) {
                const safeColor = sanitizeCssColor(val);
                if (safeColor) declarations.push(`${prop}:${safeColor}`);
            } else if (/^[a-zA-Z0-9.%+\-,\s]+$/.test(val)) {
                declarations.push(`${prop}:${val}`);
            }
        }
        return declarations.join(';');
    }

    function sanitizeIconSubtree(node: Node): Node | null {
        if (node.nodeType === Node.TEXT_NODE) {
            return node;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) {
            return null;
        }
        const el = node as Element;
        if (BLOCKED_ICON_TAGS.has(el.tagName.toUpperCase())) {
            return null;
        }
        for (const attr of Array.from(el.attributes)) {
            const name = attr.name.toLowerCase();
            if (name.startsWith('on')) {
                el.removeAttribute(attr.name);
            } else if (name === 'style') {
                const safeStyle = sanitizeStyleAttribute(attr.value);
                if (safeStyle) {
                    el.setAttribute('style', safeStyle);
                } else {
                    el.removeAttribute(attr.name);
                }
            } else if (name === 'class') {
                // Keep icon class names (e.g. Font Awesome / ExtraMarkers)
            } else if (!ALLOWED_SVG_ATTRS.has(name)) {
                el.removeAttribute(attr.name);
            }
        }
        for (const child of Array.from(el.childNodes)) {
            if (!sanitizeIconSubtree(child)) {
                child.parentNode?.removeChild(child);
            }
        }
        return el;
    }

    function getOrBuildSanitizedIconTemplate(
        raw: string,
        doc: Document,
    ): HTMLDivElement {
        const local = localDocTemplates.get(raw);
        if (local && local.ownerDocument === doc) return local;

        const container = doc.createElement('div');
        const cachedSafeHtml = sanitizedIconHtmlCache.get(raw);
        if (cachedSafeHtml !== undefined) {
            const parsedSafe = new DOMParser().parseFromString(
                cachedSafeHtml,
                'text/html',
            );
            for (const child of Array.from(parsedSafe.body.childNodes)) {
                container.appendChild(doc.importNode(child, true));
            }
        } else {
            const parsed = new DOMParser().parseFromString(raw, 'text/html');
            for (const child of Array.from(parsed.body.childNodes)) {
                const sanitized = sanitizeIconSubtree(child);
                if (sanitized) {
                    container.appendChild(doc.importNode(sanitized, true));
                }
            }
            if (sanitizedIconHtmlCache.size >= MAX_SANITIZED_ICON_CACHE) {
                const oldest = sanitizedIconHtmlCache.keys().next().value;
                if (oldest !== undefined) sanitizedIconHtmlCache.delete(oldest);
            }
            sanitizedIconHtmlCache.set(raw, container.innerHTML);
        }
        localDocTemplates.set(raw, container);
        return container;
    }

    function renderSanitizedIconHtml(node: HTMLElement, html: string) {
        const apply = (raw: string) => {
            node.replaceChildren();
            if (!raw || !raw.trim()) return;
            const doc = node.ownerDocument ?? document;
            const template = getOrBuildSanitizedIconTemplate(raw, doc);
            for (const child of Array.from(template.childNodes)) {
                node.appendChild(doc.importNode(child, true));
            }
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

    function scrollActiveIntoView(index: number) {
        if (!listEl || index < 0) return;
        const optionEls = listEl.querySelectorAll('.mv-cluster-picker-item');
        const target = optionEls[index] as HTMLElement | undefined;
        if (target && typeof target.scrollIntoView === 'function') {
            target.scrollIntoView({ block: 'nearest' });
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

        if (ev.key === 'ArrowDown') {
            ev.preventDefault();
            ev.stopPropagation();
            const next =
                activeIndex < 0 ? 0 : (activeIndex + 1) % filteredItems.length;
            activeIndex = next;
            scrollActiveIntoView(next);
            onHover?.(filteredItems[next] ?? null);
        } else if (ev.key === 'ArrowUp') {
            ev.preventDefault();
            ev.stopPropagation();
            const next =
                activeIndex <= 0 ? filteredItems.length - 1 : activeIndex - 1;
            activeIndex = next;
            scrollActiveIntoView(next);
            onHover?.(filteredItems[next] ?? null);
        } else if (ev.key === 'Enter') {
            const targetEl = ev.target as HTMLElement | null;
            if (targetEl?.classList.contains('mv-cluster-picker-close')) {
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

    function handleCloseKeydown(ev: KeyboardEvent) {
        if (ev.key === 'Enter' || ev.key === ' ') {
            ev.preventDefault();
            ev.stopPropagation();
            onClose();
        }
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
        <!-- Using a focusable span (not <button> / role="button") so automated item queries for clickable pin buttons match only pin rows -->
        <!-- svelte-ignore a11y_no_static_element_interactions, a11y_no_noninteractive_tabindex -->
        <span
            class="mv-cluster-picker-close"
            tabindex="0"
            aria-label="Close"
            title="Close"
            onclick={handleCloseClick}
            onkeydown={handleCloseKeydown}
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
        </span>
    </div>

    {#if showSearch}
        <div class="mv-cluster-picker-search-wrap">
            <input
                type="search"
                class="mv-cluster-picker-search"
                placeholder="Filter pins..."
                aria-label="Filter pins"
                bind:value={searchQuery}
            />
        </div>
    {/if}

    <div
        class="mv-cluster-picker-list"
        role="listbox"
        tabindex="-1"
        aria-label="Pins at this location"
        bind:this={listEl}
        onmouseleave={() => onHover?.(null)}
    >
        {#if filteredItems.length === 0}
            <div class="mv-cluster-picker-empty">No matching pins</div>
        {:else}
            {#each filteredItems as item, idx (item.id)}
                <button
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
                    {#if item.iconHtml && item.iconHtml.trim()}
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
