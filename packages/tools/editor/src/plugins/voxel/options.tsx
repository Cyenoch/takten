import * as stylex from "@stylexjs/stylex";
import {
  combineVoxelSelections,
  voxelCell,
  selectVoxel,
  voxelBounds,
  voxelStamp,
  type VoxelBox,
  type VoxelChange,
  type VoxelGrid,
  type VoxelPoint,
  type VoxelSelector,
} from "@takten/voxel";
import { useEffect, useState } from "react";
import { Button, CheckboxRow, FieldLabel, FieldRow } from "../../ui";
import {
  axes,
  Coordinates,
  GridControls,
  Mirror,
  NumberControl,
  Options,
  point,
  styles,
  words,
  zero,
} from "./controls";
import { modes, selectors, shapes, strokeIntent, type Brush } from "./tools";
import type { Topology } from "./work";
import { runJob } from "./jobs";
import { Motif } from "./motif";
import type { Plane } from "./scene";

type Preview = (...changes: VoxelChange[]) => void;
export function ToolOptions({
  file,
  revision,
  grid,
  plane,
  brush,
  part,
  fg,
  selection,
  select,
  preview,
  update,
  setPlane,
  measure,
  report,
}: {
  file: string;
  revision: string | undefined;
  grid: VoxelGrid;
  plane: Plane;
  brush: Brush;
  part: string;
  fg: string;
  selection: Uint8Array;
  select(mask: Uint8Array): void;
  preview: Preview;
  update(patch: Partial<Brush>): void;
  setPlane(plane: Plane): void;
  measure(message: string): void;
  report(error: unknown): void;
}) {
  const { size } = grid.doc;
  const [from, setFrom] = useState<VoxelPoint>(zero);
  const [to, setTo] = useState<VoxelPoint>(zero);
  const axis = axes.indexOf(plane.axis);
  const { action, shape } = brush;
  const shapeTool = ["add", "cut", "paint", "select"].includes(action);
  return (
    <>
      {shapeTool && (
        <FieldRow>
          <FieldLabel>{words.shape}</FieldLabel>
          <Options
            label={words.shape}
            items={action === "select" ? selectors : shapes}
            value={shape}
            onChange={(shape) => update({ shape })}
          />
        </FieldRow>
      )}
      {action === "select" && (
        <>
          <FieldRow>
            <FieldLabel>{words.selection}</FieldLabel>
            <Options
              label={words.selection}
              value={brush.mode}
              items={modes}
              onChange={(mode) => update({ mode })}
            />
          </FieldRow>
          <CheckboxRow
            label={words.through}
            checked={brush.through}
            onChange={(through) =>
              update({
                through,
                slab: brush.slab ?? { axis: plane.axis, min: 0, max: size[axis]! - 1 },
              })
            }
          />
          {brush.through && brush.slab && (
            <>
              <FieldRow>
                <FieldLabel>{words.axis}</FieldLabel>
                <Options
                  label={words.axis}
                  items={axes}
                  value={brush.slab.axis}
                  onChange={(axis) =>
                    update({ slab: { axis, min: 0, max: size[axes.indexOf(axis)]! - 1 } })
                  }
                />
              </FieldRow>
              <NumberControl
                label={words.min}
                value={brush.slab.min}
                min={0}
                max={brush.slab.max}
                onChange={(min) => update({ slab: { ...brush.slab!, min } })}
              />
              <NumberControl
                label={words.max}
                value={brush.slab.max}
                min={brush.slab.min}
                max={size[axes.indexOf(brush.slab.axis)]! - 1}
                onChange={(max) => update({ slab: { ...brush.slab!, max } })}
              />
            </>
          )}
        </>
      )}
      {action === "flood" && (
        <CheckboxRow
          label={words.face}
          checked={shape === "face"}
          onChange={(enabled) => update({ shape: enabled ? "face" : "connected" })}
        />
      )}
      {action === "extrude" && (
        <NumberControl
          label={words.depth}
          value={brush.depth}
          onChange={(depth) => update({ depth })}
        />
      )}
      {shapeTool && shape === "brush" && (
        <NumberControl
          label={words.diameter}
          min={1}
          max={Math.min(...size)}
          value={brush.diameter}
          onChange={(diameter) => update({ diameter })}
        />
      )}
      {shapeTool && ["box", "ellipsoid", "cylinder"].includes(shape) && (
        <CheckboxRow
          label={words.shell}
          checked={brush.shell}
          onChange={(shell) => update({ shell })}
        />
      )}
      {shapeTool && shape === "cylinder" && (
        <Options
          label={words.axis}
          value={brush.axis}
          items={axes}
          onChange={(axis) => update({ axis })}
        />
      )}
      <FieldRow>
        <FieldLabel>{words.plane}</FieldLabel>
        <Options
          label={words.plane}
          value={plane.axis}
          items={axes}
          onChange={(axis) =>
            setPlane({
              ...plane,
              axis,
              layer: Math.min(plane.layer, size[axes.indexOf(axis)]! - 1),
            })
          }
        />
      </FieldRow>
      <NumberControl
        label={words.layer}
        min={0}
        max={size[axis]! - 1}
        value={plane.layer}
        onChange={(layer) => setPlane({ ...plane, layer })}
      />
      <div {...stylex.props(styles.row)}>
        <CheckboxRow
          label={words.slice}
          checked={plane.slice}
          onChange={(slice) => setPlane({ ...plane, slice })}
        />
        <CheckboxRow
          label={words.grid}
          checked={plane.grid}
          onChange={(grid) => setPlane({ ...plane, grid })}
        />
        <CheckboxRow
          label={words.lockPlane}
          checked={plane.lock}
          onChange={(lock) => setPlane({ ...plane, lock })}
        />
      </div>
      {(shapeTool || action === "stamp") && (
        <>
          <Mirror size={size} value={brush.mirror} onChange={(mirror) => update({ mirror })} />
          <Coordinates
            label={words.repeat}
            value={brush.count}
            min={1}
            onChange={(count) => update({ count })}
          />
          {brush.count.some((n) => n > 1) && (
            <Coordinates
              label={words.stride}
              value={brush.stride}
              onChange={(stride) => update({ stride })}
            />
          )}
        </>
      )}
      {action === "stamp" && revision && (
        <Motif {...{ file, revision, grid, brush, update, report }} />
      )}
      {action === "stamp" && brush.stamp && (
        <>
          <Coordinates
            label={words.anchor}
            value={brush.stamp.anchor}
            onChange={(anchor) => update({ stamp: { ...brush.stamp!, anchor } })}
          />
          <div {...stylex.props(styles.row)}>
            <Button
              onClick={() => update({ basis: [brush.basis[2], brush.basis[1], -brush.basis[0]] })}
            >
              {words.rotate}
            </Button>
            <Button
              onClick={() =>
                update({ basis: point((i) => (i === axis ? -brush.basis[i] : brush.basis[i])) })
              }
            >
              {words.reflect}
            </Button>
          </div>
        </>
      )}
      {action !== "sample" && (
        <>
          <Coordinates label={words.from} value={from} min={0} onChange={setFrom} />
          <Coordinates label={words.to} value={to} min={0} onChange={setTo} />
          <Button
            onClick={() => {
              try {
                const normal = point((i) => (i === axis ? 1 : 0));
                const cell = voxelCell(grid, from);
                const result = strokeIntent(grid, grid, brush, part, fg, selection, {
                  first: {
                    cell: from,
                    hit: cell ? { ...cell, normal: [...normal], t: 0 } : undefined,
                  },
                  from,
                  to,
                  samples: [from, to],
                });
                if (result.changes) preview(...result.changes);
                else if (result.selection) select(result.selection);
                else if (result.measurement) measure(result.measurement);
              } catch (error) {
                report(error);
              }
            }}
          >
            {words.review}
          </Button>
        </>
      )}
    </>
  );
}

function Geometry({
  grid,
  selected,
  select,
  preview,
  fg,
  part,
}: {
  grid: VoxelGrid;
  selected: Uint8Array;
  select(mask: Uint8Array): void;
  preview: Preview;
  fg: string;
  part: string;
}) {
  const [open, setOpen] = useState(false);
  const [start, setStart] = useState(0);
  const [result, setResult] = useState<Topology | string>();
  useEffect(() => {
    setResult(undefined);
    if (!open) return;
    return runJob({ kind: "topology", grid, start }, (answer) => {
      if ("error" in answer) setResult(answer.error);
      if ("topology" in answer) setResult(answer.topology);
    });
  }, [open, grid, start]);
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{words.analysis}</summary>
      {typeof result === "string" ? (
        <div role="alert" {...stylex.props(styles.error)}>
          {result}
        </div>
      ) : result ? (
        <div {...stylex.props(styles.column)}>
          <span {...stylex.props(styles.hint)}>
            {words.faces} {result.faces} · {words.components} {result.componentCount} ·{" "}
            {words.cavities} {result.cavityCount}
          </span>
          {(["components", "cavities"] as const).map((kind) =>
            result[kind].map(({ id, seed, bounds, size }) => {
              const island = () => selectVoxel(grid, { connected: seed });
              return (
                <div key={kind + id} {...stylex.props(styles.column)}>
                  <span {...stylex.props(styles.hint)}>
                    {size} {words.cells} · {bounds.min.join(", ")} → {bounds.max.join(", ")}
                  </span>
                  {kind === "components" ? (
                    <div {...stylex.props(styles.pair)}>
                      <Button onClick={() => select(island())}>
                        {words.select} #{id}
                      </Button>
                      <Button
                        onClick={() =>
                          select(combineVoxelSelections(selected, island(), "subtract"))
                        }
                      >
                        {words.subtract}
                      </Button>
                    </div>
                  ) : (
                    <Button onClick={() => preview({ kind: "fill", at: seed, part, color: fg })}>
                      {words.fill} #{id}
                    </Button>
                  )}
                </div>
              );
            }),
          )}
          {(start > 0 || Math.max(result.componentCount, result.cavityCount) > 12) && (
            <div {...stylex.props(styles.pair)}>
              <Button disabled={!start} onClick={() => setStart(start - 12)}>
                {words.earlier}
              </Button>
              <Button
                disabled={start + 12 >= Math.max(result.componentCount, result.cavityCount)}
                onClick={() => setStart(start + 12)}
              >
                {words.later}
              </Button>
            </div>
          )}
        </div>
      ) : (
        words.pending
      )}
    </details>
  );
}

export function SelectionOptions({
  canSave,
  grid,
  selected,
  select,
  scope,
  fg,
  bg,
  part,
  brush,
  update,
  preview,
  save,
  report,
}: {
  canSave: boolean;
  grid: VoxelGrid;
  selected: Uint8Array;
  select(mask: Uint8Array): void;
  scope: VoxelSelector;
  fg: string;
  bg: string;
  part: string;
  brush: Brush;
  update(patch: Partial<Brush>): void;
  preview: Preview;
  save: (() => void) | undefined;
  report(error: unknown): void;
}) {
  const [by, setBy] = useState<VoxelPoint>(zero);
  const [origin, setOrigin] = useState<VoxelPoint>(zero);
  const [fillBox, setFillBox] = useState<VoxelBox>();
  const [depth, setDepth] = useState(1);
  const [anchor, setAnchor] = useState<VoxelPoint>();
  const bounds = voxelBounds(grid.doc.size, selected);
  const available = !!bounds;
  const pivot =
    anchor ?? (bounds ? point((i) => (bounds.min[i] + bounds.max[i]) / 2) : grid.doc.pivot);
  const family = grid.doc.paletteGroups?.find((g) => g.swatches.includes(fg))?.swatches ?? [fg, bg];
  const axis = brush.axis;
  const count = selected.reduce((sum, n) => sum + n, 0);
  return (
    <>
      <div {...stylex.props(styles.hint)}>
        {count} selected {bounds && " · " + bounds.min.join(", ") + " → " + bounds.max.join(", ")}
      </div>
      <div {...stylex.props(styles.row)}>
        <Button onClick={() => select(selectVoxel(grid, {}))}>{words.all}</Button>
        <Button onClick={() => select(selectVoxel(grid, { ...scope, invert: true }))}>
          {words.invert}
        </Button>
        <Button onClick={() => select(new Uint8Array(selected.length))}>{words.clear}</Button>
        <Button
          disabled={!available}
          onClick={() => {
            try {
              const stamp = voxelStamp(grid, selected, bounds!.min);
              update({ action: "stamp", stamp, motif: undefined });
            } catch (error) {
              report(error);
            }
          }}
        >
          {words.capture}
        </Button>
        {canSave && (
          <Button disabled={!available || !save} onClick={() => save?.()}>
            {words.saveStamp}
          </Button>
        )}
      </div>
      <Geometry {...{ grid, selected, select, preview, fg, part }} />
      <Coordinates label={words.offset} value={by} onChange={setBy} />
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "moveSelection", select: scope, by })}
        >
          {words.move}
        </Button>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "moveSelection", select: scope, by, copy: true })}
        >
          {words.copy}
        </Button>
        <Button disabled={!available} onClick={() => preview({ kind: "cut", select: scope })}>
          {words.cut}
        </Button>
      </div>
      <Coordinates label={words.pivot} step={0.5} value={pivot} onChange={setAnchor} />
      <FieldRow>
        <FieldLabel>{words.axis}</FieldLabel>
        <Options
          label={words.axis}
          value={axis}
          items={axes}
          onChange={(axis) => update({ axis })}
        />
      </FieldRow>
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "rotateSelection", select: scope, axis, pivot, turns: 1 })}
        >
          {words.rotate}
        </Button>
        <Button
          disabled={!available}
          onClick={() =>
            preview({
              kind: "reflectSelection",
              select: scope,
              axis,
              plane: pivot[axes.indexOf(axis)]!,
            })
          }
        >
          {words.reflect}
        </Button>
      </div>
      <NumberControl label={words.thickness} min={1} value={depth} onChange={setDepth} />
      <div {...stylex.props(styles.row)}>
        {(["shell", "shrink"] as const).map((kind) => (
          <Button
            key={kind}
            disabled={!available}
            onClick={() => preview({ kind, select: scope, thickness: depth })}
          >
            {words[kind]}
          </Button>
        ))}
        <Button
          disabled={!available}
          onClick={() =>
            preview({ kind: "grow", select: scope, thickness: depth, color: fg, part })
          }
        >
          {words.grow}
        </Button>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "clean", select: scope, below: depth })}
        >
          {words.clean} &lt; {depth}
        </Button>
      </div>
      <Coordinates label={words.origin} value={origin} onChange={setOrigin} />
      <div {...stylex.props(styles.row)}>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "paint", select: scope, color: fg })}
        >
          {words.paint}
        </Button>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "checker", select: scope, origin, colors: [fg, bg] })}
        >
          {words.checker}
        </Button>
        <Button
          disabled={!available}
          onClick={() => preview({ kind: "bands", select: scope, axis, colors: family })}
        >
          {words.bands}
        </Button>
      </div>
      <CheckboxRow
        label={words.boundedFill}
        checked={!!fillBox}
        onChange={(checked) =>
          setFillBox(checked ? (bounds ?? { min: zero, max: grid.doc.size }) : undefined)
        }
      />
      {fillBox && (
        <>
          <Coordinates
            label={words.from}
            value={fillBox.min}
            min={0}
            onChange={(min) => setFillBox({ ...fillBox, min })}
          />
          <Coordinates
            label={words.exclusiveEnd}
            value={fillBox.max}
            min={1}
            onChange={(max) => setFillBox({ ...fillBox, max })}
          />
        </>
      )}
      <Button
        onClick={() =>
          preview({
            kind: "fill",
            at: origin,
            color: fg,
            part,
            ...(fillBox && { bounds: fillBox }),
          })
        }
      >
        {fillBox ? words.flood : words.fill}
      </Button>
    </>
  );
}

export function ModelOptions({ grid, preview }: { grid: VoxelGrid; preview: Preview }) {
  const { doc } = grid;
  const [scale, setScale] = useState(doc.cellSize);
  const [pivot, setPivot] = useState(doc.pivot);
  const [size, setSize] = useState(doc.size);
  const [margin, setMargin] = useState(0);
  const bounds = voxelBounds(doc.size, grid.cells);
  return (
    <>
      <GridControls {...{ size, scale, pivot, setSize, setScale, setPivot }} />
      <Button
        onClick={() =>
          preview(
            { kind: "grid", size },
            { kind: "scale", cellSize: scale },
            { kind: "pivot", pivot },
          )
        }
      >
        {words.review}
      </Button>
      <div {...stylex.props(styles.hint)}>
        {bounds
          ? words.occupied + " · " + bounds.min.join(", ") + " → " + bounds.max.join(", ")
          : words.empty}
      </div>
      <NumberControl label={words.margin} value={margin} onChange={setMargin} min={0} />
      <Button onClick={() => preview({ kind: "trim", margin })}>{words.trim}</Button>
    </>
  );
}
