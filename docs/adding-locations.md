# Adding Locations to Notes

Map View offers many ways to add geolocations to your notes.

## From Anywhere in Obsidian

Map View adds an Obsidian command named **"New geolocation note"** that you can map to a hotkey and use anywhere in Obsidian.

This opens a dialog where you can:

- Search by address or location name (using your [configured geocoding provider](search.md))
- Paste a URL using the built-in or custom [URL parsing rules](url-parsing.md)

## In an Existing Note

### Inline Geolocation Link

Create an inline geolocation link in the format `[](geo:)`. If you start typing inside the link name (the brackets), Map View initiates a location search. Confirming an option fills in the coordinates.

To streamline this, Map View adds the command **"Add inline geolocation link"** — map it to a keyboard shortcut (e.g. `Alt+L`).

### One-Tap GPS Pin Drop (Zero-Modal)

When **Enable GPS support** is turned on in **Settings → Map View → GPS**, you can drop your current GPS position directly into a note without a modal dialog interrupting your typing or voice dictation:

- **Note Header Pin Button**: Tap the pin icon (**"Drop GPS pin in note"**) in the top-right header of any Markdown note (enabled by default; toggleable via **Show GPS pin-drop button in note header**).
    - In **Live Preview / Source mode**, it inserts the pin at your cursor and keeps focus in the editor.
    - In **Reading mode**, it acquires your GPS fix and appends the pin to the note.
- **Command**: Run **"Drop GPS pin at cursor"** (available in the Command Palette whenever editing a Markdown note in Live Preview / Source mode, even if **Show GPS pin-drop button in note header** is turned off; ideal for binding to a hotkey or pinning to the Obsidian Mobile keyboard toolbar).
- **Editor Context Menu**: Right-click (or open the mobile note menu) and choose **"Drop GPS pin here"**.

When triggered in the editor, Map View ensures `locations:` front matter exists, immediately inserts a non-blocking placeholder (for example `- [14:35 ⏳](geo:pending-...) `), and places your cursor right after the link so you can write or dictate right away. If your cursor is inside YAML front matter, the pin is inserted cleanly below the front matter without inserting the pin into or corrupting the front matter. As GPS converges, Map View swaps in the coordinates (rounded to 6 decimal places) and updates only `(geo:lat,lng)` on subsequent refinements so any label or note edits you made stay intact. If GPS fails or times out without a fix, only the placeholder link is removed and your typed notes are preserved.

### Adjacent Notes and Inline `#tags`

On any inline geolocation line (including bulleted, numbered, or task lists), you can write plain-text notes and tags directly after `[label](geo:lat,lng)`:

```markdown
- [Overlook](geo:32.0853,34.781768) #vantage #stop Clear view of the valley
- [Trailhead](geo:32.0912,34.7751) tag:hike — Parking fills up early
```

- **Adjacent notes**: Plain text written after the geolink on the same line (up to any second `[...](geo:...)` link on that line) is parsed as the marker's inline note and displayed in the marker popup. A single decorative separator such as `-`, `—`, `–`, or `:` between the link and note is trimmed automatically.
- **Inline `tag:name` vs. `#tag`**:
    - `tag:name` (without `#`) attaches a tag strictly to that single marker without adding a note-level Obsidian tag.
    - Standard `#tags` written after the geolink are native Obsidian note tags and are also captured as that pin's inline tag chips when editing the pin in the Pin Drop Sheet (and stripped from the popup note text). Both syntaxes can be used on the same line as long as `tag:name` tokens appear immediately after `[label](geo:lat,lng)` (before any `#tag` or plain-text note); any `tag:name` placed after a `#tag` or note text is treated as plain-text note.

### Front Matter Geolocation

Use the Obsidian command **"Add geolocation (front matter) to current note"**. This opens the same dialog as "new geolocation note".

### Paste as Geolocation

Map View monitors the system clipboard. When the clipboard contains an encoded geolocation (e.g. from Google Maps), a **"Paste as geolocation"** entry appears in the editor context menu.

Alternatively, right-click a URL or supported formatted string already in a note and choose **"Convert to geolocation"**.

By default Map View parses URLs from:

- OpenStreetMap "show address" links
- A generic "lat, lng" encoding used by many services

#### Tip: Copying from Google Maps

Google Maps on desktop offers an easy shortcut for copying universal `lat, lng` coordinates:

1. Right-click anywhere in Google Maps.
2. The first menu item is the universal coordinates — clicking it copies them to your clipboard.
3. In any Obsidian note, right-click and choose **"paste as geolocation"**, or paste the coordinates into any Map View search box.

![](/img/google-copy.png)

## From the Map

### Google Maps–Style Pin Drop (GPS, Crosshair & Long-Press)

Full Map View and [interactive list maps](embedding-maps.md#interactive-list-maps-listmode) (`"listMode": true`) include Google Maps–style pin-drop controls on the right toolbar (active when the map is unlocked; clicking them on a locked map prompts you to unlock it):

1. **Drop GPS pin into note** (target icon, shown when **Enable GPS support** is on): zooms in to at least zoom 15, drops a draggable red pin at your current location with a live color-coded accuracy ring, and updates the coordinates in your note as GPS refines. If the first reading is an iOS Approximate Location (`>= 1 km`) while still refining, Map View defers writing to the note until a sharper fix arrives or you drag, edit, or lock/finish.
2. **Drop pin on map (pan & aim)** (pin-plus icon, works with or without GPS): activates a centered crosshair overlay with live coordinates and a blue dashed zoom-scale precision ring (`±<N> m at z<zoom>`, or `±<N.N> km at z<zoom>` when zoomed out). Pan and zoom to aim, then tap **Drop here** (or **Cancel**).
3. **Long-press or Right-click**:
    - On an unlocked `listMode` embedded map—or while crosshair mode is active—**long-press** (~0.5 s) anywhere on the map to drop a pin directly under your thumb.
    - Right-click anywhere on an unlocked map with pin-drop controls and choose **"Drop pin here into note"**.

#### Target Note Selection

When dropping a pin from a map, Map View chooses the destination note in this order:

1. On an embedded map: the **containing note** (and if the embed's query includes `heading:"..."`, the pin is appended at the end of that heading section).
2. If **Edit Mode** has a selected note: that note (and its selected heading, if set).
3. Otherwise: the currently **active Markdown note** in Obsidian.
4. If no note is open: a note picker dialog (**"Choose a note to save pins into"**).

#### Pin Drop Bottom Sheet

Dropping a pin—or tapping an existing inline pin on an unlocked `listMode` embed—opens a non-modal sheet docked at the bottom of the map:

- **Label & Note**: Edit the pin label (pre-filled according to **Quick pin label format**) and add or dictate an adjacent note (`"Add a note (or dictate)..."`). Press `Enter`/`Escape` or click **Done** to save and close.
- **Live Accuracy Badge**: Displays `±<N> m` (or `±<N.N> km`) with `· Refining…` and a **Lock** button while GPS is refining, or `±<N> m · z<zoom>` (or `±<N.N> km · z<zoom>` when zoomed out) for thumb/crosshair/existing pins. See [GPS Support](gps-support.md#accuracy-tiers-and-zoom-scale-circles).
- **Quick `#tag` Chips**: Up to 6 one-tap toggle chips populated from the pin's current tags, existing Map View marker tags (2–24 characters), and default fallback tags (`#vantage`, `#road`, `#plume`, `#stop`).
- **Drag to Refine**: Drag the active red pin anywhere on the map to adjust coordinates. Dragging cancels any active GPS refinement and switches the ring to the zoom-scale touch precision ring. Pure coordinate drags (without editing label, note, or tags) update only `(geo:lat,lng)` in your note, leaving existing `tag:...` syntax and surrounding prose untouched; saving label, note, or tag edits from the Pin Drop Sheet writes the pin's tags in `#tag` format.
- **Footer Actions**: Shows 6-decimal coordinates, GPS altitude (when available), and the target note name, plus buttons to **Retry GPS lock** (shown on GPS pins after refinement stops if accuracy is worse than 15 m), **Jump to pin in note**, and **Delete pin**.

### Pin-Drop Settings

Configure quick-drop and accuracy ring behavior under **Settings → Map View → GPS**:

| Setting                                       | Default             | Description                                                                                                                                 |
| --------------------------------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **Enable GPS support**                        | Off                 | Enables real-time geolocation, map GPS pin-drop button, note header pin button, editor **"Drop GPS pin here"** menu item, and GPS commands. |
| **Show GPS pin-drop button in note header**   | On                  | Displays the one-tap pin button in the top-right header of every Markdown note (requires **Enable GPS support**).                           |
| **Quick pin label format**                    | `Timestamp (HH:mm)` | Default auto-filled label for GPS and thumb pins: **Timestamp (`HH:mm`)**, **Sequential (`Pin 1`, `Pin 2`...)**, or **Blank**.              |
| **Insert quick GPS pins as Markdown bullets** | On                  | Formats newly dropped pins as `- [label](geo:lat,lng)` list bullets so you can write notes directly next to them.                           |
| **Show accuracy circle on map**               | On                  | Draws a map-scale geodesic accuracy circle around live GPS locations, GPS-dropped pins, crosshair targets, and thumb-dropped pins.          |

### Right-Click to Create a Note

Right-click the map and choose **"new note here"** to create a new note at that location. You can create a note with a front matter geolocation or with an inline geolocation.

![](/img/new-note.png)

The map can be searched using the tool in the upper-right, so you can jump to any place. [URL parsing rules](url-parsing.md) work here too.

![](/img/search.gif)

### Edit Mode

Click the **pencil icon** on the right to enter Edit Mode:

1. Click the red **"Choose Note"** button to select which note to edit.
2. Add markers or other shapes using the marker tools below the pencil icon.
3. You can also right-click anywhere on the map and select **"Add to Edit Mode note"**.

In Edit Mode you can also move or modify existing markers and paths.

### Copy Geolocation

Right-click the map to use one of the **"copy geolocation"** options and paste the result into a note.

![](/img/copy.png)

## Import from KML

Map View has a built-in tool to convert geolocations from a KML file (e.g. from Google My Maps). See [Import from KML](import-kml.md).
