import { describe, expect, test } from "bun:test";

import { parseJsonc, updateJsoncTopLevelString } from "./jsonc";

describe("JSONC top-level property editing", () => {
  test("preserves BOM, comments, trailing commas, and inserts missing property cleanly", () => {
    const withComments = [
      "\uFEFF{",
      "  // project title",
      '  "name": "demo",',
      '  /* initial scene */ "startScene": "scenes/main.scene", // inline note',
      "}",
    ].join("\n");
    const updated = updateJsoncTopLevelString(withComments, "startScene", "scenes/boss.scene");
    expect(updated.startsWith("\uFEFF")).toBe(true);
    expect(updated).toContain("// project title");
    expect(updated).toContain("/* initial scene */");
    expect(updated).toContain("// inline note");
    expect(parseJsonc(updated)).toEqual({ name: "demo", startScene: "scenes/boss.scene" });

    const withoutStartScene = ["{", '  "name": "demo", // trailing comma preserved', "}"].join(
      "\n",
    );
    const inserted = updateJsoncTopLevelString(
      withoutStartScene,
      "startScene",
      "scenes/intro.scene",
    );
    expect(inserted).toContain("// trailing comma preserved");
    expect(parseJsonc(inserted)).toEqual({ name: "demo", startScene: "scenes/intro.scene" });

    expect(() => updateJsoncTopLevelString("{ invalid json", "startScene", "a.scene")).toThrow(
      SyntaxError,
    );
  });

  test("preserves trailing block comments on one-line configs and never inserts inside closing multiline block comments", () => {
    const oneLineWithTail = '{"name":"x"}/*tail*/';
    const updatedOneLine = updateJsoncTopLevelString(
      oneLineWithTail,
      "startScene",
      "scenes/main.scene",
    );
    expect(updatedOneLine).toContain("/*tail*/");
    expect(parseJsonc(updatedOneLine)).toEqual({
      name: "x",
      startScene: "scenes/main.scene",
    });

    const emptyWithBlockComment = "{ /* empty note */ }";
    const updatedEmpty = updateJsoncTopLevelString(
      emptyWithBlockComment,
      "startScene",
      "scenes/main.scene",
    );
    expect(updatedEmpty).toContain("/* empty note */");
    expect(parseJsonc(updatedEmpty)).toEqual({ startScene: "scenes/main.scene" });

    const closingMultilineComment = [
      "{",
      '  "name": "x" /* comment starts on property line',
      "     and closes on a later line */",
      "}",
    ].join("\n");
    const updatedMultiline = updateJsoncTopLevelString(
      closingMultilineComment,
      "startScene",
      "scenes/level2.scene",
    );
    expect(updatedMultiline).toContain("/* comment starts on property line");
    expect(updatedMultiline).toContain("and closes on a later line */");
    expect(parseJsonc(updatedMultiline)).toEqual({
      name: "x",
      startScene: "scenes/level2.scene",
    });

    const trailingSameLineClose = '{\n  "name": "x" /* multi\n  end */ }';
    const updatedSameLineClose = updateJsoncTopLevelString(
      trailingSameLineClose,
      "startScene",
      "scenes/level3.scene",
    );
    expect(parseJsonc(updatedSameLineClose)).toEqual({
      name: "x",
      startScene: "scenes/level3.scene",
    });
  });

  test("updates and deduplicates duplicate keys so the effective parsed value always matches target", () => {
    const duplicateKeys = [
      "{",
      "  // keep comment",
      '  "startScene": "scenes/stale.scene",',
      '  "name": "demo",',
      '  "startScene": "scenes/override.scene"',
      "}",
    ].join("\n");
    const next = updateJsoncTopLevelString(duplicateKeys, "startScene", "scenes/final.scene");
    expect(next).toContain("// keep comment");
    expect(next).not.toContain("scenes/stale.scene");
    expect(next).not.toContain("scenes/override.scene");
    expect(parseJsonc(next)).toEqual({ name: "demo", startScene: "scenes/final.scene" });

    const inlineWithComment =
      '{"startScene": /* inside */ "scenes/a.scene", "startScene": "scenes/b.scene"}';
    const nextInline = updateJsoncTopLevelString(inlineWithComment, "startScene", "scenes/c.scene");
    expect(nextInline).toContain("/* inside */");
    expect(parseJsonc(nextInline)).toEqual({ startScene: "scenes/c.scene" });
  });
});
