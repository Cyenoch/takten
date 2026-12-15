import { describe, expect, test } from "bun:test";
import { getData } from "@takten/commands";
import type { JsonObject } from "@takten/scene";

import { merge, openPlaces, settled, withValues, type Content, type Versions } from "./merge";

const scene = (entities: JsonObject): Content => ({ entities });
function take(file: string, isData: boolean, versions: Versions) {
  const content = merge(file, isData, versions, []);
  return { content, open: openPlaces(file, isData, { ...versions, editor: content }) };
}
const merged = (base: Content, editor: Content, disk: Content) =>
  take("a.scene", false, { base, editor, disk });
const at = (x: number, y = 0): JsonObject => ({ Transform2D: { x, y } });
const X = ["entities", "key", "Transform2D", "x"];

describe("scenes", () => {
  const base = scene({ key: at(1), wall: at(1) });

  test("what only one side changed needs no decision, also in one component", () => {
    const { content, open } = merged(
      base,
      scene({ key: at(5), wall: at(1), lamp: at(3) }),
      scene({ key: at(1, 7), wall: { ...at(1), Health: { max: 3 } } }),
    );
    expect(open).toEqual([]);
    expect(content).toEqual(
      scene({ key: at(5, 7), wall: { ...at(1), Health: { max: 3 } }, lamp: at(3) }),
    );
  });

  test("the same field with two values waits for a decision, the rest does not", () => {
    const { content, open } = merged(
      base,
      scene({ key: at(5), wall: at(2) }),
      scene({ key: at(6, 7), wall: at(2) }),
    );
    expect(open).toEqual([X]);
    expect(content).toEqual(scene({ key: at(5, 7), wall: at(2) }));
  });

  test("an entity that one side removed and the other changed waits as a whole, in both directions", () => {
    const changed = scene({ key: at(5, 6), wall: at(1) });
    const removed = scene({ wall: at(1) });
    for (const [editor, disk] of [
      [changed, removed],
      [removed, changed],
    ] as const) {
      expect(merged(base, editor, disk)).toEqual({ content: editor, open: [["entities", "key"]] });
    }
  });

  test("an entity that both have added waits only for what differs", () => {
    const { open } = merged(scene({}), scene({ key: at(5, 2) }), scene({ key: at(6, 2) }));
    expect(open).toEqual([X]);
  });

  test("a list is one value: its points are nothing on their own", () => {
    const shape = (a: number, b: number) =>
      scene({ key: { Shape: { points: { "01": a, "02": b } } } });
    const { open } = merged(shape(1, 1), shape(5, 1), shape(1, 6));
    expect(open).toEqual([["entities", "key", "Shape", "points"]]);
  });

  test("overrides of a prefab instance are merged by field", () => {
    const foe = (fields: JsonObject) =>
      scene({ foe: { prefab: "prefabs/foe", overrides: { body: { Health: fields } } } });
    const { content, open } = merged(foe({ max: 1 }), foe({ max: 5 }), foe({ max: 1, armor: 2 }));
    expect([content, open]).toEqual([foe({ max: 5, armor: 2 }), []]);
  });

  test("what was not decided stays open when the disk changes something else", () => {
    const [editor, disk] = [scene({ key: at(5), wall: at(1) }), scene({ key: at(6), wall: at(1) })];
    const next = settled(false, base, disk, [X]);
    const { content, open } = merged(next, editor, scene({ key: at(6), wall: at(9) }));
    expect([content, open]).toEqual([scene({ key: at(5), wall: at(9) }), [X]]);
    // Nobody disagrees any more if the disk goes back.
    expect(merged(next, editor, scene({ key: at(1), wall: at(1) })).open).toEqual([]);
  });

  test("a place stays open too if the disk has nothing there, and the base never had", () => {
    const [editor, disk] = [scene({ key: at(5, 6) }), scene({ key: { Transform2D: { x: 7 } } })];
    const y = X.with(-1, "y");
    const next = settled(false, scene({}), disk, [y]);
    expect(openPlaces("a.scene", false, { base: next, editor, disk })).toEqual([y]);
  });
});

test("items of a data file are merged on their own, but a list that got longer is one value", () => {
  const data = (editor: Content, disk: Content) =>
    take("a.map.json", true, { base: { cells: [1, 1], name: "a" }, editor, disk });
  expect(data({ cells: [5, 1], name: "a" }, { cells: [1, 6], name: "b" })).toEqual({
    content: { cells: [5, 6], name: "b" },
    open: [],
  });
  expect(data({ cells: [1, 1, 2], name: "a" }, { cells: [1], name: "a" }).open).toEqual([
    ["cells"],
  ]);
});

test("a decision for the disk brings its value, and removes what is not there", () => {
  const disk = scene({ key: at(6) });
  const content = withValues(false, scene({ key: at(5, 3), wall: at(1) }), disk, [
    X,
    ["entities", "wall"],
  ]);
  expect(content).toEqual(scene({ key: at(6, 3) }));
  expect(getData(content, ["entities", "wall", "Transform2D"])).toBeUndefined();
});
