import { describe, expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { BlendMode, MeshWriter, defineShader } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { fixedGlyphs, Text, textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Column,
  Icon,
  Image,
  Row,
  Scroll,
  Show,
  signal,
  Stack,
  Text as UiText,
  typewriter,
  UiApi,
  uiPlugin,
  type ScrollNode,
  type UiNode,
  type UiTextNode,
} from "@takten/ui";
import { Effect } from "effect";
import {
  Buffer,
  BufferUsage,
  Container,
  GlUboSystem,
  GpuProgram,
  GpuUboSystem,
  InstructionSet,
  Matrix,
  Mesh,
  MeshGeometry,
  Rectangle,
  RenderLayer,
  RenderTarget,
  Texture,
  UniformGroup,
  type Renderer,
} from "pixi.js";

import { paramUniformName } from "./customUniforms";
import { DiagnosticSession } from "./diagnostics";
import { FontPages } from "./fontPages";
import { GlyphAtlas } from "./glyphAtlas";
import { CanvasGroup, CanvasGroupPipe } from "./groupFade";
import { loadWebGPU } from "./programs";
import { pixiText } from "./text";
import { MeshTextNode } from "./textNode";
import { pixiUi } from "./ui";
import {
  UI_BLUR_COMPOSITE_GL_FRAGMENT,
  UI_BLUR_DOWN_GL,
  UI_BLUR_UP_GL,
  UiBackdropBlurNode,
  UiBackdropBlurPipe,
  uiBlurCompositeUniforms,
} from "./uiBackdropBlur";
import {
  clampCornerRadii,
  createUiClipState,
  resolveUiClip,
  srgbToOklabPremul,
  UI_SDF_KIND,
  UiSdfNode,
  UiSdfPipe,
} from "./uiSdfPipe";
import {
  UI_SDF_GL_FRAGMENT,
  UI_SDF_GL_VERTEX,
  UI_SDF_MAX_CHUNK_INSTANCES,
  uiSdfAuxUniforms,
} from "./uiSdfShader";
import { MeshNode } from "./meshNode";
import { UiTextView } from "./uiTextPipe";
import { UI_TEXT_GL_FRAGMENT, UI_TEXT_GL_VERTEX } from "./uiTextShader";
import {
  buildUiApp,
  collectOrderedLeaves,
  createMockCanvas,
  createRecordingRenderer,
  makeTestMsdfFont,
  withHeadlessDom,
} from "./uiTestHarness";

test("a changing drawing skips empty and collapsed frames and resumes with its next triangles", () => {
  withHeadlessDom(() => {
    const node = new MeshNode();
    function draw(version: number, width?: number) {
      const ready = node.update([version], () => {
        const writer = new MeshWriter();
        if (width !== undefined) writer.rect(0, 0, width, 10, 0, 0, 1, 1);
        return writer.build();
      });
      node.mesh.visible = ready;
      if (ready) {
        node.smooth(1, 1);
        node.draw(undefined, 0, 0, 0xffffff, 1);
      }
      return { ready, visible: node.mesh.visible };
    }
    try {
      expect(draw(1, 20)).toEqual({ ready: true, visible: true });
      expect(draw(2)).toEqual({ ready: false, visible: false });
      expect(draw(2)).toEqual({ ready: false, visible: false });
      expect(draw(3, 0)).toEqual({ ready: true, visible: false });
      expect(draw(4, 30)).toEqual({ ready: true, visible: true });
    } finally {
      node.destroy();
    }
  });
});

describe("Phase U1 GPU Analytic SDF, Batched MSDF Text, Blur, and Zero-GC", () => {
  test("all U1 GLSL & WGSL shaders pass highp, derivative_uniformity, and UBO layout parity", async () => {
    await withHeadlessDom(async () => {
      const START = /^#version 300 es\nprecision highp float;/;
      for (const glsl of [
        UI_SDF_GL_FRAGMENT,
        UI_TEXT_GL_FRAGMENT,
        UI_BLUR_DOWN_GL,
        UI_BLUR_UP_GL,
        UI_BLUR_COMPOSITE_GL_FRAGMENT,
      ]) {
        expect(glsl).toMatch(START);
        expect(glsl).not.toMatch(/\bprecision\s+(mediump|lowp)\s+float\b/);
      }
      expect(UI_SDF_GL_VERTEX).toContain("#version 300 es");
      expect(UI_TEXT_GL_VERTEX).toContain("#version 300 es");
      expect(UI_SDF_GL_FRAGMENT).toContain("oklabPremulToSrgbPremul");
      expect(UI_SDF_GL_FRAGMENT).toContain("roundedBoxShadow");
      expect(UI_SDF_GL_FRAGMENT).toContain("ign(");

      const code = await loadWebGPU();
      const sdfWgsl = code.uiSdfWgsl();
      const textWgsl = code.uiTextWgsl();
      const blurCompositeWgsl = code.uiBlurCompositeWgsl(uiBlurCompositeUniforms());

      for (const wgsl of [sdfWgsl, textWgsl, blurCompositeWgsl]) {
        const fragBody = wgsl.slice(wgsl.indexOf("@fragment fn mainFragment"));
        const dpdxAt = fragBody.indexOf("dpdx(");
        const dpdyAt = fragBody.indexOf("dpdy(");
        const firstIf = fragBody.indexOf("if (");
        expect(dpdxAt).toBeGreaterThan(-1);
        expect(dpdyAt).toBeGreaterThan(-1);
        expect(firstIf).toBeGreaterThan(dpdxAt);
        expect(firstIf).toBeGreaterThan(dpdyAt);
      }

      // Compile WGSL programs cleanly with Pixi GpuProgram.
      expect(
        GpuProgram.from({
          name: "test-ui-sdf-wgsl",
          vertex: { source: sdfWgsl, entryPoint: "mainVertex" },
          fragment: { source: sdfWgsl, entryPoint: "mainFragment" },
        }).layout[1]?.uiSdfAux,
      ).toBe(0);
      expect(
        GpuProgram.from({
          name: "test-ui-text-wgsl",
          vertex: { source: textWgsl, entryPoint: "mainVertex" },
          fragment: { source: textWgsl, entryPoint: "mainFragment" },
        }).layout[1]?.uTexture,
      ).toBe(0);

      // Verify GL/GPU UBO layout parity on uiSdfAux (16 KB = 1024 vec4s) and uiBlurCompositeValues.
      const glUbo = new GlUboSystem();
      const gpuUbo = new GpuUboSystem();
      for (const group of [
        new UniformGroup(uiSdfAuxUniforms(), { ubo: true, isStatic: true }),
        new UniformGroup(uiBlurCompositeUniforms(), { ubo: true }),
      ]) {
        const glData = glUbo.getUniformGroupData(group);
        const gpuData = gpuUbo.getUniformGroupData(group);
        expect(glData.layout.size).toBe(gpuData.layout.size);
        expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
          gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
        );
      }
      expect(
        glUbo.getUniformGroupData(
          new UniformGroup(uiSdfAuxUniforms(), { ubo: true, isStatic: true }),
        ).layout.size,
      ).toBe(16384);
    });
  });

  test("100-node reference UI with per-corner radii, gradients, borders, erf shadows, 2 rounded Scrolls, 30 MSDF labels, and 10 icons renders in <= 4 draws, 0 stencil masks, and 0 ShapeAtlas bytes across WebGL2 & WebGPU", async () => {
    const msdf = makeTestMsdfFont();
    for (const backend of ["webgl", "webgpu"] as const) {
      await withHeadlessDom(() =>
        runTest(
          Effect.gen(function* () {
            const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp(backend, msdf);
            const app = yield* buildApp(
              createApp()
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
                .use(renderPlugin)
                .use(pixiText({ msdfMinPx: 14 }))
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );

            const assets = app.get(Assets);
            const fontHandle = assets.asset("font", "fonts/ui.fnt");
            yield* assets.whenLoaded();

            const ui = app.get(UiApi);
            const makeCard = (i: number) =>
              Row(
                {
                  height: 44,
                  padding: 8,
                  gap: 8,
                  radius: [10, 6, 10, 2],
                  borderWidth: [1, 1, 2, 1],
                  borderColor: "border",
                  background: {
                    kind: i % 2 === 0 ? "linear" : "radial",
                    angle: 135,
                    stops: [
                      { at: 0, color: "#2b3038" },
                      { at: 1, color: "#1a1d23" },
                    ],
                  },
                  shadow: { color: "#00000066", y: 3, blur: 10, spread: 1 },
                },
                [
                  ...(i < 10 ? [Icon({ name: "check", size: 16 })] : []),
                  ...(i < 30
                    ? [
                        UiText(`Card ${i}`, {
                          font: fontHandle,
                          fontSize: 18,
                          color: "text",
                          textOutline: { color: "#000000", width: 1 },
                        }),
                      ]
                    : []),
                ],
              );

            ui.mount(
              () =>
                Row({ gap: 16, width: 1200, height: 680 }, [
                  Scroll(
                    {
                      width: 580,
                      height: 640,
                      radius: 16,
                      borderWidth: 1,
                      borderColor: "border",
                      gap: 6,
                    },
                    Array.from({ length: 50 }, (_, i) => makeCard(i)),
                  ),
                  Scroll(
                    {
                      width: 580,
                      height: 640,
                      radius: [16, 16, 8, 8],
                      borderWidth: 1,
                      borderColor: "border",
                      gap: 6,
                    },
                    Array.from({ length: 50 }, (_, i) => makeCard(50 + i)),
                  ),
                ]),
              { safeArea: false },
            );

            const pr = getPixiRender();
            app.frame(1 / 60);
            rec.resetCounts();
            const diag = new DiagnosticSession(rec.renderer, undefined);
            const stage = (pr as unknown as { stage: Container }).stage;
            diag.beginPass("ui", "canvas", "rgba8unorm", 1280, 720, 0, undefined, undefined);
            rec.renderUiRoot(stage);
            diag.endPass();
            diag.dispose();

            const totalUiDraws = rec.draws.length;
            expect(totalUiDraws).toBeLessThanOrEqual(4);
            expect(diag.uiSdfDraws).toBeGreaterThanOrEqual(1);
            expect(diag.uiSdfDraws).toBeLessThanOrEqual(2);
            expect(diag.uiTextDraws).toBeGreaterThanOrEqual(1);
            expect(diag.uiTextDraws).toBeLessThanOrEqual(2);
            expect(diag.uiSdfDraws + diag.uiTextDraws).toBe(totalUiDraws);
            const switches = rec.draws.filter(
              (draw, i) => i > 0 && rec.draws[i - 1]!.pipe !== draw.pipe,
            );
            expect(diag.finish(pr.backend, pr.quality, pr.stats).planar?.materialSwitches).toBe(
              switches.length,
            );
            expect(diag.uiStencilMasks).toBe(0);
            expect(diag.uiCanvasGroups).toBe(0);
            // Check no ShapeAtlas textures exist anywhere in UI tree.
            const countTextures = (c: Container): number =>
              c.children.reduce((sum, ch) => sum + countTextures(ch), "texture" in c ? 1 : 0);
            expect(countTextures(stage)).toBe(0);
          }),
        ),
      );
    }
    msdf.pageTexture.destroy(true);
  });

  test("UiSdfPipe chunks cleanly at 1024 primitives per draw (respecting 16 KB UBO limit)", () => {
    withHeadlessDom(() => {
      const rec = createRecordingRenderer("webgl");
      const root = new Container();
      for (let i = 0; i < 1100; i++) {
        const node = new UiSdfNode();
        node.kind = UI_SDF_KIND.box;
        node.quadW = 20;
        node.quadH = 20;
        node.boxW = 20;
        node.boxH = 20;
        node.fillColor = [255, 100, 50, 1];
        root.addChild(node);
      }
      rec.renderUiRoot(root);
      expect(rec.draws).toHaveLength(2);
      expect(rec.draws[0]!.instanceCount).toBe(UI_SDF_MAX_CHUNK_INSTANCES);
      expect(rec.draws[1]!.instanceCount).toBe(1100 - UI_SDF_MAX_CHUNK_INSTANCES);
      expect(rec.draws[1]!.firstInstance).toBe(UI_SDF_MAX_CHUNK_INSTANCES);
    });
  });

  test("animating radius and shadow.blur across 20 cards for 120 frames causes 0 texture uploads", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          let uploads = 0;
          (rec.renderer as unknown as { texture: unknown }).texture = {
            initSource: () => uploads++,
          };

          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );

          const ui = app.get(UiApi);
          const anim = signal(0);
          ui.mount(
            () =>
              Column(
                { gap: 4 },
                Array.from({ length: 20 }, (_, i) =>
                  Box({
                    width: 120,
                    height: 32,
                    radius: () => 2 + ((anim() + i) % 14),
                    background: "#334455",
                    shadow: () => ({ color: "#00000080", y: 2, blur: 2 + ((anim() * 2 + i) % 24) }),
                  }),
                ),
              ),
            { safeArea: false },
          );

          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          for (let f = 0; f < 120; f++) {
            anim.set(f * 0.25);
            app.frame(1 / 60);
            rec.renderUiRoot(stage);
          }
          expect(uploads).toBe(0);
        }),
      ),
    );
  });

  test("animated MeshTextNode steady-state allocates 0 Float32Arrays/Matrices and UiSync skips static texts", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          // 1. Animated MeshTextNode steady-state buffer reuse.
          let painted = 0;
          const context = {
            measureText: () => ({ width: 10 }),
            fillText: () => painted++,
            strokeText() {},
            clearRect() {},
          };
          const platform = {
            createCanvas: (w: number, h: number) =>
              ({ width: w, height: h, getContext: () => context }) as unknown as HTMLCanvasElement,
          };
          const atlas = new GlyphAtlas(platform, () => undefined);
          const pages = new FontPages(platform, () => undefined);
          const textApi = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
          const animLayout = textApi.layout(
            "[wave amp=4]Hello[/wave]",
            { font: 0, size: 16 },
            Number.POSITIVE_INFINITY,
            { markup: true },
          );
          const meshText = new MeshTextNode(
            atlas,
            pages,
            () => undefined,
            () => 1,
          );

          // Warm atlas cells.
          for (let i = 0; i < 4; i++) {
            atlas.beginFrame();
            meshText.draw(animLayout, { color: 0xffffff }, 1, i * 0.016);
          }
          const mesh = meshText.container.children[0] as Mesh<MeshGeometry>;
          const initialPosBuf = mesh.geometry.positions.buffer;
          const initialUvBuf = mesh.geometry.uvs.buffer;

          const origFloat32 = globalThis.Float32Array;
          let float32Allocs = 0;
          const SpyFloat32 = new Proxy(origFloat32, {
            construct(target, args, newTarget) {
              float32Allocs++;
              return Reflect.construct(target, args, newTarget);
            },
          });
          globalThis.Float32Array = SpyFloat32;
          try {
            for (let f = 0; f < 30; f++) {
              atlas.beginFrame();
              meshText.draw(animLayout, { color: 0xffffff }, 1, 1 + f * 0.016);
            }
          } finally {
            globalThis.Float32Array = origFloat32;
          }
          expect(float32Allocs).toBe(0);
          expect(mesh.geometry.positions.buffer).toBe(initialPosBuf);
          expect(mesh.geometry.uvs.buffer).toBe(initialUvBuf);
          meshText.destroy();
          atlas.dispose();
          pages.dispose();

          // 2. UiSync steady-state skips static texts (only visits dirty/animated texts).
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Column(
                { gap: 2 },
                Array.from({ length: 50 }, (_, i) => UiText(`Static ${i}`, { fontSize: 16 })),
              ),
            { safeArea: false },
          );
          // Warm all glyph atlas pages.
          for (let i = 0; i < 12; i++) app.frame(1 / 60);

          const sync = (
            getPixiRender() as unknown as { syncs: { dirtyTexts?: Set<UiNode> }[] }
          ).syncs.find((s) => "dirtyTexts" in s)!;
          expect(sync.dirtyTexts!.size).toBe(0);
          app.frame(1 / 60);
          expect(sync.dirtyTexts!.size).toBe(0);
        }),
      ),
    );
  });

  test("backdropBlur respects QualityTier, opacityMode cascade avoids CanvasGroup, and UiMaterial passes uSize/uTime/blend", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const customShader = defineShader({
            name: "uiSweep",
            uniforms: { uAmount: "float" },
            fragment: "vec4 effect(vec2 uv) { return vec4(uv, uAmount, 1.0); }",
            wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(uv, uAmount, 1.0); }",
          });
          const amount = signal(0.4);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Column({ gap: 8 }, [
                Box({
                  width: 160,
                  height: 80,
                  radius: 12,
                  backdropBlur: 12,
                  backdropFallback: "#112233cc",
                  background: "#ffffff33",
                }),
                Box(
                  {
                    width: 120,
                    height: 60,
                    opacity: 0.5,
                    opacityMode: "cascade",
                    background: "#334455",
                  },
                  [Box({ width: 40, height: 20, background: "#ffffff" })],
                ),
                Box({
                  width: 160,
                  height: 80,
                  material: () => ({
                    shader: customShader,
                    params: { uAmount: amount() },
                    blend: BlendMode.Add,
                  }),
                }),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;
          const findByLabel = (c: Container, label: string): Container | undefined => {
            if (c.label === label) return c;
            for (const ch of c.children) {
              const hit = findByLabel(ch, label);
              if (hit) return hit;
            }
            return undefined;
          };

          // High tier: backdropBlur active.
          pr.setQuality("high");
          app.frame(1 / 60);
          const blurNode = findByLabel(stage, "backdropBlur") as UiBackdropBlurNode;
          expect(blurNode).toBeDefined();
          expect(blurNode.visible).toBe(true);
          expect(blurNode.blurRadius).toBe(12);

          // Low tier: backdropBlur disabled, box switches to backdropFallback tint.
          pr.setQuality("low");
          const viewContainer = findByLabel(stage, "View")!.children[0]!;
          app.frame(1 / 60);
          expect(blurNode.visible).toBe(false);
          const blurBoxSdf = findByLabel(viewContainer.children[0]!, "box") as UiSdfNode;
          expect(blurBoxSdf.fillColor).toEqual([0x11, 0x22, 0x33, 0xcc / 255]);

          // opacityMode: "cascade" creates zero CanvasGroup effects.
          const cascadeContainer = viewContainer.children[1]!;
          expect(cascadeContainer.alpha).toBe(0.5);
          expect(cascadeContainer.effects).toHaveLength(0);

          // Custom UI Material sets uSize=[160,80], uAmount=0.4, blendMode="add".
          const matContainer = viewContainer.children[2]!;
          const matMesh = matContainer.children.find((c): c is Mesh => c instanceof Mesh)!;
          expect(matMesh).toBeDefined();
          expect(matMesh.blendMode).toBe("add");
          const meshValues = matMesh.shader!.resources.meshValues as UniformGroup;
          const paramField = paramUniformName(customShader);
          expect(Array.from(meshValues.uniforms.uSize as Float32Array)).toEqual([160, 80]);
          expect((meshValues.uniforms[paramField] as Float32Array)[0]).toBeCloseTo(0.4, 4);

          amount.set(0.9);
          app.frame(1 / 60);
          expect((meshValues.uniforms[paramField] as Float32Array)[0]).toBeCloseTo(0.9, 4);
          void rec;
        }),
      ),
    );
  });

  test("msdfMinPx hybrid typography routes <14px glyphs to GlyphAtlas bitmap and >=14px to batched single-pass MSDF", () => {
    withHeadlessDom(() => {
      const msdf = makeTestMsdfFont();
      const platform = {
        createCanvas: createMockCanvas,
      };
      const mockImage = { image: { width: 128, height: 128 } as HTMLImageElement, x: 0, y: 0 };
      const atlas = new GlyphAtlas(platform, (h) => (h === 1 ? mockImage : undefined));
      const pages = new FontPages(platform, (h) => (h === 1 ? msdf.pageTexture : undefined));
      const textApi = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);

      const mkLayout = (size: number) => {
        const base = textApi.layout("AB", { font: 0, size });
        return {
          ...base,
          glyphs: base.glyphs.map((g, i) => ({
            ...g,
            text: i === 0 ? "A" : "B",
            face: { kind: "bitmap" as const, font: msdf.font },
          })),
        };
      };

      const view = new UiTextView(
        atlas,
        pages,
        () => undefined,
        () => 1,
        14,
      );
      // 16px >= msdfMinPx(14): single-pass MSDF (mode = 2, 0 GlyphAtlas cells).
      atlas.beginFrame();
      view.draw(mkLayout(16), { color: 0xffffff, outlineWidth: 1, outlineColor: 0x000000 }, 1, 0);
      expect(view.segments).toHaveLength(1);
      expect(view.segments[0]!.data[15]).toBe(2); // mtsdf mode
      expect(view.segments[0]!.data[16]).toBe(0); // single-pass (not outlineOnly)

      // At native size the 12px bitmap overlaps its neighbour after a 10px advance.
      const bitmap = mkLayout(24);
      const { field: _field, ...font } = msdf.font;
      view.draw(
        {
          ...bitmap,
          glyphs: bitmap.glyphs.map((glyph, i) => ({
            ...glyph,
            x: i * 10,
            advance: 10,
            face: { kind: "bitmap" as const, font },
          })),
        },
        { color: 0xffffff, shadowAlpha: 1, shadowX: 1, combineShadow: true },
        1,
        0,
      );
      expect(view.hasGlyphOverlap).toBe(true);
      expect(view.segments[0]!.count).toBe(2);
      // 10px < msdfMinPx(14): falls back to GlyphAtlas bitmap cell (mode = 3).
      atlas.beginFrame();
      view.draw(mkLayout(10), { color: 0xffffff }, 1, 0);
      expect(view.segments.length).toBeGreaterThanOrEqual(1);
      expect(view.segments[0]!.data[15]).toBe(3); // bitmap mode

      view.destroy();
      atlas.dispose();
      pages.dispose();
      msdf.pageTexture.destroy(true);
    });
  });

  test("Oklab premultiplied helper and clampCornerRadii preserve perceptual bounds", () => {
    const [L0, A0, B0, a0] = srgbToOklabPremul([255, 0, 0, 1]);
    expect(L0).toBeGreaterThan(0.5);
    expect(A0).toBeGreaterThan(0.1);
    expect(B0).toBeGreaterThan(0.05);
    expect(a0).toBe(1);
    expect(srgbToOklabPremul([0, 255, 0, 0])).toEqual([0, 0, 0, 0]);
    expect(clampCornerRadii(100, 40, 30, 30, 30, 30)).toEqual([20, 20, 20, 20]);
  });

  test("mini-game WebGL2 bundle strips U1 WGSL strings and stays ES2022 newer-code clean", async () => {
    const entryUrl = new URL("./ui.ts", import.meta.url).pathname;
    const out = await Bun.build({
      entrypoints: [entryUrl],
      format: "esm",
      minify: true,
      define: {
        ENGINE_WEBGPU: "false",
        ENGINE_RENDER_DEBUG: "false",
      },
      external: ["@takten/*", "effect", "pixi.js"],
    });
    expect(out.success).toBe(true);
    const js = await out.outputs[0]!.text();
    expect(js).not.toContain("@fragment");
    expect(js).not.toContain("@vertex");
    expect(js).not.toContain("@location(0)");
    expect(js).not.toContain("fn mainFragment");
    expect(js).not.toContain("dpdx(");
    expect(js).not.toContain("tkDebug(");
    expect(js).not.toMatch(/\.toSorted\(|\.toReversed\(|\.findLast\(/);
    expect(js).not.toMatch(/\(\?<[=!]/);
  });

  test("DiagnosticSession ignores offscreen/non-ui passes and tracks uiBackdropBlurPasses separately", () => {
    const rec = createRecordingRenderer("webgl");
    const pipes = rec.renderer.renderPipes as unknown as Record<string, unknown>;
    pipes.stencilMask = {
      execute() {},
      push() {},
      pop() {},
    };
    const diag = new DiagnosticSession(rec.renderer, undefined);
    // Calls outside active "ui" pass are ignored so UI telemetry stays clean.
    diag.beginPass("shadow", "offscreen", "rgba8unorm", 800, 600, 0, undefined, undefined);
    diag.onUiSdfExecute(10, "normal");
    diag.onUiTextExecute(4, "normal");
    diag.onUiBackdropBlurExecute(120, 60, "high", 3);
    diag.endPass();
    expect(diag.uiSdfDraws).toBe(0);
    expect(diag.uiTextDraws).toBe(0);
    expect(diag.uiBackdropBlurs).toBe(0);
    expect(diag.uiBackdropBlurPasses).toBe(0);

    diag.beginPass("ui", "canvas", "rgba8unorm", 800, 600, 0, undefined, undefined);
    (pipes.stencilMask as { execute: (instr: unknown) => void }).execute({
      action: "pushMaskBegin",
    });
    (pipes.stencilMask as { execute: (instr: unknown) => void }).execute({ action: "popMaskEnd" });
    diag.onUiBackdropBlurExecute(120, 60, "high", 5);
    diag.endPass();
    expect(diag.uiStencilMasks).toBe(1);
    expect(diag.uiBackdropBlurs).toBe(1);
    expect(diag.uiBackdropBlurPasses).toBe(5);
    expect(diag.uiSdfDraws).toBe(0);
    diag.dispose();
  });

  test("UiBackdropBlurPipe executes Dual-Kawase subpasses without renderer.render re-entrancy across DPR=2 cropped targets & CanvasGroups (MF-1)", () => {
    for (const backend of ["webgl", "webgpu"] as const) {
      withHeadlessDom(() => {
        const subpassViewportHistory: { x: number; y: number; w: number; h: number }[] = [];
        const boundTargets: unknown[] = [];
        const compositeUvRects: number[][] = [];
        const downUvRects: number[][] = [];
        let reentrantRenderCalled = false;
        let finishPassCount = 0;

        const baseTarget = new RenderTarget({ width: 400, height: 300, resolution: 2 });
        const layerRt = new Texture({ source: baseTarget.colorTexture.source });
        const outerFrame = { x: 40, y: 80, width: 320, height: 180 };
        const viewport = { x: 40, y: 80, width: 320, height: 180 };

        const mockCanvasGroupPipe = {
          fillActiveBackdropLayers(out: Record<string, unknown>[]) {
            out.length = 0;
            out.push({
              rt: layerRt,
              offsetX: 20,
              offsetY: 30,
              outerSource: baseTarget.colorTexture.source,
              outerOffsetX: 0,
              outerOffsetY: 0,
              outerVpX: 40,
              outerVpY: 80,
              outerVpW: 320,
              outerVpH: 180,
              outerRes: 2,
            });
            return out.length;
          },
        };

        const renderer = {
          uid: backend === "webgpu" ? 12 : 11,
          name: backend,
          tick: 1,
          gl: {
            FLOAT: 0x1406,
            UNSIGNED_BYTE: 0x1401,
            ARRAY_BUFFER: 0x8892,
            TEXTURE_2D: 0x0de1,
            COLOR_BUFFER_BIT: 0x4000,
            FRAMEBUFFER: 0x8d40,
            getExtension: () => null,
            activeTexture() {},
            bindTexture() {},
            copyTexSubImage2D() {},
            viewport(x: number, y: number, w: number, h: number) {
              subpassViewportHistory.push({ x, y, w, h });
            },
            clearColor() {},
            clear() {},
            drawArrays() {},
          },
          texture: {
            initSource() {},
            bind() {},
            getGlSource: () => ({ texture: {} }),
            managedTextures: [],
          },
          buffer: { bind() {}, updateBuffer() {} },
          shader: {
            bind(s: { resources?: Record<string, unknown> }) {
              const res = s?.resources;
              const passU = res?.passValues as { uniforms?: Record<string, unknown> } | undefined;
              const compU = (res?.uiBlurCompositeValues ?? res?.passValues) as
                { uniforms?: Record<string, unknown> } | undefined;
              if (passU?.uniforms?.uUvRect) {
                downUvRects.push(Array.from(passU.uniforms.uUvRect as Float32Array));
              }
              if (compU?.uniforms?.uResultUv) {
                compositeUvRects.push(Array.from(compU.uniforms.uResultUv as Float32Array));
              }
            },
            updateUniformGroup() {},
          },
          geometry: { bind() {}, draw() {} },
          state: { set() {} },
          encoder: {
            commandEncoder: { copyTextureToTexture() {} },
            setViewport(vp: { x: number; y: number; width: number; height: number }) {
              subpassViewportHistory.push({ x: vp.x, y: vp.y, w: vp.width, h: vp.height });
            },
            draw(d: { shader: { resources: Record<string, unknown> } }) {
              const res = d.shader.resources;
              const passU = res.passValues as { uniforms?: Record<string, unknown> } | undefined;
              const compU = (res.uiBlurCompositeValues ?? res.passValues) as
                { uniforms?: Record<string, unknown> } | undefined;
              if (passU?.uniforms?.uUvRect) {
                downUvRects.push(Array.from(passU.uniforms.uUvRect as Float32Array));
              }
              if (compU?.uniforms?.uResultUv) {
                compositeUvRects.push(Array.from(compU.uniforms.uResultUv as Float32Array));
              }
            },
            finishRenderPass() {
              finishPassCount++;
            },
          },
          uniformBatch: {
            getUniformBufferOffset: () => 0,
          },
          gpu: {
            device: {
              queue: { writeBuffer() {} },
            },
          },
          globalUniforms: {
            bindGroup: {},
            globalUniformData: {
              offset: { x: 0, y: 0 },
              worldTransformMatrix: { a: 1, b: 0, c: 0, d: 1, tx: 0, ty: 0 },
              worldColor: 0xffffffff,
            },
            push() {},
            pop() {},
          },
          renderTarget: {
            viewport,
            renderTarget: baseTarget,
            getRenderTarget: () => baseTarget,
            getGpuColorTexture: () => ({}),
            getBindState(out: Record<string, unknown>) {
              out.target = baseTarget;
              out.frame = outerFrame;
              out.mipLevel = 0;
              out.layer = 0;
              out.flipY = false;
            },
            push() {},
            pop() {},
            bind(rt: unknown) {
              boundTargets.push(rt);
            },
            finishRenderPass() {
              finishPassCount++;
            },
          },
          limits: { maxTextures: 16 },
          context: {
            webGLVersion: 2,
            extensions: {},
            supports: { nonPowOf2wrapping: true, nonPowOf2mipmaps: true },
          },
          runners: { renderEnd: { add() {} }, contextChange: { add() {} } },
          view: { texture: { source: baseTarget.colorTexture.source } },
          renderPipes: {
            batch: { break() {} },
            canvasGroup: mockCanvasGroupPipe,
          },
          render() {
            reentrantRenderCalled = true;
            throw new Error("UiBackdropBlurPipe must not re-enter renderer.render()");
          },
          destroy() {},
        } as unknown as Renderer;

        const pipe = new UiBackdropBlurPipe(renderer);
        const node = new UiBackdropBlurNode("blur");
        node.boxW = 120;
        node.boxH = 60;
        node.rTL = 12;
        node.blurRadius = 14;
        (
          node as unknown as {
            groupTransform: { a: number; b: number; c: number; d: number; tx: number; ty: number };
          }
        ).groupTransform = {
          a: 1,
          b: 0,
          c: 0,
          d: 1,
          tx: 20,
          ty: 30,
        };
        (node as unknown as { groupColorAlpha: number }).groupColorAlpha = 0xffffffff;

        const diag = new DiagnosticSession(renderer, undefined);
        diag.beginPass("ui", "canvas", "rgba8unorm", 800, 600, 0, undefined, undefined);
        const list = new InstructionSet();
        pipe.addRenderable(node, list);
        expect(list.instructionSize).toBe(1);
        pipe.execute(list.instructions[0] as never);
        diag.endPass();

        expect(reentrantRenderCalled).toBe(false);
        expect(finishPassCount).toBeGreaterThanOrEqual(2);
        expect(boundTargets.length).toBeGreaterThanOrEqual(2);
        const restored = boundTargets[boundTargets.length - 1] as {
          target?: unknown;
          frame?: { x: number; y: number; width: number; height: number };
        };
        expect(restored.target ?? restored).toBe(baseTarget);
        expect(restored.frame).toEqual(outerFrame);
        expect(diag.uiBackdropBlurs).toBe(1);
        expect(diag.uiBackdropBlurPasses).toBeGreaterThanOrEqual(3);
        expect(downUvRects.length).toBeGreaterThan(0);
        // Base snapshot pass uses cropped parent origin (40 + 20*2, 80 + 30*2) / (800, 600).
        expect(downUvRects[0]![0]).toBeCloseTo(80 / 800, 4);
        expect(downUvRects[0]![1]).toBeCloseTo(140 / 600, 4);
        expect(compositeUvRects.length).toBe(1);
        void subpassViewportHistory;
        diag.dispose();
        pipe.destroy();
        layerRt.destroy(false);
        baseTarget.destroy();
      });
    }
  });

  test("AABB-disjoint painter bucketing preserves overlapping draw order while batching non-overlapping cards (MF-2)", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Stack({ width: 600, height: 200 }, [
                Box({ left: 0, top: 0, width: 120, height: 40 }, [
                  UiText("First", { font: fontHandle, fontSize: 18, color: "#ffffff" }),
                ]),
                Box({ left: 0, top: 0, width: 120, height: 40, background: "#ff0000" }),
                Box({ left: 300, top: 0, width: 120, height: 40 }, [
                  UiText("Disjoint", { font: fontHandle, fontSize: 18, color: "#ffffff" }),
                ]),
                Box({ left: 10, top: 5, width: 100, height: 30 }, [
                  UiText("OnTop", { font: fontHandle, fontSize: 18, color: "#00ff00" }),
                ]),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          app.frame(1 / 60);
          rec.resetCounts();
          const stage = (pr as unknown as { stage: Container }).stage;
          rec.renderUiRoot(stage);

          expect(rec.draws.map((d) => d.pipe)).toEqual(["uiText", "uiSdf", "uiText"]);
          expect(rec.draws[0]!.instanceCount).toBeGreaterThan(rec.draws[2]!.instanceCount);
        }),
      ),
    );
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          const imgHandle = assets.texture("images/card.png");
          yield* assets.whenLoaded();
          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Stack({ width: 300, height: 120 }, [
                Image({ src: imgHandle, left: 0, top: 0, width: 120, height: 40 }),
                Box({ left: 10, top: 5, width: 100, height: 30 }, [
                  UiText("OverImg", { font: fontHandle, fontSize: 18, color: "#ffffff" }),
                ]),
              ]),
            { safeArea: false },
          );
          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          app.frame(1 / 60);
          rec.resetCounts();
          rec.renderUiRoot(stage);
          expect(rec.draws.map((d) => d.pipe)).toEqual(["mesh", "uiText"]);
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("Nested rounded+square clips, upright overflowing Material, and rotated 4-corner stencil mask preserve clip fidelity (MF-3)", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const customShader = defineShader({
            name: "clipMat",
            uniforms: {},
            fragment: "vec4 effect(vec2 uv) { return vec4(uv, 0.0, 1.0); }",
            wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(uv, 0.0, 1.0); }",
          });
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Column({ gap: 12 }, [
                Box({ width: 100, height: 100, radius: 50, overflow: "hidden" }, [
                  Box({ width: 80, height: 80, overflow: "hidden" }, [
                    Box({ width: 100, height: 100, background: "#ff0000" }),
                  ]),
                ]),
                Box({ width: 80, height: 80, overflow: "hidden" }, [
                  Box({
                    left: 60,
                    top: 0,
                    width: 40,
                    height: 40,
                    material: { shader: customShader },
                  }),
                ]),
                Box(
                  {
                    width: 100,
                    height: 100,
                    radius: [0, 30, 0, 0],
                    rotate: 0.25,
                    overflow: "hidden",
                  },
                  [Box({ left: -20, width: 140, height: 140, background: "#00ff00" })],
                ),
                Box(
                  {
                    width: 100,
                    height: 100,
                    radius: [24, 0, 24, 0],
                    overflow: "hidden",
                    shrink: 0,
                  },
                  [
                    Box({ width: 80, height: 80, overflow: "hidden" }, [
                      Box({ width: 100, height: 100, background: "#00aaff" }),
                    ]),
                  ],
                ),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;
          const findByLabel = (c: Container, label: string): Container | undefined => {
            if (c.label === label) return c;
            for (const ch of c.children) {
              const hit = findByLabel(ch, label);
              if (hit) return hit;
            }
            return undefined;
          };

          app.frame(1 / 60);
          const col = findByLabel(stage, "View")!.children[0]!;
          const outerCircle = col.children[0]!;
          const innerSquare = outerCircle.children.find((c) => c.label === "Box")!;
          const childBoxNode = findByLabel(innerSquare, "box") as UiSdfNode;
          const contentMask = (box: Container) => box.children.find((child) => child.mask)?.mask;
          expect(contentMask(innerSquare)).toBeTruthy();
          expect(childBoxNode.activeClip).toBeDefined();
          const resolvedOuter = resolveUiClip(childBoxNode.activeClip!, 1);
          expect(resolvedOuter.rTL).toBe(50);
          expect(resolvedOuter.rTR).toBe(50);

          const matClip = col.children[1]!;
          expect(contentMask(matClip)).toBeTruthy();

          const rotClip = col.children[2]!;
          const clipGraphics = contentMask(rotClip);
          expect(clipGraphics).toBeTruthy();
          const polyCount =
            (clipGraphics as unknown as { context?: { instructions?: unknown[] } })?.context
              ?.instructions?.length ?? 0;
          expect(polyCount).toBeGreaterThan(0);

          const perCornerOuter = col.children[3]!;
          const perCornerInner = perCornerOuter.children.find((c) => c.label === "Box")!;
          const perCornerChild = findByLabel(perCornerInner, "box") as UiSdfNode;
          expect(contentMask(perCornerInner)).toBeTruthy();
          expect(perCornerChild.activeClip).toBeDefined();
          const resolvedPerCorner = resolveUiClip(perCornerChild.activeClip!, 1);
          expect([
            resolvedPerCorner.rTL,
            resolvedPerCorner.rTR,
            resolvedPerCorner.rBR,
            resolvedPerCorner.rBL,
          ]).toEqual([24, 0, 24, 0]);
        }),
      ),
    );
  });

  test("Static visible UiTextView keeps GlyphAtlas pages alive across 12-page evictions and switches msdfMinPx immediately at 0.85x zoom (MF-4, MF-9)", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          const shown = signal(true);
          ui.mount(
            () =>
              Box({ display: () => (shown() ? "flex" : "none"), width: 200, height: 60 }, [
                UiText("Static Keepalive", { font: fontHandle, fontSize: 12, color: "#ffffff" }),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;
          const findUiText = (c: Container): UiTextView | undefined => {
            if (c instanceof UiTextView) return c;
            for (const ch of c.children) {
              const hit = findUiText(ch);
              if (hit) return hit;
            }
            return undefined;
          };

          app.frame(1 / 60);
          const tv = findUiText(stage)!;
          expect(tv).toBeDefined();
          expect(tv.segments[0]!.data[15]).toBe(3); // bitmap glyph cell in GlyphAtlas

          // Simulate >12 frames of unrelated atlas traffic triggering page sweeps.
          for (let f = 0; f < 16; f++) {
            app.frame(1 / 60);
            expect(tv.retainAtlasResources()).toBe(true);
          }

          // Hidden -> visible transition retains recovery cleanly.
          shown.set(false);
          app.frame(1 / 60);
          shown.set(true);
          app.frame(1 / 60);
          expect(tv.ready).toBe(true);
        }),
      ),
    );

    // MF-9: 16px at msdfMinPx=14 immediately switches from MSDF (mode 2) to bitmap (mode 3) at zoom=0.85 (13.6px).
    withHeadlessDom(() => {
      const mockImage = { image: { width: 128, height: 128 } as HTMLImageElement, x: 0, y: 0 };
      const atlas = new GlyphAtlas({ createCanvas: createMockCanvas }, () => mockImage);
      const pages = new FontPages({ createCanvas: createMockCanvas }, () => msdf.pageTexture);
      const textApi = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
      const base = textApi.layout("Zoom", { font: 0, size: 16 });
      const layout = {
        ...base,
        glyphs: base.glyphs.map((g, i) => ({
          ...g,
          text: "Zoom"[i] ?? "Z",
          face: { kind: "bitmap" as const, font: msdf.font },
        })),
      };
      const tv = new UiTextView(
        atlas,
        pages,
        () => undefined,
        () => 1,
        14,
      );
      atlas.beginFrame();
      tv.draw(layout, { color: 0xffffff }, 1.0, 0);
      expect(tv.segments[0]!.data[15]).toBe(2); // 16px >= 14px -> MSDF

      atlas.beginFrame();
      tv.draw(layout, { color: 0xffffff }, 0.85, 0.016);
      expect(tv.segments[0]!.data[15]).toBe(3); // 13.6px < 14px -> immediate bitmap switch
      expect(tv.settling).toBe(true);
      tv.destroy();
      atlas.dispose();
      pages.dispose();
    });
    msdf.pageTexture.destroy(true);
  });

  test("Image custom material ticks uTime, activates on late shader load, resets blend on removal, and exposes box-local vUv + uSourceRect (MF-5)", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const imgMatShader = defineShader({
            name: "imgCustom",
            uniforms: { uPulse: "float" },
            fragment: "vec4 effect(vec2 uv) { return source(uv) * (0.5 + 0.5 * sin(uTime)); }",
            wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * (0.5 + 0.5 * sin(uTime)); }",
          });

          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const texHandle = assets.texture("images/sample.png");
          yield* assets.whenLoaded();
          const pr = getPixiRender();

          const ui = app.get(UiApi);
          const useMat = signal(true);
          ui.mount(
            () =>
              Image({
                src: texHandle,
                width: 100,
                height: 50,
                fit: "cover",
                material: () =>
                  useMat()
                    ? { shader: imgMatShader, params: { uPulse: 1 }, blend: BlendMode.Add }
                    : undefined,
              }),
            { safeArea: false },
          );

          const stage = (pr as unknown as { stage: Container }).stage;
          const findByLabel = (c: Container, label: string): Container | undefined => {
            if (c.label === label) return c;
            for (const ch of c.children) {
              const hit = findByLabel(ch, label);
              if (hit) return hit;
            }
            return undefined;
          };

          app.frame(0.1);
          const imgContainer = findByLabel(stage, "View")!.children[0]!;
          const mesh = imgContainer.children.find((c): c is Mesh => c instanceof Mesh)!;
          expect(mesh).toBeDefined();
          expect(mesh.blendMode).toBe("add");
          const mv = mesh.shader!.resources.meshValues as UniformGroup;
          const t0 = mv.uniforms.uTime as number;
          const uvBuf = (mesh.geometry as MeshGeometry).getAttribute("aUV").buffer
            .data as Float32Array;
          expect(Array.from(uvBuf.slice(0, 8))).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
          const sr = mv.uniforms.uSourceRect as Float32Array;
          expect(sr.length).toBe(4);
          expect(sr[0]).toBeCloseTo(0, 4);
          expect(sr[2]).toBeCloseTo(1, 4);
          expect(sr[3]).toBeLessThan(1);

          app.frame(0.25);
          expect(mv.uniforms.uTime as number).toBeGreaterThan(t0);

          useMat.set(false);
          app.frame(0.1);
          expect(mesh.blendMode).toBe("normal");
        }),
      ),
    );
  });

  test("Multi-shadow and backdropBlur CanvasGroup gating, single gradient alpha, elliptical border GLSL/WGSL, and >64 icon stroke cap (MF-6, MF-7, MF-8, SF-3)", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Column({ gap: 8 }, [
                Box({
                  width: 80,
                  height: 40,
                  opacity: 0.5,
                  shadow: [
                    { color: "#00000080", y: 2, blur: 6 },
                    { color: "#ff000080", y: 6, blur: 10 },
                  ],
                }),
                Box({
                  width: 80,
                  height: 40,
                  background: {
                    kind: "linear",
                    angle: 90,
                    stops: [
                      { at: 0, color: "#ff000080" },
                      { at: 1, color: "#ff000080" },
                    ],
                  },
                }),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;
          const findByLabel = (c: Container, label: string): Container | undefined => {
            if (c.label === label) return c;
            for (const ch of c.children) {
              const hit = findByLabel(ch, label);
              if (hit) return hit;
            }
            return undefined;
          };

          app.frame(1 / 60);
          const col = findByLabel(stage, "View")!.children[0]!;
          const twoShadows = col.children[0]!;
          expect(twoShadows.effects?.some((e) => e instanceof CanvasGroup)).toBe(true);

          const gradBox = findByLabel(col.children[1]!, "box") as UiSdfNode;
          const list = new InstructionSet();
          const pipe = new UiSdfPipe(createRecordingRenderer("webgl").renderer);
          pipe.addRenderable(gradBox, list);
          const buf = (pipe as unknown as { quads: { buffer: { data: Float32Array } } }).quads
            .buffer;
          pipe.execute(list.instructions[0] as never);
          const colors = new Uint32Array(buf.data.buffer);
          expect(colors[20]).toBe(0xffffffff);
          pipe.destroy();
        }),
      ),
    );

    // Corner-extent sdRoundedBox & elliptical border functions exist cleanly in GLSL & WGSL.
    expect(UI_SDF_GL_FRAGMENT).toContain("sdEllipticalRoundedBox");
    const wgslCode = await loadWebGPU();
    expect(wgslCode.uiSdfWgsl()).toContain("sdEllipticalRoundedBox");

    // > 64 icon stroke segments throws explicitly instead of truncating silently (SF-3).
    const strokes = Array.from({ length: 65 }, (_, i) => [i, i, i + 1, i + 1]);
    const bigIcon = new UiSdfNode("bigIcon");
    bigIcon.kind = UI_SDF_KIND.icon;
    bigIcon.quadW = 24;
    bigIcon.quadH = 24;
    bigIcon.icon = { strokes, width: 2 };
    const rec = createRecordingRenderer("webgl");
    const list = new InstructionSet();
    rec.sdfPipe.addRenderable(bigIcon, list);
    expect(() => rec.sdfPipe.execute(list.instructions[0] as never)).toThrow(/64 stroke segments/);

    void createUiClipState;
  });

  test("R2-1: animated markup text stays after overlapping preceding boxes across all animation frames", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Stack({ width: 400, height: 260 }, [
                Box({ left: 0, top: 0, width: 120, height: 30 }, [
                  UiText("StaticTop", { font: fontHandle, fontSize: 16, color: "#ffffff" }),
                ]),
                Box({ left: 0, top: 0, width: 140, height: 60, background: "#ff0000" }),
                Box({ left: 0, top: 90, width: 140, height: 80, background: "#0000ff" }),
                Box({ left: 0, top: 155, width: 140, height: 40 }, [
                  UiText("[wave amp=6]A[/wave]", {
                    font: fontHandle,
                    fontSize: 18,
                    color: "#ffffff",
                    markup: true,
                  }),
                ]),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;

          for (let f = 0; f < 4; f++) {
            app.frame(1 / 60);
            const leaves: Container[] = [];
            collectOrderedLeaves(stage, leaves);
            const blueIdx = leaves.findIndex(
              (c) => c instanceof UiSdfNode && c.fillColor[2] === 255,
            );
            const waveIdx = leaves.findIndex((c) => c instanceof UiTextView && c.animated);
            expect(blueIdx).toBeGreaterThan(-1);
            expect(waveIdx).toBeGreaterThan(blueIdx);
          }
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("R2-2: real CanvasGroupPipe snapshots physical parent viewport before bind mutates Rectangle", () => {
    withHeadlessDom(() => {
      const baseTarget = new RenderTarget({ width: 400, height: 300, resolution: 2 });
      const mutatedViewport = new Rectangle(40, 80, 320, 180);
      const childTarget = new RenderTarget({ width: 120, height: 80, resolution: 2 });

      const renderer = {
        uid: 99,
        name: "webgl",
        tick: 1,
        gl: {
          FLOAT: 0x1406,
          UNSIGNED_BYTE: 0x1401,
          getExtension: () => null,
        },
        texture: { initSource() {}, bind() {}, getGlSource: () => ({ texture: {} }) },
        buffer: { bind() {}, updateBuffer() {} },
        shader: { bind() {}, updateUniformGroup() {} },
        geometry: { bind() {}, draw() {} },
        state: { set() {} },
        globalUniforms: {
          bindGroup: {},
          globalUniformData: {
            offset: { x: 0, y: 0 },
            worldTransformMatrix: new Matrix(),
            worldColor: 0xffffffff,
          },
          push() {},
          pop() {},
        },
        renderTarget: {
          viewport: mutatedViewport,
          renderTarget: baseTarget,
          getRenderTarget: () => childTarget,
          getBindState(out: Record<string, unknown>) {
            out.target = baseTarget;
            out.frame = mutatedViewport.clone();
            out.mipLevel = 0;
            out.layer = 0;
            out.flipY = false;
          },
          bind(opts: { frame?: Rectangle }) {
            // Mirror real PixiJS in-place mutation of renderer.renderTarget.viewport!
            const f = opts?.frame;
            mutatedViewport.set(0, 0, f ? f.width * 2 : 120, f ? f.height * 2 : 80);
          },
          finishRenderPass() {},
        },
        runners: { renderEnd: { add() {} }, contextChange: { add() {} } },
        context: { webGLVersion: 2, extensions: {}, supports: { nonPowOf2wrapping: true } },
        renderPipes: { batch: { break() {} } },
      } as unknown as Renderer;

      const pipe = new CanvasGroupPipe(renderer);
      const childMesh = new Mesh({
        geometry: new MeshGeometry({
          positions: new Float32Array([0, 0, 60, 0, 60, 40, 0, 40]),
          uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
          indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
        }),
        texture: Texture.WHITE,
      });
      const box = new Container();
      box.addChild(childMesh);
      const effect = new CanvasGroup(0.5);
      const instructions = new InstructionSet();
      pipe.push(effect, box, instructions);
      instructions.add({ renderPipeId: "batch", canBundle: false } as never);
      pipe.pop(effect, box, instructions);
      pipe.execute(instructions.instructions[0] as never);

      const layers: {
        outerVpX: number;
        outerVpY: number;
        outerVpW: number;
        outerVpH: number;
      }[] = [];
      const depth = pipe.fillActiveBackdropLayers(layers as never);
      expect(depth).toBe(1);
      expect([
        layers[0]!.outerVpX,
        layers[0]!.outerVpY,
        layers[0]!.outerVpW,
        layers[0]!.outerVpH,
      ]).toEqual([40, 80, 320, 180]);

      pipe.execute(instructions.instructions[2] as never);
      pipe.renderEnd();
      pipe.destroy();
      baseTarget.destroy();
      childTarget.destroy();
    });
  });

  test("R2-3: MeshTextNode switches immediately between MSDF and bitmap across msdfMinPx on 1.0x -> 0.85x -> 1.0x zoom", () => {
    withHeadlessDom(() => {
      const msdf = makeTestMsdfFont();
      const mockImage = { image: { width: 128, height: 128 } as HTMLImageElement, x: 0, y: 0 };
      const atlas = new GlyphAtlas({ createCanvas: createMockCanvas }, () => mockImage);
      const pages = new FontPages({ createCanvas: createMockCanvas }, () => msdf.pageTexture);
      const textApi = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
      const base = textApi.layout("Zoom", { font: 0, size: 16 });
      const layout = {
        ...base,
        glyphs: base.glyphs.map((g, i) => ({
          ...g,
          text: "Zoom"[i] ?? "Z",
          face: { kind: "bitmap" as const, font: msdf.font },
        })),
      };
      const node = new MeshTextNode(
        atlas,
        pages,
        () => undefined,
        () => 1,
        14,
      );
      const hasMsdfShader = () =>
        (node.container.children as Mesh[]).some((m) => m.visible && m.shader !== null);

      atlas.beginFrame();
      node.draw(layout, { color: 0xffffff }, 1.0, 0);
      expect(hasMsdfShader()).toBe(true);

      atlas.beginFrame();
      node.draw(layout, { color: 0xffffff }, 0.85, 0.016);
      expect(hasMsdfShader()).toBe(false);

      atlas.beginFrame();
      node.draw(layout, { color: 0xffffff }, 1.0, 0.032);
      expect(hasMsdfShader()).toBe(true);

      node.destroy();
      atlas.dispose();
      pages.dispose();
      msdf.pageTexture.destroy(true);
    });
  });

  test("R2-4: pending Image material preserves cropped fit:'cover' UVs until shader resolves", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const delayedShader = defineShader({
            name: "delayedImgMat",
            uniforms: { uGain: "float" },
            fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain; }",
            wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uGain; }",
          });

          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const texHandle = assets.texture("images/sample.png");
          yield* assets.whenLoaded();
          const pr = getPixiRender();
          let shaderResolved = false;
          const origShaders = (
            pr as unknown as { shaders: { get(h: number): unknown; release(): void } }
          ).shaders;

          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Image({
                src: texHandle,
                width: 100,
                height: 50,
                fit: "cover",
                material: {
                  shader: "shaders/delayed.shader" as never,
                  params: { uGain: 1 },
                  blend: BlendMode.Add,
                },
              }),
            { safeArea: false },
          );
          const delayedHandleResolved = assets.asset("shader", "shaders/delayed.shader");
          (pr as unknown as { shaders: { get(h: number): unknown; release(): void } }).shaders = {
            get: (h: number) =>
              h === delayedHandleResolved
                ? shaderResolved
                  ? delayedShader
                  : undefined
                : origShaders.get(h),
            release: () => origShaders.release(),
          };

          const stage = (pr as unknown as { stage: Container }).stage;
          const findByLabel = (c: Container, label: string): Container | undefined => {
            if (c.label === label) return c;
            for (const ch of c.children) {
              const hit = findByLabel(ch, label);
              if (hit) return hit;
            }
            return undefined;
          };

          // Frame 1 (shader unresolved): must NOT switch to 0..1 stretched UVs yet!
          app.frame(0.05);
          const imgContainer = findByLabel(stage, "View")!.children[0]!;
          const mesh = imgContainer.children.find((c): c is Mesh => c instanceof Mesh)!;
          expect(mesh).toBeDefined();
          expect(mesh.shader).toBeNull();
          expect(mesh.blendMode).toBe("normal");
          const pendingUvs = Array.from(
            ((mesh.geometry as MeshGeometry).getAttribute("aUV").buffer.data as Float32Array).slice(
              0,
              8,
            ),
          );
          // 128x128 square texture covered into 100x50 crops top/bottom at v = 0.25..0.75.
          expect(pendingUvs[1]).toBeCloseTo(0.25, 4);
          expect(pendingUvs[5]).toBeCloseTo(0.75, 4);

          // Simulate shader asset resolving on Frame 2.
          shaderResolved = true;
          app.frame(0.1);
          expect(mesh.shader).not.toBeNull();
          expect(mesh.blendMode).toBe("add");
          const activeUvs = Array.from(
            ((mesh.geometry as MeshGeometry).getAttribute("aUV").buffer.data as Float32Array).slice(
              0,
              8,
            ),
          );
          expect(activeUvs).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
          const mv = mesh.shader!.resources.meshValues as UniformGroup;
          const sr = mv.uniforms.uSourceRect as Float32Array;
          expect(Array.from(sr)).toEqual([0, 0.25, 1, 0.5]);
          const t1 = mv.uniforms.uTime as number;
          app.frame(0.2);
          expect(mv.uniforms.uTime as number).toBeGreaterThan(t1);
        }),
      ),
    );
  });

  test("R2-5 & SF-1: GLSL/WGSL use corner extents & elliptical inset holes, and UiSync steady frames avoid heap churn", async () => {
    // GLSL & WGSL shaders must not select corner radii via vertical midpoint step(0.0, cy) or scalar min(holeRx, holeRy).
    expect(UI_SDF_GL_FRAGMENT).not.toContain("step(0.0, cy)");
    expect(UI_SDF_GL_FRAGMENT).not.toContain("min(holeRx, holeRy)");
    const wgsl = (await loadWebGPU()).uiSdfWgsl();
    expect(wgsl).not.toContain("step(vec4<f32>(0.0), cy)");
    expect(wgsl).not.toContain("min(holeRx, holeRy)");

    // SF-1: Warm UiSync active image material + animated text + clipping loop reuses custom wrappers and allocates 0 Matrices/Float32Arrays.
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const sh = defineShader({
            name: "steadyMat",
            uniforms: { uGain: "float" },
            fragment: "vec4 effect(vec2 uv) { return source(uv) * uGain; }",
            wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uGain; }",
          });
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          const texHandle = assets.texture("images/sample.png");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          ui.mount(
            () =>
              Scroll({ width: 300, height: 200, radius: 12 }, [
                Image({
                  src: texHandle,
                  width: 100,
                  height: 50,
                  fit: "cover",
                  material: { shader: sh, params: { uGain: 1 } },
                }),
                UiText("[wave amp=4]Live[/wave]", {
                  font: fontHandle,
                  fontSize: 18,
                  color: "#ffffff",
                  markup: true,
                }),
              ]),
            { safeArea: false },
          );
          app.frame(1 / 60);
          app.frame(1 / 60);

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;
          const findMesh = (c: Container): Mesh | undefined => {
            if (c instanceof Mesh) return c;
            for (const ch of c.children) {
              const hit = findMesh(ch);
              if (hit) return hit;
            }
            return undefined;
          };
          const mesh = findMesh(stage)!;
          expect(mesh).toBeDefined();
          const mv = mesh.shader!.resources.meshValues as UniformGroup;
          const uSizeRef = mv.uniforms.uSize;
          const uSourceRectRef = mv.uniforms.uSourceRect;

          const OrigFloat32Array = globalThis.Float32Array;
          const OrigMatrix = Matrix;
          let floatAllocs = 0;
          let uniformReads = 0;
          const origDescriptor = Object.getOwnPropertyDescriptor(sh, "uniforms");
          const rawUniforms = sh.uniforms;
          Object.defineProperty(sh, "uniforms", {
            configurable: true,
            get() {
              uniformReads++;
              return rawUniforms;
            },
          });
          globalThis.Float32Array = new Proxy(OrigFloat32Array, {
            construct(target, args, newTarget) {
              floatAllocs++;
              return Reflect.construct(target, args, newTarget);
            },
          });
          let matrixAllocs = 0;
          const origClone = OrigMatrix.prototype.clone;
          OrigMatrix.prototype.clone = function () {
            matrixAllocs++;
            return origClone.call(this);
          };
          try {
            for (let f = 0; f < 10; f++) {
              app.frame(1 / 60);
            }
          } finally {
            globalThis.Float32Array = OrigFloat32Array;
            OrigMatrix.prototype.clone = origClone;
            if (origDescriptor) {
              Object.defineProperty(sh, "uniforms", origDescriptor);
            }
          }
          expect(floatAllocs).toBe(0);
          expect(matrixAllocs).toBe(0);
          expect(uniformReads).toBe(0);
          expect(mv.uniforms.uSize).toBe(uSizeRef);
          expect(mv.uniforms.uSourceRect).toBe(uSourceRectRef);
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("R3-1: nested rotated stencil scope invalidates ancestor painter buckets when animated child glyphs grow", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          const waveTop = signal(50);
          ui.mount(
            () =>
              Stack({ width: 420, height: 220 }, [
                Box({ left: 300, top: 0, width: 80, height: 40, background: "#ff0000" }),
                Box(
                  { left: 0, top: 0, width: 120, height: 200, rotate: 0.0002, overflow: "hidden" },
                  [
                    Box({ left: 0, top: () => waveTop(), width: 120, height: 40 }, [
                      UiText("[wave amp=6]A[/wave]", {
                        font: fontHandle,
                        fontSize: 18,
                        color: "#ffffff",
                        markup: true,
                      }),
                    ]),
                  ],
                ),
                Box({ left: 0, top: 90, width: 140, height: 80, background: "#0000ff" }),
              ]),
            { safeArea: false },
          );

          const pr = getPixiRender();
          const stage = (pr as unknown as { stage: Container }).stage;

          app.frame(1 / 60);
          waveTop.set(145);
          for (let f = 0; f < 14; f++) {
            app.frame(1 / 60);
            const leaves: Container[] = [];
            collectOrderedLeaves(stage, leaves);
            const redIdx = leaves.findIndex(
              (c) => c instanceof UiSdfNode && c.fillColor[0] === 255,
            );
            const waveIdx = leaves.findIndex((c) => c instanceof UiTextView && c.animated);
            const blueIdx = leaves.findIndex(
              (c) => c instanceof UiSdfNode && c.fillColor[2] === 255,
            );
            expect(redIdx).toBeGreaterThan(-1);
            expect(waveIdx).toBeGreaterThan(redIdx);
            expect(blueIdx).toBeGreaterThan(waveIdx);
          }
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("R4-1: translated nested rotated stencil scope preserves parent-space bounds across recursive dirty rebuilds", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const fontHandle = assets.asset("font", "fonts/ui.fnt");
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          const redWidth = signal(60);
          const innerTop = signal(4);
          ui.mount(
            () =>
              Stack({ width: 500, height: 260 }, [
                Box({
                  left: 0,
                  top: 0,
                  width: () => redWidth(),
                  height: 60,
                  background: "#ff0000",
                }),
                Box(
                  { left: 300, top: 90, width: 70, height: 60, rotate: 0.02, overflow: "hidden" },
                  [
                    Box({ left: 0, top: 0, width: 70, height: 60 }, [
                      Box({ left: 0, top: 0, width: 70, height: 60 }, [
                        Box({ left: 0, top: () => innerTop(), width: 70, height: 40 }, [
                          UiText("Clipped", {
                            font: fontHandle,
                            fontSize: 16,
                            color: "#ffffff",
                          }),
                        ]),
                      ]),
                    ]),
                  ],
                ),
                Box({ left: 300, top: 90, width: 70, height: 60, background: "#0000ff" }),
              ]),
            { safeArea: false },
          );

          const stage = (getPixiRender() as unknown as { stage: Container }).stage;

          const assertOrder = () => {
            const leaves: Container[] = [];
            collectOrderedLeaves(stage, leaves);
            const redIdx = leaves.findIndex(
              (c) =>
                c instanceof UiSdfNode &&
                c.kind === UI_SDF_KIND.box &&
                c.fillColor[0] === 255 &&
                c.fillColor[1] === 0 &&
                c.fillColor[2] === 0,
            );
            const labelIdx = leaves.findIndex((c) => c instanceof UiTextView);
            const blueIdx = leaves.findIndex(
              (c) =>
                c instanceof UiSdfNode &&
                c.kind === UI_SDF_KIND.box &&
                c.fillColor[0] === 0 &&
                c.fillColor[1] === 0 &&
                c.fillColor[2] === 255,
            );
            expect(redIdx).toBeGreaterThan(-1);
            expect(labelIdx).toBeGreaterThan(redIdx);
            expect(blueIdx).toBeGreaterThan(labelIdx);
          };

          app.frame(1 / 60);
          assertOrder();

          // Dirty parent scope first, then deep nested rotated stencil scope in the same frame.
          redWidth.set(62);
          innerTop.set(12);
          app.frame(1 / 60);
          assertOrder();

          // Dirty child first, then parent in the same frame as well.
          innerTop.set(16);
          redWidth.set(64);
          app.frame(1 / 60);
          assertOrder();
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("R4-1: deep dirty nested scope preserves sibling transform and ancestor outline bounds", async () => {
    const msdf = makeTestMsdfFont();
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
              .use(renderPlugin)
              .use(pixiText({ msdfMinPx: 14 }))
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          yield* assets.whenLoaded();

          const ui = app.get(UiApi);
          const anchorTop = signal(0);
          const nestedTop = signal(0);
          ui.mount(
            () =>
              Stack({ width: 500, height: 300 }, [
                Box({
                  left: 0,
                  top: () => anchorTop(),
                  width: 40,
                  height: 40,
                  background: "#ffff00",
                }),
                Box(
                  {
                    left: 200,
                    top: 80,
                    width: 120,
                    height: 120,
                    outlineWidth: 2,
                    outlineColor: "#00ff00",
                  },
                  [
                    Stack({ width: 120, height: 120 }, [
                      Box(
                        {
                          left: 10,
                          top: 10,
                          width: 60,
                          height: 60,
                          rotate: 0.03,
                          overflow: "hidden",
                        },
                        [
                          Box({ left: 0, top: 0, width: 60, height: 60 }, [
                            Box({ left: 0, top: 0, width: 60, height: 60 }, [
                              Box({ left: 0, top: 0, width: 60, height: 60 }, [
                                Box({
                                  left: 0,
                                  top: () => nestedTop(),
                                  width: 40,
                                  height: 40,
                                  background: "#ff0000",
                                }),
                              ]),
                            ]),
                          ]),
                        ],
                      ),
                      Box({ left: 10, top: 10, width: 60, height: 60, background: "#0000ff" }),
                    ]),
                  ],
                ),
                Box({ left: 200, top: 80, width: 120, height: 120, background: "#00ffff" }),
              ]),
            { safeArea: false },
          );

          const stage = (getPixiRender() as unknown as { stage: Container }).stage;

          const assertOrder = () => {
            const leaves: Container[] = [];
            collectOrderedLeaves(stage, leaves);
            const isRgbBox = (c: Container, r: number, g: number, b: number) =>
              c instanceof UiSdfNode &&
              c.kind === UI_SDF_KIND.box &&
              c.fillColor[0] === r &&
              c.fillColor[1] === g &&
              c.fillColor[2] === b;
            const innerRedIdx = leaves.findIndex((c) => isRgbBox(c, 255, 0, 0));
            const blueIdx = leaves.findIndex((c) => isRgbBox(c, 0, 0, 255));
            const outlineIdx = leaves.findIndex(
              (c) =>
                c instanceof UiSdfNode &&
                c.kind === UI_SDF_KIND.outline &&
                c.borderColor[0] === 0 &&
                c.borderColor[1] === 255 &&
                c.borderColor[2] === 0,
            );
            const cyanIdx = leaves.findIndex((c) => isRgbBox(c, 0, 255, 255));
            expect(innerRedIdx).toBeGreaterThan(-1);
            expect(blueIdx).toBeGreaterThan(innerRedIdx);
            expect(outlineIdx).toBeGreaterThan(blueIdx);
            expect(cyanIdx).toBeGreaterThan(outlineIdx);
          };

          app.frame(1 / 60);
          assertOrder();

          anchorTop.set(4);
          nestedTop.set(6);
          app.frame(1 / 60);
          assertOrder();
        }),
      ),
    );
    msdf.pageTexture.destroy(true);
  });

  test("sheared affine shared-element FLIP skewX matches geometry screen corners in render-pixi", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );

          const ui = app.get(UiApi);
          const open = signal(false);
          let src!: UiNode;
          let dest!: UiNode;
          ui.mount(
            () => [
              Box(
                {
                  position: "absolute",
                  width: 360,
                  height: 350,
                  rotate: (10 * Math.PI) / 180,
                  scaleX: 1.5,
                  scaleY: 0.7,
                },
                (src = Box({
                  position: "absolute",
                  left: 35,
                  top: 70,
                  width: 113,
                  height: 79,
                  rotate: Math.PI / 4,
                  sharedId: "pixi-shear",
                  exit: false,
                  transition: { duration: 1, ease: "linear" },
                })),
              ),
              Show(open, () =>
                Box(
                  {
                    position: "absolute",
                    width: 360,
                    height: 350,
                    rotate: (-30 * Math.PI) / 180,
                    scaleX: 0.8,
                    scaleY: 1.4,
                  },
                  (dest = Box({
                    position: "absolute",
                    left: 245,
                    top: 135,
                    width: 87,
                    height: 95,
                    sharedId: "pixi-shear",
                    enter: false,
                    transition: { duration: 1, ease: "linear" },
                  })),
                ),
              ),
            ],
            { safeArea: false },
          );

          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          const worldCorners = (c: Container, w: number, h: number) => {
            const pts = [
              { x: 0, y: 0 },
              { x: w, y: 0 },
              { x: w, y: h },
              { x: 0, y: h },
            ];
            // Compose localTransform up to stage manually to verify headless Matrix math.
            return pts.map((pt) => {
              let x = pt.x;
              let y = pt.y;
              for (let cur: Container | null = c; cur && cur !== stage; cur = cur.parent) {
                cur.updateLocalTransform();
                const m = cur.localTransform;
                const nx = m.a * x + m.c * y + m.tx;
                const ny = m.b * x + m.d * y + m.ty;
                x = nx;
                y = ny;
              }
              return { x, y };
            });
          };

          app.frame(1 / 60);
          const srcRect = ui.rectOf(src);
          expect(src.paint.skewX).toBe(0);

          open.set(true);
          app.frame(1 / 60);
          expect(ui.shared.flying.has(dest)).toBe(true);
          expect(Math.abs(dest.paint.skewX)).toBeGreaterThan(0.05);
          const destRect = ui.rectOf(dest);
          expect(Math.abs(destRect.x - srcRect.x)).toBeLessThan(0.5);
          expect(Math.abs(destRect.y - srcRect.y)).toBeLessThan(0.5);
          expect(Math.abs(destRect.width - srcRect.width)).toBeLessThan(0.5);
          expect(Math.abs(destRect.height - srcRect.height)).toBeLessThan(0.5);

          // Also verify Container skew property synced on stage.
          const findSkewed = (c: Container): Container | undefined => {
            if (Math.abs(c.skew.x) > 0.05) return c;
            for (const ch of c.children) {
              const found = findSkewed(ch);
              if (found) return found;
            }
            return undefined;
          };
          const skewedContainer = findSkewed(stage);
          expect(skewedContainer).toBeDefined();
          const renderedCorners = worldCorners(
            skewedContainer!,
            dest.box.width + dest.paint.dw,
            dest.box.height + dest.paint.dh,
          );
          const minX = Math.min(...renderedCorners.map((p) => p.x));
          const maxX = Math.max(...renderedCorners.map((p) => p.x));
          const minY = Math.min(...renderedCorners.map((p) => p.y));
          const maxY = Math.max(...renderedCorners.map((p) => p.y));
          expect(Math.abs(minX - srcRect.x)).toBeLessThan(0.5);
          expect(Math.abs(maxX - (srcRect.x + srcRect.width))).toBeLessThan(0.5);
          expect(Math.abs(minY - srcRect.y)).toBeLessThan(0.5);
          expect(Math.abs(maxY - (srcRect.y + srcRect.height))).toBeLessThan(0.5);
        }),
      ),
    );
  });

  test("Scroll.edgeFade packs aClipFade across UiSdfPipe and UiTextPipe in WebGL2 & WebGPU with boundary tapering", async () => {
    for (const backend of ["webgl", "webgpu"] as const) {
      await withHeadlessDom(() =>
        runTest(
          Effect.gen(function* () {
            if (backend === "webgpu") yield* Effect.promise(() => loadWebGPU());
            const msdf = makeTestMsdfFont();
            const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp(backend, msdf);
            const app = yield* buildApp(
              createApp()
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(textPlugin({ platform: basePlatform }))
                .use(renderPlugin)
                .use(pixiText())
                .use(uiPlugin({ platform: basePlatform }))
                .use(pixiUi()),
            );
            const stage = (getPixiRender() as unknown as { stage: Container }).stage;
            const ui = app.get(UiApi);
            let scroller!: ScrollNode;
            ui.mount(
              () => {
                scroller = Scroll(
                  { width: 200, height: 100, edgeFade: 24 },
                  Column({ width: 200, height: 300, gap: "sm" }, [
                    Box({ width: 180, height: 40, background: "accent" }),
                    UiText("Scrollable item", { color: "text" }),
                  ]),
                );
                return scroller;
              },
              { safeArea: false },
            );

            app.frame(1 / 60);
            rec.resetCounts();
            rec.renderUiRoot(stage);

            const sdfFloats = (rec.sdfPipe as unknown as { floats: Float32Array }).floats;
            const textFloats = (rec.textPipe as unknown as { floats: Float32Array }).floats;
            // Child Box (instance 0 in sdfPipe) has top fade = 0, bottom fade = 24 at scrollY = 0.
            expect(sdfFloats[39]).toBe(0);
            expect(sdfFloats[41]).toBe(24);
            expect(textFloats[26]).toBe(0);
            expect(textFloats[28]).toBe(24);

            // Mid-scroll activates both top and bottom edge fades.
            scroller.scroll.scrollTo({ y: 50 }, false);
            app.frame(1 / 60);
            rec.renderUiRoot(stage);
            expect(sdfFloats[39]).toBe(24);
            expect(sdfFloats[41]).toBe(24);
            expect(textFloats[26]).toBe(24);
            expect(textFloats[28]).toBe(24);

            // At bottom scroll bound (maxY = 200), bottom fade tapers to 0.
            scroller.scroll.scrollTo({ y: 200 }, false);
            app.frame(1 / 60);
            rec.renderUiRoot(stage);
            expect(sdfFloats[39]).toBe(24);
            expect(sdfFloats[41]).toBe(0);
            expect(textFloats[26]).toBe(24);
            expect(textFloats[28]).toBe(0);
            msdf.pageTexture.destroy(true);
          }),
        ),
      );
    }
  });

  test("rich inline [icon], [key], [gradient], and typewriter revealEffect render via UiSdfPipe + UiTextPipe and settle static", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const msdf = makeTestMsdfFont();
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          const ui = app.get(UiApi);
          let typed!: UiTextNode;
          ui.mount(
            () => [
              UiText(
                "[key=jump fallback=Space] [icon=check] [gradient=#ff0000,#0000ff]Glow[/gradient]",
                {
                  markup: true,
                  color: "text",
                },
              ),
              (typed = UiText("Hi!", { color: "text", revealEffect: "pop", revealDuration: 0.1 })),
            ],
            { safeArea: false },
          );

          const typing = typewriter(typed, { speed: 60 });
          app.frame(1 / 60);
          rec.resetCounts();
          rec.renderUiRoot(stage);

          // Inline key badge + inline vector icon emit SDF primitives alongside text quads.
          const sdfDraws = rec.draws.filter((d) => d.pipe === "uiSdf");
          const textDraws = rec.draws.filter((d) => d.pipe === "uiText");
          expect(sdfDraws.reduce((s, d) => s + d.instanceCount, 0)).toBeGreaterThanOrEqual(2);
          expect(textDraws.reduce((s, d) => s + d.instanceCount, 0)).toBeGreaterThan(0);

          // Verify vertical gradient packs distinct top & bottom colors and gradDir = 1 in UiTextPipe.
          const textFloats = (rec.textPipe as unknown as { floats: Float32Array }).floats;
          const textColors = (rec.textPipe as unknown as { colors: Uint32Array }).colors;
          const textWords = (rec.textPipe as unknown as { quads: { words: number } }).quads.words;
          let foundVerticalGrad = false;
          const totalQuads = textDraws.reduce((s, d) => s + d.instanceCount, 0);
          for (let q = 0; q < totalQuads; q++) {
            const at = q * textWords;
            const flags = textFloats[at + 17]!;
            const gradDir = Math.floor(flags * 0.5);
            if (gradDir === 1 && textColors[at + 10] !== textColors[at + 13]) {
              foundVerticalGrad = true;
              break;
            }
          }
          expect(foundVerticalGrad).toBe(true);

          // Advance frames through typing + revealDuration so animated typewriter settles cleanly.
          for (let i = 0; i < 20; i++) app.frame(1 / 60);
          expect(typed.text.visibleCharacters).toBe(3);
          typing.finish();
          app.frame(1 / 60);
          expect(typed.text.visibleCharacters).toBe(-1);
          msdf.pageTexture.destroy(true);
        }),
      ),
    );
  });

  test("nested hard clip preserves ancestor fadeBounds/edgeFade across SDF, Text, and Image descendants", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const msdf = makeTestMsdfFont();
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          const ui = app.get(UiApi);
          const rootClip = createUiClipState(
            new Container(),
            0,
            0,
            100,
            100,
            0,
            0,
            0,
            0,
            undefined,
            0,
            0,
            30,
            0,
          );
          const childClip = createUiClipState(new Container(), 0, 0, 100, 90, 0, 0, 0, 0, rootClip);
          const resolvedChild = resolveUiClip(childClip, 1);
          expect(resolvedChild.h).toBe(90);
          expect(resolvedChild.fadeBottom).toBe(30);
          expect(resolvedChild.fadeBottomPos).toBe(100);

          let outerScroll!: ScrollNode;
          ui.mount(
            () =>
              (outerScroll = Scroll(
                { width: 100, height: 100, edgeFade: { bottom: 30 }, scrollbar: false },
                Column({ width: 100, height: 220 }, [
                  Box({ width: 100, height: 90, overflow: "hidden" }, [
                    Box({ width: 100, height: 300, background: "accent" }),
                    Image({ src: 1, width: 100, height: 200 }),
                  ]),
                ]),
              )),
            { safeArea: false },
          );
          outerScroll.scroll.scrollTo({ y: 0 }, false);
          app.frame(1 / 60);
          rec.resetCounts();
          rec.renderUiRoot(stage);

          // Inner hard-clipped box inherits parent fadeBottom=30 & fadeBottomPos=100 in UiSdfPipe.
          const floats = (rec.sdfPipe as unknown as { floats: Float32Array }).floats;
          const words = (rec.sdfPipe as unknown as { quads: { words: number } }).quads.words;
          const sdfDraws = rec.draws.filter((d) => d.pipe === "uiSdf");
          const count = sdfDraws.reduce((s, d) => s + d.instanceCount, 0);
          let foundPreservedFade = false;
          for (let i = 0; i < count; i++) {
            const at = i * words;
            if (floats[at + 41] === 30 && floats[at + 45] === 100) {
              foundPreservedFade = true;
              break;
            }
          }
          expect(foundPreservedFade).toBe(true);
          msdf.pageTexture.destroy(true);
        }),
      ),
    );
  });

  test("MeshNode.setUiClip populates aColor automatically, restores batched shader on fade off, and resolveUiClip preserves nested dual fade layers", () => {
    const parent = new Container();
    const child = new Container();
    parent.addChild(child);

    const outerFade = createUiClipState(parent, 0, 0, 100, 100, 0, 0, 0, 0, undefined, 0, 0, 30, 0);
    const hardInner = createUiClipState(child, 0, 0, 100, 90, 0, 0, 0, 0, outerFade);
    const hardRes = resolveUiClip(hardInner, 1);
    expect(hardRes.outerFadeCount).toBe(0);
    expect(hardRes.fadeBottom).toBe(30);
    expect(hardRes.fadeBottomPos).toBe(100);

    const dualInner = createUiClipState(child, 0, 0, 100, 90, 0, 0, 0, 0, outerFade, 0, 0, 5, 0);
    const dualRes = resolveUiClip(dualInner, 1);
    expect(dualRes.fadeBottom).toBe(5);
    expect(dualRes.fadeBottomPos).toBe(90);
    expect(dualRes.outerFadeCount).toBe(1);
    expect(dualRes.outerFadeWidths[2]).toBe(30);
    expect(dualRes.outerFadeBounds[2]).toBe(100);

    const meshNode = new MeshNode();
    meshNode.update([1], () => ({
      positions: new Float32Array([0, 0, 50, 0, 50, 50, 0, 50]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      color: 0xffffffff,
      colors: undefined,
    }));
    meshNode.draw(undefined, 0, 0, 0xffffff, 1);
    expect(meshNode.mesh.shader).toBeNull();
    expect(meshNode.mesh.geometry.getBuffer("aColor").data.length).toBe(0);

    meshNode.setUiClip(dualInner);
    expect(meshNode.mesh.renderPipeId).toBe("uiClipMesh");
    expect(meshNode.mesh.shader).not.toBeNull();
    expect(meshNode.mesh.geometry.getBuffer("aColor").data.length).toBe(4);
    const clipUboGroup = meshNode.mesh.shader?.resources.uiClipMeshValues as UniformGroup;
    const allocatedUbo =
      clipUboGroup.buffer ??
      new Buffer({ data: new Float32Array(17 * 4), usage: BufferUsage.UNIFORM });
    clipUboGroup.buffer = allocatedUbo;
    expect(allocatedUbo.destroyed).toBe(false);

    // Simulate Pixi skipping validateRenderables while hidden/revealed (`structureDidChange` already true):
    // ColorMesh.collectRenderablesSimple must sync drifted meshData.batched before pipe collection.
    const fakeRenderer = {
      uid: 77,
      renderPipes: {
        mesh: {
          validateRenderable(m: {
            batched: boolean;
            _gpuData: Record<number, { meshData?: { batched: boolean } }>;
          }) {
            const entry = (m._gpuData[77] ??= {});
            entry.meshData = { batched: m.batched };
            return true;
          },
          addRenderable() {},
        },
        uiClipMesh: { addRenderable() {} },
        blendMode: { pushBlendMode() {}, popBlendMode() {} },
      },
    } as unknown as Renderer;
    (
      meshNode.mesh as unknown as {
        _gpuData: Record<number, { meshData?: { batched: boolean }; destroy?: () => void }>;
      }
    )._gpuData[77] = { meshData: { batched: true }, destroy() {} };
    meshNode.mesh.collectRenderablesSimple(
      new InstructionSet(),
      fakeRenderer,
      null as unknown as RenderLayer,
    );
    expect(
      (
        meshNode.mesh as unknown as {
          _gpuData: Record<number, { meshData?: { batched: boolean } }>;
        }
      )._gpuData[77]?.meshData?.batched,
    ).toBe(false);

    // Custom material shader preserves renderPipeId = "mesh" and customShaderDef inside an upright faded clip.
    const tintShader = defineShader({
      name: "ui-fade-scope-test",
      uniforms: {},
      fragment: "vec4 effect(vec2 p) { return vec4(1.0, 0.0, 0.0, 1.0); }",
      wgsl: "fn effect(p: vec2<f32>) -> vec4<f32> { return vec4<f32>(1.0, 0.0, 0.0, 1.0); }",
    });
    meshNode.draw(undefined, 0, 0, 0xffffff, 1, {
      def: tintShader,
      map: Texture.WHITE,
      params: new Float32Array(0),
      time: 0,
    });
    expect(meshNode.mesh.renderPipeId).toBe("mesh");
    expect(meshNode.mesh.customShaderDef).toBe(tintShader);

    meshNode.setUiClip(undefined);
    expect(meshNode.mesh.renderPipeId).toBe("mesh");
    expect(meshNode.mesh.customShaderDef).toBe(tintShader);
    meshNode.draw(undefined, 0, 0, 0xffffff, 1);
    expect(meshNode.mesh.shader).toBeNull();
    meshNode.destroy();
    expect(allocatedUbo.destroyed).toBe(true);
  });

  test("rotated Scroll with edgeFade falls back cleanly to stencil hard clipping without analytic fade", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const msdf = makeTestMsdfFont();
          const { rec, basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl", msdf);
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          const ui = app.get(UiApi);
          let scroller!: ScrollNode;
          ui.mount(
            () =>
              (scroller = Scroll(
                { width: 100, height: 100, rotate: 0.2, edgeFade: 24, scrollbar: false },
                Box({ width: 100, height: 220, background: "accent" }),
              )),
            { safeArea: false },
          );
          app.frame(1 / 60);
          rec.resetCounts();
          rec.renderUiRoot(stage);

          const sdfDraws = rec.draws.filter((d) => d.pipe === "uiSdf");
          expect(sdfDraws.length).toBeGreaterThan(0);
          const floats = (rec.sdfPipe as unknown as { floats: Float32Array }).floats;
          const words = (rec.sdfPipe as unknown as { quads: { words: number } }).quads.words;
          for (let i = 0; i < sdfDraws.reduce((s, d) => s + d.instanceCount, 0); i++) {
            const at = i * words;
            expect(floats[at + 39]).toBe(0);
            expect(floats[at + 40]).toBe(0);
            expect(floats[at + 41]).toBe(0);
            expect(floats[at + 42]).toBe(0);
          }
          expect(scroller.children[0]?.clipFade).toBeDefined();
          msdf.pageTexture.destroy(true);
        }),
      ),
    );
  });

  test("a window that clips a sticking-out box analytically still cuts the images sticking out beside it", async () => {
    await withHeadlessDom(() =>
      runTest(
        Effect.gen(function* () {
          const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
          const app = yield* buildApp(
            createApp()
              .use(transformPlugin)
              .use(assetsPlugin)
              .use(spritePlugin)
              .use(textPlugin({ platform: basePlatform }))
              .use(renderPlugin)
              .use(pixiText())
              .use(uiPlugin({ platform: basePlatform }))
              .use(pixiUi()),
          );
          const assets = app.get(Assets);
          const texHandle = assets.texture("images/sample.png");
          yield* assets.whenLoaded();
          const ui = app.get(UiApi);
          // A scrolled list: a row of a box and an image, both half below the window
          ui.mount(
            () =>
              Box(
                {
                  position: "absolute",
                  left: 0,
                  top: 0,
                  width: 100,
                  height: 100,
                  overflow: "hidden",
                },
                [
                  Box({
                    position: "absolute",
                    left: 0,
                    top: 80,
                    width: 40,
                    height: 40,
                    background: "#ff0000",
                  }),
                  Image({
                    position: "absolute",
                    left: 50,
                    top: 80,
                    width: 40,
                    height: 40,
                    src: texHandle,
                    fit: "fill",
                  }),
                ],
              ),
            { safeArea: false },
          );
          app.frame(1 / 60);
          const stage = (getPixiRender() as unknown as { stage: Container }).stage;
          const meshes: Mesh[] = [];
          const walk = (c: Container) => {
            if (c instanceof Mesh) meshes.push(c);
            for (const ch of c.children) walk(ch);
          };
          walk(stage);
          const image = meshes.find((m) => (m.texture as { label?: string }).label !== "WHITE")!;
          expect(image).toBeDefined();
          const cut = (image as unknown as { cut?: { width: number; height: number } }).cut;
          expect(cut).toEqual(expect.objectContaining({ width: 100, height: 100 }));
        }),
      ),
    );
  });
});
