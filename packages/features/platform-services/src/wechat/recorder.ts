import { type Duration, Effect } from "effect";

import {
  HostFailureReason,
  InvalidStateReason,
  UnavailableReason,
  WechatRecorderError,
  type WechatGameRecorderApi,
  type WechatHighlightClip,
  type WechatRecorderAbortReason,
  type WechatRecorderClipInfo,
  type WechatRecorderProfile,
  type WechatRecorderStartOptions,
  type WechatRecorderState,
  type WechatRecorderTimeRange,
} from "../contracts";
import {
  callHost,
  hostFailure,
  withTimeout,
  type HostCallbacks,
  type HostEntry,
} from "../minigame/host";
import { encodeQuery } from "../minigame/services";

export interface WxGameRecorderStartOptions {
  readonly fps?: number;
  readonly bitrate?: number;
  readonly gop?: number;
  readonly duration?: number;
  readonly hookBgm?: boolean;
}

export type WxGameRecorderEvent =
  "start" | "pause" | "resume" | "stop" | "abort" | "error" | "timeUpdate";

export interface WxGameRecorderEventPayload {
  readonly currentTime?: number;
  readonly duration?: number;
  readonly code?: number;
  readonly message?: string;
  readonly errMsg?: string;
}

export type WxGameRecorderListener = (res?: WxGameRecorderEventPayload) => void;

export interface WxGameRecorder {
  isFrameSupported?(): boolean;
  isSoundSupported?(): boolean;
  start(options?: WxGameRecorderStartOptions): void;
  pause(): void;
  resume(): void;
  stop(): void;
  abort(): void;
  on?(event: WxGameRecorderEvent, listener: WxGameRecorderListener): void;
  off?(event: WxGameRecorderEvent, listener: WxGameRecorderListener): void;
}

export interface WxOperateGameRecorderVideoOptions extends HostCallbacks {
  readonly title?: string;
  readonly desc?: string;
  readonly query?: string;
  readonly timeRange?: readonly WechatRecorderTimeRange[];
  readonly bgm?: string;
  readonly volume?: number;
  readonly atempo?: number;
  readonly audioMix?: boolean;
}

export interface WxRecorderDeviceInfo {
  readonly platform?: string;
  readonly system?: string;
  readonly benchmarkLevel?: number;
}

export interface WechatRecorderHost {
  getGameRecorder?(): WxGameRecorder | null | undefined;
  operateGameRecorderVideo?(options: WxOperateGameRecorderVideoOptions): void;
  getDeviceInfo?(): WxRecorderDeviceInfo;
  onHide?(listener: () => void): void;
  offHide?(listener: () => void): void;
  onShow?(listener: (entry: HostEntry | undefined) => void): void;
  offShow?(listener: (entry: HostEntry | undefined) => void): void;
  onMemoryWarning?(listener: (event?: { readonly level?: number }) => void): void;
  offMemoryWarning?(listener: (event?: { readonly level?: number }) => void): void;
}

export interface WechatRecorderSnapshot {
  readonly hidden: boolean;
  readonly state: WechatRecorderState;
  readonly circuit: "ok" | "frameBudget" | "memoryWarning";
  readonly activeDurationCapMs: number;
  readonly accumulatedRecMs: number;
  readonly segmentElapsedMs: number;
  readonly usedHookBgm: boolean;
  readonly baselineFrameMs: number;
  readonly hasBaselineSamples: boolean;
  readonly recFrameSamples: readonly number[];
  readonly recFrameSum: number;
  readonly lowFpsAccumMs: number;
}

export interface WechatRecorderConfig {
  /** Monotonic millisecond clock (defaults to `performance.now` / `Date.now`). */
  readonly now?: () => number;
  /** Default max segment duration in seconds (clamped to `[5, 150]`, default `150`). */
  readonly durationSec?: number;
  /** Minimum recorded duration in ms required to open the share editor (default `3500`). */
  readonly minClipMs?: number;
  /** Max allowed frame-time delta above learned baseline before tripping `"frameBudget"` (default `4.5`). */
  readonly maxFrameBudgetDeltaMs?: number;
  /** Optional fallback muted check when `start()` omits `muted`. */
  readonly isMuted?: () => boolean;
  /** Optional player setting toggle (returning `false` disables recording). */
  readonly isEnabled?: () => boolean;
  /** @internal */
  readonly onStateHook?: (hook: {
    capture(): WechatRecorderSnapshot;
    restore(snapshot: WechatRecorderSnapshot): void;
  }) => void;
}

export const RECORDER_MAX_DURATION_SEC = 150;
export const RECORDER_DEFAULT_MIN_CLIP_MS = 3_500;
export const RECORDER_DEFAULT_FRAME_BUDGET_DELTA_MS = 4.5;

const MEDIUM_LOW_FPS_FRAME_MS = 25;
const MEDIUM_LOW_FPS_ABORT_MS = 3_000;
const FRAME_WINDOW_SIZE = 30;
const FRAME_SPIKE_IGNORE_MS = 250;
const DEFAULT_BASELINE_FRAME_MS = 16.67;

const HIGH_PROFILE: WechatRecorderProfile = { tier: "high", fps: 24, bitrate: 1800, gop: 24 };
const MEDIUM_PROFILE: WechatRecorderProfile = { tier: "medium", fps: 20, bitrate: 1200, gop: 20 };
const DISABLED_PROFILE: WechatRecorderProfile = { tier: "disabled", fps: 0, bitrate: 0, gop: 0 };

/**
 * Resolves WeChat `GameRecorder` capture profile from `wx.getDeviceInfo()`:
 * - `benchmarkLevel >= 30` (or iOS with unknown/negative level): high (24 fps / 1800 kbps)
 * - `18 <= benchmarkLevel < 30` (or non-iOS with omitted level): medium (20 fps / 1200 kbps)
 * - `benchmarkLevel < 18` (including Android `-1`): disabled to protect 60 Hz gameplay
 */
export function resolveWechatRecorderProfile(device?: WxRecorderDeviceInfo): WechatRecorderProfile {
  const isIos = device?.platform?.toLowerCase() === "ios";
  const level = device?.benchmarkLevel;
  if (typeof level === "number" && Number.isFinite(level)) {
    if (level >= 30) return HIGH_PROFILE;
    if (level >= 18) return MEDIUM_PROFILE;
    if (level < 0 && isIos) return HIGH_PROFILE;
    return DISABLED_PROFILE;
  }
  return isIos ? HIGH_PROFILE : MEDIUM_PROFILE;
}

function clampDurationSec(sec: number | undefined): number {
  const value = sec !== undefined && Number.isFinite(sec) ? sec : RECORDER_MAX_DURATION_SEC;
  return Math.max(5, Math.min(RECORDER_MAX_DURATION_SEC, Math.floor(value)));
}

function validateTimeRange(range: readonly WechatRecorderTimeRange[]): void {
  if (range.length === 0) {
    throw new Error("[platform-services] highlight clip timeRange is empty");
  }
  for (const [start, end] of range) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) {
      throw new Error(`[platform-services] invalid highlight clip timeRange [${start}, ${end}]`);
    }
  }
}

function errorOfThrown(cause: unknown): WechatRecorderError {
  return new WechatRecorderError({
    reason: new HostFailureReason({
      hostMessage: cause instanceof Error ? cause.message : String(cause),
    }),
  });
}

type CircuitBreaker = "ok" | "frameBudget" | "memoryWarning";

export function createWechatRecorder(
  api: WechatRecorderHost,
  onDispose: (cleanup: () => void) => void,
  config: WechatRecorderConfig = {},
  interactiveTimeout?: Duration.Input,
): WechatGameRecorderApi {
  const clock =
    config.now ?? (() => (typeof performance !== "undefined" ? performance.now() : Date.now()));
  const defaultDurationSec = clampDurationSec(config.durationSec);
  const minClipMs = config.minClipMs ?? RECORDER_DEFAULT_MIN_CLIP_MS;
  const maxFrameBudgetDeltaMs =
    config.maxFrameBudgetDeltaMs ?? RECORDER_DEFAULT_FRAME_BUDGET_DELTA_MS;

  let device: WxRecorderDeviceInfo | undefined;
  try {
    device = api.getDeviceInfo?.();
  } catch {
    device = undefined;
  }
  const isIos = device?.platform?.toLowerCase() === "ios";
  const profile = resolveWechatRecorderProfile(device);

  let wxRecorder: WxGameRecorder | undefined;
  if (profile.tier !== "disabled" && typeof api.getGameRecorder === "function") {
    try {
      const candidate = api.getGameRecorder() ?? undefined;
      if (candidate) {
        const frameSupported =
          typeof candidate.isFrameSupported === "function" ? candidate.isFrameSupported() : true;
        if (frameSupported) wxRecorder = candidate;
      }
    } catch {
      wxRecorder = undefined;
    }
  }

  let disposed = false;
  let hidden = false;
  let transitioning = false;
  let abortedDuringTransition = false;
  let state: WechatRecorderState = "idle";
  let circuit: CircuitBreaker = "ok";
  let activeDurationCapMs = defaultDurationSec * 1_000;
  let accumulatedRecMs = 0;
  let segmentStartClock = 0;
  let usedHookBgm = false;

  let baselineFrameMs = DEFAULT_BASELINE_FRAME_MS;
  let hasBaselineSamples = false;
  const recFrameSamples: number[] = [];
  let recFrameSum = 0;
  let lowFpsAccumMs = 0;

  const stateListeners = new Set<(next: WechatRecorderState) => void>();

  const setState = (next: WechatRecorderState) => {
    if (state === next) return;
    state = next;
    for (const listener of Array.from(stateListeners)) listener(next);
  };

  const resetFrameStats = () => {
    recFrameSamples.length = 0;
    recFrameSum = 0;
    lowFpsAccumMs = 0;
  };

  const flushElapsed = () => {
    if (state !== "recording") return;
    const nowMs = clock();
    const delta = Math.max(0, nowMs - segmentStartClock);
    accumulatedRecMs = Math.min(activeDurationCapMs, accumulatedRecMs + delta);
    segmentStartClock = nowMs;
  };

  const activeRecMs = (): number => {
    if (state === "recording") {
      const delta = Math.max(0, clock() - segmentStartClock);
      return Math.min(activeDurationCapMs, accumulatedRecMs + delta);
    }
    if (state === "paused" || state === "stopped") {
      return Math.min(activeDurationCapMs, accumulatedRecMs);
    }
    return 0;
  };

  const isSupported = (): boolean => {
    if (disposed || !wxRecorder || profile.tier === "disabled") return false;
    if (circuit !== "ok") return false;
    if (config.isEnabled && !config.isEnabled()) return false;
    return true;
  };

  const safeAbortNative = () => {
    if (!wxRecorder) return;
    try {
      wxRecorder.abort();
    } catch {
      // Host may already have torn down the segment; local state machine stays authoritative.
    }
  };

  const doAbort = (reason: WechatRecorderAbortReason = "user") => {
    if (reason === "memoryWarning") {
      circuit = "memoryWarning";
    } else if (reason === "frameBudget" && circuit !== "memoryWarning") {
      circuit = "frameBudget";
    }
    const wasActive = state === "recording" || state === "paused";
    accumulatedRecMs = 0;
    segmentStartClock = 0;
    usedHookBgm = false;
    resetFrameStats();
    if (transitioning) {
      abortedDuringTransition = true;
      return;
    }
    if (wasActive) {
      transitioning = true;
      try {
        safeAbortNative();
      } finally {
        transitioning = false;
      }
    }
    if (wasActive || state === "stopped") setState("aborted");
  };

  const onTimeUpdate: WxGameRecorderListener = (res) => {
    if (disposed || state !== "recording") return;
    const t = res?.currentTime;
    if (typeof t === "number" && Number.isFinite(t) && t >= 0) {
      accumulatedRecMs = Math.min(activeDurationCapMs, t);
      segmentStartClock = clock();
    }
  };

  const onError: WxGameRecorderListener = () => {
    doAbort("error");
  };

  const onNativeAbort: WxGameRecorderListener = () => {
    if (transitioning) {
      abortedDuringTransition = true;
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      resetFrameStats();
      return;
    }
    if (state === "recording" || state === "paused") {
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      resetFrameStats();
      setState("aborted");
    }
  };

  const onNativeStop: WxGameRecorderListener = (res) => {
    if (disposed) return;
    const duration = res?.duration;
    const hasAuthoritativeDuration =
      typeof duration === "number" && Number.isFinite(duration) && duration >= 0;
    if (transitioning) {
      if (hasAuthoritativeDuration) {
        accumulatedRecMs = Math.min(activeDurationCapMs, duration);
      }
      resetFrameStats();
      return;
    }
    if (state === "recording" || state === "paused") {
      flushElapsed();
      if (hasAuthoritativeDuration) {
        accumulatedRecMs = Math.min(activeDurationCapMs, duration);
      }
      resetFrameStats();
      setState("stopped");
    } else if (state === "stopped" && hasAuthoritativeDuration) {
      accumulatedRecMs = Math.min(activeDurationCapMs, duration);
    }
  };

  const onHide = () => {
    hidden = true;
    if (disposed || !wxRecorder || transitioning || state !== "recording") return;
    flushElapsed();
    transitioning = true;
    abortedDuringTransition = false;
    try {
      wxRecorder.pause();
    } catch {
      transitioning = false;
      doAbort("error");
      return;
    }
    transitioning = false;
    if (abortedDuringTransition || disposed) {
      if (!disposed) setState("aborted");
      return;
    }
    if (state === "recording") setState("paused");
  };

  const onShow = () => {
    hidden = false;
  };

  const onMemoryWarning = () => {
    doAbort("memoryWarning");
  };

  if (wxRecorder && typeof wxRecorder.on === "function") {
    wxRecorder.on("timeUpdate", onTimeUpdate);
    wxRecorder.on("error", onError);
    wxRecorder.on("abort", onNativeAbort);
    wxRecorder.on("stop", onNativeStop);
  }
  api.onHide?.(onHide);
  api.onShow?.(onShow);
  api.onMemoryWarning?.(onMemoryWarning);

  onDispose(() => {
    disposed = true;
    api.offHide?.(onHide);
    api.offShow?.(onShow);
    api.offMemoryWarning?.(onMemoryWarning);
    if (wxRecorder && typeof wxRecorder.off === "function") {
      wxRecorder.off("timeUpdate", onTimeUpdate);
      wxRecorder.off("error", onError);
      wxRecorder.off("abort", onNativeAbort);
      wxRecorder.off("stop", onNativeStop);
    }
    if (state === "recording" || state === "paused") safeAbortNative();
    accumulatedRecMs = 0;
    segmentStartClock = 0;
    usedHookBgm = false;
    state = "idle";
    stateListeners.clear();
  });

  const start = Effect.fn("WechatRecorder.start")(function* (
    options: WechatRecorderStartOptions = {},
  ): Effect.fn.Return<void, WechatRecorderError> {
    if (transitioning) {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({
          state,
          detail: "recorder transition already in progress",
        }),
      });
    }
    if (state === "recording" || state === "paused") {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({ state, detail: "recorder is already active" }),
      });
    }
    if (!isSupported() || !wxRecorder || hidden) {
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    const muted = options.muted ?? config.isMuted?.() ?? false;
    let soundSupported = false;
    if (isIos && !muted && typeof wxRecorder.isSoundSupported === "function") {
      try {
        soundSupported = wxRecorder.isSoundSupported();
      } catch {
        soundSupported = false;
      }
    }
    const hookBgm = isIos && soundSupported && !muted;
    const duration = clampDurationSec(options.durationSec ?? defaultDurationSec);
    activeDurationCapMs = duration * 1_000;
    accumulatedRecMs = 0;
    segmentStartClock = clock();
    usedHookBgm = hookBgm;
    resetFrameStats();
    transitioning = true;
    abortedDuringTransition = false;
    try {
      wxRecorder.start({
        fps: profile.fps,
        bitrate: profile.bitrate,
        gop: profile.gop,
        duration,
        hookBgm,
      });
    } catch (cause) {
      transitioning = false;
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      resetFrameStats();
      setState("aborted");
      return yield* errorOfThrown(cause);
    }
    transitioning = false;
    if (abortedDuringTransition || disposed) {
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      resetFrameStats();
      if (!disposed) setState("aborted");
      return;
    }
    setState("recording");
  });

  const pause = Effect.fn("WechatRecorder.pause")(function* (): Effect.fn.Return<
    void,
    WechatRecorderError
  > {
    if (disposed || !wxRecorder) {
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    if (transitioning) {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({
          state,
          detail: "recorder transition already in progress",
        }),
      });
    }
    if (state !== "recording") {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({ state, detail: "recorder is not recording" }),
      });
    }
    flushElapsed();
    transitioning = true;
    abortedDuringTransition = false;
    try {
      wxRecorder.pause();
    } catch (cause) {
      transitioning = false;
      doAbort("error");
      return yield* errorOfThrown(cause);
    }
    transitioning = false;
    if (abortedDuringTransition || disposed) {
      if (!disposed) setState("aborted");
      return;
    }
    if (state === "recording") setState("paused");
  });

  const resume = Effect.fn("WechatRecorder.resume")(function* (): Effect.fn.Return<
    void,
    WechatRecorderError
  > {
    if (disposed || !wxRecorder) {
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    if (transitioning) {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({
          state,
          detail: "recorder transition already in progress",
        }),
      });
    }
    if (state !== "paused") {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({ state, detail: "recorder is not paused" }),
      });
    }
    if (!isSupported() || hidden) {
      doAbort("user");
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    const resumeClock = clock();
    transitioning = true;
    abortedDuringTransition = false;
    try {
      wxRecorder.resume();
    } catch (cause) {
      transitioning = false;
      doAbort("error");
      return yield* errorOfThrown(cause);
    }
    transitioning = false;
    if (abortedDuringTransition || disposed) {
      if (!disposed) setState("aborted");
      return;
    }
    if (state === "paused") {
      segmentStartClock = resumeClock;
      setState("recording");
    }
  });

  const stop = Effect.fn("WechatRecorder.stop")(function* (): Effect.fn.Return<
    WechatRecorderClipInfo,
    WechatRecorderError
  > {
    if (disposed || !wxRecorder) {
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    if (transitioning) {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({
          state,
          detail: "recorder transition already in progress",
        }),
      });
    }
    if (state !== "recording" && state !== "paused") {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({ state, detail: "recorder is not active" }),
      });
    }
    flushElapsed();
    resetFrameStats();
    transitioning = true;
    abortedDuringTransition = false;
    try {
      wxRecorder.stop();
    } catch (cause) {
      transitioning = false;
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      setState("aborted");
      return yield* errorOfThrown(cause);
    }
    transitioning = false;
    if (abortedDuringTransition || disposed) {
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      if (!disposed) setState("aborted");
      return {
        durationMs: 0,
        hasHighlight: false,
        usedHookBgm: false,
      };
    }
    const clipInfo: WechatRecorderClipInfo = {
      durationMs: accumulatedRecMs,
      hasHighlight: accumulatedRecMs >= minClipMs,
      usedHookBgm,
    };
    if (state === "recording" || state === "paused") setState("stopped");
    return clipInfo;
  });

  const openShareEditor = Effect.fn("WechatRecorder.openShareEditor")(function* (
    clip: WechatHighlightClip,
  ): Effect.fn.Return<void, WechatRecorderError> {
    validateTimeRange(clip.timeRange);
    if (disposed || typeof api.operateGameRecorderVideo !== "function") {
      return yield* new WechatRecorderError({ reason: new UnavailableReason({}) });
    }
    if (state !== "stopped" || accumulatedRecMs < minClipMs) {
      return yield* new WechatRecorderError({
        reason: new InvalidStateReason({ state, detail: "no highlight clip ready" }),
      });
    }
    const query =
      typeof clip.query === "string"
        ? clip.query
        : clip.query !== undefined
          ? encodeQuery(clip.query)
          : undefined;
    const bgm = usedHookBgm ? undefined : clip.bgm;
    yield* withTimeout(
      callHost((callbacks) =>
        api.operateGameRecorderVideo!({
          title: clip.title,
          ...(clip.desc !== undefined && { desc: clip.desc }),
          ...(query !== undefined && { query }),
          timeRange: clip.timeRange,
          ...(bgm !== undefined && { bgm }),
          volume: clip.volume ?? 0.85,
          atempo: clip.atempo ?? 1,
          audioMix: clip.audioMix ?? false,
          ...callbacks,
        }),
      ).pipe(
        Effect.asVoid,
        Effect.mapError((error) => new WechatRecorderError({ reason: hostFailure(error) })),
      ),
      interactiveTimeout,
      (timedOut) => new WechatRecorderError({ reason: timedOut }),
    );
  });

  config.onStateHook?.({
    capture: () => ({
      hidden,
      state,
      circuit,
      activeDurationCapMs,
      accumulatedRecMs,
      segmentElapsedMs: state === "recording" ? Math.max(0, clock() - segmentStartClock) : 0,
      usedHookBgm,
      baselineFrameMs,
      hasBaselineSamples,
      recFrameSamples: recFrameSamples.slice(),
      recFrameSum,
      lowFpsAccumMs,
    }),
    restore(snapshot) {
      hidden = snapshot.hidden;
      circuit = snapshot.circuit;
      activeDurationCapMs = snapshot.activeDurationCapMs;
      accumulatedRecMs = snapshot.accumulatedRecMs;
      segmentStartClock = snapshot.state === "recording" ? clock() - snapshot.segmentElapsedMs : 0;
      usedHookBgm = snapshot.usedHookBgm;
      baselineFrameMs = snapshot.baselineFrameMs;
      hasBaselineSamples = snapshot.hasBaselineSamples;
      recFrameSamples.splice(0, recFrameSamples.length, ...snapshot.recFrameSamples);
      recFrameSum = snapshot.recFrameSum;
      lowFpsAccumMs = snapshot.lowFpsAccumMs;
      setState(snapshot.state);
    },
  });

  return {
    profile,
    isSupported,
    state: () => state,
    activeRecMs,
    hasHighlight: () => !disposed && state === "stopped" && accumulatedRecMs >= minClipMs,
    onState(listener) {
      const own = (next: WechatRecorderState) => listener(next);
      stateListeners.add(own);
      return () => void stateListeners.delete(own);
    },
    start,
    pause,
    resume,
    stop,
    rollingReset() {
      if (disposed || transitioning) return;
      const wasActive = state === "recording" || state === "paused";
      accumulatedRecMs = 0;
      segmentStartClock = 0;
      usedHookBgm = false;
      resetFrameStats();
      if (wasActive) {
        transitioning = true;
        try {
          safeAbortNative();
        } finally {
          transitioning = false;
        }
      }
      setState("idle");
    },
    abort: doAbort,
    clearClip() {
      if (circuit === "frameBudget") circuit = "ok";
      resetFrameStats();
      if (state === "stopped" || state === "aborted") {
        accumulatedRecMs = 0;
        segmentStartClock = 0;
        usedHookBgm = false;
        setState("idle");
      }
    },
    reportFrameTime(frameMs) {
      if (
        disposed ||
        !Number.isFinite(frameMs) ||
        frameMs <= 0 ||
        frameMs > FRAME_SPIKE_IGNORE_MS
      ) {
        return;
      }
      if (state !== "recording") {
        const clamped = Math.max(8, Math.min(22, frameMs));
        baselineFrameMs = hasBaselineSamples ? baselineFrameMs * 0.9 + clamped * 0.1 : clamped;
        hasBaselineSamples = true;
        return;
      }
      recFrameSamples.push(frameMs);
      recFrameSum += frameMs;
      if (recFrameSamples.length > FRAME_WINDOW_SIZE) {
        recFrameSum -= recFrameSamples.shift()!;
      }
      if (profile.tier === "medium") {
        if (frameMs > MEDIUM_LOW_FPS_FRAME_MS) {
          lowFpsAccumMs += frameMs;
          if (lowFpsAccumMs >= MEDIUM_LOW_FPS_ABORT_MS) {
            doAbort("frameBudget");
            return;
          }
        } else {
          lowFpsAccumMs = 0;
        }
      }
      if (recFrameSamples.length >= FRAME_WINDOW_SIZE) {
        const avg = recFrameSum / recFrameSamples.length;
        if (avg - baselineFrameMs > maxFrameBudgetDeltaMs) {
          doAbort("frameBudget");
        }
      }
    },
    openShareEditor,
  };
}
