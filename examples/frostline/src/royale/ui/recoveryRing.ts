import type { App } from "@takten/core";
import type { EntityId, World } from "@takten/ecs";
import {
  Box,
  Column,
  Show,
  Text,
  Vector,
  onCleanup,
  pollStore,
  signal,
  useUi,
  type UiChild,
} from "@takten/ui";
import { Action } from "../control";
import { Outcome } from "../events";
import { Member, rescue } from "../match";
import {
  FULL_TURN,
  TOP_ANGLE,
  ice,
  lime,
  textPrimary,
  type Prompts,
  type RoyaleCueHooks,
} from "./shared";

export interface RoyaleRecoveryRingOptions {
  readonly app?: App;
  readonly world: World;
  readonly actor: () => EntityId;
  readonly step: () => number;
  readonly prompts: Prompts;
  readonly cues?: RoyaleCueHooks;
}

/**
 * Retained analytic `Vector` progress ring for 300-step downed rescue (`reviving`) and 360-step
 * Death-Box respawn (`recovering`), with recovery audio/effect cue hooks and zero geometry churn.
 * Analytic `Vector` nodes are created inside the `Show` factory so repeated channels cleanly
 * mount/unmount without reusing a parented `UiNode`.
 */
export function royaleRecoveryRing(options: RoyaleRecoveryRingOptions): UiChild {
  const { app, world, actor, step, prompts, cues } = options;
  const { label } = prompts;
  const ui = useUi();

  const channel = pollStore(() => {
    const entity = actor();
    if (!entity || !world.isAlive(entity) || !world.has(entity, Action)) {
      return { kind: "none" as const, remainingSec: 0, totalSteps: 0 };
    }
    const action = world.get(entity, Action);
    if (action.kind !== "reviving" && action.kind !== "recovering") {
      return { kind: "none" as const, remainingSec: 0, totalSteps: 0 };
    }
    const totalSteps = action.kind === "reviving" ? rescue.revive : rescue.recover;
    const remainingSteps = Math.max(0, action.completeAt - step() + 1);
    return {
      kind: action.kind,
      remainingSec: Math.ceil(remainingSteps / 60),
      totalSteps,
    };
  });

  const sweep = signal(0);
  const ringColor = signal(0xff63e6ff);
  let lastSweep = 0;
  let lastKind: "none" | "reviving" | "recovering" = "none";
  let lastCompleteAt = 0;
  let lastColor = 0xff63e6ff;
  let completedThisChannel = false;

  if (app) {
    onCleanup(
      app.onceEvent(
        Outcome,
        (e) => [e.match, e.actor, e.life, e.generation, e.sequence, e.kind, e.target].join("/"),
        (e) => {
          if (e.kind !== "revive" && e.kind !== "respawn") return;
          const entity = actor();
          if (!entity || !world.isAlive(entity) || !world.has(entity, Member)) return;
          const localId = world.getField(entity, Member, "actor");
          if (e.actor !== localId && e.target !== localId) return;
          completedThisChannel = true;
          cues?.onRecoveryComplete?.(e.kind === "revive" ? "reviving" : "recovering", e.target);
        },
      ),
    );
    onCleanup(
      app.onTimelineSeek(() => {
        lastKind = "none";
        lastCompleteAt = 0;
        lastSweep = 0;
        completedThisChannel = false;
        sweep.set(0);
      }),
    );
  }

  onCleanup(
    ui.onPlace(() => {
      const entity = actor();
      const action =
        entity && world.isAlive(entity) && world.has(entity, Action)
          ? world.get(entity, Action)
          : undefined;
      const activeKind =
        action && (action.kind === "reviving" || action.kind === "recovering")
          ? action.kind
          : "none";

      if (activeKind === "none" || !action) {
        if (lastKind !== "none") {
          const prev = lastKind;
          const wasCompleted = completedThisChannel || step() > lastCompleteAt;
          lastKind = "none";
          lastCompleteAt = 0;
          completedThisChannel = false;
          cues?.onRecoveryProgress?.(prev, false, 0);
          if (!wasCompleted) {
            cues?.onRecoveryCancel?.(prev);
          }
        }
        if (lastSweep !== 0) {
          lastSweep = 0;
          sweep.set(0);
        }
        return;
      }

      if (lastKind !== activeKind || lastCompleteAt !== action.completeAt) {
        completedThisChannel = false;
        lastCompleteAt = action.completeAt;
      }
      const duration = Math.max(1, action.completeAt - action.start + 1);
      const progress = Math.max(0, Math.min(1, (step() - action.start + 1) / duration));
      const nextSweep = progress * FULL_TURN;
      const nextColor = activeKind === "recovering" ? 0xff63e6ff : 0xffd4fa38;
      if (Math.abs(nextSweep - lastSweep) > 1e-3) {
        lastSweep = nextSweep;
        sweep.set(nextSweep);
      }
      if (nextColor !== lastColor) {
        lastColor = nextColor;
        ringColor.set(nextColor);
      }
      lastKind = activeKind;
      cues?.onRecoveryProgress?.(activeKind, true, progress);
    }),
  );

  return Show(
    () => channel.kind !== "none",
    () =>
      Column(
        {
          position: "absolute",
          left: () => ui.viewport().width / 2 - 96,
          top: () => ui.viewport().height * 0.56,
          width: 192,
          align: "center",
          gap: 6,
          hit: "ignoreAll",
        },
        [
          Box(
            {
              width: 96,
              height: 96,
              align: "center",
              justify: "center",
              radius: "full",
              background: "#051120cc",
            },
            [
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: 0x55b8e1ff,
                shape: {
                  kind: "arc",
                  cx: 48,
                  cy: 48,
                  inner: 38,
                  outer: 44,
                  start: 0,
                  sweep: FULL_TURN,
                },
                source: "recovery-ring-track",
              }),
              Vector({
                position: "absolute",
                left: 0,
                top: 0,
                width: 0,
                height: 0,
                color: ringColor,
                shape: {
                  kind: "arc",
                  cx: 48,
                  cy: 48,
                  inner: 38,
                  outer: 45,
                  start: TOP_ANGLE,
                  sweep,
                },
                source: "recovery-ring-progress",
              }),
              Text(() => `${channel.remainingSec}s`, {
                fontSize: 20,
                fontWeight: "bold",
                tabularNumbers: true,
                color: () => (channel.kind === "recovering" ? ice : lime),
              }),
            ],
          ),
          Text(
            () =>
              channel.kind === "recovering"
                ? label("RECOVERING PARTNER (6s)", "正在召回队友 (6秒)")
                : label("REVIVING PARTNER (5s)", "正在扶起队友 (5秒)"),
            {
              fontSize: 12,
              fontWeight: "bold",
              color: textPrimary,
              textAlign: "center",
            },
          ),
        ],
      ),
  );
}
