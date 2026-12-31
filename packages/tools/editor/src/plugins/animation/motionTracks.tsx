import {
  sampleMotionTrack,
  type MotionDocument,
  type MotionChange,
  type MotionClip,
  type MotionInterpolation,
  type MotionPath,
  type MotionTrack,
} from "@takten/animation/motion";
import * as stylex from "@stylexjs/stylex";
import { useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button, IconButton, MenuItems } from "../../ui";
import { Timeline, type TimelineKey, type TimelineRow } from "../../ui/timeline";
import { freeName } from "@takten/commands";
import { newTakeId, takeNameInUse } from "./motionCommands";
import { groupedKeys } from "../../ui/timelineDraw";
import { channel, editKeys, selectedKeys, type KeyEdit } from "./motionKeys";
import { Choice, Numbers, Scalar, styles } from "./motionUi";

export interface Transport {
  time: number;
  fps: number;
  speed: number;
  playing: boolean;
  loop: boolean;
  from: number;
  to: number;
}
interface Props {
  document: MotionDocument;
  clip: MotionClip;
  id: string;
  active: string | null;
  editable: boolean;
  clock: Transport;
  markers: (TimelineRow & { plantIndex?: number })[];
  onPeak(index: number): void;
  setClock(values: Partial<Transport>): void;
  activate(target: string, path: MotionPath): void;
  onKey(track: MotionTrack, time: number): void;
  preview(clip: MotionClip | null): void;
  apply(changes: MotionChange[]): void;
  report(message: string): void;
}

const nextKey = { path: "M12 4v8M3.5 4 9 8l-5.5 4z" };
const previousKey = { path: "M4 4v8M12.5 4 7 8l5.5 4z" };

export function MotionTracks({
  document,
  clip,
  id,
  active,
  editable,
  clock,
  markers,
  onPeak,
  setClock,
  activate,
  onKey,
  preview,
  apply,
  report,
}: Props) {
  const [keys, setKeys] = useState<readonly TimelineKey[]>([]);
  const [snap, setSnap] = useState(true);
  const [curve, setCurve] = useState<number | null>(null);
  const [clipboard, setClipboard] = useState<MotionTrack[]>([]);
  const [stretch, setStretch] = useState(1);
  const [offset, setOffset] = useState(1);
  const selection = useRef(keys);
  function select(next: readonly TimelineKey[]) {
    selection.current = next;
    setKeys(next);
  }
  const { time, fps, speed, loop, playing, from, to } = clock;
  const { duration, tracks } = clip;
  const track = tracks.find((t) => channel(t) === active);
  const at = track?.keys.find((k) => k.time === time);
  const axis = Math.min(curve ?? 0, (track?.keys[0]?.value.length ?? 1) - 1);
  const rows = useMemo<TimelineRow[]>(
    () => [
      ...markers,
      ...tracks.map((row) => ({
        id: channel(row),
        times: row.keys.map((k) => k.time),
        readOnly: !editable || !!row.locked,
        ...(curve !== null &&
          row === track && { curve: (t: number) => sampleMotionTrack(row, t)[axis] ?? 0 }),
      })),
    ],
    [tracks, curve, editable, axis, track, markers],
  );
  const selected = useMemo(() => groupedKeys(keys), [keys]);
  const seek = (seconds: number, exact = true) =>
    setClock({
      time: Math.max(
        0,
        Math.min(duration, exact || !snap ? seconds : Math.round(seconds * fps) / fps),
      ),
      playing: false,
    });
  function jump(direction: number) {
    const moments = rows
      .flatMap((row) => row.times)
      .filter((value) => (value - time) * direction > 1e-8);
    seek(direction === 1 ? Math.min(duration, ...moments) : Math.max(0, ...moments));
  }
  function changeKeys() {
    const original = selection.current;
    let result: ReturnType<typeof editKeys> | null = null;
    const update = (edit: KeyEdit) => {
      try {
        result = editKeys(document, id, original, edit);
        report("");
        preview(result.clip);
        select(result.keys);
      } catch (error) {
        result = null;
        report(String(error));
        preview(null);
        select(original);
      }
    };
    function bail() {
      preview(null);
      select(original);
    }
    function commit() {
      if (!result) return bail();
      const { changes } = result;
      preview(null);
      if (changes.length) apply(changes);
    }
    return { update, bail, commit };
  }
  function run(edit: KeyEdit) {
    const action = changeKeys();
    action.update(edit);
    action.commit();
  }
  const entries = [
    {
      id: "copy",
      title: "Copy",
      disabled: !keys.length,
      run: () => setClipboard(selectedKeys(clip, keys)),
    },
    {
      id: "paste",
      title: "Paste",
      disabled: !editable || !clipboard.length,
      run: () => run({ kind: "paste", copied: clipboard, time }),
    },
    {
      id: "duplicate",
      title: "Duplicate",
      disabled: !editable || !keys.length,
      run: () => run({ kind: "shift", seconds: offset / fps, clone: true }),
    },
    {
      id: "delete",
      title: "Delete",
      disabled: !editable || !keys.length,
      run: () => run({ kind: "delete" }),
    },
  ];
  function shortcut(event: KeyboardEvent) {
    const mod = event.metaKey || event.ctrlKey;
    const action = mod
      ? ({ c: "copy", v: "paste", d: "duplicate" } as Record<string, string>)[
          event.key.toLowerCase()
        ]
      : ["Delete", "Backspace"].includes(event.key)
        ? "delete"
        : undefined;
    const entry = entries.find((item) => item.id === action);
    if (entry) {
      if (!entry.disabled) entry.run();
    } else if (mod && event.key === "a")
      select(tracks.flatMap((t) => t.keys.map((k) => ({ row: channel(t), time: k.time }))));
    else if (event.key === "k" && editable && track) onKey(track, time);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  function activateRow(row: string) {
    const peak = markers.find((m) => m.id === row)?.plantIndex;
    if (peak !== undefined) onPeak(peak);
    const current = tracks.find((t) => channel(t) === row);
    if (current) activate(current.target, current.path);
  }
  const current = track && { clip: id, target: track.target, path: track.path };
  return (
    <div {...stylex.props(styles.timeline)}>
      <div {...stylex.props(styles.toolbar)}>
        <IconButton
          icon="play"
          label="Play backward"
          pressed={playing && speed < 0}
          style={reverse.icon}
          onClick={() =>
            setClock({
              speed: -Math.abs(speed),
              playing: !(playing && speed < 0),
              time: time <= from ? to : time,
            })
          }
        />
        <IconButton
          icon={playing ? "pause" : "play"}
          label={playing ? "Pause" : "Play"}
          onClick={() =>
            setClock({
              playing: !playing,
              speed: Math.abs(speed),
              time: !playing && time >= to ? from : time,
            })
          }
        />
        <IconButton icon={previousKey} label="Previous key" onClick={() => jump(-1)} />
        <IconButton icon={nextKey} label="Next key" onClick={() => jump(1)} />
        <Button title="Previous frame" onClick={() => seek(time - 1 / fps)}>
          −1f
        </Button>
        <Button title="Next frame" onClick={() => seek(time + 1 / fps)}>
          +1f
        </Button>
        <Scalar label="s" value={time} max={duration} change={(v) => seek(v)} />
        <span {...stylex.props(styles.time)}>{Math.round(time * fps)} f</span>
        <Choice
          label="Frame rate"
          value={String(fps)}
          options={[12, 24, 25, 30, 48, 50, 60, 120].map((v) => ({
            value: String(v),
            title: v + " fps",
          }))}
          change={(v) => setClock({ fps: Number(v) })}
        />
        <Choice
          label="Speed"
          value={String(Math.abs(speed))}
          options={[0.1, 0.25, 0.5, 1, 1.5, 2, 4].map((v) => ({
            value: String(v),
            title: v + "×",
          }))}
          change={(v) => setClock({ speed: Math.sign(speed) * Number(v) })}
        />
        <Button pressed={loop} onClick={() => setClock({ loop: !loop })}>
          Loop
        </Button>
        <Scalar label="In" value={from} max={to} change={(v) => v < to && setClock({ from: v })} />
        <Scalar
          label="Out"
          value={to}
          min={from}
          max={duration}
          change={(v) => v > from && setClock({ to: v })}
        />
        {editable && (
          <>
            <Button
              disabled={from === 0 && to === duration}
              onClick={() => apply([{ kind: "trim", clip: id, from, to }])}
            >
              Trim
            </Button>
            <Button
              disabled={time <= 0 || time >= duration}
              onClick={() =>
                apply([
                  {
                    kind: "split",
                    clip: id,
                    time,
                    into: newTakeId(document, id + "-split"),
                    name: freeName(clip.name + " split", (candidate) =>
                      takeNameInUse(document, candidate),
                    ),
                  },
                ])
              }
            >
              Split
            </Button>
            <Scalar
              label="Length"
              value={duration}
              min={0.0001}
              change={(v) => apply([{ kind: "retime", clip: id, factor: v / duration }])}
            />
          </>
        )}
      </div>
      <Timeline
        label={clip.name + " timeline"}
        rows={rows}
        selected={selected}
        active={active}
        time={time}
        length={duration}
        stepDt={1 / fps}
        headWidth={210}
        words={{ seconds: (v) => v + " s", steps: (v) => v + " f", at: (v) => v.toFixed(3) + " s" }}
        snap={snap}
        onSnapChange={setSnap}
        corner={
          active === null ? (
            <strong>{clip.name}</strong>
          ) : (
            <>
              <span {...stylex.props(styles.title)}>
                {tracks.length} {tracks.length === 1 ? "track" : "tracks"}
              </span>
              <Button
                pressed={curve !== null}
                disabled={!track}
                onClick={() => setCurve(curve === null ? 0 : null)}
              >
                Curve
              </Button>
              {curve !== null && track && (
                <Choice
                  label="Curve component"
                  value={String(axis)}
                  change={(v) => setCurve(Number(v))}
                  options={track.keys[0]!.value.map((_, i) => ({
                    value: String(i),
                    title: "XYZW"[i] ?? String(i + 1),
                  }))}
                />
              )}
            </>
          )
        }
        head={(row) => {
          const t = tracks.find((item) => channel(item) === row.id);
          if (!t)
            return (
              <span title={row.id} {...stylex.props(styles.copy, styles.title)}>
                {row.id}
              </span>
            );
          return (
            <div {...stylex.props(styles.trackHead)}>
              <Button
                style={styles.trackName}
                pressed={active === row.id}
                title={row.id}
                onClick={() => activateRow(row.id)}
              >
                <span {...stylex.props(styles.title)}>{t.target}</span>
                <span {...stylex.props(styles.copy, styles.compact)}> {t.path}</span>
              </Button>
              {editable && (
                <IconButton
                  label={t.locked ? "Unlock track" : "Lock track"}
                  icon="lock"
                  pressed={!!t.locked}
                  onClick={() =>
                    apply([
                      {
                        kind: "lockTrack",
                        clip: id,
                        target: t.target,
                        path: t.path,
                        locked: !t.locked,
                      },
                    ])
                  }
                />
              )}
            </div>
          );
        }}
        toolbar={
          <div {...stylex.props(styles.toolbar, styles.fill)}>
            {current && track && (
              <Choice<MotionInterpolation>
                label="Interpolation"
                disabled={!editable || track.locked}
                value={track.interpolation}
                options={["STEP", "LINEAR", "CUBICSPLINE"]}
                change={(interpolation) =>
                  apply([{ kind: "setInterpolation", ...current, interpolation }])
                }
              />
            )}
            {current && track && at && at.inTangent && at.outTangent && (
              <>
                {(["inTangent", "outTangent"] as const).map((field) => (
                  <div key={field} style={{ minWidth: 252 }}>
                    <Numbers
                      disabled={!editable || !!track.locked}
                      label={field}
                      axes={field === "inTangent" ? "xyzw" : "XYZW"}
                      values={at[field]!}
                      change={(v) => apply([{ kind: "setKey", ...current, ...at, [field]: v }])}
                    />
                  </div>
                ))}
              </>
            )}
            {editable &&
              entries.map((item) => (
                <Button key={item.id} disabled={item.disabled} onClick={item.run}>
                  {item.title}
                </Button>
              ))}
            {editable && (
              <>
                <Scalar label="Frames" min={-1e6} step={1} value={offset} change={setOffset} />
                <Button
                  disabled={!keys.length}
                  onClick={() => run({ kind: "shift", seconds: offset / fps })}
                >
                  Shift
                </Button>
                <Scalar label="×" min={0.01} value={stretch} change={setStretch} />
                <Button
                  disabled={!keys.length}
                  onClick={() => run({ kind: "scale", pivot: time, factor: stretch })}
                >
                  Scale at cursor
                </Button>
              </>
            )}
          </div>
        }
        menu={<MenuItems items={entries} />}
        onKeyDown={shortcut}
        onActivate={activateRow}
        onSeek={seek}
        onAdd={(row, seconds) => {
          const t = tracks.find((item) => channel(item) === row);
          if (t && editable && !t.locked) onKey(t, seconds);
        }}
        onSelect={(picked, how) => {
          let next = how === "replace" ? [] : [...selection.current];
          for (const item of picked) {
            const existing = next.findIndex((k) => k.row === item.row && k.time === item.time);
            if (existing === -1) next.push(item);
            else if (how === "toggle") next.splice(existing, 1);
          }
          select(next);
          if (picked.length === 1) {
            activateRow(picked[0]!.row);
            seek(picked[0]!.time);
          }
        }}
        onDragKeys={(options) => {
          if (!editable || !selection.current.length) return null;
          const action = changeKeys();
          return {
            ...action,
            move: (seconds) => action.update({ kind: "shift", seconds, clone: !!options?.clone }),
            scale: (pivot, factor) => action.update({ kind: "scale", pivot, factor }),
          };
        }}
        onDragLength={() => {
          if (!editable) return null;
          const minimum = Math.max(1 / fps, ...tracks.map((row) => row.keys.at(-1)?.time ?? 0));
          let length = duration;
          return {
            update(v) {
              length = Math.max(minimum, v);
              preview({ ...clip, duration: length });
            },
            bail: () => preview(null),
            commit() {
              preview(null);
              if (length !== duration) apply([{ kind: "setDuration", clip: id, duration: length }]);
            },
          };
        }}
      />
    </div>
  );
}

const reverse = stylex.create({ icon: { transform: "scaleX(-1)" } });
