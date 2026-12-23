import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.frames({}, 7);
  await game.shot("rest.png");
  await game.frames({ tap: { x: 532, y: 360 } }, 2);
  await game.waitForText("Guardian   5 / 6", { maxSteps: 2 });
  await game.shot("left.png");
  await game.frames({}, 12);
  await game.shot("front.png");
  await game.frames({ keys: { KeyD: true } }, 1);
  await game.frames({ keys: { KeyD: false } }, 12);
  await game.frames({ tap: { x: 680, y: 243 } }, 2);
  await game.waitForText("Guardian   4 / 6", { maxSteps: 2 });
  await game.shot("above.png");
  await game.frames({}, 6);
  await game.shot("overlap.png");
  await game.waitForText("Guardian   4 / 6", { maxSteps: 2 });
  await game.frames({}, 49);
  await game.shot("settled.png");
  for (const [code, name] of [
    ["KeyL", "rim"],
    ["KeyI", "refraction"],
    ["KeyO", "caustics"],
    ["KeyG", "curtain"],
    ["KeyC", "composite"],
  ] as const) {
    await game.uiClick({ label: "Reset" });
    await game.waitForText("Guardian   6 / 6", { maxSteps: 5 });
    await game.frames({ keys: { [code]: true } }, 6);
    await game.frames({ keys: { [code]: false }, tap: { x: 532, y: 360 } }, 1);
    await game.frames({}, 13);
    await game.waitForText("Guardian   5 / 6", { maxSteps: 2 });
    await game.shot(name + ".png");
  }
  await game.uiClick({ label: "Reset" });
  await game.waitForText("Guardian   6 / 6", { maxSteps: 4 });
});
