import { afterEach, beforeEach, expect, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { defineComponent, u32 } from "@takten/ecs";
import { ComponentRegistry, parseDocument } from "@takten/scene";

import { CommandError, EditSession, type ProjectDisk } from "./index";

const Look = defineComponent("Look", { texture: u32(0) });
const registry = new ComponentRegistry().register(Look, {
  fields: { texture: { asset: "texture", inSteps: false } },
});

const ROOM = "scenes/room.scene";
const UPLOAD = ".takten/files/up1/torch.png";
const files: Record<string, string> = {
  "assets/torch.png": "the old torch",
  "assets/slime.png": "a slime",
  [UPLOAD]: "a new torch",
  [ROOM]: `{"entities":{"slime":{"Look":{"texture":"slime.png"}}}}`,
};

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(join(tmpdir(), "asset-files-"));
  for (const [file, text] of Object.entries(files)) {
    fs.mkdirSync(dirname(join(root, file)), { recursive: true });
    fs.writeFileSync(join(root, file), text);
  }
});
afterEach(() => fs.rmSync(root, { recursive: true }));

const at = (path: string) => join(root, path);
const read = (path: string) => (fs.existsSync(at(path)) ? fs.readFileSync(at(path), "utf8") : null);

function open(ownerOf?: ProjectDisk["ownerOf"]) {
  const documents = new Map([[ROOM, parseDocument(files[ROOM]!, ROOM, registry)]]);
  const disk: ProjectDisk = {
    // Like the session's: dot folders are not listed.
    list: () =>
      (fs.readdirSync(root, { recursive: true, withFileTypes: true }) as fs.Dirent[])
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name).slice(root.length + 1))
        .filter((path) => !path.startsWith(".")),
    unsaved: () => new Set(),
    saved: () => ({ documents, data: new Map() }),
    version: read,
    isOther(from, to) {
      if (!fs.existsSync(at(to))) return false;
      return fs.statSync(at(from)).ino !== fs.statSync(at(to)).ino;
    },
    sameName: (path) => path.toLowerCase(),
    rename: (from, to) => fs.renameSync(at(from), at(to)),
    mkdir: (folder) => void fs.mkdirSync(at(folder), { recursive: true }),
    removeEmptyFolder(folder) {
      if (fs.existsSync(at(folder)) && fs.readdirSync(at(folder)).length === 0) {
        fs.rmdirSync(at(folder));
      }
    },
    ...(ownerOf && { ownerOf }),
  };
  return new EditSession({
    registry,
    documents,
    disk,
  });
}

const add = (to: string, from = UPLOAD) => ({ files: [{ from, to }] });

const failure = (fn: () => unknown): CommandError => {
  try {
    fn();
  } catch (error) {
    if (error instanceof CommandError) return error;
    throw error;
  }
  throw new Error("expected a CommandError");
};

test("an uploaded file moves into the assets folder, and undo and redo move it back and forth", () => {
  const session = open();
  session.run("asset.add", add("assets/props/torch.png"), "user:a");
  expect(read("assets/props/torch.png")).toBe("a new torch");
  expect(read(UPLOAD)).toBeNull();
  expect(session.history.at(-1)?.moves).toEqual([{ from: UPLOAD, to: "assets/props/torch.png" }]);

  session.undo("user:a");
  expect(read(UPLOAD)).toBe("a new torch");
  expect(fs.existsSync(at("assets/props"))).toBe(false);
  session.redo("user:a");
  expect(read("assets/props/torch.png")).toBe("a new torch");
});

test("adding never replaces a file", () => {
  const session = open();
  const error = failure(() => session.run("asset.add", add("assets/torch.png"), "user:a"));
  expect(error.code).toBe("TARGET_EXISTS");
  expect(read("assets/torch.png")).toBe("the old torch");
  expect(read(UPLOAD)).toBe("a new torch");
  expect(session.history).toEqual([]);
});

test("several files are one step, and no two of them can become the same file", () => {
  const session = open();
  const second = ".takten/files/up2/torch.png";
  fs.mkdirSync(dirname(at(second)));
  fs.writeFileSync(at(second), "another torch");
  const both = (to: string) => ({
    files: [
      { from: UPLOAD, to: "assets/fire/torch.png" },
      { from: second, to },
    ],
  });
  for (const same of ["assets/fire/torch.png", "assets/fire/Torch.png"]) {
    expect(failure(() => session.run("asset.add", both(same), "user:a")).code).toBe(
      "TARGET_EXISTS",
    );
  }
  expect(read(UPLOAD)).toBe("a new torch");
  expect(read(second)).toBe("another torch");

  session.run("asset.add", both("assets/fire/torch-2.png"), "user:a");
  const now = () => [read("assets/fire/torch.png"), read("assets/fire/torch-2.png")];
  expect(now()).toEqual(["a new torch", "another torch"]);
  session.undo("user:a");
  expect(now()).toEqual([null, null]);
  session.redo("user:a");
  expect(now()).toEqual(["a new torch", "another torch"]);
});

test("adding and deleting refuse what is not a plain file of the assets folder", () => {
  const session = open();
  const refused = [
    ["asset.add", add("src/torch.png")],
    ["asset.add", add("assets/../torch.png")],
    ["asset.add", add("/tmp/torch.png")],
    ["asset.add", add("assets/room.scene")],
    ["asset.add", add("assets/slime-2.png", "assets/slime.png")],
    ["asset.add", add("assets/session.json", ".takten/files/../session.json")],
    ["asset.delete", { file: ROOM, to: ".takten/files/x/room.scene" }],
    ["asset.delete", { file: "assets/torch.png", to: "assets/old/torch.png" }],
  ] as const;
  for (const [name, input] of refused) {
    const { code } = failure(() => session.run(name, input, "user:a"));
    expect({ name, input, code }).toEqual({
      name,
      input,
      code: expect.stringMatching(/^(?:INVALID_INPUT|NOT_ALLOWED)$/),
    });
  }
  expect(session.history).toEqual([]);
});

test("deleting a used file names every place that uses it and deletes nothing", () => {
  const session = open();
  const error = failure(() =>
    session.run(
      "asset.delete",
      { file: "assets/slime.png", to: ".takten/files/d1/slime.png" },
      "user:a",
    ),
  );
  expect(error.code).toBe("NOT_ALLOWED");
  expect(error.issues).toEqual([
    { file: ROOM, path: "/entities/slime/Look/texture", message: "names assets/slime.png" },
  ]);
  expect(read("assets/slime.png")).toBe("a slime");
});

test("a file that was added stays while something names it, also on undo", () => {
  const session = open();
  session.run("asset.add", add("assets/props/torch.png"), "user:a");
  const use = { file: ROOM, entity: "slime", component: "Look" };
  session.run("component.set", { ...use, fields: { texture: "props/torch.png" } }, "user:b");
  const error = failure(() => session.undo("user:a"));
  expect(error.code).toBe("CONFLICT");
  expect(error.issues).toEqual([
    { file: ROOM, path: "/entities/slime/Look/texture", message: "names assets/props/torch.png" },
  ]);
  expect(read("assets/props/torch.png")).toBe("a new torch");
  session.undo("user:b");
  session.undo("user:a");
  expect(read(UPLOAD)).toBe("a new torch");
});

test("an unused file that was deleted comes back with undo, byte for byte", () => {
  const session = open();
  session.run(
    "asset.delete",
    { file: "assets/torch.png", to: ".takten/files/d1/torch.png" },
    "user:a",
  );
  expect(read("assets/torch.png")).toBeNull();
  session.undo("user:a");
  expect(read("assets/torch.png")).toBe("the old torch");
  expect(fs.existsSync(at(".takten/files/d1"))).toBe(false);
});

test("a file that an import made can be neither deleted nor brought back over its place", () => {
  const owned = "it is made from art/hero.aseprite and has its name from there";
  const session = open((file) => (file === "assets/torch.png" ? owned : undefined));
  const error = failure(() =>
    session.run(
      "asset.delete",
      { file: "assets/torch.png", to: ".takten/files/d1/torch.png" },
      "user:a",
    ),
  );
  expect(error.code).toBe("NOT_ALLOWED");
  expect(error.message).toContain(owned);
  expect(read("assets/torch.png")).toBe("the old torch");
});

const DELETED = ".takten/files/d1/torch.png";
const remove = { file: "assets/torch.png", to: DELETED };
const ADDED = "assets/props/torch.png";

/** Steps after which the next undo or redo would take `file` out of the assets folder. */
const leaving = [
  {
    what: "undoing an added file",
    file: ADDED,
    travel: "undo",
    start: (session: EditSession) => session.run("asset.add", add(ADDED), "user:a"),
  },
  {
    what: "deleting a file again",
    file: "assets/torch.png",
    travel: "redo",
    start(session: EditSession) {
      session.run("asset.delete", remove, "user:a");
      session.undo("user:a");
    },
  },
] as const;

for (const { what, file, travel, start } of leaving) {
  test(`${what} is refused if somebody has changed it on disk since`, () => {
    const session = open();
    start(session);
    const before = read(file);
    fs.writeFileSync(at(file), "painted over");
    const error = failure(() => session[travel]("user:a"));
    expect(error.code).toBe("FILE_CHANGED");
    expect(error.issues).toMatchObject([{ file }]);
    expect(read(file)).toBe("painted over");
    fs.writeFileSync(at(file), before!);
    session[travel]("user:a");
    expect(read(file)).toBeNull();
  });

  test(`${what} names it if it is not on disk any more`, () => {
    const session = open();
    start(session);
    fs.rmSync(at(file));
    const error = failure(() => session[travel]("user:a"));
    expect(error.code).toBe("NOT_FOUND");
    expect(error.issues).toMatchObject([{ file }]);
  });
}

test("a file that somebody put in the place of a deleted one stays when undo would bring that back", () => {
  const session = open();
  session.run("asset.delete", remove, "user:a");
  fs.writeFileSync(at("assets/torch.png"), "another torch");
  const error = failure(() => session.undo("user:a"));
  expect(error.code).toBe("TARGET_EXISTS");
  expect(error.issues).toMatchObject([{ file: "assets/torch.png" }]);
  expect(read("assets/torch.png")).toBe("another torch");
  expect(read(DELETED)).toBe("the old torch");
  fs.rmSync(at("assets/torch.png"));
  session.undo("user:a");
  expect(read("assets/torch.png")).toBe("the old torch");
});

test("a file that somebody put in the place of an added one stays when redo would add that again", () => {
  const session = open();
  session.run("asset.add", add(ADDED), "user:a");
  session.undo("user:a");
  fs.mkdirSync(dirname(at(ADDED)));
  fs.writeFileSync(at(ADDED), "another torch");
  const error = failure(() => session.redo("user:a"));
  expect(error.code).toBe("TARGET_EXISTS");
  expect(error.issues).toMatchObject([{ file: ADDED }]);
  expect(read(ADDED)).toBe("another torch");
  expect(read(UPLOAD)).toBe("a new torch");
});

test("a waiting file that has changed or is gone does not come back as the old one", () => {
  const session = open();
  session.run("asset.delete", remove, "user:a");
  const refused = (code: string) => {
    const error = failure(() => session.undo("user:a"));
    expect(error.code).toBe(code as typeof error.code);
    expect(error.issues).toMatchObject([{ file: "assets/torch.png" }]);
    expect(read("assets/torch.png")).toBeNull();
    expect(session.canUndo("user:a")).toBe(true);
  };
  fs.writeFileSync(at(DELETED), "something else");
  refused("FILE_CHANGED");
  fs.rmSync(at(DELETED));
  refused("NOT_FOUND");
});

test("of several files none moves if one of them has changed on disk", () => {
  const session = open();
  const second = ".takten/files/up2/torch.png";
  fs.mkdirSync(dirname(at(second)));
  fs.writeFileSync(at(second), "another torch");
  const both = [...add(ADDED).files, ...add("assets/lamp.png", second).files];
  session.run("asset.add", { files: both }, "user:a");
  fs.writeFileSync(at("assets/lamp.png"), "painted over");
  const error = failure(() => session.undo("user:a"));
  expect(error.issues.map((issue) => issue.file)).toEqual(["assets/lamp.png"]);
  expect([read(ADDED), read("assets/lamp.png")]).toEqual(["a new torch", "painted over"]);
});

test("a file can be deleted to where another one has waited before", () => {
  const session = open();
  session.run("asset.delete", remove, "user:a");
  session.undo("user:a");
  fs.writeFileSync(at("assets/torch.png"), "painted over");
  session.run("asset.delete", remove, "user:a");
  session.undo("user:a");
  expect(read("assets/torch.png")).toBe("painted over");
});

test("a file stays while a document on disk names it, also if the one in the session does not any more", () => {
  const session = open();
  session.run(
    "component.set",
    { file: ROOM, entity: "slime", component: "Look", fields: { texture: "torch.png" } },
    "user:a",
  );
  const slime = { file: "assets/slime.png", to: ".takten/files/d1/slime.png" };
  const error = failure(() => session.run("asset.delete", slime, "user:a"));
  expect(error.code).toBe("UNSAVED_FILE");
  expect(error.issues).toEqual([
    { file: ROOM, path: "/entities/slime/Look/texture", message: "names assets/slime.png" },
  ]);
  expect(read("assets/slime.png")).toBe("a slime");
});
