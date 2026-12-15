import { Predicate, Schema } from "effect";

import { compareCodeUnit } from "../pathPolicy";
import {
  LINT_SCOPES,
  LINT_SEVERITIES,
  type LintDiagnostic,
  type LintFinding,
  type LintLocation,
  type LintRule,
  type LintRuleDefinition,
  type LintScope,
  type LintSeverity,
} from "./types";

const VALID_SCOPES: ReadonlySet<string> = new Set(LINT_SCOPES);
const VALID_SEVERITIES: ReadonlySet<string> = new Set(LINT_SEVERITIES);

/** Raised when a `defineLintRule` definition or returned finding violates the diagnostic contract. */
export class LintRuleValidationError extends Schema.TaggedError<LintRuleValidationError>()(
  "LintRuleValidationError",
  {
    ruleId: Schema.String,
    message: Schema.String,
  },
) {}

/** Normalizes a project-relative file path to POSIX slashes without a leading `./`. */
export function normalizeLintFilePath(file: string): string {
  const posix = file.replaceAll("\\", "/").replace(/^(?:\.\/)+/, "");
  return posix.length > 0 ? posix : ".";
}

function assertNonEmptyText(ruleId: string, field: string, value: unknown): string {
  if (!Predicate.isString(value) || value.trim().length === 0) {
    throw new LintRuleValidationError({
      ruleId,
      message: `[lint] rule "${ruleId}" emitted invalid finding: "${field}" must be a non-empty string`,
    });
  }
  return value;
}

function normalizeLocation(ruleId: string, raw: LintLocation): LintLocation {
  if (!Predicate.isObject(raw) || Array.isArray(raw)) {
    throw new LintRuleValidationError({
      ruleId,
      message: `[lint] rule "${ruleId}" emitted invalid finding: "location" must be an object`,
    });
  }
  const file = normalizeLintFilePath(assertNonEmptyText(ruleId, "location.file", raw.file));
  return {
    file,
    ...(Predicate.isString(raw.entity) && raw.entity.length > 0 ? { entity: raw.entity } : {}),
    ...(Predicate.isString(raw.component) && raw.component.length > 0
      ? { component: raw.component }
      : {}),
    ...(Predicate.isString(raw.field) && raw.field.length > 0 ? { field: raw.field } : {}),
    ...(Predicate.isString(raw.path) && raw.path.length > 0 ? { path: raw.path } : {}),
    ...(Predicate.isNumber(raw.line) && Number.isInteger(raw.line) ? { line: raw.line } : {}),
    ...(Predicate.isNumber(raw.column) && Number.isInteger(raw.column)
      ? { column: raw.column }
      : {}),
    ...(Predicate.isString(raw.table) && raw.table.length > 0 ? { table: raw.table } : {}),
    ...(Predicate.isNumber(raw.row) && Number.isInteger(raw.row) ? { row: raw.row } : {}),
    ...(Predicate.isString(raw.rowId) && raw.rowId.length > 0 ? { rowId: raw.rowId } : {}),
    ...(Predicate.isString(raw.columnName) && raw.columnName.length > 0
      ? { columnName: raw.columnName }
      : {}),
  };
}

/**
 * Defines a content lint rule compatible with `@takten/tools-host` plugin registration (`LintServiceKey`).
 * Validates rule metadata at definition time so invalid rules fail fast with explicit context.
 */
export function defineLintRule<S extends LintScope>(
  definition: LintRuleDefinition<S>,
): LintRule<S> {
  if (!Predicate.isObject(definition) || Array.isArray(definition)) {
    throw new LintRuleValidationError({
      ruleId: "<unknown>",
      message: "[lint] defineLintRule expects an options object",
    });
  }
  const id = Predicate.isString(definition.id) ? definition.id.trim() : "";
  if (id.length === 0) {
    throw new LintRuleValidationError({
      ruleId: String(definition.id ?? ""),
      message: "[lint] defineLintRule requires a non-empty string `id`",
    });
  }
  if (!Predicate.isString(definition.scope) || !VALID_SCOPES.has(definition.scope)) {
    throw new LintRuleValidationError({
      ruleId: id,
      message: `[lint] rule "${id}" has invalid scope ${JSON.stringify(definition.scope)}; expected one of ${LINT_SCOPES.join(", ")}`,
    });
  }
  if (typeof definition.check !== "function") {
    throw new LintRuleValidationError({
      ruleId: id,
      message: `[lint] rule "${id}" requires a \`check\` function`,
    });
  }
  if (definition.fix !== undefined && typeof definition.fix !== "function") {
    throw new LintRuleValidationError({
      ruleId: id,
      message: `[lint] rule "${id}" \`fix\` must be a function when provided`,
    });
  }

  return Object.freeze({
    id,
    scope: definition.scope,
    check: definition.check,
    ...(definition.fix !== undefined ? { fix: definition.fix } : {}),
  });
}

/** Validates and stamps a raw rule finding into a canonical `LintDiagnostic` envelope. */
export function normalizeLintDiagnostic(
  rule: Pick<LintRule, "id" | "scope">,
  finding: LintFinding,
): LintDiagnostic {
  if (!Predicate.isObject(finding) || Array.isArray(finding)) {
    throw new LintRuleValidationError({
      ruleId: rule.id,
      message: `[lint] rule "${rule.id}" emitted non-object finding`,
    });
  }
  const code = assertNonEmptyText(rule.id, "code", finding.code);
  const message = assertNonEmptyText(rule.id, "message", finding.message);
  const contract = assertNonEmptyText(rule.id, "contract", finding.contract);
  const remediation = assertNonEmptyText(rule.id, "remediation", finding.remediation);
  const severity: LintSeverity =
    Predicate.isString(finding.severity) && VALID_SEVERITIES.has(finding.severity)
      ? finding.severity
      : (() => {
          throw new LintRuleValidationError({
            ruleId: rule.id,
            message: `[lint] rule "${rule.id}" emitted invalid severity ${JSON.stringify(finding.severity)}`,
          });
        })();
  const scope: LintScope =
    finding.scope === undefined
      ? rule.scope
      : Predicate.isString(finding.scope) && VALID_SCOPES.has(finding.scope)
        ? finding.scope
        : (() => {
            throw new LintRuleValidationError({
              ruleId: rule.id,
              message: `[lint] rule "${rule.id}" emitted invalid scope ${JSON.stringify(finding.scope)}`,
            });
          })();
  const ruleId =
    finding.ruleId === undefined ? rule.id : assertNonEmptyText(rule.id, "ruleId", finding.ruleId);
  const location = normalizeLocation(rule.id, finding.location);

  let fix = finding.fix;
  if (fix !== undefined) {
    if (!Predicate.isObject(fix) || Array.isArray(fix)) {
      throw new LintRuleValidationError({
        ruleId: rule.id,
        message: `[lint] rule "${rule.id}" emitted invalid finding.fix (expected object)`,
      });
    }
    const description = assertNonEmptyText(rule.id, "fix.description", fix.description);
    fix = {
      description,
      ...(Predicate.isString(fix.command) && fix.command.length > 0
        ? { command: fix.command }
        : {}),
      ...(Predicate.isObject(fix.payload) && !Array.isArray(fix.payload)
        ? { payload: fix.payload }
        : {}),
    };
  }

  return {
    code,
    ruleId,
    severity,
    scope,
    message,
    location,
    contract,
    remediation,
    ...(fix !== undefined ? { fix } : {}),
  };
}

/** Deterministic total ordering over diagnostics (`file -> code -> entity -> component -> field -> path -> ruleId -> message`). */
export function compareLintDiagnostics(a: LintDiagnostic, b: LintDiagnostic): number {
  return (
    compareCodeUnit(a.location.file, b.location.file) ||
    compareCodeUnit(a.code, b.code) ||
    compareCodeUnit(a.location.entity ?? "", b.location.entity ?? "") ||
    compareCodeUnit(a.location.component ?? "", b.location.component ?? "") ||
    compareCodeUnit(a.location.field ?? "", b.location.field ?? "") ||
    compareCodeUnit(a.location.path ?? "", b.location.path ?? "") ||
    compareCodeUnit(a.ruleId, b.ruleId) ||
    compareCodeUnit(a.severity, b.severity) ||
    compareCodeUnit(a.message, b.message)
  );
}

/** Returns a deterministically sorted copy of `diagnostics`. */
export function sortLintDiagnostics(diagnostics: readonly LintDiagnostic[]): LintDiagnostic[] {
  return [...diagnostics].sort(compareLintDiagnostics);
}

/** Formats a diagnostic envelope for human-readable CLI/editor output. */
export function formatLintDiagnostic(diagnostic: LintDiagnostic): string {
  const loc = diagnostic.location;
  const placeParts = [loc.file];
  if (loc.entity !== undefined) placeParts.push(`#${loc.entity}`);
  if (loc.component !== undefined) placeParts.push(`.${loc.component}`);
  if (loc.field !== undefined) placeParts.push(`.${loc.field}`);
  const place = placeParts.join("");
  const lines = [
    `${diagnostic.severity} [${diagnostic.code}] (${diagnostic.ruleId}) ${place}: ${diagnostic.message}`,
    `  contract: ${diagnostic.contract}`,
    `  remediation: ${diagnostic.remediation}`,
  ];
  if (diagnostic.fix !== undefined) {
    lines.push(`  fix: ${diagnostic.fix.description}`);
  }
  return lines.join("\n");
}
