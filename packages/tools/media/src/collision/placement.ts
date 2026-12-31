import {
  collisionKind,
  placementChild,
  placementGeometry,
  type CollisionRecipe,
} from "@takten/build/collision";
import { CommandError, dataEqual, editingRegistry, getData, type DataSet } from "@takten/commands";
import type { commandCall } from "@takten/session";
import {
  compareKeys,
  entitiesOf,
  fieldApplies,
  isObject,
  jsonEqual,
  normalizeDocument,
  own,
  resolveDocument,
  resolveWithSources,
  type ComponentRegistry,
  type DocumentSet,
  type EntitySource,
  type JsonObject,
  type SourceDocument,
} from "@takten/scene";
import type { CollisionInput } from "../models/tools/requests";
import { physical, type Bake, type Part } from "./bake";

type Placement = NonNullable<CollisionRecipe["placement"]>;
export type BakedRecipe = CollisionInput & { recipe: CollisionRecipe; result: Bake };

function geometryName(registry: ComponentRegistry, collider?: JsonObject) {
  if (
    typeof collider?.geometry === "string" &&
    fieldApplies(registry.get("Collider3D")!, "geometry", collider)
  )
    return collider.geometry;
  return undefined;
}

function conflict(files: string[], reason: string, detail = reason): never {
  const owners = files.join(", ");
  const message = files.length > 1 ? owners + ": " + detail : detail;
  throw new CommandError({
    code: "CONFLICT",
    message: `[CONFLICT] ${owners}: ${reason}`,
    issues: files.map((file) => ({ file, path: "/placement", message })),
  });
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
  file: string,
  document: SourceDocument,
  placement: Placement,
  component: string,
  child: Placement["children"][number],
) {
  const result = placementChild(document, placement, component, child);
  if (result.issue)
    conflict([file], `${placement.file}#${result.issue.path}: ${result.issue.message}`);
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
    original(file, document, p, component, child);
  }
}

function assignments({ recipe, result, remap = {} }: BakedRecipe) {
  const previous = recipe.placement?.children;
  const byKey = new Map(previous?.map((child) => [child.key, child.id]));
  return result.parts.map((part) => {
    const mapped = own(remap, part.name);
    return { part, id: mapped ?? byKey.get(part.key) ?? "collision-" + part.name, mapped };
  });
}

function place(
  { file, recipe, result, remap = {} }: BakedRecipe,
  { file: scene, body }: { file: string; body: string },
  source: SourceDocument,
  entities: Record<string, EntitySource>,
  parts: ReturnType<typeof assignments>,
) {
  const previous = recipe.placement;
  const planar = recipe.kind === "mask";
  const component = planar ? "Collider2D" : "Collider3D";
  const remaining = new Map(previous?.children.map((child) => [child.id, child]));
  for (const name of Object.keys(remap)) {
    if (!result.parts.some((part) => part.name === name))
      conflict([file], `${scene}: unknown collision part ${name} in remap`);
  }
  const children = parts.map(({ part, id, mapped }) => {
    const old = remaining.get(id);
    if (mapped && !old) conflict([file], `${scene}: invalid remap ${part.name} to ${mapped}`);
    if (old && !mapped && old.key !== part.key)
      conflict([file], `${scene}#${id} needs an explicit remap`);
    const managed = fields(part);
    if (old) {
      const { entity, collider } = original(file, source, previous!, component, old);
      entities[id] = { ...entity, [component]: { ...collider, ...managed } };
      remaining.delete(id);
    } else {
      if (own(entities, id)) conflict([file], `${scene}#${id} already exists`);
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
    const { entity } = original(file, source, previous!, component, child);
    if (
      !jsonEqual(entity, {
        parent: body,
        ...(planar && { Transform2D: {} }),
        [component]: child.fields as JsonObject,
      })
    )
      conflict([file], `${scene}: edited ${child.id} needs an explicit remap`);
    delete entities[child.id];
  }
  return { file: scene, body, fingerprint: result.fingerprint, children };
}

/** Resolve each occurrence once, including hand-authored uses of named geometry. */
export function placementUses(
  inputs: readonly BakedRecipe[],
  documents: DocumentSet,
  registry: ComponentRegistry,
  proposed?: {
    documents: DocumentSet;
    registry: ComponentRegistry;
    placements: Map<string, Placement>;
  },
) {
  const affected = new Map<string, string[]>();
  const names = new Map<string, string>();
  const planar = new Map<string, string>();
  for (const { file, recipe, result } of inputs) {
    affected.set(file, []);
    const placement = proposed?.placements.get(file);
    if (recipe.kind === "mask") {
      if (placement)
        for (const child of placement.children) planar.set(placement.file + "#" + child.id, file);
    } else {
      for (const part of result.parts) names.set(part.name, file);
      if (!placement) for (const part of placementGeometry(recipe)) names.set(part.name, file);
    }
  }
  const current = proposed?.registry ?? registry;
  const files = proposed?.documents ?? documents;
  for (const path of [...documents.keys()].sort(compareKeys)) {
    const traced = planar.size ? resolveWithSources(files, current, path) : undefined;
    const next = traced?.resolved ?? resolveDocument(files, current, path);
    if (proposed && next.diagnostics.length) {
      const before = resolveDocument(documents, registry, path);
      const issue = next.diagnostics.find(
        (d) =>
          !before.diagnostics.some(
            (old) => old.file === d.file && old.path === d.path && old.message === d.message,
          ),
      );
      if (issue) {
        const segments = issue.path
          .slice(1)
          .split("/")
          .map((key) => key.replaceAll("~1", "/").replaceAll("~0", "~"));
        const value = getData(documents.get(issue.file), segments);
        const ids = new Set(segments.flatMap((segment) => segment.split("/")));
        if (typeof value === "string") ids.add(value.split("/").at(-1)!);
        const owners = inputs.filter(
          ({ file, recipe }) =>
            recipe.placement?.children.some(
              ({ id, geometry }) => ids.has(id) || (geometry && geometry.name === value),
            ) || proposed.placements.get(file)?.children.some(({ id }) => ids.has(id)),
        );
        conflict(
          (owners.length ? owners : inputs).map((item) => item.file),
          `${issue.file}#${issue.path}: ${issue.message}`,
          `${issue.file}: ${issue.message}`,
        );
      }
    }
    for (const entity of next.entities.values()) {
      const name = geometryName(current, entity.components.Collider3D);
      let file = name && names.get(name);
      if (traced && entity.components.Collider2D) {
        const origin = traced.field(entity.id, "Collider2D", "shape").declaration;
        file = planar.get(origin.file + "#" + origin.entity);
      }
      if (file) affected.get(file)!.push(path + "#" + entity.id);
    }
  }
  return affected;
}

export function planPlacements(
  inputs: readonly BakedRecipe[],
  documents: DocumentSet,
  registry: ComponentRegistry,
  data: DataSet,
) {
  const drafts = new Map<string, Record<string, EntitySource>>();
  const placements = new Map<string, Placement>();
  const claims = new Map<string, string>();
  const commands: (typeof commandCall.Type)[] = [];
  const nextData = new Map(data);
  for (const [file, value] of data) {
    if (!file.endsWith(collisionKind.suffix)) continue;
    const { placement } = value as CollisionRecipe;
    if (placement)
      for (const child of placement.children) claims.set(placement.file + "#" + child.id, file);
  }
  const writes = inputs.flatMap((input) => {
    const { file, recipe, result } = input;
    const previous = recipe.placement;
    const target = input.destination ?? previous;
    if (!target) return [];
    const { file: scene, body } = target;
    if (previous && (previous.file !== scene || previous.body !== body))
      conflict([file], `refresh the original placement ${previous.file}#${previous.body}`);
    const source = documents.get(scene);
    if (!source) conflict([file], `missing document ${scene}`);
    const owner = own(entitiesOf(source), body);
    if (!owner) conflict([file], `${scene}: missing local owner ${body}`);
    if (!previous && recipe.kind !== "mask" && isObject(owner.Collider3D)) {
      const name = geometryName(registry, owner.Collider3D);
      if (result.parts.some((part) => part.name === name)) return [];
    }
    const claim = (id: string) => {
      const key = scene + "#" + id;
      const other = claims.get(key);
      if (other && other !== file) conflict([other, file].sort(compareKeys), `both claim ${key}`);
      claims.set(key, file);
    };
    if (previous) for (const child of previous.children) claim(child.id);
    const parts = assignments(input);
    for (const { id } of parts) claim(id);
    return [{ input, target, parts, source }];
  });
  for (const { input, target, parts, source } of writes) {
    const { file, recipe } = input;
    const scene = target.file;
    const entities = drafts.get(scene) ?? { ...entitiesOf(source) };
    drafts.set(scene, entities);
    const placement = place(input, target, source, entities, parts);
    placements.set(file, placement);
    if (!dataEqual(recipe.placement, placement)) {
      nextData.set(file, { ...recipe, placement });
      commands.push({ name: "data.set", input: { file, path: ["placement"], value: placement } });
    }
  }
  const proposed = editingRegistry(registry, nextData, [collisionKind]);
  const after = new Map(documents);
  for (const [file, entities] of drafts) {
    const source = documents.get(file)!;
    const document = normalizeDocument({ ...source, entities }, file, proposed);
    if (!jsonEqual(source, document)) {
      after.set(file, document);
      commands.push({ name: "document.write", input: { file, document } });
    }
  }
  const affected = placementUses(inputs, documents, registry, {
    documents: after,
    registry: proposed,
    placements,
  });
  return { commands, placements, affected };
}
