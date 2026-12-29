import { assertSpatialPlayhead } from "@takten/animation";
import { MIX_RATE, type OfflineMix, type MixOnset } from "@takten/audio-webaudio";
import { bytesToBase64, suspendInputHooks } from "@takten/replay";
import { Schema } from "effect";

import type { GameRun } from "./gameRun";
import { settlePicture } from "./settlePicture";

const positive = Schema.Natural.check(Schema.isGreaterThan(0));
export const movieTiming = Schema.Struct({
  file: Schema.NonEmptyString,
  stepRate: positive.check(Schema.isLessThanOrEqualTo(240)),
  steps: positive,
  samples: positive.check(Schema.isLessThanOrEqualTo(MIX_RATE * 600)),
});
export type MovieTiming = typeof movieTiming.Type;

export interface MovieSound {
  readonly samples: number;
  readonly peak: number;
  readonly onsets: readonly MixOnset[];
}

/** A movie is a forward play session, including steps between consecutive pictures. */
export function moviePlayback(
  run: Pick<GameRun, "app" | "frame">,
  timing: MovieTiming,
  mix: OfflineMix,
  load: () => Promise<void>,
) {
  const { app } = run;
  if (app.stepIndex !== 0) throw new Error("[movie] expected step 0, got step " + app.stepIndex);
  assertSpatialPlayhead(app, timing.file, timing.stepRate);
  app.onDispose(suspendInputHooks(app));
  // Sample the completed step and its current pose. A cold glyph upload can require more draws.
  app.setStepper((elapsed) => {
    if (elapsed === 0) return { steps: 0, alpha: 1 };
    app.step();
    return { steps: 1, alpha: 1 };
  });
  let audio: Awaited<ReturnType<OfflineMix["finish"]>> | undefined;
  const redraw = () => app.frame(0);
  return {
    async advance(target: number) {
      if (!Number.isInteger(target) || target < app.stepIndex || target >= timing.steps) {
        throw new RangeError(
          `[movie] step ${target} outside ${app.stepIndex}..${timing.steps - 1}`,
        );
      }
      if (target === 0) {
        await load();
        await document.fonts.ready;
        redraw();
      }
      while (app.stepIndex < target) {
        const step = app.stepIndex + 1;
        await mix.advance(step);
        run.frame();
        if (app.stepIndex !== step) throw new Error(`[movie] game did not reach step ${step}`);
        assertSpatialPlayhead(app, timing.file, timing.stepRate);
        if (step < target) await load();
      }
      await settlePicture(app, document.fonts, load, redraw);
      assertSpatialPlayhead(app, timing.file, timing.stepRate);
    },
    async finish(): Promise<MovieSound> {
      audio = await mix.finish();
      const { left, right, onsets } = audio;
      let peak = 0;
      for (let i = 0; i < left.length; i++) {
        peak = Math.max(peak, Math.abs(left[i]!), Math.abs(right[i]!));
      }
      if (!Number.isFinite(peak)) throw new Error("[movie] invalid samples in stereo mix");
      return { samples: left.length, peak, onsets };
    },
    pcm(offset: number) {
      if (!audio) throw new Error("[movie] finish the mix before reading samples");
      const end = Math.min(offset + MIX_RATE, audio.left.length);
      const interleaved = new Float32Array((end - offset) * 2);
      for (let i = offset; i < end; i++) {
        interleaved[(i - offset) * 2] = audio.left[i]!;
        interleaved[(i - offset) * 2 + 1] = audio.right[i]!;
      }
      return bytesToBase64(new Uint8Array(interleaved.buffer));
    },
  };
}
