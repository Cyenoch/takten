import { Deferred, type Duration, Effect, Exit } from "effect";

import {
  PrivacyDeniedReason,
  PrivacyError,
  UnavailableReason,
  type PrivacyApi,
  type PrivacyGranted,
  type PrivacyRequest,
  type PrivacyStatus,
} from "../contracts";
import {
  callHost,
  codeOf,
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  withTimeout,
  type HostCallbacks,
  type HostError,
} from "./host";

type Decision = "exposureAuthorization" | "agree" | "disagree";

/** WeChat from base library 2.32.3. Whether Douyin has anything like it is not verified. */
export interface HostPrivacyApi {
  requirePrivacyAuthorize?(options: HostCallbacks): void;
  getPrivacySetting?(options: HostCallbacks<{ readonly needAuthorization: boolean }>): void;
  openPrivacyContract?(options: HostCallbacks): void;
  /** Only the last listener counts, and there is no way to remove it. */
  onNeedPrivacyAuthorization?(
    listener: (
      resolve: (answer: { readonly event: Decision }) => void,
      /** The call that needs consent, e.g. "UserInfoButton.onTap". */
      info?: { readonly referrer?: string },
    ) => void,
  ): void;
}

export interface PrivacySnapshot {
  readonly decided: "granted" | "denied" | undefined;
}

export interface PrivacyTimeouts {
  readonly timeout?: Duration.Input;
  readonly interactiveTimeout?: Duration.Input;
  /** @internal */
  readonly onStateHook?: (hook: {
    capture(): PrivacySnapshot;
    restore(snapshot: PrivacySnapshot): void;
  }) => void;
}

const PRIVACY_NOT_AUTHORIZED = 104;

/** The same code also means that the game answered without a click of the player, which is no refusal. */
export const isRefusal = (error: HostError): boolean =>
  codeOf(error) === PRIVACY_NOT_AUTHORIZED && !/click action/i.test(error.errMsg ?? "");

/** Undefined where the host does not ask for consent: nothing is restricted there. */
export function createPrivacy(
  api: HostPrivacyApi,
  timeouts: PrivacyTimeouts = {},
): PrivacyApi | undefined {
  if (!api.requirePrivacyAuthorize) return undefined;
  const timeout = timeouts.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = timeouts.interactiveTimeout;
  type HostResolve = (answer: { readonly event: Decision }) => void;

  interface PendingResolver {
    readonly resolve: HostResolve;
    readonly ensureToken: number | undefined;
  }

  let decided: "granted" | "denied" | undefined;
  let ensureGen = 0;
  let promptGen = 0;
  let inRequireCall = false;
  let activeEnsure:
    | {
        readonly deferred: Deferred.Deferred<PrivacyGranted, PrivacyError>;
        readonly abort: Deferred.Deferred<never, PrivacyError>;
        readonly token: number;
        readonly reason: string;
        phase: "checking" | "authorizing";
      }
    | undefined;
  let activePrompt:
    | {
        readonly promptToken: number;
        readonly ensureToken: number | undefined;
      }
    | undefined;
  const pendingResolvers: PendingResolver[] = [];
  let prompt: ((request: PrivacyRequest) => void) | undefined;

  const needsConsent: Effect.Effect<boolean, PrivacyError> = Effect.suspend(() => {
    if (!api.getPrivacySetting) return Effect.succeed(true);
    return withTimeout(
      callHost<{ readonly needAuthorization: boolean }>((callbacks) =>
        api.getPrivacySetting!(callbacks),
      ).pipe(
        Effect.map((value) => value.needAuthorization),
        Effect.mapError((error) => new PrivacyError({ reason: hostFailure(error) })),
      ),
      timeout,
      (timedOut) => new PrivacyError({ reason: timedOut }),
    );
  });

  const ask = (
    ensureToken: number,
    abort: Deferred.Deferred<never, PrivacyError>,
  ): Effect.Effect<PrivacyGranted, PrivacyError> =>
    Effect.gen(function* () {
      const needed = yield* needsConsent;
      if (!needed) return decided === "granted" ? "granted" : "unneeded";
      if (activeEnsure?.token === ensureToken) activeEnsure.phase = "authorizing";
      return yield* withTimeout(
        Effect.raceFirst(
          callHost((callbacks) => {
            inRequireCall = true;
            try {
              api.requirePrivacyAuthorize!(callbacks);
            } finally {
              inRequireCall = false;
            }
          }).pipe(
            Effect.map(() => {
              if (activeEnsure?.token === ensureToken) decided = "granted";
              return "granted" as const;
            }),
            Effect.catch((error) => {
              if (isRefusal(error)) {
                if (activeEnsure?.token === ensureToken) decided = "denied";
                return Effect.fail(new PrivacyError({ reason: new PrivacyDeniedReason({}) }));
              }
              return Effect.fail(new PrivacyError({ reason: hostFailure(error) }));
            }),
          ),
          Deferred.await(abort),
        ),
        interactiveTimeout,
        (timedOut) => new PrivacyError({ reason: timedOut }),
      );
    });

  const status = Effect.fn("Privacy.status")(function* (): Effect.fn.Return<
    PrivacyStatus,
    PrivacyError
  > {
    if (decided) return decided;
    const needed = yield* needsConsent;
    return needed ? "undecided" : "unneeded";
  });

  const ensure = Effect.fn("Privacy.ensure")(function* (
    why: string,
    options?: { readonly again?: boolean },
  ): Effect.fn.Return<PrivacyGranted, PrivacyError> {
    if (activeEnsure) return yield* Deferred.await(activeEnsure.deferred);
    if (decided === "denied" && !(options?.again ?? false)) {
      return yield* new PrivacyError({ reason: new PrivacyDeniedReason({}) });
    }
    const deferred = yield* Deferred.make<PrivacyGranted, PrivacyError>();
    const abort = yield* Deferred.make<never, PrivacyError>();
    const ensureToken = ++ensureGen;
    activeEnsure = {
      deferred,
      abort,
      token: ensureToken,
      reason: why,
      phase: "checking",
    };
    return yield* ask(ensureToken, abort).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          if (activeEnsure?.token === ensureToken) {
            activeEnsure = undefined;
            for (let i = pendingResolvers.length - 1; i >= 0; i--) {
              if (pendingResolvers[i]!.ensureToken === ensureToken) pendingResolvers.splice(i, 1);
            }
            if (activePrompt?.ensureToken === ensureToken) {
              activePrompt =
                pendingResolvers.length > 0
                  ? { promptToken: activePrompt.promptToken, ensureToken: undefined }
                  : undefined;
            }
          }
          yield* Deferred.done(deferred, exit);
        }),
      ),
    );
  });

  const openPolicy = Effect.fn("Privacy.openPolicy")(function* (): Effect.fn.Return<
    void,
    PrivacyError
  > {
    if (!api.openPrivacyContract) {
      return yield* new PrivacyError({ reason: new UnavailableReason({}) });
    }
    yield* withTimeout(
      callHost((callbacks) => api.openPrivacyContract!(callbacks)).pipe(
        Effect.asVoid,
        Effect.mapError((error) => new PrivacyError({ reason: hostFailure(error) })),
      ),
      timeout,
      (timedOut) => new PrivacyError({ reason: timedOut }),
    );
  });

  const result: PrivacyApi = {
    status,
    ensure,
    setPrompt(show) {
      const first = !prompt;
      prompt = show;
      if (!first) return;
      api.onNeedPrivacyAuthorization?.((resolve, info) => {
        const isExplicitEnsure = Boolean(
          info?.referrer && /requirePrivacyAuthorize/i.test(info.referrer),
        );
        const isExplicitOther = Boolean(info?.referrer && !isExplicitEnsure);
        const authorizingEnsure = activeEnsure?.phase === "authorizing" ? activeEnsure : undefined;
        // Only callbacks confirmed to originate from this `ensure()` (explicitly labelled with
        // `requirePrivacyAuthorize`, or synchronous inside `requirePrivacyAuthorize` when no other
        // referrer is provided) are pruned when `ensure()` is cancelled.
        const confirmedEnsure =
          authorizingEnsure && (isExplicitEnsure || (!isExplicitOther && inRequireCall))
            ? authorizingEnsure
            : undefined;
        // Consume `inRequireCall` before invoking the user's `prompt` callback so synchronous
        // re-entrant native triggers from inside `prompt` cannot inherit `ensure()` attribution.
        if (confirmedEnsure) inRequireCall = false;
        const maybeForEnsure =
          authorizingEnsure && !isExplicitOther ? authorizingEnsure : undefined;
        // A call the game made without `ensure`, after the player has refused.
        if (decided === "denied" && !maybeForEnsure) return resolve({ event: "disagree" });
        const ensureToken = confirmedEnsure?.token;
        pendingResolvers.push({ resolve, ensureToken });
        const promptToken = ++promptGen;
        activePrompt = { promptToken, ensureToken };
        let answered = false;
        prompt!({
          reason:
            maybeForEnsure?.reason ??
            (/UserInfo/i.test(info?.referrer ?? "") ? "profile" : undefined),
          answer(agreed) {
            if (answered || activePrompt?.promptToken !== promptToken) return;
            answered = true;
            activePrompt = undefined;
            if (!agreed) decided = "denied";
            const event: Decision = agreed ? "agree" : "disagree";
            const toNotify = pendingResolvers.splice(0);
            for (const item of toNotify) item.resolve({ event });
          },
        });
        resolve({ event: "exposureAuthorization" });
      });
    },
    openPolicy,
  };
  timeouts.onStateHook?.({
    capture: () => ({ decided }),
    restore(snapshot) {
      const prevEnsure = activeEnsure;
      decided = snapshot.decided;
      ensureGen += 1;
      promptGen += 1;
      activeEnsure = undefined;
      activePrompt = undefined;
      pendingResolvers.length = 0;
      if (prevEnsure) {
        Deferred.doneUnsafe(
          prevEnsure.abort,
          Exit.fail(new PrivacyError({ reason: new UnavailableReason({}) })),
        );
      }
    },
  });
  return result;
}
