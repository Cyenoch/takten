import {
  copyMotionClip,
  motionSampleTimes,
  sampleMotion,
  type MotionChange,
  type MotionClip,
  type MotionDocument,
  type MotionPose,
  type MotionVector,
} from "@takten/animation/motion";
import type { VoxelDocument } from "@takten/voxel";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useMemo, useRef, useState } from "react";
import { assetNames, useEditor } from "../../client/api";
import { Button, TextInput } from "../../ui";
import { newTakeId, takeNameInUse } from "./motionCommands";
import { inspect, type Source } from "./motionSource";
import { gameTracks, type LayerPreview } from "./motionLayers";
import { modelPoint } from "./motionScene";
import { Choice, styles } from "./motionUi";

export const formatPoint = (v: MotionVector) => v.map((n) => Number(n.toFixed(4))).join(", ");

export function samplePath(
  doc: MotionDocument,
  clip: MotionClip,
  voxel: VoxelDocument | undefined,
  selected: string,
  socket: string,
  from: number,
  to: number,
  layer: LayerPreview | null,
) {
  try {
    const times = motionSampleTimes(clip, [], 30, from, to);
    const path: MotionVector[] = [];
    let drift = 0,
      peakTime = from;
    const source = { ...doc, clips: { current: clip } };
    let start: MotionPose | undefined, end: MotionPose | undefined;
    for (const time of times) {
      const pose = sampleMotion(source, "current", time, voxel);
      if (layer) gameTracks(pose, layer, time);
      start ??= pose;
      end = pose;
      const target = socket ? pose.sockets[socket] : pose.world[selected];
      if (!target) throw new Error("Choose a joint or socket");
      const p = modelPoint(target);
      path.push(p);
      const delta = Math.hypot(...p.map((v, i) => v - path[0]![i]!));
      if (delta > drift) {
        drift = delta;
        peakTime = time;
      }
    }
    const a = start!.local[selected]!,
      b = end!.local[selected]!;
    const rotation =
      (2 *
        Math.acos(
          Math.min(1, Math.abs(a.rotation.reduce((s, v, i) => s + v * b.rotation[i]!, 0))),
        ) *
        180) /
      Math.PI;
    return { path, drift, peakTime, rotation };
  } catch (error) {
    return { error: String(error), path: [] };
  }
}

export function CopyTake({
  source,
  scene,
  preview,
  apply,
  report,
}: {
  source: Source;
  scene: string;
  preview(clip: MotionClip | null): void;
  apply(changes: MotionChange[], dependencies: Source["dependencies"]): void;
  report(message: string): void;
}) {
  const editor = useEditor();
  const models = [...assetNames(editor)].filter(
    (file) => /\.glb$/i.test(file) && file !== source.doc.model,
  );
  const [model, setModel] = useState("");
  const [other, setOther] = useState<Source | null>(null);
  const [index, setIndex] = useState(0);
  const [name, setName] = useState("");
  const [excluded, setExcluded] = useState<string[]>([]);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const [joint, setJoint] = useState("");
  const [destination, setDestination] = useState("");
  const [problem, setProblem] = useState("");
  useEffect(() => {
    if (!model) return;
    const abort = new AbortController();
    setOther(null);
    setProblem("");
    void inspect(editor, model, abort.signal, source.revision).then(
      (value) => {
        if (abort.signal.aborted) return;
        if (value.conflict) setProblem(value.conflict);
        else setOther(value);
      },
      (error) => {
        if (!abort.signal.aborted) setProblem(String(error));
      },
    );
    return () => abort.abort();
  }, [editor, model, source.revision]);
  const actions = other
    ? [...Object.values(other.imported!.clips), ...Object.values(other.doc.clips)]
    : [];
  const action = actions[index];
  const targets = [...new Set(action?.tracks.map((t) => t.target))];
  const destinationRig = source.doc.rig;
  const take = useMemo(() => {
    if (
      !other ||
      !action ||
      destinationRig.kind !== "imported" ||
      other.doc.rig.kind !== "imported"
    )
      return null;
    try {
      const options = {
        name: name || action.name,
        scene,
        mapping,
        targets: [...new Set(action.tracks.map((t) => t.target))].filter(
          (id) => !excluded.includes(id),
        ),
      };
      if (takeNameInUse(source.doc, options.name)) {
        throw new Error("Take name already in use · " + options.name);
      }
      const result = copyMotionClip(action, other.doc.rig, destinationRig, options);
      const change: MotionChange = {
        kind: "copyAction",
        source: other.doc.rig,
        take: action,
        ...options,
        clip: newTakeId(source.doc, options.name),
        omit: result.omitted,
      };
      return { ...result, change };
    } catch (error) {
      return { error: String(error) };
    }
  }, [action, other, destinationRig, source.doc, scene, name, mapping, excluded]);
  const [review, setReview] = useState<typeof take>(null);
  if (destinationRig.kind !== "imported") return null;
  function reset() {
    setReview(null);
    preview(null);
  }
  return (
    <>
      <strong>Reuse a take</strong>
      <Choice
        label="Source model"
        value={model}
        options={[{ value: "", title: "Choose another GLB" }, ...models]}
        change={(v) => {
          reset();
          setModel(v);
          setMapping({});
          setIndex(0);
          setExcluded([]);
        }}
      />
      {problem && <span {...stylex.props(styles.error)}>{problem}</span>}
      {other && (
        <>
          <Choice
            label="Source action"
            value={String(index)}
            options={actions.map((clip, i) => ({ value: String(i), title: clip.name }))}
            change={(v) => {
              reset();
              setIndex(Number(v));
              setExcluded([]);
            }}
          />
          <TextInput
            label="Destination take"
            placeholder={action?.name ?? "No source actions"}
            value={name}
            onChange={(v) => {
              reset();
              setName(v);
            }}
          />
          <Choice
            label="Source joint"
            options={[
              { value: "", title: "Choose a source node" },
              ...Object.keys(other.doc.rig.kind === "imported" ? other.doc.rig.targets : {}),
            ]}
            value={joint}
            change={setJoint}
          />
          <Choice
            label="Destination joint"
            options={[{ value: "", title: "Map to…" }, ...Object.keys(destinationRig.targets)]}
            value={destination}
            change={setDestination}
          />
          <div {...stylex.props(styles.strip)}>
            <Button
              disabled={!joint || !destination}
              onClick={() => {
                reset();
                setMapping({ ...mapping, [joint]: destination });
              }}
            >
              Map
            </Button>
            <Button
              disabled={!targets.includes(joint)}
              onClick={() => {
                reset();
                setExcluded(
                  excluded.includes(joint)
                    ? excluded.filter((t) => t !== joint)
                    : [...excluded, joint],
                );
              }}
            >
              {excluded.includes(joint) ? "Include" : "Omit"}
            </Button>
          </div>
          {take &&
            ("error" in take ? (
              <span {...stylex.props(styles.error)}>{take.error}</span>
            ) : (
              <>
                <details>
                  <summary>{Object.keys(take.mapping).length} compatible nodes</summary>
                  {Object.entries(take.mapping).map(([a, b]) => (
                    <div key={a} {...stylex.props(styles.copy)}>
                      {a} → {b}
                    </div>
                  ))}
                </details>
                <span {...stylex.props(styles.copy)}>
                  Omitted: {take.omitted.join(", ") || "none"}
                </span>
                <div {...stylex.props(styles.strip)}>
                  <Button
                    onClick={() => {
                      report("");
                      setReview(take);
                      preview(take.clip);
                    }}
                  >
                    Preview
                  </Button>
                  <Button
                    disabled={review !== take}
                    onClick={() => {
                      reset();
                      apply([take.change], other.dependencies);
                    }}
                  >
                    Accept copy
                  </Button>
                </div>
              </>
            ))}
        </>
      )}
    </>
  );
}

export function Delivery({
  source,
  clip,
  takeId,
  report,
}: {
  source: Source;
  clip: MotionClip;
  takeId: string;
  report(message: string): void;
}) {
  const editor = useEditor();
  const [job, setJob] = useState<
    | { kind: "idle" | "pending" }
    | { kind: "ready"; hash: string; summary: string; images: { data: string; mimeType: string }[] }
  >({ kind: "idle" });
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  async function request() {
    abort.current = new AbortController();
    const { signal } = abort.current;
    const query = { source: "session", model: source.doc.model, expectedRevision: source.revision };
    const ready = job.kind === "ready" ? job : null;
    setJob({ kind: "pending" });
    try {
      if (!ready) {
        const result = (await editor.service.post(
          "/api/models/motion/preview",
          {
            ...query,
            clip: takeId,
            times: [0, clip.duration / 2, clip.duration],
            images: "strip",
            width: 192,
            height: 192,
          },
          signal,
        )) as {
          candidateHash: string;
          cost: { glbBytes: number; channels: number; keys: number };
          engineOnly: { sockets: string[]; dependencies: string[] };
          images?: { data: string; mimeType: string }[];
        };
        const { glbBytes, channels, keys } = result.cost;
        const { sockets, dependencies } = result.engineOnly;
        const summary = [
          (glbBytes / 1024).toFixed(1) + " KiB",
          channels + " channels",
          keys + " keys",
          ...(sockets.length || dependencies.length
            ? ["Game only · " + [...sockets, ...dependencies].join(", ")]
            : []),
        ].join(" · ");
        if (!signal.aborted)
          setJob({
            kind: "ready",
            summary,
            hash: result.candidateHash,
            images: result.images ?? [],
          });
        return;
      }
      const name = source.doc.model
        .split("/")
        .at(-1)!
        .replace(/\.[^.]+$/, "")
        .replace(/[^a-zA-Z0-9_-]/g, "_");
      const receipt = (await editor.service.post(
        "/api/models/motion/export",
        {
          ...query,
          name: ("motion-" + name).slice(0, 64),
          format: "glb",
          expectedCandidateHash: ready.hash,
        },
        signal,
      )) as { path: string; digest: string };
      const blob = await editor.service.downloadModel(receipt, signal);
      if (signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = name + ".glb";
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 0);
      setJob(ready);
    } catch (error) {
      if (!signal.aborted) {
        setJob({ kind: "idle" });
        report(String(error));
      }
    }
  }
  return (
    <>
      <strong>Delivery</strong>
      {job.kind === "ready" && <span {...stylex.props(styles.copy)}>{job.summary}</span>}
      {job.kind === "ready" &&
        job.images.map((image, index) => (
          <img
            key={index}
            alt="Start, midpoint and end poses"
            style={{ width: "100%" }}
            src={"data:" + image.mimeType + ";base64," + image.data}
          />
        ))}
      <Button disabled={job.kind === "pending"} onClick={() => void request()}>
        {job.kind === "ready" ? "Export GLB" : job.kind === "pending" ? "Preparing…" : "Review GLB"}
      </Button>
    </>
  );
}
