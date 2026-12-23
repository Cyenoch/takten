import type { Plugin } from "@takten/core";
import { defineComponent, defineEvent, f64, u8, u32 } from "@takten/ecs";
import { detCos, detSin } from "@takten/math";
import { defineRecordedCommand } from "@takten/replay";
import { defineScene, requestScene } from "@takten/scene/runtime";

export const duel = "scenes/duel.scene";
export const Guardian = defineComponent("Guardian", {
  hp: u8(6),
  selected: u8(0),
  playerX: f64(-1.8),
  playerHp: u8(3),
  dodge: u8(0),
  vortex: u32(0),
  swing: u8(0),
  chain: u8(0),
  pylons: u8(2),
  well: u8(0),
  defeat: u32(0),
  ticks: u32(0),
  orbit: f64(0),
  yaw: f64(0),
  x: f64(0),
  y: f64(1.7),
  z: f64(0),
  radius: f64(1.25),
});
export const Impact = defineEvent("Impact", () => ({
  owner: 0,
  cx: 0,
  cy: 0,
  cz: 0,
  yaw: 0,
  radius: 0,
  x: 0,
  y: 0,
  z: 0,
  dx: 0,
  dy: 0,
  dz: 0,
  localX: 0,
  localY: 0,
  localZ: 0,
  strength: 0,
}));
export const action = defineRecordedCommand("DuelAction", { byteLength: 64, align: 8 });
export const strike = 1;
export const reset = 2;

export const abilities = ["Shield", "Vortex", "Blade", "Chain", "Well", "Break"] as const;
export const scenarios = abilities.map((label, index) =>
  defineScene({
    id: label.toLowerCase(),
    layout: duel,
    onEnter({ world, instance }) {
      const owner = instance?.entities.get("guardian");
      if (!owner) throw new Error(duel + " requires guardian");
      world.set(owner, Guardian, { selected: index, hp: index === 5 ? 1 : 6 });
    },
  }),
);
export const commands = {
  KeyV: 3,
  KeyB: 4,
  KeyF: 5,
  KeyW: 6,
  KeyP: 7,
  KeyX: 8,
  ShiftLeft: 9,
  ShiftRight: 9,
} as const;
export const setupBase = 10;
export const hazardX = (age: number) => -2.2 * detSin(age * 2);
export const hazardRadius = 0.62;
export const Defeated = defineEvent("Defeated", () => ({ owner: 0 }));
export const encounter: Plugin = {
  name: "encounter",
  build(builder) {
    builder.component(Guardian).event(Impact).event(Defeated).use(action.plugin);
    builder.system("update", "duel.resolve", ({ world }) => {
      const guardians = world.query(Guardian);
      const bytes = action.bytes(world);
      const payload = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return (_, dt) => {
        const input = action.read(world);
        const setup = scenarios[input - setupBase];
        if (setup) {
          requestScene(world, setup);
          return;
        }
        if (input === reset) {
          requestScene(world, duel);
          return;
        }
        guardians.each((owner, g) => {
          g.orbit += payload.getFloat64(8, true);
          if (!g.hp) {
            g.defeat++;
            return;
          }
          const code =
            input === strike && g.selected > 0 && g.selected < 5 ? g.selected + 2 : input;
          if (g.dodge) g.dodge--;
          if (g.swing) g.swing--;
          if (g.chain) g.chain--;
          if (g.well) g.well--;
          switch (code) {
            case commands.KeyV:
              g.vortex = g.vortex ? 0 : 1;
              break;
            case commands.KeyB:
              g.swing = 30;
              break;
            case commands.KeyF:
              g.chain = 90;
              break;
            case commands.KeyW:
              g.well = 180;
              break;
            case commands.KeyP:
              g.pylons = 1;
              break;
            case commands.KeyX:
              g.swing = 0;
              break;
            case commands.ShiftLeft:
              g.dodge = 20;
              g.playerX = -g.playerX;
              g.swing = 0;
              break;
          }
          if (g.vortex) {
            g.vortex++;
            if (!g.dodge && Math.abs(hazardX(g.vortex * dt) - g.playerX) < hazardRadius) {
              g.playerHp = Math.max(0, g.playerHp - 1);
              g.dodge = 45;
            }
          }
          g.radius = Math.min(1.55, Math.max(1, g.radius + payload.getInt32(4, true) * 0.1));
          // Test against the pose visible before this step advances the guardian.
          if (code === strike) {
            const ox = payload.getFloat64(16, true) - g.x;
            const oy = payload.getFloat64(24, true) - g.y;
            const oz = payload.getFloat64(32, true) - g.z;
            const dx = payload.getFloat64(40, true);
            const dy = payload.getFloat64(48, true);
            const dz = payload.getFloat64(56, true);
            const along = -(ox * dx + oy * dy + oz * dz);
            const discriminant =
              along * along + g.radius * g.radius - (ox * ox + oy * oy + oz * oz);
            if (discriminant >= 0 && along >= 0) {
              const distance = along - Math.sqrt(discriminant);
              const x = ox + distance * dx,
                y = oy + distance * dy,
                z = oz + distance * dz;
              const c = detCos(g.yaw),
                s = detSin(g.yaw);
              world.events.emit(Impact, (e) => {
                Object.assign(e, {
                  owner,
                  cx: g.x,
                  cy: g.y,
                  cz: g.z,
                  yaw: g.yaw,
                  radius: g.radius,
                  x: g.x + x,
                  y: g.y + y,
                  z: g.z + z,
                  dx,
                  dy,
                  dz,
                  localX: (c * x - s * z) / g.radius,
                  localY: y / g.radius,
                  localZ: (s * x + c * z) / g.radius,
                  strength: 1,
                });
              });
              g.hp--;
              if (!g.hp) {
                g.defeat = 1;
                g.vortex = g.swing = g.chain = g.well = 0;
                world.events.emit(Defeated, (event) => {
                  event.owner = owner;
                });
                return;
              }
            }
          }
          const t = ++g.ticks * dt;
          g.x = 0.55 * detSin(t * 1.3);
          g.y = 1.7 + 0.12 * detSin(t * 2);
          g.z = 0.25 * detSin(t);
          g.yaw = 0.65 * detSin(t * 0.8);
        });
      };
    });
  },
};
