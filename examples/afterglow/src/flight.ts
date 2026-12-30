import { defineComponent, u32 } from "@takten/ecs";
import type { Plugin } from "@takten/core";

export const Flight = defineComponent("Flight", { tick: u32(), period: u32(111), laps: u32() });
export const flight: Plugin = {
  name: "afterglow.flight",
  build(builder) {
    builder.component(Flight);
    builder.system("update", "flight", ({ world }) => {
      const flights = world.query(Flight);
      return () =>
        flights.each((_, state) => {
          if (++state.tick === state.period) {
            state.tick = 0;
            state.laps++;
          }
        });
    });
  },
};
