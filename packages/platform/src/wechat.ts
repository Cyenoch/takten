import { logger } from "@takten/log";
import { Effect, Layer } from "effect";

import type {
  HostAudioContext,
  HostCallbacks,
  HostRect,
  HostWebAssembly,
  HostWindowInfo,
  MiniGameApi,
} from "./minigame/api";
import { MiniGame, miniGamePlatform } from "./minigame/platform";
import type { DeviceTier, Platform } from "./types";

const log = logger("platform");

export type { IosPerformanceMode } from "./minigame/api";
export { MiniGame, type MiniGamePlatform } from "./minigame/platform";

export interface WechatApi extends MiniGameApi {
  readonly env: { readonly USER_DATA_PATH: string };
  getWindowInfo(): HostWindowInfo;
  getMenuButtonBoundingClientRect(): HostRect;
  /** Base library 2.19.0. */
  createWebAudioContext?(): Partial<HostAudioContext>;
  /** Base library 2.25.3. */
  getDeviceInfo?(): WechatDevice;
  /** Base library 2.25.3. */
  getAppBaseInfo?(): { readonly language: string };
  /** Base library 3.4.5. */
  getDeviceBenchmarkInfo?(options: HostCallbacks<{ readonly benchmarkLevel: number }>): void;
}

interface WechatDevice {
  readonly platform?: string;
  /** E.g. "iOS 17.5.1". */
  readonly system?: string;
}

const PC_PLATFORMS = ["windows", "mac", "ohos_pc"];

const platformOf = (device?: WechatDevice): string => device?.platform?.toLowerCase() ?? "";

/** Undefined when this is not iOS. */
function isIosFrom(device: WechatDevice | undefined, major: number, minor: number) {
  if (platformOf(device) !== "ios") return undefined;
  const [has = 0, hasMinor = 0] = (device?.system?.match(/\d+/g) ?? []).map(Number);
  return has > major || (has === major && hasMinor >= minor);
}

/** Also for a new or rare device. */
const UNKNOWN_LEVEL = -1;

/** The lowest `benchmarkLevel` of each tier, from WeChat's table of March 2026. */
const TIERS = { ios: { mid: 30, high: 36 }, android: { mid: 23, high: 30 } } as const;

const readTier = Effect.fn("Platform.getDeviceTier")(function* (
  api: WechatApi,
  device: WechatDevice | undefined,
) {
  const platform = platformOf(device);
  if (!api.getDeviceBenchmarkInfo || (platform !== "ios" && platform !== "android")) {
    return "unknown" as DeviceTier;
  }
  const level = yield* Effect.callback<number>((resume) => {
    api.getDeviceBenchmarkInfo!({
      success: ({ benchmarkLevel }) => resume(Effect.succeed(benchmarkLevel)),
      fail({ errMsg }) {
        log.warn("WeChat does not tell the speed of the device: {errMsg}", { errMsg });
        resume(Effect.succeed(UNKNOWN_LEVEL));
      },
    });
  });
  if (level <= UNKNOWN_LEVEL) return "unknown" as DeviceTier;
  const { mid, high } = TIERS[platform];
  return (level >= high ? "high" : level >= mid ? "mid" : "low") as DeviceTier;
});

declare const wx: WechatApi;
declare const WXWebAssembly: HostWebAssembly | undefined;

/** Build this layer before anything else calls `wx.createCanvas`: only the first canvas is on screen. */
export function wechatPlatform(api?: WechatApi): Layer.Layer<Platform | MiniGame> {
  return Layer.unwrap(
    Effect.sync(() => {
      const hostApi = api ?? wx;
      const device = hostApi.getDeviceInfo?.();
      return miniGamePlatform({
        name: "wechat",
        api: hostApi,
        getWindowInfo: () => hostApi.getWindowInfo(),
        getMenuButton: () => hostApi.getMenuButtonBoundingClientRect(),
        createAudioContext: () => hostApi.createWebAudioContext?.(),
        audioContextDiesWhenHidden: isIosFrom(device, 17, 5) === true,
        hasMouse: PC_PLATFORMS.includes(platformOf(device)),
        webGL2Problem(mode) {
          const recent = isIosFrom(device, 15, 5);
          if (recent === undefined) return { problem: "device", unreliable: false };
          // WeChat: iOS has it from 15 on, with black or garbled pictures at first, and advises 15.5. "High performance+"
          // draws in another process and has it on every version. Normal mode there means an old WeChat.
          return { problem: recent ? "app" : "system", unreliable: mode === "high" && !recent };
        },
        getLanguage: () => hostApi.getAppBaseInfo?.().language,
        getDeviceTier: () => readTier(hostApi, device),
        userFolder: () => hostApi.env.USER_DATA_PATH,
        getWebAssembly: () => (typeof WXWebAssembly === "undefined" ? undefined : WXWebAssembly),
        // Loads both .wasm and .wasm.br, so the name the game uses is the file in the package.
        wasmFile: (path) => path,
      });
    }),
  );
}
