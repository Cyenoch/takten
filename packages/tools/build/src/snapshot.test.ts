import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, realpathSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { ENGINE_ROOT, loadProject } from "@takten/tools-host";
import { Effect, Fiber } from "effect";

import {
  BuildServiceKey,
  captureBuildInputs,
  installedInputHashes,
  projectInputRevision,
  savedBuildInputs,
} from "./index";

let temp: string;
let root: string;
beforeEach(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-input-test-"));
  root = join(temp, "game");
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "snapshot" }));
  await Bun.write(join(root, "src/main.ts"), "export const x = 0;");
  await Bun.write(join(root, "assets/lazy.bin"), "old");
});
afterEach(() => rm(temp, { recursive: true, force: true }));

async function checkStagedImport(input: string) {
  const project = await loadProject(root);
  const saved = savedBuildInputs(project);
  const installed = installedInputHashes(root);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root);
        const staged = yield* view.host.project.current;
        expect(view.receipt).toEqual(saved.receipt);
        yield* Effect.promise(async () => {
          await Bun.write(input, 'export const value = "new";');
          const output = await Bun.build({ entrypoints: [join(staged.root, "src/main.ts")] });
          expect(await output.outputs[0]!.text()).toContain('"old"');
        });
      }),
    ),
  );
  expect(saved.verify).toThrow(/stale.*value.js/);
  expect(installedInputHashes(root)).not.toEqual(installed);
  const changed = savedBuildInputs(project).receipt;
  expect(changed.revision).not.toBe(saved.receipt.revision);
  expect(changed.codeHash).not.toBe(saved.receipt.codeHash);
}

test("an isolated Bun install keeps a scoped package's private transitive dependency", async () => {
  await Bun.write(
    join(root, "package.json"),
    JSON.stringify({ dependencies: { "@scope/entry": "file:../entry" } }),
  );
  await Bun.write(join(root, "src/main.ts"), 'export { value } from "@scope/entry";');
  await Bun.write(
    join(temp, "entry/package.json"),
    JSON.stringify({
      name: "@scope/entry",
      version: "1.0.0",
      main: "index.js",
      dependencies: { "@scope/inner": "file:../inner" },
    }),
  );
  await Bun.write(join(temp, "entry/index.js"), 'export { value } from "@scope/inner";');
  await Bun.write(
    join(temp, "inner/package.json"),
    JSON.stringify({
      name: "@scope/inner",
      version: "1.0.0",
      main: "value.js",
    }),
  );
  await Bun.write(join(temp, "inner/value.js"), 'export const value = "old";');
  const install = Bun.spawnSync(
    [process.execPath, "install", "--offline", "--linker=isolated", "--ignore-scripts"],
    { cwd: root },
  );
  expect(install.exitCode, install.stderr.toString()).toBe(0);
  expect(existsSync(join(root, "node_modules/@scope/inner"))).toBeFalse();
  const entry = realpathSync(join(root, "node_modules/@scope/entry"));
  const saved = savedBuildInputs(await loadProject(root));
  await Bun.write(join(root, "node_modules/.bun/unrelated/node_modules/other/index.js"), "unused");
  saved.verify();
  await checkStagedImport(Bun.resolveSync("@scope/inner", entry));
});

test("relative imports outside the game keep shared dist files and local packages private", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    'export { value } from "../../dist-shared-shared/index.ts";',
  );
  const shared = join(temp, "dist-shared-shared");
  await Bun.write(join(shared, "index.ts"), 'export { value } from "./dist";');
  await Bun.write(join(shared, "dist/package.json"), '{"main":"dep.ts"}');
  await Bun.write(
    join(shared, "dist/dep.ts"),
    'import "../index"; export { value } from "local-pkg";',
  );
  await Bun.write(join(shared, "node_modules/local-pkg/package.json"), '{"main":"value.js"}');
  const input = join(shared, "node_modules/local-pkg/value.js");
  await Bun.write(input, 'export const value = "old";');
  const saved = savedBuildInputs(await loadProject(root));
  await Bun.write(join(shared, "unrelated.ts"), "unused");
  await Bun.write(join(shared, "node_modules/other/index.js"), "unused");
  saved.verify();
  await checkStagedImport(input);
  const current = savedBuildInputs(await loadProject(root));
  await rm(join(shared, "dist/dep.ts"));
  expect(current.verify).toThrow(/stale.*dist\/dep.ts/);
});

async function writePrivateTypes(dir: string, value: string) {
  const pkg = join(dir, "node_modules/@scope/private");
  await Bun.write(join(pkg, "package.json"), '{"name":"@scope/private"}');
  const declaration = join(pkg, "raw.d.ts");
  await Bun.write(declaration, `export type Value = "${value}";`);
  return declaration;
}

async function checkFrozenTypes(declaration: string, options: string[] = []) {
  function check(cwd: string) {
    const result = Bun.spawnSync(
      [
        join(dirname(ENGINE_ROOT), "node_modules/.bin/tsc"),
        "--noEmit",
        "--strict",
        ...options,
        "src/main.ts",
      ],
      { cwd },
    );
    expect(result.exitCode, result.stdout.toString() + result.stderr.toString()).toBe(0);
  }
  check(root);
  const project = await loadProject(root);
  const saved = savedBuildInputs(project);
  const installed = installedInputHashes(root);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root, undefined, { frozen: true });
        const staged = yield* view.host.project.current;
        yield* Effect.promise(() => Bun.write(declaration, "export {};"));
        check(staged.root);
      }),
    ),
  );
  const path = relative(root, declaration).replaceAll("\\", "/");
  expect(saved.verify).toThrow("stale input: " + path);
  expect(installedInputHashes(root).get(path)).not.toBe(installed.get(path));
  const changed = savedBuildInputs(project).receipt;
  expect(changed.revision).not.toBe(saved.receipt.revision);
  expect(changed.codeHash).not.toBe(saved.receipt.codeHash);
}

test("a shared module keeps its private type-only dependency in a frozen snapshot", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import { value } from "../../shared/native";
import type { Output } from "../../shared/types";
export const output: Output = value;`,
  );
  await Bun.write(join(temp, "shared/types.ts"), 'export type Output = "old";');
  await Bun.write(
    join(temp, "shared/native.ts"),
    `import type * as Raw from "@scope/private/raw";
export const value: Raw.Value = "old";`,
  );
  await checkFrozenTypes(await writePrivateTypes(join(temp, "shared"), "old"));
});

test.each(["types.d.ts", "types/index.d.ts", "types/api.d.ts"])(
  "a frozen snapshot resolves the shared declaration %s and its imports",
  async (file) => {
    await Bun.write(
      join(root, "src/main.ts"),
      `import type { Value } from "../../shared/types";
export const value: Value = "old";`,
    );
    const declaration = join(temp, "shared", file);
    if (file === "types/api.d.ts") {
      await Bun.write(join(temp, "shared/types/package.json"), '{"types":"api.d.ts"}');
    }
    if (file !== "types/index.d.ts") {
      await Bun.write(join(temp, "shared/types/index.ts"), 'export type Value = "wrong";');
    }
    await Bun.write(declaration, 'export type { Value } from "./raw.d.ts";');
    const raw = join(dirname(declaration), "raw.d.ts");
    await Bun.write(raw, 'export type Value = import("@scope/private/raw").Value;');
    await writePrivateTypes(join(temp, "shared"), "old");
    await checkFrozenTypes(raw);
  },
);

test("an unfinished type import keeps the declaration editable and tracks its valid imports", async () => {
  await Bun.write(join(root, "src/main.ts"), 'export type { Value } from "../../shared/types";');
  const partial = join(temp, "shared/types.d.ts");
  const valid = join(temp, "shared/valid.d.ts");
  await Bun.write(
    partial,
    'export type X = import(pkg); export type Value = import("./valid").Value;',
  );
  await Bun.write(valid, "export type Value = string;");
  const saved = savedBuildInputs(await loadProject(root));
  saved.verify();
  await Bun.write(valid, "export type Value = number;");
  expect(saved.verify).toThrow(/stale.*valid.d.ts/);
});

test("a shared declaration follows only leading triple-slash path references", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import type { Value } from "../../shared/types";
export const value: Value = "old";`,
  );
  await Bun.write(
    join(temp, "shared/types.d.ts"),
    `/* header */
/// <reference path="./common.d.ts" />
export type Value = CommonValue;
/// <reference path="./unused.d.ts" />`,
  );
  const declaration = join(temp, "shared/common.d.ts");
  await Bun.write(declaration, 'type CommonValue = "old";');
  const unused = join(temp, "shared/unused.d.ts");
  await Bun.write(unused, 'type CommonValue = "wrong";');
  const saved = savedBuildInputs(await loadProject(root));
  await Bun.write(unused, "export {};");
  saved.verify();
  await checkFrozenTypes(declaration);
});

test("a shared declaration follows a scoped triple-slash types reference", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import type { Value } from "../../shared/types";
export const value: Value = "old";`,
  );
  await Bun.write(
    join(temp, "shared/types.d.ts"),
    `/// <reference preserve="true" types='@scope/ambient' />
export type Value = CommonValue;`,
  );
  const types = join(temp, "shared/node_modules/@types/scope__ambient");
  await Bun.write(
    join(temp, "node_modules/@types/scope__ambient/index.d.ts"),
    'type CommonValue = "wrong";',
  );
  await Bun.write(join(types, "package.json"), '{"types":"api.d.ts"}');
  await Bun.write(join(types, "api.d.ts"), '/// <reference path="nested.d.ts" />');
  await Bun.write(join(types, "nested.d.ts"), '/// <reference types="shared-globals" />');
  const declaration = join(temp, "node_modules/@types/shared-globals/index.d.ts");
  await Bun.write(declaration, 'type CommonValue = "old";');
  await checkFrozenTypes(declaration, ["--typeRoots", "./types"]);
});

test("a frozen snapshot keeps both a shared JavaScript module and its declaration", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import { value } from "../../shared/value.js";
export const output: "old" = value;`,
  );
  const source = join(temp, "shared/value.js");
  await Bun.write(source, 'export const value = "old";');
  const declaration = join(temp, "shared/value.d.ts");
  await Bun.write(declaration, 'export declare const value: "old";');
  await checkFrozenTypes(declaration);
  await checkStagedImport(source);
});

test.each(["..", "src"])(
  "a frozen snapshot resolves a type-only package from the nearest %s/node_modules",
  async (folder) => {
    await Bun.write(
      join(root, "src/main.ts"),
      `import type * as Raw from "@scope/private/raw";
export const value: Raw.Value = "nearest";`,
    );
    if (folder === "src") await writePrivateTypes(temp, "wrong");
    await checkFrozenTypes(await writePrivateTypes(join(root, folder), "nearest"));
  },
);

test("a frozen snapshot keeps a hoisted @types package alongside its JavaScript library", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import type { Value } from "untyped-library";
export const value: Value = "old";`,
  );
  const library = join(temp, "node_modules/untyped-library");
  await Bun.write(join(library, "package.json"), '{"main":"index.js"}');
  await Bun.write(join(library, "index.js"), 'export const value = "old";');
  const types = join(temp, "node_modules/@types/untyped-library");
  await Bun.write(join(types, "package.json"), '{"types":"index.d.ts"}');
  const declaration = join(types, "index.d.ts");
  await Bun.write(declaration, 'export type Value = "old";');
  await checkFrozenTypes(declaration);
  expect(installedInputHashes(root).has("../node_modules/untyped-library/index.js")).toBeTrue();
});

test.each([
  ["raw", undefined, "raw.d.ts"],
  ["raw", { "./*": { types: "./*.d.ts" } }, "raw.d.ts"],
  ["raw", { "./*": "./other/*.d.ts", "./raw": "./exact.d.ts" }, "exact.d.ts"],
  ["raw", { "./*": [{ browser: "./other.js" }, "./*/*.d.ts"] }, "raw/raw.d.ts"],
  [
    "api/raw.js",
    {
      "./*": "./other/*.d.ts",
      "./api/*": "./other/*.d.ts",
      "./api/*.js": { import: { types: "./types/*.d.ts" } },
    },
    "types/raw.d.ts",
  ],
] as const)(
  "a nearer scoped @types subpath %s with exports %j takes priority over a hoisted declaration",
  async (subpath, exports, entry) => {
    await Bun.write(
      join(root, "src/main.ts"),
      `import type { Value } from "@scope/private/${subpath}";
export const value: Value = "nearest";`,
    );
    const hoisted = await writePrivateTypes(temp, "wrong");
    if (subpath === "api/raw.js") {
      await Bun.write(join(dirname(hoisted), "api/raw.d.ts"), 'export type Value = "wrong";');
    }
    const types = join(root, "src/node_modules/@types/scope__private");
    await Bun.write(join(types, "package.json"), JSON.stringify({ exports }));
    const declaration = join(types, entry);
    await Bun.write(declaration, 'export type Value = "nearest";');
    await checkFrozenTypes(declaration);
  },
);

test.each(['{"types":"api.d.ts"}', '{"exports":{".":{"types":"./api.d.ts"}}}'])(
  "a package's own types in %s take priority over @types in the same node_modules",
  async (manifest) => {
    await Bun.write(
      join(root, "src/main.ts"),
      `import type { Value } from "typed-library";
export const value: Value = "own";`,
    );
    const library = join(temp, "node_modules/typed-library");
    await Bun.write(join(library, "package.json"), manifest);
    const declaration = join(library, "api.d.ts");
    await Bun.write(declaration, 'export type Value = "own";');
    const fallback = join(temp, "node_modules/@types/typed-library");
    await Bun.write(join(fallback, "package.json"), "{}");
    const unused = join(fallback, "index.d.ts");
    await Bun.write(unused, 'export type Value = "wrong";');
    const saved = savedBuildInputs(await loadProject(root));
    await Bun.write(unused, "export {};");
    saved.verify();
    await checkFrozenTypes(declaration);
  },
);

test("an editor buffer can introduce a shared module and a previously unused direct package", async () => {
  const direct = join(root, "node_modules/direct/value.js");
  await Bun.write(join(root, "node_modules/direct/package.json"), '{"main":"value.js"}');
  await Bun.write(direct, "export const a = 1;");
  const external = join(temp, "shared/index.ts");
  await Bun.write(external, "export const b = 2;");
  const saved = savedBuildInputs(await loadProject(root));
  const select = Effect.succeed({
    source: "session" as const,
    revision: "r1",
    diskRevision: saved.receipt.revision,
    files: { "src/main.ts": 'export { a } from "direct"; export { b } from "../../shared";' },
    deleted: [],
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root, select);
        const staged = yield* view.host.project.current;
        yield* Effect.promise(async () => {
          await rm(external);
          await rm(direct);
          const output = await Bun.build({ entrypoints: [join(staged.root, "src/main.ts")] });
          expect(output.success).toBeTrue();
        });
      }),
    ),
  );
  expect(saved.verify).toThrow(/stale.*direct\/value.js/);
});

test("console edits and demo writes do not invalidate saved or staged game inputs", async () => {
  await Bun.write(join(root, "tsconfig.json"), '{"extends":"./config/base.json"}');
  await Bun.write(join(root, "config/base.json"), '{"compilerOptions":{"strict":true}}');
  const project = await loadProject(root);
  const saved = savedBuildInputs(project);
  await Bun.write(join(root, "admin/web/main.tsx"), "unfinished");
  await Bun.write(join(root, "admin/demo.sqlite"), "old");
  const select = Effect.promise(async () => {
    await Bun.write(join(root, "admin/demo.sqlite"), "new");
    await Bun.write(join(root, "admin/demo.sqlite-wal"), "wal");
    await Bun.write(join(root, "admin/bun.lock"), "lock");
    return {
      source: "session" as const,
      revision: "r1",
      diskRevision: saved.receipt.revision,
      files: { "admin/web/main.tsx": "unsaved" },
      deleted: ["admin/demo.sqlite"],
    };
  });
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root, select);
        const staged = yield* view.host.project.current;
        expect(existsSync(join(staged.root, "admin"))).toBeFalse();
        expect(view.modified).toEqual([]);
        expect(view.receipt).toEqual({ ...saved.receipt, source: "session", revision: "r1" });
      }),
    ),
  );
  saved.verify();
  expect(savedBuildInputs(project).receipt).toEqual(saved.receipt);
  expect(projectInputRevision(root, new Map([["admin/web/main.tsx", "edit"]]))).toBe(
    projectInputRevision(root, new Map()),
  );
});

test("a staged server can import the shared admin contract and detects stale contract bytes", async () => {
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "server", server: {} }));
  await Bun.write(
    join(root, "src/server/main.ts"),
    'import { version } from "../../admin/api/src/contract"; console.log(version);',
  );
  const contract = join(root, "admin/api/src/contract.ts");
  await Bun.write(contract, 'export const version = "contract-v1";');
  const saved = savedBuildInputs(await loadProject(root));
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root);
        const build = yield* view.host.service(BuildServiceKey);
        yield* Effect.promise(() => Bun.write(contract, 'export const version = "contract-v2";'));
        const report = yield* build.runServer("server");
        const code = yield* Effect.promise(() => Bun.file(join(report.outDir, "server.js")).text());
        expect(code).toContain("contract-v1");
      }),
    ),
  );
  expect(saved.verify).toThrow(/stale.*admin\/api\/src\/contract/);
});

test.each(["../tsconfig.json", "..\\tsconfig.json"])(
  "the staged server keeps the compiler settings inherited from %s",
  async (parent) => {
    await Bun.write(join(root, "takten.json"), JSON.stringify({ name: "server", server: {} }));
    await Bun.write(
      join(root, "src/server/main.ts"),
      'import { realm } from "../../admin/api/src/contract"; console.log(realm);',
    );
    await Bun.write(
      join(root, "admin/api/src/contract.ts"),
      'export { realm } from "@settings/target";',
    );
    await Bun.write(join(root, "admin/api/src/east.ts"), 'export const realm = "realm-east";');
    await Bun.write(join(root, "admin/api/src/west.ts"), 'export const realm = "realm-west";');
    await Bun.write(join(root, "admin/api/tsconfig.json"), JSON.stringify({ extends: parent }));
    const settings = join(root, "admin/base.json");
    await Bun.write(
      join(root, "admin/tsconfig.json"),
      `{ /* shared */ "extends":${JSON.stringify(settings)}, }`,
    );
    const select = (realm: string) =>
      Bun.write(
        settings,
        JSON.stringify({
          compilerOptions: { paths: { "@settings/target": ["./api/src/" + realm] } },
        }),
      );
    await select("east");
    const project = await loadProject(root);
    const saved = savedBuildInputs(project);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* captureBuildInputs(root);
          expect(view.receipt).toEqual(saved.receipt);
          const build = yield* view.host.service(BuildServiceKey);
          yield* Effect.promise(() => select("west"));
          const report = yield* build.runServer("server");
          const code = yield* Effect.promise(() =>
            Bun.file(join(report.outDir, "server.js")).text(),
          );
          expect(code).toContain("realm-east");
        }),
      ),
    );
    expect(saved.verify).toThrow(/stale.*admin\/base.json/);
    const next = savedBuildInputs(project).receipt;
    expect(next.revision).not.toBe(saved.receipt.revision);
    expect(next.codeHash).not.toBe(saved.receipt.codeHash);
    expect(next.contentHash).toBe(saved.receipt.contentHash);
  },
);

test.each(["admin", "admin/api"])(
  "relative references cannot add unrelated %s/node_modules files to a server snapshot",
  async (scope) => {
    await Bun.write(join(root, "takten.json"), '{"name":"server","server":{}}');
    await Bun.write(
      join(root, "src/server/main.ts"),
      'export { version } from "../../admin/api/src/contract";',
    );
    const contract = join(root, "admin/api/src/contract.ts");
    const modules = join(root, scope, "node_modules");
    const path = relative(dirname(contract), modules).replaceAll("\\", "/");
    const script = join(modules, "private.js");
    await Bun.write(script, 'export const version = "private";');
    await Bun.write(join(modules, "private.d.ts"), 'export declare const version: "private";');
    await Bun.write(join(modules, "extra/package.json"), '{"types":"api.d.ts"}');
    await Bun.write(join(modules, "extra/api.d.ts"), "export {};");
    await Bun.write(
      contract,
      `/// <reference path="${path}/private.d.ts" />
/// <reference types="${path}/extra" />
export { version } from "${path}/private.js";`,
    );
    const project = await loadProject(root);
    const saved = savedBuildInputs(project);
    const installed = [...installedInputHashes(root).keys()];
    expect(installed.filter((file) => file.startsWith(scope + "/node_modules/"))).toEqual([]);
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* captureBuildInputs(root);
          const staged = yield* view.host.project.current;
          expect(existsSync(join(staged.root, scope, "node_modules"))).toBeFalse();
        }),
      ),
    );
    await Bun.write(script, 'export const version = "changed";');
    saved.verify();
    expect(savedBuildInputs(project).receipt).toEqual(saved.receipt);
  },
);

test("a shared contract keeps the private types reached through a package declaration", async () => {
  await Bun.write(
    join(root, "src/main.ts"),
    `import type { Value } from "../admin/api/src/contract";
export const value: Value = "old";`,
  );
  await Bun.write(join(root, "admin/api/src/contract.ts"), 'export type { Value } from "shared";');
  const pkg = join(root, "admin/api/node_modules/shared");
  await Bun.write(join(pkg, "package.json"), '{"types":"index.d.ts"}');
  await Bun.write(join(pkg, "index.d.ts"), 'export type { Value } from "./nested";');
  await Bun.write(join(pkg, "nested.d.ts"), 'export type { Value } from "@scope/private/raw";');
  await checkFrozenTypes(await writePrivateTypes(pkg, "old"));
});

test("package imports in an unbundled shared contract use the closest manifest", async () => {
  await Bun.write(join(root, "src/main.ts"), 'export { realm } from "../admin/api/contract";');
  await Bun.write(join(root, "admin/api/contract.ts"), 'export { realm } from "#realm";');
  await Bun.write(join(root, "admin/api/local.ts"), 'export const realm = "local";');
  const manifest = join(root, "admin/package.json");
  await Bun.write(manifest, '{"imports":{"#realm":"./api/local.ts"}}');
  const project = await loadProject(root);
  const saved = savedBuildInputs(project);
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root);
        const staged = yield* view.host.project.current;
        yield* Effect.promise(async () => {
          await Bun.write(manifest, "{}");
          const output = await Bun.build({ entrypoints: [join(staged.root, "src/main.ts")] });
          expect(await output.outputs[0]!.text()).toContain('"local"');
        });
      }),
    ),
  );
  expect(saved.verify).toThrow(/stale.*admin\/package.json/);
  await Bun.write(join(root, "admin/api/package.json"), '{"imports":{"#realm":"./local.ts"}}');
  const standalone = savedBuildInputs(project);
  await Bun.write(manifest, '{"scripts":{"dev":"bun demo.ts"}}');
  standalone.verify();
});

test("capture rejects a dependency replaced with equal length bytes while selecting the session", async () => {
  const select = Effect.promise(async () => {
    await Bun.write(join(root, "assets/lazy.bin"), "new");
    return { source: "session" as const, revision: "r1", files: {}, deleted: [] };
  });
  await expect(Effect.runPromise(Effect.scoped(captureBuildInputs(root, select)))).rejects.toThrow(
    /stale.*assets\/lazy.bin/i,
  );
});

test("accepted text, removals and lazy bytes stay private until the scope closes", async () => {
  await Bun.write(join(root, "node_modules/extra/dist/module.js"), "export const value = 1");
  const select = Effect.succeed({
    source: "session" as const,
    revision: "r1",
    files: { "src/main.ts": "export const x = 128;", "scenes/new.scene": "{}" },
    deleted: ["scenes/old.scene"],
  });
  await Bun.write(join(root, "scenes/old.scene"), "{}");
  await Bun.write(join(root, ".takten/documents.ts"), "original");
  const owned = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(root, select);
        const { root: dir } = yield* view.host.project.current;
        expect(dir).not.toBe(root);
        expect(view.receipt).toMatchObject({ source: "session", revision: "r1" });
        expect(existsSync(join(dir, "scenes/old.scene"))).toBe(false);
        expect(existsSync(join(dir, "scenes/new.scene"))).toBe(true);
        yield* Effect.promise(async () => {
          await Bun.write(join(root, "assets/lazy.bin"), "new");
          await Bun.write(
            join(root, "node_modules/extra/dist/module.js"),
            "export const value = 2",
          );
          expect(await Bun.file(join(dir, "node_modules/extra/dist/module.js")).text()).toBe(
            "export const value = 1",
          );
          await Bun.write(join(dir, ".takten/documents.ts"), "generated");
          expect(await Bun.file(join(dir, "assets/lazy.bin")).text()).toBe("old");
          expect(await Bun.file(join(dir, "src/main.ts")).text()).toContain("128");
        });
        return dir;
      }),
    ),
  );
  expect(existsSync(owned)).toBe(false);
  expect(await Bun.file(join(root, "src/main.ts")).text()).toContain("0");
  expect(await Bun.file(join(root, ".takten/documents.ts")).text()).toBe("original");
});

test("a composition and its named recipe resolve from the same saved or unsaved revision", async () => {
  const inputs = (name: string) => ({
    "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { animationKinds } from "@takten/animation/authoring";
export const registry = new ComponentRegistry();
export const dataKinds = animationKinds({ registry });
export const particleEffects = { ${name}: { max: 1, loop: false, lifetime: 1, textures: ["${name}.png"] } };`,
    "assets/impact.vfx.json": JSON.stringify({
      formatVersion: 2,
      space: "planar",
      layers: [{ id: "impact", start: 0, duration: 1, source: { recipe: name } }],
    }),
  });
  for (const [file, text] of Object.entries(inputs("saved")))
    await Bun.write(join(root, file), text);
  await Bun.write(join(root, "scenes/main.scene"), '{"entities":{}}');
  for (const name of ["saved", "draft"]) await Bun.write(join(root, "assets", name + ".png"), "");
  const select = Effect.succeed({
    source: "session" as const,
    revision: "r2",
    files: inputs("draft"),
    deleted: [],
  });
  for (const name of ["draft", "saved"]) {
    const dependencies = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const view = yield* captureBuildInputs(root, name === "draft" ? select : undefined);
          const build = yield* view.host.service(BuildServiceKey);
          const documents = yield* build.generate();
          return documents.effects.get("impact.vfx.json")?.dependencies;
        }),
      ),
    );
    expect(dependencies).toEqual(new Set([name + ".png"]));
  }
});

test("cancelling a staged build drains its importer and releases only its private files", async () => {
  const entered = Promise.withResolvers<string>();
  const resume = Promise.withResolvers<void>();
  const generated = ".takten/documents.ts";
  await Bun.write(join(root, generated), "saved");
  const fiber = Effect.runFork(
    Effect.scoped(
      Effect.gen(function* () {
        const view = yield* captureBuildInputs(
          root,
          Effect.succeed({
            source: "disk",
            revision: "disk",
            files: {},
            deleted: [],
          }),
        );
        const build = yield* view.host.service(BuildServiceKey);
        yield* build.before("hold", async (project) => {
          entered.resolve(project.root);
          await resume.promise;
          await Bun.write(join(project.root, generated), "generated");
        });
        yield* build.run("web", join(root, "dist/web"));
      }),
    ),
  );
  const dir = await entered.promise;
  const stopped = Effect.runPromise(Fiber.interrupt(fiber));
  resume.resolve();
  await stopped;
  expect(existsSync(dir)).toBeFalse();
  expect(existsSync(join(root, "dist/web"))).toBeFalse();
  expect(await Bun.file(join(root, generated)).text()).toBe("saved");
});
