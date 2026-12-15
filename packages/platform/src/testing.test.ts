import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect } from "effect";

import { createDiskDataFilesPlatform } from "./testing";

const roots: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "takten-platform-testing-"));
  roots.push(dir);
  return dir;
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

describe("createDiskDataFilesPlatform", () => {
  test("reads relative and leading-slash asset paths from rootDir", async () => {
    const root = makeTempDir();
    mkdirSync(join(root, "fx"), { recursive: true });
    writeFileSync(join(root, "fx/spark.particle.json"), '{"max":4,"lifetime":0.5}');

    const platform = createDiskDataFilesPlatform(root);
    expect(await Effect.runPromise(platform.fetchText("fx/spark.particle.json"))).toBe(
      '{"max":4,"lifetime":0.5}',
    );
    expect(await Effect.runPromise(platform.fetchText("/fx/spark.particle.json"))).toBe(
      '{"max":4,"lifetime":0.5}',
    );
  });

  test("fails with explicit path-scoped errors for missing files, empty paths, and traversal", async () => {
    const root = makeTempDir();
    const platform = createDiskDataFilesPlatform(root);

    const missing = await Effect.runPromise(
      Effect.flip(platform.fetchText("fx/missing.particle.json")),
    );
    expect(missing.message).toContain("fx/missing.particle.json");
    expect(missing.message).toContain(join(root, "fx/missing.particle.json"));

    const empty = await Effect.runPromise(Effect.flip(platform.fetchText("  ")));
    expect(empty.message).toContain("empty asset path");
    expect(empty.message).toContain(root);

    const escaped = await Effect.runPromise(Effect.flip(platform.fetchText("../secret.json")));
    expect(escaped.message).toContain("../secret.json");
    expect(escaped.message).toContain("escapes root directory");
  });

  test("rejects an empty rootDir immediately", () => {
    expect(() => createDiskDataFilesPlatform("")).toThrow(/non-empty rootDir/);
  });
});
