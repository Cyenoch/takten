import type { EntityId } from "@takten/ecs";
import type { CommandCall } from "@takten/commands";
import type { App } from "@takten/core";
import { jsonEqual, own, type JsonValue, type ResolvedDocument } from "@takten/scene";

/**
 * Something else than its document that a scene or prefab shows for a while, e.g. a moment of an animation. The canvas,
 * the inspector and the tools have its values, and the document stays as it is.
 */
export interface Pose {
  /** It shows while this document is open and no game runs. */
  readonly file: string;
  /** What it is a moment of, e.g. a clip. Poses of the same only differ in their values. */
  readonly of: string;
  /**
   * Writes it into the world of the edit view, which is as the document says before. Called again after every change of
   * a document or data file. It must not need a step.
   */
  apply(app: App, entity: (id: string) => EntityId | undefined): void;
  /** What is sent instead of commands by hand, e.g. keys of a clip instead of fields. What it does not know stays. */
  rewrite(commands: readonly CommandCall[]): readonly CommandCall[];
}

/** By entity, component and field. */
export type PoseValues = ReadonlyMap<
  string,
  Readonly<Record<string, Readonly<Record<string, JsonValue>>>>
>;

export const NO_VALUES: PoseValues = new Map();

/** The fields that have another value in `after`. Both are of the same world, so they have the same entities. */
export function poseValues(before: ResolvedDocument, after: ResolvedDocument): PoseValues {
  const changed = new Map<string, Record<string, Record<string, JsonValue>>>();
  for (const [id, { components }] of after.entities) {
    const old = before.entities.get(id)?.components;
    for (const [component, values] of Object.entries(components)) {
      for (const [field, value] of Object.entries(values)) {
        const was = own(own(old ?? {}, component) ?? {}, field);
        if (was === undefined || jsonEqual(was, value)) continue;
        const entity = changed.get(id) ?? {};
        (entity[component] ??= {})[field] = value;
        changed.set(id, entity);
      }
    }
  }
  return changed;
}

/** The document with the values of a pose. What the pose does not change are the same objects. */
export function withPose(document: ResolvedDocument, values: PoseValues): ResolvedDocument {
  if (values.size === 0) return document;
  const entities = new Map(document.entities);
  for (const [id, changes] of values) {
    const entity = entities.get(id);
    if (!entity) continue;
    const components = { ...entity.components };
    for (const [component, fields] of Object.entries(changes)) {
      const now = own(components, component);
      if (now) components[component] = { ...now, ...fields };
    }
    entities.set(id, { ...entity, components });
  }
  return { ...document, entities };
}
