import * as stylex from "@stylexjs/stylex";

import { color, font, motion, radius, size, space } from "./tokens.stylex";

/** What several components have in common. */
export const shared = stylex.create({
  focus: {
    outlineWidth: 2,
    outlineStyle: { default: "none", ":focus-visible": "solid" },
    outlineColor: color.accent,
    outlineOffset: -2,
  },
  grow: { flexGrow: 1, minWidth: 0 },
  ellipsis: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  muted: { color: color.muted },
  small: { fontSize: size.small },
  number: { fontVariantNumeric: "tabular-nums" },
  code: { fontFamily: font.code, fontSize: size.small },

  /** A list entry that is chosen with the pointer or the arrow keys. */
  item: {
    display: "flex",
    alignItems: "center",
    gap: space.l,
    minHeight: size.row,
    paddingInline: space.l,
    borderRadius: radius.control,
    outline: "none",
    cursor: "default",
    userSelect: "none",
    backgroundColor: {
      default: "transparent",
      "[data-highlighted]": color.hover,
      "[data-popup-open]": color.hover,
    },
    color: { default: "inherit", "[data-disabled]": color.muted },
    opacity: { default: 1, "[data-disabled]": 0.6 },
  },
  groupLabel: {
    paddingInline: space.l,
    paddingTop: space.l,
    paddingBottom: space.xs,
    color: color.muted,
    fontSize: size.small,
  },
  /** Behind pictures with clear parts: neither a white nor a black one may vanish. */
  checker: {
    backgroundImage: "repeating-conic-gradient(#8a8a8a 0 25%, #a4a4a4 0 50%)",
    backgroundSize: "8px 8px",
  },
  /** Above every panel; which of them opened it does not matter. */
  layer: { zIndex: 10, outline: "none" },
  popup: {
    boxSizing: "border-box",
    maxHeight: "min(var(--available-height, 100vh), calc(100vh - 16px))",
    overflow: "hidden",
    borderRadius: radius.panel,
    outline: "none",
    backgroundColor: color.raised,
    color: color.ink,
    boxShadow: color.shadow,
    transformOrigin: "var(--transform-origin)",
    transitionProperty: "opacity, transform",
    transitionDuration: motion.fast,
    transitionTimingFunction: motion.ease,
    opacity: { default: 1, "[data-starting-style]": 0, "[data-ending-style]": 0 },
    transform: {
      default: "none",
      "[data-starting-style]": "scale(0.97)",
      "[data-ending-style]": "scale(0.97)",
    },
  },
  /** The look of everything that a value is put into. */
  field: {
    boxSizing: "border-box",
    width: "100%",
    minWidth: 0,
    height: size.control,
    paddingInline: space.m,
    borderRadius: radius.control,
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
      ":focus": color.field,
      "[data-disabled]": "transparent",
    },
    color: { default: color.ink, "[data-disabled]": color.disabled },
    boxShadow: {
      default: `inset 0 0 0 1px ${color.line}`,
      ":hover": `inset 0 0 0 1px ${color.lineStrong}`,
      ":focus": `inset 0 0 0 1px ${color.accent}`,
      "[data-disabled]": "none",
    },
    outlineWidth: 2,
    outlineStyle: {
      default: "none",
      ":focus-visible": "solid",
      "[aria-invalid=true]": "solid",
      "[aria-expanded=true]": "solid",
      [stylex.when.ancestor("[data-problem]")]: "solid",
    },
    outlineColor: {
      default: color.accent,
      "[aria-invalid=true]": color.error,
      [stylex.when.ancestor('[data-problem="warning"]')]: color.warning,
      [stylex.when.ancestor('[data-problem="error"]')]: color.error,
    },
    outlineOffset: -2,
    transitionProperty: "background-color, box-shadow",
    transitionDuration: motion.fast,
  },
  readOnly: { backgroundColor: "transparent", boxShadow: "none", userSelect: "text" },
  /** Canonical top toolbar of dock panels so search/filter rows align across tab switches. */
  panelBar: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minHeight: 36,
    paddingInline: size.inset,
    paddingBlock: 5,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },
  panelBarDivider: {
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
  },

  /** A field that opens something. */
  trigger: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    textAlign: "start",
    cursor: "default",
    userSelect: "none",
  },
});
