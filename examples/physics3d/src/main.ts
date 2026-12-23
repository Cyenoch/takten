import type { SilentAudio } from "@takten/audio-silent";
import type { AppOptions } from "@takten/core";
import { Platform } from "@takten/platform";
import { onSceneEnter } from "@takten/scene/runtime";
import { Effect } from "effect";

import { harbor } from "./harbor";
import { hud } from "./hud";
import { attach, renderer } from "./renderer";
import { setup } from "./setup";

export { inputs } from "./setup";

export const configure = Effect.fn("Sunshift.configure")(function* (
  options: AppOptions,
  start: import("@takten/build/runtime").GameStart,
  display = true,
  trace?: SilentAudio,
) {
  const platform = yield* Platform;
  const builder = yield* setup(options, start, display ? renderer : undefined, trace);
  if (display && platform.name !== "headless") attach(builder);
  if (display)
    builder.startup((app) => {
      onSceneEnter(app, (event) => {
        if (event.file === harbor) event.context.onCleanup(hud(app, platform.input.touchPrimary));
      });
    });
  return builder;
});
