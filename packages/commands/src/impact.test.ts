import { expect, test } from "bun:test";
import { defineComponent, eid } from "@takten/ecs";
import { ComponentRegistry, parseDocument } from "@takten/scene";
import { Transform2D } from "@takten/transform";
import { EditSession, explainField } from "./index";

const registry = new ComponentRegistry()
  .register(Transform2D)
  .register(defineComponent("Link", { target: eid() }));
const room = "room.scene";
const field = { file: room, entity: "pair/one/light", component: "Transform2D", field: "x" };
const edit = (x: number) => ({
  name: "component.set",
  input: { file: "lamp.prefab", entity: "light", component: "Transform2D", fields: { x } },
});
const create = () => {
  const files = {
    "lamp.prefab": {
      root: "pole",
      entities: {
        pole: {},
        light: { parent: "pole", Transform2D: { x: 12 }, Link: { target: "pole" } },
      },
    },
    "bright.prefab": { base: "lamp", overrides: { light: { Transform2D: { x: 20 } } } },
    "pair.prefab": {
      root: "one",
      entities: { one: { prefab: "bright" }, two: { parent: "one", prefab: "lamp" } },
    },
    [room]: {
      entities: {
        pair: {
          prefab: "pair",
          overrides: {
            "one/light": { Transform2D: { x: 0 } },
          },
        },
      },
    },
  };
  return new EditSession({
    registry,
    documents: new Map(
      Object.entries(files).map(([file, raw]) => [
        file,
        parseDocument(JSON.stringify(raw), file, registry),
      ]),
    ),
  });
};

test("reverting a nested field reveals the variant, removing its part fails at the referring field", () => {
  const session = create();
  const result = explainField(session, field);
  expect(result).toMatchObject({
    state: "overridden",
    effective: 0,
    inherited: 20,
    shared: { file: "pair.prefab", entity: "one/light" },
    actions: ["component.set", "override.revert", "override.apply", "prefab.makeLocal"],
  });
  const drop = { file: "lamp.prefab", entity: "light" };
  expect(() => session.dryRun("entity.delete", drop, "user:a")).toThrow(
    /one~1light\/Transform2D\/x/,
  );
  expect(() => session.run("entity.delete", drop, "user:a")).toThrow(/one~1light\/Transform2D\/x/);
  expect(session.canUndo("user:a")).toBeFalse();
  session.run("override.revert", field, "user:a");
  expect(explainField(session, field)).toMatchObject({
    ...field,
    state: "inherited",
    effective: 20,
  });
});

test("whole draft comparison follows nested references, removed parts, moves and local conversion", () => {
  const session = create();
  const preview = session.dryRunBatch([edit(21), edit(12)], "user:a");
  expect(preview.affectedFiles).toEqual([]);
  expect(preview.impact?.items).toEqual([]);
  const changed = session.dryRunBatch([edit(21)], "user:a").impact!;
  expect(changed.items.filter((i) => i.file === room && i.kind === "changed")).toEqual([
    expect.objectContaining({
      entity: "pair/two/light",
      component: "Transform2D",
      field: "x",
      before: 12,
      after: 21,
    }),
  ]);
  const local = session.dryRun(
    "prefab.makeLocal",
    { file: room, entity: "pair" },
    "user:a",
  ).impact!;
  expect(local.totals).toMatchObject({ changed: 0, added: 0, removed: 0 });
  expect(local.items).toContainEqual(
    expect.objectContaining({
      kind: "ownership",
      entity: "pair-two-light",
      previousEntity: "pair/two/light",
    }),
  );
  const moved = session.dryRun(
    "asset.rename",
    { from: "lamp.prefab", to: "fixture.prefab" },
    "user:a",
  ).impact!;
  expect(moved.totals).toMatchObject({ changed: 0, added: 0, removed: 0 });
  const removed = session.dryRun(
    "entity.delete",
    { file: room, entity: "pair/two/light" },
    "user:a",
  ).impact!;
  expect(removed.items).toContainEqual(
    expect.objectContaining({ kind: "removed", entity: "pair/two/light" }),
  );
});

test("a variant protects its instances when a base field is authored or cleared", () => {
  const base = (fields: { x?: number }) => ({
    file: "lamp.prefab",
    document: { root: "lamp", entities: { lamp: { Transform2D: fields } } },
  });
  const variant = {
    file: "warm-lamp.prefab",
    document: { base: "lamp", overrides: { lamp: { Transform2D: { x: 600 } } } },
  };
  const scene = { file: room, document: { entities: { light: { prefab: "warm-lamp" } } } };
  const session = new EditSession({ registry, documents: new Map() });
  session.runBatch(
    [base({}), variant, scene].map((input) => ({ name: "document.write", input })),
    "user:a",
  );
  const target = { ...field, entity: "light/lamp" };
  const preview = (input: unknown) =>
    session.dryRun("document.write", input, "user:a").impact!.items;
  expect(explainField(session, target)).toMatchObject({ effective: 600, inherited: 600 });
  const protectedField = { ...target, kind: "protected", before: 600, after: 600 } as const;
  expect(preview(base({ x: 520 }))).toEqual([protectedField]);
  session.run("document.write", base({ x: 600 }), "user:a");
  expect(preview(base({}))).toEqual([protectedField]);
  expect(preview({ file: variant.file, document: { base: "lamp" } })).toEqual([
    { ...target, kind: "ownership", before: 600, after: 600 },
  ]);
});

test("cancellation stops comparison and leaves no history or changed field", () => {
  const session = create();
  const signal = AbortSignal.abort();
  expect(() => session.dryRunBatch([edit(23)], "user:a", { impact: { signal } })).toThrow();
  expect(session.canUndo("user:a")).toBeFalse();
  expect(explainField(session, { ...field, entity: "pair/two/light" }).effective).toBe(12);
});
