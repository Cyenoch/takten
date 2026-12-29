import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";

import {
  SaveError,
  defineSave,
  mergeWith,
  openDoc,
  type CloudSync,
  type SaveDetails,
  type SaveKind,
  type SaveStore,
  type SyncResult,
} from "./index";
import { device, runSave, server } from "./testing";
import { seal } from "./text";

const schema = (limit: number) =>
  mergeWith(
    Schema.Struct({
      wins: mergeWith(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))), "sum"),
      items: mergeWith(
        Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
        "union",
      ),
      level: mergeWith(
        Schema.Int.check(Schema.isLessThanOrEqualTo(limit)).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(1)),
        ),
        "max",
      ),
      hero: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("ann"))),
    }),
    "fields",
  );
const Progress = defineSave("progress", 1, schema(60));
/** An update that lowers the limit of the level. */
const Lowered = Progress.next(2, schema(50), (old) => old);
type Kind = typeof Progress;

type Device = ReturnType<typeof device>;

async function win(store: SaveStore, item: string, kind: Kind = Progress, slot = "main") {
  const doc = await runSave(openDoc(store, kind, { slot }));
  doc.edit((d) => {
    d.wins++;
    d.items.push(item);
  });
  await runSave(doc.close());
}

async function has(store: SaveStore, slot = "main", kind: SaveKind<Kind["schema"]> = Progress) {
  const result = await runSave(store.load(kind, slot));
  return "value" in result ? { wins: result.value.wins, items: result.value.items } : result.status;
}

/** Two devices that have synced a save with the items a, b and c. */
async function synced(slot = "main") {
  const cloud = server();
  const [a, b] = [device(cloud), device(cloud)];
  for (const item of ["a", "b", "c"]) await win(a.store, item, Progress, slot);
  await runSave(a.cloud.sync(Progress, slot));
  await runSave(b.cloud.sync(Progress, slot));
  return { cloud, a, b };
}
const ALL = { wins: 3, items: ["a", "b", "c"] };

/** Ruins every version of the save, or only those that `which` picks by their text. */
function ruin({ memory }: Device, which = (_text: string) => true) {
  for (const [key, text] of memory.texts) {
    if (key.includes("/s/progress/main/") && which(text)) memory.texts.set(key, text.slice(0, 30));
  }
}
function ruinDirectory({ memory }: Device) {
  for (const key of memory.texts.keys()) if (key.includes("/dir/")) memory.texts.set(key, "{");
}

function asked<T>(result: SyncResult<T>) {
  if (result.status !== "choose") throw new Error(`expected a question, got ${result.status}`);
  return result;
}

describe("a save that does not go on from the last one is not passed on without asking", () => {
  test("a damaged save that the game deletes to begin anew", async () => {
    for (const plays of [false, true]) {
      const { a, b } = await synced();
      ruin(a);
      const { store, cloud } = a.open();
      await expect(runSave(openDoc(store, Progress))).rejects.toThrow("CORRUPT");
      await runSave(store.delete(Progress, "main"));
      if (plays) await win(store, "new");
      const question = asked(await runSave(cloud.sync(Progress)));
      expect(question.cloud.value?.wins).toBe(3);
      await runSave(b.cloud.sync(Progress));
      expect(await has(b.store)).toEqual(ALL);
      await runSave(question.choose("cloud"));
      expect(await has(store)).toEqual(ALL);
    }
  });

  test("a save that was read and then deleted is gone on both devices, without a question", async () => {
    const { a, b } = await synced();
    await runSave(a.store.load(Progress, "main"));
    await runSave(a.store.delete(Progress, "main"));
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    expect((await runSave(b.cloud.sync(Progress))).status).toBe("synced");
    expect(await has(b.store)).toBe("empty");
  });

  test("a tab that overwrites what another tab got from the cloud", async () => {
    const { a, b } = await synced();
    const [one, two] = [a.open(), a.open()];
    const doc = await runSave(openDoc(one.store, Progress));
    await win(b.store, "phone");
    await runSave(b.cloud.sync(Progress));
    await runSave(two.cloud.sync(Progress));
    doc.edit((d) => void d.items.push("tab"));
    await expect(runSave(one.store.flush())).rejects.toThrow("CONFLICT");
    await runSave(doc.overwrite());
    asked(await runSave(one.cloud.sync(Progress)));
    await runSave(b.cloud.sync(Progress));
    expect(await has(b.store)).toEqual({ wins: 4, items: ["a", "b", "c", "phone"] });
  });

  test("a game that keeps its value and saves with `overwrite`", async () => {
    const { a, b } = await synced();
    const loaded = await runSave(a.store.load(Progress, "main"));
    if (loaded.status !== "ok") throw new Error(loaded.status);
    await win(b.store, "phone");
    await runSave(b.cloud.sync(Progress));
    await runSave(a.cloud.sync(Progress));
    const { value } = loaded;
    await expect(runSave(a.store.save(Progress, "main", value))).rejects.toThrow("CONFLICT");
    await runSave(a.store.save(Progress, "main", value, { overwrite: true }));
    asked(await runSave(a.cloud.sync(Progress)));
    // Nothing was replaced that this game had not seen, so this is an ordinary change.
    const c = device(server());
    await runSave(c.store.save(Progress, "main", { wins: 1 }, { overwrite: true }));
    await runSave(c.cloud.sync(Progress));
    await runSave(c.store.save(Progress, "main", { wins: 2 }, { overwrite: true }));
    expect((await runSave(c.cloud.sync(Progress))).status).toBe("synced");
  });

  test("a copy over another slot", async () => {
    const { a, b } = await synced("two");
    await win(a.store, "main");
    await win(b.store, "more", Progress, "two");
    await runSave(b.cloud.sync(Progress, "two"));
    await runSave(a.store.load(Progress, "two"));
    await runSave(a.store.copy(Progress, "main", "two"));
    const question = asked(await runSave(a.cloud.sync(Progress, "two")));
    expect(question.device.value?.items).toEqual(["main"]);
    expect(question.cloud.value?.items).toEqual(["a", "b", "c", "more"]);
    await runSave(question.choose("device"));
    await runSave(b.cloud.sync(Progress, "two"));
    expect(await has(b.store, "two")).toEqual({ wins: 1, items: ["main"] });
  });

  test("saves that were found again, every time", async () => {
    const { a, b } = await synced();
    for (let time = 0; time < 2; time++) {
      ruin(a, (text) => text.includes('"c"'));
      ruinDirectory(a);
      const { store, cloud } = a.open();
      await runSave(store.rebuild([{ kind: Progress, slot: "main" }]));
      // The question is still there after a lost connection and a new start.
      const question = asked(await runSave(a.open().cloud.sync(Progress)));
      expect(question.cloud.value?.wins).toBe(3);
      expect((await runSave(cloud.sync(Progress))).status).toBe("choose");
      if (time === 0) await runSave(question.choose("cloud"));
    }
    await runSave(b.cloud.sync(Progress));
    expect(await has(b.store)).toEqual(ALL);
  });

  test("an older version, also if the directory is lost before the next sync", async () => {
    const { a, b } = await synced();
    await runSave(a.store.load(Progress, "main"));
    const [, older] = await runSave(a.store.history(Progress, "main"));
    await runSave(a.store.restore(Progress, "main", older!.rev));
    await win(a.store, "d");
    ruinDirectory(a);
    const { store, cloud } = a.open();
    await runSave(store.rebuild([{ kind: Progress, slot: "main" }]));
    asked(await runSave(cloud.sync(Progress)));
    await runSave(b.cloud.sync(Progress));
    expect(await has(b.store)).toEqual(ALL);
  });

  test("a sync that was killed, after which the directory is lost", async () => {
    for (let budget = 0; budget < 14; budget++) {
      const { a, b } = await synced();
      await win(a.store, "d");
      await runSave(a.cloud.sync(Progress));
      b.memory.budget = budget;
      await runSave(b.cloud.sync(Progress)).catch(() => undefined);
      b.memory.budget = Infinity;
      await win(b.open().store, "e");
      ruinDirectory(b);
      const { store, cloud } = b.open();
      await runSave(store.rebuild([{ kind: Progress, slot: "main" }]));
      const result = await runSave(cloud.sync(Progress));
      await runSave(a.cloud.sync(Progress));
      const end = await has(a.store);
      if (result.status === "synced") expect(end).toEqual({ wins: 5, items: [..."abcde"] });
      else expect([budget, end]).toEqual([budget, { wins: 4, items: [..."abcd"] }]);
    }
  });
});

describe("after an update that lowered a limit", () => {
  /** A device with wins that are not synced and a level that is too high now. */
  async function outdated() {
    const { a, b } = await synced();
    await win(a.store, "d");
    await runSave(a.cloud.sync(Progress));
    await win(b.store, "e");
    const doc = await runSave(openDoc(b.store, Progress));
    doc.edit((d) => void (d.level = 55));
    await runSave(doc.close());
    return { a, ...b.open() };
  }

  test("the device's save is offered repaired, and keeps what was not synced yet", async () => {
    const { a, store, cloud } = await outdated();
    const result = await runSave(cloud.sync(Lowered));
    if (result.status !== "repaired") throw new Error(result.status);
    expect([result.side, result.value.level, result.value.wins]).toEqual(["device", 50, 4]);
    expect((await runSave(store.load(Lowered, "main"))).status).toBe("repaired");
    expect((await runSave(result.accept())).status).toBe("synced");
    expect(await has(store, "main", Lowered)).toEqual({ wins: 5, items: [..."abced"] });
    await runSave(a.cloud.sync(Lowered));
    expect(await has(a.store, "main", Lowered)).toEqual({ wins: 5, items: [..."abced"] });
  });

  test("a save whose text is lost is found in the history, where every version has the old limit", async () => {
    const a = device(server());
    for (const wins of [1, 2, 3]) {
      await runSave(a.store.save(Progress, "main", { wins, level: 55 }));
    }
    ruin(a, (text) => text.includes('"wins":3'));
    const { store } = a.open();
    const loaded = await runSave(store.load(Lowered, "main"));
    if (loaded.status !== "repaired") throw new Error(loaded.status);
    expect(loaded.value).toMatchObject({ wins: 2, level: 50 });
    expect(loaded.changes.map(({ path, action }) => [path, action])).toEqual([
      ["", "older"],
      ["level", "clamped"],
    ]);
    await runSave(store.acceptRepair(Lowered, "main"));
    expect(await runSave(store.load(Lowered, "main"))).toMatchObject({
      status: "ok",
      value: { wins: 2 },
    });
  });

  test("going back to a version with the old limit works, and it is repaired like any other save", async () => {
    const { store } = device(server());
    for (const wins of [1, 2]) await runSave(store.save(Progress, "main", { wins, level: 55 }));
    await runSave(store.load(Lowered, "main"));
    const [one] = await runSave(store.history(Lowered, "main"));
    await runSave(store.restore(Lowered, "main", one!.rev));
    const loaded = await runSave(store.load(Lowered, "main"));
    expect(loaded as object).toMatchObject({ status: "repaired", value: { wins: 1, level: 50 } });
  });

  test("a repair is only accepted for the save it was offered for", async () => {
    const { store, cloud } = await outdated();
    const result = await runSave(cloud.sync(Lowered));
    if (result.status !== "repaired") throw new Error(result.status);
    // A tab in which the old game still runs.
    await win(store, "x");
    const again = await runSave(result.accept());
    if (again.status !== "repaired") throw new Error(again.status);
    expect(again.value.items).toEqual([..."abcex"]);
    expect((await runSave(store.load(Lowered, "main"))).status).toBe("repaired");
    expect((await runSave(again.accept())).status).toBe("synced");
  });
});

describe("a question while the game goes on", () => {
  /** Both devices have changed the hero, and the document of `b` is open. */
  async function question() {
    const { a, b } = await synced();
    const setHero = async (store: SaveStore, hero: string) => {
      const doc = await runSave(openDoc(store, Progress));
      doc.edit((d) => void (d.hero = hero));
      return doc;
    };
    const theirs = await setHero(a.store, "bob");
    await runSave(a.cloud.sync(Progress));
    const doc = await setHero(b.store, "cat");
    return { a, b, doc, theirs, result: asked(await runSave(b.cloud.sync(Progress))) };
  }
  const play = (doc: Awaited<ReturnType<typeof question>>["doc"], item: string) =>
    doc.edit((d) => {
      d.wins++;
      d.items.push(item);
    });

  test("the answer counts for what was shown, and what was played since is added to it", async () => {
    for (const side of ["device", "cloud"] as const) {
      const { a, doc, result } = await question();
      play(doc, "d");
      expect((await runSave(result.choose(side))).status).toBe("synced");
      const end = { wins: 4, items: [..."abcd"], level: 1, hero: side === "cloud" ? "bob" : "cat" };
      expect(doc.value).toEqual(end);
      await runSave(a.cloud.sync(Progress));
      const other = await runSave(a.store.load(Progress, "main"));
      expect("value" in other && other.value).toEqual(end);
      // The same answer once more must not count it again.
      play(doc, "e");
      await runSave(result.choose(side));
      expect(doc.value.wins).toBe(5);
    }
  });

  test("it asks again if the cloud has changed, or the player has changed what the question was about", async () => {
    const first = await question();
    await win(first.a.store, "d");
    await runSave(first.a.cloud.sync(Progress));
    const again = asked(await runSave(first.result.choose("device")));
    expect(again.cloud.value?.wins).toBe(4);
    expect((await runSave(again.choose("device"))).status).toBe("synced");
    expect([first.doc.value.wins, first.doc.value.hero]).toEqual([4, "cat"]);

    const second = await question();
    second.doc.edit((d) => void (d.hero = "dan"));
    expect(asked(await runSave(second.result.choose("cloud"))).device.value?.hero).toBe("dan");
  });

  test("nothing played since is lost by choosing the side that was deleted: it asks again", async () => {
    const { a, b } = await synced();
    await runSave(b.store.load(Progress, "main"));
    await runSave(b.store.delete(Progress, "main"));
    await runSave(b.cloud.sync(Progress));
    const doc = await runSave(openDoc(a.store, Progress));
    play(doc, "d");
    const first = asked(await runSave(a.cloud.sync(Progress)));
    play(doc, "e");
    const again = asked(await runSave(first.choose("cloud")));
    expect(again.device.value?.items).toEqual([..."abcde"]);
    expect((await runSave(again.choose("cloud"))).status).toBe("synced");
    expect(doc.value.wins).toBe(0);
  });

  test("a repair of the cloud's save can be accepted as well", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(a.store.save(Progress, "main", { level: 55, wins: 3 }));
    await runSave(a.cloud.sync(Progress));
    const doc = await runSave(openDoc(b.store, Lowered));
    const result = await runSave(b.cloud.sync(Lowered));
    if (result.status !== "repaired") throw new Error(result.status);
    expect(result.side).toBe("cloud");
    doc.edit((d) => void d.wins++);
    expect((await runSave(result.accept())).status).toBe("synced");
    expect([doc.value.level, doc.value.wins]).toEqual([50, 4]);
  });
});

describe("a save whose text is damaged while a document still has it", () => {
  for (const way of ["sync", "acceptRepair"] as const) {
    for (const all of [false, true]) {
      test(`is stored again by ${way}${all ? ", also if no version is left" : ""}`, async () => {
        const { a, b } = await synced();
        const doc = await runSave(openDoc(a.store, Progress));
        doc.edit((d) => {
          d.wins++;
          d.items.push("d");
        });
        await runSave(a.store.flush());
        ruin(a, all ? undefined : (text) => text.includes('"d"'));
        if (way === "acceptRepair") {
          const result = await runSave(a.store.acceptRepair(Progress, "main"));
          expect(result as object).toMatchObject({ status: "ok", value: { wins: 4 } });
        }
        expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
        await runSave(b.cloud.sync(Progress));
        for (const store of [a.open().store, b.store]) {
          expect(await has(store)).toEqual({ wins: 4, items: [..."abcd"] });
        }
        expect(doc.value.wins).toBe(4);
      });
    }
  }
});

test("a document that has not seen the damaged save is not mistaken for it", async () => {
  const { a } = await synced();
  await runSave(openDoc(a.store, Progress));
  const tab = a.open().store;
  await win(tab, "d");
  await win(tab, "e");
  ruin(a, (text) => text.includes('"e"'));
  await runSave(a.store.load(Progress, "main"));
  const result = await runSave(a.store.acceptRepair(Progress, "main"));
  expect(result as object).toMatchObject({ status: "repaired", value: { wins: 4 } });
});

describe("the example for starting the game in the README", async () => {
  const readme = await Bun.file(new URL("../README.md", import.meta.url)).text();
  const code = /```ts\n(function openProgress[^]*?)```/.exec(readme)?.[1] ?? "";
  const script = new Bun.Transpiler({ loader: "ts" }).transformSync(code);

  async function start({ store, cloud }: ReturnType<Device["open"]>, kind: Kind) {
    const told: string[] = [];
    const game = {
      Effect,
      openDoc,
      SaveError,
      Progress: kind,
      askPlayer: async () => "cloud",
      askToReplace: async (side: string) => told.push(`replace ${side}`) > 0,
      tellToUpdate: () => told.push("update"),
      tellOffline: () => told.push("offline"),
    };
    const make = new Function(...Object.keys(game), `${script}; return openProgress;`);
    const open = make(...Object.values(game)) as (
      player: SaveStore,
      cloud: CloudSync,
    ) => ReturnType<typeof openDoc<Kind["schema"]>>;
    const wins = await runSave(open(store, cloud)).then(
      (doc) => doc.value.wins,
      (error: unknown) => (error instanceof SaveError ? error.code : error),
    );
    return [wins, ...told];
  }
  const lowered = Lowered as unknown as Kind;

  test("opens what is there, on a new device as well, with a question if there is one", async () => {
    const { cloud, a, b } = await synced();
    expect(await start(a.open(), Progress)).toEqual([3]);
    expect(await start(device(cloud).open(), Progress)).toEqual([3]);
    await win(b.store, "d");
    await runSave(b.cloud.sync(Progress));
    await runSave(a.store.load(Progress, "main"));
    await runSave(a.store.delete(Progress, "main"));
    expect(await start(a.open(), Progress)).toEqual([4]);
  });

  test("gets a save back that cannot be read, also if the cloud's needs a repair", async () => {
    for (const kind of [Progress, lowered]) {
      const a = device(server());
      await runSave(a.store.save(Progress, "main", { wins: 3, level: 55 }));
      await runSave(a.cloud.sync(Progress));
      ruin(a);
      expect(await start(a.open(), kind)).toEqual([3, "replace device"]);
      expect(await start(a.open(), kind)).toEqual([3]);
    }
  });

  test("says so if it cannot be read and there is no connection, or if the game is too old", async () => {
    const { cloud, a, b } = await synced();
    await runSave(openDoc(b.store, Lowered)).then((doc) => doc.edit((d) => void d.wins++));
    await runSave(b.cloud.sync(Lowered));
    expect(await start(a.open(), Progress)).toEqual([3, "update"]);
    expect(await start(b.open(), Progress)).toEqual(["NEWER"]);
    ruin(a);
    cloud.fail = () => "request";
    expect(await start(a.open(), Progress)).toEqual(["CORRUPT", "offline"]);
  });
});

describe("progress is stored", () => {
  const Run = defineSave(
    "run",
    1,
    Schema.Struct({ floor: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) }),
  );

  test("even if the picture or summary of a document is too large, or describing it fails", async () => {
    const errors: string[] = [];
    const a = device(server(), { onError: (error) => errors.push(String(error)) });
    let describe = (): SaveDetails => ({ label: "Cave", thumbnail: "x".repeat(17_000) });
    const run = await runSave(openDoc(a.store, Run, { describe: () => describe() }));
    const progress = await runSave(openDoc(a.store, Progress));
    run.edit((d) => void d.floor++);
    progress.edit((d) => void d.wins++);
    await runSave(a.store.flush());
    expect(errors.join()).toMatch(/ann\/run\/main: stored without the thumbnail:/);
    const { store } = a.open();
    expect((await runSave(store.load(Progress, "main"))) as object).toMatchObject({
      value: { wins: 1 },
    });
    const loaded = await runSave(store.load(Run, "main"));
    expect(loaded as object).toMatchObject({ value: { floor: 1 }, info: { label: "Cave" } });
    expect("info" in loaded && loaded.info.thumbnail).toBeUndefined();

    // Oversized summary (no thumbnail) reports "stored without details" accurately.
    errors.length = 0;
    describe = () => ({ label: "Cave", summary: { note: "y".repeat(17_000) } });
    run.edit((d) => void d.floor++);
    await runSave(a.store.flush());
    expect(errors.join()).toMatch(/ann\/run\/main: stored without details:/);
    expect(await runSave(a.open().store.load(Run, "main"))).toMatchObject({
      value: { floor: 2 },
      info: { label: "" },
    });

    describe = () => {
      throw new Error("no picture");
    };
    run.edit((d) => void d.floor++);
    await runSave(a.store.flush());
    expect(errors.join()).toContain("no picture");
    expect((await runSave(a.open().store.load(Run, "main"))) as object).toMatchObject({
      value: { floor: 3 },
    });
  });

  test("cloud sync never resurrects a stale thumbnail on merge and degrades oversized remote details cleanly", async () => {
    const cloud = server();
    const [a, b] = [device(cloud), device(cloud)];
    await runSave(
      a.store.save(Progress, "main", { wins: 1 }, { label: "Old", thumbnail: "data:old" }),
    );
    await runSave(a.cloud.sync(Progress));
    await runSave(b.cloud.sync(Progress));

    // Device a opens a document whose describe returns large summary + no thumbnail:
    // cloud bodyOf must NOT merge stale `info.thumbnail` into the new details!
    const doc = await runSave(
      openDoc(a.store, Progress, {
        describe: ({ wins }) => ({ label: `W${wins}`, summary: { text: "a".repeat(12_000) } }),
      }),
    );
    await win(b.store, "b1");
    await runSave(b.cloud.sync(Progress));
    doc.edit((d) => void d.wins++);
    expect((await runSave(a.cloud.sync(Progress))).status).toBe("synced");
    const listA = await runSave(a.store.list(Progress));
    expect(listA[0]?.thumbnail).toBeUndefined();
    expect(listA[0]?.label).toBe("W3");

    // A remote cloud copy with >16 KB details degrades cleanly instead of failing local commit with INVALID.
    const existing = cloud.copies.get("progress/main");
    if (!existing) throw new Error("missing cloud copy");
    const parsed = JSON.parse(existing.text);
    const bloated = seal(
      JSON.stringify({
        ...parsed.body,
        save: {
          ...parsed.body.save,
          rev: parsed.body.save.rev + 1,
          label: "Remote",
          thumbnail: "z".repeat(18_000),
          data: { ...parsed.body.save.data, wins: 10 },
        },
        pushes: [["remoteDev", "id1", 1], ...parsed.body.pushes],
      }),
    ).text;
    cloud.copies.set("progress/main", { text: bloated, revision: "bloated-rev" });
    const c = device(cloud);
    expect((await runSave(c.cloud.sync(Progress))).status).toBe("synced");
    const loadedC = await runSave(c.store.load(Progress, "main"));
    expect(loadedC).toMatchObject({ status: "ok", value: { wins: 10 }, info: { label: "Remote" } });
    expect("info" in loadedC && loadedC.info.thumbnail).toBeUndefined();

    // A remote cloud copy with wrong-typed display metadata degrades details instead of reporting CORRUPT.
    const badMeta = seal(
      JSON.stringify({
        ...parsed.body,
        save: {
          ...parsed.body.save,
          rev: parsed.body.save.rev + 2,
          label: "KeepMe",
          thumbnail: 123,
          data: { ...parsed.body.save.data, wins: 12 },
        },
        pushes: [["remoteDev2", "id2", 1], ...parsed.body.pushes],
      }),
    ).text;
    cloud.copies.set("progress/main", { text: badMeta, revision: "bad-meta-rev" });
    const d = device(cloud);
    expect((await runSave(d.cloud.sync(Progress))).status).toBe("synced");
    const loadedD = await runSave(d.store.load(Progress, "main"));
    expect(loadedD).toMatchObject({ status: "ok", value: { wins: 12 }, info: { label: "KeepMe" } });
    expect("info" in loadedD && loadedD.info.thumbnail).toBeUndefined();

    // Non-stringifiable JSON objects (e.g. `{ toString: null }`) in cloud summary degrade without throwing TypeError.
    const badSummary = seal(
      JSON.stringify({
        ...parsed.body,
        save: {
          ...parsed.body.save,
          rev: parsed.body.save.rev + 3,
          label: "BadSummary",
          summary: { broken: { toString: null } },
          data: { ...parsed.body.save.data, wins: 15 },
        },
        pushes: [["remoteDev3", "id3", 1], ...parsed.body.pushes],
      }),
    ).text;
    cloud.copies.set("progress/main", { text: badSummary, revision: "bad-summary-rev" });
    const e = device(cloud);
    expect((await runSave(e.cloud.sync(Progress))).status).toBe("synced");
    expect(await runSave(e.store.load(Progress, "main"))).toMatchObject({
      status: "ok",
      value: { wins: 15 },
      info: { label: "" },
    });
  });

  test("as it is or not at all: what text cannot hold is refused with its place", async () => {
    const Any = defineSave(
      "any",
      1,
      Schema.Struct({
        best: Schema.NullOr(Schema.Number).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(null)),
        ),
        list: Schema.Any,
      }),
    );
    const { store } = device(server());
    const save = (data: (typeof Any.schema)["Encoded"]) => runSave(store.save(Any, "main", data));
    await expect(save({ best: NaN, list: 1 })).rejects.toThrow(/INVALID.*best.*NaN/);
    await expect(save({ best: Infinity, list: 1 })).rejects.toThrow(/best.*Infinity/);
    await expect(save({ list: { a: [new Map()] } })).rejects.toThrow(/list\.a\[0\].*Map/);
    await expect(save({ list: [undefined] })).rejects.toThrow(/list\[0\]/);
    const doc = await runSave(openDoc(store, Any, { initial: { list: 1 } }));
    expect(() => doc.edit((d) => void (d.best = NaN))).toThrow(/INVALID.*best.*NaN/);
    expect(doc.value.best).toBeNull();
  });
});

describe("R-4: SandboxStorage + Saves Context.Service synchronous CoW checkpoints & fault recovery", () => {
  test("rejected batches leave room to update a saved slot after reopening the profile", async () => {
    const { headlessPlatform } = await import("@takten/platform/headless");
    const { createSandboxStorage, withSandboxPlatform } = await import("@takten/platform/sandbox");
    const { Saves, savesLayer } = await import("./index");
    const Page = defineSave("page", 1, Schema.Struct({ n: Schema.Int }));
    const storage = createSandboxStorage({ maxItemBytes: 1024 });
    const mutations: string[] = [];

    await runSave(
      Effect.gen(function* () {
        const saves = yield* Saves;
        const writer = yield* saves.openProfile("solo");
        yield* writer.save(Page, "player", { n: 42 });
        const saved = storage.capture();
        mutations.length = 0;
        for (const region of ["region-a", "region-b"]) {
          const batch = writer.write((tx) => {
            tx.save(Page, "player", { n: 0 });
            for (let i = 0; i < 7; i++) tx.save(Page, `${region}-${i}`, { n: i });
          });
          expect(yield* Effect.flip(batch)).toMatchObject({ code: "TOO_LARGE" });
          expect(storage.entries()).toEqual(saved.entries);
        }
        const oversizedPayload = writer.write((tx) => {
          tx.save(Page, "player", { n: 0 });
          tx.save(Progress, "inventory", { wins: 1, items: ["区".repeat(400)] });
        });
        expect(yield* Effect.flip(oversizedPayload)).toMatchObject({ code: "TOO_LARGE" });
        expect(mutations).toEqual([]);
        expect(storage.entries()).toEqual(saved.entries);
        yield* writer.close();

        const reader = yield* saves.openProfile("solo");
        expect((yield* reader.list(Page)).map(({ slot }) => slot)).toEqual(["player"]);
        expect(yield* reader.load(Page, "player")).toMatchObject({
          status: "ok",
          value: { n: 42 },
        });
        yield* reader.save(Page, "player", { n: 43 });
        expect(yield* reader.load(Page, "player")).toMatchObject({
          status: "ok",
          value: { n: 43 },
        });
      }).pipe(
        Effect.scoped,
        Effect.provide(savesLayer({ sandbox: true })),
        Effect.provide(
          withSandboxPlatform({
            storage: {
              ...storage,
              set(key, value) {
                mutations.push(key);
                return storage.set(key, value);
              },
              remove(key) {
                mutations.push(key);
                return storage.remove(key);
              },
            },
          }),
        ),
        Effect.provide(headlessPlatform()),
      ),
    );
  });

  test("a save that the Saves service cannot write on its own is logged when the game does not listen", async () => {
    const { buildApp, createApp } = await import("@takten/core");
    const { configureLogging, ringSink } = await import("@takten/log");
    const { headlessPlatform } = await import("@takten/platform/headless");
    const { createSandboxStorage, withSandboxPlatform } = await import("@takten/platform/sandbox");
    const { Saves, savesPlugin } = await import("./index");
    const { Exit, Scope } = await import("effect");
    const storage = createSandboxStorage();
    const recent = ringSink();
    configureLogging({ level: "warning", sinks: [recent] });
    const scope = Scope.makeUnsafe();
    try {
      const app = await Effect.runPromise(
        buildApp(
          createApp()
            .layer(withSandboxPlatform({ storage }))
            .use(savesPlugin({ sandbox: true })),
        ).pipe(Effect.provide(headlessPlatform()), (eff) => Scope.provide(eff, scope)),
      );
      const doc = await runSave(openDoc(app.get(Saves).device, Progress));
      storage.injectQuotaFull(true);
      doc.edit((d) => void (d.wins = 1));
      const logged = recent.records().filter((r) => r.level === "error");
      expect(logged.map((r) => r.category.join("."))).toEqual(["engine.save"]);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
      configureLogging({ level: "warning" });
    }
  });

  test("1,048,577 B single-key write returns item-too-large without dropping save history, >10 MiB returns quota, and half-write power loss recovers cleanly on checkpoint rollback", async () => {
    const { buildApp, createApp } = await import("@takten/core");
    const { headlessPlatform } = await import("@takten/platform/headless");
    const { createSandboxStorage, withSandboxPlatform } = await import("@takten/platform/sandbox");
    const { Saves, savesPlugin } = await import("./index");
    const { openKv } = await import("./kv");

    const RawBlob = defineSave(
      "rawBlob",
      1,
      Schema.Struct({
        tag: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
        pad: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed(""))),
      }),
    );
    const BigKvKind = defineSave("bigkv", 1, Schema.Struct({ text: Schema.String }));

    const sandboxStorage = createSandboxStorage();
    const { Exit, Layer, Scope } = await import("effect");
    const scope = Scope.makeUnsafe();
    try {
      const app = await Effect.runPromise(
        buildApp(
          createApp({ rollback: true })
            .layer(withSandboxPlatform({ storage: sandboxStorage }))
            .use(savesPlugin({ sandbox: true })),
        ).pipe(Effect.provide(Layer.mergeAll(headlessPlatform())), (eff) =>
          Scope.provide(eff, scope),
        ),
      );

      const saves = app.get(Saves);

      // 1. Build 3 versions of history in Progress via synchronous sandbox SaveDoc edits (zero Effect.sleep needed!).
      const doc = await runSave(openDoc(saves.device, Progress));
      doc.edit((d) => {
        d.wins = 1;
        d.items.push("step10");
      });
      expect(doc.dirty).toBe(false); // Flushed synchronously with autosaveDelay = 0!
      const checkpoint10 = app.sandbox.captureAll();

      doc.edit((d) => {
        d.wins = 2;
        d.items.push("step20");
      });
      doc.edit((d) => {
        d.wins = 3;
        d.items.push("step30");
      });
      expect(doc.dirty).toBe(false);
      const historyBefore = await runSave(saves.device.history(Progress, "main"));
      expect(historyBefore.length).toBeGreaterThanOrEqual(2);

      // 2. Single-key >1 MiB (1,048,577 B UTF-8) fails with TOO_LARGE / item-too-large and NEVER drops existing history.
      const rawExit = Effect.runSyncExit(sandboxStorage.set("raw/too-big", "x".repeat(1_048_577)));
      expect(Exit.isFailure(rawExit)).toBe(true);
      const kv = openKv({ storage: sandboxStorage, lock: "none" }, BigKvKind);
      await expect(runSave(kv.save({ text: "y".repeat(1_048_577) }))).rejects.toThrow(/TOO_LARGE/);

      // Also verify SaveStore itself refuses single-key item-too-large without dropping Progress history!
      const tightKeyStorage = createSandboxStorage({ maxItemBytes: 2_000 });
      const tightStore = (await import("./testing")).openTestSaves(
        { storage: tightKeyStorage, lock: "none" },
        "tight",
        { now: () => 1, onError: () => {} },
      );
      try {
        await runSave(tightStore.save(Progress, "main", { wins: 1, items: ["h1"] }));
        await runSave(tightStore.save(Progress, "main", { wins: 2, items: ["h1", "h2"] }));
        const tightHistBefore = await runSave(tightStore.history(Progress, "main"));
        expect(tightHistBefore).toHaveLength(1);
        await expect(
          runSave(tightStore.save(RawBlob, "main", { tag: "big", pad: "z".repeat(2_500) })),
        ).rejects.toThrow(/TOO_LARGE/);
        const tightHistAfter = await runSave(tightStore.history(Progress, "main"));
        expect(tightHistAfter).toHaveLength(1);
      } finally {
        await tightStore.dispose();
      }

      const historyAfterTooLarge = await runSave(saves.device.history(Progress, "main"));
      expect(historyAfterTooLarge).toEqual(historyBefore);

      // 3. Exceeding 10 MiB total quota returns FULL (quota).
      const bigChunk = "q".repeat(900_000);
      let hitQuota = false;
      for (let i = 0; i < 14; i++) {
        try {
          await runSave(saves.device.save(RawBlob, `fill-${i}`, { tag: `f${i}`, pad: bigChunk }));
        } catch (err) {
          expect(err).toBeInstanceOf(SaveError);
          expect((err as SaveError).code).toBe("FULL");
          hitQuota = true;
          break;
        }
      }
      expect(hitQuota).toBe(true);

      // 4. Capture healthy checkpoint30 after clearing fill slots, inject half-write power loss, then rollback to checkpoint30 and checkpoint10!
      for (let i = 0; i < 14; i++) {
        await runSave(saves.device.delete(RawBlob, `fill-${i}`, { overwrite: true })).catch(
          () => undefined,
        );
      }
      const checkpoint30 = app.sandbox.captureAll();

      sandboxStorage.injectNextHalfWrite();
      await expect(
        runSave(saves.device.save(RawBlob, "crash", { tag: "boom", pad: "p".repeat(1024) })),
      ).rejects.toThrow();

      // Rewind to checkpoint30: storage AND open SaveDoc are 100% intact!
      app.sandbox.restoreAll(checkpoint30);
      expect(doc.value.wins).toBe(3);
      expect(doc.value.items).toEqual(["step10", "step20", "step30"]);
      const loaded30 = await runSave(saves.device.load(Progress, "main"));
      expect(loaded30).toMatchObject({
        status: "ok",
        value: { wins: 3, items: ["step10", "step20", "step30"] },
      });

      // Rewind further back to checkpoint10: both storage AND live SaveDoc rewind to step10 and accept new branch edits without CONFLICT!
      app.sandbox.restoreAll(checkpoint10);
      expect(doc.value.wins).toBe(1);
      expect(doc.value.items).toEqual(["step10"]);
      doc.edit((d) => {
        d.wins = 10;
        d.items.push("branchB");
      });
      expect(doc.dirty).toBe(false);
      const loadedBranchB = await runSave(saves.device.load(Progress, "main"));
      expect(loadedBranchB).toMatchObject({
        status: "ok",
        value: { wins: 10, items: ["step10", "branchB"] },
      });
    } finally {
      const { Scope, Exit } = await import("effect");
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("SandboxRegistry captureAll/restoreAll flushes dirty pending SaveDoc and rehydrates in both registration orders", async () => {
    const { SandboxRegistry, createSandboxRegistry } = await import("@takten/core");
    const { Platform } = await import("@takten/platform");
    const { headlessPlatform } = await import("@takten/platform/headless");
    const { createSandboxStorage, wrapPlatformWithSandbox } =
      await import("@takten/platform/sandbox");
    const { Saves, savesLayer } = await import("./index");
    const { Context, Exit, Layer, Scope } = await import("effect");

    for (const order of ["storage-first", "saves-first"] as const) {
      const scope = Scope.makeUnsafe();
      try {
        const registry = createSandboxRegistry();
        const sandboxStorage = createSandboxStorage();
        const baseCtx = await Effect.runPromise(Layer.buildWithScope(headlessPlatform(), scope));
        const basePlatform = Context.get(baseCtx, Platform);
        const wrapped = wrapPlatformWithSandbox(basePlatform, { storage: sandboxStorage });

        if (order === "storage-first") {
          registry.register(sandboxStorage);
        }

        const savesCtx = await Effect.runPromise(
          Layer.buildWithScope(
            savesLayer({ sandbox: true, autosaveDelay: 5_000 }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  Layer.succeed(Platform, wrapped.platform),
                  Layer.succeed(SandboxRegistry, registry),
                ),
              ),
            ),
            scope,
          ),
        );

        if (order === "saves-first") {
          registry.register(sandboxStorage);
        }

        const saves = Context.get(savesCtx, Saves);
        const doc = await runSave(openDoc(saves.device, Progress));

        doc.edit((d) => {
          d.wins = 7;
          d.items.push("dirty-10");
        });
        expect(doc.dirty).toBe(true);

        const snap10 = registry.captureAll();
        expect(doc.dirty).toBe(false);

        doc.edit((d) => {
          d.wins = 99;
          d.items.push("dirty-30");
        });
        expect(doc.dirty).toBe(true);

        registry.restoreAll(snap10);
        expect(doc.dirty).toBe(false);
        expect(doc.value.wins).toBe(7);
        expect(doc.value.items).toEqual(["dirty-10"]);

        const loaded = await runSave(saves.device.load(Progress, "main"));
        expect(loaded).toMatchObject({
          status: "ok",
          value: { wins: 7, items: ["dirty-10"] },
        });
      } finally {
        await Effect.runPromise(Scope.close(scope, Exit.void));
      }
    }
  });
});
