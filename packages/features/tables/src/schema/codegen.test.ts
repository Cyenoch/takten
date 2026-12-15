import { assetsPlugin } from "@takten/assets";
import { AppBuilder, buildApp } from "@takten/core";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  Tables,
  buildMainTableEntrySnapshot,
  buildMainTableSnapshot,
  parseSubpackageCompositePayload,
  parseSubpackageConstantsPayload,
  parseSubpackageGroupedPayload,
  parseSubpackagePayload,
  restoreMainTableRows,
  tablesPlugin,
  type MainTableSnapshot,
} from "../index";
import {
  buildDatabaseMainSnapshot,
  col,
  compileSubpackageTable,
  computeTableSchemaHash,
  computeTablesBridgeContractHash,
  defineConstantsTable,
  defineDatabase,
  defineTable,
  generateTablesModules,
  normalizeTableData,
  parseTableCsvToData,
} from "../schema";

const ATTACK_KINDS = ["sweep", "thrust", "burst", "zone"] as const;
const WEAPON_TAGS = ["melee", "projectile", "rapid", "aoe"] as const;

const weapons = defineTable("weapons", {
  typeName: "Weapon",
  columns: {
    id: col.id(),
    name_key: col.message(),
    icon: col.asset("texture"),
    attack: col.enum(ATTACK_KINDS),
    damage: col.int({ min: 1, max: 9999 }),
    cooldown: col.num({ exclusiveMin: 0, max: 30 }),
    crit_chance: col.ratio({ optional: true }),
    tags: col.list(col.enum(WEAPON_TAGS), { unique: true }),
    note: col.devNote(),
  },
});

const dialoguesCh2 = defineTable("dialogues_ch2", {
  typeName: "DialogueCh2",
  columns: {
    id: col.id(),
    speaker: col.string(),
    weapon_ref: col.ref(() => weapons),
    line_key: col.message(),
    reward_key: col.message({ params: { bonus: "number" } }),
    portrait: col.asset("texture", { optional: true }),
    priority: col.int({ min: 0, max: 100 }),
    weight: col.num({ exclusiveMin: 0 }),
    tags: col.list(col.enum(WEAPON_TAGS), { unique: true }),
    note: col.devNote(),
  },
});

const emptyTable = defineTable("empty_table", {
  typeName: "Empty",
  columns: {
    id: col.id(),
    label: col.string(),
  },
});

const db = defineDatabase({
  dir: "tables",
  tables: { weapons, dialoguesCh2, emptyTable },
});

const baseWeaponsData = normalizeTableData(
  weapons,
  {
    "pepper-mill": {
      $row: 0,
      id: "pepper-mill",
      name_key: "weapon.pepper.name",
      icon: "icons/pepper.png",
      attack: "burst",
      damage: 24,
      cooldown: 0.45,
      tags: ["projectile", "rapid"],
      note: "Design note",
    },
    fork: {
      $row: 1,
      id: "fork",
      name_key: "weapon.fork.name",
      icon: "icons/fork.png",
      attack: "sweep",
      damage: 38,
      cooldown: 0.8,
      tags: ["melee"],
    },
  },
  "tables/weapons.csv",
);

const baseDialoguesData = normalizeTableData(
  dialoguesCh2,
  {
    "intro-1": {
      $row: 0,
      id: "intro-1",
      speaker: "Chef",
      weapon_ref: "pepper-mill",
      line_key: "dlg.intro.1",
      reward_key: "upgrade.bonus",
      portrait: "icons/pepper.png",
      priority: 10,
      weight: 1.5,
      tags: ["aoe"],
      note: "internal",
    },
    "intro-2": {
      $row: 1,
      id: "intro-2",
      speaker: "Egg",
      weapon_ref: "fork",
      line_key: "dlg.intro.2",
      reward_key: "upgrade.bonus",
      priority: 20,
      weight: 2.5,
      tags: [],
    },
  },
  "tables/dialogues_ch2.csv",
);

const messageContracts = {
  "weapon.pepper.name": {},
  "weapon.fork.name": {},
  "dlg.intro.1": {},
  "dlg.intro.2": {},
  "upgrade.bonus": { bonus: "number" },
} as const;

describe("tables codegen and bridgeContractHash", () => {
  test("generates pure contract tables.ts (no defaultRows, zero bare as in readRow) and host-only tables.data.ts", () => {
    const out = generateTablesModules(
      db,
      { weapons: baseWeaponsData, dialogues_ch2: baseDialoguesData, empty_table: {} },
      {
        subpackages: { dialogues_ch2: "chapter2" },
        messageContracts,
        assetPathsByKind: { texture: ["icons/pepper.png", "icons/fork.png"] },
      },
    );

    // Contract module must never expose defaultRows or devNote columns.
    expect(out.tablesTs).not.toContain("defaultRows");
    expect(out.tablesTs).not.toContain("note:");
    expect(out.tablesTs).not.toContain("note?:");
    expect(out.tablesTs).toContain('export type WeaponId = "pepper-mill" | "fork";');
    expect(out.tablesTs).toContain(
      'export const WEAPON_IDS = ["pepper-mill", "fork"] as const satisfies readonly WeaponId[];',
    );
    // Enum keeps full declared union even though only "burst" and "sweep" appear in CSV.
    expect(out.tablesTs).toContain('readonly attack: "sweep" | "thrust" | "burst" | "zone";');
    // Empty table generates `never` ID and empty array.
    expect(out.tablesTs).toContain("export type EmptyId = never;");
    expect(out.tablesTs).toContain(
      "export const EMPTY_IDS = [] as const satisfies readonly EmptyId[];",
    );

    // Subpackage readRow must contain zero `as` casts and full DataReader validation.
    const readRowStart = out.tablesTs.indexOf("readRow:");
    const readRowEnd = out.tablesTs.indexOf("});", readRowStart);
    const readRowSlice = out.tablesTs.slice(readRowStart, readRowEnd);
    expect(readRowSlice).not.toMatch(/\bas\b/);
    // Nowhere in the non-import body of generated tables.ts may a non-const `as` cast appear.
    const bodyWithoutImports = out.tablesTs
      .split("\n")
      .filter((line) => !line.startsWith("import "))
      .join("\n");
    expect(bodyWithoutImports.replace(/\bas const\b/g, "")).not.toMatch(/\bas\b/);
    expect(readRowSlice).toContain("r.only(");
    expect(readRowSlice).toContain('r.at("id").oneOf(DIALOGUE_CH2_IDS)');
    expect(readRowSlice).toContain('r.at("weapon_ref").oneOf(WEAPON_IDS)');
    expect(readRowSlice).toContain('r.at("line_key").oneOf(__t_MESSAGE_KEYS_NO_PARAM)');
    expect(readRowSlice).toContain("__t_readInt(");
    expect(readRowSlice).toContain("__t_readNumber(");
    expect(readRowSlice).toContain("__t_readList(");

    // Host-only tables.data.ts contains only main tables, strips $row and devNote.
    expect(out.tablesDataTs).toContain("export const mainTableData = {");
    expect(out.tablesDataTs).toContain('"weapons": {');
    expect(out.tablesDataTs).toContain(
      '"empty_table": {} satisfies Readonly<Record<EmptyId, EmptyRow>>,',
    );
    expect(out.tablesDataTs).not.toContain('"dialogues_ch2":');
    expect(out.tablesDataTs).not.toContain("$row");
    expect(out.tablesDataTs).not.toContain("Design note");

    // Subpackage payload matches schemaHash and strips $row / devNote.
    const payload = out.subpackagePayloads["@table/dialogues_ch2.json"]!;
    expect(payload.v).toBe(1);
    expect(payload.table).toBe("dialogues_ch2");
    expect(payload.schemaHash).toBe(out.schemaHashes.dialogues_ch2!);
    expect(payload.rows.length).toBe(2);
    expect("note" in payload.rows[0]!).toBe(false);
    expect("$row" in payload.rows[0]!).toBe(false);
  });

  test("bridgeContractHash ignores cell value / devNote edits, but changes on row reorder, add/delete, or subpackage move", () => {
    const baseData = {
      weapons: baseWeaponsData,
      dialogues_ch2: baseDialoguesData,
      empty_table: {},
    };
    const sub = { dialogues_ch2: "chapter2" };
    const h0 = computeTablesBridgeContractHash(db, baseData, sub);

    // Changing damage and devNote keeps bridgeContractHash and schemaHash identical.
    const valueEdited = normalizeTableData(
      weapons,
      {
        ...baseWeaponsData,
        fork: { ...baseWeaponsData.fork!, damage: 999, note: "updated note" },
      },
      "tables/weapons.csv",
    );
    expect(computeTablesBridgeContractHash(db, { ...baseData, weapons: valueEdited }, sub)).toBe(
      h0,
    );
    expect(computeTableSchemaHash(weapons)).toBe(computeTableSchemaHash(weapons));

    // Reordering rows changes bridgeContractHash (ordered WEAPON_IDS changed!).
    const reordered = normalizeTableData(
      weapons,
      {
        fork: { ...baseWeaponsData.fork!, $row: 0 },
        "pepper-mill": { ...baseWeaponsData["pepper-mill"]!, $row: 1 },
      },
      "tables/weapons.csv",
    );
    expect(computeTablesBridgeContractHash(db, { ...baseData, weapons: reordered }, sub)).not.toBe(
      h0,
    );

    // Adding a row changes bridgeContractHash.
    const added = normalizeTableData(
      weapons,
      {
        ...baseWeaponsData,
        spoon: {
          $row: 2,
          id: "spoon",
          name_key: "weapon.fork.name",
          icon: "icons/fork.png",
          attack: "zone",
          damage: 12,
          cooldown: 1.0,
          tags: [],
        },
      },
      "tables/weapons.csv",
    );
    expect(computeTablesBridgeContractHash(db, { ...baseData, weapons: added }, sub)).not.toBe(h0);

    // Moving table between main and subpackage changes bridgeContractHash.
    expect(computeTablesBridgeContractHash(db, baseData, {})).not.toBe(h0);
  });

  test("generated subpackage readRow executes end-to-end against compiled payload and rejects invalid cells", async () => {
    const dir = mkdtempSync(join(tmpdir(), "engine-tables-codegen-"));
    try {
      const runtimePath = resolve(import.meta.dir, "../index.ts");
      const out = generateTablesModules(
        db,
        { weapons: baseWeaponsData, dialogues_ch2: baseDialoguesData, empty_table: {} },
        {
          subpackages: { dialogues_ch2: "chapter2" },
          messageContracts,
          assetPathsByKind: { texture: ["icons/pepper.png", "icons/fork.png"] },
        },
      );

      writeFileSync(
        join(dir, "messages.ts"),
        [
          'export const MESSAGE_KEYS_NO_PARAM = ["weapon.pepper.name", "weapon.fork.name", "dlg.intro.1", "dlg.intro.2"] as const;',
          'export type MessageKeyFor<P = never> = [P] extends [never] ? (typeof MESSAGE_KEYS_NO_PARAM)[number] : "upgrade.bonus";',
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "tables.ts"),
        out.tablesTs.replace('from "@takten/tables"', `from ${JSON.stringify(runtimePath)}`),
      );
      writeFileSync(join(dir, "tables.data.ts"), out.tablesDataTs);

      const generated = await import(join(dir, "tables.ts"));
      const generatedData = await import(join(dir, "tables.data.ts"));

      expect("defaultRows" in generated.weapons).toBe(false);
      expect(generatedData.mainTableData.weapons.fork.damage).toBe(38);

      const payload = compileSubpackageTable(
        dialoguesCh2,
        baseDialoguesData,
        out.schemaHashes.dialogues_ch2,
      );
      const loaded = parseSubpackagePayload<string, Readonly<Record<string, unknown>>>(
        JSON.stringify(payload),
        "@table/dialogues_ch2.json",
        generated.dialogues_ch2,
      );
      expect(loaded.get("intro-1").speaker).toBe("Chef");
      expect(loaded.get("intro-1").reward_key).toBe("upgrade.bonus");
      expect(loaded.get("intro-2").portrait).toBeUndefined();

      // Tampering with reward_key (wrong message param contract) fails DataReader oneOf validation.
      const tampered = {
        ...payload,
        rows: [{ ...payload.rows[0], reward_key: "dlg.intro.1" }, payload.rows[1]],
      };
      expect(() =>
        parseSubpackagePayload(
          JSON.stringify(tampered),
          "@table/dialogues_ch2.json",
          generated.dialogues_ch2,
        ),
      ).toThrow(/reward_key.*expected one of/);

      // Unsafe integer (> Number.MAX_SAFE_INTEGER) is rejected by readInt.
      const unsafeInt = {
        ...payload,
        rows: [{ ...payload.rows[0], priority: 9007199254740992 }, payload.rows[1]],
      };
      expect(() =>
        parseSubpackagePayload(
          JSON.stringify(unsafeInt),
          "@table/dialogues_ch2.json",
          generated.dialogues_ch2,
        ),
      ).toThrow(/priority/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects subpackage col.asset when assetPathsByKind is missing, hashes RegExp.flags, and handles constructor/__proto__/helper collisions", async () => {
    // Missing assetPathsByKind for subpackage col.asset must throw (no silent fallback).
    expect(() =>
      generateTablesModules(
        db,
        { weapons: baseWeaponsData, dialogues_ch2: baseDialoguesData, empty_table: {} },
        { subpackages: { dialogues_ch2: "chapter2" }, messageContracts },
      ),
    ).toThrow(/assetPathsByKind/);

    // RegExp.flags must participate in schemaHash.
    const tCaseSensitive = defineTable("codes", {
      columns: { id: col.id(), code: col.string({ pattern: /^[a-z]+$/ }) },
    });
    const tCaseInsensitive = defineTable("codes", {
      columns: { id: col.id(), code: col.string({ pattern: /^[a-z]+$/i }) },
    });
    expect(computeTableSchemaHash(tCaseSensitive)).not.toBe(
      computeTableSchemaHash(tCaseInsensitive),
    );

    // Table named "constructor" must not hit Object.prototype.constructor when subpackages is {},
    // row ID "__proto__" must emit computed key ["__proto__"], and helper enum names must not collide.
    const ctorTable = defineTable("constructor", {
      columns: { id: col.id({ pattern: /^.+$/ }), label: col.string() },
    });
    const abTable = defineTable("a_b", {
      columns: { id: col.id(), c: col.enum(["x", "y"] as const) },
    });
    const aTable = defineTable("a", {
      columns: { id: col.id(), b_c: col.enum(["p", "q"] as const) },
    });
    const specialDb = defineDatabase({ tables: { ctorTable, abTable, aTable } });

    const ctorData = normalizeTableData(
      ctorTable,
      Object.defineProperty({}, "__proto__", {
        value: { $row: 0, id: "__proto__", label: "safe" },
        enumerable: true,
        writable: true,
        configurable: true,
      }),
      "tables/constructor.csv",
    );
    const out = generateTablesModules(
      specialDb,
      {
        constructor: ctorData,
        a_b: normalizeTableData(abTable, { r1: { $row: 0, id: "r1", c: "x" } }, "tables/a_b.csv"),
        a: normalizeTableData(aTable, { r1: { $row: 0, id: "r1", b_c: "p" } }, "tables/a.csv"),
      },
      { subpackages: { a_b: "pkg1", a: "pkg1" } },
    );

    // "constructor" stays a main table (not falsely classified as subpackage).
    expect(out.tablesTs).toContain("export const constructor: __t_MainTableRef<");
    expect(out.subpackagePayloads["@table/constructor.json"]).toBeUndefined();
    // "__proto__" is emitted with safe computed key syntax.
    expect(out.tablesDataTs).toContain('["__proto__"]:');
    // Colliding helper names _ENUM_A_B_C vs _ENUM_A_B_C_2 are disambiguated.
    expect(out.tablesTs).toContain("const _ENUM_A_B_C =");
    expect(out.tablesTs).toContain("const _ENUM_A_B_C_2 =");

    // Dynamically import generated tables.data.ts and verify "__proto__" is a real own property.
    const dir = mkdtempSync(join(tmpdir(), "engine-tables-proto-"));
    try {
      const runtimePath = resolve(import.meta.dir, "../index.ts");
      writeFileSync(
        join(dir, "tables.ts"),
        out.tablesTs.replace('from "@takten/tables"', `from ${JSON.stringify(runtimePath)}`),
      );
      writeFileSync(join(dir, "tables.data.ts"), out.tablesDataTs);
      const dataMod = await import(join(dir, "tables.data.ts"));
      expect(Object.hasOwn(dataMod.mainTableData.constructor, "__proto__")).toBe(true);
      expect(dataMod.mainTableData.constructor["__proto__"].label).toBe("safe");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("runtime main entry bundle contains zero CSV parser or schema authoring code", async () => {
    const entry = resolve(import.meta.dir, "../index.ts");
    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      minify: true,
      external: ["@takten/assets", "@takten/core", "@takten/platform", "effect"],
    });
    expect(built.success).toBe(true);
    const code = await built.outputs[0]!.text();
    expect(code).not.toContain("parseCsvTable");
    expect(code).not.toContain("serializeCsvTable");
    expect(code).not.toContain("defineDatabase");
    expect(code).not.toContain("Missing header row");
    expect(code).not.toContain("SchemaJITCompiler");
  });

  test("generates strict tsc-clean, collision-safe, zero-cast modules across all 4 modes (main & subpackage) and validates subpackage payloads", async () => {
    const bosses = defineTable("bosses", { typeName: "Boss", columns: { id: col.id() } });
    const floors = defineTable("floors", {
      typeName: "Floor",
      key: "depth",
      columns: {
        depth: col.int({ min: 1, max: 12 }),
        boss: col.ref(() => bosses),
        boss_hp: col.int({ min: 1 }),
      },
    });
    const floorRules = defineTable("floor_rules", {
      key: "floor_depth",
      columns: {
        floor_depth: col.ref(() => floors),
        hazard: col.enum(["lava", "ice"] as const),
      },
    });
    const waveSpawns = defineTable("wave_spawns", {
      groupBy: ["rule_depth", "wave"],
      columns: {
        rule_depth: col.ref(() => floorRules),
        wave: col.int({ min: 1 }),
        count: col.int({ min: 1 }),
      },
    });
    const subCombatWeapons = defineTable("sub_combat_weapons", {
      columns: {
        id: col.id(),
        attack: col.enum(["sweep", "burst", "thrust"] as const),
        arc: col.int({
          min: 1,
          max: 360,
          optional: true,
          onlyFor: { column: "attack", values: ["sweep"], required: true },
        }),
        cleave_bonus: col.ratio({
          optional: true,
          onlyFor: { column: "attack", values: ["sweep", "thrust"] },
        }),
      },
    });
    const weaponBeams = defineTable("weapon_beams", {
      typeName: "WeaponBeam",
      key: "weapon_id",
      columns: {
        weapon_id: col.ref(() => weapons),
        floor_depth: col.ref(() => floors),
        ticks: col.int({ min: 1 }),
      },
    });
    const metaNodes = defineTable("meta_nodes", {
      typeName: "MetaNode",
      key: ["id", "rank"],
      columns: { id: col.id(), rank: col.int({ min: 1 }), cost: col.int({ min: 1 }) },
    });
    const heroTraits = defineTable("hero_traits", {
      typeName: "HeroTrait",
      key: ["hero_id", "trait", "rank"],
      columns: {
        hero_id: col.id(),
        trait: col.enum(["stubborn", "swift"] as const),
        rank: col.int({ min: 1 }),
        bonus: col.num(),
      },
    });
    const bossMoves = defineTable("boss_moves", {
      typeName: "BossMove",
      groupBy: ["boss", "phase"],
      columns: {
        boss: col.ref(() => bosses),
        phase: col.int({ min: 0 }),
        kind: col.enum(["chase", "slam", "burst"] as const),
        duration_sec: col.num({ optional: true }),
      },
    });
    const constants = defineConstantsTable("constants", {
      units: {
        ratio: col.num({ min: 0 }),
        count: col.int({ min: 0 }),
        bool: col.bool(),
        label: col.string(),
      },
      entries: {
        hero_foot_y_ratio: "ratio",
        upgrade_choices: "count",
        debug_mode: "bool",
        game_title: "label",
      },
    });
    const subConstants = defineConstantsTable("sub_constants", {
      keyColumn: "key",
      typeColumn: "type",
      valueColumn: "value",
    });
    const entriesOverrideConsts = defineConstantsTable("entries_override_consts", {
      value: col.int({ min: 1 }),
      entries: { enabled: col.bool(), retries: col.int({ min: 1, max: 5 }) },
    });
    const unitPinnedConsts = defineConstantsTable("unit_pinned_consts", {
      units: { chance: col.ratio(), ratio: col.num({ min: 0 }) },
      entries: { drop_chance: "chance", damage_scale: "ratio" },
    });

    // Collision-named tables (`defineSubpackageTable`, `readInt`) with optional `constructor` column:
    const clashSubTbl = defineTable("defineSubpackageTable", {
      columns: {
        id: col.id(),
        constructor: col.string({ optional: true }),
        count: col.int({ min: 0 }),
      },
    });
    const clashReadIntTbl = defineTable("readInt", {
      columns: { id: col.id(), val: col.int() },
    });

    const fullDb = defineDatabase({
      tables: {
        weapons,
        bosses,
        floors,
        floorRules,
        waveSpawns,
        subCombatWeapons,
        weaponBeams,
        metaNodes,
        heroTraits,
        bossMoves,
        constants,
        subConstants,
        entriesOverrideConsts,
        unitPinnedConsts,
      },
    });
    const clashDb = defineDatabase({ tables: { clashSubTbl, clashReadIntTbl } });

    const dataMap = {
      weapons: baseWeaponsData,
      bosses: parseTableCsvToData(bosses, "id\nbone-crown\nmuffle-bell\n", "tables/bosses.csv"),
      floors: parseTableCsvToData(
        floors,
        "depth,boss,boss_hp\n10,muffle-bell,1850000\n2,bone-crown,9500\n",
        "tables/floors.csv",
      ),
      floor_rules: parseTableCsvToData(
        floorRules,
        "floor_depth,hazard\n10,lava\n2,ice\n",
        "tables/floor_rules.csv",
      ),
      wave_spawns: parseTableCsvToData(
        waveSpawns,
        "rule_depth,wave,count\n10,1,8\n2,1,4\n",
        "tables/wave_spawns.csv",
      ),
      sub_combat_weapons: parseTableCsvToData(
        subCombatWeapons,
        "id,attack,arc,cleave_bonus\nfork,sweep,110,0.2\nspear,thrust,,\npepper,burst,,\n",
        "tables/sub_combat_weapons.csv",
      ),
      weapon_beams: parseTableCsvToData(
        weaponBeams,
        "weapon_id,floor_depth,ticks\npepper-mill,10,8\n",
        "tables/weapon_beams.csv",
      ),
      meta_nodes: parseTableCsvToData(
        metaNodes,
        "id,rank,cost\ndraft-reroll,1,90\ndraft-reroll,2,200\naltar-2,1,32\n",
        "tables/meta_nodes.csv",
      ),
      hero_traits: parseTableCsvToData(
        heroTraits,
        "hero_id,trait,rank,bonus\nclassic,stubborn,1,0.05\nclassic,stubborn,2,0.1\nclassic,swift,1,0.08\n",
        "tables/hero_traits.csv",
      ),
      boss_moves: parseTableCsvToData(
        bossMoves,
        "boss,phase,kind,duration_sec\nmuffle-bell,1,slam,0.9\nbone-crown,0,chase,2\nbone-crown,0,burst,\n",
        "tables/boss_moves.csv",
      ),
      constants: parseTableCsvToData(
        constants,
        "id,value,unit\nhero_foot_y_ratio,0.45,ratio\nupgrade_choices,3,count\ndebug_mode,false,bool\ngame_title,Sample Game,label\n",
        "tables/constants.csv",
      ),
      sub_constants: parseTableCsvToData(
        subConstants,
        "key,type,value\nmax_waves,int,5\nspeed_scale,float,1.25\nhard_mode,bool,true\n",
        "tables/sub_constants.csv",
      ),
      entries_override_consts: parseTableCsvToData(
        entriesOverrideConsts,
        "id,value\nenabled,true\nretries,3\n",
        "tables/entries_override_consts.csv",
      ),
      unit_pinned_consts: parseTableCsvToData(
        unitPinnedConsts,
        "id,value,unit\ndrop_chance,0.5,chance\ndamage_scale,1.5,ratio\n",
        "tables/unit_pinned_consts.csv",
      ),
    };

    const outMain = generateTablesModules(fullDb, dataMap, {
      messageContracts,
      assetPathsByKind: { texture: ["icons/pepper.png", "icons/fork.png"] },
    });
    const outSub = generateTablesModules(fullDb, dataMap, {
      subpackages: {
        floors: "pkg",
        floor_rules: "pkg",
        wave_spawns: "pkg",
        sub_combat_weapons: "pkg",
        meta_nodes: "pkg",
        boss_moves: "pkg",
        sub_constants: "pkg",
        entries_override_consts: "pkg",
        unit_pinned_consts: "pkg",
      },
      messageContracts,
      assetPathsByKind: { texture: ["icons/pepper.png", "icons/fork.png"] },
    });
    const outClash = generateTablesModules(
      clashDb,
      {
        defineSubpackageTable: normalizeTableData(
          clashSubTbl,
          {
            "row-a": { $row: 0, id: "row-a", count: 1 },
            "row-b": { $row: 1, id: "row-b", constructor: "custom", count: 2 },
          },
          "tables/defineSubpackageTable.csv",
        ),
        readInt: normalizeTableData(
          clashReadIntTbl,
          { r1: { $row: 0, id: "r1", val: 42 } },
          "tables/readInt.csv",
        ),
      },
      { subpackages: { defineSubpackageTable: "pkg" } },
    );

    // Zero bare `as` casts in generated tables.ts:
    for (const generatedTs of [outMain.tablesTs, outSub.tablesTs, outClash.tablesTs]) {
      const nonImportLines = generatedTs
        .split("\n")
        .filter((line) => !line.startsWith("import "))
        .join("\n");
      expect(nonImportLines.replace(/\bas const\b/g, "")).not.toMatch(/\bas\b/);
    }

    // Constants value edits keep bridgeContractHash unchanged:
    const hBase = computeTablesBridgeContractHash(fullDb, dataMap);
    const constValueEdited = parseTableCsvToData(
      constants,
      "id,value,unit\nhero_foot_y_ratio,0.65,ratio\nupgrade_choices,5,count\ndebug_mode,true,bool\ngame_title,NewTitle,label\n",
      "tables/constants.csv",
    );
    expect(
      computeTablesBridgeContractHash(fullDb, { ...dataMap, constants: constValueEdited }),
    ).toBe(hBase);

    const dir = mkdtempSync(join(tmpdir(), "engine-tables-p0-modes-"));
    try {
      const repoRoot = resolve(import.meta.dir, "../../../../..");
      const runtimePath = resolve(import.meta.dir, "../index.ts");
      const tscBin = resolve(repoRoot, "node_modules/.bin/tsc");
      const effectDir = resolve(repoRoot, "node_modules/effect/dist");

      writeFileSync(
        join(dir, "messages.ts"),
        [
          'export const MESSAGE_KEYS_NO_PARAM = ["weapon.pepper.name", "weapon.fork.name"] as const;',
          "export type MessageKeyFor<P = never> = [P] extends [never] ? (typeof MESSAGE_KEYS_NO_PARAM)[number] : never;",
        ].join("\n"),
      );
      writeFileSync(join(dir, "tables.ts"), outSub.tablesTs);
      writeFileSync(join(dir, "tables.data.ts"), outSub.tablesDataTs);
      writeFileSync(join(dir, "clash-tables.ts"), outClash.tablesTs);
      writeFileSync(
        join(dir, "clash-tables.data.ts"),
        outClash.tablesDataTs.replace('from "./tables"', 'from "./clash-tables"'),
      );
      writeFileSync(
        join(dir, "consumer.ts"),
        [
          'import type { TablesApi } from "@takten/tables";',
          "import {",
          "  floors, floor_rules, wave_spawns, sub_combat_weapons, weapon_beams,",
          "  meta_nodes, hero_traits, boss_moves, constants, sub_constants,",
          "  entries_override_consts, unit_pinned_consts,",
          '} from "./tables";',
          "export function checkTypes(tables: TablesApi) {",
          "  const f2 = tables.get(floors, 2);",
          "  const _hp: number = f2.boss_hp;",
          "  // @ts-expect-error depth 99 is not in FloorId (10 | 2)",
          "  tables.get(floors, 99);",
          "  const _ruleDepth: 10 | 2 = tables.get(floor_rules, 10).floor_depth;",
          "  const spawns10 = tables.byGroup(wave_spawns, [10, 1] as const);",
          "  const tRo1 = tables.prefix(hero_traits, ['classic'] as const);",
          "  const tRo2 = tables.prefix(hero_traits, ['classic', 'stubborn'] as const);",
          "  // @ts-expect-error full 3-element key tuple is not a proper prefix",
          "  tables.prefix(hero_traits, ['classic', 'stubborn', 1] as const);",
          "  // @ts-expect-error empty tuple is not a valid non-empty prefix",
          "  tables.prefix(hero_traits, [] as const);",
          '  const _fd: 10 | 2 = tables.get(weapon_beams, "pepper-mill").floor_depth;',
          '  const m1 = tables.get(meta_nodes, "draft-reroll", 2);',
          '  const m2 = tables.get(meta_nodes, ["altar-2", 1]);',
          "  // @ts-expect-error altar-2 has no rank 2 in MetaNodeKey",
          '  tables.get(meta_nodes, "altar-2", 2);',
          '  const mPrefix = tables.prefix(meta_nodes, "draft-reroll");',
          '  const tExact = tables.get(hero_traits, "classic", "stubborn", 2);',
          '  const tPref = tables.prefix(hero_traits, "classic", "stubborn");',
          '  const moves = tables.byGroup(boss_moves, "bone-crown", 0);',
          '  const movesTuple = tables.byGroup(boss_moves, ["muffle-bell", 1]);',
          '  const movesBoss = tables.prefix(boss_moves, ["bone-crown"] as const);',
          "  // @ts-expect-error unknown boss rejected by BossMoveGroupKey",
          '  tables.byGroup(boss_moves, "not-a-boss", 0);',
          "  const footRatio: number = tables.constants(constants).hero_foot_y_ratio;",
          "  const dbg: boolean = tables.values(constants).debug_mode;",
          '  const title: string = tables.get(constants, "game_title");',
          "  // @ts-expect-error unknown constant property rejected at compile time",
          "  void tables.constants(constants).non_existent;",
          '  const hardMode: boolean = tables.get(sub_constants, "hard_mode");',
          '  const enabledFlag: boolean = tables.get(entries_override_consts, "enabled");',
          '  const dropChance: number = tables.get(unit_pinned_consts, "drop_chance");',
          '  const forkWep = tables.get(sub_combat_weapons, "fork");',
          "  return { _hp, _ruleDepth, spawns10, tRo1, tRo2, _fd, m1, m2, mPrefix, tExact, tPref, moves, movesTuple, movesBoss, footRatio, dbg, title, hardMode, enabledFlag, dropChance, forkWep };",
          "}",
        ].join("\n"),
      );
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({
          extends: resolve(repoRoot, "tsconfig.json"),
          compilerOptions: {
            typeRoots: [resolve(repoRoot, "node_modules/@types")],
            paths: {
              "@takten/tables": [runtimePath],
              "@takten/assets": [resolve(repoRoot, "packages/assets/src/index.ts")],
              "@takten/core": [resolve(repoRoot, "packages/core/src/index.ts")],
              "@takten/ecs": [resolve(repoRoot, "packages/ecs/src/index.ts")],
              "@takten/log": [resolve(repoRoot, "packages/log/src/index.ts")],
              "@takten/math": [resolve(repoRoot, "packages/math/src/index.ts")],
              "@takten/platform": [resolve(repoRoot, "packages/platform/src/index.ts")],
              effect: [`${effectDir}/index`],
              "effect/*": [`${effectDir}/*`, `${effectDir}/*/index`],
            },
          },
          include: [
            "./messages.ts",
            "./tables.ts",
            "./tables.data.ts",
            "./clash-tables.ts",
            "./clash-tables.data.ts",
            "./consumer.ts",
          ],
        }),
      );

      // Single shared `tsc --noEmit` invocation verifying both fullDb and collision-named tables:
      const proc = Bun.spawnSync([tscBin, "-p", join(dir, "tsconfig.json"), "--noEmit"], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(proc.stdout.toString() + proc.stderr.toString()).toBe("");
      expect(proc.exitCode).toBe(0);

      writeFileSync(
        join(dir, "tables.run.ts"),
        outSub.tablesTs.replace('from "@takten/tables"', `from ${JSON.stringify(runtimePath)}`),
      );
      writeFileSync(
        join(dir, "clash.run.ts"),
        outClash.tablesTs.replace('from "@takten/tables"', `from ${JSON.stringify(runtimePath)}`),
      );
      const genRun = await import(join(dir, "tables.run.ts"));
      const clashRun = await import(join(dir, "clash.run.ts"));

      const loadedClash = parseSubpackagePayload<string, Readonly<Record<string, unknown>>>(
        JSON.stringify(outClash.subpackagePayloads["@table/defineSubpackageTable.json"]),
        "@table/defineSubpackageTable.json",
        clashRun.defineSubpackageTable,
      );
      expect(Object.hasOwn(loadedClash.get("row-a"), "constructor")).toBe(false);
      expect(Reflect.get(loadedClash.get("row-b"), "constructor")).toBe("custom");

      const loadedFloors = parseSubpackagePayload(
        JSON.stringify(outSub.subpackagePayloads["@table/floors.json"]),
        "@table/floors.json",
        genRun.floors,
      );
      expect(loadedFloors.ids).toEqual([10, 2]);
      expect(loadedFloors.get(10)).toEqual({ depth: 10, boss: "muffle-bell", boss_hp: 1850000 });
      expect(loadedFloors.has(99)).toBe(false);

      const loadedMeta = parseSubpackageCompositePayload<
        readonly [string, number],
        { readonly id: string; readonly rank: number; readonly cost: number }
      >(
        JSON.stringify(outSub.subpackagePayloads["@table/meta_nodes.json"]),
        "@table/meta_nodes.json",
        genRun.meta_nodes,
      );
      expect(loadedMeta.get(["draft-reroll", 2])).toEqual({
        id: "draft-reroll",
        rank: 2,
        cost: 200,
      });
      expect(loadedMeta.prefix("draft-reroll").map((r) => r.rank)).toEqual([1, 2]);

      const loadedMoves = parseSubpackageGroupedPayload<
        readonly [string, number],
        { readonly kind: string }
      >(
        JSON.stringify(outSub.subpackagePayloads["@table/boss_moves.json"]),
        "@table/boss_moves.json",
        genRun.boss_moves,
      );
      expect(loadedMoves.all.map((r) => r.kind)).toEqual(["slam", "chase", "burst"]);
      expect(loadedMoves.byGroup("bone-crown", 0).map((r) => r.kind)).toEqual(["chase", "burst"]);

      const loadedFloorRules = parseSubpackagePayload(
        JSON.stringify(outSub.subpackagePayloads["@table/floor_rules.json"]),
        "@table/floor_rules.json",
        genRun.floor_rules,
      );
      expect(loadedFloorRules.get(10)).toEqual({ floor_depth: 10, hazard: "lava" });

      const loadedWaveSpawns = parseSubpackageGroupedPayload<
        readonly [number, number],
        { readonly rule_depth: number; readonly wave: number; readonly count: number }
      >(
        JSON.stringify(outSub.subpackagePayloads["@table/wave_spawns.json"]),
        "@table/wave_spawns.json",
        genRun.wave_spawns,
      );
      expect(loadedWaveSpawns.byGroup(10, 1)).toEqual([{ rule_depth: 10, wave: 1, count: 8 }]);

      expect(
        parseSubpackageConstantsPayload(
          JSON.stringify(outSub.subpackagePayloads["@table/sub_constants.json"]),
          "@table/sub_constants.json",
          genRun.sub_constants,
        ).values,
      ).toEqual({ max_waves: 5, speed_scale: 1.25, hard_mode: true });

      expect(
        parseSubpackageConstantsPayload(
          JSON.stringify(outSub.subpackagePayloads["@table/entries_override_consts.json"]),
          "@table/entries_override_consts.json",
          genRun.entries_override_consts,
        ).values,
      ).toEqual({ enabled: true, retries: 3 });

      expect(
        parseSubpackageConstantsPayload(
          JSON.stringify(outSub.subpackagePayloads["@table/unit_pinned_consts.json"]),
          "@table/unit_pinned_consts.json",
          genRun.unit_pinned_consts,
        ).values,
      ).toEqual({ drop_chance: 0.5, damage_scale: 1.5 });

      const loadedSubCombat = parseSubpackagePayload(
        JSON.stringify(outSub.subpackagePayloads["@table/sub_combat_weapons.json"]),
        "@table/sub_combat_weapons.json",
        genRun.sub_combat_weapons,
      );
      expect(loadedSubCombat.get("fork")).toEqual({
        id: "fork",
        attack: "sweep",
        arc: 110,
        cleave_bonus: 0.2,
      });

      const subPayloadRejections: ReadonlyArray<{
        readonly fn: () => unknown;
        readonly match: RegExp;
      }> = [
        {
          fn: () =>
            parseSubpackageConstantsPayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/sub_constants.json"]!,
                rows: [
                  { key: "max_waves", type: "int", value: 1.5 },
                  { key: "speed_scale", type: "float", value: 1.25 },
                  { key: "hard_mode", type: "bool", value: true },
                ],
              }),
              "@table/sub_constants.json",
              genRun.sub_constants,
            ),
          match: /whole number/,
        },
        {
          fn: () =>
            parseSubpackageConstantsPayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/entries_override_consts.json"]!,
                rows: [
                  { id: "enabled", value: 1 },
                  { id: "retries", value: 3 },
                ],
              }),
              "@table/entries_override_consts.json",
              genRun.entries_override_consts,
            ),
          match: /expected true or false/,
        },
        {
          fn: () =>
            parseSubpackageConstantsPayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/entries_override_consts.json"]!,
                rows: [
                  { id: "enabled", value: true },
                  { id: "retries", value: 9 },
                ],
              }),
              "@table/entries_override_consts.json",
              genRun.entries_override_consts,
            ),
          match: /from 1 to 5/,
        },
        {
          fn: () =>
            parseSubpackageConstantsPayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/unit_pinned_consts.json"]!,
                rows: [
                  { id: "drop_chance", value: 0.5, unit: "ratio" },
                  { id: "damage_scale", value: 1.5, unit: "ratio" },
                ],
              }),
              "@table/unit_pinned_consts.json",
              genRun.unit_pinned_consts,
            ),
          match: /unit.*expected one of chance/,
        },
        {
          fn: () =>
            parseSubpackagePayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/sub_combat_weapons.json"]!,
                rows: [
                  { id: "fork", attack: "sweep", arc: 110, cleave_bonus: 0.2 },
                  { id: "spear", attack: "thrust" },
                  { id: "pepper", attack: "burst", arc: 90 },
                ],
              }),
              "@table/sub_combat_weapons.json",
              genRun.sub_combat_weapons,
            ),
          match: /arc.*forbidden unless attack/,
        },
        {
          fn: () =>
            parseSubpackagePayload(
              JSON.stringify({
                ...outSub.subpackagePayloads["@table/sub_combat_weapons.json"]!,
                rows: [
                  { id: "fork", attack: "sweep", cleave_bonus: 0.2 },
                  { id: "spear", attack: "thrust" },
                  { id: "pepper", attack: "burst" },
                ],
              }),
              "@table/sub_combat_weapons.json",
              genRun.sub_combat_weapons,
            ),
          match: /arc.*required when attack is "sweep"/,
        },
      ];
      for (const tc of subPayloadRejections) {
        expect(tc.fn).toThrow(tc.match);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("emits keyTypes and groupTypes unconditionally and enforces schema scalar types across snapshot builders and generated refs", async () => {
    const floors = defineTable("floors", {
      key: "depth",
      columns: { depth: col.int({ min: 1 }), boss: col.string() },
    });
    const floorRules = defineTable("floor_rules", {
      key: "floor_depth",
      columns: { floor_depth: col.ref(() => floors), hazard: col.string() },
    });
    const zoneSpawns = defineTable("zone_spawns", {
      groupBy: "zone",
      columns: { zone: col.string(), enemy: col.string() },
    });
    const emptyPairs = defineTable("empty_pairs", {
      key: ["zone", "slot"] as const,
      columns: { zone: col.string(), slot: col.string(), weight: col.int() },
    });
    const phaseEvents = defineTable("phase_events", {
      groupBy: "phase",
      columns: { phase: col.int(), action: col.string() },
    });
    const heroTraits = defineTable("hero_traits", {
      key: ["hero_id", "rank"] as const,
      columns: { hero_id: col.id(), rank: col.int({ min: 1 }), bonus: col.num() },
    });
    const consts = defineConstantsTable("constants", {
      entries: { enabled: "bool", max_waves: "int" },
    });
    const typesDb = defineDatabase({
      tables: { floors, floorRules, zoneSpawns, emptyPairs, phaseEvents, heroTraits, consts },
    });

    const dataByTable = {
      floors: parseTableCsvToData(floors, "depth,boss\n10,muffle-bell\n2,long-borer\n", "t/f.csv"),
      floor_rules: parseTableCsvToData(
        floorRules,
        "floor_depth,hazard\n10,lava\n2,ice\n",
        "t/fr.csv",
      ),
      zone_spawns: parseTableCsvToData(zoneSpawns, "zone,enemy\nforest,slime\n", "t/zs.csv"),
      empty_pairs: parseTableCsvToData(emptyPairs, "zone,slot,weight\n", "t/ep.csv"),
      phase_events: parseTableCsvToData(phaseEvents, "phase,action\n1,slam\n", "t/pe.csv"),
      hero_traits: parseTableCsvToData(
        heroTraits,
        "hero_id,rank,bonus\nclassic,1,0.05\nclassic,2,0.1\n",
        "t/ht.csv",
      ),
      constants: parseTableCsvToData(consts, "id,value\nenabled,true\nmax_waves,5\n", "t/c.csv"),
    };

    const generated = generateTablesModules(typesDb, dataByTable);
    expect(generated.tablesTs).toContain('groupTypes: ["string"]');
    expect(generated.tablesTs).toContain('keyTypes: ["string", "string"]');
    expect(generated.tablesTs).toContain('groupTypes: ["int"]');

    const runtimeTables = {
      floors: [
        { depth: 10, boss: "muffle-bell" },
        { depth: 2, boss: "long-borer" },
      ],
      floor_rules: [
        { floor_depth: 10, hazard: "lava" },
        { floor_depth: 2, hazard: "ice" },
      ],
      zone_spawns: [{ zone: "forest", enemy: "slime" }],
      empty_pairs: [],
      phase_events: [{ phase: 1, action: "slam" }],
      hero_traits: [
        { hero_id: "classic", rank: 1, bonus: 0.05 },
        { hero_id: "classic", rank: 2, bonus: 0.1 },
      ],
      constants: [
        { id: "enabled", value: true },
        { id: "max_waves", value: 5 },
      ],
    };

    // Public `buildMainTableSnapshot(db.tableList / db.tables)` matches `buildDatabaseMainSnapshot`:
    const fromTableList = buildMainTableSnapshot(typesDb.tableList, runtimeTables);
    expect(fromTableList).toEqual(buildDatabaseMainSnapshot(typesDb, runtimeTables));
    expect(
      buildMainTableSnapshot(
        {
          floors,
          floor_rules: floorRules,
          zone_spawns: zoneSpawns,
          empty_pairs: emptyPairs,
          phase_events: phaseEvents,
          hero_traits: heroTraits,
          constants: consts,
        },
        runtimeTables,
      ),
    ).toEqual(fromTableList);

    const cloned = structuredClone(fromTableList);
    expect(restoreMainTableRows(floors, cloned.floors!)).toEqual(runtimeTables.floors);
    expect(restoreMainTableRows(floorRules, cloned.floor_rules!)).toEqual(
      runtimeTables.floor_rules,
    );
    expect(restoreMainTableRows(heroTraits, cloned.hero_traits!)).toEqual(
      runtimeTables.hero_traits,
    );

    // Schema definitions reject scalar spoofs directly:
    expect(() =>
      buildMainTableSnapshot(typesDb.tableList, {
        ...runtimeTables,
        floors: [{ depth: "10", boss: "spoofed" }],
      }),
    ).toThrow(/must be a safe integer, got "10"/);
    expect(() =>
      buildDatabaseMainSnapshot(typesDb, {
        ...runtimeTables,
        zone_spawns: [{ zone: 10, enemy: "slime" }],
      }),
    ).toThrow(/must be a string, got 10/);
    expect(() =>
      buildMainTableSnapshot(typesDb.tableList, {
        ...runtimeTables,
        hero_traits: [{ hero_id: "classic", rank: "1", bonus: 0.05 }],
      }),
    ).toThrow(/must be a safe integer, got "1"/);

    const dir = mkdtempSync(join(tmpdir(), "engine-tables-r4-"));
    try {
      const runtimePath = resolve(import.meta.dir, "../index.ts");
      writeFileSync(
        join(dir, "tables.ts"),
        generated.tablesTs.replace('from "@takten/tables"', `from ${JSON.stringify(runtimePath)}`),
      );
      const mod = await import(join(dir, "tables.ts"));

      expect(mod.zone_spawns.groupTypes).toEqual(["string"]);
      expect(mod.empty_pairs.keyTypes).toEqual(["string", "string"]);
      expect(mod.phase_events.groupTypes).toEqual(["int"]);

      const clonedBadZone = structuredClone({ rows: [{ zone: 10, enemy: "slime" }] });
      expect(() =>
        buildMainTableSnapshot([mod.zone_spawns], { zone_spawns: [{ zone: 10, enemy: "slime" }] }),
      ).toThrow(/must be a string, got 10/);
      expect(() => restoreMainTableRows(mod.zone_spawns, clonedBadZone)).toThrow(
        /must be a string, got 10/,
      );
      expect(() =>
        buildMainTableEntrySnapshot(mod.empty_pairs, [{ zone: 10, slot: "a", weight: 1 }]),
      ).toThrow(/must be a string, got 10/);
      expect(() =>
        restoreMainTableRows(mod.phase_events, { 0: { phase: "10", action: "slam" } }),
      ).toThrow(/must be a safe integer, got "10"/);

      for (const liveEdit of [false, true]) {
        let snap: MainTableSnapshot = {};
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const app = yield* buildApp(
                new AppBuilder()
                  .use(assetsPlugin)
                  .use(tablesPlugin({ mainData: () => snap, liveEdit })),
              );
              const tables = app.get(Tables);

              snap = { zone_spawns: clonedBadZone };
              expect(tables.isLoaded(mod.zone_spawns)).toBe(false);
              expect(() => tables.groupKeys(mod.zone_spawns)).toThrow(/must be a string, got 10/);

              snap = { empty_pairs: { rows: [{ zone: 10, slot: "a", weight: 1 }] } };
              expect(tables.isLoaded(mod.empty_pairs)).toBe(false);
              expect(() => tables.keys(mod.empty_pairs)).toThrow(/must be a string, got 10/);

              snap = { empty_pairs: { "10|a": { zone: 10, slot: "a", weight: 1 } } };
              expect(tables.isLoaded(mod.empty_pairs)).toBe(false);
              expect(() => tables.all(mod.empty_pairs)).toThrow(/must be a string, got 10/);

              snap = { phase_events: { 0: { phase: "10", action: "slam" } } };
              expect(tables.isLoaded(mod.phase_events)).toBe(false);
              expect(() => tables.groupKeys(mod.phase_events)).toThrow(
                /must be a safe integer, got "10"/,
              );
            }),
          ),
        );
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
