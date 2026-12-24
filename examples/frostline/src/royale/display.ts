import { AudioSource3D, AudioListener3D } from "@takten/audio/spatial3d";
import { AudioMixer } from "@takten/audio";
import { Camera3D } from "@takten/camera";
import { FRAME_ORDER, type App, type FrameInfo, type Plugin } from "@takten/core";
import { type EntityId } from "@takten/ecs";
import { Environment3D, Fog3D, Light3D, Model3D, VisibilityRange3D } from "@takten/graphics3d";
import { detCos, detSin, detHypot, v2 } from "@takten/math";
import { Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render, targetTexture } from "@takten/render";
import { onSceneEnter, presentationPart, type SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { Transform3D } from "@takten/transform";
import { fieldMask } from "../layers";
import { mix } from "../mix";
import { models, yaw } from "../models";
import { operators } from "../operators";
import { valleyWeather } from "../weather";
import { carrierMap } from "./carrier";
import { occupancy, observer } from "./compound";
import { Action, Motion, OperatorView } from "./control";
import { combatEffects } from "./feedback";
import { playerHud } from "./interface";
import { Deployment } from "./layout";
import { Match, Ring } from "./match";
import { movementEffects } from "./trails";
import { valleyMap, valleyScene } from "./valley";
import { stormWall } from "./wall";

import { scenery } from "./scenery";
export function viewFocus(
  app: App,
  map: ReturnType<typeof valleyMap>,
  actor: EntityId,
  span: number,
) {
  const at = app.world.get(actor, Transform3D);
  const half = app.get(Physics3D).character(actor)?.halfHeight ?? 0.38;
  const { groups } = occupancy(map, { ...at, y: at.y - half - 0.44 });
  if (!groups) return;
  return {
    at: { world: "game" as const, entity: actor },
    groups,
    radiusPixels: (app.get(Render).size.height * 6) / span,
    fadeSeconds: 0.1,
  };
}
export function display(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  match: EntityId,
  player: EntityId,
  clock = () => app.world.tick,
  leave?: () => void,
) {
  const sim = app.world,
    view = models(app, context);
  const { world, node, assets } = view;
  const render = app.get(Render),
    physics = app.get(Physics3D);
  const map = valleyMap(app.get(Tables));
  const wall = stormWall(app, context, match);
  const scene = scenery(app, context, view, map);
  const camera = node({ y: 410, qx: -Math.SQRT1_2, qw: Math.SQRT1_2 });
  world.add(camera, Camera3D, {
    projection: "orthographic",
    height: 528,
    near: 0.1,
    far: 900,
    layerMask: fieldMask,
    clearColor: 0xaad6ee,
  });
  world.add(camera, Environment3D, { toneMapping: "neutral", exposure: 1, shadows: true });
  world.add(camera, Fog3D, { color: 0xb8dbed, density: 0.003, start: 440 });
  const weather = platform.name === "headless" ? undefined : valleyWeather(view, camera);
  const listener = node({});
  world.add(listener, AudioListener3D);
  const ship = view.model("carrier.voxel", { y: 200 });
  world.add(ship, VisibilityRange3D, {
    base: assets.asset("model3d", "carrier-far.voxel"),
    deviation: 2.8,
    tolerance: 6,
    minimumDistance: 90,
    shadowFar: 45,
  });
  const team = operators(app, view, targetTexture(assets, "loadout"), player);
  const trails = movementEffects(app, context, team, view);
  const combat = combatEffects(app, context, team, trails.batches + 1);
  const mixer = app.get(AudioMixer);
  const hum = node({}),
    rescue = node({});
  world.add(hum, AudioSource3D, {
    sound: assets.asset("sound", "ring-hum.wav"),
    playing: false,
    bus: mix.storm,
    volume: 0.3,
    maxDistance: 35,
  });
  world.add(rescue, AudioSource3D, {
    sound: assets.asset("sound", "revive.wav"),
    playing: false,
    bus: mix.gear,
    volume: 0.6,
    maxDistance: 12,
  });
  const reviveSound = assets.asset("sound", "revive.wav"),
    recoverSound = assets.asset("sound", "recovery-charge.wav");
  const input = playerHud(
    app,
    context,
    platform,
    match,
    player,
    {
      onStormWarning: () => {
        mixer.play(assets.asset("sound", "ring-tick.wav"), { bus: mix.feedback });
      },
      onHitCue: (kind) => {
        mixer.play(
          assets.asset(
            "sound",
            kind === "headshot"
              ? "headshot.wav"
              : kind === "shield_break"
                ? "shield-break.wav"
                : "hit.wav",
          ),
          { bus: mix.feedback },
        );
      },
    },
    clock,
    leave,
  );
  const key = { world: "presentation" as const, entity: camera, seat: 0 };
  context.onCleanup(() => {
    if (render.spatial.kind === "rendered") render.spatial.setCutaway(key, undefined);
  });
  let visible = (_x: number, _z: number, _y?: number) => false;
  function draw(frame: FrameInfo) {
    const overview = presentationPart(app, context.instance!, "overview");
    if (overview) world.setField(overview, Camera3D, "active", false);
    const actor = observer(sim, match, player);
    const at = sim.get(actor, Transform3D),
      motion = sim.get(actor, Motion),
      sight = sim.get(actor, OperatorView);
    const aboard = motion.phase === "aboard";
    const clearance = aboard ? 200 : Math.max(0, at.y - map.elevation(at.z));
    const altitude = v2.clamp((clearance - 5) / 175, 0, 1);
    const blend = altitude * altitude * (3 - 2 * altitude);
    const span = v2.lerpScalar(sight.sightHeight, 528, blend);
    const pitch = v2.lerpScalar(1.08, Math.PI * 0.5, blend),
      heading = sight.heading * (1 - blend);
    const distance = v2.lerpScalar(39, 410, blend);
    const dx = detSin(heading),
      dz = detCos(heading);
    const reach = sight.reach;
    const cos = detCos(motion.yaw),
      sin = detSin(motion.yaw);
    const lead = sight.sightHeight * 0.16;
    const x = (at.x - sin * lead) * (1 - blend),
      z = (at.z - cos * lead) * (1 - blend);
    const y = at.y * (1 - blend);
    world.set(camera, Transform3D, {
      x: x + dx * distance * detCos(pitch),
      y: y + distance * detSin(pitch),
      z: z + dz * distance * detCos(pitch),
      qx: -detSin(pitch / 2) * detCos(heading / 2),
      qy: detSin(heading / 2) * detCos(pitch / 2),
      qz: detSin(heading / 2) * detSin(pitch / 2),
      qw: detCos(pitch / 2) * detCos(heading / 2),
    });
    world.set(camera, Camera3D, { height: span, far: distance + span + 110 });
    world.set(camera, Fog3D, { start: distance + span * 0.12, density: 0.012 - blend * 0.01 });
    const sun = presentationPart(app, context.instance!, "sun");
    if (sun) {
      world.set(sun, Transform3D, { x, y: y + 35, z: z + 10 });
      world.set(sun, Light3D, {
        castShadow: clearance < 120,
        shadowSize: 45,
        shadowFar: 90,
        shadowNear: 0.1,
      });
    }
    if (render.spatial.kind === "rendered")
      render.spatial.setCutaway(key, aboard ? undefined : viewFocus(app, map, actor, span));
    const dep = sim.get(match, Deployment);
    world.setField(ship, Model3D, "visible", dep.route !== "pending" && clock() <= dep.arrival);
    if (dep.route !== "pending") {
      const pose = carrierMap(dep, clock());
      world.set(ship, Transform3D, { x: pose.x, y: pose.y, z: pose.z, ...yaw(pose.yaw) });
    }
    visible = (x, z, height = at.y) => {
      const ax = x - at.x,
        az = z - at.z,
        ay = height - at.y;
      const planar = detHypot(ax, az),
        d = detHypot(planar, ay);
      if (aboard || d > reach) return false;
      if (planar > 3.25 && -sin * ax - cos * az < planar * detCos((sight.cone * Math.PI) / 360))
        return false;
      return !d || !physics.occluded(at, { x: ax, y: ay, z: az }, d, { layers: 1 });
    };
    scene(visible, clearance >= 180);
    team.draw({ elapsed: clock() }, visible, frame, false);
    combat(visible);
    wall(clock());
    world.set(listener, Transform3D, { x: at.x, y: at.y, z: at.z, ...yaw(motion.yaw) });
    const action = sim.getField(actor, Action, "kind");
    world.set(rescue, Transform3D, { x: at.x, y: at.y, z: at.z });
    world.set(rescue, AudioSource3D, {
      playing: action === "recovering" || action === "reviving",
      sound: action === "recovering" ? recoverSound : reviveSound,
    });
    const ring = sim.get(match, Ring);
    const rx = at.x - ring.centerX,
      rz = at.z - ring.centerZ,
      r = detHypot(rx, rz);
    weather?.(clock(), ring.phase === "pending" ? 0 : ring.phase === "final" ? 1 : r - ring.radius);
    world.set(hum, Transform3D, {
      x: ring.centerX + (r ? rx / r : 1) * ring.radius,
      y: at.y,
      z: ring.centerZ + (r ? rz / r : 0) * ring.radius,
    });
    world.setField(hum, AudioSource3D, "playing", ring.phase !== "pending" && ring.radius > 0);
  }
  return {
    input,
    draw,
    attachments(frame: FrameInfo) {
      team.trail(frame.dt);
      trails.draw(frame, visible);
    },
  };
}
export function valleyPresentation(platform: PlatformApi): Plugin {
  return {
    name: "royale.presentation",
    build(b) {
      let scene: ReturnType<typeof display> | undefined;
      b.startup((app) => {
        onSceneEnter(app, ({ file, context, instance }) => {
          if (file !== valleyScene) return;
          const match = instance!.entities.get("match")!;
          scene = display(app, context, platform, match, app.world.get(match, Match).roster[0]!);
          context.onCleanup(() => {
            scene = undefined;
          });
        });
      });
      b.beforeStep("royale.orders", () => () => scene?.input());
      b.presentationFrame(
        "royale.draw",
        () => (frame) => scene?.draw(frame),
        FRAME_ORDER.views - 3,
      );
      b.presentationFrame(
        "royale.attachments",
        () => (frame) => scene?.attachments(frame),
        FRAME_ORDER.views - 1,
      );
    },
  };
}
