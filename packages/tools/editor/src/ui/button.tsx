import type { Button as PlainButton } from "@base-ui/react/button";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { ComponentProps, ReactNode, Ref } from "react";

import { Icon, type IconSource } from "./icon";
import { shared } from "./shared";
import { useButtonBase } from "./toolbar";
import { color, font, motion, radius, size, space } from "./tokens.stylex";
import { Tooltip } from "./tooltip";

const styles = stylex.create({
  base: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s,
    height: size.control,
    borderRadius: radius.control,
    whiteSpace: "nowrap",
    cursor: "default",
    userSelect: "none",
    transitionProperty: "background-color, color",
    transitionDuration: motion.fast,
    opacity: { default: 1, "[data-disabled]": 0.55 },
  },
  quiet: {
    backgroundColor: {
      default: "transparent",
      ":hover": color.hover,
      ":active": color.pressed,
      "[aria-expanded=true]": color.pressed,
      "[data-disabled]": "transparent",
    },
  },
  plain: {
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
      "[aria-expanded=true]": color.pressed,
      "[data-disabled]": color.field,
    },
  },
  primary: {
    backgroundColor: {
      default: color.accent,
      ":hover": color.accentHover,
      "[data-disabled]": color.field,
    },
    color: { default: color.onAccent, "[data-disabled]": color.disabled },
    fontWeight: font.strong,
    outlineOffset: 2,
    opacity: { default: 1, "[data-disabled]": 1 },
  },
  danger: {
    backgroundColor: {
      default: color.field,
      ":hover": color.errorSoft,
      ":active": color.errorSoft,
      "[data-disabled]": color.field,
    },
    color: { default: color.error, "[data-disabled]": color.disabled },
    opacity: { default: 1, "[data-disabled]": 1 },
  },
  dangerSolid: {
    backgroundColor: { default: color.dangerSolid, "[data-disabled]": color.field },
    color: { default: color.onDanger, "[data-disabled]": color.disabled },
    fontWeight: font.strong,
    outlineOffset: 2,
    opacity: { default: 1, "[data-disabled]": 1 },
    boxShadow: {
      default: "none",
      ":hover": "inset 0 0 0 999px rgb(255 255 255 / 0.10)",
      "[data-disabled]": "none",
    },
  },
  link: {
    height: "auto",
    color: color.accent,
    outlineOffset: 2,
    textDecorationLine: { default: "none", ":hover": "underline" },
  },
  text: { paddingInline: space.xl },
  icon: {
    width: size.control,
    color: { default: color.muted, ":hover": color.ink, "[aria-expanded=true]": color.ink },
  },
  small: { width: 20, height: 20 },
  on: {
    backgroundColor: color.accentSoft,
    color: { default: color.accent, ":hover": color.accent },
  },
  running: {
    backgroundColor: { default: color.run, ":hover": color.run },
    color: { default: color.onRun, ":hover": color.onRun },
  },
});

interface BaseProps extends Omit<
  ComponentProps<typeof PlainButton>,
  "className" | "style" | "children" | "render" | "ref"
> {
  readonly ref?: Ref<HTMLButtonElement>;
}

export interface ButtonProps extends BaseProps {
  /** `primary` for the one thing a form or a dialog is there for, `danger`/`dangerSolid` for destructive actions. */
  readonly look?: "plain" | "quiet" | "primary" | "danger" | "dangerSolid" | "link";
  readonly icon?: IconSource;
  /** Stays on until it is pressed again. */
  readonly pressed?: boolean;
  readonly style?: StyleXStyles;
  readonly children: ReactNode;
}

export function Button({ look = "plain", icon, pressed, style, children, ...props }: ButtonProps) {
  const Base = useButtonBase();
  return (
    <Base
      {...props}
      aria-pressed={pressed}
      {...stylex.props(
        styles.base,
        shared.focus,
        styles[look],
        look !== "link" && styles.text,
        pressed && styles.on,
        style,
      )}
    >
      {icon && <Icon name={icon} />}
      {children}
    </Base>
  );
}

export interface IconButtonProps extends BaseProps {
  readonly icon: IconSource;
  /** Its name, and what the tooltip says unless `tooltip` overrides it. */
  readonly label: string;
  /** Optional tooltip text override while keeping `aria-label` as `label`. */
  readonly tooltip?: string | undefined;
  /** As people read it: `shortcutLabel("Mod+S")`. */
  readonly shortcut?: string | undefined;
  readonly pressed?: boolean;
  readonly small?: boolean;
  /** It stops the running game. */
  readonly tone?: "running";
  readonly style?: StyleXStyles;
}

export function IconButton({
  icon,
  label,
  tooltip,
  shortcut,
  pressed,
  small = false,
  tone,
  style,
  ...props
}: IconButtonProps) {
  const Base = useButtonBase();
  return (
    <Tooltip text={tooltip ?? label} hint={shortcut}>
      <Base
        // So that the tooltip can still say what it is.
        focusableWhenDisabled
        {...props}
        aria-label={label}
        aria-pressed={pressed}
        {...stylex.props(
          styles.base,
          styles.quiet,
          styles.icon,
          shared.focus,
          small && styles.small,
          tone && styles[tone],
          pressed && styles.on,
          style,
        )}
      >
        <Icon name={icon} size={small ? 14 : 16} />
      </Base>
    </Tooltip>
  );
}
