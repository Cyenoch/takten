import type { PrefabBinding } from "./load";
import { DocumentError, jsonPointer, type DocumentIssue } from "./errors";
import { documentKind, isEntityPath, isLocalId, isPrefabRef, isReservedKey } from "./ids";
import {
  changedKeys,
  isDocumentValue,
  isObject,
  own,
  sortedKeys,
  stringifyCanonical,
  type JsonObject,
  type JsonValue,
} from "./json";
import {
  fieldWriteError,
  isOmittable,
  normalizeField,
  validateList,
  type ComponentRegistry,
  type ComponentType,
} from "./registry";

/**
 * A scene or prefab in memory: the canonical JSON of the file without `versions`, with every component
 * at its current version. Never mutated; editing produces a new object that shares unchanged parts.
 */
export type SourceDocument = JsonObject;
export type DocumentSet = ReadonlyMap<string, SourceDocument>;

/** An entity as written: `parent` plus components, or `parent`, `prefab` and an instance layer. */
export type EntitySource = JsonObject;

export type EntityDomain = "game" | "presentation";
export type EntityDomainDoc =
  | {
      readonly domain?: "game";
      readonly components: ComponentMap;
      readonly presentation?: { readonly components: ComponentMap };
    }
  | {
      readonly domain: "presentation";
      readonly components: ComponentMap;
      readonly presentation?: never;
    };

export function visualComponentsOf(entity: EntitySource): ComponentMap | undefined {
  return (own(entity, "presentation") as JsonObject | undefined)?.components as
    ComponentMap | undefined;
}

export function bindingOf(doc: SourceDocument): PrefabBinding | undefined {
  return own(doc, "dynamicBinding") as unknown as PrefabBinding | undefined;
}

type Fields = JsonObject;
export type ComponentMap = Readonly<Record<string, Fields>>;

/** Declared UI screen/overlay entry on a `.scene` document. */
export interface SceneUiDeclaration {
  readonly id: string;
  readonly layer?: string;
  readonly order?: number;
  readonly props?: JsonObject;
}

// The shape of a SourceDocument is checked when it is created, so these only give it types.

export function entitiesOf(doc: SourceDocument): Readonly<Record<string, EntitySource>> {
  return (own(doc, "entities") ?? {}) as Record<string, EntitySource>;
}

export function uiOf(doc: SourceDocument): Readonly<Record<string, SceneUiDeclaration>> {
  return (own(doc, "ui") ?? {}) as unknown as Readonly<Record<string, SceneUiDeclaration>>;
}

export function textOf(
  object: JsonObject,
  key: "parent" | "prefab" | "base" | "root",
): string | undefined {
  return own(object, key) as string | undefined;
}

export function componentsOf(entity: EntitySource): ComponentMap {
  const out: Record<string, Fields> = {};
  for (const key of sortedKeys(entity)) {
    if (!isReservedKey(key)) out[key] = entity[key] as Fields;
  }
  return out;
}

/** The changes an instance (or a variant prefab) makes to the prefab it comes from. */
export interface Layer {
  readonly overrides: Readonly<Record<string, ComponentMap>>;
  /** With `parent`: a new entity. Without: components added to an entity of the prefab. */
  readonly added: Readonly<Record<string, EntitySource>>;
  readonly removed: Readonly<Record<string, true | Readonly<Record<string, true>>>>;
}

export function layerOf(source: JsonObject): Layer {
  return {
    overrides: own(source, "overrides") ?? {},
    added: own(source, "added") ?? {},
    removed: own(source, "removed") ?? {},
  } as unknown as Layer;
}

class Reader {
  readonly issues: DocumentIssue[] = [];

  constructor(
    private readonly file: string,
    private readonly registry: ComponentRegistry,
    /** Versions the file was written with; null when the document is already current. */
    private readonly versions: Readonly<Record<string, number>> | null,
  ) {}

  fail(path: readonly string[], message: string): void {
    this.issues.push({ file: this.file, path: jsonPointer(path), message });
  }

  private object(path: readonly string[], value: unknown): JsonObject {
    if (isObject(value)) return value;
    this.fail(path, "expected an object");
    return {};
  }

  private component(path: readonly string[], name: string): ComponentType | undefined {
    const type = this.registry.get(name);
    if (!type) this.fail(path, `unknown component "${name}"`);
    return type;
  }

  fields(path: readonly string[], type: ComponentType, raw: unknown, mode: "full" | "override") {
    let written = this.object(path, raw);
    for (let v = own(this.versions ?? undefined, type.name) ?? 1; this.versions; v++) {
      const migrate = type.migrations[v];
      if (v >= type.version || !migrate) break;
      written = migrate(written, type, mode);
    }
    const out: Record<string, JsonValue> = {};
    for (const name of sortedKeys(written)) {
      const at = [...path, name];
      const field = type.fields.get(name);
      const unknown = written[name];
      if (!field && mode === "override" && isDocumentValue(unknown)) {
        // Kept so that nothing is lost; `resolveDocument` reports it as an orphan.
        if (!isObject(unknown) || Object.keys(unknown).length > 0) out[name] = unknown;
        continue;
      }
      if (!field) {
        this.fail(at, `${type.name} has no field "${name}"`);
        continue;
      }
      const denied = fieldWriteError(type, name, "source");
      if (denied) {
        this.fail(at, `${denied}. Remove the assignment or supply a versioned migration.`);
        continue;
      }
      const value = normalizeField(field, written[name], mode, (message, item) =>
        this.fail(item === undefined ? at : [...at, item], message),
      );
      if (value === undefined) continue;
      if (mode === "full" && field.kind === "list" && isObject(value)) {
        validateList(type, name, field, value, (field, reason) =>
          this.fail([...path, field], reason),
        );
      }
      // An override equal to the default still overrides a different value in the prefab.
      if (mode === "full" && isOmittable(field, value)) continue;
      if (mode === "override" && isObject(value) && Object.keys(value).length === 0) continue;
      out[name] = value;
    }
    return out;
  }

  private components(
    path: readonly string[],
    raw: JsonObject,
    out: Record<string, JsonValue>,
    mode: "full" | "override" = "full",
  ) {
    if (Object.hasOwn(raw, "components")) {
      const nested = this.object([...path, "components"], raw.components);
      for (const key of sortedKeys(nested)) {
        const at = [...path, "components", key];
        if (Object.hasOwn(raw, key)) this.fail(at, "duplicate component in the same layer");
        const type = this.component(at, key);
        if (type) out[key] = this.fields(at, type, nested[key], mode);
      }
    }
    if (Object.hasOwn(raw, "presentation")) {
      const at = [...path, "presentation"];
      const visual = this.object(at, raw.presentation);
      for (const key of sortedKeys(visual))
        if (key !== "components") this.fail([...at, key], "expected components");
      const map = this.object([...at, "components"], visual.components);
      const fields: Record<string, JsonObject> = {};
      for (const name of sortedKeys(map)) {
        const where = [...at, "components", name];
        if (name === "Transform3D" || name === "Transform2D")
          this.fail(where, "a mixed anchor inherits its game transform");
        const type = this.component(where, name);
        if (!type) continue;
        const value = this.fields(where, type, map[name], mode);
        if (mode === "full" || Object.keys(value).length) fields[name] = value;
      }
      if (Object.keys(fields).length) out.presentation = { components: fields };
    }
    for (const name of sortedKeys(raw)) {
      if (isReservedKey(name)) continue;
      const type = this.component([...path, name], name);
      if (!type) continue;
      const value = this.fields([...path, name], type, raw[name], mode);
      if (mode === "full" || Object.keys(value).length) out[name] = value;
    }
  }

  private prefabRef(path: readonly string[], value: unknown): string {
    if (typeof value === "string" && isPrefabRef(value)) return value;
    this.fail(path, `expected a prefab path such as "prefabs/slime" (no extension)`);
    return "";
  }

  entity(path: readonly string[], raw: unknown): EntitySource {
    const source = this.object(path, raw);
    const out: Record<string, JsonValue> = {};
    const parent = own(source, "parent");
    if (parent !== undefined) {
      if (typeof parent === "string" && isEntityPath(parent)) out["parent"] = parent;
      else this.fail([...path, "parent"], "expected an entity id");
    }
    if (Object.hasOwn(source, "prefab")) {
      out["prefab"] = this.prefabRef([...path, "prefab"], source["prefab"]);
      for (const key of sortedKeys(source)) {
        if (key === "placement") {
          const value = this.object([...path, key], source[key]);
          const { kind, source: owner, id, baseline } = value;
          if (
            (kind !== "map" && kind !== "scatter") ||
            typeof owner !== "string" ||
            !owner ||
            typeof id !== "string" ||
            !isLocalId(id) ||
            !isObject(baseline) ||
            !Object.entries(baseline).every(
              ([root, components]) =>
                isLocalId(root) &&
                isObject(components) &&
                Object.values(components).every(
                  (fields) => isObject(fields) && isDocumentValue(fields),
                ),
            ) ||
            Object.keys(value).some((key) => !["kind", "source", "id", "baseline"].includes(key))
          )
            this.fail(
              [...path, key],
              "expected placement kind, source, object ID and baseline fields",
            );
          else out.placement = { kind, source: owner, id, baseline };
          continue;
        }
        if (["parent", "prefab", "overrides", "added", "removed"].includes(key)) continue;
        this.fail([...path, key], `an instance changes components through "overrides" and "added"`);
      }
      this.layer(path, source, out);
      return out;
    }
    for (const key of ["overrides", "added", "removed", "placement"]) {
      if (Object.hasOwn(source, key))
        this.fail([...path, key], `only an instance can have "${key}"`);
    }
    if (source.domain === "presentation") {
      out.domain = source.domain;
      if (source.presentation !== undefined)
        this.fail(
          [...path, "presentation"],
          "a presentation part cannot have another presentation layer",
        );
    } else if (source.domain !== undefined && source.domain !== "game") {
      this.fail([...path, "domain"], "expected game or presentation");
    }
    this.components(path, source, out);
    return out;
  }

  entityMap(path: readonly string[], raw: unknown): Record<string, EntitySource> {
    const source = this.object(path, raw);
    const out: Record<string, EntitySource> = {};
    for (const id of sortedKeys(source)) {
      if (!isLocalId(id)) {
        this.fail([...path, id], `"${id}" is not a valid id (letters, digits, "-" and "_")`);
      } else {
        out[id] = this.entity([...path, id], source[id]);
      }
    }
    return out;
  }

  /** Reads `overrides`, `added` and `removed`; whatever says nothing is left out. */
  layer(path: readonly string[], source: JsonObject, out: Record<string, JsonValue>): void {
    const read = (
      section: "overrides" | "added" | "removed",
      one: (at: readonly string[], key: string, value: unknown) => JsonValue,
    ) => {
      if (!Object.hasOwn(source, section)) return;
      const raw = this.object([...path, section], source[section]);
      const kept: Record<string, JsonValue> = {};
      for (const key of sortedKeys(raw)) {
        const at = [...path, section, key];
        if (!isEntityPath(key)) {
          this.fail(at, `"${key}" is not an entity id`);
          continue;
        }
        const value = one(at, key, raw[key]);
        if (!isObject(value) || Object.keys(value).length > 0) kept[key] = value;
      }
      if (Object.keys(kept).length > 0) out[section] = kept;
    };

    read("added", (at, key, value) => {
      const raw = this.object(at, value);
      if (Object.hasOwn(raw, "parent")) {
        if (!isLocalId(key)) this.fail(at, `a new entity needs a single id, not a path`);
        return this.entity(at, raw);
      }
      const components: Record<string, JsonValue> = {};
      for (const reserved of sortedKeys(raw).filter(isReservedKey)) {
        if (reserved === "presentation" || reserved === "components") continue;
        this.fail([...at, reserved], `a new entity needs a "parent"`);
      }
      this.components(at, raw, components);
      return components;
    });

    read("overrides", (at, _key, value) => {
      const raw = this.object(at, value);
      const components: Record<string, JsonValue> = {};
      for (const key of sortedKeys(raw))
        if (isReservedKey(key) && key !== "presentation" && key !== "components")
          this.fail([...at, key], "expected component overrides");
      this.components(at, raw, components, "override");
      return components;
    });

    read("removed", (at, _key, value) => {
      if (value === true) return true;
      const raw = this.object(at, value);
      for (const name of sortedKeys(raw)) {
        if (name === "presentation") {
          const visual = this.object([...at, name], raw[name]);
          const components = this.object([...at, name, "components"], visual.components);
          for (const key of sortedKeys(components))
            if (components[key] !== true)
              this.fail([...at, name, "components", key], "expected true");
          continue;
        }
        if (raw[name] !== true) this.fail([...at, name], "expected true");
      }
      return raw;
    });
  }

  private checkUiProps(path: readonly string[], raw: unknown): JsonObject {
    const source = this.object(path, raw);
    const out: Record<string, JsonValue> = {};
    for (const key of sortedKeys(source)) {
      const at = [...path, key];
      const value = source[key];
      if (isObject(value)) {
        out[key] = this.checkUiProps(at, value);
      } else if (
        value === null ||
        typeof value === "string" ||
        typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value))
      ) {
        out[key] = value === 0 ? 0 : value;
      } else {
        this.fail(
          at,
          Array.isArray(value)
            ? "documents have no arrays; use a keyed object instead"
            : "expected a finite JSON value",
        );
      }
    }
    return out;
  }

  private uiEntry(path: readonly string[], raw: unknown): JsonObject {
    const source = this.object(path, raw);
    const allowed = ["id", "layer", "order", "props"];
    for (const key of sortedKeys(source)) {
      if (!allowed.includes(key)) {
        this.fail([...path, key], `unexpected key; expected ${allowed.join(", ")}`);
      }
    }
    const out: Record<string, JsonValue> = {};
    const id = own(source, "id");
    if (typeof id === "string" && id.length > 0) {
      out["id"] = id;
    } else {
      this.fail([...path, "id"], "expected a non-empty UI screen/overlay id");
    }
    if (Object.hasOwn(source, "layer")) {
      const layer = source["layer"];
      if (typeof layer === "string" && layer.length > 0) out["layer"] = layer;
      else this.fail([...path, "layer"], "expected a non-empty layer name");
    }
    if (Object.hasOwn(source, "order")) {
      const order = source["order"];
      if (typeof order === "number" && Number.isFinite(order)) {
        const normalized = order === 0 ? 0 : order;
        if (normalized !== 0) out["order"] = normalized;
      } else {
        this.fail([...path, "order"], "expected a finite number");
      }
    }
    if (Object.hasOwn(source, "props")) {
      const props = this.checkUiProps([...path, "props"], source["props"]);
      if (Object.keys(props).length > 0) out["props"] = props;
    }
    return out;
  }

  private uiMap(path: readonly string[], raw: unknown): Record<string, JsonObject> {
    const source = this.object(path, raw);
    const out: Record<string, JsonObject> = {};
    for (const key of sortedKeys(source)) {
      if (!isLocalId(key)) {
        this.fail([...path, key], `"${key}" is not a valid id (letters, digits, "-" and "_")`);
      } else {
        out[key] = this.uiEntry([...path, key], source[key]);
      }
    }
    return out;
  }

  document(raw: unknown): SourceDocument {
    const source = this.object([], raw);
    const out: Record<string, JsonValue> = {};
    const isPrefab = documentKind(this.file) === "prefab";
    const isVariant = isPrefab && Object.hasOwn(source, "base");
    const allowed = isVariant
      ? ["base", "overrides", "added", "removed"]
      : isPrefab
        ? ["root", "entities"]
        : ["entities", "ui"];
    if (isPrefab) {
      allowed.push("dynamicBinding");
      if (Object.hasOwn(source, "dynamicBinding")) {
        const binding = this.object(["dynamicBinding"], source.dynamicBinding);
        const declaration: Record<string, string[]> = {};
        for (const key of sortedKeys(binding))
          if (key !== "sources" && key !== "appearances")
            this.fail(["dynamicBinding", key], "expected sources or appearances");
        for (const key of ["sources", "appearances"]) {
          const values = binding[key];
          if (key === "appearances" && values === undefined) continue;
          if (!Array.isArray(values) || (key === "sources" && !values.length)) {
            this.fail(
              ["dynamicBinding", key],
              "expected a nonempty source list or an array of appearance names",
            );
            continue;
          }
          const seen = new Set<string>();
          for (const [index, value] of values.entries()) {
            if (
              typeof value !== "string" ||
              !(key === "sources" ? isEntityPath(value) : isLocalId(value)) ||
              seen.has(value)
            ) {
              this.fail(["dynamicBinding", key, String(index)], "expected a unique stable id");
            } else seen.add(value);
          }
          declaration[key] = [...seen];
        }
        out.dynamicBinding = declaration;
      }
    }
    for (const key of sortedKeys(source)) {
      if (key === "versions" && this.versions) continue;
      if (!allowed.includes(key))
        this.fail([key], `unexpected key; expected ${allowed.join(", ")}`);
    }
    if (isVariant) {
      out["base"] = this.prefabRef(["base"], source["base"]);
      this.layer([], source, out);
      return out;
    }
    const entities = this.entityMap(["entities"], own(source, "entities"));
    out["entities"] = entities;
    if (!isPrefab) {
      if (Object.hasOwn(source, "ui")) {
        const ui = this.uiMap(["ui"], source["ui"]);
        if (Object.keys(ui).length > 0) out["ui"] = ui;
      }
      return out;
    }
    const root = own(source, "root");
    if (typeof root !== "string" || !own(entities, root)) {
      this.fail(["root"], "expected the id of one of the entities");
      return out;
    }
    out["root"] = root;
    for (const [id, entity] of Object.entries(entities)) this.prefabParent(id, entity, root);
    return out;
  }

  prefabParent(id: string, entity: EntitySource, root: string): void {
    const hasParent = Object.hasOwn(entity, "parent");
    if (id === root && hasParent) this.fail(["entities", id, "parent"], "the root has no parent");
    if (id !== root && !hasParent) {
      this.fail(["entities", id], `every entity except the root "${root}" needs a "parent"`);
    }
  }
}

function assertKind(file: string): void {
  if (documentKind(file) === null) {
    const message = `a document file ends in ".scene" or ".prefab"`;
    throw new DocumentError({ issues: [{ file, path: "", message }] });
  }
}

function readVersions(
  raw: unknown,
  file: string,
  registry: ComponentRegistry,
): Record<string, number> {
  const issues: DocumentIssue[] = [];
  const out: Record<string, number> = {};
  const source = isObject(raw) ? (own(raw, "versions") ?? {}) : {};
  const fail = (path: string[], message: string) =>
    issues.push({ file, path: jsonPointer(["versions", ...path]), message });
  if (!isObject(source)) fail([], "expected an object");
  else {
    for (const [name, version] of Object.entries(source)) {
      const current = registry.get(name)?.version;
      if (typeof version !== "number" || !Number.isInteger(version) || version < 1) {
        fail([name], "expected a version number");
      } else if (current !== undefined && version > current) {
        fail([name], `written by a newer build (version ${version}, this build has ${current})`);
      } else {
        out[name] = version;
      }
    }
  }
  if (issues.length > 0) throw new DocumentError({ issues });
  return out;
}

function read(
  raw: unknown,
  file: string,
  registry: ComponentRegistry,
  versions: Readonly<Record<string, number>> | null,
): SourceDocument {
  assertKind(file);
  const reader = new Reader(file, registry, versions);
  const doc = reader.document(raw);
  if (reader.issues.length > 0) throw new DocumentError({ issues: reader.issues });
  return doc;
}

/** Checks the JSON of a file, migrates its components and brings it into canonical form. */
export function decodeDocument(
  raw: unknown,
  file: string,
  registry: ComponentRegistry,
): SourceDocument {
  return read(raw, file, registry, readVersions(raw, file, registry));
}

/** Like `decodeDocument` for a document built in memory, whose components are already current. */
export function normalizeDocument(
  doc: unknown,
  file: string,
  registry: ComponentRegistry,
): SourceDocument {
  return read(doc, file, registry, null);
}

/**
 * Ids of the entities that are not the same object in both, including new and deleted ones. Null if something
 * else is different too, or if the document is a variant, which has no entities of its own.
 */
export function changedEntities(before: SourceDocument, after: SourceDocument): string[] | null {
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key !== "entities" && own(before, key) !== own(after, key)) return null;
  }
  if (!Object.hasOwn(before, "entities") || !Object.hasOwn(after, "entities")) return null;
  return changedKeys(entitiesOf(before), entitiesOf(after));
}

/** `normalizeDocument` for some entities of a document whose other parts are canonical already. */
export function normalizeEntities(
  doc: SourceDocument,
  ids: readonly string[],
  file: string,
  registry: ComponentRegistry,
): ReadonlyMap<string, EntitySource | undefined> {
  const reader = new Reader(file, registry, null);
  const entities = entitiesOf(doc);
  const root = textOf(doc, "root");
  const out = new Map<string, EntitySource | undefined>();
  for (const id of ids) {
    const entity = own(reader.entityMap(["entities"], pick(entities, id)), id);
    if (entity && root !== undefined) reader.prefabParent(id, entity, root);
    if (!entity && id === root) reader.fail(["root"], "expected the id of one of the entities");
    out.set(id, entity);
  }
  if (reader.issues.length > 0) throw new DocumentError({ issues: reader.issues });
  return out;
}

const pick = (entities: Readonly<Record<string, EntitySource>>, id: string): JsonObject => {
  const entity = own(entities, id);
  return entity === undefined ? {} : { [id]: entity };
};

export function parseDocument(
  text: string,
  file: string,
  registry: ComponentRegistry,
): SourceDocument {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw new DocumentError({
      issues: [{ file, path: "", message: `not valid JSON: ${String(error)}` }],
    });
  }
  return decodeDocument(raw, file, registry);
}

/** Calls `visit` for every place in a document that holds fields of a component. */
export function eachComponentIn(
  doc: SourceDocument,
  visit: (name: string, fields: Fields, path: readonly string[]) => void,
): void {
  const layer = (source: JsonObject, path: readonly string[]) => {
    const { overrides, added } = layerOf(source);
    for (const [key, components] of Object.entries(overrides)) {
      visitComponents(components, [...path, "overrides", key]);
    }
    for (const [key, entity] of Object.entries(added)) visitEntity(entity, [...path, "added", key]);
  };
  const visitComponents = (entity: EntitySource, path: readonly string[]) => {
    for (const [name, fields] of Object.entries(componentsOf(entity)))
      visit(name, fields, [...path, name]);
    for (const [name, fields] of Object.entries(visualComponentsOf(entity) ?? {}))
      visit(name, fields, [...path, "presentation", "components", name]);
  };
  const visitEntity = (entity: EntitySource, path: readonly string[]) => {
    visitComponents(entity, path);
    layer(entity, path);
  };
  for (const [id, entity] of Object.entries(entitiesOf(doc))) visitEntity(entity, ["entities", id]);
  layer(doc, []);
}

/**
 * The text of the file. `versions` lists the components that are past version 1.
 * `serializeDocument(parseDocument(text))` returns `text` unchanged when it is already canonical.
 */
export function serializeDocument(
  doc: SourceDocument,
  file: string,
  registry: ComponentRegistry,
): string {
  const canonical = normalizeDocument(doc, file, registry);
  const versions: Record<string, number> = {};
  eachComponentIn(canonical, (name) => {
    const version = registry.get(name)?.version ?? 1;
    if (version > 1) versions[name] = version;
  });
  return stringifyCanonical(
    Object.keys(versions).length > 0 ? { ...canonical, versions } : canonical,
  );
}
