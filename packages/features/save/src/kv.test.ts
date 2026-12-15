import { describe, expect, test } from "bun:test";
import { PlatformError } from "@takten/platform";
import { Effect, Schema } from "effect";

import { defineSave, openKv, SaveError, withDefault } from "./kv";
import { memoryStorage, runSave } from "./testing";

const SettingsV1 = defineSave(
  "settings",
  1,
  Schema.Struct({
    volume: withDefault(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })), 0.8),
    muted: withDefault(Schema.Boolean, false),
  }),
);

const SettingsV2 = SettingsV1.next(
  2,
  Schema.Struct({
    master: withDefault(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })), 0.6),
    sfx: withDefault(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })), 1),
    muted: withDefault(Schema.Boolean, false),
  }),
  (old) => ({
    ...(old.volume !== undefined && { master: old.volume }),
    ...(old.muted !== undefined && { muted: old.muted }),
  }),
);

const SettingsV3 = SettingsV2.next(
  3,
  Schema.Struct({
    master: withDefault(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })), 0.6),
    sfx: withDefault(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })), 1),
    muted: withDefault(Schema.Boolean, false),
    language: withDefault(Schema.String, "en"),
  }),
  (old) => old,
);

describe("@takten/save/kv", () => {
  test("reuses .next() migrations, sparse defaults and pure load without writing", async () => {
    const memory = memoryStorage();
    const v1 = openKv(memory, SettingsV1);
    expect(await runSave(v1.load())).toEqual({ status: "empty" });

    // Only set muted; leave volume unset so it follows V2's new default.
    const updated = await runSave(
      v1.update((d) => {
        d.muted = true;
      }),
    );
    expect(updated).toEqual({ volume: 0.8, muted: true });

    const before = new Map(memory.texts);
    const v2 = openKv(memory, SettingsV2);
    expect(await runSave(v2.load())).toEqual({
      status: "migrated",
      fromVersion: 1,
      value: { master: 0.6, sfx: 1, muted: true },
    });
    expect(memory.texts).toEqual(before);

    // Updating persists migrated version 2 and keeps unedited fields sparse.
    await runSave(
      v2.update((d) => {
        d.sfx = 0.5;
      }),
    );
    expect(await runSave(v2.load())).toEqual({
      status: "ok",
      value: { master: 0.6, sfx: 0.5, muted: true },
    });
  });

  test("refuses overwriting or removing a newer version unless overwrite is explicit", async () => {
    const memory = memoryStorage();
    await runSave(openKv(memory, SettingsV3).save({ language: "en" }));

    const old = openKv(memory, SettingsV2);
    expect(await runSave(old.load())).toEqual({ status: "newer", version: 3 });

    const saveErr = await runSave(Effect.flip(old.save({ master: 0.2 })));
    expect(saveErr).toBeInstanceOf(SaveError);
    expect(saveErr instanceof SaveError && saveErr.code).toBe("NEWER");

    const updateErr = await runSave(Effect.flip(old.update((d) => void (d.master = 0.2))));
    expect(updateErr instanceof SaveError && updateErr.code).toBe("NEWER");

    const removeErr = await runSave(Effect.flip(old.remove()));
    expect(removeErr instanceof SaveError && removeErr.code).toBe("NEWER");

    await runSave(old.remove({ overwrite: true }));
    expect(await runSave(old.load())).toEqual({ status: "empty" });
  });

  test("proposes repair without writing and requires repair: true to update a damaged entry", async () => {
    const memory = memoryStorage();
    const tight = defineSave(
      "settings",
      1,
      Schema.Struct({
        volume: withDefault(
          Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 0.5 })),
          0.4,
        ),
      }),
    );
    await runSave(openKv(memory, SettingsV1).save({ volume: 0.9 }));

    const kv = openKv(memory, tight);
    const loaded = await runSave(kv.load());
    expect(loaded).toMatchObject({
      status: "repaired",
      value: { volume: 0.5 },
      changes: [{ path: "volume", action: "clamped", before: 0.9, after: 0.5 }],
    });

    const refused = await runSave(Effect.flip(kv.update((d) => void (d.volume = 0.3))));
    expect(refused instanceof SaveError && refused.code).toBe("DAMAGED");

    const fixed = await runSave(kv.update((d) => void (d.volume = 0.3), { repair: true }));
    expect(fixed).toEqual({ volume: 0.3 });
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: { volume: 0.3 } });
  });

  test("survives a crash at every single storage write via DualRecord", async () => {
    const seen = new Set<string>();
    for (let budget = 0; ; budget++) {
      const memory = memoryStorage();
      await runSave(openKv(memory, SettingsV1).save({ volume: 0.2, muted: false }));
      memory.budget = budget;
      const finished = await runSave(
        openKv(memory, SettingsV1).save({ volume: 0.9, muted: true }),
      ).then(
        () => true,
        () => false,
      );
      memory.budget = Infinity;
      const loaded = await runSave(openKv(memory, SettingsV1).load());
      if (loaded.status !== "ok") throw new Error(loaded.status);
      seen.add(String(loaded.value.volume));
      if (finished) break;
    }
    expect([...seen].sort()).toEqual(["0.2", "0.9"]);
  });

  test("maps single-key limit to TOO_LARGE and total quota to FULL without corrupting previous copy", async () => {
    const memory = memoryStorage();
    const Big = defineSave("big", 1, Schema.Struct({ text: Schema.String }));
    const kv = openKv(memory, Big);
    await runSave(kv.save({ text: "ok" }));

    memory.maxKeyBytes = 100;
    const tooLarge = await runSave(Effect.flip(kv.save({ text: "x".repeat(200) })));
    expect(tooLarge instanceof SaveError && tooLarge.code).toBe("TOO_LARGE");
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: { text: "ok" } });

    memory.maxKeyBytes = Infinity;
    memory.capacity = 10;
    const full = await runSave(Effect.flip(kv.save({ text: "x".repeat(50) })));
    expect(full instanceof SaveError && full.code).toBe("FULL");
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: { text: "ok" } });
  });

  test("serializes concurrent update() calls so increments are never lost", async () => {
    const memory = memoryStorage();
    const Counter = defineSave("counter", 1, Schema.Struct({ n: withDefault(Schema.Int, 0) }));
    const kv = openKv(memory, Counter);
    await runSave(
      Effect.all(
        Array.from({ length: 10 }, () => kv.update((d) => void d.n++)),
        { concurrency: "unbounded" },
      ),
    );
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: { n: 10 } });
  });

  test("remove commits a null tombstone before physical deletes so a partial I/O failure never resurrects an old value", async () => {
    const memory = memoryStorage();
    const Num = defineSave("num", 1, Schema.Struct({ n: Schema.Int }));
    let removeCount = 0;
    let failSecondRemove = false;
    const host = {
      storage: {
        ...memory.storage,
        remove: (key: string) =>
          Effect.gen(function* () {
            if (failSecondRemove) {
              removeCount++;
              if (removeCount === 2) {
                return yield* Effect.fail(
                  new PlatformError({ detail: "remove io failed", reason: "io" }),
                );
              }
            }
            yield* memory.storage.remove(key);
          }),
      },
    };
    const kv = openKv(host, Num);
    for (const n of [1, 2, 3]) await runSave(kv.save({ n }));
    failSecondRemove = true;
    await expect(runSave(kv.remove())).rejects.toThrow(/remove io failed/);
    expect(await runSave(kv.load())).toEqual({ status: "empty" });
  });

  test("preserves valid root null values for NullOr(Struct) schemas without turning them into {}", async () => {
    const memory = memoryStorage();
    const Nullable = defineSave("nullableRoot", 1, Schema.NullOr(Schema.Struct({ x: Schema.Int })));
    const kv = openKv(memory, Nullable);
    expect(await runSave(kv.save(null))).toBeNull();
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: null });
    expect(await runSave(kv.save({ x: 7 }))).toEqual({ x: 7 });
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: { x: 7 } });
    expect(await runSave(kv.save(null))).toBeNull();
    expect(await runSave(kv.load())).toEqual({ status: "ok", value: null });
  });
});
