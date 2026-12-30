import type { Plugin, App } from "@takten/core";
import {
  Saves,
  defineSave,
  worldSnapshot,
  captureWorld,
  restoreWorld,
  SaveError,
} from "@takten/save";
import { UiApi, Text, Box, Row, poll, signal, Show } from "@takten/ui";
import { Button } from "@takten/ui-kit";
import { Effect, Schema } from "effect";
import { Texts } from "./messages";
import { Harbor, Season, GOAL, PORT_COST, BRIDGE_COST, REFUND } from "./game";

const Slot = defineSave("harbor", 1, Schema.Struct({ world: worldSnapshot }));

export const saveHarbor = Effect.fn("Reedport.save")(function* (app: App) {
  yield* app.get(Saves).device.save(Slot, "delta", { world: captureWorld(app.world) });
  return "saved" as const;
});
export const loadHarbor = Effect.fn("Reedport.load")(function* (app: App) {
  const saved = yield* app.get(Saves).device.load(Slot, "delta");
  if (saved.status === "empty") return "empty" as const;
  if (saved.status !== "ok" && saved.status !== "migrated") return "error" as const;
  yield* Effect.try({
    try: () => restoreWorld(app.world, saved.value.world),
    catch: (e) => {
      if (e instanceof SaveError) return e;
      throw e;
    },
  });
  return "loaded" as const;
});

export const hud: Plugin = {
  name: "reedport.hud",
  build(b) {
    b.startup((app) =>
      app.get(UiApi).mount(() => {
        const i18n = app.get(Texts);
        const state = app.world.resource(Harbor);
        const north = poll(() => state.selectedNorth);
        const built = poll(() => (state.selectedNorth ? state.north : state.south));
        const shipping = poll(() => state.port);
        const finished = poll(() => state.phase >= Season.Won);
        const heading = poll(() => {
          if (state.phase === Season.Won) return "won";
          if (state.phase === Season.Lost) return "lost";
          if (state.shortage) return "short";
          if (!state.north && !state.south) return "cut";
          return state.port ? "deliver" : "guide";
        });
        const wood = poll(() => state.wood);
        const goods = poll(() => state.goods);
        const time = poll(() => Math.ceil(state.remaining / 60));
        const feedback = signal<"saved" | "loaded" | "wait" | "error" | "empty" | undefined>(
          undefined,
        );
        const busy = () => feedback() === "wait";
        function transfer(load: boolean) {
          if (busy()) return;
          feedback.set("wait");
          const request = Effect.gen(function* () {
            return load ? yield* loadHarbor(app) : yield* saveHarbor(app);
          });
          app.fork(
            request.pipe(
              Effect.match({
                onFailure: () => feedback.set("error"),
                onSuccess: (status) => feedback.set(status),
              }),
            ),
          );
        }
        return [
          Box({ position: "absolute", left: 0, right: 0, top: 10, align: "center" }, [
            Box(
              {
                background: "#163843eb",
                radius: 16,
                paddingX: 16,
                paddingY: 8,
                align: "center",
                gap: 2,
              },
              [
                Text(() => i18n.t(heading()), {
                  color: "#ffdf98",
                  fontSize: 16,
                  fontWeight: "bold",
                }),
                Text(
                  () => i18n.t("stock", { wood: wood(), goods: goods(), goal: GOAL, time: time() }),
                  { fontSize: 14, color: "#f9fff0" },
                ),
              ],
            ),
          ]),
          Box({ position: "absolute", left: 0, right: 0, bottom: 8, align: "center", gap: 6 }, [
            Show(
              () => !finished(),
              () =>
                Row({ gap: 6 }, [
                  Button(
                    { size: "sm", action: "select" },
                    Text(() => i18n.t(north() ? "north" : "south")),
                  ),
                  Button(
                    {
                      size: "sm",
                      action: "bridge",
                      variant: () => (built() ? "secondary" : "primary"),
                    },
                    Text(() =>
                      built()
                        ? i18n.t("remove", { refund: REFUND })
                        : i18n.t("bridge", { cost: BRIDGE_COST }),
                    ),
                  ),
                  Show(
                    () => !shipping(),
                    () =>
                      Button(
                        { size: "sm", action: "port" },
                        Text(() => i18n.t("port", { cost: PORT_COST })),
                      ),
                  ),
                ]),
            ),
            Row({ gap: 6, align: "center" }, [
              Button(
                { size: "sm", action: "retry" },
                Text(() => i18n.t("retry")),
              ),
              Button(
                { size: "sm", focusId: "save", disabled: busy, onPress: () => transfer(false) },
                Text(() => i18n.t("save")),
              ),
              Button(
                { size: "sm", focusId: "load", disabled: busy, onPress: () => transfer(true) },
                Text(() => i18n.t("load")),
              ),
              Button(
                {
                  size: "sm",
                  focusId: "language",
                  onPress: () =>
                    app.fork(
                      Effect.promise(() => i18n.setLocale(i18n.locale === "en" ? "zh-CN" : "en")),
                    ),
                },
                Text(() => (i18n.locale === "en" ? "中文" : "EN")),
              ),
            ]),
            Show(
              () => !!feedback(),
              () =>
                Box(
                  {
                    position: "absolute",
                    bottom: 104,
                    paddingX: 12,
                    paddingY: 6,
                    radius: 12,
                    background: "#163843ee",
                  },
                  Text(() => i18n.t(feedback() ?? "wait"), { color: "#ffffff", fontSize: 14 }),
                ),
            ),
          ]),
        ];
      }),
    );
  },
};
