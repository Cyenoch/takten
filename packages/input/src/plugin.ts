import { CurrentApp, FRAME_ORDER, type Plugin } from "@takten/core";
import {
  listenScoped,
  type PlatformInput,
  type RawInputEvent,
  type Rumble,
} from "@takten/platform";
import { intersectPlane3D, Render, requireView2D, screenRay3D, viewAt } from "@takten/render";
import { Effect, Layer } from "effect";

import type { Actions } from "./actions";
import { updateHistory } from "./history";
import { viewOf } from "./layout";
import { LiveInput, Sampler } from "./live";
import { historyWords } from "./reader";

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
        return () => {
          sampler.syncBoundary();
          sampler.sample(app.world.rawResource(actions.resource), app.stepIndex);
        };
      });
      b.system("first", "input.history", (app) => {
        const bytes = app.world.readRawResource(actions.resource);
        const view = viewOf(bytes);
        const words = historyWords(app, actions);
        const { layout, historyLayout } = actions;
        return () => {
          updateHistory(app.world, layout, historyLayout, bytes, view, words, app.stepIndex);
        };
      });
      // Before the views, so that every other frame callback reads what the buttons did in this frame.
      b.frame(
        "input.poll",
        (app) => {
          const sampler = app.get(LiveInput) as Sampler;
          return () => {
            sampler.frame();
          };
        },
        FRAME_ORDER.input,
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
            const toWorld = (x: number, y: number, player: number) => {
              const { worldPointer, worldPointer3D, worldPointer3DMode, worldPointer3DPlane } =
                actions.layout;
              if (worldPointer3D < 0) {
                const render = app.get(Render);
                const view = viewAt(render.displayedViews, x, y, player);
                const planar = view && render.screenToWorld(x, y, requireView2D(view));
                return planar ? { planar } : {};
              }
              const render = app.tryGet(Render);
              const views = render?.displayedViews ?? [];
              const hasEligible = views.some((v) => v.seat === undefined || v.seat === player);
              if (!hasEligible) return { spatial: { kind: "noView" as const } };
              const view = viewAt(views, x, y, player);
              if (!view) return { spatial: { kind: "outside" as const } };
              if (view.kind === "2d") {
                return {
                  ...(worldPointer >= 0 && { planar: render!.screenToWorld(x, y, view) }),
                  spatial: { kind: "noView" as const },
                };
              }
              const ray = screenRay3D(view, x, y);
              if (!ray) return { spatial: { kind: "outside" as const } };
              if (worldPointer3DMode === "ray") {
                return { spatial: { kind: "ray" as const, ray } };
              }
              const hit = intersectPlane3D(
                ray,
                worldPointer3DPlane!.point,
                worldPointer3DPlane!.normal,
              );
              return {
                spatial: hit
                  ? { kind: "point" as const, position: hit }
                  : { kind: "miss" as const },
              };
            };
            // Compare generations before both event delivery and sampling. A post-restore
            // event must survive even if the first live step has not run yet.
            let restore = app.world.restoreCount;
            let epoch = app.timelineEpoch;
            let generation = 0;
            let pause = app.time.pauseGeneration;
            const syncBoundary = () => {
              if (pause !== app.time.pauseGeneration) {
                pause = app.time.pauseGeneration;
                sampler.clearAim();
              }
              const current = app.stepHookGeneration("input.sample");
              if (
                current === generation &&
                epoch === app.timelineEpoch &&
                restore === app.world.restoreCount
              )
                return;
              generation = current;
              epoch = app.timelineEpoch;
              restore = app.world.restoreCount;
              sampler.discardPending();
            };
            const sampler = new Sampler(
              actions,
              platformInput,
              options.vibrate,
              devices,
              toWorld,
              syncBoundary,
              app,
            );
            app.onExecutionPhaseChange(() => sampler.discardPending());
            yield* listenScoped(
              (listener) => devices.onEvent(listener),
              (event: RawInputEvent) => sampler.detect(event),
            );
            yield* listenScoped(
              (listener) => platformInput.onEvent(listener),
              (event: RawInputEvent) => {
                sampler.syncBoundary();
                sampler.handle(event);
              },
            );
            return sampler;
          }),
        ),
      });
    },
  };
}
