import type { CommandCall } from "@takten/commands";
import { detCos, detSin, mat2d, type Mat2d, type Vec2 } from "@takten/math";
import type { ResolvedDocument } from "@takten/scene";
import { inheritedMatrix } from "@takten/transform";

import type { EditorService } from "../editor";
import { isViewportEditable } from "../tree";
import type { Viewport } from "./types";

interface LocalTransform extends Vec2 {
  readonly rotation: number;
  readonly scaleX: number;
  readonly scaleY: number;
}

export interface InheritedTransformFlags {
  readonly position: boolean;
  readonly rotation: boolean;
  readonly scale: boolean;
}

/** An entity as it was when a drag began. */
export interface TransformStart {
  readonly id: string;
  /** Document file captured when the gesture started. */
  readonly file: string | null;
  readonly local: LocalTransform;
  readonly world: Readonly<Mat2d>;
  /** World to the space that its position is in. */
  readonly toParent: Readonly<Mat2d>;
  /** Effective 2x2 parent linear matrix (tx=0, ty=0) seen by this entity's rotation/scale. */
  readonly linearParent: Readonly<Mat2d>;
  /** Which transform aspects are already driven by an editable selected ancestor. */
  readonly inherited: InheritedTransformFlags;
}

const COMPONENT = "Transform2D";
const SHEAR_EPS = 1e-3;
const AXIS_EPS = 1e-6;
const DIFF_EPS = 1e-5;
const SAMPLE_ANGLE = Math.PI / 3;

interface PlanContext {
  readonly resolved: ResolvedDocument;
  readonly depth: number;
  readonly proj: Readonly<Mat2d>;
  readonly invProj: Readonly<Mat2d>;
  readonly docLinearParent: Readonly<Mat2d>;
  readonly postEditRotateDocParent?: Readonly<Mat2d>;
  readonly postEditRotateProj?: Readonly<Mat2d>;
  readonly postEditRotateInvProj?: Readonly<Mat2d>;
  readonly edgeResizeEligible?: boolean;
}

const planContexts = new WeakMap<TransformStart, PlanContext>();

function wrapAngle(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

const tidy = (value: number, digits: number) => Number(value.toFixed(digits)) + 0;

function isLocked(editor: EditorService, id: string, field: keyof LocalTransform): boolean {
  return (editor.lockOf?.(id, COMPONENT, field) ?? null) !== null;
}

export interface CohortPlan {
  readonly starts: readonly TransformStart[];
  readonly covered: boolean;
}

function linearPart(m: Readonly<Mat2d>): Mat2d {
  return { a: m.a, b: m.b, c: m.c, d: m.d, tx: 0, ty: 0 };
}

function linearNorm(m: Readonly<Mat2d>): number {
  return Math.hypot(m.a, m.b, m.c, m.d);
}

function linearDiff(a: Readonly<Mat2d>, b: Readonly<Mat2d>): number {
  return Math.hypot(a.a - b.a, a.b - b.b, a.c - b.c, a.d - b.d);
}

function localLinearOf({ rotation, scaleX, scaleY }: LocalTransform): Mat2d {
  return mat2d.fromTRS(mat2d.identity(), 0, 0, rotation, scaleX, scaleY);
}

function ancestorChain(resolved: ResolvedDocument, id: string): string[] {
  const chain: string[] = [];
  const visited = new Set<string>();
  let curr: string | null = id;
  while (curr !== null && !visited.has(curr)) {
    visited.add(curr);
    chain.push(curr);
    curr = resolved.entities.get(curr)?.parent ?? null;
  }
  return chain;
}

function readDocLocal(resolved: ResolvedDocument, id: string): LocalTransform {
  const values = resolved.entities.get(id)?.components[COMPONENT] as
    Partial<LocalTransform> | undefined;
  return {
    x: values?.x ?? 0,
    y: values?.y ?? 0,
    rotation: values?.rotation ?? 0,
    scaleX: values?.scaleX ?? 1,
    scaleY: values?.scaleY ?? 1,
  };
}

interface EffectiveSpaces {
  readonly effectiveParent: Mat2d;
  readonly posSpace: Mat2d;
  readonly linearParent: Mat2d;
}

/** Evaluates pure ECS document-space world and parent transforms, separated from camera projection. */
function createDocEvaluator(
  resolved: ResolvedDocument,
  editedLocals: ReadonlyMap<string, LocalTransform>,
) {
  const worldCache = new Map<string, Mat2d | null>();
  const visiting = new Set<string>();

  const spacesFor = (id: string, localOverride?: LocalTransform): EffectiveSpaces | null => {
    const entity = resolved.entities.get(id);
    if (!entity) return null;
    const identity = mat2d.identity();
    if (entity.parent === null) {
      return { effectiveParent: identity, posSpace: identity, linearParent: mat2d.identity() };
    }
    const parentEntity = resolved.entities.get(entity.parent);
    if (!parentEntity?.components[COMPONENT]) {
      return { effectiveParent: identity, posSpace: identity, linearParent: mat2d.identity() };
    }
    const parentWorld = worldOf(entity.parent);
    if (!parentWorld) return null;
    const inherit = entity.components["Inherit2D"];
    if (!inherit) {
      return {
        effectiveParent: parentWorld,
        posSpace: parentWorld,
        linearParent: linearPart(parentWorld),
      };
    }
    const chain = ancestorChain(resolved, id);
    const withinRaw = typeof inherit["within"] === "string" ? inherit["within"] : null;
    const withinId = withinRaw !== null && chain.includes(withinRaw, 1) ? withinRaw : null;
    if (withinRaw !== null && withinId === null) return null;
    const withinWorld = withinId !== null ? worldOf(withinId) : null;
    if (withinId !== null && !withinWorld) return null;
    const flags = {
      position: inherit["position"] !== false,
      rotation: inherit["rotation"] !== false,
      scale: inherit["scale"] !== false,
    };
    const local = localOverride ?? editedLocals.get(id) ?? readDocLocal(resolved, id);
    const effectiveParent = inheritedMatrix(
      mat2d.identity(),
      parentWorld,
      withinWorld,
      flags,
      local.x,
      local.y,
    );
    const posSpace =
      withinWorld && mat2d.isFlat(withinWorld)
        ? parentWorld
        : flags.position
          ? parentWorld
          : (withinWorld ?? mat2d.identity());
    return {
      effectiveParent,
      posSpace,
      linearParent: linearPart(effectiveParent),
    };
  };

  const worldOf = (id: string): Mat2d | null => {
    if (worldCache.has(id)) return worldCache.get(id) ?? null;
    if (visiting.has(id)) return null;
    const entity = resolved.entities.get(id);
    if (!entity?.components[COMPONENT]) {
      worldCache.set(id, null);
      return null;
    }
    visiting.add(id);
    const local = editedLocals.get(id) ?? readDocLocal(resolved, id);
    const spaces = spacesFor(id, local);
    visiting.delete(id);
    if (!spaces) {
      worldCache.set(id, null);
      return null;
    }
    const localMat = mat2d.fromTRS(
      mat2d.identity(),
      local.x,
      local.y,
      local.rotation,
      local.scaleX,
      local.scaleY,
    );
    const world = mat2d.multiply(mat2d.identity(), spaces.effectiveParent, localMat);
    worldCache.set(id, world);
    return world;
  };

  return { spacesFor, worldOf };
}

function similarityFromRank1(
  docWorld: Readonly<Mat2d>,
  renderedWorld: Readonly<Mat2d>,
): Mat2d | null {
  const useX = Math.hypot(docWorld.a, docWorld.b) > 1e-8;
  const dx = useX ? docWorld.a : docWorld.c;
  const dy = useX ? docWorld.b : docWorld.d;
  const wx = useX ? renderedWorld.a : renderedWorld.c;
  const wy = useX ? renderedWorld.b : renderedWorld.d;
  const denom = dx * dx + dy * dy;
  if (denom <= 1e-16) return null;
  const p = (dx * wx + dy * wy) / denom;
  const q = (dx * wy - dy * wx) / denom;
  const c = -q === 0 ? 0 : -q;
  const tx = renderedWorld.tx - (p * docWorld.tx + c * docWorld.ty);
  const ty = renderedWorld.ty - (q * docWorld.tx + p * docWorld.ty);
  return { a: p, b: q, c, d: p, tx, ty };
}

function normalizeProjection(rawProj: Readonly<Mat2d> | null): {
  readonly proj: Mat2d;
  readonly invProj: Mat2d;
} | null {
  const proj = rawProj ? { ...rawProj } : mat2d.identity();
  if (linearDiff(proj, mat2d.identity()) <= 1e-12 && Math.hypot(proj.tx, proj.ty) <= 1e-12) {
    return { proj: mat2d.identity(), invProj: mat2d.identity() };
  }
  if (mat2d.isFlat(proj)) return null;
  return { proj, invProj: mat2d.invert(mat2d.identity(), proj) };
}

function computeProjection(
  viewport: Viewport,
  resolved: ResolvedDocument,
  baseDocEval: ReturnType<typeof createDocEvaluator>,
  id: string,
  renderedWorld: Readonly<Mat2d>,
): { readonly proj: Mat2d; readonly invProj: Mat2d } | null {
  if (viewport.projection) {
    return normalizeProjection(viewport.projection(id));
  }
  const docWorld = baseDocEval.worldOf(id);
  if (docWorld && !mat2d.isFlat(docWorld)) {
    return normalizeProjection(
      mat2d.multiply(mat2d.identity(), renderedWorld, mat2d.invert(mat2d.identity(), docWorld)),
    );
  }
  for (const refId of resolved.entities.keys()) {
    if (refId === id) continue;
    const refDoc = baseDocEval.worldOf(refId);
    if (!refDoc || mat2d.isFlat(refDoc)) continue;
    const refRendered = viewport.matrix(refId, id);
    if (refRendered && !mat2d.isFlat(refRendered)) {
      return normalizeProjection(
        mat2d.multiply(mat2d.identity(), refRendered, mat2d.invert(mat2d.identity(), refDoc)),
      );
    }
  }
  if (docWorld) {
    const recovered = similarityFromRank1(docWorld, renderedWorld);
    if (recovered) return normalizeProjection(recovered);
  }
  return normalizeProjection(null);
}

function toDocPos(invProj: Readonly<Mat2d>, viewportPos: Vec2): Vec2 {
  return mat2d.transformPoint({ x: 0, y: 0 }, invProj, viewportPos.x, viewportPos.y);
}

function toDocLinear(invProj: Readonly<Mat2d>, viewportLinear: Readonly<Mat2d>): Mat2d {
  return mat2d.multiply(mat2d.identity(), linearPart(invProj), viewportLinear);
}

function canLinearParentRotate(p: Readonly<Mat2d>): boolean {
  const px = Math.hypot(p.a, p.b);
  const py = Math.hypot(p.c, p.d);
  if (px <= 1e-8 || py <= 1e-8) return false;
  const dot = Math.abs(p.a * p.c + p.b * p.d) / (px * py);
  return dot <= SHEAR_EPS && Math.abs(px - py) <= SHEAR_EPS * Math.max(px, py);
}

function rotateLinearWithParent(
  docLinearParent: Readonly<Mat2d>,
  invProj: Readonly<Mat2d>,
  viewportWorld: Readonly<Mat2d>,
  local: LocalTransform,
  angle: number,
): number | null {
  if (mat2d.isFlat(docLinearParent) || mat2d.isFlat(invProj)) return null;
  const worldRot = mat2d.fromTRS(mat2d.identity(), 0, 0, angle, 1, 1);
  const nextViewportLinear = mat2d.multiply(mat2d.identity(), worldRot, linearPart(viewportWorld));
  const nextDocLinear = toDocLinear(invProj, nextViewportLinear);
  const invParent = mat2d.invert(mat2d.identity(), docLinearParent);
  const nextLocal = mat2d.multiply(mat2d.identity(), invParent, nextDocLinear);
  const decomposed = decomposeLocalLinear(nextLocal, local);
  return decomposed ? decomposed.rotation : null;
}

function scaleLinearWithParent(
  docLinearParent: Readonly<Mat2d>,
  proj: Readonly<Mat2d>,
  invProj: Readonly<Mat2d>,
  viewportWorld: Readonly<Mat2d>,
  local: LocalTransform,
  sx: number,
  sy: number,
): { readonly scaleX: number; readonly scaleY: number } | null {
  if (mat2d.isFlat(docLinearParent) || mat2d.isFlat(invProj)) return null;
  if (Math.abs(sx - sy) <= 1e-8) {
    return { scaleX: local.scaleX * sx, scaleY: local.scaleY * sy };
  }
  const renderedLinearParent = mat2d.multiply(mat2d.identity(), linearPart(proj), docLinearParent);
  const baseViewport =
    isWorldAxisAligned(viewportWorld) && invParentAxesOrthogonal(renderedLinearParent)
      ? snapsToWorldAxes(viewportWorld)
      : linearPart(viewportWorld);
  const scaleMat = { a: sx, b: 0, c: 0, d: sy, tx: 0, ty: 0 };
  const nextViewportLinear = mat2d.multiply(mat2d.identity(), scaleMat, baseViewport);
  const nextDocLinear = toDocLinear(invProj, nextViewportLinear);
  const invParent = mat2d.invert(mat2d.identity(), docLinearParent);
  const nextLocal = mat2d.multiply(mat2d.identity(), invParent, nextDocLinear);
  const decomposed = decomposeLocalLinear(nextLocal, local);
  return decomposed ? { scaleX: decomposed.scaleX, scaleY: decomposed.scaleY } : null;
}

function solveLocalPos(posSpace: Readonly<Mat2d>, targetDocPos: Vec2): Vec2 | null {
  if (mat2d.isFlat(posSpace)) return null;
  const invPos = mat2d.invert(mat2d.identity(), posSpace);
  return mat2d.transformPoint({ x: 0, y: 0 }, invPos, targetDocPos.x, targetDocPos.y);
}

/**
 * Translation-invariant position comparison so drags far from the origin keep identical
 * precision to drags near `(0, 0)`.
 */
function posDiffers(posSpace: Readonly<Mat2d>, local: LocalTransform, targetDocPos: Vec2): boolean {
  const inherited = mat2d.transformPoint({ x: 0, y: 0 }, posSpace, local.x, local.y);
  const maxAbs = Math.max(
    Math.abs(targetDocPos.x),
    Math.abs(targetDocPos.y),
    Math.abs(inherited.x),
    Math.abs(inherited.y),
  );
  const tol = Math.max(1e-5, 1e-11 * maxAbs);
  return Math.hypot(inherited.x - targetDocPos.x, inherited.y - targetDocPos.y) > tol;
}

function linearDiffers(
  linearParent: Readonly<Mat2d>,
  local: LocalTransform,
  targetDocLinear: Readonly<Mat2d>,
): boolean {
  const inherited = mat2d.multiply(mat2d.identity(), linearParent, localLinearOf(local));
  const scale = Math.max(1, linearNorm(targetDocLinear), linearNorm(inherited));
  return linearDiff(inherited, targetDocLinear) > DIFF_EPS * scale;
}

interface CandidateEntry {
  readonly id: string;
  readonly depth: number;
  readonly order: number;
  readonly local: LocalTransform;
  readonly world: Readonly<Mat2d>;
  readonly initialDocSpaces: EffectiveSpaces;
  readonly proj: Mat2d;
  readonly invProj: Mat2d;
}

function samplePivotFor(ordered: readonly CandidateEntry[]): Vec2 {
  const first = ordered[0]?.world;
  return first ? { x: first.tx + 1017, y: first.ty - 1029 } : { x: 1017, y: -1029 };
}

function checkEdgeResizeCohort(
  editor: EditorService,
  resolved: ResolvedDocument,
  ordered: readonly CandidateEntry[],
  neededScaleIds: ReadonlySet<string>,
): { readonly eligible: ReadonlySet<string>; readonly blocked: boolean } {
  const eligible = new Set<string>();
  const sampleAnchor = samplePivotFor(ordered);
  for (const [sx, sy] of [
    [2, 1],
    [1, 2],
  ] as const) {
    const edited = new Map<string, LocalTransform>();
    for (const entry of ordered) {
      const docSpaces = createDocEvaluator(resolved, edited).spacesFor(entry.id, entry.local);
      if (!docSpaces || mat2d.isFlat(docSpaces.posSpace) || mat2d.isFlat(docSpaces.linearParent)) {
        return { eligible: new Set(), blocked: true };
      }
      const targetViewportPos: Vec2 = {
        x: sampleAnchor.x + (entry.world.tx - sampleAnchor.x) * sx,
        y: sampleAnchor.y + (entry.world.ty - sampleAnchor.y) * sy,
      };
      const renderedLinearParent = mat2d.multiply(
        mat2d.identity(),
        linearPart(entry.proj),
        docSpaces.linearParent,
      );
      const baseViewport =
        isWorldAxisAligned(entry.world) && invParentAxesOrthogonal(renderedLinearParent)
          ? snapsToWorldAxes(entry.world)
          : linearPart(entry.world);
      const targetViewportLinear = mat2d.multiply(
        mat2d.identity(),
        { a: sx, b: 0, c: 0, d: sy, tx: 0, ty: 0 },
        baseViewport,
      );
      const targetDocPos = toDocPos(entry.invProj, targetViewportPos);
      const targetDocLinear = toDocLinear(entry.invProj, targetViewportLinear);

      const needsPos = posDiffers(docSpaces.posSpace, entry.local, targetDocPos);
      const needsScale = linearDiffers(docSpaces.linearParent, entry.local, targetDocLinear);
      if (needsPos && (isLocked(editor, entry.id, "x") || isLocked(editor, entry.id, "y"))) {
        return { eligible: new Set(), blocked: true };
      }
      if (
        needsScale &&
        (isLocked(editor, entry.id, "scaleX") || isLocked(editor, entry.id, "scaleY"))
      ) {
        return { eligible: new Set(), blocked: true };
      }
      let nextPos = { x: entry.local.x, y: entry.local.y };
      if (needsPos) {
        const solved = solveLocalPos(docSpaces.posSpace, targetDocPos);
        if (!solved) return { eligible: new Set(), blocked: true };
        nextPos = solved;
      }
      let nextScale = { scaleX: entry.local.scaleX, scaleY: entry.local.scaleY };
      if (needsScale) {
        if (!isWorldAxisAligned(entry.world) || !invParentAxesOrthogonal(renderedLinearParent)) {
          return { eligible: new Set(), blocked: true };
        }
        const scaled = scaleLinearWithParent(
          docSpaces.linearParent,
          entry.proj,
          entry.invProj,
          entry.world,
          entry.local,
          sx,
          sy,
        );
        if (!scaled) return { eligible: new Set(), blocked: true };
        nextScale = scaled;
        if (neededScaleIds.has(entry.id)) eligible.add(entry.id);
      }
      if (needsPos || needsScale) {
        edited.set(entry.id, {
          x: nextPos.x,
          y: nextPos.y,
          rotation: entry.local.rotation,
          scaleX: nextScale.scaleX,
          scaleY: nextScale.scaleY,
        });
      }
    }
  }
  for (const id of neededScaleIds) {
    if (!eligible.has(id)) return { eligible: new Set(), blocked: true };
  }
  return { eligible, blocked: false };
}

function resolveCohortPlan(
  viewport: Viewport,
  candidates: readonly string[],
  fields: readonly (keyof LocalTransform)[],
): CohortPlan {
  const { editor } = viewport;
  const { document } = editor;
  if (document.kind !== "ok") return { starts: [], covered: false };
  const file = document.file ?? editor.ui?.state?.file ?? null;
  const { resolved } = document;
  const uniqueIds = [...new Set(candidates)];
  const emptyDocEval = createDocEvaluator(resolved, new Map());

  const wantsPos = fields.includes("x") || fields.includes("y");
  const wantsRot = fields.includes("rotation");
  const wantsScale = fields.includes("scaleX") || fields.includes("scaleY");

  const entries: CandidateEntry[] = [];
  let hasUneditable = false;
  uniqueIds.forEach((id, order) => {
    if (!isViewportEditable(file, resolved, id)) {
      hasUneditable = true;
      return;
    }
    const entity = resolved.entities.get(id);
    const renderedWorld = viewport.matrix(id);
    if (!entity?.components[COMPONENT] || !renderedWorld) {
      hasUneditable = true;
      return;
    }
    const local = readDocLocal(resolved, id);
    const initialDocSpaces = emptyDocEval.spacesFor(id, local);
    const projection = initialDocSpaces
      ? computeProjection(viewport, resolved, emptyDocEval, id, renderedWorld)
      : null;
    if (!initialDocSpaces || !projection) {
      hasUneditable = true;
      return;
    }
    entries.push({
      id,
      depth: ancestorChain(resolved, id).length - 1,
      order,
      local,
      world: renderedWorld,
      initialDocSpaces,
      proj: projection.proj,
      invProj: projection.invProj,
    });
  });

  const ordered = [...entries].sort((a, b) => a.depth - b.depth || a.order - b.order);

  const buildStart = (
    entry: CandidateEntry,
    inherited: InheritedTransformFlags,
    extras: Partial<
      Pick<
        PlanContext,
        | "postEditRotateDocParent"
        | "postEditRotateProj"
        | "postEditRotateInvProj"
        | "edgeResizeEligible"
      >
    > = {},
  ): TransformStart | null => {
    if (
      mat2d.isFlat(entry.initialDocSpaces.posSpace) ||
      mat2d.isFlat(entry.initialDocSpaces.linearParent)
    ) {
      return null;
    }
    const renderedPosSpace = mat2d.multiply(
      mat2d.identity(),
      entry.proj,
      entry.initialDocSpaces.posSpace,
    );
    const renderedLinearParent = mat2d.multiply(
      mat2d.identity(),
      linearPart(entry.proj),
      entry.initialDocSpaces.linearParent,
    );
    if (mat2d.isFlat(renderedPosSpace) || mat2d.isFlat(renderedLinearParent)) {
      return null;
    }
    const start: TransformStart = {
      id: entry.id,
      file,
      local: entry.local,
      world: entry.world,
      toParent: mat2d.invert(mat2d.identity(), renderedPosSpace),
      linearParent: renderedLinearParent,
      inherited,
    };
    planContexts.set(start, {
      resolved,
      depth: entry.depth,
      proj: entry.proj,
      invProj: entry.invProj,
      docLinearParent: entry.initialDocSpaces.linearParent,
      ...extras,
    });
    return start;
  };

  if (fields.length === 0) {
    const starts: TransformStart[] = [];
    for (const entry of ordered) {
      const start = buildStart(entry, { position: false, rotation: false, scale: false });
      if (start) starts.push(start);
    }
    return { starts, covered: !hasUneditable && starts.length > 0 };
  }

  // Local-axis scale (`["scaleX", "scaleY"]` without world position) operates independently per selected entity.
  if (wantsScale && !wantsPos && !wantsRot) {
    const candidateSet = new Set(entries.map((e) => e.id));
    const starts: TransformStart[] = [];
    let blocked = hasUneditable;
    for (const entry of ordered) {
      const chain = ancestorChain(resolved, entry.id);
      let inheritedScale = false;
      for (let i = 1; i < chain.length; i += 1) {
        const anc = chain[i]!;
        if (
          candidateSet.has(anc) &&
          !isAspectBlockedAtAncestor(resolved, chain, i, "scale") &&
          !isLocked(editor, anc, "scaleX") &&
          !isLocked(editor, anc, "scaleY")
        ) {
          inheritedScale = true;
          break;
        }
      }
      if (inheritedScale) continue;
      if (isLocked(editor, entry.id, "scaleX") || isLocked(editor, entry.id, "scaleY")) {
        blocked = true;
        continue;
      }
      const start = buildStart(entry, { position: true, rotation: true, scale: false });
      if (!start) {
        blocked = true;
        continue;
      }
      starts.push(start);
    }
    return { starts, covered: !blocked && starts.length > 0 };
  }

  const edited = new Map<string, LocalTransform>();
  const starts: TransformStart[] = [];
  const neededScaleIds = new Set<string>();
  let blocked = hasUneditable;
  const samplePivot = samplePivotFor(ordered);

  for (const entry of ordered) {
    const docSpaces = createDocEvaluator(resolved, edited).spacesFor(entry.id, entry.local);
    if (!docSpaces || mat2d.isFlat(docSpaces.posSpace) || mat2d.isFlat(docSpaces.linearParent)) {
      blocked = true;
      continue;
    }

    let targetViewportPos: Vec2 = { x: entry.world.tx, y: entry.world.ty };
    let targetViewportLinear: Mat2d = linearPart(entry.world);

    if (wantsRot) {
      const pivot = entries.length === 1 && !wantsPos ? targetViewportPos : samplePivot;
      const cos = detCos(SAMPLE_ANGLE);
      const sin = detSin(SAMPLE_ANGLE);
      const dx = entry.world.tx - pivot.x;
      const dy = entry.world.ty - pivot.y;
      targetViewportPos = { x: pivot.x + dx * cos - dy * sin, y: pivot.y + dx * sin + dy * cos };
      targetViewportLinear = mat2d.multiply(
        mat2d.identity(),
        mat2d.fromTRS(mat2d.identity(), 0, 0, SAMPLE_ANGLE, 1, 1),
        linearPart(entry.world),
      );
    } else if (wantsScale) {
      targetViewportPos = {
        x: samplePivot.x + (entry.world.tx - samplePivot.x) * 2,
        y: samplePivot.y + (entry.world.ty - samplePivot.y) * 2,
      };
      targetViewportLinear = mat2d.multiply(
        mat2d.identity(),
        { a: 2, b: 0, c: 0, d: 2, tx: 0, ty: 0 },
        linearPart(entry.world),
      );
    } else if (wantsPos) {
      targetViewportPos = { x: entry.world.tx + 17, y: entry.world.ty + 29 };
    }

    const targetDocPos = toDocPos(entry.invProj, targetViewportPos);
    const targetDocLinear = toDocLinear(entry.invProj, targetViewportLinear);

    const needsPos = wantsPos && posDiffers(docSpaces.posSpace, entry.local, targetDocPos);
    const needsRot =
      wantsRot && linearDiffers(docSpaces.linearParent, entry.local, targetDocLinear);
    const needsScale =
      wantsScale && linearDiffers(docSpaces.linearParent, entry.local, targetDocLinear);

    if (!needsPos && !needsRot && !needsScale) continue;

    if (
      (needsPos &&
        ((fields.includes("x") && isLocked(editor, entry.id, "x")) ||
          (fields.includes("y") && isLocked(editor, entry.id, "y")))) ||
      (needsRot && isLocked(editor, entry.id, "rotation")) ||
      (needsScale && (isLocked(editor, entry.id, "scaleX") || isLocked(editor, entry.id, "scaleY")))
    ) {
      blocked = true;
      continue;
    }

    let nextPos = { x: entry.local.x, y: entry.local.y };
    if (needsPos) {
      const solved = solveLocalPos(docSpaces.posSpace, targetDocPos);
      if (!solved) {
        blocked = true;
        continue;
      }
      nextPos = solved;
    }

    let nextRot = entry.local.rotation;
    if (needsRot) {
      const renderedRotateParent = mat2d.multiply(
        mat2d.identity(),
        linearPart(entry.proj),
        docSpaces.linearParent,
      );
      const rotated = canLinearParentRotate(renderedRotateParent)
        ? rotateLinearWithParent(
            docSpaces.linearParent,
            entry.invProj,
            entry.world,
            entry.local,
            SAMPLE_ANGLE,
          )
        : null;
      if (rotated !== null) nextRot = rotated;
    }

    let nextScale = { scaleX: entry.local.scaleX, scaleY: entry.local.scaleY };
    if (needsScale) {
      const scaled = scaleLinearWithParent(
        docSpaces.linearParent,
        entry.proj,
        entry.invProj,
        entry.world,
        entry.local,
        2,
        2,
      );
      if (!scaled) {
        blocked = true;
        continue;
      }
      nextScale = scaled;
      neededScaleIds.add(entry.id);
    }

    edited.set(entry.id, {
      x: nextPos.x,
      y: nextPos.y,
      rotation: nextRot,
      scaleX: nextScale.scaleX,
      scaleY: nextScale.scaleY,
    });

    const start = buildStart(
      entry,
      { position: !needsPos, rotation: !needsRot, scale: !needsScale },
      wantsRot
        ? {
            postEditRotateDocParent: docSpaces.linearParent,
            postEditRotateProj: entry.proj,
            postEditRotateInvProj: entry.invProj,
          }
        : {},
    );
    if (!start) {
      blocked = true;
      continue;
    }
    starts.push(start);
  }

  if (wantsScale && wantsPos && starts.length > 0) {
    const edgeCheck = checkEdgeResizeCohort(editor, resolved, ordered, neededScaleIds);
    for (const start of starts) {
      if (start.inherited.scale) continue;
      const ctx = planContexts.get(start);
      if (ctx) {
        planContexts.set(start, {
          ...ctx,
          edgeResizeEligible: !edgeCheck.blocked && edgeCheck.eligible.has(start.id),
        });
      }
    }
  }

  return { starts, covered: !blocked && starts.length > 0 };
}

function isAspectBlockedAtAncestor(
  resolved: ResolvedDocument,
  chain: readonly string[],
  ancIdx: number,
  aspect: keyof InheritedTransformFlags,
): boolean {
  let j = 0;
  while (j < ancIdx) {
    const inherit = resolved.entities.get(chain[j]!)?.components["Inherit2D"];
    if (inherit?.[aspect] === false) {
      const within = typeof inherit["within"] === "string" ? inherit["within"] : null;
      const withinIdx = within !== null ? chain.indexOf(within, j + 1) : -1;
      if (withinIdx === -1 || ancIdx < withinIdx) return true;
      j = withinIdx;
      continue;
    }
    j += 1;
  }
  return false;
}

/**
 * Plans transform starts top-down and verifies whether every entity in `cohort` has all
 * requested transform aspects covered against its post-edit effective parent transform.
 */
export function planTransformCohort(
  viewport: Viewport,
  cohort: readonly string[],
  fields: readonly (keyof LocalTransform)[],
): CohortPlan {
  return resolveCohortPlan(viewport, cohort, fields);
}

/**
 * The selected entities that have a transform, evaluated top-down against post-edit parent
 * transforms while preserving `Inherit2D` opt-outs and filtering by locks on written fields.
 */
export function transformStarts(
  viewport: Viewport,
  fields: readonly (keyof LocalTransform)[],
): TransformStart[] {
  return [...resolveCohortPlan(viewport, viewport.selection, fields).starts];
}

function decomposeLocalLinear(
  localMat: Readonly<Mat2d>,
  local: LocalTransform,
): { readonly rotation: number; readonly scaleX: number; readonly scaleY: number } | null {
  const { a, b, c, d } = localMat;
  const magX = Math.hypot(a, b);
  const magY = Math.hypot(c, d);
  if (magX > 1e-6 && magY > 1e-6) {
    const dot = Math.abs(a * c + b * d) / (magX * magY);
    if (dot > SHEAR_EPS) return null;
  }
  const signX = local.scaleX < 0 ? -1 : 1;
  const signY = local.scaleY < 0 ? -1 : 1;
  if (magX > 1e-6 && magY > 1e-6) {
    const det = a * d - b * c;
    if (det * signX * signY < 0) return null;
  }
  const scaleX = signX * magX;
  const scaleY = signY * magY;
  const rawRot =
    magX > 1e-6
      ? Math.atan2(b * signX, a * signX)
      : magY > 1e-6
        ? Math.atan2(-c * signY, d * signY)
        : local.rotation;
  const rotation = local.rotation + wrapAngle(rawRot - local.rotation);
  const check = mat2d.fromTRS(mat2d.identity(), 0, 0, rotation, scaleX, scaleY);
  const err = Math.hypot(check.a - a, check.b - b, check.c - c, check.d - d);
  if (err > 1e-2 * Math.max(1, magX, magY)) return null;
  return { rotation, scaleX, scaleY };
}

/** True when `start` can represent an arbitrary world-space rotation without shear. */
export function canWorldRotate(start: TransformStart): boolean {
  if (start.inherited.rotation) return true;
  const ctx = planContexts.get(start);
  const p =
    ctx?.postEditRotateDocParent && ctx.postEditRotateProj
      ? mat2d.multiply(
          mat2d.identity(),
          linearPart(ctx.postEditRotateProj),
          ctx.postEditRotateDocParent,
        )
      : start.linearParent;
  return canLinearParentRotate(p);
}

/** Converts a world-space rotation delta into `start`'s local rotation, or null if shear is required. */
export function worldRotateToLocal(start: TransformStart, angle: number): number | null {
  const ctx = planContexts.get(start);
  const docLinearParent =
    ctx?.postEditRotateDocParent ?? ctx?.docLinearParent ?? start.linearParent;
  const invProj = ctx?.postEditRotateInvProj ?? ctx?.invProj ?? mat2d.identity();
  const rotated = rotateLinearWithParent(docLinearParent, invProj, start.world, start.local, angle);
  return rotated === null ? null : tidy(rotated, 6);
}

function isWorldAxisAligned(world: Readonly<Mat2d>): boolean {
  const { a, b, c, d } = world;
  const wx = Math.hypot(a, b);
  const wy = Math.hypot(c, d);
  if (wx <= AXIS_EPS || wy <= AXIS_EPS) return false;
  if (Math.min(Math.abs(a), Math.abs(b)) > AXIS_EPS * wx) return false;
  if (Math.min(Math.abs(c), Math.abs(d)) > AXIS_EPS * wy) return false;
  return Math.abs(a * c + b * d) <= AXIS_EPS * wx * wy;
}

function snapsToWorldAxes(world: Readonly<Mat2d>): Mat2d {
  const { a, b, c, d } = world;
  return {
    a: Math.abs(a) >= Math.abs(b) ? a : 0,
    b: Math.abs(a) >= Math.abs(b) ? 0 : b,
    c: Math.abs(c) >= Math.abs(d) ? c : 0,
    d: Math.abs(c) >= Math.abs(d) ? 0 : d,
    tx: 0,
    ty: 0,
  };
}

function invParentAxesOrthogonal(linearParent: Readonly<Mat2d>): boolean {
  if (mat2d.isFlat(linearParent)) return false;
  const invParent = mat2d.invert(mat2d.identity(), linearParent);
  const qx = Math.hypot(invParent.a, invParent.b);
  const qy = Math.hypot(invParent.c, invParent.d);
  if (qx <= 1e-8 || qy <= 1e-8) return false;
  return Math.abs(invParent.a * invParent.c + invParent.b * invParent.d) <= AXIS_EPS * qx * qy;
}

/** Converts a world-space (sx, sy) stretch into `start`'s local scale, or null if shear is required. */
export function worldScaleToLocal(
  start: TransformStart,
  sx: number,
  sy: number,
): { readonly scaleX: number; readonly scaleY: number } | null {
  const ctx = planContexts.get(start);
  const docLinearParent = ctx?.docLinearParent ?? start.linearParent;
  const proj = ctx?.proj ?? mat2d.identity();
  const invProj = ctx?.invProj ?? mat2d.identity();
  const scaled = scaleLinearWithParent(
    docLinearParent,
    proj,
    invProj,
    start.world,
    start.local,
    sx,
    sy,
  );
  return scaled ? { scaleX: tidy(scaled.scaleX, 4), scaleY: tidy(scaled.scaleY, 4) } : null;
}

/**
 * True when `start` can represent arbitrary asymmetric world-axis scaling across any positive
 * `(sx, sy)` factor range without shear.
 */
export function canWorldAxisEdgeResize(start: TransformStart): boolean {
  if (start.inherited.scale) return true;
  const ctx = planContexts.get(start);
  if (ctx?.edgeResizeEligible !== undefined) return ctx.edgeResizeEligible;
  if (!isWorldAxisAligned(start.world) || !invParentAxesOrthogonal(start.linearParent)) {
    return false;
  }
  return worldScaleToLocal(start, 2, 1) !== null && worldScaleToLocal(start, 1, 2) !== null;
}

/** The middle of the positions, around which several entities turn. */
export function pivotOf(starts: readonly TransformStart[]): Vec2 {
  const sum = starts.reduce((p, { world }) => ({ x: p.x + world.tx, y: p.y + world.ty }), {
    x: 0,
    y: 0,
  });
  return { x: sum.x / starts.length, y: sum.y / starts.length };
}

function setFields(
  editor: EditorService,
  { id, file }: TransformStart,
  fields: Partial<LocalTransform>,
): CommandCall {
  const input = { file: file ?? editor.ui.state.file, entity: id, component: COMPONENT, fields };
  return { name: "component.set", input } as CommandCall;
}

/** The fields that put the entity's origin at a point of the world. */
function positionAt({ toParent }: TransformStart, x: number, y: number): Vec2 {
  const local = mat2d.transformPoint({ x: 0, y: 0 }, toParent, x, y);
  return { x: tidy(local.x, 3), y: tidy(local.y, 3) };
}

function orderedStarts(starts: readonly TransformStart[]): readonly TransformStart[] {
  return [...starts].sort(
    (a, b) => (planContexts.get(a)?.depth ?? 0) - (planContexts.get(b)?.depth ?? 0),
  );
}

interface TopDownStepInput {
  readonly label: string;
  readonly allowPosCheck: (start: TransformStart) => boolean;
  readonly targetViewport: (start: TransformStart) => {
    readonly pos: Vec2;
    readonly linear: Mat2d;
  };
  readonly writeRot: boolean;
  readonly writeScale: boolean;
  readonly solveLinear: (
    start: TransformStart,
    docLinearParent: Readonly<Mat2d>,
    proj: Readonly<Mat2d>,
    invProj: Readonly<Mat2d>,
  ) => {
    readonly exactRot?: number;
    readonly exactScale?: { readonly scaleX: number; readonly scaleY: number };
  };
}

function runTopDownCommands(
  editor: EditorService,
  ordered: readonly TransformStart[],
  firstCtx: PlanContext,
  step: TopDownStepInput,
): CommandCall[] {
  const exactLocals = new Map<string, LocalTransform>();
  const tidyLocals = new Map<string, LocalTransform>();
  const commands: CommandCall[] = [];

  for (const start of ordered) {
    const ctx = planContexts.get(start) ?? firstCtx;
    const exactSpaces = createDocEvaluator(ctx.resolved, exactLocals).spacesFor(
      start.id,
      start.local,
    );
    const tidySpaces = createDocEvaluator(ctx.resolved, tidyLocals).spacesFor(
      start.id,
      start.local,
    );
    if (
      !exactSpaces ||
      !tidySpaces ||
      mat2d.isFlat(tidySpaces.posSpace) ||
      mat2d.isFlat(tidySpaces.linearParent)
    ) {
      throw new Error(
        `[transform] entity "${start.id}" cannot be ${step.label} under a flat parent`,
      );
    }

    const viewportTarget = step.targetViewport(start);
    const targetDocPos = toDocPos(ctx.invProj, viewportTarget.pos);
    const targetDocLinear = toDocLinear(ctx.invProj, viewportTarget.linear);

    const needsPos =
      step.allowPosCheck(start) && posDiffers(exactSpaces.posSpace, start.local, targetDocPos);
    const needsLinear = linearDiffers(exactSpaces.linearParent, start.local, targetDocLinear);

    const fields: Record<string, number> = {};
    let exactPos = { x: start.local.x, y: start.local.y };
    let tidyPos = { x: start.local.x, y: start.local.y };
    if (needsPos) {
      if (isLocked(editor, start.id, "x") || isLocked(editor, start.id, "y")) {
        throw new Error(
          `[transform] entity "${start.id}" has a locked position field required by this ${step.label}`,
        );
      }
      const solvedExact = solveLocalPos(exactSpaces.posSpace, targetDocPos);
      const solvedTidy = solveLocalPos(tidySpaces.posSpace, targetDocPos);
      if (!solvedExact || !solvedTidy) {
        throw new Error(`[transform] entity "${start.id}" cannot resolve position under parent`);
      }
      exactPos = solvedExact;
      tidyPos = { x: tidy(solvedTidy.x, 3), y: tidy(solvedTidy.y, 3) };
      fields["x"] = tidyPos.x;
      fields["y"] = tidyPos.y;
    }

    let exactRot = start.local.rotation;
    let tidyRot = start.local.rotation;
    let exactScale = { scaleX: start.local.scaleX, scaleY: start.local.scaleY };
    let tidyScale = { scaleX: start.local.scaleX, scaleY: start.local.scaleY };

    if (needsLinear) {
      if (step.writeRot) {
        if (isLocked(editor, start.id, "rotation")) {
          throw new Error(
            `[transform] entity "${start.id}" has a locked rotation field required by this ${step.label}`,
          );
        }
        const resExact = step.solveLinear(start, exactSpaces.linearParent, ctx.proj, ctx.invProj);
        const resTidy = step.solveLinear(start, tidySpaces.linearParent, ctx.proj, ctx.invProj);
        exactRot = resExact.exactRot!;
        tidyRot = tidy(resTidy.exactRot!, 6);
        fields["rotation"] = tidyRot;
      }
      if (step.writeScale) {
        if (isLocked(editor, start.id, "scaleX") || isLocked(editor, start.id, "scaleY")) {
          throw new Error(
            `[transform] entity "${start.id}" has a locked scale field required by this ${step.label}`,
          );
        }
        const resExact = step.solveLinear(start, exactSpaces.linearParent, ctx.proj, ctx.invProj);
        const resTidy = step.solveLinear(start, tidySpaces.linearParent, ctx.proj, ctx.invProj);
        exactScale = resExact.exactScale!;
        tidyScale = {
          scaleX: tidy(resTidy.exactScale!.scaleX, 4),
          scaleY: tidy(resTidy.exactScale!.scaleY, 4),
        };
        fields["scaleX"] = tidyScale.scaleX;
        fields["scaleY"] = tidyScale.scaleY;
      }
    }

    if (needsPos || needsLinear) {
      exactLocals.set(start.id, {
        x: exactPos.x,
        y: exactPos.y,
        rotation: exactRot,
        scaleX: exactScale.scaleX,
        scaleY: exactScale.scaleY,
      });
      tidyLocals.set(start.id, {
        x: tidyPos.x,
        y: tidyPos.y,
        rotation: tidyRot,
        scaleX: tidyScale.scaleX,
        scaleY: tidyScale.scaleY,
      });
    }
    if (Object.keys(fields).length > 0) commands.push(setFields(editor, start, fields));
  }

  return commands;
}

export const moveCommands = (
  editor: EditorService,
  starts: readonly TransformStart[],
  { x, y }: Vec2,
): CommandCall[] =>
  starts.map((start) =>
    setFields(editor, start, positionAt(start, start.world.tx + x, start.world.ty + y)),
  );

/** Turns every entity top-down by `angle` around `pivot`, evaluating post-edit ancestor spaces. */
export const rotateCommands = (
  editor: EditorService,
  starts: readonly TransformStart[],
  pivot: Vec2,
  angle: number,
): CommandCall[] => {
  const ordered = orderedStarts(starts);
  const firstCtx = ordered.map((s) => planContexts.get(s)).find((c) => c !== undefined);
  if (!firstCtx) {
    return ordered.flatMap((start): CommandCall[] => {
      const { world, inherited } = start;
      const fields: Record<string, number> = {};
      if (
        !inherited.position &&
        (ordered.length > 1 || Math.hypot(world.tx - pivot.x, world.ty - pivot.y) > 1e-6)
      ) {
        const [dx, dy] = [world.tx - pivot.x, world.ty - pivot.y];
        const [cos, sin] = [detCos(angle), detSin(angle)];
        const moved = positionAt(
          start,
          pivot.x + dx * cos - dy * sin,
          pivot.y + dx * sin + dy * cos,
        );
        fields["x"] = moved.x;
        fields["y"] = moved.y;
      }
      if (!inherited.rotation) {
        const rotation = worldRotateToLocal(start, angle);
        if (rotation === null) {
          throw new Error(
            `[transform] entity "${start.id}" cannot represent world rotation under a non-uniform parent`,
          );
        }
        fields["rotation"] = rotation;
      }
      return Object.keys(fields).length > 0 ? [setFields(editor, start, fields)] : [];
    });
  }

  const cos = detCos(angle);
  const sin = detSin(angle);
  const rotDelta = mat2d.fromTRS(mat2d.identity(), 0, 0, angle, 1, 1);

  return runTopDownCommands(editor, ordered, firstCtx, {
    label: "rotation",
    allowPosCheck: ({ world }) =>
      ordered.length > 1 || Math.hypot(world.tx - pivot.x, world.ty - pivot.y) > 1e-6,
    targetViewport: ({ world }) => {
      const dx = world.tx - pivot.x;
      const dy = world.ty - pivot.y;
      return {
        pos: { x: pivot.x + dx * cos - dy * sin, y: pivot.y + dx * sin + dy * cos },
        linear: mat2d.multiply(mat2d.identity(), rotDelta, linearPart(world)),
      };
    },
    writeRot: true,
    writeScale: false,
    solveLinear: (start, docLinearParent, _proj, invProj) => {
      const rotated = rotateLinearWithParent(
        docLinearParent,
        invProj,
        start.world,
        start.local,
        angle,
      );
      if (rotated === null) {
        throw new Error(
          `[transform] entity "${start.id}" cannot represent world rotation under a non-uniform parent`,
        );
      }
      return { exactRot: rotated };
    },
  });
};

/** Each entity grows around its own origin, along its own axes. */
export const scaleCommands = (
  editor: EditorService,
  starts: readonly TransformStart[],
  factor: Vec2,
): CommandCall[] =>
  starts.map((start) =>
    setFields(editor, start, {
      scaleX: tidy(start.local.scaleX * factor.x, 4),
      scaleY: tidy(start.local.scaleY * factor.y, 4),
    }),
  );

/**
 * Scales and repositions all selected entities top-down in world space around `anchor`,
 * evaluating post-edit effective parent transforms across `Inherit2D` chains and camera projections.
 */
export const worldScaleCommands = (
  editor: EditorService,
  starts: readonly TransformStart[],
  anchor: Vec2,
  factor: Vec2,
): CommandCall[] => {
  const ordered = orderedStarts(starts);
  const firstCtx = ordered.map((s) => planContexts.get(s)).find((c) => c !== undefined);
  if (!firstCtx) {
    return ordered.flatMap((start): CommandCall[] => {
      const fields: Record<string, number> = {};
      if (!start.inherited.position) {
        const wx = anchor.x + (start.world.tx - anchor.x) * factor.x;
        const wy = anchor.y + (start.world.ty - anchor.y) * factor.y;
        const pos = positionAt(start, wx, wy);
        fields["x"] = pos.x;
        fields["y"] = pos.y;
      }
      if (!start.inherited.scale) {
        const scaled = worldScaleToLocal(start, factor.x, factor.y);
        if (!scaled) {
          throw new Error(
            `[transform] entity "${start.id}" cannot represent asymmetric world scale without shear`,
          );
        }
        fields["scaleX"] = scaled.scaleX;
        fields["scaleY"] = scaled.scaleY;
      }
      return Object.keys(fields).length > 0 ? [setFields(editor, start, fields)] : [];
    });
  }

  const scaleMat = { a: factor.x, b: 0, c: 0, d: factor.y, tx: 0, ty: 0 };
  const asymmetric = Math.abs(factor.x - factor.y) > 1e-8;

  return runTopDownCommands(editor, ordered, firstCtx, {
    label: "scale",
    allowPosCheck: () => true,
    targetViewport: (start) => {
      const ctx = planContexts.get(start) ?? firstCtx;
      const baseDoc = createDocEvaluator(ctx.resolved, new Map()).spacesFor(start.id, start.local);
      const renderedLinearParent = baseDoc
        ? mat2d.multiply(mat2d.identity(), linearPart(ctx.proj), baseDoc.linearParent)
        : start.linearParent;
      const baseViewport =
        asymmetric &&
        isWorldAxisAligned(start.world) &&
        invParentAxesOrthogonal(renderedLinearParent)
          ? snapsToWorldAxes(start.world)
          : linearPart(start.world);
      return {
        pos: {
          x: anchor.x + (start.world.tx - anchor.x) * factor.x,
          y: anchor.y + (start.world.ty - anchor.y) * factor.y,
        },
        linear: mat2d.multiply(mat2d.identity(), scaleMat, baseViewport),
      };
    },
    writeRot: false,
    writeScale: true,
    solveLinear: (start, docLinearParent, proj, invProj) => {
      const scaled = scaleLinearWithParent(
        docLinearParent,
        proj,
        invProj,
        start.world,
        start.local,
        factor.x,
        factor.y,
      );
      if (!scaled) {
        throw new Error(
          `[transform] entity "${start.id}" cannot represent asymmetric world scale without shear`,
        );
      }
      return { exactScale: scaled };
    },
  });
};
