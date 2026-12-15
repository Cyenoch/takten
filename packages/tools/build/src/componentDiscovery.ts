import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join } from "node:path";
import { parse } from "@babel/parser";
import type { ComponentRegistry } from "@takten/scene";
import { ProblemError, type Project } from "@takten/tools-host";

import {
  DiscoveredComponentError,
  mergeDiscoveredComponents,
  type DiscoveredComponentRuntimeEntry,
} from "./registerDiscovered";

export type { DiscoveredComponentRuntimeEntry } from "./registerDiscovered";

/** One exported `defineComponent` or `defineTag` declaration discovered in a project source file. */
export interface DiscoveredComponentExport {
  /** Exported symbol name in the module (`"default"` for default exports). */
  readonly exportName: string;
  /** Static component name when the first argument is a literal string. */
  readonly componentName?: string;
}

/** A project source file under `src/` that exports at least one `defineComponent` or `defineTag` declaration. */
export interface DiscoveredComponentFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly exports: readonly DiscoveredComponentExport[];
}

/** Runtime entry evaluated from a discovered export inside the authoring bundle. */

type BabelFile = ReturnType<typeof parse>;
type Statement = BabelFile["program"]["body"][number];
type Expression = Extract<
  Extract<Statement, { type: "ExpressionStatement" }>["expression"],
  { type: string }
>;

const SOURCE_FILE_RE = /\.tsx?$/;
const EXCLUDED_SOURCE_RE = /(?:\.d|\.test|\.spec)\.tsx?$/;

interface DefineCall {
  readonly kind: "component" | "tag";
  readonly componentName?: string;
}

function unwrapExpression(node: Expression): Expression {
  let current = node;
  while (
    current.type === "TSAsExpression" ||
    current.type === "TSSatisfiesExpression" ||
    current.type === "TSTypeAssertion" ||
    current.type === "TSNonNullExpression" ||
    current.type === "ParenthesizedExpression"
  ) {
    current = current.expression;
  }
  return current;
}

function staticStringArg(node: unknown): string | undefined {
  if (!node || typeof node !== "object") return undefined;
  const arg = node as {
    readonly type?: string;
    readonly value?: unknown;
    readonly expressions?: readonly unknown[];
    readonly quasis?: readonly { readonly value?: { readonly cooked?: string | null } }[];
  };
  if (arg.type === "StringLiteral" && typeof arg.value === "string") {
    return arg.value;
  }
  if (
    arg.type === "TemplateLiteral" &&
    Array.isArray(arg.expressions) &&
    arg.expressions.length === 0 &&
    Array.isArray(arg.quasis)
  ) {
    return arg.quasis[0]?.value?.cooked ?? undefined;
  }
  return undefined;
}

function exportedIdentifierName(node: {
  readonly type: string;
  readonly name?: string;
  readonly value?: string;
}): string | undefined {
  if (node.type === "Identifier") return node.name;
  if (node.type === "StringLiteral") return node.value;
  return undefined;
}

/** Parses one TS/TSX source string and returns exported `defineComponent`/`defineTag` declarations from `@takten/ecs`. */
export function parseComponentExports(
  source: string,
  relPath: string,
): readonly DiscoveredComponentExport[] {
  if (!source.includes("defineComponent") && !source.includes("defineTag")) {
    return [];
  }

  let ast: BabelFile;
  try {
    ast = parse(source, {
      sourceType: "module",
      plugins: relPath.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
    });
  } catch (error) {
    const syntax = error as {
      readonly message?: string;
      readonly loc?: { readonly line: number; readonly column: number };
    };
    const message = syntax.message ?? String(error);
    throw new ProblemError(`[authoring] ${relPath}: ${message}`, [
      {
        severity: "error",
        code: "authoring",
        file: relPath,
        ...(syntax.loc !== undefined && {
          line: syntax.loc.line,
          column: syntax.loc.column + 1,
        }),
        message,
      },
    ]);
  }

  const ecsBindings = new Map<string, "defineComponent" | "defineTag">();
  const ecsNamespaces = new Set<string>();

  for (const stmt of ast.program.body) {
    if (stmt.type !== "ImportDeclaration") continue;
    if (stmt.importKind === "type" || stmt.source.value !== "@takten/ecs") continue;
    for (const spec of stmt.specifiers) {
      if (spec.type === "ImportNamespaceSpecifier") {
        ecsNamespaces.add(spec.local.name);
        continue;
      }
      if (spec.type === "ImportSpecifier" && spec.importKind !== "type") {
        const imported = exportedIdentifierName(spec.imported);
        if (imported === "defineComponent" || imported === "defineTag") {
          ecsBindings.set(spec.local.name, imported);
        }
      }
    }
  }

  if (ecsBindings.size === 0 && ecsNamespaces.size === 0) {
    return [];
  }

  const matchDefineCall = (rawExpr: Expression): DefineCall | undefined => {
    const expr = unwrapExpression(rawExpr);
    if (expr.type !== "CallExpression") return undefined;
    let kind: "component" | "tag" | undefined;
    if (expr.callee.type === "Identifier") {
      const bound = ecsBindings.get(expr.callee.name);
      if (bound === "defineComponent") kind = "component";
      else if (bound === "defineTag") kind = "tag";
    } else if (
      expr.callee.type === "MemberExpression" &&
      !expr.callee.computed &&
      expr.callee.object.type === "Identifier" &&
      ecsNamespaces.has(expr.callee.object.name) &&
      expr.callee.property.type === "Identifier"
    ) {
      if (expr.callee.property.name === "defineComponent") kind = "component";
      else if (expr.callee.property.name === "defineTag") kind = "tag";
    }
    if (kind === undefined) return undefined;
    const componentName = staticStringArg(expr.arguments[0]);
    return componentName !== undefined ? { kind, componentName } : { kind };
  };

  const localBindings = new Map<string, DefineCall>();
  const discovered: DiscoveredComponentExport[] = [];
  const seenExports = new Set<string>();

  const recordExport = (exportName: string, call: DefineCall) => {
    if (seenExports.has(exportName)) return;
    seenExports.add(exportName);
    discovered.push(
      call.componentName !== undefined
        ? { exportName, componentName: call.componentName }
        : { exportName },
    );
  };

  // Pass 1: collect all top-level `defineComponent`/`defineTag` variable bindings
  // so forward-declared exports (`export { X }; const X = defineComponent(...)`) resolve cleanly.
  for (const stmt of ast.program.body) {
    const varDecl =
      stmt.type === "VariableDeclaration"
        ? stmt
        : stmt.type === "ExportNamedDeclaration" &&
            stmt.source == null &&
            stmt.exportKind !== "type" &&
            stmt.declaration?.type === "VariableDeclaration"
          ? stmt.declaration
          : undefined;
    if (!varDecl) continue;
    for (const declarator of varDecl.declarations) {
      if (declarator.id.type !== "Identifier" || declarator.init == null) continue;
      const call = matchDefineCall(declarator.init);
      if (call) localBindings.set(declarator.id.name, call);
    }
  }

  // Pass 2: resolve all named and default exports against collected bindings and inline calls.
  for (const stmt of ast.program.body) {
    if (stmt.type === "ExportNamedDeclaration") {
      if (stmt.source != null || stmt.exportKind === "type") continue;
      if (stmt.declaration?.type === "VariableDeclaration") {
        for (const declarator of stmt.declaration.declarations) {
          if (declarator.id.type !== "Identifier") continue;
          const bound = localBindings.get(declarator.id.name);
          if (bound) recordExport(declarator.id.name, bound);
        }
        continue;
      }
      for (const spec of stmt.specifiers) {
        if (spec.type !== "ExportSpecifier" || spec.exportKind === "type") continue;
        if (spec.local.type !== "Identifier") continue;
        const bound = localBindings.get(spec.local.name);
        if (!bound) continue;
        const exportName = exportedIdentifierName(spec.exported);
        if (exportName !== undefined) recordExport(exportName, bound);
      }
      continue;
    }
    if (stmt.type === "ExportDefaultDeclaration") {
      const decl = stmt.declaration;
      if (
        decl.type !== "FunctionDeclaration" &&
        decl.type !== "ClassDeclaration" &&
        decl.type !== "TSDeclareFunction"
      ) {
        const unwrapped = unwrapExpression(decl as Expression);
        if (unwrapped.type === "Identifier") {
          const bound = localBindings.get(unwrapped.name);
          if (bound) recordExport("default", bound);
        } else {
          const call = matchDefineCall(unwrapped);
          if (call) recordExport("default", call);
        }
      }
    }
  }

  return discovered;
}

/**
 * Scans `src/` (excluding `src/authoring.ts`, test/spec files, `.d.ts`, `node_modules`, and dot-folders)
 * for exported `defineComponent(...)` and `defineTag(...)` declarations.
 */
export function discoverComponentFiles(project: Project): readonly DiscoveredComponentFile[] {
  const srcRoot = join(project.root, "src");
  if (!existsSync(srcRoot)) return [];

  const found: DiscoveredComponentFile[] = [];
  const visit = (folder: string) => {
    const dir = folder === "" ? srcRoot : join(srcRoot, folder);
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const subRel = `${folder}${entry.name}`;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "dist") {
          visit(`${subRel}/`);
        }
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_FILE_RE.test(entry.name) || EXCLUDED_SOURCE_RE.test(entry.name)) continue;
      if (subRel === "authoring.ts") continue;

      const absPath = join(srcRoot, subRel);
      const relPath = `src/${subRel}`;
      const exports = parseComponentExports(readFileSync(absPath, "utf8"), relPath);
      if (exports.length > 0) {
        found.push({ absPath, relPath, exports });
      }
    }
  };

  visit("");
  found.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return found;
}

/**
 * Merges auto-discovered ECS component/tag definitions into `registry`.
 * Duplicate references to the identical definition object are ignored (e.g. re-exports or legacy
 * `src/authoring.ts` entries), while distinct definitions sharing a component name fail explicitly.
 */
export function registerDiscoveredComponents(
  registry: ComponentRegistry,
  entries: readonly DiscoveredComponentRuntimeEntry[],
  authoredSource?: string,
): void {
  try {
    mergeDiscoveredComponents(registry, entries, authoredSource);
  } catch (error) {
    if (error instanceof DiscoveredComponentError) {
      throw new ProblemError(
        `[authoring] ${error.file}: ${error.message}`,
        [
          {
            severity: "error",
            code: "authoring",
            file: error.file,
            message: error.message,
            ...(error.fix !== undefined && { fix: error.fix }),
          },
        ],
        { cause: error },
      );
    }
    throw error;
  }
}
