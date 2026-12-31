import type { PublishedAssets } from "@takten/build/runtime";
import { Camera2D, Camera3D } from "@takten/camera";
import { Fog3D, Model3D, Primitive3D, Surface3D } from "@takten/graphics3d";
import { BlendMode, surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { gpuCaps } from "../src/gpuCaps";
import { measuredFrame } from "./gpuWork";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_FROST: SurfaceProgram;

async function weightedPlanes(antialias: boolean) {
  const s = await makeApp(96, 96, {
    graphics3D: "presentation",
    presentationEntities: 16,
    aa: "off",
    deband: false,
    antialias,
  });
  const { render } = s;
  const world = s.app.presentation;
  try {
    render.setQuality("high");
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const planes = [];
    for (const dir of [-1, 1]) {
      const entity = world.spawn();
      planes.push(entity);
      addTransform3D(world, entity, { qy: dir * 0.25, qw: Math.sqrt(15 / 16) });
      world.add(entity, Primitive3D, { kind: "plane" });
      world.add(entity, Surface3D, {
        kind: "basic",
        color: dir < 0 ? 0xff0000 : 0x0000ff,
        alphaMode: "blend",
        opacity: 0.5,
      });
    }
    const occluder = world.spawn();
    addTransform3D(world, occluder, { x: -0.25, z: 1, scaleX: 0.25 });
    world.add(occluder, Primitive3D, { kind: "plane" });
    world.add(occluder, Surface3D, { kind: "basic", color: 0x00ff00 });
    s.frame();
    const sorted = (await s.pixels()).at(48, 48);
    world.setField(camera, Camera3D, "transparency", "wboit");
    render.requestFrameDiagnostic();
    s.frame();
    const report = render.consumeFrameDiagnostic()!;
    const view = report.spatial!.views[0]!;
    const image = await s.pixels("display");
    shots[antialias ? "spatial-wboit-msaa" : "spatial-wboit"] = image.png;
    const center = image.at(48, 48);
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    if (!caps.halfFloatTargets || !caps.drawBuffersIndexed) {
      check(
        "unsupported hosts preserve sorted pixels and report the missing blend path",
        close([sorted], [center]) &&
          view.skippedSceneInputs?.includes("wboit") === true &&
          view.targetBytes?.wboit === 0,
        { sorted, center, view },
      );
      return;
    }
    const covered = image.at(36, 48);
    check(
      "opaque depth survives the first frame with weighted attachments",
      close([covered], [[0, 255, 0]]),
      covered,
    );
    check(
      "intersecting planes average at equal depth with 75% coverage",
      !close([sorted], [center]) &&
        close([center], [[165, 0, 165]]) &&
        report.resources!.views[0]!.samples === (antialias ? 4 : 1) &&
        report.resources!.views[0]!.resolves ===
          (antialias ? (render.backend === "webgpu" ? 4 : 2) : 0) &&
        view.targetBytes?.wboit ===
          96 * 96 * 9 * (antialias && render.backend === "webgpu" ? 5 : 1),
      { sorted, center, targets: view.targetBytes },
    );
    world.setField(occluder, Primitive3D, "visible", false);
    for (const angle of [-0.24, -0.03, 0, 0.03, 0.24]) {
      world.set(camera, Transform3D, {
        x: 4 * Math.sin(angle),
        z: 4 * Math.cos(angle),
        qy: Math.sin(angle / 2),
        qw: Math.cos(angle / 2),
      });
      s.frame();
      const orbit = (await s.pixels()).at(48, 48);
      check(
        "intersecting planes keep their center as the camera orbits " + angle,
        close([orbit], [center]),
        { orbit, center },
      );
    }
    world.set(camera, Transform3D, { x: 0, z: 4, qy: 0, qw: 1 });
    world.add(camera, Fog3D, { mode: "distance", density: 12, color: 0x00ff00 });
    s.frame();
    const fogged = (await s.pixels("display")).at(48, 48);
    check(
      "fog sees weighted planes as normal transparency before accumulation",
      close([fogged], [[0, 225, 0]]),
      fogged,
    );
    world.remove(camera, Fog3D);
    world.setField(occluder, Primitive3D, "visible", true);
    const reader = world.spawn();
    addTransform3D(world, reader, { z: 1.5, scaleX: 0.25 });
    world.add(reader, Primitive3D, { kind: "plane" });
    world.add(reader, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      blend: BlendMode.Multiply,
      color: 0xff0000,
    });
    s.frame();
    const mixed = await s.pixels();
    const colors = [mixed.at(36, 48), mixed.at(48, 48), mixed.at(12, 12)];
    check(
      "weighted layers test opaque depth before ordered destination readers",
      close(colors, [
        [0, 255, 0],
        [165, 0, 0],
        [0, 0, 0],
      ]),
      colors,
    );
    world.destroyImmediate(occluder);
    world.destroyImmediate(reader);
    for (const entity of planes) world.set(entity, Surface3D, { ordered: true });
    render.requestFrameDiagnostic();
    s.frame();
    const ordered = render.consumeFrameDiagnostic()!.spatial!.views[0]!;
    const exact = (await s.pixels()).at(48, 48);
    check(
      "material opt-out restores exact sort order and releases both weighted attachments",
      close([exact], [sorted]) && ordered.targetBytes?.wboit === 0,
      { exact, sorted, ordered },
    );
    for (const entity of planes) world.set(entity, Surface3D, { ordered: false, opacity: 0.999 });
    world.set(camera, Camera3D, { near: 0.01, far: 1000 });
    for (const z of [0.05, 500]) {
      world.setField(camera, Transform3D, "z", z);
      s.frame();
      const depthColor = (await s.pixels()).at(48, 48);
      check(
        "weighted near-opaque layers stay finite at " + z,
        close([depthColor], [[188, 0, 188]]),
        depthColor,
      );
    }
    // At 5 cm, one pixel of slope already changes the near-field weight substantially.
    for (const entity of planes) {
      world.set(entity, Transform3D, { qy: 0, qw: 1 });
      world.setField(entity, Surface3D, "opacity", 1 / 255);
    }
    for (const z of [0.05, 500]) {
      world.setField(camera, Transform3D, "z", z);
      s.frame();
      const faint = (await s.pixels()).at(48, 48);
      check(
        "two faint layers retain their individual channels at " + z,
        close([faint], [[13, 0, 13]]),
        faint,
      );
    }
  } finally {
    s.dispose();
  }
}

export async function spatialTransparency() {
  await weightedPlanes(false);
  await weightedPlanes(true);
  await orbitShells();
  await frostedGlass();
  await gltfGlass();
  await lifetime();
}

async function lifetime() {
  const s = await makeApp(96, 96, { graphics3D: true, aa: "off", antialias: true, deband: false });
  const { world, render } = s;
  const live = new Map<number, number>();
  const stop = render.traceResources(({ owner, kind, id, bytes }) => {
    if (
      owner !== "spatial.view.wboit" &&
      owner !== "spatial.view.destination" &&
      owner !== "spatial.view.opaque" &&
      owner !== "spatial.view.pyramid.scratch"
    )
      return;
    if (kind === "create") live.set(id, bytes);
    if (kind === "release" || kind === "loss") live.delete(id);
  });
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, clearColor: 0 });
    function plane(z: number) {
      const id = world.spawn();
      addTransform3D(world, id, { z });
      world.add(id, Primitive3D, { kind: "plane" });
      return id;
    }
    const wall = plane(-1);
    world.set(wall, Transform3D, { scaleX: 2, scaleY: 2 });
    world.add(wall, Surface3D, { kind: "basic", color: 0xffffff });
    const smoke = plane(0);
    world.add(smoke, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      color: 0xff0000,
      opacity: 0.5,
    });
    const glass = plane(0.5);
    const white = s.assets.texture("white");
    await Effect.runPromise(s.assets.whenLoaded());
    world.add(glass, Surface3D, {
      kind: "physical",
      roughness: 1,
      ior: 1.5,
      transmission: 1,
      opacity: 0.5,
      alphaMode: "blend",
      texture: white,
    });
    const multiply = plane(1);
    world.add(multiply, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      color: 0xffff00,
      blend: BlendMode.Multiply,
    });
    const subtract = plane(1.5);
    world.add(subtract, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      color: 0xff0000,
      blend: BlendMode.Subtract,
    });
    function enable(on: boolean) {
      world.setField(camera, Camera3D, "transparency", on ? "wboit" : "sorted");
      for (const id of [glass, multiply, subtract]) world.setField(id, Primitive3D, "visible", on);
    }
    async function draw() {
      const ticket = render.requestFrameDiagnostic();
      s.frame();
      const display = s.pixels("display");
      const report = await measuredFrame(render, ticket);
      const spatial = report.spatial!;
      const view = spatial.views[0]!;
      return {
        pixel: (await display).at(48, 48),
        generation: report.resources!.deviceGeneration,
        targetBytes: spatial.targetBytes,
        scratch: spatial.scratchBytes!,
        textures: spatial.textureBytes,
        mips: spatial.mipBytes,
        converted: spatial.conversionBytes!,
        targets: view.targetBytes!,
        timing: report.passes.find((p) => p.gpuTimings?.transparentWboit !== undefined)?.gpuTimings,
        unavailable: report.gpuUnavailable,
        peak: view.peakSamplers!,
        cost: report.resources!.views[0]!,
        liveBytes: [...live.values()].reduce((sum, bytes) => sum + bytes, 0),
      };
    }
    enable(false);
    const plain = await draw();
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    if (!caps.halfFloatTargets || !caps.drawBuffersIndexed) return;
    enable(true);
    const mixed = await draw();
    const color = 96 * 96 * 8;
    const scratch = 48 * 48 * 8;
    const pyramid = scratch + 8 * (48 * 48 + 24 * 24 + 12 * 12 + 6 * 6 + 3 * 3 + 1);
    const gpu = render.backend === "webgpu";
    const wboit = 96 * 96 * 9 * (gpu ? 5 : 1);
    const delta = 2 * color + pyramid + wboit;
    const converted = (16 * 16 + 8 * 8 + 4 * 4 + 2 * 2 + 1) * 4;
    check(
      "mixed glass and destination readers use one capture, one shared resolve and two weighted attachments",
      mixed.cost.samples === 4 &&
        mixed.cost.resolves === (gpu ? 7 : 5) &&
        mixed.cost.opaqueCopies === 1 &&
        mixed.targets.destination === color &&
        mixed.targets.opaque === color &&
        mixed.targets.pyramid === pyramid &&
        mixed.targets.wboit === wboit &&
        mixed.scratch - plain.scratch === scratch &&
        mixed.textures === plain.textures &&
        mixed.mips === plain.mips &&
        mixed.converted - plain.converted === converted &&
        mixed.cost.intermediateBytes - plain.cost.intermediateBytes === delta &&
        mixed.targetBytes - plain.targetBytes === delta + converted &&
        mixed.liveBytes === delta &&
        mixed.peak >= 3 &&
        mixed.peak <= caps.maxTextureImageUnits &&
        close([mixed.pixel], [[0, 224, 0]]),
      { plain, mixed, delta },
    );
    check(
      "weighted blending has an independent GPU stage on timestamp-capable devices",
      caps.timestampQuery
        ? mixed.timing?.opaque !== undefined &&
            mixed.timing.transparentWboit !== undefined &&
            mixed.timing.transparent !== undefined
        : mixed.unavailable === "unsupported" && !mixed.timing,
      mixed,
    );
    const ids = [...live.keys()];
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const restored = await draw();
    check(
      "recovery drops all old attachments and presents the same ordered result on its first frame",
      ids.length === 4 &&
        ids.every((id) => !live.has(id)) &&
        restored.generation > mixed.generation &&
        restored.liveBytes === delta &&
        restored.targetBytes === mixed.targetBytes &&
        restored.textures === mixed.textures &&
        restored.scratch === mixed.scratch &&
        restored.converted === mixed.converted &&
        close([restored.pixel], [mixed.pixel]),
      { ids, active: [...live], mixed, restored },
    );
    enable(false);
    s.assets.release([white]);
    s.frame();
    s.frame();
    const off = await draw();
    check(
      "disabling the three paths returns tracked targets, scratch and material textures to baseline",
      live.size === 0 &&
        off.targets.wboit === 0 &&
        off.targets.destination === 0 &&
        off.targets.pyramid === 0 &&
        off.targets.opaque === 0 &&
        off.cost.intermediateBytes === plain.cost.intermediateBytes &&
        off.targetBytes === plain.targetBytes &&
        off.scratch === plain.scratch &&
        off.textures === plain.textures &&
        off.converted === plain.converted &&
        close([off.pixel], [plain.pixel]),
      { plain, off, live: [...live] },
    );
  } finally {
    stop();
    s.dispose();
  }
}

async function orbitShells() {
  const s = await makeApp(96, 96, { graphics3D: true, aa: "off", deband: false });
  const { world, render } = s;
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, transparency: "wboit" });
    const shells = [world.spawn(), world.spawn()];
    for (const shell of shells) {
      addTransform3D(world, shell);
      world.add(shell, Primitive3D, { kind: "sphere" });
      world.add(shell, Surface3D, { kind: "physical", color: 0, alphaMode: "blend", opacity: 0.5 });
    }
    function place(direction: number) {
      for (const [index, shell] of shells.entries()) {
        const side = direction * (index ? 1 : -1);
        world.setField(shell, Transform3D, "x", side * 0.16);
        world.setField(shell, Surface3D, "emissive", side < 0 ? 0xff0000 : 0x0000ff);
      }
    }
    place(1);
    await Effect.runPromise(render.prepare());
    const caps = gpuCaps(s.pixi.renderer()!, "web");
    if (!caps.halfFloatTargets || !caps.drawBuffersIndexed) return;
    for (const angle of [-0.24, -0.01, 0, 0.01, 0.24]) {
      world.set(camera, Transform3D, {
        x: 4 * Math.sin(angle),
        z: 4 * Math.cos(angle),
        qy: Math.sin(angle / 2),
        qw: Math.cos(angle / 2),
      });
      place(1);
      s.frame();
      const first = await s.pixels("display");
      const center = first.at(48, 48);
      const original = first.all();
      if (!angle) shots["spatial-wboit-shells"] = first.png;
      place(-1);
      s.frame();
      const second = (await s.pixels("display")).all();
      const mismatches = second.reduce(
        (count, value, i) => count + Number(Math.abs(value - original[i]!) > 1),
        0,
      );
      check(
        "intersecting physical shells keep their colors when submission order reverses at " + angle,
        mismatches === 0 &&
          Math.abs(center[0]! - 165) < 4 &&
          center[1] === 0 &&
          Math.abs(center[2]! - 165) < 4,
        { center, mismatches },
      );
    }
  } finally {
    s.dispose();
  }
}

async function gltfGlass() {
  const published: PublishedAssets = await (await fetch("/published.json")).json();
  const s = await makeApp(128, 128, { graphics3D: true, published, aa: "off", deband: false });
  const { world, render, assets } = s;
  const allocations = new Map<number, number>();
  let builds = 0;
  const stop = render.traceResources(({ owner, kind, id, bytes }) => {
    if (owner !== "spatial.view.opaque" && owner !== "spatial.view.pyramid.scratch") return;
    if (kind === "create") {
      builds++;
      allocations.set(id, bytes);
    } else if (kind === "release" || kind === "loss") allocations.delete(id);
  });
  try {
    render.setQuality("high");
    world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2, transparency: "wboit" });
    const backdrop = world.spawn();
    addTransform3D(world, backdrop, { z: -1, scaleX: 2, scaleY: 2 });
    world.add(backdrop, Primitive3D, { kind: "plane" });
    world.add(backdrop, Surface3D, { kind: "basic", color: 0xffffff });
    // The first measured frame enables lifetime tracking before the unseen asset is staged.
    s.frame();
    const proof = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const prepared = yield* render.prepare({
            variants: [
              {
                kind: "model",
                id: "glass",
                revision: "1",
                path: "glass.glb",
                passes: ["color", "pick"],
              },
            ],
          });
          return prepared.inspect();
        }),
      ),
    );
    check(
      "an independently prepared glass model warms the same capture and retires both images",
      proof.kind === "ready" && builds === 2 && !allocations.size,
      { proof, builds, allocations: [...allocations.values()] },
    );
    const pane = world.spawn();
    addTransform3D(world, pane);
    world.add(pane, Model3D, { source: assets.asset("model3d", "glass.glb") });
    await Effect.runPromise(assets.whenLoaded());
    await Effect.runPromise(render.prepare());
    render.requestFrameDiagnostic();
    s.frame();
    const diagnostic = render.consumeFrameDiagnostic()!;
    const image = await s.pixels("display");
    const bands = [16, 48, 80, 112].map((x) => image.at(x, 64));
    shots["spatial-volume-map"] = image.png;
    check(
      "glTF transmission uses red on UV0 and volume thickness uses green on transformed UV1",
      close(bands, [
        [0, 0, 0],
        [250, 250, 250],
        [250, 69, 12],
        [250, 134, 69],
      ]) &&
        diagnostic.resources!.views[0]!.opaqueCopies === 1 &&
        allocations.size === 2 &&
        [...allocations.values()].reduce((sum, bytes) => sum + bytes, 0) ===
          diagnostic.spatial!.views[0]!.captureBytes &&
        diagnostic.spatial!.views[0]!.targetBytes?.wboit === 0,
      { bands, cost: diagnostic.resources!.views[0] },
    );
    check(
      "transmission and thickness share a single four-texel image with independent samplers",
      diagnostic.spatial!.textureBytes === 4 * 4 &&
        diagnostic.spatial!.views[0]!.peakSamplers === 4,
      {
        textures: diagnostic.spatial!.textureBytes,
        mips: diagnostic.spatial!.mipBytes,
        peak: diagnostic.spatial!.views[0]!.peakSamplers,
      },
    );
    render.setQuality("low");
    for (const order of [1, 2]) {
      const eye = world.spawn();
      addTransform3D(world, eye, { z: 4 });
      world.add(eye, Camera3D, { order, projection: "orthographic", height: 2 });
    }
    const measure = () => {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()!.spatial!.views;
    };
    const views = measure();
    const wall = (await s.pixels("display")).at(80, 64);
    const replay = (await s.pixels()).at(80, 64);
    check(
      "the last view over the scene-input budget keeps its opaque backdrop on display and replay",
      views.map((view) => view.captures).join() === "1,1,0" &&
        views[2]!.skippedSceneInputs?.includes("transmission") === true &&
        views[2]!.targetBytes?.pyramid === 0 &&
        close(
          [wall, replay],
          [
            [255, 255, 255],
            [255, 255, 255],
          ],
        ),
      { views, wall, replay },
    );
    world.destroyImmediate(camera);
    const admitted = measure();
    const restored = (await s.pixels("display")).at(80, 64);
    check(
      "an available slot restores the same glass material on the next frame",
      admitted.length === 2 &&
        admitted.every((view) => view.captures === 1 && !view.skippedSceneInputs) &&
        close([restored], [bands[2]!]),
      { admitted, restored, expected: bands[2] },
    );
    world.setField(pane, Model3D, "visible", false);
    s.frame();
    check("hiding the last model releases both opaque resources", !allocations.size, [
      ...allocations.values(),
    ]);
  } finally {
    stop();
    s.dispose();
  }
}

async function frostedGlass() {
  const s = await makeApp(128, 96, {
    graphics3D: "presentation",
    presentationEntities: 32,
    aa: "off",
    deband: false,
    antialias: true,
  });
  const { render } = s;
  const world = s.app.presentation;
  try {
    render.setQuality("high");
    s.world.remove(s.camera, Camera2D);
    const camera = world.spawn();
    addTransform3D(world, camera, { z: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 1.5, transparency: "wboit" });
    const plane = (x: number, z: number, scaleX: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { x, z, scaleX, scaleY: 1.5 });
      world.add(id, Primitive3D, { kind: "plane" });
      return id;
    };
    for (let i = 0; i < 16; i++) {
      const line = plane((i + 0.25) / 8 - 1, -1, 1 / 16);
      world.add(line, Surface3D, { kind: "basic", color: 0xffffff });
    }
    const measure = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const report = render.consumeFrameDiagnostic()!;
      const image = await s.pixels();
      return {
        colors: [image.at(58, 48), image.at(62, 48)],
        png: image.png,
        view: report.spatial!.views[0]!,
        cost: report.resources!.views[0]!,
      };
    };
    const plain = await measure();
    const glass = plane(0, 0, 2);
    world.add(glass, Surface3D, { kind: "physical", roughness: 0, transmission: 1, ior: 1.5 });
    const sharp = await measure();
    world.setField(glass, Surface3D, "roughness", 0.2);
    const satin = await measure();
    world.setField(glass, Surface3D, "roughness", 1);
    const frosted = await measure();
    shots["spatial-sharp-glass"] = sharp.png;
    shots["spatial-frosted-glass"] = frosted.png;
    check(
      "physical roughness blurs alternating stripes in linear light from one opaque draw",
      plain.cost.opaqueCopies === 0 &&
        sharp.cost.opaqueCopies === 1 &&
        frosted.cost.opaqueCopies === 1 &&
        sharp.view.targetBytes?.wboit === 0 &&
        sharp.colors[0]![0]! > 235 &&
        sharp.colors[1]![0]! < 25 &&
        frosted.colors.every((c) => c[0]! > 175 && c[0]! < 196) &&
        satin.colors[0]![0]! < sharp.colors[0]![0]! &&
        satin.colors[0]![0]! > frosted.colors[0]![0]! &&
        satin.colors[1]![0]! > sharp.colors[1]![0]! &&
        satin.colors[1]![0]! < frosted.colors[1]![0]!,
      {
        plain: plain.colors,
        sharp: sharp.colors,
        satin: satin.colors,
        frosted: frosted.colors,
        cost: frosted.cost,
      },
    );
    const extra = 8 * (64 * 48 + 32 * 24 + 16 * 12 + 8 * 6 + 4 * 3 + 2 * 1 + 64 * 48);
    const snapshot = 128 * 96 * 8 + extra;
    check(
      "one opaque draw supplies all six levels with one reusable half-resolution scratch image",
      plain.view.targetBytes?.pyramid === 0 &&
        frosted.view.targetBytes?.pyramid === extra &&
        frosted.view.captureBytes === snapshot &&
        frosted.cost.intermediateBytes - plain.cost.intermediateBytes === snapshot &&
        frosted.cost.draws === plain.cost.draws + 7 &&
        frosted.cost.instances === plain.cost.instances,
      { plain: plain.cost, frosted: frosted.cost, targetBytes: frosted.view.targetBytes, snapshot },
    );
    world.setField(glass, Surface3D, "ior", 1);
    const matched = await measure();
    check(
      "a matched refractive index retains sharp contrast even at maximum roughness",
      close(matched.colors, plain.colors),
      matched.colors,
    );
    world.add(camera, Fog3D, { mode: "distance", density: 12, color: 0x00ff00 });
    const fogged = await measure();
    check(
      "physical transmission follows camera fog",
      close(fogged.colors, [
        [0, 255, 0],
        [0, 255, 0],
      ]),
      fogged.colors,
    );
    world.remove(camera, Fog3D);
    world.set(glass, Surface3D, {
      roughness: 0,
      ior: 1.5,
      thickness: 1,
      attenuationDistance: 1,
      attenuationColor: 0xff8040,
    });
    const tinted = await measure();
    check(
      "white light crossing one absorption distance acquires the authored transmittance",
      close([tinted.colors[0]!], [[250, 126, 63]]),
      tinted.colors,
    );
    world.set(glass, Transform3D, { x: -0.5, scaleX: 1 });
    const other = plane(0.5, 0, 1);
    world.setField(other, Transform3D, "scaleZ", 2);
    world.add(other, Surface3D, {
      kind: "physical",
      transmission: 1,
      roughness: 0,
      ior: 1.5,
      thickness: 1,
      attenuationDistance: 1,
      attenuationColor: 0xff8040,
    });
    const paired = await measure();
    const thicker = (await s.pixels()).at(74, 48);
    check(
      "one instanced glass draw applies the optical path length of each transform",
      paired.cost.instances === plain.cost.instances + 2 &&
        paired.cost.draws === tinted.cost.draws &&
        close(
          [paired.colors[0]!, thicker],
          [
            [250, 126, 63],
            [250, 60, 8],
          ],
        ),
      { thicker, paired: paired.cost },
    );
    world.destroyImmediate(other);
    world.set(glass, Transform3D, { x: 0, scaleX: 2 });
    world.set(glass, Surface3D, {
      kind: "basic",
      alphaMode: "blend",
      transmission: 0,
      shader: surfaceHandle(TEST_FROST),
    });
    const { spatial } = render;
    if (spatial.kind !== "rendered") throw new Error("missing spatial renderer");
    const input = spatial.bindUniforms({ world: "presentation", entity: glass }, TEST_FROST);
    input.commit({ uniforms: { lod: -10 } });
    const base = await measure();
    input.commit({ uniforms: { lod: 99 } });
    const maximum = await measure();
    check(
      "sceneColorLod clamps to sharp and coarse levels alongside an opaque depth read",
      close(base.colors, plain.colors) &&
        close(maximum.colors, [
          [188, 188, 188],
          [188, 188, 188],
        ]) &&
        maximum.cost.opaqueCopies === 1 &&
        maximum.view.captureBytes === snapshot + 128 * 96 * 4,
      { base: base.colors, maximum: maximum.colors, plain: plain.colors },
    );
    world.setField(glass, Transform3D, "x", 10);
    const culled = await measure();
    check(
      "off-camera glass releases the entire pyramid and does no extra work",
      culled.png === plain.png &&
        culled.cost.opaqueCopies === 0 &&
        culled.cost.intermediateBytes === plain.cost.intermediateBytes &&
        culled.cost.draws === plain.cost.draws,
      { plain: plain.cost, culled: culled.cost },
    );
    input.release();
  } finally {
    s.dispose();
  }
}
