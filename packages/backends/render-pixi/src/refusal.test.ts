import { expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { startGame } from "@takten/build/runtime";
import { buildApp, createApp } from "@takten/core";
import { particlesPlugin } from "@takten/particles";
import {
  Platform,
  WebGL2Error,
  type PlatformApi,
  type StartScreenOptions,
  type StartState,
} from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import { SCENE_DATA_VERSION } from "@takten/scene/runtime";
import { shapesPlugin } from "@takten/shapes";
import { spritePlugin } from "@takten/sprite";
import { tilemapPlugin } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";

import { pixiParticles, pixiRender, pixiShapes, pixiTilemap } from "./index";

function refusingPlatform() {
  const refusal = new WebGL2Error({ platform: "wechat", problem: "system" });
  const platform = headlessForTests();
  const calls = { createWebGL2: 0 };
  const refusing: PlatformApi = Object.assign(Object.create(platform) as PlatformApi, {
    getCanvas: () => ({}) as HTMLCanvasElement,
    createWebGL2() {
      calls.createWebGL2++;
      throw refusal;
    },
  });
  return { refusal, refusing, calls };
}

const configure = () =>
  Effect.succeed(
    createApp()
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(pixiRender())
      .use(shapesPlugin())
      .use(pixiShapes())
      .use(particlesPlugin())
      .use(pixiParticles())
      .use(tilemapPlugin())
      .use(pixiTilemap()),
  );

test("the renderer passes on why the platform has no WebGL2, and asks only once", async () => {
  const { refusal, refusing, calls } = refusingPlatform();
  const failure = await Effect.runPromise(
    configure().pipe(
      Effect.flatMap(buildApp),
      Effect.scoped,
      Effect.provideService(Platform, refusing),
    ),
  ).catch((error: unknown) => error);
  expect(failure).toBe(refusal);
  expect(calls.createWebGL2).toBe(1);
});

test("a game that cannot draw tells the player why, and cleaning up does not hide the reason", async () => {
  const { refusal, refusing } = refusingPlatform();
  const file = "a.scene";
  const scene = { formatVersion: SCENE_DATA_VERSION, file, fields: {}, entities: [] } as const;
  const start = { documents: { [file]: scene }, startScene: file, names: {} };
  const shown: StartState[] = [];
  const screen = {
    texts: { oldSystem: "Update the system" } as StartScreenOptions["texts"],
    show: (state: StartState) => void shown.push(state),
    takeOver() {},
  };
  const failure = await Effect.runPromise(
    startGame({ inputs: [], configure }, start, screen).pipe(
      Effect.scoped,
      Effect.provideService(Platform, refusing),
    ),
  ).catch((error: unknown) => error);
  expect(failure).toBe(refusal);
  expect(shown.at(-1)).toEqual({
    status: "failed",
    problem: { reason: "graphics", text: "Update the system" },
  });
});
