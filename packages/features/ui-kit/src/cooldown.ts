import {
  Box,
  Vector,
  onCleanup,
  computed,
  read,
  signal,
  toRgbNumber,
  useTheme,
  useUi,
  type BoxProps,
  type Reactive,
  type UiNode,
} from "@takten/ui";
import { onPlace, resolveColor } from "@takten/ui/compose";

const FULL = 2 * Math.PI;
const TOP = -Math.PI / 2;

export interface CooldownProps extends BoxProps {
  /** What is left of it, 1 to 0. */
  readonly left: Reactive<number>;
  /** Of what it lies on. Default 0. */
  readonly radius?: number;
}

/**
 * Darkens what it is put on, and uncovers it clockwise using a retained analytic `Vector` sector
 * clipped to the rounded box. Put it into the box of a skill, after its icon.
 */
export function Cooldown({ left, radius = 0, color = "#000000a8", ...box }: CooldownProps): UiNode {
  const ui = useUi();
  const theme = useTheme();
  const tint = computed(() => resolveColor(read(color), theme()));
  const size = signal({ width: 0, height: 0 });
  const sweep = () => {
    const share = read(left);
    if (!(share > 0)) return 0;
    return -FULL * Math.min(1, share);
  };
  const vectorNode = Vector({
    position: "absolute",
    inset: 0,
    hit: "ignoreAll",
    color: () => toRgbNumber(tint()),
    opacity: () => tint()[3],
    shape: () => {
      const { width, height } = size();
      const outer = Math.max(0.5, Math.hypot(width * 0.5, height * 0.5) + 1);
      return {
        kind: "sector",
        cx: width * 0.5,
        cy: height * 0.5,
        outer,
        inner: 0,
        start: TOP,
        sweep,
      };
    },
  });
  const container = Box(
    {
      position: "absolute",
      inset: 0,
      hit: "ignoreAll",
      overflow: "hidden",
      radius,
      ...box,
    },
    vectorNode,
  );
  onCleanup(
    onPlace(ui, () => {
      const width = container.box.width;
      const height = container.box.height;
      const prev = size.peek();
      if (width !== prev.width || height !== prev.height) {
        size.set({ width, height });
      }
    }),
  );
  return container;
}
