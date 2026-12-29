import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  emptyStats,
  summarizeRenderDiagnostic,
  type RenderFrameDiagnostic,
  type SpatialShadowDiagnostic,
} from "@takten/render";

import { evaluateRenderBudgets, resolveScenePath } from "../src/renderAudit";
import { cliIn, configure, connectAgent, SCENE } from "./testbed";

setDefaultTimeout(60_000);

let temp: string;
beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "engine-cli-render-audit-"));
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const { engine, newProject } = cliIn(() => temp);

function makeSampleDiagnostic(): RenderFrameDiagnostic {
  return {
    backend: "webgpu",
    tier: "high",
    stats: {
      ...emptyStats(),
      draws: 12,
      vertices: 480,
      passes: 2,
      targetBytes: 1_843_200,
    },
    passes: [
      {
        id: "world",
        targetName: "picture",
        targetFormat: "rgba16float",
        width: 640,
        height: 360,
        draws: 11,
        vertices: 474,
        cpuMs: 1.1,
        gpuMs: 0.4,
      },
      {
        id: "post",
        targetName: "canvas",
        targetFormat: "rgba8unorm",
        width: 640,
        height: 360,
        draws: 1,
        vertices: 6,
        cpuMs: 0.2,
        gpuMs: undefined,
        targetBytes: 0,
      },
    ],
    batchBreaks: [
      { passId: "world", drawIndex: 0, reason: "initial", detail: "pass world" },
      { passId: "world", drawIndex: 1, reason: "shader_change", detail: "A -> B" },
      {
        passId: "world",
        drawIndex: 2,
        reason: "material_over_16_floats",
        detail: "entity 42 (Material:shockwave, 24 floats) -> MeshNode",
      },
    ],
  };
}

describe("evaluateRenderBudgets", () => {
  test("a partial pass sum cannot satisfy a frame budget, a whole-frame GPU timer can", () => {
    const base = makeSampleDiagnostic();
    expect(
      evaluateRenderBudgets(summarizeRenderDiagnostic(base), { maxGpuMs: 2 }, base).violations,
    ).toMatchObject([{ metric: "gpuMs", actual: null }]);
    const timed: RenderFrameDiagnostic = {
      ...base,
      backend: "webgl2",
      gpuMs: 1.5,
      passes: base.passes.map((pass) => ({ ...pass, gpuMs: undefined })),
    };
    expect(
      evaluateRenderBudgets(summarizeRenderDiagnostic(timed), { maxGpuMs: 1 }, timed).violations,
    ).toMatchObject([{ metric: "gpuMs", actual: 1.5 }]);
  });

  test("passes when all metrics are within specified budgets", () => {
    const summary = summarizeRenderDiagnostic(makeSampleDiagnostic());
    // picture target: 640 * 360 * 8 = 1_843_200 bytes; 3 batch breaks; 1 over-16 fallback
    const result = evaluateRenderBudgets(summary, {
      maxDraws: 12,
      maxBatchBreaks: 3,
      maxTargetBytes: 1_843_200,
      maxOver16Fallbacks: 1,
    });
    expect(result).toEqual({
      budgets: {
        maxDraws: 12,
        maxBatchBreaks: 3,
        maxTargetBytes: 1_843_200,
        maxOver16Fallbacks: 1,
      },
      violations: [],
      ok: true,
    });
  });

  test("reports exact violations for each breached threshold", () => {
    const summary = summarizeRenderDiagnostic(makeSampleDiagnostic());
    const result = evaluateRenderBudgets(summary, {
      maxDraws: 10,
      maxBatchBreaks: 2,
      maxTargetBytes: 1_000_000,
      maxOver16Fallbacks: 0,
    });
    expect(result.ok).toBe(false);
    expect(result.violations).toEqual([
      {
        budget: "maxDraws",
        metric: "draws",
        limit: 10,
        actual: 12,
        message: "draws 12 exceeds maxDraws budget 10",
      },
      {
        budget: "maxBatchBreaks",
        metric: "batchBreaks",
        limit: 2,
        actual: 3,
        message: "batchBreaks 3 exceeds maxBatchBreaks budget 2",
      },
      {
        budget: "maxTargetBytes",
        metric: "targetBytes",
        limit: 1_000_000,
        actual: 1_843_200,
        message: "targetBytes 1843200 exceeds maxTargetBytes budget 1000000",
      },
      {
        budget: "maxOver16Fallbacks",
        metric: "over16FloatFallbacks",
        limit: 0,
        actual: 1,
        message: "over16FloatFallbacks 1 exceeds maxOver16Fallbacks budget 0",
      },
    ]);
  });

  test("explicitly rejects negative, NaN, Infinity, and non-integer budget thresholds", () => {
    const summary = summarizeRenderDiagnostic(makeSampleDiagnostic());
    for (const bad of [-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      expect(() => evaluateRenderBudgets(summary, { maxDraws: bad })).toThrow(/maxDraws/);
      expect(() => evaluateRenderBudgets(summary, { maxBatchBreaks: bad })).toThrow(
        /maxBatchBreaks/,
      );
      expect(() => evaluateRenderBudgets(summary, { maxTargetBytes: bad })).toThrow(
        /maxTargetBytes/,
      );
      expect(() => evaluateRenderBudgets(summary, { maxOver16Fallbacks: bad })).toThrow(
        /maxOver16Fallbacks/,
      );
    }
  });

  test("lighting checks use refreshed views and a measured shadow control at every step", () => {
    const base = makeSampleDiagnostic();
    const view = { camera: 3, world: "game", refreshed: true, instances: 1, draws: 1 } as const;
    const lighting = {
      width: 320,
      height: 180,
      projection: { kind: "orthographic", near: 1, far: 20, height: 5 },
      lights: [
        { domain: 0, entity: 2, kind: "point", priority: 0, decision: "budget" },
        { domain: 0, entity: 3, kind: "spot", priority: 0, decision: "occlusion" },
        { domain: 0, entity: 4, kind: "spot", priority: 0, decision: "layer" },
        { domain: 0, entity: 7, kind: "spot", priority: 0, decision: "admitted", shadow: "mapped" },
        {
          domain: 0,
          entity: 8,
          kind: "directional",
          priority: 0,
          decision: "admitted",
          shadow: "mapped",
        },
      ],
      shadows: [
        { domain: 0, entity: 7, size: 512, faces: 1, static: "reused", dynamic: "redrawn" },
      ],
      probes: [],
      cost: { uploadBytes: 128 },
      pixel: {
        x: 4,
        y: 2,
        status: "measured",
        encoding: "linear",
        color: [0, 0, 0],
        visibleFraction: 0.2,
      },
    } as const;
    const diagnostic: RenderFrameDiagnostic = {
      ...base,
      spatial: {
        instances: 1,
        geometryBytes: 8,
        textureBytes: 0,
        targetBytes: 128,
        views: [
          { ...view, lighting },
          { ...view, target: 4, refreshed: false },
        ],
      },
    };
    const summary = summarizeRenderDiagnostic(diagnostic);
    const budgets = {
      maxOmittedLights: 0,
      maxSuppressedLights: 0,
      maxStaticShadowRedraws: 0,
      maxLightUploadBytes: 128,
      maxLightVisibility: 0.01,
    };
    const selected = { world: "game" as const, camera: 3, x: 4, y: 2 };
    const conflict = { ...diagnostic, gpuMs: 0.8, pixelError: "Another pixel owns this replay" };
    expect(
      evaluateRenderBudgets(
        summarizeRenderDiagnostic(conflict),
        {
          maxGpuMs: 1,
          maxLightUploadBytes: 0,
          maxStaticShadowRedraws: 0,
          maxLightVisibility: 1,
        },
        conflict,
        selected,
      ).violations,
    ).toMatchObject([
      { metric: "lightUploadBytes", actual: 128 },
      { metric: "lightVisibility", actual: null },
    ]);
    expect(evaluateRenderBudgets(summary, budgets, diagnostic, selected).violations).toMatchObject([
      { budget: "maxOmittedLights", actual: 1 },
      { budget: "maxSuppressedLights", actual: 1 },
      { budget: "maxLightVisibility", actual: 0.2 },
    ]);
    for (const point of [undefined, { ...selected, x: 5 }, { ...selected, seat: 2 }]) {
      expect(
        evaluateRenderBudgets(summary, { maxLightVisibility: 1 }, diagnostic, point).violations,
      ).toMatchObject([{ actual: null }]);
    }
    const missing = evaluateRenderBudgets(summary, budgets, base);
    expect(missing.violations.map(({ actual }) => actual)).toEqual([null, null, null, null, null]);
    const redraws = (shadows: SpatialShadowDiagnostic[]) =>
      evaluateRenderBudgets(
        summary,
        { maxStaticShadowRedraws: 0 },
        {
          ...diagnostic,
          spatial: {
            ...diagnostic.spatial!,
            views: [{ ...view, lighting: { ...lighting, shadows } }],
          },
        },
      );
    expect(redraws([]).violations).toMatchObject([{ actual: null }]);
    const map = lighting.shadows[0];
    expect(redraws([{ ...map, static: "redrawn" }]).violations).toMatchObject([{ actual: 1 }]);
    expect(redraws([{ ...map, static: "uncached", staticCasters: 0 }]).ok).toBe(true);
    expect(redraws([map, { ...map, entity: 8, static: "uncached" }]).ok).toBe(true);
    expect(() => evaluateRenderBudgets(summary, { maxLightVisibility: 1.1 })).toThrow(
      /maxLightVisibility/,
    );
  });
});

describe("resolveScenePath", () => {
  test("rejects empty or ambiguous scene names and normalizes backslash paths", () => {
    expect(() => resolveScenePath(["scenes/main.scene"], "")).toThrow(/must not be empty/);
    expect(() => resolveScenePath(["scenes/main.scene"], "   ")).toThrow(/must not be empty/);
    expect(resolveScenePath(["scenes/main.scene"], "scenes\\main.scene")).toBe("scenes/main.scene");
    expect(() => resolveScenePath(["levels/intro.scene", "scenes/intro.scene"], "intro")).toThrow(
      /ambiguous scene "intro"/,
    );
  });
});

async function writeDiagnosticProbeMain(project: string) {
  await Bun.write(
    join(project, "src/main.ts"),
    `import { Assets, assetsPlugin } from "@takten/assets";
import { createApp, type AppOptions, type Plugin } from "@takten/core";
import { Platform, PlatformError } from "@takten/platform";
import {
  DEFAULT_LAYERS,
  FRAME_ORDER,
  Render,
  RenderBase,
  emptyStats,
  registerRenderComponents,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { transformPlugin } from "@takten/transform";
import { Effect, Layer } from "effect";

import { Player } from "./components";

class DiagnosticProbeRender extends RenderBase {
  override textureSize() {
    return undefined;
  }
  override screenshot() {
    return Effect.fail(new PlatformError({ detail: "headless probe" }));
  }
  capture(step: number, seed: number): void {
    if (!this.consumeDiagnosticRequest()) return;
    const stats = {
      ...emptyStats(),
      draws: step === 4 ? 9 : 7,
      vertices: 42 + step + seed,
      passes: 2,
      targetBytes: 2048,
    };
    this.setFrameDiagnostic({
      backend: "none",
      tier: "low",
      stats,
      passes: [
        {
          id: "world",
          targetName: "light0",
          targetFormat: "rgba8unorm",
          width: 32,
          height: 16,
          draws: stats.draws,
          vertices: stats.vertices,
          cpuMs: 0.25,
          gpuMs: undefined,
        },
      ],
      batchBreaks: [
        { passId: "world", drawIndex: 0, reason: "initial", detail: "pass world" },
        {
          passId: "world",
          drawIndex: 1,
          reason: "material_over_16_floats",
          detail: "entity 1 (Material:glow, 20 floats) -> MeshNode",
        },
      ],
    });
  }
}

const probeRenderPlugin: Plugin = {
  name: "render",
  build(b) {
    b.component(Player);
    registerRenderComponents(b);
    b.provide(Render, {
      backend: "headless-probe",
      capabilities: { deterministic: true, rollback: true, presentationOnly: true },
      layer: Layer.sync(
        Render,
        () => new DiagnosticProbeRender(DEFAULT_LAYERS, { width: 320, height: 180, pixelRatio: 1 }),
      ),
    });
    b.startup((app) => {
      app.tryGet(Assets)?.setLoader("texture", {
        load: () => Effect.succeed(undefined),
        unload() {},
      });
    });
    b.presentationFrame(
      "render.draw",
      (app) => {
        const render = app.get(Render) as DiagnosticProbeRender;
        return () => {
          render.capture(app.stepIndex, app.options.seed ?? 0);
        };
      },
      FRAME_ORDER.draw,
    );
  },
};

export const inputs = [];

export const configure = (options: AppOptions) =>
  Effect.gen(function* () {
    yield* Platform;
    return createApp({ maxEntities: 256, ...options })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(probeRenderPlugin);
  });
`,
  );
}

describe("takten audit render (CLI)", () => {
  test("a headless service cannot submit an unrelated WebGL capture as measured lighting or GPU time", async () => {
    const project = await newProject("stale-frame");
    await writeDiagnosticProbeMain(project);
    const path = join(project, "src/main.ts");
    const stale = {
      backend: "webgl2",
      gpuMs: 0.01,
      step: 2,
      frame: 1,
      deviceGeneration: 1,
      spatial: {
        geometryBytes: 0,
        textureBytes: 0,
        targetBytes: 0,
        instances: 0,
        views: [
          {
            world: "game",
            camera: 4,
            refreshed: true,
            draws: 1,
            instances: 0,
            lighting: {
              width: 500,
              height: 300,
              projection: { kind: "orthographic", near: 0.1, far: 30, height: 8 },
              lights: [],
              shadows: [],
              probes: [],
              cost: {},
              pixel: {
                x: 320,
                y: 160,
                status: "measured",
                color: [0, 0, 0],
                encoding: "linear",
                visibleFraction: 0,
              },
            },
          },
        ],
      },
    };
    await Bun.write(
      path,
      (await Bun.file(path).text()).replace(
        'backend: "none",',
        "..." + JSON.stringify(stale) + ",",
      ),
    );
    const pixel = { world: "game", camera: 4, x: 320, y: 160 };
    const result = await engine(
      "audit",
      "render",
      "--project",
      project,
      "--steps",
      "8",
      "--lighting-pixel",
      JSON.stringify(pixel),
      "--max-gpu-ms",
      "2",
      "--max-draws",
      "10",
      "--max-light-visibility",
      "0.01",
      "--json",
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.evidence).toMatchObject({
      lighting: "unavailable",
      gpuMs: "unavailable",
      draws: "estimated",
    });
    expect(report.violations).toMatchObject([
      { metric: "gpuMs", actual: null },
      { metric: "lightVisibility", actual: null },
    ]);
    const { client, json } = await connectAgent(project);
    try {
      const mcp = await json("audit_render", {
        steps: 8,
        lightingPixel: pixel,
        maxGpuMs: 2,
        maxDraws: 10,
        maxLightVisibility: 0.01,
      });
      expect(mcp.violations).toEqual(report.violations);
    } finally {
      await client.close();
    }
  });
  test("headless lighting budgets fail closed and pixel coordinates use the strict CLI and MCP schema", async () => {
    const project = await newProject("lighting-budget");
    const args = ["audit", "render", "--project", project, "--json"];
    const result = await engine(
      ...args,
      "--max-static-shadow-redraws",
      "0",
      "--max-light-visibility",
      "0.01",
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.evidence, result.stdout).toMatchObject({ lighting: "unavailable" });
    expect(report.violations).toMatchObject([
      { budget: "maxStaticShadowRedraws", actual: null },
      { budget: "maxLightVisibility", actual: null },
    ]);
    const pixel = { camera: 12, world: "game", x: -1, y: 0 };
    const invalid = await engine(...args, "--lighting-pixel", JSON.stringify(pixel));
    expect(invalid.code).not.toBe(0);
    expect(invalid.stderr + invalid.stdout).toContain("x");
    const { client, call, json } = await connectAgent(project);
    try {
      expect((await call("audit_render", { lightingPixel: pixel })).failed).toBe(true);
      const audit = await json("audit_render", {
        maxStaticShadowRedraws: 0,
        maxLightVisibility: 0.01,
      });
      expect(audit.violations).toEqual(report.violations);
    } finally {
      await client.close();
    }
  });

  test("CLI and MCP reject a GPU time budget at every unmeasured step", async () => {
    const project = await newProject("gpu-time");
    const result = await engine(
      "audit",
      "render",
      "--project",
      project,
      "--frames",
      "2",
      "--max-gpu-ms",
      "16",
      "--max-draws",
      "1",
      "--json",
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(report.ok).toBe(false);
    expect(report.frames).toHaveLength(2);
    for (const frame of report.frames) {
      expect(frame.hash).toMatch(/^[0-9a-f]{8}$/);
      expect(frame.evidence.gpuMs).toBe("unavailable");
      expect(frame.evidence.draws).toBe("unavailable");
      expect(frame.violations).toMatchObject([
        { metric: "gpuMs", actual: null, limit: 16 },
        { metric: "draws", actual: null, limit: 1 },
      ]);
    }
    const { client, json } = await connectAgent(project);
    try {
      const mcp = await json("audit_render", { frames: 2, maxGpuMs: 16, maxDraws: 1 });
      expect(mcp.frames).toEqual(report.frames);
      expect(mcp.revision).toBe(report.revision);
    } finally {
      await client.close();
    }
  });

  test("captures each step in a range and fails if any sample exceeds a budget", async () => {
    const project = await newProject("audit-render-range");
    await writeDiagnosticProbeMain(project);
    const result = await engine(
      "audit",
      "render",
      "--project",
      project,
      "--steps",
      "3",
      "--frames",
      "3",
      "--max-draws",
      "7",
      "--json",
    );
    expect(result.code).toBe(1);
    const report = JSON.parse(result.stdout);
    expect(
      report.frames.map((frame: { steps: number; ok: boolean }) => [frame.steps, frame.ok]),
    ).toEqual([
      [3, true],
      [4, false],
      [5, true],
    ]);
    expect(report.frames[1].violations[0]).toMatchObject({ actual: 9, limit: 7 });
  });
  test("audits default and named scenes in headless mode with --json and readable text output", async () => {
    const project = await newProject("audit-render-cli");
    const altScene = "scenes/alt.scene";
    await Bun.write(join(project, altScene), JSON.stringify({ entities: {} }));

    const defaultRes = await engine("audit", "render", "--project", project, "--json");
    expect(defaultRes.code, defaultRes.stderr || defaultRes.stdout).toBe(0);
    expect(defaultRes.stderr).toBe("");
    const defaultBody = JSON.parse(defaultRes.stdout);
    expect(defaultBody).toMatchObject({
      scene: SCENE,
      steps: 1,
      seed: 0,
      ok: true,
      budgets: {},
      violations: [],
      diagnostic: {
        backend: "none",
        tier: "low",
        passes: [],
        batchBreaks: [],
      },
      summary: {
        backend: "none",
        tier: "low",
        draws: 0,
        vertices: 0,
        passes: 0,
        topBatchBreaks: [],
        over16FloatFallbacks: [],
        totalTargetBytes: 0,
        aliasedTargetBytes: 0,
      },
    });
    expect("totalGpuMs" in defaultBody.summary).toBe(false);

    // Supports scene name ("alt"), custom --steps/--seed, and readable human text output.
    const textRes = await engine(
      "audit",
      "render",
      "alt",
      "--project",
      project,
      "--steps",
      "3",
      "--seed",
      "42",
    );
    expect(textRes.code).toBe(0);
    expect(textRes.stdout).toContain(
      `render audit PASS: scene=${altScene} steps=3 seed=42 backend=none`,
    );
    expect(textRes.stdout).toContain("gpu=n/a");
  });

  test("enforces --max-* budgets with non-zero exit code on violations and exits 0 when within limits", async () => {
    const project = await newProject("audit-render-budgets");
    await writeDiagnosticProbeMain(project);

    const passing = await engine(
      "audit",
      "render",
      SCENE,
      "--project",
      project,
      "--steps",
      "2",
      "--seed",
      "5",
      "--max-draws",
      "7",
      "--max-batch-breaks",
      "2",
      "--max-target-bytes",
      "2048",
      "--max-over16-fallbacks",
      "1",
      "--json",
    );
    expect(passing.code).toBe(0);
    const passingBody = JSON.parse(passing.stdout);
    expect(passingBody).toMatchObject({
      scene: SCENE,
      steps: 2,
      seed: 5,
      ok: true,
      violations: [],
      budgets: {
        maxDraws: 7,
        maxBatchBreaks: 2,
        maxTargetBytes: 2048,
        maxOver16Fallbacks: 1,
      },
      summary: {
        backend: "none",
        draws: 7,
        vertices: 49,
        totalTargetBytes: 2048,
        over16FloatFallbacks: ["entity 1 (Material:glow, 20 floats) -> MeshNode"],
      },
    });

    const failing = await engine(
      "audit",
      "render",
      SCENE,
      "--project",
      project,
      "--max-draws",
      "5",
      "--max-batch-breaks",
      "1",
      "--max-target-bytes",
      "1024",
      "--max-over16-fallbacks",
      "0",
      "--json",
    );
    expect(failing.code).toBe(1);
    const failingBody = JSON.parse(failing.stdout);
    expect(failingBody.ok).toBe(false);
    expect(failingBody.violations).toHaveLength(4);
    expect(failingBody.violations.map((v: { budget: string }) => v.budget)).toEqual([
      "maxDraws",
      "maxBatchBreaks",
      "maxTargetBytes",
      "maxOver16Fallbacks",
    ]);

    const failingText = await engine("audit", "render", "--project", project, "--max-draws", "5");
    expect(failingText.code).toBe(1);
    expect(failingText.stdout).toContain("render audit FAIL:");
    expect(failingText.stdout).toContain("violation [maxDraws]: draws 7 exceeds maxDraws budget 5");
  });

  test("rejects unknown scenes and invalid CLI flags with explicit contextual errors", async () => {
    const project = await newProject("audit-render-errors");

    const missingScene = await engine(
      "audit",
      "render",
      "scenes/missing.scene",
      "--project",
      project,
      "--json",
    );
    expect(missingScene.code).toBe(1);
    const missingBody = JSON.parse(missingScene.stdout);
    expect(missingBody.ok).toBe(false);
    expect(missingBody.problems[0]?.message).toContain("scenes/missing.scene");
    expect(missingBody.problems[0]?.message).toContain(SCENE);

    const badSteps = await engine(
      "audit",
      "render",
      "--project",
      project,
      "--steps",
      "-1",
      "--json",
    );
    expect(badSteps.code).toBe(2);
    expect(badSteps.stderr).toBe("");
    const badStepsBody = JSON.parse(badSteps.stdout);
    expect(badStepsBody.ok).toBe(false);
    expect(badStepsBody.problems[0]?.code).toBe("usage");

    const badBudget = await engine(
      "audit",
      "render",
      "--project",
      project,
      "--max-draws",
      "-3",
      "--json",
    );
    expect(badBudget.code).toBe(2);
    expect(badBudget.stderr).toBe("");
    const badBudgetBody = JSON.parse(badBudget.stdout);
    expect(badBudgetBody.ok).toBe(false);
    expect(badBudgetBody.problems[0]?.code).toBe("usage");

    for (const blank of ["", "   "]) {
      const blankProject = await engine("audit", "render", "--project", blank, "--json");
      expect(blankProject.code).toBe(2);
      expect(blankProject.stderr).toBe("");
      const blankBody = JSON.parse(blankProject.stdout);
      expect(blankBody.ok).toBe(false);
      expect(blankBody.problems[0]?.code).toBe("usage");
    }
  });

  test("supports projects with asset and code subpackages calling platform.loadSubpackage", async () => {
    const project = await newProject("audit-render-subpackages");
    await Bun.write(join(project, "assets/pack/note.txt"), "packed-asset-ok");
    await Bun.write(join(project, "src/extra.ts"), `export const tag = "extra-code-ok";\n`);
    await configure(project, {
      subpackages: { pack: ["pack/**"] },
      plugins: [
        { use: "@takten/build/subpackages", config: { entries: { extra: "src/extra.ts" } } },
      ],
    });
    const main = join(project, "src/main.ts");
    const originalMain = await Bun.file(main).text();
    await Bun.write(
      main,
      originalMain.replace(
        "const platform = yield* Platform;",
        `const platform = yield* Platform;
    yield* platform.loadSubpackage("pack");
    const note = yield* platform.fetchText("pack/note.txt");
    if (note !== "packed-asset-ok") throw new Error("unexpected pack asset: " + note);
    yield* platform.loadSubpackage("extra");`,
      ),
    );

    const res = await engine("audit", "render", "--project", project, "--json");
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const body = JSON.parse(res.stdout);
    expect(body).toMatchObject({
      scene: SCENE,
      steps: 1,
      seed: 0,
      ok: true,
      violations: [],
      diagnostic: { backend: "none" },
    });
  });

  test("audits projects using external engine box2dPhysics2d() WASM and succeeds", async () => {
    const project = await newProject("audit-render-box2d");
    const main = join(project, "src/main.ts");
    const originalMain = await Bun.file(main).text();
    await Bun.write(
      main,
      `import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
${originalMain.replace(
  ".use(playerPlugin)",
  ".use(physics2dPlugin({ backend: box2dPhysics2d() }))\n      .use(playerPlugin)",
)}`,
    );

    const res = await engine("audit", "render", "--project", project, "--steps", "2", "--json");
    expect(res.code).toBe(0);
    expect(res.stderr).toBe("");
    const body = JSON.parse(res.stdout);
    expect(body).toMatchObject({
      scene: SCENE,
      steps: 2,
      seed: 0,
      ok: true,
      violations: [],
      diagnostic: { backend: "none", tier: "low" },
      summary: { backend: "none", tier: "low" },
    });
  });

  test("rejects non-engine user paths outside assets folder even when external engine WASM is active", async () => {
    const outsideWasm = join(temp, "outside-user.wasm");
    await Bun.write(outsideWasm, new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]));

    for (const [name, loadCall] of [
      ["traversal-wasm", `yield* platform.loadWasm("../outside-user.wasm");`],
      ["absolute-wasm", `yield* platform.loadWasm(${JSON.stringify(outsideWasm)});`],
      ["traversal-asset", `yield* platform.fetchBytes("../outside-user.txt");`],
    ] as const) {
      const project = await newProject(`audit-render-escape-${name}`);
      const main = join(project, "src/main.ts");
      const originalMain = await Bun.file(main).text();
      await Bun.write(
        main,
        `import { physics2dPlugin } from "@takten/physics2d";
import { box2dPhysics2d } from "@takten/physics2d-box2d";
${originalMain
  .replace(
    "const platform = yield* Platform;",
    `const platform = yield* Platform;\n    ${loadCall}`,
  )
  .replace(
    ".use(playerPlugin)",
    ".use(physics2dPlugin({ backend: box2dPhysics2d() }))\n      .use(playerPlugin)",
  )}`,
      );

      const res = await engine("audit", "render", "--project", project, "--json");
      expect(res.code).toBe(1);
      const body = JSON.parse(res.stdout);
      expect(body.ok).toBe(false);
      expect(body.problems[0]?.message).toContain("is not in the project's assets folder");
    }
  });
});

describe("MCP tool audit_render", () => {
  test("supports valid render audit, budget violation reporting, and strict input/scene rejection", async () => {
    const project = await newProject("audit-render-mcp");
    await writeDiagnosticProbeMain(project);
    const { client, errors, call, json } = await connectAgent(project);
    try {
      const { tools } = await client.listTools();
      const tool = tools.find((t) => t.name === "audit_render");
      expect(tool).toBeDefined();

      const valid = await json("audit_render", {
        steps: 2,
        seed: 9,
        maxDraws: 7,
        maxBatchBreaks: 2,
        maxTargetBytes: 2048,
        maxOver16Fallbacks: 1,
      });
      expect(valid).toMatchObject({
        scene: SCENE,
        steps: 2,
        seed: 9,
        ok: true,
        violations: [],
        budgets: {
          maxDraws: 7,
          maxBatchBreaks: 2,
          maxTargetBytes: 2048,
          maxOver16Fallbacks: 1,
        },
        diagnostic: {
          backend: "none",
          tier: "low",
        },
        summary: {
          backend: "none",
          draws: 7,
          vertices: 53,
          totalTargetBytes: 2048,
        },
      });

      const violated = await json("audit_render", { maxDraws: 5 });
      expect(violated.ok).toBe(false);
      expect(violated.violations).toEqual([
        expect.objectContaining({
          budget: "maxDraws",
          metric: "draws",
          limit: 5,
          actual: 7,
        }),
      ]);

      expect((await call("audit_render", { steps: -1 })).failed).toBe(true);
      expect((await call("audit_render", { steps: 1.5 })).failed).toBe(true);
      expect((await call("audit_render", { maxDraws: -1 })).failed).toBe(true);
      expect((await call("audit_render", { extra: true })).failed).toBe(true);

      const missingScene = await call("audit_render", { scene: "scenes/nope.scene" });
      expect(missingScene.failed).toBe(true);
      expect(missingScene.text).toContain("scenes/nope.scene");

      expect(errors).toEqual([]);
    } finally {
      await client.close();
    }
  });
});
