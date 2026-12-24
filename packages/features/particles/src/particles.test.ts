import { describe, expect, test } from "bun:test";
import { defineEvent, type ComponentInit, type EntityId, type World } from "@takten/ecs";
import { Assets, assetsPlugin, regionPath } from "@takten/assets";
import { parseData } from "@takten/commands";
import { createApp, type AnyPlugin, type AppBuilder, type Plugin } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { PlatformError } from "@takten/platform";
import { createDiskDataFilesPlatform } from "@takten/platform/testing";
import { box, Collider2D, physics2dPlugin } from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { DrawOrder, headlessRender, Render, type QualityTier } from "@takten/render";
import {
  addTransform,
  GlobalTransform2D,
  PrevGlobalTransform2D,
  Transform2D,
  transformPlugin,
} from "@takten/transform";
import { Deferred, Effect, Exit, Fiber, Scope } from "effect";

import {
  DEFAULT_BUDGETS,
  eachSimParticle,
  emitEffect,
  ParticleEmitter,
  particleLook,
  particleMaterial,
  Particles,
  particlesPlugin,
  SimParticles,
  neededMax,
  type ControlledBurst,
  type GradientFile,
  type ParticleEffectDef,
  type ParticlesApi,
  type ParticleView,
} from "./index";
import { particleKind } from "./authoring";

const STEP = 1 / 60;
type ParticleEffects = ParticlesApi["effects"];

function setup(files?: Readonly<Record<string, unknown>>, plugins: readonly AnyPlugin[] = []) {
  const platform = {
    fetchText: (path: string) =>
      files && path in files
        ? Effect.succeed(JSON.stringify(files[path]))
        : Effect.fail(new Error(`${path} not found`)),
  };
  const builder: AppBuilder<never, never, any> = createApp({
    rollback: true,
    deterministic: true,
    maxEntities: 64,
    seed: 5,
  })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(particlesPlugin(files ? { platform } : {}));
  for (const plugin of plugins) builder.use(plugin);
  const app = buildTestApp(builder);
  const { world } = app;
  const particles = app.get(Particles);
  const emitter = (
    def: ParticleEffectDef,
    init: ComponentInit<typeof ParticleEmitter.schema> = {},
    at: { x?: number; y?: number; rotation?: number } = {},
  ) => {
    const e = world.spawn();
    addTransform(world, e, at);
    world.add(e, ParticleEmitter, { effect: particles.effects.inline(def), ...init });
    return e;
  };
  const run = (seconds: number, fps = 60) => {
    for (let i = 0, n = Math.round(seconds * fps); i < n; i++) app.frame(1 / fps);
  };
  const all = () => particles.views.flatMap((v) => looks(v));
  return { app, world, particles, emitter, run, all };
}

const looks = (view: ParticleView) => {
  if (!("columns" in view)) throw new Error("Expected an effect view");
  return Array.from({ length: view.count }, (_, i) => ({
    ...particleLook({ x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 }, view, i),
    vx: view.columns.vx[view.base + i]!,
    vy: view.columns.vy[view.base + i]!,
  }));
};

test("a presentation burst moves and expires during a simulation pause", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(burst(1, { lifetime: 0.25, speed: 20 }));
  const pause = app.time.hold(0);
  const hash = app.world.stateHash();
  particles.burst(fx, { x: 4, seed: 1 });
  app.frame(0.1);
  expect(all()[0]?.x).toBeCloseTo(6);
  app.frame(0.2);
  expect(all()).toHaveLength(0);
  expect(app.world.stateHash()).toBe(hash);
  pause.release();
});

test("two bursts can use independent emission, speed, spread, size and clocks", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(burst(2, { speed: 10, spread: 1, scale: 2 }));
  const pause = app.time.hold(0);
  particles.burst(fx, { x: 20, countScale: 1.5, speedScale: 2, spreadScale: 0, sizeScale: 2 });
  particles.burst(fx, { x: 100, clock: "scaled", spreadScale: 0 });
  app.frame(0.1);
  expect(all().map(({ x, y, scaleX }) => [x, y, scaleX])).toEqual([
    [22, 0, 4],
    [22, 0, 4],
    [22, 0, 4],
    [100, 0, 2],
    [100, 0, 2],
  ]);
  pause.release();
  app.frame(0.1);
  expect(all().map(({ x }) => x)).toEqual([24, 24, 24, 101, 101]);
});

test("exponential damping retains the same fraction of different launch speeds", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(
    burst(1, { speed: 80, damping: 2, dampingMode: "exponential" }),
  );
  particles.burst(fx);
  particles.burst(fx, { speedScale: 0.5 });
  app.frame(0.5);
  const [fast, slow] = all();
  expect(fast!.vx).toBeCloseTo(29.43036, 4);
  expect(slow!.vx).toBeCloseTo(14.71518, 4);
});

test("constant exponential drag travels the same distance at 30 and 120 fps", () => {
  for (const fps of [30, 120]) {
    const { particles, run, all } = setup();
    const fx = particles.effects.inline(
      burst(1, { speed: 80, damping: 10, dampingMode: "exponential" }),
    );
    particles.burst(fx);
    run(0.5, fps);
    expect(all()[0]!.x).toBeCloseTo(7.946096, 4);
  }
});

test("constant gravity and exponential drag agree at 30 and 120 fps", () => {
  for (const fps of [30, 120]) {
    const { particles, run, all } = setup();
    const fx = particles.effects.inline(
      burst(1, { speed: 80, gravity: [0, 100], damping: 10, dampingMode: "exponential" }),
    );
    particles.burst(fx);
    run(0.5, fps);
    const [particle] = all();
    expect(particle!.y).toBeCloseTo(4.006738, 4);
    expect(particle!.vy).toBeCloseTo(9.932621, 4);
  }
});

test("a burst scales launch velocity in its particle space", () => {
  const { app, particles, all } = setup();
  for (const space of ["world", "local"] as const) {
    const fx = particles.effects.inline(burst(1, { speed: 20, direction: Math.PI / 4, space }));
    particles.burst(fx, {
      rotation: Math.PI / 2,
      speedScale: 2,
      velocityScaleX: 0.5,
      velocityScaleY: 0,
    });
  }
  app.frame(0.05);
  const [world, local] = all();
  expect(world!.x).toBeCloseTo(-Math.SQRT1_2);
  expect(world!.y).toBe(0);
  // particleLook reports local coordinates for a local-space effect.
  expect(local!.x).toBeCloseTo(Math.SQRT1_2);
  expect(local!.y).toBe(0);
});

test("seeded bursts reproduce sampled speeds and damping with axis scaling", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(
    burst(3, {
      speed: [20, 80],
      spread: Math.PI,
      damping: {
        min: 2,
        max: 5,
        curve: [
          { t: 0, v: 1 },
          { t: 1, v: 0 },
        ],
      },
      dampingMode: "exponential",
    }),
  );
  const play = (seed: number) => {
    particles.clear();
    particles.burst(fx, { seed, velocityScaleX: 0.8, velocityScaleY: 0.6 });
    app.frame(0.25);
    return all();
  };
  const first = play(42);
  expect(first).toHaveLength(3);
  expect(play(42)).toEqual(first);
  expect(play(43)).not.toEqual(first);
});

test("nonfinite and negative velocity factors fail when a burst is requested", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(burst(1, { speed: 20 }));
  expect(() => particles.burst(fx, { velocityScaleX: -1 })).toThrow(/velocityScaleX/);
  expect(() => particles.burst(fx, { velocityScaleY: Infinity })).toThrow(/velocityScaleY/);
  app.frame(0.05);
  expect(all()).toHaveLength(0);
});

test("velocity stretch points along motion and shortens as a particle slows", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(
    burst(1, {
      direction: Math.PI / 2,
      speed: 20,
      velocityStretch: 0.1,
      damping: 10,
      rotation: 0.4,
    }),
  );
  particles.burst(fx);
  app.frame(0);
  expect(all()[0]?.rotation).toBeCloseTo(Math.PI / 2);
  expect(all()[0]?.scaleX).toBeCloseTo(3);
  app.frame(0.05);
  expect(all()[0]!.scaleX).toBeLessThan(3);
  expect(all()[0]!.scaleX).toBeGreaterThan(1);
  expect(all()[0]?.scaleY).toBe(1);
});

test("lift changes the drawn heading of both stretched and velocity-facing particles", () => {
  const { app, particles, all } = setup();
  for (const look of [{ velocityStretch: 0.25 }, { faceVelocity: true }]) {
    const fx = particles.effects.inline(burst(1, { ...look, space: "local" }));
    particles.burst(fx, { rotation: Math.PI / 2, lift: { speed: 4, gravity: 20 } });
  }
  app.frame(0);
  // World up is negative local X under a quarter-turn.
  const [stretched, facing] = all();
  expect(Math.abs(stretched!.rotation)).toBeCloseTo(Math.PI);
  expect(Math.abs(facing!.rotation)).toBeCloseTo(Math.PI);
  expect(stretched!.scaleX).toBeCloseTo(2);
  app.frame(0.3);
  expect(all()[0]!.rotation).toBeCloseTo(0);
  expect(all()[0]!.scaleX).toBeCloseTo(1.5);
  app.frame(0.15);
  expect(all()[0]!.scaleX).toBe(1);
});

test("velocity-aligned stretch keeps its heading when damping stops the particle", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(
    burst(1, {
      direction: 0.9,
      speed: 5,
      damping: 100,
      velocityStretch: 0.2,
    }),
  );
  particles.burst(fx);
  app.frame(0);
  const heading = all()[0]!.rotation;
  expect(heading).toBeCloseTo(0.9);
  app.frame(0.1);
  expect(all()[0]!.rotation).toBeCloseTo(heading);
  expect(all()[0]!.scaleX).toBe(1);
});

test("a burst count multiplier cannot push the effect past its capacity", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(burst(2, { max: 3 }));
  particles.burst(fx, { countScale: 1e20 });
  app.frame(0);
  expect(all()).toHaveLength(3);
});

test("a lifted particle reports its first world-space ground contact once", () => {
  const { app, particles, all } = setup();
  const fx = particles.effects.inline(burst(1, { lifetime: 2, speed: 10 }));
  const contacts: [number, number][] = [];
  particles.burst(fx, {
    x: 12,
    y: 30,
    lift: { speed: 4, gravity: 20, bounce: 0.5, onGroundContact: (x, y) => contacts.push([x, y]) },
  });
  app.frame(0.2);
  expect(all()[0]?.y).toBeCloseTo(29.6);
  expect(contacts).toHaveLength(0);
  app.frame(0.25);
  expect(all()[0]?.y).toBeLessThan(30);
  expect(contacts[0]?.[0]).toBeCloseTo(16);
  expect(contacts[0]?.[1]).toBeCloseTo(30);
  app.frame(0.5);
  expect(contacts).toHaveLength(1);
});

test("a loaded burst recipe matches equivalent call options through lift and bounce", async () => {
  const path = "fx/debris.particle.json";
  const recipe = burst(2, { lifetime: 2, speed: 10, direction: Math.PI / 2 });
  const lift = { speed: [4, 5] as const, gravity: 20, bounce: 0.5 };
  const velocityScaleY = 0.6;
  const { app, particles } = setup({ [path]: { ...recipe, lift, velocityScaleY } });
  const authored = particles.effects.file(path);
  const inline = particles.effects.inline(recipe);
  await runTest(app.get(Assets).whenLoaded());
  particles.burst(authored, { seed: 42 });
  particles.burst(inline, { seed: 42, lift, velocityScaleY });
  for (const [dt, firstBelow] of [
    [0.2, 1.2],
    [0.32, 3.12],
  ] as const) {
    app.frame(dt);
    const [fromFile, fromCall] = particles.views.map(looks);
    expect(fromFile).toEqual(fromCall);
    expect(fromFile).toHaveLength(2);
    expect(fromFile![0]!.y).toBeLessThan(firstBelow);
  }
});

test("a burst overrides authored lift and can receive contact from inherited lift", async () => {
  const path = "fx/lift.particle.json";
  const { app, particles, all } = setup({
    [path]: {
      ...burst(1, { speed: 10, direction: Math.PI / 2 }),
      lift: { speed: 4, gravity: 20, bounce: 0.5 },
      velocityScaleY: 0.6,
    },
  });
  const effect = particles.effects.file(path);
  await runTest(app.get(Assets).whenLoaded());
  const contacts: Array<[number, number]> = [];
  particles.burst(effect, {
    velocityScaleY: 0,
    lift: { speed: 2, bounce: 0, onGroundContact: (x, y) => contacts.push([x, y]) },
  });
  app.frame(0.1);
  expect(all()[0]?.y).toBeCloseTo(-0.1);
  app.frame(0.15);
  expect(all()[0]?.y).toBe(0);
  expect(contacts).toHaveLength(1);
  expect(contacts[0]?.[1]).toBe(0);
});

test("loaded burst z-indices order draw submissions and a call can override them with zero", async () => {
  const sparksPath = "fx/sparks.particle.json";
  const dustPath = "fx/dust.particle.json";
  const { app, particles } = setup({
    [sparksPath]: burst(1, { zIndex: 5 }),
    [dustPath]: burst(1, { zIndex: 2 }),
  });
  const sparks = particles.effects.file(sparksPath);
  const dust = particles.effects.file(dustPath);
  await runTest(app.get(Assets).whenLoaded());
  const drawOrder = (zIndex?: number): number[] => {
    particles.clear();
    particles.burst(sparks, { tint: 0xff0000, ...(zIndex !== undefined && { zIndex }) });
    particles.burst(dust, { tint: 0xffffff });
    app.frame(0);
    const order = new DrawOrder();
    particles.views.forEach((view, i) => order.add(view.zIndex, 0, 0, 0, i, 0, 0));
    const tints: number[] = [];
    order.sort((i) => tints.push(particles.views[i]!.tint));
    return tints;
  };
  expect(drawOrder()).toEqual([0xffffff, 0xff0000]);
  expect(drawOrder(0)).toEqual([0xff0000, 0xffffff]);
});

test("a cue and entity emitter use authored lift, Y launch scale and draw order", async () => {
  const path = "fx/placement.particle.json";
  const { app, world, particles } = setup({
    [path]: burst(1, {
      speed: 10,
      direction: Math.PI / 2,
      lift: { speed: 4, gravity: 20 },
      velocityScaleY: 0.6,
      zIndex: 7,
    }),
  });
  const effect = particles.effects.file(path);
  await runTest(app.get(Assets).whenLoaded());
  const entity = world.spawn();
  addTransform(world, entity);
  world.add(entity, ParticleEmitter, { effect, zIndex: 2 });
  emitEffect(world, effect, { key: 1 });
  emitEffect(world, effect, { key: 2, zIndex: 0 });
  app.step();
  app.frame(0);
  app.frame(0.1);
  // At 0.1 s the ground moves 0.6 units down and lift raises the particle 0.3 units.
  expect(particles.views.map((view) => view.zIndex)).toEqual([7, 0, 9]);
  for (const view of particles.views) {
    expect(looks(view)[0]?.y).toBeCloseTo(0.3);
  }
});

test.each(["SimParticles", "onDeath"] as const)(
  "%s names the effect when it cannot apply presentation placement",
  async (playback) => {
    const path = "fx/presentation.particle.json";
    const { app, world, particles } = setup({ [path]: { max: 1, lifetime: 1, zIndex: 3 } });
    const effect = particles.effects.file(path);
    await runTest(app.get(Assets).whenLoaded());
    const entity = world.spawn();
    addTransform(world, entity);
    if (playback === "SimParticles") {
      const message = `SimParticles cannot play "${path}" with authored zIndex`;
      expect(() => world.add(entity, SimParticles, { effect })).toThrow(message);
      expect(() => app.frame(STEP)).not.toThrow();
      expect(world.getField(entity, SimParticles, "effect")).toBe(0);
      world.setField(entity, SimParticles, "effect", effect);
      const before = world.snapshot();
      expect(() => app.frame(STEP)).toThrow(message);
      expect(world.restoreStatus).toBe("ready");
      expect(world.snapshot()).toEqual(before);
      world.setField(entity, SimParticles, "effect", 0);
      expect(() => app.frame(STEP)).not.toThrow();
    } else {
      const parent = particles.effects.inline(burst(1, { onDeath: { effect: path, count: 1 } }));
      world.add(entity, ParticleEmitter, { effect: parent });
      expect(() => app.frame(STEP)).toThrow(`onDeath cannot play "${path}" with authored`);
    }
  },
);

test.each([
  { lifetime: 1, speed: 2, gravity: 40, frames: [0.1, 0.2, 0.05] },
  { lifetime: 0.04, speed: 1, gravity: 100, frames: [0.05] },
])(
  "a landing fires once even at a frame boundary or on the expiry step",
  ({ lifetime, speed, gravity, frames }) => {
    const { app, particles } = setup();
    const effect = particles.effects.inline(burst(1, { lifetime }));
    let landings = 0;
    particles.burst(effect, {
      lift: {
        speed,
        gravity,
        onGroundContact() {
          landings++;
        },
      },
    });
    for (const dt of frames) app.frame(dt);
    expect(landings).toBe(1);
  },
);

const burst = (count: number, more: Partial<ParticleEffectDef> = {}): ParticleEffectDef => ({
  max: 200,
  lifetime: 10,
  loop: false,
  bursts: [{ at: 0, count }],
  ...more,
});

describe("controlled bursts", () => {
  test("flushing a preview shares live capacity without playing ordinary requests or charging twice", () => {
    const { app, particles, emitter, all } = setup();
    const existing = DEFAULT_BUDGETS.high - 3;
    const entity = emitter(burst(existing, { max: existing, priority: "impact", speed: 10 }));
    app.frame(0);
    particles.play(entity, 0.2);
    const effect = particles.effects.inline(burst(1, { max: 1, priority: "impact", speed: 20 }));
    particles.burst(effect, { x: -1 });
    const first = particles.control(effect, [{ x: 10 }, { x: 20 }]);
    first.sample(0.5);
    particles.flushControls();
    particles.flushControls();
    expect(first.particles).toBe(2);
    expect(all()[0]!.x).toBe(0);
    const next = particles.control(effect, [{ x: 30 }, { x: 40 }]);
    next.sample(0);
    particles.flushControls();
    expect(next).toMatchObject({ admitted: 1, dropped: 1, particles: 1 });
    first.cancel();
    const last = particles.control(effect, [{ x: 50 }]);
    last.sample(0);
    particles.flushControls();
    expect(last.particles).toBe(1);
    app.frame(0);
    expect(
      all()
        .filter((p) => p.x !== 2)
        .map((p) => p.x),
    ).toEqual([-1, 30, 50]);
    expect(all()).toHaveLength(DEFAULT_BUDGETS.high);
  });

  test("a delayed ring shares the slots still free at birth across a full turn", () => {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(particlesPlugin({ budget: { high: 12 } })),
    );
    const particles = app.get(Particles);
    const effect = particles.effects.inline(
      burst(1, { max: 1, priority: "impact", bursts: [{ at: 0.1, count: 1 }] }),
    );
    const ring = particles.control(
      effect,
      Array.from({ length: 12 }, (_, x) => ({ x })),
    );
    ring.sample(0);
    app.frame(0);
    particles.burst(particles.effects.inline(burst(6, { priority: "ambient" })), { x: -1 });
    app.frame(0);
    ring.sample(0.15);
    app.frame(0);
    const slots = particles.views.flatMap(looks).map((p) => p.x);
    expect({ slots, admitted: ring.admitted, dropped: ring.dropped, reason: ring.reason }).toEqual({
      slots: [-1, -1, -1, -1, -1, -1, 0, 2, 4, 6, 8, 10],
      admitted: 6,
      dropped: 6,
      reason: "capacity",
    });
  });

  test("coincident bursts share a single admission and repeated waves skip full slots", () => {
    const { app, particles, emitter, all } = setup();
    const existing = DEFAULT_BUDGETS.high - 6;
    const entity = emitter(burst(existing, { max: existing, priority: "impact" }), {}, { x: -1 });
    app.frame(0);
    const fx = particles.effects.inline(
      burst(1, {
        priority: "impact",
        max: 2,
        bursts: [
          { at: 0.1, count: 1, times: 2, every: 0 },
          { at: 0.2, count: 2 },
        ],
      }),
    );
    const group = particles.control(
      fx,
      Array.from({ length: 6 }, (_, x) => ({ x })),
    );
    group.sample(0.15);
    app.frame(0);
    expect(
      all()
        .filter((p) => p.x >= 0)
        .map((p) => p.x),
    ).toEqual([0, 0, 2, 2, 4, 4]);
    expect(group).toMatchObject({ admitted: 3, dropped: 3, particles: 6 });
    particles.clear(entity);
    group.sample(0.25);
    particles.flushControls();
    expect(group).toMatchObject({ admitted: 3, dropped: 3, particles: 12, reason: "capacity" });
  });

  test("a jump visits earlier births before sorting simultaneous ones by priority", () => {
    const { app, particles, emitter } = setup();
    const existing = Math.floor(DEFAULT_BUDGETS.high * 0.6) - 2;
    emitter(burst(existing, { max: existing, priority: "impact" }));
    app.frame(0);
    const early = particles.effects.inline(burst(1, { bursts: [{ at: 0.05, count: 1 }] }));
    const late = particles.effects.inline(burst(1));
    const ambient = particles.control(early, [{ priority: "ambient" }]);
    const blocked = particles.control(late, [{ priority: "ambient" }]);
    const impact = particles.control(late, [{ priority: "impact" }]);
    ambient.sample(0.3);
    blocked.sample(0.2);
    impact.sample(0.2);
    particles.flushControls();
    expect(ambient.particles).toBe(1);
    expect(impact.particles).toBe(1);
    expect(blocked).toMatchObject({ dropped: 1, reason: "priority" });
  });

  test("global clear synchronously cancels pending owners, even before their first particle", () => {
    const { particles, emitter } = setup();
    const entity = emitter(burst(1));
    let clears = 0;
    const unsubscribe = particles.onClear(() => clears++);
    particles.clear(entity);
    expect(clears).toBe(0);
    particles.clear();
    expect(clears).toBe(1);
    unsubscribe();
    particles.clear();
    expect(clears).toBe(1);
  });

  test("a stopped shard keeps its last heading even when no intermediate frame was drawn", () => {
    const { app, particles, all } = setup();
    const effect = particles.effects.inline(
      burst(1, { speed: 5, direction: 0.9, damping: 100, velocityStretch: 0.2 }),
    );
    const group = particles.control(effect, [{}]);
    group.sample(0.2);
    app.frame(0);
    expect(all()[0]!.rotation).toBeCloseTo(0.9);
  });

  test("one budget for an emitter, queued impacts and evenly reduced copies, even while hidden", () => {
    const { app, particles, emitter, all } = setup();
    const existing = DEFAULT_BUDGETS.high - 7;
    emitter(burst(existing, { max: existing, priority: "impact" }), {}, { x: -1 });
    app.frame(0);
    const fx = particles.effects.inline(burst(1, { max: 1, priority: "impact", speed: 10 }));
    const copies = Array.from({ length: 12 }, (_, i) => ({
      x: i,
      rotation: (i * Math.PI) / 6,
      seed: 1 + i,
    }));
    const ambient = particles.control(fx, [{ priority: "ambient" }]);
    ambient.sample(0);
    particles.burst(fx, { x: -2 });
    const ring = particles.control(fx, copies);
    ring.sample(0, false);
    app.frame(0);
    expect(ring).toMatchObject({ admitted: 6, particles: 6, dropped: 6, reason: "capacity" });
    expect(all().filter((p) => p.x === -1)).toHaveLength(existing);
    expect(particles.views.filter((v) => !v.visible)).toHaveLength(6);
    expect(ambient).toMatchObject({ admitted: 0, dropped: 1, reason: "capacity" });
    const blocked = particles.control(fx, copies);
    blocked.sample(0);
    ring.sample(0);
    app.frame(0.1);
    expect(blocked).toMatchObject({ admitted: 0, particles: 0, dropped: 12, reason: "capacity" });
    const shown = all().filter((p) => p.x >= 0);
    expect(shown.map((p) => p.x)).toEqual([0, 2, 4, 6, 8, 10]);
    expect(shown[3]!.vx).toBeCloseTo(-10);
    ring.cancel();
    ring.cancel();
    const reduced = particles.control(
      fx,
      copies.map((p) => ({ ...p, priority: "secondary" })),
    );
    reduced.sample(0);
    app.frame(0);
    expect(reduced).toMatchObject({ admitted: 0, dropped: 12, reason: "priority" });
    expect(all()).toHaveLength(existing + 1);
  });

  test("a fixed sample reproduces collision, lifted trails and a death child through a silent rewind", () => {
    const { app, particles, all } = setup();
    const fx = particles.effects.inline(
      burst(1, {
        max: 1,
        lifetime: 0.23,
        speed: [40, 60],
        trail: { seconds: 0.5, width: 3 },
        collision: { planes: [{ x: 3, y: 0, normal: [-1, 0] }], bounce: 1 },
        lift: { speed: 1, gravity: 20 },
        onDeath: { count: 2, effect: { max: 2, lifetime: 0.5, speed: [5, 10], spread: 1 } },
      }),
    );
    let contacts = 0;
    const play = (seed: number) =>
      particles.control(fx, [
        {
          seed,
          layer: 4,
          tint: 0xabc123,
          zIndex: 7,
          lift: { onGroundContact: () => contacts++ },
        },
      ]);
    const picture = () => ({
      particles: all(),
      ribbon: particles.views[0]?.trails?.mesh(1, 0)?.positions.slice(),
    });
    const atRate = (fps: number, seed = 4) => {
      const group = play(seed);
      for (let frame = 0; frame <= fps / 2; frame++) {
        group.sample(frame / fps);
        app.frame(1 / fps);
      }
      const result = picture();
      group.cancel();
      return result;
    };
    const reference = atRate(60);
    expect(reference.particles).toHaveLength(2);
    expect(reference.ribbon?.some((value) => value !== 0)).toBe(true);
    expect(atRate(30)).toEqual(reference);
    expect(atRate(120)).toEqual(reference);
    expect(atRate(60, 5)).not.toEqual(reference);

    const group = play(4);
    group.sample(0.5);
    app.frame(0.65);
    expect(picture()).toEqual(reference);
    expect(group.particles).toBe(2);
    for (const view of particles.views)
      expect(view).toMatchObject({ layer: 4, tint: 0xabc123, zIndex: 7 });
    group.sample(0.15, false);
    app.frame(0);
    expect(all()).toHaveLength(1);
    expect(all()[0]!.vx).toBeLessThan(0);
    expect(particles.views.every((view) => !view.visible)).toBe(true);
    group.sample(0.5);
    app.frame(0.3);
    expect(picture()).toEqual(reference);
    group.sample(1);
    app.frame(0);
    expect(particles.views).toHaveLength(0);
    group.sample(0);
    app.frame(1);
    expect(all()).toMatchObject([{ x: 0, y: 0 }]);
    expect(contacts).toBe(0);
  });

  test("a death frees the last slot for its child, including during a long frame", () => {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(particlesPlugin({ budget: { high: 1 } })),
    );
    const particles = app.get(Particles);
    const effect = particles.effects.inline(
      burst(1, {
        max: 1,
        priority: "impact",
        lifetime: 0.05,
        onDeath: { count: 1, effect: { max: 1, lifetime: 1, speed: 20 } },
      }),
    );
    const group = particles.control(effect, [{}]);
    group.sample(0.2);
    app.frame(0);
    const child = particles.views.flatMap(looks);
    expect(child[0]?.vx).toBe(20);
    group.sample(0);
    app.frame(0);
    expect(particles.views.flatMap(looks)[0]?.vx).toBe(0);
    group.sample(0.2);
    app.frame(0);
    expect(particles.views.flatMap(looks)).toEqual(child);
  });

  test("a prepared control pins the root and death chain across replacements and cancellation", async () => {
    const root = "fx/root.particle.json";
    const child = "fx/child.particle.json";
    const middle = burst(1, { lifetime: 0.02, onDeath: { effect: child, count: 1 } });
    const recipe = (speed: number) =>
      burst(1, { speed, lifetime: 0.05, onDeath: { effect: middle, count: 1 } });
    const { app, particles, all } = setup({ [root]: recipe(1), [child]: burst(1, { speed: 10 }) });
    const handle = particles.effects.file(root);
    await runTest(app.get(Assets).whenLoaded([handle]));
    const prepared = particles.prepareControl(handle);
    await particles.replaceEffect(root, recipe(2));
    await particles.replaceEffect(child, burst(1, { speed: 20 }));
    prepared([{}]).cancel();
    const original = prepared([{ layer: 7 }]);
    const edited = particles.control(handle, [{ layer: 8 }]);
    for (const group of [original, edited]) group.sample(0);
    app.frame(0);
    expect(all().map((p) => p.vx)).toEqual([1, 2]);
    for (const group of [original, edited]) group.sample(0.1);
    app.frame(0);
    expect(all().map((p) => p.vx)).toEqual([10, 20]);
    expect(particles.views.filter((v) => v.count > 0).map((v) => v.layer)).toEqual([7, 8]);
  });

  test("a rewind keeps the original child after a file replacement, a new play sees the edit", async () => {
    const path = "fx/ember.particle.json";
    const child = (speed: number) => ({ max: 1, lifetime: 1, loop: false, speed });
    const { app, particles, all } = setup({ [path]: child(10) });
    const effect = particles.effects.inline(
      burst(1, { lifetime: 0.05, onDeath: { effect: path, count: 1 } }),
    );
    await runTest(app.get(Assets).whenLoaded([effect]));
    const first = particles.control(effect, [{}]);
    first.sample(0.25);
    app.frame(0);
    expect(all()[0]!.vx).toBe(10);
    await particles.replaceEffect(path, child(20));
    first.sample(0.1);
    const second = particles.control(effect, [{}]);
    second.sample(0.1);
    app.frame(0);
    expect(all().map((p) => p.vx)).toEqual([10, 20]);
    first.cancel();
    app.frame(0);
    expect(all().map((p) => p.vx)).toEqual([20]);
  });

  test("validates before output, snapshots copies and clears queued and live groups on seek or shutdown", async () => {
    const scope = Scope.makeUnsafe();
    const app = buildTestApp(
      createApp().use(transformPlugin).use(assetsPlugin).use(particlesPlugin()),
      scope,
    );
    const particles = app.get(Particles);
    const effect = particles.effects.inline(burst(1, { speed: 60 }));
    expect(() => particles.control(effect, [{}, { speedScale: -1 }])).toThrow(
      /copies\[1\].*speedScale/,
    );
    const walls = particles.effects.inline(burst(1, { collision: { walls: true } }));
    expect(() => particles.control(walls, [{}])).toThrow(/collision.walls/);
    const options = { x: 8, seed: 51 };
    const active = particles.control(effect, [options]);
    options.x = 32;
    expect(() => active.sample(NaN)).toThrow(/seconds/);
    const queued = particles.control(effect, [{}]);
    active.sample(0.5);
    active.sample(STEP);
    app.frame(0.6);
    expect(particles.views.flatMap(looks)).toMatchObject([{ x: 9 }]);
    app.frame(0.6);
    expect(particles.views.flatMap(looks)).toMatchObject([{ x: 9 }]);
    app.notifyTimelineSeek(-2);
    expect(active.cancelled && queued.cancelled).toBe(true);
    active.sample(0);
    queued.sample(0);
    app.frame(0);
    expect(particles.views).toHaveLength(0);
    const last = particles.control(effect, [{}]);
    last.sample(0);
    app.frame(0);
    await runTest(Scope.close(scope, Exit.void));
    expect(last.cancelled).toBe(true);
    expect(particles.views).toHaveLength(0);
  });

  test("a corrected step keeps both same-key occurrences once without affecting simulation", () => {
    const hit = defineEvent("Hit", () => ({ key: 1 }));
    const run = (enabled: boolean) => {
      const { app, particles, world, all } = setup(undefined, [
        {
          name: "hits",
          build(b) {
            b.event(hit).system("update", "hits", (app) => (world) => {
              if (app.stepIndex !== 1) return;
              world.events.alloc(hit);
              world.events.alloc(hit);
            });
          },
        },
      ]);
      const effect = particles.effects.inline(burst(1));
      const plays: ControlledBurst[] = [];
      app.onceEvent(
        hit,
        (ev) => ev.key,
        (_, step, nth) => {
          if (!enabled) return;
          const group = particles.control(effect, [{ x: nth, seed: step * 10 + nth }]);
          group.sample(0);
          plays.push(group);
        },
      );
      app.step();
      const past = world.snapshot();
      app.stepN(2);
      app.frame(0);
      world.restore(past);
      app.stepN(2);
      app.frame(0);
      expect(all().map((p) => p.x)).toEqual(enabled ? [1, 2] : []);
      particles.clear();
      expect(plays.every((play) => play.cancelled)).toBe(true);
      return world.stateHash();
    };
    expect(run(true)).toBe(run(false));
  });
});

describe("emission", () => {
  test("a rate emits the same number at any frame rate", () => {
    for (const fps of [20, 60, 144]) {
      const { emitter, run, all } = setup();
      emitter({ max: 500, lifetime: 10, rate: 50 });
      run(2, fps);
      expect(Math.abs(all().length - 100)).toBeLessThanOrEqual(1);
    }
  });

  test("bursts come once per cycle and one-shot effects end", () => {
    const { emitter, run, all } = setup();
    emitter({
      max: 500,
      lifetime: 100,
      duration: 0.5,
      bursts: [{ at: 0.1, count: 3, times: 2, every: 0.2 }],
    });
    run(0.45);
    expect(all()).toHaveLength(6);
    run(0.5);
    expect(all()).toHaveLength(12);

    const once = setup();
    const done: number[] = [];
    once.particles.onFinished((e) => done.push(e));
    const e = once.emitter(burst(5, { lifetime: 0.3, duration: 0.1 }));
    once.run(0.2);
    expect(once.all()).toHaveLength(5);
    once.run(1);
    expect(once.all()).toHaveLength(0);
    expect(done).toEqual([e]);
    once.world.setField(e, ParticleEmitter, "restart", 1);
    once.run(0.1);
    expect(once.all()).toHaveLength(5);
  });

  test("a one-shot effect ends when its last burst is out and its particles are gone, not at its duration", () => {
    const { particles, emitter, run } = setup();
    const done: number[] = [];
    particles.onFinished((e) => done.push(e));
    const twice = {
      ...burst(2, { lifetime: 0.1 }),
      bursts: [
        { at: 0, count: 2 },
        { at: 0.5, count: 2 },
      ],
    };
    particles.burst(particles.effects.inline(burst(2, { lifetime: 0.1 })));
    particles.burst(particles.effects.inline(twice));
    const e = emitter(burst(2, { lifetime: 0.1 }));
    const later = emitter(twice);
    run(0.2);
    expect(done).toEqual([e]);
    // The burst with a second burst still to come is still there, empty for now.
    const shots = () => particles.views.filter((v) => v.entity !== e && v.entity !== later);
    expect(shots().map((v) => v.count)).toEqual([0]);
    run(0.35);
    expect(shots().map((v) => v.count)).toEqual([2]);
    run(0.2);
    expect(done).toEqual([e, later]);
    expect(shots()).toHaveLength(0);
  });

  test("never more than max, and prewarm starts in full swing", () => {
    const { emitter, run, all } = setup();
    emitter({ max: 40, lifetime: 1, rate: 1000 });
    run(0.5);
    expect(all()).toHaveLength(40);
    const warm = setup();
    warm.emitter({ max: 100, lifetime: 1, prewarm: 2 });
    warm.run(STEP);
    expect(warm.all().length).toBeGreaterThan(90);
  });

  test("a moving emitter leaves an even trail, also when frames are long", () => {
    const { world, emitter, run, all } = setup();
    const e = emitter({ max: 500, lifetime: 100, rate: 200 });
    run(0.1);
    const before = all().length;
    world.setField(e, Transform2D, "x", 100);
    run(0.1, 30);
    const xs = all()
      .slice(before)
      .map((p) => p.x)
      .filter((x) => x > 0 && x < 100);
    expect(xs.length).toBeGreaterThan(2);
    expect(new Set(xs.map((x) => Math.round(x))).size).toBe(xs.length);
  });

  test("every shape emits inside itself and outward means away from it", () => {
    const at = (shape: ParticleEffectDef["shape"]) => {
      const { emitter, run, all } = setup();
      emitter(burst(200, { shape, outward: true, speed: 0.001 }));
      run(STEP);
      const list = all();
      expect(list).toHaveLength(200);
      return list;
    };
    for (const p of at({ kind: "circle", radius: 10, inner: 8 })) {
      expect(Math.hypot(p.x, p.y)).toBeGreaterThan(7.99);
      expect(Math.hypot(p.x, p.y)).toBeLessThan(10.01);
      expect(p.x * p.vx + p.y * p.vy).toBeGreaterThan(0);
    }
    const sides = new Set<string>();
    for (const p of at({ kind: "rect", width: 20, height: 10, edge: true })) {
      const onX = Math.abs(Math.abs(p.x) - 10) < 0.01;
      const onY = Math.abs(Math.abs(p.y) - 5) < 0.01;
      expect(onX || onY).toBe(true);
      expect(p.x * p.vx + p.y * p.vy).toBeGreaterThan(0);
      sides.add(`${Math.sign(Math.round(p.vx * 1e6))},${Math.sign(Math.round(p.vy * 1e6))}`);
    }
    expect(sides.size).toBe(4);
    // A clockwise square around the origin.
    const square = at({ kind: "line", points: [-5, -5, 5, -5, 5, 5, -5, 5], closed: true });
    for (const p of square) {
      expect(Math.max(Math.abs(p.x), Math.abs(p.y))).toBeCloseTo(5, 2);
      expect(p.x * p.vx + p.y * p.vy).toBeGreaterThan(0);
    }
    const spots = at({ kind: "points", points: [10, 0, 0, 20], normals: [0, -2, -3, 0] });
    const [right, below] = [spots.filter((p) => p.x > 5), spots.filter((p) => p.x <= 5)];
    for (const list of [right, below]) expect(list.length).toBeGreaterThan(60);
    for (const p of right) expect([p.vx, p.vy]).toEqual([0, Math.fround(-0.001)]);
    for (const p of below) expect([p.vx, p.vy]).toEqual([Math.fround(-0.001), 0]);
  });
});

describe("motion", () => {
  const one = (more: Partial<ParticleEffectDef>, seconds: number, rotation = 0) => {
    const { emitter, run, all } = setup();
    emitter(burst(1, more), {}, { rotation });
    run(seconds);
    return all()[0]!;
  };

  test("speed, gravity and damping", () => {
    expect(one({ speed: 60 }, 1).x).toBeCloseTo(60, 3);
    expect(one({ speed: 60 }, 1, Math.PI / 2).y).toBeCloseTo(60, 3);
    const fallen = one({ gravity: [0, 100] }, 1);
    expect(fallen.vy).toBeCloseTo(100, 1);
    expect(fallen.y).toBeGreaterThan(49);
    expect(fallen.y).toBeLessThan(52);
    expect(one({ speed: 60, damping: 60 }, 2).vx).toBe(0);
  });

  test("orbit keeps the distance and a quarter turn takes a quarter of the time", () => {
    const p = one({ shape: { kind: "line", points: [10, 0, 10, 0.001] }, orbit: 1 }, 0.25);
    expect(p.x).toBeCloseTo(0, 1);
    expect(p.y).toBeCloseTo(10, 1);
  });

  test("turbulence spreads particles without clumping, and drifting whirls change the way they take", () => {
    const places = (def: Partial<ParticleEffectDef>) => {
      const { emitter, run, all } = setup();
      const shape = { kind: "rect", width: 400, height: 400 } as const;
      emitter(burst(200, { shape, ...def }));
      run(4);
      return all();
    };
    const still = places({});
    const blown = places({ turbulence: { strength: 50, size: 80 } });
    const moved = blown.map((p, i) => Math.hypot(p.x - still[i]!.x, p.y - still[i]!.y));
    expect(Math.max(...moved)).toBeGreaterThan(20);
    // At most 50 units a second for 4 seconds.
    expect(Math.max(...moved)).toBeLessThanOrEqual(200.5);
    // Seen in cells of 100 units, none runs empty.
    const cells = new Set(
      blown.map((p) => `${Math.floor((p.x + 200) / 100)},${Math.floor((p.y + 200) / 100)}`),
    );
    for (let x = 0; x < 4; x++) for (let y = 0; y < 4; y++) expect(cells).toContain(`${x},${y}`);
    const drifting = places({ turbulence: { strength: 50, size: 80, drift: [40, 0] } });
    expect(drifting[0]!.x).not.toBeCloseTo(blown[0]!.x, 0);
  });

  test("attractors pull within their radius, turned and scaled with the emitter, or push", () => {
    const pulled = (strength: number, y: number, at: object = {}) => {
      const { emitter, run, all } = setup();
      emitter(burst(1, { attractors: [{ x: 0, y, strength, radius: 100 }] }), {}, at);
      run(0.5);
      return all()[0]!;
    };
    expect(pulled(100, 50).y).toBeGreaterThan(3);
    expect(pulled(-100, 50).y).toBeLessThan(-3);
    expect(pulled(100, 101)).toMatchObject({ x: 0, y: 0 });
    // A quarter turn puts it to the left.
    expect(pulled(100, 50, { rotation: Math.PI / 2 }).x).toBeLessThan(-3);
    // At twice the size it is 160 away and reaches 200.
    expect(pulled(100, 80, { scaleX: 2, scaleY: 2 }).y).toBeGreaterThan(1);
  });

  test("walls in the emitter's units stop, bounce or end particles, turned with it", () => {
    const floor = { planes: [{ x: 20, y: 0, normal: [-1, 0] as const }] };
    const bounced = one({ speed: 100, collision: { ...floor, bounce: 1 } }, 0.5);
    expect(bounced.vx).toBeCloseTo(-100, 3);
    const turned = one({ speed: 100, collision: { ...floor, bounce: 0 } }, 1, Math.PI / 2);
    expect([turned.x, turned.y].map(Math.round).map(Math.abs)).toEqual([0, 20]);
    expect(one({ speed: 100, collision: { ...floor, kill: true } }, 0.5)).toBeUndefined();
  });

  test("local particles move with the emitter, world ones stay", () => {
    for (const space of ["local", "world"] as const) {
      const { world, particles, emitter, run, all } = setup();
      const e = emitter(burst(1, { space }));
      run(0.1);
      world.setField(e, Transform2D, "x", 50);
      run(0.1);
      expect(all()[0]!.x + particles.views[0]!.matrix.tx).toBeCloseTo(space === "local" ? 50 : 0);
    }
  });

  test("a fixed rate moves in steps", () => {
    const { emitter, run, all } = setup();
    emitter(burst(1, { speed: 60, fps: 10 }));
    const seen = new Set<number>();
    for (let i = 0; i < 60; i++) {
      run(STEP);
      const p = all()[0];
      if (p) seen.add(p.x);
    }
    expect(seen.size).toBeGreaterThan(7);
    expect(seen.size).toBeLessThanOrEqual(10);
  });
});

test("size, colour and frame follow the particle's life", () => {
  const { emitter, run, all } = setup();
  emitter(
    burst(1, {
      lifetime: 1,
      scale: {
        min: 2,
        curve: [
          { t: 0, v: 1 },
          { t: 1, v: 0 },
        ],
      },
      scaleY: 3,
      color: [
        { t: 0, color: "#ff0000" },
        { t: 1, color: "#0000ff00" },
      ],
      textures: [0, 1, 2, 3].map((i) => regionPath("sheet.png", 8 * i, 0, 8, 8)),
    }),
    { tint: 0x00ff00 },
  );
  run(0.5);
  const p = all()[0]!;
  expect(p.scaleX).toBeCloseTo(1, 1);
  expect(p.scaleY).toBeCloseTo(3, 1);
  expect(p.color >>> 24).toBeGreaterThan(120);
  expect(p.color >>> 24).toBeLessThan(136);
  expect(p.color & 0xff).toBeLessThan(136);
  expect(p.frame).toBe(2);
});

describe("trails", () => {
  /** The corners of every triangle that covers something. */
  const triangles = (view: ParticleView) => {
    const mesh = view.trails?.mesh(1, 0);
    if (!mesh) return [];
    const { positions, indices } = mesh;
    const out: { x: number; y: number }[][] = [];
    for (let i = 0; i < indices.length; i += 3) {
      const corners = Array.from(indices.subarray(i, i + 3), (v) => ({
        x: positions[2 * v]!,
        y: positions[2 * v + 1]!,
      }));
      const [a, b, c] = corners as [
        { x: number; y: number },
        { x: number; y: number },
        { x: number; y: number },
      ];
      if (Math.abs((b.x - a.x) * (c.y - a.y) - (c.x - a.x) * (b.y - a.y)) > 1e-3) out.push(corners);
    }
    return out;
  };
  const spread = (list: readonly number[]) => Math.max(...list) - Math.min(...list);

  test("a trail reaches back as far as its particle came in that time", () => {
    const { emitter, run, particles } = setup();
    emitter(burst(1, { speed: 100, trail: { seconds: 0.2, width: 4 } }));
    run(1);
    const corners = triangles(particles.views[0]!).flat();
    expect(spread(corners.map((p) => p.x))).toBeCloseTo(20, 0);
    expect(Math.max(...corners.map((p) => p.x))).toBeCloseTo(100, 0);
    expect(spread(corners.map((p) => p.y))).toBeCloseTo(4, 0);
  });

  test("when an older particle ends, its trail runs out and the others keep theirs", () => {
    const { emitter, run, particles } = setup();
    // Both fly to the right, on paths 1000 apart; whichever ends first frees a row.
    emitter(
      burst(40, {
        lifetime: [0.3, 1],
        speed: 100,
        shape: { kind: "points", points: [0, 0, 0, 1000] },
        trail: { seconds: 0.2, width: 4 },
      }),
    );
    let seen = 0;
    for (let i = 0; i < 70; i++) {
      run(STEP);
      const view = particles.views[0];
      for (const corners of view ? triangles(view) : []) {
        expect(spread(corners.map((p) => p.y))).toBeLessThan(10);
        seen++;
      }
    }
    expect(seen).toBeGreaterThan(1000);
    // Every particle has ended by now, the last trail has not.
    expect(particles.views[0]?.count).toBe(0);
    run(0.25);
    expect(particles.views[0] && triangles(particles.views[0])).toEqual([]);
  });
});

describe("lifetimes of emitters", () => {
  test("particles finish after their entity is gone, and then nothing is left to draw", () => {
    const { world, particles, emitter, run, all } = setup();
    const e = emitter({ max: 50, lifetime: 0.5 });
    run(0.5);
    const alive = all().length;
    world.destroyImmediate(e);
    run(0.1);
    expect(all().length).toBeGreaterThan(0);
    expect(all().length).toBeLessThan(alive);
    run(0.6);
    expect(particles.views).toHaveLength(0);
  });

  test("a second effect starts where particles end; effects starting each other forever are an error", async () => {
    const { emitter, run, all } = setup();
    emitter(
      burst(3, {
        lifetime: 0.1,
        speed: 100,
        onDeath: { effect: { max: 99, lifetime: 5, rate: 0 }, count: 4 },
      }),
    );
    run(0.3);
    expect(all()).toHaveLength(12);
    for (const p of all()) expect(p.x).toBeGreaterThan(5);

    const loop = setup({
      "a.json": { max: 5, lifetime: 0.01, rate: 100, onDeath: { effect: "a.json", count: 1 } },
    });
    const e = loop.world.spawn();
    addTransform(loop.world, e);
    loop.world.add(e, ParticleEmitter, { effect: loop.particles.effects.file("a.json") });
    await runTest(loop.app.get(Assets).whenLoaded());
    expect(() => loop.run(1)).toThrow("loop");
  });

  test("a rollback continues the same particles instead of starting them again", () => {
    const { app, world, emitter, run, all } = setup();
    app.step();
    const before = world.snapshot();
    const spawn = () => emitter(burst(7));
    const first = spawn();
    run(0.1);
    world.restore(before);
    expect(spawn()).toBe(first);
    run(0.1);
    expect(all()).toHaveLength(7);
  });

  test("playing them does not change the simulation", () => {
    const hash = (frames: boolean) => {
      const { app, world, emitter } = setup();
      emitter({ max: 50, lifetime: 1, speed: [5, 50] });
      for (let i = 0; i < 30; i++) {
        app.step();
        if (frames) app.frame(0);
      }
      return world.stateHash();
    };
    expect(hash(true)).toBe(hash(false));
  });
});

describe("SimParticles", () => {
  const EMBERS: ParticleEffectDef = {
    max: 40,
    lifetime: [0.3, 0.9],
    prewarm: 0.2,
    shape: { kind: "circle", radius: 12 },
    spread: Math.PI,
    speed: [20, 90],
    gravity: [0, 60],
    radial: [-40, 10],
    tangential: 15,
    damping: {
      min: 5,
      max: 20,
      curve: [
        { t: 0, v: 0 },
        { t: 1, v: 1, ease: "quadIn" },
      ],
    },
    orbit: [-0.2, 0.2],
    turbulence: { strength: [10, 40], size: 50, drift: [30, 5] },
    attractors: [{ x: 0, y: -40, strength: 200, radius: 60 }],
    spin: [-3, 3],
    collision: { planes: [{ x: 0, y: 30, normal: [0, -1] }], bounce: 0.6, friction: 0.1 },
  };

  function simulate(seedEffect: ParticleEffectDef = EMBERS) {
    const s = setup();
    const effect = s.particles.effects.inline(seedEffect);
    const spawn = (x: number) => {
      const e = s.world.spawn();
      addTransform(s.world, e, { x, rotation: 0.3 });
      s.world.add(e, SimParticles, { effect });
      return e;
    };
    const positions = (e: number) => {
      const out: number[] = [];
      eachSimParticle(s.world, e as ReturnType<typeof spawn>, (p) => {
        out.push(p.x, p.y);
      });
      return out;
    };
    return { ...s, spawn, positions };
  }

  test("replays bit for bit from a snapshot, also after another emitter was removed", () => {
    const { app, world, spawn, positions } = simulate();
    const gone = spawn(-50);
    const e = spawn(100);
    app.stepN(25);
    const snapshot = world.snapshot();
    const play = () => {
      app.stepN(10);
      world.setField(e, Transform2D, "x", 130);
      world.destroyImmediate(gone);
      app.stepN(60);
      return { hash: world.stateHash(), positions: positions(e) };
    };
    const first = play();
    expect(first.positions.length).toBeGreaterThan(20);
    // What the presentation does in between must not matter.
    app.frame(0.004);
    world.restore(snapshot);
    expect(play()).toEqual(first);
  });

  test("two fresh worlds agree, another seed does not", () => {
    const hash = (seed: number) => {
      const { app, world, spawn } = simulate();
      world.rng.seed(seed);
      spawn(0);
      app.stepN(90);
      return world.stateHash();
    };
    expect(hash(1)).toBe(hash(1));
    expect(hash(1)).not.toBe(hash(2));
  });

  test("gameplay can read particles and end them", () => {
    const { app, world, spawn, positions } = simulate(burst(10, { max: 10 }));
    const e = spawn(0);
    app.step();
    expect(positions(e)).toHaveLength(20);
    let visited = 0;
    eachSimParticle(world, e, () => ++visited > 4);
    app.step();
    expect(positions(e)).toHaveLength(12);
  });

  test.each([
    ["turbulence", { turbulence: { strength: 100, size: 80 } }],
    ["orbit", { orbit: 0.5, shape: { kind: "circle", radius: 60, inner: 60 } }],
  ] as const)("moves as evenly between steps with %s as with a speed", (_, more) => {
    const { app, particles, spawn } = simulate(burst(1, { max: 1, ...more }));
    spawn(0);
    app.stepN(30);
    const moved: number[] = [];
    let last: { x: number; y: number } | undefined;
    for (let i = 0; i < 40; i++) {
      app.frame(STEP / 4);
      const [now] = particles.views.flatMap(looks);
      if (last) moved.push(Math.hypot(now!.x - last.x, now!.y - last.y));
      last = now;
    }
    expect(Math.min(...moved)).toBeGreaterThan(0.5 * Math.max(...moved));
  });

  test("the speed of the component also counts for drifting turbulence", () => {
    const end = (speed: number) => {
      const turbulence = { strength: 40, size: 80, drift: [60, 0] } as const;
      const { app, world, spawn, positions } = simulate(burst(1, { max: 1, turbulence }));
      const e = spawn(0);
      world.setField(e, SimParticles, "speed", speed);
      app.stepN(120 / speed);
      return positions(e)[0]!;
    };
    expect(Math.abs(end(2) - end(1))).toBeLessThan(1);
  });

  test("effects it cannot play are errors that name the entity", () => {
    const { app, spawn } = simulate({ max: 100, lifetime: 1 });
    const e = spawn(0);
    expect(() => app.step()).toThrow(`entity ${e}: SimParticles can hold 64`);
    const missing = setup({ "later.json": EMBERS });
    const m = missing.world.spawn();
    addTransform(missing.world, m);
    missing.world.add(m, SimParticles, { effect: missing.particles.effects.file("later.json") });
    expect(() => missing.app.step()).toThrow(
      `entity ${m}: SimParticles cannot play: "later.json" is not loaded yet`,
    );
  });
});

test("a bad effect names the field", () => {
  const { particles } = setup();
  const bad = (def: object) => () => particles.effects.inline(def as ParticleEffectDef);
  expect(bad({ max: 1, lifetime: 1, sped: 3 })).toThrow('unknown field "sped"');
  expect(bad({ max: 1, lifetime: 0 })).toThrow("lifetime: expected a number from 0.001");
  expect(bad({ max: 1, lifetime: 1, onDeath: { effect: { max: 1 }, count: 1 } })).toThrow(
    "onDeath.effect.lifetime",
  );
});

describe("images of effects", () => {
  const FILES = {
    "a.json": { max: 8, lifetime: 1, textures: ["a.png"] },
    "same.json": { max: 1, lifetime: 1, textures: ["a.png"] },
    "b.json": { max: 1, lifetime: 1, textures: ["b.png"], onDeath: { effect: "a.json", count: 1 } },
  };

  test.each([
    ["without a renderer", []],
    ["with one that draws nothing", [headlessRender()]],
  ])("%s, a textured effect loads and simulates", async (_, plugins) => {
    const { app, world, particles } = setup(FILES, plugins);
    const e = world.spawn();
    addTransform(world, e);
    world.add(e, SimParticles, { effect: particles.effects.file("a.json") });
    await runTest(app.get(Assets).whenLoaded());
    for (let i = 0; i < 30; i++) app.step();
    expect(world.getField(e, SimParticles, "count")).toBeGreaterThan(0);
  });

  /** A game whose renderer waits for `bytes` with every image. `early` runs before the renderer has started. */
  function withImages(
    early: (effects: ParticleEffects) => number[],
    bytes: Effect.Effect<Uint8Array<ArrayBuffer>, PlatformError>,
  ) {
    let handles: number[] = [];
    const game: Plugin = {
      name: "game",
      requires: ["particles"],
      build: (b) => b.startup((app) => (handles = early(app.get(Particles).effects))),
    };
    const asked: string[] = [];
    const platform = {
      fetchBytes(path: string) {
        asked.push(path);
        return bytes;
      },
      fetchText: () => Effect.fail(new PlatformError({ detail: "no text files here" })),
      texturePath: (path: string) => path,
    };
    const { app } = setup(FILES, [game, headlessRender({ platform })]);
    return { assets: app.get(Assets), handles, asked };
  }

  /** The first bytes of a PNG of 8 x 8. */
  const PNG = new Uint8Array(33);
  PNG.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(PNG.buffer).setUint32(16, 8);
  new DataView(PNG.buffer).setUint32(20, 8);

  const shared = (max: number) => ({ max, lifetime: 1, textures: ["a.png"] });
  test.each<[string, (effects: ParticleEffects) => number[]]>([
    ["files", (effects) => [effects.file("a.json"), effects.file("same.json")]],
    ["code", (effects) => [effects.inline(shared(1)), effects.inline(shared(2))]],
  ])(
    "waiting for one of two effects from %s waits for the image they share, also if they came before the renderer",
    async (_, early) => {
      await runTest(
        Effect.gen(function* () {
          const image = yield* Deferred.make<Uint8Array<ArrayBuffer>, PlatformError>();
          const { assets, handles } = withImages(early, Deferred.await(image));
          const done: number[] = [];
          const fibers = yield* Effect.forEach(handles, (effect) =>
            assets.whenLoaded([effect]).pipe(
              Effect.tap(() => Effect.sync(() => void done.push(effect))),
              Effect.forkScoped,
            ),
          );
          for (let i = 0; i < 6; i++) yield* Effect.yieldNow;
          expect(handles.map((effect) => assets.status(effect).state)).toEqual([
            "loaded",
            "loaded",
          ]);
          expect(done).toEqual([]);
          yield* Deferred.succeed(image, PNG);
          yield* Effect.forEach(fibers, Fiber.join);
        }),
      );
    },
  );

  test("waiting for an effect waits for the images of the one that follows it", async () => {
    const early = (effects: ParticleEffects) => [effects.file("b.json")];
    const { assets, handles, asked } = withImages(early, Effect.succeed(PNG));
    await runTest(assets.whenLoaded(handles));
    expect(asked.slice().sort()).toEqual(["a.png", "b.png"]);
  });
});

/** A game that emits effects from a system; `effect` is the handle of `def`. */
function withHits(
  def: ParticleEffectDef,
  script: (world: World, step: number, effect: number) => void,
  plugins: readonly AnyPlugin[] = [],
) {
  let effect = 0;
  const game: Plugin = {
    name: "game",
    build: (b) =>
      b.system("update", "game.hits", (app) => (world) => script(world, app.stepIndex, effect)),
  };
  const s = setup(undefined, [...plugins, game]);
  effect = s.particles.effects.inline(def);
  return s;
}

describe("one-off effects", () => {
  const SPARKS = burst(40, { lifetime: 1 });

  test("a short flash shows in the frame of its step, also when the effect moves in steps", () => {
    for (const fps of [undefined, 15]) {
      const flash = { ...SPARKS, lifetime: 0.05, fps };
      const { app, all } = withHits(flash, (world, step, sparks) => {
        if (step === 0) emitEffect(world, sparks, { key: 1 });
      });
      app.step();
      app.frame(0);
      expect(all()).toHaveLength(40);
    }
  });

  test("a rollback shows a hit once where it was first seen, and a second target the correction adds", () => {
    let corrected = false;
    const { app, world, all } = withHits(SPARKS, (world, step, sparks) => {
      if (step !== 2) return;
      emitEffect(world, sparks, { key: 1, x: corrected ? -25 : -20 });
      if (corrected) emitEffect(world, sparks, { key: 2, x: 20 });
    });
    const countAt = (x: number) => all().filter((p) => p.x === x).length;
    app.step();
    const past = world.snapshot();
    app.stepN(4);
    app.frame(0);
    expect(countAt(-20)).toBe(40);

    corrected = true;
    world.restore(past);
    app.stepN(4);
    app.frame(0);
    expect([countAt(-20), countAt(-25), countAt(20)]).toEqual([40, 0, 40]);
  });

  test("a hit that only happens in the corrected steps still plays", () => {
    let hit = false;
    const { app, world, all } = withHits(SPARKS, (world, step, sparks) => {
      if (step === 2 && hit) emitEffect(world, sparks, { key: 1 });
    });
    app.step();
    const past = world.snapshot();
    app.stepN(4);
    app.frame(0);
    expect(all()).toHaveLength(0);

    hit = true;
    world.restore(past);
    app.stepN(4);
    app.frame(0);
    expect(all()).toHaveLength(40);
  });

  test("a jump in a replay plays nothing that has already ended", () => {
    const { app, all } = withHits(burst(40, { lifetime: 0.2 }), (world, step, sparks) => {
      if (step === 30 || step === 58) emitEffect(world, sparks, { key: step });
    });
    app.stepN(60);
    app.frame(0);
    const shown = all();
    expect(shown).toHaveLength(40);
    expect(shown.every((p) => p.x === 0)).toBe(true);
  });

  test("clearing removes them, and the next frame goes on", () => {
    const { app, particles, all } = withHits(SPARKS, (world, step, sparks) => {
      if (step < 2) emitEffect(world, sparks, { key: step });
    });
    app.stepN(2);
    app.frame(0);
    expect(all()).toHaveLength(80);
    particles.clear();
    app.frame(STEP);
    expect(all()).toHaveLength(0);
  });

  test("an effect that loops is an error", () => {
    const { app } = withHits({ max: 10, lifetime: 1 }, (world, step, effect) => {
      if (step === 0) emitEffect(world, effect);
    });
    app.step();
    expect(() => app.frame(0)).toThrow(/loops/);
  });
});

describe("for editors", () => {
  test("one emitter plays while the rest stands still, and the game does not hear of its end", () => {
    const { app, particles, emitter, all } = setup();
    const done: number[] = [];
    particles.onFinished((e) => done.push(e));
    const rate = { max: 50, lifetime: 0.2, duration: 0.5, rate: 40, loop: false };
    const chosen = emitter(rate);
    emitter(rate, {}, { x: 500 });
    let most = 0;
    let frames = 0;
    while (particles.play(chosen, STEP) && ++frames < 100) {
      app.frame(0);
      most = Math.max(most, all().length);
      expect(all().every((p) => p.x === 0)).toBe(true);
    }
    expect(most).toBe(8);
    expect(frames).toBeLessThan(50);
    expect([done, app.stepIndex]).toEqual([[], 0]);

    particles.clear(chosen);
    for (let i = 0; i < 12; i++) {
      particles.play(chosen, STEP);
      app.frame(0);
    }
    expect(all().length).toBeGreaterThan(5);
  });

  test("before the first step, nothing is left where an emitter was", () => {
    const { app, world, emitter, all } = setup();
    const e = emitter({ max: 50, lifetime: 1, rate: 20, prewarm: 1 });
    app.frame(0);
    expect(all().length).toBeGreaterThan(10);
    // Like an editor that brings the World to a changed document.
    for (const matrix of [GlobalTransform2D, PrevGlobalTransform2D]) {
      world.setField(e, matrix, "tx", 500);
    }
    app.frame(0);
    expect(all().length).toBeGreaterThan(10);
    expect(all().every((p) => p.x === 500)).toBe(true);
    world.destroyImmediate(e);
    app.frame(0);
    expect(all()).toHaveLength(0);
  });

  test("an effect with the needed limit leaves out no particle, and with one less it does", () => {
    const effects: ParticleEffectDef[] = [
      { max: 1, lifetime: 1.1, rate: 5 },
      { max: 1, lifetime: [0.3, 0.5], rate: 30, duration: 0.2, loop: false },
      { max: 1, lifetime: 0.5, loop: false, bursts: [{ at: 0, count: 4, times: 5, every: 0.2 }] },
      { max: 1, lifetime: 0.5, loop: false, bursts: [{ at: 0, count: 2, times: 5, every: 0 }] },
      {
        max: 1,
        lifetime: 2.5,
        bursts: [
          { at: 0.9, count: 3 },
          { at: 0.1, count: 2 },
        ],
      },
    ];
    const peak = (def: ParticleEffectDef) => {
      const { emitter, run, all } = setup();
      emitter(def);
      let most = 0;
      for (let i = 0; i < 400; i++) {
        run(STEP);
        most = Math.max(most, all().length);
      }
      return most;
    };
    expect(effects.map(neededMax)).toEqual([6, 6, 12, 10, 15]);
    for (const def of effects) {
      const needed = neededMax(def);
      expect(peak({ ...def, max: 200 })).toBe(needed);
      expect(peak({ ...def, max: needed - 1 })).toBe(needed - 1);
    }
    // One ends just when the next one starts, which rounding can turn around.
    const exact = { max: 200, lifetime: 1.2, rate: 5 };
    expect(peak(exact)).toBeLessThanOrEqual(neededMax(exact));
    // Its rate follows from the limit.
    expect(neededMax({ max: 9, lifetime: [1, 3] })).toBe(9);
  });
});

describe("particle budget", () => {
  const presentation = (views: readonly ParticleView[]) =>
    views.reduce((sum, view) => sum + view.count, 0);

  test("ordinary trails and a controlled burst share points until the last tail expires", () => {
    const { app, particles } = setup(undefined, [headlessRender()]);
    app.get(Render).setQuality("low");
    const handle = particles.effects.inline(
      burst(150, {
        lifetime: 0.2,
        priority: "impact",
        trail: { seconds: 0.2, width: 1, points: 64 },
      }),
    );
    particles.burst(handle);
    app.frame(0);
    const ring = particles.control(handle, [{ seed: 7 }]);
    ring.sample(0);
    app.frame(0);
    expect(ring).toMatchObject({
      particles: 150,
      trailPoints: 106 * 64,
      omittedTrails: 44,
      reason: "trailPoints",
    });
    expect(app.get(Render).effectUsage.trailPoints).toBe(16_384);
    ring.sample(0.5);
    app.frame(0.5);
    expect(ring.trailPoints).toBe(0);
    expect(app.get(Render).effectUsage.trailPoints).toBe(0);
    ring.sample(0);
    app.frame(0);
    expect(ring).toMatchObject({ particles: 150, trailPoints: 150 * 64, omittedTrails: 0 });
  });

  test("asking for 5000 particles stays within the budget of every quality tier", () => {
    for (const tier of ["low", "medium", "high"] as const) {
      const { app, emitter, particles } = withHits(
        burst(100, { lifetime: 2, priority: "impact" }),
        (world, step, effect) => {
          for (let key = 0; key < 25; key++) emitEffect(world, effect, { key: step * 100 + key });
        },
        [headlessRender()],
      );
      app.get(Render).setQuality(tier);
      for (let i = 0; i < 10; i++) emitter({ max: 250, lifetime: 2, rate: 1000 });
      let most = 0;
      for (let frame = 0; frame < 30; frame++) {
        app.frame(STEP);
        most = Math.max(most, presentation(particles.views));
      }
      expect(most).toBeLessThanOrEqual(DEFAULT_BUDGETS[tier]);
      expect(most).toBeGreaterThan(DEFAULT_BUDGETS[tier] * 0.9);
    }
  });

  test("ambient particles leave room for impacts, and a secondary effect that does not fit is left out whole", () => {
    let next: "impact" | "secondary" | undefined;
    const { app, emitter, particles } = withHits(
      burst(100, { lifetime: 2 }),
      (world, _step, effect) => {
        if (next) emitEffect(world, effect, { priority: next, key: next === "impact" ? 1 : 2 });
        next = undefined;
      },
      [headlessRender()],
    );
    app.get(Render).setQuality("low");
    const ambient = { max: 2000, lifetime: 5, rate: 5000, priority: "ambient" } as const;
    const torch = emitter(ambient);
    const run = (frames: number) => {
      for (let i = 0; i < frames; i++) app.frame(STEP);
    };
    const countOf = (e?: EntityId) =>
      presentation(particles.views.filter((view) => (view.entity === e) === (e !== undefined)));
    run(20);
    expect(countOf(torch)).toBe(DEFAULT_BUDGETS.low * 0.6);

    next = "impact";
    run(2);
    expect(presentation(particles.views)).toBe(DEFAULT_BUDGETS.low * 0.6 + 100);

    next = "secondary";
    run(2);
    expect(presentation(particles.views)).toBe(DEFAULT_BUDGETS.low * 0.6 + 100);
  });

  test("in one step, impacts come first and the rest fit as whole effects", () => {
    const { app, all } = withHits(
      burst(100, { lifetime: 2 }),
      (world, step, effect) => {
        if (step !== 0) return;
        for (let key = 0; key < 8; key++) emitEffect(world, effect, { key });
        emitEffect(world, effect, { key: 8, priority: "impact" });
      },
      [headlessRender()],
    );
    app.get(Render).setQuality("low");
    app.step();
    app.frame(0);
    // An impact of 100, then four whole ones of the 85% that `secondary` may fill.
    expect(all()).toHaveLength(500);
  });

  test("SimParticles and the state hash are the same on every tier, also across a rollback", () => {
    const record = (tier: QualityTier) => {
      const { app, world, emitter, particles } = withHits(
        burst(200, { lifetime: 1, priority: "impact" }),
        (world, step, effect) => emitEffect(world, effect, { key: step }),
        [headlessRender()],
      );
      app.get(Render).setQuality(tier);
      for (let i = 0; i < 8; i++) emitter({ max: 400, lifetime: 1, rate: 2000 });
      const e = world.spawn();
      addTransform(world, e);
      const embers = { max: 60, lifetime: 0.5, rate: 120, speed: [10, 40] } as const;
      world.add(e, SimParticles, { effect: particles.effects.inline(embers) });
      const seen: [string, number][] = [];
      const frames = (n: number) => {
        for (let i = 0; i < n; i++) {
          app.frame(STEP);
          let count = 0;
          eachSimParticle(world, e, () => {
            count++;
          });
          seen.push([String(world.stateHash()), count]);
        }
      };
      frames(10);
      const past = world.snapshot();
      frames(10);
      world.restore(past);
      frames(20);
      return seen;
    };
    const low = record("low");
    expect(low.at(-1)?.[1]).toBeGreaterThan(0);
    expect(record("high")).toEqual(low);
  });
});

describe("shared curve files", () => {
  test("an effect file uses the curve and gradient files it names", async () => {
    const { app, world, particles, all } = setup({
      "fx/puff.particle.json": burst(1, {
        scale: { min: 2, curve: "fx/half.curve.json" },
        color: "fx/red.gradient.json",
      }),
      "fx/half.curve.json": [{ t: 0, v: 0.5 }],
      "fx/red.gradient.json": [{ t: 0, color: "#ff0000" }],
    });
    const effect = particles.effects.file("fx/puff.particle.json");
    await runTest(app.get(Assets).whenLoaded());
    const e = world.spawn();
    addTransform(world, e);
    world.add(e, ParticleEmitter, { effect });
    app.frame(STEP);
    expect(all()).toMatchObject([{ scaleX: 1, color: 0xff0000ff }]);
    // Also once a file has loaded it: code would work or not depending on what loaded before.
    const inCode = burst(1, { color: "fx/red.gradient.json" });
    expect(() => particles.effects.inline(inCode)).toThrow(/only in effect files/);
  });

  test("in the editor and the build, a name of the wrong kind is an error that says where", () => {
    const named = (color: string) => burst(1, { color: color as GradientFile });
    expect(() =>
      parseData(particleKind, JSON.stringify(named("fx/fade.curve.json")), "a.particle.json"),
    ).toThrow(/color/);
    expect(() =>
      parseData(particleKind, JSON.stringify(named("fx/red.gradient.json")), "a.particle.json"),
    ).not.toThrow();
  });
});

describe("replacing an effect file in an editor", () => {
  const PATH = "fx/a.particle.json";
  const playing = async (def: ParticleEffectDef, files: Readonly<Record<string, unknown>> = {}) => {
    const game = setup({ [PATH]: def, ...files });
    const effect = game.particles.effects.file(PATH);
    await runTest(game.app.get(Assets).whenLoaded());
    const e = game.world.spawn();
    addTransform(game.world, e);
    game.world.add(e, ParticleEmitter, { effect });
    return game;
  };

  test("a running emitter shows the new version where it is, not from the start", async () => {
    const steady = { max: 2000, lifetime: 2, rate: 40, speed: 10 };
    const { particles, run, all } = await playing(steady);
    run(5);
    expect(Math.abs(all().length - 80)).toBeLessThanOrEqual(2);
    // More than the budget allows to start in one frame would be needed if it counted the ones that have ended.
    await particles.replaceEffect(PATH, { ...steady, rate: 400, speed: 20 });
    run(STEP);
    expect(Math.abs(all().length - 800)).toBeLessThanOrEqual(10);
    expect(all().every(({ vx }) => vx === 20)).toBe(true);
    expect(Math.max(...all().map(({ x }) => x))).toBeGreaterThan(38);
  });

  test("a looping emitter keeps its place in the cycle", async () => {
    const beat = { max: 9, lifetime: 0.5, duration: 5, bursts: [{ at: 1, count: 3 }] };
    const { particles, run, all } = await playing(beat);
    run(8);
    await particles.replaceEffect(PATH, { ...beat, bursts: [{ at: 1, count: 5 }] });
    run(2.9);
    expect(all()).toHaveLength(0);
    run(0.2);
    expect(all()).toHaveLength(5);
  });

  test("a slow rate keeps its beat", async () => {
    const slow = { max: 9, lifetime: 0.2, rate: 1 };
    const { particles, run, all } = await playing(slow);
    run(8.1);
    expect(all()).toHaveLength(1);
    await particles.replaceEffect(PATH, { ...slow, scale: 7 });
    run(STEP);
    expect(all().map(({ scaleX }) => scaleX)).toEqual([7]);
  });

  test("a running emitter shows the new version of the effect after its own", async () => {
    const next = "fx/next.particle.json";
    const spark = (scale: number) => ({ max: 50, lifetime: 1, rate: 0, scale });
    const first = { max: 50, lifetime: 0.2, rate: 20, onDeath: { effect: next, count: 1 } };
    const { particles, run, all } = await playing(first, { [next]: spark(2) });
    const sparks = (scale: number) => all().filter((p) => p.scaleX === scale).length;
    run(3);
    const before = sparks(2);
    expect(before).toBeGreaterThan(15);
    await particles.replaceEffect(next, spark(7));
    run(STEP);
    expect(sparks(2)).toBe(0);
    expect(Math.abs(sparks(7) - before)).toBeLessThanOrEqual(2);
  });

  test("waiting for the effect waits for an image that only the new version has", async () => {
    await runTest(
      Effect.gen(function* () {
        const image = yield* Deferred.make<Uint8Array<ArrayBuffer>, PlatformError>();
        const platform = {
          fetchBytes: () => Deferred.await(image),
          fetchText: () => Effect.fail(new PlatformError({ detail: "no text files here" })),
          texturePath: (path: string) => path,
        };
        const { app, particles } = setup({ [PATH]: burst(1) }, [headlessRender({ platform })]);
        const assets = app.get(Assets);
        const effect = particles.effects.file(PATH);
        yield* assets.whenLoaded([effect]);
        yield* Effect.promise(() =>
          particles.replaceEffect(PATH, burst(1, { textures: ["late.png"] })),
        );
        const waiting = yield* assets.whenLoaded([effect]).pipe(Effect.flip, Effect.forkScoped);
        yield* Deferred.fail(image, new PlatformError({ detail: "gone" }));
        const error = yield* Fiber.join(waiting);
        expect(String(error)).toContain("late.png");
      }),
    );
  });

  test("one that is not valid, or came too late, changes nothing", async () => {
    const red = "fx/red.gradient.json";
    const { particles, run, all } = await playing(burst(3), {
      [red]: [{ t: 0, color: "#ff0000" }],
      "fx/green.gradient.json": [{ t: 0, color: "#00ff00" }],
    });
    run(STEP);
    const bad = { ...burst(9), lifetime: -1 };
    await expect(particles.replaceEffect(PATH, bad)).rejects.toThrow(/lifetime/);
    // The first one waits for a file, the second one does not.
    const slow = particles.replaceEffect(PATH, burst(4, { color: red }));
    const fast = particles.replaceEffect(PATH, burst(5));
    await Promise.all([slow, fast]);
    run(STEP);
    expect(all()).toHaveLength(5);
    await particles.replaceEffect(PATH, burst(4, { color: red }));
    run(STEP);
    expect(all().map(({ color }) => color)).toEqual(Array(4).fill(0xff0000ff));
    // The second one fails while the first one still waits.
    const green = "fx/green.gradient.json";
    const good = particles.replaceEffect(PATH, burst(6, { color: green }));
    const gone = particles.replaceEffect(PATH, burst(7, { color: "fx/gone.gradient.json" }));
    await expect(gone).rejects.toThrow();
    await good;
    run(STEP);
    expect(all()).toHaveLength(6);
  });
});

describe("walls", () => {
  const SHOT: ParticleEffectDef = {
    max: 1,
    lifetime: 5,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
    speed: 6000,
    collision: { walls: true, bounce: 1 },
  };

  test("a fast SimParticle bounces off a thin collider instead of passing it, and replays the same", () => {
    const { app, world, particles } = setup(undefined, [
      physics2dPlugin({ backend: box2dForTests() }),
    ]);
    const wall = world.spawn();
    addTransform(world, wall, { x: 50 });
    world.add(wall, Collider2D, box(1, 100));
    const e = world.spawn();
    addTransform(world, e);
    world.add(e, SimParticles, { effect: particles.effects.inline(SHOT) });
    const shot = () => {
      const seen: { x: number; vx: number }[] = [];
      eachSimParticle(world, e, (p) => {
        seen.push({ x: p.x, vx: p.vx });
      });
      return seen;
    };
    app.step();
    const past = world.snapshot();
    // 100 units a step: without the cast it would be past the wall after one.
    app.stepN(3);
    const [after] = shot();
    expect(after!.x).toBeLessThan(50);
    expect(after!.vx).toBeCloseTo(-6000);
    app.stepN(10);
    const hash = world.stateHash();
    world.restore(past);
    app.stepN(13);
    expect(world.stateHash()).toBe(hash);
  });

  test("SimParticles that hit walls need physics", () => {
    const { app, world, particles } = setup();
    const e = world.spawn();
    addTransform(world, e);
    world.add(e, SimParticles, { effect: particles.effects.inline(SHOT) });
    expect(() => app.step()).toThrow(/physics2dPlugin/);
  });
});

test("R-9: timeline seek clears future one-shot explosions and prewarms alive looping emitters on the first paused frame", () => {
  let fireExplosion = false;
  const { app, world, emitter, all } = withHits(burst(50, { lifetime: 3 }), (w, _step, sparks) => {
    if (fireExplosion) {
      emitEffect(w, sparks, { key: w.tick, x: 500 });
      fireExplosion = false;
    }
  });

  // Looping torch at x = 0 (no built-in prewarm, builds up over simulation time).
  emitter({ max: 100, lifetime: 1, rate: 30, loop: true }, {}, { x: 0 });

  for (let i = 0; i < 30; i++) app.frame(STEP);
  const snap30 = world.snapshot();

  // Trigger a huge explosion at x = 500 at step 60.
  for (let i = 0; i < 29; i++) app.frame(STEP);
  fireExplosion = true;
  app.frame(STEP);
  expect(all().filter((p) => p.x === 500)).toHaveLength(50);

  // Seek back to step 30 while paused: future explosion at x = 500 must be cleared immediately AND looping torch at x = 0 prewarms!
  world.restore(snap30);
  app.setExecutionPhase("paused_idle");
  app.notifyTimelineSeek(30 - 60);
  app.frame(STEP);

  expect(all().filter((p) => p.x === 500)).toHaveLength(0);
  expect(all().filter((p) => p.x === 0).length).toBeGreaterThanOrEqual(10);
});

test("burst spread overrides authored half-angle, composes with spreadScale, and rejects invalid values", () => {
  const { app, particles, all } = setup();
  const zeroSpread = particles.effects.inline(burst(32, { speed: 10, direction: 0, spread: 0 }));
  const fullSpread = particles.effects.inline(
    burst(32, { speed: 10, direction: 0, spread: Math.PI }),
  );

  // Override spread: 0 -> Math.PI / 2 (180-degree forward cone: vx >= 0, |atan2(vy, vx)| <= PI / 2).
  particles.burst(zeroSpread, { spread: Math.PI / 2, seed: 7 });
  app.frame(0.1);
  const cone = all();
  expect(cone).toHaveLength(32);
  let maxAbsAngle = 0;
  for (const p of cone) {
    const angle = Math.abs(Math.atan2(p.vy, p.vx));
    expect(angle).toBeLessThanOrEqual(Math.PI / 2 + 1e-6);
    maxAbsAngle = Math.max(maxAbsAngle, angle);
  }
  expect(maxAbsAngle).toBeGreaterThan(0.5);

  // Override spread: Math.PI -> 0 emits strictly along direction (vy === 0).
  particles.clear();
  particles.burst(fullSpread, { spread: 0, seed: 7 });
  app.frame(0.1);
  for (const p of all()) {
    expect(p.vy).toBeCloseTo(0, 6);
    expect(p.vx).toBeCloseTo(10, 6);
  }

  // Composes spread and spreadScale.
  particles.clear();
  particles.burst(zeroSpread, { spread: Math.PI / 2, spreadScale: 0.5, seed: 7 });
  app.frame(0.1);
  for (const p of all()) {
    expect(Math.abs(Math.atan2(p.vy, p.vx))).toBeLessThanOrEqual(Math.PI / 4 + 1e-6);
  }

  expect(() => particles.burst(zeroSpread, { spread: -0.1 })).toThrow(
    /spread must be finite and nonnegative/,
  );
  expect(() => particles.burst(zeroSpread, { spread: Number.NaN })).toThrow(
    /spread must be finite and nonnegative/,
  );
});

test("effects.require, burst, and emitEffect fail explicitly with asset path and handle ID when unloaded", async () => {
  const { app, world, particles, run } = setup({ "fx/hit.particle.json": burst(1) });
  const handle = particles.effects.file("fx/hit.particle.json");
  const missingHandle = particles.effects.file("fx/missing.particle.json");

  // Optional get() stays undefined while loading.
  expect(particles.effects.get(handle)).toBeUndefined();

  // require(), burst(), and emitEffect() all report path and handle ID.
  expect(() => particles.effects.require(handle)).toThrow(
    new RegExp(`"fx/hit\\.particle\\.json" is not loaded yet.*handle ${handle}`),
  );
  expect(() => particles.effects.require(0)).toThrow(
    "[particles] handle 0 is not a loaded particle effect (no asset path); pass a handle from Particles.effects.file() or Particles.effects.inline()",
  );
  expect(() => particles.burst(0)).toThrow(
    "[particles] burst: handle 0 is not a loaded particle effect (no asset path); pass a handle from Particles.effects.file() or Particles.effects.inline()",
  );
  expect(() => particles.effects.require(999999)).toThrow(
    "[particles] handle 999999 is not a loaded particle effect (unknown handle); pass a handle from Particles.effects.file() or Particles.effects.inline()",
  );
  expect(() => particles.burst(handle)).toThrow(
    new RegExp(`burst: "fx/hit\\.particle\\.json".*handle ${handle}`),
  );
  emitEffect(world, handle, { key: 1 });
  expect(() => run(STEP)).toThrow(
    new RegExp(
      `emitEffect at step 0: "fx/hit\\.particle\\.json" is not loaded yet\\. Write its whole path.*handle ${handle}`,
    ),
  );

  const zeroCue = setup();
  emitEffect(zeroCue.world, 0, { key: 1 });
  expect(() => zeroCue.run(STEP)).toThrow(
    "[particles] emitEffect at step 0: handle 0 is not a loaded particle effect (no asset path); pass a handle from Particles.effects.file() or Particles.effects.inline()",
  );

  await runTest(app.get(Assets).whenLoaded([handle]));
  expect(particles.effects.require(handle).max).toBe(200);

  await runTest(Effect.exit(app.get(Assets).whenLoaded([missingHandle])));
  expect(() => particles.effects.require(missingHandle)).toThrow(
    new RegExp(`"fx/missing\\.particle\\.json" \\(handle ${missingHandle}\\) failed to load`),
  );
});

test("emitEffect and ParticleEmitter honor negative zIndex overrides, default zIndex, and lift while leaving", async () => {
  const path = "fx/lifted.particle.json";
  const { app, world, particles } = setup({
    [path]: burst(1, {
      lifetime: 0.5,
      speed: 10,
      direction: Math.PI / 2,
      lift: { speed: 4, gravity: 20, bounce: 0.5 },
      velocityScaleY: 0.5,
      zIndex: 5,
    }),
  });
  const effect = particles.effects.file(path);
  await runTest(app.get(Assets).whenLoaded());

  const emitterDefault = world.spawn();
  addTransform(world, emitterDefault);
  world.add(emitterDefault, ParticleEmitter, { effect });

  const emitterOffset = world.spawn();
  addTransform(world, emitterOffset);
  world.add(emitterOffset, ParticleEmitter, { effect, zIndex: -8 });

  emitEffect(world, effect, { key: 1 });
  emitEffect(world, effect, { key: 2, zIndex: -2 });
  app.step();
  app.frame(0);
  app.frame(0.1);

  expect(particles.views.map((view) => view.zIndex)).toEqual([5, -2, 5, -3]);
  for (const view of particles.views) {
    // Ground moved 0.5 units down; lift height at t=0.1 is 0.3, so rendered y is 0.2.
    expect(looks(view)[0]?.y).toBeCloseTo(0.2);
  }

  // Removing ParticleEmitter lets its lifted particles finish while keeping their authored lift and zIndex.
  world.destroyImmediate(emitterOffset);
  app.frame(0.15);
  const leaving = particles.views.find((view) => view.entity === emitterOffset);
  expect(leaving).toBeDefined();
  expect(leaving?.zIndex).toBe(-3);
  expect(leaving).toMatchObject({ lift: { bounce: 0.5 } });
});

test("createDiskDataFilesPlatform loads particle files and curve dependencies from disk in headless tests", async () => {
  const { mkdtempSync, mkdirSync, rmSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "takten-particles-disk-"));
  try {
    mkdirSync(join(dir, "fx"), { recursive: true });
    writeFileSync(
      join(dir, "fx/disk.particle.json"),
      JSON.stringify({
        max: 4,
        lifetime: 0.5,
        loop: false,
        bursts: [{ at: 0, count: 2 }],
        alpha: { min: 1, curve: "fx/fade.curve.json" },
      }),
    );
    writeFileSync(
      join(dir, "fx/fade.curve.json"),
      JSON.stringify([
        { t: 0, v: 1 },
        { t: 1, v: 0 },
      ]),
    );
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(particlesPlugin({ platform: createDiskDataFilesPlatform(dir) })),
    );
    const particles = app.get(Particles);
    const fx = particles.effects.file("fx/disk.particle.json");
    await runTest(app.get(Assets).whenLoaded([fx]));
    particles.burst(fx, { seed: 1 });
    app.frame(0.1);
    expect(particles.views).toHaveLength(1);
    expect(particles.views[0]!.count).toBe(2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("particle materials reject missing inputs before a burst or a group is submitted", () => {
  const { app, particles, run, all } = setup();
  const assets = app.get(Assets);
  const shader = {
    name: "energy",
    uniforms: { progress: "float" },
    requiresMap: true,
    fragment: "vec4 effect(vec2 uv) { return map(uv) * (1.0 - progress); }",
  } as const;
  const map = assets.texture("flow.png");
  expect(() => particleMaterial(assets, shader, { uniforms: { progress: 0 } })).toThrow(
    /energy.*map/,
  );
  expect(() => particleMaterial(assets, shader, { map, uniforms: { progress: Infinity } })).toThrow(
    /energy.*progress/,
  );
  const trailMaterial = particleMaterial(assets, shader, {
    map,
    uniforms: { progress: "progress" },
  });
  const plain = particles.effects.inline(burst(1));
  const ribbon = particles.effects.inline(burst(1, { trail: { seconds: 1, width: 1 } }));
  expect(() => particles.burst(plain, { trailMaterial })).toThrow(/energy.*requires a trail/);
  expect(() => particles.control(ribbon, [{}, { trailMaterial }])).toThrow(
    /copies\[1\].*energy.*progress/,
  );
  run(STEP);
  expect(all()).toHaveLength(0);
});
