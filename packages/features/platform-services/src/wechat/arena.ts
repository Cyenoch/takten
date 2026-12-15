import { type Duration, Effect } from "effect";

import {
  CancelledReason,
  HostFailureReason,
  InvalidStateReason,
  UnavailableReason,
  WechatArenaError,
  type WechatArenaApi,
  type WechatArenaChallengeLaunch,
  type WechatArenaChallengeOptions,
  type WechatArenaChallengeOutcome,
  type WechatArenaScoreInput,
} from "../contracts";
import {
  callHost,
  hostFailure,
  isCancel,
  withTimeout,
  type HostCallbacks,
  type HostEntry,
  type HostError,
} from "../minigame/host";
import { encodeQuery } from "../minigame/services";

export interface WxRankManagerScoreOptions extends HostCallbacks {
  readonly scoreKey: string;
  readonly score: number;
  readonly subScoreKey?: number;
}

export interface WxRankManagerCreateChallengeOptions extends HostCallbacks {
  readonly scoreKey: string;
  readonly subScoreKey?: number;
  readonly title?: string;
  readonly imageUrl?: string;
}

export interface WxRankManagerChallengeStartEvent {
  readonly scoreKey?: string;
  readonly subScoreKey?: number | string;
}

/** Minimal subset of WeChat `wx.getRankManager()` (base library >= 3.14.2). */
export interface WxRankManager {
  middleUpdate(options: WxRankManagerScoreOptions): void;
  update(options: WxRankManagerScoreOptions): void;
  createChallenge(options: WxRankManagerCreateChallengeOptions): void;
  onChallengeStart(listener: (event: WxRankManagerChallengeStartEvent) => void): void;
  offChallengeStart?(listener: (event: WxRankManagerChallengeStartEvent) => void): void;
  abort?(): void;
}

export interface WechatArenaHost {
  getRankManager?(): WxRankManager | null | undefined;
  login?(options: HostCallbacks<{ readonly code?: string }>): void;
  shareAppMessage?(card: {
    readonly title?: string;
    readonly imageUrl?: string;
    readonly query: string;
  }): void;
  getLaunchOptionsSync?(): HostEntry;
  onShow?(listener: (entry: HostEntry | undefined) => void): void;
  offShow?(listener: (entry: HostEntry | undefined) => void): void;
  onHide?(listener: () => void): void;
  offHide?(listener: () => void): void;
}

export interface WechatArenaSnapshot {
  readonly loginReady: boolean;
  readonly ticket: TicketState;
  readonly pendingLaunch: WechatArenaChallengeLaunch | undefined;
  readonly left: boolean;
  readonly bootLaunchSig: string | undefined;
}

export interface WechatArenaConfig {
  /** Optional whitelist of accepted `scoreKey` values for incoming challenge launches and fallback queries. */
  readonly scoreKeys?: readonly string[];
  /** @internal */
  readonly onStateHook?: (hook: {
    capture(): WechatArenaSnapshot;
    restore(snapshot: WechatArenaSnapshot): void;
  }) => void;
}

type TicketState =
  | { readonly _tag: "none" }
  | {
      readonly _tag: "ready" | "inFlight" | "consumed";
      readonly scoreKey: string;
      readonly subScoreKey?: number;
      readonly score: number;
    };

function checkScoreKey(scoreKey: string): string {
  const trimmed = scoreKey.trim();
  if (!trimmed) throw new Error("[platform-services] arena scoreKey is empty");
  return trimmed;
}

function checkSubScoreKey(subScoreKey: number | undefined): number | undefined {
  if (subScoreKey === undefined) return undefined;
  if (!Number.isSafeInteger(subScoreKey) || subScoreKey < 0) {
    throw new Error(
      `[platform-services] arena subScoreKey ${subScoreKey} must be a non-negative integer`,
    );
  }
  return subScoreKey;
}

function checkScore(scoreKey: string, score: number): number {
  if (!Number.isFinite(score) || score < 0) {
    throw new Error(`[platform-services] arena score for "${scoreKey}" is ${score}`);
  }
  return Math.floor(score);
}

function parseOptionalInt(raw: number | string | undefined): number | undefined {
  if (typeof raw === "number") return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

function parseLaunchFromQuery(
  query: Readonly<Record<string, string>> | undefined,
  allowedKeys?: ReadonlySet<string>,
): WechatArenaChallengeLaunch | undefined {
  if (!query) return undefined;
  const scoreKey = query.mode?.trim();
  if (!scoreKey || (allowedKeys && !allowedKeys.has(scoreKey))) return undefined;
  const rawSub = query.subKey ?? query.subScoreKey;
  const subScoreKey = parseOptionalInt(rawSub);
  if (rawSub !== undefined && rawSub.trim() !== "" && subScoreKey === undefined) return undefined;
  const targetScore = parseOptionalInt(query.targetScore);
  return {
    scoreKey,
    ...(subScoreKey !== undefined && { subScoreKey }),
    ...(targetScore !== undefined && { targetScore }),
    source: "share_query_fallback",
  };
}

function parseNativeLaunch(
  event: WxRankManagerChallengeStartEvent | undefined,
  allowedKeys?: ReadonlySet<string>,
): WechatArenaChallengeLaunch | undefined {
  const scoreKey = event?.scoreKey?.trim();
  if (!scoreKey || (allowedKeys && !allowedKeys.has(scoreKey))) return undefined;
  const subScoreKey = parseOptionalInt(event?.subScoreKey);
  return {
    scoreKey,
    ...(subScoreKey !== undefined && { subScoreKey }),
    source: "wx_rank_manager",
  };
}

function launchSignature(launch: WechatArenaChallengeLaunch | undefined): string | undefined {
  if (!launch) return undefined;
  return `${launch.scoreKey}\0${launch.subScoreKey ?? ""}\0${launch.targetScore ?? ""}`;
}

export function createWechatArena(
  api: WechatArenaHost,
  onDispose: (cleanup: () => void) => void,
  config: WechatArenaConfig = {},
  timeouts: { readonly timeout: Duration.Input; readonly interactiveTimeout?: Duration.Input },
): WechatArenaApi {
  const allowedKeys = config.scoreKeys ? new Set(config.scoreKeys) : undefined;

  let rankManager: WxRankManager | undefined;
  if (typeof api.getRankManager === "function") {
    try {
      rankManager = api.getRankManager() ?? undefined;
    } catch {
      rankManager = undefined;
    }
  }
  const nativeSupported = rankManager !== undefined;

  let disposed = false;
  let loginReady = false;
  let loginWaiters: ((result: Effect.Effect<void, WechatArenaError>) => void)[] | undefined;
  let sessionEpoch = 0;
  let updateSeq = 0;
  let ticket: TicketState = { _tag: "none" };
  let pendingLaunch: WechatArenaChallengeLaunch | undefined;
  let left = false;
  let bootLaunchSig: string | undefined;
  const listeners = new Set<(launch: WechatArenaChallengeLaunch) => void>();

  const emitLaunch = (launch: WechatArenaChallengeLaunch | undefined) => {
    if (!launch || disposed) return;
    if (listeners.size === 0) {
      pendingLaunch = launch;
      return;
    }
    for (const listener of Array.from(listeners)) listener(launch);
  };

  const handleNativeStart = (event: WxRankManagerChallengeStartEvent) => {
    emitLaunch(parseNativeLaunch(event, allowedKeys));
  };

  const handleHide = () => {
    left = true;
  };

  const handleShow = (entry: HostEntry | undefined) => {
    const next = parseLaunchFromQuery(entry?.query, allowedKeys);
    if (!left) {
      // Initial onShow following getLaunchOptionsSync without an intervening onHide:
      // suppress duplicate delivery of the cold-start challenge launch.
      if (!next) return;
      const sig = launchSignature(next);
      if (sig === bootLaunchSig) return;
      bootLaunchSig = sig;
      emitLaunch(next);
      return;
    }
    left = false;
    bootLaunchSig = undefined;
    emitLaunch(next);
  };

  let nativeRegistered = false;
  if (rankManager && typeof rankManager.onChallengeStart === "function") {
    try {
      rankManager.onChallengeStart(handleNativeStart);
      nativeRegistered = true;
    } catch {
      nativeRegistered = false;
    }
  }

  if (typeof api.getLaunchOptionsSync === "function") {
    try {
      pendingLaunch = parseLaunchFromQuery(api.getLaunchOptionsSync()?.query, allowedKeys);
      bootLaunchSig = launchSignature(pendingLaunch);
    } catch {
      pendingLaunch = undefined;
      bootLaunchSig = undefined;
    }
  }

  let hideRegistered = false;
  if (typeof api.onHide === "function") {
    api.onHide(handleHide);
    hideRegistered = true;
  }

  let showRegistered = false;
  if (typeof api.onShow === "function") {
    api.onShow(handleShow);
    showRegistered = true;
  }

  onDispose(() => {
    disposed = true;
    sessionEpoch++;
    ticket = { _tag: "none" };
    pendingLaunch = undefined;
    listeners.clear();
    if (loginWaiters) {
      const pending = loginWaiters;
      loginWaiters = undefined;
      const unavailable = Effect.fail(new WechatArenaError({ reason: new UnavailableReason({}) }));
      for (const w of Array.from(pending)) w(unavailable);
    }
    if (nativeRegistered && rankManager?.offChallengeStart) {
      try {
        rankManager.offChallengeStart(handleNativeStart);
      } catch {
        // Best-effort detach on host teardown.
      }
    }
    if (hideRegistered) api.offHide?.(handleHide);
    if (showRegistered) api.offShow?.(handleShow);
  });

  /** Deduplicated `wx.login()` gate required by WeChat `RankManager`. */
  const ensureLogin = (): Effect.Effect<void, WechatArenaError> => {
    if (disposed) return Effect.fail(new WechatArenaError({ reason: new UnavailableReason({}) }));
    if (loginReady) return Effect.void;
    if (typeof api.login !== "function") {
      return Effect.fail(new WechatArenaError({ reason: new UnavailableReason({}) }));
    }
    return withTimeout(
      Effect.callback<void, WechatArenaError>((resume) => {
        const settle = (result: Effect.Effect<void, WechatArenaError>) => {
          resume(result);
        };
        const detachWaiter = (
          waiters: ((result: Effect.Effect<void, WechatArenaError>) => void)[],
        ) => {
          const idx = waiters.indexOf(settle);
          if (idx >= 0) waiters.splice(idx, 1);
          if (loginWaiters === waiters && waiters.length === 0) {
            loginWaiters = undefined;
          }
        };
        if (loginWaiters) {
          const waiters = loginWaiters;
          waiters.push(settle);
          return Effect.sync(() => detachWaiter(waiters));
        }
        const waiters = [settle];
        loginWaiters = waiters;
        const loginEpoch = sessionEpoch;
        let finished = false;
        const broadcast = (result: Effect.Effect<void, WechatArenaError>) => {
          if (finished) return;
          finished = true;
          if (loginWaiters === waiters) loginWaiters = undefined;
          for (const w of Array.from(waiters)) w(result);
        };
        try {
          api.login!({
            success(res) {
              const code = typeof res?.code === "string" ? res.code.trim() : "";
              if (!code) {
                broadcast(
                  Effect.fail(
                    new WechatArenaError({
                      reason: new HostFailureReason({ hostMessage: "login gave no code" }),
                    }),
                  ),
                );
                return;
              }
              if (!disposed && loginEpoch === sessionEpoch) loginReady = true;
              broadcast(Effect.void);
            },
            fail(error) {
              broadcast(Effect.fail(new WechatArenaError({ reason: hostFailure(error) })));
            },
          });
        } catch (cause) {
          broadcast(
            Effect.fail(
              new WechatArenaError({
                reason: new HostFailureReason({
                  hostMessage: cause instanceof Error ? cause.message : String(cause),
                }),
              }),
            ),
          );
        }
        return Effect.sync(() => detachWaiter(waiters));
      }),
      timeouts.timeout,
      (timedOut) => new WechatArenaError({ reason: timedOut }),
    );
  };

  const mapHostError = (error: HostError): WechatArenaError =>
    new WechatArenaError({
      reason: isCancel(error) ? new CancelledReason({}) : hostFailure(error),
    });

  const reportMiddleScore = Effect.fn("WechatArena.reportMiddleScore")(function* (
    input: WechatArenaScoreInput,
  ): Effect.fn.Return<void, WechatArenaError> {
    const scoreKey = checkScoreKey(input.scoreKey);
    const subScoreKey = checkSubScoreKey(input.subScoreKey);
    const score = checkScore(scoreKey, input.score);
    if (disposed || !rankManager) {
      return yield* new WechatArenaError({ reason: new UnavailableReason({}) });
    }
    const epoch = sessionEpoch;
    yield* ensureLogin();
    if (disposed || epoch !== sessionEpoch) {
      return yield* new WechatArenaError({
        reason: new InvalidStateReason({ state: "aborted", detail: "arena session was reset" }),
      });
    }
    yield* withTimeout(
      callHost((callbacks) =>
        rankManager!.middleUpdate({
          scoreKey,
          score,
          ...(subScoreKey !== undefined && { subScoreKey }),
          ...callbacks,
        }),
      ).pipe(Effect.asVoid, Effect.mapError(mapHostError)),
      timeouts.timeout,
      (timedOut) => new WechatArenaError({ reason: timedOut }),
    );
  });

  const reportFinalScore = Effect.fn("WechatArena.reportFinalScore")(function* (
    input: WechatArenaScoreInput,
  ): Effect.fn.Return<void, WechatArenaError> {
    const scoreKey = checkScoreKey(input.scoreKey);
    const subScoreKey = checkSubScoreKey(input.subScoreKey);
    const score = checkScore(scoreKey, input.score);
    if (disposed) {
      return yield* new WechatArenaError({ reason: new UnavailableReason({}) });
    }
    const epoch = sessionEpoch;
    const seq = ++updateSeq;
    ticket = { _tag: "none" };

    if (!rankManager) {
      ticket = {
        _tag: "ready",
        scoreKey,
        ...(subScoreKey !== undefined && { subScoreKey }),
        score,
      };
      return;
    }

    yield* ensureLogin();
    if (disposed || epoch !== sessionEpoch || seq !== updateSeq) {
      return yield* new WechatArenaError({
        reason: new InvalidStateReason({ state: "superseded", detail: "arena score superseded" }),
      });
    }

    yield* withTimeout(
      callHost((callbacks) =>
        rankManager!.update({
          scoreKey,
          score,
          ...(subScoreKey !== undefined && { subScoreKey }),
          ...callbacks,
        }),
      ).pipe(Effect.asVoid, Effect.mapError(mapHostError)),
      timeouts.timeout,
      (timedOut) => new WechatArenaError({ reason: timedOut }),
    );

    if (disposed || epoch !== sessionEpoch || seq !== updateSeq) {
      return yield* new WechatArenaError({
        reason: new InvalidStateReason({ state: "superseded", detail: "arena score superseded" }),
      });
    }

    ticket = {
      _tag: "ready",
      scoreKey,
      ...(subScoreKey !== undefined && { subScoreKey }),
      score,
    };
  });

  const openChallenge = Effect.fn("WechatArena.openChallenge")(function* (
    options: WechatArenaChallengeOptions,
  ): Effect.fn.Return<WechatArenaChallengeOutcome, WechatArenaError> {
    const scoreKey = checkScoreKey(options.scoreKey);
    const subScoreKey = checkSubScoreKey(options.subScoreKey);
    if (disposed) {
      return yield* new WechatArenaError({ reason: new UnavailableReason({}) });
    }

    if (rankManager) {
      if (
        ticket._tag !== "ready" ||
        ticket.scoreKey !== scoreKey ||
        ticket.subScoreKey !== subScoreKey
      ) {
        return yield* new WechatArenaError({
          reason: new InvalidStateReason({
            state: ticket._tag,
            detail: "openChallenge requires an unconsumed reportFinalScore for the same key",
          }),
        });
      }
      const epoch = sessionEpoch;
      const currentTicket = ticket;
      // Consume ticket upfront to enforce strict 1-to-1 `update() -> createChallenge()` and block double-taps.
      const inFlightTicket: TicketState = {
        _tag: "inFlight",
        scoreKey: currentTicket.scoreKey,
        ...(currentTicket.subScoreKey !== undefined && { subScoreKey: currentTicket.subScoreKey }),
        score: currentTicket.score,
      };
      ticket = inFlightTicket;
      const title = options.title?.trim() || undefined;
      const imageUrl = options.imageUrl?.trim() || undefined;
      const finishTicket = () => {
        if (ticket === inFlightTicket && epoch === sessionEpoch) {
          ticket = {
            _tag: "consumed",
            scoreKey: currentTicket.scoreKey,
            ...(currentTicket.subScoreKey !== undefined && {
              subScoreKey: currentTicket.subScoreKey,
            }),
            score: currentTicket.score,
          };
        }
      };

      return yield* Effect.gen(function* () {
        yield* ensureLogin();
        if (disposed || epoch !== sessionEpoch) {
          return yield* new WechatArenaError({
            reason: new InvalidStateReason({ state: "aborted", detail: "arena session was reset" }),
          });
        }
        yield* withTimeout(
          callHost((callbacks) =>
            rankManager!.createChallenge({
              scoreKey,
              ...(subScoreKey !== undefined && { subScoreKey }),
              ...(title !== undefined && { title }),
              ...(imageUrl !== undefined && { imageUrl }),
              ...callbacks,
            }),
          ).pipe(Effect.asVoid, Effect.mapError(mapHostError)),
          timeouts.interactiveTimeout,
          (timedOut) => new WechatArenaError({ reason: timedOut }),
        );
        return { mode: "rankManager" as const };
      }).pipe(Effect.ensuring(Effect.sync(finishTicket)));
    }

    if (options.allowShareFallback === false || typeof api.shareAppMessage !== "function") {
      return yield* new WechatArenaError({ reason: new UnavailableReason({}) });
    }
    const explicitScore =
      options.targetScore !== undefined ? checkScore(scoreKey, options.targetScore) : undefined;
    const ticketScore =
      ticket._tag !== "none" && ticket.scoreKey === scoreKey && ticket.subScoreKey === subScoreKey
        ? ticket.score
        : undefined;
    const targetScore = explicitScore ?? ticketScore;
    const queryMap: Record<string, string> = {
      ...options.extraQuery,
      mode: scoreKey,
      ...(subScoreKey !== undefined && { subKey: String(subScoreKey) }),
      ...(targetScore !== undefined && { targetScore: String(targetScore) }),
    };
    const query = encodeQuery(queryMap);
    const title = options.title?.trim() || undefined;
    const imageUrl = options.imageUrl?.trim() || undefined;
    return yield* Effect.try({
      try: () => {
        api.shareAppMessage!({
          ...(title !== undefined && { title }),
          ...(imageUrl !== undefined && { imageUrl }),
          query,
        });
        return { mode: "shareFallback" as const, query };
      },
      catch: (cause) =>
        new WechatArenaError({
          reason: new HostFailureReason({
            hostMessage: cause instanceof Error ? cause.message : String(cause),
          }),
        }),
    });
  });

  config.onStateHook?.({
    capture: () => ({
      loginReady,
      ticket: { ...ticket },
      pendingLaunch: pendingLaunch ? { ...pendingLaunch } : undefined,
      left,
      bootLaunchSig,
    }),
    restore(snapshot) {
      sessionEpoch += 1;
      updateSeq += 1;
      loginWaiters = undefined;
      loginReady = snapshot.loginReady;
      ticket = { ...snapshot.ticket };
      pendingLaunch = snapshot.pendingLaunch ? { ...snapshot.pendingLaunch } : undefined;
      left = snapshot.left;
      bootLaunchSig = snapshot.bootLaunchSig;
    },
  });

  return {
    nativeSupported,
    reportMiddleScore,
    reportFinalScore,
    openChallenge,
    onChallengeStart(listener) {
      if (disposed) return () => {};
      const own = (launch: WechatArenaChallengeLaunch) => listener(launch);
      listeners.add(own);
      if (pendingLaunch) {
        const queued = pendingLaunch;
        pendingLaunch = undefined;
        own(queued);
      }
      return () => void listeners.delete(own);
    },
    consumePendingChallenge() {
      const queued = pendingLaunch;
      pendingLaunch = undefined;
      return queued;
    },
    abortChallenge() {
      sessionEpoch++;
      ticket = { _tag: "none" };
      if (rankManager?.abort) {
        try {
          rankManager.abort();
        } catch {
          // Host may have already ended the session.
        }
      }
    },
  };
}
