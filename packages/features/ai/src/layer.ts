import { Assets, DataReader, type AssetLoader, type AssetsApi } from "@takten/assets";
import { CurrentApp, type App, type AppBuilder } from "@takten/core";
import { Context, Effect, Layer } from "effect";

import type { AnyBrain } from "./brain";
import { compileTree, insertTrees, readTree, treesIn, type Tree, type TreeRoot } from "./compile";
import type { NodeDoc } from "./doc";
import type { AiApi } from "./plugin";
import type { PlacesApi } from "./surround";

export type TextEffectReader = (path: string) => Effect.Effect<string, unknown>;

export class Ai extends Context.Service<Ai, AiApi>()("@takten/ai/Ai") {}

/** Finds places around a target that nobody else has. @internal */
export class Places extends Context.Service<Places, PlacesApi>()("@takten/ai/Places") {}

export function makeTreeLoader(
  brains: readonly AnyBrain[],
  readText: TextEffectReader | undefined,
): AssetLoader<Tree, unknown> {
  const read = (path: string, within: readonly string[]): Effect.Effect<TreeRoot, unknown> =>
    Effect.gen(function* () {
      const way = [...within, path];
      if (within.includes(path)) {
        return yield* Effect.fail(new Error(`[ai] trees contain each other: ${way.join(" > ")}`));
      }
      if (!readText) {
        return yield* Effect.fail(new Error("aiPlugin has no `readText` to load files with"));
      }
      const text = yield* readText(path);
      const tree = yield* Effect.try({
        try: () => readTree(new DataReader(JSON.parse(text), `"${path}"`), brains),
        catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
      });
      const trees = new Map<string, NodeDoc>();
      for (const file of treesIn(tree.root)) {
        const { brain, root } = yield* read(file, way);
        if (brain !== tree.brain) {
          return yield* Effect.fail(
            new Error(
              `[ai] "${path}" is for the brain "${tree.brain.name}", but "${file}" in it for "${brain.name}"`,
            ),
          );
        }
        trees.set(file, root);
      }
      return { brain: tree.brain, root: insertTrees(tree.root, trees) };
    });

  return {
    readInSteps: true,
    load: (path) =>
      Effect.gen(function* () {
        const tree = yield* read(path, []);
        return yield* Effect.try({
          try: () => compileTree(new DataReader(tree.root, `"${path}"`), tree),
          catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
        });
      }),
    unload() {},
  };
}

export function provideAi(
  b: AppBuilder<any, any>,
  makeLibrary: (
    app: App,
    assets: AssetsApi,
  ) => { readonly api: AiApi; readonly release: () => void },
  makePlaces: (app: App) => PlacesApi,
): void {
  const capabilities = { deterministic: true, rollback: true };
  b.provide(Ai, {
    backend: "builtin",
    capabilities,
    layer: Layer.effect(
      Ai,
      Effect.gen(function* () {
        const app = yield* CurrentApp;
        const assets = yield* Assets;
        const { api, release } = makeLibrary(app, assets);
        yield* Effect.addFinalizer(() => Effect.sync(release));
        return api;
      }),
    ),
  });
  b.provide(Places, {
    backend: "builtin",
    capabilities,
    layer: Layer.effect(
      Places,
      Effect.gen(function* () {
        return makePlaces(yield* CurrentApp);
      }),
    ),
  });
}
