import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { AxisField, NumberField, Select } from "../../ui";
import { color, font, size, space } from "../../ui/tokens.stylex";

export const styles = stylex.create({
  backdrop: { position: "fixed", inset: 0, zIndex: 10, backgroundColor: color.scrim },
  workspace: {
    position: "fixed",
    inset: "2vh 1.5vw",
    zIndex: 10,
    display: "grid",
    gridTemplateRows: "min-content minmax(0, 1fr) clamp(190px, 31vh, 420px)",
    backgroundColor: color.panel,
    color: color.ink,
    boxShadow: color.shadow,
    borderRadius: 8,
    overflow: "hidden",
    fontSize: size.text,
    outline: "none",
  },
  main: {
    display: "grid",
    gridTemplateColumns: "clamp(178px, 17vw, 285px) minmax(210px, 1fr) clamp(252px, 23vw, 338px)",
    minHeight: 0,
    overflow: "auto",
  },
  body: {
    display: "flex",
    flexDirection: "column",
    gap: space.m,
    minWidth: 0,
    minHeight: 0,
    padding: space.m,
    overflow: "hidden",
  },
  section: {
    overflow: "auto",
    scrollbarGutter: "stable",
    minHeight: 0,
    display: "grid",
    gap: space.m,
    gridTemplateColumns: "minmax(0,1fr)",
    alignContent: "start",
    paddingBlock: space.s,
  },
  trackHead: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) max-content",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    width: "100%",
  },
  trackName: {
    minWidth: 0,
    width: "100%",
    paddingInline: space.s,
    justifyContent: "start",
    overflow: "hidden",
  },
  actionTray: {
    position: "absolute",
    bottom: 8,
    left: "50%",
    transform: "translateX(-50%)",
    display: "flex",
    gap: space.s,
    backgroundColor: color.raised,
    padding: space.s,
    borderRadius: 6,
    boxShadow: color.shadow,
  },
  strip: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.s, minWidth: 0 },
  toolbar: {
    display: "flex",
    minWidth: 0,
    alignItems: "center",
    padding: space.s,
    gap: space.s,
    backgroundColor: color.rail,
    overflowX: "auto",
    whiteSpace: "nowrap",
    flexShrink: 0,
  },
  title: {
    fontWeight: font.strong,
    overflow: "hidden",
    textOverflow: "ellipsis",
    whiteSpace: "nowrap",
    minWidth: 0,
  },
  hierarchy: { display: "grid", gridTemplateRows: "auto minmax(0,1fr) auto" },
  tree: { minHeight: 0, flex: "1 1 auto", overflow: "auto" },
  item: {
    display: "flex",
    justifyContent: "start",
    paddingInline: space.s,
    width: "100%",
    maxWidth: "100%",
    fontWeight: font.regular,
  },
  heading: { fontSize: size.small, fontWeight: font.strong, color: color.muted },
  copy: {
    fontSize: size.small,
    color: color.muted,
    overflowWrap: "anywhere",
    fontVariantNumeric: "tabular-nums",
  },
  error: { color: color.error, overflowWrap: "anywhere" },
  toast: {
    position: "absolute",
    bottom: 8,
    insetInline: 8,
    padding: space.m,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    borderRadius: 6,
    maxHeight: "45%",
    overflow: "auto",
    overflowWrap: "anywhere",
  },
  field: {
    display: "grid",
    alignItems: "center",
    gridTemplateColumns: "minmax(64px, 0.75fr) minmax(0, 1fr)",
    gap: space.m,
    minWidth: 0,
  },
  axes: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fit, minmax(60px, 1fr))",
    gap: space.s,
  },
  plant: { display: "grid", gridTemplateColumns: "minmax(0,1fr)", gap: space.s, minWidth: 0 },
  stage: {
    position: "relative",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: color.canvas,
    overflow: "hidden",
  },
  canvas: {
    display: "block",
    width: "100%",
    height: "100%",
    touchAction: "none",
    outlineOffset: -2,
  },
  timeline: { display: "grid", gridTemplateRows: "auto minmax(0,1fr)", minHeight: 0, minWidth: 0 },
  numeric: {
    display: "grid",
    gridTemplateColumns: "max-content 60px",
    alignItems: "center",
    gap: space.s,
    flexShrink: 0,
  },
  time: { fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", fontSize: size.small },
  right: { marginInlineStart: "auto" },
  fill: { flex: "1 1 auto", minWidth: 0 },
  select: { width: "auto", maxWidth: "100%", minWidth: 0 },
  compact: { flex: "0 0 auto" },
  header: {
    display: "flex",
    alignItems: "center",
    minWidth: 0,
    gap: space.s,
    paddingInlineEnd: space.m,
    backgroundColor: color.rail,
  },
  narrow: { maxWidth: "min(18vw,260px)", minWidth: 0, flexShrink: 0, display: "grid" },
});

export function Choice<T extends string>({
  label,
  value,
  options,
  change,
  disabled = false,
}: {
  label: string;
  value: T;
  options: readonly (T | { value: T; title: string })[];
  change(value: T): void;
  disabled?: boolean;
}) {
  return (
    <Select
      label={label}
      value={value}
      items={options.map((item) =>
        typeof item === "string" ? { title: item, value: item } : item,
      )}
      onChange={change}
      disabled={disabled}
      style={styles.select}
    />
  );
}

/** Numeric drags stay provisional until the control releases its pointer. */
export function Numbers({
  label,
  values,
  change,
  step = 0.01,
  min = -1e9,
  max = 1e9,
  axes = "XYZW",
  disabled = false,
}: {
  label: string;
  values: readonly number[];
  change(values: number[]): void;
  step?: number;
  min?: number;
  max?: number;
  axes?: string;
  disabled?: boolean;
}) {
  const [preview, setPreview] = useState<number[] | null>(null);
  return (
    <div {...stylex.props(styles.axes)}>
      {(preview ?? values).map((value, i) => {
        const axis = axes[i] ?? String(i + 1);
        const updated = (v: number) => values.map((n, j) => (i === j ? v : n));
        return (
          <AxisField
            key={i}
            axis={axis}
            label={label + " " + axis}
            value={value}
            step={step}
            min={min}
            max={max}
            readOnly={disabled}
            onChange={(v) => change(updated(v))}
            onDrag={() => {
              let next: number[] | undefined;
              return {
                update(v) {
                  next = updated(v);
                  setPreview(next);
                },
                bail() {
                  setPreview(null);
                },
                commit() {
                  setPreview(null);
                  if (next) change(next);
                },
              };
            }}
          />
        );
      })}
    </div>
  );
}

export function Scalar({
  label,
  value,
  change,
  min = 0,
  max = 1e6,
  step = 0.01,
}: {
  label: string;
  value: number;
  change(v: number): void;
  min?: number;
  max?: number;
  step?: number;
}) {
  const [preview, setPreview] = useState<number | null>(null);
  return (
    <div {...stylex.props(styles.numeric)}>
      <NumberField
        label={label}
        value={preview ?? value}
        min={min}
        max={max}
        step={step}
        onChange={change}
        onDrag={() => {
          let next = value;
          return {
            update(v) {
              next = v;
              setPreview(v);
            },
            bail() {
              setPreview(null);
            },
            commit() {
              setPreview(null);
              if (next !== value) change(next);
            },
          };
        }}
      />
    </div>
  );
}
