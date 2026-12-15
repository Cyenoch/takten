import { isNullEntity, type AnyDataComponentDef, type EntityId, type SlotIndex } from "@takten/ecs";
import { FRAME_ORDER, withCapacity, type Plugin } from "@takten/core";

import {
  Tween,
  TweenFinished,
  TweenGroup,
  TweenIn,
  TweenLooped,
  TweenOf,
  TweenOrder,
} from "./components";
import type { Curve } from "./curve";
import type { EaseFn } from "./easing";
import { PresentationTweens, providePresentationTweens, provideTweens } from "./layer";
import { createMotionPool, type MotionPoolOptions } from "./motionPool";
import { TweenEaseRegistry, TweenOutputs, type TweenAction } from "./outputs";
import { TweenPlayer, Tweens } from "./player";

export interface TweenPluginOptions {
  /** Components whose number fields may be tweened. Their plugins must be added as well. */
  readonly targets?: readonly AnyDataComponentDef[];
  /** Actions for `tweenAction()` and `tweenCall()`. */
  readonly actions?: readonly TweenAction[];
  /** Custom deterministic easing functions referenced by name via `ease`. */
  readonly easings?: Readonly<Record<string, EaseFn>>;
  /** Custom deterministic curves referenced by name via `curve`. */
  readonly curves?: Readonly<Record<string, Curve>>;
  /**
   * Most entities at once, up to 65535. The Arena and every snapshot hold room for all of them, whether they are used
   * or not.
   */
  readonly capacity?: {
    /** `Tween` sparse component capacity. Default: 256. */
    readonly tweens?: number;
    /** `TweenGroup`: sequences and parallels. Default: 64. */
    readonly groups?: number;
  };
}

/** Advances every tween by one step in `update`. */
export function tweenPlugin({
  targets = [],
  actions = [],
  easings = {},
  curves = {},
  capacity = {},
}: TweenPluginOptions): Plugin {
  return {
    name: "tween",
    build(b) {
      const tweenDef = withCapacity("tween", "tweens", Tween, capacity.tweens);
      const groupDef = withCapacity("tween", "groups", TweenGroup, capacity.groups);
      b.component(tweenDef, groupDef)
        .relation(TweenIn, TweenOf)
        .resource(TweenOrder)
        .event(TweenFinished, TweenLooped);
      provideTweens(b, (app) => {
        const { world } = app;
        const player = new TweenPlayer(
          world,
          new TweenOutputs(world, targets, actions),
          new TweenEaseRegistry(easings, curves),
          app.stepDt,
          tweenDef.capacity,
          groupDef.capacity,
        );
        for (const part of [Tween, TweenGroup]) {
          world.onRemove(part, (_, e) => player.leaveGroup(e));
        }
        return player;
      });
      // Not in `update`: `advanceTween` may have written before it in the same step.
      b.system("first", "tween.forgetWrites", (app) => {
        const player = app.get(Tweens);
        return () => player.forgetWrites();
      });
      b.system("update", "tween.advance", (app) => {
        const { world } = app;
        const player = app.get(Tweens);
        const tweens = world.query(Tween);
        const groups = world.query(TweenGroup);
        const [tween] = tweens.cursors;
        const [group] = groups.cursors;
        // Order and slot of each outermost timeline in one number, so that sorting needs no comparison function.
        // Grow on demand from 64 entries so large `maxEntities` worlds do not pay ~512 KB upfront.
        let keys = new Float64Array(64);
        const roots: EntityId[] = [];
        return () => {
          const activeCount = tweens.count() + groups.count();
          if (activeCount > keys.length) {
            let nextCap = keys.length;
            while (nextCap < activeCount) nextCap *= 2;
            keys = new Float64Array(Math.max(64, nextCap));
          }
          let n = 0;
          for (let i = 0, count = tweens.count(); i < count; i++) {
            const e = tweens.seek(i);
            if (isNullEntity(world.getTarget(e, TweenIn)))
              keys[n++] = tween.order * 0x10000 + world.slotOf(e);
          }
          for (let i = 0, count = groups.count(); i < count; i++) {
            const e = groups.seek(i);
            if (isNullEntity(world.getTarget(e, TweenIn)))
              keys[n++] = group.order * 0x10000 + world.slotOf(e);
          }
          keys.subarray(0, n).sort();
          // Newest first.
          // Collected first: actions may create, cancel and destroy anything.
          roots.length = n;
          for (let i = 0; i < n; i++) {
            roots[i] = world.entityAtSlot(((keys[n - 1 - i] as number) % 0x10000) as SlotIndex);
          }
          player.advanceRoots(roots, 1);
        };
      });
    },
  };
}

/**
 * Provides a presentation-clock `MotionPool` (`app.get(PresentationTweens)`) that advances on `frame.realDt`
 * at `FRAME_ORDER.draw - 2` without touching the ECS `World` or snapshots.
 */
export function presentationTweensPlugin(options: MotionPoolOptions = {}): Plugin {
  return {
    name: "presentation-tweens",
    build(b) {
      providePresentationTweens(b, () => createMotionPool(options));
      b.presentationFrame(
        "tween.presentation",
        (app) => {
          const pool = app.get(PresentationTweens);
          return (frame) => {
            pool.step(frame.realDt);
          };
        },
        FRAME_ORDER.draw - 2,
      );
    },
  };
}
