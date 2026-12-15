import * as stylex from "@stylexjs/stylex";
import { memo, type PointerEvent } from "react";

import { FileIcon, Icon, IconButton, shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { shortcutLabel } from "../shortcuts";
import { COMMAND_DIALOG_MESSAGES } from "./messages";
import type { RankedCommandItem } from "./types";

const styles = stylex.create({
  row: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    height: 34,
    marginInline: 8,
    paddingInline: 10,
    borderRadius: radius.control,
    scrollMarginTop: 30,
    cursor: "default",
    userSelect: "none",
    backgroundColor: "transparent",
    outline: "none",
  },
  rowActive: {
    backgroundColor: color.field,
    boxShadow: `inset 0 0 0 1px ${color.lineStrong}`,
  },
  rowDisabled: {
    opacity: 0.55,
  },
  noIcon: {
    flexShrink: 0,
    width: 16,
  },
  iconMuted: {
    color: color.inkSecondary,
  },
  iconError: {
    color: color.error,
  },
  iconWarning: {
    color: color.warning,
  },
  thumb: {
    flexShrink: 0,
    width: 20,
    height: 20,
    borderRadius: radius.sm,
    objectFit: "contain",
    imageRendering: "pixelated",
  },
  middle: {
    flex: "1 1 0",
    minWidth: 0,
    display: "flex",
    alignItems: "center",
    gap: space.m,
  },
  title: {
    flexShrink: 1,
    minWidth: 0,
    color: color.ink,
    fontWeight: font.regular,
  },
  titleActive: {
    fontWeight: 500,
  },
  dirtyDot: {
    flexShrink: 0,
    width: 6,
    height: 6,
    borderRadius: "50%",
    backgroundColor: color.accent,
  },
  subtitle: {
    flex: "1 1 auto",
    minWidth: 0,
    color: color.muted,
    fontSize: size.small,
  },
  badge: {
    flexShrink: 0,
    marginInlineStart: "auto",
    display: "inline-flex",
    alignItems: "center",
    height: 16,
    paddingInline: 5,
    borderRadius: radius.sm,
    fontSize: "10.5px",
    fontWeight: font.strong,
    lineHeight: 1,
  },
  badgeNeutral: {
    backgroundColor: color.field,
    color: color.inkSecondary,
  },
  badgeAccent: {
    backgroundColor: color.accentSoft,
    color: color.accent,
  },
  badgeWarning: {
    backgroundColor: color.warningSoft,
    color: color.warning,
  },
  badgeError: {
    backgroundColor: color.errorSoft,
    color: color.error,
  },
  trailing: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    gap: space.s,
  },
  blockedText: {
    color: color.muted,
    fontSize: size.small,
    maxWidth: 160,
  },
  riskyText: {
    color: color.warning,
    fontSize: size.small,
  },
  kbd: {
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    minWidth: 20,
    height: 20,
    paddingInline: 5,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    color: color.inkSecondary,
    fontFamily: font.ui,
    fontSize: size.small,
    lineHeight: 1,
  },
  chevron: {
    color: color.muted,
  },
});

const BADGE_TONE_STYLE = {
  neutral: styles.badgeNeutral,
  accent: styles.badgeAccent,
  warning: styles.badgeWarning,
  error: styles.badgeError,
} as const;

export interface CommandRowProps {
  readonly id: string;
  readonly index: number;
  readonly ranked: RankedCommandItem;
  readonly isActive: boolean;
  readonly setRowRef: (index: number, el: HTMLDivElement | null) => void;
  readonly onPointerMove: (index: number, event: PointerEvent<HTMLDivElement>) => void;
  readonly onClick: (index: number) => void;
  readonly onSecondaryClick?: (index: number) => void;
}

/** Memoized 34px Carbon Craft row supporting icons, 20x20 checkerboard thumbnails, tags, shortcuts, and drill-down chevrons. */
export const CommandRow = memo(function CommandRow({
  id,
  index,
  ranked,
  isActive,
  setRowRef,
  onPointerMove,
  onClick,
  onSecondaryClick,
}: CommandRowProps) {
  const { item, risky } = ranked;
  const isDisabled = item.disabled === true;
  const iconStyle =
    item.domain === "diagnostic"
      ? item.badgeTone === "warning"
        ? styles.iconWarning
        : styles.iconError
      : styles.iconMuted;

  return (
    <div
      ref={(el) => setRowRef(index, el)}
      id={id}
      role="option"
      aria-selected={isActive}
      aria-disabled={isDisabled || undefined}
      data-highlighted={isActive ? "" : undefined}
      data-command-row={item.id}
      onPointerMove={(event) => onPointerMove(index, event)}
      onClick={() => onClick(index)}
      {...stylex.props(
        styles.row,
        isActive && !isDisabled && styles.rowActive,
        isDisabled && styles.rowDisabled,
      )}
    >
      {item.thumbnailUrl !== undefined ? (
        <img
          src={item.thumbnailUrl}
          alt=""
          loading="lazy"
          decoding="async"
          {...stylex.props(shared.checker, styles.thumb)}
        />
      ) : item.fileIconPath !== undefined ? (
        <FileIcon path={item.fileIconPath} fallbackIcon={item.icon} size={15} />
      ) : item.icon !== undefined ? (
        <Icon name={item.icon} size={16} style={iconStyle} />
      ) : (
        <span {...stylex.props(styles.noIcon)} />
      )}

      <div {...stylex.props(styles.middle)}>
        <span {...stylex.props(shared.ellipsis, styles.title, isActive && styles.titleActive)}>
          {item.title}
        </span>
        {item.dirty === true && <span {...stylex.props(styles.dirtyDot)} aria-hidden />}
        {item.subtitle !== undefined && (
          <span {...stylex.props(shared.ellipsis, styles.subtitle)}>{item.subtitle}</span>
        )}
        {item.badge !== undefined && (
          <span {...stylex.props(styles.badge, BADGE_TONE_STYLE[item.badgeTone ?? "neutral"])}>
            {item.badge}
          </span>
        )}
      </div>

      <div {...stylex.props(styles.trailing)}>
        {item.quickOpenSourcePath !== undefined &&
          item.secondaryAction &&
          onSecondaryClick &&
          !isDisabled && (
            <IconButton
              small
              tabIndex={-1}
              icon="code"
              label={item.secondaryAction.label}
              shortcut={shortcutLabel("Alt+Enter")}
              data-quickopen-open-source={item.quickOpenSourcePath}
              onMouseDown={(event) => {
                event.preventDefault();
                event.stopPropagation();
              }}
              onClick={(event) => {
                event.stopPropagation();
                onSecondaryClick(index);
              }}
            />
          )}
        {item.disabledReason !== undefined ? (
          <span {...stylex.props(shared.ellipsis, styles.blockedText)}>{item.disabledReason}</span>
        ) : risky && !isActive ? (
          <span {...stylex.props(styles.riskyText)}>{COMMAND_DIALOG_MESSAGES.badges.risky}</span>
        ) : item.shortcut !== undefined ? (
          <kbd {...stylex.props(styles.kbd)}>{shortcutLabel(item.shortcut)}</kbd>
        ) : item.subPage !== undefined ? (
          <Icon name="chevron" size={14} style={styles.chevron} />
        ) : null}
      </div>
    </div>
  );
});
