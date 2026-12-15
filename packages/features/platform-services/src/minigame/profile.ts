import { type Duration, Effect, type Fiber, Result } from "effect";

import {
  HostFailureReason,
  PrivacyDeniedReason,
  ProfileError,
  type PlayerProfile,
  type ProfileApi,
  type ProfileResult,
} from "../contracts";
import {
  callHost,
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  withTimeout,
  type HostCallbacks,
  type HostError,
} from "./host";
import { isRefusal } from "./privacy";

interface HostUserInfo {
  readonly userInfo?: { readonly nickName?: string; readonly avatarUrl?: string };
}

interface HostUserInfoButton {
  onTap(listener: (result: HostUserInfo & HostError) => void): void;
  destroy(): void;
}

export interface HostProfileApi {
  getSetting?(
    options: HostCallbacks<{ readonly authSetting: Readonly<Record<string, boolean | undefined>> }>,
  ): void;
  /** Douyin asks the player. WeChat only answers if the player has agreed through its own button. */
  getUserInfo?(options: HostCallbacks<HostUserInfo> & { readonly withCredentials: false }): void;
  /** WeChat only. */
  createUserInfoButton?(options: {
    readonly type: "text";
    readonly text: string;
    readonly withCredentials: false;
    readonly style: {
      readonly left: number;
      readonly top: number;
      readonly width: number;
      readonly height: number;
      readonly backgroundColor: string;
    };
  }): HostUserInfoButton;
}

export interface ProfileTimeouts {
  readonly timeout?: Duration.Input;
  readonly interactiveTimeout?: Duration.Input;
}

const isDenied = (error: HostError): boolean =>
  isRefusal(error) || /auth den|deny|denied|cancel/i.test(error.errMsg ?? "");

const profileOf = ({ userInfo }: HostUserInfo, errMsg: string): ProfileResult =>
  userInfo?.nickName !== undefined
    ? Result.succeed({ name: userInfo.nickName, avatarUrl: userInfo.avatarUrl ?? "" })
    : Result.fail(new ProfileError({ reason: new HostFailureReason({ hostMessage: errMsg }) }));

const refused = (error: HostError): ProfileError =>
  new ProfileError({
    reason: isDenied(error) ? new PrivacyDeniedReason({}) : hostFailure(error),
  });

type PressButtonState =
  | { readonly _tag: "idle" }
  | {
      readonly _tag: "running";
      readonly token: number;
      fiber: Fiber.Fiber<void, never> | undefined;
    }
  | { readonly _tag: "removed" };

/**
 * Serializes button presses to a single in-flight request, cancels it on `remove()`, and drops late callbacks.
 */
export function createPressButton(
  runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, never>,
  request: () => Effect.Effect<PlayerProfile, ProfileError>,
  done: (result: ProfileResult) => void,
  onRemoved?: () => void,
): { press(): void; remove(): void; cancelInFlight(): void } {
  let state: PressButtonState = { _tag: "idle" };
  let token = 0;
  const currentState = (): PressButtonState => state;
  const cancelInFlight = () => {
    if (state._tag !== "running") return;
    const previous = state;
    token++;
    state = { _tag: "idle" };
    previous.fiber?.interruptUnsafe();
  };
  const remove = () => {
    if (state._tag === "removed") return;
    const previous = state;
    state = { _tag: "removed" };
    onRemoved?.();
    if (previous._tag === "running") previous.fiber?.interruptUnsafe();
  };
  return {
    press() {
      if (state._tag !== "idle") return;
      const myToken = ++token;
      const running: Extract<PressButtonState, { readonly _tag: "running" }> = {
        _tag: "running",
        token: myToken,
        fiber: undefined,
      };
      state = running;
      const fiber = runFork(
        request().pipe(
          Effect.result,
          Effect.tap((result) =>
            Effect.sync(() => {
              if (state._tag !== "running" || state.token !== myToken) return;
              state = { _tag: "idle" };
              done(result);
            }),
          ),
          Effect.onExit(() =>
            Effect.sync(() => {
              if (state._tag === "running" && state.token === myToken) {
                state = { _tag: "idle" };
              }
            }),
          ),
          Effect.asVoid,
        ),
      );
      const after = currentState();
      if (after._tag === "running" && after.token === myToken) {
        running.fiber = fiber;
      } else if (after._tag === "removed") {
        fiber.interruptUnsafe();
      }
    },
    remove,
    cancelInFlight,
  };
}

export function createProfile(
  onDispose: (cleanup: () => void) => void,
  runFork: (effect: Effect.Effect<void>) => Fiber.Fiber<void, never>,
  api: HostProfileApi,
  timeouts: ProfileTimeouts = {},
): ProfileApi {
  const timeout = timeouts.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = timeouts.interactiveTimeout;
  const removals = new Set<() => void>();
  onDispose(() => {
    for (const remove of removals) remove();
    removals.clear();
  });

  const requestUserInfo = (
    callTimeout: Duration.Input | undefined,
  ): Effect.Effect<PlayerProfile, ProfileError> =>
    withTimeout(
      callHost<HostUserInfo>((callbacks) =>
        api.getUserInfo!({ withCredentials: false, ...callbacks }),
      ).pipe(
        Effect.mapError(refused),
        Effect.flatMap((value) => {
          const parsed = profileOf(value, "getUserInfo gave no name");
          return Result.isSuccess(parsed)
            ? Effect.succeed(parsed.success)
            : Effect.fail(parsed.failure);
        }),
      ),
      callTimeout,
      (timedOut) => new ProfileError({ reason: timedOut }),
    );

  const known = Effect.fn("Profile.known")(function* (): Effect.fn.Return<
    PlayerProfile | undefined,
    ProfileError
  > {
    if (!api.getSetting) return undefined;
    const setting = yield* withTimeout(
      callHost<{
        readonly authSetting: Readonly<Record<string, boolean | undefined>>;
      }>((callbacks) => api.getSetting!(callbacks)).pipe(
        Effect.mapError((error) => new ProfileError({ reason: hostFailure(error) })),
      ),
      timeout,
      (timedOut) => new ProfileError({ reason: timedOut }),
    );
    if (setting.authSetting["scope.userInfo"] !== true) return undefined;
    return yield* requestUserInfo(timeout).pipe(
      Effect.catchReason("ProfileError", "PrivacyDenied", () => Effect.succeed(undefined)),
    );
  });

  return {
    known,
    button({ x, y, width, height }, done) {
      if (!api.createUserInfoButton) {
        const handle = createPressButton(
          runFork,
          () => requestUserInfo(interactiveTimeout),
          done,
          () => void removals.delete(handle.remove),
        );
        removals.add(handle.remove);
        return handle;
      }
      const button = api.createUserInfoButton({
        type: "text",
        text: "",
        withCredentials: false,
        style: { left: x, top: y, width, height, backgroundColor: "rgba(0, 0, 0, 0)" },
      });
      let removed = false;
      const remove = () => {
        if (removed) return;
        removed = true;
        removals.delete(remove);
        button.destroy();
      };
      removals.add(remove);
      button.onTap((result) => {
        if (removed) return;
        done(
          result.userInfo
            ? profileOf(result, "the button gave no name")
            : Result.fail(refused(result)),
        );
      });
      return {
        // The host's button lies on top and takes the touch.
        press() {},
        remove,
      };
    },
  };
}
