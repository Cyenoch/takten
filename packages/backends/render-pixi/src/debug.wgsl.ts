import type { UniformData } from "pixi.js";

import { CELLS, Kind } from "./debug";
import { GLOBALS, textureBlock, uniformBlock } from "./wgsl";

/** Both stages of the debug shapes. */
export const debugWgsl = (values: Readonly<Record<string, UniformData>>): string => `${GLOBALS}
${uniformBlock("debugValues", values, 1, 0)}
${textureBlock(["uGlyphs"], 1, 1)}
struct DebugOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vPoint: vec2<f32>,
  @location(1) @interpolate(flat) vColor: vec4<f32>,
  @location(2) @interpolate(flat) vShape: vec3<f32>,
};

fn place(p: vec2<f32>) -> vec2<f32> {
  return (debugValues.uView * vec3<f32>(p, 1.0)).xy;
}

@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aFrom: vec4<f32>,
  @location(2) aTo: vec4<f32>,
  @location(3) aPaint: vec4<f32>,
) -> DebugOut {
  var out: DebugOut;
  let kind = i32(aPaint.w);
  let rgb = u32(aPaint.x);
  let channels = vec3<f32>(f32(rgb >> 16u), f32((rgb >> 8u) & 255u), f32(rgb & 255u));
  out.vColor = vec4<f32>(channels / 255.0, aPaint.y);
  var at = place(aFrom.xy);
  let width = aPaint.z;
  out.vPoint = vec2<f32>(0.0);
  out.vShape = vec3<f32>(f32(kind), 0.0, width / 2.0);
  if (kind == ${Kind.Line}) {
    let end = place(aFrom.zw);
    let span = length(end - at);
    var along = vec2<f32>(1.0, 0.0);
    if (span > 0.0) { along = (end - at) / span; }
    along = along * width / 2.0;
    at = mix(at - along, end + along, aPosition.x) + vec2<f32>(-along.y, along.x) * (aPosition.y * 2.0 - 1.0);
  } else if (kind == ${Kind.Circle} || kind == ${Kind.Disc}) {
    // Safari 27 cannot compile a swizzle of a column that is still in the uniform block.
    let view = debugValues.uView;
    out.vShape.y = aTo.x * length(view[0].xy);
    out.vPoint = (aPosition * 2.0 - 1.0) * (out.vShape.y + width / 2.0 + 1.0);
    at += out.vPoint;
  } else if (kind == ${Kind.Quad}) {
    if (aPosition.y < 0.5) {
      if (aPosition.x >= 0.5) { at = place(aFrom.zw); }
    } else if (aPosition.x < 0.5) {
      at = place(aTo.zw);
    } else {
      at = place(aTo.xy);
    }
  } else {
    at = floor(at + 0.5) + aFrom.zw;
    let inCell = aPosition * (aTo.x + 2.0) - 1.0;
    at += inCell;
    out.vPoint = inCell / aTo.x;
    out.vShape = vec3<f32>(f32(kind), aTo.y, aTo.x);
  }
  out.position = vec4<f32>((globalUniforms.uProjectionMatrix * vec3<f32>(at, 1.0)).xy, 0.0, 1.0);
  return out;
}

fn letter(p: vec2<f32>, index: f32) -> f32 {
  if (any(p != clamp(p, vec2<f32>(0.0), vec2<f32>(1.0)))) { return 0.0; }
  let cell = vec2<f32>(index % ${CELLS}.0, floor(index / ${CELLS}.0));
  return textureSampleLevel(uGlyphs, uGlyphsSampler, (cell + p) / ${CELLS}.0, 0.0).a;
}

@fragment fn mainFragment(in: DebugOut) -> @location(0) vec4<f32> {
  let kind = i32(in.vShape.x + 0.5);
  let away = length(in.vPoint) - in.vShape.y;
  let pixel = max(fwidth(away), 1e-4);
  if (kind == ${Kind.Glyph}) {
    let inside = letter(in.vPoint, in.vShape.y);
    var bordered = inside;
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let offset = vec2<f32>(f32(x), f32(y)) / in.vShape.z;
        bordered = max(bordered, letter(in.vPoint + offset, in.vShape.y));
      }
    }
    return vec4<f32>(in.vColor.rgb * inside, bordered) * in.vColor.a;
  }
  var covered = 1.0;
  if (kind == ${Kind.Circle}) { covered = clamp((in.vShape.z - abs(away)) / pixel + 0.5, 0.0, 1.0); }
  if (kind == ${Kind.Disc}) { covered = clamp(0.5 - away / pixel, 0.0, 1.0); }
  return vec4<f32>(in.vColor.rgb, 1.0) * in.vColor.a * covered;
}`;
