import {
  downloadErrorIn,
  retryDownload,
  type DownloadError,
  type PlatformLifecycle,
  type RetrySignals,
} from "@takten/platform";
import { Cause, Deferred, Effect, Exit, Option } from "effect";

export interface StartSignals extends RetrySignals {
  readonly lifecycle: Pick<PlatformLifecycle, "onShow">;
  onOnline(listener: () => void): () => void;
}

interface OpenFile {
  /** 0 to 1, where the host tells. */
  part: number;
  /** Why it does not come right now. */
  problem: DownloadError | undefined;
  /** Only while it waits for the player. */
  goOn: (() => void) | undefined;
}

/** Until the scene asks for its files, nobody knows how many follow. */
const SHARE_BEFORE_SCENE = 0.5;

/** Waiting can help, or the player can make room. Anything else is an error of the game. */
const canStillCome = ({ passing, problem }: DownloadError) => passing || problem === "storage";

/**
 * After automatic retries, interactive screens can ask the player to retry in place.
 * A log-only screen reports the failure to the caller instead.
 */
export class StartFiles {
  private readonly open = new Set<OpenFile>();
  private done = 0;
  private from = 0;
  private share = SHARE_BEFORE_SCENE;
  private shown = 0;
  private over = false;
  private readonly unsubscribe: readonly (() => void)[];

  constructor(
    private readonly signals: StartSignals,
    private readonly onChange: () => void,
    private readonly blocked?: Deferred.Deferred<never, DownloadError>,
  ) {
    const retry = () => this.retry();
    this.unsubscribe = [signals.lifecycle.onShow(retry), signals.onOnline(retry)];
  }

  /** `attempt` is called until it works, or fails for good. After the start only once. */
  load<T, E, R>(attempt: Effect.Effect<T, E, R>): Effect.Effect<T, E, R> {
    if (this.over) return attempt;
    return this.follow((change) =>
      retryDownload(attempt, {
        signals: this.signals,
        onFailure: (error) => change({ problem: downloadErrorIn(error) }),
      }),
    );
  }

  /** For a request that is tried again by itself and tells how far it is. */
  follow<T, E, R>(
    request: (change: (next: Partial<OpenFile>) => void) => Effect.Effect<T, E, R>,
  ): Effect.Effect<T, E, R> {
    return Effect.suspend(() => {
      if (this.over) return request(() => {});
      const file: OpenFile = { part: 0, problem: undefined, goOn: undefined };
      const change = (next: Partial<OpenFile>) => this.change(file, next);
      return Effect.acquireUseRelease(
        Effect.sync(() => {
          this.open.add(file);
          this.onChange();
        }),
        () =>
          Effect.gen({ self: this }, function* () {
            for (;;) {
              const exit = yield* Effect.exit(request(change));
              if (Exit.isSuccess(exit)) return exit.value;
              const failure = Cause.findErrorOption(exit.cause);
              const error = Option.getOrUndefined(failure);
              const problem = error !== undefined ? downloadErrorIn(error) : undefined;
              if (this.over || !problem || !canStillCome(problem)) {
                return yield* Effect.failCause(exit.cause);
              }
              if (this.blocked) {
                // End the whole start before an enclosing asset loader can retry for another minute.
                yield* Deferred.fail(this.blocked, problem);
                return yield* Effect.failCause(exit.cause);
              }
              const waiter = Deferred.makeUnsafe<void>();
              change({
                problem,
                goOn: () => void Deferred.doneUnsafe(waiter, Effect.void),
              });
              yield* Deferred.await(waiter);
              if (this.over) return yield* Effect.failCause(exit.cause);
            }
          }),
        () =>
          Effect.sync(() => {
            this.open.delete(file);
            this.done++;
            if (!this.over) this.onChange();
          }),
      );
    });
  }

  /** Those that wait are tried again. Otherwise does nothing. */
  retry(): void {
    const waiting = [...this.open].filter(({ goOn }) => goOn);
    if (waiting.length === 0) return;
    const goOn = waiting.map((file) => file.goOn);
    for (const file of waiting)
      Object.assign(file, { part: 0, problem: undefined, goOn: undefined });
    // Once for all: while one of them still waits, the start counts as failed.
    this.onChange();
    for (const start of goOn) start?.();
  }

  /** From now on the files of the scene are asked for, and no others count. */
  sceneRequested(): void {
    this.from = this.progress;
    this.share = 1 - this.from;
    this.done = 0;
  }

  /** The start is over. What still waits fails, so whoever asked for it decides. */
  end(): void {
    this.over = true;
    for (const off of this.unsubscribe) off();
    for (const { goOn } of this.open) goOn?.();
  }

  /** 0 to 1, and never back although more files can follow. */
  get progress(): number {
    const parts = [...this.open].reduce((sum, { part }) => sum + part, this.done);
    const total = this.done + this.open.size;
    const now = total === 0 ? this.from : this.from + (this.share * parts) / total;
    this.shown = Math.max(this.shown, now);
    return this.shown;
  }

  /** Whether files only come if the player does something. */
  get waits(): boolean {
    return [...this.open].some(({ goOn }) => goOn);
  }

  get problem(): DownloadError | undefined {
    const files = [...this.open];
    return (files.find(({ goOn }) => goOn) ?? files.find(({ problem }) => problem))?.problem;
  }

  private change(file: OpenFile, next: Partial<OpenFile>): void {
    Object.assign(file, next);
    if (!this.over) this.onChange();
  }
}
