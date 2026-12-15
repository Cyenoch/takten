import { expect, spyOn, test } from "bun:test";
import { runTest } from "@takten/core/testing";
import { Effect } from "effect";

import { AssetLoadError, createAssets, createDataAssets, DataReader } from "./index";

interface Def {
  readonly size: number;
}
const parse = (r: DataReader) => ({ double: r.only("size").at("size").number(0) * 2 });

const files = (content: Readonly<Record<string, string>>) => ({
  fetchText: (path: string) =>
    content[path] !== undefined
      ? Effect.succeed(content[path]!)
      : Effect.fail(new Error("no such file")),
});

test("an inline definition is ready at once and equal ones share a handle", () =>
  runTest(
    Effect.gen(function* () {
      const assets = yield* createAssets;
      const data = createDataAssets<Def, { double: number }>(assets, "thing", parse);
      const handle = data.inline({ size: 4 });
      expect(data.get(handle)).toEqual({ double: 8 });
      expect(data.inline({ size: 4 })).toBe(handle);
      expect(data.inline({ size: 5 })).not.toBe(handle);
      expect(() => data.inline({ size: -1 })).toThrow(
        "inline thing size: expected a number from 0",
      );
    }),
  ));

test("a single entry of a list names the same place as the whole list does", () => {
  const r = new DataReader({ rows: [[1], [2, "x"]] }, '"a.json"').at("rows");
  expect(r.item(0).item(0).number()).toBe(1);
  expect(() => r.item(1).item(1).number()).toThrow('"a.json" rows[1][1]: expected a number');
  expect(() => r.list()[1]!.list()[1]!.number()).toThrow('"a.json" rows[1][1]: expected a number');
  expect(() => r.item(2).string()).toThrow('"a.json" rows[2]: expected a string');
  expect(() => r.item(0).item(0).item(0)).toThrow('"a.json" rows[0][0]: expected a list');
});

test("a file is there after loading, and a bad one names the file and the field", () =>
  runTest(
    Effect.gen(function* () {
      const errors = spyOn(console, "error").mockImplementation(() => {});
      try {
        const assets = yield* createAssets;
        const data = createDataAssets<Def, { double: number }>(
          assets,
          "thing",
          parse,
          files({ "a.json": '{"size":1}', "b.json": '{"sise":1}' }),
        );
        const good = data.file("a.json");
        expect(data.get(good)).toBeUndefined();
        yield* assets.whenLoaded();
        expect(data.get(good)).toEqual({ double: 2 });
        data.file("b.json");
        const error = yield* Effect.flip(assets.whenLoaded());
        expect(error).toBeInstanceOf(AssetLoadError);
        expect(error.message).toContain('"b.json": unknown field "sise"; known: size');
      } finally {
        errors.mockRestore();
      }
    }),
  ));
