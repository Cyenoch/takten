import { Assets, type AssetRegistry } from "@takten/assets";
import type { AnyPlugin, App } from "@takten/core";
import type { RawResourceDef } from "@takten/ecs";
import { logger, logStepsFrom } from "@takten/log";
import type { PlatformApi } from "@takten/platform";
import {
  base64ToBytes,
  bytesToBase64,
  DEFAULT_INPUT_HOOKS,
  formatDivergence,
  layoutHash,
  recordingFromBytes,
  recordingToBytes,
  ReplayError,
  ReplayPlayer,
  type Divergence,
  type Recorder,
  type Recording,
  type ReplayCheckpoints,
  type ReplayErrorCode,
} from "@takten/replay";
import { Effect } from "effect";

import type { GameModule } from "./createGameApp";
import { writeInput } from "./gameRun";
import { askedScene, type RunHashes } from "./runHashes";

const log = logger("dev");

export interface HotUiModuleChange {
  readonly path: string;
  readonly url: string;
  readonly hmrUrl?: string;
}

export interface HotSystemModuleChange {
  readonly path: string;
  readonly url: string;
}

export interface HotSystemSwapResult {
  readonly ok: boolean;
  readonly reason?: "layout-changed" | "swap-error" | "unmatched";
  readonly swappedSystems?: readonly { readonly phase: string; readonly name: string }[];
  readonly error?: string;
}

/** What the script of the dev page calls when something changed. */
export interface HotPage {
  /** Takes the run along into the next page. */
  keep(): void;
  /** False if the running game cannot show the change. */
  showPictures(files: readonly string[]): boolean;
  /** Incrementally hot-swaps changed UI modules via `@takten/ui/hmr`. */
  swapUiModules?(modules: readonly HotUiModuleChange[]): Promise<boolean>;
  /** Incrementally hot-swaps changed simulation system modules via `world.snapshot()` -> swap -> `world.restore()`. */
  swapSystemModules?(modules: readonly HotSystemModuleChange[]): Promise<HotSystemSwapResult>;
}

/** In the storage of the tab: the last run, and that the next page is to go on with it, or why it cannot. */
const RUN = "engine.run";
/** The dev server's script writes it as well, also from a page with an error, which has no run. */
export const RESUME = "engine.resume";

function keepRun(recorder: Recorder): void {
  sessionStorage.removeItem(RUN);
  const text = bytesToBase64(new Uint8Array(recordingToBytes(recorder.recording())));
  try {
    sessionStorage.setItem(RUN, text);
  } catch (error) {
    const reason = `the browser does not keep its ${text.length} bytes: ${String(error)}`;
    sessionStorage.setItem(RESUME, reason);
  }
}

const startsOver = (reason: string) => log.warn("The game starts over: {reason}", { reason });

/**
 * The run that the last page left, if this one was loaded because something changed. A run that began in another scene
 * is none: `takten dev` was started again with another `--scene`.
 */
export function keptRun(hashes: RunHashes): Recording | undefined {
  const resume = sessionStorage.getItem(RESUME);
  sessionStorage.removeItem(RESUME);
  // Somebody loaded the page, to start over.
  if (resume === null) sessionStorage.removeItem(RUN);
  const run = sessionStorage.getItem(RUN);
  if (run === null) {
    if (resume) startsOver(resume);
    return undefined;
  }
  try {
    const recording = recordingFromBytes(base64ToBytes(run));
    if (askedScene(recording.contentHash) === askedScene(hashes.contentHash)) return recording;
    startsOver("it begins in another scene now");
    return undefined;
  } catch (error) {
    if (!(error instanceof ReplayError)) throw error;
    startsOver(error.message);
    return undefined;
  }
}

/** How long the replay may keep the page from showing anything. */
const BUSY_MS = 100;
const EXPECTED_FORMAT_VERSION: Recording["formatVersion"] = 3;

export interface HotReplayDiagnostics {
  readonly recordedLayoutHash: string;
  readonly actualLayoutHash: string;
  readonly step: number;
  readonly firstStep: number;
  readonly end: number;
  readonly allowLayoutChange: boolean;
}

export class HotReplayError extends ReplayError {
  readonly diagnostics: HotReplayDiagnostics;

  constructor(code: ReplayErrorCode, message: string, diagnostics: HotReplayDiagnostics) {
    super(code, message);
    this.name = "HotReplayError";
    this.diagnostics = diagnostics;
  }
}

export interface HotReplayOptions {
  readonly inputs: readonly RawResourceDef[];
  readonly contentHash: string;
  readonly codeHash: string;
  /**
   * When false (default), a `layoutHash` change fails explicitly.
   * When true, falls back to Input-Only replay from step 0 while keeping `masterInputs` intact.
   */
  readonly allowLayoutChange?: boolean;
  /** Target step in `[firstStep, end]` (defaults to `end`). Preserves steps after `targetStep`. */
  readonly targetStep?: number;
  readonly inputHooks?: readonly string[];
  readonly checkpoints?: ReplayCheckpoints;
  readonly reference?: App;
}

export type HotReplayResult =
  | {
      readonly kind: "snapshot-replay";
      readonly step: number;
      readonly end: number;
      readonly layoutHash: string;
      readonly masterInputs: Recording;
      readonly divergence: Divergence | null;
      readonly contentChanged: boolean;
      readonly codeChanged: boolean;
    }
  | {
      readonly kind: "input-only-replay";
      readonly step: number;
      readonly end: number;
      readonly previousLayoutHash: string;
      readonly layoutHash: string;
      readonly replayedSteps: number;
      readonly masterInputs: Recording;
      readonly contentChanged: boolean;
      readonly codeChanged: boolean;
    };

export interface GoOnWithOptions {
  readonly allowLayoutChange?: boolean;
}

interface PreparedHotReplay {
  readonly mode: "snapshot" | "input-only";
  readonly actualLayoutHash: string;
  readonly end: number;
  readonly targetStep: number;
  readonly inputHooks: readonly string[] | undefined;
  readonly contentChanged: boolean;
  readonly codeChanged: boolean;
}

function setInputHooksEnabled(
  app: App,
  inputHooks: readonly string[] | undefined,
  enabled: boolean,
): void {
  if (inputHooks !== undefined) {
    for (const hook of inputHooks) app.setStepHookEnabled(hook, enabled);
    return;
  }
  for (const hook of DEFAULT_INPUT_HOOKS) {
    try {
      app.setStepHookEnabled(hook, enabled);
    } catch (error) {
      if (!(error instanceof Error && error.message === `[app] no step hook named "${hook}"`)) {
        throw error;
      }
    }
  }
}

const describeInputs = (list: readonly { readonly name: string; readonly byteLength: number }[]) =>
  list.map((r) => `${r.name}:${r.byteLength}`).join(", ");

function cloneMasterInputs(recording: Recording): Recording {
  return {
    ...recording,
    inputs: recording.inputs.map((input) => ({ ...input })),
    steps: recording.steps.map((step) => ({ input: step.input.slice(), hash: step.hash })),
  };
}

function validateHotReplay(
  recording: Recording,
  app: App,
  options: Pick<
    HotReplayOptions,
    "inputs" | "contentHash" | "codeHash" | "allowLayoutChange" | "targetStep" | "inputHooks"
  >,
): PreparedHotReplay {
  const { inputs, contentHash, codeHash, allowLayoutChange = false } = options;
  if (!Number.isInteger(recording.firstStep) || recording.firstStep < 0) {
    throw new HotReplayError(
      "BAD_FORMAT",
      `recording firstStep ${String(recording.firstStep)} must be a non-negative integer`,
      {
        recordedLayoutHash: recording.layoutHash,
        actualLayoutHash: layoutHash(app),
        step: 0,
        firstStep: recording.firstStep,
        end: recording.firstStep,
        allowLayoutChange,
      },
    );
  }
  const end = recording.firstStep + recording.steps.length;
  const targetStep = options.targetStep ?? end;
  if (!Number.isInteger(targetStep) || targetStep < recording.firstStep || targetStep > end) {
    throw new RangeError(
      `[hot-replay] cannot replay to step ${targetStep}; recording covers [${recording.firstStep}, ${end}]`,
    );
  }

  const actualLayoutHash = layoutHash(app);
  const diagnostics: HotReplayDiagnostics = {
    recordedLayoutHash: recording.layoutHash,
    actualLayoutHash,
    step: targetStep,
    firstStep: recording.firstStep,
    end,
    allowLayoutChange,
  };

  if (recording.formatVersion !== EXPECTED_FORMAT_VERSION) {
    throw new HotReplayError(
      "BAD_FORMAT",
      `recording format ${String(recording.formatVersion)} is not supported (expected ${EXPECTED_FORMAT_VERSION})`,
      diagnostics,
    );
  }

  const checkSetup = (what: string, recorded: unknown, actual: unknown) => {
    if (recorded === actual) return;
    throw new HotReplayError(
      "SETUP_MISMATCH",
      `${what} is ${String(actual)}, the recording has ${String(recorded)}`,
      diagnostics,
    );
  };
  checkSetup("seed", recording.seed, app.options.seed ?? 1);
  checkSetup("step rate", recording.stepRate, app.options.stepRate ?? 60);
  checkSetup("input", describeInputs(recording.inputs), describeInputs(inputs));

  const expectedInputBytes = inputs.reduce((sum, def) => sum + def.byteLength, 0);
  for (let i = 0; i < recording.steps.length; i++) {
    const step = recording.steps[i];
    if (
      !step ||
      !(step.input instanceof Uint8Array) ||
      step.input.byteLength !== expectedInputBytes
    ) {
      const actualBytes =
        step?.input instanceof Uint8Array ? String(step.input.byteLength) : typeof step?.input;
      throw new HotReplayError(
        "BAD_FORMAT",
        `invalid masterInputs at step ${recording.firstStep + i}: expected ${expectedInputBytes} input bytes, got ${actualBytes}`,
        diagnostics,
      );
    }
  }

  const layoutChanged = actualLayoutHash !== recording.layoutHash;
  if (layoutChanged) {
    if (!allowLayoutChange) {
      throw new HotReplayError(
        "LAYOUT_MISMATCH",
        `the recording was made with component layout ${recording.layoutHash}, this build has ${actualLayoutHash} (allowLayoutChange: false, targetStep: ${targetStep}, masterInputs: ${recording.steps.length} steps)`,
        diagnostics,
      );
    }
    if (recording.firstStep !== 0 || recording.state !== null) {
      throw new HotReplayError(
        "CANNOT_RESTORE",
        `input-only replay across layout change (${recording.layoutHash} -> ${actualLayoutHash}) requires a step-0 recording without a binary state snapshot (firstStep=${recording.firstStep}, hasState=${recording.state !== null})`,
        diagnostics,
      );
    }
    checkSetup("the App's step", 0, app.stepIndex);
    checkSetup("the World's tick", 0, app.world.tick);
  }

  return {
    mode: layoutChanged ? "input-only" : "snapshot",
    actualLayoutHash,
    end,
    targetStep,
    inputHooks: options.inputHooks,
    contentChanged: contentHash !== recording.contentHash,
    codeChanged: codeHash !== recording.codeHash,
  };
}

/**
 * Replays a `masterInputs` recording into `app` up to `targetStep`, keeping all recorded steps intact.
 * Uses fast snapshot/checkpoint recovery when the ECS layout is unchanged, and Input-Only replay from step 0
 * when `allowLayoutChange` is enabled.
 */
export function hotReplay(
  recording: Recording,
  app: App,
  options: HotReplayOptions,
): HotReplayResult {
  const prepared = validateHotReplay(recording, app, options);
  const { inputs, contentHash, codeHash, checkpoints, reference } = options;
  const masterInputs = cloneMasterInputs(recording);

  if (prepared.mode === "snapshot") {
    const player = new ReplayPlayer(app, masterInputs, {
      inputs,
      contentHash,
      codeHash,
      ...(prepared.inputHooks !== undefined && { inputHooks: prepared.inputHooks }),
      ...(checkpoints !== undefined && { checkpoints }),
      ...(reference !== undefined && { reference }),
    });
    try {
      if (checkpoints !== undefined || prepared.targetStep < prepared.end) {
        player.seek(prepared.targetStep);
      } else {
        player.run();
      }
    } finally {
      setInputHooksEnabled(app, prepared.inputHooks, true);
    }
    return {
      kind: "snapshot-replay",
      step: app.stepIndex,
      end: prepared.end,
      layoutHash: prepared.actualLayoutHash,
      masterInputs,
      divergence: player.divergence,
      contentChanged: player.contentChanged,
      codeChanged: player.codeChanged,
    };
  }

  // Discard any snapshots from the previous layout before stepping or hooking input.
  checkpoints?.claim("");
  setInputHooksEnabled(app, prepared.inputHooks, false);
  let replayedSteps = 0;
  try {
    app.withExecutionPhase("scrub_resim", () => {
      for (let stepIndex = 0; stepIndex < prepared.targetStep; stepIndex++) {
        writeInput(app, inputs, masterInputs.steps[stepIndex]!.input);
        app.step();
        replayedSteps++;
      }
    });
    if (replayedSteps > 0) {
      app.notifyTimelineSeek(replayedSteps);
    }
  } finally {
    setInputHooksEnabled(app, prepared.inputHooks, true);
  }
  return {
    kind: "input-only-replay",
    step: app.stepIndex,
    end: prepared.end,
    previousLayoutHash: recording.layoutHash,
    layoutHash: prepared.actualLayoutHash,
    replayedSteps,
    masterInputs,
    contentChanged: prepared.contentChanged,
    codeChanged: prepared.codeChanged,
  };
}

/**
 * Plays the input of `run` in a game at step 0, which is then where the last page was, with what changed since. An error
 * in a step leaves the run for the next page, where it may be repaired.
 */
export const goOnWith = Effect.fn("Dev.goOnWith")(function* (
  run: Recording,
  app: App,
  { inputs }: GameModule,
  hashes: RunHashes,
  options: GoOnWithOptions = {},
): Effect.fn.Return<HotReplayResult | undefined> {
  let prepared: PreparedHotReplay;
  try {
    prepared = validateHotReplay(run, app, {
      inputs,
      ...hashes,
      ...(options.allowLayoutChange !== undefined && {
        allowLayoutChange: options.allowLayoutChange,
      }),
    });
  } catch (error) {
    if (!(error instanceof ReplayError)) return yield* Effect.die(error);
    startsOver(error.message);
    return undefined;
  }

  const origin = app.stepIndex;
  const masterInputs = cloneMasterInputs(run);
  let player: ReplayPlayer | undefined;
  if (prepared.mode === "snapshot") {
    try {
      player = new ReplayPlayer(app, masterInputs, {
        inputs,
        ...hashes,
        ...(prepared.inputHooks !== undefined && { inputHooks: prepared.inputHooks }),
      });
    } catch (error) {
      if (!(error instanceof ReplayError)) return yield* Effect.die(error);
      startsOver(error.message);
      return undefined;
    }
  } else {
    setInputHooksEnabled(app, prepared.inputHooks, false);
  }

  const start = performance.now();
  let shown = start;
  const progress = document.createElement("div");
  progress.style.cssText =
    "position:fixed;left:8px;bottom:8px;color:#f5d5c6;background:#18141c;font:12px monospace;padding:4px 8px;z-index:9998";
  logStepsFrom(app, prepared.end);

  let replayedSteps = 0;
  try {
    if (player) {
      while (player.step()) {
        if (performance.now() - shown < BUSY_MS) continue;
        progress.textContent = `${player.position} / ${player.end}`;
        document.body.append(progress);
        // Not a frame: a tab in the background has none.
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        shown = performance.now();
      }
    } else {
      for (let stepIndex = 0; stepIndex < prepared.targetStep; stepIndex++) {
        app.withExecutionPhase("scrub_resim", () => {
          writeInput(app, inputs, masterInputs.steps[stepIndex]!.input);
          app.step();
        });
        replayedSteps++;
        if (performance.now() - shown < BUSY_MS) continue;
        progress.textContent = `${app.stepIndex} / ${prepared.end}`;
        document.body.append(progress);
        yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 0)));
        shown = performance.now();
      }
    }
  } finally {
    progress.remove();
    setInputHooksEnabled(app, prepared.inputHooks, true);
  }
  const delta = app.stepIndex - origin;
  if (delta !== 0) app.notifyTimelineSeek(delta);

  const elapsed = Math.round(performance.now() - start);
  if (player) {
    log.info("Back at step {step} in {ms} ms: {result}", {
      step: app.stepIndex,
      ms: elapsed,
      result: formatDivergence(player),
    });
    return {
      kind: "snapshot-replay",
      step: app.stepIndex,
      end: prepared.end,
      layoutHash: prepared.actualLayoutHash,
      masterInputs,
      divergence: player.divergence,
      contentChanged: player.contentChanged,
      codeChanged: player.codeChanged,
    };
  }

  log.info(
    "Back at step {step} in {ms} ms: input-only replay after layout change ({from} -> {to})",
    {
      step: app.stepIndex,
      ms: elapsed,
      from: run.layoutHash,
      to: prepared.actualLayoutHash,
    },
  );
  return {
    kind: "input-only-replay",
    step: app.stepIndex,
    end: prepared.end,
    previousLayoutHash: run.layoutHash,
    layoutHash: prepared.actualLayoutHash,
    replayedSteps,
    masterInputs,
    contentChanged: prepared.contentChanged,
    codeChanged: prepared.codeChanged,
  };
});

/** Counts changes of pictures. A page gets the same image for the same URL, whatever the server says about caching. */
let pictureVersion = 0;

/** Below `withAssetPaths`. */
export function withFreshPictures<P extends PlatformApi>(platform: P): P {
  const own: Pick<PlatformApi, "loadImage"> = {
    loadImage: (url) =>
      platform.loadImage(
        pictureVersion === 0 || /^[a-z][a-z\d+.-]*:/i.test(url)
          ? url
          : `${url}?v=${pictureVersion}`,
      ),
  };
  return Object.assign(Object.create(platform) as P, own);
}

let uiModuleVersion = 0;

interface HotModuleSwapFailure {
  readonly id: string;
  readonly exportName: string;
  readonly reason: "missing-export" | "not-a-function" | "throw";
  readonly error?: unknown;
}

interface HotModuleSwapResult {
  readonly modulePath: string;
  readonly status: "swapped" | "partial" | "unmatched" | "error";
  readonly ok: boolean;
  readonly swappedIds: readonly string[];
  readonly unmatchedIds: readonly string[];
  readonly failed: readonly HotModuleSwapFailure[];
}

interface HotUiRegistryModule {
  hotMountIds?(): readonly string[];
  hasHotMount?(id: string): boolean;
  hotMountFactoryName?(id: string): string | undefined;
  hotSwap?(id: string, nextFactory: () => unknown): void;
  swapHotModule?(modulePath: string, nextExports: Record<string, unknown>): HotModuleSwapResult;
}

function moduleBaseName(path: string): string {
  const file = path.split("/").pop() ?? path;
  return file.replace(/\.[^.]+$/, "").toLowerCase();
}

function pickFactory(
  mod: Record<string, unknown>,
  fnExports: readonly (readonly [string, () => unknown])[],
  mountId: string,
  preferredName: string | undefined,
): (() => unknown) | undefined {
  if (preferredName && typeof mod[preferredName] === "function") {
    return mod[preferredName] as () => unknown;
  }
  if (typeof mod[mountId] === "function") {
    return mod[mountId] as () => unknown;
  }
  if (typeof mod.default === "function") {
    return mod.default as () => unknown;
  }
  if (fnExports.length === 1) {
    return fnExports[0]![1];
  }
  return undefined;
}

async function applyHotUiModules(modules: readonly HotUiModuleChange[]): Promise<boolean> {
  if (modules.length === 0) return false;
  let allSwapped = true;
  let firstThrow: unknown;

  for (const change of modules) {
    if (!change.hmrUrl) return false;
    const hmr = (await import(change.hmrUrl)) as HotUiRegistryModule;
    if (typeof hmr.hotSwap !== "function") return false;
    const activeIds = hmr.hotMountIds?.() ?? [];
    if (activeIds.length === 0) return false;
    const nextUrl = `${change.url}${change.url.includes("?") ? "&" : "?"}v=${++uiModuleVersion}`;
    const mod = (await import(nextUrl)) as Record<string, unknown>;

    if (typeof hmr.swapHotModule === "function") {
      const result = hmr.swapHotModule(change.path, mod);
      if (result.status === "swapped" && result.ok) {
        continue;
      }
      allSwapped = false;
      const thrown = result.failed.find((f) => f.reason === "throw");
      if (thrown && firstThrow === undefined) {
        firstThrow =
          thrown.error instanceof Error
            ? thrown.error
            : new Error(
                `[ui/hmr] hot swap failed for "${thrown.id}" (${result.modulePath}#${thrown.exportName}): ${String(thrown.error)}`,
              );
      } else if (result.status === "partial") {
        log.warn("UI hot-swap was partial for {modulePath}; falling back to full reload", {
          modulePath: result.modulePath,
          swappedIds: result.swappedIds,
          unmatchedIds: result.unmatchedIds,
          failed: result.failed,
        });
      }
      continue;
    }

    const hotMountsExport = mod.hotMounts;
    if (
      hotMountsExport !== null &&
      typeof hotMountsExport === "object" &&
      !Array.isArray(hotMountsExport)
    ) {
      let matchedRecord = false;
      for (const [id, factory] of Object.entries(hotMountsExport)) {
        if (typeof factory !== "function") continue;
        if (hmr.hasHotMount ? !hmr.hasHotMount(id) : !activeIds.includes(id)) continue;
        hmr.hotSwap(id, factory as () => unknown);
        matchedRecord = true;
      }
      if (!matchedRecord) return false;
      continue;
    }

    const fnExports: [string, () => unknown][] = [];
    for (const [key, value] of Object.entries(mod)) {
      if (typeof value === "function") {
        fnExports.push([key, value as () => unknown]);
      }
    }

    let targets: string[] = [];
    if (
      typeof mod.hotId === "string" &&
      (hmr.hasHotMount?.(mod.hotId) ?? activeIds.includes(mod.hotId))
    ) {
      targets = [mod.hotId];
    } else {
      targets = activeIds.filter((id) => {
        const name = hmr.hotMountFactoryName?.(id);
        return name !== undefined && typeof mod[name] === "function";
      });
      if (targets.length === 0) {
        const base = moduleBaseName(change.path);
        targets = activeIds.filter((id) => id.toLowerCase() === base);
      }
      if (targets.length === 0 && activeIds.length === 1) {
        const onlyId = activeIds[0]!;
        if (
          hmr.hotMountFactoryName?.(onlyId) === undefined &&
          (typeof mod.default === "function" || fnExports.length === 1)
        ) {
          targets = [onlyId];
        }
      }
    }
    if (targets.length === 0) return false;

    for (const id of targets) {
      const factory = pickFactory(mod, fnExports, id, hmr.hotMountFactoryName?.(id));
      if (!factory) return false;
      hmr.hotSwap(id, factory);
    }
  }
  if (firstThrow !== undefined) throw firstThrow;
  return allSwapped;
}

let systemModuleVersion = 0;

function isPluginExport(value: unknown): value is AnyPlugin {
  return (
    value !== null &&
    typeof value === "object" &&
    typeof (value as { readonly name?: unknown }).name === "string" &&
    typeof (value as { readonly build?: unknown }).build === "function"
  );
}

async function applyHotSystemModules(
  app: App,
  modules: readonly HotSystemModuleChange[],
): Promise<HotSystemSwapResult> {
  if (modules.length === 0) return { ok: false, reason: "unmatched" };
  const loaded: {
    readonly change: HotSystemModuleChange;
    readonly mod: Record<string, unknown>;
  }[] = [];

  for (const change of modules) {
    const nextUrl = `${change.url}${change.url.includes("?") ? "&" : "?"}v=${++systemModuleVersion}`;
    try {
      const mod = (await import(nextUrl)) as Record<string, unknown>;
      loaded.push({ change, mod });
    } catch (error) {
      log.warn("Failed to load updated system module {path}: {error}", {
        path: change.path,
        error: String(error),
      });
      return { ok: false, reason: "swap-error", error: String(error) };
    }
  }

  const swappedSystems: { readonly phase: string; readonly name: string }[] = [];
  const pluginSwappedKeys = new Set<string>();
  const pluginHandledPaths = new Set<string>();
  const seenPlugins = new Set<string>();

  // Pass 1: apply exported registered Plugins first so plugin-owned systems never double-swap or
  // false-fail on factory renames when evaluated as standalone system modules in Pass 2.
  for (const { change, mod } of loaded) {
    for (const value of Object.values(mod)) {
      if (!isPluginExport(value) || !app.plugins.includes(value.name)) continue;
      pluginHandledPaths.add(change.path);
      if (seenPlugins.has(value.name)) continue;
      seenPlugins.add(value.name);
      const res = app.hotSwapPlugin(value);
      if (!res.swapped) {
        const reason = res.reason === "layout-changed" ? "layout-changed" : "swap-error";
        log.warn("System hot-swap fell back to cold restart ({reason}) for plugin {plugin}", {
          reason,
          plugin: res.plugin,
          detail: res.reason,
          layoutHash: res.layoutHash,
          ...(res.error !== undefined && { error: String(res.error) }),
        });
        return {
          ok: false,
          reason,
          ...(res.error !== undefined && { error: String(res.error) }),
        };
      }
      for (const s of res.swappedSystems) {
        pluginSwappedKeys.add(`${s.phase}\0${s.name}`);
      }
      swappedSystems.push(...res.swappedSystems);
    }
  }

  // Pass 2: swap standalone `b.system(phase, name, fn)` modules not already owned by Pass 1 plugins.
  for (const { change, mod } of loaded) {
    const direct = app.hotSwapSystemModule(change.path, mod, { excludeKeys: pluginSwappedKeys });
    if (direct.swapped) {
      swappedSystems.push(...direct.swappedSystems);
      continue;
    }
    if (
      direct.reason === "missing-system" &&
      (direct.missingSystems === undefined || direct.missingSystems.length === 0)
    ) {
      if (!pluginHandledPaths.has(change.path)) {
        return { ok: false, reason: "unmatched" };
      }
      continue;
    }
    const reason = direct.reason === "layout-changed" ? "layout-changed" : "swap-error";
    log.warn("System module hot-swap fell back to cold restart ({reason}) for {path}", {
      reason,
      path: change.path,
      detail: direct.reason,
      layoutHash: direct.layoutHash,
      ...(direct.error !== undefined && { error: String(direct.error) }),
    });
    return {
      ok: false,
      reason,
      ...(direct.error !== undefined && { error: String(direct.error) }),
    };
  }

  log.info("Hot-swapped {count} system(s) in place at step {step}", {
    count: swappedSystems.length,
    step: app.stepIndex,
    layoutHash: app.layoutHash,
  });
  return { ok: true, swappedSystems };
}

export function hotPage(app: App, recorder: Recorder): HotPage {
  let pendingUiSwap: Promise<void> = Promise.resolve();
  return {
    keep: () => keepRun(recorder),
    showPictures(files) {
      pictureVersion++;
      const assets = app.tryGet(Assets) as AssetRegistry | undefined;
      // What the registry does not know, the game may have loaded itself.
      return assets !== undefined && files.every((file) => assets.reload("texture", file));
    },
    swapUiModules(modules) {
      const result = pendingUiSwap.then(() => applyHotUiModules(modules));
      pendingUiSwap = result.then(
        () => undefined,
        () => undefined,
      );
      return result;
    },
    swapSystemModules(modules) {
      return applyHotSystemModules(app, modules);
    },
  };
}
