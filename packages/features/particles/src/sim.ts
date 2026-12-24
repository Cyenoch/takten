import { Read, type EntityId, type World } from "@takten/ecs";
import { Assets } from "@takten/assets";
import type { App, FrameInfo } from "@takten/core";
import { mat2d } from "@takten/math";
import { Physics2D, type Physics2DApi, type QueryFilter2D } from "@takten/physics2d";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { SIM_PARTICLES, SimParticles } from "./components";
import { authoredPlacement, type ParticleEffect } from "./effect";
import type { ParticleEffects } from "./emitters";
import { ParticleKernel, type ParticleWalls } from "./kernel";
import { whyMissing } from "./missing";
import { createView, IDENTITY, sizeOf, type EffectView, type ParticleView } from "./view";

/** The colliders of the physics, through its casts. */
function physicsWalls(physics: Physics2DApi): ParticleWalls {
  let filter: QueryFilter2D = {};
  return {
    cast(x0, y0, x1, y1, layers, hit) {
      if (filter.layers !== layers) filter = layers === undefined ? {} : { layers };
      const found = physics.raycast(x0, y0, x1, y1, filter);
      if (!found) return false;
      hit.x = found.x;
      hit.y = found.y;
      hit.nx = found.nx;
      hit.ny = found.ny;
      return true;
    },
  };
}

function checkEffect(
  app: App,
  e: EntityId,
  handle: number,
  effect: ParticleEffect | undefined,
  walls: ParticleWalls | undefined,
): ParticleEffect {
  const fail = (message: string) => new Error(`[particles] entity ${e}: SimParticles ${message}`);
  // Waiting for it would start the particles at another step on every machine.
  if (!effect) throw fail(`cannot play: ${whyMissing(app.get(Assets), handle)}`);
  if (effect.max > SIM_PARTICLES) {
    throw fail(`can hold ${SIM_PARTICLES} particles, but the effect has max ${effect.max}`);
  }
  if (effect.onDeath) throw fail("cannot play an effect with onDeath");
  if (effect.trail) throw fail("cannot play an effect with a trail");
  if (effect.fps > 0) throw fail("moves every step; leave out the effect's fps");
  if (effect.walls && !walls) throw fail("hits walls through physics; add physics2dPlugin");
  return effect;
}

function checkPlacement(
  app: App,
  entity: EntityId,
  handle: number,
  effect: ParticleEffect,
  phase: "attach" | "play",
): void {
  const placement = authoredPlacement(effect);
  if (!placement) return;
  // Only the add hook needs to disarm an already attached component. During playback
  // reject the bad input before mutating it, so the caller can correct it and retry.
  if (phase === "attach") app.world.setField(entity, SimParticles, "effect", 0);
  const name = app.get(Assets).nameOf(handle);
  throw new Error(
    `[particles] entity ${entity}: SimParticles cannot play "${name}" with authored ${placement}`,
  );
}

export function validateSimParticleAttachments(app: App, effects: ParticleEffects): void {
  app.world.onAdd(SimParticles, (world, entity) => {
    const handle = world.getField(entity, SimParticles, "effect");
    const effect = effects.get(handle);
    if (effect) checkPlacement(app, entity, handle, effect, "attach");
  });
}

/** Moves every `SimParticles` by one step, after the transforms of this step are known. */
export function simParticlesSystem(app: App, effects: ParticleEffects) {
  const { world } = app;
  const q = world.query(SimParticles, Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [p, global, prev] = q.cursors;
  const kernel = new ParticleKernel(world.columns(SimParticles));
  const physics = app.tryGet(Physics2D);
  const walls = physics && physicsWalls(physics);
  return (_world: World, dt: number) => {
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      if (p.effect === 0) continue;
      const effect = checkEffect(app, e, p.effect, effects.get(p.effect), walls);
      // Direct field writes, snapshot restores and asset replacements do not fire add hooks.
      checkPlacement(app, e, p.effect, effect, "play");
      world.markMutated();
      kernel.select(effect, world.indexOf(e, SimParticles) * SIM_PARTICLES, p, world.rng, {
        walls,
      });
      const amount = p.emitting ? p.amount : 0;
      if (!p.started) {
        p.started = true;
        if (effect.prewarm > 0) kernel.prewarm(global, amount);
      }
      kernel.advance(dt * p.speed, prev, global, amount);
    }
  };
}

/** Views of all `SimParticles` for drawing them between two steps. */
export function createSimViews(app: App, effects: ParticleEffects) {
  const { world } = app;
  const q = world.query(Read(SimParticles), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [p, global, prev] = q.cursors;
  const columns = world.readColumns(SimParticles);
  const drawn = new DrawnTransforms(world);
  let views = new Map<EntityId, EffectView>();
  return ({ alpha }: FrameInfo, out: ParticleView[]): void => {
    const still = new Map<EntityId, EffectView>();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      const effect = effects.get(p.effect);
      if (!effect) continue;
      const old = views.get(e);
      const view = old?.effect === effect ? old : createView(effect, columns);
      still.set(e, view);
      const m = drawn.between(mat2d.identity(), e, prev, global, alpha);
      view.entity = e;
      view.base = world.indexOf(e, SimParticles) * SIM_PARTICLES;
      view.count = p.count;
      view.matrix = effect.local ? m : IDENTITY;
      view.scale = effect.local ? 1 : sizeOf(m);
      view.ahead = (1 - alpha) * app.stepDt * p.speed;
      view.clock = p.clock;
      view.originX = effect.local ? 0 : global.tx;
      view.originY = effect.local ? 0 : global.ty;
      view.tint = p.tint;
      view.alpha = p.alpha;
      view.layer = p.layer;
      view.zIndex = p.zIndex;
      view.visible = p.visible;
      out.push(view);
    }
    views = still;
  };
}

export interface SimParticle {
  /** In world units, or the emitter's own when the effect is in `local` space. */
  readonly x: number;
  readonly y: number;
  readonly vx: number;
  readonly vy: number;
  readonly age: number;
  readonly life: number;
}

/**
 * Visits the particles of an emitter, oldest first, e.g. to hurt whatever they touch. Return false to end the
 * particle; it is gone after the next step. The object passed is reused: copy what you keep.
 */
export function eachSimParticle(
  world: World,
  e: EntityId,
  visit: (particle: SimParticle) => boolean | void,
): void {
  const particle = { x: 0, y: 0, vx: 0, vy: 0, age: 0, life: 0 };
  world.mutate(e, SimParticles, (p) => {
    for (let i = 0; i < p.count; i++) {
      particle.x = p.x.get(i);
      particle.y = p.y.get(i);
      particle.vx = p.vx.get(i);
      particle.vy = p.vy.get(i);
      particle.age = p.age.get(i);
      particle.life = p.life.get(i);
      if (particle.age < particle.life && visit(particle) === false) p.age.set(i, particle.life);
    }
  });
}
