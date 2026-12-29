import {
  utf8ByteLength,
  type AnyComponentDef,
  type ExclusiveRelationDef,
  type FieldDef,
  type ScalarLogicalValue,
} from "@takten/ecs";
import { hashString, parseColor } from "@takten/math";

import type { DocumentSet } from "./document";
import { DocumentError } from "./errors";
import { fixedArrayEntries } from "./fixedArray";
import { documentKind } from "./ids";
import { isObject, own, sortedKeys, type JsonObject, type JsonValue } from "./json";
import {
  SCENE_DATA_VERSION,
  loadEntity,
  loadPrefab,
  loadScene,
  storageType,
  type CompiledPrefab,
  type CompiledPrefabs,
  type CompiledScene,
  type EntityData,
  type CompiledEntity,
  type FieldData,
  type LoadOptions,
  type PrefabFiles,
  type PresentationLink,
  type ResolveAsset,
  type ScalarData,
  type SceneData,
} from "./load";
import {
  componentFieldValue,
  type ComponentRegistry,
  type FieldType,
  type ScalarFieldType,
} from "./registry";
import {
  resolveDocument,
  type Diagnostic,
  type ResolvedDocument,
  type ResolvedEntity,
} from "./resolve";

export interface BuildOptions {
  readonly documents: DocumentSet;
  readonly registry: ComponentRegistry;
}

export interface CompileOptions extends BuildOptions {
  readonly resolveAsset: ResolveAsset;
  readonly mergedPreview?: boolean;
}

/** Warnings only; a document with errors does not compile. */
interface Checked {
  readonly diagnostics: readonly Diagnostic[];
}

/** Encodes a JSON scalar field value into its runtime `ScalarLogicalValue` (`number | boolean | string`). */
export function encodeScalarValue(
  type: ScalarFieldType,
  value: JsonValue,
  resolveAsset: ResolveAsset,
): ScalarLogicalValue {
  if (type.kind === "enum") {
    const name = value as string;
    if (!Object.hasOwn(type.values, name))
      throw new Error(`there is no ${type.names ?? "value"} "${name}"`);
    return type.symbols ? name : type.values[name]!;
  }
  if (type.kind === "flags") {
    const names = (value as string).split(" ");
    let stored = 0;
    for (const name of names) {
      if (name === "") continue;
      const index = type.values[name];
      if (index === undefined) throw new Error(`there is no ${type.names ?? "value"} "${name}"`);
      stored |= 1 << index;
    }
    return stored >>> 0;
  }
  if (type.kind === "color") {
    const rgba = parseColor(value as string);
    return type.alpha ? rgba : rgba >>> 8;
  }
  if (type.kind === "asset") {
    if (type.maxBytes !== undefined) {
      const text = value as string;
      const len = utf8ByteLength(text);
      if (len > type.maxBytes) {
        throw new Error(
          `string "${text.slice(0, 40)}" is ${len} UTF-8 bytes, exceeding maxBytes (${type.maxBytes})`,
        );
      }
      return text;
    }
    return value === "" ? 0 : resolveAsset(type.asset, value as string);
  }
  return value as number | boolean;
}

/**
 * The runtime value a component stores for a value `normalizeField` accepted.
 * For `enumField` (`symbols: true`) and `shortString` (`maxBytes !== undefined`), returns the validated `string` at
 * runtime; typed as `number | boolean` until downstream editor `Write["value"]` widens to `ScalarLogicalValue`.
 * Prefer `encodeScalarValue` in newly written code.
 */
export function encodeScalar(
  type: ScalarFieldType,
  value: JsonValue,
  resolveAsset: ResolveAsset,
): number | boolean {
  return encodeScalarValue(type, value, resolveAsset) as number | boolean;
}

/** @internal */
export function scalarData(
  type: ScalarFieldType,
  value: JsonValue,
  indexOf: (id: string) => number,
): ScalarData {
  if (type.kind === "entity") return value === null ? null : indexOf(value as string);
  if (type.kind === "enum" && type.symbols) return value as string;
  if (type.kind === "asset") {
    if (type.maxBytes !== undefined) return value as string;
    if (value !== "") {
      const { asset, inSteps } = type;
      return { asset, path: value as string, ...(inSteps && { inSteps }) };
    }
  }
  // Looked up when the scene is loaded, so a reordered list in the game cannot shift them.
  if (type.kind === "flags") return { names: type.names, value: value as string, mask: true };
  if (type.kind === "enum" && type.names) return { names: type.names, value: value as string };
  return encodeScalarValue(type, value, () => 0);
}

function fieldData(type: FieldType, value: JsonValue, indexOf: (id: string) => number): FieldData {
  if (type.kind !== "list") return scalarData(type, value, indexOf);
  const items = fixedArrayEntries(type, isObject(value) ? value : {});
  if (typeof items === "string") throw new Error(items);
  return items.map(([, item]) => scalarData(type.item, item, indexOf));
}

/** The entities in `some`, which is all of them or the ones that changed. */
function buildEntities(
  resolved: ResolvedDocument,
  some: readonly ResolvedEntity[],
  registry: ComponentRegistry,
): Pick<SceneData, "fields" | "entities"> {
  const { file } = resolved;
  const errors = resolved.diagnostics.filter((d) => d.severity === "error");
  if (errors.length > 0) throw new DocumentError({ issues: errors });
  const index = new Map<string, number>([...resolved.entities.keys()].map((id, i) => [id, i]));
  const indexOf = (id: string) => index.get(id) as number;
  const used: Record<string, Record<string, string>> = {};
  const entities = some.map((entity): EntityData => {
    const components: Record<string, Record<string, FieldData>> = {};
    const relations: Record<string, number> = {};
    for (const name of sortedKeys(entity.components)) {
      const type = registry.get(name);
      if (!type) {
        throw new Error(`[scene] ${file}: entity "${entity.id}": unknown component "${name}"`);
      }
      const fields = entity.components[name] as JsonObject;
      if (type.relation) {
        const target = own(fields, "target");
        relations[name] = typeof target === "string" ? indexOf(target) : -1;
        continue;
      }
      const schema = type.def.storage === "tag" ? {} : type.def.schema;
      const out: Record<string, FieldData> = {};
      // Defaults are written too: a game whose component has other defaults must not change the scene.
      for (const [field, fieldType] of type.fields) {
        try {
          out[field] = fieldData(fieldType, componentFieldValue(type, fields, field), indexOf);
        } catch (cause) {
          const reason = cause instanceof Error ? cause.message : String(cause);
          throw new Error(`[scene] ${file}: entity "${entity.id}", ${name}.${field}: ${reason}`, {
            cause,
          });
        }
        (used[name] ??= {})[field] = storageType(schema[field] as FieldDef);
      }
      components[name] = out;
    }
    const exact = components.Model3D?.source;
    if (
      components.VisibilityRange3D?.base &&
      typeof exact === "object" &&
      exact &&
      "asset" in exact &&
      !exact.inSteps
    )
      components.Model3D!.source = { ...exact, deferred: true };
    const parent = entity.parent === null ? -1 : indexOf(entity.parent);
    const hasRelations = Object.keys(relations).length > 0;
    return { id: entity.id, parent, ...(hasRelations && { relations }), components };
  });
  const fields: Record<string, Record<string, string>> = {};
  for (const name of sortedKeys(used)) {
    const types = used[name] as Record<string, string>;
    fields[name] = Object.fromEntries(sortedKeys(types).map((f) => [f, types[f] as string]));
  }
  return { fields, entities };
}

/** The editor draws both domains on the authored hierarchy in a single preview World. */
function mergedEntity(entity: ResolvedEntity): ResolvedEntity {
  return entity.presentation
    ? { ...entity, components: { ...entity.components, ...entity.presentation } }
    : entity;
}

/** Compile an already resolved document, preserving its authored presentation links by default. */
export function buildResolvedScene(
  resolved: ResolvedDocument,
  registry: ComponentRegistry,
  mergedPreview = false,
): SceneData {
  const { file, ui, dynamicBinding } = resolved;
  const game = new Map<string, ResolvedEntity>();
  const visuals = new Map<string, ResolvedEntity>();
  const links: PresentationLink[] = [];
  const anchors = new Set<string>();
  for (const part of resolved.entities.values()) {
    if (part.domain === "presentation" && part.parent !== null) anchors.add(part.parent);
  }
  const standalone =
    resolved.root && resolved.entities.get(resolved.root)?.domain === "presentation";
  for (const [id, part] of resolved.entities) {
    if (mergedPreview || standalone) {
      game.set(id, mergedEntity(part));
      continue;
    }
    if (part.domain === "presentation") {
      visuals.set(id, part);
      links.push(
        part.parent === null
          ? { kind: "scene", part: id }
          : { kind: "child", part: id, parent: part.parent },
      );
      continue;
    }
    game.set(id, part);
    if (part.presentation || anchors.has(id)) {
      visuals.set(id, {
        id,
        parent: null,
        components: { Transform3D: {}, ...part.presentation },
        inherited: null,
      });
      links.push({ kind: "anchor", part: id, source: id });
    }
  }
  const table = (entities: Map<string, ResolvedEntity>) =>
    buildEntities({ ...resolved, entities }, [...entities.values()], registry);
  const { fields, entities } = table(game);
  const visual = visuals.size ? { ...table(visuals), links } : undefined;
  const presentation = visual && {
    ...visual,
    revision: hashString(JSON.stringify(visual)).toString(16),
  };
  const formatVersion = SCENE_DATA_VERSION;
  return {
    formatVersion,
    file,
    fields,
    entities,
    ...(presentation && { presentation }),
    ...(ui?.length && { ui }),
    ...(dynamicBinding && { dynamicBinding }),
    ...(documentKind(file) === "prefab" && {
      root: entities.findIndex((e) => e.id === resolved.root),
    }),
  };
}

/**
 * The shipped form of a scene or prefab: JSON that `loadScene` or `loadPrefab` of `@takten/scene/runtime`
 * reads without the registry. The same documents and registry always give the same text.
 */
export function buildScene(file: string, options: BuildOptions): SceneData {
  return buildResolvedScene(
    resolveDocument(options.documents, options.registry, file),
    options.registry,
  );
}

/** @internal */
export function loadOptions(registry: ComponentRegistry, resolveAsset: ResolveAsset): LoadOptions {
  const components = new Map<string, AnyComponentDef>();
  const relations = new Map<string, ExclusiveRelationDef>();
  for (const type of registry.list()) {
    if (type.relation) relations.set(type.name, type.def);
    else components.set(type.name, type.def);
  }
  return { components, relations, resolveAsset, names: registry.nameLists };
}

/** Builds and loads in one go, so it cannot differ from what a shipped game gets. */
function compile<T>(
  file: string,
  options: CompileOptions,
  load: (data: SceneData, options: LoadOptions) => T,
): T & Checked {
  const { documents, registry, resolveAsset } = options;
  const resolved = resolveDocument(documents, registry, file);
  const compiled = load(
    buildResolvedScene(resolved, registry, options.mergedPreview),
    loadOptions(registry, resolveAsset),
  );
  const { validateSpatialSpawn } = registry;
  return {
    ...compiled,
    diagnostics: resolved.diagnostics,
    ...(validateSpatialSpawn && { validateSpatialSpawn }),
  };
}

/** Throws `DocumentError` if the document has errors; warnings end up in `diagnostics`. */
export function compileScene(file: string, options: CompileOptions): CompiledScene & Checked {
  return compile(file, options, loadScene);
}

export function compilePrefab(file: string, options: CompileOptions): CompiledPrefab & Checked {
  return compile(file, options, loadPrefab);
}

/** Compiles the prefabs of a project: `const prefabs = compilePrefabs(prefabFiles, options)`. */
export function compilePrefabs<TShapes>(
  files: PrefabFiles<TShapes>,
  options: CompileOptions,
): CompiledPrefabs<TShapes> {
  const compiled = Object.entries<string>(files).map(([name, file]) => [
    name,
    compilePrefab(file, options),
  ]);
  return Object.fromEntries(compiled) as CompiledPrefabs<TShapes>;
}

interface ChangedEntity extends CompiledEntity {
  readonly dropped: readonly AnyComponentDef[];
  readonly droppedRelations: readonly ExclusiveRelationDef[];
}

/** What `patchScene` needs to turn the entities of one version of a document into those of the next. */
export interface ScenePatch {
  readonly file: string;
  /** Every entity afterwards; parents and references of `changed` are indices into it. */
  readonly ids: readonly string[];
  readonly changed: readonly ChangedEntity[];
  readonly removed: readonly string[];
}

/**
 * Compiles only the entities that are not the same objects in both, so pass the former result on to
 * `resolveDocument`. Throws `DocumentError` if `after` has errors; `before` then stays the one that is shown.
 */
export function compileChanges(
  before: ResolvedDocument,
  after: ResolvedDocument,
  { registry, resolveAsset }: Pick<CompileOptions, "registry" | "resolveAsset">,
): ScenePatch {
  const { file } = after;
  const some = [...after.entities.values()].filter((e) => before.entities.get(e.id) !== e);
  const data = { file, ...buildEntities(after, some.map(mergedEntity), registry) };
  const options = loadOptions(registry, resolveAsset);
  return {
    file,
    ids: [...after.entities.keys()],
    changed: data.entities.map((entity) => {
      const dropped: AnyComponentDef[] = [];
      const droppedRelations: ExclusiveRelationDef[] = [];
      const prior = before.entities.get(entity.id);
      for (const name of Object.keys(prior ? mergedEntity(prior).components : {})) {
        if (Object.hasOwn(entity.components, name) || Object.hasOwn(entity.relations ?? {}, name))
          continue;
        const type = registry.get(name);
        if (!type) {
          throw new Error(`[scene] ${file}: entity "${entity.id}": unknown component "${name}"`);
        }
        if (type.relation) droppedRelations.push(type.def);
        else dropped.push(type.def);
      }
      return { ...loadEntity(data, entity, options), dropped, droppedRelations };
    }),
    removed: [...before.entities.keys()].filter((id) => !after.entities.has(id)),
  };
}
