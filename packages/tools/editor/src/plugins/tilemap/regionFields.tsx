import type { Rect } from "@takten/math";
import * as stylex from "@stylexjs/stylex";

import { t } from "../../client/api";
import { AxisField } from "../../ui";

const words = t.wfc;
const styles = stylex.create({ axis: { width: 64 } });

export function RegionFields({
  region,
  set,
}: {
  readonly region: Rect;
  readonly set: (change: Partial<Rect>) => void;
}) {
  const field = (key: keyof Rect, least: number) => (
    <span key={key} {...stylex.props(styles.axis)}>
      <AxisField
        axis={words.axes[key]}
        label={`${words.region} ${words.axes[key]}`}
        value={region[key]}
        min={least}
        max={1e6}
        step={1}
        integer
        onChange={(value) => set({ [key]: value })}
        onDrag={() => ({
          update: (value) => set({ [key]: value }),
          commit() {},
          bail: () => set(region),
        })}
      />
    </span>
  );
  return (
    <>
      {field("x", -1e6)}
      {field("y", -1e6)}
      {field("width", 1)}
      {field("height", 1)}
    </>
  );
}
