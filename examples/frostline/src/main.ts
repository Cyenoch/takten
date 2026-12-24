import { perception3DPlugin } from "@takten/ai/spatial";
import { animationPlugin } from "@takten/animation";
import { visualEffectsPlugin } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { Assets, assetsPlugin } from "@takten/assets";
import { AudioMixer, audioPlugin, type MixerSnapshot } from "@takten/audio";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { silentAudio } from "@takten/audio-silent";
import type { GameStart } from "@takten/build/runtime";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions, FRAME_ORDER } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { inputPlugin } from "@takten/input";
import { detHypot } from "@takten/math";
import { navigation3DPlugin } from "@takten/navigation/spatial";
import { Physics3D, physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform } from "@takten/platform";
import { headlessRender, targetTexture } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { onSceneEnter, scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { Transform3D, transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect, Layer } from "effect";
import { Detonated, entrants, relay, relayEntity } from "./state";
import { icons } from "./equipment";
import { hud } from "./hud";
import { theme } from "./menus";
import { controls } from "./input";
import { ShotViews } from "./hits";
import { layers } from "./layers";
import { mix } from "./mix";
import { battle } from "./rules";
import { speakers } from "./speakers";
import { stage } from "./stage";

export const inputs = [controls.resource, ShotViews];

export const configure = Effect.fn("Frostline.configure")(function* (
  options: AppOptions,
  start: GameStart,
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const map = start.navigation3D?.relay;
  if (!map) throw new Error(relay + " requires the relay navigation surface");
  const ui = uiPlugin({
    platform,
    theme,
    navigation: { back: ["Escape", "KeyP"], pad: { confirm: [0, 9], back: [1, 8] } },
    scale: ({ width, height }) =>
      Math.min(
        1.35,
        Math.max(0.84, height / 734),
        Math.max(1, width) / 800,
        Math.max(1, height) / 450,
      ),
  });
  const builder = createApp({
    maxEntities: 1280,
    presentationEntities: 1536,
    deterministic: true,
    rollback: true,
    ...options,
  })
    .layer(
      Layer.effectDiscard(
        Effect.forEach(["valley", "models", "audio"], (name) => platform.loadSubpackage(name), {
          concurrency: "unbounded",
          discard: true,
        }),
      ),
    )
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin)
    .use(
      physics3dPlugin({
        backend: rapierPhysics3d(),
        motors: true,
        settings: { gravityY: -18, substeps: 1 },
      }),
    )
    .use(navigation3DPlugin(map, { capacity: entrants, starts: 8, expansions: 224, frontier: 512 }))
    .use(perception3DPlugin({ rays: 32, hearing: 24, queue: 64 }))
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        spatial3D: spatialAudio3D,
        buses: mix,
        sounds: {
          "rifle-a.wav": {
            others: ["rifle-b.wav"],
            pitch: [0.96, 1.04],
            volume: [0.94, 1],
            maxConcurrent: 6,
          },
          "scatter.wav": { pitch: [0.95, 1.04], volume: [0.95, 1], maxConcurrent: 4 },
          "marksman.wav": { pitch: [0.97, 1.03], volume: [0.96, 1], maxConcurrent: 3 },
          "burst.wav": { pitch: [0.94, 1.05], maxConcurrent: 3 },
          "powder-a.wav": {
            others: [
              "powder-b.wav",
              "powder-c.wav",
              "powder-d.wav",
              "powder-e.wav",
              "powder-f.wav",
              "powder-g.wav",
            ],
            pitch: [0.96, 1.025],
            volume: [0.88, 1],
            maxConcurrent: 2,
          },
          "step.wav": {
            others: ["snow-b.wav", "snow-c.wav", "snow-d.wav", "snow-e.wav", "snow-f.wav"],
            pitch: [0.94, 1.035],
            volume: [0.86, 1],
            maxConcurrent: 6,
          },
          "hit.wav": { others: ["hit-b.wav"], pitch: [0.97, 1.045], maxConcurrent: 3 },
          "swap.wav": { maxConcurrent: 1, cooldown: 0.09, pitch: [0.96, 1.02] },
          "supply.wav": { cooldown: 0.14 },
          "wound.wav": { cooldown: 0.14 },
        },
        obstruction: { spatial: Physics3D },
      }),
    )
    .use(battle)
    .use(graphics3D({ storage: "presentation" }))
    .use(visualEffectsPlugin({ platform, spatial: spatialEffects }))
    .use(
      animationPlugin({
        readText: platform.fetchText,
        presentationClock: "scaled",
        capacity: {
          AnimationPlayer: entrants,
          AnimationStateMachine: entrants,
          AnimationOneShot: entrants,
          SocketAttachment3D: entrants * 2,
        },
      }),
    )
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(controls, ui.input));
  if (!headless) builder.use(pixiText()).use(pixiUi());
  let scene: ReturnType<typeof stage> | undefined;
  let concussion: MixerSnapshot | undefined;
  let concussionLeft = 0;
  builder.startup((app) => {
    if (!headless) {
      const assets = app.get(Assets);
      for (const image of ["sector.jpg", ...Object.values(icons)] as const) {
        assets.texture(image);
      }
    }
    const mixer = app.get(AudioMixer);
    mixer.setVolume(mix.music, 0.12);
    mixer.setVolume(mix.weapons, 0.64);
    mixer.setVolume(mix.feedback, 0.76);
    mixer.setDucking(mix.music, mix.weapons, { volume: 0.58, attack: 0.05, release: 0.45 });
    mixer.setDucking(mix.weapons, mix.feedback, { volume: 0.72, attack: 0.018, release: 0.12 });
    mixer.setDucking(mix.gear, mix.feedback, { volume: 0.5, attack: 0.015, release: 0.2 });
    void mixer.playMusic("wind.wav", { crossfade: 1 });
    const clearConcussion = (fade = 0.25) => {
      concussion?.leave(fade);
      concussion = undefined;
      concussionLeft = 0;
    };
    app.onTimelineSeek(() => clearConcussion(0.05));
    app.onceEvent(
      Detonated,
      (ev) => `concussion:${ev.id}`,
      (ev) => {
        if (!scene) return;
        const player = relayEntity(app.world, "player");
        const px = app.world.getField(player, Transform3D, "x");
        const pz = app.world.getField(player, Transform3D, "z");
        const dist = detHypot(ev.x - px, ev.z - pz);
        if (dist > 8.5) return;
        const severity = 1 - dist / 8.5;
        concussion?.leave(0.05);
        concussion = mixer.enter(
          {
            sfx: { lowpass: Math.round(1450 - 800 * severity) },
            music: { volume: 0.45, lowpass: 620 },
          },
          0.035,
        );
        concussionLeft = 0.28 + 0.32 * severity;
      },
    );
    onSceneEnter(app, ({ file, context }) => {
      if (file !== relay) return;
      clearConcussion(0.05);
      const portrait = targetTexture(app.get(Assets), "loadout");
      const overlay = hud(app, platform, portrait);
      context.onCleanup(overlay.unmount);
      scene = stage(app, context, platform, overlay.panel, portrait);
      context.onCleanup(() => {
        clearConcussion(0.05);
        scene = undefined;
      });
    });
  });
  builder.presentationFrame(
    "relay.operators",
    () => (frame) => {
      if (concussionLeft > 0) {
        concussionLeft = Math.max(0, concussionLeft - frame.realDt);
        if (concussionLeft === 0) {
          concussion?.leave(0.45);
          concussion = undefined;
        }
      }
      scene?.draw(frame);
    },
    FRAME_ORDER.views - 3,
  );
  builder.presentationFrame(
    "relay.attachments",
    () => (frame) => scene?.attachments(frame),
    FRAME_ORDER.views - 1,
  );
  return builder;
});
