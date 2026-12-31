import type { EntityId, World } from "@takten/ecs";
import { sampleWeatherSurface3D, WeatherSurface3D } from "@takten/graphics3d";
import { Color, Vector4 } from "three";

/** Stable bindings shared by all materials in a view. Only a bound ground
 * field needs the 60 x 60 support table. */
export class ViewWeather {
  readonly levels = new Vector4();
  readonly shape = new Vector4();
  readonly color = new Color();
  private table?: Float32Array;

  sample(world: World, camera: EntityId, elapsed: number, registered: boolean) {
    const ground = sampleWeatherSurface3D(world, camera);
    const settings =
      registered && world.has(camera, WeatherSurface3D)
        ? world.get(camera, WeatherSurface3D)
        : undefined;
    if (settings) {
      const { wetness, snow, rainRipples, snowSlopeStart, snowSlopeEnd, puddleNoiseScale } =
        settings;
      for (const field of [
        "wetness",
        "snow",
        "rainRipples",
        "snowSlopeStart",
        "snowSlopeEnd",
      ] as const)
        if (!(settings[field] >= 0 && settings[field] <= 1))
          throw new Error(
            `[render-pixi] camera ${camera} WeatherSurface3D.${field} must be in [0, 1]`,
          );
      if (!(snowSlopeEnd > snowSlopeStart))
        throw new Error(
          `[render-pixi] camera ${camera} WeatherSurface3D.snowSlopeEnd must exceed snowSlopeStart`,
        );
      if (!(puddleNoiseScale > 0 && Number.isFinite(puddleNoiseScale)))
        throw new Error(
          `[render-pixi] camera ${camera} WeatherSurface3D.puddleNoiseScale must be positive and finite`,
        );
      if (!wetness && !snow) return;
      this.levels.set(wetness, snow, rainRipples, ground?.[7] ?? elapsed % 16);
      this.shape.set(snowSlopeStart, snowSlopeEnd, puddleNoiseScale, 1);
      this.color.setHex(settings.snowColor);
    } else if (ground) {
      if (!ground[4] && !ground[5]) return;
      this.levels.fromArray(ground, 4);
      this.shape.set(0.55, 0.8, 0.25, 0);
      this.color.setRGB(0.76, 0.84, 0.91);
    } else return;
    if (ground) {
      this.table ??= new Float32Array(ground.length);
      this.table.set(ground);
    }
    return {
      levels: this.levels,
      shape: this.shape,
      color: this.color,
      table: ground && this.table,
    };
  }
}

export type WeatherView = NonNullable<ReturnType<ViewWeather["sample"]>>;
export type WeatherReceiver = WeatherView & { mask: number };

/** Both material hooks consume the same linear albedo, roughness/metalness/snow
 * and world-space normal offset. A ground-only sample retains its finite footprint. */
export function weatherShader(language: "glsl" | "wgsl") {
  const gpu = language === "wgsl";
  const scalar = gpu ? "let" : "float";
  const variable = gpu ? "var" : "float";
  const number = gpu ? "f32" : "float";
  const vec2 = gpu ? "vec2f" : "vec2";
  const vec3 = gpu ? "vec3f" : "vec3";
  const vec4 = gpu ? "vec4f" : "vec4";
  const pair = gpu ? "let" : vec2;
  const quad = gpu ? "let" : vec4;
  const mat3 = gpu ? "mat3x3f" : "mat3";
  const header = gpu
    ? `fn tkWeather(point: vec3f, up: f32, base: vec3f, rough: f32, metal: f32,
         exposure: f32, levels: vec4f, shape: vec4f, cover: vec3f, grid: vec4f, cell: f32) -> mat3x3f {`
    : `precision highp float;
       mat3 tkWeather(vec3 point, float up, vec3 base, float rough, float metal,
         float exposure, vec4 levels, vec4 shape, vec3 cover, vec4 grid, float cell) {`;
  return `${header}
  ${variable} response = exposure;
  ${variable} depression = 0.0;
  ${variable} retained = 0.0;
  ${pair} drops = point.xz * 2.5;
  ${scalar} pixel = length(fwidth(drops));
  if (grid.z > 0.0) {
    ${pair} offset = (point.xz - grid.xy) * grid.z;
    ${pair} outside = abs(offset - ${vec2}(29.5));
    ${scalar} edge = 1.0 - smoothstep(27.0, 30.0, max(outside.x, outside.y));
    ${gpu ? "let data = u32" : "highp uint data = uint"}(abs(cell));
    ${scalar} height = (${number}(data >> 8u) - 32768.0) / 128.0 + grid.w;
    ${gpu ? "let" : "bool"} sheltered = cell < 0.0 && point.y + 0.005 < height;
    ${scalar} absorb = ${number}(data & 15u) / 15.0;
    ${scalar} relief = ${number}((data >> 4u) & 15u) / 15.0;
    depression = relief * (1.0 - smoothstep(0.01, 0.065, abs(point.y - height))) * edge;
    retained = depression * clamp((levels.x - 0.48 - 0.28 * absorb) / 0.24, 0.0, 1.0);
    if (shape.w == 0.0) {
      // A bound field on its own follows the same support-based response
      // as weatherSurfaceWGSL, including the cell-relative ripple phase.
      if (sheltered) { response = 0.0; }
      ${scalar} pond = retained * response * smoothstep(0.85, 0.98, up);
      ${scalar} wet = levels.x * edge * response * (1.0 - metal) * smoothstep(-0.5, 0.45, up);
      ${scalar} snow = levels.y * edge * response * smoothstep(shape.x, shape.y, up);
      ${variable} gloss = mix(mix(rough, min(rough, 0.26), wet), 0.065, pond);
      if (pond * levels.z > 0.0) {
        ${pair} center = floor(offset + 0.5);
        ${scalar} phase = fract(levels.w * 1.5 + dot(center + grid.xy * grid.z, ${vec2}(0.382, 0.718)));
        ${scalar} radius = length(offset - center);
        gloss += pond * levels.z * 0.27 * (1.0 - phase)
          * (1.0 - smoothstep(0.018, 0.095, abs(radius - phase * 0.42)));
      }
      return ${mat3}(mix(base * (1.0 - 0.3 * wet - 0.20 * pond), cover, snow),
        ${vec3}(mix(gloss, 0.84, snow), metal * (1.0 - snow), snow), ${vec3}(0.0));
    }
    if (sheltered) { response *= 1.0 - edge; }
  }

  // Rotate the domain between octaves to break up axis-aligned puddles.
  ${gpu ? "var" : "vec2"} p = point.xz * shape.z;
  ${variable} pool = 0.0;
  ${variable} amplitude = 0.64;
  for (${gpu ? "var" : "int"} octave = 0; octave < 3; octave++) {
    p = ${vec2}(0.8 * p.x - 0.6 * p.y, 0.6 * p.x + 0.8 * p.y);
    ${pair} local = fract(p);
    ${pair} blend = local * local * (3.0 - 2.0 * local);
    ${quad} seed = fract(dot(floor(p), ${vec2}(0.1031, 0.1699)) + ${vec4}(0.0, 0.1031, 0.1699, 0.273));
    ${quad} noise = fract(seed * (seed + 19.19) * 13.37);
    pool += amplitude * mix(mix(noise.x, noise.y, blend.x), mix(noise.z, noise.w, blend.x), blend.y);
    amplitude *= 0.4;
    p *= 2.37;
  }
  ${scalar} wet = levels.x * response * smoothstep(-0.5, 0.45, up);
  ${scalar} porous = (1.0 - metal) * clamp((rough - 0.2) / 0.8, 0.0, 1.0);
  ${scalar} fill = smoothstep(0.50, 0.97, levels.x) * smoothstep(0.24, 0.66, pool);
  ${scalar} pond = max(retained, fill) * response * smoothstep(0.85, 0.98, up);
  ${scalar} snow = levels.y * response * smoothstep(shape.x, shape.y, up)
    * min(1.0, 0.89 + pool * 0.15 + depression * 0.1);
  ${gpu ? "let" : "vec3"} soaked = mix(base, base * base * 0.55 + base * 0.15, wet * porous);
  ${scalar} film = mix(rough, min(rough, 0.26), wet * (1.0 - metal));
  ${scalar} gloss = mix(film, min(film, 0.15 - pool * 0.09), pond);
  ${gpu ? "var" : "vec3"} ripple = ${vec3}(0.0);
  if (pond * levels.z > 0.0 && pixel < 0.16) {
    // All four neighboring cells can send a ring across this sample. Choose
    // a new centre after each impulse and wrap exactly every 16 seconds.
    ${pair} origin = floor(drops - 0.5);
    ${quad} tileX = origin.x + ${vec4}(0.0, 1.0, 0.0, 1.0);
    ${quad} tileZ = origin.y + ${vec4}(0.0, 0.0, 1.0, 1.0);
    ${quad} hash = fract(tileX * 0.13787 + tileZ * 0.39113);
    ${quad} time = levels.w * 1.5 + fract(hash * (hash + 3.17) * 13.37);
    ${quad} phase = fract(time);
    ${quad} event = hash + fract(floor(time) / 24.0);
    ${quad} dx = drops.x - tileX - fract(event * (event + 5.23) * 7.17);
    ${quad} dz = drops.y - tileZ - fract(event * (event + 3.31) * 5.79);
    ${quad} radius = sqrt(dx * dx + dz * dz);
    ${quad} ring = (radius - phase * 0.36) / (0.035 + 0.25 * pixel);
    ${quad} slope = ring * (1.0 - smoothstep(${vec4}(0.0), ${vec4}(1.5), abs(ring)));
    ${quad} weight = slope * (1.0 - phase) * smoothstep(${vec4}(0.0), ${vec4}(0.12), phase)
      / max(radius, ${vec4}(0.001));
    ${scalar} strength = 0.58 * pond * levels.z * (1.0 - snow) * (1.0 - smoothstep(0.045, 0.16, pixel));
    ripple = ${vec3}(dot(dx, weight), 0.0, dot(dz, weight)) * strength;
  }
  return ${mat3}(mix(soaked, cover, snow),
    ${vec3}(mix(gloss, 0.65, snow), metal * (1.0 - snow), snow), ripple);
}`;
}
