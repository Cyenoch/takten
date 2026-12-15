import {
  sameGlobalShaderParamsSchema,
  writeGlobalShaderParamsInto,
  type GlobalShaderParamsDef,
} from "@takten/render";
import { UniformGroup, type Renderer } from "pixi.js";

/**
 * Distinct UBO field name per `vec4` count so Pixi's `UniformGroup._signature`
 * (which hashes field names and types, ignoring `size`) never collides across global UBO schemas.
 */
export function globalParamUniformName(def: GlobalShaderParamsDef): string {
  return `uGlobalParams_${def.layout.vectorCount}`;
}

/** Creates a `std140` / WGSL-aligned static `UniformGroup` backed by `{ ubo: true, isStatic: true }`. */
export function createGlobalUniformGroup(
  def: GlobalShaderParamsDef,
  initialData?: Float32Array,
): UniformGroup {
  const fieldName = globalParamUniformName(def);
  const data = new Float32Array(def.layout.floatLength);
  if (initialData) {
    data.set(initialData);
  } else if (def.defaults !== undefined) {
    writeGlobalShaderParamsInto(def, def.defaults, data, 0);
  }
  return new UniformGroup(
    {
      [fieldName]: {
        value: data,
        type: "vec4<f32>",
        size: def.layout.vectorCount,
      },
    },
    { ubo: true, isStatic: true },
  );
}

/**
 * Owns one shared `UniformGroup` per renderer for `GlobalShaderParams`, updating its backing
 * buffer in place only when dirty and stamping GC `_gcLastUsed` without steady-state allocations.
 */
export class GlobalUboController {
  private def: GlobalShaderParamsDef | undefined;
  private fieldName = "";
  private group: UniformGroup | undefined;
  private version = -1;

  sync(
    def: GlobalShaderParamsDef | undefined,
    source: Float32Array,
    version: number,
    gcNow?: number,
  ): UniformGroup | undefined {
    if (!def) return undefined;
    if (!this.def || !this.group || !sameGlobalShaderParamsSchema(this.def, def)) {
      this.group?.buffer?.destroy();
      this.def = def;
      this.fieldName = globalParamUniformName(def);
      this.group = createGlobalUniformGroup(def, source);
      this.version = version;
    } else if (this.version !== version) {
      const dst = this.group.uniforms[this.fieldName] as Float32Array;
      dst.set(source);
      this.group.update();
      this.version = version;
    }
    if (gcNow !== undefined && this.group.buffer) {
      this.group._gcLastUsed = gcNow;
    }
    return this.group;
  }

  groupFor(def: GlobalShaderParamsDef): UniformGroup {
    if (this.def && this.group && sameGlobalShaderParamsSchema(this.def, def)) return this.group;
    if (this.def === undefined) {
      const data = new Float32Array(def.layout.floatLength);
      if (def.defaults !== undefined) writeGlobalShaderParamsInto(def, def.defaults, data, 0);
      return this.sync(def, data, 0) as UniformGroup;
    }
    throw new Error(
      `[render-pixi] shader global params "${def.name}" conflicts with registered "${this.def.name}"`,
    );
  }

  dispose(): void {
    this.group?.buffer?.destroy();
    this.group = undefined;
    this.def = undefined;
    this.fieldName = "";
    this.version = -1;
  }
}

const controllers = new WeakMap<Renderer, GlobalUboController>();

export function attachGlobalUbo(renderer: Renderer, controller: GlobalUboController): void {
  controllers.set(renderer, controller);
}

export function detachGlobalUbo(renderer: Renderer): void {
  controllers.delete(renderer);
}

export function globalUboOf(renderer: Renderer | undefined): GlobalUboController | undefined {
  return renderer ? controllers.get(renderer) : undefined;
}
