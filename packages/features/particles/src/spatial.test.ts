import { expect, test } from "bun:test";
import { defineScene, registerScene, scenesPlugin, enterScene } from "@takten/scene/runtime";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { affine3D } from "@takten/math";
import { particleBindings3D } from "@takten/graphics3d";
import { headlessRender, Render } from "@takten/render";
import { transformPlugin, transform3D, addTransform3D, Transform3D } from "@takten/transform";
import { spatialParticles } from "./spatial";
import {
  compileParticleProgram,
  defineEffect3D,
  Particles,
  ParticleEmitter3D,
  particlesPlugin,
  type Effect3DRecipe,
} from "./index";

const recipe = {
  space: "spatial",
  seed: 3,
  maximum: 32,
  spawn: { kind: "burst", count: 4 },
  shape: { kind: "point" },
  lifetime: [1, 1],
  speed: [2, 2],
  gravity: { x: 0, y: 0, z: 0 },
  drag: 0,
  ground: { kind: "none" },
  size: [
    [0, 1],
    [1, 3],
  ],
  opacity: [
    [0, 1],
    [1, 0],
  ],
  tint: 0xff7744,
  outputs: [{ kind: "billboard", texture: "spark.png" }],
  priority: "impact",
} as const satisfies Effect3DRecipe;

function setup() {
  return buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 17 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(particlesPlugin()),
  );
}

test("spatial recipes sample the same motion as full programs across cadences and spaces", () => {
  const app = setup();
  for (const space of ["local", "world"] as const)
    for (const shape of [
      recipe.shape,
      { kind: "cone", direction: { x: 0, y: 1, z: 0 }, halfAngle: 0.3 },
      { kind: "sphere", radius: 2 },
    ] as const) {
      const rate = shape.kind === "sphere";
      const source = defineEffect3D(
        { ...recipe, shape, spawn: rate ? { kind: "rate", perSecond: 10 } : recipe.spawn },
        "flight",
        space,
      );
      const program = compileParticleProgram(source);
      const reference = compileParticleProgram({
        emitters: [
          {
            id: "flight",
            capacity: 32,
            space,
            lifetime: 1,
            speed: 2,
            shape: shape.kind === "cone" ? { kind: "cone", halfAngle: 0.3 } : shape,
            ...(rate ? { rate: 10 } : { bursts: [{ at: 0, count: 4 }] }),
          },
        ],
      });
      const scene = app.get(Particles).programScene();
      const slow = app.get(Particles).programScene();
      const options = {
        seed: 5,
        anchorAt: (t: number) => ({ ...affine3D.identity(), m03: t * 4 }),
      };
      const rows = scene.play("recipe", program, options).view("flight");
      const full = slow.play("reference", reference, options).view("flight");
      for (let tick = 0; tick <= 30; tick++) {
        scene.sample(tick / 60);
        if (tick % 6 === 0) slow.sample(tick / 60);
        app.frame(0);
      }
      expect(rows.count).toBe(rate ? 5 : 4);
      for (let i = 0; i < rows.count; i++)
        expect(rows.worldPosition(i)).toEqual(full.worldPosition(i));
      if (!rate) {
        expect(rows.value("size", 0)).toBeCloseTo(2);
        expect(rows.value("opacity", 0)).toBeCloseTo(0.5);
      }
      scene.cancel();
      slow.cancel();
    }
});

test("spatial recipe diagnostics identify malformed bindings at their authored path", () => {
  for (const [field, change] of [
    ["shape.halfAngle", { shape: { kind: "cone", direction: { x: 1, y: 0, z: 0 }, halfAngle: 4 } }],
    ["lifetime", { lifetime: [2, 1] }],
    ["speed", { speed: [-1, 0] }],
    ["drag", { drag: -1 }],
    ["opacity", { opacity: [[0, 2]] }],
    [
      "size",
      {
        size: [
          [0, 1],
          [0, 2],
        ],
      },
    ],
    ["endAttribute", { outputs: [{ kind: "beam", width: 1, endAttribute: "missing" }] }],
    [
      "edgeAttribute",
      { outputs: [{ kind: "ribbon", width: 1, length: 3, edgeAttribute: "velocity" }] },
    ],
  ] as const) {
    expect(() => defineEffect3D({ ...recipe, ...change }, "gate")).toThrow(
      new RegExp("gate.*" + field),
    );
  }
});

test("contact precedes death and the remaining tick uses friction and restitution", () => {
  const app = setup();
  const source = defineEffect3D({
    ...recipe,
    spawn: { kind: "burst", count: 1 },
    shape: { kind: "cone", direction: { x: 3, y: -4, z: 0 }, halfAngle: 0 },
    speed: [5, 5],
    lifetime: [1 / 60, 1 / 60],
    ground: {
      kind: "plane",
      normal: { x: 0, y: 1, z: 0 },
      offset: 0,
      friction: 0.5,
      restitution: 0.25,
    },
  });
  const scene = app.get(Particles).programScene();
  const events: import("./index").ProgramEvent[] = [];
  scene.play("flight", compileParticleProgram(source), {
    anchorAt: () => ({ ...affine3D.identity(), m13: 1 / 30 }),
    onEvent: (e) => events.push(e),
  });
  scene.sample(1 / 60);
  app.frame(0);
  expect(events.map((e) => e.kind)).toEqual(["birth", "contact", "death"]);
  expect(events[1]!.at).toBeCloseTo(1 / 120, 8);
  expect(events[2]!.position.y).toBeCloseTo(1 / 120, 8);
  expect(events[2]!.position.x).toBeCloseTo(4.5 / 120, 8);
});

test("a missing sweep revision fails at its tick or uses the authored plane", () => {
  for (const alternative of [undefined, { normal: { x: 0, y: 1, z: 0 }, offset: 0 }]) {
    const app = setup();
    const scene = app.get(Particles).programScene();
    const program = compileParticleProgram(
      defineEffect3D(
        {
          ...recipe,
          ground: {
            kind: "query",
            radius: 0.1,
            layers: 2,
            restitution: 0,
            friction: 0,
            alternative,
          },
        },
        "rain",
      ),
    );
    const play = scene.play("rain", program, {
      sources: { ground: { kind: "contacts", sample: () => undefined } },
    });
    scene.sample(0.1);
    if (alternative) {
      app.frame(0);
      expect(play.revisions.get("ground")).toBe("plane:alternative");
      expect(play.queries).toBe(0);
    } else expect(() => app.frame(0)).toThrow(/rain.*ground.*tick 0/);
  }
});

test("private recipe samples verify the selected query source without consuming a tick or contact", () => {
  const query = { kind: "query", radius: 0, layers: 1, restitution: 0, friction: 0 } as const;
  const waiting = {
    ...recipe,
    spawn: { kind: "rate", perSecond: 0 },
    ground: query,
    outputs: [
      { kind: "beam", width: 0.1, endAttribute: "origin" },
      { kind: "ribbon", width: 0.05, length: 2, edgeAttribute: "origin" },
    ],
  } as const satisfies Effect3DRecipe;
  let reads = 0;
  for (const host of [true, false]) {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(transform3D())
        .use(headlessRender())
        .use(
          particlesPlugin({
            spatial: spatialParticles(
              {
                waiting,
                alternate: {
                  ...waiting,
                  ground: { ...query, alternative: { normal: { x: 0, y: 1, z: 0 }, offset: 0 } },
                },
              },
              host
                ? {
                    ground: {
                      kind: "contacts",
                      sample: () => {
                        reads++;
                        return { revision: "live", value: () => [] };
                      },
                    },
                  }
                : {},
            ),
          }),
        ),
    );
    const api = app.get(Particles);
    const selected = api.prepareEffect3D("waiting", "world");
    if (host) expect(selected.sample().map((binding) => binding.kind)).toEqual(["beam", "ribbon"]);
    else expect(() => selected.sample()).toThrow(/ground requires host contacts/);
    expect(api.prepareEffect3D("alternate", "local").sample()).toHaveLength(2);
    expect(reads).toBe(0);
    expect([...particleBindings3D(app)]).toHaveLength(0);
    expect(app.stepIndex).toBe(0);
  }
});

test("spatial plays honor holds, overrides, cancellation and emitter replacement", () => {
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, seed: 7 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(transform3D())
      .use(headlessRender())
      .use(
        particlesPlugin({
          spatial: spatialParticles({
            pulse: recipe,
            rain: { ...recipe, spawn: { kind: "rate", perSecond: 60 } },
          }),
        }),
      ),
  );
  const api = app.get(Particles);
  const handle = api.effect3D("pulse");
  const origin = { x: 1, y: 2, z: 3 };
  const a = api.burst3D(handle, origin, 9, { sizeScale: 2, countScale: 0.5, clock: "scaled" });
  const b = api.burst3D(handle, origin, 9, { clock: "real" });
  const pause = app.time.hold(0);
  app.frame(0.1);
  expect(a.rows.count).toBe(2);
  expect(a.rows.value("size", 0)).toBe(2);
  expect(a.rows.worldPosition(0)).toEqual(origin);
  expect(b.rows.worldPosition(0).y).toBeCloseTo(2.2);
  a.cancel();
  a.cancel();
  expect([...particleBindings3D(app)]).toHaveLength(1);
  pause.release();
  const world = app.world;
  const owner = world.spawn();
  addTransform3D(world, owner, { x: 4 });
  world.add(owner, ParticleEmitter3D, { effect: api.effect3D("rain"), rateScale: 0.5 });
  app.stepN(1);
  app.frame(0.1);
  const rows = () =>
    [...particleBindings3D(app)].flatMap((b) => ("particles" in b ? [b.particles] : []));
  expect(rows()[1]!.count).toBe(3);
  world.setField(owner, ParticleEmitter3D, "active", false);
  app.frame(0.1);
  expect(rows()[1]!.count).toBe(3);
  world.destroyImmediate(owner);
  const reused = world.spawn();
  addTransform3D(world, reused);
  world.add(reused, ParticleEmitter3D, { effect: handle });
  app.stepN(1);
  app.frame(0);
  expect(rows().map((row) => row.count)).toEqual([4, 4]);
  expect(rows()[1]!.value("size", 0)).toBe(1);
  api.clear();
  expect(rows()).toEqual([]);
});

test("scene exit cancels one-shots and releases live occupancy before the next scene", () => {
  const app = buildTestApp(
    createApp()
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(transform3D())
      .use(assetsPlugin)
      .use(headlessRender())
      .use(particlesPlugin({ spatial: spatialParticles({ embers: recipe }) })),
  );
  const a = defineScene({ id: "start" }),
    b = defineScene({ id: "finish" });
  registerScene(app, a);
  registerScene(app, b);
  enterScene(app, a);
  const api = app.get(Particles);
  const play = api.burst3D(api.effect3D("embers"), { x: 0, y: 0, z: 0 }, 1);
  app.frame(0);
  expect(play.rows.count).toBe(4);
  enterScene(app, b);
  expect(play.rows.count).toBe(0);
  expect([...particleBindings3D(app)]).toHaveLength(0);
});

test("read-only sweeps use the first hit, charge one query and preserve the gameplay hash", () => {
  const app = setup();
  const hash = app.world.stateHash();
  const scene = app.get(Particles).programScene();
  const source = defineEffect3D({
    ...recipe,
    spawn: { kind: "burst", count: 1 },
    shape: { kind: "cone", direction: { x: 3, y: -4, z: 0 }, halfAngle: 0 },
    speed: [5, 5],
    lifetime: [1 / 60, 1 / 60],
    ground: { kind: "query", radius: 0.1, layers: 2, friction: 0.5, restitution: 0.25 },
  });
  const events: import("./index").ProgramEvent[] = [];
  const play = scene.play("flight", compileParticleProgram(source), {
    anchorAt: () => ({ ...affine3D.identity(), m13: 1 / 30 }),
    onEvent: (e) => events.push(e),
    sources: {
      ground: {
        kind: "contacts",
        sample: (tick) => ({
          revision: String(tick),
          value: (_from, _to, query) => {
            expect(query).toMatchObject({ radius: 0.1, layers: 2 });
            return [0.75, 0.5].map((fraction) => ({
              collider: "floor",
              fraction,
              normal: { x: 0, y: 1, z: 0 },
            }));
          },
        }),
      },
    },
  });
  scene.sample(1 / 60);
  app.frame(0);
  expect(events.map((e) => e.kind)).toEqual(["birth", "contact", "death"]);
  expect(events[1]!.at).toBeCloseTo(1 / 120, 8);
  expect(events[2]!.position.y).toBeCloseTo(1 / 120, 8);
  expect(events[2]!.position.x).toBeCloseTo(4.5 / 120, 8);
  expect(play.queries).toBe(1);
  expect(play.revisionBytes).toBe(4);
  expect(app.world.stateHash()).toBe(hash);
});

const zero = { x: 0, y: 0, z: 0 };
function limited(
  capacity: number,
  recipes: Record<string, Effect3DRecipe>,
  sources: Parameters<typeof spatialParticles>[1] = {},
) {
  return createApp({ deterministic: true, rollback: true, seed: 7, maxStepsPerFrame: 10 })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(transform3D())
    .use(headlessRender())
    .use(
      particlesPlugin({
        spatial: spatialParticles(recipes, sources),
        budget: { low: capacity, medium: capacity, high: capacity },
      }),
    );
}
function occupancy(app: import("@takten/core").App) {
  let particles = -1;
  app.forEachBudget((usage) => {
    if (usage.owner === "particles" && usage.resource === "particles") particles = usage.used;
  });
  return [particles, app.get(Render).effectUsage.instances];
}

test("invalid burst inputs fail synchronously before creating any play or binding", () => {
  const app = buildTestApp(limited(4, { blink: recipe }));
  const api = app.get(Particles),
    handle = api.effect3D("blink");
  for (const key of ["x", "y", "z"])
    expect(() => api.burst3D(handle, { ...zero, [key]: NaN }, 1)).toThrow(/blink.*origin/);
  for (const seed of [NaN, -1, 0x100000000, 1.5])
    expect(() => api.burst3D(handle, zero, seed)).toThrow(/blink.*seed/);
  expect(() => api.burst3D(handle, zero, 1, { clock: "unknown" as "real" })).toThrow(
    /blink.*clock/,
  );
  app.frame(0);
  expect([...particleBindings3D(app)]).toHaveLength(0);
  expect(occupancy(app)).toEqual([0, 0]);
});

test("a failed sweep releases a partial birth, with no stale notifications after cancellation", () => {
  const app = buildTestApp(
    limited(
      4,
      {
        blink: recipe,
        rain: {
          ...recipe,
          spawn: { kind: "rate", perSecond: 90 },
          ground: { kind: "query", radius: 0, layers: 1, friction: 0, restitution: 0 },
        },
      },
      {
        ground: {
          kind: "contacts",
          sample: () => ({
            revision: "scene",
            value: () => [{ collider: "broken", normal: { x: 0, y: 1, z: 0 }, fraction: NaN }],
          }),
        },
      },
    ),
  );
  const api = app.get(Particles);
  const events: string[] = [];
  const failed = api.burst3D(api.effect3D("rain"), zero, 1, {
    onEvent: (e) => events.push(e.kind),
  });
  expect(() => app.frame(1 / 60)).toThrow(/invalid contact fraction/);
  expect(occupancy(app)).toEqual([0, 0]);
  failed.cancel();
  failed.cancel();
  api.clear();
  const next = api.burst3D(api.effect3D("blink"), zero, 1);
  app.frame(0);
  expect(next.rows.count).toBe(4);
  expect(occupancy(app)).toEqual([4, 4]);
  expect(events).toEqual([]);
});

test("cancelling from a birth listener releases both limits exactly once and drops queued callbacks", () => {
  const app = buildTestApp(limited(4, { blink: recipe }));
  const api = app.get(Particles);
  let delivered = 0;
  const play = api.burst3D(api.effect3D("blink"), zero, 1, {
    onEvent() {
      delivered++;
      play.cancel();
      play.cancel();
    },
  });
  app.frame(0);
  expect(delivered).toBe(1);
  expect(occupancy(app)).toEqual([0, 0]);
  const scene = api.programScene();
  const replacement = scene.play("again", compileParticleProgram(defineEffect3D(recipe)));
  scene.sample(0);
  api.flushControls();
  expect(occupancy(app)).toEqual([4, 4]);
  replacement.retire();
  replacement.cancel();
  scene.cancel();
  expect(occupancy(app)).toEqual([0, 0]);
});

test("replacing an emitter funds its successor within the same display frame", () => {
  const app = buildTestApp(limited(4, { blink: recipe }));
  const { world } = app;
  function add() {
    const owner = world.spawn();
    addTransform3D(world, owner);
    world.add(owner, ParticleEmitter3D, { effect: app.get(Particles).effect3D("blink") });
    return owner;
  }
  const first = add();
  app.frame(0);
  expect(occupancy(app)).toEqual([4, 4]);
  world.destroyImmediate(first);
  add();
  app.frame(0);
  expect(occupancy(app)).toEqual([4, 4]);
  app.get(Particles).clear();
  expect(occupancy(app)).toEqual([0, 0]);
});

test("spatial emitters require a registered transform storage before configuring particles", () => {
  const builder = createApp().use(transformPlugin).use(assetsPlugin);
  expect(() =>
    builder.use(particlesPlugin({ spatial: spatialParticles({ blink: recipe }) })),
  ).toThrow(/requires .*transform3D/);
});

test("scaled and real recipe clocks arbitrate by real birth time across frame parts", () => {
  const rate = (perSecond: number): Effect3DRecipe => ({
    ...recipe,
    spawn: { kind: "rate", perSecond },
  });
  const app = buildTestApp(limited(1, { slow: rate(60), fast: rate(20) }));
  const api = app.get(Particles);
  const fast = api.burst3D(api.effect3D("fast"), zero, 1, { clock: "real" });
  const slow = api.burst3D(api.effect3D("slow"), zero, 1, { clock: "scaled" });
  app.frame(0);
  app.time.slow({ scale: 0.5, seconds: 0.09 });
  app.frame(0.1);
  expect([fast.rows.count, slow.rows.count]).toEqual([0, 1]);
});

for (const space of ["world", "local"] as const)
  test("fixed-step emitter poses survive first display, holds and restores in " + space, () => {
    for (const hz of [30, 60, 120]) {
      const app = buildTestApp(
        limited(32, {
          rain: { ...recipe, speed: [0, 0], spawn: { kind: "rate", perSecond: 60 } },
        }).system("update", "move", ({ world }) => () => {
          const i = world.getField(owner, Transform3D, "x");
          world.setField(owner, Transform3D, "x", i === 1 ? 4 : i + 1);
        }),
      );
      const { world } = app;
      const owner = world.spawn();
      addTransform3D(world, owner);
      world.add(owner, ParticleEmitter3D, { effect: app.get(Particles).effect3D("rain"), space });
      const positions = () =>
        [...particleBindings3D(app)].flatMap((b) =>
          "particles" in b
            ? Array.from({ length: b.particles.count }, (_, i) => b.particles.worldPosition(i).x)
            : [],
        );
      for (let frame = 0; frame < hz / 10; frame++) app.frame(1 / hz);
      const expected = space === "world" ? [0, 1, 4, 5, 6, 7] : [7, 7, 7, 7, 7, 7];
      expect(positions()).toEqual(expected);
      const saved = world.snapshot();
      const pause = app.time.hold(0);
      app.frame(0.1);
      pause.release();
      expect(positions()).toEqual(expected);
      app.frame(1 / 30);
      world.restore(saved);
      app.frame(0);
      expect(positions()).toEqual([]);
      app.frame(1 / 60);
      expect(positions()).toEqual([8]);
    }
  });

test("a sweep can clear the frame while its birth is still provisional", () => {
  const app = buildTestApp(
    limited(
      4,
      {
        rain: {
          ...recipe,
          spawn: { kind: "rate", perSecond: 90 },
          ground: { kind: "query", radius: 0, layers: 1, friction: 0, restitution: 0 },
        },
      },
      {
        ground: {
          kind: "contacts",
          sample: () => ({
            revision: "scene",
            value: () => {
              api.clear();
              return [];
            },
          }),
        },
      },
    ),
  );
  const api = app.get(Particles);
  const burst = api.burst3D(api.effect3D("rain"), zero, 2);
  app.frame(1 / 60);
  expect(burst.rows.count).toBe(0);
  expect(occupancy(app)).toEqual([0, 0]);
  expect([...particleBindings3D(app)]).toHaveLength(0);
});

test("retiring inside a sweep cannot reactivate a compacted row or overwrite another play", () => {
  let retire: () => void;
  const app = buildTestApp(
    limited(
      8,
      {
        blink: recipe,
        rain: {
          ...recipe,
          ground: { kind: "query", radius: 0, layers: 1, friction: 0, restitution: 0 },
        },
      },
      {
        ground: {
          kind: "contacts",
          sample: () => ({
            revision: "scene",
            value: () => {
              retire();
              return [];
            },
          }),
        },
      },
    ),
  );
  const api = app.get(Particles);
  const play = api.burst3D(api.effect3D("rain"), zero, 2);
  retire = play.cancel;
  const other = api.burst3D(api.effect3D("blink"), zero, 1);
  app.frame(1 / 60);
  expect(play.rows.count).toBe(0);
  expect(occupancy(app)).toEqual([4, 4]);
  other.cancel();
  expect(occupancy(app)).toEqual([0, 0]);
});

test("an emitter created on the second fixed step starts at the same display time at 30 and 60 Hz", () => {
  for (const hz of [30, 60, 120]) {
    const app = buildTestApp(
      limited(8, { rain: { ...recipe, spawn: { kind: "rate", perSecond: 60 } } }).system(
        "update",
        "spawn",
        (app) => () => {
          if (app.stepIndex !== 1) return;
          const owner = app.world.spawn();
          addTransform3D(app.world, owner, { x: 5 });
          app.world.add(owner, ParticleEmitter3D, { effect: app.get(Particles).effect3D("rain") });
        },
      ),
    );
    for (let i = 0; i < hz / 30; i++) app.frame(1 / hz);
    // No birth before the owner exists. The first rate tick follows its creation.
    expect(occupancy(app)).toEqual([0, 0]);
    for (let i = 0; i < hz / 30; i++) app.frame(1 / hz);
    expect(occupancy(app)).toEqual([2, 2]);
  }
});

test("initialization failure releases only that play and withdraws its pending events", () => {
  const app = buildTestApp(limited(8, { blink: recipe }));
  const api = app.get(Particles);
  const other = api.burst3D(api.effect3D("blink"), zero, 1);
  app.frame(0);
  const scene = api.programScene();
  const broken = scene.play("bad", compileParticleProgram(defineEffect3D(recipe)), {
    anchorAt: () => ({ ...affine3D.identity(), m03: NaN }),
  });
  scene.sample(0);
  expect(() => api.flushControls()).toThrow(/origin/);
  expect(occupancy(app)).toEqual([4, 4]);
  broken.cancel();
  scene.cancel();
  expect(other.rows.count).toBe(4);
  expect(occupancy(app)).toEqual([4, 4]);
  other.cancel();
  expect(occupancy(app)).toEqual([0, 0]);
});

test("continuous recipe scale carries fractions per copy and coexists with rounded bursts", () => {
  const app = buildTestApp(
    limited(12, { flash: recipe, stream: { ...recipe, spawn: { kind: "rate", perSecond: 60 } } }),
  );
  const api = app.get(Particles);
  const flash = api.burst3D(api.effect3D("flash"), zero, 1, { countScale: 0.625 });
  const a = api.burst3D(api.effect3D("stream"), zero, 2, { countScale: 0.5 });
  const b = api.burst3D(api.effect3D("stream"), zero, 3, { countScale: 0.25 });
  app.frame(3 / 60);
  expect([flash.rows.count, a.rows.count, b.rows.count]).toEqual([3, 1, 0]);
  app.frame(1 / 60);
  expect([flash.rows.count, a.rows.count, b.rows.count]).toEqual([3, 2, 1]);
});

test("a real-time world stream stays on its held pose until simulation resumes", () => {
  const app = buildTestApp(
    limited(16, {
      rain: { ...recipe, spawn: { kind: "rate", perSecond: 60 }, speed: [0, 0] },
    }).system(
      "update",
      "move",
      ({ world }) =>
        () =>
          world.setField(owner, Transform3D, "x", world.getField(owner, Transform3D, "x") + 1),
    ),
  );
  const { world } = app;
  const owner = world.spawn();
  addTransform3D(world, owner);
  world.add(owner, ParticleEmitter3D, {
    effect: app.get(Particles).effect3D("rain"),
    clock: "real",
  });
  app.frame(1 / 60);
  app.time.freeze({ seconds: 2 / 60 });
  app.frame(4 / 60);
  const positions = [...particleBindings3D(app)].flatMap((b) =>
    "particles" in b
      ? Array.from({ length: b.particles.count }, (_, i) => b.particles.worldPosition(i).x)
      : [],
  );
  expect(positions).toEqual([0, 0, 0, 1, 2]);
});

test("spatial row reads keep emitter registers distinct from scaled attributes and world endpoints", () => {
  const app = setup();
  const scene = app.get(Particles).programScene();
  const plan = compileParticleProgram({
    emitters: [
      {
        ...defineEffect3D(recipe, "spark", "local").emitters[0]!,
        emitterInit: [
          { id: "gain", write: "size", value: 3 },
          { id: "point", write: "target", value: { x: 1, y: 2, z: 3 } },
        ],
      },
    ],
  });
  const rows = scene
    .play("run", plan, { sizeScale: 2, anchorAt: () => ({ ...affine3D.identity(), m03: 5 }) })
    .view("spark");
  scene.sample(0);
  app.frame(0);
  expect(rows.value("emitter.size", 0)).toBe(3);
  expect(rows.value("emitter.target", 0)).toEqual({ x: 1, y: 2, z: 3 });
  expect(rows.value("size", 0)).toBe(2);
  expect(rows.value("origin", 0)).toEqual({ x: 5, y: 0, z: 0 });
});
