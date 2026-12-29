import type { EntityId } from "@takten/ecs";
import type { SpatialDecalDiagnostic } from "@takten/render";
import { compareDecals3D, writeDecal3D, type DecalProjection3D } from "@takten/graphics3d";
import {
  Box3,
  DataTexture,
  FloatType,
  Matrix4,
  RGBAFormat,
  Vector2,
  type Vector3,
  type Material,
  type Texture,
} from "three";
import { spatialDepthGLSL } from "./depth";

export interface DecalRun {
  start: number;
  count: number;
  color: Texture;
  normal?: Texture;
  requiredBy?: EntityId;
}

export interface DecalInputs {
  table: DataTexture;
  runs: DecalRun[];
  inverse: Matrix4;
  size: Vector3;
}

function adjacent(left: DecalRun, right: DecalRun) {
  return left.color === right.color && left.start + left.count === right.start;
}

/** One row per projector. The receiver fragment supplies visible depth before lighting. */
export class Decals {
  readonly rows: DecalProjection3D[] = [];
  readonly bounds: Box3[] = [];
  private pixels = new Float32Array(0);
  texture?: DataTexture;

  pack() {
    this.rows.sort(compareDecals3D);
    if (!this.rows.length) return;
    if (!this.texture || this.texture.image.height < this.rows.length) {
      this.texture?.dispose();
      let capacity = 1;
      while (capacity < this.rows.length) capacity *= 2;
      this.pixels = new Float32Array(capacity * 32);
      this.texture = new DataTexture(this.pixels, 8, capacity, RGBAFormat, FloatType);
    }
    const matrix = new Matrix4();
    for (const [i, projection] of this.rows.entries()) {
      const { data } = projection;
      const m = writeDecal3D(this.pixels, 32 * i, projection);
      matrix.set(
        m.m00,
        m.m01,
        m.m02,
        m.m03,
        m.m10,
        m.m11,
        m.m12,
        m.m13,
        m.m20,
        m.m21,
        m.m22,
        m.m23,
        0,
        0,
        0,
        1,
      );
      const bounds = (this.bounds[i] ??= new Box3());
      bounds.min.set(-0.5, -0.5, -1 - data.bias);
      bounds.max.set(0.5, 0.5, data.bias);
      bounds.applyMatrix4(matrix);
    }
    this.texture.needsUpdate = true;
  }

  /** Merge contiguous rows after resolving the receiver's actual texture inputs. */
  runs(
    indices: readonly number[],
    lit: boolean,
    budget: number,
    sample: (handle: number, data: boolean) => Texture | undefined,
  ) {
    const runs: DecalRun[] = [];
    let samplers = 0;
    for (const i of indices) {
      const { entity, data } = this.rows[i]!;
      const color = sample(data.texture, false);
      if (!color) continue;
      const normal = lit && data.normalMap ? sample(data.normalMap, true) : undefined;
      if (data.normalMap && !normal && data.fallback !== "color") {
        const missing = lit ? "normalMap" : "receiver normal support";
        throw new Error("Decal3D entity " + entity + " requires " + missing);
      }
      const requiredBy = normal && data.fallback !== "color" ? entity : undefined;
      const last = runs.at(-1);
      if (last && last.color === color && last.normal === normal && last.start + last.count === i) {
        last.requiredBy ??= requiredBy;
        last.count++;
        continue;
      }
      samplers += normal ? 2 : 1;
      runs.push({ start: i, count: 1, color, normal, requiredBy });
    }
    if (samplers <= budget) return runs;

    // Reserve mandatory normals and the color runs that would remain if every
    // optional normal fell back. One required row protects the whole binding.
    let used = 0;
    for (const [i, run] of runs.entries()) {
      const previous = runs[i - 1];
      if (run.requiredBy !== undefined) used += 2;
      else if (!previous || previous.requiredBy !== undefined || !adjacent(previous, run)) used++;
      if (used <= budget) continue;
      const entity = run.requiredBy ?? this.rows[run.start]!.entity;
      const input = run.requiredBy !== undefined ? "normalMap" : "texture";
      throw new Error(
        `Decal3D entity ${entity} ${input} exceeds receiver sampler budget (${budget}), at least ${used} slots required`,
      );
    }

    // Grant spare slots in projection order. Keeping a normal can also split
    // the color run on either side. Compact the chosen runs in place.
    let count = 0;
    for (const [i, run] of runs.entries()) {
      const previous = runs[count - 1];
      const joinsLeft = previous && !previous.normal && adjacent(previous, run);
      if (run.normal && run.requiredBy === undefined) {
        const next = runs[i + 1];
        const joinsRight = next && next.requiredBy === undefined && adjacent(run, next);
        const cost = 1 + Number(!!joinsLeft) + Number(!!joinsRight);
        if (used + cost <= budget) used += cost;
        else run.normal = undefined;
      }
      if (!run.normal && joinsLeft) previous.count += run.count;
      else runs[count++] = run;
    }
    runs.length = count;
    return runs;
  }

  /** Read the final bindings, after optional normal maps have surrendered their slots. */
  decisions(
    indices: readonly number[],
    runs: readonly DecalRun[] | undefined,
    lit: boolean,
    images: ReadonlyMap<number, Texture | undefined>,
  ) {
    const decisions: SpatialDecalDiagnostic[] = [];
    let cursor = 0;
    for (const i of indices) {
      const { entity, data, domain } = this.rows[i]!;
      const world = domain ? "presentation" : "game";
      if (!runs) {
        decisions.push({ world, entity, status: "skipped", reason: "shader" });
        continue;
      }
      while (cursor < runs.length && runs[cursor]!.start + runs[cursor]!.count <= i) cursor++;
      const run = runs[cursor];
      if (!run || i < run.start)
        decisions.push({ world, entity, status: "skipped", reason: "loading" });
      else if (run.normal) decisions.push({ world, entity, status: "normal" });
      else {
        const reason = !data.normalMap
          ? undefined
          : !lit
            ? "unlit"
            : images.get(-data.normalMap)
              ? "slots"
              : "loading";
        decisions.push({ world, entity, status: "color", reason });
      }
    }
    return decisions;
  }

  dispose() {
    this.texture?.dispose();
    this.texture = undefined;
    this.rows.length = this.bounds.length = 0;
  }
}

export function decalLayout(runs: readonly DecalRun[]) {
  return runs.map((run) => Number(!!run.normal)).join("");
}

export function installDecals(material: Material, inputs: DecalInputs, lit: boolean) {
  const compile = material.onBeforeCompile;
  const key = material.customProgramCacheKey() + "/decals/" + decalLayout(inputs.runs);
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    Object.assign(shader.uniforms, {
      tkDecals: {
        get value() {
          return inputs.table;
        },
      },
      tkUnproject: { value: inputs.inverse },
      tkSize: { value: inputs.size },
    });
    let declarations = `precision highp float;
${spatialDepthGLSL}
uniform highp sampler2D tkDecals;
uniform mat4 tkUnproject;
uniform vec3 tkSize;
vec4 tkRow(int i, int col) {return texelFetch(tkDecals,ivec2(col,i),0);}
`;
    let code = `
    vec4 tkH=tkUnproject*vec4(gl_FragCoord.xy/tkSize.xy*2.0-1.0,tkDepthNdc(gl_FragCoord.z),1.0);
    vec3 tkP=tkH.xyz/tkH.w;
    // Screen derivatives already orient the normal toward the visible side.
    vec3 tkFace=normalize(cross(dFdx(tkP),dFdy(tkP)));
    vec3 tkDx=dFdx(tkP),tkDy=dFdy(tkP);
`;
    inputs.runs.forEach((run, n) => {
      const prefix = "tkDecal" + n;
      const limits = new Vector2();
      shader.uniforms[prefix] = {
        get value() {
          return inputs.runs[n]!.color;
        },
      };
      shader.uniforms[prefix + "Range"] = {
        get value() {
          const { start, count } = inputs.runs[n]!;
          return limits.set(start, start + count);
        },
      };
      declarations += "uniform sampler2D " + prefix + "; uniform ivec2 " + prefix + "Range;\n";
      if (run.normal) {
        shader.uniforms[prefix + "Normal"] = {
          get value() {
            return inputs.runs[n]!.normal;
          },
        };
        declarations += "uniform sampler2D " + prefix + "Normal;\n";
      }
      code += `
      for(int i=${prefix}Range.x;i<${prefix}Range.y;i++) {
        mat4 box=mat4(tkRow(i,0),tkRow(i,1),tkRow(i,2),tkRow(i,3));
        vec3 p=(box*vec4(tkP,1.0)).xyz;
        vec4 axis=tkRow(i,4),tint=tkRow(i,5),params=tkRow(i,6);
        if(abs(p.x)>.5 || abs(p.y)>.5 || p.z>params.z || p.z< -1.0-params.z || dot(axis.xyz,tkFace)<axis.w) continue;
        vec2 uv=p.xy+.5;
        vec2 dx=(mat3(box)*tkDx).xy,dy=(mat3(box)*tkDy).xy;
        vec4 paint=textureGrad(${prefix},uv,dx,dy)*tint;
        if(paint.a<params.x) continue;
        vec3 S=paint.rgb*paint.a,D=diffuseColor.rgb;
        int op=int(params.y);
        diffuseColor.rgb=op==0?S+D*(1.0-paint.a):op==1?S+D:op==2?S*D+D*(1.0-paint.a):op==3?S+D-S*D:op==4?D*(1.0-paint.a):max(D-S,vec3(0.0));
        ${
          run.normal
            ? `vec3 t=tkRow(i,7).xyz;
        vec3 n=textureGrad(${prefix}Normal,uv,dx,dy).xyz*2.0-1.0;
        normal=normalize(mix(normal,mat3(viewMatrix)*mat3(t,cross(axis.xyz,t),axis.xyz)*n,paint.a));`
            : ""
        }
      }`;
    });
    const anchor = lit ? "#include <lights_physical_fragment>" : "#include <specularmap_fragment>";
    shader.fragmentShader =
      declarations + shader.fragmentShader.replace(anchor, code + "\n" + anchor);
  };
}
