import { describe, expect, test, vi } from "bun:test";
import { Effect, Exit } from "effect";
import { SqlClient } from "effect/sql";

import { runMigrations } from "../db";
import { bunSqlClientLayer } from "../db/bun";
import {
  SplitRoomLeaseError,
  acquireSnapshotPin,
  markUnpinnedSupersededSnapshotsForGc,
  splitRoomMigration,
} from "./index";

describe("@takten/server V2 Split Snapshot Pin FOR SHARE & GC (R5-5)", () => {
  test("acquireSnapshotPin blocks GC while active, and GC marking 'gc_marked' causes renew() to fail via FOR SHARE check and abort S3 read stream via AbortSignal", async () => {
    let nowMs = 1_700_000_000_000;
    const dbLayer = bunSqlClientLayer({
      dialect: "sqlite",
      testDbNowMs: () => nowMs,
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* runMigrations([splitRoomMigration]);
        const sql = yield* SqlClient.SqlClient;

        // Seed 2 snapshots: snap-old (superseded) & snap-active (pointed to by room_active_snapshots)
        yield* sql`
          INSERT INTO room_snapshots (
            snapshot_id, room_id, match_id, fence_epoch, step, s3_key,
            size_bytes, sha256, state, created_at_ms, superseded_at_ms
          ) VALUES
            ('snap-old', 'room-gc', 'm-1', 1, 10, 'objects/snap-old', 128, 'abc', 'active', ${nowMs - 10_000}, ${nowMs - 5_000}),
            ('snap-active', 'room-gc', 'm-1', 1, 20, 'objects/snap-active', 256, 'def', 'active', ${nowMs - 5_000}, NULL)
        `;
        yield* sql`
          INSERT INTO room_active_snapshots (room_id, match_id, snapshot_id, fence_epoch, updated_at_ms)
          VALUES ('room-gc', 'm-1', 'snap-active', 1, ${nowMs - 5_000})
        `;

        // 1. Pin snap-old -> GC must NOT mark snap-old OR snap-active
        const pin = yield* acquireSnapshotPin({
          snapshotId: "snap-old",
          holderId: "restore-node-1",
          ttlMs: 10_000,
        });
        expect(pin.signal.aborted).toBe(false);

        const markedWhilePinned = yield* markUnpinnedSupersededSnapshotsForGc();
        expect(markedWhilePinned).toEqual([]);

        // Renewal succeeds while snap-old is still 'active' and pin has not expired
        nowMs += 3_000;
        expect(yield* pin.renew(10_000)).toBe(true);
        expect(pin.signal.aborted).toBe(false);

        // Wait inside the default 1h superseded grace window -> GC must NOT mark snap-old yet!
        nowMs += 11_000;
        const markedInsideGrace = yield* markUnpinnedSupersededSnapshotsForGc();
        expect(markedInsideGrace).toEqual([]);

        // Once pin expires AND the 1h grace window passes -> GC marks snap-old as 'gc_marked' (snap-active stays 'active')
        nowMs += 3_600_000;
        const markedAfterExpiry = yield* markUnpinnedSupersededSnapshotsForGc();
        expect(markedAfterExpiry).toEqual(["snap-old"]);

        const snapRows = yield* sql<{ readonly snapshot_id: string; readonly state: string }>`
          SELECT snapshot_id, state FROM room_snapshots ORDER BY step ASC
        `;
        expect(snapRows).toEqual([
          { snapshot_id: "snap-old", state: "gc_marked" },
          { snapshot_id: "snap-active", state: "active" },
        ]);

        // 3. Simulated S3 download bound to pin.signal aborts immediately when concurrent/late renew() detects 'gc_marked'!
        let s3Aborted = false;
        pin.signal.addEventListener("abort", () => {
          s3Aborted = true;
        });
        const renewedAfterGc = yield* pin.renew(10_000);
        expect(renewedAfterGc).toBe(false);
        expect(pin.signal.aborted).toBe(true);
        expect(s3Aborted).toBe(true);

        // 4. Acquiring a new pin on a 'gc_marked' snapshot fails with PIN_SNAPSHOT_UNAVAILABLE
        const newPinExit = yield* Effect.exit(
          acquireSnapshotPin({
            snapshotId: "snap-old",
            holderId: "restore-node-2",
          }),
        );
        expect(Exit.isFailure(newPinExit)).toBe(true);
        if (Exit.isFailure(newPinExit)) {
          const r = newPinExit.cause.reasons[0];
          expect(r?._tag === "Fail" && r.error instanceof SplitRoomLeaseError).toBe(true);
          if (r?._tag === "Fail" && r.error instanceof SplitRoomLeaseError) {
            expect(r.error.reason).toBe("PIN_SNAPSHOT_UNAVAILABLE");
          }
        }

        // 5. Pin release deletes pin row cleanly
        const activePin = yield* acquireSnapshotPin({
          snapshotId: "snap-active",
          holderId: "restore-node-2",
        });
        yield* activePin.release;
        const remainingPins = yield* sql<{ readonly count: unknown }>`
          SELECT COUNT(*) AS count FROM snapshot_pins WHERE pin_id = ${activePin.pinId}
        `;
        expect(Number(remainingPins[0]?.count ?? 0)).toBe(0);

        // 6. Watchdog aborts pin.signal on local monotonic deadline even when renew() hangs/is never called!
        yield* Effect.sync(() => vi.useFakeTimers()).pipe(
          Effect.andThen(
            Effect.gen(function* () {
              const shortPin = yield* acquireSnapshotPin({
                snapshotId: "snap-active",
                holderId: "restore-node-watchdog",
                ttlMs: 40,
              });
              expect(shortPin.signal.aborted).toBe(false);
              vi.advanceTimersByTime(40);
              expect(shortPin.signal.aborted).toBe(true);
              yield* shortPin.release;
            }),
          ),
          Effect.ensuring(Effect.sync(() => vi.useRealTimers())),
        );

        // 7. Explicit graceWindowMs: 0 marks unpinned superseded snapshot immediately without waiting 1h
        yield* sql`
          INSERT INTO room_snapshots (
            snapshot_id, room_id, match_id, fence_epoch, step, s3_key,
            size_bytes, sha256, state, created_at_ms, superseded_at_ms
          ) VALUES
            ('snap-grace0', 'room-gc', 'm-1', 1, 15, 'objects/snap-grace0', 64, 'ghi', 'active', ${nowMs - 5}, ${nowMs - 1})
        `;
        expect(yield* markUnpinnedSupersededSnapshotsForGc()).toEqual([]);
        expect(yield* markUnpinnedSupersededSnapshotsForGc(50, { graceWindowMs: 0 })).toEqual([
          "snap-grace0",
        ]);
      }).pipe(Effect.provide(dbLayer)),
    );
  });
});
