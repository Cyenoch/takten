import {
  bool,
  defineComponent,
  eid,
  f64,
  isNullEntity,
  u8,
  type EntityId,
  type World,
} from "@takten/ecs";
import { angleDelta, detAtan2, detCos, detHypot, detSin, mat2d, v2, wrapAngle } from "@takten/math";
import {
  ChildOf,
  Inherit2D,
  Transform2D,
  parentSeenBy,
  worldMatrixNow,
  worldPositionNow,
} from "@takten/transform";

import { directionOf, solveCcd, solveFabrik, solveTwoBone, type ChainPoints } from "./ikSolvers";
import { isPhysical } from "./physicalBone";
import { Bone2D } from "./skeleton";

export const IK_SOLVERS = { twoBone: 0, fabrik: 1, ccd: 2, twoBoneSequential: 3 } as const;

/**
 * Put on the last bone of a chain: turns the chain so that the end of this bone reaches `target`, after the clips of
 * the step have posed it. A chain of one bone looks at its target.
 */
export const IkChain2D = defineComponent(
  "IkChain2D",
  {
    /** Entity with a `Transform2D`; nothing happens while there is none. */
    target: eid(),
    /** Bones in the chain, counted from this one upwards. */
    bones: u8(2),
    /** `twoBoneSequential` aims from the weighted elbow. Only `ccd` respects bone limits. */
    solver: u8(IK_SOLVERS.twoBone),
    /** Two-bone solvers: bend to the other side. */
    flip: bool(false),
    /** 0 keeps the animated pose, 1 reaches the target. */
    weight: f64(1),
    /** Most rounds of `fabrik` and `ccd` per step. */
    iterations: u8(16),
    /** Chains that others build on have a lower number, e.g. the spine before the arms. */
    order: u8(0),
  },
  { storage: "sparse", capacity: 512 },
);

interface Joint {
  readonly bone: EntityId;
  readonly rotation: number;
  /** -1 where a mirrored scale above makes positive rotation turn the other way. */
  readonly sense: number;
  /** The joint whose turn turns this one; -1 if none of the chain does. */
  readonly follows: number;
}

/** The joint of the chain that turns bone `i` along with it. */
function followedBy(world: World, chain: readonly EntityId[], i: number): number {
  const bone = chain[i] as EntityId;
  if (i === 0 || !world.has(bone, Inherit2D)) return i - 1;
  const { position, rotation, within } = world.get(bone, Inherit2D);
  if (!position) {
    throw new Error(
      `[animation] bone ${bone}: inverse kinematics cannot move it, it keeps its place`,
    );
  }
  return rotation ? i - 1 : chain.indexOf(within);
}

function chainOf(world: World, tip: EntityId, count: number): EntityId[] {
  const chain: EntityId[] = [];
  let bone = tip;
  for (let i = 0; i < count; i++) {
    if (isNullEntity(bone) || !world.has(bone, Bone2D)) {
      throw new Error(`[animation] IkChain2D on ${tip}: there are only ${i} of ${count} bones`);
    }
    chain.unshift(bone);
    bone = world.getTarget(bone, ChildOf);
  }
  return chain;
}

export function solveChain(world: World, tip: EntityId): void {
  const ik = world.get(tip, IkChain2D);
  if (!world.has(ik.target, Transform2D) || ik.weight === 0) return;
  const sequential = ik.solver === IK_SOLVERS.twoBoneSequential;
  const twoBone = ik.solver === IK_SOLVERS.twoBone || sequential;
  if (ik.bones === 0 || (twoBone && ik.bones !== 2)) {
    throw new Error(`[animation] IkChain2D on ${tip}: its solver cannot use ${ik.bones} bones`);
  }
  const chain = chainOf(world, tip, ik.bones);
  if (chain.some((bone) => isPhysical(world, bone))) return;

  // Solved in the space the first bone moves in, so whatever is above may be moved, turned, scaled or mirrored.
  const target = worldPositionNow(world, ik.target, v2.vec2());
  const first = chain[0] as EntityId;
  const base = world.getTarget(first, ChildOf);
  const toSpace = mat2d.identity();
  if (!isNullEntity(base) && world.has(base, Transform2D)) {
    const parent = worldMatrixNow(world, base, mat2d.identity());
    const placeOf = (within: EntityId) =>
      world.has(within, Transform2D) ? worldMatrixNow(world, within, mat2d.identity()) : null;
    const space = parentSeenBy(world, first, parent, placeOf, mat2d.identity());
    if (mat2d.isFlat(space)) return;
    mat2d.invert(toSpace, space);
    mat2d.transformPoint(target, toSpace, target.x, target.y);
  }
  const inSpace = (within: EntityId) => {
    if (!world.has(within, Transform2D)) return toSpace;
    const matrix = worldMatrixNow(world, within, mat2d.identity());
    return mat2d.multiply(matrix, toSpace, matrix);
  };

  const points: ChainPoints = [];
  const at = mat2d.identity();
  const seen = mat2d.identity();
  const joints = chain.map((bone, i): Joint => {
    const t = world.get(bone, Transform2D);
    const parent = i === 0 ? at : parentSeenBy(world, bone, at, inSpace, seen);
    const sense = parent.a * parent.d - parent.b * parent.c < 0 ? -1 : 1;
    const local = mat2d.fromTRS(mat2d.identity(), t.x, t.y, t.rotation, t.scaleX, t.scaleY);
    mat2d.multiply(at, parent, local);
    points.push(v2.vec2(at.tx, at.ty));
    return { bone, rotation: t.rotation, sense, follows: followedBy(world, chain, i) };
  });
  const length = world.getField(tip, Bone2D, "length");
  // A single joint only aims. Its local X axis gives the direction even at zero length.
  const reach = length === 0 && ik.bones === 1 ? 1 : length;
  points.push(mat2d.transformPoint(v2.vec2(), at, reach, 0));

  /** Turn of every bone relative to the one above it. */
  const turns = joints.map(() => 0);
  if (ik.solver === IK_SOLVERS.ccd) {
    if (joints.some(({ follows }, i) => follows !== i - 1)) {
      throw new Error(
        `[animation] IkChain2D on ${tip}: ccd needs bones that inherit the rotation of the one above`,
      );
    }
    const limits = chain.map((bone) => world.get(bone, Bone2D));
    solveCcd(points, target, ik.iterations, (i, turn) => {
      const { rotation, sense } = joints[i] as Joint;
      const { minAngle, maxAngle, restRotation } = limits[i] as (typeof limits)[number];
      const before = turns[i] as number;
      if (minAngle <= -Math.PI && maxAngle >= Math.PI) {
        turns[i] = before + turn * sense;
        return turn;
      }
      const start = wrapAngle(rotation - restRotation);
      const after = v2.clamp(start + before + turn * sense, minAngle, maxAngle) - start;
      turns[i] = after;
      return (after - before) * sense;
    });
  } else {
    const directions = joints.map((_, i) => directionOf(points, i));
    if (twoBone) solveTwoBone(points, target, ik.flip);
    else solveFabrik(points, target, ik.iterations);
    const turned = directions.map((from, i) => angleDelta(from, directionOf(points, i)));
    if (sequential) {
      const start = points[0]!,
        elbow = points[1]!;
      const upperLength = detHypot(elbow.x - start.x, elbow.y - start.y);
      // A fully folded chain has no preferred bend side.
      if (
        target.x === start.x &&
        target.y === start.y &&
        points[2]!.x === start.x &&
        points[2]!.y === start.y
      )
        turned[0] = -directions[0]!;
      if (turned[0] === -Math.PI) turned[0] = Math.PI;
      // The shoulder turns only partway. Aim at the actual target from that intermediate elbow.
      const direction = directions[0]! + turned[0]! * ik.weight;
      const x = start.x + upperLength * detCos(direction);
      const y = start.y + upperLength * detSin(direction);
      // Coincident endpoints have no bearing. Keep the actual reach and read the tip's axis.
      const heading = length === 0 ? detAtan2(at.b, at.a) : directions[1]!;
      turned[1] = detAtan2(target.y - y, target.x - x) - heading;
    }
    joints.forEach(({ sense, follows }, i) => {
      const turn = wrapAngle((turned[i] as number) - (turned[follows] ?? 0));
      turns[i] = (sequential && turn === -Math.PI ? Math.PI : turn) * sense;
    });
  }
  joints.forEach(({ bone, rotation }, i) => {
    world.setField(bone, Transform2D, "rotation", rotation + (turns[i] as number) * ik.weight);
  });
}
