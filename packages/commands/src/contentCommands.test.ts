import { describe, expect, test } from "bun:test";
import { bool, defineComponent, f64, u8 } from "@takten/ecs";
import { ComponentRegistry, DocumentError, compareKeys, own, parseDocument } from "@takten/scene";

import {
  CommandError,
  EditSession,
  contentRefsInFiles,
  findDataKind,
  isDataObject,
  orderedRowIds,
  parseData,
  replayLog,
  type ContentRef,
  type ContentTargetGuard,
  type DataKind,
  type DataObject,
  type DataRoot,
  type DataValue,
  type TargetRemovalCheck,
} from "./index";

const Text2D = defineComponent("Text2D", {
  text: f64(0),
  message: bool(false),
  params: f64(0),
});

const WeaponHolder = defineComponent("WeaponHolder", {
  weapon: u8(0),
});

function createTestRegistry(withWeaponNames = false): ComponentRegistry {
  const registry = new ComponentRegistry(
    withWeaponNames ? { names: { weapons: ["fork", "pepper-mill"] } } : {},
  ).register(Text2D, {
    fields: {
      text: { asset: "string" },
      params: { asset: "string" },
    },
  });
  if (withWeaponNames) {
    registry.register(WeaponHolder, {
      fields: { weapon: { names: "weapons" } },
    });
  }
  return registry;
}

/** Minimal RFC-4180-like CSV DataKind for table tests (no external dependency). */
function createTableKind(
  tableName: string,
  file: string,
  columns: readonly string[],
  refs?: {
    readonly tableRefCols?: Readonly<Record<string, string>>;
    readonly tableRefListCols?: Readonly<Record<string, string>>;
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
        const row: Record<string, DataValue> = { $row: i - 1 };
        for (let c = 0; c < columns.length; c++) {
          const col = columns[c]!;
          const raw = cells[c] ?? "";
          if (raw === "") continue;
          if (refs?.tableRefListCols?.[col]) {
            row[col] = raw.split("|");
          } else if (col === "damage" || col === "bonus") {
            row[col] = Number(raw);
          } else {
            row[col] = raw;
          }
        }
        const id = String(row.id ?? "");
        out[id] = row;
      }
      return out;
    },
    normalize(raw, f) {
      if (!isDataObject(raw as DataValue)) {
        throw new DocumentError({ issues: [{ file: f, path: "", message: "expected object" }] });
      }
      const obj = raw as DataObject;
      const out: Record<string, DataValue> = {};
      let maxRow = -1;
      for (const row of Object.values(obj)) {
        if (isDataObject(row) && typeof row.$row === "number" && Number.isFinite(row.$row)) {
          maxRow = Math.max(maxRow, row.$row);
        }
      }
      for (const id of Object.keys(obj).sort(compareKeys)) {
        const row = own(obj, id);
        if (!isDataObject(row)) {
          throw new DocumentError({
            issues: [{ file: f, path: `/${id}`, message: "expected row object" }],
          });
        }
        if (row.id !== id) {
          throw new DocumentError({
            issues: [{ file: f, path: `/${id}/id`, message: `row.id must equal "${id}"` }],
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
            if (v === undefined) return "";
            if (Array.isArray(v)) return v.join("|");
            return String(v);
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
        for (const [col, targetTable] of Object.entries(refs?.tableRefListCols ?? {})) {
          const val = own(rawRow, col);
          if (Array.isArray(val)) {
            val.forEach((item, idx) => {
              if (typeof item === "string" && item !== "") {
                out.push({
                  target: { kind: "table", table: targetTable, key: item },
                  file: f,
                  path: [rowId, col, String(idx)],
                });
              }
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
        throw new DocumentError({ issues: [{ file: f, path: "", message: "expected object" }] });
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

describe("findDataKind and parseData", () => {
  test("selects longest matching suffix respecting matches() and routes custom kind.parse()", () => {
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "damage"]);
    const genericJson: DataKind = {
      suffix: ".json",
      normalize: (raw) => raw as DataRoot,
      serialize: (d) => JSON.stringify(d),
    };
    const scopedTileJson: DataKind = {
      suffix: ".tile.json",
      matches: (file) => file.startsWith("maps/"),
      normalize: (raw) => raw as DataRoot,
      serialize: (d) => JSON.stringify(d),
    };
    const messagesKind = createMessagesKind("locales/en.messages");

    const kinds = [genericJson, scopedTileJson, weaponsKind, messagesKind];
    expect(findDataKind(kinds, "tables/weapons.csv")).toBe(weaponsKind);
    expect(findDataKind(kinds, "notes/stray.csv")).toBeUndefined();
    expect(findDataKind(kinds, "locales/en.messages")).toBe(messagesKind);
    expect(findDataKind(kinds, "other/foo.messages")).toBeUndefined();
    expect(findDataKind(kinds, "maps/cave.tile.json")).toBe(scopedTileJson);
    expect(findDataKind(kinds, "other/foo.tile.json")).toBe(genericJson);

    const parsed = parseData(
      weaponsKind,
      "id,damage\nfork,38\n",
      "tables/weapons.csv",
    ) as DataObject;
    expect(parsed.fork).toEqual({ $row: 0, id: "fork", damage: 38 });
  });
});

describe("data.set conditional writes with ExpectedValue", () => {
  test("enforces { kind: 'absent' } and { kind: 'value' }, returning JSON-safe structured actual on CONFLICT", () => {
    const registry = createTestRegistry();
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "damage", "arc"]);
    const data = new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        parseData(weaponsKind, "id,damage,arc\nfork,38,\n", "tables/weapons.csv"),
      ],
    ]);
    const session = new EditSession({ registry, documents: new Map(), data, kinds: [weaponsKind] });

    // 1. Optional absent cell succeeds when expected is `{ kind: "absent" }`
    session.run(
      "data.set",
      {
        file: "tables/weapons.csv",
        path: ["fork", "arc"],
        value: "110",
        expected: { kind: "absent" },
      },
      "user:a",
    );
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
      arc: "110",
    });

    // 2. Stale writer expecting `{ kind: "absent" }` fails with structured `actual: { kind: "value", value: "110" }`
    let caught: CommandError | undefined;
    try {
      session.run(
        "data.set",
        {
          file: "tables/weapons.csv",
          path: ["fork", "arc"],
          value: "120",
          expected: { kind: "absent" },
        },
        "user:b",
      );
    } catch (error) {
      caught = error as CommandError;
    }
    expect(caught).toBeInstanceOf(CommandError);
    expect(caught?.code).toBe("CONFLICT");
    expect(caught?.actual).toEqual({ kind: "value", value: "110" });
    // JSON round-trip preserves `actual` cleanly
    expect(JSON.parse(JSON.stringify(caught?.toJSON())).actual).toEqual({
      kind: "value",
      value: "110",
    });

    // 3. Conditional retry with `expected: actual` succeeds
    session.run(
      "data.set",
      {
        file: "tables/weapons.csv",
        path: ["fork", "arc"],
        value: "120",
        expected: caught?.actual,
      },
      "user:b",
    );
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
      arc: "120",
    });

    // 4. Removing cell then writing with stale value expectation returns `actual: { kind: "absent" }`
    session.run("data.set", { file: "tables/weapons.csv", path: ["fork", "arc"] }, "user:a");
    let absentErr: CommandError | undefined;
    try {
      session.run(
        "data.set",
        {
          file: "tables/weapons.csv",
          path: ["fork", "arc"],
          value: "90",
          expected: { kind: "value", value: "120" },
        },
        "user:b",
      );
    } catch (error) {
      absentErr = error as CommandError;
    }
    expect(absentErr?.code).toBe("CONFLICT");
    expect(absentErr?.actual).toEqual({ kind: "absent" });
    expect(JSON.parse(JSON.stringify(absentErr?.toJSON())).actual).toEqual({ kind: "absent" });
  });
});

describe("table.* and i18n.* commands and EditSession guards", () => {
  test("table.row.insert, table.row.move, table.patch, table.row.rename (with cross-table refs), and undo/redo/undoStep", () => {
    const registry = createTestRegistry();
    const weaponsKind = createTableKind(
      "weapons",
      "tables/weapons.csv",
      ["id", "name_key", "damage", "arc"],
      { messageCols: ["name_key"] },
    );
    const upgradesKind = createTableKind(
      "upgrades",
      "tables/upgrades.csv",
      ["id", "weapon_id", "synergies"],
      { tableRefCols: { weapon_id: "weapons" }, tableRefListCols: { synergies: "weapons" } },
    );
    const messagesKind = createMessagesKind("locales/en.messages");

    const data = new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        parseData(
          weaponsKind,
          "id,name_key,damage,arc\nfork,weapon.fork,38,110\nladle,weapon.ladle,24,\n",
          "tables/weapons.csv",
        ),
      ],
      [
        "tables/upgrades.csv",
        parseData(
          upgradesKind,
          "id,weapon_id,synergies\nup-1,fork,fork|ladle\n",
          "tables/upgrades.csv",
        ),
      ],
      [
        "locales/en.messages",
        parseData(
          messagesKind,
          JSON.stringify({ "weapon.fork": "Fork", "weapon.ladle": "Ladle" }),
          "locales/en.messages",
        ),
      ],
    ]);

    const session = new EditSession({
      registry,
      documents: new Map(),
      data,
      kinds: [weaponsKind, upgradesKind, messagesKind],
    });

    // Insert row between fork and ladle
    session.run(
      "table.row.insert",
      {
        file: "tables/weapons.csv",
        id: "spoon",
        after: "fork",
        values: { name_key: "weapon.ladle", damage: 15 },
      },
      "user:1",
    );
    expect(orderedRowIds(session.data.get("tables/weapons.csv") as DataObject)).toEqual([
      "fork",
      "spoon",
      "ladle",
    ]);

    // Move ladle before fork
    session.run(
      "table.row.move",
      { file: "tables/weapons.csv", id: "ladle", before: "fork" },
      "user:1",
    );
    expect(orderedRowIds(session.data.get("tables/weapons.csv") as DataObject)).toEqual([
      "ladle",
      "fork",
      "spoon",
    ]);

    // table.patch updates damage, clears optional arc, and deletes unreferenced spoon in one step
    session.run(
      "table.patch",
      {
        file: "tables/weapons.csv",
        upsert: { fork: { damage: 45, arc: null } },
        remove: ["spoon"],
      },
      "user:1",
    );
    const weaponsAfterPatch = session.data.get("tables/weapons.csv") as DataObject;
    expect(weaponsAfterPatch.spoon).toBeUndefined();
    expect(weaponsAfterPatch.fork).toMatchObject({ damage: 45 });
    expect((weaponsAfterPatch.fork as DataObject).arc).toBeUndefined();

    // table.row.delete on referenced row `fork` MUST be rejected
    expect(() =>
      session.run("table.row.delete", { file: "tables/weapons.csv", id: "fork" }, "user:1"),
    ).toThrow(/still references table "weapons" row "fork"/);

    // table.row.rename atomically updates weapons.csv AND upgrades.csv (scalar + list col.ref)
    const renameStep = session.run(
      "table.row.rename",
      { file: "tables/weapons.csv", from: "fork", to: "trident" },
      "user:1",
    );
    expect(renameStep).not.toBeNull();
    expect((session.data.get("tables/weapons.csv") as DataObject).trident).toMatchObject({
      id: "trident",
      damage: 45,
    });
    expect((session.data.get("tables/upgrades.csv") as DataObject)["up-1"]).toMatchObject({
      weapon_id: "trident",
      synergies: ["trident", "ladle"],
    });

    // undo & redo restore both files cleanly
    session.undo("user:1");
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toBeDefined();
    expect((session.data.get("tables/upgrades.csv") as DataObject)["up-1"]).toMatchObject({
      weapon_id: "fork",
      synergies: ["fork", "ladle"],
    });
    session.redo("user:1");
    expect((session.data.get("tables/weapons.csv") as DataObject).trident).toBeDefined();

    // undoStep reverts the rename as a new step
    session.undoStep(renameStep!.id, "user:2");
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toBeDefined();
    expect((session.data.get("tables/upgrades.csv") as DataObject)["up-1"]).toMatchObject({
      weapon_id: "fork",
      synergies: ["fork", "ladle"],
    });
  });

  test("rejects table.row.rename on ComponentRegistry names-bound table and blocks deleting row referenced by scene", () => {
    const registry = createTestRegistry(true);
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "damage"]);
    const scene = parseDocument(
      JSON.stringify({
        entities: {
          hero: { WeaponHolder: { weapon: "fork" } },
        },
      }),
      "scenes/main.scene",
      registry,
    );
    const data = new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        parseData(weaponsKind, "id,damage\nfork,38\npepper-mill,24\n", "tables/weapons.csv"),
      ],
    ]);
    const session = new EditSession({
      registry,
      documents: new Map([["scenes/main.scene", scene]]),
      data,
      kinds: [weaponsKind],
    });

    expect(() =>
      session.run(
        "table.row.rename",
        { file: "tables/weapons.csv", from: "pepper-mill", to: "grinder" },
        "user:1",
      ),
    ).toThrow(/ComponentRegistry names/);

    // Deleting `fork` via `data.set` is also blocked because `scenes/main.scene` references it!
    expect(() =>
      session.run("data.set", { file: "tables/weapons.csv", path: ["fork"] }, "user:1"),
    ).toThrow(/still references table "weapons" row "fork"/);
  });

  test("counts omitted default values on names-bound and message-default components and validates DataKind in table.*/i18n.* commands", () => {
    const DefaultMsgLabel = defineComponent("DefaultMsgLabel", {
      text: f64(0),
      message: bool(true),
    });
    const registry = createTestRegistry(true).register(DefaultMsgLabel, {
      fields: { text: { asset: "string" } },
    });
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "damage"]);
    const messagesKind = createMessagesKind("locales/en.messages");

    // Scene omits `WeaponHolder.weapon` (defaults to `"fork"` from ComponentRegistry!)
    // and omits `DefaultMsgLabel.message` (defaults to `true`!)
    const scene = parseDocument(
      JSON.stringify({
        entities: {
          hero: {
            WeaponHolder: {},
            DefaultMsgLabel: { text: "ui.default_msg" },
          },
        },
      }),
      "scenes/main.scene",
      registry,
    );
    const data = new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        parseData(weaponsKind, "id,damage\nfork,38\npepper-mill,24\n", "tables/weapons.csv"),
      ],
      [
        "locales/en.messages",
        parseData(
          messagesKind,
          JSON.stringify({ "ui.default_msg": "Default message", "ui.other": "Other" }),
          "locales/en.messages",
        ),
      ],
    ]);
    const session = new EditSession({
      registry,
      documents: new Map([["scenes/main.scene", scene]]),
      data,
      kinds: [weaponsKind, messagesKind],
    });

    // Omitted `WeaponHolder.weapon` default `"fork"` and `DefaultMsgLabel` default `message=true` are both detected!
    const refs = contentRefsInFiles(
      { documents: session.documents, data: session.data },
      registry,
      session.kindOf,
    );
    expect(
      refs.some(
        (r) => r.target.kind === "table" && r.target.table === "weapons" && r.target.key === "fork",
      ),
    ).toBe(true);
    expect(refs.some((r) => r.target.kind === "message" && r.target.key === "ui.default_msg")).toBe(
      true,
    );
    expect(() =>
      session.run("table.row.delete", { file: "tables/weapons.csv", id: "fork" }, "user:1"),
    ).toThrow(/still references table "weapons" row "fork"/);
    expect(() => session.run("i18n.key.delete", { key: "ui.default_msg" }, "user:1")).toThrow(
      /still references message "ui\.default_msg"/,
    );

    // `table.*` rejects non-table `.messages` files; `i18n.patch` rejects `.csv` tables!
    expect(() =>
      session.run("table.row.delete", { file: "locales/en.messages", id: "ui.other" }, "user:1"),
    ).toThrow(/not a managed table data file/);
    expect(() =>
      session.run(
        "i18n.patch",
        { entries: [{ file: "tables/weapons.csv", key: "fork", value: "nope" }] },
        "user:1",
      ),
    ).toThrow(/not a managed message catalog file/);
  });

  test("i18n.patch, i18n.key.delete, and i18n.key.rename update all locales, tables, and scenes (including prefab overrides)", () => {
    const registry = createTestRegistry();
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "name_key"], {
      messageCols: ["name_key"],
    });
    const messagesKind = createMessagesKind("locales/zh-CN.messages");

    const prefab = parseDocument(
      JSON.stringify({
        root: "label",
        entities: {
          label: { Text2D: { message: true, text: "ui.title" } },
        },
      }),
      "prefabs/banner.prefab",
      registry,
    );
    const scene = parseDocument(
      JSON.stringify({
        entities: {
          b1: { prefab: "prefabs/banner" },
          b2: {
            prefab: "prefabs/banner",
            overrides: { label: { Text2D: { text: "weapon.fork" } } },
          },
          direct: { Text2D: { message: true, text: "ui.title" } },
        },
      }),
      "scenes/main.scene",
      registry,
    );
    const documents = new Map([
      ["prefabs/banner.prefab", prefab],
      ["scenes/main.scene", scene],
    ]);
    const data = new Map<string, DataRoot>([
      [
        "tables/weapons.csv",
        parseData(weaponsKind, "id,name_key\nfork,weapon.fork\n", "tables/weapons.csv"),
      ],
      [
        "locales/zh-CN.messages",
        parseData(
          messagesKind,
          JSON.stringify({ "ui.title": "标题", "weapon.fork": "餐叉", "unused.key": "闲置" }),
          "locales/zh-CN.messages",
        ),
      ],
      [
        "locales/en.messages",
        parseData(
          messagesKind,
          JSON.stringify({ "ui.title": "Title", "weapon.fork": "Fork", "unused.key": "Unused" }),
          "locales/en.messages",
        ),
      ],
    ]);

    const session = new EditSession({
      registry,
      documents,
      data,
      kinds: [weaponsKind, messagesKind],
    });

    // Unexpanded prefab check: `ui.title` appears ONCE in prefab + ONCE in `direct` (NOT counted again for `b1`)
    const initialRefs = contentRefsInFiles(
      { documents: session.documents, data: session.data },
      registry,
      session.kindOf,
    ).filter((r) => r.target.kind === "message" && r.target.key === "ui.title");
    expect(initialRefs).toHaveLength(2);

    // Clearing translation in non-source locale (`en.messages`) is ALWAYS allowed even while referenced
    session.run(
      "i18n.patch",
      { entries: [{ file: "locales/en.messages", key: "ui.title", value: null }] },
      "user:1",
    );
    expect((session.data.get("locales/en.messages") as DataObject)["ui.title"]).toBeUndefined();

    // Deleting referenced source key `weapon.fork` is blocked
    expect(() => session.run("i18n.key.delete", { key: "weapon.fork" }, "user:1")).toThrow(
      /still references message "weapon\.fork"/,
    );

    // Deleting unreferenced key removes it across ALL locale files
    session.run("i18n.key.delete", { key: "unused.key" }, "user:1");
    expect(
      (session.data.get("locales/zh-CN.messages") as DataObject)["unused.key"],
    ).toBeUndefined();
    expect((session.data.get("locales/en.messages") as DataObject)["unused.key"]).toBeUndefined();

    // Renaming `weapon.fork` -> `weapon.trident` updates zh-CN, en, weapons.csv, AND scene override `b2`!
    session.run("i18n.key.rename", { from: "weapon.fork", to: "weapon.trident" }, "user:1");
    expect((session.data.get("locales/zh-CN.messages") as DataObject)["weapon.trident"]).toBe(
      "餐叉",
    );
    expect((session.data.get("locales/en.messages") as DataObject)["weapon.trident"]).toBe("Fork");
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
      name_key: "weapon.trident",
    });
    const mainScene = session.documents.get("scenes/main.scene");
    const b2 = (mainScene?.entities as DataObject | undefined)?.b2 as DataObject | undefined;
    expect(b2?.overrides).toEqual({ label: { Text2D: { text: "weapon.trident" } } });

    // Undo restores everything atomically
    session.undo("user:1");
    expect((session.data.get("locales/zh-CN.messages") as DataObject)["weapon.fork"]).toBe("餐叉");
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toMatchObject({
      name_key: "weapon.fork",
    });
  });

  test("transaction commit() re-checks targetGuard and keeps transaction open on refusal; offline undo of unsaved key is exempt", () => {
    const registry = createTestRegistry();
    const weaponsKind = createTableKind("weapons", "tables/weapons.csv", ["id", "damage"]);
    const data = new Map<string, DataRoot>([
      ["tables/weapons.csv", parseData(weaponsKind, "id,damage\nfork,38\n", "tables/weapons.csv")],
    ]);

    let coverageReady = true;
    const checks: TargetRemovalCheck[] = [];
    const targetGuard: ContentTargetGuard = {
      checkRemovable(check) {
        checks.push(check);
        if (check.onDiskRemoved.length === 0) return { ok: true };
        return coverageReady
          ? { ok: true }
          : { ok: false, reason: "LSP coverage became stale before commit" };
      },
    };

    const session = new EditSession({
      registry,
      documents: new Map(),
      data,
      kinds: [weaponsKind],
      targetGuard,
    });

    // 1. Open transaction, delete `fork` while coverage is ready -> update passes
    const tx = session.begin("user:1", "delete-fork");
    tx.run("table.row.delete", { file: "tables/weapons.csv", id: "fork" });

    // 2. Coverage turns stale BEFORE `commit()` -> `commit()` MUST reject and keep transaction open!
    coverageReady = false;
    expect(() => tx.commit()).toThrow(/LSP coverage became stale before commit/);
    expect(tx.open).toBe(true);
    expect(session.openTransaction).not.toBeNull();

    // Caller can cleanly bail the still-open transaction
    tx.bail();
    expect(tx.open).toBe(false);
    expect((session.data.get("tables/weapons.csv") as DataObject).fork).toBeDefined();

    // 3. Offline (`coverageReady = false`) add a new unsaved row `temp` and undo it -> exempt (`onDiskRemoved = []`)!
    session.run(
      "table.row.insert",
      { file: "tables/weapons.csv", id: "temp", values: { damage: 10 } },
      "user:1",
    );
    expect((session.data.get("tables/weapons.csv") as DataObject).temp).toBeDefined();
    checks.length = 0;
    session.undo("user:1");
    expect((session.data.get("tables/weapons.csv") as DataObject).temp).toBeUndefined();
    expect(checks.at(-1)?.onDiskRemoved).toEqual([]);
  });

  test("transaction.run() defers target-removal validation to commit() so multi-step transactions and replayLog() can remove a target before clearing its references", () => {
    const registry = createTestRegistry();
    const weaponsKind = createTableKind(
      "weapons",
      "tables/weapons.csv",
      ["id", "name_key", "damage"],
      { messageCols: ["name_key"] },
    );
    const messagesKind = createMessagesKind("locales/en.messages");

    const makeSession = () => {
      const data = new Map<string, DataRoot>([
        [
          "tables/weapons.csv",
          parseData(weaponsKind, "id,name_key,damage\nfork,weapon.fork,38\n", "tables/weapons.csv"),
        ],
        [
          "locales/en.messages",
          parseData(messagesKind, '{"weapon.fork":"Fork"}\n', "locales/en.messages"),
        ],
      ]);
      return new EditSession({
        registry,
        documents: new Map(),
        data,
        kinds: [weaponsKind, messagesKind],
      });
    };

    // 1. Multi-step begin().run() deletes message key first, then deletes referencing row, then commits cleanly.
    const txSession = makeSession();
    const tx = txSession.begin("user:1", "remove-fork-and-key");
    tx.run("i18n.key.delete", { key: "weapon.fork" });
    // Before clearing the referencing row, commit() still refuses and leaves the transaction open.
    expect(() => tx.commit()).toThrow(CommandError);
    expect(tx.open).toBe(true);
    tx.run("table.row.delete", { file: "tables/weapons.csv", id: "fork" });
    const committed = tx.commit();
    expect(committed).not.toBeNull();
    expect(tx.open).toBe(false);
    expect(
      (txSession.data.get("locales/en.messages") as DataObject)["weapon.fork"],
    ).toBeUndefined();
    expect((txSession.data.get("tables/weapons.csv") as DataObject).fork).toBeUndefined();

    // 2. Equivalent runBatch() recorded in the log replays cleanly via replayLog().
    const batchSession = makeSession();
    batchSession.runBatch(
      [
        { name: "i18n.key.delete", input: { key: "weapon.fork" } },
        { name: "table.row.delete", input: { file: "tables/weapons.csv", id: "fork" } },
      ],
      "user:1",
      { label: "batch-remove-fork" },
    );
    const replayed = makeSession();
    replayLog(replayed, batchSession.log);
    expect((replayed.data.get("locales/en.messages") as DataObject)["weapon.fork"]).toBeUndefined();
    expect((replayed.data.get("tables/weapons.csv") as DataObject).fork).toBeUndefined();
  });
});
