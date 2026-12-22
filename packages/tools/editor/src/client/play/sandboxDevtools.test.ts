import {
  createSandboxStorage,
  WECHAT_MAX_ITEM_BYTES,
  WECHAT_WARNING_ITEM_BYTES,
} from "@takten/platform";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { describe, expect, test } from "bun:test";
import { Effect, Schema } from "effect";

import {
  FakeServicesControl,
  Login,
  Payment,
  RewardedAd,
  Share,
  defineSave,
  fakeServices,
  writeSave,
} from "./sandboxDeps";
import { createLiveDevGuard, type NetworkCallRecord } from "./liveDevGuard";
import {
  PLATFORM_CONTRACT_MATRIX,
  applyContractOutcomePreset,
  buildVirtualRpcOverrides,
  createSandboxDbBridge,
  inspectPlatformServices,
  inspectSandboxDbCache,
  inspectSandboxNetwork,
  inspectSandboxStorage,
  snapshotOutcomeDefaults,
  type NetworkEndpointRule,
} from "./sandboxDevtools";

describe("Sandbox DevTools Tab 1: Virtual Storage & Save", () => {
  test("inspects DualRecord pairs using @takten/save inspectSave & diffSaves and flags 800 KiB / 1 MiB byte quotas", async () => {
    const Run = defineSave("run", 1, Schema.Struct({ level: Schema.Int, coins: Schema.Int }));
    const storage = createSandboxStorage();

    const save0 = writeSave(Run, { level: 2, coins: 10 }, { time: 1000 });
    const save1 = writeSave(Run, { level: 5, coins: 90 }, { time: 2000 });
    const warnPayload = "a".repeat(WECHAT_WARNING_ITEM_BYTES);
    const smallPayload = "ok";

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* storage.set("device/run/0", save0);
        yield* storage.set("device/run/1", save1);
        yield* storage.set("near-limit", warnPayload);
        yield* storage.set("small", smallPayload);
      }),
    );

    const view = inspectSandboxStorage(storage, [Run as never]);
    expect(view.items.find((i) => i.key === "near-limit")?.severity).toBe("warn");
    expect(view.items.find((i) => i.key === "small")?.severity).toBe("ok");
    expect(view.items.find((i) => i.key === "device/run/0")?.inspection?.intact).toBe(true);
    expect(view.items.find((i) => i.key === "device/run/1")?.inspection?.save).toBe("run");

    const [dual] = view.dualRecords;
    expect(dual?.prefix).toBe("device/run");
    expect(dual?.diffs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ path: "level", before: 2, after: 5 }),
        expect.objectContaining({ path: "coins", before: 10, after: 90 }),
      ]),
    );

    // >1 MiB item exceeds WeChat single-item quota cleanly with red severity classification.
    await expect(
      Effect.runPromise(storage.set("too-big", "x".repeat(WECHAT_MAX_ITEM_BYTES + 1))),
    ).rejects.toThrow(/1048576|quota|exceeded/i);

    storage.injectQuotaFull(true);
    storage.injectNextHalfWrite(0);
    const faultView = inspectSandboxStorage(storage);
    expect(faultView.faults.quotaFull).toBe(true);
    expect(faultView.faults.halfWriteArmed).toBe(true);

    storage.clearFaults();
    storage.reset();
    expect(inspectSandboxStorage(storage).items).toEqual([]);
  });
});

describe("Sandbox DevTools Tab 4: Platform Services Simulator", () => {
  test("covers all 15 contracts and applies typed cancelled / timed_out / error / success outcome presets", async () => {
    expect(PLATFORM_CONTRACT_MATRIX).toHaveLength(15);
    const builder = createApp().use(fakeServices());
    const app = buildTestApp(builder);
    const controller = app.get(FakeServicesControl);
    const defaults = snapshotOutcomeDefaults(controller);
    const providedKeys = new Set(app.providedContracts().map((p) => p.service.key));

    // Apply negative outcome presets on Login, Share, Payment, RewardedAd.
    applyContractOutcomePreset(controller, defaults, "Login", "cancelled");
    applyContractOutcomePreset(controller, defaults, "Share", "timed_out");
    applyContractOutcomePreset(controller, defaults, "Payment", "cancelled");
    applyContractOutcomePreset(controller, defaults, "RewardedAd", "error");

    const loginExit = await Effect.runPromise(Effect.result(app.get(Login).login()));
    expect(loginExit._tag).toBe("Failure");
    if (loginExit._tag === "Failure") {
      expect(loginExit.failure.reason._tag).toBe("Denied");
    }

    const shareExit = await Effect.runPromise(Effect.result(app.get(Share).share({ title: "Hi" })));
    expect(shareExit._tag).toBe("Failure");
    if (shareExit._tag === "Failure") {
      expect(shareExit.failure.reason._tag).toBe("TimedOut");
    }

    const payExit = await Effect.runPromise(
      Effect.result(app.get(Payment).pay({ orderId: "order-1", quantity: 1 })),
    );
    expect(payExit._tag).toBe("Failure");
    if (payExit._tag === "Failure") {
      expect(payExit.failure.reason._tag).toBe("Cancelled");
    }

    const adExit = await Effect.runPromise(Effect.result(app.get(RewardedAd).show("revive")));
    expect(adExit._tag).toBe("Failure");
    if (adExit._tag === "Failure") {
      expect(adExit.failure.reason._tag).toBe("HostFailure");
    }

    // Restore Login preset to success and re-call.
    applyContractOutcomePreset(controller, defaults, "Login", "success");
    const okLogin = await Effect.runPromise(app.get(Login).login());
    expect(okLogin.code).toBeTruthy();

    controller.enter({ scene: "1004" });
    controller.finishUpdate();
    controller.setDouyinSidebar(false);

    const view = inspectPlatformServices(controller, providedKeys, {
      Login: "success",
      Share: "timed_out",
      Payment: "cancelled",
      RewardedAd: "error",
    });
    expect(view.contracts).toHaveLength(15);
    expect(view.contracts.every((c) => c.available)).toBe(true);
    expect(view.contracts.find((c) => c.id === "Login")?.callCount).toBe(2);
    expect(view.contracts.find((c) => c.id === "Entry")?.summary).toBe("scene 1004");
    expect(view.contracts.find((c) => c.id === "Updates")?.summary).toBe("update: ready");
    // Defect #4: read nested douyin.hasSidebar & wechat.recorderState accurately (on AND off).
    expect(view.contracts.find((c) => c.id === "DouyinServices")?.summary).toBe("sidebar: off");
    controller.setDouyinSidebar(true);
    const toggledOn = inspectPlatformServices(controller, providedKeys, {});
    expect(toggledOn.contracts.find((c) => c.id === "DouyinServices")?.summary).toBe("sidebar: on");
    expect(toggledOn.contracts.find((c) => c.id === "WechatServices")?.summary).toBe("rec: idle");
    expect(view.recentCalls.length).toBeGreaterThanOrEqual(5);
  });
});

describe("Sandbox DevTools Tab 2: Virtual RPC & Network", () => {
  test("anchors Unary/Stream/HttpApi/RoomPacket calls to stepIndex, builds VirtualRpcOverrides, and supports Live Dev idempotencyKey replay", async () => {
    let step = 40;
    const guard = createLiveDevGuard({
      initialState: { mode: "live-dev", sync: "live-attached" },
      currentStep: () => step,
      currentEpoch: () => 1,
    });

    guard.recordCall({
      stepIndex: 40,
      channel: "Unary",
      tag: "ClaimReward",
      payload: { questId: "q1", idempotencyKey: "idem-40" },
      response: { coins: 100 },
      ok: true,
      dryRun: false,
      durationMs: 4.2,
      sqlDurationMs: 1.5,
      idempotencyKey: "idem-40",
    });
    guard.recordCall({
      stepIndex: 40,
      channel: "Stream",
      tag: "RoomEvents",
      payload: { room: "r1" },
      response: { chunks: 2 },
      ok: true,
      dryRun: false,
      durationMs: 12.0,
    });
    step = 80;
    guard.recordCall({
      stepIndex: 80,
      channel: "HttpApi",
      tag: "POST /api/shop/buy",
      method: "POST",
      payload: { item: "potion" },
      ok: false,
      dryRun: false,
      durationMs: 3.1,
      errorTag: "InsufficientCoinsError",
      errorMessage: "not enough coins",
    });
    guard.recordCall({
      stepIndex: 80,
      channel: "RoomPacket",
      tag: "MoveInput",
      payload: { dx: 1 },
      ok: true,
      dryRun: false,
      durationMs: 0.4,
    });

    // Anchored at step 40 -> marks step 40 rows as atCurrentStep, step 80 as future
    const view40 = inspectSandboxNetwork(guard.records(), [], 40, "all");
    expect(view40.calls).toHaveLength(4);
    expect(view40.calls.filter((c) => c.atCurrentStep).map((c) => c.tag)).toEqual([
      "ClaimReward",
      "RoomEvents",
    ]);
    expect(view40.calls.find((c) => c.tag === "POST /api/shop/buy")?.isFutureStep).toBe(true);
    expect(view40.calls.find((c) => c.tag === "ClaimReward")?.sqlDurationMs).toBe(1.5);
    expect(view40.calls.find((c) => c.tag === "POST /api/shop/buy")?.errorTag).toBe(
      "InsufficientCoinsError",
    );

    // Current-step filter shows only step 80 calls when step === 80
    const view80Only = inspectSandboxNetwork(guard.records(), [], 80, "current-step");
    expect(view80Only.calls).toHaveLength(2);

    // Endpoint rule builder creates VirtualRpcOverrides for value & tagged error + delayMs
    const rules: NetworkEndpointRule[] = [
      {
        tag: "ClaimReward",
        mode: "value",
        delayMs: 25,
        valueJson: '{"coins":999}',
      },
      {
        tag: "SpendCoins",
        mode: "error",
        delayMs: 10,
        errorTag: "InsufficientCoinsError",
        errorMessage: "forced",
      },
    ];
    const overrides = buildVirtualRpcOverrides(rules);
    expect(overrides.ClaimReward).toEqual({
      _tag: "value",
      value: { coins: 999 },
      delayMs: 25,
    });
    expect(overrides.SpendCoins?._tag).toBe("error");
    expect(overrides.SpendCoins?.delayMs).toBe(10);
    expect((overrides.SpendCoins as { error?: { _tag?: string } }).error?._tag).toBe(
      "InsufficientCoinsError",
    );

    const record40: NetworkCallRecord | undefined = guard.records()[0];
    expect(record40?.idempotencyKey).toBe("idem-40");
  });
});

describe("Sandbox DevTools Tab 3: Virtual DB & Cache", () => {
  test("bridges /_sandbox/ctl step->checkpoint sync and highlights added/modified/removed SQLite rows, KV TTL, locks, leaderboards & ObjectStore diffs", async () => {
    const ctlCalls: unknown[] = [];
    const bridge = createSandboxDbBridge({
      postControl: async (cmd) => {
        ctlCalls.push(cmd);
        if (cmd._tag === "ResetRun") {
          return {
            _tag: "ResetRun",
            runId: cmd.runId,
            seed: cmd.seed,
            epoch: cmd.epoch,
            dbCheckpointId: 1,
          };
        }
        if (cmd._tag === "CaptureCheckpoint") {
          return {
            _tag: "CaptureCheckpoint",
            dbCheckpointId: cmd.step === 0 ? 1 : 2,
            step: cmd.step,
            epoch: cmd.epoch,
            deduplicated: false,
            serializeCount: 2,
          };
        }
        if (cmd._tag === "RestoreCheckpoint") {
          return {
            _tag: "RestoreCheckpoint",
            dbCheckpointId: cmd.dbCheckpointId,
            nextEpoch: cmd.nextEpoch,
            interruptedCount: 0,
          };
        }
        return {
          _tag: "InspectStep",
          dbCheckpointId: cmd.dbCheckpointId,
          ...(cmd.prevCheckpointId !== undefined ? { prevCheckpointId: cmd.prevCheckpointId } : {}),
          step: cmd.dbCheckpointId === 1 ? 0 : 40,
          sqlite: {
            tables: [
              {
                name: "ledger_accounts",
                columns: ["account_id", "balance"],
                primaryKey: ["account_id"],
                rows: [
                  { key: '"treasury"', values: { account_id: "treasury", balance: -100 } },
                  { key: '"player:1"', values: { account_id: "player:1", balance: 100 } },
                  { key: '"bonus"', values: { account_id: "bonus", balance: 50 } },
                ],
                totalRows: 3,
                truncated: false,
              },
            ],
            diffs: [
              {
                table: "ledger_accounts",
                added: [{ key: '"bonus"', row: { account_id: "bonus", balance: 50 } }],
                modified: [
                  {
                    key: '"player:1"',
                    before: { account_id: "player:1", balance: 0 },
                    after: { account_id: "player:1", balance: 100 },
                    changedColumns: ["balance"],
                  },
                ],
                removed: [{ key: '"old_acct"', row: { account_id: "old_acct", balance: 0 } }],
              },
            ],
            truncated: false,
          },
          cache: {
            kv: [{ key: "session:1", value: "active", remainingTtlMs: 4200 }],
            locks: [{ key: "lock:claim", token: "mem_lock_1", remainingTtlMs: 3000 }],
            leaderboards: [
              { board: "coins", entries: [{ member: "player:1", score: 100, rank: 1 }] },
            ],
          },
          objectStore: {
            entries: [
              {
                key: "receipts/r1.json",
                sha256: "abc123def456",
                etag: '"abc123"',
                byteLength: 24,
                contentType: "application/json",
                updatedAtMs: 1000,
              },
            ],
            uniqueBlobCount: 1,
            totalLogicalBytes: 24,
            totalDeduplicatedBytes: 24,
            diff: {
              added: [
                {
                  key: "receipts/r1.json",
                  sha256: "abc123def456",
                  etag: '"abc123"',
                  byteLength: 24,
                  contentType: "application/json",
                  updatedAtMs: 1000,
                },
              ],
              removed: [],
              modified: [],
            },
          },
        };
      },
    });

    await bridge.resetRun("run-1", 1, 0);
    await bridge.captureStep(40, 0);
    expect(bridge.checkpointForStep(0)).toBe(1);
    expect(bridge.checkpointForStep(40)).toBe(2);

    const inspected = await bridge.inspectStep(40);
    expect(inspected?.dbCheckpointId).toBe(2);

    const view = inspectSandboxDbCache(inspected!);
    expect(view.tables).toHaveLength(1);
    expect(view.tables[0]?.rows.find((r) => r.key === '"bonus"')?.diffStatus).toBe("added");
    expect(view.tables[0]?.rows.find((r) => r.key === '"player:1"')?.diffStatus).toBe("modified");
    expect(view.tables[0]?.removedRows).toHaveLength(1);
    expect(view.kv[0]?.remainingTtlMs).toBe(4200);
    expect(view.locks[0]?.token).toBe("mem_lock_1");
    expect(view.leaderboards[0]?.entries[0]?.score).toBe(100);
    expect(view.blobs[0]?.diffStatus).toBe("added");

    // Seeking back to step 0 sends RestoreCheckpoint with nextEpoch!
    await bridge.restoreForSeek(0, 2);
    expect(ctlCalls).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ _tag: "RestoreCheckpoint", dbCheckpointId: 1, nextEpoch: 2 }),
      ]),
    );
  });

  test("Must Fix #5 (client): cache-hit inspectStep triggers onSnapshot, scrubbing keeps later checkpoints until the game branches, and inspectCache is LRU-bounded", async () => {
    const snapshotsSeen: number[] = [];
    const inspectCalls: { dbCheckpointId: number; prevCheckpointId?: number }[] = [];
    const restoreCalls: number[] = [];
    let nextCp = 1;

    const bridge = createSandboxDbBridge({
      maxCacheEntries: 2,
      onSnapshot: (snap) => snapshotsSeen.push(snap.dbCheckpointId),
      postControl: async (cmd) => {
        if (cmd._tag === "ResetRun") {
          nextCp = 1;
          return {
            _tag: "ResetRun",
            runId: cmd.runId,
            seed: cmd.seed,
            epoch: cmd.epoch,
            dbCheckpointId: nextCp++,
          };
        }
        if (cmd._tag === "CaptureCheckpoint") {
          return {
            _tag: "CaptureCheckpoint",
            dbCheckpointId: nextCp++,
            step: cmd.step,
            epoch: cmd.epoch,
            deduplicated: false,
            serializeCount: nextCp,
          };
        }
        if (cmd._tag === "RestoreCheckpoint") {
          restoreCalls.push(cmd.dbCheckpointId);
          return {
            _tag: "RestoreCheckpoint",
            dbCheckpointId: cmd.dbCheckpointId,
            nextEpoch: cmd.nextEpoch,
            interruptedCount: 0,
          };
        }
        inspectCalls.push({
          dbCheckpointId: cmd.dbCheckpointId,
          ...(cmd.prevCheckpointId !== undefined ? { prevCheckpointId: cmd.prevCheckpointId } : {}),
        });
        return {
          _tag: "InspectStep",
          dbCheckpointId: cmd.dbCheckpointId,
          ...(cmd.prevCheckpointId !== undefined ? { prevCheckpointId: cmd.prevCheckpointId } : {}),
          step: cmd.dbCheckpointId * 10,
          sqlite: { tables: [], diffs: [], truncated: false },
          cache: { kv: [], locks: [], leaderboards: [] },
          objectStore: {
            entries: [],
            uniqueBlobCount: 0,
            totalLogicalBytes: 0,
            totalDeduplicatedBytes: 0,
            diff: { added: [], removed: [], modified: [] },
          },
        };
      },
    });

    await bridge.resetRun("r1", 1, 0); // cp 1 at step 0
    await bridge.captureStep(40, 0); // cp 2 at step 40 (prev = 1)
    await bridge.captureStep(80, 0); // cp 3 at step 80 (prev = 2)

    await bridge.inspectStep(0); // miss -> cp 1
    await bridge.inspectStep(40); // miss -> cp 2
    // Cache hit for step 0 MUST still invoke onSnapshot when latest !== cached!
    await bridge.inspectStep(0);
    expect(snapshotsSeen).toEqual([1, 2, 1]);

    // LRU bounded to 2 entries: inspecting step 80 evicts least recently used (step 40 / cp 2),
    // so inspecting step 40 again issues a fresh InspectStep request instead of hitting unbounded cache.
    await bridge.inspectStep(80); // evicts cp 2
    const countBeforeReinspect40 = inspectCalls.length;
    await bridge.inspectStep(40);
    expect(inspectCalls.length).toBe(countBeforeReinspect40 + 1);

    // Scrubbing is a view: back to step 0 and forward again shows what was captured at 40 and 80.
    await bridge.restoreForSeek(0, 2);
    expect([bridge.checkpointForStep(40), bridge.checkpointForStep(80)]).toEqual([2, 3]);
    await bridge.restoreForSeek(80, 3);
    expect(restoreCalls.at(-1)).toBe(3);

    // Resuming from step 0 discards that future. A fork on step 20 (cp 4) then follows cp 1, NOT cp 3!
    await bridge.restoreForSeek(0, 4);
    bridge.beginAttempt();
    bridge.discardAfter(0);
    expect(bridge.checkpointForStep(80)).toBe(1);
    bridge.returnToOriginal();
    expect([bridge.checkpointForStep(40), bridge.checkpointForStep(80)]).toEqual([2, 3]);
    bridge.discardAfter(0);
    expect([bridge.checkpointForStep(40), bridge.checkpointForStep(80)]).toEqual([1, 1]);
    await bridge.captureStep(20, 4); // cp 4
    await bridge.inspectStep(20);
    const callFor20 = inspectCalls.find((c) => c.dbCheckpointId === 4);
    expect(callFor20?.prevCheckpointId).toBe(1);
  });
  test("what the devtools show is the answer to the last question, also when an earlier one is answered later", async () => {
    const waiting = new Map<number, () => void>();
    const inspect = (dbCheckpointId: number) => ({
      _tag: "InspectStep" as const,
      dbCheckpointId,
      step: dbCheckpointId * 10,
      sqlite: { tables: [], diffs: [], truncated: false },
      cache: { kv: [], locks: [], leaderboards: [] },
      objectStore: {
        entries: [],
        uniqueBlobCount: 0,
        totalLogicalBytes: 0,
        totalDeduplicatedBytes: 0,
        diff: { added: [], removed: [], modified: [] },
      },
    });
    let nextCp = 1;
    const bridge = createSandboxDbBridge({
      postControl: async (cmd) => {
        if (cmd._tag === "ResetRun") {
          return { ...cmd, dbCheckpointId: nextCp++ };
        }
        if (cmd._tag === "CaptureCheckpoint") {
          return { ...cmd, dbCheckpointId: nextCp++, deduplicated: false, serializeCount: nextCp };
        }
        if (cmd._tag === "RestoreCheckpoint") return { ...cmd, interruptedCount: 0 };
        await new Promise<void>((resolve) => waiting.set(cmd.dbCheckpointId, resolve));
        return inspect(cmd.dbCheckpointId);
      },
    });
    await bridge.resetRun("r1", 1, 0);
    await bridge.captureStep(40, 0);

    const earlier = bridge.inspectStep(40);
    const later = bridge.inspectStep(0);
    waiting.get(1)?.();
    await later;
    waiting.get(2)?.();
    await earlier;
    expect(bridge.latestSnapshot()?.dbCheckpointId).toBe(1);
  });
});
