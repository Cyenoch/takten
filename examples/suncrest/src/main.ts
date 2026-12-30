import { audio } from "@project/tables";
import { sounds } from "@project/sounds";
import { animationPlugin } from "@takten/animation";
import { visualEffectsPlugin } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { spatialAudio3D } from "@takten/audio/spatial3d";
import { silentAudio } from "@takten/audio-silent";
import type { GameStart } from "@takten/build/runtime";
import { cameraPlugin } from "@takten/camera";
import { createApp, type AppOptions } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { inputPlugin } from "@takten/input";
import { particlesPlugin } from "@takten/particles";
import { Physics3D } from "@takten/physics3d";
import { network as valleyNetwork, type ValleyClient } from "./royale/network";
import { prepareValley } from "./royale/prepare";
import { valleyPeer } from "./royale/peer";
import { valleyPresentation } from "./royale/display";
import { valleyField } from "./royale/field";
import { orders } from "./royale/orders";
import { entrants } from "./royale/match";
import { playable } from "./royale/play";
import { localPlayer } from "./royale/player";
import { valleyTerrain } from "./royale/valley";
import { spatialSimulation } from "./simulation";
import { Platform } from "@takten/platform";
import { headlessRender } from "@takten/render";
import { pixiRender, pixiText, pixiUi } from "@takten/render-pixi";
import { scenesPlugin } from "@takten/scene/runtime";
import { spritePlugin } from "@takten/sprite";
import { textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import { uiPlugin } from "@takten/ui";
import { Effect } from "effect";
import { theme } from "./theme";
import { matchInput } from "./royale/movementBindings";
import { controls } from "./input";
import { layers } from "./layers";
import { mix } from "./mix";
import { soundBank } from "./royale/soundscape";
import { speakers } from "./speakers";
import { OperatorAim, operatorControls } from "./models";
import { subpackages } from "@project/subpackages";
import type { WorldJoinOptions } from "@takten/net";

import type { Entry } from "./royale/roster";
export { client } from "./royale/network";
export { network as predictedWorld } from "./royale/network";
export const multiplayer = Effect.fn("Suncrest.multiplayer")(function* () {
  const platform = yield* Platform;
  yield* platform.loadSubpackage("multiplayer");
  return subpackages.multiplayer;
});
export const inputs = [controls.resource, orders.resource];
export const startupSubpackages = ["valley", "models", "audio"];

export const configure = Effect.fn("Suncrest.configure")(function* (
  options: AppOptions,
  start: GameStart,
  room?: {
    options: WorldJoinOptions | "paired" | "online";
    onValley?: (view: ValleyClient) => void;
    render?: "inspection";
  },
  mode?: Entry | "field",
) {
  const platform = yield* Platform;
  const headless = platform.name === "headless";
  const inspect = headless || room?.render === "inspection";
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
  const base = createApp({
    maxEntities: 4096,
    presentationEntities: 8192,
    deterministic: true,
    rollback: true,
    ...options,
    ...(room && {
      deterministic: false,
      rollback: false,
      stepRate: valleyNetwork.profile.stepRate,
    }),
  })
    .use(scenesPlugin)
    .use(transformPlugin)
    .use(assetsPlugin)
    .use(spritePlugin)
    .use(cameraPlugin);

  const simulation = spatialSimulation(base, start.navigation3D!.valley!, {
    capacity: entrants,
    frontier: 4096,
    suffix: 4096,
  });
  const cast = entrants + 1;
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
    .use(room ? valleyNetwork.plugin : valleyField)
    .use(orders.plugin)
    .use(graphics3D({ storage: "presentation", terrain: valleyTerrain }))
    .presentationComponent(OperatorAim)
    .use(particlesPlugin({ platform }))
    .use(visualEffectsPlugin({ platform, spatial: spatialEffects }))
    .use(
      animationPlugin({
        readText: platform.fetchText,
        presentationClock: "scaled",
        modelControls: operatorControls,
        capacity: {
          AnimationLayerState3D: cast * 2,
          AnimationStateMachine: cast * 3,
          AnimationOneShot: cast,
          SocketAttachment3D: cast * 4,
        },
      }),
    )
    .use(
      inspect
        ? headlessRender({ platform, layers })
        : pixiRender({ layers, spatialPicking: room?.options !== "paired" }),
    )
    .use(textPlugin(inspect ? {} : { platform }))
    .use(ui)
    .use(inputPlugin(controls, matchInput(ui.input, platform.input)));
  if (!room && mode !== "field")
    builder.use(playable(mode)).use(localPlayer).use(valleyPresentation(platform));
  if (!inspect) builder.use(pixiText()).use(pixiUi()).use(prepareValley(platform));
  if (room) return builder.use(valleyPeer(platform, room.options, room.onValley));
  return builder;
});

/** Use with the authenticated transport returned by the room admission flow. */
export function configureRoom(options: WorldJoinOptions, onValley?: (view: ValleyClient) => void) {
  return (app: AppOptions, start: GameStart) => configure(app, start, { options, onValley });
}
export function configureOffline(mode: Entry) {
  return (app: AppOptions, start: GameStart) => configure(app, start, undefined, mode);
}
export const configureField = (options: AppOptions, start: GameStart) =>
  configure(options, start, undefined, "field");
