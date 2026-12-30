import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { NavAgent, Navigation, NavigationGrid } from "@takten/navigation";
import { Effect } from "effect";
import { Harbor, Season } from "../src/game";
import { saveHarbor, loadHarbor } from "../src/hud";
import { Texts } from "../src/messages";
import { route } from "./route";

test("rejected bridge orders cannot turn returning workers into repeat deliveries", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    for (const [steps, actions, shot] of route) {
      game.holdActions(actions);
      game.step(steps);
      if (shot === "delivery") break;
    }
    const state = game.app.world.resource(Harbor);
    expect(state.wood).toBe(7);
    expect(state.goods).toBe(116);
    for (let i = 0; i < 5; i++) {
      game.hold("bridge");
      game.step();
      game.hold("bridge", false);
      game.step(29);
    }
    expect(state.goods).toBe(120);
    expect(state.phase).toBe(Season.Shipping);
    expect(state.shortage).toBeGreaterThan(0);
    expect(state.north).toBe(false);
  } finally {
    await game.close();
  }
});

test("demolition and port expansion preserve workers' return trips", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { world } = game.app;
    const state = world.resource(Harbor);
    game.hold("bridge");
    game.step();
    game.hold("bridge", false);
    game.step(199);
    const workers = game.entities(NavAgent);
    const returning = workers.filter((id) => world.getField(id, NavAgent, "goalX") < 204);
    expect(returning.length).toBeGreaterThan(0);
    expect(returning.length).toBeLessThan(120);
    const destinations = returning.map((id) => world.getField(id, NavAgent, "goalX"));
    game.hold("bridge");
    game.step();
    expect(state.south).toBe(false);
    expect(returning.map((id) => world.getField(id, NavAgent, "goalX"))).toEqual(destinations);
    game.hold("port");
    game.step();
    expect(state.port).toBe(true);
    expect(returning.map((id) => world.getField(id, NavAgent, "goalX"))).toEqual(destinations);
    expect(workers.some((id) => world.getField(id, NavAgent, "goalX") === 450)).toBe(true);
  } finally {
    await game.close();
  }
});

test("120 workers follow a new crossing and supply an expanded harbor after reopening", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  const reopened = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { app } = game;
    const path = () => app.get(Navigation).findPath(126, 90, 450, 126);
    for (const [steps, actions, shot] of route) {
      game.holdActions(actions);
      game.step(steps);
      if (shot === "plan") {
        expect(game.entities(NavAgent)).toHaveLength(120);
        expect(app.get(NavigationGrid).grid.cols).toBe(29);
        expect(path()).toBeNull();
      }
      if (shot === "bridges") expect(app.world.resource(Harbor).wood).toBe(18);
      if (shot === "market") break;
    }
    const state = app.world.resource(Harbor);
    expect(state.port).toBe(true);
    expect(state.selectedNorth).toBe(true);
    expect(state.north).toBe(false);
    expect(state.south).toBe(true);
    expect(app.get(NavigationGrid).grid.cols).toBe(36);
    expect(path()).not.toBeNull();
    expect(app.get(Navigation).areaAt(222, 90)).toBe(0);
    expect(app.get(Navigation).areaAt(222, 162)).toBe(1);
    expect(
      game.entities(NavAgent).filter((id) => app.world.getField(id, NavAgent, "goalX") === 450),
    ).toHaveLength(120);
    expect(await Effect.runPromise(saveHarbor(app))).toBe("saved");
    // A new headless device has its own storage. Carry over only the saved keys.
    const disk = game.platform.storage;
    for (const key of await Effect.runPromise(disk.listKeys!())) {
      const value = await Effect.runPromise(disk.get(key));
      if (value !== null) await Effect.runPromise(reopened.platform.storage.set(key, value));
    }
    expect(await Effect.runPromise(loadHarbor(reopened.app))).toBe("loaded");
    expect(reopened.stateHash).toBe(game.stateHash);
    const restored = reopened.app.world.resource(Harbor);
    expect(restored.selectedNorth).toBe(true);
    expect(reopened.app.get(Navigation).findPath(126, 90, 450, 126)).toEqual(path());
    const messages = reopened.app.get(Texts);
    await messages.setLocale("zh-CN");
    expect(messages.t("north")).toBe("北桥");
    for (let n = 0; n < 120; n++) {
      game.step();
      reopened.step();
      expect(reopened.stateHash).toBe(game.stateHash);
    }
    game.step(940);
    reopened.step(940);
    expect(restored.goods).toBeGreaterThanOrEqual(240);
    expect(restored.phase).toBe(Season.Won);
    expect(reopened.stateHash).toBe(game.stateHash);
    game.hold("retry");
    game.step();
    expect(app.get(NavigationGrid).grid.cols).toBe(29);
    expect(path()).toBeNull();
    expect(game.entities(NavAgent)).toHaveLength(120);
  } finally {
    await game.close();
    await reopened.close();
  }
});

test("a missed sailing resets the map, population and economy across three rounds", async () => {
  const g = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const state = g.app.world.resource(Harbor);
    for (let n = 0; n < 3; n++) {
      g.hold("retry", false);
      g.hold("bridge");
      g.step();
      g.hold("bridge", false);
      g.step(1799);
      expect(state.phase).toBe(Season.Lost);
      g.hold("retry");
      g.step();
      expect(state.phase).toBe(Season.Planning);
      expect(state.wood).toBe(38);
      expect(state.south).toBe(false);
      expect(g.app.get(Navigation).areaAt(222, 162)).toBe(0);
      expect(g.entities(NavAgent)).toHaveLength(120);
    }
  } finally {
    await g.close();
  }
}, 15000);
