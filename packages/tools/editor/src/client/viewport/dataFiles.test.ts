import { expect, test } from "bun:test";
import type { DataObject } from "@takten/commands";
import type { App } from "@takten/core";

import type { EditorService } from "../editor";
import { AppDataFiles } from "./dataFiles";

test("an app gets the files it cannot load from disk, then every change, under their asset names", () => {
  const applied: unknown[] = [];
  const [saved, unsaved, outside]: DataObject[] = [{ a: 1 }, { b: 1 }, { c: 1 }];
  const state = {
    data: new Map([
      ["assets/saved.map.json", saved],
      ["assets/unsaved.map.json", unsaved],
      ["notes.map.json", outside],
      ["assets/walk.clip.json", {}],
    ]),
    status: { unsaved: ["assets/unsaved.map.json", "notes.map.json"], conflicts: [] },
  };
  const editor = {
    connection: { state },
    extensions: {
      state: {
        dataFiles: [
          {
            suffix: ".map.json",
            apply: (_: App, path: string, content: unknown) => applied.push([path, content]),
          },
          {
            suffix: ".clip.json",
            compiled: true,
            apply: (_: App, path: string) => applied.push(path),
          },
        ],
      },
    },
    assetPathOf: (file: string) => (file.startsWith("assets/") ? file.slice(7) : null),
  };
  const files = new AppDataFiles(editor as unknown as EditorService, {} as App);
  files.sync();
  expect(applied).toEqual([["unsaved.map.json", unsaved], "walk.clip.json"]);
  files.sync();
  expect(applied).toHaveLength(2);
  state.data = new Map(state.data).set("assets/saved.map.json", { a: 2 });
  files.sync();
  expect(applied.slice(2)).toEqual([["saved.map.json", { a: 2 }]]);
});

test("AppDataFiles defers compiled and unsaved data files in unloaded subpackages until syncSubpackage", () => {
  const applied: string[] = [];
  const removed: string[] = [];
  const loadedSubpackages = new Set<string>();
  const heroSkinset: DataObject = { parts: {} };
  const state = {
    data: new Map<string, DataObject>([
      ["assets/hero/hero.skinset.json", heroSkinset],
      ["assets/enemies/slime.skinset.json", { parts: {} }],
      ["assets/enemies/ghost.skinset.json", { parts: {} }],
    ]),
    status: { unsaved: [] as string[], conflicts: [] as { readonly file: string }[] },
  };
  const editor = {
    connection: { state },
    extensions: {
      state: {
        dataFiles: [
          {
            suffix: ".skinset.json",
            compiled: true,
            apply: (_: App, path: string) => applied.push(path),
            remove: (_: App, path: string) => removed.push(path),
          },
        ],
      },
    },
    assetPathOf: (file: string) => (file.startsWith("assets/") ? file.slice(7) : null),
  };
  const files = new AppDataFiles(editor as unknown as EditorService, {} as App, false, {
    subpackageOf: (path) => (path.startsWith("enemies/") ? "enemies" : undefined),
    isSubpackageLoaded: (pkg) => loadedSubpackages.has(pkg),
  });

  files.sync();
  expect(applied).toEqual(["hero/hero.skinset.json"]);

  // Deleting a deferred file before its subpackage loads never invokes remove().
  state.data = new Map([
    ["assets/hero/hero.skinset.json", heroSkinset],
    ["assets/enemies/slime.skinset.json", { parts: { body: { texture: "enemies/slime.png" } } }],
  ]);
  files.sync();
  expect(removed).toEqual([]);
  expect(applied).toEqual(["hero/hero.skinset.json"]);

  // Once the subpackage loads, deferred files flush with their latest session content.
  loadedSubpackages.add("enemies");
  files.syncSubpackage("enemies");
  expect(applied).toEqual(["hero/hero.skinset.json", "enemies/slime.skinset.json"]);
});
