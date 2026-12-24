import {
  animationLayers,
  AnimationStateMachine,
  machineParameters,
  SocketAttachment3D,
  modelPoseOf,
  modelSocketOf,
  playOneShot,
  presentationAnimation,
  stopOneShot,
} from "@takten/animation";
import { flight, motion as movement, weapons, type WeaponsRow } from "@project/tables";
import { Tables } from "@takten/tables";
import { Action, Aim, Motion } from "./royale/control";
import { Life, Member } from "./royale/match";
import { Inventory, Weapon } from "./royale/items";
import { Camera3D, CameraRig3D } from "@takten/camera";
import type { App, FrameInfo } from "@takten/core";
import { Read, type EntityId, type ComponentSnapshot, type ReadonlyCursor } from "@takten/ecs";
import { Environment3D, Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { angleDelta, detAtan2, detCos, detSin, v2, wrapAngle } from "@takten/math";
import { CharacterMotor3D, createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { RenderTarget2D } from "@takten/render";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { type Models, OperatorAim, saturate, yaw } from "./models";
import { rangerLayer, studioLayer } from "./layers";
import { releaseTick } from "./grenades";
import { scarf } from "./scarf";
import type { CanSee } from "./sight";
import { relayEntity, entrants, Soldier, duration, packs, type Match } from "./state";

const stance = {
  walking: 0,
  sprinting: 0,
  touchdown: 0,
  crouching: 1,
  sliding: 2,
  jumping: 3,
  falling: 3,
  slide_jump: 3,
  vaulting: 4,
  crawling: 5,
  descending: 6,
  braking: 7,
  aboard: 0,
} satisfies Record<ComponentSnapshot<typeof Motion.schema>["phase"], number>;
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

export function operators(app: App, view: Models, portrait: number, player?: EntityId) {
  const { world, model, node, decal, assets } = view;
  const animation = presentationAnimation(app);
  const { library } = animation;
  const gait = library.machine("stride.machine.json");
  const parameters = machineParameters(animation, gait);
  const layers = animationLayers(animation);
  const physics = app.get(Physics3D);
  const magazine = assets.asset("model3d", "magazine.voxel");
  const carbine = {
    kind: "gun" as const,
    model: assets.asset("model3d", "carbine.voxel"),
    magazine,
    muzzle: "carbine",
    reach: 1.43,
    item: 0,
    fire: library.clip("carbine-fire.clip.json"),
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
      item: 1,
    },
    medic: {
      kind: "item" as const,
      model: assets.asset("model3d", "satchel.voxel"),
      item: 2,
    },
    plate: {
      kind: "item" as const,
      model: assets.asset("model3d", "insert.voxel"),
      item: 3,
    },
  };
  const sentry = {
    ...carbine,
    model: assets.asset("model3d", "sentry.voxel"),
    muzzle: "sentry",
    reach: 1.31,
  };
  type Actions = (typeof loadout)[keyof typeof loadout];
  const tables = app.get(Tables);
  const profile = tables.get(movement, "operator");
  const recoverySteps = tables.get(flight, "skydive").recovery;
  const royale = app.components.has(Member.name);
  const guns = new Map<WeaponsRow["id"], Actions>();
  if (royale)
    for (const gun of tables.all(weapons)) {
      const base =
        gun.role === "shotgun"
          ? loadout.scatter
          : gun.role === "sniper" || gun.role === "marksman"
            ? loadout.marksman
            : carbine;
      guns.set(gun.id, { ...base, model: assets.byPath("model3d", gun.model), muzzle: gun.id });
    }
  const relayActors = player ? undefined : app.world.query(Read(CharacterMotor3D), Read(Soldier));
  const members = royale
    ? app.world.query(
        Read(Member),
        Read(Motion),
        Read(Life),
        Read(Action),
        Read(Inventory),
        Read(Aim),
      )
    : undefined;
  function outfit(hero: boolean) {
    const root = node({});
    const body = model("ranger.voxel", {}, root);
    if (!hero) world.setField(body, Model3D, "skin", assets.asset("model3d", "warden.voxel"));
    world.add(body, OperatorAim);
    const held = model(hero ? "carbine.voxel" : "sentry.voxel", {});
    const pack = model("thrusters.voxel", {});
    world.add(pack, SocketAttachment3D, { actor: body, socket: "pack" });
    const mag = model("magazine.voxel", {});
    world.add(held, SocketAttachment3D, { actor: body, socket: "grip" });
    world.add(mag, SocketAttachment3D, { actor: body, socket: "magazine" });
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
    for (const id of [body, held, mag, pack]) {
      world.setField(id, Model3D, "visible", false);
      if (hero) world.setField(id, Model3D, "layer", rangerLayer);
    }
    world.setField(shadow, Primitive3D, "visible", false);
    world.setField(halo, Primitive3D, "visible", false);
    return {
      root,
      body,
      held,
      mag,
      pack,
      actions: (hero ? carbine : sentry) as Actions,
      lift: 0,
      wallRaise: 0,
      rayCooldown: 0,
      gaitReady: false,
      haloAlpha: hero ? 0.64 : 0.62,

      shadow,
      halo,
      run: 0,
      equipment: 1,
      plant: 0,
      left: -0.21,
      right: 0.21,
      bank: 0,
      dive: 0,
      legYaw: 0,
    };
  }
  const localSlot = player
    ? app.world.getField(player, Member, "slot")
    : app.world.getField(relayEntity(app.world, "player"), Soldier, "slot");
  const skins = Array.from({ length: entrants }, (_, i) => outfit(i === localSlot));
  const closeup = portraitCamera(view, skins[localSlot]!.body, portrait);
  const flutter = scarf(view, skins[localSlot]!.body);
  const visible = new Map<EntityId, ReturnType<typeof outfit>>();
  const presented = new Set<EntityId>();
  const motion = { time: 0, angle: 0, forward: 0, lateral: 0 };
  const wallOrigin = { x: 0, y: 1.31, z: 0 };
  const wallDir = { x: 0, y: 0, z: 0 };
  const wallFilter = { layers: 1 } as const;
  const wallHit = createHitBuffer3D();
  function hide(id: EntityId) {
    const skin = visible.get(id);
    if (!skin) return;
    stopOneShot(animation, skin.body);

    if (skin.gaitReady) world.setField(skin.body, AnimationStateMachine, "playing", false);
    for (const part of [skin.body, skin.held, skin.mag, skin.pack])
      world.setField(part, Model3D, "visible", false);
    world.setField(skin.halo, Primitive3D, "visible", false);
    world.setField(skin.shadow, Primitive3D, "visible", false);
    if (skin === skins[localSlot]) flutter.show(false);
    visible.delete(id);
  }
  function draw(
    round: Pick<Match, "elapsed">,
    canSee: CanSee,
    { alpha, dt }: FrameInfo,
    inspecting: boolean,
  ) {
    world.setField(closeup, Camera3D, "active", inspecting);
    const sim = app.world;
    for (const id of visible.keys()) {
      if (
        !sim.isActive(id) ||
        (!player && !sim.has(id, CharacterMotor3D)) ||
        ((!relayActors || !sim.has(id, Soldier)) &&
          (!royale || !sim.has(id, Member) || !sim.has(id, Inventory)))
      )
        hide(id);
    }
    presented.clear();
    members?.each((id, member, travel, life, action, kit, aim) => {
      const hasSoldier = !!relayActors && sim.has(id, Soldier);
      const royaleDriven =
        !hasSoldier ||
        travel.phase !== "walking" ||
        travel.since > 0 ||
        aim.endX !== 0 ||
        aim.endZ !== 0 ||
        action.kind !== "idle" ||
        kit.guns.get(0) !== 0 ||
        kit.guns.get(1) !== 0 ||
        life.phase !== "alive";
      if (!royaleDriven) return;
      presented.add(id);
      present(id, undefined, member.slot, { travel, life: life.phase, action, kit, aim });
    });
    relayActors?.each((id, motor, actor) => {
      if (!presented.has(id)) present(id, motor, actor.slot, { actor });
    });
    function present(
      id: EntityId,
      motor: ReadonlyCursor<typeof CharacterMotor3D.schema> | undefined,
      slot: number,
      state:
        | { actor: ReadonlyCursor<typeof Soldier.schema> }
        | {
            travel: ReadonlyCursor<typeof Motion.schema>;
            life: ComponentSnapshot<typeof Life.schema>["phase"];
            action: ReadonlyCursor<typeof Action.schema>;
            kit: ReadonlyCursor<typeof Inventory.schema>;
            aim: ReadonlyCursor<typeof Aim.schema>;
          },
    ) {
      const actor = "actor" in state ? state.actor : undefined;
      const member = "travel" in state ? state : undefined;
      const travel = member?.travel;
      const life = member?.life;
      const action = member?.action;
      const aim = member?.aim;
      const kit = member?.kit;
      const hero = slot === localSlot;
      const pose = sampleTransform3D(sim, id, alpha);
      const phase =
        life === "downed" ? "crawling" : (travel?.phase ?? (actor?.dash ? "sliding" : "walking"));
      const air = phase === "descending" || phase === "braking";
      const down = phase === "crawling";
      if (
        actor?.health === 0 ||
        phase === "aboard" ||
        life === "eliminated" ||
        life === "respawning" ||
        (!air && !hero && !canSee(pose.m03, pose.m23, travel ? pose.m13 : undefined))
      )
        return hide(id);
      const skin = skins[slot]!;
      const { root, body, held, mag, shadow, halo, pack } = skin;
      const gun =
        kit && kit.active !== "holstered"
          ? kit.guns.get(kit.active === "primary" ? 0 : 1)
          : undefined;
      const weapon = gun ? sim.getField(gun, Weapon, "gun") : "none";
      let item = actor?.weapon;
      if (action?.kind === "using")
        item = kit?.lastHeal === "battery" || kit?.lastHeal === "cell" ? "plate" : "medic";
      if (action?.kind === "throwing") item = "grenade";
      let actions: Actions = carbine;
      if (item) actions = !hero && item === "rifle" ? sentry : loadout[item];
      else if (weapon !== "none") actions = guns.get(weapon)!;
      const busy = actor
        ? actor.busy > 0
        : action?.kind === "using" || action?.kind === "throwing" || action?.kind === "reloading";
      const throwing = item === "grenade" && busy;
      const released = actor && throwing && actor.busy <= packs.grenade.duration - releaseTick;
      const equipped = !air && !down && !released && (!!item || !!gun);
      const entering = !visible.has(id);
      if (entering) {
        visible.set(id, skin);
        if (!skin.gaitReady) {
          world.add(body, AnimationStateMachine, { machine: gait });
          skin.gaitReady = true;
        } else {
          world.setField(body, AnimationStateMachine, "playing", true);
        }
        skin.rayCooldown = 0;
        if (hero) flutter.show(true);
        world.setField(body, Model3D, "visible", true);
      }
      if (entering || skin.actions !== actions) {
        stopOneShot(animation, body);

        skin.actions = actions;
        world.setField(held, Model3D, "source", actions.model);
        if (actions.kind === "gun") world.setField(mag, Model3D, "source", actions.magazine);
      }
      world.setField(held, Model3D, "visible", equipped);
      world.setField(mag, Model3D, "visible", equipped && actions.kind === "gun");
      world.setField(pack, Model3D, "visible", air);
      world.setField(shadow, Primitive3D, "visible", !air);
      world.setField(halo, Primitive3D, "visible", !air);
      const angle =
        "actor" in state ? detAtan2(-state.actor.aimX, -state.actor.aimZ) : state.travel.yaw;
      const vx = travel?.travelX ?? motor!.relativeVx;
      const vz = travel?.travelZ ?? motor!.relativeVz;
      const forward = -vx * detSin(angle) - vz * detCos(angle);
      if (hero) {
        motion.time = (round.elapsed + alpha) / 60;
        motion.angle = angle;
        motion.forward = forward;
        motion.lateral = -vz * detSin(angle) + vx * detCos(angle);
      }
      const speed = travel?.tangentSpeed ?? motor!.gait;
      const stride =
        (("actor" in state ? state.actor.stride : state.travel.stride) +
          (alpha * Math.min(speed, 6)) / 162) %
        1;
      const recoil = actor?.recoil ?? 0;
      const firing = recoil > 0;
      const blend = Math.min(1, dt * 18);
      skin.run += (saturate(speed / 2.4) - skin.run) * blend;
      const follow = entering ? 1 : Math.min(1, dt * 12);
      if (phase === "descending" && travel) {
        skin.bank += (travel.bank - skin.bank) * follow;
        skin.dive += (travel.pitch / 32767 - skin.dive) * follow;
      }
      const armed = air || down ? 0 : 1;
      const rate = entering ? 1 : dt * 10;
      skin.equipment += v2.clamp(armed - skin.equipment, -rate, rate);

      // Follow travel through a perpendicular sprint. Across the rear quadrants
      // turn through a side step into a backpedal instead of twisting the waist.
      let heading = angle;
      if (!air && speed > 0.25 && !(hero && inspecting)) {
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
      const low = down || phase === "sliding" || phase === "crouching";
      const halfHeight = low ? profile.crouchedHalfHeight : profile.standingHalfHeight;
      const y = travel
        ? pose.m13 - profile.radius - (physics.character(id)?.halfHeight ?? halfHeight)
        : Math.max(0, pose.m13 - 0.834);
      world.set(root, Transform3D, { x: pose.m03, y, z: pose.m23 });
      world.set(body, Transform3D, yaw(skin.legYaw));
      parameters.set(body, "runTime", run);
      parameters.set(body, "strafeTime", strafe);
      parameters.set(body, "lateral", lateral);
      parameters.set(body, "movement", skin.run);
      parameters.set(body, "pose", stance[phase]);
      parameters.set(body, "equipment", skin.equipment);
      parameters.set(body, "dive", skin.dive);
      parameters.set(body, "bank", Math.sign(skin.bank));
      parameters.set(body, "bankWeight", Math.abs(skin.bank));
      const landed = travel?.landedAt;
      const recovery = landed ? (sim.tick - landed + alpha) / recoverySteps : 1;
      const grounded =
        phase === "touchdown" ||
        phase === "walking" ||
        phase === "sprinting" ||
        phase === "crouching" ||
        phase === "sliding";
      const landing = grounded && recovery >= 0 && recovery < 1;
      parameters.set(body, "recovery", landing ? 1 : 0);
      if (landing) {
        layers.setLayerParameter(body, "landing", "blend", recovery < 0.25 ? 0 : 1);
        layers.setLayerParameter(body, "landing", "contact", recovery * 0.2);
        layers.setLayerParameter(body, "landing", "release", Math.max(0, recovery * 0.2 - 0.05));
      }
      // Shoulder recoil and impact only affect the upper skeleton.
      const hurt = actor?.hurt ? saturate(1 - (round.elapsed - actor.hurt) / 9) : 0;
      const kick = recoil * recoil * 0.043;
      const reach = equipped && actions.kind === "gun" ? actions.reach : 0;
      if (hero || skin.rayCooldown <= 0) {
        skin.rayCooldown = hero ? 0 : 2;
        let wall = false;
        if (reach && physics.stepIndex !== undefined) {
          wallOrigin.x = pose.m03;
          wallOrigin.z = pose.m23;
          wallOrigin.y = y + (low ? 0.76 : 1.31);
          wallDir.x = -detSin(angle);
          wallDir.z = -detCos(angle);
          wall = physics.rayFirst(wallOrigin, wallDir, reach, wallHit, wallFilter);
        }
        skin.wallRaise =
          wall && !(hero && inspecting) ? saturate((reach - wallHit.distance) / 0.72) : 0;
      } else {
        skin.rayCooldown--;
      }
      skin.lift += (skin.wallRaise - skin.lift) * Math.min(1, dt * 24);

      const pitch = throwing ? 0 : kick + (actor?.dash ? 0.23 : 0) + hurt * 0.12 + skin.lift * 0.53;
      const contact = phase === "touchdown" || (landing && speed < 0.1);
      const plant = down || phase === "sliding" || (grounded && speed < 0.1) ? 1 : 0;
      skin.plant = contact ? 1 : skin.plant + v2.clamp(plant - skin.plant, -rate, rate);
      const spread = contact ? Math.min(0.21, recovery * 0.44) : low ? 0.04 : 0.21;
      const left = down ? 0.025 : phase === "sliding" ? -0.63 : -spread;
      const right = down ? 0.025 : phase === "sliding" ? -0.14 : spread;
      if (phase === "touchdown") skin.left = skin.right = 0;
      const step = dt * 5;
      skin.left += v2.clamp(left - skin.left, -step, step);
      skin.right += v2.clamp(right - skin.right, -step, step);
      world.set(body, OperatorAim, {
        yaw: angleDelta(skin.legYaw, angle),
        pitch,
        weight: phase === "vaulting" ? 0 : skin.equipment,
        plant: skin.plant,
        left: skin.left,
        right: skin.right,
      });
      layers.setLayerParameter(body, "equipment", "item", actions.item);
      layers.setLayerParameter(body, "equipment", "busy", busy);
      layers.setLayerParameter(body, "equipment", "carry", !aim?.ads && !firing && speed > 0.65);
      layers.setLayerParameter(body, "equipment", "strideTime", stride * cycle);
      const length = throwing ? packs.grenade.duration / 60 : 4 / 3;
      layers.setLayerParameter(
        body,
        "equipment",
        "actionTime",
        actor
          ? (1 - actor.busy / duration(actor.weapon)) * length
          : action && busy
            ? saturate((sim.tick - action.start) / Math.max(1, action.completeAt - action.start)) *
              length
            : 0,
      );
      const haloAlpha = hero ? 0.64 : Math.round((0.62 + 0.38 * hurt) * 16) / 16;
      if (haloAlpha !== skin.haloAlpha) {
        skin.haloAlpha = haloAlpha;
        world.setField(halo, Surface3D, "opacity", haloAlpha);
      }
    }
  }
  function recoil(id: EntityId) {
    const skin = visible.get(id);
    if (skin?.actions.kind === "gun" && world.getField(skin.held, Model3D, "visible"))
      playOneShot(animation, skin.body, skin.actions.fire, { additive: true });
  }
  function socket(id: EntityId, point: "muzzle" | "eject" | "jet.L" | "jet.R") {
    const skin = visible.get(id);
    if (!skin) return;
    if (point === "jet.L" || point === "jet.R") return modelSocketOf(animation, skin.body, point);
    if (skin.actions.kind !== "gun" || !world.getField(skin.held, Model3D, "visible")) return;
    return modelSocketOf(animation, skin.body, point === "muzzle" ? skin.actions.muzzle : point);
  }
  function trail(dt: number) {
    const knot = modelPoseOf(animation, skins[localSlot]!.body)?.sockets.get("knot");
    if (knot) flutter.animate(knot, motion.time, dt, motion.angle, motion.forward, motion.lateral);
  }
  return { draw, recoil, socket, trail, visible: (id: EntityId) => visible.has(id) };
}
export type Team = ReturnType<typeof operators>;
