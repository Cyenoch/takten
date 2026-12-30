import type { SceneSelection } from "@takten/scene/runtime";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { logger } from "@takten/log";
import { documentKind } from "@takten/scene";
import {
  acquireWatchFolder,
  allServicesConfigHash,
  definePlugin,
  DevServicesLive,
  DockerRunner,
  ENGINE_ROOT,
  formatProblem,
  hasConfiguredServices,
  isWatchIgnoredPath,
  minimalToolEnv,
  parseLoopbackHostHeader,
  ProjectServiceKey,
  readServicesEnv,
  resolveContainedServerEntry,
  ServerServiceKey,
  ServiceProber,
  servicesUp,
  type ChangedPaths,
  type DuplicateRegistrationError,
  type EffectListenOptions,
  type ListeningServer,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import {
  Cause,
  Deferred,
  Effect,
  Exit,
  FiberSet,
  Layer,
  Option,
  Predicate,
  Result,
  Scope,
  Stream,
} from "effect";
import { ChildProcessSpawner } from "effect/process";

import { AssetsServiceKey } from "./assets";
import { assertEngineCurrent, EngineRestartRequired } from "./authoring";
import { prepareDevPage, type DevBuild } from "./devPage";
import { bundleIncrementalUiModules, type DevUiHmrPlan } from "./hmrUi";
import { runCancellablePromise } from "./output";
import { collisionInputs } from "./modelSources";
import { isAdminOnlyPath, isAnimationAsset } from "./projectFiles";
import { RESUME, type HotSystemModuleChange, type HotUiModuleChange } from "./runtime/hotReload";
import { registerRoomRoutes } from "./roomDevRoutes";
import { renderPairedRoomPage } from "./roomDevPage";
import {
  ROOM_DEV_ROUTE_BASE,
  RoomDevController,
  validateRoomDevLaunch,
  type RoomDevMeta,
} from "./roomDev";
import { resolveDevServerServices, type DevServerServices } from "./services";
import { bundleIncrementalSystemModules, type DevSystemHmrPlan } from "./systemHmr";
import { registerBackendRoutes } from "./backendRoutes";
import { registerDeviceRoutes } from "./deviceRoutes";

const EVENTS = "/_engine/events";
/** Updates sent to open game pages. */
const message = (change: {
  readonly pictures?: readonly string[];
  readonly uiModules?: readonly HotUiModuleChange[];
  readonly systemModules?: readonly HotSystemModuleChange[];
  readonly reloadReason?: string;
  readonly restart?: string;
}) => `data: ${JSON.stringify(change)}\n\n`;
const RELOAD = message({});
const RECONNECT_MS = 250;

/** Shows changes, see `HotPage`, and uncaught errors on top of the game. */
const devClient = (version: string) => `<script>
      let restartRequired = false;
      new EventSource("${EVENTS}?version=${version}").onmessage = async ({ data }) => {
        const { pictures, uiModules, systemModules, reloadReason, restart } = JSON.parse(data);
        if (globalThis.__taktenRoomView && !pictures && !uiModules && !systemModules) return;
        if (restart) {
          restartRequired = true;
          showError(restart, true);
          return;
        }
        const coldReload = () => {
          const trigger = () => setTimeout(() => location.reload());
          if (document.readyState === "complete") trigger();
          else addEventListener("load", trigger);
        };
        if (reloadReason) {
          console.warn("[takten/hmr] cold restart:", reloadReason);
          coldReload();
          return;
        }
        if (pictures && globalThis.engineHot?.showPictures(pictures)) return;
        if (uiModules) {
          try {
            if (await globalThis.engineHot?.swapUiModules?.(uiModules)) {
              document.getElementById("engine-error")?.remove();
              return;
            }
          } catch (error) {
            showError(error);
            return;
          }
        }
        if (systemModules) {
          try {
            const res = await globalThis.engineHot?.swapSystemModules?.(systemModules);
            if (res?.ok) {
              document.getElementById("engine-error")?.remove();
              return;
            }
            console.warn(
              "[takten/hmr] system hot-swap fell back to cold restart:",
              res?.reason ?? "unsupported",
              res?.error ?? "",
            );
          } catch (error) {
            console.warn("[takten/hmr] system hot-swap threw; falling back to cold restart:", error);
          }
          coldReload();
          return;
        }
        addEventListener("pagehide", takeAlong);
        // Safari tells a page that it goes only if it had loaded, and a page that is starting has taken the run already.
        const reload = () => setTimeout(() => location.reload());
        if (restartRequired || document.readyState === "complete") reload();
        else addEventListener("load", reload);
      };
      // Not earlier: until then a page that is still starting may read it itself.
      const takeAlong = () => {
        sessionStorage.setItem("${RESUME}", "");
        globalThis.engineHot?.keep();
      };
      const showError = (error, replace = false) => {
        let box = document.getElementById("engine-error");
        if (!box) {
          box = document.createElement("pre");
          box.id = "engine-error";
          box.setAttribute("role", "alert");
          box.style.cssText = "position:fixed;inset:0;margin:0;padding:24px;overflow:auto;overflow-wrap:anywhere;white-space:pre-wrap;background:#18141cee;color:#f5d5c6;font:14px monospace;z-index:9999";
          document.documentElement.append(box);
        }
        const { message = "", stack = "" } = Object(error);
        // Only Chrome repeats the message in the stack.
        const text = stack && stack.includes(message) ? stack : error + (stack ? "\\n" + stack : "");
        box.textContent = replace ? text : box.textContent + text + "\\n\\n";
      };
      addEventListener("error", (e) => showError(e.error || e.message));
      addEventListener("unhandledrejection", (e) => showError(e.reason));
    </script>`;

export interface DevServerOptions extends EffectListenOptions {
  /** Original project revision when serving pinned disk or session inputs. */
  readonly revision?: string;
  /** Called when a build fails, and again only if the error is another one or a build has worked since. The browser shows it too. */
  readonly onError: (error: unknown) => void;
  /** See `StartFrom`. */
  readonly scene?: SceneSelection;
  /** Whether changes of the engine load the page again. Default true. Tests turn it off: somebody may be working on it. */
  readonly watchEngine?: boolean;
  /** Receives the current restart diagnostic, or undefined after restoring the startup sources. */
  readonly onEngineChange?: (error: Error | undefined) => void;
  /** Optional caller environment passed to the spawned backend server (defaults to `process.env`). */
  readonly env?: NodeJS.ProcessEnv;
  /** Skip starting local Docker services even when `takten.json` declares `services`. */
  readonly noServices?: boolean;
  /** Skip spawning and proxying the project backend server even when `takten.json` declares `server`. */
  readonly noServer?: boolean;
  /** Approve starting local Docker services on first run for this project. */
  readonly approveServices?: boolean;
  /** Original project identity for approved services when the game runs from a pinned copy. */
  readonly serviceRoot?: string;
  /** Launch two local Web peers against the project backend. */
  readonly roomPeers?: 2;
  /** Optional metadata identifying the paired room run's handle, source, and revision. */
  readonly roomDevMeta?: Partial<RoomDevMeta>;
}

export interface DevServerHandle extends ListeningServer {
  /** Active paired local room playtest controller when `roomPeers: 2` is enabled. */
  readonly roomDev?: RoomDevController;
}

function errorPage(error: unknown, version: string): string {
  const text = error instanceof Error ? error.message : String(error);
  return `<!doctype html><html><head><meta charset="utf-8" /><title>Build failed</title>${devClient(version)}</head><body id="engine-error" role="alert" style="margin:0;padding:24px;background:#18141c;color:#f5d5c6;font:14px monospace;white-space:pre-wrap;overflow-wrap:anywhere">${Bun.escapeHTML(text)}</body></html>`;
}

const NO_STORE = { "Cache-Control": "no-store" };

/** Glyphs of bitmap fonts are copied out of the image, so a new one needs a new page. The font names it next to it. */
async function isFontPage(picture: string): Promise<boolean> {
  const dir = dirname(picture);
  for (const name of new Bun.Glob("*.{fnt,FNT,json,JSON}").scanSync({
    cwd: dir,
    onlyFiles: true,
  })) {
    const text = await Bun.file(join(dir, name)).text();
    const isFont = /\.fnt$/i.test(name) || text.includes('"pages"');
    if (isFont && text.includes(basename(picture))) return true;
  }
  return false;
}

const isBelow = (dir: string, root: string): boolean => dir === root || dir.startsWith(`${root}/`);

/** Folders of packages that are installed, which do not change while it runs: the engine's, and Bun's store anywhere. */
function isInstalled(dir: string): boolean {
  const engineInstall = join(dirname(ENGINE_ROOT), "node_modules");
  if (existsSync(engineInstall) && isBelow(dir, realpathSync(engineInstall))) return true;
  const parts = dir.split(sep);
  return parts.some((part, i) => part === "node_modules" && parts[i + 1] === ".bun");
}

/**
 * The real folders of `modules` that need a watcher of their own: not in the project or the engine, which are watched
 * anyway, nor below one of `watched` where that watcher sees them. Watchers skip `dist`, `node_modules` and
 * dot-folders below their folder, so a module there gets its own.
 */
export function foldersToWatch(
  projectRoot: string,
  modules: readonly string[],
  watched: ReadonlySet<string>,
): string[] {
  const inside = [realpathSync(projectRoot), realpathSync(ENGINE_ROOT)];
  // A module in a project that was opened through a link can have either path.
  const dirs = [...new Set(modules.map((file) => dirname(file)))].filter(existsSync);
  const outside = [...new Set(dirs.map((each) => realpathSync(each)))]
    .filter((dir) => !isInstalled(dir) && !inside.some((root) => isBelow(dir, root)))
    // Watchers see below their folder, so the shortest come first and cover the rest.
    .sort((a, b) => a.length - b.length);
  const picked: string[] = [];
  for (const dir of outside) {
    const seen = [...watched, ...picked].some(
      (root) =>
        isBelow(dir, root) && !isWatchIgnoredPath(relative(root, dir).replaceAll("\\", "/")),
    );
    if (!seen) picked.push(dir);
  }
  return picked;
}

/** Registers `/assets/*` on `ServerServiceKey` for the lifetime of the caller's `Scope`. */
export function registerAssetRoutes(
  services: Pick<DevServerServices, "assets" | "project" | "server">,
  options?: { readonly project?: () => Project | Effect.Effect<Project, unknown> },
): Effect.Effect<void, DuplicateRegistrationError, Scope.Scope> {
  return Effect.gen(function* () {
    const ambient = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(ambient);
    const resolveProject = async (): Promise<Project> => {
      if (options?.project) {
        const value = options.project();
        return Effect.isEffect(value) ? runPromise(value) : value;
      }
      return runPromise(services.project.current);
    };
    yield* services.server.route(
      "/assets/*",
      async (_request, path) => {
        const content = await services.assets.read(await resolveProject(), path);
        if (!content) return new Response(`Not found: ${path}`, { status: 404 });
        return new Response(content, { headers: NO_STORE });
      },
      "asset-routes",
    );
  });
}

/** Serves the files of the assets folder, under the names the game uses, at `/assets/`. */
export const assetRoutes = definePlugin({
  name: "asset-routes",
  requires: [AssetsServiceKey, ProjectServiceKey, ServerServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const assets = yield* AssetsServiceKey;
        const project = yield* ProjectServiceKey;
        const server = yield* ServerServiceKey;
        yield* registerAssetRoutes({ assets, project, server });
      }),
    ),
});

function isServerOnlyPath(project: Project, rawPath: string): boolean {
  const serverCfg = project.config.server;
  if (!serverCfg) return false;
  const rel = rawPath.replaceAll("\\", "/").replace(/^\.\//, "");
  if (rel === "" || rel === "takten.json") return false;
  const migDir = serverCfg.migrationsDir.replace(/^\/+|\/+$/g, "");
  if ((rel === migDir || rel.startsWith(`${migDir}/`)) && rel.endsWith(".sql")) {
    return true;
  }
  const clientEntryAbs = resolve(project.entry);
  const clientDirAbs = dirname(clientEntryAbs);
  for (const relEntry of [serverCfg.entry, serverCfg.apiEntry, serverCfg.gameEntry]) {
    if (!relEntry) continue;
    const normEntry = relEntry.replaceAll("\\", "/").replace(/^\.\//, "");
    if (rel === normEntry) return true;
    const entryAbs = resolve(project.root, relEntry);
    const dirAbs = dirname(entryAbs);
    if (
      dirAbs !== project.root &&
      dirAbs !== clientDirAbs &&
      !clientEntryAbs.startsWith(`${dirAbs}${sep}`)
    ) {
      const candidateAbs = resolve(project.root, rel);
      if (candidateAbs === dirAbs || candidateAbs.startsWith(`${dirAbs}${sep}`)) {
        return true;
      }
    }
  }
  return false;
}

function registerGameRoutes(
  services: DevServerServices,
  {
    onError,
    scene,
    watchEngine = true,
    revision,
    onEngineChange,
    onWatchSettled,
    onFullReload,
    roomDev,
  }: Omit<DevServerOptions, keyof EffectListenOptions> & {
    readonly onFullReload?: () => void;
    readonly onWatchSettled?: (
      project: Project,
      paths: ChangedPaths,
      refreshed: boolean,
    ) => Effect.Effect<void, unknown> | void;
    readonly roomDev?: RoomDevController;
  },
): Effect.Effect<void, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const devScope = yield* Effect.scope;
    const ambient = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(ambient);
    const watchers = yield* FiberSet.make<void, unknown>();

    let current: { page: Promise<DevBuild>; inputs: Set<string> } | undefined;
    let restartRequired: EngineRestartRequired | undefined;
    let reported: string | undefined;
    /** Once: if what is printed goes into a file of the project, each time would be a change that builds again. */
    const report = (error: unknown) => {
      const text = String(error);
      if (text === reported) return;
      reported = text;
      onError(error);
    };
    /** The pages of a server that was stopped know nothing of what changed since. */
    const serverId = crypto.randomUUID();
    /** Counts changes. */
    let version = 0;
    const pageVersion = () => `${serverId}.${version}`;
    /** Of the latest change that was more than pictures. A page that was built before it has to load again. */
    let reloadVersion = 0;
    /** Images that changed since then, with the version. A page that was built before it may have the old one. */
    const changedPictures = new Map<string, number>();
    /** Incrementally rebuilt UI modules since the last full reload. */
    const changedUiModules = new Map<
      string,
      { readonly at: number; readonly module: HotUiModuleChange }
    >();
    /** Incrementally rebuilt simulation system modules since the last full reload. */
    const changedSystemModules = new Map<
      string,
      { readonly at: number; readonly module: HotSystemModuleChange }
    >();
    /** Blobs served for incremental UI/system HMR modules until the next full reload. */
    const hmrBlobs = new Map<string, Blob>();
    /** Incremental UI HMR plan of the latest built dev page. */
    let currentHmr: DevUiHmrPlan | undefined;
    /** Incremental simulation system HMR plan of the latest built dev page. */
    let currentSystemHmr: DevSystemHmrPlan | undefined;
    /** Fails while `takten.json` or a plugin is broken; awaited by `/` builds. */
    let refreshGate = Deferred.makeUnsafe<void, unknown>();
    Deferred.doneUnsafe(refreshGate, Exit.void);
    /** Kept while a broken build is on screen, so requests of the page being replaced still work. */
    let served: DevBuild | undefined;
    // An in-flight request from the page being replaced must get its own module.
    let previousWasm = new Map<string, Blob>();
    let engineInputs: DevBuild["inputs"] = [];
    const clients = new Set<ReadableStreamDefaultController<string>>();
    /** Of the last build that worked. */
    let pictures: ReadonlySet<string> = new Set();
    /** When the latest build started to read the project. */
    let readAt = 0;
    const send = (text: string) => {
      for (const client of clients) {
        try {
          client.enqueue(text);
        } catch {
          clients.delete(client);
        }
      }
    };
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        for (const client of clients) {
          try {
            client.close();
          } catch {
            // Stream may already be closed by the browser.
          }
        }
        clients.clear();
      }),
    );

    const reload = (reason?: string) => {
      if (restartRequired) return;
      reloadVersion = ++version;
      current = undefined;
      currentHmr = undefined;
      currentSystemHmr = undefined;
      changedPictures.clear();
      changedUiModules.clear();
      changedSystemModules.clear();
      hmrBlobs.clear();
      if (served) onFullReload?.();
      if (reason) {
        logger("dev").info("Cold restart ({reason})", { reason });
        send(message({ reloadReason: reason }));
      } else {
        send(RELOAD);
      }
    };

    const requireRestart = (error: EngineRestartRequired) => {
      if (restartRequired) return;
      restartRequired = error;
      roomDev?.failGeneration(roomDev.generation, "Engine restart required");
      // Invalidate incremental updates that were already building.
      reloadVersion = ++version;
      report(error);
      send(message({ restart: error.message }));
      onEngineChange?.(error);
    };

    /** For projects that share code with their neighbours, e.g. in a monorepo. */
    const watchedDirs = new Set<string>();
    const watchDirectory = (dir: string): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        const stream = yield* acquireWatchFolder(dir).pipe(Scope.provide(devScope));
        yield* FiberSet.run(watchers)(
          Stream.runForEach(stream, () => Effect.sync(reload)).pipe(Effect.ignore),
        );
      });

    const watchOutside = (
      project: Project,
      modules: readonly string[],
    ): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        for (const dir of foldersToWatch(project.root, modules, watchedDirs)) {
          watchedDirs.add(dir);
          yield* watchDirectory(dir);
        }
      });

    // Delayed notifications from the importer's own writes belong to this build.
    const included = ({ root }: Project, paths: ChangedPaths, cutoff: number) =>
      [...paths].every((path) => {
        // The time at which it got its name counts too, unlike in `mtimeMs`.
        const stats =
          path === "" ? undefined : statSync(join(root, path), { throwIfNoEntry: false });
        return stats !== undefined && stats.ctimeMs < cutoff;
      });

    const buildGameEffect = (inputs: Set<string>): Effect.Effect<DevBuild, unknown> =>
      Effect.gen(function* () {
        const builtVersion = pageVersion();
        yield* Deferred.await(refreshGate);
        const { page: build, publish } = yield* prepareDevPage(
          services,
          devClient(builtVersion),
          scene,
          {
            hotUi: true,
            hotSystems: true,
            revision,
          },
        );
        const project = yield* services.project.current;
        const nextPictures = new Set(services.assets.kinds(project).get("texture"));
        // A mask texture also determines physics. Its edit requires a new build.
        for (const file of collisionInputs(project)) {
          inputs.add(file);
          nextPictures.delete(
            relative(project.assetsDir, join(project.root, file)).replaceAll("\\", "/"),
          );
        }
        yield* watchOutside(project, build.modules);
        if (restartRequired) return yield* Effect.fail(restartRequired);
        // A plugin refresh advances the page version only after its layer settles.
        if (
          !Deferred.isDoneUnsafe(refreshGate) ||
          builtVersion !== pageVersion() ||
          !included(project, inputs, services.build.importedAt) ||
          !publish()
        ) {
          // Only serve HTML whose code and model resources are available together.
          if (current?.inputs === inputs) current = undefined;
          if (served) return served;
          return yield* Effect.fail(new Error("[dev] Initial page superseded before publication"));
        }
        reported = undefined;
        readAt = services.build.importedAt;
        previousWasm = new Map(
          [...(served?.code ?? [])].filter(([name]) => name.endsWith(".wasm")),
        );
        served = build;
        engineInputs = build.inputs;
        currentHmr = build.hmr;
        currentSystemHmr = build.systemHmr;
        for (const warning of build.warnings) {
          logger("build").warn("{warning}", { warning: formatProblem(warning), problem: warning });
        }
        pictures = nextPictures;
        return build;
      });

    /** The paths in the assets folder if nothing but images changed that the page knows. */
    const onlyPictures = async (
      project: Project,
      paths: ChangedPaths,
    ): Promise<string[] | undefined> => {
      const { root, assetsDir } = project;
      const files = [...paths].map((path) =>
        relative(assetsDir, join(root, path)).replaceAll("\\", "/"),
      );
      for (const file of files) {
        const picture = join(assetsDir, file);
        if (!pictures.has(file) || !existsSync(picture)) return undefined;
        if (await isFontPage(picture)) return undefined;
      }
      return files;
    };

    /** Whether the build has these changes, e.g. the files that its own imports wrote. */
    const isBuilt = async (project: Project, paths: ChangedPaths): Promise<boolean> => {
      const build = current;
      if (!build) return false;
      const worked = await build.page.then(
        () => true,
        () => false,
      );
      return worked && build === current && included(project, paths, readAt);
    };

    const refreshBatchEffect = (
      paths: ChangedPaths,
    ): Effect.Effect<
      Result.Result<{ readonly paths: ChangedPaths; readonly seenReload: number }, void>
    > =>
      Effect.gen(function* () {
        // isBuilt waits for the page. Record inputs here so an obsolete page cannot publish meanwhile.
        if (current) {
          for (const path of paths) {
            if (isAnimationAsset(path) || path.endsWith(".motion3d.json") || documentKind(path)) {
              current.inputs.add(path);
            }
          }
        }
        const gate = yield* Deferred.make<void, unknown>();
        refreshGate = gate;
        const refreshExit = yield* Effect.exit(services.project.refresh(paths)).pipe(
          Effect.onInterrupt(() =>
            Deferred.fail(gate, new Error("[dev] dev server stopped")).pipe(Effect.asVoid),
          ),
        );
        if (Exit.isFailure(refreshExit)) {
          if (Cause.hasInterruptsOnly(refreshExit.cause)) {
            yield* Deferred.fail(gate, new Error("[dev] dev server stopped"));
            return yield* Effect.interrupt;
          }
          const error = Cause.squash(refreshExit.cause);
          yield* Deferred.fail(gate, error);
          // The page shows the error; it has to load again either way.
          reload();
          return Result.failVoid;
        }
        yield* Deferred.succeed(gate, undefined);
        if (refreshExit.value) {
          reload();
          return Result.failVoid;
        }
        return Result.succeed({ paths, seenReload: reloadVersion });
      });

    const inspectBatchEffect = ({
      paths: changed,
      seenReload,
    }: {
      readonly paths: ChangedPaths;
      readonly seenReload: number;
    }): Effect.Effect<void, unknown> =>
      Effect.gen(function* () {
        if (restartRequired || reloadVersion !== seenReload) return;
        // The backend may watch admin/api, but it never belongs to a game page.
        const paths = new Set([...changed].filter((path) => !path.startsWith("admin/")));
        if (paths.size === 0) return;
        const project = yield* services.project.current;
        const built = yield* Effect.tryPromise({
          try: () => isBuilt(project, paths),
          catch: (cause) => cause,
        });
        if (built || reloadVersion !== seenReload) return;
        if ([...paths].every((p) => isServerOnlyPath(project, p))) return;
        const files = yield* Effect.tryPromise({
          try: () => onlyPictures(project, paths),
          catch: (cause) => cause,
        });
        if (reloadVersion !== seenReload) return;
        if (!files) {
          if (currentHmr !== undefined) {
            const hmrPlan = currentHmr;
            const changedAbs = [...paths].map((path) => join(project.root, path));
            const hmrResult = yield* Effect.tryPromise({
              try: () => bundleIncrementalUiModules(project, changedAbs, hmrPlan, version + 1),
              catch: (cause) => cause,
            });
            if (reloadVersion !== seenReload) return;
            for (const warning of hmrResult.warnings) {
              logger("build").warn("{warning}", {
                warning: formatProblem(warning),
                problem: warning,
              });
            }
            if (!hmrResult.needsFullReload && hmrResult.modules.length > 0) {
              version++;
              current = undefined;
              const uiModules: HotUiModuleChange[] = [];
              for (const mod of hmrResult.modules) {
                hmrBlobs.set(mod.key, mod.blob);
                const change: HotUiModuleChange = {
                  path: mod.path,
                  url: mod.url,
                  hmrUrl: mod.hmrUrl,
                };
                changedUiModules.set(mod.path, { at: version, module: change });
                uiModules.push(change);
              }
              send(message({ uiModules }));
              return;
            }
          }
          if (currentSystemHmr !== undefined) {
            const sysPlan = currentSystemHmr;
            const changedAbs = [...paths].map((path) => join(project.root, path));
            const sysExit = yield* Effect.exit(
              Effect.tryPromise({
                try: () =>
                  bundleIncrementalSystemModules(project, changedAbs, sysPlan, version + 1),
                catch: (cause) => cause,
              }),
            );
            if (reloadVersion !== seenReload) return;
            if (Exit.isFailure(sysExit)) {
              report(Cause.squash(sysExit.cause));
              reload("swap-error");
              return;
            }
            const sysResult = sysExit.value;
            for (const warning of sysResult.warnings) {
              logger("build").warn("{warning}", {
                warning: formatProblem(warning),
                problem: warning,
              });
            }
            if (!sysResult.needsFullReload && sysResult.modules.length > 0) {
              version++;
              current = undefined;
              const systemModules: HotSystemModuleChange[] = [];
              for (const mod of sysResult.modules) {
                hmrBlobs.set(mod.key, mod.blob);
                const change: HotSystemModuleChange = {
                  path: mod.path,
                  url: mod.url,
                };
                changedSystemModules.set(mod.path, { at: version, module: change });
                systemModules.push(change);
              }
              send(message({ systemModules }));
              return;
            }
            if (sysResult.reloadReason) {
              reload(sysResult.reloadReason);
              return;
            }
          }
          reload();
          return;
        }
        version++;
        // Plugins may have made something of them.
        current = undefined;
        for (const file of files) changedPictures.set(file, version);
        send(message({ pictures: files }));
      });

    const subscription = yield* services.project.subscribe();
    yield* FiberSet.run(watchers)(
      subscription.stream.pipe(
        Stream.map((batch) => new Set([...batch.paths].filter((path) => !isAdminOnlyPath(path)))),
        Stream.filter((paths) => paths.size > 0),
        Stream.filterMapEffect((paths) =>
          refreshBatchEffect(paths).pipe(
            Effect.tap((res) =>
              Effect.gen(function* () {
                if (!onWatchSettled) return;
                const project = yield* services.project.current;
                const outcome = onWatchSettled(project, paths, Result.isFailure(res));
                if (Effect.isEffect(outcome)) yield* outcome;
              }),
            ),
          ),
        ),
        Stream.buffer({ capacity: "unbounded" }),
        Stream.runForEach((pending) =>
          inspectBatchEffect(pending).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                report(error);
                reload();
              }),
            ),
          ),
        ),
      ),
    );

    if (watchEngine) {
      const stream = yield* acquireWatchFolder(ENGINE_ROOT);
      yield* FiberSet.run(watchers)(
        Stream.runForEach(stream, () =>
          Effect.gen(function* () {
            const project = yield* services.project.current;
            yield* Effect.try({
              try: () =>
                assertEngineCurrent(project, [
                  ...engineInputs,
                  ...(restartRequired?.changed ?? []),
                ]),
              catch: (error) => error,
            });
            // The first page checks its own inputs before publication. A same-content
            // engine notification has no open page or diagnostic to refresh yet.
            if (!served && !restartRequired && reported === undefined) return;
            if (restartRequired) {
              restartRequired = undefined;
              onEngineChange?.(undefined);
            }
            reload();
          }).pipe(
            Effect.catch((error) =>
              Effect.sync(() => {
                if (error instanceof EngineRestartRequired) requireRestart(error);
                else report(error);
              }),
            ),
          ),
        ),
      );
    }

    const ensureCurrentGameBuild = async (): Promise<DevBuild> => {
      if (restartRequired) throw restartRequired;
      if (!current) {
        const inputs = new Set<string>();
        current = { page: runPromise(buildGameEffect(inputs)), inputs };
      }
      const build = await current.page;
      if (restartRequired) throw restartRequired;
      return build;
    };

    yield* services.server.route(
      "/",
      async () => {
        const headers = { ...NO_STORE, "Content-Type": "text/html; charset=utf-8" };
        const builtVersion = pageVersion();
        try {
          if (roomDev) {
            const project = await runPromise(services.project.current);
            return new Response(
              renderPairedRoomPage({
                projectName: project.config.name,
                generation: roomDev.generation,
                status: roomDev.status(),
                eventsUrl: ROOM_DEV_ROUTE_BASE + "/events",
              }),
              {
                headers: {
                  ...headers,
                  "X-Frame-Options": "DENY",
                  "Referrer-Policy": "no-referrer",
                },
              },
            );
          }
          const build = await ensureCurrentGameBuild();
          return new Response(build.html, { headers });
        } catch (error) {
          if (error instanceof EngineRestartRequired) requireRestart(error);
          const failure = restartRequired ?? error;
          report(failure);
          return new Response(errorPage(failure, builtVersion), { status: 500, headers });
        }
      },
      "game-routes",
    );

    if (roomDev) yield* registerRoomRoutes(services, roomDev, ensureCurrentGameBuild);

    yield* services.server.route(
      "/code/*",
      (_request, name) => {
        const file = served?.code.get(name) ?? previousWasm.get(name) ?? hmrBlobs.get(name);
        if (!file) return new Response(`Not found: ${name}`, { status: 404 });
        return new Response(file, { headers: NO_STORE });
      },
      "game-routes",
    );

    yield* services.server.route(
      EVENTS,
      (request) => {
        const seen = new URL(request.url).searchParams.get("version");
        let client: ReadableStreamDefaultController<string>;
        const stream = new ReadableStream<string>({
          start(controller) {
            client = controller;
            clients.add(client);
            const [id, number] = (seen ?? pageVersion()).split(".");
            const built = Number(number);
            if (restartRequired) {
              client.enqueue(
                `retry: ${RECONNECT_MS}\n${message({ restart: restartRequired.message })}`,
              );
              return;
            }
            if (id !== serverId || built < reloadVersion) return client.enqueue(RELOAD);
            // A page whose server stopped asks the next one soon, instead of after the browser's default seconds.
            client.enqueue(`retry: ${RECONNECT_MS}\n: connected\n\n`);
            const changed = [...changedPictures]
              .filter(([, at]) => at > built)
              .map(([file]) => file);
            if (changed.length > 0) client.enqueue(message({ pictures: changed }));
            const pendingUi = [...changedUiModules.values()]
              .filter(({ at }) => at > built)
              .map(({ module }) => module);
            if (pendingUi.length > 0) client.enqueue(message({ uiModules: pendingUi }));
            const pendingSystems = [...changedSystemModules.values()]
              .filter(({ at }) => at > built)
              .map(({ module }) => module);
            if (pendingSystems.length > 0)
              client.enqueue(message({ systemModules: pendingSystems }));
          },
          cancel() {
            clients.delete(client);
          },
        });
        return new Response(stream, {
          headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" },
        });
      },
      "game-routes",
    );
  });
}

const DEV_SERVER_STARTUP_TIMEOUT_MS = 15_000;
const DEV_DOTENV_PROBE_TIMEOUT_MS = 10_000;
const DEV_SERVER_SHUTDOWN_TIMEOUT_MS = 3_000;
const DEV_SERVER_RESTART_DEBOUNCE_MS = 150;

const STDOUT_READY_MARKER_PREFIX = "TAKTEN_SERVER_READY=";
const FORWARDED_SERVICE_ENV_KEYS = [
  "DATABASE_URL",
  "REDIS_URL",
  "S3_ENDPOINT",
  "S3_REGION",
  "S3_ACCESS_KEY",
  "S3_SECRET_KEY",
  "S3_FORCE_PATH_STYLE",
  "S3_BUCKETS",
] as const;

export type ServerReadinessMode = "ipc" | "stdout-marker";

function parseJsonServerReadyPort(line: string): number | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (!Predicate.isReadonlyObject(parsed)) return undefined;
  if (parsed._takten !== "server-ready") return undefined;
  const port = parsed.port;
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535) {
    return undefined;
  }
  return port;
}

async function probeHealthzUntilReady(
  origin: string,
  deadlineAtMs: number,
  signal: AbortSignal,
): Promise<string> {
  const healthUrl = `${origin}/healthz`;
  while (!signal.aborted) {
    const remaining = deadlineAtMs - Date.now();
    if (remaining <= 0) {
      throw new Error(`[dev] timed out waiting for GET ${healthUrl} -> 200`);
    }
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    signal.addEventListener("abort", onParentAbort, { once: true });
    const reqTimer = setTimeout(() => controller.abort(), Math.min(remaining, 1_000));
    try {
      const res = await fetch(healthUrl, { signal: controller.signal });
      if (res.status === 200) return origin;
    } catch {
      // Server may still be starting or draining; retry until deadline.
    } finally {
      clearTimeout(reqTimer);
      signal.removeEventListener("abort", onParentAbort);
    }
    if (signal.aborted) break;
    const sleepMs = Math.min(25, Math.max(0, deadlineAtMs - Date.now()));
    if (sleepMs <= 0) break;
    await abortableSleep(sleepMs, signal);
  }
  throw new Error(`[dev] aborted waiting for GET ${healthUrl}`);
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export type DotenvKeyState = "set" | "empty" | "absent";

export type DotenvProbeResult =
  | { readonly state: "set"; readonly value: string }
  | { readonly state: "empty" }
  | { readonly state: "absent" };

export interface ProbeDotenvOptions {
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Validates that a candidate backend URL is strictly an `http://` loopback origin with an explicit `1..65535` port. */
export function parseLoopbackOrigin(rawUrl: string): string | undefined {
  const match = /^http:\/\/([^/?#]+:\d+)\/?$/i.exec(rawUrl.trim());
  const parsed = match && parseLoopbackHostHeader(match[1]!);
  return parsed ? "http://" + parsed.host : undefined;
}

function buildDotenvProbeScript(targetKey: string, nonce: string): string {
  // Inline both `targetKey` and `nonce` as JSON literals so neither leaks into `process.env` or `process.argv`.
  return [
    `const k = ${JSON.stringify(targetKey)};`,
    `const n = ${JSON.stringify(nonce)};`,
    'if (typeof process.send !== "function") process.exit(2);',
    'process.on("message", (m) => { if (m && m.type === "takten:dotenv-ack" && m.nonce === n) process.exit(0); });',
    "const present = Object.hasOwn(process.env, k) && process.env[k] !== undefined;",
    "const raw = present ? String(process.env[k]) : null;",
    'const state = !present ? "absent" : raw === "" ? "empty" : "set";',
    'process.send({ type: "takten:dotenv-probe", nonce: n, state, value: state === "set" ? raw : null });',
  ].join(" ");
}

function isPlainTomlTable(value: unknown): value is Readonly<Record<string, unknown>> {
  if (!Predicate.isReadonlyObject(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeTomlValueKind(value: unknown): string {
  if (Array.isArray(value)) return "array";
  if (Predicate.isReadonlyObject(value)) {
    return Object.prototype.toString.call(value);
  }
  return typeof value;
}

/**
 * Builds the temporary `--config` `bunfig.toml` for the `.env` IPC probe: always forces
 * `preload = []` so project/user `preload` scripts never execute inside the probe's trust
 * boundary, while forwarding any `env` / `[env].file` dotenv policy from `projectRoot/bunfig.toml`
 * (and failing explicitly on unreadable or malformed `bunfig.toml`, matching the real backend).
 */
export async function buildProbeBunfigToml(projectRoot: string): Promise<string> {
  const bunfigPath = join(projectRoot, "bunfig.toml");
  let rawToml: string;
  try {
    rawToml = await readFile(bunfigPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return "preload = []\n";
    }
    throw new Error(
      `[dev] failed to read "${bunfigPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(rawToml);
  } catch (error) {
    throw new Error(
      `[dev] failed to parse "${bunfigPath}": ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!isPlainTomlTable(parsed)) {
    throw new Error(`[dev] invalid bunfig root in "${bunfigPath}": expected TOML table`);
  }

  const envConfig = Object.hasOwn(parsed, "env") ? parsed["env"] : undefined;
  if (envConfig === undefined || envConfig === null) {
    return "preload = []\n";
  }
  if (Predicate.isBoolean(envConfig)) {
    return `preload = []\nenv = ${envConfig}\n`;
  }
  if (isPlainTomlTable(envConfig)) {
    const fileConfig = Object.hasOwn(envConfig, "file") ? envConfig["file"] : undefined;
    if (fileConfig === undefined || fileConfig === null) {
      return "preload = []\n";
    }
    if (Predicate.isBoolean(fileConfig)) {
      return `preload = []\n[env]\nfile = ${fileConfig}\n`;
    }
    throw new Error(
      `[dev] invalid "env.file" in "${bunfigPath}": expected boolean or null, got ${describeTomlValueKind(fileConfig)}`,
    );
  }
  throw new Error(
    `[dev] invalid "env" in "${bunfigPath}": expected boolean, null, or table, got ${describeTomlValueKind(envConfig)}`,
  );
}

/**
 * Runs an isolated Bun `.env` IPC probe in `projectRoot` with `--config=<isolatedBunfig>`
 * (`preload = []` plus `projectRoot/bunfig.toml`'s `env` policy) so project/user `preload`
 * scripts never execute inside the probe's trust boundary while Bun's `.env*` loading matches
 * the actual backend process.
 */
export async function runDotenvIpcProbe(
  projectRoot: string,
  probeEnv: Record<string, string | undefined>,
  buildScript: (nonce: string) => string,
  options: ProbeDotenvOptions = {},
): Promise<DotenvProbeResult> {
  if (options.signal?.aborted) {
    throw new Error(`[dev] aborted while evaluating .env in "${projectRoot}"`);
  }
  const timeoutMs = options.timeoutMs ?? DEV_DOTENV_PROBE_TIMEOUT_MS;
  const nonce = randomBytes(16).toString("hex");
  const probeBunfig = await buildProbeBunfigToml(projectRoot);
  if (options.signal?.aborted) {
    throw new Error(`[dev] aborted while evaluating .env in "${projectRoot}"`);
  }
  const tempConfigDir = await mkdtemp(join(tmpdir(), "takten-dotenv-probe-"));
  const tempBunfigPath = join(tempConfigDir, "bunfig.toml");

  let child: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    if (child) void killServerProcess(child);
  };

  try {
    await Bun.write(tempBunfigPath, probeBunfig);
    if (options.signal?.aborted) {
      throw new Error(`[dev] aborted while evaluating .env in "${projectRoot}"`);
    }

    let receipt: DotenvProbeResult | undefined;
    child = Bun.spawn(
      [process.execPath, "--no-install", `--config=${tempBunfigPath}`, "-e", buildScript(nonce)],
      {
        cwd: projectRoot,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        env: probeEnv,
        ipc(message, childProc) {
          if (typeof message !== "object" || message === null) return;
          const payload = message as {
            readonly type?: unknown;
            readonly nonce?: unknown;
            readonly state?: unknown;
            readonly value?: unknown;
          };
          if (payload.type !== "takten:dotenv-probe" || payload.nonce !== nonce) {
            return;
          }
          if (
            payload.state === "set" &&
            typeof payload.value === "string" &&
            payload.value.length > 0
          ) {
            receipt = { state: "set", value: payload.value };
          } else if (payload.state === "empty" && payload.value === null) {
            receipt = { state: "empty" };
          } else if (payload.state === "absent" && payload.value === null) {
            receipt = { state: "absent" };
          } else {
            return;
          }
          try {
            childProc.send({ type: "takten:dotenv-ack", nonce });
          } catch {
            // Child closed IPC right after sending receipt.
          }
        },
      },
    );

    options.signal?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      timedOut = true;
      if (child) void killServerProcess(child);
    }, timeoutMs);

    const [, , exitCode] = await Promise.all([
      child.stdout.pipeTo(new WritableStream()),
      child.stderr.pipeTo(new WritableStream()),
      child.exited,
    ]);
    if (aborted) {
      throw new Error(`[dev] aborted while evaluating .env in "${projectRoot}"`);
    }
    if (timedOut) {
      throw new Error(`[dev] timed out evaluating .env in "${projectRoot}" after ${timeoutMs} ms`);
    }

    if (exitCode !== 0) {
      throw new Error(`[dev] failed to evaluate .env in "${projectRoot}" (exit code ${exitCode})`);
    }
    if (receipt === undefined) {
      throw new Error(
        `[dev] .env probe in "${projectRoot}" exited without delivering structured IPC receipt`,
      );
    }
    return receipt;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    if (child && child.exitCode === null) {
      await killServerProcess(child);
    }
    await rm(tempConfigDir, { recursive: true, force: true });
  }
}

/**
 * Evaluates a key in `projectRoot`'s `.env*` files as `"set" | "empty" | "absent"` using Bun's
 * native `.env` loader with `preload = []` isolation and out-of-band IPC delivery.
 */
export async function probeProjectDotenvKey(
  projectRoot: string,
  targetKey: string,
  baseEnv: NodeJS.ProcessEnv = process.env,
  options: ProbeDotenvOptions = {},
): Promise<DotenvProbeResult> {
  const probeEnv: Record<string, string | undefined> = {
    ...baseEnv,
    NODE_ENV: baseEnv["NODE_ENV"] === "production" ? "production" : "development",
  };
  delete probeEnv[targetKey];
  return runDotenvIpcProbe(
    projectRoot,
    probeEnv,
    (nonce) => buildDotenvProbeScript(targetKey, nonce),
    options,
  );
}

export async function killServerProcess(
  child: Bun.Subprocess<"ignore", "pipe", "pipe">,
): Promise<void> {
  if (child.exitCode !== null) return;
  child.kill("SIGTERM");
  const exited = await Promise.race([
    child.exited.then(() => true),
    Bun.sleep(DEV_SERVER_SHUTDOWN_TIMEOUT_MS).then(() => false),
  ]);
  if (!exited && child.exitCode === null) {
    child.kill("SIGKILL");
    await child.exited;
  }
}

export async function spawnProjectBackend(
  project: Project,
  serverEntry: string,
  childEnv: Record<string, string | undefined>,
  options: {
    readonly readinessMode?: ServerReadinessMode;
    readonly onIpc?: (message: unknown) => void;
    readonly startupTimeoutMs?: number;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly child: Bun.Subprocess<"ignore", "pipe", "pipe">; readonly origin: string }> {
  if (options.signal?.aborted) {
    throw new Error(
      `[dev] aborted starting server "${project.config.server?.entry ?? serverEntry}"`,
    );
  }
  const readinessMode: ServerReadinessMode = options.readinessMode ?? "ipc";
  const startupTimeoutMs = options.startupTimeoutMs ?? DEV_SERVER_STARTUP_TIMEOUT_MS;
  const deadlineAtMs = Date.now() + startupTimeoutMs;
  const probeController = new AbortController();
  let resolveOrigin: ((origin: string) => void) | undefined;
  let rejectOrigin: ((error: Error) => void) | undefined;
  let found = false;
  let jsonProbeStarted = false;
  const originReady = new Promise<string>((res, rej) => {
    resolveOrigin = res;
    rejectOrigin = rej;
  });
  const onExternalAbort = () => {
    probeController.abort(options.signal?.reason);
    if (!found) {
      rejectOrigin?.(
        new Error(`[dev] aborted starting server "${project.config.server?.entry ?? serverEntry}"`),
      );
    }
  };
  options.signal?.addEventListener("abort", onExternalAbort, { once: true });

  const acceptCandidateUrl = (candidateUrl: string): boolean => {
    if (found) return true;
    const validated = parseLoopbackOrigin(candidateUrl);
    if (validated === undefined) return false;
    found = true;
    probeController.abort();
    resolveOrigin?.(validated);
    return true;
  };

  const child = Bun.spawn([process.execPath, "--no-install", serverEntry], {
    cwd: project.root,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnv,
    ...(readinessMode === "ipc"
      ? {
          ipc(message) {
            options.onIpc?.(message);
            if (
              typeof message === "object" &&
              message !== null &&
              (message as { readonly type?: unknown }).type === "takten:server-ready" &&
              typeof (message as { readonly url?: unknown }).url === "string"
            ) {
              if (
                !acceptCandidateUrl((message as { readonly url: string }).url) &&
                project.config.server?.regions
              ) {
                rejectOrigin?.(
                  new Error(
                    "[dev] invalid loopback readiness IPC from " + project.config.server.entry,
                  ),
                );
              }
            }
          },
        }
      : {}),
  });

  const drainStderr = child.stderr.pipeTo(new WritableStream());
  const inspectMarkerLine = (line: string): void => {
    if (found || options.onIpc) return;
    const trimmed = line.trim();
    if (readinessMode === "stdout-marker") {
      if (trimmed.startsWith(STDOUT_READY_MARKER_PREFIX)) {
        acceptCandidateUrl(trimmed.slice(STDOUT_READY_MARKER_PREFIX.length).trim());
      }
      return;
    }
    if (jsonProbeStarted) return;
    const jsonPort = parseJsonServerReadyPort(trimmed);
    if (jsonPort === undefined) return;
    const candidateOrigin = parseLoopbackOrigin(`http://127.0.0.1:${jsonPort}`);
    if (candidateOrigin === undefined) return;
    jsonProbeStarted = true;
    void probeHealthzUntilReady(candidateOrigin, deadlineAtMs, probeController.signal).then(
      (origin) => {
        acceptCandidateUrl(origin);
      },
      () => {
        // Timeout / abort / child exit handlers report the exact failure reason.
      },
    );
  };

  const drainStdout = (async () => {
    const reader = child.stdout.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          if (!found) {
            buffered += decoder.decode();
            for (const line of buffered.split(/\r?\n/)) inspectMarkerLine(line);
          }
          break;
        }
        // In IPC mode, ordinary stdout/stderr loopback URLs are ignored; only exact JSON `{"_takten":"server-ready","port":<n>}` triggers `/healthz` probing.
        if (!found) {
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split(/\r?\n/);
          buffered = (lines.pop() ?? "").slice(-8192);
          for (const line of lines) inspectMarkerLine(line);
        }
      }
    } catch {
      // Child closed stdout during shutdown.
    }
  })();

  void (async () => {
    try {
      const code = await child.exited;
      probeController.abort();
      await Promise.all([drainStdout, drainStderr]);
      if (!found) {
        rejectOrigin?.(
          new Error(
            `[dev] server "${project.config.server?.entry ?? serverEntry}" exited with code ${code} before reporting readiness via ${readinessMode}`,
          ),
        );
      }
    } catch (cause) {
      probeController.abort();
      if (!found) {
        rejectOrigin?.(cause instanceof Error ? cause : new Error(String(cause)));
      }
    }
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const origin = await Promise.race([
      originReady,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => {
          probeController.abort();
          rej(
            new Error(
              `[dev] server "${project.config.server?.entry ?? serverEntry}" did not report a ready loopback URL within ${startupTimeoutMs} ms`,
            ),
          );
        }, startupTimeoutMs);
      }),
    ]);
    return { child, origin };
  } catch (error) {
    probeController.abort();
    await killServerProcess(child);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onExternalAbort);
  }
}

function resolveDevServicesEnvEffect(
  project: Project,
  baseEnv: NodeJS.ProcessEnv,
  options: { readonly noServices: boolean; readonly approveServices: boolean },
): Effect.Effect<Record<string, string>, unknown> {
  return Effect.gen(function* () {
    if (options.noServices || !hasConfiguredServices(project.config.services)) {
      return {};
    }
    const dockerOpt = yield* Effect.serviceOption(DockerRunner);
    const proberOpt = yield* Effect.serviceOption(ServiceProber);
    const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);

    const runUpAndRead = Effect.gen(function* () {
      yield* servicesUp(project, {
        approve: options.approveServices,
        hostEnv: baseEnv,
      });
      return yield* readServicesEnv(project);
    });

    if (Option.isSome(dockerOpt) && Option.isSome(proberOpt)) {
      return yield* runUpAndRead.pipe(
        Effect.provideService(DockerRunner, dockerOpt.value),
        Effect.provideService(ServiceProber, proberOpt.value),
      );
    }
    if (Option.isSome(spawnerOpt)) {
      return yield* runUpAndRead.pipe(
        Effect.provide(DevServicesLive),
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawnerOpt.value),
      );
    }
    return yield* Effect.fail(
      new Error(
        '[dev] takten.json declares "services" but DockerRunner/ChildProcessSpawner is unavailable (pass --no-services to skip Docker)',
      ),
    );
  });
}

async function computeBackendChildEnv(
  project: Project,
  baseEnv: NodeJS.ProcessEnv,
  servicesEnv: Readonly<Record<string, string>>,
  ephemeralTicketSecretRef: { value?: string },
  options: {
    readonly signal?: AbortSignal;
    readonly generation?: string;
    readonly roomPeers?: 2;
  } = {},
): Promise<Record<string, string | undefined>> {
  const childEnv: Record<string, string | undefined> = {
    ...minimalToolEnv(baseEnv),
    ...servicesEnv,
    NODE_ENV: baseEnv["NODE_ENV"] === "production" ? "production" : "development",
    HOST: "127.0.0.1",
    PORT: "0",
    TAKTEN_DEV: "1",
    ...(options.generation !== undefined ? { TAKTEN_DEV_GENERATION: options.generation } : {}),
    ...(options.roomPeers !== undefined ? { TAKTEN_ROOM_PEERS: String(options.roomPeers) } : {}),
  };

  for (const key of new Set([...FORWARDED_SERVICE_ENV_KEYS, ...Object.keys(servicesEnv)])) {
    if (Object.hasOwn(baseEnv, key) && baseEnv[key] !== undefined) {
      childEnv[key] = baseEnv[key];
    }
  }

  const hasCallerSecret =
    Object.hasOwn(baseEnv, "TICKET_SECRET") && baseEnv["TICKET_SECRET"] !== undefined;
  if (hasCallerSecret) {
    // Explicit caller environment always wins verbatim (including explicit empty string `""`, which must never be masked).
    childEnv["TICKET_SECRET"] = baseEnv["TICKET_SECRET"];
  } else {
    const probeResult = await probeProjectDotenvKey(
      project.root,
      "TICKET_SECRET",
      baseEnv,
      options,
    );
    switch (probeResult.state) {
      case "set":
      case "empty":
        // Let the backend Bun process natively load `.env*` (preserving expanded values or explicit empty string `""`).
        delete childEnv["TICKET_SECRET"];
        break;
      case "absent":
        if (ephemeralTicketSecretRef.value === undefined) {
          ephemeralTicketSecretRef.value = randomBytes(32).toString("hex");
          logger("build").info("Generated ephemeral TICKET_SECRET for local dev server {entry}", {
            entry: project.config.server?.entry ?? "src/server/main.ts",
          });
        }
        childEnv["TICKET_SECRET"] = ephemeralTicketSecretRef.value;
        break;
    }
  }

  return childEnv;
}

interface ServerWatchMatch {
  readonly restart: boolean;
  readonly migrationsChanged: boolean;
  readonly configChanged: boolean;
}

function classifyServerWatchPaths(project: Project, paths: ChangedPaths): ServerWatchMatch {
  const serverCfg = project.config.server;
  const configChanged = paths.has("takten.json") || paths.has("");
  if (!serverCfg) {
    return { restart: configChanged, migrationsChanged: configChanged, configChanged };
  }
  const migDir = serverCfg.migrationsDir.replace(/^\/+|\/+$/g, "");
  const watchDirs = serverCfg.watchDirs.map((dir) => dir.replace(/^\/+|\/+$/g, ""));
  const directEntries = new Set(
    [serverCfg.entry, serverCfg.apiEntry, serverCfg.gameEntry]
      .filter((item): item is string => item !== undefined)
      .map((item) => item.replaceAll("\\", "/").replace(/^\.\//, "")),
  );

  let migrationsChanged = false;
  let codeChanged = false;
  for (const raw of paths) {
    const rel = raw.replaceAll("\\", "/").replace(/^\.\//, "");
    if (rel === "") {
      migrationsChanged = true;
      codeChanged = true;
      continue;
    }
    if ((rel === migDir || rel.startsWith(`${migDir}/`)) && rel.endsWith(".sql")) {
      migrationsChanged = true;
      continue;
    }
    if (
      directEntries.has(rel) ||
      watchDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`))
    ) {
      codeChanged = true;
    }
  }
  return {
    restart: configChanged || migrationsChanged || codeChanged,
    migrationsChanged,
    configChanged,
  };
}

interface BackendController {
  readonly onWatchSettled: (
    project: Project,
    paths: ChangedPaths,
    refreshed: boolean,
  ) => Effect.Effect<void, unknown>;
  readonly onFullReload?: () => void;
  readonly setPublicOrigin: (origin: string) => Effect.Effect<void, unknown>;
}

/**
 * Starts the project's configured backend server in an ephemeral local process, injects Docker
 * `servicesEnv` (unless `--no-services`), proxies `apiPrefix`, `rpcPrefix` (HTTP + WS), and
 * `wsPrefix` (WS) via single-shot `node:http` `Upgrade` handshakes, and hot-restarts on watched changes.
 */
function registerServerProxyRoutes(
  services: DevServerServices,
  initialProject: Project,
  baseEnv: NodeJS.ProcessEnv,
  options: {
    readonly onError: (error: unknown) => void;
    readonly noServices: boolean;
    readonly approveServices: boolean;
    readonly roomDev?: RoomDevController;
    readonly serviceRoot?: string;
  },
): Effect.Effect<BackendController, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const ambient = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(ambient);
    const serverCfg = initialProject.config.server;
    if (!serverCfg) {
      return {
        onWatchSettled: () => Effect.void,
        setPublicOrigin: () => Effect.void,
      };
    }

    const serverEntry = yield* Effect.try({
      try: () => resolveContainedServerEntry(initialProject, "entry", serverCfg.entry),
      catch: (error) => error,
    });

    // Materialize `.takten/` configs, `@project/migrations.gen`, and modules before spawning.
    yield* services.build.ensureTypes();

    const serviceProject = (project: Project) =>
      options.serviceRoot ? { ...project, root: options.serviceRoot } : project;
    let servicesEnv = yield* resolveDevServicesEnvEffect(serviceProject(initialProject), baseEnv, {
      noServices: options.noServices,
      approveServices: options.approveServices,
    });
    const servicesHashOf = (servicesCfg: Project["config"]["services"]): string =>
      servicesCfg !== undefined ? allServicesConfigHash(servicesCfg) : "";
    let lastServicesHash = servicesHashOf(initialProject.config.services);
    const ephemeralSecretRef: { value?: string } = {};

    const shutdownController = new AbortController();
    const initialGeneration = options.roomDev?.generation ?? randomUUID();

    const parentScope = yield* Effect.scope;
    const room = options.roomDev;
    let publicOrigin: string | undefined;
    let closed = false;
    let procEpoch = 1;
    const spawn = async (
      project: Project,
      entry: string,
      generation: string,
      signal: AbortSignal,
    ) => {
      const env = await computeBackendChildEnv(project, baseEnv, servicesEnv, ephemeralSecretRef, {
        signal,
        generation,
        ...(room && { roomPeers: 2 as const }),
      });
      const regional = !!project.config.server?.regions;
      let acknowledge: ((message: unknown) => void) | undefined;
      const { child, origin } = await spawnProjectBackend(project, entry, env, {
        signal,
        ...((room || regional) && { onIpc: (message: unknown) => acknowledge?.(message) }),
      });
      const pair = async (outer: string, signal: AbortSignal) => {
        if (!room && !regional) return;
        const failure = new Error(
          "[dev] server.entry did not acknowledge takten:dev-origin for the current generation. Enable pairedDevelopment on the bundled room server.",
        );
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)]);
        await new Promise<void>((resolve, reject) => {
          const fail = () => reject(failure);
          if (deadline.aborted || child.exitCode !== null) return fail();
          deadline.addEventListener("abort", fail, { once: true });
          acknowledge = (msg) => {
            if (
              Predicate.isReadonlyObject(msg) &&
              msg.type === "takten:dev-origin-ack" &&
              msg.generation === generation &&
              msg.origin === outer
            ) {
              deadline.removeEventListener("abort", fail);
              resolve();
            }
          };
          void child.exited.then(fail);
          try {
            child.send({ type: "takten:dev-origin", generation, origin: outer });
          } catch {
            fail();
          }
        }).finally(() => {
          acknowledge = undefined;
        });
      };
      return { child, origin, generation, pair, project };
    };
    type Backend = Awaited<ReturnType<typeof spawn>>;
    let routes: Scope.Closeable | undefined;
    const install = Effect.fn("Dev.installBackend")(function* (backend: Backend) {
      const scope = yield* Scope.fork(parentScope);
      routes = scope;
      yield* registerBackendRoutes(
        services,
        backend.project.config.server!,
        backend.origin,
        backend.generation,
        room,
      ).pipe(Scope.provide(scope));
      const outer = publicOrigin;
      if ((room || backend.project.config.server?.regions) && outer) {
        yield* runCancellablePromise(
          (signal) => backend.pair(outer, signal),
          (error) => error,
          shutdownController.signal,
        );
        if (
          closed ||
          backend.child.exitCode !== null ||
          (room && !room.activateGeneration(backend.generation))
        )
          return yield* Effect.fail(new Error("[dev] paired generation ended during startup"));
        void backend.child.exited.then((code) => {
          if (!closed && room && backend.generation === room.generation) {
            const error = new Error("[dev] paired backend exited with code " + code);
            room.failGeneration(backend.generation, error.message);
            options.onError(error);
          }
        });
      }
    });
    let activeBackend: Backend | undefined = yield* runCancellablePromise(
      (signal) => spawn(initialProject, serverEntry, initialGeneration, signal),
      (cause) => cause,
      shutdownController.signal,
    );
    let debounceTimer: ReturnType<typeof setTimeout> | undefined;
    let pendingProject: Project | undefined;
    let pendingMigrationsChanged = false;
    let pendingConfigChanged = false;
    let restartChain: Promise<void> = Promise.resolve();

    const setPublicOrigin = (origin: string) => {
      publicOrigin = origin;
      room?.setPublicOrigin(origin);
      return activeBackend && (room || activeBackend.project.config.server?.regions)
        ? install(activeBackend)
        : Effect.void;
    };
    yield* Effect.addFinalizer(() =>
      Effect.promise(async () => {
        closed = true;
        procEpoch += 1;
        shutdownController.abort(new Error("dev server scope closed"));
        if (debounceTimer !== undefined) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
        pendingProject = undefined;
        pendingMigrationsChanged = false;
        pendingConfigChanged = false;
        if (routes) await runPromise(Scope.close(routes, Exit.void));
        await restartChain;
        const running = activeBackend;
        activeBackend = undefined;
        if (running) {
          await killServerProcess(running.child);
        }
      }).pipe(Effect.ignore),
    );

    if (!room && !initialProject.config.server?.regions) yield* install(activeBackend);
    const performRestart = async (
      nextProject: Project,
      migrationsChanged: boolean,
      configChanged: boolean,
    ) => {
      if (closed) return;
      const myEpoch = ++procEpoch;
      const nextGeneration = room?.beginGeneration() ?? randomUUID();

      const prevBackend = activeBackend;
      activeBackend = undefined;
      if (routes) await runPromise(Scope.close(routes, Exit.void));
      if (prevBackend) {
        await killServerProcess(prevBackend.child);
      }
      if (closed || procEpoch !== myEpoch) return;

      const nextServerCfg = nextProject.config.server;
      if (!nextServerCfg) {
        options.roomDev?.failGeneration(
          nextGeneration,
          'takten.json removed "server.entry" during paired room dev',
        );
        return;
      }
      try {
        const nextEntry = resolveContainedServerEntry(nextProject, "entry", nextServerCfg.entry);

        if (configChanged) {
          const nextServicesHash = servicesHashOf(nextProject.config.services);
          if (nextServicesHash !== lastServicesHash) {
            servicesEnv = await runPromise(
              resolveDevServicesEnvEffect(serviceProject(nextProject), baseEnv, {
                noServices: options.noServices,
                approveServices: options.approveServices,
              }),
            );
            lastServicesHash = nextServicesHash;
          }
        }
        if (closed || procEpoch !== myEpoch) return;

        if (migrationsChanged || configChanged) {
          await runPromise(
            services.build.ensureTypes(
              undefined,
              new Set(configChanged ? ["configs", "migrations", "modules"] : ["migrations"]),
            ),
          );
        }
        if (closed || procEpoch !== myEpoch) return;

        const spawned = await spawn(
          nextProject,
          nextEntry,
          nextGeneration,
          shutdownController.signal,
        );
        if (closed || procEpoch !== myEpoch) {
          await killServerProcess(spawned.child);
          return;
        }
        activeBackend = spawned;
        await runPromise(install(spawned));
      } catch (error) {
        if (routes) await runPromise(Scope.close(routes, Exit.void));
        if (activeBackend) await killServerProcess(activeBackend.child);
        activeBackend = undefined;
        if (!closed && procEpoch === myEpoch) {
          const failure = room
            ? new Error(
                "[dev] paired backend replacement failed during startup or origin acknowledgement",
              )
            : error;
          room?.failGeneration(nextGeneration, String(failure));
          options.onError(failure);
        }
      }
    };

    const scheduleRestart = (project: Project, match: ServerWatchMatch) => {
      if (closed || !match.restart) return;
      pendingProject = project;
      pendingMigrationsChanged ||= match.migrationsChanged;
      pendingConfigChanged ||= match.configChanged;
      if (debounceTimer !== undefined) clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => {
        debounceTimer = undefined;
        const targetProject = pendingProject;
        const migrationsChanged = pendingMigrationsChanged;
        const configChanged = pendingConfigChanged;
        pendingProject = undefined;
        pendingMigrationsChanged = false;
        pendingConfigChanged = false;
        if (!targetProject || closed) return;
        restartChain = restartChain
          .then(() => performRestart(targetProject, migrationsChanged, configChanged))
          .catch((error) => {
            if (!closed) {
              if (room) room.failGeneration(room.generation, "Backend shutdown failed");
              options.onError(room ? new Error("[dev] paired backend shutdown failed") : error);
            }
          });
      }, DEV_SERVER_RESTART_DEBOUNCE_MS);
    };

    return {
      onWatchSettled: (project: Project, paths: ReadonlySet<string>) =>
        Effect.sync(() => {
          const match = classifyServerWatchPaths(project, paths);
          if (match.restart) scheduleRestart(project, match);
        }),
      ...(room && {
        onFullReload: () => {
          if (activeBackend && !pendingProject)
            scheduleRestart(activeBackend.project, {
              restart: true,
              migrationsChanged: false,
              configChanged: false,
            });
        },
      }),
      setPublicOrigin,
    };
  });
}

/** Serves the open project with live reload for the lifetime of the caller's `Scope`. */
export function startDevServer(
  host: ToolHost | DevServerServices,
  {
    onError,
    scene,
    watchEngine,
    onEngineChange,
    env,
    noServices = false,
    noServer = false,
    approveServices = false,
    roomPeers,
    roomDevMeta,
    revision,
    serviceRoot,
    ...listen
  }: DevServerOptions,
): Effect.Effect<DevServerHandle, unknown, Scope.Scope> {
  return Effect.gen(function* () {
    const services = yield* resolveDevServerServices(host);
    const project = yield* services.project.current;
    const {
      TAKTEN_FRAME_PAIR: pairing,
      TAKTEN_FRAME_EDITOR: editorOrigin,
      ...baseEnv
    } = env ?? process.env;
    if (pairing) {
      const origin = parseLoopbackOrigin(editorOrigin ?? "");
      if (!origin)
        return yield* Effect.fail(
          new Error("[trace] set TAKTEN_FRAME_EDITOR to the local editor origin"),
        );
      yield* registerDeviceRoutes(services.server, pairing, origin);
    }

    let roomDev: RoomDevController | undefined;
    if (roomPeers !== undefined) {
      yield* Effect.try({
        try: () =>
          validateRoomDevLaunch({
            project,
            roomPeers,
            hostname: listen.hostname,
            noServer,
            scene,
          }),
        catch: (error) => error,
      });
      roomDev = new RoomDevController(roomDevMeta);
      listen.hostname = listen.hostname
        .trim()
        .toLowerCase()
        .replace(/^\[::1\]$/, "::1");
    }

    let backendController: BackendController | undefined;
    if (!noServer && project.config.server !== undefined) {
      backendController = yield* registerServerProxyRoutes(services, project, baseEnv, {
        onError,
        noServices,
        approveServices,
        ...(roomDev && { roomDev }),
        ...(serviceRoot && { serviceRoot }),
      });
    } else if (!noServices && hasConfiguredServices(project.config.services)) {
      yield* resolveDevServicesEnvEffect(
        serviceRoot ? { ...project, root: serviceRoot } : project,
        baseEnv,
        {
          noServices,
          approveServices,
        },
      );
    }
    yield* registerAssetRoutes(services);
    yield* registerGameRoutes(services, {
      onError,
      revision,
      scene,
      watchEngine,
      onEngineChange,
      ...(roomDev && { roomDev }),
      ...(backendController !== undefined
        ? {
            onWatchSettled: backendController.onWatchSettled,
            ...(backendController.onFullReload && { onFullReload: backendController.onFullReload }),
          }
        : {}),
    });
    const listening = yield* services.server.listen(listen);
    if (roomDev) yield* Effect.addFinalizer(() => Effect.sync(() => roomDev.dispose()));
    const boundOrigin = parseLoopbackOrigin(
      listening.port === 80 ? "http://" + new URL(listening.url).hostname + ":80" : listening.url,
    );
    if (boundOrigin !== undefined) {
      if (backendController) yield* backendController.setPublicOrigin(boundOrigin);
    } else if (roomDev !== undefined || (backendController && project.config.server?.regions)) {
      return yield* Effect.fail(
        new Error(
          `[dev] room development requires a validated loopback listener origin, got "${listening.url}"`,
        ),
      );
    }
    return {
      ...listening,
      ...(roomDev !== undefined ? { roomDev, url: roomDev.launchUrl } : {}),
    };
  });
}
