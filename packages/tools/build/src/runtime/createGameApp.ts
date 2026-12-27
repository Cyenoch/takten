import type { RawResourceDef } from "@takten/ecs";
import {
  Assets,
  assetsPlugin,
  connectionPlugin,
  memoryPlugin,
  resolveFileAsset,
} from "@takten/assets";
import { buildApp, type AnyAppBuilder, type App, type AppOptions, type Plugin } from "@takten/core";
import type { CompactCatalog, I18n } from "@takten/i18n";
import { Platform } from "@takten/platform";
import { Render } from "@takten/render";
import {
  configurePrefabBindings,
  enterScene,
  resolveSceneLaunch,
  type AnySceneDefinition,
  type SceneLaunch,
  type SceneSelection,
  prepareScene,
  prepareScenePresentation,
  provideScenes,
  scenesPlugin,
  type NameList,
  type ResolveAsset,
  type SceneData,
  type SceneInstance,
} from "@takten/scene/runtime";
import { tablesPlugin, type MainTableSnapshot } from "@takten/tables";
import { Context, Effect, Exit, Scope } from "effect";

import { loadFiles } from "./loadFiles";
import { runtimeDefaults } from "./runtimeDefaults";
import { notLoaded, withSceneData, type ScenesInSubpackages } from "./sceneData";

declare const ENGINE_SPATIAL_SCENE: boolean;

/** Launch selection and maps from the same compiled document snapshot. */
export interface GameStart {
  readonly navigation3D?: Readonly<
    Record<string, import("@takten/navigation/spatial/map").NavigationAsset3D>
  >;
  /**
   * Begin to play in this scene at once, without a title before it: somebody pressed play in it or named it, also if the
   * game starts in it anyway. It is entered already.
   */
  readonly scene?: string;
  /** Explicit definition launch, with schema-validated parameters. */
  readonly definition?: Extract<SceneLaunch, { kind: "definition" }>;
}

/** What `src/main.ts` of a project exports. */
export interface GameModule {
  /** Asset packages required before building the app and entering its first scene. */
  readonly startupSubpackages?: readonly string[];
  /** File paths selected at runtime. The game explicitly loads these after their packages arrive. */
  readonly includedEffects?: readonly string[];
  /** Public entry points. Private in-game transitions can register additional definitions. */
  readonly scenes?: readonly AnySceneDefinition[];
  /** The game with all its plugins, not built yet and without the entities of any scene. */
  configure(options: AppOptions, start: GameStart): Effect.Effect<AnyAppBuilder, any, any>;
  /** The raw resources the game reads as input, so that a run can be recorded and replayed. */
  readonly inputs: readonly RawResourceDef[];
  /** For games whose scenes use asset kinds that a plugin resolves, e.g. `Animations`. */
  resolveAsset?(app: App): ResolveAsset;
}

export interface NamedAsset {
  readonly kind: string;
  readonly path: string;
}

export interface GameAppOptions extends Pick<GameStart, "navigation3D"> {
  readonly app: AppOptions;
  readonly validateBuilder?: (builder: AnyAppBuilder) => void;
  /** Added after the game's own, e.g. a recorder. */
  readonly plugins?: readonly Plugin[];
  /** All compiled scenes and prefabs, by file. The game can switch to any of the scenes. */
  readonly documents: Readonly<Record<string, SceneData>>;
  readonly startScene: SceneSelection;
  /** The tools were asked to begin in `startScene`, see `GameStart`. */
  readonly asked?: boolean;
  /** `nameLists` of the registry the scene was built with. */
  readonly names: Readonly<Record<string, NameList>>;
  /** Scenes that are not in `documents`; their data arrives with `platform.loadSubpackage`. */
  readonly scenesInSubpackages?: ScenesInSubpackages;
  /** Clips, state machines and particle effects that only code names. They are there before step 0, like those of the start scene. */
  readonly playedByCode?: readonly NamedAsset[];
  /** Main-package table row snapshot wired by the host entrypoint (from `.takten/tables.data.ts` or frozen run snapshot). */
  readonly tablesData?: MainTableSnapshot;
  /**
   * Per-App override for the `I18n` source catalog (e.g. a frozen `PlayRun` snapshot).
   * Applied during `buildApp` layer construction BEFORE systems, startup hooks, `enterScene`,
   * `loadFiles`, and `render.prepare`, while keeping translated locales on `platform.fetchText` + `loadSubpackage`.
   */
  readonly i18nSourceCatalog?: {
    readonly locale: string;
    readonly catalog: CompactCatalog;
  };
  /**
   * Loads those before step 0, where nothing waits between the steps for what the game loads itself: in `takten run`
   * and `replay`.
   */
  readonly loadAllScenes?: boolean;
  /** Called when everything is ready but the files of the start scene, which were just asked for. */
  readonly onSceneRequested?: () => void;
  readonly onPrepareProgress?: (fraction: number) => void;
}

/** What every way to start a game gets from the build. */
export type StartOptions = Pick<
  GameAppOptions,
  | "navigation3D"
  | "validateBuilder"
  | "documents"
  | "startScene"
  | "asked"
  | "names"
  | "scenesInSubpackages"
  | "playedByCode"
  | "tablesData"
  | "i18nSourceCatalog"
> & {
  readonly inspectNavigation3d?: typeof import("./inspectNavigation3d").inspectNavigation3d;
  readonly modelLayers?: {
    readonly sample: typeof import("@takten/animation/debug").inspectModelLayers;
    readonly files: readonly string[];
  };
};

export interface GameApp {
  readonly app: App;
  readonly launch: SceneLaunch;
  /** The start scene. */
  readonly scene: SceneInstance;
}

/** Resolve before configure so invalid direct selections have no side effects. */
export function resolveGameLaunch(
  game: Pick<GameModule, "scenes">,
  { startScene, asked, documents, scenesInSubpackages = {} }: StartOptions,
): SceneLaunch {
  const files = Object.keys(documents).filter((file) => file.endsWith(".scene"));
  return resolveSceneLaunch(
    game.scenes ?? [],
    [...files, ...Object.keys(scenesInSubpackages)],
    startScene,
    asked ? "direct" : "project",
  );
}

const TEXT_SERVICE = Context.Service<{ readonly pin?: (text: string) => number }>(
  "@takten/text/Text",
);

/** Scenes name sequences, which code defines, and files. */
export function resolveWithAssets(app: App): ResolveAsset {
  return (kind, path, deferred) => {
    if (kind === "string") {
      const text = app.tryGet(TEXT_SERVICE);
      if (!text?.pin) {
        throw new Error('[scene] Text2D "string" asset requires textPlugin() in the App');
      }
      return text.pin(path);
    }
    return resolveFileAsset(app.get(Assets), kind, path, deferred);
  };
}

/**
 * Every way to run a game goes through here: releases, `takten dev`, `run` and `replay`, and the editor's
 * play mode. The app is ready, and at step 0 with the scene spawned and its assets loaded; the caller steps it or
 * starts a loop.
 * Bundled into games: no Bun APIs here.
 */
export const createGameApp = Effect.fn("Game.createApp")(function* (
  game: GameModule,
  {
    app: options,
    navigation3D,
    validateBuilder,
    plugins = [],
    documents,
    startScene,
    asked = false,
    names,
    scenesInSubpackages: later = {},
    playedByCode = [],
    tablesData,
    i18nSourceCatalog,
    loadAllScenes = false,
    onSceneRequested,
    onPrepareProgress,
  }: GameAppOptions,
  resolved?: SceneLaunch,
): Effect.fn.Return<GameApp, unknown, Scope.Scope | Platform> {
  if (typeof game.configure !== "function") {
    return yield* Effect.fail(
      new Error("[game] the entry module of the project does not export `configure`"),
    );
  }
  const launch =
    resolved ??
    (yield* Effect.try({
      try: () =>
        resolveGameLaunch(game, {
          startScene,
          asked,
          documents,
          names,
          scenesInSubpackages: later,
        }),
      catch: (error) => error,
    }));
  const layout = launch.kind === "layout" ? launch.file : launch.layout;
  const start: GameStart =
    launch.intent === "project"
      ? {}
      : launch.kind === "layout"
        ? { scene: launch.file }
        : { definition: launch };
  const host = yield* Platform;
  const scenes = Object.values(documents).filter(({ file }) => file.endsWith(".scene"));
  // Until the app is there, e.g. if `configure` loads a subpackage.
  let add = (scene: SceneData): void => {
    scenes.push(scene);
  };
  const platform = withSceneData(host, later, (scene) => add(scene));
  const parentScope = yield* Scope.Scope;
  const appScope = yield* Scope.fork(parentScope, "sequential");

  return yield* Effect.gen(function* () {
    const { defaultPlugins, saves } = runtimeDefaults(options.defaultPlugins, tablesData);
    const configureOptions: AppOptions = { ...options, defaultPlugins };
    const builder = yield* game.configure(
      configureOptions,
      navigation3D ? { ...start, navigation3D } : start,
    );
    // A game with systems in the phase `first` adds it before them, and then this does nothing.
    builder.use(scenesPlugin);
    configurePrefabBindings(builder, Object.values(documents));
    // Fallback for `configure()` implementations that omit forwarding `options` to `createApp(options)`.
    if (!builder.has("saves")) builder.use(saves);
    if (tablesData !== undefined && !builder.has("tables")) {
      if (!builder.has("assets")) builder.use(assetsPlugin);
      builder.use(tablesPlugin({ mainData: tablesData }));
    }
    if (builder.has("assets")) {
      if (!builder.has("assets-memory")) builder.use(memoryPlugin(platform.lifecycle));
      if (!builder.has("assets-connection")) builder.use(connectionPlugin(platform));
    }
    for (const plugin of plugins) builder.use(plugin);
    if (validateBuilder)
      yield* Effect.try({ try: () => validateBuilder(builder), catch: (error) => error });
    const startup = new Set(game.startupSubpackages);
    yield* Effect.forEach(startup, (name) => platform.loadSubpackage(name), {
      concurrency: "unbounded",
      discard: true,
    });
    const app = yield* buildApp(builder);
    if (i18nSourceCatalog !== undefined) {
      const i18n = app.tryGet(Context.Service<I18n>("@takten/i18n/I18n"));
      if (i18n && i18n.locales[0] !== i18nSourceCatalog.locale) {
        return yield* Effect.fail(
          new Error(
            `[game] frozen source locale "${i18nSourceCatalog.locale}" does not match app source locale "${i18n.locales[0] ?? ""}"`,
          ),
        );
      }
    }
    const resolveAsset = (game.resolveAsset ?? resolveWithAssets)(app);
    add = provideScenes(app, [...scenes, ...(game.scenes ?? [])], {
      resolveAsset,
      ...(host.name === "headless" && { presentationComponents: null }),
      names,
      notLoaded: notLoaded(later),
    });
    const pack =
      layout === undefined || (launch.kind === "definition" && launch.embedded)
        ? undefined
        : later[layout];
    const before = loadAllScenes ? Object.values(later) : pack === undefined ? [] : [pack];
    const pending = new Set(before);
    for (const name of startup) pending.delete(name);
    yield* Effect.forEach(pending, (name) => platform.loadSubpackage(name), {
      discard: true,
    });
    onSceneRequested?.();
    for (const { kind, path } of playedByCode) {
      if (kind === "vfx" && game.includedEffects?.includes(path)) continue;
      // Without the plugin nothing loads or plays them.
      const plugin =
        kind === "vfx" ? "visualEffects" : kind === "particle" ? "particles" : "animation";
      if (app.plugins.includes(plugin)) app.get(Assets).byPath(kind, path);
    }
    const scene = yield* Effect.try({
      try: () => {
        if (launch.kind === "layout") return enterScene(app, launch.file);
        const definition = game.scenes?.find((scene) => scene.id === launch.id);
        if (!definition) throw new Error(`[game] missing scene definition "${launch.id}"`);
        return enterScene<unknown, unknown, unknown>(app, definition, launch.params);
      },
      catch: (error) => error,
    });
    if (loadAllScenes && app.tryGet(Assets)) {
      app.pinSceneAssets();
      const allSceneFiles = new Set([...scenes.map((s) => s.file), ...Object.keys(later)]);
      for (const file of allSceneFiles) {
        if (file === layout) continue;
        yield* prepareScene(app, file).pipe(Effect.catch(() => Effect.void));
      }
    }
    // Steps need the maps and clips of the scene. Players can do without an image.
    yield* loadFiles(app);
    const render = app.tryGet(Render);
    if (render) {
      if (
        (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) &&
        host.name !== "headless" &&
        render.spatial.kind === "rendered"
      ) {
        yield* Effect.try({ try: () => prepareScenePresentation(app), catch: (error) => error });
        yield* render.prepare("startup", onPrepareProgress);
      } else yield* render.prepare(onPrepareProgress);
    }
    return { app, scene, launch };
  }).pipe(
    Effect.provideService(Platform, platform),
    // Provide `@takten/i18n/SourceOverride` (`I18nSourceOverride`) BEFORE `game.configure` & `buildApp`
    // using a type-only `@takten/i18n` import so games without i18n stay bundle-free while both
    // `i18nPlugin` and direct `builder.layer(i18nLayer(...))` consume the frozen source catalog at construction.
    (effect) =>
      i18nSourceCatalog !== undefined
        ? Effect.provideService(
            effect,
            Context.Service<CompactCatalog>("@takten/i18n/SourceOverride"),
            i18nSourceCatalog.catalog,
          )
        : effect,
    Scope.provide(appScope),
    Effect.onError((cause) => Scope.close(appScope, Exit.failCause(cause))),
  );
});
