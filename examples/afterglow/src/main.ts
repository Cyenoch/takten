import {
  DISSOLVE_SHADER,
  DISTORTION_SHADER,
  HIT_SHADER,
  OUTLINE_SHADER,
  STRIKE_SHADER,
} from "@project/shaders.gen";
import {
  VisualEffects,
  visualEffectsPlugin,
  type VfxInspection,
  type VfxShader,
} from "@takten/animation/vfx";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp, FRAME_ORDER, type AppOptions } from "@takten/core";
import { spatialParticles, type SpatialBurst } from "@takten/particles/spatial";
import { Particles, particlesPlugin } from "@takten/particles";
import { Platform } from "@takten/platform";
import { Render, headlessRender, type QualityTier } from "@takten/render";
import { pixiParticles, pixiRender, pixiText } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { setText, Text2D, textPlugin } from "@takten/text";
import { addTransform, Transform2D, transformPlugin } from "@takten/transform";
import { Effect } from "effect";
import { file, gate, layers, options, plugins } from "./gate";
import { embers, particleEffects } from "./recipes";
import { flight, Flight } from "./flight";

export const inputs = [];
export const includedEffects = [file];
const tiers: QualityTier[] = ["low", "medium", "high"];
const outputs = [
  "first-sparks",
  "second-sparks",
  "first-ribbon",
  "second-ribbon",
  ...gate.contributions,
];
const commands = ["KeyR", "Space", "KeyQ", "KeyL", "KeyS", "KeyV", "KeyC", "KeyM", "KeyB"];

export const configure = Effect.fn("Afterglow.configure")(function* (optionsIn: AppOptions) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const query =
    platform.name === "web" && typeof location !== "undefined"
      ? new URLSearchParams(location.search)
      : undefined;
  const builder = createApp({
    maxEntities: 24,
    presentationEntities: 256,
    deterministic: true,
    rollback: true,
    ...optionsIn,
  })
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(flight);
  for (const plugin of plugins) builder.use(plugin);
  builder
    .use(
      headless
        ? headlessRender({ platform, layers })
        : pixiRender(
            platform.name === "web" && !query?.has("webgl2")
              ? { layers, backend: "webgpu", fallback: "webgl2" }
              : { layers },
          ),
    )
    .use(
      particlesPlugin({
        platform,
        effects: particleEffects,
        spatial: spatialParticles({ embers }),
      }),
    )
    .use(visualEffectsPlugin({ platform }))
    .use(textPlugin(headless ? {} : { platform }));
  if (!headless) builder.use(pixiParticles()).use(pixiText());
  return builder.presentationFrame(
    "afterglow.sample",
    (app) => {
      const render = app.get(Render);
      const assets = app.get(Assets);
      const effects = app.get(VisualEffects);
      const handle = assets.asset("vfx", file);
      const shaders = new Map<string, VfxShader>(
        [DISSOLVE_SHADER, DISTORTION_SHADER, HIT_SHADER, OUTLINE_SHADER, STRIKE_SHADER].map(
          (shader) => [shader.name, shader],
        ),
      );
      const draw = gate.mount(app);
      const world = app.presentation;
      const labels = Array.from({ length: commands.length + 1 }, () => {
        const id = world.spawn();
        addTransform(world, id);
        world.add(id, Text2D, {
          size: 15,
          bold: true,
          color: 0xe3faf9,
          layer: layers.index("hud"),
        });
        return id;
      });
      world.flush();
      const settings: Record<string, boolean | number> = {};
      if (query?.has("overload")) settings.load = 50;
      if (query?.has("correct")) settings.second = false;
      if (query?.has("single")) settings.split = false;
      const profile = tiers.find((t) => t === query?.get("tier"));
      if (profile) render.setQuality(profile);
      const at = Number(query?.get("at") ?? 0);
      let ticks: number | undefined;
      let held = !!query?.has("at");
      let solo = -1;
      let muted = new Set<string>();
      let play: VfxInspection | undefined;
      const particles = app.get(Particles);
      const pulse = particles.effect3D("embers");
      const bursts: SpatialBurst[] = [];
      function cancelBurst() {
        for (const burst of bursts) burst.cancel();
        bursts.length = 0;
      }
      function launch() {
        cancelBurst();
        for (const sign of [-1, 1]) {
          bursts.push(particles.burst3D(pulse, { x: sign * 1.95, y: -1.15, z: 0 }, 17 + sign));
        }
      }
      function reset() {
        cancelBurst();
        play?.cancel();
        play = undefined;
      }
      function change(key: string) {
        switch (key) {
          case "KeyB":
            launch();
            return;
          case "KeyR":
            ticks = 0;
            held = false;
            break;
          case "Space":
            held = !held;
            return;
          case "KeyQ":
            render.setQuality(tiers[(tiers.indexOf(render.quality) + 1) % tiers.length]!);
            break;
          case "KeyL":
            settings.load = Number(play?.current.parameters.load) === 50 ? 1 : 50;
            break;
          case "KeyS":
            solo = solo === outputs.length - 1 ? -1 : solo + 1;
            muted = new Set(solo === -1 ? [] : outputs.filter((_, i) => i !== solo));
            return;
          case "KeyV":
            settings.split = !play?.current.parameters.split;
            break;
          case "KeyC":
            settings.second = !play?.current.parameters.second;
            break;
          case "KeyM":
            settings.mirror = !play?.current.parameters.mirror;
            break;
          default:
            return;
        }
        reset();
      }
      app.onDispose(
        platform.input.onEvent((event) => {
          if (event.type === "keydown") change(event.code);
          if (event.type === "pointerdown" && event.y > render.size.height - 55)
            change(commands[Math.floor((event.x / render.size.width) * commands.length)] ?? "");
        }),
      );
      app.onDispose(render.collectStats());
      app.onDispose(reset);
      const previous: string[] = [];
      const flights = app.world.query(Flight);
      let prior = 0;
      app.onTimelineSeek(() => {
        reset();
        prior = 0;
        if (!held) ticks = 0;
      });
      return () => {
        const status = assets.status(handle);
        if (status.state === "failed") throw status.error;
        if (status.state !== "loaded") return;
        if (!play) {
          play = effects.trace(handle, (parameters) => ({ seed: 1, ...options(parameters) }), {
            parameters: settings,
          });
        }
        ticks ??= at >= 0 && at <= play.duration ? at / app.stepDt : 0;
        flights.each((_, state) => {
          const steps = state.laps * state.period + state.tick;
          if (!held) {
            ticks = (ticks! + (steps - prior)) % state.period;
            if (ticks < 0) ticks += state.period;
          }
          prior = steps;
        });
        const time = Math.min(ticks * app.stepDt, play.duration);
        play.sample(time, muted);
        const sample = play.current;
        draw(sample, muted, shaders);
        const p = sample.parameters;
        const { width, height } = render.size;
        const omitted = sample.costs.filter((c) => c.dropped).map((c) => c.id + " " + c.reason);
        const header = [
          platform.name,
          render.backend,
          render.quality,
          time.toFixed(2) + "s",
          render.stats.draws + " draws",
          ...omitted,
        ].join("   ·   ");
        const text = [
          "Replay",
          held ? "Play" : "Hold",
          render.quality,
          "Load ×" + p.load,
          outputs[solo] ?? "Solo",
          p.split ? "2 views" : "1 view",
          p.second ? "2 hits" : "1 hit",
          p.mirror ? "Jade" : "Copper",
          "Burst",
          header,
        ];
        labels.forEach((id, i) => {
          const title = i === commands.length;
          world.set(id, Transform2D, {
            x: title ? width / 2 : (width * (i + 0.5)) / commands.length,
            y: title ? 26 : height - 30,
          });
          world.setField(
            id,
            Text2D,
            "size",
            Math.min(16, width / (title ? 58 : i === 4 ? 98 : 70)),
          );
          if (previous[i] !== text[i]) setText(world, id, text[i]!);
          previous[i] = text[i]!;
        });
      };
    },
    FRAME_ORDER.sockets,
  );
});
