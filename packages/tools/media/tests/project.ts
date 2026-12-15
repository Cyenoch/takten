import { afterAll, afterEach, beforeAll } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  AssetsServiceKey,
  BuildServiceKey,
  buildTools,
  type AssetsServiceShape,
  type BuildServiceShape,
} from "@takten/build";
import { createHostEffect, type Project, type ToolHost } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

const GAME = `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`;
const AUTHORING = `import { ComponentRegistry } from "@takten/scene";
import { authoring as text } from "@takten/text/authoring";
import { authoring as transform } from "@takten/transform/authoring";
export const registry = new ComponentRegistry({ names: { layer: ["world"] } }).use(transform, text);
`;

export interface TestMediaProject {
  readonly host: ToolHost;
  readonly project: Project;
  readonly assets: AssetsServiceShape;
  readonly build: BuildServiceShape;
  readonly root: string;
  readonly run: (
    ...args: Parameters<BuildServiceShape["run"]>
  ) => Promise<Effect.Success<ReturnType<BuildServiceShape["run"]>>>;
  readonly generate: (
    ...args: Parameters<BuildServiceShape["generate"]>
  ) => Promise<Effect.Success<ReturnType<BuildServiceShape["generate"]>>>;
  readonly ensureTypes: (
    ...args: Parameters<BuildServiceShape["ensureTypes"]>
  ) => Promise<Effect.Success<ReturnType<BuildServiceShape["ensureTypes"]>>>;
}

type NewProject = (
  name: string,
  plugin: { readonly use: string; readonly config?: unknown },
  files: Readonly<Record<string, string | Uint8Array>>,
) => Promise<TestMediaProject>;

const HOOK_TIMEOUT_MS = 60_000;

/**
 * Call it once per test file, which deletes its projects at its end. What it returns makes a project in a folder of its
 * own, whose tools end with the test. `files` are relative to it and replace the defaults.
 */
export function testProjects(): NewProject {
  let temp: string;
  const scopes: Scope.Closeable[] = [];
  beforeAll(async () => {
    temp = await mkdtemp(join(tmpdir(), "engine-media-test-"));
  }, HOOK_TIMEOUT_MS);
  afterEach(async () => {
    for (const scope of scopes.splice(0).reverse()) {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  }, HOOK_TIMEOUT_MS);
  afterAll(() => rm(temp, { recursive: true, force: true }), HOOK_TIMEOUT_MS);
  return async (name, plugin, files) => {
    const root = join(temp, name);
    const all = {
      "takten.json": JSON.stringify({ name, plugins: [plugin] }),
      "src/main.ts": GAME,
      "src/authoring.ts": AUTHORING,
      "scenes/main.scene": `{"entities":{}}`,
      ...files,
    };
    for (const [path, content] of Object.entries(all)) await Bun.write(join(root, path), content);
    const scope = Scope.makeUnsafe();
    scopes.push(scope);
    const { host, project, assets, build } = await Effect.runPromise(
      Effect.gen(function* () {
        const created = yield* createHostEffect();
        yield* created.host.loadAll(buildTools.map((p) => ({ plugin: p })));
        const opened = yield* created.project.open(root);
        const assetsService = yield* created.service(AssetsServiceKey);
        const buildService = yield* created.service(BuildServiceKey);
        return { host: created, project: opened, assets: assetsService, build: buildService };
      }).pipe(Scope.provide(scope)),
    );
    return {
      host,
      project,
      assets,
      build,
      root,
      run: (...args) => Effect.runPromise(build.run(...args)),
      generate: (...args) => Effect.runPromise(build.generate(...args)),
      ensureTypes: (...args) => Effect.runPromise(build.ensureTypes(...args)),
    };
  };
}
