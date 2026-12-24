import type { InstanceLayout } from "./instances";
import { programs, type Programs } from "./programs";

/** 16 KB `std140` UBO capacity in `vec4` entries, guaranteed across all WebGL2 devices. */
export const UI_SDF_UBO_VECTORS = 1024;
/** Maximum SDF primitives batched per instanced chunk. */
export const UI_SDF_MAX_CHUNK_INSTANCES = 1024;
/** Maximum nested ancestor faded clip layers passed via uniforms in addition to primary instance attributes. */
export const MAX_OUTER_CLIP_FADES = 4;
/** `[0].x = count`, followed by `(bounds, widths)` `vec4` pairs per outer faded layer. */
export const OUTER_FADE_VECTORS = 1 + MAX_OUTER_CLIP_FADES * 2;

export const UI_SDF_LAYOUT: InstanceLayout = {
  aMatrix: 4,
  aMove: 2,
  aQuadRect: 4,
  aBoxSize: 2,
  aRadii: 4,
  aBorder: 4,
  aFillColor: "unorm8x4",
  aBorderColor: "unorm8x4",
  aFlash: "unorm8x4",
  aClipRect: 4,
  aClipRadii: 4,
  aMode: 4,
  aExtra: 4,
  aClipFade: 4,
  aClipFadeBounds: 4,
};

export const SD_ROUNDED_BOX_GLSL = `float sdRoundedBox(vec2 p, vec2 b, vec4 r) {
  vec2 qBox = abs(p) - b;
  float dRect = min(max(qBox.x, qBox.y), 0.0) + length(max(qBox, 0.0));
  float dCorner = -1e9;
  bool hasCorner = false;
  if (r.x > 0.0 && p.x < -b.x + r.x && p.y < -b.y + r.x) {
    vec2 u = vec2(-b.x + r.x - p.x, -b.y + r.x - p.y);
    dCorner = max(dCorner, length(u) - r.x);
    hasCorner = true;
  }
  if (r.y > 0.0 && p.x > b.x - r.y && p.y < -b.y + r.y) {
    vec2 u = vec2(p.x - (b.x - r.y), -b.y + r.y - p.y);
    dCorner = max(dCorner, length(u) - r.y);
    hasCorner = true;
  }
  if (r.z > 0.0 && p.x > b.x - r.z && p.y > b.y - r.z) {
    vec2 u = vec2(p.x - (b.x - r.z), p.y - (b.y - r.z));
    dCorner = max(dCorner, length(u) - r.z);
    hasCorner = true;
  }
  if (r.w > 0.0 && p.x < -b.x + r.w && p.y > b.y - r.w) {
    vec2 u = vec2(-b.x + r.w - p.x, p.y - (b.y - r.w));
    dCorner = max(dCorner, length(u) - r.w);
    hasCorner = true;
  }
  return hasCorner ? max(dRect, dCorner) : dRect;
}`;

export const UI_CLIP_GLSL = `${SD_ROUNDED_BOX_GLSL}

float clipFadeEdgesCov(vec4 fadeDist, vec4 clipFade) {
  vec4 cov = max(clamp(fadeDist / max(clipFade, vec4(1e-6)), 0.0, 1.0), step(clipFade, vec4(1e-6)));
  return cov.x * cov.y * cov.z * cov.w;
}

float clipFadeCov(vec2 clipPos, vec2 clipHalf, vec4 clipFade) {
  vec4 d = vec4(
    clipHalf.y + clipPos.y,
    clipHalf.x - clipPos.x,
    clipHalf.y - clipPos.y,
    clipHalf.x + clipPos.x
  );
  return clipFadeEdgesCov(d, clipFade);
}

float outerClipFadesCov(vec2 groupPos, vec4 outerFades[9]) {
  float cov = 1.0;
  int n = int(outerFades[0].x + 0.5);
  for (int i = 0; i < 4; i++) {
    if (i >= n) break;
    vec4 ob = outerFades[1 + i * 2];
    vec4 ow = outerFades[2 + i * 2];
    vec4 od = vec4(groupPos.y - ob.x, ob.y - groupPos.x, ob.z - groupPos.y, groupPos.x - ob.w);
    cov *= clipFadeEdgesCov(od, ow);
  }
  return cov;
}`;

export const UI_CLIP_FADES_GLSL = `layout(std140) uniform uiClipFades {
  vec4 uOuterFades[9];
};`;

export const uiClipFadeUniforms = () => ({
  uOuterFades: {
    value: new Float32Array(OUTER_FADE_VECTORS * 4),
    type: "vec4<f32>" as const,
    size: OUTER_FADE_VECTORS,
  },
});

export const uiSdfAuxUniforms = () => ({
  uAuxData: {
    value: new Float32Array(UI_SDF_UBO_VECTORS * 4),
    type: "vec4<f32>" as const,
    size: UI_SDF_UBO_VECTORS,
  },
});

export const UI_SDF_GL_VERTEX = `#version 300 es
in vec2 aPosition;
in vec4 aMatrix;
in vec2 aMove;
in vec4 aQuadRect;
in vec2 aBoxSize;
in vec4 aRadii;
in vec4 aBorder;
in vec4 aFillColor;
in vec4 aBorderColor;
in vec4 aFlash;
in vec4 aClipRect;
in vec4 aClipRadii;
in vec4 aMode;
in vec4 aExtra;
in vec4 aClipFade;
in vec4 aClipFadeBounds;
uniform mat3 uProjectionMatrix;
uniform mat3 uWorldTransformMatrix;
uniform vec4 uWorldColorAlpha;
out vec4 vCoords;
flat out vec4 vBoxSizeClipHalf;
flat out vec4 vClipRadii;
flat out vec4 vClipFade;
out vec4 vFadeDist;
out vec2 vGroupPos;
flat out vec4 vFillColor;
flat out vec4 vBorderColor;
flat out vec4 vFlash;
flat out vec4 vRadii;
flat out vec4 vBorder;
flat out vec4 vMode;
flat out vec4 vExtra;
void main() {
  vec2 localPos = aQuadRect.xy + aPosition * aQuadRect.zw;
  vec2 groupPos = mat2(aMatrix.xy, aMatrix.zw) * aPosition + aMove;
  vec2 clipHalf = aClipRect.zw * 0.5;
  vec2 clipPos = groupPos - (aClipRect.xy + clipHalf);
  vCoords = vec4(localPos, clipPos);
  vGroupPos = groupPos;
  vBoxSizeClipHalf = vec4(aBoxSize, clipHalf);
  vClipRadii = aClipRadii;
  vClipFade = aClipFade;
  vFadeDist = vec4(
    groupPos.y - aClipFadeBounds.x,
    aClipFadeBounds.y - groupPos.x,
    aClipFadeBounds.z - groupPos.y,
    groupPos.x - aClipFadeBounds.w
  );
  vFillColor = vec4(aFillColor.rgb * aFillColor.a, aFillColor.a) * uWorldColorAlpha;
  vBorderColor = vec4(aBorderColor.rgb * aBorderColor.a, aBorderColor.a) * uWorldColorAlpha;
  vFlash = aFlash;
  vRadii = aRadii;
  vBorder = aBorder;
  vMode = aMode;
  vExtra = aExtra;
  vec2 p = (uProjectionMatrix * uWorldTransformMatrix * vec3(groupPos, 1.0)).xy;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

export const UI_SDF_GL_FRAGMENT = `#version 300 es
precision highp float;
in vec4 vCoords;
flat in vec4 vBoxSizeClipHalf;
flat in vec4 vClipRadii;
flat in vec4 vClipFade;
in vec4 vFadeDist;
in vec2 vGroupPos;
flat in vec4 vFillColor;
flat in vec4 vBorderColor;
flat in vec4 vFlash;
flat in vec4 vRadii;
flat in vec4 vBorder;
flat in vec4 vMode;
flat in vec4 vExtra;
layout(std140) uniform uiSdfAux {
  vec4 uAuxData[1024];
};
${UI_CLIP_FADES_GLSL}
out vec4 finalColor;

${UI_CLIP_GLSL}

float sdCornerEllipse(vec2 u, vec2 a) {
  vec2 qa = u / a;
  float k0 = length(qa);
  if (abs(a.x - a.y) <= 1e-4) return (k0 - 1.0) * a.x;
  float k1 = length(qa / a);
  return k1 > 1e-8 ? k0 * (k0 - 1.0) / k1 : 0.0;
}

float sdEllipticalRoundedBox(vec2 p, vec2 b, vec4 rx, vec4 ry) {
  vec2 qBox = abs(p) - b;
  float dRect = min(max(qBox.x, qBox.y), 0.0) + length(max(qBox, 0.0));
  float dCorner = -1e9;
  bool hasCorner = false;
  if (rx.x > 0.0 && ry.x > 0.0 && p.x < -b.x + rx.x && p.y < -b.y + ry.x) {
    vec2 u = vec2(-b.x + rx.x - p.x, -b.y + ry.x - p.y);
    dCorner = max(dCorner, sdCornerEllipse(u, vec2(rx.x, ry.x)));
    hasCorner = true;
  }
  if (rx.y > 0.0 && ry.y > 0.0 && p.x > b.x - rx.y && p.y < -b.y + ry.y) {
    vec2 u = vec2(p.x - (b.x - rx.y), -b.y + ry.y - p.y);
    dCorner = max(dCorner, sdCornerEllipse(u, vec2(rx.y, ry.y)));
    hasCorner = true;
  }
  if (rx.z > 0.0 && ry.z > 0.0 && p.x > b.x - rx.z && p.y > b.y - ry.z) {
    vec2 u = vec2(p.x - (b.x - rx.z), p.y - (b.y - ry.z));
    dCorner = max(dCorner, sdCornerEllipse(u, vec2(rx.z, ry.z)));
    hasCorner = true;
  }
  if (rx.w > 0.0 && ry.w > 0.0 && p.x < -b.x + rx.w && p.y > b.y - ry.w) {
    vec2 u = vec2(-b.x + rx.w - p.x, p.y - (b.y - ry.w));
    dCorner = max(dCorner, sdCornerEllipse(u, vec2(rx.w, ry.w)));
    hasCorner = true;
  }
  return hasCorner ? max(dRect, dCorner) : dRect;
}

float sdSegment(vec2 p, vec2 a, vec2 b) {
  vec2 pa = p - a;
  vec2 ba = b - a;
  float denom = max(dot(ba, ba), 1e-8);
  float h = clamp(dot(pa, ba) / denom, 0.0, 1.0);
  return length(pa - ba * h);
}

vec4 erf4(vec4 x) {
  vec4 s = sign(x);
  vec4 a = abs(x);
  vec4 t = 1.0 + (0.278393 + (0.230389 + 0.078108 * (a * a)) * a) * a;
  t *= t;
  return s - s / (t * t);
}

float roundedBoxShadow(vec2 p, vec2 h, vec4 rx, vec4 ry, float sigma) {
  if (h.x <= 0.0 || h.y <= 0.0) return 0.0;
  float low = p.y - h.y;
  float high = p.y + h.y;
  float start = clamp(-3.0 * sigma, low, high);
  float end = clamp(3.0 * sigma, low, high);
  float stepY = (end - start) * 0.25;
  if (stepY <= 1e-6) return 0.0;
  vec4 y = start + vec4(0.5, 1.5, 2.5, 3.5) * stepY;
  vec4 cy = p.y - y;
  vec4 yTop = cy + h.y;
  vec4 yBot = h.y - cy;
  vec4 nyTL = clamp((vec4(ry.x) - yTop) / max(vec4(ry.x), vec4(1e-6)), 0.0, 1.0);
  vec4 nyBL = clamp((vec4(ry.w) - yBot) / max(vec4(ry.w), vec4(1e-6)), 0.0, 1.0);
  vec4 nyTR = clamp((vec4(ry.y) - yTop) / max(vec4(ry.y), vec4(1e-6)), 0.0, 1.0);
  vec4 nyBR = clamp((vec4(ry.z) - yBot) / max(vec4(ry.z), vec4(1e-6)), 0.0, 1.0);
  vec4 insetTL = vec4(rx.x) * (1.0 - sqrt(max(vec4(0.0), 1.0 - nyTL * nyTL)));
  vec4 insetBL = vec4(rx.w) * (1.0 - sqrt(max(vec4(0.0), 1.0 - nyBL * nyBL)));
  vec4 insetTR = vec4(rx.y) * (1.0 - sqrt(max(vec4(0.0), 1.0 - nyTR * nyTR)));
  vec4 insetBR = vec4(rx.z) * (1.0 - sqrt(max(vec4(0.0), 1.0 - nyBR * nyBR)));
  vec4 insetL = max(insetTL, insetBL);
  vec4 insetR = max(insetTR, insetBR);
  vec4 xMin = -h.x + insetL;
  vec4 xMax = h.x - insetR;
  vec4 valid = step(xMin, xMax);
  float inv = 0.5 / (0.70710678 * sigma);
  vec4 contrib = 0.5 * (erf4((p.x - xMin) * inv) - erf4((p.x - xMax) * inv)) * valid;
  vec4 weight = exp(-0.5 * (y * y) / (sigma * sigma));
  return clamp(dot(contrib, weight) * stepY / (2.50662827 * sigma), 0.0, 1.0);
}

float ign(vec2 p) {
  return fract(52.9829189 * fract(dot(p, vec2(0.06711056, 0.00583715))));
}

vec3 linearToSrgb(vec3 c) {
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(0.0)), vec3(1.0 / 2.4)) - 0.055;
  return mix(lo, hi, step(vec3(0.0031308), c));
}

vec4 oklabPremulToSrgbPremul(vec4 oklabPremul) {
  float a = clamp(oklabPremul.a, 0.0, 1.0);
  if (a <= 1e-6) return vec4(0.0);
  vec3 lab = oklabPremul.rgb / a;
  float l_ = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float m_ = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float s_ = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  float l = l_ * l_ * l_;
  float m = m_ * m_ * m_;
  float s = s_ * s_ * s_;
  vec3 lin = vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  );
  vec3 srgb = clamp(linearToSrgb(max(lin, vec3(0.0))), 0.0, 1.0);
  return vec4(srgb * a, a);
}

vec4 sampleGradient(vec2 localPos, vec2 boxSize) {
  int offset = int(vMode.y + 0.5);
  int count = int(vMode.z + 0.5);
  int modeBits = int(vMode.w + 0.5);
  int gKind = modeBits & 3;
  int gSpace = (modeBits >> 2) & 1;
  float t = 0.0;
  if (gKind == 0) {
    vec2 dir = vExtra.xy;
    vec2 p = localPos - boxSize * 0.5;
    float span = max(abs(boxSize.x * dir.x) + abs(boxSize.y * dir.y), 1e-6);
    t = dot(p, dir) / span + 0.5;
  } else if (gKind == 1) {
    vec2 uv = localPos / max(boxSize, vec2(1e-6));
    vec2 d = (uv - vExtra.xy) / max(vExtra.zw, vec2(1e-6));
    t = length(d);
  } else {
    vec2 uv = localPos / max(boxSize, vec2(1e-6));
    vec2 d = uv - vExtra.xy;
    float ang = atan(d.x, -d.y) - vExtra.z;
    t = fract(ang / 6.28318530718);
  }
  vec4 c0 = uAuxData[offset];
  float at0 = uAuxData[offset + 1].x;
  vec4 acc = c0;
  if (t > at0) {
    for (int i = 1; i < 16; i++) {
      if (i >= count) break;
      int base = offset + i * 2;
      vec4 c1 = uAuxData[base];
      float at1 = uAuxData[base + 1].x;
      if (t <= at1 || i == count - 1) {
        float f = clamp((t - at0) / max(at1 - at0, 1e-6), 0.0, 1.0);
        acc = mix(c0, c1, f);
        break;
      }
      c0 = c1;
      at0 = at1;
      acc = c1;
    }
  }
  vec4 col = gSpace == 0 ? oklabPremulToSrgbPremul(acc) : vec4(acc.rgb, clamp(acc.a, 0.0, 1.0));
  float dither = (ign(gl_FragCoord.xy) - 0.5) / 255.0;
  col.rgb = clamp(col.rgb + dither * col.a, 0.0, col.a);
  return col * vFillColor.a;
}

void main() {
  vec2 dxLocal = dFdx(vCoords.xy);
  vec2 dyLocal = dFdy(vCoords.xy);
  float localPerPx = max(0.5 * (length(vec2(dxLocal.x, dyLocal.x)) + length(vec2(dxLocal.y, dyLocal.y))), 1e-6);
  vec2 dxClip = dFdx(vCoords.zw);
  vec2 dyClip = dFdy(vCoords.zw);
  float clipPerPx = max(sqrt(0.5 * (dot(dxClip, dxClip) + dot(dyClip, dyClip))), 1e-6);

  float clipDist = sdRoundedBox(vCoords.zw, vBoxSizeClipHalf.zw, vClipRadii);
  float clipCov =
    clamp(0.5 - clipDist / clipPerPx, 0.0, 1.0) *
    clipFadeEdgesCov(vFadeDist, vClipFade) *
    outerClipFadesCov(vGroupPos, uOuterFades);
  if (clipCov <= 0.0) {
    finalColor = vec4(0.0);
    return;
  }

  vec2 boxSize = vBoxSizeClipHalf.xy;
  vec2 boxHalf = boxSize * 0.5;
  float kind = vMode.x;
  vec4 col = vec4(0.0);

  if (kind < 0.5) {
    vec4 fillPremul = vMode.y < -0.5 ? vFillColor : sampleGradient(vCoords.xy, boxSize);
    float dOuter = sdRoundedBox(vCoords.xy - boxHalf, boxHalf, vRadii);
    float outerCov = clamp(0.5 - dOuter / localPerPx, 0.0, 1.0);
    float maxBorder = max(max(vBorder.x, vBorder.y), max(vBorder.z, vBorder.w));
    if (maxBorder > 0.0) {
      float wIn = max(0.0, boxSize.x - vBorder.w - vBorder.y);
      float hIn = max(0.0, boxSize.y - vBorder.x - vBorder.z);
      float inBorder = 1.0;
      if (wIn > 0.0 && hIn > 0.0) {
        vec2 cIn = vec2(vBorder.w + wIn * 0.5, vBorder.x + hIn * 0.5);
        vec2 hInVec = vec2(wIn * 0.5, hIn * 0.5);
        vec4 rInX = max(vec4(0.0), vRadii - vec4(vBorder.w, vBorder.y, vBorder.y, vBorder.w));
        vec4 rInY = max(vec4(0.0), vRadii - vec4(vBorder.x, vBorder.x, vBorder.z, vBorder.z));
        float dInner = sdEllipticalRoundedBox(vCoords.xy - cIn, hInVec, rInX, rInY);
        inBorder = clamp(0.5 + dInner / localPerPx, 0.0, 1.0);
      }
      vec4 b = vBorderColor * inBorder;
      col = (b + fillPremul * (1.0 - b.a)) * outerCov;
    } else {
      col = fillPremul * outerCov;
    }
  } else if (kind < 1.5) {
    float blur = vMode.y;
    float spread = vMode.z;
    vec2 shadCenter = boxHalf + vExtra.xy;
    vec2 shadHalf = boxHalf + spread;
    vec4 shadRadii = max(vec4(0.0), vRadii + step(0.001, vRadii) * spread);
    float sigma = blur * 0.5;
    float cov = 0.0;
    if (sigma <= 0.25) {
      float sd = sdRoundedBox(vCoords.xy - shadCenter, shadHalf, shadRadii);
      cov = clamp(0.5 - sd / localPerPx, 0.0, 1.0);
    } else {
      cov = roundedBoxShadow(vCoords.xy - shadCenter, shadHalf, shadRadii, shadRadii, sigma);
    }
    float dOuter = sdRoundedBox(vCoords.xy - boxHalf, boxHalf, vRadii);
    float outerCov = clamp(0.5 - dOuter / localPerPx, 0.0, 1.0);
    col = vBorderColor * (cov * (1.0 - outerCov));
  } else if (kind < 2.5) {
    float blur = vMode.y;
    float spread = vMode.z;
    float wIn = max(0.0, boxSize.x - vBorder.w - vBorder.y);
    float hIn = max(0.0, boxSize.y - vBorder.x - vBorder.z);
    if (wIn > 0.0 && hIn > 0.0) {
      vec2 cIn = vec2(vBorder.w + wIn * 0.5, vBorder.x + hIn * 0.5);
      vec2 hInVec = vec2(wIn * 0.5, hIn * 0.5);
      vec4 rInX = max(vec4(0.0), vRadii - vec4(vBorder.w, vBorder.y, vBorder.y, vBorder.w));
      vec4 rInY = max(vec4(0.0), vRadii - vec4(vBorder.x, vBorder.x, vBorder.z, vBorder.z));
      float dInner = sdEllipticalRoundedBox(vCoords.xy - cIn, hInVec, rInX, rInY);
      float innerCov = clamp(0.5 - dInner / localPerPx, 0.0, 1.0);
      vec2 holeHalf = hInVec - spread;
      vec4 holeRx = max(vec4(0.0), rInX - spread);
      vec4 holeRy = max(vec4(0.0), rInY - spread);
      float sigma = blur * 0.5;
      float inside = 0.0;
      if (sigma <= 0.25) {
        if (holeHalf.x > 0.0 && holeHalf.y > 0.0) {
          float sdHole = sdEllipticalRoundedBox(vCoords.xy - cIn - vExtra.xy, holeHalf, holeRx, holeRy);
          inside = clamp(0.5 - sdHole / localPerPx, 0.0, 1.0);
        }
      } else {
        inside = roundedBoxShadow(vCoords.xy - cIn - vExtra.xy, holeHalf, holeRx, holeRy, sigma);
      }
      col = vBorderColor * ((1.0 - inside) * innerCov);
    }
  } else if (kind < 3.5) {
    float width = vMode.y;
    float offset = vMode.z;
    float expand = offset + width;
    vec2 outHalf = boxHalf + expand;
    vec2 inHalf = boxHalf + offset;
    vec4 outRadii = max(vec4(0.0), vRadii + step(0.001, vRadii) * expand);
    vec4 inRadii = max(vec4(0.0), vRadii + step(0.001, vRadii) * offset);
    float dOut = sdRoundedBox(vCoords.xy - boxHalf, outHalf, outRadii);
    float dIn = sdRoundedBox(vCoords.xy - boxHalf, inHalf, inRadii);
    float cov = clamp(0.5 - dOut / localPerPx, 0.0, 1.0) * clamp(0.5 + dIn / localPerPx, 0.0, 1.0);
    col = vBorderColor * cov;
  } else if (kind < 4.5) {
    float iconSize = max(vExtra.z, 1e-6);
    vec2 p24 = (vCoords.xy - vExtra.xy) * (24.0 / iconSize);
    int segOffset = int(vMode.y + 0.5);
    int segCount = int(vMode.z + 0.5);
    float strokeHalf = vMode.w * 0.5;
    float minDist = 1e6;
    for (int i = 0; i < 64; i++) {
      if (i >= segCount) break;
      vec4 seg = uAuxData[segOffset + i];
      minDist = min(minDist, sdSegment(p24, seg.xy, seg.zw));
    }
    float distLocal = (minDist - strokeHalf) * (iconSize / 24.0);
    float cov = clamp(0.5 - distLocal / localPerPx, 0.0, 1.0);
    col = vBorderColor * cov;
  } else {
    float rIn = vRadii.x;
    float rOut = vRadii.y;
    float sweep = vRadii.w;
    float absSweep = abs(sweep);
    if (absSweep > 1e-6 && rOut > 0.0) {
      vec2 p = vCoords.xy - boxSize;
      float r = length(p);
      float dR = rIn <= 0.0 ? (r - rOut) : max(rIn - r, r - rOut);
      float a0 = sweep >= 0.0 ? vRadii.z : (vRadii.z + sweep);
      float dS = dR;
      if (absSweep < 6.2831753) {
        float hs = min(absSweep, 6.2831853) * 0.5;
        float m = a0 + hs;
        float ca = cos(m), sa = sin(m);
        vec2 q = vec2(ca * p.x + sa * p.y, abs(-sa * p.x + ca * p.y));
        vec2 sc = vec2(cos(hs), sin(hs));
        float dC = length(q - sc * clamp(dot(q, sc), rIn, rOut));
        dS = (q.y * sc.x - q.x * sc.y) > 0.0 ? dC : max(dR, -dC);
      }
      if (vBorder.x > 0.0 && vBorder.y > 0.0) {
        float dr = max(0.5 * (rIn + rOut), 1e-4);
        float c0 = cos(a0), s0 = sin(a0);
        float ang = atan(-s0 * p.x + c0 * p.y, c0 * p.x + s0 * p.y);
        if (ang < 0.0) ang += 6.2831853;
        float per = vBorder.x + vBorder.y;
        float dl = fract((ang * dr + vBorder.z) / per) * per - 0.5 * vBorder.x;
        if (dl > 0.5 * per) dl -= per;
        if (dl < -0.5 * per) dl += per;
        dS = max(dS, (abs(dl) - 0.5 * vBorder.x) * (max(r, 1e-4) / dr));
      }
      col = vFillColor * clamp(0.5 - dS / localPerPx, 0.0, 1.0);
    }
  }

  col.rgb = mix(col.rgb, vFlash.rgb * col.a, vFlash.a);
  finalColor = col * clipCov;
}`;

export const uiSdfPrograms = (): Programs =>
  programs("ui-sdf", { vertex: UI_SDF_GL_VERTEX, fragment: UI_SDF_GL_FRAGMENT }, (code) =>
    code.uiSdfWgsl(),
  );
