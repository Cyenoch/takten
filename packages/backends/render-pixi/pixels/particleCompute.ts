import { Camera2D, Camera3D } from "@takten/camera";
import { bindParticles3D } from "@takten/graphics3d";
import type { Vec3 } from "@takten/math";
import type { PixiRender } from "../src/index";
import { compileParticleProgram, Particles, particlesPlugin } from "@takten/particles";
import { addTransform3D } from "@takten/transform";
import { check, shots } from "./report";
import { WebGPURenderer, StorageBufferAttribute } from "three/webgpu";
import { storage } from "three/tsl";
import { PrefixSum } from "three/addons/gpgpu/PrefixSum.js";
import { BitonicSort } from "three/addons/gpgpu/BitonicSort.js";
import { BACKEND, makeApp, type Scene } from "./scene";

async function compare(s: Scene) {
  const particles = s.app.get(Particles);
  const program = compileParticleProgram({
    channels: { launched: 4, ended: 6 },
    emitters: [
      {
        id: "dust",
        capacity: 16,
        lifetime: 0.5,
        speed: 0.2,
        shape: { kind: "sphere", radius: 0.7 },
        bursts: [
          { at: 0, count: 7 },
          { at: 0.25, count: 5 },
          { at: 0.75, count: 9 },
        ],
        publish: { birth: "launched", death: "ended" },
        update: [
          { id: "gravity", op: "gravity", acceleration: { x: 0.03, y: -0.4, z: 0.05 } },
          { id: "drag", op: "drag", rate: 0.5 },
          { id: "orbit", op: "orbit", rate: 0.2 },
          { id: "well", op: "attract", strength: 0.65 },
        ],
      },
      {
        id: "echo",
        capacity: 16,
        lifetime: 0.7,
        listen: ["launched"],
        bursts: [{ at: 1 / 60, count: 1 }],
        event: [{ id: "carry", write: "velocity", value: "event.velocity" }],
      },
      { id: "ash", capacity: 16, lifetime: 0.5, listen: ["ended"] },
    ],
  });
  const scene = particles.programScene();
  const output = { size: 0.09, layer: 0, color: 0x55aaff, opacity: 0.7 };
  const cpu = scene.play("cpu", program, { seed: 51 });
  const gpu = particles.compute(program, { seed: 51, outputs: { dust: output } });
  if (gpu.execution !== "compute") throw new Error(gpu.reason);
  let error = 0,
    samples = 0;
  for (let tick = 0; tick <= 60; tick++) {
    scene.sample(tick / 60);
    gpu.sample(tick / 60);
    particles.flushControls();
    for (const { def } of program.emitters) {
      const expected = cpu.view(def.id);
      const actual = await gpu.inspect(def.id);
      if (
        actual.reserved !== expected.count ||
        actual.admitted !== expected.admitted ||
        actual.dropped !== expected.dropped
      )
        throw new Error(def.id + " count differs at " + tick);
      for (const [row, p] of actual.rows.entries()) {
        if (p.id !== expected.value("id", row))
          throw new Error(def.id + " identity differs at " + tick);
        for (const key of ["position", "velocity"] as const) {
          const value = expected.value(key, row) as Vec3;
          for (const axis of ["x", "y", "z"] as const)
            error = Math.max(error, Math.abs(p[key][axis] - value[axis]));
        }
        samples++;
      }
    }
  }
  const overflow = (await gpu.inspect("dust")).overflow;
  check(
    "60 ticks preserve IDs, motion, compaction, ordered birth/death deliveries and overflow",
    samples > 500 &&
      error <= 0.001 &&
      overflow === scene.overflow.reduce((sum, v) => sum + v.count, 0),
    { samples, error, overflow },
  );
  s.frame();
  const rendered = (await s.pixels()).all();
  gpu.cancel();
  const release = bindParticles3D(s.app, cpu.view("dust"), [{ kind: "billboard", ...output }]);
  s.frame();
  const reference = (await s.pixels()).all();
  let max = 0,
    lit = 0;
  for (let i = 0; i < reference.length; i += 4) {
    if (reference[i + 2]! > 80) lit++;
    for (let k = 0; k < 4; k++) max = Math.max(max, Math.abs(reference[i + k]! - rendered[i + k]!));
  }
  check("resident and portable unlit billboards match", lit > 100 && max <= 3, { max, lit });
  release();
  scene.cancel();
}

async function recover(s: Scene) {
  const particles = s.app.get(Particles);
  const program = compileParticleProgram({
    channels: { echo: 8 },
    emitters: [
      {
        id: "dust",
        capacity: 16,
        lifetime: 4 / 60,
        speed: 0.6,
        shape: { kind: "box", halfSize: { x: 0, y: 0, z: 0.5 } },
        bursts: [
          { at: 0, count: 8 },
          { at: 2 / 60, count: 8 },
        ],
        publish: { birth: "echo" },
      },
      { id: "echo", capacity: 16, lifetime: 4 / 60, listen: ["echo"] },
    ],
  });
  const play = particles.compute(program, {
    start: 1 / 60,
    seed: 19,
    outputs: { dust: { layer: 0, size: 0.1, color: 0xff0000, origin: { x: 1.2, y: 0.45, z: 0 } } },
  });
  if (play.execution !== "compute") throw new Error(play.reason);
  play.sample(1 / 60, "exclusive");
  s.frame();
  const before = await play.inspect("dust");
  play.sample(1 / 60);
  s.frame();
  const first = await play.inspect("dust");
  const pixels = (await s.pixels()).all();
  const sorted = first.rows.toSorted((a, b) => a.position.z - b.position.z);
  check(
    "exclusive boundary, translated world culling and actual depth ordering",
    !before.live &&
      first.live === 8 &&
      first.visible === 8 &&
      sorted.every((p, i) => p.id === first.order?.[i]) &&
      pixels[(70 * 512 + 128) * 4]! > 200 &&
      pixels[(128 * 512 + 128) * 4] === 0,
    first,
  );
  play.setVisible(false);
  play.sample(2 / 60);
  s.frame();
  const hidden = await play.inspect("dust");
  check(
    "a muted output keeps advancing its particles and holding reservations",
    hidden.live === 8 &&
      hidden.visible === undefined &&
      hidden.rows[0]!.position.y > first.rows[0]!.position.y &&
      (await s.pixels()).all()[(70 * 512 + 128) * 4] === 0,
    hidden,
  );
  play.setVisible(true);
  s.frame();
  const latest = await play.inspect("dust");
  const echo = await play.inspect("echo");
  play.stop();
  // Withdraw a competing reservation before the device is lost. The new
  // device must preserve the original admissions, including rejected IDs.
  const blocker = particles.programScene();
  blocker.play(
    "blocker",
    compileParticleProgram({
      emitters: [
        {
          id: "impact",
          priority: "impact",
          capacity: 7,
          lifetime: 1,
          bursts: [{ at: 0, count: 7 }],
        },
      ],
    }),
  );
  blocker.sample(0);
  const running = particles.compute(
    compileParticleProgram({
      emitters: [
        {
          id: "ambient",
          priority: "ambient",
          capacity: 40000,
          lifetime: 2 / 60,
          bursts: [
            { at: 0, count: 40000 },
            { at: 2 / 60, count: 1 },
          ],
        },
      ],
    }),
  );
  if (running.execution !== "compute") throw new Error(running.reason);
  running.sample(0);
  s.frame();
  const initial = await running.inspect("ambient", 0, 1);
  blocker.cancel();
  const stale = play.inspect("dust").then(
    () => false,
    () => true,
  );
  await s.loseGpu();
  s.frame();
  const restored = await play.inspect("dust");
  const routed = await play.inspect("echo");
  const resumed = await running.inspect("ambient", 0, 1);
  running.sample(2 / 60);
  s.frame();
  const successor = await running.inspect("ambient");
  check(
    "running play reuses prior admissions after competition ends and advances on the new device",
    initial.live === Math.floor(65536 * 0.6) - 4 - 16 - 7 &&
      resumed.live === initial.live &&
      resumed.dropped === initial.dropped &&
      successor.live === 1 &&
      successor.rows[0]?.id === 40000,
    { initial, resumed, successor },
  );
  running.cancel();
  const invalidated = await stale;
  const restoredPixel = (await s.pixels()).all()[(70 * 512 + 128) * 4]!;
  check(
    "device replacement invalidates pending reads and restores the live play and deliveries once",
    invalidated &&
      s.devices.length === 2 &&
      s.devices[0] !== s.devices[1] &&
      JSON.stringify(restored) === JSON.stringify(latest) &&
      JSON.stringify(routed) === JSON.stringify(echo) &&
      restoredPixel > 200,
    { invalidated, devices: s.devices.length, restoredPixel, restored, latest, routed, echo },
  );
  play.sample(3 / 60);
  s.frame();
  const drain = await play.inspect("dust");
  let rejected = false;
  try {
    play.sample(0);
  } catch (error) {
    rejected = String(error).includes("rewind");
  }
  play.sample(6 / 60);
  s.frame();
  check(
    "a stopped play drains without further bursts or rewinds after recovery",
    rejected &&
      drain.live === 8 &&
      drain.rows[0]!.position.y > latest.rows[0]!.position.y &&
      !play.costs.reserved &&
      play.costs.admitted === 16,
    play.costs,
  );
  play.cancel();
}

async function refusedDispatch() {
  const reason = "refused particle dispatch";
  const gpu = {
    requestAdapter: async () => {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) throw new Error("missing GPU adapter");
      const request = adapter.requestDevice.bind(adapter);
      adapter.requestDevice = async (options) => {
        const device = await request(options);
        const create = device.createComputePipeline.bind(device);
        device.createComputePipeline = (descriptor) => {
          if (descriptor.label === "particles advance") throw new Error(reason);
          return create(descriptor);
        };
        return device;
      };
      return adapter;
    },
  } as GPU;
  const options = { graphics3D: true, particleCompute: true, gpu };
  const failure = await makeApp(32, 32, options).then(
    (s) => s.dispose(),
    (error) => String(error),
  );
  check(
    "strict startup rejects failed compute qualification",
    typeof failure === "string" && failure.includes(reason),
    failure,
  );
  const fallback = await makeApp(32, 32, { ...options, fallback: true });
  try {
    const render = fallback.render as PixiRender;
    check(
      "explicit renderer fallback reports failed compute qualification",
      render.backend === "webgl2" && !!render.fallbackReason?.includes(reason),
      render.fallbackReason,
    );
  } finally {
    fallback.dispose();
  }
}

export async function particleCompute() {
  const capacity = 65536;
  const s = await makeApp(512, 256, {
    graphics3D: true,
    particleCompute: true,
    plugins: [particlesPlugin({ budget: { high: capacity, medium: capacity, low: capacity } })],
  });
  try {
    const { world, app } = s;
    const particles = app.get(Particles);
    const plan = compileParticleProgram({
      emitters: [
        {
          id: "dust",
          capacity,
          priority: "impact",
          lifetime: 2 / 60,
          shape: { kind: "box", halfSize: { x: 2, y: 0.8, z: 0 } },
          bursts: [
            { at: 0, count: 17 },
            { at: 1 / 60, count: capacity - 17 },
            { at: 2 / 60, count: 17 },
          ],
          update: [{ id: "gravity", op: "gravity", acceleration: { x: 0, y: -1, z: 0 } }],
        },
      ],
    });
    if (BACKEND !== "webgpu") {
      const portable = particles.compute(plan, { fallback: "cpu" });
      check("explicit portable selection", portable.execution === "cpu", portable.execution);
      portable.cancel();
      return;
    }
    world.remove(s.camera, Camera2D);
    function camera(x: number, viewportX: number) {
      const camera = world.spawn();
      addTransform3D(world, camera, { x, z: 4 });
      world.add(camera, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportX,
        viewportWidth: 0.5,
      });
      return camera;
    }
    const right = camera(1.2, 0);
    camera(-1.2, 0.5);
    const diameter = 0.007;
    const play = particles.compute(plan, {
      seed: 321,
      outputs: { dust: { layer: 0, size: diameter, color: 0x00bbee } },
    });
    if (play.execution !== "compute") throw new Error(play.reason);
    play.sample(2 / 60);
    let reads = 0;
    const map = GPUBuffer.prototype.mapAsync;
    GPUBuffer.prototype.mapAsync = function (...args) {
      reads++;
      return map.apply(this, args);
    };
    try {
      s.frame();
    } finally {
      GPUBuffer.prototype.mapAsync = map;
    }
    const head = await play.inspect("dust", 0, 256);
    const tail = await play.inspect("dust", capacity - 17, 17);
    world.set(right, Camera3D, { order: 2 });
    s.render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = s.render.consumeFrameDiagnostic();
    const views = diagnostic?.spatial?.views;
    check(
      "indirect particle draws count once per view with device-only triangle counts unavailable",
      views?.length === 2 &&
        views.every(
          (view) => view.indirectDraws === 1 && view.draws >= 1 && view.triangles === undefined,
        ) &&
        diagnostic?.stats.indirectDraws === 2,
      { views, stats: diagnostic?.stats },
    );
    const reversed = await play.inspect("dust", 0, 256);
    const subset = (sign: number) =>
      head.rows.filter((r) => sign * r.position.x >= 0.2 - diameter / 2).map((p) => p.id);
    const leftIds = subset(-1),
      rightIds = subset(1);
    check(
      "reversing cameras selects the other ordered indices without advancing or mapping",
      reads === 0 &&
        reversed.tick === 2 &&
        reversed.rows.every((r, i) => r.position.y === head.rows[i]!.position.y) &&
        leftIds.length > 90 &&
        rightIds.length > 90 &&
        leftIds.every((id, i) => head.order?.[i] === id) &&
        rightIds.every((id, i) => reversed.order?.[i] === id),
      { reads, leftIds, rightIds, left: head.order, right: reversed.order },
    );
    const p = await s.pixels();
    shots["particles-resident"] = p.png;
    const pixels = p.all();
    let left = 0,
      rightLit = 0,
      gap = 0;
    for (let i = 2; i < pixels.length; i += 4) {
      if (pixels[i]! < 200) continue;
      const x = Math.floor(i / 4) % 512;
      if (x < 240) left++;
      else if (x >= 272) rightLit++;
      else gap++;
    }
    check(
      "65,536 resident motes, 17 replacements and two disjoint cameras",
      head.tick === 2 &&
        head.reserved === capacity &&
        head.admitted === capacity + 17 &&
        head.rows[0]?.id === 17 &&
        tail.rows.every((r, i) => r.id === capacity + i) &&
        Math.abs(head.rows[0]!.velocity.y + 1 / 60) < 0.00001 &&
        tail.rows.every((r) => r.velocity.y === 0) &&
        head.visible! > 25000 &&
        head.visible! < 32000 &&
        head.order!.every((id, i, ids) => !i || ids[i - 1]! < id) &&
        left > 10000 &&
        rightLit > 10000 &&
        !gap,
      { visible: head.visible, first: head.rows[0], last: tail.rows.at(-1), left, rightLit, gap },
    );
    play.cancel();
    await compare(s);
    const burst = (tick: number, count: number) =>
      compileParticleProgram({
        emitters: [
          {
            id: "spark",
            priority: "impact",
            capacity: count,
            lifetime: 1,
            bursts: [{ at: tick / 60, count }],
          },
        ],
      });
    const real = particles.programScene();
    const cpu = real.play("real", burst(6, 1));
    const scaled = particles.compute(burst(3, capacity));
    if (scaled.execution !== "compute") throw new Error(scaled.reason);
    real.sample(8 / 60);
    scaled.sample(4.8 / 60, "inclusive", 0.6);
    particles.flushControls();
    const earlier = await scaled.inspect("spark", 0, 1);
    check(
      "scaled GPU tick 3 precedes real CPU tick 6 at 0.6 speed",
      earlier.live === capacity && cpu.view("spark").dropped === 1,
      earlier,
    );
    real.cancel();
    scaled.cancel();
    const impact = particles.effects.inline({
      max: 4,
      priority: "impact",
      lifetime: 1,
      loop: false,
      bursts: [{ at: 0, count: 4 }],
    });
    particles.burst(impact);
    const competing = particles.compute(
      compileParticleProgram({
        emitters: [
          {
            id: "ambient",
            priority: "ambient",
            capacity,
            lifetime: 1,
            bursts: [{ at: 0, count: capacity }],
          },
        ],
      }),
    );
    competing.sample(0);
    s.frame();
    if (competing.execution !== "compute") throw new Error(competing.reason);
    check(
      "ordinary impacts reserve first in the shared budget",
      particles.views[0]?.count === 4 &&
        competing.costs.reserved === Math.floor(capacity * 0.6) - 4,
      competing.costs,
    );
    const pending = competing.inspect("ambient");
    competing.cancel();
    check(
      "cancel invalidates pending inspection",
      await pending.then(
        () => false,
        () => true,
      ),
      null,
    );
    await refusedDispatch();
    await recover(s);
    await qualifyThree(s.devices.at(-1)!);
  } finally {
    s.dispose();
  }
}

async function qualifyThree(device: GPUDevice) {
  const renderer = new WebGPURenderer({ device, canvas: document.createElement("canvas") });
  await renderer.init();
  const flags = new StorageBufferAttribute(new Uint32Array(273).fill(1, 17), 1);
  const sums = new StorageBufferAttribute(new Uint32Array(273), 1);
  const scan = new PrefixSum(flags, { outputAttribute: sums });
  const depths = new Uint32Array(512).fill(0xffffffff);
  for (let i = 0; i < 273; i++) depths[i] = (i * 7) % 11;
  const keys = new StorageBufferAttribute(depths, 1);
  const sort = new BitonicSort(storage(keys, "uint"));
  try {
    scan.compute(renderer);
    const prefix = new Uint32Array(await renderer.getArrayBufferAsync(sums));
    sort.compute(renderer);
    const values = new Uint32Array(await renderer.getArrayBufferAsync(keys));
    const expected = depths.toSorted();
    check(
      "r188 273-row prefix and padded scalar keys",
      prefix.every((v, i) => v === Math.max(0, i - 16)) &&
        values.every((v, i) => v === expected[i]),
      {
        sum: prefix.at(-1),
        sorted: values.slice(0, 8),
        subgroups: device.features.has("subgroups"),
      },
    );
  } finally {
    scan.dispose();
    flags.dispose();
    sums.dispose();
    keys.dispose();
    await renderer.dispose();
  }
}
