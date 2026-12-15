import { expect, test } from "bun:test";
import { formatOwnedReasonEn, type OwnedFileInfo } from "@takten/build";
import { CommandError, EditSession, type ProjectDisk } from "@takten/commands";
import { ComponentRegistry, DocumentError, resolveDocument, parseDocument } from "@takten/scene";
import { authoring } from "@takten/sprite/authoring";
import { authoring as transform } from "@takten/transform/authoring";

import { issueReason } from "./issues";
import { t } from "./messages";
import { formatOwnedFile, ownedActionLabel } from "./messages/assets";

const registry = new ComponentRegistry({ names: { layer: ["ground"] } }).use(transform, authoring);

const hasCjk = (text: string) => /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text);
const isEnglish = (text: string) => text.length > 0 && !hasCjk(text);

/** The scene package words these, so they can change without anybody thinking of the editor. */
test("what the scene package finds wrong is said in the language of the editor", () => {
  const messagesOf = (entities: object, file = "a.scene"): string[] => {
    const text = JSON.stringify(file.endsWith(".prefab") ? { root: "a", entities } : { entities });
    try {
      const document = parseDocument(text, file, registry);
      return resolveDocument(new Map([[file, document]]), registry, file).diagnostics.map(
        ({ message }) => message,
      );
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      return error.issues.map(({ message }) => message);
    }
  };
  const broken: object[] = [
    { a: { Transform2D: { x: "far" } } },
    { a: { Sprite: { alpha: 7 } } },
    { a: { Sprite: { tint: "red" } } },
    { a: { Sprite: { layer: "sky" } } },
    { a: { Sprite: { weight: 1 } } },
    { a: { Nothing: {} } },
    { a: { prefab: "prefabs/gone" } },
    { a: { parent: "gone" } },
    { a: { parent: "b" }, b: { parent: "a" } },
    { "big barrel": {} },
  ];
  const prefabs: object[] = [
    { a: { parent: "b" }, b: { parent: "a" } },
    { a: {}, b: {} },
  ];
  const all = [
    ...broken.map((entities) => [entities, undefined] as const),
    ...prefabs.map((entities) => [entities, "a.prefab"] as const),
  ];
  for (const [entities, file] of all) {
    const messages = messagesOf(entities, file);
    expect([entities, messages.length > 0]).toEqual([entities, true]);
    for (const message of messages) {
      const reason = issueReason({ message });
      expect([reason, isEnglish(reason), reason !== message]).toEqual([reason, true, true]);
    }
  }
});

test("why files cannot be added, deleted or taken back is said without the path where they wait", () => {
  const ROOM = "room.scene";
  const [file, to] = ["assets/a.png", ".takten/files/1/a.png"];
  const sprite = `{"entities":{"a":{"Sprite":{"texture":"a.png"}}}}`;
  const documentsOf = (text: string) => new Map([[ROOM, parseDocument(text, ROOM, registry)]]);
  const [using, empty] = [documentsOf(sprite), documentsOf(`{"entities":{}}`)];

  function open(documents: typeof using, saved = documents) {
    const disk = new Map([[file, "a picture"]]);
    const project: ProjectDisk = {
      list: () => [...disk.keys()].filter((path) => !path.startsWith(".")),
      unsaved: () => new Set(),
      saved: () => ({ documents: saved, data: new Map() }),
      version: (path) => disk.get(path) ?? null,
      isOther: (_from, path) => disk.has(path),
      rename(from, path) {
        disk.set(path, disk.get(from)!);
        disk.delete(from);
      },
      mkdir() {},
      removeEmptyFolder() {},
    };
    const session = new EditSession({ registry, documents, assetsDir: "assets", disk: project });
    return { disk, session };
  }
  const reasonsOf = (action: () => unknown): string[] => {
    try {
      action();
    } catch (error) {
      if (error instanceof CommandError) return error.issues.map(issueReason);
      throw error;
    }
    throw new Error("it was not refused");
  };
  const remove = ({ session }: ReturnType<typeof open>) =>
    session.run("asset.delete", { file, to }, "user:a");

  expect(reasonsOf(() => remove(open(using)))).toEqual([`Uses ${file}`]);
  expect(reasonsOf(() => remove(open(empty, using)))).toEqual([`Uses ${file}`]);

  const waiting = open(empty);
  remove(waiting);
  const undo = () => waiting.session.undo("user:a");
  waiting.disk.set(to, "another picture");
  expect(reasonsOf(undo)).toEqual(["Its backup was modified later and was not restored"]);
  waiting.disk.delete(to);
  expect(reasonsOf(undo)).toEqual(["Its backup is no longer on disk and cannot be restored"]);

  const back = open(empty);
  remove(back);
  back.session.undo("user:a");
  const redo = () => back.session.redo("user:a");
  back.disk.set(file, "another picture");
  expect(reasonsOf(redo)).toEqual(["Contents changed later; file was not moved"]);
  back.disk.delete(file);
  expect(reasonsOf(redo)).toEqual(["File no longer exists on disk"]);
});

test("why a file cannot have a path is said in the language of the editor", () => {
  const [ROOM, HALL] = ["room.scene", "hall.scene"];
  const documents = new Map(
    [ROOM, HALL].map((file) => [file, parseDocument(`{"entities":{}}`, file, registry)]),
  );
  const [waiting, other, picture] = [
    ".takten/files/1/a.png",
    ".takten/files/2/a.png",
    "assets/a.png",
  ];
  const open = (files: readonly string[], edited: readonly string[] = []) => {
    const disk: ProjectDisk = {
      list: () => files,
      unsaved: () => new Set(edited),
      saved: () => ({ documents, data: new Map() }),
      version: () => "1",
      isOther: () => true,
      rename() {},
      mkdir() {},
      removeEmptyFolder() {},
    };
    return new EditSession({ registry, documents, assetsDir: "assets", disk });
  };
  const reasonsOf = (session: EditSession, name: string, input: object): string[] => {
    try {
      session.run(name, input as never, "user:a");
    } catch (error) {
      if (error instanceof CommandError) return error.issues.map(issueReason);
      throw error;
    }
    throw new Error("it was not refused");
  };
  const one = { files: [{ from: waiting, to: picture }] };
  const two = { files: [...one.files, { from: other, to: picture }] };
  const rename = { from: ROOM, to: HALL };
  expect(reasonsOf(open([picture]), "asset.add", one)).toEqual([
    "A file or folder already exists at this path",
  ]);
  expect(reasonsOf(open([]), "asset.add", two)).toEqual(["Two files would share this name"]);
  const odd = { files: [{ from: waiting, to: "assets/a#2.png" }] };
  expect(reasonsOf(open([]), "asset.add", odd)).toEqual([
    "Cannot store this path in a scene: cannot contain # or start with prefixes like fx: inside assets",
  ]);
  expect(reasonsOf(open([]), "asset.rename", rename)).toEqual([
    "A file or folder already exists at this path",
  ]);
  expect(reasonsOf(open([], [ROOM]), "asset.rename", rename)).toEqual(["Has unsaved changes"]);
});

test("a file that came into a folder since is named when undo would rename the folder with it", () => {
  const files = ["assets/foes/a.png"];
  const disk: ProjectDisk = {
    list: () => files,
    unsaved: () => new Set(),
    saved: () => ({ documents: new Map(), data: new Map() }),
    version: () => "1",
    isOther: (from, to) => from.toLowerCase() !== to.toLowerCase() && files.includes(to),
    rename(from, to) {
      files.forEach((file, i) => {
        if (file.startsWith(from)) files[i] = to + file.slice(from.length);
      });
    },
    mkdir() {},
    removeEmptyFolder() {},
  };
  const session = new EditSession({ registry, documents: new Map(), assetsDir: "assets", disk });
  session.run("asset.rename", { from: "assets/foes", to: "assets/Foes" }, "user:a");
  files.push("assets/Foes/new.png");
  let refused: unknown;
  try {
    session.undo("user:a");
  } catch (error) {
    refused = error;
  }
  const { issues } = refused as CommandError;
  expect(issues.map((issue) => [issue.file, issueReason(issue)])).toEqual([
    [
      "assets/Foes/new.png",
      "Added to this folder later; renaming the folder would change its path too",
    ],
  ]);
  expect(files).toEqual(["assets/Foes/a.png", "assets/Foes/new.png"]);
});

test("what commands refuse is said in the language of the editor, with or without a place", () => {
  const [ROOM, BOX] = ["room.scene", "prefabs/box.prefab"];
  const texts = {
    [ROOM]: { entities: { barrel: {}, crate: { prefab: "prefabs/box" } } },
    [BOX]: { root: "box", entities: { box: {}, lid: { parent: "box" } } },
  };
  const documents = new Map(
    Object.entries(texts).map(([file, doc]) => [
      file,
      parseDocument(JSON.stringify(doc), file, registry),
    ]),
  );
  const session = new EditSession({ registry, documents, assetsDir: "assets" });
  const reasonsOf = (name: string, input: object): string[] => {
    try {
      session.run(name, input as never, "user:a");
    } catch (error) {
      if (!(error instanceof CommandError)) throw error;
      return error.issues.length > 0 ? error.issues.map(issueReason) : [issueReason(error)];
    }
    throw new Error(`${name} was not refused`);
  };
  const refused = [
    reasonsOf("entity.rename", { file: ROOM, entity: "barrel", to: "barrel!" }),
    reasonsOf("entity.create", { file: ROOM, entity: "big barrel" }),
    reasonsOf("entity.rename", { file: ROOM, entity: "crate/lid", to: "top" }),
    reasonsOf("entity.delete", { file: BOX, entity: "box" }),
    reasonsOf("asset.rename", { from: "assets/a", to: "assets/a/b" }),
  ];
  for (const reasons of refused) {
    for (const reason of reasons) expect([reason, isEnglish(reason)]).toEqual([reason, true]);
  }
});

test("rename and undo refusal reasons from session and disk checks are translated cleanly", () => {
  const messages = [
    "has an unanswered conflict",
    "is read-only",
    "is not a writable file",
    "is no longer on disk",
    "file is no longer on disk",
    'names both the old and the new path ("slime.png" and "blob.png")',
    "expected assets/slime.png here",
    'expected key "slime.png" here',
    "not valid JSON: SyntaxError: Unexpected end of JSON input",
  ];
  for (const message of messages) {
    const reason = issueReason({ message });
    expect([message, reason, isEnglish(reason), reason !== message]).toEqual([
      message,
      reason,
      true,
      true,
    ]);
  }
});

test("has unsaved visual edits and all structured OwnedFileInfo reasons translate cleanly in English", () => {
  expect(issueReason({ message: "has unsaved visual edits" })).toBe("Has unsaved changes");

  const samples: readonly OwnedFileInfo[] = [
    { kind: "tables", schemaFile: "src/balance/tables.ts" },
    { kind: "i18n", configFile: "takten.json" },
    { kind: "override", target: "wechat", configFile: "takten.json" },
    { kind: "compliance-alias", target: "douyin", configFile: "takten.json" },
    { kind: "subpackage-entry", subpackage: "chapter2", configFile: "takten.json" },
    { kind: "generated-from", source: "art/hero.aseprite", tool: "aseprite" },
    { kind: "generated-from", source: "maps", tool: "maps" },
    { kind: "source-of-generated", tool: "aseprite" },
    { kind: "source-of-generated", tool: "maps" },
    { kind: "referenced-by-map", folder: "maps" },
  ];

  for (const info of samples) {
    const formatted = formatOwnedFile(info);
    expect(isEnglish(formatted.label)).toBe(true);
    expect(isEnglish(formatted.reason)).toBe(true);

    const english = formatOwnedReasonEn(info);
    const localized = issueReason({ message: english });
    expect(localized).toBe(formatted.reason);
    expect(isEnglish(localized)).toBe(true);
  }

  expect(formatOwnedFile({ kind: "tables", schemaFile: "src/balance/tables.ts" }).jumpFile).toBe(
    "src/balance/tables.ts",
  );
  expect(formatOwnedFile({ kind: "i18n", configFile: "takten.json" }).jumpFile).toBe("takten.json");
  expect(
    formatOwnedFile({ kind: "generated-from", source: "art/hero.aseprite", tool: "aseprite" })
      .jumpFile,
  ).toBeUndefined();
  expect(
    formatOwnedFile({ kind: "generated-from", source: "maps", tool: "maps" }).jumpFile,
  ).toBeUndefined();
  expect(formatOwnedFile({ kind: "generated-from", source: "src/gen.ts" }).jumpFile).toBe(
    "src/gen.ts",
  );

  const renameLabel = ownedActionLabel(t.assets.rename, "Managed by src/tables.ts");
  const deleteLabel = ownedActionLabel(t.assets.delete, "Managed by src/tables.ts");
  expect(renameLabel).toBe("Rename: Managed by src/tables.ts");
  expect(deleteLabel).toBe("Delete: Managed by src/tables.ts");
  expect(renameLabel).not.toBe(deleteLabel);

  expect(t.assets.kinds.tables).toBe("Tables");
  expect(t.assets.kinds.i18n).toBe("I18n Catalogs");
});
