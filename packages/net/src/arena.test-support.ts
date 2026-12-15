import { defineComponent, defineEvent, i32, Read, Write, type EntityId } from "@takten/ecs";
import { Assets, assetsPlugin } from "@takten/assets";
import { audioPlugin, emitSound } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { createApp, type Plugin } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { button, defineActions, inputPlugin, LiveInput, readInput, vector } from "@takten/input";
import { createRng } from "@takten/math";
import {
  circle,
  Collider2D,
  ContactBegin2D,
  physics2dPlugin,
  RigidBody2D,
  Velocity2D,
} from "@takten/physics2d";
import { box2dForTests } from "@takten/physics2d-box2d/testing";
import { headlessForTests } from "@takten/platform/testing";
import {
  EMPTY,
  spawnTilemap,
  tilemapPhysics2dPlugin,
  Tilemaps,
  tilemapPlugin,
  tileLayerOf,
} from "@takten/tilemap";
import { addTransform, transformPlugin } from "@takten/transform";

import { actionsInput, netPlugin, readSeats, type NetOptions } from "./index";

const SEATS = 2;
const KEYS = ["KeyA", "KeyD", "KeyW", "KeyS", "Space"] as const;
export const arenaActions = defineActions(
  {
    move: vector({ left: ["KeyA"], right: ["KeyD"], up: ["KeyW"], down: ["KeyS"] }),
    smash: button({ keys: ["Space"] }),
  },
  { players: SEATS },
);

const Player = defineComponent("ArenaPlayer", { seat: i32(0) });
/** A player hit something. */
export const Impact = defineEvent("ArenaImpact", () => ({ seat: 0 }));
const TileBroken = defineEvent("ArenaTileBroken", () => ({}));

const WIDTH = 20;
const HEIGHT = 12;
const rows = Array.from({ length: HEIGHT }, (_, y) =>
  y === 0 || y === HEIGHT - 1
    ? `${WIDTH}*1:0,0`
    : Array.from({ length: WIDTH }, (_, x) =>
        x === 0 || x === WIDTH - 1 || (x % 5 === 0 && y % 3 === 0) ? "1:0,0" : ".",
      ).join(" "),
);

/** Two players in a walled arena with loose balls. They hit things, and with `smash` held they break tiles. */
const arena: Plugin = {
  name: "arena",
  build(b) {
    b.component(Player).event(Impact, TileBroken);
    b.system("update", "arena.players", (app) => {
      const { world } = app;
      const seats = readSeats(app);
      const inputs = Array.from({ length: SEATS }, (_, seat) => readInput(app, arenaActions, seat));
      const players = world.query(Read(Player), Write(Velocity2D));
      const out = { x: 0, y: 0 };
      return () => {
        for (let seat = 0; seat < SEATS; seat++) {
          if (!seats.joined(seat)) continue;
          const eid = spawnBody(70 + seat * 150, 72);
          world.add(eid, Player, { seat });
        }
        players.each((_eid, { seat }, velocity) => {
          inputs[seat]?.vector("move", out);
          velocity.vx = out.x * 180;
          velocity.vy = out.y * 180;
        });
      };
      function spawnBody(x: number, y: number): EntityId {
        const eid = world.spawn();
        addTransform(world, eid, { x, y });
        world.add(eid, Collider2D, { ...circle(6), restitution: 0.8 });
        world.add(eid, RigidBody2D, { fixedRotation: true });
        world.add(eid, Velocity2D);
        return eid;
      }
    });
    b.system("postUpdate", "arena.impacts", (app) => {
      const { world } = app;
      const tilemaps = app.get(Tilemaps);
      const sound = app.get(Assets).asset("sound", "hit.mp3");
      const inputs = Array.from({ length: SEATS }, (_, seat) => readInput(app, arenaActions, seat));
      return () => {
        world.events.peek(ContactBegin2D, (ev) => {
          const body = world.has(ev.bodyA, Player) ? ev.bodyA : ev.bodyB;
          if (!world.has(body, Player)) return;
          const other = body === ev.bodyA ? ev.b : ev.a;
          const seat = world.getField(body, Player, "seat");
          world.events.emit(Impact, (impact) => {
            impact.seat = seat;
          });
          emitSound(world, sound);
          const layer = tileLayerOf(world, other);
          if (layer === undefined || !inputs[seat]?.pressed("smash")) return;
          const side = body === ev.bodyA ? 1 : -1;
          const cell = tilemaps
            .layer(layer)
            .worldToCell(ev.x + ev.nx * side * 4, ev.y + ev.ny * side * 4);
          const outer = cell.x <= 0 || cell.y <= 0 || cell.x >= WIDTH - 1 || cell.y >= HEIGHT - 1;
          if (outer || tilemaps.layer(layer).get(cell.x, cell.y) === EMPTY) return;
          tilemaps.setCell(layer, cell.x, cell.y, EMPTY);
          world.events.emit(TileBroken, () => {});
        });
      };
    });
    b.startup((app) => {
      const { world } = app;
      const tilemaps = app.get(Tilemaps);
      const tileset = tilemaps.defineTileSet({
        grid: { shape: "square", width: 16, height: 16 },
        collision: { walls: {} },
        sources: { 1: { columns: 1, rows: 1, tiles: { "0,0": { collision: { walls: true } } } } },
      });
      spawnTilemap(app, {
        map: tilemaps.define({ layers: [{ name: "walls", tileset, chunks: { "0,0": rows } }] }),
      });
      for (let i = 0; i < 6; i++) {
        const eid = world.spawn();
        addTransform(world, eid, { x: 60 + i * 36, y: 120 });
        world.add(eid, Collider2D, { ...circle(6), restitution: 0.9 });
        world.add(eid, RigidBody2D, { linearDamping: 0.3 });
        world.add(eid, Velocity2D);
      }
    });
  },
};

/** One machine with its own keyboard, physics and loudspeaker. `seed` decides what its player does. */
export function arenaMachine(seed: number, net: Partial<NetOptions> = {}) {
  const platform = headlessForTests();
  const audio = silentAudio({ maxCalls: 10_000 });
  const app = buildTestApp(
    createApp({ deterministic: true, rollback: true, maxEntities: 512, seed: 3 })
      .use(assetsPlugin)
      .use(transformPlugin)
      .use(inputPlugin(arenaActions, platform.input))
      .use(physics2dPlugin({ backend: box2dForTests(), settings: { gravityY: 0 } }))
      .use(tilemapPlugin({ maxEdits: 256 }))
      .use(tilemapPhysics2dPlugin)
      .use(audioPlugin({ backend: audio, sounds: { "hit.mp3": { limit: false } } }))
      .use(
        netPlugin({
          mode: "rollback",
          seats: SEATS,
          input: actionsInput(arenaActions),
          version: "arena",
          ...net,
        }),
      )
      .use(arena),
  );
  app.get(LiveInput).assignDevices(0, "all");

  /** What each step computed the last time it ran, by the step index after it. */
  const steps = new Map<number, { hash: number; hits: readonly number[]; broken: number }>();
  let hits: number[] = [];
  /** The steps that had an impact, in the order they ran: again for each time. */
  const emitted: number[] = [];
  let broken = 0;
  let timesBroken = 0;
  app.onStepEvent(Impact, (ev) => {
    hits.push(ev.seat);
    emitted.push(app.stepIndex);
  });
  app.onStepEvent(TileBroken, () => {
    broken++;
    timesBroken++;
  });
  app.onAfterStep(() => {
    steps.set(app.stepIndex, { hash: app.world.stateHash(), hits, broken });
    hits = [];
    broken = 0;
  });

  const random = createRng(seed);
  const press = (code: string, down: boolean) =>
    platform.input.emit({ type: down ? "keydown" : "keyup", code });
  return {
    app,
    steps,
    emitted,
    press,
    sounds: () => audio.played().length,
    /** Impacts that really happened, as `step seat`. */
    impacts: () =>
      [...steps].flatMap(([step, { hits }]) => hits.map((seat) => [step - 1, seat] as const)),
    /** `times` also counts the steps that ran again. */
    tiles: () => ({
      broken: [...steps.values()].reduce((sum, s) => sum + s.broken, 0),
      times: timesBroken,
    }),
    /** Once per frame: presses and releases keys like a nervous player. */
    play() {
      if (random() > 0.12) return;
      press(KEYS[Math.floor(random() * KEYS.length)] as string, random() < 0.6);
    },
    releaseKeys: () => KEYS.forEach((code) => press(code, false)),
  };
}
