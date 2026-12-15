import { defineComponent, f32, Read, With, type EntityId } from "@takten/ecs";
import type { App, Plugin } from "@takten/core";
import { mat2d, wrapAngle, type Mat2d } from "@takten/math";
import { DrawnOffsets, DrawnTransforms, GlobalTransform2D } from "@takten/transform";

import { FIRST, Net } from "./plugin";

/**
 * When a rollback moves this entity, the picture slides to the new place instead of jumping there. Put it on the topmost
 * entity of what belongs together: everything below it (`ChildOf`) moves along. The simulation never sees it.
 */
export const SmoothCorrection2D = defineComponent(
  "SmoothCorrection2D",
  {
    /** World units per second by which the picture catches up. Less is smoother, and longer in the wrong place. */
    speed: f32(90),
    /** Radians per second. */
    turnSpeed: f32(10),
    /** A correction by more world units than this is shown at once. */
    snapAbove: f32(40),
  },
  { storage: "sparse", capacity: 1024 },
);

function createSmoothing(app: App) {
  const { world } = app;
  const offsets = world.getResource(DrawnOffsets);
  const drawn = new DrawnTransforms(world);
  const q = world.query(Read(SmoothCorrection2D), With(GlobalTransform2D));
  const [look] = q.cursors;
  /** Of the last frame: the player compares with that picture. */
  let alpha = 1;

  const correct = (run: () => void) => {
    const before = new Map<EntityId, Mat2d>();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      const m = mat2d.identity();
      if (drawn.at(m, e, alpha)) before.set(e, m);
    }
    run();
    const now = mat2d.identity();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      const old = before.get(e);
      if (!old || !drawn.at(now, e, alpha)) continue;
      const { x, y, angle } = offsets.get(e) ?? { x: 0, y: 0, angle: 0 };
      const offset = {
        x: x + old.tx - now.tx,
        y: y + old.ty - now.ty,
        angle: wrapAngle(angle + turn(now, old)),
      };
      if (Math.hypot(offset.x, offset.y) > look.snapAbove) offsets.delete(e);
      else offsets.set(e, offset);
    }
  };

  const catchUp = (seconds: number) => {
    for (const [e, offset] of offsets) {
      if (!world.isAlive(e) || !world.has(e, SmoothCorrection2D)) {
        offsets.delete(e);
        continue;
      }
      const { speed, turnSpeed } = world.get(e, SmoothCorrection2D);
      const distance = Math.hypot(offset.x, offset.y);
      const left = Math.max(0, distance - speed * seconds) / (distance || 1);
      offset.x *= left;
      offset.y *= left;
      const angle = Math.max(0, Math.abs(offset.angle) - turnSpeed * seconds);
      offset.angle = Math.sign(offset.angle) * angle;
      if (left === 0 && angle === 0) offsets.delete(e);
    }
  };

  return {
    correct,
    clear: () => offsets.clear(),
    frame(info: { readonly alpha: number; readonly realDt: number }) {
      catchUp(info.realDt);
      alpha = info.alpha;
    },
  };
}

/** The shorter way round from `from` to `to`; 0 where one is the mirror image of the other. */
function turn(from: Readonly<Mat2d>, to: Readonly<Mat2d>): number {
  if ((from.a * from.d - from.b * from.c) * (to.a * to.d - to.b * to.c) <= 0) return 0;
  return Math.atan2(from.a * to.b - from.b * to.a, from.a * to.a + from.b * to.b);
}

/** Slides entities with `SmoothCorrection2D` to where a rollback puts them. */
export const smoothCorrectionsPlugin: Plugin = {
  name: "net.smoothing",
  requires: ["net", "transform"],
  build(b) {
    b.component(SmoothCorrection2D);
    b.frame(
      "net.smoothing",
      (app) => {
        const smoothing = createSmoothing(app);
        const net = app.get(Net);
        net.correct = smoothing.correct;
        net.loaded = smoothing.clear;
        return smoothing.frame;
      },
      FIRST,
    );
  },
};
