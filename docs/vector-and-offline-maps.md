# Vector & Offline Maps (100% FOSS)

Map View supports crisp WebGL vector basemaps and **100% air-gapped offline `.pmtiles` archives** powered exclusively by permissive Free and Open Source Software:

- **MapLibre GL JS v5** (`BSD-3-Clause`) with built-in **TinySDF** local OS-font label synthesis
- **PMTiles v4** (`BSD-3-Clause` / `CC0-1.0`) single-file tiled archive streaming
- **`@protomaps/basemaps`** (`BSD-3-Clause` / `CC0-1.0`) in-memory offline vector styles

No Mapbox v2+ proprietary code, no CartoDB URLs, and **no API keys** are required.

---

## 5 First-Class Basemap Style Categories

Use the quick-switcher pills (**Light | Dark | Topo | Height | Satellite**) in the **View** panel (or select any entry from the Map Source dropdown). Clicking the already-active category cycles through variants in that category while keeping existing numeric `chosenMapSource` codeblock indices (`0 = OpenStreetMap`) intact.

| Category      | Built-in Presets                                                             | Notes                                                                                                            |
| :------------ | :--------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------- |
| **Light**     | **OpenFreeMap Bright (Vector Light)**, OpenStreetMap (Raster)                | Crisp 100% FOSS vector streets & labels; stays light even in Obsidian Dark Mode so Light and Dark stay distinct. |
| **Dark**      | **OpenFreeMap Dark (Vector Dark)**, **VersaTiles Eclipse (Vector Dark)**     | Native 100% FOSS WebGL dark basemaps with **zero CSS `invert()` hack**.                                          |
| **Topo**      | **OpenFreeMap Liberty (Vector Topo)**, OpenTopoMap (Raster), Esri World Topo | Detailed OSM topographic vector and raster styles; stays visually distinct in both light and dark themes.        |
| **Height**    | **Terrain Relief (Esri Hillshade + FOSS Labels)**                            | Esri World Shaded Relief imagery paired with transparent FOSS OpenFreeMap road & place labels.                   |
| **Satellite** | **Satellite Imagery (Esri + FOSS Labels)**, Esri World Imagery               | Esri World Imagery aerial tiles with crisp transparent FOSS OpenFreeMap road/town labels layered on top.         |

---

## 100% Offline `.pmtiles` Vector Basemaps

A single `.pmtiles` file bundles an entire zoom pyramid (`z0`–`z15`) of vector tiles with an internal Hilbert-curve directory index. Map View reads only the exact byte ranges needed for the current viewport (**O(1) RAM**) without starting any local HTTP server.

### Zero-CDN Offline Guarantees

When a `TileSource` has `type: "pmtiles"` (or `offlineOnly: true`):

1. **Strict Allowlist Network Firewall**: `transformRequest` permits ONLY `pmtiles://desktop-fs://...`, `pmtiles://opfs://...`, `pmtiles://vault-mem://...`, `mv-asset://...`, `data:`, and `blob:` URLs — hard-blocking every remote or relative network URL.
2. **Zero-CDN Labels (`TinySDF`)**: Leaving **Local glyphs dir** empty lets MapLibre GL v5 synthesize all Unicode labels locally using system fonts (English, Afrikaans, Dutch, German, isiZulu diacritics, etc.). You may optionally point **Local glyphs dir** to a local folder of SIL-OFL Noto Sans `.pbf` ranges served via per-source isolated `mv-asset://fonts/<rootId>/{fontstack}/{range}.pbf` URLs.
3. **Native Light/Dark Flavors**: `@protomaps/basemaps` generates `light`, `dark`, `grayscale`, `white`, and `black` styles in memory and automatically swaps `light` ↔ `dark` and `white` ↔ `black` when Obsidian switches themes.

### Desktop Setup (`~/Maps/*.pmtiles`)

Store large regional archives **outside** your synced Obsidian vault (for example `~/Maps/highveld-2026.pmtiles`) so Obsidian Sync never attempts to upload 100+ MB binaries:

1. Open **Settings → Map View → Offline Vector Basemaps (PMTiles)**.
2. Under **Add local offline .pmtiles basemap (Desktop)**, enter a name (e.g. `Offline Highveld`), the path (`~/Maps/highveld-2026.pmtiles`), and a Protomaps flavor (`Light`, `Dark`, `Grayscale`, `White`, or `Black`).
3. Click **Add basemap**. Map View streams byte ranges directly via Node `fs.promises.open` with idle-closed file handles.

### Mobile Setup (iOS & Android OPFS)

On mobile devices (where Node `fs` is unavailable and WebViews limit heap RAM):

1. Transfer the `.pmtiles` archive to your phone (AirDrop, Files app, or USB).
2. Open **Settings → Map View → Offline Vector Basemaps (PMTiles)**.
3. Tap **Import .pmtiles...** to copy the archive into device-local **Origin Private File System (OPFS)** storage (`opfs://<filename>.pmtiles`). Map View validates the PMTiles magic header and storage quota upfront, writes atomically via `createWritable()` or an inline Dedicated Web Worker (`createSyncAccessHandle()`) on iOS Safari / WKWebView, and automatically excludes OPFS storage from Obsidian Sync.
4. Map View reads tiles via `File.slice().arrayBuffer()` in O(1) RAM (avoiding iOS WKWebView OOM kills and Capacitor HTTP `206` range bugs).

> Small single-site vault extracts (`≤ 32 MiB`) can also be referenced directly by vault-relative path on mobile; archives larger than `32 MiB` automatically direct you to one-tap OPFS import.

---

## Cutting a Regional `.pmtiles` Extract (FOSS CLI)

Install the open-source [`pmtiles` CLI](https://github.com/protomaps/go-pmtiles) (`BSD-3-Clause`, e.g. `brew install pmtiles`) and extract any bounding box from a Protomaps daily build (`https://maps.protomaps.com/builds/`):

```bash
# Example: Highveld / Gauteng / Mpumalanga corridor (~50–95 MB at z0–z15)
pmtiles extract \
  https://build.protomaps.com/20261205.pmtiles \
  ~/Maps/highveld-corridor.pmtiles \
  --bbox=27.50,-27.20,30.80,-25.20 \
  --maxzoom=15

# Inspect archive metadata & zoom range
pmtiles show ~/Maps/highveld-corridor.pmtiles
```

---

## Multi-Embed WebGL Context Pooling

Notes containing many embedded ` ```mapview ` blocks automatically share a bounded **WebGL Context Pool** (`6` live contexts on Desktop, `4` on Mobile):

- Embedded maps mount lazily via `IntersectionObserver` as they scroll near the viewport.
- When the pool reaches capacity, the least-recently-used off-screen embed captures a lightweight static PNG snapshot into an `<img>` placeholder and frees its WebGL context, seamlessly re-hydrating on scroll-in or touch/click.

---

## Mobile & Desktop Debug Logs

Map View includes a built-in, touch-scrollable debug log viewer so you can inspect errors and lifecycle diagnostics directly on iOS, Android, or Desktop without attaching remote DevTools:

- **Inline Settings viewer**: Enable **Settings → Map View → Advanced → Debug logs (advanced)** to capture verbose lifecycle breadcrumbs and immediately reveal an inline log preview, environment diagnostics block, **Open fullscreen log viewer**, **Copy logs**, and **Clear** controls directly below the toggle. Even while verbose debug logging is off, warnings and errors are still retained and surface a compact **View debug logs** button.
- **Command Palette**: Run **Map View: Show debug logs** from the Command Palette at any time to open the fullscreen log modal with severity filters (`All`, `Errors & warnings`, `Debug & info`) and one-tap clipboard export.
- **Privacy & redaction**: Copied and displayed logs automatically redact API keys, query/header tokens, URL credentials, and secret JSON fields as `[REDACTED]`, while preserving vault note paths and tile/OPFS lifecycle diagnostics for troubleshooting.
