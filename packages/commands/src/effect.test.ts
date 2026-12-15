import { describe, expect, test } from "bun:test";
import { defineComponent, u32 } from "@takten/ecs";
import { ComponentRegistry, DocumentError, entitiesOf, parseDocument } from "@takten/scene";
import { Cause, Effect, Exit, Schema } from "effect";

import {
  CommandError,
  decodeCommandInputEffect,
  defineCommand,
  diffDocument,
  EditSession,
  planRefEditsEffect,
  type DataKind,
  type DataRoot,
  type DataValue,
} from "./index";

const Look = defineComponent("Look", { texture: u32(0) });
const registry = new ComponentRegistry().register(Look, {
  fields: { texture: { asset: "texture", inSteps: false } },
});

describe("DocumentError & CommandError custom formatting and defaults", () => {
  test("DocumentError formats location message and round-trips through Schema", () => {
    const issue = { file: "scenes/room.scene", path: "/entities/door", message: "bad value" };
    const err = new DocumentError({ issues: [issue] });
    expect(err.message).toBe("[scene] scenes/room.scene#/entities/door: bad value");

    const encoded = Schema.encodeUnknownSync(DocumentError)(err);
    const decoded = Schema.decodeUnknownSync(DocumentError)(encoded);
    expect(decoded.message).toBe(err.message);
    expect(decoded.issues).toEqual([issue]);
  });

  test("CommandError formats toJSON(), defaults omitted issues to [], and preserves .actual across Schema round-trip", () => {
    const simple = new CommandError({ code: "NOT_FOUND", message: "missing file" });
    expect(simple.toJSON()).toEqual({ code: "NOT_FOUND", message: "missing file", issues: [] });

    const conflict = new CommandError({
      code: "CONFLICT",
      message: "value changed",
      issues: [{ file: "tables/items.csv", path: "/sword/atk", message: "stale" }],
      actual: { kind: "value", value: 42 },
    });
    expect(conflict.toJSON()).toEqual({
      code: "CONFLICT",
      message: "value changed",
      issues: [{ file: "tables/items.csv", path: "/sword/atk", message: "stale" }],
      actual: { kind: "value", value: 42 },
    });

    const decoded = Schema.decodeUnknownSync(CommandError)(
      Schema.encodeUnknownSync(CommandError)(conflict),
    );
    expect(decoded.code).toBe("CONFLICT");
    expect(decoded.actual).toEqual({ kind: "value", value: 42 });

    const decodedMinimal = Schema.decodeUnknownSync(CommandError)({
      _tag: "CommandError",
      code: "INVALID_INPUT",
      message: "bad args",
    });
    expect(decodedMinimal.issues).toEqual([]);
  });

  test("conditional data.set conflict preserves CONFLICT and .actual when loaded DataKind holds non-finite numbers", async () => {
    const rawKind: DataKind = {
      suffix: ".raw.json",
      normalize: (raw) => raw as DataRoot,
      serialize: (data) => JSON.stringify(data),
    };
    const session = new EditSession({
      registry,
      kinds: [rawKind],
      documents: new Map(),
      data: new Map([["data/limits.raw.json", { cap: Number.POSITIVE_INFINITY }]]),
    });

    const err = await Effect.runPromise(
      Effect.flip(
        session.runEffect(
          "data.set",
          {
            file: "data/limits.raw.json",
            path: ["cap"],
            value: 100,
            expected: { kind: "value", value: 50 },
          },
          "user:a",
        ),
      ),
    );
    expect(err).toBeInstanceOf(CommandError);
    expect(err.code).toBe("CONFLICT");
    expect(err.issues).toEqual([
      {
        file: "data/limits.raw.json",
        path: "/cap",
        message: "value changed since it was read",
      },
    ]);
    expect(err.actual).toEqual({ kind: "value", value: Number.POSITIVE_INFINITY });
    expect(err.toJSON().actual).toEqual({ kind: "value", value: Number.POSITIVE_INFINITY });
  });

  test("conditional data.set conflict stays stack-safe and preserves CONFLICT/.actual for 10,000-level nested JSON", async () => {
    let deep: DataValue = "leaf";
    for (let i = 0; i < 10_000; i++) deep = { next: deep };

    const rawKind: DataKind = {
      suffix: ".raw.json",
      normalize: (raw) => raw as DataRoot,
      serialize: (data) => JSON.stringify(data),
    };
    const session = new EditSession({
      registry,
      kinds: [rawKind],
      documents: new Map(),
      data: new Map([["data/deep.raw.json", { root: deep }]]),
    });

    const err = await Effect.runPromise(
      Effect.flip(
        session.runEffect(
          "data.set",
          {
            file: "data/deep.raw.json",
            path: ["root"],
            value: "updated",
            expected: { kind: "value", value: "stale" },
          },
          "user:a",
        ),
      ),
    );
    expect(err).toBeInstanceOf(CommandError);
    expect(err.code).toBe("CONFLICT");
    expect(err.actual?.kind).toBe("value");
    if (err.actual?.kind === "value") {
      expect(err.actual.value).toBe(deep);
    }
  });
});

describe("EditSession Effect decoding, typed errors, and PreparedStep epoch guard", () => {
  test("rejects stale PreparedStep.commit() with CONFLICT when another step committed in between", async () => {
    const doc = parseDocument(`{"entities":{}}`, "scenes/room.scene", registry);
    const session = new EditSession({
      registry,
      documents: new Map([["scenes/room.scene", doc]]),
    });

    const stepA = await Effect.runPromise(
      session.prepareRunEffect(
        "entity.create",
        { file: "scenes/room.scene", entity: "hero" },
        "user:a",
      ),
    );
    const stepB = await Effect.runPromise(
      session.prepareRunEffect(
        "entity.create",
        { file: "scenes/room.scene", entity: "slime" },
        "user:b",
      ),
    );
    expect(stepA).not.toBeNull();
    expect(stepB).not.toBeNull();

    // First commit succeeds and bumps the session epoch.
    stepA!.commit();
    expect(Object.keys(entitiesOf(session.documents.get("scenes/room.scene")!))).toEqual(["hero"]);

    // Second step prepared from the stale snapshot is rejected with CONFLICT without overwriting `hero`.
    let staleErr: unknown;
    try {
      stepB!.commit();
    } catch (error) {
      staleErr = error;
    }
    expect(staleErr).toBeInstanceOf(CommandError);
    expect((staleErr as CommandError).code).toBe("CONFLICT");
    expect(session.history).toHaveLength(1);
    expect(Object.keys(entitiesOf(session.documents.get("scenes/room.scene")!))).toEqual(["hero"]);

    // Double-committing stepA is also rejected with CONFLICT.
    expect(() => stepA!.commit()).toThrow(CommandError);
  });

  test("invalidates a prepared undo step with CONFLICT once prepareSave updates disk reference history", () => {
    const ROOM = "scenes/room.scene";
    const initialDoc = parseDocument(`{"entities":{}}`, ROOM, registry);
    const session = new EditSession({
      registry,
      documents: new Map([[ROOM, initialDoc]]),
    });

    // 1. Add an unsaved asset reference in the editor, then rename the asset.
    session.run("entity.create", { file: ROOM, entity: "slime" }, "user:a");
    session.run(
      "component.add",
      { file: ROOM, entity: "slime", component: "Look", fields: { texture: "slime.png" } },
      "user:a",
    );
    session.run("asset.rename", { from: "assets/slime.png", to: "assets/blob.png" }, "user:a");

    // 2. Prepare undo of the rename BEFORE saving the scene.
    const staleUndo = session.prepareTravel("undo", "user:a");
    expect(staleUndo).not.toBeNull();

    // 3. Save the scene and run the prepareSave callback (updates entry.diskRefEdits).
    const written = diffDocument(ROOM, initialDoc, session.documents.get(ROOM)!);
    session.prepareSave(ROOM, written)();

    // 4. Committing the stale prepared undo must fail with CONFLICT and leave the session untouched.
    let err: unknown;
    try {
      staleUndo!.commit();
    } catch (caught) {
      err = caught;
    }
    expect(err).toBeInstanceOf(CommandError);
    expect((err as CommandError).code).toBe("CONFLICT");
    expect(session.history.at(-1)?.applied).toBe(true);
  });

  test("runEffect/undoEffect/redoEffect surface CommandError in E channel while keeping unexpected defects as defects", async () => {
    const doc = parseDocument(
      `{"entities":{"a":{"Look":{"texture":"slime.png"}}}}`,
      "scenes/r.scene",
      registry,
    );
    const buggyCommand = defineCommand(
      "test.crash",
      "Throws an unexpected bug",
      Schema.Struct({ ok: Schema.Boolean }),
      () => {
        throw new TypeError("unexpected internal bug");
      },
    );

    const session = new EditSession({
      registry,
      commands: [buggyCommand],
      documents: new Map([["scenes/r.scene", doc]]),
    });

    // Strict input decoding via decodeCommandInputEffect rejects excess keys.
    const decoded = await Effect.runPromise(decodeCommandInputEffect(buggyCommand, { ok: true }));
    expect(decoded).toEqual({ ok: true });

    const excess = await Effect.runPromise(
      Effect.flip(decodeCommandInputEffect(buggyCommand, { ok: true, extra: 1 })),
    );
    expect(excess).toBeInstanceOf(CommandError);
    expect(excess.code).toBe("INVALID_INPUT");
    expect(excess.message).toContain("extra");

    // Expected command errors enter the typed E channel (catchTag works).
    const unknownCode = await Effect.runPromise(
      session
        .runEffect("does.not.exist", {}, "user:a")
        .pipe(Effect.catchTag("CommandError", (e) => Effect.succeed(e.code))),
    );
    expect(unknownCode).toBe("UNKNOWN_COMMAND");

    // Normal runEffect -> undoEffect -> redoEffect round-trip.
    const created = await Effect.runPromise(
      session.runEffect("entity.create", { file: "scenes/r.scene", entity: "b" }, "user:a"),
    );
    expect(created?.label).toBe("entity.create");
    expect(Object.keys(entitiesOf(session.documents.get("scenes/r.scene")!))).toEqual(["a", "b"]);

    const undone = await Effect.runPromise(session.undoEffect("user:a"));
    expect(undone?.label).toBe("entity.create");
    expect(Object.keys(entitiesOf(session.documents.get("scenes/r.scene")!))).toEqual(["a"]);

    const redone = await Effect.runPromise(session.redoEffect("user:a"));
    expect(redone?.label).toBe("entity.create");
    expect(Object.keys(entitiesOf(session.documents.get("scenes/r.scene")!))).toEqual(["a", "b"]);

    // Unexpected internal bugs remain defects (NOT swallowed into CommandError).
    const crashExit = await Effect.runPromiseExit(
      session.runEffect("test.crash", { ok: true }, "user:a"),
    );
    expect(Exit.isFailure(crashExit)).toBe(true);
    if (Exit.isFailure(crashExit)) {
      expect(Cause.hasDies(crashExit.cause)).toBe(true);
      expect(Cause.squash(crashExit.cause)).toBeInstanceOf(TypeError);
    }

    // planRefEditsEffect surfaces DocumentError in the typed error channel when moving outside assetsDir.
    const stranded = await Effect.runPromise(
      planRefEditsEffect(
        {
          documents: new Map([["scenes/r.scene", doc]]),
          data: new Map(),
          registry,
          kindOf: () => undefined,
          assetsDir: "assets",
        },
        "scenes/r.scene",
        doc,
        [{ from: "assets/slime.png", to: "outside/slime.png" }],
      ).pipe(Effect.catchTag("DocumentError", (e) => Effect.succeed(e._tag))),
    );
    expect(stranded).toBe("DocumentError");
  });
});
