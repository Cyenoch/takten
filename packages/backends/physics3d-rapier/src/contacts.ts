import type { EntityId, World } from "@takten/ecs";
import { PhysicsTransition3D, type PhysicsPair3D } from "@takten/physics3d";
import type { Native } from "./native";

interface Transition {
  readonly pair: PhysicsPair3D;
  readonly started: boolean;
  readonly subdivision: number;
}
export function compare(a: Pick<PhysicsPair3D, "a" | "b">, b: Pick<PhysicsPair3D, "a" | "b">) {
  return a.a - b.a || a.b - b.b;
}
export function measuredPair(pair: PhysicsPair3D): PhysicsPair3D {
  if (pair.point && pair.normal) {
    const { point, normal, impulse } = pair;
    if (
      !Number.isFinite(point.x + point.y + point.z + normal.x + normal.y + normal.z) ||
      !Number.isFinite(impulse) ||
      impulse! < 0
    )
      throw new Error(`[physics3d] invalid contact for ${pair.a} and ${pair.b}`);
    Object.freeze(point);
    Object.freeze(normal);
  }
  return Object.freeze(pair);
}
function contact(n: Native, pair: PhysicsPair3D): PhysicsPair3D {
  if (pair.sensor) return Object.freeze(pair);
  const first = n.colliderHandles.get(pair.a)!;
  const raw = n.narrowPhase.contact_pair(first, n.colliderHandles.get(pair.b)!);
  if (!raw) return Object.freeze(pair);
  const v = n.scratch;
  try {
    const sign = raw.collider1() === first ? 1 : -1;
    const count = raw.numContactManifolds();
    let depth = Infinity,
      point,
      normal;
    let impulse = 0;
    for (let i = 0; i < count; i++) {
      const manifold = raw.contactManifold(i)!;
      try {
        const contacts = manifold.num_contacts();
        for (let j = 0; j < contacts; j++) impulse += manifold.contact_impulse(j);
        const solved = manifold.num_solver_contacts();
        for (let j = 0; j < solved; j++) {
          const distance = manifold.solver_contact_dist(j);
          if (distance >= depth || !manifold.solver_contact_point(n.bodies, j, v)) continue;
          depth = distance;
          point = { x: v[0]!, y: v[1]!, z: v[2]! };
          manifold.normal(v);
          normal = { x: v[0]! * sign, y: v[1]! * sign, z: v[2]! * sign };
        }
      } finally {
        manifold.free();
      }
    }
    if (!point || !normal) return Object.freeze(pair);
    return measuredPair({
      a: pair.a,
      b: pair.b,
      bodyA: pair.bodyA,
      bodyB: pair.bodyB,
      sensor: false,
      point,
      normal,
      impulse: Math.fround(impulse),
    });
  } finally {
    raw.free();
  }
}

export class Contacts {
  active: PhysicsPair3D[] = [];
  readonly transitions: Transition[] = [];
  drain(n: Native, subdivision: number, retired: ReadonlySet<EntityId>) {
    const changes: { a: EntityId; b: EntityId; started: boolean }[] = [];
    n.events.drainCollisionEvents((ha: number, hb: number, started: boolean) => {
      const a = n.colliderIds.get(ha),
        b = n.colliderIds.get(hb);
      if (a === undefined || b === undefined) return;
      changes.push(a < b ? { a, b, started } : { a: b, b: a, started });
    });
    const retiring = subdivision === 0 && retired.size > 0;
    if (!changes.length && !retiring) return;
    // Compare the sorted pair sets at subdivision boundaries. A rebuilt native shape
    // can keep the same game contact, even though its native handle changed.
    changes.sort(compare);
    const next: PhysicsPair3D[] = [];
    let previous = 0;
    let index = 0;
    while (previous < this.active.length || index < changes.length) {
      const old = this.active[previous];
      let change = changes[index];
      const order = !old ? 1 : !change ? -1 : compare(old, change);
      if (order < 0) {
        previous++;
        if (retiring && (retired.has(old!.a) || retired.has(old!.b)))
          this.transitions.push({ pair: old!, started: false, subdivision });
        else next.push(old!);
        continue;
      }
      index++;
      while (index < changes.length && compare(change!, changes[index]!) === 0)
        change = changes[index++]!;
      const { a, b, started } = change!;
      const before = order === 0 ? this.active[previous++] : undefined;
      if (!started) {
        if (before) this.transitions.push({ pair: before, started: false, subdivision });
        continue;
      }
      const sensor =
        n.colliders.coIsSensor(n.colliderHandles.get(a)!) ||
        n.colliders.coIsSensor(n.colliderHandles.get(b)!);
      const bodyA = n.owners.get(a)!,
        bodyB = n.owners.get(b)!;
      const pair = contact(n, { a, b, bodyA, bodyB, sensor });
      next.push(pair);
      if (before && before.bodyA === bodyA && before.bodyB === bodyB && before.sensor === sensor)
        continue;
      if (before) this.transitions.push({ pair: before, started: false, subdivision });
      this.transitions.push({ pair, started: true, subdivision });
    }
    this.active = next;
  }
  measure(n: Native) {
    for (let i = 0; i < this.active.length; i++) this.active[i] = contact(n, this.active[i]!);
  }
  emit(world: World) {
    this.transitions.sort(
      (x, y) =>
        x.subdivision - y.subdivision ||
        Number(x.started) - Number(y.started) ||
        compare(x.pair, y.pair),
    );
    for (const { pair, started, subdivision } of this.transitions) {
      const kind = pair.sensor
        ? started
          ? "sensorEnter"
          : "sensorExit"
        : started
          ? "contactBegin"
          : "contactEnd";
      Object.assign(world.events.alloc(PhysicsTransition3D), pair, {
        kind,
        subdivision,
        point: pair.point,
        normal: pair.normal,
        impulse: pair.impulse,
      });
    }
    this.transitions.length = 0;
  }
}
