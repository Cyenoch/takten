import { Context } from "effect";

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue =
  JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

/**
 * External side-effect state participant capable of synchronous O(1) CoW capture and atomic restore
 * across timeline scrubbing and replay seeks, with zero simulation hot-path overhead.
 */
export interface SandboxParticipant<S = unknown> {
  readonly id: string;
  /**
   * Relative tier order (`0` default for foundational backing stores such as `SandboxStorage`;
   * higher numbers such as `100` for upper-level domain caches/documents such as `Saves`).
   * - `beforeCapture` runs in **descending** `order` (upper-level state flushes down to backing stores first).
   * - `capture`, `restore`, and `afterRestore` run in **ascending** `order` (backing stores freeze after flushes and restore before upper-level rehydration).
   */
  readonly order?: number;
  /** Optional pre-capture flush hook invoked before any participant snapshots its state. */
  beforeCapture?(): void;
  /** Synchronously captures an immutable state reference at a step boundary. */
  capture(): S;
  /** Atomically restores historical state on a timeline jump, discarding newer derived caches. */
  restore(snapshot: S): void;
  /** Optional post-restore hook invoked after all backing participants have restored their snapshots. */
  afterRestore?(): void;
  /**
   * What `to` holds that `from`, an earlier capture, does not; null when they hold the same. A timeline asks for it
   * around the time between two steps: what was written then is no outcome of a step, so replaying steps does not
   * write it again, and the timeline does with `apply`.
   */
  changes?(from: S, to: S): unknown;
  /**
   * Makes `changes` again where what is held now is what `from` held: what something else has written since, as the
   * steps of an edited game may have, stays. Twice leaves what once does.
   */
  apply?(changes: unknown): void;
  /** Produces a structured JSON view for DevTools inspection and step-to-step diffing. */
  inspect(): JsonValue;
}

export type SandboxSnapshot = ReadonlyMap<string, unknown>;
/** By participant, what `SandboxParticipant.changes` gave. */
export type SandboxChanges = ReadonlyMap<string, unknown>;

export interface SandboxRegistryApi {
  register<S>(participant: SandboxParticipant<S>): () => void;
  unregister(id: string): void;
  participants(): readonly SandboxParticipant<unknown>[];
  captureAll(): SandboxSnapshot;
  restoreAll(snapshot: SandboxSnapshot): void;
  /** `captureAll` of only the participants that can tell changes: all that `changesBetween` needs, after every step. */
  captureChanging(): SandboxSnapshot;
  /** What the participants that can tell hold in `to` and not in `from`; null when none of them changed. */
  changesBetween(from: SandboxSnapshot, to: SandboxSnapshot): SandboxChanges | null;
  /** Makes them again, below whatever the upper participants hold: those flush before and read again after. */
  applyChanges(changes: SandboxChanges): void;
  inspectAll(): Readonly<Record<string, JsonValue>>;
}

/** Service key exposing the App's `SandboxRegistryApi` to sandboxable feature and adapter layers. */
export class SandboxRegistry extends Context.Service<SandboxRegistry, SandboxRegistryApi>()(
  "@takten/core/SandboxRegistry",
) {}

export function createSandboxRegistry(): SandboxRegistryApi {
  const entries = new Map<string, SandboxParticipant<unknown>>();

  const sortedAscending = (): SandboxParticipant<unknown>[] =>
    [...entries.values()].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));

  return {
    register<S>(participant: SandboxParticipant<S>): () => void {
      if (entries.has(participant.id)) {
        throw new Error(`[sandbox] participant "${participant.id}" is already registered`);
      }
      const erased = participant as SandboxParticipant<unknown>;
      entries.set(participant.id, erased);
      return () => {
        if (entries.get(participant.id) === erased) {
          entries.delete(participant.id);
        }
      };
    },
    unregister(id: string): void {
      entries.delete(id);
    },
    participants(): readonly SandboxParticipant<unknown>[] {
      return sortedAscending();
    },
    captureAll(): SandboxSnapshot {
      const asc = sortedAscending();
      for (let i = asc.length - 1; i >= 0; i--) {
        asc[i]!.beforeCapture?.();
      }
      const snap = new Map<string, unknown>();
      for (const participant of asc) {
        snap.set(participant.id, participant.capture());
      }
      return snap;
    },
    restoreAll(snapshot: SandboxSnapshot): void {
      const asc = sortedAscending();
      for (const participant of asc) {
        if (snapshot.has(participant.id)) {
          participant.restore(snapshot.get(participant.id));
        }
      }
      for (const participant of asc) {
        if (snapshot.has(participant.id)) {
          participant.afterRestore?.();
        }
      }
    },
    captureChanging(): SandboxSnapshot {
      const asc = sortedAscending();
      for (let i = asc.length - 1; i >= 0; i--) {
        asc[i]!.beforeCapture?.();
      }
      const snap = new Map<string, unknown>();
      for (const participant of asc) {
        if (participant.changes) snap.set(participant.id, participant.capture());
      }
      return snap;
    },
    changesBetween(from: SandboxSnapshot, to: SandboxSnapshot): SandboxChanges | null {
      const all = new Map<string, unknown>();
      for (const participant of entries.values()) {
        const { id } = participant;
        if (!participant.changes || !from.has(id) || !to.has(id)) continue;
        const changes = participant.changes(from.get(id), to.get(id));
        if (changes !== null) all.set(id, changes);
      }
      return all.size > 0 ? all : null;
    },
    applyChanges(changes: SandboxChanges): void {
      const asc = sortedAscending();
      for (let i = asc.length - 1; i >= 0; i--) {
        asc[i]!.beforeCapture?.();
      }
      for (const participant of asc) {
        if (changes.has(participant.id)) participant.apply?.(changes.get(participant.id));
      }
      for (const participant of asc) {
        participant.afterRestore?.();
      }
    },
    inspectAll(): Readonly<Record<string, JsonValue>> {
      const out: Record<string, JsonValue> = {};
      for (const participant of sortedAscending()) {
        out[participant.id] = participant.inspect();
      }
      return out;
    },
  };
}
