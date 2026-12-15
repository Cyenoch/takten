import { computed, read, untrack, type Reactive } from "@takten/signals";

import { Box, type BoxProps } from "../box";
import type { Content } from "../element";
import type { UiNode } from "../node";
import type { Style, Timing } from "../style";
import type { MotionToken } from "../theme";
import type { UiViewport } from "../ui";

/** How one screen comes while the other one goes. */
export type ScreenTransition = (viewport: UiViewport) => {
  readonly enter: Style;
  readonly exit: Style;
};

const both = (enter: Style, exit: Style, timing: MotionToken | Timing) => ({
  enter: { ...enter, transition: timing },
  exit: { ...exit, transition: timing },
});

export const fade =
  (timing: MotionToken | Timing = "spring"): ScreenTransition =>
  () =>
    both({ opacity: 0 }, { opacity: 0 }, timing);

/** The new screen pushes the old one out in this direction. */
export const slide =
  (
    direction: "left" | "right" | "up" | "down",
    timing: MotionToken | Timing = "spring",
  ): ScreenTransition =>
  ({ width, height }) => {
    if (direction === "left" || direction === "right") {
      const x = direction === "left" ? width : -width;
      return both({ x }, { x: -x }, timing);
    }
    const y = direction === "up" ? height : -height;
    return both({ y }, { y: -y }, timing);
  };

/** Further in: the old screen grows past the player, the new one comes up behind it. `out` is the way back. */
export const zoom =
  (direction: "in" | "out" = "in", timing: MotionToken | Timing = "spring"): ScreenTransition =>
  () => {
    const [from, to] = direction === "in" ? [0.9, 1.1] : [1.1, 0.9];
    return both({ opacity: 0, scale: from }, { opacity: 0, scale: to }, timing);
  };

export interface ScreensProps<K> extends BoxProps {
  /** Default `fade()`. A function of the two screens can tell forward from back. */
  readonly change?: (from: K, to: K) => ScreenTransition;
}

/**
 * One screen at a time, each as large as this box. Elements with the same `sharedId` in both move from one to the
 * other. While two screens cross-fade, whatever is behind shines through; give this box a `background` if it should not.
 */
export function Screens<K extends string | number>(
  current: Reactive<K>,
  screens: { readonly [P in K]: Content },
  props: ScreensProps<K> = {},
): UiNode {
  const { change = () => fade(), ...box } = props;
  const key = computed(() => read(current));
  let shown: { readonly key: K; readonly node: UiNode } | undefined;
  return Box({ grow: 1, ...box }, () => {
    const to = key();
    return untrack(() => {
      const before = shown;
      const node = Box({ position: "absolute", inset: 0, enter: false }, screens[to]());
      if (before) {
        const { enter, exit } = change(before.key, to)(node.ui.viewport());
        node.enter = enter;
        before.node.exit = exit;
      }
      shown = { key: to, node };
      return node;
    });
  });
}
