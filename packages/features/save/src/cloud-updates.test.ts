import { describe, expect, test } from "bun:test";
import { Effect, Schema, SchemaGetter } from "effect";

import {
  defineSave,
  mergeWith,
  openDoc,
  pinned,
  type SaveKind,
  type SaveStore,
  type SyncResult,
} from "./index";
import type { DeepMutable } from "./parse";
import { device, runSave, server } from "./testing";

function expectStatus<T, S extends SyncResult<T>["status"]>(result: SyncResult<T>, status: S) {
  if (result.status !== status) throw new Error(`expected ${status}, got ${result.status}`);
  return result as Extract<SyncResult<T>, { status: S }>;
}

describe("a limit lowered by an update", () => {
  const define = (max: number) =>
    defineSave(
      "progress",
      1,
      mergeWith(
        Schema.Struct({
          level: mergeWith(
            Schema.Int.check(Schema.isLessThanOrEqualTo(max)).pipe(
              Schema.withDecodingDefaultKey(Effect.succeed(1)),
            ),
            "max",
          ),
          wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
        }),
        "fields",
      ),
    );
  const [Before, After] = [define(60), define(50)];
  const load = async (store: SaveStore) => {
    const result = await runSave(store.load(After, "main"));
    return result.status === "ok" ? result.value : result.status;
  };

  async function synced() {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Before, "main", { level: 55, wins: 300 }));
    await runSave(a.cloud.sync(Before));
    await runSave(b.cloud.sync(Before));
    return { cloud, a, b };
  }

  test("a new device is offered the repaired cloud save and gets it, and nothing changes until then", async () => {
    const { cloud } = await synced();
    const copies = new Map(cloud.copies);
    const c = device(cloud);
    const offer = expectStatus(await runSave(c.cloud.sync(After)), "repaired");
    expect(offer.value).toEqual({ level: 50, wins: 300 });
    expect(offer.changes.map(({ path, action }) => `${path} ${action}`)).toEqual(["level clamped"]);
    expect([await load(c.store), cloud.copies]).toEqual(["empty", copies]);
    expect(await runSave(offer.accept())).toEqual({ status: "synced", pulled: true });
    expect(await load(c.store)).toEqual({ level: 50, wins: 300 });

    // The next one finds a save that fits.
    const d = device(cloud);
    expect((await runSave(d.cloud.sync(After))).status).toBe("synced");
    expect(await load(d.store)).toEqual({ level: 50, wins: 300 });
  });

  test("a device that was played before its first sync keeps that, too", async () => {
    const { cloud } = await synced();
    const c = device(cloud);
    await runSave(c.store.save(After, "main", { wins: 2 }));
    const offer = expectStatus(await runSave(c.cloud.sync(After)), "repaired");
    expect((await runSave(offer.accept())).status).toBe("synced");
    expect(await load(c.store)).toEqual({ level: 50, wins: 302 });
  });

  test("a repair accepted on one device is settled for the next one, and uploaded once", async () => {
    const { cloud, a } = await synced();
    await runSave(a.store.load(After, "main"));
    await runSave(a.store.acceptRepair(After, "main"));
    expect((await runSave(a.cloud.sync(After))).status).toBe("synced");
    const { writes } = cloud;
    expect((await runSave(a.cloud.sync(After))).status).toBe("synced");
    const c = device(cloud);
    expect(await runSave(c.cloud.sync(After))).toEqual({ status: "synced", pulled: true });
    expect([await load(c.store), cloud.writes]).toEqual([{ level: 50, wins: 300 }, writes]);
  });

  test("devices that have accepted the repair go on syncing, and every win counts", async () => {
    const { a, b } = await synced();
    for (const { store } of [a, b]) {
      expect((await runSave(store.load(After, "main"))).status).toBe("repaired");
      await runSave(store.acceptRepair(After, "main"));
      const opened = await runSave(openDoc(store, After));
      opened.edit((d) => void d.wins++);
      await runSave(opened.close());
    }
    for (const { open } of [a, b, a]) {
      expect((await runSave(open().cloud.sync(After))).status).toBe("synced");
    }
    const wanted = { level: 50, wins: 302 };
    expect([await load(a.store), await load(b.store)]).toEqual([wanted, wanted]);
  });
});

describe("a format changed by an update", () => {
  const V1 = defineSave("run", 1, Schema.Struct({ level: Schema.Int }));
  const V2 = V1.next(2, Schema.Struct({ floor: Schema.Int }), (old) => ({ floor: old.level }));

  test("after the update is rolled back the old game goes on syncing", async () => {
    const cloud = server();
    const a = device(cloud);
    await runSave(a.store.save(V1, "main", { level: 3 }));
    await runSave(a.cloud.sync(V1));
    expect((await runSave(a.cloud.sync(V2))).status).toBe("synced");
    await runSave(a.store.load(V1, "main"));
    await runSave(a.store.save(V1, "main", { level: 4 }));
    expect((await runSave(a.open().cloud.sync(V1))).status).toBe("synced");
    const b = device(cloud);
    await runSave(b.cloud.sync(V1));
    expect(await runSave(b.store.load(V1, "main"))).toMatchObject({ value: { level: 4 } });
  });

  test("once the first versions are no longer supported, a device that still has one takes the cloud's", async () => {
    const Late = defineSave("run", 3, Schema.Struct({ floor: Schema.Int }));
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(V1, "main", { level: 3 }));
    await runSave(a.cloud.sync(V1));
    await runSave(b.cloud.sync(V1));
    await runSave(b.store.save(Late, "main", { floor: 9 }, { overwrite: true }));
    const old = expectStatus(await runSave(b.cloud.sync(Late)), "unreadable");
    expect([old.side, old.error.code]).toEqual(["cloud", "TOO_OLD"]);
    expect((await runSave(old.replace!())).status).toBe("synced");
    const here = expectStatus(await runSave(a.cloud.sync(Late)), "unreadable");
    expect([here.side, here.error.code]).toEqual(["device", "TOO_OLD"]);
    expect((await runSave(here.replace!())).status).toBe("synced");
    expect(await runSave(a.store.load(Late, "main"))).toMatchObject({ value: { floor: 9 } });
  });

  test("a device first synced when the version it was begun with is no longer supported asks for the whole save", async () => {
    const fields = (name: string) =>
      mergeWith(
        Schema.Struct({
          name: mergeWith(
            pinned(Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(name)))),
            "latest",
          ),
          wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
        }),
        "fields",
      );
    const First = defineSave("player", 1, fields("Egg"));
    const Next = First.next(2, fields("Egg"), (old) => old);
    const Late = defineSave("player", 2, fields("Egg"));
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Late, "main", { name: "Bob", wins: 50 }));
    await runSave(a.cloud.sync(Late));
    // Begun with the first version and stored again with the second one, never synced.
    await runSave(b.store.save(First, "main", { wins: 1 }));
    const opened = await runSave(openDoc(b.store, Next));
    opened.edit((d) => void d.wins++);
    await runSave(opened.close());
    const before = [new Map(b.memory.texts), new Map(cloud.copies)];
    const choice = expectStatus(await runSave(b.cloud.sync(Late)), "choose");
    expect(choice.paths).toEqual([""]);
    expect([choice.device.value?.wins, choice.cloud.value?.name]).toEqual([2, "Bob"]);
    expect([b.memory.texts, cloud.copies]).toEqual(before as never);
    await runSave(choice.choose("cloud"));
    expect(await runSave(b.store.load(Late, "main"))).toMatchObject({
      value: { name: "Bob", wins: 50 },
    });
  });

  test("a field that a migration leaves behind does not stop the sync", async () => {
    const ignoreRest = Schema.Record(
      Schema.String,
      Schema.Unknown.pipe(
        Schema.decodeTo(Schema.Never, {
          decode: SchemaGetter.omit(),
          encode: SchemaGetter.omit(),
        }),
      ),
    );
    const Old = defineSave(
      "progress",
      1,
      mergeWith(
        Schema.StructWithRest(
          Schema.Struct({
            gold: mergeWith(
              Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
              "sum",
            ),
          }),
          [ignoreRest],
        ),
        "fields",
      ),
    );
    const New = Old.next(
      2,
      mergeWith(
        Schema.StructWithRest(
          Schema.Struct({
            coins: mergeWith(
              Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
              "sum",
            ),
          }),
          [ignoreRest],
        ),
        "fields",
      ),
      (old) => ({ ...old, coins: old.gold }),
    );
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Old, "main", { gold: 10 }));
    await runSave(a.cloud.sync(Old));
    await runSave(b.cloud.sync(Old));
    await runSave(b.store.load(Old, "main"));
    await runSave(a.store.save(Old, "main", { gold: 12 }));
    await runSave(b.store.save(Old, "main", { gold: 13 }));
    for (const { cloud: sync } of [a, b, a]) {
      expect((await runSave(sync.sync(New))).status).toBe("synced");
    }
    for (const { store } of [a, b]) {
      expect(await runSave(store.load(New, "main"))).toMatchObject({ value: { coins: 15 } });
    }
  });

  test("a counter whose start was changed before the first sync counts what was earned", async () => {
    const define = (start: number) =>
      defineSave(
        "coins",
        1,
        mergeWith(
          Schema.Struct({
            coins: mergeWith(
              Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)).pipe(
                Schema.withDecodingDefaultKey(Effect.succeed(start)),
              ),
              "sum",
            ),
          }),
          "fields",
        ),
      );
    const [Before, After] = [define(100), define(200)];
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Before, "main", { coins: 220 }));
    await runSave(b.store.save(Before, "main", { coins: 230 }));
    await runSave(a.cloud.sync(After));
    await runSave(b.cloud.sync(After));
    expect(await runSave(b.store.load(After, "main"))).toMatchObject({ value: { coins: 350 } });
  });
});

describe("years of updates, rolled-back releases, damage, repairs, new devices and bad connections", () => {
  const schema = (best: number, coins: number) => ({
    wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
    best: mergeWith(
      Schema.Int.check(Schema.isLessThanOrEqualTo(best)).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(0)),
      ),
      "max",
    ),
    coins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(coins))), "sum"),
  });
  const items = (defaults: string[]) =>
    mergeWith(
      Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaults))),
      "union",
    );
  const V1 = mergeWith(Schema.Struct({ ...schema(99, 100), items: items(["pan"]) }), "fields");
  const Second = mergeWith(Schema.Struct({ ...schema(9, 250), items: items(["pan"]) }), "fields");
  const V2 = mergeWith(
    Schema.Struct({ ...schema(9, 250), unlocked: items(["pan", "pot"]) }),
    "fields",
  );
  const V3 = mergeWith(
    Schema.Struct({
      ...schema(5, 300),
      unlocked: items(["pot"]),
      name: mergeWith(
        pinned(Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Egg")))),
        "latest",
      ),
    }),
    "fields",
  );
  const toV2 = ({ items: unlocked, ...old }: (typeof Second)["Encoded"]) =>
    unlocked ? { ...old, unlocked } : old;
  const second = defineSave("progress", 1, Second);
  const third = second.next(2, V2, toV2);
  /** The second one changes a default and a limit without a new version. */
  const releases = [defineSave("progress", 1, V1), second, third, third.next(3, V3, (old) => old)];
  const limits = [99, 9, 9, 5];
  type Value = (typeof V1)["Type"] | (typeof V2)["Type"];
  type MutableValue = DeepMutable<Value>;
  const itemsOf = <T extends Value | MutableValue>(value: T | undefined) =>
    value ? ("items" in value ? value.items : value.unlocked) : [];

  function play(seed: number, tally: Set<string>) {
    let state = seed;
    const random = (n: number) => {
      state = (Math.imul(state, 1103515245) + 12345) >>> 0;
      return (state >>> 8) % n;
    };
    const cloud = server();
    const start = () => ({
      ...device(cloud),
      release: random(2),
      /** What was in the save when it could be read last. */
      has: [] as readonly string[],
    });
    const devices = [start(), start()];
    type Device = (typeof devices)[number];
    const earned: string[] = [];
    /** What the player knew would be gone. */
    const givenUp = new Set<string>();
    /** Nothing was damaged, taken back or decided for a whole save, so every win has to count exactly once. */
    let exact = true;
    const giveUp = (before: readonly string[], kept: readonly string[]) => {
      for (const item of before) if (!kept.includes(item)) givenUp.add(item);
    };
    /** What is in the cloud at this moment, read without the code under test. */
    const inCloud = (): readonly string[] => {
      try {
        const { data } = JSON.parse(cloud.copies.get("progress/main")?.text ?? "").body.save;
        return data.items ?? data.unlocked ?? [];
      } catch {
        return [];
      }
    };
    /** Gone from a device. What the cloud has as well may only go after a question. */
    const lose = (before: readonly string[], kept: readonly string[]) =>
      giveUp(before, [...kept, ...inCloud()]);
    /** For a game that fails. */
    const log: string[] = [];
    // What the fields are called is all that differs, and `itemsOf` knows.
    const kindOf = ({ release }: Device) => releases[release] as unknown as SaveKind<typeof V1>;

    async function look(d: Device) {
      const { store } = d.open();
      const result = await runSave(store.load(kindOf(d), "main"));
      if (result.status === "ok" || result.status === "migrated") d.has = itemsOf(result.value);
      return { store, result };
    }

    async function edit(d: Device) {
      const { store, result } = await look(d);
      tally.add(`load ${result.status}`);
      if (result.status === "newer" || result.status === "unreadable") return;
      if (result.status === "repaired") {
        if (random(3) === 0) return;
        lose(d.has, itemsOf(result.value));
      }
      const item = `i${earned.length}`;
      const opened = await runSave(openDoc(store, kindOf(d), { repair: true }));
      opened.edit((draft) => {
        const value = draft as MutableValue;
        value.wins++;
        value.coins++;
        value.best = Math.min(limits[d.release] as number, value.best + 3);
        (itemsOf(value) as string[]).push(item);
      });
      earned.push(item);
      await runSave(store.close());
      await look(d);
    }

    async function sync(d: Device) {
      await look(d);
      const replaced: (readonly string[])[] = [];
      try {
        return await answer(d, replaced);
      } finally {
        // Also if the game was killed after the player agreed.
        await look(d);
        for (const before of replaced) giveUp(before, d.has);
      }
    }

    async function answer(d: Device, replaced: (readonly string[])[]) {
      let result: SyncResult<Value> = await runSave(d.open().cloud.sync(kindOf(d)));
      for (let answers = 0; answers < 5; answers++) {
        tally.add(`sync ${result.status}`);
        log.push(`  -> ${result.status}`);
        if (result.status === "choose") {
          const side = random(2) === 0 ? "device" : "cloud";
          const other = side === "device" ? "cloud" : "device";
          exact = false;
          log.push(`  chooses ${side}: ${itemsOf(result[side].value).join()}`);
          log.push(`  instead of ${itemsOf(result[other].value).join()}`);
          giveUp(itemsOf(result[other].value), itemsOf(result[side].value));
          result = await runSave(result.choose(side));
        } else if (result.status === "repaired") {
          if (result.side === "device") lose(d.has, itemsOf(result.value));
          result = await runSave(result.accept());
        } else if (result.status === "unreadable" && result.replace) {
          exact = false;
          replaced.push(result.side === "device" ? d.has : cloudHad);
          result = await runSave(result.replace());
        } else break;
      }
      return result;
    }

    let cloudHad: readonly string[] = [];
    async function damageCloud() {
      const copy = cloud.copies.get("progress/main");
      if (!copy) return;
      const probe = { ...device(cloud), release: releases.length - 1, has: [] };
      const result = await sync(probe);
      // Damaged already.
      if (result.status !== "synced") return;
      cloudHad = probe.has;
      const text = (cloud.copies.get("progress/main") as typeof copy).text.slice(3);
      cloud.copies.set("progress/main", { text, revision: `damaged ${random(1e9)}` });
    }

    async function damageDevice(d: Device) {
      const { result } = await look(d);
      if (result.status !== "ok" && result.status !== "migrated") return;
      exact = false;
      const { rev } = result.info;
      for (const [key, text] of d.memory.texts) {
        if (!key.includes("/s/progress/main/") || !text.includes(`"rev":${rev},`)) continue;
        d.memory.texts.set(
          key,
          random(2) ? text.slice(0, 40) : text.replace('"wins":', '"wins":7'),
        );
      }
    }

    async function restore(d: Device) {
      const { store, result } = await look(d);
      const [version] = await runSave(store.history(kindOf(d), "main"));
      if (result.status !== "ok" || !version || version.damaged) return;
      exact = false;
      const before = d.has;
      await runSave(store.restore(kindOf(d), "main", version.rev)).catch(() => undefined);
      // It may need a repair.
      const { result: restored } = await look(d);
      giveUp(before, "value" in restored ? itemsOf(restored.value) : d.has);
    }

    /** Deletes the save, also a damaged one, and perhaps begins anew. */
    async function remove(d: Device) {
      const { store, result } = await look(d);
      if (result.status === "empty" || result.status === "newer") return;
      exact = false;
      if (result.status === "ok" || result.status === "migrated") giveUp(d.has, []);
      else lose(d.has, []);
      await runSave(store.delete(kindOf(d), "main"));
      d.has = [];
    }

    /** One tab replaces what another one stored or got from the cloud in the meantime. */
    async function overwrite(d: Device) {
      const { store, result } = await look(d);
      if (result.status !== "ok" && result.status !== "migrated") return;
      const opened = await runSave(openDoc(store, kindOf(d)));
      if (random(2)) await edit(d);
      await sync(d);
      const before = d.has;
      exact = false;
      const item = `i${earned.length}`;
      opened.edit((draft) => {
        (draft as MutableValue).wins++;
        (itemsOf(draft as MutableValue) as string[]).push(item);
      });
      earned.push(item);
      await runSave(opened.overwrite());
      await look(d);
      lose(before, d.has);
    }

    async function rebuild(d: Device) {
      await look(d);
      const before = d.has;
      for (const key of d.memory.texts.keys()) {
        if (key.includes("/dir/")) d.memory.texts.set(key, "{");
      }
      exact = false;
      const { store } = d.open();
      await runSave(store.rebuild(["main", "copy"].map((slot) => ({ kind: kindOf(d), slot }))));
      d.has = [];
      await look(d);
      lose(before, d.has);
    }

    /** Keeps a copy in another slot, or goes back to it. */
    async function copy(d: Device) {
      const { store, result } = await look(d);
      if (result.status !== "ok") return;
      const kept = await runSave(store.load(kindOf(d), "copy"));
      if (kept.status === "empty") return runSave(store.copy(kindOf(d), "main", "copy"));
      if (kept.status !== "ok") return undefined;
      exact = false;
      const before = d.has;
      await runSave(store.copy(kindOf(d), "copy", "main"));
      await look(d);
      lose(before, d.has);
    }

    const problems = [undefined, undefined, undefined, "request", "reply", "late"] as const;

    async function step() {
      const index = random(devices.length);
      const d = devices[index] as Device;
      // Most games without what makes wins impossible to count.
      const what = random(seed % 3 === 0 ? 48 : 40);
      log.push(`device ${index}, ${what}: has ${d.has.join()}, cloud ${inCloud().join()}`);
      if (what < 16) await edit(d);
      else if (what < 32) {
        cloud.fail = () => problems[random(problems.length)];
        if (random(4) === 0) d.memory.budget = random(12);
        await sync(d).catch((error: unknown) => {
          if (!String(error).includes("killed")) throw error;
        });
        d.memory.budget = Infinity;
        cloud.fail = () => undefined;
      } else if (what < 35) d.release = Math.min(d.release + 1, releases.length - 1);
      else if (what === 35) d.release = Math.max(d.release - 1, 0);
      else if (what === 36) await damageDevice(d);
      else if (what === 37) await damageCloud();
      else if (what === 38) await restore(d);
      else if (what < 41) await remove(d);
      else if (what < 43) await overwrite(d);
      else if (what < 45) await rebuild(d);
      else if (what < 47) await copy(d);
      else if (devices.length < 5) devices.push(start());
      if (random(3) === 0) await cloud.deliver();
    }

    async function finish() {
      await cloud.deliver();
      for (const d of devices) d.release = releases.length - 1;
      for (let round = 0; round < 3; round++) {
        for (const d of devices) {
          const { store, result } = await look(d);
          if (result.status === "repaired") {
            lose(d.has, itemsOf(result.value));
            await runSave(store.acceptRepair(kindOf(d), "main"));
          }
          const { status } = await sync(d);
          // Nothing is left of it anywhere, so the player starts again.
          if (status === "unreadable") {
            giveUp(d.has, []);
            await runSave(store.delete(kindOf(d), "main", { overwrite: true }));
            exact = false;
            await edit(d);
          }
        }
      }
      const ends: (Value | undefined)[] = [];
      for (const d of devices) {
        expect((await runSave(d.open().cloud.sync(kindOf(d)))).status).toBe("synced");
        const { result } = await look(d);
        ends.push(
          result.status === "ok" || result.status === "migrated" ? result.value : undefined,
        );
      }
      return ends;
    }

    return { step, finish, earned, givenUp, log, isExact: () => exact };
  }

  test("nothing the player earned is gone unless the player was asked, and all devices agree in the end", async () => {
    const tally = new Set<string>();
    let exact = 0;
    for (let seed = 1; seed <= 400; seed++) {
      const game = play(seed * 7919, tally);
      for (let i = 0; i < 12 + (seed % 40); i++) await game.step();
      const ends = await game.finish();
      const [end] = ends;
      for (const other of ends) expect([seed, other]).toEqual([seed, end]);
      const has = itemsOf(end);
      const gone = game.earned.filter((item) => !has.includes(item) && !game.givenUp.has(item));
      expect([seed, gone, gone.length > 0 ? game.log : []]).toEqual([seed, [], []]);
      if (!game.isExact() || !end) continue;
      exact++;
      expect([seed, end.wins]).toEqual([seed, game.earned.length]);
      expect([100, 250, 300].map((coins) => coins + game.earned.length)).toContain(end.coins);
    }
    expect(exact).toBeGreaterThan(50);
    expect([...tally].sort()).toEqual([
      "load empty",
      "load migrated",
      "load newer",
      "load ok",
      "load repaired",
      "load unreadable",
      "sync choose",
      "sync failed",
      "sync newer",
      "sync repaired",
      "sync synced",
      "sync unreadable",
    ]);
  }, 60_000);
});
