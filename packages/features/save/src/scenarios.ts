import { describe, expect, test } from "bun:test";
import { Schema } from "effect";

import { defineSave, mergeWith, openDoc, withDefault, type SaveStore } from "./index";
import { device, runSave, type unreliable } from "./testing";

export const Progress = defineSave(
  "progress",
  1,
  mergeWith(
    Schema.Struct({
      wins: mergeWith(Schema.Int.pipe(withDefault(0)), "sum"),
      best: mergeWith(Schema.Int.pipe(withDefault(0)), "max"),
      unlocked: mergeWith(Schema.Array(Schema.String).pipe(withDefault(["pan"])), "union"),
      name: mergeWith(withDefault(Schema.String, "Egg"), "latest"),
      hero: withDefault(Schema.Struct({ id: Schema.String, level: Schema.Int }), {
        id: "ann",
        level: 1,
      }),
      heroes: mergeWith(
        withDefault(Schema.Record(Schema.String, mergeWith(Schema.Int, "max")), {
          ann: 1,
          bob: 1,
        }),
        "fields",
      ),
    }),
    "fields",
  ),
);

export async function value(store: SaveStore) {
  const result = await runSave(store.load(Progress, "main"));
  if (result.status === "empty") return undefined;
  if (result.status !== "ok") throw new Error(result.status);
  return result.value;
}

export async function edit(
  store: SaveStore,
  change: Parameters<Awaited<ReturnType<typeof doc>>["edit"]>[0],
) {
  const opened = await doc(store);
  opened.edit(change);
  await runSave(opened.close());
}
export const doc = (store: SaveStore) => runSave(openDoc(store, Progress));

/**
 * What has to hold for one player's two devices, whatever server `connect` leads to. Every call is another player.
 * `rounds`: how many random games are played.
 */
export function twoDevices(
  name: string,
  connect: () => Promise<ReturnType<typeof unreliable>>,
  rounds = 150,
): void {
  describe(name, () => {
    test("what both did offline is merged by the rule of each field, and both end up the same", async () => {
      const cloud = await connect();
      const [a, b] = [device(cloud), device(cloud)];
      await edit(a.store, (d) =>
        Object.assign(d, { wins: 10, best: 50, unlocked: ["pan", "pot"] }),
      );
      expect(await runSave(a.cloud.sync(Progress))).toEqual({ status: "synced", pulled: false });
      expect(await runSave(b.cloud.sync(Progress))).toEqual({ status: "synced", pulled: true });

      await edit(a.store, (d) => {
        d.wins += 2;
        d.best = 80;
        d.unlocked = ["pan", "pot", "lid"];
        d.name = "Old";
        d.heroes["ann"] = 4;
        d.hero = { id: "ann", level: 4 };
      });
      await edit(b.store, (d) => {
        d.wins += 3;
        d.best = 70;
        d.unlocked = ["pot", "fork"];
        d.name = "New";
        d.heroes["ann"] = 3;
        delete d.heroes["bob"];
      });
      await runSave(a.cloud.sync(Progress));
      expect(await runSave(b.cloud.sync(Progress))).toEqual({ status: "synced", pulled: true });
      await runSave(a.cloud.sync(Progress));
      const merged = {
        wins: 15,
        best: 80,
        unlocked: ["pot", "fork", "lid"],
        name: "New",
        heroes: { ann: 4 },
        hero: { id: "ann", level: 4 },
      };
      expect(await value(a.store)).toEqual(merged);
      expect(await value(b.store)).toEqual(merged);

      const { writes } = cloud;
      const stored = a.memory.writes;
      for (const { cloud: sync } of [a, b, a]) {
        expect(await runSave(sync.sync(Progress))).toEqual({ status: "synced", pulled: false });
      }
      expect([cloud.writes, a.memory.writes]).toEqual([writes, stored]);
    });

    test("the same change of a counter on both devices is two changes", async () => {
      const cloud = await connect();
      const [a, b] = [device(cloud), device(cloud)];
      await edit(a.store, (d) => void (d.wins = 5));
      await runSave(a.cloud.sync(Progress));
      await runSave(b.cloud.sync(Progress));
      for (const { store } of [a, b]) await edit(store, (d) => void d.wins++);
      await runSave(a.cloud.sync(Progress));
      await runSave(b.cloud.sync(Progress));
      expect((await value(b.store))?.wins).toBe(7);
    });

    test("an upload whose answer got lost is not counted twice, also after others built on it", async () => {
      for (const othersFirst of [false, true]) {
        const cloud = await connect();
        const [a, b] = [device(cloud), device(cloud)];
        await edit(a.store, (d) => void (d.wins = 10));
        await runSave(a.cloud.sync(Progress));
        await runSave(b.cloud.sync(Progress));
        await edit(a.store, (d) => void (d.wins = 12));
        await edit(b.store, (d) => void (d.wins = 13));
        const problems = [undefined, "reply"] as const;
        let call = 0;
        cloud.fail = () => problems[call++];
        expect((await runSave(a.cloud.sync(Progress))).status).toBe("failed");
        if (othersFirst) await runSave(b.cloud.sync(Progress));
        // The game was started again in between.
        await runSave(a.open().cloud.sync(Progress));
        await runSave(b.cloud.sync(Progress));
        await runSave(a.cloud.sync(Progress));
        expect([(await value(a.store))?.wins, (await value(b.store))?.wins]).toEqual([15, 15]);
      }
    });

    test("defaults nobody touched stay defaults after a sync, except where a counter starts", async () => {
      const cloud = await connect();
      const [a, b] = [device(cloud), device(cloud)];
      await edit(a.store, (d) => void (d.best = 3));
      await edit(b.store, (d) => void (d.name = "Bo"));
      await runSave(a.cloud.sync(Progress));
      await runSave(b.cloud.sync(Progress));
      const { data, removed } = JSON.parse(await runSave(b.store.export(Progress, "main"))).body;
      expect({ data, removed }).toEqual({ data: { best: 3, name: "Bo", wins: 0 }, removed: [] });
    });

    test("without a connection the game goes on, and nothing is lost", async () => {
      const cloud = await connect();
      const a = device(cloud);
      cloud.fail = () => "request";
      await edit(a.store, (d) => void (d.wins = 1));
      const result = await runSave(a.cloud.sync(Progress));
      expect(result.status === "failed" && String(result.error)).toMatch(/offline/);
      await edit(a.store, (d) => void d.wins++);
      cloud.fail = () => undefined;
      await runSave(a.cloud.sync(Progress));
      const b = device(cloud);
      await runSave(b.cloud.sync(Progress));
      expect((await value(b.store))?.wins).toBe(2);
    });

    test("with lost requests, lost answers, late uploads and kills at any write every win counts once", async () => {
      let seed = 7;
      const random = (n: number) => {
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % n;
      };
      const problems = [undefined, undefined, undefined, "request", "reply", "late"] as const;
      for (let round = 0; round < rounds; round++) {
        const cloud = await connect();
        const devices = [device(cloud), device(cloud), device(cloud)];
        let wins = 0;
        const items = new Set(["pan"]);
        cloud.fail = () => problems[random(problems.length)];
        // Also between a device's read and its write.
        cloud.reading = async () => void (random(2) === 0 && (await cloud.deliver()));
        for (let i = 0; i < 25; i++) {
          const { open, memory } = devices[random(3)] as (typeof devices)[0];
          const { store, cloud: sync } = open();
          if (random(2) === 0) {
            await edit(store, (d) => {
              d.wins++;
              d.unlocked.push(`i${i}`);
            });
            wins++;
            items.add(`i${i}`);
          } else {
            if (random(3) === 0) memory.budget = random(12);
            await runSave(sync.sync(Progress)).catch(() => undefined);
            memory.budget = Infinity;
          }
          if (random(4) === 0) await cloud.deliver();
        }
        cloud.fail = () => undefined;
        for (let i = 0; i < 2; i++) {
          for (const { open } of devices) {
            expect((await runSave(open().cloud.sync(Progress))).status).toBe("synced");
            await cloud.deliver();
          }
        }
        for (const { open } of devices) {
          const end = await value(open().store);
          expect([round, end?.wins ?? 0]).toEqual([round, wins]);
          expect(new Set(end?.unlocked ?? ["pan"])).toEqual(items);
        }
      }
    });
  });
}
