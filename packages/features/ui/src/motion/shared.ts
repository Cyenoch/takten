import type { Rect, Vec2 } from "@takten/math";

import type { Rgba } from "../color";
import {
  clampCornerRadii,
  drawnHeight,
  drawnRotation,
  drawnScaleX,
  drawnScaleY,
  drawnWidth,
  originInParent,
  screenRect,
  toLocal,
  writeLinearTransform,
  writeLocalAffine,
} from "../geometry";
import { markPaint, setConcealed, type PaintKey, type UiNode, type ViewLifetime } from "../node";
import { resolveTransition } from "../style";
import { removeTrack, send, trackOf, velocityOf, type Track } from "./track";

const PATH = [
  "dx",
  "dy",
  "dw",
  "dh",
  "zoom",
  "scaleX",
  "scaleY",
  "rotate",
  "skewX",
] as const satisfies readonly PaintKey[];
const FLIGHT_TRACKS = [...PATH, "opacity"] as const satisfies readonly PaintKey[];

interface ScreenLinear {
  readonly a: number;
  readonly b: number;
  readonly c: number;
  readonly d: number;
}

/** What an element looked like where it was. */
interface Look {
  readonly rect: Rect;
  readonly center: Vec2;
  readonly width: number;
  readonly height: number;
  readonly fontSize: number;
  readonly linear: ScreenLinear;
  readonly radiusTopLeft: number;
  readonly radiusTopRight: number;
  readonly radiusBottomRight: number;
  readonly radiusBottomLeft: number;
  readonly borderTopWidth: number;
  readonly borderRightWidth: number;
  readonly borderBottomWidth: number;
  readonly borderLeftWidth: number;
  readonly background: Rgba;
  readonly borderColor: Rgba;
  readonly opacity: number;
  readonly velocity: readonly number[];
}

export interface SharedSettleOptions {
  /** Keep previous holder visible while fading out in coordination with incoming target. */
  readonly crossfade?: boolean;
  /** Restore ownership without starting a flight across a timeline seek. */
  readonly immediate?: boolean;
}

function wrapAngle(rad: number): number {
  let a = (rad + Math.PI) % (2 * Math.PI);
  if (a < 0) a += 2 * Math.PI;
  return a - Math.PI;
}

const sharedAffineScratch = new Float64Array(6);

function screenLinear(node: UiNode, useTargets: boolean): ScreenLinear {
  let a = 1;
  let b = 0;
  let c = 0;
  let d = 1;
  for (let n: UiNode | null = node; n; n = n.parent) {
    const useTarget = useTargets && n === node;
    const sx = useTarget ? n.targets.scale * n.targets.scaleX * n.targets.zoom : drawnScaleX(n);
    const sy = useTarget ? n.targets.scale * n.targets.scaleY * n.targets.zoom : drawnScaleY(n);
    const rotate = useTarget ? n.targets.rotate + n.targets.shakeRotate : drawnRotation(n);
    const skew = useTarget ? n.targets.skewX : n.paint.skewX;
    writeLinearTransform(sx, sy, rotate, skew, sharedAffineScratch);
    const pa = sharedAffineScratch[0]!;
    const pb = sharedAffineScratch[1]!;
    const pc = sharedAffineScratch[2]!;
    const pd = sharedAffineScratch[3]!;
    const na = pa * a + pc * b;
    const nb = pb * a + pd * b;
    const nc = pa * c + pc * d;
    const nd = pb * c + pd * d;
    a = na;
    b = nb;
    c = nc;
    d = nd;
  }
  return { a, b, c, d };
}

function screenCenter(node: UiNode): Vec2 {
  const o = originInParent(node);
  let x = o.x + drawnWidth(node) * 0.5;
  let y = o.y + drawnHeight(node) * 0.5;
  for (let p = node.parent; p; p = p.parent) {
    const hasLinear = writeLocalAffine(p, sharedAffineScratch);
    const tx = sharedAffineScratch[4]!;
    const ty = sharedAffineScratch[5]!;
    if (!hasLinear) {
      x += tx;
      y += ty;
    } else {
      const nx = sharedAffineScratch[0]! * x + sharedAffineScratch[2]! * y + tx;
      const ny = sharedAffineScratch[1]! * x + sharedAffineScratch[3]! * y + ty;
      x = nx;
      y = ny;
    }
  }
  return { x, y };
}

function copyRgba(c: Rgba): Rgba {
  return [c[0], c[1], c[2], c[3]];
}

function lookOf(node: UiNode): Look {
  const { paint, targets } = node;
  const width = drawnWidth(node);
  const height = drawnHeight(node);
  const rDelta =
    paint.radiusTopLeft === targets.radiusTopLeft && paint.radius !== targets.radius
      ? paint.radius - targets.radius
      : 0;
  const [rTL, rTR, rBR, rBL] = clampCornerRadii(
    width,
    height,
    paint.radiusTopLeft + rDelta,
    paint.radiusTopRight + rDelta,
    paint.radiusBottomRight + rDelta,
    paint.radiusBottomLeft + rDelta,
  );
  const bDelta =
    paint.borderTopWidth === targets.borderTopWidth && paint.borderWidth !== targets.borderWidth
      ? paint.borderWidth - targets.borderWidth
      : 0;
  return {
    rect: screenRect(node),
    center: screenCenter(node),
    width,
    height,
    fontSize: node.inherited?.text.size ?? 0,
    linear: screenLinear(node, false),
    radiusTopLeft: rTL,
    radiusTopRight: rTR,
    radiusBottomRight: rBR,
    radiusBottomLeft: rBL,
    borderTopWidth: Math.max(0, paint.borderTopWidth + bDelta),
    borderRightWidth: Math.max(0, paint.borderRightWidth + bDelta),
    borderBottomWidth: Math.max(0, paint.borderBottomWidth + bDelta),
    borderLeftWidth: Math.max(0, paint.borderLeftWidth + bDelta),
    background: copyRgba(paint.background),
    borderColor: copyRgba(paint.borderColor),
    opacity: paint.opacity,
    velocity: PATH.map((key) => velocityOf(node, key)),
  };
}

/**
 * Elements with the same `sharedId` are one thing for the player. The newest one is shown; when that changes, it
 * starts from where the one before was.
 */
export class SharedElements {
  /** Still on the way; drawn above everything, because they belong to two screens at once. */
  readonly flying = new Set<UiNode>();
  /** In the tree, oldest first. */
  private readonly holders = new Map<string, UiNode[]>();
  /** The saved pose expires with its source, even if disposal interrupts a handoff. */
  private readonly shown = new Map<string, { readonly node: UiNode; origin?: Look }>();
  private readonly changed = new Set<string>();
  private readonly crossfades = new Map<
    UiNode,
    {
      readonly source: UiNode;
      readonly id: string;
      readonly sourceTargetOpacity: number;
      readonly fadeTrack: Track | undefined;
    }
  >();
  private readonly crossfadeTargets = new Map<UiNode, UiNode>();
  private readonly flightOpacityTarget = new Map<UiNode, number>();

  hasPending(): boolean {
    return this.changed.size > 0;
  }

  /** Drops remembered exit looks from a superseded timeline position before the next seek settle. */
  clearGone(): void {
    for (const id of this.changed) {
      const source = this.shown.get(id);
      if (source) source.origin = undefined;
    }
  }

  entered(node: UiNode, id: string): void {
    this.holders.set(id, [...(this.holders.get(id) ?? []), node]);
    this.changed.add(id);
  }

  left(node: UiNode, id: string): void {
    const source = this.shown.get(id);
    if (source?.node === node && node.styled && !node.lifetime?.discarded) {
      source.origin = lookOf(node);
    }
    this.cleanupCrossfadeForSource(node, true);
    this.cleanupCrossfadeForTarget(node);
    this.land(node);
    const rest = (this.holders.get(id) ?? []).filter((n) => n !== node);
    if (rest.length > 0) this.holders.set(id, rest);
    else this.holders.delete(id);
    this.changed.add(id);
  }

  /** A child may already have left and supplied an origin for the next frame. */
  discardView(lifetime: ViewLifetime): void {
    for (const id of this.changed) {
      if (this.shown.get(id)?.node.lifetime !== lifetime) continue;
      this.changed.delete(id);
      const next = this.holders.get(id)?.at(-1);
      if (next) {
        this.shown.set(id, { node: next });
        setConcealed(next, false);
      } else {
        this.shown.delete(id);
      }
    }
  }

  /** Resolve the new holders after layout and before drawing. */
  settle(options?: SharedSettleOptions): void {
    for (const id of this.changed) this.settleHolder(id, options);
  }

  /** Apply parent flights and their dependent anchors from the root down, in either departure order. */
  private settleParent(node: UiNode, options?: SharedSettleOptions): void {
    if (node.parent) this.settleParent(node.parent, options);
    const id = node.sharedId;
    if (id !== undefined && this.changed.has(id) && this.holders.get(id)?.at(-1) === node) {
      this.settleHolder(id, options);
    }
    if (node.follow && node.ui.followers.has(node)) node.ui.alignFollower(node);
  }

  private settleHolder(id: string, options?: SharedSettleOptions): void {
    const holders = this.holders.get(id);
    const now = holders?.at(-1);
    // A callback may have mounted a replacement that needs layout before a flight can begin.
    if (now && !now.styled) return;
    const source = this.shown.get(id);
    const before = source?.node;
    // Intermediate holders mounted in one update never become the visible source.
    if (holders && holders.length > 1) {
      for (const holder of holders) {
        if (holder !== now && holder !== before && !this.crossfadeTargets.has(holder)) {
          setConcealed(holder, true);
        }
      }
      if (this.holders.get(id) !== holders) return;
    }
    if (now === before || !now) {
      this.changed.delete(id);
      if (now === before) {
        if (source?.origin) {
          source.origin = undefined;
          setConcealed(source.node, false);
        }
        return;
      }
      // Without a successor it goes the way its `exit` says.
      if (before) {
        this.cleanupCrossfadeForTarget(before);
        this.cleanupCrossfadeForSource(before, true);
        setConcealed(before, false);
        this.land(before);
      }
      this.shown.delete(id);
      return;
    }
    if (this.crossfadeTargets.has(now)) this.cleanupCrossfadeForSource(now, false);
    if (before) this.cleanupCrossfadeForTarget(before);
    const from = options?.immediate || !source ? undefined : (source.origin ?? lookOf(source.node));
    const useCrossfade =
      options?.crossfade ??
      (now.crossfade ||
        (typeof now.resolved.transition === "object" && now.resolved.transition.crossfade) ||
        before?.crossfade ||
        false);
    const canCrossfade = Boolean(
      from && useCrossfade && before && !before.disposed && before.parent !== null,
    );
    if (before) {
      setConcealed(before, !canCrossfade);
      this.land(before);
    }
    // Cancelling the old control can move a parent or replace the destination altogether.
    if (from && now.parent && !now.ui.hasPendingStyleOrLayout)
      this.settleParent(now.parent, options);
    const latest = this.holders.get(id)?.at(-1);
    if (latest !== now) {
      setConcealed(now, true);
      if (before && latest === before) setConcealed(before, false);
      return;
    }
    // A release callback can dispose the source and transfer ownership to this same destination.
    if (this.shown.get(id) !== source) return;
    if (source && from && now.ui.hasPendingStyleOrLayout) {
      // Keep the source pose while the frame applies styles changed by cancellation.
      source.origin = from;
      return;
    }
    this.changed.delete(id);
    setConcealed(now, false);
    this.shown.set(id, { node: now });
    if (from) {
      const flew = this.fly(now, from, canCrossfade);
      if (canCrossfade && before) {
        if (flew) {
          const { transition = "spring" } = now.resolved;
          const motion = resolveTransition(transition, now.theme.current());
          const sourceTargetOpacity = before.targets.opacity;
          const fadeTrack = send(before, "opacity", 0, motion, {
            from: from.opacity,
          });
          this.crossfades.set(now, { source: before, id, sourceTargetOpacity, fadeTrack });
          this.crossfadeTargets.set(before, now);
        } else {
          setConcealed(before, true);
        }
      }
    }
  }

  /** Call it when everything has moved. */
  update(): void {
    if (this.flying.size === 0) return;
    for (const node of this.flying) {
      if (node.disposed || !FLIGHT_TRACKS.some((key) => trackOf(node, key))) {
        this.land(node);
        this.cleanupCrossfadeForTarget(node);
      }
    }
  }

  private land(node: UiNode): void {
    const deleted = this.flying.delete(node);
    const targetOpacity = this.flightOpacityTarget.get(node);
    if (targetOpacity !== undefined) {
      this.flightOpacityTarget.delete(node);
      if (
        !node.disposed &&
        trackOf(node, "opacity") === undefined &&
        node.targets.opacity === targetOpacity
      ) {
        node.paint.opacity = targetOpacity;
        markPaint(node);
      }
    }
    if (deleted && node.parent) markPaint(node.parent);
  }

  private cleanupCrossfadeForSource(source: UiNode, restoreOpacity: boolean): void {
    const target = this.crossfadeTargets.get(source);
    if (target === undefined) return;
    const pair = this.crossfades.get(target);
    this.crossfades.delete(target);
    this.crossfadeTargets.delete(source);
    if (!pair) return;

    const tr = trackOf(source, "opacity");
    // Preserve newer authored opacity tracks; only tear down the crossfade-owned track.
    const ownsTrack = pair.fadeTrack !== undefined && tr === pair.fadeTrack;
    const completedOwned =
      pair.fadeTrack !== undefined &&
      tr === undefined &&
      source.targets.opacity === 0 &&
      source.sources.animated?.opacity === undefined;
    if (ownsTrack) removeTrack(source, tr, false, false, false);
    if ((ownsTrack || completedOwned) && !source.disposed) {
      source.targets.opacity = pair.sourceTargetOpacity;
      if (restoreOpacity) {
        source.paint.opacity = pair.sourceTargetOpacity;
        markPaint(source);
      }
    }
  }

  private cleanupCrossfadeForTarget(target: UiNode): void {
    const pair = this.crossfades.get(target);
    if (pair === undefined) return;
    this.crossfades.delete(target);
    this.crossfadeTargets.delete(pair.source);
    const { source, id, sourceTargetOpacity, fadeTrack } = pair;
    const tr = trackOf(source, "opacity");
    const ownsTrack = fadeTrack !== undefined && tr === fadeTrack;
    const completedOwned =
      fadeTrack !== undefined &&
      tr === undefined &&
      source.targets.opacity === 0 &&
      source.sources.animated?.opacity === undefined;
    if (ownsTrack) removeTrack(source, tr, false, false, false);
    if (!source.disposed) {
      if (ownsTrack || completedOwned) {
        source.targets.opacity = sourceTargetOpacity;
        source.paint.opacity = sourceTargetOpacity;
        markPaint(source);
      }
      if (this.shown.get(id)?.node !== source) setConcealed(source, true);
    }
  }

  private fly(node: UiNode, from: Look, fadeFromZero: boolean): boolean {
    const { parent, box, paint, targets } = node;
    if (!parent) return false;
    const P = screenLinear(parent, false);
    const detP = P.a * P.d - P.b * P.c;
    if (Math.abs(detP) < 1e-8) return false;
    const invDet = 1 / detP;
    const ia = P.d * invDet;
    const ib = -P.b * invDet;
    const ic = -P.c * invDet;
    const id = P.a * invDet;

    const exX = from.linear.a * from.width;
    const exY = from.linear.b * from.width;
    const eyX = from.linear.c * from.height;
    const eyY = from.linear.d * from.height;
    const ux = ia * exX + ic * exY;
    const uy = ib * exX + id * exY;
    const vx = ia * eyX + ic * eyY;
    const vy = ib * eyX + id * eyY;
    const lenU = Math.hypot(ux, uy);
    const lenV = Math.hypot(vx, vy);
    const cross = ux * vy - uy * vx;
    if (!(lenU > 1e-6 && lenV > 1e-6 && Math.abs(cross) > 1e-8)) return false;

    const scaleZoom = targets.scale * targets.zoom;
    const targetSX = scaleZoom * targets.scaleX;
    const targetSY = scaleZoom * targets.scaleY;
    if (!(Math.abs(targetSX) > 1e-6 && Math.abs(targetSY) > 1e-6)) return false;
    const targetRot = targets.rotate + targets.shakeRotate;

    let signX: number;
    let signY: number;
    if (cross > 0) {
      const rotPos = Math.atan2(uy, ux);
      const rotNeg = Math.atan2(-uy, -ux);
      if (targetSX > 0 && targetSY > 0) {
        signX = 1;
        signY = 1;
      } else if (targetSX < 0 && targetSY < 0) {
        signX = -1;
        signY = -1;
      } else if (
        Math.abs(wrapAngle(rotPos - targetRot)) <= Math.abs(wrapAngle(rotNeg - targetRot))
      ) {
        signX = 1;
        signY = 1;
      } else {
        signX = -1;
        signY = -1;
      }
    } else {
      const rotNegX = Math.atan2(-uy, -ux);
      const rotNegY = Math.atan2(uy, ux);
      if (targetSX < 0 && targetSY > 0) {
        signX = -1;
        signY = 1;
      } else if (targetSX > 0 && targetSY < 0) {
        signX = 1;
        signY = -1;
      } else if (
        Math.abs(wrapAngle(rotNegX - targetRot)) <= Math.abs(wrapAngle(rotNegY - targetRot))
      ) {
        signX = -1;
        signY = 1;
      } else {
        signX = 1;
        signY = -1;
      }
    }

    const rawRot = Math.atan2(uy * signX, ux * signX);
    const startRot = targetRot + wrapAngle(rawRot - targetRot);
    const col1Angle = Math.atan2(vy * signY, vx * signY) - Math.PI * 0.5;
    const startSkewX = wrapAngle(startRot - col1Angle);
    const signZoom = Math.sign(scaleZoom) || 1;
    const startScaleX = signX * signZoom * Math.abs(targets.scaleX);
    const startScaleY = signY * signZoom * Math.abs(targets.scaleY);

    const { transition = "spring" } = node.resolved;
    const motion = resolveTransition(transition, node.theme.current());
    if (node.text) {
      // Skip text flight when axis orientation flips across source and destination.
      if (signX !== Math.sign(targetSX) || signY !== Math.sign(targetSY)) return false;
      const fromSx = from.width > 0 ? lenU / from.width : 0;
      const fromSy = from.height > 0 ? lenV / from.height : 0;
      if (!(fromSx > 0 && fromSy > 0)) return false;
      const ownSize = node.inherited?.text.size ?? 0;
      const hasSizes = ownSize > 0 && from.fontSize > 0;
      // Letters grow, from the side they are aligned to. A box gets another size, so its border and corners keep theirs.
      const fontRatio = hasSizes ? from.fontSize / ownSize : 1;
      const startSX = signX * fromSx * fontRatio;
      const startSY = signY * fromSy * fontRatio;
      const side = { start: 0, center: 0.5, end: 1 }[node.inherited?.textAlign ?? "start"];
      const localAnchorX = (side - 0.5) * from.width;
      const localAnchorY = -0.5 * from.height;
      const anchorScreenX =
        from.center.x + from.linear.a * localAnchorX + from.linear.c * localAnchorY;
      const anchorScreenY =
        from.center.y + from.linear.b * localAnchorX + from.linear.d * localAnchorY;
      const anchor = toLocal(parent, anchorScreenX, anchorScreenY);
      if (!Number.isFinite(anchor.x) || !Number.isFinite(anchor.y)) return false;
      // It does not also come in the way its `enter` says.
      for (let i = node.tracks.length - 1; i >= 0; i--) {
        const track = node.tracks[i]!;
        if (!track.run) removeTrack(node, track, true);
      }
      const destLocalAnchorX = (side - 0.5) * box.width;
      const destLocalAnchorY = -0.5 * box.height;
      writeLinearTransform(startSX, startSY, startRot, startSkewX, sharedAffineScratch);
      const ox =
        sharedAffineScratch[0]! * destLocalAnchorX + sharedAffineScratch[2]! * destLocalAnchorY;
      const oy =
        sharedAffineScratch[1]! * destLocalAnchorX + sharedAffineScratch[3]! * destLocalAnchorY;
      const origin = originInParent(node);
      const restOriginX = origin.x - paint.dx;
      const restOriginY = origin.y - paint.dy;
      const path = [
        anchor.x - ox - box.width * 0.5 - restOriginX,
        anchor.y - oy - box.height * 0.5 - restOriginY,
        0,
        0,
        targets.zoom * fontRatio,
        (signX * fromSx) / scaleZoom,
        (signY * fromSy) / scaleZoom,
        startRot - targets.shakeRotate,
        startSkewX,
      ] as const;
      for (let i = 0; i < PATH.length; i++) {
        send(node, PATH[i]!, targets[PATH[i]!], motion, {
          from: path[i],
          velocity: from.velocity[i],
        });
      }
    } else {
      const probe = toLocal(parent, from.center.x, from.center.y);
      if (!Number.isFinite(probe.x) || !Number.isFinite(probe.y)) return false;
      // It does not also come in the way its `enter` says.
      for (let i = node.tracks.length - 1; i >= 0; i--) {
        const track = node.tracks[i]!;
        if (!track.run) removeTrack(node, track, true);
      }
      const origin = originInParent(node);
      const restOriginX = origin.x - paint.dx;
      const restOriginY = origin.y - paint.dy;
      const w = lenU / Math.abs(targetSX);
      const h = lenV / Math.abs(targetSY);
      const path = [
        probe.x - w * 0.5 - restOriginX,
        probe.y - h * 0.5 - restOriginY,
        w - box.width,
        h - box.height,
        targets.zoom,
        startScaleX,
        startScaleY,
        startRot - targets.shakeRotate,
        startSkewX,
      ] as const;
      for (let i = 0; i < PATH.length; i++) {
        send(node, PATH[i]!, targets[PATH[i]!], motion, {
          from: path[i],
          velocity: from.velocity[i],
        });
      }
    }

    const [toRTL, toRTR, toRBR, toRBL] = clampCornerRadii(
      box.width,
      box.height,
      targets.radiusTopLeft,
      targets.radiusTopRight,
      targets.radiusBottomRight,
      targets.radiusBottomLeft,
    );
    send(node, "radius", toRTL, motion, { from: from.radiusTopLeft });
    send(node, "radiusTopLeft", toRTL, motion, { from: from.radiusTopLeft });
    send(node, "radiusTopRight", toRTR, motion, { from: from.radiusTopRight });
    send(node, "radiusBottomRight", toRBR, motion, {
      from: from.radiusBottomRight,
    });
    send(node, "radiusBottomLeft", toRBL, motion, {
      from: from.radiusBottomLeft,
    });
    send(node, "borderWidth", targets.borderWidth, motion, {
      from: from.borderTopWidth,
    });
    send(node, "borderTopWidth", targets.borderTopWidth, motion, {
      from: from.borderTopWidth,
    });
    send(node, "borderRightWidth", targets.borderRightWidth, motion, {
      from: from.borderRightWidth,
    });
    send(node, "borderBottomWidth", targets.borderBottomWidth, motion, {
      from: from.borderBottomWidth,
    });
    send(node, "borderLeftWidth", targets.borderLeftWidth, motion, {
      from: from.borderLeftWidth,
    });
    send(node, "background", targets.background, motion, {
      from: from.background,
    });
    send(node, "borderColor", targets.borderColor, motion, {
      from: from.borderColor,
    });
    const existingOpacity = trackOf(node, "opacity");
    if (!existingOpacity?.run && node.sources.animated?.opacity === undefined) {
      this.flightOpacityTarget.set(node, targets.opacity);
      send(node, "opacity", targets.opacity, motion, {
        from: fadeFromZero ? 0 : from.opacity,
      });
    }
    if (!FLIGHT_TRACKS.some((key) => trackOf(node, key))) {
      this.land(node);
      return false;
    }
    this.flying.add(node);
    markPaint(parent);
    return true;
  }
}
