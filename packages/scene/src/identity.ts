import { defineQuery, Read, type World } from "@takten/ecs";
import { compareKeys, sortedKeys } from "./json";
import {
  findCompiledLayout,
  findSceneData,
  hashOf,
  Library,
  sceneLabel,
  type SceneLibrary,
} from "./library";
import {
  SCENE_DATA_VERSION,
  sceneSource,
  storageType,
  type CompiledScene,
  type FieldData,
  type SceneData,
} from "./load";
import { SceneInput, SceneOrigin, SceneState } from "./members";
import { revisionOf } from "./revision";

export interface SceneIdentity {
  readonly kind: "layout" | "definition";
  readonly name: string;
  /** Both are null for a code-only definition. */
  readonly file: string | null;
  readonly revision: string | null;
}

// Custom blueprints have no source document. Read the same initial values and references as spawn.
function blueprintData(layout: CompiledScene): SceneData {
  const fields: Record<string, Record<string, string>> = Object.create(null);
  const entities = layout.entities.map(({ id, parent, blueprint, references, relations }) => {
    const components: Record<string, Record<string, FieldData>> = Object.create(null);
    for (const item of blueprint.entries) {
      const name = item.def.name;
      const values: Record<string, FieldData> = Object.create(null);
      components[name] = values;
      if (item.kind === "tag") continue;
      const refs = references.find((ref) => ref.def === item.def)?.fields;
      const types = (fields[name] ??= Object.create(null));
      for (const [key, field] of Object.entries(item.def.schema)) {
        types[key] = storageType(field);
        const ref = refs && Object.hasOwn(refs, key) ? refs[key] : undefined;
        if (ref !== undefined) {
          const indexOf = (index: number) => (index < 0 ? null : index);
          values[key] = typeof ref === "number" ? indexOf(ref) : Array.from(ref, indexOf);
          continue;
        }
        const value = item.init && Object.hasOwn(item.init, key) ? item.init[key] : undefined;
        if (field.isFixedArray) {
          values[key] = typeof value === "object" ? Array.from(value) : [];
        } else {
          values[key] = value ?? (field.kind === "eid" ? null : field.defaultValue);
        }
      }
    }
    return {
      id,
      parent,
      components,
      relations: Object.fromEntries(relations.map(({ def, target }) => [def.name, target])),
    };
  });
  return { formatVersion: SCENE_DATA_VERSION, file: layout.file, fields, entities };
}

type Components = SceneLibrary["options"]["components"];

// Built scenes omit trailing slots. The registered element defaults determine what ECS writes there.
function simulationFields(
  registered: Components,
  name: string,
  fields: Readonly<Record<string, FieldData>>,
) {
  const def = registered.get(name);
  if (!def || def.storage === "tag") return fields;
  let normalized: Record<string, FieldData> | undefined;
  for (const [key, value] of Object.entries(fields)) {
    const field = def.schema[key];
    if (!field?.isFixedArray || !Array.isArray(value)) continue;
    const initial = field.element.kind === "eid" ? null : field.element.defaultValue;
    normalized ??= { ...fields };
    normalized[key] = Array.from({ length: field.length }, (_, i) =>
      i < value.length ? value[i] : initial,
    );
  }
  return normalized ?? fields;
}

const cache = new WeakMap<Components, WeakMap<SceneData | CompiledScene, string>>();

/** Cache per schema because Apps may share a layout but supply different fixed-array defaults. */
function layoutRevision(layout: SceneData | CompiledScene, registered: Components): string {
  let revisions = cache.get(registered);
  if (!revisions) {
    revisions = new WeakMap();
    cache.set(registered, revisions);
  }
  const known = revisions.get(layout);
  if (known !== undefined) return known;
  const data = "formatVersion" in layout ? layout : (sceneSource(layout) ?? blueprintData(layout));
  const types = sortedKeys(data.fields).map((name) => {
    const fields = data.fields[name]!;
    return [name, sortedKeys(fields).map((key) => [key, fields[key]])];
  });
  // Component and field evaluation order can allocate resources in the simulation World.
  const parts = data.entities.map(({ id, parent, components, relations }) => [
    id,
    parent,
    Object.fromEntries(
      Object.entries(components).map(([name, fields]) => [
        name,
        simulationFields(registered, name, fields),
      ]),
    ),
    relations ?? {},
  ]);
  const revision = revisionOf(JSON.stringify([data.formatVersion, layout.file, types, parts]));
  revisions.set(layout, revision);
  return revision;
}

export function inputSceneHash(bytes: Readonly<Uint8Array>): number {
  return (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | (bytes[3]! << 24)) >>> 0;
}

function identity(library: SceneLibrary, hash: number): SceneIdentity | undefined {
  const def = library.definitions.get(hash);
  const name = sceneLabel(library, hash);
  if (name === undefined) return;
  const layout = findSceneData(library, hash) ?? findCompiledLayout(library, hash);
  if (!layout && def?.layout !== undefined) return;
  return {
    kind: def ? "definition" : "layout",
    name,
    file: layout?.file ?? null,
    revision: layout ? layoutRevision(layout, library.options.components) : null,
  };
}

/** Only references already in the Arena participate. Host requests become input when sampled. */
export function sceneIdentities(world: World): readonly SceneIdentity[] | null {
  if (!world.hasResource(Library)) return null;
  const library = world.getResource(Library);
  const state = world.resource(SceneState);
  const hashes = new Set([
    state.current,
    state.next,
    inputSceneHash(world.readRawResource(SceneInput)),
  ]);
  world
    .bindQuery(defineQuery(Read(SceneOrigin)), { includePendingDestroy: true })
    .each((_, origin) => hashes.add(origin.scene));
  hashes.delete(0);
  return [...hashes]
    .map((hash) => {
      const target = identity(library, hash);
      if (!target)
        throw new Error(`[scene] missing layout for ${sceneLabel(library, hash) ?? hash}`);
      return target;
    })
    .sort((a, b) => compareKeys(a.kind, b.kind) || compareKeys(a.name, b.name));
}

/** Compare only the targets in the incoming image, without loading or resolving assets. */
export function sceneMismatch(
  world: World,
  saved: readonly SceneIdentity[] | null,
): string | undefined {
  if (!world.hasResource(Library)) return saved === null ? undefined : "World has no scene support";
  if (saved === null) return "missing scene identities";
  return checkTargets(world.getResource(Library), saved);
}

export function checkTargets(
  library: SceneLibrary,
  saved: readonly SceneIdentity[],
): string | undefined {
  for (const target of saved) {
    const current = identity(library, hashOf(target.name));
    const file = target.file && target.file !== target.name ? ` (${target.file})` : "";
    const label = `${target.kind} ${target.name}${file}`;
    if (!current || current.name !== target.name || current.kind !== target.kind)
      return "missing " + label;
    if (current.file !== target.file || current.revision !== target.revision)
      return label + ": incompatible simulation revision";
  }
  return undefined;
}
