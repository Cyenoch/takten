import { Button as Base } from "@base-ui/react/button";
import * as stylex from "@stylexjs/stylex";
import type { StyleXStyles } from "@stylexjs/stylex";
import type { ReactNode } from "react";
import type { MouseEventHandler } from "react";

import { Icon, type IconSource } from "./icon";
import { shared } from "./shared";
import { color, font, motion, radius, size, space } from "./tokens.stylex";

const styles = stylex.create({
  row: {
    display: "flex",
    alignItems: "center",
    gap: space.l,
    width: "100%",
    minHeight: size.row,
    paddingInline: space.l,
    borderRadius: radius.control,
    textAlign: "start",
  },
  press: {
    cursor: "default",
    userSelect: "none",
    backgroundColor: { default: "transparent", ":hover": color.hover, ":active": color.pressed },
    transitionProperty: "background-color",
    transitionDuration: motion.fast,
  },
  selected: { backgroundColor: color.accentSoft },
  disabled: { backgroundColor: "transparent", color: color.muted, opacity: 0.6 },
  muted: { backgroundColor: color.pressed, color: color.ink },
  warning: { backgroundColor: color.warning, color: color.panel },
  error: { backgroundColor: color.error, color: color.panel },
  mutedSubtle: { backgroundColor: color.field, color: color.inkSecondary },
  warningSubtle: { backgroundColor: color.warningSoft, color: color.warning },
  errorSubtle: { backgroundColor: color.errorSoft, color: color.error },
  badge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 16,
    height: 16,
    paddingInline: 5,
    borderRadius: radius.sm,
    fontSize: "10.5px",
    fontWeight: font.strong,
    fontVariantNumeric: "tabular-nums",
    lineHeight: 1,
    textAlign: "center",
  },
  head: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minHeight: size.row,
    marginTop: space.m,
    paddingInlineStart: space.l,
    color: color.muted,
    fontSize: size.small,
  },
  empty: { padding: space.xl, color: color.muted },
  emptyBlock: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    justifyContent: "center",
    gap: space.s,
    padding: space.xl,
    textAlign: "center",
    color: color.muted,
  },
  emptyIcon: { opacity: 0.55 },
  emptyTitle: { fontWeight: font.strong, color: color.ink },
  emptyHint: { maxWidth: "28ch", fontSize: size.small, color: color.muted, lineHeight: 1.45 },
  emptyAction: { marginTop: space.s },
});

/** One line of a list, with nothing to press but what is in it. */
export function Row({
  style,
  title,
  onClick,
  children,
}: {
  readonly style?: StyleXStyles;
  readonly title?: string | undefined;
  readonly onClick?: MouseEventHandler<HTMLDivElement> | undefined;
  readonly children: ReactNode;
}) {
  return (
    <div title={title} onClick={onClick} {...stylex.props(styles.row, style)}>
      {children}
    </div>
  );
}

/** One line of a list that can be pressed as a whole. */
export function RowButton({
  icon,
  label,
  title,
  selected,
  disabled = false,
  style,
  onPress,
  children,
}: {
  readonly icon?: IconSource;
  readonly title?: string;
  /** Where its text is not its name, or there is none. */
  readonly label?: string;
  /** Given if the list has one or more selected lines. */
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly style?: StyleXStyles;
  onPress(): void;
  readonly children: ReactNode;
}) {
  return (
    <Base
      aria-label={label}
      title={title}
      aria-pressed={selected}
      disabled={disabled}
      focusableWhenDisabled
      onClick={onPress}
      {...stylex.props(
        styles.row,
        styles.press,
        shared.focus,
        selected === true && styles.selected,
        disabled && styles.disabled,
        style,
      )}
    >
      {icon && <Icon name={icon} />}
      {children}
    </Base>
  );
}

/** Says what the lines below it are, with buttons for all of them. */
export function ListHead({
  title,
  actions,
}: {
  readonly title: string;
  readonly actions?: ReactNode;
}) {
  return (
    <div {...stylex.props(styles.head)}>
      <span {...stylex.props(shared.grow, shared.ellipsis)}>{title}</span>
      {actions}
    </div>
  );
}

const SUBTLE_TONES = {
  muted: "mutedSubtle",
  warning: "warningSubtle",
  error: "errorSubtle",
} as const;

/** How many there are. */
export function Badge({
  tone = "muted",
  look = "solid",
  children,
}: {
  readonly tone?: "muted" | "warning" | "error";
  readonly look?: "solid" | "subtle";
  readonly children: ReactNode;
}) {
  const toneStyle = styles[look === "subtle" ? SUBTLE_TONES[tone] : tone];
  return <span {...stylex.props(styles.badge, shared.number, toneStyle)}>{children}</span>;
}

/** In the place of a list that has nothing to show. */
export function Empty({
  icon,
  hint,
  action,
  children,
}: {
  readonly icon?: IconSource;
  readonly hint?: ReactNode;
  readonly action?: ReactNode;
  readonly children: ReactNode;
}) {
  if (icon === undefined && hint === undefined && action === undefined) {
    return <p {...stylex.props(styles.empty)}>{children}</p>;
  }
  return (
    <div {...stylex.props(styles.emptyBlock)}>
      {icon !== undefined && <Icon name={icon} size={24} style={styles.emptyIcon} />}
      <p {...stylex.props(styles.emptyTitle)}>{children}</p>
      {hint !== undefined && <p {...stylex.props(styles.emptyHint)}>{hint}</p>}
      {action !== undefined && <div {...stylex.props(styles.emptyAction)}>{action}</div>}
    </div>
  );
}
