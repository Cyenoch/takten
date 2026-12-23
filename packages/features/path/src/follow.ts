import {
  NULL_ENTITY,
  bool,
  defineComponent,
  defineEvent,
  f64,
  u32,
  u8,
  type EntityId,
} from "@takten/ecs";
import type { DataFiles } from "@takten/assets";
import type { App, Plugin } from "@takten/core";
import { detAtan2, sampleCurve2d, type Curve2d, type CurveSample } from "@takten/math";
import type { DriveSampler2D } from "@takten/physics2d";
import { Transform2D } from "@takten/transform";

import { providePaths } from "./layer";
import { moveFollower, PATH_LOOP, PATH_ONCE, PATH_PING_PONG, type MotionReport } from "./motion";
import { Paths, createPaths, type PathPlace } from "./paths";

/**
 * Moves its entity along a path by writing `Transform2D` every step: in `update`, and again after `postUpdate` if an
 * animation or another system has changed `distance` or `offset` since. Make the entity a child to move or turn the path.
 */
export const PathFollow = defineComponent("PathFollow", {
  /** Handle from `Paths`. */
  path: u32(0),
  /** How far along the path it is. May be set at any time. */
  distance: f64(0),
  /** Distance per second. Negative goes towards the start. */
  speed: f64(0),
  /** `PATH_ONCE`, `PATH_LOOP` or `PATH_PING_PONG`. */
  loop: u8(PATH_ONCE),
  /** On the way back of a ping-pong. */
  backwards: bool(false),
  /** Turns with the path, and round on the way back of a ping-pong. A negative speed does not turn it. */
  rotate: bool(true),
  /** Sideways from the path: positive is right when looking along it (y down). Stays on that side on the way back. */
  offset: f64(0),
  /**
   * Speeds up and slows down over this distance at every stop: markers with a wait, and both ends unless it loops.
   * It takes `2 * easeDistance / speed` seconds. 0 starts and stops at once.
   */
  easeDistance: f64(0),
  /** Steps it still stands at a marker. Set it to 0 to go on at once. */
  waiting: u32(0),
  /** Step of the most recent simulation sample. */
  sampleStep: f64(-1),
  /** Length at the last sample, before any edits between steps. */
  sampleLength: f64(0),
  /** This step wrapped an open loop or clamped a stopped follower after the loop shrank. */
  crossedGap: bool(false),
});

/** Supply as physics2dPlugin's drives.path. The ordinary path update owns all clock and marker work. */
export const pathDrive2D: DriveSampler2D = (app, platform, driver) => {
  if (!app.components.has(PathFollow.name) || !app.world.has(driver, PathFollow)) return "release";
  const follower = app.world.get(driver, PathFollow);
  if (app.get(Paths).isRemoved(follower.path)) return "release";
  if (follower.sampleStep !== app.stepIndex)
    throw new Error(
      `[path] platform ${platform} needs PathFollow on driver ${driver} before path.follow`,
    );
  return follower.crossedGap ? "place" : "move";
};

/**
 * A follower arrived at an end of its path: once when it stops there, on every round or turn otherwise. Sent in `update`; systems `peek` it later in the step, presentation uses `app.onceEvent`.
 */
export const PathEndReached = defineEvent(
  "PathEndReached",
  () => ({ entity: NULL_ENTITY, atStart: false }),
  (ev) => {
    ev.entity = NULL_ENTITY;
    ev.atStart = false;
  },
);

/**
 * A follower came to a marker of its path. One step can pass several; they are sent in the order it passes them. The
 * point it starts from does not count.
 */
export const PathMarkerReached = defineEvent(
  "PathMarkerReached",
  () => ({ entity: NULL_ENTITY, name: "" }),
  (ev) => {
    ev.entity = NULL_ENTITY;
    ev.name = "";
  },
);

interface Placement {
  readonly distance: number;
  readonly backwards: boolean;
  readonly rotate: boolean;
  readonly offset: number;
}

const sample: CurveSample = { x: 0, y: 0, tangentX: 1, tangentY: 0 };

function place(curve: Curve2d, f: Placement, t: { x: number; y: number; rotation: number }): void {
  const { x, y, tangentX, tangentY } = sampleCurve2d(curve, f.distance, sample);
  t.x = x - tangentY * f.offset;
  t.y = y + tangentX * f.offset;
  if (!f.rotate) return;
  t.rotation = f.backwards ? detAtan2(-tangentY, -tangentX) : detAtan2(tangentY, tangentX);
}

export function pathPlugin(options: { readonly files?: DataFiles } = {}): Plugin {
  return {
    name: "path",
    requires: ["assets", "transform"],
    build(b) {
      b.component(PathFollow).event(PathEndReached).event(PathMarkerReached);
      providePaths(b, (assets) => createPaths(assets, options.files));
      // Where `update` has put each follower, by its place in the query. Only used within one step.
      const entities: EntityId[] = [];
      const distances: number[] = [];
      const offsets: number[] = [];
      b.phase("path", "postUpdate").system("path", "path.follow.animated", (app) => {
        const paths = app.get(Paths);
        const followers = app.world.query(PathFollow, Transform2D);
        const [f, t] = followers.cursors;
        return () => {
          for (let i = 0, n = followers.count(); i < n; i++) {
            const e = followers.seek(i);
            if (entities[i] !== e || distances[i] !== f.distance || offsets[i] !== f.offset) {
              if (paths.isRemoved(f.path)) continue;
              place(paths.curve(f.path), f, t);
            }
          }
        };
      });
      b.system("update", "path.follow", (app) => {
        const { world } = app;
        const paths = app.get(Paths);
        const followers = world.query(PathFollow, Transform2D);
        const [f, t] = followers.cursors;

        let follower: EntityId = NULL_ENTITY;
        const report: MotionReport = {
          end(atStart) {
            const ev = world.events.alloc(PathEndReached);
            ev.entity = follower;
            ev.atStart = atStart;
          },
          marker(name) {
            const ev = world.events.alloc(PathMarkerReached);
            ev.entity = follower;
            ev.name = name;
          },
        };

        return (_world, dt) => {
          const count = followers.count();
          entities.length = distances.length = offsets.length = count;
          if (count === 0) return;
          // Followers of one path often come one after the other.
          let path = -1;
          let curve: Curve2d | undefined;
          let places: readonly PathPlace[] | undefined;
          for (let i = 0; i < count; i++) {
            follower = followers.seek(i);
            if (f.path !== path) {
              ({ path } = f);
              if (paths.isRemoved(path)) {
                curve = undefined;
                places = undefined;
              } else {
                curve = paths.curve(path);
                places = paths.places(path);
              }
            }
            if (curve === undefined || places === undefined) {
              entities[i] = follower;
              distances[i] = f.distance;
              offsets[i] = f.offset;
              continue;
            }
            f.crossedGap = moveFollower(curve, places, f, dt, report);
            f.sampleLength = curve.length;
            f.sampleStep = app.stepIndex;
            place(curve, f, t);
            entities[i] = follower;
            distances[i] = f.distance;
            offsets[i] = f.offset;
          }
        };
      });
    },
  };
}

export interface FollowOptions {
  /** Distance per second. */
  readonly speed: number;
  readonly distance?: number;
  readonly loop?: typeof PATH_ONCE | typeof PATH_LOOP | typeof PATH_PING_PONG;
  readonly rotate?: boolean;
  readonly offset?: number;
  readonly easeDistance?: number;
}

/** Puts an entity that has a `Transform2D` on a path and starts moving it. */
export function followPath(app: App, e: EntityId, path: number, options: FollowOptions): void {
  const { speed, distance = 0, loop = PATH_ONCE, rotate = true, offset = 0 } = options;
  const { easeDistance = 0 } = options;
  for (const [name, value] of Object.entries({ speed, distance, offset, easeDistance })) {
    if (!Number.isFinite(value)) {
      throw new Error(`[path] entity ${e}: ${name} must be a finite number, got ${value}`);
    }
  }
  if (!app.world.has(e, Transform2D)) throw new Error(`[path] entity ${e} has no Transform2D`);
  const curve = app.get(Paths).curve(path);
  app.world.add(e, PathFollow, {
    path,
    distance,
    speed,
    loop,
    rotate,
    offset,
    easeDistance,
  });
  app.world.mutate(e, Transform2D, (t) =>
    place(curve, { distance, backwards: false, rotate, offset }, t),
  );
}
