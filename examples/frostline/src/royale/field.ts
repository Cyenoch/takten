import { Read } from "@takten/ecs";
import { Model3D, ModelAnimation3D } from "@takten/graphics3d";
import { FRAME_ORDER, type Plugin } from "@takten/core";
import { Transform3D } from "@takten/transform";
import { onSceneEnter, presentationOf } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { installBots } from "./bots";
import { packageSystem } from "./carePackage";
import { Deployment, royaleLayout, Source } from "./layout";
import { Match, Ring } from "./match";
import { stockValley } from "./loot";
import { valleyMap, valleyScene } from "./valley";
export const valleyField: Plugin = {
  name: "valley",
  build(b) {
    b.component(...royaleLayout.components).event(...royaleLayout.events);
    b.system("preUpdate", "valley.packages", packageSystem);
    installBots(b);
    if (b.options.presentationEntities)
      b.presentationFrame(
        "valley.supplies",
        (app) => {
          const { world, presentation } = app;
          const sources = world.query(Read(Source));
          return () =>
            sources.each((id, s) => {
              if (s.kind !== "bin" && s.kind !== "package") return;
              const display = presentationOf(
                app,
                id,
                s.kind === "bin" ? s.key + "-model" : undefined,
              )?.displayed;
              if (!display) return;
              if (s.kind === "package") {
                presentation.setField(display, Model3D, "visible", s.state !== "scheduled");
                presentation.setField(
                  display,
                  Transform3D,
                  "y",
                  s.state === "falling" ? Math.max(0, s.landing - world.tick) * 0.2 : 0,
                );
              } else if (s.state === "open") {
                if (!presentation.has(display, ModelAnimation3D))
                  presentation.add(display, ModelAnimation3D, {
                    clip: "Open",
                    playing: false,
                    mode: "clamp",
                  });
                presentation.setField(
                  display,
                  ModelAnimation3D,
                  "seconds",
                  Math.max(0, world.tick - s.openedAt) / 60,
                );
              }
            });
        },
        FRAME_ORDER.views - 3,
      );
    b.startup((app) => {
      const map = valleyMap(app.get(Tables));
      onSceneEnter(app, ({ file, reason, world, instance, switches }) => {
        if (file !== valleyScene || reason !== "enter") return;
        const match = instance!.entities.get("match")!;
        world.add(match, Match, { id: switches, seed: b.options.seed ?? 1, phase: "active" });
        world.add(match, Deployment);
        world.add(match, Ring);
        stockValley(app, match, map);
      });
    });
  },
};
