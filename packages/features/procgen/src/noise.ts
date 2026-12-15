// The package has no types, and projects that import this source do not include the declaration by themselves.
// oxlint-disable-next-line typescript/triple-slash-reference
/// <reference path="./fastnoise-lite.d.ts" />
import FastNoiseLite from "fastnoise-lite";

import { check } from "./result";
import { subSeed } from "./seed";

/**
 * A value for every place, the same on every engine, bit for bit, whatever was asked for before. With `z` it is a slice
 * through 3D noise: let `z` grow with time and the noise moves.
 */
export type Noise = (x: number, y: number, z?: number) => number;

const TYPES = {
  simplex: "OpenSimplex2",
  simplexSmooth: "OpenSimplex2S",
  perlin: "Perlin",
  value: "Value",
  valueCubic: "ValueCubic",
  cellular: "Cellular",
} as const;
const FRACTALS = { fbm: "FBm", ridged: "Ridged", pingPong: "PingPong" } as const;
const METRICS = {
  euclidean: "Euclidean",
  euclideanSquared: "EuclideanSq",
  manhattan: "Manhattan",
  hybrid: "Hybrid",
} as const;
const CELLULAR = {
  cell: "CellValue",
  distance: "Distance",
  distance2: "Distance2",
  add: "Distance2Add",
  subtract: "Distance2Sub",
  multiply: "Distance2Mul",
  divide: "Distance2Div",
} as const;

export interface NoiseLayers {
  /** Layers of finer and weaker noise. Default 1. */
  readonly octaves?: number;
  /** Frequency of each layer relative to the one before. Default 2. */
  readonly lacunarity?: number;
  /** Strength of each layer relative to the one before. Default 0.5. */
  readonly gain?: number;
  /**
   * `ridged` turns the zero lines into sharp crests, for mountains and rivers; `pingPong` folds the noise into bands.
   * Default `fbm`, a plain sum.
   */
  readonly fractal?: keyof typeof FRACTALS;
  /** 0 to 1: how much weaker a layer is where the one before is low. Default 0. */
  readonly weightedStrength?: number;
  /** Folds of `pingPong`. Default 2. */
  readonly pingPongStrength?: number;
}

export interface NoiseOptions extends NoiseLayers {
  readonly seed: number;
  /**
   * `simplex` and `simplexSmooth`: hills without a visible grid. `perlin`: hills along a grid. `value` and `valueCubic`:
   * soft blocks. `cellular`: cells around scattered points. All go from -1 to 1, apart from `cellular`. Default
   * `simplex`.
   */
  readonly type?: keyof typeof TYPES;
  /** Features per unit. Default 0.05: one hill in about 20 cells. */
  readonly frequency?: number;
  readonly cellular?: {
    readonly metric?: keyof typeof METRICS;
    /**
     * `cell`: one value per cell, -1 to 1. The others are distances minus 1: `distance` to the closest point,
     * `distance2` to the second closest, and both combined. `subtract` is -1 at the borders of cells. Default
     * `distance`.
     */
    readonly value?: keyof typeof CELLULAR;
    /** How far points are from a regular grid, 0 to 1. Default 1. */
    readonly jitter?: number;
  };
  /** Moves every place by other noise first, so that shapes swirl. */
  readonly warp?: NoiseLayers & {
    /** Largest shift, in units. */
    readonly amplitude: number;
    /** Default: that of the noise. */
    readonly frequency?: number;
    readonly type?: Exclude<keyof typeof TYPES, "cellular">;
    /** Warps the warped place again, with shifts of its own each time. Default 1. */
    readonly rounds?: number;
  };
}

function source(options: Omit<NoiseOptions, "warp">): Noise {
  const { seed, type = "simplex", frequency = 0.05, octaves = 1, lacunarity = 2 } = options;
  const { gain = 0.5, fractal = "fbm", weightedStrength = 0, pingPongStrength = 2 } = options;
  const { metric = "euclidean", value = "distance", jitter = 1 } = options.cellular ?? {};
  check("octaves", octaves, 1, 16);
  check("frequency", frequency, 1e-9, 1e6, false);
  check("lacunarity", lacunarity, 1, 16, false);
  check("gain", gain, 0, 1, false);
  check("weightedStrength", weightedStrength, 0, 1, false);
  check("pingPongStrength", pingPongStrength, 0, 100, false);
  check("jitter", jitter, 0, 1, false);
  const noise = new FastNoiseLite(seed | 0);
  noise.SetNoiseType(TYPES[type]);
  noise.SetFrequency(frequency);
  if (octaves > 1 || fractal !== "fbm") noise.SetFractalType(FRACTALS[fractal]);
  noise.SetFractalOctaves(octaves);
  noise.SetFractalLacunarity(lacunarity);
  noise.SetFractalGain(gain);
  noise.SetFractalWeightedStrength(weightedStrength);
  noise.SetFractalPingPongStrength(pingPongStrength);
  noise.SetCellularDistanceFunction(METRICS[metric]);
  noise.SetCellularReturnType(CELLULAR[value]);
  noise.SetCellularJitter(jitter);
  return (x, y, z) => (z === undefined ? noise.GetNoise(x, y) : noise.GetNoise(x, y, z));
}

/** Makes a noise function. It has no state, so places can be asked for in any order. */
export function createNoise({ warp, ...options }: NoiseOptions): Noise {
  const plain = source(options);
  if (!warp) return plain;
  const { amplitude, rounds = 1, ...layers } = warp;
  check("warp.amplitude", amplitude, 0, 1e9, false);
  check("warp.rounds", rounds, 1, 8);
  const shifts = Array.from({ length: rounds }, (_, round) => {
    const axis = (name: string) =>
      source({
        frequency: options.frequency ?? 0.05,
        ...layers,
        seed: subSeed(options.seed, name, round),
      });
    return [axis("warpX"), axis("warpY")] as const;
  });
  return (x, y, z) => {
    let wx = x;
    let wy = y;
    for (const [shiftX, shiftY] of shifts) {
      const dx = amplitude * shiftX(wx, wy, z);
      wy += amplitude * shiftY(wx, wy, z);
      wx += dx;
    }
    return plain(wx, wy, z);
  };
}
