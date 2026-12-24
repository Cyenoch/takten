import {
  componentsOf,
  visualComponentsOf,
  bindingOf,
  entitiesOf,
  jsonEqual,
  jsonPointer,
  layerOf,
  mapComponentReferences,
  own,
  prefabFile,
  prefabsUsedBy,
  textOf,
  type ComponentMap,
  type ComponentRegistry,
  type Diagnostic,
  type DocumentIssue,
  type DocumentSet,
  type EntitySource,
  type JsonObject,
  type JsonValue,
  type SourceDocument,
} from "@takten/scene";

import type { Draft } from "./draft";
import { CommandError } from "./errors";

type MapId = (id: string) => string;

/**
 * `entity` is the id of the entity itself, as overrides need it. In a `reference`, the id of an instance also
 * stands for its root.
 */
type IdUse = "entity" | "reference";

/** The new id of something in one document; the old one if it stays. */
export type ChangeId = (id: string, use: IdUse) => string;

type Change =
  /** The entity created at `path` gets the id `to`. */
  | { readonly file: string; readonly path: readonly string[]; readonly to: string }
  | { readonly file: string; readonly id: ChangeId };

/**
 * Changes ids of one document in every document that mentions them: parents, entity fields, and the overrides
 * of every instance and variant, through any number of nested prefabs.
 */
class Renamer {
  /** Two changes of one layer that would end up at the same id. */
  readonly collisions: DocumentIssue[] = [];

  constructor(
    private readonly documents: DocumentSet,
    private readonly registry: ComponentRegistry,
    private readonly change: Change,
  ) {}

  /** The new id of `id` of the document `file`. */
  idIn(file: string, id: string, use: IdUse): string {
    return this.inDocument(file, id.split("/"), use).join("/");
  }

  private renamed(file: string, path: readonly string[]): string | undefined {
    const { change } = this;
    const matches =
      "path" in change &&
      file === change.file &&
      path.length === change.path.length &&
      path.every((key, i) => key === change.path[i]);
    return matches ? change.to : undefined;
  }

  private inDocument(file: string, segments: readonly string[], use: IdUse): readonly string[] {
    const { change } = this;
    if ("id" in change && file === change.file)
      return change.id(segments.join("/"), use).split("/");
    const doc = this.documents.get(file);
    if (!doc) return segments;
    const base = textOf(doc, "base");
    if (base !== undefined) return this.inLayer(file, [], doc, base, segments, use);
    return this.inEntities(file, ["entities"], entitiesOf(doc), segments, use) ?? segments;
  }

  private inLayer(
    file: string,
    path: readonly string[],
    source: JsonObject,
    prefab: string,
    segments: readonly string[],
    use: IdUse,
  ): readonly string[] {
    const added = layerOf(source).added;
    const first = own(added, segments[0] ?? "");
    const creates = first !== undefined && textOf(first, "parent") !== undefined;
    const renamed = creates
      ? this.inEntities(file, [...path, "added"], added, segments, use)
      : null;
    return renamed ?? this.inDocument(prefabFile(prefab), segments, use);
  }

  private inEntities(
    file: string,
    path: readonly string[],
    entities: Readonly<Record<string, EntitySource>>,
    segments: readonly string[],
    use: IdUse,
  ): readonly string[] | null {
    const [first = "", ...rest] = segments;
    const source = own(entities, first);
    if (!source) return null;
    const at = [...path, first];
    const prefab = textOf(source, "prefab");
    const name = this.renamed(file, at) ?? first;
    if (rest.length === 0 || prefab === undefined) return [name, ...rest];
    return [name, ...this.inLayer(file, at, source, prefab, rest, use)];
  }

  rewrite(file: string, doc: SourceDocument): SourceDocument {
    const inDoc: MapId = (id) => this.idIn(file, id, "reference");

    const components = (map: ComponentMap) => {
      const out: Record<string, JsonValue> = {};
      for (const [name, fields] of Object.entries(map)) {
        out[name] = mapComponentReferences(this.registry, name, fields, inDoc);
      }
      return out;
    };

    const authored = (source: EntitySource) => {
      const visual = visualComponentsOf(source);
      return {
        ...components(componentsOf(source)),
        ...(source.domain && { domain: source.domain }),
        ...(visual && { presentation: { components: components(visual) } }),
      };
    };
    const layer = (source: JsonObject, path: readonly string[], prefab: string) => {
      const inside =
        (use: IdUse): MapId =>
        (id) =>
          this.inLayer(file, path, source, prefab, id.split("/"), use).join("/");
      const mapKey = inside("entity");
      const { overrides, added, removed } = layerOf(source);
      const out: Record<string, JsonValue> = {};
      const section = <T>(
        name: string,
        entries: Readonly<Record<string, T>>,
        one: (value: T, key: string) => JsonValue,
      ) => {
        if (!Object.hasOwn(source, name)) return;
        const renamed: Record<string, JsonValue> = {};
        for (const [key, value] of Object.entries(entries)) {
          const to = mapKey(key);
          if (Object.hasOwn(renamed, to)) {
            const message = `"${to}" is already used here`;
            this.collisions.push({ file, path: jsonPointer([...path, name, to]), message });
          }
          renamed[to] = one(value, key);
        }
        out[name] = renamed;
      };
      section("overrides", overrides, authored);
      section("added", added, (value, key) =>
        entity(value, [...path, "added", key], inside("reference")),
      );
      section("removed", removed, (value) => value);
      return out;
    };

    const entity = (source: EntitySource, path: readonly string[], mapParent: MapId) => {
      const parent = textOf(source, "parent");
      const prefab = textOf(source, "prefab");
      return {
        ...(parent === undefined ? {} : { parent: mapParent(parent) }),
        ...(prefab === undefined ? authored(source) : { prefab, ...layer(source, path, prefab) }),
      };
    };

    const base = textOf(doc, "base");
    const declaration = bindingOf(doc);
    const binding: JsonObject = declaration
      ? {
          dynamicBinding: {
            ...declaration,
            sources: declaration.sources.map((id) => this.idIn(file, id, "entity")),
          },
        }
      : {};
    if (base !== undefined) return { base, ...layer(doc, [], base), ...binding };
    const root = textOf(doc, "root");
    const entities = Object.entries(entitiesOf(doc)).map(([id, source]) => {
      const at = ["entities", id];
      return [this.renamed(file, at) ?? id, entity(source, at, inDoc)];
    });
    return {
      ...binding,
      ...(doc.ui && { ui: doc.ui }),
      entities: Object.fromEntries(entities),
      ...(root === undefined ? {} : { root: inDoc(root) }),
    };
  }
}

function rewriteAll(renamer: Renamer, documents: DocumentSet): DocumentSet {
  return new Map(
    [...documents].map(([path, doc]) => {
      const next = renamer.rewrite(path, doc);
      return [path, jsonEqual(next, doc) ? doc : next];
    }),
  );
}

export function renameEntity(
  draft: Draft,
  file: string,
  path: readonly string[],
  to: string,
): DocumentSet {
  const { documents, registry } = draft;
  const renamer = new Renamer(documents, registry, { file, path, to });
  draft.trackRename?.((path, id) => renamer.idIn(path, id, "entity"));
  const next = rewriteAll(renamer, documents);
  if (renamer.collisions.length > 0) {
    const message = renamer.collisions.map((i) => `${i.file}: ${i.message}`).join("; ");
    throw new CommandError({ code: "ID_TAKEN", message, issues: renamer.collisions });
  }
  return next;
}

/** The files and every document that uses them, directly or through other prefabs. */
export function dependentsOf(
  sets: readonly DocumentSet[],
  files: ReadonlySet<string>,
): Set<string> {
  const out = new Set(files);
  for (let before = 0; before !== out.size;) {
    before = out.size;
    for (const documents of sets) {
      for (const [file, doc] of documents) {
        if (prefabsUsedBy(doc).some((prefab) => out.has(prefab))) out.add(file);
      }
    }
  }
  return out;
}

/** Problems of the document itself that only one of the two has, unless they only moved to another id. */
function changedProblems(
  file: string,
  before: readonly Diagnostic[],
  after: readonly Diagnostic[],
): DocumentIssue[] {
  const without = (all: readonly Diagnostic[], others: readonly Diagnostic[], note: string) => {
    const own = (list: readonly Diagnostic[], code: string) =>
      list.filter((d) => d.file === file && d.code === code);
    return all
      .filter(
        (d) =>
          d.file === file &&
          own(all, d.code).length > own(others, d.code).length &&
          !own(others, d.code).some((o) => o.path === d.path),
      )
      .map((d) => ({ file, path: d.path, message: `${note}: ${d.message}` }));
  };
  return [
    ...without(before, after, "this would no longer be so"),
    ...without(after, before, "this would be new"),
  ];
}

/**
 * For commands that keep every entity but give some of them new ids: updates whatever mentions them, in all
 * documents, then calls `edit` to change `file` itself. Throws `NOT_ALLOWED` with the files and entities if any
 * entity of any document would not be the same afterwards.
 */
export function moveEntities(draft: Draft, file: string, id: ChangeId, edit: () => void): void {
  const files = dependentsOf([draft.documents], new Set([file]));
  const before = [...files].map((path) => draft.resolve(path));
  const renamer = new Renamer(draft.documents, draft.registry, { file, id });
  draft.trackRename?.((path, id) => renamer.idIn(path, id, "entity"));
  draft.documents = rewriteAll(renamer, draft.documents);
  edit();

  const issues = [...renamer.collisions];
  for (const { file: path, entities, diagnostics } of before) {
    const after = draft.resolve(path);
    const moved: MapId = (old) => renamer.idIn(path, old, "entity");
    for (const entity of entities.values()) {
      const to = moved(entity.id);
      const now = after.entities.get(to);
      const components: Record<string, JsonObject> = {};
      for (const [name, fields] of Object.entries(entity.components)) {
        components[name] = mapComponentReferences(draft.registry, name, fields, moved);
      }
      const same =
        now !== undefined &&
        now.parent === (entity.parent === null ? null : moved(entity.parent)) &&
        now.domain === entity.domain &&
        jsonEqual(
          now.presentation,
          entity.presentation &&
            Object.fromEntries(
              Object.entries(entity.presentation).map(([name, fields]) => [
                name,
                mapComponentReferences(draft.registry, name, fields, moved),
              ]),
            ),
        ) &&
        jsonEqual(now.components, components);
      if (same) continue;
      const becomes = to === entity.id ? "" : ` when it becomes "${to}"`;
      issues.push({ file: path, path: "", message: `"${entity.id}" would change${becomes}` });
    }
    // An override without an entity must not find one now, not even if it has the value of the prefab today.
    if (path !== file) issues.push(...changedProblems(path, diagnostics, after.diagnostics));
  }
  if (issues.length === 0) return;
  const message = issues.map((i) => `${i.file}: ${i.message}`).join("; ");
  throw new CommandError({
    code: "NOT_ALLOWED",
    message: `cannot keep every entity as it is: ${message}`,
    issues,
  });
}
