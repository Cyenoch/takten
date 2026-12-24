import { UI_SDF_UBO_VECTORS, uiClipFadeUniforms } from "./uiSdfShader";
import { GLOBALS, UI_CLIP_WGSL, uniformBlock } from "./wgsl";

/**
 * Paired WGSL shader for `UiSdfPipe`.
 * Hoists `dpdx`/`dpdy` before all conditional branches to satisfy WebGPU `derivative_uniformity`.
 */
export function uiSdfWgsl(): string {
  const auxUniforms = {
    uAuxData: {
      value: new Float32Array(UI_SDF_UBO_VECTORS * 4),
      type: "vec4<f32>" as const,
      size: UI_SDF_UBO_VECTORS,
    },
  };
  return `${GLOBALS}
${uniformBlock("uiSdfAux", auxUniforms, 1, 0)}
${uniformBlock("uiClipFades", uiClipFadeUniforms(), 2, 0)}
struct UiSdfOut {
  @builtin(position) position: vec4<f32>,
  @location(0) vCoords: vec4<f32>,
  @location(1) @interpolate(flat) vBoxSizeClipHalf: vec4<f32>,
  @location(2) @interpolate(flat) vClipRadii: vec4<f32>,
  @location(3) @interpolate(flat) vFillColor: vec4<f32>,
  @location(4) @interpolate(flat) vBorderColor: vec4<f32>,
  @location(5) @interpolate(flat) vFlash: vec4<f32>,
  @location(6) @interpolate(flat) vRadii: vec4<f32>,
  @location(7) @interpolate(flat) vBorder: vec4<f32>,
  @location(8) @interpolate(flat) vMode: vec4<f32>,
  @location(9) @interpolate(flat) vExtra: vec4<f32>,
  @location(10) @interpolate(flat) vClipFade: vec4<f32>,
  @location(11) vFadeDist: vec4<f32>,
  @location(12) vGroupPos: vec2<f32>,
};

@vertex fn mainVertex(
  @location(0) aPosition: vec2<f32>,
  @location(1) aMatrix: vec4<f32>,
  @location(2) aMove: vec2<f32>,
  @location(3) aQuadRect: vec4<f32>,
  @location(4) aBoxSize: vec2<f32>,
  @location(5) aRadii: vec4<f32>,
  @location(6) aBorder: vec4<f32>,
  @location(7) aFillColor: vec4<f32>,
  @location(8) aBorderColor: vec4<f32>,
  @location(9) aFlash: vec4<f32>,
  @location(10) aClipRect: vec4<f32>,
  @location(11) aClipRadii: vec4<f32>,
  @location(12) aMode: vec4<f32>,
  @location(13) aExtra: vec4<f32>,
  @location(14) aClipFade: vec4<f32>,
  @location(15) aClipFadeBounds: vec4<f32>,
) -> UiSdfOut {
  var out: UiSdfOut;
  let localPos = aQuadRect.xy + aPosition * aQuadRect.zw;
  let groupPos = mat2x2<f32>(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  let clipHalf = aClipRect.zw * 0.5;
  let clipPos = groupPos - (aClipRect.xy + clipHalf);
  out.vCoords = vec4<f32>(localPos, clipPos);
  out.vGroupPos = groupPos;
  out.vBoxSizeClipHalf = vec4<f32>(aBoxSize, clipHalf);
  out.vClipRadii = aClipRadii;
  out.vClipFade = aClipFade;
  out.vFadeDist = vec4<f32>(
    groupPos.y - aClipFadeBounds.x,
    aClipFadeBounds.y - groupPos.x,
    aClipFadeBounds.z - groupPos.y,
    groupPos.x - aClipFadeBounds.w
  );
  out.vFillColor = vec4<f32>(aFillColor.rgb * aFillColor.a, aFillColor.a) * globalUniforms.uWorldColorAlpha;
  out.vBorderColor = vec4<f32>(aBorderColor.rgb * aBorderColor.a, aBorderColor.a) * globalUniforms.uWorldColorAlpha;
  out.vFlash = aFlash;
  out.vRadii = aRadii;
  out.vBorder = aBorder;
  out.vMode = aMode;
  out.vExtra = aExtra;
  let p = (globalUniforms.uProjectionMatrix * globalUniforms.uWorldTransformMatrix * vec3<f32>(groupPos, 1.0)).xy;
  out.position = vec4<f32>(p, 0.0, 1.0);
  return out;
}

${UI_CLIP_WGSL}

fn sdCornerEllipse(u: vec2<f32>, a: vec2<f32>) -> f32 {
  let qa = u / a;
  let k0 = length(qa);
  if (abs(a.x - a.y) <= 1e-4) { return (k0 - 1.0) * a.x; }
  let k1 = length(qa / a);
  return select(0.0, k0 * (k0 - 1.0) / k1, k1 > 1e-8);
}

fn sdEllipticalRoundedBox(p: vec2<f32>, b: vec2<f32>, rx: vec4<f32>, ry: vec4<f32>) -> f32 {
  let qBox = abs(p) - b;
  let dRect = min(max(qBox.x, qBox.y), 0.0) + length(max(qBox, vec2<f32>(0.0)));
  var dCorner: f32 = -1e9;
  var hasCorner: bool = false;
  if (rx.x > 0.0 && ry.x > 0.0 && p.x < -b.x + rx.x && p.y < -b.y + ry.x) {
    let u = vec2<f32>(-b.x + rx.x - p.x, -b.y + ry.x - p.y);
    dCorner = max(dCorner, sdCornerEllipse(u, vec2<f32>(rx.x, ry.x)));
    hasCorner = true;
  }
  if (rx.y > 0.0 && ry.y > 0.0 && p.x > b.x - rx.y && p.y < -b.y + ry.y) {
    let u = vec2<f32>(p.x - (b.x - rx.y), -b.y + ry.y - p.y);
    dCorner = max(dCorner, sdCornerEllipse(u, vec2<f32>(rx.y, ry.y)));
    hasCorner = true;
  }
  if (rx.z > 0.0 && ry.z > 0.0 && p.x > b.x - rx.z && p.y > b.y - ry.z) {
    let u = vec2<f32>(p.x - (b.x - rx.z), p.y - (b.y - ry.z));
    dCorner = max(dCorner, sdCornerEllipse(u, vec2<f32>(rx.z, ry.z)));
    hasCorner = true;
  }
  if (rx.w > 0.0 && ry.w > 0.0 && p.x < -b.x + rx.w && p.y > b.y - ry.w) {
    let u = vec2<f32>(-b.x + rx.w - p.x, p.y - (b.y - ry.w));
    dCorner = max(dCorner, sdCornerEllipse(u, vec2<f32>(rx.w, ry.w)));
    hasCorner = true;
  }
  return select(dRect, max(dRect, dCorner), hasCorner);
}

fn sdSegment(p: vec2<f32>, a: vec2<f32>, b: vec2<f32>) -> f32 {
  let pa = p - a;
  let ba = b - a;
  let denom = max(dot(ba, ba), 1e-8);
  let h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
  return length(pa - ba * h);
}

fn erf4(x: vec4<f32>) -> vec4<f32> {
  let s = sign(x);
  let a = abs(x);
  var t = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
  t = t * t;
  return s - s / (t * t);
}

fn roundedBoxShadow(p: vec2<f32>, h: vec2<f32>, rx: vec4<f32>, ry: vec4<f32>, sigma: f32) -> f32 {
  if (h.x <= 0.0 || h.y <= 0.0) { return 0.0; }
  let low = p.y - h.y;
  let high = p.y + h.y;
  let start = clamp(-3.0 * sigma, low, high);
  let end = clamp(3.0 * sigma, low, high);
  let stepY = (end - start) * 0.25;
  if (stepY <= 1e-6) { return 0.0; }
  let y = start + vec4<f32>(0.5, 1.5, 2.5, 3.5) * stepY;
  let cy = p.y - y;
  let yTop = cy + h.y;
  let yBot = h.y - cy;
  let nyTL = clamp((vec4<f32>(ry.x) - yTop) / max(vec4<f32>(ry.x), vec4<f32>(1e-6)), vec4<f32>(0.0), vec4<f32>(1.0));
  let nyBL = clamp((vec4<f32>(ry.w) - yBot) / max(vec4<f32>(ry.w), vec4<f32>(1e-6)), vec4<f32>(0.0), vec4<f32>(1.0));
  let nyTR = clamp((vec4<f32>(ry.y) - yTop) / max(vec4<f32>(ry.y), vec4<f32>(1e-6)), vec4<f32>(0.0), vec4<f32>(1.0));
  let nyBR = clamp((vec4<f32>(ry.z) - yBot) / max(vec4<f32>(ry.z), vec4<f32>(1e-6)), vec4<f32>(0.0), vec4<f32>(1.0));
  let insetTL = vec4<f32>(rx.x) * (1.0 - sqrt(max(vec4<f32>(0.0), 1.0 - nyTL * nyTL)));
  let insetBL = vec4<f32>(rx.w) * (1.0 - sqrt(max(vec4<f32>(0.0), 1.0 - nyBL * nyBL)));
  let insetTR = vec4<f32>(rx.y) * (1.0 - sqrt(max(vec4<f32>(0.0), 1.0 - nyTR * nyTR)));
  let insetBR = vec4<f32>(rx.z) * (1.0 - sqrt(max(vec4<f32>(0.0), 1.0 - nyBR * nyBR)));
  let insetL = max(insetTL, insetBL);
  let insetR = max(insetTR, insetBR);
  let xMin = -h.x + insetL;
  let xMax = h.x - insetR;
  let valid = step(xMin, xMax);
  let inv = 0.5 / (0.70710678 * sigma);
  let contrib = 0.5 * (erf4((p.x - xMin) * inv) - erf4((p.x - xMax) * inv)) * valid;
  let weight = exp(-0.5 * (y * y) / (sigma * sigma));
  return clamp(dot(contrib, weight) * stepY / (2.50662827 * sigma), 0.0, 1.0);
}

fn ign(p: vec2<f32>) -> f32 {
  return fract(52.9829189 * fract(dot(p, vec2<f32>(0.06711056, 0.00583715))));
}

fn linearToSrgb(c: vec3<f32>) -> vec3<f32> {
  let lo = c * 12.92;
  let hi = 1.055 * pow(max(c, vec3<f32>(0.0)), vec3<f32>(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3<f32>(0.0031308), c));
}

fn oklabPremulToSrgbPremul(oklabPremul: vec4<f32>) -> vec4<f32> {
  let a = clamp(oklabPremul.a, 0.0, 1.0);
  if (a <= 1e-6) { return vec4<f32>(0.0); }
  let lab = oklabPremul.rgb / a;
  let l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  let m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  let s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  let l = l_ * l_ * l_;
  let m = m_ * m_ * m_;
  let s = s_ * s_ * s_;
  let lin = vec3<f32>(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
  let srgb = clamp(linearToSrgb(max(lin, vec3<f32>(0.0))), vec3<f32>(0.0), vec3<f32>(1.0));
  return vec4<f32>(srgb * a, a);
}

fn sampleGradient(in: UiSdfOut, localPos: vec2<f32>, boxSize: vec2<f32>) -> vec4<f32> {
  let offset = i32(in.vMode.y + 0.5);
  let count = i32(in.vMode.z + 0.5);
  let modeBits = i32(in.vMode.w + 0.5);
  let gKind = modeBits & 3;
  let gSpace = (modeBits >> 2) & 1;
  var t: f32 = 0.0;
  if (gKind == 0) {
    let dir = in.vExtra.xy;
    let p = localPos - boxSize * 0.5;
    let span = max(abs(boxSize.x * dir.x) + abs(boxSize.y * dir.y), 1e-6);
    t = dot(p, dir) / span + 0.5;
  } else if (gKind == 1) {
    let uv = localPos / max(boxSize, vec2<f32>(1e-6));
    let d = (uv - in.vExtra.xy) / max(in.vExtra.zw, vec2<f32>(1e-6));
    t = length(d);
  } else {
    let uv = localPos / max(boxSize, vec2<f32>(1e-6));
    let d = uv - in.vExtra.xy;
    let ang = atan2(d.x, -d.y) - in.vExtra.z;
    t = fract(ang / 6.28318530718);
  }
  var c0 = uiSdfAux.uAuxData[offset];
  var at0 = uiSdfAux.uAuxData[offset + 1].x;
  var acc = c0;
  if (t > at0) {
    for (var i: i32 = 1; i < 16; i = i + 1) {
      if (i >= count) { break; }
      let base = offset + i * 2;
      let c1 = uiSdfAux.uAuxData[base];
      let at1 = uiSdfAux.uAuxData[base + 1].x;
      if (t <= at1 || i == count - 1) {
        let f = clamp((t - at0) / max(at1 - at0, 1e-6), 0.0, 1.0);
        acc = mix(c0, c1, f);
        break;
      }
      c0 = c1;
      at0 = at1;
      acc = c1;
    }
  }
  var col = select(vec4<f32>(acc.rgb, clamp(acc.a, 0.0, 1.0)), oklabPremulToSrgbPremul(acc), gSpace == 0);
  let dither = (ign(in.position.xy) - 0.5) / 255.0;
  col = vec4<f32>(clamp(col.rgb + dither * col.a, vec3<f32>(0.0), vec3<f32>(col.a)), col.a);
  return col * in.vFillColor.a;
}

@fragment fn mainFragment(in: UiSdfOut) -> @location(0) vec4<f32> {
  let dxLocal = dpdx(in.vCoords.xy);
  let dyLocal = dpdy(in.vCoords.xy);
  let localPerPx = max(0.5 * (length(vec2<f32>(dxLocal.x, dyLocal.x)) + length(vec2<f32>(dxLocal.y, dyLocal.y))), 1e-6);
  let dxClip = dpdx(in.vCoords.zw);
  let dyClip = dpdy(in.vCoords.zw);
  let clipPerPx = max(sqrt(0.5 * (dot(dxClip, dxClip) + dot(dyClip, dyClip))), 1e-6);

  let clipDist = sdRoundedBox(in.vCoords.zw, in.vBoxSizeClipHalf.zw, in.vClipRadii);
  let clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(in.vFadeDist, in.vClipFade) *
    outerClipFadesCov(in.vGroupPos, uiClipFades.uOuterFades);
  if (clipCov <= 0.0) { return vec4<f32>(0.0); }

  let boxSize = in.vBoxSizeClipHalf.xy;
  let boxHalf = boxSize * 0.5;
  let kind = in.vMode.x;
  var col = vec4<f32>(0.0);

  if (kind < 0.5) {
    var fillPremul: vec4<f32>;
    if (in.vMode.y < -0.5) {
      fillPremul = in.vFillColor;
    } else {
      fillPremul = sampleGradient(in, in.vCoords.xy, boxSize);
    }
    let dOuter = sdRoundedBox(in.vCoords.xy - boxHalf, boxHalf, in.vRadii);
    let outerCov = clamp(0.5 - dOuter / localPerPx, 0.0, 1.0);
    let maxBorder = max(max(in.vBorder.x, in.vBorder.y), max(in.vBorder.z, in.vBorder.w));
    if (maxBorder > 0.0) {
      let wIn = max(0.0, boxSize.x - in.vBorder.w - in.vBorder.y);
      let hIn = max(0.0, boxSize.y - in.vBorder.x - in.vBorder.z);
      var inBorder: f32 = 1.0;
      if (wIn > 0.0 && hIn > 0.0) {
        let cIn = vec2<f32>(in.vBorder.w + wIn * 0.5, in.vBorder.x + hIn * 0.5);
        let hInVec = vec2<f32>(wIn * 0.5, hIn * 0.5);
        let rInX = max(vec4<f32>(0.0), in.vRadii - vec4<f32>(in.vBorder.w, in.vBorder.y, in.vBorder.y, in.vBorder.w));
        let rInY = max(vec4<f32>(0.0), in.vRadii - vec4<f32>(in.vBorder.x, in.vBorder.x, in.vBorder.z, in.vBorder.z));
        let dInner = sdEllipticalRoundedBox(in.vCoords.xy - cIn, hInVec, rInX, rInY);
        inBorder = clamp(0.5 + dInner / localPerPx, 0.0, 1.0);
      }
      let b = in.vBorderColor * inBorder;
      col = (b + fillPremul * (1.0 - b.a)) * outerCov;
    } else {
      col = fillPremul * outerCov;
    }
  } else if (kind < 1.5) {
    let blur = in.vMode.y;
    let spread = in.vMode.z;
    let shadCenter = boxHalf + in.vExtra.xy;
    let shadHalf = boxHalf + spread;
    let shadRadii = max(vec4<f32>(0.0), in.vRadii + step(vec4<f32>(0.001), in.vRadii) * spread);
    let sigma = blur * 0.5;
    var cov: f32 = 0.0;
    if (sigma <= 0.25) {
      let sd = sdRoundedBox(in.vCoords.xy - shadCenter, shadHalf, shadRadii);
      cov = clamp(0.5 - sd / localPerPx, 0.0, 1.0);
    } else {
      cov = roundedBoxShadow(in.vCoords.xy - shadCenter, shadHalf, shadRadii, shadRadii, sigma);
    }
    let dOuter = sdRoundedBox(in.vCoords.xy - boxHalf, boxHalf, in.vRadii);
    let outerCov = clamp(0.5 - dOuter / localPerPx, 0.0, 1.0);
    col = in.vBorderColor * (cov * (1.0 - outerCov));
  } else if (kind < 2.5) {
    let blur = in.vMode.y;
    let spread = in.vMode.z;
    let wIn = max(0.0, boxSize.x - in.vBorder.w - in.vBorder.y);
    let hIn = max(0.0, boxSize.y - in.vBorder.x - in.vBorder.z);
    if (wIn > 0.0 && hIn > 0.0) {
      let cIn = vec2<f32>(in.vBorder.w + wIn * 0.5, in.vBorder.x + hIn * 0.5);
      let hInVec = vec2<f32>(wIn * 0.5, hIn * 0.5);
      let rInX = max(vec4<f32>(0.0), in.vRadii - vec4<f32>(in.vBorder.w, in.vBorder.y, in.vBorder.y, in.vBorder.w));
      let rInY = max(vec4<f32>(0.0), in.vRadii - vec4<f32>(in.vBorder.x, in.vBorder.x, in.vBorder.z, in.vBorder.z));
      let dInner = sdEllipticalRoundedBox(in.vCoords.xy - cIn, hInVec, rInX, rInY);
      let innerCov = clamp(0.5 - dInner / localPerPx, 0.0, 1.0);
      let holeHalf = hInVec - spread;
      let holeRx = max(vec4<f32>(0.0), rInX - spread);
      let holeRy = max(vec4<f32>(0.0), rInY - spread);
      let sigma = blur * 0.5;
      var inside: f32 = 0.0;
      if (sigma <= 0.25) {
        if (holeHalf.x > 0.0 && holeHalf.y > 0.0) {
          let sdHole = sdEllipticalRoundedBox(in.vCoords.xy - cIn - in.vExtra.xy, holeHalf, holeRx, holeRy);
          inside = clamp(0.5 - sdHole / localPerPx, 0.0, 1.0);
        }
      } else {
        inside = roundedBoxShadow(in.vCoords.xy - cIn - in.vExtra.xy, holeHalf, holeRx, holeRy, sigma);
      }
      col = in.vBorderColor * ((1.0 - inside) * innerCov);
    }
  } else if (kind < 3.5) {
    let width = in.vMode.y;
    let offset = in.vMode.z;
    let expand = offset + width;
    let outHalf = boxHalf + expand;
    let inHalf = boxHalf + offset;
    let outRadii = max(vec4<f32>(0.0), in.vRadii + step(vec4<f32>(0.001), in.vRadii) * expand);
    let inRadii = max(vec4<f32>(0.0), in.vRadii + step(vec4<f32>(0.001), in.vRadii) * offset);
    let dOut = sdRoundedBox(in.vCoords.xy - boxHalf, outHalf, outRadii);
    let dIn = sdRoundedBox(in.vCoords.xy - boxHalf, inHalf, inRadii);
    let cov = clamp(0.5 - dOut / localPerPx, 0.0, 1.0) * clamp(0.5 + dIn / localPerPx, 0.0, 1.0);
    col = in.vBorderColor * cov;
  } else if (kind < 4.5) {
    let iconSize = max(in.vExtra.z, 1e-6);
    let p24 = (in.vCoords.xy - in.vExtra.xy) * (24.0 / iconSize);
    let segOffset = i32(in.vMode.y + 0.5);
    let segCount = i32(in.vMode.z + 0.5);
    let strokeHalf = in.vMode.w * 0.5;
    var minDist: f32 = 1e6;
    for (var i: i32 = 0; i < 64; i = i + 1) {
      if (i >= segCount) { break; }
      let seg = uiSdfAux.uAuxData[segOffset + i];
      minDist = min(minDist, sdSegment(p24, seg.xy, seg.zw));
    }
    let distLocal = (minDist - strokeHalf) * (iconSize / 24.0);
    let cov = clamp(0.5 - distLocal / localPerPx, 0.0, 1.0);
    col = in.vBorderColor * cov;
  } else {
    let rIn = in.vRadii.x;
    let rOut = in.vRadii.y;
    let aStartRaw = in.vRadii.z;
    let sweep = in.vRadii.w;
    let absSweep = abs(sweep);
    if (absSweep > 1e-6 && rOut > 0.0) {
      let p = in.vCoords.xy - boxSize;
      let r = length(p);
      let dRadial = select(max(rIn - r, r - rOut), r - rOut, rIn <= 0.0);
      let aStart = select(aStartRaw + sweep, aStartRaw, sweep >= 0.0);
      var dShape = dRadial;
      if (absSweep < 6.28318530718 - 1e-5) {
        let halfSweep = min(absSweep, 6.28318530718) * 0.5;
        let midAngle = aStart + halfSweep;
        let ca = cos(midAngle);
        let sa = sin(midAngle);
        let q = vec2<f32>(ca * p.x + sa * p.y, abs(-sa * p.x + ca * p.y));
        let sc = vec2<f32>(cos(halfSweep), sin(halfSweep));
        let t = dot(q, sc);
        let perp = q.y * sc.x - q.x * sc.y;
        let dCap = length(q - sc * clamp(t, rIn, rOut));
        dShape = select(max(dRadial, -dCap), dCap, perp > 0.0);
      }
      let dashLen = in.vBorder.x;
      let gapLen = in.vBorder.y;
      if (dashLen > 0.0 && gapLen > 0.0) {
        let dashR = max(0.5 * (rIn + rOut), 1e-4);
        let ca0 = cos(aStart);
        let sa0 = sin(aStart);
        let ps = vec2<f32>(ca0 * p.x + sa0 * p.y, -sa0 * p.x + ca0 * p.y);
        var ang = atan2(ps.y, ps.x);
        if (ang < 0.0) { ang = ang + 6.28318530718; }
        let s = ang * dashR;
        let period = dashLen + gapLen;
        let phase = fract((s + in.vBorder.z) / period) * period;
        var delta = phase - 0.5 * dashLen;
        if (delta > 0.5 * period) { delta = delta - period; }
        if (delta < -0.5 * period) { delta = delta + period; }
        let dDash = (abs(delta) - 0.5 * dashLen) * (max(r, 1e-4) / dashR);
        dShape = max(dShape, dDash);
      }
      let cov = clamp(0.5 - dShape / localPerPx, 0.0, 1.0);
      col = in.vFillColor * cov;
    }
  }

  col = vec4<f32>(mix(col.rgb, in.vFlash.rgb * col.a, in.vFlash.a), col.a);
  return col * clipCov;
}`;
}
