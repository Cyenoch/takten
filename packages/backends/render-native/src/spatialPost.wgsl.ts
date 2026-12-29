import {
  AREA,
  FXAA_NOTICE,
  FXAA_WGSL,
  SEARCH,
  SMAA_BLEND_WGSL,
  SMAA_EDGES_WGSL,
  SMAA_WEIGHTS_WGSL,
} from "@takten/render/aa";
import {
  BLOOM_DOWN_WGSL,
  BLOOM_PREFILTER_WGSL,
  BLOOM_UP_WGSL,
  DISPLAY_READERS_WGSL,
  DOF_WGSL,
  LUT_WGSL,
} from "@takten/render/optics";
import { spatialAACapabilities, type SpatialAAPolicy } from "@takten/render";

declare const ENGINE_FXAA: boolean | undefined;
declare const ENGINE_SMAA: boolean | undefined;

// ABI 9. The spatial program supplies the initial composite. IDs from 16
// onward belong to the game's custom PostShader programs.
export const postPrograms = {
  dof: 1,
  prefilter: 2,
  down: 3,
  up: 4,
  fxaa: 5,
  edges: 6,
  weights: 7,
  blend: 8,
  pixelate: 9,
  aberration: 10,
  crt: 11,
  display: 12,
  shader: 13,
} as const;

export const spatialDisplayWGSL = /* wgsl */ `
@group(1) @binding(17) var tkColorStrip: texture_2d<f32>;
${LUT_WGSL}

fn tkEncode(c: vec3f) -> vec3f {
  let rgb = saturate(c);
  return select(1.055 * pow(rgb, vec3f(1.0 / 2.4)) - 0.055, 12.92 * rgb, rgb <= vec3f(0.0031308));
}

fn tkVignette(c: vec3f, uv: vec2f, post: u32) -> vec3f {
  let v = tkRow(post + 7u);
  let radius = tkRow(post + 9u).x;
  let distance = length(uv - 0.5) / 0.70710678;
  return mix(c, v.rgb, smoothstep(radius, 1.0, distance) * v.a);
}

// The last display stage alone encodes the result. A nominally black
// transparent texel must stay black even under a nonzero LUT or vignette.
fn tkDisplay(sample: vec4f, uv: vec2f, grade: u32, post: u32, flags: u32) -> vec4f {
  let alpha = saturate(sample.a);
  if alpha == 0.0 { return vec4f(0.0); }
  var c = max(sample.rgb / alpha, vec3f(0.0));
  if (flags & 6u) == 6u { c = tkVignette(c, uv, post); }
  if (flags & 1u) != 0u {
    let values = tkRow(grade);
    c = (c * tkRow(grade + 1u).rgb - 0.21404114) * values.y + 0.21404114;
    let luminance = dot(c, vec3f(0.2126, 0.7152, 0.0722));
    c = max(mix(vec3f(luminance), c, values.z), vec3f(0.0));
    if post != 0u {
      let lut = tkRow(post + 8u);
      if lut.z >= 2.0 {
        let rgb = tkLut(tkColorStrip, tkEncode(c), i32(lut.z), vec2i(lut.xy), vec2i(1, 0), vec2i(0, 1));
        let linear = select(pow((rgb + 0.055) / 1.055, vec3f(2.4)), rgb / 12.92, rgb <= vec3f(0.04045));
        c = mix(c, linear, lut.w);
      }
    }
  }
  if (flags & 6u) == 2u { c = tkVignette(c, uv, post); }
  if (flags & 8u) != 0u { c = tkEncode(c); }
  return vec4f(c * alpha, alpha);
}
`;

// The host binds one aligned block for every pass of a camera. The composite
// uses the camera itself as the dynamic offset, so it can also resolve outlines.
const inputs = /* wgsl */ `
struct PostValues {
  uTexel: vec2f, uThreshold: vec2f,
  uGain: f32, uInputMode: f32, uHigh: f32, uDither: f32,
  uSize: vec2f, uPixelSize: f32, uAberration: f32,
  uCrt: vec4f, lens: vec4f,
  clip: vec2f, grade: u32, post: u32,
}
@group(0) @binding(0) var<uniform> passValues: PostValues;
@group(0) @binding(1) var<storage> rows: array<vec4u>;
@group(1) @binding(5) var uTexture: texture_2d<f32>;
@group(1) @binding(6) var uDepth: texture_depth_2d;
@group(1) @binding(7) var uTextureSampler: sampler;
@group(1) @binding(8) var uWeights: texture_2d<f32>;
@group(1) @binding(18) var uWeightsSampler: sampler;
struct PassOut {
  @builtin(position) position: vec4f,
  @location(0) vUv: vec2f,
  @location(1) @interpolate(flat) flags: u32,
}
@vertex fn fullscreenVertex(@builtin(vertex_index) index: u32, @builtin(instance_index) flags: u32) -> PassOut {
  let uv = vec2f(f32((index << 1u) & 2u), f32(index & 2u));
  return PassOut(vec4f(uv * vec2f(2.0, -2.0) + vec2f(-1.0, 1.0), 0.0, 1.0), uv, flags);
}
`;

const lens = /* wgsl */ `
${DOF_WGSL}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return tkDepthOfField(in.position.xy, uTexture, uDepth, passValues.lens, passValues.clip);
}
`;

const tables = /* wgsl */ `
@group(2) @binding(0) var uArea: texture_2d<f32>;
@group(2) @binding(1) var uAreaSampler: sampler;
@group(2) @binding(2) var uSearch: texture_2d<f32>;
@group(2) @binding(3) var uSearchSampler: sampler;
`;

function reader(source: string): string {
  return /* wgsl */ `
fn tkRow(index: u32) -> vec4f { return bitcast<vec4f>(rows[index]); }
fn source(uv: vec2f) -> vec4f { return textureSampleLevel(uTexture, uTextureSampler, uv, 0.0); }
${spatialDisplayWGSL}
${source}
@fragment fn mainFragment(in: PassOut) -> @location(0) vec4f {
  return tkDisplay(read(in.vUv), in.vUv, passValues.grade, passValues.post, in.flags);
}
`;
}

export function preparePostPrograms(
  policy: SpatialAAPolicy,
  register: (name: keyof typeof postPrograms, source: string, data?: Uint8Array) => void,
) {
  register("dof", inputs + lens);
  register("prefilter", inputs + BLOOM_PREFILTER_WGSL);
  register("down", inputs + BLOOM_DOWN_WGSL);
  register("up", inputs + BLOOM_UP_WGSL);
  register("pixelate", inputs + reader(DISPLAY_READERS_WGSL.pixelate));
  register("aberration", inputs + reader(DISPLAY_READERS_WGSL.aberration));
  register("crt", inputs + reader(DISPLAY_READERS_WGSL.crt));
  register("display", inputs + reader("fn read(uv: vec2f) -> vec4f { return source(uv); }"));
  const { fxaa, smaa } = spatialAACapabilities(policy);
  if ((typeof ENGINE_FXAA === "undefined" || ENGINE_FXAA) && fxaa) {
    register("fxaa", `/* ${FXAA_NOTICE} */\n` + inputs + FXAA_WGSL);
  } else if (fxaa) throw new Error("[render-native] FXAA was excluded by this build");
  if ((typeof ENGINE_SMAA === "undefined" || ENGINE_SMAA) && smaa) {
    const area = atob(AREA);
    const search = atob(SEARCH);
    const bytes = new Uint8Array(area.length + search.length);
    for (let i = 0; i < area.length; i++) bytes[i] = area.charCodeAt(i);
    for (let i = 0; i < search.length; i++) bytes[area.length + i] = search.charCodeAt(i);
    register("edges", inputs + SMAA_EDGES_WGSL);
    register("weights", inputs + tables + SMAA_WEIGHTS_WGSL, bytes);
    register("blend", inputs + SMAA_BLEND_WGSL);
  } else if (smaa) throw new Error("[render-native] SMAA was excluded by this build");
}
