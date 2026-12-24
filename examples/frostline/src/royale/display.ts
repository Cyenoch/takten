import { motion as motionTable } from "@project/tables";
import { AudioSource3D } from "@takten/audio/spatial3d";
import { createRoyaleSoundscape, spawnStationAcousticZone } from "./soundscape";
import {
  createRoyaleCameraRig,
  type RoyaleCameraView,
  type RoyaleCameraRig,
  type RoyaleCameraInput,
  CARRIER_ALTITUDE,
} from "./cameraBlends";
import { Camera3D, CameraRig3D, LocalCamera } from "@takten/camera";
import { FRAME_ORDER, type App, type FrameInfo, type Plugin } from "@takten/core";
import { type EntityId } from "@takten/ecs";
import { Environment3D, Fog3D, Light3D, Model3D, VisibilityRange3D } from "@takten/graphics3d";
import { detCos, detSin, detHypot } from "@takten/math";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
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
import { Action, Aim, Motion, OperatorView } from "./control";
import { combatEffects } from "./feedback";
import { playerHud } from "./interface";
import { Deployment } from "./layout";
import { Life, Match, Member, Ring, Squad } from "./match";
import { movementEffects } from "./trails";
import { storey, valleyMap, valleyScene } from "./valley";
import { stormWall } from "./wall";

import { scenery } from "./scenery";
export function viewFocus(
  app: App,
  map: ReturnType<typeof valleyMap>,
  actor: EntityId,
  span: number,
) {
  const at = app.world.get(actor, Transform3D);
  const body = app.get(Tables).get(motionTable, "operator");
  const half = app.get(Physics3D).character(actor)?.halfHeight ?? body.standingHalfHeight;
  const { groups } = occupancy(map, { ...at, y: at.y - half - body.radius });
  if (!groups) return;
  return {
    at: { world: "game" as const, entity: actor },
    groups,
    radiusPixels: (app.get(Render).size.height * 6) / span,
    fadeSeconds: 0.1,
  };
}
export function valleyCamera(app: App, context: SceneContext, rig: RoyaleCameraRig) {
  const view = models(app, context);
  const { world, node } = view;
  const local = app.get(LocalCamera);
  const pivot = node({});
  const camera = node({});
  world.add(camera, Camera3D, {
    projection: "orthographic",
    layerMask: fieldMask,
    clearColor: 0xb6d6eb,
  });
  world.add(camera, CameraRig3D, { mode: "orbit", subject: pivot });
  world.add(camera, Environment3D, { toneMapping: "neutral", exposure: 1.03, shadows: true });
  world.add(camera, Fog3D, { color: 0xc4def0 });
  context.onCleanup(() => local.setRange3D(camera, null));
  const render = app.get(Render);
  const map = valleyMap(app.get(Tables));
  const backdrop = map.districts.find((site) => site.id === "relay")!;
  function publish(frame: FrameInfo, view: RoyaleCameraView, input: RoyaleCameraInput) {
    const overview = presentationPart(app, context.instance!, "overview");
    if (overview && world.getField(overview, Camera3D, "active"))
      world.setField(overview, Camera3D, "active", false);
    rig.setView(view);
    const sample = rig.update(frame.realDt, {
      ...input,
      aspect: render.size.width / render.size.height,
    });
    rig.applyToCamera(world, pivot, camera, local);
    world.set(camera, Fog3D, {
      start: sample.range.horizonStart * 0.72,
      density: 0.0014 + sample.range.shadowStrength * 0.0052,
    });
    return sample;
  }
  function lobby(frame: FrameInfo, view: "lobby" | "queue" | "replay") {
    return publish(frame, view, { targetX: backdrop.x, targetY: backdrop.y, targetZ: backdrop.z });
  }
  return { camera, rig, publish, lobby, view, map };
}

export function display(
  app: App,
  context: SceneContext,
  platform: PlatformApi,
  match: EntityId,
  player: EntityId,
  cameraView: ReturnType<typeof valleyCamera>,
  clock = () => app.world.tick,
  leave?: (replay: boolean) => void,
) {
  const sim = app.world,
    view = cameraView.view;
  const { world, node, assets } = view;
  const render = app.get(Render),
    physics = app.get(Physics3D);
  const map = cameraView.map;
  const downward = createHitBuffer3D();
  const body = app.get(Tables).get(motionTable, "operator");
  const wall = stormWall(app, context, match);
  const scene = scenery(app, context, view, map);
  const { camera, rig } = cameraView;
  const weather = platform.name === "headless" ? undefined : valleyWeather(view, camera);
  const zones = map.districts.map(({ x, y, z }) =>
    spawnStationAcousticZone(world, { x, y: y + storey, z }),
  );
  context.onCleanup(() => {
    for (const zone of zones) world.destroyImmediate(zone);
  });
  const sound = createRoyaleSoundscape(app, context, {
    listener: player,
    assets,
    indoorCheck: (at) => !!occupancy(map, at).groups,
  });
  const ship = view.model("carrier.voxel", { y: 200 });
  world.add(ship, VisibilityRange3D, {
    base: assets.asset("model3d", "carrier-far.voxel"),
    deviation: 2.8,
    tolerance: 6,
    minimumDistance: 90,
    shadowFar: 45,
  });
  const team = operators(app, view, player);
  const trails = movementEffects(app, context, team, view);
  const combat = combatEffects(app, context, team, trails.batches + 1, player);
  const rescue = node({});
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
      onStormWarning: () => sound.playAlert("ringTick"),
    },
    clock,
    leave,
    rig.triggerAction,
  );
  const key = { world: "presentation" as const, entity: camera, seat: 0 };
  context.onCleanup(() => {
    if (render.spatial.kind === "rendered") render.spatial.setCutaway(key, undefined);
  });
  let visible = (_x: number, _z: number, _y?: number) => false;
  function draw(frame: FrameInfo) {
    const actor = observer(sim, match, player);
    const at = sim.get(actor, Transform3D),
      motion = sim.get(actor, Motion),
      sight = sim.get(actor, OperatorView);
    const aboard = motion.phase === "aboard";
    const ground = map.elevation(at.z);
    const airborne = motion.phase === "descending" || motion.phase === "braking";
    const crouched =
      motion.phase === "crouching" || motion.phase === "sliding" || motion.phase === "crawling";
    const half =
      physics.character(actor)?.halfHeight ??
      (crouched ? body.crouchedHalfHeight : body.standingHalfHeight);
    const altitude =
      airborne && physics.rayFirst(at, { x: 0, y: -1, z: 0 }, 512, downward, { layers: 1 })
        ? downward.distance
        : at.y - ground;
    const clearance = aboard ? CARRIER_ALTITUDE : Math.max(0, altitude - half - body.radius);
    const reach = sight.reach;
    const cos = detCos(motion.yaw),
      sin = detSin(motion.yaw);
    const aim = sim.get(actor, Aim);
    const action = sim.getField(actor, Action, "kind");
    const squad = sim.getField(player, Member, "squad");
    const stage = sim.getField(match, Match, "phase");
    function viewName(): RoyaleCameraView {
      if (rig.view === "replay" && !rig.sample.replayReady) return "replay";
      if (stage === "selecting") return "lobby";
      if (stage === "results" || (squad && sim.getField(squad, Squad, "status") !== "competing"))
        return "summary";
      if (stage !== "carrier" && stage !== "active") return "queue";
      if (actor !== player) return "spectator";
      if (sim.getField(actor, Life, "phase") === "downed") return "knock";
      if (action === "recovering" || action === "reviving") return "revive";
      switch (motion.phase) {
        case "aboard":
          return "carrier";
        case "descending":
          return "dive";
        case "braking":
          return "brake";
        case "touchdown":
          return "landing";
        default:
          return "combat";
      }
    }
    const view = viewName();
    if (view === "dive" && rig.view === "carrier") rig.triggerAction("launch");
    const sample =
      view === "replay" || view === "lobby" || view === "queue"
        ? cameraView.lobby(frame, view)
        : cameraView.publish(frame, view, {
            targetX: aboard ? 0 : at.x,
            targetY: aboard ? CARRIER_ALTITUDE / 2 : at.y - half - body.radius,
            targetZ: aboard ? 0 : at.z,
            yaw: aboard ? 0 : sight.heading,
            clearance,
            velocityX: motion.travelX,
            velocityZ: motion.travelZ,
            bank: motion.bank,
            crouched,
            adsBlend: aim.blend,
            adsHeight: sight.sightHeight,
            adsReach: reach,
            aimX: -sin,
            aimZ: -cos,
            ...(aim.target && { aimPointX: aim.endX, aimPointZ: aim.endZ }),
            groundY: ground,
          });
    const { focusX: x, focusY: y, focusZ: z, height: span } = sample;
    const sun = presentationPart(app, context.instance!, "sun");
    if (sun) {
      world.set(sun, Transform3D, { x: x + 14.5, y: y + 40.6, z: z + 25.3 });
      world.set(sun, Light3D, {
        castShadow: sample.range.shadowStrength > 0,
        shadowSize: 45,
        shadowFar: 110,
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
    team.draw(clock(), visible, frame);
    combat(visible);
    wall(clock());
    sound.setListener(actor);
    sound.update(frame, {
      ...rig.listenerPose(0, actor),
      x: at.x,
      y: at.y + half + body.radius - 0.15,
      z: at.z,
    });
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
      const rig = createRoyaleCameraRig();
      b.startup((app) => {
        onSceneEnter(app, ({ file, context, instance }) => {
          if (file !== valleyScene) return;
          const match = instance!.entities.get("match")!;
          const camera = valleyCamera(app, context, rig);
          scene = display(
            app,
            context,
            platform,
            match,
            app.world.get(match, Match).roster[0]!,
            camera,
          );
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
