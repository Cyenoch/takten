import { makeNoise3D } from "@takten/ai/spatial";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import { AudioListener3D, emitSound3D } from "@takten/audio/spatial3d";
import type { App, Plugin } from "@takten/core";
import { defineBinaryResource, NULL_ENTITY, Read, u16, type EntityId } from "@takten/ecs";
import { readInput } from "@takten/input";
import { detCos, detHypot, detSin, type Vec3 } from "@takten/math";
import { NavAgent3D, stopAgent3D } from "@takten/navigation/spatial";
import { CharacterMotor3D, driveMotor3D, Physics3D } from "@takten/physics3d";
import { requestScene } from "@takten/scene/runtime";
import { Transform3D } from "@takten/transform";
import { mix } from "./mix";
import { squad } from "./bots";
import { grenades, releaseTick } from "./grenades";
import { inventory } from "./inventory";
import { aimPull, aimStick, controls, firePull, stopPull } from "./input";
import { aimAssist, muzzleHeight, spotted } from "./sight";
import {
  Collected,
  Eliminated,
  Round,
  Soldier,
  Supply,
  entrants,
  pitch,
  Frag,
  Detonated,
  isGun,
  packs,
  viewHeight,
  type Gun,
  Shot,
  Tactics,
  relay,
  foreshortening,
  weapons,
  type Match,
  type Fighter,
} from "./state";
import { exposed, forecast, startStorm } from "./storm";
import { footfall, Tracks } from "./tracks";

const Matches = defineBinaryResource("Matches", { played: u16() });

function matchStep(app: App) {
  const { world } = app;
  const physics = app.get(Physics3D);
  const input = readInput(app, controls);
  const assets = app.get(Assets);
  const players = world.query(Round, Soldier, Read(Transform3D));
  const squadStep = squad(app);
  const assist = aimAssist(app);
  const tracks = world.resource(Tracks);
  const combatants = world.query(Soldier, Read(Transform3D), Read(CharacterMotor3D));
  const pack = inventory(app);
  const explosives = grenades(app, hurt);
  const ears = world.query(Read(AudioListener3D), Transform3D);
  const move = { x: 0, y: 0 },
    aim = { x: 0, y: 0 },
    mouse = { x: 0, y: 0 };
  const sound = {
    rifle: [assets.asset("sound", "rifle-a.wav"), assets.asset("sound", "rifle-b.wav")],
    scatter: assets.asset("sound", "scatter.wav"),
    reload: assets.asset("sound", "reload.wav"),
    marksman: assets.asset("sound", "marksman.wav"),
    crack: assets.asset("sound", "crack.wav"),
    wound: assets.asset("sound", "wound.wav"),
    hit: assets.asset("sound", "hit.wav"),
    kill: assets.asset("sound", "eliminate.wav"),
    slide: assets.asset("sound", "slide.wav"),
    storm: assets.asset("sound", "siren.wav"),
    won: assets.asset("sound", "win.wav"),
    lost: assets.asset("sound", "lost.wav"),
    foot: assets.asset("sound", "step.wav"),
    boots: assets.asset("sound", "powder-a.wav"),
  };

  function hurt(round: Match, id: EntityId, points: number, source?: EntityId, origin?: Vec3) {
    const victim = world.get(id, Soldier);
    if (!victim.health) return 0;
    const absorbed = source !== undefined ? Math.min(victim.armor, points) : 0;
    const damage = Math.min(victim.health, points - absorbed);
    const from = origin ?? (source !== undefined ? world.get(source, Transform3D) : undefined);
    const here = world.get(id, Transform3D);
    world.set(id, Soldier, {
      health: victim.health - damage,
      armor: victim.armor - absorbed,
      hurt: round.elapsed,
      sourceX: from ? from.x - here.x : 0,
      sourceZ: from ? from.z - here.z : 0,
    });
    const killed = damage === victim.health;
    if (victim.slot === 0 && source !== undefined)
      emitSound(world, sound.wound, { bus: mix.feedback, volume: 0.38, priority: 4 });
    if (source !== undefined && source !== id) {
      const shooter = world.get(source, Soldier);
      if (killed) world.setField(source, Soldier, "kills", shooter.kills + 1);
      if (shooter.slot === 0) {
        round.damage += damage + absorbed;
        round.hit = round.elapsed;
        const broken = absorbed > 0 && absorbed === victim.armor;
        if (broken) round.armorBreak = round.elapsed;
        const eye = world.get(source, Transform3D);
        if (spotted(physics, eye.x, eye.z, shooter, here.x, here.z)) {
          const chain = round.hitSlot === victim.slot && round.elapsed - round.hitAt < 18;
          const shattered = chain && round.hitAt === round.elapsed && round.hitKind === "broken";
          round.hitPoints = (chain ? round.hitPoints : 0) + damage + absorbed;
          round.hitKind = killed ? "killed" : broken || shattered ? "broken" : "normal";
          round.hitAt = round.elapsed;
          round.hitSlot = victim.slot;
          round.hitX = here.x;
          round.hitZ = here.z;
        }
        if (killed) round.lastKill = round.elapsed;
      }
    }
    if (killed) {
      world.events.emit(Eliminated, (event) => {
        event.victim = id;
        event.x = here.x;
        event.z = here.z;
      });
      if (victim.slot === 0) {
        round.phase = "defeat";
        round.eliminatedBy =
          source === undefined ? entrants : world.getField(source, Soldier, "slot");
      } else {
        world.commands.destroy(id);
        round.alive--;
        if (round.alive === 1) round.phase = "victory";
      }
    }
    return damage + absorbed;
  }

  function volley(round: Match, id: EntityId, actor: Fighter, at: Vec3, weapon: Gun) {
    const gun = weapons[weapon];
    const hero = actor.slot === 0;
    const heavy = weapon === "scatter";
    const precision = weapon === "marksman";
    const origin = { x: at.x, y: muzzleHeight, z: at.z };
    const variation = world.rng.nextFloat();
    const sample = weapon === "rifle" ? sound.rifle[variation < 0.5 ? 0 : 1]! : sound[weapon];
    emitSound3D(world, sample, {
      at: origin,
      minDistance: 3,
      maxDistance: 25,
      bus: mix.weapons,
      volume: hero ? 0.56 : 0.32,
      pitch: 0.96 + 0.08 * variation,
      priority: hero ? 3 : 1,
      obstruction: { layers: 1, occludedGain: 0.32, body: id },
    });
    makeNoise3D(world, at, precision ? 27 : heavy ? 21 : 17, id);
    actor[weapon]--;
    actor.cooldown = hero ? gun.interval : 10;
    actor.recoil = heavy ? 1.6 : precision ? 1.4 : 1;
    if (hero) round.shots++;
    for (let i = 0; i < gun.pellets; i++) {
      const spread = heavy
        ? (i - (gun.pellets - 1) / 2) * 0.047 + (world.rng.nextFloat() - 0.5) * 0.025
        : (world.rng.nextFloat() - 0.5) * actor.heat * (precision ? 0.01 : hero ? 0.088 : 0.15);
      const c = detCos(spread),
        s = detSin(spread);
      const direction = {
        x: actor.aimX * c - actor.aimZ * s,
        y: 0,
        z: actor.aimZ * c + actor.aimX * s,
      };
      const hits = physics.ray(origin, direction, gun.range, { layers: 3, exclude: id });
      const hit = hits.find(
        (item) =>
          !world.has(item.body, Soldier) || world.getField(item.body, Soldier, "health") > 0,
      );
      const distance = hit?.distance ?? gun.range;
      const ev = world.events.alloc(Shot);
      ev.owner = id;
      ev.pellet = i;
      ev.x = at.x;
      ev.z = at.z;
      ev.endX = at.x + direction.x * distance;
      ev.endZ = at.z + direction.z * distance;
      ev.distance = distance;
      ev.heavy = heavy;
      ev.precision = precision;
      ev.victim = hit && world.has(hit.body, Soldier) ? hit.body : NULL_ENTITY;
      ev.wall = !!hit && ev.victim === NULL_ENTITY;
      ev.damage = 0;
      ev.lethal = false;
      ev.armorBroken = false;
      if (ev.victim !== NULL_ENTITY) {
        const armor = world.getField(ev.victim, Soldier, "armor");
        ev.damage = hurt(round, ev.victim, hero ? gun.damage : 10, id);
        ev.armorBroken = armor > 0 && ev.damage >= armor;
        ev.lethal = world.getField(ev.victim, Soldier, "health") === 0;
        if (round.phase !== "active") break;
      }
    }
    actor.heat = Math.min(1, actor.heat + 0.24);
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
    if (
      !choosing &&
      !locked &&
      (stick || (player.pointerAim && pointer.seen && pointer.canvasHeight))
    ) {
      const x = stick ? aim.x : pointer.x - pointer.canvasWidth / 2;
      const ground =
        grenade && !stick ? (1.06 * detCos(pitch) * pointer.canvasHeight) / viewHeight : 0;
      const z = (stick ? aim.y : pointer.y - pointer.canvasHeight / 2 - ground) / foreshortening;
      const length = detHypot(x, z);
      if (length > (stick ? 0.06 : 3)) {
        player.aimX = (x * c - z * s) / length;
        player.aimZ = (x * s + z * c) / length;
        if (stick && gun) assist(at, player);
      }
      if (grenade) {
        const range = stick ? pull * 12 : (length * viewHeight) / pointer.canvasHeight;
        player.throwRange = Math.min(12, Math.max(2.5, range));
      }
    }
    if (player.dashWait) player.dashWait--;
    if (
      !choosing &&
      input.justPressed("dash") &&
      !player.dashWait &&
      !(player.weapon === "grenade" && player.busy)
    ) {
      if (!isGun(player.weapon)) player.busy = 0;
      const length = detHypot(move.x, move.y);
      player.dashX = length ? move.x / length : player.aimX;
      player.dashZ = length ? move.y / length : player.aimZ;
      player.dash = 12;
      player.dashWait = 112;
      emitSound(world, sound.slide, { bus: mix.movement, volume: 0.24 });
    }
    const shooting = firing && player.trigger !== "blocked";
    if (
      !isGun(player.weapon) &&
      ((shooting && player.trigger === "ready") || input.justPressed("use"))
    ) {
      pack.use(round, player, player.weapon);
    }
    if (shooting) player.trigger = touchFire ? "touchFire" : "held";
    const speed = player.busy ? (isGun(player.weapon) ? 4.1 : 3.2) : shooting ? 4.65 : 6;
    const dashing = player.dash > 0;
    const motor = world.get(id, CharacterMotor3D);
    if (dashing !== (motor.acceleration === 0))
      world.setField(id, CharacterMotor3D, "acceleration", dashing ? 0 : 42);
    driveMotor3D(world, id, motor.generation, {
      x: dashing ? player.dashX * 14 : move.x * speed,
      z: dashing ? player.dashZ * 14 : move.y * speed,
    });
    if (dashing) player.dash--;
    return shooting;
  }

  return () =>
    players.each((player, round, hero, here) => {
      const begin = input.justPressed("begin");
      if (round.phase === "menu") {
        input.vector("move", move);
        if (!world.resource(Matches).played && !begin && !move.x && !move.y) return;
        round.phase = "active";
        tracks.count = 0;
        tracks.next = 0;
        startStorm(round, world.rng.nextFloat());
      }
      if (round.phase !== "active") {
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
      if (status !== round.ring && round.ring === "closing")
        emitSound(world, sound.storm, { volume: 0.34, priority: 3 });
      const trigger = playerInput(player, hero, here, round);
      squadStep(round);
      explosives.advance(round, player);
      combatants.each((id, actor, at, motor) => {
        if (!actor.health || round.phase !== "active") return;
        if (round.elapsed % 30 === 0 && exposed(round, at)) {
          hurt(round, id, round.ring === "final" ? 19 : 4 + round.stage * 2);
          if (!actor.health || round.phase !== "active") return;
        }
        const stride = actor.stride;
        actor.stride = (stride + Math.min(motor.gait, 6) / 162) % 1;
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
          const weight = 0.55 + 0.45 * Math.min(1, motor.gait / 4);
          if (id === player) {
            emitSound(world, sound.boots, {
              bus: mix.movement,
              volume: 0.135 * weight,
              priority: 0,
            });
          } else if (detHypot(at.x - here.x, at.z - here.z) < 13) {
            emitSound3D(world, sound.foot, {
              at,
              bus: mix.movement,
              minDistance: 3,
              maxDistance: 13,
              volume: 0.36 * weight,
              priority: 2,
              obstruction: { layers: 1, occludedGain: 0.48, body: id },
            });
          }
        }
        actor.heat = Math.max(0, actor.heat - 0.018);
        actor.recoil = Math.max(0, actor.recoil - 0.165);
        if (actor.cooldown) actor.cooldown--;
        const weapon = actor.weapon;
        if (!isGun(weapon)) {
          if (actor.busy) {
            actor.busy--;
            if (weapon === "grenade" && actor.busy === packs.grenade.duration - releaseTick)
              explosives.launch(at, actor);
            if (!actor.busy) pack.finish(round, actor, weapon);
          }
          return;
        }
        const gun = weapons[weapon];
        if (actor.busy) {
          if (!--actor.busy) actor[weapon] = gun.magazine;
          return;
        }
        if (
          actor[weapon] === 0 ||
          (id === player &&
            !input.pressed("inspect") &&
            input.justPressed("reload") &&
            actor[weapon] < gun.magazine)
        ) {
          actor.busy = gun.reload;
          if (id === player)
            emitSound(world, sound.reload, { bus: mix.gear, volume: 0.32, priority: 1 });
          return;
        }
        if (actor.cooldown || physics.stepIndex === undefined) return;
        if (id === player) {
          if (trigger) volley(round, id, actor, at, weapon);
        } else {
          const mind = world.get(id, Tactics);
          if (!mind.burst || mind.target === NULL_ENTITY) return;
          if (!world.getField(mind.target, Soldier, "health")) return;
          volley(round, id, actor, at, weapon);
          world.setField(id, Tactics, "burst", mind.burst - 1);
          if (mind.burst === 1) actor.cooldown = 36 + Math.floor(world.rng.nextFloat() * 24);
        }
      });
      if (round.hit === round.elapsed) {
        const killed = round.lastKill === round.elapsed;
        const shattered = round.armorBreak === round.elapsed;
        emitSound(world, killed ? sound.kill : shattered ? sound.crack : sound.hit, {
          bus: mix.feedback,
          priority: killed || shattered ? 6 : 5,
          volume: killed ? 0.67 : shattered ? 0.61 : 0.5,
        });
      }
      if (round.phase !== "active") {
        emitSound(world, hero.health ? sound.won : sound.lost, { priority: 6, volume: 0.58 });
        combatants.each((id) => {
          if (world.has(id, NavAgent3D)) stopAgent3D(world, id);
        });
      }
    });
}

export const battle: Plugin = {
  name: "frostline",
  requires: ["navigation3d", "perception3d", "physics3d"],
  build(b) {
    b.component(Round, Soldier, Tactics, Supply, Frag)
      .resource(Matches, Tracks)
      .event(Shot, Eliminated, Collected, Detonated);
    b.system("update", "frostline.battle", matchStep);
  },
};
