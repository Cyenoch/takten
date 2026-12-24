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

  const flame = light();
  const horizon = light();
  const sparks = Array.from({ length: 64 }, light);
  let seconds = 0;
  app.ticker.add(({ deltaMS }) => {
    seconds += deltaMS / 1000;
    const snow = host.dataset.game === "frostline";
    flame.visible = horizon.visible = !snow;
    flame.tint = horizon.tint = 0xffbb51;
    const x = 1216;
    const y = 425;
    flame.position.set(x, y);
    flame.scale.set(1.6 + 0.15 * detSin(5 * seconds) + 0.09 * detSin(11 * seconds));
    flame.alpha = 0.68 + 0.14 * detSin(7 * seconds);
    horizon.position.set(970, 282);
    horizon.scale.set(4.2, 1.3);
    horizon.alpha = 0.28 + 0.16 * detSin(seconds * 1.7);

    for (const [i, spark] of sparks.entries()) {
      const near = i < 16;
      const depth = near ? 1 : ((i % 5) + 1) / 5;
      const phase = (i * 0.618 + seconds * (near ? 0.33 : 0.05 + 0.045 * depth)) % 1;
      const sway = detSin(i + seconds * depth) * 24 * depth;
      spark.alpha = detSin(phase * Math.PI) * (0.8 + 0.2 * detSin(i + seconds * 3));
      spark.scale.set(0.09 + depth * 0.2);
      spark.tint = snow ? 0xd5efff : 0xffbc56;
      if (snow) {
        spark.scale.set(0.045 + depth * 0.12);
        spark.position.set(((i * 283 + phase * 370) % 1792) - 60 + sway, phase * 1010 - 32);
      } else if (near) {
        spark.position.set(x + phase * sway, y - phase * (92 + i * 4));
      } else {
        spark.position.set(
          390 + ((i * 283) % 1240) + sway,
          840 - ((i * 97) % 340) - phase * 280 * depth,
        );
      }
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
