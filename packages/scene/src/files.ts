import { hashString } from "@takten/math";

import {
  eachComponentIn,
  textOf,
  parseDocument,
  serializeDocument,
  type DocumentSet,
  type SourceDocument,
} from "./document";
import { DocumentError, type DocumentIssue } from "./errors";
import { compareKeys, isObject, own, sortedKeys, type JsonObject, type JsonValue } from "./json";
import type { ComponentRegistry } from "./registry";
import { prefabsUsedBy, resolveDocument } from "./resolve";

/** Reads and writes text by path, relative to the project's content root. The host provides it. */
export interface SourceFiles {
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
}

export interface LoadedDocuments {
  readonly documents: DocumentSet;
  /** Files whose text is not canonical or was migrated; saving them changes the file. */
  readonly outdated: readonly string[];
}

/** Loads the given files and every prefab they use. Throws `DocumentError` listing every invalid file. */
export async function loadDocuments(
  files: Pick<SourceFiles, "readText">,
  registry: ComponentRegistry,
  paths: readonly string[],
): Promise<LoadedDocuments> {
  const documents = new Map<string, SourceDocument>();
  const outdated: string[] = [];
  const issues: DocumentIssue[] = [];
  const seen = new Set<string>(paths);
  // `seen` grows while it is iterated: prefabs are appended as they are found.
  for (const path of seen) {
    let text: string;
    try {
      text = await files.readText(path);
    } catch (cause) {
      const reason = cause instanceof Error ? cause.message : String(cause);
      throw new Error(`[scene] cannot read ${path}: ${reason}`, { cause });
    }
    try {
      const doc = parseDocument(text, path, registry);
      documents.set(path, doc);
      if (serializeDocument(doc, path, registry) !== text) outdated.push(path);
      for (const prefab of prefabsUsedBy(doc)) seen.add(prefab);
    } catch (error) {
      if (!(error instanceof DocumentError)) throw error;
      issues.push(...error.issues);
    }
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  // Throws if prefabs contain each other.
  for (const path of documents.keys()) resolveDocument(documents, registry, path);
  return { documents, outdated };
}

export async function saveDocuments(
  files: Pick<SourceFiles, "writeText">,
  registry: ComponentRegistry,
  documents: DocumentSet,
  paths: Iterable<string>,
): Promise<void> {
  for (const path of paths) {
    const doc = documents.get(path);
    if (!doc) throw new Error(`[scene] cannot save ${path}: it is not loaded`);
    await files.writeText(path, serializeDocument(doc, path, registry));
  }
}

export interface MigratedFile {
  readonly file: string;
  /** Components that were at an older version. Empty if only the formatting changed. */
  readonly components: readonly {
    readonly name: string;
    readonly from: number;
    readonly to: number;
  }[];
}

/**
 * Rewrites every outdated document, including the prefabs they use, at the current component versions.
 * Nothing is written unless all of them are valid. Returns the files that changed.
 */
export async function migrateDocuments(
  files: SourceFiles,
  registry: ComponentRegistry,
  paths: readonly string[],
): Promise<MigratedFile[]> {
  const texts = new Map<string, string>();
  const readText = async (path: string) => {
    const text = await files.readText(path);
    texts.set(path, text);
    return text;
  };
  const { documents, outdated } = await loadDocuments({ readText }, registry, paths);
  const changed = outdated.map((file) => {
    const raw: unknown = JSON.parse(texts.get(file) as string);
    const versions = isObject(raw) ? own(raw, "versions") : undefined;
    const migrated: Record<string, { name: string; from: number; to: number }> = {};
    eachComponentIn(documents.get(file) as SourceDocument, (name) => {
      const from = isObject(versions) ? Number(own(versions, name) ?? 1) : 1;
      const to = registry.get(name)?.version ?? 1;
      if (from < to) migrated[name] = { name, from, to };
    });
    return { file, components: sortedKeys(migrated).map((name) => migrated[name]!) };
  });
  await saveDocuments(files, registry, documents, outdated);
  return changed;
}

/** Project the source layers so a visual edit preserves the exact recording key of an art-free file. */
function simulationDocument(
  doc: SourceDocument,
  documents: DocumentSet,
  registry: ComponentRegistry,
  file: string,
) {
  const resolved = resolveDocument(documents, registry, file);
  if (resolved.root && resolved.entities.get(resolved.root)?.domain === "presentation")
    return undefined;
  const project = (source: JsonObject, prefix: string): JsonObject => {
    const out: Record<string, JsonValue> = {};
    for (const [name, value] of Object.entries(source)) {
      if (name === "presentation") continue;
      if (
        (name === "entities" || name === "overrides" || name === "added" || name === "removed") &&
        isObject(value)
      ) {
        const entries: Record<string, JsonValue> = {};
        for (const [id, entity] of Object.entries(value)) {
          const path = prefix + id;
          if (
            resolved.entities.get(resolved.instances.get(path) ?? path)?.domain === "presentation"
          )
            continue;
          if (name === "removed") {
            const base = textOf(source, "base") ?? textOf(source, "prefab");
            if (
              base &&
              documents.has(base + ".prefab") &&
              resolveDocument(documents, registry, base + ".prefab").entities.get(id)?.domain ===
                "presentation"
            )
              continue;
          }
          if (!isObject(entity)) {
            entries[id] = entity;
            continue;
          }
          const item = project(entity, textOf(entity, "prefab") ? path + "/" : prefix);
          if (name === "entities" || Object.keys(item).length) entries[id] = item;
        }
        if (name === "entities" || Object.keys(entries).length) out[name] = entries;
      } else out[name] = value;
    }
    return out;
  };
  return project(doc, "");
}

/** Identifies the content of a document and every prefab it uses, for recordings and checkpoints. */
export function contentHash(
  documents: DocumentSet,
  registry: ComponentRegistry,
  file: string,
): string {
  const used = new Set<string>([file]);
  const projected = new Map<string, SourceDocument>();
  for (const path of used) {
    const doc = documents.get(path);
    if (doc) {
      const game = simulationDocument(doc, documents, registry, path);
      if (!game) {
        if (path === file) return "";
        used.delete(path);
        continue;
      }
      projected.set(path, game);
      for (const prefab of prefabsUsedBy(game)) used.add(prefab);
    }
  }
  const text = [...used]
    .sort(compareKeys)
    .map((path) => {
      const doc = projected.get(path);
      return `${path}\n${doc ? serializeDocument(doc, path, registry) : "missing"}`;
    })
    .join("\n");
  const hex = (n: number) => n.toString(16).padStart(8, "0");
  return hex(hashString(text, 0)) + hex(hashString(text, 1));
}
