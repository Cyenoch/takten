import * as stylex from "@stylexjs/stylex";
import {
  handExtent,
  selectVoxel,
  voxelBounds,
  voxelColor,
  voxelColors,
  type VoxelAxis,
  type VoxelChange,
  type VoxelGrid,
  type VoxelHandOptions,
  type VoxelPoint,
  type VoxelSelector,
} from "@takten/voxel";
import { useMemo, useState } from "react";
import { handWords, partWords, splitWords } from "../../client/messages/voxel";
import {
  Button,
  CheckboxRow,
  FieldLabel,
  FieldRow,
  IconButton,
  isComposing,
  Popover,
  Select,
  TextInput,
} from "../../ui";
import { axes, Coordinates, NumberControl, point, styles, words } from "./controls";
import { uniqueId } from "./model";
import { handPlacement } from "./tools";

export type PreviewParts = (
  result: { changes: readonly VoxelChange[] } | { error: string },
) => string | undefined;

type Creation = {
  grid: VoxelGrid;
  color: string;
  preview: PreviewParts;
};

export function CreatePart(props: Creation) {
  return (
    <Popover
      label={words.newPart}
      align="end"
      trigger={<IconButton label={words.newPart} icon="plus" />}
    >
      {(close) => <CreationForm {...props} close={close} />}
    </Popover>
  );
}

function CreationForm({ grid, color, preview, close }: Creation & { close(): void }) {
  const [kind, setKind] = useState<"blank" | VoxelHandOptions["side"]>("blank");
  const [name, setName] = useState("");
  const [error, setError] = useState<string>();
  const id = name.trim() || uniqueId(grid.doc.order, "part");
  const taken = Object.hasOwn(grid.doc.parts, id);
  function create() {
    const problem = preview({ changes: [{ kind: "insertPart", part: id }] });
    setError(problem);
    if (!problem) close();
  }
  return (
    <div {...stylex.props(styles.column, styles.form)}>
      <FieldRow>
        <FieldLabel>{partWords.templates}</FieldLabel>
        <Select
          label={partWords.templates}
          value={kind}
          items={[
            { value: "blank", title: words.blank },
            { value: "left", title: handWords.left },
            { value: "right", title: handWords.right },
          ]}
          onChange={(value) => {
            setKind(value);
            setError(undefined);
          }}
        />
      </FieldRow>
      {kind === "blank" ? (
        <>
          <FieldRow>
            <FieldLabel>{words.partId}</FieldLabel>
            <TextInput
              label={words.partId}
              placeholder={id}
              value={name}
              invalid={taken}
              onChange={(value) => {
                setName(value);
                setError(undefined);
              }}
              onKeyDown={(event) => {
                if (!taken && event.key === "Enter" && !isComposing(event)) create();
              }}
            />
          </FieldRow>
          {(taken || error) && (
            <div role="alert" {...stylex.props(styles.error)}>
              {taken ? partWords.taken : error}
            </div>
          )}
          <Button look="primary" disabled={taken} onClick={create}>
            {words.newPart}
          </Button>
        </>
      ) : (
        <Hand key={kind} side={kind} {...{ grid, color, preview, close }} />
      )}
    </div>
  );
}

function Hand({
  side,
  grid,
  color,
  preview,
  close,
}: {
  close(): void;
  side: VoxelHandOptions["side"];
  grid: VoxelGrid;
  color: string;
  preview: PreviewParts;
}) {
  const [prefix, setPrefix] = useState("");
  const [error, setError] = useState<string>();
  const [wrist, setWrist] = useState<VoxelPoint>(() => {
    const size = grid.doc.size;
    const center = point((axis) => Math.floor(size[axis] / 2));
    const { reach, below, above, front, back } = handExtent;
    const x = side === "left" ? Math.max(reach, center[0]) : Math.min(size[0] - reach, center[0]);
    const y = Math.max(below, Math.min(center[1], size[1] - above));
    const z = Math.max(front, Math.min(center[2], size[2] - back));
    return [Math.max(0, Math.min(x, size[0])), y, z];
  });
  const [shade, setShade] = useState<string>();
  const family = grid.doc.paletteGroups?.find((g) => g.swatches.includes(color))?.swatches;
  const accent = shade ?? family?.[Math.max(0, family.indexOf(color) - 1)] ?? color;
  return (
    <>
      <div onInput={() => setError(undefined)}>
        <Coordinates
          label={handWords.wrist}
          value={wrist}
          min={0}
          onChange={(value) => {
            setWrist(value);
            setError(undefined);
          }}
        />
      </div>
      <FieldRow>
        <FieldLabel>{handWords.id}</FieldLabel>
        <TextInput
          label={handWords.id}
          value={prefix}
          placeholder={side + "Hand"}
          onChange={(value) => {
            setPrefix(value);
            setError(undefined);
          }}
        />
      </FieldRow>
      <FieldRow>
        <FieldLabel>{handWords.accent}</FieldLabel>
        <div {...stylex.props(styles.line)}>
          {accent && (
            <span {...stylex.props(styles.swatch(voxelColor(grid.doc.palette[accent]!)))} />
          )}
          <Select
            label={handWords.accent}
            value={accent}
            items={voxelColors(grid.doc).map((value) => ({ value, title: value }))}
            style={styles.grow}
            onChange={(value) => {
              setShade(value);
              setError(undefined);
            }}
          />
        </div>
      </FieldRow>
      {error && (
        <div role="alert" {...stylex.props(styles.error)}>
          {error}
        </div>
      )}
      <Button
        look="primary"
        onClick={() => {
          const result = preview(
            handPlacement(grid, {
              side,
              wrist,
              color,
              accent,
              ...(prefix.trim() && { prefix: prefix.trim() }),
            }),
          );
          setError(result);
          if (!result) close();
        }}
      >
        {handWords.preview}
      </Button>
    </>
  );
}

export function Split({
  part,
  boundParts,
  grid,
  scope,
  preview,
}: {
  part: string;
  boundParts(): ReadonlySet<string>;
  grid: VoxelGrid;
  scope: VoxelSelector;
  preview: PreviewParts;
}) {
  const [open, setOpen] = useState(false);
  const [axis, setAxis] = useState<VoxelAxis>("x");
  const [count, setCount] = useState(2);
  const [custom, setCustom] = useState<string>();
  const [crease, setCrease] = useState(true);
  const [error, setError] = useState<string>();
  const [onlySelection, setOnlySelection] = useState(true);
  const hasSelection = !!scope.runs?.length;
  const select = hasSelection && onlySelection ? scope : undefined;
  const bounds = useMemo(() => {
    if (!open) return;
    const mask = selectVoxel(grid, { ...select, owners: [part] });
    return voxelBounds(grid.doc.size, mask);
  }, [open, grid, part, select]);
  const a = axes.indexOf(axis);
  const start = bounds?.min[a] ?? 0;
  const end = bounds?.max[a] ?? 0;
  const span = end - start;
  const pieces = Math.min(count, span);
  const equal = Array.from(
    { length: pieces - 1 },
    (_, i) => start + Math.round((span * (i + 1)) / pieces),
  );
  const cuts =
    custom === undefined
      ? equal
      : custom
          .trim()
          .split(/[,，\s]+/)
          .map(Number);
  const invalid =
    !cuts.length ||
    cuts.some((n, i) => !Number.isInteger(n) || n <= (cuts[i - 1] ?? start) || n >= end);
  function divide() {
    const ids: string[] = [];
    const reserved = boundParts();
    let serial = 1;
    while (ids.length <= cuts.length) {
      const suffix = "." + serial++;
      const id = part.slice(0, 64 - suffix.length) + suffix;
      if (!Object.hasOwn(grid.doc.parts, id) && !reserved.has(id)) ids.push(id);
    }
    const problem = preview({
      changes: [
        { kind: "split", part, axis, cuts, pieces: ids, crease, ...(select && { select }) },
      ],
    });
    setError(problem);
    if (!problem) setOpen(false);
  }
  function resetCuts() {
    setCustom(undefined);
    setError(undefined);
  }
  return (
    <Popover
      label={splitWords.split}
      trigger={
        <Button icon="cut" style={styles.fit}>
          {splitWords.split}
        </Button>
      }
      disabled={grid.doc.parts[part]?.locked}
      open={open}
      onOpenChange={(value) => {
        setOpen(value);
        setError(undefined);
      }}
    >
      {() => (
        <div {...stylex.props(styles.column, styles.form)}>
          <FieldRow>
            <FieldLabel>{splitWords.axis}</FieldLabel>
            <div
              role="group"
              aria-label={splitWords.axis}
              {...stylex.props(styles.numbers, styles.grow)}
            >
              {axes.map((item) => (
                <Button
                  key={item}
                  pressed={axis === item}
                  onClick={() => {
                    setAxis(item);
                    resetCuts();
                  }}
                >
                  {item.toUpperCase()}
                </Button>
              ))}
            </div>
          </FieldRow>
          {hasSelection && (
            <CheckboxRow
              label={splitWords.selected}
              checked={onlySelection}
              onChange={(value) => {
                setOnlySelection(value);
                resetCuts();
              }}
            />
          )}
          {span < 2 ? (
            <div role="alert" {...stylex.props(styles.hint)}>
              {splitWords.empty}
            </div>
          ) : (
            <>
              <div {...stylex.props(styles.pair)}>
                <Button pressed={custom === undefined} onClick={resetCuts}>
                  {splitWords.equal}
                </Button>
                <Button
                  pressed={custom !== undefined}
                  onClick={() => {
                    setCustom(custom ?? equal.join(", "));
                    setError(undefined);
                  }}
                >
                  {splitWords.custom}
                </Button>
              </div>
              {custom === undefined ? (
                <NumberControl
                  label={splitWords.count}
                  value={pieces}
                  min={2}
                  max={span}
                  onChange={(value) => {
                    setCount(value);
                    setError(undefined);
                  }}
                />
              ) : (
                <FieldRow>
                  <FieldLabel>
                    {splitWords.planes + " · " + (start + 1) + "–" + (end - 1)}
                  </FieldLabel>
                  <TextInput
                    label={splitWords.planes}
                    value={custom}
                    onChange={(value) => {
                      setCustom(value);
                      setError(undefined);
                    }}
                  />
                </FieldRow>
              )}
              <CheckboxRow
                label={splitWords.crease}
                checked={crease}
                onChange={(value) => {
                  setCrease(value);
                  setError(undefined);
                }}
              />
              {(invalid || error) && (
                <div role="alert" {...stylex.props(styles.error)}>
                  {invalid ? splitWords.invalid : error}
                </div>
              )}
              <Button look="primary" disabled={invalid} onClick={divide}>
                {splitWords.preview}
                {!invalid && " · " + (cuts.length + 1) + " " + splitWords.pieces}
              </Button>
            </>
          )}
        </div>
      )}
    </Popover>
  );
}
