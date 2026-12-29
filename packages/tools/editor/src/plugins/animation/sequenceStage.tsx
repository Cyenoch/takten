import * as stylex from "@stylexjs/stylex";
import type { CompiledSpatialSequence, SpatialSequenceDoc } from "@takten/animation";
import { MOVIE_DEFAULTS } from "@takten/build/runtime";
import type { MovieProgress } from "@takten/build/play";
import { useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  documentRevision,
  useEditor,
  useSession,
  useStore,
  type EditorService,
} from "../../client/api";
import { sequenceWords as w } from "../../client/messages/sequence";
import { Button, IconButton, shared } from "../../ui";
import { useSize } from "../../ui/timeline";
import { color, radius, size, space } from "../../ui/tokens.stylex";
import { showsPenetration } from "./sequenceControls";
import { messageOf, type SequenceTransport } from "./sequenceTransport";

const styles = stylex.create({
  stage: {
    minHeight: 0,
    minWidth: 0,
    position: "relative",
    display: "grid",
    gridTemplateRows: "minmax(0,1fr) auto",
    backgroundColor: color.canvas,
  },
  host: {
    position: "relative",
    display: "grid",
    placeItems: "center",
    minHeight: 0,
    overflow: "hidden",
  },
  film: (width: number, height: number) => ({
    position: "relative",
    width,
    height,
    overflow: "hidden",
  }),
  canvas: { position: "absolute", inset: 0, pointerEvents: "none" },
  feedback: {
    position: "absolute",
    inset: 0,
    display: "grid",
    placeItems: "center",
    backgroundColor: color.canvas,
    color: color.muted,
    padding: size.inset,
    overflowY: "auto",
  },
  error: {
    display: "grid",
    gap: space.m,
    justifyItems: "center",
    overflowWrap: "anywhere",
    color: color.error,
    userSelect: "text",
  },
  monitor: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    minWidth: 0,
    backgroundColor: color.rail,
    paddingInline: size.inset,
    paddingBlock: space.xs,
  },
  time: {
    fontVariantNumeric: "tabular-nums",
    fontSize: size.small,
    color: color.muted,
    whiteSpace: "nowrap",
  },
  warning: { color: color.warning },
  sample: (x: number, y: number) => ({
    position: "absolute",
    top: `${y * 100}%`,
    left: `${x * 100}%`,
    transform: "translate(-50%,-50%)",
    display: "grid",
    placeItems: "center",
    width: 17,
    height: 17,
    borderRadius: "50%",
    backgroundColor: color.raised,
    color: color.ink,
    boxShadow: color.shadow,
    fontSize: size.small,
    fontVariantNumeric: "tabular-nums",
  }),
  hit: { backgroundColor: color.dangerSolid, color: color.onDanger },
  result: {
    position: "absolute",
    zIndex: 2,
    right: space.s,
    bottom: `calc(${size.bar} + ${space.xs})`,
    maxWidth: "94%",
    display: "flex",
    alignItems: "center",
    gap: space.s,
    paddingInlineStart: space.m,
    paddingInlineEnd: space.xs,
    paddingBlock: space.xs,
    backgroundColor: color.raised,
    borderRadius: radius.control,
    boxShadow: color.shadow,
    userSelect: "text",
    overflowWrap: "anywhere",
  },
  progress: (percent: number) => ({
    display: "flex",
    gap: space.s,
    alignItems: "center",
    paddingInlineStart: space.m,
    borderRadius: radius.control,
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
    backgroundImage: `linear-gradient(to right, ${color.accentSoft} ${percent}%, transparent ${percent}%)`,
  }),
});

type Delivery =
  | { kind: "idle" }
  | { kind: "running"; progress: MovieProgress }
  | { kind: "failed"; reason: string }
  | { kind: "cancelled" }
  | { kind: "complete"; movie: Awaited<ReturnType<EditorService["service"]["exportMovie"]>> };

function ExportMovie({
  file,
  disabled,
  clock,
}: {
  file: string;
  disabled: boolean;
  clock: SequenceTransport;
}) {
  const editor = useEditor();
  const [job, setJob] = useState<Delivery>({ kind: "idle" });
  const controller = useRef<AbortController | null>(null);
  useEffect(() => () => controller.current?.abort(), []);
  function cancel() {
    controller.current?.abort();
    controller.current = null;
    setJob({ kind: "cancelled" });
  }
  async function start() {
    clock.pause();
    const { data, status } = editor.connection.state;
    const base = data.get(file);
    if (!base || controller.current) return;
    const abort = new AbortController();
    controller.current = abort;
    const progress = (value: MovieProgress) => {
      if (!abort.signal.aborted) setJob({ kind: "running", progress: value });
    };
    progress({ phase: "preparing", frame: 0, frames: 0 });
    try {
      const expectedRevision = await documentRevision(
        editor,
        file,
        base,
        status.revision,
        w.conflict,
      );
      abort.signal.throwIfAborted();
      const movie = await editor.service.exportMovie(
        { file, expectedRevision },
        progress,
        abort.signal,
      );
      if (!abort.signal.aborted) setJob({ kind: "complete", movie });
    } catch (error) {
      if (!abort.signal.aborted) setJob({ kind: "failed", reason: messageOf(error) });
    } finally {
      if (controller.current === abort) controller.current = null;
    }
  }
  if (job.kind === "running") {
    const { frame, frames, phase } = job.progress;
    return (
      <div role="status" {...stylex.props(styles.progress(frames ? (frame / frames) * 100 : 0))}>
        {w[phase]}
        {frames > 0 && " " + frame + " / " + frames}
        <IconButton icon="close" label={w.cancel} onClick={cancel} />
      </div>
    );
  }
  const { width, height, fps } = MOVIE_DEFAULTS;
  return (
    <>
      <Button
        icon="save"
        disabled={disabled}
        title={width + " × " + height + " · " + fps + " fps"}
        onClick={() => void start()}
      >
        {w.export}
      </Button>
      {job.kind !== "idle" && (
        <div role={job.kind === "failed" ? "alert" : "status"} {...stylex.props(styles.result)}>
          {job.kind === "complete" ? (
            job.movie.path +
            " · " +
            job.movie.frames +
            " " +
            w.frameUnit +
            " · " +
            job.movie.fps +
            " fps"
          ) : job.kind === "failed" ? (
            <span {...stylex.props(styles.error)}>{job.reason}</span>
          ) : (
            w.cancelled
          )}
          <IconButton
            small
            icon="close"
            label={w.dismiss}
            onClick={() => setJob({ kind: "idle" })}
          />
        </div>
      )}
    </>
  );
}

export function SequenceStage({
  file,
  doc,
  sequence,
  clock,
  inspect,
  editing,
  issues,
}: {
  file: string;
  doc: SpatialSequenceDoc;
  sequence: CompiledSpatialSequence;
  clock: SequenceTransport;
  inspect: boolean;
  editing: boolean;
  issues: readonly string[];
}) {
  const editor = useEditor();
  const assets = useSession((s) => s.assets);
  const scenes = useSession((s) => s.documents);
  const screen = useStore(clock.screen, (s) => s);
  const { status, shown, step } = screen;
  const host = useRef<HTMLDivElement>(null);
  const mount = useRef<HTMLDivElement>(null);
  const [version, reload] = useState(0);
  const { width, height } = useSize(host);
  const scale = Math.min(width / MOVIE_DEFAULTS.width, height / MOVIE_DEFAULTS.height);
  const ready = scale > 0;
  const binding = JSON.stringify([doc.spatial.scene, doc.spatial.stepRate]);
  useLayoutEffect(() => {
    if (!ready || !mount.current) return;
    return clock.mount(editor, mount.current, file);
  }, [editor, file, clock, scenes, assets, binding, ready, version]);
  useLayoutEffect(() => clock.replace(doc), [clock, doc]);
  const shot = shown?.shot ?? sequence.shotAt(step);
  return (
    <div {...stylex.props(styles.stage)}>
      <div ref={host} {...stylex.props(styles.host)}>
        <div
          {...stylex.props(
            styles.film(MOVIE_DEFAULTS.width * scale, MOVIE_DEFAULTS.height * scale),
          )}
        >
          <div ref={mount} {...stylex.props(styles.canvas)} />
          {inspect &&
            status.kind !== "seeking" &&
            shown?.contacts.map(
              ({ screen, penetration, reachable, id, joint }, i) =>
                screen && (
                  <span
                    key={i}
                    title={id + " · " + joint}
                    {...stylex.props(
                      styles.sample(screen.x, screen.y),
                      (showsPenetration(penetration) || !reachable) && styles.hit,
                    )}
                  >
                    {i + 1}
                  </span>
                ),
            )}
        </div>
        {status.kind === "failed" ? (
          <div role="alert" {...stylex.props(styles.feedback)}>
            <div {...stylex.props(styles.error)}>
              {status.message}
              <Button icon="reset" onClick={() => reload((n) => n + 1)}>
                {w.retry}
              </Button>
            </div>
          </div>
        ) : (
          !shown && (
            <div role="status" {...stylex.props(styles.feedback)}>
              {w.opening}
            </div>
          )
        )}
      </div>
      <div {...stylex.props(styles.monitor)}>
        <span {...stylex.props(styles.time)}>
          {status.kind === "seeking" && shown
            ? w.seek(shown.step, step)
            : (shown?.step ?? step) + " " + w.frameUnit}
        </span>
        <span {...stylex.props(shared.grow, shared.ellipsis)} title={shot.id + " · " + shot.camera}>
          {shot.id}
          {shot.id !== shot.camera && " · " + shot.camera}
        </span>
        {issues.length > 0 && (
          <span
            role="alert"
            title={issues.join("\n")}
            {...stylex.props(styles.warning, shared.ellipsis)}
          >
            {w.audioUnavailable + " · " + issues.length}
          </span>
        )}
        <ExportMovie
          clock={clock}
          file={file}
          disabled={editing || status.kind === "opening" || status.kind === "seeking"}
        />
      </div>
    </div>
  );
}
