import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.shot("spawn.png");
  await game.frames({ keys: { KeyD: true } }, 34);
  await game.shot("open.png");
  await game.frames({ keys: { KeyD: true } }, 94);
  await game.shot("treasure.png");
});
