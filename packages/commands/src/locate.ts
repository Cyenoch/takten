import {
  entitiesOf,
  jsonPointer,
  layerOf,
  own,
  textOf,
  type EntitySource,
  type EntityDomain,
  type JsonObject,
  type ResolvedEntity,
  type SourceDocument,
} from "@takten/scene";

import type { Draft } from "./draft";
import { CommandError } from "./errors";

/** Where a document stores what it says about an entity. */
export type Location =
  /** The document itself creates the entity (or the prefab instance) at `path`. */
  | { readonly kind: "own"; readonly path: readonly string[]; readonly source: EntitySource }
  /** It comes from `prefab`; the document's changes live in the layer at `layer`, under `key`. */
  | {
      readonly kind: "inherited";
      readonly layer: readonly string[];
      readonly key: string;
      readonly prefab: string;
    };

const CONTAINERS = new Set(["entities", "overrides", "added", "removed"]);

/**
 * How many keys of a path in a document lead to the entity: pairs like `entities` and its id, then `overrides` and one
 * of its prefab. The component and the field come after them.
 */
export function entityDepth(path: readonly string[]): number {
  let at = 0;
  while (at + 1 < path.length && CONTAINERS.has(path[at] as string)) at += 2;
  return at;
}

function inLayer(
  source: JsonObject,
  path: readonly string[],
  prefab: string,
  segments: readonly string[],
): Location | null {
  const [first = "", ...rest] = segments;
  const added = own(layerOf(source).added, first);
  if (added && textOf(added, "parent") !== undefined) {
    return inSource(added, [...path, "added", first], rest);
  }
  return { kind: "inherited", layer: path, key: segments.join("/"), prefab };
}

function inSource(
  source: EntitySource,
  path: readonly string[],
  rest: readonly string[],
): Location | null {
  if (rest.length === 0) return { kind: "own", path, source };
  const prefab = textOf(source, "prefab");
  return prefab === undefined ? null : inLayer(source, path, prefab, rest);
}

/** An inherited location says where changes would go; it does not say that the prefab has the entity. */
export function locate(doc: SourceDocument, id: string): Location | null {
  const segments = id.split("/");
  const base = textOf(doc, "base");
  if (base !== undefined) return inLayer(doc, [], base, segments);
  const [first = "", ...rest] = segments;
  const source = own(entitiesOf(doc), first);
  return source ? inSource(source, ["entities", first], rest) : null;
}

/** Every entity and instance the document creates itself. */
export function eachOwnSource(
  doc: SourceDocument,
  visit: (id: string, path: readonly string[], source: EntitySource) => void,
): void {
  const layer = (source: JsonObject, path: readonly string[], prefix: string) => {
    for (const [key, entity] of Object.entries(layerOf(source).added)) {
      if (textOf(entity, "parent") !== undefined)
        one(prefix + key, [...path, "added", key], entity);
    }
  };
  const one = (id: string, path: readonly string[], source: EntitySource) => {
    visit(id, path, source);
    layer(source, path, `${id}/`);
  };
  for (const [id, source] of Object.entries(entitiesOf(doc))) one(id, ["entities", id], source);
  layer(doc, [], "");
}

export function notFound(file: string, id: string): CommandError {
  return new CommandError({
    code: "ENTITY_NOT_FOUND",
    message: `${file} has no entity "${id}"`,
    issues: [{ file, path: "", message: `no entity "${id}"` }],
  });
}

export function notAllowed(file: string, path: readonly string[], message: string): CommandError {
  const issue = { file, path: jsonPointer(path), message };
  return new CommandError({ code: "NOT_ALLOWED", message, issues: [issue] });
}

export interface Target {
  readonly prefix: readonly string[];
  readonly id: string;
  readonly entity: ResolvedEntity;
  readonly at: Location;
}

/** The entity that carries the components; the id of an instance stands for its root entity. */
export function targetEntity(
  draft: Draft,
  file: string,
  id: string,
  domain?: EntityDomain,
): Target {
  const resolved = draft.resolve(file);
  const actual = resolved.entities.has(id) ? id : resolved.instances.get(id);
  const entity = actual === undefined ? undefined : resolved.entities.get(actual);
  const at = entity ? locate(draft.document(file), entity.id) : null;
  if (!entity || !at) throw notFound(file, id);
  if (at.kind === "own" && entity.inherited !== null) {
    const message = `"${entity.id}" is both in the prefab and added here; rename or delete the added one`;
    throw notAllowed(file, at.path, message);
  }
  if (domain === "game" && entity.domain === "presentation")
    throw notAllowed(
      file,
      ["entities", entity.id, "domain"],
      "a presentation part has no game components",
    );
  if (domain === "presentation" && entity.domain !== "presentation") {
    return {
      id: entity.id,
      at,
      prefix: ["presentation", "components"],
      entity: {
        ...entity,
        components: entity.presentation ?? {},
        inherited: entity.inheritedPresentation ?? null,
      },
    };
  }
  return { id: entity.id, entity, at, prefix: [] };
}
