import { Duration, Effect, Option } from "effect";

import { HostFailureReason, TimedOutReason, UnavailableReason } from "../contracts";
import type { HostPrivacyApi } from "./privacy";
import type { HostProfileApi } from "./profile";
import type { HostUpdateManager } from "./updates";

/** Default timeout for non-interactive host SDK calls. */
export const DEFAULT_HOST_TIMEOUT: Duration.Input = "15 seconds";

/** WeChat sends `errCode` or `errno`, Douyin `errNo` or `errCode`, depending on the call. */
export interface HostError {
  readonly errMsg?: string;
  readonly errCode?: number;
  readonly errNo?: number;
  readonly errno?: number;
}

export interface HostCallbacks<T = unknown> {
  readonly success: (result: T) => void;
  readonly fail: (error: HostError) => void;
}

/** WeChat has no ad and would show a page that offers to share the game. */
export interface HostAdLoad {
  readonly useFallbackSharePage?: boolean;
}

export interface HostAd<TClose> {
  load(): Promise<unknown>;
  show(): Promise<unknown>;
  onLoad?(listener: (info: HostAdLoad | undefined) => void): void;
  onClose(listener: (result: TClose) => void): void;
  offClose(listener: (result: TClose) => void): void;
  onError(listener: (error: HostError) => void): void;
  offError(listener: (error: HostError) => void): void;
  destroy(): unknown;
}

export type RewardedClose = { readonly isEnded?: boolean } | undefined;

export interface HostEntry {
  readonly query?: Readonly<Record<string, string>>;
  /** A number on WeChat, a string on Douyin. */
  readonly scene?: number | string;
  /** WeChat group share ticket when entered from a group card. */
  readonly shareTicket?: string;
  readonly launch_from?: string;
  readonly location?: string;
}

export interface HostUncaught {
  readonly message?: string;
  readonly stack?: string;
}

/** What both hosts have under the same name. Optional members are missing in some clients or versions. */
export interface HostServicesApi extends HostPrivacyApi, HostProfileApi {
  getLaunchOptionsSync?(): HostEntry;
  onShow?(listener: (entry: HostEntry | undefined) => void): void;
  offShow?(listener: (entry: HostEntry | undefined) => void): void;
  onHide?(listener: () => void): void;
  offHide?(listener: () => void): void;
  createRewardedVideoAd?(options: {
    readonly adUnitId: string;
    /** WeChat, base library 3.7.1. Otherwise it offers a page to share instead when it has no ad. */
    readonly disableFallbackSharePage: true;
  }): HostAd<RewardedClose>;
  createInterstitialAd?(options: { readonly adUnitId: string }): HostAd<unknown>;
  setUserCloudStorage?(
    options: HostCallbacks & {
      readonly KVDataList: readonly { readonly key: string; readonly value: string }[];
    },
  ): void;
  getOpenDataContext?(): { readonly canvas: HTMLCanvasElement; postMessage(message: object): void };
  getUpdateManager?(): HostUpdateManager;
  vibrateLong?(options: HostCallbacks): void;
  onError?(listener: (error: HostUncaught) => void): void;
  offError?(listener: (error: HostUncaught) => void): void;
  onUnhandledRejection?(listener: (event: { readonly reason: unknown }) => void): void;
  offUnhandledRejection?(listener: (event: { readonly reason: unknown }) => void): void;
  getRealtimeLogManager?(): { error(...args: string[]): void };
}

/**
 * Wraps a mini-game `{ success, fail }` callback call as an interruptible Effect.
 * The first callback counts (hosts have been seen calling both); interruption ignores any late callback.
 */
export function callHost<T>(
  run: (callbacks: HostCallbacks<T>) => void,
): Effect.Effect<T, HostError> {
  return Effect.callback<T, HostError>((resume) => {
    let settled = false;
    const done = (effect: Effect.Effect<T, HostError>) => {
      if (settled) return;
      settled = true;
      resume(effect);
    };
    try {
      run({
        success: (value) => done(Effect.succeed(value)),
        fail: (error) => done(Effect.fail(error)),
      });
    } catch (cause) {
      done(
        Effect.fail({
          errMsg: cause instanceof Error ? cause.message : String(cause),
        }),
      );
    }
    return Effect.sync(() => {
      settled = true;
    });
  });
}

/** Applies a timeout to an Effect, mapping expiration to a typed domain error carrying `TimedOutReason`. */
export function withTimeout<A, E, R>(
  effect: Effect.Effect<A, E, R>,
  timeout: Duration.Input | undefined,
  onTimeout: (reason: TimedOutReason) => E,
): Effect.Effect<A, E, R> {
  if (timeout === undefined) return effect;
  const timeoutMs = Duration.toMillis(timeout);
  return effect.pipe(
    Effect.timeoutOption(timeout),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(onTimeout(new TimedOutReason({ timeoutMs }))),
        onSome: Effect.succeed,
      }),
    ),
  );
}

export const codeOf = (error: HostError): number | undefined =>
  error.errNo ?? error.errno ?? error.errCode;

export function hostFailure(error: HostError): HostFailureReason {
  const hostCode = codeOf(error);
  return new HostFailureReason({
    ...(hostCode !== undefined && { hostCode }),
    hostMessage: error.errMsg ?? "",
  });
}

export function unavailableReason(error?: HostError): UnavailableReason {
  const hostCode = error ? codeOf(error) : undefined;
  return new UnavailableReason({
    ...(hostCode !== undefined && { hostCode }),
  });
}

export const isCancel = (error: HostError): boolean => /cancel/i.test(error.errMsg ?? "");

const multiplexed = new WeakMap<object, HostServicesApi>();

/**
 * Multiplexes `onShow`/`onHide` per host object so multiple services (`Entry`, recorder, arena)
 * share a single native registration and cleanly detach when the last subscriber disposes.
 */
export function multiplexHostLifecycle<THost extends HostServicesApi>(raw: THost): THost {
  const existing = multiplexed.get(raw);
  if (existing) return existing as THost;

  const showListeners = new Set<(entry: HostEntry | undefined) => void>();
  const hideListeners = new Set<() => void>();
  let showAttached = false;
  let hideAttached = false;
  const dispatchShow = (entry: HostEntry | undefined) => {
    for (const listener of Array.from(showListeners)) listener(entry);
  };
  const dispatchHide = () => {
    for (const listener of Array.from(hideListeners)) listener();
  };

  // Use a fresh empty object as Proxy target so frozen or non-configurable properties on `wx`
  // never violate ECMA-262 Proxy [[Get]] invariants.
  const proxy = new Proxy({} as THost, {
    has(_, prop) {
      if (prop === "offShow" && typeof raw.onShow === "function") return true;
      if (prop === "offHide" && typeof raw.onHide === "function") return true;
      return prop in raw;
    },
    get(_, prop) {
      if (prop === "onShow" && typeof raw.onShow === "function") {
        return (listener: (entry: HostEntry | undefined) => void) => {
          if (!showAttached) {
            raw.onShow!(dispatchShow);
            showAttached = true;
          }
          showListeners.add(listener);
        };
      }
      if (prop === "offShow" && typeof raw.onShow === "function") {
        return (listener: (entry: HostEntry | undefined) => void) => {
          if (!showListeners.delete(listener)) return;
          if (showListeners.size === 0 && showAttached && typeof raw.offShow === "function") {
            showAttached = false;
            raw.offShow(dispatchShow);
          }
        };
      }
      if (prop === "onHide" && typeof raw.onHide === "function") {
        return (listener: () => void) => {
          if (!hideAttached) {
            raw.onHide!(dispatchHide);
            hideAttached = true;
          }
          hideListeners.add(listener);
        };
      }
      if (prop === "offHide" && typeof raw.onHide === "function") {
        return (listener: () => void) => {
          if (!hideListeners.delete(listener)) return;
          if (hideListeners.size === 0 && hideAttached && typeof raw.offHide === "function") {
            hideAttached = false;
            raw.offHide(dispatchHide);
          }
        };
      }
      const value = Reflect.get(raw, prop, raw);
      return typeof value === "function" ? value.bind(raw) : value;
    },
  });
  multiplexed.set(raw, proxy);
  return proxy;
}
