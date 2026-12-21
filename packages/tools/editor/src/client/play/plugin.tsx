import { documentKind } from "@takten/scene";
import { definePlugin } from "@takten/tools-host/plugins";
import * as stylex from "@stylexjs/stylex";
import { Context, Effect, Layer } from "effect";
import { memo, useEffect, useRef, useState, type KeyboardEvent } from "react";

import {
  Button,
  Icon,
  IconButton,
  Menu,
  MenuItems,
  Select,
  shared,
  Slider,
  Toolbar,
  Tooltip,
  type IconSource,
} from "../../ui";
import { useSize } from "../../ui/timeline";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useOptionalCodeBridge } from "../code/context";
import { countActiveErrors, type ConsoleLog } from "../console/log";
import { COMMAND_DIALOG_MESSAGES } from "../commandDialog/messages";
import { unsavedContentFiles } from "../contentSnapshot";
import { EditorServiceKey, type EditorService } from "../editor";
import { useEditor, useSession, useUi } from "../hooks";
import { focusPanel } from "../layout/actions";
import { t } from "../messages";
import { useOptionalNavigation } from "../navigation/context";
import { shortcutLabel } from "../shortcuts";
import { setUiPreviewWorkspaceActive } from "../uiMode";
import { Store, useStore } from "../store";
import { latestEdits, type EditScopeMode, type PlayEdits } from "./edits";
import type { EditorRunEnvState } from "./liveDevGuard";
import { PLAY_SPEEDS, PlayRun, type PlaySpeed, type PlayState } from "./run";
import { WriteBack } from "./offer";
import { parseTaktenRepro, type TaktenRepro } from "./reproExport";
import { formatStepTime, scrubberTicks, stepAtPointer } from "./scrubberScale";
import { SandboxDevtoolsPanel } from "./sandboxPanel";
import { WriteBackDialog } from "./writeBack";

const STEP_BACKWARD_ICON: IconSource = { path: "M12 3.5 6 8l6 4.5zM3.5 3.5v9" };
const PLAY_SPEED_ITEMS = PLAY_SPEEDS.map((value) => ({ value, title: `${value}×` }));
export type ViewportFitMode = "fit-16-9" | "fill";

/** Counts active non-rewound persistent initial-state field edits and initial entity ops in the current Play run. */
export function countActivePlayEdits(state: PlayEdits["state"]): number {
  const activeFieldEdits = latestEdits(
    state.list.filter(
      (edit) => edit.step >= 0 && !edit.rewound && edit.scope?.kind !== "step-override",
    ),
  );
  return activeFieldEdits.length + (state.ops?.length ?? 0);
}

/** Effect service key providing the browser editor's `PlayService`. */
export class PlayServiceKey extends Context.Service<PlayServiceKey, PlayService>()(
  "@takten/editor/PlayService",
) {}

/** Runs the project's game in the viewport. `run` is null while editing. */
export class PlayService {
  readonly state = new Store<{ readonly run: PlayRun | null; readonly starting: boolean }>({
    run: null,
    starting: false,
  });
  readonly viewportFit = new Store<{ readonly mode: ViewportFitMode }>({ mode: "fit-16-9" });
  /** What the person has set in running games and not decided about. */
  readonly edits: PlayEdits = new Store({ list: [] });
  readonly writing: WriteBack;
  /** Counts starts and stops: a game that was stopped while it opened is not shown any more. */
  private turn = 0;
  private opening: Promise<void> = Promise.resolve();
  private disposing: Promise<void> = Promise.resolve();
  /** What was selected when it started. */
  private selection: readonly string[] = [];
  private where: "open" | "first" = "open";
  private readonly visualModeSwitchers = new Set<() => void>();
  /** Set by the viewport. */
  container: HTMLElement | null = null;

  constructor(
    private readonly editor: EditorService,
    readonly log: ConsoleLog,
  ) {
    this.writing = new WriteBack(editor, this.edits, () =>
      this.state.state.run?.isRemoteReadOnly() ? t.play.sandbox.remoteReplayReadOnly : null,
    );
  }

  /** Registers a workspace mode switcher invoked when Play starts from Code mode. */
  registerVisualModeSwitcher(switcher: () => void): () => void {
    this.visualModeSwitchers.add(switcher);
    return () => {
      this.visualModeSwitchers.delete(switcher);
    };
  }

  /** Where nothing else is said, in the open scene. `first` starts like a player does, with what the game shows first. */
  async start(
    where: "open" | "first" = "open",
    options?: { readonly initialRunEnv?: EditorRunEnvState; readonly repro?: TaktenRepro },
  ): Promise<void> {
    const { editor } = this;
    const { file } = editor.ui.state;
    const { container } = this;
    const { run, starting } = this.state.state;
    if (run || starting || !container || (file === null && where === "open")) return;
    // What was set in the last run has to be decided about first.
    if (this.writing.state.offer) return;
    for (const switchToVisual of this.visualModeSwitchers) {
      switchToVisual();
    }
    const unsavedContent = unsavedContentFiles(
      editor.connection.state.status.unsaved,
      editor.contentMeta.state,
    );
    if (unsavedContent.length > 0) {
      editor.notices.add({
        type: "warning",
        title: t.play.unsavedContentTitle,
        description: t.play.unsavedContentDetail(unsavedContent.join(", ")),
      });
    }
    const scene = options?.repro
      ? options.repro.sceneFile
      : where === "open" && file !== null
        ? file
        : undefined;
    this.selection = editor.ui.state.selection;
    this.where = where;
    const turn = ++this.turn;
    this.state.set({ starting: true });
    await Promise.all([this.opening, this.disposing]);
    if (turn !== this.turn) return;
    this.log.playing = true;
    this.log.restarts("play");
    const opened = this.open(turn, container, scene, options);
    this.opening = opened.catch(() => {});
    await opened;
  }

  private async open(
    turn: number,
    container: HTMLElement,
    scene?: string,
    options?: { readonly initialRunEnv?: EditorRunEnvState; readonly repro?: TaktenRepro },
  ): Promise<void> {
    let run: PlayRun | null = null;
    try {
      run = await PlayRun.open(this.editor, container, scene, this.log, this.edits, options);
    } finally {
      if (turn === this.turn) {
        this.state.set({ run, starting: false });
        this.log.playing = run !== null;
      } else if (run) {
        const closing = run.dispose();
        this.disposing = this.disposing.then(() => closing);
      }
    }
  }

  /** From where it started, with what was edited since. */
  restart(options?: { readonly initialRunEnv?: EditorRunEnvState }): void {
    const from = this.state.state.run?.from;
    this.leave("restart", () => {
      this.end();
      if (from) this.editor.open(from, { recordHistory: false });
      void this.editor.attempt(this.start(this.where, options));
    });
  }

  stop(): void {
    this.leave("stop", () => this.end());
  }

  setViewportFit(mode: ViewportFitMode): void {
    this.viewportFit.set({ mode });
  }

  /** Opens `WriteBackDialog` for inspecting or discarding pending runtime edits without stopping Play. */
  inspectPendingEdits(): void {
    const { run } = this.state.state;
    if (!run) return;
    const { mode } = run.state.state;
    run.pause();
    const back = () => {
      if (mode === "running") run.resume();
    };
    this.writing.ask({ to: "inspect", back: mode }, back, back);
  }

  /** Imports and replays a `.takten-repro` JSON bundle inside Editor Play. */
  async importReproJson(jsonText: string): Promise<void> {
    const repro = parseTaktenRepro(jsonText);
    if (this.state.state.run) this.end();
    if (this.editor.canOpen(repro.sceneFile)) {
      this.editor.open(repro.sceneFile, { recordHistory: false });
    }
    await this.start("open", {
      initialRunEnv: repro.environment.runEnv,
      repro,
    });
  }

  /** What the person has set in it would be gone with the game. */
  private leave(to: "stop" | "restart", then: () => void): void {
    const { run } = this.state.state;
    if (!run) {
      then();
      return;
    }
    const { mode } = run.state.state;
    run.pause();
    this.writing.ask({ to, back: mode }, then, () => {
      if (mode === "running") run.resume();
    });
  }

  /** At once. */
  end(): void {
    const { run } = this.state.state;
    this.turn++;
    this.state.set({ run: null, starting: false });
    if (run) {
      const closing = run.dispose();
      this.disposing = this.disposing.then(() => closing);
    }
    this.log.playing = false;
    // What was selected in another scene, or spawned by the game, is gone now.
    const { editor } = this;
    if (editor.ui.state.selection.length > 0 && editor.selected.length === 0) {
      editor.select(this.selection);
    }
  }
}

const styles = stylex.create({
  restart: { flexShrink: 0 },
  debugBar: {
    flexShrink: 0,
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    columnGap: space.l,
    rowGap: space.xs,
    minHeight: 34,
    marginInline: `calc(-1 * ${size.gap})`,
    paddingInline: space.l,
    paddingBlock: space.s,
    borderTopWidth: 1,
    borderTopStyle: "solid",
    borderTopColor: color.line,
    borderBottomWidth: 1,
    borderBottomStyle: "solid",
    borderBottomColor: color.line,
    backgroundColor: color.runSoft,
    overflow: "hidden",
  },
  debugLeft: {
    display: "flex",
    flexWrap: "wrap",
    alignItems: "center",
    columnGap: space.m,
    rowGap: space.xs,
    flex: "1 1 560px",
    minWidth: 0,
  },
  debugRight: {
    display: "flex",
    alignItems: "center",
    gap: space.s,
    marginInlineStart: "auto",
    flexShrink: 0,
  },
  timelineWrap: {
    position: "relative",
    flex: "1 1 240px",
    minWidth: 120,
    maxWidth: 720,
  },
  timeline: { width: "100%" },
  /** Ticks at round times and the steps that something is to be said about, below the track. */
  ruler: {
    position: "relative",
    height: 8,
    marginTop: -3,
    pointerEvents: "none",
  },
  tick: {
    position: "absolute",
    top: 0,
    width: 1,
    height: 3,
    backgroundColor: color.outline,
  },
  tickLong: { height: 6 },
  hoverLine: {
    position: "absolute",
    bottom: 0,
    width: 1,
    height: 14,
    backgroundColor: color.ink,
    opacity: 0.5,
  },
  /** Not cut off by the bar, which hides what does not fit into it. */
  hoverLabel: {
    position: "fixed",
    transform: "translateX(-50%)",
    paddingInline: space.m,
    paddingBlock: space.xs,
    borderRadius: radius.control,
    fontSize: size.small,
    whiteSpace: "nowrap",
    pointerEvents: "none",
  },
  marker: {
    padding: 0,
    borderWidth: 0,
    backgroundColor: "transparent",
    fontSize: 9,
    lineHeight: "8px",
    cursor: "pointer",
    pointerEvents: "auto",
  },
  markerOverride: { color: color.accent },
  markerFault: { color: color.error },
  markerDiverged: { color: color.warning },
  time: {
    flexShrink: 0,
    whiteSpace: "nowrap",
    fontSize: size.small,
    color: color.muted,
  },
  speed: { width: 68, minWidth: 64, flexShrink: 0, marginInlineStart: space.xs },
  scope: { width: 136, minWidth: 120, flexShrink: 0 },
  liveEditsBadge: {
    display: "inline-flex",
    alignItems: "center",
    height: 20,
    paddingInline: space.m,
    borderRadius: radius.control,
    fontSize: size.small,
    fontWeight: font.strong,
    whiteSpace: "nowrap",
    flexShrink: 0,
    userSelect: "none",
    backgroundColor: color.accentSoft,
    color: color.accent,
  },
  activeSceneChip: {
    display: "inline-flex",
    alignItems: "center",
    height: 20,
    paddingInline: space.m,
    borderRadius: radius.control,
    fontSize: size.small,
    color: color.muted,
    backgroundColor: color.raised,
    whiteSpace: "nowrap",
    flexShrink: 0,
    maxWidth: 180,
    overflow: "hidden",
    textOverflow: "ellipsis",
  },
  viewportFit: { width: 84, minWidth: 76, flexShrink: 0 },
  step: {
    flexShrink: 0,
    display: "inline-flex",
    justifyContent: "flex-end",
    whiteSpace: "nowrap",
    fontSize: size.small,
  },
  statusBadge: {
    flexShrink: 0,
    display: "inline-flex",
    alignItems: "center",
    justifyContent: "center",
    // One width for every state: nothing beside it moves when the state changes.
    width: 76,
    height: 22,
    paddingInline: space.m,
    borderRadius: radius.control,
    backgroundColor: color.field,
    color: color.ink,
    fontSize: size.small,
    fontWeight: font.strong,
    whiteSpace: "nowrap",
    overflow: "hidden",
    textOverflow: "ellipsis",
    userSelect: "none",
  },
  statusPaused: {
    backgroundColor: color.raised,
    color: color.ink,
  },
  statusRunning: {
    backgroundColor: color.field,
    color: color.run,
  },
  statusScrubbing: {
    backgroundColor: color.accentSoft,
    color: color.accent,
  },
  statusDiverged: {
    backgroundColor: color.warningSoft,
    color: color.warning,
  },
  faultMode: {
    backgroundColor: color.errorSoft,
    color: color.error,
  },
  envTrigger: {
    height: size.control,
    paddingInline: space.m,
    gap: space.xs,
    fontSize: size.small,
    fontWeight: font.strong,
    flexShrink: 0,
  },
  envLiveAmber: {
    backgroundColor: { default: color.warningSoft, ":hover": color.pressed },
    color: color.warning,
  },
  playErrorBadge: {
    height: size.control,
    paddingInline: space.m,
    gap: space.xs,
    fontSize: size.small,
    fontWeight: font.strong,
    flexShrink: 0,
    backgroundColor: { default: color.errorSoft, ":hover": color.pressed },
    color: color.error,
  },
  exportBtn: {
    paddingInline: space.m,
    fontSize: size.small,
    flexShrink: 0,
  },
  /** It stays down until the game goes on. */
  paused: {
    backgroundColor: { default: color.ink, ":hover": color.ink },
    color: { default: color.runSoft, ":hover": color.runSoft },
  },
  stop: { width: 36, flexShrink: 0 },
  start: {
    width: 36,
    flexShrink: 0,
    backgroundColor: {
      default: color.field,
      ":hover": color.pressed,
      "[data-disabled]": color.field,
    },
    color: { default: color.ink, ":hover": color.ink },
  },
  controls: { display: "inline-flex", alignItems: "center", gap: space.xs, flexShrink: 0 },
  where: { width: 18, flexShrink: 0, color: { default: color.muted, ":hover": color.ink } },
});

const togglePause = (run: PlayRun) =>
  run.state.state.mode === "running" ? run.pause() : run.resume();

/** Half of the thumb: its middle goes from there to as far before the other end. */
const TRACK_INSET = 6;

const onTrack = (step: number, first: number, end: number): string => {
  const ratio = Math.min(1, Math.max(0, (step - first) / Math.max(1, end - first)));
  return `calc(${TRACK_INSET}px + (100% - ${2 * TRACK_INSET}px) * ${ratio})`;
};

const Ticks = memo(function Ticks({
  first,
  end,
  width,
  stepRate,
}: {
  readonly first: number;
  readonly end: number;
  readonly width: number;
  readonly stepRate: number;
}) {
  const { every, longEvery, steps } = scrubberTicks(first, end, width - 2 * TRACK_INSET, stepRate);
  return steps.map((step) => (
    <span
      key={step}
      style={{ left: onTrack(step, first, end) }}
      {...stylex.props(styles.tick, (step / every) % longEvery === 0 && styles.tickLong)}
    />
  ));
});

function Marker({
  step,
  first,
  end,
  glyph,
  label,
  title = label,
  tone,
  onSeek,
}: {
  readonly step: number;
  readonly first: number;
  readonly end: number;
  readonly glyph: string;
  readonly label: string;
  /** What the pointer is told, when that is shorter than the label. */
  readonly title?: string;
  readonly tone: "markerOverride" | "markerFault" | "markerDiverged";
  onSeek(): void;
}) {
  return (
    <span
      style={{
        // A flex box, so that the button is not set on a text line that hangs below the ruler.
        display: "flex",
        position: "absolute",
        top: 0,
        left: onTrack(step, first, end),
        transform: "translateX(-50%)",
      }}
    >
      <button
        type="button"
        title={title}
        aria-label={label}
        onPointerDown={(event) => event.stopPropagation()}
        onClick={onSeek}
        {...stylex.props(styles.marker, styles[tone])}
      >
        {glyph}
      </button>
    </span>
  );
}

/** Where the thumb is: at the step the game is sent to while it is on its way there. */
const shownStep = ({ step, first, end, lifecycle }: PlayState): number => {
  const moving = lifecycle.kind === "scrubbing" || lifecycle.kind === "scrub-slice";
  return Math.max(first, Math.min(Math.max(end, first), moving ? lifecycle.target : step));
};

function StatusBadge({ run }: { readonly run: PlayRun }) {
  const kind = useStore(run.state, (state) => state.lifecycle.kind);
  const fault = useStore(run.state, (state) => state.fault);
  const divergedAt = useStore(run.state, (state) => state.divergedAt);
  const sandboxError = useStore(run.state, (state) => state.sandboxError);
  const replaying = useStore(run.state, ({ lifecycle }) =>
    lifecycle.kind === "scrub-slice"
      ? t.play.scrubSlicing(lifecycle.current, lifecycle.target)
      : null,
  );
  const status =
    kind === "faulted" && fault !== null
      ? {
          text: t.play.faultedShort,
          detail: t.play.faulted(fault.step, fault.restoredStep),
          tone: styles.faultMode,
        }
      : sandboxError !== null && sandboxError !== undefined
        ? {
            text: t.play.sandboxNotReadyShort,
            detail: t.play.sandboxNotReady(
              sandboxError instanceof Error ? sandboxError.message : String(sandboxError),
            ),
            tone: styles.statusDiverged,
          }
        : replaying !== null
          ? { text: t.play.replaying, detail: replaying, tone: styles.statusScrubbing }
          : divergedAt !== null
            ? {
                text: kind === "scrubbing" ? t.play.scrubbing : t.play.divergedShort,
                detail: t.play.diverged(divergedAt),
                tone: styles.statusDiverged,
              }
            : kind === "scrubbing"
              ? { text: t.play.scrubbing, detail: null, tone: styles.statusScrubbing }
              : kind === "running"
                ? { text: t.play.running, detail: null, tone: styles.statusRunning }
                : { text: t.play.paused, detail: null, tone: styles.statusPaused };
  const badge = (
    <span
      role="status"
      data-play-status=""
      data-play-lifecycle={divergedAt !== null ? "diverged" : kind}
      {...stylex.props(shared.number, styles.statusBadge, status.tone)}
    >
      {status.text}
    </span>
  );
  return status.detail !== null ? <Tooltip text={status.detail}>{badge}</Tooltip> : badge;
}

/** The step and time under the pointer. It keeps what it knows to itself: the pointer moves more often than the game. */
function ScrubberHover({
  first,
  end,
  stepRate,
}: {
  readonly first: number;
  readonly end: number;
  readonly stepRate: number;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [hover, setHover] = useState<{
    readonly step: number;
    readonly x: number;
    readonly below: number;
  } | null>(null);
  // Read by the listeners, which stay for as long as the scrubber does: while the game runs its end moves on
  // ten times a second, and the readout under a resting pointer must not go away with each of them.
  const range = useRef({ first, end });
  range.current = { first, end };
  useEffect(() => {
    const scrubber = anchor.current?.parentElement;
    if (!scrubber) return;
    // Measured when the pointer comes, not with every move: that would lay the page out again each time.
    let track = scrubber.getBoundingClientRect();
    const enter = () => {
      track = scrubber.getBoundingClientRect();
    };
    const move = (event: PointerEvent) => {
      const { first, end } = range.current;
      if (end <= first) return;
      setHover({
        step: stepAtPointer(event.clientX, track, first, end, TRACK_INSET),
        x: event.clientX,
        below: track.bottom,
      });
    };
    const leave = () => setHover(null);
    scrubber.addEventListener("pointerenter", enter);
    scrubber.addEventListener("pointermove", move);
    scrubber.addEventListener("pointerleave", leave);
    return () => {
      scrubber.removeEventListener("pointerenter", enter);
      scrubber.removeEventListener("pointermove", move);
      scrubber.removeEventListener("pointerleave", leave);
    };
  }, []);
  return (
    <span ref={anchor}>
      {hover !== null && end > first && (
        <>
          <span
            style={{ left: onTrack(hover.step, first, end) }}
            {...stylex.props(styles.hoverLine)}
          />
          <span
            data-play-hover=""
            style={{ left: hover.x, top: hover.below + 4 }}
            {...stylex.props(shared.popup, shared.layer, shared.number, styles.hoverLabel)}
          >
            {t.play.stepAt(hover.step, formatStepTime(hover.step, stepRate))}
          </span>
        </>
      )}
    </span>
  );
}

function Scrubber({ run }: { readonly run: PlayRun }) {
  const editor = useEditor();
  const mode = useStore(run.state, (state) => state.mode);
  const first = useStore(run.state, (state) => state.first);
  const end = useStore(run.state, (state) => state.end);
  const step = useStore(run.state, shownStep);
  const fault = useStore(run.state, (state) => state.fault);
  const divergedAt = useStore(run.state, (state) => state.divergedAt);
  const overrideSteps = useStore(run.state, (state) => state.overrideSteps);
  const input = useRef<HTMLInputElement>(null);
  const ruler = useRef<HTMLDivElement>(null);
  const { width } = useSize(ruler);
  // A game keeps the Tab key, and a paused one has no use for any. Here the keys go through its steps, and when it
  // goes on it gets them back.
  const tookFocus = useRef(false);
  useEffect(() => {
    const active = document.activeElement;
    if (mode === "paused" && active?.closest("[data-game]")) {
      input.current?.focus({ preventScroll: true });
      tookFocus.current = true;
    } else if (mode === "running" && tookFocus.current) {
      tookFocus.current = false;
      if (active === input.current) {
        document.querySelector<HTMLElement>("[data-game]")?.focus({ preventScroll: true });
      }
    }
  }, [mode]);
  const guarded = (act: () => void) => {
    try {
      act();
    } catch (error) {
      editor.report(error);
    }
  };
  const seek = (to: number) => guarded(() => run.requestSeek(to));
  const keyDown = (event: KeyboardEvent) => {
    const count = event.shiftKey ? 10 : 1;
    if (event.key === " ") guarded(() => togglePause(run));
    else if (event.key === "," || event.key === "<") guarded(() => run.stepBy(-count));
    else if (event.key === "." || event.key === ">") guarded(() => run.stepBy(count));
    else return;
    event.preventDefault();
  };
  const { stepRate } = run;
  return (
    <div data-play-scrubber="" onKeyDown={keyDown} {...stylex.props(styles.timelineWrap)}>
      <Slider
        label={t.play.timeline}
        tone="run"
        inputRef={input}
        value={step}
        min={first}
        max={Math.max(end, first + 1)}
        disabled={end <= first}
        style={styles.timeline}
        onDragStart={() => run.beginScrub()}
        onDragEnd={() => run.endScrub()}
        onChange={seek}
      />
      <div ref={ruler} {...stylex.props(styles.ruler)}>
        <Ticks first={first} end={end} width={width} stepRate={stepRate} />
        {overrideSteps
          .filter((at) => at !== fault?.step)
          .map((at) => (
            <Marker
              key={`o:${at}`}
              step={at}
              first={first}
              end={end}
              glyph="◆"
              label={`${t.play.stepOverrideTag} ${at}`}
              title={`◆ ${at}`}
              tone="markerOverride"
              onSeek={() => seek(at)}
            />
          ))}
        {divergedAt !== null && (
          <Marker
            step={divergedAt}
            first={first}
            end={end}
            glyph="▲"
            label={t.play.diverged(divergedAt)}
            tone="markerDiverged"
            onSeek={() => seek(divergedAt)}
          />
        )}
        {fault !== null && (
          <Marker
            step={fault.step}
            first={first}
            end={end}
            glyph="⚡"
            label={
              overrideSteps.includes(fault.step)
                ? `◆ ${fault.step} · ${t.play.faulted(fault.step, fault.restoredStep)}`
                : t.play.faulted(fault.step, fault.restoredStep)
            }
            tone="markerFault"
            onSeek={() => seek(fault.restoredStep)}
          />
        )}
      </div>
      <ScrubberHover first={first} end={end} stepRate={stepRate} />
    </div>
  );
}

function Readout({ run }: { readonly run: PlayRun }) {
  const step = useStore(run.state, shownStep);
  const end = useStore(run.state, (state) => state.end);
  const digits = String(Math.max(end, step)).length;
  return (
    <>
      <span
        data-play-steps=""
        title={t.play.position}
        style={{ minWidth: `${digits * 2 + 9}ch` }}
        {...stylex.props(shared.number, styles.step)}
      >
        {t.play.steps(step, end)}
      </span>
      <span data-play-time="" title={t.play.time} {...stylex.props(shared.number, styles.time)}>
        {formatStepTime(step, run.stepRate)}
      </span>
    </>
  );
}

function Position({ run }: { readonly run: PlayRun }) {
  const scope = useStore(run.state, (state) => state.scope);
  const remoteReadOnly = useStore(
    run.state,
    (state) => state.remoteRoom?.kind === "local-readonly-replay",
  );
  return (
    <>
      <StatusBadge run={run} />
      <Scrubber run={run} />
      <Readout run={run} />
      <Tooltip
        text={
          scope === "retroactive-initial"
            ? t.play.scope.retroactiveInitialHelp
            : t.play.scope.stepOverrideHelp
        }
      >
        <Select
          label={t.play.scope.label}
          style={styles.scope}
          value={scope}
          disabled={remoteReadOnly}
          items={[
            { value: "retroactive-initial", title: t.play.scope.retroactiveInitial },
            { value: "step-override", title: t.play.scope.stepOverride },
          ]}
          onChange={(next) => run.setEditScope(next as EditScopeMode)}
        />
      </Tooltip>
    </>
  );
}

function SandboxPanelSlot({ play }: { readonly play: PlayService }) {
  const { run } = useStore(play.state, (state) => state);
  return <SandboxDevtoolsPanel run={run} onRestart={() => void play.restart()} />;
}

/** The game goes on with what it started with. */
function RestartButton({ play, run }: { readonly play: PlayService; readonly run: PlayRun }) {
  const documents = useSession((state) => state.documents);
  const data = useSession((state) => state.data);
  if (!run.isOutdated({ documents, data })) return null;
  return (
    <Button icon="reset" style={styles.restart} onClick={() => play.restart()}>
      {t.play.restart}
    </Button>
  );
}

export function Controls({ play }: { readonly play: PlayService }) {
  const editor = useEditor();
  const codeBridge = useOptionalCodeBridge();
  const nav = useOptionalNavigation();
  useEffect(() => {
    if (!codeBridge) return;
    return play.registerVisualModeSwitcher(() => {
      setUiPreviewWorkspaceActive(false);
      if (codeBridge.store.state.mode === "visual") return;
      if (nav) {
        nav.recordModeSwitch("visual");
        return;
      }
      void codeBridge.handoffCleanManagedTabs();
      codeBridge.store.setMode("visual");
    });
  }, [play, codeBridge, nav]);
  const { run, starting } = useStore(play.state, (state) => state);
  const file = useUi((state) => state.file);
  if (!run && starting) {
    return (
      <div {...stylex.props(styles.controls)}>
        <StopButton play={play} />
      </div>
    );
  }
  if (!run) {
    const isScene = file !== null && documentKind(file) === "scene";
    return (
      <Toolbar label={t.play.controls} style={styles.controls}>
        <IconButton
          icon="play"
          style={styles.start}
          label={isScene ? t.play.start : t.play.onlyScenes}
          shortcut={shortcutLabel("Mod+Enter")}
          disabled={!isScene}
          onClick={() => void editor.attempt(play.start())}
        />
        <Menu
          trigger={<IconButton small icon="down" label={t.play.startMenu} style={styles.where} />}
        >
          <MenuItems
            items={[
              {
                id: "open",
                title: t.play.start,
                icon: "play",
                hint: shortcutLabel("Mod+Enter"),
                disabled: !isScene,
                run: () => void editor.attempt(play.start()),
              },
              {
                id: "first",
                title: t.play.fromStart,
                icon: "playFromStart",
                hint: shortcutLabel("Mod+Shift+Enter"),
                run: () => void editor.attempt(play.start("first")),
              },
              {
                id: "importRepro",
                title: t.play.importRepro,
                icon: "timeline",
                run: () => void editor.attempt(pickAndImportRepro(play)),
              },
            ]}
          />
        </Menu>
      </Toolbar>
    );
  }
  return <RunControls play={play} run={run} />;
}

function StopButton({ play }: { readonly play: PlayService }) {
  return (
    <IconButton
      icon="stop"
      tone="running"
      style={styles.stop}
      label={t.play.stop}
      shortcut={shortcutLabel("Mod+Enter")}
      onClick={() => play.stop()}
    />
  );
}

function downloadTextFile(filename: string, content: string): void {
  if (typeof document === "undefined" || typeof Blob === "undefined") return;
  const blob = new Blob([content], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function pickAndImportRepro(play: PlayService): Promise<void> {
  if (typeof document === "undefined") return;
  const text = await new Promise<string | null>((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = ".takten-repro,application/json";
    input.onchange = () => {
      const file = input.files?.[0];
      if (!file) {
        resolve(null);
        return;
      }
      file.text().then(resolve, () => resolve(null));
    };
    input.click();
  });
  if (text !== null) {
    await play.importReproJson(text);
  }
}

function RunEnvControls({ play, run }: { readonly play: PlayService; readonly run: PlayRun }) {
  const editor = useEditor();
  const runEnv = useStore(run.state, (state) => state.runEnv);
  const remoteRoom = useStore(run.state, (state) => state.remoteRoom);
  const viewportFit = useStore(play.viewportFit, (state) => state.mode);
  const playErrors = useStore(play.log.state, (state) => countActiveErrors(state.entries, "play"));
  const errorBtn =
    playErrors > 0 ? (
      <Button
        look="plain"
        data-play-error-badge=""
        title="Open Console to inspect Play errors"
        style={styles.playErrorBadge}
        onClick={() => {
          editor.showPanel("console");
          focusPanel(editor.workspace, "console");
        }}
      >
        <Icon name="problem" size={12} />
        <span>{`${playErrors} ${playErrors === 1 ? "error" : "errors"}`}</span>
      </Button>
    ) : null;
  const exportBtn = (
    <Button
      data-play-export-repro=""
      style={styles.exportBtn}
      onClick={() => {
        const { filename, json } = run.exportRepro();
        downloadTextFile(filename, json);
      }}
    >
      {t.play.sandbox.exportRepro}
    </Button>
  );

  const isRemote = remoteRoom?.kind === "local-readonly-replay";
  const diverged = !isRemote && runEnv.mode === "live-dev" && runEnv.sync === "diverged-dry-run";
  const isLiveOrRemote = isRemote || runEnv.mode === "live-dev";

  const triggerLabel = isRemote
    ? t.play.envRemoteShort
    : runEnv.mode === "sandbox"
      ? t.play.sandbox.envSandbox(runEnv.rpcBackend)
      : diverged
        ? t.play.envLiveDivergedShort(runEnv.divergedAtStep)
        : t.play.envLiveShort;

  const triggerTooltip = isRemote
    ? t.play.sandbox.remoteReplayStatus(remoteRoom.behindSeconds, remoteRoom.behindSteps)
    : runEnv.mode === "sandbox"
      ? t.play.sandbox.envSandbox(runEnv.rpcBackend)
      : diverged
        ? t.play.sandbox.envLiveDiverged(runEnv.divergedAtStep)
        : t.play.sandbox.envLiveAttached;

  const sandboxLabel = t.play.sandbox.envSandbox(
    runEnv.mode === "sandbox" ? runEnv.rpcBackend : run.defaultSandboxBackend,
  );
  const menuItems = isRemote
    ? [
        {
          id: "catchUp",
          title: t.play.sandbox.catchUpLive,
          run: () => run.catchUpRemoteRoom(),
        },
        {
          id: "devtools",
          title: t.play.openDevtools,
          run: () => editor.showPanel("sandbox"),
        },
      ]
    : [
        {
          id: "switchToSandbox",
          title: `${runEnv.mode === "sandbox" ? "✓ " : ""}${sandboxLabel}`,
          run: () => run.switchToSandbox(run.defaultSandboxBackend),
        },
        {
          id: "switchToLive",
          title: `${runEnv.mode === "live-dev" ? "✓ " : ""}${t.play.sandbox.switchToLive}`,
          run: () => run.switchToLiveDev(),
        },
        ...(diverged
          ? [
              {
                id: "reconnect",
                title: t.play.sandbox.reconnectLive,
                run: () => run.reconnectLiveDev(),
              },
              {
                id: "restartLive",
                title: t.play.sandbox.restartLive,
                run: () =>
                  play.restart({ initialRunEnv: { mode: "live-dev", sync: "live-attached" } }),
              },
            ]
          : []),
        {
          id: "devtools",
          title: t.play.openDevtools,
          run: () => editor.showPanel("sandbox"),
        },
      ];

  return (
    <div {...stylex.props(styles.debugRight)}>
      <Select
        label={t.play.viewportFit}
        data-play-viewport-fit=""
        style={styles.viewportFit}
        value={viewportFit}
        items={[
          { value: "fit-16-9", title: t.play.fit16by9 },
          { value: "fill", title: t.play.fill },
        ]}
        onChange={(next) => play.setViewportFit(next as ViewportFitMode)}
      />
      {errorBtn}
      <Menu
        trigger={
          <Button
            look="plain"
            title={triggerTooltip}
            aria-label={`${t.play.sandboxMenu}: ${triggerLabel}`}
            data-play-env-trigger=""
            style={[styles.envTrigger, isLiveOrRemote && styles.envLiveAmber]}
          >
            <span>{triggerLabel}</span>
            <Icon name="down" size={12} />
          </Button>
        }
      >
        <MenuItems items={menuItems} />
      </Menu>
      {exportBtn}
    </div>
  );
}

/** Primary Play transport rendered inside the global TopBar. */
export function RunControls({ play, run }: { readonly play: PlayService; readonly run: PlayRun }) {
  const editor = useEditor();
  const running = useStore(run.state, (state) => state.mode === "running");
  const atFirst = useStore(run.state, ({ step, first }) => step <= first || step <= 0);
  // Only of a game that rests: a scrubber on its way changes this with every frame.
  const later = useStore(run.state, ({ lifecycle, step, end }) =>
    lifecycle.kind === "paused" ? end - step : 0,
  );
  const diverged = useStore(run.state, (state) => state.divergedAt !== null);
  const speed = useStore(run.speedState, (state) => state.speed);
  const remoteReadOnly = useStore(
    run.state,
    (state) => state.remoteRoom?.kind === "local-readonly-replay",
  );
  const canStepBackward = !remoteReadOnly && !atFirst;
  // Going on from an earlier step drops what was played after it, which is said before it is done.
  const resumeLabel = diverged
    ? t.play.resumeLatest
    : later > 0 && !remoteReadOnly
      ? t.play.resumeBranch(later)
      : t.play.resume;
  return (
    <Toolbar label={t.play.controls} style={styles.controls}>
      <StopButton play={play} />
      <IconButton
        icon={running ? "pause" : "play"}
        label={running ? t.play.pause : resumeLabel}
        shortcut="F9"
        style={!running && styles.paused}
        onClick={() => togglePause(run)}
      />
      <IconButton
        icon={STEP_BACKWARD_ICON}
        label={t.play.stepBackward}
        shortcut={shortcutLabel("Shift+F10")}
        disabled={!canStepBackward}
        onClick={() => {
          try {
            run.stepBy(-1);
          } catch (error) {
            editor.report(error);
          }
        }}
      />
      <IconButton
        icon="step"
        label={running ? t.play.stepRunning : t.play.step}
        shortcut="F10"
        disabled={remoteReadOnly}
        onClick={() => run.stepOnce()}
      />
      <Select
        label={t.play.playSpeed}
        style={styles.speed}
        value={speed}
        items={PLAY_SPEED_ITEMS}
        onChange={(next) => run.setSpeed(next as PlaySpeed)}
      />
    </Toolbar>
  );
}

/** Secondary Play debugging sub-toolbar docked beneath TopBar during Play mode. */
export function PlayDebugControls({
  play,
  run,
}: {
  readonly play: PlayService;
  readonly run: PlayRun;
}) {
  const running = useStore(run.state, (state) => state.mode === "running");
  const overlapCount = useStore(run.state, (state) => state.overlapCount);
  const activeScene = useStore(run.state, (state) => state.activeScene ?? run.from ?? "");
  const openFile = useUi((state) => state.file);
  const liveEditCount = useStore(play.edits, countActivePlayEdits);
  const editor = useEditor();
  const remoteReadOnly = useStore(
    run.state,
    (state) => state.remoteRoom?.kind === "local-readonly-replay",
  );
  const showPushOut = !running && !remoteReadOnly && overlapCount > 0;
  const activeSceneShort = activeScene ? (activeScene.split("/").pop() ?? activeScene) : "";
  const offPlayTab =
    openFile !== null &&
    activeScene.length > 0 &&
    openFile !== activeScene &&
    openFile !== run.from;

  return (
    <div data-play-debug-bar="" {...stylex.props(styles.debugBar)}>
      <Toolbar label={t.play.timeline} style={styles.debugLeft}>
        <Position run={run} />
        {activeSceneShort && (
          <span
            data-play-active-scene=""
            title={t.play.playingScene(activeScene)}
            {...stylex.props(styles.activeSceneChip)}
          >
            {t.play.playingScene(activeSceneShort)}
          </span>
        )}
        {offPlayTab && (
          <Button
            look="quiet"
            data-play-return-tab=""
            onClick={() =>
              editor.open(editor.canOpen(activeScene) ? activeScene : (run.from ?? activeScene), {
                recordHistory: false,
              })
            }
          >
            {t.play.returnToPlay}
          </Button>
        )}
        {liveEditCount > 0 && (
          <Button
            look="quiet"
            data-play-live-edits=""
            title={t.play.liveEditsTooltip}
            style={[styles.liveEditsBadge, shared.number]}
            onClick={() => play.inspectPendingEdits()}
          >
            {t.play.liveEdits(liveEditCount)}
          </Button>
        )}
        {showPushOut && <Button onClick={() => run.pushOutOverlaps()}>{t.play.pushOutMtv}</Button>}
        <RestartButton play={play} run={run} />
      </Toolbar>
      <RunEnvControls play={play} run={run} />
    </div>
  );
}

export function PlayDebugBar({ play }: { readonly play: PlayService }) {
  const { run } = useStore(play.state, (state) => state);
  if (!run) return null;
  return <PlayDebugControls play={play} run={run} />;
}

/** Provides `PlayServiceKey` for the editor plugin host. */
export const createPlayServicePlugin = (log: ConsoleLog) =>
  definePlugin({
    name: "editor-play-service",
    requires: [EditorServiceKey],
    provides: [PlayServiceKey],
    layer: () =>
      Layer.effect(
        PlayServiceKey,
        Effect.gen(function* () {
          const editor = yield* EditorServiceKey;
          const play = new PlayService(editor, log);
          yield* Effect.addFinalizer(() => Effect.sync(() => play.end()));
          return play;
        }),
      ),
  });

/** Play mode: the controls in the top bar, their shortcuts, and writing running values back. */
export const playPlugin = definePlugin({
  name: "editor-play",
  requires: [EditorServiceKey, PlayServiceKey],
  layer: () =>
    Layer.effectDiscard(
      Effect.gen(function* () {
        const editor = yield* EditorServiceKey;
        const play = yield* PlayServiceKey;
        const owner = "editor-play";
        const current = () => play.state.state.run;
        const canStop = () => current() !== null || play.state.state.starting;
        const needRun = () => (current() ? null : t.blocked.run);
        const needWritableRun = () =>
          needRun() ?? (current()?.isRemoteReadOnly() ? t.play.sandbox.remoteReplayReadOnly : null);
        const pauseTitle = () =>
          current()?.state.state.mode === "paused" ? t.play.resume : t.play.pause;
        const { writing } = play;
        yield* Effect.addFinalizer(() => Effect.sync(() => play.end()));
        yield* Effect.acquireRelease(
          Effect.sync(() => writing.afterReload()),
          (stop) => Effect.sync(stop),
        );
        yield* editor.panel(
          {
            id: "play",
            title: t.play.start,
            icon: "play",
            area: "top",
            render: () => (
              <>
                <Controls play={play} />
                <WriteBackDialog writing={writing} />
              </>
            ),
          },
          owner,
        );
        yield* editor.panel(
          {
            id: "playDebug",
            title: t.play.controls,
            icon: "play",
            area: "subtop",
            render: () => <PlayDebugBar play={play} />,
          },
          owner,
        );
        yield* editor.panel(
          {
            id: "sandbox",
            title: t.play.sandbox.panel,
            icon: "settings",
            area: "bottom",
            ownScroll: true,
            empty: () => current() === null,
            render: () => <SandboxPanelSlot play={play} />,
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.toggle",
            title: () => (canStop() ? t.play.stop : t.play.start),
            icon: "play",
            shortcut: "Mod+Enter",
            blocked() {
              const { file } = editor.ui.state;
              const can = canStop() || (file !== null && documentKind(file) === "scene");
              return can ? null : t.blocked.scene;
            },
            run: () => (canStop() ? play.stop() : play.start()),
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.fromStart",
            title: t.play.fromStart,
            icon: "playFromStart",
            shortcut: "Mod+Shift+Enter",
            blocked: () => (canStop() ? t.blocked.stop : null),
            run: () => play.start("first"),
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.restart",
            title: t.play.restart,
            icon: "playFromStart",
            blocked: needRun,
            run: () => play.restart(),
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.toggleRunEnv",
            title: () => {
              const run = current();
              if (!run) return COMMAND_DIALOG_MESSAGES.commands.playToggleRunEnv;
              return run.state.state.runEnv.mode === "sandbox"
                ? t.play.sandbox.switchToLive
                : t.play.sandbox.switchToSandbox;
            },
            icon: "settings",
            blocked: needWritableRun,
            run: () => {
              const run = current();
              if (!run) return;
              if (run.state.state.runEnv.mode === "sandbox") run.switchToLiveDev();
              else run.switchToSandbox(run.defaultSandboxBackend);
            },
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.pause",
            title: pauseTitle,
            icon: () => (current()?.state.state.mode === "running" ? "pause" : "play"),
            shortcut: "F9",
            blocked: needRun,
            run() {
              const run = current();
              if (run) togglePause(run);
            },
          },
          owner,
        );
        // The keys of every player and editor of films. Not while the game or a text has the keys.
        const stepKeys = [
          { id: "play.pause.space", title: pauseTitle, shortcut: "Space", by: 0, hidden: true },
          {
            id: "play.stepBackward.key",
            title: t.play.stepBackward,
            shortcut: ",",
            by: -1,
            hidden: true,
          },
          { id: "play.step.key", title: t.play.step, shortcut: ".", by: 1, hidden: true },
          { id: "play.stepBackward10", title: t.play.stepBackward10, shortcut: "Shift+<", by: -10 },
          { id: "play.step10", title: t.play.step10, shortcut: "Shift+>", by: 10 },
        ] as const;
        for (const { id, title, shortcut, by, ...rest } of stepKeys) {
          yield* editor.action(
            {
              id,
              title,
              icon: by === 0 ? "pause" : by < 0 ? STEP_BACKWARD_ICON : "step",
              shortcut,
              ...rest,
              blocked: () =>
                by === 0
                  ? needRun()
                  : (needWritableRun() ??
                    (by > 0 || current()?.canStepBackward() ? null : t.play.atFirstStep)),
              run: () => {
                const run = current();
                if (!run) return;
                if (by === 0) togglePause(run);
                else run.stepBy(by);
              },
            },
            owner,
          );
        }
        yield* editor.action(
          {
            id: "play.step",
            title: t.play.step,
            icon: "step",
            shortcut: "F10",
            blocked: needWritableRun,
            run: () => {
              current()?.stepOnce();
            },
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.stepBackward",
            title: t.play.stepBackward,
            icon: STEP_BACKWARD_ICON,
            shortcut: "Shift+F10",
            blocked: () =>
              needWritableRun() ?? (current()?.canStepBackward() ? null : t.play.atFirstStep),
            run: () => {
              try {
                current()?.stepBy(-1);
              } catch (error) {
                editor.report(error);
              }
            },
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.pushOutMtv",
            icon: "reset",
            title: t.play.pushOutMtv,
            menu: "entity",
            blocked: () =>
              needWritableRun() ??
              (current()?.pausedOverlaps().items.length ? null : t.play.noOverlap),
            run: () => {
              current()?.pushOutOverlaps();
            },
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.exportRepro",
            icon: "save",
            title: t.play.sandbox.exportRepro,
            blocked: needRun,
            run: () => {
              const run = current();
              if (!run) return;
              const { filename, json } = run.exportRepro();
              downloadTextFile(filename, json);
            },
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.importRepro",
            icon: "timeline",
            title: t.play.importRepro,
            run: () => void editor.attempt(pickAndImportRepro(play)),
          },
          owner,
        );
        yield* editor.action(
          {
            id: "play.writeBack",
            icon: "save",
            title: t.play.writeBack,
            menu: "entity",
            blocked: () =>
              needWritableRun() ??
              (editor.ui.state.selection.length > 0 ? null : t.blocked.selection),
            run: () => writing.offerSelection(),
          },
          owner,
        );
      }),
    ),
});
