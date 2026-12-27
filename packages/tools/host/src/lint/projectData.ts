import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { Cause, Effect, Exit, Option, Result } from "effect";

import { extractMessageParamContract } from "../contentMapper/protocol";
import { bundleProjectModule, ProjectPluginError } from "../effectProject";
import { enginePackages } from "../enginePackages";
import { parseJsonc } from "../jsonc";
import {
  checkProjectPath,
  compareCodeUnit,
  isPlainRecord,
  MAX_CODE_FILE_BYTES,
  readRegularFileUtf8,
} from "../pathPolicy";
import { configFile, loadProject, type Project } from "../project";
import type {
  LintComponentMeta,
  LintContext,
  LintDocumentEntry,
  LintPrefabRef,
  LintResolvedEntity,
  LintSceneIssue,
  LintTableEntry,
  LintTableIssue,
  LintTablesData,
} from "./types";

const IGNORED_DIR_NAMES = new Set(["node_modules", "dist", ".takten", ".git"]);
const NON_FILE_ASSET_KINDS = new Set(["string", "part", "sequence"]);
const RESERVED_ENTITY_KEYS = new Set(["parent", "prefab", "overrides", "added", "removed"]);

interface SceneModuleLike {
  readonly parseDocument: (text: string, file: string, registry: ComponentRegistryLike) => unknown;
  readonly resolveDocument: (
    documents: ReadonlyMap<string, unknown>,
    registry: ComponentRegistryLike,
    file: string,
  ) => {
    readonly file: string;
    readonly entities: ReadonlyMap<
      string,
      {
        readonly id: string;
        readonly parent: string | null;
        readonly components: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
      }
    >;
    readonly root: string | null;
    readonly diagnostics: readonly {
      readonly file: string;
      readonly path: string;
      readonly code: string;
      readonly severity: "error" | "warning";
      readonly message: string;
    }[];
  };
}

interface ComponentRegistryLike {
  readonly nameLists?: Readonly<
    Record<string, readonly string[] | Readonly<Record<string, number>>>
  >;
  list(): readonly {
    readonly name: string;
    readonly fields: ReadonlyMap<
      string,
      {
        readonly kind: string;
        readonly asset?: string;
        readonly item?: { readonly kind: string; readonly asset?: string };
      }
    >;
  }[];
}

interface DatabaseDefLike {
  readonly dir: string;
  readonly tableList: readonly {
    readonly name: string;
    readonly columnNames: readonly string[];
    readonly columns: Readonly<
      Record<
        string,
        {
          readonly kind: string;
          readonly assetKind?: string;
          readonly item?: { readonly kind: string; readonly assetKind?: string };
        }
      >
    >;
  }[];
  readonly tables: Readonly<Record<string, unknown>>;
}

interface TablesSchemaModuleLike {
  readonly parseTableCsvToData: (table: unknown, text: string, file: string) => unknown;
  readonly validateDatabase: (
    db: DatabaseDefLike,
    dataByTable: Readonly<Record<string, unknown>>,
    context?: {
      readonly dir?: string;
      readonly filesByTable?: Readonly<Record<string, string>>;
      readonly messageContracts?: Readonly<Record<string, Readonly<Record<string, string>>>>;
      readonly assets?: Readonly<Record<string, ReadonlySet<string>>>;
    },
  ) => readonly LintTableIssue[];
  readonly orderedTableEntries: (data: unknown) => readonly {
    readonly row: Readonly<Record<string, unknown>>;
  }[];
}

function isDocumentErrorLike(error: unknown): error is Error & {
  readonly issues: readonly {
    readonly file: string;
    readonly path: string;
    readonly message: string;
  }[];
} {
  return (
    error instanceof Error &&
    error.name === "DocumentError" &&
    "issues" in error &&
    Array.isArray((error as { readonly issues?: unknown }).issues)
  );
}

function isTableValidationErrorLike(
  error: unknown,
): error is Error & { readonly issues: readonly LintTableIssue[] } {
  return (
    error instanceof Error &&
    error.name === "TableValidationError" &&
    "issues" in error &&
    Array.isArray((error as { readonly issues?: unknown }).issues)
  );
}

function isDatabaseDef(value: unknown): value is DatabaseDefLike {
  return (
    isPlainRecord(value) &&
    typeof value["dir"] === "string" &&
    "tables" in value &&
    Array.isArray(value["tableList"])
  );
}

function isComponentRegistryLike(value: unknown): value is ComponentRegistryLike {
  return isPlainRecord(value) && typeof (value as { list?: unknown }).list === "function";
}

function toPosixRelative(fromDir: string, toPath: string): string {
  return relative(fromDir, toPath).replaceAll("\\", "/");
}

function isInsideRealDir(realRoot: string, candidateRealPath: string): boolean {
  const rel = relative(realRoot, candidateRealPath);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function formatExitFailure(cause: Cause.Cause<unknown>): string {
  const typed = Cause.findErrorOption(cause);
  const err = Option.isSome(typed) ? typed.value : Cause.squash(cause);
  if (err instanceof ProjectPluginError || err instanceof Error) {
    return err.message;
  }
  return String(err);
}

interface ScannedProjectIssue {
  readonly file: string;
  readonly message: string;
}

function scanSafeFiles(
  scanRoot: string,
  projectRoot: string,
  suffix: string | null,
  issues: ScannedProjectIssue[],
): string[] {
  const rootStat = lstatSync(scanRoot, { throwIfNoEntry: false });
  if (rootStat === undefined) return [];

  const realProjectRoot = realpathSync(resolve(projectRoot));
  if (rootStat.isSymbolicLink()) {
    try {
      const realScan = realpathSync(scanRoot);
      if (!isInsideRealDir(realProjectRoot, realScan)) {
        issues.push({
          file: toPosixRelative(projectRoot, scanRoot) || ".",
          message: "refuses symbolic link directory outside project root",
        });
        return [];
      }
    } catch (error) {
      issues.push({
        file: toPosixRelative(projectRoot, scanRoot) || ".",
        message: error instanceof Error ? error.message : String(error),
      });
      return [];
    }
  } else if (!rootStat.isDirectory()) {
    return [];
  }

  const results: string[] = [];
  const visitedDirs = new Set<string>();
  const initialStat = statSync(scanRoot, { throwIfNoEntry: false });
  if (initialStat === undefined || !initialStat.isDirectory()) return [];
  visitedDirs.add(`${initialStat.dev}:${initialStat.ino}`);

  const walk = (dir: string): void => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
        compareCodeUnit(a.name, b.name),
      );
    } catch (error) {
      issues.push({
        file: toPosixRelative(projectRoot, dir) || ".",
        message: error instanceof Error ? error.message : String(error),
      });
      return;
    }

    for (const entry of entries) {
      const absEntry = join(dir, entry.name);
      const relRoot = toPosixRelative(projectRoot, absEntry);
      const relBase = toPosixRelative(scanRoot, absEntry);
      let entryStat;
      try {
        entryStat = lstatSync(absEntry, { throwIfNoEntry: false });
      } catch (error) {
        issues.push({
          file: relRoot,
          message: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      if (entryStat === undefined) continue;

      if (entryStat.isSymbolicLink()) {
        let realTarget: string;
        try {
          realTarget = realpathSync(absEntry);
        } catch (error) {
          issues.push({
            file: relRoot,
            message: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        if (!isInsideRealDir(realProjectRoot, realTarget)) {
          issues.push({
            file: relRoot,
            message: `symbolic link "${relRoot}" points outside project root`,
          });
          continue;
        }
        const targetStat = statSync(realTarget, { throwIfNoEntry: false });
        if (targetStat === undefined) {
          issues.push({ file: relRoot, message: `broken symbolic link "${relRoot}"` });
          continue;
        }
        if (targetStat.isDirectory()) {
          if (IGNORED_DIR_NAMES.has(entry.name)) continue;
          const dirKey = `${targetStat.dev}:${targetStat.ino}`;
          if (visitedDirs.has(dirKey)) {
            issues.push({
              file: relRoot,
              message: `symbolic link directory cycle at "${relRoot}"`,
            });
            continue;
          }
          visitedDirs.add(dirKey);
          walk(absEntry);
        } else if (targetStat.isFile()) {
          if (suffix !== null && !entry.name.endsWith(suffix)) continue;
          const checked = checkProjectPath(projectRoot, relRoot, "read");
          if (Result.isFailure(checked)) {
            issues.push({ file: relRoot, message: checked.failure.message });
          } else {
            results.push(relBase);
          }
        }
        continue;
      }

      if (entryStat.isDirectory()) {
        if (IGNORED_DIR_NAMES.has(entry.name)) continue;
        if (suffix !== null && entry.name.endsWith(suffix)) {
          issues.push({
            file: relRoot,
            message: `expected regular file for "${relRoot}", found directory`,
          });
        }
        const dirKey = `${entryStat.dev}:${entryStat.ino}`;
        if (!visitedDirs.has(dirKey)) {
          visitedDirs.add(dirKey);
          walk(absEntry);
        }
        continue;
      }

      if (entryStat.isFile()) {
        if (suffix !== null && !entry.name.endsWith(suffix)) continue;
        results.push(relBase);
      }
    }
  };

  walk(scanRoot);
  return results.sort(compareCodeUnit);
}

const NON_FINITE_SENTINEL_PREFIX = "__TAKTEN_NON_FINITE__:";

function replaceUnquotedNonFiniteTokens(text: string): {
  readonly sanitized: string;
  readonly replacedCount: number;
} {
  let out = "";
  let inString = false;
  let escaped = false;
  let replacedCount = 0;

  for (let i = 0; i < text.length;) {
    const ch = text[i]!;
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      i += 1;
      continue;
    }
    const rest = text.slice(i);
    const match = /^(?:[+-]?Infinity|NaN)(?=\s*[,}\]\r\n]|$)/.exec(rest);
    if (match !== null) {
      const prevNonWs = out.trimEnd().slice(-1);
      if (prevNonWs === ":" || prevNonWs === "[" || prevNonWs === ",") {
        out += JSON.stringify(`${NON_FINITE_SENTINEL_PREFIX}${match[0]}`);
        replacedCount += 1;
        i += match[0].length;
        continue;
      }
    }
    out += ch;
    i += 1;
  }

  return { sanitized: out, replacedCount };
}

function parseDocumentRawJson(text: string): {
  readonly raw: Readonly<Record<string, unknown>> | undefined;
  readonly parseError?: string;
  readonly nonFiniteFields: readonly {
    readonly entity?: string;
    readonly component?: string;
    readonly field?: string;
    readonly path: string;
    readonly token: string;
  }[];
} {
  const nonFiniteFields: {
    readonly entity?: string;
    readonly component?: string;
    readonly field?: string;
    readonly path: string;
    readonly token: string;
  }[] = [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    const { sanitized, replacedCount } = replaceUnquotedNonFiniteTokens(text);
    if (replacedCount === 0) {
      return {
        raw: undefined,
        parseError: error instanceof Error ? error.message : String(error),
        nonFiniteFields: [],
      };
    }
    try {
      parsed = JSON.parse(sanitized);
    } catch (retryError) {
      return {
        raw: undefined,
        parseError: retryError instanceof Error ? retryError.message : String(retryError),
        nonFiniteFields: [],
      };
    }
  }

  if (!isPlainRecord(parsed)) {
    return {
      raw: undefined,
      parseError: "document root must be a JSON object",
      nonFiniteFields: [],
    };
  }

  const visit = (
    value: unknown,
    path: readonly string[],
    entity?: string,
    component?: string,
    field?: string,
  ): void => {
    if (typeof value === "number" && !Number.isFinite(value)) {
      nonFiniteFields.push({
        ...(entity !== undefined ? { entity } : {}),
        ...(component !== undefined ? { component } : {}),
        ...(field !== undefined ? { field } : {}),
        path: `/${path.join("/")}`,
        token: String(value),
      });
      return;
    }
    if (typeof value === "string" && value.startsWith(NON_FINITE_SENTINEL_PREFIX)) {
      nonFiniteFields.push({
        ...(entity !== undefined ? { entity } : {}),
        ...(component !== undefined ? { component } : {}),
        ...(field !== undefined ? { field } : {}),
        path: `/${path.join("/")}`,
        token: value.slice(NON_FINITE_SENTINEL_PREFIX.length),
      });
      return;
    }
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        visit(value[i], [...path, String(i)], entity, component, field);
      }
      return;
    }
    if (isPlainRecord(value)) {
      for (const [k, v] of Object.entries(value)) {
        visit(v, [...path, k], entity, component, field ?? k);
      }
    }
  };

  const entities = parsed["entities"];
  if (isPlainRecord(entities)) {
    for (const [entityId, rawEntity] of Object.entries(entities)) {
      if (!isPlainRecord(rawEntity)) continue;
      for (const [key, val] of Object.entries(rawEntity)) {
        if (key === "overrides" && isPlainRecord(val)) {
          for (const [targetId, comps] of Object.entries(val)) {
            if (!isPlainRecord(comps)) continue;
            for (const [compName, fields] of Object.entries(comps)) {
              visit(
                fields,
                ["entities", entityId, "overrides", targetId, compName],
                `${entityId}/${targetId}`,
                compName,
              );
            }
          }
        } else if (key === "added" && isPlainRecord(val)) {
          for (const [targetId, addedEnt] of Object.entries(val)) {
            if (!isPlainRecord(addedEnt)) continue;
            for (const [compName, fields] of Object.entries(addedEnt)) {
              if (!RESERVED_ENTITY_KEYS.has(compName)) {
                visit(
                  fields,
                  ["entities", entityId, "added", targetId, compName],
                  `${entityId}/${targetId}`,
                  compName,
                );
              }
            }
          }
        } else if (!RESERVED_ENTITY_KEYS.has(key)) {
          visit(val, ["entities", entityId, key], entityId, key);
        }
      }
    }
  }

  if (typeof parsed["base"] === "string") {
    const overrides = parsed["overrides"];
    if (isPlainRecord(overrides)) {
      for (const [targetId, comps] of Object.entries(overrides)) {
        if (!isPlainRecord(comps)) continue;
        for (const [compName, fields] of Object.entries(comps)) {
          visit(fields, ["overrides", targetId, compName], targetId, compName);
        }
      }
    }
    const added = parsed["added"];
    if (isPlainRecord(added)) {
      for (const [targetId, addedEnt] of Object.entries(added)) {
        if (!isPlainRecord(addedEnt)) continue;
        for (const [compName, fields] of Object.entries(addedEnt)) {
          if (!RESERVED_ENTITY_KEYS.has(compName)) {
            visit(fields, ["added", targetId, compName], targetId, compName);
          }
        }
      }
    }
  }

  return { raw: parsed, nonFiniteFields };
}

function collectRawPrefabRefs(
  file: string,
  raw: Readonly<Record<string, unknown>> | undefined,
): LintPrefabRef[] {
  if (!raw) return [];
  const refs: LintPrefabRef[] = [];
  if (typeof raw["base"] === "string") {
    refs.push({ ref: raw["base"], file, path: "/base" });
  }
  const visitLayer = (
    container: Readonly<Record<string, unknown>>,
    basePath: string,
    prefix: string,
  ) => {
    const added = container["added"];
    if (!isPlainRecord(added)) return;
    for (const [id, item] of Object.entries(added)) {
      if (!isPlainRecord(item)) continue;
      if (typeof item["prefab"] === "string") {
        refs.push({
          ref: item["prefab"],
          file,
          entity: `${prefix}${id}`,
          path: `${basePath}/added/${id}/prefab`,
        });
      }
      visitLayer(item, `${basePath}/added/${id}`, `${prefix}${id}/`);
    }
  };
  visitLayer(raw, "", "");
  const entities = raw["entities"];
  if (isPlainRecord(entities)) {
    for (const [id, ent] of Object.entries(entities)) {
      if (!isPlainRecord(ent)) continue;
      if (typeof ent["prefab"] === "string") {
        refs.push({
          ref: ent["prefab"],
          file,
          entity: id,
          path: `/entities/${id}/prefab`,
        });
      }
      visitLayer(ent, `/entities/${id}`, `${id}/`);
    }
  }
  return refs;
}

function extractRawComponents(
  entity: Readonly<Record<string, unknown>>,
): Record<string, Readonly<Record<string, unknown>>> {
  const components: Record<string, Readonly<Record<string, unknown>>> = {};
  for (const [key, value] of Object.entries(entity)) {
    if (RESERVED_ENTITY_KEYS.has(key)) continue;
    if (isPlainRecord(value)) components[key] = value;
  }
  return components;
}

function mergeComponentMaps(
  base: Record<string, Readonly<Record<string, unknown>>>,
  overrides: Readonly<Record<string, unknown>>,
): Record<string, Readonly<Record<string, unknown>>> {
  const next: Record<string, Readonly<Record<string, unknown>>> = { ...base };
  for (const [compName, rawFields] of Object.entries(overrides)) {
    if (!isPlainRecord(rawFields)) continue;
    const prev = next[compName] ?? {};
    next[compName] = { ...prev, ...rawFields };
  }
  return next;
}

function fallbackResolveDocument(
  file: string,
  rawByFile: ReadonlyMap<string, Readonly<Record<string, unknown>>>,
  visiting: Set<string> = new Set(),
): { readonly entities: Map<string, LintResolvedEntity>; readonly root: string | null } {
  const entities = new Map<string, LintResolvedEntity>();
  const doc = rawByFile.get(file);
  if (!doc || visiting.has(file)) {
    return { entities, root: null };
  }
  visiting.add(file);

  const applyLayer = (
    container: Readonly<Record<string, unknown>>,
    prefix: string,
    basePath: string,
  ): void => {
    const removed = isPlainRecord(container["removed"]) ? container["removed"] : undefined;
    if (removed) {
      for (const [key, spec] of Object.entries(removed)) {
        const targetId = `${prefix}${key}`;
        if (spec === true) {
          entities.delete(targetId);
          for (const id of entities.keys()) {
            if (id.startsWith(`${targetId}/`)) entities.delete(id);
          }
        } else if (isPlainRecord(spec)) {
          const target = entities.get(targetId);
          if (target) {
            const nextComps = { ...target.components };
            for (const [compName, flag] of Object.entries(spec)) {
              if (flag === true) delete nextComps[compName];
            }
            entities.set(targetId, { ...target, components: nextComps });
          }
        }
      }
    }

    const overrides = isPlainRecord(container["overrides"]) ? container["overrides"] : undefined;
    if (overrides) {
      for (const [key, rawComps] of Object.entries(overrides)) {
        if (!isPlainRecord(rawComps)) continue;
        const targetId = `${prefix}${key}`;
        const target = entities.get(targetId);
        if (!target) continue;
        entities.set(targetId, {
          ...target,
          components: mergeComponentMaps(
            target.components as Record<string, Readonly<Record<string, unknown>>>,
            rawComps,
          ),
        });
      }
    }

    const added = isPlainRecord(container["added"]) ? container["added"] : undefined;
    if (added) {
      for (const [key, rawAdded] of Object.entries(added)) {
        if (!isPlainRecord(rawAdded)) continue;
        const targetId = `${prefix}${key}`;
        if (typeof rawAdded["parent"] === "string") {
          const parent = `${prefix}${rawAdded["parent"]}`;
          if (typeof rawAdded["prefab"] === "string") {
            const sub = fallbackResolveDocument(
              `${rawAdded["prefab"]}.prefab`,
              rawByFile,
              visiting,
            );
            const subPrefix = `${targetId}/`;
            for (const [subId, subEnt] of sub.entities) {
              entities.set(`${subPrefix}${subId}`, {
                id: `${subPrefix}${subId}`,
                parent: subEnt.parent === null ? parent : `${subPrefix}${subEnt.parent}`,
                components: subEnt.components,
                sourcePath: `${basePath}/added/${key}`,
              });
            }
            applyLayer(rawAdded, subPrefix, `${basePath}/added/${key}`);
          } else {
            entities.set(targetId, {
              id: targetId,
              parent,
              components: extractRawComponents(rawAdded),
              sourcePath: `${basePath}/added/${key}`,
            });
          }
        } else {
          const target = entities.get(targetId);
          if (target) {
            entities.set(targetId, {
              ...target,
              components: mergeComponentMaps(
                target.components as Record<string, Readonly<Record<string, unknown>>>,
                extractRawComponents(rawAdded),
              ),
            });
          }
        }
      }
    }
  };

  if (typeof doc["base"] === "string") {
    const base = fallbackResolveDocument(`${doc["base"]}.prefab`, rawByFile, visiting);
    for (const [id, ent] of base.entities) {
      entities.set(id, { ...ent });
    }
    applyLayer(doc, "", "");
    visiting.delete(file);
    return { entities, root: base.root };
  }

  const rawEntities = isPlainRecord(doc["entities"]) ? doc["entities"] : undefined;
  if (rawEntities) {
    for (const [id, rawEntity] of Object.entries(rawEntities)) {
      if (!isPlainRecord(rawEntity)) continue;
      const parent = typeof rawEntity["parent"] === "string" ? rawEntity["parent"] : null;
      if (typeof rawEntity["prefab"] === "string") {
        const sub = fallbackResolveDocument(`${rawEntity["prefab"]}.prefab`, rawByFile, visiting);
        const inside = `${id}/`;
        for (const [subId, subEnt] of sub.entities) {
          entities.set(`${inside}${subId}`, {
            id: `${inside}${subId}`,
            parent: subEnt.parent === null ? parent : `${inside}${subEnt.parent}`,
            components: subEnt.components,
            sourcePath: `/entities/${id}`,
          });
        }
        applyLayer(rawEntity, inside, `/entities/${id}`);
      } else {
        entities.set(id, {
          id,
          parent,
          components: extractRawComponents(rawEntity),
          sourcePath: `/entities/${id}`,
        });
      }
    }
  }

  const root = typeof doc["root"] === "string" ? doc["root"] : null;
  visiting.delete(file);
  return { entities, root };
}

function buildComponentMeta(registry: ComponentRegistryLike): Map<string, LintComponentMeta> {
  const out = new Map<string, LintComponentMeta>();
  for (const type of registry.list()) {
    const assetFields = new Map<string, string>();
    const numberFields = new Set<string>();
    for (const [fieldName, fieldType] of type.fields) {
      const scalar = fieldType.kind === "list" ? fieldType.item : fieldType;
      if (scalar?.kind === "asset" && scalar.asset && !NON_FILE_ASSET_KINDS.has(scalar.asset)) {
        assetFields.set(fieldName, scalar.asset);
      }
      if (scalar?.kind === "number" || scalar?.kind === "integer") {
        numberFields.add(fieldName);
      }
    }
    out.set(type.name, { name: type.name, assetFields, numberFields });
  }
  return out;
}

function extractNameData(registry: ComponentRegistryLike): {
  readonly nameLists: Record<string, readonly string[]>;
  readonly nameIndices: Record<string, Readonly<Record<string, number>>>;
} {
  const nameLists: Record<string, readonly string[]> = {};
  const nameIndices: Record<string, Readonly<Record<string, number>>> = {};
  const lists = registry.nameLists;
  if (!lists) return { nameLists, nameIndices };
  for (const [key, list] of Object.entries(lists)) {
    if (Array.isArray(list)) {
      nameLists[key] = [...list];
      const idxMap: Record<string, number> = {};
      for (let i = 0; i < list.length; i++) {
        const name = list[i];
        if (typeof name === "string") idxMap[name] = i;
      }
      nameIndices[key] = idxMap;
    } else if (isPlainRecord(list)) {
      const pairs = Object.entries(list)
        .filter((entry): entry is [string, number] => typeof entry[1] === "number")
        .sort((a, b) => a[1] - b[1]);
      nameLists[key] = pairs.map(([name]) => name);
      const idxMap: Record<string, number> = {};
      for (const [name, idx] of pairs) {
        idxMap[name] = idx;
      }
      nameIndices[key] = idxMap;
    }
  }
  return { nameLists, nameIndices };
}

function loadSourceMessageContracts(
  project: Project,
  projectIssues: ScannedProjectIssue[],
): Readonly<Record<string, Readonly<Record<string, string>>>> | undefined {
  const i18n = project.config.i18n;
  if (!i18n) return undefined;
  const relCatalog = posix.normalize(`${i18n.dir.replaceAll("\\", "/")}/${i18n.source}.messages`);
  const catalogPath = resolve(project.root, relCatalog);
  if (lstatSync(catalogPath, { throwIfNoEntry: false }) === undefined) {
    return undefined;
  }
  const checked = checkProjectPath(project.root, relCatalog, "read");
  if (Result.isFailure(checked)) {
    projectIssues.push({ file: relCatalog, message: checked.failure.message });
    return undefined;
  }
  const readRes = readRegularFileUtf8(checked.success.absPath, MAX_CODE_FILE_BYTES, relCatalog);
  if (Result.isFailure(readRes)) {
    projectIssues.push({ file: relCatalog, message: readRes.failure.message });
    return undefined;
  }
  try {
    const parsed = JSON.parse(readRes.success) as unknown;
    if (!isPlainRecord(parsed)) return undefined;
    const contracts: Record<string, Readonly<Record<string, string>>> = {};
    for (const [key, val] of Object.entries(parsed)) {
      if (typeof val !== "string") continue;
      contracts[key] = extractMessageParamContract(val);
    }
    return contracts;
  } catch (error) {
    projectIssues.push({
      file: relCatalog,
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * Loads a project's scenes, prefabs, assets, authoring registry, and tables into a read-only `LintContext`,
 * reusing `@takten/scene` (`parseDocument`, `resolveDocument`) and `@takten/tables/schema` (`parseTableCsvToData`, `validateDatabase`).
 */
export const loadLintContext = Effect.fn("Lint.loadContext")(function* (
  projectOrDir: Project | string,
): Effect.fn.Return<LintContext, unknown> {
  const project =
    typeof projectOrDir === "string"
      ? yield* Effect.tryPromise({
          try: () => loadProject(projectOrDir),
          catch: (cause) => cause,
        })
      : projectOrDir;

  const rawConfig = yield* Effect.tryPromise({
    try: async () => {
      const rawText = await Bun.file(configFile(project.root)).text();
      const parsed = parseJsonc(rawText);
      return isPlainRecord(parsed) ? parsed : undefined;
    },
    catch: (cause) => cause,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  const projectIssues: ScannedProjectIssue[] = [];
  const rawAssetFiles = scanSafeFiles(project.assetsDir, project.root, null, projectIssues);
  const relAssetsDir = toPosixRelative(project.root, project.assetsDir);
  const assets = new Set<string>();
  for (const assetRel of rawAssetFiles) {
    const relFromRoot =
      relAssetsDir === "" || relAssetsDir === "." ? assetRel : posix.join(relAssetsDir, assetRel);
    const checked = checkProjectPath(project.root, relFromRoot, "read");
    if (Result.isFailure(checked)) {
      projectIssues.push({ file: relFromRoot, message: checked.failure.message });
    } else {
      assets.add(assetRel);
    }
  }
  const sceneFiles = scanSafeFiles(project.root, project.root, ".scene", projectIssues);
  const prefabFiles = scanSafeFiles(project.root, project.root, ".prefab", projectIssues);
  const allDocFiles = [...prefabFiles, ...sceneFiles];

  const engineMap = enginePackages("plugin");
  const sceneEntry = engineMap.get("@takten/scene");
  const tablesSchemaEntry = engineMap.get("@takten/tables/schema");
  const sceneMod = sceneEntry
    ? yield* Effect.tryPromise({
        try: () => import(sceneEntry) as Promise<SceneModuleLike>,
        catch: (cause) => cause,
      })
    : undefined;

  let registry: ComponentRegistryLike | undefined;
  let authoringError: string | undefined;
  const authoringRel = "src/authoring.ts";
  const authoringFile = join(project.root, "src", "authoring.ts");
  if (lstatSync(authoringFile, { throwIfNoEntry: false }) !== undefined) {
    const pathCheck = checkProjectPath(project.root, authoringRel, "read");
    if (Result.isFailure(pathCheck)) {
      authoringError = pathCheck.failure.message;
    } else {
      const readCheck = readRegularFileUtf8(
        pathCheck.success.absPath,
        MAX_CODE_FILE_BYTES,
        authoringRel,
      );
      if (Result.isFailure(readCheck)) {
        authoringError = readCheck.failure.message;
      } else {
        const loaded = yield* Effect.exit(
          bundleProjectModule(pathCheck.success.absPath, authoringRel, "takten.json", project.root),
        );
        if (Exit.isFailure(loaded)) {
          if (Cause.hasInterruptsOnly(loaded.cause)) {
            return yield* Effect.failCause(loaded.cause);
          }
          authoringError = formatExitFailure(loaded.cause);
        } else {
          const mod = loaded.value.module;
          if (isPlainRecord(mod) && isComponentRegistryLike(mod["registry"])) {
            registry = mod["registry"];
          } else {
            authoringError = "src/authoring.ts does not export a valid `registry`";
          }
        }
      }
    }
  }

  const rawTextByFile = new Map<string, string>();
  const rawParsedByFile = new Map<
    string,
    {
      readonly raw: Readonly<Record<string, unknown>> | undefined;
      readonly parseError?: string;
      readonly nonFiniteFields: readonly {
        readonly entity?: string;
        readonly component?: string;
        readonly field?: string;
        readonly path: string;
        readonly token: string;
      }[];
    }
  >();
  const rawObjectByFile = new Map<string, Readonly<Record<string, unknown>>>();

  for (const relFile of allDocFiles) {
    const pathCheck = checkProjectPath(project.root, relFile, "read");
    if (Result.isFailure(pathCheck)) {
      rawParsedByFile.set(relFile, {
        raw: undefined,
        parseError: pathCheck.failure.message,
        nonFiniteFields: [],
      });
      continue;
    }
    const readRes = readRegularFileUtf8(
      pathCheck.success.absPath,
      Number.MAX_SAFE_INTEGER,
      relFile,
      {
        boundaryRoot: project.root,
      },
    );
    if (Result.isFailure(readRes)) {
      rawParsedByFile.set(relFile, {
        raw: undefined,
        parseError: readRes.failure.message,
        nonFiniteFields: [],
      });
      continue;
    }
    const text = readRes.success;
    rawTextByFile.set(relFile, text);
    const parsed = parseDocumentRawJson(text);
    rawParsedByFile.set(relFile, parsed);
    if (parsed.raw) {
      rawObjectByFile.set(relFile, parsed.raw);
    }
  }

  const parsedSourceDocs = new Map<string, unknown>();
  const docIssuesByFile = new Map<string, LintSceneIssue[]>();
  const pushDocIssue = (file: string, issue: LintSceneIssue) => {
    const list = docIssuesByFile.get(file);
    if (list) list.push(issue);
    else docIssuesByFile.set(file, [issue]);
  };

  if (sceneMod && registry) {
    for (const relFile of allDocFiles) {
      const text = rawTextByFile.get(relFile);
      if (text === undefined) continue;
      try {
        const sourceDoc = sceneMod.parseDocument(text, relFile, registry);
        parsedSourceDocs.set(relFile, sourceDoc);
      } catch (error) {
        if (isDocumentErrorLike(error)) {
          for (const issue of error.issues) {
            pushDocIssue(relFile, {
              file: issue.file || relFile,
              path: issue.path,
              severity: "error",
              message: issue.message,
            });
          }
        } else {
          pushDocIssue(relFile, {
            file: relFile,
            path: "",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  const scenes = new Map<string, LintDocumentEntry>();
  const prefabs = new Map<string, LintDocumentEntry>();

  for (const relFile of allDocFiles) {
    const kind: "scene" | "prefab" = relFile.endsWith(".prefab") ? "prefab" : "scene";
    const rawInfo = rawParsedByFile.get(relFile)!;
    let entities = new Map<string, LintResolvedEntity>();
    let root: string | null = null;

    if (sceneMod && registry && parsedSourceDocs.has(relFile)) {
      try {
        const resolved = sceneMod.resolveDocument(parsedSourceDocs, registry, relFile);
        root = resolved.root;
        for (const [id, ent] of resolved.entities) {
          entities.set(id, {
            id: ent.id,
            parent: ent.parent,
            components: ent.components,
            sourcePath: `/entities/${id.split("/")[0] ?? id}`,
          });
        }
        for (const diag of resolved.diagnostics) {
          if (diag.file === relFile) {
            pushDocIssue(relFile, {
              file: diag.file,
              path: diag.path,
              code: diag.code,
              severity: diag.severity,
              message: diag.message,
            });
          }
        }
      } catch (error) {
        if (isDocumentErrorLike(error)) {
          for (const issue of error.issues) {
            pushDocIssue(relFile, {
              file: issue.file || relFile,
              path: issue.path,
              severity: "error",
              message: issue.message,
            });
          }
        }
        const fallback = fallbackResolveDocument(relFile, rawObjectByFile);
        entities = fallback.entities;
        root = fallback.root;
      }
    } else {
      const fallback = fallbackResolveDocument(relFile, rawObjectByFile);
      entities = fallback.entities;
      root = fallback.root;
    }

    const entry: LintDocumentEntry = {
      file: relFile,
      kind,
      raw: rawInfo.raw,
      ...(rawInfo.parseError !== undefined ? { parseError: rawInfo.parseError } : {}),
      nonFiniteFields: rawInfo.nonFiniteFields,
      entities,
      root,
      prefabRefs: collectRawPrefabRefs(relFile, rawInfo.raw),
      sceneIssues: docIssuesByFile.get(relFile) ?? [],
    };

    if (kind === "scene") scenes.set(relFile, entry);
    else prefabs.set(relFile, entry);
  }

  const messageContracts = loadSourceMessageContracts(project, projectIssues);
  const tables = yield* loadTablesDataEffect(project, assets, messageContracts, tablesSchemaEntry);
  const nameData = registry ? extractNameData(registry) : { nameLists: {}, nameIndices: {} };

  return {
    project,
    rawConfig,
    scenes,
    prefabs,
    assets,
    nameLists: nameData.nameLists,
    nameIndices: nameData.nameIndices,
    ...(projectIssues.length > 0 ? { projectIssues } : {}),
    componentMeta: registry ? buildComponentMeta(registry) : new Map(),
    ...(authoringError !== undefined ? { authoringError } : {}),
    tables,
  };
});

const loadTablesDataEffect = Effect.fnUntraced(function* (
  project: Project,
  assets: ReadonlySet<string>,
  messageContracts: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined,
  tablesSchemaEntry: string | undefined,
): Effect.fn.Return<LintTablesData | undefined, unknown> {
  const tablesCfg = project.config.tables;
  if (!tablesCfg) return undefined;
  const schemaFile = tablesCfg.schema.replaceAll("\\", "/");
  const schemaRel = posix.normalize(schemaFile);
  const absSchema = resolve(project.root, tablesCfg.schema);
  const dir = tablesCfg.dir.replace(/^\/+|\/+$/g, "");
  if (lstatSync(absSchema, { throwIfNoEntry: false }) === undefined) {
    return {
      schemaFile,
      dir,
      schemaError: `tables schema "${schemaFile}" does not exist`,
      tables: [],
      issues: [],
    };
  }
  const schemaPathCheck = checkProjectPath(project.root, schemaRel, "read");
  if (Result.isFailure(schemaPathCheck)) {
    return {
      schemaFile,
      dir,
      schemaError: schemaPathCheck.failure.message,
      tables: [],
      issues: [],
    };
  }
  const schemaReadCheck = readRegularFileUtf8(
    schemaPathCheck.success.absPath,
    MAX_CODE_FILE_BYTES,
    schemaRel,
  );
  if (Result.isFailure(schemaReadCheck)) {
    return {
      schemaFile,
      dir,
      schemaError: schemaReadCheck.failure.message,
      tables: [],
      issues: [],
    };
  }
  if (!tablesSchemaEntry) {
    return {
      schemaFile,
      dir,
      schemaError: "@takten/tables/schema engine package is unavailable",
      tables: [],
      issues: [],
    };
  }

  const bundled = yield* Effect.exit(
    bundleProjectModule(
      schemaPathCheck.success.absPath,
      schemaFile,
      configFile(project.root),
      project.root,
    ),
  );
  if (Exit.isFailure(bundled)) {
    if (Cause.hasInterruptsOnly(bundled.cause)) {
      return yield* Effect.failCause(bundled.cause);
    }
    return {
      schemaFile,
      dir,
      schemaError: formatExitFailure(bundled.cause),
      tables: [],
      issues: [],
    };
  }

  const mod = bundled.value.module;
  const dbs = isPlainRecord(mod) ? [...new Set(Object.values(mod).filter(isDatabaseDef))] : [];
  if (dbs.length !== 1) {
    return {
      schemaFile,
      dir,
      schemaError: `tables schema "${schemaFile}" must export exactly one defineDatabase(...) (found ${dbs.length})`,
      tables: [],
      issues: [],
    };
  }
  const db = dbs[0]!;
  const tablesMod = yield* Effect.tryPromise({
    try: () => import(tablesSchemaEntry) as Promise<TablesSchemaModuleLike>,
    catch: (cause) => cause,
  });

  const dataByTable: Record<string, unknown> = {};
  const filesByTable: Record<string, string> = {};
  const tableEntries: LintTableEntry[] = [];
  const issues: LintTableIssue[] = [];

  for (const table of db.tableList) {
    const relFile = posix.normalize(`${dir}/${table.name}.csv`);
    filesByTable[table.name] = relFile;
    const absCsv = resolve(project.root, relFile);
    if (lstatSync(absCsv, { throwIfNoEntry: false }) === undefined) {
      tableEntries.push({ name: table.name, file: relFile, exists: false, rows: [] });
      issues.push({
        table: table.name,
        file: relFile,
        path: table.name,
        message: `table CSV "${relFile}" does not exist`,
      });
      continue;
    }

    const csvPathCheck = checkProjectPath(project.root, relFile, "read");
    if (Result.isFailure(csvPathCheck)) {
      tableEntries.push({ name: table.name, file: relFile, exists: false, rows: [] });
      issues.push({
        table: table.name,
        file: relFile,
        path: table.name,
        message: csvPathCheck.failure.message,
      });
      continue;
    }

    const csvReadRes = readRegularFileUtf8(
      csvPathCheck.success.absPath,
      MAX_CODE_FILE_BYTES,
      relFile,
    );
    if (Result.isFailure(csvReadRes)) {
      tableEntries.push({ name: table.name, file: relFile, exists: false, rows: [] });
      issues.push({
        table: table.name,
        file: relFile,
        path: table.name,
        message: csvReadRes.failure.message,
      });
      continue;
    }

    const csvText = csvReadRes.success;
    try {
      const data = tablesMod.parseTableCsvToData(table, csvText, relFile);
      dataByTable[table.name] = data;
      const rows = tablesMod.orderedTableEntries(data).map((entry) => entry.row);
      tableEntries.push({ name: table.name, file: relFile, exists: true, rows });
    } catch (error) {
      tableEntries.push({ name: table.name, file: relFile, exists: true, rows: [] });
      if (isTableValidationErrorLike(error)) {
        issues.push(...error.issues);
      } else {
        issues.push({
          table: table.name,
          file: relFile,
          path: table.name,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  const assetKinds = new Set<string>();
  for (const table of db.tableList) {
    for (const colName of table.columnNames) {
      const colDef = table.columns[colName];
      const kind =
        colDef?.kind === "asset"
          ? colDef.assetKind
          : colDef?.kind === "list" && colDef.item?.kind === "asset"
            ? colDef.item.assetKind
            : undefined;
      if (kind && !NON_FILE_ASSET_KINDS.has(kind)) {
        assetKinds.add(kind);
      }
    }
  }
  const assetsByKind = Object.fromEntries([...assetKinds].map((kind) => [kind, assets]));
  const validatedIssues = tablesMod.validateDatabase(db, dataByTable, {
    dir,
    filesByTable,
    ...(messageContracts !== undefined ? { messageContracts } : {}),
    assets: assetsByKind,
  });
  issues.push(...validatedIssues);

  return {
    schemaFile,
    dir,
    tables: tableEntries,
    issues,
  };
});
