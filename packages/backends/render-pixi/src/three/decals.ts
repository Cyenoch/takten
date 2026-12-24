import type { ComponentSnapshot, EntityId } from "@takten/ecs";
import type { Decal3D } from "@takten/graphics3d";
import type { Affine3D } from "@takten/math";
import { BlendMode } from "@takten/render";
import {
  Box3,
  Color,
  DataTexture,
  FloatType,
  Matrix4,
  RGBAFormat,
  Vector3,
  type Material,
  type Texture,
} from "three";

export interface Projection {
  entity: EntityId;
  domain: number;
  data: ComponentSnapshot<typeof Decal3D.schema>;
  pose: Readonly<Affine3D>;
}

export interface DecalRun {
  start: number;
  count: number;
  color: Texture;
  normal?: Texture;
}

/** One row per projector. The receiver fragment supplies visible depth before lighting. */
export class Decals {
  readonly rows: Projection[] = [];
  readonly bounds: Box3[] = [];
  private pixels = new Float32Array(0);
  texture?: DataTexture;

  pack() {
    this.rows.sort(
      (a, b) => a.data.order - b.data.order || a.domain - b.domain || a.entity - b.entity,
    );
    if (!this.rows.length) return;
    if (!this.texture || this.texture.image.height < this.rows.length) {
      this.texture?.dispose();
      let capacity = 1;
      while (capacity < this.rows.length) capacity *= 2;
      this.pixels = new Float32Array(capacity * 32);
      this.texture = new DataTexture(this.pixels, 8, capacity, RGBAFormat, FloatType);
    }
    const matrix = new Matrix4();
    const tint = new Color();
    const axis = new Vector3();
    for (const [i, { entity, pose: m, data }] of this.rows.entries()) {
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
      if (!(
        data.width > 0 &&
        data.height > 0 &&
        data.depth > 0 &&
        matrix.determinant() !== 0 &&
        data.texture &&
        data.blend <= BlendMode.Subtract
      ))
        throw new Error(
          "entity " + entity + " Decal3D requires a texture, nonsingular box and valid blend",
        );
      matrix.scale(axis.set(data.width, data.height, data.depth));
      const bounds = (this.bounds[i] ??= new Box3());
      bounds.min.set(-0.5, -0.5, -1 - data.bias);
      bounds.max.set(0.5, 0.5, data.bias);
      bounds.applyMatrix4(matrix);
      const offset = 32 * i;
      axis
        .setFromMatrixColumn(matrix, 2)
        .normalize()
        .toArray(this.pixels, offset + 16);
      matrix.invert().toArray(this.pixels, offset);
      this.pixels[offset + 19] = data.normalCos;
      tint.setHex(data.tint).toArray(this.pixels, offset + 20);
      this.pixels.set([data.opacity, data.alphaCutoff, data.blend, data.bias], offset + 23);
      axis
        .set(m.m00, m.m10, m.m20)
        .normalize()
        .toArray(this.pixels, offset + 28);
    }
    this.texture.needsUpdate = true;
  }

  dispose() {
    this.texture?.dispose();
    this.texture = undefined;
    this.rows.length = this.bounds.length = 0;
  }
}

export function installDecals(
  material: Material,
  table: DataTexture,
  runs: DecalRun[],
  inverse: Matrix4,
  size: Vector3,
  lit: boolean,
) {
  const compile = material.onBeforeCompile;
  const base = material.customProgramCacheKey();
  material.customProgramCacheKey = () =>
    base + "/decals/" + runs.map((run) => Number(!!run.normal)).join("");
  material.onBeforeCompile = function (shader, renderer) {
    compile.call(this, shader, renderer);
    Object.assign(shader.uniforms, {
      tkDecals: { value: table },
      tkUnproject: { value: inverse },
      tkSize: { value: size },
    });
    let declarations = `precision highp float;
uniform highp sampler2D tkDecals;
uniform mat4 tkUnproject;
uniform vec3 tkSize;
vec4 tkRow(int i, int col) {return texelFetch(tkDecals,ivec2(col,i),0);}
`;
    let code = `
    vec4 tkH=tkUnproject*vec4(gl_FragCoord.xy/tkSize.xy*2.0-1.0,gl_FragCoord.z*2.0-1.0,1.0);
    vec3 tkP=tkH.xyz/tkH.w;
    // Screen derivatives already orient the normal toward the visible side.
    vec3 tkFace=normalize(cross(dFdx(tkP),dFdy(tkP)));
    vec3 tkDx=dFdx(tkP),tkDy=dFdy(tkP);
`;
    runs.forEach((run, n) => {
      const prefix = "tkDecal" + n;
      shader.uniforms[prefix] = { value: run.color };
      shader.uniforms[prefix + "Range"] = { value: [run.start, run.start + run.count] };
      declarations += "uniform sampler2D " + prefix + "; uniform ivec2 " + prefix + "Range;\n";
      if (run.normal) {
        shader.uniforms[prefix + "Normal"] = { value: run.normal };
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
