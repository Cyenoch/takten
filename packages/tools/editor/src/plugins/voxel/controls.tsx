import * as stylex from "@stylexjs/stylex";
import { maxVoxelAxis, type VoxelAxis, type VoxelPoint } from "@takten/voxel";
import { t } from "../../client/api";
import { Button, AxisField, FieldLabel, FieldRow, NumberField, Select } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";

import { axes, dimensions, point } from "./model";
export { axes, point, zero } from "./model";
export const words = t.voxel;
export const styles = stylex.create({
  column: {
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr)",
    alignContent: "start",
    gap: space.m,
    minWidth: 0,
  },
  form: { display: "grid", gap: space.l, width: 300, maxWidth: "90vw", padding: space.l },
  row: { display: "flex", gap: space.s, alignItems: "center", flexWrap: "wrap", minWidth: 0 },
  line: { display: "flex", gap: space.s, alignItems: "center", minWidth: 0 },
  pair: {
    display: "grid",
    gridTemplateColumns: "repeat(2,minmax(0,1fr))",
    gap: space.s,
    alignItems: "center",
    minWidth: 0,
  },
  compact: { width: 114 },
  fit: { flexShrink: 1, minWidth: 0 },
  numbers: {
    display: "grid",
    gridTemplateColumns: "repeat(3,minmax(0,1fr))",
    gap: space.xs,
    minWidth: 0,
  },
  hint: {
    fontSize: size.small,
    color: color.muted,
    overflowWrap: "anywhere",
    fontVariantNumeric: "tabular-nums",
  },
  error: { color: color.error, overflowWrap: "anywhere", whiteSpace: "pre-wrap" },
  grow: { flex: "1 1 0", minWidth: 0 },
  swatch: (value: string) => ({
    display: "inline-block",
    flexShrink: 0,
    width: 18,
    height: 18,
    backgroundColor: value,
    borderRadius: radius.sm,
    boxShadow: `inset 0 0 0 1px ${color.outline}`,
  }),
});

export function dragValue<T>(value: T, update: (next: T) => void) {
  return { update, commit() {}, bail: () => update(value) };
}

export function NumberControl({
  label,
  value,
  onChange,
  min = -maxVoxelAxis,
  max = maxVoxelAxis,
  step = 1,
}: {
  label: string;
  value: number;
  onChange(next: number): void;
  min?: number;
  max?: number;
  step?: number;
}) {
  return (
    <FieldRow>
      <NumberField
        label={label}
        value={value}
        onChange={onChange}
        onDrag={() => dragValue(value, onChange)}
        min={min}
        max={max}
        step={step}
        integer={step === 1}
      />
    </FieldRow>
  );
}
export function Coordinates({
  label,
  value,
  onChange,
  min = -maxVoxelAxis,
  step = 1,
}: {
  label: string;
  value: VoxelPoint;
  onChange(next: VoxelPoint): void;
  min?: number;
  step?: number;
}) {
  return (
    <div {...stylex.props(styles.column)}>
      <FieldLabel>{label}</FieldLabel>
      <div {...stylex.props(styles.numbers)}>
        {axes.map((axis, i) => {
          const change = (next: number) => onChange(point((a) => (a === i ? next : value[a])));
          return (
            <AxisField
              key={axis}
              label={label + " " + axis.toUpperCase()}
              axis={axis.toUpperCase()}
              value={value[i]}
              min={min}
              max={maxVoxelAxis}
              step={step}
              integer={step === 1}
              onChange={change}
              onDrag={() => dragValue(value[i]!, change)}
            />
          );
        })}
      </div>
    </div>
  );
}
export function Options<const T extends string>({
  label,
  value,
  items,
  onChange,
  compact,
}: {
  compact?: boolean;
  label: string;
  value: T;
  items: readonly T[];
  onChange(next: NoInfer<T>): void;
}) {
  return (
    <Select
      style={compact ? styles.compact : styles.fit}
      label={label}
      value={value}
      items={items.map((item) => ({
        value: item,
        title: words[item as keyof typeof words] ?? item.toUpperCase(),
      }))}
      onChange={onChange}
    />
  );
}
type Planes = Partial<Record<VoxelAxis, number>>;
export function Mirror({
  size,
  value,
  onChange,
}: {
  size: VoxelPoint;
  value: Planes;
  onChange(planes: Planes): void;
}) {
  return (
    <>
      <div {...stylex.props(styles.row)}>
        <FieldLabel>{words.mirror}</FieldLabel>
        {axes.map((axis, i) => (
          <Button
            key={axis}
            pressed={value[axis] !== undefined}
            onClick={() => {
              const mirror = { ...value };
              if (mirror[axis] === undefined) mirror[axis] = size[i]! / 2;
              else delete mirror[axis];
              onChange(mirror);
            }}
          >
            {axis.toUpperCase()}
          </Button>
        ))}
      </div>
      {axes.map(
        (axis) =>
          value[axis] !== undefined && (
            <NumberControl
              key={axis}
              label={words.plane + " " + axis.toUpperCase()}
              step={0.5}
              value={value[axis]!}
              onChange={(next) => onChange({ ...value, [axis]: next })}
            />
          ),
      )}
    </>
  );
}
export function GridControls({
  size,
  pivot,
  scale,
  setSize,
  setPivot,
  setScale,
}: {
  size: VoxelPoint;
  pivot: VoxelPoint;
  scale: number;
  setSize(next: VoxelPoint): void;
  setPivot(next: VoxelPoint): void;
  setScale(next: number): void;
}) {
  return (
    <>
      <Coordinates label={words.size} value={size} min={1} onChange={setSize} />
      <NumberControl
        label={words.scale}
        value={scale}
        min={0.000001}
        max={Number.MAX_VALUE}
        step={0.01}
        onChange={setScale}
      />
      <Coordinates label={words.pivot} value={pivot} min={0} step={0.5} onChange={setPivot} />
      <div {...stylex.props(styles.hint)}>{dimensions(size, scale)}</div>
    </>
  );
}
