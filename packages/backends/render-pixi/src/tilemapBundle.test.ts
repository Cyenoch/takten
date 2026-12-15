import { describe, expect, test } from "bun:test";
import { assetsPlugin } from "@takten/assets";
import { createApp } from "@takten/core";
import { buildTestApp } from "@takten/core/testing";
import { DEFAULT_LAYERS, headlessRender, Render, view2D } from "@takten/render";
import { spritePlugin } from "@takten/sprite";
import { packCell, spawnTilemap, tilemapPlugin, Tilemaps } from "@takten/tilemap";
import { transformPlugin } from "@takten/transform";
import {
  Container,
  GpuUboSystem,
  Matrix,
  Mesh,
  Texture,
  UniformGroup,
  type Renderer,
} from "pixi.js";

import { DrawList } from "./drawList";
import { createMockGlobalUniforms, withHeadlessDomAdapter } from "./renderTestHarness";
import { createTilemapSync } from "./tilemap";

interface MockBundle {
  readonly id: number;
  readonly stateKey: number;
  readonly device: object;
  readonly label?: string;
}

function createMockWebGPUState(initialDevice = { id: "dev-1" }, initialStateKey = 101) {
  let stateKey = initialStateKey;
  let device = initialDevice;
  let recording = false;
  let bundleCounter = 0;

  const calls: string[] = [];
  const validChecks: unknown[] = [];
  const executedBundles: MockBundle[] = [];

  const gpuUbo = new GpuUboSystem();
  type CapturedBindGroup = {
    _gcLastUsed: number;
    _gpuEntry: unknown;
    resources?: Record<number, unknown>;
  };
  const capturedDrawCalls: Array<{
    geometry?: { buffers?: Array<{ _gcLastUsed: number; _gpuData: Record<number, unknown> }> };
    groups: Array<CapturedBindGroup | undefined>;
  }> = [];

  const encoder = {
    beginBundle(label?: string) {
      if (recording) throw new Error("nested bundle");
      recording = true;
      calls.push(`beginBundle:${label ?? ""}`);
    },
    endBundle() {
      if (!recording) throw new Error("endBundle without beginBundle");
      recording = false;
      const bundle: MockBundle = {
        id: ++bundleCounter,
        stateKey,
        device,
        label: "tile-bundle",
      };
      calls.push(`endBundle:${bundle.id}`);
      return bundle;
    },
    isBundleValid(bundle: MockBundle | undefined) {
      const valid = Boolean(bundle && bundle.stateKey === stateKey && bundle.device === device);
      validChecks.push(valid);
      calls.push(`isBundleValid:${valid}`);
      return valid;
    },
    executeBundle(bundle: MockBundle) {
      calls.push(`executeBundle:${bundle.id}`);
      executedBundles.push(bundle);
    },
    draw(opts: {
      geometry?: { buffers?: Array<{ _gcLastUsed: number; _gpuData: Record<number, unknown> }> };
      shader?: {
        groups?: Record<number, CapturedBindGroup>;
      };
    }) {
      calls.push(recording ? "bundle.draw" : "pass.draw");
      const g0 = opts.shader?.groups?.[0];
      const g1 = opts.shader?.groups?.[1];
      capturedDrawCalls.push({ geometry: opts.geometry, groups: [g0, g1] });
      for (const buf of opts.geometry?.buffers ?? []) {
        buf._gpuData[77] = { destroy() {} };
        buf._gcLastUsed = gcNow;
      }
      if (opts.shader?.groups) {
        for (const group of Object.values(opts.shader.groups)) {
          if (!group) continue;
          group._gpuEntry = { bound: true };
          if (group.resources) {
            for (const res of Object.values(group.resources)) {
              if (res instanceof UniformGroup) {
                gpuUbo.updateUniformGroup(res);
                res._gcLastUsed = gcNow;
              }
            }
          }
        }
      }
    },
  };

  let gcNow = 1000;

  const globalUniforms = createMockGlobalUniforms({
    projectionMatrix: new Matrix(2 / 320, 0, 0, -2 / 180, -1, 1),
  });
  const globalUniformData = globalUniforms.globalUniformData;

  const customRenderInstructions: Array<{ render(r: Renderer): void; isRenderable: boolean }> = [];
  const renderer = {
    name: "webgpu",
    uid: 77,
    _roundPixels: 0,
    gc: {
      get now() {
        return gcNow;
      },
    },
    ubo: gpuUbo,
    encoder,
    globalUniforms,
    renderPipes: {
      batch: { break() {} },
      blendMode: { pushBlendMode() {}, popBlendMode() {} },
      mesh: { addRenderable() {} },
      customRender: {
        addRenderable(c: { render(r: Renderer): void; isRenderable: boolean }) {
          customRenderInstructions.push(c);
        },
      },
    },
  } as unknown as Renderer;

  return {
    renderer,
    gpuUbo,
    encoder,
    calls,
    validChecks,
    executedBundles,
    capturedDrawCalls,
    globalUniformData,
    customRenderInstructions,
    setGcNow: (t: number) => {
      gcNow = t;
    },
    setStateKey: (k: number) => {
      stateKey = k;
    },
    setDevice: (d: { id: string }) => {
      device = d;
    },
  };
}

function setupTilemapScene(tilesetOptions: { animated?: boolean } = {}) {
  const app = buildTestApp(
    createApp({ maxEntities: 16 })
      .use(transformPlugin)
      .use(assetsPlugin)
      .use(spritePlugin)
      .use(headlessRender())
      .use(tilemapPlugin()),
  );
  const { world } = app;
  const containers = DEFAULT_LAYERS.defs.map(() => new Container());
  const drawList = new DrawList(app, containers, DEFAULT_LAYERS.defs);
  const tilemaps = app.get(Tilemaps);

  const tilesetPath = tilemaps.defineTileSet({
    grid: { shape: "square", width: 16, height: 16 },
    sources: {
      "1": {
        texture: "tiles.png",
        columns: 2,
        rows: 1,
        ...(tilesetOptions.animated
          ? {
              tiles: {
                "1,0": {
                  animation: {
                    frames: [
                      { tile: [1, 0], seconds: 0.25 },
                      { tile: [0, 0], seconds: 0.25 },
                    ],
                  },
                },
              },
            }
          : {}),
      },
    },
  });
  const mapHandle = tilemaps.define({
    layers: [
      {
        name: "ground",
        tileset: tilesetPath,
        chunks: { "0,0": ["1:0,0 1:0,0"] },
      },
    ],
  });
  const { layers: spawned } = spawnTilemap(app, { map: mapHandle });
  const layerEntity = spawned[0]!;

  return { app, world, containers, drawList, tilemaps, layerEntity, render: app.get(Render) };
}

function driveDepthContainers(
  containers: readonly Container[],
  renderer: Renderer,
  gpuState: ReturnType<typeof createMockWebGPUState>,
) {
  gpuState.customRenderInstructions.length = 0;
  const instructionSet = { instructions: [], instructionSize: 0 };
  for (const layer of containers) {
    for (const child of layer.children) {
      if (!child.visible) continue;
      (
        child as unknown as {
          groupTransform?: Matrix;
          groupColorAlpha?: number;
          groupBlendMode?: string;
        }
      ).groupTransform = child.localTransform;
      (child as unknown as { groupColorAlpha?: number }).groupColorAlpha = 0xffffffff;
      (child as unknown as { groupBlendMode?: string }).groupBlendMode = "normal";
      child.collectRenderables(instructionSet as never, renderer, null as never);
    }
  }
  for (const target of gpuState.customRenderInstructions) {
    if (target.isRenderable) target.render(renderer);
  }
  return gpuState.customRenderInstructions.length;
}

describe("Static TileLayer WebGPU GPURenderBundle", () => {
  test("records once and replays via executeBundle with isBundleValid check on steady-state frames", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, render } = setupTilemapScene();
      const gpu = createMockWebGPUState();
      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => gpu.renderer,
      });

      const view = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([view]);
      app.step();

      // Frame 1: records bundle and executes it.
      drawList.begin(1);
      sync.update(1);
      drawList.finish();
      drawList.beforeView(view);
      const count1 = driveDepthContainers(containers, gpu.renderer, gpu);
      expect(count1).toBe(1);
      expect(gpu.calls).toEqual([
        "beginBundle:tile-depth-0",
        "bundle.draw",
        "endBundle:1",
        "isBundleValid:true",
        "executeBundle:1",
      ]);

      // Frame 2 & 3 (steady state): NO beginBundle, NO bundle.draw — checks isBundleValid then executeBundle!
      gpu.calls.length = 0;
      drawList.begin(1);
      sync.update(1);
      drawList.finish();
      drawList.beforeView(view);
      driveDepthContainers(containers, gpu.renderer, gpu);
      expect(gpu.calls).toEqual(["isBundleValid:true", "executeBundle:1"]);

      sync.dispose();
    });
  });

  test("invalidates and rebuilds bundle on tile edit, visible chunk change, camera move, format/flipY change, and device loss", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, tilemaps, layerEntity, render } = setupTilemapScene({
        animated: true,
      });
      const gpu = createMockWebGPUState();
      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => gpu.renderer,
      });

      const view = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([view]);
      app.step();

      const stepAndDraw = () => {
        gpu.calls.length = 0;
        drawList.begin(1);
        sync.update(1);
        drawList.finish();
        drawList.beforeView(view);
        return driveDepthContainers(containers, gpu.renderer, gpu);
      };

      // Initial record -> bundle #1
      stepAndDraw();
      expect(gpu.calls).toContain("endBundle:1");

      // 1. Tile data change (chunk.version changes) -> invalidates and rebuilds bundle #2
      tilemaps.setCell(layerEntity, 2, 0, packCell({ source: 1, column: 0, row: 0 }));
      stepAndDraw();
      expect(gpu.calls).toContain("endBundle:2");

      // 2. Visible chunk set change -> invalidates and rebuilds bundle #3
      tilemaps.setCell(layerEntity, 40, 0, packCell({ source: 1, column: 0, row: 0 })); // distant chunk
      render.setViews([
        view2D({
          x: 320,
          y: 0,
          zoom: 1,
          rotation: 0,
          viewport: { x: 0, y: 0, width: 900, height: 180 },
          clearColor: 0,
        }),
      ]);
      stepAndDraw();
      expect(gpu.calls).toContain("endBundle:3");

      // 3. Camera / globalUniforms matrix change -> NO bundle rebuild! Updates UBO and replays bundle #3.
      gpu.globalUniformData.worldTransformMatrix.translate(10, 0);
      stepAndDraw();
      expect(gpu.calls).toEqual(["isBundleValid:true", "executeBundle:3"]);

      // 4. Target format / flipY stateKey mismatch (isBundleValid returns false) -> rebuilds bundle #4
      gpu.setStateKey(202);
      stepAndDraw();
      expect(gpu.calls).toContain("isBundleValid:false");
      expect(gpu.calls).toContain("endBundle:4");

      // 5. WebGPU device loss & replacement -> rebuilds bundle #5
      gpu.setDevice({ id: "dev-2" });
      stepAndDraw();
      expect(gpu.calls).toContain("isBundleValid:false");
      expect(gpu.calls).toContain("endBundle:5");

      // 6. Animated tile placed in layer -> disables bundle mode and falls back to normal MeshPipe (0 customRender bundle instructions)
      tilemaps.setCell(layerEntity, 0, 0, packCell({ source: 1, column: 1, row: 0 }));
      const bundleCountWithAnim = stepAndDraw();
      expect(bundleCountWithAnim).toBe(0);
      expect(gpu.calls).not.toContain("executeBundle:5");

      // 7. Disposing tilemap sync destroys depth containers & releases bundle references cleanly
      sync.dispose();
      for (const layer of containers) {
        expect(layer.children).toHaveLength(0);
      }
    });
  });

  test("WebGL2 renderer never uses GPURenderBundle and keeps normal MeshPipe children", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, render } = setupTilemapScene();
      const glRenderer = {
        name: "webgl",
        renderPipes: {
          batch: { break() {} },
        },
      } as unknown as Renderer;
      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => glRenderer,
      });

      const view = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([view]);
      app.step();
      drawList.begin(1);
      sync.update(1);
      drawList.finish();
      drawList.beforeView(view);

      // Depth container should collect its ChunkMesh child normally via MeshPipe (not customRender)
      const collected: unknown[] = [];
      const mockPipes = {
        mesh: { addRenderable: (m: unknown) => collected.push(m) },
        blendMode: { pushBlendMode() {}, popBlendMode() {} },
        batch: { break() {} },
      };
      const fakeGl = { name: "webgl", renderPipes: mockPipes } as unknown as Renderer;
      for (const layer of containers) {
        for (const child of layer.children) {
          if (child.visible) {
            child.collectRenderables(
              { instructions: [], instructionSize: 0 } as never,
              fakeGl,
              null as never,
            );
          }
        }
      }
      expect(collected.length).toBeGreaterThan(0);
      sync.dispose();
    });
  });

  test("MF-1: bundle UniformGroups match Pixi GlobalUniformSystem & MeshPipe _signature in real GpuUboSystem", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, render } = setupTilemapScene();
      const gpu = createMockWebGPUState();

      // Register Pixi GlobalUniformSystem and MeshPipe UBO sync signatures BEFORE bundle creation.
      const pixiGlobalGroup = new UniformGroup(
        {
          uProjectionMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
          uWorldTransformMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
          uWorldColorAlpha: { value: new Float32Array(4), type: "vec4<f32>" },
          uResolution: { value: [320, 180], type: "vec2<f32>" },
          uOffset: { value: new Float32Array(2), type: "vec2<f32>" },
        },
        { isStatic: true },
      );
      const pixiLocalGroup = new UniformGroup(
        {
          uTransformMatrix: { value: new Matrix(), type: "mat3x3<f32>" },
          uColor: { value: new Float32Array([1, 1, 1, 1]), type: "vec4<f32>" },
          uRound: { value: 0, type: "f32" },
        },
        { isStatic: true },
      );
      gpu.gpuUbo.updateUniformGroup(pixiGlobalGroup);
      gpu.gpuUbo.updateUniformGroup(pixiLocalGroup);

      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => gpu.renderer,
      });

      const view = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([view]);
      app.step();
      drawList.begin(1);
      sync.update(1);
      drawList.finish();
      drawList.beforeView(view);

      // encoder.draw runs gpuUbo.updateUniformGroup on all bundle UniformGroups; must NOT throw uv[name].toArray error!
      expect(() => driveDepthContainers(containers, gpu.renderer, gpu)).not.toThrow();
      const globalRes = gpu.capturedDrawCalls[0]?.groups[0]?.resources?.[0] as UniformGroup;
      const localRes = gpu.capturedDrawCalls[0]?.groups[1]?.resources?.[0] as UniformGroup;
      expect(globalRes.uniforms.uProjectionMatrix).toBeInstanceOf(Matrix);
      expect(globalRes.uniforms.uWorldTransformMatrix).toBeInstanceOf(Matrix);
      expect(localRes.uniforms.uTransformMatrix).toBeInstanceOf(Matrix);
      sync.dispose();
    });
  });

  test("MF-2: bundle replay keeps buffers/bindGroups alive in GC and re-records if GPU entry or buffer data is evicted", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, render } = setupTilemapScene();
      const gpu = createMockWebGPUState();
      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => gpu.renderer,
      });
      const view = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([view]);
      app.step();

      const drawAt = (now: number) => {
        gpu.setGcNow(now);
        gpu.calls.length = 0;
        drawList.begin(1);
        sync.update(1);
        drawList.finish();
        drawList.beforeView(view);
        driveDepthContainers(containers, gpu.renderer, gpu);
      };

      drawAt(1000);
      expect(gpu.calls).toContain("endBundle:1");
      const drawOpts = gpu.capturedDrawCalls[0]!;
      const meshBuf = drawOpts.geometry!.buffers![0]!;
      const globalBindGroup = drawOpts.groups[0]!;
      const localBindGroup = drawOpts.groups[1]!;

      // Replay at gc.now = 2500 updates _gcLastUsed on vertex/index buffers and UniformGroup buffers via BindGroup._touch.
      drawAt(2500);
      expect(gpu.calls).toEqual(["isBundleValid:true", "executeBundle:1"]);
      expect(meshBuf._gcLastUsed).toBe(2500);
      expect((globalBindGroup.resources![0] as UniformGroup)._gcLastUsed).toBe(2500);
      expect((localBindGroup.resources![0] as UniformGroup)._gcLastUsed).toBe(2500);

      // Evicting bindGroup._gpuEntry forces re-record instead of stale executeBundle.
      globalBindGroup._gpuEntry = null;
      drawAt(3000);
      expect(gpu.calls).toContain("beginBundle:tile-depth-0");
      expect(gpu.calls).toContain("endBundle:2");

      // Evicting buffer _gpuData[renderer.uid] also forces re-record.
      const drawOpts2 = gpu.capturedDrawCalls[1]!;
      drawOpts2.geometry!.buffers![0]!._gpuData[gpu.renderer.uid] = null;
      drawAt(3500);
      expect(gpu.calls).toContain("beginBundle:tile-depth-0");
      expect(gpu.calls).toContain("endBundle:3");

      sync.dispose();
    });
  });

  test("MF-3 & MF-4: camera/view switches and ChunkMesh tint/alpha update UBOs with zero bundle re-records", () => {
    withHeadlessDomAdapter(() => {
      const { app, containers, drawList, render } = setupTilemapScene();
      const gpu = createMockWebGPUState();
      const sync = createTilemapSync({
        app,
        drawList,
        layers: containers,
        textureOf: () => Texture.WHITE,
        shaderOf: () => undefined,
        renderer: () => gpu.renderer,
      });

      const viewA = view2D({
        x: 0,
        y: 0,
        zoom: 1,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      const viewB = view2D({
        x: 4,
        y: -2,
        zoom: 2,
        rotation: 0,
        viewport: { x: 0, y: 0, width: 320, height: 180 },
        clearColor: 0,
      });
      render.setViews([viewA]);
      app.step();

      const drawView = (view: ReturnType<typeof view2D>, tx: number, sx: number) => {
        gpu.globalUniformData.worldTransformMatrix.set(sx, 0, 0, sx, tx, 0);
        gpu.calls.length = 0;
        drawList.begin(1);
        sync.update(1);
        drawList.finish();
        drawList.beforeView(view);
        driveDepthContainers(containers, gpu.renderer, gpu);
      };

      drawView(viewA, 0, 1);
      expect(gpu.calls).toContain("endBundle:1");

      const localGroup = gpu.capturedDrawCalls[0]!.groups[1]!.resources![0] as UniformGroup;
      const globalGroup = gpu.capturedDrawCalls[0]!.groups[0]!.resources![0] as UniformGroup;
      // Find ChunkMesh and check groupColorAlpha propagated to uColor!
      const meshes = containers.flatMap((c) => c.children).flatMap((c) => c.children) as Mesh[];
      expect(meshes.length).toBeGreaterThan(0);
      meshes[0]!.groupColorAlpha = 0x80996633;

      // View B (different world matrix + zoom + chunk tint) -> 0 bundle re-records!
      drawView(viewB, -16, 2);
      expect(gpu.calls).toEqual(["isBundleValid:true", "executeBundle:1"]);
      expect((globalGroup.uniforms.uWorldTransformMatrix as Matrix).tx).toBe(-16);
      expect((globalGroup.uniforms.uWorldTransformMatrix as Matrix).a).toBe(2);
      const uColor = localGroup.uniforms.uColor as Float32Array;
      const a = 0x80 / 255;
      expect(uColor[0]).toBeCloseTo((0x33 / 255) * a, 3);
      expect(uColor[1]).toBeCloseTo((0x66 / 255) * a, 3);
      expect(uColor[2]).toBeCloseTo((0x99 / 255) * a, 3);
      expect(uColor[3]).toBeCloseTo(a, 3);

      // Switch back to View A -> still 0 bundle re-records!
      drawView(viewA, 0, 1);
      expect(gpu.calls).toEqual(["isBundleValid:true", "executeBundle:1"]);
      expect((globalGroup.uniforms.uWorldTransformMatrix as Matrix).tx).toBe(0);
      expect((globalGroup.uniforms.uWorldTransformMatrix as Matrix).a).toBe(1);

      sync.dispose();
    });
  });
});
