import { AudioMixer } from "@takten/audio";
import { reproScene } from "@takten/build/runtime";
import { documentKind, type SceneTarget, type SceneCatalogEntry } from "@takten/scene";
import { definePlugin } from "@takten/tools-host/plugins";
import * as stylex from "@stylexjs/stylex";
import { Context, Effect, Layer } from "effect";
import { useEffect, useState } from "react";

import {
  Button,
  Dialog,
  TextInput,
  Icon,
  IconButton,
  Menu,
  MenuItems,
  Select,
  shared,
  Toolbar,
  Tooltip,
} from "../../ui";
import { color, font, radius, size, space } from "../../ui/tokens.stylex";
import { useOptionalCodeBridge } from "../code/context";
import { countActiveErrors, type ConsoleLog } from "../console/log";
import { COMMAND_DIALOG_MESSAGES } from "../commandDialog/messages";
import { AudioInspector } from "./audioInspector";
import { DisplayMenu } from "./displayMenu";
import type { PlaySelection } from "./playInput";
import { EditorServiceKey, type EditorService } from "../editor";
import { useEditor, useUi } from "../hooks";
import { focusPanel } from "../layout/actions";
import { t } from "../messages";
import { useOptionalNavigation } from "../navigation/context";
import { runEditorPromise } from "../runtime";
import { shortcutLabel } from "../shortcuts";
import { setUiPreviewWorkspaceActive } from "../uiMode";
import { Store, useStore } from "../store";
import { PlayRuntimeError } from "../userError";
import { latestEdits, type EditScopeMode, type PlayEdits } from "./edits";
import type { EditorRunEnvState } from "./liveDevGuard";
import { PLAY_SPEEDS, PlayRun } from "./run";
import { WriteBack } from "./offer";
import { parseTaktenRepro, type TaktenRepro } from "./reproExport";
import {
  BACK_ICON,
  FIRST_ICON,
  blockedReason,
  playbackLabel,
  togglePause,
  Transport,
} from "./transport";
import { SandboxDevtoolsPanel } from "./sandboxPanel";
import { WriteBackDialog } from "./writeBack";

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

type StartOptions = PlaySelection & { readonly initialRunEnv?: EditorRunEnvState };

type ScenePicker = { readonly options?: StartOptions | undefined } & (
  | { readonly kind: "choice"; readonly file: string; readonly modes: readonly SceneCatalogEntry[] }
  | { readonly kind: "params"; readonly mode: SceneCatalogEntry }
);

/** Runs the project's game in the viewport. `run` is null while editing. */
export class PlayService {
  readonly state = new Store<{
    readonly run: PlayRun | null;
    readonly starting: boolean;
    readonly picker?: ScenePicker | null;
  }>({
    run: null,
    starting: false,
  });
  readonly viewportFit = new Store<{ readonly mode: ViewportFitMode }>({ mode: "fit-16-9" });
  /** What the person has set in running games and not decided about. */
  readonly edits: PlayEdits = new Store({ list: [] });
  readonly writing: WriteBack;
  /** Counts starts and stops: a game that was stopped while it opened is not shown any more. */
  private turn = 0;
  private opening: Promise<unknown> = Promise.resolve();
  private disposing: Promise<void> = Promise.resolve();
  private startingGame: AbortController | null = null;
  private importing: AbortController | null = null;
  /** What was selected when it started. */
  private selection: readonly string[] = [];
  private where: SceneTarget = "open";
  private readonly visualModeSwitchers = new Set<() => void>();
  /** Set by the viewport. */
  container: HTMLElement | null = null;

  constructor(
    private readonly editor: EditorService,
    readonly log: ConsoleLog,
  ) {
    this.writing = new WriteBack(
      editor,
      this.edits,
      () => this.state.state.run?.writeBackRestriction() ?? null,
      () => this.state.state.run?.revision,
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
  async start(where: SceneTarget = "open", options?: StartOptions): Promise<void> {
    const { editor } = this;
    const { file } = editor.ui.state;
    const { container } = this;
    const { run, starting } = this.state.state;
    if (run || starting || !container) return;
    // What was set in the last run has to be decided about first.
    if (this.writing.state.offer) return;
    if (where === "open") {
      if (file === null) where = "first";
      else {
        const modes = (editor.project.modes ?? []).filter((mode) => mode.layout === file);
        if (modes.length > 1) {
          this.state.set({ picker: { kind: "choice", file, modes, options } });
          return;
        }
        if (modes[0]) return this.selectMode(modes[0], options);
        where = file;
      }
    }
    for (const switchToVisual of this.visualModeSwitchers) {
      switchToVisual();
    }
    const scene = where === "first" ? undefined : where;
    this.selection = editor.ui.state.selection;
    this.where = where;
    this.importing?.abort();
    const turn = ++this.turn;
    this.state.set({ starting: true, picker: null });
    await Promise.all([this.opening, this.disposing]);
    if (turn !== this.turn) return;
    this.log.playing = true;
    this.log.restarts("play");
    const opened = this.open(turn, container, scene, options);
    this.opening = Promise.allSettled([opened]);
    await opened;
  }

  async selectMode(mode: SceneCatalogEntry, options?: StartOptions): Promise<void> {
    if (mode.params) {
      this.state.set({ picker: { kind: "params", mode, options } });
      return;
    }
    await this.start({ id: mode.id }, options);
  }

  private async open(
    turn: number,
    container: HTMLElement,
    scene?: SceneTarget,
    options?: StartOptions,
  ): Promise<void> {
    let run: PlayRun | null = null;
    const request = new AbortController();
    this.startingGame = request;
    const signal = options?.signal
      ? AbortSignal.any([options.signal, request.signal])
      : request.signal;
    try {
      run = await PlayRun.open(this.editor, container, scene, this.log, this.edits, {
        ...options,
        signal,
      });
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (this.startingGame === request) this.startingGame = null;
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
  restart(options?: StartOptions): void {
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

  takeOver(): void {
    const { run } = this.state.state;
    if (!run?.state.state.playback.canTakeOver || this.writing.state.offer) return;
    if (run.timeline.inAttempt && run.timeline.step < run.timeline.end) {
      this.leave("take-over", () => {
        run.takeOver();
        // Timeline rewind marks the abandoned suffix and prunes its undo history.
        this.edits.set({ list: this.edits.state.list.filter((edit) => !edit.rewound) });
      });
    } else {
      run.takeOver();
    }
  }

  returnToOriginal(): void {
    const { run } = this.state.state;
    if (!run?.state.state.playback.canReturnOriginal) return;
    this.leave("return-original", () => run.returnToOriginal());
  }

  returnToLive(): void {
    if (!this.writing.state.offer) this.state.state.run?.returnToLive();
  }

  reconnectLiveDev(): void {
    const { run } = this.state.state;
    if (!run || this.writing.state.offer || run.state.state.runEnv.mode !== "live-dev") return;
    if (run.timeline.inAttempt) {
      this.leave("return-original", () => run.reconnectLiveDev());
    } else {
      run.reconnectLiveDev();
    }
  }

  setViewportFit(mode: ViewportFitMode): void {
    this.viewportFit.set({ mode });
  }

  /** Opens `WriteBackDialog` for inspecting or discarding pending runtime edits without stopping Play. */
  inspectPendingEdits(): void {
    const { run } = this.state.state;
    if (!run?.state.state.playback.canReturnOriginal || this.writing.state.offer) return;
    const { mode } = run.state.state;
    run.pause();
    this.writing.ask(
      { to: "inspect", back: mode },
      () => run.returnToOriginal(),
      () => {
        if (mode === "running") run.resume();
      },
    );
  }

  /** Reserve the request before reading the file so slow reads cannot win a later import. */
  async importReproJson(source: string | (() => Promise<string | null>)): Promise<void> {
    const { offer, writing } = this.writing.state;
    if (writing || (offer && offer.leaving?.to !== "import")) return;
    if (this.state.state.starting && !this.importing) return;
    this.importing?.abort();
    const request = new AbortController();
    this.importing = request;
    try {
      const text = typeof source === "string" ? source : await source();
      if (request.signal.aborted || text === null) return;
      const repro = parseTaktenRepro(text);
      const turn = ++this.turn;
      const ready = Promise.all([this.opening, this.disposing]);
      const opening = ready.then(async () => {
        if (!request.signal.aborted) await this.prepareImport(repro, request.signal);
      });
      this.opening = Promise.allSettled([opening]);
      this.state.set({ starting: true });
      try {
        await opening;
      } finally {
        if (turn === this.turn) this.state.set({ starting: false });
      }
    } catch (error) {
      if (!request.signal.aborted) throw error;
    } finally {
      if (this.importing === request) this.importing = null;
    }
  }

  private async prepareImport(repro: TaktenRepro, signal: AbortSignal): Promise<void> {
    const { editor, container } = this;
    if (!container) throw new PlayRuntimeError("Play viewport is unavailable");
    const { run } = this.state.state;
    const scene = reproScene(repro);
    const { codeHash } = editor.project;
    const { buildId, version } = editor.requireContent();
    const { status, assets, documents, data } = editor.connection.state;
    const resume = run?.suspendFrames();
    let candidate: PlayRun | undefined;
    try {
      candidate = await PlayRun.open(editor, container, scene, this.log, this.edits, {
        repro,
        signal,
      });
      if (signal.aborted) return;
      const pending = this.edits.state;
      const accepted = await new Promise<boolean>((resolve) => {
        signal.addEventListener("abort", () => this.writing.cancelImport(), { once: true });
        this.writing.ask(
          { to: "import", back: run?.state.state.mode ?? "paused" },
          () => resolve(true),
          () => resolve(false),
        );
      });
      if (!accepted || signal.aborted) return;
      const expectedRevision = candidate.revision;
      await runEditorPromise(
        Effect.promise(() => editor.connection.request({ type: "list", expectedRevision })),
        signal,
      );
      if (signal.aborted) return;
      const content = editor.requireContent();
      const now = editor.connection.state;
      if (
        this.container !== container ||
        this.state.state.run !== run ||
        this.edits.state !== pending ||
        this.writing.state.offer ||
        editor.project.codeHash !== codeHash ||
        content.buildId !== buildId ||
        content.version !== version ||
        now.status.revision !== status.revision ||
        now.assets !== assets ||
        now.documents !== documents ||
        now.data !== data
      ) {
        throw new PlayRuntimeError("Project or play session changed during import");
      }
      for (const switchToVisual of this.visualModeSwitchers) switchToVisual();
      if (signal.aborted || this.container !== container) return;
      candidate.activateImport(this.edits);
      this.selection = editor.ui.state.selection;
      this.where = scene ?? "first";
      this.log.playing = true;
      this.log.restarts("play");
      const next = candidate;
      candidate = undefined;
      this.state.set({ run: next, starting: false, picker: null });
      if (run) {
        this.disposing = run.dispose();
        await this.disposing;
      }
      const result = next.reproResult;
      if (result && result.verdict !== "verified" && this.state.state.run === next) {
        editor.notices.add({ type: "warning", title: result.summary });
      }
    } finally {
      await candidate?.dispose();
      if (this.state.state.run === run) resume?.();
    }
  }

  /** What the person has set in it would be gone with the game. */
  private leave(to: "stop" | "restart" | "return-original" | "take-over", then: () => void): void {
    if (this.writing.state.offer) return;
    this.importing?.abort();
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
    this.startingGame?.abort();
    this.importing?.abort();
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
  choices: {
    display: "flex",
    flexDirection: "column",
    padding: space.l,
    gap: space.m,
    overflow: "auto",
    maxHeight: "55vh",
  },
  params: { display: "flex", alignItems: "center", gap: space.m, padding: space.l },
  sandbox: { display: "grid", gridTemplateRows: "auto minmax(0,1fr)", height: "100%" },
  inspector: {
    display: "flex",
    gap: space.s,
    alignItems: "center",
    flexWrap: "wrap",
    padding: space.m,
    fontSize: size.small,
  },
  scope: { width: 112, flexShrink: 0 },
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

function SandboxPanelSlot({ play }: { readonly play: PlayService }) {
  const run = useStore(play.state, (state) => state.run);
  return (
    <div {...stylex.props(styles.sandbox)}>
      {run && <RunEnvControls play={play} run={run} />}
      <SandboxDevtoolsPanel run={run} onRestart={() => void play.restart()} />
    </div>
  );
}

export function PlayInspector({ play }: { play: PlayService }) {
  const run = useStore(play.state, (state) => state.run);
  return run && <EditScope run={run} play={play} />;
}

function EditScope({ play, run }: { play: PlayService; run: PlayRun }) {
  const { scope, playback, first, mode, overlapCount } = useStore(run.state, (state) => state);
  const count = useStore(
    play.edits,
    (state) =>
      countActivePlayEdits(state) +
      latestEdits(
        state.list.filter((edit) => edit.scope?.kind === "step-override" && !edit.rewound),
      ).length,
  );
  const editable =
    !playback.restriction &&
    !["seeking", "waiting", "blocked", "replaying"].includes(playback.phase);
  const selected = useUi((state) => state.selection[0]);
  const mixer = run.app.tryGet(AudioMixer);
  const entity = mixer && selected ? run.liveEntity(selected) : undefined;
  const paused = editable && mode === "paused";
  const items: { value: EditScopeMode; title: string; disabled?: boolean }[] = [
    { value: "retroactive-initial", title: t.play.scope.retroactiveInitial, disabled: first > 0 },
    { value: "step-override", title: t.play.scope.stepOverride },
  ];
  return (
    <>
      <div {...stylex.props(styles.inspector)}>
        <span>{t.play.scope.label}</span>
        <Tooltip
          text={
            first > 0
              ? t.play.scope.missingInitial
              : scope === "retroactive-initial"
                ? t.play.scope.retroactiveInitialHelp
                : t.play.scope.stepOverrideHelp
          }
        >
          <Select
            label={t.play.scope.label}
            style={styles.scope}
            value={scope}
            disabled={!editable}
            items={items}
            onChange={(value) => run.setEditScope(value)}
          />
        </Tooltip>
        {count > 0 && (
          <Button
            look="quiet"
            data-play-live-edits=""
            disabled={!playback.canReturnOriginal}
            title={t.play.liveEditsTooltip}
            style={[styles.liveEditsBadge, shared.number]}
            onClick={() => play.inspectPendingEdits()}
          >
            {t.play.liveEdits(count)}
          </Button>
        )}
        {paused && overlapCount > 0 && (
          <Button onClick={() => run.pushOutOverlaps()}>{t.play.pushOutMtv}</Button>
        )}
      </div>
      {mixer &&
        entity !== undefined &&
        mixer
          .inspectSources()
          .filter((source) => source.world === "game" && source.entity === entity)
          .map((source) => (
            <AudioInspector
              key={`${source.dimension}/${entity}/${paused}/${run.app.timelineEpoch}`}
              mixer={mixer}
              source={source}
              paused={paused}
            />
          ))}
    </>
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
  const { run, starting, picker } = useStore(play.state, (state) => state);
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
    const canPlay = isScene || file === null;
    const modes = editor.project.modes ?? [];
    return (
      <Toolbar label={t.play.controls} style={styles.controls}>
        <IconButton
          icon="play"
          style={styles.start}
          label={file === null ? t.play.fromStart : isScene ? t.play.start : t.play.onlyScenes}
          shortcut={shortcutLabel("Mod+Enter")}
          disabled={!canPlay}
          onClick={() => void editor.attempt(play.start())}
        />
        <Menu
          trigger={<IconButton small icon="down" label={t.play.startMenu} style={styles.where} />}
        >
          <MenuItems
            items={[
              {
                id: "open",
                title: t.play.layoutOnly,
                icon: "play",
                disabled: !isScene,
                run: () => file !== null && void editor.attempt(play.start(file)),
              },
              ...modes.map((mode) => ({
                id: "definition:" + mode.id,
                title: t.play.mode(mode.id),
                hint: mode.layout,
                run: () => void editor.attempt(play.selectMode(mode)),
              })),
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
        {picker && <ScenePickerDialog key={picker.kind} play={play} picker={picker} />}
      </Toolbar>
    );
  }
  return <RunControls play={play} />;
}

function ScenePickerDialog({
  play,
  picker,
}: {
  readonly play: PlayService;
  readonly picker: ScenePicker;
}) {
  const editor = useEditor();
  const start = editor.project.startTarget;
  const [value, setValue] = useState(() =>
    picker.kind === "params" && typeof start === "object" && start.id === picker.mode.id
      ? (JSON.stringify(start.params) ?? "")
      : "",
  );
  const close = () => play.state.set({ picker: null });
  if (picker.kind === "choice") {
    return (
      <Dialog open titled label={t.play.chooseMode} onClose={close}>
        <div {...stylex.props(styles.choices)}>
          {picker.modes.map((mode) => (
            <Button
              key={mode.id}
              onClick={() => void editor.attempt(play.selectMode(mode, picker.options))}
            >
              {t.play.mode(mode.id)}
            </Button>
          ))}
          <Button onClick={() => void editor.attempt(play.start(picker.file, picker.options))}>
            {t.play.layoutOnly}
          </Button>
        </div>
      </Dialog>
    );
  }
  const { mode } = picker;
  const submit = async () => {
    const params: unknown = value.trim() === "" ? undefined : JSON.parse(value);
    await play.start({ id: mode.id, params }, picker.options);
  };
  return (
    <Dialog open titled label={t.play.mode(mode.id)} onClose={close}>
      <form
        {...stylex.props(styles.params)}
        onSubmit={(event) => {
          event.preventDefault();
          void editor.attempt(submit());
        }}
      >
        <TextInput
          label={t.play.modeParams}
          value={value}
          onChange={setValue}
          placeholder={t.play.modeParams}
          title={JSON.stringify(mode.params?.schema)}
        />
        <Button type="submit">{t.play.start}</Button>
      </form>
    </Dialog>
  );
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
  await play.importReproJson(
    () =>
      new Promise<string | null>((resolve) => {
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".takten-repro,application/json";
        input.oncancel = () => resolve(null);
        input.onchange = () => resolve(input.files?.[0]?.text() ?? null);
        input.click();
      }),
  );
}

export function RunEnvControls({
  play,
  run,
}: {
  readonly play: PlayService;
  readonly run: PlayRun;
}) {
  const editor = useEditor();
  const runEnv = useStore(run.state, (state) => state.runEnv);
  const remoteRoom = useStore(run.state, (state) => state.remoteRoom);
  const playErrors = useStore(play.log.state, (state) => countActiveErrors(state.entries, "play"));
  const errorBtn =
    playErrors > 0 ? (
      <Button
        look="plain"
        data-play-error-badge=""
        title={t.play.openConsole}
        style={styles.playErrorBadge}
        onClick={() => {
          editor.showPanel("console");
          focusPanel(editor.workspace, "console");
        }}
      >
        <Icon name="problem" size={12} />
        <span>{t.play.errors(playErrors)}</span>
      </Button>
    ) : null;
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
                run: () => play.reconnectLiveDev(),
              },
              {
                id: "restartLive",
                title: t.play.sandbox.restartLive,
                run: () =>
                  play.restart({ initialRunEnv: { mode: "live-dev", sync: "live-attached" } }),
              },
            ]
          : []),
      ];

  return (
    <div {...stylex.props(styles.inspector)}>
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
    </div>
  );
}

export function RunControls({ play }: { play: PlayService }) {
  return (
    <Toolbar label={t.play.controls} style={styles.controls}>
      <StopButton play={play} />
      <IconButton icon="reset" label={t.play.restart} onClick={() => play.restart()} />
    </Toolbar>
  );
}

function exportRecording(run: PlayRun) {
  const { filename, json } = run.exportRepro();
  downloadTextFile(filename, json);
}

export function PlayDebugControls({ play, run }: { play: PlayService; run: PlayRun }) {
  const editor = useEditor();
  const canReturnLive = useStore(run.state, (state) => state.playback.canReturnLive);
  const canRetake = useStore(
    run.state,
    ({ playback }) => playback.source === "attempt" && playback.canTakeOver,
  );
  const errors = useStore(play.log.state, (state) => countActiveErrors(state.entries, "play"));
  return (
    <Transport
      play={play}
      run={run}
      display={<DisplayMenu play={play} run={run} />}
      recording={
        <Menu
          trigger={<IconButton icon={errors ? "problem" : "history"} label={t.play.recording} />}
        >
          <MenuItems
            items={[
              ...(canRetake
                ? [{ id: "takeOver", title: t.play.takeOver, run: () => play.takeOver() }]
                : []),
              ...(canReturnLive
                ? [{ id: "return", title: t.play.returnLive, run: () => play.returnToLive() }]
                : []),
              {
                id: "export",
                title: t.play.exportRepro,
                icon: "save",
                run: () => exportRecording(run),
              },
              {
                id: "import",
                title: t.play.importRepro,
                icon: "timeline",
                run: () => void editor.attempt(pickAndImportRepro(play)),
              },
              {
                id: "sandbox",
                title: t.play.openDevtools,
                icon: "settings",
                run: () => editor.showPanel("sandbox"),
              },
              {
                id: "console",
                title: t.play.openConsole,
                icon: "problem",
                run: () => editor.showPanel("console"),
              },
            ]}
          />
        </Menu>
      }
    />
  );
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
        const needWritableRun = () => needRun() ?? current()?.writeBackRestriction() ?? null;
        const pauseTitle = () => {
          const run = current();
          return run ? playbackLabel(run.state.state) : t.play.pause;
        };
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
                <WriteBackDialog writing={writing} play={play} onExport={exportRecording} />
              </>
            ),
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
              const can = canStop() || file === null || documentKind(file) === "scene";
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
        const playbackActions = [
          {
            id: "play.pause",
            title: pauseTitle,
            icon: () =>
              current()?.state.state.mode === "running" ? ("pause" as const) : ("play" as const),
            shortcut: "F9",
            permission: "canPlay",
            run: togglePause,
          },
          {
            id: "play.pause.space",
            title: pauseTitle,
            shortcut: "Space",
            hidden: true,
            permission: "canPlay",
            run: togglePause,
          },
          {
            id: "play.first",
            title: t.play.first,
            icon: FIRST_ICON,
            permission: "canSeek",
            run: (run: PlayRun) => run.requestSeek(run.state.state.first),
          },
          {
            id: "play.last",
            title: t.play.last,
            icon: "step",
            permission: "canSeek",
            run: (run: PlayRun) => run.requestSeek(run.state.state.end),
          },
          {
            id: "play.takeOver",
            title: t.play.takeOver,
            permission: "canTakeOver",
            run: () => play.takeOver(),
          },
          {
            id: "play.returnToOriginal",
            title: t.play.returnOriginal,
            permission: "canReturnOriginal",
            run: () => play.returnToOriginal(),
          },
          {
            id: "play.returnToLive",
            title: t.play.returnLive,
            permission: "canReturnLive",
            run: () => play.returnToLive(),
          },
          ...PLAY_SPEEDS.map((speed) => ({
            id: `play.speed.${speed}`,
            title: `${t.play.playSpeed} ${speed}×`,
            permission: "canChangeSpeed" as const,
            run: (run: PlayRun) => run.setSpeed(speed),
          })),
          ...(
            [
              {
                id: "play.stepBackward",
                title: t.play.stepBackward,
                shortcut: "Shift+F10",
                by: -1,
              },
              { id: "play.step", title: t.play.step, shortcut: "F10", by: 1 },
              {
                id: "play.stepBackward.key",
                title: t.play.stepBackward,
                shortcut: "Comma",
                by: -1,
                hidden: true,
              },
              { id: "play.step.key", title: t.play.step, shortcut: "Period", by: 1, hidden: true },
              {
                id: "play.stepBackward10",
                title: t.play.stepBackward10,
                shortcut: "Shift+Comma",
                by: -10,
              },
              { id: "play.step10", title: t.play.step10, shortcut: "Shift+Period", by: 10 },
            ] as const
          ).map(({ by, ...action }) => ({
            ...action,
            icon: by < 0 ? BACK_ICON : ("chevron" as const),
            permission: by < 0 ? ("canStepBackward" as const) : ("canStepForward" as const),
            run: (run: PlayRun) => run.stepBy(by),
          })),
        ] as const;
        for (const { permission, run, ...action } of playbackActions) {
          yield* editor.action(
            {
              ...action,
              blocked() {
                const active = current();
                return active ? blockedReason(active.state.state, permission) : t.play.noRun;
              },
              run() {
                const active = current();
                if (active?.state.state.playback[permission]) run(active);
              },
            },
            owner,
          );
        }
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
              exportRecording(run);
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
