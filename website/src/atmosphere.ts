import { detSin } from "@takten/math";
import { Application, Sprite, Texture } from "pixi.js";

// The overlay and both covers share the same artwork coordinates and CSS crop.
export async function atmosphere(host: HTMLElement, signal: AbortSignal) {
  const app = new Application();
  await app.init({
    width: 1672,
    height: 941,
    backgroundAlpha: 0,
    autoStart: false,
    preference: "webgl",
    powerPreference: "low-power",
  });
  if (signal.aborted) {
    app.destroy(true);
    return;
  }
  host.append(app.canvas);
  app.stage.eventMode = "none";
  app.ticker.maxFPS = 30;

  const source = document.createElement("canvas");
  source.width = source.height = 96;
  const ctx = source.getContext("2d")!;
  const halo = ctx.createRadialGradient(48, 48, 0, 48, 48, 48);
  halo.addColorStop(0, "#fff");
  halo.addColorStop(0.12, "#ffffff");
  halo.addColorStop(0.32, "#ffffff55");
  halo.addColorStop(1, "#ffffff00");
  ctx.fillStyle = halo;
  ctx.fillRect(0, 0, 96, 96);
  const texture = Texture.from(source, true);
  function light() {
    return app.stage.addChild(new Sprite({ texture, anchor: 0.5 }));
  }

  const sparks = Array.from({ length: 64 }, light);
  let seconds = 0;
  app.ticker.add(({ deltaMS }) => {
    seconds += deltaMS / 1000;
    for (const [i, spark] of sparks.entries()) {
      const near = i < 16;
      const depth = near ? 1 : ((i % 5) + 1) / 5;
      const phase = (i * 0.618 + seconds * (near ? 0.33 : 0.05 + 0.045 * depth)) % 1;
      const sway = detSin(i + seconds * depth) * 24 * depth;
      spark.alpha = detSin(phase * Math.PI) * (0.8 + 0.2 * detSin(i + seconds * 3));
      spark.tint = 0xd5efff;
      spark.scale.set(0.045 + depth * 0.12);
      spark.position.set(((i * 283 + phase * 370) % 1792) - 60 + sway, phase * 1010 - 32);
    }
  });

  const visibility = new IntersectionObserver(([entry]) => {
    if (entry?.isIntersecting) app.start();
    else app.stop();
  });
  visibility.observe(host);
  signal.addEventListener(
    "abort",
    () => {
      visibility.disconnect();
      app.destroy({ removeView: true, releaseGlobalResources: true }, { children: true });
      texture.destroy(true);
    },
    { once: true },
  );
}
