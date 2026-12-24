import { expect, test } from "bun:test";
import { createTestGame } from "@takten/build/testing";
import { createWorld, NULL_ENTITY } from "@takten/ecs";
import { Tables } from "@takten/tables";
import { flightCourse } from "./skydive";
import { Action, Intent, Motion, buttons } from "./control";
import { Match, Member, Squad, entrants, modes } from "./match";

test("one seeded crossing launches each occupant once, including breakaways and forced exits", async () => {
  const game = await createTestGame(import.meta.dir, { seed: 42, record: false });
  try {
    const { Deployment, royaleLayout } = await import("./layout");
    const { boardCarrier, carrierMap, carrierStep, selectRoute } = await import("./carrier");
    const tables = game.app.get(Tables);
    const route = selectRoute(tables, 42, 10);
    expect(selectRoute(tables, 42, 10)).toEqual(route);
    expect(
      new Set(Array.from({ length: 64 }, (_, seed) => selectRoute(tables, seed, 10).route)).size,
    ).toBe(4);
    expect(carrierMap(route, 10)).toMatchObject({ countdown: 180, progress: 0, y: 200 });
    expect(carrierMap(route, 490)).toMatchObject({
      progress: 0.5,
      x: (route.startX + route.endX) / 2,
      z: (route.startZ + route.endZ) / 2,
    });
    expect(carrierMap(route, 790)).toMatchObject({ progress: 1, x: route.endX, z: route.endZ });
    for (const mode of modes) {
      const world = createWorld({ ...royaleLayout, maxEntities: 128 });
      const match = world.spawn();
      world.add(match, Match, { seed: 42, mode });
      world.add(match, Deployment);
      let squad = NULL_ENTITY;
      const actors = Array.from({ length: entrants }, (_, slot) => {
        if (mode !== "duos" || slot % 2 === 0) {
          squad = world.spawn();
          world.add(squad, Squad, { match });
        }
        const id = world.spawn();
        world.add(id, Member, { slot, entry: mode, squad, controller: slot % 2 ? "human" : "bot" });
        world.add(id, Motion);
        world.add(id, Intent);
        world.add(id, Action);
        world.mutate(match, Match, (m) => m.roster.set(slot, id));
        return id;
      });
      boardCarrier(world, match, tables, 10);
      const [partner, leader, detached, other] = actors;
      world.setField(leader!, Intent, "levels", buttons.jump);
      world.setField(detached!, Intent, "levels", buttons.detach);
      expect(carrierStep(world, match, 189)).toEqual([]);
      expect(carrierStep(world, match, 190)).toEqual([]);
      world.setField(leader!, Intent, "levels", 0);
      carrierStep(world, match, 191);
      world.setField(leader!, Intent, "levels", buttons.jump);
      world.setField(other!, Intent, "levels", buttons.jump);
      const first = carrierStep(world, match, 192);
      expect(first.map((e) => e.actor)).toEqual(
        mode === "duos" ? [partner!, leader!, other!] : [leader!, other!],
      );
      expect(world.getField(detached!, Motion, "follow")).toBe(NULL_ENTITY);
      if (mode === "duos") {
        expect(world.getField(partner!, Motion, "follow")).toBe(leader!);
        expect(first[0]!.position).not.toEqual(first[1]!.position);
        world.set(leader!, Intent, { moveZ: 32767, pitch: 10000 });
        world.set(partner!, Intent, { moveX: 32767 });
        expect(flightCourse(world, partner!)).toMatchObject({
          moveX: 0,
          moveZ: 32767,
          pitch: 10000,
        });
        const attached = world.snapshot();
        world.setField(partner!, Intent, "levels", buttons.detach);
        expect(flightCourse(world, partner!)).toMatchObject({ moveX: 32767, moveZ: 0, pitch: 0 });
        const away = world.snapshot();
        world.restore(attached);
        world.setField(leader!, Member, "controller", "retired");
        expect(flightCourse(world, partner!).moveX).toBe(32767);
        world.restore(away);
        world.setField(partner!, Intent, "levels", 0);
        expect(flightCourse(world, partner!).moveX).toBe(32767);
        expect(world.getField(partner!, Motion, "follow")).toBe(NULL_ENTITY);
      }
      expect(carrierStep(world, match, 193)).toEqual([]);
      const forced = carrierStep(world, match, 790);
      expect(forced.length + first.length).toBe(32);
      expect(new Set(forced.map(({ position }) => position.x + "," + position.z)).size).toBe(
        forced.length,
      );
      expect(new Set([...first, ...forced].map((e) => e.actor)).size).toBe(32);
      expect(carrierStep(world, match, 791)).toEqual([]);
      expect(world.getField(detached!, Motion, "launchedAt")).toBe(790);
      expect(world.getField(leader!, Motion, "launchedAt")).toBe(192);
    }
  } finally {
    await game.close();
  }
}, 30000);
