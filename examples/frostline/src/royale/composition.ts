import type { App } from "@takten/core";
import type { EntityId } from "@takten/ecs";
import { onSceneEnter } from "@takten/scene/runtime";
import { relay, relayEntity, Round, Soldier } from "../state";
import { Action, Aim, Intent, Motion } from "./control";
import { Inventory } from "./items";
import { entrants, Life, Match, Member } from "./match";
import { freezeRoster, roster, type Entry } from "./roster";

export function composeMatch(app: App, offline?: Entry) {
  const { world } = app;
  app.onDispose(
    onSceneEnter(app, ({ file, reason, switches, context }) => {
      if (file !== relay || reason !== "enter") return;
      const source = world.query(Round).first();
      const round = world.get(source, Round);
      world.remove(source, Round);
      const match = context.spawn();
      world.add(match, Round, round);
      const actors: EntityId[] = [];
      world.query(Soldier).each((id, actor) => {
        if (actor.slot >= entrants || actors[actor.slot] !== undefined)
          throw new Error("Invalid Soldier slot " + actor.slot);
        actors[actor.slot] = id;
      });
      for (let slot = 0; slot < entrants; slot++) {
        const id = actors[slot];
        if (id === undefined) throw new Error("Missing Soldier slot " + slot);
        world.add(id, Member, { slot, actor: slot + 1 });
        world.add(id, Life);
        world.add(id, Inventory);
        world.add(id, Motion, { phase: "walking" });
        world.add(id, Intent);
        world.add(id, Action);
        world.add(id, Aim);
      }
      world.add(match, Match, {
        id: switches,
        seed: app.options.seed ?? 1,
        phase: "loading",
        roster: actors,
      });
      if (offline) {
        const slot = world.getField(relayEntity(world, "player"), Soldier, "slot");
        freezeRoster(
          world,
          match,
          roster(
            offline,
            [{ mode: offline, members: ["local"] }],
            [{ playerId: "local", seat: slot + 1 }],
          ),
        );
      }
    }),
  );
}
