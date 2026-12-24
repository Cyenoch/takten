import { Effect } from "effect";
import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { Match, Member, Squad } from "./royale/match";
import { Round, Soldier, relayEntity } from "./state";

test("offline Solo and Duos own their round without a network or a surviving first actor", async () => {
  const { configureOffline } = await import("./main");
  for (const mode of ["solo", "duos", "duos_no_fill"] as const) {
    const game = await createTestGame(import.meta.dir, {
      scene: "scenes/relay.scene",
      seed: 42,
      record: false,
      configure: (options, start) =>
        configureOffline(mode)(options, start).pipe(
          Effect.map((builder) =>
            builder.startup((app) => {
              app.onDispose(
                app.world.observe(Soldier, {
                  onAdd(w, id, actor) {
                    if (mode === "solo") return;
                    if (actor.slot === 0 || actor.slot === 17)
                      w.setField(id, Soldier, "slot", 17 - actor.slot);
                  },
                }),
              );
            }),
          ),
        ),
    });
    try {
      const { world } = game.app;
      const player = relayEntity(world, "player");
      const match = world.query(Match).first();
      expect(world.query(Round).first()).toBe(match);
      expect(match).not.toBe(player);
      const actors = world.get(match, Match).roster;
      const slot = mode === "solo" ? 0 : 17;
      expect(actors[slot]).toBe(player);
      expect(world.getField(actors[0]!, Soldier, "slot")).toBe(0);
      expect(world.get(player, Member)).toMatchObject({ slot, controller: "human" });
      expect(actors.filter((a) => world.getField(a, Member, "controller") === "bot")).toHaveLength(
        31,
      );
      const squad = world.getField(player, Member, "squad");
      expect(actors.filter((a) => world.getField(a, Member, "squad") === squad)).toHaveLength(
        mode === "duos" ? 2 : 1,
      );
      expect(world.query(Squad).count()).toBe(mode === "solo" ? 32 : mode === "duos" ? 16 : 17);
      game.platform.input.emit({ type: "keydown", code: "Enter" });
      game.step(2);
      expect(game.platform.sockets).toHaveLength(0);
      world.destroyImmediate(player);
      game.step(2);
      expect(world.getField(match, Round, "elapsed")).toBe(4);
    } finally {
      await game.close();
    }
  }
});
