import { defineScreenshotScenario } from "@takten/build/play";

// Seed 42. Shoot west, let the flash clear, then take the armor east of the blue garage.
export default defineScreenshotScenario(async (game) => {
  await game.frames({ keys: { KeyS: true } }, 15);
  await game.frames({ keys: { KeyS: false, KeyA: true, ArrowLeft: true } }, 37);
  await game.waitForText(/^(Eliminated|淘汰对手)$/, { maxSteps: 0 });
  await game.shot("impact.png");
  await game.frames({}, 6);
  await game.shot("opening.png");
  await game.frames({ keys: { KeyA: false, ArrowLeft: false } }, 10);
  await game.shot("spread.png");
  await game.frames({}, 17);
  await game.shot("afterglow.png");
  await game.frames({}, 33);
  await game.shot("expiry.png");
  await game.frames({ keys: { KeyW: true } }, 19);
  await game.frames({ keys: { KeyW: false, KeyD: true } }, 124);
  await game.frames({ keys: { KeyD: false, KeyW: true } }, 58);
  await game.waitForText(/^(Armor restored|护甲已补充)$/, { maxSteps: 0 });
  await game.shot("pickup.png");
});
