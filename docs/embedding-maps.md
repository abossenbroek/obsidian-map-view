# Embedding Maps in Notes

Map View supports embedding interactive maps in notes using Obsidian's code block format. Embedded maps are **live views** that update as your notes change.

## How to Embed a Map

### Method 1: Copy from an Existing Map View

1. Open Map View and configure it to your liking (query, zoom, pan, etc.).
2. Open the **Presets** pane and click **'Copy Block'**.
3. Paste the resulting code block into any note.

![](/img/copy-block-embed.gif)

### Method 2: Embed from a Note

Right-click in a note editor and choose **"embed a Map View"** from the context menu, then enter a search term for the map center.

Alternatively, use the Obsidian command **"Map View: add an embedded map"** (assignable to a keyboard shortcut).

![](/img/quick-embed.gif)

### Method 3: Interactive List Map from a Note or Heading

To turn a note—or a specific Markdown list of locations under a heading—directly into an interactive embedded map without writing JSON:

1. Place your cursor on a Markdown list containing inline geolocations (or select the lines you want).
2. Right-click (or open the mobile note menu) and choose **"View list on interactive map (N pin(s))"** (shows `(1 pin)` or `(N pins)`), or run the command **"Insert interactive list map for this note"**.

Map View inserts a `mapview` code block right above the detected list while keeping your Markdown list intact, and ensures `locations:` front matter exists. If the list sits under a Markdown heading, Map View automatically scopes the embed to that heading with [`heading:"..."`](queries.md#notes-on-heading). If no location list is detected at the cursor, the command inserts an interactive list map scoped to the entire note (`path:"$filename$"`).

## Interactive List Maps (`listMode`)

Adding `"listMode": true` to an embedded `mapview` code block turns it into a Google Maps–style interactive saved list bound directly to its containing note:

````markdown
```mapview
{"query":"path:\"$filename$\"","autoFit":true,"lock":false,"listMode":true,"connectOrder":true,"embeddedHeight":320}
```
````

When `"listMode": true` is enabled on an embedded map:

- **Pin-drop and GPS controls are enabled automatically**: The right-hand toolbar always shows the **Drop pin on map (pan & aim)** crosshair button, and when **Enable GPS support** is on it also shows the **Go to current location** (locate) and **Drop GPS pin into note** buttons.
- **Interactive by default**: The embed stays unlocked unless you explicitly set `"lock": true`.
- **Tap or click any existing inline pin**: Opens that pin in the [Pin Drop Bottom Sheet](adding-locations.md#pin-drop-bottom-sheet) so you can drag it to adjust coordinates, edit its label/note/tags, jump to its line in the note, or delete it.
- **Long-press to drop**: Long-press (~0.5 s) on empty map space (or right-click → **"Drop pin here into note"**) to append a new pin directly to the note.
- **Keyboard-safe auto-fit**: Auto-fitting on container resize pauses while a pin-drop or crosshair session is active so opening a mobile soft keyboard does not jump the map.

### Connecting Pins in Document Order (`connectOrder`)

Add `"connectOrder": true` to draw a dashed polyline connecting inline pins from the same note in document order (sorted by line and character offset whenever a note has 2 or more visible inline markers). The line uses `linkColor` from the merged map state (inheriting your default state's `linkColor`, which is `red` by default, unless overridden in the code block; `#2563eb` is used only as a fallback if `linkColor` is empty). The **"Insert interactive list map for this note"** command enables `connectOrder: true` by default and uses your default embedded height (default `300`, falling back to `320` if unset).

### Pairing `listMode` with `heading:"..."`

You can embed multiple independent interactive list maps inside a single note by pairing `"listMode": true` with `path:"$filename$"` and [`heading:"..."`](queries.md#notes-on-heading):

````markdown
---
locations:
---

## Day 1 — Coast

```mapview
{"query":"path:\"$filename$\" AND heading:\"Day 1 — Coast\"","autoFit":true,"lock":false,"listMode":true,"connectOrder":true,"embeddedHeight":300}
```

- [Lookout](geo:36.2704,-121.8081) #vantage Morning fog clearing
- [Cove](geo:36.2468,-121.7845) #stop Good lunch spot

## Day 2 — Ridge

```mapview
{"query":"path:\"$filename$\" AND heading:\"Day 2 — Ridge\"","autoFit":true,"lock":false,"listMode":true,"connectOrder":true,"embeddedHeight":300}
```

- [Pass](geo:36.1912,-121.6710) #vantage Wind picking up
````

Each map shows only the inline pins directly under its heading, and any new pin dropped from that map is appended to the end of that heading's section rather than the bottom of the file.

## Updating an Embedded Map

Embedded maps support light adjustments directly (zoom, pan, height). Click the **'Save'** button that appears to persist those changes.

For bigger adjustments (new query, different view):

1. Click the **Open** button on the embedded map to open it in a full Map View.
2. Make your changes.
3. Click **'Update from open Map View'** in the embed's View menu.

::: info
If you have multiple full Map View instances open, 'Update from open Map View' may pick the wrong one. Close unwanted instances first.
:::

## Embedded Maps in Canvas

Embedded maps work in Obsidian Canvas and update live.

![](/img/canvas.gif)

## Advanced Options

### The `$filename$` Template Parameter

The `query` field in an embedded map supports a `$filename$` template parameter. This is useful for note templates:

```json
"query":"linkedfrom:\"$filename$\" OR linkedto:\"$filename$\""
```

The map will always reference the host note it's embedded in.

::: warning Known Annoyance
The `$filename$` replacement happens when the code block is processed. If you edit the embed interactively (zoom, pan, Save), the `query` field gets overwritten with the actual file name rather than the template.
:::

### The `autoFit` Flag

Add `"autoFit":true` to the code block JSON to make the map auto-fit to its markers on load, overriding the saved zoom/pan.

```json
{"autoFit":true, ...}
```

This causes a visible zoom/pan animation if the saved state differs from the auto-fitted one. Click Save to freeze the new state.

### Custom View Settings

The embedded map code block supports an optional `customViewSettings` object for UI adjustments. See the properties and defaults in [`embeddedMap.ts`](https://github.com/esm7/obsidian-map-view/blob/master/src/embeddedMap.ts#L31-L47).
