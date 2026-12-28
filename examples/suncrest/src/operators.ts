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
import { attachments, flight, motion as movement, weapons, type WeaponsRow } from "@project/tables";
import { Tables } from "@takten/tables";
import { Action, Aim, Motion } from "./royale/control";
import { skydiveTelemetry } from "./royale/skydive";
import {
  legendById,
  legendForSlot,
  selectedLegend,
  selectionStage,
  type LegendId,
  type SelectionStage,
} from "./royale/legends";
import { entrants, Life, Member } from "./royale/match";
import { Inventory, Weapon } from "./royale/items";
import type { App, FrameInfo } from "@takten/core";
import { Read, type EntityId, type ComponentSnapshot } from "@takten/ecs";
import { Light3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { angleDelta, detAtan2, detCos, detSin, v2, wrapAngle } from "@takten/math";
import { createHitBuffer3D, Physics3D } from "@takten/physics3d";
import { sampleTransform3D, Transform3D } from "@takten/transform";
import { type Models, OperatorAim, saturate, yaw } from "./models";
import { scarf } from "./scarf";
import type { CanSee } from "./sight";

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
  climbing: 8,
  crawling: 5,
  descending: 6,
  braking: 7,
  aboard: 0,
} satisfies Record<ComponentSnapshot<typeof Motion.schema>["phase"], number>;
const cycle = 2 / 3;
const MAX_HIP_TURN = Math.PI / 3;
const SIGNATURE_WEAPON_BY_LEGEND: Readonly<Record<LegendId, WeaponsRow["id"]>> = {
  ranger: "carbine",
  warden: "sentry",
  kestrel: "marksman",
  bastion: "flurry",
};

const OPTIC_MOUNT_DEFAULT = { x: 0, y: 0.23, z: -0.14 } as const;
const LOBBY_OPTIC_BY_LEGEND: Readonly<Record<LegendId, string>> = {
  ranger: "optic-1x",
  warden: "optic-2x",
  kestrel: "optic-4x-8x",
  bastion: "optic-1x",
};

export const LOBBY_STAGE_ANCHOR = { x: 42, z: 68, yaw: -2.27 } as const;

export interface LobbyHeroPose {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly yaw: number;
  readonly mode?: SelectionStage | "queue";
}

const REACH_BY_WEAPON: Readonly<Record<WeaponsRow["id"], number>> = {
  flurry: 0.95,
  drift: 1.02,
  rime: 1.12,
  breacher: 1.25,
  sentry: 1.31,
  carbine: 1.43,
  kite: 1.53,
  traverse: 1.65,
  marksman: 1.7,
  "summit-bolt": 1.84,
};

// An online player is assigned after scene startup. Register the whole rig before the
// scene waits for assets so the first authoritative pose can use its clips immediately.
export function operatorAnimations(app: App, { assets }: Models) {
  const animation = presentationAnimation(app);
  const { library } = animation;
  const gait = library.machine("stride.machine.json");
  const magazine = assets.asset("model3d", "magazine.voxel");
  const carbine = {
    kind: "gun" as const,
    model: assets.asset("model3d", "carbine.voxel"),
    magazine,
    muzzle: "carbine",
    reach: 1.43,
    item: 0,
    fire: library.clip("carbine-fire.clip.json"),
    cycle: library.clip("carbine-cycle.clip.json"),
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
      cycle: library.clip("breacher-cycle.clip.json"),
    },
    marksman: {
      ...carbine,
      model: assets.asset("model3d", "marksman.voxel"),
      muzzle: "marksman",
      reach: 1.7,
      fire: library.clip("marksman-fire.clip.json"),
      cycle: library.clip("marksman-cycle.clip.json"),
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
    unarmed: {
      kind: "unarmed" as const,
      item: 1,
    },
  };
  const tables = app.get(Tables);
  const guns = new Map<WeaponsRow["id"], typeof carbine>();
  for (const gun of tables.all(weapons)) {
    const base =
      gun.role === "shotgun"
        ? loadout.scatter
        : gun.role === "sniper" || gun.role === "marksman"
          ? loadout.marksman
          : carbine;
    guns.set(gun.id, {
      ...base,
      model: assets.byPath("model3d", gun.model),
      muzzle: gun.id,
      reach: REACH_BY_WEAPON[gun.id] ?? base.reach,
      cycle: library.clip(gun.cycle),
    });
  }
  const optics = new Map<string, number>();
  for (const row of tables.all(attachments)) {
    if (row.socket.startsWith("optic-")) {
      optics.set(row.id, assets.byPath("model3d", row.model));
    }
  }
  return { animation, gait, loadout, guns, optics };
}

export function operators(
  app: App,
  view: Models,
  player: EntityId,
  rig: ReturnType<typeof operatorAnimations>,
) {
  const { world, model, node, decal, assets } = view;
  const { animation, gait, loadout, guns, optics } = rig;
  const { library } = animation;
  const carbine = loadout.rifle;
  type Actions = (typeof loadout)[keyof typeof loadout];
  const parameters = machineParameters(animation, gait);
  const layers = animationLayers(animation);
  const physics = app.get(Physics3D);
  const tables = app.get(Tables);
  const profile = tables.get(movement, "operator");
  const recoverySteps = tables.get(flight, "skydive").recovery;
  const members = app.world.query(
    Read(Member),
    Read(Motion),
    Read(Life),
    Read(Action),
    Read(Inventory),
    Read(Aim),
  );
  function outfit(slot: number, hero: boolean) {
    const root = node({});
    const body = model("ranger.voxel", {}, root);
    const skinAsset = assets.asset("model3d", legendForSlot(slot, hero).model);
    world.setField(body, Model3D, "skin", skinAsset);
    world.add(body, OperatorAim);
    const held = model("carbine.voxel", {});
    const pack = model("thrusters.voxel", {});
    world.add(pack, SocketAttachment3D, { actor: body, socket: "pack" });
    const mag = model("magazine.voxel", {});
    const opticMount = model("optic-1x.voxel", { ...OPTIC_MOUNT_DEFAULT });
    world.add(held, SocketAttachment3D, { actor: body, socket: "grip" });
    world.add(mag, SocketAttachment3D, { actor: body, socket: "magazine" });
    world.add(opticMount, SocketAttachment3D, { actor: body, socket: "grip" });
    const shadow = decal(
      "contact.png",
      { scaleX: 1.65, scaleY: 1.3, y: 0.02 },
      0xffffff,
      0.9,
      root,
    );
    const halo = decal(
      "pulse.png",
      { scaleX: 1.46, scaleY: 1.46, y: 0.03 },
      hero ? 0x62f295 : 0xff4e36,
      hero ? 0.44 : 0.4,
      root,
    );
    for (const id of [body, held, mag, pack, opticMount]) {
      world.setField(id, Model3D, "visible", false);
    }
    world.setField(shadow, Primitive3D, "visible", false);
    world.setField(halo, Primitive3D, "visible", false);
    return {
      root,
      hero,
      body,
      held,
      mag,
      pack,
      opticMount,
      actions: carbine as Actions,
      skinAsset,
      gun: undefined as EntityId | undefined,
      opticId: "none" as string,
      lift: 0,
      wallRaise: 0,
      rayCooldown: 0,
      gaitReady: false,

      shadow,
      halo,
      run: 0,
      equipment: 1,
      aimWeight: 1,
      climbStride: 0,
      carrying: false,
      lastPhase: "aboard" as ComponentSnapshot<typeof Motion.schema>["phase"],
      plant: 0,
      left: -0.14,
      right: 0.14,
      armMode: 0,
      armWeight: 0,
      bank: 0,
      dive: 0,
      legYaw: 0,
    };
  }
  const localSlot = app.world.getField(player, Member, "slot");
  const skins = Array.from({ length: entrants }, (_, i) => outfit(i, i === localSlot));
  const flutter = scarf(view, skins[localSlot]!.body);
  let lobbyStage:
    | (ReturnType<typeof outfit> & {
        legendId: LegendId;
        stageMode: string;
        time: number;
        swapTimer: number;
        pedestalRoot: EntityId;
        pedestalModels: EntityId[];
        pedestalPlinth: EntityId;
        pedestalAccents: EntityId[];
        keyLight: EntityId;
        rimLight: EntityId;
      })
    | undefined;
  const visible = new Map<EntityId, ReturnType<typeof outfit>>();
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
    for (const part of [skin.body, skin.held, skin.mag, skin.pack, skin.opticMount])
      world.setField(part, Model3D, "visible", false);
    world.setField(skin.halo, Primitive3D, "visible", false);
    world.setField(skin.shadow, Primitive3D, "visible", false);
    if (skin === skins[localSlot]) flutter.show(false);
    visible.delete(id);
  }
  function draw(elapsed: number, canSee: CanSee, { alpha, dt }: FrameInfo) {
    const sim = app.world;
    for (const id of visible.keys()) {
      if (!sim.isActive(id) || !sim.has(id, Member) || !sim.has(id, Inventory)) hide(id);
    }
    members.each((id, member, travel, health, action, kit, aim) => {
      const { slot } = member;
      const life = health.phase;
      const hero = slot === localSlot;
      const pose = sampleTransform3D(sim, id, alpha);
      const phase = life === "downed" ? "crawling" : travel.phase;
      const air = phase === "descending" || phase === "braking";
      const down = phase === "crawling";
      if (
        phase === "aboard" ||
        life === "eliminated" ||
        life === "respawning" ||
        (!air && !hero && !canSee(pose.m03, pose.m23, pose.m13))
      )
        return hide(id);
      const skin = skins[slot]!;
      const { root, body, held, mag, opticMount, shadow, halo, pack } = skin;
      const desiredSkin = assets.asset("model3d", legendForSlot(slot, hero).model);
      if (skin.skinAsset !== desiredSkin) {
        skin.skinAsset = desiredSkin;
        world.setField(body, Model3D, "skin", desiredSkin);
      }
      const gun =
        kit.active !== "holstered" ? kit.guns.get(kit.active === "primary" ? 0 : 1) : undefined;
      const weapon = gun ? sim.getField(gun, Weapon, "gun") : "none";
      const throwing = action.kind === "throwing";
      const using = action.kind === "using";
      const stowed = phase === "climbing" || phase === "vaulting";
      const holstered = !using && !throwing && !gun;
      const raising =
        !!gun && !using && !throwing && !stowed && elapsed + alpha < action.weaponReadyAt;
      let actions: Actions = loadout.unarmed;
      if (using)
        actions =
          kit.lastHeal === "battery" || kit.lastHeal === "cell" ? loadout.plate : loadout.medic;
      else if (throwing) actions = loadout.grenade;
      else if (gun && weapon !== "none") actions = guns.get(weapon)!;
      const busy = using || throwing || action.kind === "reloading";
      const equipped = !air && !down && !stowed && (using || throwing || !!gun);
      const entering = !visible.has(id);
      const switchedGun = !entering && gun !== skin.gun;
      if (entering) {
        visible.set(id, skin);
        if (!skin.gaitReady) {
          world.add(body, AnimationStateMachine, { machine: gait });
          skin.gaitReady = true;
        } else {
          world.setField(body, AnimationStateMachine, "playing", true);
        }
        skin.rayCooldown = 0;
        skin.climbStride = 0;
        if (hero) flutter.show(true);
        world.setField(body, Model3D, "visible", true);
      }
      if (entering || skin.actions !== actions || switchedGun) {
        stopOneShot(animation, body);

        skin.actions = actions;
        skin.gun = gun;
        if (actions.kind === "gun") {
          world.setField(held, Model3D, "source", actions.model);
          world.setField(mag, Model3D, "source", actions.magazine);
          const opticSocket = library
            .clipOf(actions.cycle)
            ?.model?.scene.sockets?.find((s) => s.id === "optic")?.translation;
          world.set(
            opticMount,
            Transform3D,
            opticSocket
              ? {
                  x: opticSocket[0] ?? OPTIC_MOUNT_DEFAULT.x,
                  y: opticSocket[1] ?? OPTIC_MOUNT_DEFAULT.y,
                  z: opticSocket[2] ?? OPTIC_MOUNT_DEFAULT.z,
                }
              : OPTIC_MOUNT_DEFAULT,
          );
        } else if (actions.kind === "item") {
          world.setField(held, Model3D, "source", actions.model);
        }
        if (switchedGun && gun) skin.aimWeight = Math.min(skin.aimWeight, 0.15);
      }
      const opticId = gun ? sim.getField(gun, Weapon, "optic") : "none";
      const opticAsset = opticId !== "none" ? optics.get(opticId) : undefined;
      if (opticAsset !== undefined && opticId !== skin.opticId) {
        skin.opticId = opticId;
        world.setField(opticMount, Model3D, "source", opticAsset);
      } else if (opticAsset === undefined) {
        skin.opticId = "none";
      }
      world.setField(held, Model3D, "visible", equipped);
      world.setField(mag, Model3D, "visible", equipped && actions.kind === "gun");
      world.setField(
        opticMount,
        Model3D,
        "visible",
        equipped && actions.kind === "gun" && opticAsset !== undefined,
      );
      world.setField(pack, Model3D, "visible", air);
      world.setField(shadow, Primitive3D, "visible", !air);
      world.setField(halo, Primitive3D, "visible", false);
      const { yaw: angle, travelX: vx, travelZ: vz } = travel;
      const forward = -vx * detSin(angle) - vz * detCos(angle);
      if (hero) {
        motion.time = (elapsed + alpha) / 60;
        motion.angle = angle;
        motion.forward = forward;
        motion.lateral = -vz * detSin(angle) + vx * detCos(angle);
      }
      const speed = travel.tangentSpeed;
      if (speed > 0.8) skin.carrying = true;
      else if (speed < 0.45) skin.carrying = false;
      if (phase === "climbing") {
        if (skin.lastPhase !== "climbing") skin.climbStride = 0;
        const fatigue =
          travel.climbTicks > 0 ? 0.55 + 0.45 * saturate(travel.climbStamina / 48) : 1;
        skin.climbStride = (skin.climbStride + dt * 2.4 * fatigue) % 1;
      }
      const phaseChanged = phase !== skin.lastPhase;
      skin.lastPhase = phase;
      const stride =
        phase === "climbing"
          ? skin.climbStride
          : (travel.stride + (alpha * Math.min(speed, 6)) / 162) % 1;
      const firing = !!gun && sim.getField(gun, Weapon, "nextShot") > elapsed;
      const blend = Math.min(1, dt * 18);
      skin.run += (saturate(speed / 2.4) - skin.run) * blend;
      const follow = entering ? 1 : Math.min(1, dt * 12);
      if (phase === "descending") {
        skin.bank += (travel.bank - skin.bank) * follow;
        skin.dive += (skydiveTelemetry(travel).diveRatio - skin.dive) * follow;
      }
      const hasItem = equipped;
      const armed = hasItem ? 1 : 0;
      const rate = entering ? 1 : stowed ? dt * 6 : dt * 10;
      skin.equipment += v2.clamp(armed - skin.equipment, -rate, rate);
      const aimTarget = !hasItem ? 0 : raising ? 0.35 : skin.equipment;
      const aimRate = entering ? 1 : dt * 8;
      skin.aimWeight = entering
        ? aimTarget
        : skin.aimWeight + v2.clamp(aimTarget - skin.aimWeight, -aimRate, aimRate);

      // Turn hips smoothly within ±60° of aim yaw without any 180° backpedal flip,
      // and keep Run/Strafe stride playback aligned in phase on diagonal moves.
      let heading = angle;
      if (phase === "climbing") {
        if (travel.climbNormalX || travel.climbNormalZ)
          heading = detAtan2(travel.climbNormalX, travel.climbNormalZ);
      } else if (!air && speed > 0.25) {
        const dirForward = forward / speed;
        const dirSide = (vx * detCos(angle) - vz * detSin(angle)) / speed;
        heading =
          angle +
          v2.clamp(
            -dirSide * (0.55 + 0.45 * dirForward) * MAX_HIP_TURN,
            -MAX_HIP_TURN,
            MAX_HIP_TURN,
          );
      }
      const turn = angleDelta(skin.legYaw, heading);
      skin.legYaw = entering ? heading : wrapAngle(skin.legYaw + turn * blend);
      const sin = detSin(skin.legYaw);
      const cos = detCos(skin.legYaw);
      const along = -vx * sin - vz * cos;
      const across = vx * cos - vz * sin;
      const lateral = Math.abs(across) / Math.max(0.001, Math.abs(across) + Math.abs(along));
      const reverse = phase !== "climbing" && along < -0.25 * speed;
      const phaseStride = (reverse ? 1 - stride : stride) * cycle;
      const run = phaseStride;
      const strafe = phaseStride;
      const low = down || phase === "sliding" || phase === "crouching";
      const halfHeight = low ? profile.crouchedHalfHeight : profile.standingHalfHeight;
      const y = pose.m13 - profile.radius - (physics.character(id)?.halfHeight ?? halfHeight);
      world.set(root, Transform3D, { x: pose.m03, y, z: pose.m23 });
      world.set(body, Transform3D, yaw(skin.legYaw));
      parameters.set(body, "runTime", run);
      parameters.set(body, "strafeTime", strafe);
      parameters.set(body, "lateral", lateral);
      parameters.set(body, "movement", skin.run);
      parameters.set(body, "pose", stance[phase]);
      parameters.set(body, "equipment", skin.equipment);
      const smoothBank = Math.abs(skin.bank) < 0.04 ? 0 : v2.clamp(skin.bank, -1, 1);
      parameters.set(body, "dive", skin.dive);
      parameters.set(body, "bank", smoothBank);
      parameters.set(body, "bankWeight", Math.min(1, Math.abs(smoothBank) * 1.35));
      const landed = travel.landedAt;
      const recovery = landed ? (elapsed - landed + alpha) / recoverySteps : 1;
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
        skin.wallRaise = wall ? saturate((reach - wallHit.distance) / 0.72) : 0;
      } else {
        skin.rayCooldown--;
      }
      skin.lift += (skin.wallRaise - skin.lift) * Math.min(1, dt * 24);

      const pitch = throwing ? 0 : (phase === "sliding" ? 0.23 : 0) + skin.lift * 0.53;
      const contact = phase === "touchdown" || (landing && speed <= 0.08);
      const stationary = grounded && speed <= 0.08;
      if (contact) {
        skin.plant = 1;
      } else if (down || phase === "sliding") {
        skin.plant = Math.min(1, skin.plant + rate);
      } else if (!stationary || (phaseChanged && speed > 0.08)) {
        skin.plant = 0;
      } else {
        skin.plant = Math.min(1, skin.plant + dt * 6);
      }
      const spread = contact ? Math.min(0.14, recovery * 0.36) : low ? 0.04 : 0.14;
      const left = down ? 0.025 : phase === "sliding" ? -0.63 : -spread;
      const right = down ? 0.025 : phase === "sliding" ? -0.14 : spread;
      if (phase === "touchdown") skin.left = skin.right = 0;
      const step = dt * 5;
      skin.left += v2.clamp(left - skin.left, -step, step);
      skin.right += v2.clamp(right - skin.right, -step, step);
      const aimYaw = v2.clamp(angleDelta(skin.legYaw, angle), -MAX_HIP_TURN, MAX_HIP_TURN);
      const carry =
        stowed || raising || phase === "sprinting" || (holstered && skin.carrying)
          ? true
          : !holstered && !aim.ads && !firing && skin.carrying;
      const targetArmMode =
        air || down
          ? 0
          : phase === "climbing"
            ? 2
            : phase === "vaulting"
              ? 3
              : hasItem
                ? carry
                  ? 4
                  : 0
                : 1;
      const targetArmWeight =
        targetArmMode === 2 || targetArmMode === 3 || targetArmMode === 1
          ? saturate(1 - skin.equipment)
          : targetArmMode === 4
            ? saturate(skin.equipment * skin.run)
            : 0;
      if (entering) {
        skin.armMode = targetArmMode;
        skin.armWeight = targetArmWeight;
      } else {
        const armRate = down ? dt * 20 : targetArmMode !== skin.armMode ? dt * 10 : dt * 14;
        if (targetArmMode !== skin.armMode) {
          skin.armWeight = Math.max(0, skin.armWeight - armRate);
          if (skin.armWeight <= 0.12) {
            skin.armMode = targetArmMode;
          }
        } else {
          skin.armWeight += v2.clamp(targetArmWeight - skin.armWeight, -armRate, armRate);
        }
      }
      const armPhase =
        skin.armMode === 2
          ? skin.climbStride
          : skin.armMode === 3
            ? saturate((elapsed - travel.since) / 14)
            : stride;
      world.set(body, OperatorAim, {
        yaw: aimYaw,
        pitch,
        weight: skin.aimWeight,
        plant: skin.plant,
        left: skin.left,
        right: skin.right,
        armMode: skin.armMode,
        armWeight: skin.armWeight,
        armPhase,
        armEnergy: skin.run,
        armTime: (elapsed + alpha) / 60,
      });
      layers.setLayerParameter(body, "equipment", "item", stowed ? 1 : actions.item);
      layers.setLayerParameter(body, "equipment", "busy", stowed ? false : busy);
      layers.setLayerParameter(body, "equipment", "carry", carry);
      layers.setLayerParameter(body, "equipment", "strideTime", stride * cycle);
      const length = throwing ? 0.6 : 4 / 3;
      layers.setLayerParameter(
        body,
        "equipment",
        "actionTime",
        busy
          ? saturate((elapsed - action.start) / Math.max(1, action.completeAt - action.start)) *
              length
          : 0,
      );
    });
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
  function drawLobbyHero(stagePose: LobbyHeroPose | undefined, dt: number) {
    if (!stagePose) {
      if (!lobbyStage) return;
      stopOneShot(animation, lobbyStage.body);
      if (lobbyStage.gaitReady)
        world.setField(lobbyStage.body, AnimationStateMachine, "playing", false);
      for (const part of [
        lobbyStage.body,
        lobbyStage.held,
        lobbyStage.mag,
        lobbyStage.pack,
        lobbyStage.opticMount,
        ...lobbyStage.pedestalModels,
      ])
        world.setField(part, Model3D, "visible", false);
      world.setField(lobbyStage.halo, Primitive3D, "visible", false);
      world.setField(lobbyStage.shadow, Primitive3D, "visible", false);
      world.setField(lobbyStage.pedestalPlinth, Primitive3D, "visible", false);
      for (const accent of lobbyStage.pedestalAccents)
        world.setField(accent, Primitive3D, "visible", false);
      world.setField(lobbyStage.keyLight, Light3D, "intensity", 0);
      world.setField(lobbyStage.rimLight, Light3D, "intensity", 0);
      return;
    }
    const legend = legendById(selectedLegend.peek());
    const signature = guns.get(SIGNATURE_WEAPON_BY_LEGEND[legend.id]) ?? carbine;
    const activeMode = stagePose.mode ?? selectionStage.peek();
    const dramatic = activeMode === "selecting" || activeMode === "locked";
    if (!lobbyStage) {
      const base = outfit(localSlot, true);
      const pedestalRoot = node({});
      const deck = model("station-landing.voxel", { x: 0, y: 0, z: 0 }, pedestalRoot);
      const plinth = node({ y: -0.78, scaleX: 4.9, scaleY: 1.4, scaleZ: 4.9 }, pedestalRoot);
      world.add(plinth, Primitive3D, { kind: "box", castShadow: true, receiveShadow: true });
      world.add(plinth, Surface3D, { color: 0x161c24, roughness: 0.86, metalness: 0.16 });
      const cornerLeft = node(
        { x: -2.15, y: 0.04, z: 2.15, scaleX: 0.24, scaleY: 0.08, scaleZ: 0.24 },
        pedestalRoot,
      );
      const cornerRight = node(
        { x: 2.15, y: 0.04, z: 2.15, scaleX: 0.24, scaleY: 0.08, scaleZ: 0.24 },
        pedestalRoot,
      );
      for (const corner of [cornerLeft, cornerRight]) {
        world.add(corner, Primitive3D, { kind: "box", castShadow: false, receiveShadow: false });
        world.add(corner, Surface3D, {
          color: 0xff7a33,
          roughness: 0.35,
          metalness: 0.4,
          emissive: 0xff7a33,
          emissiveIntensity: 0.55,
        });
        world.setField(corner, Primitive3D, "visible", false);
      }
      const keyLight = node({ x: 1.1, y: 2.8, z: -2.1 }, pedestalRoot);
      world.add(keyLight, Light3D, {
        kind: "point",
        color: 0xf2f7ff,
        intensity: 0,
        range: 10,
      });
      const rimLight = node({ x: -1.5, y: 2.1, z: 1.8 }, pedestalRoot);
      world.add(rimLight, Light3D, {
        kind: "point",
        color: 0xff7a33,
        intensity: 0,
        range: 7,
      });
      world.setField(deck, Model3D, "visible", false);
      world.setField(plinth, Primitive3D, "visible", false);
      lobbyStage = {
        ...base,
        legendId: legend.id,
        stageMode: activeMode,
        time: 0,
        swapTimer: 0.25,
        pedestalRoot,
        pedestalModels: [deck],
        pedestalPlinth: plinth,
        pedestalAccents: [cornerLeft, cornerRight],
        keyLight,
        rimLight,
      };
    }
    const stage = lobbyStage;
    const entering = !stage.gaitReady || !world.getField(stage.body, Model3D, "visible");
    if (!stage.gaitReady) {
      world.add(stage.body, AnimationStateMachine, { machine: gait });
      stage.gaitReady = true;
    } else if (entering) {
      world.setField(stage.body, AnimationStateMachine, "playing", true);
    }
    const skinAsset = assets.asset("model3d", legend.model);
    const accentHex = legend.accentNumber & 0x00ffffff;
    if (
      stage.skinAsset !== skinAsset ||
      stage.legendId !== legend.id ||
      stage.stageMode !== activeMode ||
      entering
    ) {
      stopOneShot(animation, stage.body);
      stage.legendId = legend.id;
      stage.stageMode = activeMode;
      stage.skinAsset = skinAsset;
      stage.actions = signature;
      stage.swapTimer = activeMode === "locked" ? 0.14 : 0.26;
      world.setField(stage.body, Model3D, "skin", skinAsset);
      if (signature.kind === "gun") {
        world.setField(stage.held, Model3D, "source", signature.model);
        world.setField(stage.mag, Model3D, "source", signature.magazine);
      }
      const lobbyOptic = optics.get(LOBBY_OPTIC_BY_LEGEND[legend.id]);
      if (lobbyOptic !== undefined) world.setField(stage.opticMount, Model3D, "source", lobbyOptic);
      world.setField(stage.pedestalPlinth, Surface3D, "color", dramatic ? 0x0d1118 : 0x161c24);
      for (const accent of stage.pedestalAccents) {
        world.setField(accent, Surface3D, "color", accentHex);
        world.setField(accent, Surface3D, "emissive", accentHex);
        world.setField(accent, Surface3D, "emissiveIntensity", dramatic ? 0.9 : 0.45);
      }
      world.setField(stage.rimLight, Light3D, "color", accentHex);
    }
    stage.time += dt;
    stage.swapTimer = Math.max(0, stage.swapTimer - dt);
    world.setField(stage.keyLight, Light3D, "intensity", dramatic ? 3.4 : 0);
    world.setField(stage.rimLight, Light3D, "intensity", dramatic ? 2.1 : 0);
    world.set(stage.pedestalRoot, Transform3D, {
      x: stagePose.x,
      y: stagePose.y,
      z: stagePose.z,
      ...yaw(stagePose.yaw),
    });
    world.set(stage.root, Transform3D, { x: stagePose.x, y: stagePose.y, z: stagePose.z });
    // Heroic 3/4 stance with unobstructed valley backdrop behind head, torso & weapon
    world.set(stage.body, Transform3D, yaw(stagePose.yaw + (dramatic ? 0.44 : 0.5)));
    world.setField(stage.body, Model3D, "visible", true);
    world.setField(stage.held, Model3D, "visible", true);
    world.setField(stage.mag, Model3D, "visible", signature.kind === "gun");
    world.setField(
      stage.opticMount,
      Model3D,
      "visible",
      signature.kind === "gun" && optics.has(LOBBY_OPTIC_BY_LEGEND[legend.id]),
    );
    world.setField(stage.pack, Model3D, "visible", false);
    world.setField(stage.shadow, Primitive3D, "visible", true);
    world.setField(stage.halo, Primitive3D, "visible", false);
    for (const m of stage.pedestalModels) world.setField(m, Model3D, "visible", true);
    world.setField(stage.pedestalPlinth, Primitive3D, "visible", true);
    for (const accent of stage.pedestalAccents)
      world.setField(accent, Primitive3D, "visible", true);
    parameters.set(stage.body, "runTime", 0);
    parameters.set(stage.body, "strafeTime", 0);
    parameters.set(stage.body, "lateral", 0);
    parameters.set(stage.body, "movement", 0);
    parameters.set(stage.body, "pose", 0);
    parameters.set(stage.body, "equipment", 1);
    parameters.set(stage.body, "dive", 0);
    parameters.set(stage.body, "bank", 0);
    parameters.set(stage.body, "bankWeight", 0);
    parameters.set(stage.body, "recovery", 0);
    const raiseWeight = 1 - stage.swapTimer / (activeMode === "locked" ? 0.14 : 0.26);
    const swayYaw = (dramatic ? -0.14 : -0.16) + detSin(stage.time * 0.65) * 0.06;
    const swayPitch = (dramatic ? -0.2 : -0.24) + detSin(stage.time * 1.1) * 0.02;
    world.set(stage.body, OperatorAim, {
      yaw: swayYaw,
      pitch: swayPitch,
      weight: 0.45 + 0.35 * raiseWeight,
      plant: 1,
      left: -0.12,
      right: 0.12,
      armMode: 0,
      armWeight: 0,
      armPhase: 0,
      armEnergy: 0,
      armTime: stage.time,
    });
    layers.setLayerParameter(stage.body, "equipment", "item", signature.item);
    layers.setLayerParameter(stage.body, "equipment", "busy", false);
    layers.setLayerParameter(stage.body, "equipment", "carry", true);
    layers.setLayerParameter(stage.body, "equipment", "strideTime", (stage.time * 0.35) % cycle);
    layers.setLayerParameter(stage.body, "equipment", "actionTime", 0);
  }
  return {
    draw,
    drawLobbyHero,
    recoil,
    socket,
    trail,
    visible: (id: EntityId) => visible.has(id),
  };
}
export type Team = ReturnType<typeof operators>;
