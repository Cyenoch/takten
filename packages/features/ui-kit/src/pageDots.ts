import {
  computed,
  Box,
  Row,
  type BoxProps,
  For,
  useTouchSize,
  type UiNode,
  type ScrollNode,
} from "@takten/ui";

export interface PageDotsProps extends BoxProps {
  /** A `Scroll` with `snap`. */
  readonly of: ScrollNode;
}

/**
 * One dot for each place a `Scroll` stops at; a tap goes there. On a phone, where a finger does not hit a single dot, a
 * tap on the left or right half goes one place back or on.
 */
export function PageDots({ of, ...box }: PageDotsProps): UiNode {
  const { index, count, toIndex } = of.scroll;
  const pages = computed(() => Array.from({ length: count() }, (_, i) => i));
  const touch = useTouchSize();
  const halves = () => touch(0) > 0;
  const half = (side: "left" | "right", by: number) =>
    Box({
      position: "absolute",
      top: 0,
      bottom: 0,
      [side]: 0,
      width: "50%",
      hit: () => (halves() ? "auto" : "ignoreAll"),
      focusable: false,
      onPress: () => toIndex(index() + by),
    });
  return Row(
    {
      justify: "center",
      align: "center",
      leastSize: () => touch(0),
      paddingX: () => touch(0),
      ...box,
    },
    [
      For(pages, (page) =>
        Box(
          { paddingX: 4, paddingY: 14, focusable: false, onPress: () => toIndex(page()) },
          Box({
            width: () => (page() === index() ? 20 : 8),
            height: 8,
            radius: "full",
            background: () => (page() === index() ? "accent" : "borderStrong"),
            transition: "fast",
          }),
        ),
      ),
      half("left", -1),
      half("right", 1),
    ],
  );
}
