/** Probe geometry lives in camera-relative metres on both backends. */
export const reflectionWeightGL = `
float tkReflectionWeight(vec3 p, vec4 extent, float kind) {
  vec3 margin = extent.xyz - abs(p);
  float gap = kind < 0.0 ? extent.x - length(p) : min(margin.x, min(margin.y, margin.z));
  if (gap < 0.0) return 0.0;
  if (extent.w <= 0.0) return 1.0;
  return smoothstep(0.0, extent.w, gap);
}`;

export const reflectionWeightWGSL = `
fn tkReflectionWeight(p:vec3f, extent:vec4f, kind:f32) -> f32 {
  let margin = extent.xyz - abs(p);
  let gap = select(min(margin.x, min(margin.y, margin.z)), extent.x - length(p), kind < 0.0);
  if (gap < 0.0) { return 0.0; }
  if (extent.w <= 0.0) { return 1.0; }
  return smoothstep(0.0, extent.w, gap);
}`;

// A ray lying exactly in a wall has a zero numerator AND denominator. Exclude
// parallel axes from the exit test, even for samples exactly on that wall.
export function parallaxShader(language: "glsl" | "wgsl") {
  const gl = language === "glsl";
  const scalar = gl ? "float" : "let";
  const v = gl ? "vec3" : "vec3f";
  const declare = gl ? "vec3" : "let";
  const select = gl ? "mix" : "select";
  return `${
    gl
      ? "vec3 tkBoxRay(vec3 point, vec3 direction, mat3 toLocal, vec3 extent, float kind)"
      : "fn tkBoxRay(point:vec3f, direction:vec3f, toLocal:mat3x3f, extent:vec3f, kind:f32) -> vec3f"
  } {
  if (kind <= 0.0) { return direction; }
  // Test parallel axes in a unit box so rescaling a local unit cannot hide a wall.
  ${declare} boxRay = (toLocal * direction) / extent;
  ${declare} magnitude = abs(boxRay);
  ${scalar} scale = max(magnitude.x, max(magnitude.y, magnitude.z));
  if (scale <= 0.0) { return ${v}(0.0, 0.0, 1.0); }
  ${declare} ray = boxRay / scale;
  ${declare} side = ${select}(${v}(-1.0), ${v}(1.0), ${gl ? "greaterThanEqual(ray, vec3(0.0))" : "ray >= vec3f(0.0)"});
  ${declare} inverseRay = side / max(abs(ray), ${v}(1e-5));
  ${declare} distances = (side - (toLocal * point) / extent) * inverseRay;
  ${declare} exits = ${select}(distances, ${v}(1e30), ${gl ? "lessThan(abs(ray), vec3(1e-5))" : "abs(ray) < vec3f(1e-5)"});
  ${scalar} t = min(exits.x, min(exits.y, exits.z));
  // The common scale cancels when normalizing the hit in capture space.
  ${declare} hit = point * scale + direction * max(0.0, t);
  ${declare} size = abs(hit);
  ${scalar} largest = max(size.x, max(size.y, size.z));
  if (largest <= 0.0) { return direction; }
  return normalize(hit / largest);
}`;
}

/** The projection already folded the clamped cosine kernel into each coefficient. */
export function irradianceShader(language: "glsl" | "wgsl") {
  const gl = language === "glsl";
  const v = gl ? "vec3" : "vec3f";
  const terms = [
    "1.0",
    "n.y",
    "n.z",
    "n.x",
    "(n.x*n.y)",
    "(n.y*n.z)",
    "(3.0*n.z*n.z-1.0)",
    "(n.x*n.z)",
    "(n.x*n.x-n.y*n.y)",
  ];
  return `${
    gl
      ? "vec3 tkLocalIrradiance(highp sampler2D sh, vec3 n, float encoded)"
      : "fn tkLocalIrradiance(sh:texture_2d<f32>, n:vec3f, encoded:f32) -> vec3f"
  } {
  ${gl ? "float" : "let"} scale = 1.0 + encoded * (128.0 / 127.0);
  ${gl ? "vec3" : "let"} offset = ${v}(encoded * (128.0 / 127.0));
  ${gl ? "vec3" : "var"} sum = ${v}(0.0);
  ${terms
    .map((term, i) => {
      const sample = gl
        ? `texelFetch(sh, ivec2(${i}, 0), 0)`
        : `textureLoad(sh, vec2i(${i}, 0), 0)`;
      return `sum += (${sample}.rgb * scale - offset) * ${term};`;
    })
    .join("\n  ")}
  return max(sum, ${v}(0.0)) * 6.283185307;
}`;
}
