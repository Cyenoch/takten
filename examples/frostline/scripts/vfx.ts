import { defineScreenshotScenario } from "@takten/build/play";

// Seed 42, solo deployment through the playable entry.
export default defineScreenshotScenario(async (game) => {
  await game.frames({ keys: { Enter: true } }, 202);
  await game.shot("carrier.png");
  await game.frames({ keys: { Enter: false, Space: true, KeyX: true } }, 60);
  await game.shot("dive.png");
  await game.frames({ keys: { Space: false } }, 540);
  await game.shot("ground.png");
});
