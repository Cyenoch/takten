import * as stylex from "@stylexjs/stylex";
import type { VfxDoc } from "@takten/animation/vfx";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { useEditor, useStore } from "../../client/api";
import { vfx as words } from "../../client/messages/vfx";
import { Button, FieldRow, IconButton, NumberField, Select, shared } from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { Costs } from "./vfxInspector";
import { display, openStage, watchPreviewSources, type Stage, type Transport } from "./vfxPreview";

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
        onClick={() => clock.seek(clock.get() - step, duration)}
      />
      <IconButton
        label={playing ? words.pause : words.play}
        icon={playing ? "pause" : "play"}
        disabled={!duration}
        onClick={() => clock.toggle(duration)}
      />
      <IconButton
        label={words.next}
        icon="step"
        onClick={() => clock.seek(clock.get() + step, duration)}
      />
      <Button look="quiet" pressed={loop} onClick={() => clock.set({ loop: !loop })}>
        {words.loop}
      </Button>
      <span {...stylex.props(styles.time, shared.number)}>
        {displayed?.toFixed(3) ?? "—"} / {duration.toFixed(3)} s
      </span>
    </>
  );
}

interface PreviewProps {
  clock: Transport;
  doc: VfxDoc;
  layer?: string | undefined;
}

export function VfxStage({ clock, doc, layer }: PreviewProps) {
  const editor = useEditor();
  const container = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLCanvasElement>(null);
  const [version, bump] = useState(0);
  const [opened, setOpened] = useState<{ stage: Stage; version: number; space: VfxDoc["space"] }>();
  const { space } = doc;
  const stage = opened?.version === version && opened.space === space ? opened.stage : undefined;
  useEffect(() => watchPreviewSources(editor, () => bump((v) => v + 1)), [editor]);

  const seed = useStore(clock, (s) => s.seed);
  const quality = useStore(clock, (s) => s.quality);
  const status = useStore(clock, (s) => s.status);
  useLayoutEffect(() => {
    const lifetime = new AbortController();
    const { signal } = lifetime;
    let current: Stage | undefined;
    clock.set({ status: { kind: "loading" } });
    void openStage(editor, container.current!, surface.current!, space, signal).then(
      (opened) => {
        if (signal.aborted) opened.dispose();
        else {
          current = opened;
          setOpened({ stage: opened, version, space });
        }
      },
      (error) => {
        if (!signal.aborted) clock.fail(error);
      },
    );
    return () => {
      lifetime.abort();
      current?.dispose();
    };
  }, [editor, space, clock, version]);

  useLayoutEffect(() => {
    if (!stage) return;
    const controller = new AbortController();
    const { signal } = controller;
    clock.set({ status: { kind: "loading" } });
    void stage.prepare(doc, seed, quality, signal).then(
      (preview) => {
        if (signal.aborted) preview.cancel();
        else display(stage, preview, doc, clock, signal);
      },
      (error) => {
        if (!signal.aborted) clock.fail(error);
      },
    );
    return () => controller.abort();
  }, [stage, clock, doc, quality, seed]);

  return (
    <div {...stylex.props(styles.preview)}>
      <div ref={container} aria-hidden {...stylex.props(styles.canvas, styles.hidden)} />
      <canvas
        aria-label={words.preview}
        ref={surface}
        title={space === "spatial" ? words.orbit : undefined}
        {...stylex.props(styles.canvas, styles.surface)}
      />
      <div {...stylex.props(styles.overlay, styles.bar)}>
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
        <div {...stylex.props(styles.scale)}>
          <Select
            label={words.quality}
            value={quality}
            items={(["low", "medium", "high"] as const).map((value) => ({
              value,
              title: words[value],
            }))}
            onChange={(quality) => clock.set({ quality })}
          />
        </div>
        {space === "spatial" && (
          <IconButton label={words.reset} icon="reset" onClick={() => stage?.orbit?.reset()} />
        )}
      </div>
      {status.kind !== "ready" && (
        <div
          role="status"
          {...stylex.props(styles.overlay, styles.status, status.kind === "error" && styles.error)}
        >
          {status.kind === "error" ? words.failed + " · " + status.message : words.loading}
        </div>
      )}
      {layer && (
        <div {...stylex.props(styles.overlay, styles.cost)}>
          <Costs clock={clock} layer={layer} space={space} />
        </div>
      )}
    </div>
  );
}
