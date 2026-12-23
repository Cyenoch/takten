import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { compileCatalog } from "@takten/i18n/compiler";
import { logLayer } from "@takten/log/effect";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { prefabName } from "@takten/scene";
import {
  configFile,
  createHostEffect,
  problemFile,
  TARGETS,
  type Project,
  type ToolHost,
} from "@takten/tools-host";
import { Context as EffectContext, Effect, Exit, Layer, Scope } from "effect";

import { AssetsServiceKey, looseAssets, type AssetsServiceShape } from "./assets";
import { BuildServiceKey, type BuildServiceShape } from "./build";
import { codeForRun } from "./codeHash";
import { generatedModule } from "./engineResolver";
import { compileProjectI18n } from "./i18n";
import { buildTools } from "./index";
import { documentsInCode, type GeneratedDocuments } from "./projectTypes";
import { withAssetPaths } from "./runtime/assetPaths";
import type { GameModule } from "./runtime/createGameApp";
import { openRun, type GameRun } from "./runtime/gameRun";
import { headlessGeometryCheck } from "./runtime/physicsGeometry";
import { resolveCodeSubpackages } from "./subpackages";
import type { TestGameOptions } from "./testing";

interface TestProject {
  readonly host: ToolHost;
  readonly project: Project;
  readonly assets: AssetsServiceShape;
  readonly build: BuildServiceShape;
  readonly documents: GeneratedDocuments;
  readonly codeHash: string;
  readonly wasm: ReadonlyMap<string, Uint8Array>;
  projectOpen: boolean;
  activeRuns: number;
  lifecycle: Promise<void>;
}

function projectRoot(dir: string): string {
  for (let at = resolve(dir); ; at = dirname(at)) {
    if (existsSync(configFile(at))) return realpathSync(at);
    if (at === dirname(at)) throw new Error(`[test] ${dir} is not in a project: no takten.json`);
  }
}

/**
 * Raised when strict/frozen test mode (`{ frozen: true }` or `TAKTEN_FROZEN=1`) detects that `.takten/documents.ts`
 * was stale and had to be regenerated, or when an already-imported module export is non-writable and cannot be
 * refreshed in-place.
 */
class StaleDocumentsError extends Error {
  override readonly name = "StaleDocumentsError";
}

function isFrozenDocumentsMode(options: TestGameOptions): boolean {
  const envValue = process.env["TAKTEN_FROZEN"];
  return options.frozen === true || envValue === "1" || envValue === "true";
}

async function readTextIfExists(file: string): Promise<string | undefined> {
  if (!existsSync(file)) return undefined;
  return Bun.file(file).text();
}

function syncRecordInPlace(
  target: Record<string, unknown>,
  fresh: Record<string, unknown>,
): boolean {
  if (Object.isFrozen(target)) return false;
  for (const key of Object.keys(target)) {
    if (!Object.hasOwn(fresh, key)) delete target[key];
  }
  for (const [key, value] of Object.entries(fresh)) {
    target[key] = value;
  }
  return true;
}

function syncArrayInPlace(target: unknown[], fresh: readonly unknown[]): boolean {
  if (Object.isFrozen(target)) return false;
  target.splice(0, target.length, ...fresh);
  return true;
}

function expectedPrefabFiles(data: GeneratedDocuments["data"]): Record<string, string> {
  const entries: Record<string, string> = {};
  for (const file of Object.keys(data)) {
    if (file.endsWith(".prefab")) {
      entries[prefabName(file)] = file;
    }
  }
  return entries;
}

async function assertFresh(
  project: Project,
  documents: GeneratedDocuments,
  previousDiskText: string | undefined,
  frozen: boolean,
): Promise<void> {
  const file = generatedModule(project, "documents");
  const prefabsFile = generatedModule(project, "prefabs");
  const currentDiskText = await readTextIfExists(file);
  const diskRegenerated = previousDiskText !== currentDiskText;
  const loaded = (await import(file)) as {
    documents?: Record<string, unknown>;
    navigation3D?: Record<string, unknown>;
    names?: Record<string, unknown>;
    playedByCode?: unknown[];
    prefabFiles?: Record<string, string>;
  };
  const loadedPrefabs = existsSync(prefabsFile)
    ? ((await import(prefabsFile)) as { prefabFiles?: Record<string, string> })
    : undefined;

  const freshDocuments = JSON.parse(
    JSON.stringify(documentsInCode(project, documents.data)),
  ) as Record<string, unknown>;
  const freshNames = JSON.parse(JSON.stringify(documents.names)) as Record<string, unknown>;
  const freshPlayedByCode = JSON.parse(JSON.stringify(documents.playedByCode)) as unknown[];
  const freshPrefabFiles = expectedPrefabFiles(documents.data);

  const docsStale = !Bun.deepEquals(loaded.documents, freshDocuments);
  const namesStale = !Bun.deepEquals(loaded.names, freshNames);
  const playedStale = !Bun.deepEquals(loaded.playedByCode, freshPlayedByCode);
  const prefabsStale =
    loadedPrefabs?.prefabFiles !== undefined &&
    !Bun.deepEquals(loadedPrefabs.prefabFiles, freshPrefabFiles);
  const mapsStale = !Bun.deepEquals(loaded.navigation3D, documents.navigation3D);
  const cachedStale = mapsStale || docsStale || namesStale || playedStale || prefabsStale;

  if (frozen) {
    if (cachedStale || diskRegenerated) {
      throw new StaleDocumentsError(
        `[test] ${relative(project.root, file)} was regenerated after a scene or prefab change — rerun`,
      );
    }
    return;
  }

  if (!cachedStale) return;

  const refreshed =
    loaded.documents !== undefined &&
    loaded.names !== undefined &&
    Array.isArray(loaded.playedByCode) &&
    (!mapsStale ||
      (loaded.navigation3D &&
        documents.navigation3D &&
        syncRecordInPlace(loaded.navigation3D, documents.navigation3D))) &&
    syncRecordInPlace(loaded.documents, freshDocuments) &&
    syncRecordInPlace(loaded.names, freshNames) &&
    syncArrayInPlace(loaded.playedByCode, freshPlayedByCode) &&
    (loadedPrefabs?.prefabFiles === undefined ||
      syncRecordInPlace(loadedPrefabs.prefabFiles, freshPrefabFiles));

  if (!refreshed) {
    throw new StaleDocumentsError(
      `[test] ${relative(project.root, file)} was regenerated after a scene or prefab change — rerun`,
    );
  }
}

async function open(root: string, frozen: boolean): Promise<TestProject> {
  const scope = Scope.makeUnsafe();
  try {
    return await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        const project = yield* host.project.open(root);
        const assets = yield* host.service(AssetsServiceKey);
        const build = yield* host.service(BuildServiceKey);
        const previousDiskText = yield* Effect.tryPromise({
          try: () => readTextIfExists(generatedModule(project, "documents")),
          catch: (cause) => cause,
        });
        const documents = yield* build.generate();
        yield* Effect.tryPromise({
          try: () => assertFresh(project, documents, previousDiskText, frozen),
          catch: (cause) => cause,
        });
        const code = yield* Effect.tryPromise({
          try: () => codeForRun(project, documents, "headless"),
          catch: (cause) => cause,
        });
        return {
          host,
          project,
          assets,
          build,
          documents: { ...documents, playedByCode: code.playedByCode },
          codeHash: code.hash,
          wasm: new Map([...code.files].filter(([file]) => file.endsWith(".wasm"))),
          projectOpen: true,
          activeRuns: 0,
          lifecycle: Promise.resolve(),
        };
      }).pipe(Scope.provide(scope)),
    );
  } catch (error) {
    await Effect.runPromise(Scope.close(scope, Exit.fail(error)));
    throw error;
  }
}

/** Tests run one after the other in a process, and the project does not change meanwhile. */
const projects = new Map<string, Promise<TestProject>>();

function withLifecycle<T>(entry: TestProject, task: () => Promise<T>): Promise<T> {
  const next = entry.lifecycle.then(task, task);
  entry.lifecycle = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function acquireRun(entry: TestProject): Promise<void> {
  return withLifecycle(entry, async () => {
    if (!entry.projectOpen) {
      await Effect.runPromise(entry.host.project.open(entry.project.root));
      entry.projectOpen = true;
    }
    entry.activeRuns += 1;
  });
}

function releaseRun(entry: TestProject): Promise<void> {
  return withLifecycle(entry, async () => {
    if (entry.activeRuns > 0) entry.activeRuns -= 1;
    if (entry.activeRuns === 0 && entry.projectOpen) {
      entry.projectOpen = false;
      await Effect.runPromise(entry.host.project.close());
    }
  });
}

/**
 * Exposes `.takten/*.ts` as `@project/*` inside Bun tests even on a cold checkout where
 * `.takten/tsconfig.json` did not exist when the Bun process started.
 */
const registeredModules = new Set<string>();
let activeProjectRoot: string | undefined;

function registerGeneratedModules(root: string): void {
  activeProjectRoot = root;
  const dir = join(root, ".takten");
  if (!existsSync(dir)) return;
  for (const file of new Bun.Glob("*.ts").scanSync(dir)) {
    if (file.endsWith(".d.ts")) continue;
    const name = file.slice(0, -".ts".length);
    const specifier = `@project/${name}`;
    if (registeredModules.has(specifier)) continue;
    registeredModules.add(specifier);
    Bun.plugin({
      name: `engine-test-module-${name}`,
      setup(build) {
        build.module(specifier, async () => {
          const target = join(activeProjectRoot ?? root, ".takten", file);
          const mod = await import(target);
          return { exports: { ...mod }, loader: "object" };
        });
      },
    });
  }
}

// What builds replace with a literal.
process.env["PLATFORM"] ??= "headless";
process.env["BUILD_ID"] ??= "dev";

export async function openTestGame(dir: string, options: TestGameOptions): Promise<GameRun> {
  const { scene, seed, configure, record = true, target } = options;
  if (target !== undefined && !(TARGETS as readonly string[]).includes(target)) {
    throw new RangeError(
      `[test] invalid target ${JSON.stringify(target)}; expected one of: ${TARGETS.join(", ")}`,
    );
  }
  const root = projectRoot(dir);
  const frozen = isFrozenDocumentsMode(options);
  let opening = projects.get(root);
  if (!opening) {
    opening = open(root, frozen).catch((error) => {
      // Stale documents stay stale for the rest of this process: every later test fails with the same line, at once
      if (!(error instanceof StaleDocumentsError) && projects.get(root) === opening)
        projects.delete(root);
      throw error;
    });
    projects.set(root, opening);
  }
  const entry = await opening;
  await acquireRun(entry);
  let handedOff = false;
  const { project, assets: assetsService, build, documents, codeHash: code } = entry;
  const scope = Scope.makeUnsafe();
  let closingPromise: Promise<void> | undefined;
  const closeRun = (): Promise<void> => {
    if (closingPromise) return closingPromise;
    closingPromise = (async () => {
      let scopeError: unknown;
      let hasScopeError = false;
      try {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      } catch (error) {
        scopeError = error;
        hasScopeError = true;
      }
      try {
        await releaseRun(entry);
      } catch (releaseError) {
        if (hasScopeError) {
          throw new AggregateError(
            [scopeError, releaseError],
            "[test] failed to close game scope and release project",
          );
        }
        throw releaseError;
      }
      if (hasScopeError) throw scopeError;
    })();
    return closingPromise;
  };

  try {
    registerGeneratedModules(project.root);
    const { startScene } = project.config;
    const compiledI18n =
      target !== undefined ? await compileProjectI18n(project, target) : undefined;
    const i18nSourceCatalog =
      compiledI18n !== undefined
        ? {
            locale: compiledI18n.config.source,
            catalog: compileCatalog(compiledI18n.effective.effectiveSource, {
              locale: compiledI18n.config.source,
            }),
          }
        : undefined;

    const game = (await import(project.entry)) as GameModule;
    const tablesData =
      project.config.tables !== undefined
        ? (
            (await import(generatedModule(project, "tables.data"))) as {
              readonly mainTableData: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
            }
          ).mainTableData
        : undefined;
    const samePath = (path: string) => path;
    const assets = build.files.publish(looseAssets(project, samePath), samePath);
    const baseLayer = headlessPlatform({
      ...(options.viewport ? { viewport: options.viewport } : {}),
      async readFile(path) {
        const module = entry.wasm.get(path);
        if (module) return new Uint8Array(module);
        const overlaidLocale = compiledI18n?.compiledLocales.get(path);
        if (overlaidLocale !== undefined) return new TextEncoder().encode(overlaidLocale);
        const content = isAbsolute(path) ? Bun.file(path) : await assetsService.read(project, path);
        if (!content) throw new Error(`[assets] ${join(project.assetsDir, path)} does not exist`);
        return content.bytes();
      },
    }).pipe(Layer.provideMerge(logLayer));

    const context = await Effect.runPromise(Layer.buildWithScope(baseLayer, scope));
    const platform = EffectContext.get(context, Headless);
    const codeEntries = resolveCodeSubpackages(project).entries;
    const codeLoaders = Object.fromEntries(
      Object.entries(codeEntries).map(([name, entryPath]) => [name, () => import(entryPath)]),
    );
    const located = withAssetPaths(
      platform,
      assets,
      Object.keys(codeLoaders).length > 0 ? codeLoaders : undefined,
    );
    const tested = Object.assign(Object.create(located) as typeof located, {
      // Without a bundler, the import of a WASM file is the path of the file itself.
      loadWasm: (path: string, imports?: WebAssembly.Imports) =>
        (isAbsolute(path) ? platform : located).loadWasm(path, imports),
    });
    const run = await Effect.runPromise(
      openRun(
        configure ? { ...game, configure } : game,
        tested,
        {
          documents: documents.data,
          ...(documents.navigation3D && { navigation3D: documents.navigation3D }),
          validateBuilder: headlessGeometryCheck(
            problemFile(project, project.entry),
            documents.geometry3D,
          ),
          names: documents.names,
          startScene: scene ?? startScene,
          asked: scene !== undefined,
          playedByCode: documents.playedByCode,
          ...(tablesData !== undefined && { tablesData }),
          ...(i18nSourceCatalog !== undefined && { i18nSourceCatalog }),
        },
        { contentHash: documents.contentHashFrom(startScene, scene), codeHash: code },
        {
          record,
          onClose: closeRun,
          ...(seed === undefined ? {} : { seed }),
        },
      ).pipe(Scope.provide(scope), Effect.provide(context)),
    );
    handedOff = true;
    return run;
  } catch (error) {
    if (!handedOff) {
      let scopeError: unknown;
      let hasScopeError = false;
      try {
        await Effect.runPromise(Scope.close(scope, Exit.fail(error)));
      } catch (closeErr) {
        scopeError = closeErr;
        hasScopeError = true;
      }
      try {
        await releaseRun(entry);
      } catch (releaseErr) {
        const secondary = hasScopeError ? [scopeError, releaseErr] : [releaseErr];
        throw new AggregateError(
          [error, ...secondary],
          "[test] failed to open game and clean up test project",
        );
      }
      if (hasScopeError) {
        throw new AggregateError(
          [error, scopeError],
          "[test] failed to open game and close run scope",
        );
      }
    }
    throw error;
  }
}
