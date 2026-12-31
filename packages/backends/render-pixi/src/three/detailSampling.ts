import type { QualityTier } from "@takten/render";

/** The three columns are (rotation axis, random offset). The fourth holds normalized weights. */
export function tilingShader(gl: boolean) {
  const v2 = gl ? "vec2" : "vec2f";
  const v3 = gl ? "vec3" : "vec3f";
  const v4 = gl ? "vec4" : "vec4f";
  const scalar = gl ? "float" : "let";
  const uint = gl ? "uint" : "u32";
  const int = gl ? "int" : "i32";
  const float = gl ? "float" : "f32";
  return `
${gl ? "vec4 tkTile(vec2 cell, float rotation)" : "fn tkTile(cell:vec2f, rotation:f32) -> vec4f"} {
  ${gl ? "uint" : "let"} key = ${uint}(${int}(cell.x)) * 0x9e3779b9u + ${uint}(${int}(cell.y));
  ${gl ? "uint" : "let"} state = key * 747796405u + 2891336453u;
  ${gl ? "uint" : "let"} word = ((state >> ((state >> 28u) + 4u)) ^ state) * 277803737u;
  ${gl ? "uint" : "let"} seed = (word >> 22u) ^ word;
  ${scalar} angle = ${float}(seed >> 24u) * 0.0245436926 * rotation;
  ${gl ? v2 : "let"} offset = ${v2}(${float}(seed & 4095u), ${float}((seed >> 12u) & 4095u)) / 4096.0;
  return ${v4}(cos(angle), sin(angle), offset);
}
${gl ? "mat4 tkTiles(vec2 p, vec4 params)" : "fn tkTiles(p:vec2f, params:vec4f) -> mat4x4f"} {
  ${gl ? v2 : "let"} grid = ${v2}(p.x - 0.577350269 * p.y, 1.154700538 * p.y);
  ${gl ? v2 : "let"} cell = floor(grid);
  ${gl ? v2 : "let"} f = fract(grid);
  ${scalar} side = 1.0 - f.x - f.y;
  ${gl ? v3 : "let"} bary = ${v3}(abs(side), min(f, ${v2}(1.0) - f.yx));
  ${gl ? v3 : "let"} w = pow(max(bary, ${v3}(0.0)), ${v3}(params.z));
  return ${gl ? "mat4" : "mat4x4f"}(
    tkTile(cell + ${v2}(step(side, 0.0)), params.y),
    tkTile(cell + ${v2}(1.0, 0.0), params.y),
    tkTile(cell + ${v2}(0.0, 1.0), params.y),
    ${v4}(w / dot(w, ${v3}(1.0)), 0.0));
}
${gl ? "vec2 tkTurn(vec2 axis, vec2 p)" : "fn tkTurn(axis:vec2f, p:vec2f) -> vec2f"} {
  return axis.x * p + axis.y * ${v2}(-p.y, p.x);
}`;
}

/** Both tap positions and the entire screen-space Jacobian use the same rotation. */
export function sampleShader(
  gl: boolean,
  hex: boolean,
  mode: "tkRead" | "tkLayer" | { filter: boolean; associate: boolean },
) {
  const paint = typeof mode === "object";
  const name = paint ? "tkPaint" : mode;
  const array = mode === "tkLayer";
  const filter = paint && mode.filter;
  const v2 = gl ? "vec2" : "vec2f";
  const v4 = gl ? "vec4" : "vec4f";
  const image = array ? "texture_2d_array<f32>" : "texture_2d<f32>";
  let args = gl
    ? `highp sampler2D${array ? "Array" : ""} tex, ${array ? "int page, " : ""}vec2 p, vec2 dx, vec2 dy${hex ? ", mat4 tiles" : ""}`
    : `tex:${image}, samp:sampler, ${array ? "page:i32, " : ""}p:vec2f, dx:vec2f, dy:vec2f${hex ? ", tiles:mat4x4f" : ""}`;
  if (filter)
    args += gl
      ? ", vec4 grid, vec4 inspect, float pixel"
      : ", grid:vec4f, inspect:vec4f, pixel:f32";
  if (!paint) args += gl ? ", bool normalMap" : ", normalMap:bool";
  const grad = (v: string) => (hex ? `tkTurn(axis, ${v})` : v);
  const uv = hex ? "tkTurn(axis, p) + tiles[i].zw" : "p";
  const point = array ? (gl ? `vec3(${uv}, float(page))` : `${uv}, page`) : uv;
  const coords = `tex, ${gl ? "" : "samp, "}${point}, ${grad("dx")}, ${grad("dy")}`;
  const lookup = filter
    ? `tkFilter(${coords}, grid, inspect, pixel)`
    : `${gl ? "textureGrad" : "textureSampleGrad"}(${coords})`;
  const direction = hex ? `tkTurn(${v2}(axis.x, -axis.y), n)` : "n";
  let tap = `${gl ? v4 : "var"} value = ${lookup};`;
  if (paint && mode.associate) tap += ` value = ${v4}(value.rgb * value.a, value.a);`;
  if (!paint)
    tap += `
    if (normalMap) {
      ${gl ? v2 : "let"} n = value.xy * 2.0 - ${v2}(1.0);
      value = ${v4}(${direction}, value.zw);
    }`;
  return `
${gl ? `vec4 ${name}(${args})` : `fn ${name}(${args}) -> vec4f`} {
  ${
    hex
      ? `${gl ? v4 : "var"} sum = ${v4}(0.0);
  for (${gl ? "int i=0; i<3; ++i" : "var i=0; i<3; i++"}) {
    ${gl ? v2 : "let"} axis = tiles[i].xy;
    ${tap}
    sum += tiles[3][i] * value;
  }
  return sum;`
      : `${tap}
  return value;`
  }
}`;
}

export function parallaxShader(gl: boolean, hex: boolean, tier: QualityTier, shadow: boolean) {
  const v2 = gl ? "vec2" : "vec2f";
  const scalar = gl ? "float" : "let";
  const variable = gl ? "float" : "var";
  const float = gl ? "float" : "f32";
  const maxSteps = tier === "high" ? 24 : 12;
  const refinements = tier === "high" ? 4 : 3;
  const loop = (n: number) => (gl ? `int i=0; i<${n}; ++i` : `var i=0; i<${n}; i++`);
  const height = (p: string) =>
    `tkRead(tex, ${gl ? "" : "samp, "}${p}, dx, dy, ${hex ? `tkTiles(${p}, tiling), ` : ""}false).r`;
  return `
${
  gl
    ? "vec3 tkMarch(highp sampler2D tex, vec2 uv, vec2 dx, vec2 dy, vec3 eye, vec3 sun, vec4 settings, vec4 tiling)"
    : "fn tkMarch(tex:texture_2d<f32>, samp:sampler, uv:vec2f, dx:vec2f, dy:vec2f, eye:vec3f, sun:vec3f, settings:vec4f, tiling:vec4f) -> vec3f"
} {
  ${scalar} limit = clamp(settings.z, 1.0, ${maxSteps}.0);
  ${scalar} steps = ceil(mix(limit, min(4.0, limit), clamp(abs(eye.z), 0.0, 1.0)));
  ${gl ? v2 : "let"} slope = eye.xy * (settings.y / max(eye.z, 0.25));
  ${variable} low = 0.0;
  ${variable} high = 0.0;
  if (${height("uv")} < 1.0) {
    for (${loop(maxSteps)}) {
      low = high;
      high = min(1.0, (${float}(i) + 1.0) / steps);
      ${gl ? v2 : "let"} sampleUV = uv - slope * high;
      if (high >= 1.0 - ${height("sampleUV")}) { break; }
    }
    for (${loop(refinements)}) {
      ${scalar} mid = (low + high) * 0.5;
      ${gl ? v2 : "let"} sampleUV = uv - slope * mid;
      if (mid >= 1.0 - ${height("sampleUV")}) { high = mid; } else { low = mid; }
    }
  }
  ${gl ? v2 : "let"} hit = uv - slope * high;
  ${variable} visibility = 1.0;
  ${
    shadow
      ? `if (sun.z > 0.0 && high > 0.0) {
    ${gl ? v2 : "let"} toward = sun.xy * (settings.y / max(sun.z, 0.25));
    for (${loop(4)}) {
      ${scalar} rise = (${float}(i) + 1.0) * high * 0.25;
      ${gl ? v2 : "let"} sampleUV = hit + toward * rise;
      ${scalar} blocker = ${height("sampleUV")} - (1.0 - high + rise);
      visibility = min(visibility, 1.0 - smoothstep(0.01, 0.08, blocker));
    }
  }`
      : ""
  }
  return ${gl ? "vec3" : "vec3f"}(hit, visibility);
}`;
}
