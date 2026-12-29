import type { App } from "@takten/core";
import { Render } from "@takten/render";

/** Present the current step after loading, including models first requested during its live draw. */
export async function settlePicture(
  app: App,
  fonts: { readonly ready: Promise<unknown> },
  load: () => Promise<void>,
  redraw: () => void,
) {
  const render = app.tryGet(Render);
  const step = app.stepIndex;
  await load();
  await fonts.ready;
  // The renderer spreads glyphs and model uploads over several draws. A pending file
  // belongs to Assets, so even a renderer reporting no pending work needs the first redraw.
  const maxDraws = 600;
  for (let draw = 0; draw < maxDraws; draw++) {
    redraw();
    await load();
    await fonts.ready;
    if (app.stepIndex !== step) throw new Error(`[run] step changed while drawing step ${step}`);
    if (!render?.pending) return;
  }
  throw new Error(`[run] the picture at step ${step} is not complete after ${maxDraws} frames`);
}
