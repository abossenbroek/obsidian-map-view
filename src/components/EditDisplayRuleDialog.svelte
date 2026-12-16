<script lang="ts">
    import { untrack } from 'svelte';
    import { App, setIcon } from 'obsidian';
    import MapViewPlugin from '../main';
    import {
        type DisplayRule,
        type IconBadgeOptions,
        EMPTY_DISPLAY_RULE,
    } from '../settings';
    import { resolveRulePreviewIconOptions } from '../displayRulesCache';
    import { createIconElement, type IconOptions } from '../markerIcons';
    import { EMOJI_PIN_CATEGORIES } from '../icons/emojiPins';
    import { safeDeepClone } from '../utils';
    import ViewCollapsibleSection from './ViewCollapsibleSection.svelte';

    const SHAPE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
        { value: '', label: 'Default (inherit)' },
        { value: 'circle', label: 'Teardrop (Circle)' },
        { value: 'square', label: 'Square' },
        { value: 'star', label: 'Star' },
        { value: 'penta', label: 'Pentagon' },
        { value: 'simple-circle', label: 'Simple Circle' },
        { value: 'emoji-pin', label: 'Emoji Pin (Google Maps)' },
        { value: 'emoji', label: 'Floating Emoji' },
    ];

    let { close, displayRule, allRules, plugin, app, onSave, makePreview } =
        $props<{
            close: () => void;
            displayRule: DisplayRule;
            allRules: DisplayRule[];
            plugin: MapViewPlugin;
            app: App;
            onSave: (newRule: DisplayRule) => void;
            makePreview?: (rule: DisplayRule) => HTMLElement;
        }>();

    let ruleCopy: DisplayRule = $state(
        untrack(() => safeDeepClone(expandDisplayRule(displayRule))),
    );
    let allOk: boolean = $derived(sanityCheck(ruleCopy));
    let rulesCopyFormatted: string = $state('');
    let invalidJson: boolean = $state(false);
    let emojiPickerOpen: boolean = $state(false);
    let activeEmojiCategoryId: string = $state(EMOJI_PIN_CATEGORIES[0].id);
    let activeEmojiCategory = $derived(
        EMOJI_PIN_CATEGORIES.find((c) => c.id === activeEmojiCategoryId) ??
            EMOJI_PIN_CATEGORIES[0],
    );

    function selectEmoji(emoji: string) {
        ruleCopy.iconDetails.icon = emoji;
        const currentShape = (ruleCopy.iconDetails.shape ?? '')
            .trim()
            .toLowerCase();
        if (!currentShape) {
            ruleCopy.iconDetails.shape = 'emoji-pin';
        }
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

    function mountNode(
        node: HTMLElement,
        child: HTMLElement | null | undefined,
    ) {
        if (child) {
            node.replaceChildren(child);
        } else {
            node.empty();
        }
        return {
            update(next: HTMLElement | null | undefined) {
                if (next) {
                    node.replaceChildren(next);
                } else {
                    node.empty();
                }
            },
        };
    }

    $effect(() => {
        rulesCopyFormatted = JSON.stringify(ruleCopy, null, 2);
    });

    // Add default values to a display rule so it can be mapped to text fields without introducing empty shape overrides
    function expandDisplayRule(rule: DisplayRule) {
        const baseIcon = { ...(EMPTY_DISPLAY_RULE.iconDetails ?? {}) };
        delete baseIcon.shape;
        return {
            ...safeDeepClone(EMPTY_DISPLAY_RULE),
            ...rule,
            iconDetails: {
                ...baseIcon,
                ...(rule.iconDetails ?? {}),
            },
            pathOptions: {
                ...(EMPTY_DISPLAY_RULE.pathOptions ?? {}),
                ...(rule.pathOptions ?? {}),
            },
            badgeOptions: {
                ...(EMPTY_DISPLAY_RULE.badgeOptions ?? {}),
                ...(rule.badgeOptions ?? {}),
            },
        };
    }

    function shrinkDisplayRule(rule: DisplayRule) {
        const cleanedRule = safeDeepClone(rule);
        const iconDetails = cleanedRule.iconDetails as Record<string, unknown>;
        for (const key in iconDetails) {
            if (iconDetails[key] === '' || iconDetails[key] === null) {
                delete iconDetails[key];
            }
        }
        const pathOptions = cleanedRule.pathOptions as Record<string, unknown>;
        for (const key in pathOptions) {
            if (
                pathOptions[key] === '' ||
                pathOptions[key] === null ||
                pathOptions[key] === 0
            ) {
                delete pathOptions[key];
            }
        }
        const badgeOptions = cleanedRule.badgeOptions as Record<
            string,
            unknown
        >;
        for (const key in badgeOptions) {
            if (badgeOptions[key] === '' || badgeOptions[key] === null) {
                delete badgeOptions[key];
            }
        }
        return cleanedRule;
    }

    function sanityCheck(rule: DisplayRule) {
        let ok = true;
        // Check the user didn't ruin the preset rule
        if (displayRule.preset != rule.preset) ok = false;
        if (rule.preset && rule.query != '') ok = false;
        // Check no JSON errors
        if (invalidJson) ok = false;
        return ok;
    }

    function renderRulePreview(rule: DisplayRule): HTMLElement {
        if (makePreview) {
            return makePreview(rule);
        }
        const defaultRule = allRules.find(
            (r: DisplayRule) => r.preset === true,
        );
        const options: IconOptions = resolveRulePreviewIconOptions(
            defaultRule?.iconDetails,
            rule.iconDetails,
            Boolean(rule.preset),
        );
        const mergedBadge = Object.assign(
            {},
            defaultRule?.badgeOptions,
            rule.badgeOptions,
        );
        const host = document.createElement('div');
        return createIconElement(
            host,
            options,
            mergedBadge.badge ? [mergedBadge] : [],
            plugin.iconFactory,
        );
    }

    async function save() {
        const shrunkRule = shrinkDisplayRule(ruleCopy);
        onSave(shrunkRule);
        close();
    }
</script>

{#snippet fieldName(name: string, tooltip: string)}
    <span>
        {name}
        <span
            title={tooltip}
            style="width: 1.5em; height: 1.5em;"
            use:lucideIcon={'circle-help'}
        ></span>
    </span>
{/snippet}

<div class="map-element-rules-dialog">
    <div class="scrollable">
        <div class="section">
            <div class="setting-item-info">
                <div class="setting-item-name">Marker Icon Properties</div>
                <div class="setting-item-description">
                    See Font Awesome reference <a
                        href="https://fontawesome.com/search?ic=free">here</a
                    >
                    and emoji reference
                    <a href="https://emojipedia.org/">here</a>.
                </div>
            </div>
            <div class="rule-group">
                <div class="rule-input">
                    {@render fieldName(
                        'Icon',
                        'A FontAwesome/Lucide icon name or an emoji glyph',
                    )}
                    <div class="rule-icon-input-row">
                        <input
                            type="text"
                            bind:value={ruleCopy.iconDetails.icon}
                            class="rule-input"
                        />
                        <button
                            type="button"
                            class="mv-emoji-picker-toggle"
                            class:is-active={emojiPickerOpen}
                            aria-expanded={emojiPickerOpen}
                            onclick={() => (emojiPickerOpen = !emojiPickerOpen)}
                        >
                            {emojiPickerOpen ? 'Hide Emojis' : 'Emoji Picker'}
                        </button>
                    </div>
                </div>
                <div class="rule-input">
                    {@render fieldName(
                        'Marker Color',
                        "A hex color or one of the following: 'red', 'orange', 'green', 'blue', 'purple'",
                    )}
                    <input
                        type="text"
                        bind:value={ruleCopy.iconDetails.markerColor}
                        class="rule-input"
                    />
                </div>
                <div class="rule-input">
                    {@render fieldName(
                        'Icon Color',
                        'Any color name or a hex value',
                    )}
                    <input
                        type="text"
                        bind:value={ruleCopy.iconDetails.iconColor}
                        class="rule-input"
                    />
                </div>
                <div class="rule-input">
                    {@render fieldName(
                        'Shape',
                        'circle, square, star, penta, simple-circle, emoji-pin, or emoji',
                    )}
                    <select
                        class="dropdown rule-select"
                        value={ruleCopy.iconDetails.shape ?? ''}
                        onchange={(ev) => {
                            const nextShape = ev.currentTarget.value;
                            if (nextShape) {
                                ruleCopy.iconDetails.shape = nextShape;
                            } else {
                                delete ruleCopy.iconDetails.shape;
                            }
                        }}
                    >
                        {#each SHAPE_OPTIONS as opt (opt.value)}
                            <option value={opt.value}>{opt.label}</option>
                        {/each}
                        {#if ruleCopy.iconDetails.shape && !SHAPE_OPTIONS.some((opt) => opt.value === ruleCopy.iconDetails.shape)}
                            <option value={ruleCopy.iconDetails.shape}>
                                {ruleCopy.iconDetails.shape}
                            </option>
                        {/if}
                    </select>
                </div>
                <div class="rule-input">
                    {@render fieldName(
                        'Opacity',
                        'A value between 0 (fully transparent) and 1 (fully opaque)',
                    )}
                    <input
                        type="text"
                        bind:value={ruleCopy.iconDetails.opacity}
                        class="rule-input"
                    />
                </div>
            </div>
            {#if emojiPickerOpen}
                <div class="mv-rule-emoji-picker">
                    <div class="mv-rule-emoji-tabs" role="tablist">
                        {#each EMOJI_PIN_CATEGORIES as cat (cat.id)}
                            <button
                                type="button"
                                role="tab"
                                class="mv-rule-emoji-tab"
                                class:is-active={cat.id ===
                                    activeEmojiCategory.id}
                                aria-selected={cat.id ===
                                    activeEmojiCategory.id}
                                onclick={() => (activeEmojiCategoryId = cat.id)}
                            >
                                {cat.label}
                            </button>
                        {/each}
                        {#if ruleCopy.iconDetails.icon}
                            <button
                                type="button"
                                class="mv-rule-emoji-clear"
                                onclick={() => {
                                    ruleCopy.iconDetails.icon = '';
                                }}
                            >
                                Clear
                            </button>
                        {/if}
                    </div>
                    <div class="mv-rule-emoji-grid">
                        {#each activeEmojiCategory.emojis as emoji (emoji)}
                            <button
                                type="button"
                                class="mv-rule-emoji-btn"
                                class:is-active={ruleCopy.iconDetails.icon ===
                                    emoji}
                                aria-label={`Select emoji ${emoji}`}
                                aria-pressed={ruleCopy.iconDetails.icon ===
                                    emoji}
                                onclick={() => selectEmoji(emoji)}
                            >
                                {emoji}
                            </button>
                        {/each}
                    </div>
                </div>
            {/if}
        </div>

        {#if !displayRule.preset}
            <div class="section">
                <div class="setting-item-info">
                    <div class="setting-item-name">Marker Badge</div>
                    <div class="setting-item-description">
                        See documentation <a
                            href="https://esm7.github.io/obsidian-map-view/display-rules#marker-badges"
                            >here</a
                        >.
                    </div>
                </div>
                <div class="rule-group">
                    <div class="rule-input">
                        {@render fieldName(
                            'Symbol',
                            'An emoji or up to 2 characters',
                        )}
                        <input
                            type="text"
                            bind:value={ruleCopy.badgeOptions.badge}
                            class="rule-input"
                        />
                    </div>
                    <div class="rule-input">
                        {@render fieldName(
                            'Text Color',
                            'Any color name or a hex value',
                        )}
                        <input
                            type="text"
                            bind:value={ruleCopy.badgeOptions.textColor}
                            class="rule-input"
                        />
                    </div>
                    <div class="rule-input">
                        {@render fieldName(
                            'Background color',
                            'Any color name or a hex value',
                        )}
                        <input
                            type="text"
                            bind:value={ruleCopy.badgeOptions.backColor}
                            class="rule-input"
                        />
                    </div>
                    <div class="rule-input">
                        {@render fieldName(
                            'Border',
                            "A CSS 'border' value, e.g. '1px solid black'",
                        )}
                        <input
                            type="text"
                            bind:value={ruleCopy.badgeOptions.border}
                            class="rule-input"
                        />
                    </div>
                </div>
            </div>
        {/if}

        <div class="section">
            <div class="setting-item-info">
                <div class="setting-item-name">Path Properties</div>
                <div class="setting-item-description">
                    See documentation <a
                        href="https://esm7.github.io/obsidian-map-view/display-rules#path-properties"
                        >here</a
                    >.
                </div>
            </div>
            <div class="rule-group">
                <div class="rule-input">
                    {@render fieldName(
                        'Color',
                        'Any color name or a hex value',
                    )}
                    <input
                        type="text"
                        bind:value={ruleCopy.pathOptions.color}
                        class="rule-input"
                    />
                </div>
                <div class="rule-input">
                    {@render fieldName('Weight', 'Line weight in pixels')}
                    <input
                        type="number"
                        bind:value={ruleCopy.pathOptions.weight}
                        class="rule-input"
                    />
                </div>
                <div class="rule-input">
                    {@render fieldName('Opacity', 'Between 0 to 1')}
                    <input
                        type="number"
                        bind:value={ruleCopy.pathOptions.opacity}
                        placeholder="Opacity"
                        class="rule-input"
                    />
                </div>
                <!-- TODO make this a toggle class -->
                <!--            <div class="rule-input"> -->
                <!--                {@render fieldName('Fill', 'true or false')} -->
                <!-- <div -->
                <!-- 	class="checkbox-container" -->
                <!-- 	onclick={() => { -->
                <!-- 		ruleCopy.pathOptions.fill = !ruleCopy.pathOptions.fill; -->
                <!-- 	}} -->
                <!-- > -->
                <!-- 	<input -->
                <!-- 		type="checkbox" -->
                <!-- 		checked={ruleCopy.pathOptions.fill} -->
                <!-- 		id="rule-path-fill" -->
                <!-- 	/> -->
                <!-- </div> -->
                <!-- <label class="rule-path-fill-label" for="rule-path-fill" -->
                <!-- 	>Filled</label -->
                <!-- > -->
                <!--            </div> -->
            </div>
        </div>

        <div
            class="section icon-preview"
            use:mountNode={renderRulePreview(ruleCopy)}
        ></div>

        <div class="section">
            <ViewCollapsibleSection headerText="Advanced">
                <p>
                    Edit the rule directly as JSON to configure advanced icon,
                    corner badge, and vector path properties directly.
                </p>
                <textarea
                    class="json-editor"
                    class:json-error={invalidJson}
                    bind:value={rulesCopyFormatted}
                    oninput={(e) => {
                        try {
                            const parsed = JSON.parse(e.currentTarget.value);
                            ruleCopy = parsed;
                            invalidJson = false;
                        } catch (error) {
                            invalidJson = true;
                        }
                    }}
                    rows="10"
                    style="width: 100%; font-family: monospace;"></textarea>
            </ViewCollapsibleSection>
        </div>
    </div>

    <div class="modal-button-container">
        {#if !allOk}
            <div
                class="warning-sign"
                title="One or more rules are malformed or contain and illegal query."
                use:lucideIcon={'circle-alert'}
            ></div>
        {/if}
        <button class="mod-warning" onclick={close}>Cancel</button>
        <button class="mod-cta" onclick={save} disabled={!allOk}
            >Save & Close</button
        >
    </div>
</div>

<style>
    /* This is a patch after for some reason I was unable to make just the 'scroller' div scrollable and the buttons fixed. */
    :global(.modal.mod-settings .modal-content:has(.map-element-rules-dialog)) {
        overflow-y: auto;
    }

    .map-element-rules-dialog {
        gap: 10px;
        display: flex;
        flex-direction: column;
        height: 100%;
        max-height: var(--dialog-max-height);
    }

    .scrollable {
        flex: 1;
    }

    .setting-item-name {
        font-weight: bold;
    }

    .setting-item-description {
        padding-bottom: 5px;
    }

    .section {
        padding-bottom: 20px;
        padding-right: 5px;
        padding-inline-start: var(--size-4-4);
        padding-inline-end: var(--size-4-4);
    }

    .rule-group {
        display: grid;
        grid-template-columns: 1fr 1fr;
        grid-template-rows: auto auto;
        gap: 8px;
    }

    .rule-input {
        min-width: 30px;
        width: 100%;
        margin: 0;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        gap: 4px;
    }

    .rule-input span {
        font-size: 0.8em;
        opacity: 0.8;
        vertical-align: middle;
    }

    .rule-input input {
        width: 100%;
    }

    .icon-preview {
        position: relative;
        display: flex;
        align-items: center;
        justify-content: center;
        flex-shrink: 0;
        min-width: 24px;
        min-height: 24px;
        margin: 0 5px 0 5px;
    }

    .json-error {
        border-color: red;
    }

    .warning-sign {
        color: var(--text-error);
        display: flex;
        align-items: center;
        justify-content: center;
        margin-inline-end: 0;
    }

    :global(.icon-preview .mv-pin-preview) {
        margin: 0;
        position: relative;
    }

    .rule-icon-input-row {
        display: flex;
        align-items: center;
        gap: 6px;
    }

    .rule-select {
        width: 100%;
    }

    .mv-emoji-picker-toggle {
        flex: 0 0 auto;
        font-size: 11px;
        padding: 4px 8px;
        cursor: pointer;
    }

    .mv-emoji-picker-toggle.is-active {
        background: var(--interactive-accent);
        color: var(--text-on-accent);
    }

    .mv-rule-emoji-picker {
        margin-top: 10px;
        padding: 8px;
        border: 1px solid var(--background-modifier-border);
        border-radius: var(--radius-s);
        background: var(--background-secondary);
        display: flex;
        flex-direction: column;
        gap: 8px;
    }

    .mv-rule-emoji-tabs {
        display: flex;
        flex-wrap: wrap;
        gap: 4px;
        align-items: center;
    }

    .mv-rule-emoji-tab,
    .mv-rule-emoji-clear {
        font-size: 11px;
        padding: 3px 8px;
        border-radius: 999px;
        cursor: pointer;
    }

    .mv-rule-emoji-tab.is-active {
        background: var(--interactive-accent);
        color: var(--text-on-accent);
        font-weight: 600;
    }

    .mv-rule-emoji-clear {
        margin-left: auto;
        color: var(--text-muted);
    }

    .mv-rule-emoji-grid {
        display: grid;
        grid-template-columns: repeat(auto-fill, minmax(34px, 1fr));
        gap: 4px;
    }

    .mv-rule-emoji-btn {
        display: inline-flex;
        align-items: center;
        justify-content: center;
        height: 32px;
        padding: 0;
        font-size: 17px;
        line-height: 1;
        border-radius: var(--radius-s);
        border: 1px solid transparent;
        background: var(--background-primary);
        cursor: pointer;
    }

    .mv-rule-emoji-btn:hover {
        border-color: var(--interactive-accent);
    }

    .mv-rule-emoji-btn.is-active {
        border-color: var(--interactive-accent);
        background: var(--background-modifier-hover);
        box-shadow: 0 0 0 1px var(--interactive-accent);
    }
</style>
