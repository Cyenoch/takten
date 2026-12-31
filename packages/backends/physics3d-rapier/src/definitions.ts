import {
  NULL_ENTITY,
  entitySlot,
  With,
  type AnyScalarFieldDef,
  type AnyDataComponentDef,
  type ComponentSnapshot,
  type EntityId,
  type World,
} from "@takten/ecs";
import { Collider3D, Joint3D, RigidBody3D, validateRigidPose3D } from "@takten/physics3d";
import { affine3D, type Pose3D, type Quaternion, type Vec3 } from "@takten/math";
import { ChildOf, Transform3D } from "@takten/transform";
import type { HeightfieldQueries } from "./heightfieldRay";

export type Fields = Record<string, AnyScalarFieldDef>;
export interface Definition<T> {
  readonly id: EntityId;
  readonly data: T;
  readonly values: Float32Array;
  readonly a: EntityId;
  readonly b: EntityId;
  readonly local?: Pose3D;
  childPoses?: readonly Pose3D[];
}
export type Body = ComponentSnapshot<typeof RigidBody3D.schema>;
export type Collider = ComponentSnapshot<typeof Collider3D.schema>;
export type Joint = ComponentSnapshot<typeof Joint3D.schema>;
const frameFields = ["x", "y", "z", "qx", "qy", "qz", "qw"] as const;

export function rigid(pose: Pose3D): Pose3D {
  pose.scaleX = pose.scaleY = pose.scaleZ = 1;
  return pose;
}

export function colliderFrame(
  world: World,
  id: EntityId,
  body: EntityId,
  c: Collider,
  childPoses?: Pose3D[],
) {
  let frame = affine3D.fromTRS(affine3D.identity(), { ...c, scaleX: 1, scaleY: 1, scaleZ: 1 });
  for (let child = id; child !== body; child = world.getTarget(child, ChildOf)) {
    if (world.has(child, Transform3D)) {
      const transform = world.get(child, Transform3D);
      validateRigidPose3D(transform, child);
      childPoses?.push(transform);
      frame = affine3D.multiply(frame, affine3D.fromTRS(affine3D.identity(), transform), frame);
    }
  }
  return rigid(affine3D.decompose(frame));
}

/** Mirror scalar configuration, independently of the next step's pending ECS edits. */
export class Definitions<S extends Fields> {
  rows = new Map<EntityId, Definition<ComponentSnapshot<S>>>();
  private readonly edits = new Map<EntityId, Definition<ComponentSnapshot<S>>>();
  private readonly ids: EntityId[] = [];
  private lastId = 0;
  private sorted = true;
  private readonly collectId = (id: EntityId) => {
    if (id < this.lastId) this.sorted = false;
    this.lastId = id;
    this.ids.push(id);
  };
  private readonly query;
  private readonly columns;
  private readonly keys;
  readonly width: number;

  constructor(
    private readonly world: World,
    private readonly def: AnyDataComponentDef<S>,
  ) {
    this.query = world.query(With(def));
    const columns = world.readColumns(def);
    this.keys = Object.keys(def.schema).sort();
    this.columns = this.keys.map((key) => columns[key]!);
    this.width = this.keys.length + (def.name === Collider3D.name ? frameFields.length : 0);
  }

  collect() {
    this.edits.clear();
    this.ids.length = 0;
    this.lastId = 0;
    this.sorted = true;
    this.query.each(this.collectId);
    if (!this.sorted) this.ids.sort((a, b) => a - b);
    return this.ids;
  }

  // Image records must stay sorted by full entity id, even on same-slot replacement.
  next() {
    if (!this.edits.size && this.rows.size === this.ids.length) return this.rows;
    const rows: typeof this.rows = new Map();
    for (const id of this.ids) rows.set(id, this.edits.get(id) ?? this.rows.get(id)!);
    return rows;
  }

  matches(row: Definition<ComponentSnapshot<S>>) {
    // collect() already established membership for this pass. Only sparse
    // components need the slot-to-row lookup after a structural edit.
    const slot =
      this.def.storage === "dense" ? entitySlot(row.id) : this.world.indexOf(row.id, this.def);
    if (slot < 0) return false;
    const columns = this.columns;
    for (let i = 0; i < columns.length; i++) if (columns[i]![slot] !== row.values[i]) return false;
    return true;
  }

  resolve(
    id: EntityId,
    a = NULL_ENTITY,
    b = NULL_ENTITY,
    local?: Pose3D,
  ): Definition<ComponentSnapshot<S>> {
    const previous = this.rows.get(id);
    if (
      previous &&
      previous.a === a &&
      previous.b === b &&
      sameFrame(previous.local, local) &&
      this.matches(previous)
    )
      return previous;
    const slot = this.world.indexOf(id, this.def);
    const columns = this.columns;
    const values = new Float32Array(this.width);
    for (let i = 0; i < columns.length; i++) values[i] = columns[i]![slot]!;
    if (local) {
      // Compare and apply the same float32 frame on both sides of a restore.
      for (let i = 0; i < frameFields.length; i++) {
        const field = frameFields[i]!;
        local[field] = Math.fround(local[field]);
        values[columns.length + i] = local[field];
      }
    }
    const row = {
      id,
      a,
      b,
      values,
      data: this.world.get(id, this.def),
      ...(local ? { local } : {}),
    };
    this.edits.set(id, row);
    return row;
  }

  restore(id: EntityId, a: EntityId, b: EntityId, image: Float32Array, offset: number) {
    // A child shape's packed values include all seven rounded local frame fields.
    // Only an exact match in this World can carry the f64 input cache across a rewind.
    const prior = this.rows.get(id);
    if (prior?.childPoses && prior.a === a && prior.b === b) {
      let i = 0;
      while (i < this.width && Object.is(prior.values[i], image[offset + i])) i++;
      if (i === this.width) return prior;
    }
    const values = image.slice(offset, offset + this.width);
    const data: Record<string, string | number | boolean> = {};
    const width = this.keys.length;
    for (let i = 0; i < width; i++) {
      const key = this.keys[i]!;
      const field = this.def.schema[key]!;
      const number = values[i]!;
      const value = field.symbols
        ? field.symbols[number]
        : field.kind === "bool"
          ? !!number
          : number;
      if (value === undefined || !Number.isFinite(number))
        throw new Error(`[physics3d] invalid ${this.def.name}.${key} in image`);
      data[key] = value;
    }
    const local =
      this.width > width && id !== a
        ? {
            x: values[width]!,
            y: values[width + 1]!,
            z: values[width + 2]!,
            qx: values[width + 3]!,
            qy: values[width + 4]!,
            qz: values[width + 5]!,
            qw: values[width + 6]!,
            scaleX: 1,
            scaleY: 1,
            scaleZ: 1,
          }
        : undefined;
    return { id, a, b, values, data: data as ComponentSnapshot<S>, ...(local ? { local } : {}) };
  }
}

export class Tables {
  readonly heightfields = new Map<number, HeightfieldQueries>();
  readonly bodies;
  readonly colliders;
  readonly joints;
  constructor(world: World) {
    this.bodies = new Definitions(world, RigidBody3D);
    this.colliders = new Definitions(world, Collider3D);
    this.joints = new Definitions(world, Joint3D);
  }
}
export function sameFrame(a?: Vec3 & Quaternion, b?: Vec3 & Quaternion) {
  if (!a || !b) return a === b;
  for (const field of frameFields) if (a[field] !== Math.fround(b[field])) return false;
  return true;
}
