import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defineComponent, fixedArray, u32 } from "@takten/ecs";
import { parseTexturePath } from "@takten/assets";
import { ComponentRegistry, DocumentError, parseDocument, serializeDocument } from "@takten/scene";

import {
  applyDataOps,
  applyDocumentOps,
  applyMoves,
  assetUses,
  checkRefEdits,
  codeUses,
  CommandError,
  EditSession,
  parseData,
  planRefEdits,
  readerKind,
  replayLog,
  type DataRoot,
  type ProjectDisk,
} from "./index";

const Look = defineComponent("Look", {
  texture: u32(0),
  label: u32(0),
  font: u32(0),
  extra: fixedArray(u32(0), 4),
});
const registry = new ComponentRegistry().register(Look, {
  fields: {
    texture: { asset: "texture", inSteps: false },
    label: { asset: "string" },
    font: { asset: "font", inSteps: false },
    extra: { asset: "texture", inSteps: false },
  },
});

/** Names files as values and, in `fade`, as keys. */
const moveKind = readerKind({
  suffix: ".move.json",
  read: (r) => r.only("sound", "fade", "note"),
  assets: (data) => {
    const { sound = "", fade = {} } = data as { sound?: string; fade?: Record<string, number> };
    return [
      { path: ["sound"], asset: sound },
      ...Object.keys(fade).map((asset) => ({ path: ["fade", asset], asset, key: true as const })),
    ];
  },
});

const ROOM = "scenes/room.scene";
const SLIME = "prefabs/slime.prefab";
const files: Record<string, string> = {
  "assets/foes/slime.png": "the image",
  "assets/foes/slime.ttf": "a font",
  // Not formatted as the engine would.
  "assets/foes/jump.move.json": `{"sound": "foes/hop.wav",\n\n  "fade": {"foes/run.move.json": 0.2}, "note": "foes/hop.wav"}`,
  "assets/foes/run.move.json": "{ }",
  "assets/foes/hop.wav": "a sound",
  "assets/a.ttf": "another font",
  [SLIME]: `{"root":"body","entities":{"body":{"Look":{"texture":"foes/slime.png#xywh=0,0,8,8"}}}}`,
  [ROOM]: `{"entities":{
    "a":{"prefab":"prefabs/slime","overrides":{"body":{"Look":{"texture":"foes/slime.png"}}}},
    "b":{"Look":{"label":"foes/slime.png","font":"a.ttf#italic=foes/slime.ttf&weights=wght:400","extra":{"one":"foes/slime.png"}}}}}`,
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "asset-rename-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true });
    fs.writeFileSync(join(root, file), text);
  }
});
afterEach(() => fs.rmSync(root, { recursive: true }));

/** Every path as the folders spell it, with its content. Empty folders count. */
const onDisk = () =>
  Object.fromEntries(
    (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
      .map((entry) => {
        const path = join(entry.parentPath, entry.name);
        const content = entry.isDirectory() ? null : fs.readFileSync(path, "utf8");
        return [path.slice(root.length + 1), content] as const;
      })
      .filter(
        ([path, content]) => content !== null || fs.readdirSync(join(root, path)).length === 0,
      ),
  );

function open(change: Partial<ProjectDisk> = {}) {
  const at = (path: string) => join(root, path);
  const disk: ProjectDisk = {
    list: () => Object.keys(onDisk()),
    unsaved: () => new Set(),
    saved: () => ({ documents: new Map(), data: new Map() }),
    version: (file) => onDisk()[file] ?? null,
    isOther(from, to) {
      if (!fs.existsSync(at(to))) return false;
      const [a, b] = [fs.statSync(at(from)), fs.statSync(at(to))];
      return a.ino !== b.ino || from.toLowerCase() !== to.toLowerCase();
    },
    rename: (from, to) => fs.renameSync(at(from), at(to)),
    mkdir: (folder) => void fs.mkdirSync(at(folder), { recursive: true }),
    removeEmptyFolder(folder) {
      if (fs.existsSync(at(folder)) && fs.readdirSync(at(folder)).length === 0) {
        fs.rmdirSync(at(folder));
      }
    },
    ...change,
  };
  const read = (file: string) => files[file] as string;
  const sources = Object.keys(files);
  return new EditSession({
    registry,
    kinds: [moveKind],
    documents: new Map([ROOM, SLIME].map((f) => [f, parseDocument(read(f), f, registry)])),
    data: new Map(
      sources
        .filter((f) => f.endsWith(".move.json"))
        .map((f) => [f, parseData(moveKind, read(f), f)]),
    ),
    disk,
  });
}

const textOf = (session: EditSession, file: string) =>
  serializeDocument(session.documents.get(file)!, file, registry);

const failure = (fn: () => unknown): CommandError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};

test("a font names the files of its styles, which have options of their own, and no file by other options", () => {
  const session = open();
  const font = (bold: string) =>
    `a.ttf#bold=${bold}.ttf%23axes=wght:700&axes=wght:400&filter=nearest`;
  const path = { file: ROOM, entity: "b", component: "Look" };
  session.run("component.set", { ...path, fields: { font: font("foes/slime") } }, "user:a");
  fs.writeFileSync(join(root, "assets/nearest"), "no font");
  session.run("asset.rename", { from: "assets/nearest", to: "assets/other" }, "user:a");
  session.run("asset.rename", { from: "assets/foes/slime.ttf", to: "assets/slime.ttf" }, "user:a");
  expect(session.resolve(ROOM).entities.get("b")?.components.Look).toMatchObject({
    font: font("slime"),
  });
});

test("renaming a folder moves its files and changes every reference, and one undo brings all of it back", () => {
  const session = open();
  const before = { documents: session.documents, data: session.data };
  let client: Pick<EditSession, "documents" | "data"> = before;
  session.subscribe(({ moves, ops }) => {
    const isData = (file: string) => file.endsWith(".move.json");
    client = {
      documents: applyDocumentOps(
        applyMoves(client.documents, moves),
        ops.filter((op) => !isData(op.file)),
      ),
      data: applyDataOps(
        applyMoves(client.data, moves),
        ops.filter((op) => isData(op.file)),
      ),
    };
  });

  session.run("asset.rename", { from: "assets/foes", to: "assets/enemies/wet" }, "user:a");
  expect(Object.keys(onDisk()).filter((file) => file.startsWith("assets"))).toEqual(
    expect.arrayContaining(["assets/a.ttf", "assets/enemies/wet/slime.png"]),
  );
  expect(Object.keys(onDisk()).join()).not.toContain("foes");
  expect(session.data.get("assets/enemies/wet/jump.move.json")).toEqual({
    sound: "enemies/wet/hop.wav",
    fade: { "enemies/wet/run.move.json": 0.2 },
    // Only the format knows what is a path.
    note: "foes/hop.wav",
  });
  expect(textOf(session, SLIME)).toContain("enemies/wet/slime.png#xywh=0,0,8,8");
  const room = session.resolve(ROOM).entities.get("b")?.components["Look"];
  expect(room).toMatchObject({
    label: "foes/slime.png",
    font: "a.ttf#italic=enemies/wet/slime.ttf&weights=wght:400",
    extra: { one: "enemies/wet/slime.png" },
  });
  const contents = (files: Pick<EditSession, "documents" | "data">) => [
    Object.fromEntries(files.documents),
    Object.fromEntries(files.data),
  ];
  expect(contents(client)).toEqual(contents(session));

  session.undo("user:a");
  expect(onDisk()).toEqual(files);
  expect(contents(session)).toEqual(contents(before));
  expect(contents(client)).toEqual(contents(before));
  // The same objects, by which a host knows the text it read them from.
  for (const [file, content] of [...before.documents, ...before.data]) {
    expect(session.documents.get(file) ?? session.data.get(file)).toBe(content as DataRoot);
  }
  session.redo("user:a");
  expect(Object.keys(onDisk())).toContain("assets/enemies/wet/slime.png");
});

test("a prefab keeps its instances under another name, and the log repeats it without the files", () => {
  const session = open();
  session.run("asset.rename", { from: SLIME, to: "foes/blob.prefab" }, "user:a");
  session.run("asset.rename", { from: "assets/a.ttf", to: "assets/b.ttf" }, "user:a");
  expect(session.resolve(ROOM).entities.get("a/body")?.components["Look"]).toMatchObject({
    texture: "foes/slime.png",
  });
  expect(session.resolve(ROOM).diagnostics).toEqual([]);
  const again = new EditSession({
    registry,
    kinds: [moveKind],
    documents: open().documents,
    data: session.data,
  });
  replayLog(again, session.log);
  expect(Object.fromEntries(again.documents)).toEqual(Object.fromEntries(session.documents));
});

test("a key collision in either editor or disk version refuses the rename atomically and names the colliding keys", () => {
  const { registry, kindOf, assetsDir, documents, data } = open();
  const both = { fade: { "foes/run.move.json": 1, "run.move.json": 2 } };
  const users = {
    registry,
    kindOf,
    assetsDir,
    documents,
    data: new Map(data).set("b.move.json", both),
  };
  const run = { from: "assets/foes/run.move.json", to: "assets/run.move.json" };
  const ok = planRefEdits(
    users,
    "assets/foes/jump.move.json",
    users.data.get("assets/foes/jump.move.json")!,
    [run],
  );
  expect(ok).not.toBeInstanceOf(DocumentError);
  if (!(ok instanceof DocumentError)) {
    expect(ok.content).toMatchObject({ fade: { "run.move.json": 0.2 } });
    expect(
      checkRefEdits(
        users.data.get("assets/foes/jump.move.json")!,
        ok.edits,
        assetsDir,
        "assets/foes/jump.move.json",
      ),
    ).toEqual([]);
  }
  const bad = planRefEdits(users, "b.move.json", both, [run]);
  expect(bad).toBeInstanceOf(DocumentError);
  expect(String(bad)).toContain("names both the old and the new path");
  expect(String(bad)).toContain("foes/run.move.json");
  expect(String(bad)).toContain("run.move.json");

  // Documents can only name what is in the assets folder.
  const outside = planRefEdits(users, ROOM, documents.get(ROOM)!, [
    { from: "assets/foes/slime.png", to: "art/slime.png" },
  ]);
  expect(outside).toBeInstanceOf(DocumentError);
  expect(String(outside)).toContain("names assets/foes/slime.png");

  // Disk-side collision refuses asset.rename even when editor version deleted the colliding key.
  const session = open({
    saved: () => ({
      documents: new Map(),
      data: new Map([["assets/foes/jump.move.json", both]]),
    }),
  });
  const before = onDisk();
  const err = failure(() =>
    session.run(
      "asset.rename",
      { from: "assets/foes/run.move.json", to: "assets/run.move.json" },
      "user:a",
    ),
  );
  expect(err.code).toBe("NOT_ALLOWED");
  expect(err.issues[0]).toMatchObject({ file: "assets/foes/jump.move.json", path: "/fade" });
  expect(err.message).toContain("foes/run.move.json");
  expect(err.message).toContain("run.move.json");
  expect(onDisk()).toEqual(before);
  expect(session.history).toEqual([]);
});

test("a file or folder that only changes its case is renamed on disk too", () => {
  const session = open();
  session.run("asset.rename", { from: "assets/foes", to: "assets/Foes" }, "user:a");
  session.run("asset.rename", { from: "assets/a.ttf", to: "assets/A.ttf" }, "user:a");
  const now = Object.keys(onDisk());
  expect(now).toContain("assets/A.ttf");
  expect(now).toContain("assets/Foes/slime.png");
  expect(now).toHaveLength(Object.keys(files).length);
  session.undo("user:a");
  session.undo("user:a");
  expect(onDisk()).toEqual(files);
});

test("a file goes into the folder as the disk writes it, and into none that has another case by then", () => {
  let foes = "foes";
  const session = open({
    spelling: (path) => path.replace(/^assets\/foes(?=\/|$)/i, `assets/${foes}`),
  });
  session.run("asset.rename", { from: "assets/a.ttf", to: "assets/FOES/a.ttf" }, "user:a");
  expect(session.history.at(-1)?.moves).toEqual([
    { from: "assets/a.ttf", to: "assets/foes/a.ttf" },
  ]);
  session.run("asset.rename", { from: "assets/foes/a.ttf", to: "assets/b.ttf" }, "user:a");
  const before = onDisk();
  foes = "Foes";
  expect(failure(() => session.undo("user:a"))).toMatchObject({
    code: "TARGET_EXISTS",
    issues: [{ file: "assets/Foes" }],
  });
  expect(onDisk()).toEqual(before);
});

test("a rename that cannot be done changes neither the files nor the history", () => {
  let renamed = 0;
  const full = open({
    rename(from, to) {
      if (++renamed === 2) throw new Error("disk full");
      fs.renameSync(join(root, from), join(root, to));
    },
  });
  const unsaved = open({ unsaved: () => new Set(["assets/foes/run.move.json"]) });
  for (const [session, from, to, code] of [
    [open(), "assets/foes/slime.png", "assets/a.ttf", "TARGET_EXISTS"],
    [open(), "assets/foes/run.move.json", "assets/foes/jump.move.json", "TARGET_EXISTS"],
    [open(), "assets/gone.png", "assets/b.png", "NOT_FOUND"],
    [unsaved, "assets/foes", "assets/b", "UNSAVED_FILE"],
    [open(), "assets/foes", "assets/foes/more", "NOT_ALLOWED"],
    // Documents could not name it any more, or would be read as something else.
    [open(), "assets/foes/slime.png", "art/slime.png", "NOT_ALLOWED"],
    [open(), SLIME, "prefabs/slime.scene", "NOT_ALLOWED"],
    [open(), "assets/foes/slime.png", "assets/../../x.png", "INVALID_INPUT"],
    [full, "assets/foes", "assets/b", "MOVE_FAILED"],
  ] as const) {
    const { documents, data } = session;
    let events = 0;
    session.subscribe(() => events++);
    expect([to, failure(() => session.run("asset.rename", { from, to }, "user:a")).code]).toEqual([
      to,
      code,
    ]);
    expect(onDisk()).toEqual(files);
    expect([session.history, events]).toEqual([[], 0]);
    expect(session.documents).toBe(documents);
    expect(session.data).toBe(data);
  }
});

test("a file that something outside the documents names keeps its name, also when a folder moves or on undo", () => {
  const owned = new Set(["assets/foes/slime.png"]);
  const session = open({
    ownerOf: (file) => (owned.has(file) ? "maps/cave.tmj uses it" : undefined),
  });
  const error = failure(() =>
    session.run("asset.rename", { from: "assets/foes", to: "assets/b" }, "user:a"),
  );
  expect([error.code, error.issues]).toEqual([
    "NOT_ALLOWED",
    [{ file: "assets/foes/slime.png", path: "", message: "maps/cave.tmj uses it" }],
  ]);
  expect(onDisk()).toEqual(files);

  session.run("asset.rename", { from: "assets/a.ttf", to: "assets/b.ttf" }, "user:a");
  owned.add("assets/b.ttf");
  expect(failure(() => session.undo("user:a")).code).toBe("NOT_ALLOWED");
  expect(Object.keys(onDisk())).toContain("assets/b.ttf");
  expect(session.canUndo("user:a")).toBe(true);
});

test("a document that is imported, or that another one names, is not deleted, also not by redo", () => {
  const owned = new Map<string, string>();
  const session = open({ ownerOf: (file) => owned.get(file) });
  const remove = (file: string, source: "user:a" | "file:disk" = "user:a") =>
    session.run("document.write", { file, document: null }, source);
  const [run, jump] = ["assets/foes/run.move.json", "assets/foes/jump.move.json"];
  for (const file of [run, SLIME]) {
    const error = failure(() => remove(file));
    expect([error.code, error.issues[0]?.message]).toEqual(["NOT_ALLOWED", `names ${file}`]);
  }
  // Once nothing names it, it can go.
  remove(jump);
  remove(run);
  session.undo("user:a");
  owned.set(run, "it is imported from maps");
  expect(failure(() => session.redo("user:a")).message).toContain("it is imported from maps");
  expect(failure(() => remove(run)).code).toBe("NOT_ALLOWED");
  expect(session.data.has(run)).toBe(true);
  // Somebody deleted the file itself.
  remove(run, "file:disk");
  expect(session.data.has(run)).toBe(false);
});

test("files that cannot be moved back are named", () => {
  let renamed = 0;
  const session = open({
    rename(from, to) {
      if (++renamed > 1) throw new Error("disk gone");
      fs.renameSync(join(root, from), join(root, to));
    },
  });
  const error = failure(() =>
    session.run("asset.rename", { from: "assets/foes", to: "assets/b" }, "user:a"),
  );
  expect(error.message).toContain(
    "assets/b/hop.wav belongs to assets/foes/hop.wav (Error: disk gone)",
  );
  expect(error.issues).toMatchObject([{ file: "assets/b/hop.wav" }]);
});

test("a rename is not undone while somebody else's later change names the new path", () => {
  const session = open();
  const from = "assets/foes/slime.png";
  session.run("asset.rename", { from, to: "assets/foes/blob.png" }, "user:a");
  const set = (texture: string) => ({
    file: ROOM,
    entity: "b",
    component: "Look",
    fields: { texture },
  });
  session.run("component.set", set("foes/blob.png"), "agent:b");
  const { code, issues } = failure(() => session.undo("user:a"));
  expect([code, issues]).toEqual([
    "CONFLICT",
    [expect.objectContaining({ file: ROOM, path: "/entities/b/Look/texture" })],
  ]);
  expect(Object.keys(onDisk())).toContain("assets/foes/blob.png");
  session.undo("agent:b");
  session.undo("user:a");
  expect(onDisk()).toEqual(files);
});

test("uses of a file name the document, the entity and the field, and lines of code", () => {
  const session = open();
  const field = "Look.texture";
  expect(assetUses(session, "assets/foes/slime.png")).toEqual([
    { file: ROOM, entity: "a/body", field, path: "/entities/a/overrides/body/Look/texture" },
    { file: ROOM, entity: "b", field: "Look.extra", path: "/entities/b/Look/extra/one" },
    { file: SLIME, entity: "body", field, path: "/entities/body/Look/texture" },
  ]);
  expect(assetUses(session, SLIME)).toEqual([
    { file: ROOM, entity: "a", field: "prefab", path: "/entities/a/prefab" },
  ]);
  expect(assetUses(session, "assets/foes/run.move.json")).toEqual([
    {
      file: "assets/foes/jump.move.json",
      field: "fade.foes/run.move.json",
      path: "/fade/foes~1run.move.json",
    },
  ]);

  const text = [
    `assets.texture("foes/slime.png");`,
    `assets.texture("old/foes/slime.png");`,
    "assets.texture(`foes/${name}.png`);",
    `import map from "../assets/foes/slime.png";`,
    `spawn("prefabs/slime"); spawn("prefabs/slime-king");`,
    `assets.texture("foes/slime.png.bak");`,
  ].join("\n");
  const lines = (path: string, isFolder = false) =>
    codeUses([{ file: "src/main.ts", text }], path, { assetsDir: "assets", isFolder }).map(
      ({ line }) => line,
    );
  expect(lines("assets/foes/slime.png")).toEqual([1, 4]);
  expect(lines("assets/foes", true)).toEqual([1, 3, 4, 6]);
  expect(lines(SLIME)).toEqual([5]);
  expect(
    codeUses([{ file: "src/main.ts", text }], "assets/foes/slime.png", {
      assetsDir: "assets",
      isFolder: false,
    }),
  ).toEqual([
    { file: "src/main.ts", line: 1, column: 17, text: `assets.texture("foes/slime.png");` },
    {
      file: "src/main.ts",
      line: 4,
      column: 18,
      text: `import map from "../assets/foes/slime.png";`,
    },
  ]);
});

const [PICTURE, FONT] = ["assets/foes/slime.png", "assets/foes/slime.ttf"];

test("references keep every name that a rename takes, as the loader reads them, and undo finds them", () => {
  const names = ["what?", "100%", "50%23", "a b", "a&b=c,d", "fx:slime", "火把+", "'(1)'"];
  for (const name of names) {
    const session = open();
    const [picture, font] = [`assets/foes/${name}.png`, `assets/foes/${name}.ttf`];
    session.run("asset.rename", { from: PICTURE, to: picture }, "user:a");
    session.run("asset.rename", { from: FONT, to: font }, "user:a");
    const slime = session.resolve(SLIME).entities.get("body")?.components["Look"];
    expect(parseTexturePath((slime as { texture: string }).texture)).toEqual({
      url: `foes/${name}.png`,
      region: { x: 0, y: 0, width: 8, height: 8 },
    });
    const uses = (file: string) => assetUses(session, file).length;
    expect([name, uses(picture), uses(PICTURE), uses(font), uses(FONT)]).toEqual([
      name,
      3,
      0,
      1,
      0,
    ]);
    session.undo("user:a");
    session.undo("user:a");
    expect([name, uses(picture), uses(PICTURE), uses(font), uses(FONT)]).toEqual([
      name,
      0,
      3,
      0,
      1,
    ]);
    expect(onDisk()).toEqual(files);
  }
});

test("nothing gets a path in the assets folder that the loader would read as another one", () => {
  const waiting = ".takten/files/1/a.png";
  fs.mkdirSync(join(root, dirname(waiting)), { recursive: true });
  fs.writeFileSync(join(root, waiting), "uploaded");
  const before = onDisk();
  const rename = (from: string, to: string) => ["asset.rename", { from, to }, to] as const;
  for (const [name, input, file] of [
    rename(PICTURE, "assets/a#2.png"),
    rename(PICTURE, "assets/foes/slime.png#xywh=0,0,8,8"),
    // What is right below the assets folder would be an address.
    rename(PICTURE, "assets/fx:slime.png"),
    ["asset.rename", { from: "assets/foes", to: "assets/foes#2" }, "assets/foes#2/slime.png"],
    ["asset.add", { files: [{ from: waiting, to: "assets/a#2.png" }] }, "assets/a#2.png"],
    ["document.write", { file: "assets/a#2.move.json", document: {} }, "assets/a#2.move.json"],
  ] as const) {
    const session = open();
    const error = failure(() => session.run(name, input as never, "user:a"));
    expect([file, error.code]).toEqual([file, "NOT_ALLOWED"]);
    expect(error.issues.map((issue) => issue.file)).toContain(file);
    expect(error.message).toContain(file);
    expect(onDisk()).toEqual(before);
    expect(session.history).toEqual([]);
  }
});

test("without a disk no reference gets such a path either", () => {
  const { documents, data } = open();
  const session = new EditSession({ registry, kinds: [moveKind], documents, data });
  for (const to of ["assets/a#2.png", "assets/fx:slime.png"]) {
    const error = failure(() => session.run("asset.rename", { from: PICTURE, to }, "user:a"));
    expect([error.code, error.issues.map(({ file }) => file)]).toEqual(["NOT_ALLOWED", [to]]);
    expect([session.documents, session.history]).toEqual([documents, []]);
  }
});

test("a file that has such a name already moves with its folder, and can get another name and have it back", () => {
  const odd = "assets/foes/old#1.png";
  fs.writeFileSync(join(root, odd), "from outside");
  const before = onDisk();
  const session = open();
  session.run("asset.rename", { from: "assets/foes", to: "assets/beasts" }, "user:a");
  expect(onDisk()["assets/beasts/old#1.png"]).toBe("from outside");
  session.undo("user:a");
  session.run("asset.rename", { from: odd, to: "assets/foes/old-1.png" }, "user:a");
  session.undo("user:a");
  expect(onDisk()).toEqual(before);
});

test("a file that has such a name already gets no other one like it, and comes to no new folder like it", () => {
  const [odd, inFolder] = ["assets/odd/old#1.png", "assets/foes/fx:boom.png"];
  const both = "assets/foes/fx:old#1.png";
  const inOdd = "assets/odd#1/good.png";
  for (const file of [odd, inFolder, both, inOdd]) {
    fs.mkdirSync(join(root, dirname(file)), { recursive: true });
    fs.writeFileSync(join(root, file), "from outside");
  }
  const before = onDisk();
  for (const [from, to, file] of [
    [odd, "assets/odd/new#2.png", "assets/odd/new#2.png"],
    ["assets/odd", "assets/odd#2", "assets/odd#2/old#1.png"],
    // The folder that it is in has such a name, which is none for the file or for another folder.
    [inOdd, "assets/odd#1/odd#1", "assets/odd#1/odd#1"],
    [inOdd, "assets/odd#1/odd#1/good.png", "assets/odd#1/odd#1/good.png"],
    // Right below the assets folder the same name would be an address too, which it is not where it is.
    [inFolder, "assets/fx:boom.png", "assets/fx:boom.png"],
    [both, "assets/fx:old#1.png", "assets/fx:old#1.png"],
  ] as const) {
    const session = open();
    const error = failure(() => session.run("asset.rename", { from, to }, "user:a"));
    expect([file, error.code]).toEqual([file, "NOT_ALLOWED"]);
    expect(error.issues.map((issue) => issue.file)).toEqual([file]);
    expect(onDisk()).toEqual(before);
    expect(session.history).toEqual([]);
  }
});
