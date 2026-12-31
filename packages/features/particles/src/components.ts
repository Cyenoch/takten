import {
  enumField,
  bool,
  defineComponent,
  f32,
  f64,
  fixedArray,
  i32,
  u16,
  u32,
  u8,
} from "@takten/ecs";

/** Fields both kinds of emitters share. */
const emitter = {
  /** Handle from `Particles.effects`; 0 emits nothing. */
  effect: u32(0),
  /** Off: no new particles, the living ones finish. */
  emitting: bool(true),
  /** Factor for time. */
  speed: f32(1),
  /** Factor for how many are emitted. */
  amount: f32(1),
  /** These mean the same as in `Sprite`. */
  tint: u32(0xffffff),
  alpha: f32(1),
  layer: u8(0),
  zIndex: i32(0),
  visible: bool(true),
} as const;

/**
 * Particles for the eye: smoke, sparks, rain. They live outside the World and move with the display, so they cost
 * nothing in snapshots and never affect the simulation. What is left of them finishes after the entity is gone.
 *
 * A rollback that brings the same entity back continues its particles instead of starting them twice.
 */
export const ParticleEmitter = defineComponent(
  "ParticleEmitter",
  {
    ...emitter,
    /** Raise it to play an effect again from the start; the particles still alive stay. */
    restart: u32(0),
  },
  { storage: "sparse", capacity: 512 },
);

/** A sparse spatial emitter. The program and its particles live only in presentation. */
export const ParticleEmitter3D = defineComponent(
  "ParticleEmitter3D",
  {
    /** Stable handle returned by Particles.effect3D(name). */
    effect: u32(0),
    active: bool(true),
    seed: u32(0),
    rateScale: f32(1),
    space: enumField(["world", "local"]),
    clock: enumField(["scaled", "real"]),
  },
  { storage: "sparse", capacity: 128 },
);

/** Most particles of one `SimParticles`. */
export const SIM_PARTICLES = 64;

/**
 * Particles that gameplay depends on: embers that burn, coins to collect. They move in the simulation step, all
 * their state is in this component, and their randomness comes from `world.rng`, so they replay and roll back.
 * Read them with `eachSimParticle`.
 */
export const SimParticles = defineComponent(
  "SimParticles",
  {
    ...emitter,
    /** Seconds into the emission cycle. Set it to 0 to emit from the start again. */
    time: f64(0),
    carry: f64(0),
    /** Seconds played in all, for turbulence that drifts. */
    clock: f64(0),
    count: u16(0),
    started: bool(false),
    x: fixedArray(f32(0), SIM_PARTICLES),
    y: fixedArray(f32(0), SIM_PARTICLES),
    vx: fixedArray(f32(0), SIM_PARTICLES),
    vy: fixedArray(f32(0), SIM_PARTICLES),
    rotation: fixedArray(f32(0), SIM_PARTICLES),
    age: fixedArray(f32(0), SIM_PARTICLES),
    life: fixedArray(f32(0), SIM_PARTICLES),
    seed: fixedArray(u32(0), SIM_PARTICLES),
  },
  { storage: "sparse", capacity: 32 },
);
