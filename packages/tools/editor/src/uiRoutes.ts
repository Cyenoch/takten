import { transformSync, types as babelTypes, type PluginObj } from "@babel/core";
import { createHash, randomUUID } from "node:crypto";
import { readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { toolsEffect, transformTsxAutoReactive } from "@takten/build";
import {
  checkProjectPath,
  classifyTreePath,
  enginePackages,
  hashLogicalTextAsDiskBytes,
  hasUtf8Bom,
  MAX_CODE_FILE_BYTES,
  ProjectServiceKey,
  readRegularFileWithMeta,
  ServerServiceKey,
  writeProjectRegularFileAtomicAsync,
  type DuplicateRegistrationError,
  type ProjectNotOpenError,
} from "@takten/tools-host";
import type { LiveSession } from "@takten/session";
import { Effect, Result, Schema, Scope } from "effect";

import {
  decodeStrictJsonBody,
  MAX_CODE_JSON_BODY_BYTES,
  refuseBearerRequest,
  refuseNonLoopbackHost,
  refusePostRequest,
  type EditorAuthContext,
} from "./authGuard";
import { patchTsxStyleAtLocation } from "./plugins/uiInspector/tsxStylePatcher";

export interface UiTreeDelta {
  readonly added: readonly string[];
  readonly changed: readonly string[];
  readonly removed: readonly string[];
}

export interface UiPreviewDiagnostic {
  readonly message: string;
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
}

export interface UiPreviewPrepareSuccess {
  readonly ok: true;
  readonly file: string;
  readonly moduleUrl: string;
  readonly hash: string;
  readonly dependencies: readonly string[];
}

export interface UiPreviewPrepareFailure {
  readonly ok: false;
  readonly diagnostics: readonly UiPreviewDiagnostic[];
}

export type UiPreviewPrepareResult = UiPreviewPrepareSuccess | UiPreviewPrepareFailure;

export interface UiPreviewFileInfo {
  readonly path: string;
  readonly hasPreview: boolean;
  readonly isUiFile: boolean;
}

const UiWritebackBody = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
  line: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  column: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  overrides: Schema.Record(Schema.String, Schema.Unknown),
  expectedHash: Schema.optional(Schema.NullOr(Schema.String)),
});

const UiPreviewPrepareBody = Schema.Struct({
  file: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(1024)),
});

const SHARED_RUNTIME_ENTRIES: readonly (readonly [string, string])[] = [
  ["effect", "effect.js"],
  ["@takten/animation", "animation.js"],
  ["@takten/assets", "assets.js"],
  ["@takten/audio", "audio.js"],
  ["@takten/camera", "camera.js"],
  ["@takten/core", "core.js"],
  ["@takten/debug", "debug.js"],
  ["@takten/ecs", "ecs.js"],
  ["@takten/ecs/effect", "ecs-effect.js"],
  ["@takten/i18n", "i18n.js"],
  ["@takten/i18n/compiler", "i18n-compiler.js"],
  ["@takten/i18n/locales", "i18n-locales.js"],
  ["@takten/input", "input.js"],
  ["@takten/log", "log.js"],
  ["@takten/math", "math.js"],
  ["@takten/particles", "particles.js"],
  ["@takten/platform", "platform.js"],
  ["@takten/platform-services", "platform-services.js"],
  ["@takten/render", "render.js"],
  ["@takten/render-pixi", "render-pixi.js"],
  ["@takten/save", "save.js"],
  ["@takten/scene", "scene.js"],
  ["@takten/scene/runtime", "scene-runtime.js"],
  ["@takten/shapes", "shapes.js"],
  ["@takten/signals", "signals.js"],
  ["@takten/sprite", "sprite.js"],
  ["@takten/tables", "tables.js"],
  ["@takten/tables/schema", "tables-schema.js"],
  ["@takten/text", "text.js"],
  ["@takten/tilemap", "tilemap.js"],
  ["@takten/timer", "timer.js"],
  ["@takten/transform", "transform.js"],
  ["@takten/tween", "tween.js"],
  ["@takten/tween/motion", "tween-motion.js"],
  ["@takten/ui", "ui.js"],
  ["@takten/ui/compose", "ui-compose.js"],
  ["@takten/ui/debug", "ui-debug.js"],
  ["@takten/ui/hmr", "hmr.js"],
  ["@takten/ui/jsx-runtime", "jsx-runtime.js"],
  ["@takten/ui/jsx-dev-runtime", "jsx-dev-runtime.js"],
  ["@takten/ui-kit", "ui-kit.js"],
];

const SHARED_RUNTIME_SPECS: ReadonlyMap<
  string,
  { readonly specifier: string; readonly routeFile: string }
> = new Map(
  SHARED_RUNTIME_ENTRIES.map(([specifier, routeFile]) => [specifier, { specifier, routeFile }]),
);

const SHARED_ROUTE_TO_SPECIFIER: ReadonlyMap<string, string> = new Map(
  [...SHARED_RUNTIME_SPECS.values()].map((entry) => [entry.routeFile, entry.specifier]),
);

const VALID_IDENTIFIER_RE = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
const MAX_COMPILED_PREVIEW_MODULES = 32;
const sharedModuleShimCache = new Map<string, string>();

function decodeLogicalText(bytes: Uint8Array): {
  readonly hasBom: boolean;
  readonly logicalText: string;
} {
  const hasBom = hasUtf8Bom(bytes);
  const contentBytes = hasBom ? bytes.subarray(3) : bytes;
  return {
    hasBom,
    logicalText: Buffer.from(
      contentBytes.buffer,
      contentBytes.byteOffset,
      contentBytes.byteLength,
    ).toString("utf8"),
  };
}

const hashText = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

function normalizeRelPath(filePath: string): string {
  return filePath.replaceAll("\\", "/");
}

function isTsxPath(filePath: string): boolean {
  return filePath.trim().toLowerCase().endsWith(".tsx");
}

function collapseJsxText(raw: string): string | null {
  const lines = raw.split(/\r\n|\n|\r/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let line = (lines[i] ?? "").replace(/\t/g, " ");
    if (i > 0) line = line.replace(/^ +/, "");
    if (i < lines.length - 1) line = line.replace(/ +$/, "");
    if (line.length > 0) kept.push(line);
  }
  return kept.length === 0 ? null : kept.join(" ");
}

function collectOriginalJsxLocations(
  originalSource: string,
  relFile: string,
): readonly ({ readonly line: number; readonly column: number } | undefined)[] | undefined {
  const parsed = transformSync(originalSource, {
    filename: relFile,
    parserOpts: { plugins: ["typescript", "jsx"] },
    ast: true,
    code: false,
    configFile: false,
    babelrc: false,
  })?.ast;
  if (!parsed) return undefined;
  const locs: Array<{ readonly line: number; readonly column: number } | undefined> = [];
  babelTypes.traverseFast(parsed, (node) => {
    if (babelTypes.isJSXElement(node)) {
      locs.push(node.openingElement.loc?.start ?? undefined);
    } else if (babelTypes.isJSXFragment(node)) {
      locs.push(node.loc?.start ?? undefined);
    }
  });
  return locs;
}

function createJsxDevSourcePlugin(
  relFile: string,
  originalLocs?: readonly ({ readonly line: number; readonly column: number } | undefined)[],
): PluginObj {
  const t = babelTypes;

  const tagExpr = (node: unknown): babelTypes.Expression => {
    if (t.isJSXIdentifier(node as babelTypes.Node)) {
      return t.identifier((node as babelTypes.JSXIdentifier).name);
    }
    if (t.isJSXMemberExpression(node as babelTypes.Node)) {
      const member = node as babelTypes.JSXMemberExpression;
      return t.memberExpression(tagExpr(member.object), t.identifier(member.property.name));
    }
    throw new Error(`Unsupported JSX tag expression in ${relFile}.`);
  };

  const convertChildren = (
    children: readonly unknown[],
  ): Array<babelTypes.Expression | babelTypes.SpreadElement> => {
    const out: Array<babelTypes.Expression | babelTypes.SpreadElement> = [];
    for (const child of children) {
      if (t.isJSXText(child as babelTypes.Node)) {
        const cleaned = collapseJsxText((child as babelTypes.JSXText).value);
        if (cleaned !== null) out.push(t.stringLiteral(cleaned));
      } else if (t.isJSXExpressionContainer(child as babelTypes.Node)) {
        const expr = (child as babelTypes.JSXExpressionContainer).expression;
        if (!t.isJSXEmptyExpression(expr)) out.push(expr);
      } else if (
        t.isJSXElement(child as babelTypes.Node) ||
        t.isJSXFragment(child as babelTypes.Node)
      ) {
        out.push(child as babelTypes.Expression);
      } else if (t.isJSXSpreadChild(child as babelTypes.Node)) {
        out.push(t.spreadElement((child as babelTypes.JSXSpreadChild).expression));
      }
    }
    return out;
  };

  const makeSourceArg = (
    loc: { readonly line: number; readonly column: number } | undefined | null,
  ) =>
    loc
      ? t.objectExpression([
          t.objectProperty(t.identifier("fileName"), t.stringLiteral(relFile)),
          t.objectProperty(t.identifier("lineNumber"), t.numericLiteral(loc.line)),
          t.objectProperty(t.identifier("columnNumber"), t.numericLiteral(loc.column + 1)),
        ])
      : t.identifier("undefined");

  return {
    visitor: {
      Program: {
        enter(path, state) {
          const bag = state as {
            hasJsx?: boolean;
            jsxIndex?: number;
            jsxDevId?: babelTypes.Identifier;
            fragId?: babelTypes.Identifier;
          };
          bag.hasJsx = false;
          bag.jsxIndex = 0;
          bag.jsxDevId = path.scope.generateUidIdentifier("jsxDEV");
          bag.fragId = path.scope.generateUidIdentifier("Fragment");
        },
        exit(path, state) {
          const bag = state as {
            hasJsx?: boolean;
            jsxDevId?: babelTypes.Identifier;
            fragId?: babelTypes.Identifier;
          };
          if (!bag.hasJsx || !bag.jsxDevId || !bag.fragId) return;
          path.unshiftContainer(
            "body",
            t.importDeclaration(
              [
                t.importSpecifier(bag.jsxDevId, t.identifier("jsxDEV")),
                t.importSpecifier(bag.fragId, t.identifier("Fragment")),
              ],
              t.stringLiteral("@takten/ui/jsx-dev-runtime"),
            ),
          );
        },
      },
      JSXFragment(path, state) {
        const bag = state as {
          hasJsx?: boolean;
          jsxIndex?: number;
          jsxDevId?: babelTypes.Identifier;
          fragId?: babelTypes.Identifier;
        };
        bag.hasJsx = true;
        const loc = originalLocs?.[bag.jsxIndex ?? 0] ?? path.node.loc?.start;
        bag.jsxIndex = (bag.jsxIndex ?? 0) + 1;
        const kids = convertChildren(path.node.children);
        const props =
          kids.length === 0
            ? t.objectExpression([])
            : t.objectExpression([
                t.objectProperty(
                  t.identifier("children"),
                  kids.length === 1 ? (kids[0] as babelTypes.Expression) : t.arrayExpression(kids),
                ),
              ]);
        path.replaceWith(
          t.callExpression(bag.jsxDevId!, [
            bag.fragId!,
            props,
            t.identifier("undefined"),
            t.booleanLiteral(kids.length > 1),
            makeSourceArg(loc),
            t.identifier("undefined"),
          ]),
        );
      },
      JSXElement(path, state) {
        const bag = state as {
          hasJsx?: boolean;
          jsxIndex?: number;
          jsxDevId?: babelTypes.Identifier;
        };
        bag.hasJsx = true;
        const open = path.node.openingElement;
        const loc = originalLocs?.[bag.jsxIndex ?? 0] ?? open.loc?.start;
        bag.jsxIndex = (bag.jsxIndex ?? 0) + 1;
        const propsList: Array<babelTypes.ObjectProperty | babelTypes.SpreadElement> = [];
        let keyExpr: babelTypes.Expression = t.identifier("undefined");
        for (const attr of open.attributes) {
          if (t.isJSXSpreadAttribute(attr)) {
            propsList.push(t.spreadElement(attr.argument));
          } else if (t.isJSXAttribute(attr)) {
            const name = t.isJSXNamespacedName(attr.name)
              ? `${attr.name.namespace.name}:${attr.name.name.name}`
              : attr.name.name;
            const rawVal =
              attr.value === null
                ? t.booleanLiteral(true)
                : t.isJSXExpressionContainer(attr.value)
                  ? t.isJSXEmptyExpression(attr.value.expression)
                    ? t.booleanLiteral(true)
                    : (attr.value.expression as babelTypes.Expression)
                  : (attr.value as babelTypes.Expression);
            if (name === "key") {
              keyExpr = rawVal;
            } else {
              const keyNode = VALID_IDENTIFIER_RE.test(name)
                ? t.identifier(name)
                : t.stringLiteral(name);
              propsList.push(t.objectProperty(keyNode, rawVal));
            }
          }
        }
        const kids = convertChildren(path.node.children);
        if (kids.length > 0) {
          propsList.push(
            t.objectProperty(
              t.identifier("children"),
              kids.length === 1 ? (kids[0] as babelTypes.Expression) : t.arrayExpression(kids),
            ),
          );
        }
        path.replaceWith(
          t.callExpression(bag.jsxDevId!, [
            tagExpr(open.name),
            t.objectExpression(propsList),
            keyExpr,
            t.booleanLiteral(kids.length > 1),
            makeSourceArg(loc),
            t.identifier("undefined"),
          ]),
        );
      },
    },
  };
}

/**
 * Transforms JSX elements inside `source` into `@takten/ui/jsx-dev-runtime` `jsxDEV(...)` calls
 * with `{ fileName, lineNumber, columnNumber }` metadata while preserving TypeScript annotations.
 */
export function transformTsxWithJsxDebugSource(
  source: string,
  relFile: string,
  originalSource?: string,
): string {
  const originalLocs =
    originalSource !== undefined && originalSource !== source
      ? collectOriginalJsxLocations(originalSource, relFile)
      : undefined;
  const transformed = transformSync(source, {
    filename: relFile,
    parserOpts: { plugins: ["typescript", "jsx"] },
    plugins: [createJsxDevSourcePlugin(relFile, originalLocs)],
    configFile: false,
    babelrc: false,
  });
  if (!transformed?.code) {
    throw new Error(`Failed to transform JSX debugSource for ${relFile}.`);
  }
  return transformed.code;
}

async function buildSharedRuntimeShim(specifier: string): Promise<string> {
  const cached = sharedModuleShimCache.get(specifier);
  if (cached !== undefined) return cached;
  let resolvedPath = enginePackages("game").get(specifier);
  if (!resolvedPath && specifier === "effect") {
    try {
      resolvedPath = fileURLToPath(import.meta.resolve("effect"));
    } catch {
      resolvedPath = undefined;
    }
  }
  if (!resolvedPath) {
    throw new Error(`Unknown or unresolvable shared UI preview runtime: ${specifier}`);
  }
  const loaded = (await import(pathToFileURL(resolvedPath).href)) as Record<string, unknown>;
  const exportKeys = Object.keys(loaded).filter(
    (key) => key !== "default" && key !== "__esModule" && VALID_IDENTIFIER_RE.test(key),
  );
  const lines = [
    `const ns = globalThis.__taktenEditorUiShared?.[${JSON.stringify(specifier)}];`,
    `if (!ns) throw new Error(${JSON.stringify(`[editor-ui-preview] shared runtime '${specifier}' is not initialized`)});`,
  ];
  if (exportKeys.length > 0) {
    lines.push(`export const { ${exportKeys.join(", ")} } = ns;`);
  }
  lines.push(`export default ns.default ?? ns;`);
  const code = `${lines.join("\n")}\n`;
  sharedModuleShimCache.set(specifier, code);
  return code;
}

function tryResolveWithinProject(
  realRoot: string,
  candidatePath: string,
): { readonly canonicalRel: string; readonly absPath: string } | null {
  const rel = normalizeRelPath(relative(realRoot, candidatePath));
  if (rel.length === 0 || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return null;
  const checked = checkProjectPath(realRoot, rel, "read");
  if (Result.isFailure(checked) || !checked.success.exists) return null;
  try {
    if (!statSync(checked.success.absPath).isFile()) return null;
  } catch {
    return null;
  }
  return {
    canonicalRel: normalizeRelPath(checked.success.canonicalPath),
    absPath: checked.success.absPath,
  };
}

const KNOWN_IMPORT_EXTENSIONS = new Set([
  ".tsx",
  ".ts",
  ".jsx",
  ".js",
  ".mjs",
  ".cjs",
  ".mts",
  ".cts",
  ".json",
]);

/**
 * Bundles a project `.tsx` UI file into a browser-loadable ESM preview module using shared
 * `/_editor/ui/preview/shared/*` runtimes and project-contained relative imports.
 */
export async function compileTsxUiPreviewModule(
  projectRoot: string,
  entryRelFile: string,
  sharedBasePath = "/_editor/ui/preview/shared",
): Promise<
  | {
      readonly ok: true;
      readonly file: string;
      readonly code: string;
      readonly hash: string;
      readonly dependencies: readonly string[];
    }
  | UiPreviewPrepareFailure
> {
  const checkedEntry = checkProjectPath(projectRoot, entryRelFile, "read");
  if (Result.isFailure(checkedEntry)) {
    return {
      ok: false,
      diagnostics: [{ message: checkedEntry.failure.message, file: entryRelFile }],
    };
  }
  if (!checkedEntry.success.exists) {
    return {
      ok: false,
      diagnostics: [{ message: `UI file not found: ${entryRelFile}`, file: entryRelFile }],
    };
  }

  const realRoot = checkedEntry.success.realRoot;
  const entryCanonicalRel = normalizeRelPath(checkedEntry.success.canonicalPath);
  const entryAbs = checkedEntry.success.absPath;
  const dependencies = new Set<string>([entryCanonicalRel]);
  const gamePackages = enginePackages("game");
  const SAFE_PROJECT_SPECIFIER_RE = /^[A-Za-z0-9._-]+$/;
  const tryRealpath = (targetPath: string): string | null => {
    try {
      return realpathSync(targetPath);
    } catch {
      return null;
    }
  };
  const isWithinDir = (rootDir: string, candidateReal: string): boolean => {
    const rel = normalizeRelPath(relative(rootDir, candidateReal));
    return rel.length > 0 && !rel.startsWith("../") && rel !== ".." && !isAbsolute(rel);
  };
  const rawTaktenRoot = tryRealpath(join(realRoot, ".takten"));
  const taktenRealRoot =
    rawTaktenRoot !== null && isWithinDir(realRoot, rawTaktenRoot) ? rawTaktenRoot : null;
  const projectNodeModulesReal = tryRealpath(join(realRoot, "node_modules"));
  const trustedExternalFiles = new Set<string>();
  const trustedExternalDirs = new Set<string>();
  const recordPackageRoot = (entryPath: string) => {
    const realEntry = tryRealpath(entryPath) ?? entryPath;
    trustedExternalFiles.add(realEntry);
    const dir = dirname(realEntry);
    trustedExternalDirs.add(basename(dir) === "src" ? dirname(dir) : dir);
  };
  for (const resolvedPkg of gamePackages.values()) {
    recordPackageRoot(resolvedPkg);
  }
  let buildRuntimeEntry: string | null = null;
  try {
    const rawRuntime = fileURLToPath(import.meta.resolve("@takten/build/runtime"));
    buildRuntimeEntry = tryRealpath(rawRuntime) ?? rawRuntime;
    trustedExternalDirs.add(dirname(buildRuntimeEntry));
  } catch {
    // Ignore if optional build runtime subpath is unavailable.
  }
  try {
    const effectPkg = fileURLToPath(import.meta.resolve("effect/package.json"));
    const realEffectPkg = tryRealpath(effectPkg) ?? effectPkg;
    trustedExternalDirs.add(dirname(realEffectPkg));
  } catch {
    // Ignore if optional effect package resolution is unavailable.
  }
  const isTrustedExternal = (resolvedAbs: string): boolean => {
    if (trustedExternalFiles.has(resolvedAbs)) return true;
    for (const dir of trustedExternalDirs) {
      if (isWithinDir(dir, resolvedAbs)) return true;
    }
    if (taktenRealRoot !== null && isWithinDir(taktenRealRoot, resolvedAbs)) return true;
    if (projectNodeModulesReal && isWithinDir(projectNodeModulesReal, resolvedAbs)) return true;
    return false;
  };
  const isProjectUserFile = (absPath: string): boolean => {
    const realPath = tryRealpath(absPath);
    if (!realPath) return false;
    const rel = normalizeRelPath(relative(realRoot, realPath));
    if (rel.length === 0 || rel.startsWith("../") || rel === ".." || isAbsolute(rel)) return false;
    return (
      rel !== "node_modules" &&
      !rel.startsWith("node_modules/") &&
      rel !== ".takten" &&
      !rel.startsWith(".takten/")
    );
  };

  const previewPlugin: Bun.BunPlugin = {
    name: "editor-tsx-ui-preview",
    setup(build) {
      build.onResolve({ filter: /.*/ }, (args) => {
        const shared = SHARED_RUNTIME_SPECS.get(args.path);
        if (shared) {
          return { path: `${sharedBasePath}/${shared.routeFile}`, external: true };
        }
        if (args.path.startsWith("@takten/")) {
          if (args.path === "@takten/server" || args.path.startsWith("@takten/server/")) {
            throw new Error(`"${args.path}" belongs to the server and cannot be previewed.`);
          }
          if (args.path === "@takten/build/runtime" && buildRuntimeEntry) {
            return { path: buildRuntimeEntry };
          }
          const resolvedEngine = gamePackages.get(args.path);
          if (resolvedEngine) {
            recordPackageRoot(resolvedEngine);
            return { path: resolvedEngine };
          }
          return undefined;
        }
        if (args.path.startsWith("@project/")) {
          const name = args.path.slice("@project/".length);
          if (
            !SAFE_PROJECT_SPECIFIER_RE.test(name) ||
            name === "." ||
            name === ".." ||
            name.includes("..")
          ) {
            throw new Error(`Disallowed @project import '${args.path}' from '${args.importer}'.`);
          }
          if (!taktenRealRoot) return undefined;
          const candidate = join(realRoot, ".takten", `${name}.ts`);
          const candidateReal = tryRealpath(candidate);
          if (candidateReal === null) return undefined;
          if (!isWithinDir(taktenRealRoot, candidateReal)) {
            throw new Error(
              `Disallowed @project import '${args.path}' resolves outside '.takten/'.`,
            );
          }
          try {
            if (statSync(candidateReal).isFile()) {
              trustedExternalFiles.add(candidateReal);
              return { path: candidateReal };
            }
          } catch {
            // Let Bun surface missing @project/* module diagnostic cleanly.
          }
          return undefined;
        }
        if (args.path.startsWith(".") || args.path.startsWith("/")) {
          if (args.importer && !isProjectUserFile(args.importer)) {
            return undefined;
          }
          const importerDir = args.importer ? resolve(args.importer, "..") : realRoot;
          const baseResolved = isAbsolute(args.path) ? args.path : resolve(importerDir, args.path);
          const candidateExt = extname(baseResolved).toLowerCase();
          const candidates = KNOWN_IMPORT_EXTENSIONS.has(candidateExt)
            ? [baseResolved]
            : [
                baseResolved,
                `${baseResolved}.tsx`,
                `${baseResolved}.ts`,
                `${baseResolved}.json`,
                resolve(baseResolved, "index.tsx"),
                resolve(baseResolved, "index.ts"),
              ];
          for (const candidate of candidates) {
            const matched = tryResolveWithinProject(realRoot, candidate);
            if (matched) {
              dependencies.add(matched.canonicalRel);
              return { path: matched.absPath };
            }
          }
          throw new Error(
            `Disallowed or missing project import '${args.path}' from '${args.importer}'.`,
          );
        }
        return undefined;
      });

      build.onLoad({ filter: /\.(tsx|ts)$/i }, (args) => {
        let resolvedAbs = args.path;
        try {
          resolvedAbs = realpathSync(args.path);
        } catch {
          throw new Error(`Cannot inspect imported module '${args.path}'.`);
        }
        if (isTrustedExternal(resolvedAbs)) {
          return undefined;
        }
        const rel = normalizeRelPath(relative(realRoot, resolvedAbs));
        if (
          rel.startsWith("../") ||
          rel === ".." ||
          isAbsolute(rel) ||
          rel === "node_modules" ||
          rel.startsWith("node_modules/") ||
          rel === ".takten" ||
          rel.startsWith(".takten/")
        ) {
          throw new Error(`Module '${args.path}' is outside allowed project paths.`);
        }
        const checked = checkProjectPath(realRoot, rel, "read");
        if (Result.isFailure(checked) || !checked.success.exists) {
          throw new Error(`Module '${rel}' is outside allowed project paths.`);
        }
        dependencies.add(normalizeRelPath(checked.success.canonicalPath));

        const read = readRegularFileWithMeta(
          checked.success.absPath,
          MAX_CODE_FILE_BYTES,
          checked.success.canonicalPath,
          { boundaryRoot: realRoot },
        );
        if (Result.isFailure(read)) {
          throw new Error(read.failure.message);
        }
        const sourceText = decodeLogicalText(read.success.bytes).logicalText;
        if (args.path.toLowerCase().endsWith(".tsx")) {
          const canonicalRel = normalizeRelPath(checked.success.canonicalPath);
          const autoReactive = transformTsxAutoReactive(sourceText, checked.success.absPath, {
            assumeTaktenJsxRuntime: true,
          });
          const contents = transformTsxWithJsxDebugSource(
            autoReactive.code,
            canonicalRel,
            autoReactive.changed ? sourceText : undefined,
          );
          return { contents, loader: "ts" };
        }
        return { contents: sourceText, loader: "ts" };
      });
    },
  };

  try {
    const built = await Bun.build({
      entrypoints: [entryAbs],
      format: "esm",
      target: "browser",
      define: {
        "process.env.NODE_ENV": JSON.stringify("development"),
      },
      plugins: [previewPlugin, toolsEffect()],
      throw: false,
    });

    if (!built.success || built.outputs.length === 0) {
      const diagnostics: UiPreviewDiagnostic[] = built.logs.map((log) => ({
        message: log.message,
        ...(log.position?.file
          ? { file: normalizeRelPath(relative(realRoot, log.position.file)) }
          : { file: entryCanonicalRel }),
        ...(log.position?.line !== undefined ? { line: log.position.line } : {}),
        ...(log.position?.column !== undefined ? { column: log.position.column } : {}),
      }));
      return {
        ok: false,
        diagnostics:
          diagnostics.length > 0
            ? diagnostics
            : [{ message: `Failed to bundle ${entryCanonicalRel}.`, file: entryCanonicalRel }],
      };
    }

    const code = await built.outputs[0]!.text();
    return {
      ok: true,
      file: entryCanonicalRel,
      code,
      hash: hashText(code),
      dependencies: [...dependencies].sort(),
    };
  } catch (error) {
    return {
      ok: false,
      diagnostics: [
        {
          message: error instanceof Error ? error.message : String(error),
          file: entryCanonicalRel,
        },
      ],
    };
  }
}

const tsxExportScanner = new Bun.Transpiler({ loader: "tsx" });

function detectTsxPreviewExport(sourceText: string): boolean {
  try {
    const { exports } = tsxExportScanner.scan(sourceText);
    return exports.includes("preview") || exports.includes("previewStates");
  } catch {
    return /\bexport\s+(?:const|let|var|function)\s+(?:preview|previewStates)\b/.test(sourceText);
  }
}

const IGNORED_PREVIEW_DIRS = new Set([".git", "node_modules", "dist", ".takten", "releases"]);
const MAX_PREVIEW_SCAN_DEPTH = 32;
const MAX_PREVIEW_SCAN_DIRS = 2000;
const MAX_PREVIEW_SCAN_FILES = 5000;
const MAX_PREVIEW_SCAN_BYTES = 64 * 1024 * 1024;

/**
 * Lists previewable `.tsx` files in `projectRoot`, flagging files that export `preview` or
 * `previewStates` and sorting `Preview Ready` files ahead of unconfigured `.tsx` files.
 */
export function listUiPreviewFiles(projectRoot: string): readonly UiPreviewFileInfo[] {
  const realRoot = realpathSync(resolve(projectRoot));
  const out: UiPreviewFileInfo[] = [];
  const seenCanonical = new Set<string>();
  let scannedDirs = 0;
  let scannedFiles = 0;
  let scannedBytes = 0;

  const visit = (absDir: string, relPrefix: string, depth: number) => {
    if (depth > MAX_PREVIEW_SCAN_DEPTH || scannedDirs >= MAX_PREVIEW_SCAN_DIRS) return;
    scannedDirs += 1;
    let dirents;
    try {
      dirents = readdirSync(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirents) {
      if (scannedFiles >= MAX_PREVIEW_SCAN_FILES || scannedBytes >= MAX_PREVIEW_SCAN_BYTES) return;
      const relPath = relPrefix === "" ? entry.name : `${relPrefix}/${entry.name}`;
      const isDir = entry.isDirectory();
      if (isDir && IGNORED_PREVIEW_DIRS.has(entry.name)) continue;
      const vis = classifyTreePath(relPath, isDir);
      if (vis.kind === "hidden") continue;
      if (isDir) {
        if (vis.expandChildren) visit(join(absDir, entry.name), relPath, depth + 1);
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      const lower = entry.name.toLowerCase();
      if (!lower.endsWith(".tsx") || lower.endsWith(".test.tsx") || lower.endsWith(".spec.tsx")) {
        continue;
      }
      const checked = checkProjectPath(realRoot, relPath, "read");
      if (Result.isFailure(checked) || !checked.success.exists) continue;
      const canonicalRel = normalizeRelPath(checked.success.canonicalPath);
      if (seenCanonical.has(canonicalRel)) continue;
      const read = readRegularFileWithMeta(
        checked.success.absPath,
        MAX_CODE_FILE_BYTES,
        canonicalRel,
        { boundaryRoot: realRoot },
      );
      if (Result.isFailure(read)) continue;
      seenCanonical.add(canonicalRel);
      scannedFiles += 1;
      scannedBytes += read.success.bytes.byteLength;
      const sourceText = decodeLogicalText(read.success.bytes).logicalText;
      out.push({
        path: canonicalRel,
        hasPreview: detectTsxPreviewExport(sourceText),
        isUiFile: canonicalRel.toLowerCase().endsWith(".ui.tsx"),
      });
    }
  };

  visit(realRoot, "", 0);
  out.sort((a, b) => {
    if (a.hasPreview !== b.hasPreview) return a.hasPreview ? -1 : 1;
    if (a.isUiFile !== b.isUiFile) return a.isUiFile ? -1 : 1;
    return a.path.localeCompare(b.path);
  });
  return out;
}

export interface UiLspNotifier {
  notify(
    changes: readonly { readonly file: string; readonly kind: "changed" | "created" }[],
  ): Promise<void>;
}

export interface UiRoutesOptions {
  readonly session: LiveSession;
  readonly auth: EditorAuthContext;
  readonly withMutationLock: <T>(fn: () => Promise<T>) => Promise<T>;
  readonly ownerOf: (file: string) => string | undefined;
  readonly getLsp?: () => UiLspNotifier | null;
  readonly onTreeDelta?: (delta: UiTreeDelta) => void;
}

/**
 * Mounts TSX UI writeback (`/_editor/ui/writeback`) and TSX preview compile/module serving
 * endpoints (`/_editor/ui/preview/{prepare,shared/*,mod/*}`) on the Editor HTTP server.
 */
export const mountUiRoutes = ({
  session,
  auth,
  withMutationLock,
  ownerOf,
  getLsp,
  onTreeDelta,
}: UiRoutesOptions): Effect.Effect<
  void,
  ProjectNotOpenError | DuplicateRegistrationError,
  Scope.Scope | ProjectServiceKey | ServerServiceKey
> =>
  Effect.gen(function* () {
    const projectService = yield* ProjectServiceKey;
    const server = yield* ServerServiceKey;
    const owner = "ui-routes";
    const services = yield* Effect.context<never>();
    const runPromise = Effect.runPromiseWith(services);
    const compiledModules = new Map<string, string>();

    const currentRoot = async () => (await runPromise(projectService.current)).root;

    const recordCompiledModule = (code: string): string => {
      const token = randomUUID();
      if (compiledModules.size >= MAX_COMPILED_PREVIEW_MODULES) {
        const oldest = compiledModules.keys().next().value;
        if (oldest !== undefined) compiledModules.delete(oldest);
      }
      compiledModules.set(token, code);
      return token;
    };

    yield* server.route(
      "/_editor/ui/writeback",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const parsed = await decodeStrictJsonBody(
          request,
          UiWritebackBody,
          MAX_CODE_JSON_BODY_BYTES,
        );
        if (Result.isFailure(parsed)) return parsed.failure;
        const root = await currentRoot();
        const body = parsed.success;

        if (!isTsxPath(body.file)) {
          return Response.json(
            {
              applied: false,
              message: `UI writeback only supports .tsx files (got ${body.file}).`,
            },
            { status: 400 },
          );
        }

        const initialCheck = checkProjectPath(root, body.file, "write");
        if (Result.isFailure(initialCheck)) {
          return Response.json(
            { applied: false, message: initialCheck.failure.message },
            { status: 403 },
          );
        }

        return withMutationLock(async () => {
          const checked = checkProjectPath(root, body.file, "write");
          if (Result.isFailure(checked)) {
            return Response.json(
              { applied: false, message: checked.failure.message },
              { status: 403 },
            );
          }
          if (!checked.success.exists) {
            return Response.json(
              { applied: false, message: `TSX file not found: ${body.file}` },
              { status: 404 },
            );
          }

          const canonicalFile = normalizeRelPath(checked.success.canonicalPath);
          if (session.documents.isDocument(canonicalFile)) {
            return Response.json(
              {
                applied: false,
                message: `Refused TSX writeback on managed document "${canonicalFile}".`,
              },
              { status: 409 },
            );
          }
          const ownedReason = ownerOf(canonicalFile);
          if (ownedReason !== undefined) {
            return Response.json(
              {
                applied: false,
                message: `Cannot write generated file "${canonicalFile}": ${ownedReason}`,
              },
              { status: 409 },
            );
          }

          const read = readRegularFileWithMeta(
            checked.success.absPath,
            MAX_CODE_FILE_BYTES,
            canonicalFile,
            { boundaryRoot: checked.success.realRoot },
          );
          if (Result.isFailure(read)) {
            return Response.json(
              { applied: false, message: read.failure.message },
              { status: 409 },
            );
          }

          const { hasBom, logicalText } = decodeLogicalText(read.success.bytes);
          const diskHash = hashLogicalTextAsDiskBytes(logicalText, hasBom);
          if (body.expectedHash !== undefined && body.expectedHash !== diskHash) {
            return Response.json(
              {
                applied: false,
                message: `Source file "${canonicalFile}" changed on disk before writeback.`,
              },
              { status: 409 },
            );
          }

          const patched = patchTsxStyleAtLocation(logicalText, {
            file: canonicalFile,
            line: body.line,
            column: body.column,
            overrides: body.overrides,
          });
          if (!patched.applied) {
            return Response.json({ applied: false, message: patched.message }, { status: 409 });
          }

          const lsp = getLsp?.() ?? null;
          const written = await session.documents.inSession(async () => {
            const outcome = await writeProjectRegularFileAtomicAsync(
              checked.success.realRoot,
              canonicalFile,
              patched.code,
              {
                expectedHash: diskHash,
                preserveBom: hasBom,
                maxBytes: MAX_CODE_FILE_BYTES,
              },
            );
            if (outcome.kind === "invalid-target") {
              return Response.json(
                { applied: false, message: outcome.message },
                { status: outcome.status },
              );
            }
            if (outcome.kind === "conflict") {
              return Response.json(
                {
                  applied: false,
                  message: `Write conflict while updating "${canonicalFile}".`,
                },
                { status: 409 },
              );
            }
            onTreeDelta?.({ added: [], changed: [canonicalFile], removed: [] });
            if (lsp) {
              await lsp.notify([{ file: canonicalFile, kind: "changed" }]);
            }
            return Response.json({
              applied: true,
              file: canonicalFile,
              message: patched.message,
              hash: hashLogicalTextAsDiskBytes(patched.code, hasBom),
            });
          });
          return written;
        });
      },
      owner,
    );

    yield* server.route(
      "/_editor/ui/preview/files",
      async (request) => {
        if (request.method === "GET") {
          const refused = refuseBearerRequest(request, auth);
          if (refused) return refused;
        } else {
          const refused = refusePostRequest(request, auth);
          if (refused) return refused;
        }
        const root = await currentRoot();
        return Response.json(
          { files: listUiPreviewFiles(root) },
          { headers: { "Cache-Control": "no-store" } },
        );
      },
      owner,
    );

    yield* server.route(
      "/_editor/ui/preview/prepare",
      async (request) => {
        const refused = refusePostRequest(request, auth);
        if (refused) return refused;
        const parsed = await decodeStrictJsonBody(request, UiPreviewPrepareBody);
        if (Result.isFailure(parsed)) return parsed.failure;
        const root = await currentRoot();
        const targetFile = parsed.success.file;

        if (!isTsxPath(targetFile)) {
          return Response.json(
            {
              ok: false,
              diagnostics: [
                {
                  message: `UI preview requires a .tsx file (got ${targetFile}).`,
                  file: targetFile,
                },
              ],
            },
            { status: 400 },
          );
        }

        const compiled = await compileTsxUiPreviewModule(root, targetFile);
        if (!compiled.ok) {
          return Response.json(compiled, { status: 422 });
        }

        const token = recordCompiledModule(`${compiled.code}\n`);
        return Response.json(
          {
            ok: true,
            file: compiled.file,
            moduleUrl: `/_editor/ui/preview/mod/${token}.js`,
            hash: compiled.hash,
            dependencies: compiled.dependencies,
          } satisfies UiPreviewPrepareSuccess,
          { headers: { "Cache-Control": "no-store" } },
        );
      },
      owner,
    );

    yield* server.route(
      "/_editor/ui/preview/shared/*",
      async (request, name) => {
        const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
        if (hostRefusal) return hostRefusal;
        const specifier = SHARED_ROUTE_TO_SPECIFIER.get(name);
        if (!specifier) {
          return Response.json(
            { error: `Unknown shared UI preview runtime: ${name}` },
            { status: 404, headers: { "Cache-Control": "no-store" } },
          );
        }
        try {
          const shim = await buildSharedRuntimeShim(specifier);
          return new Response(shim, {
            headers: {
              "Content-Type": "text/javascript; charset=utf-8",
              "Cache-Control": "no-store",
              "X-Content-Type-Options": "nosniff",
              "Cross-Origin-Resource-Policy": "same-origin",
            },
          });
        } catch (error) {
          return Response.json(
            {
              error: error instanceof Error ? error.message : String(error),
              specifier,
            },
            { status: 500, headers: { "Cache-Control": "no-store" } },
          );
        }
      },
      owner,
    );

    yield* server.route(
      "/_editor/ui/preview/mod/*",
      (request, tail) => {
        const hostRefusal = refuseNonLoopbackHost(request, auth.origin);
        if (hostRefusal) return hostRefusal;
        const token = tail.endsWith(".js") ? tail.slice(0, -3) : tail;
        const code = compiledModules.get(token);
        if (!code) {
          return new Response(`Compiled UI preview module not found: ${tail}`, { status: 404 });
        }
        return new Response(code, {
          headers: {
            "Content-Type": "text/javascript; charset=utf-8",
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Cross-Origin-Resource-Policy": "same-origin",
          },
        });
      },
      owner,
    );
  });
