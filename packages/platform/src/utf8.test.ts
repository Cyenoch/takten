import { expect, test } from "bun:test";

import { utf8Length } from "./index";

test("utf8Length counts what a host stores or sends, lone halves of a character included", () => {
  for (const text of [
    "",
    "egg",
    "Höhle",
    "蛋",
    "a🥚b",
    "\ud83e",
    "\ud83ex",
    "\udd5a\ud83e",
    "\ud83e\ud83e\udd5a",
  ]) {
    expect([text, utf8Length(text)]).toEqual([text, new TextEncoder().encode(text).length]);
  }
});
