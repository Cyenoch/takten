import type { AppBuilder, Capabilities } from "@takten/core";
import {
  Clock,
  type Context,
  type Duration,
  Effect,
  type Fiber,
  FiberSet,
  Layer,
  Option,
} from "effect";

import {
  CrashReporter,
  Entry,
  HostFailureReason,
  InterstitialAd,
  Leaderboard,
  LeaderboardError,
  Privacy,
  PrivacyDeniedReason,
  Profile,
  RewardedAd,
  SupersededReason,
  Updates,
  type LeaderboardCanvasEvent,
  type LeaderboardSubmitOptions,
  type PaymentOrder,
  type PrivacyApi,
  type PrivacyError,
  type RewardedAdOutcome,
  type ShareContent,
} from "../contracts";
import type {
  LeaderboardShowOptions,
  LeaderboardStyle,
  OpenDataMessage,
} from "../openData/messages";
import { createAds } from "./ads";
import { createCrashReporter } from "./crash";
import { createEntry } from "./entry";
import {
  callHost,
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  withTimeout,
  type HostServicesApi,
} from "./host";
import { createPrivacy, isRefusal } from "./privacy";
import { createProfile } from "./profile";
import { createUpdates } from "./updates";

export interface MiniGameServicesConfig {
  /** Ad unit ids by the placement names the game uses, e.g. `{ revive: "..." }`. */
  readonly rewardedAds?: Readonly<Record<string, string>>;
  readonly interstitialAds?: Readonly<Record<string, string>>;
  /** Timeout for non-interactive host SDK calls (default `"15 seconds"`). */
  readonly timeout?: Duration.Input;
  /** Optional timeout for player-interactive flows (ads, payment, share, privacy prompt). */
  readonly interactiveTimeout?: Duration.Input;
}

/** Set by the build: whether `takten.json` names an open data context. Missing without the build, as in tests. */
declare const ENGINE_OPEN_DATA_CONTEXT: boolean | undefined;

const hasOpenDataContext = (): boolean =>
  typeof ENGINE_OPEN_DATA_CONTEXT !== "undefined" && ENGINE_OPEN_DATA_CONTEXT;

const CAPABILITIES: Capabilities = {
  deterministic: false,
  rollback: false,
  presentationOnly: true,
};

export interface ServiceLifetime {
  readonly onDispose: (cleanup: () => void) => void;
  readonly runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, never>;
  /** Forks an effect owned by this service's Scope while inheriting the calling fiber's context (e.g. `TestClock`). */
  readonly forkScoped: (effect: Effect.Effect<void>) => Effect.Effect<Fiber.Fiber<void, never>>;
  readonly privacy: PrivacyApi | undefined;
}

export type Provide<THost> = <Id, Api>(
  contract: Context.Key<Id, Api>,
  /** Gives undefined when this client lacks a call: the contract is then not provided. */
  factory: (api: THost, lifetime: ServiceLifetime) => Api | undefined,
) => void;

/** `host` is called when the app is built: `configure` also runs in builds, where there is no host. */
export function provideFor<THost>(
  b: AppBuilder<any, any>,
  backend: string,
  host: () => THost,
): Provide<THost> {
  return (contract, factory) =>
    b.provide(contract, {
      backend,
      capabilities: CAPABILITIES,
      layer: Layer.unwrap(
        Effect.gen(function* () {
          const cleanups: (() => void)[] = [];
          const api = yield* Effect.try({
            try: () => host(),
            catch: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
          });
          const privacy = Option.getOrUndefined(yield* Effect.serviceOption(Privacy));
          let fibers: FiberSet.FiberSet<void, never> | undefined;
          let forkImpl: ((effect: Effect.Effect<void>) => Fiber.Fiber<void, never>) | undefined;
          const value = factory(api, {
            onDispose: (cleanup) => cleanups.push(cleanup),
            runFork: (effect) => forkImpl!(effect),
            forkScoped: (effect) => FiberSet.run(fibers!, effect),
            privacy,
          });
          if (value === undefined) return Layer.empty;
          return Layer.effect(
            contract,
            Effect.gen(function* () {
              fibers = yield* FiberSet.make<void, never>();
              forkImpl = yield* FiberSet.runtime(fibers)<never>();
              if (cleanups.length > 0) {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    for (let i = cleanups.length - 1; i >= 0; i--) cleanups[i]!();
                  }),
                );
              }
              return value;
            }),
          );
        }),
      ),
    });
}

export const wrongTarget = (target: "wechat" | "douyin"): Error =>
  new Error(`[platform-services] ${target}Services() works only on the target "${target}"`);

function checkUnits(
  name: string,
  units: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> | undefined {
  for (const [placement, unit] of Object.entries(units)) {
    if (!unit) throw new Error(`[platform-services] ${name}.${placement} has no ad unit id`);
  }
  return Object.keys(units).length > 0 ? units : undefined;
}

export function mapPrivacyToLeaderboardError(error: PrivacyError): LeaderboardError {
  if (error.reason._tag === "Unavailable") {
    return new LeaderboardError({
      reason: new HostFailureReason({
        ...(error.reason.hostCode !== undefined && { hostCode: error.reason.hostCode }),
        hostMessage: "privacy unavailable",
      }),
    });
  }
  return new LeaderboardError({ reason: error.reason });
}

/** The services whose API is the same on both hosts. `scoreField` is the key the host reads scores from. */
export function provideCommon(
  provide: Provide<HostServicesApi>,
  config: MiniGameServicesConfig,
  scoreField: "wxgame" | "ttgame",
): void {
  const timeout = config.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = config.interactiveTimeout;
  const timeouts = { timeout, ...(interactiveTimeout !== undefined && { interactiveTimeout }) };

  const rewarded = checkUnits("rewardedAds", config.rewardedAds);
  if (rewarded) {
    provide(RewardedAd, (api, { onDispose, forkScoped }) => {
      if (!api.createRewardedVideoAd) return undefined;
      const ads = createAds(
        "rewarded",
        rewarded,
        (adUnitId) => api.createRewardedVideoAd!({ adUnitId, disableFallbackSharePage: true }),
        timeouts,
        forkScoped,
      );
      onDispose(() => ads.dispose());
      return {
        preload: ads.preload,
        state: ads.state,
        onState: ads.onState,
        show: Effect.fn("RewardedAd.show")(function* (
          placement: string,
        ): Effect.fn.Return<RewardedAdOutcome, import("../contracts").AdError> {
          const info = yield* ads.show(placement);
          return info?.isEnded === true ? "completed" : "closed-early";
        }),
      };
    });
  }

  const interstitial = checkUnits("interstitialAds", config.interstitialAds);
  if (interstitial) {
    provide(InterstitialAd, (api, { onDispose, forkScoped }) => {
      if (!api.createInterstitialAd) return undefined;
      const ads = createAds(
        "interstitial",
        interstitial,
        (adUnitId) => api.createInterstitialAd!({ adUnitId }),
        timeouts,
        forkScoped,
      );
      onDispose(() => ads.dispose());
      return {
        preload: ads.preload,
        show: Effect.fn("InterstitialAd.show")(function* (placement: string) {
          yield* ads.show(placement);
        }),
      };
    });
  }

  provide(Privacy, (api) => createPrivacy(api, timeouts));
  provide(Entry, (api, { onDispose }) => api.getLaunchOptionsSync && createEntry(onDispose, api));
  provide(
    Profile,
    (api, { onDispose, runFork }) =>
      api.getUserInfo && createProfile(onDispose, runFork, api, timeouts),
  );
  provide(
    Updates,
    (api, { onDispose }) =>
      api.getUpdateManager && createUpdates(onDispose, api.getUpdateManager()),
  );

  if (hasOpenDataContext()) {
    provide(Leaderboard, (api, { onDispose, privacy }) => {
      if (!api.setUserCloudStorage || !api.getOpenDataContext) return undefined;
      const post = (message: OpenDataMessage) => api.getOpenDataContext!().postMessage(message);
      const canvasListeners = new Set<(event: LeaderboardCanvasEvent) => void>();
      const notifyCanvas = (event: LeaderboardCanvasEvent) => {
        for (const listener of Array.from(canvasListeners)) listener(event);
      };
      onDispose(() => canvasListeners.clear());

      // Writing scores and reading those of friends both need consent.
      const ensureConsent: Effect.Effect<void, LeaderboardError> = privacy
        ? privacy
            .ensure("friends")
            .pipe(Effect.asVoid, Effect.mapError(mapPrivacyToLeaderboardError))
        : Effect.void;
      let view = 0;

      const submit = Effect.fn("Leaderboard.submit")(function* (
        board: string,
        score: number,
        options?: LeaderboardSubmitOptions,
      ): Effect.fn.Return<void, LeaderboardError> {
        // Validate caller inputs with a 10-digit timestamp before asking for privacy consent so bugs fail immediately.
        formatScoreEntry(board, scoreField, score, PREFLIGHT_SCORE_NOW_MS, options);
        yield* ensureConsent;
        const value = formatScoreEntry(
          board,
          scoreField,
          score,
          yield* Clock.currentTimeMillis,
          options,
        );
        yield* withTimeout(
          callHost((callbacks) =>
            api.setUserCloudStorage!({ KVDataList: [{ key: board, value }], ...callbacks }),
          ).pipe(
            Effect.asVoid,
            Effect.mapError(
              (error) =>
                new LeaderboardError({
                  reason: isRefusal(error) ? new PrivacyDeniedReason({}) : hostFailure(error),
                }),
            ),
          ),
          timeout,
          (timedOut) => new LeaderboardError({ reason: timedOut }),
        );
      });

      const show = Effect.fn("Leaderboard.show")(function* (
        board: string,
        { width, height }: { readonly width: number; readonly height: number },
        style: LeaderboardStyle = {},
        options: LeaderboardShowOptions = {},
      ): Effect.fn.Return<HTMLCanvasElement, LeaderboardError> {
        if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
          throw new Error(
            `[platform-services] leaderboard "${board}" size ${width}x${height} must be positive`,
          );
        }
        const periodId = normalizePeriodId(board, options.periodId);
        const dpr =
          options.dpr !== undefined && Number.isFinite(options.dpr)
            ? Math.min(2, Math.max(1, options.dpr))
            : 1;
        const mine = ++view;
        yield* ensureConsent;
        if (mine !== view) {
          return yield* new LeaderboardError({ reason: new SupersededReason({}) });
        }
        const { canvas } = api.getOpenDataContext!();
        // Only the game may size the shared canvas.
        canvas.width = Math.round(width * dpr);
        canvas.height = Math.round(height * dpr);
        post({
          type: "leaderboard.show",
          board,
          width,
          height,
          style,
          ...(options.scope !== undefined && { scope: options.scope }),
          ...(options.shareTicket !== undefined && { shareTicket: options.shareTicket }),
          ...(periodId !== undefined && { periodId }),
          ...(options.dpr !== undefined && { dpr }),
        });
        notifyCanvas({ type: "show", board, width, height, dpr });
        return canvas;
      });

      return {
        submit,
        show,
        scroll(by) {
          post({ type: "leaderboard.scroll", by });
          notifyCanvas({ type: "scroll", by });
        },
        hide() {
          view++;
          post({ type: "leaderboard.hide" });
          notifyCanvas({ type: "hide" });
        },
        onCanvasEvent(listener) {
          const own = (event: LeaderboardCanvasEvent) => listener(event);
          canvasListeners.add(own);
          return () => void canvasListeners.delete(own);
        },
      };
    });
  }

  provide(CrashReporter, (api, { onDispose }) => {
    if (!api.getRealtimeLogManager) return undefined;
    const { dispose, ...reporter } = createCrashReporter(api, api.getRealtimeLogManager());
    onDispose(dispose);
    return reporter;
  });
}

export const encodeQuery = (query: ShareContent["query"] = {}): string =>
  Object.entries(query)
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`)
    .join("&");

export function checkOrder({ orderId, quantity }: PaymentOrder): void {
  if (!orderId) throw new Error("[platform-services] a payment needs the orderId from your server");
  if (!Number.isInteger(quantity) || quantity < 1) {
    throw new Error(`[platform-services] payment ${orderId}: quantity is ${quantity}`);
  }
}

const MAX_KV_BYTES = 1024;
/** 10-digit Unix timestamp (in ms) used for preflight KV byte-length checks before privacy consent. */
export const PREFLIGHT_SCORE_NOW_MS = 9_999_999_999_000;

export function normalizePeriodId(board: string, periodId: string | undefined): string | undefined {
  if (periodId === undefined) return undefined;
  const trimmed = periodId.trim();
  if (!trimmed) {
    throw new Error(`[platform-services] periodId for "${board}" is empty`);
  }
  return trimmed;
}

function utf8ByteLength(text: string): number {
  let bytes = 0;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && i + 1 < text.length) {
      bytes += 4;
      i++;
    } else bytes += 3;
  }
  return bytes;
}

/** Validates and encodes a leaderboard KV entry for WeChat / Douyin cloud storage (<= 1024 UTF-8 bytes). */
export function formatScoreEntry(
  board: string,
  scoreField: "wxgame" | "ttgame",
  score: number,
  nowMs: number,
  options?: LeaderboardSubmitOptions,
): string {
  if (!Number.isFinite(score)) {
    throw new Error(`[platform-services] score for "${board}" is ${score}`);
  }
  const payload: Record<string, unknown> = {
    [scoreField]: { score, update_time: Math.floor(nowMs / 1000) },
  };
  const period = normalizePeriodId(board, options?.periodId);
  if (period !== undefined) payload.p = period;
  if (options?.meta !== undefined) {
    const entries = Object.entries(options.meta);
    if (entries.length > 0) {
      for (const [key, val] of entries) {
        if (typeof val === "number" && !Number.isFinite(val)) {
          throw new Error(`[platform-services] meta.${key} for "${board}" is not finite`);
        }
      }
      payload.m = options.meta;
    }
  }
  if (options?.tieBreak !== undefined && options.tieBreak.length > 0) {
    for (const val of options.tieBreak) {
      if (!Number.isFinite(val)) {
        throw new Error(`[platform-services] tieBreak for "${board}" contains non-finite value`);
      }
    }
    payload.tb = options.tieBreak;
  }
  const encoded = JSON.stringify(payload);
  const bytes = utf8ByteLength(encoded);
  if (bytes > MAX_KV_BYTES) {
    throw new Error(
      `[platform-services] leaderboard "${board}" payload is ${bytes} bytes (max ${MAX_KV_BYTES})`,
    );
  }
  return encoded;
}
