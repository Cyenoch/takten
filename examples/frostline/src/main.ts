import { audio } from "@project/tables";
import { sounds } from "@project/sounds";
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
import { Physics3D } from "@takten/physics3d";
import { network as valleyNetwork, type ValleyClient } from "./royale/network";
import { prepareValley } from "./royale/prepare";
import { valleyPeer } from "./royale/peer";
import { valleyPresentation } from "./royale/display";
import { valleyField } from "./royale/field";
import { orders } from "./royale/orders";
import { playable } from "./royale/play";
import { localPlayer } from "./royale/player";
import { relaySimulation, spatialSimulation } from "./simulation";
import { Platform } from "@takten/platform";
import { headlessRender, targetTexture } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { onSceneEnter, scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { Transform3D, transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { Detonated, entrants, relay, relayEntity } from "./state";
import { icons } from "./equipment";
import { theme } from "./theme";
import { matchInput } from "./royale/movementBindings";
import { controls } from "./input";
import { ShotViews } from "./hits";
import { layers } from "./layers";
import { mix } from "./mix";
import { soundBank } from "./royale/soundscape";
import { battle } from "./rules";
import { speakers } from "./speakers";
import { Cover3D, OperatorAim, operatorControls } from "./models";
import { subpackages } from "@project/subpackages";
import { roomClient, type RelayClient } from "./roomClient";
import { world as predicted } from "./online";
import type { WorldJoinOptions } from "@takten/net";

import type { Entry } from "./royale/roster";
export { client } from "./royale/network";
export { network as predictedWorld } from "./royale/network";
export const multiplayer = Effect.fn("Frostline.multiplayer")(function* () {
  const platform = yield* Platform;
  yield* platform.loadSubpackage("multiplayer");
  return subpackages.multiplayer;
});
export const inputs = [controls.resource, ShotViews, orders.resource];
export const startupSubpackages = ["valley", "models", "audio"];

export const configure = Effect.fn("Frostline.configure")(function* (
  options: AppOptions,
  start: GameStart,
  room?: {
    options: WorldJoinOptions | "paired" | "online";
    ready?: (view: RelayClient) => void;
    onValley?: (view: ValleyClient) => void;
  },
  mode?: Entry | "field",
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  if (!room && !mode && platform.name === "web" && typeof location !== "undefined") {
    const query = new URLSearchParams(location.search);
    if (
      process.env.NODE_ENV === "development" &&
      location.pathname.startsWith("/_engine/room-dev/peer/")
    )
      room = { options: "paired" };
    else if (query.has("online")) room = { options: "online" };
    else if (query.has("duos")) mode = query.has("no-fill") ? "duos_no_fill" : "duos";
  }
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
  const valley = start.scene !== relay;
  const base = createApp({
    maxEntities: valley ? 4096 : 1280,
    presentationEntities: 4096,
    deterministic: true,
    rollback: true,
    ...options,
    ...(room && {
      deterministic: false,
      rollback: false,
      stepRate: (valley ? valleyNetwork : predicted).profile.stepRate,
    }),
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin);

  const simulation = valley
    ? spatialSimulation(base, start.navigation3D!.valley!, {
        capacity: entrants,
        frontier: 4096,
        suffix: 4096,
      })
    : relaySimulation(base, start);
  if (valley) simulation.resource(ShotViews);
  const builder = simulation
    .use(
      audioPlugin({
        backend: headless ? silentAudio() : speakers(),
        spatial3D: spatialAudio3D,
        buses: mix,
        ...soundBank(audio.ids),
        // Keep the authored balance, using the importer timings on decoders that retain MP3 padding.
        levels: Object.fromEntries(
          Object.entries(sounds).map(([path, info]) => [path, { ...info, gain: 1 }]),
        ),
        obstruction: { spatial: Physics3D },
      }),
    )
    .use(
      valley
        ? room
          ? valleyNetwork.plugin
          : valleyField
        : battle(room ? "client" : "menu", undefined, mode === "field" ? undefined : mode),
    )
    .use(orders.plugin)
    .use(graphics3D({ storage: "presentation" }))
    .presentationComponent(Cover3D, OperatorAim)
    .use(visualEffectsPlugin({ platform, spatial: spatialEffects }))
    .use(
      animationPlugin({
        readText: platform.fetchText,
        presentationClock: "scaled",
        modelControls: operatorControls,
        capacity: {
          AnimationLayerState3D: entrants * 2,
          AnimationStateMachine: entrants * 3,
          AnimationOneShot: entrants,
          SocketAttachment3D: entrants * 3,
        },
      }),
    )
    .use(headless ? headlessRender({ platform, layers }) : pixiRender({ layers }))
    .use(textPlugin(headless ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(controls, valley ? matchInput(ui.input, platform.input) : ui.input));
  if (valley && !room && mode !== "field")
    builder.use(playable(mode)).use(localPlayer).use(valleyPresentation(platform));
  if (!headless) builder.use(pixiText()).use(pixiUi());
  if (valley && !headless) builder.use(prepareValley(platform));
  if (room && valley) return builder.use(valleyPeer(platform, room.options, room.onValley));
  if (room)
    return builder.use(predicted.plugin).use(roomClient(platform, room.options, room.ready));
  if (valley) return builder;
  let scene: ReturnType<typeof subpackages.models.stage> | undefined;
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
    void mixer.playMusic("wind-rush.wav", { crossfade: 1 });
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
      scene = subpackages.models.stage(app, context, platform, portrait);
      context.onCleanup(() => {
        clearConcussion(0.05);
        scene = undefined;
      });
    });
  });
  builder.presentationFrame(
    "relay.soundscape",
    () => (frame) => scene?.listen(frame),
    FRAME_ORDER.views + 3,
  );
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

/** Use with the authenticated transport returned by the room admission flow. */
export function configureRoom(options: WorldJoinOptions, onValley?: (view: ValleyClient) => void) {
  return (app: AppOptions, start: GameStart) => configure(app, start, { options, onValley });
}
export function configureRelayRoom(options: WorldJoinOptions, ready?: (view: RelayClient) => void) {
  return (app: AppOptions, start: GameStart) => configure(app, start, { options, ready });
}

export function configureOffline(mode: Entry) {
  return (app: AppOptions, start: GameStart) => configure(app, start, undefined, mode);
}
export const configureField = (options: AppOptions, start: GameStart) =>
  configure(options, start, undefined, "field");
