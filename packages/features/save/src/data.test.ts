import { describe, expect, test } from "bun:test";
import { Effect, Schema, SchemaGetter } from "effect";

import { editSparse } from "./edit";
import { defineSave, pinned, repairWith, withDefault, type SaveKind } from "./index";
import { kindInternal } from "./internal";

/** Everything a settings or progress schema is made of; `d` are the defaults, which an update of the game changes. */
const schemaWith = (d: {
  music: number;
  keys: string[];
  heroes: Record<string, { level: number }>;
}) =>
  Schema.Struct({
    audio: Schema.Struct({
      music: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(d.music)),
      ),
      sfx: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
    }).pipe(Schema.withDecodingDefaultKey(Effect.succeed({}))),
    keys: Schema.Array(Schema.String).pipe(Schema.withDecodingDefaultKey(Effect.succeed(d.keys))),
    heroes: Schema.Record(
      Schema.String,
      Schema.Struct({
        level: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 99 })),
        skin: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("plain"))),
      }),
    ).pipe(
      Schema.withDecodingDefaultKey(
        Effect.succeed(
          Object.fromEntries(
            Object.entries(d.heroes).map(([id, hero]) => [id, { ...hero, skin: "plain" }]),
          ),
        ),
      ),
    ),
    coins: pinned(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(d.music * 100)))),
    language: Schema.optionalKey(Schema.String),
  });
const before = { music: 0.8, keys: ["Space"], heroes: { ann: { level: 1 }, bob: { level: 1 } } };
const after = {
  music: 0.6,
  keys: ["KeyJ"],
  heroes: { ann: { level: 2 }, bob: { level: 2 }, cat: { level: 5 } },
};
const V1 = defineSave("all", 1, schemaWith(before));
/** The same version with other defaults: changing a default needs no migration. */
const Updated = defineSave("all", 1, schemaWith(after));

type Value = (typeof V1.schema)["Type"];

/** Applies edits to a fresh save of the old game and loads the result with the updated one. */
function afterUpdate(...edits: Parameters<typeof editSparse<Value>>[3][]): Value {
  let state = kindInternal(V1).check({ data: {}, removed: [] }, "test");
  for (const change of edits) {
    state = kindInternal(V1).check(
      editSparse(V1.schema, state.sparse, state.value, change),
      "test",
    );
  }
  const read = kindInternal(Updated).read(1, JSON.parse(JSON.stringify(state.sparse)), false);
  if (!read.ok) throw new Error(read.message);
  return read.value;
}

describe("defaults changed by an update", () => {
  test("reach whoever never chose a value, except where data is pinned", () => {
    expect(afterUpdate()).toEqual({
      audio: { music: 0.6, sfx: 1 },
      keys: ["KeyJ"],
      heroes: {
        ann: { level: 2, skin: "plain" },
        bob: { level: 2, skin: "plain" },
        cat: { level: 5, skin: "plain" },
      },
      coins: 80,
    });
  });

  test("leave a chosen value alone, also one that equalled the old default", () => {
    const value = afterUpdate((d) => {
      d.audio.music = 0.8;
      d.keys = ["Space"];
      (d.heroes["ann"] as { level: number }).level = 1;
    });
    expect(value.audio).toEqual({ music: 0.8, sfx: 1 });
    expect(value.keys).toEqual(["Space"]);
    expect(value.heroes["ann"]?.level).toBe(1);
    expect(value.heroes["bob"]?.level).toBe(2);
  });

  test("a list is chosen as a whole by any change in it", () => {
    expect(afterUpdate((d) => void d.keys.push("KeyW")).keys).toEqual(["Space", "KeyW"]);
    expect(afterUpdate((d) => void d.keys.splice(0, 1)).keys).toEqual([]);
  });

  test("a deleted default entry stays deleted, and a reset one comes back with the new default", () => {
    const removed = afterUpdate((d) => void delete d.heroes["ann"]);
    expect(Object.keys(removed.heroes).sort()).toEqual(["bob", "cat"]);
    const reset = afterUpdate(
      (d) => void delete d.heroes["ann"],
      (d, reset) => reset(d.heroes, "ann"),
    );
    expect(reset.heroes["ann"]?.level).toBe(2);
    const replaced = afterUpdate((d) => {
      d.heroes = { dan: { level: 3, skin: "red" } };
    });
    expect(Object.keys(replaced.heroes).sort()).toEqual(["cat", "dan"]);
  });

  test("a reset field follows the new default again; the last thing done in an edit counts", () => {
    const reset = afterUpdate(
      (d) => {
        d.audio.music = 0.1;
        d.audio.sfx = 0.2;
      },
      (d, undo) => {
        undo(d.audio, "music");
        expect(d.audio.music).toBe(0.8);
      },
    );
    expect(reset.audio).toEqual({ music: 0.6, sfx: 0.2 });
    const setAgain = afterUpdate((d, undo) => {
      undo(d, "audio");
      d.audio.music = 0.3;
    });
    expect(setAgain.audio.music).toBe(0.3);
  });

  test("a pinned record gets no new default entries", () => {
    const kind = (ids: string[]) =>
      defineSave(
        "party",
        1,
        Schema.Struct({
          party: pinned(
            Schema.Record(Schema.String, Schema.Int).pipe(
              Schema.withDecodingDefaultKey(
                Effect.succeed(Object.fromEntries(ids.map((id) => [id, 1]))),
              ),
            ),
          ),
        }),
      );
    const stored = kindInternal(kind(["a"])).encode({}, "test");
    const read = kindInternal(kind(["a", "b"])).read(1, stored, false);
    expect(read.ok && read.value).toEqual({ party: { a: 1 } });
  });
});

test("what is pinned keeps its value inside lists, and when the schema is refined afterwards", () => {
  const kind = (hp: number) =>
    defineSave(
      "run",
      1,
      Schema.Struct({
        coins: pinned(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(hp)))).annotate({
          description: "at the start",
        }),
        party: pinned(
          Schema.Array(
            Schema.Struct({
              id: Schema.String,
              hp: Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(hp))),
            }),
          ).check(Schema.isMinLength(1)),
        ),
        bag: Schema.Array(
          Schema.Struct({
            id: Schema.String,
            uses: pinned(Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(hp)))),
          }),
        ),
      }),
    );
  const stored = kindInternal(kind(100)).encode(
    { party: [{ id: "ann" }], bag: [{ id: "pan" }] },
    "test",
  );
  const read = kindInternal(kind(20)).read(1, JSON.parse(JSON.stringify(stored)), false);
  expect(read.ok && read.value).toEqual({
    coins: 100,
    party: [{ id: "ann", hp: 100 }],
    bag: [{ id: "pan", uses: 100 }],
  });
});

test("a field left out of a value that replaces a default stays left out", () => {
  const kind = defineSave(
    "pet",
    1,
    Schema.Struct({
      egg: Schema.Struct({ pet: Schema.optionalKey(Schema.String), level: Schema.Int }).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed({ pet: "cat", level: 1 })),
      ),
    }),
  );
  const start = kindInternal(kind).check({ data: {}, removed: [] }, "test");
  const edits: Parameters<typeof editSparse<typeof start.value>>[3][] = [
    (d) => void (d.egg = { level: 2 }),
    (d) => void delete d.egg.pet,
  ];
  for (const change of edits) {
    const { value } = kindInternal(kind).check(
      editSparse(kind.schema, start.sparse, start.value, change),
      "test",
    );
    expect("pet" in value.egg).toBe(false);
  }
});

test("a type that stored text cannot hold, or that changes with every load, is refused when it is defined", () => {
  const types: Record<string, Schema.Decoder<unknown>> = {
    set: Schema.ReadonlySet(Schema.String),
    map: Schema.ReadonlyMap(Schema.String, Schema.Int),
    date: Schema.Date,
    bigint: Schema.BigInt,
    transform: Schema.Int.pipe(
      Schema.decodeTo(Schema.Int, {
        decode: SchemaGetter.transform((n) => n * 2),
        encode: SchemaGetter.transform((n) => n / 2),
      }),
    ),
  };
  for (const [name, type] of Object.entries(types)) {
    const define = () => defineSave("x", 1, Schema.Struct({ bag: Schema.Array(type) }));
    expect(define).toThrow(`[save] "x" bag.*: ${name} cannot be saved`);
  }
});

describe("migrations", () => {
  const V2 = V1.next(
    2,
    Schema.Struct({
      music: Schema.Number.pipe(Schema.withDecodingDefaultKey(Effect.succeed(0.5))),
      heroes: Schema.Record(Schema.String, Schema.Int).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed({ ann: 7 })),
      ),
      total: Schema.Int,
    }),
    (old, { filled, removed }) => {
      // The record moved, so the note that `ann` was deleted has to move along; here it keeps its name.
      expect(removed).toEqual([["heroes", "ann"]]);
      const heroes = Object.entries(old.heroes ?? {}).flatMap(([id, h]) =>
        h?.level !== undefined ? ([[id, h.level]] as const) : [],
      );
      return {
        ...(old.audio?.music !== undefined && { music: old.audio.music }),
        heroes: Object.fromEntries(heroes),
        total: Object.keys(filled.heroes).length,
      };
    },
  );

  test("see only what was set, so that the rest follows the new version's defaults", () => {
    const start = kindInternal(V1).check({ data: {}, removed: [] }, "test");
    const { data, removed } = editSparse(V1.schema, start.sparse, start.value, (d) => {
      delete d.heroes["ann"];
      (d.heroes["bob"] as { level: number }).level = 4;
    });
    const stored = JSON.stringify({ data, removed });
    const original = JSON.parse(stored);
    const read = kindInternal(V2).read(1, original, false);
    expect(read.ok && read.value).toEqual({ music: 0.5, heroes: { bob: 4 }, total: 1 });
    expect(JSON.stringify(original)).toBe(stored);
  });

  test("nested structs under outer defaults are typed as sparse in migrate input and return", () => {
    const HeroV1 = defineSave(
      "hero",
      1,
      Schema.Struct({
        hero: withDefault(Schema.Struct({ id: Schema.String, level: Schema.Int }), {
          id: "ann",
          level: 1,
        }),
        audio: Schema.Struct({ music: withDefault(Schema.Number, 0.8) }),
      }),
    );
    const HeroV2 = HeroV1.next(
      2,
      Schema.Struct({
        hero: withDefault(Schema.Struct({ id: Schema.String, rank: Schema.Int }), {
          id: "bob",
          rank: 1,
        }),
        audio: Schema.Struct({ music: withDefault(Schema.Number, 0.5) }),
      }),
      (old) => ({
        ...(old.hero !== undefined && {
          hero: {
            ...(old.hero.id !== undefined && { id: old.hero.id }),
            ...(old.hero.level !== undefined && { rank: old.hero.level * 2 }),
          },
        }),
        ...(old.audio?.music !== undefined && { audio: { music: old.audio.music } }),
      }),
    );
    // Only hero.level was edited; hero.id and audio were never touched.
    const start = kindInternal(HeroV1).check({ data: {}, removed: [] }, "test");
    const edited = editSparse(HeroV1.schema, start.sparse, start.value, (d) => {
      d.hero.level = 3;
    });
    expect(edited.data).toEqual({ hero: { level: 3 } });
    const migrated = kindInternal(HeroV2).read(1, edited, false);
    // Unedited hero.id and audio.music follow V2's new defaults!
    expect(migrated.ok && migrated.value).toEqual({
      hero: { id: "bob", rank: 6 },
      audio: { music: 0.5 },
    });
  });

  test("a failing migration names its step", () => {
    const broken = V1.next(2, Schema.Struct({ a: Schema.Int }), () => {
      throw new Error("oops");
    });
    const read = kindInternal(broken).read(1, { data: {}, removed: [] }, true);
    expect(!read.ok && [read.code, read.message]).toEqual([
      "MIGRATION",
      "migration from version 1 to 2 failed: Error: oops",
    ]);
  });
});

describe("repair", () => {
  const schema = Schema.Struct({
    name: Schema.String,
    hp: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
    mode: Schema.Literals(["easy", "hard"]).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed("easy" as const)),
    ),
    seed: repairWith(Schema.Int, (bad) => String(bad).length),
    volume: repairWith(
      Schema.Number.check(Schema.isLessThanOrEqualTo(1)).pipe(
        Schema.withDecodingDefaultKey(Effect.succeed(0.5)),
      ),
      "default",
    ),
    items: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        count: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(1)),
        ),
      }),
    ),
    heroes: Schema.Record(Schema.String, Schema.Struct({ level: Schema.Int })).pipe(
      Schema.withDecodingDefaultKey(Effect.succeed({})),
    ),
  });
  const kind: SaveKind<typeof schema> = defineSave("run", 1, schema);

  test("replaces only what is broken and says what it did", () => {
    const data = {
      name: "Ann",
      hp: 250,
      mode: "insane",
      seed: "abc",
      volume: 7,
      items: [
        { id: "a", count: 3 },
        { id: 5 },
        null,
        { id: "b", count: "many" },
        { id: "c", count: 0 },
      ],
      heroes: { bob: { level: 2 }, eve: { level: "x" } },
      cheat: true,
    };
    const read = kindInternal(kind).read(1, { data, removed: [] }, true);
    if (!read.ok) throw new Error(read.message);
    expect(read.value).toEqual({
      name: "Ann",
      hp: 100,
      mode: "easy",
      seed: 3,
      volume: 0.5,
      items: [
        { id: "a", count: 3 },
        { id: "b", count: 1 },
        { id: "c", count: 1 },
      ],
      heroes: { bob: { level: 2 } },
    });
    const list = read.changes.map((c) => `${c.path} ${c.action}`).sort();
    expect(list).toEqual([
      "cheat removed",
      "heroes.eve removed",
      "hp clamped",
      "items[1] removed",
      "items[2] removed",
      "items[3].count default",
      "items[4].count clamped",
      "mode default",
      "seed custom",
      "volume default",
    ]);
    expect(read.changes.find((c) => c.path === "hp")).toMatchObject({ before: 250, after: 100 });
  });

  test("a list over its limit keeps the items that fit", () => {
    const bag = defineSave(
      "bag",
      1,
      Schema.Struct({
        items: Schema.Array(Schema.String)
          .check(Schema.isMaxLength(3))
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed([]))),
      }),
    );
    const read = kindInternal(bag).read(
      1,
      { data: { items: ["a", "b", "c", "d"] }, removed: [] },
      true,
    );
    expect(read.ok && [read.value, read.changes[0]?.action]).toEqual([
      { items: ["a", "b", "c"] },
      "clamped",
    ]);

    const boundedBag = defineSave(
      "boundedBag",
      1,
      Schema.Struct({
        items: Schema.Array(Schema.String)
          .check(Schema.isBetweenLength(1, 3))
          .pipe(Schema.withDecodingDefaultKey(Effect.succeed(["starter"]))),
      }),
    );
    const overCap = kindInternal(boundedBag).read(
      1,
      { data: { items: ["a", "b", "c", "d"] }, removed: [] },
      true,
    );
    expect(overCap.ok && [overCap.value, overCap.changes[0]?.action]).toEqual([
      { items: ["a", "b", "c"] },
      "clamped",
    ]);
    const tooShort = kindInternal(boundedBag).read(1, { data: { items: [] }, removed: [] }, true);
    expect(tooShort.ok && [tooShort.value, tooShort.changes[0]?.action]).toEqual([
      { items: ["starter"] },
      "default",
    ]);
  });

  test("multiple length caps or numeric bounds on one field clamp to the tightest bound", () => {
    const parallelBag = defineSave(
      "parallelBag",
      1,
      Schema.Struct({
        items: Schema.Array(Schema.String)
          .check(Schema.isMaxLength(5), Schema.isMaxLength(2))
          .pipe(withDefault(["fallback"])),
      }),
    );
    const chainedBag = defineSave(
      "chainedBag",
      1,
      Schema.Struct({
        items: Schema.Array(Schema.String)
          .check(Schema.isMaxLength(5))
          .check(Schema.isMaxLength(2))
          .pipe(withDefault(["fallback"])),
      }),
    );
    for (const bag of [parallelBag, chainedBag]) {
      const read = kindInternal(bag).read(
        1,
        { data: { items: ["a", "b", "c", "d", "e", "f"] }, removed: [] },
        true,
      );
      expect(read.ok && [read.value, read.changes.map((c) => [c.path, c.action])]).toEqual([
        { items: ["a", "b"] },
        [["items", "clamped"]],
      ]);
    }

    const boundedNum = defineSave(
      "boundedNum",
      1,
      Schema.Struct({
        hp: Schema.Int.check(Schema.isLessThanOrEqualTo(100))
          .check(Schema.isLessThanOrEqualTo(50))
          .check(Schema.isGreaterThanOrEqualTo(10))
          .pipe(withDefault(25)),
      }),
    );
    const high = kindInternal(boundedNum).read(1, { data: { hp: 200 }, removed: [] }, true);
    expect(high.ok && [high.value, high.changes.map((c) => [c.path, c.action])]).toEqual([
      { hp: 50 },
      [["hp", "clamped"]],
    ]);
  });

  test("a discriminated union repairs fields inside the matching variant instead of resetting the whole union", () => {
    const sword = Schema.Struct({
      kind: Schema.Literal("sword"),
      damage: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
      material: Schema.String.pipe(Schema.withDecodingDefaultKey(Effect.succeed("wood"))),
    });
    const staff = Schema.Struct({
      kind: Schema.Literal("staff"),
      mana: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 20 })),
    });
    const loadout = defineSave(
      "loadout",
      1,
      Schema.Struct({
        weapon: Schema.Union([sword, staff]).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed({ kind: "staff" as const, mana: 5 })),
        ),
      }),
    );

    const clamped = kindInternal(loadout).read(
      1,
      { data: { weapon: { kind: "sword", damage: 12 } }, removed: [] },
      true,
    );
    expect(
      clamped.ok && [clamped.value, clamped.changes[0]?.path, clamped.changes[0]?.action],
    ).toEqual([
      { weapon: { kind: "sword", damage: 10, material: "wood" } },
      "weapon.damage",
      "clamped",
    ]);

    // The union's default is a staff, so only the field's own default is there for it.
    const ownDefault = kindInternal(loadout).read(
      1,
      { data: { weapon: { kind: "sword", damage: 3, material: 7 } }, removed: [] },
      true,
    );
    expect(
      ownDefault.ok && [ownDefault.value, ownDefault.changes.map((c) => [c.path, c.action])],
    ).toEqual([
      { weapon: { kind: "sword", damage: 3, material: "wood" } },
      [["weapon.material", "default"]],
    ]);

    const unknownTag = kindInternal(loadout).read(
      1,
      { data: { weapon: { kind: "bow", damage: 12 } }, removed: [] },
      true,
    );
    expect(
      unknownTag.ok && [
        unknownTag.value,
        unknownTag.changes[0]?.path,
        unknownTag.changes[0]?.action,
      ],
    ).toEqual([{ weapon: { kind: "staff", mana: 5 } }, "weapon", "default"]);
  });

  test("a nullable list over its limit is clamped instead of reset to null, while ambiguous unions reset", () => {
    const bag = defineSave(
      "nullableBag",
      1,
      Schema.Struct({
        items: Schema.NullOr(Schema.Array(Schema.String).check(Schema.isBetweenLength(1, 3))).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(null)),
        ),
        either: Schema.Union([
          Schema.Struct({ a: Schema.Int.check(Schema.isLessThanOrEqualTo(5)) }),
          Schema.Struct({ b: Schema.Int }),
        ]).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ b: 1 }))),
      }),
    );
    const read = kindInternal(bag).read(
      1,
      { data: { items: ["a", "b", "c", "d"], either: { a: 9 } }, removed: [] },
      true,
    );
    expect(read.ok && read.value).toEqual({ items: ["a", "b", "c"], either: { b: 1 } });
    expect(read.ok && read.changes.map((c) => [c.path, c.action])).toEqual([
      ["either", "default"],
      ["items", "clamped"],
    ]);
  });

  test("resetting a broken field in a tagged variant applies the variant default and keeps valid siblings", () => {
    // The union's default for the field wins over the field's own, as it does in an object.
    for (const damage of [
      Schema.Int,
      Schema.Int.pipe(Schema.withDecodingDefaultKey(Effect.succeed(1))),
    ]) {
      const sword = Schema.Struct({
        kind: Schema.Literal("sword"),
        damage,
        material: Schema.String,
      });
      const staff = Schema.Struct({
        kind: Schema.Literal("staff"),
        mana: Schema.Int,
      });
      const loadout = defineSave(
        "variantDefaults",
        1,
        Schema.Struct({
          weapon: Schema.Union([sword, staff]).pipe(
            Schema.withDecodingDefaultKey(
              Effect.succeed({ kind: "sword" as const, damage: 5, material: "wood" }),
            ),
          ),
        }),
      );
      const read = kindInternal(loadout).read(
        1,
        { data: { weapon: { kind: "sword", damage: "bad", material: "iron" } }, removed: [] },
        true,
      );
      expect(read.ok && read.value).toEqual({
        weapon: { kind: "sword", damage: 5, material: "iron" },
      });
      expect(
        read.ok &&
          read.changes.map(({ path, action, before, after }) => [path, action, before, after]),
      ).toEqual([["weapon.damage", "default", "bad", 5]]);
      expect(read.ok && read.sparse.data).toEqual({
        weapon: { kind: "sword", damage: 5, material: "iron" },
      });
    }
  });

  test("a valid union value loads as stored, without fields from the union default", () => {
    const sword = Schema.Struct({
      kind: Schema.Literal("sword"),
      damage: Schema.Int,
      material: Schema.optionalKey(Schema.String),
    }).check(Schema.makeFilter((w) => !(w.material === "wood" && w.damage > 10)));
    const staff = Schema.Struct({ kind: Schema.Literal("staff"), mana: Schema.Int });
    const loadout = defineSave(
      "unionAsStored",
      1,
      Schema.Struct({
        weapon: Schema.Union([sword, staff]).pipe(
          Schema.withDecodingDefaultKey(
            Effect.succeed({ kind: "sword" as const, damage: 5, material: "wood" }),
          ),
        ),
      }),
    );
    const strong = kindInternal(loadout).read(
      1,
      { data: { weapon: { kind: "sword", damage: 12 } }, removed: [] },
      false,
    );
    expect(strong.ok && strong.value).toEqual({ weapon: { kind: "sword", damage: 12 } });

    const iron = kindInternal(loadout).check(
      { data: { weapon: { kind: "sword", damage: 3, material: "iron" } }, removed: [] },
      "test",
    );
    const edited = editSparse(loadout.schema, iron.sparse, iron.value, (d) => {
      delete (d.weapon as { material?: string }).material;
    });
    const reread = kindInternal(loadout).read(1, JSON.parse(JSON.stringify(edited)), false);
    expect(reread.ok && reread.value).toEqual({ weapon: { kind: "sword", damage: 3 } });
  });

  test("editSparse reset restores the default of a field inside a discriminated union", () => {
    const sword = Schema.Struct({
      kind: Schema.Literal("sword"),
      damage: Schema.Int.pipe(withDefault(5)),
      material: Schema.String.pipe(withDefault("wood")),
    });
    const staff = Schema.Struct({
      kind: Schema.Literal("staff"),
      mana: Schema.Int.pipe(withDefault(10)),
    });
    const loadout = defineSave(
      "unionReset",
      1,
      Schema.Struct({
        weapon: Schema.Union([sword, staff]).pipe(
          withDefault({ kind: "staff" as const, mana: 10 }),
        ),
      }),
    );
    const state = kindInternal(loadout).check(
      { data: { weapon: { kind: "sword", damage: 12, material: "iron" } }, removed: [] },
      "test",
    );
    let seenInsideEdit: unknown;
    const edited = editSparse(loadout.schema, state.sparse, state.value, (d, reset) => {
      if (d.weapon.kind === "sword") {
        reset(d.weapon, "damage");
        reset(d.weapon, "material");
        seenInsideEdit = { damage: d.weapon.damage, material: d.weapon.material };
      }
    });
    expect(seenInsideEdit).toEqual({ damage: 5, material: "wood" });
    const reread = kindInternal(loadout).read(1, JSON.parse(JSON.stringify(edited)), false);
    expect(reread.ok && reread.value).toEqual({
      weapon: { kind: "sword", damage: 5, material: "wood" },
    });

    // Also works when the field has no own default and inherits its default from the union default.
    const unionFallbackLoadout = defineSave(
      "unionFallbackReset",
      1,
      Schema.Struct({
        weapon: Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("sword"),
            damage: Schema.Int,
            material: Schema.String,
          }),
          staff,
        ]).pipe(withDefault({ kind: "sword" as const, damage: 5, material: "wood" })),
      }),
    );
    const state2 = kindInternal(unionFallbackLoadout).check(
      { data: { weapon: { kind: "sword", damage: 12, material: "iron" } }, removed: [] },
      "test",
    );
    const edited2 = editSparse(
      unionFallbackLoadout.schema,
      state2.sparse,
      state2.value,
      (d, reset) => {
        if (d.weapon.kind === "sword") reset(d.weapon, "damage");
      },
    );
    const reread2 = kindInternal(unionFallbackLoadout).read(
      1,
      JSON.parse(JSON.stringify(edited2)),
      false,
    );
    expect(reread2.ok && reread2.value).toEqual({
      weapon: { kind: "sword", damage: 5, material: "iron" },
    });

    // Also works when a sibling field in the variant is temporarily invalid during the same edit callback.
    const strictSword = Schema.Struct({
      kind: Schema.Literal("sword"),
      damage: Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 10 })),
      material: Schema.String.pipe(withDefault("wood")),
    });
    const strictLoadout = defineSave(
      "unionResetTempInvalid",
      1,
      Schema.Struct({
        weapon: Schema.Union([strictSword, staff]).pipe(
          withDefault({ kind: "staff" as const, mana: 10 }),
        ),
      }),
    );
    const startStaff = kindInternal(strictLoadout).check({ data: {}, removed: [] }, "test");
    let materialAfterReset: unknown;
    const edited3 = editSparse(
      strictLoadout.schema,
      startStaff.sparse,
      startStaff.value,
      (d, reset) => {
        d.weapon = { kind: "sword", damage: 999, material: "iron" };
        reset(d.weapon, "material");
        materialAfterReset = d.weapon.material;
        d.weapon.damage = 7;
      },
    );
    expect(materialAfterReset).toBe("wood");
    const checked3 = kindInternal(strictLoadout).check(edited3, "test");
    expect(checked3.value).toEqual({ weapon: { kind: "sword", damage: 7, material: "wood" } });

    // Overlapping specialized + general union members: a valid general value matches the general member first.
    const specialized = Schema.Struct({
      kind: Schema.Literal("sword"),
      level: Schema.Int.check(Schema.isGreaterThanOrEqualTo(10)),
      damage: Schema.Int.pipe(withDefault(99)),
    });
    const general = Schema.Struct({
      kind: Schema.String,
      level: Schema.Int,
      damage: Schema.Int.pipe(withDefault(5)),
    });
    const overlapping = defineSave(
      "overlappingUnionReset",
      1,
      Schema.Struct({
        weapon: Schema.Union([specialized, general]).pipe(
          withDefault({ kind: "dagger", level: 1, damage: 5 }),
        ),
      }),
    );
    const generalState = kindInternal(overlapping).check(
      { data: { weapon: { kind: "sword", level: 1, damage: 8 } }, removed: [] },
      "test",
    );
    let damageAfterReset: unknown;
    const edited4 = editSparse(
      overlapping.schema,
      generalState.sparse,
      generalState.value,
      (d, reset) => {
        reset(d.weapon, "damage");
        damageAfterReset = d.weapon.damage;
      },
    );
    expect(damageAfterReset).toBe(5);
    expect(kindInternal(overlapping).check(edited4, "test").value).toEqual({
      weapon: { kind: "sword", level: 1, damage: 5 },
    });
  });

  test("NullOr(Struct).check fills missing defaulted fields inside the non-null object", () => {
    const withCheck = defineSave(
      "nullOrChecked",
      1,
      Schema.Struct({
        target: Schema.NullOr(
          Schema.Struct({
            x: Schema.Int,
            y: Schema.Int.pipe(withDefault(0)),
          }),
        )
          .check(Schema.makeFilter((v) => v === null || v.x >= 0))
          .pipe(withDefault(null)),
      }),
    );
    const read = kindInternal(withCheck).read(
      1,
      { data: { target: { x: 4 } }, removed: [] },
      false,
    );
    expect(read.ok && read.value).toEqual({ target: { x: 4, y: 0 } });
  });

  test("withDefault works directly and via pipe, isolates mutable defaults, and refuses invalid defaults", () => {
    const direct = defineSave(
      "withDefaultDirect",
      1,
      Schema.Struct({
        items: withDefault(Schema.Array(Schema.String), ["a"]),
        stats: Schema.Struct({ hp: withDefault(Schema.Int, 10) }).pipe(withDefault({ hp: 10 })),
      }),
    );
    const first = kindInternal(direct).check({ data: {}, removed: [] }, "test");
    const second = kindInternal(direct).check({ data: {}, removed: [] }, "test");
    expect(first.value).toEqual({ items: ["a"], stats: { hp: 10 } });
    (first.value.items as string[]).push("b");
    expect(second.value.items).toEqual(["a"]);
    expect(() => withDefault(Schema.Number, Number.NaN)).toThrow();
  });

  test("a union Effect cannot narrow to one member is reset as a whole", () => {
    const list = Schema.Array(Schema.String).check(Schema.isBetweenLength(1, 3));
    const nothing = Schema.Struct({}).check(Schema.makeFilter(() => false));
    const bag = defineSave(
      "ambiguousBag",
      1,
      Schema.Struct({
        items: Schema.Union([list, nothing]).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(["starter"])),
        ),
      }),
    );
    const read = kindInternal(bag).read(
      1,
      { data: { items: ["a", "b", "c", "d"] }, removed: [] },
      true,
    );
    expect(read.ok && [read.value, read.changes.map((c) => [c.path, c.action])]).toEqual([
      { items: ["starter"] },
      [["items", "default"]],
    ]);
  });

  test("repairWith on the union member that failed is used", () => {
    const bag = defineSave(
      "customMember",
      1,
      Schema.Struct({
        items: Schema.Union([
          repairWith(Schema.Array(Schema.String).check(Schema.isMaxLength(3)), () => ["recovered"]),
          Schema.Literal("none"),
        ]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("none" as const))),
      }),
    );
    const read = kindInternal(bag).read(
      1,
      { data: { items: ["a", "b", "c", "d"] }, removed: [] },
      true,
    );
    expect(read.ok && [read.value, read.changes.map((c) => [c.path, c.action])]).toEqual([
      { items: ["recovered"] },
      [["items", "custom"]],
    ]);
  });

  test("repairWith on a union nested inside the union that failed is used", () => {
    const bag = defineSave(
      "customNested",
      1,
      Schema.Struct({
        items: Schema.Union([
          repairWith(
            Schema.Union([Schema.Array(Schema.String).check(Schema.isMaxLength(3)), Schema.Number]),
            () => ["recovered"],
          ),
          Schema.Literal("none"),
        ]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("none" as const))),
      }),
    );
    const read = kindInternal(bag).read(
      1,
      { data: { items: ["a", "b", "c", "d"] }, removed: [] },
      true,
    );
    expect(read.ok && read.value).toEqual({ items: ["recovered"] });
  });

  test("a default that no longer fits the schema is refused instead of repaired forever", () => {
    const sword = Schema.Struct({ kind: Schema.Literal("sword"), damage: Schema.Number });
    const staff = Schema.Struct({ kind: Schema.Literal("staff") });
    const stale = { kind: "sword", damage: 5, retired: true } as unknown as typeof sword.Type;
    const bag = defineSave(
      "staleDefault",
      1,
      Schema.Struct({
        weapon: Schema.Union([sword, staff]).pipe(
          Schema.withDecodingDefaultKey(Effect.succeed(stale)),
        ),
      }),
    );
    expect(kindInternal(bag).read(1, { data: {}, removed: [] }, true).ok).toBe(false);
  });

  test("is refused when something without a default is missing, and when nobody asked for it", () => {
    const data = { hp: 1, seed: 1, items: [] };
    const read = kindInternal(kind).read(1, { data, removed: [] }, true);
    expect(!read.ok && read.message).toMatch(/name: /);
    const strict = kindInternal(kind).read(
      1,
      { data: { ...data, name: "x", hp: 101 }, removed: [] },
      false,
    );
    expect(!strict.ok && strict.message).toMatch(/hp: /);
  });
});

/** Only checked by tsc. */
void (() => {
  const state = kindInternal(V1).check({ data: {}, removed: [] }, "test");
  editSparse(V1.schema, state.sparse, state.value, (d, reset) => {
    // @ts-expect-error A number.
    d.audio.music = "loud";
    // @ts-expect-error No such field.
    reset(d.audio, "musik");
  });
  // @ts-expect-error The migration returns data of the old version.
  V1.next(2, Schema.Struct({ a: Schema.Int }), (old) => old);
});
