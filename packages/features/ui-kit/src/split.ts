import { v2 } from "@takten/math";

import { useValue, type ValueProps } from "./value";
import {
  Box,
  createInteraction,
  type BoxProps,
  useTouchSize,
  type UiChild,
  type UiNode,
  type UiPointerEvent,
} from "@takten/ui";

export interface SplitProps extends BoxProps, ValueProps<number> {
  /** Default "row": side by side. `value` is the share of the first part, 0 to 1. */
  readonly direction?: "row" | "column";
  /** Smallest size of either part. Default 48. */
  readonly minSize?: number;
}

/** Two parts with a divider that can be moved. */
export function Split(props: SplitProps, parts: readonly [UiChild, UiChild]): UiNode {
  const { value, onChange, direction = "row", minSize = 48, ...rest } = props;
  const share = useValue({ value, ...(onChange && { onChange }) });
  const interaction = createInteraction();
  const row = direction === "row";
  const touch = useTouchSize();
  const thickness = () => touch(10);
  const change = (next: number) => {
    const room = (row ? outer.box.width : outer.box.height) - thickness();
    const least = Math.min(0.5, minSize / Math.max(1, room));
    share.set(v2.clamp(next, least, 1 - least));
  };
  const follow = (e: UiPointerEvent) => {
    const r = outer.ui.rectOf(outer);
    const at = row ? e.x - r.x : e.y - r.y;
    change((at - thickness() / 2) / Math.max(1, (row ? r.width : r.height) - thickness()));
  };
  const part = (child: UiChild, weight: () => number) =>
    Box({ basis: 0, grow: weight, minWidth: 0, minHeight: 0, overflow: "hidden" }, child);
  const outer: UiNode = Box({ ...rest, direction }, [
    part(parts[0], share.get),
    Box(
      {
        role: "separator",
        display: "stack",
        justify: "center",
        align: "center",
        shrink: 0,
        hitSlop: 8,
        interaction,
        ...(row ? { width: thickness } : { height: thickness }),
        onPointerDown: (e) => e.capture(),
        onPointerMove: follow,
        onNavigate(d) {
          const by = { left: -1, up: -1, right: 1, down: 1 }[d];
          if ((d === "left" || d === "right") !== row) return false;
          change(share.get() + by * 0.05);
          return true;
        },
      },
      Box({
        radius: "full",
        transition: "fast",
        background: () =>
          interaction.focused() ? "focus" : interaction.hovered() ? "text" : "borderStrong",
        ...(row ? { width: 4, height: 32 } : { width: 32, height: 4 }),
      }),
    ),
    part(parts[1], () => 1 - share.get()),
  ]);
  return outer;
}
