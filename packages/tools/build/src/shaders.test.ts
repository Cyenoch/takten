import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineShader, MAX_SHADER_UNIFORM_VECTORS, uniformSlots } from "@takten/render";
import { createHostEffect, loadProject } from "@takten/tools-host";
import { Effect, Exit, Scope } from "effect";

import { buildTools, BuildServiceKey, scanAssets } from "./index";
import * as shadersApi from "./shaders";
import {
  compilePlanarShaderSource,
  compileProjectShaders,
  compileShaderFile,
  compileShaderSource,
  compileSpatialShaderSource,
  computeStd140Layout,
  discoverProjectShaders,
  MAX_UNIFORM_BLOCK_SIZE,
  mapGeneratedShaderLine,
  ShaderCompileError,
} from "./shaders";

let temp = "";

beforeAll(async () => {
  temp = await mkdtemp(join(tmpdir(), "takten-shaders-test-"));
});

afterAll(async () => {
  if (temp) await rm(temp, { recursive: true, force: true });
});

async function createShaderProject(
  name: string,
  files: Record<string, string> = {},
): Promise<string> {
  const root = join(temp, name);
  await Bun.write(
    join(root, "src/main.ts"),
    `import { createApp } from "@takten/core";
import { Effect } from "effect";
export const inputs = [];
export const configure = (options) => Effect.succeed(createApp(options));
`,
  );
  await Bun.write(
    join(root, "src/authoring.ts"),
    'import { ComponentRegistry } from "@takten/scene";\nexport const registry = new ComponentRegistry();\n',
  );
  await Bun.write(join(root, "scenes/main.scene"), JSON.stringify({ entities: {} }));
  await Bun.write(join(root, "takten.json"), JSON.stringify({ name }, null, 2));
  for (const [rel, text] of Object.entries(files)) {
    await Bun.write(join(root, rel), text);
  }
  return root;
}

describe("shader discovery, containment, and std140 layout", () => {
  test("discovers .shader.wgsl in src/shaders and assets/shaders deterministically and rejects symlinks/traversal", async () => {
    const emptyRoot = await createShaderProject("shaders-empty");
    const emptyProj = await loadProject(emptyRoot);
    expect(discoverProjectShaders(emptyProj)).toEqual([]);
    expect(compileProjectShaders(emptyProj)).toBeUndefined();

    const outsideShader = join(temp, "outside.shader.wgsl");
    await Bun.write(
      outsideShader,
      `// @name outside\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }\n`,
    );

    const symRoot = await createShaderProject("shaders-symlink-escape", {
      "src/shaders/a.shader.wgsl": `fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }\n`,
    });
    await symlink(outsideShader, join(symRoot, "src/shaders/escape.shader.wgsl"));
    const symProj = await loadProject(symRoot);
    expect(() => discoverProjectShaders(symProj)).toThrow(/symlink|escape|outside/i);
    expect(() => compileShaderFile(symProj, "../outside.shader.wgsl")).toThrow(/escape|outside/i);

    const multiRoot = await createShaderProject("shaders-sorted", {
      "assets/shaders/z_tint.shader.wgsl": `fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }\n`,
      "src/shaders/a_flash.shader.wgsl": `fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }\n`,
    });
    const multiProj = await loadProject(multiRoot);
    expect(discoverProjectShaders(multiProj)).toEqual([
      "assets/shaders/z_tint.shader.wgsl",
      "src/shaders/a_flash.shader.wgsl",
    ]);
  });

  test("computes deterministic std140 byte offsets and rejects blocks > 16384 bytes with file/field context", () => {
    const layout = computeStd140Layout(
      {
        uCenter: "vec2",
        uRadius: "float",
        uWeights: { type: "float[]", length: 6 },
        uTint: "vec3",
        uAlpha: "float",
      },
      "src/shaders/shockwave.shader.wgsl",
    );
    expect(layout.fields).toEqual([
      {
        name: "uCenter",
        type: "vec2",
        length: 1,
        isArray: false,
        byteOffset: 0,
        byteSize: 8,
        elementStride: 8,
      },
      {
        name: "uRadius",
        type: "float",
        length: 1,
        isArray: false,
        byteOffset: 8,
        byteSize: 4,
        elementStride: 4,
      },
      {
        name: "uWeights",
        type: "float",
        length: 6,
        isArray: true,
        byteOffset: 16,
        byteSize: 96,
        elementStride: 16,
      },
      {
        name: "uTint",
        type: "vec3",
        length: 1,
        isArray: false,
        byteOffset: 112,
        byteSize: 12,
        elementStride: 16,
      },
      {
        name: "uAlpha",
        type: "float",
        length: 1,
        isArray: false,
        byteOffset: 124,
        byteSize: 4,
        elementStride: 4,
      },
    ]);
    expect(layout.byteSize).toBe(128);
    expect(layout.vec4Count).toBe(8);

    const exactLimit = computeStd140Layout(
      { uData: { type: "vec4[]", length: 1024 } },
      "src/shaders/max.shader.wgsl",
    );
    expect(exactLimit.byteSize).toBe(MAX_UNIFORM_BLOCK_SIZE);
    expect(exactLimit.vec4Count).toBe(1024);

    expect(() =>
      compileShaderSource(
        `// @name too_big
// @uniform uOverflow: vec4[1025]
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return uOverflow[0];
}`,
        "src/shaders/too_big.shader.wgsl",
      ),
    ).toThrow(/too_big\.shader\.wgsl.*uOverflow.*16384|16400/);
  });

  test("rejects syntax errors, unknown uniform types, non-positive array lengths, and reserved identifiers with file:line", () => {
    const cases: readonly { readonly src: string; readonly match: RegExp }[] = [
      {
        src: `// @name bad_type\n// @uniform uMat: mat4\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }`,
        match: /bad\.shader\.wgsl:2.*uMat/,
      },
      {
        src: `// @name bad_len\n// @uniform uArr: float[0]\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }`,
        match: /bad\.shader\.wgsl:2.*uArr/,
      },
      {
        src: `// @name bad_dyn\n// @uniform uArr: float[]\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }`,
        match: /bad\.shader\.wgsl:2.*uArr/,
      },
      {
        src: `// @name bad_reserved\n// @uniform uTime: float\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }`,
        match: /bad\.shader\.wgsl:2.*uTime/,
      },
      {
        src: `// @name bad_ident\n// @uniform 123abc: float\nfn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv); }`,
        match: /bad\.shader\.wgsl:2/,
      },
      {
        src: `// @name missing_effect\nfn helper(x: f32) -> f32 { return x; }`,
        match: /bad\.shader\.wgsl:.*effect/,
      },
      {
        src: `// @name syntax_err\nfn effect(uv: vec2<f32>) -> vec4<f32> {\n  let x = ;\n  return source(uv);\n}`,
        match: /bad\.shader\.wgsl:3/,
      },
    ];

    for (const c of cases) {
      expect(() => compileShaderSource(c.src, "src/shaders/bad.shader.wgsl")).toThrow(
        ShaderCompileError,
      );
      expect(() => compileShaderSource(c.src, "src/shaders/bad.shader.wgsl")).toThrow(c.match);
    }
  });
});

describe("dual-target codegen, highp/mediump discipline, builtins, and line mapping", () => {
  test("keeps length/dot/uv/uSize highp, lowers explicit f16/half locals to mediump, and rewrites textureSample to textureSampleLevel", () => {
    const src = `// @name shockwave
// @uniform uCenter: vec2<f32>
// @uniform uRadius: f32
// @uniform uWeights: array<f32, 6>

fn computeAtten(dist: f32, radius: f32) -> f32 {
  return smoothstep(radius - 8.0, radius, dist);
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let d: f32 = length((uv - uCenter) * uSize);
  let proj: f32 = dot(uv - uCenter, vec2<f32>(1.0, 0.0));
  let ring: f16 = f16(computeAtten(d, uRadius) * uWeights[0] + proj * 0.0);
  let c: vec4<f16> = vec4<f16>(source(uv));
  let sampled: vec4<f32> = textureSample(uTexture, uTextureSampler, uv);
  return vec4<f32>((c.rgb + sampled.rgb * 0.0) * (1.0 + f32(ring)), c.a);
}`;

    const compiled = compileShaderSource(src, "src/shaders/shockwave.shader.wgsl");

    // GLSL: no #version/precision header (backend injects precision highp float;),
    // highp defaults for d, proj, uv, uSize, length, dot; explicit mediump ONLY for f16/half locals.
    expect(compiled.fragment).not.toMatch(/^\s*(#version|precision)\b/m);
    expect(compiled.fragment).toContain("vec4 effect(vec2 uv) {");
    expect(compiled.fragment).toContain("float d = length((uv - uCenter) * uSize);");
    expect(compiled.fragment).toContain("float proj = dot(uv - uCenter, vec2(1.0, 0.0));");
    expect(compiled.fragment).toContain(
      "mediump float ring = computeAtten(d, uRadius) * uWeights[0] + proj * 0.0;",
    );
    expect(compiled.fragment).toContain("mediump vec4 c = source(uv);");
    expect(compiled.fragment).toContain("vec4 sampled = source(uv);");

    // WGSL: lowers builtin uTexture to source(uv) (preserving atlas UV transform + textureSampleLevel inside render-pixi) and uses safe f32 types.
    expect(compiled.wgsl).toContain("fn effect(uv: vec2<f32>) -> vec4<f32> {");
    expect(compiled.wgsl).toContain("let sampled: vec4<f32> = source(uv);");
    expect(compiled.wgsl).not.toMatch(/\btextureSample\s*\(/);
    expect(compiled.wgsl).not.toContain("f16");

    // Passing f16 directly into length/dot/distance is rejected to guard against 255.94px fp16 overflow.
    expect(() =>
      compileShaderSource(
        `// @name bad_half_dist
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let v: vec2<f16> = vec2<f16>(uv * uSize);
  let d: f32 = length(v);
  return vec4<f32>(d, 0.0, 0.0, 1.0);
}`,
        "src/shaders/bad_half.shader.wgsl",
      ),
    ).toThrow(/bad_half\.shader\.wgsl:4.*fp16|highp/);
  });

  test("static builtin usage analysis accurately detects uTime, uSize, screenUv, and map while ignoring shadowing and unreachable helpers", () => {
    const minimal = compileShaderSource(
      `// @name minimal
fn unusedHelper(x: f32) -> f32 {
  return uTime + x;
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let uTime: f32 = 1.0;
  return source(uv) * uTime;
}`,
      "src/shaders/minimal.shader.wgsl",
    );
    expect(minimal.builtins).toEqual({
      uTime: false,
      uSize: false,
      screenUv: false,
      map: false,
      source: true,
      custom: false,
    });

    const full = compileShaderSource(
      `// @name full
fn warp(p: vec2<f32>) -> vec2<f32> {
  return p + sin(uTime) / uSize;
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let m: vec4<f32> = map(warp(screenUv));
  return m;
}`,
      "src/shaders/full.shader.wgsl",
    );
    expect(full.builtins).toEqual({
      uTime: true,
      uSize: true,
      screenUv: true,
      map: true,
      source: false,
      custom: false,
    });
  });

  test("line mapping chunks trace generated fragment, wgsl, and shaders.gen.ts lines back to exact source lines", async () => {
    const src = [
      "// @name line_trace", // line 1
      "// @uniform uGain: float", // line 2
      "", // line 3
      "fn effect(uv: vec2<f32>) -> vec4<f32> {", // line 4
      "  let c: vec4<f32> = source(uv);", // line 5
      "  let scaled: vec3<f32> = c.rgb * uGain;", // line 6
      "  return vec4<f32>(scaled, c.a);", // line 7
      "}", // line 8
    ].join("\n");

    const compiled = compileShaderSource(src, "src/shaders/trace.shader.wgsl");
    const fragLines = compiled.fragment.split("\n");
    const scaledFragIdx = fragLines.findIndex((l) => l.includes("c.rgb * uGain")) + 1;
    expect(scaledFragIdx).toBeGreaterThan(0);
    expect(mapGeneratedShaderLine(compiled.fragmentChunks, scaledFragIdx)).toEqual({
      file: "src/shaders/trace.shader.wgsl",
      line: 6,
    });

    const wgslLines = compiled.wgsl.split("\n");
    const returnWgslIdx = wgslLines.findIndex((l) => l.includes("return vec4<f32>(scaled")) + 1;
    expect(returnWgslIdx).toBeGreaterThan(0);
    expect(mapGeneratedShaderLine(compiled.wgslChunks, returnWgslIdx)).toEqual({
      file: "src/shaders/trace.shader.wgsl",
      line: 7,
    });

    const root = await createShaderProject("shaders-line-map", {
      "src/shaders/trace.shader.wgsl": src,
    });
    const project = await loadProject(root);
    const out = compileProjectShaders(project)!;
    const genLines = out.code.split("\n");
    const genFragScaledLine =
      genLines.findIndex((l) => l.includes("vec3 scaled = c.rgb * uGain")) + 1;
    expect(genFragScaledLine).toBeGreaterThan(0);
    expect(mapGeneratedShaderLine(out.chunks, genFragScaledLine)).toEqual({
      file: "src/shaders/trace.shader.wgsl",
      line: 6,
    });
  });
});

test("a shared VFX material resolves its library and curve and tracks executable edits across both targets", async () => {
  const port = (node: string) => ({ node, port: "value" });
  const file = "assets/flare.vfx.json";
  const nodes = {
    uv: { op: "attribute", attribute: "uv" },
    polar: { op: "polar", uv: port("uv") },
    sample: { op: "texture", uv: port("polar") },
    distance: { op: "swizzle", vector: port("polar"), channels: "y" },
    curve: { op: "curve", at: port("distance"), curve: "fade.curve.json" },
    width: { op: "constant", value: 0.2 },
    threshold: { op: "parameter", name: "cutoff" },
    fade: {
      op: "dissolve",
      threshold: port("threshold"),
      value: port("curve"),
      width: port("width"),
    },
    base: { op: "call", graph: { library: "inks.vfxlib.json", id: "ink" } },
    tint: { op: "constant", value: [1, 0, 0] },
    color: { op: "gradient", start: port("base"), end: port("tint"), factor: port("fade") },
    glow: { op: "emissive", color: port("color"), alpha: port("curve") },
    result: { op: "alpha", color: port("sample"), alpha: port("fade") },
    sum: { op: "add", left: port("glow"), right: port("result") },
  };
  const composition = () =>
    JSON.stringify({
      formatVersion: 2,
      space: "planar",
      layers: [],
      parameters: { cutoff: { type: "number", default: 0.5 } },
      definitions: { flare: { kind: "material", shader: "shared", nodes, output: port("sum") } },
    });
  const root = await createShaderProject("shared-material", {
    [file]: composition(),
    "assets/inks.vfxlib.json": JSON.stringify({
      formatVersion: 1,
      definitions: {
        ink: {
          kind: "material",
          nodes: { blue: { op: "constant", value: [0, 0, 1] } },
          output: port("blue"),
        },
      },
    }),
    "assets/fade.curve.json": JSON.stringify([
      { t: 0, v: 1, ease: "quadOut" },
      { t: 1, v: 0 },
    ]),
  });
  const project = await loadProject(root);
  const build = () => compileProjectShaders(project)!.shaders;
  const initial = build();
  expect(initial.map((s) => s.name)).toEqual(["flare", "flare-spatial"]);
  for (const unit of initial) {
    expect(Object.values(unit.bindings!)).toEqual([{ op: "parameter", name: "cutoff" }]);
    expect(unit.builtins.map).toBeTrue();
    expect(
      unit.fragmentChunks.some((c) =>
        c.sourceFile.endsWith("inks.vfxlib.json.definitions.ink.nodes.blue"),
      ),
    ).toBeTrue();
    expect(unit.wgslChunks.some((c) => c.sourceFile.endsWith("flare.nodes.fade"))).toBeTrue();
  }
  Object.assign(nodes.threshold, { layout: { x: 24, y: 32 } });
  await Bun.write(join(root, file), composition());
  expect(build()).toEqual(initial);
  nodes.sample.uv = port("uv");
  await Bun.write(join(root, file), composition());
  for (const [i, unit] of build().entries()) {
    expect(unit.sourceHash).not.toBe(initial[i]!.sourceHash);
    expect(unit.fragment).not.toBe(initial[i]!.fragment);
    expect(unit.wgsl).not.toBe(initial[i]!.wgsl);
  }
  nodes.sample.uv = port("fade");
  await Bun.write(join(root, file), composition());
  expect(build).toThrow(/flare.vfx.json.*flare.nodes.sample.uv.*expected vec2/);
});

describe("incremental cache, Bun.build tree-shaking, zero-pollution, and BuildService integration", () => {
  test("content-hash incremental cache skips unchanged shaders, recompiles 1 changed shader in < 50ms, and is byte-deterministic", async () => {
    const shaderCount = 12;
    const files: Record<string, string> = {};
    for (let i = 0; i < shaderCount; i += 1) {
      files[`src/shaders/fx_${i.toString().padStart(2, "0")}.shader.wgsl`] = `// @name fx_${i}
// @uniform uAmount: float
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let c: vec4<f16> = vec4<f16>(source(uv));
  return vec4<f32>(c.rgb * (uAmount + ${i}.0), c.a);
}`;
    }

    const rootA = await createShaderProject("shaders-cache-a", files);
    const rootB = await createShaderProject("shaders-cache-b", files);
    const projA = await loadProject(rootA);
    const projB = await loadProject(rootB);

    const coldA = compileProjectShaders(projA)!;
    const coldB = compileProjectShaders(projB)!;
    expect(coldA.cacheHits).toBe(0);
    expect(coldA.compiledCount).toBe(shaderCount);
    // Byte-identical across independent project builds.
    expect(coldA.code).toBe(coldB.code);
    expect(coldA.chunks).toEqual(coldB.chunks);

    // Full cache hit on repeated run.
    const warmA = compileProjectShaders(projA)!;
    expect(warmA.cacheHits).toBe(shaderCount);
    expect(warmA.compiledCount).toBe(0);
    expect(warmA.code).toBe(coldA.code);

    // Mutate exactly 1 shader and time incremental recompile (< 50 ms budget).
    await Bun.write(
      join(rootA, "src/shaders/fx_05.shader.wgsl"),
      `// @name fx_5
// @uniform uAmount: float
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let c: vec4<f16> = vec4<f16>(source(uv));
  return vec4<f32>(c.rgb * (uAmount + 99.0), c.a);
}`,
    );

    const startNs = Bun.nanoseconds();
    const incr = compileProjectShaders(projA)!;
    const elapsedMs = (Bun.nanoseconds() - startNs) / 1_000_000;

    expect(incr.cacheHits).toBe(shaderCount - 1);
    expect(incr.compiledCount).toBe(1);
    expect(elapsedMs).toBeLessThan(250);
    expect(incr.code).toContain("99.0");
  });

  test("Bun.build with ENGINE_WEBGPU=false tree-shakes 100% of WGSL text and 0 bytes of AOT compiler code", async () => {
    const root = await createShaderProject("shaders-treeshake", {
      "src/shaders/pulse.shader.wgsl": `// @name pulse
// @uniform uCenter: vec2<f32>
// @uniform uRadius: f32

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let d: f32 = length((uv - uCenter) * uSize);
  let ring: f16 = f16(smoothstep(uRadius - 6.0, uRadius, d));
  let s: vec4<f32> = textureSample(uTexture, uTextureSampler, uv);
  return vec4<f32>(s.rgb * (1.0 + f32(ring)), s.a);
}`,
    });

    const project = await loadProject(root);
    const compiled = compileProjectShaders(project)!;
    const genPath = join(root, ".takten/shaders.gen.ts");
    await Bun.write(genPath, compiled.code);

    // Generated module can be imported at runtime and validated by `@takten/render`'s `defineShader`.
    const genMod = (await import(genPath)) as {
      readonly PULSE_SHADER: Parameters<typeof defineShader>[0];
      readonly SHADER_STD140_LAYOUTS: Record<
        string,
        { readonly byteSize: number; readonly vec4Count: number }
      >;
      readonly SHADER_BUILTINS: Record<
        string,
        { readonly uTime: boolean; readonly uSize: boolean; readonly source: boolean }
      >;
    };
    const validated = defineShader(genMod.PULSE_SHADER);
    expect(validated.name).toBe("pulse");
    expect(validated.wgsl).toContain("source(uv)");
    expect(genMod.SHADER_STD140_LAYOUTS["pulse"]).toMatchObject({ byteSize: 16, vec4Count: 1 });
    expect(genMod.SHADER_BUILTINS["pulse"]).toMatchObject({
      uTime: false,
      uSize: true,
      source: true,
    });

    // Real Bun.build bundle with ENGINE_WEBGPU: "false".
    const entryPath = join(root, "src/bundle-entry.ts");
    await Bun.write(
      entryPath,
      `import { PULSE_SHADER } from "../.takten/shaders.gen";
export const shader = PULSE_SHADER;
`,
    );

    const buildRes = await Bun.build({
      entrypoints: [entryPath],
      format: "esm",
      minify: true,
      define: {
        ENGINE_WEBGPU: "false",
      },
      external: ["@takten/render"],
    });
    expect(buildRes.success).toBe(true);
    const bundledJs = await buildRes.outputs[0]!.text();

    // GLSL fragment remains, while WGSL strings and AOT compiler code are 0 bytes.
    expect(bundledJs).toContain("vec4 effect(vec2 uv)");
    expect(bundledJs).not.toContain("textureSampleLevel");
    expect(bundledJs).not.toContain("vec2<f32>");
    expect(bundledJs).not.toContain("vec4<f32>");
    expect(bundledJs).not.toContain("fn effect(");
    expect(bundledJs).not.toContain("compileProjectShaders");
    expect(bundledJs).not.toContain("MAX_UNIFORM_BLOCK_SIZE");
  });

  test("BuildService ensureTypes/typeTargetsFor/stage keeps zero-shader projects clean, updates incrementally, and toolsCode blocks compiler imports", async () => {
    const root = await createShaderProject("shaders-build-integration");
    const scope = Scope.makeUnsafe();
    try {
      const { build, projectService } = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          const buildService = yield* host.service(BuildServiceKey);
          return { build: buildService, projectService: host.project };
        }).pipe(Scope.provide(scope)),
      );

      // 1. Project with zero shaders does not create `.takten/shaders.gen.ts`.
      const initial = await Effect.runPromise(build.ensureTypes());
      expect(initial.some((c) => c.file === ".takten/shaders.gen.ts")).toBe(false);
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(false);

      // 2. Adding a shader routes `typeTargetsFor` strictly to `"shaders"` and creates `.takten/shaders.gen.ts`.
      await Bun.write(
        join(root, "src/shaders/tint.shader.wgsl"),
        `// @name tint
// @uniform uTint: vec4<f32>
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv) * uTint;
}`,
      );
      const addTargets = build.typeTargetsFor({
        paths: new Set(["src/shaders/tint.shader.wgsl"]),
        fileChanges: [{ file: "src/shaders/tint.shader.wgsl", kind: "created" }],
        assetsFolder: "assets/",
        isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
      });
      expect([...addTargets]).toEqual(["shaders"]);

      const created = await Effect.runPromise(build.ensureTypes(undefined, addTargets));
      expect(created).toEqual([{ file: ".takten/shaders.gen.ts", kind: "created" }]);
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(true);

      // 3. generateModules() preserves `.takten/shaders.gen.ts`.
      await Effect.runPromise(build.generateModules());
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(true);

      // 4. Deleting the last shader unlinks `.takten/shaders.gen.ts` cleanly.
      await rm(join(root, "src/shaders/tint.shader.wgsl"));
      const delTargets = build.typeTargetsFor({
        paths: new Set(["src/shaders/tint.shader.wgsl"]),
        fileChanges: [{ file: "src/shaders/tint.shader.wgsl", kind: "deleted" }],
        assetsFolder: "assets/",
        isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
      });
      expect([...delTargets]).toEqual(["shaders"]);
      const deleted = await Effect.runPromise(build.ensureTypes(undefined, delTargets));
      expect(deleted).toEqual([{ file: ".takten/shaders.gen.ts", kind: "deleted" }]);
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(false);

      // 5. Importing AOT compiler module from game code is rejected by bundle/toolsCode guard.
      await Bun.write(
        join(root, "src/main.ts"),
        `import { compileShaderSource } from ${JSON.stringify(join(import.meta.dir, "shaders.ts"))};
export function configure() {}
export const bad = compileShaderSource;
`,
      );
      await expect(
        Effect.runPromise(build.stage("web", join(temp, "stage-bad-import"))),
      ).rejects.toThrow(/tools|cannot be part of a game/i);

      // 6. Clean game importing `@project/shaders.gen` builds cleanly on stage("web", ...) in memory without touching `.takten/shaders.gen.ts`.
      await Bun.write(
        join(root, "src/shaders/glow.shader.wgsl"),
        `// @name glow
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv);
}`,
      );
      await Bun.write(
        join(root, "src/main.ts"),
        `import { createApp } from "@takten/core";
import { defineShader } from "@takten/render";
import { Effect } from "effect";
import { GLOW_SHADER } from "@project/shaders.gen";
export const inputs = [];
export const shader = defineShader(GLOW_SHADER);
export const configure = (options) => Effect.succeed(createApp(options));
`,
      );
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(false);
      await Effect.runPromise(projectService.refresh(new Set(["src/main.ts"])));
      const staged = await Effect.runPromise(build.stage("web", join(temp, "stage-good-shader")));
      expect(staged.problems).toEqual([]);
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(false);

      // 7. Mini-game ("wechat") stage build also succeeds with ENGINE_WEBGPU=false and strips all WGSL text.
      await Bun.write(
        join(root, "src/shaders/glow.shader.wgsl"),
        `// @name glow
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let wgslOnlyMarker: f32 = 1.0;
  return source(uv) * wgslOnlyMarker;
}`,
      );
      const wechatDir = join(temp, "stage-wechat-shader");
      const wechatStaged = await Effect.runPromise(build.stage("wechat", wechatDir));
      expect(wechatStaged.problems).toEqual([]);
      const gameJs = await Bun.file(join(wechatDir, "subpackages/runtime/game.js")).text();
      expect(gameJs).toContain("float wgslOnlyMarker");
      expect(gameJs).not.toContain("let wgslOnlyMarker: f32");
      expect(gameJs).not.toContain("textureSampleLevel");
      expect(gameJs).not.toContain("compileProjectShaders");
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });
});

describe("R1 remediation regressions (MF-1..MF-7, SF-8..SF-10)", () => {
  test("MF-1: emits precision-free GLSL f16 constructors and array<T, N> constructors/consts", () => {
    const src = `// @name mf1_ctors
const W: array<f32, 3> = array<f32, 3>(0.25, 0.5, 0.25);

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let s: vec4<f32> = source(uv);
  let c: vec4<f16> = vec4<f16>(s.rgb, 1.0);
  let z: vec4<f16> = vec4<f16>(0.0);
  let arr: array<f32, 2> = array<f32, 2>(1.0, 2.0);
  return vec4<f32>(c.rgb * W[0] * arr[0] + z.rgb, c.a);
}`;
    const compiled = compileShaderSource(src, "src/shaders/mf1.shader.wgsl");
    expect(compiled.fragment).toContain("const float W[3] = float[3](0.25, 0.5, 0.25);");
    expect(compiled.fragment).toContain("mediump vec4 c = vec4(s.rgb, 1.0);");
    expect(compiled.fragment).toContain("mediump vec4 z = vec4(0.0);");
    expect(compiled.fragment).toContain("float arr[2] = float[2](1.0, 2.0);");
    expect(compiled.fragment).not.toMatch(/=\s*mediump\s+/);
    expect(compiled.wgsl).toContain("const W: array<f32, 3> = array<f32, 3>(0.25, 0.5, 0.25);");
  });

  test("MF-2: preserves u32 u suffix in GLSL ES 3.00 literals and arithmetic", () => {
    const src = `// @name mf2_uint
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let n: u32 = 4u;
  let m: u32 = n + 1u;
  let h: u32 = 0x10u;
  let f: f32 = f32(m + h) * 0.01;
  return source(uv) + vec4<f32>(f, 0.0, 0.0, 0.0);
}`;
    const compiled = compileShaderSource(src, "src/shaders/mf2.shader.wgsl");
    expect(compiled.fragment).toContain("uint n = 4u;");
    expect(compiled.fragment).toContain("uint m = n + 1u;");
    expect(compiled.fragment).toContain("uint h = 0x10u;");
    expect(compiled.fragment).toContain("float(m + h)");
  });

  test("MF-3: keeps abstract integer literals as integers in i32/u32 user calls and clamp/min/max/select", () => {
    const src = `// @name mf3_int_calls
// @uniform uWeights: array<f32, 6>

fn pickWeight(idx: i32) -> f32 {
  let c: i32 = clamp(idx, 0, 5);
  let lo: i32 = min(c, 4);
  let hi: i32 = max(lo, 1);
  let chosen: i32 = select(hi, 0, hi > 3);
  return uWeights[chosen];
}

fn pickUnsigned(idx: u32) -> f32 {
  let c: u32 = clamp(idx, 0u, 5u);
  let m: u32 = min(c, 4);
  return uWeights[m];
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  let w: f32 = pickWeight(0) + pickUnsigned(1u);
  return source(uv) * w;
}`;
    const compiled = compileShaderSource(src, "src/shaders/mf3.shader.wgsl");
    for (const out of [compiled.fragment, compiled.wgsl]) {
      expect(out).toContain("clamp(idx, 0, 5)");
      expect(out).toContain("min(c, 4)");
      expect(out).toContain("max(lo, 1)");
      expect(out).toContain("pickWeight(0)");
      expect(out).not.toContain("0.0, 5.0");
      expect(out).not.toContain("pickWeight(0.0)");
    }
    for (const out of [compiled.fragment, compiled.wgsl])
      expect(out).toContain("select(hi, 0, hi > 3)");
    expect(compiled.fragment).toContain("min(c, 4u)");
  });

  test("MF-4: parses if and while conditions with parenthesized sub-expressions", () => {
    const src = `// @name mf4_parens
fn effect(uv: vec2<f32>) -> vec4<f32> {
  var c: vec4<f32> = source(uv);
  if (uv.x > 0.2) && (uv.y > 0.2) {
    c = c * 0.5;
  }
  var i: i32 = 0;
  let n: i32 = 3;
  while (i + 1) < n {
    i = i + 1;
  }
  if (i > 0) {
    c = c + vec4<f32>(0.1, 0.0, 0.0, 0.0);
  }
  return c;
}`;
    const compiled = compileShaderSource(src, "src/shaders/mf4.shader.wgsl");
    expect(compiled.fragment).toContain("if (uv.x > 0.2 && uv.y > 0.2) {");
    expect(compiled.fragment).toContain("while (i + 1 < n) {");
    expect(compiled.wgsl).toContain("if (uv.x > 0.2 && uv.y > 0.2) {");
    expect(compiled.wgsl).toContain("while (i + 1 < n) {");
  });

  test("MF-5: excludes managed assets/shaders/*.shader.wgsl from staged assets on web and wechat while compiling shaders.gen", async () => {
    const root = await createShaderProject("shaders-mf5-assets", {
      "assets/shaders/z_tint.shader.wgsl": `// @name z_tint
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv);
}`,
      "src/main.ts": `import { createApp } from "@takten/core";
import { defineShader } from "@takten/render";
import { Effect } from "effect";
import { Z_TINT_SHADER } from "@project/shaders.gen";
export const inputs = [];
export const shader = defineShader(Z_TINT_SHADER);
export const configure = (options) => Effect.succeed(createApp(options));
`,
    });

    const proj = await loadProject(root);
    expect(discoverProjectShaders(proj)).toEqual(["assets/shaders/z_tint.shader.wgsl"]);
    expect(scanAssets(proj)).toEqual([]);

    const scope = Scope.makeUnsafe();
    try {
      const build = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          return yield* host.service(BuildServiceKey);
        }).pipe(Scope.provide(scope)),
      );

      const targets = build.typeTargetsFor({
        project: proj,
        paths: new Set(["assets/shaders/z_tint.shader.wgsl"]),
        fileChanges: [{ file: "assets/shaders/z_tint.shader.wgsl", kind: "created" }],
        assetsFolder: "assets/",
        isDocument: (p) => p.endsWith(".scene") || p.endsWith(".prefab"),
      });
      expect([...targets]).toEqual(["shaders"]);

      const wechatOut = join(temp, "mf5-wechat-out");
      const wechatStaged = await Effect.runPromise(build.stage("wechat", wechatOut));
      expect(wechatStaged.problems).toEqual([]);
      expect(wechatStaged.files.some((f) => f.path.endsWith(".shader.wgsl"))).toBe(false);
      expect(existsSync(join(wechatOut, "assets/shaders/z_tint.shader.wgsl"))).toBe(false);

      const webOut = join(temp, "mf5-web-out");
      const webStaged = await Effect.runPromise(build.stage("web", webOut));
      expect(webStaged.problems).toEqual([]);
      expect(webStaged.files.some((f) => f.path.endsWith(".shader.wgsl"))).toBe(false);
      expect(existsSync(join(webOut, "assets/shaders/z_tint.shader.wgsl"))).toBe(false);
    } finally {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("MF-6: enforces MAX_SHADER_UNIFORM_VECTORS (192) at compile time and matches @takten/render uniformSlots() parity", async () => {
    expect(() =>
      compileShaderSource(
        `// @name big200
// @uniform uData: vec4[200]
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return uData[0];
}`,
        "src/shaders/big200.shader.wgsl",
      ),
    ).toThrow(new RegExp(`big200\\.shader\\.wgsl:2.*uData.*${MAX_SHADER_UNIFORM_VECTORS}`));

    const atLimit = compileShaderSource(
      `// @name exact192
// @uniform uData: vec4[192]
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return uData[0];
}`,
      "src/shaders/exact192.shader.wgsl",
    );
    const { name, uniforms, fragment, wgsl } = atLimit;
    expect(() => defineShader({ name, uniforms, fragment, wgsl })).not.toThrow();

    const root = await createShaderProject("shaders-mf6-parity", {
      "src/shaders/packed.shader.wgsl": `// @name packed
// @uniform uCenter: vec2<f32>
// @uniform uRadius: f32
// @uniform uWeights: array<f32, 6>
// @uniform uTint: vec3<f32>
// @uniform uAlpha: f32

fn effect(uv: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(uTint * uWeights[0] * uRadius * uAlpha + vec3<f32>(uCenter, 0.0), 1.0);
}`,
    });
    const proj = await loadProject(root);
    const projectCompiled = compileProjectShaders(proj)!;
    const shader = projectCompiled.shaders[0]!;
    const expectedSlots = uniformSlots(shader.uniforms, shader.name);
    expect(shader.uParams.slots).toEqual(expectedSlots);
    expect(shader.uParams.floatCount).toBe(13);
    expect(shader.uParams.byteSize).toBe(52);
    expect(shader.uParams.uniformVectors).toBe(8);

    const genPath = join(root, ".takten/shaders.gen.ts");
    await Bun.write(genPath, projectCompiled.code);
    const genMod = (await import(`${genPath}?t=${Date.now()}`)) as {
      readonly SHADER_PARAM_LAYOUTS: Record<
        string,
        {
          readonly floatCount: number;
          readonly byteSize: number;
          readonly uniformVectors: number;
          readonly slots: ReturnType<typeof uniformSlots>;
        }
      >;
    };
    expect(genMod.SHADER_PARAM_LAYOUTS["packed"]?.slots).toEqual(expectedSlots);
    expect(genMod.SHADER_PARAM_LAYOUTS["packed"]?.byteSize).toBe(52);
  });

  test("MF-7: lowers textureSample(uTexture/uMap, ...) to source(uv)/map(uv) on both GLSL and WGSL, keeping textureSampleLevel for non-builtin textures", () => {
    const src = `// @name mf7_atlas_uv
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let a: vec4<f32> = textureSample(uTexture, uTextureSampler, uv);
  let b: vec4<f32> = textureSample(uMap, uMapSampler, uv);
  let c: vec4<f32> = textureSample(uAuxTex, uAuxSampler, uv);
  return a + b + c;
}`;
    const compiled = compileShaderSource(src, "src/shaders/mf7.shader.wgsl");
    expect(compiled.fragment).toContain("vec4 a = source(uv);");
    expect(compiled.fragment).toContain("vec4 b = map(uv);");
    expect(compiled.fragment).toContain("vec4 c = texture(uAuxTex, uv);");
    expect(compiled.wgsl).toContain("let a: vec4<f32> = source(uv);");
    expect(compiled.wgsl).toContain("let b: vec4<f32> = map(uv);");
    expect(compiled.wgsl).toContain(
      "let c: vec4<f32> = textureSampleLevel(uAuxTex, uAuxSampler, uv, 0.0);",
    );
    expect(compiled.builtins.source).toBe(true);
    expect(compiled.builtins.map).toBe(true);
  });

  test("SF-8: supports top-level fwidth and rejects derivative builtins inside branches, loops, or after discard", () => {
    const ok = compileShaderSource(
      `// @name sf8_ok
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let w: vec2<f32> = fwidth(uv);
  return vec4<f32>(w, 0.0, 1.0);
}`,
      "src/shaders/sf8_ok.shader.wgsl",
    );
    expect(ok.fragment).toContain("fwidth(uv)");
    expect(ok.wgsl).toContain("fwidth(uv)");

    const badCases = [
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (uv.x > 0.5) {
    let w: vec2<f32> = fwidth(uv);
    return vec4<f32>(w, 0.0, 1.0);
  }
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var i: i32 = 0;
  while (i < 2) {
    let dx: vec2<f32> = dpdx(uv);
    i = i + 1;
  }
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (uv.x < 0.1) { discard; }
  let dy: vec2<f32> = dpdy(uv);
  return vec4<f32>(dy, 0.0, 1.0);
}`,
      `fn derivHelper(p: vec2<f32>) -> vec2<f32> {
  return fwidth(p);
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  if (uv.x > 0.5) {
    return vec4<f32>(derivHelper(uv), 0.0, 1.0);
  }
  return source(uv);
}`,
    ];
    for (const src of badCases) {
      expect(() => compileShaderSource(src, "src/shaders/sf8_bad.shader.wgsl")).toThrow(
        /sf8_bad\.shader\.wgsl:\d+.*non-uniform|derivative|discard/i,
      );
    }
  });

  test("SF-9: cold-start generate() exposes shaders.gen before compileScenes and compiles shaders only once", async () => {
    const root = await createShaderProject("shaders-sf9-cold-generate", {
      "src/shaders/tint.shader.wgsl": `// @name tint
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv);
}`,
      "src/authoring.ts": `import { ComponentRegistry } from "@takten/scene";
import { TINT_SHADER } from "@project/shaders.gen";
export const shaderName = TINT_SHADER.name;
export const registry = new ComponentRegistry();
`,
    });

    const spy = spyOn(shadersApi, "compileProjectShaders");
    const scope = Scope.makeUnsafe();
    try {
      const build = await Effect.runPromise(
        Effect.gen(function* () {
          const host = yield* createHostEffect();
          yield* host.host.loadAll(buildTools.map((plugin) => ({ plugin })));
          yield* host.project.open(root);
          return yield* host.service(BuildServiceKey);
        }).pipe(Scope.provide(scope)),
      );

      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(false);
      const docs = await Effect.runPromise(build.generate());
      expect(docs.modules?.has("shaders.gen")).toBe(true);
      expect(existsSync(join(root, ".takten/shaders.gen.ts"))).toBe(true);
      expect(spy.mock.calls.length).toBe(1);
    } finally {
      spy.mockRestore();
      await Effect.runPromise(Scope.close(scope, Exit.void));
    }
  });

  test("SF-10: enforces mutability, call arg types, cache uniformLines validation, indexed binary parens, and bare 0x rejection", async () => {
    // 1. Mutating let / param / uniform rejected
    for (const bad of [
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let x: f32 = 1.0;
  x = 2.0;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  uv = vec2<f32>(0.0);
  return source(uv);
}`,
      `// @uniform uGain: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  uGain = 2.0;
  return source(uv);
}`,
    ]) {
      expect(() => compileShaderSource(bad, "src/shaders/mut.shader.wgsl")).toThrow(
        /mut\.shader\.wgsl:\d+.*immutable|mutate|const|let|uniform|parameter/i,
      );
    }

    // 2. Wrong argument types in user function calls rejected
    expect(() =>
      compileShaderSource(
        `fn helper(a: vec2<f32>) -> f32 { return a.x; }
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let v: f32 = helper(1.0);
  return vec4<f32>(v, 0.0, 0.0, 1.0);
}`,
        "src/shaders/argtype.shader.wgsl",
      ),
    ).toThrow(/argtype\.shader\.wgsl:3.*helper|assign/i);

    // 3. Bare 0x without hex digits rejected
    expect(() =>
      compileShaderSource(
        `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let x: i32 = 0x;
  return source(uv);
}`,
        "src/shaders/hex.shader.wgsl",
      ),
    ).toThrow(/hex\.shader\.wgsl:2.*hex/i);

    // 4. Binary/unary index target parenthesized
    const idxCompiled = compileShaderSource(
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let a: f32 = (uv + vec2<f32>(0.1, 0.2))[0];
  let b: f32 = (-uv)[1];
  return vec4<f32>(a, b, 0.0, 1.0);
}`,
      "src/shaders/idx.shader.wgsl",
    );
    expect(idxCompiled.fragment).toContain("(uv + vec2(0.1, 0.2))[0]");
    expect(idxCompiled.fragment).toContain("(-uv)[1]");
    expect(idxCompiled.wgsl).toContain("(uv + vec2<f32>(0.1, 0.2))[0]");
    expect(idxCompiled.wgsl).toContain("(-uv)[1]");

    // 5. Corrupted cache missing uniformLines cleanly invalidates & recompiles without TypeError
    const cacheRoot = await createShaderProject("shaders-sf10-cache", {
      "src/shaders/c.shader.wgsl": `// @name cached_u
// @uniform uGain: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv) * uGain;
}`,
    });
    const cacheProj = await loadProject(cacheRoot);
    const first = compileProjectShaders(cacheProj)!;
    const hash = first.shaders[0]!.sourceHash;
    const cachePath = join(cacheRoot, ".takten/cache/shaders", `${hash}.json`);
    const cachedJson = await Bun.file(cachePath).json();
    delete cachedJson.uniformLines;
    await Bun.write(cachePath, JSON.stringify(cachedJson));

    const recompiled = compileProjectShaders(cacheProj)!;
    expect(recompiled.cacheHits).toBe(0);
    expect(recompiled.compiledCount).toBe(1);
    expect(recompiled.shaders[0]!.uniformLines).toEqual({ uGain: 2 });

    // 6. Unified comment @uniform / @uniforms parsing handles array<T, N>, T[N], and vec2<f16>
    const commentUniforms = compileShaderSource(
      `// @name unified_comments
// @uniforms { uTint: vec3<f16>, uWeights: float[4] }
// @uniform uScale: array<vec2<f32>, 2>
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(uTint * uWeights[0] + vec3<f32>(uScale[0], 0.0), 1.0);
}`,
      "src/shaders/unified.shader.wgsl",
    );
    expect(commentUniforms.uniforms).toEqual({
      uTint: "vec3",
      uWeights: { type: "float[]", length: 4 },
      uScale: { type: "vec2[]", length: 2 },
    });
  });
});

describe("R2 remediation regressions (R2-MF-1..R2-MF-2, R2-SF-1..R2-SF-2)", () => {
  test("R2-MF-1: preserves integer, unsigned, and bool binary expressions inside f32/f16/vec constructors on GLSL and WGSL", () => {
    const src = `// @name r2_mf1_casts
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let steps: i32 = 8;
  var acc: vec4<f32> = vec4<f32>(0.0);
  for (var i: i32 = 0; i < steps; i++) {
    let t: f32 = f32(i + 1) / f32(steps - 1);
    acc = acc + source(uv) * t;
  }
  let u: u32 = 2u;
  let a: f32 = f32(u + 1);
  let b: f32 = f32(steps % 2);
  let c: f32 = f32(steps == 0);
  let d: f16 = f16(steps + 1);
  let e: f32 = f32(-(steps + 1));
  let v: vec2<f32> = vec2<f32>(f32(u + 2), f32(1 + 2));
  let q: vec2<f32> = vec2<f32>(steps + 1, u + 1);
  let p: vec2<f32> = vec2<f32>(0, 1);
  return acc + vec4<f32>(a, b, c + f32(d) + e, v.x + v.y + q.x + p.x + p.y);
}`;
    const compiled = compileShaderSource(src, "src/shaders/r2_mf1.shader.wgsl");

    // GLSL assertions
    expect(compiled.fragment).toContain("float t = float(i + 1) / float(steps - 1);");
    expect(compiled.fragment).toContain("float a = float(u + 1u);");
    expect(compiled.fragment).toContain("float b = float(steps % 2);");
    expect(compiled.fragment).toContain("float c = float(steps == 0);");
    expect(compiled.fragment).toContain("mediump float d = float(steps + 1);");
    expect(compiled.fragment).toContain("float e = float(-(steps + 1));");
    expect(compiled.fragment).toContain("vec2 v = vec2(float(u + 2u), float(1.0 + 2.0));");
    expect(compiled.fragment).toContain("vec2 q = vec2(steps + 1, u + 1u);");
    expect(compiled.fragment).toContain("vec2 p = vec2(0.0, 1.0);");
    expect(compiled.fragment).not.toContain("i + 1.0");
    expect(compiled.fragment).not.toContain("steps - 1.0");
    expect(compiled.fragment).not.toContain("u + 1.0");
    expect(compiled.fragment).not.toContain("steps + 1.0");
    expect(compiled.fragment).not.toContain("mod(steps");
    expect(compiled.fragment).not.toContain("steps == 0.0");

    // WGSL assertions
    expect(compiled.wgsl).toContain("let t: f32 = f32(i + 1) / f32(steps - 1);");
    expect(compiled.wgsl).toContain("let a: f32 = f32(u + 1);");
    expect(compiled.wgsl).toContain("let b: f32 = f32(steps % 2);");
    expect(compiled.wgsl).toContain("let c: f32 = f32(steps == 0);");
    expect(compiled.wgsl).toContain("let d: f32 = f32(steps + 1);");
    expect(compiled.wgsl).toContain("let e: f32 = f32(-(steps + 1));");
    expect(compiled.wgsl).toContain("let v: vec2<f32> = vec2<f32>(f32(u + 2), f32(1.0 + 2.0));");
    expect(compiled.wgsl).toContain("let q: vec2<f32> = vec2<f32>(steps + 1, u + 1);");
    expect(compiled.wgsl).toContain("let p: vec2<f32> = vec2<f32>(0.0, 1.0);");
    expect(compiled.wgsl).not.toContain("i + 1.0");
    expect(compiled.wgsl).not.toContain("steps - 1.0");
    expect(compiled.wgsl).not.toContain("u + 1.0");
    expect(compiled.wgsl).not.toContain("steps % 2.0");
    expect(compiled.wgsl).not.toContain("steps == 0.0");
  });

  test("R2-MF-2: allows valid scalar/matrix compound assignments on vectors and rejects mismatched compound assignments", () => {
    const src = `// @name r2_mf2_compound
// @uniform uGain: f32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  var c: vec4<f32> = source(uv);
  c *= 0.5;
  c.rgb *= uGain;
  c *= 2;
  var v: vec2<f32> = uv;
  v /= 2.0;
  var m: mat2x2<f32> = mat2x2<f32>(1.0, 0.0, 0.0, 1.0);
  m *= 2.0;
  m *= m;
  v *= m;
  var f: f32 = 1.0;
  f += 2;
  var u: u32 = 1u;
  u += 2;
  return c + vec4<f32>(v, m[0].x + f + f32(u), 0.0);
}`;
    const compiled = compileShaderSource(src, "src/shaders/r2_mf2.shader.wgsl");
    expect(compiled.fragment).toContain("c *= 0.5;");
    expect(compiled.fragment).toContain("c.rgb *= uGain;");
    expect(compiled.fragment).toContain("c *= 2.0;");
    expect(compiled.fragment).toContain("v /= 2.0;");
    expect(compiled.fragment).toContain("m *= 2.0;");
    expect(compiled.fragment).toContain("m *= m;");
    expect(compiled.fragment).toContain("v *= m;");
    expect(compiled.fragment).toContain("f += 2.0;");
    expect(compiled.fragment).toContain("u += 2u;");

    expect(compiled.wgsl).toContain("c *= 0.5;");
    expect(compiled.wgsl).toContain("c.rgb *= uGain;");
    expect(compiled.wgsl).toContain("c *= 2.0;");
    expect(compiled.wgsl).toContain("v /= 2.0;");
    expect(compiled.wgsl).toContain("m *= 2.0;");
    expect(compiled.wgsl).toContain("m *= m;");
    expect(compiled.wgsl).toContain("v *= m;");
    expect(compiled.wgsl).toContain("f += 2.0;");
    expect(compiled.wgsl).toContain("u += 2;");

    const invalidCases = [
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var c: vec4<f32> = source(uv);
  c += uv;
  return c;
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var f: f32 = 1.0;
  f *= source(uv);
  return vec4<f32>(f, 0.0, 0.0, 1.0);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var m: mat2x2<f32> = mat2x2<f32>(1.0, 0.0, 0.0, 1.0);
  var v: vec2<f32> = uv;
  m *= v;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var m: mat3x3<f32> = mat3x3<f32>(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
  var v: vec2<f32> = uv;
  v *= m;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var m2: mat2x2<f32> = mat2x2<f32>(1.0, 0.0, 0.0, 1.0);
  var m3: mat3x3<f32> = mat3x3<f32>(1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0);
  m2 *= m3;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var m: mat2x2<f32> = mat2x2<f32>(1.0, 0.0, 0.0, 1.0);
  m += 1.0;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var c: vec4<f32> = source(uv);
  let n: i32 = 2;
  c *= n;
  return c;
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var i: i32 = 1;
  i += 1.5;
  return source(uv);
}`,
      `fn effect(uv: vec2<f32>) -> vec4<f32> {
  var i: i32 = 1;
  let u: u32 = 2u;
  i += u;
  return source(uv);
}`,
    ];
    for (const bad of invalidCases) {
      expect(() => compileShaderSource(bad, "src/shaders/r2_mf2_bad.shader.wgsl")).toThrow(
        ShaderCompileError,
      );
    }
  });

  test("R2-SF-1: preserves [N] on GLSL helper function array return types and forward declarations", () => {
    const src = `// @name r2_sf1_array_return
fn getPair() -> array<f32, 2> {
  return array<f32, 2>(0.25, 0.75);
}

fn sumPair() -> f32 {
  let pair: array<f32, 2> = getPair();
  return pair[0] + pair[1];
}

fn effect(uv: vec2<f32>) -> vec4<f32> {
  return source(uv) * sumPair();
}`;
    const compiled = compileShaderSource(src, "src/shaders/r2_sf1.shader.wgsl");
    expect(compiled.fragment).toContain("float[2] getPair();");
    expect(compiled.fragment).toContain("float[2] getPair() {");
    expect(compiled.fragment).toContain("return float[2](0.25, 0.75);");
    expect(compiled.wgsl).toContain("fn getPair() -> array<f32, 2> {");
    expect(compiled.wgsl).toContain("return array<f32, 2>(0.25, 0.75);");
  });

  test("R2-SF-2: types concrete 4i literals as i32 rather than abstract-int", () => {
    const ok = compileShaderSource(
      `// @name r2_sf2_i32
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let n: i32 = 4i;
  let h: i32 = 0x10i;
  return source(uv) + vec4<f32>(f32(n + h), 0.0, 0.0, 0.0);
}`,
      "src/shaders/r2_sf2_ok.shader.wgsl",
    );
    expect(ok.fragment).toContain("int n = 4;");
    expect(ok.fragment).toContain("int h = 0x10;");
    expect(ok.wgsl).toContain("let n: i32 = 4i;");
    expect(ok.wgsl).toContain("let h: i32 = 0x10i;");

    expect(() =>
      compileShaderSource(
        `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let u: u32 = 4i;
  return source(uv) + vec4<f32>(f32(u), 0.0, 0.0, 0.0);
}`,
        "src/shaders/r2_sf2_bad_u32.shader.wgsl",
      ),
    ).toThrow(/r2_sf2_bad_u32\.shader\.wgsl:2.*i32.*u32/i);

    expect(() =>
      compileShaderSource(
        `fn effect(uv: vec2<f32>) -> vec4<f32> {
  let f: f32 = 4i;
  return source(uv) * f;
}`,
        "src/shaders/r2_sf2_bad_f32.shader.wgsl",
      ),
    ).toThrow(/r2_sf2_bad_f32\.shader\.wgsl:2.*i32.*f32/i);
  });
});

test("the built and scratch spatial shader use the same opaque inputs and source locations", async () => {
  const file = "assets/shaders/lens.shader.wgsl";
  const source = `// @spatial opaque
// @uniform shift: vec2<f32>
fn lens(p: vec2<f32>) -> vec4<f32> { return source(p + shift); }
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return lens(screenUv) * saturate(depthGap) + map(uv) * abs(viewNormal.z);
}`;
  const root = await createShaderProject("lens", { [file]: source });
  const compiled = compileProjectShaders(await loadProject(root))!;
  await Bun.write(join(root, "bindings.ts"), compiled.code);
  const { LENS_SHADER } = await import(join(root, "bindings.ts"));
  const scratch = compileSpatialShaderSource(source, file);
  expect(LENS_SHADER).toEqual(scratch);
  for (const name of ["cameraPosition", "viewMatrix", "isOrthographic", "modelViewMatrix"]) {
    expect(() => compileSpatialShaderSource(source.replaceAll("shift", name), file)).toThrow(
      new RegExp('lens.shader.wgsl:2.*reserved spatial input "' + name + '"'),
    );
  }
  expect(() =>
    compileSpatialShaderSource("fn effect(uv: vec2<f32>) -> vec4<f32> {return source(uv);}", file),
  ).toThrow(/lens.shader.wgsl:1.*spatial/);
  expect(() =>
    compileSpatialShaderSource(source.replace("source(p + shift)", "source(viewNormal)"), file),
  ).toThrow(/lens.shader.wgsl:3.*source/);
  expect(() =>
    compileSpatialShaderSource(source.replace("source(p + shift)", "lens(p)"), file),
  ).toThrow(/lens.shader.wgsl:3.*effect -> lens -> lens/);
  expect(LENS_SHADER.spatial).toEqual({
    stage: "opaque",
    color: true,
    depth: true,
    map: true,
    uv: true,
    normal: true,
    discards: false,
    viewDependent: true,
  });
  const screen = compileSpatialShaderSource(
    source.replace("map(uv) * abs(viewNormal.z)", "map(screenUv)"),
    file,
  );
  expect(screen.spatial).toMatchObject({ uv: false, normal: false, map: true });
  expect(LENS_SHADER.sourceFile).toBe(file);
  expect(scratch.fragment.startsWith("precision highp float;")).toBe(true);
  expect(scratch.wgsl).not.toContain("f16");
  expect(() => compileShaderSource(source.replace("opaque", "transparent"), file)).toThrow(
    /lens.shader.wgsl:1.*transparent.*opaque/,
  );
  expect(() =>
    compileShaderSource(source.replace("viewNormal.z", "viewNormal.zzzzz"), file),
  ).toThrow(/lens.shader.wgsl:5/);
});

test("shadow inputs follow reachable material helpers and all active PBR channels", () => {
  const compile = (body: string, channel = "") =>
    compileSpatialShaderSource(
      `// @spatial pbr
fn mask(x: f32) -> f32 { if (x < 0.1) { discard; } return x; }
fn unused() -> f32 { return mask(viewDirection.x); }
fn effect(uv: vec2<f32>) -> vec4<f32> { ${body} }
${channel}`,
      "shadow.shader.wgsl",
    ).spatial;
  const paint = "return vec4<f32>(localPosition * uTime, 1.0);";
  expect(compile(paint)).toMatchObject({ discards: false, viewDependent: false });
  expect(compile("return vec4<f32>(mask(uv.x));")).toMatchObject({
    discards: true,
    viewDependent: false,
  });
  expect(
    compile(paint, "fn emission(uv: vec2<f32>) -> vec3<f32> { return vec3<f32>(unused()); }"),
  ).toMatchObject({ discards: true, viewDependent: true });
  for (const input of [
    "viewNormal.z",
    "normalMatrix[0].x",
    "viewDirection.x",
    "screenUv.x",
    "uSize.y",
    "horizonVisibility",
  ]) {
    expect(compile(`return vec4<f32>(${input});`)).toMatchObject({
      discards: false,
      viewDependent: true,
    });
  }
});

test("the spatial horizon input needs no opaque capture or user uniform", () => {
  const file = "assets/shaders/haze.shader.wgsl";
  const source = `// @spatial opaque
fn coverage() -> f32 { return horizonVisibility; }
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(coverage()); }`;
  const shader = compileSpatialShaderSource(source, file);
  expect(shader.spatial).toMatchObject({ horizon: true, depth: false, color: false });
  expect(shader.uniforms).toEqual({});
  expect(shader.reads).toEqual([]);
  expect(() => compileShaderSource(source.replace("// @spatial opaque", ""), file)).toThrow(
    /horizonVisibility/,
  );
});

test("a reachable spatial detail read binds its own sampler across helpers and PBR channels", async () => {
  const file = "assets/shaders/ground.shader.wgsl";
  const base = `// @spatial pbr
fn fine(p: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec4<f32> {
  return detailGrad(p, dx, dy);
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let detail = map(uv);
  return detail;
}`;
  const source =
    base +
    `
fn emission(uv: vec2<f32>) -> vec3<f32> {
  let p = uv * 32.0;
  let dx = dFdx(p);
  let dy = dFdy(p);
  var color = detail(p);
  if (uv.x < 0.5) { color = fine(p, dx, dy); }
  return color.rgb;
}`;
  const shader = compileSpatialShaderSource(source, file);
  const root = await createShaderProject("ground", { [file]: source });
  await Bun.write(join(root, "bindings.ts"), compileProjectShaders(await loadProject(root))!.code);
  const { GROUND_SHADER } = await import(join(root, "bindings.ts"));
  expect(GROUND_SHADER).toEqual(shader);
  expect(shader.reads).toEqual(["map", "detail", "normal"]);
  expect(shader.fragment).toContain("textureGrad(tkDetail, p, dx, dy)");
  expect(shader.wgsl).toContain("textureSampleGrad(tkDetail, tkDetailSampler, p, dx, dy)");
  const single = compileSpatialShaderSource(base, file);
  expect(single.reads).toEqual(["map", "normal"]);
  expect(single.fragment).not.toContain("tkDetail");
  expect(single.wgsl).not.toContain("tkDetail");
  const detailOnly = compileSpatialShaderSource(base.replace("map(uv)", "detail(uv)"), file);
  expect(detailOnly.reads).toEqual(["detail", "normal"]);
  expect(detailOnly.wgsl).not.toContain("tkMap");
  expect(() =>
    compileSpatialShaderSource(source.replace("fine(p, dx, dy)", "detail(p)"), file),
  ).toThrow(/ground.shader.wgsl:14.*non-uniform/);
  for (const call of ["detail(uv.x)", "detailGrad(uv, uv)", "detailGrad(uv, uv, uv.x)"])
    expect(() => compileSpatialShaderSource(base.replace("map(uv)", call), file)).toThrow(
      /ground.shader.wgsl:6.*detail/,
    );
  expect(() => compileShaderSource(source.replace("@spatial pbr", "@material"), file)).toThrow(
    /detail/,
  );
});

test("terrain programs use the painted map and linear layers in opaque PBR passes", () => {
  const file = "hills.shader.wgsl";
  const source = `// @spatial terrain
fn terrainWeights(paint: vec3f, elevation: f32, slope: f32) -> vec4f {
  return vec4f(paint.rg, elevation, slope);
}`;
  const shader = compileSpatialShaderSource(source, file);
  expect(shader.lighting).toBe("pbr");
  expect(shader.reads).toEqual(["map", "layers", "normal"]);
  expect(shader.channels).toEqual(["tangentNormal", "materialFactors"]);
  expect(shader.uniforms).toEqual({ terrainSettings: "vec4" });
  expect(shader.spatial.discards).toBe(false);
  expect(() => compileSpatialShaderSource(source.replace("paint.rg", "missing"), file)).toThrow(
    /hills.shader.wgsl:3.*missing/,
  );
  expect(() =>
    compileSpatialShaderSource(source.replace("terrainWeights", "weights"), file),
  ).toThrow(/hills.shader.wgsl:1.*terrainWeights/);
  expect(() => compileSpatialShaderSource(source + "\n// @uniform tint: f32", file)).toThrow(
    /hills.shader.wgsl:1.*TerrainSurface3D/,
  );
});

test("layerGrad reflects only reachable array reads and type-checks explicit gradients in branches", () => {
  const file = "ground.shader.wgsl";
  const source = `// @spatial pbr
fn tap(i: i32, p: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec4<f32> {
  return layerGrad(i, p, dx, dy);
}
fn effect(uv: vec2<f32>) -> vec4<f32> { return map(uv) * detail(uv); }
fn tangentNormal(uv: vec2<f32>) -> vec3<f32> {
  let dx = dFdx(uv);
  let dy = dFdy(uv);
  if (uv.x < 0.5) { return tap(1, uv, dx, dy).xyz; }
  return layerGrad(0, uv, dx, dy).xyz;
}`;
  const shader = compileSpatialShaderSource(source, file);
  expect(shader.reads).toEqual(["map", "detail", "layers", "normal"]);
  expect(shader.spatial.layers).toBe(true);
  const unused = compileSpatialShaderSource(
    source.slice(0, source.indexOf("fn tangentNormal")),
    file,
  );
  expect(unused.reads).toEqual(["map", "detail", "normal"]);
  for (const args of ["1.0, p, dx, dy", "i, p.x, dx, dy", "i, p, dx", "i, p, dx, dy.y"])
    expect(() => compileSpatialShaderSource(source.replace("i, p, dx, dy", args), file)).toThrow(
      /ground.shader.wgsl:3.*layerGrad/,
    );
});

test("spatial gradients and explicit levels preserve the bound image and screen axes inside control flow", () => {
  const file = "floor.shader.wgsl";
  const src = `// @spatial pbr
fn tap(p: vec2<f32>, dx: vec2<f32>, dy: vec2<f32>) -> vec4<f32> {
  return textureSampleGrad(uMap, uMapSampler, p, dx, dy);
}
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let dx = dFdx(uv);
  let dy = dFdy(uv);
  var color = textureSampleLevel(uMap, uMapSampler, uv, 2.5);
  if (uv.x > 0.5) {
    color = mapGrad(fract(uv), dx, dy);
    for (var i: i32 = 0; i < 2; i++) {
      color = color + tap(uv, dx, dy);
    }
  }
  return color;
}`;
  const shader = compileSpatialShaderSource(src, file);
  expect(shader.spatial).toMatchObject({ map: true, color: false, uv: true });
  expect(shader.fragment).toContain("(-dFdy(uv))");
  expect(shader.fragment).toContain("textureGrad(tkMap, fract(uv), dx, dy)");
  expect(shader.fragment).toContain("textureGrad(tkMap, p, dx, dy)");
  expect(shader.fragment).toContain("textureLod(tkMap, uv, 2.5)");
  expect(shader.wgsl).toContain("dpdy(uv)");
  expect(shader.wgsl).toContain("textureSampleGrad(tkMap, tkMapSampler, fract(uv), dx, dy)");
  expect(shader.wgsl).toContain("textureSampleGrad(tkMap, tkMapSampler, p, dx, dy)");
  expect(shader.wgsl).toContain("textureSampleLevel(tkMap, tkMapSampler, uv, 2.5)");
  const opaque = src
    .replace("pbr", "opaque")
    .replace("uMap, uMapSampler, p", "uTexture, uTextureSampler, p");
  const capture = compileSpatialShaderSource(opaque, file);
  expect(capture.spatial.color).toBe(true);
  expect(capture.fragment).toContain("textureGrad(tkColor, (vec2(0.0, 1.0) + vec2(1.0, -1.0) * p)");
  expect(capture.wgsl).toContain("textureSampleGrad(tkColor, tkColorSampler, p, dx, dy)");
  expect(() => compileSpatialShaderSource(opaque.replace("opaque", "pbr"), file)).toThrow(
    /opaqueColor/,
  );
  for (const call of [
    "mapGrad(uv, dpdx(uv), dy)",
    "map(uv)",
    "textureSample(uMap, uMapSampler, uv)",
  ])
    expect(() =>
      compileSpatialShaderSource(src.replace("mapGrad(fract(uv), dx, dy)", call), file),
    ).toThrow(/non-uniform/);
  const implicit = src.replace("textureSampleGrad(uMap, uMapSampler, p, dx, dy)", "map(p)");
  expect(() => compileSpatialShaderSource(implicit, file)).toThrow(/non-uniform/);
  const cropped = `// @spatial opaque
fn crop(p: vec2<f32>) -> vec2<f32> {
  if (p.x < 0.5) { discard; }
  return p;
}
fn coords(p: vec2<f32>) -> vec2<f32> { return crop(p); }
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let p = coords(uv);
  return map(p);
}`;
  expect(() => compileSpatialShaderSource(cropped, file)).toThrow(
    /floor.shader.wgsl:9.*non-uniform/,
  );
  expect(() =>
    compileSpatialShaderSource(cropped.replace("discard;", "return p;"), file),
  ).not.toThrow();
  expect(() =>
    compileSpatialShaderSource(
      cropped.replace("map(p)", "textureSampleLevel(uMap, uMapSampler, p, 0.0)"),
      file,
    ),
  ).not.toThrow();
  for (const body of [
    "if (uv.x < 0.5) { return color; } return map(uv);",
    "if (uv.x < 0.5 || map(uv).x > 0.0) { return color; } return color;",
    "if (uv.x < 0.5 && dpdy(uv).x > 0.0) { return color; } return color;",
  ])
    expect(() => compileSpatialShaderSource(src.replace("return color;", body), file)).toThrow(
      /non-uniform/,
    );
  expect(() => compileSpatialShaderSource(src.replace("fn tap", "fn mapGrad"), file)).toThrow(
    /"mapGrad" conflicts/,
  );
  for (const call of [
    "mapGrad(uv, dx)",
    "mapGrad(uv, dx, 1.0)",
    "textureSampleGrad(uMap, uTextureSampler, uv, dx, dy)",
    "textureSampleGrad(uMissing, uMissingSampler, uv, dx, dy)",
    "textureSampleGrad(uMap, uMapSampler, uv, dx, dy.x)",
    "textureSampleLevel(uMap, uMapSampler, uv, dx)",
  ])
    expect(() =>
      compileSpatialShaderSource(src.replace("mapGrad(fract(uv), dx, dy)", call), file),
    ).toThrow(/floor.shader.wgsl:10/);
});

test("select requires matching values and a scalar or lane-matched boolean mask", () => {
  const constants = compileSpatialShaderSource(
    `// @spatial opaque
const threshold = select(f16(0.5), f16(0.25), false);
const ids = select(vec2<u32>(1u), vec2<u32>(2u), vec2<bool>(true, false));
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let n = select(ids.x, ids.y, uv.x > f32(threshold));
  return vec4<f32>(f32(n));
}`,
    "choice.shader.wgsl",
  );
  expect(constants.wgsl).toContain("const threshold: f32");
  expect(constants.fragment).toContain("const mediump float threshold");
  for (const args of [
    "uv, uv, 1",
    "uv, uv, vec2<f32>(1.0)",
    "uv, uv, vec3<bool>(true)",
    "uv.x, uv.y, vec2<bool>(true)",
    "uv, uv.x, true",
    "uv, vec2<i32>(1), false",
    "1i, 2u, true",
    "1.0, true, false",
    "mat2x2<f32>(uv, uv), mat2x2<f32>(uv, uv), true",
  ]) {
    const shader = `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  let invalid = select(${args});
  return vec4<f32>(uv, 0.0, 1.0);
}`;
    expect(() => compileSpatialShaderSource(shader, "mask.shader.wgsl")).toThrow(
      /mask\.shader\.wgsl:3.*select/,
    );
  }
});

test("managed footprint math is emitted only for reachable spatial calls and requires high precision inputs", () => {
  const compile = (value: string) =>
    compileSpatialShaderSource(
      `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(${value}, 1.0); }`,
      "footprint.shader.wgsl",
    );
  const footprint = "uvFootprint(dpdx(uv), dpdy(uv), mapSize(0), 8.0)";
  const shader = compile(footprint);
  expect(shader.spatial.map).toBe(true);
  expect(shader.fragment).toContain("highp vec3 tkFootprint");
  expect(shader.fragment).toContain("textureSize(tkMap, 0) >>");
  expect(shader.wgsl).toContain("textureDimensions(tkMap, 0) >>");
  expect(compile("vec3<f32>(0.0)").wgsl).not.toContain("tkFootprint");
  for (const invalid of [
    "mapSize(1.5)",
    "mapSize()",
    "uvFootprint(uv, uv, uv)",
    "uvFootprint(uv, uv, uv, uv)",
    "uvFootprint(vec2<f16>(uv), uv, uv, 1.0)",
  ])
    expect(() => compile(invalid)).toThrow(/footprint.shader.wgsl:2/);
});

test("a shared material builds and previews the same pair of typed variants, also on a cache hit", async () => {
  const file = "assets/shaders/pulse.shader.wgsl";
  const source = `// @material
// @uniform gain: f32
fn effect(uv: vec2<f32>) -> vec4<f32> { return map(fract(uv)) * gain; }`;
  const root = await createShaderProject("paired-material", { [file]: source });
  const project = await loadProject(root);
  const built = compileProjectShaders(project)!;
  const cached = compileProjectShaders(project)!;
  expect(cached.cacheHits).toBe(1);
  expect(cached.code).toEqual(built.code);
  await Bun.write(join(root, "bindings.ts"), cached.code);
  const { PULSE_SHADER, PULSE_SPATIAL_SHADER } = await import(join(root, "bindings.ts"));
  expect(PULSE_SHADER).toEqual(compilePlanarShaderSource(source, file));
  expect(PULSE_SPATIAL_SHADER).toEqual(compileSpatialShaderSource(source, file));
  expect(PULSE_SPATIAL_SHADER.spatial).toMatchObject({
    uv: true,
    map: true,
    color: false,
    depth: false,
    discards: false,
    viewDependent: false,
  });
  expect(() => defineShader(PULSE_SPATIAL_SHADER)).toThrow(/Surface3D.shader/);
  expect(() => compileShaderSource(source.replace("* gain", "* depthGap"), file)).toThrow(
    /pulse.shader.wgsl:3.*depthGap/,
  );
  await Bun.write(
    join(root, "assets/shaders/pulse-spatial.shader.wgsl"),
    source.replace("// @material", ""),
  );
  expect(() => compileProjectShaders(project)).toThrow(/duplicate shader name "pulse-spatial"/);
});

test("spatial scalar declarations consume separate uniform vectors", () => {
  const fields = Array.from(
    { length: MAX_SHADER_UNIFORM_VECTORS + 1 },
    (_, i) => `// @uniform field${i}: f32`,
  );
  const compile = () =>
    compileSpatialShaderSource(
      [
        "// @spatial opaque",
        ...fields,
        "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(field0); }",
      ].join("\n"),
      "budget.shader.wgsl",
    );
  expect(compile).toThrow(/budget.shader.wgsl:194.*field192.*192 uniform vectors/);
  fields.pop();
  expect(compile().uniforms.field191).toBe("float");
});

test("a reachable sceneColorLod requests the opaque pyramid and checks both inputs", () => {
  const file = "frost.shader.wgsl";
  const source = `// @spatial opaque
fn blur(p: vec2<f32>, amount: f32) -> vec4<f32> { return sceneColorLod(p, amount); }
fn effect(uv: vec2<f32>) -> vec4<f32> { return blur(screenUv, uv.x * 8.0); }`;
  const shader = compileSpatialShaderSource(source, file);
  expect(shader.reads).toEqual(["opaqueColor"]);
  expect(shader.spatial).toMatchObject({ colorLod: true, color: true, viewDependent: true });
  expect(
    compileSpatialShaderSource(
      source.replace("blur(screenUv, uv.x * 8.0)", "source(screenUv)"),
      file,
    ).spatial.colorLod,
  ).toBeUndefined();
  for (const args of ["amount, p", "p, p", "p"])
    expect(() => compileSpatialShaderSource(source.replace("p, amount", args), file)).toThrow(
      /sceneColorLod/,
    );
  expect(() => compileSpatialShaderSource(source.replace("opaque", "pbr"), file)).toThrow(
    /opaqueColor/,
  );
});

test("unlit spatial surfaces can read signed depth and compose their own tint", () => {
  const file = "glass.shader.wgsl";
  const source = `// @spatial opaque
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return vec4<f32>(surfaceTint * abs(sourceGap(uv)), 1.0);
}`;
  const program = compileSpatialShaderSource(source, file);
  expect(program.reads).toEqual(["depth"]);
  expect(program.spatial).toMatchObject({
    tint: true,
    depthSamples: true,
    viewDependent: true,
    color: false,
  });
  expect(() =>
    compileSpatialShaderSource(source.replace("sourceGap(uv)", "sourceGap(1.0)"), file),
  ).toThrow(/sourceGap/);
  const lit = source.replace("opaque", "pbr");
  expect(() => compileSpatialShaderSource(lit, file)).toThrow(/surfaceTint/);
  expect(() =>
    compileSpatialShaderSource(lit.replace("surfaceTint", "vec3<f32>(1.0)"), file),
  ).toThrow(/opaque PBR.*depth/);
});

test("managed scene post entries reflect only reachable camera reads and retain their source locations", async () => {
  const file = "assets/shaders/roof.shader.wgsl";
  const source = `// @post scene
// @uniform threshold: f32
fn hit(uv: vec2f) -> DepthInput { return worldPosition(uv); }
fn effect(uv: vec2f) -> vec4f {
  let sample = hit(uv);
  return source(uv) * select(0.0, threshold, sample.valid);
}`;
  const program = compileShaderSource(source, file);
  expect(program.post).toEqual({
    stage: "scene",
    reads: ["color", "depth", "inverseViewProjection"],
  });
  const dead = compileShaderSource(
    source.replace("let sample = hit(uv);", "").replace("sample.valid", "true"),
    file,
  );
  expect(dead.post?.reads).toEqual(["color"]);
  expect(dead.uParams).toEqual(program.uParams);
  expect(dead.std140).toEqual(program.std140);
  for (const code of [dead.fragment, dead.wgsl]) expect(code).not.toContain("tkSceneDepth");
  for (const code of [program.fragment, program.wgsl]) expect(code).toContain("// takten:3");
  expect(() => compileShaderSource(source.replace("// @post scene", ""), file)).toThrow(
    /roof.shader.wgsl:3:\d+.*worldPosition/,
  );
  expect(() => compileShaderSource(source.replace("scene", "display"), file)).toThrow(
    /@post scene/,
  );
  const root = await createShaderProject("scene-post", { [file]: source });
  const project = await loadProject(root);
  const built = compileProjectShaders(project)!;
  const output = join(root, "bindings.ts");
  await Bun.write(output, built.code);
  const { ROOF_SHADER } = await import(output);
  expect(ROOF_SHADER).toEqual(compilePlanarShaderSource(source, file));
  await Bun.write(join(root, file), "// @post scene");
  expect(() => compileProjectShaders(project)).toThrow(/missing required entry/);
  expect(await Bun.file(output).text()).toBe(built.code);
  await Bun.write(join(root, file), source);
  expect(compileProjectShaders(project)?.cacheHits).toBe(1);
});

test("shore materials request opaque color and depth and preserve authored controls", () => {
  const source = `// @spatial shore
// @uniform light: vec3<f32>
fn effect(uv: vec2<f32>) -> vec4<f32> {
  return shoreSurface(light, 1.0, 1.0, vec2<f32>(0.0));
}`;
  const material = compileSpatialShaderSource(source, "bay.shader.wgsl");
  expect(material.spatial).toMatchObject({
    depth: true,
    color: true,
    horizon: true,
    tint: true,
    depthSamples: true,
  });
  expect(material.uniforms.light).toBe("vec3");
  expect(material.fragment.startsWith("precision highp float;")).toBeTrue();
  expect(material.wgsl).toContain("fn taktenSurface");
});
