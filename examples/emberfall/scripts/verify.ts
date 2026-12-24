import { defineScreenshotScenario } from "@takten/build/play";

// Run on the Pixi backend so both the initial glyph pin and the first damage labels are exercised.
export default defineScreenshotScenario(async (game) => {
  const { width, height } = game.size;
  await game.frames({}, 45);
  await game.shot(width + "-start.png");
  const stick = { pointerType: "touch", id: 1, x: 64, y: height - 80 } as const;
  await game.frames({ pointer: [{ ...stick, type: "down" }] }, 1);
  await game.frames({ pointer: [{ ...stick, type: "move", y: stick.y - 84, buttons: 1 }] }, 32);
  await game.shot(width + "-touch.png");
  await game.frames(
    { pointer: [{ type: "down", pointerType: "touch", id: 2, x: width - 64, y: height - 68 }] },
    2,
  );
  await game.frames({ pointer: [{ ...stick, type: "up" }] }, 6);
  await game.waitForText(/1\s*\/\s*3/, { maxSteps: 5 });
  await game.shot(width + "-pulse.png");
  await game.frames({}, 64);
  await game.shot(width + "-damage.png");
});
