# Obsidian Map View (Hardened Fork — `abossenbroek-map-view`)

> **Fork Note**: This repository is a security-hardened, CartoDB-free fork of `esm7/obsidian-map-view` using distinct plugin ID `abossenbroek-map-view` so Obsidian Community Store updates never overwrite it. Because it registers the standard `mapview` code-block processor, `map` view type, and `obsidian://mapview` protocol handler, **disable upstream `obsidian-map-view` before enabling this plugin**. Note also that custom GraphHopper `routingGraphHopperExtra` JSON fields are applied before core routing fields (`profile`, `points`, `instructions`, `points_encoded`, `elevation`) and cannot override them.

[!["Buy Me A Coffee"](https://www.buymeacoffee.com/assets/img/custom_images/orange_img.png)](https://www.buymeacoffee.com/esm7)

An **interactive map plugin** for [Obsidian.md](https://obsidian.md/) that transforms your notes into a personal geographic information system (GIS).

![](docs/img/sample.png)

## Network & Privacy Disclosure

All outbound network requests are limited to the services below—there is **no telemetry, analytics, or background vault exfiltration**.

| Feature                      | Endpoints                                                                                                                              | Trigger                                                                                  | Data Sent & Safeguards                                                                                                                                                                                                                                               |
| ---------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Map tiles**                | `tile.openstreetmap.org`, `a.tile.opentopomap.org`, `server.arcgisonline.com`, or user-configured `mapSources` (zero CartoDB defaults) | Automatic when rendering uncached map viewports or during explicit offline download jobs | Viewport tile coordinates (`z/x/y`) and IP only — zero note text, filenames, or tags                                                                                                                                                                                 |
| **Geocoding**                | `nominatim.openstreetmap.org` (requires configured email) or `places.googleapis.com` (`X-Goog-Api-Key` header)                         | Explicit search/convert commands or typing inside an empty `[label](geo:)` link          | Search query + required email (Nominatim), or query + current map-center `locationBias` & field mask from map search (Google Places); URLs, existing geolinks with coordinates, and raw coordinates never leave the device; Google Maps `<script>` injection removed |
| **Routing**                  | `graphhopper.com`                                                                                                                      | Explicit "Route to point" or CLI `mv-calc-route` commands                                | Origin/destination coordinates and API key (redacted from logs and errors)                                                                                                                                                                                           |
| **Custom `fetch` URL rules** | User-configured URLs (none enabled by default)                                                                                         | Explicit convert/paste/search actions only (never on editor right-click)                 | HTTPS-only with best-effort client-side private/loopback/internal IP & hostname guard (does not intercept DNS rebinding or server-side HTTP redirects inside Obsidian's `requestUrl`)                                                                                |

API keys are password-masked in settings and stored in `<configDir>/plugins/abossenbroek-map-view/data.json` (review Obsidian Sync plugin-settings sync if storing keys).

## What It Does

Map View searches your notes for geolocations and paths, places them on an interactive map, and gives you powerful tools to interact with them:

- Add locations from a search, from the map, from external mapping services, or from your device's GPS.
- View paths in GeoJSON, GPX, KML and TCX formats.
- Draw locations and shapes on the map using Edit Mode.
- Calculate routes between points (driving, cycling, walking).
- Customize marker icons, badges, colors, and path styles using display rules.
- Query and filter markers with a powerful boolean query language.
- Embed live maps in notes.
- Save maps for offline usage.
- Integrate with Obsidian Bases.

![](docs/img/edit-mode.gif)

## Documentation

**Full documentation:** [esm7.github.io/obsidian-map-view](https://esm7.github.io/obsidian-map-view/)

- [Quick Start](https://esm7.github.io/obsidian-map-view/quick-start/)
- [Location Formats](https://esm7.github.io/obsidian-map-view/location-formats/)
- [Queries](https://esm7.github.io/obsidian-map-view/queries/)
- [Display Rules](https://esm7.github.io/obsidian-map-view/display-rules/)
- [Changelog](https://esm7.github.io/obsidian-map-view/changelog/)

## Installation

Install Map View from the Obsidian Community Plugins store: search for **"Map View"** and click Install.

## Support

If you find Map View useful, please consider [buying me a coffee](https://www.buymeacoffee.com/esm7).

For bugs and feature requests, open an issue [here](https://github.com/esm7/obsidian-map-view/issues).
