import { type Duration, Effect } from "effect";

import {
  CancelledReason,
  HostFailureReason,
  UnavailableReason,
  WechatPosterTopicError,
  type WechatPosterTopicApi,
  type WechatPosterTopicOutcome,
  type WechatPosterTopicRequest,
} from "../contracts";
import { callHost, hostFailure, isCancel, withTimeout, type HostCallbacks } from "../minigame/host";
import { encodeQuery } from "../minigame/services";

export interface WxOpenPhotoTopicViewOptions extends HostCallbacks {
  readonly queryString?: string;
  readonly extraData?: Readonly<Record<string, unknown>>;
}

export interface WechatPosterTopicHost {
  openPhotoTopicView?(options: WxOpenPhotoTopicViewOptions): void;
  shareAppMessage?(card: {
    readonly title?: string;
    readonly imageUrl?: string;
    readonly query: string;
  }): void;
}

export function createWechatPosterTopic(
  api: WechatPosterTopicHost,
  onDispose: (cleanup: () => void) => void,
  interactiveTimeout?: Duration.Input,
): WechatPosterTopicApi {
  let disposed = false;
  onDispose(() => {
    disposed = true;
  });

  const invokeShareFallback = (
    request: WechatPosterTopicRequest,
    reason: "unsupported" | "nativeFailed",
  ): Effect.Effect<WechatPosterTopicOutcome, WechatPosterTopicError> | undefined => {
    if (request.allowShareFallback === false || typeof api.shareAppMessage !== "function") {
      return undefined;
    }
    return Effect.try({
      try: () => {
        api.shareAppMessage!({
          ...(request.fallbackTitle !== undefined && { title: request.fallbackTitle }),
          ...(request.fallbackImageUrl !== undefined && { imageUrl: request.fallbackImageUrl }),
          query: encodeQuery(request.query),
        });
        return {
          mode: "shareFallback" as const,
          reason,
          ...(request.fallbackImageUrl !== undefined && { imageUrl: request.fallbackImageUrl }),
        };
      },
      catch: (cause) =>
        new WechatPosterTopicError({
          reason: new HostFailureReason({
            hostMessage: cause instanceof Error ? cause.message : String(cause),
          }),
        }),
    });
  };

  const open = Effect.fn("WechatPosterTopic.open")(function* (
    request: WechatPosterTopicRequest,
  ): Effect.fn.Return<WechatPosterTopicOutcome, WechatPosterTopicError> {
    if (disposed) {
      return yield* new WechatPosterTopicError({ reason: new UnavailableReason({}) });
    }
    if (typeof api.openPhotoTopicView === "function") {
      const queryString = encodeQuery(request.query);
      const nativeResult = yield* withTimeout(
        callHost((callbacks) =>
          api.openPhotoTopicView!({
            ...(queryString && { queryString }),
            ...(request.extraData !== undefined && { extraData: request.extraData }),
            ...callbacks,
          }),
        ).pipe(
          Effect.as<WechatPosterTopicOutcome>({ mode: "photoTopic" }),
          Effect.catch((error) => {
            if (isCancel(error)) {
              return Effect.fail(new WechatPosterTopicError({ reason: new CancelledReason({}) }));
            }
            const fallback = invokeShareFallback(request, "nativeFailed");
            if (fallback) return fallback;
            return Effect.fail(new WechatPosterTopicError({ reason: hostFailure(error) }));
          }),
        ),
        interactiveTimeout,
        (timedOut) => new WechatPosterTopicError({ reason: timedOut }),
      );
      return nativeResult;
    }

    const fallback = invokeShareFallback(request, "unsupported");
    if (fallback) return yield* fallback;
    return yield* new WechatPosterTopicError({ reason: new UnavailableReason({}) });
  });

  return {
    isAvailable: () =>
      !disposed &&
      (typeof api.openPhotoTopicView === "function" || typeof api.shareAppMessage === "function"),
    supportsNative: () => !disposed && typeof api.openPhotoTopicView === "function",
    open,
  };
}
