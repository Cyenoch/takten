import { Store } from "../store";

/** Explicit discriminated-union lifecycle for a background task or subsystem. */
export type TaskStatus =
  | { readonly kind: "running"; readonly startedAt: number; readonly detail?: string }
  | {
      readonly kind: "succeeded";
      readonly finishedAt: number;
      readonly durationMs?: number;
      readonly detail?: string;
    }
  | {
      readonly kind: "stale";
      readonly updatedAt: number;
      readonly reason: string;
      readonly detail?: string;
    }
  | {
      readonly kind: "failed";
      readonly failedAt: number;
      readonly error: string;
      readonly detail?: string;
    };

export type TaskOrigin = "system" | "job";

export interface BackgroundTask {
  readonly id: string;
  readonly title: string;
  readonly origin: TaskOrigin;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly canRetry: boolean;
}

export interface ReactiveTaskSpec {
  readonly id: string;
  readonly title: string;
  readonly status: TaskStatus;
  readonly canRetry: boolean;
  readonly retry?: () => Promise<boolean | void>;
}

export interface TrackedJobInput {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly run: () => Promise<void>;
}

export interface TasksSnapshot {
  readonly tasks: readonly BackgroundTask[];
  readonly runningCount: number;
  readonly failedCount: number;
  readonly staleCount: number;
  readonly completedJobCount: number;
}

interface JobRecord {
  readonly id: string;
  readonly title: string;
  readonly detail?: string;
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly runner: () => Promise<void>;
}

interface RetryOverlay {
  readonly attempt: number;
  readonly sourceSignature: string;
  readonly status: TaskStatus;
}

const EMPTY_SNAPSHOT: TasksSnapshot = {
  tasks: [],
  runningCount: 0,
  failedCount: 0,
  staleCount: 0,
  completedJobCount: 0,
};

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function statusSignature(status: TaskStatus): string {
  switch (status.kind) {
    case "running":
      return `running\0${status.detail ?? ""}`;
    case "succeeded":
      return `succeeded\0${status.detail ?? ""}`;
    case "stale":
      return `stale\0${status.reason}\0${status.detail ?? ""}`;
    case "failed":
      return `failed\0${status.error}\0${status.detail ?? ""}`;
  }
}

function withPreservedTimestamp(next: TaskStatus, prev: TaskStatus | undefined): TaskStatus {
  if (!prev || statusSignature(next) !== statusSignature(prev)) return next;
  switch (next.kind) {
    case "running":
      return prev.kind === "running" ? { ...next, startedAt: prev.startedAt } : next;
    case "succeeded":
      return prev.kind === "succeeded" ? { ...next, finishedAt: prev.finishedAt } : next;
    case "stale":
      return prev.kind === "stale" ? { ...next, updatedAt: prev.updatedAt } : next;
    case "failed":
      return prev.kind === "failed" ? { ...next, failedAt: prev.failedAt } : next;
  }
}

/**
 * Single authoritative store merging reactive background subsystem states and tracked one-off jobs.
 * Retry attempts carry monotonic generation ids (`attempt`) to prevent duplicate execution and
 * discard stale async completions.
 */
export class TasksStore extends Store<TasksSnapshot> {
  private readonly reactiveGroups = new Map<string, readonly ReactiveTaskSpec[]>();
  private readonly jobs = new Map<string, JobRecord>();
  private readonly retryOverlays = new Map<string, RetryOverlay>();
  private readonly latestAttemptById = new Map<string, number>();
  private nextAttempt = 0;

  constructor(private readonly now: () => number = () => Date.now()) {
    super(EMPTY_SNAPSHOT);
  }

  /** Replaces the reactive subsystem specs for the default group. */
  setReactiveTasks(specs: readonly ReactiveTaskSpec[]): void {
    this.setReactiveGroup("default", specs);
  }

  /** Replaces the reactive subsystem specs for one named group while preserving other groups. */
  setReactiveGroup(group: string, specs: readonly ReactiveTaskSpec[]): void {
    const previousGroup = this.reactiveGroups.get(group) ?? [];
    const previousById = new Map(previousGroup.map((spec) => [spec.id, spec]));
    const nextIds = new Set<string>();

    const normalized = specs.map((spec): ReactiveTaskSpec => {
      nextIds.add(spec.id);
      const prev = previousById.get(spec.id);
      const status = withPreservedTimestamp(spec.status, prev?.status);
      const overlay = this.retryOverlays.get(spec.id);
      if (overlay) {
        if (
          overlay.status.kind === "failed" &&
          statusSignature(status) !== overlay.sourceSignature
        ) {
          // Clear a prior failed retry once the underlying subsystem publishes a genuinely new state.
          this.retryOverlays.delete(spec.id);
        } else if (overlay.status.kind === "running" && status.kind === "succeeded") {
          // Self-healed while retry was still in-flight: surface healthy state immediately.
          this.retryOverlays.delete(spec.id);
        }
      }
      return { ...spec, status };
    });

    for (const prev of previousGroup) {
      if (!nextIds.has(prev.id)) {
        this.retryOverlays.delete(prev.id);
      }
    }

    if (normalized.length === 0) {
      this.reactiveGroups.delete(group);
    } else {
      this.reactiveGroups.set(group, normalized);
    }
    this.emit();
  }

  /** Runs a trackable one-off async job and records running, duration, or explicit failure state. */
  async runJob(input: TrackedJobInput): Promise<void> {
    await this.executeJob(input.id, input.title, input.detail, input.run);
  }

  /**
   * Retries a failed/stale reactive task or one-off job.
   * Ignores clicks while the task is already `running` and drops stale completions from superseded attempts.
   */
  async retry(taskId: string): Promise<boolean> {
    const current = this.state.tasks.find((task) => task.id === taskId);
    if (!current || current.status.kind === "running" || !current.canRetry) {
      return false;
    }

    const job = this.jobs.get(taskId);
    if (job) {
      await this.executeJob(job.id, job.title, job.detail, job.runner);
      return this.jobs.get(taskId)?.status.kind === "succeeded";
    }

    const spec = this.findReactiveSpec(taskId);
    if (!spec?.retry || !spec.canRetry) {
      return false;
    }

    const attempt = ++this.nextAttempt;
    this.latestAttemptById.set(taskId, attempt);
    const sourceSignature = statusSignature(spec.status);
    this.retryOverlays.set(taskId, {
      attempt,
      sourceSignature,
      status: { kind: "running", startedAt: this.now(), detail: "Retrying" },
    });
    this.emit();

    try {
      const accepted = await spec.retry();
      if (this.latestAttemptById.get(taskId) !== attempt) {
        return false;
      }
      if (this.retryOverlays.get(taskId)?.attempt === attempt) {
        this.retryOverlays.delete(taskId);
        this.emit();
      }
      return accepted !== false;
    } catch (error) {
      if (this.latestAttemptById.get(taskId) !== attempt) {
        return false;
      }
      const latestSpec = this.findReactiveSpec(taskId);
      if (!latestSpec || statusSignature(latestSpec.status) !== sourceSignature) {
        // Underlying task either self-healed/changed or was removed while retry was in flight.
        if (this.retryOverlays.get(taskId)?.attempt === attempt) {
          this.retryOverlays.delete(taskId);
          this.emit();
        }
        return false;
      }
      this.retryOverlays.set(taskId, {
        attempt,
        sourceSignature,
        status: {
          kind: "failed",
          failedAt: this.now(),
          error: errorMessageOf(error),
        },
      });
      this.emit();
      return false;
    }
  }

  /** Removes completed one-off jobs while keeping active/failed jobs and reactive system tasks. */
  clearCompleted(): void {
    let changed = false;
    for (const [id, job] of this.jobs) {
      if (job.status.kind === "succeeded") {
        this.jobs.delete(id);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  /** Whether any task is running, stale, failed, or a one-off job is present. */
  hasAttention(): boolean {
    const { runningCount, failedCount, staleCount } = this.state;
    return runningCount > 0 || failedCount > 0 || staleCount > 0 || this.jobs.size > 0;
  }

  private async executeJob(
    id: string,
    title: string,
    detail: string | undefined,
    runner: () => Promise<void>,
  ): Promise<void> {
    const attempt = ++this.nextAttempt;
    const startedAt = this.now();
    this.jobs.set(id, {
      id,
      title,
      ...(detail !== undefined ? { detail } : {}),
      status: { kind: "running", startedAt, ...(detail !== undefined ? { detail } : {}) },
      attempt,
      runner,
    });
    this.emit();

    try {
      await runner();
      if (this.jobs.get(id)?.attempt !== attempt) return;
      const finishedAt = this.now();
      this.jobs.set(id, {
        id,
        title,
        ...(detail !== undefined ? { detail } : {}),
        status: {
          kind: "succeeded",
          finishedAt,
          durationMs: Math.max(0, finishedAt - startedAt),
          ...(detail !== undefined ? { detail } : {}),
        },
        attempt,
        runner,
      });
      this.emit();
    } catch (error) {
      if (this.jobs.get(id)?.attempt !== attempt) return;
      this.jobs.set(id, {
        id,
        title,
        ...(detail !== undefined ? { detail } : {}),
        status: {
          kind: "failed",
          failedAt: this.now(),
          error: errorMessageOf(error),
          ...(detail !== undefined ? { detail } : {}),
        },
        attempt,
        runner,
      });
      this.emit();
    }
  }

  private findReactiveSpec(taskId: string): ReactiveTaskSpec | undefined {
    for (const specs of this.reactiveGroups.values()) {
      const found = specs.find((spec) => spec.id === taskId);
      if (found) return found;
    }
    return undefined;
  }

  private emit(): void {
    const tasks: BackgroundTask[] = [];
    let runningCount = 0;
    let failedCount = 0;
    let staleCount = 0;
    let completedJobCount = 0;

    for (const job of this.jobs.values()) {
      const task: BackgroundTask = {
        id: job.id,
        title: job.title,
        origin: "job",
        status: job.status,
        attempt: job.attempt,
        canRetry: job.status.kind === "failed",
      };
      tasks.push(task);
      if (task.status.kind === "running") runningCount++;
      else if (task.status.kind === "failed") failedCount++;
      else if (task.status.kind === "stale") staleCount++;
      else completedJobCount++;
    }

    for (const specs of this.reactiveGroups.values()) {
      for (const spec of specs) {
        const overlay = this.retryOverlays.get(spec.id);
        const status = overlay ? overlay.status : spec.status;
        const canRetry =
          status.kind !== "running" &&
          Boolean(spec.retry) &&
          (spec.canRetry || overlay?.status.kind === "failed");
        const task: BackgroundTask = {
          id: spec.id,
          title: spec.title,
          origin: "system",
          status,
          attempt: overlay?.attempt ?? 0,
          canRetry,
        };
        tasks.push(task);
        if (task.status.kind === "running") runningCount++;
        else if (task.status.kind === "failed") failedCount++;
        else if (task.status.kind === "stale") staleCount++;
      }
    }

    this.set({
      tasks,
      runningCount,
      failedCount,
      staleCount,
      completedJobCount,
    });
  }
}
