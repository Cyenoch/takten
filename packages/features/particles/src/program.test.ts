import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { headlessRender, Render } from "@takten/render";
import { addTransform, transformPlugin } from "@takten/transform";
import {
  compileParticleProgram,
  eachSimParticle,
  Particles,
  particlesPlugin,
  SimParticles,
  type ProgramEmitter,
} from "./index";

const step = 1 / 60;

function setup(limit = 2500) {
  const app = buildTestApp(
    createApp({ rollback: true, deterministic: true, seed: 7 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(particlesPlugin({ budget: { high: limit } })),
  );
  const particles = app.get(Particles);
  const scene = particles.programScene();
  function sample(tick: number) {
    scene.sample(tick * step);
    app.frame(0);
  }
  return { app, particles, scene, sample };
}

test("a temperature follows its logical birth through compaction and starts fresh on reuse", () => {
  const { scene, sample } = setup();
  const emitter: ProgramEmitter = {
    id: "sparks",
    capacity: 2,
    lifetime: 2 * step,
    bursts: [
      { at: 0, count: 1 },
      { at: step, count: 1 },
      { at: 2 * step, count: 1 },
    ],
    spawn: [{ id: "heat", write: "temperature", value: 10 }],
    update: [
      {
        id: "cool",
        write: "temperature",
        value: { op: "subtract", left: "temperature", right: 2 },
      },
    ],
    render: [
      { id: "sprite", write: "red", value: "temperature" },
      { id: "light", write: "power", value: "temperature" },
    ],
  };
  expect(() => compileParticleProgram({ emitters: [{ ...emitter, spawn: [] }] })).toThrow(
    /sparks.*cool.*left.*temperature/,
  );
  const play = scene.play("flame", compileParticleProgram({ emitters: [emitter] }));
  sample(2);
  const view = play.view("sparks");
  expect(view.count).toBe(2);
  expect(view.value("id", 0)).toBe(1);
  expect(view.value("red", 0)).toBe(8);
  expect(view.value("power", 0)).toBe(8);
  expect(view.value("power", 1)).toBe(10);
});

test("birth and render stages read vector parameters at their own time within a tick", () => {
  const { scene, sample } = setup();
  const red = { x: 1, y: 0, z: 0 };
  const blue = { x: 0, y: 0, z: 1 };
  const value = { op: "parameter", name: "tint", initial: red } as const;
  const program = compileParticleProgram({
    emitters: [
      {
        id: "spark",
        capacity: 2,
        lifetime: 1,
        bursts: [
          { at: 0.005, count: 1 },
          { at: 0.015, count: 1 },
        ],
        spawn: [{ id: "base", write: "initialColor", value }],
        render: [{ id: "draw", write: "currentColor", value }],
      },
    ],
  });
  const play = scene.play("fire", program, {
    start: 2 * step,
    parametersAt: (age) => ({ tint: age < 0.01 ? red : blue }),
  });
  sample(3);
  const view = play.view("spark");
  expect(view.value("initialColor", 0)).toEqual(red);
  expect(view.value("initialColor", 1)).toEqual(blue);
  expect(view.value("currentColor", 0)).toEqual(blue);
});

test("curve forces obey stack order without changing unrelated random lanes", () => {
  const { scene, sample } = setup();
  const pull = {
    id: "pull",
    write: "velocity",
    value: {
      op: "add",
      left: "velocity",
      right: {
        op: "multiply",
        left: { op: "normalize", vector: "position" },
        right: { op: "curve", source: "power", at: "age" },
      },
    },
  } as const;
  const drag = { id: "drag", op: "drag", rate: 60 } as const;
  const base = {
    id: "dust",
    lifetime: 1,
    capacity: 4,
    bursts: [{ at: 0, count: 1 }],
    spawn: [
      { id: "origin", write: "position", value: { x: 1, y: 0, z: 0 } },
      { id: "size", write: "size", value: { op: "random", lane: 3 } },
    ],
  } as const;
  const program = (update: ProgramEmitter["update"]) =>
    compileParticleProgram({ emitters: [{ ...base, update }] });
  const options = {
    sources: {
      power: {
        kind: "curve",
        sample: () => ({ revision: "power-1", value: (t: number) => t * 60 }),
      },
    },
  } as const;
  const first = scene.play("first", program([pull, drag]), options);
  const second = scene.play("second", program([drag, pull]), options);
  const third = scene.play("third", program([{ ...pull, enabled: false }, drag]));
  sample(1);
  expect(first.view("dust").value("velocity", 0)).toMatchObject({ x: expect.closeTo(0.36788, 4) });
  expect(second.view("dust").value("velocity", 0)).toMatchObject({ x: 1 });
  expect(third.view("dust").value("velocity", 0)).toMatchObject({ x: 0 });
  expect(third.view("dust").value("size", 0)).toBe(second.view("dust").value("size", 0));
});

const pose = { x: 0, y: 0, z: 0, qx: 0, qy: 0, qz: 0, qw: 1, scaleX: 1, scaleY: 1, scaleZ: 1 };

test("distance births interpolate a moving source, skip holds and break at a teleport", () => {
  const { scene, sample } = setup();
  const plan = compileParticleProgram({
    emitters: [{ id: "lane", capacity: 16, lifetime: 1, transform: "anchor", distance: 2 }],
  });
  const play = scene.play("trail", plan, {
    sources: {
      anchor: {
        kind: "transform",
        sample: (tick) => ({
          revision: "a",
          value: { ...pose, x: [0, 2.2, 5, 5, 70][tick]!, teleport: tick === 4 },
        }),
      },
    },
  });
  sample(4);
  const lane = play.view("lane");
  expect(lane.count).toBe(10);
  for (let i = 0; i < 10; i++)
    expect(lane.value("position", i)).toMatchObject({ x: expect.closeTo((i + 1) * 0.5, 8) });
});

test("a masked spline and field use one captured revision across views", () => {
  const { scene, sample } = setup();
  const plan = compileParticleProgram({
    emitters: [
      {
        id: "path",
        capacity: 100,
        lifetime: 1,
        bursts: [{ at: 0, count: 100 }],
        shape: { kind: "spline", source: "line" },
        mask: "mask",
        transform: "anchor",
        update: [{ id: "flow", op: "field", source: "wind" }],
      },
    ],
  });
  let calls = 0;
  const play = scene.play("stream", plan, {
    sources: {
      line: {
        kind: "path",
        sample: () => ({ revision: "line-" + ++calls, value: (t) => ({ x: t, y: 0, z: 0 }) }),
      },
      mask: { kind: "mask", sample: () => ({ revision: "a", value: (t) => (t < 0.5 ? 0 : 1) }) },
      anchor: { kind: "transform", sample: () => ({ revision: "a", value: { ...pose, x: 3 } }) },
      wind: {
        kind: "field",
        sample: (tick) =>
          tick === 2 ? undefined : { revision: "a", value: () => ({ x: 60, y: 120, z: 180 }) },
      },
    },
  });
  sample(1);
  const view = play.view("path");
  expect(view.count).toBeGreaterThan(10);
  expect(view.count).toBeLessThan(100);
  for (let i = 0; i < view.count; i++)
    expect((view.value("position", i) as { x: number }).x).toBeGreaterThan(3.5);
  expect(view.value("velocity", 0)).toEqual({ x: 1, y: 2, z: 3 });
  sample(1);
  expect(play.revisions.get("line")).toBe("line-2");
  expect(() => sample(2)).toThrow(/path.*flow.*wind.*tick 2/);
});

test("rotating local and world launches, cone angles and once-only inheritance", () => {
  const { scene, sample } = setup();
  const base = {
    capacity: 16,
    lifetime: 1,
    transform: "anchor",
    shape: { kind: "spline", source: "point" },
    bursts: [{ at: 0, count: 1 }],
  } as const;
  const plan = compileParticleProgram({
    emitters: [
      { ...base, id: "local", space: "local" },
      {
        ...base,
        id: "streak",
        space: "local",
        transform: "scaled",
        spawn: [{ id: "speed", write: "velocity", value: { x: 0, y: 2, z: 0 } }],
      },
      { ...base, id: "world" },
      {
        id: "cone",
        transform: "anchor",
        capacity: 16,
        lifetime: 1,
        shape: { kind: "cone", halfAngle: 0.2 },
        bursts: [{ at: step, count: 16 }],
        inheritVelocity: 1,
        speed: 5,
      },
    ],
  });
  const play = scene.play("cast", plan, {
    sources: {
      point: {
        kind: "path",
        sample: () => ({ revision: "p", value: () => ({ x: 1, y: 0, z: 0 }) }),
      },
      anchor: {
        kind: "transform",
        sample: (t) => ({ revision: "a", value: t ? { ...pose, x: t, qw: 0, qz: 1 } : pose }),
      },
      scaled: {
        kind: "transform",
        sample: () => ({
          revision: "s",
          value: { ...pose, x: 12, y: -8, qw: 0, qz: 1, scaleY: 3 },
        }),
      },
    },
  });
  sample(2);
  expect(play.view("local").worldPosition(0)).toEqual({ x: 1, y: 0, z: 0 });
  expect(play.view("streak").worldVelocity(0)).toEqual({ x: 0, y: -6, z: 0 });
  expect(play.view("streak").value("velocity", 0)).toEqual({ x: 0, y: 2, z: 0 });
  expect(play.view("world").worldPosition(0)).toEqual({ x: 1, y: 0, z: 0 });
  sample(3);
  expect(play.view("local").worldPosition(0).x).toBe(2);
  expect(play.view("world").worldPosition(0).x).toBe(1);
  for (let row = 0; row < 16; row++) {
    const velocity = play.view("cone").value("velocity", row) as typeof pose;
    expect(velocity.y).toBeLessThanOrEqual(-4.9);
    expect(Math.abs(velocity.x - 60)).toBeLessThanOrEqual(1);
  }
});

test("spatial forces reverse circulation, constrain radius and keep launches finite", () => {
  const { scene, sample } = setup();
  const base = { capacity: 12, lifetime: 3, bursts: [{ at: 0, count: 12 }] } as const;
  const vortex = (id: string, rate: number): ProgramEmitter => ({
    ...base,
    id,
    spawn: [
      { id: "x", write: "position", value: { x: 1, y: 0, z: 0 } },
      { id: "spin", write: "spin", value: 3 },
    ],
    update: [
      { id: "gravity", op: "gravity", acceleration: { x: 0, y: -1, z: 0 } },
      { id: "pull", op: "attract", strength: 1 },
      { id: "turn", op: "orbit", rate },
      { id: "swirl", op: "curl", strength: 0.01 },
      { id: "integrate", op: "integrate" },
      { id: "radius", op: "radius", radius: 2 },
    ],
  });
  const play = scene.play(
    "vortex",
    compileParticleProgram({
      emitters: [
        vortex("a", 1),
        vortex("b", -1),
        { ...base, id: "sphere", shape: { kind: "sphere", radius: 3 } },
        { ...base, id: "box", shape: { kind: "box", halfSize: { x: 2, y: 3, z: 4 } } },
      ],
    }),
  );
  sample(30);
  expect(play.view("a").worldPosition(0).z).toBeLessThan(0);
  expect(play.view("b").worldPosition(0).z).toBeGreaterThan(0);
  expect(play.view("a").value("angle", 0)).toBeCloseTo(1.5);
  for (let i = 0; i < 12; i++) {
    for (const [id, radius] of [
      ["sphere", 3],
      ["a", 2],
    ] as const) {
      const { x, y, z } = play.view(id).worldPosition(i);
      expect(x * x + y * y + z * z).toBeCloseTo(radius * radius, 6);
    }
    const box = play.view("box").worldPosition(i);
    expect(Math.abs(box.x)).toBeLessThanOrEqual(2);
    expect(Math.abs(box.y)).toBeLessThanOrEqual(3);
    expect(Math.abs(box.z)).toBeLessThanOrEqual(4);
  }
});

test("the earliest swept contact bounces once and a later death preserves its endpoint", () => {
  const { scene, sample } = setup();
  const plan = compileParticleProgram({
    channels: { hit: 4, end: 4 },
    emitters: [
      {
        id: "bolt",
        capacity: 1,
        lifetime: 2 * step,
        bursts: [{ at: 0, count: 1 }],
        speed: 120,
        collision: { source: "wall", bounce: 1 },
        publish: { contact: "hit", death: "end" },
      },
      {
        id: "spark",
        capacity: 2,
        lifetime: 1,
        listen: ["hit"],
        event: [{ id: "bounce", write: "velocity", value: "event.normal" }],
      },
      { id: "ash", capacity: 2, lifetime: 1, listen: ["end"] },
    ],
  });
  const play = scene.play("shot", plan, {
    sources: {
      wall: {
        kind: "contacts",
        sample: () => ({
          revision: "wall-1",
          value: () =>
            [0.8, 0.25].map((fraction) => ({
              collider: "wall",
              fraction,
              normal: { x: 0, y: -1, z: 0 },
            })),
        }),
      },
    },
  });
  sample(1);
  expect(play.view("spark").count).toBe(0);
  sample(2);
  expect(play.view("spark").worldPosition(0).y).toBe(0.5);
  expect(play.view("spark").value("velocity", 0)).toEqual({ x: 0, y: -1, z: 0 });
  expect(play.view("spark").value("event.velocity", 0)).toEqual({ x: 0, y: 120, z: 0 });
  sample(3);
  expect(play.view("ash").worldPosition(0).y).toBeCloseTo(-3);
  expect(play.view("spark").count).toBe(1);
});

test("bounded channels deduplicate, sort and broadcast across plays in this scene only", () => {
  const { scene, sample, particles } = setup();
  const sender = compileParticleProgram({
    channels: { hits: 2 },
    emitters: [{ id: "producer", capacity: 3, lifetime: 1, publish: { external: "hits" } }],
  });
  const receiver = compileParticleProgram({
    channels: { hits: 2 },
    emitters: ["left", "right"].map((id) => ({ id, capacity: 5, lifetime: 1, listen: ["hits"] })),
  });
  const source = (x: number, ordinal: number) => ({
    emitter: "producer",
    ordinal,
    at: 0,
    position: { x, y: 0, z: 0 },
  });
  scene.play("z", sender, { events: (t) => (t ? [] : [source(3, 0)]) });
  scene.play("a", sender, { events: (t) => (t ? [] : [source(2, 1), source(1, 0), source(1, 0)]) });
  const play = scene.play("both", receiver);
  const other = particles.programScene();
  const isolated = other.play("both", receiver);
  other.sample(step);
  sample(1);
  for (const id of ["left", "right"]) {
    expect(play.view(id).count).toBe(2);
    expect(play.view(id).worldPosition(0).x).toBe(1);
    expect(play.view(id).worldPosition(1).x).toBe(2);
    expect(isolated.view(id).count).toBe(0);
  }
  expect(scene.overflow).toEqual([{ channel: "hits", producer: "z", count: 1 }]);
  sample(2);
  expect(play.view("left").count).toBe(2);
  const cancelled = scene.play("cancelled", sender, { events: () => [source(4, 0)] });
  sample(3);
  cancelled.cancel();
  sample(4);
  expect(play.view("left").count).toBe(2);
});

test("stopping a program drains motion without rate births, queued children or external input", () => {
  const { scene, sample } = setup();
  const program = compileParticleProgram({
    channels: { children: 4 },
    emitters: [
      {
        id: "parent",
        capacity: 8,
        lifetime: 3 * step,
        rate: 60,
        speed: 60,
        bursts: [{ at: 0, count: 1 }],
        publish: { birth: "children", death: "children" },
      },
      { id: "child", capacity: 8, lifetime: 1, listen: ["children"] },
    ],
  });
  const ticks: number[] = [];
  const play = scene.play("fire", program, {
    events(tick) {
      ticks.push(tick);
      return [];
    },
  });
  sample(0);
  scene.stop();
  scene.stop();
  expect(() => scene.play("late", program)).toThrow(/late/);
  sample(2);
  expect(play.complete).toBe(false);
  expect(play.view("parent").worldPosition(0).y).toBeCloseTo(2);
  expect(play.view("parent").admitted).toBe(1);
  expect(play.view("child").count).toBe(0);
  sample(4);
  expect(play.complete).toBe(true);
  expect(play.view("child").admitted).toBe(0);
  expect(ticks).toEqual([0]);
});

test("route validation precedes activation, including cycles across two plays", () => {
  const { scene } = setup();
  const emit = (id: string, input: string, output: string) => ({
    id,
    capacity: 1,
    lifetime: 1,
    listen: [input],
    publish: { birth: output },
  });
  const channels = { a: 1, b: 1 };
  const a = emit("main", "a", "b"),
    b = emit("other", "b", "a");
  expect(() => compileParticleProgram({ channels, emitters: [a, b] })).toThrow(/publish.*cycle/);
  scene.play("one", compileParticleProgram({ channels, emitters: [a] }));
  expect(() => scene.play("two", compileParticleProgram({ channels, emitters: [b] }))).toThrow(
    /publish.*cycle/,
  );
  expect(() =>
    compileParticleProgram({
      channels,
      emitters: [
        a,
        ...Array.from({ length: 17 }, (_, i) => ({
          id: "part" + i,
          listen: ["b"],
          capacity: 1,
          lifetime: 1,
        })),
      ],
    }),
  ).toThrow(/publish.*16/);
});

test("three complete neighbor iterations feed one particle pass independent of view reads", () => {
  const { scene, sample } = setup();
  const plan = compileParticleProgram({
    emitters: [
      {
        id: "tracer",
        capacity: 2,
        lifetime: 1,
        bursts: [{ at: 0, count: 1 }],
        render: [{ id: "tint", write: "tint", value: "dye" }],
      },
    ],
    grids: [{ id: "dye", width: 5, height: 1 }],
    passes: [
      { id: "add", op: "inject", input: "dye@0", output: "dye@1", x: 2, y: 0, value: 27 },
      { id: "smooth", op: "blur", input: "dye@1", output: "dye@2", iterations: 3 },
      { id: "tint", op: "sample", input: "dye@2", emitter: "tracer", write: "dye" },
    ],
  });
  const play = scene.play("jet", plan);
  sample(0);
  expect(play.view("tracer").value("tint", 0)).toBeCloseTo(5.25);
  sample(0);
  expect(play.view("tracer").value("dye", 0)).toBeCloseTo(5.25);
  expect(play.passes.map((p) => [p.id, p.iterations, p.work])).toEqual([
    ["add", 1, 5],
    ["smooth", 3, 15],
    ["tint", 1, 1],
  ]);
});

test("live programs share tier storage and iteration limits across scenes, and cancel frees both", () => {
  const app = buildTestApp(
    createApp().use(transformPlugin).use(assetsPlugin).use(headlessRender()).use(particlesPlugin()),
  );
  const particles = app.get(Particles);
  const scene = particles.programScene();
  const other = particles.programScene();
  const plan = (iterations: number) =>
    compileParticleProgram({
      emitters: [],
      grids: [{ id: "heat", width: 512, height: 512 }],
      passes: iterations
        ? [{ id: "smooth", op: "blur", input: "heat@0", output: "heat@1", iterations }]
        : [],
    });
  app.get(Render).setQuality("low");
  expect(() => scene.play("smoke", plan(2))).toThrow(/smoke.*low.*work/);
  const first = scene.play("smoke", plan(1));
  expect(first.allocatedBytes).toBeGreaterThan(512 * 512 * 16);
  expect(() => other.play("heat", plan(0))).toThrow(/heat.*low.*bytes/);
  first.cancel();
  first.cancel();
  const second = other.play("heat", plan(1));
  expect(second.allocatedBytes).toBe(first.allocatedBytes);
  app.get(Render).setQuality("high");
  scene.play("smoke", plan(2));
  other.sample(0);
  scene.sample(0);
  app.frame(0);
  expect(second.passes[0]!.work).toBe(512 * 512);
});

test("grid hazards and work overages fail before playback", () => {
  const check = (input: string, output: string, iterations = 1) =>
    compileParticleProgram({
      emitters: [],
      grids: [{ id: "heat", width: 512, height: 512 }],
      passes: [{ id: "smooth", op: "blur", input, output, iterations }],
    });
  expect(() => check("heat@0", "heat@0")).toThrow(/smooth.*heat@0/);
  expect(() => check("heat@2", "heat@3")).toThrow(/smooth.*heat@2/);
  expect(() => check("heat@0", "heat@1", 129)).toThrow(/smooth.*128/);
  expect(() => check("heat@0", "heat@1", 128)).toThrow(/smooth.*work/);
});

test("silent seek reconstructs a controlled trail and program child, then retires after the child", () => {
  const { particles, scene, app } = setup(12);
  const recipe = particles.effects.inline({
    max: 1,
    lifetime: 0.2,
    loop: false,
    speed: 12,
    bursts: [{ at: 0, count: 1 }],
    trail: { width: 2, seconds: 0.2 },
  });
  const control = particles.control(recipe, [{ seed: 2 }]);
  const plan = compileParticleProgram({
    channels: { ash: 1 },
    emitters: [
      {
        id: "flame",
        capacity: 1,
        lifetime: 2 * step,
        bursts: [{ at: step, count: 1 }],
        publish: { death: "ash" },
        speed: 60,
      },
      {
        id: "smoke",
        capacity: 1,
        lifetime: 3 * step,
        listen: ["ash"],
        spawn: [{ id: "shade", write: "gray", value: { op: "random", lane: 0 } }],
      },
    ],
  });
  const play = scene.play("fx", plan);
  const seek = (tick: number) => {
    scene.sample(tick * step);
    control.sample(tick * step);
    app.frame(0);
    const smoke = play.view("smoke");
    return {
      mesh: particles.views[0]?.trails?.mesh(1, 0)?.positions.slice(),
      rows: smoke.count,
      gray: smoke.count ? smoke.value("gray", 0) : undefined,
    };
  };
  const first = seek(5);
  expect(first.mesh).toBeDefined();
  expect(first.rows).toBe(1);
  expect(seek(0).rows).toBe(0);
  expect(play.complete).toBe(false);
  expect(seek(5)).toEqual(first);
  seek(7);
  expect(play.complete).toBe(true);
});

test("ordinary impacts and ambient programs share priority and leave simulation untouched", () => {
  const { particles, scene, sample, app } = setup(10);
  const hash = app.world.stateHash();
  const emitter = {
    id: "ambient",
    priority: "ambient",
    capacity: 8,
    lifetime: step,
    bursts: [
      { at: 0, count: 8 },
      { at: step, count: 8 },
    ],
  } as const;
  const play = scene.play("sky", compileParticleProgram({ emitters: [emitter] }));
  const impact = particles.effects.inline({
    max: 4,
    priority: "impact",
    lifetime: 1,
    loop: false,
    bursts: [{ at: 0, count: 4 }],
  });
  particles.burst(impact);
  sample(0);
  expect(particles.views[0]?.count).toBe(4);
  expect(play.view("ambient").count).toBe(2);
  expect(play.view("ambient").dropped).toBe(6);
  expect(play.view("ambient").reason).toBe("priority");
  sample(1);
  expect(play.view("ambient").value("id", 0)).toBe(8);
  expect(app.world.stateHash()).toBe(hash);
  expect(() =>
    particles.effects.inline({ max: 1, program: { emitters: [emitter] } } as never),
  ).toThrow(/unknown field.*program/);
  particles.clear();
  expect(play.view("ambient").count).toBe(0);
});

test("system and emitter registers, fixed pass iterations and a model source feed render once", () => {
  const { scene, sample } = setup();
  const plan = compileParticleProgram({
    init: [{ id: "scale", write: "base", value: 2 }],
    update: [{ id: "gain", write: "base", value: { op: "add", left: "base", right: 1 } }],
    emitters: [
      {
        id: "face",
        capacity: 1,
        lifetime: 1,
        shape: { kind: "model", source: "mesh" },
        speed: 3,
        emitterInit: [{ id: "start", write: "heat", value: "system.base" }],
        emitterUpdate: [
          { id: "step", write: "heat", value: { op: "add", left: "heat", right: 1 } },
        ],
        bursts: [{ at: 0, count: 1 }],
        spawn: [{ id: "color", write: "red", value: "emitter.heat" }],
        render: [{ id: "glow", write: "brightness", value: "red" }],
      },
    ],
    passes: [
      {
        op: "particles",
        id: "fade",
        input: "face@0",
        output: "face@1",
        iterations: 2,
        modules: [
          { id: "halve", write: "red", value: { op: "multiply", left: "red", right: 0.5 } },
        ],
      },
    ],
  });
  expect(() =>
    scene.play("bad", plan, {
      sources: { mesh: { kind: "surface", access: "device", sample: () => undefined } },
    }),
  ).toThrow(/face.*mesh.*host/);
  const play = scene.play("good", plan, {
    sources: {
      mesh: {
        kind: "surface",
        sample: () => ({
          revision: "pose-1",
          value: () => ({ position: { x: 1, y: 2, z: 3 }, normal: { x: 0, y: 0, z: 1 } }),
        }),
      },
    },
  });
  sample(0);
  expect(play.view("face").value("brightness", 0)).toBe(1);
  sample(1);
  expect(play.view("face").value("brightness", 0)).toBe(0.25);
  expect(play.view("face").worldPosition(0)).toEqual({ x: 1, y: 2, z: 3.05 });
});

test("rate sampling and birth lanes agree at different presentation frame rates", () => {
  const run = (fps: number) => {
    const { scene, app } = setup();
    const plan = compileParticleProgram({
      emitters: [
        {
          id: "stream",
          capacity: 100,
          lifetime: 2,
          rate: 90,
          speed: 3,
          spawn: [{ id: "size", write: "scale", value: { op: "random", lane: 2 } }],
        },
      ],
    });
    const play = scene.play("fire", plan, { seed: 7 });
    for (let i = 0; i <= fps; i++) {
      scene.sample(i / fps);
      app.frame(1 / fps);
    }
    const view = play.view("stream");
    return Array.from({ length: view.count }, (_, i) => [
      view.worldPosition(i).y,
      view.value("scale", i),
    ]);
  };
  const values = run(60);
  expect(values.length).toBe(90);
  expect(values[0]![0]).toBeCloseTo(3 - 3 / 90);
  expect(run(30)).toEqual(values);
  expect(run(120)).toEqual(values);
});

test("replaying an edited input reports its unavailable revision at the module", () => {
  const { scene, sample } = setup();
  let revision = "recorded";
  scene.play(
    "play",
    compileParticleProgram({
      emitters: [
        {
          id: "fire",
          lifetime: 1,
          capacity: 1,
          bursts: [{ at: 0, count: 1 }],
          spawn: [{ id: "heat", write: "t", value: { op: "curve", source: "temperature", at: 0 } }],
        },
      ],
    }),
    {
      sources: { temperature: { kind: "curve", sample: () => ({ revision, value: () => 10 }) } },
    },
  );
  sample(2);
  revision = "new";
  expect(() => sample(0)).toThrow(/fire.*heat.*temperature.*recorded.*tick 0/);
});

test("an expiring ordinary burst funds a simultaneous program birth", () => {
  const { app, scene, particles } = setup(1);
  const fx = particles.effects.inline({
    max: 1,
    priority: "impact",
    lifetime: 1 / 64,
    loop: false,
    bursts: [{ at: 0, count: 1 }],
  });
  particles.burst(fx);
  const play = scene.play(
    "fx",
    compileParticleProgram({
      emitters: [
        {
          id: "spark",
          capacity: 1,
          priority: "impact",
          lifetime: 1,
          bursts: [{ at: step, count: 1 }],
        },
      ],
    }),
  );
  scene.sample(0);
  app.frame(0);
  expect(particles.views[0]?.count).toBe(1);
  scene.sample(step);
  app.frame(step);
  expect(play.view("spark").count).toBe(1);
});

test("external occurrences preserve sub-tick age and retain an immutable origin after routing", () => {
  const { scene, sample } = setup();
  const point = { x: 0, y: 0, z: 0 };
  const play = scene.play(
    "direct",
    compileParticleProgram({
      channels: { born: 4 },
      emitters: [
        {
          id: "source",
          capacity: 1,
          lifetime: 1,
          event: [{ id: "launch", write: "velocity", value: { x: 120, y: 0, z: 0 } }],
          publish: { birth: "born" },
        },
        { id: "target", capacity: 1, lifetime: 1, listen: ["born"] },
      ],
    }),
    {
      events: (tick) =>
        tick === 1 ? [{ ordinal: 3, at: step / 2, emitter: "source", position: point }] : [],
    },
  );
  sample(1);
  point.x = 40;
  expect(play.view("source").worldPosition(0).x).toBeCloseTo(1);
  expect(play.view("source").event(0)?.position.x).toBe(0);
  sample(2);
  expect(play.view("target").event(0)).toMatchObject({
    kind: "birth",
    producer: "direct",
    emitter: "source",
    at: step / 2,
    particle: 0,
  });
});

test("skipped visual work, two readers and a correction preserve gameplay particles on every tick", () => {
  const run = (budget: number) => {
    const { app, particles, scene } = setup(budget);
    const { world } = app;
    const owner = world.spawn();
    addTransform(world, owner);
    world.add(owner, SimParticles, {
      effect: particles.effects.inline({ max: 20, rate: 60, lifetime: 1, speed: [2, 4] }),
    });
    const play = scene.play(
      "fx",
      compileParticleProgram({
        emitters: [
          {
            id: "wind",
            capacity: 32,
            lifetime: 1,
            rate: 120,
            shape: { kind: "sphere", radius: 1 },
          },
        ],
      }),
    );
    const trace: [string, number][] = [];
    const record = (tick: number) => {
      if (budget) scene.sample(tick * step);
      app.frame(step);
      if (budget) {
        for (let camera = 0; camera < 2; camera++) {
          const view = play.view("wind");
          for (let row = 0; row < view.count; row++) view.worldPosition(row);
        }
      }
      let count = 0;
      eachSimParticle(world, owner, () => {
        count++;
      });
      trace.push([String(world.stateHash()), count]);
    };
    for (let tick = 1; tick <= 3; tick++) record(tick);
    const snapshot = world.snapshot();
    for (let tick = 4; tick <= 8; tick++) record(tick);
    world.restore(snapshot);
    for (let tick = 4; tick <= 8; tick++) record(tick);
    return trace;
  };
  const baseline = run(0);
  expect(baseline.at(-1)?.[1]).toBeGreaterThan(0);
  expect(run(4)).toEqual(baseline);
  expect(run(2500)).toEqual(baseline);
});

test("renderer bindings must be initialized even on the exact birth boundary", () => {
  const emitter: ProgramEmitter = {
    id: "heat",
    capacity: 2,
    lifetime: 1,
    bursts: [{ at: 0, count: 1 }],
    update: [{ id: "late", write: "temperature", value: 1 }],
    render: [{ id: "glow", write: "power", value: "temperature" }],
  };
  expect(() => compileParticleProgram({ emitters: [emitter] })).toThrow(/heat.*glow.*temperature/);
  expect(() =>
    compileParticleProgram({
      emitters: [
        { ...emitter, update: [], spawn: [{ id: "launch", write: "velocity", value: "position" }] },
      ],
    }),
  ).toThrow(/launch.*quantity/);
});
