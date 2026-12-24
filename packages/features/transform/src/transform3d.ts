import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { isNullEntity, NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Affine3D, type Pose3D } from "@takten/math";

import { checkPlanar, ChildOf, Transform2D, writeTransformField } from "./components";
import { GlobalTransform3D, PrevTransform3D, Transform3D } from "./components3d";

interface SpatialWorld {
  readonly app: App;
  readonly planar: boolean;
  readonly presentation: boolean;
  readonly samples: Map<EntityId, Affine3D>;
  readonly bases: Map<EntityId, Affine3D>;
  readonly discontinuities: Map<EntityId, number>;
  revision: number;
  epoch: number | undefined;
  restored: number;
  alpha: number;
}

// Display state belongs to the World and must never change the restored Arena.
const worlds = new WeakMap<World, SpatialWorld>();

function register(app: App, world: World, presentation: boolean): SpatialWorld {
  const existing = worlds.get(world);
  if (existing) return existing;
  const definitions = world === app.world ? app.components : app.presentationComponents;
  const state: SpatialWorld = {
    app,
    presentation,
    planar: definitions.has(Transform2D.name),
    samples: new Map<EntityId, Affine3D>(),
    bases: new Map(),
    discontinuities: new Map(),
    revision: 0,
    epoch: app.timelineEpoch,
    restored: world.restoreCount,
    alpha: 1,
  };
  worlds.set(world, state);
  if (!presentation) {
    app.onExecutionPhaseChange((phase) => {
      if (phase !== "playing") state.epoch = undefined;
    });
  }
  if (state.planar) checkPlanar.set(world, (entity) => assertPlanar(world, entity));
  world.onRemove(Transform3D, (w, entity) => {
    state.samples.clear();
    state.discontinuities.delete(entity);
    state.bases.delete(entity);
    w.remove(entity, GlobalTransform3D);
    w.remove(entity, PrevTransform3D);
  });
  return state;
}

function invalid(entity: EntityId, reason: string): never {
  throw new Error(`[transform3D] entity ${entity}: ${reason}`);
}

function checkSpatial(world: World, entity: EntityId): void {
  const state = worlds.get(world);
  const planar = state
    ? state.planar && world.has(entity, Transform2D)
    : world.inspect(entity)?.components.Transform2D;
  if (planar) invalid(entity, "Transform2D cannot share a Transform3D chain");
}

function assertPlanar(world: World, entity: EntityId): void {
  const check = (at: EntityId) => {
    if (world.has(at, Transform3D))
      invalid(entity, `Transform2D conflicts with Transform3D on ${at}`);
  };
  for (
    let at = world.getTarget(entity, ChildOf);
    !isNullEntity(at);
    at = world.getTarget(at, ChildOf)
  )
    check(at);
  const pending = [entity];
  while (pending.length) {
    const at = pending.pop()!;
    check(at);
    world.eachSource(at, ChildOf, (child) => pending.push(child));
  }
}

function spatialParent(world: World, at: EntityId): EntityId {
  while (!isNullEntity(at) && !world.has(at, Transform3D)) {
    checkSpatial(world, at);
    at = world.getTarget(at, ChildOf);
  }
  return at;
}

function checkedPose(entity: EntityId, pose: Pose3D): Pose3D {
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.z) ||
    !Number.isFinite(pose.scaleX) ||
    !Number.isFinite(pose.scaleY) ||
    !Number.isFinite(pose.scaleZ)
  ) {
    invalid(entity, "non-finite Transform3D position or scale");
  }
  const { qx, qy, qz, qw } = pose;
  const norm = qx * qx + qy * qy + qz * qz + qw * qw;
  if (norm === 0 || !Number.isFinite(norm)) invalid(entity, "invalid Transform3D quaternion");
  return Math.abs(norm - 1) > 1e-14 ? affine3D.normalizeRotation(pose) : pose;
}

/** Walk through organizational parents and compose from the root down. */
function compose(
  world: World,
  entity: EntityId,
  alpha = 1,
  samples?: Map<EntityId, Affine3D>,
): Affine3D {
  const chain: EntityId[] = [];
  let parent: Affine3D | undefined;
  for (let at = entity; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    parent = samples?.get(at);
    if (parent) break;
    checkSpatial(world, at);
    if (world.has(at, Transform3D)) chain.push(at);
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const at = chain[i]!;
    const pose = checkedPose(at, world.get(at, Transform3D));
    if (alpha !== 1) {
      const previous = world.get(at, PrevTransform3D);
      affine3D.interpolate(pose, previous, pose, alpha);
    }
    const basis = worlds.get(world)?.bases.get(at);
    const matrix = basis ? { ...basis } : affine3D.fromTRS(affine3D.identity(), pose);
    if (parent) affine3D.multiply(matrix, parent, matrix);
    samples?.set(at, matrix);
    parent = matrix;
  }
  return parent ?? affine3D.identity();
}

/** Compose this step's local poses, including edits made before the last-phase propagation. */
export function currentTransform3D(world: World, entity: EntityId): Affine3D {
  if (!world.has(entity, Transform3D)) invalid(entity, "missing Transform3D");
  return compose(world, entity);
}

/**
 * Presentation history token for this branch. Changes on explicit snaps and reparenting,
 * even if several fixed steps run between displays. Pair with World.restoreCount on rewind.
 */
export function transform3DRevision(world: World, entity: EntityId): number {
  const state = worlds.get(world);
  if (!state) return 0;
  if (!state.discontinuities.has(entity)) state.discontinuities.set(entity, ++state.revision);
  return state.discontinuities.get(entity)!;
}

/** Sample local poses, then compose. A seek displays the restored step until the next fixed step. */
export function sampleTransform3D(world: World, entity: EntityId, alpha: number): Affine3D {
  if (!world.has(entity, Transform3D)) invalid(entity, "missing Transform3D");
  const state = worlds.get(world);
  // A branch can acquire its ChildOf edges after creation and before its first fixed step.
  if (!state?.presentation && world.getField(entity, PrevTransform3D, "snap")) {
    return compose(world, entity);
  }
  if (
    state &&
    (state.presentation ||
      state.app.executionPhase !== "playing" ||
      state.epoch !== state.app.timelineEpoch ||
      state.restored !== world.restoreCount)
  )
    return world.get(entity, GlobalTransform3D);
  if (alpha === 1) return world.get(entity, GlobalTransform3D);
  if (state && state.alpha !== alpha) {
    state.alpha = alpha;
    state.samples.clear();
  }
  return { ...compose(world, entity, alpha, state?.samples) };
}

interface Update {
  entity: EntityId;
  pose: Pose3D;
  global: Affine3D;
}

/** Build a complete plan first. An invalid descendant must not leave a partially moved branch. */
function planSubtree(world: World, root: EntityId, parent: Affine3D, local?: Pose3D): Update[] {
  const pending = [{ entity: root, global: parent }];
  const updates: Update[] = [];
  while (pending.length) {
    const { entity, global: above } = pending.pop()!;
    checkSpatial(world, entity);
    let global = above;
    const pose =
      entity === root && local
        ? local
        : world.has(entity, Transform3D)
          ? world.get(entity, Transform3D)
          : undefined;
    if (pose) {
      global = affine3D.fromTRS(affine3D.identity(), checkedPose(entity, pose));
      affine3D.multiply(global, above, global);
      if (!Object.values(global).every(Number.isFinite)) invalid(entity, "non-finite world matrix");
      updates.push({ entity, pose, global });
    }
    world.eachSource(entity, ChildOf, (child) => pending.push({ entity: child, global }));
  }
  return updates;
}

function publish(world: World, updates: Update[]): void {
  const state = worlds.get(world);
  state?.samples.clear();
  for (const { entity, pose, global } of updates) {
    if (state?.discontinuities.has(entity)) state.discontinuities.set(entity, ++state.revision);
    world.add(entity, Transform3D, pose);
    world.add(entity, GlobalTransform3D, global);
    const parent = spatialParent(world, world.getTarget(entity, ChildOf));
    world.add(entity, PrevTransform3D, { ...pose, parent, snap: true });
  }
}

function identityPose(): Pose3D {
  return {
    x: 0,
    y: 0,
    z: 0,
    qx: 0,
    qy: 0,
    qz: 0,
    qw: 1,
    scaleX: 1,
    scaleY: 1,
    scaleZ: 1,
  };
}

/** Attach a local pose and seed the complete branch at its current world position. */
export function addTransform3D(world: World, entity: EntityId, init: Partial<Pose3D> = {}): void {
  const pose = world.has(entity, Transform3D) ? world.get(entity, Transform3D) : identityPose();
  prepareTransform3D(world, entity, { ...pose, ...init })();
}

/** After a teleport or authored edit, snap this entity and all descendants. */
export function refreshTransform3D(world: World, entity: EntityId): void {
  prepareTransform3D(world, entity)();
}

/** Validate a subtree before publishing a group of pose changes in the same synchronous pass. */
export function prepareTransform3D(world: World, entity: EntityId, local?: Pose3D): () => void {
  const parent = compose(world, world.getTarget(entity, ChildOf));
  const updates = planSubtree(world, entity, parent, local);
  return () => publish(world, updates);
}

/** Pass NULL_ENTITY for a root. Keep the owning World with IDs that cross a World boundary. */
export function reparent3D(
  world: World,
  entity: EntityId,
  parent: EntityId | { readonly world: World; readonly entity: EntityId },
  keepGlobal: boolean,
): void {
  if (typeof parent !== "number" && parent.world !== world)
    invalid(entity, "parent belongs to another World");
  const target = typeof parent === "number" ? parent : parent.entity;
  if (!world.isAlive(entity)) invalid(entity, "not alive in this World");
  if (!isNullEntity(target) && !world.isAlive(target))
    invalid(entity, `parent ${target} not alive in this World`);
  for (let at = target; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    if (at === entity) invalid(entity, `ChildOf cycle through ${target}`);
  }
  const above = compose(world, target);
  let local: Pose3D | undefined;
  if (keepGlobal) {
    if (!world.has(entity, Transform3D)) invalid(entity, "keepGlobal requires Transform3D");
    const old = compose(world, entity);
    try {
      const inverse = affine3D.invert(affine3D.identity(), above);
      local = affine3D.decompose(affine3D.multiply(inverse, inverse, old));
    } catch (error) {
      invalid(entity, `cannot preserve world pose under ${target}: ${String(error)}`);
    }
  }
  const plan = planSubtree(world, entity, above, local);
  if (isNullEntity(target)) world.unrelate(entity, ChildOf);
  else world.relate(entity, ChildOf, target);
  publish(world, plan);
}

/** A presentation root consumes the full affine basis of its source, including shear. */
export function setPresentationBasis3D(world: World, entity: EntityId, basis: Affine3D) {
  const state = worlds.get(world);
  if (!state?.presentation) invalid(entity, "a display basis requires presentation storage");
  state.bases.set(entity, basis);
}

function propagation(world: World, presentation: boolean) {
  const bases = presentation ? worlds.get(world)?.bases : undefined;
  const all = world.query(Transform3D);
  const changed = new Set<EntityId>();
  const stack: EntityId[] = [];
  const parents: EntityId[] = [];
  const current = world.columns(Transform3D);
  const previous = world.columns(PrevTransform3D);
  const global = world.columns(GlobalTransform3D);
  const fields = Object.keys(current) as (keyof Pose3D)[];
  const entries = Object.keys(global) as (keyof Affine3D)[];
  const pose = identityPose();
  const local = affine3D.identity();
  const above = affine3D.identity();

  const propagate = (entity: EntityId, parent: EntityId) => {
    const slot = world.slotOf(entity);
    for (const key of fields) pose[key] = current[key][slot]!;
    checkedPose(entity, pose);
    writeTransformField(world, current.qx, slot, pose.qx);
    writeTransformField(world, current.qy, slot, pose.qy);
    writeTransformField(world, current.qz, slot, pose.qz);
    writeTransformField(world, current.qw, slot, pose.qw);
    const basis = bases?.get(entity);
    if (basis) Object.assign(local, basis);
    else affine3D.fromTRS(local, pose);
    const reparented = previous.parent[slot] !== parent;
    if (reparented || changed.has(parent)) {
      changed.add(entity);
      const state = worlds.get(world);
      if (state?.discontinuities.has(entity)) state.discontinuities.set(entity, ++state.revision);
    }
    let snap = presentation || reparented || previous.snap[slot] === 1;
    if (!isNullEntity(parent)) {
      const parentSlot = world.slotOf(parent);
      for (const key of entries) above[key] = global[key][parentSlot]!;
      affine3D.multiply(local, above, local);
      snap ||= previous.snap[parentSlot] === 1;
    }
    if (!world.has(entity, GlobalTransform3D)) world.add(entity, GlobalTransform3D);
    for (const key of entries) {
      if (!Number.isFinite(local[key])) invalid(entity, `non-finite GlobalTransform3D.${key}`);
      writeTransformField(world, global[key], slot, local[key]);
    }
    if (!world.has(entity, PrevTransform3D)) {
      world.add(entity, PrevTransform3D);
      snap = true;
    }
    if (snap) {
      for (const key of fields) writeTransformField(world, previous[key], slot, pose[key]);
      writeTransformField(world, previous.parent, slot, parent);
      writeTransformField(world, previous.snap, slot, 1);
    }
  };

  return () => {
    changed.clear();
    all.each((entity) => {
      if (!isNullEntity(spatialParent(world, world.getTarget(entity, ChildOf)))) return;
      stack.push(entity);
      parents.push(NULL_ENTITY);
      while (stack.length) {
        const at = stack.pop()!;
        let parent = parents.pop()!;
        checkSpatial(world, at);
        if (world.has(at, Transform3D)) {
          propagate(at, parent);
          parent = at;
        }
        world.eachSource(at, ChildOf, (child) => {
          stack.push(child);
          parents.push(parent);
        });
      }
    });
  };
}

const spatialComponents = [Transform3D, GlobalTransform3D, PrevTransform3D] as const;

function visuals(app: App) {
  if (!app.hasPresentation) {
    if (app.plugins.includes(simulation.name)) return () => {};
    if (!app.isEditorPreview) {
      throw new Error(
        "[transform3D] presentation storage requires presentationEntities or an editor preview",
      );
    }
  }
  const world = app.hasPresentation ? app.presentation : app.world;
  register(app, world, true);
  const propagate = propagation(world, true);
  return () => {
    world.flush();
    propagate();
  };
}

const views: Plugin = {
  name: "transform3D",
  build(b) {
    b.relation(ChildOf);
    b.presentationComponent(...spatialComponents);
    b.presentationFrame("transform3D.presentation.views", visuals, FRAME_ORDER.views - 1);
    b.presentationFrame("transform3D.presentation.draw", visuals, FRAME_ORDER.draw - 1);
  },
};

const simulation: Plugin = {
  name: "transform3D.simulation",
  includes: [views],
  build(b) {
    b.component(...spatialComponents);
    b.system("first", "transform3D.savePrevious", (app) => {
      const world = app.world;
      const state = register(app, world, false);
      const query = world.query(Transform3D, PrevTransform3D);
      const from = world.readColumns(Transform3D);
      const to = world.columns(PrevTransform3D);
      const fields = Object.keys(from) as (keyof Pose3D)[];
      return () => {
        state.samples.clear();
        state.epoch = app.executionPhase === "playing" ? app.timelineEpoch : undefined;
        state.restored = world.restoreCount;
        const slots = query.slots();
        for (const key of fields) {
          const source = from[key],
            dest = to[key];
          for (const slot of slots) writeTransformField(world, dest, slot, source[slot]!);
        }
        for (const slot of slots) writeTransformField(world, to.snap, slot, 0);
      };
    });
    b.system("last", "transform3D.propagate", (app) => propagation(app.world, false));
  },
};

/** Shared by simulation and graphics. Presentation adds no components to the simulation World. */
export function transform3D({
  storage = "simulation",
}: { storage?: "simulation" | "presentation" } = {}): Plugin {
  return storage === "simulation" ? simulation : views;
}
