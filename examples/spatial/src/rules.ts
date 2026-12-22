import type { Plugin } from "@takten/core";
import { defineComponent, defineEvent, enumField, f64, u8, u32 } from "@takten/ecs";
import { detAtan2, detHypot } from "@takten/math";
import { defineRecordedCommand } from "@takten/replay";
import { requestScene } from "@takten/scene/runtime";

export const clearing = "scenes/clearing.scene";
export const goal = 10;
export const seconds = 15;
export const restart = 5;
export const stones = [
  { x: -2.9, z: -1.8 },
  { x: 2.9, z: -1.8 },
  { x: -2.9, z: 2.1 },
  { x: 2.9, z: 2.1 },
] as const;

export const Hunt = defineComponent("Hunt", {
  phase: enumField(["ready", "running", "won", "lost"]),
  elapsed: u32(0),
  score: u8(0),
  gold: u8(1),
  destination: u8(0),
  x: f64(0),
  z: f64(0),
  yaw: f64(1.05),
  stride: f64(0),
});
export const Caught = defineEvent("Caught", () => ({ stone: 0 }));
export const choice = defineRecordedCommand("ChooseStone");

export const hunt: Plugin = {
  name: "hunt",
  build(b) {
    b.component(Hunt).event(Caught).use(choice.plugin);
    b.system("update", "hunt.chase", ({ world }) => {
      const foxes = world.query(Hunt);
      return (_, dt) => {
        const code = choice.read(world);
        if (code === restart) {
          requestScene(world, clearing);
          return;
        }
        foxes.each((_, fox) => {
          if (fox.phase === "won" || fox.phase === "lost") return;
          if (stones[code - 1]) {
            fox.phase = "running";
            fox.destination = code;
          }
          if (fox.phase === "ready") return;
          fox.elapsed++;
          const target = stones[fox.destination - 1];
          fox.stride = Math.max(0, Math.min(1, fox.stride + (target ? 6 : -5) * dt));
          if (target) {
            const dx = target.x - fox.x;
            const dz = target.z - fox.z;
            const distance = detHypot(dx, dz);
            const speed = 8 * dt;
            if (distance > speed) {
              fox.yaw = detAtan2(dx, dz);
              fox.x += (dx * speed) / distance;
              fox.z += (dz * speed) / distance;
            } else {
              fox.x = target.x;
              fox.z = target.z;
              if (fox.destination === fox.gold) {
                world.events.emit(Caught, (event) => {
                  event.stone = fox.gold;
                });
                fox.score++;
                if (fox.score < goal) {
                  const jump = 1 + Math.floor(world.rng.nextFloat() * (stones.length - 1));
                  fox.gold = 1 + ((fox.gold - 1 + jump) % stones.length);
                }
              }
              fox.destination = 0;
            }
          }
          if (fox.score === goal) fox.phase = "won";
          else if (fox.elapsed * dt >= seconds) fox.phase = "lost";
          if (fox.phase !== "running") fox.stride = 0;
        });
      };
    });
  },
};
