import { readFileSync } from "node:fs";

import type {
  TsApiModules,
  TsCallExpression,
  TsChecker,
  TsNode,
  TsNodeHandle,
  TsProject,
  TsSnapshot,
  TsSourceFile,
  TsSymbol,
} from "./tsApi";
import type { CodeHover, CodeLocation } from "./types";

type DefineCalleeKind = "defineComponent" | "defineTag" | "defineRelation";

const DEFINE_CALLEES = new Set<string>(["defineComponent", "defineTag", "defineRelation"]);
const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";

export interface ResolvedComponent {
  readonly location: CodeLocation;
  readonly fieldTypes: Readonly<Record<string, CodeHover>>;
}

export interface ComponentLookupOptions {
  readonly tsApi: TsApiModules;
  readonly snapshot: TsSnapshot;
  readonly ecsDirs: readonly string[];
  readonly toDisplayPath: (fsPath: string) => string | null;
  readonly signal?: AbortSignal;
}

function normalizePathForCompare(path: string): string {
  const fwd = path.replaceAll("\\", "/");
  return CASE_INSENSITIVE_FS ? fwd.toLowerCase() : fwd;
}

function makeEcsPathMatcher(ecsDirs: readonly string[]): (path: string) => boolean {
  const prefixes = ecsDirs.map((dir) => `${normalizePathForCompare(dir).replace(/\/+$/, "")}/`);
  return (path: string) => {
    const normalized = normalizePathForCompare(path);
    return prefixes.some((prefix) => normalized.startsWith(prefix));
  };
}

function makeLocator(text: string, ast: TsApiModules["ast"]) {
  const lineStarts = ast.computeLineStarts(text);
  return (offset: number): { readonly line: number; readonly column: number } => {
    let low = 0;
    let high = lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      const start = lineStarts[mid] ?? 0;
      if (start <= offset) low = mid + 1;
      else high = mid - 1;
    }
    const lineIndex = Math.max(0, high);
    return {
      line: lineIndex + 1,
      column: offset - (lineStarts[lineIndex] ?? 0) + 1,
    };
  };
}

function previewLineOf(text: string, line1Based: number): string | undefined {
  const lines = text.split(/\r?\n/);
  const line = lines[line1Based - 1]?.trim();
  return line && line.length > 0 ? line : undefined;
}

function declaringNodeForCall(call: TsCallExpression, ast: TsApiModules["ast"]): TsNode {
  let current: TsNode | undefined = call.parent;
  while (
    current &&
    (ast.isParenthesizedExpression(current) ||
      ast.isAsExpression(current) ||
      ast.isSatisfiesExpression(current) ||
      ast.isAssertionExpression(current) ||
      ast.isNonNullExpression(current))
  ) {
    current = current.parent;
  }
  if (current && ast.isVariableDeclaration(current) && ast.isIdentifier(current.name)) {
    return current.name;
  }
  return ast.isPropertyAccessExpression(call.expression) ? call.expression.name : call.expression;
}

/**
 * Resolves whether `call` invokes the engine's real `@takten/ecs` `defineComponent`, `defineTag`, or
 * `defineRelation` value binding via the running LSP's checker. Follows identifiers through import specifiers,
 * re-exports, namespace imports, and `const` aliases (`getAliasedSymbol` + `const` declaration initializer walk),
 * while rejecting parameters (even typed `typeof defineComponent`), `let`/`var` bindings, arbitrary object
 * properties, and unrelated same-named functions.
 */
async function resolveEcsDefineKind(
  checker: TsChecker,
  call: TsCallExpression,
  isEcsFile: (path: string) => boolean,
  tsApi: TsApiModules,
): Promise<DefineCalleeKind | null> {
  const { ast, async: asyncApi } = tsApi;

  const unwrapParens = (node: TsNode): TsNode => {
    let current = node;
    while (ast.isParenthesizedExpression(current)) current = current.expression;
    return current;
  };

  const followAlias = async (symbol: TsSymbol): Promise<TsSymbol | null> => {
    if ((symbol.flags & asyncApi.SymbolFlags.Alias) === 0) return symbol;
    const aliased = await checker.getAliasedSymbol(symbol);
    return (await checker.isUnknownSymbol(aliased)) ? null : aliased;
  };

  const constInitializerOf = async (symbol: TsSymbol): Promise<TsNode | null> => {
    const handles = symbol.valueDeclaration ? [symbol.valueDeclaration] : symbol.declarations;
    if (handles.length !== 1) return null;
    const decl = await handles[0]!.resolve();
    if (!decl || !ast.isVariableDeclaration(decl) || !ast.isIdentifier(decl.name)) return null;
    if (
      !decl.parent ||
      !ast.isVariableDeclarationList(decl.parent) ||
      (decl.parent.flags & ast.NodeFlags.Const) === 0
    ) {
      return null;
    }
    return decl.initializer ?? null;
  };

  const checkEcsHandle = async (
    handle: TsNodeHandle | undefined,
  ): Promise<DefineCalleeKind | null> => {
    if (!handle || !isEcsFile(handle.path)) return null;
    const node = await handle.resolve();
    if (!node) return null;
    if (ast.isFunctionDeclaration(node) && node.name && DEFINE_CALLEES.has(node.name.text)) {
      return node.name.text as DefineCalleeKind;
    }
    if (
      ast.isVariableDeclaration(node) &&
      ast.isIdentifier(node.name) &&
      DEFINE_CALLEES.has(node.name.text)
    ) {
      return node.name.text as DefineCalleeKind;
    }
    return null;
  };

  const resolveModuleFromSymbol = async (
    symbol: TsSymbol,
    visited: Set<number>,
  ): Promise<TsSymbol | null> => {
    if (visited.has(symbol.id)) return null;
    visited.add(symbol.id);
    const target = await followAlias(symbol);
    if (!target) return null;
    if (target.id !== symbol.id) {
      if (visited.has(target.id)) return null;
      visited.add(target.id);
    }
    if ((target.flags & asyncApi.SymbolFlags.Module) !== 0) return target;
    const initializer = await constInitializerOf(target);
    return initializer ? resolveModuleExpression(initializer, visited) : null;
  };

  const resolveModuleExpression = async (
    node: TsNode,
    visited: Set<number>,
  ): Promise<TsSymbol | null> => {
    const expr = unwrapParens(node);
    if (ast.isIdentifier(expr)) {
      const sym = await checker.getSymbolAtLocation(expr);
      return sym ? resolveModuleFromSymbol(sym, visited) : null;
    }
    if (ast.isPropertyAccessExpression(expr)) {
      const parentModule = await resolveModuleExpression(expr.expression, visited);
      if (!parentModule) return null;
      const member = await checker.getMemberInModuleExports(parentModule, expr.name.text);
      return member ? resolveModuleFromSymbol(member, visited) : null;
    }
    return null;
  };

  const resolveDefineFromSymbol = async (
    symbol: TsSymbol,
    visited: Set<number>,
  ): Promise<DefineCalleeKind | null> => {
    if (visited.has(symbol.id)) return null;
    visited.add(symbol.id);
    const target = await followAlias(symbol);
    if (!target) return null;
    if (target.id !== symbol.id) {
      if (visited.has(target.id)) return null;
      visited.add(target.id);
    }

    const direct = await checkEcsHandle(target.valueDeclaration);
    if (direct) return direct;
    for (const declHandle of target.declarations) {
      const fromDecl = await checkEcsHandle(declHandle);
      if (fromDecl) return fromDecl;
    }

    const initializer = await constInitializerOf(target);
    return initializer ? resolveDefineExpression(initializer, visited) : null;
  };

  const resolveDefineExpression = async (
    node: TsNode,
    visited: Set<number>,
  ): Promise<DefineCalleeKind | null> => {
    const expr = unwrapParens(node);
    if (ast.isIdentifier(expr)) {
      const sym = await checker.getSymbolAtLocation(expr);
      return sym ? resolveDefineFromSymbol(sym, visited) : null;
    }
    if (ast.isPropertyAccessExpression(expr)) {
      const moduleSym = await resolveModuleExpression(expr.expression, new Set());
      if (!moduleSym) return null;
      const member = await checker.getMemberInModuleExports(moduleSym, expr.name.text);
      return member ? resolveDefineFromSymbol(member, visited) : null;
    }
    return null;
  };

  return resolveDefineExpression(call.expression, new Set());
}

async function resolveRegisteredName(
  checker: TsChecker,
  call: TsCallExpression,
  tsApi: TsApiModules,
): Promise<string | null> {
  const firstArg = call.arguments[0];
  if (!firstArg) return null;
  const { ast, async: asyncApi } = tsApi;
  if (ast.isStringLiteral(firstArg) || ast.isNoSubstitutionTemplateLiteral(firstArg)) {
    return firstArg.text;
  }
  const argType = await checker.getTypeAtLocation(firstArg);
  if (argType && asyncApi.isStringLiteralType(argType)) {
    return String(argType.value);
  }
  return null;
}

async function extractFieldTypes(
  checker: TsChecker,
  call: TsCallExpression,
  tsApi: TsApiModules,
): Promise<Record<string, CodeHover>> {
  const secondArg = call.arguments[1];
  if (!secondArg) return {};
  const schemaType = await checker.getTypeAtLocation(secondArg);
  if (!schemaType || tsApi.async.isErrorType(schemaType)) return {};

  const props = await checker.getPropertiesOfType(schemaType);
  const fieldTypes: Record<string, CodeHover> = {};
  for (const prop of props) {
    const propType = await checker.getTypeOfSymbolAtLocation(prop, secondArg);
    const typeText = await checker.typeToString(propType, secondArg);
    const doc = (await checker.getDocumentationCommentOfSymbol(prop)).trim();
    fieldTypes[prop.name] =
      doc.length > 0
        ? { type: `${prop.name}: ${typeText}`, documentation: doc }
        : { type: `${prop.name}: ${typeText}` };
  }
  return fieldTypes;
}

async function findComponentInSourceFile(
  sf: TsSourceFile,
  checker: TsChecker,
  displayFile: string,
  componentName: string,
  isEcsFile: (path: string) => boolean,
  tsApi: TsApiModules,
): Promise<ResolvedComponent | null> {
  const { ast } = tsApi;
  const calls: TsCallExpression[] = [];
  const collect = (node: TsNode): void => {
    if (ast.isCallExpression(node)) calls.push(node);
    node.forEachChild(collect);
  };
  sf.forEachChild(collect);

  const locate = makeLocator(sf.text, ast);

  for (const call of calls) {
    const registeredName = await resolveRegisteredName(checker, call, tsApi);
    if (registeredName !== componentName) continue;

    const defineKind = await resolveEcsDefineKind(checker, call, isEcsFile, tsApi);
    if (!defineKind) continue;

    const symbolNode = declaringNodeForCall(call, ast);
    const pos = locate(ast.skipTrivia(sf.text, symbolNode.pos));
    const preview = previewLineOf(sf.text, pos.line);
    const fieldTypes =
      defineKind === "defineComponent" ? await extractFieldTypes(checker, call, tsApi) : {};

    return {
      location: {
        file: displayFile,
        line: pos.line,
        column: pos.column,
        ...(preview !== undefined && { preview }),
      },
      fieldTypes,
    };
  }
  return null;
}

interface CandidateFile {
  readonly project: TsProject;
  readonly fileName: string;
  readonly display: string;
}

function isCandidateSourcePath(fileName: string): boolean {
  const fwd = fileName.replaceAll("\\", "/");
  if (fwd.endsWith(".d.ts") || fwd.endsWith(".d.mts") || fwd.endsWith(".d.cts")) return false;
  if (fwd.includes("/node_modules/") || fwd.includes("/.takten/")) return false;
  return /\.(?:[cm]?tsx?)$/.test(fwd);
}

function fileContainsText(fileName: string, needle: string): boolean {
  try {
    return readFileSync(fileName, "utf8").includes(needle);
  } catch {
    return false;
  }
}

/**
 * Finds an ECS component's declaration and resolved field types within an already-acquired TS 7 LSP
 * `Snapshot`. Snapshot lifetime is owned by the caller's query `Scope`, while `options.signal`
 * represents caller cancellation only.
 */
export async function findComponentInLsp(
  options: ComponentLookupOptions,
  componentName: string,
): Promise<ResolvedComponent | null> {
  const checkAborted = (): void => {
    if (options.signal?.aborted) {
      throw options.signal.reason ?? new Error("component lookup aborted");
    }
  };
  checkAborted();
  const isEcsFile = makeEcsPathMatcher(options.ecsDirs);
  const candidates: CandidateFile[] = [];
  const seen = new Set<string>();
  for (const project of options.snapshot.getProjects()) {
    checkAborted();
    const fileNames = await project.program.getSourceFileNames();
    for (const fileName of fileNames) {
      if (!isCandidateSourcePath(fileName)) continue;
      const display = options.toDisplayPath(fileName);
      if (!display || display.startsWith(".takten/") || seen.has(display)) continue;
      seen.add(display);
      candidates.push({ project, fileName, display });
    }
  }

  const rank = (display: string): number => {
    if (!display.startsWith("engine/") && display.startsWith("src/")) return 0;
    if (!display.startsWith("engine/")) return 1;
    return 2;
  };
  candidates.sort(
    (a, b) => rank(a.display) - rank(b.display) || a.display.localeCompare(b.display),
  );

  // Pass 1: inspect files whose source text mentions the component name (fast path for all string-literal calls).
  const deferredProjectFiles: CandidateFile[] = [];
  for (const candidate of candidates) {
    checkAborted();
    if (!fileContainsText(candidate.fileName, componentName)) {
      if (!candidate.display.startsWith("engine/")) deferredProjectFiles.push(candidate);
      continue;
    }
    const sf = await candidate.project.program.getSourceFile(candidate.fileName);
    if (!sf) continue;
    checkAborted();
    const found = await findComponentInSourceFile(
      sf,
      candidate.project.checker,
      candidate.display,
      componentName,
      isEcsFile,
      options.tsApi,
    );
    if (found) return found;
  }

  // Pass 2: fallback for project files that pass an imported constant identifier as the registered name.
  for (const candidate of deferredProjectFiles) {
    checkAborted();
    const sf = await candidate.project.program.getSourceFile(candidate.fileName);
    if (!sf) continue;
    checkAborted();
    const found = await findComponentInSourceFile(
      sf,
      candidate.project.checker,
      candidate.display,
      componentName,
      isEcsFile,
      options.tsApi,
    );
    if (found) return found;
  }

  return null;
}
