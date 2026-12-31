import { Camera2D, Camera3D } from "@takten/camera";
import { bindParticles3D, Primitive3D, Surface3D, type ParticleRows3D } from "@takten/graphics3d";
import { FrameSubmissions, surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D } from "@takten/transform";
import {
  InstancedMesh,
  Mesh,
  MeshBasicMaterial,
  PlaneGeometry,
  type Camera,
  type Scene,
} from "three";
import type { PixiRender } from "../src/index";
import { check, close } from "./report";
import { BACKEND, makeApp } from "./scene";

declare const TEST_LENS: SurfaceProgram;

export async function particleCaptureOverlays() {
  const s = await makeApp(288, 96, { graphics3D: true });
  const { app, world, render } = s;
  const pixi = render as PixiRender;
  const helper = new Mesh(new PlaneGeometry(2, 2), new MeshBasicMaterial({ color: 0xff0000 }));
  helper.position.z = 0.6;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("low");
    for (let i = 0; i < 3; i++) {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: 4, x: i / 8 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        near: 0.1,
        far: 10,
        viewportX: i / 3,
        viewportWidth: 1 / 3,
        order: i,
      });
    }
    const base = world.spawn();
    addTransform3D(world, base);
    world.add(base, Primitive3D, { kind: "plane" });
    world.add(base, Surface3D, { kind: "basic", color: 0x0000ff });

    async function compare(input: "soft depth" | "refraction") {
      s.frame();
      const clean = await s.pixels();
      const reference = clean.at(48, 48);
      let attached = 0;
      function attach(scene: Scene, camera: Camera) {
        // The middle view has a clean capture. The last view is over budget.
        if (camera.position.x === 0.125) return;
        scene.add(helper);
        attached++;
        return () => helper.removeFromParent();
      }
      if (input === "soft depth") pixi.setSpatialOverlay(attach);
      const remove = input === "refraction" ? pixi.addSpatialOverlay(attach) : undefined;
      render.requestFrameDiagnostic();
      s.frame();
      const views = render.consumeFrameDiagnostic()?.spatial?.views;
      pixi.setSpatialOverlay(undefined);
      remove?.();
      // Each admitted view needs depth. Count the native transfers independently
      // of the color copies used to publish the view and read back the final PNG.
      let depthCopies = 0;
      let restore: () => void;
      if (BACKEND === "webgpu") {
        const encoder = GPUCommandEncoder.prototype;
        const copy = encoder.copyTextureToTexture;
        encoder.copyTextureToTexture = function (...args) {
          if (args[0].texture.format.startsWith("depth")) depthCopies++;
          return Reflect.apply(copy, this, args);
        };
        restore = () => {
          encoder.copyTextureToTexture = copy;
        };
      } else {
        const gl = s.canvas.getContext("webgl2")!;
        const blit = gl.blitFramebuffer;
        gl.blitFramebuffer = function (...args) {
          if (args[8] & gl.DEPTH_BUFFER_BIT) depthCopies++;
          blit.apply(this, args);
        };
        restore = () => {
          gl.blitFramebuffer = blit;
        };
      }
      try {
        const first = await s.pixels();
        const pixel = first.at(48, 48);
        const firstCopies = depthCopies;
        depthCopies = 0;
        const second = await s.pixels();
        check(
          "screenshots refresh only dirty, admitted " + input + " and reuse the cleaned input",
          attached === 2 &&
            !helper.parent &&
            views?.map((v) => v.captures).join() === "1,1,0" &&
            views[2]!.skippedSceneInputs?.length === 1 &&
            firstCopies === 1 &&
            depthCopies === 0 &&
            close([reference], [input === "soft depth" ? [188, 0, 188] : [0, 0, 255]]) &&
            first.png === clean.png &&
            second.png === clean.png,
          {
            attached,
            firstCopies,
            depthCopies,
            reference,
            pixel,
            second: second.at(48, 48),
            skipped: views?.map((v) => v.skippedSceneInputs),
          },
        );
      } finally {
        restore();
      }
    }
    const release = bindParticles3D(
      app,
      {
        count: 1,
        worldPosition: () => ({ x: 0, y: 0, z: 0.3 }),
        value: () => 0,
      },
      [{ kind: "billboard", softDepthRange: 0.6, color: 0xff0000 }],
    );
    await compare("soft depth");
    release();
    const lens = world.spawn();
    addTransform3D(world, lens, { z: 2 });
    world.add(lens, Primitive3D, { kind: "plane" });
    world.add(lens, Surface3D, {
      kind: "basic",
      shader: surfaceHandle(TEST_LENS),
      alphaMode: "blend",
    });
    world.flush();
    if (render.spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    render.spatial
      .bindUniforms({ world: "game", entity: lens }, TEST_LENS)
      .commit({ uniforms: { shift: [0, 0] } });
    await compare("refraction");
  } finally {
    helper.geometry.dispose();
    helper.material.dispose();
    s.dispose();
  }
}

export async function sharedParticleGeometry() {
  if (BACKEND !== "webgpu") return;
  const s = await makeApp(96, 96, { graphics3D: true });
  const { app, render, world } = s;
  try {
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const base = world.spawn();
    addTransform3D(world, base);
    world.add(base, Primitive3D, { kind: "plane" });
    world.add(base, Surface3D, { kind: "basic", color: 0x0000ff });
    const rows = { count: 1, worldPosition: () => ({ x: 0, y: 0, z: 0.3 }), value: () => 0 };
    const cancel = bindParticles3D(app, rows, [
      { kind: "billboard", color: 0xff0000, opacity: 0.25 },
    ]);
    bindParticles3D(app, { ...rows }, [{ kind: "quad", color: 0x00ff00, opacity: 0.25 }]);

    // r188's WebGPU backend exposes physical attribute buffers through its object data map.
    interface Buffers {
      get(attribute: object): { buffer: GPUBuffer };
      has(attribute: object): boolean;
    }
    let batch: InstancedMesh | undefined;
    let buffers: Buffers | undefined;
    const stop = (render as PixiRender).addSpatialOverlay((scene) => {
      batch = scene.children.find(
        (mesh): mesh is InstancedMesh =>
          mesh instanceof InstancedMesh && mesh.userData.particles === rows,
      );
      const before = scene.onAfterRender;
      scene.onAfterRender = function (...args) {
        before.apply(this, args);
        buffers = (args[0] as unknown as { backend: Buffers }).backend;
      };
      return () => {
        scene.onAfterRender = before;
      };
    });
    s.frame();
    stop();
    if (!buffers || !batch) throw new Error("missing rendered particle batch");
    const position = batch.geometry.getAttribute("position");
    const color = batch.geometry.getAttribute("color");
    const matrix = batch.instanceMatrix;
    const vertexBuffer = buffers.get(position).buffer;
    const allocated = buffers.has(color) && buffers.has(matrix);
    cancel();
    s.frame();
    const reused =
      !!vertexBuffer && buffers.has(position) && buffers.get(position).buffer === vertexBuffer;
    const released = !buffers.has(color) && !buffers.has(matrix);
    const pixel = (await s.pixels()).at(48, 48);
    check(
      "cancelling one batch releases its private buffers and preserves the shared plane buffer",
      allocated && reused && released && close([pixel], [[0, 137, 225]]),
      { allocated, reused, released, pixel },
    );
  } finally {
    s.dispose();
  }
}

export async function interleavedParticleBatches() {
  const s = await makeApp(256, 128, { graphics3D: true });
  const { app, render, world } = s;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    let offscreen = false;
    const sources = [0, 1].map((i) => {
      const camera = world.spawn();
      addTransform3D(world, camera, { z: i ? -4 : 4, qy: i, qw: 1 - i });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        clearColor: 0,
        viewportX: i / 2,
        viewportWidth: 0.5,
        order: i,
      });
      const rows: ParticleRows3D = {
        emitter: "smoke-" + i,
        count: 200,
        worldPosition(row) {
          const z = (2 * row + i - 1.5) * 0.002;
          if (offscreen && i) return { x: 5, y: 0, z };
          if (row < 2) return { x: i === row ? -0.5 : 0.5, y: 0, z };
          return { x: ((row % 20) - 10) / 12, y: 0.35 + Math.floor(row / 20) / 20, z };
        },
        value(name, row) {
          if (name === "size") return row < 2 ? 0.25 : 0.04;
          if (name === "alpha") return row < 2 ? 0.5 : 0.15 + row / 1000;
          return 0;
        },
      };
      const cancel = bindParticles3D(app, rows, [
        { kind: "billboard", size: "size", color: i ? 0xff0000 : 0x0000ff, opacity: "alpha" },
      ]);
      return { rows, camera, cancel };
    });
    async function sample() {
      const submissions = new FrameSubmissions(world);
      render.requestFrameDiagnostic(submissions);
      s.frame();
      const stats = render.consumeFrameDiagnostic()?.spatial;
      const image = await s.pixels();
      const pixels = [32, 96, 224, 160].map((x) => image.at(x, 64));
      const batches = stats?.views.map((v) => v.batches?.filter((b) => !b.fallback) ?? []);
      return {
        layers: stats?.particleOutputs?.layers,
        batches,
        pixels,
        drawn: submissions.particles,
      };
    }
    const first = await sample();
    const stable = await sample();
    for (const frame of [first, stable]) {
      check(
        frame === first
          ? "two compatible smoke emitters share one ordered upload per camera"
          : "the next frame reuses the merged buffers for both cameras",
        frame.layers?.length === 2 &&
          frame.layers.every((l) => l.admitted === 200) &&
          frame.batches?.length === 2 &&
          frame.batches.every(
            (list, camera) =>
              list.length === 1 &&
              list[0]!.key === first.batches?.[0]?.[0]?.key &&
              list[0]!.draws === 1 &&
              list[0]!.instances === 400 &&
              list[0]!.uploadedBytes === (frame === first && camera === 0 ? 512 : 400) * 80,
          ) &&
          close(frame.pixels, [
            [188, 0, 137],
            [137, 0, 188],
            [137, 0, 188],
            [188, 0, 137],
          ]),
        {
          pixels: frame.pixels,
          layers: frame.layers,
          counts: frame.batches?.map((list) => list.length),
          uploaded: frame.batches?.map((list) => list.reduce((sum, b) => sum + b.uploadedBytes, 0)),
        },
      );
    }
    const glass = world.spawn();
    addTransform3D(world, glass, { scaleX: 2 });
    world.add(glass, Primitive3D, { kind: "plane" });
    world.add(glass, Surface3D, {
      kind: "basic",
      side: "double",
      alphaMode: "blend",
      color: 0x00ff00,
      opacity: 0.5,
    });
    const mixed = await sample();
    check(
      "a glass barrier splits the shared run without losing either emitter's color order",
      mixed.batches?.length === 2 &&
        mixed.batches.every(
          (list) => list.length === 2 && list.reduce((sum, b) => sum + b.instances, 0) === 400,
        ) &&
        close(mixed.pixels, [
          [188, 137, 99],
          [99, 137, 188],
          [99, 137, 188],
          [188, 137, 99],
        ]),
      { pixels: mixed.pixels, counts: mixed.batches?.map((list) => list.length) },
    );
    check(
      "merged and split runs report both particle sources to the VFX editor",
      [first, stable, mixed].every(
        ({ drawn }) => drawn.size === 2 && sources.every(({ rows }) => drawn.has(rows)),
      ),
      [first, stable, mixed].map(({ drawn }) => sources.map(({ rows }) => drawn.has(rows))),
    );
    const left = sources[0]!;
    const right = sources[1]!;
    const extra = { ...left.rows, count: 1, emitter: "other-layer" };
    bindParticles3D(app, extra, [{ kind: "billboard", layer: 1, color: 0x00ff00 }]);
    world.setField(left.camera, Camera3D, "layerMask", 2);
    world.setField(right.camera, Camera3D, "layerMask", 1);
    offscreen = true;
    const filtered = await sample();
    left.cancel();
    offscreen = false;
    world.setField(left.camera, Camera3D, "layerMask", 1);
    const retired = await sample();
    check(
      "submission identities follow camera masks, frustum culling and cancellation",
      filtered.drawn.size === 2 &&
        filtered.drawn.has(left.rows) &&
        filtered.drawn.has(extra) &&
        filtered.batches?.map((list) => list.reduce((sum, b) => sum + b.instances, 0)).join() ===
          "1,200" &&
        retired.drawn.size === 1 &&
        retired.drawn.has(right.rows) &&
        retired.batches?.map((list) => list.reduce((sum, b) => sum + b.instances, 0)).join() ===
          "200,200",
      [filtered, retired].map(({ drawn }) =>
        [left.rows, right.rows, extra].map((r) => drawn.has(r)),
      ),
    );
  } finally {
    s.dispose();
  }
}
