import { defineComponent, f32, Read } from "@takten/ecs";
import { buildApp, createApp, type App, type AppBuildError, type Plugin } from "@takten/core";
import { detCos, detSin } from "@takten/math";
import { blockInput, netPlugin, Net } from "@takten/net";
import { Timeline } from "@takten/net/testing/device";
import {
  box,
  BodyType,
  ContactBegin2D,
  ContactEnd2D,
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
  network?: Plugin,
): Effect.Effect<App, AppBuildError | E, Scope.Scope | R> {
  const builder = createApp({ maxEntities: 256, deterministic: true, rollback: true, seed: 7 })
    .use(transformPlugin)
    .use(physics2dPlugin({ backend, settings: { gravityY: 980 } }))
    .use(pile);
  if (network) builder.use(network);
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

/** Same two seat inputs whether they arrive before simulation or after prediction. */
export const recoveryGame = Effect.fn("DeviceCheck.recovery")(function* <E, R>(
  backend: Physics2DBackend<E, R>,
) {
  const input = blockInput({ name: "platform-v1", seats: 2, byteLength: 1, sample: () => {} });
  const app = yield* createSimulation(backend, {
    name: "check.recovery",
    build(builder) {
      builder.use(netPlugin({ mode: "rollback", seats: 2, input, version: "device-v1" }));
      builder.system("update", "check.platform", (game) => {
        const control = input.read(game, 0);
        const remote = input.read(game, 1);
        const platforms = game.world.query(Read(RigidBody2D), Velocity2D);
        return () =>
          platforms.each((_id, body, velocity) => {
            if (body.type === BodyType.Kinematic) {
              velocity.vx = control[0] === 1 ? 120 : -120;
              velocity.vy = remote[0] === 1 ? 25 : -25;
            }
          });
      });
    },
  });
  const { world } = app;
  const platform = world.spawn();
  addTransform(world, platform, { x: 0, y: 150 });
  world.add(platform, Collider2D, box(90, 6));
  world.add(platform, RigidBody2D, { type: BodyType.Kinematic });
  world.add(platform, Velocity2D);
  const timeline = new Timeline(app, app.get(Net));
  const confirmed: { hash: number; contacts: string[] }[] = [];
  let contacts: string[] = [];
  app.onStepEvent(ContactBegin2D, ({ a, b }) => contacts.push("+" + a + ":" + b));
  app.onStepEvent(ContactEnd2D, ({ a, b }) => contacts.push("-" + a + ":" + b));
  app.onAfterStep(() => {
    confirmed[app.stepIndex - 1] = { hash: world.stateHash(), contacts };
    contacts = [];
  });
  return { timeline, confirmed, platform };
});

/** The remote command switches direction every ten ticks. Wrong guesses are replaced in-place. */
export function recoveryBurst(timeline: Timeline, late: 0 | 1 | 10, now: () => number) {
  const start = timeline.step;
  const remote = new Uint8Array([1, 1 + ((start / 10) % 2)]);
  const local = new Uint8Array([1, 1 + (Math.floor(start / 30) % 2)]);
  const [a, b] = timeline.streams;
  const begin = now();
  for (let i = 0; i < late; i++) {
    a!.push(local);
    timeline.advance();
  }
  for (let i = 0; i < late; i++) b!.push(remote);
  const correcting = now();
  const steps = timeline.reconcile();
  const ms = now() - correcting;
  for (let i = late; i < 10; i++) {
    a!.push(local);
    b!.push(remote);
    timeline.advance();
  }
  const end = now();
  if (steps !== late || timeline.confirmed !== start + 10)
    throw new Error(`[recovery] step ${start}: expected ${late}, corrected ${steps}`);
  return { start, steps, ms, wholeMs: end - begin };
}
