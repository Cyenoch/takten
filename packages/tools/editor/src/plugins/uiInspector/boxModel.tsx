import type { InspectedBoxModel } from "@takten/ui";
import * as stylex from "@stylexjs/stylex";

import { shared } from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";

const styles = stylex.create({
  wrap: {
    display: "flex",
    flexDirection: "column",
    gap: space.s,
    userSelect: "none",
  },
  outer: {
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    backgroundColor: color.rail,
    padding: 3,
    userSelect: "none",
  },
  borderLayer: {
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.lineStrong,
    borderRadius: radius.sm,
    backgroundColor: color.field,
    padding: 3,
    userSelect: "none",
  },
  paddingLayer: {
    borderWidth: 1,
    borderStyle: "dashed",
    borderColor: color.line,
    borderRadius: radius.sm,
    backgroundColor: color.panel,
    padding: 3,
    userSelect: "none",
  },
  contentBox: {
    display: "flex",
    alignItems: "center",
    justifyContent: "center",
    minHeight: 24,
    borderWidth: 1,
    borderStyle: "solid",
    borderColor: color.accent,
    borderRadius: radius.sm,
    backgroundColor: color.accentSoft,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    paddingInline: space.m,
  },
  grid: {
    display: "grid",
    gridTemplateColumns: "34px 1fr 34px",
    gridTemplateRows: "16px auto 16px",
    alignItems: "center",
    justifyItems: "center",
    gap: 2,
  },
  label: {
    position: "relative",
    fontSize: "10px",
    color: color.muted,
    textTransform: "lowercase",
    userSelect: "none",
  },
  topVal: {
    gridColumn: "2",
    gridRow: "1",
    fontSize: size.small,
    color: color.inkSecondary,
    userSelect: "text",
  },
  rightVal: {
    gridColumn: "3",
    gridRow: "2",
    fontSize: size.small,
    color: color.inkSecondary,
    userSelect: "text",
  },
  bottomVal: {
    gridColumn: "2",
    gridRow: "3",
    fontSize: size.small,
    color: color.inkSecondary,
    userSelect: "text",
  },
  leftVal: {
    gridColumn: "1",
    gridRow: "2",
    fontSize: size.small,
    color: color.inkSecondary,
    userSelect: "text",
  },
  center: {
    gridColumn: "2",
    gridRow: "2",
    width: "100%",
  },
  topRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    width: "100%",
    gridColumn: "1 / -1",
    gridRow: "1",
    paddingInline: space.xs,
  },
  posRow: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    fontSize: size.small,
    color: color.muted,
  },
  numValue: {
    color: color.ink,
    userSelect: "text",
    cursor: "text",
  },
});

const fmt = (value: number): string => {
  if (!Number.isFinite(value)) return "0";
  const rounded = Math.round(value * 100) / 100;
  return String(rounded === 0 ? 0 : rounded);
};

function EdgeRing({
  name,
  top,
  right,
  bottom,
  left,
  boxStyle,
  children,
}: {
  readonly name: string;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
  readonly boxStyle: typeof styles.outer | typeof styles.borderLayer | typeof styles.paddingLayer;
  readonly children: React.ReactNode;
}) {
  return (
    <div {...stylex.props(boxStyle, styles.grid)} data-box-layer={name}>
      <div {...stylex.props(styles.topRow)}>
        <span {...stylex.props(styles.label)}>{name}</span>
        <span data-selectable="true" {...stylex.props(styles.topVal, shared.number)}>
          {fmt(top)}
        </span>
        <span style={{ width: 28 }} />
      </div>
      <span data-selectable="true" {...stylex.props(styles.leftVal, shared.number)}>
        {fmt(left)}
      </span>
      <div {...stylex.props(styles.center)}>{children}</div>
      <span data-selectable="true" {...stylex.props(styles.rightVal, shared.number)}>
        {fmt(right)}
      </span>
      <span data-selectable="true" {...stylex.props(styles.bottomVal, shared.number)}>
        {fmt(bottom)}
      </span>
    </div>
  );
}

/** Concentric DevTools box-model diagram displaying resolved margin, border, padding, and content rects. */
export function BoxModelDiagram({ boxModel }: { readonly boxModel: InspectedBoxModel }) {
  const { margin, border, padding, width, height, x, y } = boxModel;
  const contentW = Math.max(0, width - border.left - border.right - padding.left - padding.right);
  const contentH = Math.max(0, height - border.top - border.bottom - padding.top - padding.bottom);

  return (
    <div {...stylex.props(styles.wrap)} data-ui-box-model="">
      <div {...stylex.props(styles.posRow)}>
        <span>Box Origin</span>
        <span data-selectable="true" {...stylex.props(styles.numValue, shared.number)}>
          x: {fmt(x)}, y: {fmt(y)}
        </span>
      </div>
      <EdgeRing
        name="margin"
        top={margin.top}
        right={margin.right}
        bottom={margin.bottom}
        left={margin.left}
        boxStyle={styles.outer}
      >
        <EdgeRing
          name="border"
          top={border.top}
          right={border.right}
          bottom={border.bottom}
          left={border.left}
          boxStyle={styles.borderLayer}
        >
          <EdgeRing
            name="padding"
            top={padding.top}
            right={padding.right}
            bottom={padding.bottom}
            left={padding.left}
            boxStyle={styles.paddingLayer}
          >
            <div {...stylex.props(styles.contentBox, shared.number)} data-selectable="true">
              {fmt(contentW)} × {fmt(contentH)}
            </div>
          </EdgeRing>
        </EdgeRing>
      </EdgeRing>
    </div>
  );
}
