import { Read, With, type World } from "@takten/ecs";
import {
  AssetLoadError,
  Assets,
  resolveFileAsset,
  type MissingAsset,
  type NoLoaderError,
} from "@takten/assets";
import { ROLLBACK_WINDOW, type App } from "@takten/core";
import { logger } from "@takten/log";
import { Effect } from "effect";

import { isSceneDefinition, type AnySceneDefinition } from "./defineScene";
import {
  Library,
  findSceneData,
  findCompiledLayout,
  hashOf,
  providedScene,
  sceneData,
  sceneLabel,
  type SceneLibrary,
} from "./library";
import { sceneSource, type ResolveAsset, type SceneData } from "./load";
import { SceneOrigin, SceneState } from "./members";
import { assetFields, isFileAsset, sceneAssets } from "./sceneAssets";

declare const ENGINE_SPATIAL_SCENE: boolean;

const log = logger("scene");

const handlesOf = (scenes: Iterable<SceneData>, resolveAsset: ResolveAsset): number[] =>
  sceneAssets(scenes, undefined, true)
    .filter(({ asset }) => isFileAsset(asset))
    .map(({ asset, path }) => resolveAsset(asset, path));

/** Waits for the files of standalone scenes and prefabs and their dependencies. */
export const prepareSceneAssets = Effect.fn("Scene.prepareSceneAssets")(function* (
  app: App,
  documents: Iterable<SceneData>,
  resolveAsset?: ResolveAsset,
): Effect.fn.Return<void, AssetLoadError | NoLoaderError> {
  const assets = app.get(Assets);
  const resolve = resolveAsset ?? ((kind, path) => resolveFileAsset(assets, kind, path));
  const sources =
    app.world.hasResource(Library) &&
    app.world.getResource(Library).options.presentationComponents === null
      ? [...documents].map((data) => ({ ...data, presentation: undefined }))
      : documents;
  yield* assets.whenLoaded(handlesOf(sources, resolve));
});

/** A scene and what code spawns in it. */
const withSpawned = (library: SceneLibrary, hash: number): SceneData[] => {
  const compiled = findCompiledLayout(library, hash);
  const data = compiled ? sceneSource(compiled) : findSceneData(library, hash);
  return [...(data ? [data] : []), ...(library.spawned.get(hash) ?? [])];
};

function resolveTargetScene(
  app: App,
  scene: string | AnySceneDefinition,
): { hash: number; label: string } {
  if (!isSceneDefinition(scene)) {
    providedScene(app.world, scene);
    return { hash: hashOf(scene), label: scene };
  }
  const library = app.world.getResource(Library);
  if (library.definitions.get(scene.hash) !== scene) {
    throw new Error(`[scene] scene "${scene.id}" was not registered`);
  }
  if (typeof scene.layout === "string") {
    providedScene(app.world, scene.layout);
  }
  return { hash: scene.hash, label: scene.id };
}

/**
 * Loads the files a scene names and what those need, so that nothing is missing after `requestScene`, e.g. while the
 * player walks to the door. `spawned` are the prefabs that code spawns there. Rejects with every file that failed.
 * They stay until the scene was entered and left, or until the next switch leads elsewhere.
 * For setup and presentation: the World does not change.
 */
export const prepareScene = Effect.fn("Scene.prepareScene")(function* (
  app: App,
  scene: string | AnySceneDefinition,
  spawned: Iterable<SceneData> = [],
): Effect.fn.Return<void, AssetLoadError | NoLoaderError> {
  const targetHash = isSceneDefinition(scene) ? scene.hash : hashOf(scene);
  if (
    !app.world.hasResource(Library) ||
    (!app.world.getResource(Library).scenes.has(targetHash) &&
      !app.world.getResource(Library).definitions.has(targetHash))
  ) {
    // When forked during startup before `provideScenes` or `registerScene` has run.
    yield* Effect.yieldNow;
  }
  const { hash, label } = resolveTargetScene(app, scene);
  const library = app.world.getResource(Library);
  library.spawned.set(hash, [...spawned]);
  library.prepared.add(hash);
  return yield* prepareSceneAssets(
    app,
    withSpawned(library, hash),
    library.options.resolveAsset,
  ).pipe(
    Effect.mapError((error) =>
      error._tag === "AssetLoadError"
        ? new AssetLoadError({
            kind: error.kind,
            path: error.path,
            scene: label,
            failures: error.failures,
            cause: error.cause ?? error,
          })
        : error,
    ),
  );
});

/**
 * The files that steps of this scene read and that are not there, such as a tile map: still loading, or broken. Prefabs
 * count that `prepareScene` was called with, and files that only code asks for do not. For setup and presentation: they
 * arrive at different times on every machine, so a step must not decide anything by it.
 */
export function missingInSteps(
  app: App,
  scene: string | AnySceneDefinition,
): readonly MissingAsset[] {
  const { hash } = resolveTargetScene(app, scene);
  const assets = app.tryGet(Assets);
  if (!assets) return [];
  const library = app.world.getResource(Library);
  const { resolveAsset } = library.options;
  const fields = [...assetFields(withSpawned(library, hash))];
  const read = fields.filter(({ inSteps }) => inSteps);
  return assets.missingInSteps(read.map(({ asset, path }) => resolveAsset(asset, path, true)));
}

/**
 * Before a switch changes anything: throws if a file is missing that steps read, such as a tile map. It decides nothing
 * else, so machines that loaded at different times cannot go different ways unnoticed.
 */
export function assertLoaded(app: App, hash: number): void {
  const library = app.world.getResource(Library);
  const def = library.definitions.get(hash);
  if (!def || typeof def.layout === "string") {
    sceneData(library, hash);
  }
  const missing = missingInSteps(app, def ?? sceneData(library, hash).file);
  if (missing.length === 0) return;
  const label = sceneLabel(library, hash) ?? String(hash);
  const list = missing.map(({ path, reason }) => `"${path}" (${reason})`).join(", ");
  throw new Error(
    `[scene] cannot switch to ${label} without ${list}; await prepareScene(app, "${label}") before requestScene`,
  );
}

/** What the entities name that came with an earlier scene and stayed. */
function keptData(world: World, library: SceneLibrary, switches: number): SceneData[] {
  const kept: SceneData[] = [];
  world.query(With(SceneOrigin)).each((entity) => {
    const scene = world.getField(entity, SceneOrigin, "scene");
    const index = world.getField(entity, SceneOrigin, "index");
    const visit = world.getField(entity, SceneOrigin, "visit");
    if (visit === switches) return;
    const data = findSceneData(library, scene);
    const own = data?.entities[index];
    if (!data || !own) return;
    if (
      (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) &&
      (own.components.Model3D || own.components.VisibilityRange3D)
    ) {
      // Live model, skin and LOD handles can all differ from the authored ones.
      const { Model3D: _model, VisibilityRange3D: _range, ...components } = own.components;
      kept.push({ ...data, presentation: undefined, entities: [{ ...own, components }] });
    } else kept.push({ ...data, presentation: undefined, entities: [own] });
  });
  return kept;
}

/** Spawned prefabs and preview Worlds can hold a model without a SceneOrigin. */
function liveModels(app: App, leaving: ReadonlySet<number>): Set<number> {
  const kept = new Set<number>();
  if (leaving.size === 0) return kept;
  const keep = (handle: unknown) => {
    if (typeof handle === "number" && leaving.has(handle)) kept.add(handle);
  };
  const collect = (world: World, definitions: App["components"]) => {
    const model = definitions.get("Model3D");
    if (model && model.storage !== "tag") {
      world.query(Read(model)).each((_, data) => {
        keep(data.source);
        keep(data.skin);
      });
    }
    const range = definitions.get("VisibilityRange3D");
    if (range && range.storage !== "tag") {
      world.query(Read(range)).each((_, data) => keep(data.base));
    }
  };
  collect(app.world, app.components);
  if (app.hasPresentation) collect(app.presentation, app.presentationComponents);
  return kept;
}

/** Display bindings can drop their holds before the scene's deferred release.
 * Only bridge active model transfers or resident files still named by a survivor. */
function keepSharedDisplays(
  app: App,
  library: SceneLibrary,
  hash: number,
  retained: Map<number, () => void>,
) {
  if (!app.hasPresentation) return;
  const handles = new Set<number>();
  const plans = withSpawned(library, hash).flatMap(({ presentation }) => presentation ?? []);
  for (const { asset, path } of sceneAssets(plans, undefined, true)) {
    if (asset === "model3d") handles.add(library.options.resolveAsset(asset, path, true));
  }
  if (!handles.size) return;
  const assets = app.get(Assets);
  for (const handle of liveModels(app, handles)) {
    if (retained.has(handle)) continue;
    const status = assets.status(handle).state;
    if (status === "loaded" || status === "pending") retained.set(handle, assets.retain([handle]));
  }
}

/** After a switch: loads what was not prepared, and frees what only scenes before it used. */
export function createSceneLoading(app: App): () => void {
  const { world } = app;
  const assets = app.tryGet(Assets);
  if (!assets) return () => {};
  let current = 0;
  /** Scenes to free, once the switch away from them cannot be undone any more. */
  const left = new Set<number>();
  let retainedModels: Set<number> | undefined;
  const sharedModels =
    typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE
      ? new Map<number, () => void>()
      : undefined;
  if (sharedModels) {
    app.onDispose(() => {
      for (const release of sharedModels.values()) release();
      sharedModels.clear();
    });
  }
  let since = 0;
  app.onTimelineSeek(() => {
    since = app.stepIndex;
  });
  return () => {
    const state = world.resource(SceneState);
    if (state.current === 0) return;
    const library = world.getResource(Library);
    if (state.current !== current) {
      // A client can get a World from the host before it has the data of its scene.
      if (!library.scenes.has(state.current) && !library.definitions.has(state.current)) return;
      if (current !== 0) {
        left.add(current);
        if (sharedModels) keepSharedDisplays(app, library, current, sharedModels);
      }
      library.prepared.clear();
      current = state.current;
      since = app.stepIndex;
      const file = sceneLabel(library, current) ?? String(current);
      app.forkEngine(
        prepareSceneAssets(app, withSpawned(library, current), library.options.resolveAsset).pipe(
          // Files that failed: the assets have logged them, and the game goes on without a picture.
          Effect.catchTag("AssetLoadError", () => Effect.void),
          Effect.catch((error) =>
            Effect.sync(() => log.error("The files of a scene cannot load", { file, error })),
          ),
        ),
      );
    }
    // A rollback, or a state from long ago.
    since = Math.min(since, app.stepIndex);
    const pinBudget = app.sceneAssetsPinBudget;
    if (pinBudget !== undefined && assets.retainedBytes() <= pinBudget) return;
    if (left.size === 0 || app.stepIndex - since < ROLLBACK_WINDOW) return;
    const next = [current, ...library.prepared];
    const old = [...left].filter((hash) => !next.includes(hash));
    if (old.length === 0) return;
    const stays = [
      ...next.flatMap((hash) => withSpawned(library, hash)),
      ...keptData(world, library, state.switches),
    ];
    const gone = old.flatMap((hash) => withSpawned(library, hash));
    // Presentation readers may already have released these files during the rollback window.
    const lookup: ResolveAsset = (kind, path) => library.options.resolveAsset(kind, path, true);
    const leaving = handlesOf(gone, lookup);
    const keep = new Set(handlesOf(stays, lookup));
    if (sharedModels) {
      if (retainedModels) leaving.push(...retainedModels);
      retainedModels = liveModels(app, new Set(leaving));
      for (const handle of retainedModels) keep.add(handle);
      for (const [handle, release] of sharedModels) {
        if (keep.has(handle)) continue;
        sharedModels.delete(handle);
        release();
      }
    }
    assets.release(leaving, keep);
    for (const hash of old) left.delete(hash);
  };
}
