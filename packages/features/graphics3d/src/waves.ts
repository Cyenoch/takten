import type { ComponentSnapshot } from "@takten/ecs";
import { detCos, detSin, gerstnerWaves, type GerstnerWave } from "@takten/math";
import type { Water3D } from "./components";

type Spectrum = Pick<
  ComponentSnapshot<typeof Water3D.schema>,
  "amplitude" | "wavelength" | "direction" | "speed" | "steepness" | "octaves"
>;

const spread = [0, 0.71, -0.59, 1.29];

/** Compile the authored surface for sampleGerstner and the renderer. The shorter swells travel more slowly. */
export function waterWaves3D(settings: Spectrum) {
  const { direction, amplitude, wavelength, speed, steepness, octaves } = settings;
  if (!(Number.isInteger(octaves) && octaves >= 0 && octaves <= spread.length))
    throw new RangeError("Water3D.octaves must be between 0 and 4");
  if (!(wavelength >= 0.001 && Number.isFinite(wavelength)))
    throw new RangeError("Water3D.wavelength must be finite and at least 0.001 metres");
  if (!Number.isFinite(direction)) throw new RangeError("Water3D.direction must be finite");
  if (!Number.isFinite(speed)) throw new RangeError("Water3D.speed must be finite");
  if (!(amplitude >= 0 && Number.isFinite(amplitude)))
    throw new RangeError("Water3D.amplitude must be a finite nonnegative length");
  if (!(steepness >= 0 && steepness <= 1))
    throw new RangeError("Water3D.steepness must be in [0, 1]");
  const bands: GerstnerWave[] = [];
  const total = 2 * (1 - 1 / (1 << octaves));
  for (let i = 0; i < octaves && amplitude !== 0; i++) {
    const angle = (direction % (2 * Math.PI)) + spread[i]!;
    const scale = 1 / (1 << i);
    bands.push({
      dirX: detCos(angle),
      dirZ: detSin(angle),
      amplitude: amplitude * scale,
      wavelength: wavelength * scale,
      speed: speed * Math.sqrt(scale),
      steepness: (steepness * scale) / total,
    });
  }
  return gerstnerWaves(bands);
}
