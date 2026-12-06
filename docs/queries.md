# Queries

Map View supports powerful queries to filter what is shown on the map.

![](/img/query.gif)

## Search Operators

| Operator                      | Description                                                                                                                                                                                                                                                                                |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `tag:#...`                    | Notes or markers tagged with a specific tag. Works on both note tags (`#hiking`) and inline tags (`tag:hiking`). Supports wildcards: `tag:#sleep*` matches `#sleep` and `#sleep/camping`.                                                                                                  |
| `name:...`                    | Markers whose name contains the given string. For front-matter geolocations this matches the file name. For inline geolocations this matches the link name and **ignores** the file name.                                                                                                  |
| `path:...`                    | Notes whose path matches the query. Includes all markers in matching notes.                                                                                                                                                                                                                |
| `heading:"..."`               | Inline markers located directly under a Markdown heading whose text matches the heading value (case-insensitive, trimmed exact match, without leading `#` characters). Wrap in double quotes for headings with spaces, special characters, or embedded `listMode` pin targeting.           |
| `linkedto:...`                | Notes that contain a link to the specified note. E.g. `linkedto:"Cave Hikes"` includes all notes that link to `[[Cave Hikes]]`.                                                                                                                                                            |
| `linkedfrom:...`              | Notes that are linked from the specified note (plus the origin note itself). E.g. `linkedfrom:"Trip to Italy"` includes all notes linked from `[[Trip to Italy]]`.                                                                                                                         |
| `["property":"value"]`        | Notes with the property `property` set to `value`.                                                                                                                                                                                                                                         |
| `lines:x-y`                   | Only inline markers defined in the given line range in their note. E.g. `lines:20-30`.                                                                                                                                                                                                     |
| `distancefrom:lat,lng<radius` | Only markers within a given aerial (straight-line) distance from the given coordinates. Radius can be in `km`, `m`, `mi`, or `ft`. E.g. `distancefrom:32.08,34.78<5km`, `distancefrom:40.71,-74.00<0.5mi`, `distancefrom:40.71,-74.00<500m`. Brackets around the coordinates are optional. |

All operators are **case insensitive**.

### Notes on `heading`

- **Quoting**: Single-word headings work unquoted (`heading:Stops`), while double quotes (`heading:"To Eat"`) are required for headings containing spaces, quotes, backslashes, or embedded operator text like `tag:#foo` — and are also required for `listMode` embedded maps to detect the heading and append dropped pins into that section.
- **Exact, case-insensitive match**: Matches the marker's immediate enclosing Markdown heading (`#` through `######`), ignoring leading `#` characters and surrounding whitespace. Subheadings are matched separately from their parent headings.
- **Inline markers only**: Front-matter geolocations do not belong to a Markdown heading and do not match `heading:"..."`.
- **Escaping and special text**: Escape literal double quotes as `\"` and internal backslashes as `\\` inside a quoted heading string (e.g. `heading:"\"Old Town\" Walk"`). Trailing backslashes immediately before the closing quote are not supported by the query parser (and are stripped automatically when Map View generates list-map embeds). Quoted headings that contain words like `tag:#foo` are protected during query parsing and will not be rewritten as tag filters.
- **Interactive section maps**: Pair `path:"$filename$" AND heading:"..."` with `"listMode": true` in an [embedded map](embedding-maps.md#pairing-listmode-with-heading) so pins dropped on that map are appended directly into the matching heading section.

### Notes on `linkedfrom`

- Obsidian heading and block links are supported: `[[Trip to Italy#Hotels]]` matches only front-matter markers or inline markers within that heading or block.
- The [Copy Block Link](https://github.com/mgmeyers/obsidian-copy-block-link) plugin makes block-level `linkedfrom` queries especially useful.
- Anything that resolves to a legal Obsidian link works (note name or full path), but partial names do not.

## Logical Operators

Combine search operators with:

- `AND` — both conditions must match
- `OR` — either condition must match
- `NOT` — negates the condition
- `(` `)` — grouping

::: warning Difference from Obsidian's Query Language
Map View uses `AND`, `OR`, `NOT` — **not** `-` for NOT, and spaces are not treated as `AND`.
:::

## Examples

```
linkedfrom:"Trip to Italy" AND tag:#wine
```

Places linked from your Italy trip that are tagged with `#wine`.

```
tag:#hike AND tag:#dogs
```

Hikes suitable for dogs.

```
tag:#hike AND (tag:#dogs OR tag:#amazing) AND NOT path:"bad places"
```

Great hikes (dogs-OK or amazing), excluding notes in the "bad places" path.

```
distancefrom:48.8566,2.3522<2km AND tag:#restaurant
```

Restaurants within 2 km of central Paris.

```
distancefrom:32.08,34.78<500m
```

All markers within 500 metres of a reference point.

```
tag:#cafe AND (distancefrom:40.71,-74.00<1mi OR distancefrom:40.75,-73.99<1mi)
```

Cafés within 1 mile of either of two reference points.

```
path:"Trips/Italy.md" AND heading:"To Eat"
```

Inline locations under the `To Eat` heading in `Trips/Italy.md`.

```
path:"$filename$" AND heading:"\"Old Town\" Walk" AND tag:#photo
```

Inline `#photo` markers under a heading titled `"Old Town" Walk` in the current embedded map's note.

```
[corridor_class:gas] AND [location:underground] AND geom:line
```

GeoJSON line features whose `Feature.properties` match `corridor_class` containing `gas` and `location` containing `underground`. `geom:` accepts `point`, `line` (or `linestring`), and `polygon`.

**Tip:** `distancefrom` works best in conjunction with an LLM that utilizes the [CLI](cli.md) and [Skill](https://github.com/esm7/obsidian-map-view/tree/master/skills/map-view).

## Creative Uses

- Represent location types with tags: `#hike`, `#restaurant`, `#camping`
- Use tags for traits: `#hike/summer`, `#hike/easy`
- Use Zettelkasten backlinks: link to "Hikes that I Want" from relevant notes, then use `linkedto:"Hikes that I Want"` to find them on the map
- Create trip planning notes that link to places, then use `linkedfrom:"Trip to Italy"` to focus your plan

Save complex queries as [presets](presets.md) for easy reuse.
