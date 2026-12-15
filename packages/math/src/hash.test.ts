import { expect, test } from "bun:test";

import { hashString } from "./index";

test("hashString works without TextEncoder and tells similar strings apart", () => {
  const encoder = globalThis.TextEncoder;
  Reflect.deleteProperty(globalThis, "TextEncoder");
  try {
    const texts = [
      "",
      "a",
      "a\0",
      "\0a",
      "ab",
      "ba",
      "蛋",
      "蛋蛋",
      "🥚",
      "player.png",
      "player.pnh",
    ];
    expect(new Set(texts.map((t) => hashString(t))).size).toBe(texts.length);
    expect(hashString("player.png", 1)).not.toBe(hashString("player.png", 0));
  } finally {
    globalThis.TextEncoder = encoder;
  }
});
