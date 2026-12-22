import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, parse, relative } from "node:path";
import {
  createHostEffect,
  readContainedFileBytes,
  resolveContainedFile,
  sha256Hex,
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
import { dependencyScanner, SOURCE_FILE } from "./snapshotDependencies";

export interface BuildInputSelection {
  readonly source: "session" | "disk";
  readonly revision: string;
  readonly diskRevision?: string;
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

function scanProject(root: string, frozen: boolean, destination?: string) {
  const hashes = new Map<string, string>();
  const { addSource, compilerInputs } = dependencyScanner(root, hashes, destination);
  const files = listProjectFiles(root, /./, undefined, {
    onDirectory(folder) {
      hashes.set(folder + "/", "");
      if (destination) mkdirSync(join(destination, folder), { recursive: true });
    },
  });
  if (frozen && existsSync(join(root, ".takten"))) {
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
    if (compilerInputs.has(file)) continue;
    const bytes = readContainedFileBytes(resolveContainedFile(root, file).realPath);
    if (!file.startsWith(".takten/")) addSource(file, bytes);
    hashes.set(file, sha256Hex(bytes));
    if (destination) {
      const target = join(destination, file);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
  }
  return { hashes, addSource, compilerInputs };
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
  compilerInputs: ReadonlySet<string>,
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
      compilerInputs.has(path)
    ) {
      code.push(item);
      continue;
    }
    if (path.startsWith(assets)) media.push(item);
    if (
      /\.(?:scene|prefab|messages|csv|json)$/.test(path) &&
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
  const { hashes, compilerInputs } = scanProject(project.root, false);
  const selected = diskSelection(project.root, hashes, expectedRevision);
  const pathOf = (file: string) => relative(project.root, file).replaceAll("\\", "/");
  let imported = false;
  // Advance only the paths and bytes actually written. Rescanning after imports would
  // accept concurrent edits to the sources, tables or unrelated assets as well.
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
    if (change.expected !== undefined) {
      const previous = change.expected === null ? undefined : sha256Hex(change.expected);
      if (hashes.get(file) !== previous) {
        throw new Error(`[snapshot] stale input: ${file} changed during import`);
      }
    }
    if (change.content === null) {
      hashes.delete(file);
      return;
    }
    hashes.set(file, sha256Hex(change.content));
    for (let slash = file.indexOf("/"); slash >= 0; slash = file.indexOf("/", slash + 1)) {
      hashes.set(file.slice(0, slash + 1), "");
    }
  };
  return {
    get receipt() {
      return receiptOf(
        project,
        imported ? diskSelection(project.root, hashes) : selected,
        hashes,
        compilerInputs,
      );
    },
    recordImport,
    verify: () => assertSameInputs(hashes, scanProject(project.root, false).hashes),
  };
}

/**
 * Materialize project inputs before asking the session for its serialized view. Check the
 * complete path set and bytes again across that boundary, including live disk overrides.
 * The host, its generated files and lazy asset reads all share the caller's lifetime.
 */
export const captureBuildInputs = Effect.fn("Build.captureInputs")(function* (
  root: string,
  select?: Effect.Effect<BuildInputSelection, unknown>,
  options: {
    readonly overrides?: ProjectOverrides;
    readonly frozen?: boolean;
    readonly expectedRevision?: string;
    readonly plugins?: readonly AnyToolPlugin[];
  } = {},
): Effect.fn.Return<ProjectSnapshot, unknown, Scope.Scope> {
  const workspace = yield* Effect.acquireRelease(
    Effect.tryPromise({ try: () => temporaryFolder("takten-snapshot-"), catch: (cause) => cause }),
    (folder) => Effect.promise(() => folder[Symbol.asyncDispose]()),
  );
  // Mirror the original ancestry so even deep relative imports stay inside the scope.
  const { hashes, addSource, compilerInputs, destination } = yield* Effect.try({
    try: () => {
      const real = realpathSync(root);
      const destination = join(realpathSync(workspace.path), relative(parse(real).root, real));
      return { ...scanProject(real, options.frozen === true, destination), destination };
    },
    catch: (cause) => cause,
  });
  const session = select ? yield* select : undefined;
  const { selected, current } = yield* Effect.try({
    try: () => {
      const current = scanProject(root, options.frozen === true);
      assertSameInputs(hashes, current.hashes);
      if (
        session?.diskRevision !== undefined &&
        session.diskRevision !== snapshotRevision(root, hashes)
      ) {
        throw new Error(
          "[snapshot] stale input: project changed while reading the Editor revision",
        );
      }
      return {
        selected: session ?? diskSelection(root, hashes, options.expectedRevision),
        current,
      };
    },
    catch: (cause) => cause,
  });
  for (const path of selected.deleted) {
    const file = yield* validateProjectPath(destination, path, "write");
    if (isAdminOnlyPath(path) && !hashes.has(path)) continue;
    yield* Effect.try({
      try: () => rmSync(file.absPath, { force: true }),
      catch: (cause) => cause,
    });
  }
  const modified: string[] = [];
  for (const [path, text] of Object.entries(selected.files)) {
    const file = yield* validateProjectPath(destination, path, "write");
    if (isAdminOnlyPath(path) && !hashes.has(path)) continue;
    yield* Effect.try({
      try: () => {
        mkdirSync(dirname(file.absPath), { recursive: true });
        writeFileSync(file.absPath, text);
      },
      catch: (cause) => cause,
    });
    modified.push(path);
  }
  const sources = modified.filter((path) => SOURCE_FILE.test(path));
  if (sources.length) {
    yield* Effect.try({
      try: () => {
        // An accepted buffer can be the first importer of a shared module.
        for (const path of sources) addSource(path, selected.files[path]!);
        for (const path of sources) current.addSource(path, selected.files[path]!);
        assertSameInputs(hashes, current.hashes);
      },
      catch: (cause) => cause,
    });
  }
  for (const path of selected.deleted) hashes.delete(path);
  for (const path of modified) hashes.set(path, sha256Hex(selected.files[path]!));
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
    receipt: receiptOf(project, selected, hashes, compilerInputs),
  };
});
