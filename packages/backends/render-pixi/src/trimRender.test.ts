import { expect, test } from "bun:test";
import { Assets, assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { SpriteNormal, light2dPlugin } from "@takten/light2d";
import { ParticleEmitter, particlesPlugin, Particles } from "@takten/particles";
import {
  DEFAULT_LAYERS,
  createCanvasTexture,
  defineShader,
  headlessRender,
  Material,
  Render,
  type ShaderDef,
} from "@takten/render";
import {
  AfterImage2D,
  NineSlice,
  Sprite,
  SpriteOutline,
  spritePlugin,
  TilingSprite,
} from "@takten/sprite";
import { addTransform, transformPlugin } from "@takten/transform";
import { Effect, Exit, Scope } from "effect";
import {
  BatchableMesh,
  Container,
  ImageSource,
  InstructionSet,
  Matrix,
  Mesh,
  Rectangle,
  Texture,
  type BatchableQuadElement,
} from "pixi.js";

import { EngineBatcher } from "./batcher";
import { BatchSprite, ColorMesh } from "./batchNodes";
import { DrawList } from "./drawList";
import { createMaterialSync } from "./materials";
import { MeshNode, meshFragment } from "./meshNode";
import { meshWgsl } from "./meshNode.wgsl";
import { NormalPass } from "./normals";
import { createParticleSync } from "./particles";
import { loadWebGPU } from "./programs";
import { createMockShadedWebGLRenderer, withHeadlessDomAdapter } from "./renderTestHarness";
import { createSliceSync } from "./slices";
import { shadedFragment, shadedUniforms } from "./shadedShader";
import { shadedWgsl } from "./shadedShader.wgsl";
import { ShadedSprite, ShadedSpritePipe } from "./shadedSprites";
import { createSpriteSync } from "./sprites";
import { createTextureLoader } from "./textures";
import { imageMesh } from "./ui";

function makeFakeSource(width: number, height: number): ImageSource {
  return new ImageSource({
    resource: { width, height } as HTMLImageElement,
    autoGenerateMipmaps: false,
  });
}

function makeTrimmedAtlasTexture(
  source: ImageSource,
  frame: readonly [number, number, number, number],
  orig: readonly [number, number],
  trim: readonly [number, number],
): Texture {
  const [fx, fy, fw, fh] = frame;
  const [ow, oh] = orig;
  const [tx, ty] = trim;
  return new Texture({
    source,
    frame: new Rectangle(fx, fy, fw, fh),
    orig: new Rectangle(0, 0, ow, oh),
    trim: new Rectangle(tx, ty, fw, fh),
  });
}

function makeUntrimmedTexture(width: number, height: number): Texture {
  return new Texture({
    source: makeFakeSource(width, height),
    frame: new Rectangle(0, 0, width, height),
  });
}

function expectMat2dMulPoint(
  m: { a: number; b: number; c: number; d: number; tx: number; ty: number },
  x: number,
  y: number,
): [number, number] {
  return [m.a * x + m.c * y + m.tx, m.b * x + m.d * y + m.ty];
}

test("createTextureLoader builds Pixi Texture({ source, frame, orig, trim }) and preserves logical size", async () => {
  const scope = Scope.makeUnsafe();
  try {
    const loader = await Effect.runPromise(
      createTextureLoader(
        {
          fetchBytes: Effect.die,
          texturePath: (p) =>
            p === "hero.png" ? "atlas/main-0.webp#xywh=16,32,20,12&trim=10,14,64,48" : p,
          loadImage: () =>
            Effect.succeed({
              source: { width: 128, height: 128 } as HTMLImageElement,
              width: 128,
              height: 128,
            }),
        },
        "linear",
        () => false,
        false,
      ).pipe(Scope.provide(scope)),
    );

    const tex = await Effect.runPromise(loader.load("hero.png", (ask) => ask()));
    expect([tex.frame.x, tex.frame.y, tex.frame.width, tex.frame.height]).toEqual([16, 32, 20, 12]);
    expect([tex.orig.width, tex.orig.height]).toEqual([64, 48]);
    expect([tex.trim!.x, tex.trim!.y, tex.trim!.width, tex.trim!.height]).toEqual([10, 14, 20, 12]);
    expect(tex.width).toBe(64);
    expect(tex.height).toBe(48);
    expect([tex.uvs.x0, tex.uvs.y0, tex.uvs.x2, tex.uvs.y2]).toEqual([
      16 / 128,
      32 / 128,
      36 / 128,
      44 / 128,
    ]);
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
  }
});

test("EngineBatcher.packQuadAttributes and SpriteSync place trimmed quads identically to untrimmed opaque regions across anchor, flip, rotation, and scale", () => {
  withHeadlessDomAdapter(() => {
    const atlasSource = makeFakeSource(128, 128);
    const trimmedTex = makeTrimmedAtlasTexture(atlasSource, [16, 32, 20, 12], [64, 48], [10, 14]);
    const untrimmedTex = makeUntrimmedTexture(64, 48);

    const batcher = new EngineBatcher({ maxTextures: 16 });
    const expectMatches = (
      anchorX: number,
      anchorY: number,
      flipX: boolean,
      flipY: boolean,
      rotation: number,
      scaleX: number,
      scaleY: number,
    ) => {
      const spriteTrim = new BatchSprite({ texture: trimmedTex });
      spriteTrim.anchor.set(anchorX, anchorY);
      const spriteUntrim = new BatchSprite({ texture: untrimmedTex });
      spriteUntrim.anchor.set(anchorX, anchorY);

      const m = new Matrix()
        .scale(flipX ? -scaleX : scaleX, flipY ? -scaleY : scaleY)
        .rotate(rotation)
        .translate(100, 200);

      const f32Trim = new Float32Array(28);
      const u32Trim = new Uint32Array(f32Trim.buffer);
      batcher.packQuadAttributes(
        {
          renderable: spriteTrim,
          texture: trimmedTex,
          bounds: spriteTrim.visualBounds,
          transform: m,
          color: 0xffffffff,
          roundPixels: 0,
        } as unknown as BatchableQuadElement & {
          color: number;
          roundPixels: number;
          transform: Matrix;
        },
        f32Trim,
        u32Trim,
        0,
        0,
      );

      // Compute exact world corners of the [10..30) x [14..26) region inside the 64x48 untrimmed sprite
      const ux0 = 10 - anchorX * 64;
      const uy0 = 14 - anchorY * 48;
      const ux1 = ux0 + 20;
      const uy1 = uy0 + 12;
      const expectedCorners = [
        ...expectMat2dMulPoint(m, ux0, uy0),
        ...expectMat2dMulPoint(m, ux1, uy0),
        ...expectMat2dMulPoint(m, ux1, uy1),
        ...expectMat2dMulPoint(m, ux0, uy1),
      ];
      const actualCorners = [
        f32Trim[0]!,
        f32Trim[1]!,
        f32Trim[7]!,
        f32Trim[8]!,
        f32Trim[14]!,
        f32Trim[15]!,
        f32Trim[21]!,
        f32Trim[22]!,
      ];
      for (let i = 0; i < 8; i++) {
        expect(actualCorners[i]!).toBeCloseTo(expectedCorners[i]!, 4);
      }
      // Trimmed quad area is smaller than untrimmed sprite quad
      expect(spriteTrim.visualBounds.maxX - spriteTrim.visualBounds.minX).toBe(20);
      expect(spriteTrim.visualBounds.maxY - spriteTrim.visualBounds.minY).toBe(12);
      expect(spriteUntrim.visualBounds.maxX - spriteUntrim.visualBounds.minX).toBe(64);
      expect(spriteUntrim.visualBounds.maxY - spriteUntrim.visualBounds.minY).toBe(48);
      // UVs strictly sample packed atlas rect
      expect(f32Trim[2]).toBeCloseTo(16 / 128, 5);
      expect(f32Trim[3]).toBeCloseTo(32 / 128, 5);
      expect(f32Trim[16]).toBeCloseTo(36 / 128, 5);
      expect(f32Trim[17]).toBeCloseTo(44 / 128, 5);
    };

    expectMatches(0, 0, false, false, 0, 1, 1);
    expectMatches(0.5, 0.5, true, false, 0.7, 2, 1.5);
    expectMatches(0.25, 0.75, false, true, -0.4, 1.2, 0.8);
    expectMatches(1, 1, true, true, Math.PI / 3, 3, 2);
  });
});

test("ShadedSprite and MeshNode emit trimmed quad geometry with logical untrimmed UVs and uSize", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    const batchedShader = defineShader({
      name: "trimBatched",
      uniforms: { uAmount: "float" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) * uAmount; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) * uAmount; }",
    });
    const largeShader = defineShader({
      name: "trimLarge80",
      uniforms: { uBig: { type: "vec4[]", length: 20 } },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + uBig[0]; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uBig[0]; }",
    });

    const app = buildTestApp(
      createApp({ maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(light2dPlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const atlasSource = makeFakeSource(128, 128);
    const trimmedTex = makeTrimmedAtlasTexture(atlasSource, [16, 32, 20, 12], [64, 48], [10, 14]);
    const shaders = new Map<number, ShaderDef>([
      [1, batchedShader],
      [2, largeShader],
    ]);
    const sync = createMaterialSync({
      app,
      drawList,
      layers: containers,
      textureOf: () => trimmedTex,
      textureSize: () => ({ width: trimmedTex.width, height: trimmedTex.height }),
      shaderOf: (h) => shaders.get(h),
      renderer: () => undefined,
    });

    const eBatched = world.spawn();
    addTransform(world, eBatched, { x: 100, y: 200, scaleX: 2, scaleY: 2 });
    world.add(eBatched, Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5, flipX: true });
    world.add(eBatched, Material, { shader: 1 });

    const eMesh = world.spawn();
    addTransform(world, eMesh, { x: 100, y: 200, scaleX: 2, scaleY: 2 });
    world.add(eMesh, Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5, flipX: true });
    world.add(eMesh, Material, { shader: 2 });

    app.step();
    drawList.begin(1);
    sync.update(1);
    drawList.finish();

    const shadedSprite = containers
      .flatMap((c) => c.children)
      .find((c): c is ShadedSprite => c instanceof ShadedSprite)!;
    const customMesh = containers
      .flatMap((c) => c.children)
      .find((c): c is Mesh => c instanceof Mesh)!;
    expect(shadedSprite).toBeDefined();
    expect(customMesh).toBeDefined();

    const recorded = new Set<number>();
    drawList.visitDrawnSprites(({ entity, texture, anchor, trim, matrix }) => {
      recorded.add(entity);
      expect(texture).toBe(1);
      expect(anchor).toEqual([32, 24]);
      expect(trim).toEqual([10, 14, 20, 12]);
      expect(matrix).toMatchObject({ a: -2, d: 2, tx: 100, ty: 200 });
      return true;
    });
    expect(recorded).toEqual(new Set([eBatched, eMesh]));

    // 1) Verify MeshNode (over-16-float path) positions shrunk to trimmed rect & UVs in logical [0..1]
    const meshPos = Array.from(customMesh.geometry.positions);
    const meshUvs = Array.from(customMesh.geometry.uvs);
    const ux0 = 10 - 0.5 * 64; // -22
    const uy0 = 14 - 0.5 * 48; // -10
    expect(meshPos).toEqual([ux0, uy0, ux0 + 20, uy0, ux0 + 20, uy0 + 12, ux0, uy0 + 12]);
    expect(meshUvs[0]!).toBeCloseTo(10 / 64, 5);
    expect(meshUvs[1]!).toBeCloseTo(14 / 48, 5);
    expect(meshUvs[4]!).toBeCloseTo(30 / 64, 5);
    expect(meshUvs[5]!).toBeCloseTo(26 / 48, 5);
    // MeshShader uTextureMatrix maps logical UV back to packed atlas rect [16/128..36/128, 32/128..44/128]
    const mapped0 = trimmedTex.textureMatrix.mapCoord.apply({ x: meshUvs[0]!, y: meshUvs[1]! });
    const mapped2 = trimmedTex.textureMatrix.mapCoord.apply({ x: meshUvs[4]!, y: meshUvs[5]! });
    expect(mapped0.x).toBeCloseTo(16 / 128, 5);
    expect(mapped0.y).toBeCloseTo(32 / 128, 5);
    expect(mapped2.x).toBeCloseTo(36 / 128, 5);
    expect(mapped2.y).toBeCloseTo(44 / 128, 5);

    // 2) Verify ShadedSprite writes trimmed matrix/move, logical uSize, and aTrimUv
    const glMock = createMockShadedWebGLRenderer();
    const pipe = new ShadedSpritePipe(glMock.renderer);
    // Simulate Pixi renderGroup transform update before pipe execution
    shadedSprite.relativeGroupTransform.copyFrom(shadedSprite.localTransform);
    const set = new InstructionSet();
    pipe.addRenderable(shadedSprite, set);
    pipe.execute(set.instructions[0] as never);
    const drawnFloats = glMock.getLastBoundFloats();

    expect(drawnFloats).toBeDefined();
    // flipX with scale 2 -> m.a = -2, m.d = 2, tx = 100, ty = 200
    // quad spans [100 + (-2)*(-22) .. 100 + (-2)*(-2)] = [144 .. 104], y = [180 .. 204]
    expect(drawnFloats![0]).toBeCloseTo(-2 * 20, 4); // a * trimW
    expect(drawnFloats![1]).toBeCloseTo(0, 4);
    expect(drawnFloats![2]).toBeCloseTo(0, 4);
    expect(drawnFloats![3]).toBeCloseTo(2 * 12, 4); // d * trimH
    expect(drawnFloats![4]).toBeCloseTo(100 + -2 * ux0, 4);
    expect(drawnFloats![5]).toBeCloseTo(200 + 2 * uy0, 4);
    expect(drawnFloats![6]).toBe(64); // uSize.x stays logical untrimmed width
    expect(drawnFloats![7]).toBe(48); // uSize.y stays logical untrimmed height
    expect(drawnFloats![20]).toBeCloseTo(10 / 64, 5); // aTrimUv.x
    expect(drawnFloats![21]).toBeCloseTo(14 / 48, 5); // aTrimUv.y
    expect(drawnFloats![22]).toBeCloseTo(20 / 64, 5); // aTrimUv.z
    expect(drawnFloats![23]).toBeCloseTo(12 / 48, 5); // aTrimUv.w

    const wgsl = shadedWgsl(batchedShader, 1, shadedUniforms());
    expect(wgsl).toContain("aTrimUv");

    // Logical bounds reported by drawnPartsOf match untrimmed 64x48 across BatchSprite, ShadedSprite, and MeshNode
    expect(drawList.drawnPartsOf(eBatched)[0]!.bounds).toEqual({
      x: -32,
      y: -24,
      width: 64,
      height: 48,
    });
    expect(drawList.drawnPartsOf(eMesh)[0]!.bounds).toEqual({
      x: -32,
      y: -24,
      width: 64,
      height: 48,
    });

    pipe.destroyInstructionSet(set);
    pipe.destroy();
    sync.dispose();
  });
});

test("SpriteSync outlines, afterimages, NormalPass, and slices fallback handle trimmed textures safely", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp({ maxEntities: 64 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(light2dPlugin)
        .use(headlessRender()),
    );
    const { world } = app;
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const diffuseSource = makeFakeSource(128, 128);
    const normalSource = makeFakeSource(128, 128);
    const diffuseTex = makeTrimmedAtlasTexture(diffuseSource, [16, 32, 20, 12], [64, 48], [10, 14]);
    const normalTex = makeTrimmedAtlasTexture(normalSource, [40, 64, 20, 12], [64, 48], [10, 14]);

    const textures = new Map<number, Texture>([
      [1, diffuseTex],
      [2, normalTex],
    ]);
    const syncCtx = {
      app,
      drawList,
      layers: containers,
      textureOf: (h: number) => textures.get(h),
      textureSize: (h: number) => {
        const t = textures.get(h);
        return t && { width: t.width, height: t.height };
      },
      shaderOf: () => undefined,
      renderer: () => undefined,
    };

    const spriteSync = createSpriteSync(syncCtx);
    const sliceSync = createSliceSync(syncCtx);
    const normalPass = new NormalPass(app, (h) => textures.get(h), drawList);

    const eSprite = world.spawn();
    addTransform(world, eSprite, { x: 50, y: 60 });
    world.add(eSprite, Sprite, { texture: 1, anchorX: 0.5, anchorY: 0.5 });
    world.add(eSprite, SpriteOutline, { color: 0x00ff00, width: 2 });
    world.add(eSprite, AfterImage2D, { color: 0xff0000, alpha: 0.5, seconds: 0.5, count: 2 });
    world.add(eSprite, SpriteNormal, { texture: 2, strength: 1, specular: 0.2 });

    // Even if NineSlice is ever handed a trimmed texture at runtime, MeshNode must fall back to MeshShader (uClampFrame)
    const eSlice = world.spawn();
    addTransform(world, eSlice, { x: 200, y: 100 });
    world.add(eSlice, Sprite, { texture: 1 });
    world.add(eSlice, NineSlice, { width: 80, height: 60, left: 4, top: 4, right: 4, bottom: 4 });

    // TilingSprite < 1 tile handed a trimmed texture must also avoid un-clamped batching
    const eTile = world.spawn();
    addTransform(world, eTile, { x: 300, y: 100 });
    world.add(eTile, Sprite, { texture: 1 });
    world.add(eTile, TilingSprite, { width: 16, height: 16 });

    app.step();
    drawList.begin(1);
    spriteSync.update(1);
    sliceSync.update(1);
    drawList.finish();

    const submitted: unknown[] = [];
    drawList.visitDrawnSprites((sprite) => {
      submitted.push(sprite);
      return true;
    });
    expect(submitted).toContainEqual(
      expect.objectContaining({
        entity: eSprite,
        world: "game",
        texture: 1,
        anchor: [32, 24],
        trim: [10, 14, 20, 12],
        matrix: expect.objectContaining({ tx: 50, ty: 60 }),
      }),
    );
    expect(normalPass.prepare([0])).toBe(true);
    const meshes = containers
      .flatMap((c) => c.children)
      .filter((c): c is Mesh => c instanceof Mesh);
    const sliceMesh = meshes.find((m) => m.shader !== null);
    expect(sliceMesh).toBeDefined();

    const parts = drawList.drawnPartsOf(eSprite);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.bounds).toEqual({ x: -32, y: -24, width: 64, height: 48 });

    normalPass.dispose();
    sliceSync.dispose();
    spriteSync.dispose();
  });
});

test("MeshShader and ShadedSprite enforce transparent margins only on trimmed sides (GLSL & WGSL) and ui.ts imageMesh trims non-sliced icons", async () => {
  await loadWebGPU();
  withHeadlessDomAdapter(() => {
    const shader = defineShader({
      name: "trimMarginCheck",
      uniforms: { uBias: "float" },
      fragment: "vec4 effect(vec2 uv) { return source(uv) + uBias; }",
      wgsl: "fn effect(uv: vec2<f32>) -> vec4<f32> { return source(uv) + uBias; }",
    });

    // Partial trim: left (10 > 0) and bottom (14 + 20 = 34 < 48) trimmed; top (0) and right (10 + 54 = 64) untrimmed
    const partialTex = makeTrimmedAtlasTexture(
      makeFakeSource(128, 128),
      [4, 8, 54, 20],
      [64, 48],
      [10, 0],
    );
    const meshNode = new MeshNode();
    meshNode.update([1], () => ({
      positions: new Float32Array([0, 0, 10, 0, 10, 10, 0, 10]),
      uvs: new Float32Array([0, 0, 1, 0, 1, 1, 0, 1]),
      indices: new Uint32Array([0, 1, 2, 0, 2, 3]),
      colors: undefined,
      color: 0xffffffff,
    }));
    meshNode.draw(partialTex, 0, 0, 0xffffff, 1, {
      def: shader,
      map: Texture.EMPTY,
      params: new Float32Array([0]),
      time: 0,
    });
    const meshUniforms = (
      meshNode.mesh.shader!.resources.meshValues as { uniforms: { uTrimBounds: Float32Array } }
    ).uniforms;
    expect(meshUniforms.uTrimBounds[0]!).toBeCloseTo(10 / 64, 5); // left trimmed -> cutoff
    expect(meshUniforms.uTrimBounds[1]!).toBeLessThan(-1e5); // top untrimmed -> edge clamp
    expect(meshUniforms.uTrimBounds[2]!).toBeGreaterThan(1e5); // right untrimmed -> edge clamp
    expect(meshUniforms.uTrimBounds[3]!).toBeCloseTo(20 / 48, 5); // bottom trimmed -> cutoff

    // GLSL & WGSL source(p) in MeshShader & ShadedSprite both emit trim-bounds cutoff with highp guard intact
    const mGlsl = meshFragment(shader);
    expect(mGlsl.startsWith("#version 300 es\nprecision highp float;\n")).toBe(true);
    expect(mGlsl).toContain("uTrimBounds");
    const mWgsl = meshWgsl(
      false,
      meshNode.mesh.shader!.resources.meshValues.uniforms as never,
      shader,
    );
    expect(mWgsl).toContain("meshValues.uTrimBounds");

    const sGlsl = shadedFragment(shader);
    expect(sGlsl.startsWith("#version 300 es\nprecision highp float;\n")).toBe(true);
    expect(sGlsl).toContain("vTrimBounds");
    const sWgsl = shadedWgsl(shader, 1, shadedUniforms());
    expect(sWgsl).toContain("aTrimBounds");
    expect(sWgsl).toContain("trimBounds");

    // ShadedSpritePipe writes aTrimBounds into per-instance buffer
    const s = new ShadedSprite();
    s.texture = partialTex;
    s.shade(shader, Texture.EMPTY);
    const glMock = createMockShadedWebGLRenderer();
    const pipe = new ShadedSpritePipe(glMock.renderer);
    const set = new InstructionSet();
    pipe.addRenderable(s, set);
    pipe.execute(set.instructions[0] as never);
    const shadedFloats = glMock.getLastBoundFloats();
    // aTrimBounds sits at words 24..27
    expect(shadedFloats![24]!).toBeCloseTo(10 / 64, 5);
    expect(shadedFloats![25]!).toBeLessThan(-1e5);
    expect(shadedFloats![26]!).toBeGreaterThan(1e5);
    expect(shadedFloats![27]!).toBeCloseTo(20 / 48, 5);

    // ui.ts imageMesh clips non-sliced, non-tiled icon quads to trimmed bounds
    const uiTex = makeTrimmedAtlasTexture(
      makeFakeSource(128, 128),
      [16, 32, 20, 12],
      [64, 48],
      [10, 14],
    );
    const uiMesh = imageMesh(
      {
        texture: 1,
        width: 64,
        height: 48,
        fit: "fill",
        imageScale: 1,
        slice: undefined,
        flipX: false,
        flipY: false,
      },
      { x: 0, y: 0, width: 64, height: 48 },
      uiTex,
    )!;
    expect(Array.from(uiMesh.positions)).toEqual([10, 14, 30, 14, 30, 26, 10, 26]);
    expect(uiMesh.uvs[0]!).toBeCloseTo(10 / 64, 5);
    expect(uiMesh.uvs[1]!).toBeCloseTo(14 / 48, 5);

    pipe.destroyInstructionSet(set);
    pipe.destroy();
    meshNode.destroy();
  });
});

test("ParticleNode leaves pre-transformed atlas UVs untouched by Pixi BatchableMesh and OutlineNode remaps isSimple extrude:0 single-frame atlases", () => {
  withHeadlessDomAdapter(() => {
    // 1. ParticleNode: trimmed atlas particle must NOT be double-transformed by BatchableMesh
    const atlasSource = makeFakeSource(128, 128);
    const particleTex = makeTrimmedAtlasTexture(atlasSource, [16, 32, 20, 12], [64, 48], [10, 14]);
    const singleSource = makeFakeSource(20, 12);
    const simpleTrimTex = makeTrimmedAtlasTexture(singleSource, [0, 0, 20, 12], [64, 48], [10, 14]);
    expect(simpleTrimTex.textureMatrix.isSimple).toBe(true);

    const app = buildTestApp(
      createApp({ maxEntities: 32 })
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(particlesPlugin())
        .use(headlessRender()),
    );
    const { world } = app;
    const assets = app.get(Assets);
    const sparkHandle = assets.texture("spark.png");
    const heroHandle = assets.texture("hero-single.png");
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const textures = new Map<number, Texture>([
      [sparkHandle, particleTex],
      [heroHandle, simpleTrimTex],
    ]);
    const textureOf = (h: number) => textures.get(h);
    const textureSize = (h: number) => {
      const tex = textures.get(h);
      return tex ? { width: tex.orig.width, height: tex.orig.height } : undefined;
    };
    const particleSync = createParticleSync({
      app,
      drawList,
      layers: containers,
      textureOf,
      textureSize,
      shaderOf: () => undefined,
      renderer: () => undefined,
    });
    const spriteSync = createSpriteSync({
      app,
      drawList,
      layers: containers,
      textureOf,
      textureSize,
      shaderOf: () => undefined,
      renderer: () => undefined,
    });

    const particles = app.get(Particles);
    const effect = particles.effects.inline({
      max: 4,
      lifetime: 10,
      loop: false,
      bursts: [{ at: 0, count: 1 }],
      textures: ["spark.png"],
      speed: 0,
    });
    const emitter = world.spawn();
    addTransform(world, emitter, { x: 100, y: 100 });
    world.add(emitter, ParticleEmitter, { effect });

    const hero = world.spawn();
    addTransform(world, hero, { x: 50, y: 60 });
    world.add(hero, Sprite, { texture: heroHandle, anchorX: 0.5, anchorY: 0.5 });
    world.add(hero, SpriteOutline, { color: 0xff0000, width: 2, alpha: 1 });

    app.frame(1 / 60);
    drawList.begin(1);
    particleSync.update(1);
    spriteSync.update(1);
    drawList.finish();

    const meshes = containers
      .flatMap((c) => c.children)
      .filter((c): c is ColorMesh => c instanceof ColorMesh);
    const particleMesh = meshes.find(
      (m) => m.geometry.positions.length >= 8 && m.texture.source === atlasSource,
    );
    const outlineMesh = meshes.find(
      (m) => m.geometry.uvs.length === 8 * 8 && m.texture === simpleTrimTex,
    );
    expect(particleMesh).toBeDefined();
    expect(outlineMesh).toBeDefined();

    // Feed particle mesh into Pixi's BatchableMesh: UVs must remain in [16/128..36/128, 32/128..44/128]
    const batchable = new BatchableMesh();
    batchable.geometry = particleMesh!.geometry;
    batchable.setTexture(particleMesh!.texture);
    expect(particleMesh!.texture.textureMatrix.isSimple).toBe(true);
    const batchedUvs = batchable.uvs;
    expect(batchedUvs[0]!).toBeCloseTo(16 / 128, 5);
    expect(batchedUvs[1]!).toBeCloseTo(32 / 128, 5);
    expect(batchedUvs[4]!).toBeCloseTo(36 / 128, 5);
    expect(batchedUvs[5]!).toBeCloseTo(44 / 128, 5);

    // OutlineNode on isSimple extrude:0 single-frame trimmed texture must remap logical UVs into [0..1]
    const outUvs = outlineMesh!.geometry.uvs;
    expect(outUvs[0]!).toBeCloseTo(0.5 / 20, 4);
    expect(outUvs[1]!).toBeCloseTo(0.5 / 12, 4);
    expect(outUvs[4]!).toBeCloseTo(1 - 0.5 / 20, 4);
    expect(outUvs[5]!).toBeCloseTo(1 - 0.5 / 12, 4);

    particleSync.dispose();
    spriteSync.dispose();
  });
});

test("a runtime-textured burst draws ink behind its fill and removes both when cleared", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(particlesPlugin())
        .use(headlessRender()),
    );
    const liveTexture = createCanvasTexture(app.get(Render), { width: 12, height: 8 });
    const texture = makeUntrimmedTexture(12, 8);
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const sync = createParticleSync({
      app,
      drawList,
      layers: containers,
      textureOf: (handle) => (handle === liveTexture.handle ? texture : undefined),
      textureSize: () => undefined,
      shaderOf: () => undefined,
      renderer: () => undefined,
    });
    const particles = app.get(Particles);
    const effect = particles.effects.inline({
      max: 4,
      lifetime: 1,
      loop: false,
      bursts: [{ at: 0, count: 1 }],
      textureHandle: liveTexture.handle,
      outline: { width: 2, color: "#17204a" },
      alpha: 0.5,
    });
    particles.burst(effect, { x: 20, y: 20 });
    const frame = () => {
      app.frame(0);
      drawList.begin(1);
      sync.update(1);
      drawList.finish();
      return containers
        .flatMap((c) => c.children)
        .filter((c): c is ColorMesh => c instanceof ColorMesh && c.visible);
    };
    const meshes = frame().sort((a, b) => a.zIndex - b.zIndex);
    expect(meshes).toHaveLength(2);
    const [ink, fill] = meshes;
    expect(fill!.texture.source).toBe(texture.source);
    expect(ink!.texture.source).toBe(texture.source);
    expect(Math.min(...ink!.geometry.positions)).toBeLessThan(
      Math.min(...fill!.geometry.positions),
    );
    expect(ColorMesh.colorsOf({ renderable: ink })?.[0]).toBe(0x804a2017);
    particles.clear();
    expect(frame()).toHaveLength(0);
    sync.dispose();
    liveTexture.dispose();
  });
});

test("bursts that look alike share one mesh and keep their own place, tint and alpha", () => {
  withHeadlessDomAdapter(() => {
    const app = buildTestApp(
      createApp()
        .use(transformPlugin)
        .use(assetsPlugin)
        .use(spritePlugin)
        .use(particlesPlugin())
        .use(headlessRender()),
    );
    const assets = app.get(Assets);
    const dot = makeUntrimmedTexture(4, 4);
    const ring = makeUntrimmedTexture(6, 6);
    const textures = new Map([
      [assets.texture("dot.png"), dot],
      [assets.texture("ring.png"), ring],
    ]);
    const containers = DEFAULT_LAYERS.defs.map(() => new Container());
    const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
    const sync = createParticleSync({
      app,
      drawList,
      layers: containers,
      textureOf: (handle) => textures.get(handle),
      textureSize: () => undefined,
      shaderOf: () => undefined,
      renderer: () => undefined,
    });
    const particles = app.get(Particles);
    const effect = (texture: string) =>
      particles.effects.inline({
        max: 4,
        lifetime: 1,
        loop: false,
        bursts: [{ at: 0, count: 1 }],
        textures: [texture],
        speed: 0,
      });
    const dots = effect("dot.png");
    particles.burst(dots, { x: 10, y: 20, tint: 0xff0000 });
    particles.burst(dots, { x: 30, y: 40, tint: 0x00ff00 });
    particles.burst(effect("ring.png"), { x: 50, y: 60 });
    particles.burst(dots, { x: 70, y: 80, zIndex: 3 });
    app.frame(0);
    drawList.begin(1);
    sync.update(1);
    drawList.finish();
    const meshes = containers
      .flatMap((c) => c.children)
      .filter((c): c is ColorMesh => c instanceof ColorMesh && c.visible);
    const quads = (m: ColorMesh) =>
      m.geometry.positions.filter((v, i) => i % 2 === 0 && v !== 0).length / 4;
    // Two dots together; the ring has another texture and the last dot another zIndex.
    expect(meshes.map(quads).sort()).toEqual([1, 1, 2]);
    const shared = meshes.find((m) => quads(m) === 2)!;
    const centre = (q: number) => [
      (shared.geometry.positions[8 * q]! + shared.geometry.positions[8 * q + 4]!) / 2,
      (shared.geometry.positions[8 * q + 1]! + shared.geometry.positions[8 * q + 5]!) / 2,
    ];
    expect([centre(0), centre(1)]).toEqual([
      [10, 20],
      [30, 40],
    ]);
    const colors = ColorMesh.colorsOf({ renderable: shared })!;
    // 0xAABBGGRR: red, then green.
    expect([colors[0], colors[4]]).toEqual([0xff0000ff, 0xff00ff00]);
    sync.dispose();
  });
});
