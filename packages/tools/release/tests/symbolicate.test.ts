import { expect, test } from "bun:test";
import { join } from "node:path";
import { BunServices } from "@effect/platform-bun";
import { temporaryFolder } from "@takten/tools-host";
import { Effect } from "effect";

import type { Manifest } from "../src/manifest";
import { symbolicate } from "../src/symbolicate";

/** Line 1, column 1 of both scripts is line 3, column 5 of `src/a.ts`. */
const MAP = JSON.stringify({ version: 3, sources: ["src/a.ts"], names: [], mappings: "AAEI" });
const manifest = { maps: { "game.js": "game.map", "code/x-1.js": "x.map" } } as unknown as Manifest;

async function resolve(text: string): Promise<string> {
  await using dir = await temporaryFolder("engine-symbolicate-test-");
  for (const file of Object.values(manifest.maps)) await Bun.write(join(dir.path, file), MAP);
  return (
    await Effect.runPromise(
      symbolicate(dir.path, manifest, text).pipe(Effect.provide(BunServices.layer)),
    )
  ).text;
}

test("positions are found in the forms that browsers and phones write them", async () => {
  const at = "src/a.ts:3:5";
  expect(await resolve("at a (https://example.invalid/code/x-1.js:1:1)")).toBe(`at a (${at})`);
  expect(await resolve("a@https://example.invalid/code/x-1.js?v=2:1:1\nb")).toBe(`a@${at}\nb`);
  expect(await resolve("game.js:1:1,game.js:1:1 other.js:1:1 .js:1:1")).toBe(
    `${at},${at} other.js:1:1 .js:1:1`,
  );
});

test("mixed mini-game frames use the longest archive path and only unambiguous filename fallbacks", async () => {
  await using dir = await temporaryFolder("engine-symbolicate-packages-");
  const maps = {
    "game.js": "root.map",
    "subpackages/runtime/game.js": "runtime.map",
    "subpackages/play/game.js": "play.map",
    "code/a/vendor.js": "a.map",
    "code/b/vendor.js": "b.map",
    "code/helper.js": "helper.map",
  };
  for (const file of Object.values(maps)) {
    await Bun.write(join(dir.path, file), MAP.replace("a.ts", file.replace(".map", ".ts")));
  }
  const stack = [
    "game.js:1:1",
    "at boot (https://host/dist/subpackages/runtime/game.js?v=1:1:1)",
    "C:\\game\\subpackages\\play\\game.js:1:1",
    "subpackages/runtime/game.js:1:1",
    "vendor.js:1:1",
    "helper.js:1:1",
  ].join("\n");
  const result = await Effect.runPromise(
    symbolicate(dir.path, { ...manifest, maps }, stack).pipe(Effect.provide(BunServices.layer)),
  );
  expect(result).toEqual({
    resolved: 5,
    text: [
      "src/root.ts:3:5",
      "at boot (src/runtime.ts:3:5)",
      "src/play.ts:3:5",
      "src/runtime.ts:3:5",
      "vendor.js:1:1",
      "src/helper.ts:3:5",
    ].join("\n"),
  });
});

test("only the folder or address in front of a script is replaced", async () => {
  const at = "src/a.ts:3:5";
  expect(await resolve("a=game.js:1:1,b=game.js:1:1")).toBe(`a=${at},b=${at}`);
  expect(await resolve('{"at":"https://example.invalid:80/code/x-1.js:1:1"}')).toBe(
    `{"at":"${at}"}`,
  );
  expect(await resolve("Error:/usr/game.js:1:1")).toBe(`Error:${at}`);
  expect(await resolve("错误game.js:1:1|code/x-1.js:1:1")).toBe(`错误${at}|${at}`);
});

test("a path with spaces is replaced as a whole where a stack says where it begins", async () => {
  const at = "src/a.ts:3:5";
  expect(await resolve("/Users/x/My Game/game.js:1:1")).toBe(at);
  expect(await resolve("  at f (file:///C:/My Game/code/x-1.js:1:1)")).toBe(`  at f (${at})`);
  expect(await resolve("  at async /My Game/game.js:1:1\nf@/My Game/game.js:1:1")).toBe(
    `  at async ${at}\nf@${at}`,
  );
  expect(await resolve('{"file":"C:\\new game\\game.js:1:1"}')).toBe(`{"file":"${at}"}`);
  // Nothing says that the first path goes on.
  expect(await resolve("read /a.txt in code/x-1.js:1:1")).toBe(`read /a.txt in ${at}`);
});

test("line ends in a log that is JSON are no part of a path", async () => {
  const at = "src/a.ts:3:5";
  const url = "https://example.invalid/game.js:1:1";
  const stack = `Error: no egg\ngame.js:1:1\n${url}\n    at f (${url})\n/My Game/game.js:1:1`;
  const resolved = `Error: no egg\n${at}\n${at}\n    at f (${at})\n${at}`;
  expect(await resolve(JSON.stringify({ stack }))).toBe(JSON.stringify({ stack: resolved }));
  expect(await resolve(JSON.stringify({ at: "C:\\new\\game.js:1:1" }))).toBe(`{"at":"${at}"}`);
});

test("a long text without spaces takes no time", async () => {
  const text = "a.js?".repeat(40_000);
  const start = performance.now();
  expect(await resolve(`${"a.js".repeat(700)} ${"x".repeat(3000)}`)).toContain("a.jsa.js");
  expect(performance.now() - start).toBeLessThan(2_000);
  expect(await resolve(text)).toBe(text);
  expect(await resolve("\\".repeat(200_000))).toHaveLength(200_000);
  expect(await resolve("at /a ".repeat(40_000))).toHaveLength(240_000);
  expect(performance.now() - start).toBeLessThan(3_000);
});
