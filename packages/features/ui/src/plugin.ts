import { Assets, type AssetPath } from "@takten/assets";
import { AudioMixer } from "@takten/audio";
import type { App, FrameInfo, Plugin } from "@takten/core";
import { v2 } from "@takten/math";
import type { GamepadSnapshot, PlatformInput } from "@takten/platform";
import { FRAME_ORDER, Render, type View } from "@takten/render";
import { Text } from "@takten/text";
import { DrawnTransforms } from "@takten/transform";

import { provideUi } from "./layer";
import { InputRouter } from "./router";
import { Ui, UiApi, type UiOptions, type UiPlatform } from "./ui";

export interface UiPluginOptions extends UiOptions {
  readonly platform: UiPlatform;
}

export interface UiPlugin extends Plugin {
  /**
   * Give this to `inputPlugin` instead of `platform.input`. The game then gets no touches, keys or gamepad
   * buttons that the interface used, and the buttons with an `action` reach it.
   */
  readonly input: PlatformInput;
}

/** Sounds of the theme, for games that have `@takten/audio`. It may be added after this plugin. */
class UiSounds {
  private readonly handles = new Map<AssetPath<"sound">, number>();
  private readonly waiting = new Set<AssetPath<"sound">>();

  constructor(private readonly app: App) {}

  prepare(path: AssetPath<"sound">): void {
    this.waiting.add(path);
  }

  /** So that the first click is not silent. */
  load(): void {
    for (const path of this.waiting) if (this.app.tryGet(AudioMixer)) this.handle(path);
    this.waiting.clear();
  }

  play(path: AssetPath<"sound">): void {
    this.app.tryGet(AudioMixer)?.play(this.handle(path));
  }

  private handle(path: AssetPath<"sound">): number {
    let handle = this.handles.get(path);
    if (handle === undefined) {
      handle = this.app.get(Assets).asset("sound", path);
      this.handles.set(path, handle);
    }
    return handle;
  }
}

/**
 * Puts an interface on top of the game: `app.get(UiApi).mount(Hud)`. It never touches the World, so
 * it changes neither the state hash nor snapshots; only `input` leads into the simulation.
 */
export function uiPlugin(options: UiPluginOptions): UiPlugin {
  const { platform } = options;
  const input = new InputRouter(platform.input);
  let alpha = 1;
  let onFrame: ((frame: FrameInfo) => void) | undefined;
  return {
    name: "ui",
    requires: ["render", "text", "assets"],
    input,
    build(b) {
      let pads: readonly GamepadSnapshot[] = [];
      provideUi(b, platform.textInput, (app, openTextInput) => {
        const sounds = new UiSounds(app);
        // Only for who follows an entity: an interface also works without transforms.
        let drawn: DrawnTransforms | undefined;
        onFrame = (frame) => {
          alpha = frame.alpha;
          sounds.load();
        };
        return new Ui(
          platform,
          {
            text: app.get(Text),
            textureSize: (handle) => app.get(Render).textureSize(handle),
            texture: (path) => app.get(Assets).texture(path),
            prepareSound: (path) => sounds.prepare(path),
            playSound: (path) => sounds.play(path),
            mainView: () => app.get(Render).views[0] as View,
            views: () => app.get(Render).views,
            positionOf: (entity) => {
              drawn ??= new DrawnTransforms(app.world);
              const at = v2.vec2();
              return drawn.positionAt(at, entity, alpha) ? at : undefined;
            },
          },
          input,
          options,
          openTextInput,
        );
      });
      let reconcileSeekWhilePaused = false;
      b.startup((app) => {
        const ui = app.get(UiApi);
        app.onFrameStart(() => {
          pads = input.pollShortcuts(ui);
        });
        app.onTimelineSeek((deltaSteps) => {
          if (deltaSteps === 1 && app.executionPhase === "stepping_once") return;
          reconcileSeekWhilePaused = true;
          ui.onTimelineSeek();
        });
      });
      b.presentationFrame(
        "ui.update",
        (app) => {
          const ui = app.get(UiApi);
          // Not `dt`: that one stands still while the game is paused, and menus must not.
          return (frame) => {
            onFrame?.(frame);
            if (app.executionPhase !== "paused_idle") {
              reconcileSeekWhilePaused = false;
            }
            ui.update(
              frame.realDt,
              pads,
              reconcileSeekWhilePaused && app.executionPhase === "paused_idle",
            );
          };
        },
        // After the game's own callbacks, which set the signals this frame shows.
        FRAME_ORDER.draw - 1,
      );
    },
  };
}
