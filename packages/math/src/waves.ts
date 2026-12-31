import { detCos, detHypot, detSin } from "./detMath";

/** Wavelength and amplitude in metres, travel speed in metres per second. */
export interface GerstnerWave {
  readonly dirX: number;
  readonly dirZ: number;
  readonly amplitude: number;
  readonly wavelength: number;
  readonly steepness: number;
  readonly speed: number;
}

/** The horizontal orbit is the wave vector (kx, kz) times orbit times cos(phase). */
export interface GerstnerBand {
  readonly kx: number;
  readonly kz: number;
  readonly amplitude: number;
  readonly orbit: number;
  readonly frequency: number;
}

const turn = 2 * Math.PI;

/** Compile once when settings change. A total steepness below one keeps the XZ Jacobian positive. */
export function gerstnerWaves(waves: readonly GerstnerWave[]): readonly GerstnerBand[] {
  if (waves.length > 4) throw new RangeError("Gerstner waves support at most 4 directions");
  let steepness = 0;
  for (const [index, wave] of waves.entries()) {
    const length = detHypot(wave.dirX, wave.dirZ);
    if (!(length > 0 && Number.isFinite(length)))
      throw new RangeError("Gerstner wave " + index + " needs a finite, nonzero direction");
    if (!(wave.wavelength > 0 && Number.isFinite(wave.wavelength)))
      throw new RangeError("Gerstner wave " + index + " needs a finite positive wavelength");
    if (!(
      wave.amplitude >= 0 &&
      wave.steepness >= 0 &&
      Number.isFinite(wave.amplitude + wave.steepness) &&
      Number.isFinite(wave.speed)
    ))
      throw new RangeError("Gerstner wave " + index + " has invalid amplitude, steepness or speed");
    if (wave.amplitude) steepness += wave.steepness;
  }
  const scale = steepness > 0.9 ? 0.9 / steepness : 1;
  return waves.map(({ dirX, dirZ, amplitude, wavelength, steepness, speed }) => {
    const k = turn / wavelength;
    const weight = k / detHypot(dirX, dirZ);
    return {
      kx: Math.fround(dirX * weight),
      kz: Math.fround(dirZ * weight),
      amplitude: Math.fround(amplitude),
      orbit: amplitude ? Math.fround((steepness * scale) / (k * k)) : 0,
      frequency: speed * k,
    };
  });
}

/** Keep long game clocks out of the float32 phase addition in the vertex shader. */
export function gerstnerPhase(wave: GerstnerBand, seconds: number) {
  return Math.fround((-wave.frequency * seconds) % turn);
}

/** Evaluate a vertex at its undisplaced world XZ and elapsed simulation seconds. Y is relative to the still surface. */
export function sampleGerstner(
  waves: readonly GerstnerBand[],
  x: number,
  z: number,
  seconds: number,
) {
  let px = x;
  let py = 0;
  let pz = z;
  // The off-diagonal entries of the horizontal displacement gradient are equal.
  let xx = 1;
  let xz = 0;
  let zz = 1;
  let yx = 0;
  let yz = 0;
  for (const wave of waves) {
    const { kx, kz, amplitude, orbit } = wave;
    const phase = kx * x + kz * z + gerstnerPhase(wave, seconds);
    const sine = detSin(phase);
    const cosine = detCos(phase);
    px += kx * orbit * cosine;
    py += amplitude * sine;
    pz += kz * orbit * cosine;
    xx -= kx * kx * orbit * sine;
    xz -= kx * kz * orbit * sine;
    zz -= kz * kz * orbit * sine;
    yx += kx * amplitude * cosine;
    yz += kz * amplitude * cosine;
  }
  // Cross dP/dz with dP/dx so flat water points up.
  const nx = yz * xz - zz * yx;
  const ny = zz * xx - xz * xz;
  const nz = xz * yx - yz * xx;
  const length = Math.sqrt(nx * nx + ny * ny + nz * nz);
  return { x: px, y: py, z: pz, normalX: nx / length, normalY: ny / length, normalZ: nz / length };
}
