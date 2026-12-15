import * as stylex from "@stylexjs/stylex";

import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { isMacPlatform } from "../shortcuts";
import { COMMAND_DIALOG_MESSAGES } from "./messages";
import type { RankedCommandItem } from "./types";

const styles = stylex.create({
  footer: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.l,
    height: 36,
    paddingInline: 14,
    backgroundColor: color.rail,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    fontSize: size.small,
    color: color.muted,
    userSelect: "none",
  },
  group: {
    display: "flex",
    alignItems: "center",
    gap: 12,
    minWidth: 0,
  },
  hint: {
    display: "inline-flex",
    alignItems: "center",
    gap: 6,
    whiteSpace: "nowrap",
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
    color: color.ink,
    fontFamily: font.ui,
    fontSize: size.small,
    lineHeight: 1,
  },
  overflowHint: {
    color: color.muted,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
});

export interface CommandFooterProps {
  readonly activeItem: RankedCommandItem | null;
  readonly isSubPage: boolean;
  readonly hasSourceTabs: boolean;
  readonly canExecutePrimary: boolean;
  readonly canExecuteSecondary: boolean;
  readonly showBackspaceHint: boolean;
  readonly truncatedCount: number;
}

/** 36px dynamic footer showing primary (`↵`), secondary (`⌘↵`), navigation, and truncation hints. */
export function CommandFooter({
  activeItem,
  isSubPage,
  hasSourceTabs,
  canExecutePrimary,
  canExecuteSecondary,
  showBackspaceHint,
  truncatedCount,
}: CommandFooterProps) {
  const m = COMMAND_DIALOG_MESSAGES;
  const modEnterKey = isMacPlatform() ? "⌘↵" : "Ctrl+↵";
  const item = activeItem?.item ?? null;
  const canAct = item !== null && item.disabled !== true;
  const primaryLabel =
    canAct && canExecutePrimary
      ? (item.primaryAction?.label ?? (item.subPage ? m.actions.openSubPage : m.actions.execute))
      : null;
  const secondaryLabel =
    canAct && canExecuteSecondary && item.secondaryAction ? item.secondaryAction.label : null;
  const showRiskyConfirm = canAct && !canExecutePrimary && activeItem !== null && activeItem.risky;
  const showTabHint = !isSubPage || hasSourceTabs;

  return (
    <footer data-command-footer="" {...stylex.props(styles.footer)}>
      <div {...stylex.props(styles.group)}>
        {primaryLabel !== null && (
          <span data-footer-primary="" {...stylex.props(styles.hint)}>
            <kbd {...stylex.props(styles.kbd)}>↵</kbd>
            <span>{primaryLabel}</span>
          </span>
        )}
        {showRiskyConfirm && (
          <span data-footer-risky="" {...stylex.props(styles.overflowHint)}>
            {m.footer.riskyConfirm}
          </span>
        )}
        {secondaryLabel !== null && (
          <span data-footer-secondary="" {...stylex.props(styles.hint)}>
            <kbd {...stylex.props(styles.kbd)}>{modEnterKey}</kbd>
            <span>{secondaryLabel}</span>
          </span>
        )}
        {truncatedCount > 0 && (
          <span data-footer-overflow="" {...stylex.props(styles.overflowHint)}>
            {m.footer.moreMatches(truncatedCount)}
          </span>
        )}
      </div>

      <div {...stylex.props(styles.group)}>
        {showTabHint && (
          <span {...stylex.props(styles.hint)}>
            <kbd {...stylex.props(styles.kbd)}>Tab</kbd>
            <span>{isSubPage ? m.footer.switchTab : m.footer.switchScope}</span>
          </span>
        )}
        {isSubPage && showBackspaceHint && (
          <span data-footer-backspace="" {...stylex.props(styles.hint)}>
            <kbd {...stylex.props(styles.kbd)}>⌫</kbd>
            <span>{m.footer.back}</span>
          </span>
        )}
        <span {...stylex.props(styles.hint)}>
          <kbd {...stylex.props(styles.kbd)}>Esc</kbd>
          <span>{isSubPage ? m.footer.back : m.footer.close}</span>
        </span>
      </div>
    </footer>
  );
}
