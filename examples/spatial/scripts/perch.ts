import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.frames({}, 10);
  await game.shot("watch.png");
  await game.frames({ keys: { Digit2: true } }, 12);
  await game.shot("flutter.png");
  await game.frames({ keys: { Digit2: false } }, 26);
  await game.shot("flight.png");
  await game.frames({}, 12);
  await game.shot("landing.png");
  await game.frames({ keys: { KeyR: true } }, 2);
  await game.waitForText("0 / 10 caught", { maxSteps: 3 });
});
