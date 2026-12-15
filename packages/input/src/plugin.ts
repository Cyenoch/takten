import { CurrentApp, FRAME_ORDER, type Plugin } from "@takten/core";
import { rectContains } from "@takten/math";
import {
  listenScoped,
  type PlatformInput,
  type RawInputEvent,
  type Rumble,
} from "@takten/platform";
import { Render, type RenderApi } from "@takten/render";
import { Effect, Layer } from "effect";

import type { Actions } from "./actions";
import { updateHistory } from "./history";
import { viewOf } from "./layout";
import { LiveInput, Sampler } from "./live";
import { historyWords } from "./reader";

/** Through the lowest view there: a half of a split screen, but not an overlay. Outside of all through the main one. */
function worldAt(render: RenderApi, x: number, y: number) {
  return render.screenToWorld(
    x,
    y,
    render.views.find((view) => rectContains(view.viewport, x, y)),
  );
}

/**
 * Samples the devices into the Arena before every step, in the step hook `input.sample`.
 * With that hook disabled the bytes stay as they are, so a replay can write recorded ones instead.
 * Add it before plugins that read buffered presses or combos in the phase `first`.
 */
export function inputPlugin(
  actions: Actions,
  /**
   * That of the platform, or of an interface in front of it. `devices` is then what the interface listens to itself,
   * from which `LiveInput.activeDevice` also knows what the player does in menus.
   */
  platformInput: PlatformInput & { readonly devices?: PlatformInput },
  options: {
    /** How `LiveInput.rumble` shakes a phone, e.g. with `Vibration` of `@takten/platform-services`. */
    readonly vibrate?: (effect: Rumble) => void;
  } = {},
): Plugin {
  return {
    name: "input",
    build(b) {
      b.resource(actions.resource, actions.history);
      b.beforeStep("input.sample", (app) => {
        const sampler = app.get(LiveInput) as Sampler;
        const bytes = app.world.rawResource(actions.resource);
        return () => sampler.sample(bytes, app.stepIndex);
      });
      b.system("first", "input.history", (app) => {
        const bytes = app.world.rawResource(actions.resource);
        const view = viewOf(bytes);
        const words = historyWords(app, actions);
        const { layout, historyLayout } = actions;
        return () => updateHistory(layout, historyLayout, bytes, view, words, app.stepIndex);
      });
      // Before the views, so that every other frame callback reads what the buttons did in this frame.
      b.frame(
        "input.poll",
        (app) => {
          const sampler = app.get(LiveInput) as Sampler;
          return () => sampler.frame();
        },
        FRAME_ORDER.views - 2,
      );
      b.provide(LiveInput, {
        backend: "input",
        capabilities: { deterministic: false, rollback: false, presentationOnly: true },
        layer: Layer.effect(
          LiveInput,
          Effect.gen(function* () {
            if (!platformInput || typeof platformInput.onEvent !== "function") {
              const received = platformInput === null ? "null" : typeof platformInput;
              throw new Error(
                `[input] inputPlugin requires a PlatformInput with onEvent() (received ${received}); pass platform.input`,
              );
            }
            const app = yield* CurrentApp;
            const { devices = platformInput } = platformInput;
            const toWorld = (x: number, y: number) => worldAt(app.get(Render), x, y);
            const sampler = new Sampler(actions, platformInput, options.vibrate, devices, toWorld);
            yield* listenScoped(
              (listener) => devices.onEvent(listener),
              (event: RawInputEvent) => sampler.detect(event),
            );
            yield* listenScoped(
              (listener) => platformInput.onEvent(listener),
              (event: RawInputEvent) => sampler.handle(event),
            );
            return sampler;
          }),
        ),
      });
    },
  };
}
