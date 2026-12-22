import { defineComponent, f64, Read, type EntityId } from "@takten/ecs";
import type { App, FrameInfo } from "@takten/core";
import { mat2d } from "@takten/math";
import { Render, type View } from "@takten/render";
import { DrawnTransforms, GlobalTransform2D, PrevGlobalTransform2D } from "@takten/transform";

import { Visibility } from "./layer";

export { Visibility };

/**
 * Reports when the entity enters or leaves the picture, through `Visibility`.
 *
 * This is presentation: what is visible depends on the size of the window and on interpolation, which differ
 * between machines. Use it for sounds, effects and loading. A system must not depend on it; for gameplay such as
 * "asleep when far away", compare positions in the simulation.
 */
export const VisibilityNotifier = defineComponent(
  "VisibilityNotifier",
  {
    /** The area watched, in local units: its centre and size. */
    x: f64(0),
    y: f64(0),
    width: f64(32),
    height: f64(32),
  },
  { storage: "sparse", capacity: 1024 },
);

export interface VisibilityChange {
  readonly entity: EntityId;
  /** False as well when the entity was destroyed while visible. */
  readonly visible: boolean;
}

export interface VisibilityApi {
  /** Whether any camera showed it last frame. */
  isVisible(e: EntityId): boolean;
  /** Called while a frame is prepared, once per change. Returns a function that stops it. */
  onChange(listener: (change: VisibilityChange) => void): () => void;
}

export class VisibilityTracker implements VisibilityApi {
  private visible = new Set<EntityId>();
  private readonly listeners = new Set<(change: VisibilityChange) => void>();

  isVisible(e: EntityId): boolean {
    return this.visible.has(e);
  }

  onChange(listener: (change: VisibilityChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  update(now: Set<EntityId>): void {
    const before = this.visible;
    this.visible = now;
    for (const entity of before) if (!now.has(entity)) this.send({ entity, visible: false });
    for (const entity of now) if (!before.has(entity)) this.send({ entity, visible: true });
  }

  private send(change: VisibilityChange): void {
    for (const listener of this.listeners) listener(change);
  }
}

export function visibilityFrame(app: App) {
  const tracker = app.get(Visibility) as VisibilityTracker;
  const render = app.tryGet(Render);
  if (!render) return () => {};
  const { world } = app;
  const q = world.query(
    Read(VisibilityNotifier),
    Read(GlobalTransform2D),
    Read(PrevGlobalTransform2D),
  );
  const [area, global, prev] = q.cursors;
  const m = mat2d.identity();
  const drawn = new DrawnTransforms(world);
  const toScreen = mat2d.identity();
  const p = { x: 0, y: 0 };

  /** Compares the area's bounds on screen, so a turned one may count slightly too early. */
  const shows = (view: View): boolean => {
    if (view.kind !== "2d") return false;
    const { matrix, viewport } = view;
    mat2d.multiply(toScreen, matrix, m);
    mat2d.transformPoint(p, toScreen, area.x, area.y);
    const halfW = (Math.abs(toScreen.a) * area.width + Math.abs(toScreen.c) * area.height) / 2;
    const halfH = (Math.abs(toScreen.b) * area.width + Math.abs(toScreen.d) * area.height) / 2;
    return (
      p.x + halfW > viewport.x &&
      p.x - halfW < viewport.x + viewport.width &&
      p.y + halfH > viewport.y &&
      p.y - halfH < viewport.y + viewport.height
    );
  };

  return ({ alpha }: FrameInfo) => {
    const now = new Set<EntityId>();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      drawn.between(m, e, prev, global, alpha);
      if (render.views.some(shows)) now.add(e);
    }
    tracker.update(now);
  };
}
