import { DEFAULT_MAX_ENTITIES, type AnyAppBuilder, type App } from "@takten/core";
import {
  enumField,
  bool,
  u16,
  defineBinaryResource,
  defineRelation,
  eid,
  u32,
  f64,
  fixedArray,
  NULL_ENTITY,
  type Cursor,
  type EntityId,
  type FixedArrayView,
  type MultiRelationDef,
} from "@takten/ecs";
import { detCos, detHypot, type Vec3 } from "@takten/math";
import { AiAgent } from "./components";
import { SquadMember } from "./squad";
export const sightDefaults = {
  scans: 32,
  candidates: 128,
  rays: 32,
  hearing: 256,
  queue: 128,
  maxSearch: 4096,
};
// One slow listener must leave room for another without allocating a frontier per noise.
const hearingSlots = 2;
export const senseFields = {
  sightRange: f64(200),
  /** Radians to each side of where the entity looks. PI sees all around. */
  sightAngle: f64(Math.PI / 3),
  /** Where it looks, as a direction in the world of any length. 0, 0 looks along the entity's x axis. */
  lookX: f64(0),
  lookY: f64(0),
  /** Collider layers to look for, and those that block the view. */
  targets: u32(2),
  blockers: u32(1),
  /** Factor on the radius of noises; 0 is deaf. */
  hearing: f64(1),
  /** Noises travel along the paths of `Navigation` instead of through walls. */
  hearAlongPaths: bool(false),
  /** Steps until a target that is neither seen nor heard is forgotten. */
  memory: u32(180),
  /** Looks every this many steps, in turns with the others. */
  every: u16(6),

  /** There is something to remember: the fields below mean something. */
  known: bool(false),
  evidence: enumField(["none", "sight", "noise"], "none", { authoring: { role: "state" } }),
  /** Who it was; null when that is not known or it no longer exists. */
  target: eid(),
  /** The target was in view at the last look. */
  visible: bool(false),
  /** Where and in which step it was last seen or heard. */
  lastX: f64(0),
  lastY: f64(0),
  lastStep: u32(0),
  /** Budgeted sight work and last committed sample. */
  pending: bool(false, { authoring: { role: "state" } }),
  deferred: enumField(["none", "scans", "candidates", "rays", "capacity"], "none", {
    authoring: { role: "state" },
  }),
  candidate: u32(0, { authoring: { role: "state" } }),
  lastCandidate: eid(undefined, { authoring: { role: "state" } }),
  sampled: u32(0, { authoring: { role: "state" } }),
  blocker: eid(undefined, { authoring: { role: "state" } }),
};

export interface PerceptionBudget {
  scans: number;
  candidates: number;
  rays: number;
  hearing: number;
  queue: number;
  maxSearch: number;
}

export function sightQueue(b: AnyAppBuilder, name: string) {
  const queue = defineRelation(name, {
    exclusive: false,
    capacity: b.options.maxEntities ?? DEFAULT_MAX_ENTITIES,
  });
  b.relation(queue);
  return queue;
}

export function senseWork(name: string, limits: PerceptionBudget, immediate = false) {
  for (const [key, value] of Object.entries(limits))
    if (!Number.isSafeInteger(value) || value <= 0 || value > 65535)
      throw new Error("[perception] invalid " + key);
  const size = immediate ? 1 : limits.queue;
  const slots = Math.min(size, hearingSlots);
  return defineBinaryResource(
    name +
      ":" +
      [
        immediate,
        limits.scans,
        limits.candidates,
        limits.rays,
        limits.hearing,
        limits.queue,
        limits.maxSearch,
      ].join("."),
    {
      cursor: eid(),
      waiting: eid(),
      listenerCursor: eid(),
      scans: u32(),
      candidates: u32(),
      rays: u32(),
      expanded: u32(),
      queueFull: u32(),
      sightQueueFull: u32(),
      searchLimit: u32(),
      expired: u32(),
      stale: u32(),
      pathCursor: eid(),
      count: u32(),
      owner: fixedArray(eid(), slots),
      paid: fixedArray(u32(), slots),
      spent: fixedArray(u32(), slots),
      version: fixedArray(f64(), slots),
      listener: fixedArray(eid(), size),
      source: fixedArray(eid(), size),
      step: fixedArray(u32(), size),
      x: fixedArray(f64(), size),
      y: fixedArray(f64(), size),
      z: fixedArray(f64(), size),
      radius: fixedArray(f64(), size),
      cost: fixedArray(f64(), slots),
      startX: fixedArray(f64(), slots),
      startY: fixedArray(f64(), slots),
      startZ: fixedArray(f64(), slots),
    },
  );
}

export type Sight = Cursor<typeof senseFields> & {
  lastZ?: number;
  lookZ?: number;
  verticalAngle?: number;
  footOffset?: number;
};
interface Pose extends Vec3 {
  forward: Vec3;
}
export interface Sound extends Vec3 {
  source: EntityId;
  radius: number;
}
export interface ViewOfWorld {
  observers: (visit: (id: EntityId, s: Sight) => void) => void;
  select: (id: EntityId) => Sight | undefined;
  pose: (id: EntityId) => Pose | undefined;
  near: (self: EntityId, at: Pose, s: Sight) => EntityId[];
  blocker: (
    self: EntityId,
    target: EntityId,
    at: Pose,
    to: Pose,
    s: Sight,
    distance: number,
  ) => EntityId;
  noises: (visit: (noise: Sound) => void) => void;
  version: () => number;
  canExtend: (from: Vec3, to: Vec3) => boolean;
  search: (
    from: Vec3,
    to: Vec3,
    cost: number,
    workspace: object,
  ) => {
    validSince: (version: number) => boolean;
    advance: (
      budget: number,
      current: Vec3,
    ) => {
      used: number;
      heard: boolean | undefined;
      capacity?: boolean;
    };
  };
}
const distance = (a: Vec3, b: Vec3) => detHypot(detHypot(a.x - b.x, a.y - b.y), a.z - b.z);

// Both admission and service give each listener one turn before its next noise.
function hearingRounds<T>(
  pending: { id: EntityId; records: T[] }[],
  visit: (id: EntityId, record: T, remaining: number) => "next" | "stop" | "waiting" | "released",
) {
  const waiting: typeof pending = [];
  for (let rank = 0; pending.length; rank++) {
    waiting.length = 0;
    let first = 0;
    let kept = 0;
    for (let entry of pending) {
      for (;;) {
        const remaining = entry.records.length - rank;
        const result = visit(entry.id, entry.records[rank]!, remaining);
        if (result === "waiting") waiting.push(entry);
        else if (result !== "stop" && remaining > 1) pending[kept++] = entry;
        // Hand a freed slot to the oldest waiter before moving to another noise.
        if (result !== "released" || first === waiting.length) break;
        entry = waiting[first++]!;
      }
    }
    pending.length = kept;
  }
}

function inside(s: Sight, at: Pose, to: Pose, d: number) {
  if (d > s.sightRange) return false;
  const direction =
    s.lookX || s.lookY || s.lookZ ? { x: s.lookX, y: s.lookY, z: s.lookZ ?? 0 } : at.forward;
  const dx = to.x - at.x,
    dy = to.y - at.y,
    dz = to.z - at.z;
  const { x, y, z } = direction;
  if (s.verticalAngle !== undefined) {
    const flat = detHypot(dx, dz),
      forward = detHypot(x, z);
    if (dx * x + dz * z < flat * forward * detCos(s.sightAngle)) return false;
    return flat * forward + dy * y >= d * detHypot(forward, y) * detCos(s.verticalAngle);
  }
  return dx * x + dy * y >= d * detHypot(x, y) * detCos(s.sightAngle);
}

export function sense(
  app: App,
  view: ViewOfWorld,
  limits: PerceptionBudget,
  resource: ReturnType<typeof senseWork>,
  queue?: MultiRelationDef,
) {
  const { world } = app;
  const immediate = !queue;
  const work = world.resource(resource);
  const brain = app.plugins.includes("ai") ? world.field(AiAgent, "wake") : undefined;
  const wake = (id: EntityId) => {
    if (brain?.has(id)) brain.set(id, true);
  };
  const scans = immediate ? Infinity : limits.scans,
    candidateLimit = immediate ? Infinity : limits.candidates,
    rays = immediate ? Infinity : limits.rays;
  const due: EntityId[] = [];
  let available = 0;
  function clearSight(id: EntityId) {
    if (work.waiting === id) work.waiting = NULL_ENTITY;
    if (queue)
      world.eachTarget(id, queue, (target) => {
        world.unrelate(id, queue, target);
        available++;
      });
  }
  function sightCandidates(id: EntityId, s: Sight, at: Pose) {
    const near = new Set(s.sightRange > 0 ? view.near(id, at, s) : []);
    const candidates: { target: EntityId; to: Pose; d: number }[] = [];
    if (queue && s.candidate) {
      world.eachTarget(id, queue, (target) => {
        const to = near.has(target) && view.pose(target);
        if (to) candidates.push({ target, to, d: distance(at, to) });
        else {
          world.unrelate(id, queue, target);
          available++;
        }
      });
      return candidates;
    }
    for (const target of near) {
      const to = view.pose(target);
      if (to) candidates.push({ target, to, d: distance(at, to) });
    }
    return candidates.sort(
      (a, b) =>
        Number(b.target === s.target) - Number(a.target === s.target) ||
        a.d - b.d ||
        a.target - b.target,
    );
  }
  function remember(
    id: EntityId,
    s: Sight,
    who: EntityId,
    at: Vec3,
    step: number,
    visible: boolean,
  ) {
    if (!s.known || (visible && s.target !== who)) wake(id);
    s.known = true;
    s.visible = visible;
    s.evidence = visible ? "sight" : "noise";
    s.target = who;
    s.lastX = at.x;
    s.lastY = at.y;
    if (s.lastZ !== undefined) s.lastZ = at.z;
    s.lastStep = step;
  }
  function look() {
    const step = app.stepIndex;
    work.scans = work.candidates = work.rays = 0;
    due.length = 0;
    view.observers((id, s) => {
      if (s.target !== NULL_ENTITY && !world.isActive(s.target)) {
        if (
          brain &&
          world.has(id, SquadMember) &&
          world.getField(id, SquadMember, "around") === s.target
        )
          world.set(id, SquadMember, { around: NULL_ENTITY, turn: 0, asks: 0 });
        s.visible = false;
        s.target = NULL_ENTITY;
      }
      if (!immediate && s.known && step - s.lastStep > s.memory) {
        s.visible = s.known = false;
        s.evidence = "none";
        s.target = NULL_ENTITY;
      }
      if ((step + world.slotOf(id)) % Math.max(1, s.every) === 0) s.pending = true;
      if (s.pending) due.push(id);
    });
    due.sort((a, b) => a - b);
    available = queue?.capacity ?? Infinity;
    if (queue) world.eachEdge(queue, () => available--);
    const start = Math.max(
      0,
      due.findIndex((id) => id > work.cursor),
    );
    let i = 0;
    for (; i < due.length; i++) {
      if (work.scans >= scans || work.rays >= rays || work.candidates >= candidateLimit) break;
      const id = due[(start + i) % due.length]!;
      const s = view.select(id)!;
      const at = view.pose(id);
      if (!at) {
        clearSight(id);
        s.pending = false;
        s.deferred = "none";
        s.candidate = 0;
        s.lastCandidate = s.blocker = NULL_ENTITY;
        continue;
      }
      work.cursor = id;
      work.scans++;
      const candidates = sightCandidates(id, s, at);
      const resumed = s.candidate > 0;
      if (!resumed) {
        // Reserve enough space for a fully occluded scan. Let the oldest waiter drain the pool.
        const needed =
          candidates.length - Math.min(candidateLimit - work.candidates, rays - work.rays);
        if (needed > 0 && (needed > available || (work.waiting && work.waiting !== id))) {
          if (!work.waiting) work.waiting = id;
          work.sightQueueFull++;
          s.deferred = "capacity";
          continue;
        }
        if (work.waiting === id) work.waiting = NULL_ENTITY;
      }
      if (!resumed || !candidates.length) s.blocker = NULL_ENTITY;
      let next = 0;
      while (next < candidates.length && work.candidates < candidateLimit && work.rays < rays) {
        const { target, to, d } = candidates[next++]!;
        if (resumed && queue) {
          world.unrelate(id, queue, target);
          available++;
        }
        s.candidate++;
        s.lastCandidate = target;
        work.candidates++;
        if (!inside(s, at, to, d)) continue;
        if (d > 0) work.rays++;
        s.blocker = d > 0 ? view.blocker(id, target, at, to, s, d) : NULL_ENTITY;
        if (s.blocker !== NULL_ENTITY) continue;
        remember(id, s, target, to, step, true);
        s.pending = false;
        break;
      }
      if (queue && s.pending && next < candidates.length) {
        if (!resumed) {
          // ECS visits the newest edge first. Store identities only, never poses or ray results.
          for (let j = candidates.length - 1; j >= next; j--)
            world.relate(id, queue, candidates[j]!.target);
          available -= candidates.length - next;
        }
        s.deferred = work.rays >= rays ? "rays" : "candidates";
        continue;
      }
      if (resumed) clearSight(id);
      if (s.pending) {
        s.visible = false;
        if (s.known && step - s.lastStep > s.memory) {
          s.known = false;
          s.evidence = "none";
          s.target = NULL_ENTITY;
        }
      }
      s.sampled = step;
      s.pending = false;
      s.candidate = 0;
      s.lastCandidate = NULL_ENTITY;
      s.deferred = "none";
    }
    for (; i < due.length; i++) {
      const s = view.select(due[(start + i) % due.length]!)!;
      s.deferred = work.scans >= scans ? "scans" : work.rays >= rays ? "rays" : "candidates";
    }
  }
  const slots = Array.from(
    { length: work.owner.length },
    (): { run?: ReturnType<ViewOfWorld["search"]> } => ({}),
  );
  let repeated = 0;
  const noiseFields: FixedArrayView<number>[] = [
    work.listener,
    work.source,
    work.step,
    work.x,
    work.y,
    work.z,
    work.radius,
  ];
  function compact() {
    let kept = 0;
    for (let i = 0; i < work.count; i++) {
      if (work.listener.get(i) === NULL_ENTITY) continue;
      if (kept !== i) for (const field of noiseFields) field.set(kept, field.get(i));
      kept++;
    }
    work.count = kept;
  }
  function release(id: EntityId) {
    const slot = work.owner.indexOf(id);
    if (slot < 0) return false;
    work.owner.set(slot, NULL_ENTITY);
    work.paid.set(slot, 0);
    work.spent.set(slot, 0);
    slots[slot]!.run = undefined;
    return true;
  }
  function detach(id: EntityId) {
    clearSight(id);
    release(id);
    for (let i = 0; i < work.count; i++) {
      if (work.listener.get(i) === id) {
        work.listener.set(i, NULL_ENTITY);
        work.stale++;
      }
    }
    compact();
  }
  const noiseAt = (i: number) => ({ x: work.x.get(i), y: work.y.get(i), z: work.z.get(i) });
  const startAt = (slot: number) => ({
    x: work.startX.get(slot),
    y: work.startY.get(slot),
    z: work.startZ.get(slot),
  });
  function replay(slot: number, noise: Vec3) {
    const start = startAt(slot);
    const run = view.search(noise, start, work.cost.get(slot), slots[slot]!);
    if (!run.validSince(work.version.get(slot))) return;
    repeated += run.advance(work.paid.get(slot), start).used;
    return run;
  }
  function restore() {
    repeated = 0;
    for (const [slot, state] of slots.entries()) {
      state.run = undefined;
      if (!work.paid.get(slot)) continue;
      // Each listener owns only its oldest queued noise.
      const i = work.listener.indexOf(work.owner.get(slot));
      state.run = replay(slot, noiseAt(i));
    }
  }
  function capture(step: number) {
    const sounds: Sound[] = [];
    view.noises((noise) => sounds.push({ ...noise }));
    if (!sounds.length && !work.count) return;
    const ids: EntityId[] = [];
    view.observers((id, s) => {
      if (sounds.length && !s.visible && s.hearing > 0) ids.push(id);
    });
    ids.sort((a, b) => a - b);
    const start = Math.max(
      0,
      ids.findIndex((id) => id > work.listenerCursor),
    );
    const pending: { id: EntityId; records: Sound[] }[] = [];
    const free = limits.queue - work.count;
    for (let offset = 0; offset < ids.length; offset++) {
      const id = ids[(start + offset) % ids.length]!;
      const s = view.select(id)!;
      const at = view.pose(id);
      if (!at) continue;
      // Stable sorting retains emission order for ties from the same source.
      const nearby = sounds.filter(
        (n) => n.source !== id && distance(n, at) <= n.radius * s.hearing,
      );
      if (!nearby.length) continue;
      if (!immediate && s.hearAlongPaths && pending.length === free) {
        work.queueFull += nearby.length;
        continue;
      }
      nearby.sort((a, b) => distance(a, at) - distance(b, at) || a.source - b.source);
      if (!immediate && s.hearAlongPaths) {
        if (nearby.length > free) {
          work.queueFull += nearby.length - free;
          nearby.length = free;
        }
        pending.push({ id, records: nearby });
        continue;
      }
      for (const n of nearby) {
        if (
          s.hearAlongPaths &&
          !view.search(n, at, n.radius * s.hearing, slots[0]!).advance(Infinity, at).heard
        )
          continue;
        remember(id, s, world.isActive(n.source) ? n.source : NULL_ENTITY, n, step, false);
        break;
      }
    }
    hearingRounds(pending, (id, n, remaining) => {
      if (work.count === limits.queue) {
        work.queueFull += remaining;
        return "stop";
      }
      work.listenerCursor = id;
      const i = work.count++;
      work.listener.set(i, id);
      work.source.set(i, n.source);
      work.step.set(i, step);
      work.x.set(i, n.x);
      work.y.set(i, n.y);
      work.z.set(i, n.z);
      work.radius.set(i, n.radius);
      return "next";
    });
  }
  function pathHearing(id: EntityId, noise: Vec3, current: Vec3, range: number) {
    if (work.expanded >= limits.hearing) return "pending";
    let slot = work.owner.indexOf(id);
    if (slot < 0) {
      slot = work.owner.indexOf(NULL_ENTITY);
      if (slot < 0) return "waiting";
      work.owner.set(slot, id);
    }
    work.pathCursor = id;
    const state = slots[slot]!;
    const endpoint = startAt(slot);
    let moved = current.x !== endpoint.x || current.y !== endpoint.y || current.z !== endpoint.z;
    const version = work.version.get(slot);
    if (state.run && !state.run.validSince(version)) state.run = undefined;
    // The same map can return after a restore or an intervening inspection discarded the workspace.
    if (!state.run && work.paid.get(slot) && view.version() === version)
      state.run = replay(slot, noise);
    if (
      !state.run ||
      range !== work.cost.get(slot) ||
      (moved && !view.canExtend(endpoint, current))
    ) {
      work.paid.set(slot, 0);
      work.cost.set(slot, range);
      work.startX.set(slot, current.x);
      work.startY.set(slot, current.y);
      work.startZ.set(slot, current.z);
      state.run = view.search(noise, current, range, state);
      moved = false;
    }
    const spent = work.spent.get(slot);
    const { used, heard, capacity } = state.run.advance(
      Math.min(limits.hearing - work.expanded, limits.maxSearch - spent),
      current,
    );
    work.paid.set(slot, work.paid.get(slot) + used);
    work.spent.set(slot, spent + used);
    work.expanded += used;
    if (heard || (heard === false && !moved)) {
      if (capacity) work.searchLimit++;
      return heard;
    }
    if (spent + used >= limits.maxSearch) {
      work.searchLimit++;
      return false;
    }
    // Failure at an old endpoint says nothing about the new one.
    if (heard === false) {
      state.run = undefined;
      work.paid.set(slot, 0);
    } else work.version.set(slot, view.version());
    return "pending";
  }
  function sampleNoise(id: EntityId, i: number) {
    const s = view.select(id);
    const at = s && view.pose(id);
    const when = work.step.get(i);
    if (!s || !at || s.hearing <= 0 || s.visible || (s.known && s.lastStep >= when)) {
      work.stale++;
      return "done";
    }
    if (app.stepIndex - when > s.memory) {
      work.expired++;
      return "done";
    }
    const noise = noiseAt(i);
    const range = work.radius.get(i) * s.hearing;
    if (distance(at, noise) > range) return "done";
    if (s.hearAlongPaths) {
      const current = { x: at.x, y: at.y - (s.footOffset ?? 0), z: at.z };
      const heard = pathHearing(id, noise, current, range);
      if (typeof heard !== "boolean") return heard;
      if (!heard) return "done";
    }
    const source = work.source.get(i);
    remember(id, s, world.isActive(source) ? source : NULL_ENTITY, noise, when, false);
    return "done";
  }
  function listen() {
    work.expanded = 0;
    capture(app.stepIndex);
    if (!work.count) return;
    const byListener = new Map<EntityId, number[]>();
    for (let i = 0; i < work.count; i++) {
      const id = work.listener.get(i);
      const records = byListener.get(id);
      if (records) records.push(i);
      else byListener.set(id, [i]);
    }
    const ids = [...byListener.keys()].sort((a, b) => a - b);
    const start = Math.max(
      0,
      ids.findIndex((id) => id > work.pathCursor),
    );
    const pending = [];
    for (let offset = 0; offset < ids.length; offset++) {
      const id = ids[(start + offset) % ids.length]!;
      pending.push({ id, records: byListener.get(id)! });
    }
    hearingRounds(pending, (id, i) => {
      const result = sampleNoise(id, i);
      if (result === "waiting") return "waiting";
      if (result === "pending") return "stop";
      work.listener.set(i, NULL_ENTITY);
      return release(id) && work.expanded < limits.hearing ? "released" : "next";
    });
    compact();
  }
  return {
    look,
    listen,
    restore,
    detach,
    get stats() {
      const { scans, candidates, rays, expanded, count, queueFull, searchLimit, expired, stale } =
        work;
      return {
        limits: { ...limits },
        scans,
        candidates,
        rays,
        expanded,
        count,
        queueFull,
        sightQueueFull: work.sightQueueFull,
        searchLimit,
        expired,
        stale,
        repeated,
      };
    },
  };
}

/** Row numbers belong to this phase only. Rebuild after structural changes or a restore. */
export function observers(query: {
  count(): number;
  seek(row: number): EntityId;
  cursors: readonly [Sight];
}) {
  const rows = new Map<EntityId, number>();
  return {
    observers(visit: (id: EntityId, s: Sight) => void) {
      rows.clear();
      for (let i = 0, n = query.count(); i < n; i++) {
        const id = query.seek(i);
        rows.set(id, i);
        visit(id, query.cursors[0]);
      }
    },
    select(id: EntityId) {
      const row = rows.get(id);
      if (row === undefined) return;
      query.seek(row);
      return query.cursors[0];
    },
  };
}
