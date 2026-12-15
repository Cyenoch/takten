import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bool, defineComponent, f64 } from "@takten/ecs";
import {
  CommandError,
  isDataObject,
  orderedRowIds,
  type ContentRef,
  type DataKind,
  type DataObject,
  type DataRoot,
  type DataValue,
} from "@takten/commands";
import { ComponentRegistry, DocumentError, compareKeys, own } from "@takten/scene";
import { hashSourceText, type TsCodeRefSnapshot } from "@takten/tools-host/lsp";

import { RequestError, SessionClient, type OpenWire } from "./client";
import {
  aggregateContentReferences,
  createLspCodeReferenceGuard,
  planSafeSave,
  type CodeReferenceGuard,
} from "./contentReferences";
import { ProjectDocuments } from "./documents";
import { SessionHub } from "./hub";
import { merge, mergeTableOrder, openPlaces } from "./merge";

const Text2D = defineComponent("Text2D", {
  text: f64(0),
  message: bool(false),
  params: f64(0),
});

function createRegistry(): ComponentRegistry {
  return new ComponentRegistry().register(Text2D, {
    fields: {
      text: { asset: "string" },
      params: { asset: "string" },
    },
  });
}

function createCsvTableKind(
  tableName: string,
  file: string,
  columns: readonly string[],
  refs?: {
    readonly tableRefCols?: Readonly<Record<string, string>>;
    readonly messageCols?: readonly string[];
  },
): DataKind {
  return {
    suffix: ".csv",
    matches: (f) => f === file,
    rowOrdered: true,
    parse(text, f) {
      const lines = text.trim().split(/\r?\n/);
      const header = lines[0]?.split(",") ?? [];
      if (header.join(",") !== columns.join(",")) {
        throw new DocumentError({
          issues: [{ file: f, path: "", message: `bad header: ${header.join(",")}` }],
        });
      }
      const out: Record<string, DataValue> = {};
      for (let i = 1; i < lines.length; i++) {
        const line = lines[i]!;
        if (line === "") continue;
        const cells = line.split(",");
        if (cells.length !== columns.length) {
          throw new DocumentError({
            issues: [
              { file: f, path: "", message: `line ${i + 1}: expected ${columns.length} cells` },
            ],
          });
        }
        const row: Record<string, DataValue> = { $row: i - 1 };
        for (let c = 0; c < columns.length; c++) {
          const col = columns[c]!;
          const raw = cells[c] ?? "";
          if (raw === "") continue;
          row[col] = col === "damage" || col === "cooldown" ? Number(raw) : raw;
        }
        out[String(row.id)] = row;
      }
      return out;
    },
    normalize(raw, f) {
      if (!isDataObject(raw as DataValue)) {
        throw new DocumentError({
          issues: [{ file: f, path: "", message: "expected table object" }],
        });
      }
      const obj = raw as DataObject;
      let maxRow = -1;
      for (const row of Object.values(obj)) {
        if (isDataObject(row) && typeof row.$row === "number" && Number.isFinite(row.$row)) {
          maxRow = Math.max(maxRow, row.$row);
        }
      }
      const out: Record<string, DataValue> = {};
      for (const id of Object.keys(obj).sort(compareKeys)) {
        const row = own(obj, id);
        if (!isDataObject(row) || row.id !== id) {
          throw new DocumentError({
            issues: [{ file: f, path: `/${id}`, message: "invalid row" }],
          });
        }
        const $row =
          typeof row.$row === "number" && Number.isFinite(row.$row) ? row.$row : ++maxRow;
        out[id] = { ...row, $row };
      }
      return out;
    },
    serialize(data) {
      const obj = data as DataObject;
      const rows = orderedRowIds(obj).map((id) => {
        const row = own(obj, id) as DataObject;
        return columns
          .map((col) => {
            const v = own(row, col);
            return v === undefined ? "" : String(v);
          })
          .join(",");
      });
      return `${[columns.join(","), ...rows].join("\n")}\n`;
    },
    definedTargets(data) {
      return Object.keys(data as DataObject).map((key) => ({
        kind: "table",
        table: tableName,
        key,
      }));
    },
    references(data, f) {
      const out: ContentRef[] = [];
      for (const [rowId, rawRow] of Object.entries(data as DataObject)) {
        if (!isDataObject(rawRow)) continue;
        for (const [col, targetTable] of Object.entries(refs?.tableRefCols ?? {})) {
          const val = own(rawRow, col);
          if (typeof val === "string" && val !== "") {
            out.push({
              target: { kind: "table", table: targetTable, key: val },
              file: f,
              path: [rowId, col],
            });
          }
        }
        for (const col of refs?.messageCols ?? []) {
          const val = own(rawRow, col);
          if (typeof val === "string" && val !== "") {
            out.push({
              target: { kind: "message", key: val },
              file: f,
              path: [rowId, col],
            });
          }
        }
      }
      return out;
    },
  };
}

function createMessagesKind(sourceFile: string): DataKind {
  return {
    suffix: ".messages",
    matches: (f) => f.startsWith("locales/"),
    normalize(raw, f) {
      if (!isDataObject(raw as DataValue)) {
        throw new DocumentError({
          issues: [{ file: f, path: "", message: "expected catalog object" }],
        });
      }
      const out: Record<string, DataValue> = {};
      for (const key of Object.keys(raw as DataObject).sort(compareKeys)) {
        const val = own(raw as DataObject, key);
        if (typeof val !== "string") {
          throw new DocumentError({
            issues: [{ file: f, path: `/${key}`, message: "expected string" }],
          });
        }
        if (val !== "") out[key] = val;
      }
      return out;
    },
    serialize: (data) => `${JSON.stringify(data, null, 2)}\n`,
    definedTargets(data, f) {
      if (f !== sourceFile) return [];
      return Object.keys(data as DataObject).map((key) => ({ kind: "message", key }));
    },
  };
}

function makeProjectDir(rootBase: string, name: string, files: Record<string, string>): string {
  const dir = join(rootBase, name);
  mkdirSync(join(dir, "assets"), { recursive: true });
  mkdirSync(join(dir, ".takten"), { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const full = join(dir, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

describe("mergeTableOrder and row-ordered 3-way merge", () => {
  const row = ($row: number, id: string, damage: number): DataObject => ({ $row, id, damage });

  test("anchor-based row-order merge eliminates insertion drift when disk prepends a row", () => {
    const base: DataObject = { a: row(0, "a", 10), b: row(1, "b", 20), c: row(2, "c", 30) };
    // Editor inserts `z` between `b` and `c` with midpoint `$row = 1.5`
    const editor: DataObject = {
      a: row(0, "a", 10),
      b: row(1, "b", 20),
      z: row(1.5, "z", 99),
      c: row(2, "c", 30),
    };
    // Disk prepends `y` and renumbers all physical rows `[y(0), a(1), b(2), c(3)]`
    const disk: DataObject = {
      y: row(0, "y", 5),
      a: row(1, "a", 10),
      b: row(2, "b", 20),
      c: row(3, "c", 30),
    };

    const orderResult = mergeTableOrder(base, editor, disk);
    expect(orderResult).toEqual({
      ok: true,
      order: ["y", "a", "b", "z", "c"],
      orderConflict: false,
      atomicRowConflicts: [],
      positionConflicts: [],
    });

    const merged = merge("tables/w.csv", "row-ordered", { base, editor, disk }, []) as DataObject;
    expect(orderedRowIds(merged)).toEqual(["y", "a", "b", "z", "c"]);
    expect(merged.z).toMatchObject({ $row: 3, damage: 99 });
    expect(openPlaces("tables/w.csv", "row-ordered", { base, editor: merged, disk })).toEqual([]);
  });

  test("flags concurrent same-PK insertion with differing columns as atomic whole-row conflict [id], and differing positions as explicit conflict", () => {
    const base: DataObject = { a: row(0, "a", 10), b: row(1, "b", 20), c: row(2, "c", 30) };

    // 1. Same PK `x`, same anchor `(a, b)`, differing columns -> atomic whole-row conflict `[["x"]]`
    const edDiffVals: DataObject = {
      a: row(0, "a", 10),
      x: { $row: 1, id: "x", damage: 50, cooldown: 1 },
      b: row(2, "b", 20),
      c: row(3, "c", 30),
    };
    const dkDiffVals: DataObject = {
      a: row(0, "a", 10),
      x: { $row: 1, id: "x", damage: 75, cooldown: 2 },
      b: row(2, "b", 20),
      c: row(3, "c", 30),
    };
    const diffValsOrder = mergeTableOrder(base, edDiffVals, dkDiffVals);
    expect(diffValsOrder.ok).toBe(false);
    expect(diffValsOrder.atomicRowConflicts).toEqual(["x"]);
    expect(diffValsOrder.positionConflicts).toEqual([]);
    // Must NOT split into `["x", "damage"]` + `["x", "cooldown"]`!
    expect(
      openPlaces("tables/w.csv", "row-ordered", { base, editor: edDiffVals, disk: dkDiffVals }),
    ).toEqual([["x"]]);

    // 2. Same PK `x`, identical columns, DIFFERENT anchor gaps `(a, b)` vs `(b, c)` -> explicit conflict!
    const edPos: DataObject = {
      a: row(0, "a", 10),
      x: row(1, "x", 50),
      b: row(2, "b", 20),
      c: row(3, "c", 30),
    };
    const dkPos: DataObject = {
      a: row(0, "a", 10),
      b: row(1, "b", 20),
      x: row(2, "x", 50),
      c: row(3, "c", 30),
    };
    const posOrder = mergeTableOrder(base, edPos, dkPos);
    expect(posOrder.ok).toBe(false);
    expect(posOrder.positionConflicts).toEqual(["x"]);
    expect(openPlaces("tables/w.csv", "row-ordered", { base, editor: edPos, disk: dkPos })).toEqual(
      [[]],
    );

    // 3. Same PK `x`, identical columns AND identical anchor `(a, b)` -> zero-conflict merge!
    expect(mergeTableOrder(base, edPos, edPos).ok).toBe(true);
    expect(openPlaces("tables/w.csv", "row-ordered", { base, editor: edPos, disk: edPos })).toEqual(
      [],
    );

    // 4. Insertion next to deleted anchor boundary -> explicit orderConflict!
    const edNearB: DataObject = {
      a: row(0, "a", 10),
      z: row(1, "z", 99),
      b: row(2, "b", 20),
      c: row(3, "c", 30),
    };
    const dkDelB: DataObject = { a: row(0, "a", 10), c: row(1, "c", 30) };
    expect(mergeTableOrder(base, edNearB, dkDelB).orderConflict).toBe(true);
  });
});

describe("ProjectDocuments CSV roundtrip, Hub wire ExpectedValue/commit retention, and safe save()", () => {
  let rootBase: string;

  beforeAll(() => {
    rootBase = mkdtempSync(join(tmpdir(), "engine-session-content-"));
  });

  afterAll(() => {
    rmSync(rootBase, { recursive: true, force: true });
  });

  test("CSV takeOver & resolvePlaces/resolveConflict roundtrip without JSON.parse(csv) and ignores unmatched .csv", async () => {
    const dir = makeProjectDir(rootBase, "csv-roundtrip", {
      "tables/weapons.csv": "id,damage,cooldown\nfork,38,0.8\nladle,24,0.6\n",
      "notes/stray.csv": "not,a,managed,table\n1,2,3,4\n",
    });
    const weaponsKind = createCsvTableKind("weapons", "tables/weapons.csv", [
      "id",
      "damage",
      "cooldown",
    ]);
    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [weaponsKind] },
      () => undefined,
    );

    // Unmatched `notes/stray.csv` is ignored (NOT treated as a broken scene!)
    expect(docs.isDocument("notes/stray.csv")).toBe(false);
    expect(docs.state.conflicts).toEqual([]);
    expect(docs.session.data.has("tables/weapons.csv")).toBe(true);

    // Editor edits fork.damage while disk edits fork.cooldown -> clean non-conflicting CSV takeOver!
    await docs.run(
      "data.set",
      { file: "tables/weapons.csv", path: ["fork", "damage"], value: 42 },
      "user:1",
    );
    writeFileSync(
      join(dir, "tables/weapons.csv"),
      "id,damage,cooldown\nfork,38,0.5\nladle,24,0.6\n",
    );
    await docs.filesChanged(["tables/weapons.csv"]);
    expect(docs.state.conflicts).toEqual([]);
    expect((docs.session.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
      damage: 42,
      cooldown: 0.5,
    });

    // Now create an atomic concurrent same-PK insertion conflict on CSV and resolve via resolvePlaces("disk")!
    await docs.run(
      "table.row.insert",
      {
        file: "tables/weapons.csv",
        id: "spoon",
        after: "ladle",
        values: { damage: 10, cooldown: 0.3 },
      },
      "user:1",
    );
    writeFileSync(
      join(dir, "tables/weapons.csv"),
      "id,damage,cooldown\nfork,38,0.5\nladle,24,0.6\nspoon,99,0.9\n",
    );
    await docs.filesChanged(["tables/weapons.csv"]);
    const conflict = docs.state.conflicts.find((c) => c.file === "tables/weapons.csv");
    expect(conflict).toBeDefined();
    expect(conflict?.places.map((p) => p.path)).toEqual([["spoon"]]);

    // Resolving via `resolvePlaces(..., "disk")` passes DataRoot directly to `document.write` (zero JSON.parse(csv)!)
    await docs.resolvePlaces("tables/weapons.csv", "disk", conflict!.places, "user:1");
    expect((docs.session.data.get("tables/weapons.csv") as DataObject).spoon).toMatchObject({
      damage: 99,
      cooldown: 0.9,
    });
    expect(docs.state.conflicts).toEqual([]);
  });

  test("SessionHub + SessionClient preserves structured actual on conditional data.set and keeps open transaction when commit() is refused", async () => {
    const dir = makeProjectDir(rootBase, "hub-wire", {
      "tables/weapons.csv": "id,damage,cooldown\nfork,38,0.8\n",
    });
    const weaponsKind = createCsvTableKind("weapons", "tables/weapons.csv", [
      "id",
      "damage",
      "cooldown",
    ]);
    let allowDelete = true;
    const codeGuard: CodeReferenceGuard = {
      checkCodeReferences() {
        return allowDelete
          ? { ok: true }
          : { ok: false, reason: "LSP coverage turned stale before commit" };
      },
    };
    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [weaponsKind] },
      () => undefined,
      { codeGuard },
    );
    const hub = new SessionHub(docs, (err) => {
      throw err;
    });

    const openWire: OpenWire = (events, clientId) => {
      const peer = hub.connect((msg) => events.message(JSON.stringify(msg)), {
        kind: "user",
        id: clientId,
      });
      return {
        send: (text) => void peer.receive(text),
        close: () => peer.close(),
      };
    };

    const client = new SessionClient(openWire);
    await client.ready();

    try {
      // 1. Conditional write with stale `expected` returns RequestError with structured `actual`
      let wireErr: RequestError | undefined;
      try {
        await client.run("data.set", {
          file: "tables/weapons.csv",
          path: ["fork", "damage"],
          value: 50,
          expected: { kind: "value", value: 999 },
        });
      } catch (error) {
        wireErr = error as RequestError;
      }
      expect(wireErr).toBeInstanceOf(RequestError);
      expect(wireErr?.code).toBe("CONFLICT");
      expect(wireErr?.actual).toEqual({ kind: "value", value: 38 });

      // Retry with `expected: wireErr.actual` succeeds!
      await client.run("data.set", {
        file: "tables/weapons.csv",
        path: ["fork", "damage"],
        value: 50,
        expected: wireErr?.actual,
      });
      expect((client.state.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
        damage: 50,
      });

      // 2. Open transaction, delete `fork` while guard allows, then flip guard before `commit`:
      // `commit` MUST reject AND hub MUST retain the open transaction so `bail` succeeds!
      await client.request({ type: "begin", label: "remove-fork" });
      await client.request({
        type: "update",
        commands: [{ name: "table.row.delete", input: { file: "tables/weapons.csv", id: "fork" } }],
      });
      allowDelete = false;

      let commitErr: RequestError | undefined;
      try {
        await client.request({ type: "commit" });
      } catch (error) {
        commitErr = error as RequestError;
      }
      expect(commitErr?.code).toBe("NOT_ALLOWED");
      expect(docs.session.openTransaction).not.toBeNull();

      // Hub retained `open` handle, so `bail` cleans up instead of throwing `TRANSACTION_CLOSED`!
      await client.request({ type: "bail" });
      expect(docs.session.openTransaction).toBeNull();
      expect((docs.session.data.get("tables/weapons.csv") as DataObject).fork).toBeDefined();

      // 3. `i18n.patch` rejects path traversal via `entries[*].file`
      let outsideErr: RequestError | undefined;
      try {
        await client.run("i18n.patch", {
          entries: [{ file: "../escape.messages", key: "a", value: "b" }],
        });
      } catch (error) {
        outsideErr = error as RequestError;
      }
      expect(outsideErr?.code).toBe("OUTSIDE_PROJECT");
    } finally {
      client.dispose();
      hub.dispose();
    }
  });

  test("save() executes single-file atomic path, multi-file coexistence plan, and rejects unbreakable cycles before writing any bytes", async () => {
    const dir = makeProjectDir(rootBase, "save-plans", {
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old Title" }, null, 2)}\n`,
      "scenes/main.scene": `${JSON.stringify({
        entities: { title: { Text2D: { message: true, text: "ui.old" } } },
      })}\n`,
      "tables/a.csv": "id,b_ref\na1,b1\n",
      "tables/b.csv": "id,a_ref\nb1,a1\n",
    });

    const messagesKind = createMessagesKind("locales/en.messages");
    const kindA = createCsvTableKind("a", "tables/a.csv", ["id", "b_ref"], {
      tableRefCols: { b_ref: "b" },
    });
    const kindB = createCsvTableKind("b", "tables/b.csv", ["id", "a_ref"], {
      tableRefCols: { a_ref: "a" },
    });

    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind, kindA, kindB] },
      () => undefined,
      { codeGuard: { checkCodeReferences: () => ({ ok: true }) } },
    );

    // 1. Multi-file acyclic coexistence plan for `i18n.key.rename` (ui.old -> ui.new)
    await docs.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");
    const plan = planSafeSave({
      diskSnapshot: {
        documents: new Map([
          ["scenes/main.scene", JSON.parse(readFileSync(join(dir, "scenes/main.scene"), "utf8"))],
        ]),
        data: new Map([
          [
            "locales/en.messages",
            JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8")),
          ],
        ]),
      },
      pendingWrites: new Map([
        ["locales/en.messages", docs.session.data.get("locales/en.messages")],
        ["scenes/main.scene", docs.session.documents.get("scenes/main.scene")],
      ]),
      registry: createRegistry(),
      kindOf: docs.session.kindOf,
    });
    // Coexistence intermediate -> scene update -> final deletion!
    expect(
      plan.steps.map((s) => ({ file: s.file, isFinal: s.isFinal, isDeletion: s.isDeletion })),
    ).toEqual([
      { file: "locales/en.messages", isFinal: false, isDeletion: false },
      { file: "scenes/main.scene", isFinal: true, isDeletion: false },
      { file: "locales/en.messages", isFinal: true, isDeletion: true },
    ]);

    await docs.save();
    expect(JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old Title",
    });
    expect(readFileSync(join(dir, "scenes/main.scene"), "utf8")).toContain('"ui.new"');

    // 2. Single-file fast path (add & save single key -> 1 step, no coexistence intermediate)
    await docs.run(
      "i18n.patch",
      { entries: [{ file: "locales/en.messages", key: "ui.extra", value: "Extra" }] },
      "user:1",
    );
    await docs.save();
    await docs.run("i18n.key.delete", { key: "ui.extra" }, "user:1");
    await docs.save();
    expect(JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old Title",
    });

    // 3. Unbreakable cross-file cycle (table A adds a2 -> b2, table B adds b2 -> a2): rejected BEFORE writing any bytes!
    const beforeA = readFileSync(join(dir, "tables/a.csv"), "utf8");
    const beforeB = readFileSync(join(dir, "tables/b.csv"), "utf8");
    await docs.run(
      "table.row.insert",
      { file: "tables/a.csv", id: "a2", values: { b_ref: "b2" } },
      "user:1",
    );
    await docs.run(
      "table.row.insert",
      { file: "tables/b.csv", id: "b2", values: { a_ref: "a2" } },
      "user:1",
    );
    let cycleErr: unknown;
    try {
      await docs.save();
    } catch (error) {
      cycleErr = error;
    }
    expect(cycleErr).toBeInstanceOf(CommandError);
    expect((cycleErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((cycleErr as CommandError).message).toContain("unbreakable cross-file dependency cycle");
    // ZERO bytes written to either file!
    expect(readFileSync(join(dir, "tables/a.csv"), "utf8")).toBe(beforeA);
    expect(readFileSync(join(dir, "tables/b.csv"), "utf8")).toBe(beforeB);

    // 4. Delete-delete cycle (table A deletes a1 referenced by b1, table B deletes b1 referenced by a1):
    // No single-file step can keep disk valid -> rejected BEFORE writing!
    expect(() =>
      planSafeSave({
        diskSnapshot: {
          documents: new Map(),
          data: new Map<string, DataRoot>([
            ["tables/a.csv", { a1: { $row: 0, id: "a1", b_ref: "b1" } }],
            ["tables/b.csv", { b1: { $row: 0, id: "b1", a_ref: "a1" } }],
          ]),
        },
        pendingWrites: new Map<string, DataRoot>([
          ["tables/a.csv", {}],
          ["tables/b.csv", {}],
        ]),
        registry: createRegistry(),
        kindOf: docs.session.kindOf,
      }),
    ).toThrow(/unbreakable cross-file dependency cycle/);

    // 5. Invalid/unreadable file on disk blocks removing an existing key in EditSession!
    const brokenDir = makeProjectDir(rootBase, "broken-disk-blocks-delete", {
      "locales/en.messages": `${JSON.stringify({ "ui.keep": "Keep" }, null, 2)}\n`,
      "scenes/broken.scene": "{ invalid json !!!",
    });
    const brokenDocs = await ProjectDocuments.open(
      { root: brokenDir, assetsDir: join(brokenDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      { codeGuard: { checkCodeReferences: () => ({ ok: true }) } },
    );
    let brokenErr: unknown;
    try {
      await brokenDocs.run("i18n.key.delete", { key: "ui.keep" }, "user:1");
    } catch (error) {
      brokenErr = error;
    }
    expect(brokenErr).toBeInstanceOf(CommandError);
    expect((brokenErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((brokenErr as CommandError).message).toContain("scenes/broken.scene");
  });

  test("fails closed when codeGuard is absent for saved key removal, preserves anchor conflicts on takeOver, and allows Keep Disk on deleted catalog conflict", async () => {
    const messagesKind = createMessagesKind("locales/en.messages");
    const weaponsKind = createCsvTableKind("weapons", "tables/weapons.csv", ["id", "damage"]);

    // 1. Missing `codeGuard` MUST reject deleting a saved key, while allowing offline undo of an unsaved new key!
    const noGuardDir = makeProjectDir(rootBase, "no-guard-fail-closed", {
      "tables/weapons.csv": "id,damage\nfork,38\n",
    });
    const noGuardDocs = await ProjectDocuments.open(
      { root: noGuardDir, assetsDir: join(noGuardDir, "assets") },
      { registry: createRegistry(), dataKinds: [weaponsKind] },
      () => undefined,
    );
    let noGuardErr: unknown;
    try {
      await noGuardDocs.run(
        "table.row.delete",
        { file: "tables/weapons.csv", id: "fork" },
        "user:1",
      );
    } catch (error) {
      noGuardErr = error;
    }
    expect(noGuardErr).toBeInstanceOf(CommandError);
    expect((noGuardErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((noGuardErr as CommandError).message).toContain("no LSP code guard attached");

    // Offline insert + undo of unsaved key `temp` still succeeds without `codeGuard`!
    await noGuardDocs.run(
      "table.row.insert",
      { file: "tables/weapons.csv", id: "temp", after: "fork", values: { damage: 10 } },
      "user:1",
    );
    await noGuardDocs.undo("user:1");
    expect((noGuardDocs.session.data.get("tables/weapons.csv") as DataObject).temp).toBeUndefined();

    // 2. Anchor deletion conflict `[a,b,c]` / editor `[a,b,z,c]` / disk `[a,c]` MUST NOT be silently merged into `[a,z,c]`!
    const anchorDir = makeProjectDir(rootBase, "anchor-conflict-preserved", {
      "tables/weapons.csv": "id,damage\na,10\nb,20\nc,30\n",
    });
    const anchorDocs = await ProjectDocuments.open(
      { root: anchorDir, assetsDir: join(anchorDir, "assets") },
      { registry: createRegistry(), dataKinds: [weaponsKind] },
      () => undefined,
    );
    await anchorDocs.run(
      "table.row.insert",
      { file: "tables/weapons.csv", id: "z", after: "b", values: { damage: 99 } },
      "user:1",
    );
    // Disk deletes `b` (z's left anchor!)
    writeFileSync(join(anchorDir, "tables/weapons.csv"), "id,damage\na,10\nc,30\n");
    await anchorDocs.filesChanged(["tables/weapons.csv"]);
    expect(anchorDocs.state.conflicts).toHaveLength(1);
    expect(anchorDocs.state.conflicts[0]?.file).toBe("tables/weapons.csv");
    expect(anchorDocs.state.conflicts[0]?.places).toEqual([]);
    // Editor version kept intact (`[a, b, z, c]`, NOT silently rewritten to `[a, z, c]`)
    expect(orderedRowIds(anchorDocs.session.data.get("tables/weapons.csv") as DataObject)).toEqual([
      "a",
      "b",
      "z",
      "c",
    ]);

    // 3. Disk deletes catalog while editor added a new key -> choosing "Keep Disk" MUST NOT self-block!
    const delCatDir = makeProjectDir(rootBase, "deleted-catalog-keep-disk", {
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old" }, null, 2)}\n`,
    });
    const delCatDocs = await ProjectDocuments.open(
      { root: delCatDir, assetsDir: join(delCatDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
    );
    await delCatDocs.run(
      "i18n.patch",
      { entries: [{ file: "locales/en.messages", key: "ui.draft", value: "Draft" }] },
      "user:1",
    );
    rmSync(join(delCatDir, "locales/en.messages"));
    await delCatDocs.filesChanged(["locales/en.messages"]);
    const delConflict = delCatDocs.state.conflicts.find((c) => c.file === "locales/en.messages");
    expect(delConflict?.reason).toBe("deleted");
    await delCatDocs.resolveConflict("locales/en.messages", "disk", delConflict!.version, "user:1");
    expect(delCatDocs.session.data.has("locales/en.messages")).toBe(false);
    expect(delCatDocs.state.conflicts).toEqual([]);
  });

  test("plans and saves 2-table 4-step swap-rename via additive intermediates, blocks newly created referencing scene on disk, and allows managed .tileset.json in same batch", async () => {
    const kindA = createCsvTableKind("a", "tables/a.csv", ["id", "b_ref"], {
      tableRefCols: { b_ref: "b" },
    });
    const kindB = createCsvTableKind("b", "tables/b.csv", ["id", "a_ref"], {
      tableRefCols: { a_ref: "a" },
    });

    // 1. 2-table 4-step swap-rename:
    // Initial: A has `x` (no ref) + `s -> B.y`; B has `y` (no ref).
    // Final:   A has `x2` (no ref) + `s -> B.y2`; B has `y2 -> A.x2`.
    const swapDir = makeProjectDir(rootBase, "two-table-swap-4step", {
      "tables/a.csv": "id,b_ref\nx,\ns,y\n",
      "tables/b.csv": "id,a_ref\ny,\n",
    });
    const swapDocs = await ProjectDocuments.open(
      { root: swapDir, assetsDir: join(swapDir, "assets") },
      { registry: createRegistry(), dataKinds: [kindA, kindB] },
      () => undefined,
      { codeGuard: { checkCodeReferences: () => ({ ok: true }) } },
    );

    const swapPlan = planSafeSave({
      diskSnapshot: {
        documents: new Map(),
        data: new Map<string, DataRoot>([
          ["tables/a.csv", { x: { $row: 0, id: "x" }, s: { $row: 1, id: "s", b_ref: "y" } }],
          ["tables/b.csv", { y: { $row: 0, id: "y" } }],
        ]),
      },
      pendingWrites: new Map<string, DataRoot>([
        ["tables/a.csv", { x2: { $row: 0, id: "x2" }, s: { $row: 1, id: "s", b_ref: "y2" } }],
        ["tables/b.csv", { y2: { $row: 0, id: "y2", a_ref: "x2" } }],
      ]),
      registry: createRegistry(),
      kindOf: swapDocs.session.kindOf,
    });
    expect(
      swapPlan.steps.map((s) => ({ file: s.file, isFinal: s.isFinal, isDeletion: s.isDeletion })),
    ).toEqual([
      { file: "tables/a.csv", isFinal: false, isDeletion: false },
      { file: "tables/b.csv", isFinal: false, isDeletion: false },
      { file: "tables/a.csv", isFinal: true, isDeletion: true },
      { file: "tables/b.csv", isFinal: true, isDeletion: true },
    ]);

    // Execute end-to-end through `ProjectDocuments.save()`!
    await swapDocs.run(
      "table.row.insert",
      { file: "tables/a.csv", id: "x2", values: {} },
      "user:1",
    );
    await swapDocs.run(
      "table.row.insert",
      { file: "tables/b.csv", id: "y2", values: { a_ref: "x2" } },
      "user:1",
    );
    await swapDocs.run(
      "data.set",
      { file: "tables/a.csv", path: ["s", "b_ref"], value: "y2" },
      "user:1",
    );
    await swapDocs.run("table.row.delete", { file: "tables/a.csv", id: "x" }, "user:1");
    await swapDocs.run("table.row.delete", { file: "tables/b.csv", id: "y" }, "user:1");
    await swapDocs.save();
    expect(readFileSync(join(swapDir, "tables/a.csv"), "utf8")).toContain("x2,");
    expect(readFileSync(join(swapDir, "tables/a.csv"), "utf8")).toContain("s,y2");
    expect(readFileSync(join(swapDir, "tables/b.csv"), "utf8")).toContain("y2,x2");

    // 2. Managed `.tileset.json` updated in the same batch as a key rename MUST NOT false-positive
    // in `createLspCodeReferenceGuard({ skipManagedFiles: true })`, while a newly created scene
    // referencing the old key right before deletion swap MUST abort!
    const tilesetKind: DataKind = {
      suffix: ".tileset.json",
      normalize: (raw) => raw as DataRoot,
      serialize: (d) => `${JSON.stringify(d, null, 2)}\n`,
    };
    const messagesKind = createMessagesKind("locales/en.messages");
    const batchDir = makeProjectDir(rootBase, "tileset-and-new-scene-drift", {
      "src/main.ts": "export const ok = 1;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old" }, null, 2)}\n`,
      "scenes/main.scene": `${JSON.stringify({
        entities: { title: { Text2D: { message: true, text: "ui.old" } } },
      })}\n`,
      "tiles/floor.tileset.json": `${JSON.stringify({ tileSize: 16 }, null, 2)}\n`,
    });

    const makeSnap = (): TsCodeRefSnapshot => ({
      status: "complete",
      revision: 1,
      epoch: 1,
      fileHashes: {
        "src/main.ts": hashSourceText(readFileSync(join(batchDir, "src/main.ts"), "utf8")),
        "locales/en.messages": hashSourceText(
          readFileSync(join(batchDir, "locales/en.messages"), "utf8"),
        ),
        "tiles/floor.tileset.json": hashSourceText(
          readFileSync(join(batchDir, "tiles/floor.tileset.json"), "utf8"),
        ),
      },
      messagesCoverage: "complete",
      tablesCoverage: {},
      sites: [],
      unknownReasons: [],
      missingMessageKeys: [],
    });

    let snap = makeSnap();
    const lspGuard = createLspCodeReferenceGuard({
      projectRoot: batchDir,
      getSnapshot: () => snap,
      extraManagedFiles: () => ["tiles/floor.tileset.json"],
    });
    const batchDocs = await ProjectDocuments.open(
      { root: batchDir, assetsDir: join(batchDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind, tilesetKind] },
      () => undefined,
      { codeGuard: lspGuard },
    );

    // Edit `.tileset.json` AND rename `ui.old -> ui.new` in the same batch -> MUST succeed!
    await batchDocs.run(
      "data.set",
      { file: "tiles/floor.tileset.json", path: ["tileSize"], value: 32 },
      "user:1",
    );
    await batchDocs.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");
    await batchDocs.save();
    expect(JSON.parse(readFileSync(join(batchDir, "tiles/floor.tileset.json"), "utf8"))).toEqual({
      tileSize: 32,
    });
    expect(JSON.parse(readFileSync(join(batchDir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old",
    });

    // Now test newly created scene on disk referencing `ui.new` injected right before final deletion swap!
    snap = makeSnap();
    const driftGuard: CodeReferenceGuard = {
      checkCodeReferences(req) {
        if (req.skipManagedFiles) {
          writeFileSync(
            join(batchDir, "scenes/surprise.scene"),
            `${JSON.stringify({ entities: { e: { Text2D: { message: true, text: "ui.new" } } } })}\n`,
          );
        }
        return lspGuard.checkCodeReferences(req);
      },
    };
    const driftDocs = await ProjectDocuments.open(
      { root: batchDir, assetsDir: join(batchDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind, tilesetKind] },
      () => undefined,
      { codeGuard: driftGuard },
    );
    await driftDocs.run("i18n.key.rename", { from: "ui.new", to: "ui.v3" }, "user:1");
    let newSceneErr: unknown;
    try {
      await driftDocs.save();
    } catch (error) {
      newSceneErr = error;
    }
    expect(newSceneErr).toBeInstanceOf(CommandError);
    expect((newSceneErr as CommandError).code).toBe("FILE_CHANGED");
    expect((newSceneErr as CommandError).message).toContain("scenes/surprise.scene");
    // Coexistence catalog STILL retains `ui.new` alongside `ui.v3` so `scenes/surprise.scene` is not broken!
    expect(JSON.parse(readFileSync(join(batchDir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old",
      "ui.v3": "Old",
    });

    // 3. Mid-save modification of `takten.json` MUST be caught by `skipManagedFiles: true` and abort deletion!
    const engDir = makeProjectDir(rootBase, "engine-json-mid-save-drift", {
      "takten.json": `${JSON.stringify({ name: "demo", i18n: { dir: "locales", source: "en" } }, null, 2)}\n`,
      "src/main.ts": "export const ok = 1;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old" }, null, 2)}\n`,
      "scenes/main.scene": `${JSON.stringify({
        entities: { title: { Text2D: { message: true, text: "ui.old" } } },
      })}\n`,
    });
    const engSnap: TsCodeRefSnapshot = {
      status: "complete",
      revision: 1,
      epoch: 1,
      fileHashes: {
        "takten.json": hashSourceText(readFileSync(join(engDir, "takten.json"), "utf8")),
        "src/main.ts": hashSourceText(readFileSync(join(engDir, "src/main.ts"), "utf8")),
        "locales/en.messages": hashSourceText(
          readFileSync(join(engDir, "locales/en.messages"), "utf8"),
        ),
      },
      messagesCoverage: "complete",
      tablesCoverage: {},
      sites: [],
      unknownReasons: [],
      missingMessageKeys: [],
    };
    const baseEngGuard = createLspCodeReferenceGuard({
      projectRoot: engDir,
      getSnapshot: () => engSnap,
    });
    const engDriftGuard: CodeReferenceGuard = {
      checkCodeReferences(req) {
        if (req.skipManagedFiles) {
          writeFileSync(
            join(engDir, "takten.json"),
            `${JSON.stringify({ name: "demo", i18n: { dir: "locales", source: "ja" } }, null, 2)}\n`,
          );
        }
        return baseEngGuard.checkCodeReferences(req);
      },
    };
    const engDocs = await ProjectDocuments.open(
      { root: engDir, assetsDir: join(engDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      { codeGuard: engDriftGuard },
    );
    await engDocs.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");
    let engErr: unknown;
    try {
      await engDocs.save();
    } catch (error) {
      engErr = error;
    }
    expect(engErr).toBeInstanceOf(CommandError);
    expect((engErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((engErr as CommandError).message).toContain("takten.json");
    expect(JSON.parse(readFileSync(join(engDir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old",
      "ui.old": "Old",
    });

    // 3b. Snapshot including unmodified `.takten/documents.ts` / `.takten/prefabs.ts` MUST pass
    // both pre-flight and final deletion recheck (`skipManagedFiles: true`) through the single
    // `verifySnapshotAgainstDisk` path, while mid-save edits to `.takten/documents.ts` abort!
    const genDir = makeProjectDir(rootBase, "engine-generated-ts-final-recheck", {
      "src/main.ts": "export const ok = 1;\n",
      ".takten/documents.ts": "export type Docs = Record<string, never>;\n",
      ".takten/prefabs.ts": "export type Prefabs = Record<string, never>;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old", "ui.other": "Other" }, null, 2)}\n`,
      "scenes/main.scene": `${JSON.stringify({
        entities: { title: { Text2D: { message: true, text: "ui.old" } } },
      })}\n`,
    });
    const makeGenSnap = (): TsCodeRefSnapshot => ({
      status: "complete",
      revision: 1,
      epoch: 1,
      fileHashes: {
        "src/main.ts": hashSourceText(readFileSync(join(genDir, "src/main.ts"), "utf8")),
        ".takten/documents.ts": hashSourceText(
          readFileSync(join(genDir, ".takten/documents.ts"), "utf8"),
        ),
        ".takten/prefabs.ts": hashSourceText(
          readFileSync(join(genDir, ".takten/prefabs.ts"), "utf8"),
        ),
        "locales/en.messages": hashSourceText(
          readFileSync(join(genDir, "locales/en.messages"), "utf8"),
        ),
      },
      messagesCoverage: "complete",
      tablesCoverage: {},
      sites: [],
      unknownReasons: [],
      missingMessageKeys: [],
    });
    let genSnap = makeGenSnap();
    const genBaseGuard = createLspCodeReferenceGuard({
      projectRoot: genDir,
      getSnapshot: () => genSnap,
    });
    let mutateGenDocsMidSave = false;
    const genGuard: CodeReferenceGuard = {
      checkCodeReferences(req) {
        if (req.skipManagedFiles && mutateGenDocsMidSave) {
          writeFileSync(
            join(genDir, ".takten/documents.ts"),
            "export type Docs = { changed: true };\n",
          );
        }
        return genBaseGuard.checkCodeReferences(req);
      },
    };
    const genDocs = await ProjectDocuments.open(
      { root: genDir, assetsDir: join(genDir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      { codeGuard: genGuard },
    );
    await genDocs.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");
    await genDocs.save();
    expect(JSON.parse(readFileSync(join(genDir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old",
      "ui.other": "Other",
    });

    // Now mutating `.takten/documents.ts` mid-save MUST still abort deletion with NOT_ALLOWED
    genSnap = makeGenSnap();
    mutateGenDocsMidSave = true;
    await genDocs.run("i18n.key.delete", { key: "ui.other" }, "user:1");
    let genErr: unknown;
    try {
      await genDocs.save();
    } catch (error) {
      genErr = error;
    }
    expect(genErr).toBeInstanceOf(CommandError);
    expect((genErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((genErr as CommandError).message).toContain(".takten/documents.ts");

    // 4. Intra-file mutually referencing new row SCC (`u <-> v`) alongside `x2 -> B.y2` + `B.y2 -> A.u`:
    // Fixed-point additive pruning groups `{u, v}` atomically into a valid 4-step plan!
    const kindASelf = createCsvTableKind("a", "tables/a.csv", ["id", "self_ref", "b_ref"], {
      tableRefCols: { self_ref: "a", b_ref: "b" },
    });
    const sccPlan = planSafeSave({
      diskSnapshot: {
        documents: new Map(),
        data: new Map<string, DataRoot>([
          ["tables/a.csv", { s: { $row: 0, id: "s", b_ref: "y" } }],
          ["tables/b.csv", { y: { $row: 0, id: "y" } }],
        ]),
      },
      pendingWrites: new Map<string, DataRoot>([
        [
          "tables/a.csv",
          {
            s: { $row: 0, id: "s", b_ref: "y2" },
            u: { $row: 1, id: "u", self_ref: "v" },
            v: { $row: 2, id: "v", self_ref: "u" },
            x2: { $row: 3, id: "x2", b_ref: "y2" },
          },
        ],
        ["tables/b.csv", { y2: { $row: 0, id: "y2", a_ref: "u" } }],
      ]),
      registry: createRegistry(),
      kindOf: (f) => (f === "tables/a.csv" ? kindASelf : f === "tables/b.csv" ? kindB : undefined),
    });
    expect(
      sccPlan.steps.map((s) => ({ file: s.file, isFinal: s.isFinal, isDeletion: s.isDeletion })),
    ).toEqual([
      { file: "tables/a.csv", isFinal: false, isDeletion: false },
      { file: "tables/b.csv", isFinal: false, isDeletion: false },
      { file: "tables/a.csv", isFinal: true, isDeletion: false },
      { file: "tables/b.csv", isFinal: true, isDeletion: true },
    ]);
    expect(Object.keys(sccPlan.steps[0]!.content as DataObject).sort()).toEqual(["s", "u", "v"]);
  });

  test("save() aborts final deletion step when an external tool reverts an already-written scene against appliedDisk (or edits source code)", async () => {
    const dir = makeProjectDir(rootBase, "save-applied-disk-abort", {
      "src/main.ts": "export const ok = 1;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.old": "Old" }, null, 2)}\n`,
      "scenes/main.scene": `${JSON.stringify({
        entities: { title: { Text2D: { message: true, text: "ui.old" } } },
      })}\n`,
    });
    const messagesKind = createMessagesKind("locales/en.messages");
    const origSceneText = readFileSync(join(dir, "scenes/main.scene"), "utf8");

    const buildCleanSnapshot = (): TsCodeRefSnapshot => ({
      status: "complete",
      revision: 1,
      epoch: 1,
      fileHashes: {
        "src/main.ts": hashSourceText(readFileSync(join(dir, "src/main.ts"), "utf8")),
        "locales/en.messages": hashSourceText(
          readFileSync(join(dir, "locales/en.messages"), "utf8"),
        ),
      },
      messagesCoverage: "complete",
      tablesCoverage: {},
      sites: [],
      unknownReasons: [],
      missingMessageKeys: [],
    });

    let snapshot = buildCleanSnapshot();
    const lspGuard = createLspCodeReferenceGuard({
      projectRoot: dir,
      getSnapshot: () => snapshot,
    });

    // Wrap guard so we can deterministically inject an external disk revert of `scenes/main.scene`
    // right when `save()` runs its pre-deletion recheck (`skipManagedFiles === true`) AFTER Step 2 wrote the scene!
    let mode: "revert-scene" | "edit-source" | "none" = "revert-scene";
    const wrappedGuard: CodeReferenceGuard = {
      checkCodeReferences(req) {
        if (req.skipManagedFiles) {
          if (mode === "revert-scene") {
            writeFileSync(join(dir, "scenes/main.scene"), origSceneText);
          } else if (mode === "edit-source") {
            writeFileSync(join(dir, "src/main.ts"), 'export const leaked = "ui.old";\n');
          }
        }
        return lspGuard.checkCodeReferences(req);
      },
    };

    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      { codeGuard: wrappedGuard },
    );

    await docs.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");

    // Case 1: External tool reverted `scenes/main.scene` right before Step 3 -> Step 3 MUST ABORT (`FILE_CHANGED`)!
    let abortErr: unknown;
    try {
      await docs.save();
    } catch (error) {
      abortErr = error;
    }
    expect(abortErr).toBeInstanceOf(CommandError);
    expect((abortErr as CommandError).code).toBe("FILE_CHANGED");
    // Coexistence catalog on disk STILL keeps BOTH `ui.old` and `ui.new` -> zero dangling refs on disk!
    const catalogAfterAbort = JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8"));
    expect(catalogAfterAbort).toEqual({ "ui.new": "Old", "ui.old": "Old" });

    // Case 2: External tool modifies `src/main.ts` right before Step 3 -> Step 3 MUST ABORT (`NOT_ALLOWED`)!
    mode = "edit-source";
    writeFileSync(
      join(dir, "locales/en.messages"),
      `${JSON.stringify({ "ui.old": "Old" }, null, 2)}\n`,
    );
    writeFileSync(join(dir, "scenes/main.scene"), origSceneText);
    snapshot = buildCleanSnapshot();

    const docs2 = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      { codeGuard: wrappedGuard },
    );
    await docs2.run("i18n.key.rename", { from: "ui.old", to: "ui.new" }, "user:1");
    let srcAbortErr: unknown;
    try {
      await docs2.save();
    } catch (error) {
      srcAbortErr = error;
    }
    expect(srcAbortErr).toBeInstanceOf(CommandError);
    expect((srcAbortErr as CommandError).code).toBe("NOT_ALLOWED");
    expect((srcAbortErr as CommandError).message).toContain("src/main.ts");
    // Coexistence catalog STILL intact on disk!
    expect(JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.new": "Old",
      "ui.old": "Old",
    });
  });

  test("aggregateContentReferences merges unexpanded scenes, data files, and TsCodeRefSnapshot", async () => {
    const dir = makeProjectDir(rootBase, "aggregate-refs", {
      "locales/en.messages": `${JSON.stringify({ "ui.hello": "Hello" }, null, 2)}\n`,
      "tables/weapons.csv": "id,name_key\nfork,ui.hello\n",
      "scenes/main.scene": `${JSON.stringify({
        entities: { a: { Text2D: { message: true, text: "ui.hello" } } },
      })}\n`,
    });
    const messagesKind = createMessagesKind("locales/en.messages");
    const weaponsKind = createCsvTableKind("weapons", "tables/weapons.csv", ["id", "name_key"], {
      messageCols: ["name_key"],
    });
    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind, weaponsKind] },
      () => undefined,
    );

    const codeSnapshot: TsCodeRefSnapshot = {
      status: "complete",
      revision: 3,
      epoch: 1,
      fileHashes: {},
      messagesCoverage: "complete",
      tablesCoverage: { weapons: { rows: "complete", columns: "complete" } },
      sites: [
        {
          target: { kind: "message", key: "ui.hello" },
          confidence: "confirmed",
          location: { file: "src/main.ts", line: 10, column: 5 },
          startOffset: 100,
          endOffset: 110,
        },
        {
          target: { kind: "message", key: "ui.hello" },
          confidence: "possible",
          location: { file: "src/main.ts", line: 12, column: 5 },
          startOffset: 130,
          endOffset: 140,
        },
      ],
      unknownReasons: [],
      missingMessageKeys: [],
    };

    const agg = aggregateContentReferences({
      files: { documents: docs.session.documents, data: docs.session.data },
      registry: docs.session.registry,
      kindOf: docs.session.kindOf,
      codeSnapshot,
    });
    const entry = agg.byTarget.get("message:ui.hello");
    // 1 scene + 1 table + 1 confirmed code = 3 confirmed; 1 possible code = 1 possible
    expect(entry?.confirmed).toBe(3);
    expect(entry?.possible).toBe(1);
    expect(entry?.coverage).toBe("complete");
    expect(entry?.nonCodeRefs).toHaveLength(2);
    expect(entry?.codeSites).toHaveLength(2);
  });

  test("allowIncompleteCoverage permits saving unknown-code removals while keeping confirmed/stale/unavailable blocked", async () => {
    const dir = makeProjectDir(rootBase, "allow-incomplete-coverage", {
      "src/main.ts": "export const ok = 1;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.orphan": "Orphan", "ui.used": "Used", "ui.stale": "Stale" }, null, 2)}\n`,
    });
    const messagesKind = createMessagesKind("locales/en.messages");
    const buildSnapshot = (overrides: Partial<TsCodeRefSnapshot>): TsCodeRefSnapshot => ({
      status: "unknown-code",
      revision: 1,
      epoch: 1,
      fileHashes: {
        "src/main.ts": hashSourceText(readFileSync(join(dir, "src/main.ts"), "utf8")),
        "locales/en.messages": hashSourceText(
          readFileSync(join(dir, "locales/en.messages"), "utf8"),
        ),
      },
      messagesCoverage: "unknown-code",
      tablesCoverage: {},
      sites: [],
      unknownReasons: [
        {
          file: "src/main.ts",
          kind: "dynamic-property",
          message: "dynamic t(key)",
          scope: "messages",
        },
      ],
      missingMessageKeys: [],
      ...overrides,
    });
    let snapshot: TsCodeRefSnapshot | null = buildSnapshot({});
    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      {
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: dir,
          getSnapshot: () => snapshot,
        }),
      },
    );

    // Default delete on unknown-code blocks immediately
    let blockedErr: unknown;
    try {
      await docs.run("i18n.key.delete", { key: "ui.orphan" }, "user:1");
    } catch (error) {
      blockedErr = error;
    }
    expect(blockedErr).toBeInstanceOf(CommandError);

    // Explicit opt-in override succeeds and saves
    await docs.run(
      "i18n.key.delete",
      { key: "ui.orphan", allowIncompleteCoverage: true },
      "user:1",
    );
    await docs.save();
    expect(JSON.parse(readFileSync(join(dir, "locales/en.messages"), "utf8"))).toEqual({
      "ui.used": "Used",
      "ui.stale": "Stale",
    });

    // Confirmed code references stay blocked even with allowIncompleteCoverage: true
    snapshot = buildSnapshot({
      sites: [
        {
          target: { kind: "message", key: "ui.used" },
          confidence: "confirmed",
          location: { file: "src/main.ts", line: 1, column: 1 },
          startOffset: 0,
          endOffset: 5,
        },
      ],
    });
    let usedErr: unknown;
    try {
      await docs.run(
        "i18n.key.delete",
        { key: "ui.used", allowIncompleteCoverage: true },
        "user:1",
      );
    } catch (error) {
      usedErr = error;
    }
    expect(usedErr).toBeInstanceOf(CommandError);

    // Stale and unavailable snapshots stay blocked even with allowIncompleteCoverage: true
    snapshot = buildSnapshot({ status: "stale", messagesCoverage: "stale" });
    let staleErr: unknown;
    try {
      await docs.run(
        "i18n.key.delete",
        { key: "ui.stale", allowIncompleteCoverage: true },
        "user:1",
      );
    } catch (error) {
      staleErr = error;
    }
    expect(staleErr).toBeInstanceOf(CommandError);

    snapshot = null;
    let unavailableErr: unknown;
    try {
      await docs.run(
        "i18n.key.delete",
        { key: "ui.stale", allowIncompleteCoverage: true },
        "user:1",
      );
    } catch (error) {
      unavailableErr = error;
    }
    expect(unavailableErr).toBeInstanceOf(CommandError);
  });

  test("runBatch and transaction bailTo(mark) scope allowIncompleteCoverage strictly per removed target", async () => {
    const dir = makeProjectDir(rootBase, "allow-incomplete-scope", {
      "src/main.ts": "export const ok = 1;\n",
      "locales/en.messages": `${JSON.stringify({ "ui.opted": "Opted", "ui.other": "Other" }, null, 2)}\n`,
    });
    const messagesKind = createMessagesKind("locales/en.messages");
    let snapshotStatus: "unknown-code" | "complete" = "unknown-code";
    const snapshot = (): TsCodeRefSnapshot => ({
      status: snapshotStatus,
      revision: 1,
      epoch: 1,
      fileHashes: {
        "src/main.ts": hashSourceText(readFileSync(join(dir, "src/main.ts"), "utf8")),
        "locales/en.messages": hashSourceText(
          readFileSync(join(dir, "locales/en.messages"), "utf8"),
        ),
      },
      messagesCoverage: snapshotStatus,
      tablesCoverage: {},
      sites: [],
      unknownReasons:
        snapshotStatus === "unknown-code"
          ? [
              {
                file: "src/main.ts",
                kind: "dynamic-property",
                message: "dynamic t(key)",
                scope: "messages",
              },
            ]
          : [],
      missingMessageKeys: [],
    });
    const docs = await ProjectDocuments.open(
      { root: dir, assetsDir: join(dir, "assets") },
      { registry: createRegistry(), dataKinds: [messagesKind] },
      () => undefined,
      {
        codeGuard: createLspCodeReferenceGuard({
          projectRoot: dir,
          getSnapshot: snapshot,
        }),
      },
    );

    // 1. Mixed runBatch: [allowIncompleteCoverage command, normal delete / data.set removal] must STILL block unopted ui.other.
    expect(() =>
      docs.session.runBatch(
        [
          { name: "i18n.key.delete", input: { key: "ui.opted", allowIncompleteCoverage: true } },
          { name: "i18n.key.delete", input: { key: "ui.other" } },
        ],
        "user:1",
      ),
    ).toThrow(CommandError);
    expect(() =>
      docs.session.runBatch(
        [
          { name: "i18n.key.delete", input: { key: "ui.opted", allowIncompleteCoverage: true } },
          { name: "data.set", input: { file: "locales/en.messages", path: ["ui.other"] } },
        ],
        "user:1",
      ),
    ).toThrow(CommandError);
    expect(docs.session.data.get("locales/en.messages")).toEqual({
      "ui.opted": "Opted",
      "ui.other": "Other",
    });

    // 2. Transaction bailTo(mark) resets prior allowIncompleteCoverage opt-in for both subsequent run() and commit().
    const tx = docs.session.begin("user:1", "tx-bail-reset");
    const mark = tx.mark();
    tx.run("i18n.key.delete", { key: "ui.opted", allowIncompleteCoverage: true });
    tx.bailTo(mark);
    expect(() => tx.run("i18n.key.delete", { key: "ui.opted" })).toThrow(CommandError);
    snapshotStatus = "complete";
    tx.run("i18n.key.delete", { key: "ui.opted" });
    snapshotStatus = "unknown-code";
    expect(() => tx.commit()).toThrow(CommandError);
    tx.bail();
    expect(docs.session.data.get("locales/en.messages")).toEqual({
      "ui.opted": "Opted",
      "ui.other": "Other",
    });

    // 3. Mixed transaction combining one opted-in deletion and one unopted deletion fails closed on commit().
    const mixedTx = docs.session.begin("user:1", "tx-mixed");
    mixedTx.run("i18n.key.delete", { key: "ui.opted", allowIncompleteCoverage: true });
    snapshotStatus = "complete";
    mixedTx.run("i18n.key.delete", { key: "ui.other" });
    snapshotStatus = "unknown-code";
    expect(() => mixedTx.commit()).toThrow(CommandError);
    mixedTx.bail();
  });
});
