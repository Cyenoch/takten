import { expect, test } from "bun:test";
import { EditSession, parseData, projectCommands, type DataRoot } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import { authoring as spriteAuthoring } from "@takten/sprite/authoring";
import { GlobalTransform2D, PrevGlobalTransform2D, Transform2D } from "@takten/transform";
import { authoring as transformAuthoring } from "@takten/transform/authoring";

import {
  animationKinds,
  authoring,
  animationCommands,
  editVfx,
  vfxKind,
  vfxLibraryKind,
} from "./authoring";
import {
  compileClip,
  compileMachine,
  serializeClip,
  unknownSequences,
  type ClipDoc,
  type MachineDoc,
} from "./documents";
import {
  canAnimate,
  clipLength,
  cueStep,
  partEntities,
  playedTime,
  showPose,
  trackCurve,
  trackPath,
  withoutUnknownSequences,
} from "./editing";
import { AnimationPart, AnimationPlayer, IkChain2D, partId, spawnBone } from "./index";
import { Hit, clip as compiled, record, schema as testSchema, setup } from "./testing";

const SWING = "anim/swing.clip.json";
const HERO = "anim/hero.machine.json";
const me = "user:a";

const registry = new ComponentRegistry({
  names: { layer: ["ground", "actors"], bus: ["sfx", "effects", "voice"] },
}).use(transformAuthoring, spriteAuthoring, authoring);
const schema = { registry, events: [Hit] };
const dataKinds = animationKinds(schema);

const swing: ClipDoc = {
  markers: { beats: { keys: { 0.5: "land" } } },
  tracks: {
    "Sprite.layer": { keys: { 0: "ground", 0.5: { value: "props" } } },
    "Transform2D.x": { keys: { 0: 0, 0.5: 10 } },
    "Transform2D.y": { keys: { 0: 0, 0.5: 5 } },
  },
  sounds: {
    step: { keys: { 0: "step.mp3" } },
    shout: { bus: "voice", keys: { 0.25: "shout.mp3" } },
  },
  effects: { dust: { layer: "props", keys: { 0: "dust.particle.json" } } },
};

const hero: MachineDoc = {
  parameters: { speed: 0, up: false },
  start: "ground",
  groups: { air: "air/jump" },
  states: {
    ground: {
      blend: {
        x: "speed",
        points: { a: { x: 0, clip: "idle" }, b: { x: 1, clip: "aim", at: "speed" } },
      },
      speed: "speed",
    },
    "air/jump": { clip: "jump" },
    "air/fall": { clip: "fall" },
  },
  transitions: {
    jump: { from: "ground", to: "air", when: "up && speed > 0.5" },
    fall: { from: "air/jump", to: "air/fall", atEnd: true },
    land: { from: "*", to: "ground", when: "!up" },
  },
  editor: { air: { x: 10, y: 20 }, "air/fall": { x: 5, y: 5 }, "*": { x: 0, y: 0 } },
};

function open() {
  const kind = dataKinds[0]!;
  const data = new Map([
    [SWING, parseData(kind, JSON.stringify(swing), SWING)],
    [HERO, parseData(dataKinds[1]!, JSON.stringify(hero), HERO)],
  ]);
  const session = new EditSession({
    registry,
    documents: new Map(),
    data,
    kinds: dataKinds,
    commands: animationCommands,
  });
  return {
    session,
    clip: () => session.data.get(SWING) as ClipDoc,
    machine: () => session.data.get(HERO) as unknown as MachineDoc,
  };
}

// Otherwise the project gets commands that fail whenever they are called.
test("animation commands require their formats and compositions register vfx.edit", () => {
  expect(() => projectCommands({ registry, commands: animationCommands })).toThrow(
    'clip.insertKey needs the formats ".clip.json" in `dataKinds`; missing: ".clip.json"',
  );
  expect(() =>
    projectCommands({ registry, dataKinds: [dataKinds[0]!], commands: animationCommands }),
  ).toThrow(
    'machine.renameState needs the formats ".machine.json" in `dataKinds`; missing: ".machine.json"',
  );
  expect(projectCommands({ registry, dataKinds: [vfxLibraryKind] })).toEqual([]);
  expect(() =>
    projectCommands({ registry, dataKinds: [vfxLibraryKind], commands: [editVfx] }),
  ).toThrow('vfx.edit needs the formats ".vfx.json" in `dataKinds`; missing: ".vfx.json"');
  expect(projectCommands({ registry, dataKinds: [vfxKind] })).toEqual([editVfx]);
  expect(projectCommands({ registry, dataKinds, commands: animationCommands })).toEqual([
    editVfx,
    ...animationCommands,
  ]);
});

test("the same game input is required on disk and before an edit enters history", () => {
  const file = "assets/shell.vfx.json";
  const kinds = animationKinds({
    registry,
    vfx: {
      [file]: { parameters: { radius: "number" }, events: { impact: { strength: "number" } } },
    },
  });
  const kind = kinds.find((kind) => kind.suffix === vfxKind.suffix)!;
  const impact = { capacity: 1, duration: 1, fields: { strength: { type: "number" } } };
  const shell = { formatVersion: 2, space: "spatial", layers: [], events: { impact } };
  const issue = /parameters\/radius\/type.*game requires number/;
  expect(() => parseData(kind, JSON.stringify(shell), file)).toThrow(issue);
  const parameters = { radius: { type: "number", default: 1 } };
  const extra = { ...impact, fields: { ...impact.fields, point: { type: "vec3" } } };
  const changed = { ...shell, parameters, events: { impact: extra } };
  expect(() => parseData(kind, JSON.stringify(changed), file)).toThrow(
    /impact\/fields\/point.*game does not send/,
  );
  const original = parseData(kind, JSON.stringify({ ...shell, parameters }), file);
  const session = new EditSession({
    registry,
    documents: new Map(),
    data: new Map([[file, original]]),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const changes = [{ kind: "input", name: "radius", field: null }];
  expect(() => session.run("vfx.edit", { file, changes }, me)).toThrow(issue);
  expect(session.history).toHaveLength(0);
  expect(session.data.get(file)).toEqual(original);
});

test("a dragged key is one change, and leaves the other tracks as they were", () => {
  const { session, clip } = open();
  const before = clip();
  const keys = [{ section: "tracks", id: "Transform2D.x", time: 0.5 }];
  session.run("clip.moveKeys", { file: SWING, keys, seconds: 0.25 }, me);
  expect(clip().tracks?.["Transform2D.x"]?.keys).toEqual({ 0: 0, 0.75: 10 });
  expect(clip().tracks?.["Transform2D.y"]).toBe(before.tracks!["Transform2D.y"]!);
  expect(clip().sounds).toBe(before.sounds!);
  session.undo(me);
  expect(clip()).toEqual(before);
});

test("marker keys can move in the timeline and undo restores their name and time", () => {
  const { session, clip } = open();
  const keys = [{ section: "markers", id: "beats", time: 0.5 }];
  session.run("clip.moveKeys", { file: SWING, keys, seconds: -0.25 }, me);
  expect(clip().markers?.beats?.keys).toEqual({ 0.25: "land" });
  session.undo(me);
  expect(clip().markers?.beats?.keys).toEqual({ 0.5: "land" });
});

test("a command that does not fit the clip changes nothing", () => {
  const { session, clip } = open();
  const before = clip();
  const key = { section: "tracks", id: "Transform2D.x", time: 0.1 };
  const run = (name: string, input: object) => () =>
    session.run(name, { file: SWING, ...input }, me);
  expect(run("clip.deleteKeys", { keys: [key] })).toThrow("has no key at 0.1");
  expect(run("clip.insertKey", { key, value: "wide" })).toThrow();
  expect(clip()).toBe(before);
});

test("names.rename reaches animated layers and the bus of sounds, also the default one", () => {
  const { session, clip } = open();
  expect(() => compileClip(clip(), SWING, schema)).toThrow(`"props"`);
  session.run("names.rename", { names: "layer", from: "props", to: "actors" }, me);
  session.run("names.rename", { names: "bus", from: "sfx", to: "effects" }, me);
  expect(clip().tracks?.["Sprite.layer"]?.keys).toEqual({ 0: "ground", 0.5: "actors" });
  expect(clip().effects?.["dust"]?.layer).toBe("actors");
  expect(clip().sounds?.["step"]?.bus).toBe("effects");
  expect(clip().sounds?.["shout"]?.bus).toBe("voice");
  compileClip(clip(), SWING, schema);
  const text = dataKinds[0]!.serialize(clip() as DataRoot);
  expect(text).toBe(serializeClip(clip(), SWING, schema));
});

test("recording sets several properties at once, creates their tracks and keeps the ease of a key", () => {
  const { session, clip } = open();
  const x = trackPath({ part: "", component: "Transform2D", field: "x" });
  const layer = trackPath({ part: "arm", component: "Sprite", field: "layer" });
  const key = { section: "tracks", id: x, time: 0 };
  const value = { value: 0, ease: "cubicOut" };
  session.run("clip.insertKey", { file: SWING, key, value }, me);
  const before = session.history.length;
  const values = { [x]: 3, [layer]: "actors" };
  session.run("clip.record", { file: SWING, time: 0, values }, me);
  expect(session.history).toHaveLength(before + 1);
  expect(clip().tracks?.[x]?.keys).toEqual({ 0: { value: 3, ease: "cubicOut" }, 0.5: 10 });
  expect(clip().tracks?.["arm:Sprite.layer"]?.keys).toEqual({ 0: "actors" });
  expect(canAnimate(registry, "Transform2D", "x")).toBe(true);
  expect(canAnimate(registry, "IkChain2D", "target")).toBe(false);
});

test("the curve an editor draws is what the game plays", () => {
  const bezier = { value: 0, ease: "bezier", out: { time: 0.1, value: 20 } } as const;
  const doc: ClipDoc = {
    loop: "loop",
    tracks: {
      "Transform2D.x": { keys: { 0: bezier, 0.2: { value: 10, ease: "smooth" }, 0.4: 30 } },
      "Sprite.visible": { keys: { 0: true } },
    },
    events: { hit: { event: "Hit", keys: { 0.5: { damage: 1 } } } },
  };
  expect(clipLength(doc)).toBe(0.5);
  const { app, world, anim, entity, x } = setup();
  const e = entity();
  const handle = anim.defineClip("doc", compileClip(doc, "doc", testSchema));
  world.add(e, AnimationPlayer, { clip: handle });
  const curve = trackCurve(doc, "Transform2D.x", testSchema, app.stepDt)!;
  for (let i = 0; i < 30; i++) {
    app.step();
    expect(x(e)).toBeCloseTo(curve(i / 60), 9);
  }
  expect(trackCurve(doc, "Sprite.visible", testSchema, app.stepDt)).toBeUndefined();
});

// 19.2 and 18 steps.
test.each(
  (["none", "loop", "pingPong"] as const).flatMap((loop) =>
    [0.32, 0.3].map((length) => [loop, length] as const),
  ),
)(
  "an editor knows the moments and steps in which the game plays a clip: %s, %p s",
  (loop, length) => {
    const times = [0.05, 0.06, 0.066667, 0.13, 0.2999];
    const { app, world, anim, entity, x } = setup();
    const hits = Object.fromEntries(times.map((time, i) => [time, { damage: i }]));
    const data = {
      length,
      loop,
      tracks: { "Transform2D.x": { keys: { 0: 0, [length]: 100 * length } } },
      events: { hit: { event: "Hit", keys: hits } },
    } as const;
    const e = entity();
    world.add(e, AnimationPlayer, { clip: anim.defineClip("doc", compiled(data)) });
    for (let step = 0; step < 50; step++) {
      app.step();
      expect(x(e)).toBeCloseTo(100 * playedTime(data, 0, step, app.stepDt), 6);
    }
    // The first step shows the start, and is number 0.
    const again = entity();
    world.destroyImmediate(e);
    world.add(again, AnimationPlayer, { clip: anim.defineClip("again", compiled(data)) });
    const sent = record(app, Math.ceil(length / app.stepDt) + 1).filter((line) =>
      line.includes("hit"),
    );
    expect(sent.slice(0, times.length)).toEqual(
      times.map((time, i) => `${cueStep(time, app.stepDt) + 1}:hit ${i}`),
    );
  },
);

test("a pose is shown without a step: parts, clips started on them, inverse kinematics and matrices", () => {
  const { app, world, anim, entity, x } = setup();
  const hero = entity();
  const face = entity(hero, "face");
  const goal = entity(hero, "goal");
  const upper = spawnBone(world, { name: "upper", parent: hero, length: 10 });
  const lower = spawnBone(world, { name: "lower", parent: upper, x: 10, length: 10 });
  world.add(lower, IkChain2D, { target: goal });
  world.add(face, AnimationPlayer);
  const hits: unknown[] = [];
  app.onStepEvent(Hit, (ev) => void hits.push(ev));
  anim.defineClip("shout", compiled({ tracks: { "Transform2D.x": { keys: { 0: 0, 1: 60 } } } }));
  anim.defineClip(
    "attack",
    compiled({
      tracks: {
        "Transform2D.x": { keys: { 0: 100, 1: 160 } },
        "goal:Transform2D.y": { keys: { 0: 12 } },
      },
      events: { hit: { event: "Hit", keys: { 0: { damage: 1 } } } },
      clips: { face: { part: "face", keys: { 0.25: "shout" } } },
    }),
  );
  showPose(app, hero, "attack", 0.75);
  expect([x(hero), x(face)]).toEqual([145, 30]);
  const tip = world.get(lower, GlobalTransform2D);
  // The end of the second bone is at the goal.
  expect(tip.tx + tip.a * 10).toBeCloseTo(145, 6);
  expect(tip.ty + tip.b * 10).toBeCloseTo(12, 6);
  expect(world.get(face, GlobalTransform2D).tx).toBe(175);
  expect(world.get(face, PrevGlobalTransform2D).tx).toBe(175);
  // Past the end it is the last frame, and backwards works as well.
  showPose(app, hero, "attack", 5);
  expect(x(hero)).toBe(160);
  showPose(app, hero, "attack", 0.5);
  expect([x(hero), x(face), app.stepIndex, hits.length]).toEqual([130, 15, 0, 0]);

  const parts = partEntities(world, hero);
  expect(["", "face", "lower"].map((name) => parts.get(partId(name)))).toEqual([hero, face, lower]);
  expect(world.getField(lower, AnimationPart, "id")).toBe(partId("lower"));
  expect(world.getField(hero, Transform2D, "y")).toBe(0);
});

test("a state or a group is renamed wherever the machine mentions it", () => {
  const { session, machine } = open();
  const rename = (from: string, to: string) =>
    session.run("machine.renameState", { file: HERO, from, to }, me);
  rename("air", "sky");
  rename("ground", "floor");
  const { start, groups, states, transitions, editor } = machine();
  expect([start, groups, Object.keys(states).sort()]).toEqual([
    "floor",
    { sky: "sky/jump" },
    ["floor", "sky/fall", "sky/jump"],
  ]);
  expect(
    Object.values(transitions ?? {})
      .map(({ from, to }) => `${from}>${to}`)
      .sort(),
  ).toEqual(["*>floor", "floor>sky", "sky/jump>sky/fall"]);
  expect(editor?.["sky/fall"]).toEqual({ x: 5, y: 5 });
  expect(() => rename("sky/jump", "sky/fall")).toThrow(`already is a state "sky/fall"`);
});

test("states go with their transitions and places, but not while the machine starts there", () => {
  const { session, machine } = open();
  const remove = (...states: string[]) =>
    session.run("machine.deleteStates", { file: HERO, states }, me);
  expect(() => remove("ground")).toThrow("another start first");
  expect(() => remove("air/jump")).toThrow(`"air" starts at "air/jump"`);
  remove("air");
  expect(Object.keys(machine().states)).toEqual(["ground"]);
  expect(Object.keys(machine().transitions ?? {})).toEqual(["land"]);
  expect([machine().groups, machine().editor]).toEqual([undefined, { "*": { x: 0, y: 0 } }]);
  session.undo(me);
  expect(machine()).toEqual(hero);
});

test("a parameter is renamed in conditions and motions, and the game's data has no graph", () => {
  const { session, machine } = open();
  session.run("machine.renameParameter", { file: HERO, from: "speed", to: "pace" }, me);
  expect(machine().parameters).toEqual({ pace: 0, up: false });
  expect(machine().transitions?.["jump"]?.when).toBe("up && pace > 0.5");
  const { ground } = machine().states;
  expect(ground).toMatchObject({
    speed: "pace",
    blend: { x: "pace", points: { b: { at: "pace" } } },
  });
  expect(compileMachine(machine(), HERO)).not.toHaveProperty("editor");
  const removal = { file: HERO, path: ["parameters", "pace"] };
  expect(() => session.run("data.set", removal, me)).toThrow();
});

test("an unknown sprite sequence fails runtime with clip, track and name, and is located while editing", () => {
  const { app, assets, anim, entity, x } = setup();
  const doc: ClipDoc = {
    tracks: { "Transform2D.x": { keys: { 0: 0, 0.5: 20 } } },
    sprites: {
      body: { keys: { 0: { sequence: "walk" }, 0.25: { sequence: "hero-run", fps: 12 } } },
      missing: { keys: { 0.8: { sequence: "hero-run" } } },
    },
  };
  const data = compileClip(doc, "hero-idle.clip.json", testSchema);
  expect(() => anim.defineClip("hero-idle.clip.json", data)).toThrow(
    '[animation] hero-idle.clip.json: sprites "body": no sequence named "hero-run"; call defineSequence first',
  );
  const issues = unknownSequences(doc, "assets/hero-idle.clip.json", (name) =>
    assets.hasSequence(name),
  );
  expect(issues).toEqual([
    {
      file: "assets/hero-idle.clip.json",
      path: "/sprites/body/keys/0.25/sequence",
      message: 'there is no sequence "hero-run"',
    },
    {
      file: "assets/hero-idle.clip.json",
      path: "/sprites/missing/keys/0.8/sequence",
      message: 'there is no sequence "hero-run"',
    },
  ]);
  const playable = withoutUnknownSequences(data, (name) => assets.hasSequence(name));
  expect(playable.length).toBe(0.8);
  expect(Object.keys(playable.sprites ?? {})).toEqual(["body"]);
  anim.defineClip("hero-idle.clip.json", playable);
  const hero = entity();
  showPose(app, hero, "hero-idle.clip.json", 0.25);
  expect(x(hero)).toBeCloseTo(10, 6);
});
