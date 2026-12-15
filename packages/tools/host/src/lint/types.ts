import { type Effect, Schema } from "effect";

import type { Project } from "../project";

/** Target domain of a content lint rule. */
export type LintScope = "scene" | "prefab" | "tables" | "project";

/** Diagnostic severity levels matching `@takten/tools-host` `Problem`. */
export type LintSeverity = "error" | "warning" | "info";

export const LINT_SCOPES = ["scene", "prefab", "tables", "project"] as const;
export const LINT_SEVERITIES = ["error", "warning", "info"] as const;

/** Location of a lint diagnostic inside a project file. */
export const lintLocationSchema = Schema.Struct({
  file: Schema.String,
  entity: Schema.optionalKey(Schema.String),
  component: Schema.optionalKey(Schema.String),
  field: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
  table: Schema.optionalKey(Schema.String),
  row: Schema.optionalKey(Schema.Int),
  rowId: Schema.optionalKey(Schema.String),
  columnName: Schema.optionalKey(Schema.String),
});

export type LintLocation = (typeof lintLocationSchema)["Type"];

/** Machine- and human-readable remediation hint attached to a diagnostic. */
export const lintDiagnosticFixSchema = Schema.Struct({
  description: Schema.String,
  command: Schema.optionalKey(Schema.String),
  payload: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
});

export type LintDiagnosticFix = (typeof lintDiagnosticFixSchema)["Type"];

/** Structured diagnostic envelope shared by built-in and plugin-defined content lint rules. */
export const lintDiagnosticSchema = Schema.Struct({
  code: Schema.String,
  ruleId: Schema.String,
  severity: Schema.Literals(["error", "warning", "info"]),
  scope: Schema.Literals(["scene", "prefab", "tables", "project"]),
  message: Schema.String,
  location: lintLocationSchema,
  contract: Schema.String,
  remediation: Schema.String,
  fix: Schema.optionalKey(lintDiagnosticFixSchema),
});

export type LintDiagnostic = (typeof lintDiagnosticSchema)["Type"];

/** Finding returned by a rule's `check` callback; `ruleId` and `scope` default to the rule's metadata. */
export interface LintFinding {
  readonly code: string;
  readonly severity: LintSeverity;
  readonly message: string;
  readonly location: LintLocation;
  readonly contract: string;
  readonly remediation: string;
  readonly fix?: LintDiagnosticFix;
  readonly ruleId?: string;
  readonly scope?: LintScope;
}

/** Result returned by a rule's optional `fix` handler. */
export interface LintFixResult {
  readonly applied: boolean;
  readonly description: string;
  readonly filesChanged?: readonly string[];
}

export interface LintSceneIssue {
  readonly file: string;
  readonly path: string;
  readonly code?: string;
  readonly severity: "error" | "warning";
  readonly message: string;
}

export interface LintPrefabRef {
  readonly ref: string;
  readonly file: string;
  readonly entity?: string;
  readonly path: string;
}

export interface LintResolvedEntity {
  readonly id: string;
  readonly parent: string | null;
  readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly sourcePath?: string;
}

/** Parsed scene or prefab document exposed to lint rules. */
export interface LintDocumentEntry {
  /** Project-relative POSIX path, e.g. `"scenes/main.scene"`. */
  readonly file: string;
  readonly kind: "scene" | "prefab";
  /** Parsed raw JSON object when syntactically valid; `undefined` on syntax errors. */
  readonly raw: Readonly<Record<string, unknown>> | undefined;
  /** Raw JSON parse error if the file could not be parsed as JSON. */
  readonly parseError?: string;
  /** Non-finite number tokens discovered in raw JSON text (`NaN`, `Infinity`, `-Infinity`). */
  readonly nonFiniteFields: readonly {
    readonly entity?: string;
    readonly component?: string;
    readonly field?: string;
    readonly path: string;
    readonly token: string;
  }[];
  /** Resolved entities after prefab expansion and overrides. */
  readonly entities: ReadonlyMap<string, LintResolvedEntity>;
  readonly root: string | null;
  readonly prefabRefs: readonly LintPrefabRef[];
  /** Diagnostics produced by `@takten/scene` (`parseDocument` / `resolveDocument`). */
  readonly sceneIssues: readonly LintSceneIssue[];
}

export interface LintTableIssue {
  readonly table: string;
  readonly file: string;
  readonly path: string;
  readonly line?: number;
  readonly columnOffset?: number;
  readonly row?: number;
  readonly rowId?: string;
  readonly column?: string;
  readonly message: string;
}

export interface LintTableEntry {
  readonly name: string;
  readonly file: string;
  readonly exists: boolean;
  readonly rows: readonly Readonly<Record<string, unknown>>[];
}

export interface LintTablesData {
  readonly schemaFile: string;
  readonly dir: string;
  readonly schemaError?: string;
  readonly tables: readonly LintTableEntry[];
  readonly issues: readonly LintTableIssue[];
}

/** Component field metadata derived from `@takten/scene`'s `ComponentRegistry` when available. */
export interface LintComponentMeta {
  readonly name: string;
  readonly assetFields: ReadonlyMap<string, string>;
  readonly numberFields: ReadonlySet<string>;
}

/** Read-only snapshot of project content passed to lint rule `check` and `fix` handlers. */
export interface LintContext {
  readonly project: Project;
  /** Raw parsed `takten.json` object if available. */
  readonly rawConfig: Readonly<Record<string, unknown>> | undefined;
  /** All `.scene` documents keyed by project-relative POSIX path. */
  readonly scenes: ReadonlyMap<string, LintDocumentEntry>;
  /** All `.prefab` documents keyed by project-relative POSIX path. */
  readonly prefabs: ReadonlyMap<string, LintDocumentEntry>;
  /** Project-relative POSIX paths inside `project.assetsDir`. */
  readonly assets: ReadonlySet<string>;
  /** Named lists (e.g., `layer`, `bus`, `physics`) when `src/authoring.ts` was loaded. */
  readonly nameLists: Readonly<Record<string, readonly string[]>>;
  /** Named list entries mapped to their numeric index/bit index when `src/authoring.ts` was loaded. */
  readonly nameIndices: Readonly<Record<string, Readonly<Record<string, number>>>>;
  /** I/O, permission, or path-boundary issues encountered while scanning project files. */
  readonly projectIssues?: readonly { readonly file: string; readonly message: string }[];
  /** Component metadata from `ComponentRegistry` when `src/authoring.ts` was loaded. */
  readonly componentMeta: ReadonlyMap<string, LintComponentMeta>;
  /** Error encountered while loading `src/authoring.ts`, if present and broken. */
  readonly authoringError?: string;
  /** Validated table data and `@takten/tables` diagnostics when `takten.json` configures `tables`. */
  readonly tables: LintTablesData | undefined;
}

export type LintCheckResult =
  | readonly LintFinding[]
  | Promise<readonly LintFinding[]>
  | Effect.Effect<readonly LintFinding[], unknown>;

export type LintFixHandlerResult =
  | LintFixResult
  | boolean
  | void
  | Promise<LintFixResult | boolean | void>
  | Effect.Effect<LintFixResult | boolean | void, unknown>;

export interface LintRuleDefinition<S extends LintScope = LintScope> {
  readonly id: string;
  readonly scope: S;
  readonly check: (context: LintContext) => LintCheckResult;
  readonly fix?: (diagnostic: LintDiagnostic, context: LintContext) => LintFixHandlerResult;
}

export interface LintRule<S extends LintScope = LintScope> {
  readonly id: string;
  readonly scope: S;
  readonly check: (context: LintContext) => LintCheckResult;
  readonly fix?: (diagnostic: LintDiagnostic, context: LintContext) => LintFixHandlerResult;
}

export type AnyLintRule = LintRule<LintScope>;
