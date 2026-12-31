import { Camera2D, Camera3D, LocalCamera } from "@takten/camera";
import {
  Cutaway3D,
  Decal3D,
  Environment3D,
  Fog3D,
  Light3D,
  Primitive3D,
  Sky3D,
  Surface3D,
  Terrain3D,
  VisibilityRange3D,
} from "@takten/graphics3d";
import { configureLogging, ringSink } from "@takten/log";
import { BlendMode, surfaceHandle, type SurfaceProgram } from "@takten/render";
import { addTransform3D, Transform3D } from "@takten/transform";
import { Effect } from "effect";
import { Material } from "three";
import { GpuWorkCounter } from "./gpuWork";
import { check, close, shots } from "./report";
import { makeApp } from "./scene";

declare const TEST_DECAL_TERRAIN: SurfaceProgram;

export async function decalViews() {
  const s = await makeApp(256, 64, {
    graphics3D: true,
    presentationEntities: 4,
    textureFilter: "nearest",
  });
  const { world, assets, render } = s;
  const panels = s.app.presentation;
  try {
    world.remove(s.camera, Camera2D);
    const eyes = [0, 1].map((seat) => {
      const id = world.spawn();
      addTransform3D(world, id, { z: 4 });
      world.add(id, Camera3D, {
        projection: "orthographic",
        height: 2,
        viewportX: seat * 0.5,
        viewportWidth: 0.5,
        layerMask: seat ? 5 : 3,
        clearColor: 0,
      });
      s.app.get(LocalCamera).setSeat(id, seat);
      return id;
    });
    for (const x of [-1, 1]) {
      const panel = panels.spawn();
      const rotation = x < 0 ? { qy: 1, qw: 0 } : {};
      addTransform3D(panels, panel, { ...rotation, x, z: 1, scaleX: 1.75, scaleY: 1.75 });
      panels.add(panel, Primitive3D, { kind: "plane" });
      panels.add(panel, Surface3D, { kind: "basic", color: 0, side: "double" });
      panels.add(panel, Cutaway3D, { group: x < 0 ? 1 : 2, mode: "clip", feather: 0 });
      panels.add(panel, VisibilityRange3D);
    }
    const white = assets.texture("white");
    const yellow = assets.texture("yellow");
    const magenta = assets.texture("magenta");
    const slopes = assets.texture("slopes");
    // Interleaving the panels puts two separate ranges of one image on each receiver.
    const marks = [
      0xff0000, 0x0000ff, 0xffffff, 0x00ff00, 0x00ff00, 0xff0000, 0x0000ff, 0xffffff,
    ].map((tint, order) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: [-1.375, 0.625, -0.625, 1.375][order % 4]!, z: 1.1 });
      world.add(id, Decal3D, {
        texture: white,
        width: 0.65,
        layer: order < 4 ? 1 : 2,
        order,
        tint,
      });
      return id;
    });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async (label: string) => {
      s.frame();
      const image = await s.pixels();
      shots["decal-views-" + label] = image.png;
      return [20, 44, 84, 108, 148, 172, 212, 236].map((x) => image.at(x, 32));
    };
    const red = [255, 0, 0],
      green = [0, 255, 0],
      blue = [0, 0, 255],
      full = [255, 255, 255];
    const first = await sample("shared");
    // The left panel faces away from the camera. Moving both projectors behind
    // their panels must reject them regardless of the original mesh winding.
    for (const id of marks.slice(0, 2)) world.set(id, Transform3D, { qy: 1, qw: 0, z: 0.9 });
    const back = await sample("back");
    const black = [0, 0, 0];
    check(
      "both sides of a double-sided receiver test the visible face against the projector",
      close(first, [red, full, blue, green, green, blue, red, full]) &&
        close(back, [black, full, black, green, green, blue, red, full]),
      { first, back },
    );
    for (const id of marks.slice(0, 2)) world.set(id, Transform3D, { qy: 0, qw: 1, z: 1.1 });
    world.setField(marks[2]!, Decal3D, "texture", yellow);
    world.setField(marks[7]!, Decal3D, "texture", magenta);
    world.setField(eyes[1]!, Camera3D, "order", -1);
    const swapped = await sample("swapped");
    const colors = [red, [255, 255, 0], blue, green, green, blue, red, [255, 0, 255]];
    check(
      "two receivers keep separate projector ranges and replacement textures in either view order",
      close(swapped, colors),
      { first, swapped },
    );
    // These marks extend the final color run. The unlit panel has no normal sampler.
    for (let i = 0; i < 13; i++) {
      const id = world.spawn();
      addTransform3D(world, id, { x: 1.375, z: 1.1 });
      world.add(id, Decal3D, {
        texture: magenta,
        normalMap: i % 2 ? 0 : slopes,
        fallback: "color",
        width: 0.65,
        layer: 2,
        order: 8 + i,
      });
    }
    render.requestFrameDiagnostic();
    const fallback = await sample("fallback");
    const views = render.consumeFrameDiagnostic()!.spatial!.views;
    const firstSeat = views.find((view) => view.seat === 0)?.surfaces;
    const secondSeat = views.find((view) => view.seat === 1)?.surfaces;
    check(
      "only the second seat reports the seven unlit normal fallbacks",
      firstSeat?.decals.length === 4 &&
        !!secondSeat?.materials.includes("unlit") &&
        secondSeat.decals.filter((row) => row.status === "color" && row.reason === "unlit")
          .length === 7,
      { firstSeat, secondSeat },
    );
    check(
      "an explicit color fallback shares the effective sampler slot",
      close(fallback, colors),
      fallback,
    );
    if (render.spatial.kind !== "rendered") throw new Error("missing 3D renderer");
    render.spatial.setCutaway(
      { world: "game", entity: eyes[0]!, seat: 0 },
      { at: { x: -0.625, y: 0, z: 0 }, groups: 1, radiusPixels: 7, fadeSeconds: 0 },
    );
    const cut = await sample("cut");
    colors[1] = [0, 0, 0];
    check(
      "only one projected mark opens with its receiver in the focused seat",
      close(cut, colors),
      cut,
    );
    await s.loseGpu();
    const restored = await sample("restored");
    check(
      "projector bindings and cutaway coverage survive device recovery",
      close(restored, colors),
      restored,
    );
    world.setField(marks[0]!, Decal3D, "tint", 0xbcbcbc);
    const overlay = world.spawn();
    addTransform3D(world, overlay, { x: -1.375, z: 1.1 });
    world.add(overlay, Decal3D, {
      texture: white,
      tint: 0x808080,
      opacity: 0.5,
      width: 0.65,
      order: 30,
      layer: 1,
    });
    const blends = [];
    for (const blend of [
      BlendMode.Normal,
      BlendMode.Add,
      BlendMode.Multiply,
      BlendMode.Screen,
      BlendMode.Erase,
      BlendMode.Subtract,
    ]) {
      world.setField(overlay, Decal3D, "blend", blend);
      s.frame();
      blends.push((await s.pixels()).at(20, 32));
    }
    check(
      "overlapping decals apply all six blend modes in linear color",
      close(
        blends,
        [162, 205, 150, 197, 137, 169].map((v) => [v, v, v]),
      ),
      blends,
    );
  } finally {
    s.dispose();
  }
}

export async function decalReceivers() {
  const s = await makeApp(256, 128, { graphics3D: "presentation", presentationEntities: 64 });
  const { assets, render } = s;
  const world = s.app.presentation;
  try {
    s.world.remove(s.camera, Camera2D);
    const eye = world.spawn();
    addTransform3D(world, eye, { z: 4 });
    world.add(eye, Camera3D, { projection: "orthographic", height: 2 });
    const sun = world.spawn();
    addTransform3D(world, sun, { qy: Math.sin(Math.PI / 8), qw: Math.cos(Math.PI / 8) });
    world.add(sun, Light3D, { kind: "directional", intensity: 2.8, shadowCascades: 1 });
    const panel = (x: number, color: number) => {
      const id = world.spawn();
      addTransform3D(world, id, { x, scaleX: 2, scaleY: 2 });
      world.add(id, Primitive3D, { kind: "plane", receiveShadow: true });
      world.add(id, Surface3D, { color });
      return id;
    };
    const left = panel(-1, 0);
    const right = panel(1, 0xff0000);
    const white = assets.texture("white");
    const yellow = assets.texture("yellow");
    const slopes = assets.texture("slopes");
    const level = assets.texture("level");
    const sky = assets.texture("quad");
    const mark = world.spawn();
    addTransform3D(world, mark, { z: 0.1 });
    world.add(mark, Decal3D, { texture: white, normalMap: slopes, width: 4 });
    await Effect.runPromise(assets.whenLoaded());
    const sample = async (name: string, count: number) => {
      s.frame();
      const image = await s.pixels();
      shots["decal-receiver-" + name] = image.png;
      return Array.from({ length: count }, (_, i) =>
        image.at(Math.floor(((i + 0.75) * 256) / count), 64),
      );
    };
    render.requestFrameDiagnostic();
    const batched = await sample("batched", 2);
    const batches = render.consumeFrameDiagnostic()!.spatial!.views[0]!.batches;
    world.setField(right, Primitive3D, "receiveShadow", false);
    const separate = await sample("separate", 2);
    check(
      "projected paint covers instance tints before lighting without splitting the batch",
      !!batches?.some((batch) => batch.instances === 2 && batch.draws === 1) &&
        close(batched, separate) &&
        batched.every(([r, g]) => r! > 100 && r === g),
      { batched, separate, batches },
    );

    world.set(sun, Light3D, { castShadow: true, lowShadow: true });
    const roof = world.spawn();
    addTransform3D(world, roof, { x: -0.45, z: 0.05, scaleX: 0.35, scaleZ: 0.04 });
    world.add(roof, Primitive3D, { castShadow: true });
    world.add(roof, Surface3D, { kind: "basic", color: 0xff00ff });
    world.add(roof, VisibilityRange3D, { shadowOnly: true });
    render.requestFrameDiagnostic();
    const shaded = await sample("roof", 2);
    const projected = render.consumeFrameDiagnostic()!.spatial!.views[0]!.surfaces!.decals;
    check(
      "a shadow-only unlit roof shades the lit panel without receiving its required normal decal",
      shaded[0]![0]! < 30 &&
        close([shaded[1]!], [separate[1]!]) &&
        projected.length === 1 &&
        projected[0]!.entity === mark &&
        projected[0]!.status === "normal",
      { shaded, separate, projected },
    );
    world.destroyImmediate(roof);
    world.destroyImmediate(right);
    world.destroyImmediate(mark);
    world.set(left, Transform3D, { x: 0, scaleX: 4 });
    world.set(left, Surface3D, {
      color: 0xffffff,
      texture: assets.texture("pair"),
      normalMap: level,
      emissiveMap: assets.texture("ballWhite"),
      emissive: 0x000020,
    });
    world.add(eye, Sky3D, { image: sky });
    world.add(eye, Environment3D, { image: sky, intensity: 0.2, toneMapping: "linear" });
    world.add(eye, Fog3D, { mode: "combined", density: 0.02 });
    await Effect.runPromise(assets.whenLoaded());
    const limits = s.devices.at(-1)?.limits;
    const gl = limits ? undefined : s.canvas.getContext("webgl2");
    // Three surface maps, DFG, environment, panorama, one shadow and a load-only table.
    const slots = limits
      ? Math.min(limits.maxSampledTexturesPerShaderStage - 1, limits.maxSamplersPerShaderStage) - 7
      : gl!.getParameter(gl!.MAX_TEXTURE_IMAGE_UNITS) - 8;
    const count = Math.floor(slots / 2) + 1;
    const marks = Array.from({ length: count }, (_, order) => {
      const id = world.spawn();
      addTransform3D(world, id, { x: ((order + 0.5) * 4) / count - 2, z: 0.1 });
      world.add(id, Decal3D, {
        width: 4 / count,
        texture: order % 2 ? yellow : white,
        order,
        normalMap: slopes,
        fallback: order === count - 1 ? "require" : "color",
      });
      return id;
    });
    // One extra normal on the penultimate mark collapses into its color run.
    const overlap = world.spawn();
    addTransform3D(world, overlap, { x: ((count - 1.5) * 4) / count - 2, z: 0.1 });
    world.add(overlap, Decal3D, {
      width: 4 / count,
      texture: count % 2 ? yellow : white,
      order: count - 2,
      normalMap: level,
      fallback: "color",
    });
    render.requestFrameDiagnostic();
    const automatic = await sample("limited", count);
    const submitted = render.consumeFrameDiagnostic()!.spatial!.views[0]!.surfaces;
    world.destroyImmediate(overlap);
    const optional = marks.slice(count - 1 - (2 * count - slots), -1);
    for (const id of optional) world.setField(id, Decal3D, "normalMap", 0);
    const explicit = await sample("explicit", count);
    const last = marks.at(-1)!;
    check(
      "submitted material, protected normal and per-projector slot loss match the receiver",
      !!submitted?.materials.includes("lit") &&
        submitted.decals.some((row) => row.entity === last && row.status === "normal") &&
        [...optional, overlap].every((entity) =>
          submitted.decals.some(
            (row) => row.entity === entity && row.status === "color" && row.reason === "slots",
          ),
        ),
      { submitted, optional, overlap, last },
    );
    world.setField(last, Decal3D, "normalMap", 0);
    const flat = await sample("flat", count);
    check(
      "the device budget merges adjacent color alternatives and keeps the last required normal",
      close(automatic, explicit) && !close(automatic, flat),
      { slots, automatic, explicit, flat },
    );
    for (const id of marks) world.set(id, Decal3D, { normalMap: slopes, fallback: "require" });
    configureLogging({ level: "warning", sinks: [ringSink()] });
    try {
      const failure = await Effect.runPromise(Effect.flip(render.prepare()));
      check(
        "preparation identifies a required projector over the receiver budget",
        failure.detail.includes("Decal3D entity " + last + " normalMap") &&
          failure.detail.includes("sampler budget (" + slots + ")"),
        failure.detail,
      );
    } finally {
      configureLogging({ level: "warning" });
    }
  } finally {
    s.dispose();
  }
}

export async function decalTerrain() {
  const s = await makeApp(320, 32, {
    graphics3D: "presentation",
    presentationEntities: 32,
    terrain: {
      plain: { width: 20, depth: 2, columns: 20, rows: 2, heights: Array(63).fill(0) },
      slope: { width: 3, depth: 2, columns: 3, rows: 1, heights: [0, 0, 0, 0, 1, 1, 1, 1] },
    },
  });
  const { assets, render } = s;
  const world = s.app.presentation;
  const work = new GpuWorkCounter();
  const clone = Material.prototype.clone;
  let clones = 0;
  Material.prototype.clone = function () {
    clones++;
    return clone.call(this);
  };
  try {
    s.world.remove(s.camera, Camera2D);
    const down = { qx: -Math.SQRT1_2, qw: Math.SQRT1_2 };
    const camera = world.spawn();
    addTransform3D(world, camera, { ...down, y: 4 });
    world.add(camera, Camera3D, { projection: "orthographic", height: 2 });
    const sun = world.spawn();
    addTransform3D(world, sun, down);
    world.add(sun, Light3D, { kind: "ambient", intensity: Math.PI });
    const floor = world.spawn();
    addTransform3D(world, floor);
    world.add(floor, Terrain3D, { source: "plain" });
    world.add(floor, Surface3D, { shader: surfaceHandle(TEST_DECAL_TERRAIN) });
    const bind = () => {
      const { spatial } = render;
      if (spatial.kind !== "rendered") throw new Error("missing 3D renderer");
      spatial.bindUniforms({ world: "presentation", entity: floor }, TEST_DECAL_TERRAIN).commit({});
    };
    bind();
    const texture = assets.texture("white");
    await Effect.runPromise(assets.whenLoaded());
    s.frame();
    const clear = (await s.pixels()).at(8, 16);
    const marks = [];
    const failures = [];
    let pipelines = 0;
    let copies = 0;
    for (let frame = 0; frame < 60; frame++) {
      if (frame < 20) {
        const id = world.spawn();
        addTransform3D(world, id, { ...down, x: frame - 9.5, y: 0.1 });
        world.add(id, Decal3D, {
          texture,
          order: frame,
          tint: frame % 2 ? 0x00ff00 : 0xff0000,
          width: 1.5,
          height: 0.75,
        });
        marks.push(id);
      } else if (frame < 40) {
        world.setField(marks[frame - 20]!, Transform3D, "z", 0.5);
      } else {
        world.destroyImmediate(marks[frame - 40]!);
      }
      work.take();
      clones = 0;
      s.frame();
      const made = work.take().pipelines;
      if (frame > 0) {
        pipelines += made;
        copies += clones;
      }
      const image = await s.pixels();
      if (frame === 19 || frame === 39 || frame === 59) shots["decal-terrain-" + frame] = image.png;
      const expected = (index: number, moved: boolean) => {
        if (index > frame || index <= frame - 40 || moved !== index <= frame - 20) return clear;
        // White ambient light contributes a small specular term even to the dark channels.
        return index % 2 ? [35, 255, 35] : [255, 35, 35];
      };
      for (const moved of [false, true]) {
        const y = moved ? 24 : 16;
        for (let index = 0; index < 20; index++) {
          const color = expected(index, moved);
          const sample = image.at(16 * index + 8, y);
          if (!close([sample], [color])) failures.push({ frame, index, y, sample, color });
          if (index === 0) continue;
          const overlap = image.at(16 * index, y);
          const last = color === clear ? expected(index - 1, moved) : color;
          if (!close([overlap], [last])) failures.push({ frame, index, y, overlap, last });
        }
      }
    }
    check(
      "twenty terrain marks spawn, move, overlap in order and expire over sixty frames",
      clear[0]! > 200 && failures.length === 0,
      { clear, count: failures.length, first: failures.slice(0, 3) },
    );
    check(
      "the warm terrain decal layout needs no further material clones or pipelines",
      copies === 0 && pipelines === 0,
      { copies, pipelines },
    );
    const slopes = assets.texture("slopes");
    const level = assets.texture("level");
    const frame = assets.texture("frame");
    const pair = assets.texture("pair");
    await Effect.runPromise(assets.whenLoaded());
    const tilt = Math.sin(Math.PI / 8) * Math.SQRT1_2;
    const roll = Math.cos(Math.PI / 8) * Math.SQRT1_2;
    world.set(sun, Transform3D, { qx: -roll, qy: tilt, qz: -tilt, qw: roll });
    world.set(sun, Light3D, { kind: "directional" });
    const sample = async (name: string) => {
      s.frame();
      const image = await s.pixels();
      shots["decal-normal-" + name] = image.png;
      return [96, 136, 160, 184, 224].map((x) => image.at(x, 16));
    };
    const bare = await sample("base");
    const decal = world.spawn();
    addTransform3D(world, decal, { ...down, y: 0.1 });
    world.add(decal, Decal3D, { texture, normalMap: slopes, width: 4, height: 2 });
    const full = await sample("slopes");
    world.set(decal, Decal3D, { opacity: 0.5 });
    const half = await sample("half");
    world.set(decal, Decal3D, { alphaCutoff: 0.6 });
    const rejected = await sample("cutoff");
    world.set(decal, Decal3D, { opacity: 1, alphaCutoff: 0, texture: frame, normalMap: level });
    const hole = await sample("hole");
    world.set(decal, Decal3D, { texture, normalMap: slopes });
    world.set(decal, Transform3D, { qx: 0, qy: Math.SQRT1_2, qz: Math.SQRT1_2, qw: 0 });
    const rotated = await sample("rotated");
    check(
      "projected normals mix with the terrain tangent under paint alpha and cutoff",
      close(bare, rejected) &&
        close([bare[0]!, bare[4]!, bare[2]!], [full[0]!, full[4]!, hole[2]!]) &&
        close(
          [bare, full, half, hole, rotated].map((row) => [row[1]![0]!, row[3]![0]!]),
          [
            [104, 104],
            [246, 150],
            [214, 133],
            [216, 216],
            [220, 88],
          ],
        ),
      { bare, full, half, rejected, hole, rotated },
    );
    // Two different color maps share a normal at first. Replace only the second normal.
    world.set(decal, Transform3D, { ...down, qy: 0, qz: 0, x: -1.875 });
    world.setField(decal, Decal3D, "width", 2);
    const other = world.spawn();
    addTransform3D(world, other, { ...down, y: 0.1, x: 1.125 });
    world.add(other, Decal3D, { texture: pair, normalMap: slopes, width: 2, height: 2, order: 1 });
    const shared = await sample("shared");
    world.setField(other, Decal3D, "normalMap", level);
    const split = await sample("split");
    await s.loseGpu();
    bind();
    const restored = await sample("restored");
    const cover = world.spawn();
    addTransform3D(world, cover);
    world.add(cover, Terrain3D, { source: "plain", layer: 1 });
    world.add(cover, Surface3D, { kind: "basic", color: 0x0000ff });
    for (const id of [decal, other]) world.setField(id, Decal3D, "receiverMask", 1);
    world.setField(floor, Surface3D, "polygonOffsetUnits", -1);
    const nearer = await sample("nearer");
    world.setField(floor, Surface3D, "polygonOffsetUnits", 1);
    const farther = await sample("farther");
    check(
      "a cached terrain receiver follows live polygon bias against a coplanar surface",
      close(nearer, restored) && farther.every(([r, g, b]) => r === 0 && g === 0 && b === 255),
      { nearer, farther },
    );
    world.destroyImmediate(cover);
    world.setField(floor, Surface3D, "polygonOffsetUnits", 0);
    world.destroyImmediate(other);
    world.destroyImmediate(decal);
    const removed = await sample("removed");
    check(
      "projected normal slots update independently and recover with the receiver",
      close(
        [shared[1]!, shared[3]!, split[1]!, split[3]!],
        [full[3]!, full[3]!, full[3]!, hole[3]!],
      ) &&
        close(restored, split) &&
        close(removed, bare),
      { shared, split, restored, removed },
    );
    // The middle cell rises one metre over one metre. Vertex smoothing changes the
    // lighting normal, but its geometric facing cosine is still 1 / sqrt(2).
    world.setField(floor, Terrain3D, "source", "slope");
    world.set(sun, Light3D, { kind: "ambient", intensity: Math.PI });
    const ridge = world.spawn();
    addTransform3D(world, ridge, { ...down, y: 1.25 });
    world.add(ridge, Decal3D, {
      texture,
      normalMap: level,
      width: 3,
      height: 1,
      depth: 1.5,
      normalCos: 0.8,
      tint: 0xff0000,
    });
    s.frame();
    const slope = await s.pixels();
    shots["decal-facing"] = slope.png;
    const samples = [144, 160, 176].map((x) => slope.at(x, 16));
    const painted = [255, 32, 32];
    check(
      "the projector tests the face of a slope before applying paint or normals",
      close(samples, [painted, clear, painted]),
      samples,
    );
  } finally {
    Material.prototype.clone = clone;
    work.stop();
    s.dispose();
  }
}
