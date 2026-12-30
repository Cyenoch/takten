import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, parse, relative, resolve } from "node:path";
import {
  createHostEffect,
  readContainedFileBytes,
  resolveContainedFile,
  sha256Hex,
  spellingOnDisk,
  temporaryFolder,
  validateProjectPath,
  type AnyToolPlugin,
  type Project,
  type ProjectOverrides,
  type ToolHost,
} from "@takten/tools-host";
import { Context, Effect, FileSystem, Path, Scope } from "effect";

import { buildTools } from "./index";
import { isAdminDependency, isAdminOnlyPath, listProjectFiles } from "./projectFiles";
import { TYPE_GENERATORS } from "./projectTypes";
import { snapshotBakes } from "./snapshotBakes";
import { compilerInputs, dependencyScanner, SOURCE_FILE } from "./snapshotDependencies";

export interface BuildInputSelection {
  readonly source: "session" | "disk";
  readonly revision: string;
  readonly diskRevision?: string;
  readonly compilerRevision?: string;
  readonly files: Readonly<Record<string, string>>;
  readonly deleted: readonly string[];
}

/** Reproducible file identities exclude the session token and temporary build paths. */
export interface SnapshotReceipt {
  readonly source: "session" | "disk";
  readonly revision: string;
  readonly codeHash: string;
  readonly contentHash: string;
  readonly assetHash: string;
}

export interface ProjectSnapshot {
  readonly host: ToolHost;
  readonly modified: readonly string[];
  readonly receipt: SnapshotReceipt;
}

function stageFile(destination: string, path: string, bytes: string | Buffer) {
  const target = join(destination, path);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
}

interface CaptureOptions {
  readonly frozen?: boolean;
  readonly expectedRevision?: string;
  readonly inputDirectories?: readonly string[];
  readonly bakeRoot?: string;
}

function scanProject(root: string, options: CaptureOptions, destination?: string) {
  const hashes = new Map<string, string>();
  const { addSource } = dependencyScanner(root, hashes, destination);
  const files = listProjectFiles(root, /./, undefined, {
    inputDirectories: options.inputDirectories,
    onDirectory(folder) {
      hashes.set(folder + "/", "");
      if (destination) mkdirSync(join(destination, folder), { recursive: true });
    },
  });
  if (options.frozen && existsSync(join(root, ".takten"))) {
    const generated = readdirSync(join(root, ".takten")).map((name) => `.takten/${name}`);
    generated.push(
      ".takten/.forbidden/effect.ts",
      ".takten/types/game/env.d.ts",
      ".takten/types/server/env.d.ts",
    );
    for (const path of generated) {
      if (
        (path === ".takten/.types-manifest.json" ||
          Object.values(TYPE_GENERATORS).some((gen) => gen.owns(path))) &&
        existsSync(join(root, path))
      ) {
        files.push(path);
      }
    }
  }
  for (const file of files) {
    const bytes = readContainedFileBytes(resolveContainedFile(root, file).realPath);
    if (!file.startsWith(".takten/")) addSource(file, bytes);
    hashes.set(file, sha256Hex(bytes));
    if (destination) stageFile(destination, file, bytes);
  }
  const settings = compilerInputs(root, files);
  return { hashes, addSource, files, settings };
}

/** An accepted editor buffer can select parents outside the saved project inputs. */
export function compilerInputRevision(root: string, edits: ReadonlyMap<string, string | null>) {
  const sources = listProjectFiles(root, SOURCE_FILE, undefined, { onDirectory: () => undefined });
  return snapshotRevision(root, compilerInputs(root, sources, edits).hashes);
}

/** The editor sees the entire console. Only its shared sources and resolved dependencies participate. */
export function projectInputRevision(
  root: string,
  files: ReadonlyMap<string, string>,
  dependencies: ReadonlyMap<string, string> = new Map(),
): string {
  const inputs = new Map(dependencies);
  for (const [path, hash] of files) {
    if (!isAdminOnlyPath(path) || isAdminDependency(path) || dependencies.has(path)) {
      inputs.set(path, hash);
    }
  }
  return snapshotRevision(root, inputs);
}

/** Disk captures already contain only selected files and their dependencies. */
function snapshotRevision(root: string, inputs: ReadonlyMap<string, string>): string {
  const files = [...inputs.keys()].filter(
    (path) => !path.endsWith("/") && !path.startsWith(".takten/") && !path.startsWith("releases/"),
  );
  return sha256Hex(
    JSON.stringify([realpathSync(root), files.sort().map((file) => [file, inputs.get(file)])]),
  );
}

function diskSelection(
  root: string,
  hashes: ReadonlyMap<string, string>,
  expectedRevision?: string,
): BuildInputSelection {
  const revision = snapshotRevision(root, hashes);
  if (expectedRevision !== undefined && expectedRevision !== revision) {
    throw new Error(
      `[snapshot] stale disk revision: expected ${expectedRevision}, current ${revision}`,
    );
  }
  return { source: "disk", revision, files: {}, deleted: [] };
}

function receiptOf(
  project: Project,
  { source, revision }: BuildInputSelection,
  hashes: ReadonlyMap<string, string>,
  settings: ReadonlyMap<string, string>,
): SnapshotReceipt {
  const assets = relative(project.root, project.assetsDir).replaceAll("\\", "/") + "/";
  const code: string[] = [];
  const content: string[] = [];
  const media: string[] = [];
  for (const path of [...hashes.keys()].sort()) {
    if (path.startsWith(".takten/") || path.endsWith("/")) continue;
    const item = JSON.stringify([path, hashes.get(path)]);
    if (
      path.startsWith("node_modules/") ||
      path.startsWith("../") ||
      path.startsWith("admin/") ||
      settings.has(path)
    ) {
      code.push(item);
      continue;
    }
    if (path.startsWith(assets)) media.push(item);
    if (
      /\.(?:scene|prefab|messages|csv|json|voxel|lod)$/.test(path) &&
      path !== "takten.json" &&
      path !== "package.json" &&
      !path.endsWith("tsconfig.json")
    ) {
      content.push(item);
    } else if (!path.startsWith(assets)) {
      code.push(item);
    }
  }
  return {
    source,
    revision,
    codeHash: sha256Hex(code.join()),
    contentHash: sha256Hex(content.join()),
    assetHash: sha256Hex(media.join()),
  };
}

function assertSameInputs(
  before: ReadonlyMap<string, string>,
  current: ReadonlyMap<string, string>,
) {
  for (const path of new Set([...before.keys(), ...current.keys()])) {
    if (before.get(path) !== current.get(path)) {
      throw new Error(`[snapshot] stale input: ${path} changed during capture`);
    }
  }
}

/** Releases use the original project paths and installed build plugins. Validate all
 * inputs again before publishing the staged output, while replacement can still abort. */
export function savedBuildInputs(project: Project, expectedRevision?: string) {
  const scan = () => {
    const { hashes, settings } = scanProject(project.root, {});
    for (const [path, hash] of settings.hashes) hashes.set(path, hash);
    return { hashes, settings: settings.hashes };
  };
  const { hashes, settings } = scan();
  const selected = diskSelection(project.root, hashes, expectedRevision);
  const pathOf = (file: string) => relative(project.root, file).replaceAll("\\", "/");
  let imported = false;
  // Advance only the paths and bytes actually written. Rescanning after imports would
  // accept concurrent edits to the sources, tables or unrelated assets as well.
  const expectSnapshot = (file: string, expected: string | Uint8Array | null) => {
    const path = pathOf(file);
    if (hashes.get(path) !== (expected === null ? undefined : sha256Hex(expected)))
      throw new Error("[snapshot] stale input: " + path + " changed during import");
  };
  const recordImport: import("./build").RecordImport = (change) => {
    imported = true;
    if ("from" in change) {
      const from = pathOf(change.from);
      const to = pathOf(change.to);
      for (const [path, hash] of hashes) {
        if (path === from || path.startsWith(from + "/")) {
          hashes.delete(path);
          hashes.set(to + path.slice(from.length), hash);
        }
      }
      return;
    }
    const file = pathOf(change.file);
    if (change.expected !== undefined) expectSnapshot(change.file, change.expected);
    if (change.content === null) {
      hashes.delete(file);
      return;
    }
    hashes.set(file, sha256Hex(change.content));
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) {
      hashes.set(file.slice(0, slash + 1), "");
    }
  };
  recordImport.preflight = (changes) => {
    for (const { file, expected } of changes) expectSnapshot(file, expected);
  };
  return {
    get receipt() {
      return receiptOf(
        project,
        imported ? diskSelection(project.root, hashes) : selected,
        hashes,
        settings,
      );
    },
    recordImport,
    verify: () => assertSameInputs(hashes, scan().hashes),
  };
}

/**
 * Materialize project inputs before asking the session for its serialized view. Check the
 * complete path set and bytes again across that boundary, including live disk overrides.
 */
const captureProjectFiles = Effect.fn("Build.captureProjectFiles")(function* (
  root: string,
  select?: Effect.Effect<BuildInputSelection, unknown>,
  options: CaptureOptions = {},
) {
  const workspace = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => temporaryFolder("takten-snapshot-"), catch: (cause) => cause }),
    (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
  );
  // Mirror the original ancestry so even deep relative imports stay inside the scope.
  const {
    hashes,
    addSource,
    files,
    settings: diskSettings,
    destination,
    bakeRoot,
  } = yield* Effect.try({
    try: () => {
      const real = realpathSync(root);
      let bakeRoot = snapshotBakes.get(real)?.root ?? real;
      if (options.bakeRoot !== undefined) {
        bakeRoot = realpathSync(options.bakeRoot);
        resolveContainedFile(bakeRoot, "takten.json");
      }
      const destination = join(realpathSync(workspace.path), relative(parse(real).root, real));
      return { ...scanProject(real, options, destination), destination, bakeRoot };
    },
    catch: (cause) => cause,
  });
  const session = select ? yield* select : undefined;
  const { selected, current } = yield* Effect.try({
    try: () => {
      const current = scanProject(root, options);
      assertSameInputs(hashes, current.hashes);
      assertSameInputs(diskSettings.hashes, current.settings.hashes);
      const disk = new Map([...hashes, ...diskSettings.hashes]);
      if (
        session?.diskRevision !== undefined &&
        session.diskRevision !== snapshotRevision(root, disk)
      ) {
        throw new Error(
          "[snapshot] stale input: project changed while reading the Editor revision",
        );
      }
      return {
        selected: session ?? diskSelection(root, disk, options.expectedRevision),
        current,
      };
    },
    catch: (cause) => cause,
  });
  const edits = new Map<string, string | null>();
  for (const path of selected.deleted) {
    const file = yield* validateProjectPath(destination, path, "write");
    edits.set(file.path, null);
  }
  for (const [path, text] of Object.entries(selected.files)) {
    const file = yield* validateProjectPath(destination, path, "write");
    edits.set(file.path, text);
  }
  const { modified, settings } = yield* Effect.try({
    try: () => {
      // Resolve the accepted text before staging. Only the selected chain should
      // enter the build, including parents outside the shared API.
      const settings = edits.size ? compilerInputs(root, files, edits) : diskSettings;
      if (
        selected.compilerRevision !== undefined &&
        selected.compilerRevision !== snapshotRevision(root, settings.hashes)
      ) {
        throw new Error("[snapshot] stale input: compiler settings changed after Editor selection");
      }
      const staged = new Map<string, string | Buffer | null>(settings.staged);
      const modified: string[] = [];
      for (const [path, text] of edits) {
        if (isAdminOnlyPath(path) && !hashes.has(path) && !staged.has(path)) continue;
        if (!staged.has(path)) staged.set(path, text);
        if (text === null) continue;
        modified.push(path);
        if (SOURCE_FILE.test(path)) {
          // An accepted buffer can be the first importer of a shared module.
          addSource(path, text);
          current.addSource(path, text);
        }
      }
      assertSameInputs(hashes, current.hashes);
      if (edits.size)
        assertSameInputs(settings.hashes, compilerInputs(root, current.files, edits).hashes);
      for (const [path, bytes] of staged) {
        if (bytes === null) {
          rmSync(join(destination, path), { force: true });
          hashes.delete(path);
        } else {
          stageFile(destination, path, bytes);
          hashes.set(path, settings.hashes.get(path) ?? sha256Hex(bytes));
        }
      }
      return { modified, settings };
    },
    catch: (cause) => cause,
  });
  return { destination, modified, selected, hashes, settings, bakeRoot };
});

/** Keep the session's registered importers and ownership rules, but redirect their output to the copy. */
export const captureImportProject = Effect.fn("Build.captureImportProject")(function* (
  project: Project,
  directories: readonly string[],
): Effect.fn.Return<Project, unknown, Scope.Scope> {
  const inputDirectories = [project.assetsDir, ...directories].map((dir) => {
    const path = relative(project.root, resolve(project.root, dir)).replaceAll("\\", "/");
    if (path === ".." || path.startsWith("../")) return path;
    return spellingOnDisk(project.root, path) ?? path;
  });
  const { destination } = yield* captureProjectFiles(project.root, undefined, { inputDirectories });
  return {
    root: destination,
    config: project.config,
    entry: join(destination, relative(project.root, project.entry)),
    assetsDir: join(destination, relative(project.root, project.assetsDir)),
  };
});

/** The host, its generated files and lazy asset reads all share the caller's lifetime. */
export const captureBuildInputs = Effect.fn("Build.captureInputs")(function* (
  root: string,
  select?: Effect.Effect<BuildInputSelection, unknown>,
  options: {
    readonly overrides?: ProjectOverrides;
    readonly frozen?: boolean;
    readonly expectedRevision?: string;
    readonly plugins?: readonly AnyToolPlugin[];
    /** Explicit owner of reusable bakes for a staged copy of a project. */
    readonly bakeRoot?: string;
  } = {},
): Effect.fn.Return<ProjectSnapshot, unknown, Scope.Scope> {
  const { destination, modified, selected, hashes, settings, bakeRoot } =
    yield* captureProjectFiles(root, select, options);
  // Only build snapshots share intermediates. Isolated authoring imports keep their own caches.
  yield* snapshotBakes.add(destination, { root: bakeRoot, scope: yield* Effect.scope }, "build");
  // The Editor's ambient plugin services belong to its live project.
  const host = yield* createHostEffect().pipe(
    Effect.updateContext((context: Context.Context<Scope.Scope>) =>
      Context.pick(Scope.Scope, FileSystem.FileSystem, Path.Path)(context),
    ),
  );
  yield* host.host.loadAll(
    [...buildTools, ...(options.plugins ?? [])].map((plugin) => ({ plugin })),
  );
  const project = yield* host.project.open(
    destination,
    options.overrides ? { overrides: options.overrides } : undefined,
  );
  return {
    host,
    modified,
    receipt: receiptOf(project, selected, hashes, settings.hashes),
  };
});
