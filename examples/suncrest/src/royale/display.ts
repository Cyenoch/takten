import { motion as motionTable } from "@project/tables";
import { AudioSource3D } from "@takten/audio/spatial3d";
import { Camera3D, CameraRig3D, CameraShake, LocalCamera } from "@takten/camera";
import { FRAME_ORDER, ROLLBACK_WINDOW, type App, type FrameInfo, type Plugin } from "@takten/core";
import { type EntityId } from "@takten/ecs";
import { Model3D, VisibilityRange3D } from "@takten/graphics3d";
import { LiveInput } from "@takten/input";
import { detCos, detHypot, detSin, wrapAngle } from "@takten/math";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import type { PlatformApi } from "@takten/platform";
import { Render } from "@takten/render";
import { onSceneEnter, presentationPart, type SceneContext } from "@takten/scene/runtime";
import { Tables } from "@takten/tables";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { fieldMask } from "../layers";
import { mix } from "../mix";
import { models, yaw } from "../models";
import { LOBBY_STAGE_ANCHOR, operatorAnimations, operators } from "../operators";
import { valleyWeather } from "../weather";
import { installAtmosphere } from "./atmosphere";
import {
  CARRIER_ALTITUDE,
  COMBAT_FOV_DEG,
  createRoyaleCameraRig,
  resolveSpringArmOcclusion,
  SHOULDER_ORIGIN_Y,
  type PublishedCameraSample,
  type RoyaleCameraInput,
  type RoyaleCameraRig,
  type RoyaleCameraView,
} from "./cameraBlends";
import { carrierMap } from "./carrier";
import { occupancy, observer } from "./compound";
import { Touchdown } from "./contact";
import { Action, Aim, Intent, Motion, OperatorView } from "./control";
import { Damage, Detonation, Outcome } from "./events";
import { combatEffects } from "./feedback";
import { playerHud } from "./interface";
import { Deployment } from "./layout";
import { selectedLegend, selectionStage } from "./legends";
import { Life, Match, Member, Ring, Squad } from "./match";
import { addLiveLookDelta, clearLiveLook, sampleLiveLook } from "./player";
import { scenery } from "./scenery";
import { createRoyaleSoundscape, spawnStationAcousticZone } from "./soundscape";
import { movementEffects } from "./trails";
import { storey, valleyMap, valleyScene } from "./valley";
import { stormWall } from "./wall";

const correction = { tolerance: ROLLBACK_WINDOW - 1 } as const;
export const ACTOR_HORIZON_METRES = 260;

/** 3D actor horizon check: avoids waist-height ray/cone culling that makes distant or partially-covered bots blink. */
export function actorWithinHorizon(
  originX: number,
  originY: number,
  originZ: number,
  x: number,
  y: number,
  z: number,
  maxDistance = ACTOR_HORIZON_METRES,
): boolean {
  const ax = x - originX;
  const ay = y - originY;
  const az = z - originZ;
  return ax * ax + ay * ay + az * az <= maxDistance * maxDistance;
}

export function viewFocus(
  app: App,
  map: ReturnType<typeof valleyMap>,
  actor: EntityId,
  spanOrSample:
    | number
    | Pick<
        PublishedCameraSample,
        "projection" | "fovY" | "distance" | "eyeX" | "eyeY" | "eyeZ" | "height"
      >,
  alpha = 1,
) {
  const at =
    alpha < 1
      ? (() => {
          const pose = sampleTransform3D(app.world, actor, alpha);
          return { x: pose.m03, y: pose.m13, z: pose.m23 };
        })()
      : app.world.get(actor, Transform3D);
  const body = app.get(Tables).get(motionTable, "operator");
  const half = app.get(Physics3D).character(actor)?.halfHeight ?? body.standingHalfHeight;
  const { groups } = occupancy(map, { ...at, y: at.y - half - body.radius });
  if (!groups) return;
  let span: number;
  if (typeof spanOrSample === "number") {
    span = spanOrSample;
  } else if (spanOrSample.projection === "perspective") {
    const dist = Math.max(
      0.5,
      detHypot(
        detHypot(at.x - spanOrSample.eyeX, at.z - spanOrSample.eyeZ),
        at.y - spanOrSample.eyeY,
      ),
    );
    span = Math.max(
      1,
      2 * (detSin(spanOrSample.fovY * 0.5) / detCos(spanOrSample.fovY * 0.5)) * dist,
    );
  } else {
    span = Math.max(1, spanOrSample.height);
  }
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
  const local = app.get(LocalCamera).presentation;
  local.visualShake = { offsetDegrees: 1.2, rollDegrees: 1.0 };
  const pivot = node({});
  const camera = node({});
  world.add(camera, Camera3D, {
    projection: "perspective",
    fovY: (COMBAT_FOV_DEG * Math.PI) / 180,
    layerMask: fieldMask,
    clearColor: 0xb6d6eb,
  });
  local.show(camera);
  world.add(camera, CameraRig3D, { mode: "orbit", subject: pivot });
  if (app.presentationComponents.has(CameraShake.name)) {
    world.add(camera, CameraShake, {
      decay: 3.4,
      maxOffset: 0.36,
      maxRotation: 0.024,
      frequency: 14,
      depthMetres: 4,
      maxDolly: 0.14,
      maxYaw: 0.018,
      maxPitch: 0.024,
    });
  }
  const sun = context.instance ? presentationPart(app, context.instance, "sun") : undefined;
  const hemisphere = context.instance ? presentationPart(app, context.instance, "sky") : undefined;
  const atmosphere = installAtmosphere(world, camera, { sun, hemisphere }, { assets: view.assets });
  context.onCleanup(() => {
    if (local.camera === camera) local.show(null);
    local.setRange3D(camera, null);
    local.visualShake = undefined;
    atmosphere.dispose();
  });

  const render = app.get(Render);
  const map = valleyMap(app.get(Tables));
  const stageGroundY = map.elevation(LOBBY_STAGE_ANCHOR.x, LOBBY_STAGE_ANCHOR.z);
  let lobbyPhase = 0;
  let lastLegend = selectedLegend.peek();
  let legendFocusRemaining = 0;

  function publish(frame: FrameInfo, viewName: RoyaleCameraView, input: RoyaleCameraInput) {
    scene.bindParts();
    rig.setView(viewName);
    const sample = rig.update(frame.realDt, {
      ...input,
      aspect: render.size.width / Math.max(1, render.size.height),
    });
    // The queue only frames the stage. Keep its shadow volume and cull the distant valley.
    const queued = viewName === "queue";
    rig.applyToCamera(world, pivot, camera, queued ? undefined : local);
    if (queued) {
      const { shadowDistance, shadowFadeStart } = sample.range;
      local.setRange3D(camera, {
        ...sample.range,
        far: shadowDistance,
        horizonStart: shadowFadeStart,
        horizonEnd: shadowDistance,
      });
    }
    atmosphere.update({
      focusX: sample.focusX,
      focusY: sample.focusY,
      focusZ: sample.focusZ,
      clearance: input.clearance ?? 0,
      shadowStrength: viewName === "selecting" ? 1 : sample.range.shadowStrength,
      fogStart: viewName === "selecting" ? 16 : sample.range.horizonStart * 0.72,
      fogDensity: viewName === "selecting" ? 0.0044 : 0.0014 + sample.range.shadowStrength * 0.0026,
    });
    return sample;
  }

  function lobby(frame: FrameInfo, viewName: "lobby" | "selecting" | "queue" | "replay") {
    const activeLegend = selectedLegend.peek();
    if (activeLegend !== lastLegend) {
      lastLegend = activeLegend;
      legendFocusRemaining = 2.4;
    } else if (legendFocusRemaining > 0) {
      legendFocusRemaining = Math.max(0, legendFocusRemaining - frame.realDt);
    }
    const stageMode = selectionStage.peek();
    lobbyPhase = wrapAngle(lobbyPhase + frame.realDt * (viewName === "selecting" ? 0.28 : 0.45));
    const lobbyYaw =
      viewName === "selecting"
        ? wrapAngle(LOBBY_STAGE_ANCHOR.yaw + Math.PI - 0.38 + detSin(lobbyPhase) * 0.05)
        : wrapAngle(LOBBY_STAGE_ANCHOR.yaw + Math.PI + detSin(lobbyPhase) * 0.12);
    return publish(frame, viewName, {
      targetX: LOBBY_STAGE_ANCHOR.x,
      targetY: stageGroundY,
      targetZ: LOBBY_STAGE_ANCHOR.z,
      yaw: lobbyYaw,
      groundY: stageGroundY,
      lobbyFocus: viewName === "queue" || stageMode === "locked" || legendFocusRemaining > 0,
    });
  }

  const scene = scenery(app, context, view, map);
  const animations = operatorAnimations(app, view);
  return { camera, rig, publish, lobby, view, map, animations, scene };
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
    physics = app.get(Physics3D),
    live = app.get(LiveInput),
    localCamera = app.get(LocalCamera).presentation;
  const map = cameraView.map;
  const downward = createHitBuffer3D();
  const armHit = createHitBuffer3D();
  const armOut = { x: 0, y: 0, z: 0 };
  const body = app.get(Tables).get(motionTable, "operator");
  const wall = stormWall(app, context, match);
  const { camera, rig, scene } = cameraView;
  const weather = valleyWeather(view, camera);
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
  const team = operators(app, view, player, cameraView.animations);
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

  let shoulderSign: 1 | -1 = 1;
  let pointerLocked = false;
  let capturePending = false;
  let disposed = false;

  const canCapturePointer = () => {
    const stage = sim.getField(match, Match, "phase");
    if (stage !== "carrier" && stage !== "active") return false;
    const squad = sim.getField(player, Member, "squad");
    if (!squad || sim.getField(squad, Squad, "status") !== "competing") return false;
    if (sim.getField(player, Intent, "captured")) return false;
    return true;
  };

  context.onCleanup(
    platform.input.onEvent((event) => {
      if (event.type === "capture") {
        pointerLocked = event.captured;
        capturePending = false;
        if (!event.captured) clearLiveLook(sim);
      } else if (event.type === "blur") {
        clearLiveLook(sim);
      } else if (
        event.type === "pointermove" &&
        event.pointerType === "mouse" &&
        pointerLocked &&
        canCapturePointer()
      ) {
        if ((event.dx || event.dy) && sim.isAlive(player) && sim.has(player, OperatorView)) {
          addLiveLookDelta(
            sim,
            player,
            event.dx ?? 0,
            event.dy ?? 0,
            sim.getField(player, OperatorView, "sightHeight"),
          );
        }
      } else if (
        event.type === "pointerdown" &&
        event.pointerType === "mouse" &&
        !pointerLocked &&
        !capturePending &&
        canCapturePointer()
      ) {
        capturePending = true;
        // Run directly under app.forkEngine (without Effect.forkIn) so Effect.callback executes
        // synchronously inside the active DOM pointerdown user-gesture stack.
        app.forkEngine(
          platform.input.capturePointer().pipe(
            Effect.tap((access) =>
              Effect.sync(() => {
                if (disposed || (access === "granted" && !canCapturePointer())) {
                  platform.input.releasePointer();
                  pointerLocked = false;
                  clearLiveLook(sim);
                  return;
                }
                if (access === "granted") pointerLocked = true;
              }),
            ),
            Effect.ensuring(
              Effect.sync(() => {
                capturePending = false;
              }),
            ),
          ),
        );
      }
    }),
  );
  if (typeof document !== "undefined") {
    const suppressContextMenu = (event: Event) => {
      if (canCapturePointer() || pointerLocked) event.preventDefault();
    };
    document.addEventListener("contextmenu", suppressContextMenu);
    context.onCleanup(() => document.removeEventListener("contextmenu", suppressContextMenu));
  }
  context.onCleanup(() => {
    disposed = true;
    clearLiveLook(sim);
    if (pointerLocked) platform.input.releasePointer();
  });

  // Wire CameraShake & LocalCamera impulses once per event (rollback-safe).
  const camTarget = { world: "presentation" as const, entity: camera, seat: 0 };
  const playerActorId = () =>
    sim.isAlive(player) && sim.has(player, Member) ? sim.getField(player, Member, "actor") : -1;
  const impulse = (
    trauma: number,
    kick: { readonly x: number; readonly y: number; readonly z: number },
    roll = 0,
  ) => {
    localCamera.impulse3D({
      target: camTarget,
      trauma,
      kick,
      roll,
      clock: "real",
    });
  };
  context.onCleanup(
    app.onceEvent(
      Outcome,
      (e) => [e.match, e.actor, e.life, e.generation, e.sequence, e.kind].join("/"),
      (e) => {
        if (e.kind !== "shot" || e.actor !== playerActorId()) return;
        const heavy = e.weapon === "summit-bolt" || e.weapon === "breacher" || e.weapon === "rime";
        impulse(
          heavy ? 0.14 : 0.075,
          { x: 0, y: heavy ? 0.025 : 0.012, z: heavy ? 0.08 : 0.04 },
          (e.sequence % 2 ? 1 : -1) * 0.004,
        );
      },
      correction,
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Detonation,
      (e) => [e.match, e.actor, e.life, e.generation, e.sequence].join("/"),
      (e) => {
        if (!sim.isAlive(player) || !sim.has(player, Transform3D)) return;
        const at = sim.get(player, Transform3D);
        const dist = detHypot(detHypot(at.x - e.x, at.z - e.z), at.y - e.y);
        if (dist >= 36) return;
        const scale = 1 - dist / 36;
        impulse(0.55 * scale, { x: 0, y: 0.07 * scale, z: 0.09 * scale }, 0.024 * scale);
      },
      correction,
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Damage,
      (e) =>
        [e.match, e.actor, e.life, e.generation, e.sequence, e.victim, e.victimLife, e.pellet].join(
          "/",
        ),
      (e) => {
        if (e.victim !== playerActorId()) return;
        if (e.shieldBroken) impulse(0.32, { x: 0, y: -0.05, z: 0.06 }, 0.018);
        else if (e.health > 0) impulse(0.16, { x: 0, y: -0.025, z: 0.03 }, 0.008);
      },
      correction,
    ),
  );
  context.onCleanup(
    app.onceEvent(
      Touchdown,
      (e) => [e.actor, e.life, e.launch].join("/"),
      (e) => {
        if (e.actor !== playerActorId()) return;
        impulse(0.15, { x: 0, y: -0.09, z: 0.02 }, 0);
      },
      correction,
    ),
  );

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
  const stageGroundY = map.elevation(LOBBY_STAGE_ANCHOR.x, LOBBY_STAGE_ANCHOR.z);
  let visible = (_x: number, _z: number, _y?: number) => false;
  let actorVisible = (_x: number, _z: number, _y?: number) => false;
  function draw(frame: FrameInfo) {
    const actor = observer(sim, match, player);
    const pose = sampleTransform3D(sim, actor, frame.alpha);
    const at = { x: pose.m03, y: pose.m13, z: pose.m23 };
    const motion = sim.get(actor, Motion),
      sight = sim.get(actor, OperatorView);
    const aboard = motion.phase === "aboard";
    const ground = map.elevation(at.x, at.z);
    const airborne = motion.phase === "descending" || motion.phase === "braking";
    const crouched =
      motion.phase === "crouching" || motion.phase === "sliding" || motion.phase === "crawling";
    const sliding = motion.phase === "sliding";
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

    if (pointerLocked && !canCapturePointer()) {
      platform.input.releasePointer();
      pointerLocked = false;
      clearLiveLook(sim);
    }
    const { heading: liveHeading, pitch: livePitch } = sampleLiveLook(
      sim,
      actor,
      sight.heading,
      sight.pitch,
    );

    if (canCapturePointer() && live.justPressed("shoulderSwap")) {
      shoulderSign = shoulderSign === 1 ? -1 : 1;
    }

    function viewName(): RoyaleCameraView {
      if (rig.view === "replay" && !rig.sample.replayReady) return "replay";
      if (stage === "selecting") return selectionStage.peek() === "lobby" ? "lobby" : "selecting";
      if (stage === "loading") return selectionStage.peek() === "locked" ? "selecting" : "queue";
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

    const dep = sim.get(match, Deployment);
    const shipPose = dep.route !== "pending" ? carrierMap(dep, clock()) : undefined;
    const footY = at.y - half - body.radius;
    const shoulderOriginY = footY + SHOULDER_ORIGIN_Y;
    const canResolveArm = !aboard && !airborne && physics.stepIndex !== undefined;

    const sample =
      view === "replay" || view === "lobby" || view === "selecting" || view === "queue"
        ? cameraView.lobby(frame, view)
        : cameraView.publish(frame, view, {
            targetX: aboard && shipPose ? shipPose.x : aboard ? 0 : at.x,
            targetY: aboard && shipPose ? shipPose.y : aboard ? CARRIER_ALTITUDE : footY,
            targetZ: aboard && shipPose ? shipPose.z : aboard ? 0 : at.z,
            yaw: aboard && shipPose ? shipPose.yaw : aboard ? 0 : liveHeading + sight.recoilYaw,
            aimPitch: aboard ? 0 : livePitch + sight.recoilPitch,
            clearance,
            diveIntensity: motion.pitch / 32767,
            velocityX: motion.travelX,
            velocityZ: motion.travelZ,
            bank: motion.bank,
            crouched,
            sliding,
            climbing: motion.phase === "climbing",
            shoulderSign,
            adsBlend: aim.blend,
            adsHeight: sight.sightHeight,
            adsReach: reach,
            aimX: -sin,
            aimZ: -cos,
            shoulderOriginX: at.x,
            shoulderOriginY,
            shoulderOriginZ: at.z,
            groundY: aboard ? undefined : ground,
            ...(canResolveArm && {
              resolveArm: (ox, oy, oz, ex, ey, ez) =>
                resolveSpringArmOcclusion(
                  physics,
                  armHit,
                  { x: ox, y: oy, z: oz },
                  { x: ex, y: ey, z: ez },
                  actor,
                  map.elevation,
                  0.18,
                  armOut,
                ),
            }),
          });

    team.drawLobbyHero(
      view === "lobby" || view === "selecting" || view === "queue"
        ? {
            x: LOBBY_STAGE_ANCHOR.x,
            y: stageGroundY,
            z: LOBBY_STAGE_ANCHOR.z,
            yaw: LOBBY_STAGE_ANCHOR.yaw,
          }
        : undefined,
      frame.dt,
    );

    if (render.spatial.kind === "rendered") {
      const cameraInside =
        occupancy(map, { x: sample.eyeX, y: sample.eyeY, z: sample.eyeZ }).groups !== 0;
      render.spatial.setCutaway(
        key,
        aboard || cameraInside ? undefined : viewFocus(app, map, actor, sample, frame.alpha),
      );
    }
    world.setField(ship, Model3D, "visible", dep.route !== "pending" && clock() <= dep.arrival);
    if (shipPose) {
      world.set(ship, Transform3D, {
        x: shipPose.x,
        y: shipPose.y,
        z: shipPose.z,
        ...yaw(shipPose.yaw),
      });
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
    actorVisible = (x, z, height = at.y) =>
      !aboard && actorWithinHorizon(at.x, at.y, at.z, x, height, z);
    scene.drawPickups(visible, clearance >= 180);
    team.draw(clock(), actorVisible, frame);
    combat.poseInput(visible);
    wall(clock());
    sound.setListener(actor, liveHeading, livePitch);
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
    const wind = airborne ? 1 : sliding ? 0.55 : 0;
    weather(
      clock(),
      ring.phase === "pending" ? 0 : ring.phase === "final" ? 1 : r - ring.radius,
      wind,
    );
  }
  return {
    input,
    draw,
    attachments(frame: FrameInfo) {
      combat.sockets(visible);
      team.trail(frame.dt);
      trails.draw(frame, actorVisible);
    },
  };
}
export function valleyPresentation(platform: PlatformApi): Plugin {
  return {
    name: "royale.presentation",
    build(b) {
      b.presentationComponent(CameraShake);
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
        FRAME_ORDER.poseInput,
      );
      b.presentationFrame(
        "royale.attachments",
        () => (frame) => scene?.attachments(frame),
        FRAME_ORDER.sockets,
      );
    },
  };
}
