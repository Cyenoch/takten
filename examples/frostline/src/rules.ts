import { makeNoise3D, Senses3D } from "@takten/ai/spatial";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import { AudioListener3D } from "@takten/audio/spatial3d";
import type { App, Plugin } from "@takten/core";
import {
  defineBinaryResource,
  NULL_ENTITY,
  Read,
  u16,
  type EntityId,
  type World,
} from "@takten/ecs";
import { readInput } from "@takten/input";
import { detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { NavAgent3D, stopAgent3D } from "@takten/navigation/spatial";
import { firstCapsuleHit } from "@takten/net";
import {
  CharacterMotor3D,
  claimMotor3D,
  createHitBuffer3D,
  driveMotor3D,
  Physics3D,
} from "@takten/physics3d";
import { intersectPlane3D, type ScreenRay3D } from "@takten/render";
import { markSceneOwned, requestScene } from "@takten/scene/runtime";
import { addTransform3D, Transform3D } from "@takten/transform";
import { reloadSounds } from "./royale/soundscape";
import { mix } from "./mix";
import { ActionOutcome, Control } from "./control";
import { composeMatch } from "./royale/composition";
import { royaleLayout } from "./royale/layout";
import { Match as RoyaleMatch, Member } from "./royale/match";
import type { Entry } from "./royale/roster";
import { squad } from "./bots";
import { grenades, releaseTick } from "./grenades";
import { bindTargets, coverLayer, shotView, ShotViews, Targets } from "./hits";
import { inventory } from "./inventory";
import { aimPull, aimStick, controls, firePull, stopPull } from "./input";
import { aimAssist, muzzleHeight, spotted } from "./sight";
import {
  AcousticFloor,
  Footstep,
  Collected,
  Eliminated,
  Hit,
  Round,
  Soldier,
  Supply,
  entrants,
  Frag,
  Detonated,
  isGun,
  packs,
  supplies,
  type Gun,
  Shot,
  Tactics,
  relay,
  relayEntity,
  foreshortening,
  weapons,
  type Match,
  type Fighter,
} from "./state";
import { exposed, forecast, startStorm } from "./storm";
import { footfall, Tracks } from "./tracks";

const Matches = defineBinaryResource("Matches", { played: u16() });

function hitRank(kind: Match["hitKind"]) {
  return kind === "killed" ? 2 : kind === "broken" ? 1 : 0;
}

type Controller = (app: App, id: EntityId) => "human" | "bot" | "observer" | "retired" | undefined;

function matchStep(app: App, start: "menu" | "match", controller?: Controller) {
  const { world } = app;
  const targets = bindTargets(app);
  const physics = app.get(Physics3D);
  const input = readInput(app, controls);
  const assets = app.tryGet(Assets);
  const rounds = world.query(Round);
  const networked = app.components.has(Control.name);
  const controlled = (id: EntityId) =>
    controller?.(app, id) === "human" ||
    (networked && world.has(id, Control) && world.getField(id, Control, "generation") !== 0);
  const squadStep = squad(app, controlled);
  const assist = aimAssist(app);
  const tracks = world.resource(Tracks);
  const combatants = world.query(Soldier, Read(Transform3D), Read(CharacterMotor3D));
  const pack = inventory(app);
  const explosives = grenades(app, hurt);
  const ears = world.query(Read(AudioListener3D), Transform3D);
  const move = { x: 0, y: 0 },
    aim = { x: 0, y: 0 },
    mouse = { x: 0, y: 0 };
  const aimRay: ScreenRay3D = {
    origin: { x: 0, y: 0, z: 0 },
    direction: { x: 0, y: 0, z: -1 },
    near: 0,
    far: 1,
  };
  const upNormal = { x: 0, y: 1, z: 0 };
  const groundPlaneOrigin = { x: 0, y: 0, z: 0 };
  const muzzlePlaneOrigin = { x: 0, y: muzzleHeight, z: 0 };
  const shotOrigin = { x: 0, y: muzzleHeight, z: 0 };
  const shotDir = { x: 0, y: 0, z: 0 };
  const shotLayers = { ...coverLayer, exclude: NULL_ENTITY as EntityId };
  const cover = createHitBuffer3D();
  const dropOrigin = { x: 0, y: 0.46, z: 0 };
  const dropDir = { x: 0, y: 0, z: 0 };
  const dropHit = createHitBuffer3D();
  const shooterFacing = { aimX: 0, aimZ: -1, dash: 0 };
  const motorIntent = { x: 0, z: 0, acceleration: 0 };
  const sound = assets && {
    reload: reloadSounds(app, assets),
    crack: assets.asset("sound", "shield-break.wav"),
    wound: assets.asset("sound", "wound.wav"),
    hit: assets.asset("sound", "hit.wav"),
    kill: assets.asset("sound", "elimination.wav"),
    storm: assets.asset("sound", "ring-tick.wav"),
    won: assets.asset("sound", "win.wav"),
    lost: assets.asset("sound", "lost.wav"),
  };

  function dropLoot(round: Match, slot: number, x: number, z: number) {
    const kind = supplies[(slot + round.elapsed) % supplies.length]!;
    // Deterministic radial offset so elimination drops never stack on the exact death point or clip cover.
    const angle = (((slot * 37 + round.elapsed * 13) % 360) * Math.PI) / 180;
    const dx = detCos(angle);
    const dz = detSin(angle);
    let dropX = x;
    let dropZ = z;
    if (physics.stepIndex !== undefined) {
      dropOrigin.x = x;
      dropOrigin.z = z;
      dropDir.x = dx;
      dropDir.z = dz;
      const clearance = physics.rayFirst(dropOrigin, dropDir, 0.85, dropHit, coverLayer)
        ? Math.max(0, dropHit.distance - 0.22)
        : 0.65;
      dropX = x + dx * clearance;
      dropZ = z + dz * clearance;
    }
    const dropId = world.spawn();
    markSceneOwned(world, dropId);
    addTransform3D(world, dropId, { x: dropX, z: dropZ });
    world.add(dropId, Supply, { kind, dropped: false });
  }

  function hurt(round: Match, id: EntityId, points: number, source?: EntityId, origin?: Vec3) {
    const victimHealth = world.getField(id, Soldier, "health");
    if (!victimHealth) return 0;
    if (
      source !== undefined &&
      source !== id &&
      world.has(source, Member) &&
      world.getField(source, Member, "squad") &&
      world.getField(source, Member, "squad") === world.getField(id, Member, "squad")
    )
      return 0;
    const victimArmor = world.getField(id, Soldier, "armor");
    const victimSlot = world.getField(id, Soldier, "slot");
    const absorbed = source !== undefined ? Math.min(victimArmor, points) : 0;
    const damage = Math.min(victimHealth, points - absorbed);
    const dealt = damage + absorbed;
    const hereX = world.getField(id, Transform3D, "x");
    const hereZ = world.getField(id, Transform3D, "z");
    const fromX =
      origin !== undefined
        ? origin.x
        : source !== undefined
          ? world.getField(source, Transform3D, "x")
          : hereX;
    const fromY =
      origin !== undefined
        ? origin.y
        : source !== undefined
          ? world.getField(source, Transform3D, "y")
          : 0;
    const fromZ =
      origin !== undefined
        ? origin.z
        : source !== undefined
          ? world.getField(source, Transform3D, "z")
          : hereZ;
    const hasFrom = origin !== undefined || source !== undefined;
    world.set(id, Soldier, {
      health: victimHealth - damage,
      armor: victimArmor - absorbed,
      hurt: round.elapsed,
      sourceX: hasFrom ? fromX - hereX : 0,
      sourceZ: hasFrom ? fromZ - hereZ : 0,
    });
    const killed = damage === victimHealth;
    if (sound && id === relayEntity(world, "player") && source !== undefined)
      emitSound(world, sound.wound, { bus: mix.feedback, volume: 0.38, priority: 4 });
    if (!killed && id !== relayEntity(world, "player") && hasFrom && world.has(id, Senses3D)) {
      if (!world.getField(id, Senses3D, "visible")) {
        world.set(id, Senses3D, {
          known: true,
          evidence: "noise",
          lastX: fromX,
          lastY: fromY,
          lastZ: fromZ,
          lastStep: app.stepIndex,
        });
      }
    }
    if (source !== undefined && source !== id) {
      if (killed)
        world.setField(source, Soldier, "kills", world.getField(source, Soldier, "kills") + 1);
      if (source === relayEntity(world, "player")) {
        round.damage += dealt;
        round.hit = round.elapsed;
        const broken = absorbed > 0 && absorbed === victimArmor;
        if (broken) round.armorBreak = round.elapsed;
        const eyeX = world.getField(source, Transform3D, "x");
        const eyeZ = world.getField(source, Transform3D, "z");
        shooterFacing.aimX = world.getField(source, Soldier, "aimX");
        shooterFacing.aimZ = world.getField(source, Soldier, "aimZ");
        shooterFacing.dash = world.getField(source, Soldier, "dash");
        if (spotted(physics, eyeX, eyeZ, shooterFacing, hereX, hereZ)) {
          const kind: Match["hitKind"] = killed ? "killed" : broken ? "broken" : "normal";
          world.events.emit(Hit, (event) => {
            event.victim = id;
            event.x = hereX;
            event.z = hereZ;
            event.damage = dealt;
            event.kind = kind;
          });
          if (round.hitAt === round.elapsed) {
            if (round.hitSlot === victimSlot) {
              round.hitPoints += dealt;
              if (hitRank(kind) > hitRank(round.hitKind)) round.hitKind = kind;
              round.hitX = hereX;
              round.hitZ = hereZ;
            } else if (
              hitRank(kind) > hitRank(round.hitKind) ||
              (hitRank(kind) === hitRank(round.hitKind) && dealt > round.hitPoints)
            ) {
              round.hitPoints = dealt;
              round.hitKind = kind;
              round.hitSlot = victimSlot;
              round.hitX = hereX;
              round.hitZ = hereZ;
            }
          } else {
            const chain = round.hitSlot === victimSlot && round.elapsed - round.hitAt < 18;
            round.hitPoints = (chain ? round.hitPoints : 0) + dealt;
            round.hitKind = kind;
            round.hitAt = round.elapsed;
            round.hitSlot = victimSlot;
            round.hitX = hereX;
            round.hitZ = hereZ;
          }
        }
        if (killed) round.lastKill = round.elapsed;
      }
    }
    if (killed) {
      world.events.emit(Eliminated, (event) => {
        event.victim = id;
        event.x = hereX;
        event.z = hereZ;
      });
      if (!networked && id === relayEntity(world, "player")) {
        round.phase = "defeat";
        round.eliminatedBy =
          source === undefined ? entrants : world.getField(source, Soldier, "slot");
      } else {
        dropLoot(round, victimSlot, hereX, hereZ);
        if (!networked) world.commands.destroy(id);
        round.alive--;
        if (round.alive === 1) round.phase = "victory";
      }
    }
    return dealt;
  }

  function volley(round: Match, id: EntityId, actor: Fighter, at: Vec3, weapon: Gun) {
    const gun = weapons[weapon];
    const view = shotView(app, targets, id, actor.slot);
    const hero = (!networked && id === relayEntity(world, "player")) || controlled(id);
    const heavy = weapon === "scatter";
    const precision = weapon === "marksman";
    shotOrigin.x = at.x;
    shotOrigin.z = at.z;
    makeNoise3D(world, at, precision ? 27 : heavy ? 21 : 17, id);
    if (!controlled(id)) {
      actor[weapon]--;
      actor.cooldown = hero ? gun.interval : heavy ? 42 : precision ? 40 : 10;
      actor.recoil = heavy ? 1.6 : precision ? 1.4 : 1;
    }
    if (hero) round.shots++;
    shotLayers.exclude = id;
    const shotDamage = hero ? gun.damage : heavy ? 7 : precision ? 36 : 10;
    for (let i = 0; i < gun.pellets; i++) {
      const spread = heavy
        ? (i - (gun.pellets - 1) / 2) * 0.047 + (world.rng.nextFloat() - 0.5) * 0.025
        : (world.rng.nextFloat() - 0.5) * actor.heat * (precision ? 0.01 : hero ? 0.088 : 0.15);
      const c = detCos(spread),
        s = detSin(spread);
      shotDir.x = actor.aimX * c - actor.aimZ * s;
      shotDir.y = 0;
      shotDir.z = actor.aimZ * c + actor.aimX * s;
      const blocked = physics.rayFirst(shotOrigin, shotDir, gun.range, cover, shotLayers);
      const hit = firstCapsuleHit(targets.history, view, {
        origin: shotOrigin,
        direction: shotDir,
        metres: gun.range,
        shooter: actor.slot,
        coverDistance: blocked ? cover.distance : undefined,
        eligible: targets.eligible,
      });
      const distance = hit?.distance ?? (blocked ? cover.distance : gun.range);
      const ev = world.events.alloc(Shot);
      ev.owner = id;
      ev.weapon = weapon;
      ev.y = shotOrigin.y;
      ev.hitTick = view.tick;
      ev.hitFraction = view.fraction;
      ev.hitReason = view.reason;
      ev.coverRevision = view.revision;
      ev.pellet = i;
      ev.x = at.x;
      ev.z = at.z;
      ev.endX = at.x + shotDir.x * distance;
      ev.endZ = at.z + shotDir.z * distance;
      ev.distance = distance;
      ev.heavy = heavy;
      ev.precision = precision;
      ev.victim = hit ? (hit.life as EntityId) : NULL_ENTITY;
      ev.wall = blocked && !hit;
      ev.damage = 0;
      ev.lethal = false;
      ev.armorBroken = false;
      if (ev.victim !== NULL_ENTITY) {
        const armor = world.getField(ev.victim, Soldier, "armor");
        ev.damage = hurt(round, ev.victim, shotDamage, id);
        ev.armorBroken = armor > 0 && ev.damage >= armor;
        ev.lethal = world.getField(ev.victim, Soldier, "health") === 0;
        if (round.phase !== "active") break;
      }
    }
    if (!controlled(id)) actor.heat = Math.min(1, actor.heat + 0.24);
  }

  function orient(round: Match) {
    const turn = Number(input.justPressed("turnRight")) - Number(input.justPressed("turnLeft"));
    const held = Number(input.pressed("turnRight")) - Number(input.pressed("turnLeft"));
    const direction = turn || (!round.turnTicks && held);
    if (direction) {
      round.turnTo += (direction * Math.PI) / 4;
      round.turnTicks = 15;
    }
    if (!round.turnTicks) return;
    // A tap advances one octant. The remaining eased displacement is
    // recalculated each step so a reversal can start mid-turn.
    const left = (round.turnTicks - 1) / round.turnTicks;
    round.turnTicks--;
    round.heading += (round.turnTo - round.heading) * (1 - left * left);
    ears.each((_, _listener, pose) => {
      pose.qy = -detSin(round.heading / 2);
      pose.qw = detCos(round.heading / 2);
    });
  }

  function playerInput(id: EntityId, player: Fighter, at: Vec3, round: Match) {
    orient(round);
    const c = detCos(round.heading);
    const s = detSin(round.heading);
    input.vector("move", move);
    const right = move.x;
    move.x = c * right - s * move.y;
    move.y = s * right + c * move.y;
    pack.update(round, player, at);
    input.vector("touchAim", aim);
    const touch = detHypot(aim.x, aim.y) >= aimPull;
    if (!touch) input.vector("aim", aim);
    const choosing = input.pressed("inspect") || input.pressed("wheel");
    const grenade = player.weapon === "grenade";
    const gun = isGun(player.weapon);
    const released = grenade && input.justPressed("throw");
    let pull = detHypot(aim.x, aim.y);
    if (released) {
      const { dx, dy } = input.gesture("throw");
      aim.x = dx;
      aim.y = dy;
      pull = Math.min(
        1,
        (detHypot(dx, dy) / aimStick.radius - aimStick.deadzone) / (1 - aimStick.deadzone),
      );
    }
    const stickActive = pull >= aimPull || released;
    const confirm = input.pressed("fire") || input.justPressed("fire");
    const touchFire =
      touch && gun && pull >= (player.trigger === "touchFire" ? stopPull : firePull);
    const firing = confirm || touchFire || (gun && !touch && stickActive) || released;
    // After a menu or a completed throw, require the stick and trigger to return to neutral.
    if (choosing) player.trigger = "blocked";
    else if (!firing && (!stickActive || player.trigger !== "blocked")) player.trigger = "ready";
    const stick = stickActive && player.trigger !== "blocked";
    if (!stick || !gun) player.tracking = 0;
    const pointer = input.pointer;
    // A parked mouse must not take back aim when the right stick returns to neutral.
    input.delta("mouse", mouse);
    if (stick) player.pointerAim = false;
    else if (mouse.x || mouse.y || pointer.justPressed()) player.pointerAim = true;
    const locked = grenade && player.busy > packs.grenade.duration - releaseTick;
    if (!choosing && !locked) {
      if (stick) {
        const x = aim.x;
        const z = aim.y / foreshortening;
        const length = detHypot(x, z);
        if (length > 0.06) {
          player.aimX = (x * c - z * s) / length;
          player.aimZ = (x * s + z * c) / length;
          if (gun) assist(at, player);
        }
        if (grenade) {
          player.throwRange = Math.min(12, Math.max(2.5, pull * 12));
        }
      } else if (player.pointerAim && pointer.ray3D(aimRay)) {
        const hit = intersectPlane3D(
          aimRay,
          grenade ? groundPlaneOrigin : muzzlePlaneOrigin,
          upNormal,
        );
        if (hit) {
          const dx = hit.x - at.x;
          const dz = hit.z - at.z;
          const length = detHypot(dx, dz);
          if (length > 0.08) {
            player.aimX = dx / length;
            player.aimZ = dz / length;
          }
          if (grenade) {
            player.throwRange = Math.min(12, Math.max(2.5, length));
          }
        }
      }
    }
    if (player.dashWait) player.dashWait--;
    if (
      !choosing &&
      input.buffered("dash", 7) &&
      !player.dashWait &&
      !(player.weapon === "grenade" && player.busy)
    ) {
      input.consume("dash");
      if (!isGun(player.weapon)) player.busy = 0;
      const length = detHypot(move.x, move.y);
      player.dashX = length ? move.x / length : player.aimX;
      player.dashZ = length ? move.y / length : player.aimZ;
      player.dash = 12;
      player.dashWait = 112;
      makeNoise3D(world, at, 9, id);
    }
    const shooting = firing && player.trigger !== "blocked";
    const useBuffered = input.buffered("use", 7);
    if (!isGun(player.weapon) && ((shooting && player.trigger === "ready") || useBuffered)) {
      if (pack.use(round, player, player.weapon) && useBuffered) input.consume("use");
    }
    if (shooting) player.trigger = touchFire ? "touchFire" : "held";
    const speed = player.busy ? (isGun(player.weapon) ? 4.1 : 3.2) : shooting ? 4.65 : 6;
    const dashing = player.dash > 0;
    motorIntent.acceleration = dashing ? 0 : world.getField(id, CharacterMotor3D, "acceleration");
    const generation =
      world.getField(id, CharacterMotor3D, "owner") === 1
        ? world.getField(id, CharacterMotor3D, "generation")
        : claimMotor3D(world, id, 1);
    motorIntent.x = dashing ? player.dashX * 14 : move.x * speed;
    motorIntent.z = dashing ? player.dashZ * 14 : move.y * speed;
    driveMotor3D(world, id, generation, motorIntent);
    if (dashing) player.dash--;
    return shooting;
  }

  return (_world: World, dt: number) =>
    rounds.each((match, round) => {
      const player = relayEntity(world, "player");
      if (input.justPressed("restart")) {
        const matches = world.resource(Matches);
        matches.played = Math.max(1, matches.played + 1);
        requestScene(world, relay);
        return;
      }
      if (input.justPressed("title")) {
        world.resource(Matches).played = 0;
        requestScene(world, relay);
        return;
      }
      const begin = input.justPressed("begin") || (start === "match" && app.stepIndex === 0);
      if (round.phase === "menu") {
        input.vector("move", move);
        if (!world.resource(Matches).played && !begin && !move.x && !move.y) return;
        round.phase = "active";
        tracks.count = 0;
        tracks.next = 0;
        startStorm(round, world.rng.nextFloat());
      }
      if (round.phase !== "active") {
        explosives.advance(round, player, dt);
        round.finished++;
        if (begin && round.finished > 18) {
          world.resource(Matches).played++;
          requestScene(world, relay);
        }
        return;
      }
      round.elapsed++;
      const status = round.ring;
      forecast(round);
      if (sound && status !== round.ring && round.ring === "closing")
        emitSound(world, sound.storm, { bus: mix.feedback, volume: 0.34, priority: 3 });
      const local =
        world.isActive(player) &&
        world.has(player, Soldier) &&
        controller?.(app, player) === undefined &&
        !controlled(player);
      const here = local ? world.get(player, Transform3D) : undefined;
      const trigger =
        here && world.mutate(player, Soldier, (hero) => playerInput(player, hero, here, round));
      squadStep(round, dt);
      explosives.advance(round, player, dt);
      const stormCadence = Math.max(1, Math.round(0.5 / dt));
      combatants.each((id, actor, at, motor) => {
        if (!actor.health || round.phase !== "active") return;
        if (round.elapsed % stormCadence === 0 && exposed(round, at)) {
          hurt(round, id, round.ring === "final" ? 19 : 4 + round.stage * 2);
          if (!actor.health || round.phase !== "active") return;
        }
        const stride = actor.stride;
        actor.stride = (stride + Math.min(motor.gait, 6) / 162) % 1;
        if (actor.dash > 0 && actor.dash % 3 === 0) {
          footfall(tracks, round.elapsed, actor.slot, at, actor.dashX, actor.dashZ, 0, true);
        }
        if (
          !actor.dash &&
          motor.gait > 0.25 &&
          Math.floor(stride * 2) !== Math.floor(actor.stride * 2)
        ) {
          footfall(
            tracks,
            round.elapsed,
            actor.slot,
            at,
            motor.relativeVx / motor.gait,
            motor.relativeVz / motor.gait,
            actor.stride > 0.5 ? 0.14 : -0.14,
          );
          if (sound && here && motor.support && detHypot(at.x - here.x, at.z - here.z) < 13) {
            world.events.emit(Footstep, (step) => {
              step.actor = id;
              step.support = motor.support;
              step.x = at.x;
              step.y = at.y;
              step.z = at.z;
              step.weight = 0.55 + 0.45 * Math.min(1, motor.gait / 4);
            });
          }
        }
        if (controlled(id)) {
          const generation = world.getField(id, Control, "generation");
          const launch = world.getField(id, Control, "launch");
          if (world.getField(id, Control, "fire") && isGun(actor.weapon)) {
            volley(round, id, actor, at, actor.weapon);
            world.events.emit(ActionOutcome, (e) => {
              e.seat = actor.slot + 1;
              e.controlGen = generation;
              e.inputSeq = world.getField(id, Control, "sequence");
              e.action = 1;
              e.accepted = true;
              e.projectile = NULL_ENTITY;
            });
          }
          if (launch) {
            const projectile = explosives.launch(id, at, actor, false);
            world.events.emit(ActionOutcome, (e) => {
              e.seat = actor.slot + 1;
              e.controlGen = generation;
              e.inputSeq = launch;
              e.action = 2;
              e.accepted = projectile !== undefined;
              e.projectile = projectile ?? NULL_ENTITY;
            });
          }
          return;
        }
        actor.heat = Math.max(0, actor.heat - 0.018);
        actor.recoil = Math.max(0, actor.recoil - 0.165);
        if (actor.cooldown) actor.cooldown--;
        const weapon = actor.weapon;
        if (!isGun(weapon)) {
          if (actor.busy) {
            actor.busy--;
            if (weapon === "grenade" && actor.busy === packs.grenade.duration - releaseTick)
              explosives.launch(id, at, actor);
            if (!actor.busy) pack.finish(round, actor, weapon);
          }
          return;
        }
        const gun = weapons[weapon];
        if (actor.busy) {
          if (!--actor.busy) actor[weapon] = gun.magazine;
          return;
        }
        const reloadRequested =
          id === player &&
          !input.pressed("inspect") &&
          input.buffered("reload", 7) &&
          actor[weapon] < gun.magazine;
        if (actor[weapon] === 0 || reloadRequested) {
          if (reloadRequested) input.consume("reload");
          actor.busy = gun.reload;
          if (sound && id === player)
            emitSound(world, sound.reload[weapon][actor[weapon] === 0 ? 1 : 0]!, {
              bus: mix.weapons,
              volume: 0.32,
              priority: 3,
              until: () =>
                !world.isAlive(id) ||
                world.getField(id, Soldier, "weapon") !== weapon ||
                !world.getField(id, Soldier, "busy"),
            });
          return;
        }
        if (
          actor.cooldown ||
          physics.stepIndex === undefined ||
          !targets.history.has(app.stepIndex)
        )
          return;
        const driver = controller?.(app, id);
        if (driver === "human" || (driver === undefined && id === player)) {
          if (driver === "human" ? actor.trigger === "held" : trigger)
            volley(round, id, actor, at, weapon);
        } else {
          if (!world.has(id, Tactics)) return;
          const burst = world.getField(id, Tactics, "burst");
          if (!burst) return;
          const target = world.getField(id, Tactics, "target");
          if (target === NULL_ENTITY || !world.isActive(target) || !world.has(target, Soldier))
            return;
          if (!world.getField(target, Soldier, "health")) return;
          volley(round, id, actor, at, weapon);
          world.setField(id, Tactics, "burst", burst - 1);
          if (burst === 1) actor.cooldown = 36 + Math.floor(world.rng.nextFloat() * 24);
        }
      });
      if (sound && round.hit === round.elapsed) {
        const killed = round.lastKill === round.elapsed;
        const shattered = round.armorBreak === round.elapsed;
        emitSound(world, killed ? sound.kill : shattered ? sound.crack : sound.hit, {
          bus: mix.feedback,
          priority: killed || shattered ? 6 : 5,
          volume: killed ? 0.67 : shattered ? 0.61 : 0.5,
        });
      }
      if (round.phase !== "active") {
        world.set(match, RoyaleMatch, { phase: "results", phaseStart: app.stepIndex + 1 });
        if (sound)
          emitSound(world, round.phase === "victory" ? sound.won : sound.lost, {
            bus: mix.feedback,
            priority: 6,
            volume: 0.58,
          });
        combatants.each((id) => {
          if (world.has(id, NavAgent3D)) stopAgent3D(world, id);
        });
      }
    });
}

export function battle(
  start: "menu" | "match" | "client",
  controller?: Controller,
  mode: Entry = "solo",
): Plugin {
  return {
    name: "frostline",
    requires: ["navigation3d", "perception3d", "physics3d"],
    build(b) {
      b.component(Round, Soldier, Tactics, Supply, Frag, AcousticFloor)
        .resource(Matches, Tracks, Targets, ShotViews)
        .event(Shot, Eliminated, Collected, Detonated, Footstep, Hit);
      if (start === "client") return;
      b.component(...royaleLayout.components).event(...royaleLayout.events);
      b.startup((app) => composeMatch(app, start === "menu" ? mode : undefined));
      b.system("update", "frostline.battle", (app) => matchStep(app, start, controller));
    },
  };
}
