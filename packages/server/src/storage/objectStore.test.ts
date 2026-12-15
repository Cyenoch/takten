import { describe, expect, test } from "bun:test";
import { Effect, Exit } from "effect";

import {
  ObjectStore,
  StorageError,
  createMemoryObjectStore,
  diffObjectStoreSnapshots,
} from "./index";

describe("@takten/server/storage MemoryObjectStore", () => {
  test("deduplicates identical content by SHA-256, isolates defensive copies, and supports put/get/head/delete/list", async () => {
    let nowMs = 1_000;
    const store = createMemoryObjectStore({ nowMs: () => nowMs });

    await Effect.runPromise(
      Effect.gen(function* () {
        const objStore = yield* ObjectStore;

        const payload = new Uint8Array([1, 2, 3, 4, 5]);
        const meta1 = yield* objStore.put("avatars/u1.bin", payload, {
          contentType: "application/octet-stream",
        });
        // Mutating caller buffer after put must NOT mutate stored blob
        payload[0] = 99;

        nowMs += 500;
        const identical = new Uint8Array([1, 2, 3, 4, 5]);
        const meta2 = yield* objStore.put("backups/u1.bin", identical);

        expect(meta1.sha256).toBe(meta2.sha256);
        expect(meta1.byteLength).toBe(5);
        expect(meta2.contentType).toBe("application/octet-stream");

        const stats = store.inspect();
        expect(stats.uniqueBlobCount).toBe(1);
        expect(stats.totalLogicalBytes).toBe(10);
        expect(stats.totalDeduplicatedBytes).toBe(5);

        const fetched = yield* objStore.get("avatars/u1.bin");
        expect(fetched).not.toBeNull();
        expect(Array.from(fetched!.bytes)).toEqual([1, 2, 3, 4, 5]);
        // Mutating fetched buffer must NOT mutate stored blob
        fetched!.bytes[0] = 77;
        const fetchedAgain = yield* objStore.get("avatars/u1.bin");
        expect(Array.from(fetchedAgain!.bytes)).toEqual([1, 2, 3, 4, 5]);

        expect(yield* objStore.head("backups/u1.bin")).toEqual(meta2);
        expect((yield* objStore.list("avatars/")).map((m) => m.key)).toEqual(["avatars/u1.bin"]);

        // Delete one key -> blob still referenced by backups/u1.bin
        expect(yield* objStore.delete("avatars/u1.bin")).toBe(true);
        expect(yield* objStore.delete("avatars/u1.bin")).toBe(false);
        expect(store.inspect().uniqueBlobCount).toBe(1);
        expect(yield* objStore.get("backups/u1.bin")).not.toBeNull();

        // Delete last referencing key -> blob pruned
        expect(yield* objStore.delete("backups/u1.bin")).toBe(true);
        expect(store.inspect().uniqueBlobCount).toBe(0);

        // Invalid keys rejected with StorageError(INVALID_KEY)
        const badKeyExit = yield* Effect.exit(objStore.put("../secret", new Uint8Array([1])));
        expect(
          Exit.isFailure(badKeyExit) &&
            badKeyExit.cause.reasons[0]?._tag === "Fail" &&
            badKeyExit.cause.reasons[0].error instanceof StorageError &&
            badKeyExit.cause.reasons[0].error.reason === "INVALID_KEY",
        ).toBe(true);
      }).pipe(Effect.provide(store.layer)),
    );
  });

  test("captureSnapshot / restoreSnapshot rewinds blobs across forked branches and computes content diff", async () => {
    const store = createMemoryObjectStore();

    await Effect.runPromise(
      Effect.gen(function* () {
        const objStore = yield* ObjectStore;

        const v1 = new TextEncoder().encode("save-v1");
        const v2 = new TextEncoder().encode("save-v2-modified");
        const extra = new TextEncoder().encode("branch-a-only");

        yield* objStore.put("saves/slot1.json", v1, { contentType: "application/json" });
        yield* objStore.put("saves/slot2.json", v1, { contentType: "application/json" });
        const snap1 = store.captureSnapshot();

        // Branch A mutates slot1, deletes slot2, adds slot3
        yield* objStore.put("saves/slot1.json", v2, { contentType: "application/json" });
        yield* objStore.delete("saves/slot2.json");
        yield* objStore.put("saves/slot3.json", extra);
        const snap2 = store.captureSnapshot();

        const diff = diffObjectStoreSnapshots(snap1, snap2);
        expect(diff.added.map((e) => e.key)).toEqual(["saves/slot3.json"]);
        expect(diff.removed.map((e) => e.key)).toEqual(["saves/slot2.json"]);
        expect(diff.modified.map((m) => m.key)).toEqual(["saves/slot1.json"]);
        expect(diff.modified[0]!.before.sha256).not.toBe(diff.modified[0]!.after.sha256);

        // Rewind back to snap1 -> slot1/slot2 restored, slot3 gone, sha256 deduplication intact
        store.restoreSnapshot(snap1);
        expect((yield* objStore.list()).map((m) => m.key)).toEqual([
          "saves/slot1.json",
          "saves/slot2.json",
        ]);
        expect(new TextDecoder().decode((yield* objStore.get("saves/slot1.json"))!.bytes)).toBe(
          "save-v1",
        );
        expect(yield* objStore.get("saves/slot3.json")).toBeNull();
        expect(store.inspect().uniqueBlobCount).toBe(1);

        // Mutate Branch B, then restore snap2 -> snap2 unaffected
        yield* objStore.delete("saves/slot1.json");
        store.restoreSnapshot(snap2);
        expect(new TextDecoder().decode((yield* objStore.get("saves/slot1.json"))!.bytes)).toBe(
          "save-v2-modified",
        );
        expect(yield* objStore.get("saves/slot2.json")).toBeNull();
        expect(yield* objStore.get("saves/slot3.json")).not.toBeNull();
      }).pipe(Effect.provide(store.layer)),
    );
  });
});
