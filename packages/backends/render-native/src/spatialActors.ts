import { validateModelSelection3D } from "@takten/assets";
import type { App } from "@takten/core";
import { entitySlot, Read, type EntityId, type World } from "@takten/ecs";
import {
  Billboard3D,
  Cutaway3D,
  casterCoverage3D,
  casterFade3D,
  detailBlend3D,
  Foliage3D,
  foliageProfile3D,
  type FoliageProfile3D,
  Decal3D,
  Light3D,
  Model3D,
  ModelAnimation3D,
  modelPoseTargets3D,
  OutlineSelection3D,
  type OutlineStyle3D,
  Primitive3D,
  Terrain3D,
  TerrainSurface3D,
  VisibilityRange3D,
  validateVisibilityRange3D,
  sampleDrawable3D,
  sampleFoliage3D,
  sampleModelAnimation3D,
  sampleModelPose3D,
} from "@takten/graphics3d";
import { affine3D, type Affine3D } from "@takten/math";
import { showsLayer, type ViewRef } from "@takten/render";
import {
  GlobalTransform3D,
  sampleTransform3D,
  StaticTransform3D,
  Transform3D,
  transform3DRevision,
} from "@takten/transform";

import type { NativeRender } from "./backend";
import { clipped, type CutawaySample } from "./spatialCutaway";
import { CAST_SUN, SHADOW_ONLY, STATIC_CASTER, type NativeBatchBuffer } from "./batch";
import { plantMaterial, SpatialFoliage } from "./spatialFoliage";
import type { SpatialDecals } from "./spatialDecals";
import type { LocalShadows } from "./spatialShadows";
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
  validatedPart?: string;
  validatedFoliage?: string;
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
  foliage?: FoliageProfile3D;
  terrainSurface?: ReturnType<NativeSpatialScene["terrainSurface"]>;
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

function validateFoliage(placement: ModelPlacement, slot: string, entity: EntityId) {
  if (slot === placement.validatedFoliage) return;
  if (!placement.scene.parts.some((part) => !slot || part.slot === slot))
    throw new Error(
      `[render-native] entity ${entity} Foliage3D.slot "${slot}" missing in ${placement.model.path} scene "${placement.scene.name}"`,
    );
  placement.validatedFoliage = slot;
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
  const foliage = indexed ? world.field(Foliage3D, "height") : undefined;
  const transforms = world.field(Transform3D, "x");
  const outfits = world.field(Model3D, "outfit");
  const animations = world.field(ModelAnimation3D, "playing");
  const primitives = world.query(Read(Primitive3D));
  const models = world.query(Read(Model3D));
  const outlines = new OutlineSelection3D(world);
  const terrain = indexed ? world.query(Read(Terrain3D)) : undefined;
  const layered = indexed ? world.field(TerrainSurface3D, "layers") : undefined;
  const billboards = world.query(Read(Billboard3D));
  const lights = world.query(Read(Light3D));
  const decals = world.query(Read(Decal3D));
  const actors: Actor[] = [];
  let hasFoliage = false;
  const surfaces: FrameSurfaces = new Map();
  const bySlot: (Actor | undefined)[] = [];
  const loaded = new Map<number, NativeModel | undefined>();
  const refined = new Map<ModelShape, ModelPlacement>();
  let history = new Map<string, Picture>();
  let pending = new Map<string, Picture>();
  let render: NativeRender;
  let targets: ReadonlySet<EntityId> | undefined;
  let selected: ReadonlyMap<EntityId, OutlineStyle3D>;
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

  function refinedPlacement(shape: ModelShape) {
    // LoaderBinding.get starts deferred I/O and marks the asset used by either pass.
    const full = model(shape.detail);
    if (!full) return shape.base;
    const prior = refined.get(shape);
    const placement = place(full, shape.base.selector, prior);
    if (placement !== prior) {
      prior?.instance?.dispose();
      refined.set(shape, placement);
    }
    return placement;
  }

  function selectModel(
    actor: Actor,
    shape: ModelShape,
    projection: Visibility,
    previous: WeakMap<ModelShape, Detail> | undefined,
    next: WeakMap<ModelShape, Detail>,
    blend: number | undefined,
  ) {
    if (!shape.detail) return shape.base;
    const range = actor.range!;
    const last = blend === undefined ? previous?.get(shape) : undefined;
    const prior =
      last && last.revision === transform3DRevision(world, actor.entity) ? last : undefined;
    const margin = prior ? range.hysteresis : 0;
    const exact =
      blend !== undefined
        ? blend > 0
        : !actor.bounds ||
          projection.distance === 0 ||
          projection.distance < range.minimumDistance * (1 + margin) ||
          projection.projectedError(actor.error) > range.tolerance * (1 - margin) ||
          (prior && prior.age < range.residence);
    if (!exact) return shape.base;

    const priorPlacement = refined.get(shape);
    const placement = refinedPlacement(shape);
    if (blend === undefined && placement !== shape.base)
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
      const outfit = outfits.get(actor.entity);
      let moved = false;
      if (pose || outfit || (placement.instance && placement.scene.hasOutfits)) {
        const instance = (placement.instance ??= placement.scene.createInstance());
        moved = instance.sample(pose, outfit);
      } else if (placement.instance) {
        placement.instance.dispose();
        placement.instance = undefined;
        placement.transform = undefined;
      }
      if (moved || placement.transform !== transform || !actor.bounds) {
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
          actor.bounds = poseBounds(
            parts,
            placement.transforms,
            actor.error + (actor.foliage?.padding ?? 0),
          );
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
    hasFoliage = false;
    const columns = indexed ? world.readColumns(VisibilityRange3D) : undefined;
    targets = modelPoseTargets3D(world);
    selected = outlines.sync();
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
        prior.transition === columns.transition[row] &&
        prior.shadowOnly === !!columns.shadowOnly[row] &&
        prior.shadowFade === columns.shadowFade[row] &&
        prior.shadowTolerance === columns.shadowTolerance[row] &&
        prior.shadowFar === columns.shadowFar[row]
      )
        return prior;
      const range = world.get(entity, VisibilityRange3D);
      validateVisibilityRange3D(entity, range);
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
      profile?: FoliageProfile3D,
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
      if (
        actor.local !== local ||
        actor.transform !== transform ||
        actor.range !== range ||
        actor.foliage !== profile
      ) {
        actor.error = range?.deviation ? scaleBound(transform) * range.deviation : 0;
        actor.local = local;
        actor.foliage = profile;
        actor.bounds = local
          ? worldBounds(transform, local, actor.error + (profile?.padding ?? 0))
          : undefined;
      }
      actor.frame = scene.frame;
      actor.shape = shape;
      if (layered?.has(entity)) {
        if (shape.kind !== "model" && shape.kind !== "terrain")
          throw new Error(
            `[render-native] entity ${entity} TerrainSurface3D requires Terrain3D or Model3D`,
          );
        actor.terrainSurface = world.read(entity, TerrainSurface3D, (data) =>
          scene.terrainSurface(data),
        );
      } else actor.terrainSurface = undefined;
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
      const profile = foliage?.has(entity)
        ? world.read(entity, Foliage3D, (value) => foliageProfile3D(value, prior?.foliage))
        : undefined;
      if (profile) {
        validateFoliage(primary, profile.slot, entity);
        hasFoliage = true;
      }
      const actor = add(entity, data, shape, primary.scene.bounds, prior, range, profile);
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
    decals.each((entity, data) => {
      if (!data.visible || !render.isEntityVisible(entity, domain)) return;
      const pose = sampleDrawable3D(world, entity, scene.alpha);
      if (pose)
        scene.projectors.push({
          entity,
          domain: Number(presentation),
          data: world.get(entity, Decal3D),
          pose: { ...pose },
        });
    });
    lights.each((entity, data) => {
      if (!render.isEntityVisible(entity, domain)) return;
      const pose =
        data.kind === "ambient"
          ? affine3D.identity()
          : sampleTransform3D(world, entity, scene.alpha);
      validateLight(entity, data, pose);
      if (data.kind === "spot") {
        // Camera culling, the projector and direct lighting share the sampled GPU axis.
        const x = Math.fround(pose.m02),
          y = Math.fround(pose.m12),
          z = Math.fround(pose.m22);
        const length = Math.sqrt(x * x + y * y + z * z) || 1;
        pose.m02 = x / length;
        pose.m12 = y / length;
        pose.m22 = z / length;
      }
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

  function draw(
    batch: NativeBatchBuffer,
    ref: ViewRef,
    projection: Visibility,
    local: LocalShadows,
    shadow?: Visibility,
    cuts?: CutawaySample,
    decals?: SpatialDecals,
  ) {
    const { view, width, height } = projection;
    const plants = hasFoliage
      ? new SpatialFoliage(batch, sampleFoliage3D(scene.app, view, scene.alpha))
      : undefined;
    const key = [ref.world, ref.entity, ref.seat, ref.destination, width, height].join("/");
    const previous = history.get(key)?.choices;
    const next = new WeakMap<ModelShape, Detail>();
    pending.set(key, { destination: ref.destination, choices: next });
    for (const actor of actors) {
      if (!showsLayer(view, actor.layer)) continue;
      const { entity, bounds, range, shape, transform } = actor;
      // Projection also updates distance and depth for the shadow passes.
      const color = (!bounds || projection.visible(bounds, range)) && !range?.shadowOnly;
      const fade = range && bounds ? casterFade3D(range, projection.distance) : 1;
      const eligible = actor.cast && fade > 0;
      const sun = eligible && shadow && (!bounds || shadow.visible(bounds));
      const faces =
        eligible && local.faceCount
          ? local.mask(bounds, range?.shadowTolerance ? actor.error : 0)
          : 0;
      if (!color && !sun && !faces) continue;
      let shadowFlags = (sun ? CAST_SUN : 0) | (color ? 0 : SHADOW_ONLY) | (faces << 8);
      const caster = faces ? entity | (presentation ? 1 << 30 : 0) : 0;
      if (faces && shape.kind !== "billboard" && world.has(entity, StaticTransform3D))
        shadowFlags |= STATIC_CASTER;
      if (color) scene.drawn++;
      const outline = color && selected.size ? selected.get(entity) : undefined;
      if (shape.kind === "solid" && outline?.part && outline.scope === "self")
        throw new Error(
          `[render-native] entity ${entity} Outline3D.part "${outline.part}" requires Model3D`,
        );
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
        const profile = actor.foliage;
        const plant = profile && plants?.bind(profile, bounds);
        let blend: number | undefined;
        if (color && shape.detail && range?.transition) {
          blend = bounds
            ? Math.fround(
                detailBlend3D(range, projection.distance, projection.projectedError(actor.error)),
              )
            : 1;
        }
        const active = color
          ? selectModel(actor, shape, projection, previous, next, blend)
          : shape.base;
        // The culling lens includes a guard texel. Measure the unpadded light raster.
        let shadowLevel: ModelPlacement | undefined;
        if (shape.detail && range?.shadowTolerance && (sun || faces)) {
          const directional = sun
            ? shadow.projectedError(actor.error) * (1 + 1 / shadow.height)
            : 0;
          const texels = Math.max(directional, faces ? local.errorTexels : 0);
          shadowLevel =
            !bounds || texels > range.shadowTolerance ? refinedPlacement(shape) : shape.base;
        }
        const fraction = active !== shape.base && blend && blend < 1 ? blend : 0;
        const second = fraction ? shape.base : shadowLevel !== active ? shadowLevel : undefined;
        for (let level = 0; level < (second ? 2 : 1); level++) {
          const placement = level === 0 ? active : second!;
          const coverage = level === 0 ? fraction : -fraction;
          const visible = color && (level === 0 || !!fraction);
          const casts = shadowFlags && (!shadowLevel || shadowLevel === placement);
          if (!visible && !casts) continue;
          if (profile && placement !== shape.base) validateFoliage(placement, profile.slot, entity);
          if (
            outline?.part &&
            outline.scope === "self" &&
            outline.part !== placement.validatedPart
          ) {
            validateModelSelection3D(placement.model.path, placement.model.descriptor, {
              scene: placement.scene.name,
              part: outline.part,
            });
            placement.validatedPart = outline.part;
          }
          const parts = modelParts(actor, placement);
          const flags = casts
            ? placement.instance
              ? shadowFlags & ~STATIC_CASTER
              : shadowFlags
            : 0;
          const overrides = resolveSurface(
            surfaces,
            render,
            world,
            entity,
            bindings,
            actor.terrainSurface,
            placement.scene,
          );
          for (let i = 0; i < parts.length; i++) {
            const part = parts[i]!;
            if (!part.triangles) continue;
            let material = clipped(overrides?.[i] ?? part.material, cut);
            // Generated levels share blended geometry. Submit it once with its original opacity.
            const shared = coverage > 0 && material.alphaMode === "blend";
            if (shared && !(casts && shadowLevel)) continue;
            const show = visible && !shared;
            const detail = material.alphaMode === "blend" ? 0 : coverage;
            const mask = shadowLevel ? 0 : detail;
            const shadowCoverage = fade < 1 ? casterCoverage3D(fade, mask) : mask;
            if (plant && (!profile.slot || profile.slot === part.slot))
              material = plantMaterial(plant, material);
            scene.draws.add(
              part.mesh,
              placement.transforms[i]!,
              show && decals ? decals.apply(material, actor.layer, bounds) : material,
              depth,
              part.palette,
              show ? flags : flags | SHADOW_ONLY,
              actor.receive,
              actor.edgeShadow,
              caster,
              show ? outline : undefined,
              part.ranges,
              presentation,
              detail,
              shadowCoverage,
            );
          }
        }
        continue;
      }
      const surface = resolveSurface(
        surfaces,
        render,
        world,
        entity,
        bindings,
        actor.terrainSurface,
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
        color && decals ? decals.apply(material, actor.layer, bounds) : material,
        depth,
        undefined,
        shadowFlags,
        actor.receive,
        actor.edgeShadow,
        caster,
        shape.kind === "solid" ? outline : undefined,
        undefined,
        presentation,
        0,
        fade < 1 ? fade : 0,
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
    submitted(presented: boolean) {
      // An offscreen-only submission may advance texture LOD, but it cannot
      // replace the last displayed detail choices of a canvas camera.
      if (!presented) {
        for (const [key, picture] of pending)
          if (picture.destination === undefined) pending.delete(key);
        for (const [key, picture] of history)
          if (picture.destination === undefined) pending.set(key, picture);
      }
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
