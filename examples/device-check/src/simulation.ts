import { defineComponent, f32, Read } from "@takten/ecs";
import { buildApp, createApp, type App, type AppBuildError, type Plugin } from "@takten/core";
import { detCos, detSin } from "@takten/math";
import {
  box,
  circle,
  Collider2D,
  physics2dPlugin,
  type Physics2DBackend,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, type Scope } from "effect";

const Kick = defineComponent("Kick", { phase: f32(0) });

const BODIES = 100;
const HALF = 240;

/** Bodies that fall into a box and are thrown about: physics, the world's randomness, and sine and cosine. */
const pile: Plugin = {
  name: "check.pile",
  build(b) {
    b.component(Kick);
    b.system("update", "check.kick", ({ world }) => {
      const bodies = world.query(Read(Kick), Velocity2D);
      return () => {
        const { rng } = world;
        bodies.each((_entity, kick, velocity) => {
          if (rng.nextFloat() > 0.01) return;
          const angle = kick.phase + rng.nextFloat() * 6;
          velocity.vx += detCos(angle) * 300;
          velocity.vy += detSin(angle) * 300 - 200;
        });
      };
    });
  },
};

/** A World of its own, without a picture. */
export function createSimulation<E, R>(
  backend: Physics2DBackend<E, R>,
): Effect.Effect<App, AppBuildError | E, Scope.Scope | R> {
  const builder = createApp({ maxEntities: 256, deterministic: true, rollback: true, seed: 7 })
    .use(transformPlugin)
    .use(physics2dPlugin({ backend, settings: { gravityY: 980 } }))
    .use(pile);
  return Effect.map(buildApp(builder), (app) => {
    const { world } = app;
    for (const [x, y, w, h] of [
      [0, HALF, HALF, 10],
      [0, -HALF, HALF, 10],
      [-HALF, 0, 10, HALF],
      [HALF, 0, 10, HALF],
    ] as const) {
      const wall = world.spawn();
      addTransform(world, wall, { x, y });
      world.add(wall, Collider2D, box(w, h));
    }
    for (let i = 0; i < BODIES; i++) {
      const body = world.spawn();
      addTransform(world, body, { x: ((i % 10) - 4.5) * 40, y: (Math.floor(i / 10) - 4.5) * 40 });
      world.add(body, Collider2D, i % 2 === 0 ? circle(8) : box(8, 8));
      world.add(body, RigidBody2D);
      world.add(body, Velocity2D);
      world.add(body, Kick, { phase: i });
    }
    return app;
  });
}

export const STEPS = 600;
export const HASH_EVERY = 100;
const ROLLBACK_AT = 250;
const ROLLBACK_STEPS = 8;

/** Milliseconds of every call. */
export interface SimulationTimes {
  readonly step: number[];
  readonly snapshot: number[];
  readonly restore: number[];
}

/**
 * Runs all steps, with a rollback in between that must not change anything. Yields after every ten, so that the display
 * goes on, and returns the hash after every hundred.
 */
export function* runSimulation(
  app: App,
  now: () => number,
  times: SimulationTimes,
): Generator<void, string[]> {
  const { world } = app;
  const timed = <T>(list: number[], run: () => T): T => {
    const start = now();
    const result = run();
    list.push(now() - start);
    return result;
  };
  const hashes: string[] = [];
  for (let step = 1; step <= STEPS; step++) {
    timed(times.step, () => app.step());
    if (step % 10 === 0) {
      const state = timed(times.snapshot, () => world.snapshot());
      if (step === ROLLBACK_AT) app.stepN(ROLLBACK_STEPS);
      timed(times.restore, () => world.restore(state));
      yield;
    }
    if (step % HASH_EVERY === 0) hashes.push(world.stateHash().toString(16).padStart(8, "0"));
  }
  return hashes;
}
