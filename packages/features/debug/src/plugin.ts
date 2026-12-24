import { inspectSnapshot, type EntityId, type SnapshotReport, type WorldStats } from "@takten/ecs";
import type { BudgetUse, CapacityInspection, Plugin } from "@takten/core";
import { logger, type RingSink } from "@takten/log";
import type { TraceRing } from "@takten/log/effect";
import type { PlatformApi } from "@takten/platform";
import { FRAME_ORDER, Render, type DebugLayer, type LifetimeSample } from "@takten/render";

import { entitiesAt, outlineOf } from "./bounds";
import {
  attachDebugBridge,
  createDebugCommandHost,
  createDisabledDebugCommandHost,
  DEBUG_GLOBAL_KEY,
  type AnyDebugCommand,
  type DebugCommandHost,
} from "./commands";
import { describeEntity, type DescribedEntity } from "./describe";
import type { FrameRecord3D } from "./frames";
import { Debug, provideDebug } from "./layer";
import { createLayers, drawLayers, type LayerSwitch } from "./layers";
import { RECORD_FRAME, Timings } from "./timings";

const SELECTION = 0xffffff;
const capacityLog = logger("debug");

export { Debug };

export interface DebugApi extends CapacityInspection {
  readonly timings: Timings;
  /** Those this App has something to show for, all off at first. */
  readonly layers: readonly LayerSwitch[];
  readonly log: RingSink | undefined;
  /** In-memory span ring from `@takten/log/effect`, if supplied in development builds. */
  readonly traces: Pick<TraceRing, "records"> | undefined;
  /** Outlined while it exists. */
  selected: EntityId | undefined;
  /** Runtime debug commands validated with Effect Schema (disabled in production builds). */
  readonly commands: DebugCommandHost;
  /** Entities, components and memory of the World. */
  stats(): WorldStats;
  /** What is at a point of the canvas (logical pixels), from the front to the back. `Parallax` is not counted in. */
  entitiesAt(x: number, y: number): EntityId[];
  /** Components and their values as text, and what the layers know; undefined once the entity is gone. */
  describe(entity: EntityId): DescribedEntity | undefined;
  /** Visits every owner's capacity usage and peak/rejection counts for this App. */
  forEachBudget(visit: (usage: Readonly<BudgetUse>) => void): void;
  /** Detached spatial frame record by monotonic frame ID (or latest retained when omitted); undefined if expired. */
  frame3D(frame?: number): Readonly<FrameRecord3D> | undefined;
  /** Subscribes to physical resource create/retire/release/loss events; detached by unsubscribe or App disposal. */
  traceResources(listener: (entry: LifetimeSample) => void): () => void;
  /** Resolves an interned allocation stack site from a `LifetimeSample.stackId`. */
  resolveResourceStack(stackId: number): string | undefined;
  /** Exact byte breakdown of the current simulation World snapshot without mutating state. */
  snapshotCost(): SnapshotReport;
}

export interface DebugPluginOptions {
  readonly platform: Pick<PlatformApi, "clock">;
  /** The sink that `configureLogging` got, to show what was logged. */
  readonly log?: RingSink;
  /** The ring from `traceRing()` in `@takten/log/effect`, to show the slowest startup and loading spans. */
  readonly traces?: Pick<TraceRing, "records">;
  /** From the `./debug` entries of packages, e.g. `physicsDebug` of `@takten/physics2d/debug`. */
  readonly layers?: readonly DebugLayer[];
  /** Runtime game debug commands (e.g. spawn enemies, grant items, jump floors); stripped in production. */
  readonly commands?: readonly AnyDebugCommand[];
  /**
   * Exposes `{ list, has, run }` on `globalThis[key]` in development builds for console & automation
   * scripts. Pass `true` for `DEBUG_GLOBAL_KEY` (`"__taktenDebug"`) or a custom string key.
   * Defaults to `false`; always ignored in production builds.
   */
  readonly exposeGlobal?: boolean | string;
}

/** What development tools show, as data. It only reads the World, so hashes and replays stay the same. */
export function debugPlugin({
  platform,
  log,
  traces,
  layers: defs = [],
  commands: commandDefs = [],
  exposeGlobal = false,
}: DebugPluginOptions): Plugin {
  return {
    name: "debug",
    requires: ["render", "transform"],
    build(b) {
      let layers: readonly LayerSwitch[] | undefined;
      provideDebug(b, (app) => {
        // Not before every plugin has provided its contracts.
        const all = () => (layers ??= createLayers(app, defs));
        const timings = new Timings(app, () => platform.clock.now(), traces, platform.clock);
        const traceCleanups = new Set<() => void>();
        const stopWarnings = app.onBudgetWarning((warning) => {
          capacityLog.warn(
            "capacity threshold {threshold}% crossed by {owner}.{resource} ({percent}%: {used}/{capacity} {unit})",
            {
              owner: warning.owner,
              resource: warning.resource,
              threshold: warning.threshold,
              percent: Number(warning.percent.toFixed(1)),
              used: warning.used,
              capacity: warning.capacity,
              unit: warning.unit,
              step: warning.step,
            },
          );
        });
        const commands =
          process.env.NODE_ENV === "production"
            ? createDisabledDebugCommandHost()
            : createDebugCommandHost(app, { commands: commandDefs });
        const detachBridge =
          process.env.NODE_ENV === "production" || !exposeGlobal
            ? undefined
            : attachDebugBridge(
                commands,
                typeof exposeGlobal === "string" ? exposeGlobal : DEBUG_GLOBAL_KEY,
              );
        return {
          release: () => {
            stopWarnings();
            for (const unsub of Array.from(traceCleanups)) unsub();
            traceCleanups.clear();
            timings.dispose();
            detachBridge?.();
            commands.dispose();
            for (const layer of layers ?? []) layer.enabled = false;
          },
          api: {
            timings,
            get layers() {
              return all();
            },
            log,
            traces,
            selected: undefined,
            commands,
            stats: () => app.world.stats(),
            entitiesAt: (x, y) => entitiesAt(app, all(), x, y),
            describe: (entity) => describeEntity(app.world, entity, all()),
            forEachBudget: (visit) => app.forEachBudget(visit),
            frame3D: (frame) => timings.frames.frame3D(frame),
            traceResources(listener) {
              const unsub = app.get(Render).traceResources(listener);
              let active = true;
              const detach = () => {
                if (!active) return;
                active = false;
                traceCleanups.delete(detach);
                unsub();
              };
              traceCleanups.add(detach);
              return detach;
            },
            resolveResourceStack: (stackId) => app.get(Render).resolveResourceStack(stackId),
            snapshotCost: () => inspectSnapshot(app.world),
          },
        };
      });
      b.beforeStep("debug.step", (app) => {
        const { timings } = app.get(Debug);
        return () => timings.beginStep();
      });
      b.startup((app) => app.get(Debug).timings.attach());
      b.presentationFrame(
        "debug",
        (app) => {
          const debug = app.get(Debug);
          return (frame) => {
            debug.timings.update(frame);
            drawLayers(app, debug.layers);
            const outline = debug.selected !== undefined && outlineOf(app, debug.selected);
            if (outline) app.get(Render).debug.path(outline, true, { color: SELECTION, width: 2 });
          };
        },
        // After the cameras, before everything that is timed as presentation.
        FRAME_ORDER.views + 1,
      );
      b.presentationFrame(
        RECORD_FRAME,
        (app) => {
          const { timings } = app.get(Debug);
          return (frame) => timings.record(frame);
        },
        FRAME_ORDER.draw + 1,
      );
    },
  };
}
