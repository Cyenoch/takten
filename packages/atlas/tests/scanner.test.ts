import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  atlasFolder,
  defineAtlasConfig,
  naturalCompare,
  normalizeAtlasEntry,
  normalizePosixPath,
  scanAtlasConfig,
} from "../src/pluginEntry";

describe("scanAtlasConfig & sort/config invariants", () => {
  let root = "";
  let outsideFile = "";

  beforeAll(async () => {
    const parent = await mkdtemp(join(tmpdir(), "atlas-scanner-test-"));
    root = join(parent, "public");
    outsideFile = join(parent, "secret.webp");
    await Bun.write(outsideFile, new Uint8Array([9, 9, 9]));

    const files = [
      "root-item.webp",
      "assets/weapons/cleaver.webp",
      "assets/weapons/fork.webp",
      "assets/weapons/baster.webp",
      "assets/weapons/muzzles.json",
      "assets/nested/slime/idle.png",
      "assets/nested/slime/hurt.png",
      "assets/nested/boss/phase1/a.webp",
      "assets/nested/top.webp",
      "assets/anim/boom-1.webp",
      "assets/anim/boom-2.webp",
      "assets/anim/boom-10.webp",
      "assets/anim/spark-1.webp",
      "assets/dup/same.png",
      "assets/dup/same.webp",
      "assets/override/alt-fork.webp",
    ];
    for (const rel of files) {
      const full = join(root, rel);
      await mkdir(join(full, ".."), { recursive: true });
      await Bun.write(full, new Uint8Array([1, 2, 3]));
    }
    await mkdir(join(root, "assets/broken"), { recursive: true });
    await symlink(
      join(root, "assets/broken/does-not-exist.webp"),
      join(root, "assets/broken/link.webp"),
    );
  });

  afterAll(async () => {
    if (root) await rm(join(root, ".."), { recursive: true, force: true });
  });

  test("scans folder shorthand, recursive nested folders, include/exclude, and sort modes", async () => {
    const config = defineAtlasConfig({
      weapons: "assets/weapons",
      nestedAll: {
        images: atlasFolder("assets/nested", { recursive: true }),
      },
      nestedFlat: {
        images: atlasFolder("assets/nested", { recursive: false }),
      },
      boom: {
        images: atlasFolder("assets/anim", {
          include: "boom-*.webp",
          mode: "sequence",
        }),
      },
      boomLex: {
        images: atlasFolder("assets/anim", {
          include: "boom-*.webp",
          sort: "lexicographic",
          mode: "sequence",
        }),
      },
      customSort: {
        images: atlasFolder("assets/weapons", {
          exclude: "baster.webp",
          sort: (a, b) => (a.name < b.name ? 1 : a.name > b.name ? -1 : 0),
          nameTransform: (name) => `icon_${name}`,
        }),
      },
    });

    const result = await scanAtlasConfig({ config, rootDir: root });
    const byKey = new Map(result.entries.map((e) => [e.key, e]));

    expect(byKey.get("weapons")!.kind).toBe("named");
    expect(byKey.get("weapons")!.frames.map((f) => f.member)).toEqual([
      "baster",
      "cleaver",
      "fork",
    ]);
    expect(byKey.get("nestedAll")!.frames.map((f) => f.member)).toEqual([
      "boss/phase1/a",
      "slime/hurt",
      "slime/idle",
      "top",
    ]);
    expect(byKey.get("nestedFlat")!.frames.map((f) => f.member)).toEqual(["top"]);
    expect(byKey.get("boom")!.frames.map((f) => [f.member, f.relPath])).toEqual([
      ["0", "assets/anim/boom-1.webp"],
      ["1", "assets/anim/boom-2.webp"],
      ["2", "assets/anim/boom-10.webp"],
    ]);
    // Lexicographic puts boom-10 before boom-2
    expect(byKey.get("boomLex")!.frames.map((f) => f.relPath)).toEqual([
      "assets/anim/boom-1.webp",
      "assets/anim/boom-10.webp",
      "assets/anim/boom-2.webp",
    ]);
    expect(byKey.get("customSort")!.frames.map((f) => f.member)).toEqual([
      "icon_fork",
      "icon_cleaver",
    ]);
  });

  test("canonicalizes '.' and relative '..' paths and rejects escapes, broken symlinks, and bad keys", async () => {
    expect(normalizePosixPath(".")).toBe("");
    expect(normalizePosixPath("./a//b\\c/")).toBe("a/b/c");

    // Big-integer naturalCompare: >15-digit precision & >308-digit no-NaN
    expect(naturalCompare("id-20261201123456789012", "id-20261201123456789013")).toBeLessThan(0);
    const hugeA = `f-${"9".repeat(320)}1`;
    const hugeB = `f-${"9".repeat(320)}2`;
    expect(naturalCompare(hugeA, hugeB)).toBeLessThan(0);
    expect(Number.isNaN(naturalCompare(hugeA, hugeB))).toBe(false);

    // Folder "." and internal ".." canonicalize cleanly into consumedSources
    const ok = await scanAtlasConfig({
      config: defineAtlasConfig({
        top: atlasFolder(".", { recursive: false }),
        canon: ["assets/weapons/../weapons/fork.webp"],
      }),
      rootDir: root,
    });
    expect(ok.consumedSources.has("root-item.webp")).toBe(true);
    expect(ok.consumedSources.has("assets/weapons/fork.webp")).toBe(true);

    // Path traversal escaping rootDir is rejected
    await expect(
      scanAtlasConfig({
        config: defineAtlasConfig({ escape: ["../secret.webp"] }),
        rootDir: root,
      }),
    ).rejects.toThrow(/escapes rootDir/);

    // Absolute path is rejected
    await expect(
      scanAtlasConfig({
        config: defineAtlasConfig({ abs: [outsideFile] }),
        rootDir: root,
      }),
    ).rejects.toThrow(/must be relative/);

    // Non-canonical named map key is rejected so compile-time literal matches runtime key
    await expect(
      scanAtlasConfig({
        config: defineAtlasConfig({
          badMap: { images: { "/fork/": "assets/weapons/fork.webp" } },
        }),
        rootDir: root,
      }),
    ).rejects.toThrow(/canonical POSIX path/);

    // Duplicate basename with different extensions in one folder is rejected
    await expect(
      scanAtlasConfig({
        config: defineAtlasConfig({ dup: "assets/dup" }),
        rootDir: root,
      }),
    ).rejects.toThrow(/duplicate frame name "same"/);

    // Broken symlink produces clear [atlas] error
    await expect(
      scanAtlasConfig({
        config: defineAtlasConfig({ broken: "assets/broken" }),
        rootDir: root,
      }),
    ).rejects.toThrow(/broken symlink/);
  });

  test("supports resolveSource hook and validates forbidden keys, quality, and malformed entries", async () => {
    const config = defineAtlasConfig({
      gear: {
        images: {
          cleaver: "assets/weapons/cleaver.webp",
          fork: "assets/weapons/fork.webp",
        },
      },
    });
    const altPath = join(root, "assets/override/alt-fork.webp");
    const result = await scanAtlasConfig({
      config,
      rootDir: root,
      resolveSource: (rel, abs) => (rel === "assets/weapons/fork.webp" ? altPath : abs),
    });
    expect(result.entries[0]!.frames.find((f) => f.member === "fork")!.absPath).toBe(altPath);

    for (const badKey of ["bad/key", "bad#key", "bad?q", "bad&k", "bad%20", "bad\\k", "..", "."]) {
      expect(() => defineAtlasConfig({ [badKey]: ["assets/weapons/fork.webp"] })).toThrow(
        /invalid atlas key/,
      );
    }
    expect(() => normalizeAtlasEntry("q", { images: ["a.webp"], quality: 85.5 })).toThrow(
      /quality must be an integer/,
    );
    expect(() => normalizeAtlasEntry("bad", {} as never)).toThrow(/invalid entry/);
  });
});
