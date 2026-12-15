import type { Side, Target } from "./model";

export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
}

/** Where everything is while a panel is dragged. */
export interface Places {
  readonly canvas: Box;
  readonly groups: readonly {
    readonly side: Side;
    readonly index: number;
    readonly box: Box;
    readonly head: Box | null;
    /** Visible tab strip viewport clipped before trailing action controls (`end`). */
    readonly list?: Box | null;
    readonly tabs: readonly { readonly id: string; readonly box: Box }[];
  }[];
  readonly strips: readonly { readonly side: Side; readonly box: Box }[];
}

export type Drop =
  | { readonly kind: "area"; readonly target: Target; readonly box: Box }
  | {
      readonly kind: "tab";
      readonly target: {
        readonly side: Side;
        readonly group: number;
        readonly as: "tab";
        readonly before?: string;
      };
      readonly box: Box;
    };

/** The part of a group at each end that puts the panel next to it instead of into it. */
const BESIDE = 0.25;
/** How far the edges of the canvas reach into it. */
const EDGE = { part: 0.25, most: 160 };

const isIn = (x: number, y: number, box: Box) =>
  x >= box.left && x < box.left + box.width && y >= box.top && y < box.top + box.height;

function half(box: Box, side: Side, end: boolean): Box {
  if (side === "bottom") {
    const width = box.width / 2;
    return { ...box, width, left: box.left + (end ? width : 0) };
  }
  const height = box.height / 2;
  return { ...box, height, top: box.top + (end ? height : 0) };
}

function edge({ left, top, width, height }: Box, side: Side): Box {
  const across = Math.min(EDGE.most, (side === "bottom" ? height : width) * EDGE.part);
  if (side === "left") return { left, top, width: across, height };
  if (side === "right") return { left: left + width - across, top, width: across, height };
  return { left, top: top + height - across, width, height: across };
}

/** What happens to a panel that is let go here; null if nothing does. */
export function dropAt(
  x: number,
  y: number,
  { canvas, groups, strips }: Places,
  draggedId?: string,
): Drop | null {
  const group = groups.find(({ box }) => isIn(x, y, box));
  if (group) {
    const { side, index, box, head, tabs } = group;
    if (head && isIn(x, y, head)) {
      if (draggedId !== undefined && tabs.length === 1 && tabs[0]?.id === draggedId) {
        return null;
      }
      const clip = group.list ?? head;
      const clipLeft = clip.left;
      const clipRight = clip.left + clip.width;
      const visible = tabs.flatMap((tab, tabIndex) => {
        const left = Math.max(tab.box.left, clipLeft);
        const right = Math.min(tab.box.left + tab.box.width, clipRight);
        return right > left ? [{ id: tab.id, index: tabIndex, left, right }] : [];
      });
      const nextVisible = visible.find((tab) => (tab.left + tab.right) / 2 > x);
      const lastVisible = visible.at(-1);
      const insertIndex = nextVisible
        ? nextVisible.index
        : lastVisible
          ? lastVisible.index + 1
          : tabs.length;
      const next = tabs[insertIndex];
      const fromIndex =
        draggedId === undefined ? -1 : tabs.findIndex((tab) => tab.id === draggedId);
      const sameSlot =
        fromIndex !== -1 && (insertIndex === fromIndex || insertIndex === fromIndex + 1);
      const before = sameSlot ? draggedId : next?.id;
      const insertX = nextVisible ? nextVisible.left : lastVisible ? lastVisible.right : clipLeft;
      const clampedX = Math.max(clipLeft, Math.min(insertX, clipRight - 2));
      return {
        kind: "tab",
        target: { side, group: index, as: "tab", ...(before !== undefined && { before }) },
        box: {
          left: clampedX,
          top: head.top + 4,
          width: 2,
          height: Math.max(8, head.height - 8),
        },
      };
    }
    const at = side === "bottom" ? (x - box.left) / box.width : (y - box.top) / box.height;
    if (at >= BESIDE && at <= 1 - BESIDE) {
      return { kind: "area", target: { side, group: index, as: "tab" }, box };
    }
    const end = at > 0.5;
    const as = end ? "after" : "before";
    return { kind: "area", target: { side, group: index, as }, box: half(box, side, end) };
  }
  const strip = strips.find(({ box }) => isIn(x, y, box));
  if (strip) return { kind: "area", target: { side: strip.side, as: "new" }, box: strip.box };
  // A side that shows something is reached through what it shows.
  const free = (["left", "right", "bottom"] as const).filter(
    (side) => !groups.some((other) => other.side === side),
  );
  for (const side of free) {
    const box = edge(canvas, side);
    if (isIn(x, y, box)) return { kind: "area", target: { side, as: "new" }, box };
  }
  return null;
}
