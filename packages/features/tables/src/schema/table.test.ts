import { describe, expect, test } from "bun:test";

import { col } from "./columns";
import {
  normalizeTableData,
  orderedTableRows,
  parseTableCsvToData,
  runtimeTableContent,
  serializeTableDataToCsv,
} from "./csvCodec";
import { TableValidationError, defineConstantsTable, defineDatabase, defineTable } from "./dsl";
import { validateDatabase } from "./validateDatabase";

const ATTACK_KINDS = ["sweep", "thrust", "burst", "zone"] as const;
const WEAPON_TAGS = ["melee", "projectile", "rapid", "aoe", "elemental"] as const;

const weapons = defineTable("weapons", {
  typeName: "Weapon",
  columns: {
    id: col.id().annotate({ title: "Weapon ID" }),
    name_key: col.message().annotate({ title: "Display Name Key" }),
    icon: col.asset("texture").annotate({ title: "Icon" }),
    attack: col.enum(ATTACK_KINDS).annotate({ title: "Attack Kind" }),
    damage: col.int({ min: 1, max: 9999, unit: "dmg" }),
    cooldown: col.num({ exclusiveMin: 0, max: 30, step: 0.05, unit: "s" }),
    crit_chance: col.ratio({ optional: true }),
    unlocked: col.bool({ optional: true }),
    tags: col.list(col.enum(WEAPON_TAGS), { unique: true }),
    labels: col.list(col.string()),
    bullet_speed: col.int({ min: 1, unit: "px/s", optional: true }),
    note: col.devNote(),
  },
});

const weaponUpgrades = defineTable("weapon_upgrades", {
  typeName: "WeaponUpgrade",
  columns: {
    id: col.id(),
    weapon_id: col.ref(() => weapons),
    desc_key: col.message({ params: { bonus: "number" } }),
    bonus: col.ratio(),
  },
});

const db = defineDatabase({
  dir: "tables",
  tables: { weapons, weaponUpgrades },
});

describe("table schema, CSV round-trip, and single-map normalization", () => {
  test("parses CSV into single-map DataRoot, preserves row order, and round-trips losslessly", () => {
    const csv =
      [
        "id,name_key,icon,attack,damage,cooldown,crit_chance,unlocked,tags,labels,bullet_speed,note",
        'pepper-mill,weapon.pepper.name,icons/pepper.png,burst,24,0.45,0.25,true,projectile|rapid,"a\\|b|c\\\\d",520,Floor 3 mainstay',
        "fork,weapon.fork.name,icons/fork.png,sweep,38,0.8,,false,melee,,,",
      ].join("\n") + "\n";

    const data = parseTableCsvToData(weapons, csv, "tables/weapons.csv");
    expect(data).toEqual({
      "pepper-mill": {
        $row: 0,
        id: "pepper-mill",
        name_key: "weapon.pepper.name",
        icon: "icons/pepper.png",
        attack: "burst",
        damage: 24,
        cooldown: 0.45,
        crit_chance: 0.25,
        unlocked: true,
        tags: ["projectile", "rapid"],
        labels: ["a|b", "c\\d"],
        bullet_speed: 520,
        note: "Floor 3 mainstay",
      },
      fork: {
        $row: 1,
        id: "fork",
        name_key: "weapon.fork.name",
        icon: "icons/fork.png",
        attack: "sweep",
        damage: 38,
        cooldown: 0.8,
        unlocked: false,
        tags: ["melee"],
        labels: [],
      },
    });

    // Optional empty cells are omitted (not stored as undefined/"").
    expect("crit_chance" in data.fork!).toBe(false);
    expect("bullet_speed" in data.fork!).toBe(false);
    expect("note" in data.fork!).toBe(false);

    // Serialize back to canonical CSV and verify exact bijection.
    const serialized = serializeTableDataToCsv(weapons, data);
    expect(serialized).toBe(
      [
        "id,name_key,icon,attack,damage,cooldown,crit_chance,unlocked,tags,labels,bullet_speed,note",
        "pepper-mill,weapon.pepper.name,icons/pepper.png,burst,24,0.45,0.25,true,projectile|rapid,a\\|b|c\\\\d,520,Floor 3 mainstay",
        "fork,weapon.fork.name,icons/fork.png,sweep,38,0.8,,false,melee,,,",
      ].join("\n") + "\n",
    );
    expect(parseTableCsvToData(weapons, serialized, "tables/weapons.csv")).toEqual(data);
  });

  test("handles empty header-only CSV table", () => {
    const header =
      "id,name_key,icon,attack,damage,cooldown,crit_chance,unlocked,tags,labels,bullet_speed,note\n";
    const data = parseTableCsvToData(weapons, header, "tables/weapons.csv");
    expect(data).toEqual({});
    expect(serializeTableDataToCsv(weapons, data)).toBe(header);
    expect(runtimeTableContent(weapons, data)).toEqual([]);
  });

  test("rejects duplicate primary key, invalid int/num/bool/enum/list unique constraints", () => {
    const badCsv =
      [
        "id,name_key,icon,attack,damage,cooldown,crit_chance,unlocked,tags,labels,bullet_speed,note",
        "fork,k,i,invalid_attack,1.5,0,1.5,yes,melee|melee,a||b,0,",
        "fork,k,i,sweep,10,0.5,,true,melee,,,",
      ].join("\n") + "\n";

    try {
      parseTableCsvToData(weapons, badCsv, "tables/weapons.csv");
      throw new Error("expected TableValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(TableValidationError);
      const cols = new Set((error as TableValidationError).issues.map((i) => i.column));
      expect(cols.has("attack")).toBe(true);
      expect(cols.has("damage")).toBe(true);
      expect(cols.has("cooldown")).toBe(true);
      expect(cols.has("crit_chance")).toBe(true);
      expect(cols.has("unlocked")).toBe(true);
      expect(cols.has("tags")).toBe(true);
      expect(cols.has("labels")).toBe(true);
      expect(cols.has("bullet_speed")).toBe(true);
      expect(cols.has("id")).toBe(true);
    }
  });

  test("normalizeTableData auto-assigns $row for new rows in compareKeys order and checks row.id === key", () => {
    const normalized = normalizeTableData(
      weaponUpgrades,
      {
        "u-2": { id: "u-2", weapon_id: "fork", desc_key: "upgrade.fork", bonus: 0.2 },
        "u-0": { $row: 0, id: "u-0", weapon_id: "fork", desc_key: "upgrade.fork", bonus: 0.1 },
        "u-1": { id: "u-1", weapon_id: "fork", desc_key: "upgrade.fork", bonus: 0.15 },
      },
      "tables/weapon_upgrades.csv",
    );
    expect(normalized["u-0"]?.$row).toBe(0);
    expect(normalized["u-1"]?.$row).toBe(1);
    expect(normalized["u-2"]?.$row).toBe(2);

    expect(() =>
      normalizeTableData(
        weaponUpgrades,
        {
          "u-0": {
            $row: 0,
            id: "wrong-id",
            weapon_id: "fork",
            desc_key: "upgrade.fork",
            bonus: 0.1,
          },
        },
        "tables/weapon_upgrades.csv",
      ),
    ).toThrow(TableValidationError);
  });

  test("runtimeTableContent sorts by ($row, compareKeys(id)) and strips $row and devNote", () => {
    const data = normalizeTableData(
      weapons,
      {
        fork: {
          $row: 1,
          id: "fork",
          name_key: "weapon.fork.name",
          icon: "icons/fork.png",
          attack: "sweep",
          damage: 38,
          cooldown: 0.8,
          tags: ["melee"],
          labels: [],
          note: "Design note A",
        },
        "pepper-mill": {
          $row: 0,
          id: "pepper-mill",
          name_key: "weapon.pepper.name",
          icon: "icons/pepper.png",
          attack: "burst",
          damage: 24,
          cooldown: 0.45,
          tags: ["projectile"],
          labels: [],
          note: "Design note B",
        },
      },
      "tables/weapons.csv",
    );

    const content = runtimeTableContent(weapons, data);
    expect(content.map((r) => r.id)).toEqual(["pepper-mill", "fork"]);
    expect("$row" in content[0]!).toBe(false);
    expect("note" in content[0]!).toBe(false);
    expect("note" in content[1]!).toBe(false);
  });

  test("validateDatabase checks cross-table refs, message param contracts, and asset paths", () => {
    const validWeapons = normalizeTableData(
      weapons,
      {
        fork: {
          $row: 0,
          id: "fork",
          name_key: "weapon.fork.name",
          icon: "icons/fork.png",
          attack: "sweep",
          damage: 38,
          cooldown: 0.8,
          tags: ["melee"],
          labels: [],
        },
      },
      "tables/weapons.csv",
    );
    const validUpgrades = normalizeTableData(
      weaponUpgrades,
      {
        "fork-1": {
          $row: 0,
          id: "fork-1",
          weapon_id: "fork",
          desc_key: "upgrade.bonus",
          bonus: 0.25,
        },
      },
      "tables/weapon_upgrades.csv",
    );

    const goodIssues = validateDatabase(
      db,
      { weapons: validWeapons, weapon_upgrades: validUpgrades },
      {
        messageContracts: {
          "weapon.fork.name": {},
          "upgrade.bonus": { bonus: "number" },
        },
        assets: { texture: new Set(["icons/fork.png"]) },
      },
    );
    expect(goodIssues).toEqual([]);

    // Broken FK, missing asset, and mismatched message contract (no-param column pointing to parameterized key, and wrong param name).
    const brokenUpgrades = normalizeTableData(
      weaponUpgrades,
      {
        "fork-1": {
          $row: 0,
          id: "fork-1",
          weapon_id: "missing-weapon",
          desc_key: "weapon.fork.name",
          bonus: 0.25,
        },
      },
      "tables/weapon_upgrades.csv",
    );
    const brokenIssues = validateDatabase(
      db,
      { weapons: validWeapons, weapon_upgrades: brokenUpgrades },
      {
        messageContracts: {
          "weapon.fork.name": {},
          "upgrade.bonus": { bonus: "number" },
        },
        assets: { texture: new Set(["icons/other.png"]) },
      },
    );
    expect(brokenIssues.length).toBe(3);
    expect(brokenIssues.some((i) => i.column === "icon")).toBe(true);
    expect(brokenIssues.some((i) => i.column === "weapon_id")).toBe(true);
    expect(brokenIssues.some((i) => i.column === "desc_key")).toBe(true);
  });

  test("rejects invalid table/column names, reserved keywords, and normalized export collisions", () => {
    expect(() =>
      defineTable("bad", {
        columns: { id: col.id(), $row: col.int() },
      }),
    ).toThrow();
    expect(() =>
      defineTable("123bad", {
        columns: { id: col.id() },
      }),
    ).toThrow();
    expect(() =>
      defineTable("class", {
        columns: { id: col.id() },
      }),
    ).toThrow(/reserved/i);

    const t1 = defineTable("foo_bar", { columns: { id: col.id() } });
    const t2 = defineTable("fooBar", { columns: { id: col.id() } });
    expect(() => defineDatabase({ tables: { t1, t2 } })).toThrow(/collide/i);

    expect(weapons.columns.id.title).toBe("Weapon ID");
  });

  test("handles __proto__ row IDs safely across parse, normalize, serialize, runtimeContent, and validateDatabase", () => {
    const rawIds = defineTable("raw_ids", {
      columns: {
        id: col.id({ pattern: /^.+$/ }),
        label: col.string(),
      },
    });
    const csv = "id,label\n__proto__,proto-row\nnormal,ok\n";
    const parsed = parseTableCsvToData(rawIds, csv, "tables/raw_ids.csv");
    expect(Object.hasOwn(parsed, "__proto__")).toBe(true);
    expect(Object.keys(parsed)).toEqual(["__proto__", "normal"]);
    expect(parsed["__proto__"]?.label).toBe("proto-row");

    const normalized = normalizeTableData(rawIds, parsed, "tables/raw_ids.csv");
    expect(Object.hasOwn(normalized, "__proto__")).toBe(true);
    expect(serializeTableDataToCsv(rawIds, normalized)).toBe(csv);
    expect(runtimeTableContent(rawIds, normalized).map((r) => r.id)).toEqual([
      "__proto__",
      "normal",
    ]);

    const protoDb = defineDatabase({ tables: { rawIds } });
    expect(validateDatabase(protoDb, { raw_ids: normalized })).toEqual([]);
  });
});

describe("custom single keys, composite keys, grouped child tables, constants, row rules, and database.check", () => {
  test("supports custom non-id string keys (weapon_id) and integer keys (depth) with exact duplicate/empty diagnostics", () => {
    const weaponBeams = defineTable("weapon_beams", {
      key: "weapon_id",
      columns: {
        weapon_id: col.ref(() => weapons),
        charge_sec: col.num({ exclusiveMin: 0 }),
        ticks: col.int({ min: 1 }),
      },
    });
    const floors = defineTable("floors", {
      key: "depth",
      columns: {
        depth: col.int({ min: 1, max: 12 }),
        boss: col.string(),
        boss_hp: col.int({ min: 1 }),
      },
    });
    const floorBonuses = defineTable("floor_bonuses", {
      columns: {
        id: col.id(),
        floor_depth: col.ref(() => floors),
      },
    });

    const beamsCsv = "weapon_id,charge_sec,ticks\npepper-mill,0.75,10\n";
    const beamsData = parseTableCsvToData(weaponBeams, beamsCsv, "tables/weapon_beams.csv");
    expect(beamsData["pepper-mill"]?.ticks).toBe(10);
    expect(serializeTableDataToCsv(weaponBeams, beamsData)).toBe(beamsCsv);

    // Deliberately put depth 10 before depth 2 to verify integer keys keep exact CSV row order.
    const floorsCsv = "depth,boss,boss_hp\n10,plume-shade,1850000\n2,long-borer,9500\n";
    const floorsData = parseTableCsvToData(floors, floorsCsv, "tables/floors.csv");
    expect(orderedTableRows(floorsData).map((r) => r.depth)).toEqual([10, 2]);
    expect(serializeTableDataToCsv(floors, floorsData)).toBe(floorsCsv);

    // Cross-table col.ref pointing to integer-keyed `floors` validates cleanly when present and fails when missing.
    const subDb = defineDatabase({
      tables: { weapons, weaponBeams, floors, floorBonuses },
    });
    const weaponsData = parseTableCsvToData(
      weapons,
      "id,name_key,icon,attack,damage,cooldown,crit_chance,unlocked,tags,labels,bullet_speed,note\npepper-mill,k,i,burst,24,0.45,,,,a,520,\n",
      "tables/weapons.csv",
    );
    const validBonus = parseTableCsvToData(
      floorBonuses,
      "id,floor_depth\nb1,10\n",
      "tables/floor_bonuses.csv",
    );
    expect(
      validateDatabase(subDb, {
        weapons: weaponsData,
        weapon_beams: beamsData,
        floors: floorsData,
        floor_bonuses: validBonus,
      }),
    ).toEqual([]);

    const invalidBonus = parseTableCsvToData(
      floorBonuses,
      "id,floor_depth\nb1,9\n",
      "tables/floor_bonuses.csv",
    );
    const fkIssues = validateDatabase(subDb, {
      weapons: weaponsData,
      weapon_beams: beamsData,
      floors: floorsData,
      floor_bonuses: invalidBonus,
    });
    expect(fkIssues).toEqual([
      expect.objectContaining({
        table: "floor_bonuses",
        file: "tables/floor_bonuses.csv",
        line: 2,
        row: 0,
        column: "floor_depth",
      }),
    ]);

    // Duplicate & empty integer primary key report exact table, file, row, line, column.
    try {
      parseTableCsvToData(
        floors,
        "depth,boss,boss_hp\n2,long-borer,9500\n,sludge,55000\n2,muffle-bell,15000\n",
        "tables/floors.csv",
      );
      throw new Error("expected TableValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(TableValidationError);
      const issues = (error as TableValidationError).issues;
      expect(issues).toEqual([
        expect.objectContaining({
          table: "floors",
          file: "tables/floors.csv",
          line: 3,
          row: 1,
          column: "depth",
        }),
        expect.objectContaining({
          table: "floors",
          file: "tables/floors.csv",
          line: 4,
          row: 2,
          rowId: "2",
          column: "depth",
          message: expect.stringContaining("line 2"),
        }),
      ]);
    }
  });

  test("supports 2-column and 3-column composite primary keys with lossless round-trip and collision errors", () => {
    const metaNodes = defineTable("meta_nodes", {
      key: ["id", "rank"],
      columns: {
        id: col.id(),
        rank: col.int({ min: 1 }),
        cost: col.int({ min: 1 }),
        requires: col.string({ optional: true }),
      },
    });
    const heroTraits = defineTable("hero_traits", {
      key: ["hero_id", "trait", "rank"],
      columns: {
        hero_id: col.string(),
        trait: col.string(),
        rank: col.int({ min: 1 }),
        value: col.num(),
      },
    });

    const metaCsv =
      [
        "id,rank,cost,requires",
        "draft-reroll,1,90,",
        "draft-reroll,2,200,",
        "altar-2,1,32,draft-reroll@1",
      ].join("\n") + "\n";
    const metaData = parseTableCsvToData(metaNodes, metaCsv, "tables/meta_nodes.csv");
    expect(Object.keys(metaData)).toEqual(["draft-reroll|1", "draft-reroll|2", "altar-2|1"]);
    expect(serializeTableDataToCsv(metaNodes, metaData)).toBe(metaCsv);

    // True naive-concatenation collision key pairs ("a|b" + "c" vs "a" + "b|c", and "a\\" + "b" vs "a" + "|b")
    // must NEVER collide when distinct, and MUST reject genuine duplicate escaped tuples!
    const traitsCsv =
      [
        "hero_id,trait,rank,value",
        "a|b,c,1,0.1",
        "a,b|c,1,0.2",
        "a\\,b,1,0.3",
        "a,|b,1,0.4",
        "a\\|b,c,1,0.5",
      ].join("\n") + "\n";
    const traitsData = parseTableCsvToData(heroTraits, traitsCsv, "tables/hero_traits.csv");
    expect(orderedTableRows(traitsData).length).toBe(5);
    expect(Object.keys(traitsData)).toEqual([
      "a\\|b|c|1",
      "a|b\\|c|1",
      "a\\\\|b|1",
      "a|\\|b|1",
      "a\\\\\\|b|c|1",
    ]);
    expect(serializeTableDataToCsv(heroTraits, traitsData)).toBe(traitsCsv);

    // Genuine duplicate on an escaped pipe tuple ("a|b", "c", 1) is strictly rejected!
    expect(() =>
      parseTableCsvToData(
        heroTraits,
        "hero_id,trait,rank,value\na|b,c,1,0.1\na,b|c,1,0.2\na|b,c,1,0.9\n",
        "tables/hero_traits.csv",
      ),
    ).toThrow(/Duplicate composite primary key/);

    // Duplicate 3-column composite key reports exact table, file, line, row, column.
    try {
      parseTableCsvToData(
        heroTraits,
        "hero_id,trait,rank,value\nclassic,stubborn,1,0.05\nclassic,stubborn,2,0.1\nclassic,stubborn,1,0.15\n",
        "tables/hero_traits.csv",
      );
      throw new Error("expected TableValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(TableValidationError);
      expect((error as TableValidationError).issues).toEqual([
        expect.objectContaining({
          table: "hero_traits",
          file: "tables/hero_traits.csv",
          line: 4,
          row: 2,
          column: "rank",
          message: expect.stringContaining("line 2"),
        }),
      ]);
    }
  });

  test("enforces mutual exclusion between key and groupBy and strictly preserves scrambled CSV order in groupBy tables", () => {
    expect(() =>
      defineTable("invalid_both", {
        // @ts-expect-error key and groupBy are mutually exclusive
        key: "id",
        groupBy: "id",
        columns: { id: col.id() },
      }),
    ).toThrow(/cannot specify both "key" and "groupBy"/);

    const bosses = defineTable("bosses", {
      columns: { id: col.id() },
    });
    const bossMoves = defineTable("boss_moves", {
      groupBy: ["boss", "phase"],
      columns: {
        boss: col.ref(() => bosses),
        phase: col.int({ min: 0 }),
        kind: col.enum(["chase", "burst", "slam"] as const),
        duration_sec: col.num({ optional: true }),
      },
    });

    // Scrambled order: muffle-bell before bone-crown, phase 1 before phase 0, plus duplicate identical rows!
    const scrambledCsv =
      [
        "boss,phase,kind,duration_sec",
        "muffle-bell,1,slam,0.9",
        "bone-crown,0,chase,2",
        "bone-crown,0,burst,",
        "bone-crown,0,chase,2",
        "muffle-bell,0,chase,1.6",
      ].join("\n") + "\n";

    const parsed = parseTableCsvToData(bossMoves, scrambledCsv, "tables/boss_moves.csv");
    expect(serializeTableDataToCsv(bossMoves, parsed)).toBe(scrambledCsv);
    expect(runtimeTableContent(bossMoves, parsed)).toEqual([
      { boss: "muffle-bell", phase: 1, kind: "slam", duration_sec: 0.9 },
      { boss: "bone-crown", phase: 0, kind: "chase", duration_sec: 2 },
      { boss: "bone-crown", phase: 0, kind: "burst" },
      { boss: "bone-crown", phase: 0, kind: "chase", duration_sec: 2 },
      { boss: "muffle-bell", phase: 0, kind: "chase", duration_sec: 1.6 },
    ]);

    // Array input to normalizeTableData with >10 items preserves exact array order (never lexicographical "10" before "2").
    const twelveRows = Array.from({ length: 12 }, (_, i) => ({
      boss: "bone-crown",
      phase: i,
      kind: "chase" as const,
      duration_sec: i + 0.5,
    }));
    const normTwelve = normalizeTableData(bossMoves, twelveRows, "tables/boss_moves.csv");
    expect(runtimeTableContent(bossMoves, normTwelve).map((r) => r.phase)).toEqual(
      Array.from({ length: 12 }, (_, i) => i),
    );
  });

  test("validates typed key-value constants tables (custom units, pinned entries, and built-in scalar types) and conditional row rules (onlyFor + checkRow)", () => {
    const constants = defineConstantsTable("constants", {
      units: {
        ratio: col.num({ min: 0 }),
        chance: col.ratio(),
        count: col.int({ min: 0 }),
        step: col.int({ min: 1 }),
        bool: col.bool(),
        label: col.string(),
      },
      entries: {
        hero_foot_y_ratio: "ratio",
        upgrade_choices: "count",
        depth_step: "step",
        drop_chance: "chance",
        debug_mode: "bool",
        banner: "label",
      },
      devNoteColumn: "note",
      checkRow(row, ctx) {
        if (row.id === "hero_foot_y_ratio") {
          const narrowedVal: number = row.value;
          const narrowedUnit: "ratio" = row.unit;
          void narrowedUnit;
          if (narrowedVal <= 0 || narrowedVal > 1) {
            ctx.error("value", "hero_foot_y_ratio must be in (0, 1]");
          }
        }
        if (row.id === "debug_mode") {
          const narrowedBool: boolean = row.value;
          void narrowedBool;
        }
      },
    });

    const validCsv =
      [
        "id,value,unit,note",
        "hero_foot_y_ratio,0.45,ratio,Foot ellipse ratio",
        "upgrade_choices,3,count,",
        "depth_step,2,step,",
        "drop_chance,0.25,chance,",
        "debug_mode,false,bool,",
        "banner,Sample Game,label,",
      ].join("\n") + "\n";

    const parsed = parseTableCsvToData(constants, validCsv, "tables/constants.csv");
    expect(parsed.hero_foot_y_ratio?.value).toBe(0.45);
    expect(parsed.upgrade_choices?.value).toBe(3);
    expect(parsed.debug_mode?.value).toBe(false);
    expect(parsed.banner?.value).toBe("Sample Game");
    expect(serializeTableDataToCsv(constants, parsed)).toBe(validCsv);
    expect("note" in runtimeTableContent(constants, parsed)[0]!).toBe(false);

    // Invalid unit, float in count, 0 in step, >1 in chance, checkRow violation, unknown constant, and missing constant.
    const badConstCsv =
      [
        "id,value,unit,note",
        "hero_foot_y_ratio,0,ratio,",
        "upgrade_choices,3.5,count,",
        "depth_step,0,step,",
        "drop_chance,1.5,px,",
        "unknown_const,1,ratio,",
      ].join("\n") + "\n";

    try {
      parseTableCsvToData(constants, badConstCsv, "tables/constants.csv");
      throw new Error("expected TableValidationError");
    } catch (error) {
      expect(error).toBeInstanceOf(TableValidationError);
      const issues = (error as TableValidationError).issues;
      // Line 2: checkRow failed on hero_foot_y_ratio.value
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 2,
          rowId: "hero_foot_y_ratio",
          column: "value",
        }),
      );
      // Line 3: 3.5 is not an integer for unit=count
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 3,
          rowId: "upgrade_choices",
          column: "value",
        }),
      );
      // Line 4: 0 < 1 for unit=step
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 4,
          rowId: "depth_step",
          column: "value",
        }),
      );
      // Line 5: unknown unit "px" on drop_chance
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 5,
          rowId: "drop_chance",
          column: "unit",
        }),
      );
      // Line 6: undeclared constant "unknown_const"
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 6,
          rowId: "unknown_const",
          column: "id",
        }),
      );
      // Missing constants debug_mode & banner reported at line 1 on column "id"
      expect(issues).toContainEqual(
        expect.objectContaining({
          table: "constants",
          line: 1,
          rowId: "debug_mode",
          column: "id",
        }),
      );
    }

    // Built-in `key,type,value` constants table without custom `units` map.
    const kvConsts = defineConstantsTable("kv_consts", {
      keyColumn: "key",
      typeColumn: "type",
      valueColumn: "value",
    });
    const kvCsv =
      "key,type,value\nmax_hp,int,100\ngravity,float,9.8\nenabled,bool,true\ntitle,string,Hi\n";
    const kvData = parseTableCsvToData(kvConsts, kvCsv, "tables/kv_consts.csv");
    expect(serializeTableDataToCsv(kvConsts, kvData)).toBe(kvCsv);

    // Conditional column rules (`onlyFor` with required: true and optional) + `checkRow` on `defineTable`.
    const combatWeapons = defineTable("combat_weapons", {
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
        min_dmg: col.int({ min: 1 }),
        max_dmg: col.int({ min: 1 }),
      },
      checkRow(row, ctx) {
        if (row.max_dmg < row.min_dmg) {
          ctx.error("max_dmg", "max_dmg cannot be less than min_dmg");
        }
      },
    });

    const goodWeaponsCsv =
      [
        "id,attack,arc,cleave_bonus,min_dmg,max_dmg",
        "fork,sweep,110,0.2,10,20",
        "spear,thrust,,,12,18",
        "pepper,burst,,,5,8",
      ].join("\n") + "\n";
    expect(
      serializeTableDataToCsv(
        combatWeapons,
        parseTableCsvToData(combatWeapons, goodWeaponsCsv, "tables/combat_weapons.csv"),
      ),
    ).toBe(goodWeaponsCsv);

    const badRulesCsv =
      [
        "id,attack,arc,cleave_bonus,min_dmg,max_dmg",
        "fork,sweep,,0.2,10,20",
        "pepper,burst,90,0.1,20,10",
      ].join("\n") + "\n";
    try {
      parseTableCsvToData(combatWeapons, badRulesCsv, "tables/combat_weapons.csv");
      throw new Error("expected TableValidationError");
    } catch (error) {
      const issues = (error as TableValidationError).issues;
      // Line 2: sweep missing required `arc`
      expect(issues).toContainEqual(
        expect.objectContaining({ line: 2, row: 0, rowId: "fork", column: "arc" }),
      );
      // Line 3: burst forbidden `arc` and `cleave_bonus`
      expect(issues).toContainEqual(
        expect.objectContaining({ line: 3, row: 1, rowId: "pepper", column: "arc" }),
      );
      expect(issues).toContainEqual(
        expect.objectContaining({ line: 3, row: 1, rowId: "pepper", column: "cleave_bonus" }),
      );
    }

    // Line with valid `onlyFor` but violated `checkRow` (`max_dmg < min_dmg`):
    try {
      parseTableCsvToData(
        combatWeapons,
        "id,attack,arc,cleave_bonus,min_dmg,max_dmg\npepper,burst,,,25,10\n",
        "tables/combat_weapons.csv",
      );
      throw new Error("expected TableValidationError");
    } catch (error) {
      expect((error as TableValidationError).issues).toEqual([
        expect.objectContaining({
          table: "combat_weapons",
          file: "tables/combat_weapons.csv",
          line: 2,
          row: 0,
          rowId: "pepper",
          column: "max_dmg",
          message: "max_dmg cannot be less than min_dmg",
        }),
      ]);
    }
  });

  test("executes defineDatabase check hook for cross-table invariants and DAG cycle detection with exact file/row/line/column", () => {
    const bosses = defineTable("bosses", {
      columns: { id: col.id() },
    });
    const bossPhases = defineTable("boss_phases", {
      key: ["boss", "phase"],
      columns: {
        boss: col.ref(() => bosses),
        phase: col.int({ min: 0 }),
      },
    });
    const bossMoves = defineTable("boss_moves", {
      groupBy: ["boss", "phase"],
      columns: {
        boss: col.ref(() => bosses),
        phase: col.int({ min: 0 }),
        kind: col.enum(["chase", "slam"] as const),
      },
    });
    const metaNodes = defineTable("meta_nodes", {
      key: ["id", "rank"],
      columns: {
        id: col.id(),
        rank: col.int({ min: 1 }),
        requires: col.list(col.string()),
      },
    });

    const gameDb = defineDatabase({
      dir: "tables",
      tables: { bosses, bossPhases, bossMoves, metaNodes },
      check(views, ctx) {
        // 1. Every (boss, phase) in boss_phases must have at least 1 move in boss_moves.
        for (const phaseRow of views.bossPhases.rows) {
          if (views.bossMoves.byGroup(phaseRow.boss, phaseRow.phase).length === 0) {
            ctx.error(
              bossPhases,
              phaseRow,
              "phase",
              `Boss "${phaseRow.boss}" phase ${phaseRow.phase} has no moves in boss_moves.csv`,
            );
          }
        }

        // 2. Meta nodes `requires` ("<id>@<rank>") must exist and form a DAG (no cycles).
        const parseReq = (token: string): readonly [string, number] | null => {
          const m = /^([a-z0-9-]+)@(\d+)$/.exec(token);
          return m ? [m[1]!, Number(m[2]!)] : null;
        };

        for (const node of views.metaNodes.rows) {
          for (const req of node.requires) {
            const parsed = parseReq(req);
            if (!parsed || !views.metaNodes.has(parsed[0], parsed[1])) {
              ctx.error(metaNodes, node, "requires", `Prerequisite node "${req}" does not exist`);
            }
          }
        }

        const state = new Map<string, "visiting" | "done">();
        const keyOf = (id: string, rank: number) => `${id}@${rank}`;
        const visit = (id: string, rank: number, trail: readonly string[]): boolean => {
          const k = keyOf(id, rank);
          const st = state.get(k);
          if (st === "done") return false;
          if (st === "visiting") {
            const node = views.metaNodes.get(id, rank);
            ctx.error(
              metaNodes,
              node,
              "requires",
              `Prerequisite cycle detected: ${[...trail, k].join(" -> ")}`,
            );
            return true;
          }
          state.set(k, "visiting");
          const node = views.metaNodes.tryGet(id, rank);
          if (node) {
            for (const req of node.requires) {
              const parsed = parseReq(req);
              if (parsed && views.metaNodes.has(parsed[0], parsed[1])) {
                if (visit(parsed[0], parsed[1], [...trail, k])) {
                  state.set(k, "done");
                  return true;
                }
              }
            }
          }
          state.set(k, "done");
          return false;
        };

        for (const node of views.metaNodes.rows) {
          visit(node.id, node.rank, []);
        }
      },
    });

    const bossesData = parseTableCsvToData(bosses, "id\nbone-crown\n", "tables/bosses.csv");
    const phasesData = parseTableCsvToData(
      bossPhases,
      "boss,phase\nbone-crown,0\nbone-crown,1\n",
      "tables/boss_phases.csv",
    );
    const movesMissingPhase1 = parseTableCsvToData(
      bossMoves,
      "boss,phase,kind\nbone-crown,0,chase\n",
      "tables/boss_moves.csv",
    );
    const cyclicMeta = parseTableCsvToData(
      metaNodes,
      [
        "id,rank,requires",
        "draft-4,1,",
        "altar-2,1,forge-tier-2@1",
        "forge-tier-2,1,altar-2@1",
        "orphan,1,missing-node@1",
      ].join("\n") + "\n",
      "tables/meta_nodes.csv",
    );

    const issues = validateDatabase(gameDb, {
      bosses: bossesData,
      boss_phases: phasesData,
      boss_moves: movesMissingPhase1,
      meta_nodes: cyclicMeta,
    });

    expect(issues).toContainEqual(
      expect.objectContaining({
        table: "boss_phases",
        file: "tables/boss_phases.csv",
        line: 3,
        row: 1,
        rowId: "bone-crown|1",
        column: "phase",
        message: expect.stringContaining("has no moves in boss_moves.csv"),
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        table: "meta_nodes",
        file: "tables/meta_nodes.csv",
        line: 3,
        row: 1,
        rowId: "altar-2|1",
        column: "requires",
        message: expect.stringContaining("cycle detected"),
      }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        table: "meta_nodes",
        file: "tables/meta_nodes.csv",
        line: 5,
        row: 3,
        rowId: "orphan|1",
        column: "requires",
        message: 'Prerequisite node "missing-node@1" does not exist',
      }),
    );
  });

  function makeOrderRefFixture() {
    const checkRowLog: Array<{
      readonly depth: number;
      readonly rowIndex: number;
      readonly line?: number;
    }> = [];
    const floors = defineTable("floors", {
      key: "depth",
      columns: { depth: col.int({ min: 1 }), label: col.string() },
      checkRow(row, ctx) {
        checkRowLog.push({
          depth: row.depth,
          rowIndex: ctx.rowIndex,
          ...(ctx.line !== undefined && { line: ctx.line }),
        });
        if (ctx.rowIndex === 0 && row.depth !== 10) {
          ctx.error("depth", `First row depth must be 10, got ${row.depth}`);
        }
      },
    });
    const floorRules = defineTable("floor_rules", {
      key: "floor_depth",
      columns: { floor_depth: col.ref(() => floors), hazard: col.string() },
    });
    const waveSpawns = defineTable("wave_spawns", {
      groupBy: ["rule_depth", "wave"],
      columns: {
        rule_depth: col.ref(() => floorRules),
        wave: col.int({ min: 1 }),
        count: col.int({ min: 1 }),
      },
    });
    return { checkRowLog, floors, floorRules, waveSpawns };
  }

  test("chained int col.ref preserves numeric keys, canonical [10, 2] checkRow order, and non-fallback PK errors", () => {
    const { checkRowLog, floors, floorRules, waveSpawns } = makeOrderRefFixture();
    const numericConsts = defineConstantsTable("numeric_consts", {
      checkRow(row, ctx) {
        const numVal: number = row.value;
        // @ts-expect-error default constants value is strictly number, not boolean
        const _badBool: boolean = row.value;
        void _badBool;
        if (numVal < 0) ctx.error("value", "cannot be negative");
      },
    });
    const chainDb = defineDatabase({
      dir: "tables",
      tables: { floors, floorRules, waveSpawns, numericConsts },
      check(views, ctx) {
        const ruleIds: readonly number[] = views.floorRules.ids;
        const spawnGroupKeys: readonly (readonly [number, number])[] = views.waveSpawns.groupKeys();
        const firstSpawnDepth: number = views.waveSpawns.rows[0]!.rule_depth;
        const defaultConstVal: number | undefined = views.numericConsts.tryGet("gravity");
        void [ruleIds, spawnGroupKeys, firstSpawnDepth, defaultConstVal];
        if (!views.floors.has(1)) {
          ctx.error(floors, 1, "label", "Missing primary key 1 must not fall back to row index 1");
        }
      },
    });

    const parsedFloors = parseTableCsvToData(
      floors,
      'depth,label\r\n10,"Boss ""Ten""\r\nArena"\r\n2,Second\r\n',
      "override_dir/floors.csv",
    );
    expect(checkRowLog).toEqual([
      { depth: 10, rowIndex: 0, line: 2 },
      { depth: 2, rowIndex: 1, line: 4 },
    ]);

    checkRowLog.length = 0;
    normalizeTableData(
      floors,
      { "10": { $row: 0, depth: 10, label: "Ten" }, "2": { $row: 1, depth: 2, label: "Two" } },
      "override_dir/floors.csv",
    );
    expect(checkRowLog).toEqual([
      { depth: 10, rowIndex: 0 },
      { depth: 2, rowIndex: 1 },
    ]);

    const parsedRules = parseTableCsvToData(
      floorRules,
      "floor_depth,hazard\n10,lava\n2,ice\n",
      "override_dir/floor_rules.csv",
    );
    const parsedSpawns = parseTableCsvToData(
      waveSpawns,
      "rule_depth,wave,count\n10,1,8\n2,1,4\n",
      "override_dir/wave_spawns.csv",
    );
    expect(parsedRules["10"]?.floor_depth).toBe(10);
    expect(typeof parsedRules["10"]?.floor_depth).toBe("number");
    expect(orderedTableRows(parsedSpawns)[0]?.rule_depth).toBe(10);
    expect(serializeTableDataToCsv(waveSpawns, parsedSpawns)).toBe(
      "rule_depth,wave,count\n10,1,8\n2,1,4\n",
    );

    const parsedConsts = parseTableCsvToData(
      numericConsts,
      "id,value\ngravity,9.8\n",
      "override_dir/numeric_consts.csv",
    );
    checkRowLog.length = 0;
    const dbIssues = validateDatabase(
      chainDb,
      {
        floors: parsedFloors,
        floor_rules: parsedRules,
        wave_spawns: parsedSpawns,
        numeric_consts: parsedConsts,
      },
      { dir: "override_dir" },
    );
    expect(checkRowLog).toEqual([]);
    expect(dbIssues).toEqual([
      {
        table: "floors",
        file: "override_dir/floors.csv",
        path: "1.label",
        rowId: "1",
        column: "label",
        message: "Missing primary key 1 must not fall back to row index 1",
      },
    ]);
  });

  test("deep-freezes col.list, rows, and constants across parse, normalize, checkRow, and db.check, and narrows BUILTIN_CONSTANT_TYPES", () => {
    const waves = defineTable("waves", {
      columns: { id: col.id(), nums: col.list(col.int({ min: 1 })) },
    });
    const wavesDb = defineDatabase({ tables: { waves } });

    const parsedWaves = parseTableCsvToData(waves, "id,nums\nw1,3|5|8\n", "tables/waves.csv");
    expect(Object.isFrozen(parsedWaves)).toBe(true);
    expect(Object.isFrozen(parsedWaves.w1)).toBe(true);
    expect(Object.isFrozen(parsedWaves.w1!.nums)).toBe(true);
    expect(() => {
      (parsedWaves.w1!.nums as unknown[]).push("poison");
    }).toThrow(TypeError);
    expect(() => {
      (parsedWaves.w1!.nums as unknown[])[0] = "poison";
    }).toThrow(TypeError);
    expect(validateDatabase(wavesDb, { waves: parsedWaves })).toEqual([]);
    expect(runtimeTableContent(waves, parsedWaves)).toEqual([{ id: "w1", nums: [3, 5, 8] }]);

    const callerList: unknown[] = [2, 4];
    const normWaves = normalizeTableData(
      waves,
      { w1: { $row: 0, id: "w1", nums: callerList } },
      "tables/waves.csv",
    );
    callerList.push("external-mutation");
    expect(() => {
      (normWaves.w1!.nums as unknown[]).push("direct");
    }).toThrow(TypeError);
    expect(runtimeTableContent(waves, normWaves)).toEqual([{ id: "w1", nums: [2, 4] }]);

    const mutatingListTable = defineTable("mutating_waves", {
      columns: { id: col.id(), nums: col.list(col.int()) },
      checkRow(row) {
        expect(Object.isFrozen(row)).toBe(true);
        expect(Object.isFrozen(row.nums)).toBe(true);
        (row.nums as unknown[]).push("bad");
      },
    });
    expect(() =>
      parseTableCsvToData(mutatingListTable, "id,nums\nw1,1|2\n", "tables/mutating_waves.csv"),
    ).toThrow(TypeError);
    expect(() =>
      parseTableCsvToData(mutatingListTable, "id,nums\nw_empty,\n", "tables/mutating_waves.csv"),
    ).toThrow(TypeError);
    expect(() =>
      normalizeTableData(
        mutatingListTable,
        { w1: { $row: 0, id: "w1", nums: [1, 2] } },
        "tables/mutating_waves.csv",
      ),
    ).toThrow(TypeError);
    expect(() =>
      validateDatabase(defineDatabase({ tables: { mutatingListTable } }), {
        mutating_waves: { w1: { $row: 0, id: "w1", nums: [1, 2] } },
      }),
    ).toThrow(TypeError);

    const mutatingRowObjTable = defineTable("mutating_row_obj", {
      columns: { id: col.id(), count: col.int() },
      checkRow(row) {
        (row as Record<string, unknown>).count = "polluted";
      },
    });
    expect(() =>
      parseTableCsvToData(mutatingRowObjTable, "id,count\nr1,5\n", "tables/mutating_row_obj.csv"),
    ).toThrow(TypeError);

    const catchingCheckRowTable = defineTable("catching_waves", {
      columns: { id: col.id(), nums: col.list(col.int()) },
      checkRow(row) {
        try {
          (row.nums as unknown[]).push("bad");
        } catch {
          // Swallowed inside user hook
        }
      },
    });
    const parsedClean = parseTableCsvToData(
      catchingCheckRowTable,
      "id,nums\nw1,10|20\n",
      "tables/catching_waves.csv",
    );
    expect(parsedClean.w1!.nums).toEqual([10, 20]);

    const builtinConsts = defineConstantsTable("builtin_consts", {
      entries: { enabled: "bool", max_hp: "int", greeting: "string" },
      checkRow(row, ctx) {
        if (row.id === "enabled") {
          const exactBool: boolean = row.value;
          // @ts-expect-error narrowed built-in "bool" entry is strictly boolean, not number
          const _notNum: number = row.value;
          void [exactBool, _notNum];
        } else if (row.id === "max_hp") {
          const exactNum: number = row.value;
          // @ts-expect-error narrowed built-in "int" entry is strictly number, not string
          const _notStr: string = row.value;
          void _notStr;
          if (exactNum <= 0) ctx.error("value", "max_hp must be > 0");
        } else {
          const exactStr: string = row.value;
          void exactStr;
        }
      },
    });
    expect(() =>
      defineConstantsTable("bad_builtin_unit", {
        entries: {
          // @ts-expect-error "boolean" is not a valid BUILTIN_CONSTANT_TYPES key ("bool" is)
          flag: "boolean",
        },
      }),
    ).toThrow(/unknown unit\/type "boolean"/);

    const constsRoot = parseTableCsvToData(
      builtinConsts,
      "id,value\nenabled,true\nmax_hp,100\ngreeting,hello\n",
      "tables/builtin_consts.csv",
    );
    const dbCheckFreeze = defineDatabase({
      tables: { waves, builtinConsts },
      check(views) {
        const flag: boolean = views.builtinConsts.values.enabled;
        const hp: number = views.builtinConsts.get("max_hp");
        const greet: string = views.builtinConsts.values.greeting;
        // @ts-expect-error `enabled` in DecodedDatabaseViews is strictly boolean, not string
        const _wrongFlag: string = views.builtinConsts.values.enabled;
        void [flag, hp, greet, _wrongFlag];
        expect(Object.isFrozen(views)).toBe(true);
        expect(Object.isFrozen(views.builtinConsts.values)).toBe(true);
        expect(Object.isFrozen(views.waves.rows[0])).toBe(true);
        expect(Object.isFrozen(views.waves.rows[0]!.nums)).toBe(true);
        (views.waves.rows[0]!.nums as unknown[]).push("bad");
      },
    });
    expect(() =>
      validateDatabase(dbCheckFreeze, { waves: parsedWaves, builtin_consts: constsRoot }),
    ).toThrow(TypeError);
    expect(parsedWaves.w1!.nums).toEqual([3, 5, 8]);
  });

  test("preserves exact line/columnOffset diagnostics across CRLF multiline cells, headers, and row width errors", () => {
    const { floors } = makeOrderRefFixture();
    const waves = defineTable("waves", {
      columns: { id: col.id(), enemy_counts: col.list(col.int({ min: 1 })) },
    });

    const cases: ReadonlyArray<{
      readonly table: Parameters<typeof parseTableCsvToData>[0];
      readonly csv: string;
      readonly file: string;
      readonly expectedIssue: Record<string, unknown>;
    }> = [
      {
        table: floors,
        csv: 'depth,label\r\n10,"line 1 ""quoted""\r\nline 2 ""quoted"""\r\nbad_int,AfterMultiline\r\n',
        file: "override_dir/floors.csv",
        expectedIssue: {
          table: "floors",
          file: "override_dir/floors.csv",
          line: 4,
          columnOffset: 1,
          row: 1,
          column: "depth",
        },
      },
      {
        table: waves,
        csv: '"bad\r\nheader",enemy_counts,enemy_counts\r\nw1,1,2\r\n',
        file: "override/waves.csv",
        expectedIssue: {
          table: "waves",
          file: "override/waves.csv",
          line: 2,
          columnOffset: 22,
          column: "enemy_counts",
        },
      },
      {
        table: waves,
        csv: "id,enemy_counts\r\nw1,1\r\nw2,2,extra\r\n",
        file: "override/waves.csv",
        expectedIssue: {
          table: "waves",
          file: "override/waves.csv",
          line: 3,
          columnOffset: 6,
          row: 1,
          path: "row[1]",
        },
      },
    ];

    for (const tc of cases) {
      let caught: TableValidationError | undefined;
      try {
        parseTableCsvToData(tc.table, tc.csv, tc.file);
      } catch (error) {
        caught = error as TableValidationError;
      }
      expect(caught).toBeInstanceOf(TableValidationError);
      expect(caught!.issues).toContainEqual(expect.objectContaining(tc.expectedIssue));
    }
  });
});
