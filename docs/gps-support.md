# GPS Location Support

Starting with Obsidian Mobile 1.11, plugins can be granted precise location permission, allowing Map View to show and use your exact geolocation.

GPS support is **off by default**. To turn it on, enable **"Enable GPS support"** under **Settings → Map View → GPS**.

## Showing Your Location

When your location is available, focus on it using the dedicated locate icon on the right toolbar.

You can also set **"follow my location"** in the view settings to automatically pan the map as you move.

When **Show accuracy circle on map** is enabled (default: on), Map View draws a color-coded geodesic circle around your live position reflecting your current horizontal accuracy.

## Progressive High-Accuracy GPS Lock (iOS & Mobile)

Instead of relying on a single `getCurrentPosition()` reading—which on iOS (`WKWebView` / `CoreLocation`) frequently returns an initial coarse cell/Wi-Fi fix (`±100–200 m`) or a stale cached coordinate—Map View acquires GPS fixes using progressive `watchPosition({ enableHighAccuracy: true, maximumAge: 0 })` so GNSS satellites can converge (`±140 m → ±28 m → ±6 m`):

- **Early precision lock**: Stops refining immediately once horizontal accuracy reaches **`<= 12 m`**.
- **Stationary refinement window**: Refines for up to **7 seconds**, keeping the sharpest fix received.
- **Warm cache fast-path**: If live map tracking already has a fresh fix **`<= 3 s`** old with accuracy **`<= 25 m`** (using the default 12 m target), Map View reuses it immediately with zero wait. Tapping **Retry GPS lock** on the pin sheet bypasses the warm cache to force a fresh lock.
- **Driving auto-lock**: When device speed is **`>= 3 m/s`** (~10.8 km/h / ~6.7 mph) and accuracy is **`<= 50 m`**, Map View locks on the first fresh fix instead of waiting while you move past the spot.
- **Stale and invalid reading filtering**: Rejects invalid CoreLocation readings (`accuracy < 0` or non-finite values) and ignores cached OS ticks older than **5 seconds** while waiting for a fresh fix (falling back to a cached reading up to **60 seconds** old only if nothing fresh arrives before timeout).
- **iOS Approximate Location detection**: When iOS reports a coarse reading **`>= 1000 m`** (`±1.0 km`+), Map View flags it as **Approximate** and displays a warning prompting you to enable **Precise Location** in **iOS Settings → Obsidian → Location**.

## Accuracy Tiers and Zoom-Scale Circles

Map View displays a live accuracy badge on the Pin Drop Sheet and (when **Show accuracy circle on map** is enabled) draws a true-to-scale geodesic circle on the map:

| Tier            | Horizontal Accuracy      | Map Circle Style    | Notes                                                                                                    |
| --------------- | ------------------------ | ------------------- | -------------------------------------------------------------------------------------------------------- |
| **High**        | `<= 15 m`                | Green, solid        | High-precision GNSS lock.                                                                                |
| **Fair**        | `> 15 m` to `<= 60 m`    | Yellow/amber, solid | Usable fix; **Retry GPS lock** button is available on the pin sheet once refinement stops.               |
| **Weak GPS**    | `> 60 m` to `< 1000 m`   | Red, dashed         | Coarse fix; **Retry GPS lock** button is available, or drag the pin manually.                            |
| **Approximate** | `>= 1000 m` (`±1.0 km`+) | Purple, dashed      | Indicates iOS Approximate Location; shows a warning banner with instructions to enable Precise Location. |

### Zoom-Scale Precision Ring (Thumb & Crosshair Pins)

When placing a pin manually—via **Pan & Aim Crosshair**, **long-press**, **right-click**, or by **dragging** an existing/GPS pin—Map View calculates the ground radius of an **18 px** touch footprint at the current zoom level (minimum `1 m`) and draws a **blue dashed** circle around the pin.

The badge shows `±<N> m at z<zoom>` (in crosshair mode) or `±<N> m · z<zoom>` (in the pin sheet)—switching to `±<N.N> km` when zoomed out to `1000 m` or more—and rescales dynamically as you zoom in or out, giving an honest view of placement precision.

## GPS vs. Thumb-Pan Pin Dropping

Map View supports three complementary pin-drop flows (see [Adding Locations](adding-locations.md) for full details):

- **One-Tap Note Quick-Drop (GPS)**: Tap the note header pin button (**"Drop GPS pin in note"**) or run **"Drop GPS pin at cursor"** to insert a non-blocking placeholder and start typing or dictating immediately while GPS refines coordinates in the background.
- **Map GPS Pin Drop (GPS + Sheet)**: Tap the target icon (**"Drop GPS pin into note"**) on full Map View or an unlocked `listMode` embed to drop a pin with a live shrinking accuracy circle, **Lock** button (to accept the current reading early), **Retry GPS lock**, altitude readout, and inline label/note/tag fields.
- **Thumb-Pan & Crosshair Pin Drop (No GPS Required)**: Tap the pin-plus icon (**"Drop pin on map (pan & aim)"**) or long-press on an unlocked `listMode` embed (or in crosshair mode) to place a pin by hand with a zoom-scale blue dashed precision ring—ideal indoors, offline, or when spotting a distant landmark across the map.

## GPS Commands

All GPS commands use the progressive high-accuracy acquisition engine:

| Command                                                 | Description                                                                                     |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| **Drop GPS pin at cursor**                              | Zero-modal quick-drop: inserts a placeholder immediately at the cursor and refines GPS in-place |
| **GPS: find location and focus**                        | Open Map View and focus on your current location                                                |
| **GPS: focus and follow me**                            | Same as above, but also enables "follow my location"                                            |
| **GPS: add geolocation (inline) at current position**   | Acquire GPS, prompt for a marker name, and insert an inline link into the note you are editing  |
| **GPS: add geolocation (front matter) to current note** | Add your current location to the note's front matter                                            |
| **GPS: copy inline location**                           | Copy your current location as an inline link to the clipboard                                   |
| **GPS: new geolocation note**                           | Create a new note at your current location                                                      |

::: tip
Pin **"Drop GPS pin at cursor"** (or other frequent GPS commands) to the **Obsidian Mobile toolbar** for one-tap field logging while walking or driving.
:::

## Routing from Current Location

When a GPS location is available, clicking an existing marker gives you the option to **"route to point"** from your current location without needing to manually choose a routing source. See [Routing](routing.md).

## Auto-Adding Location to Notes (Mobile)

On Obsidian Mobile, you can configure Map View to **automatically add your current location to notes** when they are opened or created.

A common use case is adding the current location to your daily note.

### How It Works

By default, Map View fills in the current location when it finds an **empty `location` property** in a note, except for notes whose name contains the word "template" (configurable).

### Setup

Add an empty `location` property to the template that creates your target notes (e.g. your daily note template):

```yaml
---
location:
---
```

When a note created from this template is opened, Map View will automatically fill in the current GPS coordinates.

::: info
Location support is not available on Obsidian Desktop (Linux, Windows, Mac) — only mobile. Vote for this feature [here](https://forum.obsidian.md/t/geolocation-ability-in-desktop-app/109686).
:::
