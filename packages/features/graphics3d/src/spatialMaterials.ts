import { Assets } from "@takten/assets";
import type { App, WorldRef } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import { Billboard3D, Model3D, Primitive3D, Surface3D, Terrain3D } from "./components";
import {
  sampleSpatialMaterial,
  PostShader,
  shaderHandle,
  packShaderParams,
  type ShaderDef,
  surfaceHandle,
  uniformSlots,
  type Uniforms,
  type UniformWriter,
  type SpatialMaterialValues,
  type SurfaceProgram,
} from "@takten/render";

interface Binding {
  readonly current: () => boolean;
  readonly shader: SurfaceProgram;
  values?: SpatialMaterialValues;
}

/** Only the component selects a program. A writer owns one revision of its inputs. */
export class SpatialMaterials {
  private readonly post = new Map<
    World,
    Map<EntityId, { valid: () => boolean; values?: Float32Array }>
  >();
  private readonly bindings = new Map<World, Map<EntityId, Binding>>();
  private readonly detach: (() => void)[] = [];
  private generation = 0;

  constructor(private readonly app: App) {}

  // A simulation rollback leaves presentation entities and their committed inputs alive.
  private ownerTimeline(world: World) {
    const epoch = this.app.timelineEpoch;
    const restore = world.restoreCount;
    return () => epoch === this.app.timelineEpoch && restore === world.restoreCount;
  }

  postInputs(world: World, entity: EntityId) {
    const binding = this.post.get(world)?.get(entity);
    if (binding?.valid()) return binding.values;
    this.post.get(world)?.delete(entity);
    return undefined;
  }

  private bindPost<U extends Uniforms>(
    world: World,
    entity: EntityId,
    shader: ShaderDef<U>,
  ): UniformWriter<U> {
    const handle = shaderHandle(this.app.get(Assets), shader);
    const timeline = this.ownerTimeline(world);
    const generation = this.generation;
    const valid = () =>
      timeline() &&
      world.has(entity, PostShader) &&
      world.getField(entity, PostShader, "shader") === handle;
    if (!valid())
      throw new Error(shader.name + ": entity " + entity + " requires matching PostShader.shader");
    let entries = this.post.get(world);
    if (!entries) {
      this.post.set(world, (entries = new Map()));
      this.detach.push(world.onRemove(PostShader, (_, id) => this.post.get(world)?.delete(id)));
    }
    const binding: { valid: () => boolean; values?: Float32Array } = {
      valid,
      values: this.postInputs(world, entity),
    };
    entries.set(entity, binding);
    const slots = uniformSlots(shader.uniforms, shader.name);
    let pending: Record<string, number | ArrayLike<number>> = {};
    const isCurrent = () =>
      generation === this.generation && entries.get(entity) === binding && valid();
    const check = () => {
      if (!isCurrent()) throw new Error(shader.name + ": stale post writer for entity " + entity);
    };
    return {
      isCurrent,
      set(name, value) {
        check();
        pending[name] = value;
      },
      commit(sample = {}) {
        check();
        try {
          if (sample.detail !== undefined)
            throw new Error(shader.name + ": detail requires a spatial material");
          if (sample.layers !== undefined)
            throw new Error(shader.name + ": material layers require a spatial material");
          if (sample.map !== undefined || sample.time !== undefined)
            throw new Error(shader.name + ": use the camera clock and PostShader.map");
          // Patch the last published floats, never the caller's mutable source arrays.
          const previous = binding.values;
          if (previous && !sample.uniforms) {
            if (!Object.keys(pending).length) return;
            for (const slot of slots) {
              if (Object.hasOwn(pending, slot.name)) continue;
              pending[slot.name] =
                slot.isArray || slot.size > 1
                  ? previous.subarray(slot.offset, slot.offset + slot.size)
                  : previous[slot.offset]!;
            }
          }
          binding.values = packShaderParams(
            shader,
            sample.uniforms ?? (pending as SpatialMaterialValues<U>["uniforms"]),
          );
        } finally {
          pending = {};
        }
      },
      release() {
        if (entries.get(entity) === binding) entries.delete(entity);
      },
    };
  }

  bind<U extends Uniforms>(
    owner: WorldRef,
    shader: SurfaceProgram<U> | ShaderDef<U>,
  ): UniformWriter<U> {
    const world = owner.world === "game" ? this.app.world : this.app.presentation;
    const { entity } = owner;
    if (!shader.spatial) return this.bindPost(world, entity, shader);
    const handle = surfaceHandle(shader);
    const label = shader.sourceFile + ": entity " + entity;
    if (shader.lighting === "pbr" && (shader.spatial.color || shader.spatial.depth))
      throw new Error(label + " PBR variant reads the writing attachment");
    if (!world.has(entity, Surface3D) || world.getField(entity, Surface3D, "shader") !== handle)
      throw new Error(label + " requires matching Surface3D.shader");
    const registry = owner.world === "game" ? this.app.components : this.app.presentationComponents;
    const terrain = registry.has(Terrain3D.name);
    const drawable = world.has(entity, Model3D)
      ? Model3D
      : world.has(entity, Billboard3D)
        ? Billboard3D
        : world.has(entity, Primitive3D)
          ? Primitive3D
          : terrain && world.has(entity, Terrain3D)
            ? Terrain3D
            : undefined;
    if (!drawable) throw new Error(label + " requires a drawable");
    const slot = world.getField(entity, Surface3D, "slot");
    const source = drawable === Model3D ? world.get(entity, Model3D) : undefined;
    const timeline = this.ownerTimeline(world);
    const generation = this.generation;
    let entries = this.bindings.get(world);
    if (!entries) {
      this.bindings.set(world, (entries = new Map()));
      for (const component of [
        Surface3D,
        Model3D,
        Billboard3D,
        Primitive3D,
        ...(terrain ? [Terrain3D] : []),
      ])
        this.detach.push(
          world.onRemove(component, (_, id) => this.bindings.get(world)?.delete(id)),
        );
    }
    const binding: Binding = {
      shader,
      current: () =>
        timeline() &&
        world.has(entity, drawable) &&
        world.has(entity, Surface3D) &&
        world.getField(entity, Surface3D, "shader") === handle &&
        world.getField(entity, Surface3D, "slot") === slot &&
        (!source ||
          (world.getField(entity, Model3D, "source") === source.source &&
            world.getField(entity, Model3D, "skin") === source.skin &&
            world.getField(entity, Model3D, "scene") === source.scene)),
    };
    const prior = entries.get(entity);
    if (prior?.current()) binding.values = prior.values;
    entries.set(entity, binding);
    const pending: Record<string, number | ArrayLike<number>> = {};
    const isCurrent = () =>
      generation === this.generation && entries.get(entity) === binding && binding.current();
    const check = () => {
      if (!isCurrent()) throw new Error(label + ": stale uniform writer");
    };
    return {
      isCurrent,
      set(name, value) {
        check();
        pending[name] = value;
      },
      commit(sample = {}) {
        check();
        const previous = binding.values;
        const map =
          sample.map ??
          previous?.map ??
          (drawable === Billboard3D
            ? world.getField(entity, Billboard3D, "texture")
            : world.getField(entity, Surface3D, "texture"));
        try {
          binding.values = sampleSpatialMaterial(shader, {
            time: sample.time ?? previous?.time ?? 0,
            map,
            detail: sample.detail ?? previous?.detail,
            layers: sample.layers ?? previous?.layers,
            uniforms: sample.uniforms ?? { ...previous?.uniforms, ...pending },
          });
        } finally {
          for (const key of Object.keys(pending)) delete pending[key];
        }
      },
      release() {
        if (entries.get(entity) === binding) entries.delete(entity);
      },
    };
  }

  current(world: World) {
    const entries = this.bindings.get(world);
    if (entries) for (const [id, binding] of entries) if (!binding.current()) entries.delete(id);
    return entries;
  }

  invalidateWriters() {
    this.generation++;
  }

  dispose() {
    for (const release of this.detach) release();
    for (const entries of this.bindings.values()) entries.clear();
    this.bindings.clear();
    for (const entries of this.post.values()) entries.clear();
    this.post.clear();
  }
}
