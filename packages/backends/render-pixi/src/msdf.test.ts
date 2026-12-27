import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp } from "@takten/core";
import { buildTestApp, runTest } from "@takten/core/testing";
import { headlessPlatform } from "@takten/platform/headless";
import { headlessForTests } from "@takten/platform/testing";
import { fixedGlyphs, Text, textPlugin, type BitmapFont, type BitmapGlyph } from "@takten/text";
import { Effect } from "effect";
import {
  BufferImageSource,
  getAdjustedBlendModeBlend,
  GlUboSystem,
  GpuProgram,
  GpuUboSystem,
  ImageSource,
  Mesh,
  MeshGeometry,
  Rectangle,
  Texture,
  type TextureSource,
  type UniformGroup,
  type WebGLRenderer,
} from "pixi.js";

import { FontPages } from "./fontPages";
import { GlyphAtlas } from "./glyphAtlas";
import {
  createMsdfShader,
  ensureNonPremultipliedTexture,
  MSDF_GL_FRAGMENT,
  MSDF_GL_VERTEX,
  updateMsdfShader,
  type DistanceFieldKind,
} from "./msdf";
import { loadWebGPU } from "./programs";
import { withHeadlessDomAdapter } from "./renderTestHarness";
import { createTextureLoader } from "./textures";
import { MeshTextNode } from "./textNode";

test("MSDF/MTSDF GLSL starts with precision highp float, WGSL computes derivatives before branches, and UBO layouts match bit-for-bit", async () => {
  await withHeadlessDomAdapter(async () => {
    const START = /^#version 300 es\nprecision highp float;/;
    expect(MSDF_GL_FRAGMENT).toMatch(START);
    expect(MSDF_GL_FRAGMENT).not.toMatch(/\bprecision\s+(mediump|lowp)\s+float\b/);
    expect(MSDF_GL_FRAGMENT).toContain("layout(std140) uniform msdfValues");
    expect(MSDF_GL_FRAGMENT).toContain("median(");
    expect(MSDF_GL_FRAGMENT).toContain("dFdx(");
    expect(MSDF_GL_FRAGMENT).toContain("dFdy(");
    expect(MSDF_GL_VERTEX).toContain("#version 300 es");

    const code = await loadWebGPU();
    const wgsl = code.msdfWgsl();

    // WGSL must compute dpdx/dpdy at entry BEFORE any `if` or `discard` (derivative_uniformity safety).
    const fragStart = wgsl.indexOf("@fragment fn mainFragment");
    expect(fragStart).toBeGreaterThan(-1);
    const fragBody = wgsl.slice(fragStart);
    const dpdxAt = fragBody.indexOf("dpdx(");
    const dpdyAt = fragBody.indexOf("dpdy(");
    const firstIfAt = fragBody.indexOf("if (");
    const firstDiscardAt = fragBody.indexOf("discard");
    expect(dpdxAt).toBeGreaterThan(-1);
    expect(dpdyAt).toBeGreaterThan(-1);
    expect(firstIfAt).toBeGreaterThan(dpdxAt);
    expect(firstIfAt).toBeGreaterThan(dpdyAt);
    if (firstDiscardAt !== -1) {
      expect(firstDiscardAt).toBeGreaterThan(dpdxAt);
      expect(firstDiscardAt).toBeGreaterThan(dpdyAt);
    }

    const gpuProgram = GpuProgram.from({
      name: "test-msdf-wgsl",
      vertex: { source: wgsl, entryPoint: "mainVertex" },
      fragment: { source: wgsl, entryPoint: "mainFragment" },
    });
    expect(gpuProgram.layout[0]?.globalUniforms).toBe(0);
    expect(gpuProgram.layout[1]?.localUniforms).toBe(0);
    expect(gpuProgram.layout[2]?.msdfValues).toBe(0);
    expect(gpuProgram.layout[2]?.uTexture).toBe(1);
    expect(gpuProgram.layout[2]?.uTextureSampler).toBe(2);

    const tex = ensureNonPremultipliedTexture(
      new Texture({
        source: new BufferImageSource({
          resource: new Uint8Array(64 * 64 * 4).fill(128),
          width: 64,
          height: 64,
          format: "rgba8unorm",
          alphaMode: "no-premultiply-alpha",
          scaleMode: "linear",
        }),
      }),
    );
    const shader = createMsdfShader({
      texture: tex,
      mode: "mtsdf",
      pxRange: 6,
      outlineNorm: 0.125,
      outlineColor: 0x112233,
    });
    const group = shader.resources.msdfValues as UniformGroup;
    expect(group.ubo).toBe(true);
    expect(group.isStatic).toBe(true);

    const glUbo = new GlUboSystem();
    const gpuUbo = new GpuUboSystem();
    const glData = glUbo.getUniformGroupData(group);
    const gpuData = gpuUbo.getUniformGroupData(group);
    expect(glData.layout.size).toBe(gpuData.layout.size);
    expect(glData.layout.size).toBe(48);
    expect(glData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size])).toEqual(
      gpuData.layout.uboElements.map((e) => [e.data.name, e.offset, e.size]),
    );
    const glBuf = new Float32Array(glData.layout.size / 4);
    const gpuBuf = new Float32Array(gpuData.layout.size / 4);
    glUbo.syncUniformGroup(group, glBuf, 0);
    gpuUbo.syncUniformGroup(group, gpuBuf, 0);
    expect(Array.from(glBuf)).toEqual(Array.from(gpuBuf));
    expect(glBuf[0]).toBe(6); // pxRange
    expect(glBuf[1]).toBe(64); // texWidth
    expect(glBuf[2]).toBe(64); // texHeight
    expect(glBuf[3]).toBe(2); // mtsdf mode = 2

    // Steady-state update with identical parameters does not dirty UBO.
    group._dirtyId = 0;
    updateMsdfShader(shader, {
      texture: tex,
      mode: "mtsdf",
      pxRange: 6,
      outlineNorm: 0.125,
      outlineColor: 0x112233,
    });
    expect(group._dirtyId).toBe(0);

    // Changing outline updates in place and marks UBO dirty once.
    updateMsdfShader(shader, {
      texture: tex,
      mode: "mtsdf",
      pxRange: 6,
      outlineNorm: 0.25,
      outlineColor: 0x445566,
    });
    expect(group._dirtyId).toBe(1);

    shader.destroy();
    tex.destroy(true);

    // Explicitly rejects premultiplied textures on MSDF/MTSDF shader creation & update.
    const premulTex = new Texture({
      source: new BufferImageSource({
        resource: new Uint8Array(16 * 16 * 4).fill(128),
        width: 16,
        height: 16,
        format: "rgba8unorm",
        alphaMode: "premultiply-alpha-on-upload",
      }),
    });
    expect(() => createMsdfShader({ texture: premulTex })).toThrow(/no-premultiply-alpha/);
    const cleanShader = createMsdfShader();
    expect(() => updateMsdfShader(cleanShader, { texture: premulTex })).toThrow(
      /no-premultiply-alpha/,
    );
    cleanShader.destroy();
    premulTex.destroy(true);
  });
});

test("MSDF/MTSDF textures enforce alphaMode: no-premultiply-alpha across texture loader and FontPages without mutating shared atlases", async () => {
  await runTest(
    Effect.scoped(
      Effect.gen(function* () {
        const fakeImage = { width: 128, height: 128 } as HTMLImageElement;
        const loader = yield* createTextureLoader(
          {
            fetchBytes: Effect.die,
            loadImage: () => Effect.succeed({ width: 128, height: 128, source: fakeImage }),
            texturePath: (p) => p,
          },
          "linear",
          () => false,
          false,
        );

        const normalTex = yield* loader.load("atlas.png#xywh=0,0,64,64", (ask) => ask());
        const msdfTex = yield* loader.load(
          "atlas.png?alphaMode=no-premultiply-alpha#xywh=64,0,64,64",
          (ask) => ask(),
        );

        expect(normalTex.source.alphaMode).toBe("premultiply-alpha-on-upload");
        expect(msdfTex.source.alphaMode).toBe("no-premultiply-alpha");
        expect(msdfTex.source).not.toBe(normalTex.source);

        // FontPages.distanceFieldTexture preserves raw unpremultiplied source & frame without 2D canvas premultiply.
        const rawSource = new ImageSource({
          resource: fakeImage,
          scaleMode: "linear",
          alphaMode: "premultiply-alpha-on-upload",
        });
        const packedAtlasTex = new Texture({
          source: rawSource,
          frame: new Rectangle(16, 24, 64, 64),
        });
        let canvasCreated = 0;
        const pages = new FontPages(
          {
            createCanvas: () => {
              canvasCreated++;
              throw new Error("distanceFieldTexture must not copy through Canvas2D");
            },
          },
          () => packedAtlasTex,
        );

        const dfTex = pages.distanceFieldTexture(1, "linear")!;
        expect(dfTex).toBeDefined();
        expect(dfTex.source.alphaMode).toBe("no-premultiply-alpha");
        expect(dfTex.source.scaleMode).toBe("linear");
        expect(dfTex.frame.x).toBe(16);
        expect(dfTex.frame.y).toBe(24);
        expect(dfTex.frame.width).toBe(64);
        expect(dfTex.frame.height).toBe(64);
        expect(rawSource.alphaMode).toBe("premultiply-alpha-on-upload");
        expect(canvasCreated).toBe(0);

        // Subsequent lookup returns cached Texture without creating a second source.
        expect(pages.distanceFieldTexture(1, "linear")).toBe(dfTex);

        pages.dispose();
        packedAtlasTex.destroy(true);
        loader.unload(normalTex);
        loader.unload(msdfTex);
      }),
    ),
  );
});

test("distance-field fonts sharing a page each use their own texture filter", () => {
  const original = new Texture({
    source: new ImageSource({
      resource: { width: 16, height: 16 } as HTMLImageElement,
      scaleMode: "linear",
      alphaMode: "premultiply-alpha-on-upload",
    }),
  });
  const pages = new FontPages(headlessForTests(), () => original);
  try {
    expect(pages.distanceFieldTexture(1, "nearest")?.source.scaleMode).toBe("nearest");
    expect(pages.distanceFieldTexture(1, "linear")?.source.scaleMode).toBe("linear");
    expect(original.source.scaleMode).toBe("linear");
  } finally {
    pages.dispose();
    original.destroy(true);
  }
});

test("0.25x to 8x zoom sweep on MSDF and MTSDF text triggers 0 glyph re-rasterizations and 0 atlas page uploads", () => {
  withHeadlessDomAdapter(() => {
    let rasterizeCalls = 0;
    let atlasCanvasCount = 0;
    const context = {
      measureText: () => ({ width: 20 }),
      fillText: () => {
        rasterizeCalls++;
      },
      strokeText: () => {
        rasterizeCalls++;
      },
      clearRect() {},
      drawImage() {
        rasterizeCalls++;
      },
      getImageData: (_x: number, _y: number, w: number, h: number) => {
        rasterizeCalls++;
        return { data: new Uint8ClampedArray(w * h * 4) };
      },
      createImageData: (w: number, h: number) => ({
        data: new Uint8ClampedArray(w * h * 4),
        width: w,
        height: h,
      }),
      putImageData: () => {
        rasterizeCalls++;
      },
    };
    const platform = {
      createCanvas: (width: number, height: number) => {
        atlasCanvasCount++;
        return { width, height, getContext: () => context } as unknown as HTMLCanvasElement;
      },
    };

    const rawPixels = new Uint8Array(128 * 128 * 4).fill(128);
    const pageSource = new BufferImageSource({
      resource: rawPixels,
      width: 128,
      height: 128,
      format: "rgba8unorm",
      alphaMode: "premultiply-alpha-on-upload",
      scaleMode: "linear",
    });
    const pageTexture = new Texture({ source: pageSource });

    const glyphA: BitmapGlyph = {
      page: 0,
      x: 4,
      y: 4,
      width: 28,
      height: 32,
      offsetX: 1,
      offsetY: 2,
      advance: 24,
    };
    const glyphB: BitmapGlyph = {
      page: 0,
      x: 36,
      y: 4,
      width: 28,
      height: 32,
      offsetX: 1,
      offsetY: 2,
      advance: 24,
    };

    for (const fieldType of ["msdf", "mtsdf"] as const satisfies readonly DistanceFieldKind[]) {
      rasterizeCalls = 0;
      atlasCanvasCount = 0;
      let atlasUploads = 0;
      const renderer = {
        texture: {
          initSource: () => {
            atlasUploads++;
          },
        },
      } as unknown as WebGLRenderer;

      const pages = new FontPages(platform, (handle) => (handle === 1 ? pageTexture : undefined));
      const atlas = new GlyphAtlas(platform, pages.image);
      const node = new MeshTextNode(
        atlas,
        pages,
        () => undefined,
        () => 2,
      );

      const font = {
        size: 32,
        base: 26,
        lineHeight: 36,
        pages: [1],
        glyphs: new Map([
          ["A", glyphA],
          ["B", glyphB],
        ]),
        kernings: new Map(),
        field: { type: fieldType, range: 6 },
      } as unknown as BitmapFont;

      const textApi = buildTestApp(createApp().use(assetsPlugin).use(textPlugin())).get(Text);
      const layoutBase = textApi.layout("AB", { font: 0, size: 32 });
      const msdfLayout = {
        ...layoutBase,
        glyphs: layoutBase.glyphs.map((g, idx) => ({
          ...g,
          text: idx === 0 ? "A" : "B",
          face: { kind: "bitmap" as const, font },
        })),
      };

      const zooms = [0.25, 0.35, 0.5, 0.75, 1, 1.5, 2, 3, 4, 6, 8, 4, 1, 0.25];
      let firstMeshBuffer: ArrayBufferLike | undefined;

      for (const zoom of zooms) {
        atlas.beginFrame();
        node.draw(
          msdfLayout,
          { color: 0xffffff, outlineWidth: 2, outlineColor: 0x000000 },
          zoom,
          0,
        );
        atlas.upload(renderer);

        const meshes = node.container.children.filter(
          (c): c is Mesh<MeshGeometry> => c instanceof Mesh && c.visible,
        );
        expect(meshes.length).toBe(2); // OUTLINE + FILL
        for (const m of meshes) {
          expect(m.shader).not.toBeNull();
          expect((m.shader!.resources.uTexture as TextureSource).alphaMode).toBe(
            "no-premultiply-alpha",
          );
          expect(getAdjustedBlendModeBlend(m.groupBlendMode, m.texture.source)).toBe("normal");
          const group = m.shader!.resources.msdfValues as UniformGroup;
          expect(group.ubo).toBe(true);
          expect((group.uniforms.uFieldParams as Float32Array)[3]).toBe(
            fieldType === "mtsdf" ? 2 : 1,
          );
        }
        const posBuf = meshes[1]!.geometry.positions.buffer;
        if (firstMeshBuffer === undefined) firstMeshBuffer = posBuf;
        else expect(posBuf).toBe(firstMeshBuffer);
      }

      expect(rasterizeCalls).toBe(0);
      expect(atlasCanvasCount).toBe(0);
      expect(atlasUploads).toBe(0);

      node.destroy();
      atlas.dispose();
      pages.dispose();
    }

    // Standalone Mesh with createMsdfShader keeps non-premultiplied uTexture and premultiplied "normal" blend mode.
    const standaloneTex = ensureNonPremultipliedTexture(pageTexture);
    const standaloneMesh = new Mesh({
      geometry: new MeshGeometry({
        positions: new Float32Array([0, 0, 10, 0, 10, 10, 0, 10]),
        uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
        indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      }),
      shader: createMsdfShader({ texture: standaloneTex, mode: "mtsdf", pxRange: 6 }),
    });
    expect((standaloneMesh.shader!.resources.uTexture as TextureSource).alphaMode).toBe(
      "no-premultiply-alpha",
    );
    expect(
      getAdjustedBlendModeBlend(standaloneMesh.groupBlendMode, standaloneMesh.texture.source),
    ).toBe("normal");
    standaloneMesh.shader!.destroy();
    standaloneMesh.destroy();
    standaloneTex.destroy(true);

    pageTexture.destroy(true);
  });
});

/** Compiles and runs the outline-clamping + coverage expressions directly from GLSL/WGSL shader source. */
function compileShaderCoverageEval(
  source: string,
  lang: "glsl" | "wgsl",
): (
  sdOuter: number,
  outlineNorm: number,
  screenPxRange: number,
) => {
  readonly outlineOnlyCov: number;
  readonly outerCov: number;
} {
  const decl = lang === "glsl" ? "float" : "let";
  const maxSafeMatch = source.match(new RegExp(`${decl}\\s+maxSafeOutline\\s*=\\s*([^;]+);`));
  const effMatch = source.match(new RegExp(`${decl}\\s+effOutline\\s*=\\s*([^;]+);`));
  const covMatch = source.match(new RegExp(`${decl}\\s+cov\\s*=\\s*([^;]+);`));
  const outerCovMatch = source.match(new RegExp(`${decl}\\s+outerCov\\s*=\\s*([^;]+);`));
  if (!covMatch || !outerCovMatch) {
    throw new Error(`Missing cov/outerCov expression in ${lang} shader`);
  }
  const maxSafeExpr = maxSafeMatch ? maxSafeMatch[1]! : "0.0";
  const effExpr = effMatch ? effMatch[1]! : "outlineNorm";
  const fn = new Function(
    "sdOuter",
    "outlineNorm",
    "screenPxRange",
    `
    const max = Math.max;
    const min = Math.min;
    const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
    const maxSafeOutline = ${maxSafeExpr};
    const effOutline = ${effExpr};
    const cov = ${covMatch[1]!};
    const outerCov = ${outerCovMatch[1]!};
    return { outlineOnlyCov: cov, outerCov };
    `,
  ) as (
    sdOuter: number,
    outlineNorm: number,
    screenPxRange: number,
  ) => { readonly outlineOnlyCov: number; readonly outerCov: number };
  return fn;
}

test("MSDF/MTSDF GLSL and WGSL clamp effective outline against screenPxRange so empty glyph backgrounds stay 0", async () => {
  await withHeadlessDomAdapter(async () => {
    const code = await loadWebGPU();
    const wgsl = code.msdfWgsl();

    expect(MSDF_GL_FRAGMENT).toMatch(/^#version 300 es\nprecision highp float;/);
    const fragBody = wgsl.slice(wgsl.indexOf("@fragment fn mainFragment"));
    expect(fragBody.indexOf("if (")).toBeGreaterThan(fragBody.indexOf("dpdx("));
    expect(fragBody.indexOf("if (")).toBeGreaterThan(fragBody.indexOf("dpdy("));

    // Confirm WGSL still compiles cleanly via Pixi GpuProgram.
    const gpuProgram = GpuProgram.from({
      name: "test-msdf-outline-clamp",
      vertex: { source: wgsl, entryPoint: "mainVertex" },
      fragment: { source: wgsl, entryPoint: "mainFragment" },
    });
    expect(gpuProgram.layout[2]?.msdfValues).toBe(0);

    const evalGl = compileShaderCoverageEval(MSDF_GL_FRAGMENT, "glsl");
    const evalWgsl = compileShaderCoverageEval(wgsl, "wgsl");

    const screenPxRanges = [1.0, 1.25, 1.5, 2.0, 3.0, 4.0, 6.0, 8.0, 12.0, 16.0, 24.0, 32.0, 48.0];
    const outlineNorms = [0, 0.05, 0.125, 0.25, 1 / 3, 0.45, 0.5];

    for (const evaluate of [evalGl, evalWgsl]) {
      for (const screenPxRange of screenPxRanges) {
        for (const outlineNorm of outlineNorms) {
          const { outlineOnlyCov, outerCov } = evaluate(-0.5, outlineNorm, screenPxRange);
          expect(outlineOnlyCov).toBeLessThanOrEqual(1e-12);
          expect(outlineOnlyCov).toBeGreaterThanOrEqual(0);
          expect(outerCov).toBeLessThanOrEqual(1e-12);
          expect(outerCov).toBeGreaterThanOrEqual(0);

          // Float32 GPU arithmetic check as well: 8-bit quantized coverage is strictly 0.
          const f32 = evaluate(
            Math.fround(-0.5),
            Math.fround(outlineNorm),
            Math.fround(screenPxRange),
          );
          expect(Math.round(f32.outlineOnlyCov * 255)).toBe(0);
          expect(Math.round(f32.outerCov * 255)).toBe(0);
        }
      }

      // Real glyph silhouette outline still renders when safe room exists.
      const stroke = evaluate(-0.1, 0.25, 8.0);
      expect(stroke.outlineOnlyCov).toBeGreaterThan(0.9);
      expect(stroke.outerCov).toBeGreaterThan(0.9);
    }
  });
});

test("end-to-end parsed .fnt mtsdf BMFont flows into render-pixi GPU MTSDF shader, non-premultiplied uTexture, and premultiplied Texture.WHITE blend mode", async () => {
  await withHeadlessDomAdapter(async () => {
    const fntSource = [
      'info face="MTSDF-UI" size=32 bold=0 italic=0',
      "common lineHeight=38 base=28 scaleW=128 scaleH=128 pages=1 packed=0",
      'page id=0 file="ui_0.png"',
      "distanceField fieldType=mtsdf distanceRange=6",
      "chars count=2",
      "char id=65 x=4 y=4 width=28 height=32 xoffset=1 yoffset=2 xadvance=24 page=0 chnl=15",
      "char id=66 x=36 y=4 width=28 height=32 xoffset=1 yoffset=2 xadvance=24 page=0 chnl=15",
    ].join("\n");

    const pageImage = { width: 128, height: 128 } as HTMLImageElement;
    let atlasCanvasCount = 0;

    await runTest(
      Effect.scoped(
        Effect.gen(function* () {
          const app = yield* buildApp(
            createApp({ maxEntities: 16 })
              .layer(
                headlessPlatform({
                  readFile: async (path) => {
                    if (path !== "fonts/ui.fnt") throw new Error(`missing ${path}`);
                    return new TextEncoder().encode(fntSource);
                  },
                }),
              )
              .use(assetsPlugin)
              .use(textPlugin({ glyphs: fixedGlyphs })),
          );

          const assets = app.get(Assets);
          const texLoader = yield* createTextureLoader(
            {
              fetchBytes: Effect.die,
              loadImage: (path) =>
                path === "fonts/ui_0.png"
                  ? Effect.succeed({ width: 128, height: 128, source: pageImage })
                  : Effect.fail(new Error(`unexpected image ${path}`) as never),
              texturePath: (p) => p,
            },
            "linear",
            () => false,
            false,
          );
          const texBinding = assets.setLoader("texture", texLoader);

          try {
            const fontHandle = assets.asset("font", "fonts/ui.fnt");
            yield* assets.whenLoaded();

            const textApi = app.get(Text);
            const layout = textApi.layout("AB", { font: fontHandle, size: 48 });
            expect(layout.glyphs).toHaveLength(2);
            const face = layout.glyphs[0]!.face;
            expect(face.kind).toBe("bitmap");
            if (face.kind !== "bitmap") throw new Error("expected bitmap face");
            expect(face.font.field).toEqual({ type: "mtsdf", range: 6 });

            const pageHandle = face.font.pages[0]!;
            const rawPage = texBinding.get(pageHandle);
            expect(rawPage).toBeDefined();
            expect(rawPage!.source.alphaMode).toBe("premultiply-alpha-on-upload");

            const pages = new FontPages(
              {
                createCanvas: () => {
                  atlasCanvasCount++;
                  throw new Error("MTSDF path must not allocate a 2D canvas");
                },
              },
              (h) => texBinding.get(h),
            );
            const atlas = new GlyphAtlas(
              {
                createCanvas: () => {
                  atlasCanvasCount++;
                  throw new Error("MTSDF path must not rasterize into GlyphAtlas");
                },
              },
              pages.image,
            );
            const node = new MeshTextNode(
              atlas,
              pages,
              (h) => texBinding.get(h),
              () => 2,
            );

            node.draw(layout, { color: 0xffffff, outlineWidth: 1.5, outlineColor: 0x112233 }, 2, 0);

            const meshes = node.container.children.filter(
              (c): c is Mesh<MeshGeometry> => c instanceof Mesh && c.visible,
            );
            expect(meshes.length).toBe(2); // OUTLINE + FILL
            for (const mesh of meshes) {
              expect(mesh.texture).toBe(Texture.WHITE);
              expect(getAdjustedBlendModeBlend(mesh.groupBlendMode, mesh.texture.source)).toBe(
                "normal",
              );
              expect(mesh.shader).not.toBeNull();
              const shader = mesh.shader!;
              const uTexture = shader.resources.uTexture as TextureSource;
              expect(uTexture.alphaMode).toBe("no-premultiply-alpha");
              expect(uTexture).not.toBe(rawPage!.source);

              const msdfValues = shader.resources.msdfValues as UniformGroup;
              const fieldParams = msdfValues.uniforms.uFieldParams as Float32Array;
              expect(fieldParams[0]).toBe(6); // pxRange
              expect(fieldParams[3]).toBe(2); // uMode: mtsdf = 2
            }
            expect(atlasCanvasCount).toBe(0);

            node.destroy();
            atlas.dispose();
            pages.dispose();
          } finally {
            texBinding.release();
          }
        }),
      ),
    );
  });
});
