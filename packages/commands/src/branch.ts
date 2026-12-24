import {
  eachComponentIn,
  entitiesOf,
  isPrefabRef,
  jsonPointer,
  mapComponentReferences,
  own,
  prefabFile,
  resolveDocument,
  textOf,
  type ComponentRegistry,
  type DocumentIssue,
  type DocumentSet,
  type JsonObject,
  type ResolvedDocument,
  type SourceDocument,
} from "@takten/scene";
import { Schema } from "effect";

import { createEntity } from "./builtin";
import { defineCommand } from "./command";
import type { Draft } from "./draft";
import { CommandError } from "./errors";
import { locate, notAllowed, notFound } from "./locate";
import { setAt } from "./ops";
import { moveEntities, type ChangeId } from "./rename";

/** Entities copied from a document: plain JSON, for the system clipboard or another tab. */
export interface Clipboard {
  readonly file: string;
  /** Parents before their children. */
  readonly entities: readonly ClipboardEntity[];
}

export interface ClipboardEntity {
  /** Its id in `file`. A prefab instance stands for all of its entities. */
  readonly id: string;
  /** Id of the parent in `file`, if it was copied too; possibly an entity inside a copied instance. */
  readonly parent?: string;
  /** Components, or `prefab` with the instance's changes. Entity references are ids in `file`. */
  readonly source: JsonObject;
}

const clipboardSchema = Schema.Struct({
  file: Schema.String,
  entities: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      parent: Schema.optionalKey(Schema.String),
      source: Schema.Record(Schema.String, Schema.Json),
    }),
  ),
});

/** `ids` and everything parented to them, directly or not. */
function subtree(resolved: ResolvedDocument, ids: readonly string[]): Set<string> {
  const set = new Set<string>();
  for (const id of ids) {
    const actual = resolved.entities.has(id) ? id : resolved.instances.get(id);
    if (actual === undefined) throw notFound(resolved.file, id);
    set.add(actual);
  }
  for (let before = 0; before !== set.size;) {
    before = set.size;
    for (const e of resolved.entities.values()) {
      if (e.parent !== null && set.has(e.parent)) set.add(e.id);
    }
  }
  return set;
}

interface Unit {
  readonly id: string;
  readonly source: JsonObject;
  /** The entity that carries the transform: the instance's root, or the entity itself. */
  readonly top: string;
}

/**
 * Splits a set of entities into what can be copied as written: whole prefab instances whose root is in
 * the set, and every other entity with its final components (an entity of an instance becomes plain).
 */
function unitsOf(
  doc: SourceDocument,
  resolved: ResolvedDocument,
  set: ReadonlySet<string>,
): Unit[] {
  const units: Unit[] = [];
  const covered = new Set<string>();
  const sources = textOf(doc, "base") === undefined ? entitiesOf(doc) : {};
  for (const id of set) {
    if (covered.has(id)) continue;
    const first = id.split("/")[0] as string;
    const source = own(sources, first);
    const root = resolved.instances.get(first);
    if (source && root !== undefined && set.has(root) && id.startsWith(`${first}/`)) {
      const { parent: _, ...rest } = source;
      units.push({ id: first, source: rest, top: root });
      for (const other of set) if (other.startsWith(`${first}/`)) covered.add(other);
    } else {
      const entity = resolved.entities.get(id);
      units.push({
        id,
        source: {
          ...entity?.components,
          ...(entity?.domain && { domain: entity.domain }),
          ...(entity?.presentation && { presentation: { components: entity.presentation } }),
        },
        top: id,
      });
      covered.add(id);
    }
  }
  return units;
}

function copyFrom(
  doc: SourceDocument,
  resolved: ResolvedDocument,
  ids: readonly string[],
): Clipboard {
  const units = unitsOf(doc, resolved, subtree(resolved, ids));
  const unitOf = (entity: string | null) =>
    entity === null
      ? undefined
      : units.find((u) => u.id === entity || (u.top !== u.id && entity.startsWith(`${u.id}/`)));
  const ordered: ClipboardEntity[] = [];
  const seen = new Set<Unit>();
  const visit = (unit: Unit) => {
    if (seen.has(unit)) return;
    seen.add(unit);
    const parent = resolved.entities.get(unit.top)?.parent ?? null;
    const outer = unitOf(parent);
    if (outer) visit(outer);
    ordered.push({
      id: unit.id,
      ...(outer && parent !== null && { parent: parent === outer.top ? outer.id : parent }),
      source: unit.source,
    });
  };
  units.forEach(visit);
  return { file: resolved.file, entities: ordered };
}

/** What to put on the clipboard: the entities and everything below them. */
export function copyEntities(
  documents: DocumentSet,
  registry: ComponentRegistry,
  file: string,
  ids: readonly string[],
): Clipboard {
  const doc = documents.get(file);
  if (!doc)
    throw new CommandError({
      code: "DOCUMENT_NOT_FOUND",
      message: `document ${file} does not exist`,
    });
  return copyFrom(doc, resolveDocument(documents, registry, file), ids);
}

/** An entity source with its entity references changed. */
function mapSource(
  registry: ComponentRegistry,
  source: JsonObject,
  change: (id: string, field: string) => string,
): JsonObject {
  let doc: JsonObject = { entities: { e: source } };
  const edits: [readonly string[], JsonObject][] = [];
  eachComponentIn(doc, (name, fields, path) => {
    const next = mapComponentReferences(registry, name, fields, change);
    if (next !== fields) edits.push([path, next]);
  });
  for (const [path, value] of edits) doc = setAt(doc, path, value)?.document ?? doc;
  return own(entitiesOf(doc), "e") as JsonObject;
}

/** `name` if it is free. Otherwise it counts on to the next free number: `moth` to `moth-2`, `moth-2` to `moth-3`. */
export function freeName(name: string, taken: (name: string) => boolean): string {
  if (!taken(name)) return name;
  const [, stem = name, number = "1"] = /^(.+)-(\d{1,6})$/.exec(name) ?? [];
  let n = Number(number) + 1;
  while (taken(`${stem}-${n}`)) n++;
  return `${stem}-${n}`;
}

/** Plans the new entity IDs `pasteInto` will assign to `clipboard.entities` in order. */
export function planPasteIds(
  doc: SourceDocument,
  resolved: ResolvedDocument,
  clipboard: Clipboard,
): readonly string[] {
  const used = new Set<string>();
  const taken = (id: string) =>
    used.has(id) ||
    resolved.entities.has(id) ||
    resolved.instances.has(id) ||
    locate(doc, id)?.kind === "own";
  return clipboard.entities.map((e) => {
    const id = freeName(e.id.slice(e.id.lastIndexOf("/") + 1), taken);
    used.add(id);
    return id;
  });
}

/**
 * Predicts the cloned top entity IDs (in `resolved.entities`) that `entity.duplicate`
 * will produce for `entities`.
 */
export function planDuplicateIds(
  doc: SourceDocument,
  resolved: ResolvedDocument,
  entities: readonly string[],
): ReadonlyMap<string, string> {
  const clipboard = copyFrom(doc, resolved, entities);
  const nextIds = planPasteIds(doc, resolved, clipboard);
  const mapped = new Map<string, string>();
  clipboard.entities.forEach((entry, index) => {
    const nextId = nextIds[index] as string;
    const isInstance = textOf(entry.source, "prefab") !== undefined;
    const top = isInstance ? (resolved.instances.get(entry.id) ?? entry.id) : entry.id;
    const cloneTop = top === entry.id ? nextId : `${nextId}${top.slice(entry.id.length)}`;
    mapped.set(top, cloneTop);
  });
  return mapped;
}

function pasteInto(
  draft: Draft,
  file: string,
  clipboard: Clipboard,
  topParent: (entity: ClipboardEntity) => string | undefined,
): void {
  const resolved = draft.resolve(file);
  const { entities, instances } = resolved;
  const ids = planPasteIds(draft.document(file), resolved, clipboard);

  const outside: DocumentIssue[] = [];
  const copied = (ref: string): string | undefined => {
    for (const [i, e] of clipboard.entities.entries()) {
      if (ref === e.id) return ids[i];
      const instance = textOf(e.source, "prefab") !== undefined;
      if (instance && ref.startsWith(`${e.id}/`))
        return (ids[i] as string) + ref.slice(e.id.length);
    }
    return undefined;
  };
  const change = (ref: string, field: string): string => {
    const id = copied(ref);
    if (id !== undefined) return id;
    // A reference to something that was not copied only makes sense where it came from.
    if (clipboard.file === file && (entities.has(ref) || instances.has(ref))) return ref;
    outside.push({
      file,
      path: "",
      message: `${field} refers to "${ref}" in ${clipboard.file}, which was not copied`,
    });
    return ref;
  };
  const sources = clipboard.entities.map((e) => mapSource(draft.registry, e.source, change));
  if (outside.length > 0) {
    const message = `cannot paste: ${outside.map((i) => i.message).join("; ")}`;
    throw new CommandError({ code: "NOT_ALLOWED", message, issues: outside });
  }
  clipboard.entities.forEach((e, i) => {
    const parent = e.parent === undefined ? topParent(e) : copied(e.parent);
    createEntity(draft, file, ids[i] as string, parent, sources[i] as JsonObject);
  });
}

const file = Schema.String.annotate({
  description: "Document file, e.g. scenes/room-1.scene",
});

const paste = defineCommand(
  "entity.paste",
  "Adds copied entities with new ids; references among them follow, references to others only within the same document.",
  Schema.Struct({
    file,
    clipboard: clipboardSchema.annotate({
      description: "What copyEntities returned, possibly for another document",
    }),
    parent: Schema.optionalKey(
      Schema.String.annotate({
        description: "Parent of the pasted entities; the top level without one",
      }),
    ),
  }),
  (draft, input) => {
    draft.document(input.file);
    pasteInto(draft, input.file, input.clipboard as Clipboard, () => input.parent);
  },
);

const duplicate = defineCommand(
  "entity.duplicate",
  "Copies entities with everything below them next to the originals. A prefab instance stays an instance.",
  Schema.Struct({ file, entities: Schema.Array(Schema.String).check(Schema.isMinLength(1)) }),
  (draft, input) => {
    const resolved = draft.resolve(input.file);
    const clipboard = copyFrom(draft.document(input.file), resolved, input.entities);
    pasteInto(draft, input.file, clipboard, (e) => {
      const top = resolved.instances.get(e.id) ?? e.id;
      return resolved.entities.get(top)?.parent ?? undefined;
    });
  },
);

/** The instance at the top of the document, as `prefab.makeLocal` and `prefab.extract` need it. */
function topSource(draft: Draft, file: string, id: string) {
  const doc = draft.document(file);
  if (textOf(doc, "base") !== undefined) {
    throw notAllowed(file, ["base"], "a variant prefab only has changes to its base");
  }
  const at = locate(doc, id);
  if (at?.kind !== "own") throw notFound(file, id);
  if (at.path.length !== 2) {
    throw notAllowed(
      file,
      at.path,
      `"${id}" is inside a prefab instance; make that one local first`,
    );
  }
  return at;
}

const makeLocal = defineCommand(
  "prefab.makeLocal",
  "Turns a prefab instance into plain entities with the same values, no longer linked to the prefab.",
  Schema.Struct({ file, entity: Schema.String.annotate({ description: "Id of the instance" }) }),
  (draft, input) => {
    const { file: path, entity: instance } = input;
    const at = topSource(draft, path, instance);
    if (textOf(at.source, "prefab") === undefined) {
      throw notAllowed(path, at.path, `"${instance}" is not a prefab instance`);
    }
    const resolved = draft.resolve(path);
    const prefix = `${instance}/`;
    const root = resolved.instances.get(instance) as string;
    const members = [...resolved.entities.values()].filter((e) => e.id.startsWith(prefix));
    const doc = draft.document(path);
    const used = new Set<string>([instance]);
    const taken = (id: string) =>
      used.has(id) ||
      own(entitiesOf(doc), id) !== undefined ||
      resolved.instances.has(id) ||
      (resolved.entities.has(id) && !id.startsWith(prefix));
    // The root keeps the instance's id, so whatever referred to the instance still finds it.
    const ids = new Map<string, string>([[root, instance]]);
    for (const member of members) {
      if (member.id === root) continue;
      const id = freeName(
        `${instance}-${member.id.slice(prefix.length).replaceAll("/", "-")}`,
        taken,
      );
      used.add(id);
      ids.set(member.id, id);
    }
    const change = (ref: string) =>
      ref === instance || ref.startsWith(prefix)
        ? (ids.get(resolved.instances.get(ref) ?? ref) ?? ref)
        : ref;

    const parent = textOf(at.source, "parent");
    moveEntities(draft, path, change, () => {
      draft.set(path, at.path, undefined);
      for (const member of members) {
        const components = mapSource(
          draft.registry,
          {
            ...member.components,
            ...(member.domain && { domain: member.domain }),
            ...(member.presentation && { presentation: { components: member.presentation } }),
          },
          change,
        );
        const memberParent =
          member.id === root ? parent : member.parent === null ? undefined : change(member.parent);
        const entity: JsonObject =
          memberParent === undefined ? components : { ...components, parent: memberParent };
        draft.set(path, ["entities", ids.get(member.id) as string], entity);
      }
    });
  },
);

const extract = defineCommand(
  "prefab.extract",
  "Saves an entity with everything below it as a new prefab and puts an instance of it in its place.",
  Schema.Struct({
    file,
    entity: Schema.String.annotate({
      description: "An entity at the top of the document, not a prefab instance",
    }),
    prefab: Schema.String.annotate({
      description: "Path of the new prefab without extension, e.g. prefabs/torch",
    }),
  }),
  (draft, input) => {
    const { file: path, entity: id } = input;
    const at = topSource(draft, path, id);
    if (textOf(at.source, "prefab") !== undefined) {
      throw notAllowed(path, at.path, `"${id}" is already a prefab instance`);
    }
    if (!isPrefabRef(input.prefab)) {
      throw new CommandError({
        code: "INVALID_INPUT",
        message: `"${input.prefab}" is not a prefab path such as prefabs/torch`,
      });
    }
    const target = prefabFile(input.prefab);
    if (draft.documents.has(target)) {
      throw new CommandError({ code: "ID_TAKEN", message: `${target} already exists` });
    }
    const resolved = draft.resolve(path);
    const set = subtree(resolved, [id]);
    const keys = Object.keys(entitiesOf(draft.document(path))).filter(
      (key) => set.has(key) || set.has(resolved.instances.get(key) ?? ""),
    );
    const inUnits = (ref: string) => keys.some((key) => ref === key || ref.startsWith(`${key}/`));

    const outside: DocumentIssue[] = [];
    const entities: Record<string, JsonObject> = {};
    for (const key of keys) {
      const source = own(entitiesOf(draft.document(path)), key) as JsonObject;
      const { parent: _, ...rest } = source;
      mapSource(draft.registry, rest, (ref, field) => {
        if (!inUnits(ref)) {
          const message = `${field} of "${key}" refers to "${ref}", which would not be in the prefab`;
          outside.push({ file: path, path: jsonPointer(["entities", key, field]), message });
        }
        return ref;
      });
      entities[key] = key === id ? rest : source;
    }
    if (outside.length > 0) {
      throw new CommandError({
        code: "NOT_ALLOWED",
        message: outside.map((i) => i.message).join("; "),
        issues: outside,
      });
    }

    const parent = textOf(at.source, "parent");
    const change: ChangeId = (ref, use) =>
      inUnits(ref) && (ref !== id || use === "entity") ? `${id}/${ref}` : ref;
    moveEntities(draft, path, change, () => {
      for (const key of keys) draft.set(path, ["entities", key], undefined);
      draft.set(path, ["entities", id], {
        prefab: input.prefab,
        ...(parent !== undefined && { parent }),
      });
      draft.replace(target, { root: id, entities });
    });
  },
);

export const branchCommands = [paste, duplicate, makeLocal, extract];
