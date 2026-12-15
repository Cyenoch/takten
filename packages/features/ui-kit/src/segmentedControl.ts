import {
  createSelector,
  read,
  type Reactive,
  type ReadSignal,
  Row,
  type BoxProps,
  For,
  useTouchSize,
  type UiChild,
  Icon,
  type IconName,
  type IconShape,
  type UiNode,
  type Style,
  Text,
  type ControlSize,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";

import { DISABLED } from "./button";
import { useValue, type ValueProps } from "./value";

export interface SegmentOption<T extends string | number = string> {
  readonly value: T;
  readonly label: Reactive<string>;
  readonly icon?: IconName | IconShape;
  readonly disabled?: boolean;
}

export interface SegmentedControlProps<T extends string | number = string>
  extends Omit<BoxProps, "children">, ValueProps<T> {
  readonly options: Reactive<readonly SegmentOption<T>[]>;
  readonly size?: ControlSize;
}

const HEIGHTS: Readonly<Record<ControlSize, number>> = { sm: 32, md: 38, lg: 46 };
const PAD_X: Readonly<Record<ControlSize, number>> = { sm: 10, md: 14, lg: 18 };
const FONT_SIZE: Readonly<Record<ControlSize, ControlSize>> = { sm: "sm", md: "md", lg: "lg" };
const SEGMENT_SELECTED: Style = { background: "accent", color: "onAccent" };
const SEGMENT_UNSELECTED: Style = { background: "neutral/0", color: "textMuted" };
const SEGMENT_HOVER: Style = { opacity: 0.9 };
const SEGMENT_PRESS: Style = { scale: 0.98 };

/**
 * Horizontal segmented selector powered by `createSelector` so switching the active segment updates only
 * the previous and newly active segments in O(1).
 */
export function SegmentedControl<T extends string | number = string>(
  props: SegmentedControlProps<T>,
): UiNode {
  const { options, value, onChange, size = "md", style, ...rest } = props;
  const current = useValue<T>({ value, ...(onChange && { onChange }) });
  const isSelected = createSelector(current.get);
  const touch = useTouchSize();

  const segment = (opt: ReadSignal<SegmentOption<T>>): UiChild => {
    const active = (): boolean => isSelected(opt().value)();
    const node = Row(
      {
        role: "radio",
        grow: 1,
        justify: "center",
        align: "center",
        gap: "xs",
        minHeight: () => touch(HEIGHTS[size]),
        paddingX: PAD_X[size],
        radius: "sm",
        disabled: () => opt().disabled,
        transition: "fast",
        fontSize: FONT_SIZE[size],
        fontWeight: "bold",
        hoverStyle: SEGMENT_HOVER,
        pressStyle: SEGMENT_PRESS,
        focusStyle: FOCUS_RING,
        disabledStyle: DISABLED,
        style: [NO_RING, () => (active() ? SEGMENT_SELECTED : SEGMENT_UNSELECTED)],
        onPress: () => current.set(opt().value),
      },
      [
        () => {
          const icon = opt().icon;
          return icon !== undefined
            ? Icon({ name: icon, size: size === "sm" ? 14 : 16 })
            : undefined;
        },
        Text(() => read(opt().label), { textWrap: "none" }),
      ],
    );
    node.valueText = () => (active() ? "selected" : "unselected");
    return node;
  };

  return Row(
    {
      role: "radiogroup",
      padding: 3,
      gap: 2,
      radius: "md",
      background: "sunken",
      borderWidth: 1,
      borderColor: "border",
      shrink: 0,
      ...rest,
      style,
    },
    For(() => read(options), segment, { by: (o) => o.value, animate: false }),
  );
}
