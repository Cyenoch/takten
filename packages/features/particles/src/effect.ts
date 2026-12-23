import { DataReader, parseTexturePath } from "@takten/assets";
import { parseColor, WHITE } from "@takten/math";
import { BlendMode } from "@takten/render";
import {
  readCurve,
  readGradient,
  sampleCurve,
  sampleGradient,
  type ColorStop,
  type Curve,
  type Gradient,
} from "@takten/tween";

import type { ParticlePriority } from "./budget";
import { noNames } from "./namedCurves";
import type { ParticleLift } from "./playEffect";

/**
 * A fixed number, a random one for each particle from [min, max], or either with a curve: a factor over the
 * particle's life.
 */
export type ParticleValue =
  | number
  | readonly [min: number, max: number]
  | { readonly min: number; readonly max?: number; readonly curve?: Curve | CurveFile };

/** A shared ".curve.json" file, in effect files only. */
export type CurveFile = `${string}.curve.json`;
/** A shared ".gradient.json" file, in effect files only. */
export type GradientFile = `${string}.gradient.json`;

/** Gives the curves and gradients an effect names by file; `r` reads the path. */
export interface NamedCurves {
  curve(r: DataReader): Curve;
  gradient(r: DataReader): Gradient;
}

/** Where particles start. `outward` in the effect aims them away from the shape. */
export type EmissionShape =
  | { readonly kind: "point" }
  /** `inner` is the radius that stays empty; as large as `radius`, only the ring is left. */
  | { readonly kind: "circle"; readonly radius: number; readonly inner?: number }
  | {
      readonly kind: "rect";
      readonly width: number;
      readonly height: number;
      readonly edge?: boolean;
    }
  /** x0, y0, x1, y1, ... Every part of the line is equally likely. */
  | { readonly kind: "line"; readonly points: readonly number[]; readonly closed?: boolean }
  /** One of these points, x0, y0, x1, y1, ...; `normals` are the outward directions there, in the same order. */
  | {
      readonly kind: "points";
      readonly points: readonly number[];
      readonly normals?: readonly number[];
    };

export interface ParticleBurst {
  /** Seconds after the start of a cycle. */
  readonly at: number;
  readonly count: number;
  /** Repeats `times` in all, `every` seconds. */
  readonly times?: number;
  readonly every?: number;
}

/** A straight wall in the emitter's units: through (x, y), solid on the side `normal` points away from. */
export interface ParticlePlane {
  readonly x: number;
  readonly y: number;
  readonly normal: readonly [x: number, y: number];
}

/** Pulls particles towards (x, y), in the emitter's units. */
export interface ParticleAttractor {
  readonly x: number;
  readonly y: number;
  /** Acceleration next to it, less further away. Negative pushes away. */
  readonly strength: number;
  /** From here on it does nothing. */
  readonly radius: number;
}

/** Content of a "particle" file. World units, seconds, radians; y points down. */
export interface ParticleEffectDef {
  /** Most particles alive at once; more are not emitted. */
  readonly max: number;
  readonly lifetime: ParticleValue;

  /** Particles per second. Default: as many as keep `max` alive, or 0 with `bursts`. */
  readonly rate?: number;
  readonly bursts?: readonly ParticleBurst[];
  /** Seconds of one emission cycle. Default 1. */
  readonly duration?: number;
  /** Default true. */
  readonly loop?: boolean;
  /** Starts as if it had been running for this many seconds. */
  readonly prewarm?: number;
  /** Moves the particles this many times per second only, for a hand-animated look. Default: every frame. */
  readonly fps?: number;
  /** What gives way when the particle budget is full. Default `secondary`. */
  readonly priority?: ParticlePriority;
  /** Ballistic height above the ground in presentation playback. */
  readonly lift?: Omit<ParticleLift, "onGroundContact">;
  /** Ground-plane Y launch velocity multiplier in presentation playback. Defaults to 1. */
  readonly velocityScaleY?: number;
  /** Draw order within the layer in presentation playback. Defaults to 0. */
  readonly zIndex?: number;

  /** `world` (default): particles stay where they were left. `local`: they move with the emitter. */
  readonly space?: "world" | "local";
  readonly shape?: EmissionShape;
  /** Default 0, to the right. With `outward` it turns away from the outward direction. */
  readonly direction?: number;
  /**
   * Half-angle in radians (largest angular deviation to either side of `direction`).
   * For example, `0` emits along a line, `Math.PI / 2` emits across a 180° semicircle, and `Math.PI` emits in all
   * directions (360°). Default 0.
   */
  readonly spread?: number;
  readonly outward?: boolean;

  readonly speed?: ParticleValue;
  /** Share of the emitter's own velocity that particles start with, in `world` space. */
  readonly inheritVelocity?: number;
  readonly gravity?: readonly [x: number, y: number];
  /** Acceleration along the way it moves, away from the emitter, and at a right angle to that. */
  readonly acceleration?: ParticleValue;
  readonly radial?: ParticleValue;
  readonly tangential?: ParticleValue;
  /** Speed lost per second in linear mode, or the decay constant (1/s) in exponential mode. */
  readonly damping?: ParticleValue;
  /** Default `linear`. `exponential` slows in proportion to the current velocity. */
  readonly dampingMode?: "linear" | "exponential";
  /** Turns around the emitter per second. */
  readonly orbit?: ParticleValue;
  /** Carries particles around whirls, like smoke in the wind. It does not change their own velocity. */
  readonly turbulence?: {
    /** Speed it adds at most. */
    readonly strength: ParticleValue;
    /** Distance between two whirls, in the particles' units. Default 100. */
    readonly size?: number;
    /** Units per second the whirls themselves move, so that not every particle takes the same way. */
    readonly drift?: readonly [x: number, y: number];
  };
  readonly attractors?: readonly ParticleAttractor[];
  readonly collision?: {
    readonly planes?: readonly ParticlePlane[];
    /**
     * Also the walls of the world, in `world` space only: `SimParticles` hit the colliders of `physics2dPlugin`,
     * the presentation hits what `particlesPlugin({ walls })` gives, e.g. tiles. Never changes the simulation.
     */
    readonly walls?: boolean;
    /** Only walls whose collision layer shares a bit with this. Default: all. */
    readonly layers?: number;
    /** Share of the speed kept when bouncing. Default 0.5. */
    readonly bounce?: number;
    /** Share of the speed along the wall lost by a hit. Default 0. */
    readonly friction?: number;
    /** Ends the particle instead. */
    readonly kill?: boolean;
  };

  readonly rotation?: ParticleValue;
  /** Radians per second. */
  readonly spin?: ParticleValue;
  /** Turned the way it moves; `rotation` is added. */
  readonly faceVelocity?: boolean;
  /** Extra length along velocity per unit of speed. Aligns the particle with its velocity when moving. */
  readonly velocityStretch?: number;
  readonly scale?: ParticleValue;
  /** Factors on `scale` along the particle's own axes, e.g. to stretch it. */
  readonly scaleX?: ParticleValue;
  readonly scaleY?: ParticleValue;
  readonly alpha?: ParticleValue;
  /** Over the particle's life. */
  readonly color?: readonly ColorStop[] | GradientFile;
  /** Each particle picks one random colour from this, multiplied with `color`. */
  readonly startColor?: readonly ColorStop[] | GradientFile;
  /** Turns of the colour wheel added, e.g. [-0.1, 0.1]. */
  readonly hue?: ParticleValue;

  /** Frames of one image or sheet (`regionPath`). None draws white squares of one unit. */
  readonly textures?: readonly string[];
  /** A renderer texture handle for an inline effect. Mutually exclusive with `textures`. */
  readonly textureHandle?: number;
  /** Ink drawn around the texture silhouette. Width in particle units. */
  readonly outline?: { readonly width: number; readonly color: string };
  /** How frames play: `life` spreads them over the life, `random` keeps one, a number is frames per second. */
  readonly frames?: "life" | "random" | number;
  readonly blend?: "normal" | "add" | "multiply" | "screen";

  /** A ribbon behind every particle, which runs out after the particle has ended. Not in `SimParticles`. */
  readonly trail?: {
    /** How far back it reaches. */
    readonly seconds: number;
    /** At the particle, in world units. */
    readonly width: number;
    /** Factor for the width from the particle (0) to the end (1). Default: it narrows to nothing. */
    readonly widthCurve?: Curve | CurveFile;
    /** From the particle (0) to the end (1), multiplied with the particle's colour. */
    readonly color?: readonly ColorStop[] | GradientFile;
    /** Points it bends at. Default 8. */
    readonly points?: number;
  };

  /** Emits from a second effect wherever a particle ends. Not in `SimParticles`. */
  readonly onDeath?: {
    /** A file, or the effect itself. */
    readonly effect: string | ParticleEffectDef;
    readonly count: number;
    readonly inheritVelocity?: number;
  };
}

const PRIORITIES = ["impact", "secondary", "ambient"] as const;

/** Entries in the tables curves are turned into, plus one so that the end can be read as well. */
const STEPS = 64;

/** A `ParticleValue` ready for use: `(min + random * span) * curve(life)`. */
export interface Param {
  readonly min: number;
  readonly span: number;
  readonly table: Float32Array | undefined;
}

type Compiled<K extends keyof ParticleEffectDef> = { readonly [P in K]-?: Param };

type ParamName =
  | "lifetime"
  | "speed"
  | "acceleration"
  | "radial"
  | "tangential"
  | "damping"
  | "orbit"
  | "rotation"
  | "spin"
  | "scale"
  | "scaleX"
  | "scaleY"
  | "alpha"
  | "hue";

/** A trail ready for use; the tables go from the particle to the end. */
export interface ParticleTrail {
  readonly seconds: number;
  readonly width: number;
  readonly points: number;
  readonly widths: Float32Array;
  readonly colors: Uint32Array;
}

export interface ParticleEffect extends Compiled<ParamName> {
  readonly max: number;
  readonly rate: number;
  readonly bursts: readonly Required<ParticleBurst>[];
  readonly duration: number;
  readonly loop: boolean;
  readonly prewarm: number;
  /** 0 is every frame. */
  readonly fps: number;
  readonly priority: ParticlePriority;
  readonly lift: ParticleEffectDef["lift"];
  readonly velocityScaleY: number;
  readonly zIndex: number;
  readonly local: boolean;
  readonly shape: EmissionShape;
  /** For a line: length from its start to the end of each piece. */
  readonly lineLengths: readonly number[];
  readonly direction: number;
  readonly spread: number;
  readonly outward: boolean;
  readonly inheritVelocity: number;
  readonly gravityX: number;
  readonly gravityY: number;
  readonly dampingMode: NonNullable<ParticleEffectDef["dampingMode"]>;
  readonly turbulence:
    | {
        readonly strength: Param;
        readonly size: number;
        readonly driftX: number;
        readonly driftY: number;
      }
    | undefined;
  readonly attractors: readonly ParticleAttractor[];
  readonly planes: readonly ParticlePlane[];
  readonly walls: boolean;
  /** Undefined: all. */
  readonly layers: number | undefined;
  readonly bounce: number;
  readonly friction: number;
  readonly kill: boolean;
  readonly faceVelocity: boolean;
  readonly velocityStretch: number;
  /** 0xRRGGBBAA over the life, and to pick from. */
  readonly color: Uint32Array | undefined;
  readonly startColor: Uint32Array | undefined;
  readonly textures: readonly string[];
  readonly textureHandle: number | undefined;
  readonly outline: { readonly width: number; readonly color: number } | undefined;
  readonly frames: "life" | "random" | number;
  /** A `BlendMode`. */
  readonly blend: number;
  readonly trail: ParticleTrail | undefined;
  readonly onDeath:
    | {
        readonly effect: string | ParticleEffectDef;
        readonly count: number;
        readonly inheritVelocity: number;
      }
    | undefined;
}

/** First authored placement field that needs a compatible presentation playback path. */
export function authoredPlacement(effect: ParticleEffect): string | undefined {
  if (effect.lift) return "lift";
  if (effect.velocityScaleY !== 1) return "velocityScaleY";
  if (effect.zIndex !== 0) return "zIndex";
  return undefined;
}

/** Value of a table at `t` in 0..1. */
export function readTable(table: Float32Array, t: number): number {
  const at = t * STEPS;
  const i = Math.min(STEPS - 1, Math.floor(at));
  const from = table[i] as number;
  return from + ((table[i + 1] as number) - from) * (at - i);
}

/** Colour of a table at `t` in 0..1. Neighbours are close enough not to mix them. */
export const readColors = (table: Uint32Array, t: number): number =>
  table[Math.floor(t * STEPS + 0.5)] as number;

const BLENDS = {
  normal: BlendMode.Normal,
  add: BlendMode.Add,
  multiply: BlendMode.Multiply,
  screen: BlendMode.Screen,
} as const;

const curveIn = (r: DataReader, named: NamedCurves): Curve =>
  typeof r.value === "string" ? named.curve(r) : readCurve(r);

const gradientIn = (r: DataReader, named: NamedCurves): Gradient =>
  typeof r.value === "string" ? named.gradient(r) : readGradient(r);

function readParam(r: DataReader, least: number, named: NamedCurves): Param {
  const { value } = r;
  if (typeof value === "number") return { min: r.number(least), span: 0, table: undefined };
  if (Array.isArray(value)) {
    const range = r.list().map((v) => v.number(least));
    if (range.length !== 2) r.fail("expected [min, max]");
    const [min, max] = range as [number, number];
    if (max < min) r.fail(`expected [min, max] with min <= max, got [${min}, ${max}]`);
    return { min, span: max - min, table: undefined };
  }
  r.only("min", "max", "curve");
  const min = r.at("min").number(least);
  const max = r.optional("max", (m) => m.number(least), min);
  if (max < min) r.at("max").fail(`expected max >= min (${min}), got ${max}`);
  const curve = r.optional("curve", (c) => curveIn(c, named), undefined);
  return { min, span: max - min, table: curve && curveTable(curve) };
}

const curveTable = (curve: Parameters<typeof sampleCurve>[0]): Float32Array =>
  Float32Array.from({ length: STEPS + 1 }, (_, i) => sampleCurve(curve, i / STEPS));

function readColorTable(r: DataReader, named: NamedCurves): Uint32Array {
  const gradient = gradientIn(r, named);
  return Uint32Array.from({ length: STEPS + 1 }, (_, i) => sampleGradient(gradient, i / STEPS));
}

function readTrail(r: DataReader, named: NamedCurves): ParticleTrail {
  r.only("seconds", "width", "widthCurve", "color", "points");
  const curve = r.optional("widthCurve", (c) => curveIn(c, named), undefined);
  return {
    seconds: r.at("seconds").number(0.001),
    width: r.at("width").number(0),
    points: r.optional("points", (v) => v.integer(1, 64), 8),
    widths: curve
      ? curveTable(curve)
      : Float32Array.from({ length: STEPS + 1 }, (_, i) => 1 - i / STEPS),
    colors: r.optional(
      "color",
      (c) => readColorTable(c, named),
      new Uint32Array(STEPS + 1).fill(WHITE),
    ),
  };
}

/** x0, y0, x1, y1, ... */
function readPairs(r: DataReader, least: number): number[] {
  const numbers = r.list().map((v) => v.number());
  if (numbers.length < 2 * least || numbers.length % 2 !== 0) {
    r.fail(`expected at least ${least} x, y pair${least === 1 ? "" : "s"}`);
  }
  return numbers;
}

function readShape(r: DataReader): EmissionShape {
  const kind = r.at("kind").oneOf(["point", "circle", "rect", "line", "points"]);
  switch (kind) {
    case "point":
      r.only("kind");
      return { kind };
    case "circle": {
      r.only("kind", "radius", "inner");
      const radius = r.at("radius").number(0);
      return { kind, radius, inner: r.optional("inner", (v) => v.number(0, radius), 0) };
    }
    case "rect": {
      r.only("kind", "width", "height", "edge");
      const width = r.at("width").number(0);
      const height = r.at("height").number(0);
      if (width + height === 0) r.fail("a rect without a size; use a point");
      return { kind, width, height, edge: r.optional("edge", (v) => v.boolean(), false) };
    }
    case "line": {
      r.only("kind", "points", "closed");
      const points = readPairs(r.at("points"), 2);
      const closed = r.optional("closed", (v) => v.boolean(), false);
      return { kind, points: closed ? [...points, ...points.slice(0, 2)] : points, closed };
    }
    case "points": {
      r.only("kind", "points", "normals");
      const points = readPairs(r.at("points"), 1);
      const normals = r.optional("normals", (v) => readPairs(v, 1), points);
      if (normals.length !== points.length) r.at("normals").fail("expected one for every point");
      return { kind, points, normals: normals.flatMap((_, i) => unit(normals, i)) };
    }
  }
}

/** The direction at number `i` of x, y pairs, for even `i`. */
function unit(pairs: readonly number[], i: number): number[] {
  if (i % 2 !== 0) return [];
  const [x, y] = [pairs[i] as number, pairs[i + 1] as number];
  const length = Math.sqrt(x * x + y * y);
  return length > 0 ? [x / length, y / length] : [1, 0];
}

function lineLengths(shape: EmissionShape): number[] {
  if (shape.kind !== "line") return [];
  const { points } = shape;
  const out: number[] = [];
  let total = 0;
  for (let i = 2; i < points.length; i += 2) {
    const dx = (points[i] as number) - (points[i - 2] as number);
    const dy = (points[i + 1] as number) - (points[i - 1] as number);
    total += Math.sqrt(dx * dx + dy * dy);
    out.push(total);
  }
  return out;
}

function readPlane(r: DataReader): ParticlePlane {
  r.only("x", "y", "normal");
  const normal = r
    .at("normal")
    .list()
    .map((v) => v.number());
  const [nx, ny] = normal as [number, number];
  const length = Math.sqrt(nx * nx + ny * ny);
  if (normal.length !== 2 || length === 0) r.at("normal").fail("expected [x, y], not both 0");
  return { x: r.at("x").number(), y: r.at("y").number(), normal: [nx / length, ny / length] };
}

function readAttractor(r: DataReader): ParticleAttractor {
  r.only("x", "y", "strength", "radius");
  return {
    x: r.at("x").number(),
    y: r.at("y").number(),
    strength: r.at("strength").number(),
    radius: r.at("radius").number(0.001),
  };
}

function readPair(r: DataReader): [number, number] {
  const pair = r.list().map((v) => v.number());
  if (pair.length !== 2) r.fail("expected [x, y]");
  return pair as [number, number];
}

export function checkLift(
  { speed, gravity, bounce = 0 }: ParticleLift,
  fail: (field: "speed" | "gravity" | "bounce", message: string) => never,
): void {
  const min = typeof speed === "number" ? speed : speed[0];
  const max = typeof speed === "number" ? speed : speed[1];
  if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max < min) {
    fail("speed", "must be positive, finite and ordered");
  }
  if (
    !Number.isFinite(gravity) ||
    gravity <= 0 ||
    Math.fround((2 * min) / gravity) === 0 ||
    !Number.isFinite(Math.fround((2 * max) / gravity))
  ) {
    fail("gravity", "must be positive and yield a finite flight time");
  }
  if (!Number.isFinite(bounce) || bounce < 0 || bounce > 1) {
    fail("bounce", "must be between 0 and 1");
  }
}

function readLift(r: DataReader): NonNullable<ParticleEffectDef["lift"]> {
  r.only("speed", "gravity", "bounce");
  const speed = r.at("speed");
  const lift = {
    speed: Array.isArray(speed.value) ? readPair(speed) : speed.number(),
    gravity: r.at("gravity").number(),
    bounce: r.optional("bounce", (v) => v.number(), 0),
  };
  checkLift(lift, (field, message) => r.at(field).fail(message));
  return lift;
}

function readTurbulence(r: DataReader, named: NamedCurves): ParticleEffect["turbulence"] {
  r.only("strength", "size", "drift");
  const [driftX, driftY] = r.optional("drift", readPair, [0, 0]);
  return {
    strength: readParam(r.at("strength"), -Infinity, named),
    size: r.optional("size", (v) => v.number(0.001), 100),
    driftX,
    driftY,
  };
}

function readBurst(r: DataReader): Required<ParticleBurst> {
  r.only("at", "count", "times", "every");
  const times = r.optional("times", (v) => v.integer(1), 1);
  const every = r.has("every") ? r.at("every").number(0) : times > 1 ? r.at("every").number(0) : 0;
  return {
    at: r.at("at").number(0),
    count: r.at("count").integer(1),
    times,
    every: times > 1 ? every : 0,
  };
}

const FIELDS: readonly (keyof ParticleEffectDef)[] = [
  "max",
  "lifetime",
  "rate",
  "bursts",
  "duration",
  "loop",
  "prewarm",
  "fps",
  "priority",
  "lift",
  "velocityScaleY",
  "zIndex",
  "space",
  "shape",
  "direction",
  "spread",
  "outward",
  "speed",
  "inheritVelocity",
  "gravity",
  "acceleration",
  "radial",
  "tangential",
  "damping",
  "dampingMode",
  "orbit",
  "turbulence",
  "attractors",
  "collision",
  "rotation",
  "spin",
  "faceVelocity",
  "velocityStretch",
  "scale",
  "scaleX",
  "scaleY",
  "alpha",
  "color",
  "startColor",
  "hue",
  "textures",
  "textureHandle",
  "outline",
  "frames",
  "blend",
  "trail",
  "onDeath",
];

/** The type of the `effect` object in `onDeath` is checked here too, so a nested mistake shows at once. */
/** `named` gives the curve and gradient files the effect names. */
export function readEffect(
  r: DataReader,
  named: NamedCurves,
  inline = false,
  seen: Set<object> = new Set(),
): ParticleEffect {
  r.only(...FIELDS);
  const current = r.value as object;
  seen.add(current);
  try {
    if (r.has("textureHandle")) {
      if (!inline)
        r.at("textureHandle").fail("runtime texture handles are only available in inline effects");
      if (r.has("textures")) r.at("textureHandle").fail("cannot be combined with textures");
    }
    const number = (key: keyof ParticleEffectDef, fallback: number, min = -Infinity) =>
      r.optional(key, (v) => v.number(min), fallback);
    const flag = (key: keyof ParticleEffectDef, fallback: boolean) =>
      r.optional(key, (v) => v.boolean(), fallback);
    const param = (key: ParamName, fallback: number, least = -Infinity): Param =>
      r.optional(key, (v) => readParam(v, least, named), {
        min: fallback,
        span: 0,
        table: undefined,
      });

    const max = r.at("max").integer(1, 16384);
    const lifetime = readParam(r.at("lifetime"), 0.001, named);
    if (lifetime.table) r.at("lifetime").fail("a lifetime cannot change over the life");
    const bursts = r.optional("bursts", (v) => v.list().map(readBurst), []);
    const shape = r.optional("shape", readShape, { kind: "point" } as const);
    const [gravityX, gravityY] = r.optional("gravity", readPair, [0, 0]);
    const steady = max / (lifetime.min + lifetime.span / 2);
    const dampingMode = r.optional(
      "dampingMode",
      (v) => v.oneOf(["linear", "exponential"]),
      "linear",
    );
    const damping = param("damping", 0, 0);
    if (dampingMode === "exponential" && damping.table?.some((value) => !Number.isFinite(value))) {
      r.at("damping").at("curve").fail("expected finite curve samples at float32 precision");
    }

    const local = r.optional("space", (v) => v.oneOf(["world", "local"]), "world") === "local";
    const collision = r.optional(
      "collision",
      (c) => {
        c.only("planes", "walls", "layers", "bounce", "friction", "kill");
        const walls = c.optional("walls", (v) => v.boolean(), false);
        if (walls && local) c.at("walls").fail("walls need particles in world space");
        return {
          planes: c.optional("planes", (v) => v.list().map(readPlane), []),
          walls,
          layers: c.optional("layers", (v) => v.integer(0, 0xffffffff), undefined),
          bounce: c.optional("bounce", (v) => v.number(0, 1), 0.5),
          friction: c.optional("friction", (v) => v.number(0, 1), 0),
          kill: c.optional("kill", (v) => v.boolean(), false),
        };
      },
      { planes: [], walls: false, layers: undefined, bounce: 0, friction: 0, kill: false },
    );

    return {
      max,
      lifetime,
      rate: number("rate", bursts.length > 0 ? 0 : steady, 0),
      bursts,
      duration: number("duration", 1, 0.001),
      loop: flag("loop", true),
      prewarm: number("prewarm", 0, 0),
      fps: number("fps", 0, 1),
      priority: r.optional("priority", (v) => v.oneOf(PRIORITIES), "secondary"),
      lift: r.optional("lift", readLift, undefined),
      velocityScaleY: number("velocityScaleY", 1, 0),
      zIndex: number("zIndex", 0),
      local,
      shape,
      lineLengths: lineLengths(shape),
      direction: number("direction", 0),
      spread: number("spread", 0, 0),
      outward: flag("outward", false),
      speed: param("speed", 0),
      inheritVelocity: number("inheritVelocity", 0),
      gravityX,
      gravityY,
      acceleration: param("acceleration", 0),
      radial: param("radial", 0),
      tangential: param("tangential", 0),
      damping,
      dampingMode,
      orbit: param("orbit", 0),
      turbulence: r.optional("turbulence", (t) => readTurbulence(t, named), undefined),
      attractors: r.optional("attractors", (a) => a.list().map(readAttractor), []),
      ...collision,
      rotation: param("rotation", 0),
      spin: param("spin", 0),
      faceVelocity: flag("faceVelocity", false),
      velocityStretch: number("velocityStretch", 0, 0),
      scale: param("scale", 1, 0),
      scaleX: param("scaleX", 1, 0),
      scaleY: param("scaleY", 1, 0),
      alpha: param("alpha", 1, 0),
      hue: param("hue", 0),
      color: r.optional("color", (c) => readColorTable(c, named), undefined),
      startColor: r.optional("startColor", (c) => readColorTable(c, named), undefined),
      textures: r.optional("textures", readTextures, []),
      textureHandle: r.optional("textureHandle", (v) => v.integer(1, 0xffffffff), undefined),
      outline: r.optional(
        "outline",
        (v) => {
          v.only("color", "width");
          return { width: v.at("width").number(0), color: v.at("color").parsed(parseColor) };
        },
        undefined,
      ),
      frames: r.optional(
        "frames",
        (f) => (typeof f.value === "number" ? f.number(0) : f.oneOf(["life", "random"])),
        "life",
      ),
      blend:
        BLENDS[
          r.optional("blend", (v) => v.oneOf(["normal", "add", "multiply", "screen"]), "normal")
        ],
      trail: r.optional("trail", (t) => readTrail(t, named), undefined),
      onDeath: r.optional(
        "onDeath",
        (d) => {
          d.only("effect", "count", "inheritVelocity");
          const effect = d.at("effect");
          let source = effect.value as string | ParticleEffectDef;
          if (typeof source === "string") {
            if (source.trim() === "") effect.fail("expected a non-empty effect name or path");
          } else {
            if (seen.has(source)) {
              effect.fail("onDeath.effect cannot reference itself in a cycle");
            }
            readEffect(effect, named, inline, seen);
            // Only the root retains a child definition for later registration. Named recipes are already frozen.
            if (inline && seen.size === 1 && effectNameOf(source) === undefined) {
              source = cloneSourceValue(source);
            }
          }
          return {
            effect: source,
            count: d.at("count").integer(1),
            inheritVelocity: d.optional("inheritVelocity", (v) => v.number(), 0),
          };
        },
        undefined,
      ),
    };
  } finally {
    seen.delete(current);
  }
}

/** A renderer draws all particles of an effect in one call, with one image. */
function readTextures(r: DataReader): string[] {
  const images = new Set(r.list().map((v) => v.parsed(parseTexturePath).url));
  const paths = r.list().map((v) => v.string());
  if (images.size > 1) {
    r.fail(`all frames must be regions of one image, got ${[...images].join(", ")}`);
  }
  return paths;
}

const EFFECT_RECIPE = Symbol.for("@takten/particles/recipe");

const NESTED_SECTIONS = new Set(["lift", "turbulence", "collision", "outline", "trail", "onDeath"]);

/**
 * Validated, deeply frozen TypeScript particle effect recipe.
 * Preserves enumerable `ParticleEffectDef` keys while attaching non-enumerable `name` and `source` metadata.
 */
export type DefinedParticleEffect<
  T extends ParticleEffectDef = ParticleEffectDef,
  TName extends string | undefined = string | undefined,
> = Readonly<T> & {
  /** Recipe name when created via `defineEffect(name, config)` or `extendEffect(name, base, ...)`. */
  readonly name: TName;
  /** Deep-frozen snapshot of the authored source configuration, ready for inspection and editor writeback. */
  readonly source: Readonly<T>;
};

/** Overrides accepted by `extendEffect`; nested sub-sections merge cleanly onto the base recipe. */
export type ParticleEffectOverrides = Omit<
  Partial<ParticleEffectDef>,
  "lift" | "turbulence" | "collision" | "outline" | "trail" | "onDeath"
> & {
  readonly lift?: Partial<NonNullable<ParticleEffectDef["lift"]>> | undefined;
  readonly turbulence?: Partial<NonNullable<ParticleEffectDef["turbulence"]>> | undefined;
  readonly collision?: Partial<NonNullable<ParticleEffectDef["collision"]>> | undefined;
  readonly outline?: Partial<NonNullable<ParticleEffectDef["outline"]>> | undefined;
  readonly trail?: Partial<NonNullable<ParticleEffectDef["trail"]>> | undefined;
  readonly onDeath?: Partial<NonNullable<ParticleEffectDef["onDeath"]>> | undefined;
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function cloneSourceValue<T>(value: T): T {
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneSourceValue(item))) as unknown as T;
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value)) {
      const entry = value[key];
      if (entry !== undefined) out[key] = cloneSourceValue(entry);
    }
    return Object.freeze(out) as T;
  }
  return value;
}

/** Returns the recipe name if `def` was created with a name via `defineEffect(name, ...)` / `extendEffect(name, ...)`. */
export function effectNameOf(def: ParticleEffectDef): string | undefined {
  if (typeof def === "object" && def !== null && EFFECT_RECIPE in def) {
    const name = (def as unknown as DefinedParticleEffect).name;
    return typeof name === "string" ? name : undefined;
  }
  return undefined;
}

/**
 * Defines and eagerly validates a TypeScript particle effect recipe.
 * Pass `defineEffect(config)` for an anonymous recipe or `defineEffect(name, config)` for a named recipe.
 */
export function defineEffect<const T extends ParticleEffectDef>(
  def: T,
): DefinedParticleEffect<T, undefined>;
export function defineEffect<const TName extends string, const T extends ParticleEffectDef>(
  name: TName,
  def: T,
): DefinedParticleEffect<T, TName>;
export function defineEffect<
  const T extends ParticleEffectDef,
  const TName extends string | undefined = undefined,
>(nameOrDef: TName | T, maybeDef?: T): DefinedParticleEffect<T, TName> {
  let name: string | undefined;
  let def: ParticleEffectDef;
  if (typeof nameOrDef === "string") {
    if (nameOrDef.trim().length === 0) {
      throw new Error("[particles] defineEffect: effect name must be a non-empty string");
    }
    name = nameOrDef;
    def = maybeDef as ParticleEffectDef;
  } else {
    def = nameOrDef as ParticleEffectDef;
  }

  const label = name ? `effect "${name}"` : "effect";
  readEffect(new DataReader(def, label), noNames, true);

  const source = cloneSourceValue(def);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(source)) {
    out[key] = cloneSourceValue((source as unknown as Record<string, unknown>)[key]);
  }
  Object.defineProperties(out, {
    [EFFECT_RECIPE]: { value: true, enumerable: false },
    name: { value: name, enumerable: false },
    source: { value: source, enumerable: false },
  });
  return Object.freeze(out) as unknown as DefinedParticleEffect<T, TName>;
}

function mergeEffectOverride(
  target: Record<string, unknown>,
  patch: unknown,
  label: string,
): Record<string, unknown> {
  if (!isPlainObject(patch)) return new DataReader(patch, label).fail("expected an object");
  const out: Record<string, unknown> = { ...target };
  const hasTextures = Object.hasOwn(patch, "textures");
  const hasHandle = Object.hasOwn(patch, "textureHandle");
  if (hasHandle && !hasTextures && patch.textureHandle !== undefined) delete out.textures;
  if (hasTextures && !hasHandle && patch.textures !== undefined) delete out.textureHandle;

  for (const key of Object.keys(patch)) {
    const val = patch[key];
    if (val === undefined) {
      delete out[key];
    } else if (NESTED_SECTIONS.has(key) && isPlainObject(out[key]) && isPlainObject(val)) {
      const section: Record<string, unknown> = { ...(out[key] as Record<string, unknown>) };
      for (const subKey of Object.keys(val)) {
        const subVal = val[subKey];
        if (subVal === undefined) delete section[subKey];
        else section[subKey] = subVal;
      }
      out[key] = section;
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Composes a new validated particle effect recipe from `base` and one or more override layers without mutating inputs.
 * Nested sections (`lift`, `turbulence`, `collision`, `outline`, `trail`, `onDeath`) merge cleanly; setting an
 * optional field to `undefined` removes it from the derived recipe.
 */
export function extendEffect(
  base: ParticleEffectDef,
  ...overrides: readonly ParticleEffectOverrides[]
): DefinedParticleEffect<ParticleEffectDef, undefined>;
export function extendEffect<const TName extends string>(
  name: TName,
  base: ParticleEffectDef,
  ...overrides: readonly ParticleEffectOverrides[]
): DefinedParticleEffect<ParticleEffectDef, TName>;
export function extendEffect(
  nameOrBase: string | ParticleEffectDef,
  baseOrFirstOverride?: ParticleEffectDef | ParticleEffectOverrides,
  ...restOverrides: readonly ParticleEffectOverrides[]
): DefinedParticleEffect<ParticleEffectDef, string | undefined> {
  let name: string | undefined;
  let base: unknown;
  let overrides: readonly unknown[];
  if (typeof nameOrBase === "string") {
    name = nameOrBase;
    base = baseOrFirstOverride;
    overrides = restOverrides;
  } else {
    base = nameOrBase;
    overrides =
      baseOrFirstOverride === undefined ? restOverrides : [baseOrFirstOverride, ...restOverrides];
  }

  const label = name ? `effect "${name}"` : "extendEffect";
  if (!isPlainObject(base))
    return new DataReader(base, label).fail("expected a base effect object");
  let merged: Record<string, unknown> = {};
  for (const key of Object.keys(base)) {
    const val = base[key];
    if (val !== undefined) merged[key] = val;
  }
  for (const patch of overrides) {
    merged = mergeEffectOverride(merged, patch, label);
  }
  return name !== undefined
    ? defineEffect(name, merged as unknown as ParticleEffectDef)
    : defineEffect(merged as unknown as ParticleEffectDef);
}
