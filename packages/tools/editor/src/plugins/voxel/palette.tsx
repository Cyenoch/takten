import * as stylex from "@stylexjs/stylex";
import {
  voxelColor,
  voxelUsage,
  type VoxelChange,
  type VoxelGrid,
  type VoxelSelector,
} from "@takten/voxel";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import {
  Button,
  ColorInput,
  dragValue,
  FieldLabel,
  FieldList,
  IconButton,
  Menu,
  MenuItems,
  MenuSeparator,
  SearchInput,
  shared,
  Subsection,
  TextInput,
} from "../../ui";
import { color, font, radius, space } from "../../ui/tokens.stylex";
import { NumberControl, Options, styles, words } from "./controls";

import { uniqueId } from "./model";

const filters = ["all", "used", "unused", "recent"] as const;
const paletteStyles = stylex.create({
  slots: {
    display: "grid",
    gridTemplateColumns: "repeat(auto-fill,minmax(23px,1fr))",
    gap: space.xs,
  },
  search: { display: "grid", gridTemplateColumns: "minmax(0,1fr) 82px", gap: space.s },
  library: { maxHeight: "min(32vh, 240px)", overflowY: "auto", padding: space.xs },
  chip: { width: "100%", minWidth: 0, paddingInline: 0, outlineOffset: 0, height: 24 },
  name: { fontWeight: font.strong },
  // Subsection puts the inspector chevron in the left margin.
  sections: { paddingInlineStart: 16 },
  section: { paddingTop: space.s },
  actions: { gap: space.xs },
  create: { flexGrow: 1 },
  well: (value: string) => ({
    width: "100%",
    height: "100%",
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

function PaletteSection({ title, children }: { title: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <Subsection title={title} open={open} hidden={0} onToggle={setOpen}>
      <div hidden={!open}>
        <FieldList>{children}</FieldList>
      </div>
    </Subsection>
  );
}

function navigateSwatches(event: KeyboardEvent<HTMLButtonElement>) {
  const { key, currentTarget } = event;
  if (!["ArrowLeft", "ArrowRight", "ArrowDown", "ArrowUp"].includes(key)) return;
  event.preventDefault();
  event.stopPropagation();
  const buttons = Array.from(
    currentTarget
      .closest("[data-swatches]")!
      .querySelectorAll<HTMLButtonElement>("button[aria-pressed]"),
  );
  const delta = key === "ArrowLeft" || key === "ArrowUp" ? -1 : 1;
  let target: HTMLButtonElement;
  if (key === "ArrowLeft" || key === "ArrowRight") {
    target = buttons[(buttons.indexOf(currentTarget) + delta + buttons.length) % buttons.length]!;
  } else {
    // Named groups can end with a short row. Keep the column when it exists.
    const rows = [...new Set(buttons.map((button) => button.offsetTop))];
    if (rows.length === 1) return;
    const y = rows[(rows.indexOf(currentTarget.offsetTop) + delta + rows.length) % rows.length];
    const row = buttons.filter((button) => button.offsetTop === y);
    target = row.find((button) => button.offsetLeft === currentTarget.offsetLeft) ?? row.at(-1)!;
  }
  if (target !== currentTarget) {
    target.focus();
    target.click();
  }
}

export function Palette({
  grid,
  selected,
  select,
  paint,
  pick,
  preview,
  recent,
  children,
}: {
  grid: VoxelGrid;
  selected: Uint8Array;
  select: VoxelSelector;
  paint: { fg: string; bg: string; revision: number };
  pick(id: string): void;
  preview(...changes: VoxelChange[]): void;
  recent: readonly string[];
  children?: ReactNode;
}) {
  const { doc } = grid;
  const { fg, bg } = paint;
  const rows = useMemo(() => voxelUsage(grid), [grid]);
  const colors = rows.map((row) => row.id);
  const usage = rows.find((row) => row.id === fg);
  const [filter, setFilter] = useState("");
  const [show, setShow] = useState<(typeof filters)[number]>("all");
  const [steps, setSteps] = useState(5);
  // Taking another sample, even from the same swatch, starts a new edit.
  const [draft, setDraft] = useState<{ paint: typeof paint; color: string }>();
  const swatch = doc.palette[fg];
  const rgb = draft?.paint === paint ? draft.color : (usage?.color ?? "#FFFFFF");
  const edited = typeof swatch === "object" ? { ...swatch, color: rgb } : rgb;
  const groups = doc.paletteGroups ?? [];
  const lock = doc.lockedSwatches?.includes(fg) ?? false;
  const nextId = uniqueId(colors, "paint");
  const [name, setName] = useState("");
  const group = groups.find((g) => g.swatches.includes(fg));
  const used = useMemo(() => {
    const counts = new Map<string, number>();
    for (let i = 0; i < selected.length; i++)
      if (selected[i]) {
        const id = grid.swatches[grid.cells[i]! - 1]!;
        counts.set(id, (counts.get(id) ?? 0) + 1);
      }
    return counts;
  }, [selected, grid]);
  const query = filter.trim().toLowerCase();
  const visible = new Set(
    rows
      .filter((row) => {
        if (show === "recent" && !recent.includes(row.id)) return false;
        if (show === "used" && !row.operations) return false;
        if (show === "unused" && row.operations) return false;
        return (row.id + " " + row.color).toLowerCase().includes(query);
      })
      .map((row) => row.id),
  );
  const active = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    active.current?.scrollIntoView({ block: "nearest" });
  }, [fg, query, show, doc.paletteGroups]);
  function slots(ids: readonly string[], label?: string, key?: string) {
    const shown = ids.filter((id) => visible.has(id));
    if (!shown.length) return null;
    return (
      <div key={key}>
        {label && <FieldLabel>{label}</FieldLabel>}
        <div {...stylex.props(paletteStyles.slots)}>
          {shown.map((id) => {
            const hex = voxelColor(doc.palette[id]!);
            const label = id + " " + hex;
            return (
              <Button
                key={id}
                title={label}
                aria-label={label}
                ref={id === fg ? active : undefined}
                pressed={id === fg}
                look="quiet"
                style={paletteStyles.chip}
                onClick={() => pick(id)}
                onKeyDown={navigateSwatches}
              >
                <span {...stylex.props(paletteStyles.well(hex))}>
                  {(id === fg || id === bg) && (
                    <span {...stylex.props(paletteStyles.tick)}>{id === fg ? "A" : "B"}</span>
                  )}
                </span>
              </Button>
            );
          })}
        </div>
      </div>
    );
  }
  const change = (value: string) => setDraft({ paint, color: value.toUpperCase() });
  const id = name.trim() || nextId;
  const duplicates = rows.filter((row) => row.color === usage?.color && row.id !== fg);
  const grouped = new Set(groups.flatMap((g) => g.swatches));
  const remaining = colors.filter((id) => !grouped.has(id));
  const cellLabel = usage?.cells === 1 ? words.cell.toLowerCase() : words.cells;
  const partLabel = usage?.parts.length === 1 ? words.part : words.parts;
  const unused = rows.filter((row) => !row.operations).length;
  const family = query || show !== "all" ? [...visible] : (group?.swatches ?? colors);
  const position = family.indexOf(fg);
  const canCycle = family.length > 0 && (family.length > 1 || position === -1);
  const shownGroups = groups.filter((g) => g.swatches.some((id) => visible.has(id)));
  const groupIndex = group ? shownGroups.indexOf(group) : -1;
  function moveGroup(delta: number) {
    const sorted = [...groups];
    const from = groups.indexOf(group!);
    const to = groups.indexOf(shownGroups[groupIndex + delta]!);
    sorted[from] = groups[to]!;
    sorted[to] = group!;
    preview({ kind: "groups", groups: sorted });
  }
  return (
    <div {...stylex.props(styles.column)}>
      <div {...stylex.props(paletteStyles.search)}>
        <SearchInput
          label={words.filter}
          placeholder={words.filter}
          clearLabel={words.clear}
          value={filter}
          onChange={setFilter}
        />
        <Options label={words.swatchFilter} value={show} items={filters} onChange={setShow} />
      </div>
      <div data-swatches {...stylex.props(styles.column, paletteStyles.library)}>
        {shownGroups.map((g) => slots(g.swatches, g.label, g.id))}
        {slots(remaining, groups.length ? words.ungrouped : undefined)}
        {!visible.size && <span {...stylex.props(styles.hint)}>{words.noColors}</span>}
      </div>
      <div {...stylex.props(styles.line, paletteStyles.actions)}>
        <span {...stylex.props(styles.hint, styles.grow)}>
          {colors.length}/255 · {unused} {words.unused.toLowerCase()}
        </span>
        <IconButton
          small
          icon="back"
          label={words.previous}
          disabled={!canCycle}
          onClick={() => pick(family[position > 0 ? position - 1 : family.length - 1]!)}
        />
        <IconButton
          small
          icon="forward"
          label={words.next}
          disabled={!canCycle}
          onClick={() => pick(family[(position + 1) % family.length]!)}
        />
      </div>
      <div {...stylex.props(styles.line, paletteStyles.section)}>
        <span title={fg} {...stylex.props(shared.ellipsis, styles.grow, paletteStyles.name)}>
          {fg || words.color}
        </span>
        <IconButton
          icon="lock"
          label={lock ? words.unlock : words.lock}
          pressed={lock}
          disabled={!fg}
          onClick={() => preview({ kind: "lockSwatch", id: fg, locked: !lock })}
        />
        <Menu trigger={<IconButton icon="more" label={words.swatchActions} />}>
          {groupIndex >= 0 && shownGroups.length > 1 && (
            <>
              <MenuItems
                items={[
                  {
                    id: "earlier",
                    title: words.groupEarlier,
                    disabled: groupIndex === 0,
                    run: () => moveGroup(-1),
                  },
                  {
                    id: "later",
                    title: words.groupLater,
                    disabled: groupIndex === shownGroups.length - 1,
                    run: () => moveGroup(1),
                  },
                ]}
              />
              <MenuSeparator />
            </>
          )}
          <MenuItems
            items={[
              {
                id: "merge",
                title: words.merge,
                disabled: !fg || lock || fg === bg,
                run: () => preview({ kind: "merge", mapping: { [fg]: bg } }),
              },
              {
                id: "remove",
                title: words.remove,
                icon: "trash",
                disabled: !fg || lock,
                run: () => preview({ kind: "removeSwatch", id: fg }),
              },
            ]}
          />
        </Menu>
      </div>
      <div {...stylex.props(styles.line)}>
        <ColorInput
          key={paint.revision + ":" + fg}
          label={words.color}
          value={rgb}
          onChange={change}
          onDrag={() => dragValue(rgb, change)}
        />
        <Button
          disabled={!fg || lock || rgb === usage?.color}
          onClick={() => preview({ kind: "swatch", id: fg, color: edited })}
        >
          {words.review}
        </Button>
      </div>
      <div {...stylex.props(paletteStyles.sections)}>
        <FieldList>
          {usage && (
            <PaletteSection
              title={`${usage.cells} ${cellLabel} · ${usage.parts.length} ${partLabel.toLowerCase()}`}
            >
              <div {...stylex.props(styles.hint)}>
                {used.get(fg) ?? 0} selected · {usage.operations}{" "}
                {usage.operations === 1 ? "operation" : "operations"} · {usage.hidden} hidden
                <div>{usage.parts.join(", ")}</div>
                {duplicates.length > 0 && (
                  <div>Same RGB · {duplicates.map((row) => row.id).join(", ")}</div>
                )}
              </div>
            </PaletteSection>
          )}
          <PaletteSection title={words.newSwatch}>
            <TextInput
              label={words.swatchId}
              value={name}
              placeholder={nextId}
              onChange={setName}
            />
            <div {...stylex.props(styles.row)}>
              <Button
                style={paletteStyles.create}
                disabled={colors.includes(id)}
                onClick={() => preview({ kind: "swatch", id, color: edited })}
              >
                {words.duplicate}
              </Button>
              <Button
                style={paletteStyles.create}
                disabled={colors.includes(id) || !used.has(fg)}
                onClick={() =>
                  preview(
                    { kind: "swatch", id, color: edited },
                    { kind: "remap", select, mapping: { [fg]: id } },
                  )
                }
              >
                {words.fork}
              </Button>
            </div>
          </PaletteSection>
          <PaletteSection title={words.colorRamp}>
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
                  to: voxelColor(doc.palette[bg]!),
                  ids: Array.from({ length: steps }, (_, i) => group + "." + i),
                });
              }}
            >
              {words.ramp}
            </Button>
          </PaletteSection>
          {children && <PaletteSection title={words.importPalette}>{children}</PaletteSection>}
        </FieldList>
      </div>
    </div>
  );
}
