import { describe, expect, test } from "bun:test";

import {
  compileClip,
  deleteKeys,
  insertKey,
  moveKeys,
  normalizeClip,
  scaleKeys,
  type ClipDoc,
  type KeyRef,
} from "./documents";
import { schema } from "./testing";

const X = { section: "tracks", id: "Transform2D.x" } as const;
const HIT = { section: "events", id: "hit" } as const;
const at = (track: Omit<KeyRef, "time">, ...times: number[]): KeyRef[] =>
  times.map((time) => ({ ...track, time }));

const doc: ClipDoc = {
  length: 1,
  tracks: {
    "Transform2D.x": {
      keys: {
        0: 0,
        0.1: { value: 5, ease: "bezier", out: { time: 0.1, value: 2 } },
        0.3: 10,
        0.6: 20,
      },
    },
  },
  events: { hit: { event: "Hit", keys: { 0.3: { damage: 1 } } } },
};

const keys = (d: ClipDoc) => d.tracks?.["Transform2D.x"]?.keys as Record<string, unknown>;

describe("editing keys", () => {
  test("every edit gives a valid document and leaves the old one as it was", () => {
    const before = structuredClone(doc);
    const edits = [
      insertKey(doc, { ...X, time: 2 }, 7),
      insertKey(doc, { section: "tracks", id: "Transform2D.y", time: 0 }, 7),
      moveKeys(doc, [...at(X, 0.3, 0.6), ...at(HIT, 0.3)], 0.9),
      scaleKeys(doc, at(X, 0, 0.1, 0.3, 0.6), 0, 3),
      deleteKeys(doc, at(HIT, 0.3)),
    ];
    for (const edit of edits) {
      expect(normalizeClip(edit, "edited", schema)).toEqual(edit);
      expect(edit.length).toBeGreaterThanOrEqual(1);
    }
    expect(doc).toEqual(before);
  });

  test("moved keys replace what is in their way but not each other, and stop together at 0", () => {
    const moved = keys(moveKeys(doc, at(X, 0.1, 0.3), 0.2));
    expect(Object.keys(moved).sort()).toEqual(["0", "0.3", "0.5", "0.6"]);
    expect(moved["0.5"]).toBe(10);
    expect(keys(moveKeys(doc, at(X, 0.3, 0.6), -9))).toMatchObject({ 0: 10, 0.3: 20 });
    expect(() => moveKeys(doc, at(X, 0.2), 1)).toThrow(`"Transform2D.x" has no key at 0.2`);
  });

  test("a key replaces one that the game could not tell from it", () => {
    const close = [
      insertKey(doc, { ...X, time: 0.300004 }, 7),
      moveKeys(doc, at(X, 0.1), 0.200004),
    ];
    expect(close.map((edit) => Object.keys(keys(edit)).sort())).toEqual([
      ["0", "0.1", "0.300004", "0.6"],
      ["0", "0.300004", "0.6"],
    ]);
    for (const edit of close) compileClip(edit, "edited", schema);
    expect(() => scaleKeys(doc, at(X, 0.1, 0.3), 0, 1e-5)).toThrow("two keys would be at");
  });

  test("scaling takes the Bezier handles along", () => {
    const scaled = keys(scaleKeys(doc, at(X, 0.1, 0.3), 0.1, 0.5));
    expect(scaled["0.1"]).toEqual({ value: 5, ease: "bezier", out: { time: 0.05, value: 2 } });
    expect(scaled["0.2"]).toBe(10);
    expect(() => scaleKeys(doc, at(X, 0.1), 0.6, 2)).toThrow("before the start");
    for (const bad of [NaN, Infinity]) {
      expect(() => scaleKeys(doc, at(X, 0.1), 0, bad)).toThrow("cannot be scaled");
      expect(() => moveKeys(doc, at(X, 0.1), bad)).toThrow("cannot move");
    }
  });

  test("an event payload stays as it is, whatever its fields are called", () => {
    const payload = { out: { time: 1, value: 2 } };
    const events = { hit: { event: "Hit", keys: { 0.2: payload } } };
    expect(scaleKeys({ events }, at(HIT, 0.2), 0, 2).events?.["hit"]?.keys).toEqual({
      0.4: payload,
    });
  });

  test("a track without keys goes away, and so does its section", () => {
    expect(deleteKeys(doc, at(HIT, 0.3)).events).toBeUndefined();
    expect(() => insertKey(doc, { section: "sounds", id: "step", time: 0 }, "a.mp3")).toThrow(
      `no track "step" in sounds`,
    );
  });
});
