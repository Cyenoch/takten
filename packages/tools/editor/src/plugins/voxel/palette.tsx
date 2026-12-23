import * as stylex from "@stylexjs/stylex";
import {
  voxelColors,
  voxelUsage,
  type VoxelChange,
  type VoxelGrid,
  type VoxelSelector,
} from "@takten/voxel";
import { useMemo, useState } from "react";
import { Button, ColorInput, FieldLabel, FieldRow, TextInput } from "../../ui";
import { color, radius, space } from "../../ui/tokens.stylex";
import { dragValue, NumberControl, Options, styles, words } from "./controls";

const paletteStyles = stylex.create({
  slots: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill,minmax(28px,1fr))",
    gap: space.xs,
  },
  chip: { width: "100%", minWidth: 0, paddingInline: 0 },
  well: (value: string) => ({
    width: "100%",
    height: 22,
    display: "grid",
    placeItems: "center",
    backgroundColor: value,
    borderRadius: radius.sm,
    boxShadow: `inset 0 0 0 1px ${color.outline}`,
  }),
  tick: {
    display: "grid",
    placeItems: "center",
    width: 14,
    height: 14,
    backgroundColor: color.panel,
    color: color.ink,
    borderRadius: radius.sm,
    fontWeight: 600,
  },
});

import { uniqueId } from "./model";

export function Palette({
  grid,
  selected,
  select,
  paint,
  pick,
  preview,
  recent,
  swap,
}: {
  grid: VoxelGrid;
  selected: Uint8Array;
  select: VoxelSelector;
  paint: { fg: string; bg: string; revision: number };
  pick(id: string): void;
  preview(...changes: VoxelChange[]): void;
  recent: readonly string[];
  swap(): void;
}) {
  const { doc } = grid;
  const { fg, bg } = paint;
  const colors = useMemo(() => voxelColors(doc), [doc]);
  const rows = useMemo(() => voxelUsage(grid), [grid]);
  const usage = rows.find((row) => row.id === fg);
  const [filter, setFilter] = useState("");
  const [show, setShow] = useState<"all" | "used" | "unused">("all");
  const [steps, setSteps] = useState(5);
  // Taking another sample, even from the same swatch, starts a new edit.
  const [draft, setDraft] = useState<{ paint: typeof paint; color: string }>();
  const rgb = draft?.paint === paint ? draft.color : (doc.palette[fg] ?? "#FFFFFF");
  const groups = doc.paletteGroups ?? [];
  const lock = doc.lockedSwatches?.includes(fg) ?? false;
  const nextId = uniqueId(colors, "paint");
  const [name, setName] = useState("");
  const group = groups.find((g) => g.swatches.includes(fg));
  const family = group?.swatches ?? colors;
  const used = useMemo(() => {
    const counts = new Map<string, number>();
    for (let i = 0; i < selected.length; i++)
      if (selected[i]) {
        const id = grid.swatches[grid.cells[i]! - 1]!;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    return counts;
  }, [selected, grid]);
  function slots(ids: readonly string[]) {
    const shown = ids.filter((id) => {
      const row = rows.find((r) => r.id === id);
      return (
        row &&
        (show === "all" || (show === "used") === row.operations > 0) &&
        (id + " " + row.color).toLowerCase().includes(filter.toLowerCase())
      );
    });
    if (!shown.length) return null;
    return (
      <div {...stylex.props(paletteStyles.slots)}>
        {shown.map((id) => {
          const label = id + " " + doc.palette[id];
          return (
            <Button
              key={id}
              title={label}
              aria-label={label}
              pressed={id === fg}
              look="quiet"
              style={paletteStyles.chip}
              onClick={() => pick(id)}
              onKeyDown={(event) => {
                const { key, currentTarget } = event;
                if (!["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"].includes(key)) return;
                event.preventDefault();
                event.stopPropagation();
                const buttons = Array.from(
                  currentTarget
                    .closest("[data-swatches]")!
                    .querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
                );
                const columns = Math.max(
                  1,
                  Math.round(currentTarget.parentElement!.clientWidth / currentTarget.offsetWidth),
                );
                const step =
                  key === "ArrowRight"
                    ? 1
                    : key === "ArrowLeft"
                      ? -1
                      : key === "ArrowDown"
                        ? columns
                        : -columns;
                const target =
                  buttons[
                    (buttons.indexOf(currentTarget) + step + buttons.length) % buttons.length
                  ];
                target?.focus();
                target?.click();
              }}
            >
              <span {...stylex.props(paletteStyles.well(doc.palette[id]!))}>
                {(id === fg || id === bg) && (
                  <span {...stylex.props(paletteStyles.tick)}>{id === fg ? "A" : "B"}</span>
                )}
              </span>
            </Button>
          );
        })}
      </div>
    );
  }
  const change = (value: string) => setDraft({ paint, color: value.toUpperCase() });
  const id = name.trim() || nextId;
  const duplicates = rows.filter((row) => row.color === doc.palette[fg] && row.id !== fg);
  const remaining = colors.filter((id) => !groups.some((g) => g.swatches.includes(id)));
  return (
    <div {...stylex.props(styles.column)}>
      <div {...stylex.props(styles.pair)}>
        <TextInput
          label={words.filter}
          placeholder={words.filter}
          value={filter}
          onChange={setFilter}
        />
        <Options
          label={words.filter}
          value={show}
          items={["all", "used", "unused"] as const}
          onChange={setShow}
        />
      </div>
      <div data-swatches {...stylex.props(styles.column)}>
        {recent.length > 0 && (
          <>
            <FieldLabel>{words.recent}</FieldLabel>
            {slots(recent)}
          </>
        )}
        {groups.map((g) => (
          <div key={g.id}>
            <FieldLabel>{g.label}</FieldLabel>
            {slots(g.swatches)}
          </div>
        ))}
        {remaining.length > 0 && (
          <>
            <FieldLabel>{words.ungrouped}</FieldLabel>
            {slots(remaining)}
          </>
        )}
      </div>
      <div {...stylex.props(styles.row)}>
        <Button onClick={swap} disabled={!bg}>
          {words.swap}
        </Button>
        <Button
          aria-label={words.previous}
          disabled={!fg}
          onClick={() => pick(family[(family.indexOf(fg) + family.length - 1) % family.length]!)}
        >
          −
        </Button>
        <Button
          aria-label={words.next}
          disabled={!fg}
          onClick={() => pick(family[(family.indexOf(fg) + 1) % family.length]!)}
        >
          +
        </Button>
        <span {...stylex.props(styles.hint)}>
          {colors.length}/255 · {rows.filter((row) => !row.operations).length} unused
        </span>
      </div>
      <FieldRow>
        <FieldLabel>{fg || words.color}</FieldLabel>
        <ColorInput
          key={paint.revision + ":" + fg}
          label={words.color}
          value={rgb}
          onChange={change}
          onDrag={() => dragValue(rgb, change)}
        />
      </FieldRow>
      {usage && (
        <div {...stylex.props(styles.hint)}>
          {usage.cells} cells · {used.get(fg) ?? 0} selected · {usage.operations} operations ·{" "}
          {usage.hidden} hidden
          <br />
          {usage.parts.join(", ")}
          {duplicates.length > 0 && (
            <div>Same RGB · {duplicates.map((row) => row.id).join(", ")}</div>
          )}
        </div>
      )}
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={!fg || lock || rgb === doc.palette[fg]}
          onClick={() => preview({ kind: "swatch", id: fg, color: rgb })}
        >
          {words.review}
        </Button>
        <Button
          disabled={!fg}
          onClick={() => preview({ kind: "lockSwatch", id: fg, locked: !lock })}
        >
          {lock ? words.unlock : words.lock}
        </Button>
        <Button disabled={!fg || lock} onClick={() => preview({ kind: "removeSwatch", id: fg })}>
          {words.remove}
        </Button>
        <Button
          disabled={!fg || lock || fg === bg}
          onClick={() => preview({ kind: "merge", mapping: { [fg]: bg } })}
        >
          {words.merge}
        </Button>
      </div>
      <TextInput label={words.swatchId} value={name} placeholder={nextId} onChange={setName} />
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={colors.includes(id)}
          onClick={() => preview({ kind: "swatch", id, color: rgb })}
        >
          {words.duplicate}
        </Button>
        <Button
          disabled={colors.includes(id) || !used.has(fg)}
          onClick={() =>
            preview(
              { kind: "swatch", id, color: rgb },
              { kind: "remap", select, mapping: { [fg]: id } },
            )
          }
        >
          {words.fork}
        </Button>
      </div>
      <NumberControl label={words.count} value={steps} min={2} max={16} onChange={setSteps} />
      <Button
        disabled={!bg}
        onClick={() => {
          const group = uniqueId(
            groups.map((g) => g.id),
            "ramp",
          );
          preview({
            kind: "ramp",
            group,
            from: rgb,
            to: doc.palette[bg]!,
            ids: Array.from({ length: steps }, (_, i) => group + "." + i),
          });
        }}
      >
        {words.ramp}
      </Button>
      {group && (
        <div {...stylex.props(styles.row)}>
          <FieldLabel>{group.label}</FieldLabel>
          {[-1, 1].map((delta) => {
            const index = groups.indexOf(group);
            return (
              <Button
                key={delta}
                disabled={!groups[index + delta]}
                onClick={() => {
                  const sorted = [...groups];
                  sorted.splice(index, 1);
                  sorted.splice(index + delta, 0, group);
                  preview({ kind: "groups", groups: sorted });
                }}
              >
                {delta < 0 ? words.earlier : words.later}
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}
