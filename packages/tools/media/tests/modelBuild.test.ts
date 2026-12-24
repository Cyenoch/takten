import { expect, spyOn, test } from "bun:test";
import { rename } from "node:fs/promises";
import { Effect } from "effect";
import { join } from "node:path";
import type { MotionDocument } from "@takten/animation/motion";
import { readModelDescriptor3D } from "@takten/assets";
import { buildDevPage, loadAuthoring } from "@takten/build";
import { ProjectDocuments } from "@takten/session";
import { sha256Hex } from "@takten/tools-host";
import { createVoxel, type VoxelDocument } from "@takten/voxel";
import { voxelKind } from "@takten/voxel/authoring";
import { deliverModel } from "../src/models/deliver";
import { workspaceModel } from "../src/models/tools";
import { testProjects } from "./project";

const project = testProjects();
const plugin = { use: "@takten/media/models" };
const model = "props/flag.voxel";
const file = "assets/" + model;
const actions = "motions/raise.motion3d.json";
const clip = "raise.clip.json";

const flag = {
  version: 1,
  size: [2, 1, 1],
  pivot: [0, 0, 0],
  cellSize: 0.5,
  palette: { red: "#dd4011" },
  order: ["mast", "flag"],
  parts: Object.fromEntries(
    ["mast", "flag"].map((part, x) => [
      part,
      {
        ops: [{ id: "body", action: "add", color: "red", shape: { kind: "point", at: [x, 0, 0] } }],
      },
    ]),
  ),
};
const motion: MotionDocument = {
  version: 1,
  model,
  rig: {
    kind: "skeleton",
    joints: { base: { pivot: [0, 0, 0] }, tip: { parent: "base", pivot: [1, 0, 0] } },
    bindings: { mast: "base", flag: "tip" },
  },
  sockets: { grip: { target: "tip", translation: [0, 0.25, 0] } },
  clips: {
    raise: {
      name: "Raise",
      scene: "Model",
      duration: 1,
      tracks: [
        {
          target: "tip",
          path: "translation",
          interpolation: "LINEAR",
          keys: [
            { time: 0, value: [0.5, 0, 0] },
            { time: 1, value: [0.5, 1, 0] },
          ],
        },
      ],
    },
  },
};
const files = {
  [file]: JSON.stringify(flag),
  [actions]: JSON.stringify(motion),
  ["assets/" + clip]: JSON.stringify({ model: { source: model, clip: "Raise" } }),
};

test("one generation links the delivered joints, game clip and socket, and survives a failed reimport", async () => {
  const { project: opened, root, generate, assets } = await project("link", plugin, files);
  const initial = await generate();
  const { model: binding } = JSON.parse(initial.animations.get(clip)!);
  const read = async () =>
    readModelDescriptor3D(model, await (await assets.read(opened, model))!.json());
  const descriptor = await read();
  expect(descriptor.clips).toEqual([{ name: "Raise", duration: 1 }]);
  const tip = descriptor.nodeNames.indexOf("tip");
  expect(tip).toBeGreaterThanOrEqual(0);
  expect(binding.scene.sockets).toMatchObject([{ id: "grip", node: tip }]);
  expect(binding.take.channels).toMatchObject([{ node: tip, values: [0.5, 0, 0, 0.5, 1, 0] }]);
  expect(assets.kinds(opened).get("model3d")).toEqual([model]);
  const publish = (graphics3D: boolean) =>
    assets.publish(opened, "web", join(root, "dist"), {
      hashNames: false,
      graphics3D,
      models: initial.models,
    });
  const { published } = await publish(true);
  expect(published.files[model]).toBe("assets/" + model + ".json");
  expect(await Bun.file(join(root, "dist", published.files[model]!)).json()).toEqual(descriptor);
  expect(Object.keys(published.files)).not.toContain(actions);
  expect((await publish(false)).published.files[model]).toBeUndefined();

  await Bun.write(join(root, actions), JSON.stringify({ ...motion, clips: {} }));
  await expect(generate()).rejects.toThrow(/Raise/);
  expect(await read()).toEqual(descriptor);
  const change = structuredClone(motion);
  change.clips.raise!.tracks[0]!.keys[1]!.value[1] = 2;
  await Bun.write(join(root, actions), JSON.stringify(change));
  const next = await generate();
  expect(next.contentHashFrom("scenes/main.scene")).not.toBe(
    initial.contentHashFrom("scenes/main.scene"),
  );
  expect((await read()).resources).not.toEqual(descriptor.resources);
  await Bun.write(join(root, "motions/other.motion3d.json"), files[actions]);
  await expect(generate()).rejects.toThrow(
    /other.motion3d.json.*raise.motion3d.json|raise.motion3d.json.*other.motion3d.json/s,
  );
});

test("registered model commands check canonical in-session dependencies before any changes", async () => {
  const { project: opened, root } = await project("commands", plugin, { [file]: files[file]! });
  const authoring = await loadAuthoring(opened);
  const docs = await ProjectDocuments.open(opened, authoring, () => undefined);
  const doc = docs.session.data.get(file)!;
  const digest = sha256Hex(voxelKind.serialize(doc));
  const command = {
    name: "motion.edit",
    input: {
      file: actions,
      create: motion,
      expectedModelDigest: digest,
      expectedDependencies: { "assets/reference.png": null },
    },
  };
  const source = "agent:maker";
  const request = { label: "Create flag motion", commands: [command] };
  await docs.edit({ type: "preview", ...request }, source);
  const removeThenUse = {
    label: "Remove the source of a reviewed edit",
    commands: [{ name: "document.write", input: { file, document: null } }, command],
  };
  await expect(
    docs.edit(
      { type: "edit", ...removeThenUse, expectedRevision: (await docs.snapshot()).revision },
      source,
    ),
  ).rejects.toThrow(/flag\.voxel.*changed/);
  expect(docs.session.data.get(file)).toEqual(doc);
  expect(docs.session.data.has(actions)).toBeFalse();
  await Bun.write(join(root, "assets/reference.png"), new Uint8Array([255, 1]));
  const { revision } = await docs.snapshot();
  await expect(
    docs.edit({ type: "edit", ...request, expectedRevision: revision }, source),
  ).rejects.toThrow(/reference.png/);
  expect(docs.session.data.has(actions)).toBeFalse();
  await docs.run("data.set", { file, path: ["palette", "red"], value: "#112233" }, source);
  await expect(
    docs.run("motion.edit", { ...command.input, expectedDependencies: {} }, source),
  ).rejects.toThrow(/flag.voxel/);
  await docs.undo(source);
  await docs.run("motion.edit", { ...command.input, expectedDependencies: {} }, source);
  expect(docs.session.data.has(actions)).toBeTrue();
});

test("a nested split keeps the rig and model together through preview, history and delivery", async () => {
  const panel = {
    ...flag,
    size: [7, 1, 1],
    parts: {
      ...flag.parts,
      flag: {
        ops: [
          {
            id: "panel",
            action: "add",
            color: "red",
            shape: { kind: "box", min: [1, 0, 0], max: [7, 1, 1] },
          },
        ],
      },
    },
  };
  const { project: opened } = await project("split", plugin, {
    ...files,
    [file]: JSON.stringify(panel),
  });
  const authoring = await loadAuthoring(opened);
  const open = () => ProjectDocuments.open(opened, authoring, () => undefined);
  const docs = await open();
  const source = "user:artist";
  const remove = { kind: "remove", part: "mast" };
  const split = { kind: "split", part: "flag", axis: "x", cuts: [3], pieces: ["mast", "outer"] };
  const run = (...changes: unknown[]) => docs.run("voxel.edit", { file, changes }, source);
  await expect(run(remove, split)).rejects.toThrow(/mast.*binding/);
  expect(docs.session.data.get(file)).toMatchObject({ order: flag.order });
  await run(remove);
  await expect(run(split)).rejects.toThrow(/mast.*binding/);
  expect(docs.session.data.get(actions)).toMatchObject({ rig: motion.rig });
  await docs.run(
    "data.set",
    { file: actions, path: ["rig", "bindings"], value: { mast: "base" } },
    source,
  );
  await expect(run(split)).rejects.toThrow(/mast.*binding/);
  await docs.undo(source);
  await docs.undo(source);
  const command = {
    name: "voxel.edit",
    input: {
      file,
      changes: [
        { kind: "split", part: "flag", axis: "x", cuts: [3], pieces: ["hinge", "outer"] },
        { kind: "split", part: "outer", axis: "x", cuts: [5], pieces: ["center", "end"] },
      ],
    },
  };
  const preview = await docs.edit(
    { type: "preview", label: "Divide", commands: [command] },
    source,
  );
  if (!("dryRun" in preview)) throw new Error("expected preview");
  expect(new Set(preview.ops.map((op) => op.file))).toEqual(new Set([file, actions]));
  expect(docs.session.data.get(actions)).toMatchObject({ rig: motion.rig });
  const bindings = {
    mast: "base",
    flag: "tip",
    hinge: "tip",
    outer: "tip",
    center: "tip",
    end: "tip",
  };
  await docs.run(command.name, command.input, source);
  expect(docs.session.data.get(actions)).toMatchObject({
    rig: { bindings },
    sockets: motion.sockets,
  });
  await docs.undo(source);
  expect(docs.session.data.get(file)).toMatchObject({ order: flag.order });
  expect((docs.session.data.get(actions) as MotionDocument).rig).toEqual(motion.rig);
  await docs.redo(source);
  await docs.save();
  const restored = await open();
  const asset = restored.session.data.get(file) as VoxelDocument;
  const animation = restored.session.data.get(actions) as MotionDocument;
  expect(asset.order).toEqual(["mast", "flag", "hinge", "outer", "center", "end"]);
  expect(animation.rig).toMatchObject({ bindings });
  const delivered = await deliverModel(model, asset, animation);
  expect(delivered.bytes.length).toBeGreaterThan(0);
});

test("trim rebases the skeleton and model in one edit across preview, save, reopen and undo", async () => {
  const padded = {
    ...flag,
    size: [6, 5, 5],
    pivot: [2.5, 2, 2],
    cellSize: 1,
    parts: Object.fromEntries(
      Object.entries(flag.parts).map(([name, part], i) => [
        name,
        { ops: [{ ...part.ops[0], shape: { kind: "point", at: [2 + i, 2, 2] } }] },
      ]),
    ),
  };
  const rig = {
    kind: "skeleton",
    joints: { base: { pivot: [2, 2, 2] }, tip: { parent: "base", pivot: [3, 2, 2] } },
    bindings: { mast: "base", flag: "tip" },
  };
  const { project: opened } = await project("trim", plugin, {
    ...files,
    [file]: JSON.stringify(padded),
    [actions]: JSON.stringify({ ...motion, rig }),
  });
  const authoring = await loadAuthoring(opened);
  const open = () => ProjectDocuments.open(opened, authoring, () => undefined);
  const docs = await open();
  const bytes = async (session: ProjectDocuments) =>
    (
      await deliverModel(
        model,
        session.session.data.get(file) as VoxelDocument,
        session.session.data.get(actions) as MotionDocument,
      )
    ).bytes;
  const before = await bytes(docs);
  const source = "user:artist";
  const command = { name: "voxel.edit", input: { file, changes: [{ kind: "trim" }] } };
  const preview = await docs.edit({ type: "preview", label: "Trim", commands: [command] }, source);
  if (!("dryRun" in preview)) throw new Error("expected preview");
  expect(new Set(preview.ops.map((op) => op.file))).toEqual(new Set([file, actions]));
  expect(docs.session.data.get(actions)).toMatchObject({ rig });
  await docs.run(command.name, command.input, source);
  expect(docs.session.data.get(actions)).toMatchObject({
    rig: { joints: { tip: { pivot: [1, 0, 0] } } },
    sockets: motion.sockets,
  });
  expect(await bytes(docs)).toEqual(before);
  await docs.save();
  const reopened = await open();
  expect(reopened.session.data.get(file)).toMatchObject({ pivot: [0.5, 0, 0], size: [2, 1, 1] });
  expect(await bytes(reopened)).toEqual(before);
  await docs.undo(source);
  expect(docs.session.data.get(actions)).toMatchObject({ rig });
  expect(docs.session.data.get(file)).toMatchObject({ pivot: padded.pivot, size: padded.size });
  expect(await bytes(docs)).toEqual(before);
});

test("a late dev conversion cannot overwrite a newer publication or recover over a failed build", async () => {
  const { project: opened, root, assets, generate } = await project("race", plugin, files);
  const read = async () => [
    await (await assets.read(opened, model))!.text(),
    await (await assets.read(opened, clip))!.text(),
  ];
  const direct = await assets.readImport(opened, model);
  expect(await direct!.content.json()).toMatchObject({ clips: [{ name: "Raise" }] });
  const convert = assets.convert;
  const delay = spyOn(assets, "convert");
  let published: string[] = [];
  try {
    for (const fail of [false, true]) {
      const reached = Promise.withResolvers<void>();
      const resume = Promise.withResolvers<void>();
      delay.mockImplementationOnce(async (...args) => {
        const converted = await convert(...args);
        reached.resolve();
        await resume.promise;
        return converted;
      });
      await Bun.write(join(root, file), files[file]!);
      await Bun.write(join(root, actions), files[actions]!);
      const older = generate();
      try {
        await Promise.race([
          reached.promise,
          older.then(() => {
            throw new Error("No model converted");
          }),
        ]);
        await Bun.write(join(root, file), JSON.stringify({ ...flag, palette: { red: "#12AA44" } }));
        const next = structuredClone(motion);
        next.clips.raise!.tracks[0]!.keys[1]!.value[1] = 3;
        await Bun.write(join(root, actions), JSON.stringify(fail ? { ...next, clips: {} } : next));
        if (fail) await expect(generate()).rejects.toThrow(/Raise/);
        else {
          await generate();
          published = await read();
          expect(JSON.parse(published[1]!)).toMatchObject({
            model: { take: { channels: [{ values: [0.5, 0, 0, 0.5, 3, 0] }] } },
          });
        }
      } finally {
        resume.resolve();
      }
      const old = await older;
      expect(await old.models.assets.get(model)!.file.content.text()).not.toBe(published[0]!);
      expect(await read()).toEqual(published);
    }
  } finally {
    delay.mockRestore();
  }
});

test("dev readers keep the last playable model and linked animation through page failures", async () => {
  const { host, project: opened, root, assets } = await project("dev-page", plugin, files);
  const build = () => Effect.runPromise(buildDevPage(host, ""));
  const entry = join(root, "src/main.ts");
  const game = await Bun.file(entry).text();
  const read = async (name: string) => (await assets.read(opened, name))?.text();
  await build();
  const descriptor = await assets.readImport(opened, model);
  const oldModel = await descriptor!.content.text();
  const oldClip = await read(clip);
  const oldPart = descriptor!.siblings![0]!.path;
  const changed = structuredClone(motion);
  changed.clips.raise!.tracks[0]!.keys[1]!.value[1] = 3;
  await Bun.write(join(root, actions), JSON.stringify(changed));
  await Bun.write(entry, game + "export const invalid = ;");
  await expect(build()).rejects.toThrow(/main.ts/);
  expect(await read(model)).toBe(oldModel);
  expect(await read(clip)).toBe(oldClip);
  expect(await assets.read(opened, oldPart)).toBeDefined();

  const renamed = "hoist.clip.json";
  await rename(join(root, "assets", clip), join(root, "assets", renamed));
  await Bun.write(join(root, actions), JSON.stringify({ ...changed, clips: {} }));
  await expect(build()).rejects.toThrow(/Raise/);
  expect(await read(clip)).toBe(oldClip);
  await Bun.write(entry, game);
  await Bun.write(join(root, actions), JSON.stringify(changed));
  await build();
  expect(await read(clip)).toBeUndefined();
  expect(await read(model)).not.toBe(oldModel);
  expect(JSON.parse((await read(renamed))!).model.take.channels[0].values[4]).toBe(3);
}, 30000);

test("workspace reads guard imported bytes across changes to the take or source", async () => {
  const { project: opened, root } = await project("workspace", plugin, files);
  const documents = await ProjectDocuments.open(
    opened,
    await loadAuthoring(opened),
    () => undefined,
  );
  const session = { project: opened, documents };
  const glb = "import.glb";
  const write = async (take: MotionDocument) => {
    const bytes = (await deliverModel(model, new TextEncoder().encode(files[file]!), take)).bytes;
    await Bun.write(join(root, "assets", glb), bytes);
    return bytes;
  };
  const original = await write(motion);
  const { revision } = await documents.snapshot();
  const selected = { model: glb, expectedRevision: revision };
  expect(await workspaceModel(session, selected, "inspect")).toMatchObject({
    revision,
    digest: sha256Hex(original),
  });
  expect(sha256Hex(await workspaceModel(session, selected, "source"))).toBe(sha256Hex(original));
  await documents.run(
    "data.set",
    { file, path: ["palette", "red"], value: "#123456" },
    "user:artist",
  );
  const next = await documents.snapshot();
  expect(await workspaceModel(session, { model }, "inspect")).toMatchObject({
    revision: next.revision,
    digest: sha256Hex(voxelKind.serialize(documents.session.data.get(file)!)),
  });
  expect(await workspaceModel(session, { model: glb }, "inspect")).toMatchObject({
    revision: next.revision,
    digest: sha256Hex(original),
  });
  const changed = await write({ ...motion, clips: {} });
  await expect(
    workspaceModel(session, { model: glb, expectedRevision: next.revision }, "source"),
  ).rejects.toThrow(/revision changed/);
  expect(await workspaceModel(session, { model: glb }, "inspect")).toMatchObject({
    digest: sha256Hex(changed),
    clips: {},
  });
});

test("a planar build skips unplaced empty model drafts", async () => {
  const { run, generate } = await project("planar", plugin, {
    [file]: voxelKind.serialize(createVoxel()),
  });
  expect((await generate()).models.assets.size).toBe(0);
  await run("web");
}, 60000);

test("default model registration follows asset renames through actions and game clips", async () => {
  const { project: opened, generate } = await project("rename", plugin, files);
  const docs = await ProjectDocuments.open(opened, await loadAuthoring(opened), () => undefined);
  const renamed = "props/raised.voxel";
  await docs.run("asset.rename", { from: file, to: "assets/" + renamed }, "user:artist");
  await docs.save();
  const output = await generate();
  expect(output.models.assets.has(renamed)).toBeTrue();
  expect(JSON.parse(output.animations.get(clip)!)).toMatchObject({ model: { source: renamed } });
});

test("the importer and project cannot both own the voxel suffix", async () => {
  const { project: opened } = await project("duplicate", plugin, {
    [file]: files[file]!,
    "src/authoring.ts": `import {ComponentRegistry} from "@takten/scene";
      export const registry = new ComponentRegistry();
      export const dataKinds = [{suffix: ".voxel"}];`,
  });
  await expect(loadAuthoring(opened)).rejects.toThrow(
    /\.voxel.*src\/authoring.ts.*@takten\/media\/models/,
  );
});
