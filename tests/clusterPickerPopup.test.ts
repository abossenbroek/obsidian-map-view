import { flushSync, mount, unmount } from 'svelte';
import { describe, expect, it, vi } from 'vitest';

import type { ClusterPickerItem } from 'src/cartography/clusterPickerTypes';
import ClusterPickerPopup from 'src/components/ClusterPickerPopup.svelte';

function makePickerItem(
    id: string,
    title: string,
    iconHtml?: string,
    iconDataUrl?: string | null,
): ClusterPickerItem {
    return {
        id,
        markerId: id,
        title,
        subtitle: `Sub ${id}`,
        tags: [`#tag-${id}`],
        iconHtml,
        iconDataUrl,
        color: '#2563eb',
        geoLayer: {} as ClusterPickerItem['geoLayer'],
    };
}

describe('ClusterPickerPopup security (mXSS allowlist) and accessibility', () => {
    it('strips mXSS / rawtext / foreign-content payloads on BOTH cold parse and cache hit', () => {
        const mxssPayloads = [
            '<math><mtext><table><mglyph><noembed><img src=x onerror=alert(1)></noembed></mglyph></table></mtext></math><span class="safe-a">A</span>',
            '<xmp><img src=x onerror=alert(2)></xmp><span class="safe-b">B</span>',
            '<template><script>alert(3)</script><img src=x onerror=alert(4)></template><span class="safe-c">C</span>',
            '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><foreignObject><body onload="alert(5)"></body></foreignObject><animate onbegin="alert(6)" /><use href="javascript:alert(7)" /><path d="M0 0 L10 10" fill="#2563eb" /></svg>',
        ];

        const assertSanitized = (host: HTMLElement) => {
            expect(
                host.querySelector(
                    'math, mtext, mglyph, noembed, xmp, template, script, style, img, foreignObject, animate, use',
                ),
            ).toBeNull();
            const icons = host.querySelectorAll('.mv-cluster-picker-icon');
            expect(icons).toHaveLength(mxssPayloads.length);
            expect(host.querySelector('.safe-a')?.textContent).toBe('A');
            expect(host.querySelector('.safe-b')?.textContent).toBe('B');
            expect(host.querySelector('.safe-c')?.textContent).toBe('C');
            const path = host.querySelector('.mv-cluster-picker-icon svg path');
            expect(path).not.toBeNull();
            expect(path?.getAttribute('d')).toBe('M0 0 L10 10');
            expect(path?.getAttribute('fill')).toBe('#2563eb');
            // Verify zero inline event handlers survived anywhere inside icon containers
            for (const iconEl of Array.from(icons)) {
                for (const desc of Array.from(iconEl.querySelectorAll('*'))) {
                    for (const attr of Array.from(desc.attributes)) {
                        expect(attr.name.toLowerCase().startsWith('on')).toBe(
                            false,
                        );
                    }
                }
            }
        };

        const items = mxssPayloads.map((html, idx) =>
            makePickerItem(`mxss-${idx}`, `Pin ${idx}`, html),
        );

        // Pass 1: Cold parse (populates sanitized DocumentFragment LRU cache)
        const hostCold = document.createElement('div');
        document.body.appendChild(hostCold);
        const compCold = mount(ClusterPickerPopup, {
            target: hostCold,
            props: { items, onSelect: vi.fn(), onClose: vi.fn() },
        });
        flushSync();
        try {
            assertSanitized(hostCold);
        } finally {
            void unmount(compCold);
            hostCold.remove();
        }

        // Pass 2: Cache hit (clones cached DocumentFragment without HTML re-parsing)
        const hostWarm = document.createElement('div');
        document.body.appendChild(hostWarm);
        const compWarm = mount(ClusterPickerPopup, {
            target: hostWarm,
            props: { items, onSelect: vi.fn(), onClose: vi.fn() },
        });
        flushSync();
        try {
            assertSanitized(hostWarm);
        } finally {
            void unmount(compWarm);
            hostWarm.remove();
        }
    });

    it('renders a semantic <button type="button"> close control and syncs Arrow/Space/Enter focus cleanly', () => {
        const items = [
            makePickerItem('p0', 'Alpha'),
            makePickerItem('p1', 'Beta'),
            makePickerItem('p2', 'Gamma'),
        ];
        const onSelect = vi.fn();
        const onHover = vi.fn();
        const onClose = vi.fn();

        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ClusterPickerPopup, {
            target: host,
            props: { items, onSelect, onHover, onClose },
        });
        flushSync();

        try {
            const closeBtn = host.querySelector('.mv-cluster-picker-close');
            expect(closeBtn).not.toBeNull();
            expect(closeBtn?.tagName).toBe('BUTTON');
            expect(closeBtn?.getAttribute('type')).toBe('button');
            expect(closeBtn?.getAttribute('aria-label')).toBe('Close');

            const dialog = host.querySelector(
                '.mv-cluster-picker',
            ) as HTMLElement;
            const listbox = host.querySelector(
                '.mv-cluster-picker-list',
            ) as HTMLElement;
            const optionBtns = Array.from(
                host.querySelectorAll('.mv-cluster-picker-item'),
            ) as HTMLButtonElement[];
            expect(optionBtns).toHaveLength(3);

            // Navigate down to index 1 ("Beta")
            dialog.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowDown',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            flushSync();

            expect(listbox.getAttribute('aria-activedescendant')).toBe(
                optionBtns[1].id,
            );
            expect(document.activeElement).toBe(optionBtns[1]);
            expect(optionBtns[1].getAttribute('aria-selected')).toBe('true');

            // Press Space on the active item -> must select Beta ("p1") once (no focus/activeIndex mismatch)
            optionBtns[1].dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: ' ',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(onSelect).toHaveBeenCalledTimes(1);
            expect(onSelect.mock.calls[0][0].id).toBe('p1');

            // Navigate down again to index 2 ("Gamma") and press Enter
            optionBtns[1].dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowDown',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            flushSync();
            expect(document.activeElement).toBe(optionBtns[2]);

            optionBtns[2].dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Enter',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(onSelect).toHaveBeenCalledTimes(2);
            expect(onSelect.mock.calls[1][0].id).toBe('p2');

            // Clicking semantic close button calls onClose
            (closeBtn as HTMLButtonElement).click();
            expect(onClose).toHaveBeenCalledTimes(1);
        } finally {
            void unmount(comp);
            host.remove();
        }
    });

    it('keeps focus in search input during ArrowDown/Space while Enter selects active filtered option', () => {
        const items = Array.from({ length: 10 }, (_, idx) =>
            makePickerItem(`pin-${idx}`, `Site ${idx}`),
        );
        const onSelect = vi.fn();
        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ClusterPickerPopup, {
            target: host,
            props: { items, onSelect, onClose: vi.fn() },
        });
        flushSync();

        try {
            const searchInput = host.querySelector(
                '.mv-cluster-picker-search',
            ) as HTMLInputElement;
            expect(searchInput).not.toBeNull();
            searchInput.focus();

            // Space inside search input must NOT trigger item selection
            searchInput.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: ' ',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(onSelect).not.toHaveBeenCalled();

            // ArrowDown advances aria-activedescendant while preserving search input focus
            searchInput.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'ArrowDown',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            flushSync();
            expect(document.activeElement).toBe(searchInput);
            const optionBtns = Array.from(
                host.querySelectorAll('.mv-cluster-picker-item'),
            ) as HTMLButtonElement[];
            expect(searchInput.getAttribute('aria-activedescendant')).toBe(
                optionBtns[1].id,
            );

            // Enter inside search input selects activeIndex (pin-1)
            searchInput.dispatchEvent(
                new KeyboardEvent('keydown', {
                    key: 'Enter',
                    bubbles: true,
                    cancelable: true,
                }),
            );
            expect(onSelect).toHaveBeenCalledTimes(1);
            expect(onSelect.mock.calls[0][0].id).toBe('pin-1');
        } finally {
            void unmount(comp);
            host.remove();
        }
    });

    it('renders valid PNG iconDataUrl via <img> and rejects non-PNG/hostile iconDataUrl prefixes', () => {
        const validPng =
            'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
        const items = [
            makePickerItem('png-ok', 'Valid PNG', undefined, validPng),
            makePickerItem(
                'svg-bad',
                'Blocked SVG Data URL',
                undefined,
                'data:image/svg+xml;base64,PHN2ZyBvbmxvYWQ9YWxlcnQoMSk+PC9zdmc+',
            ),
            makePickerItem(
                'js-bad',
                'Blocked JS URI',
                undefined,
                'javascript:alert(1)',
            ),
            makePickerItem(
                'https-bad',
                'Blocked Remote URL',
                undefined,
                'https://evil.example/pin.png',
            ),
        ];

        const host = document.createElement('div');
        document.body.appendChild(host);
        const comp = mount(ClusterPickerPopup, {
            target: host,
            props: { items, onSelect: vi.fn(), onClose: vi.fn() },
        });
        flushSync();

        try {
            const imgs = host.querySelectorAll('.mv-cluster-picker-icon-img');
            expect(imgs).toHaveLength(1);
            expect(imgs[0].getAttribute('src')).toBe(validPng);
            expect(imgs[0].getAttribute('alt')).toBe('');

            // All 3 hostile URLs fell back safely to color swatches (zero extra <img> elements)
            expect(host.querySelectorAll('img')).toHaveLength(1);
            const swatches = host.querySelectorAll('.mv-cluster-picker-swatch');
            expect(swatches).toHaveLength(3);
        } finally {
            void unmount(comp);
            host.remove();
        }
    });
});
