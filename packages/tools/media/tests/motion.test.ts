import { expect, test } from "bun:test";
import { Document, NodeIO } from "@gltf-transform/core";
import { EditSession, projectCommands } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";
import {
  copyMotionClip,
  editMotion,
  motionKind,
  readMotion,
  resolveMotionTargets,
  sampleMotionTrack,
  type MotionClip,
} from "@takten/animation/motion";
import { applyMotion, inspectMotion } from "../src/models/motion";
import { compileModel } from "../src/models/compile";

const fox = await Bun.file(
  new URL("../../../../examples/spatial/assets/Fox.glb", import.meta.url),
).bytes();
test("Fox inspection exposes the source hierarchy, skin and all supplied actions", async () => {
  const model = await inspectMotion(fox, "Fox.glb");
  expect(Object.values(model.targets).filter((node) => node.role === "joint")).toHaveLength(24);
  expect(model.targets.b_Head_05).toMatchObject({
    label: "b_Head_05",
    parent: "b_Neck_04",
    index: 8,
    scenes: ["scene_0"],
  });
  expect(model.targets.b_Head_05!.skins[0]!.inverseBind).toHaveLength(16);
  expect(Object.keys(model.clips)).toEqual(["Survey", "Walk", "Run"]);
  expect(model.rig.supplied).toEqual(["Survey", "Walk", "Run"]);
  expect(model.clips.Walk!.tracks).toHaveLength(21);
});

const io = new NodeIO();

test("refreshing an older Fox rig preserves unkeyed IDs and reserves source selectors in the edit session", async () => {
  const source = await inspectMotion(fox, "Fox.glb");
  const digest = new Bun.CryptoHasher("sha256").update(fox).digest("hex");
  expect(source.digest).toBe(digest);
  expect(source.rig.digest).toBe(digest);
  const older = structuredClone(source.rig);
  delete older.supplied;
  const root = Object.keys(older.targets).find((id) => !older.targets[id]!.parent)!;
  older.targets.rootId = older.targets[root]!;
  delete older.targets[root];
  for (const target of Object.values(older.targets)) {
    if (target.parent === root) target.parent = "rootId";
  }
  const file = "motions/Fox.motion3d.json";
  const doc = readMotion({ version: 1, model: source.model, rig: older, clips: {} });
  const registry = new ComponentRegistry();
  const kinds = [motionKind];
  const session = new EditSession({
    registry,
    kinds,
    documents: new Map(),
    data: new Map([[file, doc]]),
    commands: projectCommands({ registry, dataKinds: kinds }),
  });
  const rebind = { kind: "rebind", rig: source.rig, mapping: {} };
  const refresh = editMotion(doc, { changes: [rebind] });
  expect(refresh.rig).toMatchObject(doc.rig);
  expect(refresh.rig).toMatchObject({ supplied: ["Survey", "Walk", "Run"] });
  const copy = {
    kind: "importClip",
    clip: "copy",
    take: { ...source.clips.Walk!, name: "Walk copy" },
  };
  const run = (...changes: object[]) => session.run("motion.edit", { file, changes }, "user:a");
  run(rebind, copy);
  const rename = { kind: "renameClip", clip: "copy", name: "Walk" };
  expect(() => run(rename)).toThrow(/duplicate supplied selector Walk/);
  expect(() => run({ ...rebind, rig: { ...source.rig, supplied: [] } }, rename)).toThrow(
    /same GLB digest/,
  );
  expect(readMotion(session.data.get(file)).clips.copy!.name).toBe("Walk copy");
  session.undo("user:a");
  expect(session.data.get(file)).toEqual(doc);
});

test("Fox keeps its skin and supplied channels when compiling a new take and a modified walk", async () => {
  const original = fox.slice();
  const source = await inspectMotion(fox, "Fox.glb");
  const head = "b_Head_05";
  const turn: MotionClip = {
    name: "Head turn",
    scene: source.defaultScene,
    duration: 1,
    tracks: [
      {
        target: head,
        path: "rotation",
        interpolation: "LINEAR",
        keys: [
          { time: 0, value: source.targets[head]!.restLocal.rotation },
          { time: 0.5, value: [0, 0, 0.258819, 0.965926] },
        ],
      },
    ],
  };
  const doc = readMotion({ version: 1, model: source.model, rig: source.rig, clips: { turn } });
  const walk = { ...source.clips.Walk!, name: "My walk" };
  const motion = editMotion(doc, {
    changes: [
      { kind: "importClip", clip: "walk", take: walk },
      {
        kind: "setKey",
        clip: "walk",
        target: "b_RightUpperArm_06",
        path: "rotation",
        time: 0,
        value: [0, 0, 0, 1],
      },
    ],
  });
  for (const name of ["Walk", "Run"]) {
    expect(() =>
      editMotion(motion, { changes: [{ kind: "renameClip", clip: "walk", name }] }),
    ).toThrow("duplicate supplied selector " + name);
  }
  expect(motion.clips.walk!.name).toBe("My walk");
  const { bytes, targets } = await applyMotion(fox, motion);
  const reordered = { ...motion, clips: { walk: motion.clips.walk!, turn: motion.clips.turn! } };
  expect((await applyMotion(fox, reordered)).bytes).toEqual(bytes);
  expect(fox).toEqual(original);
  const delivered = await inspectMotion(bytes, source.model);
  expect(targets[head]).toBe(delivered.targets[head]!.index);
  expect(delivered.clips["Head turn"]!.duration).toBe(1);
  const keys = delivered.clips["Head turn"]!.tracks[0]!.keys;
  expect(keys.at(-1)!.value).toEqual(keys[1]!.value);
  for (const name of ["Survey", "Walk", "Run"])
    expect(delivered.clips[name]).toEqual(source.clips[name]);
  const before = (await io.readBinary(fox)).getRoot();
  const after = (await io.readBinary(bytes)).getRoot();
  for (const semantic of ["JOINTS_0", "WEIGHTS_0"]) {
    const attribute = (root: typeof before) =>
      root.listMeshes()[0]!.listPrimitives()[0]!.getAttribute(semantic)!.getArray();
    expect(attribute(after)).toEqual(attribute(before));
  }
  expect(after.listSkins()[0]!.getInverseBindMatrices()!.getArray()).toEqual(
    before.listSkins()[0]!.getInverseBindMatrices()!.getArray(),
  );
  const model = await compileModel(source.model, bytes);
  expect(model.descriptor.clips.map((c) => c.name)).toEqual([
    "Survey",
    "Walk",
    "Run",
    "Head turn",
    "My walk",
  ]);
  const copied = delivered.clips["My walk"]!.tracks;
  const index = copied.findIndex((t) => t.target === "b_RightUpperArm_06" && t.path === "rotation");
  expect(copied[index]!.keys[0]!.value).toEqual([0, 0, 0, 1]);
  expect(copied.find((t) => t.target === head)!.keys.map((k) => k.time)).toEqual(
    walk.tracks.find((t) => t.target === head)!.keys.map((k) => k.time),
  );
});

async function fixture(
  options: {
    reverse?: boolean;
    duplicate?: boolean;
    length?: number;
    accessory?: boolean;
    external?: boolean;
  } = {},
) {
  const doc = new Document();
  const scene = doc.createScene("Model");
  const root = doc.createNode("Body");
  if (!options.reverse) scene.addChild(root);
  if (options.reverse) doc.createNode("Other");
  const elbow = doc.createNode("Elbow").setTranslation([0, options.length ?? 1, 0]);
  if (options.external) elbow.setExtras({ id: "elbow-id" });
  if (options.duplicate) root.addChild(doc.createNode("Elbow").setTranslation([0, 1, 0]));
  if (options.accessory) elbow.addChild(doc.createNode("Cuff"));
  root.addChild(elbow);
  if (options.reverse) scene.addChild(root);
  return io.writeBinary(doc);
}

test("compatible reimports and independent copies use ancestry, not node order or labels alone", async () => {
  const source = await inspectMotion(await fixture(), "a.glb");
  const reordered = await inspectMotion(await fixture({ reverse: true, accessory: true }), "b.glb");
  const duplicate = await inspectMotion(await fixture({ duplicate: true }), "b.glb");
  const changed = await inspectMotion(await fixture({ length: 2 }), "c.glb");
  expect(resolveMotionTargets(source.rig, reordered).Elbow).toBe(2);
  expect(() => resolveMotionTargets(source.rig, duplicate)).toThrow(/Elbow.*ambiguous/);
  expect(() => resolveMotionTargets(source.rig, changed)).toThrow(/Elbow.*rest/);
  const clip: MotionClip = {
    name: "Swing",
    scene: "Model",
    duration: 1,
    tracks: [
      {
        target: "Elbow",
        path: "translation",
        interpolation: "STEP",
        keys: [{ time: 0, value: [0, 1, 0] }],
      },
    ],
  };
  const copy = copyMotionClip(clip, source.rig, reordered.rig, { scene: "Model", name: "B" });
  expect(copy.mapping).toMatchObject({ Body: "Body", Elbow: "Elbow" });
  clip.tracks[0]!.keys[0]!.value[0] = 42;
  expect(copy.clip.tracks[0]!.keys[0]!.value[0]).toBe(0);
  expect(() =>
    copyMotionClip(clip, source.rig, changed.rig, { scene: "Model", name: "B" }),
  ).toThrow(/Elbow/);
});

test("cubic trims and duration holds preserve derivative values through a GLB", async () => {
  const bytes = await fixture();
  const source = await inspectMotion(bytes, "a.glb");
  const curve: MotionClip = {
    name: "Cubic",
    scene: "Model",
    duration: 3,
    tracks: [
      {
        target: "Elbow",
        path: "translation",
        interpolation: "CUBICSPLINE",
        keys: [
          { time: 0, value: [0, 0, 0], inTangent: [0, 0, 0], outTangent: [2, 0, 0] },
          { time: 2, value: [2, 0, 0], inTangent: [0, 0, 0], outTangent: [3, 0, 0] },
        ],
      },
    ],
  };
  const doc = readMotion({ version: 1, model: "a.glb", rig: source.rig, clips: { swing: curve } });
  const edited = editMotion(doc, {
    changes: [
      { kind: "split", clip: "swing", time: 1, into: "tail", name: "Tail" },
      { kind: "retime", clip: "swing", factor: 2 },
    ],
  });
  const result = await inspectMotion((await applyMotion(bytes, edited)).bytes, "a.glb");
  const split = result.clips.Cubic!.tracks[0]!;
  expect(split.keys[1]!.inTangent).toEqual([0.5, 0, 0]);
  expect(sampleMotionTrack(split, 1)).toEqual([0.875, 0, 0]);
  expect(sampleMotionTrack(result.clips.Tail!.tracks[0]!, 1.5)).toEqual([2, 0, 0]);
  const full = await inspectMotion((await applyMotion(bytes, doc)).bytes, "a.glb");
  expect(sampleMotionTrack(full.clips.Cubic!.tracks[0]!, 2.5)).toEqual([2, 0, 0]);
});

test("morph weight order and an unnamed supplied selector survive a scoped copy", async () => {
  const model = new Document();
  const buffer = model.createBuffer();
  const data = (type: "VEC3" | "SCALAR", values: number[]) =>
    model.createAccessor("", buffer).setType(type).setArray(new Float32Array(values));
  const primitive = model
    .createPrimitive()
    .setAttribute("POSITION", data("VEC3", [0, 0, 0, 1, 0, 0, 0, 1, 0]));
  for (const offset of [1, 2]) {
    primitive.addTarget(
      model
        .createPrimitiveTarget()
        .setAttribute("POSITION", data("VEC3", [0, 0, offset, 0, 0, 0, 0, 0, 0])),
    );
  }
  const node = model.createNode("Face").setMesh(model.createMesh().addPrimitive(primitive));
  model.createScene("Main").addChild(node);
  const sampler = model
    .createAnimationSampler()
    .setInput(data("SCALAR", [0, 1]))
    .setOutput(data("SCALAR", [0, 1, 1, 0]));
  model
    .createAnimation()
    .addSampler(sampler)
    .addChannel(
      model
        .createAnimationChannel()
        .setSampler(sampler)
        .setTargetNode(node)
        .setTargetPath("weights"),
    );
  const bytes = await io.writeBinary(model);
  const source = await inspectMotion(bytes, "face.glb");
  const copy = source.clips.clip_0!;
  expect(copy.tracks[0]!.keys.map((key) => key.value)).toEqual([
    [0, 1],
    [1, 0],
  ]);
  const doc = readMotion({
    version: 1,
    model: source.model,
    rig: source.rig,
    clips: { new: { ...copy, name: "Blink" } },
  });
  const edited = editMotion(doc, {
    changes: [
      {
        kind: "setKey",
        clip: "new",
        target: "Face",
        path: "weights",
        time: 0.5,
        value: [0.25, 0.75],
      },
    ],
  });
  const delivered = await inspectMotion((await applyMotion(bytes, edited)).bytes, "face.glb");
  expect(delivered.clips.clip_0).toEqual(copy);
  expect(delivered.clips.Blink!.tracks[0]!.keys[1]!.value).toEqual([0.25, 0.75]);
  expect(() =>
    editMotion(doc, { changes: [{ kind: "renameClip", clip: "new", name: "clip_0" }] }),
  ).toThrow(/duplicate supplied selector clip_0/);
  const older = structuredClone(doc);
  if (older.rig.kind === "imported") delete older.rig.supplied;
  await expect(applyMotion(bytes, { ...older, clips: { collision: copy } })).rejects.toThrow(
    /duplicate supplied selector/,
  );
});

test("an explicit rebind retains authored IDs across a new rest pose and resolves a socket", async () => {
  const old = await inspectMotion(await fixture(), "arm.glb");
  const next = await fixture({ length: 2, duplicate: true });
  const current = await inspectMotion(next, "arm.glb");
  const selected = Object.keys(current.targets).find(
    (id) => current.targets[id]!.restLocal.translation[1] === 2,
  )!;
  const doc = readMotion({
    version: 1,
    model: old.model,
    rig: old.rig,
    sockets: { grip: { target: "Elbow", translation: [0, 0, 0] } },
    clips: {},
  });
  const incompatible = await inspectMotion(await fixture({ length: 3 }), "arm.glb");
  expect(() =>
    editMotion(doc, { changes: [{ kind: "rebind", rig: incompatible.rig, mapping: {} }] }),
  ).toThrow(/Elbow.*rest/);
  const revised = editMotion(doc, {
    changes: [{ kind: "rebind", rig: current.rig, mapping: { Elbow: selected } }],
  });
  const output = await applyMotion(next, revised);
  expect(output.targets.Elbow).toBe(current.targets[selected]!.index);
  expect(revised.sockets.grip!.target).toBe("Elbow");
});

test("reordered Fox joint slots map to the same bones, a changed inverse bind blocks publication", async () => {
  const source = await inspectMotion(fox, "Fox.glb");
  const model = await io.readBinary(fox);
  const skin = model.getRoot().listSkins()[0]!;
  const joints = skin.listJoints();
  const inverse = skin.getInverseBindMatrices()!;
  const binds = joints.map((_, i) => inverse.getElement(i, []));
  for (const joint of joints) skin.removeJoint(joint);
  for (const [slot, joint] of joints.reverse().entries()) {
    skin.addJoint(joint);
    inverse.setElement(slot, binds[joints.length - 1 - slot]!);
  }
  const attribute = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("JOINTS_0")!;
  const weights = model.getRoot().listMeshes()[0]!.listPrimitives()[0]!.getAttribute("WEIGHTS_0")!;
  for (let vertex = 0; vertex < attribute.getCount(); vertex++) {
    const influences = weights.getElement(vertex, []);
    attribute.setElement(
      vertex,
      attribute
        .getElement(vertex, [])
        .map((slot, i) => (influences[i] ? joints.length - 1 - slot : 0)),
    );
  }
  const updated = await io.writeBinary(model);
  const reordered = await inspectMotion(updated, "Fox.glb");
  const head = "b_Head_05";
  const slot = reordered.targets[head]!.skins[0]!.slot;
  expect(slot).not.toBe(source.targets[head]!.skins[0]!.slot);
  expect(resolveMotionTargets(source.rig, reordered)[head]).toBe(reordered.targets[head]!.index);
  const take = copyMotionClip(source.clips.Walk!, source.rig, reordered.rig, {
    name: "Walk independently",
    scene: reordered.defaultScene,
  });
  const motion = readMotion({
    version: 1,
    model: source.model,
    rig: reordered.rig,
    clips: { walk: take.clip },
  });
  const result = await applyMotion(updated, motion);
  const output = (await io.readBinary(result.bytes)).getRoot();
  expect(output.listSkins()[0]!.listJoints()[slot]!.getName()).toBe(head);
  expect(output.listMeshes()[0]!.listPrimitives()[0]!.getAttribute("JOINTS_0")!.getArray()).toEqual(
    attribute.getArray(),
  );
  const wrong: number[] = inverse.getElement(slot, []);
  wrong[12] = wrong[12]! + 1;
  inverse.setElement(slot, wrong);
  await expect(applyMotion(await io.writeBinary(model), motion)).rejects.toThrow(
    /b_Head_05.*inverse bind/,
  );
});

test("a stored target must describe its indexed node on an unchanged source", async () => {
  const bytes = await fixture({ duplicate: true });
  const inspection = await inspectMotion(bytes, "arm.glb");
  const { rig, targets } = inspection;
  const altered = structuredClone(rig);
  altered.targets.node_1!.label = "Wrong";
  expect(targets.node_1!.label).toBe("Elbow");
  expect(() => resolveMotionTargets(altered, inspection)).toThrow(/node_1/);
});

test("animating a static transform converts only its own matrix and rejects a reflected axis", async () => {
  const reflected = [-1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 2, 0, 0, 1];
  const translated = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 2, 0, 1];
  class MatrixFixture extends NodeIO {
    override async writeJSON(doc: Document, options?: Parameters<NodeIO["writeJSON"]>[1]) {
      const result = await super.writeJSON(doc, options);
      result.json.nodes![0]!.matrix = reflected;
      result.json.nodes![1]!.matrix = translated;
      return result;
    }
  }
  const model = new Document();
  model
    .createScene("Main")
    .addChild(model.createNode("Mirror"))
    .addChild(model.createNode("Hinge"));
  const bytes = await new MatrixFixture().writeBinary(model);
  const { rig } = await inspectMotion(bytes, "prop.glb");
  const motion = (target: string) =>
    readMotion({
      version: 1,
      model: "prop.glb",
      rig,
      clips: {
        open: {
          name: "Open",
          scene: "Main",
          duration: 1,
          tracks: [
            {
              target,
              path: "rotation",
              interpolation: "STEP",
              keys: [
                { time: 0, value: [0, 0, 0, 1] },
                { time: 0.5, value: [0, 0, 1, 0] },
              ],
            },
          ],
        },
      },
    });
  const delivery = await applyMotion(bytes, motion("Hinge"));
  const { json } = await io.binaryToJSON(delivery.bytes);
  expect(json.nodes![0]!.matrix).toEqual(reflected);
  expect(json.nodes![1]!.matrix).toBeUndefined();
  expect(json.nodes![1]!.translation).toEqual([0, 2, 0]);
  expect(json.animations![0]!.channels[0]!.target.node).toBe(delivery.targets.Hinge);
  await expect(applyMotion(bytes, motion("Mirror"))).rejects.toThrow(/Mirror.rotation.*reflected/);
});

test("an imported quarter-turn keeps its socket after motion normalization and rejects a changed axis", async () => {
  const model = new Document();
  const half = Math.fround(Math.SQRT1_2);
  const chest = model.createNode("chest").setRotation([-half, 0, 0, half]);
  model.createScene("Main").addChild(chest);
  const bytes = await io.writeBinary(model);
  const source = await inspectMotion(bytes, "actor.glb");
  const motion = readMotion({
    version: 1,
    model: source.model,
    rig: source.rig,
    clips: {},
    sockets: { strap: { target: "chest", translation: [0, 1, 0] } },
  });
  const delivered = await applyMotion(bytes, motion);
  const { modelAnimation } = await compileModel(source.model, delivered.bytes, {
    targets: delivered.targets,
    sockets: motion.sockets,
  });
  expect(modelAnimation!.scenes[0]!.sockets).toMatchObject([{ id: "strap", node: 0 }]);
  chest.setRotation([0, -half, 0, half]);
  await expect(applyMotion(await io.writeBinary(model), motion)).rejects.toThrow(/chest.*rest/);
});

test("a rotation channel cannot be copied or rebound automatically across compensating negative scales", async () => {
  async function makeRig(mode: "rest" | "negative" | "antipodal") {
    const model = new Document();
    const joint = model.createNode("joint");
    if (mode === "negative") joint.setRotation([0, 0, 1, 0]).setScale([-1, -1, 1]);
    if (mode === "antipodal") joint.setRotation([0, 0, 0, -1]);
    joint.addChild(model.createNode("hand").setTranslation([1, 0, 0]));
    model.createScene("Main").addChild(joint);
    const bytes = await io.writeBinary(model);
    return { bytes, inspection: await inspectMotion(bytes, mode + ".glb") };
  }
  const { inspection: source } = await makeRig("rest");
  const { inspection: changed, bytes } = await makeRig("negative");
  const { inspection: equivalent } = await makeRig("antipodal");
  const options = { name: "Copied", scene: "Main" };
  const take: MotionClip = {
    name: "Turn",
    scene: "Main",
    duration: 1,
    tracks: [
      {
        target: "joint",
        path: "rotation",
        interpolation: "LINEAR",
        keys: [{ time: 0, value: [0, 0, 0, 1] }],
      },
    ],
  };
  expect(() => copyMotionClip(take, source.rig, changed.rig, options)).toThrow(/joint.*rest/);
  const descendant = { ...take, tracks: [{ ...take.tracks[0]!, target: "hand" }] };
  expect(() => copyMotionClip(descendant, source.rig, changed.rig, options)).toThrow(/joint.*rest/);
  const motion = readMotion({
    version: 1,
    model: source.model,
    rig: source.rig,
    clips: { turn: take },
  });
  await expect(applyMotion(bytes, motion)).rejects.toThrow(/joint.*rest.*turn.joint.rotation/);
  expect(copyMotionClip(take, source.rig, equivalent.rig, options).mapping.joint).toBe("joint");
  expect(resolveMotionTargets(source.rig, equivalent).joint).toBe(equivalent.targets.joint!.index);
});
