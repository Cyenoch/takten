import type { AnyEventDef, EventBus, EventDef } from "@takten/ecs";

/** Describes an event channel whose events were emitted in a step without any consumer. */
export interface UnconsumedEventReport {
  readonly event: AnyEventDef;
  /** Number of events on this channel that were not read before step end. */
  readonly count: number;
  /** Simulation step index (`app.stepIndex`) in which the events were dropped. */
  readonly step: number;
  /** Human-readable diagnostic with the event name and remediation guidance. */
  readonly message: string;
}

export type UnconsumedEventHandler = (report: UnconsumedEventReport) => void;

/**
 * Policy for checking unconsumed event channels right before `world.events.clearAll()` at step end.
 *
 * - `"throw"`: throws an error naming every unconsumed channel written during the step.
 * - `(report) => void`: reports every unconsumed channel without throwing (e.g. to `@takten/log`).
 * - `"off"`: disables tracking and checks completely (also off by default when `NODE_ENV === "production"`).
 */
export type UnconsumedEventsOption = "off" | "throw" | UnconsumedEventHandler;

const REMEDIATION =
  "read it in a system (world.events.drain/peek) or subscribe with app.onceEvent / app.onStepEvent";

function formatReportMessage(def: AnyEventDef, count: number, step: number): string {
  return `[app] step ${step}: event "${def.name}" had ${count} unconsumed event(s) dropped before clearAll(); ${REMEDIATION}`;
}

export function formatUnconsumedError(reports: readonly UnconsumedEventReport[]): string {
  if (reports.length === 1) return reports[0]!.message;
  const step = reports[0]!.step;
  const names = reports.map((r) => `"${r.event.name}" (${r.count})`).join(", ");
  return `[app] step ${step}: unconsumed events dropped before clearAll(): ${names}; ${REMEDIATION}`;
}

/**
 * Instruments a World's `EventBus` instance in development mode to observe which channels were
 * written (`emit`/`alloc`) and how many events were read (`peek`/`drain`, including `onStepEvent`
 * and `onceEvent` peeks) before `App.runStep()` clears all channels.
 *
 * Never mutates the ECS Arena or event payloads, so state hashes and replay determinism are unaffected.
 */
export class UnconsumedEventTracker {
  private readonly written = new Map<number, AnyEventDef>();
  private readonly readUpTo = new Map<number, number>();
  private readonly events: EventBus;

  constructor(events: EventBus) {
    this.events = events;
    const origAlloc = events.alloc.bind(events) as EventBus["alloc"];
    const origEmit = events.emit.bind(events) as EventBus["emit"];
    const origPeek = events.peek.bind(events) as EventBus["peek"];
    const origDrain = events.drain.bind(events) as EventBus["drain"];
    const origClearAll = events.clearAll.bind(events);
    const origSwap = events.swap.bind(events);

    events.alloc = <T extends object>(def: EventDef<string, T>): T => {
      this.written.set(def.id, def);
      return origAlloc(def);
    };

    events.emit = <T extends object>(def: EventDef<string, T>, fill: (ev: T) => void): void => {
      this.written.set(def.id, def);
      origEmit(def, fill);
    };

    events.peek = <T extends object>(
      def: EventDef<string, T>,
      visitor: (ev: Readonly<T>, index: number) => void,
    ): number => {
      const count = origPeek(def, visitor);
      if (count > 0) {
        const prev = this.readUpTo.get(def.id) ?? 0;
        if (count > prev) this.readUpTo.set(def.id, count);
      }
      return count;
    };

    events.drain = <T extends object>(
      def: EventDef<string, T>,
      visitor: (ev: Readonly<T>) => void,
    ): number => {
      try {
        return origDrain(def, visitor);
      } finally {
        this.readUpTo.delete(def.id);
      }
    };

    events.clearAll = (): void => {
      this.written.clear();
      this.readUpTo.clear();
      origClearAll();
    };

    events.swap = (): void => {
      this.readUpTo.clear();
      origSwap();
    };
  }

  /** Collects every channel written this step with events still unread before `clearAll()`. */
  collect(step: number): UnconsumedEventReport[] {
    if (this.written.size === 0) return [];
    const reports: UnconsumedEventReport[] = [];
    for (const [id, def] of this.written) {
      const remaining = this.events.count(def);
      const seen = this.readUpTo.get(id) ?? 0;
      if (remaining > seen) {
        const count = remaining - seen;
        reports.push({
          event: def,
          count,
          step,
          message: formatReportMessage(def, count, step),
        });
      }
    }
    return reports;
  }
}
