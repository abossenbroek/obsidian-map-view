/**
 * @module displayRulesCache
 * Pre-compiles user-configured Map View display rules into parsed `Query` instances and
 * evaluates them in cascade order to compute effective marker icons, GeoJSON path options,
 * and corner badges for any `BaseGeoLayer`.
 */

import { App } from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import type { MarkerIconOptions } from 'src/consts';
import type { VectorPathStyle } from 'src/geo/pathStyle';
import { Query } from 'src/query';
import {
    type DisplayRule,
    type IconBadgeOptions,
    type IconDetails,
} from 'src/settings';

/** Evaluation provenance metadata produced by {@link DisplayRulesCache.runOnWithMeta}. */
export interface DisplayRulesRunMeta {
    /** `true` when at least one matched non-preset display rule explicitly sets `iconDetails.icon`. */
    hasMatchedIconRule: boolean;
    /** `true` when at least one matched non-preset display rule explicitly sets `iconDetails.markerColor`. */
    hasMatchedColorRule: boolean;
    /** Shallow icon options from the baseline `preset: true` default rule. */
    defaultIconDetails: MarkerIconOptions;
}

/**
 * Resolve preview `MarkerIconOptions` for a single display rule by merging non-empty
 * overrides onto `defaultIconDetails` and stripping inherited/preset `markerColor` on
 * `'emoji'` (ringless) and `'emoji-pin'` (Google-Maps red) rules unless a non-preset
 * rule explicitly defines `markerColor`, matching the live WebGL map 1:1.
 * @param defaultIconDetails Icon options from the baseline `preset: true` default rule.
 * @param ruleIconDetails Icon options declared on the previewed rule.
 * @param isPreset Whether the previewed rule itself is the baseline `preset: true` rule.
 * @returns Effective `MarkerIconOptions` ready for `createIconElement`.
 */
export function resolveRulePreviewIconOptions(
    defaultIconDetails: MarkerIconOptions | IconDetails | undefined,
    ruleIconDetails: MarkerIconOptions | IconDetails | undefined,
    isPreset = false,
): MarkerIconOptions {
    const cleanedRuleIcon: Record<string, unknown> = {};
    if (ruleIconDetails) {
        for (const [key, value] of Object.entries(ruleIconDetails)) {
            if (value !== '' && value !== null && value !== undefined) {
                cleanedRuleIcon[key] = value;
            }
        }
    }
    const merged: MarkerIconOptions = Object.assign(
        {},
        defaultIconDetails,
        cleanedRuleIcon as MarkerIconOptions,
    );
    const shapeLower =
        typeof merged.shape === 'string'
            ? merged.shape.trim().toLowerCase()
            : '';
    const hasExplicitRuleColor =
        !isPreset &&
        typeof cleanedRuleIcon.markerColor === 'string' &&
        cleanedRuleIcon.markerColor.trim().length > 0;
    if (
        (shapeLower === 'emoji' || shapeLower === 'emoji-pin') &&
        !hasExplicitRuleColor
    ) {
        delete merged.markerColor;
    }
    return merged;
}

/**
 * Cache of compiled `Query` objects paired one-to-one with plugin `DisplayRule` definitions.
 * Pre-parsing avoids re-running the boolean query parser for every layer during map refreshes.
 */
export class DisplayRulesCache {
    private displayRuleQueries: Query[] = [];
    private displayRules: DisplayRule[] = [];
    private defaultRule: DisplayRule | undefined = undefined;
    private app: App;

    /**
     * Create an empty `DisplayRulesCache` bound to an Obsidian `App` instance.
     * @param app Obsidian `App` instance passed to compiled `Query` evaluators.
     */
    constructor(app: App) {
        this.app = app;
    }

    /**
     * Compile every rule's query string and replace the cached rule list.
     * Preserves a strict 1:1 index correspondence between `displayRules` and compiled `Query` objects.
     * @param displayRules Ordered display rules from plugin settings (expected to include one `preset: true` default rule).
     * @throws If `Query` fails to parse a rule's query expression.
     */
    public build(displayRules: DisplayRule[]) {
        this.displayRuleQueries = [];
        for (const rule of displayRules) {
            const query = new Query(this.app, rule.query);
            this.displayRuleQueries.push(query);
        }
        this.displayRules = displayRules;
        this.defaultRule = displayRules.find((rule) => rule.preset == true);
    }

    /**
     * Clone the baseline icon and path options from the `preset: true` default display rule
     * and initialize an empty badge list.
     * @returns A tuple `[iconDetails, pathOptions, badgeOptions]` starting with an empty badge array.
     */
    public getDefaults(): [
        MarkerIconOptions,
        VectorPathStyle,
        IconBadgeOptions[],
    ] {
        const defaultRule =
            this.defaultRule ??
            this.displayRules.find((rule) => rule.preset == true);
        const iconDetails: MarkerIconOptions = Object.assign(
            {},
            defaultRule?.iconDetails as MarkerIconOptions | undefined,
        );
        const pathOptions: VectorPathStyle = Object.assign(
            {},
            defaultRule?.pathOptions,
        );
        const badgeOptions: IconBadgeOptions[] = [];
        return [iconDetails, pathOptions, badgeOptions];
    }

    /**
     * Evaluate all non-preset display rules in order against a geographic layer.
     *
     * Starting from {@link getDefaults}, each matching rule shallow-merges its `iconDetails`
     * and `pathOptions` (so later rules override earlier fields) and appends its `badgeOptions`
     * to the badge list.
     * @param layer The geographic layer to match against the compiled display rules.
     * @returns A tuple `[iconDetails, pathOptions, badgeOptions]` containing the accumulated styling.
     * @throws When internal rule and compiled query arrays have mismatched lengths, or when a rule query encounters an unsupported clause/operator.
     */
    public runOn(
        layer: BaseGeoLayer,
    ): [MarkerIconOptions, VectorPathStyle, IconBadgeOptions[]] {
        const [iconDetails, pathOptions, badgeOptions] =
            this.runOnWithMeta(layer);
        return [iconDetails, pathOptions, badgeOptions];
    }

    /**
     * Evaluate all non-preset display rules in order against a geographic layer and return
     * provenance metadata recording whether matched rules explicitly set an icon or marker color.
     * @param layer The geographic layer to match against the compiled display rules.
     * @returns A tuple `[iconDetails, pathOptions, badgeOptions, meta]`.
     * @throws When internal rule and compiled query arrays have mismatched lengths, or when a rule query encounters an unsupported clause/operator.
     */
    public runOnWithMeta(
        layer: BaseGeoLayer,
    ): [
        MarkerIconOptions,
        VectorPathStyle,
        IconBadgeOptions[],
        DisplayRulesRunMeta,
    ] {
        const defaultRule =
            this.defaultRule ??
            this.displayRules.find((rule) => rule.preset == true);
        const defaultIconDetails = (defaultRule?.iconDetails ??
            {}) as MarkerIconOptions;
        const [iconDetails, pathOptions, badgeOptions] = this.getDefaults();
        if (this.displayRuleQueries.length != this.displayRules.length)
            throw new Error(
                `Display rules cache is garbled, ${this.displayRuleQueries.length} vs ${this.displayRules.length} rules`,
            );
        let hasMatchedIconRule = false;
        let hasMatchedColorRule = false;
        for (let i = 0; i < this.displayRules.length; i++) {
            const rule = this.displayRules[i];
            // Test & apply the rules one by one, except the preset one, which is always first
            if (!rule.preset) {
                const query = this.displayRuleQueries[i];
                if (query.testLayer(layer)) {
                    if (rule.iconDetails) {
                        const ruleIcon = rule.iconDetails as MarkerIconOptions;
                        if (
                            typeof ruleIcon.icon === 'string' &&
                            ruleIcon.icon.trim().length > 0
                        ) {
                            hasMatchedIconRule = true;
                        }
                        if (
                            typeof ruleIcon.markerColor === 'string' &&
                            ruleIcon.markerColor.trim().length > 0
                        ) {
                            hasMatchedColorRule = true;
                        }
                        Object.assign(iconDetails, ruleIcon);
                    }
                    if (rule.pathOptions) {
                        Object.assign(pathOptions, rule.pathOptions);
                    }
                    // Possible future improvement: allow adding up properties of badges like in icons and paths.
                    if (rule.badgeOptions) badgeOptions.push(rule.badgeOptions);
                }
            }
        }
        return [
            iconDetails,
            pathOptions,
            badgeOptions,
            {
                hasMatchedIconRule,
                hasMatchedColorRule,
                defaultIconDetails,
            },
        ];
    }
}
