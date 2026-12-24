import { expect, test } from "bun:test";
import { compileMachine, loadMachine } from "@takten/animation/documents";
import { restMotion, type MotionClip, type MotionDocument } from "@takten/animation/motion";
import { ComponentRegistry } from "@takten/scene";
import {
  gameMarkers,
  gameTracks,
  layerTimeline,
  layerSample,
  machineTransition,
  prepareLayers,
  previewMachine,
  type GameClip,
} from "./motionLayers";

const model = "actor.voxel";
const grid = { pivot: [0, 0, 0] as [number, number, number], cellSize: 1 };
const doc: MotionDocument = {
  version: 1,
  model,
  rig: {
    kind: "skeleton",
    joints: {
      root: { pivot: [0, 0, 0] },
      hand: { parent: "root", pivot: [0, 1, 0] },
      foot: { parent: "root", pivot: [0, -1, 0] },
    },
    bindings: {},
  },
  clips: {},
  sockets: { grip: { target: "hand", translation: [1, 0, 0] } },
};
const schema = { registry: new ComponentRegistry(), events: [] };
function take(name: string, target: string, amount: number): MotionClip {
  return {
    name,
    scene: "Model",
    duration: 1,
    tracks: [
      {
        target,
        path: "translation",
        interpolation: "LINEAR",
        keys: [
          { time: 0, value: [0, 0, 0] },
          { time: 1, value: [amount, 0, 0] },
        ],
      },
    ],
  };
}
const walk: GameClip = {
  file: "walk.clip.json",
  doc: {
    model: { source: model, clip: "Walk", rootMotion: { node: "root", x: true } },
    loop: "loop",
  },
  take: {
    ...take("Walk", "foot", 2),
    tracks: [...take("Walk", "foot", 2).tracks, ...take("Walk", "root", 5).tracks],
  },
};
const hit: GameClip = {
  file: "hit.clip.json",
  doc: {
    model: { source: model, clip: "Hit", mask: ["hand"] },
    length: 2,
    markers: { contact: { keys: { "1": "hit" } } },
  },
  take: take("Hit", "hand", 4),
};
const rest = () => restMotion(doc.rig, grid);
const dt = 1 / 60;

test("masked action moves the socket at the marker, keeping the gait and stripping extracted motion", () => {
  const layer = prepareLayers(doc, rest(), schema, walk, hit, 0.5, "cover", dt);
  const pose = gameTracks(rest(), layer, 0.5);
  expect(pose.world.root!.m03).toBe(0);
  expect(pose.world.foot!.m03).toBeCloseTo(1);
  expect(pose.sockets.grip!.m03).toBeCloseTo(1.5);
  expect(
    gameMarkers(new Map(), model, walk.take, layer).find((r) => r.id.includes("contact"))?.times,
  ).toEqual([1]);
  const interrupted = prepareLayers(doc, rest(), schema, walk, null, 1, "cover", dt);
  expect(gameTracks(rest(), interrupted, 0.75).sockets.grip!.m03).toBeCloseTo(1);
  expect(
    gameMarkers(new Map(), model, walk.take, interrupted).some((r) => r.id.includes("contact")),
  ).toBe(false);
});

test("preview chooses the highest eligible machine transition and scrubs both weights", () => {
  const games = [walk, hit];
  const file = "actor.machine.json";
  const compiled = compileMachine(
    {
      start: "walk",
      parameters: { hit: "trigger", speed: 1 },
      states: { walk: { clip: walk.file }, hit: { clip: hit.file } },
      transitions: {
        attack: {
          from: "*",
          to: "hit",
          when: "hit",
          after: 0.25,
          duration: 0.2,
          priority: 2,
          sync: true,
        },
        repeat: { from: "walk", to: "walk", when: "speed > 0" },
      },
    },
    file,
  );
  const machine = loadMachine(file, compiled, dt, (name) =>
    games.findIndex((game) => game.file === name),
  );
  const at = (seconds: number) =>
    machineTransition(machine, games, "walk", { hit: 1 }, seconds, dt);
  expect(at(0.1).transition?.name).toBe("repeat");
  const { base, overlay, transition } = at(0.5);
  expect(transition?.name).toBe("attack");
  const layer = {
    ...prepareLayers(doc, rest(), schema, base, overlay, 1, "cover", dt),
    transition: transition!,
  };
  expect(layerSample(layer, 0)).toEqual({ phase: 0.5, secondaryPhase: 0.5, weight: 0 });
  expect(layerSample(layer, 0.1).weight).toBeCloseTo(0.5);
  expect(layerSample(layer, 0.2).weight).toBe(1);
});

test("the short layer repeats its cues across the longer one, respecting direction, offset and speed", () => {
  const base: GameClip = {
    ...walk,
    doc: { ...walk.doc, length: 0.4, markers: { step: { keys: { "0.1": "step" } } } },
  };
  const layer = prepareLayers(
    doc,
    rest(),
    schema,
    base,
    { ...hit, doc: { ...hit.doc, length: 3 } },
    1,
    "cover",
    dt,
  );
  function steps() {
    const timeline = layerTimeline(layer);
    return gameMarkers(new Map(), model, timeline, layer)
      .find((row) => row.id.includes("step"))!
      .times.map((t) => Number(t.toFixed(6)));
  }
  expect(steps()).toEqual([0.1, 0.5, 0.9, 1.3, 1.7, 2.1, 2.5, 2.9]);
  layer.transition = {
    from: "walk",
    to: "hit",
    duration: 0.1,
    ease: 0,
    name: "hit",
    start: 0.3,
    offset: 0,
    fromSpeed: -0.5,
    toSpeed: 1,
  };
  expect(steps()).toEqual([0.4, 1.2, 2, 2.8]);
  base.doc = { ...base.doc, loop: "pingPong" };
  expect(steps()).toEqual([0.4, 0.8, 2, 2.4]);
});

test("machine scrub shares blend trees, explicit takes and weighted masks with gameplay", () => {
  const machine = compileMachine(
    {
      parameters: { speed: 0.5 },
      start: "walk",
      states: {
        walk: {
          blend: {
            x: "speed",
            points: { a: { x: 0, clip: walk.file }, b: { x: 1, clip: walk.file } },
          },
        },
      },
      layers: [
        {
          id: "upper",
          machine: "arm",
          mode: "override",
          speed: 1,
          mask: { include: ["hand"], weights: { hand: 0.5 } },
          weight: "speed",
          events: "none",
          sync: "base",
        },
      ],
    },
    "actor",
  );
  const child = compileMachine(
    { start: "hit", states: { hit: { clip: { library: model, take: "Hit", loop: "loop" } } } },
    "arm",
  );
  const controller = previewMachine(
    doc,
    [walk.take, hit.take],
    [walk],
    [walk.file],
    machine,
    () => child,
    "",
    {},
    0,
    dt,
  );
  const layer = prepareLayers(
    doc,
    rest(),
    schema,
    controller.result.base,
    null,
    1,
    "cover",
    dt,
    controller,
  );
  const pose = gameTracks(rest(), layer, 0.5);
  expect(pose.world.foot!.m03).toBeCloseTo(1);
  expect(pose.sockets.grip!.m03).toBeCloseTo(1.5);
});
