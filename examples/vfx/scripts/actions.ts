import { defineScreenshotScenario } from "@takten/build/play";

export default defineScreenshotScenario(async (game) => {
  async function press(code: string, steps: number) {
    await game.frames({ keys: { [code]: true } }, 1);
    await game.frames({ keys: { [code]: false } }, steps);
  }
  await game.frames({}, 6);
  for (const [i, name] of ["vortex", "blade", "chain", "well", "break"].entries()) {
    await press("Digit" + (i + 2), 4);
    await press("Space", [52, 18, 14, 45, 14][i]!);
    await game.shot(name + ".png");
    if (name === "vortex") {
      await press("ShiftLeft", 67);
      await press("KeyF", 12);
      await game.shot("combined.png");
      await press("KeyV", 12);
      await game.shot("cooling.png");
    }
    if (name === "blade") await press("KeyX", 2);
    if (name === "chain") {
      await press("KeyP", 6);
      await game.shot("branch.png");
    }
  }
  await game.waitForText("Guardian defeated", { maxSteps: 3 });
  await game.uiClick({ label: "Reset" });
  await game.waitForText("Guardian   6 / 6", { maxSteps: 5 });
  await game.shot("restart.png");
});
