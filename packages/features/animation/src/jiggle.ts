import {
  bool,
  defineComponent,
  entitySlot,
  f64,
  isNullEntity,
  type EntityId,
  type World,
} from "@takten/ecs";
import { angleDelta, detAtan2, detHypot, mat2d, v2, type Mat2d } from "@takten/math";
import { ChildOf, Transform2D, parentSeenBy } from "@takten/transform";
import { springStep } from "@takten/tween";

import { PhysicalBone2D } from "./physicalBone";
import { Bone2D } from "./skeleton";

/**
 * The end of this bone hangs on a spring: it lags behind when the bone moves and swings until it is still. For hair,
 * tails, ears and ribbons; put it on every bone of the strand. Runs after the clips and inverse kinematics.
 */
export const JiggleBone2D = defineComponent(
  "JiggleBone2D",
  {
    /** Swings per second; higher is stiffer. 0 pulls at nothing. */
    frequency: f64(3),
    /** 0 swings for ever, 1 comes to rest without swinging past. */
    damping: f64(0.3),
    /** World units per second squared. */
    gravityX: f64(0),
    gravityY: f64(0),
    /** 0 keeps the animated pose. */
    weight: f64(1),
    /** Everything from here on is written by the engine: where the end of the bone is in the world, and its velocity. */
    running: bool(false),
    x: f64(0),
    y: f64(0),
    vx: f64(0),
    vy: f64(0),
    /** Rotation before and after the last step, to tell whether something else has set it since. */
    posed: f64(0),
    written: f64(0),
  },
  { storage: "sparse", capacity: 512 },
);

/**
 * Advances every jiggle bone by one step. A bone needs the matrices above it, which other jiggle bones may still
 * change: those go first, whatever order the bones are in. Every matrix is computed once and kept for the step.
 */
export function createJiggle(world: World): (dt: number) => void {
  const q = world.query(JiggleBone2D);
  const [j] = q.cursors;
  const length = world.field(Bone2D, "length");
  const [x, y] = [world.field(Transform2D, "x"), world.field(Transform2D, "y")];
  const rotation = world.field(Transform2D, "rotation");
  const [scaleX, scaleY] = [world.field(Transform2D, "scaleX"), world.field(Transform2D, "scaleY")];
  const physical = world.field(PhysicalBone2D, "active");
  /** By slot: one more than the place of a jiggle bone in the query until it has been advanced, then 0. */
  const waiting = new Uint32Array(world.maxEntities + 1);
  /** By slot: the world matrix in this step. */
  const matrices: Mat2d[] = [];
  const known = new Uint8Array(world.maxEntities + 1);
  const seen = mat2d.identity();
  const inverse = mat2d.identity();
  const goal = v2.vec2();
  const tip = v2.vec2();
  const state = { value: 0, velocity: 0 };
  let dt = 0;

  /** The world matrix of what `e` is below, with its jiggle; undefined if nothing above has a transform. */
  const above = (e: EntityId): Readonly<Mat2d> | undefined => {
    const parent = world.getTarget(e, ChildOf);
    if (isNullEntity(parent) || !x.has(parent)) return undefined;
    return parentSeenBy(world, e, matrixOf(parent), withinOf, seen);
  };

  const withinOf = (e: EntityId) => (isNullEntity(e) || !x.has(e) ? null : matrixOf(e));

  const place = (e: EntityId, parent: Readonly<Mat2d> | undefined, angle: number): Mat2d => {
    const slot = entitySlot(e);
    const out = (matrices[slot] ??= mat2d.identity());
    mat2d.fromTRS(out, x.get(e), y.get(e), angle, scaleX.get(e), scaleY.get(e));
    if (parent) mat2d.multiply(out, parent, out);
    return out;
  };

  const matrixOf = (e: EntityId): Mat2d => {
    const slot = entitySlot(e);
    if (known[slot] === 1) return matrices[slot] as Mat2d;
    if (waiting[slot] !== 0) advance(e);
    const matrix = place(e, above(e), rotation.get(e));
    known[slot] = 1;
    return matrix;
  };

  const advance = (bone: EntityId): void => {
    const slot = entitySlot(bone);
    const at = (waiting[slot] as number) - 1;
    waiting[slot] = 0;
    const parent = above(bone);
    q.seek(at);
    if (physical.has(bone) && physical.get(bone)) {
      j.running = false;
      return;
    }
    const now = rotation.get(bone);
    // A bone that no clip animates still has the rotation written here in the last step.
    const posed = j.running && now === j.written ? j.posed : now;
    const matrix = place(bone, parent, posed);
    mat2d.transformPoint(goal, matrix, length.get(bone), 0);
    const reach = detHypot(goal.x - matrix.tx, goal.y - matrix.ty);
    if (!j.running) {
      j.running = true;
      j.x = goal.x;
      j.y = goal.y;
      j.vx = 0;
      j.vy = 0;
    }
    const omega = 2 * Math.PI * j.frequency;
    const swing = (value: number, velocity: number, goal: number, gravity: number) => {
      state.value = value;
      // Without a spring there is no place where gravity and spring balance: it just falls.
      state.velocity = omega === 0 ? velocity + gravity * dt : velocity;
      springStep(state, omega === 0 ? goal : goal + gravity / (omega * omega), j, dt);
    };
    swing(j.x, j.vx, goal.x, j.gravityX);
    j.x = state.value;
    j.vx = state.velocity;
    swing(j.y, j.vy, goal.y, j.gravityY);
    j.y = state.value;
    j.vy = state.velocity;
    // Never further away than the bone is long, or it would turn round after a teleport.
    const away = detHypot(goal.x - j.x, goal.y - j.y);
    if (away > reach) {
      const k = reach / away;
      j.x = goal.x + (j.x - goal.x) * k;
      j.y = goal.y + (j.y - goal.y) * k;
      j.vx = 0;
      j.vy = 0;
    }
    v2.set(tip, j.x, j.y);
    if (parent) {
      if (mat2d.isFlat(parent)) {
        // There is no angle to turn to.
        rotation.set(bone, posed);
        return;
      }
      mat2d.transformPoint(tip, mat2d.invert(inverse, parent), j.x, j.y);
    }
    const dx = tip.x - x.get(bone);
    const dy = tip.y - y.get(bone);
    let turned = posed;
    if (dx !== 0 || dy !== 0) {
      const pointing = scaleX.get(bone) < 0 ? posed + Math.PI : posed;
      turned += angleDelta(pointing, detAtan2(dy, dx)) * j.weight;
    }
    rotation.set(bone, turned);
    j.posed = posed;
    j.written = turned;
  };

  return (seconds) => {
    dt = seconds;
    known.fill(0);
    const count = q.count();
    for (let i = 0; i < count; i++) {
      const bone = q.seek(i);
      if (!length.has(bone) || length.get(bone) <= 0) {
        throw new Error(`[animation] JiggleBone2D on ${bone} needs a Bone2D with a length`);
      }
      waiting[entitySlot(bone)] = i + 1;
    }
    for (let i = 0; i < count; i++) {
      const bone = q.seek(i);
      if (waiting[entitySlot(bone)] !== 0) advance(bone);
    }
  };
}
