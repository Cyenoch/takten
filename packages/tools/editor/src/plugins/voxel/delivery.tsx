import * as stylex from "@stylexjs/stylex";
import {
  voxelColor,
  voxelPaletteSchema,
  type VoxelChange,
  type VoxelDocument,
  type VoxelProfile,
} from "@takten/voxel";
import { Schema as S } from "effect";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Constraints } from "./constraints";
import { useEditor } from "../../client/api";
import { modelFailure, voxelRequest } from "./request";
import { Button, CheckboxRow, FieldLabel, FieldRow, Select, TextInput } from "../../ui";
import { color, radius } from "../../ui/tokens.stylex";
import { NumberControl, Options, styles, words } from "./controls";

const pictures = S.Array(S.Struct({ mimeType: S.Literal("image/png"), data: S.String }));
const common = { revision: S.String, candidateHash: S.String, images: pictures };
const decode = S.decodeUnknownSync(
  S.Union([
    S.Struct({ ...common, status: S.Literal("source-only"), deliveryFailure: modelFailure }),
    S.Struct({
      ...common,
      status: S.Literal("ready"),
      cost: S.Struct({
        triangles: S.Number,
        exactTriangles: S.Number,
        geometryBytes: S.Number,
        textureBytes: S.Number,
        glbBytes: S.Number,
      }),
      deliveryDiff: S.Struct({
        minIou: S.Number,
        maxDepthDelta: S.Number,
        volumeChange: S.Number,
        changedSurfaceColors: S.Number,
      }),
    }),
  ]),
);
const receipt = S.decodeUnknownSync(S.Struct({ path: S.String, digest: S.String }));
const inspectPalette = S.decodeUnknownSync(
  S.Struct({
    revision: S.String,
    images: S.optionalKey(pictures),
    command: S.Struct({
      input: S.Struct({
        changes: S.Array(S.Struct({ kind: S.Literal("palette"), value: voxelPaletteSchema })),
        expectedDependencies: S.Record(S.String, S.String),
      }),
    }),
    palette: S.Struct({
      capacity: S.Int,
      collisions: S.Array(S.String),
      locked: S.Array(S.String),
      originalCount: S.optionalKey(S.Int),
      changedPixels: S.optionalKey(S.Int),
    }),
  }),
);
export type Result = ReturnType<typeof decode>;
type Job =
  | { state: "pending" | "failed"; last?: Result | undefined; reason?: string }
  | { state: "ready"; result: Result };
const imageStyles = stylex.create({
  review: {
    position: "absolute",
    inset: 0,
    display: "grid",
    placeItems: "safe center",
    overflow: "auto",
    backgroundColor: color.canvas,
    borderRadius: radius.control,
  },
  preview: { display: "block", imageRendering: "pixelated", maxWidth: "none" },
  small: { maxWidth: "100%" },
});
const views = ["iso", "front", "back", "left", "side", "top", "bottom"] as const;
const formats = ["glb", "png", "palette-json", "palette-png"] as const;

function occupiedPixels(image: HTMLImageElement) {
  const surface = document.createElement("canvas");
  const w = (surface.width = image.naturalWidth),
    h = (surface.height = image.naturalHeight);
  const context = surface.getContext("2d")!;
  context.drawImage(image, 0, 0);
  const { data } = context.getImageData(0, 0, w, h);
  let left = w,
    right = -1,
    top = h,
    bottom = -1;
  for (let i = 0; i < w * h; i++) {
    if (!data[i * 4 + 3]) continue;
    const x = i % w,
      y = Math.floor(i / w);
    left = Math.min(left, x);
    right = Math.max(right, x);
    top = Math.min(top, y);
    bottom = Math.max(bottom, y);
  }
  return right < 0 ? "0 × 0" : right - left + 1 + " × " + (bottom - top + 1);
}

export function Delivery({
  file,
  doc,
  revision,
  stage,
  preview,
  previous,
}: {
  previous: RefObject<Result | undefined>;
  file: string;
  doc: VoxelDocument;
  revision: string;
  stage: HTMLElement | null;
  preview(...changes: VoxelChange[]): void;
}) {
  const editor = useEditor();
  const [pixels, setPixels] = useState("");
  const [view, setView] = useState<(typeof views)[number]>("iso");
  const [pass, setPass] = useState<"albedo" | "shaded" | "silhouette" | "part" | "depth">("shaded");
  const [format, setFormat] = useState<(typeof formats)[number]>("glb");
  const [size, setSize] = useState(256);
  const [mode, setMode] = useState<"exact" | "delivery" | "diff">("delivery");
  const [profile, setProfile] = useState<VoxelProfile>(doc.delivery);
  const [job, setJob] = useState<Job>(() => ({ state: "pending", last: previous.current }));
  const [artifact, setArtifact] = useState("");
  const [name, setName] = useState(
    file
      .split("/")
      .at(-1)!
      .replace(/\.voxel$/, "")
      .replace(/[^A-Za-z0-9_-]/g, "-")
      .slice(0, 64),
  );
  const exporting = useRef<AbortController | null>(null);
  const args = useMemo(
    () => ({
      file,
      expectedRevision: revision,
      width: size,
      height: size,
      profile,
      pass,
    }),
    [file, revision, size, profile, pass],
  );
  useLayoutEffect(() => {
    const abort = new AbortController();
    setArtifact("");
    setPixels("");
    setJob((prior) => ({
      state: "pending",
      last: prior.state === "ready" ? prior.result : prior.last,
    }));
    const request = {
      ...args,
      stage: mode === "exact" ? "source" : "delivery",
      views: [view],
      images: mode === "diff" ? "diff" : "sheet",
    };
    void voxelRequest(editor, "preview", request, abort.signal)
      .then(decode)
      .then((result) => {
        if (result.revision !== revision) throw new Error(words.changed);
        if (abort.signal.aborted) return;
        previous.current = result;
        setJob({ state: "ready", result });
      })
      .catch((error) => {
        if (!abort.signal.aborted)
          setJob((prior) => ({
            state: "failed",
            last: prior.state === "ready" ? prior.result : prior.last,
            reason: error.message,
          }));
      });
    return () => {
      abort.abort();
      exporting.current?.abort();
    };
  }, [args, editor, mode, view, revision, previous]);
  useLayoutEffect(() => {
    setArtifact("");
    return () => exporting.current?.abort();
  }, [name, format]);
  const ready = job.state === "ready" && job.result.status === "ready";
  const paletteExport = format === "palette-json" || format === "palette-png";
  const download = async () => {
    if (!ready && !paletteExport) return;
    const abort = new AbortController();
    exporting.current = abort;
    setArtifact(words.pending);
    try {
      const input = {
        ...args,
        format,
        view,
        name,
        ...(!paletteExport &&
          job.state === "ready" && { expectedCandidateHash: job.result.candidateHash }),
      };
      const saved = receipt(await voxelRequest(editor, "export", input, abort.signal));
      const blob = await editor.service.downloadModel(saved, abort.signal);
      if (abort.signal.aborted) return;
      const link = document.createElement("a");
      link.href = URL.createObjectURL(blob);
      link.download = saved.path.split("/").at(-1)!;
      link.click();
      setTimeout(() => URL.revokeObjectURL(link.href), 0);
      setArtifact(saved.path);
    } catch (error) {
      if (!abort.signal.aborted) setArtifact(String(error));
    }
  };
  const result = job.state === "ready" ? job.result : job.last;
  const image = job.state === "ready" ? job.result.images[0] : undefined;
  const change = (key: "maxGeometryBytes" | "maxTriangles" | "maxTextureBytes", value: number) => {
    const updated = { ...profile };
    if (value) updated[key] = value;
    else delete updated[key];
    setProfile(updated);
  };
  return (
    <>
      {stage &&
        image &&
        createPortal(
          <div {...stylex.props(imageStyles.review)}>
            <img
              alt={words[mode]}
              onLoad={(event) => setPixels(occupiedPixels(event.currentTarget))}
              src={"data:image/png;base64," + image.data}
              {...stylex.props(imageStyles.preview)}
            />
          </div>,
          stage,
        )}
      <div {...stylex.props(styles.row)}>
        {(["exact", "delivery", "diff"] as const).map((item) => (
          <Button key={item} pressed={mode === item} onClick={() => setMode(item)}>
            {words[item]}
          </Button>
        ))}
      </div>
      <div {...stylex.props(styles.pair)}>
        <Options label={words.view} items={views} value={view} onChange={setView} />
        <Options
          label={words.pass}
          value={pass}
          items={["shaded", "albedo", "silhouette", "part", "depth"] as const}
          onChange={setPass}
        />
      </div>
      <NumberControl label={words.targetSize} value={size} min={1} max={1024} onChange={setSize} />
      <div role="status" {...stylex.props(styles.hint)}>
        {job.state === "ready" && job.result.status === "source-only"
          ? words.sourceOnly
          : words[job.state]}
        {job.state !== "ready" && result && " · " + words.stale + " " + result.revision}
      </div>
      {job.state === "ready" && result?.status === "source-only" && (
        <div role="alert" {...stylex.props(styles.error)}>
          {result.deliveryFailure.message}
        </div>
      )}
      {result?.status === "ready" && (
        <div {...stylex.props(styles.hint)}>
          {pixels && mode !== "diff" && (
            <>
              {words.occupiedPixels} · {pixels}
              <br />
            </>
          )}
          {words.triangles} · {result.cost.exactTriangles} → {result.cost.triangles}
          <br />
          {words.geometry} · {result.cost.geometryBytes}
          <br />
          {words.texture} · {result.cost.textureBytes}
          <br />
          GLB · {result.cost.glbBytes} B<br />
          IoU {result.deliveryDiff.minIou.toFixed(3)} · Δ depth {result.deliveryDiff.maxDepthDelta}{" "}
          · Δ volume {(100 * result.deliveryDiff.volumeChange).toFixed(2)}% ·{" "}
          {result.deliveryDiff.changedSurfaceColors} changed colors
        </div>
      )}
      {job.state === "failed" && (
        <div role="alert" {...stylex.props(styles.error)}>
          {job.reason}
        </div>
      )}
      <FieldRow>
        <FieldLabel>{words.profile}</FieldLabel>
        <Options
          label={words.profile}
          value={profile.mode}
          items={["exact", "fit"] as const}
          onChange={(mode) => setProfile({ ...profile, mode })}
        />
      </FieldRow>
      {(
        [
          ["maxTriangles", words.budget],
          ["maxGeometryBytes", words.geometryLimit],
          ["maxTextureBytes", words.textureLimit],
        ] as const
      ).map(([key, label]) => (
        <NumberControl
          key={key}
          label={label}
          min={0}
          max={Number.MAX_SAFE_INTEGER}
          value={profile[key] ?? 0}
          onChange={(n) => change(key, n)}
        />
      ))}
      {profile.mode === "fit" &&
        doc.order.map((id) => {
          const protect = profile.protectParts ?? [];
          return (
            <CheckboxRow
              key={id}
              label={words.protect + " " + id}
              checked={protect.includes(id)}
              onChange={(checked) =>
                setProfile({
                  ...profile,
                  protectParts: checked
                    ? [...protect, id]
                    : protect.filter((value) => value !== id),
                })
              }
            />
          );
        })}
      <Constraints doc={doc} profile={profile} change={setProfile} />
      <Button
        disabled={!ready || JSON.stringify(profile) === JSON.stringify(doc.delivery)}
        onClick={() => preview({ kind: "delivery", delivery: profile })}
      >
        {words.apply} {words.profile}
      </Button>
      <TextInput label={words.exportName} value={name} onChange={setName} />
      <div {...stylex.props(styles.pair)}>
        <Select
          label={words.format}
          value={format}
          items={formats.map((value) => ({ value, title: value.toUpperCase() }))}
          onChange={setFormat}
        />
        <Button
          look="primary"
          disabled={(!ready && !paletteExport) || artifact === words.pending || !name.trim()}
          onClick={() => void download()}
        >
          {words.export}
        </Button>
      </div>
      {artifact && (
        <div role="status" {...stylex.props(styles.hint)}>
          {artifact}
        </div>
      )}
    </>
  );
}

export function ImportColors({
  file,
  doc,
  revision,
  bg,
  accept,
}: {
  file: string;
  doc: VoxelDocument;
  revision: string;
  bg: string;
  accept(changes: readonly VoxelChange[], dependencies: Readonly<Record<string, string>>): void;
}) {
  const editor = useEditor();
  const [path, setPath] = useState("");
  const [extract, setExtract] = useState(false);
  const [flatten, setFlatten] = useState(false);
  const [limit, setLimit] = useState(16);
  const [result, setResult] = useState<ReturnType<typeof inspectPalette>>();
  const [message, setMessage] = useState("");
  const [replace, setReplace] = useState(false);
  const [mapping, setMapping] = useState<Record<string, string>>({});
  const job = useRef<AbortController | null>(null);
  useEffect(() => {
    setResult(undefined);
    setMessage("");
    setMapping({});
    return () => job.current?.abort();
  }, [revision, path, limit, flatten, extract, bg]);
  async function analyze() {
    const abort = new AbortController();
    job.current = abort;
    setMessage(words.pending);
    setResult(undefined);
    const palette = {
      file: path,
      ...(extract && { maxColors: limit }),
      ...(flatten && bg && { background: voxelColor(doc.palette[bg]!) }),
    };
    try {
      const data = inspectPalette(
        await voxelRequest(
          editor,
          "preview",
          { file, expectedRevision: revision, images: "sheet", palette },
          abort.signal,
        ),
      );
      if (abort.signal.aborted) return;
      if (data.revision !== revision) throw new Error(words.changed);
      setResult(data);
      setMessage("");
    } catch (error) {
      if (!abort.signal.aborted) setMessage(String(error));
    }
  }
  const review = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    if (result) review.current?.scrollIntoView({ block: "nearest" });
  }, [result]);
  const proposed = result?.command.input.changes[0];
  const incoming = Object.keys(proposed?.value.palette ?? {});
  const old = Object.keys(doc.palette);
  const image = result?.images?.[0];
  return (
    <>
      <TextInput
        label={words.source}
        placeholder="assets/palette.png"
        value={path}
        onChange={setPath}
      />
      <CheckboxRow label={words.extract} checked={extract} onChange={setExtract} />
      {extract && (
        <NumberControl
          label={words.maxColors}
          min={2}
          max={255}
          value={limit}
          onChange={setLimit}
        />
      )}
      <CheckboxRow label={"Flatten on " + bg} checked={flatten} onChange={setFlatten} />
      <Button disabled={!path || message === words.pending} onClick={() => void analyze()}>
        {words.import}
      </Button>
      {message && (
        <div role="status" {...stylex.props(styles.hint)}>
          {message}
        </div>
      )}
      {result && proposed && (
        <>
          {image && (
            <img
              {...stylex.props(imageStyles.small)}
              alt={words.review}
              src={"data:image/png;base64," + image.data}
            />
          )}
          <div {...stylex.props(styles.hint)}>
            {result.palette.originalCount ?? incoming.length} → {incoming.length} ·{" "}
            {result.palette.capacity} free · {result.palette.changedPixels ?? 0} pixels changed
            <br />
            {result.palette.collisions.length > 0 &&
              "Conflicts · " + result.palette.collisions.join(", ")}
            {result.palette.locked.length > 0 && " Locked · " + result.palette.locked.join(", ")}
          </div>
          <div {...stylex.props(styles.row)}>
            {incoming.map((id) => (
              <span
                key={id}
                title={id}
                {...stylex.props(styles.swatch(voxelColor(proposed.value.palette[id]!)))}
              />
            ))}
          </div>
          <CheckboxRow label={words.replace} checked={replace} onChange={setReplace} />
          {replace &&
            old.map((id) => (
              <FieldRow key={id}>
                <FieldLabel>{id}</FieldLabel>
                <Select
                  label={id}
                  value={mapping[id] ?? ""}
                  items={[
                    { value: "", title: words.choose },
                    ...incoming.map((value) => ({ value, title: value })),
                  ]}
                  onChange={(value) => setMapping({ ...mapping, [id]: value })}
                />
              </FieldRow>
            ))}
          <Button
            ref={review}
            disabled={
              replace
                ? old.some((id) => !mapping[id])
                : !!result.palette.collisions.length || incoming.length > result.palette.capacity
            }
            onClick={() =>
              accept(
                [{ ...proposed, ...(replace && { mapping }) }],
                result.command.input.expectedDependencies,
              )
            }
          >
            {words.review}
          </Button>
        </>
      )}
    </>
  );
}
