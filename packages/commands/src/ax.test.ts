import { describe, expect, test } from "bun:test";
import { defineComponent, f64, u32 } from "@takten/ecs";
import { ComponentRegistry, entitiesOf, parseDocument } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { Effect } from "effect";

import { CommandError, EditSession, type ProjectDisk } from "./index";

const Stats = defineComponent("Stats", { hp: f64(100), coins: u32(0) });
const Look = defineComponent("Look", { texture: u32(0) });

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(Stats)
  .register(Look, { fields: { texture: { asset: "texture", inSteps: false } } });

const ROOM = "scenes/room.scene";

function makeSession(extraOptions?: {
  readonly disk?: ProjectDisk;
  readonly maxIdempotencyEntries?: number;
}) {
  const doc = parseDocument(
    JSON.stringify({
      entities: {
        hero: {
          Transform2D: { x: 10, y: 20 },
          Stats: { hp: 100, coins: 50 },
        },
      },
    }),
    ROOM,
    registry,
  );
  return new EditSession({
    registry,
    documents: new Map([[ROOM, doc]]),
    ...extraOptions,
  });
}

describe("@takten/commands AX: dryRun and idempotencyKey", () => {
  test("dryRun validates preconditions and returns entity/component diff without mutating draft or history", () => {
    const session = makeSession();
    const beforeDoc = session.documents.get(ROOM);

    const report = session.dryRun(
      "entity.create",
      {
        file: ROOM,
        entity: "slime",
        components: {
          Transform2D: { x: 100, y: 200 },
          Stats: { hp: 40 },
        },
      },
      "agent:1",
    );

    expect(report.changed).toBe(true);
    expect(report.affectedFiles).toEqual([ROOM]);
    expect(report.moves).toEqual([]);
    expect(report.ops.length).toBeGreaterThan(0);
    expect(report.entities).toEqual([
      {
        file: ROOM,
        entity: "slime",
        action: "created",
        components: ["Stats", "Transform2D"],
        paths: ["/entities/slime"],
      },
    ]);

    // Session state, history, log, and undo stacks remain completely untouched.
    expect(session.documents.get(ROOM)).toBe(beforeDoc);
    expect(Object.keys(entitiesOf(session.documents.get(ROOM)!))).toEqual(["hero"]);
    expect(session.history).toHaveLength(0);
    expect(session.log).toHaveLength(0);
    expect(session.canUndo("agent:1")).toBe(false);

    // Invalid command input fails explicitly in dryRun as well.
    expect(() =>
      session.dryRun(
        "component.set",
        { file: ROOM, entity: "missing", component: "Stats", fields: { hp: 10 } },
        "agent:1",
      ),
    ).toThrow(CommandError);
    expect(session.history).toHaveLength(0);
  });

  test("dryRunBatch previews multi-command edits against intermediate state and never mutates session or disk", () => {
    const movedOnDisk: Array<{ from: string; to: string }> = [];
    const disk: ProjectDisk = {
      list: () => [ROOM, "assets/slime.png"],
      unsaved: () => new Set(),
      saved: () => ({ documents: new Map(), data: new Map() }),
      version: () => "v1",
      isOther: (_from, to) => to !== "assets/slime.png" && [ROOM, "assets/slime.png"].includes(to),
      rename: (from, to) => movedOnDisk.push({ from, to }),
      mkdir: () => {},
      removeEmptyFolder: () => {},
    };
    const session = makeSession({ disk });

    const batchReport = session.dryRunBatch(
      [
        {
          name: "entity.create",
          input: { file: ROOM, entity: "slime", components: { Transform2D: { x: 5 } } },
        },
        {
          name: "component.set",
          input: {
            file: ROOM,
            entity: "hero",
            component: "Stats",
            fields: { coins: 75 },
          },
        },
      ],
      "agent:1",
    );

    expect(batchReport.changed).toBe(true);
    expect(batchReport.entities).toEqual([
      {
        file: ROOM,
        entity: "hero",
        action: "updated",
        components: ["Stats"],
        paths: ["/entities/hero/Stats/coins"],
      },
      {
        file: ROOM,
        entity: "slime",
        action: "created",
        components: ["Transform2D"],
        paths: ["/entities/slime"],
      },
    ]);
    expect(Object.keys(entitiesOf(session.documents.get(ROOM)!))).toEqual(["hero"]);
    expect(entitiesOf(session.documents.get(ROOM)!)["hero"]).not.toHaveProperty("Stats.coins", 75);
    expect(session.history).toHaveLength(0);

    // File commands preview without touching disk.
    const fileReport = session.dryRun(
      "asset.rename",
      { from: "assets/slime.png", to: "assets/foes/slime.png" },
      "agent:1",
    );
    expect(fileReport.changed).toBe(true);
    expect(fileReport.moves).toEqual([{ from: "assets/slime.png", to: "assets/foes/slime.png" }]);
    expect(movedOnDisk).toEqual([]);

    // Mixed file command in batch is explicitly refused with NOT_ALLOWED.
    let mixedErr: unknown;
    try {
      session.dryRunBatch(
        [
          { name: "asset.rename", input: { from: "assets/slime.png", to: "assets/b.png" } },
          { name: "entity.create", input: { file: ROOM, entity: "extra" } },
        ],
        "agent:1",
      );
    } catch (error) {
      mixedErr = error;
    }
    expect(mixedErr).toBeInstanceOf(CommandError);
    expect((mixedErr as CommandError).code).toBe("NOT_ALLOWED");
  });

  test("idempotencyKey deduplicates identical retries (including key-reordered inputs) and rejects conflicting payloads", async () => {
    const session = makeSession();

    const first = session.run(
      "entity.create",
      { file: ROOM, entity: "slime", components: { Stats: { hp: 30, coins: 10 } } },
      "agent:1",
      { idempotencyKey: "create-slime-1" },
    );
    expect(first).not.toBeNull();
    expect(session.history).toHaveLength(1);
    expect(Object.keys(entitiesOf(session.documents.get(ROOM)!))).toEqual(["hero", "slime"]);

    // Replay with the same idempotencyKey and canonically identical payload (different key order) does not duplicate or error.
    const replay = session.run(
      "entity.create",
      { entity: "slime", components: { Stats: { coins: 10, hp: 30 } }, file: ROOM },
      "agent:1",
      { idempotencyKey: "create-slime-1" },
    );
    expect(replay).toBe(first);
    expect(session.history).toHaveLength(1);
    expect(Object.keys(entitiesOf(session.documents.get(ROOM)!))).toEqual(["hero", "slime"]);

    // Dry-run of an already-recorded idempotencyKey reports replay: true and changed: false.
    const dryReplay = session.dryRun(
      "entity.create",
      { file: ROOM, entity: "slime", components: { Stats: { hp: 30, coins: 10 } } },
      "agent:1",
      { idempotencyKey: "create-slime-1" },
    );
    expect(dryReplay.replay).toBe(true);
    expect(dryReplay.changed).toBe(false);

    // Reusing the same idempotencyKey with different payload explicitly fails with CONFLICT.
    let conflictErr: unknown;
    try {
      session.run(
        "entity.create",
        { file: ROOM, entity: "goblin", components: { Stats: { hp: 50 } } },
        "agent:1",
        { idempotencyKey: "create-slime-1" },
      );
    } catch (error) {
      conflictErr = error;
    }
    expect(conflictErr).toBeInstanceOf(CommandError);
    expect((conflictErr as CommandError).code).toBe("CONFLICT");
    expect(Object.keys(entitiesOf(session.documents.get(ROOM)!))).toEqual(["hero", "slime"]);

    // Reusing the same idempotencyKey with a different command name also fails with CONFLICT.
    const effectConflict = await Effect.runPromise(
      Effect.flip(
        session.runEffect(
          "component.set",
          { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 99 } },
          "agent:1",
          { idempotencyKey: "create-slime-1" },
        ),
      ),
    );
    expect(effectConflict.code).toBe("CONFLICT");

    // Failed execution must NOT poison an unused idempotencyKey.
    expect(() =>
      session.run(
        "component.set",
        { file: ROOM, entity: "missing", component: "Stats", fields: { coins: 1 } },
        "agent:1",
        { idempotencyKey: "retry-after-fix" },
      ),
    ).toThrow(CommandError);

    const fixed = session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 25 } },
      "agent:1",
      { idempotencyKey: "retry-after-fix" },
    );
    expect(fixed).not.toBeNull();
    expect(session.history).toHaveLength(2);

    // Batch execution with idempotencyKey deduplicates and rejects conflicting payloads.
    const batchEntry = session.runBatch(
      [
        {
          name: "component.set",
          input: { file: ROOM, entity: "hero", component: "Stats", fields: { hp: 80 } },
        },
      ],
      "agent:1",
      { label: "Damage", idempotencyKey: "batch-dmg-1" },
    );
    expect(batchEntry).not.toBeNull();
    expect(session.history).toHaveLength(3);
    expect(
      session.runBatch(
        [
          {
            name: "component.set",
            input: { file: ROOM, entity: "hero", component: "Stats", fields: { hp: 80 } },
          },
        ],
        "agent:1",
        { label: "Damage", idempotencyKey: "batch-dmg-1" },
      ),
    ).toBe(batchEntry);
    expect(session.history).toHaveLength(3);

    // Empty idempotencyKey is rejected explicitly.
    expect(() =>
      session.run(
        "component.set",
        { file: ROOM, entity: "hero", component: "Stats", fields: { hp: 70 } },
        "agent:1",
        { idempotencyKey: "   " },
      ),
    ).toThrow(CommandError);
  });

  test("idempotency ledger stays bounded by maxIdempotencyEntries", () => {
    const session = makeSession({ maxIdempotencyEntries: 2 });

    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 2 } },
      "agent:1",
      { idempotencyKey: "k2" },
    );
    // Touch k1 so k2 becomes the oldest LRU entry.
    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    // Insert k3 -> evicts k2, keeps k1.
    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 3 } },
      "agent:1",
      { idempotencyKey: "k3" },
    );

    // k1 is still remembered -> conflict on different payload!
    expect(() =>
      session.run(
        "component.set",
        { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 999 } },
        "agent:1",
        { idempotencyKey: "k1" },
      ),
    ).toThrow(CommandError);

    // k2 was evicted -> can be used cleanly now without conflict!
    const reused = session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 4 } },
      "agent:1",
      { idempotencyKey: "k2" },
    );
    expect(reused).not.toBeNull();
  });

  test("dryRun, dryRunBatch, and prepareRun do not mutate idempotency LRU order", () => {
    const session = makeSession({ maxIdempotencyEntries: 2 });

    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 2 } },
      "agent:1",
      { idempotencyKey: "k2" },
    );

    // Non-destructive inspection via dryRun / dryRunBatch / prepareRun must NOT refresh k1's LRU slot.
    const dry = session.dryRun(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    expect(dry.replay).toBe(true);

    const dryBatch = session.dryRunBatch(
      [
        {
          name: "component.set",
          input: { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
        },
      ],
      "agent:1",
      { idempotencyKey: "k1" },
    );
    expect(dryBatch.replay).toBe(true);

    const prepared = session.prepareRun(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 1 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    expect(prepared).toBeDefined();

    // Inserting k3 should evict k1 (the oldest executed key) and retain k2.
    session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 3 } },
      "agent:1",
      { idempotencyKey: "k3" },
    );

    expect(() =>
      session.run(
        "component.set",
        { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 999 } },
        "agent:1",
        { idempotencyKey: "k2" },
      ),
    ).toThrow(CommandError);

    const reused = session.run(
      "component.set",
      { file: ROOM, entity: "hero", component: "Stats", fields: { coins: 4 } },
      "agent:1",
      { idempotencyKey: "k1" },
    );
    expect(reused).not.toBeNull();
  });

  test("dryRunBatch([]) rejects empty batch with INVALID_INPUT matching runBatch([])", () => {
    const session = makeSession();
    let dryErr: unknown;
    try {
      session.dryRunBatch([], "agent:1");
    } catch (error) {
      dryErr = error;
    }
    expect(dryErr).toBeInstanceOf(CommandError);
    expect((dryErr as CommandError).code).toBe("INVALID_INPUT");

    let runErr: unknown;
    try {
      session.runBatch([], "agent:1");
    } catch (error) {
      runErr = error;
    }
    expect(runErr).toBeInstanceOf(CommandError);
    expect((runErr as CommandError).code).toBe("INVALID_INPUT");
  });

  test("dryRun includes diskMoves paths in affectedFiles", () => {
    const disk: ProjectDisk = {
      list: () => ["scenes/Room.scene"],
      unsaved: () => new Set(),
      saved: () => ({ documents: new Map(), data: new Map() }),
      version: () => "v1",
      isOther: () => false,
      diskPathOf: (path) => (path === ROOM ? "scenes/Room.scene" : path),
      rename: () => {},
      mkdir: () => {},
      removeEmptyFolder: () => {},
    };
    const session = makeSession({ disk });

    const report = session.dryRun(
      "asset.rename",
      { from: "scenes/Room.scene", to: "scenes/hall.scene" },
      "agent:1",
    );
    expect(report.moves).toEqual([{ from: ROOM, to: "scenes/hall.scene" }]);
    expect(report.diskMoves).toEqual([{ from: "scenes/Room.scene", to: "scenes/hall.scene" }]);
    expect(report.affectedFiles).toContain("scenes/Room.scene");
    expect(report.affectedFiles).toContain(ROOM);
    expect(report.affectedFiles).toContain("scenes/hall.scene");
  });
});
