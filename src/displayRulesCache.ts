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
import { type DisplayRule, type IconBadgeOptions } from 'src/settings';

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
            defaultRule.iconDetails as MarkerIconOptions,
        );
        const pathOptions: VectorPathStyle = Object.assign(
            {},
            defaultRule.pathOptions,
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
        const [iconDetails, pathOptions, badgeOptions] = this.getDefaults();
        if (this.displayRuleQueries.length != this.displayRules.length)
            throw new Error(
                `Display rules cache is garbled, ${this.displayRuleQueries.length} vs ${this.displayRules.length} rules`,
            );
        for (let i = 0; i < this.displayRules.length; i++) {
            const rule = this.displayRules[i];
            // Test & apply the rules one by one, except the preset one, which is always first
            if (!rule.preset) {
                const query = this.displayRuleQueries[i];
                if (query.testLayer(layer)) {
                    if (rule.iconDetails) {
                        Object.assign(
                            iconDetails,
                            rule.iconDetails as MarkerIconOptions,
                        );
                    }
                    if (rule.pathOptions) {
                        Object.assign(pathOptions, rule.pathOptions);
                    }
                    // Possible future improvement: allow adding up properties of badges like in icons and paths.
                    if (rule.badgeOptions) badgeOptions.push(rule.badgeOptions);
                }
            }
        }
        return [iconDetails, pathOptions, badgeOptions];
    }
}
