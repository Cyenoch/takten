import { defineScreenshotScenario } from "@takten/build/play";
import { recordingFromBytes } from "@takten/replay";
import { route } from "./route";

export default defineScreenshotScenario(async (game) => {
  const path = process.env.SUNSHIFT_REPLAY;
  if (!path) throw new Error("Set SUNSHIFT_REPLAY to the recording created by scripts/record.ts");
  const recording = recordingFromBytes(await Bun.file(path).bytes());
  const patrol = process.env.SUNSHIFT_PATROL === "1";
  let step = 0;
  for (const { steps, keys, shot } of route) {
    for (let i = 0; i < steps; i++) {
      const frame = await game.frames(
        {
          keys: i === 0 ? keys : {},
          keyEvents:
            patrol && step === 0
              ? [
                  { type: "keydown", code: "KeyP" },
                  { type: "keyup", code: "KeyP" },
                ]
              : [],
        },
        1,
      );
      const hash = recording.steps[step++]?.hash;
      if (frame.step !== step || Number.parseInt(frame.hash, 16) !== hash)
        throw new Error(
          "WebView diverged at step " +
            step +
            ", got " +
            frame.hash +
            ", expected " +
            hash?.toString(16),
        );
    }
    if (shot) await game.shot(shot + ".png");
  }
  if (step !== recording.steps.length) throw new Error("Incomplete route");
  await game.uiClick({ label: "Play again" }, 3);
  await game.waitForText("Push up onto the pad", { maxSteps: 3 });
});
