/**
 * For component libraries such as `@takten/ui-kit`, not for game code: what building controls on the interface
 * needs beyond the main entry.
 */
import type { Rect } from "@takten/math";
import { read } from "@takten/signals";

import { screenRect, type MutableRect } from "./geometry";
import { PLAYER_SLOTS, type FocusChannel } from "./multiFocus";
import type { UiNode } from "./node";
import type { Ui } from "./ui";

export type { MutableRect } from "./geometry";
export { attachNodeShortcuts } from "./focus";
export { staticChildOf } from "./mount";
export { isInside } from "./node";
export { setPlaced } from "./restyle";
export { FOCUS_RING, NO_RING, resolveColor } from "./style";

/** Whatever is in `area` moves aside for what the host draws, until the returned function is called. */
export const keepClear = (ui: Ui, area: UiNode): (() => void) => ui.keepClear(area);

/**
 * Runs `fn` once per frame when every box has its place, before drawing: for what follows something and moves
 * without a layout, such as a popup next to its anchor.
 */
export const onPlace = (ui: Ui, fn: () => void): (() => void) => ui.onPlace(fn);

/**
 * Runs `fn` whenever every box has its place; it may change styles, which causes another pass.
 *
 * `Tabs` and `TextInput` of `@takten/ui-kit` use it for every layout (temporary, until they move to `onPlace`);
 * `Positioner` registers it only for a frame in which a popup grew, to move it once its new size is laid out.
 */
export const onLayout = (ui: Ui, fn: () => void): (() => void) => ui.onLayout(fn);

/**
 * Fills `out` with the seats that have a focus channel, by player slot, and returns it; empty without
 * `ui.multiFocus`, which this does not create.
 */
export function seatsOf(ui: Ui, out: FocusChannel[]): FocusChannel[] {
  out.length = 0;
  const multi = ui.attachedMultiFocus;
  if (!multi) return out;
  for (const slot of PLAYER_SLOTS) {
    const channel = multi.get(slot);
    if (channel) out.push(channel);
  }
  return out;
}

/** Where the mouse is on the screen, in UI units; undefined before it moved or after it left. */
export const mouseOf = (ui: Ui): { readonly x: number; readonly y: number } | undefined =>
  ui.pointer.mousePosition;

/** The part of the screen whose pointers belong to `seat`, if it has one, in UI units. */
export const pointerRegionOf = (seat: FocusChannel): Rect | undefined =>
  seat.pointerRegion === undefined ? undefined : read(seat.pointerRegion);

/** Where `node` is drawn on the screen, in UI units, written into `out`. */
export const screenRectOf = (node: UiNode, out: MutableRect): MutableRect =>
  screenRect(node, undefined, out) as MutableRect;

const clipScratch: MutableRect = { x: 0, y: 0, width: 0, height: 0 };

/**
 * The part of `node` on the screen that the boxes it is in do not cut away (`Scroll` and `overflow: "hidden"`), in
 * UI units, written into `out`; false when nothing of it is left, as for a row scrolled out of its list.
 */
export function clipRectOf(node: UiNode, out: MutableRect): boolean {
  screenRect(node, undefined, out);
  for (let n = node.parent; n; n = n.parent) {
    if (!(out.width > 0 && out.height > 0)) return false;
    if (!n.clip) continue;
    const c = screenRect(n, undefined, clipScratch);
    const x = Math.max(out.x, c.x);
    const y = Math.max(out.y, c.y);
    out.width = Math.min(out.x + out.width, c.x + c.width) - x;
    out.height = Math.min(out.y + out.height, c.y + c.height) - y;
    out.x = x;
    out.y = y;
  }
  return out.width > 0 && out.height > 0;
}
