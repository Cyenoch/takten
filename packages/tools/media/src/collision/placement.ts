import {
  collisionRegistry,
  placementChild,
  placementGeometry,
  type CollisionRecipe,
} from "@takten/build/collision";
import { dataEqual } from "@takten/commands";
import type { commandCall } from "@takten/session";
import {
  entitiesOf,
  fieldApplies,
  jsonEqual,
  normalizeDocument,
  own,
  resolveDocument,
  resolveWithSources,
  type ComponentRegistry,
  type DocumentSet,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";
import { physical, type Bake, type Part } from "./bake";

type Placement = NonNullable<CollisionRecipe["placement"]>;

function usesGeometry(
  registry: ComponentRegistry,
  names: ReadonlySet<string>,
  collider?: JsonObject,
) {
  return (
    typeof collider?.geometry === "string" &&
    names.has(collider.geometry) &&
    fieldApplies(registry.get("Collider3D")!, "geometry", collider)
  );
}

/** Hand-authored references use the same catalog, including references in expanded prefabs. */
export function existingUses(
  result: Bake,
  documents: DocumentSet,
  registry: ComponentRegistry,
  recipe: CollisionRecipe,
) {
  const names = new Set([...result.parts, ...placementGeometry(recipe)].map((part) => part.name));
  const affected: string[] = [];
  for (const path of documents.keys()) {
    const { entities } = resolveDocument(documents, registry, path);
    for (const entity of entities.values()) {
      if (usesGeometry(registry, names, entity.components.Collider3D))
        affected.push(path + "#" + entity.id);
    }
  }
  return affected;
}
function fields(part: Part): JsonObject {
  if (part.kind !== "polygon") return { shape: part.kind, geometry: part.name };
  return {
    shape: "polygon",
    vertices: Object.fromEntries(
      part.vertices.map((value, i) => ["p" + Math.floor(i / 2) + (i % 2 ? "y" : "x"), value]),
    ),
  };
}

function original(
  document: SourceDocument,
  placement: Placement,
  component: string,
  child: Placement["children"][number],
) {
  const result = placementChild(document, placement, component, child);
  if (result.issue) throw new Error(`[CONFLICT] ${placement.file}: ${result.issue.message}`);
  return result;
}

export function verifyPlacement(
  file: string,
  recipe: CollisionRecipe,
  result: Bake,
  document: SourceDocument,
) {
  const p = recipe.placement!;
  const component = recipe.kind === "mask" ? "Collider2D" : "Collider3D";
  const children = new Map(p.children.map((child) => [child.key, child]));
  if (
    p.fingerprint !== result.fingerprint ||
    p.children.length !== result.parts.length ||
    new Set(p.children.map((child) => child.id)).size !== p.children.length
  )
    throw new Error(
      `${file}: stale placement ${p.file}#${p.body}. Review and accept the new collision.`,
    );
  for (const part of result.parts) {
    const child = children.get(part.key);
    if (
      !child ||
      !jsonEqual(fields(part), child.fields as JsonObject) ||
      (part.kind !== "polygon" && !dataEqual(physical(part), child.geometry))
    )
      throw new Error(`${file}: stale collision part ${part.name}`);
    original(document, p, component, child);
  }
}

export function planPlacement(
  file: string,
  recipe: CollisionRecipe,
  result: Bake,
  documents: DocumentSet,
  registry: ComponentRegistry,
  destination?: { file: string; body: string },
  remap: Readonly<Record<string, string>> = {},
) {
  const previous = recipe.placement;
  const target = destination ?? previous;
  if (!target) throw new Error(`${file}: choose a destination file and body`);
  if (previous && (previous.file !== target.file || previous.body !== target.body))
    throw new Error(`${file}: refresh the original placement ${previous.file}#${previous.body}`);
  const { file: scene, body } = target;
  const source = documents.get(scene);
  if (!source) throw new Error(`${file}: missing document ${scene}`);
  const entities = { ...entitiesOf(source) };
  if (!own(entities, body)) throw new Error(`${scene}: missing local owner ${body}`);
  const planar = recipe.kind === "mask";
  if (!previous && !planar) {
    const uses = existingUses(result, documents, registry, recipe);
    if (uses.includes(scene + "#" + body))
      return { commands: [], affected: uses, placement: undefined };
  }
  const component = planar ? "Collider2D" : "Collider3D";
  const remaining = new Map(previous?.children.map((child) => [child.id, child]));
  for (const name of Object.keys(remap)) {
    if (!result.parts.some((part) => part.name === name))
      throw new Error(`${scene}: unknown collision part ${name} in remap`);
  }
  const children = result.parts.map((part) => {
    const mapped = own(remap, part.name);
    const old = mapped
      ? remaining.get(mapped)
      : Array.from(remaining.values()).find((child) => child.key === part.key);
    if (mapped && !old) throw new Error(`${scene}: invalid remap ${part.name} to ${mapped}`);
    const id = old?.id ?? "collision-" + part.name;
    const managed = fields(part);
    if (old) {
      const { entity, collider } = original(source, previous!, component, old);
      entities[id] = { ...entity, [component]: { ...collider, ...managed } };
      remaining.delete(id);
    } else {
      if (own(entities, id)) throw new Error(`[CONFLICT] ${scene}: ${id} already exists`);
      entities[id] = { parent: body, ...(planar && { Transform2D: {} }), [component]: managed };
    }
    return {
      id,
      key: part.key,
      fields: managed,
      ...(part.kind !== "polygon" && { geometry: physical(part) }),
    };
  });
  for (const child of remaining.values()) {
    const { entity } = original(source, previous!, component, child);
    if (
      !jsonEqual(entity, {
        parent: body,
        ...(planar && { Transform2D: {} }),
        [component]: child.fields as JsonObject,
      })
    )
      throw new Error(`[CONFLICT] ${scene}: edited ${child.id} needs an explicit remap`);
    delete entities[child.id];
  }
  const updated = normalizeDocument({ ...source, entities }, scene, registry);
  const after = new Map(documents).set(scene, updated);
  const affected: string[] = [];
  const placement = { file: scene, body, fingerprint: result.fingerprint, children };
  const accepted = collisionRegistry(registry, recipe);
  const proposed = collisionRegistry(registry, { ...recipe, placement });
  const names = new Set(result.parts.map((part) => part.name));
  const managedIds = new Set(children.map((child) => child.id));
  for (const path of documents.keys()) {
    const before = resolveDocument(documents, accepted, path);
    const { resolved: next, field } = resolveWithSources(after, proposed, path);
    const issue = next.diagnostics.find(
      (d) => !before.diagnostics.some((old) => jsonEqualIssue(old, d)),
    );
    if (issue) throw new Error(`[CONFLICT] ${issue.file}${issue.path}: ${issue.message}`);
    for (const entity of next.entities.values()) {
      if (!entity.components[component]) continue;
      if (!planar) {
        if (usesGeometry(proposed, names, entity.components.Collider3D))
          affected.push(path + "#" + entity.id);
        continue;
      }
      const origin = field(entity.id, component, "shape").declaration;
      if (origin.file === scene && managedIds.has(origin.entity))
        affected.push(path + "#" + entity.id);
    }
  }
  const commands: (typeof commandCall.Type)[] = [];
  if (!dataEqual(previous, placement))
    commands.push({ name: "data.set", input: { file, path: ["placement"], value: placement } });
  if (!jsonEqual(source, updated))
    commands.push({ name: "document.write", input: { file: scene, document: updated } });
  return { commands, affected, placement };
}

function jsonEqualIssue(a: { file: string; path: string; message: string }, b: typeof a) {
  return a.file === b.file && a.path === b.path && a.message === b.message;
}
