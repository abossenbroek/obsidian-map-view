# Changelog

All notable changes to Map View (Hardened) are documented here. Every feature, fix, or version bump in `manifest.json` / `package.json` must add an entry under the corresponding version heading (verified in CI by `npm run changelog-check`).

---

## 7.1.0 — 2026-12-15

### Added

- **Google-Maps-style Pure-WebGL emoji pins** ([#14](https://github.com/abossenbroek/obsidian-map-view/pull/14)):
    - Dedicated Pure-WebGL2 `2×` HiDPI emoji sprites rendered directly in MapLibre's GPU sprite atlas (`0` DOM markers, `0` SVG overlay paths):
        - **`emoji-pin`** (`36×46` / `44×52` badged, bottom-anchored): Google-Maps teardrop silhouette (`#d63e2a` default) with a crisp white inner well holding native color emoji glyphs.
        - **`emoji`** (`36×36` / `42×42` badged, center-anchored): floating haloed emoji with optional colored accent ring.
    - Full multi-codepoint Unicode support (ZWJ sequences, skin-tone modifiers, regional flags, keycaps, VS16) via `Intl.Segmenter` plus an iOS-WebKit-safe zero-lookbehind grapheme fallback and measure-and-fit font scaling (`fitEmojiFontSize`).
    - **Five emoji input channels**:
        - **YAML frontmatter**: `marker-emoji` / `emoji` and optional `marker-shape: emoji-pin | emoji` with non-destructive persistence (preserves `[lat, lng]` arrays, custom `markerColor`, and unrelated fields).
        - **Inline `geo:` pins**: `emoji:<glyph>` token plus optional leading-emoji auto-detection from pin labels (`autoEmojiFromPinLabel`), deferring to explicit non-preset Display Rules.
        - **GeoJSON layers**: `marker-emoji` / `marker-symbol` / `marker-shape` on Point features plus live emoji legend swatches.
        - **Display Rules UI**: tabbed Emoji Picker in `EditDisplayRuleDialog` with live preview and stock-preset color stripping.
        - **Field Pin Drop (`PinDropSheet`)**: 1-tap quick-field emoji bar and IME-safe custom emoji input with accessible validation hints for both inline and frontmatter pins.
    - Matching bottom vs. center GPU anchors (`MarkerClusterGpuLayer` and `GeoJsonGpuLayer`), exact Popper v2 hover-popup clearance, well-aligned marker labels (clearing corner badges on badged pins), and automatic sprite recovery across `WEBGL_lose_context`.
- **Automated Changelog & Version Parity Gate**: added `scripts/check-changelog.ts` (`npm run changelog-check`) wired into CI and release workflows to verify `manifest.json` / `package.json` version parity and require documented `CHANGELOG.md` entries on every release.

### Testing & Verification

- Added deterministic Mulberry32 adversarial fuzzing suite (`tests/emojiPinsFuzz.test.ts`) and real Headless Chrome WebGL2 CDP simulation (`npm run simulate:emoji`) verifying sprite rasterization, anchor hit-testing, Supercluster split/merge, Popper v2 clearance, label vertical/horizontal alignment, and `WEBGL_lose_context` recovery.

---

## 7.0.0 — 2026-12-13 (untagged master milestones)

> Note: PRs [#4](https://github.com/abossenbroek/obsidian-map-view/pull/4)–[#13](https://github.com/abossenbroek/obsidian-map-view/pull/13) landed on `master` prior to bumping `manifest.json` from `6.2.0` to `7.1.0` and are grouped here for full historical continuity.

### Added

- **Pure-WebGL2 MapLibre GL rendering engine** ([#12](https://github.com/abossenbroek/obsidian-map-view/pull/12)): migrated map rendering, cartographic hatches/fills, flow arrows, and semantic donut clustering to a pure-WebGL2 GPU pipeline with Obsidian-native HUD styling, `oxc-minify` bundle optimization, and strict TypeScript Oxc automation scripts.
- **Hover-popup Safe Corridor, leave grace & Pin toggle** ([#13](https://github.com/abossenbroek/obsidian-map-view/pull/13)): added pointer travel Safe Corridor and hover leave-grace timing so buttons on hover cards remain clickable, Pin toggle to keep a card open, FOV `dist_km` support, and a 10-flow Headless Chrome WebGL2 interaction simulation (`npm run simulate:hover`).
- **100% FOSS vector basemaps & offline PMTiles engine** ([#8](https://github.com/abossenbroek/obsidian-map-view/pull/8)): five vector/hybrid style categories with offline PMTiles archive support.
- **Rich GeoJSON cartography, Layer Manager & camera FOV wedges** ([#7](https://github.com/abossenbroek/obsidian-map-view/pull/7)): multi-layer opacity/visibility controls, camera field-of-view sightline wedges, PinDrop quick-tags, and iOS hardening.
- **Stacked cluster picker & Canvas flow arrows** ([#11](https://github.com/abossenbroek/obsidian-map-view/pull/11)): interactive stacked-pin picker for overlapping coordinates plus performance and security hardening.
- **Mobile debug log viewer & iOS embedded-map hardening** ([#10](https://github.com/abossenbroek/obsidian-map-view/pull/10)).
- **Tooling & Documentation**: migrated linting/formatting to Oxc (`oxlint` + `oxfmt`, [#6](https://github.com/abossenbroek/obsidian-map-view/pull/6)), added behavioral TSDoc + AST `doc-lint` CI ([#4](https://github.com/abossenbroek/obsidian-map-view/pull/4)), and documented v6.2.0 pin-drop, iOS GPS, `listMode`, and `heading` queries ([#5](https://github.com/abossenbroek/obsidian-map-view/pull/5)).

### Fixed

- Guarded `MapContainer` async lifecycle after `onClose()` and cleared remote PMTiles cache on error ([#9](https://github.com/abossenbroek/obsidian-map-view/pull/9)).

---

## 6.2.0

### Added

- **Google Maps–style GPS & thumb pin dropping** ([#2](https://github.com/abossenbroek/obsidian-map-view/issues/2), [#3](https://github.com/abossenbroek/obsidian-map-view/pull/3)):
    - Top-right **Drop GPS pin into note** and **Drop pin on map (pan & aim)** crosshair controls on Main Map View and `listMode` embeds (active when unlocked), plus **"Drop pin here into note"** in the map context menu and long-press under your thumb on unlocked `listMode` embeds / crosshair mode.
    - Non-modal **Pin Drop Bottom Sheet** with inline label, note/dictation input, quick `#tag` chips, live accuracy badge with **Lock** / **Retry GPS lock**, altitude display, drag-to-refine coordinates, Jump to Note, and Delete.
    - **One-tap zero-modal GPS quick-drop** in notes via the top-right note header pin button (**"Drop GPS pin in note"**), the **"Drop GPS pin at cursor"** command (ready for the Obsidian Mobile toolbar), and the **"Drop GPS pin here"** editor context menu item.
- **Interactive `listMode` & `connectOrder` embedded maps**:
    - `"listMode": true` binds an embedded map to its containing note (and optional `heading:"..."` section) with pin-drop controls, tap-to-edit markers, and long-press pin dropping.
    - `"connectOrder": true` draws a dashed polyline connecting inline pins from the same note in document order.
    - **"Insert interactive list map for this note"** command and **"View list on interactive map (N pin(s))"** editor context menu item to convert a note or heading's location list into an embedded `listMode` map in one tap.
- **`heading:"..."` query operator**: filter inline markers by their immediate enclosing Markdown heading (case-insensitive exact match with escaped-quote support).
- **Adjacent notes and inline `#tags` parsing**: plain-text notes written after `[label](geo:lat,lng)` on the same line are displayed in marker popups, and adjacent `#tags` are captured on the pin line alongside existing `tag:name` syntax.
- **Zoom-scale accuracy circles**: color-coded geodesic circles for GPS accuracy tiers (`<= 15 m` green, `<= 60 m` yellow, `< 1000 m` red dashed, `>= 1000 m` purple dashed) and an 18 px blue dashed touch-precision circle for thumb/crosshair pins.
- **New GPS & Pin-Drop settings**: **Show GPS pin-drop button in note header**, **Quick pin label format** (`Timestamp (HH:mm)`, `Sequential (Pin 1, Pin 2...)`, `Blank`), **Insert quick GPS pins as Markdown bullets**, and **Show accuracy circle on map**.
- A new `distancefrom` query operator.
- New CLI commands for running queries and calculating routes, especially for usage in conjunction with an LLM.
- Geosearch CLI can return Google Places fields to give agents access to ratings, opening hours, etc.

### Improved

- **iOS progressive high-accuracy GPS acquisition**: replaced one-shot `getCurrentPosition` with progressive `watchPosition({ enableHighAccuracy: true, maximumAge: 0 })` to converge past coarse cell/Wi-Fi fixes (`<= 12 m` early lock, 7 s refinement window, 3 s warm-cache fast-path, `>= 3 m/s` driving auto-lock, stale/invalid reading filtering, and iOS Approximate Location `>= 1 km` warning).

### Fixed

- Fixed issues with saving a new default preset and a few other UI quirks.

---

## 6.1.4

### Added

- Added Obsidian CLI support that enable agents to use Map View for adding geolocations to your notes, [see here](https://esm7.github.io/obsidian-map-view/cli) for more information.
- Changed internal links to the new [documentation site](https://esm7.github.io/obsidian-map-view/).

---

## 6.1.3

### Fixed

- GPX registration causing plugin crashes (critical fix).
- Issue [#385](https://github.com/esm7/obsidian-map-view/issues/385).
- Issue [#383](https://github.com/esm7/obsidian-map-view/issues/383).

### Internal

- Long-overdue addition of unit tests for many low-level plugin functions.

---

## 6.1.2

### Added

- Auto-add current GPS location to notes on mobile (e.g. daily notes). See [GPS Support](https://esm7.github.io/obsidian-map-view/gps-support/).
- Icons added to Map View's registered commands for better visibility in the mobile toolbar.

---

## 6.1.1

### Fixed

- Issues with embedded maps ([#372](https://github.com/esm7/obsidian-map-view/issues/372)).

---

## 6.1.0

### Added

- **Real-time GPS location support** using Obsidian Mobile 1.11's new location permissions:
    - Map View now shows your current location.
    - "Follow my location" toggle to pan the map as you move (available in View drop-down and Bases settings).
    - All GPS commands revised to use the new location permissions.
- Moving indicator shown when Map View opens before fully loading.

### Deprecated

- The Geo-Helper app is now obsolete and unsupported (superseded by native GPS support on mobile).

### Notes

- Desktop GPS support (Linux, Windows, Mac) is not yet available. Vote for it [here](https://forum.obsidian.md/t/geolocation-ability-in-desktop-app/109686).

---

## 6.0.5

### Fixed

- Issue [#367](https://github.com/esm7/obsidian-map-view/issues/367).

---

## 6.0.4

### Fixed

- Emoji support in tag names ([#348](https://github.com/esm7/obsidian-map-view/issues/348)).
- Plugin removing blank lines in note embeds ([#368](https://github.com/esm7/obsidian-map-view/issues/368)).
- Some cases where marker rules could disappear on upgrade ([#359](https://github.com/esm7/obsidian-map-view/issues/359)).

---

## 6.0.3

### Fixed

- Display rules with empty queries no longer allowed for non-preset rules ([#359](https://github.com/esm7/obsidian-map-view/issues/359)).
- `location` property no longer set to type `multitext` ([#358](https://github.com/esm7/obsidian-map-view/issues/358)).
- Map View embeds through Bases now work correctly; added Embedded Height control.

---

## 6.0.2

### Fixed

- Issue [#354](https://github.com/esm7/obsidian-map-view/issues/354).

---

## 6.0.1

### Fixed

- Issue [#352](https://github.com/esm7/obsidian-map-view/issues/352).

---

## 6.0.0

This is a major release with significant new features, fixes, and **breaking changes**.

### Breaking Changes

::: warning Read before upgrading

- **Google Places API:** This version upgrades to Google's new Places API (introduced 2025). Existing credentials may need to be updated. See the [migration guide](https://esm7.github.io/obsidian-map-view/search/#migrating-to-google-places-api-new).
- **Google Places Templates:** Field names changed in the new Places API — re-add them in plugin settings.
- **OpenStreetMap geocoding:** An email address is now required in the plugin configuration due to OSM usage restrictions.
- **Configuration file is not backwards-compatible.** Back up `VAULT_DIR/.obsidian/plugins/obsidian-map-view/data.json` before upgrading if needed.
:::

### Added

- **[Paths](https://esm7.github.io/obsidian-map-view/paths/)** — support for stand-alone path files (GPX, KML, TCX, GeoJSON) and inline GeoJSON paths within notes.
- **[Display Rules](https://esm7.github.io/obsidian-map-view/display-rules/)** — complete redesign of "marker rules" into a more powerful query-based system for both markers and paths.
- **[Routing](https://esm7.github.io/obsidian-map-view/routing/)** — built-in route calculation using the GraphHopper API (driving, cycling, walking).
- **[Badges](https://esm7.github.io/obsidian-map-view/display-rules/#marker-badges)** — small corner indicators that can be added to markers via display rules.
- **Edit Mode** — complete new interface for adding and modifying markers and paths directly from the map.
- **[Obsidian Bases view](https://esm7.github.io/obsidian-map-view/bases-view/)** — experimental integration with Obsidian Bases.
- `opacity` as a marker icon property.
- "Only one controls section open at a time" setting (default: on).
- "Show native Obsidian popup on marker hover" option (returned by popular request).
- Modifying notes now properly updates markers according to the active filter.
- Query tag suggestions now only show tags present on the current map.
- "Focus current note in Map View" command.

### Improved

- Major performance improvements — Map View opens nearly instantly after initial load; filtering is much faster.

### Fixed

- Obsidian's new "always focus new tab" setting is now respected.
- Fix for [#308](https://github.com/esm7/obsidian-map-view/issues/308) (thanks @edzillion!).
- Inline location bug on iOS ([#301](https://github.com/esm7/obsidian-map-view/issues/301)).
- Context menu 'open in' fix for Reading View ([#326](https://github.com/esm7/obsidian-map-view/issues/326)).
- File-menu event not properly registered to the plugin ([#327](https://github.com/esm7/obsidian-map-view/issues/327)).
- `autoFit` state flag of embedded maps now works more consistently.
- Map View now sets the `location` property type to List, preventing Obsidian from corrupting it.
