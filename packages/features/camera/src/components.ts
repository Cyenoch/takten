import {
  bool,
  defineComponent,
  defineRuntimeResource,
  eid,
  f32,
  f64,
  i32,
  u32,
  u8,
} from "@takten/ecs";
import type { SpatialCameraSource } from "./camera3d";

/** Installed only in Worlds where the spatial camera plugin registers its component. */
export const SpatialCameras = defineRuntimeResource<"SpatialCameras", SpatialCameraSource>(
  "SpatialCameras",
);

/** How a `Camera2D` maps `viewHeight` to pixels per world unit across viewport aspect ratios. */
export const FovMode = {
  Height: 0,
  MinSpan: 1,
  EqualArea: 2,
} as const;

export type FovMode = (typeof FovMode)[keyof typeof FovMode];

/** Cameras are few; sparse storage keeps them from costing a row per entity in every snapshot. */
const FEW = { storage: "sparse", capacity: 16 } as const;

/** Looks at its entity's `Transform2D` position (the transform's rotation and scale are ignored). */
export const Camera2D = defineComponent(
  "Camera2D",
  {
    active: bool(true),
    /** Cameras draw in ascending order; the lowest is the main one, used by `render.screenToWorld`. */
    order: i32(0),
    zoom: f64(1),
    /**
     * World units that fit the viewport's height at zoom 1 (under `FovMode.Height`), or at `refAspect` (under
     * `FovMode.MinSpan` / `FovMode.EqualArea`). 0: one world unit is one logical pixel.
     */
    viewHeight: f64(0),
    /** A `FovMode`: `0` keeps `viewHeight`, `1` fits `viewHeight` and `viewHeight * refAspect`, `2` preserves visible area. */
    fovMode: u8(FovMode.Height),
    /** Reference width-to-height ratio used by `FovMode.MinSpan` and `FovMode.EqualArea`. */
    refAspect: f64(16 / 9),
    /** Minimum world units visible across the shorter viewport axis; 0 disables clamping. */
    minVisibleWorldSpan: f64(0),
    /**
     * For pixel art: world units per pixel of the picture, usually 1. The world is drawn with pixels of that size and
     * scaled up, so that all of them are equally large at any zoom, also turned and between whole positions. World
     * layers with `fullResolution` are drawn sharp on top. 0 is off.
     */
    pixelSize: f64(0),
    /**
     * With a `pixelSize`: off, the view moves smoothly and things in it go from pixel to pixel, which shows on a target it
     * follows closely. On, the view goes from pixel to pixel too, and such a target stands still in the picture.
     */
    pixelSnap: bool(false),
    /** Radians. */
    rotation: f64(0),
    /** Part of the canvas it draws to, as fractions of the canvas size. */
    viewportX: f64(0),
    viewportY: f64(0),
    viewportWidth: f64(1),
    viewportHeight: f64(1),
    /** 0xRRGGBB. */
    clearColor: u32(0x000000),
    /** Bit `i` shows world layer `i`; layers from 32 on are always shown. */
    layerMask: u32(0xffffffff),
    /** Moves towards this entity every step; nothing happens while it is null or has no `Transform2D`. */
    follow: eid(),
    /** Seconds the camera lags behind a target moving at constant speed; 0 sticks to it. */
    smoothing: f64(0),
    /**
     * World units the target may be away from the centre, to each side, before the camera moves; then it only
     * makes up the rest.
     */
    deadZoneX: f64(0),
    deadZoneY: f64(0),
    /**
     * Seconds ahead of a followed target that the view looks, at the target's speed smoothed over 0.3 s. Presentation
     * only, like everything below that the simulation does not need.
     */
    lookahead: f64(0),
    /** The furthest the view looks ahead, as a part of the height it shows. */
    lookaheadLimit: f64(0.12),
    /** World units from what the camera looks at to the middle of the view, e.g. towards where the player aims. */
    offsetX: f64(0),
    offsetY: f64(0),
    /** Seconds the shown zoom lags behind `zoom`, on a log scale so that zooming in and out feel the same. 0 jumps. */
    zoomSmoothing: f64(0),
    /**
     * Frames every `CameraTarget` of this group instead of following: the middle of their weighted positions, and as
     * close as `zoom` allows while all of them fit. It zooms out at once and in with `zoomSmoothing`. 0 is off.
     */
    group: u32(0),
    /** The furthest a group may make the camera zoom out. */
    minZoom: f64(0.25),
    /** Takes the bounds of the `CameraZone` the followed target is in, over 0.4 s. */
    zones: bool(false),
    /**
     * Shows nothing outside the rectangle below. The simulation keeps the camera's centre inside it; the
     * canvas size is only known to the presentation, which therefore does the rest without writing it back.
     */
    bounded: bool(false),
    minX: f64(0),
    minY: f64(0),
    maxX: f64(0),
    maxY: f64(0),
  },
  FEW,
);

/** How a camera shakes on this device, after `LocalCamera.shake` and `kick`. Only the picture moves, never the transform. */
export const CameraShake = defineComponent(
  "CameraShake",
  {
    /** Trauma lost per second. */
    decay: f64(1.5),
    /** World units at trauma 1. */
    maxOffset: f64(16),
    /** Radians at trauma 1. */
    maxRotation: f64(0.04),
    /** Swings per second. */
    frequency: f64(8),
    /**
     * Keeps the shaken view inside the camera's bounds: at an edge it only swings inwards, it turns only where the
     * turned view still fits, and where the view is as large as the bounds it does not shake. Off, shake may show up to
     * `maxOffset` beyond them.
     */
    insideBounds: bool(false),
    /** Reference depth in metres for perspective visual-angle shake when no rig target is active. */
    depthMetres: f32(10),
    /** Maximum local Z dolly displacement in metres at trauma 1 on spatial cameras. */
    maxDolly: f32(0),
    /** Maximum local yaw angle in radians at trauma 1 on spatial cameras. */
    maxYaw: f32(0),
    /** Maximum local pitch angle in radians at trauma 1 on spatial cameras. */
    maxPitch: f32(0),
  },
  FEW,
);

/** Kept in the picture by cameras whose `group` is the same. */
export const CameraTarget = defineComponent(
  "CameraTarget",
  {
    group: u32(1),
    /** How much it pulls the middle of the view towards itself; 0 only keeps it in the picture. */
    weight: f64(1),
    /** World units around its position that stay in the picture too. */
    radius: f64(0),
  },
  { storage: "sparse", capacity: 64 },
);

/** A room: a camera with `zones` that follows a target inside it shows only this rectangle around the entity. */
export const CameraZone = defineComponent(
  "CameraZone",
  {
    /** In world units, centred on the entity's position. */
    width: f64(0),
    height: f64(0),
  },
  { storage: "sparse", capacity: 256 },
);
