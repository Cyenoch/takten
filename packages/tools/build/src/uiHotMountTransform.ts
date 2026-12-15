import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { parse, type ParserPlugin } from "@babel/parser";
import _traverse, { type Node, type NodePath } from "@babel/traverse";
import { problemFile, type Problem, type Project } from "@takten/tools-host";

type ProgramNode = Extract<Node, { type: "Program" }>;
type CallExpressionNode = Extract<Node, { type: "CallExpression" }>;
type ImportDeclarationNode = Extract<Node, { type: "ImportDeclaration" }>;
type ImportSpecifierNode = Extract<Node, { type: "ImportSpecifier" }>;
type ImportNamespaceSpecifierNode = Extract<Node, { type: "ImportNamespaceSpecifier" }>;
type ObjectExpressionNode = Extract<Node, { type: "ObjectExpression" }>;
type FunctionDeclarationNode = Extract<Node, { type: "FunctionDeclaration" }>;
type ClassDeclarationNode = Extract<Node, { type: "ClassDeclaration" }>;
type VariableDeclarationNode = Extract<Node, { type: "VariableDeclaration" }>;
type ExportSpecifierNode = Extract<Node, { type: "ExportSpecifier" }>;
type VariableDeclaratorNode = Extract<Node, { type: "VariableDeclarator" }>;
type PatternNode = VariableDeclaratorNode["id"];
type ExpressionNode = Exclude<
  CallExpressionNode["callee"],
  Extract<Node, { type: "Super" | "Import" | "V8IntrinsicIdentifier" }>
>;

const traverse: typeof _traverse =
  typeof _traverse === "function"
    ? _traverse
    : (_traverse as unknown as { readonly default: typeof _traverse }).default;

export type UiHotMountTransformMode = "dev" | "production";

export interface UiHotMountTargetRef {
  readonly id: string | undefined;
  readonly modulePath: string;
  readonly absPath: string;
  readonly exportName: string;
}

export interface UiHotMountTransformResult {
  readonly code: string;
  readonly changed: boolean;
  readonly warnings: readonly Problem[];
  readonly resolvedTargets: readonly UiHotMountTargetRef[];
  readonly resolvedSystemTargets?: readonly UiHotMountTargetRef[];
}

export interface UiHotMountTransformOptions {
  readonly project: Project;
  readonly filePath: string;
  readonly code: string;
  readonly mode: UiHotMountTransformMode;
  readonly platform?: string;
  readonly inMemoryFiles?: Readonly<Record<string, string | Uint8Array>>;
}

interface TextEdit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const UI_ENTRY_SOURCE = "@takten/ui";
const UI_HMR_SOURCE = "@takten/ui/hmr";
const SIGNALS_SOURCE = "@takten/signals";
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const SOURCE_FILE_RE = /\.[cm]?[jt]sx?$/i;
const TSX_FILE_RE = /\.[jt]sx$/i;

function safeRealpath(path: string): string {
  try {
    return existsSync(path) ? realpathSync(path) : resolve(path);
  } catch {
    return resolve(path);
  }
}

function isInsideDir(path: string, dir: string): boolean {
  return path === dir || path.startsWith(`${dir}/`);
}

function parserPluginsFor(filePath: string): ParserPlugin[] {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ["typescript", "jsx"];
  if (lower.endsWith(".jsx")) return ["jsx"];
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) {
    return ["typescript"];
  }
  return [];
}

function unwrapTsExpression(node: ExpressionNode): ExpressionNode {
  let cur: ExpressionNode = node;
  while (
    cur.type === "TSAsExpression" ||
    cur.type === "TSTypeAssertion" ||
    cur.type === "TSSatisfiesExpression" ||
    cur.type === "TSNonNullExpression" ||
    cur.type === "ParenthesizedExpression"
  ) {
    cur = (cur as { readonly expression: ExpressionNode }).expression;
  }
  return cur;
}

function isUndefinedExpr(node: ExpressionNode): boolean {
  const unwrapped = unwrapTsExpression(node);
  if (unwrapped.type === "Identifier" && unwrapped.name === "undefined") return true;
  if (unwrapped.type === "UnaryExpression" && unwrapped.operator === "void") {
    return unwrapped.argument.type === "NumericLiteral" || unwrapped.argument.type === "Identifier";
  }
  return false;
}

function isSimpleIdExpr(node: ExpressionNode): boolean {
  const unwrapped = unwrapTsExpression(node);
  return (
    unwrapped.type === "StringLiteral" ||
    unwrapped.type === "NumericLiteral" ||
    unwrapped.type === "BooleanLiteral"
  );
}

function isSimplePropsObject(
  node: ObjectExpressionNode,
): "props-only" | "safe-area-only" | "unknown" {
  if (node.properties.length === 0) return "props-only";
  let safeAreaValue: ExpressionNode | undefined;
  let count = 0;
  for (const prop of node.properties) {
    if (prop.type !== "ObjectProperty") return "unknown";
    if (prop.computed) return "unknown";
    const keyName =
      prop.key.type === "Identifier"
        ? prop.key.name
        : prop.key.type === "StringLiteral"
          ? prop.key.value
          : undefined;
    if (keyName === undefined) return "unknown";
    count++;
    if (keyName === "safeArea") safeAreaValue = prop.value as ExpressionNode;
  }
  if (safeAreaValue === undefined) return "props-only";
  const unwrapped = unwrapTsExpression(safeAreaValue);
  if (count === 1 && (unwrapped.type === "BooleanLiteral" || isUndefinedExpr(safeAreaValue))) {
    return "safe-area-only";
  }
  return "unknown";
}

function collectPatternNames(pattern: PatternNode, out: string[]): void {
  switch (pattern.type) {
    case "Identifier":
      out.push(pattern.name);
      break;
    case "ObjectPattern":
      for (const prop of pattern.properties) {
        if (prop.type === "RestElement") collectPatternNames(prop.argument as PatternNode, out);
        else collectPatternNames(prop.value as PatternNode, out);
      }
      break;
    case "ArrayPattern":
      for (const elem of pattern.elements) {
        if (elem) collectPatternNames(elem as PatternNode, out);
      }
      break;
    case "AssignmentPattern":
      collectPatternNames(pattern.left as PatternNode, out);
      break;
    case "RestElement":
      collectPatternNames(pattern.argument as PatternNode, out);
      break;
  }
}

function collectModuleLocalExports(program: ProgramNode): Map<string, string> {
  const exportsByLocal = new Map<string, string>();
  const addExport = (localName: string, exportedName: string): void => {
    const existing = exportsByLocal.get(localName);
    if (existing === undefined || exportedName === localName) {
      exportsByLocal.set(localName, exportedName);
    }
  };

  for (const stmt of program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.exportKind === "type" || stmt.source) continue;
      if (stmt.declaration) {
        const decl = stmt.declaration;
        if (
          (decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") &&
          (decl as FunctionDeclarationNode | ClassDeclarationNode).id
        ) {
          const namedDecl = decl as FunctionDeclarationNode | ClassDeclarationNode;
          addExport(namedDecl.id!.name, namedDecl.id!.name);
        } else if (decl.type === "VariableDeclaration") {
          for (const d of (decl as VariableDeclarationNode).declarations) {
            const names: string[] = [];
            collectPatternNames(d.id, names);
            for (const name of names) addExport(name, name);
          }
        }
      }
      for (const spec of stmt.specifiers) {
        if (spec.type !== "ExportSpecifier") continue;
        const exportSpec = spec as ExportSpecifierNode;
        if (exportSpec.exportKind === "type") continue;
        const exported =
          exportSpec.exported.type === "Identifier"
            ? exportSpec.exported.name
            : exportSpec.exported.value;
        addExport(exportSpec.local.name, exported);
      }
    } else if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if ((decl.type === "FunctionDeclaration" || decl.type === "ClassDeclaration") && decl.id) {
        addExport(decl.id.name, "default");
      } else if (decl.type === "Identifier") {
        addExport(decl.name, "default");
      }
    }
  }

  return exportsByLocal;
}

function skipWsAndComments(code: string, start: number, limit: number): number {
  let i = start;
  while (i < limit) {
    const ch = code[i]!;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f" || ch === "\v") {
      i++;
      continue;
    }
    if (ch === "/" && i + 1 < limit) {
      const next = code[i + 1]!;
      if (next === "/") {
        i += 2;
        while (i < limit && code[i] !== "\n" && code[i] !== "\r") i++;
        continue;
      }
      if (next === "*") {
        const close = code.indexOf("*/", i + 2);
        i = close === -1 || close + 2 > limit ? limit : close + 2;
        continue;
      }
    }
    break;
  }
  return i;
}

function findLastArgInsertion(
  code: string,
  lastArgEnd: number,
  callCloseParen: number,
): { readonly pos: number; readonly end: number } {
  let pos = lastArgEnd;
  let i = lastArgEnd;
  while (i < callCloseParen) {
    i = skipWsAndComments(code, i, callCloseParen);
    if (i >= callCloseParen) break;
    const ch = code[i]!;
    if (ch === ")") {
      i++;
      pos = i;
      continue;
    }
    if (ch === ",") {
      return { pos: i, end: i + 1 };
    }
    break;
  }
  return { pos, end: pos };
}

function resolveSpecifierInProject(
  project: Project,
  importerPath: string,
  specifier: string,
  platform: string | undefined,
  inMemoryFiles: Readonly<Record<string, string | Uint8Array>> | undefined,
): { readonly absPath: string; readonly modulePath: string } | undefined {
  if (
    specifier.startsWith("@takten/") ||
    specifier.startsWith("@project/") ||
    specifier.startsWith("bun:") ||
    specifier.startsWith("node:")
  ) {
    return undefined;
  }

  const realRoot = safeRealpath(project.root);
  const realNodeModules = safeRealpath(join(project.root, "node_modules"));
  const realTakten = safeRealpath(join(project.root, ".takten"));
  const importerDir = dirname(importerPath);

  let resolved: string | undefined;
  if (platform && (specifier.startsWith("./") || specifier.startsWith("../"))) {
    const base = resolve(importerDir, specifier.replace(/\.[cm]?[jt]sx?$/i, ""));
    for (const ext of [".ts", ".tsx"]) {
      const candidate = `${base}.${platform}${ext}`;
      if (existsSync(candidate) || (inMemoryFiles && candidate in inMemoryFiles)) {
        resolved = candidate;
        break;
      }
    }
  }
  if (!resolved) {
    try {
      resolved = Bun.resolveSync(specifier, importerDir);
    } catch {
      if (inMemoryFiles && (specifier.startsWith("./") || specifier.startsWith("../"))) {
        const base = resolve(importerDir, specifier);
        const candidates = [
          base,
          ...SOURCE_EXTENSIONS.map((ext) => `${base}${ext}`),
          ...SOURCE_EXTENSIONS.map((ext) => join(base, `index${ext}`)),
        ];
        resolved = candidates.find((candidate) => candidate in inMemoryFiles);
      }
    }
  }
  if (!resolved) return undefined;

  const absPath = safeRealpath(resolved);
  if (
    !isInsideDir(absPath, realRoot) ||
    isInsideDir(absPath, realNodeModules) ||
    isInsideDir(absPath, realTakten)
  ) {
    return undefined;
  }
  const modulePath = relative(realRoot, absPath).replaceAll("\\", "/");
  return { absPath, modulePath };
}

function makeWarning(
  project: Project,
  filePath: string,
  node: Node,
  message: string,
  fix?: string,
): Problem {
  const loc = node.loc?.start;
  return {
    severity: "warning",
    code: "ui-hmr",
    file: problemFile(project, filePath),
    ...(loc !== undefined && { line: loc.line, column: loc.column + 1 }),
    message,
    ...(fix !== undefined && { fix }),
  };
}

function sliceAndConsumeEdits(code: string, start: number, end: number, edits: TextEdit[]): string {
  const inner: TextEdit[] = [];
  for (let i = edits.length - 1; i >= 0; i--) {
    const edit = edits[i]!;
    if (edit.start >= start && edit.end <= end) {
      inner.push({ start: edit.start - start, end: edit.end - start, text: edit.text });
      edits.splice(i, 1);
    }
  }
  return applyTextEdits(code.slice(start, end), inner);
}

function formatReceiver(expr: ExpressionNode, text: string): string {
  if (
    expr.type === "Identifier" ||
    expr.type === "MemberExpression" ||
    expr.type === "CallExpression" ||
    expr.type === "OptionalCallExpression" ||
    expr.type === "OptionalMemberExpression" ||
    expr.type === "ParenthesizedExpression" ||
    expr.type === "TSNonNullExpression"
  ) {
    return text;
  }
  return `(${text})`;
}

function buildProdMountCall(
  code: string,
  args: readonly Node[],
  edits: TextEdit[],
): { readonly replacement: string; readonly ok: boolean } {
  if (args.length < 3) return { replacement: "", ok: false };
  for (let i = 0; i < Math.min(args.length, 5); i++) {
    if (args[i]!.type === "SpreadElement") return { replacement: "", ok: false };
  }
  const uiExpr = args[0] as ExpressionNode;
  const idExpr = args[1] as ExpressionNode;
  const viewExpr = args[2] as ExpressionNode;
  const uiText = sliceAndConsumeEdits(code, uiExpr.start!, uiExpr.end!, edits);
  const simpleId = isSimpleIdExpr(idExpr);
  const idText = simpleId ? "" : sliceAndConsumeEdits(code, idExpr.start!, idExpr.end!, edits);
  const viewText = sliceAndConsumeEdits(code, viewExpr.start!, viewExpr.end!, edits);
  const unwrappedView = unwrapTsExpression(viewExpr);
  const simpleView =
    unwrappedView.type === "Identifier" ||
    unwrappedView.type === "ArrowFunctionExpression" ||
    unwrappedView.type === "FunctionExpression";
  const receiverUi = formatReceiver(uiExpr, uiText);

  if (args.length === 3) {
    if (simpleId && simpleView) {
      return { replacement: `${receiverUi}.mount(${viewText})`, ok: true };
    }
    if (simpleId) {
      return {
        replacement: `((__u, __v) => __u.mount(() => __v()))(${uiText}, ${viewText})`,
        ok: true,
      };
    }
    const callBody = simpleView ? `__u.mount(__v)` : `__u.mount(() => __v())`;
    return {
      replacement: `((__u, _id, __v) => ${callBody})(${uiText}, ${idText}, ${viewText})`,
      ok: true,
    };
  }

  const arg4 = args[3] as ExpressionNode;
  const arg4Undefined = isUndefinedExpr(arg4);
  const arg4Text = arg4Undefined ? "" : sliceAndConsumeEdits(code, arg4.start!, arg4.end!, edits);

  if (args.length === 4) {
    if (arg4Undefined) {
      if (simpleId && simpleView) {
        return { replacement: `${receiverUi}.mount(${viewText})`, ok: true };
      }
      if (simpleId) {
        return {
          replacement: `((__u, __v) => __u.mount(() => __v()))(${uiText}, ${viewText})`,
          ok: true,
        };
      }
      const callBody = simpleView ? `__u.mount(__v)` : `__u.mount(() => __v())`;
      return {
        replacement: `((__u, _id, __v) => ${callBody})(${uiText}, ${idText}, ${viewText})`,
        ok: true,
      };
    }
    const unwrappedArg4 = unwrapTsExpression(arg4);
    if (unwrappedArg4.type === "ObjectExpression") {
      const shape = isSimplePropsObject(unwrappedArg4);
      if (shape === "props-only") {
        // Bind props eagerly in left-to-right order so reactive watches inside ui.mount never track props setup.
        return simpleId
          ? {
              replacement: `((__u, __v, __p) => __u.mount(() => __v(__p)))(${uiText}, ${viewText}, ${arg4Text})`,
              ok: true,
            }
          : {
              replacement: `((__u, _id, __v, __p) => __u.mount(() => __v(__p)))(${uiText}, ${idText}, ${viewText}, ${arg4Text})`,
              ok: true,
            };
      }
      if (
        shape === "safe-area-only" &&
        (unwrappedView.type === "ArrowFunctionExpression" ||
          unwrappedView.type === "FunctionExpression") &&
        unwrappedView.params.length === 0
      ) {
        return simpleId
          ? {
              replacement: `${receiverUi}.mount(${viewText}, ${arg4Text})`,
              ok: true,
            }
          : {
              replacement: `((__u, _id, __v, __o) => __u.mount(__v, __o))(${uiText}, ${idText}, ${viewText}, ${arg4Text})`,
              ok: true,
            };
      }
    }
    const guardParams = simpleId ? "__u, __v, __a" : "__u, _id, __v, __a";
    const guardArgs = simpleId
      ? `${uiText}, ${viewText}, ${arg4Text}`
      : `${uiText}, ${idText}, ${viewText}, ${arg4Text}`;
    return {
      replacement: `((${guardParams}) => typeof __a === "object" && __a !== null && !Array.isArray(__a) && Object.keys(__a).length > 0 && Object.keys(__a).every((__k) => __k === "safeArea") && (typeof __a.safeArea === "boolean" || __a.safeArea === undefined) && __v.length === 0 ? __u.mount(__v, __a) : __u.mount(() => __v(__a)))(${guardArgs})`,
      ok: true,
    };
  }

  const arg5 = args[4] as ExpressionNode;
  const arg5Text = sliceAndConsumeEdits(code, arg5.start!, arg5.end!, edits);
  if (arg4Undefined) {
    if (simpleId && simpleView) {
      return { replacement: `${receiverUi}.mount(${viewText}, ${arg5Text})`, ok: true };
    }
    return simpleId
      ? {
          replacement: `((__u, __v, __o) => __u.mount(() => __v(), __o))(${uiText}, ${viewText}, ${arg5Text})`,
          ok: true,
        }
      : {
          replacement: `((__u, _id, __v, __o) => __u.mount(() => __v(), __o))(${uiText}, ${idText}, ${viewText}, ${arg5Text})`,
          ok: true,
        };
  }
  return simpleId
    ? {
        replacement: `((__u, __v, __p, __o) => __u.mount(() => __v(__p), __o))(${uiText}, ${viewText}, ${arg4Text}, ${arg5Text})`,
        ok: true,
      }
    : {
        replacement: `((__u, _id, __v, __p, __o) => __u.mount(() => __v(__p), __o))(${uiText}, ${idText}, ${viewText}, ${arg4Text}, ${arg5Text})`,
        ok: true,
      };
}

function applyTextEdits(code: string, edits: readonly TextEdit[]): string {
  if (edits.length === 0) return code;
  const sorted = [...edits].sort((a, b) => b.start - a.start || b.end - a.end);
  let out = code;
  let lastStart = Infinity;
  for (const edit of sorted) {
    if (edit.end > lastStart) {
      throw new Error(`[build] overlapping UI hot-mount AST edits at ${edit.start}..${edit.end}`);
    }
    out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
    lastStart = edit.start;
  }
  return out;
}

function findInsertionOffset(code: string, program: ProgramNode): number {
  if (program.directives.length > 0) {
    return program.directives[program.directives.length - 1]!.end!;
  }
  if (code.startsWith("#!")) {
    const nl = code.indexOf("\n");
    return nl === -1 ? code.length : nl + 1;
  }
  return 0;
}

function addImportDeletionEdits(
  code: string,
  decl: ImportDeclarationNode,
  unusedSpecifiers: ReadonlySet<Node>,
  edits: TextEdit[],
): void {
  const remaining = decl.specifiers.filter((spec: Node) => !unusedSpecifiers.has(spec));
  if (remaining.length === 0) {
    let end = decl.end!;
    if (code[end] === "\r" && code[end + 1] === "\n") end += 2;
    else if (code[end] === "\n") end += 1;
    edits.push({ start: decl.start!, end, text: "" });
    return;
  }
  const named = decl.specifiers.filter(
    (s: Node): s is ImportSpecifierNode => s.type === "ImportSpecifier",
  );
  const removedNamedIndices = new Set<number>();
  for (let i = 0; i < named.length; i++) {
    if (unusedSpecifiers.has(named[i]!)) removedNamedIndices.add(i);
  }
  if (removedNamedIndices.size === 0) return;

  const keptNamed = named.filter(
    (_: ImportSpecifierNode, i: number) => !removedNamedIndices.has(i),
  );
  const firstNamed = named[0]!;
  const lastNamed = named[named.length - 1]!;
  const openBrace = code.lastIndexOf("{", firstNamed.start!);
  const closeBrace = code.indexOf("}", lastNamed.end!);
  if (keptNamed.length === 0) {
    // Only default specifier remains: `import Def, { removed } from "..."` -> `import Def from "..."`
    const first = decl.specifiers[0]!;
    if (first.type === "ImportDefaultSpecifier" && closeBrace !== -1) {
      edits.push({ start: first.end!, end: closeBrace + 1, text: "" });
    }
    return;
  }

  if (openBrace !== -1 && closeBrace !== -1) {
    const keptText = keptNamed.map((s) => code.slice(s.start!, s.end!)).join(", ");
    edits.push({ start: openBrace, end: closeBrace + 1, text: `{ ${keptText} }` });
  }
}

/**
 * Transforms `mountHot`, ordinary `ui.mount(...)` (dev automatic TSX Fast Refresh), and `signal`/`hotSignal`:
 * - `dev`: derives `{ modulePath, exportName }` for `mountHot` AND ordinary `ui.mount(View)` / `ui.mount(() => <View ... />)` / `ui.mount(() => View(...))`, and preserves `.tsx` module/component `signal(...)` state.
 * - `production`: lowers `mountHot` to `ui.mount`, replaces `hotSignal` with `signal`, leaves ordinary `ui.mount`/`signal` untouched, and removes unused `@takten/ui/hmr` imports.
 */
export function transformUiHotMountSource(
  options: UiHotMountTransformOptions,
): UiHotMountTransformResult {
  const { project, filePath, code, mode, platform, inMemoryFiles } = options;
  const isTsx = TSX_FILE_RE.test(filePath);
  const mayAutoDev =
    mode === "dev" &&
    (code.includes(".mount(") || code.includes(".system(") || (isTsx && code.includes("signal")));
  if (
    !SOURCE_FILE_RE.test(filePath) ||
    (!code.includes("mountHot") &&
      !mayAutoDev &&
      !(mode === "production" && (code.includes("hotSignal") || code.includes("hotModuleSignal"))))
  ) {
    return { code, changed: false, warnings: [], resolvedTargets: [], resolvedSystemTargets: [] };
  }

  const ast = parse(code, {
    sourceType: "module",
    plugins: parserPluginsFor(filePath),
  });

  const localExports = collectModuleLocalExports(ast.program);
  const warnings: Problem[] = [];
  const resolvedTargets: UiHotMountTargetRef[] = [];
  const resolvedSystemTargets: UiHotMountTargetRef[] = [];
  const edits: TextEdit[] = [];

  type TrackedKind = "mountHot" | "hotSignal" | "signal";
  interface TrackedImportBinding {
    readonly kind: TrackedKind;
    readonly decl: ImportDeclarationNode;
    readonly specifier: ImportSpecifierNode;
  }
  interface TrackedNamespaceBinding {
    readonly source: typeof UI_ENTRY_SOURCE | typeof UI_HMR_SOURCE | typeof SIGNALS_SOURCE;
    readonly decl: ImportDeclarationNode;
    readonly specifier: ImportNamespaceSpecifierNode;
  }

  const namedBindings = new Map<unknown, TrackedImportBinding>();
  const namespaceBindings = new Map<unknown, TrackedNamespaceBinding>();
  const usedImportRefs = new Set<Node>();
  const recordRef = (node: Node): void => {
    usedImportRefs.add(node);
  };

  let prodSignalLocalName: string | undefined;
  let needProdSignalImport = false;
  let devAutoMountLocalName: string | undefined;
  let needDevAutoMountImport = false;
  let devHotSignalLocalName: string | undefined;
  let needDevHotSignalImport = false;
  let devHotModuleSignalLocalName: string | undefined;
  let needDevHotModuleSignalImport = false;
  let devViewParamBase = "__takten_v";
  let moduleSignalSeq = 0;

  const realRoot = safeRealpath(project.root);
  const realFile = safeRealpath(filePath);
  const currentModulePath = isInsideDir(realFile, realRoot)
    ? relative(realRoot, realFile).replaceAll("\\", "/")
    : undefined;

  const uiViewFileCache = new Map<string, boolean>();
  const isUiViewTarget = (absPath: string): boolean => {
    if (TSX_FILE_RE.test(absPath)) return true;
    const cached = uiViewFileCache.get(absPath);
    if (cached !== undefined) return cached;
    let ok = false;
    try {
      const known = inMemoryFiles?.[absPath];
      const text =
        known !== undefined
          ? typeof known === "string"
            ? known
            : new TextDecoder().decode(known)
          : existsSync(absPath)
            ? readFileSync(absPath, "utf8")
            : "";
      ok = text.includes("@takten/ui");
    } catch {
      ok = false;
    }
    uiViewFileCache.set(absPath, ok);
    return ok;
  };

  const resolveExportTarget = (
    targetExpr: ExpressionNode,
    scope: NodePath["scope"],
  ): {
    readonly resolved?: {
      readonly absPath: string;
      readonly modulePath: string;
      readonly exportName: string;
    };
    readonly diagnosticReason?: string;
  } => {
    if (targetExpr.type === "Identifier") {
      const binding = scope.getBinding(targetExpr.name);
      if (!binding) {
        return { diagnosticReason: `identifier "${targetExpr.name}" is not bound in module scope` };
      }
      if (binding.path.isImportSpecifier()) {
        const decl = binding.path.parentPath?.node;
        if (decl?.type === "ImportDeclaration" && decl.importKind !== "type") {
          const spec = binding.path.node;
          const exportName =
            spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
          const resolved = resolveSpecifierInProject(
            project,
            filePath,
            decl.source.value,
            platform,
            inMemoryFiles,
          );
          return resolved
            ? { resolved: { ...resolved, exportName } }
            : {
                diagnosticReason: `import "${decl.source.value}" does not resolve to a project source module`,
              };
        }
      } else if (binding.path.isImportDefaultSpecifier()) {
        const decl = binding.path.parentPath?.node;
        if (decl?.type === "ImportDeclaration" && decl.importKind !== "type") {
          const resolved = resolveSpecifierInProject(
            project,
            filePath,
            decl.source.value,
            platform,
            inMemoryFiles,
          );
          return resolved
            ? { resolved: { ...resolved, exportName: "default" } }
            : {
                diagnosticReason: `default import "${decl.source.value}" does not resolve to a project source module`,
              };
        }
      } else if (binding.scope.path.isProgram()) {
        const exportedName = localExports.get(targetExpr.name);
        if (exportedName && currentModulePath) {
          return {
            resolved: {
              absPath: realFile,
              modulePath: currentModulePath,
              exportName: exportedName,
            },
          };
        }
        return {
          diagnosticReason: `local binding "${targetExpr.name}" is not exported from this module`,
        };
      } else {
        return {
          diagnosticReason: `local variable "${targetExpr.name}" is scoped inside a block/function rather than exported at module level`,
        };
      }
    } else if (
      targetExpr.type === "MemberExpression" &&
      !targetExpr.computed &&
      targetExpr.object.type === "Identifier" &&
      targetExpr.property.type === "Identifier"
    ) {
      const nsBinding = scope.getBinding(targetExpr.object.name);
      if (nsBinding?.path.isImportNamespaceSpecifier()) {
        const decl = nsBinding.path.parentPath?.node;
        if (decl?.type === "ImportDeclaration" && decl.importKind !== "type") {
          const resolved = resolveSpecifierInProject(
            project,
            filePath,
            decl.source.value,
            platform,
            inMemoryFiles,
          );
          return resolved
            ? { resolved: { ...resolved, exportName: targetExpr.property.name } }
            : {
                diagnosticReason: `namespace import "${decl.source.value}" does not resolve to a project source module`,
              };
        }
      } else {
        return {
          diagnosticReason: `member expression "${code.slice(targetExpr.start!, targetExpr.end!)}" is not a static module namespace export`,
        };
      }
    }
    return {
      diagnosticReason: `dynamic expression "${code.slice(targetExpr.start!, targetExpr.end!)}" cannot be mapped to a static module export`,
    };
  };

  const resolveJsxTagTarget = (
    jsxName: Extract<Node, { type: "JSXIdentifier" | "JSXMemberExpression" | "JSXNamespacedName" }>,
    scope: NodePath["scope"],
  ):
    | { readonly absPath: string; readonly modulePath: string; readonly exportName: string }
    | undefined => {
    if (jsxName.type === "JSXIdentifier") {
      if (!/^[A-Z_$]/.test(jsxName.name)) return undefined;
      const binding = scope.getBinding(jsxName.name);
      if (!binding) return undefined;
      if (binding.path.isImportSpecifier()) {
        const decl = binding.path.parentPath?.node;
        if (decl?.type !== "ImportDeclaration" || decl.importKind === "type") return undefined;
        const spec = binding.path.node;
        const exportName =
          spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
        const resolved = resolveSpecifierInProject(
          project,
          filePath,
          decl.source.value,
          platform,
          inMemoryFiles,
        );
        return resolved ? { ...resolved, exportName } : undefined;
      }
      if (binding.path.isImportDefaultSpecifier()) {
        const decl = binding.path.parentPath?.node;
        if (decl?.type !== "ImportDeclaration" || decl.importKind === "type") return undefined;
        const resolved = resolveSpecifierInProject(
          project,
          filePath,
          decl.source.value,
          platform,
          inMemoryFiles,
        );
        return resolved ? { ...resolved, exportName: "default" } : undefined;
      }
      if (binding.scope.path.isProgram()) {
        const exportedName = localExports.get(jsxName.name);
        if (exportedName && currentModulePath) {
          return { absPath: realFile, modulePath: currentModulePath, exportName: exportedName };
        }
      }
      return undefined;
    }
    if (
      jsxName.type === "JSXMemberExpression" &&
      jsxName.object.type === "JSXIdentifier" &&
      jsxName.property.type === "JSXIdentifier"
    ) {
      const nsBinding = scope.getBinding(jsxName.object.name);
      if (!nsBinding?.path.isImportNamespaceSpecifier()) return undefined;
      const decl = nsBinding.path.parentPath?.node;
      if (decl?.type !== "ImportDeclaration" || decl.importKind === "type") return undefined;
      const resolved = resolveSpecifierInProject(
        project,
        filePath,
        decl.source.value,
        platform,
        inMemoryFiles,
      );
      return resolved ? { ...resolved, exportName: jsxName.property.name } : undefined;
    }
    return undefined;
  };

  traverse(ast, {
    Program(programPath) {
      for (const stmtPath of programPath.get("body")) {
        if (!stmtPath.isImportDeclaration()) continue;
        const decl = stmtPath.node;
        if (decl.importKind === "type") continue;
        const source = decl.source.value;
        if (
          source !== UI_ENTRY_SOURCE &&
          source !== UI_HMR_SOURCE &&
          !(mode === "dev" && isTsx && source === SIGNALS_SOURCE)
        ) {
          continue;
        }

        for (const spec of decl.specifiers) {
          if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
            const imported =
              spec.imported.type === "Identifier" ? spec.imported.name : spec.imported.value;
            if (
              imported === "mountHot" &&
              (source === UI_ENTRY_SOURCE || source === UI_HMR_SOURCE)
            ) {
              const binding = programPath.scope.getBinding(spec.local.name);
              if (binding) namedBindings.set(binding, { kind: "mountHot", decl, specifier: spec });
            } else if (imported === "hotSignal" && source === UI_HMR_SOURCE) {
              const binding = programPath.scope.getBinding(spec.local.name);
              if (binding) namedBindings.set(binding, { kind: "hotSignal", decl, specifier: spec });
            } else if (
              imported === "signal" &&
              mode === "dev" &&
              isTsx &&
              (source === UI_ENTRY_SOURCE || source === SIGNALS_SOURCE)
            ) {
              const binding = programPath.scope.getBinding(spec.local.name);
              if (binding) namedBindings.set(binding, { kind: "signal", decl, specifier: spec });
            }
          } else if (spec.type === "ImportNamespaceSpecifier") {
            const binding = programPath.scope.getBinding(spec.local.name);
            if (binding) namespaceBindings.set(binding, { source, decl, specifier: spec });
          }
        }
      }

      if (namedBindings.size === 0 && namespaceBindings.size === 0 && !mayAutoDev) {
        programPath.stop();
        return;
      }

      const freshName = (base: string): string => {
        let candidate = base;
        while (programPath.scope.hasBinding(candidate)) {
          candidate = `_${candidate}`;
        }
        return candidate;
      };

      if (mode === "production") {
        prodSignalLocalName = freshName("__takten_signal");
      } else {
        devAutoMountLocalName = freshName("__takten_mountAutoHot");
        devHotSignalLocalName = freshName("__takten_hotSignal");
        devHotModuleSignalLocalName = freshName("__takten_hotModuleSignal");
        devViewParamBase = freshName("__takten_v");
      }
    },

    CallExpression: {
      exit(callPath: NodePath<CallExpressionNode>) {
        const callee = callPath.node.callee;
        let kind: TrackedKind | undefined;
        let calleeRefNode: Node | undefined;

        if (callee.type === "Identifier") {
          const binding = callPath.scope.getBinding(callee.name);
          const tracked = binding ? namedBindings.get(binding) : undefined;
          if (tracked) {
            kind = tracked.kind;
            calleeRefNode = callee;
          }
        } else if (
          callee.type === "MemberExpression" &&
          !callee.computed &&
          callee.object.type === "Identifier" &&
          callee.property.type === "Identifier"
        ) {
          const binding = callPath.scope.getBinding(callee.object.name);
          const trackedNs = binding ? namespaceBindings.get(binding) : undefined;
          if (trackedNs) {
            if (
              callee.property.name === "mountHot" &&
              (trackedNs.source === UI_ENTRY_SOURCE || trackedNs.source === UI_HMR_SOURCE)
            ) {
              kind = "mountHot";
              calleeRefNode = callee.object;
            } else if (callee.property.name === "hotSignal" && trackedNs.source === UI_HMR_SOURCE) {
              kind = "hotSignal";
              calleeRefNode = callee.object;
            } else if (
              callee.property.name === "signal" &&
              mode === "dev" &&
              isTsx &&
              (trackedNs.source === UI_ENTRY_SOURCE || trackedNs.source === SIGNALS_SOURCE)
            ) {
              kind = "signal";
              calleeRefNode = callee.object;
            }
          }
        }

        const args = callPath.node.arguments;

        if (!kind) {
          // Dev system factory metadata for direct `b.system(phase, name, importedFn)` registrations.
          if (
            mode === "dev" &&
            callee.type === "MemberExpression" &&
            !callee.computed &&
            callee.object.type !== "Super" &&
            callee.property.type === "Identifier" &&
            callee.property.name === "system" &&
            args.length === 3 &&
            !args.some((a: Node) => a.type === "SpreadElement")
          ) {
            const factoryExpr = unwrapTsExpression(args[2] as ExpressionNode);
            if (factoryExpr.type === "Identifier" || factoryExpr.type === "MemberExpression") {
              const check = resolveExportTarget(factoryExpr, callPath.scope);
              if (check.resolved && !TSX_FILE_RE.test(check.resolved.absPath)) {
                resolvedSystemTargets.push({
                  id:
                    unwrapTsExpression(args[1] as ExpressionNode).type === "StringLiteral"
                      ? (unwrapTsExpression(args[1] as ExpressionNode) as { value: string }).value
                      : undefined,
                  absPath: check.resolved.absPath,
                  modulePath: check.resolved.modulePath,
                  exportName: check.resolved.exportName,
                });
                const metaLiteral = JSON.stringify({
                  modulePath: check.resolved.modulePath,
                  exportName: check.resolved.exportName,
                });
                const lastArg = args[2]!;
                const tail = code.slice(lastArg.end!, callPath.node.end! - 1);
                const newlineCount = (tail.match(/\n/g) ?? []).length;
                edits.push({
                  start: lastArg.end!,
                  end: callPath.node.end! - 1,
                  text: `, ${metaLiteral}${"\n".repeat(newlineCount)}`,
                });
              }
            }
            return;
          }

          // Dev automatic TSX Fast Refresh for ordinary `ui.mount(...)` calls.
          if (
            mode !== "dev" ||
            callee.type !== "MemberExpression" ||
            callee.computed ||
            callee.object.type === "Super" ||
            callee.property.type !== "Identifier" ||
            callee.property.name !== "mount" ||
            (args.length !== 1 && args.length !== 2) ||
            args.some((a: Node) => a.type === "SpreadElement")
          ) {
            return;
          }

          const arg0 = args[0] as ExpressionNode;
          const unwrappedArg0 = unwrapTsExpression(arg0);
          let resolvedMeta:
            | { readonly absPath: string; readonly modulePath: string; readonly exportName: string }
            | undefined;
          let initialViewText: string | undefined;
          let hasRenderWrapper = false;

          if (unwrappedArg0.type === "Identifier" || unwrappedArg0.type === "MemberExpression") {
            const check = resolveExportTarget(unwrappedArg0, callPath.scope);
            if (check.resolved && isUiViewTarget(check.resolved.absPath)) {
              resolvedMeta = check.resolved;
              initialViewText = sliceAndConsumeEdits(
                code,
                unwrappedArg0.start!,
                unwrappedArg0.end!,
                edits,
              );
            }
          } else if (
            (unwrappedArg0.type === "ArrowFunctionExpression" ||
              unwrappedArg0.type === "FunctionExpression") &&
            unwrappedArg0.params.length === 0 &&
            !unwrappedArg0.async &&
            !unwrappedArg0.generator
          ) {
            const fnPath = callPath.get("arguments.0") as NodePath;
            const fnScope = fnPath.scope ?? callPath.scope;
            let bodyExpr: ExpressionNode | undefined;
            if (unwrappedArg0.body.type !== "BlockStatement") {
              bodyExpr = unwrapTsExpression(unwrappedArg0.body as ExpressionNode);
            } else {
              const stmts = unwrappedArg0.body.body;
              const returnStmts = stmts.filter((s) => s.type === "ReturnStatement");
              const lastStmt = stmts[stmts.length - 1];
              if (
                returnStmts.length === 1 &&
                lastStmt?.type === "ReturnStatement" &&
                lastStmt.argument
              ) {
                bodyExpr = unwrapTsExpression(lastStmt.argument as ExpressionNode);
              }
            }

            if (bodyExpr?.type === "JSXElement") {
              const opening = bodyExpr.openingElement;
              const candidate = resolveJsxTagTarget(opening.name, fnScope);
              if (candidate) {
                resolvedMeta = candidate;
                hasRenderWrapper = true;
                initialViewText = code.slice(opening.name.start!, opening.name.end!);
                let paramName = devViewParamBase;
                while (fnScope.hasBinding(paramName)) {
                  paramName = `_${paramName}`;
                }
                const headerEnd =
                  unwrappedArg0.type === "ArrowFunctionExpression"
                    ? code.indexOf("=>", unwrappedArg0.start!)
                    : unwrappedArg0.body.start!;
                const returnTypeStart = unwrappedArg0.returnType?.start;
                const searchLimit =
                  returnTypeStart !== undefined &&
                  returnTypeStart !== null &&
                  returnTypeStart < headerEnd
                    ? returnTypeStart
                    : headerEnd;
                const closeParen = code.lastIndexOf(")", searchLimit);
                if (closeParen !== -1 && closeParen > unwrappedArg0.start!) {
                  edits.push({ start: closeParen, end: closeParen, text: paramName });
                  edits.push({
                    start: opening.name.start!,
                    end: opening.name.end!,
                    text: paramName,
                  });
                  if (bodyExpr.closingElement) {
                    edits.push({
                      start: bodyExpr.closingElement.name.start!,
                      end: bodyExpr.closingElement.name.end!,
                      text: paramName,
                    });
                  }
                } else {
                  resolvedMeta = undefined;
                }
              }
            } else if (
              bodyExpr?.type === "CallExpression" &&
              (bodyExpr.callee.type === "Identifier" || bodyExpr.callee.type === "MemberExpression")
            ) {
              const check = resolveExportTarget(bodyExpr.callee as ExpressionNode, fnScope);
              if (check.resolved && isUiViewTarget(check.resolved.absPath)) {
                resolvedMeta = check.resolved;
                hasRenderWrapper = true;
                initialViewText = code.slice(bodyExpr.callee.start!, bodyExpr.callee.end!);
                let paramName = devViewParamBase;
                while (fnScope.hasBinding(paramName)) {
                  paramName = `_${paramName}`;
                }
                const headerEnd =
                  unwrappedArg0.type === "ArrowFunctionExpression"
                    ? code.indexOf("=>", unwrappedArg0.start!)
                    : unwrappedArg0.body.start!;
                const returnTypeStart = unwrappedArg0.returnType?.start;
                const searchLimit =
                  returnTypeStart !== undefined &&
                  returnTypeStart !== null &&
                  returnTypeStart < headerEnd
                    ? returnTypeStart
                    : headerEnd;
                const closeParen = code.lastIndexOf(")", searchLimit);
                if (closeParen !== -1 && closeParen > unwrappedArg0.start!) {
                  edits.push({ start: closeParen, end: closeParen, text: paramName });
                  edits.push({
                    start: bodyExpr.callee.start!,
                    end: bodyExpr.callee.end!,
                    text: paramName,
                  });
                } else {
                  resolvedMeta = undefined;
                }
              }
            }
          }

          if (!resolvedMeta || initialViewText === undefined) return;
          const typedCall = callPath.node as {
            readonly typeArguments?: Node | null;
            readonly typeParameters?: Node | null;
          };
          const afterCallee = (typedCall.typeArguments ?? typedCall.typeParameters ?? callee).end!;
          const openParen = skipWsAndComments(code, afterCallee, arg0.start!);
          if (openParen >= arg0.start! || code[openParen] !== "(") return;

          needDevAutoMountImport = true;
          resolvedTargets.push({
            id: undefined,
            absPath: resolvedMeta.absPath,
            modulePath: resolvedMeta.modulePath,
            exportName: resolvedMeta.exportName,
          });

          const uiText = sliceAndConsumeEdits(
            code,
            callee.object.start!,
            callee.object.end!,
            edits,
          );
          const calleeGapNewlines = "\n".repeat(
            (code.slice(callee.object.end!, openParen + 1).match(/\n/g) ?? []).length,
          );
          edits.push({
            start: callPath.node.start!,
            end: openParen + 1,
            text: `${devAutoMountLocalName!}(${uiText}, ${initialViewText}, ${calleeGapNewlines}`,
          });

          if (!hasRenderWrapper) {
            const arg0Newlines = "\n".repeat(
              (code.slice(arg0.start!, arg0.end!).match(/\n/g) ?? []).length,
            );
            edits.push({
              start: arg0.start!,
              end: arg0.end!,
              text: `undefined${arg0Newlines}`,
            });
          }

          const metaLiteral = JSON.stringify({
            modulePath: resolvedMeta.modulePath,
            exportName: resolvedMeta.exportName,
          });
          const lastArg = args[args.length - 1]!;
          const insert = findLastArgInsertion(code, lastArg.end!, callPath.node.end! - 1);
          const optsPrefix = args.length === 1 ? ", undefined, " : ", ";
          edits.push({
            start: insert.pos,
            end: insert.end,
            text: `${optsPrefix}${metaLiteral}`,
          });
          return;
        }

        if (kind === "signal") {
          if (mode !== "dev" || !isTsx) return;
          if (args.length < 1 || args.length > 2 || args.some((a) => a.type === "SpreadElement")) {
            return;
          }
          if (callPath.scope.path.isProgram()) {
            const parentNode = callPath.parentPath?.node;
            const varName =
              parentNode?.type === "VariableDeclarator" && parentNode.id.type === "Identifier"
                ? parentNode.id.name
                : undefined;
            const modKey = `${currentModulePath ?? filePath}:${varName ? `var:${varName}` : `slot:${moduleSignalSeq++}`}`;
            needDevHotModuleSignalImport = true;
            edits.push({
              start: callee.start!,
              end: callee.end!,
              text: devHotModuleSignalLocalName!,
            });
            edits.push({
              start: args[0]!.start!,
              end: args[0]!.start!,
              text: `${JSON.stringify(modKey)}, `,
            });
            return;
          }
          const fnParent = callPath.getFunctionParent();
          if (fnParent && fnParent.scope.parent?.path.isProgram()) {
            needDevHotSignalImport = true;
            edits.push({
              start: callee.start!,
              end: callee.end!,
              text: devHotSignalLocalName!,
            });
          }
          return;
        }

        if (kind === "hotSignal") {
          if (mode !== "production") return;
          needProdSignalImport = true;
          if (calleeRefNode) recordRef(calleeRefNode);
          edits.push({
            start: callee.start!,
            end: callee.end!,
            text: prodSignalLocalName!,
          });
          return;
        }

        if (mode === "production") {
          const built = buildProdMountCall(code, args, edits);
          if (!built.ok) return;
          if (calleeRefNode) recordRef(calleeRefNode);
          edits.push({
            start: callPath.node.start!,
            end: callPath.node.end!,
            text: built.replacement,
          });
          return;
        }

        // Dev mode: derive `{ modulePath, exportName }` metadata automatically for `mountHot`.
        if (args.length < 3 || args.some((a: Node) => a.type === "SpreadElement")) {
          warnings.push(
            makeWarning(
              project,
              filePath,
              callPath.node,
              "[ui/hmr] mountHot call uses spread arguments or fewer than 3 arguments; automatic hot-swap metadata could not be derived.",
              "Pass static arguments mountHot(ui, id, View, props?) with an imported or exported View identifier.",
            ),
          );
          return;
        }

        const idArg = unwrapTsExpression(args[1] as ExpressionNode);
        const idLiteral = idArg.type === "StringLiteral" ? idArg.value : undefined;
        const viewExpr = unwrapTsExpression(args[2] as ExpressionNode);

        const { resolved: resolvedMeta, diagnosticReason } = resolveExportTarget(
          viewExpr,
          callPath.scope,
        );

        if (!resolvedMeta) {
          warnings.push(
            makeWarning(
              project,
              filePath,
              viewExpr,
              `[ui/hmr] mountHot cannot derive module metadata because ${diagnosticReason}; hot-swaps for this mount will fall back to full reload.`,
              "Export the view function and pass the imported or exported View identifier directly: mountHot(ui, id, View, props?).",
            ),
          );
          return;
        }

        resolvedTargets.push({
          id: idLiteral,
          absPath: resolvedMeta.absPath,
          modulePath: resolvedMeta.modulePath,
          exportName: resolvedMeta.exportName,
        });

        const metaLiteral = JSON.stringify({
          modulePath: resolvedMeta.modulePath,
          exportName: resolvedMeta.exportName,
        });
        const lastArg = args[args.length - 1]!;
        const padding =
          args.length === 3
            ? ", undefined, undefined, "
            : args.length === 4
              ? ", undefined, "
              : ", ";
        const tail = code.slice(lastArg.end!, callPath.node.end! - 1);
        const newlineCount = (tail.match(/\n/g) ?? []).length;
        edits.push({
          start: lastArg.end!,
          end: callPath.node.end! - 1,
          text: `${padding}${metaLiteral}${"\n".repeat(newlineCount)}`,
        });
      },
    },
  });

  if (mode === "dev") {
    const devSpecifiers: string[] = [];
    if (needDevAutoMountImport && devAutoMountLocalName) {
      devSpecifiers.push(`mountAutoHot as ${devAutoMountLocalName}`);
    }
    if (needDevHotSignalImport && devHotSignalLocalName) {
      devSpecifiers.push(`hotSignal as ${devHotSignalLocalName}`);
    }
    if (needDevHotModuleSignalImport && devHotModuleSignalLocalName) {
      devSpecifiers.push(`hotModuleSignal as ${devHotModuleSignalLocalName}`);
    }
    if (devSpecifiers.length > 0) {
      const insertAt = ast.program.body[0]?.start ?? findInsertionOffset(code, ast.program);
      const importStmt = `import { ${devSpecifiers.join(", ")} } from "${UI_HMR_SOURCE}"; `;
      edits.push({ start: insertAt, end: insertAt, text: importStmt });
    }
  } else if (mode === "production" && edits.length > 0) {
    const unusedByDecl = new Map<ImportDeclarationNode, Set<Node>>();
    const checkUnused = (
      binding: { readonly referencePaths: readonly NodePath[] },
      decl: ImportDeclarationNode,
      spec: Node,
    ): void => {
      const refs = binding.referencePaths;
      if (refs.every((ref) => usedImportRefs.has(ref.node))) {
        let set = unusedByDecl.get(decl);
        if (!set) {
          set = new Set();
          unusedByDecl.set(decl, set);
        }
        set.add(spec);
      }
    };

    for (const [binding, info] of namedBindings) {
      checkUnused(
        binding as { readonly referencePaths: readonly NodePath[] },
        info.decl,
        info.specifier,
      );
    }
    for (const [binding, info] of namespaceBindings) {
      checkUnused(
        binding as { readonly referencePaths: readonly NodePath[] },
        info.decl,
        info.specifier,
      );
    }
    for (const [decl, unused] of unusedByDecl) {
      addImportDeletionEdits(code, decl, unused, edits);
    }
    if (needProdSignalImport && prodSignalLocalName) {
      const insertAt = findInsertionOffset(code, ast.program);
      const importLine = `import { signal as ${prodSignalLocalName} } from "${UI_ENTRY_SOURCE}";\n`;
      const prefix = insertAt > 0 && code[insertAt - 1] !== "\n" ? "\n" : "";
      edits.push({ start: insertAt, end: insertAt, text: `${prefix}${importLine}` });
    }
  }

  if (edits.length === 0) {
    return { code, changed: false, warnings, resolvedTargets, resolvedSystemTargets };
  }

  return {
    code: applyTextEdits(code, edits),
    changed: true,
    warnings,
    resolvedTargets,
    resolvedSystemTargets,
  };
}

/**
 * Inspects a source file for `mountHot` calls and returns all statically resolved target modules.
 * Used by dev HMR planning to identify UI root boundaries mounted from helper/plugin modules.
 */
export function inspectUiHotMountTargets(
  project: Project,
  filePath: string,
  code: string,
  platform?: string,
): readonly UiHotMountTargetRef[] {
  return transformUiHotMountSource({
    project,
    filePath,
    code,
    mode: "dev",
    ...(platform !== undefined && { platform }),
  }).resolvedTargets;
}

/**
 * Inspects a source file for `b.system(phase, name, importedFn)` calls and returns all statically
 * resolved system factory targets for dev system HMR planning.
 */
export function inspectSystemHotTargets(
  project: Project,
  filePath: string,
  code: string,
  platform?: string,
): readonly UiHotMountTargetRef[] {
  return (
    transformUiHotMountSource({
      project,
      filePath,
      code,
      mode: "dev",
      ...(platform !== undefined && { platform }),
    }).resolvedSystemTargets ?? []
  );
}

export interface UiHotMountPluginOptions {
  readonly project: Project;
  readonly mode: UiHotMountTransformMode;
  readonly platform?: string;
  readonly given?: Readonly<Record<string, string | Uint8Array>>;
  readonly keepRead?: Map<string, Uint8Array>;
  readonly warnings?: Problem[];
}

/**
 * Bun build plugin that transforms `mountHot` (and `hotSignal` in production) across project source files.
 */
export function uiHotMountPlugin(options: UiHotMountPluginOptions): Bun.BunPlugin {
  const realRoot = safeRealpath(options.project.root);
  const realNodeModules = safeRealpath(join(options.project.root, "node_modules"));
  const realTakten = safeRealpath(join(options.project.root, ".takten"));

  return {
    name: "ui-hot-mount-transform",
    setup(build) {
      build.onLoad({ filter: SOURCE_FILE_RE }, async ({ path, loader }) => {
        const realPath = safeRealpath(path);
        if (
          !isInsideDir(realPath, realRoot) ||
          isInsideDir(realPath, realNodeModules) ||
          isInsideDir(realPath, realTakten)
        ) {
          return undefined;
        }

        const known = options.given?.[path] ?? options.given?.[realPath];
        let rawBytes: Uint8Array | undefined;
        let sourceText: string;
        if (known !== undefined) {
          sourceText = typeof known === "string" ? known : new TextDecoder().decode(known);
        } else {
          rawBytes = await Bun.file(path).bytes();
          sourceText = new TextDecoder().decode(rawBytes);
        }

        if (
          !sourceText.includes("mountHot") &&
          !(
            options.mode === "dev" &&
            (sourceText.includes(".mount(") ||
              sourceText.includes(".system(") ||
              (TSX_FILE_RE.test(realPath) && sourceText.includes("signal")))
          ) &&
          !(options.mode === "production" && sourceText.includes("hotSignal"))
        ) {
          return undefined;
        }

        const result = transformUiHotMountSource({
          project: options.project,
          filePath: realPath,
          code: sourceText,
          mode: options.mode,
          ...(options.platform !== undefined && { platform: options.platform }),
          ...(options.given !== undefined && { inMemoryFiles: options.given }),
        });
        if (options.warnings && result.warnings.length > 0) {
          options.warnings.push(...result.warnings);
        }
        if (!result.changed) {
          return undefined;
        }
        if (options.keepRead && rawBytes !== undefined) {
          options.keepRead.set(path, rawBytes);
        }
        return { contents: result.code, loader };
      });
    },
  };
}
