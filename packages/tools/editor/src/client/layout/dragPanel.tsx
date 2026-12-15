import * as stylex from "@stylexjs/stylex";
import { useEffect } from "react";

import { Icon, shared } from "../../ui";
import { color, font, motion, radius, size, space } from "../../ui/tokens.stylex";
import { useStore } from "../store";
import type { Drop } from "./drop";
import type { Workspace } from "./workspace";

export { dragPanel } from "./workspace";

const CHIP_WIDTH = 200;
const CHIP_HEIGHT = 28;

/** Concise action label shown on drop preview overlays. */
export function dropActionLabel(drop: Drop): string {
  if (drop.kind === "tab" || drop.target.as === "tab") return "Tab";
  if (drop.target.as === "before" || drop.target.as === "after") return "Split";
  switch (drop.target.side) {
    case "left":
      return "Dock Left";
    case "right":
      return "Dock Right";
    case "bottom":
      return "Dock Bottom";
  }
}

const styles = stylex.create({
  /** Above the canvas, whose cursor would win otherwise. */
  cover: { position: "fixed", inset: 0, zIndex: 20, cursor: "grabbing" },
  nowhere: { cursor: "no-drop" },
  box: (left: number, top: number, width: number, height: number) => ({
    left,
    top,
    width,
    height,
  }),
  at: (left: number, top: number) => ({ left, top }),
  drop: {
    position: "absolute",
    display: "grid",
    placeItems: "center",
    borderWidth: 2,
    borderStyle: "solid",
    borderColor: color.accent,
    borderRadius: radius.panel,
    backgroundColor: `color-mix(in srgb, ${color.accentSoft} 75%, transparent)`,
    transitionProperty: "left, top, width, height",
    transitionDuration: motion.fast,
    transitionTimingFunction: motion.ease,
  },
  bar: {
    position: "absolute",
    pointerEvents: "none",
    borderRadius: 2,
    backgroundColor: color.accent,
  },
  chip: {
    position: "absolute",
    pointerEvents: "none",
    display: "flex",
    alignItems: "center",
    gap: space.m,
    maxWidth: CHIP_WIDTH,
    paddingInline: space.l,
    paddingBlock: space.xs,
    borderRadius: radius.control,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    whiteSpace: "nowrap",
  },
  name: {
    display: "flex",
    alignItems: "center",
    gap: space.m,
    minWidth: 0,
    fontWeight: font.strong,
    whiteSpace: "nowrap",
  },
  dropContent: {
    display: "flex",
    flexDirection: "column",
    alignItems: "center",
    gap: space.xs,
    maxWidth: "100%",
    paddingInline: space.m,
  },
  action: {
    fontSize: size.small,
    fontWeight: font.strong,
    color: color.accent,
    whiteSpace: "nowrap",
  },
  chipAction: {
    flexShrink: 0,
    fontSize: size.small,
    fontWeight: font.regular,
    color: color.muted,
  },
});

/** Where the panel would go if it was let go now. */
export function DropPreview({ workspace }: { readonly workspace: Workspace }) {
  useEffect(() => () => workspace.set({ drag: null }), [workspace]);
  const drag = useStore(workspace, (state) => state.drag);
  if (!drag) return null;
  const { id, drop, at } = drag;
  const { title, icon } = workspace.panel(id);
  const actionLabel = drop ? dropActionLabel(drop) : null;
  const chipLeft =
    typeof window === "undefined"
      ? at.x + 12
      : Math.min(at.x + 12, Math.max(4, window.innerWidth - CHIP_WIDTH - 4));
  const chipTop =
    typeof window === "undefined"
      ? at.y + 14
      : Math.min(at.y + 14, Math.max(4, window.innerHeight - CHIP_HEIGHT - 4));
  return (
    <div {...stylex.props(styles.cover, !drop && styles.nowhere)}>
      {drop?.kind === "area" && (
        <div
          {...stylex.props(
            styles.drop,
            styles.box(drop.box.left, drop.box.top, drop.box.width, drop.box.height),
          )}
        >
          <div {...stylex.props(styles.dropContent)}>
            <span {...stylex.props(styles.name)}>
              <Icon name={icon} />
              {title}
            </span>
            {actionLabel && <span {...stylex.props(styles.action)}>{actionLabel}</span>}
          </div>
        </div>
      )}
      {drop?.kind === "tab" && (
        <>
          <div
            {...stylex.props(
              styles.bar,
              styles.box(drop.box.left, drop.box.top, drop.box.width, drop.box.height),
            )}
          />
          <div {...stylex.props(styles.chip, styles.at(chipLeft, chipTop))}>
            <Icon name={icon} size={14} />
            <span {...stylex.props(shared.ellipsis)}>{title}</span>
            {actionLabel && <span {...stylex.props(styles.chipAction)}>{actionLabel}</span>}
          </div>
        </>
      )}
    </div>
  );
}
