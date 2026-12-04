/**
 * @module query
 * Boolean filter query compiler and evaluator (`boon-js` RPN) used for both map view filtering
 * and display-rule matching. Supports `tag:`, `name:`, `path:`, `heading:`, `linkedto:`,
 * `linkedfrom:`, `distancefrom:`, `lines:`, and `[property:value]` frontmatter predicates
 * combined with `AND`, `OR`, and `NOT` operators.
 */

import * as parser from 'boon-js';
import * as leaflet from 'leaflet';
import { App } from 'obsidian';
import { BaseGeoLayer } from 'src/baseGeoLayer';
import { isLayerLinkedFrom } from 'src/fileMarker';
import { checkTagPatternMatch } from 'src/markerIcons';
import * as regex from 'src/regex';

/**
 * Legacy AST node structure representing a boolean query tree.
 */
export class QueryNode {
    /** Node role in the boolean expression tree. */
    public nodeType: 'leaf' | 'and' | 'or' | 'not';
    /** Predicate operator when `nodeType === 'leaf'`. */
    public leafOperator: 'tag' | 'path';
    /** Raw operand value when `nodeType === 'leaf'`. */
    public leafContent: string;
    /** Left operand subtree for unary (`not`) or binary (`and`/`or`) nodes. */
    public leftChild: QueryNode;
    /** Right operand subtree for binary (`and`/`or`) nodes. */
    public rightChild: QueryNode;
}

/**
 * Compiled boolean query evaluated against `BaseGeoLayer` instances.
 *
 * Preprocesses Map View clause syntax into quoted `boon-js` identifiers and stores the resulting
 * postfix (RPN) token stream for repeated, allocation-light evaluation via {@link testLayer}.
 */
export class Query {
    private queryRpn: parser.PostfixExpression = null;
    private queryEmpty = false;
    private app: App;

    /**
     * Compile a Map View query string into a postfix (RPN) boolean expression.
     * An empty or falsy `queryString` produces a match-all query.
     * @param app Obsidian `App` instance used during evaluation for metadata and link lookups.
     * @param queryString Raw Map View query expression (e.g. `tag:#trip AND path:"Europe"`).
     * @throws When `boon-js` rejects malformed boolean syntax or unbalanced parentheses/quotes.
     */
    constructor(app: App, queryString: string) {
        this.app = app;
        if (queryString?.length > 0) {
            this.queryRpn = parser.parse(
                this.preprocessQueryString(queryString),
            );
        } else this.queryEmpty = true;
    }

    /**
     * Normalize Map View query clauses into quoted `boon-js` identifiers prior to parsing.
     *
     * Single-pass quoted-clause protection invariant: quoted clauses (`heading:`, `path:`,
     * `linkedto:`, `linkedfrom:`, `name:`) are stashed into `@@MVQ_CLAUSE_N@@` placeholders
     * *before* running bare `tag:` / `distancefrom:` / property rewrites, then restored once at
     * the end. This prevents inner substrings such as `heading:"Stops tag:#foo"` from being
     * rewritten into broken nested quotes.
     * @param queryString Raw user query string.
     * @returns Rewritten boolean expression ready for `boon-js` `parser.parse`.
     */
    private preprocessQueryString(queryString: string) {
        // Protect quoted query clauses first so e.g. `heading:"Stops tag:#foo"` is not
        // rewritten by the bare `tag:` replacement into nested quotes.
        const placeholders: string[] = [];
        const stash = (replacement: string) => {
            const idx = placeholders.length;
            placeholders.push(replacement);
            return `@@MVQ_CLAUSE_${idx}@@`;
        };
        const protectedString = queryString
            .replace(regex.HEADING_QUERY_WITH_HEADER, (_m, val: string) =>
                stash(`"heading:${val}"`),
            )
            .replace(regex.PATH_QUERY_WITH_HEADER, (_m, val: string) =>
                stash(`"path:${val}"`),
            )
            .replace(regex.LINKEDTO_QUERY_WITH_HEADER, (_m, val: string) =>
                stash(`"linkedto:${val}"`),
            )
            .replace(regex.LINKEDFROM_QUERY_WITH_HEADER, (_m, val: string) =>
                stash(`"linkedfrom:${val}"`),
            )
            .replace(regex.NAME_QUERY_WITH_HEADER, (_m, val: string) =>
                stash(`"name:${val}"`),
            )
            .replace(regex.TAG_NAME_WITH_HEADER_AND_WILDCARD, '"tag:$1"')
            .replace(regex.DISTANCEFROM_QUERY_WITH_HEADER, '"distancefrom:$1"')
            .replace(/^\[(")(.+?)\1:/, "['$2':")
            .replace(/:(")(.+)?\1\]/, ":'$2']");
        return protectedString.replace(
            /@@MVQ_CLAUSE_(\d+)@@/g,
            (_m, idxStr: string) => placeholders[Number.parseInt(idxStr, 10)],
        );
    }

    /**
     * Evaluate the compiled RPN expression against a geographic layer.
     * Empty queries unconditionally return `true`.
     * @param layer Candidate `BaseGeoLayer` to test.
     * @returns `true` if `layer` satisfies the query; otherwise `false`.
     * @throws When the compiled RPN contains an unsupported operator/token type or an identifier clause with unsupported syntax.
     */
    testLayer(layer: BaseGeoLayer): boolean {
        if (this.queryEmpty) return true;
        const toBool = (s: string) => {
            return s === 'true';
        };
        const boolToString = (b: boolean) => {
            return b ? 'true' : 'false';
        };
        const booleanStack: string[] = [];
        for (const token of this.queryRpn) {
            const tokenName: string = token.name;
            if (tokenName === 'IDENTIFIER') {
                const result = this.testIdentifier(layer, token.value);
                booleanStack.push(boolToString(result));
            } else if (tokenName === 'OPERATOR') {
                if (token.value === 'NOT') {
                    const arg1 = toBool(booleanStack.pop());
                    booleanStack.push(boolToString(!arg1));
                } else if (token.value === 'OR') {
                    const arg1 = toBool(booleanStack.pop());
                    const arg2 = toBool(booleanStack.pop());
                    booleanStack.push(boolToString(arg1 || arg2));
                } else if (token.value === 'AND') {
                    const arg1 = toBool(booleanStack.pop());
                    const arg2 = toBool(booleanStack.pop());
                    booleanStack.push(boolToString(arg1 && arg2));
                } else {
                    throw new Error('Unsuppoted operator' + token.value);
                }
            } else {
                throw new Error(
                    'Unsupported token type:' + JSON.stringify(token),
                );
            }
        }
        return toBool(booleanStack[0]);
    }

    /**
     * Evaluate a single atomic Map View predicate token against `layer`.
     *
     * Supported clauses:
     * - `tag:#pattern` — wildcard match against `layer.tags`
     * - `name:` — case-insensitive substring against `layer.extraName` (inline) or `layer.file.name` (frontmatter)
     * - `path:` — case-insensitive substring against `layer.file.path`
     * - `heading:` — exact case-insensitive match against `layer.fileHeading.heading` (unescaping `\"` and `\\`)
     * - `linkedto:` / `linkedfrom:` — Obsidian metadata link traversal (`linkedfrom:` also includes the source file itself)
     * - `distancefrom:[lat,lng]<radius(km|mi|ft|m)` — spherical distance check via Leaflet `distanceTo`
     * - `lines:from-to` — inclusive 0-based `layer.fileLine` range check
     * - `[prop:val]` — frontmatter property existence, substring, or exact (quoted) match
     * @param layer Candidate `BaseGeoLayer` to inspect.
     * @param value Unwrapped `boon-js` `IDENTIFIER` token value.
     * @returns `true` if `layer` matches the atomic predicate; otherwise `false` (or `undefined` for non-matching branches coerced to `false`).
     * @throws When `value` does not start with any recognized Map View clause prefix, or when frontmatter value coercion fails.
     */
    private testIdentifier(layer: BaseGeoLayer, value: string): boolean {
        if (value.startsWith('tag:#')) {
            const queryTag = value.replace('tag:', '');
            if (queryTag.length === 0) return false;
            if (checkTagPatternMatch(queryTag, layer.tags)) return true;
            return false;
        } else if (value.startsWith('name:')) {
            const query = value.replace('name:', '').toLowerCase();
            if (query.length === 0) return false;
            // For inline geolocations, completely ignore the file name and use only the link name
            if (layer.extraName)
                return layer.extraName.toLowerCase().includes(query);
            // For front matter geolocations, use the file name
            return layer.file.name.toLowerCase().includes(query);
        } else if (value.startsWith('path:')) {
            const queryPath = value.replace('path:', '').toLowerCase();
            if (queryPath.length === 0) return false;
            return layer.file.path.toLowerCase().includes(queryPath);
        } else if (value.startsWith('heading:')) {
            const queryHeading = value
                .replace('heading:', '')
                .replace(/\\([\\"])/g, '$1')
                .toLowerCase()
                .trim();
            if (queryHeading.length === 0) return false;
            const layerHeading = layer.fileHeading?.heading
                ?.toLowerCase()
                .trim();
            return Boolean(layerHeading && layerHeading === queryHeading);
        } else if (value.startsWith('linkedto:')) {
            const query = value.replace('linkedto:', '').toLowerCase();
            const linkedToDest = this.app.metadataCache.getFirstLinkpathDest(
                query,
                '',
            );
            if (!linkedToDest) return false;
            const fileCache = this.app.metadataCache.getFileCache(layer.file);
            const allLinks = [
                ...(fileCache?.links ?? []),
                ...(fileCache?.frontmatterLinks ?? []),
            ];
            if (
                allLinks.some(
                    (linkCache) =>
                        this.app.metadataCache.getFirstLinkpathDest(
                            linkCache.link,
                            '',
                        ) == linkedToDest,
                )
            )
                return true;
        } else if (value.startsWith('linkedfrom:')) {
            const query = value.replace('linkedfrom:', '').toLowerCase();
            const fileMatch = this.app.metadataCache.getFirstLinkpathDest(
                query,
                '',
            );
            if (fileMatch) {
                const linksFrom =
                    this.app.metadataCache.getFileCache(fileMatch);
                const allLinks = [
                    ...(linksFrom?.links ?? []),
                    ...(linksFrom?.frontmatterLinks ?? []),
                    ...(linksFrom?.embeds ?? []),
                ];
                // Check if the given layer is linked from 'fileMatch'
                for (const link of allLinks) {
                    if (isLayerLinkedFrom(layer, link, this.app)) return true;
                }
                // Also include the 'linked from' file itself
                if (fileMatch.basename === layer.file.basename) return true;
            }
        } else if (value.startsWith('distancefrom:')) {
            const match = value.match(
                /^distancefrom:\[?(-?[\d.]+),(-?[\d.]+)\]?<([\d.]+)(km|mi|ft|m)$/,
            );
            if (!match) return false;
            const lat = parseFloat(match[1]);
            const lng = parseFloat(match[2]);
            const radius = parseFloat(match[3]);
            const unit = match[4];
            const radiusMeters =
                unit === 'km'
                    ? radius * 1000
                    : unit === 'mi'
                      ? radius * 1609.344
                      : unit === 'ft'
                        ? radius * 0.3048
                        : radius;
            const location =
                'location' in layer
                    ? (layer as { location?: leaflet.LatLngExpression })
                          .location
                    : undefined;
            if (!location) return false;
            return (
                leaflet.latLng(lat, lng).distanceTo(location) <= radiusMeters
            );
        } else if (value.startsWith('lines:')) {
            const linesQueryMatch = value.match(/(lines:)([0-9]+)-([0-9]+)/);
            if (linesQueryMatch && linesQueryMatch.length === 4) {
                const fromLine = parseInt(linesQueryMatch[2]);
                const toLine = parseInt(linesQueryMatch[3]);
                return (
                    layer.fileLine &&
                    layer.fileLine >= fromLine &&
                    layer.fileLine <= toLine
                );
            }
        } else if (value.startsWith('[')) {
            const propertyQueryMatch = value.match(/\[(.+?):(.*?)\]/);
            if (!propertyQueryMatch) return false;

            // Quoted property name or value imply exact match; otherwise substring match.
            const [, propertyNameRaw, propertyQueryRaw] = propertyQueryMatch;
            const [isExactName, propertyName] = unquote(propertyNameRaw);
            const [isExactQuery, propertyQuery] = unquote(propertyQueryRaw);

            const fileCache = this.app.metadataCache.getFileCache(layer.file);
            const frontmatter = fileCache?.frontmatter as
                | Record<string, unknown>
                | undefined;
            let propertyValues: unknown[] = [];
            if (isExactName) {
                const property: unknown = frontmatter?.[propertyName];
                if (typeof property !== 'undefined')
                    propertyValues = [property];
            } else if (frontmatter) {
                propertyValues = Object.keys(frontmatter)
                    .filter((k) => k.includes(propertyName))
                    .map((k) => frontmatter[k]);
            }

            // Allow searching for the existence of a property via a blank value.
            if (propertyQuery.length === 0) return propertyValues.length > 0;

            const propertyQueryLower = propertyQuery.toLowerCase();
            return normalizePropertyValues(propertyValues).some((p) =>
                isExactQuery
                    ? p === propertyQueryLower
                    : p.includes(propertyQueryLower),
            );
        } else
            throw new Error(
                `Unsupported query format for Map View: "${value}"`,
            );
    }
}

/**
 * Recursively flatten YAML frontmatter property values into lowercase strings for case-insensitive matching.
 * Supports nested arrays, `null` (mapped to `'null'`), strings, booleans, and numbers.
 * @param value Raw frontmatter property value or nested array element.
 * @returns Flat array of lowercase string representations.
 * @throws When `value` is an unsupported type (such as a plain object or `undefined`).
 */
export function normalizePropertyValues(value: unknown): string[] {
    if (Array.isArray(value)) return value.flatMap(normalizePropertyValues);
    if (value === null) return ['null'];
    if (typeof value === 'string') return [value.toLowerCase()];
    if (typeof value === 'boolean' || typeof value === 'number')
        return [String(value).toLowerCase()];
    throw new Error(
        'Cannot coerce property: ' + (JSON.stringify(value) ?? typeof value),
    );
}

/**
 * Strip matching leading and trailing single or double quotes from a string and report whether
 * balanced quotes were present.
 * @param s Input string (e.g. a frontmatter property name or query value).
 * @returns Tuple `[wasQuoted, unquotedValue]`.
 * @throws If the balanced-quote regex unexpectedly fails to match `s`.
 */
export function unquote(s: string): [boolean, string] {
    // Match any string, but only capture the first group on balanced quotes.
    const match = s.match(/^(['"])?(.*)\1$/);
    if (!match) {
        throw new Error('Unexpected regex failure when unquoting: ' + s);
    }
    return [Boolean(match[1]), match[2]];
}
