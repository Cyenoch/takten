import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  await game.frames({}, 10);
  await game.shot("clearing.png");
  // At 1280 × 720 this hits the stone itself, below the projected UI button.
  await game.frames({ tap: { x: 872, y: 313 } }, 1);
  await game.waitForText("1 / 10 caught", { maxSteps: 80 });
  await game.shot("caught.png");
  await game.frames({}, 12);
  await game.shot("cheer.png");
  for (let score = 2; score <= 10; score++) {
    const { entities } = await game.entities({ ids: ["fox"], limit: 1 });
    const { gold } = entities[0]!.components.Hunt as { gold: number };
    await game.uiClick({ label: "Stone " + gold });
    await game.waitForText(score + " / 10 caught", { maxSteps: 60, stepFrames: 5 });
  }
  await game.waitForText("All caught!");
  await game.frames({}, 15);
  await game.shot("won.png");
  await game.uiClick({ label: "Play again" });
  await game.waitForText(/^0 \/ 10 caught$/, { maxSteps: 3 });
  await game.shot("restart.png");
});
