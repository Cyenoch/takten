import { defineScreenshotScenario } from "@takten/build/play";
import { route } from "./route";
export default defineScreenshotScenario(async (game) => {
  for (const [steps, actions, file] of route) {
    await game.frames({ actions }, steps);
    if (!file) continue;
    const { diagnostic, step, backend } = await game.measure(false);
    if (diagnostic.captureError) throw new Error(diagnostic.captureError);
    const { draws, targetBytes } = diagnostic.stats;
    if (!draws || draws > 32 || targetBytes > 4 * 1024 * 1024)
      throw new Error(file + " exceeded its render budget " + JSON.stringify(diagnostic.stats));
    process.stderr.write(
      JSON.stringify({ file, step, backend, draws, targetBytes, gpuMs: diagnostic.gpuMs ?? null }) +
        "\n",
    );
    await game.shot(file + ".png");
  }
  await game.uiClick({ focusId: "save" });
  await game.waitForText(/Saved|已保存/);
  await game.frames({ keys: { KeyR: true } }, 2);
  await game.frames({ keys: { KeyR: false } }, 2);
  await game.uiClick({ focusId: "load" });
  await game.waitForText(/Loaded|已读取/);
  await game.waitForText(/Fleet supplied|船队已备齐/);
  const wasEnglish = JSON.stringify(await game.uiTree()).includes("Fleet supplied");
  await game.uiClick({ focusId: "language" });
  await game.waitForText(wasEnglish ? "船队已备齐" : "Fleet supplied");
  await game.frames({}, 30);
  await game.shot("reopened.png");
});
