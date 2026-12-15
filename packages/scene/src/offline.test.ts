import { expect, spyOn, test } from "bun:test";

import { defineComponent, u32 } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { downloadError } from "@takten/platform";
import { Headless, headlessPlatform } from "@takten/platform/headless";
import { Transform2D, transformPlugin } from "@takten/transform";
import { Duration, Effect } from "effect";
import { TestClock } from "effect/testing";

import { ComponentRegistry, buildScene, parseDocument } from "./index";
import {
  currentScene,
  enterScene,
  prepareScene,
  provideScenes,
  requestScene,
  scenesPlugin,
} from "./runtime";

const Look = defineComponent("OfflineLook", { picture: u32(0) });
const Ground = defineComponent("OfflineGround", { map: u32(0) });
const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Look, { fields: { picture: { asset: "texture", inSteps: false } } })
  .register(Ground, { fields: { map: { asset: "map", inSteps: true } } });

const HALL = "hall.scene";
const CAVE = "cave.scene";
const files = {
  [HALL]: { entities: {} },
  [CAVE]: {
    entities: {
      water: { Transform2D: {}, OfflineLook: { picture: "water.png" } },
      ground: { Transform2D: {}, OfflineGround: { map: "cave.map" } },
    },
  },
};
const documents = new Map(
  Object.entries(files).map(([file, raw]) => [
    file,
    parseDocument(JSON.stringify(raw), file, registry),
  ]),
);

/** A game in the hall whose files come from a network that the test switches off and on. */
const start = Effect.gen(function* () {
  const platform = yield* Headless;
  const network = { online: true };
  const app = yield* buildApp(
    createApp({ maxEntities: 16 })
      .use(scenesPlugin)
      .use(transformPlugin)
      .use(assetsPlugin)
      .component(Look, Ground),
  );
  const assets = app.get(Assets);
  for (const kind of ["texture", "map"]) {
    assets.setLoader(kind, {
      load: (path) =>
        Effect.gen(function* () {
          if (!network.online) {
            return yield* downloadError("network", "no answer");
          }
          // The picture is there at once, and the map is still on its way when the network goes.
          if (kind === "map") yield* Effect.sleep("500 millis");
          if (!network.online) {
            return yield* downloadError("network", "the connection broke");
          }
          return path;
        }),
      unload() {},
    });
  }
  const scenes = [HALL, CAVE].map((file) => buildScene(file, { documents, registry }));
  provideScenes(app, scenes, { resolveAsset: assets.byPath });
  enterScene(app.world, HALL);
  const play = (seconds: number) =>
    Effect.gen(function* () {
      for (let frame = 0; frame < seconds * 60; frame++) {
        yield* TestClock.adjust(Duration.millis(1000 / 60));
        app.frame(1 / 60);
        yield* Effect.yieldNow;
      }
    });
  return { app, assets, network, platform, play };
});

test.each([
  ["and the device says when it is back", true],
  ["and nothing says when it is back", false],
])(
  "the network is lost for 10 s in the middle of the next room, %s: the game goes on, and then the switch works",
  async (_, tells) => {
    const logs = [spyOn(console, "error"), spyOn(console, "warn")];
    for (const log of logs) log.mockImplementation(() => {});
    try {
      await runTest(
        Effect.gen(function* () {
          const { app, assets, network, platform, play } = yield* start;
          let prepared = "no";
          yield* prepareScene(app, CAVE).pipe(
            Effect.match({
              onFailure: (error) => {
                prepared = error.message;
              },
              onSuccess: () => {
                prepared = "yes";
              },
            }),
            Effect.forkScoped,
          );
          yield* play(0.2);
          network.online = false;
          yield* play(5);
          const missing = assets.failures();
          expect(missing.map(({ path, state }) => [path, state])).toEqual([
            ["cave.map", "retrying"],
          ]);
          expect(missing[0]?.since).toBeWithin(400, 600);

          // The simulation never waits, and a switch is refused before anything changes.
          const { stepIndex } = app;
          yield* play(5);
          expect(app.stepIndex - stepIndex).toBeWithin(299, 302);
          requestScene(app.world, CAVE);
          expect(() => app.step()).toThrow(
            /cannot switch to cave\.scene without "cave\.map" \(.*(the connection broke|no answer)/,
          );
          expect([currentScene(app.world).file, prepared]).toEqual([HALL, "no"]);

          network.online = true;
          if (tells) platform.goOnline();
          requestScene(app.world, HALL);
          yield* play(tells ? 1 : 8);
          expect([prepared, assets.failures()]).toEqual(["yes", []]);
          requestScene(app.world, CAVE);
          yield* play(0.1);
          expect(currentScene(app.world).file).toBe(CAVE);
        }),
        headlessPlatform(),
      );
    } finally {
      for (const log of logs) log.mockRestore();
    }
  },
);
