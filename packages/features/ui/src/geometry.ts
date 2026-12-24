import { rectContains, v2, type Rect, type Vec2 } from "@takten/math";

import { isOrphanedSeatOverlay } from "./multiFocus";
import { isInside, type UiNode } from "./node";

/** Size as drawn, which differs from the box while a layout transition runs. */
export const drawnWidth = (node: UiNode): number => Math.max(0, node.box.width + node.paint.dw);
export const drawnHeight = (node: UiNode): number => Math.max(0, node.box.height + node.paint.dh);

/** Horizontal scale factor as drawn, combining `scale`, `scaleX`, and `zoom`. */
export const drawnScaleX = ({ paint }: UiNode): number => paint.scale * paint.scaleX * paint.zoom;
/** Vertical scale factor as drawn, combining `scale`, `scaleY`, and `zoom`. */
export const drawnScaleY = ({ paint }: UiNode): number => paint.scale * paint.scaleY * paint.zoom;

export const drawnScale = (node: UiNode): number =>
  Math.max(Math.abs(drawnScaleX(node)), Math.abs(drawnScaleY(node)));
export const drawnRotation = ({ paint }: UiNode): number => paint.rotate + paint.shakeRotate;

/** Where the top-left corner is in the parent, before scaling and turning around the centre. */
export function originInParent(node: UiNode): Vec2 {
  const { box, paint, parent } = node;
  return {
    x: box.x + paint.x + paint.dx + paint.shakeX - (parent?.scrollX ?? 0),
    y: box.y + paint.y + paint.dy + paint.shakeY - (parent?.scrollY ?? 0),
  };
}

/** Clamps CSS corner radii so adjacent corners never exceed box dimensions. */
export function clampCornerRadii(
  w: number,
  h: number,
  tl: number,
  tr: number,
  br: number,
  bl: number,
): readonly [number, number, number, number] {
  const cTl = Math.max(0, tl);
  const cTr = Math.max(0, tr);
  const cBr = Math.max(0, br);
  const cBl = Math.max(0, bl);
  if (cTl === 0 && cTr === 0 && cBr === 0 && cBl === 0) return [0, 0, 0, 0];
  const fTop = cTl + cTr > 0 ? Math.min(1, w / (cTl + cTr)) : 1;
  const fBot = cBl + cBr > 0 ? Math.min(1, w / (cBl + cBr)) : 1;
  const fLeft = cTl + cBl > 0 ? Math.min(1, h / (cTl + cBl)) : 1;
  const fRight = cTr + cBr > 0 ? Math.min(1, h / (cTr + cBr)) : 1;
  const f = Math.min(fTop, fBot, fLeft, fRight);
  return [cTl * f, cTr * f, cBr * f, cBl * f];
}

const affineScratch = new Float64Array(6);

/** Writes the 2×2 linear part `[a, b, c, d]` of a UI transform (`scale`, `rotate`, `skewX`) into `out[0..3]`. */
export function writeLinearTransform(
  sx: number,
  sy: number,
  rotate: number,
  skewX: number,
  out: Float64Array,
): void {
  if (sx === 1 && sy === 1 && rotate === 0 && skewX === 0) {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    return;
  }
  const cos = rotate === 0 ? 1 : Math.cos(rotate);
  const sin = rotate === 0 ? 0 : Math.sin(rotate);
  const cSin = skewX === 0 ? sin : Math.sin(rotate - skewX);
  const cCos = skewX === 0 ? cos : Math.cos(rotate - skewX);
  out[0] = sx * cos;
  out[1] = sx * sin;
  out[2] = -sy * cSin;
  out[3] = sy * cCos;
}

/**
 * Writes the 2D local-to-parent affine `[a, b, c, d, tx, ty]` of `node` into `out` (zero allocation).
 * Returns `false` when the transform is a pure translation (`a=1, b=0, c=0, d=1`), `true` otherwise.
 */
export function writeLocalAffine(
  node: UiNode,
  out: Float64Array,
  snap?: (v: number) => number,
): boolean {
  const { box, paint, parent } = node;
  const ox = box.x + paint.x + paint.dx + paint.shakeX - (parent?.scrollX ?? 0);
  const oy = box.y + paint.y + paint.dy + paint.shakeY - (parent?.scrollY ?? 0);
  const x = snap ? snap(ox) : ox;
  const y = snap ? snap(oy) : oy;
  const sx = drawnScaleX(node);
  const sy = drawnScaleY(node);
  const rotate = drawnRotation(node);
  const skew = paint.skewX;
  if (sx === 1 && sy === 1 && rotate === 0 && skew === 0) {
    out[0] = 1;
    out[1] = 0;
    out[2] = 0;
    out[3] = 1;
    out[4] = x;
    out[5] = y;
    return false;
  }
  writeLinearTransform(sx, sy, rotate, skew, out);
  const a = out[0]!;
  const b = out[1]!;
  const c = out[2]!;
  const d = out[3]!;
  const cx = (snap ? snap(ox + drawnWidth(node)) - x : drawnWidth(node)) * 0.5;
  const cy = (snap ? snap(oy + drawnHeight(node)) - y : drawnHeight(node)) * 0.5;
  out[4] = x + cx - a * cx - c * cy;
  out[5] = y + cy - b * cx - d * cy;
  return true;
}

export function toParent(node: UiNode, p: Readonly<Vec2>): Vec2 {
  if (!writeLocalAffine(node, affineScratch)) {
    return { x: p.x + affineScratch[4]!, y: p.y + affineScratch[5]! };
  }
  const a = affineScratch[0]!;
  const b = affineScratch[1]!;
  const c = affineScratch[2]!;
  const d = affineScratch[3]!;
  return {
    x: a * p.x + c * p.y + affineScratch[4]!,
    y: b * p.x + d * p.y + affineScratch[5]!,
  };
}

function fromParentInto(node: UiNode, px: number, py: number, out: Vec2): boolean {
  if (!writeLocalAffine(node, affineScratch)) {
    out.x = px - affineScratch[4]!;
    out.y = py - affineScratch[5]!;
    return true;
  }
  const a = affineScratch[0]!;
  const b = affineScratch[1]!;
  const c = affineScratch[2]!;
  const d = affineScratch[3]!;
  const det = a * d - b * c;
  if (Math.abs(det) < 1e-8) return false;
  const invDet = 1 / det;
  const ux = px - affineScratch[4]!;
  const uy = py - affineScratch[5]!;
  out.x = (d * ux - c * uy) * invDet;
  out.y = (-b * ux + a * uy) * invDet;
  return true;
}

function fromParent(node: UiNode, p: Readonly<Vec2>): Vec2 | undefined {
  const out = { x: 0, y: 0 };
  return fromParentInto(node, p.x, p.y, out) ? out : undefined;
}

function toLocalInto(node: UiNode, x: number, y: number, out: Vec2): boolean {
  if (node.parent) {
    if (!toLocalInto(node.parent, x, y, out)) return false;
    return fromParentInto(node, out.x, out.y, out);
  }
  return fromParentInto(node, x, y, out);
}

/** Positive magnitude of the composed linear transform from `node` to the screen. */
export function screenScale(node: UiNode): number {
  let a = 1;
  let b = 0;
  let c = 0;
  let d = 1;
  for (let n: UiNode | null = node; n; n = n.parent) {
    writeLinearTransform(
      drawnScaleX(n),
      drawnScaleY(n),
      drawnRotation(n),
      n.paint.skewX,
      affineScratch,
    );
    const pa = affineScratch[0]!;
    const pb = affineScratch[1]!;
    const pc = affineScratch[2]!;
    const pd = affineScratch[3]!;
    const na = pa * a + pc * b;
    const nb = pb * a + pd * b;
    const nc = pa * c + pc * d;
    const nd = pb * c + pd * d;
    a = na;
    b = nb;
    c = nc;
    d = nd;
  }
  return Math.max(Math.hypot(a, b), Math.hypot(c, d));
}

/** A point of the screen, in UI units, as a position inside the node. */
export function toLocal(node: UiNode, x: number, y: number): Vec2 {
  const outer = node.parent ? toLocal(node.parent, x, y) : { x, y };
  return fromParent(node, outer) ?? { x: Number.NaN, y: Number.NaN };
}

function boundsOf(corners: readonly Vec2[]): Rect {
  const xs = corners.map((p) => p.x);
  const ys = corners.map((p) => p.y);
  const x = Math.min(...xs);
  const y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

/** The box around `node` in an ancestor `space`'s local coordinates (before `space`'s own transform). */
export function localRect(node: UiNode, space: UiNode): Rect {
  let corners: Vec2[] = [
    { x: 0, y: 0 },
    { x: drawnWidth(node), y: 0 },
    { x: drawnWidth(node), y: drawnHeight(node) },
    { x: 0, y: drawnHeight(node) },
  ];
  for (let n: UiNode | null = node; n && n !== space; n = n.parent) {
    const at = n;
    corners = corners.map((p) => toParent(at, p));
  }
  return boundsOf(corners);
}

/** The box around a part of the node, on the screen; written into `out` when given, so nothing is allocated. */
export function screenRect(node: UiNode, part?: Rect, out?: MutableRect): Rect {
  let x0 = part ? part.x : 0;
  let y0 = part ? part.y : 0;
  const w = part ? part.width : drawnWidth(node);
  const h = part ? part.height : drawnHeight(node);
  let x1 = x0 + w;
  let y1 = y0;
  let x2 = x0 + w;
  let y2 = y0 + h;
  let x3 = x0;
  let y3 = y0 + h;
  for (let n: UiNode | null = node; n; n = n.parent) {
    const hasLinear = writeLocalAffine(n, affineScratch);
    const tx = affineScratch[4]!;
    const ty = affineScratch[5]!;
    if (!hasLinear) {
      x0 += tx;
      y0 += ty;
      x1 += tx;
      y1 += ty;
      x2 += tx;
      y2 += ty;
      x3 += tx;
      y3 += ty;
    } else {
      const a = affineScratch[0]!;
      const b = affineScratch[1]!;
      const c = affineScratch[2]!;
      const d = affineScratch[3]!;
      const nx0 = a * x0 + c * y0 + tx;
      const ny0 = b * x0 + d * y0 + ty;
      const nx1 = a * x1 + c * y1 + tx;
      const ny1 = b * x1 + d * y1 + ty;
      const nx2 = a * x2 + c * y2 + tx;
      const ny2 = b * x2 + d * y2 + ty;
      const nx3 = a * x3 + c * y3 + tx;
      const ny3 = b * x3 + d * y3 + ty;
      x0 = nx0;
      y0 = ny0;
      x1 = nx1;
      y1 = ny1;
      x2 = nx2;
      y2 = ny2;
      x3 = nx3;
      y3 = ny3;
    }
  }
  const minX = Math.min(x0, x1, x2, x3);
  const minY = Math.min(y0, y1, y2, y3);
  const width = Math.max(x0, x1, x2, x3) - minX;
  const height = Math.max(y0, y1, y2, y3) - minY;
  if (!out) return { x: minX, y: minY, width, height };
  out.x = minX;
  out.y = minY;
  out.width = width;
  out.height = height;
  return out;
}

export interface MutableRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export function intersect(a: Rect, b: Rect): Rect | undefined {
  const x = Math.max(a.x, b.x);
  const y = Math.max(a.y, b.y);
  const width = Math.min(a.x + a.width, b.x + b.width) - x;
  const height = Math.min(a.y + a.height, b.y + b.height) - y;
  return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

export const centerOf = (r: Rect): Vec2 => v2.vec2(r.x + r.width / 2, r.y + r.height / 2);

const grown = (node: UiNode, by: number): Rect => ({
  x: -by,
  y: -by,
  width: drawnWidth(node) + 2 * by,
  height: drawnHeight(node) + 2 * by,
});

export function contains(node: UiNode, x: number, y: number, slop = node.hitSlop): boolean {
  const p = toLocal(node, x, y);
  return rectContains(grown(node, slop), p.x, p.y);
}

/** Whether touches and clicks on the node itself do something, or must not reach what is behind. */
export function reacts(node: UiNode): boolean {
  const { on } = node;
  return (
    node.hit === "block" ||
    node.focusable !== false ||
    Boolean(
      on.onPress ??
      on.onPressStart ??
      on.onLongPress ??
      on.onPointerDown ??
      on.onPointerMove ??
      on.onPointerUp ??
      on.onHoverChange ??
      node.sources.hover,
    )
  );
}

const containsLocal = (node: UiNode, lx: number, ly: number, by: number): boolean =>
  lx >= -by && ly >= -by && lx < drawnWidth(node) + by && ly < drawnHeight(node) + by;

function containsClippedLocal(node: UiNode, lx: number, ly: number): boolean {
  const w = drawnWidth(node);
  const h = drawnHeight(node);
  if (lx < 0 || ly < 0 || lx >= w || ly >= h) return false;
  const { paint, targets } = node;
  const delta =
    paint.radiusTopLeft === targets.radiusTopLeft && paint.radius !== targets.radius
      ? paint.radius - targets.radius
      : 0;
  const tlRaw = Math.max(0, paint.radiusTopLeft + delta);
  const trRaw = Math.max(0, paint.radiusTopRight + delta);
  const brRaw = Math.max(0, paint.radiusBottomRight + delta);
  const blRaw = Math.max(0, paint.radiusBottomLeft + delta);
  if (tlRaw === 0 && trRaw === 0 && brRaw === 0 && blRaw === 0) return true;
  const fTop = tlRaw + trRaw > 0 ? Math.min(1, w / (tlRaw + trRaw)) : 1;
  const fBot = blRaw + brRaw > 0 ? Math.min(1, w / (blRaw + brRaw)) : 1;
  const fLeft = tlRaw + blRaw > 0 ? Math.min(1, h / (tlRaw + blRaw)) : 1;
  const fRight = trRaw + brRaw > 0 ? Math.min(1, h / (trRaw + brRaw)) : 1;
  const f = Math.min(fTop, fBot, fLeft, fRight);
  const tl = tlRaw * f;
  const tr = trRaw * f;
  const br = brRaw * f;
  const bl = blRaw * f;
  if (tl > 0 && lx < tl && ly < tl) {
    const dx = tl - lx;
    const dy = tl - ly;
    if (dx * dx + dy * dy > tl * tl) return false;
  }
  if (tr > 0 && lx > w - tr && ly < tr) {
    const dx = lx - (w - tr);
    const dy = tr - ly;
    if (dx * dx + dy * dy > tr * tr) return false;
  }
  if (br > 0 && lx > w - br && ly > h - br) {
    const dx = lx - (w - br);
    const dy = ly - (h - br);
    if (dx * dx + dy * dy > br * br) return false;
  }
  if (bl > 0 && lx < bl && ly > h - bl) {
    const dx = bl - lx;
    const dy = ly - (h - bl);
    if (dx * dx + dy * dy > bl * bl) return false;
  }
  return true;
}

const hitScratch: Vec2 = { x: 0, y: 0 };
const flyingLocalScratch: Vec2 = { x: 0, y: 0 };
const flyingScratch: UiNode[] = [];

function canHitAncestors(node: UiNode, allowsSubtree?: (node: UiNode) => boolean): boolean {
  for (let n: UiNode | null = node.parent; n; n = n.parent) {
    if (
      n.disposed ||
      n.concealed ||
      isOrphanedSeatOverlay(n) ||
      n.hit === "ignoreAll" ||
      !n.styled ||
      n.layout.display === "none" ||
      n.ui.leaving.has(n) ||
      (allowsSubtree && !allowsSubtree(n))
    ) {
      return false;
    }
  }
  return true;
}

function hitTestTree(
  node: UiNode,
  x: number,
  y: number,
  accepts: (node: UiNode) => boolean,
  liftedRoot: UiNode | undefined,
  allowsSubtree?: (node: UiNode) => boolean,
  blockedUntil?: UiNode,
): UiNode | undefined {
  if (
    node.disposed ||
    node.concealed ||
    isOrphanedSeatOverlay(node) ||
    node.hit === "ignoreAll" ||
    !node.styled ||
    node.layout.display === "none" ||
    (allowsSubtree && !allowsSubtree(node))
  ) {
    return undefined;
  }
  if (!fromParentInto(node, x, y, hitScratch)) return undefined;
  const lx = hitScratch.x;
  const ly = hitScratch.y;
  if (node.clip && !containsClippedLocal(node, lx, ly)) return undefined;
  const { painted, ui } = node;
  const seat = ui.attachedMultiFocus?.channelAtScope(node);
  const top = seat?.focus.scope?.node;
  const activeOverlay = top === node && seat?.scope !== node;
  const blockedBase = seat?.scope === node && top !== node;
  const blocked = top ?? blockedUntil;
  const blockChildrenUntil = blocked === node ? undefined : blocked;
  for (let i = painted.length - 1; i >= 0; i--) {
    const child = painted[i] as UiNode;
    // On its way out it is only a picture. Lifted subtrees are hit-tested in overlay order.
    if (ui.leaving.has(child) || (child !== liftedRoot && ui.shared.flying.has(child))) continue;
    const found = hitTestTree(
      child,
      lx,
      ly,
      accepts,
      liftedRoot,
      allowsSubtree,
      blockChildrenUntil,
    );
    if (found) return found;
  }
  if (
    !blockedBase &&
    (node.hit === "ignoreSelf" ||
      blockChildrenUntil !== undefined ||
      !(accepts(node) || activeOverlay))
  )
    return undefined;
  return containsLocal(node, lx, ly, node.hitSlop) ? node : undefined;
}

/** A lifted subtree can start below a seat's scope without traversing it first. */
function blockedUntilFor(node: UiNode): UiNode | undefined {
  const top =
    node.parent && node.ui.attachedMultiFocus?.channelForNode(node.parent)?.focus.scope?.node;
  return top && !isInside(node, top) ? top : undefined;
}

/** The frontmost node at a position given in the coordinates of the node's parent. */
export function hitTest(
  node: UiNode,
  x: number,
  y: number,
  accepts: (node: UiNode) => boolean = reacts,
  allowsSubtree?: (node: UiNode) => boolean,
): UiNode | undefined {
  const { shared, root } = node.ui;
  if (node === root && shared.flying.size > 0) {
    let count = 0;
    for (const flyNode of shared.flying) flyingScratch[count++] = flyNode;
    flyingScratch.length = count;
    try {
      for (let i = count - 1; i >= 0; i--) {
        const flyNode = flyingScratch[i]!;
        if (flyNode.ui.leaving.has(flyNode) || !canHitAncestors(flyNode, allowsSubtree)) continue;
        if (flyNode.parent) {
          if (!toLocalInto(flyNode.parent, x, y, flyingLocalScratch)) continue;
        } else {
          flyingLocalScratch.x = x;
          flyingLocalScratch.y = y;
        }
        const found = hitTestTree(
          flyNode,
          flyingLocalScratch.x,
          flyingLocalScratch.y,
          accepts,
          flyNode,
          allowsSubtree,
          blockedUntilFor(flyNode),
        );
        if (found) return found;
      }
    } finally {
      flyingScratch.length = 0;
    }
  }
  return hitTestTree(node, x, y, accepts, undefined, allowsSubtree, blockedUntilFor(node));
}
