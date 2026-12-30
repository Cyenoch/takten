import { Assets } from "@takten/assets";
import type { App, Plugin } from "@takten/core";
import {
  defineBinaryResource,
  defineComponent,
  defineTag,
  u8,
  u16,
  bool,
  f64,
  With,
  Read,
} from "@takten/ecs";
import {
  button,
  defineActions,
  vector,
  virtualButton,
  floatingJoystick,
  LiveInput,
  readInput,
} from "@takten/input";
import { detHypot } from "@takten/math";
import { readSeats } from "@takten/net";
import { defineLayers } from "@takten/render";
import { Sprite } from "@takten/sprite";
import { addTransform, Transform2D } from "@takten/transform";
import { Box, Row, Text, Image, UiApi, poll, Show, useUi } from "@takten/ui";
import { TouchControls } from "@takten/ui-kit";

export const layers = defineLayers("sea", { name: "actors", sort: "y" }, "shots", {
  name: "ui",
  space: "screen",
});
export const names = { layer: layers.defs.map((l) => l.name) };
export const actions = defineActions(
  {
    move: vector({
      left: ["KeyA", "ArrowLeft"],
      right: ["KeyD", "ArrowRight"],
      up: ["KeyW", "ArrowUp"],
      down: ["KeyS", "ArrowDown"],
      joystick: floatingJoystick(),
      gamepadStick: "left",
    }),
    fire: button({
      keys: ["Space"],
      gamepadButtons: [0],
      touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -60, y: -68 }, radius: 40 }),
    }),
    swap: button({
      keys: ["KeyE"],
      gamepadButtons: [1],
      touch: virtualButton({ anchor: { x: 1, y: 1 }, offset: { x: -148, y: -54 }, radius: 30 }),
    }),
    retry: button({ keys: ["KeyR"], gamepadButtons: [9] }),
    partner: vector({ left: ["KeyJ"], right: ["KeyL"], up: ["KeyI"], down: ["KeyK"] }),
    partnerFire: button({ keys: ["Enter"] }),
    partnerSwap: button({ keys: ["KeyO"] }),
  },
  { players: 2 },
);
export const Diver = defineComponent("Diver", {
  seat: u8(),
  hp: u8(6),
  rapid: bool(),
  cooldown: u16(),
  hurt: u16(),
});
export const Foe = defineComponent("Foe", { hp: u16(), boss: bool(), timer: u16(), hit: u8() });
export const Bolt = defineComponent("Bolt", { vx: f64(), vy: f64(), damage: u8(), enemy: bool() });
const Cover = defineTag("Cover");
export const gameComponents = [
  [Diver, { fields: { seat: { max: 1 } } }],
  [Cover, {}],
] as const;
export enum Phase {
  Ready,
  Fighting,
  Won,
  Lost,
}
export const Tide = defineBinaryResource("Tide", {
  phase: u8(),
  wave: u8(),
  pearls: u16(),
  blocks: u16(),
  partner: bool(),
  delay: u16(),
});
const RAPID_INTERVAL = 7;
const formations = [
  [
    [200, 42],
    [70, 68],
    [330, 68],
  ],
  [
    [40, 104],
    [360, 104],
    [157, 40],
    [243, 40],
  ],
  [[200, 60]],
] as const;

function play(app: App) {
  const { world } = app;
  const assets = app.get(Assets);
  const small = assets.texture("squid.png"),
    large = assets.texture("crown.png");
  const spark = assets.texture("spark.png"),
    foam = assets.texture("foam.png"),
    pearl = assets.texture("pearl.png");
  const seats = readSeats(app);
  const primary = readInput(app, actions);
  const secondary = readInput(app, actions, 1);
  const motion = { x: 0, y: 0 };
  const divers = world.query(Diver, Transform2D, Sprite);
  const foes = world.query(Foe, Transform2D, Sprite);
  const bolts = world.query(Bolt, Transform2D);
  const pillars = world.query(Read(Transform2D), With(Cover));
  const [pillar] = pillars.cursors;
  const state = world.resource(Tide);
  const { commands } = world;
  const nearPillar = (x: number, y: number, pad: number) => {
    for (let i = 0, n = pillars.count(); i < n; i++) {
      pillars.seek(i);
      if (Math.abs(pillar.x - x) < 15 + pad && Math.abs(pillar.y + 8 - y) < 13 + pad) return true;
    }
    return false;
  };
  function shoot(
    x: number,
    y: number,
    dx: number,
    dy: number,
    enemy: boolean,
    damage: number,
    angle = 0,
  ) {
    const norm = (enemy ? 1.45 : 4.5) / Math.max(1, detHypot(dx, dy));
    const entity = world.spawn();
    addTransform(world, entity, { x, y });
    commands.add(entity, Sprite, {
      texture: enemy ? spark : damage === 1 ? foam : pearl,
      layer: layers.index("shots"),
    });
    commands.add(entity, Bolt, {
      vx: (dx - angle * dy) * norm,
      vy: (dy + angle * dx) * norm,
      enemy,
      damage,
    });
  }
  function spawnWave() {
    const group = formations[state.wave]!;
    state.wave++;
    const boss = state.wave === formations.length;
    for (const [x, y] of group) {
      const id = world.spawn();
      commands.add(id, Foe, {
        hp: boss ? 75 : state.wave * 2 + 4,
        timer: 30 + Math.floor(world.rng.nextFloat() * 30),
        boss,
      });
      addTransform(world, id, { x, y, scaleX: boss ? 2 : 1, scaleY: boss ? 2 : 1 });
      commands.add(id, Sprite, { texture: boss ? large : small, layer: layers.index("actors") });
    }
  }
  function clear() {
    foes.each((id) => commands.destroy(id));
    bolts.each((id) => commands.destroy(id));
    divers.each((_, d, p, s) => {
      p.x = 200 + d.seat * 24;
      p.y = 180;
      s.alpha = 1;
      s.flipX = false;
      s.visible = !d.seat || seats.taken(1);
      d.hp = 6;
      d.hurt = d.cooldown = 0;
      d.rapid = false;
    });
    state.phase = Phase.Ready;
    state.partner = false;
    state.pearls = state.blocks = state.wave = state.delay = 0;
  }
  return () => {
    const remote = seats.taken(1);
    if (
      primary.justPressed("retry") ||
      secondary.justPressed("retry") ||
      (state.phase >= Phase.Won && (primary.justPressed("fire") || secondary.justPressed("fire")))
    ) {
      clear();
      return;
    }
    if (state.phase >= Phase.Won) return;
    if (!remote) {
      const { x, y } = primary.vector("partner", motion);
      if (primary.pressed("partnerFire") || primary.pressed("partnerSwap") || x || y)
        state.partner = true;
    }
    let living = 0;
    divers.each((_, d, p, s) => {
      s.visible = (!d.seat || remote || state.partner) && d.hp > 0;
      if (!s.visible) return;
      living++;
      const seat = d.seat && remote ? secondary : primary;
      const local = d.seat && !remote;
      const { x, y } = seat.vector(local ? "partner" : "move", motion);
      const fire = seat.pressed(local ? "partnerFire" : "fire");
      const swap = seat.justPressed(local ? "partnerSwap" : "swap");
      if (swap) d.rapid = !d.rapid;
      if ((fire || x || y || swap) && state.phase === Phase.Ready) state.phase = Phase.Fighting;
      if (d.hurt) d.hurt--;
      s.alpha = d.hurt % 8 > 3 ? 0.45 : 1;
      if (x) s.flipX = x < 0;
      const nx = Math.max(35, Math.min(365, p.x + 1.85 * x)),
        ny = Math.max(35, Math.min(191, p.y + 1.85 * y));
      if (!nearPillar(nx, p.y, 6)) p.x = nx;
      if (!nearPillar(p.x, ny, 6)) p.y = ny;
      if (d.cooldown) d.cooldown--;
      if (!fire || d.cooldown) return;
      let best = Infinity,
        dx = 0,
        dy = 0;
      foes.each((_, __, target) => {
        const x = target.x - p.x,
          y = target.y - p.y;
        const distance = x * x + y * y;
        if (distance < best) {
          best = distance;
          dx = x;
          dy = y;
        }
      });
      if (best === Infinity) return;
      shoot(p.x, p.y, dx, dy, false, d.rapid ? 1 : 4);
      d.cooldown = d.rapid ? RAPID_INTERVAL : 24;
    });
    if (state.phase !== Phase.Fighting) return;
    if (!living) {
      state.phase = Phase.Lost;
      return;
    }
    if (!foes.count()) {
      if (state.wave === formations.length) {
        state.phase = Phase.Won;
        return;
      }
      if (state.delay) state.delay--;
      else {
        spawnWave();
        state.delay = 45;
      }
    }
    foes.each((_, f, p, s) => {
      if (f.hit) f.hit--;
      s.tint = f.hit ? 0xffb442 : 0xffffff;
      if (f.timer > 0) f.timer--;
      const scale = f.boss ? 2 : 1;
      p.scaleX = p.scaleY = scale * (f.hit ? 1.18 : f.timer < 10 ? 1.1 : 1);
      if (f.timer) return;
      let best = Infinity,
        dx = 0,
        dy = 0;
      divers.each((_, __, target, face) => {
        if (!face.visible) return;
        const x = target.x - p.x,
          y = target.y - p.y;
        const distance = x * x + y * y;
        if (distance < best) {
          best = distance;
          dx = x;
          dy = y;
        }
      });
      const width = f.boss ? 4 : state.wave - 1;
      for (let i = -width; i <= width; i++) shoot(p.x, p.y, dx, dy, true, 1, i * 0.18);
      f.timer = f.boss ? 32 : 74;
    });
    bolts.each((id, b, p) => {
      p.x += b.vx;
      p.y += b.vy;
      if (p.x < 12 || p.x > 388 || p.y < 12 || p.y > 211) {
        commands.destroy(id);
        return;
      }
      if (nearPillar(p.x, p.y, 1)) {
        if (b.enemy) state.blocks++;
        commands.destroy(id);
        return;
      }
      let hit = false;
      if (b.enemy) {
        divers.each((_, d, target, face) => {
          if (
            hit ||
            !face.visible ||
            d.hurt ||
            Math.abs(target.x - p.x) > 7 ||
            Math.abs(target.y - p.y) > 8
          )
            return;
          hit = true;
          d.hp--;
          d.hurt = 48;
          face.visible = d.hp > 0;
        });
      } else {
        foes.each((foe, f, target) => {
          const reach = f.boss ? 20 : 9;
          if (hit || Math.abs(target.x - p.x) > reach || Math.abs(target.y - p.y) > reach) return;
          hit = true;
          f.hp = Math.max(0, f.hp - b.damage);
          f.hit = 5;
          if (!f.hp) {
            state.pearls += f.boss ? 20 : 2;
            commands.destroy(foe);
          }
        });
      }
      if (hit) commands.destroy(id);
    });
  };
}

export const game: Plugin = {
  name: "reefguard",
  build(b) {
    b.component(Diver, Cover, Foe, Bolt).resource(Tide);
    b.system("update", "reef.defend", play);
    b.startup((app) =>
      app.get(UiApi).mount(() => {
        const { world } = app;
        const ui = useUi();
        const compact = () => ui.viewport().width < 720;
        const bosses = world.query(Read(Foe));
        const divers = world.query(Read(Diver), Read(Sprite));
        function portrait(seat: number) {
          const status = poll(() => {
            let label = "";
            divers.each((_, d, s) => {
              if (d.seat === seat && s.visible)
                label = d.hp + " HP   " + (d.rapid ? "Jet" : "Pearl");
            });
            return label;
          });
          return Show(
            () => !!status(),
            () =>
              Row({ align: "center", gap: 6 }, [
                Image({ src: seat ? "amber.png" : "diver.png", width: 26, height: 26 }),
                Text(status, { color: seat ? "#ffe692" : "#80ffdf", fontSize: 15 }),
              ]),
          );
        }
        const summary = poll(() => {
          const state = world.resource(Tide);
          switch (state.phase) {
            case Phase.Ready:
              return compact()
                ? "Drag to move  ·  Hold Fire"
                : "REEFGUARD    WASD  move   ·   Space  fire   ·   E  swap";
            case Phase.Lost:
              return "Crew lost   ·   Fire to retry";
            case Phase.Won:
              return "Reef saved   ·   " + state.pearls + " pearls   ·   Fire to replay";
            default:
              if (state.wave === 3 && bosses.count()) {
                bosses.seek(0);
                return "Reef king    " + bosses.cursors[0].hp + " HP";
              }
              return (
                (state.wave === 3 ? "Reef king" : "Wave " + state.wave + " / 3") +
                "    ·    " +
                state.pearls +
                " pearls"
              );
          }
        });
        return [
          Row(
            {
              position: "absolute",
              top: 8,
              left: 10,
              gap: 16,
              paddingX: 10,
              paddingY: 5,
              background: "#071328dc",
              radius: 15,
            },
            [portrait(0), portrait(1)],
          ),
          Box(
            {
              position: "absolute",
              left: 0,
              right: 0,
              bottom: () => (compact() ? ui.viewport().height - 83 : 8),
              align: "center",
              hit: "ignoreAll",
            },
            Box(
              { background: "#08122adc", paddingX: 14, paddingY: 6, radius: 12 },
              Text(summary, { color: "#fff6db", fontSize: 15 }),
            ),
          ),
          TouchControls({
            input: app.get(LiveInput),
            content: { fire: () => Text("Fire"), swap: () => Text("Swap") },
          }),
        ];
      }),
    );
  },
};
