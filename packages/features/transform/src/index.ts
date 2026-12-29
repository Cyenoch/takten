import { isNullEntity, Read, type EntityId, type World } from "@takten/ecs";
import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { decomposeTRS, mat2d, v2, type Mat2d, type Trs, type Vec2 } from "@takten/math";

import {
  checkPlanar,
  writeTransformField,
  ChildOf,
  CopyTransform,
  GlobalTransform2D,
  Inherit2D,
  PrevGlobalTransform2D,
  Transform2D,
} from "./components";
import { DrawnOffsets, DrawnTransformMode } from "./drawn";
import { parentSeenBy } from "./inherit";

export { ChildOf, CopyTransform, GlobalTransform2D, Inherit2D, PrevGlobalTransform2D, Transform2D };
export * from "./components3d";
export {
  addTransform3D,
  applyPreviewOffset3D,
  checkedPose3D,
  currentTransform3D,
  prepareTransform3D,
  propagatePresentation3D,
  refreshTransform3D,
  reparent3D,
  sampleTransform3D,
  setPresentationBasis3D,
  setPreviewOffsets3D,
  transform3DRevision,
  transformStats3D,
  tryLocalPose3D,
  type TransformStats3D,
  transform3D,
} from "./transform3d";
export { DrawnOffsets, DrawnTransforms, type DrawnOffset } from "./drawn";
export { inheritedMatrix, parentSeenBy, type Inheritance } from "./inherit";

/**
 * Adds a transform with its derived components. Use this (or a prefab that lists all three)
 * rather than adding `Transform2D` alone.
 */
export function addTransform(
  world: World,
  e: EntityId,
  init?: { x?: number; y?: number; rotation?: number; scaleX?: number; scaleY?: number },
): void {
  checkPlanar.get(world)?.(e);
  world.add(e, Transform2D, init);
  const m = mat2d.fromTRS(
    mat2d.identity(),
    init?.x ?? 0,
    init?.y ?? 0,
    init?.rotation ?? 0,
    init?.scaleX ?? 1,
    init?.scaleY ?? 1,
  );
  world.add(e, GlobalTransform2D, m);
  world.add(e, PrevGlobalTransform2D, m);
}

/**
 * World position from this step's local transforms, walking the `ChildOf` chain.
 * Use it in systems that run before `last`, where `GlobalTransform2D` still holds the previous step's value.
 */
export function worldPositionNow(world: World, e: EntityId, out: Vec2): Vec2 {
  const m = mat2d.identity();
  v2.set(out, 0, 0);
  for (let at = e; !isNullEntity(at) && world.has(at, Transform2D);) {
    if (world.has(at, Inherit2D)) {
      worldMatrixNow(world, at, m);
      return mat2d.transformPoint(out, m, out.x, out.y);
    }
    world.read(at, Transform2D, (t) => {
      if (at === e) v2.set(out, t.x, t.y);
      else {
        mat2d.fromTRS(m, t.x, t.y, t.rotation, t.scaleX, t.scaleY);
        mat2d.transformPoint(out, m, out.x, out.y);
      }
    });
    at = world.getTarget(at, ChildOf);
  }
  return out;
}

const worldMatrixOf = (world: World) => (e: EntityId) =>
  isNullEntity(e) || !world.has(e, Transform2D) ? null : worldMatrixNow(world, e, mat2d.identity());

/** World matrix from this step's local transforms; like `worldPositionNow`, for systems that run before `last`. */
export function worldMatrixNow(world: World, e: EntityId, out: Mat2d): Mat2d {
  const m = mat2d.identity();
  world.read(e, Transform2D, (t) => mat2d.fromTRS(out, t.x, t.y, t.rotation, t.scaleX, t.scaleY));
  let at = e;
  let p = world.getTarget(e, ChildOf);
  while (!isNullEntity(p) && world.has(p, Transform2D)) {
    if (world.has(at, Inherit2D)) {
      const parent = worldMatrixNow(world, p, mat2d.identity());
      return mat2d.multiply(out, parentSeenBy(world, at, parent, worldMatrixOf(world), m), out);
    }
    world.read(p, Transform2D, (t) => mat2d.fromTRS(m, t.x, t.y, t.rotation, t.scaleX, t.scaleY));
    mat2d.multiply(out, m, out);
    at = p;
    p = world.getTarget(p, ChildOf);
  }
  return out;
}

/** A rotated child of an unevenly scaled parent is skewed, which `Transform2D` cannot hold. */
const MAX_SHEAR = 1e-6;

function copyTransforms(world: World): () => void {
  const q = world.query(Read(CopyTransform));
  const [copy] = q.cursors;
  const copiersOf = new Map<EntityId, EntityId[]>();
  const state = new Map<EntityId, "running" | "done">();
  const m = mat2d.identity();
  const parentInverse = mat2d.identity();
  const trs: Trs = { x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shear: 0 };

  const write = (e: EntityId): void => {
    const { target, position, rotation, scale, global } = world.get(e, CopyTransform);
    if (global) {
      if (world.has(target, Inherit2D)) {
        throw new Error(
          `[transform] entity ${e}: CopyTransform cannot place ${target}, which has Inherit2D; use one of them`,
        );
      }
      worldMatrixNow(world, e, m);
      const parent = world.getTarget(target, ChildOf);
      if (!isNullEntity(parent) && world.has(parent, Transform2D)) {
        mat2d.multiply(
          m,
          mat2d.invert(parentInverse, worldMatrixNow(world, parent, parentInverse)),
          m,
        );
      }
      decomposeTRS(trs, m);
      if ((rotation || scale) && Math.abs(trs.shear) > MAX_SHEAR) {
        throw new Error(
          `[transform] entity ${e}: CopyTransform to ${target} would be skewed by an uneven scale above one of them; copy only the position or use even scales`,
        );
      }
    } else {
      world.read(e, Transform2D, (t) => {
        trs.x = t.x;
        trs.y = t.y;
        trs.rotation = t.rotation;
        trs.scaleX = t.scaleX;
        trs.scaleY = t.scaleY;
      });
    }
    world.mutate(target, Transform2D, (t) => {
      if (position) {
        t.x = trs.x;
        t.y = trs.y;
      }
      if (rotation) t.rotation = trs.rotation;
      if (scale) {
        t.scaleX = trs.scaleX;
        t.scaleY = trs.scaleY;
      }
    });
  };

  const run = (e: EntityId): void => {
    if (state.get(e) === "done") return;
    if (state.get(e) === "running") {
      throw new Error(`[transform] entity ${e}: CopyTransform moves itself through its target`);
    }
    state.set(e, "running");
    // Whatever moves this entity, or anything above it or above the target, has to be done first.
    for (const from of [e, world.getTarget(world.getField(e, CopyTransform, "target"), ChildOf)]) {
      for (let at = from; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
        for (const copier of copiersOf.get(at) ?? []) run(copier);
      }
    }
    write(e);
    state.set(e, "done");
  };

  return () => {
    const n = q.count();
    if (n === 0) return;
    copiersOf.clear();
    state.clear();
    for (let i = 0; i < n; i++) {
      const e = q.seek(i);
      if (!world.has(copy.target, Transform2D) || !world.has(e, Transform2D)) continue;
      const list = copiersOf.get(copy.target);
      if (list) list.push(e);
      else copiersOf.set(copy.target, [e]);
    }
    for (const list of copiersOf.values()) for (const e of list) run(e);
  };
}

/**
 * - `first`: copies every global into the previous-global (the interpolation start).
 * - `last`: applies `CopyTransform`, then recomputes globals, parents before children.
 * A child with no `Transform2D` parent is treated as a root.
 */
export const transformPlugin: Plugin = {
  name: "transform",
  build(b) {
    b.component(Transform2D, GlobalTransform2D, PrevGlobalTransform2D, CopyTransform, Inherit2D);
    b.relation(ChildOf)
      .resource(DrawnOffsets, DrawnTransformMode)
      .startup((app) => {
        app.world.getResource(DrawnTransformMode).bypassOffsets = () =>
          app.executionPhase !== "playing";
      });

    b.system("first", "transform.savePrevious", ({ world }) => {
      const q = world.query(GlobalTransform2D, PrevGlobalTransform2D);
      const gc = world.readColumns(GlobalTransform2D);
      const pc = world.columns(PrevGlobalTransform2D);
      const ga = gc.a;
      const gb = gc.b;
      const gcCol = gc.c;
      const gd = gc.d;
      const gtx = gc.tx;
      const gty = gc.ty;
      const pa = pc.a;
      const pb = pc.b;
      const pcCol = pc.c;
      const pd = pc.d;
      const ptx = pc.tx;
      const pty = pc.ty;
      const pvalid = pc.valid;
      return () => {
        const slots = q.slots();
        for (let i = 0, n = slots.length; i < n; i++) {
          const slot = slots[i]!;
          // Not propagated yet: its global may still be a local matrix.
          if (pvalid[slot] === 0) continue;
          writeTransformField(world, pa, slot, ga[slot]!);
          writeTransformField(world, pb, slot, gb[slot]!);
          writeTransformField(world, pcCol, slot, gcCol[slot]!);
          writeTransformField(world, pd, slot, gd[slot]!);
          writeTransformField(world, ptx, slot, gtx[slot]!);
          writeTransformField(world, pty, slot, gty[slot]!);
        }
      };
    });

    b.system("last", "transform.copy", (app) => copyTransforms(app.world));

    b.system("last", "transform.propagate", (app) => propagateTransforms(app.world));

    // Visuals are posed between steps, so theirs are done for every picture: before the cameras look, for cameras
    // that are visuals, and again before drawing, for what frame callbacks in between have posed. Their place is
    // what the game gave them: nothing is in between a step before and this one.
    const visuals = (app: App) => {
      if (!app.hasPresentation) return () => {};
      const world = app.presentation;
      const copy = copyTransforms(world);
      const propagate = propagateTransforms(world);
      const q = world.query(GlobalTransform2D, PrevGlobalTransform2D);
      const gc = world.readColumns(GlobalTransform2D);
      const pc = world.columns(PrevGlobalTransform2D);
      const ga = gc.a;
      const gb = gc.b;
      const gcCol = gc.c;
      const gd = gc.d;
      const gtx = gc.tx;
      const gty = gc.ty;
      const pa = pc.a;
      const pb = pc.b;
      const pcCol = pc.c;
      const pd = pc.d;
      const ptx = pc.tx;
      const pty = pc.ty;
      const pvalid = pc.valid;
      return () => {
        world.flush();
        copy();
        propagate();
        const slots = q.slots();
        for (let i = 0, n = slots.length; i < n; i++) {
          const slot = slots[i]!;
          writeTransformField(world, pa, slot, ga[slot]!);
          writeTransformField(world, pb, slot, gb[slot]!);
          writeTransformField(world, pcCol, slot, gcCol[slot]!);
          writeTransformField(world, pd, slot, gd[slot]!);
          writeTransformField(world, ptx, slot, gtx[slot]!);
          writeTransformField(world, pty, slot, gty[slot]!);
          writeTransformField(world, pvalid, slot, 1);
        }
      };
    };
    b.presentationFrame("transform.presentation.views", visuals, FRAME_ORDER.transforms);
    b.presentationFrame("transform.presentation.draw", visuals, FRAME_ORDER.draw - 1);
  },
};

/** Recomputes the globals of `world`, parents before children. */
function propagateTransforms(world: World): () => void {
  const all = world.query(Transform2D, GlobalTransform2D);
  const tc = world.readColumns(Transform2D);
  const gc = world.columns(GlobalTransform2D);
  const pc = world.columns(PrevGlobalTransform2D);
  const txCol = tc.x;
  const tyCol = tc.y;
  const trot = tc.rotation;
  const tsx = tc.scaleX;
  const tsy = tc.scaleY;
  const ga = gc.a;
  const gb = gc.b;
  const gcCol = gc.c;
  const gd = gc.d;
  const gtx = gc.tx;
  const gty = gc.ty;
  const pa = pc.a;
  const pb = pc.b;
  const pcCol = pc.c;
  const pd = pc.d;
  const ptx = pc.tx;
  const pty = pc.ty;
  const pvalid = pc.valid;

  const local = mat2d.identity();
  const parentM = mat2d.identity();
  const seen = mat2d.identity();
  const stack: EntityId[] = [];
  const globalOf = (e: EntityId) =>
    world.has(e, GlobalTransform2D) ? world.get(e, GlobalTransform2D) : null;
  const parentOf = (e: EntityId): EntityId | null => {
    const p = world.getTarget(e, ChildOf);
    if (isNullEntity(p)) return null;
    return world.has(p, GlobalTransform2D) ? p : null;
  };
  const computeOne = (e: EntityId, parent: EntityId | null) => {
    const slot = world.slotOf(e);
    mat2d.fromTRS(local, txCol[slot]!, tyCol[slot]!, trot[slot]!, tsx[slot]!, tsy[slot]!);
    if (parent !== null) {
      const pSlot = world.slotOf(parent);
      parentM.a = ga[pSlot]!;
      parentM.b = gb[pSlot]!;
      parentM.c = gcCol[pSlot]!;
      parentM.d = gd[pSlot]!;
      parentM.tx = gtx[pSlot]!;
      parentM.ty = gty[pSlot]!;
      const effectiveParent = world.has(e, Inherit2D)
        ? parentSeenBy(world, e, parentM, globalOf, seen)
        : parentM;
      mat2d.multiply(local, effectiveParent, local);
    }
    writeTransformField(world, ga, slot, local.a);
    writeTransformField(world, gb, slot, local.b);
    writeTransformField(world, gcCol, slot, local.c);
    writeTransformField(world, gd, slot, local.d);
    writeTransformField(world, gtx, slot, local.tx);
    writeTransformField(world, gty, slot, local.ty);
    if (pvalid[slot] === 0 && world.has(e, PrevGlobalTransform2D)) {
      writeTransformField(world, pa, slot, local.a);
      writeTransformField(world, pb, slot, local.b);
      writeTransformField(world, pcCol, slot, local.c);
      writeTransformField(world, pd, slot, local.d);
      writeTransformField(world, ptx, slot, local.tx);
      writeTransformField(world, pty, slot, local.ty);
      writeTransformField(world, pvalid, slot, 1);
    }
  };
  return () => {
    // Roots first, then walk each subtree depth-first so a parent is always computed before its children.
    all.each((e) => {
      if (parentOf(e) !== null) return;
      computeOne(e, null);
      stack.push(e);
      while (stack.length > 0) {
        const p = stack.pop() as EntityId;
        world.eachSource(p, ChildOf, (child) => {
          if (!world.has(child, Transform2D)) return;
          computeOne(child, p);
          stack.push(child);
        });
      }
    });
  };
}
