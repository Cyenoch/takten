import type { CommandCall } from "@takten/commands";
import type { Mat2d, Vec2 } from "@takten/math";
import { own } from "@takten/scene";
import { Sprite } from "@takten/sprite";

import {
  canvasColor,
  commandGesture,
  toWorld,
  type Viewport,
  type ViewportInteraction,
} from "../../client/api";
import {
  ANCHOR_PLACES,
  dragAnchor,
  imageMatrix,
  isInvertible,
  placeInWorld,
  pointOnSprite,
  spriteSizeOf,
  type AnchorPlace,
  type SpriteSize,
} from "./model";

/** Pixels around a 9-place dot in which a click or hover hits it. */
const DOT_REACH = 7;
/** Pixels of pointer movement before a press turns into a drag. */
const DRAG_START = 3;
/** Crosshair arm length in screen pixels. */
const CROSS_ARM = 9;
const CROSS_RING = 4.5;
const DOT_RADIUS = 3;
const DOT_OVER = 4.5;

/** Crosshair inside a sprite frame, for the viewport tool bar. */
export const ANCHOR_ICON = {
  path: "M2.5 2.5h11v11h-11zM8 5.2v5.6M5.2 8h5.6M8 6.4a1.6 1.6 0 1 0 0 3.2 1.6 1.6 0 1 0 0-3.2z",
} as const;

interface Target {
  readonly id: string;
  readonly matrix: Mat2d;
  readonly size: SpriteSize;
  readonly anchor: Vec2;
}

const distance = (a: Vec2, b: Vec2) => Math.hypot(a.x - b.x, a.y - b.y);

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function currentTargets(viewport: Viewport): readonly Target[] {
  const open = viewport.editor.document;
  if (open.kind !== "ok" || open.live) return [];
  const { world } = viewport.app;
  return viewport.selection.flatMap((id): Target[] => {
    const entity = viewport.entity(id);
    const base = viewport.matrix(id);
    const fields = own(open.resolved.entities.get(id)?.components ?? {}, "Sprite");
    if (entity === undefined || !base || !fields) return [];
    const size = spriteSizeOf(viewport.app, entity);
    if (!size) return [];
    const flipX =
      fields["flipX"] !== undefined
        ? fields["flipX"] === true
        : world.getField(entity, Sprite, "flipX");
    const flipY =
      fields["flipY"] !== undefined
        ? fields["flipY"] === true
        : world.getField(entity, Sprite, "flipY");
    const matrix = imageMatrix(base, flipX, flipY);
    if (!isInvertible(matrix)) return [];
    const anchor = {
      x: numberOr(fields["anchorX"], 0.5),
      y: numberOr(fields["anchorY"], 0.5),
    };
    return [{ id, matrix, size, anchor }];
  });
}

function dotAt(target: Target, pointer: Vec2, pixel: number): AnchorPlace | null {
  const reach = DOT_REACH * pixel;
  let best: AnchorPlace | null = null;
  let bestDist = reach;
  for (const place of ANCHOR_PLACES) {
    const at = placeInWorld(target.matrix, target.size, target.anchor, place);
    const d = distance(at, pointer);
    if (d <= bestDist) {
      bestDist = d;
      best = place;
    }
  }
  return best;
}

function setAnchorCommand(
  file: string,
  entity: string,
  anchorX: number,
  anchorY: number,
): CommandCall {
  return {
    name: "component.set",
    input: { file, entity, component: "Sprite", fields: { anchorX, anchorY } },
  } as CommandCall;
}

function showAnchorTag(viewport: Viewport, id: string): void {
  viewport.showValues({
    entity: id,
    component: "Sprite",
    fields: ["anchorX", "anchorY"],
    at() {
      const box = viewport.box(id);
      return box && { x: box.rect.x + box.rect.width / 2, y: box.rect.y + box.rect.height };
    },
  });
}

/**
 * Drags the image of a selected Sprite while keeping its transform origin fixed. Snaps to the nine standard places and
 * to whole texture pixels unless Cmd/Ctrl is held.
 */
export function anchorTool(viewport: Viewport): ViewportInteraction {
  let over: Vec2 | null = null;
  let snap: { readonly id: string; readonly x: number | null; readonly y: number | null } | null =
    null;

  return {
    draw(draw) {
      const targets = currentTargets(viewport);
      if (targets.length === 0) return;
      const px = viewport.pixel;
      for (const target of targets) {
        const hovered = over ? dotAt(target, over, px) : null;
        // Guide lines while snapping to one of the nine places.
        if (snap?.id === target.id) {
          const { matrix, size, anchor } = target;
          const left = -anchor.x * size.width;
          const top = -anchor.y * size.height;
          if (snap.x !== null) {
            const a = toWorld(matrix, 0, top - 16 * px);
            const b = toWorld(matrix, 0, top + size.height + 16 * px);
            draw.line(a.x, a.y, b.x, b.y, { color: canvasColor.mark, width: 1.5 });
          }
          if (snap.y !== null) {
            const a = toWorld(matrix, left - 16 * px, 0);
            const b = toWorld(matrix, left + size.width + 16 * px, 0);
            draw.line(a.x, a.y, b.x, b.y, { color: canvasColor.mark, width: 1.5 });
          }
        }
        // Nine places on the sprite.
        for (const place of ANCHOR_PLACES) {
          const at = placeInWorld(target.matrix, target.size, target.anchor, place);
          const isActive =
            Math.abs(target.anchor.x - place.x) <= 1e-4 &&
            Math.abs(target.anchor.y - place.y) <= 1e-4;
          const isOver = hovered?.index === place.index;
          const radius = (isOver ? DOT_OVER : DOT_RADIUS) * px;
          const alpha = isOver || isActive ? 1 : 0.6;
          draw.circle(at.x, at.y, radius, { color: 0xffffff, alpha, fill: true });
          draw.circle(at.x, at.y, radius, { color: canvasColor.accent, alpha, width: 1.5 });
        }
        // Fixed origin crosshair.
        const { tx, ty } = target.matrix;
        const arm = CROSS_ARM * px;
        const ring = CROSS_RING * px;
        draw.line(tx - arm, ty, tx + arm, ty, { color: 0xffffff, width: 3.5 });
        draw.line(tx, ty - arm, tx, ty + arm, { color: 0xffffff, width: 3.5 });
        draw.circle(tx, ty, ring, { color: 0xffffff, fill: true });
        draw.line(tx - arm, ty, tx + arm, ty, { color: canvasColor.accent, width: 1.5 });
        draw.line(tx, ty - arm, tx, ty + arm, { color: canvasColor.accent, width: 1.5 });
        draw.circle(tx, ty, ring, { color: canvasColor.accent, width: 2 });
      }
    },
    press(pointer) {
      const targets = currentTargets(viewport);
      const { file } = viewport.editor.ui.state;
      if (targets.length === 0 || file === null) return null;
      const px = viewport.pixel;
      const margin = DOT_REACH * px;
      const hit = targets.find(
        (target) =>
          dotAt(target, pointer, px) !== null ||
          pointOnSprite(target.matrix, target.size, target.anchor, pointer, margin),
      );
      if (!hit) return null;
      const clickedPlace = dotAt(hit, pointer, px);
      const starts = targets.map((target) => ({ ...target }));
      let hasMoved = false;

      const gesture = commandGesture(viewport, "anchor.set", (to) => {
        snap = null;
        return starts.map((start) => {
          const next = dragAnchor({
            startAnchor: start.anchor,
            size: start.size,
            matrix: start.matrix,
            from: pointer,
            to,
            pixel: viewport.pixel,
            free: to.mod,
          });
          if (start.id === hit.id && (next.snapX !== null || next.snapY !== null)) {
            snap = { id: start.id, x: next.snapX, y: next.snapY };
          }
          return setAnchorCommand(file, start.id, next.anchorX, next.anchorY);
        });
      });

      return {
        move(to) {
          if (!hasMoved && distance(pointer, to) < DRAG_START * viewport.pixel) return;
          hasMoved = true;
          gesture.move(to);
          if (starts.length === 1) showAnchorTag(viewport, hit.id);
        },
        end(to) {
          snap = null;
          if (hasMoved) {
            gesture.end(to);
            return;
          }
          if (clickedPlace) {
            const commands = starts.map((start) =>
              setAnchorCommand(file, start.id, clickedPlace.x, clickedPlace.y),
            );
            void viewport.editor.runAll("anchor.set", commands);
            if (starts.length === 1) showAnchorTag(viewport, hit.id);
          }
        },
        cancel() {
          snap = null;
          gesture.cancel();
        },
      };
    },
    hover(pointer) {
      over = pointer;
      const targets = currentTargets(viewport);
      const px = viewport.pixel;
      for (const target of targets) {
        if (dotAt(target, pointer, px) !== null) return "pointer";
        if (pointOnSprite(target.matrix, target.size, target.anchor, pointer, DOT_REACH * px)) {
          return "grab";
        }
      }
      return null;
    },
    leave() {
      over = null;
    },
  };
}
