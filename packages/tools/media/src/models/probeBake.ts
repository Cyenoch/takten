import { encodeLightProbeData, lightProbeCount, probeRows } from "@takten/graphics3d";
import { detCos, detSin, type Vec3 } from "@takten/math";
import { Ray, SphericalHarmonics3, Vector3 } from "three";
import type { LightProbeSurface3D, ProbeColor } from "./probeSurfaces";
import { beyond, linearColor, ProbeScene } from "./probeScene";
import { visibility } from "./probeVisibility";

type Radiance = { readonly color?: ProbeColor; readonly intensity: number };
type Local = { readonly position: Readonly<Vec3>; readonly range?: number };
export type LightProbeEmitter3D = Radiance &
  (
    | { readonly kind: "sky" }
    | { readonly kind: "directional"; readonly direction: Readonly<Vec3> }
    | (Local & { readonly kind: "point" })
    | (Local & {
        readonly kind: "spot";
        readonly direction: Readonly<Vec3>;
        readonly angle: number;
        readonly penumbra?: number;
      })
  );

export interface LightProbeBake3D {
  readonly size: Readonly<Vec3>;
  readonly resolution: Readonly<Vec3>;
  readonly surfaces: readonly LightProbeSurface3D[];
  /** Stationary emitters only. Their directions point from the emitter to the scene. */
  readonly lights: readonly LightProbeEmitter3D[];
  /** World metres per volume-local unit. Point and spot ranges are always in metres. */
  readonly metersPerUnit?: number;
  /** Uniform solid-angle paths per probe, default 256. */
  readonly samples?: number;
}

function prepareLight(light: LightProbeEmitter3D, index: number) {
  const where = "light probe lights[" + index + "]";
  const intensity = Math.fround(light.intensity);
  if (!Number.isFinite(intensity) || light.intensity < 0)
    throw new Error(where + ".intensity: expected a nonnegative finite intensity");
  const color = linearColor(light.color ?? 0xffffff, where + ".color");
  const power = new Vector3(...color).multiplyScalar(intensity);
  if (light.kind === "sky") return { kind: light.kind, power };
  if (light.kind === "point" || light.kind === "spot") {
    const { x, y, z } = light.position;
    if (!Number.isFinite(x + y + z))
      throw new Error(where + ".position: expected a finite position");
    if (!Number.isFinite(Math.fround(light.range ?? 0)) || (light.range ?? 0) < 0)
      throw new Error(where + ".range: expected a finite nonnegative range");
    if (light.kind === "point") return { ...light, power, range: Math.fround(light.range ?? 0) };
  }
  const direction = new Vector3().copy(light.direction);
  if (!Number.isFinite(direction.lengthSq()) || !direction.lengthSq())
    throw new Error(where + ".direction: expected a finite nonzero direction");
  direction.normalize();
  if (light.kind === "directional") return { kind: light.kind, direction, power };
  const penumbra = light.penumbra ?? 0;
  const angle = Math.fround(light.angle);
  if (!(angle > 0 && angle < Math.PI / 2))
    throw new Error(where + ".angle: expected an outer half angle in (0, pi/2)");
  if (!(penumbra >= 0 && penumbra <= 1)) throw new Error(where + ".penumbra: expected a fraction");
  return {
    ...light,
    range: Math.fround(light.range ?? 0),
    direction,
    power,
    outer: detCos(angle),
    inner: detCos(angle * (1 - Math.fround(penumbra))),
  };
}
type Emitter = ReturnType<typeof prepareLight>;

// Integrate incident radiance against the three SH bands. Fold in the clamped-cosine
// convolution and evaluation constants once, leaving a polynomial in the receiver normal.
const convolution = [
  Math.PI * 0.282095,
  ((2 * Math.PI) / 3) * 0.488603,
  ((2 * Math.PI) / 3) * 0.488603,
  ((2 * Math.PI) / 3) * 0.488603,
  (Math.PI / 4) * 1.092548,
  (Math.PI / 4) * 1.092548,
  (Math.PI / 4) * 0.315392,
  (Math.PI / 4) * 1.092548,
  (Math.PI / 4) * 0.546274,
];

function sphere(samples: number) {
  const area = (4 * Math.PI) / samples;
  const step = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: samples }, (_, i) => {
    const y = 1 - (2 * i + 1) / samples;
    const r = Math.sqrt(1 - y * y);
    const direction = new Vector3(r * detCos(i * step), y, r * detSin(i * step));
    const basis: number[] = [];
    SphericalHarmonics3.getBasisAt(direction, basis);
    for (let k = 0; k < 9; k++) basis[k]! *= area * convolution[k]!;
    return { direction, basis };
  });
}

function center(out: Vector3, input: LightProbeBake3D, i: number) {
  const { resolution: n, size } = input;
  return out.set(
    (((i % n.x) + 0.5) / n.x - 0.5) * size.x,
    (((Math.floor(i / n.x) % n.y) + 0.5) / n.y - 0.5) * size.y,
    ((Math.floor(i / (n.x * n.y)) + 0.5) / n.z - 0.5) * size.z,
  );
}

// One compact sample contains a probe and direction index, double-precision ray distance,
// shading and geometric normals, diffuse reflectance / pi and emitted radiance.
const record = 16;
export interface ProbeCapture {
  readonly data: Float32Array;
  readonly hits: Float32Array;
}

function* captureSurfaces(
  input: LightProbeBake3D,
  count: number,
  scene: ProbeScene,
  paths: ReturnType<typeof sphere>,
): Generator<void, ProbeCapture> {
  const { resolution: n, size } = input;
  const cell = new Vector3(size.x / n.x, size.y / n.y, size.z / n.z);
  const data = new Float32Array(count * probeRows * 4);
  let hits = new Float32Array(Math.min(16384, count * paths.length) * record);
  let distances = new Float64Array(hits.buffer);
  const ray = new Ray();
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    if (i > 0 && i % 16 === 0) yield;
    center(ray.origin, input, i);
    if (!visibility(scene, ray, cell, data, i * probeRows * 4)) continue;
    for (let p = 0; p < paths.length; p++) {
      ray.direction.copy(paths[p]!.direction);
      let transmission = 1;
      let near = 0;
      while (transmission > 0) {
        const hit = scene.trace(ray, near, Infinity, "surface");
        if (!hit) break;
        const { distance } = hit.intersection;
        if (hit.opacity > 0) {
          if (cursor === hits.length) {
            if (cursor >= 4_194_304 * record)
              throw new Error(
                "light probe bake: more than 4,194,304 surface samples; split the volume",
              );
            const larger = new Float32Array(Math.min(hits.length * 2, 4_194_304 * record));
            larger.set(hits);
            hits = larger;
            distances = new Float64Array(hits.buffer);
          }
          hits[cursor] = i;
          hits[cursor + 1] = p;
          distances[cursor / 2 + 1] = distance;
          hit.capture(hits, cursor + 4, transmission * hit.opacity);
          cursor += record;
        }
        if (hit.blocks) break;
        transmission *= 1 - hit.opacity;
        near = beyond(distance);
      }
    }
  }
  return { data, hits: hits.subarray(0, cursor) };
}

function attenuation(light: Exclude<Emitter, { kind: "sky" }>, ray: Ray, metersPerUnit: number) {
  if (light.kind === "directional") {
    ray.direction.copy(light.direction).negate();
    return 1;
  }
  const distance = ray.direction.subVectors(light.position, ray.origin).length();
  const meters = distance * metersPerUnit;
  if (!distance || (light.range && meters >= light.range)) return 0;
  ray.direction.multiplyScalar(1 / distance);
  const window = light.range ? 1 - (meters / light.range) ** 4 : 1;
  let factor = (window * window) / Math.max(meters * meters, 0.01);
  if (light.kind === "spot") {
    const cosine = -ray.direction.dot(light.direction);
    if (cosine <= light.outer) return 0;
    if (cosine < light.inner) {
      const t = (cosine - light.outer) / (light.inner - light.outer);
      factor *= t * t * (3 - 2 * t);
    }
  }
  return factor;
}

// A uniform upper sky is sampled only at a hit surface, never added along escaping primary rays.
function skyResponse(scene: ProbeScene, ray: Ray, normal: Vector3, front: Vector3, index: number) {
  let sum = 0;
  for (let i = 0; i < 8; i++) {
    const y = (i + 0.5) / 8,
      radius = Math.sqrt(1 - y * y);
    const angle = (index * 0.754877666 + i * 0.381966011) * 2 * Math.PI;
    ray.direction.set(radius * detCos(angle), y, radius * detSin(angle));
    const cosine = normal.dot(ray.direction);
    if (cosine > 0 && front.dot(ray.direction) > 0)
      sum += cosine * scene.transmission(ray, Infinity);
  }
  return sum * ((2 * Math.PI) / 8);
}

function* integrate(
  input: LightProbeBake3D,
  scene: ProbeScene,
  paths: ReturnType<typeof sphere>,
  { data, hits }: ProbeCapture,
  lights: Emitter[],
) {
  const distances = new Float64Array(hits.buffer, hits.byteOffset, hits.length / 2);
  const shadow = new Ray();
  const normal = new Vector3(),
    front = new Vector3(),
    irradiance = new Vector3();
  const coefficients = new Float64Array(27);
  let previous = -1;
  for (let j = 0; j < hits.length; j += record) {
    if (j > 0 && j % (4096 * record) === 0) yield;
    const i = hits[j]!,
      p = hits[j + 1]!;
    if (i !== previous) {
      if (previous >= 0) data.set(coefficients, previous * probeRows * 4);
      previous = i;
      coefficients.fill(0);
    }
    const { direction, basis } = paths[p]!;
    center(shadow.origin, input, i).addScaledVector(direction, distances[j / 2 + 1]!);
    normal.fromArray(hits, j + 4);
    front.fromArray(hits, j + 7);
    irradiance.set(0, 0, 0);
    for (const light of lights) {
      if (light.kind === "sky") {
        irradiance.addScaledVector(light.power, skyResponse(scene, shadow, normal, front, p));
        continue;
      }
      let strength = attenuation(light, shadow, input.metersPerUnit ?? 1);
      if (!strength || front.dot(shadow.direction) <= 0) continue;
      strength *= normal.dot(shadow.direction);
      if (strength <= 0) continue;
      const far =
        light.kind === "directional" ? Infinity : shadow.origin.distanceTo(light.position) - 1e-6;
      irradiance.addScaledVector(light.power, strength * scene.transmission(shadow, far));
    }
    const r = irradiance.x * hits[j + 10]! + hits[j + 13]!;
    const g = irradiance.y * hits[j + 11]! + hits[j + 14]!;
    const b = irradiance.z * hits[j + 12]! + hits[j + 15]!;
    for (let k = 0; k < 9; k++) {
      coefficients[3 * k]! += r * basis[k]!;
      coefficients[3 * k + 1]! += g * basis[k]!;
      coefficients[3 * k + 2]! += b * basis[k]!;
    }
  }
  if (previous >= 0) data.set(coefficients, previous * probeRows * 4);
  return encodeLightProbeData({ size: input.size, resolution: input.resolution, data });
}

export function prepareLightProbeBake(recipe: LightProbeBake3D) {
  const count = lightProbeCount(recipe, "light probe bake");
  const scale = recipe.metersPerUnit ?? 1;
  if (!(scale > 0 && Number.isFinite(scale)))
    throw new Error("light probe bake: metersPerUnit must be positive and finite");
  // Place the rays on precisely the grid recoverable from the float32 header.
  const { x, y, z } = recipe.size;
  const input = { ...recipe, size: { x: Math.fround(x), y: Math.fround(y), z: Math.fround(z) } };
  const samples = input.samples ?? 256;
  if (!Number.isInteger(samples) || samples < 1 || samples > 4096)
    throw new Error("light probe bake: samples must be an integer in [1, 4096]");
  const lights = input.lights.map(prepareLight);
  const scene = new ProbeScene(input.surfaces);
  const paths = sphere(samples);
  return {
    capture: () => captureSurfaces(input, count, scene, paths),
    integrate: (capture: ProbeCapture) => integrate(input, scene, paths, capture, lights),
  };
}

/** Capture optical geometry, shade the visible surfaces and encode one indirect diffuse bounce. */
export function bakeLightProbeVolume(input: LightProbeBake3D): Uint8Array {
  function finish<T>(work: Generator<void, T>) {
    let step = work.next();
    while (!step.done) step = work.next();
    return step.value;
  }
  const bake = prepareLightProbeBake(input);
  return finish(bake.integrate(finish(bake.capture())));
}
