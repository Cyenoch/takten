import { defineBrain, lastSeen, walkTo, type Mind } from "@takten/ai";
import { With } from "@takten/ecs";
import { Transform2D } from "@takten/transform";

import { Attack, Enemy, Keeper, Phase, Species, Watch } from "./state";

export const hunt = defineBrain({
  name: "hunt",
  board: {},
  checks: {
    hunting: {
      test({ world, entity }) {
        const { phase, fires } = world.resource(Watch);
        const enemy = world.get(entity, Enemy);
        return (
          phase === Phase.hunt &&
          enemy.attack === Attack.pursue &&
          (enemy.kind === Species.moth || fires >= 2)
        );
      },
    },
  },
  actions: {
    pursue: walkTo((mind: Mind<{}>) => {
      const { world, entity } = mind;
      if (world.getField(entity, Enemy, "kind") === Species.moth) return lastSeen(mind);
      return world.get(world.query(With(Keeper)).first(), Transform2D);
    }),
  },
});
