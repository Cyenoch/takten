import type { ParticleEffectDef } from "@takten/particles";
import * as stylex from "@stylexjs/stylex";
import { useEffect, useRef, useState } from "react";

import { t, useEditor, useSession, useStore, type EditCamera, type Store } from "../../client/api";
import {
  Button,
  IconButton,
  ScrollFade,
  Select,
  Separator,
  shared,
  Toolbar,
  Tooltip,
} from "../../ui";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import {
  createViewportWheelClassifier,
  normalizeWheelDelta,
  viewportWheelZoomFactor,
} from "../../ui/zoom";
import { BACK } from "./fields";
import { effectEditing } from "./model";
import { EffectPreview, type PreviewSettings } from "./preview";
import { EffectFields } from "./sections";

const words = t.particles;
const SPEEDS = [0.1, 0.25, 0.5, 1, 2].map((value) => ({ value, title: `${value}×` }));
const FRAME = { path: "M2.5 5.5v-3h3M10.5 2.5h3v3M13.5 10.5v3h-3M5.5 13.5h-3v-3M8 8v.1" };
const GUIDES = { path: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11M8 6v4M6 8h4" };
const REROLL = {
  path: "M3 4.5A1.5 1.5 0 0 1 4.5 3h7A1.5 1.5 0 0 1 13 4.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 3 11.5zM5.7 5.7v.1M10.3 10.3v.1M8 8v.1",
};

const styles = stylex.create({
  view: {
    display: "grid",
    gridTemplateColumns: "minmax(0, 1fr) minmax(240px, 320px)",
    height: "100%",
    backgroundColor: color.panel,
    color: color.ink,
    cursor: "default",
    userSelect: "none",
  },
  preview: { position: "relative", minHeight: 0, overflow: "hidden" },
  canvas: { position: "absolute", inset: 0, touchAction: "none", cursor: "default" },
  bar: {
    position: "absolute",
    top: space.l,
    left: space.l,
    maxWidth: "calc(100% - 16px)",
    flexWrap: "wrap",
    padding: space.xs,
    gap: space.xs,
    borderRadius: radius.panel,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    cursor: "default",
    userSelect: "none",
  },
  speed: { width: 64 },
  seedValue: {
    paddingInline: space.s,
    fontSize: size.small,
    whiteSpace: "nowrap",
    userSelect: "none",
  },
  zoomButton: {
    minWidth: 46,
    paddingInline: space.m,
    fontSize: size.small,
  },
  numbers: {
    position: "absolute",
    bottom: space.l,
    left: space.l,
    display: "flex",
    gap: space.xl,
    paddingInline: space.l,
    paddingBlock: space.s,
    borderRadius: radius.panel,
    backgroundColor: color.raised,
    boxShadow: color.shadow,
    fontSize: size.small,
    pointerEvents: "none",
    userSelect: "none",
  },
  fields: {
    display: "flex",
    flexDirection: "column",
    minHeight: 0,
    overflow: "hidden",
    backgroundColor: color.panel,
    borderInlineStartWidth: 1,
    borderInlineStartStyle: "solid",
    borderInlineStartColor: color.line,
    cursor: "default",
  },
  fieldsScroll: { flex: "1 1 0", minHeight: 0, paddingBlock: space.m, overflow: "auto" },
});

export function resetPreviewZoom(camera: EditCamera): void {
  if (camera.state.zoom === 1) return;
  camera.moves++;
  camera.set({ zoom: 1 });
}

interface ViewProps {
  readonly file: string;
  readonly camera: EditCamera;
  readonly settings: Store<PreviewSettings>;
  readonly openPreview?: typeof EffectPreview.open;
}

/** An effect that plays, next to everything that can be changed about it. */
export function EffectView({ file, camera, settings, openPreview }: ViewProps) {
  const editor = useEditor();
  const def = useSession((state) => state.data.get(file)) as unknown as
    ParticleEffectDef | undefined;
  if (!def) return null;
  return (
    <div {...stylex.props(styles.view)}>
      <Preview file={file} camera={camera} settings={settings} openPreview={openPreview} />
      <aside {...stylex.props(styles.fields)}>
        <ScrollFade style={styles.fieldsScroll}>
          <EffectFields editing={effectEditing(editor, file, def)} />
        </ScrollFade>
      </aside>
    </div>
  );
}

function Preview({ file, camera, settings, openPreview = EffectPreview.open }: ViewProps) {
  const editor = useEditor();
  const path = editor.assetPathOf(file);
  const assets = useSession((state) => state.assets);
  const container = useRef<HTMLDivElement>(null);
  const [preview, setPreview] = useState<EffectPreview | null>(null);

  // Starts again when files of the assets folder change, like the edit view.
  useEffect(() => {
    const element = container.current;
    if (!element || path === null) return;
    const closing = new AbortController();
    const { signal } = closing;
    let opened: EffectPreview | null = null;
    openPreview(editor, element, path, camera, settings, signal).then(
      (next) => {
        if (signal.aborted) return next.dispose();
        opened = next;
        void next.update();
        setPreview(next);
      },
      (error: unknown) => signal.aborted || editor.report(error),
    );
    return () => {
      closing.abort();
      setPreview(null);
      opened?.dispose();
    };
  }, [editor, path, camera, settings, assets, openPreview]);
  useEffect(() => {
    if (!preview) return;
    return editor.connection.subscribe(() => void preview.update());
  }, [editor, preview]);
  useEffect(() => {
    const element = container.current;
    if (!element || !preview) return;
    const classifyWheel = createViewportWheelClassifier();
    // React's own wheel listeners cannot keep the page from zooming.
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const kind = classifyWheel(event, "zoom");
      if (kind === "pan") {
        const delta = normalizeWheelDelta(event);
        camera.pan(-delta.x, -delta.y);
      } else {
        const at = preview.worldAt(event.clientX, event.clientY, element);
        camera.zoomAt(viewportWheelZoomFactor(event, kind), at);
      }
    };
    const onDoubleClick = () => resetPreviewZoom(camera);
    element.addEventListener("wheel", wheel, { passive: false });
    element.addEventListener("dblclick", onDoubleClick);
    return () => {
      element.removeEventListener("wheel", wheel);
      element.removeEventListener("dblclick", onDoubleClick);
    };
  }, [camera, preview]);

  return (
    <div {...stylex.props(styles.preview)}>
      <div
        ref={container}
        role="img"
        aria-label={words.preview}
        {...stylex.props(styles.canvas)}
        onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
        onPointerMove={(event) => {
          if (event.currentTarget.hasPointerCapture(event.pointerId))
            camera.pan(event.movementX, event.movementY);
        }}
      />
      {preview && (
        <>
          <PreviewBar preview={preview} camera={camera} settings={settings} />
          <Numbers preview={preview} />
        </>
      )}
    </div>
  );
}

export function PreviewBar({
  preview,
  camera,
  settings,
}: {
  readonly preview: EffectPreview;
  readonly camera: EditCamera;
  readonly settings: Store<PreviewSettings>;
}) {
  const {
    playing,
    speed,
    guides,
    background,
    grid = false,
    seedLocked = false,
  } = useStore(settings, (state) => state);
  const seed = useStore(preview.seed, (state) => state.value);
  const zoom = useStore(camera, (state) => state.zoom);
  const zoomPercent = Math.round(zoom * 100);
  return (
    <Toolbar label={words.preview} style={styles.bar}>
      <IconButton
        icon={playing ? "pause" : "play"}
        label={playing ? words.pause : words.playing}
        onClick={() => settings.set({ playing: !playing })}
      />
      <IconButton icon="step" label="Step 1 frame" onClick={() => preview.step()} />
      <IconButton icon={BACK} label={words.restart} onClick={() => preview.restart()} />
      <Select
        label={words.speed}
        value={speed}
        items={SPEEDS}
        style={[styles.speed, shared.number]}
        onChange={(next) => settings.set({ speed: next })}
      />
      <Separator />
      <span
        data-preview-seed
        aria-label={`Seed ${seed}`}
        {...stylex.props(styles.seedValue, shared.number, shared.muted)}
      >
        {`#${seed}`}
      </span>
      <IconButton
        icon="lock"
        label={seedLocked ? "Unlock seed" : "Lock seed"}
        pressed={seedLocked}
        onClick={() => settings.set({ seedLocked: !seedLocked })}
      />
      <IconButton icon={REROLL} label="Reroll seed" onClick={() => preview.reroll()} />
      <Separator />
      <IconButton icon={FRAME} label={words.frame} onClick={() => preview.frameEffect()} />
      <IconButton
        icon="grid"
        label="Toggle grid"
        pressed={grid}
        onClick={() => settings.set({ grid: !grid })}
      />
      <IconButton
        icon={GUIDES}
        label={words.guides}
        pressed={guides}
        onClick={() => settings.set({ guides: !guides })}
      />
      <IconButton
        icon="theme"
        label={words.background}
        onClick={() => settings.set({ background: background === "dark" ? "light" : "dark" })}
      />
      <Separator />
      <Tooltip text="Reset zoom (100%)">
        <Button
          look="quiet"
          aria-label={`Reset zoom (${zoomPercent}%)`}
          style={[styles.zoomButton, shared.number]}
          onClick={() => resetPreviewZoom(camera)}
        >
          {`${zoomPercent}%`}
        </Button>
      </Tooltip>
    </Toolbar>
  );
}

function Numbers({ preview }: { readonly preview: EffectPreview }) {
  const { alive, room, average, most } = useStore(preview.numbers, (state) => state);
  const entries = [
    [words.alive, `${alive} / ${room}`],
    [words.overdraw, `≈ ${average.toFixed(1)}×`],
    [words.most, `≈ ${most}×`],
  ] as const;
  return (
    <div {...stylex.props(styles.numbers, shared.number)}>
      {entries.map(([name, value]) => (
        <span key={name}>
          <span {...stylex.props(shared.muted)}>{name}</span> {value}
        </span>
      ))}
    </div>
  );
}
