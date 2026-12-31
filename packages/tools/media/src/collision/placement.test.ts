import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";
import { buildTools, BuildServiceKey, loadAuthoring } from "@takten/build";
import { createHostEffect, sha256Hex, temporaryFolder } from "@takten/tools-host";
import {
  ProjectDocuments,
  serveSession,
  type commandCall,
  type ProjectDocumentsOptions,
} from "@takten/session";
import { collisionKind, collisionRegistry, type CollisionRecipe } from "@takten/build/collision";
import { EditSession } from "@takten/commands";
import { geometryCatalog3D } from "@takten/physics3d";
import { physics3dAuthoring } from "@takten/physics3d/authoring";
import {
  ComponentRegistry,
  compileScene,
  buildScene,
  parseDocument,
  serializeDocument,
  type DocumentSet,
} from "@takten/scene";
import { authoring as transforms } from "@takten/transform/authoring";
import { bake, physical, type Bake } from "./bake";
import { planPlacements, verifyPlacement } from "./placement";
import { modelTools, runModelTool } from "../models/tools";

const file = "head.collision.json";
const prefab = "head.prefab";
const scene = "main.scene";
const actor = "user:designer";
const target = { file: prefab, body: "root" };
function planPlacement(
  file: string,
  recipe: CollisionRecipe,
  result: Bake,
  documents: DocumentSet,
  registry: ComponentRegistry,
  destination?: typeof target,
  remap?: Readonly<Record<string, string>>,
) {
  const { commands, affected, placements } = planPlacements(
    [{ file, recipe, result, destination, remap }],
    documents,
    collisionRegistry(registry, recipe),
    new Map([[file, recipe]]),
  );
  return { commands, affected: affected.get(file)!, placement: placements.get(file) };
}
const registryFor = (result: Bake) =>
  new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(
      geometryCatalog3D(result.parts.map((part) => ({ ...physical(part), recipe: "head" }))),
    ),
  );

const other = "other.collision.json";
const lateHead = "z-head.collision.json";
const recipeText = (name: string) => JSON.stringify({ kind: "hull", source: "head.voxel", name });
const duplicate = {
  code: "INVALID_DOCUMENT",
  issues: [
    expect.objectContaining({
      path: "/name",
      message: expect.stringContaining("duplicate collision output"),
    }),
  ],
};

async function openRecipes(root: string, options?: ProjectDocumentsOptions, head = file) {
  const headDisk = Bun.file(join(root, head));
  const otherDisk = Bun.file(join(root, other));
  await Bun.write(headDisk, recipeText("head"));
  await Bun.write(otherDisk, recipeText("other"));
  const docs = await ProjectDocuments.open(
    { root, assetsDir: join(root, "assets") },
    { registry: new ComponentRegistry(), dataKinds: [collisionKind] },
    () => undefined,
    options,
  );
  const saveOther = (name: string) =>
    docs.saveManagedSource(other, recipeText(name), sha256Hex(recipeText("other")));
  const unchanged = async () => {
    expect(await headDisk.text()).toBe(recipeText("head"));
    expect(await otherDisk.text()).toBe(recipeText("other"));
  };
  const renameOutputs = async () => {
    await docs.run("data.set", { file: head, path: ["name"], value: "renamed" }, "user:a");
    await docs.run("data.set", { file: other, path: ["name"], value: "head" }, "user:b");
  };
  const saved = async () => {
    expect(docs.state.unsaved).toEqual([]);
    expect(await headDisk.json()).toMatchObject({ name: "renamed" });
    expect(await otherDisk.json()).toMatchObject({ name: "head" });
  };
  return { docs, saveOther, renameOutputs, unchanged, saved };
}

test("managed source rejects collision names taken on disk or in unsaved visual edits", async () => {
  await using root = await temporaryFolder("collision-save-");
  const { docs, saveOther, unchanged } = await openRecipes(root.path);
  for (const name of ["head", "renamed"]) {
    if (name === "renamed") {
      await docs.run("data.set", { file, path: ["name"], value: name }, actor);
    }
    const before = await docs.list();
    await expect(saveOther(name)).rejects.toMatchObject(duplicate);
    await unchanged();
    expect(await docs.list()).toEqual(before);
    expect(docs.session.data.get(file)).toMatchObject({ name });
    expect(docs.session.data.get(other)).toMatchObject({ name: "other" });
  }
});

test("reviewed saves require the rename that frees a collision output on disk", async () => {
  await using root = await temporaryFolder("collision-save-");
  const { docs, renameOutputs, unchanged, saved } = await openRecipes(root.path);
  await renameOutputs();
  const before = await docs.list();
  const reviewed = (files: string[]) =>
    docs.saveReviewed({ type: "save", files, expectedRevision: before.revision });
  await expect(reviewed([other])).rejects.toMatchObject(duplicate);
  await unchanged();
  expect(await docs.list()).toEqual(before);
  expect(docs.session.data.get(file)).toMatchObject({ name: "renamed" });
  expect(docs.session.data.get(other)).toMatchObject({ name: "head" });
  expect((await reviewed([file, other])).unsaved).toEqual([]);
  await saved();
});

for (const mode of ["reviewed", "save all"]) {
  const save = async (docs: ProjectDocuments) => {
    if (mode === "save all") return docs.save();
    const { revision, unsaved } = await docs.list();
    await docs.saveReviewed({ type: "save", files: unsaved, expectedRevision: revision });
  };

  test.each([file, lateHead])(
    `${mode} resolves unchanged scenes across a registry rename in %s`,
    async (head) => {
      await using root = await temporaryFolder("collision-save-");
      const prefabDisk = Bun.file(join(root.path, prefab));
      await Bun.write(prefabDisk, JSON.stringify({ root: "root", entities: { root: {} } }));
      await Bun.write(
        join(root.path, scene),
        JSON.stringify({ entities: { a: { prefab: "head" } } }),
      );
      const { docs, renameOutputs, saved } = await openRecipes(root.path, undefined, head);
      await renameOutputs();
      await docs.run(
        "entity.create",
        { file: prefab, entity: "part", parent: "root", components: {} },
        actor,
      );
      await save(docs);
      expect(await prefabDisk.json()).toMatchObject({ entities: { part: { parent: "root" } } });
      await saved();
    },
  );

  test(`${mode} resolves an active scene draft throughout a registry rename`, async () => {
    await using root = await temporaryFolder("collision-save-");
    const text = JSON.stringify({ entities: {} });
    await Bun.write(join(root.path, scene), text);
    const draft = {
      text: JSON.stringify({ entities: { pending: {} } }),
      baseHash: sha256Hex(text),
      version: 1,
      ownerSessionId: "artist",
    };
    const { docs, renameOutputs, saved } = await openRecipes(
      root.path,
      {
        getLiveSourceBuffers: () => new Map([[scene, draft]]),
      },
      lateHead,
    );
    await renameOutputs();
    await save(docs);
    await saved();
    expect(await Bun.file(join(root.path, scene)).text()).toBe(text);
  });

  test(`${mode} rolls back a registry rename when a draft claims its output after the first write`, async () => {
    await using root = await temporaryFolder("collision-save-");
    const third = "third.collision.json";
    await Bun.write(join(root.path, third), recipeText("third"));
    const draft = {
      text: recipeText("third"),
      baseHash: sha256Hex(recipeText("third")),
      version: 1,
      ownerSessionId: "artist",
    };
    const { docs, renameOutputs, saved, unchanged } = await openRecipes(
      root.path,
      {
        getLiveSourceBuffers() {
          if (
            draft.version === 1 &&
            JSON.parse(readFileSync(join(root.path, other), "utf8")).name === "head"
          ) {
            draft.text = recipeText("renamed");
            draft.version++;
          }
          return new Map([[third, draft]]);
        },
      },
      lateHead,
    );
    await renameOutputs();
    const before = await docs.list();
    await expect(save(docs)).rejects.toMatchObject(duplicate);
    expect(draft.version).toBe(2);
    await unchanged();
    expect(docs.state.unsaved).toEqual(before.unsaved);
    draft.text = recipeText("free");
    draft.version++;
    expect((await docs.list()).contributors).toEqual(before.contributors);
    await save(docs);
    await saved();
  });
}

const activeDraft = (text: string) => ({
  text,
  dirty: true,
  docId: "doc_1",
  ownerSessionId: "editor",
  version: 1,
});

test("save all rolls back a new prefab when its registry update loses a name to a draft", async () => {
  await using root = await temporaryFolder("collision-save-");
  const path = join(root.path, prefab);
  let competing = true;
  const { docs, unchanged } = await openRecipes(
    root.path,
    {
      getLiveManagedBuffers: () =>
        new Map([
          [other, activeDraft(recipeText(competing && existsSync(path) ? "renamed" : "other"))],
        ]),
    },
    lateHead,
  );
  await docs.run(
    "document.write",
    {
      file: prefab,
      document: { root: "root", entities: { root: {} } },
    },
    actor,
  );
  await docs.run("data.set", { file: lateHead, path: ["name"], value: "renamed" }, actor);
  await expect(docs.save()).rejects.toMatchObject(duplicate);
  await unchanged();
  expect(existsSync(path)).toBeFalse();
  expect(docs.state.unsaved).toEqual([prefab, lateHead]);
  competing = false;
  await docs.save();
  expect(docs.state.unsaved).toEqual([]);
  expect(await Bun.file(path).json()).toMatchObject({ root: "root" });
  expect(await Bun.file(join(root.path, lateHead)).json()).toMatchObject({ name: "renamed" });
});

test.each(["source", "save all"])(
  "%s rechecks collision names when a source draft changes before the atomic write",
  async (mode) => {
    await using root = await temporaryFolder("collision-save-");
    let claimed = false;
    const { docs, saveOther, unchanged } = await openRecipes(root.path, {
      getLiveManagedBuffers() {
        const text = recipeText(claimed ? "claimed" : "head");
        claimed = true;
        return new Map([[file, activeDraft(text)]]);
      },
    });
    if (mode === "save all") {
      await docs.run("data.set", { file: other, path: ["name"], value: "claimed" }, actor);
    }
    const before = docs.state;
    await expect(mode === "source" ? saveOther("claimed") : docs.save()).rejects.toMatchObject(
      duplicate,
    );
    await unchanged();
    expect(docs.state).toEqual(before);
    expect(docs.session.data.get(other)).toMatchObject({
      name: mode === "source" ? "other" : "claimed",
    });
    await docs.run("data.set", { file: other, path: ["name"], value: "free" }, actor);
    expect(docs.state.diskProblems).toEqual([]);
  },
);

test("source overlays participate in collision validation for snapshots and saves", async () => {
  await using root = await temporaryFolder("collision-save-");
  const buffer = {
    text: recipeText("other"),
    baseHash: sha256Hex(recipeText("head")),
    ownerSessionId: "author",
    version: 1,
  };
  const { docs, saveOther, unchanged } = await openRecipes(root.path, {
    getLiveSourceBuffers: () => new Map([[file, buffer]]),
  });
  await expect(docs.snapshot()).rejects.toMatchObject(duplicate);
  buffer.text = recipeText("claimed");
  buffer.version++;
  await expect(saveOther("claimed")).rejects.toMatchObject(duplicate);
  await unchanged();
});

test.each(["hull", "trimesh"] as const)(
  "same-name %s refresh updates the accepted geometry through undo and cold reopen",
  async (kind) => {
    const bytes = await Bun.file(
      new URL("../../tests/fixtures/head.voxel", import.meta.url),
    ).bytes();
    const recipe = { kind, name: "head", source: "head.voxel" };
    const original = await bake(file, recipe, bytes);
    const registry = registryFor(original);
    const root = { Transform3D: {}, RigidBody3D: { type: "fixed" } };
    const document = parseDocument(
      JSON.stringify({ root: "root", entities: { root } }),
      prefab,
      registry,
    );
    const shared = parseDocument(
      JSON.stringify({
        entities: {
          instance: { prefab: "head" },
          manual: { ...root, Collider3D: { shape: kind, geometry: "head" } },
          inactive: { ...root, Collider3D: { shape: "box", geometry: "head" } },
        },
      }),
      scene,
      registry,
    );
    const session = new EditSession({
      registry,
      kinds: [collisionKind],
      documents: new Map([
        [prefab, document],
        [scene, shared],
      ]),
      data: new Map([[file, recipe]]),
    });
    const accept = (input: CollisionRecipe, result: Bake) => {
      const plan = planPlacement(file, input, result, session.documents, session.registry, target);
      const child = plan.placement!.children[0]!.id;
      expect(plan.affected.sort()).toEqual(
        [prefab + "#" + child, scene + "#instance/" + child, scene + "#manual"].sort(),
      );
      session.runBatch(plan.commands, actor);
    };
    const current = () => session.data.get(file) as CollisionRecipe;
    accept(recipe, original);
    const transform = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0];
    session.run("data.set", { file, path: ["transform"], value: transform }, actor);
    const candidate = await bake(file, current(), bytes);
    expect(candidate.fingerprint).not.toBe(original.fingerprint);
    expect(session.registry.geometry3D!.fingerprint).toBe(original.fingerprint);
    accept(current(), candidate);
    expect(session.registry.geometry3D!.fingerprint).toBe(candidate.fingerprint);
    verifyPlacement(file, current(), candidate, session.documents.get(prefab)!);
    const saved = collisionKind.normalize(JSON.parse(collisionKind.serialize(current())), file);
    expect(collisionRegistry(registry, saved as CollisionRecipe).geometry3D!.fingerprint).toBe(
      candidate.fingerprint,
    );
    expect(() =>
      collisionKind.normalize(
        { ...saved, placement: { ...current().placement, fingerprint: original.fingerprint } },
        file,
      ),
    ).toThrow(/placement/);
    session.undo(actor);
    expect(session.registry.geometry3D!.fingerprint).toBe(original.fingerprint);
    expect(collisionRegistry(registryFor(candidate), current()).geometry3D!.fingerprint).toBe(
      original.fingerprint,
    );
    session.redo(actor);
    expect(session.registry.geometry3D!.fingerprint).toBe(candidate.fingerprint);
    expect(planPlacement(file, current(), candidate, session.documents, registry).commands).toEqual(
      [],
    );
  },
);

async function decompositionRefresh(destination: typeof target) {
  const bytes = await Bun.file(new URL("../../tests/fixtures/head.voxel", import.meta.url)).bytes();
  const recipe = {
    kind: "decompose",
    requestedParts: 1,
    name: "head",
    source: "head.voxel",
  } as const;
  const first = await bake(file, recipe, bytes);
  const registry = registryFor(first);
  const root = { Transform3D: {}, RigidBody3D: { type: "fixed" } };
  const path = destination.file;
  const base = parseDocument(
    JSON.stringify({ root: path === prefab ? "root" : undefined, entities: { root } }),
    path,
    registry,
  );
  const documents = new Map([[path, base]]);
  const initial = planPlacement(file, recipe, first, documents, registry, destination);
  const accepted = new EditSession({
    registry,
    documents,
    kinds: [collisionKind],
    data: new Map([[file, recipe]]),
  });
  accepted.runBatch(initial.commands, actor);
  const placement = initial.placement!;
  const text = serializeDocument(accepted.documents.get(path)!, path, registry);
  const next = { ...recipe, placement, transform: [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0] };
  const candidate = await bake(file, next, bytes);
  expect(first.parts).toHaveLength(4);
  expect(candidate.parts).toHaveLength(1);
  const remap = { [candidate.parts[0]!.name]: placement.children[0]!.id };
  return { recipe, registry, first, placement, text, next, candidate, remap };
}

test.each([scene, prefab])(
  "asset operations protect the collision source and track the placement in %s",
  async (destination) => {
    await using root = await temporaryFolder("collision-files-");
    const { registry, next, text } = await decompositionRefresh({
      file: destination,
      body: "root",
    });
    const source = "assets/head.voxel";
    const disk = (name: string) => Bun.file(join(root.path, name));
    await Bun.write(disk(file), JSON.stringify({ ...next, source }));
    await Bun.write(disk(destination), text);
    await Bun.write(disk(source), "source");
    const docs = await ProjectDocuments.open(
      { root: root.path, assetsDir: join(root.path, "assets") },
      { registry, dataKinds: [collisionKind] },
      () => undefined,
    );
    await expect(
      docs.run("asset.delete", { file: source, to: ".takten/files/d1/head.voxel" }, actor),
    ).rejects.toMatchObject({
      issues: [expect.objectContaining({ file, path: "/source" })],
    });
    await docs.run("asset.rename", { from: source, to: "assets/skull.voxel" }, actor);
    const moved = "models/" + destination;
    await docs.run("asset.rename", { from: destination, to: moved }, actor);
    const check = async (name: string, path: string) => {
      const expected = { source: name, placement: { file: path } };
      expect(docs.session.data.get(file)).toMatchObject(expected);
      expect(await disk(file).json()).toMatchObject(expected);
      expect(await disk(name).text()).toBe("source");
      expect(await disk(path).exists()).toBe(true);
    };
    await check("assets/skull.voxel", moved);
    await docs.undo(actor);
    await docs.undo(actor);
    await check(source, destination);
  },
);

test("save all rechecks a same-name hull refresh after external child removal", async () => {
  await using root = await temporaryFolder("collision-save-");
  const disk = (path: string) => Bun.file(join(root.path, path));
  const bytes = await Bun.file(new URL("../../tests/fixtures/head.voxel", import.meta.url)).bytes();
  const recipe = { kind: "hull", name: "head", source: "head.voxel" } as const;
  const first = await bake(file, recipe, bytes);
  const body = { Transform3D: {}, RigidBody3D: { type: "fixed" } };
  const empty = JSON.stringify({ root: "root", entities: { root: body } });
  await Bun.write(disk(prefab), empty);
  await Bun.write(disk(file), JSON.stringify(recipe));
  let draft: string | undefined;
  const docs = await ProjectDocuments.open(
    { root: root.path, assetsDir: join(root.path, "assets") },
    { registry: registryFor(first), dataKinds: [collisionKind] },
    () => undefined,
    {
      getLiveManagedBuffers() {
        if (draft === undefined) return new Map();
        const buffers = new Map([[prefab, activeDraft(draft)]]);
        draft = empty;
        return buffers;
      },
    },
  );
  const current = () => docs.session.data.get(file) as CollisionRecipe;
  const accept = async (result: Bake) => {
    const { documents, registry } = docs.session;
    const { commands } = planPlacement(file, current(), result, documents, registry, target);
    const { revision } = await docs.list();
    await docs.edit(
      { type: "edit", label: "Accept hull", expectedRevision: revision, commands },
      actor,
    );
  };
  await accept(first);
  await docs.save();
  const saved = await disk(file).text();
  const original = await disk(prefab).json();
  const child = current().placement!.children[0]!.id;
  const transform = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0];
  await docs.run("data.set", { file, path: ["transform"], value: transform }, actor);
  const next = await bake(file, current(), bytes);
  await accept(next);
  expect(docs.state.unsaved).toEqual([file]);
  await Bun.write(disk(prefab), empty);
  await expect(docs.save()).rejects.toThrow(child);
  expect(await disk(file).text()).toBe(saved);
  expect(await disk(prefab).text()).toBe(empty);
  expect(docs.state.unsaved).toEqual([file]);
  original.entities[child].Collider3D.friction = 0.77;
  original.entities[child].Transform3D = { x: 2 };
  draft = JSON.stringify(original);
  await Bun.write(disk(prefab), draft);
  await expect(docs.save()).rejects.toThrow(/unsaved source buffers/);
  expect(await disk(file).text()).toBe(saved);
  draft = undefined;
  await docs.save();
  expect((await disk(file).json()).placement.fingerprint).toBe(next.fingerprint);
  expect(await disk(prefab).json()).toEqual(original);
});

test("partial repairs allow recipe edits but reject new placement conflicts in a prefab-only save", async () => {
  await using root = await temporaryFolder("collision-save-");
  const { registry, next, text, placement } = await decompositionRefresh(target);
  const path = Bun.file(join(root.path, prefab));
  const recipeDisk = Bun.file(join(root.path, file));
  const missing = placement.children[0]!.id;
  const repair = placement.children[1]!.id;
  const intact = placement.children[2]!.id;
  const damaged = JSON.parse(text);
  const restored = damaged.entities[repair];
  delete damaged.entities[missing];
  delete damaged.entities[repair];
  await Bun.write(path, JSON.stringify(damaged));
  await Bun.write(recipeDisk, JSON.stringify(next));
  const docs = await ProjectDocuments.open(
    { root: root.path, assetsDir: join(root.path, "assets") },
    { registry, dataKinds: [collisionKind] },
    () => undefined,
  );
  await docs.run("data.set", { file, path: ["requestedParts"], value: 2 }, actor);
  await docs.save();
  expect((await recipeDisk.json()).requestedParts).toBe(2);
  damaged.entities[repair] = restored;
  await docs.run("document.write", { file: prefab, document: damaged }, actor);
  await docs.save();
  const saved = await path.text();
  expect(JSON.parse(saved).entities[repair]).toEqual(restored);
  await docs.run(
    "component.set",
    {
      file: prefab,
      entity: intact,
      component: "Collider3D",
      fields: { geometry: restored.Collider3D.geometry },
    },
    actor,
  );
  await expect(docs.save()).rejects.toMatchObject({
    issues: [expect.objectContaining({ file: prefab, path: `/entities/${intact}` })],
  });
  expect(await path.text()).toBe(saved);
});

test("save all refuses a new instance override for a hull removed by an unsaved refresh", async () => {
  await using root = await temporaryFolder("collision-instance-");
  const { registry, next, text, candidate, remap } = await decompositionRefresh(target);
  const disk = (name: string) => Bun.file(join(root.path, name));
  await Bun.write(disk(file), JSON.stringify(next));
  await Bun.write(disk(prefab), text);
  await Bun.write(disk(scene), JSON.stringify({ entities: { a: { prefab: "head" } } }));
  const docs = await ProjectDocuments.open(
    { root: root.path, assetsDir: join(root.path, "assets") },
    { registry, dataKinds: [collisionKind] },
    () => undefined,
  );
  const { commands } = planPlacement(
    file,
    next,
    candidate,
    docs.session.documents,
    docs.session.registry,
    undefined,
    remap,
  );
  await docs.edit(
    {
      type: "edit",
      label: "Refresh hulls",
      expectedRevision: (await docs.list()).revision,
      commands,
    },
    actor,
  );
  const child = next.placement.children[1]!.id;
  const overrides = { [child]: { Collider3D: { friction: 0.77 } } };
  const instance = JSON.stringify({ entities: { a: { prefab: "head", overrides } } });
  await Bun.write(disk(scene), instance);
  await expect(docs.save()).rejects.toThrow(/main\.scene/);
  expect(await disk(scene).text()).toBe(instance);
  expect(await disk(prefab).text()).toBe(text);
  expect(await disk(file).json()).toEqual(next);
  await Bun.write(disk(scene), JSON.stringify({ entities: { a: { prefab: "head" } } }));
  await docs.save();
  expect((await disk(file).json()).placement.children).toHaveLength(1);
});

async function openRefresh(root: string, otherScene?: string) {
  const { registry, text, next, candidate, remap } = await decompositionRefresh({
    file: scene,
    body: "root",
  });
  const disk = (path: string) => Bun.file(join(root, path));
  await Bun.write(disk(file), JSON.stringify(next));
  await Bun.write(disk(scene), text);
  if (otherScene) await Bun.write(disk(otherScene), text);
  const open = () =>
    ProjectDocuments.open(
      { root, assetsDir: join(root, "assets") },
      { registry, dataKinds: [collisionKind] },
      () => undefined,
    );
  const docs = await open();
  if (otherScene) await docs.run("entity.delete", { file: otherScene, entity: "root" }, actor);
  const { commands } = planPlacement(
    file,
    next,
    candidate,
    docs.session.documents,
    docs.session.registry,
    undefined,
    remap,
  );
  const { revision } = await docs.list();
  await docs.edit(
    { type: "edit", label: "Refresh hulls", expectedRevision: revision, commands },
    actor,
  );
  const paths = otherScene ? [file, scene, otherScene] : [file, scene];
  const contents = () => Promise.all(paths.map((path) => disk(path).text()));
  const checkSaved = async () => {
    expect(docs.state.unsaved).toEqual([]);
    expect(docs.state.conflicts).toEqual([]);
    const { session } = await open();
    const main = session.resolve(scene);
    expect(main.diagnostics).toEqual([]);
    expect(main.entities.size).toBe(2);
    verifyPlacement(
      file,
      session.data.get(file) as CollisionRecipe,
      candidate,
      session.documents.get(scene)!,
    );
    if (otherScene) expect((await disk(otherScene).json()).entities).toEqual({});
  };
  return { docs, disk, contents, checkSaved, removed: next.placement.children[1]!.id };
}

test("reviewed hull refresh requires the separate edit removing old hulls from another scene", async () => {
  await using root = await temporaryFolder("collision-save-");
  const otherScene = "other.scene";
  const { docs, contents, checkSaved } = await openRefresh(root.path, otherScene);
  const before = await docs.list();
  const original = await contents();
  const save = (files: readonly string[]) =>
    docs.saveReviewed({ type: "save", files, expectedRevision: before.revision });
  await expect(save([file, scene])).rejects.toMatchObject({
    issues: expect.arrayContaining([
      expect.objectContaining({
        file: otherScene,
        message: expect.stringContaining("Collider3D.geometry"),
      }),
    ]),
  });
  expect(await contents()).toEqual(original);
  expect(await docs.list()).toEqual(before);
  await save(before.unsaved);
  await checkSaved();
});

test.each([scene, file])(
  "save all keeps the hull refresh together when %s conflicts",
  async (path) => {
    await using root = await temporaryFolder("collision-save-");
    const { docs, disk, contents, removed, checkSaved } = await openRefresh(root.path);
    const external = await disk(path).json();
    if (path === scene) external.entities[removed].Collider3D.friction = 0.77;
    else external.placement.children.reverse();
    await Bun.write(disk(path), JSON.stringify(external));

    const originals = await contents();
    await expect(docs.save()).rejects.toThrow(`changed on disk too: ${path}`);
    expect(await contents()).toEqual(originals);
    expect(docs.state.unsaved).toEqual([file, scene]);
    expect(docs.state.conflicts).toMatchObject([{ file: path }]);
    await docs.resolveConflict(path, "editor", docs.state.conflicts[0]!.version, actor);
    await docs.save();
    await checkSaved();
  },
);

test("decomposition refresh accepts explicit remaps in a cold or open project and undoes both files", async () => {
  const { recipe, registry, first, placement, text, next, candidate, remap } =
    await decompositionRefresh(target);
  const sample = { kind: "hull" as const, vertices: first.parts[0]!.vertices };
  const mixed = new ComponentRegistry({ names: { physics3d: ["world"] } }).use(
    transforms,
    physics3dAuthoring(
      geometryCatalog3D([
        { ...sample, name: "head-0000000000000000" },
        { ...sample, name: "neighbor", recipe: "neighbor" },
        { ...sample, name: "retired", recipe: recipe.name },
      ]),
    ),
  );
  expect(collisionRegistry(mixed, { ...recipe, placement }).geometry3D?.names).toEqual([
    "head-0000000000000000",
    ...registry.geometry3D!.names,
    "neighbor",
  ]);
  const edited = placement.children[0]!.id;
  const instance = JSON.stringify({
    entities: {
      a: { prefab: "head", overrides: { [edited]: { Collider3D: { friction: 0.77 } } } },
      b: { prefab: "head" },
    },
  });
  const published = registryFor(candidate);
  const invalid = {
    ...next,
    placement: {
      ...placement,
      children: placement.children.map((child, i) =>
        i ? child : { ...child, geometry: { ...child.geometry, vertices: [0, 0, 0] } },
      ),
    },
  };
  expect(() => collisionKind.normalize(invalid, file)).toThrow(/placement/);
  for (const active of [registry, published]) {
    const documents = new Map([
      [prefab, parseDocument(text, prefab, active)],
      [scene, parseDocument(instance, scene, active)],
    ]);
    const session = new EditSession({
      registry: active,
      documents,
      kinds: [collisionKind],
      data: new Map([[file, next]]),
    });
    expect(() => planPlacement(file, next, candidate, documents, active)).toThrow(/CONFLICT/);
    expect(session.history).toHaveLength(0);
    const extra = parseDocument(
      JSON.stringify({
        entities: {
          other: {
            RigidBody3D: { type: "fixed" },
            Transform3D: {},
            Collider3D: { shape: "hull", geometry: first.parts[0]!.name },
          },
        },
      }),
      "other.scene",
      active,
    );
    expect(() =>
      planPlacement(
        file,
        next,
        candidate,
        new Map(documents).set("other.scene", extra),
        active,
        target,
        remap,
      ),
    ).toThrow(/CONFLICT.*other.scene/);
    const plan = planPlacement(file, next, candidate, documents, active, target, remap);
    expect(plan.affected).toContain("main.scene#a/" + edited);
    session.runBatch(plan.commands, actor);
    const check = (part: Bake["parts"][number]) => {
      const current = session.registry;
      const compiled = compileScene(scene, {
        registry: current,
        documents: session.documents,
        resolveAsset: () => 0,
      });
      expect(compiled.diagnostics).toEqual([]);
      const shape = current.geometry3D!.shapes!.find((s) => s.name === part.name);
      expect(shape?.kind === "hull" && Array.from(shape.vertices)).toEqual(part.vertices);
      const resolved = session.resolve(scene);
      expect(resolved.diagnostics).toEqual([]);
      expect(resolved.entities.get("a/" + edited)?.components.Collider3D).toMatchObject({
        friction: 0.77,
        geometry: part.name,
      });
      expect(resolved.entities.get("b/" + edited)?.components.Collider3D?.geometry).toBe(part.name);
    };
    check(candidate.parts[0]!);
    const assertCurrent = () => {
      expect(session.registry.geometry3D?.names).toEqual([candidate.parts[0]!.name]);
      expect(() =>
        session.run(
          "component.set",
          {
            file: prefab,
            entity: edited,
            component: "Collider3D",
            fields: { geometry: first.parts[0]!.name },
          },
          actor,
        ),
      ).toThrow(/geometry/);
    };
    assertCurrent();
    expect(() => session.run("document.write", { file, document: null }, actor)).toThrow(
      /geometry/,
    );
    expect(session.history).toHaveLength(1);
    session.undo(actor);
    check(first.parts[0]!);
    expect(session.registry.geometry3D?.names).toEqual(registry.geometry3D!.names);
    expect(session.data.get(file)).toEqual(next);
    expect(serializeDocument(session.documents.get(prefab)!, prefab, active)).toBe(text);
    session.redo(actor);
    assertCurrent();
    check(candidate.parts[0]!);
    const updated = session.data.get(file) as CollisionRecipe;
    verifyPlacement(file, updated, candidate, session.documents.get(prefab)!);
    expect(planPlacement(file, updated, candidate, session.documents, active).commands).toEqual([]);
    expect(() =>
      buildScene(scene, { documents: session.documents, registry: published }),
    ).not.toThrow();
    expect(() => buildScene(scene, { documents: session.documents, registry })).toThrow();
  }
});
test("collision tools refresh a live and cold voxel project and publish only the accepted hulls", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const root = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(join(tmpdir(), "collision-placement-"))),
          (dir) => Effect.promise(() => rm(dir, { recursive: true, force: true })),
        );
        const path = (name: string) => join(root, name);
        const initial = {
          kind: "decompose",
          requestedParts: 1,
          name: "head",
          source: "head.voxel",
        };
        yield* Effect.promise(async () => {
          await Bun.write(
            path("takten.json"),
            JSON.stringify({
              name: "head",
              startScene: scene,
              plugins: [{ use: "@takten/media/collision" }],
            }),
          );
          await Bun.write(path("src/main.ts"), "export const inputs = [];");
          await Bun.write(
            path("src/authoring.ts"),
            `
        import { baked } from "@project/collision";
        import { ComponentRegistry } from "@takten/scene";
        import { authoring } from "@takten/transform/authoring";
        import { physics3dAuthoring } from "@takten/physics3d/authoring";
        import { geometryCatalog3D } from "@takten/physics3d";
        export const registry=new ComponentRegistry({names:{physics3d:["world"]}}).use(authoring,physics3dAuthoring(geometryCatalog3D(baked)));
      `,
          );
          await Bun.write(
            path(scene),
            JSON.stringify({ entities: { a: { prefab: "head" }, b: { prefab: "head" } } }),
          );
          await Bun.write(
            path(prefab),
            JSON.stringify({
              root: "root",
              entities: { root: { Transform3D: {}, RigidBody3D: { type: "fixed" } } },
            }),
          );
          await Bun.write(path(file), JSON.stringify(initial));
          await Bun.write(
            path(initial.source),
            Bun.file(new URL("../../tests/fixtures/head.voxel", import.meta.url)),
          );
        });
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const build = yield* host.service(BuildServiceKey);
        const run = (action: string, input: object = {}) =>
          runModelTool(
            host,
            modelTools.find((t) => t.name === "collision." + action)!,
            { file, ...input },
          ).pipe(Effect.map((report) => report.result));
        const accept = Effect.fn(function* (input: object) {
          const review = yield* run("preview", input);
          expect(review.issues).toEqual([]);
          return yield* run("accept", {
            ...input,
            expectedRevision: review.revision,
            expectedCandidateHash: review.candidateHash,
          });
        });
        yield* accept({ destination: target });
        const before = yield* build.generate();
        expect(before.geometry3D?.names).toHaveLength(4);
        const previous = yield* Effect.promise(
          () => Bun.file(path(file)).json() as Promise<CollisionRecipe>,
        );
        const child = previous.placement!.children[0]!.id;
        const authoring = yield* Effect.promise(() => loadAuthoring(project));
        yield* Effect.promise(async () => {
          await Bun.write(
            path(scene),
            JSON.stringify({
              entities: {
                a: { prefab: "head", overrides: { [child]: { Collider3D: { friction: 0.77 } } } },
                b: { prefab: "head" },
              },
            }),
          );
          await Bun.write(
            path(file),
            JSON.stringify({ ...previous, transform: [1, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0] }),
          );
        });
        const refresh = Effect.fn(function* () {
          const report = yield* run("inspect");
          expect(report.issues).toEqual([expect.stringContaining("CONFLICT")]);
          const [{ name }] = report.items as [{ name: string }];
          yield* accept({ remap: { [name]: child } });
          return name;
        });
        const name = yield* Effect.scoped(
          Effect.gen(function* () {
            const live = yield* Effect.acquireRelease(
              serveSession(host, { authoring, port: 0 }),
              (live) => Effect.orDie(live.stop()),
            );
            const name = yield* refresh();
            const session = live.documents.session;
            expect(session.registry.geometry3D?.names).toEqual([name]);
            expect(
              session.resolve(scene).entities.get("a/" + child)?.components.Collider3D,
            ).toMatchObject({ friction: 0.77, geometry: name });
            const change = async (
              type: "preview" | "edit",
              name: string,
              input: (typeof commandCall.Type)["input"],
            ) => {
              const { revision } = await live.documents.snapshot();
              return live.documents.edit(
                { type, label: name, expectedRevision: revision, commands: [{ name, input }] },
                actor,
              );
            };
            yield* Effect.promise(async () => {
              await expect(
                change("edit", "data.set", { file, path: ["name"], value: "revised" }),
              ).rejects.toThrow(/name/);
              await change("edit", "document.write", {
                file: other,
                document: { ...initial, name: "other" },
              });
              for (const type of ["preview", "edit"] as const) {
                await expect(
                  change(type, "data.set", {
                    file: other,
                    path: ["name"],
                    value: initial.name,
                  }),
                ).rejects.toThrow(/duplicate collision output/);
              }
            });
            expect(session.registry.geometry3D?.names).toEqual([name]);
            expect(session.history).toHaveLength(2);
            expect(session.data.get(other)).toMatchObject({ name: "other" });
            yield* Effect.promise(() => live.documents.undo(session.history[0]!.source));
            expect(session.registry.geometry3D?.names).toEqual(before.geometry3D!.names);
            expect(session.data.get(file)).toMatchObject({ placement: previous.placement });
            expect(session.resolve(scene).diagnostics).toEqual([]);
            return name;
          }),
        );
        yield* Effect.promise(() => rm(path(".takten/collision.ts")));
        expect(yield* refresh()).toBe(name);
        const published = yield* build.generate();
        expect(published.geometry3D?.names).toEqual([name]);
        expect(published.geometry3D?.fingerprint).not.toBe(before.geometry3D?.fingerprint);
        expect((yield* run("preview")).changes).toBe(0);
      }),
    ),
  );
}, 15000);
