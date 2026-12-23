import { defineEvent, type World } from "@takten/ecs";

import type { ParticlePriority } from "./budget";
import type { ParticleMaterial } from "./material";

/** Emit with `emitEffect`. Shown by the particles plugin through `app.onceEvent`. */
export const PlayEffect = defineEvent(
  "PlayEffect",
  () => ({
    effect: 0,
    key: 0,
    x: 0,
    y: 0,
    rotation: 0,
    scale: 1,
    tint: 0xffffff,
    layer: 0,
    /** Undefined: the effect's own. */
    zIndex: undefined as number | undefined,
    /** Undefined: the effect's own. */
    priority: undefined as ParticlePriority | undefined,
    /** Undefined: from the effect, key and step, so a replay looks the same. */
    seed: undefined as number | undefined,
  }),
  (ev) => {
    ev.effect = 0;
    ev.key = 0;
    ev.x = 0;
    ev.y = 0;
    ev.rotation = 0;
    ev.scale = 1;
    ev.tint = 0xffffff;
    ev.layer = 0;
    ev.zIndex = undefined;
    ev.priority = undefined;
    ev.seed = undefined;
  },
);

interface EffectPlacement {
  /** World position. */
  readonly x?: number;
  readonly y?: number;
  /** Radians; turns the whole effect, e.g. sparks away from a hit. */
  readonly rotation?: number;
  readonly scale?: number;
  /** These mean the same as in `ParticleEmitter`. */
  readonly tint?: number;
  readonly layer?: number;
  readonly zIndex?: number;
  /** Overrides the effect's `priority`. */
  readonly priority?: ParticlePriority;
  readonly seed?: number;
}

export interface ParticleLift {
  /** Units above the ground per second at launch. A range varies by particle. */
  readonly speed: number | readonly [min: number, max: number];
  /** Downward acceleration in units per second squared. */
  readonly gravity: number;
  /** Fraction of vertical velocity kept on impact, from 0 (default) to 1. */
  readonly bounce?: number;
  /**
   * Receives the world position of each particle's first ground contact in presentation.
   * Calling `Particles.clear()` here discards any remaining contacts queued for this frame.
   */
  readonly onGroundContact?: (x: number, y: number) => void;
}

export interface BurstOptions extends EffectPlacement {
  readonly material?: ParticleMaterial;
  readonly trailMaterial?: ParticleMaterial;
  /** Overrides authored lift fields. Speed and gravity are required if the effect supplies no lift. */
  readonly lift?: Partial<ParticleLift>;
  /** Default real time. Scaled bursts follow the app's simulation clock. */
  readonly clock?: "real" | "scaled";
  /** Multiplies the emission rate and each authored burst count. Capacity still applies. Default 1. */
  readonly countScale?: number;
  /** Multiplies launch speed. Default 1. */
  readonly speedScale?: number;
  /** Scales X launch velocity in particle space. World-space effects apply it after placement rotation. Default 1. */
  readonly velocityScaleX?: number;
  /** Scales Y launch velocity after world-space placement rotation. Defaults to the effect's factor or 1. */
  readonly velocityScaleY?: number;
  /**
   * Overrides the effect's `spread` half-angle in radians (largest deviation to either side of `direction`;
   * `Math.PI` covers a full 360° circle). Composes with `spreadScale`.
   */
  readonly spread?: number;
  /** Multiplies the angular spread half-angle around the direction. Use `rotation` to turn that direction. Default 1. */
  readonly spreadScale?: number;
  /** Multiplies particle size independently of the emitter's placement scale. Default 1. */
  readonly sizeScale?: number;
}

export interface EmitEffectOptions extends EffectPlacement {
  /**
   * What makes this effect the same one when a rollback runs its step again, usually the entity that was hit. It
   * must exist before the hit: an entity spawned in that step may get another id in the corrected one. Not a
   * position, which a correction moves a little. Two effects with one key in one step both play.
   */
  readonly key?: number;
}

/**
 * Plays a particle effect once from a simulation system, without an entity. Never changes simulation state, and a
 * rollback does not play it twice. `effect` is a handle from `Particles.effects` or `assets.asset("particle", path)`;
 * it must not loop. Shown late, e.g. after a correction, it starts as far into its life as it is late.
 */
export function emitEffect(world: World, effect: number, options: EmitEffectOptions = {}): void {
  const ev = world.events.alloc(PlayEffect);
  ev.effect = effect;
  if (options.x !== undefined) ev.x = options.x;
  if (options.y !== undefined) ev.y = options.y;
  if (options.rotation !== undefined) ev.rotation = options.rotation;
  if (options.scale !== undefined) ev.scale = options.scale;
  if (options.tint !== undefined) ev.tint = options.tint;
  if (options.layer !== undefined) ev.layer = options.layer;
  if (options.zIndex !== undefined) ev.zIndex = options.zIndex;
  if (options.key !== undefined) ev.key = options.key;
  ev.priority = options.priority;
  ev.seed = options.seed;
}
