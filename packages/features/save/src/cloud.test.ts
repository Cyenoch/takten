import { describe, expect, test } from "bun:test";
import { Effect, Fiber, Schedule, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  defineSave,
  mergeWith,
  openCloud,
  openDoc,
  openSaves,
  pinned,
  type CloudCopy,
  type CloudSync,
  type CloudTransport,
  type SaveStore,
  type SyncResult,
} from "./index";
import { Progress, doc, edit, twoDevices, value } from "./scenarios";
import { device, memoryStorage, runSave, server } from "./testing";
import { seal } from "./text";

const Run = defineSave(
  "run",
  1,
  Schema.Struct({
    level: Schema.Int,
    hp: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
  }),
);

function expectChoice<T>(result: SyncResult<T>) {
  if (result.status !== "choose") throw new Error(`expected a choice, got ${result.status}`);
  return result;
}

twoDevices("two devices", async () => server());

describe("what device and cloud agreed on", () => {
  async function synced() {
    const cloud = server();
    const a = device(cloud);
    await edit(a.store, (d) => void (d.wins = 10));
    await runSave(a.cloud.sync(Progress));
    return { cloud, a };
  }

  test("a save that was carried over by export is the same save, not more wins", async () => {
    const { cloud, a } = await synced();
    const b = device(cloud);
    await runSave(
      b.store.import(Progress, "main", await runSave(a.store.export(Progress, "main"))),
    );
    await runSave(b.cloud.sync(Progress));
    expect((await value(b.store))?.wins).toBe(10);
  });

  test("if it is damaged the player is asked instead of counting twice", async () => {
    const { a } = await synced();
    await edit(a.store, (d) => void (d.wins = 11));
    for (const [key, text] of a.memory.texts) {
      if (key.includes("/s/%40cloud/")) a.memory.texts.set(key, text.slice(5));
    }
    const choice = expectChoice(await runSave(a.cloud.sync(Progress)));
    expect([choice.device.value?.wins, choice.cloud.value?.wins]).toEqual([11, 10]);
    await runSave(choice.choose("device"));
    await edit(a.store, (d) => void d.wins++);
    await runSave(a.cloud.sync(Progress));
    expect((await value(a.store))?.wins).toBe(12);
  });

  test("nobody is asked about two equal saves, or when the cloud has nothing to offer", async () => {
    const { a } = await synced();
    const text = await runSave(a.store.export(Progress, "main"));
    await runSave(a.store.import(Progress, "main", text, { overwrite: true }));
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    expect((await value(a.store))?.wins).toBe(10);

    const other = await synced();
    for (const [key, stored] of other.a.memory.texts) {
      if (key.includes("/s/%40cloud/")) other.a.memory.texts.set(key, stored.slice(5));
    }
    other.cloud.copies.clear();
    expect((await runSave(other.a.cloud.sync(Progress))).status).toBe("synced");
    expect(other.cloud.copies.size).toBe(1);
  });

  test("after the directory had to be rebuilt the player is asked, and no win counts twice", async () => {
    const { cloud, a } = await synced();
    await edit(a.store, (d) => void (d.wins = 11));
    for (const key of a.memory.texts.keys())
      if (key.includes("/dir/")) a.memory.texts.set(key, "{");
    await runSave(a.store.rebuild([{ kind: Progress, slot: "main" }]));
    await runSave(expectChoice(await runSave(a.cloud.sync(Progress))).choose("device"));
    const b = device(cloud);
    await runSave(b.cloud.sync(Progress));
    expect((await value(b.store))?.wins).toBe(11);
  });
});

test("slots whose names only look alike together are synced apart", async () => {
  const wins = Schema.Struct({
    wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
  });
  const define = (name: string) => defineSave(name, 1, mergeWith(wins, "fields"));
  const pairs = [
    [define("a/b"), "c"],
    [define("a"), "b/c"],
  ] as const;
  const cloud = server();
  // Keeps the two apart, as a real server has to.
  const { transport } = cloud;
  const name = encodeURIComponent;
  const apart: CloudTransport = {
    list: (kind) => transport.list(name(kind)),
    read: (kind, slot) => transport.read(name(kind), name(slot)),
    write: (kind, slot, text, expected) => transport.write(name(kind), name(slot), text, expected),
  };
  const [a, b] = [device(cloud), device(cloud)].map(({ store }) => ({
    store,
    cloud: openCloud(store, apart),
  })) as unknown as [
    { store: SaveStore; cloud: CloudSync },
    { store: SaveStore; cloud: CloudSync },
  ];
  for (const [i, [kind, slot]] of pairs.entries()) {
    await runSave(a.store.save(kind, slot, { wins: 10 * (i + 1) }));
    await runSave(a.cloud.sync(kind, slot));
  }
  for (const [kind, slot] of pairs) await runSave(b.cloud.sync(kind, slot));
  for (const { store, cloud: sync } of [a, b, a]) {
    for (const [kind, slot] of pairs) {
      const loaded = await runSave(store.load(kind, slot));
      if (loaded.status !== "ok") throw new Error(loaded.status);
      await runSave(store.save(kind, slot, { wins: loaded.value.wins + 1 }));
      await runSave(sync.sync(kind, slot));
    }
  }
  const end = await Promise.all(pairs.map(([kind, slot]) => runSave(a.store.load(kind, slot))));
  expect(end.map((r) => r.status === "ok" && r.value.wins)).toEqual([13, 23]);
});

test("what the cloud replaces goes to the history, whatever its spacing", async () => {
  const kind = defineSave("auto", 1, Schema.Struct({ n: Schema.Int }), { historySpacing: 1e9 });
  const cloud = server();
  const [a, b] = [device(cloud), device(cloud)];
  await runSave(a.store.save(kind, "main", { n: 1 }));
  await runSave(a.cloud.sync(kind));
  for (const n of [2, 3, 4]) await runSave(b.store.save(kind, "main", { n }, { label: `${n}` }));
  await runSave(expectChoice(await runSave(b.cloud.sync(kind))).choose("cloud"));
  expect((await runSave(b.store.history(kind, "main")))[0]?.label).toBe("4");
});

test("CloudOptions.retry retries transient transport failures deterministically under TestClock", async () => {
  await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const cloud = server();
        let failures = 2;
        cloud.fail = () => (failures-- > 0 ? "request" : undefined);
        const memory = memoryStorage();
        const store = yield* openSaves(memory, "ann", { onError: () => {} });
        yield* store.save(Run, "main", { level: 7 });
        const sync = openCloud(store, cloud.transport, {
          retry: Schedule.recurs(3).pipe(Schedule.addDelay(() => Effect.succeed("1 second"))),
        });
        const fiber = yield* Effect.forkChild(sync.sync(Run));
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("1 second");
        const result = yield* Fiber.join(fiber);
        expect(result).toEqual({ status: "synced", pulled: false });
        expect(cloud.copies.size).toBe(1);
      }),
    ).pipe(Effect.provide(TestClock.layer())),
  );
});

describe("the player decides", () => {
  async function diverged() {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Run, "main", { level: 1 }));
    await runSave(a.cloud.sync(Run));
    await runSave(b.cloud.sync(Run));
    await runSave(b.store.load(Run, "main"));
    await runSave(a.store.save(Run, "main", { level: 2 }, { label: "A" }));
    await runSave(b.store.save(Run, "main", { level: 3, hp: 1 }, { label: "B" }));
    await runSave(a.cloud.sync(Run));
    return { cloud, a, b };
  }
  const run = async (store: SaveStore) => {
    const result = await runSave(store.load(Run, "main"));
    return result.status === "ok" ? result.value : result.status;
  };

  test("a run is never mixed: both are offered, nothing is written, and the choice reaches both devices", async () => {
    for (const side of ["device", "cloud"] as const) {
      const { cloud, a, b } = await diverged();
      const before = [new Map(b.memory.texts), new Map(cloud.copies)];
      const choice = expectChoice(await runSave(b.cloud.sync(Run)));
      expect(choice).toMatchObject({
        device: { value: { level: 3, hp: 1 }, info: { label: "B" } },
        cloud: { value: { level: 2, hp: 5 }, info: { label: "A" } },
        paths: [""],
        pulled: false,
      });
      expect([b.memory.texts, cloud.copies]).toEqual(before as never);
      const wanted = side === "device" ? { level: 3, hp: 1 } : { level: 2, hp: 5 };
      expect(await runSave(choice.choose(side))).toEqual({
        status: "synced",
        pulled: side === "cloud",
      });
      await runSave(a.cloud.sync(Run));
      expect([await run(a.store), await run(b.store)]).toEqual([wanted, wanted]);
      const labels = (await runSave(b.store.history(Run, "main"))).map((h) => h.label);
      expect(labels.includes("B")).toBe(side === "cloud");
    }
  });

  test("a choice made about something that has changed since asks again", async () => {
    for (const changed of ["device", "cloud"] as const) {
      const { a, b } = await diverged();
      const choice = expectChoice(await runSave(b.cloud.sync(Run)));
      const changing = changed === "device" ? b : a;
      await runSave(changing.store.save(Run, "main", { level: 9 }));
      if (changed === "cloud") await runSave(a.cloud.sync(Run));
      const again = expectChoice(
        await runSave(choice.choose(changed === "device" ? "cloud" : "device")),
      );
      expect(again[changed].value).toEqual({ level: 9, hp: 5 });
      expect(await run(changing.store)).toEqual({ level: 9, hp: 5 });
    }
  });

  test("only the fields without a rule are asked about", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await edit(a.store, (d) => Object.assign(d, { wins: 1, hero: { id: "a", level: 2 } }));
    await edit(b.store, (d) => Object.assign(d, { wins: 1, hero: { id: "b", level: 7 } }));
    await runSave(a.cloud.sync(Progress));
    const choice = expectChoice(await runSave(b.cloud.sync(Progress)));
    expect(choice.paths).toEqual(["hero"]);
    await runSave(choice.choose("cloud"));
    expect(await value(b.store)).toMatchObject({ wins: 2, hero: { id: "a", level: 2 } });
  });

  test("an entry deleted here and changed there is kept or deleted as a whole; one added by both is merged", async () => {
    const Hero = mergeWith(
      Schema.Struct({
        level: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))), "max"),
        skin: mergeWith(
          Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))),
          "latest",
        ),
      }),
      "fields",
    );
    const kind = defineSave(
      "team",
      1,
      mergeWith(
        Schema.Struct({
          heroes: mergeWith(
            Schema.Record(Schema.String, Hero).pipe(
              Schema.withDecodingDefaultKey(Effect.succeed({ ann: { level: 1, skin: "plain" } })),
            ),
            "fields",
          ),
        }),
        "fields",
      ),
    );
    for (const name of ["ann", "cat"]) {
      for (const side of ["device", "cloud"] as const) {
        const cloud = server();
        const [a, b] = [device(cloud), device(cloud)];
        const edits = async (store: SaveStore, level: number | undefined, skin = "gold") => {
          const opened = await runSave(openDoc(store, kind));
          opened.edit(({ heroes }) => {
            if (level === undefined) delete heroes[name];
            else heroes[name] = { level, skin };
          });
          await runSave(opened.close());
        };
        await edits(a.store, 3);
        await edits(b.store, 5);
        await runSave(a.cloud.sync(kind));
        await runSave(b.cloud.sync(kind));
        await runSave(a.cloud.sync(kind));
        const team = async (store: SaveStore) => {
          const result = await runSave(store.load(kind, "main"));
          return result.status === "ok" ? result.value.heroes[name] : result.status;
        };
        expect(await team(a.store)).toEqual({ level: 5, skin: "gold" });

        await edits(a.store, undefined);
        await edits(b.store, 6);
        await runSave(a.cloud.sync(kind));
        const choice = expectChoice(await runSave(b.cloud.sync(kind)));
        expect(choice.paths).toEqual([`heroes.${name}`]);
        await runSave(choice.choose(side));
        await runSave(a.cloud.sync(kind));
        const wanted = side === "device" ? { level: 6, skin: "gold" } : undefined;
        expect([await team(a.store), await team(b.store)]).toEqual([wanted, wanted]);
        const { removed } = JSON.parse(await runSave(a.store.export(kind, "main"))).body;
        // Only a default entry needs a note that it is gone.
        expect(removed).toEqual(side === "cloud" && name === "ann" ? [["heroes", "ann"]] : []);
      }
    }
  });

  test("nobody is asked when both devices made the same change", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await edit(a.store, (d) => Object.assign(d, { best: 1, hero: { id: "b", level: 2 } }));
    await edit(b.store, (d) => Object.assign(d, { best: 2, hero: { id: "b", level: 2 } }));
    await runSave(a.cloud.sync(Progress));
    expect((await runSave(b.cloud.sync(Progress))).status).toBe("synced");
  });

  test("parts that do not fit together are not merged", async () => {
    const kind = defineSave(
      "points",
      1,
      mergeWith(
        Schema.Struct({
          hp: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
          speed: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
        }).check(Schema.makeFilter((v) => v.hp + v.speed <= 10 || "too many points")),
        "fields",
      ),
    );
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(kind, "main", { hp: 8 }));
    await runSave(b.store.save(kind, "main", { speed: 8 }));
    await runSave(a.cloud.sync(kind));
    const choice = expectChoice(await runSave(b.cloud.sync(kind)));
    expect(choice.paths).toEqual([""]);
    await runSave(choice.choose("device"));
    expect(await runSave(b.store.load(kind, "main"))).toMatchObject({
      status: "ok",
      value: { hp: 0, speed: 8 },
    });
  });
});

describe("deleted, newer and damaged", () => {
  async function synced() {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Run, "main", { level: 1 }));
    await runSave(a.cloud.sync(Run));
    await runSave(b.cloud.sync(Run));
    return { cloud, a, b };
  }

  test("a deletion reaches the other device; a new device and an emptied cloud delete nothing", async () => {
    const { cloud, a, b } = await synced();
    await runSave(a.store.delete(Run, "main"));
    await runSave(a.cloud.sync(Run));
    expect(await runSave(b.cloud.sync(Run))).toEqual({ status: "synced", pulled: true });
    expect((await runSave(b.store.load(Run, "main"))).status).toBe("empty");

    const other = await synced();
    await runSave(device(other.cloud).cloud.sync(Run));
    expect((await runSave(other.a.cloud.sync(Run))).pulled).toBe(false);
    other.cloud.copies.clear();
    expect(await runSave(other.b.cloud.sync(Run))).toEqual({ status: "synced", pulled: false });
    expect((await runSave(other.b.store.load(Run, "main"))).status).toBe("ok");
    expect(other.cloud.copies.size).toBe(1);
    expect(cloud.copies.size).toBe(1);
  });

  test("a run ended on one device and played on another is the player's decision", async () => {
    const { a, b } = await synced();
    await runSave(a.store.delete(Run, "main"));
    await runSave(a.cloud.sync(Run));
    await runSave(b.store.load(Run, "main"));
    await runSave(b.store.save(Run, "main", { level: 2 }));
    const choice = expectChoice(await runSave(b.cloud.sync(Run)));
    expect([choice.device.value, choice.cloud.value]).toEqual([{ level: 2, hp: 5 }, undefined]);
    await runSave(choice.choose("cloud"));
    expect((await runSave(b.store.load(Run, "main"))).status).toBe("empty");
    // The player may have meant the other one.
    const [last] = await runSave(b.store.history(Run, "main"));
    await runSave(b.store.restore(Run, "main", last?.rev as number));
    expect(await runSave(b.store.load(Run, "main"))).toMatchObject({ value: { level: 2 } });
  });

  test("an old game leaves a newer cloud copy alone, and a new game takes over an old one", async () => {
    const { cloud, a, b } = await synced();
    const Next = Run.next(2, Schema.Struct({ floor: Schema.Int }), ({ level }) => ({
      floor: level,
    }));
    expect(await runSave(a.cloud.sync(Next))).toEqual({ status: "synced", pulled: false });
    await runSave(a.store.load(Next, "main"));
    await runSave(a.store.save(Next, "main", { floor: 4 }));
    await runSave(a.cloud.sync(Next));
    const copies = new Map(cloud.copies);
    await runSave(b.store.load(Run, "main"));
    await runSave(b.store.save(Run, "main", { level: 2 }));
    expect(await runSave(b.cloud.sync(Run))).toEqual({ status: "newer", pulled: false });
    expect(cloud.copies).toEqual(copies);
    expect(expectChoice(await runSave(b.cloud.sync(Next))).device.value).toEqual({ floor: 2 });
  });

  test("a cloud copy of a later format is not taken for a damaged one", async () => {
    const { cloud, a } = await synced();
    const { text, revision } = cloud.copies.get("run/main") as CloudCopy;
    const later = seal(JSON.stringify({ ...JSON.parse(text).body, format: 99, pushes: {} })).text;
    // Not even by an upload that is still waiting for this revision.
    await runSave(a.store.save(Run, "main", { level: 2 }));
    const problems = [undefined, "request"] as const;
    let call = 0;
    cloud.fail = () => problems[call++];
    expect((await runSave(a.cloud.sync(Run))).status).toBe("failed");
    cloud.copies.set("run/main", { text: later, revision });
    expect(await runSave(a.cloud.sync(Run))).toEqual({ status: "newer", pulled: false });
    expect(cloud.copies.get("run/main")).toEqual({ text: later, revision });
    // Cut off it is damaged, whatever its format was.
    cloud.copies.set("run/main", { text: later.slice(0, -9), revision: "y" });
    expect((await runSave(a.cloud.sync(Run))).status).toBe("unreadable");
  });

  test("a damaged side is reported and only replaced on request", async () => {
    const { cloud, a, b } = await synced();
    const copy = cloud.copies.get("run/main") as CloudCopy;
    cloud.copies.set("run/main", { text: copy.text.slice(5), revision: "x" });
    const bad = await runSave(a.cloud.sync(Run));
    if (bad.status !== "unreadable") throw new Error(bad.status);
    expect([bad.side, bad.error.code]).toEqual(["cloud", "CORRUPT"]);
    expect(cloud.copies.get("run/main")?.revision).toBe("x");
    expect((await runSave(bad.replace!())).status).toBe("synced");

    for (const [key, text] of b.memory.texts) {
      if (key.includes("/s/run/")) b.memory.texts.set(key, text.slice(5));
    }
    const { writes } = cloud;
    const broken = await runSave(b.cloud.sync(Run));
    if (broken.status !== "unreadable") throw new Error(broken.status);
    expect([broken.side, cloud.writes]).toEqual(["device", writes]);
    await runSave(broken.replace!());
    expect(await runSave(b.store.load(Run, "main"))).toMatchObject({
      status: "ok",
      value: { level: 1 },
    });
  });
});

describe("a save that lost something", () => {
  const breakSaves = (texts: Map<string, string>, damage: (text: string) => string) => {
    for (const [key, text] of texts) {
      if (key.includes("/s/progress/") && text.includes('"wins":100')) texts.set(key, damage(text));
    }
  };
  const cut = (text: string) => text.slice(0, text.length / 2);
  const repairs = {
    acceptRepair: async (store: SaveStore) => {
      expect((await runSave(store.load(Progress, "main"))).status).toBe("repaired");
      await runSave(store.acceptRepair(Progress, "main"));
    },
    openDoc: async (store: SaveStore) => {
      await runSave((await runSave(openDoc(store, Progress, { repair: true }))).close());
    },
    "openDoc and playing on": async (store: SaveStore) => {
      const opened = await runSave(openDoc(store, Progress, { repair: true }));
      opened.edit((d) => void (d.best = 7));
      await runSave(opened.close());
      await edit(store, (d) => void (d.best = 8));
    },
    "save of what was loaded": async (store: SaveStore) => {
      await runSave(store.load(Progress, "main"));
      await runSave(store.save(Progress, "main", { wins: 3 }));
    },
    rebuild: async (store: SaveStore, texts: Map<string, string>) => {
      for (const key of texts.keys()) if (key.includes("/dir/")) texts.set(key, "{");
      await runSave(store.rebuild([{ kind: Progress, slot: "main" }]));
    },
  };

  async function damaged(damage: (text: string) => string) {
    const cloud = server();
    const a = device(cloud);
    for (const wins of [61, 100]) {
      await edit(a.store, (d) => void Object.assign(d, { wins, best: wins }));
      await runSave(a.cloud.sync(Progress));
    }
    await runSave(a.store.close());
    breakSaves(a.memory.texts, damage);
    return { cloud, a: { ...a, ...a.open() } };
  }

  test.each(Object.entries(repairs))(
    "after %s it does not replace the cloud's without asking",
    async (_name, repair) => {
      for (const damage of [cut, (text: string) => text.replace('"wins":100', '"wins":"x"')]) {
        const { cloud, a } = await damaged(damage);
        await repair(a.store, a.memory.texts);
        const { writes } = cloud;
        const choice = expectChoice(await runSave(a.cloud.sync(Progress)));
        expect([choice.cloud.value?.wins, cloud.writes]).toEqual([100, writes]);
        await runSave(choice.choose("cloud"));
        expect((await value(a.store))?.wins).toBe(100);

        // Decided once: from here on changes are merged again.
        const b = device(cloud);
        await runSave(b.cloud.sync(Progress));
        await edit(a.store, (d) => void d.wins++);
        await edit(b.store, (d) => void d.wins++);
        for (const { cloud: side } of [a, b, a]) {
          expect((await runSave(side.sync(Progress))).status).toBe("synced");
        }
        expect((await value(a.store))?.wins).toBe(102);
      }
    },
  );

  test("the player may keep the repaired one", async () => {
    const { cloud, a } = await damaged(cut);
    await repairs.acceptRepair(a.store);
    await runSave(expectChoice(await runSave(a.cloud.sync(Progress))).choose("device"));
    const b = device(cloud);
    await runSave(b.cloud.sync(Progress));
    expect((await value(b.store))?.wins).toBe(61);
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
  });

  test("nobody is asked if the cloud was emptied, or again after taking the cloud's instead of a repair", async () => {
    const emptied = await damaged(cut);
    await repairs.acceptRepair(emptied.a.store);
    emptied.cloud.copies.clear();
    expect((await runSave(emptied.a.cloud.sync(Progress))).status).toBe("synced");
    expect(emptied.cloud.copies.size).toBe(1);

    const { a } = await damaged(cut);
    const broken = await runSave(a.cloud.sync(Progress));
    if (broken.status !== "repaired") throw new Error(broken.status);
    expect([broken.side, broken.value.wins]).toEqual(["device", 61]);
    await runSave(expectChoice(await runSave(broken.accept())).choose("cloud"));
    await edit(a.store, (d) => void d.wins++);
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    expect((await value(a.store))?.wins).toBe(101);
  });

  test("going back to an earlier version is not passed on to the other devices without asking", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    for (const wins of [1, 30]) await edit(a.store, (d) => void (d.wins = wins));
    await runSave(a.cloud.sync(Progress));
    await runSave(b.cloud.sync(Progress));
    const [earlier] = await runSave(a.store.history(Progress, "main"));
    await runSave(a.store.restore(Progress, "main", earlier?.rev as number));
    const choice = expectChoice(await runSave(a.cloud.sync(Progress)));
    expect([choice.device.value?.wins, choice.cloud.value?.wins]).toEqual([1, 30]);
    await runSave(b.cloud.sync(Progress));
    expect((await value(b.store))?.wins).toBe(30);
    await runSave(choice.choose("device"));
    await runSave(b.cloud.sync(Progress));
    expect((await value(b.store))?.wins).toBe(1);
  });

  test("with few versions in the history a repair goes back far, but takes no other device along", async () => {
    const kind = defineSave(
      "progress",
      1,
      mergeWith(
        Schema.Struct({
          wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "max"),
        }),
        "fields",
      ),
      { historySpacing: 60_000 },
    );
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    for (let wins = 1; wins <= 100; wins++) {
      await runSave(a.store.save(kind, "main", { wins }));
      if (wins === 1) await runSave(a.cloud.sync(kind));
    }
    await runSave(a.cloud.sync(kind));
    breakSaves(a.memory.texts, cut);
    expect(await runSave(a.store.load(kind, "main"))).toMatchObject({
      status: "repaired",
      value: { wins: 1 },
    });
    await runSave(a.store.acceptRepair(kind, "main"));
    const choice = expectChoice(await runSave(a.cloud.sync(kind)));
    await runSave(b.cloud.sync(kind));
    expect(await runSave(b.store.load(kind, "main"))).toMatchObject({ value: { wins: 100 } });
    await runSave(choice.choose("cloud"));
    expect(await runSave(a.store.load(kind, "main"))).toMatchObject({ value: { wins: 100 } });
  });
});

describe("the first sync of a device the player has already used", () => {
  const Player = defineSave(
    "player",
    1,
    mergeWith(
      Schema.Struct({
        name: mergeWith(
          pinned(Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("Egg")))),
          "latest",
        ),
        hero: pinned(Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("ann")))),
        wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
      }),
      "fields",
    ),
  );

  test("what nobody chose there does not count against what the player has, and is not asked about", async () => {
    const saves = {
      openDoc: async (store: SaveStore) => {
        const opened = await runSave(openDoc(store, Player));
        opened.edit((d) => void d.wins++);
        await runSave(opened.close());
      },
      "openDoc with a start of the game's own": async (store: SaveStore) => {
        const opened = await runSave(openDoc(store, Player, { initial: { name: "Guest" } }));
        opened.edit((d) => void d.wins++);
        await runSave(opened.close());
      },
      save: (store: SaveStore) => runSave(store.save(Player, "main", { wins: 1 })),
    };
    for (const play of Object.values(saves)) {
      const cloud = server();
      const [a, b] = [device(cloud), device(cloud)];
      await runSave(a.store.save(Player, "main", { name: "Bob", hero: "zed", wins: 50 }));
      await runSave(a.cloud.sync(Player));
      await play(b.store);
      expect((await runSave(b.cloud.sync(Player))).status).toBe("synced");
      expect(await runSave(b.store.load(Player, "main"))).toMatchObject({
        value: { name: "Bob", hero: "zed", wins: 51 },
      });
    }
  });

  test("what the player did choose there is asked about", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Player, "main", { hero: "zed" }));
    await runSave(a.cloud.sync(Player));
    await runSave(b.store.save(Player, "main", { hero: "cat" }));
    expect(expectChoice(await runSave(b.cloud.sync(Player))).paths).toEqual(["hero"]);
  });
});

describe("rules", () => {
  test("a schema used for several fields has the rule given at each of them, and keeps it when it is refined", async () => {
    const Count = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0)));
    const kind = defineSave(
      "counts",
      1,
      mergeWith(
        Schema.Struct({
          wins: mergeWith(Count, "sum"),
          best: mergeWith(Count, "max"),
          coins: mergeWith(Schema.Int, "sum")
            .check(Schema.isGreaterThanOrEqualTo(0))
            .annotate({ description: "all of them" })
            .pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
        }),
        "fields",
      ).check(Schema.makeFilter((v) => v.best >= 0)),
    );
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(kind, "main", { wins: 10, best: 10, coins: 10 }));
    await runSave(a.cloud.sync(kind));
    await runSave(b.cloud.sync(kind));
    await runSave(b.store.load(kind, "main"));
    await runSave(a.store.save(kind, "main", { wins: 12, best: 12, coins: 12 }));
    await runSave(b.store.save(kind, "main", { wins: 13, best: 13, coins: 13 }));
    await runSave(a.cloud.sync(kind));
    expect((await runSave(b.cloud.sync(kind))).status).toBe("synced");
    expect(await runSave(b.store.load(kind, "main"))).toMatchObject({
      value: { wins: 15, best: 13, coins: 15 },
    });
  });

  test("an entry both devices deleted stays deleted when the game merges the record itself", async () => {
    const kind = defineSave(
      "team",
      1,
      mergeWith(
        Schema.Struct({
          heroes: mergeWith(
            Schema.Record(Schema.String, Schema.Int).pipe(
              Schema.withDecodingDefaultKey(Effect.succeed({ ann: 1, bob: 1 })),
            ),
            (mine, theirs) =>
              Object.fromEntries(
                Object.entries(mine).flatMap(([id, level]) =>
                  id in theirs ? [[id, Math.max(level, theirs[id] as number)]] : [],
                ),
              ),
          ),
        }),
        "fields",
      ),
    );
    const cloud = server();
    const devices = [device(cloud), device(cloud)];
    for (const [i, { store, cloud: sync }] of devices.entries()) {
      const opened = await runSave(openDoc(store, kind));
      opened.edit(({ heroes }) => {
        delete heroes["bob"];
        heroes["ann"] = 3 + i;
      });
      await runSave(opened.close());
      expect((await runSave(sync.sync(kind))).status).toBe("synced");
    }
    const loaded = await runSave(devices[1]!.store.load(kind, "main"));
    expect(loaded.status === "ok" && loaded.value).toEqual({ heroes: { ann: 4 } });
  });

  test("one that could never be used is refused when the save is defined, wherever it is", () => {
    const wins = () => mergeWith(Schema.Int, "sum");
    const entry = Schema.Struct({ t: Schema.Literal("a"), wins: wins() });
    const hidden: Record<string, Schema.Decoder<unknown>> = {
      "stats.wins": Schema.Struct({ wins: wins() }),
      "stats.*.wins": mergeWith(Schema.Union([entry]), "latest"),
      "stats[0]": Schema.Tuple([wins()]),
    };
    for (const [place, stats] of Object.entries(hidden)) {
      const define = () => defineSave("x", 1, mergeWith(Schema.Struct({ stats }), "fields"));
      expect(define).toThrow(`[save] "x" ${place}: mergeWith has no effect`);
    }
    // @ts-expect-error Only numbers can be added.
    mergeWith(Schema.String, "sum");
    // @ts-expect-error Only objects and records have fields.
    mergeWith(Schema.Array(Schema.Int), "fields");
    // @ts-expect-error A tuple has as many elements as it has.
    mergeWith(Schema.Tuple([Schema.Int, Schema.Int]), "union");
  });
});

describe("while the game runs", () => {
  async function setup() {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await edit(a.store, (d) => void (d.wins = 1));
    await runSave(a.cloud.sync(Progress));
    await runSave(b.cloud.sync(Progress));
    await edit(a.store, (d) => void (d.wins = 5));
    await runSave(a.cloud.sync(Progress));
    return { cloud, a, b };
  }

  test("an open document follows, and keeps what is changed in it during the sync", async () => {
    const { cloud, a, b } = await setup();
    const open = await doc(b.store);
    const heard: number[] = [];
    open.subscribe(({ wins }) => heard.push(wins));
    await runSave(b.cloud.sync(Progress));
    expect([open.value.wins, open.dirty, heard]).toEqual([5, false, [5]]);

    await edit(a.store, (d) => void (d.wins = 7));
    await runSave(a.cloud.sync(Progress));
    cloud.reading = async () => {
      cloud.reading = async () => {};
      open.edit((d) => void d.wins++);
    };
    await runSave(b.cloud.sync(Progress));
    expect([open.value.wins, open.dirty]).toEqual([8, true]);
    await runSave(open.close());
    await runSave(b.cloud.sync(Progress));
    await runSave(a.cloud.sync(Progress));
    expect((await value(a.store))?.wins).toBe(8);
  });

  test("a game that goes on with what it loaded before cannot overwrite what the cloud brought", async () => {
    const { b } = await setup();
    await runSave(b.store.load(Progress, "main"));
    expect((await runSave(b.cloud.sync(Progress))).pulled).toBe(true);
    await expect(runSave(b.store.save(Progress, "main", { wins: 2 }))).rejects.toThrow(/CONFLICT/);
    expect((await value(b.store))?.wins).toBe(5);
  });

  test("syncs of the same slot at the same time do not bring back an old copy", async () => {
    const { cloud, a, b } = await setup();
    await edit(b.store, (d) => void (d.wins = 2));
    cloud.reading = async () => {
      cloud.reading = async () => {};
      // Reads, merges and uploads while the first one still holds the copy from before.
      await runSave(b.open().cloud.sync(Progress));
    };
    await runSave(b.cloud.sync(Progress));
    await runSave(a.cloud.sync(Progress));
    expect([(await value(a.store))?.wins, (await value(b.store))?.wins]).toEqual([6, 6]);
  });

  test("a run that cannot be brought together is asked about, and progress goes on being stored", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Run, "main", { level: 1 }));
    await runSave(a.cloud.sync(Run));
    await runSave(b.cloud.sync(Run));
    await runSave(a.store.save(Run, "main", { level: 5 }));
    await runSave(a.cloud.sync(Run));
    const run = await runSave(openDoc(b.store, Run, { initial: { level: 1 } }));
    const progress = await doc(b.store);
    cloud.reading = async () => {
      cloud.reading = async () => {};
      run.edit((d) => void (d.level = 2));
    };
    await runSave(b.cloud.sync(Run));
    progress.edit((d) => void (d.wins = 50));
    await runSave(b.store.flush());
    expect((await value(b.open().store))?.wins).toBe(50);
    const choice = expectChoice(await runSave(b.cloud.sync(Run)));
    expect([choice.device.value?.level, choice.cloud.value?.level]).toEqual([2, 5]);
    await runSave(choice.choose("cloud"));
    expect(run.value.level).toBe(5);
    expect((await runSave(b.cloud.sync(Progress))).status).toBe("synced");
  });

  test("the slot list shows what an open document was merged to", async () => {
    const cloud = server();
    const devices = [device(cloud), device(cloud)];
    const describe = ({ wins }: { readonly wins: number }) => ({ summary: { wins } });
    for (const [i, { store, cloud: sync }] of devices.entries()) {
      const opened = await runSave(openDoc(store, Progress, { describe }));
      opened.edit((d) => void (d.wins = 12 + i));
      await runSave(sync.sync(Progress));
    }
    const [info] = await runSave(devices[1]!.store.list(Progress));
    expect(info?.summary).toEqual({ wins: 25 });
  });

  test("syncAll goes on after a slot with a problem, and does not count as the game having seen the slots", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    for (const slot of ["one", "two"]) await runSave(b.store.save(Run, slot, { level: 1 }));
    const open = await runSave(openDoc(b.store, Run, { slot: "one", initial: { level: 1 } }));
    // Another tab.
    await runSave(b.open().store.save(Run, "one", { level: 4 }, { overwrite: true }));
    open.edit((d) => void (d.level = 3));
    const results = await runSave(b.cloud.syncAll(Run));
    const one = results.get("one");
    expect(one?.status === "failed" && String(one.error)).toMatch(/CONFLICT/);
    expect(results.get("two")?.status).toBe("synced");

    await runSave(a.cloud.syncAll(Run));
    await expect(runSave(a.store.save(Run, "two", { level: 1 }))).rejects.toThrow(/CONFLICT/);
  });

  test("syncAll finds the slots of both sides", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Run, "one", { level: 1 }));
    await runSave(b.store.save(Run, "two", { level: 2 }));
    await runSave(a.cloud.syncAll(Run));
    expect([...(await runSave(b.cloud.syncAll(Run))).keys()].sort()).toEqual(["one", "two"]);
    await runSave(a.cloud.syncAll(Run));
    expect((await runSave(a.store.list(Run))).map(({ slot }) => slot).sort()).toEqual([
      "one",
      "two",
    ]);
  });
});
