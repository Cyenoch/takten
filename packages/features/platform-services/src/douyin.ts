import type { Plugin } from "@takten/core";
import { Effect } from "effect";

import {
  Analytics,
  CancelledReason,
  DeniedReason,
  DouyinError,
  DouyinServices,
  HostFailureReason,
  Login,
  LoginError,
  Payment,
  PaymentError,
  Share,
  ShareError,
  UnavailableReason,
  Vibration,
  type DouyinRankOptions,
  type LoginSuccess,
  type ShareContent,
} from "./contracts";
import {
  callHost,
  codeOf,
  DEFAULT_HOST_TIMEOUT,
  hostFailure,
  isCancel,
  withTimeout,
  type HostCallbacks,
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

interface DouyinCard {
  readonly title?: string;
  readonly templateId?: string;
  readonly query: string;
}

interface DouyinLogin {
  /** Empty when the player is not signed in to the host app. */
  readonly code?: string;
  readonly anonymousCode?: string;
}

interface SceneOption {
  readonly scene: "sidebar";
}

/** The part of `tt` the services use. */
export interface DouyinServicesApi extends HostServicesApi {
  login?(options: HostCallbacks<DouyinLogin> & { readonly force: boolean }): void;
  shareAppMessage?(card: DouyinCard & HostCallbacks): void;
  onShareAppMessage?(listener: () => DouyinCard): void;
  offShareAppMessage?(listener: () => DouyinCard): void;
  showShareMenu?(options: object): void;
  requestGamePayment?(
    options: HostCallbacks & {
      readonly mode: "game";
      readonly env: 0;
      readonly currencyType: "CNY";
      readonly platform: "android";
      readonly buyQuantity: number;
      readonly zoneId: string;
      readonly customId: string;
    },
  ): void;
  vibrateShort?(options: HostCallbacks): void;
  reportAnalytics?(event: string, data: object): void;
  checkScene?(options: HostCallbacks<{ readonly isExist: boolean }> & SceneOption): void;
  navigateToScene?(options: HostCallbacks & SceneOption): void;
  setImRankData?(options: HostCallbacks & { readonly dataType: 0; readonly value: string }): void;
  getImRankList?(
    options: HostCallbacks & {
      readonly dataType: 0;
      readonly rankType: string;
      readonly rankTitle?: string;
      readonly suffix?: string;
    },
  ): void;
}

export interface DouyinServicesConfig extends MiniGameServicesConfig {
  readonly payment?: {
    /** Default "1". */
    readonly zoneId?: string;
  };
  /** An approved share template. Without one the host uses the picture set in its console. */
  readonly shareTemplateId?: string;
}

declare const tt: DouyinServicesApi | undefined;

function host(): DouyinServicesApi {
  if (typeof tt === "undefined") throw wrongTarget("douyin");
  return tt;
}

/** From a mirror of the documentation; the typings list no codes. */
const PAYMENT_CANCELLED = -2;
/** "host login fail": documented as the player cancelling, for mini programs. */
const LOGIN_CANCELLED = 113001;

/** Provides each service this client and `config` have what it takes for. Ids come from the project, never from here. */
export function douyinServices(config: DouyinServicesConfig = {}, api?: DouyinServicesApi): Plugin {
  const timeout = config.timeout ?? DEFAULT_HOST_TIMEOUT;
  const interactiveTimeout = config.interactiveTimeout;
  const cardOf = ({ title, query }: ShareContent): DouyinCard => ({
    ...(title !== undefined && { title }),
    ...(config.shareTemplateId !== undefined && { templateId: config.shareTemplateId }),
    query: encodeQuery(query),
  });
  return {
    name: "platform-services",
    build(b) {
      const provide = provideFor<DouyinServicesApi>(b, "douyin", () => api ?? host());
      provideCommon(provide, config, "ttgame");

      provide(
        Login,
        (api) =>
          api.login && {
            login: Effect.fn("DouyinLogin.login")(function* ({
              ask = true,
            }: { readonly ask?: boolean } = {}): Effect.fn.Return<LoginSuccess, LoginError> {
              const value = yield* withTimeout(
                callHost<DouyinLogin>((callbacks) => api.login!({ force: ask, ...callbacks })).pipe(
                  Effect.mapError(
                    (error) =>
                      new LoginError({
                        reason:
                          isCancel(error) || codeOf(error) === LOGIN_CANCELLED
                            ? new DeniedReason({})
                            : hostFailure(error),
                      }),
                  ),
                ),
                ask ? interactiveTimeout : timeout,
                (timedOut) => new LoginError({ reason: timedOut }),
              );
              if (!value.code) {
                return yield* new LoginError({ reason: new DeniedReason({}) });
              }
              return { code: value.code };
            }),
          },
      );

      provide(Share, (api, { onDispose }) => {
        if (!api.shareAppMessage) return undefined;
        let menu: (() => ShareContent) | undefined;
        const onMenu = () => cardOf(menu?.() ?? {});
        onDispose(() => {
          if (menu) api.offShareAppMessage?.(onMenu);
        });
        return {
          share: Effect.fn("DouyinShare.share")(function* (content: ShareContent) {
            yield* withTimeout(
              callHost((callbacks) =>
                api.shareAppMessage!({ ...cardOf(content), ...callbacks }),
              ).pipe(
                Effect.asVoid,
                Effect.mapError(
                  (error) =>
                    new ShareError({
                      reason: isCancel(error) ? new CancelledReason({}) : hostFailure(error),
                    }),
                ),
              ),
              interactiveTimeout,
              (timedOut) => new ShareError({ reason: timedOut }),
            );
            return "shared" as const;
          }),
          setMenuContent(content) {
            if (!menu) {
              api.onShareAppMessage?.(onMenu);
              api.showShareMenu?.({});
            }
            menu = content;
          },
        };
      });

      const { payment } = config;
      if (payment) {
        provide(
          Payment,
          (api) =>
            api.requestGamePayment && {
              pay: Effect.fn("DouyinPayment.pay")(function* (order) {
                checkOrder(order);
                yield* withTimeout(
                  callHost((callbacks) =>
                    api.requestGamePayment!({
                      mode: "game",
                      env: 0,
                      currencyType: "CNY",
                      platform: "android",
                      buyQuantity: order.quantity,
                      zoneId: payment.zoneId ?? "1",
                      customId: order.orderId,
                      ...callbacks,
                    }),
                  ).pipe(
                    Effect.asVoid,
                    Effect.mapError(
                      (error) =>
                        new PaymentError({
                          reason:
                            codeOf(error) === PAYMENT_CANCELLED || isCancel(error)
                              ? new CancelledReason({})
                              : hostFailure(error),
                        }),
                    ),
                  ),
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
              else api.vibrateShort!(ignored);
            },
          },
      );

      provide(
        Analytics,
        (api) =>
          api.reportAnalytics && { track: (event, data = {}) => api.reportAnalytics!(event, data) },
      );

      provide(DouyinServices, (api) => ({
        anonymousLogin: Effect.fn("DouyinServices.anonymousLogin")(function* (): Effect.fn.Return<
          LoginSuccess,
          DouyinError
        > {
          if (!api.login) return yield* new DouyinError({ reason: new UnavailableReason({}) });
          const value = yield* withTimeout(
            callHost<DouyinLogin>((callbacks) => api.login!({ force: false, ...callbacks })).pipe(
              Effect.mapError((error) => new DouyinError({ reason: hostFailure(error) })),
            ),
            timeout,
            (timedOut) => new DouyinError({ reason: timedOut }),
          );
          if (!value.anonymousCode) {
            return yield* new DouyinError({
              reason: new HostFailureReason({ hostMessage: "login gave no anonymousCode" }),
            });
          }
          return { code: value.anonymousCode };
        }),
        hasSidebar: Effect.fn("DouyinServices.hasSidebar")(function* (): Effect.fn.Return<
          boolean,
          DouyinError
        > {
          if (!api.checkScene || !api.navigateToScene) return false;
          const value = yield* withTimeout(
            callHost<{ readonly isExist: boolean }>((callbacks) =>
              api.checkScene!({ scene: "sidebar", ...callbacks }),
            ).pipe(Effect.mapError((error) => new DouyinError({ reason: hostFailure(error) }))),
            timeout,
            (timedOut) => new DouyinError({ reason: timedOut }),
          );
          return value.isExist;
        }),
        openSidebar: Effect.fn("DouyinServices.openSidebar")(function* (): Effect.fn.Return<
          void,
          DouyinError
        > {
          if (!api.navigateToScene) {
            return yield* new DouyinError({ reason: new UnavailableReason({}) });
          }
          yield* withTimeout(
            callHost((callbacks) => api.navigateToScene!({ scene: "sidebar", ...callbacks })).pipe(
              Effect.asVoid,
              Effect.mapError((error) => new DouyinError({ reason: hostFailure(error) })),
            ),
            timeout,
            (timedOut) => new DouyinError({ reason: timedOut }),
          );
        }),
        submitRank: Effect.fn("DouyinServices.submitRank")(function* (
          score: number,
        ): Effect.fn.Return<void, DouyinError> {
          if (!Number.isInteger(score) || score < 0 || score > 2 ** 31 - 2) {
            throw new Error(`[platform-services] rank score ${score} is not 0 to 2^31 - 2`);
          }
          if (!api.setImRankData) {
            return yield* new DouyinError({ reason: new UnavailableReason({}) });
          }
          yield* withTimeout(
            callHost((callbacks) =>
              api.setImRankData!({ dataType: 0, value: String(score), ...callbacks }),
            ).pipe(
              Effect.asVoid,
              Effect.mapError((error) => new DouyinError({ reason: hostFailure(error) })),
            ),
            timeout,
            (timedOut) => new DouyinError({ reason: timedOut }),
          );
        }),
        showRank: Effect.fn("DouyinServices.showRank")(function* ({
          period,
          title,
          suffix,
        }: DouyinRankOptions): Effect.fn.Return<void, DouyinError> {
          if (!api.getImRankList) {
            return yield* new DouyinError({ reason: new UnavailableReason({}) });
          }
          yield* withTimeout(
            callHost((callbacks) =>
              api.getImRankList!({
                dataType: 0,
                rankType: period,
                ...(title !== undefined && { rankTitle: title }),
                ...(suffix !== undefined && { suffix }),
                ...callbacks,
              }),
            ).pipe(
              Effect.asVoid,
              Effect.mapError((error) => new DouyinError({ reason: hostFailure(error) })),
            ),
            interactiveTimeout,
            (timedOut) => new DouyinError({ reason: timedOut }),
          );
        }),
      }));
    },
  };
}
