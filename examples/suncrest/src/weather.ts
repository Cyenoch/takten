import type { EntityId } from "@takten/ecs";
import { defineShader, PostShader, setUniforms, shaderHandle } from "@takten/render";
import { type Models, saturate } from "./models";

const atmosphereNoise = `float hash21(vec2 p) {
  vec3 p3 = fract(p.xyx * vec3(.1031,.1030,.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x+p3.y)*p3.z);
}
float noise(vec2 p) {
  vec2 i=floor(p), f=fract(p);
  f=f*f*(3.-2.*f);
  return mix(mix(hash21(i),hash21(i+vec2(1,0)),f.x),
             mix(hash21(i+vec2(0,1)),hash21(i+1.),f.x),f.y);
}
float windWisps(vec2 uv, float t) {
  vec2 p = vec2(uv.x * 5.5 - t * 1.45, uv.y * 16.0 + sin(uv.x * 4.0 + t * 0.6) * 0.6);
  float n1 = noise(p);
  float n2 = noise(p * 2.1 + vec2(t * 0.7, 3.7));
  return smoothstep(0.68, 0.96, n1 * 0.65 + n2 * 0.35);
}`;

const atmosphereNoiseWgsl = `fn hash21(p: vec2<f32>) -> f32 {
  var p3 = fract(p.xyx * vec3<f32>(0.1031, 0.1030, 0.0973));
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
fn noise(p: vec2<f32>) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2<f32>(1.0, 0.0)), u.x),
    mix(hash21(i + vec2<f32>(0.0, 1.0)), hash21(i + 1.0), u.x),
    u.y
  );
}
fn windWisps(uv: vec2<f32>, t: f32) -> f32 {
  let p = vec2<f32>(uv.x * 5.5 - t * 1.45, uv.y * 16.0 + sin(uv.x * 4.0 + t * 0.6) * 0.6);
  let n1 = noise(p);
  let n2 = noise(p * 2.1 + vec2<f32>(t * 0.7, 3.7));
  return smoothstep(0.68, 0.96, n1 * 0.65 + n2 * 0.35);
}`;

export const highlandAtmosphere = defineShader({
  name: "HighlandAtmosphere",
  uniforms: { uWeather: "vec3" },
  fragment: `
${atmosphereNoise}
vec4 effect(vec2 uv) {
  vec4 base = source(uv);
  vec3 rgb = base.rgb;
  float t = uWeather.x;
  float outside = uWeather.y;
  float wind = uWeather.z;
  vec2 centered = (uv - 0.5) * 2.0;
  float radius = length(centered * vec2(0.88, 1.0));
  float rim = smoothstep(0.58, 1.12, radius);
  float shimmer = noise(uv * vec2(6.0, 3.5) + vec2(t * 0.24, -t * 0.14));
  float wisps = windWisps(uv, t) * smoothstep(0.46, 1.05, radius);
  // Warm sunlit breeze shimmer & skydive wind streaks (zero snow, zero ice)
  vec3 sunDust = vec3(1.0, 0.93, 0.78);
  rgb = mix(rgb, sunDust, wisps * (0.045 + 0.11 * wind));
  float horizonBand = (1.0 - smoothstep(0.0, 0.42, abs(uv.y - 0.28))) * shimmer;
  rgb = mix(rgb, vec3(0.97, 0.89, 0.76), horizonBand * 0.025);
  // Apex-inspired electric plasma storm proximity rim when outside the ring
  float pulse = 0.75 + 0.25 * sin(t * 4.2 + shimmer * 3.14);
  vec3 stormEdge = mix(vec3(0.42, 0.24, 0.95), vec3(0.96, 0.32, 0.42), outside * 0.65);
  rgb = mix(rgb, stormEdge, outside * rim * (0.20 + 0.14 * shimmer) * pulse);
  return vec4(rgb, base.a);
}`,
  wgsl: `
${atmosphereNoiseWgsl}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let base = source(uv);
  var rgb = base.rgb;
  let t = uWeather.x;
  let outside = uWeather.y;
  let wind = uWeather.z;
  let centered = (uv - 0.5) * 2.0;
  let radius = length(centered * vec2<f32>(0.88, 1.0));
  let rim = smoothstep(0.58, 1.12, radius);
  let shimmer = noise(uv * vec2<f32>(6.0, 3.5) + vec2<f32>(t * 0.24, -t * 0.14));
  let wisps = windWisps(uv, t) * smoothstep(0.46, 1.05, radius);
  let sunDust = vec3<f32>(1.0, 0.93, 0.78);
  rgb = mix(rgb, sunDust, wisps * (0.045 + 0.11 * wind));
  let horizonBand = (1.0 - smoothstep(0.0, 0.42, abs(uv.y - 0.28))) * shimmer;
  rgb = mix(rgb, vec3<f32>(0.97, 0.89, 0.76), horizonBand * 0.025);
  let pulse = 0.75 + 0.25 * sin(t * 4.2 + shimmer * 3.14);
  let stormEdge = mix(vec3<f32>(0.42, 0.24, 0.95), vec3<f32>(0.96, 0.32, 0.42), outside * 0.65);
  rgb = mix(rgb, stormEdge, outside * rim * (0.20 + 0.14 * shimmer) * pulse);
  return vec4<f32>(rgb, base.a);
}`,
});

export function valleyWeather({ world, assets }: Models, camera: EntityId) {
  world.add(camera, PostShader, { shader: shaderHandle(assets, highlandAtmosphere) });
  return (step: number, outside: number, wind = 0) =>
    setUniforms(world, camera, PostShader, highlandAtmosphere, {
      uWeather: [step / 60, saturate(outside), saturate(wind)],
    });
}
