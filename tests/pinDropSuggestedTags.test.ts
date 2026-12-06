import { describe, expect, it, vi } from 'vitest';

vi.mock('src/noteSelectDialog', () => ({
    NoteSelectDialog: class {},
}));
vi.mock('src/components/PinDropSheet.svelte', () => ({
    default: {},
}));

import {
    buildSuggestedTags,
    extractTagsFromDisplayRules,
} from 'src/pinDropController';
import type { DisplayRule } from 'src/settings';

describe('PinDrop quick-tag suggestion priority (zero unrelated vault tag leakage)', () => {
    it('enforces exact 5-tier priority order: active -> configured -> contextual -> displayRules -> defaults', () => {
        const displayRules: DisplayRule[] = [
            { query: '', preset: true },
            { query: 'tag:#trip AND path:"Field"', preset: false },
            { query: 'tag:#wildcard* OR tag:#coal-seam', preset: false },
        ];

        const tags = buildSuggestedTags({
            activeTags: ['#active-pin'],
            configuredQuickTags: ['#secunda', '#vaal-leak'],
            contextualPinTags: ['#balfour-road', '#secunda'],
            displayRules,
            maxSuggestions: 8,
        });

        expect(tags).toEqual([
            '#active-pin',
            '#secunda',
            '#vaal-leak',
            '#balfour-road',
            '#trip',
            '#coal-seam',
            '#vantage',
            '#road',
        ]);
    });

    it('deduplicates tags case-insensitively and normalizes missing # prefixes', () => {
        const tags = buildSuggestedTags({
            activeTags: ['Secunda'],
            configuredQuickTags: ['#secunda', 'Vaal-Leak'],
            contextualPinTags: ['#VAAL-LEAK', '#vantage'],
            maxSuggestions: 6,
        });

        expect(tags[0]).toBe('#Secunda');
        expect(tags[1]).toBe('#Vaal-Leak');
        expect(tags[2]).toBe('#vantage');
        expect(tags.filter((t) => t.toLowerCase() === '#secunda')).toHaveLength(
            1,
        );
    });

    it('extracts concrete #tags from display rules while skipping wildcard patterns', () => {
        const rules: DisplayRule[] = [
            { query: '', preset: true },
            { query: 'tag:#monitoring-station', preset: false },
            { query: 'tag:#plume* AND tag:#highveld', preset: false },
        ];

        expect(extractTagsFromDisplayRules(rules)).toEqual([
            '#monitoring-station',
            '#highveld',
        ]);
    });

    it('never truncates active pin tags even when active tags exceed maxSuggestions or 48 chars', () => {
        const veryLongTag =
            '#very-long-active-pin-tag-that-exceeds-forty-eight-characters-easily';
        const tags = buildSuggestedTags({
            activeTags: [veryLongTag, '#a', '#b', '#c', '#d'],
            configuredQuickTags: ['#e'],
            maxSuggestions: 3,
        });
        expect(tags).toEqual([veryLongTag, '#a', '#b', '#c', '#d']);
    });

    it('falls back cleanly to DEFAULT_QUICK_TAGS when no configured, contextual, or rule tags exist', () => {
        const tags = buildSuggestedTags({
            activeTags: [],
            configuredQuickTags: [],
            contextualPinTags: [],
            displayRules: [],
        });
        expect(tags).toEqual(['#vantage', '#road', '#plume', '#stop']);
    });
});
