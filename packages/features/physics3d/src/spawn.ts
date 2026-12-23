import { NULL_ENTITY, type AnyDataComponentDef, type EntityId, type World } from "@takten/ecs";
import { registeredComponents, type SpatialSpawnValidator } from "@takten/scene/runtime";
import { ChildOf, Transform3D } from "@takten/transform";
import { CharacterMotor3D } from "./motor";
import { validateAssembly, type AssemblyEntity } from "./assembly";
import {
  CharacterController3D,
  Collider3D,
  Joint3D,
  JointBodyA3D,
  JointBodyB3D,
  RigidBody3D,
  Velocity3D,
} from "./components";
import type { GeometryCatalog3D } from "./geometry";

type Components = AssemblyEntity["components"];
interface PendingPart {
  readonly parent: EntityId;
  readonly components: Components;
}

// A reserved entity is already alive, but its blueprint and ChildOf edge are still deferred.
interface PendingAssembly {
  restore: number;
  readonly parts: Map<EntityId, PendingPart>;
}

const pending = new WeakMap<World, PendingAssembly>();

function pendingParts(world: World, registered: ReadonlySet<string>) {
  let state = pending.get(world);
  if (!state) {
    const parts = new Map<EntityId, PendingPart>();
    state = { restore: world.restoreCount, parts };
    pending.set(world, state);
    const clear = (_world: World, id: EntityId) => {
      parts.delete(id);
    };
    for (const def of [Transform3D, Collider3D]) {
      if (registered.has(def.name)) world.onAdd(def, clear);
    }
    world.onDestroy(clear);
  }
  if (state.restore !== world.restoreCount || !world.commands.pendingCount) {
    state.parts.clear();
    state.restore = world.restoreCount;
  }
  return state.parts;
}

const spatial = new Set<number>([
  Transform3D.id,
  RigidBody3D.id,
  Velocity3D.id,
  CharacterMotor3D.id,
  CharacterController3D.id,
  Collider3D.id,
  Joint3D.id,
]);

function external(id: EntityId): string | null {
  return id === NULL_ENTITY ? null : "#" + id;
}

export function spatialSpawnValidator(geometry: GeometryCatalog3D): SpatialSpawnValidator {
  return (world, scene, overrides, parent = NULL_ENTITY, replace) => {
    const { file, entities } = scene;
    const assembly = new Map<string, AssemblyEntity>();
    const registered = registeredComponents(world);
    const queued = pendingParts(world, registered);
    const report = (id: string, component: string, field: string, reason: string): never => {
      const path = field ? component + "." + field : component;
      throw new Error(`[physics3d] ${file} "${id}" ${path}: ${reason}`);
    };

    function live<D extends AnyDataComponentDef>(id: EntityId, def: D) {
      return registered.has(def.name) && world.has(id, def)
        ? world.get<D["schema"]>(id, def)
        : undefined;
    }

    function existing(id: EntityId): PendingPart {
      const owner = world.getTarget(id, ChildOf);
      const part = queued.get(id);
      if (part && owner === NULL_ENTITY) return part;
      // A transformless group only publishes a ChildOf edge.
      queued.delete(id);
      return {
        parent: owner,
        components: {
          Transform3D: live(id, Transform3D),
          RigidBody3D: live(id, RigidBody3D),
          CharacterMotor3D: live(id, CharacterMotor3D),
          CharacterController3D: live(id, CharacterController3D),
          Collider3D: live(id, Collider3D),
        },
      };
    }

    for (const entity of entities) {
      const { id, blueprint } = entity;
      const fields = overrides[id];
      const values: Record<string, unknown> = {};
      for (const item of blueprint.entries) {
        if (item.kind !== "data" || !spatial.has(item.def.id)) continue;
        const edits = fields?.[item.def.name];
        if (edits) {
          for (const [field, value] of Object.entries(edits)) {
            const scalar = item.def.schema[field]!;
            if (scalar.isFixedArray) continue;
            if (
              typeof value !== typeof scalar.defaultValue ||
              (scalar.symbols && (typeof value !== "string" || !scalar.symbols.includes(value)))
            )
              report(id, item.def.name, field, `invalid value ${String(value)}`);
          }
        }
        values[item.def.name] = edits ? { ...item.init, ...edits } : item.init;
      }
      for (const { def, target } of entity.relations) {
        if (def !== JointBodyA3D && def !== JointBodyB3D) continue;
        const other = fields?.[def.name]?.target as EntityId | undefined;
        if (other === undefined) {
          values[def.name] = { target: entities[target]?.id };
        } else {
          if (!world.isActive(other) || replace?.has(other))
            report(id, def.name, "target", `expected a live RigidBody3D, got ${other}`);
          includeAncestors(other);
          values[def.name] = { target: external(other) };
        }
      }
      assembly.set(id, {
        id,
        parent: entity.parent < 0 ? external(parent) : entities[entity.parent]!.id,
        components: values,
      });
    }

    // Include the affected owner and surviving siblings when a part is attached or replaced.
    function include(id: EntityId) {
      const part = existing(id);
      const key = external(id)!;
      assembly.set(key, { id: key, parent: external(part.parent), components: part.components });
      return part;
    }

    function includeChildren(root: EntityId) {
      const stack = [root];
      const children = new Map<EntityId, EntityId[]>();
      for (const [id, part] of queued) {
        if (part.parent === NULL_ENTITY) continue;
        const siblings = children.get(part.parent) ?? [];
        siblings.push(id);
        children.set(part.parent, siblings);
      }
      while (stack.length) {
        const at = stack.pop()!;
        const visit = (child: EntityId) => {
          if (!world.isActive(child) || replace?.has(child)) return;
          include(child);
          stack.push(child);
        };
        world.eachSource(at, ChildOf, visit);
        for (const child of children.get(at) ?? []) if (queued.has(child)) visit(child);
      }
    }

    function includeAncestors(start: EntityId) {
      for (let at = start; at !== NULL_ENTITY;) {
        if (!world.isActive(at) || replace?.has(at))
          report(entities[0]!.id, "ChildOf", "target", `parent ${at} is being removed`);
        if (assembly.has(external(at)!)) break;
        const part = include(at);
        if (part.components.RigidBody3D) includeChildren(at);
        at = part.parent;
      }
    }
    includeAncestors(parent);
    if (replace) {
      for (const id of replace.keys()) {
        if (!world.isActive(id)) continue;
        const previous = existing(id).parent;
        if (!replace.has(previous)) includeAncestors(previous);
      }
    }
    validateAssembly(assembly, report, geometry);

    return (ids) => {
      for (const [index, entity] of entities.entries()) {
        const { Transform3D, RigidBody3D, Collider3D, CharacterController3D, CharacterMotor3D } =
          assembly.get(entity.id)!.components;
        const owner = ids[entity.parent] ?? parent;
        if (Transform3D || Collider3D || owner !== NULL_ENTITY)
          queued.set(ids[index]!, {
            components: {
              Transform3D,
              RigidBody3D,
              Collider3D,
              CharacterController3D,
              CharacterMotor3D,
            },
            parent: owner,
          });
      }
    };
  };
}
