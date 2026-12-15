import { aiDebug } from "@takten/ai/debug";
import { animationDebug } from "@takten/animation/debug";
import type { Plugin } from "@takten/core";
import { debugPlugin } from "@takten/debug";
import { lightsDebug } from "@takten/light2d/debug";
import { navigationDebug } from "@takten/navigation/debug";
import { physicsDebug } from "@takten/physics2d/debug";
import type { PlatformApi } from "@takten/platform";
import { tilemapDebug } from "@takten/tilemap/debug";
import { uiDebug, type UiDebugController } from "@takten/ui/debug";

/** Every engine debug layer the editor can offer when a game does not register `debugPlugin` itself. */
export const EDITOR_DEBUG_LAYERS = [
  physicsDebug,
  navigationDebug,
  lightsDebug,
  aiDebug,
  animationDebug,
  ...tilemapDebug,
  uiDebug,
] as const;

export interface EditorDebugPluginOptions {
  readonly uiDebug?: UiDebugController;
}

/**
 * Adds `@takten/debug` to a running game if the project has not added it already.
 * If the project added `debugPlugin`, that instance is kept so its own layers stay intact.
 */
export function editorDebugPlugin(
  platform: Pick<PlatformApi, "clock">,
  options?: EditorDebugPluginOptions,
): Plugin {
  return {
    name: "editor.debug",
    build(b) {
      if (!b.has("debug") && b.has("render") && b.has("transform")) {
        const layers = options?.uiDebug
          ? EDITOR_DEBUG_LAYERS.map((layer) => (layer === uiDebug ? options.uiDebug!.layer : layer))
          : EDITOR_DEBUG_LAYERS;
        b.use(debugPlugin({ platform, layers }));
      }
    },
  };
}
