import type { EntityId } from "@takten/ecs";
import { hashString, xxHash32Words, type Pose3D, type Vec3 } from "@takten/math";
import type { GeometryCatalog3D } from "@takten/physics3d";
import { planCharacter, type CharacterInput, type CharacterPlan } from "./character";
import { createBody, createCollider, groups } from "./create";
import type { Collider, Definition, Tables } from "./definitions";
import { Native } from "./native";
import { Queries } from "./queries";

export function interacts(row: Definition<Collider>, capsule: Definition<Collider>) {
  const c = row.data;
  return (
    row.a !== capsule.a &&
    !c.sensor &&
    (c.membership & capsule.data.filter) !== 0 &&
    (c.filter & capsule.data.membership) !== 0
  );
}

export function movingDependency(tables: Tables, capsule: Definition<Collider>) {
  for (const row of tables.colliders.rows.values()) {
    if (interacts(row, capsule) && tables.bodies.rows.get(row.a)!.data.type !== "fixed") return row;
  }
  return undefined;
}

export function upright(capsule: Definition<Collider>, pose: Pose3D) {
  const local = capsule.local ?? capsule.data;
  return pose.qx === 0 && pose.qz === 0 && local.qx === 0 && local.qz === 0;
}

/**
 * Rapier breaks simultaneous hits in tree traversal order. Moving leaves can reorder
 * a tied floor and wall, so both paths index only matching fixed solids in ID order.
 * The controller reads each unindexed capsule directly by handle.
 */
export class StaticIndex {
  readonly native: Native;
  readonly queries: Queries;
  readonly surfaces = new Map<EntityId, Definition<Collider>>();

  constructor(
    source: Native,
    tables: Tables,
    private readonly catalog: GeometryCatalog3D,
    capsule: Definition<Collider>,
    scratchCapacity: number,
  ) {
    const native = (this.native = new Native(source.raw));
    try {
      for (const row of tables.colliders.rows.values()) {
        if (!interacts(row, capsule)) continue;
        if (!native.bodyHandles.has(row.a)) {
          const transform = source.pose(source.bodyHandles.get(row.a)!, native.scratch);
          createBody(native, row.a, tables.bodies.rows.get(row.a)!.data, transform);
        }
        this.surfaces.set(row.id, row);
        createCollider(native, row, catalog);
      }
      native.indexFixed();
      this.queries = new Queries(
        native,
        { rows: this.surfaces },
        "static",
        undefined,
        scratchCapacity,
      );
    } catch (error) {
      native.free();
      throw error;
    }
  }

  fingerprint() {
    const { colliders, colliderHandles, scratch } = this.native;
    const words = new Uint32Array(scratch.buffer);
    let revision = hashString(this.catalog.fingerprint);
    for (const row of this.surfaces.values()) {
      revision = xxHash32Words(new Uint32Array(row.values.buffer), revision);
      const handle = colliderHandles.get(row.id)!;
      colliders.coTranslation(handle, scratch);
      scratch[3] = 0;
      revision = xxHash32Words(words, revision);
      colliders.coRotation(handle, scratch);
      revision = xxHash32Words(words, revision);
    }
    return revision;
  }

  attach(tables: Tables, capsule: Definition<Collider>, pose: Pose3D) {
    const { native } = this;
    const id = capsule.a;
    if (!native.bodyHandles.has(id)) {
      createBody(native, id, tables.bodies.rows.get(id)!.data, pose);
      createCollider(native, capsule, this.catalog);
    } else {
      native.bodies.rbSetRotation(
        native.bodyHandles.get(id)!,
        pose.qx,
        pose.qy,
        pose.qz,
        pose.qw,
        false,
      );
    }
  }

  position(id: EntityId, pose: Readonly<Vec3>) {
    const { bodies, colliders, bodyHandles } = this.native;
    bodies.rbSetTranslation(bodyHandles.get(id)!, pose.x, pose.y, pose.z, false);
    bodies.propagateModifiedBodyPositionsToColliders(colliders);
  }

  plan(input: CharacterInput, pose: Readonly<Vec3>, out?: CharacterPlan) {
    const { colliders, colliderHandles } = this.native;
    const handle = colliderHandles.get(input.collider)!;
    const height = input.previous!.halfHeight;
    if (colliders.coHalfHeight(handle) !== height) colliders.coSetHalfHeight(handle, height);
    this.position(input.entity, pose);
    return planCharacter(this.native, this.queries, input, out);
  }
}

/** One authoritative tree per active collision mask, distinct from all local predictors. */
export class StaticControllers {
  private readonly indexes = new Map<number, StaticIndex | null>();

  constructor(
    private readonly catalog: GeometryCatalog3D,
    private readonly scratchCapacity: number,
  ) {}

  clear() {
    for (const index of this.indexes.values()) index?.native.free();
    this.indexes.clear();
  }

  plan(source: Native, tables: Tables, input: CharacterInput, pose: Pose3D) {
    const capsule = tables.colliders.rows.get(input.collider)!;
    if (!upright(capsule, pose)) return;
    const key = groups(capsule.data);
    let index = this.indexes.get(key);
    if (index === undefined) {
      index = movingDependency(tables, capsule)
        ? null
        : new StaticIndex(source, tables, this.catalog, capsule, this.scratchCapacity);
      this.indexes.set(key, index);
    }
    if (!index) return;
    index.attach(tables, capsule, pose);
    return index.plan(input, pose);
  }
}
