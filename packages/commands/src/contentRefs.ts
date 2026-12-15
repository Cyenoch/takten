import {
  DocumentError,
  eachComponentIn,
  isObject,
  own,
  resolveDocument,
  type ComponentRegistry,
  type ComponentType,
  type DocumentSet,
  type FieldType,
  type JsonValue,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";

import { entityAt } from "./assetUses";
import {
  contentTargetKey,
  type ContentRef,
  type ContentTarget,
  type DataKind,
  type DataRoot,
  type DataSet,
} from "./data";

export interface ContentFiles {
  readonly documents: DocumentSet;
  readonly data: DataSet;
}

export interface DefinedTargetEntry {
  readonly target: ContentTarget;
  readonly file: string;
}

/** Human-readable description of a {@link ContentTarget}. */
export function formatContentTarget(target: ContentTarget): string {
  return target.kind === "table"
    ? `table "${target.table}" row "${target.key}"`
    : `message "${target.key}"`;
}

/** Collects every {@link ContentTarget} defined across `data`, keyed by {@link contentTargetKey}. */
export function definedTargetsIn(
  data: DataSet,
  kindOf: (file: string) => DataKind | undefined,
): Map<string, DefinedTargetEntry> {
  const out = new Map<string, DefinedTargetEntry>();
  for (const [file, content] of data) {
    const targets = kindOf(file)?.definedTargets?.(content, file);
    if (!targets) continue;
    for (const target of targets) {
      out.set(contentTargetKey(target), { target, file });
    }
  }
  return out;
}

/** Collects all known table names referenced or defined by `data` (plus any extra targets). */
export function knownTableNames(
  data: DataSet,
  kindOf: (file: string) => DataKind | undefined,
  extraTargets: readonly ContentTarget[] = [],
): Set<string> {
  const tables = new Set<string>();
  for (const target of extraTargets) {
    if (target.kind === "table") tables.add(target.table);
  }
  for (const [file, content] of data) {
    const kind = kindOf(file);
    if (!kind) continue;
    for (const target of kind.definedTargets?.(content, file) ?? []) {
      if (target.kind === "table") tables.add(target.table);
    }
    for (const ref of kind.references?.(content, file) ?? []) {
      if (ref.target.kind === "table") tables.add(ref.target.table);
    }
  }
  return tables;
}

function isMessageTextComponent(type: ComponentType | undefined): boolean {
  if (!type) return false;
  const msg = type.fields.get("message");
  const txt = type.fields.get("text");
  return msg?.kind === "boolean" && txt?.kind === "asset" && txt.asset === "string";
}

function collectNamesFieldRefs(
  file: string,
  entity: string,
  component: string,
  field: string,
  fieldType: FieldType,
  value: JsonValue,
  path: readonly string[],
  tableNames: ReadonlySet<string>,
  out: ContentRef[],
): void {
  if (fieldType.kind === "list") {
    if (!isObject(value)) return;
    for (const [itemId, itemValue] of Object.entries(value)) {
      if (itemValue === null) continue;
      collectNamesFieldRefs(
        file,
        entity,
        component,
        field,
        fieldType.item,
        itemValue,
        [...path, itemId],
        tableNames,
        out,
      );
    }
    return;
  }
  if (fieldType.kind === "enum" && fieldType.names !== undefined) {
    if (!tableNames.has(fieldType.names)) return;
    if (typeof value === "string" && value !== "") {
      out.push({
        target: { kind: "table", table: fieldType.names, key: value },
        file,
        path,
        label: entity !== "" ? `${entity}: ${component}.${field}` : `${component}.${field}`,
      });
    }
    return;
  }
  if (fieldType.kind === "flags" && tableNames.has(fieldType.names)) {
    if (typeof value !== "string" || value === "") return;
    for (const token of value.split(" ")) {
      if (token === "") continue;
      out.push({
        target: { kind: "table", table: fieldType.names, key: token },
        file,
        path,
        label: entity !== "" ? `${entity}: ${component}.${field}` : `${component}.${field}`,
      });
    }
  }
}

/**
 * Extracts content references from one unexpanded `SourceDocument`:
 * - `message === true` text components (handling own/added entities and prefab overrides without
 *   double-counting unoverridden prefab instances);
 * - `names`-bound enum/flags/list fields whose name list matches a known table name.
 */
export function sceneContentRefsInDocument(
  file: string,
  doc: SourceDocument,
  documents: DocumentSet,
  registry: ComponentRegistry,
  tableNames: ReadonlySet<string>,
): ContentRef[] {
  const out: ContentRef[] = [];
  let resolvedDoc: ResolvedDocument | null | undefined;
  const getResolved = (): ResolvedDocument | null => {
    if (resolvedDoc !== undefined) return resolvedDoc;
    try {
      resolvedDoc = resolveDocument(documents, registry, file);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      resolvedDoc = null;
    }
    return resolvedDoc;
  };

  eachComponentIn(doc, (name, fields, path) => {
    const type = registry.get(name);
    const entity = entityAt(path.slice(0, -1));
    const isOverride = path.at(-3) === "overrides";

    if (isMessageTextComponent(type)) {
      const ownMsg = own(fields, "message");
      const ownText = own(fields, "text");
      // Override: only count when the override touches `message` or `text` (never double-count unoverridden prefabs).
      if (!isOverride || ownMsg !== undefined || ownText !== undefined) {
        const fallbackComp =
          isOverride && (ownMsg === undefined || ownText === undefined)
            ? own(getResolved()?.entities.get(entity)?.components, name)
            : undefined;
        const resolvedMsg = ownMsg !== undefined ? ownMsg : own(fallbackComp, "message");
        const effectiveMsg =
          (resolvedMsg !== undefined ? resolvedMsg : type?.fields.get("message")?.default) === true;
        const resolvedText =
          typeof ownText === "string"
            ? ownText
            : typeof own(fallbackComp, "text") === "string"
              ? (own(fallbackComp, "text") as string)
              : typeof type?.fields.get("text")?.default === "string"
                ? (type?.fields.get("text")?.default as string)
                : undefined;
        if (effectiveMsg && resolvedText !== undefined && resolvedText !== "") {
          out.push({
            target: { kind: "message", key: resolvedText },
            file,
            path:
              ownText !== undefined ? [...path, "text"] : isOverride ? [...path, "message"] : path,
            label: entity !== "" ? `${entity}: ${name}.text` : `${name}.text`,
          });
        }
      }
    }

    if (tableNames.size > 0 && type) {
      if (!isOverride) {
        // Own/added entities: include component defaults for omitted `names`-bound fields (matching `buildScene`).
        for (const [field, fieldType] of type.fields) {
          const value = Object.hasOwn(fields, field) ? own(fields, field)! : fieldType.default;
          collectNamesFieldRefs(
            file,
            entity,
            name,
            field,
            fieldType,
            value,
            [...path, field],
            tableNames,
            out,
          );
        }
      } else {
        // Overrides: only fields explicitly written in this override (inherited fields are counted on the prefab itself).
        for (const [field, value] of Object.entries(fields)) {
          const fieldType = type.fields.get(field);
          if (!fieldType) continue;
          collectNamesFieldRefs(
            file,
            entity,
            name,
            field,
            fieldType,
            value,
            [...path, field],
            tableNames,
            out,
          );
        }
      }
    }
  });

  return out;
}

/** Extracts content references from a single scene/prefab document or data file. */
export function contentRefsInFile(
  file: string,
  content: SourceDocument | DataRoot,
  documents: DocumentSet,
  registry: ComponentRegistry,
  kindOf: (file: string) => DataKind | undefined,
  tableNames: ReadonlySet<string>,
): readonly ContentRef[] {
  const kind = kindOf(file);
  if (kind) {
    return kind.references?.(content as DataRoot, file) ?? [];
  }
  return sceneContentRefsInDocument(
    file,
    content as SourceDocument,
    documents,
    registry,
    tableNames,
  );
}

/** Extracts all non-code content references across `files.documents` and `files.data`. */
export function contentRefsInFiles(
  files: ContentFiles,
  registry: ComponentRegistry,
  kindOf: (file: string) => DataKind | undefined,
  extraTableNames?: ReadonlySet<string>,
): ContentRef[] {
  const tableNames = knownTableNames(files.data, kindOf);
  if (extraTableNames) {
    for (const t of extraTableNames) tableNames.add(t);
  }
  const refs: ContentRef[] = [];
  for (const [file, doc] of files.documents) {
    refs.push(...sceneContentRefsInDocument(file, doc, files.documents, registry, tableNames));
  }
  for (const [file, content] of files.data) {
    const kind = kindOf(file);
    if (!kind?.references) continue;
    refs.push(...kind.references(content, file));
  }
  return refs;
}
