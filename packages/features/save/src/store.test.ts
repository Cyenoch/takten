import { describe, expect, test } from "bun:test";
import { createWorld, defineComponent, f64 } from "@takten/ecs";
import { PlatformError } from "@takten/platform";
import { createSandboxStorage } from "@takten/platform/sandbox";
import { Cause, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  SaveError,
  captureWorld,
  checkSamples,
  checkSchemas,
  defineSave,
  diffSaves,
  inspectSave,
  listProfiles,
  lzw,
  openCloud,
  openDoc,
  openSaves,
  pinned,
  readSave,
  restoreWorld,
  WORLD_SNAPSHOT_VERSION,
  worldSnapshot,
  writeSave,
  type SaveDetails,
  type SaveHost,
  type StoreOptions,
} from "./index";
import { docInternal } from "./internal";
import { memoryStorage, openTestSaves, runSave, server } from "./testing";
import { seal } from "./text";

const V1 = defineSave("run", 1, Schema.Struct({ gold: Schema.Number }));
const Run = V1.next(
  2,
  Schema.Struct({ coins: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  (old) => ({
    coins: Math.round(old.gold),
  }),
);
const Newer = Run.next(3, Schema.Struct({ coins: Schema.Int, hp: Schema.Int }), (old) => ({
  ...old,
  hp: 10,
}));
const Progress = defineSave(
  "progress",
  1,
  Schema.Struct({
    wins: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
    volume: Schema.Number.check(Schema.isLessThanOrEqualTo(1)).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed(0.8)),
    ),
  }),
);

let clock = 0;
const failOnError = (error: unknown) => {
  throw error;
};
const open = (host: SaveHost, profile = "ann", options: Partial<StoreOptions> = {}) =>
  openTestSaves(host, profile, { now: () => ++clock, onError: failOnError, ...options });

async function failure<A, E>(effect: Effect.Effect<A, E>): Promise<SaveError> {
  const error = await Effect.runPromise(effect).then(
    () => undefined,
    (e: unknown) => e,
  );
  if (!(error instanceof SaveError)) throw new Error(`expected a SaveError, got ${String(error)}`);
  return error;
}

/** The stored pieces of a slot's payloads, oldest first. */
const payloads = (texts: Map<string, string>, slot: string) =>
  [...texts.keys()].filter((key) => key.includes(`/${slot}/`));

describe("slots", () => {
  test("load tells empty, ok, migrated and newer apart and never writes", async () => {
    const memory = memoryStorage();
    await runSave(open(memory).save(V1, "old", { gold: 2.7 }, { label: "Cave" }));
    await runSave(open(memory).save(Newer, "new", { coins: 1, hp: 1 }));
    const stored = new Map(memory.texts);
    const store = open(memory);
    expect((await runSave(store.load(Run, "none"))).status).toBe("empty");
    expect(await runSave(store.load(V1, "old"))).toMatchObject({
      status: "ok",
      value: { gold: 2.7 },
    });
    expect(await runSave(store.load(Run, "old"))).toMatchObject({
      status: "migrated",
      value: { coins: 3 },
    });
    expect((await runSave(store.load(Run, "new"))).status).toBe("newer");
    expect(memory.texts).toEqual(stored);
  });

  test("an old game cannot overwrite a newer save, not even on purpose", async () => {
    const memory = memoryStorage();
    await runSave(open(memory).save(Newer, "a", { coins: 1, hp: 5 }));
    const old = open(memory);
    await runSave(old.load(Run, "a"));
    for (const overwrite of [false, true]) {
      expect((await failure(old.save(Run, "a", { coins: 9 }, { overwrite }))).code).toBe("NEWER");
    }
    expect((await failure(openDoc(old, Run, { initial: { coins: 0 }, slot: "a" }))).code).toBe(
      "NEWER",
    );
    expect((await failure(old.delete(Run, "a"))).code).toBe("NEWER");
    expect(await runSave(open(memory).load(Newer, "a"))).toMatchObject({
      value: { coins: 1, hp: 5 },
    });
    await runSave(old.delete(Run, "a", { overwrite: true }));
    expect((await runSave(old.load(Run, "a"))).status).toBe("empty");
  });

  test("the list comes from the directory alone", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    await runSave(store.save(Run, "a", { coins: 1 }, { label: "Cave" }));
    await runSave(store.save(Run, "ß/2", { coins: 2 }));
    await runSave(store.save(Progress, "main", {}));
    for (const key of memory.texts.keys()) if (key.includes("/s/")) memory.texts.delete(key);
    const list = await runSave(open(memory).list(Run));
    expect(list.map(({ slot, label, version }) => [slot, label, version])).toEqual([
      ["ß/2", "", 2],
      ["a", "Cave", 2],
    ]);
    expect(list[0]?.size).toBeGreaterThan(20);
  });

  test("play time, summary and picture are listed without loading, and come back with a restored version", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    const first = { label: "Cave", playTime: 61_000, summary: { level: 3 }, thumbnail: "data:1" };
    await runSave(store.save(Run, "a", { coins: 1 }, first));
    await runSave(store.save(Run, "a", { coins: 2 }, { ...first, thumbnail: "data:2" }));
    expect((await runSave(store.list(Run)))[0]).toMatchObject({ ...first, thumbnail: "data:2" });
    const [old] = await runSave(store.history(Run, "a"));
    expect(old).toMatchObject({ label: "Cave", playTime: 61_000, summary: { level: 3 } });
    await runSave(store.restore(Run, "a", old?.rev as number));
    expect((await runSave(store.list(Run)))[0]).toMatchObject(first);

    const doc = await runSave(
      openDoc(store, Progress, { describe: ({ wins }) => ({ summary: { wins } }) }),
    );
    doc.edit((d) => void (d.wins = 4));
    await runSave(doc.close());
    expect((await runSave(store.list(Progress)))[0]?.summary).toEqual({ wins: 4 });

    const large = store.save(Run, "a", { coins: 3 }, { thumbnail: "x".repeat(20_000) });
    expect((await failure(large)).code).toBe("INVALID");
    const endless = store.save(Run, "a", { coins: 3 }, { playTime: Number.NaN });
    expect((await failure(endless)).code).toBe("INVALID");
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 1 },
    });
  });

  test("invalid or oversized details are rejected before touching storage, and undefined detail fields are stripped", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    const before = memory.writes;

    const badDetails: readonly SaveDetails[] = [
      { thumbnail: "x".repeat(17_000) },
      { label: "x".repeat(17_000) },
      { summary: { big: "x".repeat(17_000) } },
      { playTime: Number.NaN },
      { playTime: -1 },
      { summary: { score: Number.NaN } },
      { summary: { score: Number.POSITIVE_INFINITY } },
    ];
    for (const bad of badDetails) {
      expect((await failure(store.save(Run, "a", { coins: 1 }, bad))).code).toBe("INVALID");
      expect(() => writeSave(Run, { coins: 1 }, { time: 1, ...bad })).toThrow(/INVALID/);
    }
    // Zero writes happened — profiles, directory, and slot chunks were untouched.
    expect(memory.writes).toBe(before);
    expect(memory.texts.size).toBe(0);

    // Multi-slot transaction validates all details before writing any earlier slot's chunks.
    await runSave(store.save(Run, "a", { coins: 1 }));
    const writesAfterFirst = memory.writes;
    const txFailed = store.write((tx) => {
      tx.save(Run, "a", { coins: 2 });
      tx.save(Progress, "main", { wins: 1 }, { summary: { x: "y".repeat(17_000) } });
    });
    expect((await failure(txFailed)).code).toBe("INVALID");
    expect(memory.writes).toBe(writesAfterFirst);

    // copy() validates details before writing chunks too.
    expect((await failure(store.copy(Run, "a", "b", { thumbnail: "z".repeat(17_000) }))).code).toBe(
      "INVALID",
    );
    expect(memory.writes).toBe(writesAfterFirst);

    // Explicit `{ label: undefined, playTime: undefined }` does not produce corrupt JSON or fail.
    await runSave(
      store.save(
        Run,
        "a",
        { coins: 5 },
        {
          label: undefined,
          playTime: undefined,
          summary: undefined,
          thumbnail: undefined,
        },
      ),
    );
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 5 },
      info: { label: "" },
    });
  });

  test("the size is in bytes", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    await runSave(store.save(Run, "a", { coins: 1 }, { label: "Höhle 蛋 🥚" }));
    const [key] = payloads(memory.texts, "a");
    const bytes = Buffer.byteLength(memory.texts.get(key as string) as string);
    expect((await runSave(store.list(Run)))[0]?.size).toBe(bytes);
  });

  test("copy, export and import", async () => {
    const store = open(memoryStorage());
    await runSave(store.save(V1, "a", { gold: 4 }, { label: "Höhle" }));
    await runSave(store.copy(Run, "a", "b", { label: "Copy" }));
    expect(await runSave(store.load(V1, "b"))).toMatchObject({
      value: { gold: 4 },
      info: { label: "Copy" },
    });

    const text = await runSave(store.export(Run, "a"));
    const other = open(memoryStorage());
    await runSave(other.import(Run, "c", `${text}\n`));
    expect(await runSave(other.load(Run, "c"))).toMatchObject({
      value: { coins: 4 },
      info: { label: "Höhle" },
    });
    expect((await failure(other.import(Run, "c", text.replace("4", "9")))).code).toBe("CORRUPT");
    expect((await failure(other.import(Progress, "c", text))).message).toMatch(/"run" save/);
  });
});

describe("crashes", () => {
  function stopAtSlot(memory: ReturnType<typeof memoryStorage>, slot: string) {
    const storage: SaveHost["storage"] = {
      ...memory.storage,
      set(key, value) {
        if (key.includes(`/${slot}/`)) memory.budget = 0;
        return memory.storage.set(key, value);
      },
    };
    return open({ storage }, "ann", { now: () => 1, onError: () => {} });
  }

  /** Kills `action` at its first, second, ... write until it gets through, and checks what is there each time. */
  async function killAtEveryWrite(
    prepare: (host: SaveHost) => Promise<unknown>,
    action: (host: SaveHost) => Promise<unknown>,
    check: (host: SaveHost) => Promise<void>,
    failedSet: "torn" | "atomic" = "torn",
  ): Promise<number> {
    for (let budget = 0; ; budget++) {
      const memory = memoryStorage(failedSet);
      await prepare(memory);
      memory.budget = budget;
      const finished = await action(memory).then(
        () => true,
        () => false,
      );
      memory.budget = Infinity;
      await check(memory);
      if (finished) return budget;
    }
  }

  test("a first save is there or not, and the next one works", async () => {
    const seen = new Set<string>();
    const kills = await killAtEveryWrite(
      async () => {},
      (host) => runSave(open(host, "ann", { onError: () => {} }).save(Run, "a", { coins: 1 })),
      async (host) => {
        const store = open(host);
        const { status } = await runSave(store.load(Run, "a"));
        seen.add(status);
        await runSave(store.save(Run, "a", { coins: 2 }));
        expect(await runSave(store.load(Run, "a"))).toMatchObject({
          status: "ok",
          value: { coins: 2 },
        });
      },
    );
    expect(kills).toBeGreaterThan(4);
    expect([...seen].sort()).toEqual(["empty", "ok"]);
  });

  test("an interrupted slot index can be recovered before the next payload needs its space", async () => {
    const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
    const memory = memoryStorage();
    const writer = stopAtSlot(memory, "region-a");
    await runSave(writer.save(Page, "player", { text: "a".repeat(140) }));
    const batch = writer.write((tx) => {
      tx.save(Page, "region-a", { text: "a" });
      tx.save(Page, "region-b", { text: "b" });
    });
    await expect(runSave(batch)).rejects.toThrow("killed");
    await writer.dispose();

    const storage = createSandboxStorage({
      initial: Object.fromEntries(memory.texts),
      maxItemBytes: 360,
      maxTotalBytes: 1250,
    });
    const reader = open({ storage, lock: "none" });
    expect(await runSave(reader.load(Page, "player"))).toMatchObject({
      value: { text: "a".repeat(140) },
    });
    for (const text of ["b".repeat(140), "c".repeat(140)]) {
      await runSave(reader.save(Page, "player", { text }));
      expect(await runSave(reader.load(Page, "player"))).toMatchObject({ value: { text } });
    }
    expect((await runSave(reader.list(Page))).map(({ slot }) => slot)).toEqual(["player"]);
    await runSave(reader.deleteAll());
    await reader.dispose();
    expect([...storage.entries().keys()].filter((key) => key.includes("/ann/"))).toEqual([]);
  });

  test("a store without key listing retains occupied and inaccessible slots when reclaiming space", async () => {
    const memory = memoryStorage("atomic");
    const writer = stopAtSlot(memory, "Zone-1");
    await runSave(writer.save(Run, "zone-1", { coins: 42 }));
    const batch = writer.write((tx) => {
      for (const slot of ["partial", "blocked", "Zone-1", "unused-a", "unused-b", "unused-c"]) {
        tx.save(Run, slot, { coins: 0 });
      }
    });
    await expect(runSave(batch)).rejects.toThrow("killed");
    await writer.dispose();
    expect(payloads(memory.texts, "partial")).toHaveLength(1);
    expect(payloads(memory.texts, "blocked")).toHaveLength(1);

    memory.budget = Infinity;
    memory.maxKeyBytes = 570;
    const errors: unknown[] = [];
    let inaccessible = true;
    const reader = open(
      {
        lock: (_name, task) => task(),
        storage: {
          get: (key) =>
            inaccessible && key.includes("/blocked/")
              ? Effect.fail(new PlatformError({ detail: "ENAMETOOLONG" }))
              : memory.storage.get(key.toLowerCase()),
          set: (key, value) => memory.storage.set(key.toLowerCase(), value),
          remove: (key) => memory.storage.remove(key.toLowerCase()),
        },
      },
      "ann",
      { onError: (error) => errors.push(error) },
    );
    await runSave(reader.save(Run, "other", { coins: 1 }));
    expect(errors.map(String)).toEqual([expect.stringContaining("ENAMETOOLONG")]);
    expect(await runSave(reader.load(Run, "zone-1"))).toMatchObject({ value: { coins: 42 } });
    expect(payloads(memory.texts, "partial")).toHaveLength(1);
    inaccessible = false;
    await runSave(reader.deleteAll());
    expect([...memory.texts.keys()].filter((key) => key.includes("/ann/"))).toEqual([]);
    await reader.dispose();
  });

  test("a single remaining directory can shed empty names and the oldest history together", async () => {
    const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }));
    const memory = memoryStorage("atomic");
    const writer = stopAtSlot(memory, "region-0");
    for (const label of ["a", "b", "c", "d"]) {
      await runSave(writer.save(Page, "player", { text: label.repeat(800) }, { label }));
    }
    const batch = writer.write((tx) => {
      for (let i = 0; i < 8; i++) tx.save(Page, `region-${i}`, { text: "r" });
    });
    await expect(runSave(batch)).rejects.toThrow("killed");
    await writer.dispose();

    memory.texts.delete("save/p/ann/dir/0");
    memory.budget = Infinity;
    const used = [...memory.texts.values()].reduce((total, value) => total + value.length, 0);
    memory.capacity = used + 330;
    const reader = open(memory);
    await runSave(reader.load(Page, "player"));
    await runSave(reader.save(Page, "player", { text: "e" }));
    const history = await runSave(reader.history(Page, "player"));
    expect(history.map(({ label }) => label)).toEqual(["d", "c"]);
    await reader.dispose();
  });

  test("deleting a profile finds interrupted chunks and preserves unrelated keys", async () => {
    const Blob = defineSave("file/part", 1, Schema.Struct({ text: Schema.String }));
    const other = {
      "save/p/ann/s/custom": "preferences",
      "save/p/ann/s/run/a/0/notes": "notes",
      "save/p/ann/s/run/a/0/0/extra": "extra",
      "save/p/ann/s/%FF/a/0/0": "invalid escape",
      "save/p/ann/s/run/%41/0/0": "noncanonical name",
      "save/p/ann%2F2/s/run/a/0/0": "second profile",
    };
    const sandbox = createSandboxStorage({ initial: other });
    const storage: SaveHost["storage"] = {
      get: sandbox.get,
      set: sandbox.set,
      remove: sandbox.remove,
      listKeys: () => Effect.fail(new PlatformError({ detail: "inventory unavailable" })),
    };
    const writer = open({ storage }, "ann", { onError: () => {} });
    await runSave(writer.save(Run, "a", { coins: 1 }));
    sandbox.injectNextHalfWrite(1);
    await expect(runSave(writer.save(Blob, "区/2", { text: "x".repeat(310_000) }))).rejects.toThrow(
      "power loss",
    );
    sandbox.clearFaults();
    const saved = Object.fromEntries(sandbox.entries());
    await expect(runSave(writer.deleteAll())).rejects.toThrow("inventory unavailable");
    expect(Object.fromEntries(sandbox.entries())).toEqual(saved);
    await writer.dispose();

    expect(Object.keys(saved).filter((key) => key.includes("/file%2Fpart/"))).toHaveLength(2);
    const reopened = createSandboxStorage({ initial: saved });
    const reader = open({ storage: reopened });
    expect((await runSave(reader.load(Blob, "区/2"))).status).toBe("empty");
    await runSave(reader.deleteAll());
    const remaining = [...reopened.entries()].filter(([key]) => key.startsWith("save/p/"));
    expect(Object.fromEntries(remaining)).toEqual(other);
    await reader.dispose();
  });

  for (const last of [1, 10]) {
    test(`a shorter save survives export and rebuild after deletion stops at chunk ${last}`, async () => {
      const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }));
      const sandbox = createSandboxStorage();
      const storage: SaveHost["storage"] = {
        ...sandbox,
        // A host can return keys in lexical order, including chunk 10 before chunk 2.
        listKeys: () => Effect.sync(() => [...sandbox.entries().keys()].sort()),
        remove: (key) =>
          key.endsWith(`/main/0/${last}`)
            ? Effect.fail(new PlatformError({ reason: "io", detail: "deletion interrupted" }))
            : sandbox.remove(key),
      };
      const writer = open({ storage });
      await runSave(writer.save(Page, "main", { text: "x".repeat(last * 300_000 + 10_000) }));
      await expect(runSave(writer.deleteAll())).rejects.toThrow("deletion interrupted");
      await writer.dispose();

      const reader = open({ storage: sandbox });
      expect((await runSave(reader.load(Page, "main"))).status).toBe("empty");
      const value = { text: "small" };
      await runSave(reader.save(Page, "main", value));
      const exported = await runSave(reader.export(Page, "main"));
      const copy = open(memoryStorage());
      await runSave(copy.import(Page, "main", exported));
      expect(await runSave(copy.load(Page, "main"))).toMatchObject({ status: "ok", value });
      await copy.dispose();

      expect([...sandbox.entries().keys()].filter((key) => key.includes("/main/"))).toHaveLength(1);
      for (const mirror of [0, 1]) await runSave(sandbox.set(`save/p/ann/dir/${mirror}`, "{"));
      await runSave(reader.rebuild([{ kind: Page, slot: "main" }]));
      expect(await runSave(reader.load(Page, "main"))).toMatchObject({ status: "ok", value });
      await reader.dispose();
    });
  }

  for (const failedSet of ["torn", "atomic"] as const) {
    test(`multi-slot commit reopens as a complete transaction after ${failedSet} write failures`, async () => {
      const seen = new Set<string>();
      await killAtEveryWrite(
        (host) =>
          runSave(
            open(host).write((tx) => {
              tx.save(Run, "a", { coins: 1 }, { label: "1" });
              tx.save(Run, "b", { coins: 1 });
            }),
          ),
        async (host) => {
          const store = open(host, "ann", { onError: () => {} });
          await runSave(store.load(Run, "a"));
          await runSave(store.load(Run, "b"));
          await runSave(
            store.write((tx) => {
              tx.save(Run, "a", { coins: 2 }, { label: "2" });
              tx.delete(Run, "b");
            }),
          );
        },
        async (host) => {
          const store = open(host);
          const a = await runSave(store.load(Run, "a"));
          const b = await runSave(store.load(Run, "b"));
          if (a.status !== "ok") throw new Error(a.status);
          expect(a.info.label).toBe(String(a.value.coins));
          seen.add(`${a.value.coins} ${b.status === "ok" ? b.value.coins : b.status}`);
          const history = await runSave(store.history(Run, "a"));
          expect(history.map((h) => h.label)).toEqual(a.value.coins === 2 ? ["1"] : []);
        },
        failedSet,
      );
      expect([...seen].sort()).toEqual(["1 1", "2 empty"]);
    });
  }

  test("deleting a player can be interrupted anywhere and finished later, and leaves nothing", async () => {
    const other = async (host: SaveHost) =>
      (await runSave(open(host, "bob").load(Run, "a"))).status;
    await killAtEveryWrite(
      async (host) => {
        await runSave(open(host, "bob").save(Run, "a", { coins: 5 }));
        const store = open(host);
        for (const coins of [1, 2, 3]) await runSave(store.save(Run, "a", { coins }));
        // A save cut off in a slot that was never finished.
        const memory = host as ReturnType<typeof memoryStorage>;
        memory.budget = 2;
        await runSave(store.save(Run, "half", { coins: 1 })).catch(() => undefined);
        memory.budget = Infinity;
      },
      (host) => runSave(open(host).deleteAll()),
      async (host) => {
        expect(["ok", "empty"]).toContain((await runSave(open(host).load(Run, "a"))).status);
        await runSave(open(host).deleteAll());
        expect(await runSave(listProfiles(host))).toEqual(["bob"]);
        const { texts } = host as ReturnType<typeof memoryStorage>;
        expect([...texts.keys()].filter((key) => key.includes("/ann/"))).toEqual([]);
        expect(await other(host)).toBe("ok");
      },
    );
  });

  test("old payloads are cleaned up: many saves take no more room than a few", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (let coins = 0; coins < 40; coins++) await runSave(store.save(Run, "a", { coins }));
    // The current version and three earlier ones.
    expect(payloads(memory.texts, "a").length).toBe(4);
  });

  test("non-FULL write failure before directory commit cleans up orphan chunks", async () => {
    const memory = memoryStorage();
    let failNextChunk = false;
    let chunkWrites = 0;
    const storage: SaveHost["storage"] = {
      ...memory.storage,
      set: (key, value) =>
        Effect.gen(function* () {
          if (failNextChunk && key.includes("/s/")) {
            chunkWrites++;
            if (chunkWrites === 2) {
              return yield* Effect.fail(new PlatformError({ detail: "io boom", reason: "io" }));
            }
          }
          yield* memory.storage.set(key, value);
        }),
    };
    const Big = defineSave("bigOrphan", 1, Schema.Struct({ text: Schema.String }));
    const store = open({ storage });
    await runSave(store.save(Big, "a", { text: "ok" }));
    const keysBefore = new Set(memory.texts.keys());
    failNextChunk = true;
    await expect(runSave(store.save(Big, "a", { text: "x".repeat(450_000) }))).rejects.toThrow(
      /io boom/,
    );
    // Chunk 0 of the failed save was cleaned up so no orphan keys remain.
    expect([...memory.texts.keys()].filter((k) => !keysBefore.has(k))).toEqual([]);
  });

  test("a failed second chunk rolls back the first even when a damaged tail occupies the slot", async () => {
    const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
    const sandbox = createSandboxStorage({ maxTotalBytes: 400_000 });
    const tail = "save/p/ann/s/page/main/0/1";
    await runSave(sandbox.set(tail, "old tail"));
    const store = open({
      lock: "none",
      storage: {
        ...sandbox,
        set: (key, text) =>
          key === tail
            ? Effect.fail(new PlatformError({ reason: "io", detail: "second chunk failed" }))
            : sandbox.set(key, text),
      },
    });
    await expect(runSave(store.save(Page, "main", { text: "x".repeat(310_000) }))).rejects.toThrow(
      "second chunk failed",
    );
    const value = { text: "y".repeat(200_000) };
    await runSave(store.save(Page, "other", value));
    expect(await runSave(store.load(Page, "other"))).toMatchObject({ status: "ok", value });
    await store.dispose();
  });

  for (const stage of ["first write", "partial trim"]) {
    test(`cancelling a replacement during its ${stage} keeps the old tail discoverable`, async () => {
      const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
      const sandbox = createSandboxStorage();
      const { get, set, remove } = sandbox;
      const host = { storage: { get, set, remove }, lock: "none" } as const;
      const first = open(host);
      sandbox.injectNextHalfWrite(7);
      await expect(
        runSave(first.save(Page, "main", { text: "a".repeat(610_000) })),
      ).rejects.toThrow("power loss");
      await first.dispose();
      sandbox.clearFaults();

      const paused = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const wait = Effect.andThen(Deferred.succeed(paused, undefined), Deferred.await(release));
      const retry = open({
        lock: "none",
        storage: {
          get,
          set: (key, value) =>
            stage === "first write" && key.endsWith("/main/0/0")
              ? Effect.andThen(set(key, value), wait)
              : set(key, value),
          remove: (key) =>
            stage === "partial trim" && key.endsWith("/main/0/2")
              ? Effect.andThen(remove(key), wait)
              : remove(key),
        },
      });
      await runSave(
        Effect.gen(function* () {
          const text = stage === "first write" ? "b".repeat(310_000) : "short";
          const saving = yield* Effect.forkChild(retry.save(Page, "main", { text }));
          yield* Deferred.await(paused);
          saving.interruptUnsafe();
          yield* Deferred.succeed(release, undefined);
          const exit = yield* Fiber.await(saving);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }),
      );
      await retry.dispose();
      const reader = open(host);
      await runSave(reader.deleteAll());
      expect([...sandbox.entries().keys()].filter((key) => key.startsWith("save/p/ann/"))).toEqual(
        [],
      );
      await reader.dispose();
    });
  }

  for (const listed of [true, false]) {
    for (const locked of [true, false]) {
      test(`a failed retry releases interrupted chunks for other slots (listKeys: ${listed}, lock: ${locked})`, async () => {
        const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
        const sandbox = createSandboxStorage({ maxTotalBytes: 350_000 });
        const { get, set, remove, listKeys } = sandbox;
        const host: SaveHost = {
          storage: { get, set, remove, ...(listed && { listKeys }) },
          lock: locked ? (_name, task) => task() : "none",
        };
        const first = open(host);
        await runSave(first.save(Page, "independent", { text: "seed" }));
        // Cut power at directory publication, after indexing on opaque hosts and writing both chunks.
        sandbox.injectNextHalfWrite(listed ? 2 : 4);
        await expect(
          runSave(first.save(Page, "main", { text: "a".repeat(310_000) })),
        ).rejects.toThrow("power loss");
        await first.dispose();
        sandbox.clearFaults();

        const retry = open(host);
        expect((await runSave(retry.load(Page, "main"))).status).toBe("empty");
        for (let i = 0; i < 2; i++) {
          const failed = retry.save(Page, "main", { text: "b".repeat(380_000) });
          expect((await failure(failed)).code).toBe("FULL");
        }
        await retry.dispose();

        const reader = open(host);
        expect(await runSave(reader.load(Page, "independent"))).toMatchObject({
          value: { text: "seed" },
        });
        const value = { text: "c".repeat(345_000) };
        await runSave(reader.save(Page, "independent", value));
        expect(await runSave(reader.load(Page, "independent"))).toMatchObject({
          status: "ok",
          value,
        });
        await runSave(reader.deleteAll());
        expect(
          [...sandbox.entries().keys()].filter((key) => key.startsWith("save/p/ann/")),
        ).toEqual([]);
        await reader.dispose();
      });
    }
  }
});

describe("damage", () => {
  const Progression = defineSave("progression", 1, Schema.Struct({ classic: Schema.Int }), {
    history: 0,
  });
  const directoryKeys = ["save/p/device/dir/0", "save/p/device/dir/1"] as const;
  const progressionPayload = "save/p/device/s/progression/main/0/" + "0";

  test("reusing a slot with a missing first chunk preserves exports and recovery", async () => {
    const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
    const memory = memoryStorage();
    const store = open(memory, "device");
    await runSave(store.save(Page, "main", { text: "x".repeat(310_000) }));
    memory.texts.delete("save/p/device/s/page/main/0/0");
    expect((await runSave(store.load(Page, "main"))).status).toBe("unreadable");
    await runSave(store.delete(Page, "main", { overwrite: true }));
    const value = { text: "new" };
    await runSave(store.save(Page, "main", value));
    const exported = await runSave(store.export(Page, "main"));
    expect(readSave(Page, exported)).toMatchObject({ status: "ok", value });
    for (const key of directoryKeys) memory.texts.delete(key);
    await runSave(store.rebuild([{ kind: Page, slot: "main" }]));
    expect(await runSave(store.load(Page, "main"))).toMatchObject({ status: "ok", value });
    await store.dispose();
  });

  test("rebuild protects unreadable progression until an explicit reset", async () => {
    const memory = memoryStorage();
    const store = open(memory, "device");
    await runSave(store.save(Progression, "main", { classic: 1 }));
    await runSave(store.save(Progression, "other", { classic: 2 }));
    for (const key of [...directoryKeys, progressionPayload]) memory.texts.set(key, "{");
    const extraKey = "save/p/device/s/progression/main/3/0";
    memory.texts.set(extraKey, "");
    await runSave(
      store.rebuild(["main", "other", "absent"].map((slot) => ({ kind: Progression, slot }))),
    );

    const reopened = open(memory, "device");
    expect(await runSave(reopened.load(Progression, "main"))).toMatchObject({
      status: "unreadable",
      error: { code: "CORRUPT" },
    });
    expect(await runSave(reopened.load(Progression, "other"))).toMatchObject({
      status: "ok",
      value: { classic: 2 },
    });
    expect(await runSave(reopened.load(Progression, "absent"))).toEqual({ status: "empty" });
    const stored = new Map(memory.texts);
    const write = (overwrite: boolean) =>
      reopened.write((tx) => tx.save(Progression, "main", { classic: 0 }, { overwrite }));
    expect((await failure(reopened.save(Progression, "main", { classic: 0 }))).code).toBe(
      "DAMAGED",
    );
    expect((await failure(write(false))).code).toBe("DAMAGED");
    expect(memory.texts).toEqual(stored);

    await runSave(write(true));
    expect(await runSave(reopened.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 0 },
    });
    expect(memory.texts.get(progressionPayload)).toBe("{");
    await runSave(reopened.save(Progression, "main", { classic: 3 }));
    expect(memory.texts.get(extraKey)).toBe("");
  });

  test("rebuild protects future payloads alongside an intact older save", async () => {
    const memory = memoryStorage();
    const store = open(memory, "device");
    await runSave(store.save(Progression, "main", { classic: 1 }));
    const key = "save/p/device/s/progression/main/1/0";
    const future = seal(JSON.stringify({ save: "progression", version: 2, rev: 5 })).text;
    memory.texts.set(key, future);
    for (const directoryKey of directoryKeys) memory.texts.set(directoryKey, "{");
    await runSave(store.rebuild([{ kind: Progression, slot: "main" }]));

    const stored = new Map(memory.texts);
    expect((await failure(store.save(Progression, "main", { classic: 0 }))).code).toBe("NEWER");
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "newer",
      info: { version: 2 },
    });
    expect(
      (
        await failure(
          store.write((tx) => tx.save(Progression, "main", { classic: 0 }, { overwrite: true })),
        )
      ).code,
    ).toBe("NEWER");
    expect((await failure(store.delete(Progression, "main"))).code).toBe("NEWER");
    expect(memory.texts).toEqual(stored);
    expect(memory.texts.get(key)).toBe(future);
    await runSave(store.delete(Progression, "main", { overwrite: true }));
    expect(memory.texts.has(key)).toBe(false);
    expect(memory.texts.has(progressionPayload)).toBe(false);
    await runSave(store.save(Progression, "main", { classic: 0 }));
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 0 },
    });
  });

  function legacyProgression() {
    const memory = memoryStorage();
    const payloadKey = "save/p/device/s/progression/main/0/0";
    // HEAD output for the first progression save with a fixed clock.
    const payload = seal(
      JSON.stringify({
        version: 1,
        time: 1,
        label: "",
        data: { classic: 1 },
        removed: [],
        save: "progression",
        rev: 2,
      }),
    );
    const empty = { top: 0, history: [], damaged: [] };
    const current = {
      rev: 2,
      time: 1,
      label: "",
      version: 1,
      at: 0,
      chunks: 1,
      size: payload.text.length,
      hash: payload.hash,
    };
    memory.texts.set(payloadKey, payload.text);
    memory.texts.set(
      directoryKeys[0],
      seal(
        JSON.stringify({
          format: 1,
          generation: 2,
          content: { "progression/main": { ...empty, top: 1, current } },
        }),
      ).text,
    );
    memory.texts.set(
      directoryKeys[1],
      seal(JSON.stringify({ format: 1, generation: 1, content: { "progression/main": empty } }))
        .text,
    );
    return { memory, payloadKey, payload: payload.text };
  }

  test("an intact legacy directory opens at its latest generation and upgrades on save", async () => {
    const { memory } = legacyProgression();
    const store = open(memory, "device");
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 1 },
    });
    await runSave(store.save(Progression, "main", { classic: 2 }));
    expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
    memory.texts.set(directoryKeys[0], "{");
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 2 },
    });
  });

  test("a corrupt newest legacy directory preserves the original progression payload until salvage", async () => {
    const { memory, payloadKey, payload } = legacyProgression();
    memory.texts.set(directoryKeys[0], "{");
    const stored = new Map(memory.texts);
    const store = open(memory, "device");
    expect((await failure(store.load(Progression, "main"))).code).toBe("CORRUPT");
    expect((await failure(store.save(Progression, "main", { classic: 0 }))).code).toBe("CORRUPT");
    expect(memory.texts).toEqual(stored);

    await runSave(store.rebuild([{ kind: Progression, slot: "main" }]));
    expect(memory.texts.get(payloadKey)).toBe(payload);
    expect(await runSave(store.export(Progression, "main"))).toBe(payload);
    expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
    memory.texts.delete(directoryKeys[0]);
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 1 },
    });
  });

  test("a lone legacy directory is readable only when it could be the first write", async () => {
    for (const missing of directoryKeys) {
      const { memory } = legacyProgression();
      memory.texts.delete(missing);
      expect((await failure(open(memory, "device").load(Progression, "main"))).code).toBe(
        "CORRUPT",
      );
    }
    const memory = memoryStorage();
    memory.texts.set(
      directoryKeys[0],
      seal(JSON.stringify({ format: 1, generation: 0, content: {} })).text,
    );
    const store = open(memory, "device");
    expect(await runSave(store.load(Progression, "main"))).toEqual({ status: "empty" });
    await runSave(store.save(Progression, "main", { classic: 1 }));
    memory.texts.delete(directoryKeys[1]);
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 1 },
    });
  });

  test("a legacy rebuild directory cannot hide a committed save after its sibling disappears", async () => {
    const { memory, payloadKey, payload } = legacyProgression();
    // An interrupted legacy rebuild left generation 1 in /0. The next save committed to /1, now missing.
    const emptyDirectory = memory.texts.get(directoryKeys[1])!;
    memory.texts.set(directoryKeys[0], emptyDirectory);
    memory.texts.delete(directoryKeys[1]);
    const stored = new Map(memory.texts);
    const store = open(memory, "device");

    expect((await failure(store.load(Progression, "main"))).code).toBe("CORRUPT");
    expect((await failure(store.save(Progression, "main", { classic: 0 }))).code).toBe("CORRUPT");
    expect(memory.texts).toEqual(stored);

    await runSave(store.rebuild([{ kind: Progression, slot: "main" }]));
    expect(memory.texts.get(payloadKey)).toBe(payload);
    expect(await runSave(store.export(Progression, "main"))).toBe(payload);
    expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 1 },
    });
  });

  test("a committed rebuild invalidates a previously restored revision even when its mirror fails", async () => {
    const memory = memoryStorage();
    let failMirror = false;
    const store = open(
      {
        storage: {
          ...memory.storage,
          set: (key, value) =>
            failMirror && key === directoryKeys[0]
              ? Effect.fail(new PlatformError({ detail: "rebuild mirror failed", reason: "io" }))
              : memory.storage.set(key, value),
        },
      },
      "device",
    );
    for (const coins of [1, 2]) await runSave(store.save(Run, "main", { coins }));
    const [first] = await runSave(store.history(Run, "main"));
    await runSave(store.restore(Run, "main", first!.rev));
    expect(await runSave(store.load(Run, "main"))).toMatchObject({ value: { coins: 1 } });
    failMirror = true;
    await expect(runSave(store.rebuild([{ kind: Run, slot: "main" }]))).rejects.toThrow(
      "rebuild mirror failed",
    );
    failMirror = false;
    expect(await runSave(store.list(Run))).toHaveLength(1);
    await runSave(store.save(Run, "main", { coins: 3 }));
    expect(await runSave(store.load(Run, "main"))).toMatchObject({ value: { coins: 3 } });
  });

  for (const key of directoryKeys) {
    for (const fault of ["corrupt", "missing"] as const) {
      test(`a ${fault} ${key} preserves the latest save and the next save heals it`, async () => {
        const memory = memoryStorage();
        await runSave(open(memory, "device").save(Progression, "main", { classic: 1 }));
        expect(memory.texts.get(directoryKeys[0])).toBeDefined();
        expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
        if (fault === "corrupt") memory.texts.set(key, "{");
        else memory.texts.delete(key);
        const store = open(memory, "device");
        expect(await runSave(store.load(Progression, "main"))).toMatchObject({
          status: "ok",
          value: { classic: 1 },
        });
        await runSave(store.save(Progression, "main", { classic: 2 }));
        expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
        expect(await runSave(open(memory, "device").load(Progression, "main"))).toMatchObject({
          status: "ok",
          value: { classic: 2 },
        });
      });
    }
  }

  test("without a readable directory, even overwrite cannot change history-free save bytes before salvage", async () => {
    const memory = memoryStorage();
    const store = open(memory, "device");
    await runSave(store.save(Progression, "main", { classic: 1 }));
    const payload = await runSave(store.export(Progression, "main"));
    for (const key of directoryKeys) memory.texts.set(key, "{");
    const damagedStorage = new Map(memory.texts);

    for (const operation of [
      store.load(Progression, "main"),
      store.list(Progression),
      store.history(Progression, "main"),
      store.export(Progression, "main"),
      store.save(Progression, "main", { classic: 0 }),
      store.write((tx) => tx.save(Progression, "main", { classic: 0 }, { overwrite: true })),
      store.begin(Progression, "main", { classic: 0 }),
      store.delete(Progression, "main", { overwrite: true }),
      store.deleteAll(),
    ]) {
      expect((await failure<unknown, unknown>(operation)).code).toBe("CORRUPT");
      expect(memory.texts).toEqual(damagedStorage);
    }

    memory.texts.delete(directoryKeys[0]);
    expect((await failure(store.load(Progression, "main"))).code).toBe("CORRUPT");
    // The profile may have been removed from the registry since this store registered it.
    memory.texts.delete("save/profiles/0");
    memory.texts.delete("save/profiles/1");
    await runSave(store.rebuild([{ kind: Progression, slot: "main" }]));
    expect(await runSave(listProfiles(memory))).toEqual(["device"]);
    expect(memory.texts.get(directoryKeys[0])).toBe(memory.texts.get(directoryKeys[1]));
    expect(await runSave(store.export(Progression, "main"))).toBe(payload);
    expect(await runSave(store.load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 1 },
    });
    await runSave(store.save(Progression, "main", { classic: 2 }));
    expect(await runSave(open(memory, "device").load(Progression, "main"))).toMatchObject({
      status: "ok",
      value: { classic: 2 },
    });
  });

  test("an intact directory with a newer layout blocks use of its readable sibling", async () => {
    const memory = memoryStorage();
    const store = open(memory, "device");
    await runSave(store.save(Progression, "main", { classic: 1 }));
    memory.texts.set(
      directoryKeys[1],
      seal(JSON.stringify({ format: 2, generation: 0, content: {} })).text,
    );
    const stored = new Map(memory.texts);
    expect((await failure(store.load(Progression, "main"))).code).toBe("NEWER");
    expect(
      (await failure(store.save(Progression, "main", { classic: 0 }, { overwrite: true }))).code,
    ).toBe("NEWER");
    expect((await failure(store.rebuild([{ kind: Progression, slot: "main" }]))).code).toBe(
      "NEWER",
    );
    expect(memory.texts).toEqual(stored);
  });

  const damage = (texts: Map<string, string>, find: string, change: (text: string) => string) => {
    for (const [key, text] of texts) {
      if (key.includes("/s/") && text.includes(find)) texts.set(key, change(text));
    }
  };

  test("the last good version is proposed, nothing changes until it is accepted, and the original is kept", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (const coins of [1, 2])
      await runSave(store.save(Run, "a", { coins }, { label: `${coins}` }));
    damage(memory.texts, '"coins":2', (text) => text.slice(0, -9));
    const damaged = [...memory.texts.values()].find((text) => text.includes('"coins":2')) as string;
    const stored = new Map(memory.texts);

    const result = await runSave(store.load(Run, "a"));
    expect(result).toMatchObject({
      status: "repaired",
      value: { coins: 1 },
      info: { label: "1" },
      changes: [{ path: "", action: "older" }],
    });
    expect(memory.texts).toEqual(stored);
    expect((await failure(openDoc(store, Run, { slot: "a", initial: { coins: 0 } }))).code).toBe(
      "DAMAGED",
    );

    await runSave(store.acceptRepair(Run, "a"));
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 1 },
    });
    const history = await runSave(store.history(Run, "a"));
    expect(history.map((h) => [h.label, h.damaged])).toEqual([
      ["1", false],
      ["2", true],
    ]);
    const original = history.find((h) => h.damaged);
    expect(await runSave(store.export(Run, "a", original?.rev))).toBe(damaged);
    for (const coins of [3, 4, 5, 6, 7]) await runSave(store.save(Run, "a", { coins }));
    expect(await runSave(store.export(Run, "a", original?.rev))).toBe(damaged);
  });

  test("corrupted text lacking a codec colon falls back to history, and a corrupted history entry with a bogus codec is skipped", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (const coins of [1, 2, 3]) await runSave(store.save(Run, "a", { coins }));
    // Corrupt newest payload to text without ":" (previously misdiagnosed as CODEC).
    damage(memory.texts, '"coins":3', () => "corrupted");
    // Corrupt middle history entry to bogus "foo:bar" (previously aborted history fallback with CODEC).
    damage(memory.texts, '"coins":2', () => "foo:bar");
    const result = await runSave(store.load(Run, "a"));
    expect(result).toMatchObject({
      status: "repaired",
      value: { coins: 1 },
      changes: [{ path: "", action: "older" }],
    });
  });

  test("text that was changed but still fits is used with a note; a document repairs it if told to", async () => {
    const memory = memoryStorage();
    await runSave(open(memory).save(Progress, "main", { wins: 3, volume: 1 }));
    damage(memory.texts, '"volume":1', (text) => text.replace('"volume":1', '"volume":7'));
    const store = open(memory);
    expect(await runSave(store.load(Progress, "main"))).toMatchObject({
      status: "repaired",
      value: { wins: 3, volume: 1 },
      changes: [{ action: "kept" }, { path: "volume", action: "clamped", before: 7, after: 1 }],
    });
    const doc = await runSave(openDoc(store, Progress, { repair: true }));
    await runSave(doc.close());
    expect(await runSave(store.load(Progress, "main"))).toMatchObject({
      status: "ok",
      value: { wins: 3, volume: 1 },
    });
  });

  test("without any good version the save is unreadable, and one that failed to migrate is not replaced by an older one", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    await runSave(store.save(Run, "a", { coins: 1 }));
    damage(memory.texts, '"coins":1', () => "?");
    const result = await runSave(store.load(Run, "a"));
    expect(result.status === "unreadable" && [result.error.code, result.error.where]).toEqual([
      "CORRUPT",
      "ann/run/a",
    ]);

    await runSave(store.save(V1, "b", { gold: 1 }));
    await runSave(store.save(V1, "b", { gold: -5 }));
    const strict = V1.next(2, Schema.Struct({ coins: Schema.Int }), ({ gold }) => {
      if (gold < 0) throw new Error("negative");
      return { coins: gold };
    });
    const failed = await runSave(store.load(strict, "b"));
    expect(failed.status === "unreadable" && failed.error.code).toBe("MIGRATION");
  });

  test("rebuild recovers history from intact payloads when both directories are corrupt", async () => {
    const memory = memoryStorage();
    const store = open(memory, "device");
    for (const coins of [1, 2, 3]) await runSave(store.save(Run, "a", { coins }));
    for (const key of directoryKeys) memory.texts.set(key, "{");
    await runSave(store.rebuild([{ kind: Run, slot: "a" }]));
    expect((await runSave(store.history(Run, "a"))).map(({ rev }) => rev)).toHaveLength(2);
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 3 },
    });
  });
});

describe("history", () => {
  test("keeps the last versions, and going back can be undone", async () => {
    const store = open(memoryStorage());
    for (const coins of [1, 2, 3, 4, 5])
      await runSave(store.save(Run, "a", { coins }, { label: `${coins}` }));
    const labels = async () => (await runSave(store.history(Run, "a"))).map((h) => h.label);
    expect(await labels()).toEqual(["4", "3", "2"]);
    const [, three] = await runSave(store.history(Run, "a"));
    await runSave(store.restore(Run, "a", three?.rev as number));
    expect(await runSave(store.load(Run, "a"))).toMatchObject({ value: { coins: 3 } });
    expect(await labels()).toEqual(["5", "4", "2"]);
    const [five] = await runSave(store.history(Run, "a"));
    await runSave(store.restore(Run, "a", five?.rev as number));
    expect(await runSave(store.load(Run, "a"))).toMatchObject({ value: { coins: 5 } });
    expect(await labels()).toEqual(["3", "4", "2"]);
  });

  test("a version that is damaged is not restored over a good one", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (const coins of [1, 2]) await runSave(store.save(Run, "a", { coins }));
    const [one] = await runSave(store.history(Run, "a"));
    for (const [key, text] of memory.texts) {
      if (key.includes("/s/") && text.includes('"coins":1')) {
        memory.texts.set(key, text.replace('"coins":1', '"coins":7'));
      }
    }
    expect((await failure(store.restore(Run, "a", one?.rev as number))).code).toBe("DAMAGED");
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 2 },
    });
  });

  test("with a spacing frequent saves do not push out the older ones", async () => {
    const kind = defineSave("auto", 1, Schema.Struct({ n: Schema.Int }), {
      history: 2,
      historySpacing: 100,
    });
    let now = 0;
    const store = open(memoryStorage(), "ann", { now: () => now });
    for (; now <= 300; now += 10) await runSave(store.save(kind, "a", { n: now }));
    expect((await runSave(store.history(kind, "a"))).map((h) => h.time)).toEqual([200, 100]);
  });
});

describe("two writers", () => {
  const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
  const pause = (ready: Deferred.Deferred<void>, resume: Deferred.Deferred<void>) =>
    Effect.andThen(Deferred.succeed(ready, undefined), Deferred.await(resume));

  function unlockedStorage(listed: boolean) {
    const { get, set, remove, listKeys } = createSandboxStorage();
    return { get, set, remove, ...(listed && { listKeys }) };
  }

  test("a late native write rolls back only its extra chunk after a shorter save commits", async () => {
    const sandbox = createSandboxStorage();
    const writer = open({ storage: sandbox, lock: "none" });
    await runSave(writer.save(Page, "main", { text: "seed" }));
    const value = { text: "short" };
    const other = open({
      lock: "none",
      storage: {
        ...sandbox,
        set: (key, text) =>
          key.endsWith("/main/1/1")
            ? Effect.andThen(Effect.orDie(writer.save(Page, "main", value)), sandbox.set(key, text))
            : sandbox.set(key, text),
      },
    });
    await runSave(other.list(Page));
    const saving = other.save(Page, "main", { text: "x".repeat(310_000) });
    expect((await failure(saving)).code).toBe("CONFLICT");
    expect(readSave(Page, await runSave(writer.export(Page, "main")))).toMatchObject({
      status: "ok",
      value,
    });
    await other.dispose();
    await writer.dispose();
  });

  for (const listed of [true, false]) {
    for (const [size, cancelled, codec] of [
      [299_999, true, "plain"],
      [300_000, false, "plain"],
      [300_000, true, "same"],
      [512, false, "changed"],
    ] as const) {
      test(`a late append leaves a complete ${size}-character save exportable (listKeys: ${listed}, codec: ${codec})`, async () => {
        const sandbox = createSandboxStorage();
        const { get, set, remove, listKeys } = sandbox;
        const storage = { get, set, remove, ...(listed && { listKeys }) };
        const compression =
          codec !== "plain"
            ? {
                name: "pad",
                compress: (text: string) => text.padStart(size - "pad:".length),
                decompress: (text: string) => text.trimStart(),
              }
            : undefined;
        const make = (handle: SaveHost["storage"], sign?: StoreOptions["sign"]) =>
          open({ storage: handle, lock: "none" }, "ann", { compression, sign });
        const reader = make(storage);
        await runSave(reader.save(Page, "main", { text: "seed" }));
        const pending = Deferred.makeUnsafe<void>();
        const append = Deferred.makeUnsafe<void>();
        const validated = Deferred.makeUnsafe<void>();
        const publish = Deferred.makeUnsafe<void>();
        const late = open(
          {
            lock: "none",
            storage: {
              ...storage,
              set: (key, text) =>
                key.endsWith("/main/1/1")
                  ? Effect.andThen(pause(pending, append), set(key, text))
                  : set(key, text),
            },
          },
          "ann",
          { compression: codec === "same" ? compression : undefined },
        );
        // Pad the signature to exercise both split boundaries with ordinary JSON.
        const writer = make(
          {
            ...storage,
            set: (key, text) =>
              key.includes("/dir/")
                ? Effect.andThen(pause(validated, publish), set(key, text))
                : set(key, text),
          },
          compression ? undefined : (json) => "s".repeat(size - seal(json, "").text.length),
        );
        const importer = open(memoryStorage());
        const value = { text: "winner" };
        await runSave(
          Effect.gen(function* () {
            yield* late.list(Page);
            yield* writer.list(Page);
            const save = late.save(Page, "main", { text: "L".repeat(310_000) });
            const saving = yield* Effect.forkChild(Effect.result(save));
            yield* Deferred.await(pending);
            const publishing = yield* Effect.forkChild(writer.save(Page, "main", value));
            yield* Deferred.await(validated);
            if (cancelled) saving.interruptUnsafe();
            yield* Deferred.succeed(append, undefined);
            const exit = yield* Fiber.await(saving);
            yield* Deferred.succeed(publish, undefined);
            yield* Fiber.join(publishing);
            if (cancelled)
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            else expect(exit).toMatchObject({ value: { failure: { code: "CONFLICT" } } });
            expect(sandbox.entries().get("save/p/ann/s/page/main/1/0")).toHaveLength(size);
            expect(sandbox.entries().has("save/p/ann/s/page/main/1/1")).toBe(false);
            const exported = yield* reader.export(Page, "main");
            expect(readSave(Page, exported)).toMatchObject({ status: "ok", value });
            yield* importer.import(Page, "main", exported);
            expect(yield* importer.load(Page, "main")).toMatchObject({ status: "ok", value });
            yield* reader.rebuild([{ kind: Page, slot: "main" }]);
            expect(yield* reader.load(Page, "main")).toMatchObject({ status: "ok", value });
          }),
        );
        await late.dispose();
        await writer.dispose();
        await reader.dispose();
        await importer.dispose();
      });
    }

    for (const [outcome, shared] of [
      ["FULL", "old tail"],
      ["FULL", "old tail during cleanup"],
      ["cancelled", "old tail"],
      ["cancelled", "written tail"],
      ["cancelled", "head"],
    ] as const) {
      test(`rollback after ${outcome} preserves a staged save reusing the ${shared} (listKeys: ${listed})`, async () => {
        const sandbox = createSandboxStorage({ maxTotalBytes: 350_000 });
        const { get, set, remove, listKeys } = sandbox;
        const storage = { get, set, remove, ...(listed && { listKeys }) };
        const now = () => 1;
        const original = { text: "L".repeat(310_000) };
        const first = open({ storage, lock: "none" }, "ann", { now });
        await runSave(first.save(Page, "independent", { text: "seed" }));
        sandbox.injectNextHalfWrite(listed ? 2 : 4);
        await expect(runSave(first.save(Page, "main", original))).rejects.toThrow("power loss");
        await first.dispose();
        sandbox.clearFaults();
        const duringCleanup = shared === "old tail during cleanup";
        if (duringCleanup) await runSave(set("save/p/ann/s/page/main/0/2", "old"));

        // Padding lets two different saves share exactly one complete chunk.
        const padded = {
          name: "padded",
          compress: (text: string) =>
            shared === "head" ? text.padStart(310_000) : text.padEnd(310_000),
          decompress: (text: string) => text.trim(),
        };
        const originalTail = shared === "old tail" || duringCleanup;
        const make = (handle: SaveHost["storage"]) =>
          open({ storage: handle, lock: "none" }, "ann", {
            now,
            compression: originalTail ? undefined : padded,
          });
        const value = originalTail ? original : { text: "B" };
        const paused = Deferred.makeUnsafe<void>();
        const resume = Deferred.makeUnsafe<void>();
        const validated = Deferred.makeUnsafe<void>();
        const publish = Deferred.makeUnsafe<void>();
        const retry = make({
          ...storage,
          set: (key, text) =>
            !duringCleanup && key.endsWith(originalTail ? "/main/0/0" : "/main/0/1")
              ? Effect.andThen(set(key, text), pause(paused, resume))
              : set(key, text),
          remove: (key) =>
            duringCleanup && key.endsWith("/main/0/2")
              ? Effect.andThen(remove(key), pause(paused, resume))
              : remove(key),
        });
        const writer = make({
          ...storage,
          set: (key, text) =>
            key.includes("/dir/")
              ? Effect.andThen(pause(validated, publish), set(key, text))
              : set(key, text),
        });
        const reader = make(storage);
        await runSave(
          Effect.gen(function* () {
            const replacement = retry.save(Page, "main", {
              text: originalTail ? "A".repeat(380_000) : "A",
            });
            const saving = yield* Effect.forkChild(Effect.result(replacement));
            yield* Deferred.await(paused);
            const publishing = yield* Effect.forkChild(writer.save(Page, "main", value));
            yield* Deferred.await(validated);
            if (outcome === "cancelled") saving.interruptUnsafe();
            yield* Deferred.succeed(resume, undefined);
            const exit = yield* Fiber.await(saving);
            yield* Deferred.succeed(publish, undefined);
            yield* Fiber.join(publishing);
            if (outcome === "cancelled")
              expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
            else expect(exit).toMatchObject({ value: { failure: { code: "FULL" } } });
            expect(yield* reader.load(Page, "main")).toMatchObject({ status: "ok", value });
            expect(readSave(Page, yield* reader.export(Page, "main"))).toMatchObject({
              status: "ok",
              value,
            });
          }),
        );
        await retry.dispose();
        await writer.dispose();
        await reader.dispose();
      });
    }

    for (const phase of ["staged", "committed"]) {
      test(`an unlocked batch preserves a longer ${phase} save (listKeys: ${listed})`, async () => {
        const storage = unlockedStorage(listed);
        const shortWritten = Deferred.makeUnsafe<void>();
        const longWritten = Deferred.makeUnsafe<void>();
        const publish = Deferred.makeUnsafe<void>();
        const published = Deferred.makeUnsafe<void>();
        const batch = open({
          lock: "none",
          storage: {
            ...storage,
            set: (key, value) =>
              key.endsWith("/main/1/0")
                ? Effect.andThen(storage.set(key, value), pause(shortWritten, longWritten))
                : storage.set(key, value),
            // Publish during the tail scan or as the batch moves to its next slot.
            get: (key) =>
              phase === "committed" && (key.endsWith("/main/1/2") || key.endsWith("/other/1/0"))
                ? Effect.andThen(pause(publish, published), storage.get(key))
                : storage.get(key),
          },
        });
        const writer = open({
          lock: "none",
          storage: {
            ...storage,
            set: (key, value) =>
              key.endsWith("/main/1/1")
                ? Effect.andThen(storage.set(key, value), pause(longWritten, publish))
                : storage.set(key, value),
          },
        });
        const reader = open({ storage, lock: "none" });
        await runSave(
          Effect.gen(function* () {
            yield* reader.write((tx) => {
              tx.save(Page, "main", { text: "seed" });
              tx.save(Page, "other", { text: "seed" });
            });
            yield* batch.list(Page);
            yield* writer.list(Page);
            const write = batch.write((tx) => {
              tx.save(Page, "main", { text: "short" });
              tx.save(Page, "other", { text: "short" });
            });
            const saving = yield* Effect.forkChild(Effect.result(write));
            yield* Deferred.await(shortWritten);
            const value = { text: "L".repeat(310_000) };
            const publishing = yield* Effect.forkChild(writer.save(Page, "main", value));
            if (phase === "staged") {
              yield* Fiber.join(saving);
              yield* Deferred.succeed(publish, undefined);
            }
            yield* Fiber.join(publishing);
            if (phase === "committed") {
              expect(yield* reader.load(Page, "main")).toMatchObject({ status: "ok", value });
              yield* Deferred.succeed(published, undefined);
            }
            expect(yield* Fiber.join(saving)).toMatchObject({ failure: { code: "CONFLICT" } });
            expect(yield* reader.load(Page, "main")).toMatchObject({ status: "ok", value });
            expect(readSave(Page, yield* reader.export(Page, "main"))).toMatchObject({
              status: "ok",
              value,
            });
            expect(yield* reader.load(Page, "other")).toMatchObject({ value: { text: "seed" } });
          }),
        );
        await batch.dispose();
        await writer.dispose();
        await reader.dispose();
      });
    }
  }

  for (const step of ["tail scan", "failed batch", "obsolete payload", "delayed empty read"]) {
    test(`cleanup preserves a payload reused by another unlocked handle during ${step}`, async () => {
      const sandbox = createSandboxStorage();
      const writer = open({ storage: sandbox, lock: "none" });
      await runSave(writer.save(Page, "main", { text: "seed" }));
      if (step === "tail scan") await runSave(sandbox.set("save/p/ann/s/page/main/1/1", "tail"));
      const value = { text: "L".repeat(310_000) };
      const replace = Effect.orDie(writer.save(Page, "main", value, { overwrite: true }));
      let failed = false;
      const storage: SaveHost["storage"] = {
        ...sandbox,
        get: (key) => {
          if (step === "delayed empty read" && key.endsWith("/main/1/1"))
            return Effect.tap(sandbox.get(key), (current) =>
              current === null ? replace : Effect.void,
            );
          if (
            (step === "tail scan" && key.endsWith("/main/1/2")) ||
            (failed && key.endsWith("/main/1/0"))
          )
            return Effect.andThen(replace, sandbox.get(key));
          return sandbox.get(key);
        },
        set: (key, text) =>
          Effect.gen(function* () {
            if (step === "failed batch" && key.includes("/other/")) {
              failed = true;
              return yield* new PlatformError({ reason: "io", detail: "batch interrupted" });
            }
            yield* sandbox.set(key, text);
            // A second writer can reuse the previous payload as soon as both mirrors commit.
            if (step === "obsolete payload" && key.endsWith("/dir/0")) yield* replace;
          }),
      };
      const batch = open({ storage, lock: "none" });
      await runSave(batch.list(Page));
      const saving = batch.write((tx) => {
        tx.save(Page, "main", { text: "short" });
        tx.save(Page, "other", { text: "short" });
      });
      if (step === "obsolete payload") await runSave(saving);
      else if (step === "failed batch")
        await expect(runSave(saving)).rejects.toThrow("batch interrupted");
      else expect((await failure(saving)).code).toBe("CONFLICT");
      expect(await runSave(writer.load(Page, "main"))).toMatchObject({ status: "ok", value });
      expect(readSave(Page, await runSave(writer.export(Page, "main")))).toMatchObject({
        status: "ok",
        value,
      });
      await batch.dispose();
      await writer.dispose();
    });
  }

  for (const listed of [true, false]) {
    test(`profile cleanup stops if a new save appears after both mirrors are emptied (listKeys: ${listed})`, async () => {
      const storage = unlockedStorage(listed);
      const writer = open({ storage, lock: "none" });
      await runSave(writer.save(Run, "main", { coins: 1 }));
      const other = open({
        lock: "none",
        storage: {
          ...storage,
          set: (key, text) =>
            Effect.gen(function* () {
              yield* storage.set(key, text);
              if (key.endsWith("/dir/0")) {
                yield* Effect.orDie(writer.save(Run, "main", { coins: 2 }, { overwrite: true }));
              }
            }),
        },
      });
      expect((await failure(other.deleteAll())).code).toBe("CONFLICT");
      expect(await runSave(writer.load(Run, "main"))).toMatchObject({ value: { coins: 2 } });
      await other.dispose();
      await writer.dispose();
    });
  }

  test("deleting a profile conflicts with a commit made while listing its keys", async () => {
    const sandbox = createSandboxStorage();
    const writer = open({ storage: sandbox, lock: "none" });
    await runSave(writer.save(Run, "player", { coins: 42 }));
    const listed = Deferred.makeUnsafe<void>();
    const resume = Deferred.makeUnsafe<void>();
    const pause = Effect.andThen(Deferred.succeed(listed, undefined), Deferred.await(resume));
    const storage: SaveHost["storage"] = {
      ...sandbox,
      listKeys: () => Effect.tap(sandbox.listKeys!(), () => pause),
    };
    const other = open({ storage, lock: "none" });
    await runSave(
      Effect.gen(function* () {
        const deleting = yield* Effect.forkChild(Effect.result(other.deleteAll()));
        yield* Deferred.await(listed);
        yield* writer.save(Run, "player", { coins: 43 });
        const saved = sandbox.capture();
        yield* Deferred.succeed(resume, undefined);
        expect(yield* Fiber.join(deleting)).toMatchObject({ failure: { code: "CONFLICT" } });
        expect(sandbox.entries()).toEqual(saved.entries);
      }),
    );
    await other.dispose();
    await writer.dispose();
    const reader = open({ storage: sandbox });
    expect(await runSave(reader.load(Run, "player"))).toMatchObject({ value: { coins: 43 } });
    await runSave(reader.save(Run, "player", { coins: 44 }));
    await reader.dispose();
  });

  for (const competing of ["failed update", "committed first slot", "committed second slot"]) {
    test(`interleaving a ${competing} with an unlocked batch preserves the winner's payloads`, async () => {
      const memory = memoryStorage();
      const pause = Deferred.makeUnsafe<void>();
      const release = Deferred.makeUnsafe<void>();
      const storage: SaveHost["storage"] = {
        ...memory.storage,
        set: (key, value) =>
          key.includes("/first/")
            ? Effect.gen(function* () {
                yield* memory.storage.set(key, value);
                yield* Deferred.succeed(pause, undefined);
                yield* Deferred.await(release);
              })
            : memory.storage.set(key, value),
      };
      const writer = open({ storage, lock: "none" });
      await runSave(writer.save(Run, "player", { coins: 42 }));
      const other = open({ storage: memory.storage, lock: "none" });
      await runSave(
        Effect.gen(function* () {
          const batch = writer.write((tx) => {
            tx.save(Run, "first", { coins: 1 });
            tx.save(Run, "second", { coins: 2 });
          });
          const saving = yield* Effect.forkChild(Effect.result(batch));
          yield* Deferred.await(pause);
          expect(payloads(memory.texts, "first")).toHaveLength(1);
          if (competing === "failed update") {
            yield* other.load(Run, "player");
            memory.capacity = [...memory.texts.values()].reduce(
              (total, text) => total + text.length,
              0,
            );
            expect(yield* Effect.flip(other.save(Run, "player", { coins: 43 }))).toMatchObject({
              code: "FULL",
            });
            memory.capacity = Infinity;
          } else {
            const slot = competing === "committed first slot" ? "first" : "second";
            yield* other.save(Run, slot, { coins: 9 });
          }
          yield* Deferred.succeed(release, undefined);
          const result = yield* Fiber.join(saving);
          if (competing === "failed update") expect(result._tag).toBe("Success");
          else expect(result).toMatchObject({ failure: { code: "CONFLICT" } });
        }),
      );
      await writer.dispose();
      await other.dispose();
      const reader = open(memory);
      const values = await Promise.all(
        ["player", "first", "second"].map(async (slot) => {
          const result = await runSave(reader.load(Run, slot));
          return result.status === "ok" ? result.value.coins : result.status;
        }),
      );
      if (competing === "failed update") expect(values).toEqual([42, 1, 2]);
      else if (competing === "committed first slot") expect(values).toEqual([42, 9, "empty"]);
      else expect(values).toEqual([42, "empty", 9]);
      await reader.dispose();
    });
  }

  for (const step of [
    "cancel signature",
    "resume signature",
    "delete during signature",
    "register profile",
    "trim chunks",
    "append chunks",
  ]) {
    test(`an unlocked save preserves the second instance's commit (${step})`, async () => {
      const memory = memoryStorage();
      const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }));
      const pauseAfterFirstChunk = step.endsWith("chunks");
      const writer = open({ storage: memory.storage, lock: "none" });
      await runSave(writer.save(Run, "player", { coins: 42 }));
      if (step === "trim chunks") memory.texts.set("save/p/ann/s/page/new/0/0", "{");
      const paused = Deferred.makeUnsafe<void>();
      const resume = Deferred.makeUnsafe<void>();
      const wait = Effect.andThen(Deferred.succeed(paused, undefined), Deferred.await(resume));
      const storage: SaveHost["storage"] = {
        ...memory.storage,
        get: (key) =>
          step === "register profile" && key === "save/profiles/0"
            ? Effect.andThen(wait, memory.storage.get(key))
            : memory.storage.get(key),
        set: (key, value) =>
          pauseAfterFirstChunk && key.endsWith("/new/0/0")
            ? Effect.andThen(memory.storage.set(key, value), wait)
            : memory.storage.set(key, value),
      };
      const other = open(
        { storage, lock: "none" },
        "ann",
        step.endsWith("signature") ? { sign: () => Effect.as(wait, "signed") } : {},
      );
      await runSave(
        Effect.gen(function* () {
          const text = step === "append chunks" ? "a".repeat(310_000) : "short";
          const saving = yield* Effect.forkChild(Effect.result(other.save(Page, "new", { text })));
          yield* Deferred.await(paused);
          if (step === "delete during signature") yield* writer.deleteAll();
          else if (pauseAfterFirstChunk) {
            yield* writer.save(Page, "new", { text: "x".repeat(310_000) });
          } else yield* writer.save(Run, "player", { coins: 43 });
          const after = new Map(memory.texts);
          if (step === "cancel signature") yield* Fiber.interrupt(saving);
          else {
            yield* Deferred.succeed(resume, undefined);
            expect(yield* Fiber.join(saving)).toMatchObject({
              _tag: "Failure",
              failure: { code: "CONFLICT" },
            });
          }
          expect(memory.texts).toEqual(after);
        }),
      );
      await other.dispose();
      await writer.dispose();
      const reader = open(memory);
      if (pauseAfterFirstChunk) {
        expect(await runSave(reader.load(Page, "new"))).toMatchObject({
          value: { text: "x".repeat(310_000) },
        });
      } else {
        expect(await runSave(reader.load(Run, "player"))).toMatchObject(
          step === "delete during signature" ? { status: "empty" } : { value: { coins: 43 } },
        );
        expect((await runSave(reader.load(Page, "new"))).status).toBe("empty");
      }
      await reader.dispose();
    });
  }

  /** Two tabs: the same texts, but nothing else in common except what the host offers for locking. */
  function tabs(lock: boolean | "storage", lifecycle?: SaveHost["lifecycle"]) {
    const memory = memoryStorage();
    let queue: Promise<unknown> = Promise.resolve();
    const exclusive: SaveHost["lock"] = (_name, task) => {
      const result = queue.then(task);
      queue = result.catch(() => undefined);
      return result;
    };
    const tab = (): SaveHost => ({
      storage: { ...memory.storage, ...(lock === "storage" && { withLock: exclusive }) },
      ...(lock === true && { lock: exclusive }),
    });
    const errors: unknown[] = [];
    const first = open({ ...tab(), ...(lifecycle && { lifecycle }) }, "ann", {
      onError: (error) => errors.push(error),
    });
    return [first, open(tab()), errors] as const;
  }

  test("the later one gets a conflict, and can reload or overwrite", async () => {
    const [a, b] = tabs(false);
    await runSave(a.save(Progress, "main", { wins: 1 }));
    const [docA, docB] = [await runSave(openDoc(a, Progress)), await runSave(openDoc(b, Progress))];
    docA.edit((d) => void d.wins++);
    docB.edit((d) => void (d.wins = 50));
    await runSave(docA.close());
    expect((await failure(b.flush())).code).toBe("CONFLICT");
    expect(docB.dirty).toBe(true);
    await runSave(docB.reload());
    expect([docB.value.wins, docB.dirty]).toEqual([2, false]);

    const c = await runSave(openDoc(a, Progress));
    docB.edit((d) => void (d.wins = 3));
    await runSave(docB.close());
    c.edit((d) => void (d.wins = 9));
    await runSave(c.overwrite());
    expect(await runSave(a.load(Progress, "main"))).toMatchObject({ value: { wins: 9 } });
    expect((await runSave(a.history(Progress, "main"))).length).toBe(3);
  });

  test("ending a run that went on in another tab is refused, and gives no reward either", async () => {
    const [a, b] = tabs(false);
    await runSave(
      a.write((tx) => {
        tx.save(Run, "current", { coins: 1 });
        tx.save(Progress, "main", { wins: 0 });
      }),
    );
    await runSave(b.load(Run, "current"));
    await runSave(b.save(Run, "current", { coins: 2 }));
    const ended = a.write((tx) => {
      tx.save(Progress, "main", { wins: 1 });
      tx.delete(Run, "current");
    });
    expect((await failure(ended)).code).toBe("CONFLICT");
    expect(await runSave(b.load(Run, "current"))).toMatchObject({ value: { coins: 2 } });
    expect(await runSave(b.load(Progress, "main"))).toMatchObject({ value: { wins: 0 } });
  });

  test.each([true, "storage", "shared handle"] as const)(
    "simultaneous writes have one winner with mutual exclusion (%s)",
    async (lock) => {
      const shared = memoryStorage();
      const [a, b] = lock === "shared handle" ? [open(shared), open(shared)] : tabs(lock);
      await runSave(a.save(Run, "a", { coins: 0 }));
      await runSave(b.load(Run, "a"));
      const results = await Promise.allSettled([
        runSave(a.save(Run, "a", { coins: 1 })),
        runSave(b.save(Run, "a", { coins: 2 })),
      ]);
      expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
      expect(results[1]).toMatchObject({ reason: { code: "CONFLICT" } });
      expect(await runSave(b.load(Run, "a"))).toMatchObject({ status: "ok", value: { coins: 1 } });
    },
  );

  for (const hideFirst of [true, false]) {
    test(`a tab hidden ${hideFirst ? "just before" : "just after"} another one saves: exactly one of them wins`, async () => {
      let hide = () => {};
      const lifecycle = { onHide: (listener: () => void) => ((hide = listener), () => {}) };
      const [a, b, errors] = tabs(true, lifecycle);
      await runSave(a.save(Progress, "main", { wins: 0 }));
      const doc = await runSave(openDoc(a, Progress));
      await runSave(b.load(Progress, "main"));
      doc.edit((d) => void (d.wins = 1));
      if (hideFirst) hide();
      const saving = runSave(b.save(Progress, "main", { wins: 2 })).then(
        () => undefined,
        (error: unknown) => error,
      );
      if (!hideFirst) hide();
      const refused = await saving;
      // Waits for what hiding has started.
      await runSave(a.list(Progress));
      const losers = [refused, ...errors].filter((error) => error !== undefined);
      expect(losers.map((error) => (error as SaveError).code)).toEqual(["CONFLICT"]);
      expect(await runSave(b.load(Progress, "main"))).toMatchObject({
        status: "ok",
        value: { wins: hideFirst ? 1 : 2 },
      });
      expect(doc.dirty).toBe(!hideFirst);
      docInternal(doc).discard();
      await runSave(b.close());
    });
  }

  test("a slot this store has never seen is not overwritten by accident", async () => {
    const [a, b] = tabs(false);
    await runSave(a.save(Run, "a", { coins: 1 }));
    expect((await failure(b.save(Run, "a", { coins: 2 }))).code).toBe("CONFLICT");
    await runSave(b.save(Run, "a", { coins: 2 }, { overwrite: true }));
    expect(await runSave(b.load(Run, "a"))).toMatchObject({ value: { coins: 2 } });
  });

  test("a slot menu that is shown again knows what was stored in between", async () => {
    const [a, b] = tabs(false);
    await runSave(a.save(Run, "a", { coins: 1 }));
    await runSave(b.list(Run));
    await runSave(a.save(Run, "a", { coins: 2 }));
    expect((await failure(b.begin(Run, "a", { coins: 0 }))).code).toBe("CONFLICT");
    await runSave(b.list(Run));
    await runSave(b.begin(Run, "a", { coins: 0 }));
    expect(await runSave(a.load(Run, "a"))).toMatchObject({ value: { coins: 0 } });
    // What was loaded is another matter: the game may still go on with that.
    await runSave(a.save(Run, "a", { coins: 5 }));
    await runSave(b.list(Run));
    expect((await failure(b.save(Run, "a", { coins: 1 }))).code).toBe("CONFLICT");
  });

  test("saves started together by one game all arrive", async () => {
    const store = open(memoryStorage());
    await Promise.all(
      ["a", "b", "a", "c"].map((slot, coins) => runSave(store.save(Run, slot, { coins }))),
    );
    expect(await runSave(store.load(Run, "a"))).toMatchObject({ value: { coins: 2 } });
    expect((await runSave(store.list(Run))).length).toBe(3);
  });
});

test("ending a run while its document has changes is the end of it, and everything else is stored", async () => {
  const memory = memoryStorage();
  const Level = defineSave(
    "level",
    1,
    Schema.Struct({ hp: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))) }),
  );
  const store = open(memory);
  const [run, progress] = [
    await runSave(openDoc(store, Level)),
    await runSave(openDoc(store, Progress)),
  ];
  run.edit((d) => void (d.hp = 4));
  await runSave(store.flush());
  run.edit((d) => void (d.hp = 0));
  progress.edit((d) => void (d.wins = 10));
  await runSave(
    store.write((tx) => {
      tx.doc(progress);
      tx.delete(Level, "main");
    }),
  );
  expect([run.value.hp, run.dirty]).toEqual([5, false]);
  progress.edit((d) => void (d.wins = 99));
  await runSave(store.flush());
  const now = open(memory);
  expect(await runSave(now.load(Progress, "main"))).toMatchObject({ value: { wins: 99 } });
  expect((await runSave(now.load(Level, "main"))).status).toBe("empty");

  // The next run in the same document.
  run.edit((d) => void (d.hp = 3));
  await runSave(store.close());
  expect(await runSave(open(memory).load(Level, "main"))).toMatchObject({ value: { hp: 3 } });
});

test("a document in conflict with another tab does not keep the others from being stored", async () => {
  const memory = memoryStorage();
  const errors: unknown[] = [];
  const store = open(memory, "ann", { onError: (e) => errors.push(e) });
  const [run, progress] = [
    await runSave(openDoc(store, Run, { initial: { coins: 1 } })),
    await runSave(openDoc(store, Progress)),
  ];
  await runSave(open(memory).save(Run, "main", { coins: 7 }));
  run.edit((d) => void (d.coins = 2));
  progress.edit((d) => void (d.wins = 5));
  expect((await failure(store.flush())).code).toBe("CONFLICT");
  expect(await runSave(open(memory).load(Progress, "main"))).toMatchObject({ value: { wins: 5 } });
  await runSave(progress.close());
  await runSave(run.reload());
  expect(run.value.coins).toBe(7);
  await runSave(store.close());
});

describe("room", () => {
  const Big = defineSave("big", 1, Schema.Struct({ text: Schema.String }));
  const text = "ab🥚".repeat(200_000);

  for (const [initial, slots, capacity] of [
    ["first save", 5, 1200],
    ["one mirror", 4, 1613],
    ["both mirrors", 1, 900],
  ] as const) {
    test(`a failed batch leaves space for a smaller save on an opaque host (${initial})`, async () => {
      const Page = defineSave("page", 1, Schema.Struct({ text: Schema.String }), { history: 0 });
      const memory = memoryStorage("atomic");
      const host = { storage: memory.storage, lock: "none" } as const;
      const writer = open(host, "solo", { now: () => 1 });
      const width = initial === "one mirror" ? 140 : 1;
      if (initial !== "first save")
        await runSave(writer.save(Page, "player", { text: "a".repeat(width) }));
      if (initial === "one mirror") memory.texts.delete("save/p/solo/dir/0");
      memory.capacity = capacity;
      const batch = writer.write((tx) => {
        for (let i = 0; i < slots; i++) tx.save(Page, `region-${i}`, { text: "r" });
      });
      expect((await failure(batch)).code).toBe("FULL");
      await writer.dispose();

      const reader = open(host, "solo", { now: () => 1 });
      await runSave(reader.load(Page, "player"));
      const value = { text: "b".repeat(width) };
      await runSave(reader.save(Page, "player", value));
      expect(await runSave(reader.load(Page, "player"))).toMatchObject({ value });
      await reader.dispose();
    });
  }

  test("a host that exposes its per-key limit only on write still accepts updates after a rejected batch", async () => {
    const memory = memoryStorage();
    memory.maxKeyBytes = 1024;
    const writer = open(memory);
    await runSave(writer.save(Run, "player", { coins: 42 }));
    for (const prefix of ["a", "b"]) {
      const batch = writer.write((tx) => {
        for (let i = 0; i < 14; i++) tx.save(Run, String(i).padStart(10, prefix), { coins: i });
      });
      expect((await failure(batch)).code).toBe("TOO_LARGE");
    }
    await writer.dispose();
    const reader = open(memory);
    await runSave(reader.load(Run, "player"));
    await runSave(reader.save(Run, "player", { coins: 43 }));
    expect(await runSave(reader.load(Run, "player"))).toMatchObject({ value: { coins: 43 } });
    await reader.dispose();
  });

  test("long saves are split into keys every host accepts, never inside a character", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    // Every way the pattern can lie across the cut.
    for (const shift of ["", "x", "xx", "xxx"]) {
      await runSave(store.save(Big, "a", { text: shift + text }));
      expect(await runSave(store.load(Big, "a"))).toMatchObject({
        status: "ok",
        value: { text: shift + text },
      });
    }
    const pieces = payloads(memory.texts, "a").map((key) => memory.texts.get(key) as string);
    expect(pieces.length).toBeGreaterThan(8);
    for (const piece of pieces) {
      expect(Buffer.byteLength(piece)).toBeLessThan(1_000_000);
      expect(piece).not.toMatch(/\p{Surrogate}/u);
    }
  });

  test("compression makes them smaller, and exports stay readable", async () => {
    const memory = memoryStorage();
    const store = open(memory, "ann", { compression: lzw });
    await runSave(store.save(Big, "a", { text }));
    expect((await runSave(store.list(Big)))[0]?.size).toBeLessThan(text.length / 20);
    expect(await runSave(store.load(Big, "a"))).toMatchObject({ status: "ok", value: { text } });
    const plain = open(memory);
    const unread = await runSave(plain.load(Big, "a"));
    expect(unread.status === "unreadable" && unread.error.message).toMatch(/compression "lzw"/);
    await runSave(plain.import(Big, "b", await runSave(store.export(Big, "a"))));
    expect((await runSave(plain.load(Big, "b"))).status).toBe("ok");
  });

  test("a full device costs the oldest history first; then the save fails and everything stays", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    const save = (slot: string, size: number) => store.save(Big, slot, { text: "x".repeat(size) });
    for (const slot of ["a", "a", "a", "b", "b"]) await runSave(save(slot, 1000));
    const used = [...memory.texts.values()].reduce((sum, t) => sum + t.length, 0);
    memory.capacity = used + 500;
    await runSave(save("b", 1001));
    expect((await runSave(store.history(Big, "a"))).length).toBe(1);
    expect((await runSave(store.history(Big, "b"))).length).toBe(2);

    expect((await failure(save("a", 50_000))).code).toBe("FULL");
    for (const [slot, size] of [
      ["a", 1000],
      ["b", 1001],
    ] as const) {
      const result = await runSave(store.load(Big, slot));
      expect(result.status === "ok" && result.value.text.length).toBe(size);
    }
    await runSave(save("b", 1002));

    // One of two pieces fits; it must not go on taking up the room.
    const size = () => [...memory.texts.values()].reduce((sum, t) => sum + t.length, 0);
    memory.capacity = size() + 400_000;
    expect((await failure(save("a", 500_000))).code).toBe("FULL");
    expect(size()).toBeLessThan(memory.capacity - 390_000);
  });

  test("single-key limit (WeChat 1MB) fails with TOO_LARGE and never deletes old history", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (const coins of [1, 2, 3, 4]) await runSave(store.save(Run, "a", { coins }));
    const historyBefore = await runSave(store.history(Run, "a"));
    expect(historyBefore.length).toBe(3);

    // 1) Structured PlatformError({ reason: "item-too-large" }) via maxKeyBytes.
    memory.maxKeyBytes = 2000;
    expect((await failure(store.save(Big, "big", { text: "x".repeat(3000) }))).code).toBe(
      "TOO_LARGE",
    );
    expect(await runSave(store.history(Run, "a"))).toEqual(historyBefore);
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      status: "ok",
      value: { coins: 4 },
    });

    // 2) Raw WeChat error string without structured reason still fails TOO_LARGE without dropOldest.
    memory.maxKeyBytes = Infinity;
    const rawHost: SaveHost = {
      storage: {
        ...memory.storage,
        set: (key, value) =>
          key.includes("/big/")
            ? Effect.fail(
                new PlatformError({ detail: "setStorage:fail exceed storage item max length" }),
              )
            : memory.storage.set(key, value),
      },
    };
    const rawStore = open(rawHost);
    expect((await failure(rawStore.save(Big, "big", { text: "x".repeat(100) }))).code).toBe(
      "TOO_LARGE",
    );
    expect(await runSave(rawStore.history(Run, "a"))).toEqual(historyBefore);
  });
});

test("quota failures preserve all readable saves and a committed first directory copy", async () => {
  const Text = defineSave("text", 1, Schema.Struct({ text: Schema.String }));
  let committedOnQuota = false;
  for (let capacity = 300; capacity < 6000; capacity += 97) {
    const memory = memoryStorage();
    memory.capacity = capacity;
    const store = open(memory);
    const last = new Map<string, string>();
    for (let i = 0; i < 14; i++) {
      const slot = `s${i % 3}`;
      const text = `${i}`.padEnd((i * 97) % 400, "x");
      const picture = i % 4 === 0 ? { thumbnail: "y".repeat((i * 53) % 300) } : {};
      const error = await runSave(store.save(Text, slot, { text }, picture)).then(
        () => undefined,
        (e: unknown) => e,
      );
      if (error instanceof PlatformError) {
        expect(error).toMatchObject({ reason: "io", cause: { reason: "quota" } });
        expect(error.message).toContain("could not mirror it");
        // Quota can interrupt profile registration or slot indexing before the payload is committed.
        const loaded = await runSave(open(memory).load(Text, slot));
        const stored = loaded.status === "ok" ? loaded.value.text : undefined;
        expect([last.get(slot), text]).toContain(stored);
        if (stored === text) {
          committedOnQuota = true;
          last.set(slot, text);
        }
      } else if (error) expect(error).toMatchObject({ code: "FULL" });
      else last.set(slot, text);
      for (const [name, saved] of last) {
        expect(await runSave(open(memory).load(Text, name))).toMatchObject({
          value: { text: saved },
        });
      }
    }
  }
  expect(committedOnQuota).toBe(true);
});

describe("profiles", () => {
  test("retrying the same profile heals its failed registry mirror", async () => {
    const memory = memoryStorage();
    let failMirror = true;
    const host: SaveHost = {
      storage: {
        ...memory.storage,
        set: (key, value) =>
          failMirror && key === "save/profiles/1"
            ? Effect.fail(new PlatformError({ detail: "quota", reason: "quota" }))
            : memory.storage.set(key, value),
      },
    };
    const store = open(host);
    await expect(runSave(store.save(Progress, "main", { wins: 1 }))).rejects.toThrow("quota");
    expect(await runSave(listProfiles(host))).toEqual(["ann"]);
    failMirror = false;
    await runSave(store.save(Progress, "main", { wins: 1 }));
    expect(memory.texts.get("save/profiles/1")).toBe(memory.texts.get("save/profiles/0"));
  });

  test("killed twice while saving for the first time, a player can still save, and so can a new one", async () => {
    for (let first = 0; first < 8; first++) {
      for (let second = 0; second < 8; second++) {
        const memory = memoryStorage();
        const errors: unknown[] = [];
        const start = (profile: string) =>
          open(memory, profile, { onError: (e) => errors.push(e) });
        for (const budget of [first, second]) {
          memory.budget = budget;
          await runSave(start("ann").save(Progress, "main", { wins: 1 })).catch(() => {});
        }
        memory.budget = Infinity;
        await runSave(start("ann").save(Progress, "main", { wins: 3 }, { overwrite: true }));
        await runSave(start("bob").save(Progress, "main", { wins: 4 }));
        expect((await runSave(listProfiles(memory))).toSorted()).toEqual(["ann", "bob"]);
      }
    }
  });

  test("switching players stores the old one's changes with the old one", async () => {
    const memory = memoryStorage();
    let hide = () => {};
    const host: SaveHost = {
      storage: memory.storage,
      lifecycle: {
        onHide: (listener) => {
          hide = listener;
          return () => {};
        },
      },
    };
    const ann = open(host, "ann");
    const annDoc = await runSave(openDoc(ann, Progress));
    annDoc.edit((d) => void (d.wins = 1));
    const hideAnn = hide;
    const closing = runSave(ann.close());
    const bob = open(host, "bob");
    const bobDoc = await runSave(openDoc(bob, Progress));
    bobDoc.edit((d) => void (d.wins = 2));
    await closing;
    // Late events of the first store do nothing any more.
    expect(() => annDoc.edit((d) => void (d.wins = 99))).toThrow(/CLOSED/);
    expect(hideAnn).not.toBe(hide);
    await runSave(bob.close());
    expect(await runSave(open(host, "ann").load(Progress, "main"))).toMatchObject({
      value: { wins: 1 },
    });
    expect(await runSave(open(host, "bob").load(Progress, "main"))).toMatchObject({
      value: { wins: 2 },
    });
    expect(await runSave(listProfiles(host))).toEqual(["ann", "bob"]);
  });

  test("a document of one player cannot be stored with another one", async () => {
    const memory = memoryStorage();
    const [ann, bob] = [open(memory, "ann"), open(memory, "bob")];
    const doc = await runSave(openDoc(ann, Progress));
    doc.edit((d) => void (d.wins = 7));
    const mixed = bob.write((tx) => {
      tx.save(Run, "a", { coins: 1 });
      tx.doc(doc);
    });
    await expect(runSave(mixed)).rejects.toThrow(/not open in the store of "bob"/);
    expect((await runSave(bob.load(Run, "a"))).status).toBe("empty");
    expect((await runSave(bob.load(Progress, "main"))).status).toBe("empty");
    expect(doc.dirty).toBe(true);
    await runSave(ann.close());
    expect(await runSave(open(memory, "ann").load(Progress, "main"))).toMatchObject({
      value: { wins: 7 },
    });
  });

  test("a change waiting behind deleteAll is not stored any more", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    await runSave(store.save(Run, "a", { coins: 1 }));
    const deleting = runSave(store.deleteAll());
    const late = failure(store.save(Run, "a", { coins: 2 }));
    await deleting;
    expect((await late).code).toBe("CLOSED");
    expect([...memory.texts.keys()].filter((key) => key.includes("/ann/"))).toEqual([]);
  });

  test("deleteAll keeps store open and open documents intact on transient storage failure so retry succeeds", async () => {
    const memory = memoryStorage();
    let failNextRemove = false;
    const storage = {
      ...memory.storage,
      remove(key: string) {
        if (failNextRemove) {
          failNextRemove = false;
          return Effect.fail(new PlatformError({ detail: "transient io error", reason: "io" }));
        }
        return memory.storage.remove(key);
      },
    };
    const store = open({ storage });
    const doc = await runSave(openDoc(store, Progress));
    doc.edit((d) => {
      d.wins = 3;
    });
    await runSave(store.flush());

    failNextRemove = true;
    const failedExit = await Effect.runPromise(Effect.exit(store.deleteAll()));
    expect(Exit.isFailure(failedExit)).toBe(true);

    // Store is NOT closed and open document is NOT discarded; caller can retry deleteAll().
    expect(doc.value.wins).toBe(3);
    await runSave(store.deleteAll());
    expect((await failure(store.load(Progress, "main"))).code).toBe("CLOSED");
    expect([...memory.texts.keys()].filter((key) => key.includes("/ann/"))).toEqual([]);
  });

  test("acceptRepair does not poison seen revision on CONFLICT, while non-conflict no-op still records seen", async () => {
    const memory = memoryStorage();
    const tabA = open(memory);
    const tabB = open(memory);

    // Tab B writes two revisions and damages the newest payload so the slot resolves as "repaired" (falling back to wins: 1).
    for (const wins of [1, 2]) {
      await runSave(tabB.save(Progress, "main", { wins, volume: 0.5 }));
    }
    for (const [key, text] of memory.texts) {
      if (text.includes('"wins":2')) memory.texts.set(key, text.slice(0, -9));
    }

    // Tab A has never loaded the slot (expect rev 0), so acceptRepair must fail with CONFLICT.
    expect((await failure(tabA.acceptRepair(Progress, "main"))).code).toBe("CONFLICT");
    // seen MUST NOT have been updated to the unseen revision: retrying save or acceptRepair still conflicts!
    expect((await failure(tabA.save(Progress, "main", { wins: 99, volume: 0.5 }))).code).toBe(
      "CONFLICT",
    );
    expect((await failure(tabA.acceptRepair(Progress, "main"))).code).toBe("CONFLICT");

    // Once Tab A explicitly loads the repaired slot, acceptRepair succeeds.
    expect((await runSave(tabA.load(Progress, "main"))).status).toBe("repaired");
    const repaired = await runSave(tabA.acceptRepair(Progress, "main"));
    expect(repaired.status).toBe("repaired");

    // Non-conflict no-op acceptRepair on an "ok" slot from a fresh store still records seen.
    const tabC = open(memory);
    const okResult = await runSave(tabC.acceptRepair(Progress, "main"));
    expect(okResult.status).toBe("ok");
    await runSave(tabC.save(Progress, "main", { wins: 6, volume: 0.5 }));
    expect(await runSave(open(memory).load(Progress, "main"))).toMatchObject({
      status: "ok",
      value: { wins: 6 },
    });
  });
});

describe("documents", () => {
  test("changes are heard at once and stored together after a while, when hidden, and on close", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memory = memoryStorage();
          let hide = () => {};
          const lifecycle = { onHide: (listener: () => void) => ((hide = listener), () => {}) };
          const store = yield* openSaves({ storage: memory.storage, lifecycle }, "ann", {
            onError: failOnError,
          });
          const doc = yield* openDoc(store, Progress);
          const reader = yield* openSaves(memory, "ann", { onError: failOnError });
          const stored = () =>
            reader
              .load(Progress, "main")
              .pipe(
                Effect.map((result) =>
                  result.status === "ok" ? result.value.wins : result.status,
                ),
              );
          const heard: number[] = [];
          doc.subscribe((v) => heard.push(v.wins));
          for (let i = 0; i < 5; i++) doc.edit((d) => void d.wins++);
          expect(heard).toEqual([1, 2, 3, 4, 5]);
          yield* TestClock.adjust("900 millis");
          doc.edit((d) => void d.wins++);
          expect(yield* stored()).toBe("empty");
          yield* TestClock.adjust("100 millis");
          expect(yield* stored()).toBe(6);
          expect((yield* store.history(Progress, "main")).length).toBe(0);
          doc.edit((d) => void d.wins++);
          hide();
          yield* Effect.yieldNow;
          expect(yield* stored()).toBe(7);
          doc.edit((d) => void d.wins++);
          yield* store.close();
          expect(yield* stored()).toBe(8);
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("a change made while the document closes is stored as well", async () => {
    const memory = memoryStorage();
    let writing = () => {};
    const started = new Promise<void>((resolve) => (writing = resolve));
    let proceed = () => {};
    const gate = new Promise<void>((resolve) => (proceed = resolve));
    const storage: SaveHost["storage"] = {
      ...memory.storage,
      set: (key, value) =>
        Effect.gen(function* () {
          writing();
          yield* Effect.promise(() => gate);
          yield* memory.storage.set(key, value);
        }),
    };
    const doc = await runSave(openDoc(open({ storage }), Progress));
    doc.edit((d) => void (d.wins = 1));
    const closing = runSave(doc.close());
    await started;
    doc.edit((d) => void (d.wins = 2));
    proceed();
    await closing;
    expect(await runSave(open(memory).load(Progress, "main"))).toMatchObject({
      value: { wins: 2 },
    });
  });

  test("a rejected change leaves everything as it was", async () => {
    const doc = await runSave(openDoc(open(memoryStorage()), Progress));
    expect(() => doc.edit((d) => void (d.volume = 2))).toThrow(/ann\/progress\/main: volume/);
    expect(() => doc.edit((d) => void (d.wins = Number.NaN))).toThrow(/wins/);
    expect(() => {
      (doc.value as { wins: number }).wins = 3;
    }).toThrow();
    expect([doc.value.volume, doc.value.wins, doc.dirty]).toEqual([0.8, 0, false]);
  });

  test("a failed write reaches the caller, and the change is stored by the next one", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memory = memoryStorage();
          const errors: unknown[] = [];
          const store = yield* openSaves(memory, "ann", {
            onError: (e) => errors.push(e),
            autosaveDelay: 10,
          });
          const doc = yield* openDoc(store, Progress);
          memory.budget = -1;
          doc.edit((d) => void (d.wins = 1));
          yield* TestClock.adjust("10 millis");
          expect(String(errors[0])).toMatch(/killed/);
          const firstClose = yield* Effect.exit(store.close());
          expect(firstClose._tag).toBe("Failure");
          memory.budget = Infinity;
          yield* store.close();
          const reader = yield* openSaves(memory, "ann", { onError: failOnError });
          expect(yield* reader.load(Progress, "main")).toMatchObject({ value: { wins: 1 } });
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );
  });

  test("resetAll goes back to the defaults of the game as it is after an update", async () => {
    const memory = memoryStorage();
    const doc = await runSave(openDoc(open(memory), Progress));
    doc.edit((d) => Object.assign(d, { volume: 0.1, wins: 4 }));
    doc.resetAll();
    await runSave(doc.close());
    const updated = defineSave(
      "progress",
      1,
      Schema.Struct({
        wins: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))),
        volume: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0.6))),
      }),
    );
    expect(await runSave(open(memory).load(updated, "main"))).toMatchObject({
      value: { wins: 0, volume: 0.6 },
    });
  });

  test("closing a store Scope flushes pending edits within autosaveDelay and reports write failures to onError", async () => {
    const memory = memoryStorage();
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openSaves(memory, "ann", {
            onError: failOnError,
            autosaveDelay: 60_000,
          });
          const doc = yield* openDoc(store, Progress);
          doc.edit((d) => void (d.wins = 42));
          // Scope ends without calling store.close() or doc.close().
        }),
      ),
    );
    expect(await runSave(open(memory).load(Progress, "main"))).toMatchObject({
      status: "ok",
      value: { wins: 42 },
    });

    // If flushing during Scope exit fails, onError receives the error instead of silently losing it.
    const errors: unknown[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* openSaves(memory, "ann", {
            onError: (error) => errors.push(error),
            autosaveDelay: 60_000,
          });
          const doc = yield* openDoc(store, Progress);
          doc.edit((d) => void (d.wins = 99));
          memory.budget = -1;
        }),
      ),
    );
    memory.budget = Infinity;
    expect(errors.length).toBe(1);
    expect(String(errors[0])).toMatch(/killed/);

    // Even when `onError` itself throws during Scope exit, `Exit.cause` preserves BOTH the original write error
    // and the reporter error, `onHide` is unsubscribed, and the store is closed.
    let unsubscribed = false;
    let leakedStore!: ReturnType<typeof open>;
    const lifecycle = {
      onHide: () => () => {
        unsubscribed = true;
      },
    };
    const exit = await Effect.runPromise(
      Effect.exit(
        Effect.scoped(
          Effect.gen(function* () {
            const store = yield* openSaves({ storage: memory.storage, lifecycle }, "ann", {
              onError: () => {
                throw new Error("reporter boom");
              },
              autosaveDelay: 60_000,
            });
            leakedStore = store as ReturnType<typeof open>;
            const doc = yield* openDoc(store, Progress);
            doc.edit((d) => void (d.wins = 77));
            memory.capacity = 0;
          }),
        ),
      ),
    );
    memory.capacity = Infinity;
    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const defects = exit.cause.reasons.map((r) => (r._tag === "Die" ? r.defect : undefined));
      expect(defects.some((d) => d instanceof SaveError && d.code === "FULL")).toBe(true);
      expect(defects.some((d) => d instanceof Error && d.message === "reporter boom")).toBe(true);
      const pretty = Cause.pretty(exit.cause);
      expect(pretty).toContain("FULL");
      expect(pretty).toContain("reporter boom");
    }
    expect(unsubscribed).toBe(true);
    expect((await failure(leakedStore.load(Progress, "main"))).code).toBe("CLOSED");
  });

  test("cancelling a save while GC removeChunks is in flight waits for it so a late callback cannot delete a reused slot", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const Bare = defineSave("bareGc", 1, Schema.Struct({ n: Schema.Int }), { history: 0 });
          const memory = memoryStorage();
          const removeStarted = yield* Deferred.make<void>();
          let finishRemove: (() => void) | undefined;
          let holdGc = false;
          const storage: SaveHost["storage"] = {
            ...memory.storage,
            remove: (key) =>
              Effect.callback((resume) => {
                if (holdGc && key.includes("/s/bareGc/a/")) {
                  holdGc = false;
                  Deferred.doneUnsafe(removeStarted, Exit.void);
                  // Simulates an uncancellable native/callback delete that finishes after caller cancels.
                  finishRemove = () => {
                    memory.texts.delete(key);
                    resume(Effect.void);
                  };
                  return;
                }
                memory.texts.delete(key);
                resume(Effect.void);
              }),
          };
          const store = yield* openSaves({ storage }, "ann", { onError: failOnError });
          yield* store.save(Bare, "a", { n: 1 });
          yield* store.save(Bare, "a", { n: 2 });

          // Save 3 triggers GC of payload 0; hang that delete, interrupt save 3, and concurrently start save 4.
          holdGc = true;
          const third = yield* Effect.forkChild(store.save(Bare, "a", { n: 3 }));
          yield* Deferred.await(removeStarted);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(third));
          const fourth = yield* Effect.forkChild(store.save(Bare, "a", { n: 4 }));
          yield* Effect.yieldNow;

          // Release the in-flight GC delete; save 4 must proceed afterwards and stay intact (not CORRUPT).
          finishRemove?.();
          yield* Fiber.join(interrupting);
          yield* Fiber.join(fourth);

          const reader = yield* openSaves(memory, "ann", { onError: failOnError });
          expect(yield* reader.load(Bare, "a")).toMatchObject({ status: "ok", value: { n: 4 } });
        }),
      ),
    );
  });

  test("cancelling a save while a native chunk write is in flight waits for it and cleans up so a later save is never overwritten", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memory = memoryStorage();
          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          let holdChunk = false;
          const storage: SaveHost["storage"] = {
            ...memory.storage,
            set: (key, value) =>
              Effect.gen(function* () {
                if (holdChunk && key.includes("/s/run/a/")) {
                  holdChunk = false;
                  yield* Deferred.succeed(started, undefined);
                  yield* Deferred.await(release);
                }
                yield* memory.storage.set(key, value);
              }),
          };
          const store = yield* openSaves({ storage }, "ann", { onError: failOnError });
          yield* store.save(Run, "a", { coins: 1 });

          // Start saving value 2, hang its chunk write, cancel it, then start saving value 3.
          holdChunk = true;
          const second = yield* Effect.forkChild(store.save(Run, "a", { coins: 2 }));
          yield* Deferred.await(started);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(second));
          const third = yield* Effect.forkChild(store.save(Run, "a", { coins: 3 }));
          yield* Effect.yieldNow;

          // Release the late native callback of value 2; value 3 must still win cleanly.
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interrupting);
          yield* Fiber.join(third);

          const reader = yield* openSaves(memory, "ann", { onError: failOnError });
          expect(yield* reader.load(Run, "a")).toMatchObject({ status: "ok", value: { coins: 3 } });
        }),
      ),
    );
  });

  test("cancelling a flush while directory commit is in flight still acknowledges seen/doc so follow-up saves do not CONFLICT", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memory = memoryStorage();
          const dirStarted = yield* Deferred.make<void>();
          const dirRelease = yield* Deferred.make<void>();
          let holdDir = false;
          const storage: SaveHost["storage"] = {
            ...memory.storage,
            set: (key, value) =>
              Effect.gen(function* () {
                if (holdDir && key.includes("/dir/")) {
                  holdDir = false;
                  yield* Deferred.succeed(dirStarted, undefined);
                  yield* Deferred.await(dirRelease);
                }
                yield* memory.storage.set(key, value);
              }),
          };
          const store = yield* openSaves({ storage }, "ann", { onError: failOnError });
          const doc = yield* openDoc(store, Progress);
          doc.edit((d) => void (d.wins = 1));
          yield* store.flush();

          doc.edit((d) => void (d.wins = 2));
          holdDir = true;
          const flushing = yield* Effect.forkChild(store.flush());
          yield* Deferred.await(dirStarted);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(flushing));
          yield* Deferred.succeed(dirRelease, undefined);
          yield* Fiber.join(interrupting);

          // Directory committed rev 2: doc must NOT stay dirty or treat its own commit as CONFLICT.
          expect(doc.dirty).toBe(false);
          doc.edit((d) => void (d.wins = 3));
          yield* store.flush();
          const reader = yield* openSaves(memory, "ann", { onError: failOnError });
          expect(yield* reader.load(Progress, "main")).toMatchObject({
            status: "ok",
            value: { wins: 3 },
          });
        }),
      ),
    );
  });

  test("dropOldest under persistent quota failure never deletes live chunks referenced by the directory", async () => {
    const memory = memoryStorage();
    const store = open(memory);
    for (const coins of [1, 2, 3, 4]) {
      await runSave(store.save(Run, "a", { coins }, { label: `v${coins}` }));
    }
    const historyBefore = await runSave(store.history(Run, "a"));
    expect(historyBefore.length).toBe(3);

    // Every directory write hits quota; save must fail with FULL without deleting any live history chunks.
    const quotaHost: SaveHost = {
      storage: {
        ...memory.storage,
        set: (key, value) =>
          key.includes("/dir/")
            ? Effect.fail(new PlatformError({ detail: "quota", reason: "quota" }))
            : memory.storage.set(key, value),
      },
    };
    const fullStore = open(quotaHost);
    expect((await failure(fullStore.save(Run, "a", { coins: 5 }, { overwrite: true }))).code).toBe(
      "FULL",
    );

    const fresh = open(memory);
    await runSave(fresh.load(Run, "a"));
    const historyAfter = await runSave(fresh.history(Run, "a"));
    expect(historyAfter.map((h) => h.rev)).toEqual(historyBefore.map((h) => h.rev));
    // Every remaining history version is still intact and restorable (not CORRUPT).
    for (const entry of historyAfter) {
      await runSave(fresh.restore(Run, "a", entry.rev));
    }
  });

  test("waiting on a cross-tab lock is interruptible and does not leak the lock or block the storage semaphore", async () => {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const memory = memoryStorage();
          // 1) Custom non-cancellable host lock: cancelling while queued releases semaphore immediately
          // and releases the late grant when it arrives.
          let grantWaiting: (() => void) | undefined;
          let lateReleased = false;
          let held = true;
          const customLock: NonNullable<SaveHost["lock"]> = async (_name, task) => {
            if (held) {
              await new Promise<void>((resolve) => {
                grantWaiting = resolve;
              });
              await task();
              lateReleased = true;
              return undefined as never;
            }
            return task();
          };
          const store = yield* openSaves({ storage: memory.storage, lock: customLock }, "ann", {
            onError: failOnError,
          });
          const blocked = yield* Effect.forkChild(store.save(Run, "a", { coins: 1 }));
          yield* Effect.yieldNow;
          yield* Fiber.interrupt(blocked);
          const exit = yield* Fiber.await(blocked);
          expect(Exit.isFailure(exit)).toBe(true);

          // Storage semaphore is immediately free even before the custom lock grants late.
          held = false;
          yield* store.save(Run, "a", { coins: 2 });
          expect(yield* store.load(Run, "a")).toMatchObject({ status: "ok", value: { coins: 2 } });

          // Late grant immediately releases instead of hanging forever.
          grantWaiting?.();
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.promise(() => Promise.resolve());
          expect(lateReleased).toBe(true);

          // A lock belongs to the adapter. An independent store with another handle keeps working.
          let aborted = false;
          const webStorage: SaveHost["storage"] = {
            ...memory.storage,
            withLock: (_name, _task, signal) =>
              new Promise<void>((_resolve, reject) => {
                signal.addEventListener("abort", () => {
                  aborted = true;
                  reject(new DOMException("aborted", "AbortError"));
                });
              }),
          };
          const webStore = yield* openSaves({ storage: webStorage }, "ann", {
            onError: failOnError,
          });
          const waiting = yield* Effect.forkChild(webStore.load(Run, "a"));
          yield* Effect.yieldNow;
          const isolated = yield* openSaves({ storage: memory.storage }, "ann", {
            onError: failOnError,
          });
          expect(yield* isolated.load(Run, "a")).toMatchObject({
            status: "ok",
            value: { coins: 2 },
          });
          yield* Fiber.interrupt(waiting);
          expect(aborted).toBe(true);
        }),
      ),
    );
  });
});

test("public objects expose zero @internal methods or fields", async () => {
  const memory = memoryStorage();
  const store = open(memory);
  const doc = await runSave(openDoc(store, Progress));
  const cloud = openCloud(store, server().transport);

  for (const leaked of [
    "attach",
    "schedule",
    "flushSlot",
    "slots",
    "isOpen",
    "rescue",
    "details",
    "report",
    "now",
    "open",
    "quietly",
    "where",
  ]) {
    expect(leaked in store).toBe(false);
  }
  for (const leaked of ["pending", "discard", "details", "onDelete", "closeLocal"]) {
    expect(leaked in doc).toBe(false);
  }
  for (const leaked of ["versions", "encode", "check", "pin", "start", "read"]) {
    expect(leaked in Run).toBe(false);
  }
  expect("slot" in cloud).toBe(false);
  await runSave(store.close());
});

/** Written by the first release of this package. Never generate it anew: it stands for what players have. */
const RELEASED =
  '{"hash":1703105552,"body":{"save":"run","rev":2,"version":1,"time":1764633600000,"label":"Höhle 3","data":{"gold":2.7},"removed":[]}}';

test("a save of the first release still loads, through every migration", async () => {
  expect(checkSamples(Newer, { first: RELEASED }).values).toEqual({ first: { coins: 3, hp: 10 } });
  const store = open(memoryStorage());
  await runSave(store.import(Newer, "a", RELEASED));
  expect(await runSave(store.load(Newer, "a"))).toMatchObject({
    status: "migrated",
    value: { coins: 3, hp: 10 },
    info: { label: "Höhle 3", time: 1764633600000, version: 1 },
  });
});

test("stored samples of old versions are checked, and a version without one is reported", async () => {
  const store = open(memoryStorage());
  await runSave(store.save(V1, "a", { gold: 4 }));
  const sample = await runSave(store.export(V1, "a"));
  expect(checkSamples(Run, { v1: sample })).toEqual({ values: { v1: { coins: 4 } }, problems: [] });
  const { problems } = checkSamples(Newer, { v1: sample, cut: sample.slice(1) });
  expect(problems).toEqual(['cut: not an intact "run" save', "version 2 has no sample that loads"]);
  await runSave(store.save(V1, "b", { gold: -4 }));
  const bad = checkSamples(Run, { v1: await runSave(store.export(V1, "b")) });
  expect(bad.problems[0]).toMatch(/^v1: version 2 after migrating from 1: coins: /);
});

test("an update that begins to sign saves can take over those from before, but no text without a signature", async () => {
  const memory = memoryStorage();
  await runSave(open(memory).save(Progress, "main", { wins: 4 }));
  const sign = (json: string) => `s${json.length}`;
  const store = open(memory, "ann", { sign, acceptUnsigned: true });
  expect((await runSave(store.load(Progress, "main"))).status).toBe("ok");
  const unsigned = await runSave(store.export(Progress, "main"));
  expect((await failure(store.import(Progress, "main", unsigned))).code).toBe("CORRUPT");
  await runSave(store.save(Progress, "main", { wins: 5 }));
  expect((await runSave(open(memory, "ann", { sign }).load(Progress, "main"))).status).toBe("ok");
});

test("an id made by a default is the same shown and stored, also for a save from before it existed", async () => {
  const memory = memoryStorage();
  const fields = { n: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0))) };
  const Old = defineSave("player", 1, Schema.Struct(fields));
  let ids = 0;
  const Now = Old.next(
    2,
    Schema.Struct({
      ...fields,
      id: pinned(
        Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.sync(() => `id${++ids}`))),
      ),
    }),
    (old) => old,
  );
  await runSave(open(memory).save(Old, "main", { n: 1 }));
  const store = open(memory);
  const opened = await runSave(openDoc(store, Now));
  const { id } = opened.value;
  opened.edit((d) => void d.n++);
  await runSave(store.close());
  expect(await runSave(open(memory).load(Now, "main"))).toMatchObject({ value: { n: 2, id } });
});

test("a save with a wrong or missing signature is reported, and not imported", async () => {
  const memory = memoryStorage();
  // Stands for an HMAC.
  const sign = (text: string) => Effect.sync(() => `${Bun.hash(`key${text}`)}`);
  const store = open(memory, "ann", { sign });
  await runSave(store.save(Run, "a", { coins: 1 }));
  expect((await runSave(store.load(Run, "a"))).status).toBe("ok");
  const text = await runSave(store.export(Run, "a"));
  await runSave(store.import(Run, "b", text));
  expect((await runSave(store.load(Run, "b"))).status).toBe("ok");
  const forged = writeSave(Run, { coins: 999 }, { time: 1 });
  expect((await failure(store.import(Run, "c", forged))).code).toBe("CORRUPT");

  await runSave(open(memory).save(Run, "a", { coins: 999 }, { overwrite: true }));
  expect(await runSave(store.load(Run, "a"))).toMatchObject({
    status: "repaired",
    changes: [{ action: "kept" }],
  });
});

test("an import with malformed details is refused and leaves the slot alone; unknown fields are dropped", async () => {
  const memory = memoryStorage();
  const store = open(memory);
  await runSave(store.save(Run, "a", { coins: 1 }));
  const body = { save: "run", rev: 1, version: 2, time: 1, label: "", data: { coins: 9 } };
  const text = (extra: object) => seal(JSON.stringify({ ...body, removed: [], ...extra })).text;
  const stored = new Map(memory.texts);
  for (const bad of [
    { removed: [[{}]] },
    { summary: { level: [1] } },
    { playTime: "long" },
    { thumbnail: 3 },
  ]) {
    const error = await failure(store.import(Run, "a", text(bad)));
    expect([error.code, error.where]).toEqual(["CORRUPT", "ann/run/a"]);
  }
  expect(memory.texts).toEqual(stored);
  await runSave(store.import(Run, "a", text({ extra: "smuggled" })));
  expect(await runSave(store.load(Run, "a"))).toMatchObject({ status: "ok", value: { coins: 9 } });
  expect(await runSave(store.export(Run, "a"))).not.toContain("smuggled");
});

describe("tools for text", () => {
  test("inspect, migrate and repair a save without a store", async () => {
    expect(inspectSave(RELEASED)).toMatchObject({ save: "run", version: 1, intact: true });
    expect(inspectSave("{}")).toBeUndefined();

    const migrated = readSave(Newer, RELEASED);
    if (migrated.status !== "migrated") throw new Error(migrated.status);
    expect(migrated.value).toEqual({ coins: 3, hp: 10 });
    expect(readSave(Newer, migrated.text)).toMatchObject({ status: "ok", value: migrated.value });
    expect(readSave(V1, migrated.text)).toEqual({ status: "newer", version: 3 });

    const good = writeSave(Run, { coins: 5 }, { time: 1, label: "Cave" });
    const repaired = readSave(Run, good.replace('"coins":5', '"coins":-5'));
    if (repaired.status !== "repaired") throw new Error(repaired.status);
    expect(repaired.changes.map(({ path, action }) => [path, action])).toEqual([
      ["", "kept"],
      ["coins", "clamped"],
    ]);
    const store = open(memoryStorage());
    await runSave(store.import(Run, "a", repaired.text));
    expect(await runSave(store.load(Run, "a"))).toMatchObject({
      value: { coins: 0 },
      info: { label: "Cave" },
    });
    const other = readSave(Progress, good);
    expect(other.status === "unreadable" && other.error.code).toBe("CORRUPT");
  });

  test("diff compares what the game sees, also across versions", () => {
    const now = writeSave(Newer, { coins: 7, hp: 10 }, { time: 1 });
    expect(diffSaves(Newer, RELEASED, now)).toEqual([{ path: "coins", before: 3, after: 7 }]);
    const Bag = defineSave("bag", 1, Schema.Struct({ items: Schema.Array(Schema.String) }));
    const [a, b] = [["egg"], ["pan", "egg"]].map((items) => writeSave(Bag, { items }, { time: 1 }));
    expect(diffSaves(Bag, a as string, b as string)).toEqual([
      { path: "items[0]", before: "egg", after: "pan" },
      { path: "items[1]", before: undefined, after: "egg" },
    ]);
  });
});

test("editing a released schema is noticed; new defaults and another order of fields are not", () => {
  const define = (schema: Schema.Decoder<unknown>) => defineSave("run", 1, schema);
  const coins = Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1)));
  const [first] = checkSchemas(
    define(Schema.Struct({ coins, name: Schema.String, at: Schema.Int })),
    {},
  );
  const released = { 1: /1: "(\w+)"/.exec(first as string)?.[1] as string };
  const check = (schema: Schema.Decoder<unknown>) => checkSchemas(define(schema), released);
  expect(
    check(
      Schema.Struct({
        at: Schema.Int,
        name: Schema.String,
        coins: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(5))),
      }),
    ),
  ).toEqual([]);
  for (const edited of [
    Schema.Struct({ coins, at: Schema.Int }),
    Schema.Struct({ coins, at: Schema.Int, name: Schema.String.check(Schema.isMaxLength(5)) }),
    Schema.Struct({ coins, at: Schema.Int, name: Schema.optionalKey(Schema.String) }),
    Schema.Struct({
      coins,
      at: Schema.Int,
      name: Schema.String,
      hp: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
    }),
  ]) {
    expect(check(edited)).toEqual([
      expect.stringMatching(/version 1 was changed .* add version 2/),
    ]);
  }
  const next = define(Schema.Struct({ coins, name: Schema.String, at: Schema.Int })).next(
    2,
    Schema.Struct({ coins }),
    () => ({}),
  );
  expect(checkSchemas(next, released)).toEqual([expect.stringMatching(/version 2 is new/)]);
});

test("a saved world continues exactly; a world with another layout is refused untouched", async () => {
  const Position = defineComponent("Position", { x: f64(0), y: f64(0) });
  const Extra = defineComponent("Extra", { z: f64(0) });
  const create = (components: (typeof Position | typeof Extra)[]) =>
    createWorld({ maxEntities: 1024, seed: 3, components });
  const world = create([Position]);
  for (let i = 0; i < 300; i++) world.add(world.spawn(), Position, { x: i / 3, y: -i });

  const store = open(memoryStorage());
  const Quick = defineSave("quick", 1, Schema.Struct({ world: worldSnapshot }));
  await runSave(store.save(Quick, "a", { world: captureWorld(world) }));
  const saved = await runSave(store.load(Quick, "a"));
  if (saved.status !== "ok") throw new Error(saved.status);

  const other = create([Position]);
  restoreWorld(other, saved.value.world);
  expect(other.stateHash()).toBe(world.stateHash());

  // Claims a run of 2^31 - 1 plain bytes.
  const forged = {
    version: WORLD_SNAPSHOT_VERSION,
    scenes: null,
    byteLength: world.arenaByteLength,
    bytes: btoa("\xff\xff\xff\xff\x07"),
  } as const;
  expect(() => restoreWorld(other, forged)).toThrow(/CORRUPT/);
  expect(other.stateHash()).toBe(world.stateHash());

  const changed = create([Position, Extra]);
  const hash = changed.stateHash();
  expect(() => restoreWorld(changed, saved.value.world)).toThrow(/WORLD_LAYOUT/);
  expect(changed.stateHash()).toBe(hash);
});

/** Only checked by tsc. */
void (async () => {
  const store = open(memoryStorage());
  // @ts-expect-error `gold` is the field of version 1.
  void store.save(Run, "a", { gold: 1 });
  // @ts-expect-error `coins` has no default, so a new document needs it.
  void openDoc(store, Run);
  const doc = await runSave(openDoc(store, Progress));
  // @ts-expect-error The value only changes through `edit`.
  doc.value.wins = 1;
});
