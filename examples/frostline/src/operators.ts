import {
  AnimationPlayer,
  AnimationStateMachine,
  machineParameters,
  SocketAttachment3D,
  seek,
  modelPoseOf,
  modelSocketOf,
  play,
  playOneShot,
  presentationAnimation,
  stopAnimation,
  stopOneShot,
} from "@takten/animation";
import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App, FrameInfo } from "@takten/core";
import { Read, type EntityId } from "@takten/ecs";
import { Environment3D, Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { angleDelta, detAtan2, detCos, detSin, wrapAngle } from "@takten/math";
import { CharacterMotor3D, createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { RenderTarget2D } from "@takten/render";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { type Models, saturate, yaw } from "./models";
import { rangerLayer, studioLayer } from "./layers";
import { releaseTick } from "./grenades";
import { scarf } from "./scarf";
import type { CanSee } from "./sight";
import { entrants, Soldier, duration, packs, type Match } from "./state";

const cycle = 2 / 3;

// The equipment view shares the live skeleton, grip, magazine and scarf. Its
// lights are visible only to this camera, even while the match is running.
function portraitCamera({ world, node }: Models, subject: EntityId, texture: number) {
  const camera = node({});
  world.add(camera, Camera3D, {
    active: false,
    projection: "orthographic",
    height: 2.38,
    layerMask: (1 << rangerLayer) | (1 << studioLayer),
  });
  world.add(camera, CameraRig3D, {
    mode: "orbit",
    frame: "subject",
    subject,
    pivotY: 0.98,
    pivotZ: -0.06,
    pitch: 0.115,
    yaw: 2.53,
  });
  world.add(camera, Environment3D, { toneMapping: "aces", exposure: 1.05, shadows: false });
  world.add(camera, RenderTarget2D, {
    texture,
    width: 1024,
    height: 1024,
    clearAlpha: 0,
    everyFrames: 2,
  });
  world.add(node({}), Light3D, {
    layer: studioLayer,
    kind: "ambient",
    color: 0xbdd8ff,
    intensity: 0.96,
  });
  world.add(node({ x: 2, y: 3, z: -2.3 }, subject), Light3D, {
    layer: studioLayer,
    kind: "point",
    color: 0xfff0d4,
    intensity: 26,
  });
  world.add(node({ x: -1.4, y: 2.3, z: 0.9 }, subject), Light3D, {
    layer: studioLayer,
    kind: "point",
    color: 0x62ccff,
    intensity: 15,
  });
  return camera;
}

export function operators(app: App, view: Models, portrait: number) {
  const { world, model, node, decal, assets } = view;
  const animation = presentationAnimation(app);
  const { library } = animation;
  const gait = library.machine("stride.machine.json");
  const parameters = machineParameters(animation, gait);
  const physics = app.get(Physics3D);
  const magazine = assets.asset("model3d", "magazine.voxel");
  const carbine = {
    kind: "gun" as const,
    model: assets.asset("model3d", "carbine.voxel"),
    magazine,
    muzzle: "carbine",
    reach: 1.43,
    aim: library.clip("carbine-aim.clip.json"),
    carry: library.clip("carbine-carry.clip.json"),
    action: library.clip("carbine-reload.clip.json"),
    fire: library.clip("carbine-fire.clip.json"),
  };
  const sentry = {
    kind: "gun" as const,
    model: assets.asset("model3d", "sentry.voxel"),
    magazine,
    muzzle: "sentry",
    reach: 1.31,
    aim: library.clip("warden-aim.clip.json"),
    carry: library.clip("warden-carry.clip.json"),
    action: library.clip("warden-reload.clip.json"),
    fire: library.clip("warden-fire.clip.json"),
  };
  const loadout = {
    rifle: carbine,
    scatter: {
      ...carbine,
      model: assets.asset("model3d", "breacher.voxel"),
      magazine: assets.asset("model3d", "drum.voxel"),
      muzzle: "breacher",
      reach: 1.25,
      fire: library.clip("breacher-fire.clip.json"),
    },
    marksman: {
      ...carbine,
      model: assets.asset("model3d", "marksman.voxel"),
      muzzle: "marksman",
      reach: 1.7,
      fire: library.clip("marksman-fire.clip.json"),
    },
    grenade: {
      kind: "item" as const,
      model: assets.asset("model3d", "frag.voxel"),
      aim: library.clip("grenade-aim.clip.json"),
      carry: library.clip("grenade-carry.clip.json"),
      action: library.clip("grenade-throw.clip.json"),
    },
    medic: {
      kind: "item" as const,
      model: assets.asset("model3d", "satchel.voxel"),
      aim: library.clip("medic-aim.clip.json"),
      carry: library.clip("medic-carry.clip.json"),
      action: library.clip("medic-reload.clip.json"),
    },
    plate: {
      kind: "item" as const,
      model: assets.asset("model3d", "insert.voxel"),
      aim: library.clip("plate-aim.clip.json"),
      carry: library.clip("plate-carry.clip.json"),
      action: library.clip("plate-reload.clip.json"),
    },
  };
  const wardenLoadout = {
    rifle: sentry,
    scatter: {
      ...sentry,
      model: assets.asset("model3d", "breacher.voxel"),
      magazine: assets.asset("model3d", "drum.voxel"),
      reach: 1.25,
    },
    marksman: {
      ...sentry,
      model: assets.asset("model3d", "marksman.voxel"),
      reach: 1.7,
    },
    grenade: {
      kind: "item" as const,
      model: assets.asset("model3d", "frag.voxel"),
      aim: sentry.aim,
      carry: sentry.carry,
      action: sentry.action,
    },
    medic: {
      kind: "item" as const,
      model: assets.asset("model3d", "satchel.voxel"),
      aim: sentry.aim,
      carry: sentry.carry,
      action: sentry.action,
    },
    plate: {
      kind: "item" as const,
      model: assets.asset("model3d", "insert.voxel"),
      aim: sentry.aim,
      carry: sentry.carry,
      action: sentry.action,
    },
  };
  type Actions = (typeof loadout)[keyof typeof loadout];
  const actors = app.world.query(Read(Soldier), Read(CharacterMotor3D));
  function outfit(hero: boolean) {
    const root = node({});
    const legs = model("stride.voxel", {}, root);
    const torso = node({ y: 0.89 }, root);
    const upper = model(hero ? "ranger.voxel" : "warden.voxel", {}, torso);
    world.add(upper, AnimationPlayer);
    // Empty-handed bind pose. Equipment follows the animated palm and magazine
    // sockets in model space, with no second transform parent.
    const held = model(hero ? "carbine.voxel" : "sentry.voxel", {});
    const mag = model("magazine.voxel", {});
    world.add(held, SocketAttachment3D, { actor: upper, socket: "grip" });
    world.add(mag, SocketAttachment3D, { actor: upper, socket: "magazine" });
    const shadow = decal(
      "contact.png",
      { scaleX: 1.65, scaleY: 1.3, y: 0.02 },
      0xffffff,
      0.9,
      root,
    );
    const halo = decal(
      "pulse.png",
      { scaleX: 1.58, scaleY: 1.58, y: 0.03 },
      hero ? 0xe4ff38 : 0xff4e36,
      hero ? 0.64 : 0.62,
      root,
    );
    for (const id of [upper, legs, held, mag]) {
      world.setField(id, Model3D, "visible", false);
      if (hero) world.setField(id, Model3D, "layer", rangerLayer);
    }
    world.setField(shadow, Primitive3D, "visible", false);
    world.setField(halo, Primitive3D, "visible", false);
    return {
      root,
      legs,
      torso,
      upper,
      held,
      mag,
      actions: (hero ? carbine : sentry) as Actions,
      lift: 0,
      wallRaise: 0,
      rayCooldown: 0,
      gaitReady: false,
      haloAlpha: hero ? 0.64 : 0.62,

      shadow,
      halo,
      run: 0,
      slide: 0,
      legYaw: 0,
    };
  }
  const skins = Array.from({ length: entrants }, (_, i) => outfit(i === 0));
  const closeup = portraitCamera(view, skins[0]!.legs, portrait);
  const flutter = scarf(view, skins[0]!.torso);
  const visible = new Map<EntityId, ReturnType<typeof outfit>>();
  const motion = { time: 0, angle: 0, forward: 0, lateral: 0 };
  const wallOrigin = { x: 0, y: 1.31, z: 0 };
  const wallDir = { x: 0, y: 0, z: 0 };
  const wallFilter = { layers: 1 } as const;
  const wallHit = createHitBuffer3D();
  function hide(id: EntityId) {
    const skin = visible.get(id);
    if (!skin) return;
    stopOneShot(animation, skin.upper);
    stopAnimation(animation, skin.upper);
    if (skin.gaitReady) world.setField(skin.legs, AnimationStateMachine, "playing", false);
    for (const part of [skin.upper, skin.legs, skin.held, skin.mag])
      world.setField(part, Model3D, "visible", false);
    world.setField(skin.halo, Primitive3D, "visible", false);
    world.setField(skin.shadow, Primitive3D, "visible", false);
    if (skin === skins[0]) flutter.show(false);
    visible.delete(id);
  }
  function draw(round: Match, canSee: CanSee, { alpha, dt }: FrameInfo, inspecting: boolean) {
    world.setField(closeup, Camera3D, "active", inspecting);
    for (const id of visible.keys()) if (!app.world.isActive(id)) hide(id);
    actors.each((id, actor, motor) => {
      const hero = actor.slot === 0;
      const pose = sampleTransform3D(app.world, id, alpha);
      if (!actor.health || (!hero && !canSee(pose.m03, pose.m23))) return hide(id);
      const skin = skins[actor.slot]!;
      const actions = hero ? loadout[actor.weapon] : wardenLoadout[actor.weapon];
      const { root, legs, torso, upper, held, mag, shadow, halo } = skin;
      const throwing = actor.weapon === "grenade" && actor.busy > 0;
      const released = throwing && actor.busy <= packs.grenade.duration - releaseTick;
      const entering = !visible.has(id);
      if (entering) {
        visible.set(id, skin);
        if (!skin.gaitReady) {
          world.add(legs, AnimationStateMachine, { machine: gait });
          skin.gaitReady = true;
        } else {
          world.setField(legs, AnimationStateMachine, "playing", true);
        }
        skin.rayCooldown = 0;
        if (hero) flutter.show(true);
        world.setField(legs, Model3D, "visible", true);
        world.setField(upper, Model3D, "visible", true);
        world.setField(shadow, Primitive3D, "visible", true);
        world.setField(halo, Primitive3D, "visible", true);
      }
      if (entering || skin.actions !== actions) {
        stopOneShot(animation, upper);

        skin.actions = actions;
        world.setField(held, Model3D, "source", actions.model);
        if (actions.kind === "gun")
          world.set(mag, Model3D, { source: actions.magazine, visible: true });
        else world.setField(mag, Model3D, "visible", false);
      }
      world.setField(held, Model3D, "visible", !released);
      const angle = detAtan2(-actor.aimX, -actor.aimZ);
      const vx = motor.relativeVx;
      const vz = motor.relativeVz;
      const forward = vx * actor.aimX + vz * actor.aimZ;
      if (hero) {
        motion.time = (round.elapsed + alpha) / 60;
        motion.angle = angle;
        motion.forward = forward;
        motion.lateral = vz * actor.aimX - vx * actor.aimZ;
      }
      const speed = motor.gait;
      const stride = (actor.stride + (alpha * Math.min(speed, 6)) / 162) % 1;
      const dash = actor.dash > 0;
      const firing = actor.recoil > 0;
      const blend = Math.min(1, dt * 18);
      skin.run += (saturate(speed / 2.4) - skin.run) * blend;
      skin.slide += ((dash ? 1 : 0) - skin.slide) * Math.min(1, dt * 26);

      // Follow travel through a perpendicular sprint. Across the rear quadrants
      // turn through a side step into a backpedal instead of twisting the waist.
      let heading = angle;
      if (speed > 0.25 && !(hero && inspecting)) {
        const travel = angleDelta(angle, detAtan2(-vx, -vz));
        const back = saturate((-forward / speed - 0.18) / 0.64);
        heading += travel - Math.sign(travel) * Math.PI * back * back * (3 - 2 * back);
      }
      const turn = angleDelta(skin.legYaw, heading);
      skin.legYaw =
        entering || (hero && inspecting) ? heading : wrapAngle(skin.legYaw + turn * blend);
      // Project onto the actual hips, including while turning. A clip changes
      // playback direction only when its contribution crosses zero.
      const sin = detSin(skin.legYaw);
      const cos = detCos(skin.legYaw);
      const along = -vx * sin - vz * cos;
      const across = vx * cos - vz * sin;
      const lateral = Math.abs(across) / Math.max(0.001, Math.abs(across) + Math.abs(along));
      const run = (along < 0 ? 1 - stride : stride) * cycle;
      const strafe = (across < 0 ? 1 - stride : stride) * cycle;
      const slide = skin.slide;
      world.set(root, Transform3D, { x: pose.m03, y: Math.max(0, pose.m13 - 0.834), z: pose.m23 });
      world.set(legs, Transform3D, yaw(skin.legYaw));
      parameters.set(legs, "runTime", run);
      parameters.set(legs, "strafeTime", strafe);
      parameters.set(legs, "lateral", lateral);
      parameters.set(legs, "movement", skin.run);
      parameters.set(legs, "slide", slide);
      // Shoulder recoil and impact only affect the upper skeleton.
      const hurt = actor.hurt ? saturate(1 - (round.elapsed - actor.hurt) / 9) : 0;
      const kick = actor.recoil * actor.recoil * 0.043;
      const reach = actions.kind === "gun" ? actions.reach : 0;
      if (hero || skin.rayCooldown <= 0) {
        skin.rayCooldown = hero ? 0 : 2;
        let wall = false;
        if (reach && physics.stepIndex !== undefined) {
          wallOrigin.x = pose.m03;
          wallOrigin.z = pose.m23;
          wallDir.x = actor.aimX;
          wallDir.z = actor.aimZ;
          wall = physics.rayFirst(wallOrigin, wallDir, reach, wallHit, wallFilter);
        }
        skin.wallRaise =
          wall && !(hero && inspecting) ? saturate((reach - wallHit.distance) / 0.72) : 0;
      } else {
        skin.rayCooldown--;
      }
      skin.lift += (skin.wallRaise - skin.lift) * Math.min(1, dt * 24);

      const pitch = throwing ? 0 : kick + slide * 0.23 + hurt * 0.12 + skin.lift * 0.53;
      const bob = skin.run * (0.026 * detSin(stride * Math.PI * 4) - 0.021);
      world.set(torso, Transform3D, {
        x: -actor.aimX * kick,
        z: -actor.aimZ * kick,
        y: throwing ? 0.89 : 0.89 + bob - slide * 0.26,
        qx: detCos(angle / 2) * detSin(pitch / 2),
        qy: detSin(angle / 2) * detCos(pitch / 2),
        qz: -detSin(angle / 2) * detSin(pitch / 2),
        qw: detCos(angle / 2) * detCos(pitch / 2),
      });
      const next = actor.busy
        ? actions.action
        : !firing && speed > 0.65
          ? actions.carry
          : actions.aim;
      const previous = world.getField(upper, AnimationPlayer, "clip");
      if (previous !== next) {
        const ticks = duration(actor.weapon);
        const clipSeconds = library.peekClip(next)?.model?.take.duration;
        const length = throwing
          ? packs.grenade.duration
          : clipSeconds
            ? Math.max(1, clipSeconds / app.stepDt)
            : 80;
        const from = actor.busy
          ? ((1 - actor.busy / ticks) * length) / 60
          : next === actions.carry
            ? stride * cycle
            : 0;
        play(animation, upper, next, {
          fade: previous === 0 ? 0 : firing || throwing ? 0.04 : 0.12,
          from,
          speed: actor.busy ? length / ticks : 1,
        });
      } else if (throwing) {
        // Release is a simulation event. The hand must agree even across a long frame.
        seek(animation, upper, (packs.grenade.duration - actor.busy) / 60);
      }
      const haloAlpha = hero ? 0.64 : Math.round((0.62 + 0.38 * hurt) * 16) / 16;
      if (haloAlpha !== skin.haloAlpha) {
        skin.haloAlpha = haloAlpha;
        world.setField(halo, Surface3D, "opacity", haloAlpha);
      }
    });
  }
  function recoil(id: EntityId) {
    const skin = visible.get(id);
    if (skin?.actions.kind === "gun")
      playOneShot(animation, skin.upper, skin.actions.fire, { additive: true });
  }
  function socket(id: EntityId, point: "muzzle" | "eject") {
    const skin = visible.get(id);
    if (skin?.actions.kind !== "gun") return;
    return modelSocketOf(animation, skin.upper, point === "muzzle" ? skin.actions.muzzle : point);
  }
  function trail(dt: number) {
    const knot = modelPoseOf(animation, skins[0]!.upper)?.sockets.get("knot");
    if (knot) flutter.animate(knot, motion.time, dt, motion.angle, motion.forward, motion.lateral);
  }
  return { draw, recoil, socket, trail };
}
export type Team = ReturnType<typeof operators>;
