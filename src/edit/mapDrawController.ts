/**
 * @module edit/mapDrawController
 *
 * Lean, Pure-WebGL MapLibre GL v5 interactive draw & vertex-editing controller
 * replacing every legacy `leaflet-geoman` call with zero Leaflet dependencies.
 *
 * @remarks
 * Key capabilities and behavioral invariants:
 * - **Interactive Draw Modes**: `'point'`, `'line'`, `'polygon'`, `'rectangle'`,
 *   `'circle'` (64-vertex WGS84 geodesic ring with click-or-drag radius), and `'fov'`
 *   (2-click geodesic camera tripod -> target sightline wedge with optical metadata).
 *   Polygon draws auto-close in RFC 7946 CCW order via {@link ensureClosedCcwRing}.
 * - **Live GPU Vertex Editing (`startEditingFeature`)**: renders editable `Point`,
 *   `LineString`, and `Polygon` geometries into declarative MapEngine sources
 *   (`mv-edit-preview`, `mv-edit-vertices`, `mv-edit-midpoints`) with 60 FPS vertex
 *   dragging, midpoint segment splitting (`pointerdown` on a midpoint splices a new
 *   vertex at `afterIndex + 1` and immediately begins dragging it), and single
 *   right-click (`contextmenu`) or `Alt+Click` vertex deletion with strict
 *   minimum-vertex guards (`3` for `Polygon`, `2` for `LineString`, `1` for `Point`).
 * - **Locked-Map-Safe `dragPan` Suspend/Restore**: `suspendDragPan()` checks both
 *   `mapEngine.isLocked?.()` and `dragPan.isEnabled?.()` before temporarily disabling
 *   `dragPan` during a handle drag, and `restoreDragPan()` refuses to re-enable
 *   `dragPan` if the map was already locked or became locked mid-drag.
 * - **Detachment-Safe Popout Cleanup & Realm-Safe Events**: stores the exact window
 *   realm in `activeDrag.dragWindow` (for `pointermove`/`pointerup`/`pointercancel`/`blur`)
 *   and `suppressClickTimerWin` (for the 80 ms post-drag click-suppression timer) so
 *   teardown works cleanly even after a popout container is detached, and uses a
 *   realm-safe structural `isMouseEventLike` check rather than `instanceof MouseEvent`.
 * - **Marker Drag Mode (`startDraggingMarker`)**: drags any note/file marker
 *   to a new WGS84 coordinate directly on the WebGL canvas.
 * - **Obsidian-Themed Toolbar (`MvEditDrawToolbar`)**: popout-safe MapLibre
 *   `IControl` using Lucide icons (`map-pin`, `spline`, `pentagon`, `square`,
 *   `circle`, `video`, `pencil`, `check`, `x`).
 */

import type {
    Feature,
    FeatureCollection,
    Geometry,
    LineString,
    Point,
    Polygon,
    Position,
} from 'geojson';
import type {
    ControlPosition,
    IControl,
    LayerSpecification,
    Map as MapLibreMap,
    MapGeoJSONFeature,
    PointLike,
    QueryRenderedFeaturesOptions,
    SourceSpecification,
} from 'maplibre-gl';
import { Platform, setIcon } from 'obsidian';
import type {
    MapEngineEventHandler,
    MapLibreEngineInstanceLike,
} from 'src/engine/mapEngine';
import { isolateMapEvents } from 'src/engine/mapHudControls';
import { GeoLatLng, type GeoPoint2D, type LatLngInput } from 'src/geo/latLng';

/** IUGG WGS84 mean Earth radius in kilometers (`6371.0088 km`). */
export const DRAW_EARTH_RADIUS_KM = 6371.0088;

/** Default number of perimeter vertices generated for drawn geodesic circles. */
export const DEFAULT_CIRCLE_VERTICES = 64;

/** Default number of far-arc segments generated for drawn camera FOV wedges. */
export const DEFAULT_FOV_ARC_STEPS = 24;

/** MapEngine overlay source ID for active draw/edit geometry preview. */
export const EDIT_PREVIEW_SOURCE_ID = 'mv-edit-preview';

/** MapEngine overlay source ID for interactive draggable vertex handles. */
export const EDIT_VERTICES_SOURCE_ID = 'mv-edit-vertices';

/** MapEngine overlay source ID for translucent segment midpoint insertion handles. */
export const EDIT_MIDPOINTS_SOURCE_ID = 'mv-edit-midpoints';

/** MapEngine overlay layer ID for polygon fill preview. */
export const EDIT_PREVIEW_FILL_LAYER_ID = 'mv-edit-preview-fill';

/** MapEngine overlay layer ID for line/outline preview. */
export const EDIT_PREVIEW_LINE_LAYER_ID = 'mv-edit-preview-line';

/** MapEngine overlay layer ID for point/origin preview. */
export const EDIT_PREVIEW_POINT_LAYER_ID = 'mv-edit-preview-point';

/** MapEngine overlay layer ID for white-haloed accent vertex circles. */
export const EDIT_VERTICES_LAYER_ID = 'mv-edit-vertices';

/** MapEngine overlay layer ID for translucent segment midpoint circles. */
export const EDIT_MIDPOINTS_LAYER_ID = 'mv-edit-midpoints';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DEFAULT_ACCENT_COLOR = '#d97706';
const DEFAULT_SNAP_CLOSE_PX = 12;
const DUPLICATE_CLICK_THRESHOLD_PX = 2;

/** Supported camera sensor/film formats for 2-click FOV wedge drawing. */
export type DrawCameraFormat = '4x5' | '6x7' | 'iq3-100' | '35mm';

const CAMERA_GATE_WIDTH_MM: Record<DrawCameraFormat, number> = {
    '4x5': 120,
    '6x7': 70,
    'iq3-100': 53.7,
    '35mm': 36,
};

/** Interactive geometry creation tool modes. */
export type DrawShapeMode =
    | 'point'
    | 'line'
    | 'polygon'
    | 'rectangle'
    | 'circle'
    | 'fov';

/** Full state-machine mode of {@link MapDrawController}. */
export type DrawMode = 'idle' | DrawShapeMode | 'edit' | 'drag-marker';

/** GeoJSON geometry types supported by interactive vertex editing. */
export type EditableGeometry = Point | LineString | Polygon;

/**
 * Optical configuration used when drawing a 2-click camera FOV wedge.
 */
export interface DrawFovOptions {
    /** Camera film/sensor format (default `'4x5'`). */
    cameraFormat?: DrawCameraFormat;
    /** Lens focal length in millimeters (default `150`). */
    focalLengthMm?: number;
    /** Explicit horizontal FOV angle in degrees (overrides pinhole derivation when finite and in `(0, 175)`). */
    fovAngleDeg?: number;
    /** Accent CSS color applied to wedge stroke & fill (default `'#d97706'`). */
    color?: string;
    /** Number of far-arc segments (default `24`). */
    arcSteps?: number;
}

/**
 * Options passed to {@link MapDrawController.startEditingFeature}.
 */
export interface EditFeatureOptions {
    /** Optional feature identifier passed back to commit/change callbacks. */
    featureId?: string | number;
    /** Optional callback invoked live on every pointermove frame while dragging a vertex. */
    onChange?: (feature: Feature<EditableGeometry>) => void;
    /** Optional callback invoked whenever a vertex drag, midpoint insert, vertex delete, or `Enter` commits an update. */
    onCommit?: (feature: Feature<EditableGeometry>) => void;
    /** Optional callback invoked if the user cancels editing with `Escape`. */
    onCancel?: (originalFeature: Feature<EditableGeometry>) => void;
}

/**
 * Structural subset of {@link MapEngine} required by {@link MapDrawController}.
 */
export interface DrawMapEngineLike {
    /** Return the DOM container element hosting the WebGL map. */
    getContainerElement(): HTMLElement | null;
    /** Subscribe to a MapLibre map event. */
    on(event: string, fn: MapEngineEventHandler): void;
    /** Unsubscribe from a MapLibre map event. */
    off(event: string, fn: MapEngineEventHandler): void;
    /** Project a geographic coordinate to container CSS pixels. */
    project(latLng: LatLngInput): GeoPoint2D;
    /** Unproject a container CSS pixel coordinate to WGS84. */
    unproject(pt: GeoPoint2D | [number, number]): GeoLatLng;
    /** Query rendered GPU features at a screen point or bounding box. */
    queryRenderedFeatures(
        pointOrBox?: PointLike | [PointLike, PointLike],
        opts?: QueryRenderedFeaturesOptions,
    ): MapGeoJSONFeature[];
    /** Register or update a declarative overlay source. */
    setOverlaySource(id: string, spec: SourceSpecification): void;
    /** Remove a declarative overlay source. */
    removeOverlaySource(id: string): void;
    /** Replace GeoJSON data on a declarative overlay source. */
    setGeoJsonData(id: string, data: GeoJSON.GeoJSON): void;
    /** Register or replace a declarative overlay layer. */
    addOverlayLayer(layerSpec: LayerSpecification, beforeId?: string): void;
    /** Remove a declarative overlay layer. */
    removeOverlayLayer(id: string): void;
    /** Add a MapLibre `IControl`. */
    addControl(ctrl: IControl, pos?: ControlPosition): void;
    /** Remove a MapLibre `IControl`. */
    removeControl(ctrl: IControl): void;
    /** Return the live underlying MapLibre instance, or `null` when evicted. */
    getRawMap(): MapLibreEngineInstanceLike | null;
    /** Optional check returning whether interactive map navigation is locked. */
    isLocked?(): boolean;
}

/**
 * Configuration options for {@link MapDrawController}.
 */
export interface MapDrawControllerOptions {
    /** Accent color for preview lines, polygon fills, and vertex handles (default `'#d97706'`). */
    accentColor?: string;
    /** Pixel radius for snapping a polygon's final click onto its opening vertex (default `12`). */
    snapClosePx?: number;
    /** Default camera optical settings for `'fov'` draw mode. */
    fovOptions?: DrawFovOptions;
    /** Invoked when a newly drawn shape is committed. */
    onCreate?: (feature: Feature<Geometry>, shape: DrawShapeMode) => void;
    /** Invoked when an edited feature is committed (vertex drop, midpoint insert, vertex delete, or confirm). */
    onEdit?: (feature: Feature<EditableGeometry>) => void;
    /** Invoked whenever the controller switches {@link DrawMode}. */
    onModeChange?: (mode: DrawMode, prevMode: DrawMode) => void;
    /** Invoked when the user cancels an active draw, edit, or marker drag via `Escape` or toolbar cancel. */
    onCancel?: (cancelledMode: DrawMode) => void;
    /** Optional hook invoked when the user clicks the toolbar's Edit (`pencil`) button while idle. */
    onRequestEditMode?: () => void;
    /** Explicit mobile sizing override forwarded to {@link MvEditDrawToolbar}. */
    isMobile?: boolean;
}

/**
 * Configuration options for {@link MvEditDrawToolbar}.
 */
export interface MvEditDrawToolbarOptions {
    /** Active controller mode accessor. */
    getMode: () => DrawMode;
    /** Callback invoked when the user clicks a shape draw tool button. */
    onSelectShape: (shape: DrawShapeMode) => void;
    /** Callback invoked when the user clicks the vertex-edit (`pencil`) toggle button. */
    onToggleEdit: () => void;
    /** Callback invoked when the user clicks Confirm (`check`). */
    onConfirm: () => void;
    /** Callback invoked when the user clicks Cancel (`x`). */
    onCancel: () => void;
    /** Default corner placement (default `'top-right'`). */
    defaultPosition?: ControlPosition;
    /** Explicit mobile layout override; defaults to Obsidian's `Platform.isMobile`. */
    isMobile?: boolean;
}

interface MapPointerEventLike {
    point?: { x: number; y: number };
    lngLat?: { lng: number; lat: number };
    originalEvent?: Event;
    preventDefault?: () => void;
}

interface ActiveEditSession {
    originalFeature: Feature<EditableGeometry>;
    geometryType: EditableGeometry['type'];
    vertices: [number, number][];
    holes: Position[][];
    properties: Record<string, unknown>;
    id?: string | number;
    options: EditFeatureOptions;
}

interface ActiveMarkerDragSession {
    markerId: string;
    initialCoord: GeoLatLng;
    currentCoord: GeoLatLng;
    onDrop: (coord: GeoLatLng, markerId: string) => void;
}

interface ActiveHandleDrag {
    kind: 'edit-vertex' | 'marker' | 'circle-radius';
    vertexIndex: number;
    disabledDragPan: boolean;
    dragWindow: Window | null;
}

const EMPTY_FC: FeatureCollection = {
    type: 'FeatureCollection',
    features: [],
};

// ============================================================================
// Pure Geodesic & RFC 7946 Geometry Helpers (Zero Leaflet)
// ============================================================================

/**
 * Normalize a compass bearing in degrees into `[0, 360)`.
 * @param deg Input bearing in degrees.
 * @returns Normalized azimuth in `[0, 360)`.
 */
export function normalizeDrawBearingDeg(deg: number): number {
    if (!Number.isFinite(deg)) return 0;
    const mod = deg % 360;
    return mod < 0 ? mod + 360 : mod;
}

/**
 * Compute horizontal field-of-view angle in degrees from a camera format and focal length
 * using the rectilinear pinhole formula `2 * atan(gateWidthMm / (2 * focalLengthMm))`.
 * @param format Camera sensor/film format.
 * @param focalLengthMm Positive lens focal length in millimeters.
 * @returns Horizontal FOV angle in degrees.
 */
export function computeDrawHorizontalFovDeg(
    format: DrawCameraFormat,
    focalLengthMm: number,
): number {
    const safeFocal =
        Number.isFinite(focalLengthMm) && focalLengthMm > 0
            ? focalLengthMm
            : 150;
    const gateWidth =
        CAMERA_GATE_WIDTH_MM[format] ?? CAMERA_GATE_WIDTH_MM['4x5'];
    return 2 * Math.atan(gateWidth / (2 * safeFocal)) * RAD_TO_DEG;
}

/**
 * Compute the WGS84 spherical geodesic destination coordinate given an origin,
 * initial true bearing (degrees clockwise from North), and distance in kilometers.
 * @param origin Origin coordinate.
 * @param bearingDeg Initial azimuth in degrees clockwise from True North.
 * @param distanceKm Great-circle distance in kilometers.
 * @returns Destination {@link GeoLatLng}.
 */
export function geodesicDestination(
    origin: LatLngInput,
    bearingDeg: number,
    distanceKm: number,
): GeoLatLng {
    const from = GeoLatLng.from(origin);
    const phi1 = from.lat * DEG_TO_RAD;
    const lambda1 = from.lng * DEG_TO_RAD;
    const theta = normalizeDrawBearingDeg(bearingDeg) * DEG_TO_RAD;
    const delta = Math.max(0, distanceKm) / DRAW_EARTH_RADIUS_KM;

    const sinPhi1 = Math.sin(phi1);
    const cosPhi1 = Math.cos(phi1);
    const sinDelta = Math.sin(delta);
    const cosDelta = Math.cos(delta);

    const sinPhi2 = sinPhi1 * cosDelta + cosPhi1 * sinDelta * Math.cos(theta);
    const phi2 = Math.asin(Math.max(-1, Math.min(1, sinPhi2)));
    const y = Math.sin(theta) * sinDelta * cosPhi1;
    const x = cosDelta - sinPhi1 * Math.sin(phi2);
    const lambda2 = lambda1 + Math.atan2(y, x);

    const destLng = ((lambda2 * RAD_TO_DEG + 540) % 360) - 180;
    return new GeoLatLng(phi2 * RAD_TO_DEG, destLng);
}

/**
 * Compute great-circle Haversine distance (km), forward initial bearing (`[0, 360)`),
 * and true reverse back azimuth (`[0, 360)`) between two WGS84 coordinates.
 * @param origin Starting coordinate.
 * @param target Destination coordinate.
 * @returns Geodesic `distanceKm`, `bearingDeg`, and `backAzimuthDeg`.
 */
export function geodesicBearingAndDistance(
    origin: LatLngInput,
    target: LatLngInput,
): { distanceKm: number; bearingDeg: number; backAzimuthDeg: number } {
    const from = GeoLatLng.from(origin);
    const to = GeoLatLng.from(target);

    const phi1 = from.lat * DEG_TO_RAD;
    const phi2 = to.lat * DEG_TO_RAD;
    const dPhi = (to.lat - from.lat) * DEG_TO_RAD;
    const dLambda = (to.lng - from.lng) * DEG_TO_RAD;

    const sinHalfLat = Math.sin(dPhi / 2);
    const sinHalfLng = Math.sin(dLambda / 2);
    const a =
        sinHalfLat * sinHalfLat +
        Math.cos(phi1) * Math.cos(phi2) * sinHalfLng * sinHalfLng;
    const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
    const distanceKm = DRAW_EARTH_RADIUS_KM * c;

    const y = Math.sin(dLambda) * Math.cos(phi2);
    const x =
        Math.cos(phi1) * Math.sin(phi2) -
        Math.sin(phi1) * Math.cos(phi2) * Math.cos(dLambda);
    const bearingDeg = normalizeDrawBearingDeg(Math.atan2(y, x) * RAD_TO_DEG);

    const revY = Math.sin(-dLambda) * Math.cos(phi1);
    const revX =
        Math.cos(phi2) * Math.sin(phi1) -
        Math.sin(phi2) * Math.cos(phi1) * Math.cos(-dLambda);
    const backAzimuthDeg = normalizeDrawBearingDeg(
        Math.atan2(revY, revX) * RAD_TO_DEG,
    );

    return { distanceKm, bearingDeg, backAzimuthDeg };
}

/**
 * Round a `[lng, lat]` coordinate pair to 6 decimal places (~0.11 m precision).
 * @param lng Longitude in degrees.
 * @param lat Latitude in degrees.
 * @returns Rounded `[lng, lat]` tuple.
 */
function roundLngLat(lng: number, lat: number): [number, number] {
    return [Number(lng.toFixed(6)), Number(lat.toFixed(6))];
}

/**
 * Compute twice the signed planar shoelace area of a closed `[lng, lat]` ring.
 * Positive values indicate counter-clockwise (RFC 7946 exterior) winding.
 * @param ring Closed ring of `[lng, lat]` positions.
 * @returns Signed double area (`> 0` for CCW, `< 0` for CW).
 */
function signedRingArea2(ring: readonly Position[]): number {
    let sum = 0;
    for (let i = 0; i < ring.length - 1; i++) {
        const a = ring[i];
        const b = ring[i + 1];
        sum += (b[0] - a[0]) * (b[1] + a[1]);
    }
    // Note: shoelace formula using (x2 - x1)*(y2 + y1) is negative for CCW and positive for CW.
    return -sum;
}

/**
 * Close an open list of `[lng, lat]` exterior vertices and enforce RFC 7946
 * §3.1.6 counter-clockwise exterior ring winding.
 * @param vertices Unclosed exterior vertices (`length >= 3`).
 * @returns Closed CCW ring (`length === vertices.length + 1`).
 */
export function ensureClosedCcwRing(
    vertices: readonly [number, number][],
): [number, number][] {
    const cleaned: [number, number][] = vertices.map(([lng, lat]) =>
        roundLngLat(lng, lat),
    );
    if (cleaned.length === 0) return [];
    const first = cleaned[0];
    const last = cleaned[cleaned.length - 1];
    if (cleaned.length === 1 || first[0] !== last[0] || first[1] !== last[1]) {
        cleaned.push([first[0], first[1]]);
    }
    if (cleaned.length >= 4 && signedRingArea2(cleaned) < 0) {
        cleaned.reverse();
    }
    return cleaned;
}

/**
 * Build a closed RFC 7946 CCW GeoJSON `Feature<Polygon>` rectangle from any
 * two opposite corners.
 * @param cornerA First corner coordinate.
 * @param cornerB Opposite corner coordinate.
 * @returns Closed 5-coordinate rectangle polygon feature.
 */
export function buildRectanglePolygon(
    cornerA: LatLngInput,
    cornerB: LatLngInput,
): Feature<Polygon> {
    const a = GeoLatLng.from(cornerA);
    const b = GeoLatLng.from(cornerB);
    const west = Math.min(a.lng, b.lng);
    const east = Math.max(a.lng, b.lng);
    const south = Math.min(a.lat, b.lat);
    const north = Math.max(a.lat, b.lat);

    const ring: [number, number][] = [
        roundLngLat(west, south),
        roundLngLat(east, south),
        roundLngLat(east, north),
        roundLngLat(west, north),
        roundLngLat(west, south),
    ];

    return {
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [ring],
        },
        properties: {},
    };
}

/**
 * Build a WGS84 geodesic circle `Feature<Polygon>` with `vertexCount` distinct
 * perimeter vertices (default `64`, yielding `65` closed coordinates in RFC 7946 CCW order).
 * @param center Circle center coordinate.
 * @param radiusKm Geodesic radius in kilometers (clamped to `[0.01, 2000]`).
 * @param vertexCount Number of perimeter segments (default `64`, clamped to `[16, 180]`).
 * @returns Closed geodesic circle polygon feature with `radius_km` metadata.
 */
export function buildGeodesicCirclePolygon(
    center: LatLngInput,
    radiusKm: number,
    vertexCount: number = DEFAULT_CIRCLE_VERTICES,
): Feature<Polygon> {
    const origin = GeoLatLng.from(center);
    const safeRadius = Number.isFinite(radiusKm)
        ? Math.min(2000, Math.max(0.01, radiusKm))
        : 0.1;
    const steps = Math.round(
        Number.isFinite(vertexCount)
            ? Math.min(180, Math.max(16, vertexCount))
            : DEFAULT_CIRCLE_VERTICES,
    );

    const cwVertices: [number, number][] = [];
    for (let i = 0; i < steps; i++) {
        const bearing = (360 * i) / steps;
        const pt = geodesicDestination(origin, bearing, safeRadius);
        cwVertices.push(roundLngLat(pt.lng, pt.lat));
    }
    // Reverse clockwise azimuth sweep into RFC 7946 counter-clockwise winding
    const ccwRing: [number, number][] = [...cwVertices].reverse();
    ccwRing.push([ccwRing[0][0], ccwRing[0][1]]);

    return {
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [ccwRing],
        },
        properties: {
            radius_km: Number(safeRadius.toFixed(3)),
            center_lat: Number(origin.lat.toFixed(6)),
            center_lng: Number(origin.lng.toFixed(6)),
        },
    };
}

/**
 * Build an RFC 7946 CCW geodesic camera FOV wedge `Feature<Polygon>` from a
 * tripod origin coordinate and target sightline coordinate.
 * @param origin Camera tripod coordinate.
 * @param target Sightline target coordinate determining bearing and range.
 * @param options Optional camera format, focal length, explicit FOV angle, and color.
 * @returns Geodesic FOV wedge polygon feature with Simplestyle + optical metadata.
 */
export function buildGeodesicFovWedgePolygon(
    origin: LatLngInput,
    target: LatLngInput,
    options: DrawFovOptions = {},
): Feature<Polygon> {
    const from = GeoLatLng.from(origin);
    const to = GeoLatLng.from(target);
    const { distanceKm, bearingDeg } = geodesicBearingAndDistance(from, to);

    const cameraFormat: DrawCameraFormat = options.cameraFormat ?? '4x5';
    const focalLengthMm =
        typeof options.focalLengthMm === 'number' &&
        Number.isFinite(options.focalLengthMm) &&
        options.focalLengthMm > 0
            ? options.focalLengthMm
            : 150;
    const fovAngleDeg =
        typeof options.fovAngleDeg === 'number' &&
        Number.isFinite(options.fovAngleDeg) &&
        options.fovAngleDeg > 0 &&
        options.fovAngleDeg < 175
            ? options.fovAngleDeg
            : computeDrawHorizontalFovDeg(cameraFormat, focalLengthMm);
    const rangeKm = Math.min(500, Math.max(0.05, distanceKm));
    const arcSteps = Math.round(
        typeof options.arcSteps === 'number' &&
            Number.isFinite(options.arcSteps)
            ? Math.min(72, Math.max(4, options.arcSteps))
            : DEFAULT_FOV_ARC_STEPS,
    );
    const color = options.color?.trim() || DEFAULT_ACCENT_COLOR;

    const halfFov = fovAngleDeg / 2;
    const startBearing = bearingDeg - halfFov;
    const originPos = roundLngLat(from.lng, from.lat);

    const cwRing: [number, number][] = [originPos];
    for (let i = 0; i <= arcSteps; i++) {
        const angle = startBearing + (fovAngleDeg * i) / arcSteps;
        const arcPt = geodesicDestination(from, angle, rangeKm);
        cwRing.push(roundLngLat(arcPt.lng, arcPt.lat));
    }
    cwRing.push([originPos[0], originPos[1]]);
    const ccwRing = [...cwRing].reverse();

    return {
        type: 'Feature',
        geometry: {
            type: 'Polygon',
            coordinates: [ccwRing],
        },
        properties: {
            'annotation-type': 'fov-wedge',
            fov_bearing_deg: Number(bearingDeg.toFixed(2)),
            fov_angle_deg: Number(fovAngleDeg.toFixed(2)),
            fov_range_km: Number(rangeKm.toFixed(2)),
            camera_format: cameraFormat,
            focal_length_mm: focalLengthMm,
            stroke: color,
            'stroke-width': 1.6,
            'stroke-opacity': 0.85,
            fill: color,
            'fill-opacity': 0.14,
            'layer-group': 'camera_fov',
        },
    };
}

// ============================================================================
// DOM & Popout Helpers
// ============================================================================

/**
 * Resolve the owning `Document` for a MapLibre map instance (popout-safe).
 * @param map Owning MapLibre map instance.
 * @returns Container's `ownerDocument` (falling back to global `document`).
 */
function getMapOwnerDocument(map: MapLibreMap): Document {
    const ownerDoc = map.getContainer()?.ownerDocument;
    if (ownerDoc) return ownerDoc;
    if (typeof activeDocument !== 'undefined') return activeDocument;
    return window.document;
}

/**
 * Create an HTML element in `doc` safely across main windows, popouts, and JSDOM.
 * @param doc Owning `Document`.
 * @param tag HTML tag name.
 * @returns Newly created element.
 */
function createOwnedElement<K extends keyof HTMLElementTagNameMap>(
    doc: Document,
    tag: K,
): HTMLElementTagNameMap[K] {
    const obsidianDoc = doc as Document & {
        win?: { createEl?: (tagName: K) => HTMLElementTagNameMap[K] };
    };
    if (typeof obsidianDoc.win?.createEl === 'function') {
        return obsidianDoc.win.createEl(tag);
    }
    return doc.createElement(tag);
}

/**
 * Render a Lucide icon into `target` using Obsidian's `setIcon` helper.
 * @param target Button or span receiving the icon.
 * @param iconName Lucide icon name.
 */
function applyToolbarIcon(target: HTMLElement, iconName: string): void {
    target.replaceChildren();
    target.dataset.mvIcon = iconName;
    if (typeof setIcon === 'function') {
        setIcon(target, iconName);
    }
}

/**
 * Check whether an event target is an editable text input whose keystrokes must
 * not be intercepted by draw shortcuts.
 * @param target DOM event target.
 * @returns `true` if the target is a text input or contentEditable element.
 */
function isEditableElement(target: EventTarget | null): boolean {
    if (!target || typeof target !== 'object') return false;
    const el = target as HTMLElement;
    const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
        return true;
    }
    return Boolean(el.isContentEditable);
}

/**
 * Clone an editable GeoJSON `Feature` so edits never mutate caller-owned state.
 * @param feature Feature to deep-clone.
 * @returns Independent cloned `Feature<EditableGeometry>`.
 */
function cloneEditableFeature(
    feature: Feature<EditableGeometry>,
): Feature<EditableGeometry> {
    const props = feature.properties ? { ...feature.properties } : {};
    let geometry: EditableGeometry;
    if (feature.geometry.type === 'Point') {
        geometry = {
            type: 'Point',
            coordinates: [...feature.geometry.coordinates],
        };
    } else if (feature.geometry.type === 'LineString') {
        geometry = {
            type: 'LineString',
            coordinates: feature.geometry.coordinates.map((c) => [...c]),
        };
    } else {
        geometry = {
            type: 'Polygon',
            coordinates: feature.geometry.coordinates.map((ring) =>
                ring.map((c) => [...c]),
            ),
        };
    }
    return {
        type: 'Feature',
        ...(feature.id !== undefined ? { id: feature.id } : {}),
        geometry,
        properties: props,
    };
}

// ============================================================================
// MvEditDrawToolbar (MapLibre IControl)
// ============================================================================

interface ToolbarButtonDef {
    id: DrawShapeMode | 'edit' | 'confirm' | 'cancel';
    icon: string;
    label: string;
}

const SHAPE_TOOLBAR_DEFS: readonly ToolbarButtonDef[] = [
    { id: 'point', icon: 'map-pin', label: 'Draw point' },
    { id: 'line', icon: 'spline', label: 'Draw line' },
    { id: 'polygon', icon: 'pentagon', label: 'Draw polygon' },
    { id: 'rectangle', icon: 'square', label: 'Draw rectangle' },
    { id: 'circle', icon: 'circle', label: 'Draw circle' },
    { id: 'fov', icon: 'video', label: 'Draw camera FOV wedge' },
    { id: 'edit', icon: 'pencil', label: 'Edit vertices' },
];

/**
 * Sleek Obsidian-themed MapLibre `IControl` toolbar providing 1-click access
 * to every Pure-WebGL draw shape (`point`, `line`, `polygon`, `rectangle`,
 * `circle`, `fov`), vertex editing (`pencil`), confirm (`check`), and cancel (`x`).
 */
export class MvEditDrawToolbar implements IControl {
    private readonly options: MvEditDrawToolbarOptions;
    private container: HTMLDivElement | null = null;
    private cleanupIsolation: (() => void) | null = null;
    private readonly modeButtons = new Map<
        DrawShapeMode | 'edit',
        HTMLButtonElement
    >();
    private confirmBtn: HTMLButtonElement | null = null;
    private cancelBtn: HTMLButtonElement | null = null;

    /**
     * Construct a new {@link MvEditDrawToolbar}.
     * @param options Controller callbacks, corner position, and mobile sizing flag.
     */
    constructor(options: MvEditDrawToolbarOptions) {
        this.options = options;
    }

    /**
     * Return the default MapLibre control corner placement (`'top-right'`).
     * @returns Configured default control corner.
     */
    getDefaultPosition(): ControlPosition {
        return this.options.defaultPosition ?? 'top-right';
    }

    /**
     * Mount the edit/draw toolbar into `map`.
     * @param map Owning MapLibre map instance.
     * @returns Root toolbar element.
     */
    onAdd(map: MapLibreMap): HTMLElement {
        const doc = getMapOwnerDocument(map);
        const isMobile =
            typeof this.options.isMobile === 'boolean'
                ? this.options.isMobile
                : Boolean(Platform?.isMobile);

        const container = createOwnedElement(doc, 'div');
        container.classList.add(
            'maplibregl-ctrl',
            'mv-hud-group',
            'mv-edit-draw-toolbar',
        );
        if (isMobile) {
            container.classList.add('is-mobile');
        }
        container.setAttribute('role', 'toolbar');
        container.setAttribute('aria-label', 'Map draw and edit tools');

        this.container = container;
        this.cleanupIsolation = isolateMapEvents(container);
        this.modeButtons.clear();

        for (const def of SHAPE_TOOLBAR_DEFS) {
            const btn = createOwnedElement(doc, 'button');
            btn.type = 'button';
            btn.classList.add('mv-hud-btn', `mv-draw-btn-${def.id}`);
            if (isMobile) btn.classList.add('is-mobile');
            btn.setAttribute('aria-label', def.label);
            btn.setAttribute('aria-pressed', 'false');
            btn.title = def.label;
            btn.dataset.mvDrawTool = def.id;
            applyToolbarIcon(btn, def.icon);

            if (def.id === 'edit') {
                btn.addEventListener('click', () => {
                    this.options.onToggleEdit();
                });
                this.modeButtons.set('edit', btn);
            } else {
                const shape = def.id as DrawShapeMode;
                btn.addEventListener('click', () => {
                    this.options.onSelectShape(shape);
                });
                this.modeButtons.set(shape, btn);
            }
            container.appendChild(btn);
        }

        const confirmBtn = createOwnedElement(doc, 'button');
        confirmBtn.type = 'button';
        confirmBtn.classList.add('mv-hud-btn', 'mv-draw-btn-confirm');
        if (isMobile) confirmBtn.classList.add('is-mobile');
        confirmBtn.setAttribute('aria-label', 'Finish drawing or editing');
        confirmBtn.title = 'Finish (Enter)';
        confirmBtn.dataset.mvDrawTool = 'confirm';
        applyToolbarIcon(confirmBtn, 'check');
        confirmBtn.addEventListener('click', () => {
            this.options.onConfirm();
        });
        container.appendChild(confirmBtn);
        this.confirmBtn = confirmBtn;

        const cancelBtn = createOwnedElement(doc, 'button');
        cancelBtn.type = 'button';
        cancelBtn.classList.add('mv-hud-btn', 'mv-draw-btn-cancel');
        if (isMobile) cancelBtn.classList.add('is-mobile');
        cancelBtn.setAttribute('aria-label', 'Cancel drawing or editing');
        cancelBtn.title = 'Cancel (Escape)';
        cancelBtn.dataset.mvDrawTool = 'cancel';
        applyToolbarIcon(cancelBtn, 'x');
        cancelBtn.addEventListener('click', () => {
            this.options.onCancel();
        });
        container.appendChild(cancelBtn);
        this.cancelBtn = cancelBtn;

        this.syncMode(this.options.getMode());
        return container;
    }

    /**
     * Synchronize toolbar button highlight states and confirm/cancel availability
     * with the controller's active {@link DrawMode}.
     * @param mode Current controller mode.
     */
    public syncMode(mode: DrawMode): void {
        for (const [id, btn] of this.modeButtons.entries()) {
            const active = mode === id;
            btn.classList.toggle('is-active', active);
            btn.setAttribute('aria-pressed', active ? 'true' : 'false');
        }
        const isActive = mode !== 'idle';
        if (this.confirmBtn) {
            this.confirmBtn.disabled = !isActive;
            this.confirmBtn.classList.toggle('mv-hidden', !isActive);
        }
        if (this.cancelBtn) {
            this.cancelBtn.disabled = !isActive;
            this.cancelBtn.classList.toggle('mv-hidden', !isActive);
        }
    }

    /**
     * Return the mounted toolbar root element, or `null` when unmounted.
     * @returns Toolbar container element or `null`.
     */
    public getElement(): HTMLDivElement | null {
        return this.container;
    }

    /**
     * Detach event isolation listeners and remove the toolbar DOM node.
     */
    onRemove(): void {
        if (this.cleanupIsolation) {
            this.cleanupIsolation();
            this.cleanupIsolation = null;
        }
        if (this.container) {
            this.container.remove();
            this.container = null;
        }
        this.modeButtons.clear();
        this.confirmBtn = null;
        this.cancelBtn = null;
    }
}

// ============================================================================
// MapDrawController
// ============================================================================

/**
 * Pure-WebGL interactive drawing, vertex-editing, and marker-dragging controller
 * operating directly over {@link MapEngine} declarative GeoJSON GPU overlays.
 *
 * @remarks
 * Coordinates handle dragging safely across both locked and unlocked maps
 * (`suspendDragPan` / `restoreDragPan`), isolates popout-window event realms
 * (`isMouseEventLike`, `activeDrag.dragWindow`, `suppressClickTimerWin`), and
 * enforces strict geometry invariants during vertex insertion, deletion, and commit.
 */
export class MapDrawController {
    private readonly mapEngine: DrawMapEngineLike;
    private readonly options: MapDrawControllerOptions;
    private readonly containerEl: HTMLElement | null;
    private readonly accentColor: string;
    private readonly snapClosePx: number;

    private mode: DrawMode = 'idle';
    private fovOptions: DrawFovOptions;
    private layersMounted = false;
    private toolbarVisible = false;
    private toolbar: MvEditDrawToolbar | null = null;
    private disposed = false;

    private drawVertices: [number, number][] = [];
    private hoverCoord: GeoLatLng | null = null;
    private editSession: ActiveEditSession | null = null;
    private markerDragSession: ActiveMarkerDragSession | null = null;
    private activeDrag: ActiveHandleDrag | null = null;
    private suppressNextClick = false;
    private suppressClickTimerId: number | null = null;
    private suppressClickTimerWin: Window | null = null;

    private readonly handleMapClick = (rawEvent: unknown): void => {
        if (this.disposed) return;
        if (this.suppressNextClick) {
            this.clearSuppressNextClick();
            return;
        }
        if (this.mode === 'idle' || this.mode === 'edit') return;

        const { point, coord } = this.extractMapPointAndCoord(rawEvent);

        if (this.mode === 'drag-marker') {
            this.completeMarkerDrop(coord);
            return;
        }

        switch (this.mode) {
            case 'point': {
                const feature: Feature<Point> = {
                    type: 'Feature',
                    geometry: {
                        type: 'Point',
                        coordinates: roundLngLat(coord.lng, coord.lat),
                    },
                    properties: {},
                };
                this.finishDrawCreate(feature, 'point');
                break;
            }
            case 'line': {
                if (this.isDuplicateClickPoint(point)) return;
                this.drawVertices.push(roundLngLat(coord.lng, coord.lat));
                this.renderGpuPreview();
                break;
            }
            case 'polygon': {
                if (
                    this.drawVertices.length >= 3 &&
                    this.isNearFirstVertex(point)
                ) {
                    this.commitCurrentDraw();
                    return;
                }
                if (this.isDuplicateClickPoint(point)) return;
                this.drawVertices.push(roundLngLat(coord.lng, coord.lat));
                this.renderGpuPreview();
                break;
            }
            case 'rectangle': {
                if (this.drawVertices.length === 0) {
                    this.drawVertices.push(roundLngLat(coord.lng, coord.lat));
                    this.renderGpuPreview();
                } else {
                    const first = this.drawVertices[0];
                    const rect = buildRectanglePolygon(
                        new GeoLatLng(first[1], first[0]),
                        coord,
                    );
                    this.finishDrawCreate(rect, 'rectangle');
                }
                break;
            }
            case 'circle': {
                if (this.drawVertices.length === 0) {
                    this.drawVertices.push(roundLngLat(coord.lng, coord.lat));
                    this.renderGpuPreview();
                } else {
                    const first = this.drawVertices[0];
                    const center = new GeoLatLng(first[1], first[0]);
                    const { distanceKm } = geodesicBearingAndDistance(
                        center,
                        coord,
                    );
                    const circle = buildGeodesicCirclePolygon(
                        center,
                        distanceKm,
                        DEFAULT_CIRCLE_VERTICES,
                    );
                    this.finishDrawCreate(circle, 'circle');
                }
                break;
            }
            case 'fov': {
                if (this.drawVertices.length === 0) {
                    this.drawVertices.push(roundLngLat(coord.lng, coord.lat));
                    this.renderGpuPreview();
                } else {
                    const first = this.drawVertices[0];
                    const origin = new GeoLatLng(first[1], first[0]);
                    const wedge = buildGeodesicFovWedgePolygon(origin, coord, {
                        color: this.accentColor,
                        ...this.fovOptions,
                    });
                    this.finishDrawCreate(wedge, 'fov');
                }
                break;
            }
            default:
                break;
        }
    };

    private readonly handleMapDoubleClick = (rawEvent: unknown): void => {
        if (this.disposed) return;
        if (this.mode !== 'line' && this.mode !== 'polygon') return;

        const ev = rawEvent as MapPointerEventLike | undefined;
        ev?.preventDefault?.();
        if (
            ev?.originalEvent &&
            typeof ev.originalEvent.preventDefault === 'function'
        ) {
            ev.originalEvent.preventDefault();
        }
        this.commitCurrentDraw();
    };

    private readonly handleMapMouseMove = (rawEvent: unknown): void => {
        if (this.disposed || this.activeDrag) return;
        if (this.mode === 'idle' || this.mode === 'edit') return;
        const { coord } = this.extractMapPointAndCoord(rawEvent);
        this.hoverCoord = coord;
        if (this.drawVertices.length > 0) {
            this.renderGpuPreview();
        }
    };

    private readonly handleMapContextMenu = (rawEvent: unknown): void => {
        if (this.disposed || this.mode !== 'edit' || !this.editSession) return;
        const { point, originalEvent } = this.extractMapPointAndCoord(rawEvent);
        const handleHit = this.queryEditHandleAtPoint(point);
        if (!handleHit || handleHit.isMidpoint) return;

        const ev = rawEvent as MapPointerEventLike | undefined;
        ev?.preventDefault?.();
        if (
            originalEvent &&
            typeof originalEvent.preventDefault === 'function'
        ) {
            originalEvent.preventDefault();
        }
        if (
            originalEvent &&
            typeof originalEvent.stopPropagation === 'function'
        ) {
            originalEvent.stopPropagation();
        }
        this.deleteVertexAtIndex(handleHit.handleIndex);
    };

    private readonly handleDomPointerDown = (ev: MouseEvent): void => {
        if (this.disposed || !this.containerEl) return;
        // Clear any stale click suppression from a prior drag that never emitted a click
        this.clearSuppressNextClick();

        // Circle drag-radius convenience when center is already placed
        if (
            this.mode === 'circle' &&
            ev.button === 0 &&
            this.drawVertices.length === 1
        ) {
            ev.preventDefault();
            this.beginHandleDrag('circle-radius', 0);
            return;
        }

        if (this.mode !== 'edit' && this.mode !== 'drag-marker') return;
        if (ev.button !== 0) return;

        const point = this.clientToContainerPoint(ev);
        const handleHit = this.queryEditHandleAtPoint(point);
        if (!handleHit) return;

        // Alt+Click on an edit vertex deletes it (subject to min-vertex guard)
        if (this.mode === 'edit' && !handleHit.isMidpoint && ev.altKey) {
            ev.preventDefault();
            ev.stopPropagation();
            this.armSuppressNextClick();
            this.deleteVertexAtIndex(handleHit.handleIndex);
            return;
        }

        if (this.mode === 'edit' && this.editSession) {
            ev.preventDefault();
            ev.stopPropagation();
            let vertexIndex = handleHit.handleIndex;

            if (handleHit.isMidpoint) {
                const insertedCoord = this.mapEngine.unproject(point);
                vertexIndex = this.insertMidpointVertex(
                    handleHit.handleIndex,
                    insertedCoord,
                );
                if (vertexIndex < 0) return;
            }

            this.beginHandleDrag('edit-vertex', vertexIndex);
            return;
        }

        if (this.mode === 'drag-marker' && this.markerDragSession) {
            ev.preventDefault();
            ev.stopPropagation();
            this.beginHandleDrag('marker', 0);
        }
    };

    private readonly handleDomPointerMove = (ev: MouseEvent): void => {
        if (this.disposed || !this.containerEl || !this.activeDrag) return;
        const point = this.clientToContainerPoint(ev);
        const coord = this.mapEngine.unproject(point);

        ev.preventDefault();
        if (this.activeDrag.kind === 'circle-radius') {
            this.hoverCoord = coord;
            if (this.drawVertices.length > 0) {
                this.renderGpuPreview();
            }
            return;
        }

        if (this.activeDrag.kind === 'edit-vertex' && this.editSession) {
            const idx = this.activeDrag.vertexIndex;
            if (idx >= 0 && idx < this.editSession.vertices.length) {
                this.editSession.vertices[idx] = roundLngLat(
                    coord.lng,
                    coord.lat,
                );
                this.renderGpuPreview();
                const updated = this.buildEditedFeature(this.editSession);
                this.editSession.options.onChange?.(updated);
            }
        } else if (
            this.activeDrag.kind === 'marker' &&
            this.markerDragSession
        ) {
            this.markerDragSession.currentCoord = coord.clone();
            this.renderGpuPreview();
        }
    };

    private readonly handleDomPointerUp = (ev: MouseEvent): void => {
        if (this.disposed || !this.activeDrag) return;
        const drag = this.activeDrag;
        this.endHandleDrag();

        if (drag.kind === 'circle-radius') {
            if (this.mode === 'circle' && this.drawVertices.length === 1) {
                const point = this.clientToContainerPoint(ev);
                const first = this.drawVertices[0];
                const firstPx = this.mapEngine.project(
                    new GeoLatLng(first[1], first[0]),
                );
                const distPx = Math.hypot(
                    point.x - firstPx.x,
                    point.y - firstPx.y,
                );
                if (distPx >= 8) {
                    const coord = this.mapEngine.unproject(point);
                    const center = new GeoLatLng(first[1], first[0]);
                    const { distanceKm } = geodesicBearingAndDistance(
                        center,
                        coord,
                    );
                    const circle = buildGeodesicCirclePolygon(
                        center,
                        distanceKm,
                        DEFAULT_CIRCLE_VERTICES,
                    );
                    this.armSuppressNextClick();
                    this.finishDrawCreate(circle, 'circle');
                }
            }
            return;
        }

        this.armSuppressNextClick();

        if (drag.kind === 'edit-vertex' && this.editSession) {
            const committed = this.buildEditedFeature(this.editSession);
            this.editSession.options.onCommit?.(committed);
            this.options.onEdit?.(committed);
        } else if (drag.kind === 'marker' && this.markerDragSession) {
            const point = this.clientToContainerPoint(ev);
            const dropCoord =
                Number.isFinite(ev.clientX) && Number.isFinite(ev.clientY)
                    ? this.mapEngine.unproject(point)
                    : this.markerDragSession.currentCoord;
            this.completeMarkerDrop(dropCoord);
        }
    };

    private readonly handleWindowDragAbort = (): void => {
        if (this.disposed || !this.activeDrag) return;
        this.endHandleDrag();
    };

    private readonly handleKeyDown = (ev: KeyboardEvent): void => {
        if (this.disposed || this.mode === 'idle') return;
        if (ev.defaultPrevented) return;
        if (isEditableElement(ev.target)) return;

        const key = ev.key;
        if (key === 'Escape') {
            ev.preventDefault();
            this.cancel();
            return;
        }

        if (key === 'Enter') {
            if (this.mode === 'line' || this.mode === 'polygon') {
                ev.preventDefault();
                this.commitCurrentDraw();
            } else if (this.mode === 'edit') {
                ev.preventDefault();
                this.finishEditing();
            }
            return;
        }

        if (
            (key === 'Backspace' || key === 'z' || key === 'Z') &&
            !ev.altKey &&
            !ev.ctrlKey &&
            !ev.metaKey &&
            this.isShapeDrawMode(this.mode)
        ) {
            ev.preventDefault();
            this.undoLastVertex();
        }
    };

    /**
     * Construct a new {@link MapDrawController} bound to `mapEngine`.
     * @param mapEngine Hosting {@link MapEngine} (or structural equivalent).
     * @param options Callbacks, accent color, snap tolerance, and camera FOV defaults.
     */
    constructor(
        mapEngine: DrawMapEngineLike,
        options: MapDrawControllerOptions = {},
    ) {
        this.mapEngine = mapEngine;
        this.options = options;
        this.containerEl = mapEngine.getContainerElement();
        this.accentColor = options.accentColor ?? DEFAULT_ACCENT_COLOR;
        this.snapClosePx = options.snapClosePx ?? DEFAULT_SNAP_CLOSE_PX;
        this.fovOptions = { ...(options.fovOptions ?? {}) };

        this.attachListeners();
    }

    /**
     * Return the active {@link DrawMode}.
     * @returns Current mode (`'idle'`, shape draw mode, `'edit'`, or `'drag-marker'`).
     */
    public getMode(): DrawMode {
        return this.mode;
    }

    /**
     * Return `true` when any draw, vertex-edit, or marker-drag session is active.
     * @returns `true` if `mode !== 'idle'`.
     */
    public isActive(): boolean {
        return this.mode !== 'idle';
    }

    /**
     * Update camera optical settings used for subsequent `'fov'` wedge draws.
     * @param options Partial FOV configuration (`cameraFormat`, `focalLengthMm`, `fovAngleDeg`, `color`).
     */
    public setFovOptions(options: Partial<DrawFovOptions>): void {
        this.fovOptions = { ...this.fovOptions, ...options };
        if (this.mode === 'fov' && this.drawVertices.length > 0) {
            this.renderGpuPreview();
        }
    }

    /**
     * Begin drawing a new shape (`'point'`, `'line'`, `'polygon'`, `'rectangle'`,
     * `'circle'`, or `'fov'`), clearing any prior transient draw/edit session.
     * @param shape Shape draw mode to activate.
     */
    public startDraw(shape: DrawShapeMode): void {
        if (this.disposed) return;
        this.resetSessionState();
        this.ensureGpuLayersMounted();
        this.transitionMode(shape);
        this.renderGpuPreview();
    }

    /**
     * Load an existing GeoJSON `Point`, `LineString`, or `Polygon` into interactive
     * GPU vertex-editing mode with draggable vertex handles and segment midpoints.
     *
     * @remarks
     * Interaction rules while editing:
     * - **Vertex drag**: `pointerdown` on a vertex handle suspends `dragPan` (only if
     *   the map is unlocked and `dragPan` was enabled), tracks `pointermove`/`pointerup`
     *   on `activeDrag.dragWindow` (emitting live `onChange` updates), restores `dragPan`
     *   if still unlocked, arms an 80 ms click-suppression timer on `suppressClickTimerWin`,
     *   and emits `onCommit` / `onEdit`.
     * - **Midpoint insertion**: `pointerdown` on a translucent segment midpoint handle
     *   unprojects the pointer, splices a new rounded vertex at `afterIndex + 1`, fires
     *   `onChange`, and transitions seamlessly into dragging the newly inserted vertex.
     * - **Vertex deletion**: a single right-click (`contextmenu`) or `Alt+Click` on any
     *   real vertex handle deletes it immediately and commits, subject to strict
     *   minimum-vertex guards (`>= 3` exterior vertices for `Polygon`, `>= 2` for
     *   `LineString`, `>= 1` for `Point`).
     * - Polygon interior holes are preserved verbatim and the exterior ring is re-closed
     *   automatically whenever {@link getCurrentEditedFeature} or `onCommit` builds output.
     *
     * @param feature GeoJSON feature to edit (cloned internally; caller object is never mutated).
     * @param options Optional per-session `onChange`, `onCommit`, and `onCancel` hooks.
     */
    public startEditingFeature(
        feature: Feature<EditableGeometry>,
        options: EditFeatureOptions = {},
    ): void {
        if (this.disposed) return;
        this.resetSessionState();
        this.ensureGpuLayersMounted();

        const cloned = cloneEditableFeature(feature);
        const vertices: [number, number][] = [];
        let holes: Position[][] = [];

        if (cloned.geometry.type === 'Point') {
            const c = cloned.geometry.coordinates;
            vertices.push([c[0], c[1]]);
        } else if (cloned.geometry.type === 'LineString') {
            for (const c of cloned.geometry.coordinates) {
                vertices.push([c[0], c[1]]);
            }
        } else if (cloned.geometry.type === 'Polygon') {
            const exterior = cloned.geometry.coordinates[0] ?? [];
            const hasClosedTail =
                exterior.length >= 2 &&
                exterior[0][0] === exterior[exterior.length - 1][0] &&
                exterior[0][1] === exterior[exterior.length - 1][1];
            const unclosed = hasClosedTail
                ? exterior.slice(0, -1)
                : exterior.slice();
            for (const c of unclosed) {
                vertices.push([c[0], c[1]]);
            }
            holes = cloned.geometry.coordinates
                .slice(1)
                .map((ring) => ring.map((c) => [...c]));
        }

        this.editSession = {
            originalFeature: cloned,
            geometryType: cloned.geometry.type,
            vertices,
            holes,
            properties: cloned.properties ? { ...cloned.properties } : {},
            id: options.featureId ?? cloned.id,
            options,
        };

        this.transitionMode('edit');
        this.renderGpuPreview();
    }

    /**
     * Enter interactive Marker Drag mode allowing the user to reposition a
     * `FileMarker` by dragging its GPU handle or clicking a new destination.
     *
     * @param markerId Unique identifier of the marker being repositioned.
     * @param initialCoord Starting WGS84 coordinate of the marker.
     * @param onDrop Callback invoked with the final dropped {@link GeoLatLng}.
     */
    public startDraggingMarker(
        markerId: string,
        initialCoord: LatLngInput,
        onDrop: (coord: GeoLatLng, markerId: string) => void,
    ): void {
        if (this.disposed) return;
        this.resetSessionState();
        this.ensureGpuLayersMounted();

        const start = GeoLatLng.from(initialCoord);
        this.markerDragSession = {
            markerId,
            initialCoord: start.clone(),
            currentCoord: start.clone(),
            onDrop,
        };

        this.transitionMode('drag-marker');
        this.renderGpuPreview();
    }

    /**
     * Undo the most recently placed vertex during an active shape draw session.
     * @returns `true` if a vertex was removed; `false` when no vertices remained.
     */
    public undoLastVertex(): boolean {
        if (this.disposed || this.drawVertices.length === 0) return false;
        this.drawVertices.pop();
        this.renderGpuPreview();
        return true;
    }

    /**
     * Commit the current multi-vertex draw (`line` or `polygon`) or finalize an
     * active vertex-editing session.
     *
     * @remarks
     * Enforces minimum-vertex guards (`>= 2` vertices for `'line'`, `>= 3` vertices
     * for `'polygon'`), closing polygons in RFC 7946 counter-clockwise order via
     * {@link ensureClosedCcwRing} before invoking `onCreate`.
     *
     * @returns `true` if a valid feature was committed; `false` if insufficient vertices.
     */
    public commitCurrentDraw(): boolean {
        if (this.disposed) return false;

        if (this.mode === 'edit') {
            return this.finishEditing();
        }

        if (this.mode === 'line') {
            if (this.drawVertices.length < 2) return false;
            const feature: Feature<LineString> = {
                type: 'Feature',
                geometry: {
                    type: 'LineString',
                    coordinates: this.drawVertices.map(([lng, lat]) => [
                        lng,
                        lat,
                    ]),
                },
                properties: {},
            };
            this.finishDrawCreate(feature, 'line');
            return true;
        }

        if (this.mode === 'polygon') {
            if (this.drawVertices.length < 3) return false;
            const ring = ensureClosedCcwRing(this.drawVertices);
            const feature: Feature<Polygon> = {
                type: 'Feature',
                geometry: {
                    type: 'Polygon',
                    coordinates: [ring],
                },
                properties: {},
            };
            this.finishDrawCreate(feature, 'polygon');
            return true;
        }

        return false;
    }

    /**
     * Finalize the active vertex-editing session, emitting the current edited
     * geometry to `onCommit` / `onEdit` and returning to `'idle'`.
     * @returns `true` if an edit session was active and finalized.
     */
    public finishEditing(): boolean {
        if (this.disposed || this.mode !== 'edit' || !this.editSession) {
            return false;
        }
        const session = this.editSession;
        const finalFeature = this.buildEditedFeature(session);
        this.endHandleDrag();
        this.resetSessionState();
        this.clearGpuPreview();
        this.transitionMode('idle');
        session.options.onCommit?.(finalFeature);
        this.options.onEdit?.(finalFeature);
        return true;
    }

    /**
     * Cancel the current draw, vertex-editing, or marker-drag session, restoring
     * `dragPan` if dragging, clearing all GPU preview overlays, and returning to `'idle'`.
     */
    public cancel(): void {
        if (this.disposed) return;
        const prevMode = this.mode;
        const editSession = this.editSession;

        this.endHandleDrag();
        this.resetSessionState();
        this.clearGpuPreview();

        if (prevMode !== 'idle') {
            this.transitionMode('idle');
            if (prevMode === 'edit' && editSession) {
                editSession.options.onCancel?.(editSession.originalFeature);
            }
            this.options.onCancel?.(prevMode);
        }
    }

    /**
     * Mount or unmount the Obsidian-themed {@link MvEditDrawToolbar} via
     * `MapEngine.addControl()` / `MapEngine.removeControl()`.
     * @param visible When `true`, mounts the toolbar; when `false`, removes it.
     * @param position Optional MapLibre control corner (default `'top-right'`).
     */
    public setToolbarVisible(
        visible: boolean,
        position: ControlPosition = 'top-right',
    ): void {
        if (this.disposed) return;
        if (visible === this.toolbarVisible) return;

        if (visible) {
            if (!this.toolbar) {
                this.toolbar = new MvEditDrawToolbar({
                    getMode: () => this.mode,
                    onSelectShape: (shape) => {
                        if (this.mode === shape) {
                            this.cancel();
                        } else {
                            this.startDraw(shape);
                        }
                    },
                    onToggleEdit: () => {
                        if (this.mode === 'edit') {
                            this.finishEditing();
                        } else {
                            this.options.onRequestEditMode?.();
                        }
                    },
                    onConfirm: () => {
                        this.commitCurrentDraw();
                    },
                    onCancel: () => {
                        this.cancel();
                    },
                    defaultPosition: position,
                    isMobile: this.options.isMobile,
                });
            }
            this.mapEngine.addControl(this.toolbar, position);
            this.toolbarVisible = true;
            this.toolbar.syncMode(this.mode);
        } else {
            if (this.toolbar) {
                this.mapEngine.removeControl(this.toolbar);
            }
            this.toolbarVisible = false;
        }
    }

    /**
     * Return whether the {@link MvEditDrawToolbar} is currently mounted.
     * @returns `true` when visible on the map.
     */
    public isToolbarVisible(): boolean {
        return this.toolbarVisible;
    }

    /**
     * Return the {@link MvEditDrawToolbar} instance if created.
     * @returns Toolbar control instance or `null`.
     */
    public getToolbar(): MvEditDrawToolbar | null {
        return this.toolbar;
    }

    /**
     * Return a snapshot of the current editable feature while in `'edit'` mode.
     * @returns Cloned edited feature, or `null` when not editing.
     */
    public getCurrentEditedFeature(): Feature<EditableGeometry> | null {
        if (!this.editSession) return null;
        return this.buildEditedFeature(this.editSession);
    }

    /**
     * Permanently clean up every GPU edit source/layer, active drag lock,
     * toolbar control, and DOM/MapEngine event listener. Safe to invoke repeatedly.
     *
     * @remarks
     * Clears any pending 80 ms post-drag click-suppression timer on the exact
     * `suppressClickTimerWin` window that scheduled it, detaches any in-progress
     * window drag listeners on `activeDrag.dragWindow`, and restores `dragPan`
     * safely without unlocking a locked map.
     */
    public dispose(): void {
        if (this.disposed) return;
        this.clearSuppressNextClick();
        this.endHandleDrag();
        this.resetSessionState();
        this.setToolbarVisible(false);
        this.toolbar = null;
        this.unmountGpuLayers();
        this.detachListeners();
        this.mode = 'idle';
        this.disposed = true;
    }

    // ========================================================================
    // Internal GPU Overlay Management
    // ========================================================================

    private ensureGpuLayersMounted(): void {
        if (this.layersMounted) return;
        this.layersMounted = true;

        this.mapEngine.setOverlaySource(EDIT_PREVIEW_SOURCE_ID, {
            type: 'geojson',
            data: EMPTY_FC,
        });
        this.mapEngine.setOverlaySource(EDIT_VERTICES_SOURCE_ID, {
            type: 'geojson',
            data: EMPTY_FC,
        });
        this.mapEngine.setOverlaySource(EDIT_MIDPOINTS_SOURCE_ID, {
            type: 'geojson',
            data: EMPTY_FC,
        });

        this.mapEngine.addOverlayLayer({
            id: EDIT_PREVIEW_FILL_LAYER_ID,
            type: 'fill',
            source: EDIT_PREVIEW_SOURCE_ID,
            filter: ['==', ['geometry-type'], 'Polygon'],
            paint: {
                'fill-color': this.accentColor,
                'fill-opacity': 0.16,
            },
        });

        this.mapEngine.addOverlayLayer({
            id: EDIT_PREVIEW_LINE_LAYER_ID,
            type: 'line',
            source: EDIT_PREVIEW_SOURCE_ID,
            filter: [
                'any',
                ['==', ['geometry-type'], 'LineString'],
                ['==', ['geometry-type'], 'Polygon'],
            ],
            paint: {
                'line-color': this.accentColor,
                'line-width': 2.5,
                'line-dasharray': [3, 2],
            },
        });

        this.mapEngine.addOverlayLayer({
            id: EDIT_PREVIEW_POINT_LAYER_ID,
            type: 'circle',
            source: EDIT_PREVIEW_SOURCE_ID,
            filter: ['==', ['geometry-type'], 'Point'],
            paint: {
                'circle-radius': 5,
                'circle-color': this.accentColor,
                'circle-opacity': 0.75,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 2,
            },
        });

        this.mapEngine.addOverlayLayer({
            id: EDIT_MIDPOINTS_LAYER_ID,
            type: 'circle',
            source: EDIT_MIDPOINTS_SOURCE_ID,
            paint: {
                'circle-radius': 4.5,
                'circle-color': this.accentColor,
                'circle-opacity': 0.55,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 1.5,
            },
        });

        this.mapEngine.addOverlayLayer({
            id: EDIT_VERTICES_LAYER_ID,
            type: 'circle',
            source: EDIT_VERTICES_SOURCE_ID,
            paint: {
                'circle-radius': 6,
                'circle-color': this.accentColor,
                'circle-stroke-color': '#ffffff',
                'circle-stroke-width': 2.5,
            },
        });
    }

    private unmountGpuLayers(): void {
        if (!this.layersMounted) return;
        this.layersMounted = false;

        this.mapEngine.removeOverlayLayer(EDIT_VERTICES_LAYER_ID);
        this.mapEngine.removeOverlayLayer(EDIT_MIDPOINTS_LAYER_ID);
        this.mapEngine.removeOverlayLayer(EDIT_PREVIEW_POINT_LAYER_ID);
        this.mapEngine.removeOverlayLayer(EDIT_PREVIEW_LINE_LAYER_ID);
        this.mapEngine.removeOverlayLayer(EDIT_PREVIEW_FILL_LAYER_ID);

        this.mapEngine.removeOverlaySource(EDIT_MIDPOINTS_SOURCE_ID);
        this.mapEngine.removeOverlaySource(EDIT_VERTICES_SOURCE_ID);
        this.mapEngine.removeOverlaySource(EDIT_PREVIEW_SOURCE_ID);
    }

    private clearGpuPreview(): void {
        if (!this.layersMounted) return;
        this.mapEngine.setGeoJsonData(EDIT_PREVIEW_SOURCE_ID, EMPTY_FC);
        this.mapEngine.setGeoJsonData(EDIT_VERTICES_SOURCE_ID, EMPTY_FC);
        this.mapEngine.setGeoJsonData(EDIT_MIDPOINTS_SOURCE_ID, EMPTY_FC);
    }

    private renderGpuPreview(): void {
        if (!this.layersMounted) return;

        if (this.mode === 'edit' && this.editSession) {
            const edited = this.buildEditedFeature(this.editSession);
            this.mapEngine.setGeoJsonData(EDIT_PREVIEW_SOURCE_ID, {
                type: 'FeatureCollection',
                features: [edited],
            });
            this.mapEngine.setGeoJsonData(
                EDIT_VERTICES_SOURCE_ID,
                this.buildVertexHandleCollection(this.editSession.vertices),
            );
            this.mapEngine.setGeoJsonData(
                EDIT_MIDPOINTS_SOURCE_ID,
                this.buildMidpointHandleCollection(
                    this.editSession.vertices,
                    this.editSession.geometryType === 'Polygon',
                ),
            );
            return;
        }

        if (this.mode === 'drag-marker' && this.markerDragSession) {
            const pos = roundLngLat(
                this.markerDragSession.currentCoord.lng,
                this.markerDragSession.currentCoord.lat,
            );
            this.mapEngine.setGeoJsonData(EDIT_PREVIEW_SOURCE_ID, {
                type: 'FeatureCollection',
                features: [
                    {
                        type: 'Feature',
                        geometry: { type: 'Point', coordinates: pos },
                        properties: {
                            markerId: this.markerDragSession.markerId,
                        },
                    },
                ],
            });
            this.mapEngine.setGeoJsonData(
                EDIT_VERTICES_SOURCE_ID,
                this.buildVertexHandleCollection([pos]),
            );
            this.mapEngine.setGeoJsonData(EDIT_MIDPOINTS_SOURCE_ID, EMPTY_FC);
            return;
        }

        // Shape draw modes preview
        const previewFeatures: Feature<Geometry>[] = [];
        const hoverPos: [number, number] | null = this.hoverCoord
            ? roundLngLat(this.hoverCoord.lng, this.hoverCoord.lat)
            : null;

        if (this.mode === 'line' && this.drawVertices.length > 0) {
            const coords = hoverPos
                ? [...this.drawVertices, hoverPos]
                : [...this.drawVertices];
            if (coords.length >= 2) {
                previewFeatures.push({
                    type: 'Feature',
                    geometry: { type: 'LineString', coordinates: coords },
                    properties: {},
                });
            }
        } else if (this.mode === 'polygon' && this.drawVertices.length > 0) {
            const coords = hoverPos
                ? [...this.drawVertices, hoverPos]
                : [...this.drawVertices];
            if (coords.length >= 3) {
                previewFeatures.push({
                    type: 'Feature',
                    geometry: {
                        type: 'Polygon',
                        coordinates: [ensureClosedCcwRing(coords)],
                    },
                    properties: {},
                });
            } else if (coords.length === 2) {
                previewFeatures.push({
                    type: 'Feature',
                    geometry: { type: 'LineString', coordinates: coords },
                    properties: {},
                });
            }
        } else if (
            this.mode === 'rectangle' &&
            this.drawVertices.length === 1 &&
            this.hoverCoord
        ) {
            const a = this.drawVertices[0];
            previewFeatures.push(
                buildRectanglePolygon(
                    new GeoLatLng(a[1], a[0]),
                    this.hoverCoord,
                ),
            );
        } else if (
            this.mode === 'circle' &&
            this.drawVertices.length === 1 &&
            this.hoverCoord
        ) {
            const a = this.drawVertices[0];
            const center = new GeoLatLng(a[1], a[0]);
            const { distanceKm } = geodesicBearingAndDistance(
                center,
                this.hoverCoord,
            );
            previewFeatures.push(
                buildGeodesicCirclePolygon(
                    center,
                    distanceKm,
                    DEFAULT_CIRCLE_VERTICES,
                ),
            );
        } else if (
            this.mode === 'fov' &&
            this.drawVertices.length === 1 &&
            this.hoverCoord
        ) {
            const a = this.drawVertices[0];
            const origin = new GeoLatLng(a[1], a[0]);
            previewFeatures.push(
                buildGeodesicFovWedgePolygon(origin, this.hoverCoord, {
                    color: this.accentColor,
                    ...this.fovOptions,
                }),
            );
        }

        this.mapEngine.setGeoJsonData(EDIT_PREVIEW_SOURCE_ID, {
            type: 'FeatureCollection',
            features: previewFeatures,
        });
        this.mapEngine.setGeoJsonData(
            EDIT_VERTICES_SOURCE_ID,
            this.buildVertexHandleCollection(this.drawVertices),
        );
        this.mapEngine.setGeoJsonData(EDIT_MIDPOINTS_SOURCE_ID, EMPTY_FC);
    }

    private buildVertexHandleCollection(
        vertices: readonly [number, number][],
    ): FeatureCollection<Point> {
        return {
            type: 'FeatureCollection',
            features: vertices.map(([lng, lat], index) => ({
                type: 'Feature',
                id: index,
                geometry: { type: 'Point', coordinates: [lng, lat] },
                properties: {
                    handleIndex: index,
                    isMidpoint: false,
                    mvEditRole: 'vertex',
                },
            })),
        };
    }

    private buildMidpointHandleCollection(
        vertices: readonly [number, number][],
        closed: boolean,
    ): FeatureCollection<Point> {
        if (vertices.length < 2) {
            return { type: 'FeatureCollection', features: [] };
        }
        const segmentCount = closed ? vertices.length : vertices.length - 1;
        const features: Feature<Point>[] = [];
        for (let i = 0; i < segmentCount; i++) {
            const a = vertices[i];
            const b = vertices[(i + 1) % vertices.length];
            const mid = roundLngLat((a[0] + b[0]) / 2, (a[1] + b[1]) / 2);
            features.push({
                type: 'Feature',
                id: i,
                geometry: { type: 'Point', coordinates: mid },
                properties: {
                    handleIndex: i,
                    insertAfterIndex: i,
                    isMidpoint: true,
                    mvEditRole: 'midpoint',
                },
            });
        }
        return { type: 'FeatureCollection', features };
    }

    private buildEditedFeature(
        session: ActiveEditSession,
    ): Feature<EditableGeometry> {
        let geometry: EditableGeometry;
        if (session.geometryType === 'Point') {
            const first = session.vertices[0] ?? [0, 0];
            geometry = {
                type: 'Point',
                coordinates: [first[0], first[1]],
            };
        } else if (session.geometryType === 'LineString') {
            geometry = {
                type: 'LineString',
                coordinates: session.vertices.map(([lng, lat]) => [lng, lat]),
            };
        } else {
            const closedExterior: [number, number][] = session.vertices.map(
                ([lng, lat]) => [lng, lat],
            );
            if (closedExterior.length > 0) {
                closedExterior.push([
                    closedExterior[0][0],
                    closedExterior[0][1],
                ]);
            }
            geometry = {
                type: 'Polygon',
                coordinates: [
                    closedExterior,
                    ...session.holes.map((ring) => ring.map((c) => [...c])),
                ],
            };
        }
        return {
            type: 'Feature',
            ...(session.id !== undefined ? { id: session.id } : {}),
            geometry,
            properties: { ...session.properties },
        };
    }

    // ========================================================================
    // Internal Vertex / Drag Mechanics
    // ========================================================================

    private queryEditHandleAtPoint(
        point: GeoPoint2D,
    ): { handleIndex: number; isMidpoint: boolean } | null {
        const layers = this.resolveQueryableEditLayers();
        if (layers.length === 0) return null;

        const features = this.mapEngine.queryRenderedFeatures(
            [point.x, point.y],
            { layers },
        );
        if (!features || features.length === 0) return null;

        // Prioritize real vertices over midpoints when overlapping
        let midpointHit: { handleIndex: number; isMidpoint: true } | null =
            null;
        for (const feat of features) {
            const layerId = feat.layer?.id ?? '';
            const props = (feat.properties ?? {}) as Record<string, unknown>;
            const rawIdx =
                props.handleIndex ?? props.insertAfterIndex ?? feat.id;
            const handleIndex =
                typeof rawIdx === 'number' && Number.isFinite(rawIdx)
                    ? rawIdx
                    : Number(rawIdx);
            if (!Number.isFinite(handleIndex)) continue;

            const isMidpoint = Boolean(
                props.isMidpoint === true ||
                props.mvEditRole === 'midpoint' ||
                layerId === EDIT_MIDPOINTS_LAYER_ID,
            );
            if (!isMidpoint) {
                return { handleIndex, isMidpoint: false };
            }
            if (!midpointHit) {
                midpointHit = { handleIndex, isMidpoint: true };
            }
        }

        return midpointHit;
    }

    private resolveQueryableEditLayers(): string[] {
        const candidates = [EDIT_VERTICES_LAYER_ID, EDIT_MIDPOINTS_LAYER_ID];
        const rawMap = this.mapEngine.getRawMap();
        if (rawMap && typeof rawMap.getLayer === 'function') {
            return candidates.filter((id) => Boolean(rawMap.getLayer(id)));
        }
        return candidates;
    }

    private insertMidpointVertex(afterIndex: number, coord: GeoLatLng): number {
        if (!this.editSession) return -1;
        if (
            this.editSession.geometryType === 'Point' ||
            afterIndex < 0 ||
            afterIndex >= this.editSession.vertices.length
        ) {
            return -1;
        }
        const insertIndex = afterIndex + 1;
        this.editSession.vertices.splice(
            insertIndex,
            0,
            roundLngLat(coord.lng, coord.lat),
        );
        this.renderGpuPreview();
        const updated = this.buildEditedFeature(this.editSession);
        this.editSession.options.onChange?.(updated);
        return insertIndex;
    }

    private deleteVertexAtIndex(vertexIndex: number): boolean {
        if (!this.editSession) return false;
        const minVertices =
            this.editSession.geometryType === 'Polygon'
                ? 3
                : this.editSession.geometryType === 'LineString'
                  ? 2
                  : 1;
        if (this.editSession.vertices.length <= minVertices) {
            return false;
        }
        if (
            vertexIndex < 0 ||
            vertexIndex >= this.editSession.vertices.length
        ) {
            return false;
        }

        this.editSession.vertices.splice(vertexIndex, 1);
        this.renderGpuPreview();
        const updated = this.buildEditedFeature(this.editSession);
        this.editSession.options.onCommit?.(updated);
        this.options.onEdit?.(updated);
        return true;
    }

    private suspendDragPan(): boolean {
        if (this.mapEngine.isLocked?.()) {
            return false;
        }
        const rawMap = this.mapEngine.getRawMap();
        const dragPan = rawMap?.dragPan;
        if (!dragPan || typeof dragPan.disable !== 'function') {
            return false;
        }
        if (typeof dragPan.isEnabled === 'function' && !dragPan.isEnabled()) {
            return false;
        }
        dragPan.disable();
        return true;
    }

    private restoreDragPan(didDisable: boolean): void {
        if (!didDisable) return;
        if (this.mapEngine.isLocked?.()) {
            return;
        }
        const rawMap = this.mapEngine.getRawMap();
        if (rawMap?.dragPan && typeof rawMap.dragPan.enable === 'function') {
            rawMap.dragPan.enable();
        }
    }

    private armSuppressNextClick(): void {
        this.clearSuppressNextClick();
        this.suppressNextClick = true;
        const win = this.getOwnerWindow();
        if (win && typeof win.setTimeout === 'function') {
            this.suppressClickTimerWin = win;
            this.suppressClickTimerId = win.setTimeout(() => {
                this.suppressClickTimerId = null;
                this.suppressClickTimerWin = null;
                this.suppressNextClick = false;
            }, 80);
        }
    }

    private clearSuppressNextClick(): void {
        this.suppressNextClick = false;
        if (this.suppressClickTimerId !== null) {
            const win = this.suppressClickTimerWin ?? this.getOwnerWindow();
            if (win && typeof win.clearTimeout === 'function') {
                win.clearTimeout(this.suppressClickTimerId);
            }
            this.suppressClickTimerId = null;
            this.suppressClickTimerWin = null;
        }
    }

    private beginHandleDrag(
        kind: 'edit-vertex' | 'marker' | 'circle-radius',
        vertexIndex: number,
    ): void {
        if (this.activeDrag) {
            this.endHandleDrag();
        }
        const disabledDragPan = this.suspendDragPan();
        const win = this.getOwnerWindow();

        this.activeDrag = {
            kind,
            vertexIndex,
            disabledDragPan,
            dragWindow: win,
        };

        if (win) {
            win.addEventListener('pointermove', this.handleDomPointerMove);
            win.addEventListener('pointerup', this.handleDomPointerUp);
            win.addEventListener('pointercancel', this.handleWindowDragAbort);
            win.addEventListener('blur', this.handleWindowDragAbort);
        }
    }

    private endHandleDrag(): void {
        if (!this.activeDrag) return;
        const drag = this.activeDrag;
        this.activeDrag = null;

        const win = drag.dragWindow ?? this.getOwnerWindow();
        if (win) {
            win.removeEventListener('pointermove', this.handleDomPointerMove);
            win.removeEventListener('pointerup', this.handleDomPointerUp);
            win.removeEventListener(
                'pointercancel',
                this.handleWindowDragAbort,
            );
            win.removeEventListener('blur', this.handleWindowDragAbort);
        }

        this.restoreDragPan(drag.disabledDragPan);
    }

    private completeMarkerDrop(coord: GeoLatLng): void {
        const session = this.markerDragSession;
        if (!session) return;
        const finalCoord = coord.clone();
        this.endHandleDrag();
        this.resetSessionState();
        this.clearGpuPreview();
        this.transitionMode('idle');
        session.onDrop(finalCoord, session.markerId);
    }

    private finishDrawCreate(
        feature: Feature<Geometry>,
        shape: DrawShapeMode,
    ): void {
        this.resetSessionState();
        this.clearGpuPreview();
        this.transitionMode('idle');
        this.options.onCreate?.(feature, shape);
    }

    // ========================================================================
    // Helpers & Listener Lifecycle
    // ========================================================================

    private transitionMode(next: DrawMode): void {
        const prev = this.mode;
        if (prev === next) return;
        this.mode = next;
        this.toolbar?.syncMode(next);
        this.options.onModeChange?.(next, prev);
    }

    private resetSessionState(): void {
        this.endHandleDrag();
        this.drawVertices = [];
        this.hoverCoord = null;
        this.editSession = null;
        this.markerDragSession = null;
    }

    private isShapeDrawMode(mode: DrawMode): mode is DrawShapeMode {
        return (
            mode === 'point' ||
            mode === 'line' ||
            mode === 'polygon' ||
            mode === 'rectangle' ||
            mode === 'circle' ||
            mode === 'fov'
        );
    }

    private isDuplicateClickPoint(point: GeoPoint2D): boolean {
        if (this.drawVertices.length === 0) return false;
        const last = this.drawVertices[this.drawVertices.length - 1];
        const lastPx = this.mapEngine.project(new GeoLatLng(last[1], last[0]));
        return (
            Math.hypot(point.x - lastPx.x, point.y - lastPx.y) <=
            DUPLICATE_CLICK_THRESHOLD_PX
        );
    }

    private isNearFirstVertex(point: GeoPoint2D): boolean {
        if (this.drawVertices.length === 0) return false;
        const first = this.drawVertices[0];
        const firstPx = this.mapEngine.project(
            new GeoLatLng(first[1], first[0]),
        );
        return (
            Math.hypot(point.x - firstPx.x, point.y - firstPx.y) <=
            this.snapClosePx
        );
    }

    private getOwnerWindow(): Window | null {
        return (
            this.containerEl?.ownerDocument?.defaultView ??
            (typeof window !== 'undefined' ? window : null)
        );
    }

    private clientToContainerPoint(
        ev: Pick<MouseEvent, 'clientX' | 'clientY'>,
    ): GeoPoint2D {
        if (!this.containerEl) {
            return { x: ev.clientX, y: ev.clientY };
        }
        const rect = this.containerEl.getBoundingClientRect();
        return {
            x: ev.clientX - rect.left,
            y: ev.clientY - rect.top,
        };
    }

    private isMouseEventLike(
        ev: unknown,
    ): ev is Pick<MouseEvent, 'clientX' | 'clientY'> {
        return Boolean(
            ev &&
            typeof ev === 'object' &&
            typeof (ev as MouseEvent).clientX === 'number' &&
            typeof (ev as MouseEvent).clientY === 'number',
        );
    }

    private extractMapPointAndCoord(rawEvent: unknown): {
        point: GeoPoint2D;
        coord: GeoLatLng;
        originalEvent?: Event;
    } {
        const ev = rawEvent as MapPointerEventLike | undefined;
        const point: GeoPoint2D = ev?.point
            ? { x: ev.point.x, y: ev.point.y }
            : this.isMouseEventLike(ev?.originalEvent)
              ? this.clientToContainerPoint(ev.originalEvent)
              : { x: 0, y: 0 };
        const coord =
            ev?.lngLat &&
            Number.isFinite(ev.lngLat.lat) &&
            Number.isFinite(ev.lngLat.lng)
                ? new GeoLatLng(ev.lngLat.lat, ev.lngLat.lng)
                : this.mapEngine.unproject(point);
        return { point, coord, originalEvent: ev?.originalEvent };
    }

    private attachListeners(): void {
        this.mapEngine.on('click', this.handleMapClick);
        this.mapEngine.on('dblclick', this.handleMapDoubleClick);
        this.mapEngine.on('mousemove', this.handleMapMouseMove);
        this.mapEngine.on('contextmenu', this.handleMapContextMenu);

        if (this.containerEl) {
            this.containerEl.addEventListener(
                'pointerdown',
                this.handleDomPointerDown,
            );
            this.containerEl.addEventListener('keydown', this.handleKeyDown);
        }
    }

    private detachListeners(): void {
        this.mapEngine.off('click', this.handleMapClick);
        this.mapEngine.off('dblclick', this.handleMapDoubleClick);
        this.mapEngine.off('mousemove', this.handleMapMouseMove);
        this.mapEngine.off('contextmenu', this.handleMapContextMenu);

        if (this.containerEl) {
            this.containerEl.removeEventListener(
                'pointerdown',
                this.handleDomPointerDown,
            );
            this.containerEl.removeEventListener('keydown', this.handleKeyDown);
        }
    }
}
