import { Effect, Layer } from "effect";

import type {
  HostAudioContext,
  HostRect,
  HostWebAssembly,
  HostWindowInfo,
  MiniGameApi,
} from "./minigame/api";
import { MiniGame, miniGamePlatform } from "./minigame/platform";
import type { Platform } from "./types";

export type { IosPerformanceMode } from "./minigame/api";
export { MiniGame, type MiniGamePlatform } from "./minigame/platform";

export interface DouyinApi extends MiniGameApi {
  /** Unverified: `language` is in old documentation, but not in the typings. */
  getSystemInfoSync(): HostWindowInfo & { readonly language?: string };
  getMenuButtonLayout(): HostRect;
  /** Its typings list node constructors only; the rest is checked at run time. */
  getAudioContext?(): Partial<HostAudioContext>;
}

declare const tt: DouyinApi;
declare const TTWebAssembly: HostWebAssembly | undefined;

/**
 * Build this layer before anything else calls `tt.createCanvas`: only the first canvas is on screen.
 * WASM modules must not use SIMD: Douyin on iOS cannot compile it.
 */
export function douyinPlatform(api?: DouyinApi): Layer.Layer<Platform | MiniGame> {
  return Layer.unwrap(
    Effect.sync(() => {
      const hostApi = api ?? tt;
      return miniGamePlatform({
        name: "douyin",
        api: hostApi,
        getWindowInfo: () => hostApi.getSystemInfoSync(),
        getMenuButton: () => hostApi.getMenuButtonLayout(),
        createAudioContext: () => hostApi.getAudioContext?.(),
        audioContextDiesWhenHidden: false,
        hasMouse: false,
        // Unverified: which versions have WebGL2. Only asking the canvas tells.
        webGL2Problem: () => ({ problem: "device", unreliable: false }),
        getLanguage: () => hostApi.getSystemInfoSync().language,
        getDeviceTier: Effect.fn("Platform.getDeviceTier")(() =>
          Effect.succeed("unknown" as const),
        ),
        // As its documentation of `saveFile` has it.
        userFolder: () => "ttfile://user",
        getWebAssembly: () => (typeof TTWebAssembly === "undefined" ? undefined : TTWebAssembly),
        // Loads brotli-compressed modules only; the build ships `x.wasm` as `x.wasm.br`.
        wasmFile: (path) => (path.endsWith(".br") ? path : `${path}.br`),
      });
    }),
  );
}
