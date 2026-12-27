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
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { parse } from "@babel/parser";
import traverse from "@babel/traverse";
import {
  parseJsonc,
  readContainedFileBytes,
  resolveContainedFile,
  sha256Hex,
  spellingOnDisk,
} from "@takten/tools-host";
import { updateJsoncTopLevelString } from "@takten/tools-host/jsonc";
import { Predicate, Schema } from "effect";

import {
  isAdminDependency,
  isAdminOnlyPath,
  isSharedAdminSource,
  listProjectFiles,
} from "./projectFiles";

export const SOURCE_FILE = /\.[cm]?[jt]sx?$/;
const TYPESCRIPT_FILE = /\.[cm]?tsx?$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const ts = new Bun.Transpiler({ loader: "ts" });
const tsx = new Bun.Transpiler({ loader: "tsx" });

// Bun exposes Babel's CommonJS default differently in a bundled tool.
function babelVisitor(module: typeof traverse | typeof import("@babel/traverse")) {
  return (typeof module === "function" ? module : module.default).cheap;
}
const visit = babelVisitor(traverse);

// TypeScript substitutes source and declaration extensions even for explicit JS imports.
const tsExtensions = [".ts", ".tsx", ".d.ts"];
const substitutions = new Map([
  [".js", tsExtensions],
  [".jsx", tsExtensions],
  [".mjs", [".mts", ".d.mts"]],
  [".cjs", [".cts", ".d.cts"]],
]);

function typeSource(file: string) {
  if (TYPESCRIPT_FILE.test(file)) {
    return statSync(file, { throwIfNoEntry: false })?.isFile() ? file : undefined;
  }
  const extension = extname(file);
  const replacements = substitutions.get(extension);
  const stem = replacements ? file.slice(0, -extension.length) : file;
  for (const suffix of replacements ?? tsExtensions) {
    const candidate = stem + suffix;
    if (statSync(candidate, { throwIfNoEntry: false })?.isFile()) return candidate;
  }
  return undefined;
}

function typeIndex(folder: string) {
  return statSync(folder, { throwIfNoEntry: false })?.isDirectory()
    ? typeSource(join(folder, "index"))
    : undefined;
}

function exportedTypes(folder: string, exports: unknown, subpath: string) {
  function resolveTarget(target: unknown, wildcard?: string): string | undefined {
    if (typeof target === "string") {
      const path = wildcard === undefined ? target : target.replaceAll("*", () => wildcard);
      return typeSource(resolve(folder, path));
    }
    // Conditional exports and fallback arrays are evaluated in manifest order.
    const array = Array.isArray(target);
    if (!array && !Predicate.isObject(target)) return;
    for (const [condition, value] of Object.entries(target)) {
      if (!array && !["types", "import", "default"].includes(condition)) continue;
      const entry = resolveTarget(value, wildcard);
      if (entry) return entry;
    }
    return undefined;
  }

  const path = "." + subpath;
  if (Predicate.isObject(exports) && Object.hasOwn(exports, path))
    return resolveTarget(exports[path]);
  if (!subpath) return resolveTarget(exports);
  if (!Predicate.isObject(exports)) return;

  // Subpath patterns prefer the longest prefix, then the longest suffix.
  const patterns = Object.keys(exports).filter((key) => key.includes("*"));
  patterns.sort((a, b) => b.indexOf("*") - a.indexOf("*") || b.length - a.length);
  for (const pattern of patterns) {
    const star = pattern.indexOf("*");
    const suffix = pattern.slice(star + 1);
    if (
      path.length < pattern.length ||
      !path.startsWith(pattern.slice(0, star)) ||
      !path.endsWith(suffix)
    )
      continue;
    return resolveTarget(exports[pattern], path.slice(star, path.length - suffix.length));
  }
  return undefined;
}

interface SourceImports {
  readonly modules: Set<string>;
  readonly references: { kind: "path" | "types"; value: string }[];
}

function addTypeImports(file: string, bytes: string | Buffer, inputs: SourceImports) {
  const tree = parse(bytes.toString(), {
    sourceType: "module",
    plugins: file.endsWith("x")
      ? ["typescript", "jsx", "decorators-legacy"]
      : [["typescript", { dts: DECLARATION_FILE.test(file) }], "decorators-legacy"],
    attachComment: false,
    errorRecovery: true,
  });
  // Only single-line directives in the leading trivia have meaning to TypeScript.
  const first = tree.program.directives[0]?.start ?? tree.program.body[0]?.start ?? bytes.length;
  for (const comment of tree.comments ?? []) {
    if (comment.start != null && comment.start >= first) break;
    if (comment.type !== "CommentLine" || !/^\/[ \t]*<reference\s/i.test(comment.value)) continue;
    for (const [, name, , value] of comment.value.matchAll(/([a-z-]+)\s*=\s*(["'])(.*?)\2/gi)) {
      const kind = name?.toLowerCase();
      if ((kind === "path" || kind === "types") && value) inputs.references.push({ kind, value });
    }
  }
  const paths = inputs.modules;
  visit(tree, (node) => {
    if ("source" in node && node.source?.type === "StringLiteral") paths.add(node.source.value);
    else if (node.type === "TSImportType" && node.argument.type === "StringLiteral")
      paths.add(node.argument.value);
    else if (node.type === "TSExternalModuleReference" && node.expression.type === "StringLiteral")
      paths.add(node.expression.value);
  });
}

// Capture and verification parse the same bytes repeatedly. Only reuse specifiers:
// their targets must be resolved again for each importer and each filesystem view.
const importsByContent = new Map<string, SourceImports>();

function importPaths(file: string, bytes: string | Buffer) {
  const declaration = DECLARATION_FILE.test(file);
  const key = (declaration ? ".d.ts" : extname(file)) + sha256Hex(bytes);
  const cached = importsByContent.get(key);
  if (cached) return cached;
  const inputs: SourceImports = { modules: new Set(), references: [] };
  try {
    if (!declaration) {
      const scanner = file.endsWith("x") ? tsx : ts;
      for (const { path } of scanner.scanImports(bytes)) inputs.modules.add(path);
    }
    // Bun erases type imports, including packages private to the importing directory.
    if (TYPESCRIPT_FILE.test(file)) addTypeImports(file, bytes, inputs);
  } catch (error) {
    // An unfinished editor buffer still has a revision. The build reports its syntax errors.
    if (!(error instanceof BuildMessage || error instanceof SyntaxError)) throw error;
    return inputs;
  }
  if (importsByContent.size >= 1024) importsByContent.clear();
  importsByContent.set(key, inputs);
  return inputs;
}

const dependencies = Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown));
const inheritsConfig = Schema.is(Schema.Struct({ extends: Schema.String }));
const decodePackage = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      dependencies,
      peerDependencies: dependencies,
      optionalDependencies: dependencies,
      typings: Schema.optionalKey(Schema.Unknown),
      types: Schema.optionalKey(Schema.Unknown),
      main: Schema.optionalKey(Schema.Unknown),
      exports: Schema.optionalKey(Schema.Unknown),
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
    if (!SOURCE_FILE.test(path) || DECLARATION_FILE.test(path) || path.startsWith(".takten/"))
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
  const scanned = new Set<string>();

  function canFollowDependency(file: string) {
    const path = key(file);
    if (path.startsWith("../")) return true;
    if (!/(^|\/)node_modules\//.test(path)) return false;
    if (!isAdminDependency(path)) return true;
    // The server uses these hashes to allow admin dependencies. Relative paths
    // may follow declarations inside a resolved package, but cannot select one.
    for (let dir = file; dir !== root; dir = dirname(dir)) {
      if (basename(dir) === "node_modules") break;
      if (packages.has(dir)) return true;
    }
    return false;
  }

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

  function readPackage(folder: string, read = readContainedFileBytes) {
    const manifest = join(folder, "package.json");
    if (!existsSync(manifest)) return undefined;
    const bytes = hashes.has(key(manifest)) ? readContainedFileBytes(manifest) : read(manifest);
    try {
      return decodePackage(bytes.toString());
    } catch (cause) {
      throw new Error(`[snapshot] invalid dependency manifest: ${manifest}`, { cause });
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
    const pkg = readPackage(folder, capture);
    if (pkg) {
      const manifest = join(folder, "package.json");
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

  function visitTypes(location: string, subpath: string) {
    if (!existsSync(location)) return false;
    const pkg = readPackage(location);
    let entry;
    if (pkg?.exports != null) {
      entry = exportedTypes(location, pkg.exports, subpath);
    } else {
      const requested = join(location, subpath);
      entry = directoryTypes(requested, subpath ? readPackage(requested) : pkg);
    }
    if (!entry) return false;
    visitPackage(location);
    visitExternal(realpathSync(entry));
    return true;
  }

  function dependency(importer: string, specifier: string, kind: "module" | "types" = "module") {
    const name = /^(?:@[\w.-]+\/)?[\w~-][\w.~-]*(?=\/|$)/.exec(specifier)?.[0];
    if (!name || name.startsWith("@takten/") || name === "effect" || name === "pixi.js") return;
    const search = createRequire(importer).resolve.paths(name) ?? [];
    if (kind === "module") {
      for (const modules of search) {
        const location = join(modules, name);
        if (existsSync(join(location, "package.json"))) {
          visitPackage(location);
          break;
        }
      }
      if (!SOURCE_FILE.test(importer) || name.startsWith("@types/")) return;
    }

    const fallback = "@types/" + (name.startsWith("@") ? name.slice(1).replace("/", "__") : name);
    const subpath = specifier.slice(name.length);
    // Default type roots start at the project. Takten's generated configs set
    // typeRoots explicitly, so the importer-relative lookup below can still win.
    if (kind === "types") {
      const projectSearch = createRequire(join(root, "package.json")).resolve.paths(name) ?? [];
      for (const modules of projectSearch) {
        if (visitTypes(join(modules, fallback), subpath)) break;
      }
    }
    // The runtime and type providers can live at different levels. At each
    // level TypeScript checks the package's own types before falling back.
    for (const modules of search) {
      if (visitTypes(join(modules, name), subpath)) return;
      if (visitTypes(join(modules, fallback), subpath)) return;
    }
  }

  function visitExternal(file: string) {
    // Bun can return a previously resolved path after the module has been removed.
    if (!canFollowDependency(file) || scanned.has(file) || !existsSync(file)) return;
    // Copying a package captures its files before its reachable declarations are scanned.
    const copied = hashes.has(key(file));
    if (copied && !TYPESCRIPT_FILE.test(file)) return;
    scanned.add(file);
    imports(file, copied ? readContainedFileBytes(file) : capture(file));
  }

  function directoryTypes(requested: string, pkg: ReturnType<typeof readPackage>) {
    // A sibling declaration takes precedence over a directory's package and index.
    const direct = typeSource(requested);
    if (direct) return direct;
    if (pkg) {
      const entry = [pkg.typings, pkg.types, pkg.main].find((value) => typeof value === "string");
      if (entry) {
        const file = resolve(requested, entry);
        const types = typeSource(file) ?? typeIndex(file);
        if (types) return types;
      }
    }
    return typeIndex(requested);
  }

  function imports(file: string, bytes: string | Buffer) {
    if (!SOURCE_FILE.test(file)) return;
    const dir = dirname(file);
    const { modules, references } = importPaths(file, bytes);
    for (const { kind, value } of references) {
      const path = value.replaceAll("\\", "/");
      if (kind === "types" && !/^\.\.?\//.test(path)) {
        dependency(file, path, kind);
        continue;
      }
      const requested = resolve(dir, path);
      if (!canFollowDependency(requested)) continue;
      // A path directive names a file, not an import with JS extension substitution.
      if (kind === "path" && SOURCE_FILE.test(requested)) {
        visitExternal(requested);
        continue;
      }
      const target =
        kind === "types"
          ? directoryTypes(requested, readPackage(requested, capture))
          : typeSource(requested);
      if (target) visitExternal(target);
    }
    for (const path of modules) {
      if (!/^\.\.?\//.test(path)) {
        dependency(file, path);
        continue;
      }
      const requested = resolve(dir, path);
      if (!canFollowDependency(requested)) continue;
      let resolved;
      try {
        resolved = Bun.resolveSync(path, dir);
      } catch (error) {
        // Keep unresolved imports for the target's resolver and its source-located diagnostics.
        if (!(error instanceof ResolveMessage)) throw error;
      }
      if (resolved) visitExternal(resolved);
      const types = directoryTypes(requested, readPackage(requested, capture));
      if (types && types !== resolved) visitExternal(types);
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
