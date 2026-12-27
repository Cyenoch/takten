import type { App } from "@takten/core";
import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import {
  Billboard3D,
  Cutaway3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  modelPoseTargets3D,
  Primitive3D,
  Terrain3D,
  VisibilityRange3D,
  sampleDrawable3D,
  sampleModelAnimation3D,
  sampleModelPose3D,
} from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { showsLayer, type ViewRef } from "@takten/render";
import {
  GlobalTransform3D,
  sampleTransform3D,
  Transform3D,
  transform3DRevision,
} from "@takten/transform";

import type { NativeRender } from "./backend";
import { clipped, type CutawaySample } from "./spatialCutaway";
import { validateLight, type Lamp } from "./spatialLights";
import type {
  NativeModel,
  NativeModelBounds,
  NativeModelInstance,
  NativeModelScene,
} from "./spatialModel";
import type { NativeSpatialScene } from "./spatialScene";
import { resolveSurface, type FrameSurfaces } from "./spatialSurface";
import { selectTerrain, type TerrainTile } from "./spatialTerrain";
import {
  cameraPlane,
  poseBounds,
  scaleBound,
  unitBox,
  unitPlane,
  worldBounds,
  type Bounds,
  type Visibility,
  type VisibilityRange,
} from "./spatialVisibility";

interface ModelPlacement {
  readonly model: NativeModel;
  readonly selector: string;
  readonly scene: NativeModelScene;
  readonly transforms: Affine3D[];
  instance?: NativeModelInstance;
  sampleFrame: number;
  transform?: Affine3D;
}

interface ModelShape {
  kind: "model";
  base: ModelPlacement;
  detail: number;
}

type Shape =
  | ModelShape
  | { kind: "terrain"; tile: TerrainTile }
  | { kind: "solid"; mesh: number }
  | { kind: "billboard"; width: number; height: number; texture: number };

interface Actor {
  readonly entity: EntityId;
  shape: Shape;
  transform: Affine3D;
  layer: number;
  cast: boolean;
  receive: boolean;
  edgeShadow: boolean;
  frame: number;
  range?: VisibilityRange;
  bounds?: Bounds;
  local?: NativeModelBounds | null;
  error: number;
}

/** Only a previously presented fine mesh can extend its residence or apply hysteresis. */
interface Detail {
  age: number;
  revision: number;
}

interface Picture {
  readonly destination: number | undefined;
  // A held texture can outlive the entities and geometry used to draw it.
  readonly choices: WeakMap<ModelShape, Detail>;
}

interface Drawable {
  readonly layer: number;
  readonly visible: boolean;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly edgeShadow?: boolean;
}

function place(model: NativeModel, name: string, previous?: ModelPlacement): ModelPlacement {
  if (previous?.model === model && previous.selector === name) return previous;
  const scene = model.scene(name);
  return { model, selector: name, scene, transforms: [], sampleFrame: -1 };
}

export function samplePose(
  app: App,
  world: World,
  id: EntityId,
  alpha: number,
  model: NativeModel,
) {
  return (
    sampleModelPose3D(world, id, alpha) ??
    sampleModelAnimation3D(app, world, id, alpha, model.durationOf)
  );
}

function bindWorld(scene: NativeSpatialScene, world: World, presentation: boolean) {
  const registry = presentation ? scene.app.presentationComponents : scene.app.components;
  const indexed = registry.has(VisibilityRange3D.name);
  const ranges = indexed ? world.field(VisibilityRange3D, "base") : undefined;
  const transforms = world.field(Transform3D, "x");
  const animations = world.field(ModelAnimation3D, "playing");
  const primitives = world.query(Read(Primitive3D));
  const models = world.query(Read(Model3D));
  const terrain = indexed ? world.query(Read(Terrain3D)) : undefined;
  const billboards = world.query(Read(Billboard3D));
  const lights = world.query(Read(Light3D));
  const actors: Actor[] = [];
  const surfaces: FrameSurfaces = new Map();
  const bySlot: (Actor | undefined)[] = [];
  const loaded = new Map<number, NativeModel | undefined>();
  const refined = new Map<ModelShape, ModelPlacement>();
  let history = new Map<string, Picture>();
  let pending = new Map<string, Picture>();
  let render: NativeRender;
  let targets: ReadonlySet<EntityId> | undefined;
  let bindings: ReturnType<typeof scene.materials.current>;
  const domain = presentation ? "presentation" : undefined;

  function release(shape: Shape, next?: Shape) {
    if (shape.kind !== "model") return;
    if (next?.kind !== "model" || shape.base !== next.base) shape.base.instance?.dispose();
    refined.get(shape)?.instance?.dispose();
    refined.delete(shape);
  }

  function model(handle: number) {
    const cached = loaded.get(handle);
    if (cached || loaded.has(handle)) return cached;
    const current = scene.models.get(handle);
    loaded.set(handle, current);
    return current;
  }

  function selectModel(
    actor: Actor,
    shape: ModelShape,
    projection: Visibility,
    previous: WeakMap<ModelShape, Detail> | undefined,
    next: WeakMap<ModelShape, Detail>,
  ) {
    if (!shape.detail) return shape.base;
    const range = actor.range!;
    const last = previous?.get(shape);
    const prior =
      last && last.revision === transform3DRevision(world, actor.entity) ? last : undefined;
    const margin = prior ? range.hysteresis : 0;
    const exact =
      !actor.bounds ||
      projection.distance === 0 ||
      projection.distance < range.minimumDistance * (1 + margin) ||
      projection.projectedError(actor.error) > range.tolerance * (1 - margin) ||
      (prior && prior.age < range.residence);
    if (!exact) return shape.base;

    // LoaderBinding.get both starts deferred I/O and marks the asset used.
    // Keep drawing the resident base until a color view has a ready replacement.
    const full = model(shape.detail);
    if (!full) return shape.base;
    const priorPlacement = refined.get(shape);
    const placement = place(full, shape.base.selector, priorPlacement);
    if (placement !== priorPlacement) {
      priorPlacement?.instance?.dispose();
      refined.set(shape, placement);
    }
    next.set(shape, {
      age: prior && (!priorPlacement || placement === priorPlacement) ? prior.age + 1 : 1,
      revision: prior?.revision ?? transform3DRevision(world, actor.entity),
    });
    return placement;
  }

  function modelParts(actor: Actor, placement: ModelPlacement) {
    if (placement.sampleFrame !== scene.frame) {
      const pose =
        !targets || targets.has(actor.entity) || animations.has(actor.entity)
          ? samplePose(scene.app, world, actor.entity, scene.alpha, placement.model)
          : undefined;
      const { transform } = actor;
      if (pose) {
        const instance = (placement.instance ??= placement.scene.createInstance());
        instance.sample(pose);
      } else if (placement.instance) {
        placement.instance.dispose();
        placement.instance = undefined;
        placement.transform = undefined;
      }
      if (pose || placement.transform !== transform || !actor.bounds) {
        const parts = placement.instance?.parts ?? placement.scene.parts;
        for (let i = 0; i < parts.length; i++) {
          const out = (placement.transforms[i] ??= affine3D.identity());
          affine3D.multiply(out, transform, parts[i]!.transform);
        }
        placement.transform = transform;
        if (
          !placement.scene.bounds &&
          actor.shape.kind === "model" &&
          actor.shape.base === placement
        )
          actor.bounds = poseBounds(parts, placement.transforms, actor.error);
      }
      placement.sampleFrame = scene.frame;
    }
    return placement.instance?.parts ?? placement.scene.parts;
  }

  function previousActor(entity: EntityId) {
    const actor = bySlot[entitySlot(entity)];
    return actor?.entity === entity ? actor : undefined;
  }

  function update(backend: NativeRender, lamps: Lamp[]) {
    render = backend;
    bindings = scene.materials.current(world);
    surfaces.clear();
    loaded.clear();
    const columns = indexed ? world.readColumns(VisibilityRange3D) : undefined;
    targets = modelPoseTargets3D(world);
    const global = presentation ? world.readColumns(GlobalTransform3D) : undefined;
    let seen = 0;

    function rangeOf(entity: EntityId, prior?: VisibilityRange) {
      if (!columns || !ranges?.has(entity)) return;
      const row = entitySlot(entity);
      if (
        prior &&
        prior.chunk === columns.chunk[row] &&
        prior.zone === columns.zone[row] &&
        prior.near === columns.near[row] &&
        prior.far === columns.far[row] &&
        prior.base === columns.base[row] &&
        prior.minimumDistance === columns.minimumDistance[row] &&
        prior.deviation === columns.deviation[row] &&
        prior.tolerance === columns.tolerance[row] &&
        prior.hysteresis === columns.hysteresis[row] &&
        prior.residence === columns.residence[row] &&
        prior.shadowFar === columns.shadowFar[row]
      )
        return prior;
      const range = world.get(entity, VisibilityRange3D);
      if (!(
        Number.isFinite(range.near) &&
        Number.isFinite(range.far) &&
        Number.isFinite(range.deviation) &&
        Number.isFinite(range.tolerance) &&
        Number.isFinite(range.minimumDistance) &&
        Number.isFinite(range.shadowFar) &&
        range.near >= 0 &&
        (range.far === 0 || range.far > range.near) &&
        range.hysteresis >= 0 &&
        range.hysteresis < 1 &&
        range.deviation >= 0 &&
        range.tolerance > 0 &&
        range.minimumDistance >= 0 &&
        range.shadowFar >= 0
      ))
        throw new Error("[render-native] entity " + entity + " invalid VisibilityRange3D");
      return range;
    }

    function sample(entity: EntityId, last?: Affine3D) {
      // Only reuse a published global pose when the pose source rules out an attachment.
      // An unindexed source may resolve (or break) any link on this frame.
      const i = entitySlot(entity);
      if (global && last && targets && !targets.has(entity) && transforms.has(entity)) {
        if (
          last.m00 === global.m00[i] &&
          last.m01 === global.m01[i] &&
          last.m02 === global.m02[i] &&
          last.m03 === global.m03[i] &&
          last.m10 === global.m10[i] &&
          last.m11 === global.m11[i] &&
          last.m12 === global.m12[i] &&
          last.m13 === global.m13[i] &&
          last.m20 === global.m20[i] &&
          last.m21 === global.m21[i] &&
          last.m22 === global.m22[i] &&
          last.m23 === global.m23[i]
        )
          return last;
      }
      return sampleDrawable3D(world, entity, scene.alpha);
    }

    function add(
      entity: EntityId,
      data: Drawable,
      shape: Shape,
      local: NativeModelBounds | null,
      prior = previousActor(entity),
      range = rangeOf(entity, prior?.range),
    ) {
      if (prior?.frame === scene.frame)
        throw new Error("[render-native] entity " + entity + " requires a single spatial drawable");
      const transform = sample(entity, prior?.transform);
      if (!transform) return;
      const actor = prior ?? {
        entity,
        shape,
        transform,
        frame: -1,
        layer: data.layer,
        cast: data.castShadow,
        receive: data.receiveShadow,
        edgeShadow: data.edgeShadow ?? false,
        error: 0,
      };
      if (!prior) {
        actors.push(actor);
        bySlot[entitySlot(entity)] = actor;
      } else if (prior.shape !== shape) release(prior.shape, shape);
      if (actor.local !== local || actor.transform !== transform || actor.range !== range) {
        actor.error = range?.deviation ? scaleBound(transform) * range.deviation : 0;
        actor.local = local;
        actor.bounds = local ? worldBounds(transform, local, actor.error) : undefined;
      }
      actor.frame = scene.frame;
      actor.shape = shape;
      actor.transform = transform;
      actor.range = range;
      actor.layer = data.layer;
      actor.cast = data.castShadow;
      actor.receive = data.receiveShadow;
      actor.edgeShadow = data.edgeShadow ?? false;
      seen++;
      return actor;
    }

    const [data] = models.cursors;
    const modelColumns = world.readColumns(Model3D);
    for (let i = 0, count = models.count(); i < count; i++) {
      const entity = models.seek(i);
      const row = entitySlot(entity);
      const source = modelColumns.source[row];
      if (!modelColumns.visible[row] || !source || !render.isEntityVisible(entity, domain))
        continue;
      const prior = previousActor(entity);
      const range = rangeOf(entity, prior?.range);
      const handle = modelColumns.skin[row] || source;
      const resident = model(range?.base || handle);
      if (!resident) continue;
      const name = data.scene;
      const detail = range?.base && range.base !== handle ? handle : 0;
      let shape = prior?.shape.kind === "model" ? prior.shape : undefined;
      if (
        shape?.base.model !== resident ||
        shape.base.selector !== name ||
        shape.detail !== detail
      ) {
        shape = {
          kind: "model",
          base: place(resident, name, shape?.base),
          detail,
        };
      }
      const primary = shape.base;
      const actor = add(entity, data, shape, primary.scene.bounds, prior, range);
      if (actor && !primary.scene.bounds) modelParts(actor, primary);
    }
    primitives.each((entity, data) => {
      if (!data.visible || !render.isEntityVisible(entity, domain)) return;
      const mesh = scene.primitives.meshes[data.kind];
      add(entity, data, { kind: "solid", mesh }, data.kind === "plane" ? unitPlane : unitBox);
    });
    terrain?.each((entity, data) => {
      if (!data.visible || !render.isEntityVisible(entity, domain)) return;
      const tile = scene.terrain.get(data, scene.frame);
      add(entity, data, { kind: "terrain", tile }, tile.bounds);
    });
    billboards.each((entity, data) => {
      if (!data.visible || !render.isEntityVisible(entity, domain)) return;
      const { width, height, texture } = data;
      const actor = add(entity, data, { kind: "billboard", width, height, texture }, null);
      if (!actor) return;
      const { m03: x, m13: y, m23: z } = actor.transform;
      const radius = 0.5 * Math.sqrt(width * width + height * height);
      actor.bounds = { x, y, z, dx: radius, dy: radius, dz: radius };
    });
    lights.each((entity, data) => {
      if (!render.isEntityVisible(entity, domain)) return;
      const pose =
        data.kind === "ambient"
          ? affine3D.identity()
          : sampleTransform3D(world, entity, scene.alpha);
      validateLight(entity, data, pose);
      lamps.push({
        ...world.get(entity, Light3D),
        entity,
        pose,
        domain: presentation ? 1 : 0,
        visibility: rangeOf(entity),
      });
    });
    if (seen < actors.length) {
      let kept = 0;
      for (const actor of actors) {
        if (actor.frame === scene.frame) {
          actors[kept++] = actor;
          continue;
        }
        release(actor.shape);
        const slot = entitySlot(actor.entity);
        if (bySlot[slot] === actor) bySlot[slot] = undefined;
      }
      actors.length = kept;
    }
  }

  function draw(ref: ViewRef, projection: Visibility, shadow?: Visibility, cuts?: CutawaySample) {
    const { view, width, height } = projection;
    const key = [ref.world, ref.entity, ref.seat, ref.destination, width, height].join("/");
    const previous = history.get(key)?.choices;
    const next = new WeakMap<ModelShape, Detail>();
    pending.set(key, { destination: ref.destination, choices: next });
    for (const actor of actors) {
      if (!showsLayer(view, actor.layer)) continue;
      const { entity, bounds, range, shape, transform } = actor;
      const color = !bounds || projection.visible(bounds, range);
      const cast =
        actor.cast &&
        !!shadow &&
        (!bounds ||
          ((!range?.shadowFar || projection.distance < range.shadowFar) && shadow.visible(bounds)));
      if (!color && !cast) continue;
      if (color) scene.drawn++;
      const cut =
        cuts && world.has(entity, Cutaway3D)
          ? cuts(world.get(entity, Cutaway3D), !!bounds)
          : undefined;
      const depth = bounds
        ? projection.depth
        : (view.pose.m03 - transform.m03) * view.pose.m02 +
          (view.pose.m13 - transform.m13) * view.pose.m12 +
          (view.pose.m23 - transform.m23) * view.pose.m22;
      if (shape.kind === "model") {
        const placement = color
          ? selectModel(actor, shape, projection, previous, next)
          : shape.base;
        const parts = modelParts(actor, placement);
        const overrides = resolveSurface(
          surfaces,
          render,
          world,
          entity,
          bindings,
          placement.scene,
        );
        for (let i = 0; i < parts.length; i++) {
          const part = parts[i]!;
          const material = clipped(overrides?.[i] ?? part.material, cut);
          scene.draws.add(
            part.mesh,
            placement.transforms[i]!,
            material,
            depth,
            part.palette,
            cast,
            actor.receive,
            !color,
            actor.edgeShadow,
          );
        }
        continue;
      }
      const surface = resolveSurface(
        surfaces,
        render,
        world,
        entity,
        bindings,
        undefined,
        shape.kind === "billboard" ? shape.texture : undefined,
      )![0]!;
      let material = clipped(surface, cut);
      let matrix = transform;
      let mesh: number;
      if (shape.kind === "terrain") {
        const level = selectTerrain(
          shape.tile,
          projection.distance,
          range?.minimumDistance ?? 0,
          range?.tolerance ?? 1,
          projection.projectedError(scaleBound(transform), !color),
        );
        mesh = level.mesh;
        if (level.morph) material = { ...material, morph: level.morph };
      } else if (shape.kind === "billboard") {
        mesh = scene.primitives.meshes.plane;
        matrix = cameraPlane(view.pose, transform, shape.width, shape.height);
      } else mesh = shape.mesh;
      scene.draws.add(
        mesh,
        matrix,
        material,
        depth,
        undefined,
        cast,
        actor.receive,
        !color,
        actor.edgeShadow,
      );
    }
  }

  return {
    world,
    update,
    draw,
    beginBatch(held?: ReadonlyMap<number, unknown>) {
      pending.clear();
      if (held?.size) {
        for (const [key, picture] of history)
          if (picture.destination !== undefined && held.has(picture.destination))
            pending.set(key, picture);
      }
    },
    endBatch() {
      // A second view may still need the same placement. Retire it only after
      // the last view so switching to the base actually unpins animated models.
      for (const [shape, placement] of refined) {
        if (placement.sampleFrame === scene.frame) continue;
        placement.instance?.dispose();
        refined.delete(shape);
      }
    },
    presented() {
      history.clear();
      const old = history;
      history = pending;
      pending = old;
    },
    clear() {
      for (const actor of actors) release(actor.shape);
      actors.length = 0;
      surfaces.clear();
      bySlot.length = 0;
      targets = undefined;
      history.clear();
      pending.clear();
      loaded.clear();
    },
  };
}

export function bindSpatialWorlds(scene: NativeSpatialScene) {
  const { app } = scene;
  const states: ReturnType<typeof bindWorld>[] = [];
  if (app.components.has(Primitive3D.name)) states.push(bindWorld(scene, app.world, false));
  if (app.hasPresentation && app.presentationComponents.has(Primitive3D.name))
    states.push(bindWorld(scene, app.presentation, true));
  return states;
}
