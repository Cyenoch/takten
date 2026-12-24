import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Assets, assetsPlugin } from "@takten/assets";
import { buildApp, createApp, CurrentApp, type App, type Plugin } from "@takten/core";
import { runTest } from "@takten/core/testing";
import { Platform, type PlatformApi } from "@takten/platform";
import { headlessForTests } from "@takten/platform/testing";
import {
  DEFAULT_LAYERS,
  FRAME_ORDER,
  MeshWriter,
  registerRenderComponents,
  Render,
} from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { fixedGlyphs, textPlugin } from "@takten/text";
import { transformPlugin } from "@takten/transform";
import {
  Box,
  Drawing,
  icons,
  signal,
  Text as UiText,
  UiApi,
  uiPlugin,
  type IconShape,
} from "@takten/ui";
import { Effect, Layer } from "effect";
import { Container, DOMAdapter, InstructionSet, type Renderer, type Texture } from "pixi.js";

import { PixiRender, type PixiPlatform } from "./backend";
import { pixiText } from "./text";
import { pixiUi, type PixiUiOptions } from "./ui";
import { buildUiApp, makeTestMsdfFont, withHeadlessDom } from "./uiTestHarness";
import type { UiTextView } from "./uiTextPipe";

function withRenderApp(
  uiOptions: PixiUiOptions | undefined,
  body: (ctx: { readonly app: App; readonly pixiRender: PixiRender }) => void,
  scale = 1,
) {
  const prevAdapter = DOMAdapter.get();
  DOMAdapter.set({
    ...prevAdapter,
    createCanvas: (w = 1, h = 1) =>
      ({
        width: w,
        height: h,
        getContext: () => null,
      }) as unknown as HTMLCanvasElement,
    getWebGLRenderingContext: () => class {} as unknown as typeof WebGLRenderingContext,
  });
  return runTest(
    Effect.gen(function* () {
      const basePlatform = headlessForTests({ viewport: { width: 800, height: 600 } });
      const platform: PixiPlatform = Object.assign(Object.create(basePlatform) as PixiPlatform, {
        name: "web" as const,
        loadImage: () =>
          Effect.succeed({
            source: { width: 16, height: 16 } as unknown as HTMLImageElement,
            width: 16,
            height: 16,
            close() {},
          }),
      });
      let pixiRender!: PixiRender;
      const fakeRenderer = {
        uid: 1,
        name: "webgpu",
        gl: { getExtension: () => null },
        gc: { now: 1, addResource() {}, addResourceHash() {} },
        limits: { maxTextures: 16 },
        context: {
          webGLVersion: 2,
          extensions: {},
          supports: { nonPowOf2wrapping: true, nonPowOf2mipmaps: true },
        },
        runners: { contextChange: { add() {} } },
        background: { color: 0, colorRgba: [0, 0, 0, 1] },
        view: { texture: { source: { pixelWidth: 800, pixelHeight: 600 } } },
        resize() {},
        render() {},
        destroy() {},
      } as unknown as Renderer;
      const testRenderPlugin: Plugin<never, never, Render | Platform> = {
        name: "render",
        build(b) {
          registerRenderComponents(b);
          b.provide(Platform, {
            backend: "headless",
            capabilities: { deterministic: true, rollback: true },
            layer: Layer.succeed(Platform, platform as unknown as PlatformApi),
          });
          b.provide(Render, {
            backend: "webgl2",
            capabilities: { deterministic: true, rollback: true, presentationOnly: true },
            layer: Layer.effect(
              Render,
              Effect.gen(function* () {
                const app = yield* CurrentApp;
                const assets = yield* Assets;
                pixiRender = yield* PixiRender.make(
                  app,
                  assets,
                  platform,
                  DEFAULT_LAYERS,
                  { backend: "webgpu" },
                  async () => ({
                    renderer: fakeRenderer,
                    backend: "webgl2",
                    readsAstc: false,
                    compile: async () => {},
                  }),
                );
                return pixiRender;
              }),
            ),
          });
          b.frame(
            "render.draw",
            (app) => {
              const backend = app.get(Render) as PixiRender;
              return (frame) => backend.frame(frame.alpha, frame.realDt);
            },
            FRAME_ORDER.draw,
          );
        },
      };
      const app = yield* buildApp(
        createApp()
          .use(transformPlugin)
          .use(assetsPlugin)
          .use(spritePlugin)
          .use(textPlugin({ platform: basePlatform }))
          .use(testRenderPlugin)
          .use(pixiText())
          .use(uiPlugin({ platform: basePlatform, scale: () => scale }))
          .use(pixiUi(uiOptions)),
      );
      body({ app, pixiRender });
    }),
  ).finally(() => DOMAdapter.set(prevAdapter));
}

function uiLayer(pixiRender: PixiRender): Container {
  const index = pixiRender.layers.index("ui");
  const layers = (pixiRender as unknown as { syncContext: { layers: readonly Container[] } })
    .syncContext.layers;
  return layers[index] as Container;
}

function findContainer(c: Container, label: string): Container | undefined {
  if (c.label === label) return c;
  for (const child of c.children) {
    const hit = findContainer(child, label);
    if (hit) return hit;
  }
  return undefined;
}

describe("pixiUi", () => {
  test("orders UI root after sibling overlays by default (2 ** 40) and before/after with custom zIndex", async () => {
    const orderWith = async (uiOptions?: PixiUiOptions) => {
      let result!: readonly string[];
      await withRenderApp(uiOptions, ({ app, pixiRender }) => {
        const layer = uiLayer(pixiRender);
        const sibling = new Container({ label: "sibling" });
        sibling.zIndex = 500;
        layer.addChild(sibling);
        app.frame(1 / 60);
        layer.sortChildren();
        result = layer.children.map((c) => c.label);
      });
      return result;
    };

    expect(await orderWith()).toEqual(["sibling", "ui"]);
    expect(await orderWith({ zIndex: 1234 })).toEqual(["sibling", "ui"]);
    expect(await orderWith({ zIndex: 100 })).toEqual(["ui", "sibling"]);
    expect(await orderWith({ zIndex: 0 })).toEqual(["ui", "sibling"]);
  });

  test("syncs anisotropic scaleX and scaleY onto Pixi Containers and hides 0-scaled nodes", async () => {
    await withRenderApp(undefined, ({ app, pixiRender }) => {
      const ui = app.get(UiApi);
      const sx = signal(2);
      const sy = signal(0.5);
      ui.mount(
        () =>
          Box({
            position: "absolute",
            left: 10,
            top: 20,
            width: 40,
            height: 30,
            scaleX: sx,
            scaleY: sy,
          }),
        { safeArea: false },
      );

      app.frame(1 / 60);
      const view = findContainer(uiLayer(pixiRender), "View")!;
      const container = view.children[0]!;
      expect(container.scale.x).toBe(2);
      expect(container.scale.y).toBe(0.5);
      expect(container.visible).toBe(true);

      sx.set(0);
      app.frame(1 / 60);
      expect(container.visible).toBe(false);
    });
  });

  test("a drawing crossing its window clips between the shadow and focus ring, inside group opacity", async () => {
    await withRenderApp(undefined, ({ app, pixiRender }) => {
      const left = signal(10);
      const origin = signal(20);
      const opacity = signal(1);
      app.get(UiApi).mount(
        () =>
          Box(
            {
              width: 100,
              height: 100,
              overflow: "hidden",
              scale: 4,
              opacity,
              shadow: { color: "#00000080", y: 2, blur: 6 },
              outlineColor: "#ffffff",
              outlineWidth: 3,
              outlineOffset: 2,
            },
            Drawing({
              x: origin,
              y: 20,
              width: 20,
              height: 20,
              draw() {
                const mesh = new MeshWriter();
                mesh.rect(left(), 0, 20, 10, 0, 0, 1, 1);
                return mesh.build();
              },
            }),
          ),
        { safeArea: false },
      );
      // Let Pixi collect the actual RenderLayers and effects, recording only the draw calls.
      const calls: string[] = [];
      const recorder = {
        renderPipes: {
          blendMode: { pushBlendMode() {}, popBlendMode() {} },
          uiSdf: { addRenderable: (node: Container) => calls.push(node.label) },
          mesh: { addRenderable: () => calls.push("drawing") },
          stencilMask: { push: () => calls.push("clip"), pop: () => calls.push("end clip") },
          canvasGroup: {
            push: ({ alpha }: { alpha: number }) => calls.push(`opacity ${alpha}`),
            pop: () => calls.push("composite"),
          },
        },
      } as unknown as Renderer;
      function frame() {
        app.frame(1 / 60);
        calls.length = 0;
        uiLayer(pixiRender).collectRenderables(new InstructionSet(), recorder, null!);
        return calls;
      }
      expect(frame()).toEqual(["shadow", "drawing", "outline"]);
      left.set(-20);
      const clipped = ["shadow", "clip", "drawing", "end clip", "outline"];
      expect(frame()).toEqual(clipped);
      origin.set(20.375);
      left.set(-20.25);
      expect(frame()).toEqual(clipped);
      opacity.set(0.5);
      expect(frame()).toEqual(["opacity 0.5", ...clipped, "composite"]);
      left.set(10);
      expect(frame()).toEqual(["opacity 0.5", "shadow", "drawing", "outline", "composite"]);
      left.set(-20.5);
      expect(frame()).toEqual(["opacity 0.5", ...clipped, "composite"]);
    });
  });

  test("the smoothed tip of a triangle stays clipped at fractional pixel density", async () => {
    await withRenderApp(
      undefined,
      ({ app, pixiRender }) => {
        app.get(UiApi).mount(
          () =>
            Box(
              { width: 100, height: 100, scale: 4, overflow: "hidden" },
              Drawing({
                x: 30,
                y: 40,
                width: 19,
                height: 20,
                scale: 4,
                draw() {
                  const mesh = new MeshWriter();
                  mesh.triangle(
                    mesh.vertex(1.2, 10.2, 0, 0),
                    mesh.vertex(17.2, 4.1, 0, 0),
                    mesh.vertex(17.2, 16.3, 0, 0),
                  );
                  return mesh.build();
                },
              }),
            ),
          { safeArea: false },
        );
        app.frame(1 / 60);
        const window = findContainer(uiLayer(pixiRender), "View")!.children[0]!;
        expect(window.children.some((child) => child.mask)).toBe(true);
      },
      1.08,
    );
  });

  test("selects analytic SDF clip for mirrored Box and mask for rotated anisotropic Material overflow", async () => {
    await withRenderApp(undefined, ({ app, pixiRender }) => {
      const ui = app.get(UiApi);
      ui.mount(
        () => [
          Box(
            {
              position: "absolute",
              left: 0,
              top: 0,
              width: 100,
              height: 100,
              overflow: "hidden",
            },
            Box({
              position: "absolute",
              left: 75,
              top: 30,
              width: 20,
              height: 20,
              scaleX: -3,
              background: "#ff0000",
            }),
          ),
          Box(
            {
              position: "absolute",
              left: 120,
              top: 0,
              width: 100,
              height: 100,
              overflow: "hidden",
            },
            Box({
              position: "absolute",
              left: 10,
              top: 40,
              width: 20,
              height: 20,
              scaleX: 0.1,
              scaleY: 3,
              rotate: Math.PI / 2,
              background: "#00ff00",
            }),
          ),
          Box(
            {
              position: "absolute",
              left: 240,
              top: 0,
              width: 100,
              height: 100,
              overflow: "hidden",
            },
            Box({
              position: "absolute",
              left: 10,
              top: 40,
              width: 20,
              height: 20,
              scaleX: 0.1,
              scaleY: 3,
              rotate: Math.PI / 2,
              material: {
                shader: {
                  name: "rotMat",
                  uniforms: {},
                  fragment: "vec4 effect(vec2 uv) { return vec4(1.0); }",
                  wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return vec4<f32>(1.0); }",
                },
              },
            }),
          ),
        ],
        { safeArea: false },
      );

      app.frame(1 / 60);
      const view = findContainer(uiLayer(pixiRender), "View")!;
      const mirroredClip = view.children[0]!;
      const rotatedSdfClip = view.children[1]!;
      const rotatedMaterialClip = view.children[2]!;

      // Mirrored axis-aligned Box and rotated SDF Box stay mask-free via analytic SDF clipping.
      expect(mirroredClip.children.some((child) => child.mask)).toBe(false);
      expect(rotatedSdfClip.children.some((child) => child.mask)).toBe(false);
      const sdfChild = mirroredClip.children[0]!.children[0] as { activeClip?: unknown };
      expect(sdfChild.activeClip).toBeDefined();

      // Rotated anisotropic Mesh/Material child sticking out switches to a stencil mask.
      expect(rotatedMaterialClip.children.some((child) => child.mask)).toBe(true);
    });
  });

  test("clips rounded Box analytically with zero stencil mask when intruding into a rounded clip corner", async () => {
    await withRenderApp(undefined, ({ app, pixiRender }) => {
      const ui = app.get(UiApi);
      ui.mount(
        () =>
          Box(
            {
              position: "absolute",
              left: 0,
              top: 0,
              width: 100,
              height: 100,
              radius: 30,
              overflow: "hidden",
            },
            Box({
              position: "absolute",
              left: 20,
              top: 0,
              width: 40,
              height: 40,
              radius: 20,
              scaleX: 2,
              scaleY: 0.5,
              background: "#ff0000",
            }),
          ),
        { safeArea: false },
      );

      app.frame(1 / 60);
      const view = findContainer(uiLayer(pixiRender), "View")!;
      const clip = view.children[0]!;
      expect(clip.children.some((child) => child.mask)).toBe(false);
      const childSdf = clip.children[0]!.children[0] as { activeClip?: { rTL: number } };
      expect(childSdf.activeClip?.rTL).toBe(30);
    });
  });

  test("typechecks ui.ts cleanly when AssetPathMap is augmented with 500+ texture paths", () => {
    const repoRoot = resolve(import.meta.dir, "../../../..");
    const root = mkdtempSync(join(tmpdir(), "render-pixi-asset-map-"));
    try {
      const texturePaths = Array.from(
        { length: 800 },
        (_, i) => `  | "textures/item_${String(i).padStart(4, "0")}.webp"`,
      ).join("\n");
      writeFileSync(
        join(root, "assets-aug.d.ts"),
        `import "@takten/assets";\ndeclare module "@takten/assets" {\n  interface AssetPathMap {\n    texture:\n${texturePaths};\n  }\n}\n`,
      );
      writeFileSync(
        join(root, "entry.ts"),
        `import { pixiUi } from ${JSON.stringify(join(import.meta.dir, "ui"))};\nexport { pixiUi };\n`,
      );
      writeFileSync(
        join(root, "tsconfig.json"),
        JSON.stringify({
          extends: join(repoRoot, "tsconfig.games.json"),
          compilerOptions: {
            paths: {
              "@takten/assets": [join(repoRoot, "packages/assets/src/index.ts")],
            },
          },
          include: [
            join(repoRoot, "packages/tools/build/types/game.d.ts"),
            "assets-aug.d.ts",
            "entry.ts",
          ],
          exclude: [],
        }),
      );
      const tsc = join(repoRoot, "node_modules/.bin/tsc");
      const res = Bun.spawnSync([
        tsc,
        "-p",
        join(root, "tsconfig.json"),
        "--noEmit",
        "--pretty",
        "false",
      ]);
      const output = (res.stdout.toString("utf8") + res.stderr.toString("utf8")).trim();
      expect(output).toBe("");
      expect(res.exitCode).toBe(0);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }, 30_000);

  test("resolves markup icons through node.text.resolveIcon, ui.resolveIcon, services.texture, and built-in icons", async () => {
    const msdf = makeTestMsdfFont();
    try {
      await withHeadlessDom(() =>
        runTest(
          Effect.gen(function* () {
            const { basePlatform, renderPlugin, getPixiRender } = buildUiApp("webgl");
            const uiCalls: string[] = [];
            const customShape: IconShape = {
              strokes: [[4, 4, 20, 20]],
              width: 2,
            };

            const app = yield* buildApp(
              createApp()
                .use(transformPlugin)
                .use(assetsPlugin)
                .use(spritePlugin)
                .use(textPlugin({ platform: basePlatform, glyphs: fixedGlyphs }))
                .use(renderPlugin)
                .use(pixiText({ msdfMinPx: 14 }))
                .use(
                  uiPlugin({
                    platform: basePlatform,
                    resolveIcon: (name) => {
                      uiCalls.push(name);
                      if (name === "shared") return "icons/should-not-win.png";
                      if (name === "uiTex") return "icons/shield.png";
                      if (name === "uiShape") return customShape;
                      return undefined;
                    },
                  }),
                )
                .use(pixiUi()),
            );

            const assets = app.get(Assets);
            const fontHandle = assets.asset("font", "fonts/ui.fnt");
            const swordHandle = assets.texture("icons/sword.png");
            const shieldHandle = assets.texture("icons/shield.png");
            yield* assets.whenLoaded();

            const ui = app.get(UiApi);
            ui.mount(
              () =>
                UiText("[icon=shared] [icon=uiTex] [icon=uiShape] [icon=check]", {
                  font: fontHandle,
                  fontSize: 18,
                  color: "#ffffff",
                  markup: true,
                  resolveIcon: (name) => (name === "shared" ? "icons/sword.png" : undefined),
                }),
              { safeArea: false },
            );

            app.frame(1 / 60);

            expect(uiCalls).toEqual(["uiTex", "uiShape", "check"]);
            expect(swordHandle).toBeGreaterThan(0);
            expect(shieldHandle).toBeGreaterThan(0);

            const textView = findContainer(uiLayer(getPixiRender()), "uiText") as UiTextView;
            expect(textView).toBeDefined();
            expect(textView.inlineCount).toBe(2);
            const firstInline = textView.inlineItems[0];
            const secondInline = textView.inlineItems[1];
            expect(firstInline?.kind).toBe("icon");
            expect(secondInline?.kind).toBe("icon");
            if (firstInline?.kind === "icon") expect(firstInline.shape).toBe(customShape);
            if (secondInline?.kind === "icon") expect(secondInline.shape).toBe(icons.check);

            const { textureOf } = (
              getPixiRender() as unknown as {
                syncContext: { textureOf(handle: number): Texture | undefined };
              }
            ).syncContext;
            const swordTex = textureOf(swordHandle);
            const shieldTex = textureOf(shieldHandle);
            expect(swordTex).toBeDefined();
            expect(shieldTex).toBeDefined();
            const segmentTextures = textView.segments.map((s) => s.texture);
            expect(segmentTextures).toContain(swordTex!);
            expect(segmentTextures).toContain(shieldTex!);
          }),
        ),
      );
    } finally {
      msdf.pageTexture.destroy();
    }
  });
});
