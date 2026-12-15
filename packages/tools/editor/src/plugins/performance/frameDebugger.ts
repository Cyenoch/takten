import {
  summarizeRenderDiagnostic,
  type BatchBreakReason,
  type BatchBreakRecord,
  type BatchBreakSummaryEntry,
  type GpuBackend,
  type RenderDiagnosticSummary,
  type RenderFrameDiagnostic,
} from "@takten/render";

import { Store } from "../../client/store";
import { formatMs } from "./format";

export const DEFAULT_CAPTURE_TIMEOUT_MS = 1500;
export const DEFAULT_GPU_READBACK_TIMEOUT_MS = 250;

/** Minimal render diagnostic hook satisfied by `RenderApi` and test/preview bridges. */
export interface RenderDiagnosticSource {
  readonly backend: GpuBackend | "none";
  requestFrameDiagnostic(): void;
  consumeFrameDiagnostic(): RenderFrameDiagnostic | undefined;
}

export type FrameDebuggerUnavailableReason = "not-running" | "no-renderer" | "headless";

export interface FrameDebuggerUiAttribution {
  readonly uiSdfDraws: number;
  readonly uiTextDraws: number;
  readonly uiStencilMasks: number;
  readonly uiCanvasGroups: number;
  readonly uiPlacements: number;
  readonly uiSyncMs: number;
  readonly hasStencilMaskWarning: boolean;
  readonly hasCanvasGroupWarning: boolean;
}

export interface FrameDebuggerSnapshot {
  readonly diagnostic: RenderFrameDiagnostic;
  readonly summary: RenderDiagnosticSummary;
  readonly triangles: number;
  readonly targetBytes: number;
  readonly batchBreakCount: number;
  readonly passIds: readonly string[];
  readonly reasonCounts: readonly BatchBreakSummaryEntry[];
  readonly uiAttribution: FrameDebuggerUiAttribution | null;
  readonly capturedAtMs: number;
  readonly step: number | null;
}

export type FrameDebuggerState =
  | { readonly kind: "idle" }
  | {
      readonly kind: "capturing";
      readonly requestId: number;
      readonly startedAtMs: number;
      readonly previous: FrameDebuggerSnapshot | null;
    }
  | {
      readonly kind: "ready";
      readonly snapshot: FrameDebuggerSnapshot;
    }
  | {
      readonly kind: "unavailable";
      readonly reason: FrameDebuggerUnavailableReason;
    }
  | {
      readonly kind: "error";
      readonly message: string;
      readonly previous: FrameDebuggerSnapshot | null;
    };

export type FrameDebuggerEvent =
  | { readonly type: "SYNC_AVAILABILITY"; readonly available: true }
  | {
      readonly type: "SYNC_AVAILABILITY";
      readonly available: false;
      readonly reason: FrameDebuggerUnavailableReason;
    }
  | { readonly type: "RUN_CHANGED" }
  | { readonly type: "REQUEST_CAPTURE"; readonly requestId: number; readonly startedAtMs: number }
  | {
      readonly type: "CAPTURE_SUCCEEDED";
      readonly requestId: number;
      readonly snapshot: FrameDebuggerSnapshot;
    }
  | {
      readonly type: "REFRESH_GPU_TIMINGS";
      readonly previousSnapshot: FrameDebuggerSnapshot;
      readonly snapshot: FrameDebuggerSnapshot;
    }
  | {
      readonly type: "CAPTURE_UNAVAILABLE";
      readonly requestId: number;
      readonly reason: FrameDebuggerUnavailableReason;
    }
  | {
      readonly type: "CAPTURE_FAILED";
      readonly requestId: number;
      readonly message: string;
    }
  | { readonly type: "CANCEL_CAPTURE" }
  | { readonly type: "CLEAR" };

export interface BatchBreakFilter {
  readonly reason: BatchBreakReason | "all";
  readonly passId: string | "all";
}

function finiteNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function finiteNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
}

function previousSnapshotOf(state: FrameDebuggerState): FrameDebuggerSnapshot | null {
  if (state.kind === "ready") return state.snapshot;
  if (state.kind === "capturing" || state.kind === "error") return state.previous;
  return null;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Single pure exhaustive transition entry point for `FrameDebuggerState`. */
export function transitionFrameDebugger(
  state: FrameDebuggerState,
  event: FrameDebuggerEvent,
): FrameDebuggerState {
  switch (event.type) {
    case "SYNC_AVAILABILITY":
      if (!event.available) return { kind: "unavailable", reason: event.reason };
      return state.kind === "unavailable" ? { kind: "idle" } : state;

    case "RUN_CHANGED":
      return { kind: "idle" };

    case "REQUEST_CAPTURE":
      if (state.kind === "unavailable" || state.kind === "capturing") return state;
      return {
        kind: "capturing",
        requestId: event.requestId,
        startedAtMs: event.startedAtMs,
        previous: previousSnapshotOf(state),
      };

    case "CAPTURE_SUCCEEDED":
      if (state.kind !== "capturing" || state.requestId !== event.requestId) return state;
      return { kind: "ready", snapshot: event.snapshot };

    case "REFRESH_GPU_TIMINGS":
      if (state.kind !== "ready" || state.snapshot !== event.previousSnapshot) return state;
      return { kind: "ready", snapshot: event.snapshot };

    case "CAPTURE_UNAVAILABLE":
      if (state.kind !== "capturing" || state.requestId !== event.requestId) return state;
      return { kind: "unavailable", reason: event.reason };

    case "CAPTURE_FAILED":
      if (state.kind !== "capturing" || state.requestId !== event.requestId) return state;
      return { kind: "error", message: event.message, previous: state.previous };

    case "CANCEL_CAPTURE":
      if (state.kind !== "capturing") return state;
      return state.previous ? { kind: "ready", snapshot: state.previous } : { kind: "idle" };

    case "CLEAR":
      return state.kind === "unavailable" ? state : { kind: "idle" };
  }
}

/** Resolves whether a live render diagnostic source is available for capture. */
export function resolveAvailability(
  runActive: boolean,
  source: RenderDiagnosticSource | null | undefined,
):
  | { readonly available: true }
  | { readonly available: false; readonly reason: FrameDebuggerUnavailableReason } {
  if (!runActive) return { available: false, reason: "not-running" };
  if (!source) return { available: false, reason: "no-renderer" };
  if (source.backend === "none") return { available: false, reason: "headless" };
  return { available: true };
}

/** Builds a normalized, immutable snapshot from a `RenderFrameDiagnostic`. */
export function buildFrameDebuggerSnapshot(
  diagnostic: RenderFrameDiagnostic,
  meta: { readonly capturedAtMs: number; readonly step?: number | null },
): FrameDebuggerSnapshot {
  const summary = summarizeRenderDiagnostic(diagnostic);
  const triangles = Math.floor(summary.vertices / 3);
  const targetBytes =
    summary.totalTargetBytes > 0
      ? summary.totalTargetBytes
      : finiteNonNegative(diagnostic.stats.targetBytes);

  const passIds: string[] = [];
  const seenPasses = new Set<string>();
  for (const pass of diagnostic.passes) {
    if (!seenPasses.has(pass.id)) {
      seenPasses.add(pass.id);
      passIds.push(pass.id);
    }
  }
  for (const entry of diagnostic.batchBreaks) {
    if (!seenPasses.has(entry.passId)) {
      seenPasses.add(entry.passId);
      passIds.push(entry.passId);
    }
  }

  const ui = diagnostic.ui;
  const uiAttribution: FrameDebuggerUiAttribution | null = ui
    ? {
        uiSdfDraws: finiteNonNegativeInt(ui.sdfDraws),
        uiTextDraws: finiteNonNegativeInt(ui.textDraws),
        uiStencilMasks: finiteNonNegativeInt(ui.stencilMasks),
        uiCanvasGroups: finiteNonNegativeInt(ui.canvasGroups),
        uiPlacements: finiteNonNegativeInt(ui.placements),
        uiSyncMs: finiteNonNegative(ui.syncMs),
        hasStencilMaskWarning: finiteNonNegativeInt(ui.stencilMasks) > 0,
        hasCanvasGroupWarning: finiteNonNegativeInt(ui.canvasGroups) > 0,
      }
    : null;

  return {
    diagnostic,
    summary,
    triangles,
    targetBytes,
    batchBreakCount: diagnostic.batchBreaks.length,
    passIds,
    reasonCounts: summary.topBatchBreaks,
    uiAttribution,
    capturedAtMs: meta.capturedAtMs,
    step: meta.step ?? null,
  };
}

/** Filters batch-break records by `reason` and/or `passId`. */
export function filterBatchBreaks(
  breaks: readonly BatchBreakRecord[],
  filter: BatchBreakFilter,
): readonly BatchBreakRecord[] {
  if (filter.reason === "all" && filter.passId === "all") return breaks;
  return breaks.filter(
    (entry) =>
      (filter.reason === "all" || entry.reason === filter.reason) &&
      (filter.passId === "all" || entry.passId === filter.passId),
  );
}

/** Formats pass dimensions cleanly as `W × H`. */
export function formatResolution(width: number, height: number): string {
  return `${finiteNonNegativeInt(width)} × ${finiteNonNegativeInt(height)}`;
}

/** Formats optional timing values (`gpuMs` is `undefined` on WebGL2, rendered as `-`). */
export function formatOptionalMs(value: number | undefined): string {
  if (value === undefined || !Number.isFinite(value)) return "-";
  return formatMs(value > 0 ? value : 0);
}

/** Formats a capture wall-clock timestamp as `HH:MM:SS`. */
export function formatCaptureTime(capturedAtMs: number): string {
  const date = new Date(Number.isFinite(capturedAtMs) ? capturedAtMs : 0);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export interface FrameDebuggerHost {
  readonly isActive: () => boolean;
  readonly getSource: () => RenderDiagnosticSource | null | undefined;
  readonly getStep: () => number | null;
  readonly nowMs?: () => number;
  readonly scheduleFrame?: (callback: () => void) => () => void;
  readonly timeoutMs?: number;
  readonly gpuReadbackTimeoutMs?: number;
  readonly timeoutMessage?: string;
}

const defaultScheduleFrame = (callback: () => void): (() => void) => {
  if (typeof requestAnimationFrame === "function" && typeof cancelAnimationFrame === "function") {
    const id = requestAnimationFrame(callback);
    return () => cancelAnimationFrame(id);
  }
  const timer = setTimeout(callback, 16);
  return () => clearTimeout(timer);
};

/**
 * On-demand single-frame diagnostic capture coordinator.
 * Arms `requestFrameDiagnostic()` only when `capture()` is explicitly triggered and runs
 * zero timers or per-frame work while idle, ready, unavailable, error, or disposed.
 */
export class FrameDebuggerController {
  readonly store = new Store<{ readonly value: FrameDebuggerState }>({
    value: { kind: "idle" },
  });

  private requestSeq = 0;
  private cancelScheduled: (() => void) | null = null;
  private active = true;
  private disposed = false;

  constructor(private host: FrameDebuggerHost) {
    this.syncAvailability();
  }

  get state(): FrameDebuggerState {
    return this.store.state.value;
  }

  setHost(host: FrameDebuggerHost): void {
    this.host = host;
    this.syncAvailability();
  }

  activate(): void {
    if (this.disposed) return;
    this.active = true;
    this.syncAvailability();
  }

  deactivate(): void {
    this.active = false;
    this.stopPendingSchedule();
    this.requestSeq++;
    this.dispatch({ type: "CANCEL_CAPTURE" });
  }

  syncAvailability(): void {
    const availability = resolveAvailability(this.host.isActive(), this.host.getSource());
    if (!availability.available) {
      this.stopPendingSchedule();
    }
    this.dispatch(
      availability.available
        ? { type: "SYNC_AVAILABILITY", available: true }
        : { type: "SYNC_AVAILABILITY", available: false, reason: availability.reason },
    );
  }

  onRunChanged(): void {
    this.stopPendingSchedule();
    this.requestSeq++;
    this.dispatch({ type: "RUN_CHANGED" });
    this.syncAvailability();
  }

  capture(): void {
    if (this.disposed || !this.active) return;
    const availability = resolveAvailability(this.host.isActive(), this.host.getSource());
    if (!availability.available) {
      this.stopPendingSchedule();
      this.dispatch({
        type: "SYNC_AVAILABILITY",
        available: false,
        reason: availability.reason,
      });
      return;
    }
    if (this.state.kind === "capturing") return;

    const source = this.host.getSource();
    if (!source) return;

    this.stopPendingSchedule();
    const requestId = ++this.requestSeq;
    const now = this.now();
    this.dispatch({ type: "REQUEST_CAPTURE", requestId, startedAtMs: now });

    try {
      // Drain any stale diagnostic left by an earlier cancelled capture before arming the next frame.
      source.consumeFrameDiagnostic();
      source.requestFrameDiagnostic();
    } catch (error) {
      this.dispatch({ type: "CAPTURE_FAILED", requestId, message: errorMessage(error) });
      return;
    }

    this.schedulePoll(requestId, now);
  }

  cancelCapture(): void {
    this.stopPendingSchedule();
    this.requestSeq++;
    this.dispatch({ type: "CANCEL_CAPTURE" });
  }

  clear(): void {
    this.stopPendingSchedule();
    this.requestSeq++;
    this.dispatch({ type: "CLEAR" });
  }

  dispose(): void {
    this.disposed = true;
    this.deactivate();
  }

  private now(): number {
    return (this.host.nowMs ?? (() => Date.now()))();
  }

  private schedulePoll(requestId: number, startedAtMs: number): void {
    this.stopPendingSchedule();
    const schedule = this.host.scheduleFrame ?? defaultScheduleFrame;
    this.cancelScheduled = schedule(() => {
      this.cancelScheduled = null;
      this.poll(requestId, startedAtMs);
    });
  }

  private poll(requestId: number, startedAtMs: number): void {
    if (this.disposed || this.requestSeq !== requestId || this.state.kind !== "capturing") {
      return;
    }

    const availability = resolveAvailability(this.host.isActive(), this.host.getSource());
    if (!availability.available) {
      this.dispatch({
        type: "CAPTURE_UNAVAILABLE",
        requestId,
        reason: availability.reason,
      });
      return;
    }

    const source = this.host.getSource();
    if (!source) {
      this.dispatch({
        type: "CAPTURE_UNAVAILABLE",
        requestId,
        reason: "no-renderer",
      });
      return;
    }

    let diagnostic: RenderFrameDiagnostic | undefined;
    try {
      diagnostic = source.consumeFrameDiagnostic();
    } catch (error) {
      this.dispatch({ type: "CAPTURE_FAILED", requestId, message: errorMessage(error) });
      return;
    }

    if (diagnostic !== undefined) {
      if (diagnostic.backend === "none") {
        this.dispatch({
          type: "CAPTURE_UNAVAILABLE",
          requestId,
          reason: "headless",
        });
        return;
      }
      const capturedAtMs = this.now();
      const step = this.host.getStep();
      const snapshot = buildFrameDebuggerSnapshot(diagnostic, { capturedAtMs, step });
      this.dispatch({ type: "CAPTURE_SUCCEEDED", requestId, snapshot });

      // WebGPU `GpuFrameCounter.readTimestamps` resolves `GPUBuffer.mapAsync()` asynchronously
      // after `PixiRender.frame()` publishes the diagnostic, mutating `pass.gpuMs` in place.
      if (
        diagnostic.backend === "webgpu" &&
        diagnostic.passes.length > 0 &&
        diagnostic.passes.every((pass) => pass.gpuMs === undefined)
      ) {
        this.scheduleGpuWatch(requestId, snapshot, capturedAtMs, step, capturedAtMs);
      }
      return;
    }

    const timeoutMs = this.host.timeoutMs ?? DEFAULT_CAPTURE_TIMEOUT_MS;
    if (this.now() - startedAtMs >= timeoutMs) {
      this.dispatch({
        type: "CAPTURE_FAILED",
        requestId,
        message: this.host.timeoutMessage ?? "Timed out waiting for rendered frame diagnostic",
      });
      return;
    }

    this.schedulePoll(requestId, startedAtMs);
  }

  private scheduleGpuWatch(
    requestId: number,
    snapshot: FrameDebuggerSnapshot,
    capturedAtMs: number,
    step: number | null,
    watchStartedAtMs: number,
  ): void {
    this.stopPendingSchedule();
    const schedule = this.host.scheduleFrame ?? defaultScheduleFrame;
    this.cancelScheduled = schedule(() => {
      this.cancelScheduled = null;
      this.pollGpuTimings(requestId, snapshot, capturedAtMs, step, watchStartedAtMs);
    });
  }

  private pollGpuTimings(
    requestId: number,
    snapshot: FrameDebuggerSnapshot,
    capturedAtMs: number,
    step: number | null,
    watchStartedAtMs: number,
  ): void {
    if (
      this.disposed ||
      !this.active ||
      this.requestSeq !== requestId ||
      this.state.kind !== "ready" ||
      this.state.snapshot !== snapshot
    ) {
      return;
    }

    if (snapshot.diagnostic.passes.some((pass) => pass.gpuMs !== undefined)) {
      const updated = buildFrameDebuggerSnapshot(snapshot.diagnostic, { capturedAtMs, step });
      this.dispatch({
        type: "REFRESH_GPU_TIMINGS",
        previousSnapshot: snapshot,
        snapshot: updated,
      });
      return;
    }

    const gpuTimeoutMs = this.host.gpuReadbackTimeoutMs ?? DEFAULT_GPU_READBACK_TIMEOUT_MS;
    if (this.now() - watchStartedAtMs >= gpuTimeoutMs) {
      return;
    }

    this.scheduleGpuWatch(requestId, snapshot, capturedAtMs, step, watchStartedAtMs);
  }

  private stopPendingSchedule(): void {
    if (this.cancelScheduled) {
      this.cancelScheduled();
      this.cancelScheduled = null;
    }
  }

  private dispatch(event: FrameDebuggerEvent): void {
    this.store.set({ value: transitionFrameDebugger(this.state, event) });
  }
}
