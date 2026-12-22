import {
  NULL_ENTITY,
  isNullEntity,
  type AnyDataComponentDef,
  type EntityId,
  type World,
} from "@takten/ecs";
import {
  GlobalTransform2D,
  GlobalTransform3D,
  PrevTransform3D,
  Transform3D,
} from "@takten/transform";

import type { ScenePatch } from "./compile";
import {
  refreshSpatialTrees,
  refreshTransformTrees,
  registeredComponents,
  relationsOf,
  sceneInstance,
  writeComponents,
  type SceneInstance,
} from "./spawn";

declare const ENGINE_SPATIAL_SCENE: boolean;

/** A compiled entity leaves out references that are null, which is what a new component has anyway. */
function clearReferences(world: World, id: EntityId, def: AnyDataComponentDef): void {
  if (!world.has(id, def)) return;
  const names = Object.keys(def.schema).filter((name) => def.schema[name]?.kind === "eid");
  if (names.length === 0) return;
  world.set(id, def, Object.fromEntries(names.map((name) => [name, NULL_ENTITY])));
}

/**
 * Brings what `spawnScene` made of `before` to `after`, the two documents `compileChanges` got, and returns
 * the new instance. Entities that stay keep their runtime id; apart from runtime ids and the order of siblings
 * the World is then as if `after` had been spawned. For tools: if it throws, spawn the scene again.
 */
export function patchScene(
  world: World,
  instance: SceneInstance,
  patch: ScenePatch,
): SceneInstance {
  const { file, changed, removed } = patch;
  // Detached first: an entity that stays must not go with its former parent or target, and two may swap places.
  for (const entity of changed) {
    const id = instance.entities.get(entity.id);
    if (id === undefined) continue;
    for (const def of entity.droppedRelations) world.unrelate(id, def);
    for (const { def, target } of relationsOf(entity)) {
      const now = world.getTarget(id, def);
      const wanted = instance.entities.get(patch.ids[target] ?? "");
      if (!isNullEntity(now) && now !== wanted) world.unrelate(id, def);
    }
  }
  // Before anything is spawned: the World may only have room for one of the two versions.
  for (const id of removed) world.destroyImmediate(instance.entities.get(id) as EntityId);

  const ids = patch.ids.map((id) => instance.entities.get(id) ?? world.spawn());
  const index = new Map(patch.ids.map((id, i) => [id, i]));
  const own = changed.map((entity) => ids[index.get(entity.id) as number] as EntityId);
  changed.forEach((entity, i) => {
    const id = own[i] as EntityId;
    for (const def of entity.dropped) {
      world.remove(id, def);
      if (
        (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) &&
        def === Transform3D
      ) {
        world.remove(id, GlobalTransform3D);
        world.remove(id, PrevTransform3D);
      }
    }
    for (const { kind, def } of entity.blueprint.entries) {
      if (kind === "data") clearReferences(world, id, def);
    }
    writeComponents(world, file, entity, id, ids);
  });
  changed.forEach((entity, i) => {
    const id = own[i] as EntityId;
    for (const { def, target } of relationsOf(entity)) {
      const other = ids[target];
      if (other !== undefined && world.getTarget(id, def) !== other) world.relate(id, def, other);
    }
  });

  // Parents first: an entity is computed from the matrix above it.
  const components = registeredComponents(world);
  if (components.has(GlobalTransform2D.name)) refreshTransformTrees(world, own, true);
  if (typeof ENGINE_SPATIAL_SCENE === "undefined" || ENGINE_SPATIAL_SCENE) {
    if (components.has(GlobalTransform3D.name)) refreshSpatialTrees(world, own);
  }

  const sameIds = removed.length === 0 && ids.length === instance.entities.size;
  return sameIds ? instance : sceneInstance(world, file, patch.ids, ids);
}
