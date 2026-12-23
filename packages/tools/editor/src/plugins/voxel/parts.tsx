import * as stylex from "@stylexjs/stylex";
import {
  inspectVoxelOperations,
  type VoxelChange,
  type VoxelDocument,
  type VoxelOperation,
  type VoxelPoint,
  type VoxelShape,
} from "@takten/voxel";
import { useMemo, useState } from "react";
import { Button, CheckboxRow, FieldLabel, FieldRow, Select, TextInput } from "../../ui";
import { axes, Coordinates, Mirror, NumberControl, Options, styles, words, zero } from "./controls";
import { uniqueId } from "./model";

type Preview = (...changes: VoxelChange[]) => void;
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
      return <div {...stylex.props(styles.hint)}>{shape.runs.length} runs</div>;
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
          {info.affected} affected · {info.missed} missed · {info.overwritten} covered ·{" "}
          {info.overlaps} overlaps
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
            disabled={!fg || op.color === fg}
            onClick={() => preview({ kind: "replace", part, op: { ...op, color: fg } })}
          >
            {words.paint} · {fg}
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

export function Parts({
  doc,
  part,
  op,
  focus,
  solo,
  toggleSolo,
  fg,
  preview,
  frame,
  select,
}: {
  doc: VoxelDocument;
  part: string;
  op: string | undefined;
  focus(part: string, op?: string): void;
  solo: boolean;
  toggleSolo(): void;
  fg: string;
  preview: Preview;
  frame(): void;
  select(): void;
}) {
  const [name, setName] = useState("");
  const [label, setLabel] = useState<string>();
  const [by, setBy] = useState<VoxelPoint>(zero);
  const [axis, setAxis] = useState<(typeof axes)[number]>("x");
  const [target, setTarget] = useState("");
  const [anchor, setAnchor] = useState<"min" | "max" | "center">("min");
  const [coordinate, setCoordinate] = useState(doc.pivot[0]);
  const [gap, setGap] = useState(0);
  const [members, setMembers] = useState<readonly string[]>([]);
  const { order, parts } = doc;
  const current = parts[part],
    index = order.indexOf(part);
  const operation = current?.ops.find((item) => item.id === op);
  const id = name.trim() || uniqueId(order, "part");
  const others = order
    .filter((p) => p !== part)
    .map((value) => ({ value, title: parts[value]!.label ?? value }));
  return (
    <div {...stylex.props(styles.column)}>
      {order.map((key) => {
        const item = parts[key]!;
        return (
          <div key={key} {...stylex.props(styles.column)}>
            <div {...stylex.props(styles.line)}>
              <CheckboxRow
                name={words.distribute + " " + key}
                label=""
                checked={members.includes(key)}
                onChange={(checked) =>
                  setMembers(checked ? [...members, key] : members.filter((p) => p !== key))
                }
              />
              <Button
                look="quiet"
                pressed={part === key && !op}
                style={styles.grow}
                title={key}
                onClick={() => focus(key)}
              >
                {item.parent ? item.parent + " / " : ""}
                {item.label ?? key}
              </Button>
              <Button
                look="quiet"
                onClick={() => preview({ kind: "lock", part: key, locked: !item.locked })}
              >
                {item.locked ? words.unlock : words.lock}
              </Button>
            </div>
            {part === key &&
              item.ops.map((operation) => (
                <Button
                  key={operation.id}
                  look="quiet"
                  pressed={op === operation.id}
                  title={operation.id}
                  onClick={() => focus(part, operation.id)}
                >
                  {operation.id} · {operation.action} {operation.shape.kind}
                </Button>
              ))}
          </div>
        );
      })}
      <div {...stylex.props(styles.line)}>
        <TextInput label={words.partId} placeholder={id} value={name} onChange={setName} />
        <Button
          disabled={order.includes(id)}
          onClick={() => preview({ kind: "insertPart", part: id })}
        >
          {words.newPart}
        </Button>
      </div>
      {current && (
        <>
          <div {...stylex.props(styles.row)}>
            <Button pressed={solo} onClick={toggleSolo}>
              {words.solo}
            </Button>
            <Button onClick={frame}>{words.frame}</Button>
            <Button onClick={select}>{words.select}</Button>
          </div>
          {operation ? (
            <Operation
              key={operation.id}
              doc={doc}
              part={part}
              op={operation}
              fg={fg}
              preview={preview}
            />
          ) : (
            <>
              <div {...stylex.props(styles.line)}>
                <TextInput
                  label={words.label}
                  value={label ?? current.label ?? part}
                  onChange={setLabel}
                />
                <Button
                  disabled={!label}
                  onClick={() => preview({ kind: "rename", part, label: label! })}
                >
                  {words.rename}
                </Button>
              </div>
              <FieldRow>
                <FieldLabel>{words.parent}</FieldLabel>
                <Select
                  label={words.parent}
                  value={current.parent ?? ""}
                  items={[
                    { value: "", title: words.root },
                    ...others.filter((item) => order.indexOf(item.value) < index),
                  ]}
                  onChange={(parent) => preview({ kind: "reparent", part, parent: parent || null })}
                />
              </FieldRow>
              <div {...stylex.props(styles.row)}>
                <Button
                  disabled={!index}
                  onClick={() => preview({ kind: "reorder", part, before: order[index - 1]! })}
                >
                  {words.earlier}
                </Button>
                <Button
                  disabled={index === order.length - 1}
                  onClick={() =>
                    preview({
                      kind: "reorder",
                      part,
                      ...(order[index + 2] && { before: order[index + 2]! }),
                    })
                  }
                >
                  {words.later}
                </Button>
                <Button look="danger" onClick={() => preview({ kind: "remove", part })}>
                  {words.remove}
                </Button>
              </div>
              <Coordinates label={words.offset} value={by} onChange={setBy} />
              <div {...stylex.props(styles.row)}>
                <Button onClick={() => preview({ kind: "move", part, by })}>{words.move}</Button>
                <Button
                  disabled={order.includes(id)}
                  onClick={() => preview({ kind: "duplicate", part, id, by })}
                >
                  {words.duplicate}
                </Button>
              </div>
              <FieldRow>
                <FieldLabel>{words.axis}</FieldLabel>
                <Options label={words.axis} value={axis} items={axes} onChange={setAxis} />
              </FieldRow>
              <NumberControl
                label={words.plane}
                value={coordinate}
                onChange={setCoordinate}
                step={0.5}
              />
              <div {...stylex.props(styles.row)}>
                <Button
                  onClick={() =>
                    preview({ kind: "rotate", part, axis, pivot: doc.pivot, turns: 1 })
                  }
                >
                  {words.rotate}
                </Button>
                <Button onClick={() => preview({ kind: "reflect", part, axis, plane: coordinate })}>
                  {words.reflect}
                </Button>
              </div>
              <FieldRow>
                <FieldLabel>{words.anchor}</FieldLabel>
                <Options
                  label={words.anchor}
                  value={anchor}
                  items={["min", "max", "center"] as const}
                  onChange={setAnchor}
                />
              </FieldRow>
              <FieldRow>
                <FieldLabel>{words.target}</FieldLabel>
                <Select
                  label={words.target}
                  value={target}
                  items={[{ value: "", title: words.plane }, ...others]}
                  onChange={setTarget}
                />
              </FieldRow>
              <NumberControl label={words.gap} value={gap} onChange={setGap} />
              <div {...stylex.props(styles.row)}>
                <Button
                  onClick={() =>
                    preview({
                      kind: "align",
                      part,
                      axis,
                      anchor,
                      target: target ? { part: target, anchor } : coordinate,
                      gap,
                    })
                  }
                >
                  {words.align}
                </Button>
                <Button
                  disabled={members.length < 3}
                  onClick={() => preview({ kind: "distribute", parts: members, axis })}
                >
                  {words.distribute} ({members.length})
                </Button>
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
