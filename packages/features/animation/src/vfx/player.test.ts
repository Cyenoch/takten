import { expect, test } from "bun:test";
import { Assets, assetsPlugin, type AssetRegistry } from "@takten/assets";
import { EditSession, parseData } from "@takten/commands";
import { createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { Particles, particleLook, particlesPlugin } from "@takten/particles";
import { headlessRender, registerRenderComponents, Render } from "@takten/render";
import { defineEvent } from "@takten/ecs";
import { enterScene, provideScenes, scenesPlugin } from "@takten/scene/runtime";
import { ComponentRegistry, buildScene, parseDocument } from "@takten/scene";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Camera2D, cameraPlugin } from "../../../camera/src/index";
import { Deferred, Effect, Fiber } from "effect";
import { vfxKind } from "../authoring";
import { readVfx, visualEffectsPlugin, VisualEffects, vfxDuration, type VfxDoc } from "./index";

const dust = {
  id: "dust",
  source: { recipe: "landing-dust" },
  start: 0,
  duration: 0.75,
  placement: { kind: "ring", count: 12, radii: [130, 75], phase: 0.15, jitter: 0.15, radial: true },
} as const;
const shards = {
  id: "shards",
  source: { recipe: "landing-shards" },
  start: 0,
  duration: 0.95,
  countScale: 12,
} as const;
const landing = { formatVersion: 2, space: "planar", layers: [dust, shards] } as const;
const file = "assets/landing.vfx.json";
const puff = {
  priority: "impact",
  max: 1,
  lifetime: 1,
  loop: false,
  bursts: [{ at: 0, count: 1 }],
  speed: 0,
} as const;
const effects = { "landing-dust": puff, "landing-shards": { ...puff, max: 12, speed: 30 } };
function setup(doc: VfxDoc = landing, budget = 2500) {
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 51, maxEntities: 64 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(particlesPlugin({ effects, budget: { high: budget } }))
      .use(visualEffectsPlugin()),
  );
  const fx = app.get(VisualEffects);
  const handle = Effect.runSync(fx.prepare(doc, file));
  const particles = app.get(Particles);
  const positions = () =>
    particles.views
      .filter((v) => v.visible)
      .flatMap((v) =>
        Array.from({ length: v.count }, (_, i) => {
          const { x, y } = particleLook(
            { x: 0, y: 0, rotation: 0, scaleX: 0, scaleY: 0, color: 0, frame: 0 },
            v,
            i,
          );
          return [x, y] as const;
        }),
      );
  return { app, fx, handle, positions, particles };
}

const sustained = {
  ...landing,
  lifetime: { kind: "sustained", tail: 0.25 },
  parameters: {
    radius: { type: "number", min: 0, default: 1 },
    tint: { type: "color", default: "#ffffff" },
    layers: { type: "vec4", default: [1, 1, 1, 1] },
  },
  events: {
    impact: {
      duration: 1.5,
      capacity: 2,
      fields: { strength: { type: "number" }, direction: { type: "vec3" } },
    },
  },
} as const;
const impact = {
  name: "impact",
  key: "sword",
  step: 1,
  occurrence: 1,
  values: { strength: 1, direction: [1, 0, 0] },
} as const;

test("per-play inputs commit as one batch and two contacts keep their local positions and ages", () => {
  const { app, fx, handle } = setup(sustained);
  const a = fx.start(handle, { seed: 1 });
  const b = fx.start(handle, { seed: 2 });
  app.frame(0);
  a.send(impact);
  app.frame(0.45);
  a.send({ ...impact, step: 28, values: { strength: 2, direction: [0, 1, 0] } });
  expect(() => a.setParameters({ radius: 3, tint: "#0088ff", layers: [1, 2] })).toThrow(/layers/);
  expect(a.sample.parameters).toEqual(b.sample.parameters);
  a.setParameters({ radius: 3, tint: "#0088ff", layers: [1, 1, 0, 0] });
  expect(a.sample.parameters.radius).toBe(3);
  expect(a.sample.events).toMatchObject([
    { age: 0.45, values: { direction: [1, 0, 0] } },
    { age: 0, values: { direction: [0, 1, 0] } },
  ]);
  expect(b.sample.events).toEqual([]);
  expect(b.sample.parameters.radius).toBe(1);
});

test("a foreign World, malformed inputs and a full hold queue cannot alter the displayed sample", () => {
  const { app, fx, handle } = setup(sustained);
  const { world } = setup().app;
  expect(() => fx.start(handle, { seed: 1, anchor: { world, entity: world.spawn() } })).toThrow(
    /anchor.*world/,
  );
  expect(() => fx.start(handle, { seed: 1, parameters: JSON.parse("[]") })).toThrow(/parameters/);
  const play = fx.start(handle, { seed: 1 });
  app.frame(0);
  play.hold();
  const held = play.sample;
  expect(() => play.send({ ...impact, values: { strength: 1, direction: [0, 1] } })).toThrow(
    /direction/,
  );
  let accepted = 0;
  while (accepted < 1000 && play.send({ ...impact, occurrence: accepted }) === "accepted")
    accepted++;
  expect(accepted).toBeGreaterThan(2);
  expect(play.send({ ...impact, occurrence: accepted })).toBe("full");
  expect(play.sample).toEqual(held);
  play.resume();
  expect(play.sample.events.map((hit) => hit.occurrence)).toEqual([accepted - 2, accepted - 1]);
});

test("a scaled clock preserves both edges of a freeze when inspecting an earlier contact", () => {
  const { app, fx, handle } = setup(sustained);
  const play = fx.start(handle, { seed: 1, clock: "scaled" });
  app.frame(0);
  app.frame(0.1);
  app.time.freeze({ seconds: 0.03 });
  app.frame(0.02);
  app.frame(0.03);
  expect(play.inspect(0.05).real).toBeCloseTo(0.05);
  expect(play.inspect(0.1).real).toBeCloseTo(0.13);
  expect(play.inspect(0.11).real).toBeCloseTo(0.14);
});

test("real and scaled controls consume the clock parts once, including single steps and held hits", () => {
  const { app, fx, handle } = setup(sustained);
  const real = fx.start(handle, { seed: 1 });
  const scaled = fx.start(handle, { seed: 1, clock: "scaled" });
  app.frame(0);
  app.time.freeze({ seconds: 0.03 });
  app.time.slow({ seconds: 0.06, scale: 0.5 });
  app.frame(0.1);
  expect(real.age).toBeCloseTo(0.1);
  expect(scaled.age).toBeCloseTo(0.055);
  expect(real.inspect(0.03).scaled).toBe(0);
  expect(real.inspect(0.06).scaled).toBeCloseTo(0.015);
  expect(scaled.inspect(0.01).real).toBeCloseTo(0.05);
  app.setExecutionPhase("paused_idle");
  app.withExecutionPhase("stepping_once", () => app.notifyTimelineSeek(1));
  app.frame(1);
  app.frame(1);
  expect(real.age).toBeCloseTo(0.1 + app.stepDt);
  expect(scaled.age).toBeCloseTo(0.055 + app.stepDt);
  real.hold();
  const held = real.sample;
  const second = { ...impact, occurrence: 2 };
  expect(real.send(second)).toBe("accepted");
  expect(real.send(impact)).toBe("accepted");
  expect(real.send(second)).toBe("duplicate");
  real.setParameters({ radius: 4 });
  app.withExecutionPhase("stepping_once", () => app.notifyTimelineSeek(1));
  app.frame(0);
  expect(real.sample).toEqual(held);
  real.resume();
  expect(real.sample.parameters.radius).toBe(4);
  expect(real.sample.events.map((e) => [e.occurrence, e.age])).toEqual([
    [1, 0],
    [2, 0],
  ]);
  expect(real.send(impact)).toBe("duplicate");
  app.notifyTimelineSeek(-3);
  expect(real.state).toBe("retired");
  expect(scaled.state).toBe("retired");
});

test("a stopped channel drains its particles, suppresses pending starts and releases its slots", async () => {
  const { app, fx, particles, positions } = setup(landing, 2);
  await particles.replaceEffect("landing-dust", {
    ...puff,
    max: 2,
    bursts: [
      { at: 0, count: 1 },
      { at: 0.15, count: 1 },
    ],
  });
  const handle = Effect.runSync(
    fx.prepare(
      {
        ...sustained,
        layers: [
          { id: "early", start: 0, source: dust.source, duration: 1 },
          { id: "late", start: 0.2, source: shards.source, duration: 0.5 },
        ],
      },
      file,
    ),
  );
  const channel = fx.start(handle, { seed: 1 });
  app.frame(0);
  for (let i = 0; i < 30 * 60; i++) app.frame(1 / 60);
  expect(channel.age).toBeCloseTo(30);
  expect(positions()).toEqual([[0, 0]]);
  expect(() => channel.inspect(0)).toThrow(/history unavailable/);
  channel.hold();
  app.frame(0.3);
  expect(positions()).toEqual([[0, 0]]);
  channel.resume();
  app.frame(0.05);
  channel.hold();
  channel.send(impact);
  channel.stop();
  app.frame(0.2);
  expect(channel.state).toBe("draining");
  expect(channel.sample.events).toEqual([]);
  expect(positions()).toEqual([[0, 0]]);
  app.frame(0.05);
  expect(channel.state).toBe("retired");
  expect(positions()).toEqual([]);
  channel.cancel();
  const next = fx.start(handle, { seed: 7, x: 9 });
  app.frame(0);
  channel.cancel();
  expect(() => channel.send(impact)).toThrow(/retired/);
  app.frame(0.18);
  expect(next.age).toBeCloseTo(0.18);
  expect(positions()).toEqual([
    [9, 0],
    [9, 0],
  ]);
});

test("preparation checks concurrent field work on the low tier and allows sequential reuse", () => {
  const field = {
    kind: "emitter",
    capacity: 1,
    lifetime: 1,
    grids: [{ id: "smoke", width: 512, height: 256 }],
    passes: [{ id: "blur", op: "blur", input: "smoke@0", output: "smoke@1", iterations: 2 }],
  } as const;
  const doc = (start: number): VfxDoc => ({
    ...landing,
    definitions: { field },
    layers: [
      { id: "a", start: 0, duration: 0.5, source: { program: { id: "field" } } },
      { id: "b", start, duration: 0.5, source: { program: { id: "field" } } },
    ],
  });
  expect(() => setup(doc(0.4))).toThrow(/layer "b".*low.*work/);
  const { fx, handle } = setup(doc(0.5));
  expect(fx.start(handle, { seed: 4 }).state).toBe("running");
});

test("program particles survive a stopped cycle without admitting a delayed burst", () => {
  const { app, fx, handle } = setup({
    ...sustained,
    definitions: {
      spark: {
        kind: "emitter",
        capacity: 3,
        lifetime: 0.15,
        bursts: [
          { at: 0, count: 1 },
          { at: 0.05, count: 2 },
        ],
      },
    },
    layers: [{ id: "spark", source: { program: { id: "spark" } }, start: 0, duration: 0.1 }],
  });
  const channel = fx.start(handle, { seed: 9 });
  app.frame(0);
  expect(channel.sample.costs[0]?.particles).toBe(1);
  app.frame(0.02);
  channel.stop();
  app.frame(0.1);
  expect(channel.sample.costs[0]).toMatchObject({ particles: 1, admitted: 1 });
  const preview = fx.preview(handle, channel);
  for (const time of [0.08, 0.01, 0.12]) {
    preview.sample(time);
    app.frame(0);
    expect(preview.costs[0]).toMatchObject({ particles: 1, admitted: 1 });
  }
  preview.cancel();
  app.frame(0.04);
  expect(channel.state).toBe("retired");
});

test("stop preserves a live trail past the cycle but suppresses its death child", async () => {
  const { app, fx, particles, positions } = setup();
  await particles.replaceEffect("landing-dust", {
    ...puff,
    speed: 20,
    lifetime: 0.12,
    trail: { seconds: 0.2, width: 2 },
    onDeath: { count: 1, effect: { max: 1, lifetime: 1, speed: 20, loop: false } },
  });
  const handle = Effect.runSync(
    fx.prepare(
      {
        ...sustained,
        lifetime: { kind: "sustained", tail: 0.6 },
        layers: [{ id: "trail", source: dust.source, start: 0, duration: 0.1 }],
      },
      file,
    ),
  );
  const channel = fx.start(handle, { seed: 9 });
  app.frame(0);
  app.frame(0.08);
  channel.stop();
  app.frame(0.08);
  expect(positions()).toEqual([]);
  expect(particles.views.some((view) => view.trails && !view.trails.empty)).toBe(true);
  app.frame(0.25);
  expect(channel.state).toBe("retired");
});

test("moving emitters use the contact pose of each visual tick at 30, 60 and 120 Hz", async () => {
  for (const fps of [30, 60, 120]) {
    const { app, fx, particles, positions } = setup();
    await particles.replaceEffect("landing-dust", {
      ...puff,
      max: 8,
      bursts: Array.from({ length: 6 }, (_, i) => ({ at: i / 60, count: 1 })),
    });
    const handle = Effect.runSync(
      fx.prepare(
        { ...sustained, layers: [{ id: "track", source: dust.source, start: 0, duration: 1 }] },
        file,
      ),
    );
    const world = app.world;
    const entity = world.spawn();
    addTransform(world, entity);
    const play = fx.start(handle, { seed: 9, anchor: { world, entity } });
    app.frame(0);
    for (let i = 1; i <= fps / 10; i++) {
      world.set(entity, Transform2D, { x: (60 * i) / fps });
      app.frame(1 / fps);
    }
    expect(play.send({ ...impact, time: 1 / 60, point: [4, 0, 0] })).toBe("accepted");
    expect(play.sample.events[0]?.localPoint?.[0]).toBeCloseTo(3);
    expect(positions().map(([x]) => x)).toEqual([0, 1, 2, 3, 4, 5]);
    play.hold();
    world.set(entity, Transform2D, { x: 100 });
    const preview = fx.preview(handle, play);
    for (const age of [0.1, 0, 0.1]) {
      preview.sample(age);
      app.frame(0);
      expect(
        positions()
          .slice(6)
          .map(([x]) => x),
      ).toEqual(age ? [0, 1, 2, 3, 4, 5] : [0]);
    }
    expect(play.sample.events).toHaveLength(1);
    preview.cancel();
  }
});

test("silent layer isolation reproduces admitted trails and death children at each display rate", async () => {
  const { app, fx, particles, positions } = setup();
  await particles.replaceEffect("landing-dust", {
    ...puff,
    speed: 20,
    lifetime: 0.12,
    trail: { seconds: 0.5, width: 2 },
    onDeath: { count: 2, effect: { max: 2, lifetime: 1, speed: 20, loop: false } },
  });
  const handle = Effect.runSync(
    fx.prepare(
      {
        ...sustained,
        layers: [
          { id: "trail", source: dust.source, start: 0.1, duration: 0.9 },
          { ...shards, start: 0.1, duration: 0.9, countScale: 1 },
        ],
      },
      file,
    ),
  );
  const hash = app.world.stateHash();
  const picture = () => ({
    points: positions(),
    trail: particles.views
      .find((v) => v.trails)
      ?.trails?.mesh(1, 0)
      ?.positions.slice(),
  });
  const preview = fx.preview(handle, { seed: 9 });
  const muted = new Set(["shards"]);
  preview.sample(0.5, muted);
  app.frame(0);
  const expected = picture();
  expect(expected.points).toHaveLength(2);
  expect(expected.trail?.some((v) => v !== 0)).toBe(true);
  for (const fps of [30, 60, 120]) {
    preview.sample(0);
    app.frame(0);
    expect(positions()).toEqual([]);
    for (let frame = 1; frame <= fps / 2; frame++) {
      preview.sample(frame / fps, muted);
      app.frame(0);
    }
    expect(picture()).toEqual(expected);
    expect(preview.costs[1]?.admitted).toBe(1);
    preview.sample(0.5);
    app.frame(0);
    expect(positions()).toHaveLength(3);
  }
  expect(app.world.stateHash()).toBe(hash);
  preview.cancel();
});

test("the landing survives authoring, layer reorder and project rename/undo without renaming code recipes", () => {
  const saved = parseData(vfxKind, JSON.stringify(landing), file);
  expect(parseData(vfxKind, vfxKind.serialize(saved), file)).toEqual(landing);
  expect(vfxDuration(landing)).toBe(0.95);
  const path = "assets/dust.vfx.json";
  const moved = {
    ...landing,
    layers: [
      { ...shards, source: { recipe: "dust.vfx.json" } },
      { ...dust, source: { particle: "dust.vfx.json" } },
    ],
  };
  const session = new EditSession({
    registry: new ComponentRegistry(),
    kinds: [vfxKind],
    documents: new Map(),
    data: new Map([
      [file, parseData(vfxKind, JSON.stringify(moved), file)],
      [path, saved],
    ]),
  });
  session.run("asset.rename", { from: path, to: "assets/new.vfx.json" }, "user:a");
  expect(session.data.get(file)).toMatchObject({
    layers: [
      { id: "shards", source: { recipe: "dust.vfx.json" } },
      { id: "dust", source: { particle: "new.vfx.json" } },
    ],
  });
  session.undo("user:a");
  expect(session.data.get(file)).toEqual(parseData(vfxKind, JSON.stringify(moved), file));
});

test("invalid later layers and options fail before any child is shown", () => {
  const { fx, handle, app, positions } = setup();
  for (const layer of [
    dust,
    { ...shards, source: { plane: "dust.png" } },
    { ...shards, duration: NaN },
    { ...shards, placement: { ...dust.placement, jitter: Math.PI / 12 } },
    { ...shards, placement: { ...dust.placement, count: 128, jitter: 0 } },
  ]) {
    expect(() => readVfx({ ...landing, layers: [dust, layer] }, file)).toThrow(
      /landing.vfx.json layers\[1\]/,
    );
  }
  expect(() => fx.play(handle, { seed: 1, overrides: { unknown: { tint: 1 } } })).toThrow(
    /unknown/,
  );
  expect(() => fx.play(handle, { seed: 1, overrides: { shards: { countScale: 1e7 } } })).toThrow(
    /expanded/,
  );
  app.frame(0);
  expect(positions()).toEqual([]);
});

test("prewarm work is bounded across the entire ring before allocating copies", async () => {
  const { particles, fx, handle } = setup();
  await particles.replaceEffect("landing-dust", { ...puff, prewarm: 10, max: 5 });
  expect(() => fx.preview(handle, { seed: 42 })).toThrow(/landing-dust.*prewarm.*16384/);
  await particles.replaceEffect("landing-dust", { ...puff, prewarm: 10, max: 4 });
  fx.preview(handle, { seed: 42 }).cancel();
});

test("a rejected preview candidate keeps the last complete handle playable", () => {
  const { fx, handle, app, positions } = setup();
  expect(() =>
    Effect.runSync(fx.prepare({ ...landing, layers: [{ ...shards, countScale: 1e6 }] }, file)),
  ).toThrow(/expanded/);
  fx.play(handle, { seed: 42 });
  app.frame(0);
  expect(positions()).toHaveLength(24);
});

test("play uses the same half-open boundaries at every display rate", () => {
  for (const fps of [30, 60, 120]) {
    const { fx, handle, app, positions } = setup({
      ...landing,
      layers: [
        { ...dust, duration: 0.1 },
        { ...shards, start: 0.1, duration: 0.1, countScale: 1 },
      ],
    });
    fx.play(handle, { seed: 42 });
    app.frame(0);
    expect(positions()).toHaveLength(12);
    for (let i = 0; i < fps / 10; i++) app.frame(1 / fps);
    expect(positions()).toEqual([[0, 0]]);
    for (let i = 0; i < fps / 10; i++) app.frame(1 / fps);
    expect(positions()).toEqual([]);
  }
});

test("a delayed layer uses the generation captured before a recipe is replaced", async () => {
  const { fx, handle, app, particles, positions } = setup({
    ...landing,
    layers: [{ ...dust, start: 0.1 }],
  });
  fx.play(handle, { seed: 1 });
  app.frame(0);
  await particles.replaceEffect("landing-dust", { ...puff, loop: true });
  app.frame(0.2);
  expect(positions()).toHaveLength(12);
  expect(() => fx.play(handle, { seed: 1 })).toThrow(/loop/);
});

test("a seek replays admission and restores draw order after an earlier layer expired", () => {
  const doc = {
    ...landing,
    layers: [
      { ...dust, duration: 0.4 },
      { ...shards, start: 0.2, countScale: 1 },
    ],
  };
  for (const budget of [12, 13]) {
    const { fx, handle, app, positions } = setup(doc, budget);
    const preview = fx.preview(handle, { seed: 42 });
    function at(time: number) {
      preview.sample(time);
      app.frame(0);
      return positions();
    }
    expect(at(0.5)).toHaveLength(budget - 12);
    at(0);
    const before = at(0.25);
    expect(before).toHaveLength(budget);
    expect(at(0.5)).toHaveLength(budget - 12);
    expect(at(0.25)).toEqual(before);
    preview.cancel();
  }
});

test("overlapping births compete in local tick order through fractional starts and expiry", async () => {
  async function run(firstAt: number, secondAt: number, secondStart: number, samples: number[]) {
    const { app, particles, fx, handle } = setup(
      {
        ...landing,
        layers: [
          { id: "a", start: 0, duration: 0.2, source: dust.source },
          { id: "b", start: secondStart, duration: 1, source: shards.source },
        ],
      },
      1,
    );
    await particles.replaceEffect("landing-dust", { ...puff, bursts: [{ at: firstAt, count: 1 }] });
    await particles.replaceEffect("landing-shards", {
      ...puff,
      bursts: [{ at: secondAt, count: 1 }],
    });
    const preview = fx.preview(handle, { seed: 42 });
    return samples.map((time) => {
      preview.sample(time);
      app.frame(0);
      return preview.costs[1]!.particles;
    });
  }
  expect(await run(0, 0.1, 0, [0.3, 0, 0.15, 0.3])).toEqual([0, 0, 0, 0]);
  expect(await run(0, 0, 0.2, [0.3, 0.2])).toEqual([1, 1]);
  expect(await run(0, 0.195, 0, [0.3, 0.2])).toEqual([1, 1]);
  for (const fps of [30, 60, 120]) {
    const frames = Array.from({ length: fps / 10 + 1 }, (_, i) => i / fps);
    expect((await run(0.045, 0.025, 0.005, frames)).at(-1)).toBe(1);
  }
});

test("concurrent plays release capacity at the same instant regardless of clock iteration order", () => {
  for (const fps of [30, 60, 120]) {
    for (const start of [0.18, 0.2]) {
      for (const reverse of [true, false]) {
        const layer = { id: "hit", start: 0, duration: 0.2, source: dust.source };
        const { app, fx, positions } = setup(landing, 1);
        function play(layers: VfxDoc["layers"]) {
          const handle = Effect.runSync(fx.prepare({ ...landing, layers }, file));
          fx.play(handle, { seed: 1 });
        }
        const first = [layer, { ...layer, id: "later", start: 0.8 }];
        const second = [{ ...layer, start, duration: 0.6 }];
        play(reverse ? second : first);
        play(reverse ? first : second);
        app.frame(0);
        for (let i = 0; i < fps * 0.3; i++) app.frame(1 / fps);
        expect(positions()).toHaveLength(start === 0.2 ? 1 : 0);
      }
    }
  }
});

test("program bursts compete by real tick time across fractional scaled frames", () => {
  const burst = (tick: number): VfxDoc => ({
    ...landing,
    definitions: {
      spark: {
        kind: "emitter",
        capacity: 1,
        lifetime: 1,
        priority: "impact",
        bursts: [{ at: tick / 60, count: 1 }],
      },
    },
    layers: [{ id: "spark", source: { program: { id: "spark" } }, start: 0, duration: 1 }],
  });
  for (const fps of [15, 30, 60, 120]) {
    const { app, fx, handle } = setup(burst(6), 1);
    const hold = app.time.hold(0.6);
    const real = fx.start(handle, { seed: 1, clock: "real" });
    const scaled = fx.start(Effect.runSync(fx.prepare(burst(3), file)), {
      seed: 2,
      clock: "scaled",
    });
    app.frame(0);
    for (let i = 0; i < fps / 5; i++) app.frame(1 / fps);
    expect([real, scaled].map((p) => p.sample.costs[0]?.particles)).toEqual([0, 1]);
    hold.release();
  }
});

test("real and half-speed clocks compete by elapsed real time", () => {
  for (const fps of [30, 60, 120]) {
    for (const reverse of [true, false]) {
      const { app, fx, positions } = setup(landing, 1);
      const hold = app.time.hold(0.5);
      for (const scaled of [reverse, !reverse]) {
        const layer = {
          id: "hit",
          start: scaled ? 0.0525 : 0.11,
          duration: 0.5,
          source: dust.source,
        };
        const handle = Effect.runSync(fx.prepare({ ...landing, layers: [layer] }, file));
        fx.play(handle, { seed: 1, x: scaled ? 1 : 2, clock: scaled ? "scaled" : "real" });
      }
      app.frame(0);
      for (let i = 0; i < fps * 0.3; i++) app.frame(1 / fps);
      expect(positions()).toEqual([[1, 0]]);
      hold.release();
    }
  }
});

test("a freeze or slow motion ending mid-frame preserves real birth and expiry order", () => {
  for (const fps of [30, 60, 120]) {
    for (const freeze of [true, false]) {
      for (const expires of [true, false]) {
        const { app, fx, positions } = setup(landing, 1);
        const change = freeze ? 0.005 : 0.03;
        const layer = {
          id: "hit",
          start: expires ? 0 : change,
          duration: expires ? change : 0.5,
          source: dust.source,
        };
        const scaled = Effect.runSync(fx.prepare({ ...landing, layers: [layer] }, file));
        fx.play(scaled, { seed: 1, x: 1, clock: "scaled" });
        const other = { ...layer, start: freeze ? 0.048 : 0.052, duration: 0.6 };
        const real = Effect.runSync(fx.prepare({ ...landing, layers: [other] }, file));
        fx.play(real, { seed: 2, x: 2 });
        app.frame(0);
        if (freeze) app.time.freeze({ seconds: 0.05 });
        else app.time.slow({ scale: 0.5, seconds: 0.05 });
        for (let i = 0; i < fps * 0.3; i++) app.frame(1 / fps);
        expect(positions()).toEqual(expires ? [] : [[2, 0]]);
      }
    }
  }
});

test("100 seeds cover every ellipse sector, with stable slots across reorder and isolation", () => {
  const { fx, app, positions } = setup();
  const handles = [
    landing,
    { ...landing, layers: [shards, dust] },
    { ...landing, layers: [dust] },
  ].map((doc) => {
    const handle = Effect.runSync(fx.prepare(doc, file));
    const samples = [];
    for (let seed = 1; seed <= 100; seed++) {
      const cancel = fx.play(handle, { seed });
      app.frame(0);
      const points = positions().filter(([x, y]) => x !== 0 || y !== 0);
      expect(points).toHaveLength(12);
      const sectors = new Set<number>();
      for (const [x, y] of points) {
        const angle = Math.atan2(y / 75, x / 130) - 0.15;
        const sector = Math.round((angle * 6) / Math.PI);
        expect(Math.abs(angle - (sector * Math.PI) / 6)).toBeLessThanOrEqual(0.150001);
        expect((x / 130) ** 2 + (y / 75) ** 2).toBeCloseTo(1, 5);
        sectors.add((sector + 12) % 12);
      }
      expect(sectors.size).toBe(12);
      samples.push(points);
      cancel();
    }
    return samples;
  });
  expect(handles[0]).toEqual(handles[1]);
  expect(handles[0]).toEqual(handles[2]);
  expect(handles[0]![0]).not.toEqual(handles[0]![1]);
});

test("overlap, zero age, long frames, scaled time, step and recording seek own separate lifetimes", () => {
  const { fx, app, handle, positions } = setup();
  const hold = app.time.hold(0);
  const hash = app.world.stateHash();
  const stop = fx.play(handle, { seed: 3 });
  fx.play(handle, { seed: 3, clock: "scaled", x: 1000 });
  app.frame(0.1);
  expect(positions()).toHaveLength(48);
  app.frame(0.8);
  expect(positions()).toHaveLength(36);
  stop();
  stop();
  app.frame(0);
  expect(positions()).toHaveLength(24);
  expect(app.world.stateHash()).toEqual(hash);
  const before = positions();
  app.setExecutionPhase("paused_idle");
  app.frame(0.1);
  expect(positions()).toEqual(before);
  app.withExecutionPhase("stepping_once", () => app.notifyTimelineSeek(1));
  app.frame(0);
  expect(positions()).not.toEqual(before);
  app.notifyTimelineSeek(-3);
  app.frame(0);
  expect(positions()).toEqual([]);
  hold.release();
});

test("a muted layer keeps its admission and a reverse sample reproduces game output", () => {
  const { fx, app, handle, positions } = setup();
  const stop = fx.play(handle, { seed: 7 });
  app.frame(0);
  app.frame(0.25);
  const game = positions();
  stop();
  const preview = fx.preview(handle, { seed: 7 });
  preview.sample(0.5, new Set(["dust"]));
  app.frame(0);
  expect(positions()).toHaveLength(12);
  expect(preview.costs[0]).toMatchObject({ admitted: 12, particles: 12, triangles: null });
  preview.sample(0.25);
  app.frame(0);
  expect(positions()).toEqual(game);
  preview.cancel();
  app.frame(0);
  expect(positions()).toEqual([]);
});

for (const fail of [false, true])
  test("composition readiness follows named recipe texture, failure=" + fail, () =>
    runTest(
      Effect.gen(function* () {
        const image = yield* Deferred.make<Uint8Array<ArrayBuffer>>();
        const platform = {
          fetchBytes: () => Deferred.await(image),
          fetchText: () => Effect.succeed(JSON.stringify(landing)),
          texturePath: (path: string) => path,
        };
        const app = buildTestApp(
          createApp({ maxEntities: 64 })
            .use(transformPlugin)
            .use(assetsPlugin)
            .use(
              particlesPlugin({
                effects: {
                  ...effects,
                  "landing-shards": { ...effects["landing-shards"], textures: ["spark.png"] },
                },
              }),
            )
            .use(headlessRender({ platform }))
            .use(visualEffectsPlugin({ platform })),
        );
        const assets = app.get(Assets);
        const fx = app.get(VisualEffects);
        const handle = assets.asset("vfx", "landing.vfx.json");
        const wait = yield* assets.whenLoaded([handle]).pipe(Effect.exit, Effect.forkScoped);
        for (let i = 0; i < 5; i++) yield* Effect.yieldNow;
        expect(wait.pollUnsafe()).toBeUndefined();
        expect(() => fx.play(handle, { seed: 0 })).toThrow(/wait/);
        app.frame(0);
        expect(app.get(Particles).views).toHaveLength(0);
        const png = new Uint8Array(33);
        png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
        new DataView(png.buffer).setUint32(16, 8);
        new DataView(png.buffer).setUint32(20, 8);
        yield* Deferred.succeed(image, fail ? new Uint8Array(0) : png);
        const result = yield* Fiber.join(wait);
        expect(result._tag).toBe(fail ? "Failure" : "Success");
        if (fail) expect(() => fx.play(handle, { seed: 0 })).toThrow();
        else fx.play(handle, { seed: 0 });
        app.frame(0);
        expect(app.get(Particles).views.length > 0).toBe(!fail);
      }),
    ),
  );
test("a failed later replacement supersedes a pending load and keeps the previous complete generation", () =>
  runTest(
    Effect.gen(function* () {
      const late = yield* Deferred.make<string>();
      const started = yield* Deferred.make<void>();
      let load = Effect.succeed(JSON.stringify(landing));
      const platform = { fetchText: () => load };
      const app = buildTestApp(
        createApp()
          .use(assetsPlugin)
          .use(transformPlugin)
          .use(particlesPlugin({ effects }))
          .use(visualEffectsPlugin({ platform })),
      );
      const assets = app.get(Assets) as AssetRegistry;
      const path = "landing.vfx.json";
      const handle = assets.asset("vfx", path);
      yield* assets.whenLoaded([handle]);
      load = Deferred.succeed(started, undefined).pipe(Effect.andThen(Deferred.await(late)));
      assets.reload("vfx", path);
      yield* Deferred.await(started);
      load = Effect.succeed(JSON.stringify({ ...landing, layers: [dust, dust] }));
      const failed = yield* Deferred.make<string>();
      assets.reload("vfx", path, {
        ready() {
          throw new Error("invalid candidate reached ready");
        },
        commit: () => false,
        failed(error) {
          Deferred.doneUnsafe(failed, Effect.succeed(error.message));
        },
      });
      expect(yield* Deferred.await(failed)).toContain("duplicate layer ID");
      yield* Deferred.succeed(late, JSON.stringify({ ...landing, layers: [] }));
      yield* Effect.yieldNow;
      app.frame(0);
      const preview = app.get(VisualEffects).preview(handle, { seed: 9 });
      preview.sample(0);
      app.frame(0);
      expect(preview.costs.map((c) => c.particles)).toEqual([12, 12]);
      preview.cancel();
    }),
  ));

test("a scene exit releases a live layer and cancels staggered future starts", () => {
  const app = buildTestApp(
    createApp()
      .use(scenesPlugin)
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(particlesPlugin({ effects }))
      .use(visualEffectsPlugin()),
  );
  const registry = new ComponentRegistry();
  const documents = new Map(
    ["a.scene", "b.scene"].map((path) => [path, parseDocument('{"entities":{}}', path, registry)]),
  );
  provideScenes(
    app,
    [...documents.keys()].map((path) => buildScene(path, { registry, documents })),
    { resolveAsset: () => 0 },
  );
  enterScene(app, "a.scene");
  const fx = app.get(VisualEffects);
  const channel = fx.start(
    Effect.runSync(fx.prepare({ ...sustained, layers: [dust, { ...shards, start: 0.1 }] }, file)),
    { seed: 1 },
  );
  app.frame(0);
  expect(app.get(Particles).views).toHaveLength(12);
  enterScene(app, "b.scene");
  expect(channel.state).toBe("retired");
  app.frame(0.2);
  expect(app.get(Particles).views).toHaveLength(0);
});

test("corrected gameplay keeps same-key occurrences and hashes identical with or without presentation", () => {
  const hit = defineEvent("Landing", () => ({ key: 7 }));
  function run(mode: "enabled" | "disabled" | "headless") {
    const builder = createApp({ deterministic: true, rollback: true, seed: 51, maxEntities: 64 })
      .event(hit)
      .system("update", "hit", (app) => (world) => {
        if (app.stepIndex !== 1) return;
        world.events.alloc(hit);
        world.events.alloc(hit);
      });
    builder
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(cameraPlugin)
      .use(particlesPlugin({ effects }));
    // The Arena hash includes the component schema even when there is no drawing backend.
    if (mode === "headless") registerRenderComponents(builder);
    else builder.use(headlessRender()).use(visualEffectsPlugin());
    const app = buildTestApp(builder);
    for (let i = 0; i < 2; i++) {
      const camera = app.world.spawn();
      addTransform(app.world, camera, { x: i * 500 });
      app.world.add(camera, Camera2D);
    }
    const fx = app.tryGet(VisualEffects);
    const handle = fx && Effect.runSync(fx.prepare(sustained, file));
    const channel = mode === "enabled" ? fx!.start(handle!, { seed: 42 }) : undefined;
    const events: number[][] = [];
    app.onceEvent(
      hit,
      (e) => e.key,
      ({ key }, step, nth) => {
        events.push([key, step, nth]);
        if (channel) fx!.start(handle!, { seed: key + step * 10 + nth });
        channel?.send({ ...impact, key, step, occurrence: nth });
      },
    );
    app.step();
    const snapshot = app.world.snapshot();
    const hashes = [];
    for (let pass = 0; pass < 2; pass++) {
      if (pass) app.world.restore(snapshot);
      app.tryGet(Render)?.setQuality(pass ? "low" : "high");
      app.stepN(2);
      app.frame(0);
      if (channel) {
        expect(app.get(Render).views).toHaveLength(2);
        expect(channel.inspect(0).events.map((e) => e.occurrence)).toEqual([1, 2]);
      }
      hashes.push(app.world.stateHash());
      expect(app.tryGet(Particles)?.views.reduce((n, v) => n + v.count, 0) ?? 0).toBe(
        mode === "enabled" ? 72 : 0,
      );
    }
    expect(events).toHaveLength(2);
    return { events, hashes };
  }
  const enabled = run("enabled");
  expect(run("disabled")).toEqual(enabled);
  expect(run("headless")).toEqual(enabled);
});
test("clear drops a queued composition before its first layer enters", () => {
  const { app, fx, handle, particles, positions } = setup({
    ...landing,
    layers: [{ ...dust, start: 0.1 }],
  });
  fx.play(handle, { seed: 1 });
  app.frame(0);
  particles.clear();
  app.frame(0.2);
  expect(positions()).toEqual([]);
});

test("admission covers the ellipse when only six positions fit", () => {
  const { app, fx, handle, positions } = setup(
    { ...landing, layers: [{ ...dust, placement: { ...dust.placement, phase: 0, jitter: 0 } }] },
    6,
  );
  const preview = fx.preview(handle, { seed: 1 });
  preview.sample(0);
  app.frame(0);
  expect(preview.costs[0]).toMatchObject({ admitted: 6, dropped: 6, requested: 12 });
  const sectors = positions().map(
    ([x, y]) => (Math.round((Math.atan2(y / 75, x / 130) * 6) / Math.PI) + 12) % 12,
  );
  expect(sectors.sort((a, b) => a - b)).toEqual([0, 2, 4, 6, 8, 10]);
});
