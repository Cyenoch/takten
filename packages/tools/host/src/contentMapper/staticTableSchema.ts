import { parse as babelParse } from "@babel/parser";

import { compareCodeUnit } from "../pure";

export const MAX_STATIC_MODULES = 128;
export const MAX_STATIC_RESOLUTION_DEPTH = 32;
export const MAX_STATIC_RESOLUTION_STEPS = 2048;

export const TS_IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;
export const RESERVED_IDENTIFIERS = new Set([
  "arguments",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "eval",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "instanceof",
  "interface",
  "let",
  "new",
  "null",
  "package",
  "private",
  "protected",
  "public",
  "return",
  "static",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

export type IcuParamKind = "number" | "date" | "select" | "text";

export const compareKeys = compareCodeUnit;

export function tsTypeOfParamKind(kind: IcuParamKind): string {
  switch (kind) {
    case "number":
      return "number";
    case "date":
      return "Date | number";
    case "select":
      return "string";
    case "text":
      return "string | number";
  }
}

export interface TableColumnSchema {
  readonly tsType: string;
  readonly optional?: boolean | undefined;
  readonly devNote?: boolean | undefined;
  readonly isIdColumn?: boolean | undefined;
  readonly isIntScalar?: boolean | undefined;
}

export type StaticConstantEntryRule =
  | { readonly kind: "unit"; readonly unit: string }
  | { readonly kind: "column"; readonly column: TableColumnSchema };

export interface StaticConstantsSchema {
  readonly hasExplicitUnits: boolean;
  readonly units?: ReadonlyMap<string, TableColumnSchema> | undefined;
  readonly valueDef?: TableColumnSchema | undefined;
  readonly entries?: ReadonlyMap<string, StaticConstantEntryRule> | undefined;
}

export type StaticTableMode =
  | { readonly kind: "key"; readonly column: string }
  | { readonly kind: "compositeKey"; readonly columns: readonly [string, string, ...string[]] }
  | { readonly kind: "groupBy"; readonly columns: readonly [string, ...string[]] }
  | {
      readonly kind: "constants";
      readonly keyColumn: string;
      readonly valueColumn: string;
      readonly typeColumn?: string | undefined;
    };

export interface StaticTableSchema {
  readonly name: string;
  readonly typeName?: string | undefined;
  readonly idTypeName: string;
  readonly keyTypeName: string;
  readonly keyInputTypeName: string;
  readonly groupKeyTypeName: string;
  readonly valuesTypeName: string;
  readonly rowTypeName: string;
  readonly idsConstName: string;
  readonly keysConstName: string;
  readonly mode: StaticTableMode;
  readonly columns: ReadonlyMap<string, TableColumnSchema>;
  readonly constants?: StaticConstantsSchema | undefined;
}

export interface StaticModuleResolution {
  readonly resolvedPath: string;
  readonly content: string;
}

export interface ParseStaticTableSchemasOptions {
  /** Filesystem path of the entry schema module (used as base for relative imports). */
  readonly filePath?: string | undefined;
  /** Safe module resolver for relative imports referenced by the schema module. */
  readonly resolveModule?:
    ((specifier: string, fromFilePath: string) => StaticModuleResolution | undefined) | undefined;
}

export const BUILTIN_CONSTANT_UNIT_TYPES: ReadonlyMap<string, TableColumnSchema> = new Map([
  ["int", { tsType: "number" }],
  ["float", { tsType: "number" }],
  ["num", { tsType: "number" }],
  ["ratio", { tsType: "number" }],
  ["bool", { tsType: "boolean" }],
  ["string", { tsType: "string" }],
]);

type ParsedFile = ReturnType<typeof babelParse>;
type ProgramNode = ParsedFile["program"];
type StatementNode = ProgramNode["body"][number];

/** Minimal structural view of Babel AST nodes used by static table schema extraction. */
interface AstNode {
  readonly type: string;
  readonly [key: string]: unknown;
}

function isAstNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" &&
    value !== null &&
    "type" in value &&
    typeof (value as { type: unknown }).type === "string"
  );
}

function toPascalCaseTable(name: string): string {
  return name
    .split(/[^A-Za-z0-9]+/)
    .filter((p) => p.length > 0)
    .map((p) => p[0]!.toUpperCase() + p.slice(1))
    .join("");
}

function toUpperSnakeTable(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/[^A-Za-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toUpperCase();
}

export function toSafeTableTypeBase(raw: string): string {
  const pascal = toPascalCaseTable(raw);
  if (pascal === "") return "_Table";
  return TS_IDENTIFIER.test(pascal) && !RESERVED_IDENTIFIERS.has(pascal) ? pascal : `_${pascal}`;
}

export function toSafeUpperSnakeTable(baseName: string): string {
  const upper = toUpperSnakeTable(baseName);
  if (upper === "") return "_TABLE";
  const candidate = /^[A-Za-z_$]/.test(upper) ? upper : `_${upper}`;
  return TS_IDENTIFIER.test(candidate) && !RESERVED_IDENTIFIERS.has(candidate)
    ? candidate
    : `_${candidate}`;
}

function unwrapStaticNode(node: AstNode): AstNode {
  let cur = node;
  for (;;) {
    if (
      cur.type === "ParenthesizedExpression" ||
      cur.type === "TSAsExpression" ||
      cur.type === "TSSatisfiesExpression" ||
      cur.type === "TSNonNullExpression" ||
      cur.type === "TSTypeAssertion" ||
      cur.type === "TSInstantiationExpression"
    ) {
      const inner = cur.expression;
      if (isAstNode(inner)) {
        cur = inner;
        continue;
      }
    }
    if (cur.type === "CallExpression") {
      const callee = cur.callee;
      const args = cur.arguments;
      if (
        isAstNode(callee) &&
        callee.type === "MemberExpression" &&
        callee.computed === false &&
        isAstNode(callee.object) &&
        callee.object.type === "Identifier" &&
        callee.object.name === "Object" &&
        isAstNode(callee.property) &&
        callee.property.type === "Identifier" &&
        callee.property.name === "freeze" &&
        Array.isArray(args) &&
        args.length === 1 &&
        isAstNode(args[0])
      ) {
        cur = args[0];
        continue;
      }
    }
    return cur;
  }
}

function stripAnnotateChains(node: AstNode): AstNode {
  let cur = unwrapStaticNode(node);
  for (;;) {
    if (cur.type !== "CallExpression") return cur;
    const callee = cur.callee;
    if (
      isAstNode(callee) &&
      callee.type === "MemberExpression" &&
      callee.computed === false &&
      isAstNode(callee.property) &&
      callee.property.type === "Identifier" &&
      callee.property.name === "annotate" &&
      isAstNode(callee.object)
    ) {
      cur = unwrapStaticNode(callee.object);
      continue;
    }
    return cur;
  }
}

function getStringLiteralValue(node: AstNode | undefined): string | null {
  if (node === undefined) return null;
  const unwrapped = unwrapStaticNode(node);
  if (unwrapped.type === "StringLiteral" && typeof unwrapped.value === "string") {
    return unwrapped.value;
  }
  if (
    unwrapped.type === "TemplateLiteral" &&
    Array.isArray(unwrapped.expressions) &&
    unwrapped.expressions.length === 0 &&
    Array.isArray(unwrapped.quasis) &&
    unwrapped.quasis.length === 1 &&
    isAstNode(unwrapped.quasis[0])
  ) {
    const val = unwrapped.quasis[0].value as { cooked?: string | null; raw?: string } | undefined;
    if (typeof val?.cooked === "string") return val.cooked;
  }
  return null;
}

function getSignedIntegerValue(node: AstNode | undefined): number | null {
  if (node === undefined) return null;
  const unwrapped = unwrapStaticNode(node);
  if (unwrapped.type === "NumericLiteral" && typeof unwrapped.value === "number") {
    return Number.isInteger(unwrapped.value) ? unwrapped.value : null;
  }
  if (
    unwrapped.type === "UnaryExpression" &&
    (unwrapped.operator === "-" || unwrapped.operator === "+") &&
    isAstNode(unwrapped.argument)
  ) {
    const inner = getSignedIntegerValue(unwrapped.argument);
    if (inner === null) return null;
    return unwrapped.operator === "-" ? -inner : inner;
  }
  return null;
}

function getStaticPropertyKey(prop: AstNode): string | null {
  const key = prop.key;
  if (!isAstNode(key)) return null;
  if (prop.computed === true) {
    return getStringLiteralValue(key);
  }
  if (key.type === "Identifier" && typeof key.name === "string") return key.name;
  if (key.type === "StringLiteral" && typeof key.value === "string") return key.value;
  if (key.type === "NumericLiteral" && typeof key.value === "number") return String(key.value);
  return null;
}

function getMemberChain(node: AstNode): readonly string[] | null {
  const cur = unwrapStaticNode(node);
  if (cur.type === "Identifier" && typeof cur.name === "string") {
    return [cur.name];
  }
  if (cur.type === "MemberExpression" && cur.computed === false) {
    if (!isAstNode(cur.object) || !isAstNode(cur.property)) return null;
    if (cur.property.type !== "Identifier" || typeof cur.property.name !== "string") return null;
    const prefix = getMemberChain(cur.object);
    if (prefix === null) return null;
    return [...prefix, cur.property.name];
  }
  return null;
}

function parseMessageParamsArg(args: readonly AstNode[]): string {
  const opts = args[0];
  if (opts === undefined) return "never";
  const obj = unwrapStaticNode(opts);
  if (obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return "never";
  let paramsObj: AstNode | undefined;
  for (const prop of obj.properties) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    if (getStaticPropertyKey(prop) === "params" && isAstNode(prop.value)) {
      paramsObj = unwrapStaticNode(prop.value);
      break;
    }
  }
  if (
    paramsObj === undefined ||
    paramsObj.type !== "ObjectExpression" ||
    !Array.isArray(paramsObj.properties)
  ) {
    return "never";
  }
  const parsed: Record<string, IcuParamKind> = {};
  for (const prop of paramsObj.properties) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    const key = getStaticPropertyKey(prop);
    if (key === null || !isAstNode(prop.value)) continue;
    const val = getStringLiteralValue(prop.value);
    if (val === "number" || val === "date" || val === "select" || val === "text") {
      parsed[key] = val;
    }
  }
  const keys = Object.keys(parsed).sort(compareKeys);
  if (keys.length === 0) return "never";
  return `{ ${keys.map((k) => `readonly ${JSON.stringify(k)}: ${tsTypeOfParamKind(parsed[k]!)}`).join("; ")} }`;
}

interface TableIdLookupEntry {
  readonly tableName: string;
  readonly idTypeName: string;
}

type TsImportBinding =
  | { readonly kind: "named"; readonly specifier: string; readonly exportedName: string }
  | { readonly kind: "namespace"; readonly specifier: string };

interface TsReexportBinding {
  readonly specifier: string;
  readonly originalName: string;
}

interface ParsedTsModule {
  readonly filePath: string;
  readonly program: ProgramNode | null;
  readonly locals: ReadonlyMap<string, AstNode>;
  readonly localExports: ReadonlyMap<string, string>;
  readonly imports: ReadonlyMap<string, TsImportBinding>;
  readonly reexports: ReadonlyMap<string, TsReexportBinding>;
  readonly namespaceReexports: ReadonlyMap<string, string>;
  readonly starReexports: readonly string[];
}

interface StaticModuleGraph {
  readonly entryMod: ParsedTsModule;
  readonly resolveModule: (specifier: string, fromFilePath: string) => ParsedTsModule | null;
}

interface ResolutionBudget {
  remaining: number;
}

interface ResolutionContext {
  readonly graph: StaticModuleGraph;
  readonly objectMemo: Map<AstNode, ResolvedObjectProps>;
  readonly arrayMemo: Map<AstNode, readonly string[]>;
  readonly scalarMemo: Map<AstNode, string>;
}

interface ResolvedExpr {
  readonly node: AstNode;
  readonly mod: ParsedTsModule;
  readonly activeKeys: readonly string[];
}

interface ResolvedObjectProp {
  readonly valueNode: AstNode;
  readonly mod: ParsedTsModule;
}

interface ResolvedObjectProps {
  readonly props: ReadonlyMap<string, ResolvedObjectProp>;
  readonly complete: boolean;
}

function exportedNameOf(node: AstNode): string | null {
  if (node.type === "Identifier" && typeof node.name === "string") return node.name;
  if (node.type === "StringLiteral" && typeof node.value === "string") return node.value;
  return null;
}

function parseTsModule(filePath: string, source: string): ParsedTsModule {
  const locals = new Map<string, AstNode>();
  const localExports = new Map<string, string>();
  const imports = new Map<string, TsImportBinding>();
  const reexports = new Map<string, TsReexportBinding>();
  const namespaceReexports = new Map<string, string>();
  const starReexports: string[] = [];

  let program: ProgramNode | null = null;
  try {
    const parsed = babelParse(source, {
      sourceType: "unambiguous",
      plugins: ["typescript", "jsx"],
      errorRecovery: true,
    });
    program = parsed.program;
  } catch {
    return {
      filePath,
      program: null,
      locals,
      localExports,
      imports,
      reexports,
      namespaceReexports,
      starReexports,
    };
  }

  const recordVarDecl = (decl: AstNode, exported: boolean): void => {
    const declarations = decl.declarations;
    if (!Array.isArray(declarations)) return;
    for (const d of declarations) {
      if (!isAstNode(d) || d.type !== "VariableDeclarator") continue;
      const id = d.id;
      if (!isAstNode(id) || id.type !== "Identifier" || typeof id.name !== "string") continue;
      if (isAstNode(d.init)) {
        locals.set(id.name, d.init);
      }
      if (exported) {
        localExports.set(id.name, id.name);
      }
    }
  };

  for (const rawStmt of program.body as readonly StatementNode[]) {
    const stmt = rawStmt as unknown as AstNode;
    if (stmt.type === "ImportDeclaration") {
      if (stmt.importKind === "type") continue;
      const src = stmt.source;
      if (!isAstNode(src) || src.type !== "StringLiteral" || typeof src.value !== "string") {
        continue;
      }
      const specifier = src.value;
      const specifiers = stmt.specifiers;
      if (!Array.isArray(specifiers)) continue;
      for (const spec of specifiers) {
        if (!isAstNode(spec)) continue;
        if (spec.importKind === "type") continue;
        const local = spec.local;
        if (!isAstNode(local) || local.type !== "Identifier" || typeof local.name !== "string") {
          continue;
        }
        if (spec.type === "ImportNamespaceSpecifier") {
          imports.set(local.name, { kind: "namespace", specifier });
        } else if (spec.type === "ImportDefaultSpecifier") {
          imports.set(local.name, { kind: "named", specifier, exportedName: "default" });
        } else if (spec.type === "ImportSpecifier" && isAstNode(spec.imported)) {
          const importedName = exportedNameOf(spec.imported);
          if (importedName !== null) {
            imports.set(local.name, { kind: "named", specifier, exportedName: importedName });
          }
        }
      }
      continue;
    }

    if (stmt.type === "VariableDeclaration") {
      recordVarDecl(stmt, false);
      continue;
    }

    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (isAstNode(decl)) {
        locals.set("default", decl);
        localExports.set("default", "default");
      }
      continue;
    }

    if (stmt.type === "ExportAllDeclaration") {
      if (stmt.exportKind === "type") continue;
      const src = stmt.source;
      if (isAstNode(src) && src.type === "StringLiteral" && typeof src.value === "string") {
        starReexports.push(src.value);
      }
      continue;
    }

    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.exportKind === "type") continue;
      if (isAstNode(stmt.declaration)) {
        if (stmt.declaration.type === "VariableDeclaration") {
          recordVarDecl(stmt.declaration, true);
        }
        continue;
      }
      const src = stmt.source;
      const sourceSpecifier =
        isAstNode(src) && src.type === "StringLiteral" && typeof src.value === "string"
          ? src.value
          : null;
      const specifiers = stmt.specifiers;
      if (!Array.isArray(specifiers)) continue;
      for (const spec of specifiers) {
        if (!isAstNode(spec)) continue;
        if (spec.exportKind === "type") continue;
        const exported = isAstNode(spec.exported) ? exportedNameOf(spec.exported) : null;
        if (exported === null) continue;
        if (spec.type === "ExportNamespaceSpecifier") {
          if (sourceSpecifier !== null) {
            namespaceReexports.set(exported, sourceSpecifier);
          }
        } else if (spec.type === "ExportSpecifier" && isAstNode(spec.local)) {
          const localName = exportedNameOf(spec.local);
          if (localName === null) continue;
          if (sourceSpecifier !== null) {
            reexports.set(exported, { specifier: sourceSpecifier, originalName: localName });
          } else {
            localExports.set(exported, localName);
          }
        }
      }
    }
  }

  return {
    filePath,
    program,
    locals,
    localExports,
    imports,
    reexports,
    namespaceReexports,
    starReexports,
  };
}

function createStaticModuleGraph(
  source: string,
  options?: ParseStaticTableSchemasOptions,
): StaticModuleGraph {
  const entryPath = options?.filePath ?? "<memory>";
  const entryMod = parseTsModule(entryPath, source);
  const byPath = new Map<string, ParsedTsModule>([[entryPath, entryMod]]);
  const byEdge = new Map<string, ParsedTsModule | null>();

  const resolveModule = (specifier: string, fromFilePath: string): ParsedTsModule | null => {
    if (options?.resolveModule === undefined || fromFilePath === "<memory>") {
      return null;
    }
    const edgeKey = `${fromFilePath}\0${specifier}`;
    if (byEdge.has(edgeKey)) {
      return byEdge.get(edgeKey) ?? null;
    }
    if (byPath.size >= MAX_STATIC_MODULES) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const resolved = options.resolveModule(specifier, fromFilePath);
    if (resolved === undefined) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const existing = byPath.get(resolved.resolvedPath);
    if (existing !== undefined) {
      byEdge.set(edgeKey, existing);
      return existing;
    }
    if (byPath.size >= MAX_STATIC_MODULES) {
      byEdge.set(edgeKey, null);
      return null;
    }
    const parsed = parseTsModule(resolved.resolvedPath, resolved.content);
    byPath.set(resolved.resolvedPath, parsed);
    byEdge.set(edgeKey, parsed);
    return parsed;
  };

  return { entryMod, resolveModule };
}

function consumeStep(depth: number, budget: ResolutionBudget): boolean {
  if (depth > MAX_STATIC_RESOLUTION_DEPTH || budget.remaining <= 0) {
    return false;
  }
  budget.remaining -= 1;
  return true;
}

function releaseActiveKeys(visited: Set<string>, keys: readonly string[]): void {
  for (const k of keys) visited.delete(k);
}

function resolveExportedNamespace(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  exportName: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): { readonly mod: ParsedTsModule; readonly activeKeys: readonly string[] } | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::nsexport::${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const nsSpec = mod.namespaceReexports.get(exportName);
  if (nsSpec !== undefined) {
    const targetMod = ctx.graph.resolveModule(nsSpec, mod.filePath);
    if (targetMod !== null) {
      return { mod: targetMod, activeKeys: [key] };
    }
    visited.delete(key);
    return null;
  }

  const reexport = mod.reexports.get(exportName);
  if (reexport !== undefined) {
    const targetMod = ctx.graph.resolveModule(reexport.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedNamespace(
      ctx,
      targetMod,
      reexport.originalName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  for (const spec of mod.starReexports) {
    const targetMod = ctx.graph.resolveModule(spec, mod.filePath);
    if (targetMod === null) continue;
    const found = resolveExportedNamespace(ctx, targetMod, exportName, visited, depth + 1, budget);
    if (found !== null) {
      return { mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveExportedBinding(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  exportName: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::export::${exportName}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const localName = mod.localExports.get(exportName);
  if (localName !== undefined) {
    const found = resolveLocalOrImportedIdent(ctx, mod, localName, visited, depth + 1, budget);
    if (found !== null) {
      return { node: found.node, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  const reexport = mod.reexports.get(exportName);
  if (reexport !== undefined) {
    const targetMod = ctx.graph.resolveModule(reexport.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedBinding(
      ctx,
      targetMod,
      reexport.originalName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { node: found.node, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
    visited.delete(key);
    return null;
  }

  for (const spec of mod.starReexports) {
    const targetMod = ctx.graph.resolveModule(spec, mod.filePath);
    if (targetMod === null) continue;
    const found = resolveExportedBinding(ctx, targetMod, exportName, visited, depth + 1, budget);
    if (found !== null) {
      return { node: found.node, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveLocalOrImportedIdent(
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  ident: string,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const key = `${mod.filePath}::ident::${ident}`;
  if (visited.has(key)) return null;
  visited.add(key);

  const localNode = mod.locals.get(ident);
  if (localNode !== undefined) {
    return { node: localNode, mod, activeKeys: [key] };
  }

  const imp = mod.imports.get(ident);
  if (imp !== undefined && imp.kind === "named") {
    const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
    if (targetMod === null) {
      visited.delete(key);
      return null;
    }
    const found = resolveExportedBinding(
      ctx,
      targetMod,
      imp.exportedName,
      visited,
      depth + 1,
      budget,
    );
    if (found !== null) {
      return { node: found.node, mod: found.mod, activeKeys: [key, ...found.activeKeys] };
    }
  }

  visited.delete(key);
  return null;
}

function resolveStaticReferenceNode(
  rawNode: AstNode,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedExpr | null {
  if (!consumeStep(depth, budget)) return null;
  const parts = getMemberChain(rawNode);
  if (parts === null || parts.length === 0) return null;
  if (parts.length === 1) {
    return resolveLocalOrImportedIdent(ctx, mod, parts[0]!, visited, depth + 1, budget);
  }

  const acquiredKeys: string[] = [];
  let curState:
    | { readonly kind: "namespace"; readonly mod: ParsedTsModule }
    | { readonly kind: "expr"; readonly node: AstNode; readonly mod: ParsedTsModule }
    | null = null;

  const baseName = parts[0]!;
  const imp = mod.imports.get(baseName);
  if (imp?.kind === "namespace") {
    const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
    if (targetMod === null) return null;
    curState = { kind: "namespace", mod: targetMod };
  } else {
    if (imp?.kind === "named") {
      const targetMod = ctx.graph.resolveModule(imp.specifier, mod.filePath);
      if (targetMod !== null) {
        const nsRes = resolveExportedNamespace(
          ctx,
          targetMod,
          imp.exportedName,
          visited,
          depth + 1,
          budget,
        );
        if (nsRes !== null) {
          acquiredKeys.push(...nsRes.activeKeys);
          curState = { kind: "namespace", mod: nsRes.mod };
        }
      }
    }
    if (curState === null) {
      const identRes = resolveLocalOrImportedIdent(ctx, mod, baseName, visited, depth + 1, budget);
      if (identRes !== null) {
        acquiredKeys.push(...identRes.activeKeys);
        curState = { kind: "expr", node: identRes.node, mod: identRes.mod };
      }
    }
  }

  if (curState === null) {
    releaseActiveKeys(visited, acquiredKeys);
    return null;
  }

  for (let idx = 1; idx < parts.length; idx += 1) {
    const propName = parts[idx]!;
    const prefix = parts.slice(0, idx).join(".");
    const memberKey = `${curState.mod.filePath}::member::${prefix}.${propName}`;
    const refMemberKey = `${mod.filePath}::member::${prefix}.${propName}`;
    if (visited.has(memberKey) || visited.has(refMemberKey)) {
      releaseActiveKeys(visited, acquiredKeys);
      return null;
    }
    visited.add(memberKey);
    acquiredKeys.push(memberKey);
    if (refMemberKey !== memberKey) {
      visited.add(refMemberKey);
      acquiredKeys.push(refMemberKey);
    }

    if (curState.kind === "namespace") {
      if (idx < parts.length - 1) {
        const nsRes = resolveExportedNamespace(
          ctx,
          curState.mod,
          propName,
          visited,
          depth + idx,
          budget,
        );
        if (nsRes !== null) {
          acquiredKeys.push(...nsRes.activeKeys);
          curState = { kind: "namespace", mod: nsRes.mod };
          continue;
        }
      }
      const expRes = resolveExportedBinding(
        ctx,
        curState.mod,
        propName,
        visited,
        depth + idx,
        budget,
      );
      if (expRes === null) {
        releaseActiveKeys(visited, acquiredKeys);
        return null;
      }
      acquiredKeys.push(...expRes.activeKeys);
      curState = { kind: "expr", node: expRes.node, mod: expRes.mod };
      continue;
    }

    const objProps = resolveObjectPropsNode(
      curState.node,
      ctx,
      curState.mod,
      visited,
      depth + idx,
      budget,
    );
    const prop = objProps?.props.get(propName);
    if (prop === undefined) {
      releaseActiveKeys(visited, acquiredKeys);
      return null;
    }
    curState = { kind: "expr", node: prop.valueNode, mod: prop.mod };
  }

  if (curState.kind !== "expr") {
    releaseActiveKeys(visited, acquiredKeys);
    return null;
  }
  return { node: curState.node, mod: curState.mod, activeKeys: acquiredKeys };
}

function isCyclicRefVisited(node: AstNode, mod: ParsedTsModule, visited: Set<string>): boolean {
  const parts = getMemberChain(node);
  if (parts === null || parts.length === 0) return false;
  if (parts.length === 1) {
    return visited.has(`${mod.filePath}::ident::${parts[0]!}`);
  }
  return visited.has(`${mod.filePath}::member::${parts.join(".")}`);
}

function resolveObjectPropsNode(
  rawNode: AstNode,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ResolvedObjectProps | null {
  if (!consumeStep(depth, budget)) return null;
  const node = unwrapStaticNode(rawNode);
  if (isCyclicRefVisited(node, mod, visited)) return null;

  const cached = ctx.objectMemo.get(node);
  if (cached !== undefined) return cached;

  let result: ResolvedObjectProps | null = null;
  if (node.type === "ObjectExpression" && Array.isArray(node.properties)) {
    const props = new Map<string, ResolvedObjectProp>();
    let complete = true;
    for (const entry of node.properties) {
      if (!isAstNode(entry)) continue;
      if (entry.type === "SpreadElement" && isAstNode(entry.argument)) {
        const spreadResolved = resolveObjectPropsNode(
          entry.argument,
          ctx,
          mod,
          visited,
          depth + 1,
          budget,
        );
        if (spreadResolved === null) {
          complete = false;
          continue;
        }
        if (!spreadResolved.complete) complete = false;
        for (const [k, v] of spreadResolved.props) {
          props.set(k, v);
        }
        continue;
      }
      if (entry.type === "ObjectProperty" && isAstNode(entry.value)) {
        const key = getStaticPropertyKey(entry);
        if (key === null) {
          complete = false;
          continue;
        }
        props.set(key, { valueNode: entry.value, mod });
      } else {
        complete = false;
      }
    }
    result = { props, complete };
  } else {
    const refResolved = resolveStaticReferenceNode(node, ctx, mod, visited, depth + 1, budget);
    if (refResolved !== null) {
      try {
        result = resolveObjectPropsNode(
          refResolved.node,
          ctx,
          refResolved.mod,
          visited,
          depth + 1,
          budget,
        );
      } finally {
        releaseActiveKeys(visited, refResolved.activeKeys);
      }
    }
  }

  if (result !== null && result.complete && budget.remaining > 0) {
    ctx.objectMemo.set(node, result);
  }
  return result;
}

function resolveStringScalarNode(
  rawNode: AstNode,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): string | null {
  if (!consumeStep(depth, budget)) return null;
  const node = unwrapStaticNode(rawNode);
  if (isCyclicRefVisited(node, mod, visited)) return null;

  const lit = getStringLiteralValue(node);
  if (lit !== null) return lit;

  const cached = ctx.scalarMemo.get(node);
  if (cached !== undefined) return cached;

  let result: string | null = null;
  const refResolved = resolveStaticReferenceNode(node, ctx, mod, visited, depth + 1, budget);
  if (refResolved !== null) {
    try {
      result = resolveStringScalarNode(
        refResolved.node,
        ctx,
        refResolved.mod,
        visited,
        depth + 1,
        budget,
      );
    } finally {
      releaseActiveKeys(visited, refResolved.activeKeys);
    }
  }

  if (result !== null && budget.remaining > 0) {
    ctx.scalarMemo.set(node, result);
  }
  return result;
}

function matchSliceCall(node: AstNode): {
  readonly baseNode: AstNode;
  readonly start: number | undefined;
  readonly end: number | undefined;
} | null {
  if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return null;
  const callee = node.callee;
  if (
    !isAstNode(callee) ||
    callee.type !== "MemberExpression" ||
    callee.computed !== false ||
    !isAstNode(callee.property) ||
    callee.property.type !== "Identifier" ||
    callee.property.name !== "slice" ||
    !isAstNode(callee.object)
  ) {
    return null;
  }
  if (node.arguments.length > 2) return null;
  const parseArg = (arg: unknown): number | undefined | null => {
    if (arg === undefined) return undefined;
    if (!isAstNode(arg)) return null;
    const unwrapped = unwrapStaticNode(arg);
    if (unwrapped.type === "Identifier" && unwrapped.name === "undefined") return undefined;
    return getSignedIntegerValue(unwrapped);
  };
  const start = parseArg(node.arguments[0]);
  const end = parseArg(node.arguments[1]);
  if (start === null || end === null) return null;
  return { baseNode: callee.object, start, end };
}

function resolveStringArrayNode(
  rawNode: AstNode,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): readonly string[] | null {
  if (!consumeStep(depth, budget)) return null;
  const node = unwrapStaticNode(rawNode);
  if (isCyclicRefVisited(node, mod, visited)) return null;

  const cached = ctx.arrayMemo.get(node);
  if (cached !== undefined) return cached;

  let result: readonly string[] | null = null;
  const sliceCall = matchSliceCall(node);
  if (sliceCall !== null) {
    const base = resolveStringArrayNode(sliceCall.baseNode, ctx, mod, visited, depth + 1, budget);
    if (base !== null) {
      result = base.slice(sliceCall.start, sliceCall.end);
    }
  } else if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
    const out: string[] = [];
    let failed = false;
    for (const el of node.elements) {
      if (el === null || !isAstNode(el)) continue;
      if (el.type === "SpreadElement" && isAstNode(el.argument)) {
        const spreadItems = resolveStringArrayNode(
          el.argument,
          ctx,
          mod,
          visited,
          depth + 1,
          budget,
        );
        if (spreadItems === null) {
          failed = true;
          break;
        }
        out.push(...spreadItems);
        continue;
      }
      const strVal = resolveStringScalarNode(el, ctx, mod, visited, depth + 1, budget);
      if (strVal === null) {
        failed = true;
        break;
      }
      out.push(strVal);
    }
    if (!failed) result = out;
  } else if (
    node.type === "CallExpression" &&
    Array.isArray(node.arguments) &&
    node.arguments.length === 1 &&
    isAstNode(node.arguments[0]) &&
    isAstNode(node.callee) &&
    node.callee.type === "MemberExpression" &&
    node.callee.computed === false &&
    isAstNode(node.callee.object) &&
    node.callee.object.type === "Identifier" &&
    node.callee.object.name === "Object" &&
    isAstNode(node.callee.property) &&
    node.callee.property.type === "Identifier" &&
    node.callee.property.name === "keys"
  ) {
    const objProps = resolveObjectPropsNode(
      node.arguments[0],
      ctx,
      mod,
      visited,
      depth + 1,
      budget,
    );
    if (objProps !== null && objProps.complete) {
      result = [...objProps.props.keys()];
    }
  } else if (
    node.type === "NewExpression" &&
    Array.isArray(node.arguments) &&
    node.arguments.length === 1 &&
    isAstNode(node.arguments[0]) &&
    isAstNode(node.callee) &&
    node.callee.type === "Identifier" &&
    node.callee.name === "Set"
  ) {
    const inner = resolveStringArrayNode(node.arguments[0], ctx, mod, visited, depth + 1, budget);
    if (inner !== null) {
      result = [...new Set(inner)];
    }
  } else {
    const refResolved = resolveStaticReferenceNode(node, ctx, mod, visited, depth + 1, budget);
    if (refResolved !== null) {
      try {
        result = resolveStringArrayNode(
          refResolved.node,
          ctx,
          refResolved.mod,
          visited,
          depth + 1,
          budget,
        );
      } finally {
        releaseActiveKeys(visited, refResolved.activeKeys);
      }
    }
  }

  if (result !== null && budget.remaining > 0) {
    ctx.arrayMemo.set(node, result);
  }
  return result;
}

function parseOptionalOption(optsNode: AstNode | undefined): boolean {
  if (optsNode === undefined) return false;
  const obj = unwrapStaticNode(optsNode);
  if (obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return false;
  for (const prop of obj.properties) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty") continue;
    if (getStaticPropertyKey(prop) === "optional" && isAstNode(prop.value)) {
      const val = unwrapStaticNode(prop.value);
      return val.type === "BooleanLiteral" && val.value === true;
    }
  }
  return false;
}

function extractRefArrowTarget(argNode: AstNode | undefined): string | undefined {
  if (argNode === undefined) return undefined;
  const fn = unwrapStaticNode(argNode);
  if (fn.type !== "ArrowFunctionExpression" && fn.type !== "FunctionExpression") return undefined;
  const body = fn.body;
  if (!isAstNode(body)) return undefined;
  if (body.type === "BlockStatement" && Array.isArray(body.body)) {
    for (const stmt of body.body) {
      if (isAstNode(stmt) && stmt.type === "ReturnStatement" && isAstNode(stmt.argument)) {
        const ret = unwrapStaticNode(stmt.argument);
        if (ret.type === "Identifier" && typeof ret.name === "string") return ret.name;
      }
    }
    return undefined;
  }
  const expr = unwrapStaticNode(body);
  return expr.type === "Identifier" && typeof expr.name === "string" ? expr.name : undefined;
}

interface ParsedColumnInternal {
  readonly column: TableColumnSchema;
  readonly refTargetTable?: string | undefined;
}

function parseStaticColumnCallInternal(
  rawNode: AstNode,
  currentTableName: string,
  tableIdByVar: ReadonlyMap<string, TableIdLookupEntry>,
  ctx: ResolutionContext,
  mod: ParsedTsModule,
  visited: Set<string>,
  depth: number,
  budget: ResolutionBudget,
): ParsedColumnInternal | null {
  if (!consumeStep(depth, budget)) return null;
  const cleaned = stripAnnotateChains(rawNode);

  let colKind: string | null = null;
  let callArgs: readonly AstNode[] = [];
  if (
    cleaned.type === "CallExpression" &&
    Array.isArray(cleaned.arguments) &&
    isAstNode(cleaned.callee) &&
    cleaned.callee.type === "MemberExpression" &&
    cleaned.callee.computed === false &&
    isAstNode(cleaned.callee.object) &&
    cleaned.callee.object.type === "Identifier" &&
    cleaned.callee.object.name === "col" &&
    isAstNode(cleaned.callee.property) &&
    cleaned.callee.property.type === "Identifier" &&
    typeof cleaned.callee.property.name === "string"
  ) {
    colKind = cleaned.callee.property.name;
    callArgs = cleaned.arguments.filter(isAstNode);
  }

  if (colKind === null) {
    if (isCyclicRefVisited(cleaned, mod, visited)) return null;
    const refResolved = resolveStaticReferenceNode(cleaned, ctx, mod, visited, depth + 1, budget);
    if (refResolved === null) return null;
    try {
      return parseStaticColumnCallInternal(
        refResolved.node,
        currentTableName,
        tableIdByVar,
        ctx,
        refResolved.mod,
        visited,
        depth + 1,
        budget,
      );
    } finally {
      releaseActiveKeys(visited, refResolved.activeKeys);
    }
  }

  const optsArg =
    colKind === "enum" || colKind === "ref" || colKind === "asset" || colKind === "list"
      ? callArgs[1]
      : callArgs[0];
  const optional = parseOptionalOption(optsArg);

  switch (colKind) {
    case "id":
      return { column: { tsType: "RowId", isIdColumn: true } };
    case "devNote":
      return { column: { tsType: "never", devNote: true } };
    case "int":
      return { column: { tsType: "number", optional, isIntScalar: true } };
    case "num":
    case "ratio":
      return { column: { tsType: "number", optional } };
    case "bool":
      return { column: { tsType: "boolean", optional } };
    case "string":
      return { column: { tsType: "string", optional } };
    case "asset": {
      const assetKind = getStringLiteralValue(callArgs[0]);
      return {
        column: {
          tsType:
            assetKind !== null && assetKind.length > 0
              ? `import("@takten/assets").AssetPath<${JSON.stringify(assetKind)}>`
              : "string",
          optional,
        },
      };
    }
    case "ref": {
      const arrowTarget = extractRefArrowTarget(callArgs[0]);
      if (arrowTarget === undefined) {
        return { column: { tsType: "string", optional } };
      }
      const resolved = tableIdByVar.get(arrowTarget);
      if (resolved !== undefined) {
        if (resolved.tableName === currentTableName) {
          return {
            column: { tsType: "RowId", optional },
            refTargetTable: resolved.tableName,
          };
        }
        return {
          column: {
            tsType: `import("@project/tables").${resolved.idTypeName}`,
            optional,
          },
          refTargetTable: resolved.tableName,
        };
      }
      return {
        column: {
          tsType: `import("@project/tables").${toSafeTableTypeBase(arrowTarget)}Id`,
          optional,
        },
      };
    }
    case "message":
    case "messageKey": {
      const paramsTs = parseMessageParamsArg(callArgs);
      return {
        column: {
          tsType: `import("@project/messages").MessageKeyFor<${paramsTs}>`,
          optional,
        },
      };
    }
    case "enum": {
      const firstArg = callArgs[0];
      const resolved =
        firstArg !== undefined
          ? resolveStringArrayNode(firstArg, ctx, mod, visited, depth + 1, budget)
          : null;
      if (resolved !== null && resolved.length > 0) {
        const unique = [...new Set(resolved)];
        return {
          column: {
            tsType: unique.map((v) => JSON.stringify(v)).join(" | "),
            optional,
          },
        };
      }
      return { column: { tsType: "string", optional } };
    }
    case "list": {
      const firstArg = callArgs[0];
      const inner =
        firstArg !== undefined
          ? parseStaticColumnCallInternal(
              firstArg,
              currentTableName,
              tableIdByVar,
              ctx,
              mod,
              visited,
              depth + 1,
              budget,
            )
          : null;
      const itemType = inner?.column.tsType ?? "string";
      const wrapped = itemType.includes("|") ? `(${itemType})` : itemType;
      return { column: { tsType: `readonly ${wrapped}[]`, optional } };
    }
    default:
      return null;
  }
}

interface RawParsedTableDecl {
  readonly kind: "table" | "constants";
  readonly varName?: string | undefined;
  readonly tableName: string;
  readonly typeName?: string | undefined;
  readonly idTypeName: string;
  readonly keyTypeName: string;
  readonly keyInputTypeName: string;
  readonly groupKeyTypeName: string;
  readonly valuesTypeName: string;
  readonly rowTypeName: string;
  readonly idsConstName: string;
  readonly keysConstName: string;
  readonly topLevelProps: ReadonlyMap<string, AstNode>;
}

function extractObjectTopLevelProps(node: AstNode | undefined): ReadonlyMap<string, AstNode> {
  const props = new Map<string, AstNode>();
  if (node === undefined) return props;
  const obj = unwrapStaticNode(node);
  if (obj.type !== "ObjectExpression" || !Array.isArray(obj.properties)) return props;
  for (const prop of obj.properties) {
    if (!isAstNode(prop) || prop.type !== "ObjectProperty" || !isAstNode(prop.value)) continue;
    const key = getStaticPropertyKey(prop);
    if (key !== null) props.set(key, prop.value);
  }
  return props;
}

function parseStringOrArrayOption(raw: AstNode | undefined): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  const node = unwrapStaticNode(raw);
  if (node.type === "ArrayExpression" && Array.isArray(node.elements)) {
    const items: string[] = [];
    for (const el of node.elements) {
      if (!isAstNode(el)) continue;
      const value = getStringLiteralValue(el);
      if (value !== null && value !== "") items.push(value);
    }
    return items.length > 0 ? items : undefined;
  }
  const single = getStringLiteralValue(node);
  return single !== null && single !== "" ? [single] : undefined;
}

function collectTableDeclCalls(
  program: ProgramNode | null,
  tableIdByVar: Map<string, TableIdLookupEntry>,
): RawParsedTableDecl[] {
  const decls: RawParsedTableDecl[] = [];
  if (program === null) return decls;

  const visit = (node: unknown, boundVarName?: string): void => {
    if (!isAstNode(node)) return;

    if (node.type === "VariableDeclarator") {
      const id = node.id;
      const name =
        isAstNode(id) && id.type === "Identifier" && typeof id.name === "string"
          ? id.name
          : undefined;
      if (isAstNode(node.init)) {
        visit(node.init, name);
      }
      return;
    }

    if (node.type === "CallExpression" && isAstNode(node.callee) && Array.isArray(node.arguments)) {
      const callee = unwrapStaticNode(node.callee);
      if (
        callee.type === "Identifier" &&
        (callee.name === "defineTable" || callee.name === "defineConstantsTable")
      ) {
        const callKind = callee.name === "defineConstantsTable" ? "constants" : "table";
        const firstArg = isAstNode(node.arguments[0]) ? node.arguments[0] : undefined;
        const tableName = getStringLiteralValue(firstArg);
        if (tableName !== null && tableName !== "") {
          const secondArg = isAstNode(node.arguments[1]) ? node.arguments[1] : undefined;
          if (callKind === "table" && secondArg === undefined) {
            return;
          }
          const topLevelProps = extractObjectTopLevelProps(secondArg);
          const rawTypeName = getStringLiteralValue(topLevelProps.get("typeName")) ?? undefined;
          const typeName =
            rawTypeName !== undefined &&
            TS_IDENTIFIER.test(rawTypeName) &&
            !RESERVED_IDENTIFIERS.has(rawTypeName)
              ? rawTypeName
              : undefined;
          const baseName = typeName ?? toSafeTableTypeBase(tableName);
          const upper = toSafeUpperSnakeTable(baseName);
          const idTypeName = `${baseName}Id`;
          const keyTypeName = `${baseName}Key`;
          const keyInputTypeName = `${baseName}KeyInput`;
          const groupKeyTypeName = `${baseName}GroupKey`;
          const valuesTypeName = `${baseName}Values`;
          const rowTypeName = `${baseName}Row`;
          const idsConstName = `${upper}_IDS`;
          const keysConstName = `${upper}_KEYS`;
          if (boundVarName !== undefined) {
            tableIdByVar.set(boundVarName, { tableName, idTypeName });
          }
          decls.push({
            kind: callKind,
            varName: boundVarName,
            tableName,
            typeName,
            idTypeName,
            keyTypeName,
            keyInputTypeName,
            groupKeyTypeName,
            valuesTypeName,
            rowTypeName,
            idsConstName,
            keysConstName,
            topLevelProps,
          });
          return;
        }
      }
    }

    if (
      node.type === "ParenthesizedExpression" ||
      node.type === "TSAsExpression" ||
      node.type === "TSSatisfiesExpression" ||
      node.type === "TSNonNullExpression" ||
      node.type === "TSTypeAssertion"
    ) {
      visit(node.expression, boundVarName);
      return;
    }

    for (const [key, value] of Object.entries(node)) {
      if (
        key === "type" ||
        key === "loc" ||
        key === "start" ||
        key === "end" ||
        key === "leadingComments" ||
        key === "trailingComments" ||
        key === "innerComments" ||
        key === "extra"
      ) {
        continue;
      }
      if (Array.isArray(value)) {
        for (const item of value) {
          if (isAstNode(item)) visit(item);
        }
      } else if (isAstNode(value)) {
        visit(value);
      }
    }
  };

  visit(program as unknown as AstNode);
  return decls;
}

/**
 * Statically extracts `defineTable("<name>", { ... })` and `defineConstantsTable("<name>", { ... })`
 * declarations from `src/tables.ts` without executing any project code, preserving exact
 * `@takten/tables` column types, addressing modes (`key`, `compositeKey`, `groupBy`, `constants`),
 * and custom `typeName` export names (`<TypeName>Id`, `<TypeName>Row`, `<TYPE_NAME>_IDS`, etc.).
 */
export function parseStaticTableSchemas(
  source: string,
  options?: ParseStaticTableSchemasOptions,
): ReadonlyMap<string, StaticTableSchema> {
  const graph = createStaticModuleGraph(source, options);
  const ctx: ResolutionContext = {
    graph,
    objectMemo: new Map(),
    arrayMemo: new Map(),
    scalarMemo: new Map(),
  };
  const tableIdByVar = new Map<string, TableIdLookupEntry>();
  const decls = collectTableDeclCalls(graph.entryMod.program, tableIdByVar);

  const mutableSchemas = new Map<
    string,
    {
      readonly schema: Omit<StaticTableSchema, "columns"> & {
        readonly columns: Map<string, TableColumnSchema>;
      };
      readonly refTargets: Map<string, string>;
    }
  >();

  for (const decl of decls) {
    const budget: ResolutionBudget = { remaining: MAX_STATIC_RESOLUTION_STEPS };
    const baseFields = {
      name: decl.tableName,
      typeName: decl.typeName,
      idTypeName: decl.idTypeName,
      keyTypeName: decl.keyTypeName,
      keyInputTypeName: decl.keyInputTypeName,
      groupKeyTypeName: decl.groupKeyTypeName,
      valuesTypeName: decl.valuesTypeName,
      rowTypeName: decl.rowTypeName,
      idsConstName: decl.idsConstName,
      keysConstName: decl.keysConstName,
    };

    if (decl.kind === "constants") {
      const keyColumn = getStringLiteralValue(decl.topLevelProps.get("keyColumn")) ?? "id";
      const valueColumn = getStringLiteralValue(decl.topLevelProps.get("valueColumn")) ?? "value";
      const hasExplicitTypeCol = decl.topLevelProps.has("typeColumn");
      const hasUnits = decl.topLevelProps.has("units");
      const explicitTypeCol = hasExplicitTypeCol
        ? (getStringLiteralValue(decl.topLevelProps.get("typeColumn")) ?? undefined)
        : undefined;
      const typeColumn = hasExplicitTypeCol ? explicitTypeCol : hasUnits ? "unit" : undefined;
      const devNoteColumn =
        getStringLiteralValue(decl.topLevelProps.get("devNoteColumn")) ?? undefined;

      let unitsMap: Map<string, TableColumnSchema> | undefined;
      if (hasUnits) {
        const rawUnits = decl.topLevelProps.get("units")!;
        const resolvedUnits = resolveObjectPropsNode(
          rawUnits,
          ctx,
          graph.entryMod,
          new Set(),
          0,
          budget,
        );
        if (resolvedUnits !== null) {
          const parsedUnits = new Map<string, TableColumnSchema>();
          for (const [unitName, prop] of resolvedUnits.props) {
            const parsedCol = parseStaticColumnCallInternal(
              prop.valueNode,
              decl.tableName,
              tableIdByVar,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (parsedCol !== null) parsedUnits.set(unitName, parsedCol.column);
          }
          if (
            parsedUnits.size > 0 &&
            resolvedUnits.complete &&
            parsedUnits.size === resolvedUnits.props.size
          ) {
            unitsMap = parsedUnits;
          }
        }
      }

      const rawValue = decl.topLevelProps.get("value");
      const valueDef =
        rawValue !== undefined
          ? parseStaticColumnCallInternal(
              rawValue,
              decl.tableName,
              tableIdByVar,
              ctx,
              graph.entryMod,
              new Set(),
              0,
              budget,
            )?.column
          : undefined;

      let entriesMap: Map<string, StaticConstantEntryRule> | undefined;
      if (decl.topLevelProps.has("entries")) {
        const rawEntries = decl.topLevelProps.get("entries")!;
        const resolvedEntries = resolveObjectPropsNode(
          rawEntries,
          ctx,
          graph.entryMod,
          new Set(),
          0,
          budget,
        );
        if (resolvedEntries !== null) {
          const parsedEntries = new Map<string, StaticConstantEntryRule>();
          for (const [entryKey, prop] of resolvedEntries.props) {
            const unitName = resolveStringScalarNode(
              prop.valueNode,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (unitName !== null) {
              parsedEntries.set(entryKey, { kind: "unit", unit: unitName });
              continue;
            }
            const entryCol = parseStaticColumnCallInternal(
              prop.valueNode,
              decl.tableName,
              tableIdByVar,
              ctx,
              prop.mod,
              new Set(),
              0,
              budget,
            );
            if (entryCol !== null) {
              parsedEntries.set(entryKey, { kind: "column", column: entryCol.column });
            }
          }
          if (parsedEntries.size > 0) entriesMap = parsedEntries;
        }
      }

      const hasEntries = decl.topLevelProps.has("entries");
      const effectiveUnits =
        unitsMap ??
        (!hasUnits && (typeColumn !== undefined || hasEntries)
          ? BUILTIN_CONSTANT_UNIT_TYPES
          : undefined);
      const inferredValueType = (() => {
        if (valueDef !== undefined) return valueDef.tsType;
        if (typeColumn === undefined && !hasEntries) return "number";
        if (unitsMap !== undefined) {
          const types = [...new Set([...unitsMap.values()].map((u) => u.tsType))];
          if (types.length > 0) return types.join(" | ");
        }
        return "number | boolean | string";
      })();

      const columns = new Map<string, TableColumnSchema>();
      columns.set(keyColumn, { tsType: "RowId", isIdColumn: true });
      columns.set(valueColumn, { tsType: inferredValueType });
      if (typeColumn !== undefined) {
        const unitKeys =
          effectiveUnits !== undefined && effectiveUnits.size > 0
            ? [...effectiveUnits.keys()].map((k) => JSON.stringify(k)).join(" | ")
            : "string";
        columns.set(typeColumn, { tsType: unitKeys });
      }
      if (devNoteColumn !== undefined) {
        columns.set(devNoteColumn, { tsType: "never", devNote: true });
      }
      mutableSchemas.set(decl.tableName, {
        schema: {
          ...baseFields,
          mode: {
            kind: "constants",
            keyColumn,
            valueColumn,
            ...(typeColumn !== undefined ? { typeColumn } : {}),
          },
          columns,
          constants: {
            hasExplicitUnits: hasUnits,
            ...(unitsMap !== undefined ? { units: unitsMap } : {}),
            ...(valueDef !== undefined ? { valueDef } : {}),
            ...(entriesMap !== undefined ? { entries: entriesMap } : {}),
          },
        },
        refTargets: new Map(),
      });
      continue;
    }

    const colsRaw = decl.topLevelProps.get("columns");
    if (colsRaw === undefined) continue;
    const resolvedCols = resolveObjectPropsNode(colsRaw, ctx, graph.entryMod, new Set(), 0, budget);
    if (resolvedCols === null) continue;
    const columns = new Map<string, TableColumnSchema>();
    const refTargets = new Map<string, string>();
    for (const [key, prop] of resolvedCols.props) {
      const parsedCol = parseStaticColumnCallInternal(
        prop.valueNode,
        decl.tableName,
        tableIdByVar,
        ctx,
        prop.mod,
        new Set(),
        0,
        budget,
      );
      if (parsedCol !== null) {
        columns.set(key, parsedCol.column);
        if (parsedCol.refTargetTable !== undefined) {
          refTargets.set(key, parsedCol.refTargetTable);
        }
      }
    }
    if (resolvedCols.complete && columns.size === 0) continue;

    const groupCols = parseStringOrArrayOption(decl.topLevelProps.get("groupBy"));
    const keyCols = parseStringOrArrayOption(decl.topLevelProps.get("key"));
    let mode: StaticTableMode;
    if (groupCols !== undefined) {
      mode = { kind: "groupBy", columns: groupCols as readonly [string, ...string[]] };
    } else if (keyCols !== undefined) {
      mode =
        keyCols.length === 1
          ? { kind: "key", column: keyCols[0]! }
          : {
              kind: "compositeKey",
              columns: keyCols as readonly [string, string, ...string[]],
            };
    } else {
      mode = { kind: "key", column: "id" };
    }

    mutableSchemas.set(decl.tableName, {
      schema: {
        ...baseFields,
        mode,
        columns,
      },
      refTargets,
    });
  }

  // Propagate `isIntScalar` transitively across `col.ref(() => target)` columns (cycle-guarded).
  const isTableIntKey = (tableName: string, visiting = new Set<string>()): boolean => {
    if (visiting.has(tableName)) return false;
    const entry = mutableSchemas.get(tableName);
    if (entry === undefined || entry.schema.mode.kind !== "key") return false;
    const keyColName = entry.schema.mode.column;
    const keyCol = entry.schema.columns.get(keyColName);
    if (keyCol === undefined) return false;
    if (keyCol.isIntScalar === true) return true;
    const targetTable = entry.refTargets.get(keyColName);
    if (targetTable === undefined) return false;
    visiting.add(tableName);
    return isTableIntKey(targetTable, visiting);
  };

  for (const [, entry] of mutableSchemas) {
    for (const [colName, targetTable] of entry.refTargets) {
      if (!isTableIntKey(targetTable)) continue;
      const existing = entry.schema.columns.get(colName);
      if (existing !== undefined && existing.isIntScalar !== true) {
        entry.schema.columns.set(colName, { ...existing, isIntScalar: true });
      }
    }
  }

  const schemas = new Map<string, StaticTableSchema>();
  for (const [name, entry] of mutableSchemas) {
    schemas.set(name, entry.schema);
  }
  return schemas;
}
