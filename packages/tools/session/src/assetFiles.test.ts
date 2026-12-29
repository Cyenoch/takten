import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { defineComponent, u32 } from "@takten/ecs";
import { loadAuthoring } from "@takten/build";
import { loadProject } from "@takten/tools-host";
import type { DataKind, DataObject } from "@takten/commands";
import { ComponentRegistry } from "@takten/scene";

import { ProjectDocuments } from "./documents";
import { ProjectFiles } from "./files";
import { SessionHub } from "./hub";
import type { ServerMessage, SessionError, SessionRequest, SessionStatus } from "./protocol";

const ROOM = "scenes/room.scene";
const SLIME = "assets/slime.png";
const TORCH = "assets/torch.png";
const registry = new ComponentRegistry()
  .register(defineComponent("Look", { texture: u32(0) }), {
    fields: { texture: { asset: "texture", inSteps: false } },
  })
  .register(defineComponent("Label", { font: u32(0) }), {
    fields: { font: { asset: "font", inSteps: false } },
  });

/** Like an animation: how long the one named by the key blends into this one. */
const clipKind: DataKind = {
  suffix: ".clip.json",
  normalize: (raw) => raw as DataObject,
  serialize: (data) => `${JSON.stringify(data, null, 2)}\n`,
  assets(data) {
    const { icon = "", from = {} } = data as { icon?: string; from?: object };
    const keys = Object.keys(from).map(
      (asset) => ({ path: ["from", asset], asset, key: true }) as const,
    );
    return [{ path: ["icon"], asset: icon }, ...keys];
  },
};
const authoring = { registry, dataKinds: [clipKind] };

let root: string;
let documents: ProjectDocuments;
let hub: SessionHub;
let send: (request: SessionRequest) => Promise<SessionError | null>;

const at = (file: string) => join(root, file);
const read = (file: string) => (existsSync(at(file)) ? readFileSync(at(file), "utf8") : null);

/** What is in every file. */
const all = () =>
  Object.fromEntries(
    readdirSync(root, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
      .map((file) => [file, read(file)]),
  );

/** Without a socket: a request is handled before `send` returns, unless it has to wait. */
function connect(): typeof send {
  let id = 0;
  const replies = new Map<number, SessionError | null>();
  const client = hub.connect(
    (message: ServerMessage) => {
      if (message.type === "reply") replies.set(message.id, message.error);
    },
    { kind: "user", id: null },
  );
  return async (request) => {
    const mine = ++id;
    await client.receive(JSON.stringify({ id: mine, request }));
    return replies.get(mine) ?? null;
  };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "engine-asset-files-"));
  const scene = { entities: { thing: { Look: { texture: "slime.png" } } } };
  await Bun.write(at(ROOM), `${JSON.stringify(scene, null, 2)}\n`);
  await Bun.write(at(SLIME), "a slime");
  await Bun.write(at("assets/foes/bat.png"), "a bat");
  await Bun.write(at("assets/foes/rat.png"), "a rat");
  await Bun.write(at(".takten/files/up1/torch.png"), "a torch");
  const project = { root, assetsDir: at("assets") };
  documents = await ProjectDocuments.open(project, authoring, () => undefined);
  hub = new SessionHub(documents, (error) => {
    // `save` in these tests fails on purpose.
    if (!String(error).includes("read-only")) throw error;
  });
  send = connect();
});

afterEach(async () => {
  hub.dispose();
  await rm(root, { recursive: true, force: true });
});

const add: SessionRequest = {
  type: "run",
  name: "asset.add",
  input: { files: [{ from: ".takten/files/up1/torch.png", to: TORCH }] },
};
const show = (texture: string): SessionRequest => ({
  type: "run",
  name: "component.set",
  input: { file: ROOM, entity: "thing", component: "Look", fields: { texture } },
});
const deleteSlime: SessionRequest = {
  type: "run",
  name: "asset.delete",
  input: { file: SLIME, to: ".takten/files/d1/slime.png" },
};

/** Until `action` is done, the scene cannot be written. */
async function whileReadOnly(action: () => Promise<void>, file = ROOM): Promise<void> {
  await chmod(at(file), 0o444);
  try {
    await action();
  } finally {
    await chmod(at(file), 0o644);
  }
}

test("an upload that somebody has painted over stays, and giving up the step leads to the one before", async () => {
  await send(show(""));
  await send(add);
  writeFileSync(at(TORCH), "painted over");
  const error = await send({ type: "undo" });
  expect(error).toMatchObject({ code: "FILE_CHANGED", issues: [{ file: TORCH }] });
  expect(read(TORCH)).toBe("painted over");

  expect(await send({ type: "discardUndo" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.state.unsaved).toEqual([]);
  expect(read(TORCH)).toBe("painted over");
});

test("a save that fails right after an upload loses neither the file nor the steps", async () => {
  await send(add);
  await send(show("torch.png"));
  await whileReadOnly(async () => {
    expect((await send({ type: "save" }))?.message).toContain("read-only");
  });
  expect(read(TORCH)).toBe("a torch");
  expect(read(ROOM)).toContain("slime.png");
  expect(documents.state).toMatchObject({
    unsaved: [ROOM],
    conflicts: [],
    diskProblems: [{ file: ROOM, reason: "unwritten" }],
  });

  for (const type of ["undo", "undo"] as const) expect(await send({ type })).toBeNull();
  expect([read(TORCH), documents.state.unsaved]).toEqual([null, []]);
  for (const step of [{ type: "redo" }, { type: "redo" }, { type: "save" }] as const)
    expect(await send(step)).toBeNull();
  expect(read(TORCH)).toBe("a torch");
  expect(read(ROOM)).toContain("torch.png");
});

test("a file that only the scene on disk names is deleted after a save, not before", async () => {
  await send(show(""));
  const error = await send(deleteSlime);
  expect(error).toMatchObject({ code: "UNSAVED_FILE", issues: [{ file: ROOM }] });
  expect(read(SLIME)).toBe("a slime");
  await send({ type: "save" });
  expect(await send(deleteSlime)).toBeNull();
  expect(read(SLIME)).toBeNull();
});

test("undoing an upload is refused until the scene on disk does not name the file any more", async () => {
  await send(add);
  await send(show("torch.png"));
  await send({ type: "save" });
  await send({ type: "undo" });
  const error = await send({ type: "undo" });
  expect(error).toMatchObject({ code: "UNSAVED_FILE", issues: [{ file: ROOM }] });
  expect(read(TORCH)).toBe("a torch");
  await send({ type: "save" });
  expect(await send({ type: "undo" })).toBeNull();
  expect([read(TORCH), documents.state.unsaved]).toEqual([null, []]);
});

test("deleting a file waits for the save under way, and is refused if that fails", async () => {
  const other = connect();
  await send(show(""));
  await whileReadOnly(async () => {
    const saving = send({ type: "save" });
    // It has begun by now, and has not written the scene.
    for (let i = 0; i < 5; i++) await Promise.resolve();
    const deleting = other(deleteSlime);
    expect((await saving)?.message).toContain("read-only");
    expect((await deleting)?.code).toBe("UNSAVED_FILE");
  });
  expect(read(SLIME)).toBe("a slime");
});

const rename = (from: string, to: string): SessionRequest => ({
  type: "run",
  name: "asset.rename",
  input: { from, to },
});

/** Somebody else writes `file` right after it was found to be free. */
async function appearing(file: string, action: () => Promise<void>): Promise<void> {
  const { isOther } = ProjectFiles.prototype;
  const spy = spyOn(ProjectFiles.prototype, "isOther").mockImplementation(function (
    this: ProjectFiles,
    from,
    to,
  ) {
    const isTaken = isOther.call(this, from, to);
    if (to === file && !isTaken) {
      mkdirSync(dirname(at(file)), { recursive: true });
      writeFileSync(at(file), "somebody else's");
    }
    return isTaken;
  });
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
}

const deleted: readonly SessionRequest[] = [show(""), { type: "save" }, deleteSlime];
const cases: readonly {
  readonly what: string;
  readonly before?: readonly SessionRequest[];
  readonly request: SessionRequest;
  readonly to: string;
}[] = [
  { what: "adding", request: add, to: TORCH },
  { what: "undoing a delete", before: deleted, request: { type: "undo" }, to: SLIME },
  {
    what: "renaming a file",
    request: rename(SLIME, "assets/blob.png"),
    to: "assets/blob.png",
  },
  {
    what: "renaming a folder",
    request: rename("assets/foes", "assets/beasts"),
    // The other file has moved by then, and goes back.
    to: "assets/beasts/rat.png",
  },
];
for (const { what, before = [], request, to } of cases) {
  test(`${what} does not replace a file that appears between the check and the move`, async () => {
    for (const step of before) expect(await send(step)).toBeNull();
    const [files, steps] = [all(), documents.session.history.length];
    await appearing(to, async () => {
      const error = await send(request);
      expect(error).toMatchObject({ code: "TARGET_EXISTS", issues: [{ file: to }] });
    });
    expect(all()).toEqual({ ...files, [to]: "somebody else's" });
    expect(documents.session.history).toHaveLength(steps);
  });
}

test("undoing an upload names it if there is a folder in its place", async () => {
  await send(add);
  rmSync(at(TORCH));
  mkdirSync(at(TORCH));
  writeFileSync(at(`${TORCH}/inside.png`), "inside");
  const error = await send({ type: "undo" });
  expect(error).toMatchObject({ code: "NOT_FOUND", issues: [{ file: TORCH }] });
  expect(read(`${TORCH}/inside.png`)).toBe("inside");
});

test("undoing an upload names it if there is a folder in its place that may not be read", async () => {
  await send(add);
  rmSync(at(TORCH));
  mkdirSync(at(TORCH), { mode: 0 });
  try {
    const error = await send({ type: "undo" });
    expect(error).toMatchObject({ code: "NOT_ALLOWED", issues: [{ file: TORCH }] });
  } finally {
    chmodSync(at(TORCH), 0o755);
  }
});

test("undoing a delete leaves a folder that is in the place of the file", async () => {
  for (const step of deleted) await send(step);
  // Empty, because a rename could replace it.
  mkdirSync(at(SLIME));
  const error = await send({ type: "undo" });
  expect(error).toMatchObject({ code: "TARGET_EXISTS", issues: [{ file: SLIME }] });
  expect(read(".takten/files/d1/slime.png")).toBe("a slime");
});

/** How the documents look on disk, with what they name. */
const scene = (named: object) => `${JSON.stringify({ entities: named }, null, 2)}\n`;
const FOES = "assets/foes";
const BEASTS = "assets/beasts";
const HALL = "scenes/hall.scene";
const CAVE = "scenes/cave.scene";
const look = (texture: string) => ({ Look: { texture } });
const prefab = `${JSON.stringify({ entities: { body: {} }, root: "body" }, null, 2)}\n`;
const CLIP = "assets/run.clip.json";
const clip = (content: object) => `${JSON.stringify(content, null, 2)}\n`;
const setBlend = (asset: string, value?: number): SessionRequest => ({
  type: "run",
  name: "data.set",
  input: { file: CLIP, path: ["from", asset], ...(value !== undefined && { value }) },
});
const BLOB = "assets/blob.png";

test("draft notifications expose only registered asset references and survive incomplete input", async () => {
  await Bun.write(at(CLIP), clip({ icon: "slime.png" }));
  let text = clip({ icon: "blob.png", from: { [root]: 0, "missing.png": 1 } });
  let version = 2;
  const docs = await ProjectDocuments.open(
    { root, assetsDir: at("assets") },
    authoring,
    () => undefined,
    {
      getLiveManagedBuffers: () =>
        new Map([[CLIP, { text, dirty: true, version, ownerSessionId: "writer", docId: "doc_1" }]]),
    },
  );
  await docs.acquireSourceEdit(CLIP, "writer", 2);
  const live = new SessionHub(
    docs,
    (error) => {
      throw error;
    },
    ["slime.png", "blob.png"],
  );
  const statuses: SessionStatus[] = [];
  const observer = live.connect(
    (event) => {
      if (event.type === "hello" || event.type === "status") statuses.push(event.status);
    },
    { kind: "user", id: null },
  );
  try {
    expect(statuses[0]?.sourceDraftAssets).toEqual({ [CLIP]: ["blob.png"] });
    expect(JSON.stringify(statuses[0])).not.toContain(root);
    text = "{";
    docs.advanceSourceEditVersion(CLIP, "writer", ++version);
    live.broadcastStatus();
    expect(statuses.at(-1)?.sourceDraftAssets).toBeUndefined();
    expect(statuses.at(-1)?.sourceDrafts?.[CLIP]).toBeDefined();
  } finally {
    observer.close();
    live.dispose();
  }
});

async function openWith(
  files: Readonly<Record<string, string>>,
  formats: readonly DataKind[] = authoring.dataKinds,
): Promise<void> {
  for (const [file, text] of Object.entries(files)) await Bun.write(at(file), text);
  hub.dispose();
  const project = { root, assetsDir: at("assets") };
  documents = await ProjectDocuments.open(
    project,
    { registry, dataKinds: formats },
    () => undefined,
  );
  hub = new SessionHub(documents, (error) => {
    if (!String(error).includes("read-only")) throw error;
  });
  send = connect();
}

test("a VFX folder rename follows file sources and undo preserves recipe identities", async () => {
  await Bun.write(at("takten.json"), '{"name":"vfx"}');
  await Bun.write(at("src/main.ts"), "export const inputs = [];");
  await Bun.write(
    at("src/authoring.ts"),
    `
    import { ComponentRegistry } from "@takten/scene";
    import { animationKinds } from "@takten/animation/authoring";
    export const registry = new ComponentRegistry();
    import { particleKind } from "@takten/particles/authoring";
    export const particleEffects = { "fx/dust": { max: 1, lifetime: 1 } };
    export const dataKinds = [...animationKinds({ registry, events: [] }), particleKind];
  `,
  );
  const { dataKinds } = await loadAuthoring(await loadProject(root));
  const layer = (id: string, source: DataObject) => ({ id, source, start: 0, duration: 1 });
  const planar = "assets/landing.vfx.json";
  const spatial = "assets/bloom.vfx.json";
  const documentsAt = (folder: string): Record<string, DataObject> => ({
    [`assets/${folder}/heat.vfxlib.json`]: {
      formatVersion: 1,
      definitions: {
        glow: {
          kind: "material",
          nodes: {
            age: { op: "constant", value: 0.5 },
            tint: {
              op: "curve",
              curve: folder + "/heat.curve.json",
              at: { node: "age", port: "value" },
            },
          },
          output: { node: "tint", port: "value" },
        },
      },
    },
    [`assets/${folder}/chips.particle.json`]: {
      max: 1,
      lifetime: 1,
      onDeath: { effect: "fx/dust", count: 1 },
    },
    [planar]: {
      formatVersion: 2,
      space: "planar",
      definitions: { spark: { kind: "emitter", capacity: 1, lifetime: 1 } },
      layers: [
        layer("dust", { recipe: "fx/dust" }),
        {
          ...layer("sparks", { program: { id: "spark" }, output: { size: 8, color: 0xffffff } }),
          material: { library: folder + "/heat.vfxlib.json", id: "glow" },
        },
        layer("chips", { particle: folder + "/chips.particle.json" }),
      ],
    },
    [spatial]: {
      formatVersion: 2,
      space: "spatial",
      definitions: { spark: { kind: "emitter", capacity: 1, lifetime: 1 } },
      layers: [
        layer("petal", {
          model: folder + "/petal.glb",
          slot: "leaf",
          texture: folder + "/leaf.png",
        }),
        layer("halo", { plane: folder + "/leaf.png" }),
        {
          ...layer("sparks", { program: { id: "spark" }, output: { size: 0.1, color: 0xffffff } }),
          material: { library: folder + "/heat.vfxlib.json", id: "glow" },
        },
        layer("light", { billboard: folder + "/leaf.png" }),
      ],
    },
  });
  await openWith(
    {
      "assets/fx/petal.glb": "",
      "assets/fx/heat.curve.json": '[{"t":0,"v":1}]',
      "assets/fx/leaf.png": "",
      ...Object.fromEntries(
        Object.entries(documentsAt("fx")).map(([file, data]) => [file, JSON.stringify(data)]),
      ),
    },
    dataKinds,
  );
  const verify = (folder: string) => {
    for (const [file, expected] of Object.entries(documentsAt(folder))) {
      expect(documents.session.data.get(file)).toEqual(expected);
      expect(JSON.parse(read(file)!)).toEqual(expected);
    }
  };
  expect(await send(rename("assets/fx", "assets/moved"))).toBeNull();
  verify("moved");
  expect(await send({ type: "undo" })).toBeNull();
  verify("fx");
  expect(await send({ type: "redo" })).toBeNull();
  verify("moved");
});

test("undoing and redoing the rename of a folder changes nothing about files that did not move with it", async () => {
  await openWith({
    "assets/beasts/owl.png": "an owl",
    "prefabs/foes/bat.prefab": prefab,
    "prefabs/beasts/owl.prefab": prefab,
    [HALL]: scene({ owl: { prefab: "prefabs/beasts/owl" }, picture: look("beasts/owl.png") }),
    [CAVE]: scene({ bat: { prefab: "prefabs/foes/bat" }, picture: look("foes/bat.png") }),
  });
  const before = all();
  for (const [from, to] of [
    ["prefabs/foes", "prefabs/beasts"],
    [FOES, BEASTS],
  ] as const) {
    expect(await send(rename(from, to))).toBeNull();
  }
  const after = all();
  expect(after[CAVE]).toBe(
    scene({ bat: { prefab: "prefabs/beasts/bat" }, picture: look("beasts/bat.png") }),
  );
  for (const type of ["undo", "undo"] as const) expect(await send({ type })).toBeNull();
  expect(all()).toEqual(before);

  // Somebody else adds to the folder, and names that.
  const added = {
    "prefabs/foes/cat.prefab": prefab,
    "prefabs/foes/cats.prefab": prefab.replace(
      "{}",
      '{\n      "prefab": "prefabs/foes/cat"\n    }',
    ),
    "scenes/attic.scene": scene({ cat: { prefab: "prefabs/foes/cat" } }),
  };
  for (const [file, text] of Object.entries(added)) writeFileSync(at(file), text);
  for (const type of ["redo", "redo"] as const) expect(await send({ type })).toBeNull();
  expect(all()).toEqual({ ...after, ...added });
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("refusal on read-only referencing file leaves nothing moved or written (forward and undo)", async () => {
  await openWith({ [HALL]: scene({ slime: look("slime.png") }) });
  const before = all();
  const writes = spyOn(ProjectFiles.prototype, "exchange");
  try {
    await whileReadOnly(async () => {
      const error = await send(rename(SLIME, BLOB));
      expect(error).toMatchObject({
        code: "NOT_ALLOWED",
        issues: [{ file: ROOM, message: "is read-only" }],
      });
    });
    expect(writes).not.toHaveBeenCalled();
    expect(all()).toEqual(before);
    expect(documents.session.history).toEqual([]);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });

    // Once writable, rename succeeds atomically.
    expect(await send(rename(SLIME, BLOB))).toBeNull();
    expect([read(BLOB), read(ROOM), read(HALL)]).toEqual([
      "a slime",
      scene({ thing: look("blob.png") }),
      scene({ slime: look("blob.png") }),
    ]);

    // Read-only referencing file also refuses undo atomically without touching anything.
    const afterRename = all();
    await whileReadOnly(async () => {
      const error = await send({ type: "undo" });
      expect(error).toMatchObject({
        code: "NOT_ALLOWED",
        issues: [{ file: ROOM, message: "is read-only" }],
      });
    });
    expect(all()).toEqual(afterRename);
  } finally {
    writes.mockRestore();
  }
});

test("refusal on key collision in editor version or disk version leaves nothing moved or written", async () => {
  // Editor-side key collision: disk has only slime.png, editor adds blob.png unsaved.
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.1 } }) });
  expect(await send(setBlend("blob.png", 0.2))).toBeNull();
  const beforeEditorCollision = all();
  const editorErr = await send(rename(SLIME, BLOB));
  expect(editorErr).toMatchObject({
    code: "NOT_ALLOWED",
    issues: [{ file: CLIP, path: "/from" }],
  });
  expect(editorErr?.message).toContain("slime.png");
  expect(editorErr?.message).toContain("blob.png");
  expect(all()).toEqual(beforeEditorCollision);
  expect(existsSync(at(SLIME))).toBe(true);
  expect(existsSync(at(BLOB))).toBe(false);

  // Disk-side key collision: disk has both slime.png and blob.png, editor deletes blob.png unsaved.
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.1, "blob.png": 0.2 } }) });
  expect(await send(setBlend("blob.png"))).toBeNull();
  const beforeDiskCollision = all();
  const diskErr = await send(rename(SLIME, BLOB));
  expect(diskErr).toMatchObject({
    code: "NOT_ALLOWED",
    issues: [{ file: CLIP, path: "/from" }],
  });
  expect(diskErr?.message).toContain("slime.png");
  expect(diskErr?.message).toContain("blob.png");
  expect(all()).toEqual(beforeDiskCollision);
  expect(existsSync(at(SLIME))).toBe(true);
  expect(existsSync(at(BLOB))).toBe(false);
});

test("refusal on unanswered conflict or invalid disk text in a referencing file, succeeding once resolved", async () => {
  // Unanswered conflict in CLIP blocks rename; resolving it lets rename succeed and undo cleanly.
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.5 } }) });
  await send(setBlend("slime.png", 0.25));
  writeFileSync(at(CLIP), clip({ from: { "slime.png": 0.75 } }));
  await documents.filesChanged([CLIP]);
  const before = all();
  expect(await send(rename(SLIME, BLOB))).toMatchObject({
    code: "NOT_ALLOWED",
    issues: [{ file: CLIP }],
  });
  expect(all()).toEqual(before);

  // Resolve conflict for editor, then rename succeeds; undoing rename + edit re-opens the question.
  const seen = documents.state.conflicts[0]?.places ?? [];
  expect(await send({ type: "resolveConflict", file: CLIP, keep: "editor", seen })).toBeNull();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(read(CLIP)).toBe(clip({ from: { "blob.png": 0.75 } }));
  for (const type of ["undo", "undo"] as const) expect(await send({ type })).toBeNull();
  expect(documents.state.conflicts).toMatchObject([
    { file: CLIP, places: [{ path: ["from", "slime.png"], editor: 0.5, disk: 0.75 }] },
  ]);

  // Invalid disk text in a referencing file blocks rename atomically.
  await openWith({ [CLIP]: clip({ icon: "slime.png" }) });
  writeFileSync(at(CLIP), "{");
  await documents.filesChanged([CLIP]);
  const invalidErr = await send(rename(SLIME, BLOB));
  expect(invalidErr).toMatchObject({ code: "NOT_ALLOWED", issues: [{ file: CLIP }] });
  expect(existsSync(at(SLIME))).toBe(true);
  expect(existsSync(at(BLOB))).toBe(false);
});

test("undo refused when disk value changed after rename (Sol P1-3: must not write icon a.png)", async () => {
  const assetA = "assets/a.png";
  const assetB = "assets/b.png";
  await openWith({
    [assetA]: "image a",
    [CLIP]: clip({ icon: "a.png", length: 1 }),
  });
  expect(await send(rename(assetA, assetB))).toBeNull();
  expect(read(CLIP)).toBe(clip({ icon: "b.png", length: 1 }));
  expect(existsSync(at(assetB))).toBe(true);

  // Outside changes icon on disk to c.png after the rename.
  writeFileSync(at(CLIP), clip({ icon: "c.png", length: 1 }));
  const err = await send({ type: "undo" });
  expect(err).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: CLIP, path: "/icon" }],
  });
  // Nothing written or moved: CLIP still has c.png (never rewritten to a.png), b.png stays at b.png.
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ icon: "c.png", length: 1 });
  expect(existsSync(at(assetB))).toBe(true);
  expect(existsSync(at(assetA))).toBe(false);
});

test("undo refused with CONFLICT when editor changed the reference or moved file disappeared on disk", async () => {
  // Editor changed the reference after rename.
  await openWith({ [CLIP]: clip({ icon: "slime.png", length: 1 }) });
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(
    await send({
      type: "run",
      name: "data.set",
      input: { file: CLIP, path: ["icon"], value: "foes/bat.png" },
    }),
  ).toBeNull();
  const other = connect();
  expect(await other(rename(BLOB, "assets/goo.png"))).toBeNull();
  // Client A's undo fails with CONFLICT because blob moved and icon changed.
  expect((await send({ type: "undo" }))?.code).toBe("CONFLICT");

  // Editor-only edit by client B on the renamed field refuses client A's undo with CONFLICT.
  await openWith({ [SLIME]: "a slime", [CLIP]: clip({ icon: "slime.png", length: 1 }) });
  const clientB = connect();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(
    await clientB({
      type: "run",
      name: "data.set",
      input: { file: CLIP, path: ["icon"], value: "foes/bat.png" },
    }),
  ).toBeNull();
  const editorErr = await send({ type: "undo" });
  expect(editorErr).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: CLIP, path: "/icon" }],
  });
  expect(existsSync(at(BLOB))).toBe(true);
  expect(read(CLIP)).toBe(clip({ icon: "blob.png", length: 1 }));

  // Moved file deleted outside before undo refuses undo with CONFLICT and writes nothing.
  rmSync(at(BLOB), { force: true });
  await openWith({ [SLIME]: "a slime", [CLIP]: clip({ icon: "slime.png", length: 1 }) });
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  rmSync(at(BLOB));
  const missingErr = await send({ type: "undo" });
  expect(missingErr).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: BLOB }],
  });
  expect(read(CLIP)).toBe(clip({ icon: "blob.png", length: 1 }));
});

test("outside edit to an unrelated field during/after a rename merges cleanly (Sol P1-1 variant)", async () => {
  await openWith({ [CLIP]: clip({ icon: "slime.png", length: 1 }) });
  expect(
    await send({
      type: "run",
      name: "data.set",
      input: { file: CLIP, path: ["length"], value: 2 },
    }),
  ).toBeNull();

  // Outside edit to unrelated field right before rename (unreported until rename reads disk).
  writeFileSync(at(CLIP), clip({ icon: "slime.png", length: 1, tag: "a" }));
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ icon: "blob.png", length: 1, tag: "a" });
  expect(documents.session.data.get(CLIP)).toEqual({ icon: "blob.png", length: 2, tag: "a" });

  // Outside edit to another unrelated field after rename merges cleanly too.
  writeFileSync(at(CLIP), clip({ icon: "blob.png", length: 1, tag: "b" }));
  await documents.filesChanged([CLIP]);
  expect(documents.session.data.get(CLIP)).toEqual({ icon: "blob.png", length: 2, tag: "b" });
  expect(documents.state).toEqual({ unsaved: [CLIP], conflicts: [], diskProblems: [] });

  // Undo still succeeds because /icon on disk is still blob.png, preserving unrelated outside edit.
  expect(await send({ type: "undo" })).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ icon: "slime.png", length: 1, tag: "b" });
  expect(documents.session.data.get(CLIP)).toEqual({ icon: "slime.png", length: 2, tag: "b" });
  expect(await send({ type: "save" })).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ icon: "slime.png", length: 2, tag: "b" });
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test.each([
  [ROOM, HALL],
  [HALL, ROOM],
])("renaming %s to a deleted %s remains replayable, editable and undoable", async (from, to) => {
  const author = "user:move";
  await openWith({ [from]: scene({ kept: {} }), [to]: scene({ removed: {} }) });
  await documents.deleteManagedFiles([to]);
  const request = {
    type: "edit",
    idempotencyKey: "reuse",
    expectedRevision: (await documents.snapshot()).revision,
    label: "move",
    commands: [{ name: "asset.rename", input: { from, to } }],
  } as const;
  const plan = await documents.edit({ ...request, type: "preview" }, author);
  const receipt = await documents.edit(request, author);
  expect(receipt).toMatchObject({ operation: plan.operation, moved: [{ from, to }] });
  expect(await documents.edit(request, author)).toEqual({ ...receipt, replay: true });
  await documents.inspectData(() => undefined);
  await documents.undo(author);
  expect(await documents.readFile(from)).toMatchObject({ content: { entities: { kept: {} } } });
  await documents.redo(author);
  expect(await documents.readFile(to)).toMatchObject({ content: { entities: { kept: {} } } });
  await documents.run("entity.create", { file: to, entity: "added" }, author);
  await documents.saveReviewed({
    type: "save",
    files: [to],
    expectedRevision: (await documents.snapshot()).revision,
  });
  expect(JSON.parse(read(to)!).entities).toEqual({ kept: {}, added: {} });
});

test("path reuse after rename+undo then outside recreate does not invent a conflict (Sol P2)", async () => {
  // Sequence A: rename slime->blob, undo (blob->slime), outside creates a new blob.png and points ROOM at it.
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  writeFileSync(at(BLOB), "brand new blob");
  writeFileSync(at(ROOM), scene({ thing: look("blob.png") }));
  await documents.filesChanged([ROOM]);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(documents.session.documents.get(ROOM)).toEqual({
    entities: { thing: { Look: { texture: "blob.png" } } },
  });

  // Sequence B: rename slime->goo, outside recreates slime.png and points ROOM at it.
  const goo = "assets/goo.png";
  await openWith({});
  expect(await send(rename(SLIME, goo))).toBeNull();
  writeFileSync(at(SLIME), "recreated slime");
  writeFileSync(at(ROOM), scene({ thing: look("slime.png") }));
  await documents.filesChanged([ROOM]);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(documents.session.documents.get(ROOM)).toEqual({
    entities: { thing: { Look: { texture: "slime.png" } } },
  });
});

test("a folder that may not be read is a problem of its own: only what would move with it is refused", async () => {
  const closed = "scenes/closed";
  const inside = `${closed}/vault.scene`;
  await openWith({ [inside]: scene({}) });
  await send(show(""));
  chmodSync(at(closed), 0);
  try {
    await documents.filesChanged([""]);
    const diskProblems = [{ file: closed, reason: "closed", message: "may not be read" }] as const;
    expect(documents.state).toMatchObject({ conflicts: [{ file: inside }], diskProblems });
    expect(await send(rename(SLIME, BLOB))).toBeNull();
    expect(await send({ type: "save" })).toBeNull();
    expect(read(ROOM)).not.toContain("slime.png");
    for (const folder of [closed, "scenes"]) {
      const error = await send(rename(folder, "rooms"));
      expect(error).toMatchObject({ code: "NOT_ALLOWED", issues: [{ file: closed }] });
    }
    const error = await send(rename(ROOM, `${closed}/room.scene`));
    expect(error).toMatchObject({ code: "NOT_ALLOWED", issues: [{ file: closed }] });
    await openWith({});
    expect(documents.session.documents.has(ROOM)).toBe(true);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems });
  } finally {
    chmodSync(at(closed), 0o755);
  }
  await documents.filesChanged([closed]);
  expect(documents.session.documents.has(inside)).toBe(true);
  expect(documents.state.diskProblems).toEqual([]);
});

test("a folder is not moved below a file, and the error names that file", async () => {
  // The first one has moved by then, and goes back.
  await openWith({ "assets/pets/ant.png": "an ant", "assets/pets/bat.png/wing.png": "a wing" });
  const before = all();
  const error = await send(rename("assets/pets", FOES));
  expect(error).toMatchObject({ code: "TARGET_EXISTS", issues: [{ file: "assets/foes/bat.png" }] });
  expect(all()).toEqual(before);
});

test("a move is done although the empty folder may not be removed", async () => {
  chmodSync(at("assets"), 0o555);
  try {
    expect(await send(rename(FOES, "art/foes"))).toBeNull();
    expect([read("art/foes/bat.png"), readdirSync(at(FOES))]).toEqual(["a bat", []]);
    expect(await send({ type: "undo" })).toBeNull();
    expect(read("assets/foes/bat.png")).toBe("a bat");
  } finally {
    chmodSync(at("assets"), 0o755);
  }
});

test("undo, redo and undoStep do not bring back the name of a file that somebody else has moved since", async () => {
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.5 } }) });
  const other = connect();
  await send(show("foes/bat.png"));
  await send(setBlend("slime.png"));
  const step = documents.session.history.at(-1)?.id as number;
  expect(await other(rename(SLIME, BLOB))).toBeNull();
  const before = documents.session.documents;
  for (const request of [{ type: "undo" }, { type: "undoStep", step }] as const) {
    const error = await send(request);
    expect(error).toMatchObject({
      code: "CONFLICT",
      issues: [{ file: CLIP, path: "/from/slime.png", message: `names ${SLIME}` }],
    });
  }
  await send({ type: "discardUndo" });
  expect(await send({ type: "undo" })).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: ROOM }],
  });
  expect(documents.session.documents).toBe(before);
  // Steps that name nothing of it are not held up.
  await send(show(""));
  expect(await send({ type: "undo" })).toBeNull();

  expect(await other({ type: "undo" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.state.unsaved).toEqual([CLIP]);
  expect(await other(rename("assets/foes/bat.png", "assets/foes/owl.png"))).toBeNull();
  expect(await send({ type: "redo" })).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: ROOM }],
  });
});

test("undo does not bring back the name of a file that somebody else has deleted, until it is there again", async () => {
  const other = connect();
  await send(show(""));
  await send({ type: "save" });
  expect(await other(deleteSlime)).toBeNull();
  expect(await send({ type: "undo" })).toMatchObject({
    code: "CONFLICT",
    issues: [{ file: ROOM }],
  });
  expect(await other({ type: "undo" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.session.documents.get(ROOM)).toMatchObject({
    entities: { thing: { Look: { texture: "slime.png" } } },
  });
});

const isOneCase = existsSync(tmpdir().toUpperCase());
const VAULT = "prefabs/Old/vault.prefab";

test.if(isOneCase)("a later reference survives undo and redo of a case-only rename", async () => {
  await openWith({ [CLIP]: clip({ icon: "" }) });
  const other = connect();
  expect(await send(rename(SLIME, "assets/Slime.png"))).toBeNull();
  expect(await other(setIcon("Slime.png"))).toBeNull();
  expect(await other({ type: "save" })).toBeNull();
  for (const [type, spelling] of [
    ["undo", "slime.png"],
    ["redo", "Slime.png"],
  ] as const) {
    expect(await send({ type })).toBeNull();
    expect(readdirSync(at("assets"))).toContain(spelling);
    expect(JSON.parse(read(CLIP) ?? "").icon).toBe("Slime.png");
    expect(read("assets/Slime.png")).toBe("a slime");
  }
});

test.if(isOneCase)(
  "undo can restore an alternate spelling only when the file exists again",
  async () => {
    const other = connect();
    expect(await send(show("Slime.png"))).toBeNull();
    expect(await send(show(""))).toBeNull();
    expect(await send({ type: "save" })).toBeNull();
    expect(await other(rename(SLIME, BLOB))).toBeNull();
    expect(await send({ type: "undo" })).toMatchObject({
      code: "CONFLICT",
      issues: [{ file: ROOM, message: "names assets/Slime.png" }],
    });
    writeFileSync(at("assets/SLIME.png"), "a new slime");
    expect(await send({ type: "undo" })).toBeNull();
    expect(documents.session.documents.get(ROOM)).toMatchObject({
      entities: { thing: { Look: { texture: "Slime.png" } } },
    });
  },
);

test.if(isOneCase)(
  "where upper and lower case are the same, a file has only one path",
  async () => {
    const gate = "prefabs/gate.prefab";
    await openWith({ [VAULT]: prefab, [gate]: prefab, "assets/Props/a.png": "a" });
    const { documents: allDocs } = documents.session;
    // What is asked for is what is there: the other files of the folder keep their path.
    expect(await send(rename(VAULT, VAULT.replace("Old", "old")))).toBeNull();
    expect(documents.session.documents).toBe(allDocs);
    expect(await send(rename(gate, "prefabs/old/gate.prefab"))).toBeNull();
    const input = {
      files: [{ from: ".takten/files/up1/torch.png", to: "assets/props/torch.png" }],
    };
    expect(await send({ type: "run", name: "asset.add", input })).toBeNull();
    expect(read("assets/Props/torch.png")).toBe("a torch");
    await documents.filesChanged([""]);
    const names = () => [...documents.session.documents.keys()].filter((f) => f !== ROOM).sort();
    expect(names()).toEqual(["prefabs/Old/gate.prefab", VAULT]);
    // Another document with the name of one that is there would be that one.
    for (const file of [VAULT.toLowerCase(), "prefabs/old/new.prefab"]) {
      const document = { root: "a", entities: { a: {} } };
      const error = await send({ type: "run", name: "document.write", input: { file, document } });
      expect(error?.code).toBe("TARGET_EXISTS");
    }

    // So the upload is in use, whoever names it.
    await send(show("Props/torch.png"));
    await send({ type: "save" });
    expect(await send({ type: "undo" })).toBeNull();
    expect((await send({ type: "undo" }))?.code).toBe("UNSAVED_FILE");
    expect(read("assets/Props/torch.png")).toBe("a torch");
  },
);

const create = (file: string): SessionRequest => ({
  type: "run",
  name: "document.write",
  input: { file, document: JSON.parse(prefab) },
});

test.if(isOneCase)(
  "no document gets the name of another one that is not saved yet in other letters, nor its folder",
  async () => {
    const gate = "prefabs/gate.prefab";
    await openWith({ [gate]: prefab, "assets/a.png": "a" });
    const other = connect();
    expect(await send(create("prefabs/New/Hero.prefab"))).toBeNull();
    const taken = (request: Promise<SessionError | null>) =>
      expect(request).resolves.toMatchObject({
        code: "TARGET_EXISTS",
        issues: [{ message: "exists already" }],
      });
    const { documents: before } = documents.session;
    await taken(send(create("prefabs/New/hero.prefab")));
    await taken(send(create("prefabs/new/other.prefab")));
    await taken(other(rename(gate, "prefabs/New/hero.prefab")));
    await taken(other(rename(gate, "prefabs/new/gate.prefab")));
    expect(documents.session.documents).toBe(before);
    expect(existsSync(at(gate))).toBe(true);

    // Nor by undo, redo, or one step that is taken back.
    expect(await send({ type: "undo" })).toBeNull();
    expect(await other(create("prefabs/new/hero.prefab"))).toBeNull();
    await taken(send({ type: "redo" }));
    expect(await other({ type: "undo" })).toBeNull();
    expect(await send({ type: "redo" })).toBeNull();
    const remove = { file: "prefabs/New/Hero.prefab", document: null };
    expect(await send({ type: "run", name: "document.write", input: remove })).toBeNull();
    const step = documents.session.history.at(-1)?.id as number;
    expect(await other(create("prefabs/New/hero.prefab"))).toBeNull();
    await taken(send({ type: "undoStep", step }));
    await taken(send({ type: "undo" }));
    expect(await send({ type: "save" })).toBeNull();
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    expect(read("prefabs/New/hero.prefab")).toBe(prefab);
  },
);

for (const reported of [["prefabs/Old", "prefabs/old"], ["prefabs/old/vault.prefab"]] as const) {
  test.if(isOneCase)(
    `case-only outside folder rename with nested folders updates every record spelling without loading twice or rewriting refs (${reported[0]})`,
    async () => {
      const nested = "prefabs/Old/Sub/nested.prefab";
      const hallBefore = scene({ vault: { prefab: "prefabs/Old/vault" } });
      await openWith({ [VAULT]: prefab, [nested]: prefab, [HALL]: hallBefore });

      renameSync(at("prefabs/Old"), at("prefabs/old"));
      renameSync(at("prefabs/old/Sub"), at("prefabs/old/sub"));
      await documents.filesChanged(reported);

      // Every tracked record under the folder has its observed diskPath updated, including nested folders.
      expect(documents.diskPathOf(VAULT)).toBe("prefabs/old/vault.prefab");
      expect(documents.diskPathOf(nested)).toBe("prefabs/old/sub/nested.prefab");
      // Never loaded under two paths; references in HALL are NOT rewritten on behalf of an outside rename.
      expect([...documents.session.documents.keys()].sort()).toEqual(
        [VAULT, nested, HALL, ROOM].sort(),
      );
      expect(read(HALL)).toBe(hallBefore);
      expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    },
  );
}

test.if(isOneCase)(
  "save after outside case-only folder rename writes at the new spelling (and never loads twice)",
  async () => {
    const nested = "prefabs/Old/Sub/nested.prefab";
    const late = "prefabs/Old/late.prefab";
    const vault = (texture: string) =>
      `${JSON.stringify({ entities: { body: look(texture) }, root: "body" }, null, 2)}\n`;
    const hallBefore = scene({ vault: { prefab: "prefabs/Old/vault" } });
    await openWith({
      [VAULT]: vault("foes/rat.png"),
      [nested]: vault("slime.png"),
      [HALL]: hallBefore,
    });

    expect(
      await send({
        type: "run",
        name: "component.set",
        input: {
          file: VAULT,
          entity: "body",
          component: "Look",
          fields: { texture: "foes/bat.png" },
        },
      }),
    ).toBeNull();
    expect(
      await send({
        type: "run",
        name: "component.set",
        input: {
          file: nested,
          entity: "body",
          component: "Look",
          fields: { texture: "foes/rat.png" },
        },
      }),
    ).toBeNull();
    expect(await send(create(late))).toBeNull();

    // Outside renames both parent and nested folders (case-only).
    renameSync(at("prefabs/Old"), at("prefabs/old"));
    renameSync(at("prefabs/old/Sub"), at("prefabs/old/sub"));
    await documents.filesChanged(["prefabs/Old", "prefabs/old"]);

    // UNSAVED_FILE guard cannot be bypassed via the new on-disk spelling.
    expect((await send(rename("prefabs/old/vault.prefab", "prefabs/x.prefab")))?.code).toBe(
      "UNSAVED_FILE",
    );

    // Save writes every edited and new document at its new on-disk spelling; HALL is not rewritten.
    expect(await send({ type: "save" })).toBeNull();
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    expect(read("prefabs/old/vault.prefab")).toBe(vault("foes/bat.png"));
    expect(read("prefabs/old/sub/nested.prefab")).toBe(vault("foes/rat.png"));
    expect(read("prefabs/old/late.prefab")).toBe(prefab);
    expect(read(HALL)).toBe(hallBefore);
    expect(readdirSync(at("prefabs"))).toEqual(["old"]);
    expect(readdirSync(at("prefabs/old")).sort()).toEqual(["late.prefab", "sub", "vault.prefab"]);

    // Deleting a case-renamed document and saving deletes it at diskPath.
    expect(
      await send({ type: "run", name: "document.write", input: { file: late, document: null } }),
    ).toBeNull();
    expect(await send({ type: "save" })).toBeNull();
    expect(existsSync(at("prefabs/old/late.prefab"))).toBe(false);

    // Reopen picks up the new on-disk spelling cleanly with no unsaved edits or conflicts.
    await openWith({});
    expect([...documents.session.documents.keys()].sort()).toEqual([
      "prefabs/old/sub/nested.prefab",
      "prefabs/old/vault.prefab",
      HALL,
      ROOM,
    ]);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  },
);

test.if(isOneCase)(
  "an unsaved document matched by an outside file in other letters shares one identity and saves at diskPath",
  async () => {
    const [mine, theirs] = ["prefabs/Hero.prefab", "prefabs/hero.prefab"];
    expect(await send(create(mine))).toBeNull();
    const other = prefab.replaceAll("body", "head");
    mkdirSync(at("prefabs"), { recursive: true });
    writeFileSync(at(theirs), other);
    await documents.filesChanged([theirs]);
    expect([...documents.session.documents.keys()].sort()).toEqual([mine, ROOM]);
    expect(documents.diskPathOf(mine)).toBe(theirs);
    expect(documents.state.conflicts).toMatchObject([
      { file: mine, reason: "changed", answers: ["editor", "disk"] },
    ]);
    expect((await send({ type: "save" }))?.code).toBe("NOT_SAVED");
    expect(read(theirs)).toBe(other);
    const seen = documents.state.conflicts[0]?.version ?? "";
    expect(await send({ type: "resolveConflict", file: mine, keep: "editor", seen })).toBeNull();
    expect(await send({ type: "save" })).toBeNull();
    expect(read(theirs)).toBe(prefab);
    expect(readdirSync(at("prefabs"))).toEqual(["hero.prefab"]);
  },
);

test("a folder is looked at whatever its name is, and a save looks whether one can be read again", async () => {
  const folder = "prefabs/v1.0";
  await openWith({ [`${folder}/a.prefab`]: prefab });
  chmodSync(at(folder), 0);
  try {
    await documents.filesChanged([folder]);
    expect(documents.state.diskProblems).toMatchObject([{ file: folder, reason: "closed" }]);
  } finally {
    chmodSync(at(folder), 0o755);
  }
  expect(await send({ type: "save" })).toBeNull();
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  rmSync(at(folder), { recursive: true });
  await documents.filesChanged([folder]);
  expect([...documents.session.documents.keys()]).toEqual([ROOM]);
});

test("deleting a read-only document is an error when it is saved, and the file stays", async () => {
  const remove = { file: ROOM, document: null };
  await send({ type: "run", name: "document.write", input: remove });
  await whileReadOnly(async () => {
    expect((await send({ type: "save" }))?.message).toContain("read-only");
    expect(read(ROOM)).toContain("slime.png");
  });
  expect(documents.state).toMatchObject({ unsaved: [ROOM], diskProblems: [{ file: ROOM }] });
  expect(await send({ type: "save" })).toBeNull();
  expect(read(ROOM)).toBeNull();
});

test("undoing a rename leaves untouched references and keys that already named the destination before it", async () => {
  const main = "scenes/main.scene";
  const initial = scene({ e: look("blob.png") });
  const initialClip = clip({ from: { "blob.png": 0.2 } });
  await openWith({ [main]: initial, [CLIP]: initialClip });
  const writes = spyOn(ProjectFiles.prototype, "exchange");
  try {
    expect(await send(rename(SLIME, BLOB))).toBeNull();
    expect(await send({ type: "undo" })).toBeNull();
    expect(read(main)).toBe(initial);
    expect(read(CLIP)).toBe(initialClip);
    expect(documents.session.documents.get(main)).toEqual(JSON.parse(initial));
    expect(documents.session.data.get(CLIP)).toEqual(JSON.parse(initialClip));
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    const writtenFiles = writes.mock.calls.map(([file]) => file);
    expect(writtenFiles).not.toContain(main);
    expect(writtenFiles).not.toContain(CLIP);
  } finally {
    writes.mockRestore();
  }
});

test("undoing a rename only reverts references the forward rename moved in a mixed unsaved scene", async () => {
  const main = "scenes/main.scene";
  const initial = scene({ a: look("slime.png"), b: look("blob.png") });
  await openWith({ [main]: initial });
  expect(
    await send({
      type: "run",
      name: "entity.create",
      input: { file: main, entity: "c", components: {} },
    }),
  ).toBeNull();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(read(main)).toBe(scene({ a: look("blob.png"), b: look("blob.png") }));
  expect(await send({ type: "undo" })).toBeNull();
  expect(read(main)).toBe(initial);
  expect(documents.session.documents.get(main)).toMatchObject({
    entities: {
      a: { Look: { texture: "slime.png" } },
      b: { Look: { texture: "blob.png" } },
      c: {},
    },
  });
  expect(documents.state).toEqual({ unsaved: [main], conflicts: [], diskProblems: [] });
});

test("P1-2: client A edits saved ref b.png to a.png unsaved; client B renames a.png->b.png and undoes -> agree by value then editor keeps a.png unsaved, disk keeps b.png", async () => {
  const main = "scenes/main.scene";
  const initial = scene({ e: look("blob.png") });
  await openWith({ [main]: initial });
  const clientB = connect();
  expect(
    await send({
      type: "run",
      name: "component.set",
      input: { file: main, entity: "e", component: "Look", fields: { texture: "slime.png" } },
    }),
  ).toBeNull();
  expect(await clientB(rename(SLIME, BLOB))).toBeNull();
  // Both editor and disk now name blob.png, so they agree by value.
  expect(read(main)).toBe(initial);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(await clientB({ type: "undo" })).toBeNull();
  expect(documents.session.documents.get(main)).toMatchObject({
    entities: { e: { Look: { texture: "slime.png" } } },
  });
  expect(read(main)).toBe(initial);
  expect(documents.state).toEqual({ unsaved: [main], conflicts: [], diskProblems: [] });
});

test("two clients: rename+undo chains (including font style slots) restore exact targets and reopen cleanly", async () => {
  const main = "scenes/main.scene";
  const c = "assets/goo.png";
  const fontA = "assets/a.ttf";
  const fontB = "assets/b.ttf";
  await openWith({
    [fontA]: "font-a",
    [main]: scene({
      a: look("slime.png"),
      b: look("blob.png"),
      c: look("goo.png"),
      text: { Label: { font: "a.ttf#italic=b.ttf" } },
    }),
  });
  const clientB = connect();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(await clientB(rename(BLOB, c))).toBeNull();
  expect(await send(rename(fontA, fontB))).toBeNull();
  expect(JSON.parse(read(main) ?? "")).toEqual({
    entities: {
      a: look("goo.png"),
      b: look("goo.png"),
      c: look("goo.png"),
      text: { Label: { font: "b.ttf#italic=b.ttf" } },
    },
  });

  // Undo font rename: only main slot reverts, italic slot stays b.ttf.
  expect(await send({ type: "undo" })).toBeNull();
  expect(JSON.parse(read(main) ?? "").entities.text).toEqual({
    Label: { font: "a.ttf#italic=b.ttf" },
  });

  // Client A cannot undo slime->blob while client B's blob->goo is still applied.
  expect((await send({ type: "undo" }))?.code).toBe("CONFLICT");

  // Client B undoes blob->goo, then Client A undoes slime->blob.
  expect(await clientB({ type: "undo" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  expect(JSON.parse(read(main) ?? "")).toEqual({
    entities: {
      a: look("slime.png"),
      b: look("blob.png"),
      c: look("goo.png"),
      text: { Label: { font: "a.ttf#italic=b.ttf" } },
    },
  });
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });

  // Redo chain + reopen preserves exact on-disk state.
  expect(await send({ type: "redo" })).toBeNull();
  expect(await clientB({ type: "redo" })).toBeNull();
  await openWith({});
  expect(JSON.parse(read(main) ?? "")).toEqual({
    entities: {
      a: look("goo.png"),
      b: look("goo.png"),
      c: look("goo.png"),
      text: { Label: { font: "a.ttf#italic=b.ttf" } },
    },
  });
  expect(existsSync(at(c))).toBe(true);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("P1-3d: reference deleted and recreated at the same path blocks undo when recreated by another client, and is not rewritten on disk", async () => {
  const main = "scenes/main.scene";
  await openWith({ [main]: scene({ e: look("blob.png") }) });
  const clientB = connect();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(
    await clientB({ type: "run", name: "entity.delete", input: { file: main, entity: "e" } }),
  ).toBeNull();
  expect(
    await clientB({
      type: "run",
      name: "entity.create",
      input: { file: main, entity: "e", components: look("blob.png") },
    }),
  ).toBeNull();
  // Recreated reference at the same path depends on blob.png living there now -> undo must be refused with CONFLICT.
  expect((await send({ type: "undo" }))?.code).toBe("CONFLICT");
  expect(existsSync(at(BLOB))).toBe(true);
});

test("undoing a rename does not wipe out a conflict on another field of the same file", async () => {
  const bulb = "assets/foes/bulb.png";
  await openWith({
    [bulb]: "a bulb",
    [CLIP]: clip({ icon: "slime.png", from: { "foes/bulb.png": 2 } }),
  });
  // Editor changes `icon` to foes/bulb.png unsaved; disk still has icon: slime.png AND from["foes/bulb.png"].
  expect(
    await send({
      type: "run",
      name: "data.set",
      input: { file: CLIP, path: ["icon"], value: "foes/bulb.png" },
    }),
  ).toBeNull();
  expect(await send(rename("assets/foes", "assets/rack"))).toBeNull();

  // Outside writes the post-rename icon on disk so editor and disk temporarily agree on `icon`.
  writeFileSync(at(CLIP), clip({ icon: "rack/bulb.png", from: { "rack/bulb.png": 2 } }));
  await documents.filesChanged([CLIP]);
  expect(documents.state.conflicts).toEqual([]);

  // Undoing the rename rewrites `from` key on disk, while disk's `icon` stays "rack/bulb.png" (not written by forward rename on disk).
  // That reopens a conflict on `icon` (or invalid moved-name conflict) which must NOT be wiped out by the disk write!
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.state.conflicts.map((c) => c.file)).toEqual([CLIP]);
  expect((await send({ type: "save" }))?.code).toBe("NOT_SAVED");
  expect(JSON.parse(read(CLIP) ?? "").icon).toBe("rack/bulb.png");
});

test("writersOf maps through map-key renames: answering editor after a key rename holds across undoing the rename and reopens on undoing the value edit", async () => {
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.5 } }) });
  expect(await send(setBlend("slime.png", 0.25))).toBeNull();
  expect(await send(rename(SLIME, BLOB))).toBeNull();

  writeFileSync(at(CLIP), clip({ from: { "blob.png": 0.75 } }));
  await documents.filesChanged([CLIP]);
  const seen = documents.state.conflicts[0]?.places ?? [];
  expect(seen).toEqual([{ path: ["from", "blob.png"], editor: 0.25, disk: 0.75 }]);
  expect(await send({ type: "resolveConflict", file: CLIP, keep: "editor", seen })).toBeNull();

  // Undoing only the rename keeps the 0.25 edit in effect, so the answer still holds.
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.state.conflicts).toEqual([]);

  // Undoing the 0.25 value edit itself must reopen the conflict against disk's 0.75 instead of overwriting 0.75 on save.
  expect(await send({ type: "undo" })).toBeNull();
  expect(documents.state.conflicts).toMatchObject([
    { file: CLIP, places: [{ path: ["from", "slime.png"], editor: 0.5, disk: 0.75 }] },
  ]);
  expect(await send({ type: "save" })).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ from: { "slime.png": 0.75 } });
  expect(await send(setBlend("other.png", 1))).toBeNull();
  expect((await send({ type: "save" }))?.code).toBe("NOT_SAVED");
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ from: { "slime.png": 0.75 } });
});

test("concurrent client commands serialize behind an in-flight rename disk write", async () => {
  await openWith({ [CLIP]: clip({ from: { "slime.png": 0.5 } }) });
  const clientB = connect();
  expect(await clientB(setBlend("slime.png", 0.25))).toBeNull();
  writeFileSync(at(CLIP), clip({ from: { "slime.png": 0.75 } }));
  await documents.filesChanged([CLIP]);
  const seen = documents.state.conflicts[0]?.places ?? [];
  expect(await clientB({ type: "resolveConflict", file: CLIP, keep: "editor", seen })).toBeNull();

  const events: string[] = [];
  const exchange = ProjectFiles.prototype.exchange;
  const writeStarted = Promise.withResolvers<void>();
  let releaseWrite!: () => void;
  const writeGate = new Promise<void>((resolve) => {
    releaseWrite = resolve;
  });
  const spy = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(async function (
    this: ProjectFiles,
    ...args
  ) {
    events.push("write:start");
    writeStarted.resolve();
    await writeGate;
    const out = await exchange.apply(this, args);
    events.push("write:end");
    return out;
  });
  try {
    const renaming = send(rename(SLIME, BLOB)).then((err) => {
      events.push("rename:done");
      return err;
    });
    await writeStarted.promise;
    const undoing = clientB({ type: "undo" }).then((err) => {
      events.push("undo:done");
      return err;
    });
    await Bun.sleep(10);
    // Client B's undo must not execute before Client A's rename write finishes.
    expect(events).toEqual(["write:start"]);
    releaseWrite();
    expect(await renaming).toBeNull();
    // Because slime.png moved to blob.png, Client B's earlier slime.png edit now conflicts with the later rename, or waits cleanly after it.
    await undoing;
    expect(events.slice(0, 2)).toEqual(["write:start", "write:end"]);
    expect(events.slice(-2)).toEqual(["rename:done", "undo:done"]);
  } finally {
    spy.mockRestore();
  }
});

test("mid-write I/O or FileChangedError failure rolls back moved files and already-written references without broadcasting half-applied state", async () => {
  for (const kind of ["io", "changed"] as const) {
    await openWith({
      [HALL]: scene({ a: look("slime.png") }),
      [ROOM]: scene({ thing: look("slime.png") }),
    });
    expect(await send(show("slime.png"))).toBeNull();
    expect(
      await send({
        type: "run",
        name: "entity.create",
        input: { file: HALL, entity: " marker", components: {} },
      }),
    ).not.toBeNull();
    // Give Client A a valid prior step to verify undo still works after a failed rename.
    expect(
      await send({
        type: "run",
        name: "entity.create",
        input: { file: HALL, entity: "extra", components: {} },
      }),
    ).toBeNull();

    const bMessages: ServerMessage[] = [];
    hub.connect((m) => bMessages.push(m), { kind: "user", id: null });
    bMessages.length = 0;

    const beforeDisk = all();
    const beforeHistory = documents.session.history.length;
    const exchange = ProjectFiles.prototype.exchange;
    let count = 0;
    const spy = spyOn(ProjectFiles.prototype, "exchange").mockImplementation(async function (
      this: ProjectFiles,
      path,
      text,
      expected,
    ) {
      count++;
      if (count === 2) {
        if (kind === "io") throw new Error("ENOSPC: no space left on device");
        writeFileSync(at(path), scene({ thing: look("slime.png"), intruder: {} }));
      }
      return exchange.call(this, path, text, expected);
    });
    let secondPath = "";
    try {
      // Capture which file was second when kind === "changed".
      const err = await send(rename(SLIME, BLOB));
      expect(err).not.toBeNull();
      expect(err?.code).toBe(kind === "io" ? "MOVE_FAILED" : "FILE_CHANGED");
    } finally {
      spy.mockRestore();
    }

    // Client B never saw a bogus `changed` broadcast!
    expect(bMessages.filter((m) => m.type === "changed")).toEqual([]);
    // Moved asset is back at SLIME, BLOB does not exist, first written file was rolled back!
    expect(existsSync(at(SLIME))).toBe(true);
    expect(existsSync(at(BLOB))).toBe(false);
    if (kind === "io") {
      expect(all()).toEqual(beforeDisk);
    } else {
      secondPath = read(ROOM)?.includes("intruder") ? ROOM : HALL;
      const firstPath = secondPath === ROOM ? HALL : ROOM;
      expect(read(firstPath)).toBe(beforeDisk[firstPath] ?? null);
      expect(read(secondPath)).toContain("intruder");
    }
    expect(documents.session.history).toHaveLength(beforeHistory);
    // Prior step is still cleanly undoable (not permanently stuck in CONFLICT).
    expect(await send({ type: "undo" })).toBeNull();
  }
});

test.if(isOneCase)(
  "after an outside case-only folder rename, editor folder rename moves both documents and plain assets together",
  async () => {
    for (const [from, to] of [
      ["assets/old", "assets/New"],
      ["assets/Old", "assets/New"],
      ["assets/old", "assets/Old"],
    ] as const) {
      rmSync(at("assets/Old"), { recursive: true, force: true });
      rmSync(at("assets/old"), { recursive: true, force: true });
      rmSync(at("assets/New"), { recursive: true, force: true });
      await openWith({
        "assets/Old/pic.png": "picture",
        "assets/Old/run.clip.json": clip({ icon: "Old/pic.png" }),
        [HALL]: scene({ a: look("Old/pic.png") }),
      });

      renameSync(at("assets/Old"), at("assets/old"));
      await documents.filesChanged(["assets/Old", "assets/old"]);

      expect(await send(rename(from, to))).toBeNull();
      expect(read(`${to}/pic.png`)).toBe("picture");
      expect(read(`${to}/run.clip.json`)).toBe(
        clip({ icon: `${to.slice("assets/".length)}/pic.png` }),
      );
      expect(read(HALL)).toBe(scene({ a: look(`${to.slice("assets/".length)}/pic.png`) }));
      if (to !== "assets/Old") expect(readdirSync(at("assets"))).not.toContain("old");
      else expect(readdirSync(at("assets"))).toContain("Old");

      // Undo restores both files cleanly into assets/old.
      expect(await send({ type: "undo" })).toBeNull();
      expect(read("assets/old/pic.png")).toBe("picture");
      expect(readdirSync(at("assets"))).toContain("old");
    }
  },
);

test("read-only source or target parent folder refuses rename and undo up front with NOT_ALLOWED (never MOVE_FAILED)", async () => {
  // Read-only source folder.
  chmodSync(at(FOES), 0o555);
  try {
    const err = await send(rename("assets/foes/bat.png", "assets/bat.png"));
    expect(err).toMatchObject({
      code: "NOT_ALLOWED",
      issues: [{ message: "is read-only" }],
    });
    expect(existsSync(at("assets/foes/bat.png"))).toBe(true);
    expect(existsSync(at("assets/bat.png"))).toBe(false);

    // Read-only target folder.
    const errTo = await send(rename(SLIME, "assets/foes/slime.png"));
    expect(errTo).toMatchObject({
      code: "NOT_ALLOWED",
      issues: [{ message: "is read-only" }],
    });
    expect(existsSync(at(SLIME))).toBe(true);
  } finally {
    chmodSync(at(FOES), 0o755);
  }

  // Undo into a folder that became read-only since is also refused with NOT_ALLOWED.
  expect(await send(rename("assets/foes/bat.png", "assets/bat.png"))).toBeNull();
  chmodSync(at(FOES), 0o555);
  try {
    const undoErr = await send({ type: "undo" });
    expect(undoErr).toMatchObject({
      code: "NOT_ALLOWED",
      issues: [{ message: "is read-only" }],
    });
    expect(existsSync(at("assets/bat.png"))).toBe(true);
  } finally {
    chmodSync(at(FOES), 0o755);
  }
});

test("invalid disk text mentioning extra.png does not block renaming unrelated a.png, and conflict step count tracks across file renames", async () => {
  await openWith({
    "assets/a.png": "a",
    "assets/extra.png": "extra",
    [HALL]: `{"entities":{"x":{"Look":{"texture":"extra.png"`,
  });
  // Broken JSON in HALL mentions "extra.png", NOT "a.png": renaming a.png -> b.png must succeed!
  expect(await send(rename("assets/a.png", "assets/b.png"))).toBeNull();
  expect(read("assets/b.png")).toBe("a");

  // Step count in DiskConflict follows a document across renames.
  await openWith({ [HALL]: scene({}) });
  expect(
    await send({
      type: "run",
      name: "entity.create",
      input: { file: HALL, entity: "temp", components: {} },
    }),
  ).toBeNull();
  expect(
    await send({
      type: "run",
      name: "entity.delete",
      input: { file: HALL, entity: "temp" },
    }),
  ).toBeNull();
  const hall3 = "scenes/hall-3.scene";
  expect(await send(rename(HALL, hall3))).toBeNull();
  writeFileSync(at(hall3), "{");
  await documents.filesChanged([hall3]);
  expect(documents.state.conflicts.find((c) => c.file === hall3)?.steps).toBe(2);
});

test("saving an unsaved reference after asset.rename keeps undo and redo in sync on disk", async () => {
  await openWith({ [HALL]: scene({}) });
  // Add an unsaved entity naming slime.png, rename slime.png -> blob.png, then save HALL.
  expect(
    await send({
      type: "run",
      name: "entity.create",
      input: { file: HALL, entity: "added", components: look("slime.png") },
    }),
  ).toBeNull();
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(read(HALL)).toBe(scene({}));
  expect(await send({ type: "save" })).toBeNull();
  expect(read(HALL)).toBe(scene({ added: look("blob.png") }));

  // Undoing the rename after save must revert HALL on disk back to slime.png too, and redo back to blob.png.
  expect(await send({ type: "undo" })).toBeNull();
  expect(read(HALL)).toBe(scene({ added: look("slime.png") }));
  expect(documents.state.unsaved).toEqual([]);
  expect(await send({ type: "redo" })).toBeNull();
  expect(read(HALL)).toBe(scene({ added: look("blob.png") }));
  expect(documents.state.unsaved).toEqual([]);
});

const isStagedPartTarget = (dest: Parameters<typeof Bun.write>[0]): boolean =>
  typeof dest === "string"
    ? dest.includes("/.takten/.takten-")
    : dest instanceof Blob && (!("name" in dest) || dest.name === undefined);

/** Runs `onPart(n)` before the new content of the nth file reaches the disk: a file is written beside the project first. */
async function whileWriting(onPart: (n: number) => void | Promise<void>, action: () => unknown) {
  const { write } = Bun;
  let parts = 0;
  const spy = spyOn(Bun, "write").mockImplementation((async (...args: Parameters<typeof write>) => {
    if (isStagedPartTarget(args[0])) await onPart(++parts);
    return write(...args);
  }) as typeof write);
  try {
    await action();
  } finally {
    spy.mockRestore();
  }
}
const diskFull = () => {
  throw new Error("ENOSPC: no space left on device");
};

test("a rename that the full disk stops half way leaves every file as it was, although nothing more can be written", async () => {
  await openWith({ [HALL]: scene({ a: look("slime.png") }) });
  const before = all();
  await whileWriting(
    (n) => (n > 1 ? diskFull() : undefined),
    async () => {
      const error = await send(rename(SLIME, BLOB));
      expect(error).toMatchObject({
        code: "MOVE_FAILED",
        issues: [{ message: expect.stringContaining("ENOSPC") }],
      });
    },
  );
  expect(all()).toEqual(before);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  expect(documents.session.history).toEqual([]);
});

test("a file that cannot get its old content back is named, and the editor knows what is in it", async () => {
  await openWith({ [HALL]: scene({ a: look("slime.png") }) });
  let status: SessionStatus | undefined;
  hub.connect((message) => void ("status" in message && ({ status } = message)), {
    kind: "user",
    id: null,
  });
  const renamed = () => [HALL, ROOM].filter((file) => read(file)?.includes("blob.png"));
  let stuck: string[] = [];
  try {
    await whileWriting(
      (n) => {
        if (n === 1) return;
        stuck = renamed();
        // Nothing in there can be replaced any more.
        chmodSync(at("scenes"), 0o555);
        diskFull();
      },
      async () => {
        const error = await send(rename(SLIME, BLOB));
        expect(error?.code).toBe("MOVE_FAILED");
        expect(stuck).toHaveLength(1);
        expect(error?.issues.map(({ file }) => file).sort()).toEqual([HALL, ROOM].sort());
        for (const file of [HALL, ROOM]) expect(error?.message).toContain(file);
      },
    );
    const [file = ""] = stuck;
    expect([renamed(), existsSync(at(SLIME)), existsSync(at(BLOB))]).toEqual([stuck, true, false]);
    // The editor still has the right name, so the file is one to save.
    expect(JSON.stringify(documents.session.documents.get(file))).toContain("slime.png");
    const state = {
      unsaved: [file],
      conflicts: [],
      diskProblems: [{ file, reason: "unwritten" }],
    } as const;
    expect(documents.state).toMatchObject(state);
    expect(status).toMatchObject(state);
  } finally {
    chmodSync(at("scenes"), 0o755);
  }
  expect(await send({ type: "save" })).toBeNull();
  expect(renamed()).toEqual([]);
  expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
});

test("what somebody else writes into a file that should get its old content back stays, and the editor has it", async () => {
  await openWith({ [HALL]: scene({ a: look("slime.png") }) });
  let theirs = "";
  await whileWriting(
    (n) => {
      if (n === 1) return;
      theirs = [HALL, ROOM].find((file) => read(file)?.includes("blob.png")) ?? "";
      const { entities } = JSON.parse(read(theirs) ?? "");
      writeFileSync(at(theirs), scene({ ...entities, intruder: {} }));
      diskFull();
    },
    async () => {
      const error = await send(rename(SLIME, BLOB));
      expect(error?.code).toBe("MOVE_FAILED");
      expect(error?.issues.map(({ file }) => file)).toContain(theirs);
    },
  );
  expect(read(theirs)).toContain("intruder");
  const mine = JSON.stringify(documents.session.documents.get(theirs));
  expect([mine.includes("slime.png"), mine.includes("intruder")]).toEqual([true, true]);
  expect(documents.state).toMatchObject({ unsaved: [theirs], conflicts: [] });
  expect(await send({ type: "save" })).toBeNull();
  expect(read(theirs)).toContain("slime.png");
  expect(read(theirs)).toContain("intruder");
});

/** Somebody saves what a rename has written so far, while the last of its `count` files is being written. */
async function savingWritten(
  count: number,
  theirs: (written: string) => string,
  action: () => Promise<SessionError | null>,
): Promise<{ readonly files: readonly string[]; readonly error: SessionError | null }> {
  const before = all();
  let files: string[] = [];
  let error: SessionError | null = null;
  await whileWriting(
    (n) => {
      if (n !== count) return;
      files = [CAVE, HALL, ROOM].filter((each) => read(each) !== (before[each] ?? null));
      for (const file of files) writeFileSync(at(file), theirs(read(file) ?? ""));
    },
    async () => void (error = await action()),
  );
  expect(files).toHaveLength(count - 1);
  return { files, error };
}

test("a rename is taken back if somebody saves its files with the old name before it is done, also by undo and redo", async () => {
  await openWith({
    [HALL]: scene({ a: look("slime.png") }),
    [CAVE]: scene({ a: look("slime.png") }),
  });
  const steps: readonly (readonly [SessionRequest, string, string])[] = [
    [rename(SLIME, BLOB), SLIME, BLOB],
    [{ type: "undo" }, BLOB, SLIME],
    [{ type: "redo" }, SLIME, BLOB],
  ];
  for (const [request, from, to] of steps) {
    const [before, picture] = [all(), read(from)];
    const history = documents.session.history.length;
    const old = from.slice("assets/".length);
    const theirs = scene({ a: look(old), intruder: look(old) });
    const { files, error } = await savingWritten(
      3,
      () => theirs,
      () => send(request),
    );
    expect(error?.code).toBe("FILE_CHANGED");
    expect(error?.issues.map(({ file }) => file).sort()).toEqual([...files]);
    for (const file of files) expect(error?.message).toContain(file);
    expect(all()).toEqual({ ...before, ...Object.fromEntries(files.map((f) => [f, theirs])) });
    expect([read(from), read(to)]).toEqual([picture, null]);
    expect(documents.session.history).toHaveLength(history);

    // What they wrote is an edit like any other, and the next save leaves it.
    await documents.filesChanged(files);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    expect(await send({ type: "save" })).toBeNull();
    for (const file of files) {
      expect(read(file)).toBe(theirs);
      writeFileSync(at(file), before[file] ?? "");
    }
    await documents.filesChanged(files);
    expect(await send(request)).toBeNull();
    expect([read(from), read(to)]).toEqual([null, picture]);
    for (const each of [CAVE, HALL, ROOM]) expect(read(each)).not.toContain(old);
  }
});

test("a rename is taken back if somebody saves the old name into any other document before it is done, also by undo and redo", async () => {
  const NEW = "scenes/new.scene";
  // The cave names a file that is not there, which no step is refused for.
  const cave = (more: object) => scene({ b: look("blob.png"), ...more });
  await openWith({ [HALL]: scene({ a: look("slime.png") }), [CAVE]: cave({}) });
  const steps: readonly (readonly [SessionRequest, string, string])[] = [
    [rename(SLIME, BLOB), SLIME, BLOB],
    [{ type: "undo" }, BLOB, SLIME],
    [{ type: "redo" }, SLIME, BLOB],
  ];
  /** Somebody saves the cave while the last of the two files that name the picture is written. */
  const savingCave = async (
    text: string,
    request: SessionRequest,
    also: readonly string[] = [],
  ) => {
    let error: SessionError | null = null;
    await whileWriting(
      (n) => {
        if (n === 2) for (const file of [CAVE, ...also]) writeFileSync(at(file), text);
      },
      async () => void (error = await send(request)),
    );
    return error as SessionError | null;
  };
  for (const [request, from, to] of steps) {
    const [before, picture] = [all(), read(from)];
    const history = documents.session.history.length;
    const theirs = cave({ a: look(from.slice("assets/".length)) });
    const error = await savingCave(theirs, request, [NEW]);
    expect(error?.code).toBe("FILE_CHANGED");
    expect(error?.issues.map(({ file }) => file).sort()).toEqual([CAVE, NEW]);
    for (const file of [CAVE, NEW]) expect(error?.message).toContain(file);
    expect(all()).toEqual({ ...before, [CAVE]: theirs, [NEW]: theirs });
    expect([read(from), read(to)]).toEqual([picture, null]);
    expect(documents.session.history).toHaveLength(history);

    // What they save without that name is in nobody's way, also where it names what was missing before.
    rmSync(at(NEW));
    writeFileSync(at(CAVE), before[CAVE] ?? "");
    await documents.filesChanged([CAVE, NEW]);
    const harmless = cave({ intruder: {} });
    expect(await savingCave(harmless, request)).toBeNull();
    expect([read(from), read(to), read(CAVE)]).toEqual([null, picture, harmless]);
    writeFileSync(at(CAVE), before[CAVE] ?? "");
    await documents.filesChanged([CAVE]);
  }
});

test("a rename is taken back if another document may not be read any more when it is done: nobody knows what it names", async () => {
  const start = scene({ a: look("slime.png") });
  await openWith({ [HALL]: start, [ROOM]: start, [CAVE]: scene({ b: {} }) });
  const [before, history] = [all(), documents.session.history.length];
  let error: SessionError | null = null;
  await whileWriting(
    (n) => {
      if (n === 2) chmodSync(at(CAVE), 0);
    },
    async () => void (error = await send(rename(SLIME, BLOB))),
  );
  chmodSync(at(CAVE), 0o644);
  expect(error).toMatchObject({ code: "FILE_CHANGED", issues: [{ file: CAVE }] });
  expect(all()).toEqual(before);
  expect(documents.session.history).toHaveLength(history);
});

test("a rename is taken back also if somebody saves one of its files with the new name, and that file is named as one that has it", async () => {
  const texts = [
    (written: string) => scene({ ...JSON.parse(written).entities, intruder: {} }),
    // In another place than where the rename put it.
    () => scene({ moved: look("blob.png") }),
  ];
  for (const [i, theirs] of texts.entries()) {
    const start = scene({ a: look("slime.png") });
    await openWith({ [HALL]: start, [ROOM]: start });
    const { files, error } = await savingWritten(2, theirs, () => send(rename(SLIME, BLOB)));
    const [file = ""] = files;
    expect(error?.code).toBe("MOVE_FAILED");
    expect(error?.issues).toContainEqual({ file, path: "", message: "could not be put back" });
    expect([existsSync(at(SLIME)), existsSync(at(BLOB))]).toEqual([true, false]);
    expect(documents.state.diskProblems).toMatchObject([{ file, reason: "unwritten" }]);
    expect(documents.state).toMatchObject({ unsaved: [file], conflicts: [] });
    expect(await send({ type: "save" })).toBeNull();
    // Their entity is there, and names the file that is there.
    expect(JSON.parse(read(file) ?? "").entities).toEqual(
      i === 0 ? { a: look("slime.png"), intruder: {} } : { moved: look("slime.png") },
    );
  }
});

test("what somebody else saves with the new name of a rename that is taken back names the old one after any answer", async () => {
  for (const keep of ["editor", "disk"] as const) {
    const start = scene({ a: look("slime.png") });
    await openWith({ [HALL]: start, [ROOM]: start });
    for (const file of [HALL, ROOM]) {
      const input = { file, entity: "a", component: "Label" };
      expect(await send({ type: "run", name: "component.add", input })).toBeNull();
    }
    // They have removed what the editor has changed, and name the picture somewhere else.
    const theirs = () => scene({ moved: look("blob.png") });
    const { files, error } = await savingWritten(2, theirs, () => send(rename(SLIME, BLOB)));
    const [file = ""] = files;
    expect(error?.code).toBe("MOVE_FAILED");
    expect([existsSync(at(SLIME)), existsSync(at(BLOB))]).toEqual([true, false]);
    const conflict = documents.state.conflicts.find((each) => each.file === file);
    expect(conflict?.places.map(({ path }) => path)).toEqual([["entities", "a"]]);
    const seen = conflict?.places ?? [];
    expect(await send({ type: "resolveConflict", file, keep, seen })).toBeNull();
    expect(await send({ type: "save" })).toBeNull();
    const { a, moved } = JSON.parse(read(file) ?? "").entities;
    expect(moved).toEqual(look("slime.png"));
    expect(a?.Look).toEqual(keep === "editor" ? look("slime.png").Look : undefined);
    expect(read(file)).not.toContain("blob.png");
  }
});

test("the files of a rename are back also if nobody can read what somebody else has saved meanwhile", async () => {
  await openWith({ [HALL]: scene({ a: look("slime.png") }) });
  const theirs = scene({ a: look("slime.png"), intruder: {} });
  const history = documents.session.history.length;
  const { read: readFile } = ProjectFiles.prototype;
  let error: unknown;
  let saved = "";
  const spy = spyOn(ProjectFiles.prototype, "read").mockImplementation(function (
    this: ProjectFiles,
    file,
  ) {
    if (existsSync(at(file)) && read(file) === theirs) throw new Error(`EIO: ${file}`);
    return readFile.call(this, file);
  });
  try {
    const { files } = await savingWritten(
      2,
      () => theirs,
      async () => {
        error = await documents.run("asset.rename", { from: SLIME, to: BLOB }, "user:a").then(
          () => null,
          (why: unknown) => why,
        );
        return null;
      },
    );
    [saved = ""] = files;
  } finally {
    spy.mockRestore();
  }
  expect(String(error)).toContain(`EIO: ${saved}`);
  expect([read(SLIME), read(BLOB), read(saved)]).toEqual(["a slime", null, theirs]);
  expect(documents.session.history).toHaveLength(history);
  expect(readdirSync(at(".takten")).filter((name) => name.startsWith(".takten-"))).toEqual([]);
});

test("a document in the project's root gets another name there and goes into a folder, back and forth", async () => {
  const [old, hall, inFolder] = ["room.scene", "hall.scene", "scenes/lobby.scene"];
  const text = scene({ a: look("slime.png") });
  await openWith({ [old]: text });
  for (const to of [hall, inFolder]) {
    expect(await send(rename(old, to))).toBeNull();
    expect([read(old), read(to)]).toEqual([null, text]);
    expect(await send({ type: "undo" })).toBeNull();
    expect([read(old), read(to)]).toEqual([text, null]);
    expect(await send({ type: "redo" })).toBeNull();
    expect([read(old), read(to)]).toEqual([null, text]);
    expect(await send({ type: "undo" })).toBeNull();
  }
});

const setIcon = (value: string): SessionRequest => ({
  type: "run",
  name: "data.set",
  input: { file: CLIP, path: ["icon"], value },
});
const setLength = (value: number): SessionRequest => ({
  type: "run",
  name: "data.set",
  input: { file: CLIP, path: ["length"], value },
});

test("undoing a rename leaves what was on disk before it, also after a save of something else in that file", async () => {
  await openWith({ [CLIP]: clip({ icon: "blob.png", length: 1 }) });
  const other = connect();
  expect(await send(setIcon("slime.png"))).toBeNull();
  expect(await other(rename(SLIME, BLOB))).toBeNull();
  expect(await send(setLength(2))).toBeNull();
  expect(await send({ type: "save" })).toBeNull();
  expect(await other({ type: "undo" })).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ icon: "blob.png", length: 2 });
  expect(documents.session.data.get(CLIP)).toEqual({ icon: "slime.png", length: 2 });
  expect(documents.state).toEqual({ unsaved: [CLIP], conflicts: [], diskProblems: [] });
});

test("so it is for one of the files that a font names, and for a key", async () => {
  const [a, b] = ["assets/a.ttf", "assets/b.ttf"];
  await openWith({
    [a]: "a font",
    [HALL]: scene({ text: { Label: { font: "a.ttf#italic=b.ttf" } } }),
    [CLIP]: clip({ from: { "blob.png": 1 } }),
  });
  const other = connect();
  const setFont = (font: string): SessionRequest => ({
    type: "run",
    name: "component.set",
    input: { file: HALL, entity: "text", component: "Label", fields: { font } },
  });
  expect(await send(setFont("a.ttf#italic=a.ttf"))).toBeNull();
  expect(await other(rename(a, b))).toBeNull();
  // Only the bold one is new on disk.
  expect(await send(setFont("b.ttf#italic=b.ttf&bold=c.ttf"))).toBeNull();
  expect(await send({ type: "save" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  expect(await other({ type: "undo" })).toBeNull();
  expect(read(HALL)).toBe(scene({ text: { Label: { font: "a.ttf#italic=b.ttf&bold=c.ttf" } } }));
  expect(await send({ type: "save" })).toBeNull();

  expect(await send(setBlend("blob.png"))).toBeNull();
  expect(await send(setBlend("slime.png", 1))).toBeNull();
  expect(await other(rename(SLIME, BLOB))).toBeNull();
  expect(await send(setLength(2))).toBeNull();
  expect(await send({ type: "save" })).toBeNull();
  expect(await other({ type: "undo" })).toBeNull();
  expect(JSON.parse(read(CLIP) ?? "")).toEqual({ from: { "blob.png": 1 }, length: 2 });
});

test("a save of several files takes over what a rename made in each of them", async () => {
  await openWith({ [HALL]: scene({}), [ROOM]: scene({}) });
  for (const file of [HALL, ROOM]) {
    const input = { file, entity: "added", components: look("slime.png") };
    expect(await send({ type: "run", name: "entity.create", input })).toBeNull();
  }
  expect(await send(rename(SLIME, BLOB))).toBeNull();
  expect(await send({ type: "save" })).toBeNull();
  for (const [type, name] of [
    ["undo", "slime.png"],
    ["redo", "blob.png"],
  ] as const) {
    expect(await send({ type })).toBeNull();
    expect([read(HALL), read(ROOM)]).toEqual([
      scene({ added: look(name) }),
      scene({ added: look(name) }),
    ]);
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
  }
});

test("what a save has written goes back and forth with every rename that it comes from", async () => {
  const goo = "assets/goo.png";
  await openWith({ [CLIP]: clip({ length: 1 }) });
  expect(await send(setIcon("slime.png"))).toBeNull();
  for (const [from, to] of [
    [SLIME, BLOB],
    [BLOB, goo],
  ] as const) {
    expect(await send(rename(from, to))).toBeNull();
  }
  expect(await send({ type: "undo" })).toBeNull();
  expect(await send({ type: "undo" })).toBeNull();
  // Both are undone when the file is written.
  expect(await send({ type: "save" })).toBeNull();
  const icons: string[] = [];
  for (const type of ["redo", "redo", "undo", "undo"] as const) {
    expect(await send({ type })).toBeNull();
    expect(documents.state).toEqual({ unsaved: [], conflicts: [], diskProblems: [] });
    icons.push(JSON.parse(read(CLIP) ?? "").icon);
  }
  expect(icons).toEqual(["blob.png", "goo.png", "blob.png", "slime.png"]);
});

test.if(isOneCase)(
  "a folder whose own folders somebody else wrote in another case moves as a whole, by its old name too",
  async () => {
    const files = {
      "assets/Old/Sub/pic.png": "picture",
      "assets/Old/Sub/run.clip.json": clip({ icon: "Old/Sub/pic.png" }),
    };
    for (const from of ["assets/Old", "assets/old"]) {
      rmSync(at("assets"), { recursive: true });
      await openWith({
        ...files,
        [SLIME]: "a slime",
        [HALL]: scene({ a: look("Old/Sub/pic.png") }),
      });
      renameSync(at("assets/Old"), at("assets/old"));
      renameSync(at("assets/old/Sub"), at("assets/old/sub"));
      await documents.filesChanged(["assets/Old", "assets/old"]);

      expect(await send(rename(from, "assets/New"))).toBeNull();
      expect(readdirSync(at("assets/New"))).toEqual(["sub"]);
      expect(readdirSync(at("assets/New/sub")).sort()).toEqual(["pic.png", "run.clip.json"]);
      expect(read(HALL)).toBe(scene({ a: look("New/sub/pic.png") }));
      expect(read("assets/New/sub/run.clip.json")).toBe(clip({ icon: "New/sub/pic.png" }));
      expect(documents.session.data.has("assets/New/sub/run.clip.json")).toBe(true);

      expect(await send({ type: "undo" })).toBeNull();
      expect(readdirSync(at("assets")).sort()).toEqual(["old", "slime.png"]);
      expect(readdirSync(at("assets/old"))).toEqual(["sub"]);
      expect(read(HALL)).toBe(scene({ a: look("Old/Sub/pic.png") }));
    }
  },
);

test.if(!isOneCase)(
  "where upper and lower case are not the same, a folder with both names moves, and both can be added",
  async () => {
    const names = ["A.clip.json", "A.png", "a.clip.json", "a.png"];
    const pair = Object.fromEntries(
      names.map((name) => [`assets/both/${name}`, name.endsWith(".json") ? clip({}) : name]),
    );
    await openWith({ ...pair, ".takten/files/up1/Torch.png": "another torch" });
    expect(await send(rename("assets/both", "assets/New"))).toBeNull();
    expect(readdirSync(at("assets/New")).sort()).toEqual(names);
    expect(await send({ type: "undo" })).toBeNull();
    expect(readdirSync(at("assets/both")).sort()).toEqual(names);
    expect(await send(add)).toBeNull();
    const files = [{ from: ".takten/files/up1/Torch.png", to: "assets/Torch.png" }];
    expect(await send({ type: "run", name: "asset.add", input: { files } })).toBeNull();
    expect([read(TORCH), read("assets/Torch.png")]).toEqual(["a torch", "another torch"]);
  },
);
