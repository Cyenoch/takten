import { makeNoise, wake } from "@takten/ai";
import { AnimationPart, AnimationPlayer } from "@takten/animation";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { Read, With, type EntityId, type World } from "@takten/ecs";
import { readInput } from "@takten/input";
import { PointLight2D } from "@takten/light2d";
import { detHypot, detSin, type Vec2 } from "@takten/math";
import { stopAgent } from "@takten/navigation";
import { emitEffect, ParticleEmitter } from "@takten/particles";
import { CharacterMotor2D, displaceMotor2D, driveMotor2D } from "@takten/physics2d";
import { requestScene } from "@takten/scene/runtime";
import { AfterImage2D, flash, Sprite, SpriteOutline, squash } from "@takten/sprite";
import { ChildOf, Transform2D } from "@takten/transform";
import { tween } from "@takten/tween";
import { actions, layers } from "./setup";
import {
  Altar,
  Attack,
  Ember,
  Enemy,
  Flame,
  Gate,
  Impact,
  Keeper,
  Phase,
  Species,
  Warning,
  Watch,
} from "./state";

const RADIUS = 142;
const distance = (a: Readonly<Vec2>, b: Readonly<Vec2>) => detHypot(a.x - b.x, a.y - b.y);

function flame(world: World, id: EntityId, visible: boolean) {
  world.eachSource(id, ChildOf, (child) => {
    if (!world.has(child, Flame)) return;
    world.setField(child, Sprite, "visible", visible);
    if (world.has(child, ParticleEmitter))
      world.setField(child, ParticleEmitter, "emitting", visible);
  });
}

function summitStep(app: App) {
  const { world } = app;
  const input = readInput(app, actions);
  const keepers = world.query(With(Keeper));
  const gates = world.query(With(Gate));
  const enemies = world.query(Enemy, Read(Transform2D));
  const altars = world.query(Altar, Read(Transform2D));
  const embers = world.query(With(Ember), Read(Transform2D));
  const move = { x: 0, y: 0 };
  const assets = app.get(Assets);
  const sounds = {
    collect: assets.asset("sound", "light.wav"),
    pulse: assets.asset("sound", "strike.wav"),
    dash: assets.asset("sound", "dash.wav"),
    hit: assets.asset("sound", "hit.wav"),
    hurt: assets.asset("sound", "hurt.wav"),
    slam: assets.asset("sound", "slam.wav"),
    dawn: assets.asset("sound", "dawn.wav"),
  };
  const ring = assets.asset("particle", "pulse.particle.json");
  const sparks = assets.asset("particle", "kindle.particle.json");
  const burst = (id: EntityId, at: Readonly<Vec2>, height: number) => {
    emitEffect(world, sparks, { key: id, x: at.x, y: at.y - height, layer: layers.index("fire") });
  };
  const wave = (id: EntityId, at: Readonly<Vec2>) => {
    emitEffect(world, ring, { key: id, x: at.x, y: at.y, layer: layers.index("runes") });
  };
  const impact = (
    id: EntityId,
    at: Readonly<Vec2>,
    damage: number,
    fatal: boolean,
    keeper: boolean,
  ) => {
    flash(world, id, { color: keeper ? 0xff6449 : 0xffefc2, amount: 0.78, seconds: 0.08 });
    squash(world, id, 9);
    burst(id, at, 40);
    emitSound(world, keeper ? sounds.hurt : sounds.hit, { at, priority: 1 });
    world.events.emit(Impact, (ev) => {
      ev.entity = id;
      ev.x = at.x;
      ev.y = at.y - 55;
      ev.damage = damage;
      ev.fatal = fatal;
      ev.keeper = keeper;
    });
  };

  function pulse(hero: EntityId, here: Readonly<Vec2>) {
    const watch = world.resource(Watch);
    emitSound(world, sounds.pulse, { at: here });
    squash(world, hero, -6);
    wave(hero, here);
    const previousFires = watch.fires;
    const sources: Vec2[] = [];
    altars.each((id, altar, at) => {
      if (!altar.lit && watch.charged && distance(here, at) <= RADIUS) {
        watch.charged = false;
        flame(world, hero, false);
        altar.lit = true;
        watch.fires++;
        world.setField(
          hero,
          Keeper,
          "health",
          Math.min(5, world.getField(hero, Keeper, "health") + 1),
        );
        flame(world, id, true);
        tween(app, id, PointLight2D, "energy", { to: 1.25, duration: 0.4, ease: "cubicOut" });
        burst(id, at, 72);
        emitSound(world, sounds.collect, { at, priority: 1 });
        makeNoise(world, at.x, at.y, 820, hero);
      }
      if (altar.lit) {
        wave(id, at);
        sources.push({ x: at.x, y: at.y });
      }
    });
    enemies.each((id, enemy, at) => {
      const boss = enemy.kind === Species.warden;
      if (boss && previousFires !== watch.fires && watch.fires >= 2) {
        const shielded = watch.fires < altars.count();
        world.eachSource(id, ChildOf, (part) => {
          if (!world.has(part, AnimationPart)) return;
          if (shielded) world.add(part, SpriteOutline, { color: 0x82dfff, width: 2, alpha: 0.85 });
          else world.remove(part, SpriteOutline);
        });
        world.setField(id, AnimationPlayer, "speed", 1);
        wake(world, id);
        burst(id, at, 52);
        emitSound(world, sounds.slam, { at, priority: 1 });
      }
      if (boss && watch.fires < altars.count()) return;
      // Each light hits once. A keeper standing beside a fire can land both hits.
      const damage =
        Number(distance(here, at) <= RADIUS) +
        Number(sources.some((source) => distance(source, at) <= RADIUS));
      if (!damage) return;
      enemy.health = Math.max(0, enemy.health - damage);
      impact(id, at, damage, !enemy.health, false);
      if (!enemy.health) {
        if (boss) {
          watch.phase = Phase.escape;
          const gate = gates.first();
          flame(world, gate, true);
          tween(app, gate, PointLight2D, "energy", { to: 1.5, duration: 0.6, ease: "cubicOut" });
          burst(gate, world.get(gate, Transform2D), 50);
          emitSound(world, sounds.collect, { priority: 2 });
        }
        world.commands.destroy(id);
      } else if (!boss) {
        stopAgent(world, id);
        enemy.attack = Attack.recover;
        enemy.left = 18;
      }
    });
    if (watch.phase === Phase.escape) {
      enemies.each((id, enemy, at) => {
        if (enemy.health) {
          burst(id, at, 30);
          world.commands.destroy(id);
        }
      });
    }
  }

  function attacks(hero: EntityId, here: Readonly<Vec2>) {
    const watch = world.resource(Watch);
    enemies.each((id, enemy, at) => {
      const boss = enemy.kind === Species.warden;
      if (enemy.health === 0 || (boss && watch.fires < 2)) return;
      const range = boss ? 158 : 84;
      const gap = distance(here, at);
      const windup = boss ? 48 : 28;
      if (enemy.attack === Attack.pursue) {
        if (gap > range * 0.84) return;
        stopAgent(world, id);
        enemy.attack = Attack.windup;
        enemy.left = windup;
      } else if (--enemy.left === 0) {
        if (enemy.attack === Attack.recover) {
          enemy.attack = Attack.pursue;
          wake(world, id);
          return;
        }
        enemy.attack = Attack.recover;
        enemy.left = boss ? 50 : 42;
        squash(world, id, 10);
        emitSound(world, boss ? sounds.slam : sounds.pulse, { at });
        burst(id, at, 0);
        if (gap <= range && !world.getField(hero, Keeper, "safe")) {
          const health = world.getField(hero, Keeper, "health") - 1;
          world.set(hero, Keeper, { health, safe: 64 });
          impact(hero, here, 1, !health, true);
          const push = (boss ? 46 : 24) / Math.max(1, gap);
          displaceMotor2D(world, hero, { x: (here.x - at.x) * push, y: (here.y - at.y) * push });
          if (!health) watch.phase = Phase.lost;
        }
      }
    });
  }

  return () => {
    const watch = world.resource(Watch);
    const hero = keepers.first();
    input.vector("move", move);
    const moving = detHypot(move.x, move.y);
    const begin = input.justPressed("begin");
    if (watch.phase === Phase.dawn || watch.phase === Phase.lost) {
      if (begin) {
        watch.phase = Phase.hunt;
        watch.fires = watch.elapsed = 0;
        watch.charged = false;
        requestScene(world, "scenes/summit.scene");
      }
      return;
    }
    if (watch.phase === Phase.ready) {
      if (!moving && !begin && !input.pressed("pulse") && !input.pressed("dash")) return;
      watch.phase = Phase.hunt;
    }
    watch.elapsed++;
    const here = world.get(hero, Transform2D);
    const keeper = world.get(hero, Keeper);
    if (keeper.safe) keeper.safe--;
    if (keeper.pulseWait) keeper.pulseWait--;
    if (keeper.dashWait) keeper.dashWait--;
    if (moving && !keeper.dash) {
      keeper.faceX = move.x / moving;
      keeper.faceY = move.y / moving;
      if (Math.abs(move.x) > 0.1)
        world.eachSource(hero, ChildOf, (part) => {
          if (world.has(part, AnimationPart)) world.setField(part, Sprite, "flipX", move.x < 0);
        });
    }
    if (!keeper.dashWait && input.buffered("dash", 7)) {
      input.consume("dash");
      keeper.dash = 10;
      keeper.safe = Math.max(keeper.safe, 15);
      keeper.dashWait = 46;
      world.add(hero, AfterImage2D, { color: 0xffbb50, alpha: 0.52, seconds: 0.19, count: 6 });
      emitSound(world, sounds.dash, { at: here });
    }
    const velocity = keeper.dash
      ? { x: keeper.faceX * 950, y: keeper.faceY * 950 }
      : { x: move.x * 305, y: move.y * 305 };
    driveMotor2D(world, hero, world.getField(hero, CharacterMotor2D, "generation"), velocity);
    if (keeper.dash && --keeper.dash === 0) world.remove(hero, AfterImage2D);
    world.set(hero, Keeper, keeper);
    world.setField(hero, AnimationPlayer, "speed", moving ? 1.35 : 0.22);
    if (watch.phase === Phase.escape) {
      if (distance(here, world.get(gates.first(), Transform2D)) < 78) {
        watch.phase = Phase.dawn;
        burst(hero, here, 60);
        emitSound(world, sounds.dawn, { priority: 2 });
      }
      return;
    }
    if (!watch.charged)
      embers.each((id, at) => {
        if (watch.charged || distance(here, at) > 50) return;
        watch.charged = true;
        world.commands.destroy(id);
        flame(world, hero, true);
        burst(hero, here, 48);
        emitSound(world, sounds.collect, { at: here });
        makeNoise(world, here.x, here.y, 550, hero);
      });
    if (!keeper.pulseWait && (input.pressed("pulse") || input.buffered("pulse", 7))) {
      input.consume("pulse");
      world.setField(hero, Keeper, "pulseWait", 32);
      pulse(hero, here);
    }
    if (watch.phase === Phase.hunt) attacks(hero, here);
  };
}

export const summit = (direct: boolean): Plugin => ({
  name: "emberfall",
  requires: ["ai", "animation", "physics2d", "navigation", "input", "tween"],
  build(b) {
    b.component(Keeper, Enemy, Altar, Ember, Gate, Flame, Warning).resource(Watch).event(Impact);
    if (direct)
      b.startup(({ world }) => {
        world.resource(Watch).phase = Phase.hunt;
      });
    b.system("update", "emberfall.watch", summitStep);
    b.system("postUpdate", "emberfall.light", ({ world, stepDt }) => {
      const keepers = world.query(Read(Keeper), PointLight2D);
      const warnings = world.query(With(Warning), Sprite, Transform2D);
      return () => {
        const watch = world.resource(Watch);
        keepers.each((_id, k, light) => {
          light.range = (watch.charged ? 355 : 245) + detSin(world.tick * stepDt * 9) * 10;
          light.energy = k.health === 0 ? 0.1 : 0.94 + Math.max(0, k.pulseWait - 20) * 0.068;
        });
        warnings.each((id, sprite, transform) => {
          const foe = world.get(world.getTarget(id, ChildOf)!, Enemy);
          sprite.visible = foe.attack === Attack.windup && watch.phase === Phase.hunt;
          if (!sprite.visible) return;
          const boss = foe.kind === Species.warden;
          sprite.alpha = 1 - (0.5 * foe.left) / (boss ? 48 : 28);
          transform.scaleX = transform.scaleY = boss ? 1 : 84 / 158;
        });
      };
    });
  },
});
