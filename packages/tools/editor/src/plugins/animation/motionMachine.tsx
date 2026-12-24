import {
  compileMachine,
  normalizeMachine,
  type MachineDoc,
  type TransitionDoc,
} from "@takten/animation/documents";
import * as stylex from "@stylexjs/stylex";
import { useState } from "react";
import { useEditor, useSession } from "../../client/api";
import { Button, TextInput } from "../../ui";
import {
  gameLength,
  layerTimeline,
  previewMachine,
  prepareLayers,
  layerSample,
  type GameClip,
} from "./motionLayers";
import { Choice, Scalar, styles } from "./motionUi";
import type { GameProps } from "./motionGame";

interface MachineProps extends Pick<
  GameProps,
  "send" | "report" | "rest" | "time" | "setLayer" | "layer" | "setClock"
> {
  model: GameProps["doc"];
  current: GameClip;
  all: GameClip[];
  takes: GameProps["supplied"];
  assign: ((component: string, fields: Record<string, unknown>) => void) | null;
}
export function MachineFields({
  all,
  takes,
  current,
  send,
  assign,
  report,
  model,
  rest,
  time,
  setLayer,
  layer,
  setClock,
}: MachineProps) {
  const [previewState, setPreviewState] = useState("");
  const [values, setValues] = useState<Record<string, number>>({});
  function evaluate() {
    if (!doc) return;
    try {
      const machineOf = (name: string) =>
        data.get(editor.assetFileOf(name)) as MachineDoc | undefined;
      const compiled = compileMachine(doc, file, machineOf);
      const stepDt = editor.view.state.current?.app.stepDt ?? 1 / 60;
      const active = layer?.transition;
      const elapsed = layer ? time : (time / current.take.duration) * gameLength(current);
      const controller = previewMachine(
        model,
        takes,
        all,
        clips,
        compiled,
        (path) => {
          const child = machineOf(path);
          if (!child) throw new Error("Missing layer machine " + path);
          return compileMachine(child, path, machineOf);
        },
        previewState,
        values,
        elapsed + (active?.offset ?? 0),
        stepDt,
      );
      const { result } = controller;
      const next = prepareLayers(
        model,
        rest,
        { registry: editor.registry, events: editor.project.animationEvents },
        result.base,
        result.overlay,
        1,
        "cover",
        stepDt,
        controller,
      );
      setPreviewState(result.state);
      setValues(
        Object.fromEntries(
          Object.entries(values).filter(([name]) => doc.parameters?.[name] !== "trigger"),
        ),
      );
      const preview = result.transition ? { ...next, transition: result.transition } : next;
      setLayer(preview);
      setClock({
        time: 0,
        playing: true,
        from: 0,
        to: layerTimeline(preview).duration,
        loop: false,
      });
      if (!result.transition) report(result.state + " · No transition matched");
    } catch (error) {
      report(String(error));
    }
  }
  const editor = useEditor();
  const data = useSession((state) => state.data);
  const clips = all.map((game) => editor.assetPathOf(game.file)!);
  const machines = [...data.keys()].filter((path) => path.endsWith(".machine.json"));
  const [file, setFile] = useState("");
  const [name, setName] = useState("");
  const [state, setState] = useState("");
  const [clip, setClip] = useState("");
  const [parameter, setParameter] = useState("");
  const [initial, setInitial] = useState("trigger");
  const [transition, setTransition] = useState("");
  const [edge, setEdge] = useState<TransitionDoc>({
    from: "*",
    to: "",
    duration: 0.15,
    atEnd: true,
  });
  const doc = file ? (data.get(file) as MachineDoc | undefined) : undefined;
  const states = Object.keys(doc?.states ?? {});
  const transitions = Object.keys(doc?.transitions ?? {});
  const target = state.trim() || current.take.name;
  async function write(next: MachineDoc) {
    const path = file || editor.assetFileOf(name.trim() + ".machine.json");
    try {
      if (!file && data.has(path)) throw new Error(path + " already exists");
      const document = normalizeMachine(next, path);
      if (await send("Edit " + path, [{ name: "document.write", input: { file: path, document } }]))
        setFile(path);
    } catch (error) {
      report(String(error));
    }
  }
  function saveTransition() {
    if (!doc) return;
    const to = edge.to || doc.start;
    const id = transition.trim() || (edge.from === "*" ? "any" : edge.from) + "-to-" + to;
    const { when, ...rest } = edge;
    void write({
      ...doc,
      transitions: { ...doc.transitions, [id]: { ...rest, to, ...(when?.trim() && { when }) } },
    });
  }
  return (
    <>
      <strong>State machine</strong>
      <Choice
        label="Machine"
        value={file}
        options={[{ value: "", title: "New machine…" }, ...machines]}
        change={(v) => {
          setLayer(null);
          setPreviewState("");
          setValues({});
          setFile(v);
          setState("");
          setTransition("");
          setClip("");
          setEdge({ from: "*", to: "", atEnd: true, duration: 0.15 });
        }}
      />
      {!doc && (
        <TextInput
          label="Machine path without suffix"
          placeholder="Machine name"
          value={name}
          onChange={setName}
        />
      )}
      {doc && (
        <>
          <div {...stylex.props(styles.field)}>
            Preview
            <Choice
              label="Preview state"
              value={previewState || doc.start}
              options={states}
              change={(v) => {
                setLayer(null);
                setClock({ time: 0, playing: false });
                setPreviewState(v);
              }}
            />
          </div>
          <div {...stylex.props(styles.strip)}>
            {Object.entries(doc.parameters ?? {}).map(([name, initial]) =>
              typeof initial === "number" ? (
                <Scalar
                  key={name}
                  label={name}
                  min={-1e6}
                  value={values[name] ?? initial}
                  change={(v) => setValues({ ...values, [name]: v })}
                />
              ) : (
                <Button
                  key={name}
                  pressed={!!(values[name] ?? initial === true)}
                  onClick={() =>
                    setValues({ ...values, [name]: Number(!(values[name] ?? initial === true)) })
                  }
                >
                  {name}
                </Button>
              ),
            )}
            <Button onClick={evaluate}>Evaluate transition</Button>
          </div>
          {layer?.transition && (
            <span {...stylex.props(styles.copy)}>
              {layer.transition.name} · {layer.transition.from} → {layer.transition.to} ·{" "}
              {Math.round(layerSample(layer, time).weight * 100)}%
            </span>
          )}
          {assign && (
            <Button
              onClick={() => assign("AnimationStateMachine", { machine: editor.assetPathOf(file) })}
            >
              Set machine as driver
            </Button>
          )}
          <div {...stylex.props(styles.field)}>
            Start
            <Choice
              label="Start state"
              value={doc.start}
              options={states}
              change={(start) => void write({ ...doc, start })}
            />
          </div>
          <Choice
            label="Edit state"
            value={states.includes(state) ? state : ""}
            options={[{ value: "", title: "New state…" }, ...states]}
            change={(v) => {
              setState(v);
              const node = doc.states[v];
              setClip(node && "clip" in node && typeof node.clip === "string" ? node.clip : "");
            }}
          />
        </>
      )}
      <TextInput
        label="State name"
        value={state}
        placeholder={current.take.name}
        onChange={setState}
      />
      <Choice
        label="State clip"
        value={clip || editor.assetPathOf(current.file)!}
        options={clips}
        change={setClip}
      />
      <Button
        disabled={!doc && !name.trim()}
        onClick={() => {
          const old = doc?.states[target];
          if (old && !("clip" in old && typeof old.clip === "string")) {
            report("Choose a new state name to preserve the nested motion.");
            return;
          }
          const entry = { ...old, clip: clip || editor.assetPathOf(current.file)! };
          void write({
            ...doc,
            start: doc?.start ?? target,
            states: { ...doc?.states, [target]: entry },
          });
        }}
      >
        {doc ? (states.includes(target) ? "Update state" : "Add state") : "Create .machine.json"}
      </Button>
      {doc && (
        <>
          <span {...stylex.props(styles.heading)}>
            Parameters · {Object.keys(doc.parameters ?? {}).join(", ") || "None"}
          </span>
          <TextInput
            label="Parameter"
            value={parameter}
            placeholder="Parameter"
            onChange={setParameter}
          />
          <div {...stylex.props(styles.strip)}>
            <Choice
              label="Parameter type"
              value={initial}
              options={["trigger", "false", "true", "number"]}
              change={setInitial}
            />
            <Button
              disabled={!parameter}
              onClick={() =>
                void write({
                  ...doc,
                  parameters: {
                    ...doc.parameters,
                    [parameter]:
                      initial === "trigger"
                        ? "trigger"
                        : initial === "number"
                          ? 0
                          : initial === "true",
                  },
                })
              }
            >
              Set parameter
            </Button>
          </div>
          <Choice
            label="Transition"
            value={transitions.includes(transition) ? transition : ""}
            options={[{ value: "", title: "New transition…" }, ...transitions]}
            change={(id) => {
              setTransition(id);
              setEdge(
                doc.transitions?.[id] ?? { from: "*", to: doc.start, atEnd: true, duration: 0.15 },
              );
            }}
          />
          <TextInput
            label="Transition ID"
            value={transition}
            placeholder="Transition ID"
            onChange={setTransition}
          />
          <div {...stylex.props(styles.field)}>
            From
            <Choice
              label="From"
              value={edge.from}
              options={["*", ...states]}
              change={(from) => setEdge({ ...edge, from })}
            />
          </div>
          <div {...stylex.props(styles.field)}>
            To
            <Choice
              label="To"
              value={edge.to || doc.start}
              options={states}
              change={(to) => setEdge({ ...edge, to })}
            />
          </div>
          <TextInput
            label="Condition"
            value={edge.when ?? ""}
            placeholder="Condition"
            onChange={(when) => setEdge({ ...edge, when })}
          />
          <div {...stylex.props(styles.strip)}>
            <Button pressed={!!edge.atEnd} onClick={() => setEdge({ ...edge, atEnd: !edge.atEnd })}>
              At end
            </Button>
            <Button pressed={!!edge.sync} onClick={() => setEdge({ ...edge, sync: !edge.sync })}>
              Sync
            </Button>
            <Scalar
              label="Fade"
              value={edge.duration ?? 0}
              change={(duration) => setEdge({ ...edge, duration })}
            />
            <Scalar
              label="After"
              value={edge.after ?? 0}
              change={(after) => setEdge({ ...edge, after })}
            />
            <Scalar
              label="Priority"
              value={edge.priority ?? 0}
              step={1}
              min={-1e6}
              change={(priority) => setEdge({ ...edge, priority })}
            />
          </div>
          <Button onClick={saveTransition}>Save transition</Button>
          {transitions.includes(transition) && (
            <Button
              onClick={() => {
                const transitions = { ...doc.transitions };
                delete transitions[transition];
                void write({ ...doc, transitions });
                setTransition("");
              }}
            >
              Remove transition
            </Button>
          )}
        </>
      )}
    </>
  );
}
