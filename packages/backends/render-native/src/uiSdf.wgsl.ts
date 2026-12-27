import { GLOBALS } from "./batcher.wgsl";

export const UI_SDF_ARC = 2;

/**
 * Analytical SDF UI box/border/gradient/shadow and arc shader for `@takten/render-native`.
 * Hoists `dpdx`/`dpdy` before branches to satisfy WebGPU `derivative_uniformity`.
 *
 * Vertex layout (120 bytes = 30 f32):
 *   @location(0) aPosition:     vec2<f32> (offset 0)
 *   @location(1) aLocal:        vec2<f32> (offset 8)
 *   @location(2) aHalfSize:     vec2<f32> (offset 16)
 *   @location(3) aRadii:        vec4<f32> (offset 24)  (TL, TR, BR, BL)
 *   @location(4) aBorderWidths: vec4<f32> (offset 40)  (top, right, bottom, left)
 *   @location(5) aFillColor:    vec4<f32> (offset 56)  straight RGBA
 *   @location(6) aFillColor2:   vec4<f32> (offset 72)  gradient end straight RGBA
 *   @location(7) aBorderColor:  vec4<f32> (offset 88)  straight RGBA
 *   @location(8) aParams:       vec4<f32> (offset 104) (gradCos, gradSin, shadowBlur, mode)
 * Arcs reuse aRadii for (inner, outer, start, sweep) and aBorderWidths.xyz for (dash, gap, phase).
 */
export const UI_SDF_WGSL = `${GLOBALS}
struct UiSdfOut {
  @builtin(position) position: vec4<f32>,
  @location(0) local: vec2<f32>,
  @location(1) @interpolate(flat) halfSize: vec2<f32>,
  @location(2) @interpolate(flat) radii: vec4<f32>,
  @location(3) @interpolate(flat) borderWidths: vec4<f32>,
  @location(4) @interpolate(flat) fillColor: vec4<f32>,
  @location(5) @interpolate(flat) fillColor2: vec4<f32>,
  @location(6) @interpolate(flat) borderColor: vec4<f32>,
  @location(7) @interpolate(flat) params: vec4<f32>,
};

@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aLocal: vec2<f32>,
  @location(2) aHalfSize: vec2<f32>,
  @location(3) aRadii: vec4<f32>,
  @location(4) aBorderWidths: vec4<f32>,
  @location(5) aFillColor: vec4<f32>,
  @location(6) aFillColor2: vec4<f32>,
  @location(7) aBorderColor: vec4<f32>,
  @location(8) aParams: vec4<f32>,
) -> UiSdfOut {
  var out: UiSdfOut;
  let p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * vec3<f32>(aPosition, 1.0)).xy;
  out.position = vec4<f32>(p, 0.0, 1.0);
  out.local = aLocal;
  out.halfSize = aHalfSize;
  out.radii = aRadii;
  out.borderWidths = aBorderWidths;
  out.fillColor = aFillColor;
  out.fillColor2 = aFillColor2;
  out.borderColor = aBorderColor;
  out.params = aParams;
  return out;
}

fn sdRoundedBox(p: vec2<f32>, b: vec2<f32>, r: vec4<f32>) -> f32 {
  // r = (TL, TR, BR, BL)
  let rRight = select(r.y, r.z, p.y > 0.0);
  let rLeft = select(r.x, r.w, p.y > 0.0);
  let radius = min(select(rLeft, rRight, p.x > 0.0), min(b.x, b.y));
  let q = abs(p) - b + vec2<f32>(radius);
  return min(max(q.x, q.y), 0.0) + length(max(q, vec2<f32>(0.0))) - radius;
}

fn premul(c: vec4<f32>) -> vec4<f32> {
  return vec4<f32>(c.rgb * c.a, c.a);
}

fn arcFrame(p: vec2<f32>, angle: f32) -> vec2<f32> {
  let axis = vec2<f32>(cos(angle), sin(angle));
  return vec2<f32>(dot(p, axis), dot(p, vec2<f32>(-axis.y, axis.x)));
}

// Same signed distance and dash origin as @takten/ui evaluateArcSdf.
fn sdArc(p: vec2<f32>, arc: vec4<f32>, dash: vec3<f32>) -> f32 {
  let tau = 6.28318530718;
  let radius = length(p);
  let radial = select(max(arc.x - radius, radius - arc.y), radius - arc.y, arc.x <= 0.0);
  let start = arc.z + min(arc.w, 0.0);
  var distance = radial;
  if (abs(arc.w) < tau - 1e-5) {
    let halfSweep = abs(arc.w) * 0.5;
    let rotated = arcFrame(p, start + halfSweep);
    let folded = vec2<f32>(rotated.x, abs(rotated.y));
    let edge = vec2<f32>(cos(halfSweep), sin(halfSweep));
    let cap = length(folded - edge * clamp(dot(folded, edge), arc.x, arc.y));
    distance = select(max(radial, -cap), cap, folded.y * edge.x > folded.x * edge.y);
  }
  if (dash.x > 0.0 && dash.y > 0.0) {
    let mid = max(0.5 * (arc.x + arc.y), 1e-4);
    let fromStart = arcFrame(p, start);
    var angle = 0.0;
    if (radius > 0.0) {
      angle = atan2(fromStart.y, fromStart.x);
      if (angle < 0.0) { angle += tau; }
    }
    let period = dash.x + dash.y;
    let phase = fract((angle * mid + dash.z) / period) * period;
    let delta = abs(phase - 0.5 * dash.x);
    let gap = min(delta, period - delta) - 0.5 * dash.x;
    distance = max(distance, gap * max(radius, 1e-4) / mid);
  }
  return distance;
}

@fragment fn mainFragment(in: UiSdfOut) -> @location(0) vec4<f32> {
  let ddx = dpdx(in.local);
  let ddy = dpdy(in.local);
  let aa = max(sqrt(0.5 * (dot(ddx, ddx) + dot(ddy, ddy))), 1e-4);

  if (in.params.w == ${UI_SDF_ARC}.0) {
    let distance = sdArc(in.local, in.radii, in.borderWidths.xyz);
    let coverage = clamp(0.5 - distance / aa, 0.0, 1.0);
    return premul(in.fillColor) * globalUniforms.uWorldColorAlpha * coverage;
  }

  let dOuter = sdRoundedBox(in.local, in.halfSize, in.radii);
  let shadowBlur = in.params.z;

  if (shadowBlur > 0.0) {
    let soft = max(shadowBlur, aa);
    let t = clamp(0.5 - dOuter / soft, 0.0, 1.0);
    let cov = t * t * (3.0 - 2.0 * t);
    let col = premul(in.fillColor) * globalUniforms.uWorldColorAlpha;
    return col * cov;
  }

  let outerCov = clamp(0.5 - dOuter / aa, 0.0, 1.0);
  if (outerCov <= 0.0) {
    return vec4<f32>(0.0);
  }

  var fillStraight = in.fillColor;
  if (in.params.w > 0.5) {
    let dir = in.params.xy;
    let extent = max(abs(dir.x) * in.halfSize.x + abs(dir.y) * in.halfSize.y, 1e-4);
    let t = clamp(0.5 + dot(in.local, dir) / (2.0 * extent), 0.0, 1.0);
    fillStraight = mix(in.fillColor, in.fillColor2, t);
  }

  let bw = in.borderWidths;
  let hasBorder = (bw.x + bw.y + bw.z + bw.w) > 0.0 && in.borderColor.a > 0.0;
  var result = premul(fillStraight);
  if (hasBorder) {
    let innerHalf = max(
      vec2<f32>(in.halfSize.x - 0.5 * (bw.y + bw.w), in.halfSize.y - 0.5 * (bw.x + bw.z)),
      vec2<f32>(0.0),
    );
    let innerOffset = vec2<f32>(0.5 * (bw.w - bw.y), 0.5 * (bw.x - bw.z));
    let innerRadii = max(
      vec4<f32>(
        in.radii.x - max(bw.x, bw.w),
        in.radii.y - max(bw.x, bw.y),
        in.radii.z - max(bw.z, bw.y),
        in.radii.w - max(bw.z, bw.w),
      ),
      vec4<f32>(0.0),
    );
    let dInner = sdRoundedBox(in.local - innerOffset, innerHalf, innerRadii);
    let innerCov = clamp(0.5 - dInner / aa, 0.0, 1.0);
    let borderMix = 1.0 - innerCov;
    let borderPremul = premul(in.borderColor) * borderMix;
    let fillPremul = result * innerCov;
    // Composite border over fill (premultiplied)
    result = borderPremul + fillPremul * (1.0 - borderPremul.a);
  }

  return result * globalUniforms.uWorldColorAlpha * outerCov;
}`;
