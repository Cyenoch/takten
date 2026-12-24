import { DEFAULT_MAX_ENTITIES, type AnyAppBuilder, type App } from "@takten/core";
import { defineComponent, eid, u32, type EntityId, type World } from "@takten/ecs";
import { hashString } from "@takten/math";
import type { CompiledPrefab, CompiledPresentation, SceneData } from "./load";

const sourceSchema = {
  prefabKey: u32(),
  instanceRoot: eid(),
  partIndex: u32(),
  appearanceKey: u32(),
};

function sourceComponent(capacity: number, compatibility: string) {
  return defineComponent("PrefabSource", sourceSchema, {
    storage: "sparse",
    capacity,
    compatibility,
  });
}

type PrefabPlan = Pick<
  CompiledPrefab,
  "entities" | "file" | "presentation" | "dynamicBinding" | "originalPresentation"
>;

interface SourceDefinition {
  readonly file: string;
  readonly indices: ReadonlyMap<string, number>;
  readonly appearances: ReadonlyMap<string, number>;
  readonly parts: readonly string[];
}

interface Catalog {
  readonly component: ReturnType<typeof sourceComponent>;
  readonly definitions: ReadonlyMap<number, SourceDefinition>;
  readonly plans: Map<number, Map<number, CompiledPresentation>>;
  readonly documents: ReadonlyMap<number, SceneData>;
}

const catalogs = new WeakMap<World, Catalog>();
const configurations = new WeakMap<AnyAppBuilder, Catalog["component"]>();
const initialize = new WeakMap<object, (world: World) => void>();

/** Scene plugin factories run before game startup hooks, including hooks that spawn a prefab. */
export function initializePrefabSources(app: App) {
  const component = app.components.get("PrefabSource");
  if (component) initialize.get(component)?.(app.world);
}

/** Includes source identities for deferred packages. No visual field participates. */
export function prefabBindingDeclarations(prefabs: Iterable<SceneData | PrefabPlan>) {
  const definitions = new Map<number, SourceDefinition>();
  for (const prefab of prefabs) {
    const { file, dynamicBinding } = prefab;
    if (!dynamicBinding) continue;
    const key = hashString(file);
    if (!key || definitions.has(key))
      throw new Error(
        "[scene] dynamicBinding key collision: " + file + " and " + definitions.get(key)?.file,
      );
    const parts = prefab.entities.map((entity) => entity.id);
    const selected = new Set(dynamicBinding.sources);
    const indices = new Map<string, number>();
    parts.forEach((part, index) => {
      if (selected.has(part)) indices.set(part, index);
    });
    if (!indices.size || indices.size !== dynamicBinding.sources.length)
      throw new Error("[scene] " + file + " invalid dynamicBinding.sources");
    const appearances = new Map<string, number>();
    const used = new Set<number>([0]);
    for (const name of dynamicBinding.appearances ?? []) {
      const value = hashString(name);
      if (used.has(value))
        throw new Error("[scene] " + file + " dynamicBinding.appearances key collision: " + name);
      used.add(value);
      appearances.set(name, value);
    }
    definitions.set(key, { file, parts, indices, appearances });
  }
  return definitions;
}

/** Freeze numeric source keys and part indices before the first checkpoint. */
export function configurePrefabBindings(
  builder: AnyAppBuilder,
  prefabs: Iterable<SceneData | PrefabPlan>,
) {
  const inputs = [...prefabs].filter((item) => item.dynamicBinding);
  if (!inputs.length) return;
  const definitions = prefabBindingDeclarations(inputs);
  const compatibility = JSON.stringify(
    [...definitions]
      .sort(([a], [b]) => a - b)
      .map(([key, d]) => [key, d.file, [...d.indices], [...d.appearances]]),
  );
  const configured = configurations.get(builder);
  if (configured) {
    if (configured.compatibility !== compatibility)
      throw new Error("[scene] conflicting dynamicBinding catalogs");
    return configured;
  }
  const component = sourceComponent(
    builder.options.maxEntities ?? DEFAULT_MAX_ENTITIES,
    compatibility,
  );
  configurations.set(builder, component);
  const install = (world: World) => {
    if (catalogs.has(world)) return;
    const plans = new Map<number, Map<number, CompiledPresentation>>();
    const documents = new Map<number, SceneData>();
    for (const item of inputs) {
      const key = hashString(item.file);
      const appearances = new Map<number, CompiledPresentation>();
      plans.set(key, appearances);
      if ("formatVersion" in item) documents.set(key, item);
      else if (item.presentation) appearances.set(0, item.presentation);
    }
    catalogs.set(world, { component, definitions, plans, documents });
  };
  initialize.set(component, install);
  builder.component(component).startup(({ world }) => install(world));
  return component;
}

export function prefabSources(world: World) {
  return catalogs.get(world);
}

export function prepareSources(world: World, prefab: PrefabPlan, appearance?: string) {
  const { file, presentation, dynamicBinding } = prefab;
  const fail = (reason: string): never => {
    throw new Error("[scene] " + file + " dynamicBinding: " + reason);
  };
  if (presentation) {
    for (const link of presentation.links) {
      if (link.kind === "anchor" && !dynamicBinding?.sources.includes(link.source))
        fail('undeclared anchor "' + link.source + '"');
    }
  }
  if (!dynamicBinding) {
    if (appearance !== undefined) fail('unknown appearance "' + appearance + '"');
    return;
  }
  const prefabKey = hashString(file);
  const catalog =
    catalogs.get(world) ?? fail("configure the simulation prefab set before buildApp");
  const def = catalog.definitions.get(prefabKey);
  if (!def || def.file !== file) return fail("not registered in the simulation prefab set");
  const appearanceKey =
    appearance === undefined
      ? 0
      : (def.appearances.get(appearance) ?? fail('unknown appearance "' + appearance + '"'));
  const rows: { index: number; partIndex: number }[] = [];
  prefab.entities.forEach(({ id }, index) => {
    const partIndex = def.indices.get(id);
    if (dynamicBinding.sources.includes(id) !== (partIndex !== undefined))
      fail('source declaration differs for "' + id + '"');
    if (partIndex !== undefined) rows.push({ index, partIndex });
  });
  return (ids: readonly EntityId[], instanceRoot: EntityId) => {
    if (presentation) {
      const plans = catalog.plans.get(prefabKey)!;
      const plan = prefab.originalPresentation ?? presentation;
      if (plans.get(appearanceKey)?.revision !== plan.revision) plans.set(appearanceKey, plan);
    }
    for (const { index, partIndex } of rows)
      world.commands.add(ids[index]!, catalog.component, {
        prefabKey,
        instanceRoot,
        partIndex,
        appearanceKey,
      });
  };
}
