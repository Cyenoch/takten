import { Camera2D, Camera3D } from "@takten/camera";
import {
  Environment3D,
  PlanarReflection3D,
  Primitive3D,
  Surface3D,
  Water3D,
  WaterDisturber3D,
} from "@takten/graphics3d";
import { affine3D } from "@takten/math";
import { RenderTarget2D, targetTexture, view3D } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import {
  DataUtils,
  Mesh,
  OrthographicCamera,
  PlaneGeometry,
  RenderTarget,
  WebGLRenderer,
  WebGLRenderTarget,
} from "three";
import { WebGPURenderer } from "three/webgpu";
import { RippleField, WaterContacts } from "../src/three/ripples";
import { ripplesGL } from "../src/three/ripplesGL";
import { ripplesGPU } from "../src/three/ripplesGPU";
import { PlaneSurface } from "../src/three/water";
import { planeGL } from "../src/three/waterGL";
import { planeGPU } from "../src/three/waterGPU";
import { measuredFrame } from "./gpuWork";
import { check, shots } from "./report";
import { BACKEND, makeApp } from "./scene";

const horizontal = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
const bytes = 256 * 256 * 4;

export async function spatialRipples() {
  await cameraHistory();
  await sharedContacts();
  await stability();
}

async function sharedContacts() {
  const s = await makeApp(128, 64, {
    graphics3D: true,
    presentationEntities: 16,
    aa: "off",
    deband: false,
  });
  const { app, world, render } = s;
  const visuals = app.presentation;
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("medium");
    const eye = visuals.spawn();
    addTransform3D(visuals, eye, { ...horizontal, y: 4 });
    visuals.add(eye, Camera3D, { projection: "orthographic", height: 4, clearColor: 0 });
    const contact = (owner: typeof world, x: number) => {
      const actor = owner.spawn();
      addTransform3D(owner, actor, { x });
      owner.add(actor, WaterDisturber3D, { radius: 0.5, strength: 0.95 });
      return actor;
    };
    const boat = contact(world, -2);
    const splash = contact(visuals, 2);
    const sample = async () => {
      render.requestFrameDiagnostic();
      s.frame();
      const work = render.consumeFrameDiagnostic()!.resources!.views[0]!;
      const image = await s.pixels("display");
      return {
        left: image.at(32, 32)[0]!,
        right: image.at(96, 32)[0]!,
        draws: work.draws,
        passes: work.passes,
      };
    };
    for (const owner of [visuals, world]) {
      const lake = owner.spawn();
      addTransform3D(owner, lake, { ...horizontal, scaleX: 8, scaleY: 4 });
      owner.add(lake, Primitive3D, { kind: "plane" });
      owner.add(lake, Water3D, {
        ripples: true,
        octaves: 0,
        turbidity: 0,
        deepColor: 0,
        foam: 1,
        foamDepth: 0,
      });
      const name = owner === world ? "game" : "presentation";
      const first = await sample();
      check(
        name + " water receives separate impulses from identical entity IDs in both Worlds",
        boat === splash && first.left > 140 && first.right > 140,
        { boat, splash, first },
      );
      app.stepN(1199);
      const resumed = await sample();
      check(
        name +
          " water resumes after 20 seconds in one update without replaying stationary contacts",
        resumed.left === 0 &&
          resumed.right === 0 &&
          resumed.draws === first.draws &&
          resumed.passes === first.passes,
        { first, resumed },
      );
      // Keep the game clock increasing so only the other World's restore invalidates the field.
      const other = owner === world ? visuals : world;
      other.restore(other.snapshot());
      const reset = await sample();
      check(
        name + " water resets when the other contact World is restored",
        reset.left > 140 && reset.right > 140,
        reset,
      );
      owner.destroyImmediate(lake);
    }
  } finally {
    s.dispose();
  }
}

async function cameraHistory() {
  const s = await makeApp(128, 128, {
    graphics3D: true,
    aa: "off",
    antialias: false,
    deband: false,
  });
  const { world, render, app } = s;
  const live = new Map<number, number>();
  let creates = 0;
  const stop = render.traceResources(({ kind, owner, bytes, id }) => {
    if (owner !== "spatial.view.ripples") return;
    if (kind === "create") {
      live.set(id, bytes);
      creates++;
    } else if (kind === "loss" || kind === "release") live.delete(id);
  });
  try {
    world.remove(s.camera, Camera2D);
    render.setQuality("high");
    const camera = () => {
      const id = world.spawn();
      addTransform3D(world, id, { ...horizontal, y: 4 });
      world.add(id, Camera3D, {
        projection: "orthographic",
        height: 8,
        layerMask: 1,
        clearColor: 0,
      });
      world.add(id, Environment3D, { toneMapping: "linear" });
      return id;
    };
    const eye = camera();
    const lake = world.spawn();
    addTransform3D(world, lake, { ...horizontal, scaleX: 24, scaleY: 24 });
    world.add(lake, Primitive3D, { kind: "plane" });
    world.add(lake, Water3D, {
      ripples: true,
      octaves: 0,
      turbidity: 0,
      deepColor: 0,
      foam: 1,
      foamDepth: 0,
      refraction: 0.25,
      absorptionR: 0,
      absorptionG: 0,
      absorptionB: 0,
      caustics: 0,
    });
    const marker = world.spawn();
    addTransform3D(world, marker, { ...horizontal, y: -1, scaleX: 0.25, scaleY: 16 });
    world.add(marker, Primitive3D, { kind: "plane" });
    world.add(marker, Surface3D, { kind: "basic", color: 0x00ff00 });
    const boat = world.spawn();
    addTransform3D(world, boat, { y: 2 });
    world.add(boat, WaterDisturber3D, { radius: 0.5, strength: 0.95 });
    const frame = () => {
      render.requestFrameDiagnostic();
      s.frame();
      return render.consumeFrameDiagnostic()!;
    };
    await Effect.runPromise(render.prepare("startup"));
    const capture = render.requestFrameDiagnostic();
    s.frame();
    const displayed = s.pixels("display");
    const first = await measuredFrame(render, capture);
    const calm = await displayed;
    const timing = first.passes.find(
      (pass) => pass.gpuTimings?.waterRipples !== undefined,
    )?.gpuTimings;
    const { timestampQuery } = first.spatial!.caps!;
    check(
      timestampQuery
        ? "the first ripple update reports its native GPU interval"
        : "the first ripple update reports unavailable GPU timestamps on this device",
      timestampQuery
        ? timing?.waterRipples !== undefined
        : first.gpuUnavailable === "unsupported" && !timing,
      { timing, unavailable: first.gpuUnavailable },
    );
    const still = calm.all();
    check(
      "one visible pond owns two 256-square RG16F histories without a depth attachment",
      first.spatial!.views.find((row) => row.camera === eye)?.targetBytes?.ripples === 2 * bytes &&
        live.size === 2 &&
        [...live.values()].every((n) => n === bytes),
      { first: first.spatial!.views, live: [...live] },
    );
    world.setField(boat, Transform3D, "y", 0);
    world.setField(boat, WaterDisturber3D, "layer", 1);
    frame();
    check(
      "a contact above the lake or hidden by the camera mask produces no wake",
      (await s.pixels("display")).png === calm.png,
      [...live],
    );
    world.setField(boat, WaterDisturber3D, "layer", 0);
    const snapshot = world.snapshot();
    frame();
    const splash = await s.pixels("display");
    const centre = splash.at(64, 64);
    shots["water-splash"] = splash.png;
    check(
      "entering the surface adds crest foam while a screenshot leaves history untouched",
      centre[0]! > 140 && centre[2]! > 140 && (await s.pixels()).png === splash.png,
      centre,
    );
    world.setField(lake, Water3D, "foam", 0);
    world.setField(boat, Transform3D, "x", 0.5);
    frame();
    const wake = await s.pixels("display");
    const moved = wake.all();
    const distortion = (data: Uint8ClampedArray, min: number) => {
      let total = 0;
      for (let y = 0; y < 128; y++) {
        if (Math.abs(y - 64) < min) continue;
        for (let x = 0; x < 128; x++) {
          const k = (y * 128 + x) * 4 + 1;
          total += Math.abs(still[k]! - data[k]!);
        }
      }
      return total;
    };
    const initial = distortion(moved, 10);
    world.setField(boat, Transform3D, "y", 2);
    app.stepN(22);
    frame();
    const expanded = await s.pixels("display");
    const later = distortion(expanded.all(), 10);
    shots["water-wake"] = expanded.png;
    check(
      "the moving contact perturbs refraction and the wake expands beyond the contact radius",
      distortion(moved, 0) > 1000 && later > initial + 400,
      { initial, later },
    );
    const frozen = expanded.png;
    app.frame(0);
    check(
      "a zero-time presentation does not integrate the wave equation",
      (await s.pixels()).png === frozen,
      [...live],
    );
    const temporary = world.spawn();
    addTransform3D(world, temporary, { x: 100 });
    world.add(temporary, Primitive3D);
    app.frame(0);
    const waveIds = [...live.keys()];
    const beforeCollapse = creates;
    world.destroyImmediate(temporary);
    render.resize(0, 0, 1);
    app.frame(0);
    render.resize(128, 128, 1);
    app.frame(0);
    check(
      "a collapsed canvas resumes the same wave field and undamped wake",
      creates === beforeCollapse &&
        waveIds.length === 2 &&
        waveIds.every((id) => live.has(id)) &&
        (await s.pixels("display")).png === frozen,
      { waveIds, live: [...live], creates, beforeCollapse },
    );
    app.stepN(450);
    frame();
    const residual = distortion((await s.pixels("display")).all(), 0);
    check("an exited contact damps back to still water", residual < later / 10, {
      residual,
      later,
    });
    world.restore(snapshot);
    frame();
    check(
      "timeline restore resets wave history and repeats the initial splash",
      (await s.pixels("display")).png === splash.png,
      [...live],
    );
    const target = camera();
    const texture = targetTexture(s.assets, "pond");
    world.add(target, RenderTarget2D, { texture, width: 72, height: 40, everyFrames: 0 });
    await Effect.runPromise(s.assets.whenLoaded([texture]));
    const start = frame();
    const pair = start.spatial!.views;
    check(
      "the screen and a held texture own independent fixed-size fields",
      pair.length === 2 &&
        pair.every((row) => row.targetBytes?.ripples === 2 * bytes) &&
        live.size === 4 &&
        [...live.values()].every((n) => n === bytes),
      { pair, live: [...live] },
    );
    const baseline = creates;
    const held = frame().spatial!.views;
    check(
      "a held view does not allocate another pair",
      creates === baseline && held.some((row) => row.camera === target && !row.refreshed),
      { held, creates, baseline },
    );
    const initialWork = start.resources!.views.find((row) => row.view.destination === texture)!;
    app.stepN(1198);
    world.setField(target, RenderTarget2D, "everyFrames", 1);
    world.setField(boat, Transform3D, "x", 1);
    const refresh = frame();
    const resumed = refresh.resources!.views.find((row) => row.view.destination === texture)!;
    const current = await s.pixels("display");
    check(
      "a long-held target resumes with one current update and the live camera sees the moved contact",
      refresh.spatial!.views.some((row) => row.camera === target && row.refreshed) &&
        creates === baseline &&
        resumed.draws === initialWork.draws &&
        resumed.passes === initialWork.passes &&
        current.at(64, 64)[0] === 0 &&
        current.at(80, 64)[0]! > 140,
      { initialWork, resumed, previous: current.at(64, 64), moved: current.at(80, 64) },
    );
    world.setField(boat, Transform3D, "x", 0);
    world.setField(target, RenderTarget2D, "everyFrames", 0);
    const prior = [...live.keys()];
    world.set(target, RenderTarget2D, { width: 89, height: 53 });
    const resized = frame().spatial!.views;
    check(
      "resizing a named output replaces only that camera's field at the original simulation size",
      resized.some(
        (row) => row.camera === target && row.refreshed && row.targetBytes?.ripples === 2 * bytes,
      ) &&
        creates === baseline + 2 &&
        prior.filter((id) => live.has(id)).length === 2 &&
        live.size === 4,
      { resized, prior, live: [...live], creates, baseline },
    );
    const old = [...live.keys()];
    await s.loseGpu();
    await Effect.runPromise(render.prepare("startup"));
    const recovered = frame().spatial!.views;
    const restored = (await s.pixels("display")).at(64, 64);
    check(
      "device recovery retires every old field and starts with a fresh contact",
      live.size === 4 &&
        old.every((id) => !live.has(id)) &&
        restored[2]! > 140 &&
        recovered.every((row) => row.targetBytes?.ripples === bytes * 2),
      { old, recovered, restored, live: [...live] },
    );
    const screen = world.get(eye, Camera3D);
    world.remove(eye, Camera3D);
    frame();
    const retained = [...live.keys()];
    world.setField(target, RenderTarget2D, "everyFrames", 1);
    const only = frame().spatial!.views;
    check(
      "the last frozen camera resumes its own wave field after a frame with no spatial draws",
      retained.length === 2 &&
        retained.every((id) => live.has(id)) &&
        only.length === 1 &&
        only[0]!.refreshed &&
        only[0]!.targetBytes?.ripples === bytes * 2,
      { retained, live: [...live], only },
    );
    world.add(eye, Camera3D, screen);
    render.setQuality("low");
    const low = frame().spatial!.views;
    check(
      "low quality releases all interactive fields",
      live.size === 0 && low.every((row) => row.targetBytes?.ripples === 0),
      { low, live: [...live] },
    );
    render.setQuality("medium");
    const medium = frame().spatial!.views;
    check(
      "medium quality recreates both fields",
      live.size === 4 && medium.every((row) => row.targetBytes?.ripples === 2 * bytes),
      { medium, live: [...live] },
    );
    world.setField(lake, Water3D, "ripples", false);
    const dry = frame().spatial!.views;
    check(
      "disabling interactive ripples retires both pairs while water keeps refracting",
      !live.size && dry.every((row) => row.targetBytes?.ripples === 0 && row.captures === 1),
      { dry, live: [...live] },
    );
    // Only the reflection can contribute red. The marker below the surface is green.
    world.destroyImmediate(target);
    const ceiling = world.spawn();
    addTransform3D(world, ceiling, {
      x: 2.25,
      y: 6,
      qx: Math.SQRT1_2,
      qw: Math.SQRT1_2,
      scaleX: 4,
      scaleY: 8,
    });
    world.add(ceiling, Primitive3D, { kind: "plane" });
    world.add(ceiling, Surface3D, { kind: "basic", color: 0xff0000 });
    world.add(lake, PlanarReflection3D);
    world.setField(lake, Water3D, "foam", 0);
    frame();
    const flat = await s.pixels("display");
    const reference = flat.all();
    const dark = flat.at(60, 64);
    const lit = flat.at(80, 64);
    world.setField(lake, Water3D, "ripples", true);
    const costs = frame().spatial!.views[0]!.targetBytes!;
    const bent = await s.pixels("display");
    const disturbed = bent.all();
    let red = 0;
    for (let y = 56; y < 72; y++) {
      for (let x = 56; x < 72; x++) {
        const pixel = (y * 128 + x) * 4;
        red += Math.abs(reference[pixel]! - disturbed[pixel]!);
      }
    }
    check(
      "a fresh wake bends the reflected ceiling edge on medium quality with foam disabled",
      costs.planar > 0 &&
        costs.ripples === 2 * bytes &&
        red > 500 &&
        dark[0] === 0 &&
        lit[0]! > 30 &&
        lit[0] === bent.at(80, 64)[0],
      { costs, red, dark, lit, outside: bent.at(80, 64) },
    );
  } finally {
    stop();
    s.dispose();
  }
}

async function stability() {
  const s = await makeApp(16, 16, { graphics3D: true });
  const { world } = s;
  const webgl = BACKEND === "webgl2" ? new WebGLRenderer() : undefined;
  const gpu = webgl ? undefined : new WebGPURenderer();
  if (gpu) await gpu.init();
  const pass = webgl ? ripplesGL(webgl) : ripplesGPU(gpu!);
  const field = new RippleField(webgl ? WebGLRenderTarget : RenderTarget, pass);
  const plane = new PlaneSurface(webgl ? planeGL : planeGPU, true);
  const lake = world.spawn();
  world.add(lake, Water3D, { octaves: 0, ripples: true });
  const mesh = new Mesh(new PlaneGeometry(1, 1), plane.material);
  mesh.rotation.x = -Math.PI / 2;
  mesh.scale.setScalar(32);
  mesh.updateMatrixWorld();
  const camera = new OrthographicCamera();
  const view = view3D({
    viewport: { x: 0, y: 0, width: 256, height: 256 },
    clearColor: 0,
    pose: affine3D.identity(),
    projection: { kind: "orthographic", height: 16, near: 0.1, far: 100 },
  });
  const contacts = new WaterContacts(world);
  plane.contacts = [contacts];
  const actors = Array.from({ length: 20 }, (_, i) => {
    const id = world.spawn();
    addTransform3D(world, id, { z: (i % 4) * 0.01 });
    world.add(id, WaterDisturber3D, { strength: 0.9, radius: 0.3 });
    return id;
  });
  const rgba = new Float32Array(256 * 256 * 4);
  const read = async () => {
    if (gpu) {
      const raw = await gpu.readRenderTargetPixelsAsync(field.current, 0, 0, 256, 256);
      if (!(raw instanceof Uint16Array) || raw.length !== 256 * 256 * 2)
        throw new Error("unexpected RG16F readback");
      return raw;
    }
    const gl = webgl!.getContext() as WebGL2RenderingContext;
    gl.readPixels(0, 0, 256, 256, gl.RGBA, gl.FLOAT, rgba);
    if (gl.getError() !== gl.NO_ERROR) throw new Error("RG16F ripple readback failed");
    return rgba;
  };
  const update = (tick: number) => {
    contacts.sample(1, () => true);
    plane.place(world, lake, mesh, 0, 0xffffff, tick / 60);
    field.update(pass, plane, camera, view);
  };
  try {
    let peak = 0,
      moving = 0;
    for (let tick = 0; tick < 1000; tick++) {
      const x = Math.sin(tick * 0.27) * 1.5;
      for (const id of actors) world.setField(id, Transform3D, "x", x);
      s.app.stepN(1);
      update(tick);
      const values = await read();
      let largest = 0;
      if (values instanceof Uint16Array) {
        // IEEE binary16 magnitudes sort in the same order as their unsigned bits.
        for (const bits of values) largest = Math.max(largest, bits & 0x7fff);
        if (largest > 0x3c00) throw new Error("unstable RG16F sample on frame " + tick);
        largest = DataUtils.fromHalfFloat(largest);
      } else {
        for (let i = 0; i < values.length; i += 4)
          largest = Math.max(largest, Math.abs(values[i]!), Math.abs(values[i + 1]!));
      }
      if (!(largest <= 1)) throw new Error("unbounded wave on frame " + tick);
      if (largest > 0.5) moving++;
      peak = Math.max(peak, largest);
    }
    check(
      "1000 frames of twenty overlapping actors keep every current and previous texel finite and bounded",
      peak === 1 && moving > 990 && pass.step.params.x <= 0.24,
      { peak, moving, cfl: pass.step.params.x },
    );
    const previous = (await read()).slice();
    camera.position.x += 0.8;
    camera.position.z -= 1.2;
    camera.updateMatrixWorld();
    update(999);
    const next = await read();
    const stride = gpu ? 2 : 4;
    let drift = 0;
    for (let y = 0; y < 256; y++) {
      for (let x = 0; x < 256; x++) {
        const prior = (x + 13 + (y - 19) * 256) * stride;
        const now = (x + y * 256) * stride;
        for (let c = 0; c < 2; c++) {
          const expected = x + 13 >= 256 || y < 19 ? 0 : previous[prior + c];
          if (expected !== next[now + c]) drift++;
        }
      }
    }
    check(
      "camera motion translates both time slices by exactly the snapped cell offset and clears new borders",
      drift === 0,
      { drift, shift: pass.step.shift.toArray() },
    );
  } finally {
    plane.dispose();
    mesh.geometry.dispose();
    camera.dispose();
    field.dispose();
    pass.dispose();
    webgl?.dispose();
    await gpu?.dispose();
    s.dispose();
  }
}
