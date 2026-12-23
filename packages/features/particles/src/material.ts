import type { AssetsApi } from "@takten/assets";
import {
  packShaderParams,
  shaderHandle,
  uniformSlots,
  type ShaderDef,
  type Uniforms,
  type UniformValue,
} from "@takten/render";

type Attribute = "age" | "lifetime" | "progress";

/** Prepared once per binding. Dynamic fields are filled from the live particle row. */
export interface ParticleMaterial {
  readonly name: string;
  readonly shader: number;
  readonly map?: number;
  readonly params: Float32Array;
  readonly attributes: readonly { readonly offset: number; readonly field: Attribute }[];
}

export function particleMaterial<U extends Uniforms>(
  assets: Pick<AssetsApi, "byPath">,
  shader: ShaderDef<U>,
  options: {
    readonly map?: number;
    readonly uniforms: {
      readonly [K in keyof NoInfer<U>]:
        UniformValue<U[K]> | (U[K] extends "float" ? Attribute : never);
    };
  },
): ParticleMaterial {
  if (shader.requiresMap && !options.map)
    throw new Error(`[particles] ${shader.name}: missing map texture`);
  const values: Record<string, UniformValue<Uniforms[string]> | Attribute> = {
    ...options.uniforms,
  };
  const attributes: { offset: number; field: Attribute }[] = [];
  for (const slot of uniformSlots(shader.uniforms, shader.name)) {
    const field = values[slot.name];
    if (typeof field !== "string") continue;
    if (
      slot.isArray ||
      slot.elementType !== "float" ||
      (field !== "age" && field !== "lifetime" && field !== "progress")
    )
      throw new Error(
        `[particles] ${shader.name}: invalid particle field "${field}" for ${slot.name}`,
      );
    attributes.push({ offset: slot.offset, field });
    values[slot.name] = 0;
  }
  const params = packShaderParams(shader, values as { [K in keyof U]: UniformValue<U[K]> });
  return {
    name: shader.name,
    shader: shaderHandle(assets, shader),
    map: options.map,
    params,
    attributes,
  };
}
