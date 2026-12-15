import * as stylex from "@stylexjs/stylex";
import { Children, createContext, useContext, type ComponentProps, type ReactNode } from "react";

import { Icon, type IconSource } from "./icon";
import { color, radius, size, space } from "./tokens.stylex";
import { Tooltip } from "./tooltip";

const styles = stylex.create({
  list: { display: "grid", gap: size.field, containerType: "inline-size" },
  row: {
    position: "relative",
    display: "grid",
    gridTemplateColumns: `clamp(${size.label}, 38%, 168px) minmax(0, 1fr)`,
    alignItems: "center",
    columnGap: space.l,
    minHeight: size.control,
    borderRadius: radius.control,
    scrollMarginTop: 36,
  },
  withTools: {
    gridTemplateColumns: `clamp(${size.label}, 38%, 168px) minmax(0, 1fr) auto`,
  },
  withNotes: (count: number) => ({
    gridTemplateColumns: `clamp(calc(${size.label} + ${20 * count}px), calc(38% + ${20 * count}px), ${168 + 20 * count}px) minmax(0, 1fr)`,
  }),
  withToolsAndNotes: (count: number) => ({
    gridTemplateColumns: `clamp(calc(${size.label} + ${20 * count}px), calc(38% + ${20 * count}px), ${168 + 20 * count}px) minmax(0, 1fr) auto`,
  }),
  stacked: {
    gridTemplateColumns: "minmax(0, 1fr) auto",
    rowGap: space.s,
  },
  stackedHeaderEnd: {
    gridColumn: "2 / 3",
    gridRow: "1",
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    justifySelf: "end",
  },
  spaced: { marginTop: space.l },
  alone: { gridAutoFlow: "column", width: "max-content", whiteSpace: "nowrap" },
  one: { gridTemplateColumns: "max-content 72px" },
  two: { gridTemplateColumns: "max-content 148px" },
  found: {
    backgroundColor: color.accentSoft,
    boxShadow: `inset 0 0 0 1.5px ${color.accent}`,
  },
  label: {
    display: "flex",
    alignItems: "center",
    gap: space.xs,
    minWidth: 0,
    color: color.muted,
    userSelect: "none",
  },
  indent: { paddingInlineStart: space.xl },
  /** Truncates cleanly on one line so units never orphan onto a second line. */
  name: {
    minWidth: 0,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
  },
  /** For the notes over its end. */
  noteRoom: (count: number) => ({ paddingInlineEnd: 20 * count }),
  dim: { opacity: 0.55 },
  error: { color: color.error },
  warning: { color: color.warning },
  running: { color: color.run },
  plain: { color: color.muted },
  note: { display: "grid", placeItems: "center", width: 16, height: 16 },
  mark: {
    position: "absolute",
    insetBlock: 0,
    insetInlineStart: -16,
    display: "grid",
    placeItems: "center",
    width: 12,
  },
  dot: { width: 6, height: 6, borderRadius: "50%" },
  dotRunning: { backgroundColor: color.run },
  changed: { color: color.prefab },
  draggable: {
    cursor: "ew-resize",
    touchAction: "none",
    color: { default: color.muted, ":hover": color.ink },
  },
  unit: { fontSize: size.small, color: color.muted, whiteSpace: "nowrap" },
  // Over the end of the label, so that the control keeps its size when they come.
  end: {
    position: "absolute",
    insetBlock: 0,
    insetInlineEnd: 0,
    gridColumn: "1 / 2",
    display: "flex",
    alignItems: "center",
  },
  actions: {
    display: "flex",
    backgroundColor: color.panel,
    opacity: {
      default: 0,
      [stylex.when.ancestor(":hover")]: 1,
      [stylex.when.ancestor(":focus-within")]: 1,
    },
  },
  tools: { display: "flex" },
  pair: {
    display: "grid",
    gridTemplateColumns: { default: "1fr 1fr", "@container (max-width: 225px)": "1fr" },
    gap: space.s,
    minWidth: 0,
  },
});

/** What the label has to know of its row. */
const RowLook = createContext<{
  readonly problem: "error" | "warning" | undefined;
  readonly notes: number;
  readonly indent: boolean;
}>({ problem: undefined, notes: 0, indent: false });

/** Fields below each other, with their labels in one column. */
export function FieldList({ children }: { readonly children: ReactNode }) {
  return <div {...stylex.props(styles.list)}>{children}</div>;
}

/** A label, its control, and buttons for it. */
export function FieldRow({
  found = false,
  dim = false,
  indent = false,
  spaced = false,
  stacked = false,
  alone,
  problem,
  mark,
  notes,
  actions,
  tools,
  children,
}: {
  /** Something led here, e.g. a problem. */
  readonly found?: boolean;
  /** Its value has no effect now. */
  readonly dim?: boolean;
  /** Nested row: indents only the label, while the value keeps the column of its parent list. */
  readonly indent?: boolean;
  /** Extra room above the row, e.g. before a group of nested items. */
  readonly spaced?: boolean;
  /** Label and tools on row 1, value spanning full width on row 2. */
  readonly stacked?: boolean;
  /** Not in a `FieldList`: as wide as its label and this many numbers need. */
  readonly alone?: "one" | "two";
  /** Something is wrong with its value. */
  readonly problem?: "error" | "warning" | undefined;
  /** Fixed mark at the left edge of the label, in one column across rows. */
  readonly mark?: ReactNode;
  /** At the end of the label, which makes room for them: each a `FieldNote` or a small button. */
  readonly notes?: ReactNode;
  /** What can be done with its value. They show while the pointer or the focus is in the row. */
  readonly actions?: ReactNode;
  /** Buttons that switch how the value is given. They are always there. */
  readonly tools?: ReactNode;
  /** A `FieldLabel` and the control. */
  readonly children: ReactNode;
}) {
  const noteList = Children.toArray(notes);
  const noteCount = !stacked && !alone ? noteList.length : 0;
  return (
    <div
      data-problem={problem}
      data-found={found || undefined}
      {...stylex.props(
        stylex.defaultMarker(),
        styles.row,
        Boolean(tools) && !stacked && styles.withTools,
        noteCount > 0 &&
          (tools ? styles.withToolsAndNotes(noteCount) : styles.withNotes(noteCount)),
        stacked && styles.stacked,
        spaced && styles.spaced,
        alone && styles.alone,
        alone && styles[alone],
        found && styles.found,
        dim && styles.dim,
      )}
    >
      {mark}
      <RowLook value={{ problem, notes: stacked ? 0 : noteList.length, indent }}>
        {children}
      </RowLook>
      {stacked ? (
        (actions || noteList.length > 0 || tools) && (
          <span {...stylex.props(styles.stackedHeaderEnd)}>
            {actions && <span {...stylex.props(styles.actions)}>{actions}</span>}
            {noteList}
            {tools && <span {...stylex.props(styles.tools)}>{tools}</span>}
          </span>
        )
      ) : (
        <>
          {tools && <span {...stylex.props(styles.tools)}>{tools}</span>}
          {(actions || noteList.length > 0) && (
            <span {...stylex.props(styles.end)}>
              {actions && <span {...stylex.props(styles.actions)}>{actions}</span>}
              {noteList}
            </span>
          )}
        </>
      )}
    </div>
  );
}

/** A fixed dot at the left edge of the label, aligned across all rows. */
export function FieldDot({
  tone = "running",
  text,
}: {
  readonly tone?: "running";
  readonly text: string;
}) {
  return (
    <Tooltip text={text}>
      <span role="img" aria-label={text} {...stylex.props(styles.mark)}>
        <span {...stylex.props(styles.dot, tone === "running" && styles.dotRunning)} />
      </span>
    </Tooltip>
  );
}

/** Says something about a field without taking room from its value. */
export function FieldNote({
  icon,
  tone = "plain",
  text,
}: {
  readonly icon: IconSource;
  /** `running` for what the running game did. */
  readonly tone?: "plain" | "warning" | "error" | "running";
  readonly text: string;
}) {
  return (
    <Tooltip text={text}>
      <span role="img" aria-label={text} {...stylex.props(styles.note, styles[tone])}>
        <Icon name={icon} size={12} />
      </span>
    </Tooltip>
  );
}

export function FieldLabel({
  children,
  hint,
  unit,
  changed = false,
  draggable = false,
  ...pointer
}: {
  readonly children: string;
  /** In the tooltip below the label itself, e.g. its name in code. */
  readonly hint?: string | undefined;
  /** Of every value behind it. */
  readonly unit?: string | undefined;
  /** It differs from the prefab. */
  readonly changed?: boolean | undefined;
  readonly draggable?: boolean;
} & Pick<
  ComponentProps<"span">,
  "onPointerDown" | "onPointerMove" | "onPointerUp" | "onPointerCancel"
>) {
  const { problem, notes, indent } = useContext(RowLook);
  return (
    <span
      {...pointer}
      title={hint === undefined ? children : `${children}\n${hint}`}
      {...stylex.props(
        styles.label,
        indent && styles.indent,
        notes > 0 && styles.noteRoom(notes),
        draggable && styles.draggable,
        changed && styles.changed,
        problem && styles[problem],
      )}
    >
      <span {...stylex.props(styles.name)}>
        {children}
        {unit !== undefined && (
          <>
            {"\u00a0"}
            <span {...stylex.props(styles.unit)}>{unit}</span>
          </>
        )}
      </span>
    </span>
  );
}

/** Two controls in the place of one. */
export function Pair({ children }: { readonly children: ReactNode }) {
  return <span {...stylex.props(styles.pair)}>{children}</span>;
}
