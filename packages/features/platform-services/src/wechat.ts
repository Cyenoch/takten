import type { Plugin } from "@takten/core";
import { Effect } from "effect";

import {
  Analytics,
  CancelledReason,
  DeniedReason,
  HostFailureReason,
  Login,
  LoginError,
  Payment,
  PaymentError,
  Share,
  UnavailableReason,
  Vibration,
  WechatServices,
  type LoginSuccess,
  type ShareContent,
} from "./contracts";
import {
  callHost,
  codeOf,
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  isCancel,
  multiplexHostLifecycle,
  unavailableReason,
  withTimeout,
  type HostCallbacks,
  type HostError,
  type HostServicesApi,
} from "./minigame/host";
import {
  checkOrder,
  encodeQuery,
  provideCommon,
  provideFor,
  wrongTarget,
  type MiniGameServicesConfig,
} from "./minigame/services";
import {
  createWechatArena,
  type WechatArenaConfig,
  type WechatArenaHost,
  type WxRankManager,
  type WxRankManagerChallengeStartEvent,
  type WxRankManagerCreateChallengeOptions,
  type WxRankManagerScoreOptions,
} from "./wechat/arena";
import {
  createWechatPosterTopic,
  type WechatPosterTopicHost,
  type WxOpenPhotoTopicViewOptions,
} from "./wechat/posterTopic";
import {
  createWechatRecorder,
  resolveWechatRecorderProfile,
  type WechatRecorderConfig,
  type WechatRecorderHost,
  type WxGameRecorder,
  type WxGameRecorderEvent,
  type WxGameRecorderEventPayload,
  type WxGameRecorderListener,
  type WxGameRecorderStartOptions,
  type WxOperateGameRecorderVideoOptions,
  type WxRecorderDeviceInfo,
} from "./wechat/recorder";

export {
  resolveWechatRecorderProfile,
  type WechatArenaConfig,
  type WechatArenaHost,
  type WechatPosterTopicHost,
  type WechatRecorderConfig,
  type WechatRecorderHost,
  type WxGameRecorder,
  type WxGameRecorderEvent,
  type WxGameRecorderEventPayload,
  type WxGameRecorderListener,
  type WxGameRecorderStartOptions,
  type WxOpenPhotoTopicViewOptions,
  type WxOperateGameRecorderVideoOptions,
  type WxRankManager,
  type WxRankManagerChallengeStartEvent,
  type WxRankManagerCreateChallengeOptions,
  type WxRankManagerScoreOptions,
  type WxRecorderDeviceInfo,
};

interface WechatCard {
  readonly title?: string;
  readonly imageUrl?: string;
  readonly query: string;
}

/** The part of `wx` the services use. */
export interface WechatServicesApi
  extends HostServicesApi, WechatRecorderHost, WechatPosterTopicHost, WechatArenaHost {
  login?(options: HostCallbacks<{ readonly code?: string }>): void;
  shareAppMessage?(card: WechatCard): void;
  onShareAppMessage?(listener: () => WechatCard): void;
  offShareAppMessage?(listener: () => WechatCard): void;
  onShareTimeline?(listener: () => WechatCard): void;
  offShareTimeline?(listener: () => WechatCard): void;
  showShareMenu?(options: { readonly menus: readonly string[] }): void;
  requestMidasPayment?(
    options: HostCallbacks & {
      readonly mode: "game";
      readonly env: 0 | 1;
      readonly offerId: string;
      readonly currencyType: "CNY";
      readonly platform: "android";
      readonly buyQuantity: number;
      readonly zoneId: string;
      readonly outTradeNo: string;
    },
  ): void;
  requestMidasPaymentGameItem?(
    options: HostCallbacks & {
      readonly signData: string;
      readonly paySig: string;
      readonly signature: string;
    },
  ): void;
  vibrateShort?(options: HostCallbacks & { readonly type: "light" | "medium" | "heavy" }): void;
  /** Base library 2.14.4. */
  reportEvent?(event: string, data: object): void;
}

export interface WechatServicesConfig extends MiniGameServicesConfig {
  readonly payment?: {
    readonly offerId: string;
    /** Default "1". */
    readonly zoneId?: string;
    /** Pays with test money. The host refuses it in a released game. */
    readonly sandbox?: boolean;
  };
  readonly recorder?: WechatRecorderConfig;
  readonly arena?: WechatArenaConfig;
}

declare const wx: WechatServicesApi | undefined;

function host(): WechatServicesApi {
  if (typeof wx === "undefined") throw wrongTarget("wechat");
  return wx;
}

/** `MidasPaymentError` in the official typings. */
const PAYMENT_CANCELLED = [1, 7, -2];
const PAYMENT_FORBIDDEN_ON_IOS = 701001;

function mapPaymentError(error: HostError): PaymentError {
  const code = codeOf(error);
  if (code === PAYMENT_FORBIDDEN_ON_IOS) {
    return new PaymentError({ reason: unavailableReason(error) });
  }
  if (code !== undefined && PAYMENT_CANCELLED.includes(code)) {
    return new PaymentError({ reason: new CancelledReason({}) });
  }
  return new PaymentError({ reason: hostFailure(error) });
}

const cardOf = ({ title, imageUrl, query }: ShareContent): WechatCard => ({
  ...(title !== undefined && { title }),
  ...(imageUrl !== undefined && { imageUrl }),
  query: encodeQuery(query),
});

interface ShareMenuState {
  menuCount: number;
  timelineCount: number;
}

const shareMenuStates = new WeakMap<WechatServicesApi, ShareMenuState>();

function shareMenuStateOf(api: WechatServicesApi): ShareMenuState {
  let state = shareMenuStates.get(api);
  if (!state) {
    state = { menuCount: 0, timelineCount: 0 };
    shareMenuStates.set(api, state);
  }
  return state;
}

function syncShareMenus(api: WechatServicesApi, state: ShareMenuState): void {
  const menus: string[] = [];
  if (state.menuCount > 0 || state.timelineCount > 0) menus.push("shareAppMessage");
  // WeChat shows the Moments entry only together with the normal one.
  if (state.timelineCount > 0) menus.push("shareTimeline");
  if (menus.length > 0) api.showShareMenu?.({ menus });
}

/** Provides each service this client and `config` have what it takes for. Ids come from the project, never from here. */
export function wechatServices(config: WechatServicesConfig = {}, api?: WechatServicesApi): Plugin {
  const timeout = config.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = config.interactiveTimeout;
  return {
    name: "platform-services",
    build(b) {
      const provide = provideFor<WechatServicesApi>(b, "wechat", () =>
        multiplexHostLifecycle(api ?? host()),
      );
      provideCommon(provide, config, "wxgame");

      provide(
        Login,
        (api) =>
          api.login && {
            login: Effect.fn("WechatLogin.login")(function* (): Effect.fn.Return<
              LoginSuccess,
              LoginError
            > {
              const value = yield* withTimeout(
                callHost<{ readonly code?: string }>((callbacks) => api.login!(callbacks)).pipe(
                  Effect.mapError(
                    (error) =>
                      new LoginError({
                        reason: isCancel(error) ? new DeniedReason({}) : hostFailure(error),
                      }),
                  ),
                ),
                timeout,
                (timedOut) => new LoginError({ reason: timedOut }),
              );
              if (!value.code) {
                return yield* new LoginError({
                  reason: new HostFailureReason({ hostMessage: "login gave no code" }),
                });
              }
              return { code: value.code };
            }),
          },
      );

      provide(Share, (api, { onDispose }) => {
        if (!api.shareAppMessage) return undefined;
        const shareMenus = shareMenuStateOf(api);
        let menu: (() => ShareContent) | undefined;
        const onMenu = () => cardOf(menu?.() ?? {});
        onDispose(() => {
          if (menu) {
            menu = undefined;
            shareMenus.menuCount = Math.max(0, shareMenus.menuCount - 1);
            api.offShareAppMessage?.(onMenu);
          }
        });
        return {
          share: (content: ShareContent) =>
            Effect.sync(() => {
              api.shareAppMessage!(cardOf(content));
              return "opened" as const;
            }).pipe(Effect.withSpan("WechatShare.share")),
          setMenuContent(content) {
            if (!menu) {
              shareMenus.menuCount++;
              api.onShareAppMessage?.(onMenu);
              syncShareMenus(api, shareMenus);
            }
            menu = content;
          },
        };
      });

      const { payment } = config;
      if (payment) {
        if (!payment.offerId) throw new Error("[platform-services] payment.offerId is empty");
        provide(
          Payment,
          (api) =>
            api.requestMidasPayment && {
              pay: Effect.fn("WechatPayment.pay")(function* (order) {
                checkOrder(order);
                yield* withTimeout(
                  callHost((callbacks) =>
                    api.requestMidasPayment!({
                      mode: "game",
                      env: payment.sandbox ? 1 : 0,
                      offerId: payment.offerId,
                      currencyType: "CNY",
                      platform: "android",
                      buyQuantity: order.quantity,
                      zoneId: payment.zoneId ?? "1",
                      outTradeNo: order.orderId,
                      ...callbacks,
                    }),
                  ).pipe(Effect.asVoid, Effect.mapError(mapPaymentError)),
                  interactiveTimeout,
                  (timedOut) => new PaymentError({ reason: timedOut }),
                );
              }),
            },
        );
      }

      // A device that cannot vibrate fails the call, which is what the contract promises to ignore.
      const ignored: HostCallbacks = { success() {}, fail() {} };
      provide(
        Vibration,
        (api) =>
          api.vibrateShort &&
          api.vibrateLong && {
            vibrate(strength) {
              if (strength === "long") api.vibrateLong!(ignored);
              else api.vibrateShort!({ type: strength, ...ignored });
            },
          },
      );

      provide(
        Analytics,
        (api) => api.reportEvent && { track: (event, data = {}) => api.reportEvent!(event, data) },
      );

      provide(WechatServices, (api, { onDispose }) => {
        const shareMenus = shareMenuStateOf(api);
        let timeline: (() => ShareContent) | undefined;
        const onTimeline = () => cardOf(timeline?.() ?? {});
        onDispose(() => {
          if (timeline) {
            timeline = undefined;
            shareMenus.timelineCount = Math.max(0, shareMenus.timelineCount - 1);
            api.offShareTimeline?.(onTimeline);
          }
        });
        const recorder = createWechatRecorder(api, onDispose, config.recorder, interactiveTimeout);
        const posterTopic = createWechatPosterTopic(api, onDispose, interactiveTimeout);
        const arena = createWechatArena(api, onDispose, config.arena, {
          timeout,
          ...(interactiveTimeout !== undefined && { interactiveTimeout }),
        });
        return {
          setTimelineContent(content) {
            if (!timeline) {
              shareMenus.timelineCount++;
              api.onShareTimeline?.(onTimeline);
              syncShareMenus(api, shareMenus);
            }
            timeline = content;
          },
          payForItem: Effect.fn("WechatServices.payForItem")(function* ({
            signData,
            paySig,
            signature,
          }) {
            if (!api.requestMidasPaymentGameItem) {
              return yield* new PaymentError({ reason: new UnavailableReason({}) });
            }
            yield* withTimeout(
              callHost((callbacks) =>
                api.requestMidasPaymentGameItem!({ signData, paySig, signature, ...callbacks }),
              ).pipe(Effect.asVoid, Effect.mapError(mapPaymentError)),
              interactiveTimeout,
              (timedOut) => new PaymentError({ reason: timedOut }),
            );
          }),
          postToOpenDataContext(message) {
            if (!api.getOpenDataContext) {
              throw new Error("[platform-services] this client has no open data context");
            }
            api.getOpenDataContext().postMessage(message);
          },
          recorder,
          posterTopic,
          arena,
        };
      });
    },
  };
}
