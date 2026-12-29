import { FRAME_ORDER, type App, type Plugin } from "@takten/core";
import { entitySlot, isNullEntity, NULL_ENTITY, type EntityId, type World } from "@takten/ecs";
import { affine3D, type Affine3D, type Pose3D, type Vec3 } from "@takten/math";

import { checkPlanar, ChildOf, Transform2D, writeTransformField } from "./components";
import { GlobalTransform3D, PrevTransform3D, StaticTransform3D, Transform3D } from "./components3d";

export interface TransformStats3D {
  tested: number;
  recomposed: number;
  inherited: number;
  reset: number;
  staticEdits: number;
}

/** Work at the most recent propagation boundary in this World. */
export function transformStats3D(world: World): Readonly<TransformStats3D> {
  const state = worlds.get(world);
  if (!state) throw new Error("[transform3D] World has no spatial transforms");
  return { ...state.stats };
}

interface SpatialWorld {
  readonly stats: TransformStats3D;
  readonly moving: Uint8Array;
  readonly invalidated: Uint8Array;
  propagate?: () => void;
  readonly app: App;
  readonly planar: boolean;
  readonly presentation: boolean;
  readonly samples: Map<EntityId, Affine3D>;
  readonly scratch: ReturnType<typeof transformScratch>;
  readonly bases: Map<EntityId, Affine3D>;
  readonly discontinuities: Map<EntityId, number>;
  revision: number;
  epoch: number | undefined;
  restored: number;
  alpha: number;
}

// Display state belongs to the World and must never change the restored Arena.
const worlds = new WeakMap<World, SpatialWorld>();
// Presentation-only projects can have a merged edit World without a simulation transform pass.
const previews = new WeakMap<
  World,
  { offsets: ReadonlyMap<EntityId, Readonly<Vec3>>; restored: number }
>();

function register(app: App, world: World, presentation: boolean): SpatialWorld {
  const existing = worlds.get(world);
  if (existing) return existing;
  const definitions = world === app.world ? app.components : app.presentationComponents;
  const state: SpatialWorld = {
    app,
    presentation,
    stats: { tested: 0, recomposed: 0, inherited: 0, reset: 0, staticEdits: 0 },
    moving: new Uint8Array(world.maxEntities + 1),
    invalidated: new Uint8Array(world.maxEntities + 1),
    planar: definitions.has(Transform2D.name),
    samples: new Map<EntityId, Affine3D>(),
    scratch: transformScratch(world),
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
    state.invalidated[entitySlot(entity)] = 1;
    w.remove(entity, GlobalTransform3D);
    w.remove(entity, PrevTransform3D);
  });
  return state;
}

function invalid(entity: EntityId | string, reason: string): never {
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

/** Normalize in place or return the reason the local pose cannot be used. */
function normalizePose(pose: Pose3D): string | undefined {
  if (
    !Number.isFinite(pose.x) ||
    !Number.isFinite(pose.y) ||
    !Number.isFinite(pose.z) ||
    !Number.isFinite(pose.scaleX) ||
    !Number.isFinite(pose.scaleY) ||
    !Number.isFinite(pose.scaleZ)
  ) {
    return "non-finite Transform3D position or scale";
  }
  const { qx, qy, qz, qw } = pose;
  const norm = qx * qx + qy * qy + qz * qz + qw * qw;
  if (norm === 0 || !Number.isFinite(norm)) return "invalid Transform3D quaternion";
  if (Math.abs(norm - 1) > 1e-14) affine3D.normalizeRotation(pose);
  return undefined;
}

/** @internal Normalize a scratch pose exactly as the World does, including authored scene queries. */
export function checkedPose3D(entity: EntityId | string, pose: Pose3D): Pose3D {
  const error = normalizePose(pose);
  if (error) invalid(entity, error);
  return pose;
}

/** @internal Resolve local defaults for cross-component checks. The resolver owns pose errors. */
export function tryLocalPose3D(fields: Partial<Pose3D>): Pose3D | undefined {
  const pose = { ...identityPose(), ...fields };
  if (normalizePose(pose)) return;
  return pose;
}

function transformScratch(world: World) {
  return {
    chain: [] as EntityId[],
    pose: identityPose(),
    previous: identityPose(),
    local: affine3D.identity(),
    matrices: [] as Affine3D[],
    current: world.readColumns(Transform3D),
    prior: world.readColumns(PrevTransform3D),
    snap: world.field(PrevTransform3D, "snap"),
    global: world.readColumns(GlobalTransform3D),
  };
}

const poseFields = Object.keys(identityPose()) as (keyof Pose3D)[];
const matrixFields = Object.keys(affine3D.identity()) as (keyof Affine3D)[];

/** Walk through organizational parents and compose from the root down. */
function compose(
  world: World,
  entity: EntityId,
  alpha = 1,
  samples?: Map<EntityId, Affine3D>,
  out = affine3D.identity(),
): Affine3D {
  const state = worlds.get(world);
  const scratch = state?.scratch ?? transformScratch(world);
  const cached = samples?.get(entity);
  if (cached) {
    for (const key of matrixFields) out[key] = cached[key];
    return out;
  }
  const { chain, pose, previous, current, prior, local, matrices } = scratch;
  chain.length = 0;
  let parent: Affine3D | undefined;
  for (let at = entity; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    parent = samples?.get(at);
    if (parent) break;
    checkSpatial(world, at);
    if (world.has(at, Transform3D)) chain.push(at);
  }
  for (let i = chain.length - 1; i >= 0; i--) {
    const at = chain[i]!;
    const slot = world.slotOf(at);
    for (const key of poseFields) pose[key] = current[key][slot]!;
    checkedPose3D(at, pose);
    if (alpha !== 1) {
      for (const key of poseFields) previous[key] = prior[key][slot]!;
      affine3D.interpolate(pose, previous, pose, alpha);
    }
    const basis = state?.bases.get(at);
    const matrix = samples ? (matrices[samples.size] ??= affine3D.identity()) : out;
    if (parent) affine3D.multiply(matrix, parent, basis ?? affine3D.fromTRS(local, pose));
    else if (basis) Object.assign(matrix, basis);
    else affine3D.fromTRS(matrix, pose);
    samples?.set(at, matrix);
    parent = matrix;
  }
  if (parent && parent !== out) for (const key of matrixFields) out[key] = parent[key];
  return out;
}

/** Compose this step's local poses, including edits made before the last-phase propagation. */
export function currentTransform3D(world: World, entity: EntityId): Affine3D {
  if (!world.has(entity, Transform3D)) invalid(entity, "missing Transform3D");
  return compose(world, entity);
}

/** @internal The merged edit World borrows the viewport's translations until the next draw or restore. */
export function setPreviewOffsets3D(app: App, offsets?: ReadonlyMap<EntityId, Readonly<Vec3>>) {
  if (!app.isEditorPreview) throw new Error("[transform3D] offsets require an editor preview");
  const { world } = app;
  if (offsets?.size) previews.set(world, { offsets, restored: world.restoreCount });
  else previews.delete(world);
}

/** @internal Translate a display matrix (including a handle's parent frame) in world units. */
export function applyPreviewOffset3D(world: World, entity: EntityId, matrix: Affine3D): Affine3D {
  const preview = previews.get(world);
  if (!preview || preview.restored !== world.restoreCount) return matrix;
  for (let at = entity; !isNullEntity(at); at = world.getTarget(at, ChildOf)) {
    const offset = preview.offsets.get(at);
    if (!offset) continue;
    matrix.m03 += offset.x;
    matrix.m13 += offset.y;
    matrix.m23 += offset.z;
    break;
  }
  return matrix;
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

/** Sample local poses, then compose into optional reusable output. A seek displays the restored step until the next fixed step. */
export function sampleTransform3D(
  world: World,
  entity: EntityId,
  alpha: number,
  out = affine3D.identity(),
): Affine3D {
  const slot = world.indexOf(entity, Transform3D);
  if (slot < 0) invalid(entity, "missing Transform3D");
  const state = worlds.get(world);
  // A branch can acquire its ChildOf edges after creation and before its first fixed step.
  if (
    !state?.presentation &&
    (state ? state.scratch.snap.get(entity) : world.getField(entity, PrevTransform3D, "snap"))
  ) {
    compose(world, entity, 1, undefined, out);
  } else if (
    alpha === 1 ||
    (state &&
      (state.presentation ||
        state.app.executionPhase !== "playing" ||
        state.epoch !== state.app.timelineEpoch ||
        state.restored !== world.restoreCount ||
        !state.moving[slot]))
  ) {
    const global = state?.scratch.global ?? world.readColumns(GlobalTransform3D);
    out.m00 = global.m00[slot]!;
    out.m01 = global.m01[slot]!;
    out.m02 = global.m02[slot]!;
    out.m03 = global.m03[slot]!;
    out.m10 = global.m10[slot]!;
    out.m11 = global.m11[slot]!;
    out.m12 = global.m12[slot]!;
    out.m13 = global.m13[slot]!;
    out.m20 = global.m20[slot]!;
    out.m21 = global.m21[slot]!;
    out.m22 = global.m22[slot]!;
    out.m23 = global.m23[slot]!;
  } else {
    if (state && state.alpha !== alpha) {
      state.alpha = alpha;
      state.samples.clear();
    }
    compose(world, entity, alpha, state?.samples, out);
  }
  return state && !state.app.isEditorPreview ? out : applyPreviewOffset3D(world, entity, out);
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
      global = affine3D.fromTRS(affine3D.identity(), checkedPose3D(entity, pose));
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
    if (state) state.invalidated[entitySlot(entity)] = 1;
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
export function setPresentationBasis3D(
  world: World,
  entity: EntityId,
  basis: Affine3D,
  discontinuity = false,
) {
  const state = worlds.get(world);
  if (!state?.presentation) invalid(entity, "a display basis requires presentation storage");
  const prior = state.bases.get(entity);
  const slot = entitySlot(entity);
  if (discontinuity) state.invalidated[slot] = 2;
  if (prior) {
    let changed = false;
    for (const key of matrixFields) {
      if (Object.is(prior[key], basis[key])) continue;
      prior[key] = basis[key];
      changed = true;
    }
    if (!changed) return;
  } else state.bases.set(entity, { ...basis });
  if (!state.invalidated[slot]) state.invalidated[slot] = 1;
}

const spatialComponents = [
  Transform3D,
  GlobalTransform3D,
  PrevTransform3D,
  StaticTransform3D,
] as const;
const fields = Object.keys(Transform3D.schema) as (keyof Pose3D)[];
type PoseColumns = { readonly [K in keyof Pose3D]: Readonly<Float64Array> };

function sameLocal(a: PoseColumns, b: PoseColumns, i: number) {
  return (
    Object.is(a.x[i], b.x[i]) &&
    Object.is(a.y[i], b.y[i]) &&
    Object.is(a.z[i], b.z[i]) &&
    Object.is(a.qx[i], b.qx[i]) &&
    Object.is(a.qy[i], b.qy[i]) &&
    Object.is(a.qz[i], b.qz[i]) &&
    Object.is(a.qw[i], b.qw[i]) &&
    Object.is(a.scaleX[i], b.scaleX[i]) &&
    Object.is(a.scaleY[i], b.scaleY[i]) &&
    Object.is(a.scaleZ[i], b.scaleZ[i])
  );
}

type MatrixColumns = { readonly [K in keyof Affine3D]: Readonly<Float64Array> };

function sameMatrix(a: MatrixColumns, b: MatrixColumns, i: number) {
  return (
    Object.is(a.m00[i], b.m00[i]) &&
    Object.is(a.m01[i], b.m01[i]) &&
    Object.is(a.m02[i], b.m02[i]) &&
    Object.is(a.m03[i], b.m03[i]) &&
    Object.is(a.m10[i], b.m10[i]) &&
    Object.is(a.m11[i], b.m11[i]) &&
    Object.is(a.m12[i], b.m12[i]) &&
    Object.is(a.m13[i], b.m13[i]) &&
    Object.is(a.m20[i], b.m20[i]) &&
    Object.is(a.m21[i], b.m21[i]) &&
    Object.is(a.m22[i], b.m22[i]) &&
    Object.is(a.m23[i], b.m23[i])
  );
}

function writeMatrixField(
  world: World,
  entity: EntityId,
  slot: number,
  field: keyof Affine3D,
  column: Float64Array,
  cache: Float64Array,
  value: number,
) {
  if (!Number.isFinite(value)) invalid(entity, `non-finite GlobalTransform3D.${field}`);
  writeTransformField(world, column, slot, value);
  cache[slot] = value;
}

function propagation(world: World, state: SpatialWorld) {
  const { stats, moving, invalidated, presentation } = state;
  const watch = state.planar ? [...spatialComponents, Transform2D] : spatialComponents;
  const all = world.query(Transform3D);
  const order: EntityId[] = [];
  const parents: EntityId[] = [];
  const stack: EntityId[] = [];
  const ancestors: EntityId[] = [];
  const size = world.maxEntities + 1;
  const owners = new Uint32Array(size);
  const dirty = new Uint8Array(size);
  const reset = new Uint8Array(size);
  const cached = Object.fromEntries(fields.map((key) => [key, new Float64Array(size)])) as Record<
    keyof Pose3D,
    Float64Array
  >;
  const cachedGlobal = Object.fromEntries(
    matrixFields.map((key) => [key, new Float64Array(size)]),
  ) as Record<keyof Affine3D, Float64Array>;
  const current = world.columns(Transform3D);
  const previous = world.columns(PrevTransform3D);
  const global = world.columns(GlobalTransform3D);
  const pose = identityPose();
  const local = affine3D.identity();
  const above = affine3D.identity();
  let topology = -1;
  let restored = world.restoreCount;

  function markColumnEdits(source: Float64Array, prior: Float64Array) {
    for (let i = 0; i < order.length; i++) {
      const slot = entitySlot(order[i]!);
      if (!Object.is(source[slot], prior[slot])) dirty[slot] = 1;
    }
  }

  function rebuild() {
    order.length = parents.length = 0;
    all.each((entity) => {
      if (!isNullEntity(spatialParent(world, world.getTarget(entity, ChildOf)))) return;
      stack.push(entity);
      ancestors.push(NULL_ENTITY);
      while (stack.length) {
        const at = stack.pop()!;
        let parent = ancestors.pop()!;
        checkSpatial(world, at);
        if (world.has(at, Transform3D)) {
          order.push(at);
          parents.push(parent);
          parent = at;
        }
        world.eachSource(at, ChildOf, (child) => {
          stack.push(child);
          ancestors.push(parent);
        });
      }
    });
  }

  return () => {
    const revision = world.hierarchyRevision(ChildOf, watch);
    const changed = topology !== revision;
    if (changed) {
      rebuild();
      topology = revision;
    }
    // A checkpoint can contain a new local pose and the previous global matrix.
    // Reuse a branch only if both sides of the last composition still agree.
    const rewound = restored !== world.restoreCount;
    restored = world.restoreCount;

    // Retained columns can change between passes. Each parent replaces its local
    // edit flag with the propagated result before its children read it.
    let useScannedEdits = presentation;
    if (useScannedEdits) {
      dirty.fill(0);
      for (const key of fields) markColumnEdits(current[key], cached[key]);
    }

    stats.tested = order.length;
    stats.recomposed = stats.inherited = stats.reset = stats.staticEdits = 0;
    for (let i = 0; i < order.length; i++) {
      const entity = order[i]!;
      const parent = parents[i]!;
      const slot = entitySlot(entity);
      const parentSlot = entitySlot(parent);
      const known = owners[slot] === entity;
      const edited =
        !known || (useScannedEdits ? dirty[slot] === 1 : !sameLocal(current, cached, slot));
      const reparented = previous.parent[slot] !== parent;
      const missing =
        changed && (!world.has(entity, GlobalTransform3D) || !world.has(entity, PrevTransform3D));
      const inherited = dirty[parentSlot] === 1;
      const snap =
        invalidated[slot] === 2 ||
        reparented ||
        missing ||
        reset[parentSlot] === 1 ||
        (!presentation && previous.snap[slot] === 1);
      reset[slot] = Number(snap);
      dirty[slot] = Number(
        edited ||
          inherited ||
          snap ||
          invalidated[slot] ||
          (rewound && !sameMatrix(global, cachedGlobal, slot)),
      );
      // A between-step edit can be undone by a system in this step. Its final
      // matrix is still valid, but display must interpolate from the edited pose.
      moving[slot] = Number(
        !presentation &&
          !snap &&
          (moving[parentSlot] ||
            ((dirty[slot] || moving[slot]) && !sameLocal(current, previous, slot))),
      );
      if (!dirty[slot]) continue;
      stats.recomposed++;
      if (inherited && !edited) stats.inherited++;
      if (known && edited && world.has(entity, StaticTransform3D)) stats.staticEdits++;
      pose.x = current.x[slot]!;
      pose.y = current.y[slot]!;
      pose.z = current.z[slot]!;
      pose.qx = current.qx[slot]!;
      pose.qy = current.qy[slot]!;
      pose.qz = current.qz[slot]!;
      pose.qw = current.qw[slot]!;
      pose.scaleX = current.scaleX[slot]!;
      pose.scaleY = current.scaleY[slot]!;
      pose.scaleZ = current.scaleZ[slot]!;
      checkedPose3D(entity, pose);
      writeTransformField(world, current.qx, slot, pose.qx);
      writeTransformField(world, current.qy, slot, pose.qy);
      writeTransformField(world, current.qz, slot, pose.qz);
      writeTransformField(world, current.qw, slot, pose.qw);
      const basis = state.bases.get(entity);
      if (basis) Object.assign(local, basis);
      else affine3D.fromTRS(local, pose);
      if (parentSlot) {
        above.m00 = global.m00[parentSlot]!;
        above.m01 = global.m01[parentSlot]!;
        above.m02 = global.m02[parentSlot]!;
        above.m03 = global.m03[parentSlot]!;
        above.m10 = global.m10[parentSlot]!;
        above.m11 = global.m11[parentSlot]!;
        above.m12 = global.m12[parentSlot]!;
        above.m13 = global.m13[parentSlot]!;
        above.m20 = global.m20[parentSlot]!;
        above.m21 = global.m21[parentSlot]!;
        above.m22 = global.m22[parentSlot]!;
        above.m23 = global.m23[parentSlot]!;
        affine3D.multiply(local, above, local);
      }
      if (missing) {
        // An add observer can edit a later row. Read the rest at composition time.
        useScannedEdits = false;
        if (!world.has(entity, GlobalTransform3D)) world.add(entity, GlobalTransform3D);
        if (!world.has(entity, PrevTransform3D)) world.add(entity, PrevTransform3D);
      }
      writeMatrixField(world, entity, slot, "m00", global.m00, cachedGlobal.m00, local.m00);
      writeMatrixField(world, entity, slot, "m01", global.m01, cachedGlobal.m01, local.m01);
      writeMatrixField(world, entity, slot, "m02", global.m02, cachedGlobal.m02, local.m02);
      writeMatrixField(world, entity, slot, "m03", global.m03, cachedGlobal.m03, local.m03);
      writeMatrixField(world, entity, slot, "m10", global.m10, cachedGlobal.m10, local.m10);
      writeMatrixField(world, entity, slot, "m11", global.m11, cachedGlobal.m11, local.m11);
      writeMatrixField(world, entity, slot, "m12", global.m12, cachedGlobal.m12, local.m12);
      writeMatrixField(world, entity, slot, "m13", global.m13, cachedGlobal.m13, local.m13);
      writeMatrixField(world, entity, slot, "m20", global.m20, cachedGlobal.m20, local.m20);
      writeMatrixField(world, entity, slot, "m21", global.m21, cachedGlobal.m21, local.m21);
      writeMatrixField(world, entity, slot, "m22", global.m22, cachedGlobal.m22, local.m22);
      writeMatrixField(world, entity, slot, "m23", global.m23, cachedGlobal.m23, local.m23);
      if (snap || presentation) {
        if (snap) {
          stats.reset++;
          if (state.discontinuities.has(entity))
            state.discontinuities.set(entity, ++state.revision);
        }
        writeTransformField(world, previous.x, slot, pose.x);
        writeTransformField(world, previous.y, slot, pose.y);
        writeTransformField(world, previous.z, slot, pose.z);
        writeTransformField(world, previous.qx, slot, pose.qx);
        writeTransformField(world, previous.qy, slot, pose.qy);
        writeTransformField(world, previous.qz, slot, pose.qz);
        writeTransformField(world, previous.qw, slot, pose.qw);
        writeTransformField(world, previous.scaleX, slot, pose.scaleX);
        writeTransformField(world, previous.scaleY, slot, pose.scaleY);
        writeTransformField(world, previous.scaleZ, slot, pose.scaleZ);
        writeTransformField(world, previous.parent, slot, parent);
        writeTransformField(world, previous.snap, slot, 1);
      }
      cached.x[slot] = pose.x;
      cached.y[slot] = pose.y;
      cached.z[slot] = pose.z;
      cached.qx[slot] = pose.qx;
      cached.qy[slot] = pose.qy;
      cached.qz[slot] = pose.qz;
      cached.qw[slot] = pose.qw;
      cached.scaleX[slot] = pose.scaleX;
      cached.scaleY[slot] = pose.scaleY;
      cached.scaleZ[slot] = pose.scaleZ;
      owners[slot] = entity;
      invalidated[slot] = 0;
    }
  };
}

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
  const state = register(app, world, true);
  if (!state.propagate) {
    const propagate = propagation(world, state);
    state.propagate = () => {
      world.flush();
      propagate();
    };
  }
  return state.propagate;
}

/** Use the installed presentation transform pass without running a frame. */
export function propagatePresentation3D(world: World) {
  worlds.get(world)?.propagate?.();
}

const views: Plugin = {
  name: "transform3D",
  build(b) {
    b.relation(ChildOf);
    b.presentationComponent(...spatialComponents);
    b.presentationFrame("transform3D.presentation.views", visuals, FRAME_ORDER.transforms);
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
      return () => {
        state.samples.clear();
        state.epoch = app.executionPhase === "playing" ? app.timelineEpoch : undefined;
        state.restored = world.restoreCount;
        for (const slot of query.slots()) {
          if (!sameLocal(from, to, slot)) {
            state.moving[slot] = 1;
            for (const key of fields) writeTransformField(world, to[key], slot, from[key][slot]!);
          }
          writeTransformField(world, to.snap, slot, 0);
        }
      };
    });
    b.system("last", "transform3D.propagate", (app) =>
      propagation(app.world, register(app, app.world, false)),
    );
  },
};

/** Shared by simulation and graphics. Presentation adds no components to the simulation World. */
export function transform3D({
  storage = "simulation",
}: { storage?: "simulation" | "presentation" } = {}): Plugin {
  return storage === "simulation" ? simulation : views;
}
