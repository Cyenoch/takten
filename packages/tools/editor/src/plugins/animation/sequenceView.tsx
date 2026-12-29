import * as stylex from "@stylexjs/stylex";
import { compileSpatialSequence } from "@takten/animation";
import { validateSpatialSequence } from "@takten/animation/documents";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";

import { documentRevision, useEditor, useSession, useStore } from "../../client/api";
import { sequenceWords as w } from "../../client/messages/sequence";
import {
  AxisField,
  Button,
  DraftRevision,
  IconButton,
  MenuItems,
  Select,
  Splitter,
  dragValue,
  shared,
  type Drag,
  type IconName,
} from "../../ui";
import { Timeline, useSize } from "../../ui/timeline";
import { groupedKeys } from "../../ui/timelineDraw";
import { color, size, space } from "../../ui/tokens.stylex";
import type { SequenceEditor, Change } from "./sequenceControls";
import {
  cutTo,
  retimeSequence,
  sequenceCommand,
  setChannel,
  tickOfItem,
  type SequenceItem,
  type SequenceEdit,
} from "./sequenceEditing";
import { InsertMenu } from "./sequenceInsert";
import { SequenceInspector } from "./sequenceInspector";
import { selectedItems, sequenceKeys, sequenceRows, type SequenceRow } from "./sequenceRows";
import { SequenceStage } from "./sequenceStage";
import { SequenceTransport, useWaveforms } from "./sequenceTransport";

const styles = stylex.create({
  workspace: {
    display: "grid",
    height: "100%",
    minWidth: 0,
    minHeight: 0,
    backgroundColor: color.frame,
    color: color.ink,
    cursor: "default",
    userSelect: "none",
    gap: size.gap,
    overflowY: "auto",
  },
  layout: (bottom: number) => ({ gridTemplateRows: `minmax(162px,1fr) ${bottom}px` }),
  viewer: {
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr) clamp(264px,31%,336px)",
    minHeight: 0,
    minWidth: 0,
    gridTemplateRows: "minmax(0,1fr)",
    gap: size.gap,
    backgroundColor: color.panel,
  },
  narrow: {
    gridTemplateColumns: "minmax(0,1fr)",
    gridTemplateRows: "minmax(200px,1fr) minmax(152px,42%)",
    overflowY: "auto",
  },
  tracks: {
    position: "relative",
    display: "grid",
    minWidth: 0,
    minHeight: 0,
    gridTemplateRows: "minmax(0,1fr)",
    backgroundColor: color.panel,
  },
  head: { display: "flex", alignItems: "center", gap: space.xs, minWidth: 0, flex: "1 1 0" },
  label: {
    justifyContent: "flex-start",
    paddingInline: space.xs,
    flex: "1 1 0",
    minWidth: 0,
    fontSize: size.small,
  },
  frame: { minWidth: 88, width: 88 },
  length: {
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    color: color.muted,
    whiteSpace: "nowrap",
  },
  corner: { minWidth: 0, flex: "1 1 0", fontSize: size.small },
  flip: { transform: "scaleX(-1)" },
});

function Playback({ editor }: { editor: SequenceEditor }) {
  const { clock, doc } = editor;
  const step = useStore(clock.screen, (s) => s.step);
  const status = useStore(clock.screen, (s) => s.status.kind);
  const playing = status === "playing";
  return (
    <>
      <IconButton
        icon="playFromStart"
        label={w.previousCut}
        shortcut="↑"
        onClick={() => clock.cut(-1)}
      />
      <IconButton
        icon="step"
        style={styles.flip}
        label={w.previous}
        shortcut="←"
        onClick={() => clock.seek(step - 1)}
      />
      <IconButton
        icon={playing ? "pause" : "play"}
        label={playing ? w.pause : w.play}
        pressed={playing}
        disabled={!playing && status !== "ready"}
        shortcut="Space"
        onClick={() => clock.toggle()}
      />
      <IconButton icon="step" label={w.next} shortcut="→" onClick={() => clock.seek(step + 1)} />
      <IconButton
        icon="playFromStart"
        style={styles.flip}
        label={w.nextCut}
        shortcut="↓"
        onClick={() => clock.cut(1)}
      />
      <span {...stylex.props(styles.frame)}>
        <AxisField
          label={w.frame}
          axis={w.frameUnit}
          min={0}
          max={doc.duration - 1}
          value={step}
          step={1}
          integer
          onChange={(n) => clock.seek(n)}
          onDrag={() => dragValue(step, (n) => clock.seek(n))}
        />
      </span>
      <span {...stylex.props(styles.length)}>
        {"/ " + (doc.duration - 1) + " · " + doc.spatial.stepRate + " Hz"}
      </span>
    </>
  );
}

function nameOf(row: SequenceRow): [IconName, string] {
  if (row.kind === "cut") return ["camera", w.cuts];
  if (row.kind === "marker") return ["timeline", w.marker];
  if (row.kind === "cue") return ["audioSource", w.cue];
  const { kind, id, property } = row.target!;
  if (row.kind === "key") return [kind === "camera3d" ? "camera" : "line", id + " · " + property];
  if (kind === "subtitle") return ["text", w.subtitle + " · " + id];
  if (kind === "audio") return ["audioSource", w.audio + " · " + id];
  return ["animation", id + " · " + property];
}

interface Draft extends SequenceEdit {
  readonly base: object;
  readonly revision: number;
}

const none: readonly SequenceItem[] = [];
function sameItem(a: SequenceItem, b: SequenceItem) {
  return (
    a.index === b.index &&
    a.kind === b.kind &&
    (a.kind !== "key" || (b.kind === "key" && a.tick === b.tick))
  );
}

export function SequenceView({ file }: { file: string }) {
  const raw = useSession((s) => s.data.get(file));
  return raw ? <Workspace key={file} file={file} raw={raw} /> : null;
}

function Workspace({ file, raw }: { file: string; raw: object }) {
  const host = useEditor();
  const revision = useSession((s) => s.status.revision);
  const base = useMemo(() => validateSpatialSequence(raw, file), [raw, file]);
  const [draft, setDraft] = useState<Draft>();
  const editing = draft?.base === raw && draft.revision === revision;
  const doc = editing ? draft.doc : base;
  const sequence = useMemo(() => compileSpatialSequence(doc, file), [doc, file]);
  const rate = doc.spatial.stepRate;
  const [clock] = useState(() => new SequenceTransport(base));
  const urls = useStore(clock.screen, (s) => s.urls);
  const { waves, issues } = useWaveforms(doc, urls);
  const [active, activate] = useState("cuts");
  const [curve, setCurve] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const [tab, show] = useState("edit");
  const [selection, setSelection] = useState({ raw, items: none });
  const selectedNow = useRef(selection);
  const items = editing ? draft.items : selection.raw === raw ? selection.items : none;
  const camera = useStore(clock.screen, (s) => sequence.shotAt(s.step).camera);
  const rows = useMemo(
    () =>
      sequenceRows(doc, sequence, waves, curve).filter(
        (row) =>
          all ||
          row.target?.kind !== "camera3d" ||
          row.target.id === camera ||
          items.some((item) => item.kind === "key" && item.index === row.items[0]?.index),
      ),
    [doc, sequence, waves, curve, all, camera, items],
  );
  const selected = useMemo(() => groupedKeys(sequenceKeys(rows, items)), [rows, items]);
  const root = useRef<HTMLDivElement>(null);
  const { width, height } = useSize(root);
  const [bottom, setBottom] = useState<number>();
  const [resize, setResize] = useState<number | null>(null);
  const max = Math.max(151, height - 170);
  const defaultSize = Math.max(151, Math.round(height * 0.43));
  const trackHeight = Math.min(max, resize ?? bottom ?? defaultSize);
  function select(items: readonly SequenceItem[], source = raw) {
    selectedNow.current = { raw: source, items };
    setSelection(selectedNow.current);
  }
  function prepare(change: Change, clear: boolean): Draft {
    const result = "doc" in change ? change : { doc: change, items: clear ? none : items };
    return {
      base: raw,
      revision,
      doc: validateSpatialSequence(result.doc, file),
      items: result.items,
    };
  }
  function follow(change: SequenceEdit) {
    if (change.items.length !== 1) return;
    const tick = tickOfItem(change.doc, change.items[0]!);
    if (clock.screen.state.step !== tick) clock.seek(tick);
  }
  async function commit(change: Draft) {
    if (JSON.stringify(base) === JSON.stringify(change.doc)) return false;
    const expected = documentRevision(host, file, raw, revision, w.conflict);
    const ok = await host.sendAll("document.write", [sequenceCommand(file, change.doc)], expected);
    const accepted = host.connection.state.data.get(file);
    if (
      ok &&
      accepted &&
      JSON.stringify(validateSpatialSequence(accepted, file)) === JSON.stringify(change.doc)
    )
      select(change.items, accepted);
    return ok;
  }
  async function apply(change: () => Change, clear = false) {
    clock.pause();
    try {
      const result = change();
      const prepared = prepare(result, clear);
      const ok = await commit(prepared);
      if (ok && "doc" in result) follow(prepared);
      return ok;
    } catch (error) {
      host.report(error);
      return false;
    }
  }
  function gesture<T>(change: (value: T) => Change, clear = false): Drag<T> {
    clock.pause();
    const before = clock.screen.state.step;
    let pending: Draft | undefined;
    let issue: unknown;
    function bail() {
      setDraft(undefined);
      if (clock.screen.state.step !== before) clock.seek(before);
    }
    return {
      update(value) {
        try {
          const result = change(value);
          pending = prepare(result, clear);
          if ("doc" in result) follow(pending);
          issue = undefined;
          setDraft(pending);
        } catch (error) {
          issue = error;
          pending = undefined;
          bail();
        }
      },
      bail,
      commit() {
        const accepted = pending;
        if (issue) host.report(issue);
        if (!accepted) return;
        void commit(accepted)
          .catch((error) => host.report(error))
          .finally(() => setDraft((current) => (current === accepted ? undefined : current)));
      },
    };
  }
  const editor: SequenceEditor = { doc, sequence, clock, apply, gesture };
  function remove() {
    if (items.length && !items.some((item) => item.kind === "cut" && item.index === 0))
      void apply(() => retimeSequence(doc, items, null));
  }
  function cut() {
    const { step } = clock.screen.state;
    void apply(() => cutTo(doc, step, sequence.shotAt(step).camera), true);
    activate("cuts");
    show("edit");
  }
  function addKey(row: SequenceRow, tick: number) {
    const target = row.target;
    if (!target || row.kind !== "key" || tick > doc.duration) return;
    const value = sequence.valueAt(target.kind, target.id, target.property, tick);
    if (typeof value !== "number" && typeof value !== "string" && typeof value !== "boolean")
      return;
    activate(row.id);
    show("edit");
    clock.seek(tick);
    const key = { kind: "key", index: row.items[0]!.index, tick } as const;
    if (row.times.includes(tick / rate)) select([key]);
    else void apply(() => ({ doc: setChannel(doc, target, tick, value), items: [key] }));
  }
  function keyDown(event: KeyboardEvent) {
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const { step } = clock.screen.state;
    switch (event.key) {
      case "ArrowLeft":
        clock.seek(step - (event.shiftKey ? 10 : 1));
        break;
      case "ArrowRight":
        clock.seek(step + (event.shiftKey ? 10 : 1));
        break;
      case "ArrowUp":
        clock.cut(-1);
        break;
      case "ArrowDown":
        clock.cut(1);
        break;
      case "Home":
        clock.seek(0);
        break;
      case "End":
        clock.seek(doc.duration - 1);
        break;
      case " ":
        if (!event.repeat) clock.toggle();
        break;
      case "Delete":
      case "Backspace":
        remove();
        break;
      case "Escape":
        select([]);
        break;
      default:
        return;
    }
    event.preventDefault();
    event.stopPropagation();
  }
  return (
    <DraftRevision value={revision}>
      <div ref={root} {...stylex.props(styles.workspace, styles.layout(trackHeight))}>
        <div {...stylex.props(styles.viewer, width < 545 && styles.narrow)}>
          <SequenceStage
            file={file}
            doc={doc}
            sequence={sequence}
            clock={clock}
            inspect={tab === "contacts"}
            editing={editing}
            issues={issues}
          />
          <SequenceInspector editor={editor} items={items} tab={tab} show={show} remove={remove} />
        </div>
        <div {...stylex.props(styles.tracks)}>
          <Splitter
            side="bottom"
            label={w.timeline}
            min={151}
            max={max}
            value={trackHeight}
            defaultValue={defaultSize}
            onDrag={setResize}
            onChange={setBottom}
          />
          <Timeline
            label={w.timeline}
            rows={rows}
            selected={selected}
            active={active}
            time={clock}
            length={doc.duration / rate}
            stepDt={1 / rate}
            headWidth={width < 480 ? 122 : width < 860 ? 155 : 182}
            snap="frames"
            words={{
              controls: w.controls,
              fit: w.fit,
              fitTitle: w.fitTitle,
              seconds: (n) => n + " s",
              steps: (n) => n + " " + w.frameUnit,
              at: (seconds) =>
                Math.round(seconds * rate) + " " + w.frameUnit + " · " + seconds.toFixed(3) + " s",
            }}
            toolbar={
              <>
                <Playback editor={editor} />
                <span {...stylex.props(shared.grow)} />
                <Button icon="cut" look="quiet" onClick={cut}>
                  {w.cut}
                </Button>
                <InsertMenu editor={editor} />
              </>
            }
            corner={
              <Select
                label={w.paths}
                style={styles.corner}
                value={all ? "all" : "current"}
                items={[
                  { value: "current", title: w.current },
                  { value: "all", title: w.all },
                ]}
                onChange={(scope) => {
                  setAll(scope === "all");
                  select([]);
                }}
              />
            }
            head={(item, focus) => {
              const row = item as SequenceRow;
              const [icon, name] = nameOf(row);
              return (
                <div {...stylex.props(styles.head)}>
                  <Button
                    look="quiet"
                    style={styles.label}
                    icon={icon}
                    title={name}
                    onClick={() => {
                      activate(row.id);
                      focus();
                      show("edit");
                      const now = clock.get();
                      const time = row.times.findLast((n) => n <= now) ?? row.times[0];
                      select(
                        time === undefined ? [] : selectedItems(rows, [{ row: row.id, time }]),
                      );
                    }}
                  >
                    <span {...stylex.props(shared.ellipsis)}>{name}</span>
                  </Button>
                  {row.kind === "key" && (
                    <>
                      {sequence.tracks[row.items[0]!.index]?.kind === "numeric" && (
                        <IconButton
                          small
                          icon="line"
                          label={curve === row.id ? w.hideCurve : w.curve}
                          pressed={curve === row.id}
                          onClick={() => {
                            activate(row.id);
                            setCurve(curve === row.id ? null : row.id);
                            focus();
                          }}
                        />
                      )}
                      <IconButton
                        small
                        icon="plus"
                        label={w.insert + " · " + name}
                        onClick={() => {
                          addKey(row, clock.screen.state.step);
                          focus();
                        }}
                      />
                    </>
                  )}
                </div>
              );
            }}
            menu={
              <MenuItems
                items={[
                  { id: "cut", title: w.cut, icon: "cut", run: cut },
                  {
                    id: "delete",
                    title: w.remove,
                    icon: "trash",
                    disabled: !items.length,
                    run: remove,
                  },
                ]}
              />
            }
            onSeek={(seconds) => clock.seek(seconds * rate)}
            onActivate={activate}
            onSelect={(keys, how) => {
              const chosen = selectedNow.current;
              const next = how === "replace" || chosen.raw !== raw ? [] : [...chosen.items];
              for (const item of selectedItems(rows, keys)) {
                const index = next.findIndex((entry) => sameItem(entry, item));
                if (index < 0) next.push(item);
                else if (how === "toggle") next.splice(index, 1);
              }
              select(next);
              if (next.length && tab !== "contacts") show("edit");
              if (keys.length === 1) clock.seek(keys[0]!.time * rate);
            }}
            onDragKeys={(options) => {
              if (selectedNow.current.raw !== raw) return null;
              const picked = selectedNow.current.items;
              if (
                !picked.length ||
                (!options?.clone && picked.some((item) => item.kind === "cut" && item.index === 0))
              )
                return null;
              const drag = gesture((move: (tick: number) => number) =>
                retimeSequence(doc, picked, move, options?.clone),
              );
              return {
                ...drag,
                move: (seconds) => drag.update((tick) => tick + Math.round(seconds * rate)),
                scale: (pivot, factor) =>
                  drag.update((tick) => Math.round(pivot * rate + (tick - pivot * rate) * factor)),
              };
            }}
            onAdd={(id, seconds) => {
              const row = rows.find((r) => r.id === id);
              if (row) addKey(row, Math.round(seconds * rate));
            }}
            onDragLength={() =>
              gesture((seconds: number) => ({
                ...doc,
                duration: Math.max(1, Math.round(seconds * rate)),
              }))
            }
            onKeyDown={keyDown}
          />
        </div>
      </div>
    </DraftRevision>
  );
}
