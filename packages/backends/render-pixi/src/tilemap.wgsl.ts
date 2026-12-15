import { SURFACE_CODE_WGSL } from "./lightShaders.wgsl";
import { animationUniforms, regionUniforms, surfaceUniforms } from "./tilemap";
import { GLOBALS, LOCALS, MAT2_OF, textureBlock, uniformBlock } from "./wgsl";

const SURFACE_AXES_WGSL = `
  let inPicture = at - region.uRegion.xy;
  let normalRegion = region.uNormalRegion;
  out.vNormalUv = normalRegion.xy + (inPicture + corner * frame.zw) * normalRegion.zw;
  out.vNormalLimits = normalRegion.xyxy
    + vec4<f32>(inPicture + 0.5, inPicture + frame.zw - 0.5) * normalRegion.zwzw;
  let side = 1.0 - 2.0 * flip;
  let turn = mat2Of(localUniforms.uTransformMatrix);
  let right = turn * select(vec2<f32>(side.x, 0.0), vec2<f32>(0.0, side.y), transposed);
  let down = turn * select(vec2<f32>(0.0, side.y), vec2<f32>(side.x, 0.0), transposed);
  out.vAxes = vec4<f32>(normalize(right), normalize(down));`;

/** Both stages in WGSL, of the tiles or of their surfaces. */
export function tileWgsl(animated: boolean, surface: boolean): string {
  const none = new Float32Array(4);
  const textures = surface ? ["uTexture", "uNormalMap"] : ["uTexture"];
  return `${GLOBALS}
${LOCALS}
${uniformBlock("region", surface ? surfaceUniforms(none) : regionUniforms(none), 2, 0)}
${animated ? uniformBlock("animation", animationUniforms(), 2, 1) : ""}
${textureBlock(textures, 2, animated ? 2 : 1)}
struct TileOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vUv: vec2<f32>,
  @location(1) @interpolate(flat) vLimits: vec4<f32>,
  @location(2) @interpolate(flat) vColor: vec4<f32>,
  ${
    surface
      ? `@location(3) vNormalUv: vec2<f32>,
  @location(4) @interpolate(flat) vNormalLimits: vec4<f32>,
  @location(5) @interpolate(flat) vAxes: vec4<f32>,`
      : ""
  }
};
${surface ? MAT2_OF + SURFACE_CODE_WGSL : ""}
@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aOrigin: vec2<f32>,
  @location(2) aFrame: vec4<u32>,
  @location(3) aTint: vec4<f32>,
  @location(4) aFlags: vec4<u32>,
) -> TileOut {
  var out: TileOut;
  let frame = vec4<f32>(aFrame);
  let transposed = (aFlags.x & 4u) != 0u;
  let size = select(frame.zw, frame.wz, transposed);
  let flip = vec2<f32>(f32(aFlags.x & 1u), f32((aFlags.x >> 1u) & 1u));
  var corner = abs(aPosition - flip);
  if (transposed) { corner = corner.yx; }
  var at = region.uRegion.xy + frame.xy;
  ${
    animated
      ? `let offsets = animation.uAnimation[aFlags.y >> 1u];
  at += select(offsets.zw, offsets.xy, (aFlags.y & 1u) == 0u);`
      : ""
  }
  out.vUv = (at + corner * frame.zw) * region.uRegion.zw;
  out.vLimits = vec4<f32>(at + 0.5, at + frame.zw - 0.5) * region.uRegion.zwzw;
  out.vColor = vec4<f32>(aTint.rgb * aTint.a, aTint.a);
  ${surface ? SURFACE_AXES_WGSL : ""}
  let local = aOrigin + aPosition * size + (aPosition - 0.5) * f32(aFlags.z) / 16.0;
  let place = globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix
    * localUniforms.uTransformMatrix * vec3<f32>(local, 1.0);
  out.position = vec4<f32>(place.xy, 0.0, 1.0);
  return out;
}
@fragment fn mainFragment(in: TileOut) -> @location(0) vec4<f32> {
  let uv = clamp(in.vUv, in.vLimits.xy, in.vLimits.zw);
  let c = textureSampleLevel(uTexture, uTextureSampler, uv, 0.0)
    * in.vColor * localUniforms.uColor * globalUniforms.uWorldColorAlpha;
  ${
    surface
      ? `let normalUv = clamp(in.vNormalUv, in.vNormalLimits.xy, in.vNormalLimits.zw);
  let map = textureSampleLevel(uNormalMap, uNormalMapSampler, normalUv, 0.0);
  if (region.uMapped < 0.5) { return FLAT * c.a; }
  return surface(map, in.vAxes.xy, in.vAxes.zw, 1.0, 0.0) * c.a;`
      : "return c;"
  }
}`;
}
