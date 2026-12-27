import { expect, test } from "bun:test";
import {
  normalizeMachine,
  renameParameter,
  serializeMachine,
  compileAnimations,
  machineTypes,
  compileClip,
  compileMachine,
  type MachineDoc,
  type ModelAnimationData,
} from "./documents";
import { schema, setup, Hit } from "./testing";
import {
  RootMotion3D,
  animationLayers,
  AnimationStateMachine,
  modelPoseOf,
  modelSocketOf,
  machineParameters,
  defineMachine,
  type LayerStatus3D,
  animationPlugin,
  Animations,
  presentationAnimation,
  seek,
  onEntityMarker,
  type AnimationMarker,
} from "./index";

import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { assetsPlugin } from "@takten/assets";
import { transformPlugin } from "@takten/transform";

const rest = { translation: [0, 0, 0], rotation: [0, 0, 0, 1], scale: [1, 1, 1] };
const source = "actor.glb";
const scene = {
  name: "Actor",
  nodes: [
    { ...rest, id: "leg", index: 0, parent: -1 },
    { ...rest, id: "arm", index: 2, parent: 0 },
    { ...rest, id: "hand", index: 1, parent: 2 },
  ],
  sockets: [{ ...rest, id: "tool", node: 1 }],
};
function take(name: string, x: number) {
  return {
    name,
    duration: 1,
    channels: scene.nodes.map(({ index }) => ({
      node: index,
      path: "translation" as const,
      interpolation: "LINEAR" as const,
      times: [0, 1],
      values: [x, 0, 0, x + 1, 0, 0],
    })),
  };
}
const model: ModelAnimationData = {
  defaultScene: "Actor",
  scenes: [scene],
  clips: [take("Move", 1), take("Attack", 5), take("Rest", 3)],
};
const models = new Map([[source, model]]);
const upper = {
  id: "upper",
  machine: "upper.machine.json",
  mask: { include: ["arm"], descendants: true, exclude: ["hand"], weights: { arm: 0.5 } },
  mode: "override",
  weight: "power",
  speed: 1,
  events: "active",
  sync: "base",
} as const;
const reaction = {
  id: "reaction",
  machine: "upper.machine.json",
  mask: { include: ["arm"], descendants: true },
  mode: "additive",
  reference: { take: "Rest", time: 0 },
  weight: 0.5,
  speed: -1,
  events: "none",
} as const;
const doc = {
  parameters: { power: 0.5 },
  start: "walk",
  states: { walk: { clip: "move.clip.json" } },
  layers: [upper, reaction],
} satisfies MachineDoc;
const child = { start: "attack", states: { attack: { clip: "attack.clip.json" } } };
function compile(base: unknown = doc, overlay: unknown = child, data = model) {
  const files: Record<string, unknown> = {
    "actor.machine.json": base,
    "upper.machine.json": overlay,
    "move.clip.json": { model: { source, clip: "Move" }, loop: "loop" },
    "attack.clip.json": {
      model: { source, clip: "Attack", mask: ["arm"], includeDescendants: true },
      loop: "loop",
    },
  };
  return compileAnimations(
    schema,
    async (path) => JSON.stringify(files[path]),
    Object.keys(files),
    new Map([[source, data]]),
  );
}
test("layer order, repeated assets, masks, bound parameters and immediate transitions survive editing", async () => {
  const edited = renameParameter(
    normalizeMachine(
      { ...doc, transitions: { again: { from: "walk", to: "walk", after: 0 } } },
      "actor",
    ),
    "power",
    "strength",
  );
  const text = serializeMachine(edited, "actor");
  expect(JSON.parse(text)).toMatchObject({
    layers: [{ ...upper, weight: "strength" }, reaction],
    transitions: { again: { after: 0 } },
  });
  expect(serializeMachine(JSON.parse(text), "actor")).toBe(text);
  const files = await compile(edited);
  expect(files["attack.clip.json"]).toMatchObject({ model: { mask: [2, 1] } });
  const declarations = machineTypes(
    new Map(Object.entries(files).map(([name, data]) => [name, JSON.stringify(data)])),
  );
  expect(declarations).toContain(
    '"upper": "upper.machine.json"; "reaction": "upper.machine.json";',
  );
});

test("invalid joint, recursive source, nested machine, bad sync, excessive slots and reference are located", async () => {
  for (const [layer, reason] of [
    [{ machine: "actor.machine.json" }, /recursive/],
    [{ machine: "absent.machine.json" }, /absent/],
    [{ sync: "reaction" }, /sync/],
    [{ weight: "missing" }, /weight/],
    [{ weight: 3 }, /weight/],
    [{ mask: { include: ["missing"] } }, /missing/],
    [{ mode: "additive", reference: { take: "Rest", time: 2 } }, /time/],
  ] as const) {
    await expect(compile({ ...doc, layers: [{ ...upper, ...layer }] })).rejects.toThrow(reason);
  }
  await expect(compile({ ...doc, layers: [upper, upper] })).rejects.toThrow(/duplicate/);
  await expect(compile({ ...doc, layers: [upper, reaction, upper] })).rejects.toThrow(
    /requires 3.*available 2/,
  );
  await expect(compile(doc, { ...child, layers: [reaction] })).rejects.toThrow(/nested/);
  const zero = {
    ...take("Rest", 0),
    channels: [
      {
        node: 2,
        path: "scale" as const,
        interpolation: "STEP" as const,
        times: [0],
        values: [1, 0, 1],
      },
    ],
  };
  await expect(
    compile(doc, child, { ...model, clips: [...model.clips.slice(0, 2), zero] }),
  ).rejects.toThrow(/reference.*scale/);
});

const status = (): LayerStatus3D => ({
  state: "",
  phase: 0,
  weight: 0,
  generation: 0,
  transition: 0,
});
test("repeated machines retain independent clocks, control ownership and masked local poses across restore", async () => {
  const files = await compile();
  const { app, world, anim } = setup({}, () => {
    if (world.tick === 16) {
      layers.setLayerWeight(actor, "reaction", 0);
      layers.triggerLayer(actor, "upper", "hit");
    }
  });
  for (const [name, data] of Object.entries(files))
    if (data.kind === "clip") anim.defineClip(name, data);
  anim.defineMachine(
    "upper.machine.json",
    defineMachine({
      initial: "attack",
      params: { hit: "trigger" },
      states: {
        attack: {
          clip: "attack.clip.json",
          transitions: [{ to: "hurt", when: ({ params }) => params.hit }],
        },
        hurt: { clip: "move.clip.json" },
      },
    }),
  );
  const base = files["actor.machine.json"]!;
  if (base.kind !== "machine") throw new Error("expected machine");
  const machine = anim.defineMachine("actor", base);
  const actor = world.spawn();
  const other = world.spawn();
  for (const e of [actor, other]) world.add(e, AnimationStateMachine, { machine, speed: 2 });
  const layers = animationLayers(app);
  const out = status();
  expect(layers.readLayer(actor, "missing", out)).toBe(false);
  app.stepN(16);
  expect(layers.readLayer(actor, "upper", out)).toBe(true);
  expect(out).toMatchObject({ phase: 0.5, weight: 0.5, state: "attack" });
  expect(layers.readLayer(actor, "reaction", out)).toBe(true);
  expect(out.phase).toBeCloseTo(0.75);
  const pose = modelPoseOf(app, actor)!;
  expect(pose.byId.get("leg")!.local.x).toBeCloseTo(1.5);
  expect(pose.byId.get("arm")!.local.x).toBeCloseTo(3.875);
  expect(pose.byId.get("hand")!.local.x).toBeCloseTo(2.875);
  expect(modelSocketOf(app, actor, "tool").m03).toBeCloseTo(8.25);
  expect(() => layers.triggerLayer(actor, "upper", "hit")).toThrow(/step/);
  expect(() => machineParameters(app, machine).set(actor, "power", 2)).toThrow(/power/);
  const snapshot = world.snapshot();
  const run = () => {
    app.stepN(10);
    return [world.stateHash(), modelSocketOf(app, actor, "tool").m03];
  };
  const expected = run();
  expect(layers.readLayer(actor, "upper", out)).toBe(true);
  expect(out.state).toBe("hurt");
  expect(layers.readLayer(actor, "reaction", out)).toBe(true);
  expect(out).toMatchObject({ state: "attack", weight: 0 });
  expect(out.phase).toBeCloseTo(1 - 25 / 60);
  expect(layers.readLayer(other, "upper", out)).toBe(true);
  expect(out.state).toBe("attack");
  world.restore(snapshot);
  expect(modelSocketOf(app, actor, "tool").m03).toBeCloseTo(8.25);
  expect(run()).toEqual(expected);
  world.destroyImmediate(actor);
  expect(layers.readLayer(actor, "reaction", out)).toBe(false);
  expect(world.aliveCount).toBe(3);
});

function playback(capacity = 4) {
  const app = buildTestApp(
    createApp({ maxEntities: 12, presentationEntities: 12, rollback: true })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(animationPlugin({ capacity: { AnimationLayerState3D: capacity } })),
  );
  const library = app.get(Animations);
  for (const [clip, time] of [
    ["Move", 0.5],
    ["Attack", 0.25],
  ] as const)
    library.defineClip(
      clip,
      compileClip(
        { loop: "loop", model: { source, clip }, markers: { beat: { keys: { [time]: clip } } } },
        clip,
        schema,
        models,
      ),
    );
  library.defineMachine(
    "child",
    compileMachine({ start: "go", states: { go: { clip: "Attack" } } }, "child"),
  );
  const asset = compileMachine(
    {
      start: "go",
      states: { go: { clip: "Move" } },
      layers: [{ ...upper, weight: 1, machine: "child" }],
    },
    "base",
  );
  const machine = library.defineMachine("base", asset);
  return { app, library, machine, asset };
}

test("restoring more layers than the current machine owns reclaims capacity before binding", () => {
  const { app, library, machine, asset } = playback(2);
  const { world } = app;
  const first = asset.layers![0]!;
  library.replaceMachine("base", { ...asset, layers: [first, { ...first, id: "second" }] });
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine });
  app.stepN(7);
  const snapshot = world.snapshot();
  const layers = animationLayers(app);
  const out = status();
  expect(layers.readLayer(actor, "second", out)).toBe(true);
  library.replaceMachine("base", asset);

  const bind = () => {
    const hash = world.stateHash();
    expect(layers.readLayer(actor, "upper", out)).toBe(true);
    expect(layers.readLayer(actor, "second", out)).toBe(false);
    expect(world.stateHash()).toBe(hash);
    const next = world.spawn();
    world.add(next, AnimationStateMachine, { machine });
    app.step();
    expect(layers.readLayer(actor, "upper", out)).toBe(true);
    expect(layers.readLayer(next, "upper", out)).toBe(true);
    expect(world.aliveCount).toBe(4);
    const bound = world.stateHash();
    world.destroyImmediate(actor);
    world.destroyImmediate(next);
    expect(world.aliveCount).toBe(0);
    return [bound, world.stateHash()];
  };
  const expected = bind();
  world.restore(snapshot);
  expect(bind()).toEqual(expected);
  world.restore(snapshot);
  expect(bind()).toEqual(expected);
});

test("removing the restored machine before the next step releases its last retired layer", () => {
  const { app, machine, library, asset } = playback(1);
  const { world } = app;
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine });
  app.step();
  const snapshot = world.snapshot();
  library.replaceMachine("base", { ...asset, layers: [] });
  world.restore(snapshot);
  expect(animationLayers(app).readLayer(actor, "upper", status())).toBe(false);
  expect(world.aliveCount).toBe(2);
  world.remove(actor, AnimationStateMachine);
  expect(world.aliveCount).toBe(1);
});

test("retiring all layers on multiple actors preserves slot recycling order after a restore", () => {
  const { app, machine, library, asset } = playback(4);
  const { world } = app;
  const first = world.spawn();
  const second = world.spawn();
  world.add(second, AnimationStateMachine, { machine });
  app.step();
  world.add(first, AnimationStateMachine, { machine });
  app.step();
  const snapshot = world.snapshot();
  library.replaceMachine("base", { ...asset, layers: [] });
  app.step();
  const expected = world.stateHash();
  world.restore(snapshot);
  app.step();
  expect(world.aliveCount).toBe(2);
  expect(world.stateHash()).toBe(expected);
});

test("total capacity is checked before any actor is bound", () => {
  const { app, machine } = playback(1);
  const { world } = app;
  for (let i = 0; i < 2; i++) world.add(world.spawn(), AnimationStateMachine, { machine });
  expect(() => app.step()).toThrow(/requires 2.*available 1/);
  expect(world.aliveCount).toBe(2);
});
test("layer markers cross loops in traversal order, synchronous seeks see the final pose and recycle safely", () => {
  const { app, machine } = playback();
  const target = presentationAnimation(app);
  const { world } = target;
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine, speed: 120 });
  const seen: AnimationMarker[] = [];
  const poses: number[] = [];
  onEntityMarker(target, actor, (m) => {
    seen.push(m);
    poses.push(modelPoseOf(target, actor)!.byId.get("arm")!.local.x);
  });
  app.frame(0);
  app.frame(1 / 60);
  expect(seen.map((m) => [m.layer, m.crossing])).toEqual([
    ["upper", 0],
    ["base", 0],
    ["upper", 1],
    ["base", 1],
  ]);
  const generation = seen[0]!.generation;
  expect(seen.every((m) => m.actor === actor && m.generation === generation)).toBe(true);
  seek(target, actor, 0.75, { emitMarkers: true, sampleNow: true });
  expect(seen.slice(4).map((m) => m.name)).toEqual(["Attack", "Move"]);
  expect(poses.slice(4)).toEqual([3.75, 3.75]);
  seek(target, actor, 0, { sampleNow: true });
  app.frame(0);
  expect(seen.length).toBe(6);
  world.destroyImmediate(actor);
  const replacement = world.spawn();
  world.add(replacement, AnimationStateMachine, { machine });
  app.frame(0);
  const out = status();
  expect(animationLayers(target).readLayer(replacement, "upper", out)).toBe(true);
  expect(out.generation).toBeGreaterThan(generation);
  expect(() => animationLayers(target).setLayerWeight(actor, "upper", 0)).toThrow(/missing/);
});

test("explicit takes and typed masks resolve stable joints after reimport", async () => {
  for (const remap of [
    [0, 1, 2],
    [2, 0, 1],
  ]) {
    const data = {
      ...model,
      scenes: [
        {
          ...scene,
          nodes: scene.nodes.map((node) => ({
            ...node,
            index: remap[node.index]!,
            parent: remap[node.parent] ?? -1,
          })),
          sockets: scene.sockets.map((socket) => ({ ...socket, node: remap[socket.node]! })),
        },
      ],
      clips: model.clips.map((t) => ({
        ...t,
        id: t.name.toLowerCase(),
        channels: t.channels.map((c) => ({ ...c, node: remap[c.node]! })),
      })),
    };
    const files = await compile(
      {
        ...doc,
        states: {
          walk: { clip: { library: source, take: "move", binding: "Actor", loop: "loop" } },
        },
        layers: [upper],
      },
      child,
      data,
    );
    const { app, world, anim } = setup();
    const base = files["actor.machine.json"]!;
    const overlay = files["upper.machine.json"]!;
    if (base.kind !== "machine" || overlay.kind !== "machine")
      throw new Error("expected linked machines");
    for (const [name, clip] of Object.entries(files))
      if (clip.kind === "clip") anim.defineClip(name, clip);
    anim.defineMachine("upper.machine.json", overlay);
    const typed = defineMachine({
      initial: "walk",
      params: { power: 0.5 },
      states: { walk: { clip: "move.clip.json" } },
      layers: [upper],
    });
    const actors = [anim.defineMachine("actor", base), anim.defineMachine("typed", typed)].map(
      (machine) => {
        const actor = world.spawn();
        world.add(actor, AnimationStateMachine, { machine });
        return actor;
      },
    );
    app.stepN(31);
    for (const actor of actors) {
      const pose = modelPoseOf(app, actor)!;
      expect(pose.byId.get("arm")!.local.x).toBeCloseTo(2.5);
      expect(pose.byId.get("hand")!.local.x).toBeCloseTo(1.5);
    }
    const revision = anim.revision;
    expect(() => anim.replaceMachine("actor", { ...base, layers: [upper, upper] })).toThrow(
      /layers.*duplicate/,
    );
    expect(() =>
      anim.replaceClip(
        "attack.clip.json",
        compileClip(
          { model: { source, clip: "Attack", rootMotion: { node: "leg", x: true } } },
          "attack",
          schema,
          new Map([[source, data]]),
        ),
      ),
    ).toThrow(/only base/);
    expect(anim.revision).toBe(revision);
    app.step();
    expect(modelPoseOf(app, actors[0]!)!.byId.get("arm")!.local.x).toBeCloseTo(2.5 + 1 / 60);
  }
});

test("replacing the same child preserves its phase and literal weight under a new generation", () => {
  const { app, machine, library } = playback();
  const target = presentationAnimation(app);
  const actor = target.world.spawn();
  target.world.add(actor, AnimationStateMachine, { machine });
  app.frame(0);
  app.frame(0.1);
  const layers = animationLayers(target);
  layers.setLayerWeight(actor, "upper", 0.4);
  const out = status();
  layers.readLayer(actor, "upper", out);
  const old = { ...out };
  library.replaceMachine(
    "child",
    compileMachine(
      { start: "go", states: { go: { clip: "Attack" }, other: { clip: "Move" } } },
      "child",
    ),
  );
  app.frame(0);
  expect(layers.readLayer(actor, "upper", out)).toBe(true);
  expect(out).toMatchObject({ phase: old.phase, weight: 0.4, state: "go" });
  expect(out.generation).toBeGreaterThan(old.generation);
});

test("two-loop crossings, reverse, pause and root requests match corrected and displayed steps", () => {
  function scenario(hz: number, correction: number) {
    const { app, world, anim } = setup({}, () => {
      if (world.tick === 2) animationLayers(app).triggerLayer(actor, "upper", "hit");
    });
    for (const [name, time, damage] of [
      ["Move", 0.5, 1],
      ["Attack", 0.25, 2],
    ] as const) {
      anim.defineClip(
        name,
        compileClip(
          {
            model: {
              source,
              clip: name,
              ...(name === "Move" && { rootMotion: { node: "leg", x: true } }),
            },
            loop: "loop",
            events: {
              a: { event: "Hit", keys: { [time]: { damage } } },
              b: { event: "Hit", direction: "reverse", keys: { [time]: { damage: damage + 2 } } },
            },
          },
          name,
          schema,
          models,
        ),
      );
    }
    anim.defineMachine(
      "child",
      compileMachine(
        {
          start: "go",
          parameters: { hit: "trigger" },
          states: { go: { clip: "Attack" }, hurt: { clip: "Attack" } },
          transitions: { impact: { from: "go", to: "hurt", when: "hit", duration: 0.2 } },
        },
        "child",
      ),
    );
    const machine = anim.defineMachine(
      "base",
      compileMachine(
        {
          start: "move",
          states: { move: { clip: "Move" } },
          layers: [
            { ...upper, machine: "child", weight: 1 },
            { ...reaction, reference: "rest", machine: "child" },
          ],
        },
        "base",
      ),
    );
    const actor = world.spawn();
    world.add(actor, AnimationStateMachine, { machine, speed: 120 });
    const hits: number[] = [];
    app.onStepEvent(Hit, ({ damage }) => hits.push(damage));
    const trace: unknown[] = [];
    app.onAfterStep(() => {
      trace.push([
        world.stateHash(),
        world.getField(actor, RootMotion3D, "x"),
        hits.splice(0),
        modelSocketOf(app, actor, "tool").m03,
      ]);
    });
    function advance() {
      if (world.tick === 4) world.setField(actor, AnimationStateMachine, "speed", -120);
      if (world.tick === 6 || world.tick === 8)
        world.setField(actor, AnimationStateMachine, "playing", world.tick === 8);
      if (hz) app.frame(1 / hz);
      else app.step();
    }
    while (world.tick < 12) advance();
    if (correction >= 0) {
      const snapshot = world.snapshot();
      for (let i = 0; i < correction; i++) app.step();
      world.restore(snapshot);
      trace.length = 12;
    }
    while (world.tick < 24) advance();
    return trace;
  }
  const baseline = scenario(0, -1);
  expect(baseline[1]).toMatchObject({ 1: 2, 2: [2, 1, 2, 1] });
  expect(baseline[4]).toMatchObject({ 1: -2, 2: [1, 3, 2, 4, 1, 3, 2, 4] });
  expect(baseline[6]).toMatchObject({ 1: 0, 2: [] });
  for (const hz of [30, 60, 120])
    for (const correction of [0, 1, 10]) expect(scenario(hz, correction)).toEqual(baseline);
});

test("immediate reads after clip or mask replacement use the new joint indices without advancing", () => {
  const { app, library, machine, asset } = playback();
  const { world } = app;
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine });
  app.stepN(16);
  const read = () => {
    const pose = modelPoseOf(app, actor)!;
    return [pose.byId.get("arm")!.local.x, pose.byId.get("hand")!.local.x];
  };
  expect(read()).toEqual([3.25, 1.25]);
  const swap = (node: number) => (node === 1 ? 2 : node === 2 ? 1 : node);
  const reordered = {
    ...model,
    scenes: [
      {
        ...scene,
        nodes: scene.nodes.map((node) => ({
          ...node,
          index: swap(node.index),
          parent: swap(node.parent),
        })),
        sockets: [{ ...rest, id: "tool", node: 2 }],
      },
    ],
    clips: model.clips.map((take) => ({
      ...take,
      channels: take.channels.map((channel) => ({ ...channel, node: swap(channel.node) })),
    })),
  };
  const data = new Map([[source, reordered]]);
  library.replaceClips(
    new Map(
      ["Move", "Attack"].map((clip) => [
        clip,
        compileClip({ model: { source, clip }, loop: "loop" }, clip, schema, data),
      ]),
    ),
  );
  const hash = world.stateHash();
  expect(read()).toEqual([3.25, 1.25]);
  expect(world.stateHash()).toBe(hash);
  library.replaceMachine("base", {
    ...asset,
    layers: [{ ...asset.layers![0]!, mask: { include: ["hand"] } }],
  });
  expect(read()).toEqual([1.25, 5.25]);
  library.replaceMachine("base", { ...asset, layers: [] });
  expect(read()).toEqual([1.25, 1.25]);
  app.step();
  expect(world.aliveCount).toBe(1);
});

test("a paused seek consumes all pending samples before the first resumed marker crossing", () => {
  const { app, library, asset } = playback();
  const machine = library.defineMachine("both", {
    ...asset,
    layers: [
      ...asset.layers!,
      { id: "free", machine: "child", weight: 1, speed: 1, events: "active", mode: "override" },
    ],
  });
  const target = presentationAnimation(app);
  const { world } = target;
  const actor = world.spawn();
  world.add(actor, AnimationStateMachine, { machine, playing: false });
  const seen: string[] = [];
  onEntityMarker(target, actor, (m) => seen.push(m.layer));
  seek(target, actor, 0.24);
  app.frame(0);
  expect(seen).toEqual([]);
  world.setField(actor, AnimationStateMachine, "playing", true);
  app.frame(1 / 60);
  expect(seen).toEqual(["upper", "free"]);
  const out = status();
  expect(animationLayers(target).readLayer(actor, "free", out)).toBe(true);
  expect(out.phase).toBeCloseTo(0.24 + 1 / 60, 5);
});

test("typed additive layers resolve a reference take outside the played states", () => {
  const app = buildTestApp(
    createApp({ maxEntities: 8 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(
        animationPlugin({
          modelTake: (ref) => {
            if (
              ref.library === source &&
              ref.binding === scene.name &&
              ref.take === "Rest" &&
              ref.loop === "hold"
            )
              return { source, scene, take: model.clips[2]! };
            return undefined;
          },
        }),
      ),
  );
  const library = app.get(Animations);
  for (const clip of ["Move", "Attack"])
    library.defineClip(clip, compileClip({ model: { source, clip } }, clip, schema, models));
  library.defineMachine(
    "child",
    defineMachine({ initial: "go", states: { go: { clip: "Attack" } } }),
  );
  const machine = library.defineMachine(
    "actor",
    defineMachine({
      initial: "go",
      states: { go: { clip: "Move" } },
      layers: [{ ...reaction, machine: "child", speed: 1 }],
    }),
  );
  const actor = app.world.spawn();
  app.world.add(actor, AnimationStateMachine, { machine });
  app.step();
  expect(modelPoseOf(app, actor)!.byId.get("arm")!.local.x).toBeCloseTo(2);
  expect(modelPoseOf(app, actor)!.byId.get("leg")!.local.x).toBeCloseTo(1);
});
