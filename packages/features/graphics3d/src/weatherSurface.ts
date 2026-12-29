import { Camera3D } from "@takten/camera";
import type { EntityId, World } from "@takten/ecs";
import type { Vec3 } from "@takten/math";
import type { SpatialWeather3D, weatherGround3D } from "./weather";

export const weatherSurfaceSize = 60;
export const weatherSurfaceRows = 2 + (weatherSurfaceSize * weatherSurfaceSize) / 4;

type Ground = Pick<ReturnType<typeof weatherGround3D>, "revision" | "sample">;

// Each scalar is an exactly representable 24-bit integer. Its sign marks shelter,
// 16 bits give the height relative to the camera's slab and two nibbles describe
// available storage and porosity. A zero has no roof or ground.
function encode(sample: ReturnType<Ground["sample"]>, base: number) {
  const { roof, groundY, waterY, depression, porosity } = sample;
  const cover = waterY === undefined ? roof : Math.max(roof ?? -Infinity, waterY);
  const y = groundY ?? cover;
  if (y === undefined) return 0;
  const height = Math.min(65535, Math.max(1, 32768 + Math.round((y - base) * 128)));
  const storage = groundY === y ? Math.round(depression * 15) : 0;
  const value = height * 256 + storage * 16 + Math.round(porosity * 15);
  return cover === undefined ? value : -value;
}

interface Binding {
  release(): void;
  isCurrent(): boolean;
  sample?: Float32Array;
}

const cameras = new WeakMap<World, Map<EntityId, Binding>>();

/** Publish a camera's surface weather. Release on scene teardown and rebind on restore. */
export function bindWeatherSurface3D(world: World, camera: EntityId) {
  if (!world.has(camera, Camera3D))
    throw new Error("[graphics3D] weather requires Camera3D on entity " + camera);
  let views = cameras.get(world);
  if (!views) cameras.set(world, (views = new Map()));
  views.get(camera)?.release();
  const restore = world.restoreCount;
  const table = new Float32Array(weatherSurfaceRows * 4);
  const binding: Binding = {
    isCurrent: () => world.restoreCount === restore && views.get(camera) === binding,
    release() {
      if (views.get(camera) !== binding) return;
      views.delete(camera);
      detach();
    },
  };
  const detach = world.onRemove(Camera3D, (_, id) => {
    if (id === camera) binding.release();
  });
  views.set(camera, binding);
  const size = weatherSurfaceSize;
  let revision: Ground["revision"] | undefined;
  let step = 0,
    left = 0,
    top = 0;
  function update(
    weather: SpatialWeather3D,
    ground: Ground,
    center: Readonly<Vec3>,
    spacing = 0.5,
  ) {
    if (!binding.isCurrent())
      throw new Error("[graphics3D] stale weather binding on entity " + camera);
    if (!Number.isFinite(spacing) || spacing <= 0)
      throw new Error("[graphics3D] weather spacing must be positive and finite");
    const x = Math.round(center.x / spacing) - size / 2;
    const z = Math.round(center.z / spacing) - size / 2;
    const base = Math.round(center.y / 64) * 64;
    table[4] = weather.wetness;
    table[5] = weather.snowCover;
    table[6] = weather.rain;
    table[7] = weather.wind.time % 16;
    const dx = x - left;
    const dz = z - top;
    const reuse = revision === ground.revision && spacing === step && base === table[3];
    if (reuse && !dx && !dz) return;

    // Copy overlapping rows in the direction opposite to their travel. A pan
    // only requests exposed strips from the (potentially expensive) support map.
    const start = reuse ? Math.max(0, -dx) : size;
    const end = Math.min(size, size - dx);
    const sample = (i: number, j: number) => {
      const value = ground.sample((x + i) * spacing, (z + j) * spacing, spacing);
      table[8 + j * size + i] = encode(value, base);
    };
    for (let row = 0; row < size; row++) {
      const j = dz < 0 ? size - row - 1 : row;
      const oldRow = j + dz;
      if (oldRow < 0 || oldRow >= size || end <= start) {
        for (let i = 0; i < size; i++) sample(i, j);
        continue;
      }
      const from = 8 + oldRow * size + dx;
      table.copyWithin(8 + j * size + start, from + start, from + end);
      for (let i = 0; i < start; i++) sample(i, j);
      for (let i = end; i < size; i++) sample(i, j);
    }
    left = x;
    top = z;
    step = spacing;
    revision = ground.revision;
    table[0] = x * spacing;
    table[1] = z * spacing;
    table[2] = 1 / spacing;
    table[3] = base;
    binding.sample = table;
  }
  return { isCurrent: binding.isCurrent, release: binding.release, update };
}

/** Renderer input. The table remains owned by the selected camera. */
export function sampleWeatherSurface3D(world: World, camera: EntityId) {
  const binding = cameras.get(world)?.get(camera);
  return binding?.isCurrent() ? binding.sample : undefined;
}

/** Shared PBR response: albedo scale, roughness, metalness and snow. */
export const weatherSurfaceWGSL = /* wgsl */ `
fn tkWeather(point: vec3f, up: f32, rough: f32, metal: f32, grid: vec4f, weather: vec4f, cell: f32) -> vec4f {
  let data = u32(abs(cell));
  let height = (f32(data >> 8u) - 32768.0) / 128.0 + grid.w;
  let offset = (point.xz - grid.xy) * grid.z;
  let outside = abs(offset - vec2f(29.5));
  let edge = 1.0 - smoothstep(27.0, 30.0, max(outside.x, outside.y));
  if (edge <= 0.0 || (cell < 0.0 && point.y + 0.005 < height)) { return vec4f(1.0, rough, metal, 0.0); }
  let porosity = f32(data & 15u) / 15.0;
  let relief = f32((data >> 4u) & 15u) / 15.0;
  let low = relief * (1.0 - smoothstep(0.01, 0.065, abs(point.y - height)));
  let excess = saturate((weather.x - 0.48 - 0.28 * porosity) / 0.24);
  let pond = low * excess * smoothstep(0.85, 0.98, up) * edge;
  let wet = weather.x * edge * (1.0 - metal) * smoothstep(-0.5, 0.45, up);
  let snow = weather.y * edge * smoothstep(0.55, 0.8, up);
  let film = mix(rough, min(rough, 0.26), wet);
  var gloss = mix(film, 0.065, pond);
  if (pond * weather.z > 0.0) {
    let center = floor(offset + 0.5);
    let phase = fract(weather.w * 1.5 + dot(center + grid.xy * grid.z, vec2f(0.382, 0.718)));
    let radius = length(offset - center);
    gloss += pond * weather.z * 0.27 * (1.0 - phase) * (1.0 - smoothstep(0.018, 0.095, abs(radius - phase * 0.42)));
  }
  return vec4f(1.0 - 0.3 * wet - 0.20 * pond, mix(gloss, 0.84, snow), metal * (1.0 - snow), snow);
}
`;
