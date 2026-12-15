import { Collapsible as Base } from "@base-ui/react/collapsible";
import * as stylex from "@stylexjs/stylex";
import type { ReactNode, Ref } from "react";

import { Icon } from "./icon";
import { shared } from "./shared";
import { color, font, motion, radius, size, space } from "./tokens.stylex";

const styles = stylex.create({
  section: {
    paddingInline: size.inset,
    borderTopWidth: { default: 1, ":first-child": 0 },
    borderTopStyle: "solid",
    borderTopColor: color.line,
  },
  head: {
    position: "sticky",
    top: 0,
    zIndex: 1,
    backgroundColor: color.panel,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minHeight: 28,
    paddingBlock: space.s,
  },
  actions: {
    flexShrink: 0,
    display: "flex",
    alignItems: "center",
    gap: space.xs,
  },
  title: {
    flexGrow: 1,
    flexShrink: 1,
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    height: size.control,
    borderRadius: radius.control,
    fontWeight: font.strong,
    textAlign: "start",
    cursor: "default",
  },
  arrow: {
    color: color.muted,
    transitionProperty: "transform",
    transitionDuration: motion.fast,
    transform: "rotate(0deg)",
  },
  open: { transform: "rotate(90deg)" },
  nothing: { visibility: "hidden" },
  changed: { color: color.prefab },
  name: { flexShrink: 0, maxWidth: "100%" },
  summary: {
    paddingInlineStart: space.s,
    color: color.muted,
    fontWeight: font.regular,
    fontSize: size.small,
  },
  sub: { display: "contents" },
  subHead: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    // The arrow stands in the margin, so that the texts of all lines are in one column.
    marginInlineStart: -16,
    height: size.control,
    borderRadius: radius.control,
    color: { default: color.muted, ":hover": color.ink },
    textAlign: "start",
    cursor: "default",
  },
  body: {
    height: {
      default: "var(--collapsible-panel-height)",
      "[data-starting-style]": 0,
      "[data-ending-style]": 0,
    },
    overflow: "clip",
    transitionProperty: "height",
    transitionDuration: motion.normal,
    transitionTimingFunction: motion.ease,
  },
  content: { paddingTop: space.xs, paddingInlineStart: 16, paddingBottom: space.xl },
});

/** A part of a panel that can be folded. */
export function Section({
  title,
  hint,
  summary = "",
  open,
  changed = false,
  actions,
  ref,
  onToggle,
  children,
}: {
  readonly title: string;
  /** In the tooltip below the title, e.g. its name in code. */
  readonly hint?: string;
  /** What is in it, while it is folded. */
  readonly summary?: string;
  readonly open: boolean;
  /** It differs from the prefab. */
  readonly changed?: boolean;
  /** Buttons at the end of its head. */
  readonly actions?: ReactNode;
  readonly ref?: Ref<HTMLElement>;
  onToggle(open: boolean): void;
  readonly children?: ReactNode;
}) {
  return (
    <Base.Root
      open={open}
      onOpenChange={onToggle}
      render={<section ref={ref} aria-label={title} />}
      {...stylex.props(styles.section)}
    >
      <div {...stylex.props(styles.head)}>
        <Base.Trigger
          disabled={!children}
          {...stylex.props(styles.title, shared.focus, changed && styles.changed)}
        >
          <Icon
            name="chevron"
            size={12}
            style={[styles.arrow, open && styles.open, !children && styles.nothing]}
          />
          <span
            title={hint === undefined ? title : `${title}\n${hint}`}
            {...stylex.props(styles.name, shared.ellipsis)}
          >
            {title}
          </span>
          {!open && summary !== "" && (
            <span title={summary} {...stylex.props(shared.ellipsis, styles.summary)}>
              {summary}
            </span>
          )}
        </Base.Trigger>
        {actions && <span {...stylex.props(styles.actions)}>{actions}</span>}
      </div>
      {children && (
        <Base.Panel {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.content)}>{children}</div>
        </Base.Panel>
      )}
    </Base.Root>
  );
}

/** Lines in a `FieldList` that can be folded. What is in `children` is shown in both cases. */
export function Subsection({
  title,
  open,
  hidden,
  onToggle,
  children,
}: {
  readonly title: string;
  readonly open: boolean;
  /** How many lines are not in `children` now. */
  readonly hidden: number;
  onToggle(open: boolean): void;
  readonly children: ReactNode;
}) {
  return (
    <div role="group" aria-label={title} {...stylex.props(styles.sub)}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => onToggle(!open)}
        {...stylex.props(styles.subHead, shared.focus)}
      >
        <Icon name="chevron" size={12} style={[styles.arrow, open && styles.open]} />
        {title}
        {hidden > 0 && <span {...stylex.props(shared.number)}>{hidden}</span>}
      </button>
      {children}
    </div>
  );
}
