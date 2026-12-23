import {
  compileParticleProgram,
  createFluidField2D,
  Particles,
  particlesPlugin,
  type FluidFieldOptions,
} from "@takten/particles";
import { Effect, Exit, Scope } from "effect";
import { ExternalSource, Sprite, Texture } from "pixi.js";
import {
  fluidTextures,
  openComputeField,
  type ComputeFluidField,
  type PixiRender,
  type PixiSyncContext,
} from "../src/index";
import { check } from "./report";
import { BACKEND, makeApp } from "./scene";
import { GpuWorkCounter } from "./gpuWork";

interface Planes {
  readonly velocity: Float32Array;
  readonly material: Float32Array;
}

function jetMetrics({ velocity, material }: Planes, obstacles: Uint8Array) {
  let before = 0,
    after = 0,
    closed = 0,
    downstream = 0;
  for (let i = 0; i < 128 * 128; i++) {
    const x = i % 128,
      y = Math.floor(i / 128),
      k = i * 4;
    const vx = velocity[k]!,
      vy = velocity[k + 1]!;
    if (x === 127 || obstacles[i] || obstacles[i + 1]) closed = Math.max(closed, Math.abs(vx));
    if (y === 127 || obstacles[i] || obstacles[i + 128]) closed = Math.max(closed, Math.abs(vy));
    const divergence = vx + vy - (x ? velocity[k - 4]! : 0) - (y ? velocity[k - 511]! : 0);
    before += velocity[k + 3]! ** 2;
    after += divergence ** 2;
    if (x >= 40 && y < 60) downstream = Math.max(downstream, material[k]!);
  }
  return { before: Math.sqrt(before / 16384), after: Math.sqrt(after / 16384), closed, downstream };
}

function plumeMetrics({ material, velocity }: Planes) {
  let total = 0,
    x = 0,
    y = 0,
    z = 0,
    peak = 0,
    heat = 0;
  for (let i = 0; i < 32768; i++) {
    const weight = material[4 * i + 2]!;
    total += weight;
    x += weight * (i % 32);
    y += weight * (Math.floor(i / 32) % 32);
    z += weight * Math.floor(i / 1024);
    peak = Math.max(peak, weight);
    heat = Math.max(heat, material[4 * i + 1]!);
  }
  return {
    x: x / total,
    y: y / total,
    z: z / total,
    peak,
    heat,
    finite: velocity.every(Number.isFinite) && material.every(Number.isFinite),
  };
}

async function plume(field: ComputeFluidField) {
  field.step({ x: 8, y: 8, z: 8, radius: 3, density: 0.3 });
  for (let i = 0; i < 8; i++) field.step({ x: 8, y: 5, z: 8, radius: 3, heat: 1, density: 0.8 });
  const original = plumeMetrics(await field.inspect());
  for (let i = 0; i < 10; i++)
    field.step({ x: 12 + i, y: 5, z: 12 + i, radius: 3, heat: 1, density: 0.8 });
  const moved = plumeMetrics(await field.inspect());
  for (let i = 0; i < 16; i++) field.step();
  const stopped = plumeMetrics(await field.inspect());
  check(
    `32³ moving heat source transports smoke on three axes, Y ${moved.y.toFixed(3)} → ${stopped.y.toFixed(3)}, peak density ${moved.peak.toFixed(3)} → ${stopped.peak.toFixed(3)}`,
    original.finite &&
      moved.finite &&
      stopped.finite &&
      moved.x > original.x + 3 &&
      moved.z > original.z + 3 &&
      stopped.y > moved.y + 1 &&
      stopped.peak < moved.peak &&
      stopped.heat < moved.heat,
    { original, moved, stopped },
  );
  const pending = field.inspect();
  field.reset();
  const stale = await pending.then(
    () => false,
    (cause: unknown) => String(cause).includes("stale inspection"),
  );
  check("reset invalidates in-flight inspection", stale, stale);
  const empty = await field.inspect();
  check(
    "volume reset clears density, heat and all motion",
    empty.tick === 0 &&
      empty.velocity.every((v) => v === 0) &&
      empty.material.every((v) => v === 0),
    empty.tick,
  );
}

const tracers = compileParticleProgram({
  emitters: [
    {
      id: "tracers",
      space: "local",
      shape: { kind: "box", halfSize: { x: 32, y: 64, z: 0 } },
      capacity: 256,
      lifetime: 2,
      bursts: [{ at: 0, count: 256 }],
      update: [
        { id: "clear", write: "velocity", value: { x: 0, y: 0, z: 0 } },
        { id: "follow", op: "field", source: "jet" },
        { id: "move", op: "integrate" },
      ],
    },
  ],
});

export async function fields() {
  const scene = await makeApp(128, 128, {
    graphics3D: true,
    particleCompute: BACKEND === "webgpu",
    plugins: [particlesPlugin()],
  });
  const scope = Scope.makeUnsafe();
  let context!: PixiSyncContext;
  (scene.render as PixiRender).addSync((ctx) => {
    context = ctx;
    return { update() {}, dispose() {} };
  });
  const compute = (options: FluidFieldOptions) =>
    Effect.runPromise(Scope.provide(scope)(openComputeField(context.renderer, options)));
  const obstacles = new Uint8Array(128 * 128);
  for (let y = 60; y <= 66; y++) obstacles.fill(1, y * 128 + 35, y * 128 + 40);
  const grid = { width: 128, height: 128, obstacles };
  try {
    const gpu = BACKEND === "webgpu" ? await compute(grid) : undefined;
    const portable = gpu ? undefined : createFluidField2D(grid);
    const textures = portable && fluidTextures(portable);
    const source = gpu
      ? new ExternalSource({ resource: gpu.material, renderer: context.renderer()! })
      : textures!.material;
    const sprite = new Sprite(new Texture({ source }));
    context.layers[0]!.addChild(sprite);
    const particle = scene.app.get(Particles).compute(tracers, {
      seed: 4,
      ...(gpu
        ? { fields: { jet: gpu } }
        : { fallback: "cpu", sources: { jet: portable!.tracers } }),
    });
    async function position() {
      return particle.execution === "compute"
        ? (await particle.inspect("tracers", 120, 1)).rows[0]!.position
        : particle.play.view("tracers").worldPosition(120);
    }
    try {
      const field = gpu ?? portable!;
      particle.sample(0);
      scene.frame();
      const start = await position();
      for (let i = 0; i < 30; i++) {
        field.step({ x: 27, y: 61, radius: 5, vx: 0.92, dye: 1, heat: 0.7, density: 0.4 });
        particle.sample(field.tick / 60);
        scene.frame();
      }
      const end = await position();
      check(
        `${particle.execution} tracer bends around the obstacle from (${start.x.toFixed(2)}, ${start.y.toFixed(2)}) to (${end.x.toFixed(2)}, ${end.y.toFixed(2)})`,
        start.x < 30 && start.y >= 60 && end.x > 40 && end.y < 60,
        { start, end },
      );
      const snapshot = gpu ? await gpu.inspect() : portable!;
      const m = jetMetrics(snapshot, obstacles);
      check(
        `128² jet RMS divergence ${m.before.toFixed(6)} → ${m.after.toFixed(6)}, closed speed ${m.closed}, downstream dye ${m.downstream.toFixed(3)}`,
        m.before > 0 &&
          m.after < m.before &&
          m.closed <= 0.001 &&
          m.downstream > 0.1 &&
          snapshot.material.every(Number.isFinite),
        m,
      );
      textures?.update();
      scene.frame();
      const rgb = (await scene.pixels()).at(27, 61);
      check(
        "Pixi material samples live dye, heat and smoke",
        rgb.every((c) => c > 70),
        rgb,
      );
      for (let i = 0; i < 20; i++) field.step();
      const faded = gpu ? await gpu.inspect() : portable!;
      const peak = Math.max(...faded.material);
      check(
        `jet dissipates to ${peak.toFixed(3)} after 20 ticks`,
        peak > 0 && peak <= 0.98 ** 20 + 0.0001,
        peak,
      );
      field.reset();
      textures?.update();
      scene.frame();
      const cleared = (await scene.pixels()).at(27, 61);
      check(
        "reset clears the sampled texture",
        cleared.every((c) => c === 0),
        cleared,
      );
    } finally {
      particle.cancel();
      sprite.destroy({ texture: true });
      textures?.dispose();
      if (gpu) source.destroy();
    }
    if (gpu) {
      const volume = {
        width: 32,
        height: 32,
        depth: 32,
        pressureIterations: 15,
        buoyancy: 0.2,
        dissipation: 0.05,
      };
      const counter = new GpuWorkCounter();
      try {
        for (const key of ["residentBytes", "work", "cells"]) {
          const rejected = await Effect.runPromise(
            Effect.scoped(openComputeField(context.renderer, volume, { [key]: 1 })),
          ).then(
            () => false,
            (cause: unknown) => String(cause).includes(key),
          );
          const work = counter.take();
          check(
            key + " rejects over-budget volume before allocation",
            rejected && work.buffers === 0 && work.textures === 0 && work.pipelines === 0,
            { rejected, work },
          );
        }
      } finally {
        counter.stop();
      }
      await plume(await compute(volume));
    }
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    scene.dispose();
  }
}
