import * as stylex from "@stylexjs/stylex";
import {
  allowedChannels,
  readVfx,
  type VfxChannel,
  type VfxDoc,
  type VfxLayer,
} from "@takten/animation/vfx";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";

import { assetNames, useEditor, useSession, useStore } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, DraftRevision, IconButton, MenuItems, shared, type Drag } from "../../ui";
import { Timeline, useSize, type TimelineKey } from "../../ui/timeline";
import { groupedKeys } from "../../ui/timelineDraw";
import { color, size, space } from "../../ui/tokens.stylex";
import {
  commitLayers,
  frameAt,
  localTime,
  newLayer,
  retime,
  rowId,
  rowsOf,
  setFrame,
  type Edit,
  type EffectRow,
} from "./vfxEditing";
import { LayerFields, SourcePicker, sourceOptions } from "./vfxInspector";
import { ProgramWorkspace } from "./vfxProgram";
import { Transport, previewDuration } from "./vfxPreview";
import { PlaybackControls, VfxStage } from "./vfxStage";

const styles = stylex.create({
  view: {
    height: "100%",
    minHeight: 0,
    minWidth: 0,
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) clamp(260px,31%,320px)",
    gridTemplateRows: "minmax(0,1fr)",
    backgroundColor: color.panel,
    color: color.ink,
    userSelect: "none",
    cursor: "default",
  },
  narrow: {
    gridTemplateColumns: "minmax(0,1fr)",
    gridTemplateRows: "minmax(320px,61%) minmax(180px,1fr)",
    overflowY: "auto",
  },
  main: {
    display: "grid",
    gridTemplateRows: "minmax(146px,1fr) minmax(144px,43%)",
    minHeight: 0,
    minWidth: 0,
    overflowY: "auto",
  },
  inspector: { minHeight: 0, minWidth: 0, overflowY: "auto", paddingBottom: space.l },
  actions: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.s,
    padding: space.s,
    backgroundColor: color.rail,
  },
  empty: { margin: size.inset, color: color.muted },
  spacer: { flex: "1 1 auto" },
  head: { display: "flex", alignItems: "center", flex: "1 1 0", minWidth: 0, gap: space.xs },
  name: { flex: "1 1 0", minWidth: 0, justifyContent: "flex-start", paddingInline: space.s },
  channel: { marginInlineStart: space.xl, color: color.muted },
  switch: { width: 21, height: 21, paddingInline: 0, fontSize: size.small },
  small: { fontSize: size.small },
});

function toggled<T>(prev: ReadonlySet<T>, key: T) {
  const next = new Set(prev);
  if (!next.delete(key)) next.add(key);
  return next;
}

function Header({
  row,
  clock,
  expanded,
  toggle,
  select,
}: {
  row: EffectRow;
  clock: Transport;
  expanded: boolean;
  toggle: () => void;
  select: () => void;
}) {
  const { layer, channel } = row;
  const muted = useStore(clock, (s) => s.muted.has(layer.id));
  const solo = useStore(clock, (s) => s.solo === layer.id);
  const name = channel ? words.names[channel] : layer.id;
  return (
    <div {...stylex.props(styles.head)}>
      {!channel && layer.keys && Object.keys(layer.keys).length > 0 && (
        <IconButton
          small
          label={expanded ? words.collapse : words.expand}
          icon={expanded ? "down" : "chevron"}
          onClick={toggle}
        />
      )}
      <Button
        look="quiet"
        style={[styles.name, channel && styles.channel]}
        title={name}
        onClick={select}
      >
        <span {...stylex.props(shared.ellipsis)}>{name}</span>
      </Button>
      {!channel && (
        <>
          <Button
            look="quiet"
            style={styles.switch}
            title={words.mute + " " + layer.id}
            aria-label={words.mute + " " + layer.id}
            pressed={muted}
            onClick={() => clock.set({ muted: toggled(clock.state.muted, layer.id) })}
          >
            M
          </Button>
          <Button
            look="quiet"
            style={styles.switch}
            title={words.solo + " " + layer.id}
            aria-label={words.solo + " " + layer.id}
            pressed={solo}
            onClick={() => clock.set({ solo: solo ? null : layer.id })}
          >
            S
          </Button>
        </>
      )}
    </div>
  );
}

export function VfxView({ file }: { file: string }) {
  const data = useSession((s) => s.data.get(file));
  const base = useMemo(() => data && readVfx(data, file), [data, file]);
  return base ? <Workspace key={file} file={file} base={base} /> : null;
}

function Workspace({ file, base }: { file: string; base: VfxDoc }) {
  const editor = useEditor();
  const revision = useSession((s) => s.status.revision);
  const files = useSession(() => assetNames(editor));
  const items = useMemo(() => sourceOptions(editor, base.space), [editor, base.space, files]);
  const step = useStore(editor.view, (s) => s.current?.app.stepDt ?? 1 / 60);
  const [clock] = useState(() => new Transport());
  const [inspectionHost, setInspectionHost] = useState<HTMLDivElement | null>(null);
  const [program, setProgram] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const [active, setActive] = useState(base.layers[0]?.id);
  const [channel, setChannel] = useState<VfxChannel>("x");
  const [selection, setSelection] = useState<readonly TimelineKey[]>([]);
  const selectedNow = useRef(selection);
  const [provisional, setDraft] = useState<{ base: VfxDoc; revision: number; edit: Edit }>();
  const draft =
    provisional?.base === base && provisional.revision === revision ? provisional.edit : undefined;
  const doc = useMemo(() => (draft ? { ...base, layers: draft.layers } : base), [base, draft]);
  const { layers, space } = doc;
  const duration = previewDuration(doc);
  const rows = useMemo(() => rowsOf(doc, expanded), [doc, expanded]);
  const layer = layers.find((item) => item.id === active) ?? layers[0];
  const index = layer ? layers.indexOf(layer) : -1;
  const keys = draft?.selected ?? selection;
  const selected = useMemo(() => groupedKeys(keys), [keys]);
  const frameTime =
    layer &&
    rows
      .find((row) => row.layer === layer && row.channel === channel)
      ?.times.find((time) => selected.get(rowId(layer, channel))?.has(time));
  const root = useRef<HTMLDivElement>(null);
  const { width } = useSize(root);

  function select(keys: readonly TimelineKey[]) {
    selectedNow.current = keys;
    setSelection(keys);
  }
  function activate(row: EffectRow) {
    setActive(row.layer.id);
    if (row.channel) setChannel(row.channel);
  }
  async function apply(edit: Edit, id?: string) {
    if (await commitLayers(editor, file, base, revision, edit.layers)) {
      select(edit.selected);
      if (id) setActive(id);
    }
  }
  function gesture<T>(transform: (value: T) => Edit): Drag<T> {
    let edit: Edit | undefined;
    return {
      update(value) {
        edit = transform(value);
        setDraft({ base, revision, edit });
      },
      bail() {
        setDraft(undefined);
      },
      commit() {
        if (!edit) return;
        void apply(edit).finally(() =>
          setDraft((pending) => (pending?.edit === edit ? undefined : pending)),
        );
      },
    };
  }
  function replace(next: VfxLayer): Edit {
    const updated = layers.slice();
    updated[index] = next;
    return {
      layers: updated,
      selected: layer?.id === next.id && layer.start === next.start ? keys : [],
    };
  }
  function reorder(offset: number) {
    if (!layer) return;
    const updated = layers.slice();
    updated.splice(index, 1);
    updated.splice(index + offset, 0, layer);
    void apply({ layers: updated, selected: keys });
  }
  function duplicate() {
    if (!layer) return;
    const copy = newLayer(layers, layer);
    const updated = layers.slice();
    updated.splice(index + 1, 0, copy);
    void apply({ layers: updated, selected: [{ row: rowId(copy), time: copy.start }] }, copy.id);
  }
  function remove() {
    if (layer)
      void apply(
        { layers: layers.filter((item) => item !== layer), selected: [] },
        (layers[index + 1] ?? layers[index - 1])?.id,
      );
  }
  function addKey(target: VfxLayer, name: VfxChannel, time: number) {
    const at = target.start + localTime(target, time);
    if (!allowedChannels(target.source).includes(name)) return;
    setExpanded((prev) => new Set(prev).add(target.id));
    setChannel(name);
    clock.seek(at, duration);
    const selected = [{ row: rowId(target, name), time: at }];
    if (Object.keys(target.keys?.[name] ?? {}).some((key) => target.start + Number(key) === at)) {
      select(selected);
      setActive(target.id);
      return;
    }
    const changed = setFrame(target, name, at, frameAt(target, name, at));
    void apply(
      { layers: layers.map((item) => (item === target ? changed : item)), selected },
      target.id,
    );
  }
  function moveKey(time: number) {
    return retime(
      layers,
      [{ row: rowId(layer!, channel), time: frameTime! }],
      () => time + layer!.start,
    );
  }
  const entries = [
    { id: "duplicate", title: words.duplicate, disabled: !layer, run: duplicate },
    {
      id: "delete",
      title: words.delete,
      disabled: !keys.length,
      run: () => void apply(retime(layers, keys, "delete")),
    },
  ];
  function shortcut(event: KeyboardEvent) {
    if (event.nativeEvent.isComposing || event.altKey) return;
    const key = event.key;
    if (event.ctrlKey || event.metaKey) {
      if (key.toLowerCase() !== "d") return;
      duplicate();
    } else if (key === " ") clock.toggle(duration);
    else if (key === "Home" || key === "End") clock.seek(key === "Home" ? 0 : duration, duration);
    else if (key === "ArrowLeft" || key === "ArrowRight")
      clock.stepBy((key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? 10 : 1), step, duration);
    else if (key === "Backspace" || key === "Delete") {
      if (keys.length) void apply(retime(layers, keys, "delete"));
    } else if (key === "k" && layer && space === "spatial") addKey(layer, channel, clock.get());
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  if (program)
    return (
      <ProgramWorkspace
        file={file}
        clock={clock}
        doc={base}
        layer={layer}
        back={() => setProgram(false)}
        preview={
          <VfxStage
            file={file}
            revision={revision}
            doc={base}
            clock={clock}
            layer={layer?.id}
            inspectionHost={inspectionHost}
          />
        }
        controls={
          <>
            <div {...stylex.props(styles.actions)}>
              <PlaybackControls clock={clock} duration={duration} step={step} />
            </div>
            <div ref={setInspectionHost} />
          </>
        }
      />
    );
  return (
    <div ref={root} {...stylex.props(styles.view, width < 660 && styles.narrow)}>
      <div {...stylex.props(styles.main)}>
        {width > 0 && (
          <VfxStage
            file={file}
            revision={revision}
            doc={doc}
            clock={clock}
            layer={layer?.id}
            inspectionHost={inspectionHost}
          />
        )}
        <Timeline
          label={words.timeline}
          rows={rows}
          selected={selected}
          active={layer ? rowId(layer, frameTime === undefined ? undefined : channel) : null}
          length={duration || 1}
          stepDt={step}
          time={clock}
          headWidth={width < 420 ? 136 : width < 880 ? 172 : 198}
          words={{
            ...words,
            seconds: (value) => value + " s",
            steps: (value) => value + " f",
            at: (seconds) => seconds.toFixed(3) + " s",
          }}
          toolbar={<PlaybackControls clock={clock} duration={duration} step={step} />}
          corner={
            <span {...stylex.props(styles.small)}>
              {words[space]} · {layers.length}
            </span>
          }
          head={(item, focus) => {
            const row = item as EffectRow;
            const id = row.layer.id;
            return (
              <Header
                row={row}
                clock={clock}
                expanded={expanded.has(id)}
                toggle={() => {
                  setExpanded((prev) => toggled(prev, id));
                  select([]);
                }}
                select={() => {
                  activate(row);
                  select(row.channel ? [] : [{ row: row.id, time: row.layer.start }]);
                  focus();
                }}
              />
            );
          }}
          menu={<MenuItems items={entries} />}
          onSeek={(time) => clock.seek(time, duration)}
          onKeyDown={shortcut}
          onActivate={(id) => activate(rows.find((row) => row.id === id)!)}
          onSelect={(picked, how) => {
            const next = how === "replace" ? [] : [...selectedNow.current];
            for (const item of picked) {
              const i = next.findIndex((key) => key.row === item.row && key.time === item.time);
              if (i < 0) next.push(item);
              else if (how === "toggle") next.splice(i, 1);
            }
            select(next);
            if (picked.length === 1) {
              const key = picked[0]!;
              activate(rows.find((row) => row.id === key.row)!);
              clock.seek(key.time, duration);
            }
          }}
          onAdd={(id, time) => {
            const row = rows.find((row) => row.id === id);
            if (row?.channel) addKey(row.layer, row.channel, time);
          }}
          onDragKeys={(options) => {
            const picked = selectedNow.current;
            if (!picked.length) return null;
            const action = gesture((move: (t: number) => number) =>
              retime(layers, picked, move, options?.clone),
            );
            return {
              ...action,
              move: (delta) => action.update((time) => time + delta),
              scale: (pivot, factor) => action.update((time) => pivot + (time - pivot) * factor),
            };
          }}
        />
      </div>
      <div {...stylex.props(styles.inspector)}>
        <div {...stylex.props(styles.actions)}>
          <SourcePicker
            items={items}
            space={space}
            trigger={
              <Button icon="plus" look="quiet">
                {words.add}
              </Button>
            }
            onPick={(source) => {
              const added = newLayer(layers, { source, id: "layer", start: 0, duration: 1 });
              void apply({ layers: [...layers, added], selected: [] }, added.id);
            }}
          />
          <Button look="quiet" onClick={() => setProgram(true)}>
            {words.stack}
          </Button>
          <span {...stylex.props(styles.spacer)} />
          <IconButton
            icon={{ path: "M4 10l4-4 4 4" }}
            label={words.earlier}
            disabled={index <= 0}
            onClick={() => reorder(-1)}
          />
          <IconButton
            icon="down"
            label={words.later}
            disabled={index < 0 || index === layers.length - 1}
            onClick={() => reorder(1)}
          />
          <IconButton
            icon="duplicate"
            label={words.duplicate}
            disabled={!layer}
            onClick={duplicate}
          />
          <IconButton icon="trash" label={words.remove} disabled={!layer} onClick={remove} />
        </div>
        <div ref={setInspectionHost} />
        {layer ? (
          <DraftRevision value={revision}>
            <LayerFields
              key={layer.id}
              layer={layer}
              space={space}
              items={items}
              channel={channel}
              frameTime={frameTime}
              setChannel={(name) => {
                setChannel(name);
                select([]);
              }}
              addKey={() => addKey(layer, channel, clock.get())}
              removeKey={() =>
                void apply(
                  retime(layers, [{ row: rowId(layer, channel), time: frameTime! }], "delete"),
                )
              }
              moveKey={(time) => void apply(moveKey(time))}
              dragKey={() => gesture(moveKey)}
              change={(next) => void apply(replace(next), next.id)}
              drag={(update) => gesture((value) => replace(update(value)))}
            />
          </DraftRevision>
        ) : (
          <div {...stylex.props(styles.empty)}>{words.empty}</div>
        )}
      </div>
    </div>
  );
}
