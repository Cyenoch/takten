import * as stylex from "@stylexjs/stylex";
import {
  inspectVoxelOperations,
  type VoxelChange,
  type VoxelDocument,
  type VoxelGrid,
  type VoxelSelector,
  type VoxelOperation,
  type VoxelPoint,
  type VoxelShape,
} from "@takten/voxel";
import { useMemo, useState } from "react";

import { partWords } from "../../client/messages/voxel";
import {
  Button,
  Choice,
  CheckboxRow,
  FieldLabel,
  FieldRow,
  IconButton,
  Icon,
  Menu,
  MenuItems,
  MenuSeparator,
  Select,
  TextInput,
  shared,
} from "../../ui";
import { font, space } from "../../ui/tokens.stylex";
import { axes, Coordinates, Mirror, NumberControl, Options, styles, words, zero } from "./controls";
import { uniqueId } from "./model";
import { CreatePart, Split, type PreviewParts } from "./partCreation";
import { PartTree } from "./partTree";

type Preview = (...changes: VoxelChange[]) => void;

const layout = stylex.create({
  panes: { gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 210px), 1fr))" },
  title: { fontWeight: font.strong },
  head: { display: "flex", minWidth: 0, alignItems: "center", gap: space.s },
  action: { paddingInline: space.m, minWidth: 0, flexShrink: 1 },
  picker: {
    justifyContent: "start",
    textAlign: "start",
    minWidth: 0,
    paddingInline: space.m,
    gap: space.m,
  },
});

function Shape({ shape, change }: { shape: VoxelShape; change(shape: VoxelShape): void }) {
  switch (shape.kind) {
    case "point":
      return (
        <Coordinates
          label={words.cell}
          value={shape.at}
          onChange={(at) => change({ ...shape, at })}
        />
      );
    case "line":
      return (
        <>
          <Coordinates
            label={words.from}
            value={shape.from}
            onChange={(from) => change({ ...shape, from })}
          />
          <Coordinates
            label={words.to}
            value={shape.to}
            onChange={(to) => change({ ...shape, to })}
          />
        </>
      );
    case "runs":
      return (
        <div {...stylex.props(styles.hint)}>
          {shape.runs.length} {partWords.runs}
        </div>
      );
    default:
      return (
        <>
          <Coordinates
            label={words.min}
            value={shape.min}
            onChange={(min) => change({ ...shape, min })}
          />
          <Coordinates
            label={words.max}
            value={shape.max}
            onChange={(max) => change({ ...shape, max })}
          />
          <CheckboxRow
            label={words.shell}
            checked={!!shape.shell}
            onChange={(shell) => change({ ...shape, shell })}
          />
          {shape.kind === "cylinder" && (
            <Options
              label={words.axis}
              value={shape.axis}
              items={axes}
              onChange={(axis) => change({ ...shape, axis })}
            />
          )}
        </>
      );
  }
}

function Operation({
  doc,
  part,
  op,
  fg,
  preview,
}: {
  doc: VoxelDocument;
  part: string;
  op: VoxelOperation;
  fg: string;
  preview: Preview;
}) {
  const [shape, setShape] = useState(op.shape);
  const [mirror, setMirror] = useState<NonNullable<VoxelOperation["mirror"]>>(op.mirror ?? {});
  const [count, setCount] = useState<VoxelPoint>(op.repeat?.count ?? [1, 1, 1]);
  const [stride, setStride] = useState<VoxelPoint>(op.repeat?.stride ?? zero);
  const [index, setIndex] = useState<VoxelPoint>(zero);
  const info = useMemo(
    () => inspectVoxelOperations(doc).find((row) => row.part === part && row.id === op.id),
    [doc, part, op],
  );
  const ops = doc.parts[part]!.ops;
  const i = ops.indexOf(op);
  return (
    <>
      {info && (
        <div {...stylex.props(styles.hint)}>
          {info.affected} {partWords.affected} · {info.missed} {partWords.missed} ·{" "}
          {info.overwritten} {partWords.covered} · {info.overlaps} {partWords.overlaps}
        </div>
      )}
      <Shape shape={shape} change={setShape} />
      <Mirror size={doc.size} value={mirror} onChange={setMirror} />
      <Coordinates label={words.repeat} value={count} min={1} onChange={setCount} />
      <Coordinates label={words.stride} value={stride} onChange={setStride} />
      <div {...stylex.props(styles.row)}>
        <Button
          onClick={() => {
            const { repeat: _repeat, mirror: _mirror, ...original } = op;
            preview({
              kind: "replace",
              part,
              op: {
                ...original,
                shape,
                ...(Object.keys(mirror).length && { mirror }),
                ...(count.some((n) => n > 1) && { repeat: { count, stride } }),
              },
            });
          }}
        >
          {words.review}
        </Button>
        {op.color && (
          <Button
            style={layout.action}
            disabled={!fg || op.color === fg}
            onClick={() => preview({ kind: "replace", part, op: { ...op, color: fg } })}
          >
            {words.paint}
            <span {...stylex.props(shared.ellipsis)}>{fg}</span>
          </Button>
        )}
        <Button
          disabled={!i}
          onClick={() => preview({ kind: "reorder", part, op: op.id, before: ops[i - 1]!.id })}
        >
          {words.earlier}
        </Button>
        <Button
          disabled={i === ops.length - 1}
          onClick={() =>
            preview({
              kind: "reorder",
              part,
              op: op.id,
              ...(ops[i + 2] && { before: ops[i + 2]!.id }),
            })
          }
        >
          {words.later}
        </Button>
        <Button look="danger" onClick={() => preview({ kind: "remove", part, op: op.id })}>
          {words.remove}
        </Button>
      </div>
      {(op.repeat || op.mirror) && (
        <>
          <Coordinates label={words.index} value={index} min={0} onChange={setIndex} />
          <Button
            onClick={() =>
              preview({
                kind: "detach",
                part,
                op: op.id,
                index,
                id: uniqueId(
                  ops.map((item) => item.id),
                  "piece",
                ),
              })
            }
          >
            {words.detach}
          </Button>
        </>
      )}
    </>
  );
}

interface PartsProps {
  doc: VoxelDocument;
  boundParts(): ReadonlySet<string>;
  status: number;
  part: string;
  op: string | undefined;
  focus(part: string, op?: string): void;
  solo: boolean;
  toggleSolo(): void;
  fg: string;
  grid: VoxelGrid;
  scope: VoxelSelector;
  previewParts: PreviewParts;
  preview: Preview;
  frame(): void;
  select(): void;
}

const transforms = ["move", "duplicate", "rotate", "reflect", "align"] as const;

function Transform({ doc, part, preview }: Pick<PartsProps, "doc" | "part" | "preview">) {
  const [mode, setMode] = useState<(typeof transforms)[number]>("move");
  const [by, setBy] = useState<VoxelPoint>(zero);
  const [name, setName] = useState("");
  const [axis, setAxis] = useState<(typeof axes)[number]>("x");
  const [target, setTarget] = useState("");
  const [anchor, setAnchor] = useState<"min" | "max" | "center">("min");
  const [coordinate, setCoordinate] = useState(doc.pivot[0]);
  const [gap, setGap] = useState(0);
  const id = name.trim() || uniqueId(doc.order, "part");
  const taken = mode === "duplicate" && doc.order.includes(id);
  function propose() {
    switch (mode) {
      case "move":
        return preview({ kind: mode, part, by });
      case "duplicate":
        return preview({ kind: mode, part, id, by });
      case "rotate":
        return preview({ kind: mode, part, axis, pivot: doc.pivot, turns: 1 });
      case "reflect":
        return preview({ kind: mode, part, axis, plane: coordinate });
      case "align":
        return preview({
          kind: mode,
          part,
          axis,
          anchor,
          target: target ? { part: target, anchor } : coordinate,
          gap,
        });
    }
  }
  return (
    <>
      <FieldRow>
        <FieldLabel>{words.action}</FieldLabel>
        <Options label={words.action} items={transforms} value={mode} onChange={setMode} />
      </FieldRow>
      {mode === "duplicate" && (
        <>
          <FieldRow>
            <FieldLabel>{words.partId}</FieldLabel>
            <TextInput
              label={words.partId}
              placeholder={id}
              invalid={taken}
              value={name}
              onChange={setName}
            />
          </FieldRow>
          {taken && (
            <div role="alert" {...stylex.props(styles.error)}>
              {partWords.taken}
            </div>
          )}
        </>
      )}
      {mode === "move" || mode === "duplicate" ? (
        <Coordinates label={words.offset} value={by} onChange={setBy} />
      ) : (
        <FieldRow>
          <FieldLabel>{words.axis}</FieldLabel>
          <Options
            label={words.axis}
            items={axes}
            value={axis}
            onChange={(a) => {
              setAxis(a);
              setCoordinate(doc.pivot[axes.indexOf(a)]!);
            }}
          />
        </FieldRow>
      )}
      {mode === "align" && (
        <>
          <FieldRow>
            <FieldLabel>{words.anchor}</FieldLabel>
            <Options
              label={words.anchor}
              value={anchor}
              items={["min", "max", "center"]}
              onChange={setAnchor}
            />
          </FieldRow>
          <FieldRow>
            <FieldLabel>{words.target}</FieldLabel>
            <Select
              label={words.target}
              value={target}
              items={[
                { value: "", title: words.plane },
                ...doc.order
                  .filter((id) => id !== part)
                  .map((value) => ({ value, title: doc.parts[value]!.label ?? value })),
              ]}
              onChange={setTarget}
            />
          </FieldRow>
        </>
      )}
      {(mode === "reflect" || (mode === "align" && !target)) && (
        <NumberControl label={words.plane} value={coordinate} onChange={setCoordinate} step={0.5} />
      )}
      {mode === "align" && <NumberControl label={words.gap} value={gap} onChange={setGap} />}
      <Button disabled={taken || (mode === "move" && by.every((n) => n === 0))} onClick={propose}>
        {words.review}
      </Button>
    </>
  );
}

function Inspector({
  doc,
  boundParts,
  part,
  op,
  focus,
  preview,
  fg,
  scope,
  grid,
  previewParts,
  solo,
  toggleSolo,
  frame,
  select,
  rename,
}: PartsProps & {
  rename(id: string): void;
}) {
  const [transform, setTransform] = useState(false);
  const { order, parts } = doc;
  const current = parts[part]!;
  const index = order.indexOf(part);
  const operation = current.ops.find((item) => item.id === op);
  return (
    <>
      <div {...stylex.props(layout.head)}>
        {!operation && <Split {...{ grid, scope, part, boundParts }} preview={previewParts} />}
        {operation && (
          <Button look="quiet" style={layout.action} icon="back" onClick={() => focus(part)}>
            {partWords.whole}
          </Button>
        )}
        <span {...stylex.props(styles.grow)} />
        <IconButton icon="visibility" label={words.solo} pressed={solo} onClick={toggleSolo} />
        <IconButton icon="frame" label={words.frame} onClick={frame} />
        <IconButton icon="marquee" label={words.select} onClick={select} />
        {!operation && (
          <Menu trigger={<IconButton icon="more" label={partWords.actions} />}>
            <MenuItems
              items={[
                {
                  id: "rename",
                  title: words.rename,
                  icon: "edit",
                  hint: "F2",
                  disabled: !!current.locked,
                  run: () => rename(part),
                },
              ]}
            />
            <MenuSeparator />
            <div {...stylex.props(shared.groupLabel)}>
              {partWords.order} · {index + 1} / {order.length}
            </div>
            <MenuItems
              items={[
                {
                  id: "earlier",
                  title: words.earlier,
                  disabled: index === 0 || order[index - 1] === current.parent,
                  run: () => preview({ kind: "reorder", part, before: order[index - 1]! }),
                },
                {
                  id: "later",
                  title: words.later,
                  disabled: index === order.length - 1 || parts[order[index + 1]!]!.parent === part,
                  run: () =>
                    preview({
                      kind: "reorder",
                      part,
                      ...(order[index + 2] && { before: order[index + 2]! }),
                    }),
                },
              ]}
            />
            <MenuSeparator />
            <MenuItems
              items={[
                {
                  id: "delete",
                  title: words.remove,
                  icon: "trash",
                  disabled: !!current.locked,
                  run: () => preview({ kind: "remove", part }),
                },
              ]}
            />
          </Menu>
        )}
      </div>
      {!operation && index > 0 && (
        <FieldRow>
          <FieldLabel>{words.parent}</FieldLabel>
          <Select
            disabled={!!current.locked}
            label={words.parent}
            value={current.parent ?? ""}
            items={[
              { value: "", title: words.root },
              ...order
                .slice(0, index)
                .map((value) => ({ value, title: parts[value]!.label ?? value })),
            ]}
            onChange={(parent) => preview({ kind: "reparent", part, parent: parent || null })}
          />
        </FieldRow>
      )}
      {current.ops.length > 0 && (
        <Choice
          label={partWords.operations}
          shown={op ?? partWords.operations}
          trigger={
            <Button look="quiet" style={layout.picker} icon="history">
              <span {...stylex.props(shared.grow, shared.ellipsis)}>
                {op ?? partWords.operations}
              </span>
              <span {...stylex.props(shared.muted, shared.number)}>{current.ops.length}</span>
              <Icon name="down" size={12} />
            </Button>
          }
          empty={partWords.empty}
          current={op ?? ""}
          items={current.ops.map(({ id, action, shape }) => {
            const shapeName =
              shape.kind === "point" || shape.kind === "runs"
                ? partWords[shape.kind]
                : words[shape.kind];
            const hint = words[action] + " · " + shapeName;
            return { id, title: id, hint, keywords: hint };
          })}
          onPick={(id) => focus(part, id)}
        />
      )}
      {operation ? (
        <Operation key={operation.id} op={operation} {...{ doc, part, fg, preview }} />
      ) : (
        <>
          <Button
            style={layout.picker}
            icon="move"
            look="quiet"
            aria-expanded={transform}
            onClick={() => setTransform(!transform)}
          >
            <span {...stylex.props(shared.grow)}>{partWords.transform}</span>
            <Icon name={transform ? "down" : "chevron"} size={12} />
          </Button>
          {transform && <Transform {...{ doc, part, preview }} />}
        </>
      )}
    </>
  );
}

export function Parts(props: PartsProps) {
  const { doc, part, op, focus, grid, fg, preview, previewParts, status } = props;
  const [members, setMembers] = useState<readonly string[]>();
  const [axis, setAxis] = useState<(typeof axes)[number]>("x");
  const [renaming, setRenaming] = useState<string>();
  // Draft edits change the document without advancing the session revision.
  const [source, setSource] = useState({ doc, version: 0 });
  if (source.doc !== doc) {
    setSource({ doc, version: source.version + 1 });
    setRenaming(undefined);
    if (members) setMembers(members.filter((id) => Object.hasOwn(doc.parts, id)));
  }
  const version = status + "." + source.version;
  function rename(id: string) {
    focus(id);
    setRenaming(id);
  }
  return (
    <div {...stylex.props(styles.column, layout.panes)}>
      <div {...stylex.props(styles.column)}>
        <div {...stylex.props(layout.head)}>
          <span {...stylex.props(layout.title, shared.ellipsis)}>
            {members ? words.distribute : partWords.hierarchy}
          </span>
          <span {...stylex.props(styles.grow, shared.muted, shared.number)}>
            {members ? members.length + " / " : ""}
            {doc.order.length}
          </span>
          {members ? (
            <IconButton label={words.cancel} icon="close" onClick={() => setMembers(undefined)} />
          ) : (
            <>
              {doc.order.length >= 3 && (
                <IconButton
                  icon="selectAll"
                  label={words.distribute}
                  onClick={() => {
                    setRenaming(undefined);
                    setMembers([part]);
                  }}
                />
              )}
              <CreatePart key={version} grid={grid} color={fg} preview={previewParts} />
            </>
          )}
        </div>
        {doc.order.length > 0 && (
          <PartTree
            {...{ doc, part, members, rename }}
            cancelBatch={() => setMembers(undefined)}
            focus={(id) => {
              setRenaming(undefined);
              focus(id);
            }}
            editing={renaming === part && !op && !doc.parts[part]!.locked}
            finish={(label) => {
              setRenaming(undefined);
              if (label) preview({ kind: "rename", part, label });
            }}
            lock={(id) => preview({ kind: "lock", part: id, locked: !doc.parts[id]!.locked })}
            toggleMember={(id) => {
              if (members)
                setMembers(
                  members.includes(id) ? members.filter((key) => key !== id) : [...members, id],
                );
            }}
          />
        )}
      </div>
      {members ? (
        <div {...stylex.props(styles.column)}>
          <FieldRow>
            <FieldLabel>{words.axis}</FieldLabel>
            <Options label={words.axis} value={axis} items={axes} onChange={setAxis} />
          </FieldRow>
          {members.length < 3 && <span {...stylex.props(styles.hint)}>{partWords.minimum}</span>}
          <div {...stylex.props(styles.pair)}>
            <Button onClick={() => setMembers([])}>{words.clear}</Button>
            <Button
              disabled={members.length < 3}
              onClick={() => preview({ kind: "distribute", parts: members, axis })}
            >
              {words.review}
            </Button>
          </div>
        </div>
      ) : (
        doc.parts[part] && (
          <div {...stylex.props(styles.column)}>
            <Inspector key={part + "." + version} {...props} rename={rename} />
          </div>
        )
      )}
    </div>
  );
}
