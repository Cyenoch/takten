import { VisualEffects, visualEffectsPlugin } from "@takten/animation/vfx";
import { spatialEffects } from "@takten/animation/vfx/spatial";
import { Camera2D, Camera3D } from "@takten/camera";
import { Light3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import {
  bindFluidVolume,
  bindVolumeTexture,
  compileParticleProgram,
  Particles,
  particlesPlugin,
  type FluidVolumeOptions,
  type FluidVolumeSource,
} from "@takten/particles";
import { RenderTarget2D, targetTexture } from "@takten/render";
import { Transform3D, addTransform3D } from "@takten/transform";
import { Effect } from "effect";
import { check, close, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

const options: FluidVolumeOptions = {
  min: { x: -1, y: -1, z: -1 },
  size: { x: 2, y: 2, z: 2 },
  layer: 0,
  field: {
    width: 16,
    height: 16,
    depth: 16,
    pressureIterations: 8,
    buoyancy: 0.1,
    dissipation: 0.04,
  },
  fire: 0xff0000,
  smoke: 0x00ff00,
  emission: 0.5,
  extinction: 0.7,
  lighting: 0.5,
  anisotropy: 0.6,
  samples: 48,
  maxSteps: 12,
  onOverflow: "reset",
};
const moving: FluidVolumeSource = {
  revision: "moving",
  injection(tick) {
    return { x: 4 + tick * 0.5, y: 7.5, z: 7.5, radius: 6, heat: 0.5, density: 0.5 };
  },
};

export async function volumes() {
  const requested = Promise.withResolvers<void>();
  const library = Promise.withResolvers<string>();
  const platform = {
    fetchText: () =>
      Effect.promise(() => {
        requested.resolve();
        return library.promise;
      }),
  };
  const s = await makeApp(256, 192, {
    graphics3D: true,
    particleCompute: BACKEND === "webgpu",
    fallback: true,
    plugins: [particlesPlugin(), visualEffectsPlugin({ spatial: spatialEffects, platform })],
    antialias: true,
  });
  const { world, app, render } = s;
  const resources = new Map<number, number>();
  const stop = render.traceResources(({ owner, id, bytes, kind }) => {
    if (!owner.startsWith("spatial.volume.")) return;
    if (kind === "create") resources.set(id, bytes);
    if (kind === "release" || kind === "loss") resources.delete(id);
  });
  const liveBytes = () => [...resources.values()].reduce((sum, bytes) => sum + bytes, 0);
  try {
    const volume = bindFluidVolume(app, options);
    if (BACKEND !== "webgpu") {
      check("portable profile selects authored alternative", volume === undefined, !!volume);
      return;
    }
    if (!volume) throw new Error("missing qualified volume");
    let badPhase = "";
    try {
      bindFluidVolume(app, { ...options, anisotropy: NaN });
    } catch (error) {
      badPhase = String(error);
    }
    check(
      "non-finite scattering is located at the volume input",
      badPhase.includes("anisotropy"),
      badPhase,
    );
    let overBudget = "";
    try {
      bindFluidVolume(app, { ...options, samples: 129 });
    } catch (error) {
      overBudget = String(error);
    }
    check(
      "volume reports bounded integration and replay work",
      overBudget.includes("samples") &&
        volume.plan.samples === 48 &&
        volume.plan.maxWork === 12 * 4096 * 11,
      { overBudget, plan: volume.plan },
    );
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 3 });
    world.add(camera, Camera3D, { near: 0.01, far: 12, fovY: 0.8 });
    const lamp = world.spawn();
    addTransform3D(world, lamp, {});
    world.add(lamp, Light3D, { kind: "ambient", color: 0xffffff, intensity: 1 });
    const wall = world.spawn();
    addTransform3D(world, wall, { z: -2, scaleX: 3, scaleY: 3 });
    world.add(wall, Primitive3D, { kind: "plane" });
    world.add(wall, Surface3D, { kind: "basic", color: 0 });
    const held = world.spawn();
    addTransform3D(world, held, { z: 3 });
    world.add(held, Camera3D, { projection: "orthographic", height: 2, order: -1 });
    world.add(held, RenderTarget2D, {
      texture: targetTexture(s.assets, "plume"),
      width: 64,
      height: 64,
      everyFrames: 0,
    });
    s.sprite("target:plume", 32, 32, 64, 64, 3);
    await Effect.runPromise(s.assets.whenLoaded());
    volume.sample(8, moving);
    s.frame();
    const initial = await s.pixels();
    shots["plume-front"] = initial.png;
    const full = initial.at(128, 96),
      portrait = initial.at(32, 32);
    const heldPixels = initial.all();
    check(
      "two cameras share the computed volume's published physical working set",
      liveBytes() === volume.plan.residentBytes,
      { planned: volume.plan.residentBytes, actual: liveBytes() },
    );
    async function frame(advance = true) {
      if (advance) s.frame();
      else app.frame(0);
      return s.pixels();
    }
    world.setField(wall, Transform3D, "z", 0);
    const partial = (await frame()).at(128, 96);
    world.setField(wall, Transform3D, "z", 1.1);
    const blocked = (await frame()).at(128, 96);
    check(
      "solid depth clips the ray within the plume",
      full[0]! > partial[0]! + 8 && partial[0]! > 40 && blocked[0] === 0,
      { full, partial, blocked },
    );
    world.setField(wall, Transform3D, "z", -2);
    world.setField(lamp, Light3D, "intensity", 0);
    const dark = (await frame()).at(128, 96);
    check(
      "smoke follows the view light and fire still emits",
      full[1]! > 40 && dark[1] === 0 && Math.abs(full[0]! - dark[0]!) <= 2,
      { full, dark },
    );
    world.setField(lamp, Light3D, "intensity", 1);
    const crossing: number[][] = [];
    for (const z of [1.01, 1, 0.99, 0]) {
      world.setField(camera, Transform3D, "z", z);
      const p = await frame();
      crossing.push(p.at(128, 96));
      if (!z) shots["plume-inside"] = p.png;
    }
    check(
      "eye crosses the box and integrates only the remaining finite interval",
      crossing.every((c) => c[0]! > 30 && c[0]! < 255 && c[1]! > 30 && c[2] === 0) &&
        close(crossing.slice(0, 1), crossing.slice(2, 3)) &&
        crossing[3]![0]! < full[0]! - 8,
      crossing,
    );
    world.setField(camera, Transform3D, "z", 3);
    world.setField(held, Transform3D, "x", 0.96);
    volume.sample(10, moving);
    const shifted = await frame();
    const frozen = shifted.at(32, 32);
    const heldUnchanged = shifted
      .all()
      .every(
        (value, i) => Math.floor(i / 4) % 256 >= 64 || i >= 64 * 256 * 4 || heldPixels[i] === value,
      );
    const movingPixel = shifted.at(128, 96);
    world.setField(held, RenderTarget2D, "everyFrames", 1);
    const refreshed = await frame();
    const current = refreshed.at(32, 32);
    check(
      "held portrait preserves its image then refreshes from its own camera",
      heldUnchanged &&
        portrait[0]! > 40 &&
        current[0]! < portrait[0]! - 30 &&
        close([movingPixel], [refreshed.at(128, 96)]),
      { portrait, frozen, current },
    );
    const edit: FluidVolumeSource = {
      revision: "plume",
      injection: (tick) =>
        tick < 6 ? { x: 8, y: 7, z: 8, radius: 4, heat: 0.28, density: 0.85 } : undefined,
    };
    const second = bindFluidVolume(app, {
      ...options,
      min: { x: 0.25, y: -1, z: -1 },
      fire: 0x0000ff,
    })!;
    second.sample(10, edit);
    const before = (await frame()).all(),
      hash = world.stateHash();
    const beforeLoss = [...resources.keys()];
    await s.loseGpu();
    const restored = await frame(false);
    const restoredPixels = restored.all();
    const recovery = volume.recovery;
    check(
      "device replacement reproduces the full moving cast and gameplay hash",
      before.every((value, i) => value === restoredPixels[i]) &&
        recovery?.reason === "device" &&
        recovery.steps === 10 &&
        recovery.action === "reconstruct" &&
        hash === world.stateHash(),
      { hash, after: world.stateHash(), recovery },
    );
    check(
      "replacement recovers a second independent plume",
      second.recovery?.reason === "device" &&
        second.recovery.revision === "plume" &&
        before.some((v, i) => i % 4 === 2 && v > 20),
      second.recovery,
    );
    check(
      "a new device replaces both sets of resident grid allocations",
      beforeLoss.every((id) => !resources.has(id)) &&
        liveBytes() === volume.plan.residentBytes + second.plan.residentBytes,
      { beforeLoss, restored: [...resources], liveBytes: liveBytes() },
    );
    second.release();
    volume.sample(10, edit);
    const edited = await frame(false);
    const decision = volume.recovery;
    const after = edited.at(128, 96);
    const revisedPixels = edited.all();
    check(
      "source revision replaces history at the same tick",
      decision?.reason === "source" &&
        decision.revision === "plume" &&
        decision.steps === 10 &&
        !close([movingPixel], [after]) &&
        hash === world.stateHash(),
      { decision, after, hash },
    );
    volume.sample(4, edit);
    await frame(false);
    const rewind = volume.recovery;
    volume.sample(10, edit);
    const replayed = (await frame(false)).all();
    check(
      "rewind and forward replay reproduce the edited image",
      rewind?.reason === "seek" &&
        rewind.steps === 4 &&
        replayed.every((value, i) => value === revisedPixels[i]) &&
        hash === world.stateHash(),
      rewind,
    );
    volume.sample(40, edit);
    const empty = (await frame()).at(128, 96);
    check(
      "explicit reset records a gap beyond the bounded replay window",
      volume.recovery?.action === "reset" &&
        volume.recovery.steps === 1 &&
        empty[0] === 0 &&
        empty[1] === 0,
      { empty, recovery: volume.recovery },
    );
    volume.sample(8, moving);
    await frame();
    volume.release();
    volume.release();
    render.requestFrameDiagnostic();
    const removed = (await frame()).at(128, 96);
    const diagnostic = render.consumeFrameDiagnostic()?.spatial;
    check(
      "release retires volume and its shared depth pass",
      removed[0] === 0 &&
        resources.size === 0 &&
        diagnostic?.views.every((v) => !v.captures) === true,
      { removed, diagnostic, live: [...resources] },
    );
    const effects = app.get(VisualEffects);
    const well = {
      formatVersion: 2,
      space: "spatial",
      definitions: {
        dust: { kind: "emitter", capacity: 1, lifetime: 1, bursts: [{ at: 0, count: 1 }] },
        sparks: { kind: "emitter", capacity: 2, lifetime: 1, bursts: [{ at: 0.25, count: 2 }] },
      },
      layers: [
        {
          id: "well",
          start: 0,
          duration: 1,
          source: {
            execution: "compute",
            program: { id: "dust" },
            fallback: { id: "sparks" },
            output: { size: 0.4, color: 0xff0000 },
          },
        },
      ],
    } as const;
    const handle = await Effect.runPromise(effects.prepare(well, "well.vfx.json"));
    const bad = {
      ...well,
      definitions: { ...well.definitions, dust: { ...well.definitions.dust, rate: 2 } },
    };
    const rejection = await Effect.runPromise(
      effects
        .prepare(bad, "well.vfx.json")
        .pipe(Effect.match({ onFailure: String, onSuccess: () => "accepted" })),
    );
    check(
      "reject unsupported compute during preparation and retain the previous handle",
      rejection.includes("well.vfx.json") && rejection.includes("compute requires bursts"),
      rejection,
    );
    const preview = effects.preview(handle, { seed: 5 });
    const paused = effects.start(handle, { seed: 6, x: 2 });
    const resident = app.get(Particles).compute(
      compileParticleProgram({
        emitters: [{ id: "dust", capacity: 1, lifetime: 1, bursts: [{ at: 0, count: 1 }] }],
      }),
    );
    if (resident.execution !== "compute") throw new Error(resident.reason);
    resident.sample(0);
    const plume = bindFluidVolume(app, options)!;
    plume.sample(3, moving);
    // The sampled column at x=216 lies beside the computed plume in this perspective view.
    const supplied = bindVolumeTexture(app, {
      min: { x: 1.05, y: -0.25, z: -0.4 },
      size: { x: 0.5, y: 0.5, z: 0.4 },
      width: 2,
      height: 2,
      depth: 2,
      data: new Uint8Array(32),
      layer: 0,
      fire: 0x0000ff,
      smoke: 0,
      emission: 1,
      extinction: 2,
      lighting: 0,
      samples: 128,
    });
    if (!supplied) throw new Error("missing supplied volume alongside compute");
    supplied.update(new Uint8Array(32).fill(255));
    let combined = "";
    try {
      bindFluidVolume(app, { ...options, samples: 81 });
    } catch (error) {
      combined = String(error);
    }
    check(
      "computed and supplied volumes share the 256-sample budget",
      combined.includes("256 samples"),
      combined,
    );
    world.setField(wall, Transform3D, "scaleX", 6);
    preview.sample(0.5);
    s.frame();
    const blue = (await s.pixels()).at(216, 96);
    paused.hold();
    check("compute before fallback", preview.costs[0]?.reserved === 1, preview.costs);
    const [layer] = well.layers;
    const pending = Effect.runPromise(
      effects.prepare(
        {
          ...well,
          layers: [
            {
              ...layer,
              source: {
                ...layer.source,
                fallback: { id: "sparks", library: "portable.vfxlib.json" },
              },
            },
          ],
        },
        "pending.vfx.json",
      ),
    );
    await Promise.race([requested.promise, pending]);
    await s.loseGpu();
    plume.sample(4, moving);
    check(
      "WebGL2 retires the old compute volume and rejects new compute bindings after fallback",
      render.backend === "webgl2" && !bindFluidVolume(app, options),
      render.backend,
    );
    plume.release();
    resident.sample(0.5);
    const inspection = await resident.inspect("dust").then(() => "accepted", String);
    check(
      "lost resident handles retire reservations and ignore further samples",
      resident.cancelled &&
        !resident.costs.reserved &&
        !resident.costs.bytes &&
        inspection.includes("inspection unavailable"),
      { costs: resident.costs, inspection },
    );
    const portable = await frame();
    const pixel = portable.at(128, 96);
    const kept = portable.at(216, 96);
    supplied.release();
    const cleared = (await frame(false)).at(216, 96);
    check(
      "supplied voxels survive the WebGPU to WebGL2 switch and release through their original handle",
      blue[2]! > 120 && close([blue], [kept]) && cleared[2] === 0 && resources.size === 0,
      { blue, kept, cleared, live: [...resources] },
    );
    check(
      "active effect switches to its portable program at the sampled age",
      preview.costs[0]?.execution === "cpu" && preview.costs[0].particles === 2 && pixel[0]! > 200,
      { costs: preview.costs, pixel },
    );
    check(
      "held play switches profiles without advancing its clock",
      paused.state === "held" && paused.age === 0 && paused.sample.costs[0]?.execution === "cpu",
      paused.sample,
    );
    paused.cancel();
    preview.cancel();
    const fresh = effects.preview(handle, { seed: 6 });
    fresh.sample(0.5);
    s.frame();
    check(
      "prepared effect starts on the replacement backend",
      fresh.costs[0]?.execution === "cpu" && fresh.costs[0].particles === 2,
      fresh.costs,
    );
    fresh.cancel();
    library.resolve(
      JSON.stringify({ formatVersion: 1, definitions: { sparks: well.definitions.sparks } }),
    );
    const late = effects.preview(await pending, { seed: 7 });
    late.sample(0.5);
    s.frame();
    check(
      "an effect still loading during loss publishes a complete portable generation",
      late.costs[0]?.execution === "cpu" && late.costs[0].particles === 2,
      late.costs,
    );
    late.cancel();
  } finally {
    stop();
    s.dispose();
  }
}
