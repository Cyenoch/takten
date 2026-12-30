import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";

import {
  atlasFolder,
  createAtlasPlugin,
  defineAtlasConfig,
  generateAtlasTypes,
  packAtlases,
  planAtlasGroups,
  syncAtlasTypesFile,
} from "../src/pluginEntry";

const REPO_ROOT = resolve(import.meta.dir, "../../..");

async function makeSquare(path: string, size: number, r: number, g: number, b: number) {
  const buf = new Uint8Array(size * size * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  await mkdir(join(path, ".."), { recursive: true });
  await sharp(Buffer.from(buf), { raw: { width: size, height: size, channels: 4 } })
    .webp({ lossless: true })
    .toFile(path);
}

describe("createAtlasPlugin (Bun.build integration)", () => {
  let root = "";

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "atlas-plugin-test-"));
    await makeSquare(join(root, "public/icons/alpha.webp"), 24, 255, 0, 0);
    await makeSquare(join(root, "public/icons/beta.webp"), 16, 0, 255, 0);
    await makeSquare(join(root, "public/anim/f1.webp"), 20, 0, 0, 255);
    await makeSquare(join(root, "public/anim/f2.webp"), 20, 255, 255, 0);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("recorded atlas neighbours respect page budgets, sampling and independent unloading", async () => {
    const input = {
      rootDir: join(root, "public"),
      cacheDir: join(root, "plan-cache"),
      config: {
        alpha: ["icons/alpha.webp"],
        beta: ["icons/beta.webp"],
        first: ["anim/f1.webp"],
        second: ["anim/f2.webp"],
      },
    };
    const room = { residency: "room", filter: "linear", colorSpace: "srgb" } as const;
    const usage = {
      residentBytes: 16384,
      entries: {
        alpha: room,
        beta: room,
        first: { ...room, filter: "nearest" },
        second: { ...room, residency: "hud" },
      },
      sequences: [["alpha#0", "beta#0", "alpha#0", "first#0", "second#0"]],
    } as const;
    const result = await planAtlasGroups(input, usage);
    expect(result.after.transitions).toBe(2);
    expect(result.decisions.map((d) => d.reason)).toEqual(["joined", "filter", "residency"]);
    expect(result.after.measured).toBeUndefined();
    const capped = await planAtlasGroups(input, {
      ...usage,
      residentBytes: result.before.residentBytes,
    });
    expect(capped.after).toEqual(capped.before);
    expect(capped.decisions[0]?.reason).toBe("budget");
    expect(capped.config).toEqual(input.config);
  });

  test("injects virtual:atlas module, emits valid ambient .d.ts passing real tsc, and works at runtime", async () => {
    const config = defineAtlasConfig({
      icons: "icons",
      anim: atlasFolder("anim", { mode: "sequence" }),
    });

    const entryPath = join(root, "entry-virtual.ts");
    await Bun.write(
      entryPath,
      [
        'import { atlas, atlasManifest, type TestAtlasFrameId } from "virtual:atlas";',
        'const id: TestAtlasFrameId = "icons/alpha";',
        "export const alpha = atlas.frame(id);",
        'export const beta = atlas.get("icons", "beta");',
        'export const f1 = atlas.frame("anim#1");',
        'export const allAnim = atlas.frames("anim");',
        "export const manifest = atlasManifest;",
      ].join("\n"),
    );

    const outDir = join(root, "dist-virtual");
    const dtsPath = join(root, "atlas-virtual.d.ts");
    let packedPages = 0;

    const bundle = await Bun.build({
      entrypoints: [entryPath],
      target: "bun",
      plugins: [
        createAtlasPlugin({
          config,
          rootDir: join(root, "public"),
          outDir,
          dtsPath,
          cacheDir: join(root, ".cache"),
          typegen: {
            schemaName: "TestAtlasSchema",
            virtualModule: "virtual:atlas",
            packageImport: resolve(REPO_ROOT, "packages/atlas/src/index.ts"),
          },
          onPacked(result) {
            packedPages = result.pages.length;
          },
        }),
      ],
    });

    expect(bundle.success).toBe(true);
    expect(packedPages).toBe(2);

    const code = await bundle.outputs[0]!.text();
    expect(code).not.toMatch(/\b(?:eval|(?:new\s+)?Function)\s*\(/);

    const builtFile = join(root, "built-virtual.mjs");
    await Bun.write(builtFile, code);
    const mod = (await import(builtFile)) as {
      alpha: { width: number; height: number; pageMeta: { url: string } };
      beta: { width: number; height: number };
      f1: { member: string; width: number };
      allAnim: readonly { member: string }[];
      manifest: { pages: Record<string, { url: string }> };
    };

    expect(mod.alpha.width).toBe(24);
    expect(mod.alpha.height).toBe(24);
    expect(mod.beta.width).toBe(16);
    expect(mod.f1.member).toBe("1");
    expect(mod.f1.width).toBe(20);
    expect(mod.allAnim.map((f) => f.member)).toEqual(["0", "1"]);

    for (const page of Object.values(mod.manifest.pages)) {
      const diskPath = join(outDir, page.url.replace(/^\//, ""));
      expect(await Bun.file(diskPath).exists()).toBe(true);
    }

    // Run REAL `tsc --noEmit` on the generated ambient virtual:atlas .d.ts + entry-virtual.ts!
    const tsconfigPath = join(root, "tsconfig.virtual-check.json");
    await Bun.write(
      tsconfigPath,
      JSON.stringify({
        compilerOptions: {
          target: "ES2023",
          module: "ESNext",
          moduleResolution: "Bundler",
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        files: [dtsPath, entryPath],
      }),
    );
    const tscRes = Bun.spawnSync([join(REPO_ROOT, "node_modules/.bin/tsc"), "-p", tsconfigPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(tscRes.stderr.toString()).toBe("");
    expect(tscRes.stdout.toString()).toBe("");
    expect(tscRes.exitCode).toBe(0);

    const dts = await Bun.file(dtsPath).text();
    expect((await syncAtlasTypesFile(dtsPath, dts, true)).changed).toBe(false);
    await expect(syncAtlasTypesFile(dtsPath, `${dts}// stale`, true)).rejects.toThrow(
      /out of date/,
    );
  });

  test("generateAtlasTypes output with >76-char multiline unions passes `bun fmt --check` cleanly", async () => {
    const longNames = Array.from({ length: 12 }, (_, i) => `very_descriptive_icon_name_${i}`);
    const longIndices = Array.from({ length: 24 }, (_, i) => String(i));
    const generated = generateAtlasTypes(
      [
        {
          key: "bigNamed",
          kind: "named",
          options: {} as never,
          frames: longNames.map((member) => ({
            key: "bigNamed",
            member,
            relPath: `icons/${member}.webp`,
            absPath: `/tmp/${member}.webp`,
          })),
        },
        {
          key: "bigSeq",
          kind: "sequence",
          options: {} as never,
          frames: longIndices.map((member) => ({
            key: "bigSeq",
            member,
            relPath: `anim/${member}.webp`,
            absPath: `/tmp/${member}.webp`,
          })),
        },
      ],
      { schemaName: "LongAtlasSchema" },
    );
    // Must not contain trailing space before newline
    expect(generated).not.toMatch(/:\s+\n/);
    const outPath = join(root, "long-atlas.gen.d.ts");
    await Bun.write(outPath, generated);
    const fmt = Bun.spawnSync(["bun", "fmt", "--check", outPath], {
      cwd: REPO_ROOT,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(fmt.exitCode).toBe(0);
  });

  test("replaces a real placeholder TS module using pre-packed manifest and recovers after transient onPacked error", async () => {
    const config = defineAtlasConfig({ icons: "icons" });
    const packed = await packAtlases({
      config,
      rootDir: join(root, "public"),
      cacheDir: join(root, ".cache"),
      resolvePageUrl: (page) => `https://cdn.example.com/${page.relPath}`,
    });

    const placeholderPath = join(root, "src/atlasManifest.ts");
    await mkdir(join(placeholderPath, ".."), { recursive: true });
    await Bun.write(
      placeholderPath,
      "export const atlasManifest = { pages: {}, entries: {} }; export const atlasSourceFallback = { entries: {} };\n",
    );
    const entryPath = join(root, "src/entry.ts");
    await Bun.write(
      entryPath,
      'export { atlasManifest, atlasSourceFallback } from "./atlasManifest";\n',
    );

    let attempts = 0;
    const plugin = createAtlasPlugin({
      packed,
      manifestModule: /[/\\]src[/\\]atlasManifest\.ts$/,
      onPacked() {
        attempts++;
        if (attempts === 1) throw new Error("transient failure");
      },
    });

    // First build fails cleanly without poisoning the plugin instance
    let firstError: unknown;
    try {
      await Bun.build({ entrypoints: [entryPath], target: "bun", plugins: [plugin] });
    } catch (error) {
      firstError = error;
    }
    expect(String(firstError)).toContain("transient failure");

    // Second build with the same plugin instance succeeds
    const bundle = await Bun.build({
      entrypoints: [entryPath],
      target: "bun",
      plugins: [plugin],
    });
    expect(bundle.success).toBe(true);
    const builtFile = join(root, "built-placeholder.mjs");
    await Bun.write(builtFile, await bundle.outputs[0]!.text());
    const mod = (await import(builtFile)) as {
      atlasManifest: { pages: Record<string, { url: string }> };
      atlasSourceFallback: unknown;
    };
    expect(mod.atlasSourceFallback).toBeUndefined();
    expect(mod.atlasManifest.pages["icons-0"]!.url).toMatch(
      /^https:\/\/cdn\.example\.com\/assets\/_atlases\/icons-0\.[0-9a-f]{10}\.webp$/,
    );
  });
});
