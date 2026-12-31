/** Fragment coordinates and texel addresses share the backend's native origin. */
export function rippleKernel(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const point = gpu ? "vec2i" : "ivec2";
  const vec4 = gpu ? "vec4f" : "vec4";
  const sample = (coords: string) =>
    gpu ? "tkLoad(image, " + coords + ")" : "tkLoad(" + coords + ")";
  const cell = gpu ? "let" : "ivec2";
  const value = gpu ? "let" : "float";
  const height = gpu ? "var" : "float";
  const neighbor = (x: number, y: number) =>
    sample("cell + " + point + "(" + x + "," + y + ")") + ".r";
  const header = gpu
    ? `
fn tkRipple(pixel: vec2f, image: texture_2d<f32>, params: vec4f, shift: vec4f,
    a: mat4x4f, b: mat4x4f, c: mat4x4f, d: mat4x4f) -> vec4f {`
    : `precision highp float;
precision highp int;
uniform highp sampler2D image;
uniform vec4 params, shift;
uniform mat4 a, b, c, d;
vec2 tkLoad(ivec2 p);
void main() {
  vec2 pixel = gl_FragCoord.xy;`;
  const load = gpu
    ? `
fn tkLoad(image: texture_2d<f32>, p: vec2i) -> vec2f {
  if (any(p < vec2i(0)) || any(p >= vec2i(textureDimensions(image)))) { return vec2f(0.0); }
  return textureLoad(image, p, 0).rg;
}`
    : `
vec2 tkLoad(ivec2 p) {
  if (any(lessThan(p, ivec2(0))) || any(greaterThanEqual(p, textureSize(image, 0)))) return vec2(0.0);
  return texelFetch(image, p, 0).rg;
}`;
  return `${header}
  ${cell} cell = ${point}(pixel) + ${point}(shift.xy);
  ${gpu ? "let" : "vec2"} pair = ${sample("cell")};
  ${height} next = pair.r;
  ${height} previous = pair.g;
  if (params.z > 0.0) {
    ${value} laplacian = ${neighbor(-1, 0)} + ${neighbor(1, 0)} + ${neighbor(0, -1)} + ${neighbor(0, 1)} - 4.0 * pair.r;
    next = params.y * (2.0 * pair.r - pair.g + params.x * laplacian);
    previous = pair.r;
  }
  for (${gpu ? "var" : "int"} i = 0; i < ${gpu ? "i32" : "int"}(params.w); i++) {
    ${gpu ? "var" : "vec4"} source = a[i & 3];
    if (i >= 12) { source = d[i - 12]; }
    else if (i >= 8) { source = c[i - 8]; }
    else if (i >= 4) { source = b[i - 4]; }
    ${value} r = distance(pixel, source.xy) / source.z;
    next += source.w * (1.0 - smoothstep(0.0, 1.0, r));
  }
  ${gpu ? "return" : "gl_FragColor ="} ${vec4}(clamp(next, -1.0, 1.0), previous, 0.0, 1.0);
}
${load}`;
}
