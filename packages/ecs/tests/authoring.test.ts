import { describe, expect, test } from "bun:test";
import {
  EcsError,
  bool,
  createWorld,
  defineComponent,
  defineTag,
  eid,
  enumField,
  f32,
  fixedArray,
  i32,
  shortString,
  u32,
  type ComponentAuthoringMetadata,
  type FieldAuthoringMetadata,
} from "../src/index";

function expectInvalidConfig(fn: () => void, pattern?: RegExp): void {
  let caught: unknown;
  try {
    fn();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(EcsError);
  expect((caught as EcsError).code).toBe("INVALID_CONFIG");
  if (pattern !== undefined) {
    expect((caught as EcsError).message).toMatch(pattern);
  }
}

describe("inline component and field authoring metadata", () => {
  test("stores and freezes component-level and field-level authoring metadata", () => {
    const componentMeta: { label: string; group: string; color: string; icon: string } = {
      label: "Vitality",
      group: "combat",
      color: "#44cc88",
      icon: "heart",
    };
    const fieldMeta: {
      label: string;
      description: string;
      min: number;
      max: number;
      step: number;
      unit: string;
      group: string;
    } = {
      label: "Hit Points",
      description: "Remaining health before defeat",
      min: 0,
      max: 100,
      step: 1,
      unit: "hp",
      group: "vitals",
    };

    const Health = defineComponent(
      "Health",
      {
        hp: f32(100, { authoring: fieldMeta }),
        tint: u32(0xffffff, { authoring: { label: "Tint", color: true } }),
        active: bool(true, { authoring: { label: "Active", hidden: true } }),
        stance: enumField(["idle", "guard"], "idle", { authoring: { label: "Stance" } }),
        tag: shortString(16, "hero", { authoring: { label: "Tag", group: "identity" } }),
        samples: fixedArray(i32(0), 3, { authoring: { min: -10, max: 10, step: 1 } }),
      },
      { authoring: componentMeta },
    );

    const SparseBurn = defineComponent(
      "Burn",
      { dps: f32(5, { authoring: { min: 0, unit: "hp/s" } }) },
      {
        storage: "sparse",
        capacity: 16,
        authoring: { hidden: true, description: "Internal burn" },
      },
    );

    const Frozen = defineTag("Frozen", { authoring: { label: "Frozen", hidden: true } });

    // Mutating caller objects after definition must not affect frozen metadata.
    componentMeta.label = "Mutated";
    fieldMeta.max = 999;

    expect(Health.authoring).toEqual({
      label: "Vitality",
      group: "combat",
      color: "#44cc88",
      icon: "heart",
    });
    expect(Object.isFrozen(Health.authoring)).toBe(true);

    expect(Health.schema.hp.authoring).toEqual({
      label: "Hit Points",
      description: "Remaining health before defeat",
      min: 0,
      max: 100,
      step: 1,
      unit: "hp",
      group: "vitals",
    });
    expect(Object.isFrozen(Health.schema.hp.authoring)).toBe(true);
    expect(Health.schema.tint.authoring).toEqual({ label: "Tint", color: true });
    expect(Health.schema.active.authoring).toEqual({ label: "Active", hidden: true });
    expect(Health.schema.stance.authoring).toEqual({ label: "Stance" });
    expect(Health.schema.tag.authoring).toEqual({ label: "Tag", group: "identity" });
    expect(Health.schema.samples.authoring).toEqual({ min: -10, max: 10, step: 1 });

    expect(SparseBurn.authoring).toEqual({ hidden: true, description: "Internal burn" });
    expect(Object.isFrozen(SparseBurn.authoring)).toBe(true);
    expect(Frozen.authoring).toEqual({ label: "Frozen", hidden: true });
    expect(Object.isFrozen(Frozen.authoring)).toBe(true);
  });

  test("validates bounds, step, types, and field-kind compatibility eagerly", () => {
    expectInvalidConfig(
      () => defineComponent("Bad", { hp: f32(5, { authoring: { min: 10, max: 5 } }) }),
      /min \(10\) must be <= authoring\.max \(5\)/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { hp: f32(0, { authoring: { min: Number.NaN } }) }),
      /authoring\.min must be a finite number/,
    );
    expectInvalidConfig(
      () =>
        defineComponent("Bad", { hp: f32(0, { authoring: { max: Number.POSITIVE_INFINITY } }) }),
      /authoring\.max must be a finite number/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { hp: f32(0, { authoring: { step: 0 } }) }),
      /authoring\.step must be > 0/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { hp: f32(0, { authoring: { step: -0.5 } }) }),
      /authoring\.step must be > 0/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { hp: f32(0, { authoring: { step: Number.NaN } }) }),
      /authoring\.step must be a finite number/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { flag: bool(false, { authoring: { min: 0 } }) }),
      /only valid on numeric fields/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { target: eid(undefined, { authoring: { max: 10 } }) }),
      /only valid on numeric fields/,
    );
    expectInvalidConfig(
      () =>
        defineComponent("Bad", { mode: enumField(["a", "b"], "a", { authoring: { step: 1 } }) }),
      /only valid on numeric fields/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { name: shortString(16, "", { authoring: { min: 0 } }) }),
      /only valid on numeric fields/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { tint: f32(0, { authoring: { color: true } }) }),
      /authoring\.color requires a u32 field/,
    );
    expectInvalidConfig(
      () => defineComponent("Bad", { x: f32(0) }, { authoring: { label: "   " } }),
      /non-empty string/,
    );
    expectInvalidConfig(
      () =>
        defineComponent("Bad", {
          x: {
            kind: "f32",
            defaultValue: 0,
            byteSize: 4,
            align: 4,
            isFixedArray: false,
            authoring: { min: 5, max: 1 } as FieldAuthoringMetadata,
          },
        }),
      /Bad\.x: authoring\.min \(5\) must be <= authoring\.max \(1\)/,
    );
    expectInvalidConfig(
      () =>
        defineComponent(
          "Bad",
          { x: f32(0) },
          {
            authoring: { hidden: "yes" } as unknown as ComponentAuthoringMetadata,
          },
        ),
      /authoring\.hidden must be a boolean/,
    );
  });

  test("has zero impact on Arena layout, snapshot bytes, state hash, and field access", () => {
    const PlainStats = defineComponent("Stats", {
      hp: f32(100),
      tint: u32(0x112233),
      mode: enumField(["a", "b"], "a"),
      label: shortString(12, "ok"),
      vals: fixedArray(i32(7), 3),
    });
    const AnnotatedStats = defineComponent(
      "Stats",
      {
        hp: f32(100, { authoring: { label: "HP", min: 0, max: 200, step: 1, unit: "pt" } }),
        tint: u32(0x112233, { authoring: { label: "Tint", color: true } }),
        mode: enumField(["a", "b"], "a", { authoring: { label: "Mode", group: "ai" } }),
        label: shortString(12, "ok", {
          authoring: { label: "Label", hidden: true, role: "state", debug: true },
        }),
        vals: fixedArray(i32(7), 3, { authoring: { min: 0, max: 100 } }),
      },
      {
        authoring: {
          label: "Character Stats",
          description: "Combat metrics",
          group: "gameplay",
          color: "#ff9900",
          icon: "shield",
        },
      },
    );
    const PlainTag = defineTag("Tag");
    const AnnotatedTag = defineTag("Tag", { authoring: { label: "Annotated Tag" } });

    const wPlain = createWorld({
      maxEntities: 16,
      seed: 42,
      components: [PlainStats, PlainTag],
    });
    const wAnnotated = createWorld({
      maxEntities: 16,
      seed: 42,
      components: [AnnotatedStats, AnnotatedTag],
    });

    expect(wAnnotated.arenaByteLength).toBe(wPlain.arenaByteLength);

    const e1 = wPlain.spawn();
    wPlain.add(e1, PlainStats, {
      hp: 85.5,
      tint: 0xabcdef,
      mode: "b",
      label: "hero",
      vals: [1, 2, 3],
    });
    wPlain.addTag(e1, PlainTag);

    const e2 = wAnnotated.spawn();
    wAnnotated.add(e2, AnnotatedStats, {
      hp: 85.5,
      tint: 0xabcdef,
      mode: "b",
      label: "hero",
      vals: [1, 2, 3],
    });
    wAnnotated.addTag(e2, AnnotatedTag);

    expect(wAnnotated.snapshotByteLength).toBe(wPlain.snapshotByteLength);
    expect(wAnnotated.snapshot()).toEqual(wPlain.snapshot());
    expect(wAnnotated.stateHash()).toBe(wPlain.stateHash());
    expect(wAnnotated.get(e2, AnnotatedStats)).toEqual(wPlain.get(e1, PlainStats));

    // Omitting authoring metadata adds no extra authoring key.
    expect("authoring" in PlainStats).toBe(false);
    expect("authoring" in PlainStats.schema.hp).toBe(false);
    expect("authoring" in PlainTag).toBe(false);
  });
});
