import { Read, type EntityId, type World } from "@takten/ecs";
import { Time } from "@takten/core";
import {
  Material,
  readShaderParamsInto,
  shaderParamSize,
  type RenderApi,
  type ShaderDef,
} from "@takten/render";
import { Texture, type BLEND_MODES, type UniformGroup } from "pixi.js";

import { worldOf, type PixiSyncContext } from "./backend";
import { BLENDS } from "./blend";
import { globalUboOf } from "./globalUbo";
import type { CustomShader } from "./meshNode";
import { densityOf, shownPixelSize } from "./pixelPicture";

/** The blend mode of an entity's `Material`, for what cannot use its shader. */
export function createBlendOf(world: World): (e: EntityId) => BLEND_MODES {
  const materials = world.query(Read(Material));
  const blend = world.field(Material, "blend");
  return (e) =>
    materials.count() > 0 && blend.has(e) ? (BLENDS[blend.get(e)] ?? "normal") : "normal";
}

/** Await a declared texture and report missing inputs before the first draw. */
export function materialMap(
  textureOf: PixiSyncContext["textureOf"],
  entity: EntityId,
  def: ShaderDef,
  handle: number,
): Texture | undefined {
  if (def.requiresMap && !handle)
    throw new Error(`[render-pixi] entity ${entity} Material ${def.name}: missing map texture`);
  return textureOf(handle) ?? (def.requiresMap ? undefined : Texture.EMPTY);
}

/** How an entity's `Material` wants it to be drawn. */
export interface Look {
  readonly blend: BLEND_MODES;
  readonly custom: CustomShader | undefined;
}

const PLAIN: Look = { blend: "normal", custom: undefined };

/**
 * Reads the `Material`s of a frame. Returns undefined while an entity's shader is loading.
 * Reuses internal scratch storage across calls; callers consume the returned object before the next `lookOf` call.
 */
export function createLookOf(
  context: PixiSyncContext,
): (e: EntityId, alpha: number) => Look | undefined {
  const { app, shaderOf, textureOf, renderer } = context;
  const world = worldOf(context);
  const q = world.query(Read(Material));
  const shader = world.field(Material, "shader");
  let paramScratch = new Float32Array(64);
  const customScratch: {
    def: ShaderDef;
    map: Texture;
    params: Float32Array;
    time: number;
    globalGroup: UniformGroup | undefined;
  } = {
    def: undefined as unknown as ShaderDef,
    map: Texture.EMPTY,
    params: paramScratch,
    time: 0,
    globalGroup: undefined,
  };
  const lookScratch: { blend: BLEND_MODES; custom: CustomShader | undefined } = {
    blend: "normal",
    custom: undefined,
  };
  return (e, alpha) => {
    if (q.count() === 0 || !shader.has(e)) return PLAIN;
    const material = world.get(e, Material);
    const blend = BLENDS[material.blend] ?? "normal";
    if (material.shader === 0) {
      lookScratch.blend = blend;
      lookScratch.custom = undefined;
      return lookScratch;
    }
    const def = shaderOf(material.shader);
    if (!def) return undefined;
    const map = materialMap(textureOf, e, def, material.map);
    if (!map) return undefined;
    const time = world.resource(Time).elapsed + alpha * app.stepDt;
    const needed = shaderParamSize(def);
    if (needed > paramScratch.length) {
      paramScratch = new Float32Array(Math.max(needed, paramScratch.length * 2));
    }
    readShaderParamsInto(world, e, Material, def, paramScratch);
    const activeRenderer = renderer();
    customScratch.def = def;
    customScratch.map = map;
    customScratch.params = paramScratch;
    customScratch.time = time;
    customScratch.globalGroup =
      def.globals && activeRenderer
        ? globalUboOf(activeRenderer)?.groupFor(def.globals)
        : undefined;
    lookScratch.blend = blend;
    lookScratch.custom = customScratch;
    return lookScratch;
  };
}

/** Pixels per world unit in the main view, see `densityOf`, or per unit of a screen layer. */
export function pixelsPerUnit(
  { size, views, layers, screenLayerTransform }: RenderApi,
  layer: number,
): number {
  const view = views.find((v) => v.kind === "2d");
  if (layers.defs[layer]?.space === "screen") {
    const scale = screenLayerTransform
      ? Math.hypot(screenLayerTransform.a, screenLayerTransform.b)
      : 1;
    return size.pixelRatio * scale;
  }
  if (!view) return size.pixelRatio;
  return densityOf(view, layers.defs[layer], size.pixelRatio);
}

/**
 * World units that a line of this many logical pixels takes in the main view, or units of a screen layer. In a picture
 * made of pixels it is as many whole ones as come closest, at least one.
 */
export function unitsOfLine(render: RenderApi, layer: number, width: number): number {
  const { views, layers, size, screenLayerTransform } = render;
  const view = views.find((v) => v.kind === "2d");
  const def = layers.defs[layer];
  if (def?.space === "screen") {
    if (!screenLayerTransform) return width;
    const scale = Math.hypot(screenLayerTransform.a, screenLayerTransform.b);
    return scale > 0 ? width / scale : width;
  }
  if (!view) return width;
  const pixelSize = def?.fullResolution ? 0 : shownPixelSize(view, size.pixelRatio);
  const units = width / Math.hypot(view.matrix.a, view.matrix.b);
  return pixelSize > 0 ? Math.max(1, Math.round(units / pixelSize)) * pixelSize : units;
}

/** Runs a geometry function and says in its errors which entity it was for. */
export function building<T>(what: string, build: () => T): T {
  try {
    return build();
  } catch (cause) {
    const reason = cause instanceof Error ? cause.message : String(cause);
    throw new Error(`[render-pixi] ${what}: ${reason}`, { cause });
  }
}

/** One Pixi object per entity slot, or whatever else is the key. Those nobody asked for during a frame are destroyed at its end. */
export class NodeMap<T extends { destroy(): void }, K = number> {
  private readonly nodes = new Map<K, { readonly node: T; seenAt: number }>();
  private frame = 0;

  constructor(private readonly create: () => T) {}

  get(key: K): T {
    let entry = this.nodes.get(key);
    if (!entry) {
      entry = { node: this.create(), seenAt: 0 };
      this.nodes.set(key, entry);
    }
    entry.seenAt = this.frame;
    return entry.node;
  }

  endFrame(): void {
    for (const [key, { node, seenAt }] of this.nodes) {
      if (seenAt === this.frame) continue;
      this.nodes.delete(key);
      node.destroy();
    }
    this.frame++;
  }

  dispose(): void {
    for (const { node } of this.nodes.values()) node.destroy();
    this.nodes.clear();
  }
}
