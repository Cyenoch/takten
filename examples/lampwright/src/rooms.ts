import { NULL_ENTITY, Read, With, type EntityId, type World } from "@takten/ecs";
import { makeNoise } from "@takten/ai";
import { Assets } from "@takten/assets";
import { emitSound } from "@takten/audio";
import type { App, Plugin } from "@takten/core";
import { readInput } from "@takten/input";
import { AmbientLight2D, PointLight2D } from "@takten/light2d";
import { emitEffect, ParticleEmitter } from "@takten/particles";
import { currentScene, requestScene } from "@takten/scene/runtime";
import { Sprite } from "@takten/sprite";
import { ChildOf, Transform2D } from "@takten/transform";
import { tween } from "@takten/tween";

import { towards } from "./combat";
import {
  Dark,
  Foe,
  Gate,
  GateOpened,
  Hero,
  Lamp,
  LampLit,
  LampOut,
  Run,
  Stage,
  Vital,
} from "./components";
import { actions, layers, ROOMS } from "./setup";
import { shot } from "./shots";

/** Moths this close come to see who lights a lamp. */
const LAMP_NOISE = 1100;
const DOOR_REACH = 78;
const DAWN_STEPS = 150;

/** 0 in the dark, 1 when the sun is up after the last lamp. */
export function dawnOf(world: World): number {
  const { stage, since } = world.resource(Run);
  const t = stage === Stage.won ? Math.min(1, since / DAWN_STEPS) : 0;
  return t * t * (3 - 2 * t);
}

function burn(world: World, lamp: EntityId, lit: boolean): void {
  world.setField(lamp, Lamp, "lit", lit);
  world.eachSource(lamp, ChildOf, (embers) =>
    world.setField(embers, ParticleEmitter, "emitting", lit),
  );
}

/** A burning lamp gives a part of the flame back. */
export function lightLamp(app: App, lamp: EntityId): void {
  const { world } = app;
  const run = world.resource(Run);
  if (world.getField(lamp, Lamp, "lit") || run.stage !== Stage.playing) return;
  burn(world, lamp, true);
  const x = world.getField(lamp, Transform2D, "x");
  const y = world.getField(lamp, Transform2D, "y");
  const hero = world.query(With(Hero)).first();
  if (hero !== NULL_ENTITY) {
    const hp = world.getField(hero, Vital, "hp");
    const max = world.getField(hero, Vital, "max");
    world.setField(hero, Vital, "hp", Math.min(max, hp + 1));
    makeNoise(world, x, y, LAMP_NOISE, hero);
  }
  emitSound(world, app.get(Assets).asset("sound", "light.wav"), { at: { x, y }, priority: 1 });
  emitEffect(world, shot(app, "kindle"), {
    x,
    y: y - 92,
    layer: layers.index("fx"),
    key: lamp,
  });
  world.events.emit(LampLit, (ev) => {
    ev.entity = lamp;
    ev.x = x;
    ev.y = y;
  });
}

export function snuffLamp(app: App, lamp: EntityId): void {
  const { world } = app;
  if (!world.getField(lamp, Lamp, "lit")) return;
  burn(world, lamp, false);
  const x = world.getField(lamp, Transform2D, "x");
  const y = world.getField(lamp, Transform2D, "y");
  emitEffect(world, shot(app, "smoke"), {
    x,
    y: y - 100,
    layer: layers.index("actors"),
    key: lamp,
  });
  world.events.emit(LampOut, (ev) => {
    ev.entity = lamp;
    ev.x = x;
    ev.y = y;
  });
}

function setUpRoom(world: World, file: string | null): void {
  const run = world.resource(Run);
  run.room = Math.max(0, ROOMS.indexOf(file as (typeof ROOMS)[number]));
  const lamps = world.query(Lamp, Read(PointLight2D));
  run.lamps = lamps.count();
  run.lit = 0;
  lamps.each((e, lamp, light) => {
    lamp.energy = light.energy;
    if (!light.enabled) return;
    lamp.glow = 1;
    burn(world, e, true);
  });
  const hero = world.query(With(Hero)).first();
  if (hero !== NULL_ENTITY && run.flame > 0) world.setField(hero, Vital, "hp", run.flame);
}

/** `scene`: the room where a run has begun already, without a title. */
export const roomsPlugin = (scene: string | undefined): Plugin => ({
  name: "lampwright.rooms",
  requires: ["input", "scenes", "tween"],
  build(b) {
    b.component(Lamp, Gate, Dark).resource(Run).event(LampLit, LampOut, GateOpened);

    b.startup(({ world }) => {
      if (scene === undefined) return;
      const run = world.resource(Run);
      run.stage = Stage.playing;
      run.room = ROOMS.indexOf(scene as (typeof ROOMS)[number]);
      run.whole = run.room === 0;
    });

    b.system("update", "rooms.flow", (app) => {
      const { world } = app;
      const input = readInput(app, actions);
      const lamps = world.query(Read(Lamp));
      const [lamp] = lamps.cursors;
      const gates = world.query(Read(Gate), Read(Transform2D));
      const heroes = world.query(With(Hero));
      const foes = world.query(Read(Foe), Read(Transform2D));
      const gateSound = app.get(Assets).asset("sound", "gate.wav");
      const dawnSound = app.get(Assets).asset("sound", "dawn.wav");
      const smoke = shot(app, "smoke");

      const change = (stage: number) => {
        const run = world.resource(Run);
        run.stage = stage;
        run.since = 0;
      };
      const enter = (room: number, flame: number) => {
        world.resource(Run).flame = flame;
        requestScene(world, ROOMS[room] as string);
      };
      const start = (room: number) => {
        const run = world.resource(Run);
        run.steps = 0;
        run.whole = room === 0;
        change(Stage.playing);
        enter(room, 0);
      };

      return () => {
        const run = world.resource(Run);
        const scene = currentScene(world);
        if (run.entered !== scene.switches) {
          run.entered = scene.switches;
          setUpRoom(world, scene.file);
        }
        run.since++;
        if (run.stage === Stage.title) {
          if (input.justPressed("begin")) start(0);
          else if (input.justPressed("resume")) start(1);
          return;
        }
        if (input.justPressed("quit")) {
          change(Stage.title);
          enter(0, 0);
          return;
        }
        if (run.stage === Stage.fallen && input.justPressed("retry")) {
          // The time goes on, so falling costs something.
          change(Stage.playing);
          enter(run.room, 0);
          return;
        }
        if (run.stage === Stage.won && input.justPressed("begin")) {
          start(0);
          return;
        }
        if (run.stage !== Stage.playing) return;

        run.steps++;
        run.lit = 0;
        for (let i = 0, n = lamps.count(); i < n; i++) {
          lamps.seek(i);
          if (lamp.lit) run.lit++;
        }
        const hero = heroes.first();
        if (run.lamps === 0 || hero === NULL_ENTITY) return;

        const gate = gates.first();
        if (gate === NULL_ENTITY) {
          if (run.lit < run.lamps) return;
          change(Stage.won);
          emitSound(world, dawnSound, { priority: 2 });
          foes.each((e, _foe, at) => {
            emitEffect(world, smoke, {
              x: at.x,
              y: at.y - 50,
              layer: layers.index("actors"),
              key: e,
            });
            world.commands.destroy(e);
          });
          return;
        }
        const gateX = world.getField(gate, Transform2D, "x");
        const gateY = world.getField(gate, Transform2D, "y");
        if (!world.getField(gate, Gate, "open")) {
          if (run.lit < run.lamps) return;
          world.setField(gate, Gate, "open", true);
          world.eachSource(gate, ChildOf, (bars) => {
            tween(app, bars, Transform2D, "y", { by: -96, duration: 0.9, ease: "cubicInOut" });
            tween(app, bars, Sprite, "alpha", { to: 0, duration: 0.5, delay: 0.4 });
          });
          emitSound(world, gateSound, { at: { x: gateX, y: gateY }, priority: 1 });
          world.events.emit(GateOpened, (ev) => {
            ev.entity = gate;
            ev.x = gateX;
            ev.y = gateY;
          });
          return;
        }
        const x = world.getField(hero, Transform2D, "x");
        const y = world.getField(hero, Transform2D, "y");
        if (towards(x, y, gateX, gateY).length < DOOR_REACH) {
          enter(run.room + 1, world.getField(hero, Vital, "hp"));
        }
      };
    });

    b.system("postUpdate", "rooms.light", (app) => {
      const { world } = app;
      const assets = app.get(Assets);
      const cold = assets.texture("lamp-cold.png");
      const warm = assets.texture("lamp-lit.png");
      const lamps = world.query(Lamp, Sprite, PointLight2D);
      const [lamp, sprite, light] = lamps.cursors;
      const ambients = world.query(AmbientLight2D, Read(Dark));
      const [ambient, dark] = ambients.cursors;
      return (_world, dt) => {
        const dawn = dawnOf(world);
        for (let i = 0, n = lamps.count(); i < n; i++) {
          lamps.seek(i);
          const way = (lamp.lit ? 1 : 0) - lamp.glow;
          lamp.glow += way * Math.min(1, dt * (lamp.lit ? 5 : 9));
          if (Math.abs(way) < 0.01) lamp.glow = lamp.lit ? 1 : 0;
          sprite.texture = lamp.lit ? warm : cold;
          light.enabled = lamp.glow > 0;
          light.energy = lamp.glow * lamp.energy * (1 - 0.8 * dawn);
        }
        for (let i = 0, n = ambients.count(); i < n; i++) {
          ambients.seek(i);
          ambient.energy = dark.energy + (dark.dawn - dark.energy) * dawn;
        }
      };
    });
  },
});
