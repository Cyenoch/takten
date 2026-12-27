import {
  NULL_ENTITY,
  defineBlueprint,
  entry,
  tagEntry,
  utf8ByteLength,
  type AnyComponentDef,
  type AnyDataComponentDef,
  type AnyRelationDef,
  type AnyScalarFieldDef,
  type BlueprintDef,
  type BlueprintEntry,
  type ComponentInit,
  type ComponentSchema,
  type EntityId,
  type ExclusiveRelationDef,
  type FieldDef,
  type ScalarLogicalValue,
  type World,
} from "@takten/ecs";
import { App } from "@takten/core";

import type { JsonValue } from "./json";
import { isFileAsset } from "./sceneAssets";

// Part of `@takten/scene/runtime`, which ships with games: nothing here may import the registry or the parser.

/**
 * Resolves a component handle. When deferred, look it up without starting I/O.
 * Use `resolveFileAsset(assets, kind, path, deferred)` for files and sequences.
 * Packages may add kinds of their own: `"string"` for `Text2D.text` is `pinText(world, path)`.
 */
export type ResolveAsset = (kind: string, path: string, deferred?: boolean) => number;

export const SCENE_DATA_VERSION = 1;

/** Names in index order, or name to index, e.g. `layers.defs.map((l) => l.name)` or `defineBuses()`. */
export type NameList = readonly string[] | Readonly<Record<string, number>>;

/** Name to index; throws if a name is used twice or is not a plain id. */
export function nameIndices(listName: string, list: NameList): ReadonlyMap<string, number> {
  const entries: [string, number][] = Array.isArray(list)
    ? (list as readonly string[]).map((name, i) => [name, i])
    : Object.entries(list);
  const out = new Map<string, number>();
  const taken = new Set<number>();
  for (const [name, index] of entries) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) {
      throw new Error(
        `[scene] names "${listName}": "${name}" is not a valid name (letters, digits, "-", "_")`,
      );
    }
    if (out.has(name) || taken.has(index) || !Number.isInteger(index) || index < 0) {
      throw new Error(
        `[scene] names "${listName}": "${name}" (${index}) is given twice or not an index`,
      );
    }
    out.set(name, index);
    taken.add(index);
  }
  return out;
}

/** The value of a field that stores a name: one name, or names separated by spaces for a mask. */
export interface NamedValue {
  readonly names: string;
  readonly value: string;
  readonly mask?: true;
}

export interface AssetValue {
  readonly asset: string;
  readonly path: string;
  /** Systems of the simulation read it. */
  readonly inSteps?: true;
  readonly deferred?: true;
}
/** An entity field holds an index into `entities`, or null. */
export type ScalarData = string | number | boolean | null | AssetValue | NamedValue;
export type FieldData = ScalarData | readonly ScalarData[];

/** Runtime UI screen/overlay reference declared by a `.scene` document. */
export interface SceneUiRef {
  readonly key: string;
  readonly id: string;
  readonly layer?: string;
  readonly order: number;
  readonly props: Readonly<Record<string, JsonValue>>;
}

export interface EntityData {
  readonly id: string;
  /** Index into `entities`, or -1. */
  readonly parent: number;
  /** Name of the relation to an index into `entities`, or -1. Not there if it has none. */
  readonly relations?: Readonly<Record<string, number>>;
  readonly components: Readonly<Record<string, Readonly<Record<string, FieldData>>>>;
}

/** Stable game parts recorded when this prefab is spawned dynamically. */
export interface PrefabBinding {
  readonly sources: readonly string[];
  readonly appearances?: readonly string[];
}

export type PresentationLink =
  | { readonly kind: "scene"; readonly part: string }
  | { readonly kind: "anchor"; readonly part: string; readonly source: string }
  | { readonly kind: "child"; readonly part: string; readonly parent: string };

export interface PresentationData {
  readonly fields: SceneData["fields"];
  readonly entities: readonly EntityData[];
  readonly links: readonly PresentationLink[];
  readonly revision: string;
}

/** Shipped document with each table indexed independently in stable part order. */
export interface SceneData {
  readonly presentation?: PresentationData;
  readonly dynamicBinding?: PrefabBinding;
  readonly formatVersion: typeof SCENE_DATA_VERSION;
  readonly file: string;
  /** Index of the root entity; only for prefabs. */
  readonly root?: number;
  /** Storage type of every field, e.g. `f64` or `eid[4]`, to notice data from another build. */
  readonly fields: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /** Sorted by stable id. */
  readonly entities: readonly EntityData[];
  /** Optional UI overlays declared on the scene, sorted deterministically by `(order, key)`. */
  readonly ui?: readonly SceneUiRef[];
}

/** Entity fields of one component: indices into `entities`, or -1 for null. */
export interface CompiledReferences {
  readonly def: AnyDataComponentDef;
  readonly fields: Readonly<Record<string, number | readonly number[]>>;
}

/** `target` is an index into `entities`, or -1: it has none. */
export interface CompiledRelation {
  readonly def: ExclusiveRelationDef;
  readonly target: number;
}

export interface CompiledEntity {
  readonly id: string;
  /** Index into `entities`, or -1. */
  readonly parent: number;
  /** Every component with its final values; entity fields are null here and listed in `references`. */
  readonly blueprint: BlueprintDef;
  readonly references: readonly CompiledReferences[];
  readonly relations: readonly CompiledRelation[];
}

/** Ready to spawn as often as needed, in any World that has the components. */
export interface CompiledPresentation {
  readonly entities: readonly CompiledEntity[];
  readonly links: readonly PresentationLink[];
  readonly assets: readonly number[];
  readonly revision: string;
}

export interface CompiledScene {
  readonly presentation?: CompiledPresentation;
  readonly file: string;
  /** Also validate previews compiled for a standalone World without the game plugins. */
  readonly validateSpatialSpawn?: SpatialSpawnValidator;
  /** Sorted by stable id. */
  readonly entities: readonly CompiledEntity[];
  /** Declared UI overlays for this scene, sorted deterministically by `(order, key)`. */
  readonly ui?: readonly SceneUiRef[];
}

/** Check the complete instance before reserving IDs. The optional continuation records
 * the IDs of a deferred spawn for other instances attached before the same flush. */
export type SpatialSpawnValidator = (
  world: World,
  scene: CompiledScene,
  overrides: Readonly<Record<string, Readonly<Record<string, ComponentInit<ComponentSchema>>>>>,
  parent?: EntityId,
  replace?: ReadonlyMap<EntityId, string>,
) => void | ((ids: readonly EntityId[]) => void);

/**
 * Entity id, then component, then field, with the types the component stores: handles and numbers, not
 * paths and names. Parts without overridable fields have the type `never`.
 */
export type PrefabShape = Readonly<
  Record<string, Readonly<Record<string, Readonly<Record<string, unknown>>>>>
>;

declare const shape: unique symbol;

/** `TShape` comes from the generated types; without them every name is accepted and checked on spawning. */
export interface CompiledPrefab<TShape = PrefabShape> extends CompiledScene {
  readonly dynamicBinding?: PrefabBinding;
  /** Full display plan for reconciliation across independent branch spawns. */
  readonly originalPresentation?: CompiledPresentation;
  /** Index of the root entity. */
  readonly root: number;
  readonly partIds: readonly Extract<keyof TShape, string>[];
  /** @internal File handles for development-time preparation checks. */
  readonly assetHandles?: readonly number[];
  readonly [shape]?: TShape;
}

/** A prefab file that knows what is in it. */
export type PrefabFile<TShape> = string & { readonly [shape]?: TShape };

/** What `generatePrefabTypes` exports as `prefabFiles`. */
export type PrefabFiles<TShapes> = { readonly [K in keyof TShapes]: PrefabFile<TShapes[K]> };

export type CompiledPrefabs<TShapes> = {
  readonly [K in keyof TShapes]: CompiledPrefab<TShapes[K]>;
};

function scalarStorageType(def: AnyScalarFieldDef): string {
  if (def.symbols !== undefined) return `symbol:${def.kind}`;
  if (def.stringBytes !== undefined) return `string:${def.stringBytes}`;
  return def.kind;
}

export function storageType(def: FieldDef): string {
  return def.isFixedArray
    ? `${scalarStorageType(def.element)}[${def.length}]`
    : scalarStorageType(def);
}

export interface LoadOptions {
  /** null omits visual resource acquisition on a headless host. */
  readonly presentationComponents?: ReadonlyMap<string, AnyComponentDef> | null;
  /** The components of the App, by name. */
  readonly components: ReadonlyMap<string, AnyComponentDef>;
  /** Those of the App, by name. */
  readonly relations: ReadonlyMap<string, AnyRelationDef>;
  readonly resolveAsset: ResolveAsset;
  /** The same lists the project gave its registry, e.g. `{ layer: layerNames, bus: buses }`. */
  readonly names?: Readonly<Record<string, NameList>>;
}

/** @internal Resolves one compiled `ScalarData` entry against its ECS scalar field definition. */
export function resolveScalarFieldData(
  elemDef: AnyScalarFieldDef,
  value: ScalarData,
  where: string,
  options: Pick<LoadOptions, "resolveAsset" | "names">,
  fail: (what: string) => never,
): ScalarLogicalValue {
  if (elemDef.symbols !== undefined) {
    if (typeof value !== "string" || !elemDef.symbols.includes(value)) {
      return fail(`${where}: unknown symbol ${JSON.stringify(value)}`);
    }
    return value;
  }
  if (elemDef.stringBytes !== undefined) {
    if (typeof value !== "string") {
      return fail(`${where}: expected string, got ${JSON.stringify(value)}`);
    }
    const bytes = utf8ByteLength(value);
    if (bytes > elemDef.stringBytes) {
      return fail(
        `${where}: string ${JSON.stringify(value)} is ${bytes} UTF-8 bytes, exceeding ${elemDef.stringBytes}`,
      );
    }
    return value;
  }
  if (typeof value !== "object" || value === null) return value as ScalarLogicalValue;
  if ("asset" in value)
    return value.deferred
      ? options.resolveAsset(value.asset, value.path, true)
      : options.resolveAsset(value.asset, value.path);
  const list = options.names?.[value.names];
  if (!list) {
    return fail(`${where} names a ${value.names}, but no names "${value.names}" were given`);
  }
  const indices = nameIndices(value.names, list);
  const index = (name: string) =>
    indices.get(name) ?? fail(`${where}: there is no ${value.names} "${name}"`);
  if (!value.mask) return index(value.value);
  let bits = 0;
  for (const name of value.value.split(" ")) if (name !== "") bits |= 1 << index(name);
  return bits >>> 0;
}

/** @internal */
export function loadEntity(
  data: Pick<SceneData, "file" | "fields">,
  entity: EntityData,
  options: LoadOptions,
): CompiledEntity {
  const { file } = data;
  const fail = (what: string): never => {
    throw new Error(`[scene] ${file}: entity "${entity.id}": ${what}`);
  };
  const entries: BlueprintEntry[] = [];
  const references: CompiledReferences[] = [];
  for (const [name, fields] of Object.entries(entity.components)) {
    const def = options.components.get(name);
    if (!def) {
      return fail(
        App.isPresentationOnly(options.components, name)
          ? `"${name}" is presentation-only. Spawn this document into app.presentation.`
          : `the App has no component "${name}"; add the plugin that registers it`,
      );
    }
    const schema: ComponentSchema = def.storage === "tag" ? {} : def.schema;
    const init: Record<string, unknown> = {};
    const refs: Record<string, number | number[]> = {};
    for (const field of Object.keys(schema)) {
      if (!Object.hasOwn(fields, field)) {
        fail(`${name}.${field} is not in the built scene; build the scene again`);
      }
    }
    for (const [field, value] of Object.entries(fields)) {
      const type = data.fields[name]?.[field] ?? "missing";
      const fieldDef = Object.hasOwn(schema, field) ? schema[field] : undefined;
      const actual = fieldDef ? storageType(fieldDef) : "missing";
      if (type !== actual) {
        fail(`${name}.${field} was built as ${type}, but is ${actual} here; build the scene again`);
      }
      if (type.startsWith("eid")) {
        const index = (v: ScalarData) => (v === null ? -1 : (v as number));
        if (Array.isArray(value)) refs[field] = value.map(index);
        else if (value !== null) refs[field] = index(value as ScalarData);
      } else {
        const where = `${name}.${field}`;
        const elemDef = fieldDef!.isFixedArray ? fieldDef!.element : fieldDef!;
        init[field] = Array.isArray(value)
          ? value.map((v: ScalarData) => resolveScalarFieldData(elemDef, v, where, options, fail))
          : resolveScalarFieldData(elemDef, value as ScalarData, where, options, fail);
      }
    }
    if (def.storage === "tag") {
      entries.push(tagEntry(def));
      continue;
    }
    // Checked against the schema above; the def is the only carrier of its type.
    entries.push(entry(def, init as ComponentInit<ComponentSchema>));
    if (Object.keys(refs).length > 0) references.push({ def, fields: refs });
  }
  const relations = Object.entries(entity.relations ?? {}).map(([name, target]) => {
    const def = options.relations.get(name);
    if (!def) return fail(`the App has no relation "${name}"; add the plugin that registers it`);
    if (!def.exclusive) return fail(`relation "${name}" has more than one target here`);
    return { def, target };
  });
  return {
    id: entity.id,
    parent: entity.parent,
    blueprint: defineBlueprint(`${file}#${entity.id}`, entries),
    references,
    relations,
  };
}

/** Load game fields first. Display handles never affect game field allocation order. */
export function loadPresentation(
  data: SceneData,
  options: LoadOptions,
): Pick<CompiledScene, "presentation"> {
  const plan = data.presentation;
  if (!plan || options.presentationComponents === null) return {};
  const components = options.presentationComponents ?? App.presentationSchema(options.components);
  const assets = new Set<number>();
  const entities = plan.entities.map((entity) => {
    const handles = new Set<number>();
    const compiled = loadEntity(
      { file: data.file + " (presentation)", fields: plan.fields },
      entity,
      {
        ...options,
        components,
        resolveAsset(kind, path, deferred) {
          if (deferred) return options.resolveAsset(kind, path, true);
          const handle = options.resolveAsset(kind, path);
          if (handle && isFileAsset(kind)) {
            handles.add(handle);
            assets.add(handle);
          }
          return handle;
        },
      },
    );
    recordEntityAssetHandles(compiled, [...handles]);
    return compiled;
  });
  return {
    presentation: { entities, links: plan.links, revision: plan.revision, assets: [...assets] },
  };
}

/** Links the output of `buildScene` to the components and assets of this App. */
export function loadScene(data: SceneData, options: LoadOptions): CompiledScene {
  if (data.formatVersion !== SCENE_DATA_VERSION) {
    throw new Error(
      `[scene] ${data.file}: built in format ${String(data.formatVersion)}, this engine reads ${SCENE_DATA_VERSION}; build it again`,
    );
  }
  const compiled = {
    file: data.file,
    entities: data.entities.map((e) => loadEntity(data, e, options)),
    ...loadPresentation(data, options),
    ...(data.ui && data.ui.length > 0 && { ui: data.ui }),
  };
  sources.set(compiled.entities, data);
  return compiled;
}

/** A compiled layout has already resolved paths into handles. Keep their origin for dependency audits. */
const sources = new WeakMap<CompiledScene["entities"], SceneData>();

export function sceneSource(layout: CompiledScene | SceneData): SceneData | undefined {
  return "formatVersion" in layout ? layout : sources.get(layout.entities);
}

const entityAssetHandles = new WeakMap<CompiledEntity, readonly number[]>();

/** @internal Returns the dev-time file asset handles referenced directly by a compiled entity. */
export function entityAssetHandlesOf(entity: CompiledEntity): readonly number[] | undefined {
  return entityAssetHandles.get(entity);
}

/** @internal Records dev-time file asset handles on a compiled entity (e.g. for `prefabPart`). */
export function recordEntityAssetHandles(
  entity: CompiledEntity,
  handles: readonly number[] | undefined,
): void {
  if (handles && handles.length > 0) entityAssetHandles.set(entity, handles);
}

export function loadPrefab(data: SceneData, options: LoadOptions): CompiledPrefab {
  if (data.root === undefined) throw new Error(`[scene] ${data.file} is not a prefab`);
  const handles = process.env.NODE_ENV !== "production" ? new Set<number>() : undefined;
  let activeEntityHandles: Set<number> | undefined;
  const loadOptions: LoadOptions =
    handles === undefined
      ? options
      : {
          ...options,
          resolveAsset(kind, path, deferred) {
            if (deferred) return options.resolveAsset(kind, path, true);
            const handle = options.resolveAsset(kind, path);
            if (handle !== 0 && isFileAsset(kind)) {
              handles.add(handle);
              activeEntityHandles?.add(handle);
            }
            return handle;
          },
        };
  if (data.formatVersion !== SCENE_DATA_VERSION) {
    throw new Error(
      `[scene] ${data.file}: built in format ${String(data.formatVersion)}, this engine reads ${SCENE_DATA_VERSION}; build it again`,
    );
  }
  const entities = data.entities.map((entityData) => {
    if (handles === undefined) return loadEntity(data, entityData, loadOptions);
    activeEntityHandles = new Set<number>();
    try {
      const compiled = loadEntity(data, entityData, loadOptions);
      if (activeEntityHandles.size > 0) entityAssetHandles.set(compiled, [...activeEntityHandles]);
      return compiled;
    } finally {
      activeEntityHandles = undefined;
    }
  });
  sources.set(entities, data);
  return {
    file: data.file,
    entities,
    ...loadPresentation(data, options),
    ...(data.dynamicBinding && { dynamicBinding: data.dynamicBinding }),
    ...(data.ui && data.ui.length > 0 && { ui: data.ui }),
    root: data.root,
    partIds: entities.map((entity) => entity.id),
    ...(handles?.size && { assetHandles: [...handles] }),
  };
}

/** The typed prefabs of a project. `built` holds the output of `buildScene` by file. */
export function loadPrefabs<TShapes>(
  files: PrefabFiles<TShapes>,
  built: Readonly<Record<string, SceneData>>,
  options: LoadOptions,
): CompiledPrefabs<TShapes> {
  const loaded = Object.entries<string>(files).map(([name, file]) => {
    const data = built[file];
    if (!data) throw new Error(`[scene] ${file} was not built`);
    return [name, loadPrefab(data, options)];
  });
  return Object.fromEntries(loaded) as CompiledPrefabs<TShapes>;
}

/** Replaces entity indices by the ids they were spawned with. */
export function referenceInit(
  refs: CompiledReferences,
  ids: readonly EntityId[],
): ComponentInit<ComponentSchema> {
  const idAt = (index: number) => (index < 0 ? NULL_ENTITY : (ids[index] as EntityId));
  return Object.fromEntries(
    Object.entries(refs.fields).map(([name, at]) => [
      name,
      typeof at === "number" ? idAt(at) : at.map(idAt),
    ]),
  );
}
