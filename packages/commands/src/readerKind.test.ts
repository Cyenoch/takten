import { expect, test } from "bun:test";

import { DataReader } from "@takten/assets";
import { ComponentRegistry, DocumentError } from "@takten/scene";
import { readCurve } from "@takten/tween";

import { CommandError, EditSession, parseData, readerKind, type DataKind } from "./index";

const curveKind = readerKind({ suffix: ".curve.json", read: readCurve });
const boxKind = readerKind({
  suffix: ".box.json",
  read: (r) => {
    r.only("size", "tags");
    const tags = r.at("tags");
    for (const key of Object.keys(tags.value as object)) tags.at(key).list()[1]?.number();
    return { baked: r.at("size").list().length };
  },
});

const issuesOf = (kind: DataKind, text: string, file: string) => {
  try {
    parseData(kind, text, file);
  } catch (error) {
    if (error instanceof DocumentError) return error.issues;
    throw error;
  }
  return [];
};

test("a curve, a list at the top of its file, is edited, saved and opened again", () => {
  const file = "fade.curve.json";
  const open = (text: string) => parseData(curveKind, text, file);
  const before = open(`[{"v":1,"t":0},{"v":0,"t":1,"ease":"quadOut"}]`);
  const session = new EditSession({
    registry: new ComponentRegistry(),
    documents: new Map(),
    kinds: [curveKind],
    data: new Map([[file, before]]),
  });
  session.run("data.set", { file, path: ["0", "v"], value: 0.5 }, "user:a");
  const after = session.data.get(file) as readonly unknown[];
  expect(after[1]).toBe((before as readonly unknown[])[1]);

  const text = curveKind.serialize(session.data.get(file)!);
  expect(text).toBe(`[
  {
    "t": 0,
    "v": 0.5
  },
  {
    "ease": "quadOut",
    "t": 1,
    "v": 0
  }
]
`);
  expect(open(text)).toEqual(session.data.get(file)!);
  expect(curveKind.serialize(open(text))).toBe(text);

  // The same file read from disk again, with one other value.
  const again = curveKind.normalize(JSON.parse(text.replace("0.5", "0.7")), file, before);
  expect((again as readonly unknown[])[1]).toBe((before as readonly unknown[])[1]);

  // The keys would no longer be in order.
  const wrong = () => session.run("data.set", { file, path: ["0", "t"], value: 1 }, "user:a");
  expect(wrong).toThrow(CommandError);
  session.undo("user:a");
  expect(session.data.get(file)).toBe(before);
});

test("an error has the place in the file as a JSON pointer, and the text without it", () => {
  const file = "a.box.json";
  expect(issuesOf(boxKind, `{"size":[1,2],"tags":{"a/b.c~d":[0,"x"]}}`, file)).toEqual([
    { file, path: "/tags/a~1b.c~0d/1", message: "expected a number" },
  ]);
  expect(issuesOf(boxKind, `{"sise":1}`, file)).toEqual([
    { file, path: "", message: `unknown field "sise"; known: size, tags` },
  ]);
  // The game's own error names the same place in words.
  expect(() => readCurve(new DataReader([{ t: "x" }], `"b.curve.json"`))).toThrow(
    `"b.curve.json" [0].t: expected a number`,
  );
});

test("the file keeps what was written, not what the reader made of it", () => {
  const data = parseData(boxKind, `{"tags":{},"size":[16,-0.5]}`, "a.box.json");
  // Code that goes through the keys sees the same order now as after saving.
  expect(Object.keys(data)).toEqual(["size", "tags"]);
  expect(boxKind.serialize(data)).toBe(`{\n  "size": [16, -0.5],\n  "tags": {}\n}\n`);
});

test("a mistake in the reader is not reported as a mistake in the file", () => {
  const kind = readerKind({
    suffix: ".x.json",
    read: () => {
      throw new TypeError("undefined is not a function");
    },
  });
  expect(() => parseData(kind, "{}", "a.x.json")).toThrow(TypeError);
});
