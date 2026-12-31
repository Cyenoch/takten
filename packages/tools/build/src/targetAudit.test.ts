import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { deflateSync } from "node:zlib";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type Plugin } from "@takten/core";
import { createHostEffect, type Project } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";
import sharp from "sharp";

import {
  AuditServiceKey,
  BuildServiceKey,
  buildFeatureChecks,
  buildTargetBudgetReport,
  buildTools,
  computeSimulationFingerprint,
  detectDuplicateWasm,
  evaluateBudgetSizes,
  inspectMediaArtifacts,
  LOW_TIER_MAX_TEXTURE_EDGE,
  packageSizes,
  pageTargetFiles,
  sizeProblems,
  topContributors,
  verifyPageCursor,
  webSizeProblems,
  type BuildOutput,
  type OutputFile,
} from "./index";

setDefaultTimeout(90_000);

const MIB = 1024 * 1024;
let temp: string;
const scopes: Scope.Closeable[] = [];

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-target-audit-test-"));
});

afterEach(async () => {
  for (const scope of scopes.splice(0).reverse()) {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

afterAll(() => rm(temp, { recursive: true, force: true }));

function makeFile(path: string, bytes: number, sha256 = `sha-${path}`, asset?: string): OutputFile {
  return asset === undefined ? { path, bytes, sha256 } : { path, bytes, sha256, asset };
}

function makeProject(root: string, config: Partial<Project["config"]> = {}): Project {
  return {
    root,
    entry: join(root, "src/main.ts"),
    assetsDir: join(root, "assets"),
    config: {
      name: "audit-fixture",
      entry: "src/main.ts",
      assets: "assets",
      subpackages: {},
      startScene: "scenes/main.scene",
      orientation: "landscape",
      viewSize: { width: 1280, height: 720 },
      startScreen: {
        background: "#0c1118",
        foreground: "#f1f5f9",
        engineBadge: true,
        showProgressText: true,
        appearDelayMs: 200,
        minDisplayMs: 0,
        texts: { en: {}, "zh-CN": {} },
      },
      targets: {},
      licenses: { packages: {}, assets: [] },
      plugins: [],
      ...config,
    } as Project["config"],
  };
}

function makeAstcPayload(
  width: number,
  height: number,
  extraPadding = Math.ceil(width / 4) * Math.ceil(height / 4) * 16,
): Uint8Array {
  const raw = new Uint8Array(16 + extraPadding);
  raw[0] = 0x13;
  raw[1] = 0xab;
  raw[2] = 0xa1;
  raw[3] = 0x5c;
  raw[4] = 4;
  raw[5] = 4;
  raw[6] = 1;
  raw[7] = width & 0xff;
  raw[8] = (width >> 8) & 0xff;
  raw[9] = (width >> 16) & 0xff;
  raw[10] = height & 0xff;
  raw[11] = (height >> 8) & 0xff;
  raw[12] = (height >> 16) & 0xff;
  raw[13] = 1;
  raw[14] = 0;
  raw[15] = 0;
  return raw;
}

function makeWavBytes(durationSec: number, sampleRate = 8000): Uint8Array {
  const samples = Math.max(1, Math.round(durationSec * sampleRate));
  const dataBytes = samples * 2;
  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, dataBytes, true);
  for (let i = 0; i < samples; i++) {
    const t = i / sampleRate;
    const sample = Math.round(Math.sin(2 * Math.PI * 440 * t) * 16000);
    view.setInt16(44 + i * 2, sample, true);
  }
  return new Uint8Array(buf);
}

describe("package limits and single-charge accounting", () => {
  test("evaluateBudgetSizes enforces 85% NearMainLimit, equality pass, +1 byte failure, and independent project budget warning", () => {
    const limit = 4 * MIB;
    const project = makeProject(temp, {
      subpackages: {
        valley: { assets: ["*.jpg"], scenes: [], tables: [], locales: [], remote: false },
      },
      targets: {
        wechat: {
          highPerformancePlus: false,
          budgets: { main: 3_000_000, total: 20 * MIB },
          limits: {},
          preload: {},
        },
      },
    });

    const sixFiles = (totalMain: number): OutputFile[] => {
      const rest = [400, 400, 300, 200, 200];
      const biggest = totalMain - rest.reduce((a, b) => a + b, 0);
      return [
        makeFile("game.js", biggest),
        makeFile("b.bin", 400),
        makeFile("a.bin", 400),
        makeFile("c.bin", 300),
        makeFile("d.bin", 200),
        makeFile("e.bin", 200),
        makeFile("subpackages/valley/game.js", 10),
        makeFile("subpackages/valley/bg.jpg", 990),
      ];
    };

    const at85 = Math.ceil(limit * 0.85);
    const files85 = sixFiles(at85);
    const warn85 = sizeProblems(project, "wechat", files85);
    expect(warn85.some((p) => p.severity === "error")).toBe(false);
    expect(
      warn85.some((p) => p.severity === "warning" && p.message.includes("targets.wechat.budgets")),
    ).toBe(true);
    const nearMsg = warn85.find((p) => p.message.includes("85.0%"))?.message;
    expect(nearMsg).toBeDefined();
    expect(nearMsg!.indexOf("a.bin")).toBeLessThan(nearMsg!.indexOf("b.bin"));
    expect(nearMsg).toContain("d.bin");
    expect(nearMsg).not.toContain("e.bin");

    const eqProblems = sizeProblems(project, "wechat", sixFiles(limit));
    expect(eqProblems.some((p) => p.severity === "error")).toBe(false);
    expect(
      eqProblems.some(
        (p) => p.severity === "warning" && p.message.includes("targets.wechat.budgets"),
      ),
    ).toBe(true);

    const overProblems = sizeProblems(project, "wechat", sixFiles(limit + 1));
    const hardErr = overProblems.find((p) => p.severity === "error");
    expect(hardErr).toBeDefined();
    expect(hardErr!.message).toContain("wechat");
    expect(hardErr!.message).toContain((limit + 1).toLocaleString("en-US"));
    expect(hardErr!.message).toContain(limit.toLocaleString("en-US"));

    // Single canonical helper produces identical rows & diagnostics.
    const evalResult = evaluateBudgetSizes(project, "wechat", files85);
    const totalEntry = evalResult.sizes.find((s) => s.package === "total")!;
    const sumPackages = evalResult.sizes
      .filter((s) => s.package !== "total")
      .reduce((sum, s) => sum + s.used, 0);
    expect(sumPackages).toBe(totalEntry.used);
  });

  test("Douyin applies the split limit even without authored packages", () => {
    const singlePkg = makeProject(temp, {
      targets: {
        douyin: {
          highPerformancePlus: false,
          budgets: { main: 20 * MIB, total: 20 * MIB },
          limits: {},
        },
      },
    });
    const overFourMiB = [makeFile("game.js", 5 * MIB)];
    expect(sizeProblems(singlePkg, "douyin", overFourMiB).some((p) => p.severity === "error")).toBe(
      true,
    );
    expect(
      packageSizes(singlePkg, "douyin", overFourMiB).find((s) => s.package === "main")?.limit,
    ).toBe(4 * MIB);

    const overridden = makeProject(temp, {
      targets: {
        douyin: {
          highPerformancePlus: false,
          budgets: { main: 20 * MIB, total: 20 * MIB },
          limits: { main: 6 * MIB },
        },
      },
    });
    expect(
      sizeProblems(overridden, "douyin", overFourMiB).some((p) => p.severity === "error"),
    ).toBe(false);
  });

  test("web target reports project budget warnings without a hard host limit", () => {
    const webProject = makeProject(temp, {
      targets: {
        web: { fit: "contain", budgets: { main: 1000, total: 2000 } },
      },
    });
    const warnings = webSizeProblems(webProject, [makeFile("assets/app.js", 1500)]);
    expect(warnings.length).toBe(1);
    expect(warnings[0]!.severity).toBe("warning");
    expect(warnings[0]!.message).toContain("targets.web.budgets");
  });

  test("topContributors orders deterministically by bytes descending then path ascending", () => {
    const ordered = topContributors(
      [
        makeFile("z.js", 10),
        makeFile("b.js", 50),
        makeFile("a.js", 50),
        makeFile("c.js", 30),
        makeFile("d.js", 20),
        makeFile("e.js", 15),
      ],
      5,
    );
    expect(ordered.map((f) => f.path)).toEqual(["a.js", "b.js", "c.js", "d.js", "e.js"]);
  });
});

describe("AppBuilder.inspect() non-destructive contract", () => {
  test("does not materialize pending defaults, preserving overrides and exposing dependencies/cycles", () => {
    const defaultPlugin: Plugin = {
      name: "default-svc",
      build() {},
    };
    const overridePlugin: Plugin = {
      name: "default-svc",
      requires: ["dep-a"],
      build(b) {
        b.phase("custom", { before: "last" });
        b.system("custom", "custom.sys", () => () => {});
      },
    };
    const depA: Plugin = {
      name: "dep-a",
      build() {},
    };

    const builder = createApp({ defaultPlugins: [defaultPlugin], stepRate: 60 });
    const before = builder.inspect();
    expect(before.plugins).toEqual(["default-svc"]);
    expect(before.pluginDependencies["default-svc"]?.isDefault).toBe(true);
    expect(before.stepRate).toBe(60);

    // Calling inspect() must NOT have materialized defaultPlugin, so overriding it succeeds!
    builder.use(depA);
    builder.use(overridePlugin);

    const after = builder.inspect();
    expect(after.pluginDependencies["default-svc"]?.overridden).toBe(true);
    expect(after.pluginDependencies["default-svc"]?.requires).toEqual(["dep-a"]);
    expect(after.systems.find((s) => s.name === "custom.sys")?.plugin).toBe("default-svc");
    expect(after.phases.find((p) => p.name === "custom")?.plugin).toBe("default-svc");
  });
});

describe("real ASTC hashed variants, 2048/2049 threshold, and audio metadata", () => {
  test("a native model is charged to its source after compilation", async () => {
    const result = await inspectMediaArtifacts(makeProject(temp), "native", temp, [
      makeFile("Game.app/Contents/Resources/assets/runner.glb.bin", 2048, "sha", "runner.glb"),
    ]);
    expect(result.costs[0]).toMatchObject({ origin: "runner.glb", kind: "model", bytes: 2048 });
  });

  test("audits compressed Web ASTC blocks and deduplicates low-tier OversizedTexture", async () => {
    const dir = join(temp, "media-real-astc");
    const png2048 = await sharp({
      create: {
        width: 2048,
        height: 2048,
        channels: 4,
        background: { r: 80, g: 90, b: 100, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const png2049 = await sharp({
      create: {
        width: 2049,
        height: 2048,
        channels: 4,
        background: { r: 80, g: 90, b: 100, alpha: 1 },
      },
    })
      .png()
      .toBuffer();
    const rawAstc2049 = makeAstcPayload(2049, 2048);
    const compressedAstc2049 = deflateSync(rawAstc2049);

    await Bun.write(join(dir, "assets/edge.2048aaaa.png"), png2048);
    await Bun.write(join(dir, "assets/snow.2049bbbb.png"), png2049);
    await Bun.write(join(dir, "assets/snow.png.astc.deadbeef.bin"), compressedAstc2049);
    await Bun.write(
      join(dir, "assets/orphan.png.astc.11223344.bin"),
      deflateSync(makeAstcPayload(64, 64)),
    );

    const project = makeProject(dir);
    // Real `assets.ts` emission shape: `origin` (`file.asset`) is `"snow.png"` for BOTH PNG and hashed ASTC!
    const files: OutputFile[] = [
      makeFile("assets/edge.2048aaaa.png", png2048.byteLength, "sha-2048", "edge.png"),
      makeFile("assets/snow.2049bbbb.png", png2049.byteLength, "sha-2049", "snow.png"),
      makeFile(
        "assets/snow.png.astc.deadbeef.bin",
        compressedAstc2049.byteLength,
        "sha-astc",
        "snow.png",
      ),
      makeFile("assets/orphan.png.astc.11223344.bin", 80, "sha-orphan", "orphan.png"),
    ];

    // On Web: ASTC is classified as texture, reports INFLATED byte length, and emits ZERO OversizedTexture warnings.
    const webRes = await inspectMediaArtifacts(project, "web", dir, files);
    const webAstc = webRes.costs.find((c) => c.path === "assets/snow.png.astc.deadbeef.bin");
    expect(webAstc?.kind).toBe("texture");
    expect(webAstc?.variants).toEqual(["astc", "compressed"]);
    expect(webAstc?.decodedBytes).toBe(rawAstc2049.byteLength);
    expect(webAstc?.gpuBytes).toBe(rawAstc2049.byteLength - 16);
    expect(webAstc?.bytes).toBe(compressedAstc2049.byteLength);
    expect(webRes.issues.filter((i) => i.code === "OversizedTexture")).toEqual([]);
    expect(
      webRes.issues.some(
        (i) => i.code === "UnsupportedVariant" && i.file === "orphan.png" && i.severity === "error",
      ),
    ).toBe(true);

    // On WeChat: 2048 passes cleanly, 2049 triggers EXACTLY ONE deduplicated OversizedTexture warning.
    const wechatRes = await inspectMediaArtifacts(project, "wechat", dir, files);
    const oversized = wechatRes.issues.filter((i) => i.code === "OversizedTexture");
    expect(oversized.length).toBe(1);
    expect(oversized[0]!.file).toBe("snow.png");
    expect(oversized[0]!.required).toBe(2049);
    expect(oversized[0]!.available).toBe(LOW_TIER_MAX_TEXTURE_EDGE);
    expect(wechatRes.estimates.textures).toBe(
      2048 * 2048 * 4 +
        Math.floor((2048 * 2048 * 4) / 3) +
        2049 * 2048 * 4 +
        Math.floor((2049 * 2048 * 4) / 3) +
        4096, // Blocks only, excluding the container header.
    );
  });

  test("real @takten/media/audio converts WAV to MP3, attributes sound metadata, honors keep, and rejects invalid loop before publish", async () => {
    const root = join(temp, "real-audio-pipeline");
    const wavBytes = makeWavBytes(0.5);
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        name: "real-audio-pipeline",
        targets: { web: {} },
        plugins: [
          {
            use: "@takten/media/audio",
            config: {
              keep: ["keep.wav"],
              loops: [{ include: ["sfx.wav"], start: 0, end: 0.5 }],
            },
          },
        ],
      }),
    );
    await Bun.write(
      join(root, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    );
    await Bun.write(
      join(root, "src/authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
    await Bun.write(join(root, "assets/keep.wav"), wavBytes);
    await Bun.write(join(root, "assets/sfx.wav"), wavBytes);

    const scope = Scope.makeUnsafe();
    scopes.push(scope);
    const { audit, build } = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        return {
          audit: yield* host.service(AuditServiceKey),
          build: yield* host.service(BuildServiceKey),
        };
      }).pipe(Scope.provide(scope)),
    );

    const report = await Effect.runPromise(audit.runReport({ targets: ["web"] }));
    const web = report.reports[0]!;
    const keepIssue = web.issues.find(
      (i) => i.code === "UncompressedAudio" && i.file === "keep.wav",
    );
    expect(keepIssue).toBeDefined();
    expect(keepIssue!.detail).toContain('"keep"');
    expect(web.issues.some((i) => i.code === "UncompressedAudio" && i.file === "sfx.wav")).toBe(
      false,
    );
    const mp3Cost = web.files.find((f) => f.origin === "sfx.wav" && f.path.endsWith(".mp3"));
    expect(mp3Cost).toBeDefined();
    expect(mp3Cost?.audio?.duration).toBeGreaterThan(0.4);
    expect(mp3Cost?.audio?.loudness).toBeLessThan(0);
    expect(mp3Cost?.audio?.delay).toBeGreaterThan(0);
    expect(mp3Cost?.variants).toContain("loop");

    // Publish valid build first, then break loop range -> build.run rejects and preserves prior release.
    const outDir = join(temp, "real-audio-out");
    await Effect.runPromise(build.run("web", outDir));
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({
        name: "real-audio-pipeline",
        targets: { web: {} },
        plugins: [
          {
            use: "@takten/media/audio",
            config: {
              keep: ["keep.wav"],
              loops: [{ include: ["sfx.wav"], start: 0, end: 99 }],
            },
          },
        ],
      }),
    );
    const badScope = Scope.makeUnsafe();
    scopes.push(badScope);
    await expect(
      Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          const b = yield* host.service(BuildServiceKey);
          return yield* b.run("web", outDir);
        }).pipe(Scope.provide(badScope)),
      ),
    ).rejects.toThrow(/loop/i);
  });
});

describe("mobile fragment precision, duplicate WASM, reproducibility, and multi-target parity", () => {
  test("rejects ES3 .glsl and raw .shader.json without highp, accepts CRLF+BOM .frag and compiled effect .shader.json", async () => {
    const root = join(temp, "precision-es3-crlf");
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({ name: "precision-es3-crlf", targets: { web: {} } }),
    );
    await Bun.write(
      join(root, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    );
    await Bun.write(
      join(root, "src/authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
    await Bun.write(
      join(root, "assets/bad_es3.glsl"),
      `#version 300 es\nout vec4 fragColor;\nvoid main() { fragColor = vec4(1.0); }\n`,
    );
    await Bun.write(
      join(root, "assets/bad_raw.shader.json"),
      JSON.stringify({ name: "badRaw", fragment: "void main() { gl_FragColor = vec4(1.0); }" }),
    );
    await Bun.write(
      join(root, "assets/good_crlf.frag"),
      "\uFEFF#version 300 es\r\nprecision highp float;\r\nout vec4 fragColor;\r\nvoid main() { fragColor = vec4(1.0); }\r\n",
    );
    await Bun.write(
      join(root, "assets/good_effect.shader.json"),
      JSON.stringify({
        name: "effect",
        uniforms: {},
        fragment: "vec4 effect(vec2 uv) { return source(uv); }",
      }),
    );

    const scope = Scope.makeUnsafe();
    scopes.push(scope);
    const audit = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        return yield* host.service(AuditServiceKey);
      }).pipe(Scope.provide(scope)),
    );

    const report = await Effect.runPromise(
      audit.runReport({ targets: ["web", "wechat", "douyin"] }),
    );
    const wechatPrecision = report.problems.filter(
      (p) => p.code === "mobile-fragment-precision" && p.target === "wechat",
    );
    expect(wechatPrecision.map((p) => p.file).sort()).toEqual([
      "assets/bad_es3.glsl",
      "assets/bad_raw.shader.json",
    ]);
    expect(
      report.problems.some((p) => p.code === "mobile-fragment-precision" && p.target === "web"),
    ).toBe(false);
  });

  test("duplicate WASM detection flags hash and key collisions and mid-staging edit preserves prior release", async () => {
    const sameHash = detectDuplicateWasm(
      [
        makeFile("wasm/rapier.wasm", 1000, "identical-sha"),
        makeFile("subpackages/physics/wasm/copy.wasm", 1000, "identical-sha"),
      ],
      "wechat",
    );
    expect(sameHash.length).toBe(1);
    expect(sameHash[0]).toMatchObject({ code: "DuplicateWasm", severity: "error" });
    expect(sameHash[0]!.detail).toContain("wasm/rapier.wasm");
    expect(sameHash[0]!.detail).toContain("subpackages/physics/wasm/copy.wasm");

    const sameKey = detectDuplicateWasm(
      [
        makeFile("wasm/physics.11111111.wasm", 1000, "sha-a"),
        makeFile("subpackages/physics/wasm/physics.22222222.wasm.br", 600, "sha-b"),
      ],
      "douyin",
    );
    expect(sameKey.length).toBe(1);

    // Real build reproducibility & mid-staging verifyInputs failure preserving prior release.
    const root = join(temp, "repro-and-preserve");
    await Bun.write(
      join(root, "takten.json"),
      JSON.stringify({ name: "repro-and-preserve", targets: { web: {} } }),
    );
    await Bun.write(
      join(root, "src/main.ts"),
      `import { createApp } from "@takten/core";\nimport { Effect } from "effect";\nexport const inputs = [];\nexport const configure = (options) => Effect.succeed(createApp(options));\n`,
    );
    await Bun.write(
      join(root, "src/authoring.ts"),
      `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
    );
    await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
    await Bun.write(join(root, "assets/marker.txt"), "v1");

    const scope = Scope.makeUnsafe();
    scopes.push(scope);
    const build = await Effect.runPromise(
      Effect.gen(function* () {
        const host = yield* createHostEffect();
        yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
        yield* host.project.open(root);
        return yield* host.service(BuildServiceKey);
      }).pipe(Scope.provide(scope)),
    );

    const outA = join(temp, "repro-out-a");
    const outB = join(temp, "repro-out-b");
    const first = await Effect.runPromise(build.run("web", outA));
    const second = await Effect.runPromise(build.run("web", outB));
    expect(second.files.map((f) => [f.path, f.sha256])).toEqual(
      first.files.map((f) => [f.path, f.sha256]),
    );

    await expect(
      Effect.runPromise(
        build.run("web", outA, {
          verifyInputs() {
            throw new Error("[snapshot] stale input: assets/marker.txt changed during capture");
          },
        }),
      ),
    ).rejects.toThrow(/stale input/);
    // Prior accepted release in outA stays intact!
    const preserved = await Bun.file(
      join(outA, first.files.find((f) => f.path.includes("marker"))!.path),
    ).text();
    expect(preserved).toBe("v1");
  });

  test("equivalent simulation fingerprint ignores presentation-only plugins and featureChecks use exact service keys", () => {
    const project = makeProject(temp);
    const basePlan = {
      plugins: ["physics3d"],
      pluginDependencies: { physics3d: { requires: [], includes: [] } },
      services: { "@takten/physics3d/Physics3D": "rapier" },
      providerOrder: [
        { service: "@takten/physics3d/Physics3D", backend: "rapier", plugin: "physics3d" },
      ],
      overriddenServices: [],
      capabilities: {},
      systems: [{ phase: "update", name: "solve", plugin: "physics3d" }],
      phases: [{ name: "update", plugin: "physics3d" }],
      inputs: ["controls:16"],
      stepRate: 60,
      deterministic: true,
      rollback: true,
      hasPresentationWorld: false,
    };
    const headlessOutput = {
      project,
      target: "web",
      dir: temp,
      files: [makeFile("wasm/rapier.wasm", 100, "deadbeef")],
      generatedFiles: {},
      modules: [],
      inputs: [],
      imports: new Map(),
      sourceMaps: {},
      scenes: { "scenes/main.scene": { entities: {} } },
      namedByData: [],
      release: false,
      render: { withoutWgsl: [] },
      configured: {
        pixiRender: [],
        defineShader: [],
        wechatServices: [],
        douyinServices: [],
        plan: basePlan,
      },
    } as unknown as BuildOutput;

    const mixedOutput = {
      ...headlessOutput,
      target: "wechat",
      configured: {
        ...headlessOutput.configured,
        graphics3D: true,
        plan: {
          ...basePlan,
          plugins: ["physics3d", "camera", "graphics3D", "render", "ui", "audio"],
          services: {
            ...basePlan.services,
            "@takten/render/Render": "pixi",
            "@takten/ui/UiApi": "pixi",
            "@takten/audio/AudioMixer": "web",
          },
          systems: [
            ...basePlan.systems,
            { phase: "camera", name: "camera.follow", plugin: "camera" },
            { phase: "last", name: "graphics3D.playback", plugin: "graphics3D" },
            { phase: "last", name: "audio.activation.AudioSource", plugin: "audio" },
          ],
          phases: [...basePlan.phases, { name: "camera", plugin: "camera" }],
          hasPresentationWorld: true,
        },
      },
    } as unknown as BuildOutput;

    expect(computeSimulationFingerprint(headlessOutput)).toBe(
      computeSimulationFingerprint(mixedOutput),
    );
    const native = (sha256: string) =>
      computeSimulationFingerprint({
        ...headlessOutput,
        target: "native",
        files: [makeFile("Game.app/Contents/MacOS/Game", 1000)],
        wasmSources: { "wasm/rapier.wasm": { sha256, bytes: 100 } },
      });
    expect(native("deadbeef")).toBe(computeSimulationFingerprint(headlessOutput));
    expect(native("beadfeed")).not.toBe(native("deadbeef"));

    const checks = buildFeatureChecks({
      ...mixedOutput,
      render: { webGPU: { file: "src/main.ts", line: 10 }, unused: undefined, withoutWgsl: [] },
    } as BuildOutput);
    expect(checks.find((c) => c.feature === "graphics3d")?.result).toBe("incompatible");
    expect(checks.find((c) => c.feature === "graphics3d")?.location).toBe("src/main.ts:10");
    expect(checks.find((c) => c.feature === "audio")?.result).toBe("available");
    expect(checks.find((c) => c.feature === "ui")?.result).toBe("available");
    expect(checks.find((c) => c.feature === "camera")?.result).toBe("available");
  });

  test("pageTargetFiles and verifyPageCursor paginate deterministically and refuse stale cursors", async () => {
    const dir = join(temp, "paging");
    const project = makeProject(dir);
    const output = {
      project,
      target: "web",
      dir,
      files: [
        makeFile("c.js", 100),
        makeFile("a.js", 300),
        makeFile("b.js", 200),
        makeFile("d.js", 50),
      ],
      generatedFiles: {},
      modules: [],
      inputs: [],
      imports: new Map(),
      sourceMaps: {},
      scripts: new Map([["b.js", { stage: "bun", inputs: [] }]]),
      scenes: {},
      namedByData: [],
      release: false,
      render: { withoutWgsl: [] },
      configured: { pixiRender: [], defineShader: [], wechatServices: [], douyinServices: [] },
    } as unknown as BuildOutput;

    const reportRev1 = await buildTargetBudgetReport(output, "rev-1");
    const page1 = pageTargetFiles(reportRev1, { limit: 2 });
    expect(page1.stale).toBe(false);
    if (page1.stale) throw new Error("unexpected stale");
    expect(page1.files.map((f) => f.path)).toEqual(["a.js", "b.js"]);
    expect(page1.files[0]?.script).toEqual({ stage: "unavailable" });
    expect(page1.files[1]?.script).toEqual({ stage: "bun", inputs: [] });

    const page2 = pageTargetFiles(reportRev1, { cursor: page1.nextCursor!, limit: 2 });
    expect(page2.stale).toBe(false);
    if (page2.stale) throw new Error("unexpected stale");
    expect(page2.files.map((f) => f.path)).toEqual(["c.js", "d.js"]);
    expect(page2.nextCursor).toBeNull();

    expect("stale" in verifyPageCursor(page1.nextCursor!, "rev-2", "web")).toBe(true);
    expect("stale" in verifyPageCursor(page1.nextCursor!, "rev-1", "wechat")).toBe(true);
  });

  test("buildFeatureChecks classifies invalid [app] configure failures and unknown/remote wechat preloads", () => {
    const project = makeProject(temp, {
      subpackages: {
        cdn: { assets: ["*.bin"], scenes: [], tables: [], locales: [], remote: true },
      },
      targets: {
        wechat: {
          highPerformancePlus: false,
          budgets: { main: 4_000_000, total: 20_000_000 },
          limits: {},
          preload: {
            runtime: { platforms: ["iOS"], query: {} },
            missing: { platforms: ["iOS"], query: {} },
            cdn: { platforms: ["iOS"], query: {} },
          },
        },
      },
    });
    const base = {
      project,
      target: "wechat",
      dir: temp,
      files: [],
      generatedFiles: {},
      modules: [],
      inputs: [],
      imports: new Map(),
      sourceMaps: {},
      scenes: {},
      namedByData: [],
      release: false,
      render: { unused: undefined, withoutWgsl: [] },
    };
    const makeChecks = (message: string, graphics3D = false) =>
      buildFeatureChecks({
        ...base,
        configured: {
          ...(graphics3D ? { graphics3D: true as const } : {}),
          pixiRender: [],
          defineShader: [],
          wechatServices: [],
          douyinServices: [],
          failure: { file: "src/main.ts", line: 12, message, device: false },
        },
      } as unknown as BuildOutput);

    const req = makeChecks(`[app] plugin "physics3d" requires "transform"; add "transform" first`);
    expect(req.find((c) => c.feature === "physics3d")).toMatchObject({
      dimension: "3d",
      result: "needsProvider",
      location: "src/main.ts:12",
    });
    expect(req.find((c) => c.feature === "physics3d")?.reason).toContain('register "transform"');
    expect(req.find((c) => c.feature === "preload:missing")).toMatchObject({
      result: "incompatible",
      location: "takten.json",
    });
    expect(req.find((c) => c.feature === "preload:runtime")?.result).toBe("incompatible");
    expect(req.find((c) => c.feature === "preload:cdn")?.reason).toContain("remote subpackage");

    const dup = makeChecks(`[app] two different plugins are named "render"`);
    expect(dup.find((c) => c.feature === "render")?.result).toBe("incompatible");

    const cycle = makeChecks(`[app] plugin dependency cycle involving "nav3d"`);
    expect(cycle.find((c) => c.feature === "nav3d")).toMatchObject({
      dimension: "3d",
      result: "incompatible",
    });

    const rollback = makeChecks(
      `[app] rollback is on, but backend "custom" for "@takten/physics3d/Physics3D" cannot be snapshotted`,
    );
    expect(rollback.find((c) => c.feature === "@takten/physics3d/Physics3D")).toMatchObject({
      dimension: "3d",
      result: "incompatible",
    });

    const det = makeChecks(
      `[app] determinism is required, but backend "custom" for "@takten/physics2d/Physics2D" is not deterministic`,
    );
    expect(det.find((c) => c.feature === "@takten/physics2d/Physics2D")).toMatchObject({
      dimension: "2d",
      result: "incompatible",
    });
  });

  test("real-pipeline audit of planar, physics-only, spatial-viewer, and mixed fixtures preserves defaultPlugins and equal fingerprints", async () => {
    const runFixture = async (
      name: string,
      mainSource: string,
      targets: readonly ("web" | "wechat" | "douyin")[],
      extraConfig: Record<string, unknown> = {},
    ) => {
      const root = join(temp, `fixture-${name}`);
      await Bun.write(
        join(root, "takten.json"),
        JSON.stringify({ name, targets: { web: {} }, ...extraConfig }),
      );
      await Bun.write(join(root, "src/main.ts"), mainSource);
      await Bun.write(
        join(root, "src/authoring.ts"),
        `import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n`,
      );
      await Bun.write(join(root, "scenes/main.scene"), `{"entities":{}}`);
      const scope = Scope.makeUnsafe();
      scopes.push(scope);
      const audit = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          return yield* host.service(AuditServiceKey);
        }).pipe(Scope.provide(scope)),
      );
      return Effect.runPromise(audit.runReport({ targets }));
    };

    const planar = await runFixture(
      "planar",
      `import { createApp } from "@takten/core";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options).use(transformPlugin));
`,
      ["web"],
    );
    expect(planar.featurePlans[0]?.services["@takten/save/Saves"]).toBeDefined();
    expect(planar.featurePlans[0]?.plugins).not.toContain("physics3d");
    expect(planar.featurePlans[0]?.plugins).not.toContain("graphics3D");

    const viewer = await runFixture(
      "viewer",
      `import { assetsPlugin } from "@takten/assets";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { Platform } from "@takten/platform";
import { pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ ...options, presentationEntities: 32 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(cameraPlugin)
      .use(graphics3D())
      .use(pixiRender({ platform, backend: "webgl2" }));
  });
`,
      ["web"],
    );
    expect(viewer.featurePlans[0]?.services["@takten/save/Saves"]).toBeDefined();
    expect(viewer.featurePlans[0]?.plugins).not.toContain("physics3d");
    expect(
      viewer.featureChecks.some((c) => c.feature === "graphics3d" && c.dimension === "3d"),
    ).toBe(true);

    const wasmSubpkg = {
      plugins: [
        {
          use: "@takten/build/subpackages",
          config: {
            wasm: {
              wechat: { physics: ["wasm/rapier_wasm3d_bg.wasm"] },
              douyin: { physics: ["wasm/rapier_wasm3d_bg.wasm"] },
            },
          },
        },
      ],
    };

    const headlessPhysics = await runFixture(
      "headless-physics",
      `import { createApp } from "@takten/core";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) =>
  Effect.succeed(
    createApp({ ...options, deterministic: true, rollback: true, stepRate: 60 })
      .use(transformPlugin)
      .use(physics3dPlugin({ backend: rapierPhysics3d() })),
  );
`,
      ["web"],
    );

    const mixed = await runFixture(
      "mixed",
      `import { assetsPlugin } from "@takten/assets";
import { audioPlugin } from "@takten/audio";
import { silentAudio } from "@takten/audio-silent";
import { cameraPlugin } from "@takten/camera";
import { createApp } from "@takten/core";
import { graphics3D } from "@takten/graphics3d";
import { physics3dPlugin } from "@takten/physics3d";
import { rapierPhysics3d } from "@takten/physics3d-rapier";
import { Platform } from "@takten/platform";
import { pixiRender } from "@takten/render-pixi";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) =>
  Effect.gen(function* () {
    const platform = yield* Platform;
    return createApp({ ...options, deterministic: true, rollback: true, stepRate: 60, presentationEntities: 32 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(physics3dPlugin({ backend: rapierPhysics3d() }))
      .use(cameraPlugin)
      .use(graphics3D())
      .use(pixiRender({ platform, backend: "webgl2" }))
      .use(audioPlugin({ backend: silentAudio() }));
  });
`,
      ["web", "wechat", "douyin"],
      wasmSubpkg,
    );

    const headlessFp = headlessPhysics.featurePlans[0]?.simulationFingerprint;
    expect(headlessFp).toBeTruthy();
    expect(mixed.featurePlans.map((p) => p.target)).toEqual(["web", "wechat", "douyin"]);
    for (const plan of mixed.featurePlans) {
      expect(plan.services["@takten/save/Saves"]).toBeDefined();
      expect(plan.simulationFingerprint).toBe(headlessFp!);
    }
    const douyinWasm = mixed.reports
      .find((r) => r.target === "douyin")!
      .files.find((f) => f.kind === "wasm");
    expect(douyinWasm?.variants).toContain("br");
    expect(douyinWasm?.decodedBytes).toBeGreaterThan(douyinWasm!.bytes);
  });
});
