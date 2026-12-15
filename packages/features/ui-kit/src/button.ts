import {
  createInteraction,
  read,
  type Reactive,
  Row,
  type BoxProps,
  useTouchSize,
  useUi,
  type UiChild,
  type UiNode,
  type Style,
  type ControlSize,
  useTheme,
} from "@takten/ui";
import { FOCUS_RING, NO_RING } from "@takten/ui/compose";

import { partStyle, type ButtonState, type PartStyle } from "./skin";

export type ButtonVariant = "primary" | "secondary" | "ghost" | "danger";

export interface ButtonProps extends BoxProps {
  /** Default "secondary"; use one "primary" per view. */
  readonly variant?: Reactive<ButtonVariant>;
  readonly size?: ControlSize;
  /**
   * The input action it holds while pressed. The action must list `uiKey(name)` among its keys; the simulation
   * then cannot tell the button from a key, and replays contain it. Outside a `FocusScope` such a button does not take
   * the focus, so the keyboard stays with the game.
   */
  readonly action?: string;
  /** The look of its root here, instead of the theme's `"button.root"` part. */
  readonly skin?: { readonly root?: PartStyle<ButtonState> };
}

interface Look {
  readonly base: Style;
  readonly hover: Style;
  readonly press: Style;
}

const LOOKS: Readonly<Record<ButtonVariant, Look>> = {
  primary: {
    base: { background: "accent", color: "onAccent" },
    hover: { background: "accentHover" },
    press: { background: "accentPressed" },
  },
  secondary: {
    base: { background: "neutral", color: "text" },
    hover: { background: "neutralHover" },
    press: { background: "neutralPressed" },
  },
  ghost: {
    base: { background: "neutral/0", color: "text" },
    hover: { background: "neutral" },
    press: { background: "neutralPressed" },
  },
  danger: {
    base: { background: "danger", color: "onDanger" },
    hover: { background: "dangerHover" },
    press: { background: "dangerPressed" },
  },
};

/** Not transparent: a screen can have many of them. */
export const DISABLED: Style = { wash: "surface/55" };

const PADDING = { sm: 12, md: 18, lg: 26 } as const;
const FONT = { sm: "sm", md: "md", lg: "lg" } as const;

const BUTTON_ROOT = (s: ButtonState): Style => {
  const look = LOOKS[s.variant];
  return {
    radius: "md",
    fontWeight: "bold",
    fontSize: FONT[s.size],
    paddingX: PADDING[s.size],
    transition: "fast",
    ...look.base,
    ...(s.hovered && !s.disabled && look.hover),
    ...(s.focused && FOCUS_RING),
    ...(s.pressed && !s.disabled && { ...look.press, scale: 0.96 }),
    ...(s.disabled && DISABLED),
  };
};

export function Button(props: ButtonProps, children?: UiChild): UiNode {
  const { variant, size = "md", action, skin, style, children: propChildren, ...rest } = props;
  const ui = useUi();
  const theme = useTheme();
  const touch = useTouchSize();
  const interaction = rest.interaction ?? createInteraction();
  const merged = [style].flat();
  let actionHeld = false;
  return Row(
    {
      role: "button",
      justify: "center",
      gap: "sm",
      shrink: 0,
      focusable: action === undefined || "menu",
      ...rest,
      interaction,
      style: [
        NO_RING,
        partStyle(["button.root"], skin?.root, BUTTON_ROOT, () => ({
          variant: read(variant) ?? "secondary",
          size,
          focused: interaction.focused(),
          hovered: interaction.hovered(),
          pressed: interaction.pressed(),
          disabled: Boolean(read(rest.disabled)),
        })),
        () => ({ leastSize: touch(theme().control[size]) }),
        ...merged,
      ],
      ...(action !== undefined && {
        onPressStart(mayActivate) {
          if (mayActivate && !actionHeld) {
            actionHeld = true;
            ui.input.press(action);
          }
          rest.onPressStart?.(mayActivate);
        },
        onPressEnd() {
          if (actionHeld) {
            actionHeld = false;
            ui.input.release(action);
          }
          rest.onPressEnd?.();
        },
      }),
    },
    children ?? propChildren,
  );
}
