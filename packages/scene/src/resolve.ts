import {
  changedEntities,
  componentsOf,
  eachComponentIn,
  entitiesOf,
  layerOf,
  textOf,
  uiOf,
  type ComponentMap,
  type DocumentSet,
  type EntitySource,
  type SourceDocument,
} from "./document";
import { DocumentError, jsonPointer, type DocumentIssue } from "./errors";
import { fixedArrayEntries } from "./fixedArray";
import { prefabFile } from "./ids";
import {
  compareKeys,
  isObject,
  jsonEqual,
  own,
  sortedKeys,
  type JsonObject,
  type JsonValue,
} from "./json";
import type { SceneUiRef } from "./load";
import { unknownNames, type ComponentRegistry, type FieldType } from "./registry";

export type DiagnosticCode =
  /** An instance changes something its prefab does not have (any more). The change is kept in the file. */
  | "orphan-override"
  | "orphan-added"
  | "orphan-removed"
  /** An instance adds a component its prefab has too; the instance's component is used. */
  | "shadowed-component"
  /** An entity field names an entity that does not exist; it is treated as null. */
  | "dangling-reference"
  /** A relation without its target, or a component without a relation it needs. */
  | "missing-relation"
  | "missing-prefab"
  | "dangling-parent"
  | "parent-cycle"
  | "id-collision"
  | "removed-root"
  | "invalid-array-slots"
  /** A value names a layer, bus or other entry the project's list does not have (any more). */
  | "unknown-name";

export interface Diagnostic extends DocumentIssue {
  readonly code: DiagnosticCode;
  /** A document with errors cannot be compiled. */
  readonly severity: "error" | "warning";
}

const ERRORS: ReadonlySet<DiagnosticCode> = new Set<DiagnosticCode>([
  "missing-prefab",
  "missing-relation",
  "dangling-parent",
  "parent-cycle",
  "id-collision",
  "removed-root",
  "invalid-array-slots",
  "unknown-name",
]);

export interface ResolvedEntity {
  /** Stable id within the document, e.g. `slime-a/eye`. */
  readonly id: string;
  readonly parent: string | null;
  /** Final values; fields that are not listed have the component's default. */
  readonly components: ComponentMap;
  /** What the prefab gives before this document's own changes; null if this document created the entity. */
  readonly inherited: ComponentMap | null;
}

export interface ResolvedDocument {
  readonly file: string;
  /** Sorted by id. */
  readonly entities: ReadonlyMap<string, ResolvedEntity>;
  /** Id of every prefab instance to the id of its root entity: `slime-a` to `slime-a/body`. */
  readonly instances: ReadonlyMap<string, string>;
  /** The root entity of a prefab; null for a scene. */
  readonly root: string | null;
  /** Declared UI overlays sorted deterministically by `(order, key)`; omitted when empty. */
  readonly ui?: readonly SceneUiRef[];
  /** Those of the prefabs first, by file, then by path. */
  readonly diagnostics: readonly Diagnostic[];
}

interface Node {
  readonly id: string;
  parent: string | null;
  components: ComponentMap;
  readonly inherited: ComponentMap | null;
  /** Where this document mentions the entity, for diagnostics. */
  readonly source: readonly string[];
}

interface Scope {
  readonly nodes: Map<string, Node>;
  readonly instances: Map<string, string>;
  root: string | null;
}

/** How a result came about, to reuse its parts for the next one. */
interface Memo {
  readonly registry: ComponentRegistry;
  /** Every document that was read; undefined for a prefab that does not exist. */
  readonly sources: ReadonlyMap<string, SourceDocument | undefined>;
  readonly uses: ReadonlyMap<string, readonly string[]>;
  readonly prefabs: ReadonlyMap<string, Scope>;
  /** Problems of each document itself, without those of its prefabs. */
  readonly problems: ReadonlyMap<string, readonly Diagnostic[]>;
}

const memos = new WeakMap<ResolvedDocument, Memo>();

/** What became of a prefab file in `memo` still holds, as far as it and all its prefabs are the same objects. */
function unchangedIn(memo: Memo | undefined, documents: DocumentSet): (file: string) => boolean {
  const known = new Map<string, boolean>();
  const check = (file: string): boolean => {
    let same = known.get(file);
    if (same === undefined) {
      same =
        memo !== undefined &&
        memo.sources.has(file) &&
        memo.sources.get(file) === documents.get(file) &&
        (memo.uses.get(file) ?? []).every(check);
      known.set(file, same);
    }
    return same;
  };
  return check;
}

/** Applies `change` to every entity reference in `value`. */
function mapReferences(
  type: FieldType,
  value: JsonValue,
  change: (id: string) => string | null,
): JsonValue {
  if (type.kind === "entity") return typeof value === "string" ? change(value) : value;
  if (type.kind !== "list" || type.item.kind !== "entity" || !isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, v]) => [key, typeof v === "string" ? change(v) : v]),
  );
}

export function mapComponentReferences(
  registry: ComponentRegistry,
  name: string,
  fields: JsonObject,
  change: (id: string, field: string) => string | null,
): JsonObject {
  let out: Record<string, JsonValue> | null = null;
  for (const [field, type] of registry.get(name)?.fields ?? []) {
    const value = own(fields, field);
    if (value === undefined) continue;
    const next = mapReferences(type, value, (id) => change(id, field));
    if (next === value) continue;
    out ??= { ...fields };
    out[field] = next;
  }
  return out ?? fields;
}

/** Puts overridden fields on top; a list merges by item, and `null` removes an item. */
function mergeFields(base: JsonObject, override: JsonObject): JsonObject {
  const out: Record<string, JsonValue> = { ...base };
  for (const [field, value] of Object.entries(override)) {
    if (!isObject(value)) {
      out[field] = value;
      continue;
    }
    const items: Record<string, JsonValue> = { ...(own(base, field) as JsonObject | undefined) };
    for (const [id, item] of Object.entries(value)) {
      if (item === null) delete items[id];
      else items[id] = item;
    }
    out[field] = items;
  }
  return out;
}

class Resolver implements Memo {
  readonly sources = new Map<string, SourceDocument | undefined>();
  readonly uses = new Map<string, string[]>();
  readonly prefabs = new Map<string, Scope>();
  readonly problems = new Map<string, Diagnostic[]>();
  private readonly chain: string[] = [];
  private readonly unchanged: (file: string) => boolean;

  constructor(
    private readonly documents: DocumentSet,
    readonly registry: ComponentRegistry,
    private readonly memo: Memo | undefined,
  ) {
    this.unchanged = unchangedIn(memo, documents);
  }

  checkNames(file: string, doc: SourceDocument): void {
    eachComponentIn(doc, (name, fields, path) => {
      const type = this.registry.get(name);
      for (const [field, value] of Object.entries(fields)) {
        const fieldType = type?.fields.get(field);
        const unknown = fieldType ? unknownNames(fieldType, value) : [];
        if (unknown.length === 0) continue;
        const list = fieldType?.kind === "list" ? fieldType.item : fieldType;
        const names = list && "names" in list ? list.names : "";
        const known = names ? this.registry.names(names).join(", ") : "";
        const message = `there is no ${names} ${unknown.map((n) => `"${n}"`).join(", ")}; the project has ${known}`;
        this.report(file, [...path, field], "unknown-name", message);
      }
    });
  }

  private report(file: string, path: readonly string[], code: DiagnosticCode, message: string) {
    const severity = ERRORS.has(code) ? "error" : "warning";
    const list = this.problems.get(file);
    const problem: Diagnostic = { file, path: jsonPointer(path), code, severity, message };
    if (list) list.push(problem);
    else this.problems.set(file, [problem]);
  }

  /** Takes over a prefab and everything it uses from the last time. */
  private adopt(file: string, memo: Memo): void {
    if (this.sources.has(file)) return;
    this.sources.set(file, memo.sources.get(file));
    const uses = memo.uses.get(file) ?? [];
    this.uses.set(file, [...uses]);
    const scope = memo.prefabs.get(file);
    if (scope) this.prefabs.set(file, scope);
    const problems = memo.problems.get(file);
    if (problems) this.problems.set(file, [...problems]);
    for (const used of uses) this.adopt(used, memo);
  }

  private prefab(ref: string, fromFile: string, fromPath: readonly string[]): Scope | null {
    const file = prefabFile(ref);
    const uses = this.uses.get(fromFile);
    if (!uses) this.uses.set(fromFile, [file]);
    else if (!uses.includes(file)) uses.push(file);
    if (this.memo && this.unchanged(file)) this.adopt(file, this.memo);
    const known = this.prefabs.get(file);
    if (known) return known;
    const doc = this.documents.get(file);
    this.sources.set(file, doc);
    if (!doc) {
      this.report(fromFile, fromPath, "missing-prefab", `prefab "${ref}" (${file}) does not exist`);
      return null;
    }
    const scope = this.document(file, doc);
    this.prefabs.set(file, scope);
    return scope;
  }

  document(file: string, doc: SourceDocument): Scope {
    const start = this.chain.indexOf(file);
    if (start >= 0) throw cycleError([...this.chain.slice(start), file]);
    this.chain.push(file);
    const scope: Scope = { nodes: new Map(), instances: new Map(), root: null };
    const base = textOf(doc, "base");
    if (base !== undefined) {
      const inner = this.prefab(base, file, ["base"]);
      if (inner) {
        for (const node of inner.nodes.values()) {
          scope.nodes.set(node.id, { ...node, inherited: node.components, source: [] });
        }
        for (const [id, root] of inner.instances) scope.instances.set(id, root);
        scope.root = inner.root;
        this.layer(scope, file, [], doc, "", inner.root);
      }
    } else {
      this.entities(scope, file, ["entities"], entitiesOf(doc), "");
      const root = textOf(doc, "root");
      if (root !== undefined) scope.root = scope.instances.get(root) ?? root;
    }
    this.link(scope, file, scope);
    this.breakCycles(scope, file);
    this.checkNames(file, doc);
    this.chain.pop();
    return scope;
  }

  entities(
    scope: Scope,
    file: string,
    path: readonly string[],
    entities: Readonly<Record<string, EntitySource>>,
    prefix: string,
  ): void {
    for (const key of sortedKeys(entities)) {
      const entity = entities[key] as EntitySource;
      const source = [...path, key];
      const id = prefix + key;
      const localParent = textOf(entity, "parent");
      const parent = localParent === undefined ? null : prefix + localParent;
      const ref = textOf(entity, "prefab");
      if (ref === undefined) {
        const components = componentsOf(entity);
        scope.nodes.set(id, { id, parent, components, inherited: null, source });
        continue;
      }
      const inner = this.prefab(ref, file, [...source, "prefab"]);
      if (!inner) continue;
      const inside = `${id}/`;
      for (const node of inner.nodes.values()) {
        const components: Record<string, JsonObject> = {};
        for (const [name, fields] of Object.entries(node.components)) {
          components[name] = mapComponentReferences(
            this.registry,
            name,
            fields,
            (target) => inside + target,
          );
        }
        scope.nodes.set(inside + node.id, {
          id: inside + node.id,
          parent: node.parent === null ? parent : inside + node.parent,
          components,
          inherited: components,
          source,
        });
      }
      for (const [inst, root] of inner.instances) scope.instances.set(inside + inst, inside + root);
      const root = inner.root === null ? null : inside + inner.root;
      if (root !== null) scope.instances.set(id, root);
      this.layer(scope, file, source, entity, inside, root);
    }
  }

  private layer(
    scope: Scope,
    file: string,
    path: readonly string[],
    source: JsonObject,
    prefix: string,
    root: string | null,
  ): void {
    const { overrides, added, removed } = layerOf(source);

    const gone: string[] = [];
    for (const key of sortedKeys(removed)) {
      const what = removed[key] as true | Readonly<Record<string, true>>;
      const at = [...path, "removed", key];
      const node = scope.nodes.get(prefix + key);
      if (!node) {
        this.report(file, at, "orphan-removed", `the prefab has no entity "${key}" to remove`);
      } else if (what !== true) {
        const components: Record<string, JsonObject> = { ...node.components };
        for (const name of sortedKeys(what)) {
          if (Object.hasOwn(components, name)) delete components[name];
          else {
            const message = `the prefab's "${key}" has no component ${name} to remove`;
            this.report(file, [...at, name], "orphan-removed", message);
          }
        }
        node.components = components;
      } else if (node.id === root) {
        this.report(file, at, "removed-root", `"${key}" is the root; delete the instance instead`);
      } else {
        gone.push(node.id);
      }
    }
    // After the loop: removing an entity and, separately, its parent is redundant but not an orphan.
    for (const id of gone) removeSubtree(scope, id, prefix);

    for (const key of sortedKeys(overrides)) {
      const at = [...path, "overrides", key];
      const node = scope.nodes.get(prefix + key);
      if (!node) {
        const message = `overrides entity "${key}", which the prefab does not have`;
        this.report(file, at, "orphan-override", message);
        continue;
      }
      const components: Record<string, JsonObject> = { ...node.components };
      for (const [name, fields] of Object.entries(overrides[key] ?? {})) {
        const current = own(components, name);
        if (!current) {
          const message = `overrides ${name} of "${key}", which the prefab does not have`;
          this.report(file, [...at, name], "orphan-override", message);
          continue;
        }
        const known: Record<string, JsonValue> = {};
        for (const [field, value] of Object.entries(fields)) {
          if (!this.registry.get(name)?.fields.has(field)) {
            const message = `overrides ${name}.${field}, but ${name} has no such field`;
            this.report(file, [...at, name, field], "orphan-override", message);
            continue;
          }
          known[field] = value;
          if (!isObject(value)) continue;
          const items = own(current, field);
          for (const [item, v] of Object.entries(value)) {
            if (v !== null || (isObject(items) && Object.hasOwn(items, item))) continue;
            const message = `removes item "${item}" of ${name}.${field}, which the prefab does not have`;
            this.report(file, [...at, name, field, item], "orphan-override", message);
          }
        }
        components[name] = mergeFields(current, known);
      }
      node.components = components;
    }

    const created: Record<string, EntitySource> = {};
    for (const key of sortedKeys(added)) {
      const entity = added[key] as EntitySource;
      const at = [...path, "added", key];
      const node = scope.nodes.get(prefix + key);
      if (textOf(entity, "parent") !== undefined) {
        if (node || scope.instances.has(prefix + key)) {
          this.report(file, at, "id-collision", `the prefab already has an entity "${key}"`);
        } else {
          created[key] = entity;
        }
        continue;
      }
      if (!node) {
        const message = `adds components to "${key}", which the prefab does not have`;
        this.report(file, at, "orphan-added", message);
        continue;
      }
      const components = componentsOf(entity);
      for (const name of Object.keys(components)) {
        if (!Object.hasOwn(node.components, name)) continue;
        const message = `adds ${name} to "${key}", but the prefab has it too; use an override`;
        this.report(file, [...at, name], "shadowed-component", message);
      }
      node.components = { ...node.components, ...components };
    }
    this.entities(scope, file, [...path, "added"], created, prefix);
  }

  /** Resolves parents and references to ids in `all`, so documents that embed this one need no checks. */
  link(
    { nodes }: Scope,
    file: string,
    all: {
      readonly nodes: { has(id: string): boolean };
      readonly instances: ReadonlyMap<string, string>;
    },
  ): void {
    const find = (id: string) => (all.nodes.has(id) ? id : all.instances.get(id));
    for (const node of nodes.values()) {
      if (node.parent !== null) {
        const parent = find(node.parent);
        if (parent === undefined) {
          const message = `parent "${node.parent}" of "${node.id}" does not exist`;
          this.report(file, node.source, "dangling-parent", message);
        }
        node.parent = parent ?? null;
      }
      // What comes from the prefab as it is has been checked there.
      if (node.components !== node.inherited) this.checkComponents(file, node);
      const components: Record<string, JsonObject> = {};
      for (const [name, fields] of Object.entries(node.components)) {
        const isRelation = Boolean(this.registry.get(name)?.relation);
        components[name] = mapComponentReferences(this.registry, name, fields, (id, field) => {
          const target = find(id);
          const isSelf = isRelation && target === node.id;
          if (target !== undefined && !isSelf) return target;
          const problem = isSelf ? "which is the same entity" : "which does not exist";
          const message = `${name}.${field} of "${node.id}" refers to "${id}", ${problem}`;
          const code = isRelation ? "missing-relation" : "dangling-reference";
          this.report(file, node.source, code, message);
          return null;
        });
      }
      node.components = components;
    }
  }

  private checkComponents(file: string, { id, components, source }: Node): void {
    for (const [name, fields] of Object.entries(components)) {
      const type = this.registry.get(name);
      if (type?.relation?.optional === false && typeof own(fields, "target") !== "string") {
        this.report(file, source, "missing-relation", `${name} of "${id}" needs a target`);
      }
      for (const need of type?.needs ?? []) {
        if (Object.hasOwn(components, need)) continue;
        const message = `${name} of "${id}" needs ${need}, which names the other entity in "target"`;
        this.report(file, source, "missing-relation", message);
      }
      for (const [field, value] of Object.entries(fields)) {
        const list = type?.fields.get(field);
        if (list?.kind !== "list" || !isObject(value)) continue;
        const layout = fixedArrayEntries(list, value);
        if (typeof layout === "string") {
          this.report(file, [...source, name, field], "invalid-array-slots", `${id}: ${layout}`);
        }
      }
    }
  }

  private breakCycles({ nodes }: Scope, file: string): void {
    const checked = new Set<string>();
    for (const node of nodes.values()) {
      const trail: string[] = [];
      let at: Node | undefined = node;
      while (at && !checked.has(at.id)) {
        if (trail.includes(at.id)) {
          const loop = [...trail.slice(trail.indexOf(at.id)), at.id].join(" -> ");
          this.report(file, at.source, "parent-cycle", `parents form a cycle: ${loop}`);
          at.parent = null;
          break;
        }
        trail.push(at.id);
        at = at.parent === null ? undefined : nodes.get(at.parent);
      }
      for (const id of trail) checked.add(id);
    }
  }
}

/**
 * Removes an entity of a prefab with what the prefab has below it. An entity of the document that hangs there is not
 * removed: `link` reports that its parent is gone.
 */
function removeSubtree(scope: Scope, root: string, prefix: string): void {
  const doomed = new Set([root]);
  for (let before = 0; before !== doomed.size;) {
    before = doomed.size;
    for (const node of scope.nodes.values()) {
      if (node.parent === null || !node.id.startsWith(prefix)) continue;
      if (doomed.has(node.parent)) doomed.add(node.id);
    }
  }
  for (const id of doomed) scope.nodes.delete(id);
  for (const [instance, target] of scope.instances) {
    if (doomed.has(target)) scope.instances.delete(instance);
  }
}

function cycleError(chain: readonly string[]): DocumentError {
  const message = `prefabs contain each other: ${chain.join(" -> ")}`;
  return new DocumentError({ issues: [{ file: chain[0] as string, path: "", message }] });
}

/** Every prefab file a document uses directly. */
export function prefabsUsedBy(doc: SourceDocument): string[] {
  const refs = new Set<string>();
  const visit = (source: JsonObject) => {
    const ref = textOf(source, "prefab") ?? textOf(source, "base");
    if (ref !== undefined) refs.add(prefabFile(ref));
    for (const entity of Object.values(layerOf(source).added)) visit(entity);
  };
  visit(doc);
  for (const entity of Object.values(entitiesOf(doc))) visit(entity);
  return [...refs].sort(compareKeys);
}

/** The entity as it is now; the object from before if it is the same. */
function resolvedEntity(node: Node, before: ResolvedEntity | undefined): ResolvedEntity {
  const { id, parent, components, inherited } = node;
  const same =
    before !== undefined &&
    before.parent === parent &&
    jsonEqual(before.components, components) &&
    jsonEqual(before.inherited, inherited);
  return same ? before : { id, parent, components, inherited };
}

function finish(memo: Memo, resolved: Omit<ResolvedDocument, "diagnostics">): ResolvedDocument {
  const of = (file: string) =>
    [...(memo.problems.get(file) ?? [])].sort(
      (a, b) =>
        compareKeys(a.path, b.path) ||
        compareKeys(a.code, b.code) ||
        compareKeys(a.message, b.message),
    );
  const prefabs = [...memo.problems.keys()].filter((file) => file !== resolved.file);
  const diagnostics = [...prefabs.sort(compareKeys), resolved.file].flatMap(of);
  const result = { ...resolved, diagnostics };
  memos.set(result, memo);
  return result;
}

/**
 * The result for a document in which only the values of some entities are different from `previous`: the same
 * entities, parents and prefabs. Null if more has changed.
 */
function updated(
  previous: ResolvedDocument,
  memo: Memo,
  documents: DocumentSet,
  doc: SourceDocument,
): ResolvedDocument | null {
  const { file } = previous;
  const before = memo.sources.get(file);
  if (!before || !(memo.uses.get(file) ?? []).every(unchangedIn(memo, documents))) return null;
  if (before === doc) return previous;
  const ids = changedEntities(before, doc);
  if (!ids) return null;
  const changed: Record<string, EntitySource> = {};
  for (const id of ids) {
    const [a, b] = [own(entitiesOf(before), id), own(entitiesOf(doc), id)];
    if (!a || !b || textOf(a, "parent") !== textOf(b, "parent")) return null;
    if (textOf(a, "prefab") !== textOf(b, "prefab")) return null;
    changed[id] = b;
  }
  const problems = memo.problems.get(file) ?? [];
  // It belongs to all entities of the cycle, but is reported at one.
  if (problems.some((d) => d.code === "parent-cycle")) return null;

  const resolver = new Resolver(documents, memo.registry, memo);
  const scope: Scope = { nodes: new Map(), instances: new Map(), root: null };
  resolver.entities(scope, file, ["entities"], changed, "");
  const isChanged = (id: string) => {
    const end = id.indexOf("/");
    return Object.hasOwn(changed, end < 0 ? id : id.slice(0, end));
  };
  const count = (ids: Iterable<string>) => [...ids].filter(isChanged).length;
  if (count(previous.entities.keys()) !== scope.nodes.size) return null;
  if (count(previous.instances.keys()) !== scope.instances.size) return null;
  for (const [id, root] of scope.instances) if (previous.instances.get(id) !== root) return null;
  for (const id of scope.nodes.keys()) if (!previous.entities.has(id)) return null;
  resolver.link(scope, file, { nodes: previous.entities, instances: previous.instances });
  resolver.checkNames(file, { entities: changed });

  const entities = new Map(previous.entities);
  for (const node of scope.nodes.values()) {
    const old = previous.entities.get(node.id);
    if (old?.parent !== node.parent) return null;
    entities.set(node.id, resolvedEntity(node, old));
  }
  // Paths are "/entities/<id>" and deeper.
  const kept = problems.filter((d) => !Object.hasOwn(changed, d.path.split("/")[2] ?? ""));
  const sources = new Map(memo.sources);
  for (const [k, v] of resolver.sources) sources.set(k, v);
  sources.set(file, doc);

  const uses = new Map(memo.uses);
  for (const [k, v] of resolver.uses) {
    if (k !== file) uses.set(k, v);
  }
  const directUses = prefabsUsedBy(doc);
  if (directUses.length > 0) uses.set(file, directUses);
  else uses.delete(file);

  const prefabs = new Map(memo.prefabs);
  for (const [k, v] of resolver.prefabs) prefabs.set(k, v);

  const reachable = new Set<string>([file]);
  const queue = [...directUses];
  while (queue.length > 0) {
    const dep = queue.pop()!;
    if (reachable.has(dep)) continue;
    reachable.add(dep);
    for (const nested of uses.get(dep) ?? []) {
      if (!reachable.has(nested)) queue.push(nested);
    }
  }

  const nextProblems = new Map<string, readonly Diagnostic[]>();
  for (const [k, v] of memo.problems) {
    if (k !== file && reachable.has(k)) nextProblems.set(k, v);
  }
  for (const [k, v] of resolver.problems) {
    if (k !== file && reachable.has(k)) nextProblems.set(k, v);
  }
  nextProblems.set(file, [...kept, ...(resolver.problems.get(file) ?? [])]);

  const next: Memo = {
    ...memo,
    sources,
    uses,
    prefabs,
    problems: nextProblems,
  };
  const { instances, root, ui } = previous;
  return finish(next, { file, entities, instances, root, ...(ui && { ui }) });
}

function resolveUi(doc: SourceDocument): readonly SceneUiRef[] | undefined {
  const entries = Object.entries(uiOf(doc));
  if (entries.length === 0) return undefined;
  return entries
    .map(([key, decl]): SceneUiRef => ({
      key,
      id: decl.id,
      ...(decl.layer !== undefined && { layer: decl.layer }),
      order: decl.order ?? 0,
      props: decl.props ?? {},
    }))
    .sort((a, b) => a.order - b.order || compareKeys(a.key, b.key));
}

/**
 * Expands every prefab of a document: prefab defaults, then variant overrides, then instance overrides.
 * Throws if prefabs contain each other; every other problem is a diagnostic.
 *
 * With an earlier result for the same file, only what changed is done again, and every entity that is the same
 * as then is the same object: compare with `===` to find the others. What is equal in the documents should be
 * the same object too, as after a command.
 */
export function resolveDocument(
  documents: DocumentSet,
  registry: ComponentRegistry,
  file: string,
  previous?: ResolvedDocument,
): ResolvedDocument {
  const doc = documents.get(file);
  if (!doc)
    throw new DocumentError({
      issues: [{ file, path: "", message: "this document is not loaded" }],
    });
  const last = previous?.file === file ? memos.get(previous) : undefined;
  const memo = last?.registry === registry ? last : undefined;
  if (previous && memo) {
    const result = updated(previous, memo, documents, doc);
    if (result) return result;
  }
  const resolver = new Resolver(documents, registry, memo);
  resolver.sources.set(file, doc);
  const { nodes, instances, root } = resolver.document(file, doc);
  const entities = new Map<string, ResolvedEntity>();
  for (const id of [...nodes.keys()].sort(compareKeys)) {
    const before = memo && previous?.entities.get(id);
    entities.set(id, resolvedEntity(nodes.get(id) as Node, before));
  }
  const { sources, uses, prefabs, problems } = resolver;
  const ui = root === null ? resolveUi(doc) : undefined;
  return finish(
    { registry, sources, uses, prefabs, problems },
    { file, entities, instances, root, ...(ui && { ui }) },
  );
}
