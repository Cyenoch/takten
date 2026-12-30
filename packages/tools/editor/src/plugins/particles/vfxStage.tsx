import * as stylex from "@stylexjs/stylex";
import { readVfx, VFX_TIERS, type VfxDoc } from "@takten/animation/vfx";
import type { QualityTier } from "@takten/render";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";

import { useEditor, useSession, useStore } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, FieldRow, IconButton, NumberField, Select, shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { orthographicCamera } from "../../vfxFraming";
import { VfxBake } from "./vfxBake";
import { TracePanel, recordHit, framing } from "./vfxTrace";
import { Costs } from "./vfxInspector";
import { frameCoverage } from "./vfxRenderer";
import {
  display,
  openStage,
  previewDuration,
  watchPreviewSources,
  type Stage,
  type Transport,
} from "./vfxPreview";

const styles = stylex.create({
  preview: {
    position: "relative",
    minHeight: 0,
    overflow: "hidden",
    backgroundColor: color.canvas,
  },
  canvas: { position: "absolute", inset: 0, touchAction: "none" },
  surface: { width: "100%", height: "100%" },
  hidden: { visibility: "hidden" },
  overlay: {
    position: "absolute",
    display: "flex",
    alignItems: "center",
    gap: space.s,
    backgroundColor: color.raised,
    borderRadius: radius.panel,
    boxShadow: color.shadow,
    maxWidth: "calc(100% - 16px)",
    fontSize: size.small,
  },
  bar: { top: space.l, left: space.l, padding: space.xs, overflowX: "auto" },
  scale: { flexShrink: 0, width: 88 },

  cost: { bottom: space.l, left: space.l, overflow: "auto" },
  status: {
    top: 48,
    left: space.l,
    padding: space.m,
    maxHeight: "calc(100% - 88px)",
    overflow: "auto",
    overflowWrap: "anywhere",
    userSelect: "text",
  },
  error: { color: color.error },
  matrix: {
    position: "absolute",
    inset: 0,
    overflow: "auto",
    backgroundColor: color.canvas,
    display: "flex",
    gap: space.m,
    paddingInline: space.m,
    paddingBlockStart: 52,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
    userSelect: "text",
  },
  column: { flex: "1 0 178px", overflowWrap: "anywhere" },
  capture: { display: "block", width: "100%", marginBlock: space.s },
  time: {
    textAlign: "center",
    minWidth: "15ch",
    whiteSpace: "nowrap",
    paddingInline: space.s,
    fontVariantNumeric: "tabular-nums",
  },
});

export function PlaybackControls({
  clock,
  duration,
  step,
}: {
  clock: Transport;
  duration: number;
  step: number;
}) {
  const playing = useStore(clock, (s) => s.playing);
  const loop = useStore(clock, (s) => s.loop);
  const displayed = useStore(clock, (s) => s.displayed);
  return (
    <>
      <IconButton
        label={words.restart}
        icon="playFromStart"
        onClick={() => clock.seek(0, duration)}
      />
      <IconButton
        label={words.previous}
        icon={{ path: "M12 3.5 6 8l6 4.5zM3.5 3.5v9" }}
        onClick={() => clock.stepBy(-1, step, duration)}
      />
      <IconButton
        label={playing ? words.pause : words.play}
        icon={playing ? "pause" : "play"}
        disabled={!duration}
        onClick={() => clock.toggle(duration)}
      />
      <IconButton label={words.next} icon="step" onClick={() => clock.stepBy(1, step, duration)} />
      <IconButton
        label={words.loop}
        icon={{ path: "M2 8V6a2 2 0 0 1 2-2h9m-2-2 2 2-2 2m3 2v2a2 2 0 0 1-2 2H3m2 2-2-2 2-2" }}
        pressed={loop}
        onClick={() => clock.set({ loop: !loop })}
      />
      <span {...stylex.props(styles.time, shared.number)}>
        {displayed?.toFixed(3) ?? "—"} / {duration.toFixed(3)} s
      </span>
    </>
  );
}

interface PreviewProps {
  clock: Transport;
  file: string;
  revision: number;
  doc: VfxDoc;
  layer?: string | undefined;
  inspectionHost: HTMLElement | null;
}

interface HeldFrame {
  tier: QualityTier;
  png: string;
  cost: ReturnType<Stage["evidence"]>;
  omitted: Record<string, string>;
}

function QualityMatrix({ frames }: { frames: readonly HeldFrame[] }) {
  return (
    <div {...stylex.props(styles.matrix)}>
      {VFX_TIERS.map((tier) => {
        const frame = frames.find((f) => f.tier === tier);
        if (!frame)
          return (
            <div key={tier} {...stylex.props(styles.column)}>
              {words[tier]} · {words.loading}
            </div>
          );
        const { cost, omitted } = frame;
        return (
          <div key={tier} {...stylex.props(styles.column)}>
            <strong>
              {words[tier]} · {cost.backend}
            </strong>
            <img alt={words[tier]} src={frame.png} {...stylex.props(styles.capture)} />
            <div>
              {words.draws} {cost.stats.draws} · {words.sharedPasses}{" "}
              {cost.shared?.passes ?? cost.stats.passes}
            </div>
            <div>
              CPU {cost.cpuMs.toFixed(2)} ms · GPU{" "}
              {cost.gpuMs === null ? words.unavailable : cost.gpuMs.toFixed(2) + " ms"}
            </div>
            {Object.entries(omitted).map(([name, why]) => (
              <div key={name}>
                {name} · {why}
              </div>
            ))}
            {cost.shared?.topBatchBreaks.map(({ reason, count }) => (
              <div key={reason}>
                {reason} × {count}
              </div>
            ))}
            {cost.passes?.map((pass, index) => (
              <div key={index}>
                {pass.id} · {pass.draws} · CPU {pass.cpuMs.toFixed(2)} ms · GPU{" "}
                {pass.gpuMs === undefined ? "—" : pass.gpuMs.toFixed(2) + " ms"}
              </div>
            ))}
          </div>
        );
      })}
    </div>
  );
}

export function VfxStage({
  clock,
  file: path,
  revision,
  doc: base,
  layer,
  inspectionHost,
}: PreviewProps) {
  const editor = useEditor();
  const source = base.layers.find((item) => item.id === layer)?.source;
  const book =
    source && "billboard" in source && typeof source.billboard === "object"
      ? source.billboard
      : undefined;
  const review = book?.review;
  const [liveReview, setLiveReview] = useState<string>();
  const data = useSession((s) => review && s.data.get(review.source));
  const live = !!review && liveReview === review.sha256 && !!data;
  const file = live ? review.source : path;
  const doc = useMemo(() => (live ? readVfx(data, file) : base), [base, live, data, file]);
  const orthographic = useStore(clock, (s) => s.orthographic);
  const height = review?.height;
  const pitch = review?.pitch;
  useLayoutEffect(() => {
    if (height !== undefined && pitch !== undefined) clock.set({ orthographic: { height, pitch } });
  }, [clock, height, pitch]);
  const comparison =
    review && data
      ? {
          live,
          select(showLive: boolean) {
            setLiveReview(showLive ? review.sha256 : undefined);
            clock.set({
              playing: false,
              ...(book?.portableOnly && { target: showLive ? "webgpu" : "webgl2" }),
            });
          },
        }
      : undefined;
  const container = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLCanvasElement>(null);
  const [inspecting, setInspecting] = useState(false);
  const trace = useStore(clock, (s) => s.trace);
  const particle = useStore(clock, (s) => s.particle);
  const target = useStore(clock, (s) => s.target);
  const down = useRef<{ x: number; y: number } | undefined>(undefined);
  const [version, bump] = useState(0);
  const [opened, setOpened] = useState<{
    stage: Stage;
    file: string;
    version: number;
    space: VfxDoc["space"];
    programs: boolean;
    target: typeof target;
  }>();
  const { space } = doc;
  const programs = doc.layers.some(({ source }) => "program" in source);
  const stage =
    opened?.version === version &&
    opened.file === file &&
    opened.space === space &&
    opened.programs === programs &&
    opened.target === target
      ? opened.stage
      : undefined;
  useEffect(() => watchPreviewSources(editor, () => bump((v) => v + 1)), [editor]);

  const seed = useStore(clock, (s) => s.seed);
  const quality = useStore(clock, (s) => s.quality);
  const status = useStore(clock, (s) => s.status);
  const [compare, setCompare] = useState(false);
  const [frames, setFrames] = useState<HeldFrame[]>([]);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let current: Stage | undefined;
    setOpened(undefined);
    clock.set({ status: { kind: "loading" } });
    void openStage(
      editor,
      container.current!,
      surface.current!,
      space,
      programs,
      signal,
      file,
      clock,
    ).then(
      (opened) => {
        if (signal.aborted) opened.dispose();
        else {
          current = opened;
          setOpened({ stage: opened, version, file, space, programs, target });
        }
      },
      (error) => {
        if (!signal.aborted) clock.fail(error);
      },
    );
    return () => {
      lifetime.abort();
      if (current?.orbit?.enabled) clock.camera = framing(current);
      current?.dispose();
    };
  }, [editor, file, space, programs, clock, version, target]);

  useLayoutEffect(() => {
    stage?.setFraming(orthographic && orthographicCamera(orthographic));
  }, [stage, orthographic]);

  useLayoutEffect(() => {
    if (!stage) return;
    const controller = new AbortController();
    const { signal } = controller;
    clock.set({ status: { kind: "loading" } });
    void stage.prepare(doc, seed, quality, signal, trace).then(
      (preview) => {
        if (signal.aborted || editor.connection.state.status.revision !== revision)
          preview.cancel();
        else display(stage, preview, doc, clock, signal, previewDuration(base));
      },
      (error) => {
        if (!signal.aborted && editor.connection.state.status.revision === revision)
          clock.fail(error);
      },
    );
    return () => controller.abort();
  }, [stage, editor, clock, file, revision, base, doc, quality, seed, trace, particle]);

  // Reuse the active stage so all captures share its device, viewport and camera.
  useLayoutEffect(() => {
    if (!compare || !stage) return;
    const { quality: original, time, muted, solo } = clock.state;
    const ids = [...doc.layers.map((l) => l.id), ...(stage.subject?.contributions ?? [])].filter(
      (id) => (solo ? id === solo : !muted.has(id)),
    );
    const held: HeldFrame[] = [];
    setFrames([]);
    clock.set({ playing: false });
    function capture() {
      const state = clock.state;
      if (state.time !== time || state.playing || state.muted !== muted || state.solo !== solo) {
        setCompare(false);
        return;
      }
      if (
        held.length === VFX_TIERS.length ||
        state.status.kind !== "ready" ||
        state.displayed !== time ||
        !state.sample ||
        state.sample.quality !== state.quality ||
        !state.evidence ||
        !surface.current ||
        held.some((f) => f.tier === state.quality)
      )
        return;
      const { omitted } = frameCoverage(
        ids,
        state.sample,
        state.evidence.backend,
        stage?.subject,
        state.contributions,
      );
      held.push({
        tier: state.quality,
        cost: state.evidence,
        png: surface.current.toDataURL(),
        omitted,
      });
      setFrames([...held]);
      const next = VFX_TIERS.find((t) => !held.some((f) => f.tier === t));
      clock.set({ quality: next ?? original });
    }
    const unsubscribe = clock.subscribe(capture);
    capture();
    return () => {
      unsubscribe();
      setFrames([]);
      clock.set({ quality: original });
    };
  }, [compare, stage, clock, doc, revision, seed, trace, particle]);

  const panel = inspecting && (
    <TracePanel
      stage={stage}
      clock={clock}
      file={file}
      doc={doc}
      layer={layer}
      surface={surface}
      comparison={comparison}
    />
  );
  return (
    <div {...stylex.props(styles.preview)}>
      <div ref={container} aria-hidden {...stylex.props(styles.canvas, styles.hidden)} />
      <canvas
        aria-label={words.preview}
        ref={surface}
        title={stage?.subject?.hit ? words.aim : space === "spatial" ? words.orbit : undefined}
        onPointerDown={(event) => {
          down.current = event.button === 0 ? { x: event.clientX, y: event.clientY } : undefined;
        }}
        onPointerUp={(event) => {
          const start = down.current;
          down.current = undefined;
          if (
            !start ||
            !stage?.subject?.hit ||
            status.kind !== "ready" ||
            Math.hypot(event.clientX - start.x, event.clientY - start.y) > 3
          )
            return;
          const rect = event.currentTarget.getBoundingClientRect();
          recordHit(
            stage,
            clock,
            (event.clientX - rect.left) / rect.width,
            (event.clientY - rect.top) / rect.height,
          );
        }}
        {...stylex.props(styles.canvas, styles.surface)}
      />
      {compare && <QualityMatrix frames={frames} />}
      <div {...stylex.props(styles.overlay, styles.bar)}>
        {stage &&
          Object.values(doc.definitions ?? {}).some((d) => d.kind === "material" && d.shader) && (
            <Button look="quiet" pressed={compare} onClick={() => setCompare(!compare)}>
              {words.compareTiers}
            </Button>
          )}
        <Button look="quiet" pressed={inspecting} onClick={() => setInspecting(!inspecting)}>
          {words.inspect}
        </Button>
        <FieldRow alone="one">
          <NumberField
            label={words.seed}
            value={seed}
            cancelOnCaptureLoss
            onDrag={() => ({
              update: (seed) => clock.set({ seed }),
              bail: () => clock.set({ seed }),
              commit() {},
            })}
            min={0}
            max={4294967295}
            integer
            step={1}
            onChange={(seed) => clock.set({ seed })}
          />
        </FieldRow>
        {!compare && (
          <div {...stylex.props(styles.scale)}>
            <Select
              label={words.quality}
              value={quality}
              items={(["low", "medium", "high"] as const).map((value) => ({
                value,
                title: words[value],
              }))}
              onChange={(quality) => clock.set({ quality, playing: false })}
            />
          </div>
        )}
        {space === "spatial" && (
          <IconButton
            label={words.reset}
            icon="reset"
            onClick={() =>
              orthographic ? clock.set({ orthographic: undefined }) : stage?.orbit?.reset()
            }
          />
        )}
        <VfxBake editor={editor} file={file} doc={doc} clock={clock} {...(layer && { layer })} />
      </div>
      {inspectionHost && createPortal(panel, inspectionHost)}
      {status.kind !== "ready" && (
        <div
          role="status"
          {...stylex.props(styles.overlay, styles.status, status.kind === "error" && styles.error)}
        >
          {status.kind === "error" ? words.failed + " · " + status.message : words.loading}
        </div>
      )}
      {layer && !inspecting && !compare && (
        <div {...stylex.props(styles.overlay, styles.cost)}>
          <Costs clock={clock} layer={layer} space={space} />
        </div>
      )}
    </div>
  );
}
