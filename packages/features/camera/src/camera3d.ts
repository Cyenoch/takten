import {
  bool,
  defineComponent,
  entitySlot,
  enumField,
  f64,
  i32,
  Read,
  u32,
  type EntityId,
  type World,
} from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { affine3D } from "@takten/math";
import {
  DepthOfField,
  view3D,
  type SpatialCameraSample,
  type SpatialRange,
  type RenderSize,
} from "@takten/render";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { provideSpatialCameras } from "./layer";
import { LocalCamera, type CameraLocalState, type LocalChoice, type OrbitInput } from "./local";
import { SpatialCameras } from "./components";
import {
  CameraRig3D,
  lookAt,
  queueOrbit,
  queueShake,
  resolveShot,
  type SpatialFrame,
} from "./rig3d";
import { viewportOf } from "./view";
import { cameraTarget, inOrder, type Found } from "./views";
import { VisibilityNotifier3D } from "./visibility";

/** Looks down the local −Z axis of a rigid Transform3D, with +Y up. */
export const Camera3D = defineComponent(
  "Camera3D",
  {
    active: bool(true),
    /** Cameras draw in ascending order, then entity slot. */
    order: i32(0),
    projection: enumField(["perspective", "orthographic"]),
    /** Weighted blending for overlapping translucent surfaces on capable devices. */
    transparency: enumField(["sorted", "wboit"]),
    /** Test opaque batches against current-view depth. WebGPU uses medium and high quality. */
    occlusionCulling: enumField(["off", "auto"]),
    /** Vertical perspective field of view in radians, strictly between zero and π. */
    fovY: f64(Math.PI / 3),
    /** Full vertical span in world units for orthographic projection. */
    height: f64(10),
    /** Positive forward depth of the near clip plane. */
    near: f64(0.1),
    /** Forward depth of the far clip plane, greater than near. */
    far: f64(1000),
    /** Fractions of the canvas or texture size. */
    viewportX: f64(0),
    viewportY: f64(0),
    viewportWidth: f64(1),
    viewportHeight: f64(1),
    /** 0xRRGGBB. */
    clearColor: u32(0),
    /** Bit i shows world layer i. Layers from 32 on are always visible. */
    layerMask: u32(0xffffffff),
  },
  { storage: "sparse", capacity: 16 },
);

/** Apply a perspective shot in the camera parent's frame and return its vertical span at the aim point. */
export function setCameraShot3D(world: World, camera: EntityId, shot: SpatialCameraSample) {
  const {
    x,
    y,
    z,
    targetX,
    targetY,
    targetZ,
    fovY,
    aperture,
    focusDistance,
    sensorHeight,
    maxBlurRadius,
  } = shot;
  const target = { x: targetX, y: targetY, z: targetZ };
  const offset = { x: x - targetX, y: y - targetY, z: z - targetZ };
  const distance = Math.hypot(offset.x, offset.y, offset.z);
  if (!(fovY > 0 && fovY < Math.PI) || !(distance > 0 && Number.isFinite(distance)))
    throw new Error(
      `[camera] entity ${camera}: expected a valid perspective angle and distinct eye and target`,
    );
  const pose = affine3D.decompose(lookAt(target, offset));
  if (aperture !== undefined) {
    const lens = { enabled: true, aperture, focusDistance, sensorHeight, maxBlurRadius };
    if (world.has(camera, DepthOfField)) world.set(camera, DepthOfField, lens);
    else world.add(camera, DepthOfField, lens);
  } else if (world.has(camera, DepthOfField))
    world.setField(camera, DepthOfField, "enabled", false);
  world.set(camera, Transform3D, pose);
  world.set(camera, Camera3D, { projection: "perspective", fovY });
  return (distance * sensorHeight) / shot.focalLength;
}

function spatialCameras(world: World, presentation: boolean) {
  const query = world.query(Read(Camera3D));
  const [cam] = query.cursors;
  const destinationOf = (camera: EntityId) => cameraTarget(world, camera)?.texture ?? "canvas";
  return {
    component: Camera3D,
    destination: destinationOf,
    impulse(app: App, camera: EntityId, state: CameraLocalState) {
      return queueShake(app, world, camera, state, destinationOf(camera));
    },
    setRange(
      camera: EntityId,
      state: CameraLocalState,
      value: SpatialRange | null,
      destination: number | "canvas",
    ) {
      if (!world.isAlive(camera) || !world.has(camera, Camera3D)) return;
      if (destination !== (cameraTarget(world, camera)?.texture ?? "canvas")) return;
      if (!value) {
        state.range = undefined;
        return;
      }
      const { far, horizonStart, horizonEnd, shadowFadeStart, shadowDistance, shadowStrength } =
        value;
      const check = (key: keyof SpatialRange, valid: boolean) => {
        if (!valid || !Number.isFinite(value[key]))
          throw new RangeError(
            "[camera] entity " + camera + ": invalid range." + key + " = " + value[key],
          );
      };
      check("far", far > world.getField(camera, Camera3D, "near"));
      check("horizonStart", horizonStart >= 0);
      check("horizonEnd", horizonEnd > horizonStart && horizonEnd <= far);
      check("shadowFadeStart", shadowFadeStart >= 0);
      check("shadowDistance", shadowDistance > shadowFadeStart && shadowDistance <= far);
      check("shadowStrength", shadowStrength >= 0 && shadowStrength <= 1);
      state.range = { destination, value: { ...value } };
    },
    orbit(app: App, camera: EntityId, state: CameraLocalState, input: OrbitInput) {
      if (!world.isAlive(camera) || !world.has(camera, Camera3D)) return;
      const destination = destinationOf(camera);
      if ((input.destination ?? "canvas") !== destination) return;
      queueOrbit(app, world, camera, state, input, destination);
    },
    collect(
      found: Found[],
      alpha: number,
      size: RenderSize,
      local: LocalChoice,
      frame?: SpatialFrame,
    ) {
      for (let i = 0, count = query.count(); i < count; i++) {
        const camera = query.seek(i);
        if (!cam.active) continue;
        const target = cameraTarget(world, camera);
        if (!target && local.cameras && !local.cameras.includes(camera)) continue;
        const { projection: kind, near, clearColor, layerMask } = cam;
        const state = local.stateOf(camera);
        const destination = target?.texture ?? "canvas";
        const override = state?.range?.destination === destination ? state.range.value : undefined;
        const far = override?.far ?? cam.far;
        const authored = view3D({
          camera,
          ...(presentation && { cameraWorld: world }),
          seat: state?.seat,
          ...(override && {
            range: {
              horizonStart: override.horizonStart,
              horizonEnd: override.horizonEnd,
              shadowDistance: override.shadowDistance,
              shadowFadeStart: override.shadowFadeStart,
              shadowStrength: override.shadowStrength,
            },
          }),
          viewport: viewportOf(cam, target ?? size),
          transparency: cam.transparency,
          occlusionCulling: cam.occlusionCulling,
          clearColor,
          layerMask,
          pose: sampleTransform3D(world, camera, alpha),
          projection:
            kind === "perspective"
              ? { kind, near, far, fovY: cam.fovY }
              : { kind, near, far, height: cam.height },
        });
        const view = frame
          ? resolveShot(world, authored, local, target?.texture ?? "canvas", frame)
          : authored;
        const entry = { order: cam.order, slot: entitySlot(camera), view };
        if (target) {
          const { texture, clearAlpha, everyFrames, samples } = target;
          if (samples !== 1 && samples !== 2 && samples !== 4)
            throw new Error(`[camera] camera ${camera}: RenderTarget2D.samples must be 1, 2 or 4`);
          found.push({ ...entry, target: { view, texture, clearAlpha, everyFrames, samples } });
        } else {
          found.push(entry);
        }
      }
    },
  };
}

export type SpatialCameraSource = ReturnType<typeof spatialCameras>;

/** Collect requested variants before the first frame, without advancing a rig or consuming input. */
export function spatialViewsForPreparation(app: App, size: RenderSize) {
  const found: Found[] = [];
  const local = app.get(LocalCamera) as LocalChoice;
  if (app.world.hasResource(SpatialCameras)) {
    app.world.getResource(SpatialCameras).collect(found, 1, size, local);
  }
  if (app.hasPresentation && app.presentation.hasResource(SpatialCameras)) {
    app.presentation.getResource(SpatialCameras).collect(found, 1, size, local.presentation);
  }
  return found
    .sort(inOrder)
    .flatMap(({ view, target }) =>
      view.kind === "3d" ? [{ view, destination: target?.texture, target }] : [],
    );
}

/** Adds spatial cameras to the existing camera frame, including its presentation-World priority. */
export function camera3D({
  storage = "simulation",
}: { storage?: "simulation" | "presentation" } = {}): Plugin {
  return {
    name: "camera3D",
    requires: ["camera", "transform3D"],
    build(b) {
      if (storage === "simulation")
        b.component(Camera3D, CameraRig3D, VisibilityNotifier3D, DepthOfField);
      else b.presentationComponent(Camera3D, CameraRig3D, VisibilityNotifier3D, DepthOfField);
      provideSpatialCameras(b, Camera3D.name, spatialCameras);
    },
  };
}
