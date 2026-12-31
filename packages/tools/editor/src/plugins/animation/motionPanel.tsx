import { Dialog } from "@base-ui/react/dialog";
import {
  editMotion,
  motionOrder,
  previewMotionEdit,
  sampleMotion,
  type MotionChange,
  type MotionClip,
  type MotionDocument,
  type MotionPath,
  type MotionTrack,
  type MotionVector,
} from "@takten/animation/motion";
import { freeName, type CommandCall } from "@takten/commands";
import { affine3D, type Pose3D } from "@takten/math";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Euler, Quaternion } from "three";
import { assetNames, useEditor, useSession } from "../../client/api";
import { Button, Empty, IconButton, SearchInput, TextInput } from "../../ui";
import { usePopupRoot } from "../../ui/popupRoot";
import { MotionTracks, type Transport } from "./motionTracks";
import { Choice, Numbers, Scalar, styles } from "./motionUi";
import { useMotionSource, type Source } from "./motionSource";
import { RigFields } from "./motionRig";
import { CopyTake, Delivery, formatPoint, samplePath } from "./motionReview";
import { useMotionBake } from "./motionBake";
import { MotionViewport } from "./motionViewport";
import { localPose, modelPoint, type SceneState } from "./motionScene";
import { copyPose, pastePose } from "./motionKeys";
import { motionCommands, newTakeId, takeNameInUse } from "./motionCommands";
import { GameFields } from "./motionGame";
import { layerTimeline, gameMarkers, gameTracks, type LayerPreview } from "./motionLayers";

type Draft = {
  revision: string;
  kind: "pose" | "rig";
  document: MotionDocument;
  changes: MotionChange[];
  controls: ReturnType<typeof previewMotionEdit>["controls"];
};
type Mode = "Pose" | "Rig" | "Review" | "Game";
type Tool = "translation" | "rotation" | "scale" | "weights" | "reach" | "aim";
type Props = { model: string; part?: string; close(): void };
const paths: MotionPath[] = ["translation", "rotation", "scale", "weights"];
const initial: Transport = {
  time: 0,
  fps: 30,
  playing: false,
  loop: true,
  speed: 1,
  from: 0,
  to: 1,
};
const spaceOptions = [
  { value: "local", title: "Local" },
  { value: "world", title: "Model" },
] as const;
const modes = {
  translation: "translate",
  rotation: "rotate",
  scale: "scale",
  weights: null,
  reach: "translate",
  aim: "translate",
} as const;

export default function MotionPanel({ model, part = "", close }: Props) {
  const loading = useMotionSource(model);
  const cancel = useRef<() => boolean>(() => false);
  function exit() {
    if (!cancel.current()) close();
  }
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) exit();
      }}
    >
      <Dialog.Portal container={usePopupRoot()}>
        <Dialog.Backdrop {...stylex.props(styles.backdrop)} />
        <Dialog.Popup aria-label={"Animation · " + model} {...stylex.props(styles.workspace)}>
          {loading.source ? (
            <Workspace
              source={loading.source}
              initialPart={part}
              close={exit}
              cancel={cancel}
              status={
                loading.kind === "failed"
                  ? loading.message
                  : loading.kind === "pending"
                    ? "Refreshing…"
                    : ""
              }
            />
          ) : (
            <>
              <div {...stylex.props(styles.toolbar)}>
                <strong>Animation</strong>
                {model}
                <IconButton
                  style={styles.right}
                  icon="close"
                  label="Close animation"
                  onClick={close}
                />
              </div>
              <Empty>{loading.kind === "failed" ? loading.message : "Inspecting model…"}</Empty>
            </>
          )}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

function Workspace({
  source,
  initialPart,
  close,
  cancel,
  status,
}: {
  source: Source;
  initialPart: string;
  close(): void;
  cancel: { current: () => boolean };
  status: string;
}) {
  const editor = useEditor();
  const session = useSession((s) => s.status);
  const data = useSession((s) => s.data);
  const { revision, voxel, imported, doc: accepted } = source;
  const placement =
    editor.selected.length === 1 &&
    editor.selected[0]?.components["Model3D"]?.["source"] === accepted.model
      ? editor.selected[0]
      : null;
  const placementClip = placement?.components["ModelAnimation3D"];
  const [scene, setScene] = useState(
    String(placement?.components["Model3D"]?.["scene"] || source.defaultScene),
  );
  const [take, setTake] = useState(String(placementClip?.["clip"] || ""));
  const [target, setTarget] = useState(
    accepted.rig.kind === "imported" ? "" : (accepted.rig.bindings[initialPart] ?? ""),
  );
  const [others, setOthers] = useState<string[]>([]);
  const [part, setPart] = useState(initialPart);
  const [mode, setMode] = useState<Mode>(
    voxel && !Object.keys(accepted.clips).length ? "Rig" : "Pose",
  );
  const [chosenTool, setTool] = useState<Tool | null>(null);
  const [space, setSpace] = useState<"local" | "world">("local");
  const [name, setName] = useState("");
  const activeNode = useRef<HTMLButtonElement>(null);
  const [search, setSearch] = useState("");
  const [auto, setAuto] = useState(false);
  const [resting, setResting] = useState(false);
  const [socket, setSocket] = useState("");
  const [equipment, setEquipment] = useState("");
  const [socketName, setSocketName] = useState("");
  const [pair, setPair] = useState("");
  const [hint, setHint] = useState<MotionVector>([0, 0, 1]);
  const [forward, setForward] = useState<MotionVector>([0, 0, 1]);
  const [weight, setWeight] = useState(1);
  const [goal, setGoal] = useState<MotionVector | null>(null);
  const [view, setView] = useState({ xray: true, isolate: false, ghosts: false, path: false });
  const [copied, setCopied] = useState<ReturnType<typeof copyPose> | null>(null);
  const [message, report] = useState("");
  const [pending, setPending] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [drag, setDrag] = useState<MotionClip | null>(null);
  const [transfer, setTransfer] = useState<MotionClip | null>(null);
  const [layer, setLayer] = useState<LayerPreview | null>(null);
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [remap, setRemap] = useState<Record<string, string>>({});
  const current = draft?.revision === revision && !status ? draft : null;
  const doc = current?.document ?? accepted;
  const { rig } = doc;
  const nodes = rig.kind === "imported" ? rig.targets : rig.joints;
  const ids = useMemo(
    () =>
      motionOrder(rig).filter(
        (id) => rig.kind !== "imported" || rig.targets[id]!.scenes.includes(scene),
      ),
    [rig, scene],
  );
  const authored = Object.entries(doc.clips).filter(([, c]) => c.scene === scene);
  const supplied = Object.entries(source.conflict ? {} : (imported?.clips ?? {})).filter(
    ([, c]) => c.scene === scene,
  );
  const options = [...authored, ...supplied];
  const [id, selectedClip] = options.find(([, c]) => c.name === take) ??
    options[0] ?? ["", undefined];
  const placeholder = useMemo<MotionClip>(
    () => ({ scene, duration: 1, name: "Rest pose", tracks: [] }),
    [scene],
  );
  const game = useMemo(
    () => (mode === "Game" && layer ? layerTimeline(layer) : null),
    [mode, layer],
  );
  const clip = drag ?? transfer ?? game ?? selectedClip ?? placeholder;
  const selected = ids.includes(target)
    ? target
    : (selectedClip?.tracks[0]?.target ??
      clip.tracks[0]?.target ??
      ids.find((id) => rig.kind === "imported" && rig.targets[id]!.role === "joint") ??
      ids[0] ??
      "");
  const selection = [selected, ...others.filter((node) => node !== selected && ids.includes(node))];
  const isAuthored = !!selectedClip && doc.clips[id] === selectedClip;
  const takeId = !isAuthored && Object.hasOwn(doc.clips, id) ? "supplied:" + id : id;
  useEffect(() => {
    activeNode.current?.scrollIntoView({ block: "nearest" });
  }, [selected, search]);
  const editable =
    isAuthored && !transfer && mode === "Pose" && !status && !pending && !source.conflict;
  const [transport, setTransport] = useState<Transport>({
    ...initial,
    time: Number(placementClip?.["seconds"] ?? 0),
    to: clip.duration,
  });
  const from = Math.min(transport.from, clip.duration);
  const to = Math.min(transport.to, clip.duration);
  const time = Math.min(transport.time, clip.duration);
  const playing = transport.playing && !status && !pending && mode !== "Rig" && !current;
  const clock = { ...transport, time, from, to, playing };
  const duration = clip.duration;

  const rest = useMemo(
    () => sampleMotion({ ...doc, clips: { rest: placeholder } }, "rest", 0, voxel),
    [doc, placeholder, voxel],
  );
  const sampleDoc = useMemo(() => ({ ...doc, clips: { view: clip } }), [doc, clip]);
  const pose = useMemo(() => {
    if (resting || (mode === "Rig" && !current)) return rest;
    const base = sampleMotion(sampleDoc, "view", time, voxel);
    return mode === "Game" && layer ? gameTracks(base, layer, time) : base;
  }, [sampleDoc, layer, voxel, mode, rest, resting, time, current]);
  const local = pose.local[selected];
  const parent = nodes[selected]?.parent;
  const ancestor = parent && nodes[parent]?.parent;
  const tool =
    chosenTool ?? clip.tracks.find((track) => track.target === selected)?.path ?? "rotation";
  const isControl = tool === "reach" || tool === "aim";
  const property = isControl ? "rotation" : tool;
  const sampleTarget = socket && doc.sockets[socket] ? socket : "";
  const path = useMemo(
    () =>
      view.path && selected
        ? samplePath(doc, clip, voxel, selected, sampleTarget, from, to, layer)
        : null,
    [view.path, doc, clip, voxel, selected, sampleTarget, from, to, layer],
  );
  const ghosts = useMemo(() => {
    if (!view.ghosts) return [];
    if (layer)
      return [Math.max(0, time - 1 / clock.fps), Math.min(duration, time + 1 / clock.fps)].map(
        (t) => gameTracks(sampleMotion(sampleDoc, "view", t, voxel), layer, t),
      );
    const times = clip.tracks.flatMap((t) => t.keys.map((k) => k.time));
    return [
      Math.max(0, ...times.filter((v) => v < time)),
      Math.min(duration, ...times.filter((v) => v > time)),
    ].map((t) => sampleMotion(sampleDoc, "view", t, voxel));
  }, [clip, duration, sampleDoc, time, view.ghosts, voxel, layer, clock.fps]);
  const bake = useMotionBake(
    source,
    takeId,
    time,
    duration,
    clock.loop,
    mode === "Review" && !transfer && !status && !source.conflict,
    (joint, at) => {
      navigate(() => {
        setMode("Pose");
        setTarget(joint);
        const parents: string[] = [];
        for (let parent = nodes[joint]?.parent; parent; parent = nodes[parent]?.parent)
          parents.push(parent);
        setOthers(parents);
        setTransport((last) => ({ ...last, time: at, playing: false }));
      });
    },
  );
  const markers = useMemo(
    () => gameMarkers(data, doc.model, clip, mode === "Game" ? layer : null),
    [data, doc.model, clip, mode, layer],
  );

  useEffect(() => {
    setDraft(null);
    setDrag(null);
    setTransfer(null);
    setLayer(null);
    setTransport((last) => ({ ...last, playing: false }));
  }, [revision]);
  useEffect(() => {
    setTransport((last) => ({
      ...last,
      from: 0,
      to: duration,
      time: Math.min(last.time, duration),
    }));
  }, [id, duration]);
  useEffect(() => {
    if (!playing || bake.waiting) return;
    let frame = 0;
    let last = performance.now();
    function tick(now: number) {
      const elapsed = (now - last) / 1000;
      last = now;
      setTransport((state) => {
        let next = state.time + elapsed * state.speed;
        if (next > to || next < from) {
          if (!state.loop || to <= from)
            return { ...state, time: state.speed > 0 ? to : from, playing: false };
          const span = to - from;
          next = from + ((((next - from) % span) + span) % span);
        }
        return { ...state, time: next };
      });
      frame = requestAnimationFrame(tick);
    }
    frame = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(frame);
  }, [playing, from, to, bake.waiting]);

  function revert() {
    setDraft(null);
    setDrag(null);
    setTransfer(null);
    setGoal(null);
    report("");
  }
  cancel.current = () => {
    if (!current && !transfer && !drag) return false;
    revert();
    return true;
  };
  function navigate(action: () => void, allowPose = false) {
    if (current && !allowPose) {
      report("Key or revert the provisional edit first.");
      return;
    }
    setGoal(null);
    setResting(false);
    setDrag(null);
    report("");
    action();
  }
  function setClock(values: Partial<Transport>) {
    navigate(() => setTransport((last) => ({ ...last, ...values })));
  }
  function pick(id: string, extend = false) {
    navigate(() => {
      if (extend && selection.length > 1 && selection.includes(id)) {
        const rest = selection.filter((node) => node !== id);
        setTarget(rest[0]!);
        setOthers(rest.slice(1));
        return;
      }
      setOthers(extend ? selection.filter((node) => node !== id) : []);
      setTarget(id);
      setPair("");
      if (rig.kind !== "imported" && mode !== "Rig")
        setPart(Object.keys(rig.bindings).find((p) => rig.bindings[p] === id) ?? "");
      const affected = clip.tracks.filter((row) => row.target === id);
      if (!isControl && affected.length && !affected.some((row) => row.path === tool))
        setTool(affected[0]!.path);
      else if (tool === "weights" && !pose.local[id]?.weights) setTool("rotation");
    }, true);
  }
  function pickPart(value: string) {
    navigate(() => {
      setPart(value);
      setOthers([]);
      if (rig.kind !== "imported" && rig.bindings[value]) setTarget(rig.bindings[value]!);
    }, true);
  }
  function choose(next: MotionClip) {
    navigate(() => {
      setTransfer(null);
      setLayer(null);
      setTake(next.name);
      setTool(null);
      setTransport((last) => ({ ...last, time: 0, from: 0, to: next.duration, playing: false }));
    });
  }
  async function send(label: string, commands: CommandCall[]) {
    if (status || pending) return false;
    if (editor.connection.state.status !== source.session) {
      report("The project changed. Review the refreshed pose.");
      return false;
    }
    setPending(true);
    report("");
    try {
      const ok = await editor.sendAll(label, commands, revision);
      if (!ok) report("Edit rejected. Review the latest model and session diagnostics.");
      return ok;
    } finally {
      setPending(false);
      setDraft(null);
      setDrag(null);
      setGoal(null);
    }
  }
  function commit(changes: MotionChange[], expectedDependencies?: Source["dependencies"]) {
    if (!changes.length) return;
    if (source.conflict && changes[0]?.kind !== "rebind") {
      report(source.conflict);
      return;
    }
    try {
      const next = editMotion(accepted, { changes }, voxel);
      const renamed = changes.find((change) => change.kind === "renameClip");
      const created = Object.entries(next.clips).find(
        ([key]) => !Object.hasOwn(accepted.clips, key),
      )?.[1];
      if (imported)
        for (const [key, take] of Object.entries(next.clips)) {
          if (Object.hasOwn(imported.clips, take.name) && accepted.clips[key]?.name !== take.name)
            throw new Error("Supplied take already named " + take.name);
        }
      const commands = motionCommands(source, changes, expectedDependencies);
      void send("Animate " + doc.model, commands).then((ok) => {
        if (ok && renamed) {
          setTake(renamed.name);
          setName("");
        }
        if (ok && created) {
          setTake(created.name);
          setName("");
          setMode("Pose");
          setTransport((last) => ({
            ...last,
            time: 0,
            to: created.duration,
            from: 0,
            playing: false,
          }));
        }
      });
    } catch (error) {
      report(String(error));
      setDraft(null);
    }
  }
  function stage(changes: MotionChange[], kind: Draft["kind"], finish = false) {
    const batch = [...(current?.changes ?? []), ...changes];
    try {
      const result = previewMotionEdit(accepted, { changes: batch }, voxel);
      report("");
      setTransport((last) => ({ ...last, playing: false }));
      if (finish && auto && kind === "pose") {
        commit(batch);
        return;
      }
      setDraft({ revision, kind, changes: batch, ...result });
    } catch (error) {
      report(String(error));
    }
  }
  function keyChange(target: string, path: MotionPath, value: number[], at = time): MotionChange {
    return { kind: "setKey", clip: id, target, path, time: at, value };
  }
  function keyTrack(track: MotionTrack, at: number) {
    const value = sampleMotion(sampleDoc, "view", Math.min(duration, at), voxel).local[
      track.target
    ]![track.path]!;
    commit([keyChange(track.target, track.path, value, at)]);
  }
  function keyPose(all = false) {
    if (current) {
      commit(current.changes);
      return;
    }
    if (!editable || !local) return;
    const changes = (all ? ids : selection).flatMap((target) =>
      paths.flatMap((path) => {
        const value = pose.local[target]![path];
        if (!value || (!all && path !== property)) return [];
        return [keyChange(target, path, value)];
      }),
    );
    commit(changes);
  }
  function solve(
    point: MotionVector,
    finish: boolean,
    pole = hint,
    axis = forward,
    influence = weight,
  ) {
    const control = {
      clip: id,
      time,
      target: point,
      space: "model" as const,
      maxResidual: 1e9,
      weight: influence,
    };
    if (tool === "reach" && (!parent || !ancestor)) {
      report("Select an end joint with two parents.");
      return;
    }
    setGoal(point);
    stage(
      [
        tool === "reach"
          ? { ...control, kind: "reach", start: ancestor!, middle: parent!, end: selected, pole }
          : { ...control, kind: "aim", node: selected, forward: axis, up: pole },
      ],
      "pose",
      finish,
    );
  }
  function manipulate(next: Map<string, Pose3D>, finish: boolean) {
    if (isControl) {
      const { x, y, z } = next.get(selected)!;
      solve([x, y, z], finish);
      return;
    }
    const changes = [...next].map(
      ([target, { x, y, z, qx, qy, qz, qw, scaleX, scaleY, scaleZ }]) => {
        const value =
          property === "rotation"
            ? [qx, qy, qz, qw]
            : property === "translation"
              ? [x, y, z]
              : [scaleX, scaleY, scaleZ];
        return keyChange(target, property, value);
      },
    );
    stage(changes, "pose", finish);
  }
  const aim = local && isControl ? (goal ?? modelPoint(pose.world[selected]!)) : undefined;
  const result = current?.controls.at(-1);
  const sceneState: SceneState = {
    revision,
    rig,
    scene,
    pose,
    rest,
    selected,
    selection,
    part,
    mode: editable && !playing && !resting ? modes[tool] : null,
    goal: aim,
    pole: aim ? hint : undefined,
    space,
    xray: view.xray,
    isolate: view.isolate,
    ghosts,
    path: path?.path ?? [],
    socket: sampleTarget,
    pick,
    pickPart,
    change: manipulate,
    cancel: () => {
      setDraft(current);
      setGoal(goal);
    },
    report,
  };
  function history(id: string) {
    const action = editor.extensions.state.actions.find((item) => item.id === id);
    if (action && !action.blocked?.()) void action.run();
  }
  function shortcut(event: KeyboardEvent) {
    const element = event.target as HTMLElement;
    if (element.closest("input, textarea, [contenteditable=true], [role=combobox], [role=listbox]"))
      return;
    if (event.ctrlKey || event.metaKey) {
      if (event.key === "z") history(event.shiftKey ? "redo" : "undo");
      else if (event.key === "s") history("save");
      else return;
    } else {
      if (element.closest("button")) return;
      switch (event.key) {
        case " ":
          setClock({ playing: !playing });
          break;
        case "ArrowLeft":
        case "ArrowRight":
          setClock({
            playing: false,
            time: Math.min(
              duration,
              Math.max(0, time + (event.key === "ArrowLeft" ? -1 : 1) / clock.fps),
            ),
          });
          break;
        case "Home":
          setClock({ time: 0, playing: false });
          break;
        case "End":
          setClock({ time: duration, playing: false });
          break;
        case "k":
          keyPose();
          break;
        default:
          return;
      }
    }
    event.preventDefault();
    event.stopPropagation();
  }
  const collisions =
    source.conflict && imported
      ? Object.entries(doc.clips).filter(([, take]) => Object.hasOwn(imported.clips, take.name))
      : [];
  const nextName =
    name.trim() || freeName(clip.name + " copy", (candidate) => takeNameInUse(doc, candidate));
  const duplicate = name.trim() && takeNameInUse(doc, name.trim());
  const selectedNode = nodes[selected];
  const childIds = ids.filter((id) => nodes[id]!.parent === selected);
  const angles = local ? new Euler().setFromQuaternion(new Quaternion(...local.rotation)) : null;
  const activeSocket = doc.sockets[sampleTarget];
  const modelPose = local && space === "world" ? worldTransform() : null;
  function worldTransform() {
    try {
      return affine3D.decompose(pose.world[selected]!);
    } catch {
      return null;
    }
  }
  const values = local && (modelPose ?? localPose(local));
  const filtered = ids.filter((id) =>
    (id + " " + (nodes[id]?.label ?? "")).toLowerCase().includes(search.toLowerCase()),
  );
  function depth(id: string) {
    let n = 0;
    for (let p = nodes[id]?.parent; p; p = nodes[p]?.parent) n++;
    return n;
  }
  return (
    <>
      <div {...stylex.props(styles.header)} onKeyDown={shortcut}>
        <div {...stylex.props(styles.toolbar, styles.fill)}>
          <strong>Animation</strong>
          <span {...stylex.props(styles.title, styles.compact)} title={doc.model}>
            {doc.model.split("/").at(-1)}
          </span>
          <div {...stylex.props(styles.narrow)}>
            <Choice
              label="Scene"
              value={scene}
              options={source.scenes}
              change={(v) =>
                navigate(() => {
                  setScene(v);
                  setTool(null);
                  setTarget("");
                  setOthers([]);
                  setTake("");
                  setTransfer(null);
                  setLayer(null);
                  setSocket("");
                })
              }
            />
          </div>
          <div {...stylex.props(styles.narrow)}>
            <Choice
              label="Take"
              value={selectedClip?.name ?? ""}
              options={
                options.length
                  ? options.map(([key, c]) => ({
                      value: c.name,
                      title: c.name + (doc.clips[key] === c ? "" : " · source"),
                    }))
                  : [{ value: "", title: "Rest pose" }]
              }
              change={(v) => choose(options.find(([, c]) => c.name === v)![1])}
            />
          </div>
          <Button
            pressed={resting}
            disabled={mode === "Rig"}
            onClick={() => {
              if (!current) {
                setResting(!resting);
                setTransport((last) => ({ ...last, playing: false }));
              }
            }}
          >
            Rest
          </Button>
          <div style={{ minWidth: 104, width: 142 }}>
            <TextInput label="Take name" placeholder="Take name" value={name} onChange={setName} />
          </div>
          <Button
            disabled={!name.trim() || !!current || !!duplicate || !!source.conflict}
            onClick={() =>
              commit([
                {
                  kind: "addClip",
                  clip: newTakeId(doc, name.trim()),
                  name: name.trim(),
                  scene,
                  duration: 1,
                },
              ])
            }
          >
            New
          </Button>
          <Button
            disabled={!selectedClip || !!current || !!layer || !!duplicate || !!source.conflict}
            onClick={() =>
              commit([
                {
                  kind: "importClip",
                  clip: newTakeId(doc, nextName),
                  take: { ...clip, name: nextName },
                },
              ])
            }
          >
            Copy take
          </Button>
          {isAuthored && (
            <Button
              disabled={!editable || !!current || !name.trim() || !!duplicate}
              onClick={() => commit([{ kind: "renameClip", clip: id, name: name.trim() }])}
            >
              Rename
            </Button>
          )}
        </div>
        <div {...stylex.props(styles.right, styles.strip, styles.compact)}>
          <IconButton
            icon="undo"
            label="Undo"
            disabled={!session.canUndo}
            onClick={() => history("undo")}
          />
          <IconButton
            icon="redo"
            label="Redo"
            disabled={!session.canRedo}
            onClick={() => history("redo")}
          />
          <Button onClick={() => history("save")}>Save</Button>
          <IconButton icon="close" label="Close animation" onClick={close} />
        </div>
      </div>
      <div {...stylex.props(styles.main)} onKeyDown={shortcut}>
        <aside {...stylex.props(styles.body, styles.hierarchy)}>
          <SearchInput
            style={styles.compact}
            clearLabel="Clear search"
            label="Filter hierarchy"
            placeholder="Find bone or node"
            value={search}
            onChange={setSearch}
          />
          <div {...stylex.props(styles.tree)} aria-label="Model hierarchy">
            {filtered.map((node) => {
              const label = nodes[node]!.label || node;
              return (
                <Button
                  key={node}
                  ref={node === selected ? activeNode : undefined}
                  look="quiet"
                  style={styles.item}
                  title={node}
                  pressed={selection.includes(node)}
                  onClick={(event) => pick(node, event.shiftKey || event.ctrlKey || event.metaKey)}
                >
                  <span
                    style={{ paddingInlineStart: search ? 0 : Math.min(27, depth(node) * 5) }}
                    {...stylex.props(styles.title)}
                  >
                    {label}
                  </span>
                  {rig.kind === "imported" && rig.targets[node]!.role !== "joint" && (
                    <span {...stylex.props(styles.copy, styles.right)}>
                      {rig.targets[node]!.role}
                    </span>
                  )}
                </Button>
              );
            })}
          </div>
          <span {...stylex.props(styles.copy)}>
            {selection.length > 1 ? selection.length + " selected" : ids.length + " nodes"} ·{" "}
            {
              new Set(
                (layer
                  ? [...layer.base.take.tracks, ...(layer.overlay?.take.tracks ?? [])]
                  : clip.tracks
                ).map((t) => t.target),
              ).size
            }{" "}
            animated
          </span>
        </aside>
        <MotionViewport
          equipment={sampleTarget ? equipment : ""}
          source={source}
          state={sceneState}
          message={
            status ||
            source.conflict ||
            message ||
            (duplicate ? "Take name already in use · " + name.trim() : "")
          }
          dismiss={() => report("")}
          showPath={view.path}
          showGhosts={view.ghosts}
          toggle={(option) => setView({ ...view, [option]: !view[option] })}
        >
          {bake.picture}
          {current && (
            <div {...stylex.props(styles.actionTray)}>
              <Button look="primary" onClick={() => commit(current.changes)}>
                {current.kind === "rig" ? "Apply rest edit" : "Key pose"}
              </Button>
              <Button onClick={revert}>Revert</Button>
            </div>
          )}
        </MotionViewport>
        <aside {...stylex.props(styles.body)}>
          <div {...stylex.props(styles.strip)}>
            {(["Pose", "Rig", "Review", "Game"] as const).map(
              (value) =>
                (value !== "Rig" || voxel) && (
                  <Button
                    key={value}
                    pressed={mode === value}
                    onClick={() =>
                      navigate(() => {
                        setMode(value);
                        setTransfer(null);
                        setLayer(null);
                        setTransport((last) => ({ ...last, playing: false }));
                      })
                    }
                  >
                    {value}
                  </Button>
                ),
            )}
          </div>
          <div key={mode} {...stylex.props(styles.section)}>
            {source.conflict && imported && (
              <>
                <strong>Remap imported targets</strong>
                <span {...stylex.props(styles.copy)}>
                  {selected} ·{" "}
                  {authored
                    .flatMap(([, take]) =>
                      take.tracks
                        .filter((track) => track.target === selected)
                        .map((t) => take.name + " · " + t.path + " (" + t.keys.length + ")"),
                    )
                    .join(", ") || "No authored keys"}
                </span>
                {rig.kind === "imported" && rig.targets[selected] && (
                  <span {...stylex.props(styles.copy)}>
                    Rest position {formatPoint(rig.targets[selected]!.restLocal.translation)} m
                  </span>
                )}
                {imported.targets[remap[selected] ?? ""] && (
                  <span {...stylex.props(styles.copy)}>
                    Replacement{" "}
                    {formatPoint(imported.targets[remap[selected]!]!.restLocal.translation)} m
                  </span>
                )}
                <Choice
                  label={"Replacement for " + selected}
                  value={remap[selected] ?? ""}
                  options={[{ value: "", title: selected }, ...Object.keys(imported.targets)]}
                  change={(value) => setRemap({ ...remap, [selected]: value })}
                />
                {collisions.map(([key, take]) => (
                  <div key={key} {...stylex.props(styles.field)}>
                    Rename {take.name}
                    <TextInput
                      label={"Rename authored take " + take.name}
                      value={renames[key] ?? ""}
                      placeholder="New name"
                      onChange={(value) => setRenames({ ...renames, [key]: value })}
                    />
                  </div>
                ))}
                <Button
                  disabled={collisions.some(([key]) => !renames[key]?.trim())}
                  onClick={() =>
                    commit([
                      { kind: "rebind", rig: imported.rig, mapping: remap },
                      ...collisions.map(([key]): MotionChange => ({
                        kind: "renameClip",
                        clip: key,
                        name: renames[key]!.trim(),
                      })),
                    ])
                  }
                >
                  Confirm remap
                </Button>
              </>
            )}
            {mode === "Rig" && voxel && rig.kind !== "imported" && (
              <RigFields
                doc={doc}
                rig={rig}
                voxel={voxel}
                selected={selected}
                part={part}
                pickPart={pickPart}
                stage={(change) => stage([change], "rig")}
                commit={(change) => (current ? stage([change], "rig") : commit([change]))}
              />
            )}
            {mode === "Pose" && (
              <>
                {!isAuthored && (
                  <span {...stylex.props(styles.copy)}>
                    {selectedClip
                      ? "Copy this source take to edit it."
                      : "Name a new take to start posing."}
                  </span>
                )}
                {local && values && (
                  <>
                    <strong {...stylex.props(styles.title)}>
                      {selectedNode?.label || selected}
                    </strong>
                    <span {...stylex.props(styles.copy)}>
                      {parent ? "Parent · " + parent : "Scene root"} · {childIds.length}{" "}
                      {childIds.length === 1 ? "child" : "children"}
                    </span>
                    <div {...stylex.props(styles.strip)}>
                      <Choice<Tool>
                        label="Pose tool"
                        value={tool}
                        options={[
                          { value: "translation", title: "Move" },
                          { value: "rotation", title: "Rotate" },
                          { value: "scale", title: "Scale" },
                          ...(local.weights
                            ? [{ value: "weights" as const, title: "Morph weights" }]
                            : []),
                          { value: "reach", title: "Two-bone reach" },
                          { value: "aim", title: "Aim" },
                        ]}
                        change={(v) => {
                          setGoal(null);
                          setTool(v);
                        }}
                      />
                      {!isControl && (
                        <Choice<"local" | "world">
                          label="Space"
                          value={space}
                          options={spaceOptions}
                          change={setSpace}
                        />
                      )}
                    </div>
                    {aim ? (
                      <>
                        <span {...stylex.props(styles.heading)}>Target · model meters</span>
                        <Numbers
                          label="Target"
                          values={aim}
                          disabled={!editable}
                          change={(v) => solve(v as MotionVector, true)}
                        />
                        <span {...stylex.props(styles.heading)}>
                          {tool === "reach" ? "Bend direction" : "Up direction"}
                        </span>
                        <Numbers
                          label="Direction"
                          values={hint}
                          disabled={!editable}
                          change={(v) => {
                            setHint(v as MotionVector);
                            solve(aim, true, v as MotionVector);
                          }}
                        />
                        {tool === "aim" && (
                          <>
                            <span>Local forward</span>
                            <Numbers
                              label="Forward"
                              values={forward}
                              disabled={!editable}
                              change={(v) => {
                                setForward(v as MotionVector);
                                solve(aim, true, hint, v as MotionVector);
                              }}
                            />
                          </>
                        )}
                        <Scalar
                          label="Weight"
                          value={weight}
                          max={1}
                          change={(v) => {
                            setWeight(v);
                            solve(aim, true, hint, forward, v);
                          }}
                        />
                        {result && (
                          <span {...stylex.props(styles.copy)}>
                            Achieved {formatPoint(modelPoint(result.transform))} · error{" "}
                            {result.residual.toPrecision(4)} {tool === "reach" ? "m" : "rad"}
                            {result.fallback ? " · fallback" : ""}
                          </span>
                        )}
                      </>
                    ) : (
                      <>
                        {space === "world" && !modelPose && (
                          <span {...stylex.props(styles.error)}>
                            Cannot decompose {parent ?? selected}. Use local axes.
                          </span>
                        )}
                        <span {...stylex.props(styles.heading)}>
                          {property === "rotation" ? "Quaternion · XYZW" : property}
                        </span>
                        <Numbers
                          label={property}
                          values={
                            property === "weights"
                              ? (local.weights ?? [])
                              : property === "rotation"
                                ? [values.qx, values.qy, values.qz, values.qw]
                                : property === "translation"
                                  ? [values.x, values.y, values.z]
                                  : [values.scaleX, values.scaleY, values.scaleZ]
                          }
                          disabled={!editable || resting || (space === "world" && !modelPose)}
                          change={(v) =>
                            stage(
                              [
                                {
                                  kind: "setKey",
                                  clip: id,
                                  target: selected,
                                  path: property,
                                  time,
                                  value: v,
                                  space:
                                    space === "world" && property !== "weights" ? "model" : "local",
                                },
                              ],
                              "pose",
                              true,
                            )
                          }
                        />
                        {property === "rotation" && angles && (
                          <>
                            <span {...stylex.props(styles.heading)}>Local degrees</span>
                            <Numbers
                              label="Degrees"
                              values={[angles.x, angles.y, angles.z].map(
                                (v) => (v * 180) / Math.PI,
                              )}
                              step={1}
                              disabled={!editable || resting}
                              change={(v) =>
                                stage(
                                  [
                                    keyChange(
                                      selected,
                                      "rotation",
                                      new Quaternion()
                                        .setFromEuler(
                                          new Euler(...v.map((n) => (n * Math.PI) / 180)),
                                        )
                                        .toArray(),
                                    ),
                                  ],
                                  "pose",
                                  true,
                                )
                              }
                            />
                          </>
                        )}
                      </>
                    )}
                    <div {...stylex.props(styles.strip)}>
                      <Button disabled={!editable || !!current} onClick={() => keyPose()}>
                        Key
                      </Button>
                      <Button disabled={!editable || !!current} onClick={() => keyPose(true)}>
                        Key all
                      </Button>
                      <Button disabled={!editable} pressed={auto} onClick={() => setAuto(!auto)}>
                        Auto Key
                      </Button>
                      <Button
                        disabled={!editable}
                        onClick={() =>
                          stage(
                            [
                              {
                                kind: "resetPose",
                                clip: id,
                                time,
                                targets: selection,
                                paths: [property],
                              },
                            ],
                            "pose",
                            true,
                          )
                        }
                      >
                        Reset
                      </Button>
                    </div>
                    <div {...stylex.props(styles.strip)}>
                      <Button onClick={() => setCopied(copyPose(pose, selection))}>
                        Copy pose
                      </Button>
                      <Button
                        disabled={!editable || !copied || copied.length !== selection.length}
                        onClick={() =>
                          copied && stage(pastePose(copied, selection, id, time), "pose", true)
                        }
                      >
                        Paste
                      </Button>
                    </div>
                    <Choice
                      label="Mirror partner"
                      value={pair}
                      options={[
                        { value: "", title: "Mirror partner…" },
                        ...ids.filter((t) => t !== selected),
                      ]}
                      change={setPair}
                    />
                    <Button
                      disabled={!editable || !pair}
                      onClick={() =>
                        stage(
                          [
                            {
                              kind: "mirrorPose",
                              clip: id,
                              time,
                              targets: [selected, pair],
                              pairs: { [selected]: pair, [pair]: selected },
                              axis: "x",
                            },
                          ],
                          "pose",
                          true,
                        )
                      }
                    >
                      Mirror pair across X
                    </Button>
                  </>
                )}
              </>
            )}
            {mode === "Review" && (
              <>
                {isAuthored && !transfer && (
                  <details>
                    <summary>Remove take</summary>
                    <Button onClick={() => commit([{ kind: "deleteClip", clip: id }])}>
                      Delete {selectedClip.name}
                    </Button>
                  </details>
                )}
                {selectedClip && !transfer && bake.inspector}
                <strong>Loop & contact</strong>
                <Choice
                  label="Review point"
                  value={sampleTarget}
                  options={[{ value: "", title: selected }, ...Object.keys(doc.sockets)]}
                  change={setSocket}
                />
                <Button pressed={view.path} onClick={() => setView({ ...view, path: !view.path })}>
                  Sample In → Out
                </Button>
                {path &&
                  ("error" in path ? (
                    <span {...stylex.props(styles.error)}>{path.error}</span>
                  ) : (
                    <>
                      <span {...stylex.props(styles.copy)}>
                        {path.path.length} samples · 30 Hz + keys
                        <br />
                        Start {formatPoint(path.path[0]!)} m<br />
                        End {formatPoint(path.path.at(-1)!)} m<br />
                        Joint turn {path.rotation.toFixed(2)}°
                      </span>
                      <Button onClick={() => setClock({ time: path.peakTime, playing: false })}>
                        Drift {path.drift.toFixed(4)} m at {path.peakTime.toFixed(3)} s
                      </Button>
                    </>
                  ))}
                <CopyTake
                  source={source}
                  scene={scene}
                  preview={(value) => {
                    setTransfer(value);
                    setTransport((last) => ({ ...last, time: 0, playing: false }));
                  }}
                  report={report}
                  apply={commit}
                />
                {selectedClip && !transfer && (
                  <Delivery
                    takeId={takeId}
                    key={revision + takeId}
                    source={source}
                    clip={clip}
                    report={report}
                  />
                )}
              </>
            )}
            {mode === "Game" && (
              <>
                <strong>Socket attachment</strong>
                <Choice
                  label="Socket"
                  value={sampleTarget}
                  options={[{ value: "", title: "New socket" }, ...Object.keys(doc.sockets)]}
                  change={setSocket}
                />
                {activeSocket ? (
                  <>
                    <span>Attached to {activeSocket.target}</span>
                    <Choice
                      label="Preview attachment"
                      value={equipment}
                      options={[
                        { value: "", title: "Preview attachment…" },
                        ...[...assetNames(editor)].filter(
                          (path) => path !== doc.model && /\.(voxel|glb)$/i.test(path),
                        ),
                      ]}
                      change={setEquipment}
                    />
                    <span {...stylex.props(styles.heading)}>Offset · local meters</span>
                    <Numbers
                      label="Socket offset"
                      values={activeSocket.translation}
                      change={(v) =>
                        commit([
                          {
                            kind: "setSocket",
                            socket: sampleTarget,
                            ...activeSocket,
                            translation: v as MotionVector,
                          },
                        ])
                      }
                    />
                    <span {...stylex.props(styles.heading)}>Rotation · XYZW</span>
                    <Numbers
                      label="Socket rotation"
                      values={activeSocket.rotation ?? [0, 0, 0, 1]}
                      change={(v) =>
                        commit([
                          {
                            kind: "setSocket",
                            socket: sampleTarget,
                            ...activeSocket,
                            rotation: v as [number, number, number, number],
                          },
                        ])
                      }
                    />
                    <Button
                      onClick={() => commit([{ kind: "deleteSocket", socket: sampleTarget }])}
                    >
                      Remove socket
                    </Button>
                  </>
                ) : (
                  <>
                    <TextInput
                      label="Socket name"
                      placeholder="Socket name"
                      value={socketName}
                      onChange={setSocketName}
                    />
                    <Button
                      disabled={!socketName || !selected}
                      onClick={() => {
                        commit([
                          {
                            kind: "setSocket",
                            socket: socketName,
                            target: selected,
                            translation: [0, 0, 0],
                          },
                        ]);
                        setSocket(socketName);
                      }}
                    >
                      Attach to {selected}
                    </Button>
                  </>
                )}
                {selectedClip && (
                  <GameFields
                    key={takeId + scene}
                    rest={rest}
                    report={report}
                    doc={doc}
                    clip={selectedClip}
                    time={time}
                    target={selected}
                    send={send}
                    layer={layer}
                    setLayer={setLayer}
                    setClock={setClock}
                    supplied={supplied.map(([, value]) => value)}
                  />
                )}
              </>
            )}
          </div>
        </aside>
      </div>
      <div style={{ display: "grid", minHeight: 0, minWidth: 0 }} onKeyDown={shortcut}>
        <MotionTracks
          document={accepted}
          key={takeId + scene}
          clip={clip}
          id={id}
          active={layer ? null : selected + ":" + property}
          clock={clock}
          editable={editable && !current}
          markers={bake.active ? [...bake.markers, ...markers] : markers}
          onPeak={bake.selectPeak}
          setClock={setClock}
          activate={(id, path) => {
            pick(id);
            setTool(path);
          }}
          onKey={keyTrack}
          preview={setDrag}
          apply={commit}
          report={report}
        />
      </div>
    </>
  );
}
