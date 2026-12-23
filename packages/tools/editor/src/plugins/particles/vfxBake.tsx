import * as stylex from "@stylexjs/stylex";
import type { VfxDoc } from "@takten/animation/vfx";
import { useEffect, useState } from "react";

import { useSession, useStore, type EditorService } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, Dialog, Select } from "../../ui";
import { color, space } from "../../ui/tokens.stylex";
import type { VfxBakeRequest, VfxBakeResult } from "../../vfxBake";
import { defaultFraming, orthographicCamera } from "../../vfxFraming";
import { FramingFields } from "./vfxTrace";
import { NumberEdit } from "./vfxInspector";
import { previewDuration, type Transport } from "./vfxPreview";

const styles = stylex.create({
  body: {
    display: "grid",
    gridTemplateColumns: "minmax(0,1fr)",
    padding: space.xl,
    gap: space.l,
    maxHeight: "calc(70vh - 44px)",
    overflowY: "auto",
    overflowWrap: "anywhere",
  },
  row: { display: "flex", alignItems: "center", flexWrap: "wrap", gap: space.m },
  actions: { justifyContent: "space-between" },
  image: { maxWidth: "100%", height: "auto", justifySelf: "center" },
  path: { userSelect: "text", color: color.muted },
  error: { color: color.error },
});

interface Props {
  editor: EditorService;
  file: string;
  layer?: string;
  doc: VfxDoc;
  clock: Transport;
}
type Review = Extract<VfxBakeResult, { status: "review" }>;
type State =
  | { kind: "input" }
  | { kind: "loading" }
  | { kind: "review"; review: Review; request: VfxBakeRequest; error?: string }
  | { kind: "done"; generation: string }
  | { kind: "error"; message: string };

function BakeForm({
  editor,
  file,
  layer,
  doc,
  clock,
  close,
}: Props & { layer: string; close(): void }) {
  const [state, setState] = useState<State>({ kind: "input" });
  const [controller] = useState(() => new AbortController());
  useEffect(() => () => controller.abort(), [controller]);
  const [fps, setFps] = useState(24);
  const [size, setSize] = useState(192);
  const end = previewDuration(doc);
  const [start, setStart] = useState(0);
  const [duration, setDuration] = useState(doc.lifetime ? 1 : end);
  const [target, setTarget] = useState(clock.state.target);
  const [framing, setFraming] = useState(clock.state.orthographic ?? defaultFraming);
  const { signal } = controller;
  async function submit() {
    setState({ kind: "loading" });
    try {
      const { seed, quality, trace, time } = clock.state;
      const request =
        state.kind === "review"
          ? state.request
          : {
              file,
              layers: [layer],
              seed,
              quality,
              trace,
              ...(doc.space === "spatial" && { camera: orthographicCamera(framing) }),
              fps,
              width: size,
              height: size,
              target,
              start,
              duration,
              ...(time >= start && time < start + duration && { compareAt: time }),
              expectedRevision: (await editor.connection.request({ type: "list" })).revision,
            };
      signal.throwIfAborted();
      const response = await editor.service.requestJson<VfxBakeResult>(
        "POST",
        "/api/content/vfx-bake",
        request,
        signal,
      );
      if (signal.aborted) return;
      if (!response.ok || !response.data) throw new Error(response.text);
      const result = response.data;
      if (result.status === "published") setState({ kind: "done", generation: result.generation });
      else
        setState({
          kind: "review",
          review: result,
          request: {
            ...request,
            accept: {
              candidateHash: result.candidateHash,
              expectedRevision: result.revision,
              idempotencyKey: crypto.randomUUID(),
            },
          },
        });
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error ? error.message : String(error);
      setState(state.kind === "review" ? { ...state, error: message } : { kind: "error", message });
    }
  }
  return (
    <Dialog
      open
      titled
      label={words.bake + " · " + layer}
      onClose={close}
      closeLabel={words.closeBake}
    >
      <div {...stylex.props(styles.body)}>
        {state.kind === "loading" && <div role="status">{words.loading}</div>}
        {state.kind === "done" && (
          <div role="status">
            {words.bakeDone} · {state.generation}
          </div>
        )}
        {(state.kind === "input" || state.kind === "error") && (
          <>
            <div {...stylex.props(styles.row)}>
              <Select
                label={words.profileTarget}
                value={target}
                items={[
                  { value: "webgl2", title: "WebGL2" },
                  { value: "webgpu", title: "WebGPU" },
                ]}
                onChange={setTarget}
              />
              <Select
                label={words.bakeFps}
                value={fps}
                items={[12, 24, 30, 60].map((value) => ({ value, title: value + " fps" }))}
                onChange={setFps}
              />
              <Select
                label={words.bakeSize}
                value={size}
                items={[96, 128, 192, 256, 512].map((value) => ({
                  value,
                  title: value + " × " + value,
                }))}
                onChange={setSize}
              />
            </div>
            {doc.space === "spatial" && <FramingFields value={framing} onChange={setFraming} />}
            <NumberEdit
              label={words.start}
              value={start}
              min={0}
              max={Math.max(0, end - 1 / fps)}
              unit="s"
              onChange={(value) => {
                setStart(value);
                setDuration(Math.min(duration, end - value));
              }}
            />
            <NumberEdit
              label={words.duration}
              value={duration}
              min={Math.min(1 / fps, end - start)}
              max={end - start}
              unit="s"
              onChange={setDuration}
            />
            <Button onClick={() => void submit()}>{words.compareBake}</Button>
            {state.kind === "error" && (
              <div role="alert" {...stylex.props(styles.error)}>
                {state.message}
              </div>
            )}
          </>
        )}
        {state.kind === "review" && (
          <>
            <div {...stylex.props(styles.row, styles.actions)}>
              <div>
                {words.bakeLayout} · {state.review.comparison.time.toFixed(3)} s
              </div>
              <Button onClick={() => void submit()}>{words.bakeWrite}</Button>
            </div>
            {state.error && (
              <div role="alert" {...stylex.props(styles.error)}>
                {state.error}
              </div>
            )}
            <img
              {...stylex.props(styles.image)}
              alt={words.compareBake}
              src={"data:image/png;base64," + state.review.comparison.png}
            />
            <div>
              {state.review.times.length} {words.bakeFrames} · {fps} fps · {words.bakePages} ×{" "}
              {state.review.pageCount} · {(state.review.bytes / 1024).toFixed(1)} KiB
            </div>
            <div {...stylex.props(styles.row, styles.actions)}>
              <span>
                {words.bakeDelta} ·{" "}
                {Math.max(
                  state.review.comparison.maxLightDelta,
                  state.review.comparison.maxDarkDelta,
                )}
                /255
              </span>
              <span>
                {start}–{start + duration} s · {target === "webgpu" ? "WebGPU" : "WebGL2"}
              </span>
            </div>
            {state.review.fallbacks[layer] && <div>{state.review.fallbacks[layer]}</div>}
            {state.review.costs
              .filter((cost) => cost.reason || cost.workPerTick !== undefined)
              .map((cost) => (
                <div key={cost.id}>
                  {cost.reason && (
                    <div>
                      {words.admitted} {cost.admitted} / {cost.requested} · {cost.reason}
                    </div>
                  )}
                  {cost.workPerTick !== undefined && (
                    <div>
                      {words.estimate} {cost.workPerTick} / {state.review.limits.workPerTick}
                    </div>
                  )}
                </div>
              ))}
            {state.review.outputs
              .filter((item) => item.reason)
              .map((item, index) => (
                <div key={index}>
                  {item.kind} {item.admitted} / {item.requested} · {item.reason}
                </div>
              ))}
            {(state.review.liveInputs.length > 0 || state.review.liveLayers.length > 0) && (
              <div>
                {words.bakeLive} ·{" "}
                {[...state.review.liveInputs, ...state.review.liveLayers].join(", ")}
              </div>
            )}
            {state.review.consumers.length > 0 && (
              <div>
                {words.consumers} · {state.review.consumers.join(", ")}
              </div>
            )}
            <details {...stylex.props(styles.path)}>
              <summary>{words.bakeDestination}</summary>
              <div>{state.review.generation}</div>
              <div>{state.review.manifest}</div>
            </details>
          </>
        )}
      </div>
    </Dialog>
  );
}

export function VfxBake(props: Props) {
  const { clock, file, editor } = props;
  const solo = useStore(clock, (state) => state.solo);
  const subject = editor.project.vfxSubjects?.[editor.assetPathOf(file) ?? file];
  const layer = solo ?? props.layer ?? subject?.bakeable?.[0];
  const revision = useSession((state) => state.status.revision);
  const quality = useStore(clock, (state) => state.quality);
  const seed = useStore(clock, (state) => state.seed);
  const target = useStore(clock, (state) => state.target);
  const trace = useStore(clock, (state) => state.trace);
  return (
    <BakeAction
      key={JSON.stringify([file, layer, revision, quality, seed, target, trace])}
      {...props}
      {...(layer && { layer })}
    />
  );
}

function BakeAction(props: Props) {
  const { layer, clock } = props;
  const [opened, setOpened] = useState(false);
  return (
    <>
      <Button
        look="quiet"
        disabled={!layer}
        onClick={() => {
          clock.set({ playing: false });
          setOpened(true);
        }}
      >
        {words.bake}
      </Button>
      {opened && layer && <BakeForm {...props} layer={layer} close={() => setOpened(false)} />}
    </>
  );
}
