import { DataReader } from "@takten/assets";
import type { Vec3 } from "@takten/math";
import type { ProgramEmitter } from "./compile";
import type { ProgramContact } from "./sources";

export interface ProgramOccurrence {
  readonly emitter: string;
  readonly ordinal: number;
  readonly at: number;
  readonly position: Readonly<Vec3>;
  readonly velocity?: Readonly<Vec3>;
  readonly normal?: Readonly<Vec3>;
}

export type EventKind = "birth" | "contact" | "death" | "external";

export interface ProgramEvent extends ProgramOccurrence {
  readonly kind: EventKind;
  readonly producer: string;
  readonly particle: number;
}

export interface ProgramOverflow {
  readonly channel: string;
  readonly producer: string;
  count: number;
}

interface RoutePlan {
  readonly channels: Readonly<Record<string, number>>;
  readonly emitters: readonly { readonly def: ProgramEmitter; readonly path: string }[];
}

export function validateRoutes(plans: readonly RoutePlan[]) {
  const capacities = new Map<string, number>();
  const consumers = new Map<string, ProgramEmitter[]>();
  const routes = new Map<ProgramEmitter, { path: string; outputs: string[] }>();
  for (const plan of plans) {
    for (const [name, limit] of Object.entries(plan.channels)) {
      new DataReader(limit, "channel " + name).integer(1, 65536);
      if (capacities.has(name) && capacities.get(name) !== limit)
        throw new Error("conflicting capacity on channel " + name);
      capacities.set(name, limit);
    }
    for (const { def, path } of plan.emitters) {
      const outputs = Object.values(def.publish ?? {});
      for (const key of Object.keys(def.publish ?? {}))
        new DataReader(key, path + ".publish").oneOf(["birth", "death", "contact", "external"]);
      for (const channel of [...outputs, ...(def.listen ?? [])]) {
        if (!Object.hasOwn(plan.channels, channel))
          throw new Error(path + ": unknown channel " + channel);
      }
      if (def.listen && new Set(def.listen).size !== def.listen.length)
        throw new Error(path + ": duplicate subscription");
      for (const channel of def.listen ?? []) {
        const listeners = consumers.get(channel) ?? [];
        listeners.push(def);
        consumers.set(channel, listeners);
      }
      routes.set(def, { path, outputs });
    }
  }
  const visiting = new Set<ProgramEmitter>();
  const finished = new Set<ProgramEmitter>();
  function visit(node: ProgramEmitter) {
    if (finished.has(node)) return;
    const { path, outputs } = routes.get(node)!;
    if (visiting.has(node)) throw new Error(path + ".publish: routing cycle");
    visiting.add(node);
    const recipients = outputs.flatMap((channel) => consumers.get(channel) ?? []);
    if (recipients.length > 16) throw new Error(path + ".publish: fan-out exceeds 16");
    for (const next of recipients) visit(next);
    visiting.delete(node);
    finished.add(node);
  }
  for (const node of routes.keys()) visit(node);
}

export function compareEvents(a: ProgramEvent, b: ProgramEvent) {
  if (a.at !== b.at) return a.at - b.at;
  if (a.producer !== b.producer) return a.producer < b.producer ? -1 : 1;
  if (a.emitter !== b.emitter) return a.emitter < b.emitter ? -1 : 1;
  return a.particle - b.particle || a.ordinal - b.ordinal;
}

const emptyBatch: ReadonlyMap<string, readonly ProgramEvent[]> = new Map();

export class Channels {
  private pending = new Map<string, ProgramEvent[]>();
  readonly overflow: ProgramOverflow[] = [];

  publish(channel: string, capacity: number, event: ProgramEvent) {
    const batch = this.pending.get(channel) ?? [];
    this.pending.set(channel, batch);
    // Keep the first occurrences even if the highest-priority producer runs last.
    let low = 0,
      high = batch.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      const order = compareEvents(batch[mid]!, event);
      if (!order) return;
      if (order < 0) low = mid + 1;
      else high = mid;
    }
    batch.splice(low, 0, event);
    if (batch.length <= capacity) return;
    const { producer } = batch.pop()!;
    const entry = this.overflow.find((o) => o.channel === channel && o.producer === producer);
    if (entry) entry.count++;
    else this.overflow.push({ channel, producer, count: 1 });
  }

  clear() {
    this.pending.clear();
    this.overflow.length = 0;
  }

  take() {
    const batch = this.pending;
    if (!batch.size) return emptyBatch;
    this.pending = new Map();
    return batch;
  }

  has(channels: readonly string[] | undefined) {
    return channels?.some((name) => this.pending.has(name));
  }

  remove(id: string) {
    for (const [channel, batch] of this.pending) {
      const remaining = batch.filter((event) => event.producer !== id);
      if (remaining.length) this.pending.set(channel, remaining);
      else this.pending.delete(channel);
    }
  }
}

export function firstContact(hits: readonly ProgramContact[], path: string) {
  let first: ProgramContact | undefined;
  for (const hit of hits) {
    if (!(hit.fraction >= 0 && hit.fraction <= 1))
      throw new Error(path + ": invalid contact fraction");
    if (
      !first ||
      hit.fraction < first.fraction ||
      (hit.fraction === first.fraction && hit.collider < first.collider)
    )
      first = hit;
  }
  return first;
}
