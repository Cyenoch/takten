import {
  existsSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  parseJsonc,
  readContainedFileBytes,
  resolveContainedFile,
  sha256Hex,
  spellingOnDisk,
} from "@takten/tools-host";
import { updateJsoncTopLevelString } from "@takten/tools-host/jsonc";
import { Schema } from "effect";

import { isAdminOnlyPath, isSharedAdminSource, listProjectFiles } from "./projectFiles";

export const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const ts = new Bun.Transpiler({ loader: "ts" });
const tsx = new Bun.Transpiler({ loader: "tsx" });

const dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown));
const inheritsConfig = Schema.is(Schema.Struct({ extends: Schema.String }));
const decodePackage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies,
      peerDependencies: dependencies,
      optionalDependencies: dependencies,
    }),
  ),
);

/** Resolve Bun's compiler and package scopes against the same project view as the build. */
export function compilerInputs(
  project: string,
  sources: Iterable<string>,
  edits: ReadonlyMap<string, string | null> = new Map(),
) {
  const root = realpathSync(project);
  const key = (file: string) => relative(root, file).replaceAll("\\", "/");
  const hashes = new Map<string, string>();
  const staged = new Map<string, string | Buffer>();

  function resolveInput(file: string) {
    const requested = key(file);
    const exists = statSync(file, { throwIfNoEntry: false })?.isFile();
    if (requested.startsWith("../")) return exists ? file : undefined;
    // Use the editor's spelling without merging names on case-sensitive volumes.
    const path = exists ? spellingOnDisk(root, requested) : requested;
    if (path === undefined) throw new Error(`[snapshot] stale input: ${requested} disappeared`);
    const edit = edits.get(path);
    if (edit === null || (!exists && edit === undefined)) return undefined;
    return join(root, path);
  }

  function capture(file: string) {
    const path = key(file);
    const bytes = edits.get(path) ?? readContainedFileBytes(file);
    hashes.set(path, sha256Hex(bytes));
    staged.set(path, bytes);
    return bytes.toString();
  }

  // Bun's metafile omits the settings that selected each resolved module. The
  // compiler follows one exact "extends" path, accepting either separator.
  function visitConfig(file: string): void {
    const path = key(file);
    if (hashes.has(path) || path.startsWith(".takten/") || path.startsWith("node_modules/")) return;
    const text = capture(file);
    let config: unknown;
    try {
      config = parseJsonc(text);
    } catch (cause) {
      throw new Error(`[snapshot] invalid compiler configuration: ${path}`, { cause });
    }
    if (!inheritsConfig(config)) return;
    const specifier = config.extends.replaceAll("\\", "/");
    const target = resolve(dirname(file), specifier);
    const absolute = isAbsolute(specifier);
    const parent = resolveInput(absolute && existsSync(target) ? realpathSync(target) : target);
    if (absolute || (parent !== undefined && parent !== target)) {
      // Even a missing parent must stay missing if it appears after capture.
      const local = "./" + relative(dirname(file), parent ?? target).replaceAll("\\", "/");
      staged.set(path, updateJsoncTopLevelString(text, "extends", local));
    }
    if (parent) visitConfig(parent);
  }

  // An ancestor scope only needs visiting once, even when several files share it.
  function visitNearest(names: readonly string[], visit: (file: string) => void) {
    const checked = new Set<string>();
    return function search(dir: string): void {
      if (checked.has(dir)) return;
      checked.add(dir);
      for (const name of names) {
        const file = resolveInput(join(dir, name));
        if (file) return visit(file);
      }
      if (dir !== root) search(dirname(dir));
    };
  }

  const visitCompilerScope = visitNearest(["tsconfig.json", "jsconfig.json"], visitConfig);
  const visitPackageScope = visitNearest(["package.json"], (file) => {
    // A #import can belong to the workspace when the shared API has no manifest.
    if (key(dirname(file)) === "admin") capture(file);
  });
  function visitSource(path: string) {
    if (!SOURCE_FILE.test(path) || /\.d\.[cm]?ts$/.test(path) || path.startsWith(".takten/"))
      return;
    const dir = dirname(join(root, path));
    visitCompilerScope(dir);
    if (isSharedAdminSource(path)) visitPackageScope(dir);
  }
  for (const path of sources) {
    if (!edits.has(path)) visitSource(path);
  }
  for (const [path, edit] of edits) {
    if (edit !== null && !isAdminOnlyPath(path)) visitSource(path);
  }
  return { hashes, staged };
}

export function installedInputHashes(root: string): Map<string, string> {
  const hashes = new Map<string, string>();
  const { addSource } = dependencyScanner(root, hashes);
  // Use the same capture policy as scanProject, including the shared admin API.
  const files = listProjectFiles(root, SOURCE_FILE, undefined, { onDirectory: () => undefined });
  for (const path of files) {
    addSource(path, readContainedFileBytes(resolveContainedFile(root, path).realPath));
  }
  for (const [path, hash] of compilerInputs(root, files).hashes) hashes.set(path, hash);
  return hashes;
}

/** Mirror only reachable files and package links, preserving resolution from each real importer. */
export function dependencyScanner(
  project: string,
  hashes: Map<string, string>,
  destination?: string,
) {
  const root = realpathSync(project);
  const key = (file: string) => relative(root, file).replaceAll("\\", "/");
  const packages = new Set<string>();

  function capture(file: string) {
    const path = key(file);
    const bytes = readContainedFileBytes(file);
    hashes.set(path, sha256Hex(bytes));
    if (destination) {
      const target = join(destination, path);
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    }
    return bytes;
  }

  function link(file: string, target: string) {
    if (!destination) return;
    const path = join(destination, key(file));
    mkdirSync(dirname(path), { recursive: true });
    symlinkSync(target, path, "dir");
  }

  function copyPackage(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const file = join(folder, entry.name);
      if (entry.isDirectory()) copyPackage(file);
      else if (entry.isFile() && !hashes.has(key(file))) capture(file);
    }
  }

  function visitPackage(location: string) {
    const folder = realpathSync(location);
    if (location !== folder && !hashes.has(key(location))) {
      hashes.set(key(location), key(folder));
      if (destination) link(location, join(destination, key(folder)));
    }
    if (packages.has(folder)) return;
    packages.add(folder);
    const manifest = join(folder, "package.json");
    if (existsSync(manifest)) {
      const bytes = capture(manifest);
      let pkg;
      try {
        pkg = decodePackage(bytes.toString());
      } catch (cause) {
        throw new Error(`[snapshot] invalid dependency manifest: ${manifest}`, { cause });
      }
      for (const name of Object.keys({
        ...pkg.dependencies,
        ...pkg.peerDependencies,
        ...pkg.optionalDependencies,
      })) {
        dependency(manifest, name);
      }
    }
    copyPackage(folder);
  }

  function dependency(importer: string, specifier: string) {
    const name = /^(?:@[\w.-]+\/)?[\w~-][\w.~-]*(?=\/|$)/.exec(specifier)?.[0];
    if (!name || name.startsWith("@takten/") || name === "effect" || name === "pixi.js") return;
    for (const modules of createRequire(importer).resolve.paths(name) ?? []) {
      const location = join(modules, name);
      if (existsSync(join(location, "package.json"))) {
        visitPackage(location);
        return;
      }
    }
  }

  function imports(file: string, bytes: string | Buffer) {
    if (!SOURCE_FILE.test(file) || /\.d\.[cm]?ts$/.test(file)) return;
    let entries;
    try {
      entries = (file.endsWith("x") ? tsx : ts).scanImports(bytes);
    } catch (error) {
      // An unfinished editor buffer still has a revision. The build reports its syntax errors.
      if (error instanceof BuildMessage) return;
      throw error;
    }
    for (const { path } of entries) {
      if (!/^\.\.?\//.test(path)) {
        dependency(file, path);
        continue;
      }
      const dir = dirname(file);
      const requested = resolve(dir, path);
      if (!key(requested).startsWith("../")) continue;
      const manifest = join(requested, "package.json");
      if (!hashes.has(key(manifest)) && existsSync(manifest)) capture(manifest);
      let resolved;
      try {
        resolved = Bun.resolveSync(path, dir);
      } catch (error) {
        // Keep unresolved imports for the target's resolver and its source-located diagnostics.
        if (error instanceof ResolveMessage) continue;
        throw error;
      }
      const external = key(resolved);
      // Bun can return a previously resolved path after the module has been removed.
      if (!external.startsWith("../") || hashes.has(external) || !existsSync(resolved)) continue;
      imports(resolved, capture(resolved));
    }
  }

  // Top-level dependencies are also available to plugins and new editor imports.
  function installedPackages(dir: string, scope = false) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const location = join(dir, entry.name);
      if (!scope && ["@takten", "effect", "pixi.js"].includes(entry.name)) {
        if (destination) link(location, realpathSync(location));
      } else if (!scope && entry.name.startsWith("@") && entry.isDirectory()) {
        installedPackages(location, true);
      } else if (
        entry.isDirectory() ||
        (entry.isSymbolicLink() && existsSync(join(location, "package.json")))
      ) {
        visitPackage(location);
      } else if (entry.isFile()) {
        capture(location);
      }
    }
  }
  const installed = join(root, "node_modules");
  if (existsSync(installed)) installedPackages(installed);
  const addSource = (path: string, bytes: string | Buffer) => imports(join(root, path), bytes);
  return { addSource };
}
