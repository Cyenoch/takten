import { expect, test } from "bun:test";
import { EditSession, projectCommands, type DataRoot } from "@takten/commands";
import { authoring as graphics } from "@takten/graphics3d/authoring";
import { ComponentRegistry, entitiesOf, parseDocument } from "@takten/scene";
import { authoring as transform } from "@takten/transform/authoring";
import { animationKinds } from "../src/authoring";
import {
  bipedMotionRig,
  motionSampleTimes,
  previewMotionEdit,
  restMotion,
  readMotion,
  sampleMotion,
  editMotion,
  motionKind,
  sampleMotionTrack,
} from "../src/motion";

const grid = { pivot: [10, 0, 5], cellSize: 0.05 };
const arm = {
  version: 1,
  model: "models/courier.voxel",
  rig: {
    kind: "skeleton",
    joints: {
      body: { pivot: [10, 5, 5] },
      "shoulder.right": { parent: "body", pivot: [6, 15, 5] },
      "elbow.right": { parent: "shoulder.right", pivot: [6, 11, 5] },
    },
    bindings: { torso: "body", "upper.right": "shoulder.right", "lower.right": "elbow.right" },
  },
  sockets: { grip: { target: "elbow.right", translation: [0, -0.2, 0] } },
  clips: {
    swing: {
      name: "Swing",
      scene: "Model",
      duration: 1,
      tracks: [
        {
          target: "elbow.right",
          path: "rotation",
          interpolation: "LINEAR",
          keys: [
            { time: 0, value: [0, 0, 0, 1] },
            { time: 0.25, value: [-0.5, 0, 0, 0.866025404] },
            { time: 1, value: [0, 0, 0, 1] },
          ],
        },
      ],
    },
  },
};
const file = "motions/courier.motion3d.json";
const key = {
  kind: "setKey",
  clip: "swing",
  target: "elbow.right",
  path: "rotation",
  space: "local",
  time: 0.25,
  value: [-0.707106781, 0, 0, 0.707106781],
};
const contact = {
  clip: "swing",
  socket: "grip",
  time: 0.25,
  space: "model",
  point: [-0.2, 0.55, 0.2],
  maxDistance: 0.001,
};
test("the worked elbow correction reaches the guarded grip while the parent stays still", () => {
  const doc = readMotion(arm, file);
  expect(motionKind.assets!(doc)).toEqual([{ asset: arm.model, path: ["model"] }]);
  const before = sampleMotion(doc, "swing", 0.25, grid).sockets.grip!;
  expect(before.m13).toBeCloseTo(0.45, 6);
  expect(before.m23).toBeCloseTo(0.173205, 6);
  const next = editMotion(
    doc,
    {
      file,
      expectedModelDigest: "courier-a",
      changes: [key],
      guards: { unchangedTargets: ["body", "shoulder.right"], contacts: [contact] },
    },
    grid,
  );
  const half = sampleMotion(next, "swing", 0.125, grid).sockets.grip!;
  expect(half.m13).toBeCloseTo(0.408579, 6);
  expect(half.m23).toBeCloseTo(0.141421, 6);
  expect(sampleMotion(next, "swing", 0, grid)).toEqual(sampleMotion(next, "swing", 1, grid));
  expect(() =>
    editMotion(
      doc,
      { changes: [key], guards: { contacts: [{ ...contact, point: [0, 0, 0] }] } },
      grid,
    ),
  ).toThrow(/grip/);
  expect(sampleMotion(doc, "swing", 0.25, grid).sockets.grip).toEqual(before);
});
test("cubic interpolation applies derivatives in seconds", () => {
  expect(
    sampleMotionTrack(
      {
        target: "body",
        path: "translation",
        interpolation: "CUBICSPLINE",
        keys: [
          { time: 0, value: [0, 0, 0], inTangent: [0, 0, 0], outTangent: [2, 0, 0] },
          { time: 2, value: [2, 0, 0], inTangent: [0, 0, 0], outTangent: [0, 0, 0] },
        ],
      },
      1,
    ),
  ).toEqual([1.5, 0, 0]);
});

test("motion.edit creates a source, rejects stale dependencies, and undoes an entire multi-key edit", () => {
  const registry = new ComponentRegistry();
  const kinds = [motionKind];
  const session = new EditSession({
    registry,
    documents: new Map(),
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const run = (input: object) => session.run("motion.edit", { file, ...input }, "user:a");
  run({ create: arm });
  const before = session.data.get(file)!;
  expect(() => run({ create: arm })).toThrow(/already exists/);
  expect(() => run({ changes: [key], expectedDependencies: { "models/arm.glb": null } })).toThrow(
    /Cannot verify/,
  );
  expect(() => run({ changes: [key], expectedModelDigest: "changed" })).toThrow(/Cannot verify/);
  expect(() => run({ changes: [key], guards: { unchangedTargets: ["elbow.right"] } })).toThrow(
    /elbow.right/,
  );
  expect(session.data.get(file)).toBe(before);
  run({ changes: [key, { kind: "retime", clip: "swing", factor: 2 }] });
  expect(
    readMotion(session.data.get(file)).clips.swing!.tracks[0]!.keys.map((k) => k.time),
  ).toEqual([0, 0.5, 2]);
  session.undo("user:a");
  expect(session.data.get(file)).toEqual(before);
});

test("motion guards protect inherited movement and reject invalid sources without mutating keys", () => {
  const doc = readMotion(arm);
  const before = structuredClone(doc);
  for (const [change, error] of [
    [{ ...key, time: 0.250000001 }, /collision/],
    [{ ...key, value: [0, 0, 0, 0] }, /zero rotation/],
    [{ ...key, target: "unknown" }, /missing target/],
    [{ kind: "reparent", joint: "body", parent: "elbow.right" }, /cycle/],
    [{ kind: "deleteJoint", joint: "elbow.right" }, /elbow.right/],
    [{ kind: "bind", part: "torso", joint: "shoulder.right" }, /torso/],
    [
      {
        kind: "moveKeys",
        clip: "swing",
        target: key.target,
        path: key.path,
        times: [0.25],
        offset: 0.75,
      },
      /collision/,
    ],
  ] as const)
    expect(() => editMotion(doc, { changes: [change] })).toThrow(error);
  expect(() =>
    editMotion(doc, {
      changes: [{ ...key, target: "body" }],
      guards: { unchangedTargets: ["elbow.right"] },
    }),
  ).toThrow(/ancestor/);
  expect(() =>
    editMotion(doc, {
      changes: [
        { kind: "lockTrack", clip: "swing", target: key.target, path: key.path, locked: true },
        key,
      ],
    }),
  ).toThrow(/locked/);
  expect(() => readMotion({ ...arm, model: "../courier.voxel" })).toThrow(/model/);
  expect(() => motionKind.normalize(arm, "assets/courier.motion3d.json")).toThrow(/motions/);
  expect(doc).toEqual(before);
});

test("rig mirroring, explicit reassignment and reparenting keep absolute bind pivots", () => {
  const doc = readMotion(arm);
  const mirrored = editMotion(doc, {
    changes: [
      {
        kind: "mirrorSubtree",
        joint: "shoulder.right",
        axis: "x",
        plane: 10,
        pairs: { "shoulder.right": "shoulder.left", "elbow.right": "elbow.left" },
        parts: { "upper.right": "upper.left", "lower.right": "lower.left" },
      },
      { kind: "reassign", part: "lower.left", joint: "shoulder.left" },
      { kind: "reparent", joint: "elbow.left", parent: "body" },
    ],
  });
  const world = restMotion(mirrored.rig, grid).world;
  expect(world["elbow.left"]!.m03).toBeCloseTo(0.2, 6);
  expect(world["elbow.left"]!.m13).toBeCloseTo(0.55, 6);
  expect(mirrored.rig).toMatchObject({
    bindings: { "upper.left": "shoulder.left", "lower.left": "shoulder.left" },
  });
});

test("a guarded reach keys the same two local rotations as the headless pose solver", () => {
  const doc = readMotion({
    version: 1,
    model: "arm.voxel",
    rig: {
      kind: "skeleton",
      joints: {
        root: { pivot: [0, 0, 0] },
        elbow: { pivot: [1, 0, 0], parent: "root" },
        hand: { pivot: [2, 0, 0], parent: "elbow" },
      },
      bindings: {},
    },
    clips: { pose: { name: "Pose", scene: "Model", duration: 1, tracks: [] } },
  });
  const reach = {
    kind: "reach",
    clip: "pose",
    time: 0,
    space: "model",
    start: "root",
    middle: "elbow",
    end: "hand",
    target: [1, 1, 0],
    pole: [0, 1, 0],
    maxResidual: 1e-5,
  };
  const basis = { cellSize: 1, pivot: [0, 0, 0] };
  const { document, controls } = previewMotionEdit(doc, { changes: [reach] }, basis);
  expect(controls[0]!.rotations).toHaveLength(2);
  const hand = sampleMotion(document, "pose", 0, basis).world.hand!;
  expect(hand.m03).toBeCloseTo(1, 6);
  expect(hand.m13).toBeCloseTo(1, 6);
  expect(() => editMotion(doc, { changes: [{ ...reach, target: [8, 0, 0] }] }, basis)).toThrow(
    /residual/,
  );
});

test("sample coverage includes an off-frame step on both sides and caps work", () => {
  const clip = readMotion(arm).clips.swing!;
  const track = clip.tracks[0]!;
  track.interpolation = "STEP";
  track.keys[1]!.time = 0.257;
  const times = motionSampleTimes(clip, [0.4]);
  const index = times.indexOf(0.257);
  expect(times[index - 1]).toBeCloseTo(0.257, 12);
  expect(sampleMotionTrack(track, times[index - 1]!)).toEqual([0, 0, 0, 1]);
  expect(sampleMotionTrack(track, 0.257)[0]).toBeCloseTo(-0.5, 6);
  expect(() => motionSampleTimes({ ...clip, duration: 40 })).toThrow(/2048/);
});

test("rotations keep long turns, flip a nearly antipodal pair and bound cubic baking errors", () => {
  const doc = readMotion(arm);
  const track = doc.clips.swing!.tracks[0]!;
  const spin = editMotion(doc, {
    changes: [
      {
        kind: "setTrack",
        clip: "swing",
        track: {
          ...track,
          keys: [
            { time: 0, value: [0, 0, 0, 1] },
            { time: 0.25, value: [0, 0, 1, 1] },
            { time: 0.5, value: [0, 0, 1, 0] },
            { time: 0.75, value: [0, 0, 1, -1] },
            { time: 1, value: [0, 0, 0, -1] },
          ],
        },
      },
    ],
  });
  const turn = spin.clips.swing!.tracks[0]!;
  expect(sampleMotionTrack(turn, 0.875)[3]).toBeCloseTo(-0.9238795, 6);
  const pair = editMotion(doc, { changes: [{ ...key, value: [1e-8, 0, 0, -1] }] });
  expect(sampleMotionTrack(pair.clips.swing!.tracks[0]!, 0.125)[3]).toBeCloseTo(1, 7);
  const cubic = editMotion(doc, {
    changes: [
      {
        kind: "setInterpolation",
        clip: "swing",
        target: key.target,
        path: "rotation",
        interpolation: "CUBICSPLINE",
      },
    ],
  });
  const split = { kind: "split", clip: "swing", time: 0.1, into: "tail", name: "Tail" };
  expect(() => editMotion(cubic, { changes: [split] })).toThrow(/resample/);
  const bake = {
    kind: "resampleRotation",
    clip: "swing",
    target: key.target,
    rate: 120,
    maxAngle: 0.001,
  };
  expect(() => editMotion(cubic, { changes: [{ ...bake, rate: 4 }] })).toThrow(/angular error/);
  const result = previewMotionEdit(cubic, { changes: [bake, split] });
  expect(result.resampled[0]!.maxAngle).toBeLessThan(0.001);
  expect(result.document.clips.tail!.tracks[0]!.interpolation).toBe("LINEAR");
});

test("normalization, parsing and direct inspection agree on canonical motion data and key locations", () => {
  const raw = structuredClone(arm);
  raw.clips.swing.tracks[0]!.keys[1]!.value = [-1, 0, 0, 1];
  const normalized = motionKind.normalize(raw, file);
  const inspected = readMotion(raw, file);
  expect(normalized).toEqual(inspected);
  expect(raw.clips.swing.tracks[0]!.keys[1]!.value).toEqual([-1, 0, 0, 1]);
  const serialized = motionKind.serialize(inspected);
  expect(motionKind.serialize(normalized)).toEqual(serialized);
  expect(motionKind.normalize(motionKind.parse!(serialized, file), file)).toEqual(normalized);
  raw.clips.swing.tracks[0]!.keys[1]!.value = [0, 0, 0, 0];
  expect(() => motionKind.normalize(raw, file)).toThrow(
    /\/clips\/swing\/tracks\/0\/keys\/1\/value/,
  );
});

test("aim and model-space handles solve through a rotated parent, including a failed pivot target", () => {
  const doc = readMotion({
    version: 1,
    model: "prop.voxel",
    rig: {
      kind: "parts",
      joints: {
        mount: { pivot: [0, 0, 0] },
        barrel: { parent: "mount", pivot: [1, 0, 0] },
      },
      bindings: {},
    },
    sockets: { tip: { target: "barrel", translation: [1, 0, 0] } },
    clips: {
      turn: { name: "Turn", scene: "Model", duration: 1, tracks: [] },
    },
  });
  const basis = { cellSize: 1, pivot: [0, 0, 0] };
  const mount = {
    kind: "setKey",
    target: "mount",
    path: "rotation",
    time: 0,
    clip: "turn",
    value: [0, 0, 1, 1],
  };
  const barrel = {
    kind: "setKey",
    target: "barrel",
    path: "translation",
    time: 0,
    clip: "turn",
    space: "model",
    value: [0, 2, 0],
  };
  const aim = {
    kind: "aim",
    node: "barrel",
    target: [1, 2, 0],
    time: 0,
    clip: "turn",
    space: "model",
    forward: [1, 0, 0],
    up: [0, 1, 0],
    maxResidual: 1e-6,
  };
  const { document, controls } = previewMotionEdit(doc, { changes: [mount, barrel, aim] }, basis);
  expect(controls[0]!.residual).toBeCloseTo(0, 6);
  const pose = sampleMotion(document, "turn", 0, basis);
  expect(pose.local.barrel!.translation[0]).toBeCloseTo(2, 6);
  expect(pose.sockets.tip!.m03).toBeCloseTo(1, 6);
  expect(pose.sockets.tip!.m13).toBeCloseTo(2, 6);
  expect(() => editMotion(document, { changes: [{ ...aim, target: [0, 2, 0] }] }, basis)).toThrow(
    /pivot/,
  );
});

test("a selected pose can be mirrored and reset without changing its unselected side", () => {
  const doc = editMotion(readMotion(arm), {
    changes: [
      {
        kind: "mirrorSubtree",
        joint: "shoulder.right",
        axis: "x",
        plane: 10,
        pairs: { "shoulder.right": "shoulder.left", "elbow.right": "elbow.left" },
      },
    ],
  });
  const left = "elbow.left";
  const mirrored = editMotion(
    doc,
    {
      changes: [
        { ...key, value: [0, 0, 1, 1] },
        {
          kind: "mirrorPose",
          clip: "swing",
          time: 0.25,
          axis: "x",
          targets: [key.target],
          pairs: { [key.target]: left },
        },
      ],
    },
    grid,
  );
  const pose = sampleMotion(mirrored, "swing", 0.25, grid);
  expect(pose.local[left]!.rotation[2]).toBeCloseTo(-Math.SQRT1_2, 6);
  const reset = editMotion(
    mirrored,
    { changes: [{ kind: "resetPose", clip: "swing", targets: [left], time: 0.25 }] },
    grid,
  );
  const local = sampleMotion(reset, "swing", 0.25, grid).local;
  expect(local[left]!.rotation).toEqual([0, 0, 0, 1]);
  expect(local[key.target]).toEqual(pose.local[key.target]);
});

test("biped wrists stay symmetric across an odd-width grid and bindings follow persistent joint IDs", () => {
  const rig = bipedMotionRig({ ...grid, size: [15, 20, 9] });
  const left = rig.joints["wrist.left"]!.pivot;
  const right = rig.joints["wrist.right"]!.pivot;
  expect(left[0] + right[0]).toBe(15);
  expect(left.slice(1)).toEqual(right.slice(1));
  const doc = readMotion({ version: 1, model: arm.model, rig, clips: {} });
  const bound = editMotion(doc, {
    changes: [
      { kind: "bind", part: "glove", joint: "wrist.left" },
      { kind: "renameJoint", joint: "wrist.left", label: "Palm" },
    ],
  });
  expect(bound.rig).toMatchObject({ bindings: { glove: "wrist.left" } });
  expect(() =>
    editMotion(bound, { changes: [{ kind: "deleteJoint", joint: "wrist.left" }] }),
  ).toThrow(/glove/);
  const next = editMotion(bound, {
    changes: [
      { kind: "unbind", part: "glove" },
      { kind: "deleteJoint", joint: "wrist.left" },
    ],
  });
  expect(next.rig).toEqual({
    ...rig,
    joints: Object.fromEntries(Object.entries(rig.joints).filter(([id]) => id !== "wrist.left")),
  });
});

test("multi-key operations move a whole quaternion and require explicit replacement on collision", () => {
  const doc = readMotion(arm);
  const channel = { clip: "swing", target: key.target, path: "rotation" };
  const changes = [
    { ...channel, kind: "duplicateKeys", times: [0, 0.25], offset: 0.5 },
    { ...channel, kind: "scaleKeys", times: [0.5, 0.75], anchor: 0.5, factor: 2 },
  ];
  expect(() => editMotion(doc, { changes })).toThrow(/collisions at 1/);
  const edited = editMotion(doc, {
    changes: [
      changes[0],
      { ...changes[1], collision: "replace" },
      { ...channel, kind: "deleteKeys", times: [0.25, 0.5] },
    ],
  });
  const keys = edited.clips.swing!.tracks[0]!.keys;
  expect(keys.map((k) => k.time)).toEqual([0, 1]);
  expect(keys[1]!.value).toEqual(doc.clips.swing!.tracks[0]!.keys[1]!.value);
});

test("take renames follow the model through prefab variants, nested overrides and gameplay clips in one undo", () => {
  const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform, {
    ...graphics,
    presets: [],
  });
  const kinds = [motionKind, ...animationKinds({ registry, events: [] })];
  const other = "models/other.voxel";
  const model = (source: string) => ({ Model3D: { source } });
  const actor = (source: string) => ({
    Transform3D: {},
    ...model(source),
    ModelAnimation3D: { clip: "Swing", clip2: "Idle" },
  });
  const room = "room.scene";
  // Consumers come before their declarations to exercise snapshot-based inheritance.
  const sources = {
    [room]: {
      entities: {
        nested: { prefab: "stage" },
        restored: { prefab: "other", overrides: { body: model(arm.model) } },
        different: { prefab: "stage", overrides: { "hero/body": model(other) } },
        override: {
          prefab: "stage",
          overrides: { "hero/body": { ModelAnimation3D: { clip: "Idle", clip2: "Swing" } } },
        },
        added: {
          prefab: "static",
          added: { body: { ModelAnimation3D: { clip: "Swing", clip2: "Idle" } } },
        },
        explicit: {
          prefab: "courier",
          overrides: { body: { ModelAnimation3D: { clip: "Swing" } } },
        },
        direct: actor(arm.model),
        unrelated: actor(other),
      },
    },
    "stage.prefab": { root: "hero", entities: { hero: { prefab: "courier" } } },
    "static.prefab": { root: "body", entities: { body: { Transform3D: {}, ...model(arm.model) } } },
    "other.prefab": { base: "courier", overrides: { body: model(other) } },
    "courier.prefab": { root: "body", entities: { body: actor(arm.model) } },
  };
  const documents = new Map(
    Object.entries(sources).map(([name, raw]) => [
      name,
      parseDocument(JSON.stringify(raw), name, registry),
    ]),
  );
  const game = "assets/attack.clip.json";
  const unrelated = "assets/other.clip.json";
  const motion = readMotion(
    { ...arm, clips: { ...arm.clips, idle: { ...arm.clips.swing, name: "Idle" } } },
    file,
  );
  const data = new Map<string, DataRoot>([
    [file, motion],
    [game, { model: { source: arm.model, clip: "Swing", scene: "Model" } }],
    [unrelated, { model: { source: other, clip: "Swing" } }],
  ]);
  const session = new EditSession({
    registry,
    documents,
    data,
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const rename = (clip: string, name: string) => ({ kind: "renameClip", clip, name });
  const run = (changes: object[]) => session.run("motion.edit", { file, changes }, "user:a");
  const selectors = (id: string, sourceFile = room) =>
    session.resolve(sourceFile).entities.get(id)?.components.ModelAnimation3D;
  const before = session.documents;
  const original = session.data;
  expect(() => run([rename("swing", "Idle")])).toThrow(/duplicate/);
  expect(session.documents).toEqual(before);
  expect(session.data).toEqual(original);
  run([rename("swing", "Temporary"), rename("idle", "Swing"), rename("swing", "Idle")]);
  expect(session.data.get(game)).toEqual({
    model: { source: arm.model, clip: "Idle", scene: "Model" },
  });
  expect(session.data.get(unrelated)).toEqual(data.get(unrelated));
  const swapped = { clip: "Idle", clip2: "Swing" };
  const untouched = { clip: "Swing", clip2: "Idle" };
  expect(selectors("body", "courier.prefab")).toEqual(swapped);
  expect(selectors("body", "other.prefab")).toEqual(untouched);
  expect(selectors("nested/hero/body")).toEqual(swapped);
  expect(selectors("restored/body")).toEqual(swapped);
  expect(selectors("different/hero/body")).toEqual(untouched);
  expect(selectors("override/hero/body")).toEqual(untouched);
  expect(selectors("added/body")).toEqual(swapped);
  expect(selectors("explicit/body")).toEqual(swapped);
  expect(selectors("direct")).toEqual(swapped);
  expect(selectors("unrelated")).toEqual(untouched);
  expect(session.documents.get("stage.prefab")).toEqual(before.get("stage.prefab"));
  expect(entitiesOf(session.documents.get(room)!).nested).toEqual({ prefab: "stage" });
  session.undo("user:a");
  expect(session.documents).toEqual(before);
  expect(session.data).toEqual(original);
  session.runBatch(
    ["Intermediate", "Final"].map((name) => ({
      name: "motion.edit",
      input: { file, changes: [rename("swing", name)] },
    })),
    "user:a",
  );
  expect(selectors("nested/hero/body")).toEqual({ clip: "Final", clip2: "Idle" });
  expect(selectors("different/hero/body")).toEqual(untouched);
  expect(session.data.get(game)).toMatchObject({ model: { clip: "Final" } });
  session.undo("user:a");
  expect(session.documents).toEqual(before);
  expect(session.data).toEqual(original);
});

test("deleting a take checks final gameplay and prefab references across edits, transactions and history", () => {
  const registry = new ComponentRegistry({ names: { layer: ["actors"] } }).use(transform, {
    ...graphics,
    presets: [],
  });
  const kinds = [motionKind, ...animationKinds({ registry, events: [] })];
  const game = "assets/attack.clip.json";
  const room = "room.scene";
  const body = {
    Transform3D: {},
    Model3D: { source: "models/other.voxel" },
    ModelAnimation3D: { clip: "Swing", clip2: "Swing" },
  };
  const actor = { prefab: "actor", overrides: { body: { Model3D: { source: arm.model } } } };
  const scene = { entities: { actor, other: { prefab: "actor" } } };
  const prefab = { root: "body", entities: { body } };
  const documents = new Map([
    [room, parseDocument(JSON.stringify(scene), room, registry)],
    ["actor.prefab", parseDocument(JSON.stringify(prefab), "actor.prefab", registry)],
  ]);
  const motion = readMotion({
    ...arm,
    clips: { ...arm.clips, idle: { ...arm.clips.swing, name: "Idle" } },
  });
  const data = new Map<string, DataRoot>([
    [file, motion],
    [game, { model: { source: arm.model, clip: "Swing" } }],
  ]);
  const session = new EditSession({
    registry,
    documents,
    data,
    kinds,
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const author = "user:a";
  const edit = (...changes: object[]) => ({ name: "motion.edit", input: { file, changes } });
  const remove = edit({ kind: "deleteClip", clip: "swing" });
  const rename = edit({ kind: "renameClip", clip: "swing", name: "Temporary" });
  const migrate = {
    name: "data.set",
    input: { file: game, path: ["model", "clip"], value: "Idle" },
  };
  const playback = (fields: Record<string, string>) => ({
    name: "component.set",
    input: { file: room, entity: "actor/body", component: "ModelAnimation3D", fields },
  });
  const first = playback({ clip: "Idle" });
  const second = playback({ clip2: "Idle" });
  expect(() => session.run(remove.name, remove.input, author)).toThrow(/attack.clip.json.*Swing/);
  expect(() => session.run("data.set", { file, path: ["clips", "swing"] }, author)).toThrow(
    /attack.clip.json.*Swing/,
  );
  expect(() =>
    session.run(
      "motion.edit",
      { file, changes: [...rename.input.changes, ...remove.input.changes] },
      author,
    ),
  ).toThrow(/attack.clip.json.*Swing/);
  expect(() => session.runBatch([rename, remove], author)).toThrow(/Temporary/);
  expect(() => session.runBatch([remove, migrate, first], author)).toThrow(
    /room.scene.*clip2.*Swing/,
  );
  expect(() => session.dryRunBatch([remove, migrate, second], author)).toThrow(
    /room.scene.*clip.*Swing/,
  );
  expect(session.documents).toEqual(documents);
  expect(session.data).toEqual(data);
  expect(session.canUndo(author)).toBe(false);

  const commands = [rename, remove, migrate, first, second];
  expect(session.dryRunBatch(commands, author).changed).toBe(true);
  session.runBatch(commands, author);
  expect(readMotion(session.data.get(file)).clips.swing).toBeUndefined();
  expect(session.data.get(game)).toMatchObject({ model: { clip: "Idle" } });
  expect(session.resolve(room).entities.get("other/body")!.components.ModelAnimation3D).toEqual(
    body.ModelAnimation3D,
  );
  session.undo(author);
  expect(session.documents).toEqual(documents);
  expect(session.data).toEqual(data);
  session.redo(author);
  expect(readMotion(session.data.get(file)).clips.swing).toBeUndefined();
  session.undo(author);
  const tx = session.begin(author);
  const mark = tx.mark();
  tx.run(rename.name, rename.input);
  tx.run(remove.name, remove.input);
  expect(() => tx.commit()).toThrow(/Temporary/);
  tx.bailTo(mark);
  tx.run(remove.name, remove.input);
  const restore = edit({ kind: "copyClip", clip: "replacement", from: "idle", name: "Swing" });
  tx.run(restore.name, restore.input);
  tx.commit();
  expect(readMotion(session.data.get(file)).clips.replacement!.name).toBe("Swing");
  session.undo(author);
  expect(session.data).toEqual(data);
  const create = edit({ kind: "copyClip", clip: "run", from: "idle", name: "Run" });
  session.run(create.name, create.input, author);
  session.run("data.set", { file: game, path: ["model", "clip"], value: "Run" }, "user:b");
  expect(() => session.undo(author)).toThrow(/attack.clip.json.*Run/);
  session.undo("user:b");
  session.undo(author);
  expect(session.data).toEqual(data);
});
