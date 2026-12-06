# Rich Cartography & GeoJSON Styling

Map View supports per-feature **Simplestyle v1.1.0** styling plus an extended cartographic specification for GeoJSON layers, SVG polygon hatching, directional flow arrowheads, semantic donut clusters, interactive layer management, auto-generated legends, and geodesic camera FOV sightlines.

## Per-Feature GeoJSON Properties

Every GeoJSON `Feature.properties` dictionary is strictly sanitized (colors validated against an XSS-safe CSS allowlist; numbers clamped; dasharrays validated) and resolved per feature:

| Property                           | Type / Values                                                                                                       | Effect                                                                                         |
| :--------------------------------- | :------------------------------------------------------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------- |
| `stroke`, `display_color`, `color` | CSS color                                                                                                           | Line or polygon outline color                                                                  |
| `stroke-width`                     | `0.5`–`20`                                                                                                          | Stroke width in pixels (default `2.5` for lines, `1.8` for polygons)                           |
| `stroke-opacity`                   | `0`–`1`                                                                                                             | Stroke opacity                                                                                 |
| `stroke-dasharray`                 | `'solid'`, `'dashed'`, `'dotted'`, `'dash-dot'`, `'long-dash'`, `'rail-ticks'`, or numeric string (e.g. `'6 4'`)    | Stroke dash pattern                                                                            |
| `stroke-linecap`                   | `'butt'`, `'round'`, `'square'`                                                                                     | Stroke cap shape                                                                               |
| `fill`                             | CSS color                                                                                                           | Polygon fill color (defaults to `stroke`)                                                      |
| `fill-opacity`                     | `0`–`1`                                                                                                             | Polygon fill opacity (default `0.14` so stacked polygons stay legible)                         |
| `fill-pattern`                     | `'none'`, `'diagonal-ne'`, `'diagonal-nw'`, `'crosshatch'`, `'horizontal'`, `'vertical'`, `'dots'`, `'sparse-dots'` | Zero-dependency SVG `<pattern>` hatch or stipple fill                                          |
| `fill-pattern-color`               | CSS color                                                                                                           | Override color for hatch lines or stipple dots                                                 |
| `fill-pattern-opacity`             | `0`–`1`                                                                                                             | Hatch/stipple opacity (default `0.55`)                                                         |
| `fill-pattern-spacing`             | `4`–`32`                                                                                                            | Pattern tile spacing in pixels (default `10`)                                                  |
| `flow-direction`                   | `'none'`, `'forward'`, `'backward'`, `'both'`                                                                       | Zoom-responsive SVG directional chevrons along polylines                                       |
| `arrow-spacing-px`                 | `24`–`300`                                                                                                          | Screen pixel spacing between chevrons (default `80`)                                           |
| `arrow-size`                       | `4`–`20`                                                                                                            | Chevron size in pixels (default `8`)                                                           |
| `edge-label`                       | String                                                                                                              | Label pill placed along a polyline or closed ring arc                                          |
| `edge-label-position`              | `'auto'`, `'center'`, `'N'`, `'NE'`, `'E'`, `'SE'`, `'S'`, `'SW'`, `'W'`, `'NW'`                                    | Placement along line or ring (`'auto'` uses `'NE'` on closed rings)                            |
| `marker-shape`                     | `'pin'`, `'circle'`, `'dot'`, `'diamond'`, `'triangle'`, `'square'`, `'ring'`, `'crosshair'`, `'none'`              | GeoJSON `Point` icon geometry (`role: "trajectory_node"` auto-defaults to non-clustered `dot`) |
| `marker-color`                     | CSS color                                                                                                           | Point marker primary color                                                                     |
| `marker-symbol`                    | String                                                                                                              | Font Awesome icon name (`fa-...`), short text, or emoji                                        |
| `marker-size`                      | `'small'`, `'medium'`, `'large'`, or number                                                                         | Point size/radius in pixels                                                                    |
| `marker-cluster`                   | `'auto'`, `'always'`, `'never'`                                                                                     | Only `'always'` joins the global marker cluster group                                          |
| `layer-group`                      | String                                                                                                              | Sub-layer name in the Layer Manager (falls back to `corridor_class`, `scenario_id`, `role`)    |
| `legend-label`                     | String                                                                                                              | Custom row text in the Cartographic Legend                                                     |
| `interactive`                      | Boolean                                                                                                             | Set `false` on background halos so clicks fall through to underlying lines/pins                |

## Layer Manager & Cartographic Legend

Expand the **Layers** section in the Map View control panel to:

- Toggle visibility of entire `.geojson` files or individual sub-groups (`layer-group` / `corridor_class` / `scenario_id` / `role`),
- Adjust per-layer opacity (`10%`–`100%`),
- Suppress all GeoJSON point features with **Hide GeoJSON points**,
- Enable **Camera FOV sightlines** or pin the floating bottom-left **Cartographic Legend**.

These controls persist inside embedded ` ```mapview ` code blocks via optional `MapState` fields (`hiddenLayers`, `layerOpacities`, `hideGeoJsonPoints`, `showLegend`, `showCameraFovs`).

## Camera Sightlines & FOV Wedges

Map View calculates rectilinear horizontal field of view (`HFOV = 2 * atan(gate / (2 * f))`) and geodesic WGS84 destination arcs for four fieldwork camera formats:

| Format    | Usable Gate (`W × H mm`) | Examples                                             |
| :-------- | :----------------------- | :--------------------------------------------------- |
| `4x5`     | `120 × 95`               | `90 mm`: 67.4° · `150 mm`: 43.6° · `300 mm`: 22.6°   |
| `6x7`     | `70 × 56`                | `150 mm`: 26.3°                                      |
| `iq3-100` | `53.7 × 40.4`            | `150 mm`: 20.3°                                      |
| `35mm`    | `36 × 24`                | `600 mm`: 3.44° · `800 mm`: 2.58° · `1200 mm`: 1.72° |

Enable **Camera FOV sightlines** in the Layers panel to auto-render FOV cones from GeoJSON or frontmatter properties (`fov_bearing_deg`, `fov_angle_deg`, `fov_range_km`, `camera_format`, `focal_length_mm`, or studio fieldwork keys `bearing_to_secunda_deg`, `dist_to_secunda_km`, `recommended_4x5_lens_mm`, `primary_lens_4x5_fov_deg`), or use **Draw FOV wedge** in Edit Mode to place a two-click geodesic FOV wedge directly into a note or standalone `.geojson` file.

## Pin-Drop Quick Tags

Configure **Pin-drop quick tags** under Settings → Map View to prioritize your fieldwork tags inside the Pin Drop bottom sheet. Suggestions follow a strict 5-tier priority order — active pin tags → configured `pinDropQuickTags` → tags on other pins in the current note or active map view → tags referenced in Display Rules → built-in defaults — preventing unrelated vault tags from cluttering the sheet.
