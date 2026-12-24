import {
  deleteKeys,
  normalizeClip,
  type ClipDoc,
  type ModelBindingDoc,
} from "@takten/animation/documents";
import type { MotionClip, MotionDocument, MotionPose } from "@takten/animation/motion";
import type { CommandCall } from "@takten/commands";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { useEditor, useSession } from "../../client/api";
import { Button, TextInput } from "../../ui";
import { gameClips, prepareLayers, type GameClip, type LayerPreview } from "./motionLayers";
import { Choice, Scalar, styles } from "./motionUi";
import { MachineFields } from "./motionMachine";
import type { Transport } from "./motionTracks";

type Send = (label: string, commands: CommandCall[]) => Promise<boolean>;
export interface GameProps {
  doc: MotionDocument;
  supplied: MotionClip[];
  clip: MotionClip;
  time: number;
  target: string;
  rest: MotionPose;
  send: Send;
  report(message: string): void;
  layer: LayerPreview | null;
  setLayer(layer: LayerPreview | null): void;
  setClock(values: Partial<Transport>): void;
}

export function GameFields({
  doc,
  supplied,
  clip,
  time,
  target,
  rest,
  send,
  report,
  layer,
  setLayer,
  setClock,
}: GameProps) {
  const editor = useEditor();
  const data = useSession((state) => state.data);
  const takes = [...Object.values(doc.clips), ...supplied].filter((t) => t.scene === clip.scene);
  const all = gameClips(data, doc.model, takes);
  const files = all.filter((game) => game.take.name === clip.name);
  const [file, setFile] = useState<string | null>(null);
  const [name, setName] = useState(clip.name);
  const [overlay, setOverlay] = useState("");
  const [weight, setWeight] = useState(1);
  const [mode, setMode] = useState<LayerPreview["mode"]>("cover");
  const current = file === null ? files[0] : files.find((game) => game.file === file);
  const schema = { registry: editor.registry, events: editor.project.animationEvents };
  const placement =
    editor.selected.length === 1 &&
    editor.selected[0]?.components["Model3D"]?.["source"] === doc.model
      ? editor.selected[0]
      : null;
  function assign(component: string, fields: Record<string, unknown>) {
    if (!placement || editor.document.kind !== "ok") return;
    const input = { file: editor.document.file, entity: placement.id };
    const calls: CommandCall[] = [];
    if (placement.components["Model3D"]?.["scene"] !== clip.scene)
      calls.push({
        name: "component.set",
        input: { ...input, component: "Model3D", fields: { scene: clip.scene } },
      });
    // Switching pose drivers is explicit, and fully undoable together with the scene selection.
    for (const driver of ["ModelAnimation3D", "AnimationPlayer", "AnimationStateMachine"]) {
      if (driver !== component && placement.components[driver])
        calls.push({ name: "component.remove", input: { ...input, component: driver } });
    }
    calls.push({
      name: placement.components[component] ? "component.set" : "component.add",
      input: { ...input, component, fields },
    });
    void send("Set " + component + " on " + placement.id, calls);
  }
  async function write(document: ClipDoc) {
    const path = current?.file ?? editor.assetFileOf(name.trim() + ".clip.json");
    try {
      if (!current && data.has(path)) throw new Error(path + " already exists");
      const normalized = normalizeClip(document, path, schema, current?.doc);
      if (
        await send("Edit " + path, [
          { name: "document.write", input: { file: path, document: normalized } },
        ])
      )
        setFile(path);
    } catch (error) {
      report(String(error));
    }
  }
  function preview(other?: GameClip, w = weight, m = mode) {
    if (!current) return;
    try {
      const next = prepareLayers(
        doc,
        rest,
        schema,
        current,
        other ?? null,
        w,
        m,
        editor.view.state.current?.app.stepDt ?? 1 / 60,
      );
      setLayer(next);
      report("");
    } catch (error) {
      report(String(error));
    }
  }
  const secondary = all.find((game) => game.file === overlay);
  const binding = current?.doc.model;
  const mask = binding?.mask ?? [];
  const root = binding?.rootMotion;
  function bind(patch: Partial<ModelBindingDoc>) {
    if (current && binding) void write({ ...current.doc, model: { ...binding, ...patch } });
  }
  const localTime = (time / clip.duration) * (current?.doc.length ?? clip.duration);
  return (
    <>
      {placement && !layer && (
        <>
          <strong>Placement · {placement.id}</strong>
          <Button
            onClick={() =>
              assign("ModelAnimation3D", {
                clip: clip.name,
                playing: false,
                seconds: time,
                clip2: "",
                weight: 0,
                mode: "clamp",
              })
            }
          >
            Set held pose as driver
          </Button>
        </>
      )}
      <strong>Game clip</strong>
      <Choice
        label="Game clip"
        value={current?.file ?? ""}
        options={[{ value: "", title: "New game clip…" }, ...files.map((game) => game.file)]}
        change={(v) => {
          setLayer(null);
          setFile(v);
        }}
      />
      {!current && (
        <>
          <TextInput label="Clip path without suffix" value={name} onChange={setName} />
          <Button
            disabled={!name.trim()}
            onClick={() =>
              void write({
                model: { source: doc.model, scene: clip.scene, clip: clip.name },
                length: clip.duration,
              })
            }
          >
            Create .clip.json
          </Button>
        </>
      )}
      {current && binding && (
        <>
          {placement && (
            <Button
              onClick={() => assign("AnimationPlayer", { clip: editor.assetPathOf(current.file) })}
            >
              Set clip as driver
            </Button>
          )}
          <div {...stylex.props(styles.strip)}>
            <Scalar
              label="Length"
              min={0.0001}
              value={current.doc.length ?? clip.duration}
              change={(length) => void write({ ...current.doc, length })}
            />
            <Choice<NonNullable<ClipDoc["loop"]>>
              label="Loop mode"
              value={current.doc.loop ?? "none"}
              options={["none", "loop", "pingPong"]}
              change={(loop) => void write({ ...current.doc, loop })}
            />
          </div>
          <span {...stylex.props(styles.copy)}>
            {layer
              ? "Preview " + time.toFixed(3) + " s"
              : "Game " + localTime.toFixed(3) + " s · Take " + time.toFixed(3) + " s"}
          </span>
          <span {...stylex.props(styles.heading)}>Mask · {mask.join(", ") || "Full rig"}</span>
          <div {...stylex.props(styles.strip)}>
            <Button
              disabled={!target}
              pressed={mask.includes(target)}
              onClick={() => {
                const next = mask.includes(target)
                  ? mask.filter((id) => id !== target)
                  : [...mask, target];
                if (next.length) bind({ mask: next });
                else {
                  const { mask: _removed, includeDescendants: _children, ...model } = binding;
                  void write({ ...current.doc, model });
                }
              }}
            >
              Mask selected
            </Button>
            <Button
              disabled={!mask.length}
              pressed={!!binding.includeDescendants}
              onClick={() => bind({ includeDescendants: !binding.includeDescendants })}
            >
              Children
            </Button>
          </div>
          <span {...stylex.props(styles.heading)}>Root motion · {root?.node ?? "Visual"}</span>
          <div {...stylex.props(styles.strip)}>
            <Button
              disabled={!target}
              onClick={() => {
                if (root?.node !== target) {
                  bind({ rootMotion: { node: target, x: true, z: true } });
                  return;
                }
                const { rootMotion: _removed, ...model } = binding;
                void write({ ...current.doc, model });
              }}
            >
              {root?.node === target ? "Clear root" : "Use selected"}
            </Button>
            {root &&
              (["x", "y", "z", "yaw"] as const).map((key) => (
                <Button
                  key={key}
                  pressed={!!root[key]}
                  onClick={() => bind({ rootMotion: { ...root, [key]: !root[key] } })}
                >
                  {key.toUpperCase()}
                </Button>
              ))}
          </div>
          {!layer && (
            <Cues
              key={"cues:" + current.file}
              game={current}
              time={localTime}
              write={write}
              report={report}
              seek={(v) =>
                setClock({
                  time: (v * clip.duration) / (current.doc.length ?? clip.duration),
                  playing: false,
                })
              }
            />
          )}
          <strong>Layers</strong>
          <Choice
            label="Action layer"
            value={overlay}
            options={[
              { value: "", title: "Base only" },
              ...all.filter((g) => g !== current).map((g) => g.file),
            ]}
            change={(v) => {
              setLayer(null);
              setOverlay(v);
            }}
          />
          {secondary && (
            <div {...stylex.props(styles.strip)}>
              <Choice<LayerPreview["mode"]>
                label="Mix mode"
                value={mode}
                options={["cover", "add"]}
                change={(value) => {
                  setMode(value);
                  if (layer) preview(secondary, weight, value);
                }}
              />
              <Scalar
                label="Weight"
                max={1}
                value={weight}
                change={(value) => {
                  setWeight(value);
                  if (layer) preview(secondary, value);
                }}
              />
            </div>
          )}
          <div {...stylex.props(styles.strip)}>
            <Button
              onClick={() => {
                preview(secondary);
                setClock({ time: 0, playing: true, loop: false });
              }}
            >
              Trigger
            </Button>
            {layer && (
              <Button
                onClick={() => (layer.secondary && !layer.transition ? preview() : setLayer(null))}
              >
                {layer.secondary ? "Interrupt" : "Stop preview"}
              </Button>
            )}
          </div>
          {layer && !layer.transition && (
            <span {...stylex.props(styles.copy)}>
              {layer.base.take.name} · 100%
              {layer.overlay &&
                " + " + layer.overlay.take.name + " · " + Math.round(layer.weight * 100) + "%"}
            </span>
          )}
          <MachineFields
            key={"machine:" + current.file}
            model={doc}
            layer={layer}
            setLayer={setLayer}
            rest={rest}
            time={time}
            setClock={setClock}
            all={all}
            takes={takes}
            current={current}
            send={send}
            assign={placement ? assign : null}
            report={report}
          />
        </>
      )}
    </>
  );
}

function Cues({
  game,
  time,
  write,
  report,
  seek,
}: {
  game: GameClip;
  time: number;
  write(doc: ClipDoc): Promise<void>;
  report(message: string): void;
  seek(time: number): void;
}) {
  const editor = useEditor();
  const events = editor.project.animationEvents;
  const [event, setEvent] = useState("");
  const [value, setValue] = useState("");
  const [track, setTrack] = useState("");
  const [direction, setDirection] = useState<"forward" | "reverse" | "both">("forward");
  const { doc } = game;
  const name = track.trim() || event || "marker";
  const at = String(Number(time.toFixed(9)));
  function save() {
    try {
      if (event) {
        const before = doc.events?.[name];
        if (before && before.event !== event)
          throw new Error("Choose a different track name for " + event);
        const keys = { ...before?.keys, [at]: JSON.parse(value) };
        void write({
          ...doc,
          events: { ...doc.events, [name]: { ...before, event, direction, keys } },
        });
      } else {
        const before = doc.markers?.[name];
        void write({
          ...doc,
          markers: {
            ...doc.markers,
            [name]: { ...before, keys: { ...before?.keys, [at]: value } },
          },
        });
      }
    } catch (error) {
      report(String(error));
    }
  }
  return (
    <>
      <strong>Events & markers</strong>
      <Choice
        label="Registered event"
        value={event}
        options={[{ value: "", title: "Marker" }, ...events.map((e) => e.name)]}
        change={(name) => {
          setEvent(name);
          setTrack("");
          const sample = events.find((e) => e.name === name)?.factory();
          setValue(
            sample
              ? JSON.stringify(sample, (key, val) => (key === "entity" ? undefined : val))
              : "",
          );
        }}
      />
      <TextInput
        label="Track name"
        placeholder={event || "marker"}
        value={track}
        onChange={setTrack}
      />
      {event && (
        <Choice<typeof direction>
          label="Event direction"
          value={direction}
          options={["forward", "reverse", "both"]}
          change={setDirection}
        />
      )}
      <TextInput
        label={event ? "Event payload" : "Marker value"}
        placeholder={event ? "JSON payload" : "Marker value"}
        value={value}
        onChange={setValue}
      />
      <Button disabled={!value} onClick={save}>
        Set at {at} s
      </Button>
      {(["events", "markers"] as const).flatMap((section) =>
        Object.entries(doc[section] ?? {}).flatMap(([id, row]) =>
          Object.entries(row.keys).map(([key, payload]) => (
            <div key={section + id + key} {...stylex.props(styles.strip)}>
              <Button
                style={styles.fill}
                onClick={() => {
                  seek(Number(key));
                  setTrack(id);
                  const event = section === "events" ? doc.events?.[id] : null;
                  setEvent(event?.event ?? "");
                  setDirection(event?.direction ?? "both");
                  setValue(event ? JSON.stringify(payload) : String(payload));
                }}
              >
                {id} · {key} s
              </Button>
              <Button
                onClick={() => void write(deleteKeys(doc, [{ section, id, time: Number(key) }]))}
              >
                Remove
              </Button>
            </div>
          )),
        ),
      )}
    </>
  );
}
