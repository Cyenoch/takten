import {
  footprintShader,
  spatialShading,
  type DeblockInspection,
  type QualityTier,
} from "@takten/render";
import {
  MirroredRepeatWrapping,
  RepeatWrapping,
  type Texture,
  type Material,
  Vector4,
} from "three";
import { compressedImages } from "./compressed";
import { textureStorage } from "./modelTextures";
import type { ParticleShader } from "./particleShaders";

export interface Deblock {
  readonly map: Texture;
  readonly grid: Vector4;
  readonly inspection: Vector4;
}

export function deblocking(
  material: Material & { map?: Texture | null },
  tier: QualityTier,
  width: number,
  override?: DeblockInspection,
): Deblock | undefined {
  const map = material.map;
  if (
    !map ||
    override?.mode === "off" ||
    (!override && (!material.userData.deblock || !spatialShading[tier].deblock))
  )
    return;
  const owner = textureStorage(map);
  const chain = compressedImages.get(owner);
  if (
    !chain ||
    owner.mipmaps.length < 2 ||
    chain.transfer !== "srgb" ||
    Math.min(chain.blockWidth, chain.blockHeight) < 6 ||
    chain.levels.length < 2
  )
    return;
  const mode = override?.mode;
  return {
    map,
    grid: new Vector4(chain.blockWidth, chain.blockHeight, map.anisotropy, chain.levels.length - 1),
    inspection: new Vector4(
      mode === "split" ? width / 2 : 0,
      mode === "diff" ? (override?.gain ?? 8) : -1,
      0,
      0,
    ),
  };
}

function coordinate(axis: string, wrap: Texture["wrapS"]) {
  if (wrap === RepeatWrapping) return `fract(${axis})`;
  if (wrap === MirroredRepeatWrapping) return `1.0-abs(2.0*fract(${axis}*0.5)-1.0)`;
  return axis;
}

/** Both backends evaluate the same mip lattice. All taps use the original, unwrapped gradients. */
export function deblockShader(
  target: "glsl" | "wgsl",
  map: Texture,
  sheet?: ParticleShader["flipbook"],
) {
  const gl = target === "glsl";
  const v2 = gl ? "vec2" : "vec2f",
    v4 = gl ? "vec4" : "vec4f";
  const pair = gl ? "highp vec2" : "let",
    scalar = gl ? "highp float" : "let";
  // Flipbook UVs already include the flow offset and the half-texel inset. Keep
  // level zero and restrict every correction tap to the selected frame.
  const sample = (point: string) => {
    if (sheet) {
      const uv = point === "p" ? point : `clamp(${point},lower,upper)`;
      return gl ? `textureLod(tex,${uv},0.0)` : `textureSampleLevel(tex,samp,${uv},0.0)`;
    }
    return gl ? `textureGrad(tex,${point},dx,dy)` : `textureSampleGrad(tex,samp,${point},dx,dy)`;
  };
  const foot = sheet ? "" : footprintShader(target);
  const header = gl
    ? `vec4 tkFilter(highp sampler2D tex, vec2 p, ${sheet ? "" : "vec2 dx, vec2 dy, "}vec4 grid, vec4 inspect, float pixel) {`
    : `fn tkFilter(tex:texture_2d<f32>, samp:sampler, p:vec2f, ${sheet ? "" : "dx:vec2f, dy:vec2f, "}grid:vec4f, inspect:vec4f, pixel:f32)->vec4f {`;
  const code = `${header}
  ${gl ? "vec4" : "let"} center = ${sample("p")};
  if (pixel < inspect.x) { return center; }
  ${gl ? "ivec2" : "let"} base = ${gl ? "textureSize" : "textureDimensions"}(tex,0);
  ${
    sheet
      ? `
  ${pair} dim = ${v2}(base);
  ${pair} tiles = ${v2}(${sheet.cols}.0, ${sheet.rows}.0);
  ${pair} lo = floor(p * tiles) * (dim / tiles);
  ${pair} hi = lo + dim / tiles;
  ${pair} lower = (lo + 0.5) / dim;
  ${pair} upper = (hi - 0.5) / dim;
  ${pair} pos = p * dim;
  ${pair} seam = floor(pos/grid.xy+0.5)*grid.xy;
  ${pair} valid = step(lo+1.0,seam)*step(seam+1.0,hi);
  ${pair} weight = valid * (${v2}(1.0)-smoothstep(${v2}(0.0),${v2}(1.0),abs(pos-seam)));
  ${pair} correctionStep = weight/dim;`
      : `
  ${scalar} rho = tkFootprint(dx,dy,${v2}(base),grid.z).z;
  ${scalar} lod = min(log2(max(rho,1.0)),grid.w);
  ${pair} wrapped = ${v2}(${coordinate("p.x", map.wrapS)},${coordinate("p.y", map.wrapT)});
  ${gl ? "vec2 correctionStep" : "var correctionStep"} = ${v2}(0.0);
  ${gl ? "vec2 weight" : "var weight"} = ${v2}(0.0);
  for (${gl ? "int i=0; i<2; ++i" : "var i=0; i<2; i++"}) {
    ${scalar} blend = ${gl ? "i==0 ? 1.0-fract(lod) : fract(lod)" : "select(1.0-fract(lod),fract(lod),i==1)"};
    if (blend<=0.0) {continue;}
    ${pair} dim = ${gl ? "vec2(max(ivec2(1),base >> (int(lod)+i)))" : "vec2f(max(vec2u(1u),base >> vec2u(u32(lod)+u32(i))))"};
    ${pair} pos = wrapped * dim;
    ${pair} seam = floor(pos/grid.xy+0.5)*grid.xy;
    ${pair} valid = step(grid.xy,seam)*step(seam+1.0,dim);
    ${pair} edge = valid * (${v2}(1.0)-smoothstep(${v2}(0.0),${v2}(1.0),abs(pos-seam))) * blend;
    weight += edge;
    correctionStep += edge/dim;
  }`
  }
  ${gl ? "vec3 result" : "var result"} = center.rgb;
  if (weight.x+weight.y>0.0) {
    ${pair} delta = correctionStep / max(weight,${v2}(1e-8));
    ${pair} u = ${v2}(delta.x,0.0);
    ${pair} v = ${v2}(0.0,delta.y);
    if (weight.x>0.0) {
      result += 0.25*weight.x*(${sample("p+u")}.rgb+${sample("p-u")}.rgb-2.0*center.rgb);
    }
    if (weight.y>0.0) {
      result += 0.25*weight.y*(${sample("p+v")}.rgb+${sample("p-v")}.rgb-2.0*center.rgb);
    }
  }
  if (inspect.y>=0.0) {return ${v4}(abs(result-center.rgb)*inspect.y,1.0);}
  return ${v4}(result,center.a);
}`;
  return gl ? foot + "\n" + code : code + "\n" + foot;
}

export function installMapGL(material: Material, filter?: Deblock) {
  const associate = material.userData.tkAssociateMap;
  if (!filter && !associate) return;
  const compile = material.onBeforeCompile;
  const key =
    material.customProgramCacheKey() +
    "/map/" +
    !!associate +
    (filter ? "/" + filter.map.wrapS + "/" + filter.map.wrapT : "");
  material.customProgramCacheKey = () => key;
  material.onBeforeCompile = function (stage, renderer) {
    compile.call(this, stage, renderer);
    if (filter) {
      stage.uniforms.tkBlockGrid = { value: filter.grid };
      stage.uniforms.tkInspection = { value: filter.inspection };
      stage.fragmentShader =
        `precision highp float;
uniform vec4 tkBlockGrid, tkInspection;
${deblockShader("glsl", filter.map)}
` + stage.fragmentShader;
    }
    const sample = filter
      ? "tkFilter(map,vMapUv,dFdx(vMapUv),dFdy(vMapUv),tkBlockGrid,tkInspection,gl_FragCoord.x)"
      : "texture2D(map, vMapUv)";
    stage.fragmentShader = stage.fragmentShader.replace(
      "#include <map_fragment>",
      `vec4 tkBase = ${sample};
       ${associate ? "tkBase.rgb *= tkBase.a;" : ""}
       diffuseColor *= tkBase;`,
    );
  };
}
