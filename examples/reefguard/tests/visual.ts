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
  await game.waitForText("Reef saved", { maxSteps: 1 });
});
