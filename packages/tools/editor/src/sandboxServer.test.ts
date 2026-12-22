import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Deferred, Effect, Exit, Fiber, Schema, Scope } from "effect";
import { SqlClient } from "effect/sql";
import { Rpc, RpcGroup } from "effect/rpc";

import { DistributedLock, KeyValueStore, LeaderboardStore } from "../../../server/src/cache/index";
import {
  composeMigrations,
  createLedgerAccount,
  getAccountBalance,
  ledgerMigration,
  postTransfer,
} from "../../../server/src/db/index";
import { ObjectStore } from "../../../server/src/storage/index";
import { openEditor } from "./run";
import {
  createSandboxServer,
  mountSandboxRoutes,
  SANDBOX_WS_PROTOCOL,
  sandboxWsProtocols,
  StaleTimelineEpochError,
  UnknownCheckpointError,
} from "./sandboxServer";
import { createEditorTestHost } from "./testing";

class InsufficientCoinsError extends Schema.TaggedError<InsufficientCoinsError>()(
  "InsufficientCoinsError",
  {
    required: Schema.Int,
    available: Schema.Int,
  },
) {}

const AwardCoinsRpc = Rpc.make("AwardCoins", {
  payload: { amount: Schema.Int, key: Schema.String },
  success: Schema.Struct({ balance: Schema.String }),
});

const SpendCoinsRpc = Rpc.make("SpendCoins", {
  payload: { amount: Schema.Int, key: Schema.String },
  success: Schema.Struct({ balance: Schema.String }),
  error: InsufficientCoinsError,
});

const SlowWriteRpc = Rpc.make("SlowWrite", {
  payload: { id: Schema.String, amount: Schema.Int },
  success: Schema.Struct({ written: Schema.Boolean }),
});

const TestRpcs = RpcGroup.make(AwardCoinsRpc, SpendCoinsRpc, SlowWriteRpc);

describe("Sandbox server: epoch-first rollback, lazy checkpoints & InspectStep", () => {
  test("R-12: interrupts stale in-flight handler fibers and awaits Scope finalizers BEFORE restoring SQLite, MemoryCache & MemoryObjectStore", async () => {
    let now = 10_000;
    const scope = Effect.runSync(Scope.make());
    const slowStarted = Effect.runSync(Deferred.make<void>());
    const releaseSlow = Effect.runSync(Deferred.make<void>());
    const events: string[] = [];

    const handlersLayer = TestRpcs.toLayer(
      TestRpcs.of({
        AwardCoins: ({ amount, key }) =>
          Effect.gen(function* () {
            const kv = yield* KeyValueStore;
            const lb = yield* LeaderboardStore;
            const obj = yield* ObjectStore;
            yield* postTransfer({
              idempotencyKey: key,
              currency: "coins",
              kind: "quest_reward",
              legs: [
                { accountId: "treasury", amount: -BigInt(amount) },
                { accountId: "player:1", amount: BigInt(amount) },
              ],
            });
            const bal = yield* getAccountBalance("player:1");
            yield* kv.set("last_reward_key", key, 30_000);
            yield* lb.zadd("coins", "player:1", Number(bal.balance));
            yield* obj.put("receipts/latest.json", new TextEncoder().encode(key), {
              contentType: "application/json",
            });
            return { balance: bal.balance.toString() };
          }).pipe(Effect.orDie),
        SpendCoins: ({ amount, key }) =>
          Effect.gen(function* () {
            const balBefore = yield* getAccountBalance("player:1").pipe(Effect.orDie);
            if (balBefore.balance < BigInt(amount)) {
              return yield* new InsufficientCoinsError({
                required: amount,
                available: Number(balBefore.balance),
              });
            }
            yield* postTransfer({
              idempotencyKey: key,
              currency: "coins",
              kind: "shop_buy",
              legs: [
                { accountId: "player:1", amount: -BigInt(amount) },
                { accountId: "treasury", amount: BigInt(amount) },
              ],
            }).pipe(Effect.orDie);
            const bal = yield* getAccountBalance("player:1").pipe(Effect.orDie);
            return { balance: bal.balance.toString() };
          }),
        SlowWrite: ({ id, amount }) =>
          Effect.gen(function* () {
            const lock = yield* DistributedLock;
            return yield* lock.withLease(
              `slow:${id}`,
              5000,
              Effect.gen(function* () {
                yield* Effect.addFinalizer(() =>
                  Effect.sync(() => {
                    events.push("finalizer:settled");
                  }),
                );
                const sql = yield* SqlClient.SqlClient;
                return yield* sql.withTransaction(
                  Effect.gen(function* () {
                    yield* sql`CREATE TABLE tentative (id INTEGER)`;
                    events.push("slow:started");
                    yield* Deferred.done(slowStarted, Exit.void);
                    yield* Deferred.await(releaseSlow);
                    // Must NEVER reach here after RestoreCheckpoint interrupts epoch < nextEpoch!
                    events.push("slow:committed-after-wait");
                    yield* postTransfer({
                      idempotencyKey: `slow-${id}`,
                      currency: "coins",
                      kind: "stale_write",
                      legs: [
                        { accountId: "treasury", amount: -BigInt(amount) },
                        { accountId: "player:1", amount: BigInt(amount) },
                      ],
                    });
                    return { written: true };
                  }),
                );
              }),
            );
          }).pipe(Effect.orDie),
      }),
    );

    const server = await Effect.runPromise(
      createSandboxServer({
        nowMs: () => now,
        migrations: composeMigrations(ledgerMigration),
        seed: Effect.gen(function* () {
          yield* createLedgerAccount({
            accountId: "treasury",
            currency: "coins",
            allowNegative: true,
          });
          yield* createLedgerAccount({
            accountId: "player:1",
            currency: "coins",
            allowNegative: false,
          });
        }),
        group: TestRpcs,
        handlersLayer,
      }).pipe(Scope.provide(scope)),
    );

    try {
      const reset = await Effect.runPromise(
        server.control({ _tag: "ResetRun", runId: "run-1", seed: 1, epoch: 1 }),
      );
      expect(reset._tag).toBe("ResetRun");
      const cp20 = reset._tag === "ResetRun" ? reset.dbCheckpointId : -1;

      // Step 40: award 100 -> balance 100
      const r40 = await Effect.runPromise(
        server.dispatchRpc({
          tag: "AwardCoins",
          payload: { amount: 100, key: "reward-40" },
          timelineEpoch: 1,
        }),
      );
      expect(r40.ok).toBe(true);
      const cap40 = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 40, epoch: 1 }),
      );
      expect(cap40._tag).toBe("CaptureCheckpoint");
      const cp40 = cap40._tag === "CaptureCheckpoint" ? cap40.dbCheckpointId : -1;

      // Step 80: spend 30 -> balance 70, plus launch a slow RPC in epoch 1
      const r80 = await Effect.runPromise(
        server.dispatchRpc({
          tag: "SpendCoins",
          payload: { amount: 30, key: "spend-80" },
          timelineEpoch: 1,
        }),
      );
      expect(r80.ok).toBe(true);
      const cap80 = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 80, epoch: 1 }),
      );
      const cp80 = cap80._tag === "CaptureCheckpoint" ? cap80.dbCheckpointId : -1;

      // Start slow write on epoch 1 and wait until it holds lease and enters await.
      const slowPromise = Effect.runPromiseExit(
        server.dispatchRpc({
          tag: "SlowWrite",
          payload: { id: "late", amount: 999 },
          timelineEpoch: 1,
        }),
      );
      await Effect.runPromise(Deferred.await(slowStarted));
      expect(server.activeInFlightCount()).toBe(1);

      const busy = await Effect.runPromise(
        Effect.flip(server.control({ _tag: "CaptureCheckpoint", step: 81, epoch: 1 })),
      );
      expect(busy.message).toContain("transaction");

      // Nonlinear seek back to cp20 with nextEpoch = 2 -> Step 1 interrupts slow fiber & awaits finalizer BEFORE Step 2 restores DB!
      await Effect.runPromise(
        server.control({
          _tag: "RestoreCheckpoint",
          dbCheckpointId: cp20,
          nextEpoch: 2,
        }),
      );
      events.push("restore:done");
      expect(server.currentEpoch()).toBe(2);
      expect(server.activeInFlightCount()).toBe(0);

      // Unblock deferred in case anything lingered; stale fiber MUST already be interrupted before restore finished.
      await Effect.runPromise(Deferred.done(releaseSlow, Exit.void));
      const slowExit = await slowPromise;
      expect(slowExit._tag).toBe("Success");
      if (slowExit._tag === "Success") {
        expect(slowExit.value.ok).toBe(false);
        expect(slowExit.value.errorTag).toBe("Interrupted");
      }
      expect(events).toEqual(["slow:started", "finalizer:settled", "restore:done"]);

      // Late request with stale epoch < 2 MUST be rejected immediately.
      const staleErr = await Effect.runPromise(
        Effect.flip(
          server.dispatchRpc({
            tag: "AwardCoins",
            payload: { amount: 50, key: "stale" },
            timelineEpoch: 1,
          }),
        ),
      );
      expect(staleErr).toBeInstanceOf(StaleTimelineEpochError);

      // Nonlinear hops: cp20 (0) -> cp40 (100) -> cp80 (70) -> cp20 (0), verifying ledger zero-sum & Cache/ObjectStore sync!
      const checkInspect = async (dbCheckpointId: number, expectedBal: string) => {
        const inspected = await Effect.runPromise(
          server.control({ _tag: "InspectStep", dbCheckpointId }),
        );
        expect(inspected._tag).toBe("InspectStep");
        if (inspected._tag === "InspectStep") {
          const accounts = inspected.sqlite.tables.find((t) => t.name === "ledger_accounts");
          const player = accounts?.rows.find((r) => r.values.account_id === "player:1");
          expect(String(player?.values.balance)).toBe(expectedBal);
          const entries = inspected.sqlite.tables.find((t) => t.name === "ledger_entries");
          const sum = (entries?.rows ?? []).reduce(
            (acc, row) => acc + BigInt(String(row.values.amount)),
            0n,
          );
          expect(sum).toBe(0n);
        }
      };

      await checkInspect(cp20, "0");

      await Effect.runPromise(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: cp40, nextEpoch: 3 }),
      );
      await checkInspect(cp40, "100");
      expect(server.cache.inspect().kv["last_reward_key"]?.value).toBe("reward-40");
      expect(server.cache.inspect().leaderboards["coins"]?.[0]?.score).toBe(100);
      expect(server.objectStore.inspect().entries.map((e) => e.key)).toEqual([
        "receipts/latest.json",
      ]);

      await Effect.runPromise(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: cp80, nextEpoch: 4 }),
      );
      await checkInspect(cp80, "70");

      await Effect.runPromise(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: cp20, nextEpoch: 5 }),
      );
      await checkInspect(cp20, "0");
      expect(server.cache.inspect().kv).toEqual({});
      expect(server.objectStore.inspect().entries).toEqual([]);

      // Unknown checkpoint fails cleanly with UnknownCheckpointError
      const missingErr = await Effect.runPromise(
        Effect.flip(
          server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: 9999, nextEpoch: 6 }),
        ),
      );
      expect(missingErr).toBeInstanceOf(UnknownCheckpointError);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  test("lazy checkpoint deduplication avoids db.serialize() on idle steps and InspectStep produces bounded row-level diffs & TTL/blob views", async () => {
    let now = 50_000;
    const scope = Effect.runSync(Scope.make());
    const server = await Effect.runPromise(
      createSandboxServer({
        nowMs: () => now,
        inspectLimits: { maxRowsPerTable: 3 },
        handlers: {
          WriteData: (payload: { name: string; ttlMs: number; blobText: string }) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              const kv = yield* KeyValueStore;
              const lock = yield* DistributedLock;
              const obj = yield* ObjectStore;
              yield* sql.unsafe(
                "CREATE TABLE IF NOT EXISTS items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL)",
              );
              yield* sql`INSERT INTO items (id, qty) VALUES (${payload.name}, 1) ON CONFLICT(id) DO UPDATE SET qty = qty + 1`;
              yield* kv.set(`k:${payload.name}`, payload.blobText, payload.ttlMs);
              yield* lock.acquire(`lock:${payload.name}`, payload.ttlMs);
              yield* obj.put(
                `blobs/${payload.name}.txt`,
                new TextEncoder().encode(payload.blobText),
              );
              return { ok: true };
            }),
          UpdateData: (payload: { name: string; qty: number }) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`UPDATE items SET qty = ${payload.qty} WHERE id = ${payload.name}`;
              return { ok: true };
            }),
          DeleteData: (payload: { name: string }) =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql`DELETE FROM items WHERE id = ${payload.name}`;
              return { ok: true };
            }),
        },
      }).pipe(Scope.provide(scope)),
    );

    try {
      const reset = await Effect.runPromise(
        server.control({ _tag: "ResetRun", runId: "run-2", seed: 2, epoch: 1 }),
      );
      const cp0 = reset._tag === "ResetRun" ? reset.dbCheckpointId : -1;
      const baseSerializations = server.sqlite.serializeCount();

      // Idle capture deduplicates without calling db.serialize()
      const idleCap = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 1, epoch: 1 }),
      );
      expect(idleCap._tag).toBe("CaptureCheckpoint");
      if (idleCap._tag === "CaptureCheckpoint") {
        expect(idleCap.deduplicated).toBe(true);
        expect(idleCap.dbCheckpointId).toBe(cp0);
      }
      expect(server.sqlite.serializeCount()).toBe(baseSerializations);

      // Step 2: write initial row + KV + lock + blob
      await Effect.runPromise(
        server.dispatchRpc({
          tag: "WriteData",
          payload: { name: "sword", ttlMs: 10_000, blobText: "blade-v1" },
          timelineEpoch: 1,
        }),
      );
      const cap2 = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 2, epoch: 1 }),
      );
      const cp2 = cap2._tag === "CaptureCheckpoint" ? cap2.dbCheckpointId : -1;

      // Advance clock 2500ms; capture step 3 (same DB/objectStore, KV/lock unchanged except time elapsed)
      now += 2500;
      await Effect.runPromise(
        server.dispatchRpc({
          tag: "WriteData",
          payload: { name: "shield", ttlMs: 8_000, blobText: "oak" },
          timelineEpoch: 1,
        }),
      );
      await Effect.runPromise(
        server.dispatchRpc({
          tag: "UpdateData",
          payload: { name: "sword", qty: 5 },
          timelineEpoch: 1,
        }),
      );
      const cap3 = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 3, epoch: 1 }),
      );
      const cp3 = cap3._tag === "CaptureCheckpoint" ? cap3.dbCheckpointId : -1;

      const diff23 = await Effect.runPromise(
        server.control({ _tag: "InspectStep", dbCheckpointId: cp3, prevCheckpointId: cp2 }),
      );
      expect(diff23._tag).toBe("InspectStep");
      if (diff23._tag === "InspectStep") {
        const itemsDiff = diff23.sqlite.diffs.find((d) => d.table === "items");
        expect(itemsDiff?.added.map((r) => r.row.id)).toEqual(["shield"]);
        expect(itemsDiff?.modified).toHaveLength(1);
        expect(itemsDiff?.modified[0]?.before.qty).toBe(1);
        expect(itemsDiff?.modified[0]?.after.qty).toBe(5);
        expect(diff23.cache.kv.find((k) => k.key === "k:sword")?.remainingTtlMs).toBe(7500);
        expect(diff23.cache.locks.find((l) => l.key === "lock:sword")?.remainingTtlMs).toBe(7500);
        expect(diff23.objectStore.diff.added.map((o) => o.key)).toEqual(["blobs/shield.txt"]);
      }

      // Step 4: delete sword & write 3 more rows to test row cap truncation (maxRowsPerTable: 3)
      await Effect.runPromise(
        server.dispatchRpc({ tag: "DeleteData", payload: { name: "sword" }, timelineEpoch: 1 }),
      );
      for (const name of ["a", "b", "c", "d"]) {
        await Effect.runPromise(
          server.dispatchRpc({
            tag: "WriteData",
            payload: { name, ttlMs: 1000, blobText: name },
            timelineEpoch: 1,
          }),
        );
      }
      const cap4 = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 4, epoch: 1 }),
      );
      const cp4 = cap4._tag === "CaptureCheckpoint" ? cap4.dbCheckpointId : -1;
      const diff34 = await Effect.runPromise(
        server.control({ _tag: "InspectStep", dbCheckpointId: cp4, prevCheckpointId: cp3 }),
      );
      expect(diff34._tag).toBe("InspectStep");
      if (diff34._tag === "InspectStep") {
        const itemsTable = diff34.sqlite.tables.find((t) => t.name === "items");
        expect(itemsTable?.rows).toHaveLength(3);
        expect(itemsTable?.totalRows).toBe(5);
        expect(itemsTable?.truncated).toBe(true);
        expect(diff34.sqlite.truncated).toBe(true);
        const itemsDiff = diff34.sqlite.diffs.find((d) => d.table === "items");
        expect(itemsDiff?.removed.map((r) => r.row.id)).toEqual(["sword"]);
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  test("mounts /_sandbox/ctl, /_sandbox/rpc, and /_sandbox/rpc/ws strictly behind authGuard and serves RPC + InspectStep over HTTP & WS", async () => {
    const env = await createEditorTestHost();
    const token = "sandbox-auth-token";
    const listener = await env.listen(0, "localhost");
    const origin = new URL(listener.url).origin;

    try {
      await Effect.runPromise(
        mountSandboxRoutes({
          session: { url: listener.url, token },
          serverOptions: {
            handlers: {
              Ping: (payload: { value: number }) =>
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  yield* sql.unsafe("CREATE TABLE IF NOT EXISTS pings (n INTEGER NOT NULL)");
                  yield* sql`INSERT INTO pings (n) VALUES (${payload.value})`;
                  return { pong: payload.value + 1 };
                }),
            },
          },
        }).pipe(
          Scope.provide(env.scope),
          Effect.provideService(
            // ServerServiceKey is already on host.server via env.host.server
            (await import("@takten/tools-host")).ServerServiceKey,
            env.host.server,
          ),
        ),
      );

      // 1. Unauthenticated / wrong-origin / wrong-method / excess-field rejections on /_sandbox/ctl & /_sandbox/rpc
      expect((await fetch(`${origin}/_sandbox/ctl`, { method: "GET" })).status).toBe(405);
      expect(
        (
          await fetch(`${origin}/_sandbox/ctl`, {
            method: "POST",
            headers: { Origin: origin },
            body: JSON.stringify({ _tag: "ResetRun", runId: "r1", seed: 1, epoch: 1 }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${origin}/_sandbox/ctl`, {
            method: "POST",
            headers: { Origin: "http://evil.example", Authorization: `Bearer ${token}` },
            body: JSON.stringify({ _tag: "ResetRun", runId: "r1", seed: 1, epoch: 1 }),
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(`${origin}/_sandbox/ctl`, {
            method: "POST",
            headers: { Origin: origin, Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              _tag: "ResetRun",
              runId: "r1",
              seed: 1,
              epoch: 1,
              unexpected: true,
            }),
          })
        ).status,
      ).toBe(400);

      expect(
        (
          await fetch(`${origin}/_sandbox/rpc`, {
            method: "POST",
            headers: { Origin: origin, Authorization: "Bearer wrong" },
            body: JSON.stringify({ tag: "Ping", payload: { value: 1 }, timelineEpoch: 1 }),
          })
        ).status,
      ).toBe(403);

      // 2. Authenticated POST /_sandbox/ctl ResetRun, /_sandbox/rpc Ping, CaptureCheckpoint, InspectStep, RestoreCheckpoint
      const postJson = (path: string, body: unknown) =>
        fetch(`${origin}${path}`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
        });

      const resetRes = await postJson("/_sandbox/ctl", {
        _tag: "ResetRun",
        runId: "r1",
        seed: 7,
        epoch: 1,
      });
      expect(resetRes.status).toBe(200);
      const resetJson = (await resetRes.json()) as { dbCheckpointId: number };

      const rpcRes = await postJson("/_sandbox/rpc", {
        tag: "Ping",
        payload: { value: 41 },
        timelineEpoch: 1,
      });
      expect(rpcRes.status).toBe(200);
      const rpcJson = (await rpcRes.json()) as { ok: boolean; value: { pong: number } };
      expect(rpcJson.ok).toBe(true);
      expect(rpcJson.value).toEqual({ pong: 42 });

      const capRes = await postJson("/_sandbox/ctl", {
        _tag: "CaptureCheckpoint",
        step: 1,
        epoch: 1,
      });
      const capJson = (await capRes.json()) as { dbCheckpointId: number };

      const restoreRes = await postJson("/_sandbox/ctl", {
        _tag: "RestoreCheckpoint",
        dbCheckpointId: resetJson.dbCheckpointId,
        nextEpoch: 2,
      });
      expect(restoreRes.status).toBe(200);

      // Stale epoch 1 over HTTP returns 409
      const staleRes = await postJson("/_sandbox/rpc", {
        tag: "Ping",
        payload: { value: 99 },
        timelineEpoch: 1,
      });
      expect(staleRes.status).toBe(409);

      // InspectStep on capJson shows the inserted row
      const inspectRes = await postJson("/_sandbox/ctl", {
        _tag: "InspectStep",
        dbCheckpointId: capJson.dbCheckpointId,
      });
      expect(inspectRes.status).toBe(200);
      const inspectJson = (await inspectRes.json()) as {
        sqlite: { tables: { name: string; rows: { values: { n: number } }[] }[] };
      };
      expect(inspectJson.sqlite.tables.find((t) => t.name === "pings")?.rows[0]?.values.n).toBe(41);

      // 3. WebSocket /_sandbox/rpc/ws rejects missing/wrong token and serves authenticated frames
      const wsUrl = `${origin.replace("http", "ws")}/_sandbox/rpc/ws`;
      const unauthOpened = await new Promise<boolean>((resolve) => {
        const ws = new WebSocket(wsUrl, { headers: { origin } } as never);
        ws.onopen = () => {
          ws.close();
          resolve(true);
        };
        ws.onerror = () => resolve(false);
        ws.onclose = () => resolve(false);
      });
      expect(unauthOpened).toBe(false);

      const wsReply = await new Promise<{
        ok: boolean;
        value?: { pong: number };
        protocol: string;
      }>((resolve, reject) => {
        const ws = new WebSocket(wsUrl, {
          protocols: [...sandboxWsProtocols(token)],
          headers: { origin },
        } as never);
        ws.onopen = () => {
          ws.send(JSON.stringify({ id: 1, tag: "Ping", payload: { value: 9 }, timelineEpoch: 2 }));
        };
        ws.onmessage = ({ data }) => {
          const parsed = JSON.parse(String(data)) as { ok: boolean; value?: { pong: number } };
          const protocol = ws.protocol;
          ws.close();
          resolve({ ...parsed, protocol });
        };
        ws.onerror = (err) => reject(err);
      });
      expect(wsReply.protocol).toBe(SANDBOX_WS_PROTOCOL);
      expect(wsReply.ok).toBe(true);
      expect(wsReply.value).toEqual({ pong: 10 });
    } finally {
      await env.dispose();
    }
  });

  test("openEditor mounts authenticated /_sandbox/ctl & /_sandbox/rpc routes by default", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "takten-editor-sandbox-page-"));
    try {
      await Bun.write(join(tmp, "takten.json"), JSON.stringify({ name: "sandbox-page" }));
      await Bun.write(
        join(tmp, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
      );
      await Bun.write(
        join(tmp, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      await Bun.write(join(tmp, "scenes/main.scene"), `{"entities":{}}\n`);

      const env = await createEditorTestHost(tmp);
      const { url, token, stop } = await openEditor(env.host, 0);
      const { origin } = new URL(url);
      try {
        expect((await fetch(`${origin}/_sandbox/ctl`, { method: "POST" })).status).toBe(403);
        const res = await fetch(`${origin}/_sandbox/ctl`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ _tag: "ResetRun", runId: "live", seed: 1, epoch: 0 }),
        });
        expect(res.status).toBe(200);
        const body = (await res.json()) as { _tag: string; dbCheckpointId: number };
        expect(body._tag).toBe("ResetRun");
        expect(body.dbCheckpointId).toBeGreaterThan(0);
        const inspect = await fetch(`${origin}/_sandbox/ctl`, {
          method: "POST",
          headers: {
            Origin: origin,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ _tag: "InspectStep", dbCheckpointId: body.dbCheckpointId }),
        });
        expect(await inspect.json()).toMatchObject({
          _tag: "InspectStep",
          step: 0,
          dbCheckpointId: body.dbCheckpointId,
        });
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
    // A whole editor start: the first one in a process bundles the editor client cold (2 to 5 s here), like the other
    // `openEditor` tests, which have 60 s.
  }, 60_000);

  test("Must Fix #1: admittingBarrier blocks nextEpoch RPC until RestoreCheckpoint finishes, rejects TOCTOU & same-epoch restore, and preserves epoch on unknown checkpoint", async () => {
    const scope = Effect.runSync(Scope.make());
    const slowEntered = Effect.runSync(Deferred.make<void>());
    const finalizerGate = Effect.runSync(Deferred.make<void>());
    const order: string[] = [];

    const server = await Effect.runPromise(
      createSandboxServer({
        migrations: composeMigrations(ledgerMigration),
        seed: Effect.gen(function* () {
          yield* createLedgerAccount({
            accountId: "treasury",
            currency: "coins",
            allowNegative: true,
          });
          yield* createLedgerAccount({
            accountId: "player:1",
            currency: "coins",
            allowNegative: false,
          });
        }),
        handlers: {
          SlowWithAsyncFinalizer: () =>
            Effect.gen(function* () {
              yield* Effect.addFinalizer(() =>
                Effect.gen(function* () {
                  order.push("slow:finalizer-start");
                  yield* Deferred.await(finalizerGate);
                  order.push("slow:finalizer-end");
                }),
              );
              order.push("slow:entered");
              yield* Deferred.done(slowEntered, Exit.void);
              return yield* Effect.never;
            }),
          AwardCoins: (p: { amount: number; key: string }) =>
            Effect.gen(function* () {
              order.push(`award:${p.key}`);
              yield* postTransfer({
                idempotencyKey: p.key,
                currency: "coins",
                kind: "quest_reward",
                legs: [
                  { accountId: "treasury", amount: -BigInt(p.amount) },
                  { accountId: "player:1", amount: BigInt(p.amount) },
                ],
              });
              const bal = yield* getAccountBalance("player:1");
              return { balance: bal.balance.toString() };
            }),
        },
      }).pipe(Scope.provide(scope)),
    );

    try {
      const reset = await Effect.runPromise(
        server.control({ _tag: "ResetRun", runId: "r-barrier", seed: 1, epoch: 1 }),
      );
      const cp0 = reset._tag === "ResetRun" ? reset.dbCheckpointId : -1;

      // Start slow RPC in epoch 1
      const slowFiber = Effect.runFork(
        server.dispatchRpc({ tag: "SlowWithAsyncFinalizer", payload: {}, timelineEpoch: 1 }),
      );
      await Effect.runPromise(Deferred.await(slowEntered));

      // Concurrently launch RestoreCheckpoint(cp0, nextEpoch=2) AND AwardCoins(epoch=2) + same-tick stale epoch=1 RPC
      const restorePromise = Effect.runPromise(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: cp0, nextEpoch: 2 }),
      );
      // Wait a microtask so restore enters draining slow finalizer (still paused on finalizerGate)
      await Promise.resolve();

      const awardPromise = Effect.runPromise(
        server.dispatchRpc({
          tag: "AwardCoins",
          payload: { amount: 250, key: "after-restore" },
          timelineEpoch: 2,
        }),
      );
      const staleErrPromise = Effect.runPromise(
        Effect.flip(
          server.dispatchRpc({
            tag: "AwardCoins",
            payload: { amount: 999, key: "stale-during-barrier" },
            timelineEpoch: 1,
          }),
        ),
      );

      // Give event loop a chance; AwardCoins(epoch=2) MUST NOT run before restore completes!
      await Bun.sleep(15);
      expect(order).not.toContain("award:after-restore");

      // Release slow finalizer so RestoreCheckpoint completes Step 1 & Step 2, then opens barrier
      await Effect.runPromise(Deferred.done(finalizerGate, Exit.void));
      await restorePromise;
      const awardRes = await awardPromise;
      const staleErr = await staleErrPromise;

      expect(awardRes.ok).toBe(true);
      expect(awardRes.value).toEqual({ balance: "250" });
      expect(staleErr).toBeInstanceOf(StaleTimelineEpochError);
      expect(order.indexOf("slow:finalizer-end")).toBeLessThan(
        order.indexOf("award:after-restore"),
      );

      // Same-epoch RestoreCheckpoint (nextEpoch === currentEpoch = 2) must be rejected without mutating epoch
      const sameEpochErr = await Effect.runPromise(
        Effect.flip(
          server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: cp0, nextEpoch: 2 }),
        ),
      );
      expect(sameEpochErr).toBeInstanceOf(StaleTimelineEpochError);
      expect(server.currentEpoch()).toBe(2);

      // Unknown checkpoint with valid higher nextEpoch must fail WITHOUT advancing currentEpoch
      const unknownErr = await Effect.runPromise(
        Effect.flip(
          server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: 99999, nextEpoch: 3 }),
        ),
      );
      expect(unknownErr).toBeInstanceOf(UnknownCheckpointError);
      expect(server.currentEpoch()).toBe(2);

      await Effect.runPromise(Effect.ignore(Fiber.await(slowFiber)));
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  test("Must Fix #2: RpcServer.makeNoSerialization disableFatalDefects prevents deadlock on Effect.orDie / throw", async () => {
    const scope = Effect.runSync(Scope.make());
    const CrashRpc = Rpc.make("Crash", {
      payload: { mode: Schema.Literals(["orDie", "throw"]) },
      success: Schema.Struct({ ok: Schema.Boolean }),
    });
    const CrashRpcs = RpcGroup.make(CrashRpc);
    const layer = CrashRpcs.toLayer(
      CrashRpcs.of({
        Crash: ({ mode }) =>
          mode === "throw"
            ? Effect.sync(() => {
                throw new Error("sync kaboom");
              })
            : Effect.gen(function* () {
                const sql = yield* SqlClient.SqlClient;
                return yield* sql.unsafe("SELECT * FROM missing_table_boom");
              }).pipe(Effect.orDie, Effect.as({ ok: true })),
      }),
    );

    const server = await Effect.runPromise(
      createSandboxServer({ group: CrashRpcs, handlersLayer: layer }).pipe(Scope.provide(scope)),
    );
    try {
      const resOrDie = await Promise.race([
        Effect.runPromise(
          server.dispatchRpc({ tag: "Crash", payload: { mode: "orDie" }, timelineEpoch: 0 }),
        ),
        Bun.sleep(1000).then(() => "DEADLOCK" as const),
      ]);
      expect(resOrDie).not.toBe("DEADLOCK");
      if (resOrDie !== "DEADLOCK") {
        expect(resOrDie.ok).toBe(false);
        expect(resOrDie.errorTag).toBe("Defect");
      }

      const resThrow = await Promise.race([
        Effect.runPromise(
          server.dispatchRpc({ tag: "Crash", payload: { mode: "throw" }, timelineEpoch: 0 }),
        ),
        Bun.sleep(1000).then(() => "DEADLOCK" as const),
      ]);
      expect(resThrow).not.toBe("DEADLOCK");
      if (resThrow !== "DEADLOCK") {
        expect(resThrow.ok).toBe(false);
        expect(resThrow.errorTag).toBe("Defect");
      }
      expect(server.activeInFlightCount()).toBe(0);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  test("Must Fix #3: timedDriver SQL failure emits zero unhandledRejection, and WS close interrupts in-flight fibers & enforces maxBodyBytes", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const env = await createEditorTestHost();
    const token = "ws-leak-token";
    const listener = await env.listen(0, "localhost");
    const origin = new URL(listener.url).origin;
    const slowStarted = Effect.runSync(Deferred.make<void>());
    const { ServerServiceKey } = await import("@takten/tools-host");

    try {
      const sandbox = await Effect.runPromise(
        mountSandboxRoutes({
          session: { url: listener.url, token },
          maxBodyBytes: 256,
          serverOptions: {
            handlers: {
              BadSqlSimple: () =>
                Effect.gen(function* () {
                  const sql = yield* SqlClient.SqlClient;
                  return yield* sql.unsafe("SELECT * FROM nonexistent_table");
                }),
              SlowWsRpc: () =>
                Effect.gen(function* () {
                  yield* Deferred.done(slowStarted, Exit.void);
                  return yield* Effect.never;
                }),
            },
          },
        }).pipe(Scope.provide(env.scope), Effect.provideService(ServerServiceKey, env.host.server)),
      );

      // 1. Failed .simple() SQL query returns { ok: false } with zero unhandledRejection
      const badRes = await Effect.runPromise(
        sandbox.dispatchRpc({ tag: "BadSqlSimple", payload: {}, timelineEpoch: 0 }),
      );
      expect(badRes.ok).toBe(false);
      await Bun.sleep(10);
      expect(unhandled).toHaveLength(0);

      // 2. Oversized WS frame (> 256 B) returns PayloadTooLarge
      const wsUrl = `${origin.replace("http", "ws")}/_sandbox/rpc/ws`;
      const largeReply = await new Promise<{ ok: boolean; errorTag?: string }>(
        (resolve, reject) => {
          const ws = new WebSocket(wsUrl, {
            protocols: [...sandboxWsProtocols(token)],
            headers: { origin },
          } as never);
          ws.onopen = () => {
            ws.send(
              JSON.stringify({
                id: 1,
                tag: "BadSqlSimple",
                payload: "x".repeat(400),
                timelineEpoch: 0,
              }),
            );
          };
          ws.onmessage = ({ data }) => {
            const parsed = JSON.parse(String(data)) as { ok: boolean; errorTag?: string };
            ws.close();
            resolve(parsed);
          };
          ws.onerror = reject;
        },
      );
      expect(largeReply.ok).toBe(false);
      expect(largeReply.errorTag).toBe("PayloadTooLarge");

      // 3. Closing WS interrupts in-flight fiber and drains activeInFlightCount to 0
      const ws2 = new WebSocket(wsUrl, {
        protocols: [...sandboxWsProtocols(token)],
        headers: { origin },
      } as never);
      await new Promise<void>((resolve, reject) => {
        ws2.onopen = () => {
          ws2.send(JSON.stringify({ id: 2, tag: "SlowWsRpc", payload: {}, timelineEpoch: 0 }));
          resolve();
        };
        ws2.onerror = reject;
      });
      await Effect.runPromise(Deferred.await(slowStarted));
      expect(sandbox.activeInFlightCount()).toBe(1);
      ws2.close();
      for (let i = 0; i < 40 && sandbox.activeInFlightCount() > 0; i++) {
        await Bun.sleep(10);
      }
      expect(sandbox.activeInFlightCount()).toBe(0);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await env.dispose();
    }
  });

  test("Must Fix #5 (server): maxTotalBytes stops outer table loop with UTF-8 byte counting and bounds cache/blob views", async () => {
    const scope = Effect.runSync(Scope.make());
    const server = await Effect.runPromise(
      createSandboxServer({
        inspectLimits: { maxTotalBytes: 40 },
        handlers: {
          SeedMultiTables: () =>
            Effect.gen(function* () {
              const sql = yield* SqlClient.SqlClient;
              yield* sql.unsafe("CREATE TABLE t1 (id TEXT PRIMARY KEY, txt TEXT NOT NULL)");
              yield* sql.unsafe("CREATE TABLE t2 (id TEXT PRIMARY KEY, txt TEXT NOT NULL)");
              // 15 CJK chars = 45 UTF-8 bytes (> 40 limit, even though UTF-16 length is 15!)
              yield* sql`INSERT INTO t1 (id, txt) VALUES ('1', ${"汉".repeat(15)})`;
              yield* sql`INSERT INTO t2 (id, txt) VALUES ('2', 'second')`;
              return { ok: true };
            }),
        },
      }).pipe(Scope.provide(scope)),
    );
    try {
      await Effect.runPromise(
        server.dispatchRpc({ tag: "SeedMultiTables", payload: {}, timelineEpoch: 0 }),
      );
      const cap = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 1, epoch: 0 }),
      );
      const cpId = cap._tag === "CaptureCheckpoint" ? cap.dbCheckpointId : -1;
      const inspected = await Effect.runPromise(
        server.control({ _tag: "InspectStep", dbCheckpointId: cpId }),
      );
      expect(inspected._tag).toBe("InspectStep");
      if (inspected._tag === "InspectStep") {
        expect(inspected.sqlite.truncated).toBe(true);
        // Outer loop stopped before scanning t2 once UTF-8 budget was reached
        expect(inspected.sqlite.tables.map((t) => t.name)).toEqual(["t1"]);
      }
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });

  test("openEditor wires project migrations and src/server/sandbox.ts RPC handlers into /_sandbox/rpc and InspectStep", async () => {
    const tmp = await mkdtemp(join(tmpdir(), "takten-editor-sandbox-wired-"));
    try {
      await Bun.write(
        join(tmp, "takten.json"),
        JSON.stringify({
          name: "sandbox-wired",
          server: { migrationsDir: "db/migrations" },
        }),
      );
      await Bun.write(
        join(tmp, "src/main.ts"),
        `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (o) => Effect.succeed(createApp(o));\n`,
      );
      await Bun.write(
        join(tmp, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      await Bun.write(join(tmp, "scenes/main.scene"), `{"entities":{}}\n`);
      await Bun.write(
        join(tmp, "db/migrations/0001_items.sql"),
        `CREATE TABLE items (id TEXT PRIMARY KEY, qty INTEGER NOT NULL);\n`,
      );
      await Bun.write(
        join(tmp, "src/server/sandbox.ts"),
        `import { Effect } from "effect";
import { SqlClient } from "effect/sql";
export const handlers = {
  AddItem: (payload: { id: string; qty: number }) =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* sql\`INSERT INTO items (id, qty) VALUES (\${payload.id}, \${payload.qty})\`;
      return { added: payload.id };
    }),
};
`,
      );

      const env = await createEditorTestHost(tmp);
      const { url, token, stop } = await openEditor(env.host, 0);
      const { origin } = new URL(url);
      const headers = {
        Origin: origin,
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      };
      try {
        const rpcRes = await fetch(`${origin}/_sandbox/rpc`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            tag: "AddItem",
            payload: { id: "potion", qty: 3 },
            timelineEpoch: 0,
          }),
        });
        expect(rpcRes.status).toBe(200);
        const rpcBody = (await rpcRes.json()) as { ok: boolean; value: { added: string } };
        expect(rpcBody.ok).toBe(true);
        expect(rpcBody.value).toEqual({ added: "potion" });

        const capRes = await fetch(`${origin}/_sandbox/ctl`, {
          method: "POST",
          headers,
          body: JSON.stringify({ _tag: "CaptureCheckpoint", step: 1, epoch: 0 }),
        });
        expect(capRes.status).toBe(200);
        const capBody = (await capRes.json()) as { dbCheckpointId: number };

        const inspectRes = await fetch(`${origin}/_sandbox/ctl`, {
          method: "POST",
          headers,
          body: JSON.stringify({ _tag: "InspectStep", dbCheckpointId: capBody.dbCheckpointId }),
        });
        expect(inspectRes.status).toBe(200);
        const inspectBody = (await inspectRes.json()) as {
          _tag: string;
          sqlite: {
            tables: readonly {
              name: string;
              rows: readonly { key: string; values: Record<string, unknown> }[];
            }[];
          };
        };
        const itemsTable = inspectBody.sqlite.tables.find((t) => t.name === "items");
        expect(itemsTable).toBeDefined();
        expect(itemsTable?.rows.map((r) => r.values)).toEqual([{ id: "potion", qty: 3 }]);
      } finally {
        await stop?.();
        await env.dispose();
      }
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  test("sandboxServer.control() validates and mutates currentEpoch strictly inside controlSem (interrupted/invalid queued control never corrupts epoch)", async () => {
    const scope = Effect.runSync(Scope.make());
    const slowEntered = Effect.runSync(Deferred.make<void>());
    const releaseSlow = Effect.runSync(Deferred.make<void>());

    const server = await Effect.runPromise(
      createSandboxServer({
        handlers: {
          Slow: () =>
            Effect.gen(function* () {
              yield* Deferred.succeed(slowEntered, undefined);
              yield* Effect.never;
            }).pipe(Effect.onInterrupt(() => Deferred.await(releaseSlow))),
        },
      }).pipe(Scope.provide(scope)),
    );

    try {
      const baseCap = await Effect.runPromise(
        server.control({ _tag: "CaptureCheckpoint", step: 0, epoch: 0 }),
      );
      const baseId = baseCap._tag === "CaptureCheckpoint" ? baseCap.dbCheckpointId : -1;

      // Start an epoch-0 RPC whose finalizer blocks so RestoreCheckpoint(epoch=1) holds controlSem.
      const slowFiber = Effect.runFork(
        server.dispatchRpc({ tag: "Slow", payload: {}, timelineEpoch: 0 }),
      );
      await Effect.runPromise(Deferred.await(slowEntered));

      const firstRestore = Effect.runFork(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: baseId, nextEpoch: 1 }),
      );
      await Bun.sleep(15);
      expect(server.currentEpoch()).toBe(1);

      // Queue an invalid RestoreCheckpoint(epoch=5, unknown checkpoint) AND an interrupted RestoreCheckpoint(epoch=6) behind controlSem.
      const badRestore = Effect.runFork(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: 9999, nextEpoch: 5 }),
      );
      const interruptedRestore = Effect.runFork(
        server.control({ _tag: "RestoreCheckpoint", dbCheckpointId: baseId, nextEpoch: 6 }),
      );
      await Bun.sleep(15);
      // Neither queued call may advance currentEpoch before acquiring controlSem!
      expect(server.currentEpoch()).toBe(1);

      // Interrupt the queued restore before releasing controlSem.
      await Effect.runPromise(Fiber.interrupt(interruptedRestore));
      expect(server.currentEpoch()).toBe(1);

      // Release the first restore's finalizer; badRestore fails with UnknownCheckpointError leaving epoch=1 intact.
      await Effect.runPromise(Deferred.succeed(releaseSlow, undefined));
      await Effect.runPromise(Fiber.await(slowFiber));
      const firstExit = await Effect.runPromise(Fiber.await(firstRestore));
      expect(Exit.isSuccess(firstExit)).toBe(true);
      const badExit = await Effect.runPromise(Fiber.await(badRestore));
      expect(Exit.isFailure(badExit)).toBe(true);
      expect(server.currentEpoch()).toBe(1);
    } finally {
      await Effect.runPromise(Scope.close(scope, Effect.void as never));
    }
  });
});
