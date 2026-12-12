/**
 * @module regex
 * Canonical regular expressions for parsing Map View query clauses, inline and front matter
 * geolocations, inline tags, and fenced `geojson` code blocks.
 *
 * Compatibility & usage invariants:
 * - **iOS < 16.4 lookbehind-free invariant**: Every pattern in this module intentionally avoids
 *   lookbehind assertions (`(?<=...)` / `(?<!...)`) because Safari / WKWebView prior to iOS 16.4
 *   throws a `SyntaxError` when compiling regexes with lookbehinds.
 * - Uses Unicode property escapes (`\p{L}`, `\p{N}`, `\p{Extended_Pictographic}`, `\p{So}`) with
 *   the `u` flag to support international alphabets and emoji tags.
 * - Exported patterns carrying the `g` flag are stateful if invoked with `.exec()` or `.test()`;
 *   prefer `String.prototype.matchAll()` or reset `lastIndex` when reusing them.
 */
const r = String.raw;

// Shared character class content for tag characters: unicode letters, numbers,
// emoji (including variation selectors like U+FE0F), and punctuation allowed in tags.
const TAG_CHARS = r`\p{L}\p{N}\p{Extended_Pictographic}\p{So}\uFE00-\uFE0F_\/\-`;
// A complete tag pattern used inside larger regexes (no '#', no wildcard)
const INLINE_TAG_PATTERN = r`tag:[${TAG_CHARS}]+(?:[\s,.]+|$)`;

/**
 * Matches a `tag:...` query or editor expression with an optional leading `#`
 * (capture group 1: tag name with optional `#`).
 */
export const TAG_NAME_WITH_HEADER = new RegExp(
    r`tag:(#?[${TAG_CHARS}]*)`,
    'gu',
);

/**
 * Matches a `tag:...` query expression supporting `*` wildcards and an optional leading `#`
 * (capture group 1: tag pattern). Used for queries only, not inline note tags.
 */
export const TAG_NAME_WITH_HEADER_AND_WILDCARD = new RegExp(
    r`tag:(#?[${TAG_CHARS}\*]*)`,
    'gu',
);

/**
 * Matches an inline note tag `tag:<name>` without `#` (named capture group `tag`).
 */
export const INLINE_TAG_IN_NOTE = new RegExp(
    r`tag:(?<tag>[${TAG_CHARS}]+)`,
    'gu',
);

/**
 * Raw character-class source fragment for unquoted path segments in query syntax.
 */
export const PATH = "['p{L}p{N}_,&()/-\\.]+?";

/**
 * Matches a quoted `path:"..."` query clause supporting escaped quotes (capture group 1: inner path).
 * Uses disjoint `(?:\\.|[^"\\])` alternation to prevent ReDoS backtracking on unclosed quotes.
 */
export const PATH_QUERY_WITH_HEADER = /path:"((?:\\.|[^"\\])+?)"/gu;

/**
 * Matches a quoted `linkedto:"..."` query clause (capture group 1: target link path).
 */
export const LINKEDTO_QUERY_WITH_HEADER = /linkedto:"((?:\\.|[^"\\])+?)"/gu;

/**
 * Matches a quoted `linkedfrom:"..."` query clause (capture group 1: source link path).
 */
export const LINKEDFROM_QUERY_WITH_HEADER = /linkedfrom:"((?:\\.|[^"\\])+?)"/gu;

/**
 * Matches a quoted `name:"..."` query clause (capture group 1: marker name pattern).
 */
export const NAME_QUERY_WITH_HEADER = /name:"((?:\\.|[^"\\])+?)"/gu;

/**
 * Matches a quoted `heading:"..."` query clause supporting backslash escapes (capture group 1: heading text).
 */
export const HEADING_QUERY_WITH_HEADER = /heading:"((?:\\.|[^"\\])+?)"/gu;

/**
 * Matches either `path:"path with spaces"` or unquoted `path:path_without_spaces` in query autocomplete.
 */
export const QUOTED_OR_NOT_QUOTED_PATH =
    /path:(("((?:\\.|[^"\\])*)")|((?:\\.|[^"\\\s])*))/gu;

/**
 * Matches either quoted or unquoted `linkedto:...` clauses in query autocomplete.
 */
export const QUOTED_OR_NOT_QUOTED_LINKEDTO =
    /linkedto:(("((?:\\.|[^"\\])*)")|((?:\\.|[^"\\\s])*))/gu;

/**
 * Matches a `distancefrom:<lat>,<lng><<dist><unit>` proximity query clause
 * (supports optional brackets around coordinates and units `km`, `mi`, `ft`, `m`).
 */
export const DISTANCEFROM_QUERY_WITH_HEADER =
    /distancefrom:(\[?[+-]?[\d.]+,[+-]?[\d.]+\]?<[\d.]+(?:km|mi|ft|m))/gu;

/**
 * Matches either quoted or unquoted `linkedfrom:...` clauses in query autocomplete.
 */
export const QUOTED_OR_NOT_QUOTED_LINKEDFROM =
    /linkedfrom:(("((?:\\.|[^"\\])*)")|((?:\\.|[^"\\\s])*))/gu;

/**
 * Matches a comma-separated decimal coordinate pair (named capture groups `lat` and `lng`).
 */
export const COORDINATES =
    /(?<lat>[+-]?([0-9]*[.])?[0-9]+)\s*,\s*(?<lng>[+-]?([0-9]*[.])?[0-9]+)/;

/**
 * Matches the legacy backtick inline syntax `` `location: [lat, lng]` `` (named groups `lat`, `lng`).
 */
export const INLINE_LOCATION_OLD_SYNTAX =
    /`location:\s*\[?(?<lat>[+-]?([0-9]*[.])?[0-9]+)\s*,\s*(?<lng>[+-]?([0-9]*[.])?[0-9]+)\]?/g;

/**
 * Matches an inline Markdown geolink `[name](geo:lat,lng)` plus any trailing inline `tag:...` list.
 * Named capture groups: `link`, `name`, `lat`, `lng`, `tags`.
 * Uses `[^\]]*?` for `name` so an earlier Markdown link on the same line cannot swallow this link.
 */
export const INLINE_LOCATION_WITH_TAGS = new RegExp(
    r`(?<link>\[(?<name>[^\]]*?)\]\(geo:(?<lat>[+-]?([0-9]*[.])?[0-9]+),(?<lng>[+-]?([0-9]*[.])?[0-9]+)\))[ \t]*(?<tags>(${INLINE_TAG_PATTERN})*)`,
    'gu',
);

/**
 * Matches an inline Markdown geolink `[name](geo:lat,lng)` without trailing inline tags.
 * Named capture groups: `link`, `name`, `lat`, `lng`. Used when updating coordinates in-place
 * while preserving trailing `tag:...` annotations.
 */
export const INLINE_LOCATION_WITHOUT_TAGS =
    /(?<link>\[(?<name>[^\]]*?)\]\(geo:(?<lat>[+-]?([0-9]*[.])?[0-9]+),(?<lng>[+-]?([0-9]*[.])?[0-9]+)\))/gu;

/**
 * Extract the leading closed YAML frontmatter block (`---\n...\n---`) in strictly linear $O(N)$
 * time without regex backtracking. Returns `null` if the document does not start with `---` or
 * has no closing `---` delimiter line.
 *
 * @param content Full note or editor viewport text.
 * @returns The slice from index `0` through the closing `---` line (inclusive of optional trailing newline), or `null`.
 */
export function extractFrontMatterBlock(content: string): string | null {
    if (!content.startsWith('---')) return null;
    let cursor = 3;
    if (content[cursor] === '\r' && content[cursor + 1] === '\n') {
        cursor += 2;
    } else if (content[cursor] === '\n') {
        cursor += 1;
    } else {
        return null;
    }

    const len = content.length;
    while (cursor < len) {
        const nlIdx = content.indexOf('\n', cursor);
        const lineEnd = nlIdx === -1 ? len : nlIdx;
        const rawEnd =
            lineEnd > cursor && content[lineEnd - 1] === '\r'
                ? lineEnd - 1
                : lineEnd;
        if (rawEnd - cursor === 3 && content.startsWith('---', cursor)) {
            return content.slice(0, nlIdx === -1 ? len : nlIdx + 1);
        }
        if (nlIdx === -1) break;
        cursor = nlIdx + 1;
    }
    return null;
}

/**
 * Matches YAML list-item front matter location syntax (`location:\n  - "lat,lng"`).
 * Named capture groups: `header`, `loc`, `lat`, `lng`.
 *
 * Linear-time ReDoS-hardened (zero lookbehinds for iOS < 16.4): `header` refuses to step past
 * the first matching `location:` entry and uses unambiguous decimal quantification
 * `(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)` so unclosed frontmatter fails in a single $O(N)$ pass.
 */
export const FRONT_MATTER_LOCATION_V3 =
    /^(?<header>---\r?\n(?:(?!---(?:\r?\n|$)|location:[ \t]*\r?\n[ \t]*-[ \t]*"?[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+),[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))[^\r\n]*\r?\n)*)(?<loc>location:[ \t]*\r?\n[ \t]*-[ \t]*"?(?<lat>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)),(?<lng>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))(?![0-9.])"?)[^\r\n]*(?:\r?\n(?!---(?:\r?\n|$))[^\r\n]*)*\r?\n---(?:\r?\n|$)/;

/**
 * Matches scalar YAML front matter location syntax (`location: "32.84,35.36"` or `location: 32.84,35.36`).
 * Named capture groups: `header`, `loc`, `lat`, `lng`.
 * Linear-time ReDoS-hardened on unclosed frontmatter with zero lookbehinds.
 */
export const FRONT_MATTER_LOCATION_V2 =
    /^(?<header>---\r?\n(?:(?!---(?:\r?\n|$)|location:[ \t]*"?[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+),[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))[^\r\n]*\r?\n)*)(?<loc>location:[ \t]*"?(?<lat>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)),(?<lng>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))(?![0-9.])"?)[^\r\n]*(?:\r?\n(?!---(?:\r?\n|$))[^\r\n]*)*\r?\n---(?:\r?\n|$)/;

/**
 * Matches bracketed YAML array front matter location syntax (`location: [32.8457,35.3607]`).
 * Named capture groups: `header`, `loc`, `lat`, `lng`.
 * Linear-time ReDoS-hardened on unclosed frontmatter with zero lookbehinds.
 */
export const FRONT_MATTER_LOCATION =
    /^(?<header>---\r?\n(?:(?!---(?:\r?\n|$)|location:[ \t]*\[[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+),[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)\])[^\r\n]*\r?\n)*)(?<loc>location:[ \t]*\[(?<lat>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)),(?<lng>[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+))\])[^\r\n]*(?:\r?\n(?!---(?:\r?\n|$))[^\r\n]*)*\r?\n---(?:\r?\n|$)/;

/**
 * Matches a fenced `` ```geojson `` code block and any trailing inline `tag:...` list.
 * Named capture groups: `content` (raw GeoJSON payload) and `tags`.
 * Uses `\x60` for backticks inside the raw template literal.
 */
export const INLINE_GEOJSON = new RegExp(
    r`\x60\x60\x60geojson\n(?<content>[^\x60]*)\x60\x60\x60\s*\n?(?<tags>(${INLINE_TAG_PATTERN})*)`,
    'gu',
);
