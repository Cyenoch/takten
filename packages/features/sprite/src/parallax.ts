import { defineComponent, defineRuntimeResource, f64, isNullEntity, Read } from "@takten/ecs";
import type { EntityId, World } from "@takten/ecs";
import { Time, type App, type FrameInfo } from "@takten/core";
import { v2, type Vec2 } from "@takten/math";
import { screenToWorld, type View2D } from "@takten/render";
import {
  ChildOf,
  DrawnTransforms,
  GlobalTransform2D,
  PrevGlobalTransform2D,
} from "@takten/transform";

/**
 * Draws the entity and everything below it (`ChildOf`) shifted, so that it seems to move at another speed than the
 * world when the camera moves. Only the picture shifts: transforms and collisions stay where they are, which is
 * why every machine simulates the same. In split screen and render targets it follows the camera of each view.
 */
export const Parallax = defineComponent(
  "Parallax",
  {
    /** 1 moves with the world, 0 stays fixed to the screen, above 1 is a foreground. */
    factorX: f64(1),
    factorY: f64(1),
    /** World units per simulated second, e.g. drifting clouds. */
    driftX: f64(0),
    driftY: f64(0),
    /**
     * World units after which it comes round again: leaving on one side, it enters on the other. Choose it larger
     * than the view plus the entity. 0 is off. A backdrop without gaps is a `TilingSprite` instead.
     */
    repeatX: f64(0),
    repeatY: f64(0),
    /** Scrolls while the centre of the camera is between these; beyond them it stays fixed to the screen. */
    minX: f64(-1e7),
    maxX: f64(1e7),
    minY: f64(-1e7),
    maxY: f64(1e7),
  },
  { storage: "sparse", capacity: 256 },
);

/**
 * How far something at `position` is shifted on one axis while the camera's centre is at `camera`. It scrolls while
 * the camera is between `min` and `max`.
 */
export function parallaxShift(
  position: number,
  camera: number,
  factor: number,
  drifted: number,
  repeat: number,
  min = -Infinity,
  max = Infinity,
): number {
  const shift = camera - factor * Math.min(Math.max(camera, min), max) + drifted;
  if (repeat <= 0) return shift;
  const fromCamera = position + shift - camera;
  return shift - repeat * Math.floor(fromCamera / repeat + 0.5);
}

type Backdrop = { readonly [K in keyof (typeof Parallax)["schema"]]: number } & {
  readonly x: number;
  readonly y: number;
  readonly time: number;
  /** In the view that is shown. */
  readonly shift: Vec2;
};

/** This frame's shifts. Every view has its own: a renderer calls `show` before it draws one, then `of`. */
export class ParallaxShifts {
  private backdrops: ReadonlyMap<EntityId, Backdrop> = new Map();
  private view: View2D | undefined;

  constructor(private readonly world: World) {}

  /** A new frame. */
  set(backdrops: ReadonlyMap<EntityId, Backdrop>): void {
    this.backdrops = backdrops;
    this.view = undefined;
  }

  /** Computes the shifts for a view. */
  show(view: View2D): void {
    if (view === this.view) return;
    this.view = view;
    const { x, y, width, height } = view.viewport;
    const camera = screenToWorld(view, x + width / 2, y + height / 2);
    for (const { shift, x: px, y: py, time, ...p } of this.backdrops.values()) {
      shift.x = parallaxShift(px, camera.x, p.factorX, p.driftX * time, p.repeatX, p.minX, p.maxX);
      shift.y = parallaxShift(py, camera.y, p.factorY, p.driftY * time, p.repeatY, p.minY, p.maxY);
    }
  }

  /** Whether `e` or something above it has a `Parallax`. */
  moves(e: EntityId): boolean {
    return this.sourceOf(e) !== undefined;
  }

  /** The shift of `e` in that view, its own or the nearest one above it; false when there is none. */
  of(e: EntityId, out: Vec2): boolean {
    const source = this.sourceOf(e);
    if (!source) return false;
    v2.set(out, source.shift.x, source.shift.y);
    return true;
  }

  private sourceOf(e: EntityId): Backdrop | undefined {
    if (this.backdrops.size === 0) return undefined;
    let at = e;
    while (!isNullEntity(at)) {
      const backdrop = this.backdrops.get(at);
      if (backdrop) return backdrop;
      at = this.world.getTarget(at, ChildOf);
    }
    return undefined;
  }
}

/** Presentation only: written once per frame, never part of a snapshot. */
export const ParallaxFrame = defineRuntimeResource<"ParallaxFrame", ParallaxShifts>(
  "ParallaxFrame",
);

export function parallaxFrame(app: App) {
  const { world } = app;
  const shifts = new ParallaxShifts(world);
  world.setResource(ParallaxFrame, shifts);
  const q = world.query(Read(Parallax), Read(GlobalTransform2D), Read(PrevGlobalTransform2D));
  const [p] = q.cursors;
  const drawn = new DrawnTransforms(world);
  const at = v2.vec2();
  return ({ alpha }: FrameInfo) => {
    const time = world.resource(Time).elapsed + alpha * app.stepDt;
    const backdrops = new Map<EntityId, Backdrop>();
    for (let i = 0, n = q.count(); i < n; i++) {
      const e = q.seek(i);
      drawn.positionAt(at, e, alpha);
      backdrops.set(e, {
        shift: { x: 0, y: 0 },
        x: at.x,
        y: at.y,
        time,
        factorX: p.factorX,
        factorY: p.factorY,
        driftX: p.driftX,
        driftY: p.driftY,
        repeatX: p.repeatX,
        repeatY: p.repeatY,
        minX: p.minX,
        maxX: p.maxX,
        minY: p.minY,
        maxY: p.maxY,
      });
    }
    shifts.set(backdrops);
  };
}
